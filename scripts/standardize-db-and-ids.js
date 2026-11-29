#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const env = require("../src/config/env");
const { connectMongo, mongoose, useDb } = require("../src/db/mongoose");
const { parseGeneId, cleanGeneId, toGeneBase } = require("../src/utils/geneIds");
const {
  normalizeSpeciesKey,
  parseHostPathogenKey
} = require("../src/utils/speciesRegistry");
const {
  loadFastaMap,
  parseFastaHeader,
  isGenericMakerHeaderGene
} = require("../src/services/sequenceService");

const STANDARD_ANNOTATION_COLLECTIONS = [
  "go_hosts",
  "go_pathogens",
  "kegg_hosts",
  "kegg_pathogens",
  "interpro_hosts",
  "interpro_pathogens",
  "local_hosts",
  "local_pathogens",
  "tf_hosts",
  "effector_pathogens"
];

const ALL_ANNOTATION_AND_GO_COLLECTIONS = [
  ...STANDARD_ANNOTATION_COLLECTIONS,
  "go_terms_v2"
];

const BULK_BATCH_SIZE = 2500;
const CURSOR_BATCH_SIZE = 5000;
const FASTA_SCAN_CHUNK_BYTES = 1024 * 1024;
const PRIMARY_ISOFORM_SUFFIX_RE = /(?:\.1|_P001|-01|T0|-mRNA-1)$/i;

function parseArgs(argv) {
  const args = {
    dryRun: false,
    skipFasta: false,
    collections: []
  };

  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token === "--skip-fasta") {
      args.skipFasta = true;
    } else if (token === "--collection" && argv[i + 1]) {
      const items = String(argv[i + 1])
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      args.collections.push(...items);
      i += 1;
    } else if (token.startsWith("--collection=")) {
      const items = token
        .slice("--collection=".length)
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      args.collections.push(...items);
    }
  }

  args.collections = Array.from(new Set(args.collections));
  return args;
}

function pushUnique(arr, value) {
  if (value && !arr.includes(value)) {
    arr.push(value);
  }
}

function createAliasAggregator() {
  const entries = new Map();

  function addEntry({
    species,
    geneBase,
    rawId = "",
    cleanId = "",
    extraRaw = [],
    extraClean = []
  }) {
    const normSpecies = normalizeSpeciesKey(species);
    const trimmedBase = String(geneBase || "").trim();
    if (!normSpecies || !trimmedBase) {
      return;
    }
    const geneBaseLc = trimmedBase.toLowerCase();
    const key = `${normSpecies}|${geneBaseLc}`;

    let bucket = entries.get(key);
    if (!bucket) {
      bucket = {
        species: normSpecies,
        geneBase: trimmedBase,
        geneBaseLc,
        cleanIds: [],
        rawIds: []
      };
      entries.set(key, bucket);
    }

    if (cleanId) pushUnique(bucket.cleanIds, cleanId);
    for (const c of extraClean) pushUnique(bucket.cleanIds, c);

    if (rawId) pushUnique(bucket.rawIds, rawId);
    for (const r of extraRaw) pushUnique(bucket.rawIds, r);
  }

  function* buildDocuments() {
    for (const bucket of entries.values()) {
      const cleanIds =
        bucket.cleanIds.length > 0 ? bucket.cleanIds : [bucket.geneBase];
      const rawIds =
        bucket.rawIds.length > 0 ? bucket.rawIds : [...cleanIds];

      let primaryClean =
        cleanIds.find((id) => PRIMARY_ISOFORM_SUFFIX_RE.test(id)) ||
        cleanIds.find((id) => id !== bucket.geneBase) ||
        cleanIds[0] ||
        bucket.geneBase;

      const lookupSet = new Set([bucket.geneBaseLc]);
      for (const c of cleanIds) {
        lookupSet.add(c.toLowerCase());
        const b = toGeneBase(c).toLowerCase();
        if (b) lookupSet.add(b);
      }
      for (const r of rawIds) {
        lookupSet.add(r.toLowerCase());
        const cl = cleanGeneId(r).toLowerCase();
        if (cl) lookupSet.add(cl);
      }

      yield {
        species: bucket.species,
        gene_base: bucket.geneBase,
        gene_base_lc: bucket.geneBaseLc,
        primary_clean: primaryClean,
        clean_ids: cleanIds,
        raw_ids: rawIds,
        lookup_lc: Array.from(lookupSet).filter(Boolean)
      };
    }
  }

  return {
    addEntry,
    buildDocuments,
    get size() {
      return entries.size;
    }
  };
}

