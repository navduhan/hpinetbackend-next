const { useDb, getOrCreateModel } = require("../db/mongoose");
const { HttpError } = require("../errors/HttpError");
const { parsePaging } = require("../utils/pagination");
const { toGeneList, toGeneCsv } = require("../utils/genes");
const { parseGeneId, cleanGeneId } = require("../utils/geneIds");
const {
  normalizeSpeciesKey,
  parseHostPathogenKey,
  resolveDomainCollectionName
} = require("../utils/speciesRegistry");
const { findGenesFromKeyword } = require("./annotationService");
const { resolveAliases } = require("./aliasService");
const { scoreRowsConfidence } = require("../utils/confidence");
const {
  wheatSchema,
  goppiSchema,
  phyloSchema,
  domainSchema,
  consensusSchema
} = require("../models/resultSchemas");

function asPositiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function asNonNegativeInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

const DOMAIN_CACHE_TTL_MS = asPositiveInt(process.env.DOMAIN_CACHE_TTL_MS, 60000);
const DOMAIN_CACHE_MAX_ENTRIES = asPositiveInt(process.env.DOMAIN_CACHE_MAX_ENTRIES, 1000);
const RESULT_CACHE_TTL_MS = asPositiveInt(process.env.RESULT_CACHE_TTL_MS, 30000);
const RESULT_CACHE_MAX_ENTRIES = asPositiveInt(process.env.RESULT_CACHE_MAX_ENTRIES, 500);
const RESULT_SUMMARY_TTL_MS = asPositiveInt(
  process.env.RESULT_SUMMARY_CACHE_TTL_MS,
  5 * 60 * 1000
);
const RESULT_SUMMARY_MAX_ENTRIES = 1000;

const domainCache = new Map();
const resultCache = new Map();
const resultSummaryCache = new Map();

let lastDomainResultTs = 0;

function nextDomainResultCollectionName() {
  const now = Date.now();
  lastDomainResultTs = now > lastDomainResultTs ? now : lastDomainResultTs + 1;
  return `hpinet${lastDomainResultTs}results`;
}

function getMapCacheEntry(map, key) {
  const entry = map.get(key);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt <= Date.now()) {
    map.delete(key);
    return undefined;
  }
  map.delete(key);
  map.set(key, entry);
  return entry.value;
}

function setMapCacheEntry(map, key, value, ttlMs, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, {
    value,
    expiresAt: Date.now() + ttlMs
  });

  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) {
      break;
    }
    map.delete(oldestKey);
  }
}

function getCacheEntry(key) {
  return getMapCacheEntry(domainCache, key);
}

function setCacheEntry(key, value) {
  setMapCacheEntry(domainCache, key, value, DOMAIN_CACHE_TTL_MS, DOMAIN_CACHE_MAX_ENTRIES);
}

function getResultCacheEntry(key) {
  return getMapCacheEntry(resultCache, key);
}

function setResultCacheEntry(key, value) {
  setMapCacheEntry(resultCache, key, value, RESULT_CACHE_TTL_MS, RESULT_CACHE_MAX_ENTRIES);
}

function getResultSummaryCacheEntry(key) {
  return getMapCacheEntry(resultSummaryCache, key);
}

function setResultSummaryCacheEntry(key, value) {
  setMapCacheEntry(
    resultSummaryCache,
    key,
    value,
    RESULT_SUMMARY_TTL_MS,
    RESULT_SUMMARY_MAX_ENTRIES
  );
}

function getCategorySchema(category) {
  if (category === "interolog") return wheatSchema;
  if (category === "consensus") return consensusSchema;
  if (category === "gosim" || category === "go") return goppiSchema;
  if (category === "phylo") return phyloSchema;
  throw new HttpError(400, `Invalid category: ${category}`);
}

