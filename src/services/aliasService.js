const { mongoose, useDb } = require("../db/mongoose");
const { parseGeneId, deterministicRawVariants } = require("../utils/geneIds");
const { normalizeSpeciesKey } = require("../utils/speciesRegistry");
const { toGeneList } = require("../utils/genes");

function asPositiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const POSITIVE_TTL_MS = asPositiveInt(process.env.ALIAS_CACHE_TTL_MS, 5 * 60 * 1000);
const NEGATIVE_TTL_MS = asPositiveInt(process.env.ALIAS_NEGATIVE_CACHE_TTL_MS, 30 * 1000);
const MAX_CACHE_ENTRIES = asPositiveInt(process.env.ALIAS_CACHE_MAX_ENTRIES, 25000);
const QUERY_CHUNK_SIZE = 1000;

const tokenCache = new Map();

function getCachedToken(key, now) {
  const entry = tokenCache.get(key);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt <= now) {
    tokenCache.delete(key);
    return undefined;
  }
  // Refresh LRU recency
  tokenCache.delete(key);
  tokenCache.set(key, entry);
  return entry;
}

function setCachedToken(key, value, ttlMs) {
  if (tokenCache.has(key)) {
    tokenCache.delete(key);
  }
  tokenCache.set(key, {
    ...value,
    expiresAt: Date.now() + ttlMs
  });
  while (tokenCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = tokenCache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    tokenCache.delete(oldestKey);
  }
}

function clearAliasCache() {
  tokenCache.clear();
}

function chunkArray(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function resolveAliases({ species, genes, db } = {}) {
  const geneList = Array.isArray(genes)
    ? genes.map((item) => String(item ?? "").trim()).filter(Boolean)
    : toGeneList(genes);

  if (geneList.length === 0) {
    return {
      rawVariants: [],
      cleanVariants: [],
      baseLcVariants: []
    };
  }

  const normSpecies = normalizeSpeciesKey(
    String(species ?? "").replace(/^interolog_/i, "")
  );

  const rawSet = new Set();
  const cleanSet = new Set();
  const baseLcSet = new Set();
  const lookupTokens = new Set();

  for (const gene of geneList) {
    const parsed = parseGeneId(gene);
    if (!parsed.raw) continue;

    for (const variant of deterministicRawVariants(parsed.raw, normSpecies)) {
      rawSet.add(variant);
    }
    if (parsed.clean) {
      cleanSet.add(parsed.clean);
    }
    if (parsed.baseLc) {
      baseLcSet.add(parsed.baseLc);
    }

    lookupTokens.add(parsed.raw.toLowerCase());
    if (parsed.cleanLc) lookupTokens.add(parsed.cleanLc);
    if (parsed.baseLc) lookupTokens.add(parsed.baseLc);
  }

  const now = Date.now();
  const missingTokens = [];

  for (const token of lookupTokens) {
    const cacheKey = `${normSpecies}|${token}`;
    const hit = getCachedToken(cacheKey, now);
    if (hit !== undefined) {
      for (const r of hit.rawIds) rawSet.add(r);
      for (const c of hit.cleanIds) cleanSet.add(c);
      for (const b of hit.baseLcIds) baseLcSet.add(b);
    } else {
      missingTokens.push(token);
    }
  }

  const canQueryMongo =
    missingTokens.length > 0 &&
    (Boolean(db) || mongoose.connection.readyState === 1);

  if (canQueryMongo) {
    try {
      const targetDb = db || useDb("hpinetdb");
      const collection = targetDb.collection("gene_aliases");
      const tokenBuckets = new Map();

      for (const tokenChunk of chunkArray(missingTokens, QUERY_CHUNK_SIZE)) {
        const filter = normSpecies
          ? { species: normSpecies, lookup_lc: { $in: tokenChunk } }
          : { lookup_lc: { $in: tokenChunk } };

        const docs = await collection
          .find(filter, {
            projection: {
              _id: 0,
              gene_base_lc: 1,
              primary_clean: 1,
              clean_ids: 1,
              raw_ids: 1,
              lookup_lc: 1
            }
          })
          .toArray();

        for (const doc of docs) {
          const docRaw = [];
          const docClean = [];
          const docBaseLc = [];

          if (Array.isArray(doc.raw_ids)) {
            for (const item of doc.raw_ids) {
              if (item) {
                docRaw.push(item);
                rawSet.add(item);
              }
            }
          }
          if (Array.isArray(doc.clean_ids)) {
            for (const item of doc.clean_ids) {
              if (item) {
                docClean.push(item);
                cleanSet.add(item);
                rawSet.add(item);
              }
            }
          }
          if (doc.primary_clean) {
            docClean.push(doc.primary_clean);
            cleanSet.add(doc.primary_clean);
            rawSet.add(doc.primary_clean);
          }
          if (doc.gene_base_lc) {
            docBaseLc.push(doc.gene_base_lc);
            baseLcSet.add(doc.gene_base_lc);
          }

          if (Array.isArray(doc.lookup_lc)) {
            for (const lk of doc.lookup_lc) {
              const keyLc = String(lk || "").toLowerCase();
              if (!keyLc) continue;
              let bucket = tokenBuckets.get(keyLc);
              if (!bucket) {
                bucket = {
                  rawIds: new Set(),
                  cleanIds: new Set(),
                  baseLcIds: new Set()
                };
                tokenBuckets.set(keyLc, bucket);
              }
              for (const r of docRaw) bucket.rawIds.add(r);
              for (const c of docClean) bucket.cleanIds.add(c);
              for (const b of docBaseLc) bucket.baseLcIds.add(b);
            }
          }
        }
      }

      for (const token of missingTokens) {
        const cacheKey = `${normSpecies}|${token}`;
        const bucket = tokenBuckets.get(token);
        if (bucket) {
          setCachedToken(
            cacheKey,
            {
              rawIds: Array.from(bucket.rawIds),
              cleanIds: Array.from(bucket.cleanIds),
              baseLcIds: Array.from(bucket.baseLcIds)
            },
            POSITIVE_TTL_MS
          );
        } else {
          setCachedToken(
            cacheKey,
            { rawIds: [], cleanIds: [], baseLcIds: [] },
            NEGATIVE_TTL_MS
          );
        }
      }
    } catch {
      // Graceful fallback to deterministic variants + parseGeneId when gene_aliases is unreachable
    }
  }

  return {
    rawVariants: Array.from(rawSet),
    cleanVariants: Array.from(cleanSet),
    baseLcVariants: Array.from(baseLcSet)
  };
}

module.exports = {
  resolveAliases,
  clearAliasCache
};
