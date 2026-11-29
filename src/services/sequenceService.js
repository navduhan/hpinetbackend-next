const fs = require("node:fs");
const path = require("node:path");
const env = require("../config/env");
const { HttpError } = require("../errors/HttpError");
const {
  parseGeneId,
  cleanGeneId,
  deterministicRawVariants
} = require("../utils/geneIds");
const {
  DEFAULT_FASTA_MAP,
  normalizeSpeciesKey
} = require("../utils/speciesRegistry");
const { resolveAliases } = require("./aliasService");

function asPositiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const CACHE_TTL_MS = asPositiveInt(process.env.SEQUENCE_CACHE_TTL_MS, 10 * 60 * 1000);
const CACHE_MAX_ENTRIES = asPositiveInt(process.env.SEQUENCE_CACHE_MAX_ENTRIES, 5000);
const FASTA_MAP_CACHE_TTL_MS = asPositiveInt(
  process.env.SEQUENCE_FASTA_MAP_CACHE_TTL_MS,
  60 * 1000
);
const INDEX_SCAN_CHUNK_BYTES = 1024 * 1024;
const PRIMARY_ISOFORM_SUFFIX_RE = /(?:\.1|_P001|-01|T0|-mRNA-1)$/i;

const sequenceCache = new Map();
const fastaIndexCache = new Map();
const inFlightIndexBuilds = new Map();

let fastaMapCache = {
  loadedAt: 0,
  mapPath: "",
  map: new Map()
};

function getCache(key) {
  const entry = sequenceCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    sequenceCache.delete(key);
    return null;
  }
  sequenceCache.delete(key);
  sequenceCache.set(key, entry);
  return entry.value;
}

function setCache(key, value) {
  if (sequenceCache.has(key)) {
    sequenceCache.delete(key);
  }
  sequenceCache.set(key, {
    value,
    expiresAt: Date.now() + CACHE_TTL_MS
  });
  while (sequenceCache.size > CACHE_MAX_ENTRIES) {
    const oldestKey = sequenceCache.keys().next().value;
    if (!oldestKey) break;
    sequenceCache.delete(oldestKey);
  }
}

function clearSequenceCaches() {
  sequenceCache.clear();
  fastaIndexCache.clear();
  inFlightIndexBuilds.clear();
  fastaMapCache = {
    loadedAt: 0,
    mapPath: "",
    map: new Map()
  };
}

function isGenericMakerHeaderGene(headerGene) {
  const g = String(headerGene || "").toLowerCase();
  return g.includes("maker-") || g.includes("snap-") || g.includes("snap_masked-");
}

function parseFastaHeader(headerText) {
  const trimmed = String(headerText || "")
    .replace(/^>/, "")
    .trim();
  if (!trimmed) {
    return {
      rawId: "",
      headerGene: "",
      headerTranscript: ""
    };
  }

  const wsIdx = trimmed.search(/\s/);
  const rawId = wsIdx === -1 ? trimmed : trimmed.slice(0, wsIdx);
  const rest = wsIdx === -1 ? "" : trimmed.slice(wsIdx + 1);

  let headerGene = "";
  let headerTranscript = "";
  if (rest) {
    const geneMatch = rest.match(/\bgene:(\S+)/i);
    if (geneMatch) {
      headerGene = geneMatch[1];
    }
    const txMatch = rest.match(/\btranscript:(\S+)/i);
    if (txMatch) {
      headerTranscript = txMatch[1];
    }
  }

  return {
    rawId,
    headerGene,
    headerTranscript
  };
}

function ensureSafeSpeciesId(species) {
  const value = String(species || "").trim();
  if (!value) {
    throw new HttpError(400, "Missing required field: species");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new HttpError(400, "Invalid species identifier");
  }
  return value;
}

function ensureGeneId(gene) {
  const value = String(gene || "").trim();
  if (!value) {
    throw new HttpError(400, "Missing required field: gene");
  }
  return value;
}

