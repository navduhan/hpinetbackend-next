const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  DEFAULT_FASTA_MAP,
  normalizeSpeciesKey,
  buildSpeciesCandidates,
  resolveDomainCollectionName,
  resolveInterologCollectionName,
  invalidateCollectionCache
} = require("../src/utils/speciesRegistry");

test("normalizeSpeciesKey and buildSpeciesCandidates handle aliases and exclude junk", () => {
  assert.equal(normalizeSpeciesKey("Avena"), "oat");
  assert.equal(normalizeSpeciesKey("  Oat "), "oat");
  assert.equal(normalizeSpeciesKey("umydis"), "umaydis");
  assert.equal(normalizeSpeciesKey("Umaydis"), "umaydis");
  assert.equal(normalizeSpeciesKey("Wheat"), "wheat");

  const oatCandidates = buildSpeciesCandidates("Avena");
  assert.ok(oatCandidates.includes("oat"));
  assert.ok(oatCandidates.includes("Oat"));
  assert.ok(oatCandidates.includes("OAT"));
  assert.ok(oatCandidates.includes("Avena"));
  assert.ok(oatCandidates.includes("avena"));

  const umaydisCandidates = buildSpeciesCandidates("umaydis");
  assert.ok(umaydisCandidates.includes("umaydis"));
  assert.ok(umaydisCandidates.includes("Umaydis"));
  assert.ok(umaydisCandidates.includes("umydis"));
  assert.ok(umaydisCandidates.includes("Umydis"));

  assert.deepEqual(buildSpeciesCandidates("species"), []);
  assert.deepEqual(buildSpeciesCandidates("Species"), []);
  assert.deepEqual(buildSpeciesCandidates(""), []);
});

test("DEFAULT_FASTA_MAP matches data/phylo/fasta-map.json across all 60 species", () => {
  const jsonPath = path.resolve(__dirname, "..", "data", "phylo", "fasta-map.json");
  const diskMap = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  assert.equal(Object.keys(diskMap).length, 60);
  assert.deepEqual(diskMap, DEFAULT_FASTA_MAP);
});

test("resolveDomainCollectionName and resolveInterologCollectionName resolve legacy names", async () => {
  invalidateCollectionCache();
  let listCalls = 0;
  const mockDb = {
    db: {
      databaseName: "test_hpinetdb",
      listCollections() {
        listCalls += 1;
        return {
          async toArray() {
            return [
              { name: "wheat_tindica_domains" },
              { name: "Wheat_wsmv_domains" },
              { name: "Sorghum_mdmv_domains" },
              { name: "Rice_rdv_domains" },
              { name: "maize_umydis_domains" },
              { name: "interolog_wheat" },
              { name: "interolog_avena" }
            ];
          }
        };
      }
    }
  };

  assert.equal(
    await resolveDomainCollectionName(mockDb, "wheat_tindica"),
    "wheat_tindica_domains"
  );
  assert.equal(
    await resolveDomainCollectionName(mockDb, "wheat_wsmv"),
    "Wheat_wsmv_domains"
  );
  assert.equal(
    await resolveDomainCollectionName(mockDb, "sorghum_mdmv"),
    "Sorghum_mdmv_domains"
  );
  assert.equal(
    await resolveDomainCollectionName(mockDb, "rice_rdv"),
    "Rice_rdv_domains"
  );
  assert.equal(
    await resolveDomainCollectionName(mockDb, "maize_umaydis"),
    "maize_umydis_domains"
  );
  assert.equal(
    await resolveDomainCollectionName(mockDb, "barley_bsmv"),
    "barley_bsmv_domains"
  );

  // Cached listCollections should only have been invoked once
  assert.equal(listCalls, 1);

  assert.equal(
    await resolveInterologCollectionName(mockDb, "wheat"),
    "interolog_wheat"
  );
  assert.equal(
    await resolveInterologCollectionName(mockDb, "oat"),
    "interolog_avena"
  );
  assert.equal(await resolveInterologCollectionName(mockDb, "ztritici"), null);
  assert.equal(await resolveInterologCollectionName(mockDb, "umaydis"), null);
});

