const COLLECTION_CACHE_TTL_MS = 5 * 60 * 1000;

const LEGACY_SPECIES_ALIASES = Object.freeze({
  avena: "oat",
  umydis: "umaydis"
});

const REVERSE_SPECIES_ALIASES = Object.freeze({
  oat: ["avena"],
  umaydis: ["umydis"]
});

const DEFAULT_FASTA_MAP = Object.freeze({
  wheat: "Wheat.fa",
  maize: "maize.fa",
  barley: "barley.fa",
  rice: "rice.fa",
  rye: "rye.fa",
  sorghum: "sorghum.fa",
  oat: "oat.fa",
  foxtail: "foxtail.fa",
  quinoa: "quinoa.fa",
  ragi: "ragi.fa",
  aavenae: "Acidovorax_avenae_subsp_avenae_atcc_19860_gca_000176855.ASM17685v2.pep.all.fa",
  bmaydis: "Bipolaris_maydis_c5_gca_000338975.CocheC5_3.pep.all.fa",
  boryzae: "Bipolaris_oryzae_atcc_44560_gca_000523455.Cochliobolus_miyabeanus_v1.0.pep.all.fa",
  bgraminisef2: "Blumeria_graminis.EF2.pep.all.fa",
  bgraminisbarley: "Blumeria_graminis_f_sp_hordei_gca_900237765.BghRACE1_v1.pep.all.fa",
  bgraminiswheat: "Blumeria_graminis_f_sp_tritici_gca_900519115.Bgt_genome_v3.16.pep.all.fa",
  bsmv: "bsmv.fa",
  bglumae: "Burkholderia_glumae_bgr1_gca_000022645.ASM2264v1.pep.all.fa",
  bydv: "bydv.fa",
  czeaemydis: "Cercospora_zeae_maydis_scoh1_5_gca_010093985.Cerzm1.pep.all.fa",
  cgraminicola: "Colletotrichum_graminicola.C_graminicola_M1_001_V1.pep.all.fa",
  fgramineadrum: "Fusarium_graminearum.RR1.pep.all.fa",
  fpoae: "Fusarium_poae_gca_001675295.FPOA1.0.pep.all.fa",
  mphaseolina: "Macrophomina_phaseolina_ms6_gca_000302655.MphMS6_1.0.pep.all.fa",
  moryzae: "Magnaporthe_oryzae.MG8.pep.all.fa",
  mcmv: "mcmv.fa",
  mdmv: "mdmv.fa",
  msv: "msv.fa",
  pcoronafaciens: "Pseudomonas_coronafaciens_pv_coronafaciens_gca_003699955.ASM369995v1.pep.all.fa",
  psyringae: "Pseudomonas_syringae_gca_900103765.IMG-taxon_2687453696_annotated_assembly.pep.all.fa",
  psyringaeatrofaciens: "Pseudomonas_syringae_pv_atrofaciens_gca_001400125.PafICMP4394_.pep.all.fa",
  psyringaewheat: "Pseudomonas_syringae_pv_syringae_b728a_gca_000012245.ASM1224v1.pep.all.fa",
  pcoronta: "Puccinia_coronata_var_avenae_f_sp_avenae_gca_002873275.ASM287327v1.pep.all.fa",
  pgramini: "Puccinia_graminisug99.v1.pep.all.fa",
  psorghi: "Puccinia_sorghi_gca_001263375.ASM126337v1.pep.all.fa",
  pstriiformis: "Puccinia_striiformis.PST-130_1.0.pep.all.fa",
  ptriticina: "Puccinia_triticina.ASM15152v1.pep.all.fa",
  pteres: "Pyrenophora_teres.GCA_000166005.1.pep.all.fa",
  rdv: "rdv.fa",
  rsolani: "Rhizoctonia_solani_ag_1_ia_gca_000334115.Rhisol_AG1IA_1.0.pep.all.fa",
  rtbv: "rtbv.fa",
  rtsv: "rtsv.fa",
  rymv: "rymv.fa",
  smv: "smv.fa",
  tindica: "tindica.fa",
  umaydis: "Ustilago_maydis.Umaydis521_2.0.pep.all.fa",
  wsmv: "wsmv.fa",
  wymv: "wymv.fa",
  xoryzae: "Xanthomonas_oryzae_pv_oryzae_kacc_10331_gca_000007385.ASM738v1.pep.all.fa",
  xvasicola: "Xanthomonas_vasicola_pv_vasculorum_gca_003116655.ASM311665v1.pep.all.fa",
  cpurpurea: "cpurpurea.fa",
  eturcica: "eturcica.fa",
  meleuinis: "meleuinis.fa",
  pfarinosa: "pfarinosa.fa",
  pgriesea: "pgriesea.fa",
  ptriticirep: "ptriticirep.fa",
  tcaries: "tcaries.fa",
  tlaevis: "tlaevis.fa",
  utritici: "utritici.fa",
  ztritici: "ztritici.fa"
});