function computeCanonicalGeneBaseFromFastaHeader({ rawId, headerGene }) {
  const parsedRaw = parseGeneId(rawId);
  if (headerGene && !isGenericMakerHeaderGene(headerGene)) {
    const parsedHeader = parseGeneId(headerGene);
    if (parsedHeader.base) {
      return parsedHeader.base;
    }
  }
  return parsedRaw.base;
}

async function scanFastaHeaders(fastaPath, onHeader) {
  const fh = await fs.promises.open(fastaPath, "r");
  const buf = Buffer.allocUnsafe(FASTA_SCAN_CHUNK_BYTES);
  let fileOffset = 0;
  let lastBytePrevChunk = 0x0a;
  let readingHeader = false;
  let headerChunks = [];

  try {
    while (true) {
      const { bytesRead } = await fh.read(
        buf,
        0,
        FASTA_SCAN_CHUNK_BYTES,
        fileOffset
      );
      if (bytesRead <= 0) {
        break;
      }

      let pos = 0;
      while (pos < bytesRead) {
        if (readingHeader) {
          const nlIdx = buf.indexOf(0x0a, pos);
          if (nlIdx === -1 || nlIdx >= bytesRead) {
            headerChunks.push(Buffer.from(buf.subarray(pos, bytesRead)));
            pos = bytesRead;
            break;
          }

          let headerStr;
          if (headerChunks.length === 0) {
            headerStr = buf.toString("utf8", pos, nlIdx);
          } else {
            headerChunks.push(Buffer.from(buf.subarray(pos, nlIdx)));
            headerStr = Buffer.concat(headerChunks).toString("utf8");
            headerChunks = [];
          }

          onHeader(headerStr);
          readingHeader = false;
          pos = nlIdx + 1;
        } else {
          const gtIdx = buf.indexOf(0x3e, pos);
          if (gtIdx === -1 || gtIdx >= bytesRead) {
            pos = bytesRead;
            break;
          }
          const prevByte = gtIdx === 0 ? lastBytePrevChunk : buf[gtIdx - 1];
          if (prevByte === 0x0a) {
            readingHeader = true;
            headerChunks = [];
          }
          pos = gtIdx + 1;
        }
      }

      lastBytePrevChunk = buf[bytesRead - 1];
      fileOffset += bytesRead;
    }

    if (readingHeader && headerChunks.length > 0) {
      onHeader(Buffer.concat(headerChunks).toString("utf8"));
    }
  } finally {
    await fh.close();
  }
}

async function resolveReadableFastaForSpecies(dataDir, normSpecies, mappedFile, dirEntriesByLower) {
  const candidates = [];
  if (mappedFile) {
    candidates.push(
      path.isAbsolute(mappedFile) ? mappedFile : path.join(dataDir, mappedFile)
    );
  }
  candidates.push(path.join(dataDir, `${normSpecies}.fa`));

  for (const candidate of candidates) {
    try {
      await fs.promises.access(candidate, fs.constants.R_OK);
      return candidate;
    } catch {
      // continue
    }
  }

  const lowerTargets = [
    mappedFile ? path.basename(mappedFile).toLowerCase() : "",
    `${normSpecies}.fa`
  ].filter(Boolean);

  for (const target of lowerTargets) {
    const matched = dirEntriesByLower.get(target);
    if (matched) {
      return path.join(dataDir, matched);
    }
  }

  return null;
}