function resolveSpeciesFasta(speciesId, dataDir = path.join(env.PHYLO_ROOT, "data")) {
  return path.join(dataDir, `${speciesId}.fa`);
}

function resolveMappedFastaPath(mappedValue, dataDir = path.join(env.PHYLO_ROOT, "data")) {
  const value = String(mappedValue || "").trim();
  if (!value) return null;
  if (path.isAbsolute(value)) return value;
  return path.join(dataDir, value);
}

function getFastaMapPath() {
  const configured = String(process.env.PHYLO_FASTA_MAP_PATH || "").trim();
  if (configured) {
    return path.resolve(configured);
  }
  return path.join(env.PHYLO_ROOT, "fasta-map.json");
}

function buildDefaultFastaMapEntries() {
  const map = new Map();
  for (const [key, val] of Object.entries(DEFAULT_FASTA_MAP)) {
    const normKey = normalizeSpeciesKey(key);
    const normVal = String(val || "").trim();
    if (normKey && normVal) {
      map.set(normKey, normVal);
    }
  }
  return map;
}

async function loadFastaMap() {
  const mapPath = getFastaMapPath();
  const now = Date.now();
  if (
    fastaMapCache.mapPath === mapPath &&
    now - fastaMapCache.loadedAt < FASTA_MAP_CACHE_TTL_MS &&
    fastaMapCache.map.size > 0
  ) {
    return fastaMapCache.map;
  }

  const merged = buildDefaultFastaMapEntries();
  try {
    const raw = await fs.promises.readFile(mapPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      for (const [key, value] of Object.entries(parsed)) {
        const normKey = normalizeSpeciesKey(key);
        const normValue = String(value || "").trim();
        if (normKey && normValue) {
          merged.set(normKey, normValue);
        }
      }
    }
  } catch {
    // Keep DEFAULT_FASTA_MAP fallback when external fasta-map.json is absent
  }

  fastaMapCache = {
    loadedAt: now,
    mapPath,
    map: merged
  };
  return merged;
}

async function buildSpeciesFastaCandidates(rawSpecies) {
  const normSpecies = normalizeSpeciesKey(rawSpecies);
  const dataDir = path.join(env.PHYLO_ROOT, "data");
  const seen = new Set();
  const candidates = [];
  const add = (value) => {
    const key = String(value || "").trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    candidates.push(key);
  };

  const map = await loadFastaMap();
  const mapValue = map.get(normSpecies) || map.get(String(rawSpecies).trim().toLowerCase());
  const mappedPath = resolveMappedFastaPath(mapValue, dataDir);
  if (mappedPath) {
    add(mappedPath);
  }

  add(resolveSpeciesFasta(normSpecies, dataDir));
  add(resolveSpeciesFasta(rawSpecies, dataDir));
  add(resolveSpeciesFasta(String(rawSpecies).toLowerCase(), dataDir));
  return candidates;
}

async function firstReadableFile(paths) {
  for (const file of paths) {
    try {
      await fs.promises.access(file, fs.constants.R_OK);
      return file;
    } catch {
      // try next
    }
  }
  return null;
}

