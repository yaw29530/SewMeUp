const path = require("path");
const fs = require("fs");
const { Low } = require("lowdb");
const { JSONFile } = require("lowdb/node");

const dataRoot = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : __dirname;
const dbDir = path.join(dataRoot, "db");
fs.mkdirSync(dbDir, { recursive: true });
const file = path.join(dbDir, "users.json");
const adapter = new JSONFile(file);

// ✅ Default database structure
const defaultData = {
  users: [],
  tailors: [],
  measurements: [],
  orders: [],
  notifications: [],
  chats: [],
  sessions: {}
};

const db = new Low(adapter, defaultData);

// ✅ Initialize DB properly
async function initDB() {
  await db.read();

  // If empty, write default structure
  db.data ||= defaultData;

  await db.write();
}

module.exports = { db, initDB };
