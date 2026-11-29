const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseGeneId,
  cleanGeneId,
  toGeneBase,
  deterministicRawVariants
} = require("../src/utils/geneIds");
const { resolveAliases, clearAliasCache } = require("../src/services/aliasService");
const {
  mergeConsensus,
  fetchInteractionRowsMongo
} = require("../src/services/interologService");
const {
  computeCanonicalGeneBaseFromFastaHeader,
  buildGoTermsV2Plan,
  createAliasAggregator
} = require("../scripts/standardize-db-and-ids");

test("parseGeneId handles all 10 cereal crops without naive split('.')[0]", () => {
  // Wheat (.1, .1.cds1, bare)
  assert.deepEqual(parseGeneId("TraesCS1A02G372300.1.cds1"), {
    raw: "TraesCS1A02G372300.1.cds1",
    clean: "TraesCS1A02G372300.1",
    base: "TraesCS1A02G372300",
    cleanLc: "traescs1a02g372300.1",
    baseLc: "traescs1a02g372300"
  });
  assert.equal(cleanGeneId("TraesCS1A02G372300.1"), "TraesCS1A02G372300.1");
  assert.equal(toGeneBase("TraesCS1A02G372300"), "TraesCS1A02G372300");

  // Barley (multi-dot HORVU.MOREX.r3...)
  assert.deepEqual(parseGeneId("HORVU.MOREX.r3.7HG0737000.1.CDS1"), {
    raw: "HORVU.MOREX.r3.7HG0737000.1.CDS1",
    clean: "HORVU.MOREX.r3.7HG0737000.1",
    base: "HORVU.MOREX.r3.7HG0737000",
    cleanLc: "horvu.morex.r3.7hg0737000.1",
    baseLc: "horvu.morex.r3.7hg0737000"
  });

  // Oat (leading cds. + multi-dot AVESA.00001b.r3...)
  assert.deepEqual(parseGeneId("cds.AVESA.00001b.r3.2Cg0000785.1"), {
    raw: "cds.AVESA.00001b.r3.2Cg0000785.1",
    clean: "AVESA.00001b.r3.2Cg0000785.1",
    base: "AVESA.00001b.r3.2Cg0000785",
    cleanLc: "avesa.00001b.r3.2cg0000785.1",
    baseLc: "avesa.00001b.r3.2cg0000785"
  });

  // Rye (.1.CDS.1)
  assert.deepEqual(parseGeneId("SECCE1Rv1G0002710.1.CDS.1"), {
    raw: "SECCE1Rv1G0002710.1.CDS.1",
    clean: "SECCE1Rv1G0002710.1",
    base: "SECCE1Rv1G0002710",
    cleanLc: "secce1rv1g0002710.1",
    baseLc: "secce1rv1g0002710"
  });

  // Maize (_P001 preserved in clean, stripped in base)
  assert.deepEqual(parseGeneId("Zm00001eb096110_P001"), {
    raw: "Zm00001eb096110_P001",
    clean: "Zm00001eb096110_P001",
    base: "Zm00001eb096110",
    cleanLc: "zm00001eb096110_p001",
    baseLc: "zm00001eb096110"
  });

  // Rice RAP-DB & GenBank cds- prefix
  assert.equal(cleanGeneId("Os07t0176600-01"), "Os07t0176600-01");
  assert.equal(toGeneBase("Os07t0176600-01"), "Os07g0176600");
  assert.equal(cleanGeneId("cds-CAA33989.1"), "CAA33989.1");
  assert.equal(toGeneBase("cds-CAA33989.1"), "CAA33989");

  // Sorghum & Foxtail
  assert.equal(cleanGeneId("OQU75661"), "OQU75661");
  assert.equal(toGeneBase("SORBI_3K044417"), "SORBI_3K044417");
  assert.equal(cleanGeneId("KQL31563"), "KQL31563");
  assert.equal(toGeneBase("SETIT_016676mg"), "SETIT_016676mg");

  // Quinoa (XP_) & Ragi (GJM)
  assert.equal(cleanGeneId("XP_021713431.1"), "XP_021713431.1");
  assert.equal(toGeneBase("XP_021713431.1"), "XP_021713431");
  assert.equal(cleanGeneId("GJM84341.1"), "GJM84341.1");
  assert.equal(toGeneBase("GJM84341.1"), "GJM84341");
});