async function step1RenameLegacyDomainCollections(db, { dryRun, targetCollections }) {
  const actions = [];
  const allCols = await db.db.listCollections({}, { nameOnly: true }).toArray();
  const existingNames = new Set(allCols.map((c) => String(c.name || "")));

  for (const name of Array.from(existingNames)) {
    if (!name.endsWith("_domains")) {
      continue;
    }
    if (targetCollections.length > 0 && !targetCollections.includes(name)) {
      continue;
    }

    const isCapitalizedDomain = /^[A-Z][A-Za-z0-9]+_[A-Za-z0-9]+_domains$/.test(name);
    const isMisspelledDomain =
      name === "maize_umydis_domains" ||
      /_umydis_domains$/i.test(name) ||
      /^avena_[A-Za-z0-9]+_domains$/i.test(name);

    if (!isCapitalizedDomain && !isMisspelledDomain) {
      continue;
    }

    const { hostLc, pathogenLc } = parseHostPathogenKey(name);
    if (!hostLc || !pathogenLc) {
      continue;
    }
    const target = `${hostLc}_${pathogenLc}_domains`;
    if (target === name) {
      continue;
    }

    if (existingNames.has(target)) {
      actions.push({ from: name, to: target, action: "skipped_target_exists" });
      continue;
    }

    if (dryRun) {
      actions.push({ from: name, to: target, action: "plan_rename" });
    } else {
      await db.db.collection(name).rename(target);
      existingNames.delete(name);
      existingNames.add(target);
      actions.push({ from: name, to: target, action: "renamed" });
    }
  }

  return actions;
}

async function step2ScanFastaFiles({ skipFasta, aliasAggregator }) {
  const fastaRawToGeneBaseMap = new Map();
  const summary = {
    skipped: skipFasta,
    scannedFiles: 0,
    missingFiles: 0,
    headersParsed: 0
  };

  if (skipFasta) {
    return { fastaRawToGeneBaseMap, summary };
  }

  const dataDir = path.join(env.PHYLO_ROOT, "data");
  const dirEntriesByLower = new Map();
  try {
    const dirEntries = await fs.promises.readdir(dataDir, { withFileTypes: true });
    for (const entry of dirEntries) {
      if (entry.isFile()) {
        dirEntriesByLower.set(entry.name.toLowerCase(), entry.name);
      }
    }
  } catch {
    // dataDir may not exist in minimal environments
  }

  const fastaMap = await loadFastaMap();
  for (const [speciesKey, mappedFile] of fastaMap.entries()) {
    const normSpecies = normalizeSpeciesKey(speciesKey);
    const fastaPath = await resolveReadableFastaForSpecies(
      dataDir,
      normSpecies,
      mappedFile,
      dirEntriesByLower
    );

    if (!fastaPath) {
      summary.missingFiles += 1;
      continue;
    }

    summary.scannedFiles += 1;
    await scanFastaHeaders(fastaPath, (headerLine) => {
      const { rawId, headerGene, headerTranscript } = parseFastaHeader(headerLine);
      if (!rawId) {
        return;
      }
      summary.headersParsed += 1;
      const parsedRaw = parseGeneId(rawId);
      const cleanId = parsedRaw.clean;
      const parsedBase = parsedRaw.base;
      const validHeaderGene =
        headerGene && !isGenericMakerHeaderGene(headerGene) ? headerGene : "";
      const geneBase = computeCanonicalGeneBaseFromFastaHeader({
        rawId,
        headerGene
      });

      fastaRawToGeneBaseMap.set(`${normSpecies}|${rawId.toLowerCase()}`, geneBase);
      if (cleanId) {
        fastaRawToGeneBaseMap.set(`${normSpecies}|${cleanId.toLowerCase()}`, geneBase);
      }
      if (parsedBase) {
        fastaRawToGeneBaseMap.set(`${normSpecies}|${parsedBase.toLowerCase()}`, geneBase);
      }
      if (validHeaderGene) {
        fastaRawToGeneBaseMap.set(
          `${normSpecies}|${validHeaderGene.toLowerCase()}`,
          geneBase
        );
        const hgBase = parseGeneId(validHeaderGene).base;
        if (hgBase) {
          fastaRawToGeneBaseMap.set(`${normSpecies}|${hgBase.toLowerCase()}`, geneBase);
        }
      }
      if (headerTranscript) {
        fastaRawToGeneBaseMap.set(
          `${normSpecies}|${headerTranscript.toLowerCase()}`,
          geneBase
        );
      }

      const extraRaw = [];
      const extraClean = [];
      if (parsedBase && parsedBase !== cleanId) {
        extraClean.push(parsedBase);
      }
      if (validHeaderGene) {
        extraRaw.push(validHeaderGene);
        extraClean.push(cleanGeneId(validHeaderGene));
      }
      if (headerTranscript) {
        extraRaw.push(headerTranscript);
        extraClean.push(cleanGeneId(headerTranscript));
      }

      aliasAggregator.addEntry({
        species: normSpecies,
        geneBase,
        rawId,
        cleanId,
        extraRaw,
        extraClean
      });
    });
  }

  return { fastaRawToGeneBaseMap, summary };
}

