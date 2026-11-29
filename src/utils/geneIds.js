const { normalizeSpeciesKey, VIRAL_SPECIES_KEYS } = require("./speciesRegistry");

const RICE_RAP_REGEX = /^Os(\d{2})[tg](\d{7})(?:-\d{1,3})?$/i;
const MAIZE_ISOFORM_REGEX = /_[PT]\d+$/i;
const MRNA_SUFFIX_REGEX = /-mRNA-\d+$/i;
const FGRAMPH_TX_REGEX = /^(FGRAMPH1_\d+)T(\d+)$/i;
const FGRAMPH_GENE_REGEX = /^(FGRAMPH1_\d+)G(\d+)$/i;
const FUNGAL_TX_REGEX = /^([A-Za-z0-9]+_\d+)T\d+$/i;
const MAKER_GENE_DOT_REGEX = /(?:maker|snap|augustus)-.*-gene-\d+\.\d+$/i;

function parseGeneId(rawInput) {
  const raw = String(rawInput ?? "").trim();
  if (!raw) {
    return {
      raw: "",
      clean: "",
      base: "",
      cleanLc: "",
      baseLc: ""
    };
  }

  // JGI pipe-delimited protein IDs (e.g., jgi|Pucstr1|12345|e_gw1.1.1.1) are atomic identifiers.
  if (raw.startsWith("jgi|") || raw.startsWith("JGI|")) {
    const cleanLc = raw.toLowerCase();
    return {
      raw,
      clean: raw,
      base: raw,
      cleanLc,
      baseLc: cleanLc
    };
  }

  let clean = raw;
  // 1. Strip leading cds. or cds- (case-insensitive)
  clean = clean.replace(/^cds[.-]/i, "");
  // 2. Strip trailing .cds\d*, .CDS.\d+, .CDS\d* (case-insensitive)
  clean = clean.replace(/\.cds(?:\.\d+|\d*)$/i, "");
  // 3. Strip trailing _\d+$ ONLY when preceded by \.\d+ on viral/NCBI CDS accessions
  clean = clean.replace(/(\.\d+)_\d+$/, "$1");

  let base = clean;
  let matchedSpecificRule = false;

  // 1. Maize: strip trailing _[PT]\d+$
  if (MAIZE_ISOFORM_REGEX.test(base)) {
    base = base.replace(MAIZE_ISOFORM_REGEX, "");
    matchedSpecificRule = true;
  }

  // 2. Rice RAP-DB: Os07t0176600-01 -> Os07g0176600
  if (!matchedSpecificRule) {
    const riceMatch = base.match(RICE_RAP_REGEX);
    if (riceMatch) {
      base = `Os${riceMatch[1]}g${riceMatch[2]}`;
      matchedSpecificRule = true;
    }
  }

  // 3. Fungal/pathogen transcripts
  if (!matchedSpecificRule && MRNA_SUFFIX_REGEX.test(base)) {
    base = base.replace(MRNA_SUFFIX_REGEX, "");
    matchedSpecificRule = true;
  }

  if (!matchedSpecificRule) {
    const fgMatch = base.match(FGRAMPH_TX_REGEX);
    if (fgMatch) {
      base = `${fgMatch[1].toUpperCase()}G${fgMatch[2]}`;
      matchedSpecificRule = true;
    }
  }

  if (!matchedSpecificRule) {
    const fungalTxMatch = base.match(FUNGAL_TX_REGEX);
    if (fungalTxMatch) {
      base = fungalTxMatch[1];
      matchedSpecificRule = true;
    }
  }

  // 4. Trailing numeric isoform/version dot \.\d+$: strip ONLY the final \.\d+$
  if (!matchedSpecificRule && !MAKER_GENE_DOT_REGEX.test(base)) {
    base = base.replace(/\.\d+$/, "");
  }

  return {
    raw,
    clean,
    base,
    cleanLc: clean.toLowerCase(),
    baseLc: base.toLowerCase()
  };
}

function cleanGeneId(rawInput) {
  return parseGeneId(rawInput).clean;
}

function toGeneBase(rawInput) {
  return parseGeneId(rawInput).base;
}

function deterministicRawVariants(rawInput, speciesKey = "") {
  const { raw, clean, base } = parseGeneId(rawInput);
  if (!raw) {
    return [];
  }

  const sp = normalizeSpeciesKey(String(speciesKey ?? "").replace(/^interolog_/i, ""));
  const out = new Set();
  const add = (val) => {
    if (val) out.add(val);
  };

  add(raw);
  add(clean);
  add(base);

  if (!raw.startsWith("jgi|") && !raw.startsWith("JGI|")) {
    add(`${base}.1`);
    add(`${base}.2`);
    add(`${clean}.cds1`);
    add(`${clean}.CDS1`);
    add(`${clean}.CDS.1`);
    if (clean !== `${base}.1`) {
      add(`${base}.1.cds1`);
      add(`${base}.1.CDS1`);
      add(`${base}.1.CDS.1`);
    }
  }

  // Oat: cds.${clean} and cds.${base}.1
  if (sp === "oat" || /^AVESA\./i.test(clean)) {
    add(`cds.${clean}`);
    add(`cds.${base}.1`);
    add(`cds.${base}.2`);
  }

  // Maize: ${base}_P001
  if (sp === "maize" || /^Zm00001/i.test(base) || /^GRMZM/i.test(base)) {
    add(`${base}_P001`);
    add(`${base}_P002`);
    add(`${base}_T001`);
  }

  // Rice: Os..t..-00, Os..t..-01, Os..t..-02, cds-${clean}
  const riceBaseMatch = base.match(/^Os(\d{2})[tg](\d{7})$/i);
  if (sp === "rice" || riceBaseMatch) {
    if (riceBaseMatch) {
      const txRoot = `Os${riceBaseMatch[1]}t${riceBaseMatch[2]}`;
      const geneRoot = `Os${riceBaseMatch[1]}g${riceBaseMatch[2]}`;
      add(geneRoot);
      add(txRoot);
      add(`${txRoot}-00`);
      add(`${txRoot}-01`);
      add(`${txRoot}-02`);
    }
    add(`cds-${clean}`);
    if (clean === base) {
      add(`cds-${base}.1`);
    }
  }

  // Magnaporthe / Puccinia graminis: ${base}T0
  if (sp === "moryzae" || sp === "pgramini" || /^(?:MGG|PGTG|GMQ)_\d+$/i.test(base)) {
    add(`${base}T0`);
  }

  // Fusarium graminearum: ...T... from ...G...
  const fgGeneMatch = base.match(FGRAMPH_GENE_REGEX);
  if (sp === "fgramineadrum" || fgGeneMatch) {
    if (fgGeneMatch) {
      add(`${fgGeneMatch[1].toUpperCase()}T${fgGeneMatch[2]}`);
      add(`${fgGeneMatch[1].toUpperCase()}G${fgGeneMatch[2]}`);
    }
  }

  // Blumeria mRNA transcripts
  if (sp.startsWith("bgraminis") || /^BLGH_\d+$/i.test(base)) {
    add(`${base}-mRNA-1`);
  }

  // BYDV / viral CDS suffixes: ${clean}_1, ${clean}_2
  if (sp === "bydv" || VIRAL_SPECIES_KEYS.has(sp)) {
    add(`${clean}_1`);
    add(`${clean}_2`);
    if (clean === base) {
      add(`${base}.1_1`);
      add(`${base}.1_2`);
    }
  }

  return Array.from(out);
}

module.exports = {
  parseGeneId,
  cleanGeneId,
  toGeneBase,
  deterministicRawVariants
};
