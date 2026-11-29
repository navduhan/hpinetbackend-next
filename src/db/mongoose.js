const { MONGODB_URI } = require("../config/env");

let mongoose;
try {
  mongoose = require("mongoose");
  mongoose.set("strictQuery", true);
} catch (error) {
  if (!error || error.code !== "MODULE_NOT_FOUND") {
    throw error;
  }
  mongoose = {
    connection: {
      readyState: 0,
      useDb() {
        throw error;
      }
    },
    Schema: class Schema {
      constructor(definition, options) {
        this.definition = definition;
        this.options = options;
      }
    },
    connect() {
      throw error;
    },
    async disconnect() {}
  };
}

function connectMongo() {
  return mongoose.connect(MONGODB_URI);
}

function useDb(name) {
  return mongoose.connection.useDb(name, { useCache: true });
}

function getOrCreateModel(db, name, schema) {
  return db.models[name] || db.model(name, schema, name);
}

module.exports = {
  mongoose,
  connectMongo,
  useDb,
  getOrCreateModel
};