const VIRAL_SPECIES_KEYS = new Set([
  "bsmv",
  "bydv",
  "mcmv",
  "mdmv",
  "msv",
  "rdv",
  "rtbv",
  "rtsv",
  "rymv",
  "smv",
  "wsmv",
  "wymv"
]);

const collectionListCache = new Map();
const inFlightCollectionList = new Map();

function normalizeSpeciesKey(raw) {
  const trimmed = String(raw ?? "").trim().toLowerCase();
  if (!trimmed) {
    return "";
  }
  return LEGACY_SPECIES_ALIASES[trimmed] || trimmed;
}

function titleCase(str) {
  if (!str) return "";
  return str.charAt(0).toUpperCase() + str.slice(1).toLowerCase();
}

function buildSpeciesCandidates(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "species") {
    return [];
  }

  const canonical = normalizeSpeciesKey(trimmed);
  if (!canonical || canonical === "species") {
    return [];
  }

  const baseTokens = [canonical];
  const reverseAliases = REVERSE_SPECIES_ALIASES[canonical];
  if (reverseAliases) {
    for (const alias of reverseAliases) {
      baseTokens.push(alias);
    }
  }
  baseTokens.push(trimmed);

  const candidates = new Set();
  for (const token of baseTokens) {
    if (!token || token.toLowerCase() === "species") {
      continue;
    }
    const lc = token.toLowerCase();
    const tc = titleCase(token);
    const uc = token.toUpperCase();
    candidates.add(lc);
    candidates.add(tc);
    candidates.add(uc);
    candidates.add(token);
  }

  return Array.from(candidates).filter((item) => item && item.toLowerCase() !== "species");
}

function extractNativeDb(db) {
  if (!db) return null;
  if (db.db && typeof db.db.listCollections === "function") {
    return db.db;
  }
  if (typeof db.listCollections === "function") {
    return db;
  }
  return null;
}

function getDbCacheKey(db) {
  const nativeDb = extractNativeDb(db);
  if (!nativeDb) return null;
  return nativeDb.databaseName || db?.name || "default";
}

async function getCachedCollections(db) {
  const nativeDb = extractNativeDb(db);
  if (!nativeDb) {
    return { namesSet: new Set(), byLower: new Map() };
  }

  const cacheKey = getDbCacheKey(db);
  const now = Date.now();
  const cached = collectionListCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached;
  }

  if (inFlightCollectionList.has(cacheKey)) {
    return inFlightCollectionList.get(cacheKey);
  }

  const promise = (async () => {
    try {
      const entries = await nativeDb.listCollections({}, { nameOnly: true }).toArray();
      const namesSet = new Set();
      const byLower = new Map();
      for (const entry of entries) {
        const name = String(entry?.name || "").trim();
        if (!name) continue;
        namesSet.add(name);
        const lc = name.toLowerCase();
        if (!byLower.has(lc)) {
          byLower.set(lc, name);
        }
      }
      const record = {
        namesSet,
        byLower,
        expiresAt: Date.now() + COLLECTION_CACHE_TTL_MS
      };
      collectionListCache.set(cacheKey, record);
      return record;
    } catch {
      return { namesSet: new Set(), byLower: new Map() };
    } finally {
      inFlightCollectionList.delete(cacheKey);
    }
  })();

  inFlightCollectionList.set(cacheKey, promise);
  return promise;
}

function invalidateCollectionCache() {
  collectionListCache.clear();
  inFlightCollectionList.clear();
}