async function step3RemoveHeaderJunk(db, collectionsToProcess, { dryRun }) {
  const report = [];
  const junkFilter = {
    $or: [
      { species: { $in: ["species", "Species", "SPECIES", "", null] } },
      { gene: { $in: ["gene", "Gene", "GENE", "", null] } }
    ]
  };

  for (const colName of collectionsToProcess) {
    const col = db.collection(colName);
    if (dryRun) {
      const matched = await col.countDocuments(junkFilter);
      report.push({ collection: colName, action: "plan_delete_junk", matched });
    } else {
      const res = await col.deleteMany(junkFilter);
      report.push({
        collection: colName,
        action: "deleted_junk",
        deletedCount: res.deletedCount || 0
      });
    }
  }

  return report;
}

function resolveDocGeneBase(fastaRawToGeneBaseMap, normSpecies, rawGene, cleanGene) {
  return (
    fastaRawToGeneBaseMap.get(`${normSpecies}|${rawGene.toLowerCase()}`) ||
    fastaRawToGeneBaseMap.get(`${normSpecies}|${cleanGene.toLowerCase()}`) ||
    toGeneBase(cleanGene)
  );
}

function extractGoTermsFromDoc(doc) {
  const out = [];
  const seen = new Set();
  const add = (val) => {
    const t = String(val || "").trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };

  if (Array.isArray(doc.terms)) {
    for (const item of doc.terms) add(item);
  }
  if (doc.term) {
    for (const item of String(doc.term).split("|")) add(item);
  }
  return out;
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function buildGoTermsV2Plan(docsIterable, fastaRawToGeneBaseMap, aliasAggregator) {
  const groups = new Map();
  const duplicateIdsToDelete = [];
  let scanned = 0;

  for (const doc of docsIterable) {
    scanned += 1;
    const normSpecies = normalizeSpeciesKey(doc.species);
    const sptype = String(doc.sptype || "").trim().toLowerCase();
    const rawGene = String(doc.gene_raw || doc.gene || "").trim();
    if (!normSpecies || !rawGene || rawGene.toLowerCase() === "gene") {
      continue;
    }

    const cleanGene = cleanGeneId(rawGene);
    const geneBase = resolveDocGeneBase(
      fastaRawToGeneBaseMap,
      normSpecies,
      rawGene,
      cleanGene
    );
    const geneBaseLc = geneBase.toLowerCase();

    aliasAggregator.addEntry({
      species: normSpecies,
      geneBase,
      rawId: rawGene,
      cleanId: cleanGene
    });

    const docTerms = extractGoTermsFromDoc(doc);
    const groupKey = `${normSpecies}|${sptype}|${cleanGene}`;
    const isAlreadyCanonical =
      doc.species === normSpecies &&
      String(doc.sptype || "") === sptype &&
      doc.gene === cleanGene;

    let group = groups.get(groupKey);
    if (!group) {
      group = {
        keepDoc: doc,
        keepIsCanonical: isAlreadyCanonical,
        normSpecies,
        sptype,
        cleanGene,
        geneBase,
        geneBaseLc,
        termsSet: new Set(docTerms),
        nonCleanRawGene: rawGene !== cleanGene ? rawGene : ""
      };
      groups.set(groupKey, group);
    } else {
      if (isAlreadyCanonical && !group.keepIsCanonical) {
        duplicateIdsToDelete.push(group.keepDoc._id);
        group.keepDoc = doc;
        group.keepIsCanonical = true;
      } else {
        duplicateIdsToDelete.push(doc._id);
      }

      for (const t of docTerms) {
        group.termsSet.add(t);
      }
      if (!group.nonCleanRawGene && rawGene !== cleanGene) {
        group.nonCleanRawGene = rawGene;
      }
    }
  }

  const updateOps = [];
  for (const group of groups.values()) {
    const doc = group.keepDoc;
    const mergedTerms = Array.from(group.termsSet);
    const mergedTermStr = mergedTerms.join("|");
    const mergedTermCount = mergedTerms.length;
    const desiredGeneRaw = group.nonCleanRawGene || doc.gene_raw || "";

    const termsChanged =
      !arraysEqual(doc.terms, mergedTerms) ||
      doc.term !== mergedTermStr ||
      doc.term_count !== mergedTermCount;

    const idFieldsChanged =
      doc.species !== group.normSpecies ||
      (group.sptype && doc.sptype !== group.sptype) ||
      doc.gene !== group.cleanGene ||
      doc.gene_base !== group.geneBase ||
      doc.gene_base_lc !== group.geneBaseLc ||
      (desiredGeneRaw &&
        desiredGeneRaw !== group.cleanGene &&
        doc.gene_raw !== desiredGeneRaw);

    if (termsChanged || idFieldsChanged) {
      const $set = {
        species: group.normSpecies,
        gene: group.cleanGene,
        gene_base: group.geneBase,
        gene_base_lc: group.geneBaseLc,
        terms: mergedTerms,
        term: mergedTermStr,
        term_count: mergedTermCount
      };
      if (group.sptype) {
        $set.sptype = group.sptype;
      }
      if (desiredGeneRaw && desiredGeneRaw !== group.cleanGene) {
        $set.gene_raw = desiredGeneRaw;
      }

      updateOps.push({
        updateOne: {
          filter: { _id: doc._id },
          update: { $set }
        }
      });
    }
  }

  return {
    scanned,
    uniqueGroups: groups.size,
    duplicateIdsToDelete,
    updateOps
  };
}

async function standardizeGoTermsV2Collection(
  collection,
  fastaRawToGeneBaseMap,
  aliasAggregator,
  { dryRun }
) {
  const docs = [];
  const cursor = collection.find(
    {},
    {
      projection: {
        _id: 1,
        species: 1,
        sptype: 1,
        gene: 1,
        gene_raw: 1,
        gene_base: 1,
        gene_base_lc: 1,
        term: 1,
        terms: 1,
        term_count: 1
      },
      batchSize: CURSOR_BATCH_SIZE
    }
  );

  for await (const doc of cursor) {
    docs.push(doc);
  }

  const plan = buildGoTermsV2Plan(docs, fastaRawToGeneBaseMap, aliasAggregator);

  if (!dryRun) {
    for (
      let i = 0;
      i < plan.duplicateIdsToDelete.length;
      i += BULK_BATCH_SIZE
    ) {
      const idBatch = plan.duplicateIdsToDelete.slice(i, i + BULK_BATCH_SIZE);
      await collection.deleteMany({ _id: { $in: idBatch } });
    }

    for (let i = 0; i < plan.updateOps.length; i += BULK_BATCH_SIZE) {
      const opBatch = plan.updateOps.slice(i, i + BULK_BATCH_SIZE);
      await collection.bulkWrite(opBatch, { ordered: false });
    }
  }

  return {
    collection: collection.collectionName,
    scanned: plan.scanned,
    mergedDuplicatesDeleted: plan.duplicateIdsToDelete.length,
    updatedDocs: plan.updateOps.length,
    dryRun
  };
}

async function standardizeAnnotationCollection(
  collection,
  fastaRawToGeneBaseMap,
  aliasAggregator,
  { dryRun }
) {
  const cursor = collection.find(
    {},
    {
      projection: {
        _id: 1,
        species: 1,
        gene: 1,
        gene_raw: 1,
        gene_base: 1,
        gene_base_lc: 1
      },
      batchSize: CURSOR_BATCH_SIZE
    }
  );

  let scanned = 0;
  let updatedDocs = 0;
  let ops = [];

  for await (const doc of cursor) {
    scanned += 1;
    const normSpecies = normalizeSpeciesKey(doc.species);
    const rawGene = String(doc.gene_raw || doc.gene || "").trim();
    if (!normSpecies || !rawGene || rawGene.toLowerCase() === "gene") {
      continue;
    }

    const cleanGene = cleanGeneId(rawGene);
    const geneBase = resolveDocGeneBase(
      fastaRawToGeneBaseMap,
      normSpecies,
      rawGene,
      cleanGene
    );
    const geneBaseLc = geneBase.toLowerCase();

    aliasAggregator.addEntry({
      species: normSpecies,
      geneBase,
      rawId: rawGene,
      cleanId: cleanGene
    });

    const needsUpdate =
      doc.species !== normSpecies ||
      doc.gene !== cleanGene ||
      doc.gene_base !== geneBase ||
      doc.gene_base_lc !== geneBaseLc ||
      (rawGene !== cleanGene && doc.gene_raw !== rawGene);

    if (!needsUpdate) {
      continue;
    }

    updatedDocs += 1;
    if (!dryRun) {
      const $set = {
        species: normSpecies,
        gene: cleanGene,
        gene_base: geneBase,
        gene_base_lc: geneBaseLc
      };
      if (rawGene !== cleanGene) {
        $set.gene_raw = rawGene;
      }
      ops.push({
        updateOne: {
          filter: { _id: doc._id },
          update: { $set }
        }
      });

      if (ops.length >= BULK_BATCH_SIZE) {
        await collection.bulkWrite(ops, { ordered: false });
        ops = [];
      }
    }
  }

  if (!dryRun && ops.length > 0) {
    await collection.bulkWrite(ops, { ordered: false });
  }

  return {
    collection: collection.collectionName,
    scanned,
    updatedDocs,
    dryRun
  };
}

async function step4StandardizeCollections(
  db,
  collectionsToProcess,
  fastaRawToGeneBaseMap,
  aliasAggregator,
  { dryRun }
) {
  const results = [];
  for (const colName of collectionsToProcess) {
    const col = db.collection(colName);
    if (colName === "go_terms_v2") {
      const res = await standardizeGoTermsV2Collection(
        col,
        fastaRawToGeneBaseMap,
        aliasAggregator,
        { dryRun }
      );
      results.push(res);
    } else {
      const res = await standardizeAnnotationCollection(
        col,
        fastaRawToGeneBaseMap,
        aliasAggregator,
        { dryRun }
      );
      results.push(res);
    }
  }
  return results;
}

async function ensureAliasIndexes(collection) {
  await collection.createIndex(
    { species: 1, gene_base_lc: 1 },
    { unique: true, name: "species_1_gene_base_lc_1" }
  );
  await collection.createIndex(
    { species: 1, lookup_lc: 1 },
    { name: "species_1_lookup_lc_1" }
  );
  await collection.createIndex({ lookup_lc: 1 }, { name: "lookup_lc_1" });
}

async function step5WriteGeneAliases(
  db,
  aliasAggregator,
  { dryRun, isPartialCollectionRun }
) {
  const totalAliases = aliasAggregator.size;
  if (dryRun) {
    return {
      action: isPartialCollectionRun ? "plan_merge_gene_aliases" : "plan_atomic_swap_gene_aliases",
      totalAliases
    };
  }

  if (isPartialCollectionRun) {
    const aliasCol = db.collection("gene_aliases");
    await ensureAliasIndexes(aliasCol);
    let ops = [];
    let upserted = 0;
    for (const doc of aliasAggregator.buildDocuments()) {
      upserted += 1;
      ops.push({
        updateOne: {
          filter: { species: doc.species, gene_base_lc: doc.gene_base_lc },
          update: {
            $setOnInsert: {
              species: doc.species,
              gene_base: doc.gene_base,
              gene_base_lc: doc.gene_base_lc,
              primary_clean: doc.primary_clean
            },
            $addToSet: {
              clean_ids: { $each: doc.clean_ids },
              raw_ids: { $each: doc.raw_ids },
              lookup_lc: { $each: doc.lookup_lc }
            }
          },
          upsert: true
        }
      });
      if (ops.length >= BULK_BATCH_SIZE) {
        await aliasCol.bulkWrite(ops, { ordered: false });
        ops = [];
      }
    }
    if (ops.length > 0) {
      await aliasCol.bulkWrite(ops, { ordered: false });
    }
    return {
      action: "merged_gene_aliases",
      totalAliases: upserted
    };
  }

  await db.db.dropCollection("gene_aliases_tmp").catch(() => {});
  await db.db.createCollection("gene_aliases_tmp");
  const tmpCol = db.collection("gene_aliases_tmp");

  let batch = [];
  let inserted = 0;
  for (const doc of aliasAggregator.buildDocuments()) {
    batch.push(doc);
    inserted += 1;
    if (batch.length >= BULK_BATCH_SIZE) {
      await tmpCol.insertMany(batch, { ordered: false });
      batch = [];
    }
  }
  if (batch.length > 0) {
    await tmpCol.insertMany(batch, { ordered: false });
  }

  await ensureAliasIndexes(tmpCol);
  await db.db.collection("gene_aliases_tmp").rename("gene_aliases", { dropTarget: true });

  return {
    action: "atomic_swap_gene_aliases",
    totalAliases: inserted
  };
}

function sameKeyPattern(keyObjA, keyObjB) {
  const entriesA = Object.entries(keyObjA || {});
  const entriesB = Object.entries(keyObjB || {});
  if (entriesA.length !== entriesB.length) return false;
  for (let i = 0; i < entriesA.length; i += 1) {
    if (entriesA[i][0] !== entriesB[i][0] || entriesA[i][1] !== entriesB[i][1]) {
      return false;
    }
  }
  return true;
}

async function ensureCollectionIndexSafe(collection, spec, options, { dryRun }) {
  const colName = collection.collectionName;
  if (dryRun) {
    return { collection: colName, spec, options, action: "plan" };
  }
  const existing = await collection.indexes().catch(() => []);
  const match = existing.find((idx) => sameKeyPattern(idx.key, spec));
  if (match) {
    return { collection: colName, spec, action: "exists", name: match.name };
  }
  const result = await collection.createIndex(spec, options);
  return { collection: colName, spec, action: "created", result };
}

async function step6EnsureAnnotationIndexes(db, collectionsToProcess, { dryRun }) {
  const actions = [];
  for (const colName of collectionsToProcess) {
    const col = db.collection(colName);
    actions.push(
      await ensureCollectionIndexSafe(
        col,
        { species: 1, gene_base_lc: 1 },
        { name: "species_1_gene_base_lc_1" },
        { dryRun }
      )
    );
    actions.push(
      await ensureCollectionIndexSafe(
        col,
        { species: 1, gene: 1 },
        { name: "species_1_gene_1" },
        { dryRun }
      )
    );
  }
  return actions;
}

async function runStandardization(args) {
  const db = useDb("hpinetdb");
  const allCols = await db.db.listCollections({}, { nameOnly: true }).toArray();
  const existingSet = new Set(allCols.map((c) => String(c.name || "")));

  const isPartialCollectionRun = args.collections.length > 0;
  const targetAnnotationCollections = (
    isPartialCollectionRun
      ? ALL_ANNOTATION_AND_GO_COLLECTIONS.filter((c) => args.collections.includes(c))
      : ALL_ANNOTATION_AND_GO_COLLECTIONS
  ).filter((c) => existingSet.has(c));

  const aliasAggregator = createAliasAggregator();

  const domainRenames = await step1RenameLegacyDomainCollections(db, {
    dryRun: args.dryRun,
    targetCollections: args.collections
  });

  const { fastaRawToGeneBaseMap, summary: fastaSummary } =
    await step2ScanFastaFiles({
      skipFasta: args.skipFasta,
      aliasAggregator
    });

  const junkCleanup = await step3RemoveHeaderJunk(
    db,
    targetAnnotationCollections,
    { dryRun: args.dryRun }
  );

  const collectionUpdates = await step4StandardizeCollections(
    db,
    targetAnnotationCollections,
    fastaRawToGeneBaseMap,
    aliasAggregator,
    { dryRun: args.dryRun }
  );

  const aliasResult = await step5WriteGeneAliases(db, aliasAggregator, {
    dryRun: args.dryRun,
    isPartialCollectionRun
  });

  const indexActions = await step6EnsureAnnotationIndexes(
    db,
    targetAnnotationCollections,
    { dryRun: args.dryRun }
  );

  return {
    dryRun: args.dryRun,
    skipFasta: args.skipFasta,
    collectionsFilter: args.collections,
    domainRenames,
    fastaSummary,
    junkCleanup,
    collectionUpdates,
    aliasResult,
    indexActionsCount: indexActions.length
  };
}

async function main() {
  const args = parseArgs(process.argv);
  await connectMongo();
  const report = await runStandardization(args);
  console.log(JSON.stringify(report, null, 2));
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch(async (error) => {
    console.error("Failed to standardize DB and IDs:", error);
    try {
      await mongoose.disconnect();
    } catch (_) {
      // ignore disconnect errors on failure
    }
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  createAliasAggregator,
  computeCanonicalGeneBaseFromFastaHeader,
  buildGoTermsV2Plan,
  runStandardization
};