test("parseGeneId handles viral, fungal, and JGI/MAKER pathogen identifiers", () => {
  // BYDV / viral CDS suffix
  assert.equal(cleanGeneId("WNV27194.1_1"), "WNV27194.1");
  assert.equal(toGeneBase("WNV27194.1_1"), "WNV27194");
  assert.equal(cleanGeneId("NP_046741.1"), "NP_046741.1");
  assert.equal(toGeneBase("NP_046741.1"), "NP_046741");

  // Blumeria -mRNA-1
  assert.equal(cleanGeneId("BLGH_07057-mRNA-1"), "BLGH_07057-mRNA-1");
  assert.equal(toGeneBase("BLGH_07057-mRNA-1"), "BLGH_07057");

  // Magnaporthe / Puccinia T0/T5
  assert.equal(cleanGeneId("MGG_07573T0"), "MGG_07573T0");
  assert.equal(toGeneBase("MGG_07573T0"), "MGG_07573");
  assert.equal(toGeneBase("GMQ_09857T5"), "GMQ_09857");

  // Fusarium graminearum T -> G
  assert.equal(cleanGeneId("FGRAMPH1_01T00001"), "FGRAMPH1_01T00001");
  assert.equal(toGeneBase("FGRAMPH1_01T00001"), "FGRAMPH1_01G00001");

  // pstriiformis JGI & MAKER IDs
  const jgiId = "jgi|Pucstr1|12345|e_gw1.1.1.1";
  assert.equal(cleanGeneId(jgiId), jgiId);
  assert.equal(toGeneBase(jgiId), jgiId);

  const makerTx = "maker-PST130_0001-snap-gene-0.1-mRNA-1";
  assert.equal(toGeneBase(makerTx), "maker-PST130_0001-snap-gene-0.1");

  // FASTA header gene: tag canonicalization ignores generic maker/snap tags
  assert.equal(
    computeCanonicalGeneBaseFromFastaHeader({
      rawId: "KNF05696",
      headerGene: "maker-PST130_0001-snap-gene-0.1"
    }),
    "KNF05696"
  );
  assert.equal(
    computeCanonicalGeneBaseFromFastaHeader({
      rawId: "OQU75661",
      headerGene: "SORBI_3K044417"
    }),
    "SORBI_3K044417"
  );
});

test("deterministicRawVariants produces species-aware candidate IDs", () => {
  const oatVariants = deterministicRawVariants("AVESA.00001b.r3.2Cg0000785", "Avena");
  assert.ok(oatVariants.includes("cds.AVESA.00001b.r3.2Cg0000785.1"));
  assert.ok(oatVariants.includes("AVESA.00001b.r3.2Cg0000785.1"));

  const maizeVariants = deterministicRawVariants("Zm00001eb096110", "maize");
  assert.ok(maizeVariants.includes("Zm00001eb096110_P001"));

  const riceVariants = deterministicRawVariants("Os07g0176600", "rice");
  assert.ok(riceVariants.includes("Os07t0176600-01"));
  assert.ok(riceVariants.includes("Os07t0176600-00"));

  const fgVariants = deterministicRawVariants("FGRAMPH1_01G00001", "fgramineadrum");
  assert.ok(fgVariants.includes("FGRAMPH1_01T00001"));

  const moVariants = deterministicRawVariants("MGG_07573", "moryzae");
  assert.ok(moVariants.includes("MGG_07573T0"));

  const bydvVariants = deterministicRawVariants("WNV27194.1", "bydv");
  assert.ok(bydvVariants.includes("WNV27194.1_1"));
});

test("resolveAliases expands via gene_aliases collection and falls back cleanly", async () => {
  clearAliasCache();
  const mockDb = {
    collection(name) {
      assert.equal(name, "gene_aliases");
      return {
        find() {
          return {
            async toArray() {
              return [
                {
                  species: "sorghum",
                  gene_base: "SORBI_3K044417",
                  gene_base_lc: "sorbi_3k044417",
                  primary_clean: "OQU75661",
                  clean_ids: ["OQU75661", "SORBI_3K044417"],
                  raw_ids: ["OQU75661", "SORBI_3K044417"],
                  lookup_lc: ["oqu75661", "sorbi_3k044417"]
                }
              ];
            }
          };
        }
      };
    }
  };

  const resolved = await resolveAliases({
    species: "Sorghum",
    genes: ["OQU75661"],
    db: mockDb
  });
  assert.ok(resolved.cleanVariants.includes("SORBI_3K044417"));
  assert.ok(resolved.baseLcVariants.includes("sorbi_3k044417"));
});

