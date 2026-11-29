const env = require("../config/env");
const { useDb } = require("../db/mongoose");
const { HttpError } = require("../errors/HttpError");
const { toGeneList } = require("../utils/genes");
const { cleanGeneId, toGeneBase } = require("../utils/geneIds");
const {
  normalizeSpeciesKey,
  resolveDomainCollectionName,
  resolveInterologCollectionName
} = require("../utils/speciesRegistry");
const { resolveAliases } = require("./aliasService");

const SMALL_CHUNK_SIZE = 1000;
const LARGE_CHUNK_THRESHOLD = 8000;
const LARGE_CHUNK_SIZE = 8000;
const BLAST_GENE_CHUNK_SIZE = 5000;
const PPI_QUERY_CONCURRENCY = 6;

let lastResultTimestamp = 0;

function assertSafeIdentifier(name, label) {
  const value = String(name || "").trim();
  if (!/^[A-Za-z0-9_]+$/.test(value)) {
    throw new HttpError(400, `Invalid ${label}: ${name}`);
  }
  return value;
}

function parseDbList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function chunk(values, size) {
  const groups = [];
  for (let index = 0; index < values.length; index += size) {
    groups.push(values.slice(index, index + size));
  }
  return groups;
}

async function mapWithConcurrency(items, concurrency, worker) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array(items.length);
  let cursor = 0;

  async function runner() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runner()));
  return results;
}

function appendRows(target, source) {
  for (const row of source) {
    target.push(row);
  }
}

function interologRowKey(row) {
  return `${row.Host_Protein}\0${row.Pathogen_Protein}\0${row.ProteinA || ""}\0${row.ProteinB || ""}\0${row.intdb_x || ""}\0${row.Method || ""}\0${row.Type || ""}\0${row.Confidence ?? ""}\0${row.PMID || ""}`;
}