function escapeRegex(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeQueryText(q) {
  return String(q || "").trim().replace(/\s+/g, " ");
}

function cleanInteractionRow(row) {
  if (!row || typeof row !== "object") {
    return row;
  }
  const next = { ...row };
  if (typeof next.Host_Protein === "string" && next.Host_Protein) {
    next.Host_Protein = cleanGeneId(next.Host_Protein);
  }
  if (typeof next.Pathogen_Protein === "string" && next.Pathogen_Protein) {
    next.Pathogen_Protein = cleanGeneId(next.Pathogen_Protein);
  }
  return next;
}

function countUniqueCleaned(values) {
  const unique = new Set();
  for (const val of values || []) {
    const cleaned = cleanGeneId(val);
    if (cleaned) {
      unique.add(cleaned);
    }
  }
  return unique.size;
}

function buildQuickSearchClause(q, fields) {
  const keyword = normalizeQueryText(q);
  if (!keyword) {
    return null;
  }
  const regex = new RegExp(escapeRegex(keyword), "i");
  const orClauses = fields.map((field) => ({ [field]: regex }));

  if (!/\s/.test(keyword) && keyword.length >= 3) {
    const parsed = parseGeneId(keyword);
    const extraTokens = new Set();
    if (parsed.clean && parsed.clean.toLowerCase() !== keyword.toLowerCase()) {
      extraTokens.add(parsed.clean);
    }
    if (parsed.base && parsed.base.toLowerCase() !== keyword.toLowerCase()) {
      extraTokens.add(parsed.base);
    }
    for (const token of extraTokens) {
      const tokenRegex = new RegExp(escapeRegex(token), "i");
      orClauses.push({ Host_Protein: tokenRegex });
      orClauses.push({ Pathogen_Protein: tokenRegex });
    }
  }

  return { $or: orClauses };
}

function withClause(baseQuery, clause) {
  if (!clause) {
    return baseQuery;
  }
  if (!baseQuery || Object.keys(baseQuery).length === 0) {
    return clause;
  }
  return {
    $and: [baseQuery, clause]
  };
}

function withQuickSearch(baseQuery, q, fields) {
  return withClause(baseQuery, buildQuickSearchClause(q, fields));
}

function getResultSearchFields(category) {
  if (category === "go" || category === "gosim") {
    return ["Host_Protein", "Pathogen_Protein", "Host_GO", "Pathogen_GO"];
  }
  if (category === "phylo") {
    return ["Host_Protein", "Pathogen_Protein", "Host_Pattern", "Pathogen_Pattern"];
  }
  return [
    "Host_Protein",
    "Pathogen_Protein",
    "ProteinA",
    "ProteinB",
    "intdb_x",
    "intdb",
    "Method",
    "Type",
    "PMID"
  ];
}

function getProjectionFields(category) {
  const c = String(category || "").toLowerCase();
  if (c === "go" || c === "gosim") {
    return {
      Host_Protein: 1,
      Pathogen_Protein: 1,
      Host_GO: 1,
      Pathogen_GO: 1,
      Score: 1,
      score: 1,
      Confidence: 1
    };
  }
  if (c === "phylo") {
    return {
      Host_Protein: 1,
      Pathogen_Protein: 1,
      Score: 1,
      score: 1,
      Confidence: 1,
      Host_Pattern: 1,
      Pathogen_Pattern: 1
    };
  }
  if (c === "domain") {
    return {
      Host_Protein: 1,
      Pathogen_Protein: 1,
      ProteinA: 1,
      ProteinB: 1,
      Score: 1,
      score: 1,
      Confidence: 1,
      intdb: 1,
      DomainA_name: 1,
      DomianA_name: 1,
      DomainA_desc: 1,
      DomianA_desc: 1,
      DomainA_interpro: 1,
      DomianA_interpro: 1,
      DomainB_name: 1,
      DomianB_name: 1,
      DomainB_desc: 1,
      DomianB_desc: 1,
      DomainB_interpro: 1,
      DomianB_interpro: 1
    };
  }
  if (c === "consensus") {
    return {
      Host_Protein: 1,
      Pathogen_Protein: 1,
      ProteinA: 1,
      ProteinB: 1,
      ProteinA_x: 1,
      ProteinB_x: 1,
      ProteinA_y: 1,
      ProteinB_y: 1,
      Method: 1,
      Type: 1,
      Confidence: 1,
      Score: 1,
      score: 1,
      PMID: 1,
      intdb_x: 1,
      intdb: 1,
      DomainA_name: 1,
      DomianA_name: 1,
      DomainA_desc: 1,
      DomianA_desc: 1,
      DomainA_interpro: 1,
      DomianA_interpro: 1,
      DomainB_name: 1,
      DomianB_name: 1,
      DomainB_desc: 1,
      DomianB_desc: 1,
      DomainB_interpro: 1,
      DomianB_interpro: 1
    };
  }
  return {
    Host_Protein: 1,
    Pathogen_Protein: 1,
    ProteinA: 1,
    ProteinB: 1,
    Method: 1,
    Type: 1,
    Confidence: 1,
    Score: 1,
    score: 1,
    PMID: 1,
    intdb_x: 1,
    intdb: 1
  };
}

function getResultModel(resultId, category) {
  if (!resultId) {
    throw new HttpError(400, "Missing required query param: results");
  }
  const schema = getCategorySchema(category);
  const db = useDb("hpinet_results");
  return getOrCreateModel(db, resultId, schema);
}

function inferCategoryFromRows(rows, fallback = "interolog") {
  if (!Array.isArray(rows) || rows.length === 0) {
    return fallback;
  }
  const row = rows[0] || {};
  if ("Host_GO" in row || "Pathogen_GO" in row) return "go";
  if ("Host_Pattern" in row || "Pathogen_Pattern" in row) return "phylo";
  if ("DomianA_interpro" in row || "DomainA_interpro" in row || "intdb" in row) {
    if ("intdb_x" in row || "Method" in row) return "consensus";
    return "domain";
  }
  if ("intdb_x" in row || "Method" in row || "PMID" in row) return "interolog";
  return fallback;
}

const BASE_RESULT_FILTER = Object.freeze({
  result: { $ne: "no results" },
  Host_Protein: { $exists: true, $nin: [null, ""] }
});

function isMeaningfulInteractionRow(row) {
  if (!row || typeof row !== "object") return false;
  if (String(row.result || "").toLowerCase() === "no results") return false;
  return Boolean(
    row.Host_Protein ||
      row.Pathogen_Protein ||
      row.ProteinA ||
      row.ProteinB
  );
}

async function getResults({ resultId, category, page, size, q }) {
  const normalizedQ = normalizeQueryText(q);
  const cacheKey = JSON.stringify({
    type: "results",
    resultId,
    category,
    page,
    size,
    q: normalizedQ
  });
  const cached = getResultCacheEntry(cacheKey);
  if (cached) {
    return cached;
  }

  const model = getResultModel(resultId, category);
  const query = withQuickSearch({ ...BASE_RESULT_FILTER }, normalizedQ, getResultSearchFields(category));
  const projection = getProjectionFields(category);
  const { pageSize, skip } = parsePaging(page, size, { defaultSize: 1000, maxSize: 10000 });

  const summaryKey = `result-summary|${resultId}|${category}|${normalizedQ}`;
  const cachedSummary = getResultSummaryCacheEntry(summaryKey);

  const summaryPromise = cachedSummary
    ? Promise.resolve(cachedSummary)
    : Promise.all([
        model.countDocuments(query),
        model.distinct("Host_Protein", query),
        model.distinct("Pathogen_Protein", query)
      ]).then(([total, host, pathogen]) => {
        const summary = {
          total,
          hostcount: countUniqueCleaned(host),
          pathogencount: countUniqueCleaned(pathogen)
        };
        setResultSummaryCacheEntry(summaryKey, summary);
        return summary;
      });

  const [rawResults, summary] = await Promise.all([
    model.find(query, projection).limit(pageSize).skip(skip).lean().exec(),
    summaryPromise
  ]);

  const cleanedRows = rawResults.filter(isMeaningfulInteractionRow).map(cleanInteractionRow);
  const results = scoreRowsConfidence(cleanedRows, category);
  const response = {
    results,
    total: summary.total,
    hostcount: summary.hostcount,
    pathogencount: summary.pathogencount
  };
  setResultCacheEntry(cacheKey, response);
  return response;
}

async function getNetwork({ resultId, category, limit, offset, sort }) {
  if (!resultId) {
    throw new HttpError(400, "Missing required query param: results");
  }

  const safeLimit = Math.min(asPositiveInt(limit, 5000), 10000);
  const safeOffset = asNonNegativeInt(offset, 0);
  const safeSort = String(sort || "confidence_desc").toLowerCase();
  const sortSpec =
    safeSort === "recent"
      ? { _id: -1 }
      : { Confidence: -1, Score: -1, score: -1, _id: -1 };

  const cacheKey = JSON.stringify({
    type: "network",
    resultId,
    category: String(category || ""),
    limit: safeLimit,
    offset: safeOffset,
    sort: safeSort
  });
  const cached = getResultCacheEntry(cacheKey);
  if (cached) {
    return cached;
  }

  const db = useDb("hpinet_results");
  const model = getOrCreateModel(db, resultId, wheatSchema);

  const totalCacheKey = `network-total|${resultId}`;
  const cachedTotal = getResultSummaryCacheEntry(totalCacheKey);
  const totalPromise =
    cachedTotal !== undefined
      ? Promise.resolve(cachedTotal)
      : model.countDocuments(BASE_RESULT_FILTER).then((cnt) => {
          setResultSummaryCacheEntry(totalCacheKey, cnt);
          return cnt;
        });

  const [rawResults, total] = await Promise.all([
    model
      .find(BASE_RESULT_FILTER, getProjectionFields(category || "interolog"))
      .sort(sortSpec)
      .skip(safeOffset)
      .limit(safeLimit)
      .lean()
      .exec(),
    totalPromise
  ]);

  const cleanedRows = rawResults.filter(isMeaningfulInteractionRow).map(cleanInteractionRow);
  const resolvedCategory = inferCategoryFromRows(cleanedRows, category || "interolog");
  const results = scoreRowsConfidence(cleanedRows, resolvedCategory);
  const hostSet = new Set(results.map((row) => row.Host_Protein).filter(Boolean));
  const pathogenSet = new Set(results.map((row) => row.Pathogen_Protein).filter(Boolean));
  const returned = results.length;
  const hasMore = returned > 0 && safeOffset + returned < total;
  const response = {
    results,
    total,
    returned,
    offset: safeOffset,
    limit: safeLimit,
    hasMore,
    nextOffset: hasMore ? safeOffset + returned : null,
    hostcount: hostSet.size,
    pathogencount: pathogenSet.size
  };
  setResultCacheEntry(cacheKey, response);
  return response;
}

async function downloadResults({ resultId, category }) {
  if (!resultId) {
    throw new HttpError(400, "Missing required query param: results");
  }
  const db = useDb("hpinet_results");
  const model = getOrCreateModel(db, resultId, wheatSchema);
  const rawResults = await model
    .find(BASE_RESULT_FILTER, getProjectionFields(category || "interolog"))
    .lean()
    .exec();
  const cleanedRows = rawResults.filter(isMeaningfulInteractionRow).map(cleanInteractionRow);
  const resolvedCategory = inferCategoryFromRows(cleanedRows, category || "interolog");
  const results = scoreRowsConfidence(cleanedRows, resolvedCategory);
  return { results };
}

async function getDomainModel(speciesKey) {
  if (!speciesKey) {
    throw new HttpError(400, "Missing required body field: species");
  }
  const db = useDb("hpinetdb");
  const table = await resolveDomainCollectionName(db, speciesKey);
  return getOrCreateModel(db, table, domainSchema);
}

function resolvePairSpeciesFromBody(body) {
  const parsedPair = parseHostPathogenKey(body.species);
  const hostSpecies = normalizeSpeciesKey(body.host || parsedPair.hostLc);
  const pathogenSpecies = normalizeSpeciesKey(body.pathogen || parsedPair.pathogenLc);
  return { hostSpecies, pathogenSpecies };
}

const DOMAIN_SEARCH_FIELDS = [
  "Host_Protein",
  "Pathogen_Protein",
  "ProteinA",
  "ProteinB",
  "DomainA_name",
  "DomianA_name",
  "DomainA_desc",
  "DomianA_desc",
  "DomainA_interpro",
  "DomianA_interpro",
  "DomainB_name",
  "DomianB_name",
  "DomainB_desc",
  "DomianB_desc",
  "DomainB_interpro",
  "DomianB_interpro",
  "intdb"
];

async function buildDomainQuickSearchClause(q, hostSpecies, pathogenSpecies) {
  const keyword = normalizeQueryText(q);
  if (!keyword) {
    return null;
  }

  const regex = new RegExp(escapeRegex(keyword), "i");
  const orClauses = DOMAIN_SEARCH_FIELDS.map((field) => ({ [field]: regex }));

  if (!/\s/.test(keyword) && keyword.length >= 3) {
    const parsed = parseGeneId(keyword);
    const [hostAliases, pathogenAliases] = await Promise.all([
      hostSpecies
        ? resolveAliases({ species: hostSpecies, genes: [keyword] })
        : Promise.resolve({ rawVariants: [], cleanVariants: [] }),
      pathogenSpecies
        ? resolveAliases({ species: pathogenSpecies, genes: [keyword] })
        : Promise.resolve({ rawVariants: [], cleanVariants: [] })
    ]);

    const hostCandidates = Array.from(
      new Set([...hostAliases.rawVariants, ...hostAliases.cleanVariants])
    ).filter(Boolean);
    const pathogenCandidates = Array.from(
      new Set([...pathogenAliases.rawVariants, ...pathogenAliases.cleanVariants])
    ).filter(Boolean);

    if (hostCandidates.length > 0) {
      orClauses.push({ Host_Protein: { $in: hostCandidates } });
    }
    if (pathogenCandidates.length > 0) {
      orClauses.push({ Pathogen_Protein: { $in: pathogenCandidates } });
    }

    if (parsed.base && parsed.base.toLowerCase() !== keyword.toLowerCase()) {
      const baseRegex = new RegExp(escapeRegex(parsed.base), "i");
      orClauses.push({ Host_Protein: baseRegex });
      orClauses.push({ Pathogen_Protein: baseRegex });
    }
  }

  return { $or: orClauses };
}

async function resolveDomainGenes(body) {
  if (body.searchType !== "keyword") {
    return toGeneList(body.genes);
  }
  const { hostSpecies, pathogenSpecies } = resolvePairSpeciesFromBody(body);
  const species = body.ids === "host" ? hostSpecies : pathogenSpecies;
  return findGenesFromKeyword({
    anotType: body.anotType,
    ids: body.ids,
    species,
    keyword: body.keyword
  });
}

async function buildDomainQuery(body, rawGenes) {
  const { hostSpecies, pathogenSpecies } = resolvePairSpeciesFromBody(body);
  const baseQuery = {};

  const intdb = Array.isArray(body.intdb)
    ? Array.from(
        new Set(
          body.intdb
            .map((item) => String(item || "").trim())
            .filter(Boolean)
            .flatMap((item) => [item, item.toUpperCase(), item.toLowerCase()])
        )
      )
    : [];

  if (intdb.length > 0) {
    baseQuery.intdb = { $in: intdb };
  }

  const idt = String(body.idt || "").toLowerCase();
  if (rawGenes.length > 0 || Boolean(body.keyword && body.searchType === "keyword")) {
    let expandedGenes = [];
    if (rawGenes.length > 0) {
      const targetSpecies = idt === "host" ? hostSpecies : pathogenSpecies;
      const { rawVariants, cleanVariants } = await resolveAliases({
        species: targetSpecies,
        genes: rawGenes
      });
      expandedGenes = Array.from(
        new Set([...rawVariants, ...cleanVariants])
      ).filter(Boolean);
    }

    if (idt === "host") {
      baseQuery.Host_Protein = { $in: expandedGenes };
    } else if (idt === "pathogen") {
      baseQuery.Pathogen_Protein = { $in: expandedGenes };
    }
  }

  const quickClause = await buildDomainQuickSearchClause(
    body.q,
    hostSpecies,
    pathogenSpecies
  );
  return withClause(baseQuery, quickClause);
}

function buildDomainQuerySignature({ model, body, genes }) {
  return JSON.stringify({
    collection: model.collection.name,
    species: String(body.species || "").toLowerCase(),
    idt: String(body.idt || "").toLowerCase(),
    searchType: String(body.searchType || ""),
    keyword: String(body.keyword || ""),
    anotType: String(body.anotType || ""),
    ids: String(body.ids || ""),
    host: String(body.host || ""),
    pathogen: String(body.pathogen || ""),
    q: normalizeQueryText(body.q),
    intdb: Array.isArray(body.intdb)
      ? [...body.intdb].map((item) => String(item || "")).sort()
      : [],
    genes: [...genes].sort()
  });
}

async function getDomainDownload(body) {
  const model = await getDomainModel(body.species);
  const rawGenes = await resolveDomainGenes(body);
  const query = await buildDomainQuery(body, rawGenes);
  const rawResults = await model.find(query).lean().exec();
  const results = rawResults.map(cleanInteractionRow);
  return { results };
}

async function getDomainResults(body) {
  const model = await getDomainModel(body.species);
  const resultsDb = useDb("hpinet_results");
  const { pageSize, skip } = parsePaging(body.page, body.size, {
    defaultSize: 10,
    maxSize: 1000
  });

  const rawGenes = await resolveDomainGenes(body);
  const cleanGenes = Array.from(new Set(rawGenes.map(cleanGeneId).filter(Boolean)));
  const query = await buildDomainQuery(body, rawGenes);

  const signature = buildDomainQuerySignature({ model, body, genes: cleanGenes });
  const summaryKey = `domain-summary|${signature}`;
  const resultIdKey = `domain-resultid|${signature}`;
  const pageKey = `domain-page|${signature}|${skip}|${pageSize}`;

  const cachedPage = getCacheEntry(pageKey);
  if (cachedPage) {
    return cachedPage;
  }

  const cachedSummary = getCacheEntry(summaryKey);
  const summaryPromise = cachedSummary
    ? Promise.resolve(cachedSummary)
    : Promise.all([
        model.countDocuments(query),
        model.distinct("Host_Protein", query),
        model.distinct("Pathogen_Protein", query)
      ]).then(([total, host, pathogen]) => {
        const summary = {
          total,
          hostcount: countUniqueCleaned(host),
          pathogencount: countUniqueCleaned(pathogen)
        };
        setCacheEntry(summaryKey, summary);
        return summary;
      });

  const [rawResults, summary] = await Promise.all([
    model.find(query).limit(pageSize).skip(skip).lean().exec(),
    summaryPromise
  ]);

  const cleanedRows = rawResults.map(cleanInteractionRow);
  const results = scoreRowsConfidence(cleanedRows, "domain");

  let tableName = getCacheEntry(resultIdKey);
  if (!tableName) {
    tableName = nextDomainResultCollectionName();
    setCacheEntry(resultIdKey, tableName);
    if (skip === 0 && results.length > 0) {
      const collection = resultsDb.collection(tableName);
      const insertDocs = results.map(({ _id, ...rest }) => rest);
      await collection.insertMany(insertDocs, { ordered: false });
    }
  }

  const response = {
    results,
    total: summary.total,
    hostcount: summary.hostcount,
    pathogencount: summary.pathogencount,
    resultid: tableName,
    genes: toGeneCsv(cleanGenes)
  };
  setCacheEntry(pageKey, response);
  return response;
}

module.exports = {
  getResults,
  getNetwork,
  downloadResults,
  getDomainResults,
  getDomainDownload,
  getDomainModel
};