test("mergeConsensus joins across isoform and bare locus differences", () => {
  const interologRows = [
    {
      Host_Protein: "TraesCS4A02G403700.1.cds1",
      Pathogen_Protein: "MGG_07573T0",
      ProteinA: "P11111",
      ProteinB: "Q22222",
      intdb_x: "hpidb",
      Method: "two hybrid",
      Type: "direct",
      Confidence: "0.85",
      PMID: "123456"
    }
  ];
  const domainRows = [
    {
      Host_Protein: "TraesCS4A02G403700",
      Pathogen_Protein: "MGG_07573",
      ProteinA: "PF0001",
      ProteinB: "PF0002",
      Score: 0.9,
      DomainA_name: "Kinase",
      DomainA_interpro: "IPR000719",
      DomainB_name: "Effector",
      DomainB_interpro: "IPR001122",
      intdb: "3DID"
    }
  ];

  const merged = mergeConsensus(interologRows, domainRows);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].Host_Protein, "TraesCS4A02G403700.1");
  assert.equal(merged[0].Pathogen_Protein, "MGG_07573T0");
  assert.equal(merged[0].DomainA_interpro, "IPR000719");
});

test("buildGoTermsV2Plan deduplicates .1 and .1.cds1 collisions and merges GO terms", () => {
  const aggregator = createAliasAggregator();
  const docs = [
    {
      _id: "id-1",
      species: "Wheat",
      sptype: "host",
      gene: "TraesCS1A02G000800.1",
      terms: ["GO:0005515"],
      term: "GO:0005515",
      term_count: 1
    },
    {
      _id: "id-2",
      species: "wheat",
      sptype: "host",
      gene: "TraesCS1A02G000800.1.cds1",
      terms: ["GO:0005515", "GO:0003677"],
      term: "GO:0005515|GO:0003677",
      term_count: 2
    }
  ];

  const plan = buildGoTermsV2Plan(docs, new Map(), aggregator);
  assert.equal(plan.uniqueGroups, 1);
  assert.deepEqual(plan.duplicateIdsToDelete, ["id-2"]);
  assert.equal(plan.updateOps.length, 1);
  const update = plan.updateOps[0].updateOne;
  assert.equal(update.filter._id, "id-1");
  assert.equal(update.update.$set.species, "wheat");
  assert.equal(update.update.$set.gene, "TraesCS1A02G000800.1");
  assert.deepEqual(update.update.$set.terms, ["GO:0005515", "GO:0003677"]);
  assert.equal(update.update.$set.term_count, 2);
});

test("fetchInteractionRowsMongo uses decoupled forward/reverse $in queries without $or", async () => {
  const filtersSeen = [];
  const mockMongoDb = {
    collection(name) {
      assert.equal(name, "hpidbs");
      return {
        find(filter) {
          filtersSeen.push(filter);
          return {
            project() {
              return {
                async toArray() {
                  if (filter.ProteinA.$in.includes("H1") && filter.ProteinB.$in.includes("P1")) {
                    return [
                      {
                        ProteinA: "H1",
                        ProteinB: "P1",
                        Method: "pull down",
                        Type: "physical",
                        Confidence: "0.9",
                        PMID: "999"
                      }
                    ];
                  }
                  return [];
                }
              };
            }
          };
        }
      };
    }
  };

  const hostSseq = Array.from({ length: 1200 }, (_, idx) => `H${idx + 1}`);
  const pathogenSseq = Array.from({ length: 2500 }, (_, idx) => `P${idx + 1}`);

  const rows = await fetchInteractionRowsMongo(mockMongoDb, "hpidbs", hostSseq, pathogenSseq);
  // Smaller array (1200) -> 2 chunks of 1000/200; larger array (2500 <= 8000) -> 1 chunk => 2 * 1 * 2 = 4 queries
  assert.equal(filtersSeen.length, 4);
  for (const f of filtersSeen) {
    assert.equal("$or" in f, false);
    assert.ok(f.ProteinA && Array.isArray(f.ProteinA.$in));
    assert.ok(f.ProteinB && Array.isArray(f.ProteinB.$in));
  }
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ProteinA, "H1");
});