async function findCaseInsensitiveSpeciesFasta(rawSpecies) {
  const dataDir = path.join(env.PHYLO_ROOT, "data");
  const normSpecies = normalizeSpeciesKey(rawSpecies);
  const map = await loadFastaMap();
  const mappedName = String(map.get(normSpecies) || "").toLowerCase();
  const targetNames = new Set(
    [
      mappedName,
      `${normSpecies}.fa`,
      `${String(rawSpecies || "").trim().toLowerCase()}.fa`
    ].filter((name) => name && name !== ".fa")
  );
  if (targetNames.size === 0) {
    return null;
  }

  let entries;
  try {
    entries = await fs.promises.readdir(dataDir, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (targetNames.has(entry.name.toLowerCase())) {
      return path.join(dataDir, entry.name);
    }
  }
  return null;
}

async function resolveSpeciesFastaPath(species) {
  const safeSpecies = ensureSafeSpeciesId(species);
  const candidates = await buildSpeciesFastaCandidates(safeSpecies);
  const directPath = await firstReadableFile(candidates);
  if (directPath) {
    return directPath;
  }
  const fallbackPath = await findCaseInsensitiveSpeciesFasta(safeSpecies);
  if (fallbackPath) {
    return fallbackPath;
  }
  const normSpecies = normalizeSpeciesKey(safeSpecies);
  throw new HttpError(404, `FASTA file not found for species '${normSpecies}'`);
}

function shouldPreferEntry(candidate, existing) {
  if (!existing) return true;
  const candidatePrimary = PRIMARY_ISOFORM_SUFFIX_RE.test(candidate.cleanId);
  const existingPrimary = PRIMARY_ISOFORM_SUFFIX_RE.test(existing.cleanId);
  if (candidatePrimary && !existingPrimary) {
    return true;
  }
  return false;
}

function indexFastaEntry(index, entry) {
  if (!entry || !entry.id) {
    return;
  }

  if (!index.entriesByRaw.has(entry.id)) {
    index.entriesByRaw.set(entry.id, entry);
  }
  const rawLc = entry.id.toLowerCase();
  if (!index.entriesByRawLc.has(rawLc)) {
    index.entriesByRawLc.set(rawLc, entry);
  }
  if (entry.cleanLc && !index.entriesByCleanLc.has(entry.cleanLc)) {
    index.entriesByCleanLc.set(entry.cleanLc, entry);
  }
  if (
    entry.baseLc &&
    shouldPreferEntry(entry, index.entriesByBaseLc.get(entry.baseLc))
  ) {
    index.entriesByBaseLc.set(entry.baseLc, entry);
  }

  if (entry.headerTranscript) {
    const parsedTx = parseGeneId(entry.headerTranscript);
    if (parsedTx.cleanLc && !index.entriesByCleanLc.has(parsedTx.cleanLc)) {
      index.entriesByCleanLc.set(parsedTx.cleanLc, entry);
    }
  }

  if (entry.headerGene && !isGenericMakerHeaderGene(entry.headerGene)) {
    const parsedHeaderGene = parseGeneId(entry.headerGene);
    for (const tokenLc of [
      entry.headerGene.toLowerCase(),
      parsedHeaderGene.cleanLc,
      parsedHeaderGene.baseLc
    ]) {
      if (!tokenLc) continue;
      if (
        shouldPreferEntry(entry, index.entriesByHeaderGeneLc.get(tokenLc))
      ) {
        index.entriesByHeaderGeneLc.set(tokenLc, entry);
      }
      if (!index.entriesByBaseLc.has(tokenLc)) {
        index.entriesByBaseLc.set(tokenLc, entry);
      }
    }
  }
}

async function buildFastaOffsetIndex(fastaPath, stat) {
  const index = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    entriesByRaw: new Map(),
    entriesByRawLc: new Map(),
    entriesByCleanLc: new Map(),
    entriesByBaseLc: new Map(),
    entriesByHeaderGeneLc: new Map()
  };

  const fh = await fs.promises.open(fastaPath, "r");
  const buf = Buffer.allocUnsafe(INDEX_SCAN_CHUNK_BYTES);

  let fileOffset = 0;
  let lastBytePrevChunk = 0x0a; // '\n' so byte 0 counts as start-of-line
  let readingHeader = false;
  let headerChunks = [];
  let currentEntry = null;

  function createEntryFromHeader(headerStr, seqStartByte) {
    const { rawId, headerGene, headerTranscript } = parseFastaHeader(headerStr);
    if (!rawId) {
      return null;
    }
    const parsed = parseGeneId(rawId);
    return {
      id: rawId,
      cleanId: parsed.clean,
      cleanLc: parsed.cleanLc,
      baseLc: parsed.baseLc,
      headerGene,
      headerTranscript,
      seqStartByte,
      seqEndByte: stat.size
    };
  }

  try {
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, INDEX_SCAN_CHUNK_BYTES, fileOffset);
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

          const seqStartByte = fileOffset + nlIdx + 1;
          currentEntry = createEntryFromHeader(headerStr, seqStartByte);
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
            const headerBytePos = fileOffset + gtIdx;
            if (currentEntry) {
              currentEntry.seqEndByte = headerBytePos;
              indexFastaEntry(index, currentEntry);
              currentEntry = null;
            }
            readingHeader = true;
            headerChunks = [];
            pos = gtIdx + 1;
          } else {
            pos = gtIdx + 1;
          }
        }
      }

      lastBytePrevChunk = buf[bytesRead - 1];
      fileOffset += bytesRead;
    }

    if (readingHeader && headerChunks.length > 0) {
      const headerStr = Buffer.concat(headerChunks).toString("utf8");
      currentEntry = createEntryFromHeader(headerStr, fileOffset);
    }

    if (currentEntry) {
      currentEntry.seqEndByte = fileOffset;
      indexFastaEntry(index, currentEntry);
    }
  } finally {
    await fh.close();
  }

  return index;
}