test("FASTA byte-offset indexer resolves multi-dot IDs, gene: tags, and partial sequence pairs", async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hpinet-fasta-test-"));
  const dataDir = path.join(tmpDir, "data");
  await fs.promises.mkdir(dataDir, { recursive: true });

  const barleyFasta = [
    ">HORVU.MOREX.r3.1HG0000010.1.CDS1 pep chromosome:MorexV3:1H:100:500:1 gene:HORVU.MOREX.r3.1HG0000010",
    "MAAAA",
    "CCCCC",
    ">HORVU.MOREX.r3.7HG0737000.1.CDS1 pep desc a -> b gene:HORVU.MOREX.r3.7HG0737000",
    "MKVLLGG",
    "TTTSS*",
    ""
  ].join("\r\n");

  const oatFasta = [
    ">cds.AVESA.00001b.r3.2Cg0000785.1 gene:AVESA.00001b.r3.2Cg0000785",
    "MGGHHKKLL",
    ""
  ].join("\n");

  const sorghumFasta = [
    ">OQU75661 pep supercontig gene:SORBI_3K044417 transcript:OQU75661",
    "MSTNPKPQRK",
    ""
  ].join("\n");

  await fs.promises.writeFile(path.join(dataDir, "barley.fa"), barleyFasta, "utf8");
  await fs.promises.writeFile(path.join(dataDir, "oat.fa"), oatFasta, "utf8");
  await fs.promises.writeFile(path.join(dataDir, "sorghum.fa"), sorghumFasta, "utf8");

  const env = require("../src/config/env");
  const prevPhyloRoot = env.PHYLO_ROOT;
  env.PHYLO_ROOT = tmpDir;

  const {
    getSequence,
    getSequencePair,
    clearSequenceCaches
  } = require("../src/services/sequenceService");
  clearSequenceCaches();

  try {
    // Barley: ensure HORVU.MOREX.r3.7HG0737000 does NOT match 1HG0000010 via broken split('.')[0]
    const barleyRes = await getSequence({
      species: "barley",
      gene: "HORVU.MOREX.r3.7HG0737000"
    });
    assert.equal(barleyRes.gene, "HORVU.MOREX.r3.7HG0737000.1");
    assert.equal(barleyRes.rawGene, "HORVU.MOREX.r3.7HG0737000.1.CDS1");
    assert.equal(barleyRes.sequence, "MKVLLGGTTTSS*");
    assert.equal(barleyRes.available, true);

    // Oat with Avena alias + clean ID lookup
    const oatRes = await getSequence({
      species: "Avena",
      gene: "AVESA.00001b.r3.2Cg0000785.1"
    });
    assert.equal(oatRes.species, "oat");
    assert.equal(oatRes.gene, "AVESA.00001b.r3.2Cg0000785.1");
    assert.equal(oatRes.rawGene, "cds.AVESA.00001b.r3.2Cg0000785.1");
    assert.equal(oatRes.sequence, "MGGHHKKLL");

    // Sorghum lookup via header gene:SORBI_3K044417
    const sorghumRes = await getSequence({
      species: "sorghum",
      gene: "SORBI_3K044417"
    });
    assert.equal(sorghumRes.gene, "OQU75661");
    assert.equal(sorghumRes.sequence, "MSTNPKPQRK");

    // Partial getSequencePair when pathogen FASTA (e.g., ztritici) is missing on disk
    const pairRes = await getSequencePair({
      host: "barley",
      hid: "HORVU.MOREX.r3.7HG0737000.1",
      pathogen: "ztritici",
      pid: "ZT1G00100"
    });
    assert.equal(pairRes.host.available, true);
    assert.equal(pairRes.host.sequence, "MKVLLGGTTTSS*");
    assert.equal(pairRes.pathogen.available, false);
    assert.equal(pairRes.pathogen.species, "ztritici");
    assert.equal(pairRes.pathogen.gene, "ZT1G00100");
    assert.equal(pairRes.pathogen.sequence, "");

    // Both sides missing throws 404
    await assert.rejects(
      () =>
        getSequencePair({
          host: "wheat",
          hid: "TraesCS1A02G000100",
          pathogen: "ztritici",
          pid: "ZT1G00100"
        }),
      (err) => err && err.status === 404
    );
  } finally {
    env.PHYLO_ROOT = prevPhyloRoot;
    clearSequenceCaches();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test("all source and script JS files pass node --check syntax validation", () => {
  const { execFileSync } = require("node:child_process");
  const projectRoot = path.resolve(__dirname, "..");

  function collectJsFiles(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...collectJsFiles(full));
      } else if (entry.name.endsWith(".js")) {
        out.push(full);
      }
    }
    return out;
  }

  const jsFiles = [
    ...collectJsFiles(path.join(projectRoot, "src")),
    ...collectJsFiles(path.join(projectRoot, "scripts"))
  ];
  assert.ok(jsFiles.length >= 20);
  for (const file of jsFiles) {
    execFileSync(process.execPath, ["--check", file]);
  }
});

test("resultSchemas preserve sentinel exclusion and quick-search fields under Mongoose 8 casting", () => {
  const { mongoose } = require("../src/db/mongoose");
  const {
    wheatSchema,
    goppiSchema,
    phyloSchema,
    domainSchema,
    consensusSchema
  } = require("../src/models/resultSchemas");

  const schemas = [
    ["test_wheat_sentinel", wheatSchema],
    ["test_go_sentinel", goppiSchema],
    ["test_phylo_sentinel", phyloSchema],
    ["test_domain_sentinel", domainSchema],
    ["test_consensus_sentinel", consensusSchema]
  ];

  for (const [name, schema] of schemas) {
    const def = schema.obj || schema.definition || {};
    assert.equal(def.result, String, `${name} must declare result: String`);
    assert.equal(def.Host_Protein, String, `${name} must declare Host_Protein: String`);
    assert.equal(schema.options.strictQuery, false, `${name} must disable strictQuery`);

    if (typeof mongoose.model === "function" && mongoose.models) {
      const Model = mongoose.models[name] || mongoose.model(name, schema);
      const casted = Model.countDocuments({
        result: { $ne: "no results" },
        Host_Protein: { $exists: true, $nin: [null, ""] }
      }).getFilter();

      assert.deepEqual(casted.result, { $ne: "no results" });
      assert.deepEqual(casted.Host_Protein, { $exists: true, $nin: [null, ""] });
    }
  }
});