function dedupeInterologRows(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const key = interologRowKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function ppiRowKey(row) {
  return `${row.ProteinA || ""}\0${row.ProteinB || ""}\0${row.Method || ""}\0${row.Type || ""}\0${row.Confidence ?? ""}\0${row.PMID || ""}`;
}

function dedupePpiRows(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const key = ppiRowKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function getCollectionName() {
  const now = Date.now();
  lastResultTimestamp = now > lastResultTimestamp ? now : lastResultTimestamp + 1;
  return `hpinet${lastResultTimestamp}results`;
}

async function persistResults(records) {
  const resultsDb = useDb("hpinet_results");
  const collectionName = getCollectionName();
  const collection = resultsDb.collection(collectionName);
  if (records.length > 0) {
    await collection.insertMany(records, { ordered: false });
    if (records.length >= 500) {
      await Promise.allSettled([
        collection.createIndex(
          { Confidence: -1 },
          { background: true, name: "Confidence_-1" }
        ),
        collection.createIndex(
          { Host_Protein: 1 },
          { background: true, name: "Host_Protein_1" }
        ),
        collection.createIndex(
          { Pathogen_Protein: 1 },
          { background: true, name: "Pathogen_Protein_1" }
        )
      ]);
    }
  } else {
    await collection.insertOne({ result: "no results" });
  }
  return collectionName;
}

async function fetchBlastRowsMongo(mongoDb, options) {
  if (!options.table) {
    return [];
  }
  const safeTable = assertSafeIdentifier(options.table, "blast table");
  const baseQuery = {
    pident: { $gte: Number(options.ident || 0) },
    evalue: { $lte: Number(options.evalue || 0) },
    qcovs: { $gte: Number(options.coverage || 0) },
    intdb: String(options.intdb)
  };

  const collection = mongoDb.collection(safeTable);
  const projection = { _id: 0, qseqid: 1, sseqid: 1, intdb: 1 };

  if (!options.genes || options.genes.length === 0) {
    return collection.find(baseQuery, { projection }).toArray();
  }

  if (options.genes.length <= BLAST_GENE_CHUNK_SIZE) {
    return collection
      .find({ ...baseQuery, qseqid: { $in: options.genes } }, { projection })
      .toArray();
  }

  const geneChunks = chunk(options.genes, BLAST_GENE_CHUNK_SIZE);
  const batches = await mapWithConcurrency(geneChunks, 4, (geneChunk) =>
    collection
      .find({ ...baseQuery, qseqid: { $in: geneChunk } }, { projection })
      .toArray()
  );

  const combined = [];
  for (const batch of batches) {
    appendRows(combined, batch);
  }
  return combined;
}

async function fetchInteractionRowsMongo(
  mongoDb,
  ppiTableName,
  hostSseqList,
  pathogenSseqList
) {
  const safeTable = assertSafeIdentifier(ppiTableName, "ppi table");
  if (hostSseqList.length === 0 || pathogenSseqList.length === 0) {
    return [];
  }

  const uniqueHost = Array.from(new Set(hostSseqList)).sort();
  const uniquePathogen = Array.from(new Set(pathogenSseqList)).sort();

  const hostIsSmaller = uniqueHost.length <= uniquePathogen.length;
  const hostChunks = hostIsSmaller
    ? chunk(uniqueHost, SMALL_CHUNK_SIZE)
    : uniqueHost.length > LARGE_CHUNK_THRESHOLD
      ? chunk(uniqueHost, LARGE_CHUNK_SIZE)
      : [uniqueHost];

  const pathogenChunks = !hostIsSmaller
    ? chunk(uniquePathogen, SMALL_CHUNK_SIZE)
    : uniquePathogen.length > LARGE_CHUNK_THRESHOLD
      ? chunk(uniquePathogen, LARGE_CHUNK_SIZE)
      : [uniquePathogen];

  const tasks = [];
  for (const hChunk of hostChunks) {
    for (const pChunk of pathogenChunks) {
      tasks.push({ ProteinA: { $in: hChunk }, ProteinB: { $in: pChunk } });
      tasks.push({ ProteinA: { $in: pChunk }, ProteinB: { $in: hChunk } });
    }
  }

  const collection = mongoDb.collection(safeTable);
  const projection = {
    _id: 0,
    ProteinA: 1,
    ProteinB: 1,
    Method: 1,
    Type: 1,
    Confidence: 1,
    PMID: 1
  };

  const batchResults = await mapWithConcurrency(
    tasks,
    PPI_QUERY_CONCURRENCY,
    (filter) => collection.find(filter).project(projection).toArray()
  );

  const rows = [];
  for (const chunkRows of batchResults) {
    appendRows(rows, chunkRows);
  }
  return dedupePpiRows(rows);
}

function buildSseqIndex(rows) {
  const setsBySseq = new Map();
  for (const row of rows) {
    const sseqid = row.sseqid;
    const cleanQseq = cleanGeneId(row.qseqid);
    if (!sseqid || !cleanQseq) {
      continue;
    }
    let set = setsBySseq.get(sseqid);
    if (!set) {
      set = new Set();
      setsBySseq.set(sseqid, set);
    }
    set.add(cleanQseq);
  }

  const index = new Map();
  for (const [sseqid, set] of setsBySseq.entries()) {
    index.set(sseqid, Array.from(set));
  }
  return index;
}

function buildInterologRowsForDb(interologDb, hostBlastRows, pathogenBlastRows, ppiRows) {
  const hostBySseq = buildSseqIndex(hostBlastRows);
  const pathogenBySseq = buildSseqIndex(pathogenBlastRows);
  const results = [];

  for (const ppi of ppiRows) {
    const hostFromA = hostBySseq.get(ppi.ProteinA);
    const pathogenFromB = pathogenBySseq.get(ppi.ProteinB);
    if (hostFromA && pathogenFromB) {
      for (const hostProtein of hostFromA) {
        for (const pathogenProtein of pathogenFromB) {
          results.push({
            Host_Protein: hostProtein,
            Pathogen_Protein: pathogenProtein,
            ProteinA: ppi.ProteinA,
            ProteinB: ppi.ProteinB,
            intdb_x: interologDb,
            Method: ppi.Method,
            Type: ppi.Type,
            Confidence: ppi.Confidence,
            PMID: ppi.PMID
          });
        }
      }
    }

    const hostFromB = hostBySseq.get(ppi.ProteinB);
    const pathogenFromA = pathogenBySseq.get(ppi.ProteinA);
    if (hostFromB && pathogenFromA) {
      for (const hostProtein of hostFromB) {
        for (const pathogenProtein of pathogenFromA) {
          results.push({
            Host_Protein: hostProtein,
            Pathogen_Protein: pathogenProtein,
            ProteinA: ppi.ProteinA,
            ProteinB: ppi.ProteinB,
            intdb_x: interologDb,
            Method: ppi.Method,
            Type: ppi.Type,
            Confidence: ppi.Confidence,
            PMID: ppi.PMID
          });
        }
      }
    }
  }

  return dedupeInterologRows(results);
}

async function buildInterologRecords({
  mongoDb,
  hostTable,
  pathogenTable,
  intdbList,
  payload,
  expandedHostGenes,
  expandedPathogenGenes
}) {
  if (!hostTable || !pathogenTable) {
    return [];
  }

  const perDbRows = await Promise.all(
    intdbList.map(async (intdb) => {
      const interologDb = assertSafeIdentifier(intdb, "interolog db");
      const [hostBlastRows, pathogenBlastRows] = await Promise.all([
        fetchBlastRowsMongo(mongoDb, {
          table: hostTable,
          ident: payload.hi,
          coverage: payload.hc,
          evalue: payload.he,
          intdb: interologDb,
          genes: expandedHostGenes
        }),
        fetchBlastRowsMongo(mongoDb, {
          table: pathogenTable,
          ident: payload.pi,
          coverage: payload.pc,
          evalue: payload.pe,
          intdb: interologDb,
          genes: expandedPathogenGenes
        })
      ]);

      if (hostBlastRows.length === 0 || pathogenBlastRows.length === 0) {
        return [];
      }

      const ppiTable = `${interologDb}s`;
      const hostSseq = Array.from(
        new Set(hostBlastRows.map((row) => row.sseqid).filter(Boolean))
      );
      const pathogenSseq = Array.from(
        new Set(pathogenBlastRows.map((row) => row.sseqid).filter(Boolean))
      );
      const ppiRows = await fetchInteractionRowsMongo(
        mongoDb,
        ppiTable,
        hostSseq,
        pathogenSseq
      );

      if (ppiRows.length === 0) {
        return [];
      }

      return buildInterologRowsForDb(
        interologDb,
        hostBlastRows,
        pathogenBlastRows,
        ppiRows
      );
    })
  );

  const combined = [];
  for (const dbRows of perDbRows) {
    appendRows(combined, dbRows);
  }
  return dedupeInterologRows(combined);
}

async function fetchDomainRowsForConsensus({
  mongoDb,
  hostSpecies,
  pathogenSpecies,
  idType,
  genes,
  domdbList
}) {
  const domdbVariants = Array.from(
    new Set(
      domdbList
        .map((item) => String(item).trim())
        .filter(Boolean)
        .flatMap((item) => [item, item.toUpperCase(), item.toLowerCase()])
    )
  );

  if (domdbVariants.length === 0) {
    return [];
  }

  const domainTable = await resolveDomainCollectionName(
    mongoDb,
    `${hostSpecies}_${pathogenSpecies}`
  );
  const safeTable = assertSafeIdentifier(domainTable, "consensus domain table");

  const query = {
    intdb: { $in: domdbVariants }
  };

  if (genes.length > 0 && (idType === "host" || idType === "pathogen")) {
    const targetSpecies = idType === "host" ? hostSpecies : pathogenSpecies;
    const { rawVariants, cleanVariants } = await resolveAliases({
      species: targetSpecies,
      genes,
      db: mongoDb
    });
    const expandedGenes = Array.from(
      new Set([...rawVariants, ...cleanVariants])
    ).filter(Boolean);

    if (idType === "host") {
      query.Host_Protein = { $in: expandedGenes };
    } else {
      query.Pathogen_Protein = { $in: expandedGenes };
    }
  }

  const rows = await mongoDb
    .collection(safeTable)
    .find(query, {
      projection: {
        _id: 0,
        Host_Protein: 1,
        Pathogen_Protein: 1,
        ProteinA: 1,
        ProteinB: 1,
        Score: 1,
        score: 1,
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
        DomianB_interpro: 1,
        intdb: 1
      }
    })
    .toArray();

  return rows.map((row) => ({
    Host_Protein: cleanGeneId(row.Host_Protein),
    Pathogen_Protein: cleanGeneId(row.Pathogen_Protein),
    ProteinA: row.ProteinA,
    ProteinB: row.ProteinB,
    Score: row.Score ?? row.score,
    DomainA_name: row.DomainA_name ?? row.DomianA_name,
    DomainA_desc: row.DomainA_desc ?? row.DomianA_desc,
    DomainA_interpro: row.DomainA_interpro ?? row.DomianA_interpro,
    DomainB_name: row.DomainB_name ?? row.DomianB_name,
    DomainB_desc: row.DomainB_desc ?? row.DomianB_desc,
    DomainB_interpro: row.DomainB_interpro ?? row.DomianB_interpro,
    intdb: row.intdb
  }));
}

function consensusRowKey(row) {
  return `${row.Host_Protein}\0${row.Pathogen_Protein}\0${row.ProteinA_x || ""}\0${row.ProteinB_x || ""}\0${row.intdb_x || ""}\0${row.ProteinA_y || ""}\0${row.ProteinB_y || ""}\0${row.intdb || ""}\0${row.Method || ""}\0${row.PMID || ""}`;
}

function mergeConsensus(interologRows, domainRows) {
  const domainByCleanPair = new Map();
  const domainByBasePair = new Map();

  for (const d of domainRows) {
    const hClean = cleanGeneId(d.Host_Protein);
    const pClean = cleanGeneId(d.Pathogen_Protein);
    if (!hClean || !pClean) continue;

    const normalizedDomain = {
      ...d,
      Host_Protein: hClean,
      Pathogen_Protein: pClean
    };

    const cleanKey = `${hClean}||${pClean}`;
    let cleanList = domainByCleanPair.get(cleanKey);
    if (!cleanList) {
      cleanList = [];
      domainByCleanPair.set(cleanKey, cleanList);
    }
    cleanList.push(normalizedDomain);

    const baseKey = `${toGeneBase(hClean).toLowerCase()}||${toGeneBase(pClean).toLowerCase()}`;
    let baseList = domainByBasePair.get(baseKey);
    if (!baseList) {
      baseList = [];
      domainByBasePair.set(baseKey, baseList);
    }
    baseList.push(normalizedDomain);
  }

  const merged = [];
  const seen = new Set();

  for (const row of interologRows) {
    const hClean = cleanGeneId(row.Host_Protein);
    const pClean = cleanGeneId(row.Pathogen_Protein);
    if (!hClean || !pClean) continue;

    const cleanKey = `${hClean}||${pClean}`;
    let matches = domainByCleanPair.get(cleanKey);
    if (!matches || matches.length === 0) {
      const baseKey = `${toGeneBase(hClean).toLowerCase()}||${toGeneBase(pClean).toLowerCase()}`;
      matches = domainByBasePair.get(baseKey) || [];
    }

    for (const d of matches) {
      const domainAName = d.DomainA_name ?? d.DomianA_name;
      const domainADesc = d.DomainA_desc ?? d.DomianA_desc;
      const domainAInterpro = d.DomainA_interpro ?? d.DomianA_interpro;
      const domainBName = d.DomainB_name ?? d.DomianB_name;
      const domainBDesc = d.DomainB_desc ?? d.DomianB_desc;
      const domainBInterpro = d.DomainB_interpro ?? d.DomianB_interpro;
      const domainScore = d.Score ?? d.score;

      const record = {
        Host_Protein: hClean,
        Pathogen_Protein: pClean,
        ProteinA: row.ProteinA,
        ProteinB: row.ProteinB,
        ProteinA_x: row.ProteinA,
        ProteinB_x: row.ProteinB,
        intdb_x: row.intdb_x,
        Method: row.Method,
        Type: row.Type,
        Confidence: row.Confidence,
        PMID: row.PMID,
        ProteinA_y: d.ProteinA,
        ProteinB_y: d.ProteinB,
        Score: domainScore,
        score: domainScore,
        DomainA_name: domainAName,
        DomianA_name: domainAName,
        DomainA_desc: domainADesc,
        DomainA_interpro: domainAInterpro,
        DomianA_interpro: domainAInterpro,
        DomainB_name: domainBName,
        DomianB_name: domainBName,
        DomainB_desc: domainBDesc,
        DomainB_interpro: domainBInterpro,
        DomianB_interpro: domainBInterpro,
        intdb: d.intdb
      };

      const dedupeKey = consensusRowKey(record);
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        merged.push(record);
      }
    }
  }

  return merged;
}

async function runInterologJob(payload, geneCsv) {
  const method = String(payload.category || "").toLowerCase();
  if (method !== "interolog" && method !== "consensus") {
    throw new HttpError(400, `Unsupported category for JS port: ${payload.category}`);
  }

  const rawHost = String(payload.hspecies || "").trim();
  const rawPathogen = String(payload.pspecies || "").trim();
  assertSafeIdentifier(rawHost, "host table");
  assertSafeIdentifier(rawPathogen, "pathogen table");

  const hostSpecies = normalizeSpeciesKey(rawHost.replace(/^interolog_/i, ""));
  const pathogenSpecies = normalizeSpeciesKey(rawPathogen.replace(/^interolog_/i, ""));
  const idType = String(payload.ids || "").toLowerCase();
  const genes = toGeneList(geneCsv);

  const intdbList = parseDbList(payload.intdb).map((item) => item.toLowerCase());
  const domdbList = parseDbList(payload.domdb);

  if (intdbList.length === 0) {
    throw new HttpError(400, "At least one interolog DB is required");
  }

  if (payload.searchType === "keyword" && payload.keyword && genes.length === 0) {
    return persistResults([]);
  }

  const mongoDb = useDb(env.INTEROLOG_MONGO_DB);

  try {
    const [hostTable, pathogenTable] = await Promise.all([
      resolveInterologCollectionName(mongoDb, rawHost),
      resolveInterologCollectionName(mongoDb, rawPathogen)
    ]);

    if (!hostTable || !pathogenTable) {
      return persistResults([]);
    }

    const hostGenes = idType === "host" ? genes : [];
    const pathogenGenes = idType === "pathogen" ? genes : [];

    const [expandedHostGenes, expandedPathogenGenes] = await Promise.all([
      hostGenes.length > 0
        ? resolveAliases({ species: hostSpecies, genes: hostGenes, db: mongoDb }).then(
            ({ rawVariants, cleanVariants }) =>
              Array.from(new Set([...rawVariants, ...cleanVariants])).filter(Boolean)
          )
        : Promise.resolve([]),
      pathogenGenes.length > 0
        ? resolveAliases({
            species: pathogenSpecies,
            genes: pathogenGenes,
            db: mongoDb
          }).then(({ rawVariants, cleanVariants }) =>
            Array.from(new Set([...rawVariants, ...cleanVariants])).filter(Boolean)
          )
        : Promise.resolve([])
    ]);

    const interologRows = await buildInterologRecords({
      mongoDb,
      hostTable,
      pathogenTable,
      intdbList,
      payload,
      expandedHostGenes,
      expandedPathogenGenes
    });

    if (method === "interolog" || interologRows.length === 0) {
      return persistResults(interologRows);
    }

    const domainRows = await fetchDomainRowsForConsensus({
      mongoDb,
      hostSpecies,
      pathogenSpecies,
      idType,
      genes,
      domdbList
    });
    const consensusRows = mergeConsensus(interologRows, domainRows);
    return persistResults(consensusRows);
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(500, "JS interolog job failed", error.message || String(error));
  }
}

module.exports = {
  runInterologJob,
  buildInterologRecords,
  fetchInteractionRowsMongo,
  fetchDomainRowsForConsensus,
  mergeConsensus
};