async function getFastaIndex(fastaPath) {
  const resolved = path.resolve(fastaPath);
  const stat = await fs.promises.stat(resolved);
  const cached = fastaIndexCache.get(resolved);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached;
  }

  if (inFlightIndexBuilds.has(resolved)) {
    return inFlightIndexBuilds.get(resolved);
  }

  const promise = buildFastaOffsetIndex(resolved, stat)
    .then((index) => {
      fastaIndexCache.set(resolved, index);
      return index;
    })
    .finally(() => {
      inFlightIndexBuilds.delete(resolved);
    });

  inFlightIndexBuilds.set(resolved, promise);
  return promise;
}

function lookupEntryDirect(index, candidateStr) {
  if (!candidateStr) return null;
  const parsed = parseGeneId(candidateStr);
  return (
    index.entriesByRaw.get(parsed.raw) ||
    index.entriesByRawLc.get(parsed.raw.toLowerCase()) ||
    index.entriesByCleanLc.get(parsed.cleanLc) ||
    null
  );
}

async function findFastaEntry(index, normSpecies, rawGene) {
  const parsed = parseGeneId(rawGene);
  if (!parsed.raw) {
    return null;
  }

  // 1. Exact raw & cleanLc match
  const direct = lookupEntryDirect(index, parsed.raw);
  if (direct) {
    return direct;
  }

  // 2. Deterministic variants (catches cds.AVESA..., .CDS1, _P001, Os..t..-01, etc. with 0 DB latency)
  for (const variant of deterministicRawVariants(parsed.raw, normSpecies)) {
    const hit = lookupEntryDirect(index, variant);
    if (hit) {
      return hit;
    }
  }

  // 3. Alias expansion from gene_aliases (catches e.g. SORBI_* <-> OQU*, SETIT_* <-> KQL*)
  const aliases = await resolveAliases({ species: normSpecies, genes: [parsed.raw] });
  for (const candidate of [...aliases.rawVariants, ...aliases.cleanVariants]) {
    const hit = lookupEntryDirect(index, candidate);
    if (hit) {
      return hit;
    }
  }
  for (const baseLc of aliases.baseLcVariants) {
    const hit =
      index.entriesByBaseLc.get(baseLc) ||
      index.entriesByHeaderGeneLc.get(baseLc);
    if (hit) {
      return hit;
    }
  }

  // 4. Base locus & header gene:<locus> fallback
  return (
    index.entriesByBaseLc.get(parsed.baseLc) ||
    index.entriesByHeaderGeneLc.get(parsed.baseLc) ||
    index.entriesByHeaderGeneLc.get(parsed.cleanLc) ||
    index.entriesByHeaderGeneLc.get(parsed.raw.toLowerCase()) ||
    null
  );
}