function parseHostPathogenKey(speciesKey) {
  const stripped = String(speciesKey ?? "")
    .trim()
    .replace(/_domains$/i, "");
  const splitAt = stripped.indexOf("_");
  if (splitAt <= 0 || splitAt >= stripped.length - 1) {
    const single = normalizeSpeciesKey(stripped);
    return { hostLc: single, pathogenLc: "" };
  }
  const hostLc = normalizeSpeciesKey(stripped.slice(0, splitAt));
  const pathogenLc = normalizeSpeciesKey(stripped.slice(splitAt + 1));
  return { hostLc, pathogenLc };
}

function buildLegacyDomainAliases(hostLc, pathogenLc) {
  const hostAliases = [hostLc, ...(REVERSE_SPECIES_ALIASES[hostLc] || [])];
  const pathogenAliases = [pathogenLc, ...(REVERSE_SPECIES_ALIASES[pathogenLc] || [])];
  const out = [];
  for (const h of hostAliases) {
    for (const p of pathogenAliases) {
      if (h === hostLc && p === pathogenLc) continue;
      out.push(`${h}_${p}_domains`);
    }
  }
  return out;
}

async function resolveDomainCollectionName(db, speciesKey) {
  const { hostLc, pathogenLc } = parseHostPathogenKey(speciesKey);
  const canonical = pathogenLc
    ? `${hostLc}_${pathogenLc}_domains`
    : `${hostLc}_domains`;

  const { namesSet, byLower } = await getCachedCollections(db);
  if (namesSet.size === 0) {
    return canonical;
  }

  // 1. Exact lowercase canonical match
  if (namesSet.has(canonical)) {
    return canonical;
  }

  // 2. Legacy typo aliases (e.g., maize_umydis_domains, avena_*_domains)
  const legacyAliases = pathogenLc ? buildLegacyDomainAliases(hostLc, pathogenLc) : [];
  for (const legacyName of legacyAliases) {
    if (namesSet.has(legacyName)) {
      return legacyName;
    }
  }

  // 3. Case-insensitive match against existing collections (e.g., Wheat_wsmv_domains)
  const ciCanonical = byLower.get(canonical.toLowerCase());
  if (ciCanonical) {
    return ciCanonical;
  }
  for (const legacyName of legacyAliases) {
    const ciLegacy = byLower.get(legacyName.toLowerCase());
    if (ciLegacy) {
      return ciLegacy;
    }
  }

  // 4. Fallback
  return canonical;
}

async function resolveInterologCollectionName(db, rawSpeciesOrTable) {
  const raw = String(rawSpeciesOrTable ?? "").trim();
  if (!raw) return null;

  const stripped = raw.replace(/^interolog_/i, "").trim();
  const canonicalSpecies = normalizeSpeciesKey(stripped);
  if (!canonicalSpecies) return null;

  const canonicalTable = `interolog_${canonicalSpecies}`;
  const legacyTables = (REVERSE_SPECIES_ALIASES[canonicalSpecies] || []).map(
    (alias) => `interolog_${alias}`
  );
  const explicitTable = /^interolog_/i.test(raw) ? raw : null;

  const { namesSet, byLower } = await getCachedCollections(db);
  if (namesSet.size === 0) {
    return canonicalTable;
  }

  if (namesSet.has(canonicalTable)) {
    return canonicalTable;
  }
  if (explicitTable && namesSet.has(explicitTable)) {
    return explicitTable;
  }
  for (const legacy of legacyTables) {
    if (namesSet.has(legacy)) {
      return legacy;
    }
  }

  const ciCanonical = byLower.get(canonicalTable.toLowerCase());
  if (ciCanonical) {
    return ciCanonical;
  }
  for (const legacy of legacyTables) {
    const ciLegacy = byLower.get(legacy.toLowerCase());
    if (ciLegacy) {
      return ciLegacy;
    }
  }

  return null;
}

module.exports = {
  DEFAULT_FASTA_MAP,
  VIRAL_SPECIES_KEYS,
  normalizeSpeciesKey,
  buildSpeciesCandidates,
  parseHostPathogenKey,
  resolveDomainCollectionName,
  resolveInterologCollectionName,
  getCachedCollections,
  invalidateCollectionCache
};
