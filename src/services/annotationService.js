const { getAnnotationModels } = require("../models/annotationModels");
const { useDb } = require("../db/mongoose");
const { HttpError } = require("../errors/HttpError");
const { parsePaging } = require("../utils/pagination");
const { escapeRegex, ciContains } = require("../utils/regex");
const { toGeneList } = require("../utils/genes");
const { parseGeneId, cleanGeneId, toGeneBase } = require("../utils/geneIds");
const {
  normalizeSpeciesKey,
  buildSpeciesCandidates,
  resolveDomainCollectionName
} = require("../utils/speciesRegistry");
const { resolveAliases } = require("./aliasService");

function asPositiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const CACHE_TTL_MS = asPositiveInt(process.env.ANNOTATION_CACHE_TTL_MS, 30000);
const CACHE_MAX_ENTRIES = asPositiveInt(process.env.ANNOTATION_CACHE_MAX_ENTRIES, 2000);
const queryCache = new Map();

const TYPE_SEARCH_FIELDS = Object.freeze({
  go: ["gene", "term", "description", "definition", "evidence", "ontology"],
  kegg: ["gene", "pathway", "description"],
  interpro: ["gene", "interpro_id", "sourcedb", "domain", "domain_description"],
  local: ["gene", "location"],
  tf: ["gene", "tf_family"],
  effector: ["gene", "description", "type"]
});

function getCache(key) {
  const cached = queryCache.get(key);
  if (!cached) {
    return undefined;
  }
  if (cached.expiresAt <= Date.now()) {
    queryCache.delete(key);
    return undefined;
  }
  return cached.value;
}

function setCache(key, value) {
  if (queryCache.has(key)) {
    queryCache.delete(key);
  }
  queryCache.set(key, {
    value,
    expiresAt: Date.now() + CACHE_TTL_MS
  });

  while (queryCache.size > CACHE_MAX_ENTRIES) {
    const oldestKey = queryCache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    queryCache.delete(oldestKey);
  }
}

function formatAnnotationRow(row) {
  if (!row || typeof row !== "object") {
    return row;
  }
  const rawGene = row.gene;
  const cleaned = rawGene ? cleanGeneId(rawGene) : rawGene;
  const base = row.gene_base || (rawGene ? toGeneBase(rawGene) : "");
  return {
    ...row,
    gene: cleaned,
    gene_base: base
  };
}

function isHeaderJunkRow(row) {
  if (!row) return true;
  const gene = String(row.gene ?? "").trim().toLowerCase();
  const sp = String(row.species ?? "").trim().toLowerCase();
  return !gene || gene === "gene" || !sp || sp === "species";
}

function dedupeBundleRows(rows) {
  const seen = new Set();
  const out = [];
  for (const rawRow of rows) {
    if (isHeaderJunkRow(rawRow)) {
      continue;
    }
    const formatted = formatAnnotationRow(rawRow);
    const { _id, gene_raw, ...comparable } = formatted;
    const key = JSON.stringify(comparable);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(formatted);
  }
  return out;
}

function resolveModel(type, sptype) {
  const models = getAnnotationModels();
  const typeMap = {
    go: models.GO,
    kegg: models.KEGG,
    interpro: models.Interpro,
    local: models.Local,
    tf: models.TF
  };
  const group = typeMap[type];
  if (!group) {
    throw new HttpError(400, `Unsupported annotation type: ${type}`);
  }
  const supportedTypes = Object.keys(group);
  const defaultType = supportedTypes.includes("pathogen")
    ? "pathogen"
    : supportedTypes[0];
  const selectedType = (sptype || defaultType).toLowerCase();
  const model = group[selectedType];
  if (!model) {
    throw new HttpError(400, `Invalid sptype '${selectedType}' for type '${type}'`);
  }
  return model;
}

function normalizeSpecies(species) {
  return String(species || "").trim();
}