async function readEntrySequence(fastaPath, entry) {
  const byteLength = entry.seqEndByte - entry.seqStartByte;
  if (byteLength <= 0) {
    return "";
  }

  const fh = await fs.promises.open(fastaPath, "r");
  try {
    const buffer = Buffer.allocUnsafe(byteLength);
    const { bytesRead } = await fh.read(buffer, 0, byteLength, entry.seqStartByte);
    return buffer.toString("utf8", 0, bytesRead).replace(/\s+/g, "");
  } finally {
    await fh.close();
  }
}

async function getSequence({ species, gene }) {
  const safeSpecies = ensureSafeSpeciesId(species);
  const normSpecies = normalizeSpeciesKey(safeSpecies);
  const safeGene = ensureGeneId(gene);
  const cacheKey = `${normSpecies}|${safeGene}`;
  const cached = getCache(cacheKey);
  if (cached) {
    return cached;
  }

  const fastaPath = await resolveSpeciesFastaPath(safeSpecies);
  const index = await getFastaIndex(fastaPath);
  const entry = await findFastaEntry(index, normSpecies, safeGene);

  if (!entry) {
    throw new HttpError(404, `Sequence not found for gene '${safeGene}'`);
  }

  const sequence = await readEntrySequence(fastaPath, entry);
  if (!sequence) {
    throw new HttpError(404, `Sequence not found for gene '${safeGene}'`);
  }

  const cleanMatched = cleanGeneId(entry.id);
  const payload = {
    species: normSpecies,
    gene: cleanMatched,
    rawGene: entry.id,
    available: true,
    length: sequence.length,
    sequence,
    fasta: `>${cleanMatched}\n${sequence}`
  };
  setCache(cacheKey, payload);
  return payload;
}

function buildUnavailableSequenceSide(species, gene, error) {
  return {
    species: normalizeSpeciesKey(species),
    gene: cleanGeneId(gene),
    available: false,
    length: 0,
    sequence: "",
    fasta: "",
    error: error?.message || "Sequence unavailable"
  };
}

async function getSequencePair({ host, hid, pathogen, pid }) {
  if (!host || !hid || !pathogen || !pid) {
    throw new HttpError(400, "Missing required query params: host, hid, pathogen, pid");
  }

  ensureSafeSpeciesId(host);
  ensureGeneId(hid);
  ensureSafeSpeciesId(pathogen);
  ensureGeneId(pid);

  const [hostSettled, pathogenSettled] = await Promise.allSettled([
    getSequence({ species: host, gene: hid }),
    getSequence({ species: pathogen, gene: pid })
  ]);

  if (hostSettled.status === "rejected" && hostSettled.reason?.status === 400) {
    throw hostSettled.reason;
  }
  if (pathogenSettled.status === "rejected" && pathogenSettled.reason?.status === 400) {
    throw pathogenSettled.reason;
  }

  if (hostSettled.status === "rejected" && pathogenSettled.status === "rejected") {
    throw hostSettled.reason || pathogenSettled.reason;
  }

  const hostResult =
    hostSettled.status === "fulfilled"
      ? hostSettled.value
      : buildUnavailableSequenceSide(host, hid, hostSettled.reason);

  const pathogenResult =
    pathogenSettled.status === "fulfilled"
      ? pathogenSettled.value
      : buildUnavailableSequenceSide(pathogen, pid, pathogenSettled.reason);

  return {
    host: hostResult,
    pathogen: pathogenResult
  };
}

module.exports = {
  getSequence,
  getSequencePair,
  loadFastaMap,
  resolveSpeciesFastaPath,
  getFastaIndex,
  findFastaEntry,
  readEntrySequence,
  parseFastaHeader,
  isGenericMakerHeaderGene,
  clearSequenceCaches
};
