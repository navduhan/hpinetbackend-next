const { mongoose } = require("../db/mongoose");

const SCHEMA_OPTS = { strict: false, strictQuery: false, versionKey: false };

const wheatSchema = new mongoose.Schema(
  {
    result: String,
    Host_Protein: String,
    Pathogen_Protein: String,
    ProteinA: String,
    ProteinB: String,
    intdb_x: String,
    Method: String,
    Type: String,
    Confidence: String,
    PMID: String
  },
  SCHEMA_OPTS
);

const goppiSchema = new mongoose.Schema(
  {
    result: String,
    Host_Protein: String,
    Pathogen_Protein: String,
    Host_GO: String,
    Pathogen_GO: String,
    score: Number
  },
  SCHEMA_OPTS
);

const phyloSchema = new mongoose.Schema(
  {
    result: String,
    Host_Protein: String,
    Pathogen_Protein: String,
    Score: Number,
    Host_Pattern: String,
    Pathogen_Pattern: String
  },
  SCHEMA_OPTS
);

const domainSchema = new mongoose.Schema(
  {
    result: String,
    Host_Protein: String,
    Pathogen_Protein: String,
    ProteinA: String,
    ProteinB: String,
    score: Number,
    DomainA_name: String,
    DomianA_name: String,
    DomainA_desc: String,
    DomianA_desc: String,
    DomainA_interpro: String,
    DomianA_interpro: String,
    DomainB_name: String,
    DomianB_name: String,
    DomainB_desc: String,
    DomianB_desc: String,
    DomainB_interpro: String,
    DomianB_interpro: String,
    intdb: String
  },
  SCHEMA_OPTS
);

const consensusSchema = new mongoose.Schema(
  {
    result: String,
    Host_Protein: String,
    Pathogen_Protein: String,
    ProteinA_x: String,
    ProteinB_x: String,
    intdb_x: String,
    Method: String,
    Type: String,
    Confidence: String,
    PMID: String,
    ProteinA_y: String,
    ProteinB_y: String,
    score: Number,
    DomainA_name: String,
    DomianA_name: String,
    DomainA_desc: String,
    DomianA_desc: String,
    DomainA_interpro: String,
    DomianA_interpro: String,
    DomainB_name: String,
    DomianB_name: String,
    DomainB_desc: String,
    DomianB_desc: String,
    DomainB_interpro: String,
    DomianB_interpro: String,
    intdb: String
  },
  SCHEMA_OPTS
);

module.exports = {
  wheatSchema,
  goppiSchema,
  phyloSchema,
  domainSchema,
  consensusSchema
};