function normalizeWhitespace(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

function buildGeneMatchClause(aliases) {
  const { rawVariants = [], cleanVariants = [], baseLcVariants = [] } = aliases || {};
  const geneIn = Array.from(new Set([...rawVariants, ...cleanVariants])).filter(Boolean);
  const orClauses = [];
  if (baseLcVariants.length > 0) {
    orClauses.push({ gene_base_lc: { $in: baseLcVariants } });
  }
  if (geneIn.length > 0) {
    orClauses.push({ gene: { $in: geneIn } });
  }
  if (orClauses.length === 0) {
    return null;
  }
  return orClauses.length === 1 ? orClauses[0] : { $or: orClauses };
}

async function buildAnnotationFilter({ species, type, gene, q }) {
  const speciesCandidates = buildSpeciesCandidates(species);
  if (speciesCandidates.length === 0) {
    return null;
  }

  const andClauses = [
    { species: { $in: speciesCandidates } },
    { gene: { $nin: ["gene", "Gene", "GENE", "", null] } }
  ];

  const geneList = toGeneList(gene);
  if (geneList.length > 0) {
    const aliases = await resolveAliases({ species, genes: geneList });
    const geneClause = buildGeneMatchClause(aliases);
    if (geneClause) {
      andClauses.push(geneClause);
    }
  }

  const normalizedQ = normalizeWhitespace(q);
  if (normalizedQ) {
    const searchFields = TYPE_SEARCH_FIELDS[type] || ["gene"];
    const orClauses = searchFields.map((field) => ({
      [field]: ciContains(normalizedQ)
    }));

    if (type === "interpro") {
      const numeric = Number(normalizedQ);
      if (Number.isInteger(numeric) && numeric > 0 && /^\d+$/.test(normalizedQ)) {
        orClauses.push({ length: numeric });
      }
    }

    if (!/\s/.test(normalizedQ) && normalizedQ.length >= 3) {
      const parsedQ = parseGeneId(normalizedQ);
      if (parsedQ.baseLc) {
        orClauses.push({
          gene_base_lc: new RegExp(`^${escapeRegex(parsedQ.baseLc)}`)
        });
      }
      const qAliases = await resolveAliases({ species, genes: [normalizedQ] });
      const aliasGenes = Array.from(
        new Set([...qAliases.rawVariants, ...qAliases.cleanVariants])
      ).filter(Boolean);
      if (aliasGenes.length > 0) {
        orClauses.push({ gene: { $in: aliasGenes } });
      }
      if (qAliases.baseLcVariants.length > 0) {
        orClauses.push({ gene_base_lc: { $in: qAliases.baseLcVariants } });
      }
      if (parsedQ.base && parsedQ.base.toLowerCase() !== normalizedQ.toLowerCase()) {
        orClauses.push({
          gene: new RegExp(`^${escapeRegex(parsedQ.base)}`, "i")
        });
      }
    }

    andClauses.push({ $or: orClauses });
  }

  return andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
}

async function findBundleRows(model, species, gene, preResolvedAliases = null) {
  const speciesCandidates = buildSpeciesCandidates(species);
  if (speciesCandidates.length === 0 || !gene) {
    return [];
  }

  const aliases =
    preResolvedAliases || (await resolveAliases({ species, genes: [gene] }));
  const geneClause = buildGeneMatchClause(aliases);
  if (!geneClause) {
    return [];
  }

  const filter = {
    species: { $in: speciesCandidates },
    ...geneClause
  };

  const rows = await model.find(filter).lean().exec();
  return rows.filter((row) => !isHeaderJunkRow(row)).map(formatAnnotationRow);
}

function buildPlantSnapshotKey(host, pathogen) {
  return `${normalizeSpeciesKey(host)}__${normalizeSpeciesKey(pathogen)}`;
}

function getPlantSnapshotCollection() {
  const hpinetDb = useDb("hpinetdb");
  return hpinetDb.collection("plant_snapshots");
}

async function fetchListWithCache({ model, filter, cacheScope, pageSize, skip }) {
  const collection = model.collection.name;
  const scope = `${collection}|${cacheScope}`;
  const dataKey = `${scope}|list|${skip}|${pageSize}`;
  const countKey = `${scope}|count`;

  const cachedData = getCache(dataKey);
  const cachedCount = getCache(countKey);
  if (cachedData && cachedCount !== undefined) {
    return { data: cachedData, total: cachedCount };
  }

  const countPromise =
    cachedCount !== undefined
      ? Promise.resolve(cachedCount)
      : model.countDocuments(filter);
  const dataPromise = cachedData
    ? Promise.resolve(cachedData)
    : model
        .find(filter)
        .limit(pageSize)
        .skip(skip)
        .lean()
        .exec()
        .then((rows) => rows.map(formatAnnotationRow));

  const [data, total] = await Promise.all([dataPromise, countPromise]);
  setCache(dataKey, data);
  setCache(countKey, total);

  return { data, total };
}

async function listBySpecies({ model, type, species, gene, q, pageSize, skip }) {
  const filter = await buildAnnotationFilter({ species, type, gene, q });
  if (!filter) {
    return { data: [], total: 0 };
  }

  const normSpecies = normalizeSpeciesKey(species);
  const normGene = toGeneList(gene).join(",");
  const normQ = normalizeWhitespace(q);
  const cacheScope = `${normSpecies}|g=${normGene}|q=${normQ}`;

  return fetchListWithCache({
    model,
    filter,
    cacheScope,
    pageSize,
    skip
  });
}

async function listAnnotation({ type, species, sptype, page, size, q, gene }) {
  const speciesValue = normalizeSpecies(species);
  if (!speciesValue || speciesValue.toLowerCase() === "species") {
    throw new HttpError(400, "Missing required query param: species");
  }
  const model = resolveModel(type, sptype);
  const { pageSize, skip } = parsePaging(page, size, { defaultSize: 10, maxSize: 1000 });
  return listBySpecies({
    model,
    type,
    species: speciesValue,
    gene,
    q,
    pageSize,
    skip
  });
}

async function listEffector({ species, page, size, q, gene }) {
  const speciesValue = normalizeSpecies(species);
  if (!speciesValue || speciesValue.toLowerCase() === "species") {
    throw new HttpError(400, "Missing required query param: species");
  }
  const models = getAnnotationModels();
  const { pageSize, skip } = parsePaging(page, size, { defaultSize: 10, maxSize: 1000 });
  return listBySpecies({
    model: models.Effector.pathogen,
    type: "effector",
    species: speciesValue,
    gene,
    q,
    pageSize,
    skip
  });
}

async function bundleAnnotation({ host, pathogen, hid, pid }) {
  if (!host || !pathogen || !hid || !pid) {
    throw new HttpError(400, "Missing required query params: host, pathogen, hid, pid");
  }
  const normHost = normalizeSpeciesKey(host);
  const normPathogen = normalizeSpeciesKey(pathogen);
  const cacheKey = `bundle|${normHost}|${normPathogen}|${cleanGeneId(hid)}|${cleanGeneId(pid)}`;
  const cached = getCache(cacheKey);
  if (cached) {
    return cached;
  }

  const models = getAnnotationModels();
  const [hostAliases, pathogenAliases] = await Promise.all([
    resolveAliases({ species: normHost, genes: [hid] }),
    resolveAliases({ species: normPathogen, genes: [pid] })
  ]);

  const [
    hgo,
    pgo,
    hkegg,
    pkegg,
    hlocal,
    plocal,
    hint,
    pint,
    htf,
    peff
  ] = await Promise.all([
    findBundleRows(models.GO.host, normHost, hid, hostAliases),
    findBundleRows(models.GO.pathogen, normPathogen, pid, pathogenAliases),
    findBundleRows(models.KEGG.host, normHost, hid, hostAliases),
    findBundleRows(models.KEGG.pathogen, normPathogen, pid, pathogenAliases),
    findBundleRows(models.Local.host, normHost, hid, hostAliases),
    findBundleRows(models.Local.pathogen, normPathogen, pid, pathogenAliases),
    findBundleRows(models.Interpro.host, normHost, hid, hostAliases),
    findBundleRows(models.Interpro.pathogen, normPathogen, pid, pathogenAliases),
    findBundleRows(models.TF.host, normHost, hid, hostAliases),
    findBundleRows(models.Effector.pathogen, normPathogen, pid, pathogenAliases)
  ]);

  const response = {
    hgo: dedupeBundleRows(hgo),
    pgo: dedupeBundleRows(pgo),
    hkegg: dedupeBundleRows(hkegg),
    pkegg: dedupeBundleRows(pkegg),
    hlocal: dedupeBundleRows(hlocal),
    plocal: dedupeBundleRows(plocal),
    hint: dedupeBundleRows(hint),
    pint: dedupeBundleRows(pint),
    htf: dedupeBundleRows(htf),
    peff: dedupeBundleRows(peff)
  };
  setCache(cacheKey, response);
  return response;
}

async function findGenesFromKeyword({ anotType, ids, species, keyword }) {
  const normalizedKeyword = normalizeWhitespace(keyword);
  if (!normalizedKeyword) {
    return [];
  }

  const speciesCandidates = buildSpeciesCandidates(species);
  if (speciesCandidates.length === 0) {
    return [];
  }

  const models = getAnnotationModels();
  const contains = (field) => ({ [field]: ciContains(normalizedKeyword) });

  let model;
  let orClauses;

  if (anotType === "go") {
    model = models.GO[ids];
    orClauses = [
      contains("gene"),
      contains("term"),
      contains("description"),
      contains("definition"),
      contains("evidence"),
      contains("ontology")
    ];
  } else if (anotType === "local") {
    model = models.Local[ids];
    orClauses = [contains("gene"), contains("location")];
  } else if (anotType === "pathway" || anotType === "kegg") {
    model = models.KEGG[ids];
    orClauses = [contains("gene"), contains("pathway"), contains("description")];
  } else if (anotType === "tf") {
    model = models.TF[ids];
    orClauses = [contains("gene"), contains("tf_family")];
  } else if (anotType === "interpro") {
    model = models.Interpro[ids];
    orClauses = [
      contains("gene"),
      contains("interpro_id"),
      contains("sourcedb"),
      contains("domain"),
      contains("domain_description")
    ];
    const numeric = parseInt(normalizedKeyword, 10);
    if (Number.isFinite(numeric) && /^\d+$/.test(normalizedKeyword)) {
      orClauses.push({ length: numeric });
    }
  } else if (anotType === "virulence" || anotType === "effector") {
    model = models.Effector[ids];
    orClauses = [contains("gene"), contains("description"), contains("type")];
  } else {
    return [];
  }

  if (!model) {
    return [];
  }

  if (!/\s/.test(normalizedKeyword) && normalizedKeyword.length >= 3) {
    const parsed = parseGeneId(normalizedKeyword);
    if (parsed.baseLc) {
      orClauses.push({
        gene_base_lc: new RegExp(`^${escapeRegex(parsed.baseLc)}`)
      });
    }
  }

  const filter = {
    species: { $in: speciesCandidates },
    gene: { $nin: ["gene", "Gene", "GENE", "", null] },
    $or: orClauses
  };

  const rows = await model.find(filter).select("gene").lean().exec();
  const uniqueClean = new Set();
  for (const row of rows) {
    const cleaned = cleanGeneId(row?.gene);
    if (cleaned && cleaned.toLowerCase() !== "gene") {
      uniqueClean.add(cleaned);
    }
  }
  return Array.from(uniqueClean);
}

async function countBySpecies(model, speciesValue) {
  const candidates = buildSpeciesCandidates(speciesValue);
  if (candidates.length === 0) {
    return { annotations: 0, proteins: 0 };
  }

  const filter = {
    species: { $in: candidates },
    gene: { $nin: ["gene", "Gene", "GENE", "", null] }
  };

  const [annotations, genes] = await Promise.all([
    model.countDocuments(filter),
    model.distinct("gene", filter)
  ]);

  const uniqueProteins = new Set();
  for (const gene of genes) {
    const cleaned = cleanGeneId(gene);
    if (cleaned && cleaned.toLowerCase() !== "gene") {
      uniqueProteins.add(cleaned);
    }
  }

  return {
    annotations,
    proteins: uniqueProteins.size
  };
}

function countCleanProteins(proteins) {
  const unique = new Set();
  for (const p of proteins || []) {
    const cleaned = cleanGeneId(p);
    if (cleaned && cleaned.toLowerCase() !== "gene") {
      unique.add(cleaned);
    }
  }
  return unique.size;
}

async function computePlantSnapshot({ host, pathogen }) {
  const hostSpecies = normalizeSpeciesKey(host);
  const pathogenSpecies = normalizeSpeciesKey(pathogen);
  if (!hostSpecies || !pathogenSpecies) {
    throw new HttpError(400, "Missing required params: host, pathogen");
  }

  const models = getAnnotationModels();
  const db = useDb("hpinetdb");
  const domainCollection = await resolveDomainCollectionName(
    db,
    `${hostSpecies}_${pathogenSpecies}`
  );

  const [
    hostGo,
    pathogenGo,
    hostKegg,
    pathogenKegg,
    hostInterpro,
    pathogenInterpro,
    hostLocal,
    pathogenLocal,
    hostTf,
    pathogenEffector,
    domainInteractions,
    domainHostProteins,
    domainPathogenProteins
  ] = await Promise.all([
    countBySpecies(models.GO.host, hostSpecies),
    countBySpecies(models.GO.pathogen, pathogenSpecies),
    countBySpecies(models.KEGG.host, hostSpecies),
    countBySpecies(models.KEGG.pathogen, pathogenSpecies),
    countBySpecies(models.Interpro.host, hostSpecies),
    countBySpecies(models.Interpro.pathogen, pathogenSpecies),
    countBySpecies(models.Local.host, hostSpecies),
    countBySpecies(models.Local.pathogen, pathogenSpecies),
    countBySpecies(models.TF.host, hostSpecies),
    countBySpecies(models.Effector.pathogen, pathogenSpecies),
    db.collection(domainCollection).countDocuments({}),
    db.collection(domainCollection).distinct("Host_Protein"),
    db.collection(domainCollection).distinct("Pathogen_Protein")
  ]);

  const snapshot = {
    host: hostSpecies,
    pathogen: pathogenSpecies,
    domain: {
      interactions: domainInteractions,
      hostProteins: countCleanProteins(domainHostProteins),
      pathogenProteins: countCleanProteins(domainPathogenProteins)
    },
    hostCounts: {
      go: hostGo,
      kegg: hostKegg,
      interpro: hostInterpro,
      local: hostLocal,
      tf: hostTf
    },
    pathogenCounts: {
      go: pathogenGo,
      kegg: pathogenKegg,
      interpro: pathogenInterpro,
      local: pathogenLocal,
      effector: pathogenEffector
    }
  };

  return {
    key: buildPlantSnapshotKey(hostSpecies, pathogenSpecies),
    snapshot
  };
}

async function cleanupLegacySnapshotKeys(collection, hostSpecies, pathogenSpecies) {
  const legacyKeys = [];
  if (pathogenSpecies === "umaydis") {
    legacyKeys.push(`${hostSpecies}__umydis`);
  }
  if (hostSpecies === "oat") {
    legacyKeys.push(`avena__${pathogenSpecies}`);
  }
  if (hostSpecies === "oat" && pathogenSpecies === "umaydis") {
    legacyKeys.push("avena__umydis");
  }
  if (legacyKeys.length > 0) {
    await collection.deleteMany({ key: { $in: legacyKeys } });
  }
}

async function upsertPlantSnapshot({ host, pathogen }) {
  const { key, snapshot } = await computePlantSnapshot({ host, pathogen });
  const collection = getPlantSnapshotCollection();
  await collection.createIndex({ key: 1 }, { unique: true });
  await cleanupLegacySnapshotKeys(collection, snapshot.host, snapshot.pathogen);
  await collection.updateOne(
    { key },
    {
      $set: {
        key,
        host: snapshot.host,
        pathogen: snapshot.pathogen,
        snapshot,
        updatedAt: new Date()
      }
    },
    { upsert: true }
  );
  return snapshot;
}

async function getPlantSnapshot({ host, pathogen, allowLiveFallback = true }) {
  const hostSpecies = normalizeSpeciesKey(host);
  const pathogenSpecies = normalizeSpeciesKey(pathogen);
  if (!hostSpecies || !pathogenSpecies) {
    throw new HttpError(400, "Missing required query params: host, pathogen");
  }

  const key = buildPlantSnapshotKey(hostSpecies, pathogenSpecies);
  const collection = getPlantSnapshotCollection();
  const cached = await collection.findOne({ key }, { projection: { _id: 0, snapshot: 1 } });
  if (cached?.snapshot) {
    return cached.snapshot;
  }

  if (!allowLiveFallback) {
    throw new HttpError(404, "Snapshot not available. Rebuild plant snapshots first.");
  }

  return upsertPlantSnapshot({ host: hostSpecies, pathogen: pathogenSpecies });
}

async function rebuildPlantSnapshots({ host, pathogen }) {
  const hostSpecies = normalizeSpeciesKey(host);
  const pathogenSpecies = normalizeSpeciesKey(pathogen);
  const sourceDb = useDb("hpinetdb");
  const collection = getPlantSnapshotCollection();
  await collection.createIndex({ key: 1 }, { unique: true });

  const targets = [];
  if (hostSpecies && pathogenSpecies) {
    targets.push({ host: hostSpecies, pathogen: pathogenSpecies });
  } else {
    const allCollections = await sourceDb.db.listCollections({}, { nameOnly: true }).toArray();
    for (const entry of allCollections) {
      const name = String(entry?.name || "");
      if (!/_domains$/i.test(name)) {
        continue;
      }
      const pair = name.replace(/_domains$/i, "");
      const splitAt = pair.indexOf("_");
      if (splitAt <= 0 || splitAt >= pair.length - 1) {
        continue;
      }
      const normHost = normalizeSpeciesKey(pair.slice(0, splitAt));
      const normPathogen = normalizeSpeciesKey(pair.slice(splitAt + 1));
      if (hostSpecies && normHost !== hostSpecies) {
        continue;
      }
      if (pathogenSpecies && normPathogen !== pathogenSpecies) {
        continue;
      }
      targets.push({
        host: normHost,
        pathogen: normPathogen
      });
    }
  }

  const uniqueTargets = Array.from(
    new Map(targets.map((item) => [buildPlantSnapshotKey(item.host, item.pathogen), item])).values()
  );

  let updated = 0;
  const failed = [];
  for (const item of uniqueTargets) {
    try {
      await upsertPlantSnapshot(item);
      updated += 1;
    } catch (error) {
      failed.push({
        host: item.host,
        pathogen: item.pathogen,
        message: error.message
      });
    }
  }

  return {
    totalTargets: uniqueTargets.length,
    updated,
    failed
  };
}

module.exports = {
  listAnnotation,
  listEffector,
  bundleAnnotation,
  findGenesFromKeyword,
  getPlantSnapshot,
  rebuildPlantSnapshots
};
