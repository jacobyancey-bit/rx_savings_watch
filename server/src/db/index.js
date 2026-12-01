const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');

let dbInstance = null;

/**
 * Get or initialize SQLite Database connection
 * @param {string} [customPath] Optional custom DB path or ':memory:'
 * @returns {DatabaseSync}
 */
function getDb(customPath) {
  if (dbInstance && !customPath) {
    return dbInstance;
  }

  const dbPath = customPath || config.DB_PATH;
  
  // Ensure directory exists if writing to file
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const db = new DatabaseSync(dbPath);
  
  // Configure pragmas for performance and data integrity
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  
  if (!customPath) {
    dbInstance = db;
  }
  
  return db;
}

/**
 * Initialize schema if not present
 * @param {DatabaseSync} db
 */
function initSchema(db) {
  const schemaSql = fs.readFileSync(config.SCHEMA_PATH, 'utf8');
  db.exec(schemaSql);

  // Backwards-compatible migrations for existing production SQLite databases
  const cols = db.prepare('PRAGMA table_info(drugs)').all();
  if (!cols.some(c => c.name === 'dosage_options')) {
    db.exec('ALTER TABLE drugs ADD COLUMN dosage_options TEXT;');
  }
  if (!cols.some(c => c.name === 'reference_brands')) {
    db.exec('ALTER TABLE drugs ADD COLUMN reference_brands TEXT;');
  }

  // FDA application number per listed product: lets the detector tell a biosimilar's
  // products from the reference biologic's (both are BLA products).
  const marketCols = db.prepare('PRAGMA table_info(market_availability)').all();
  if (!marketCols.some(c => c.name === 'application_number')) {
    db.exec('ALTER TABLE market_availability ADD COLUMN application_number TEXT;');
  }

  // Backwards-compatible migrations for b2b_partners Stripe & NPI columns
  const b2bCols = db.prepare('PRAGMA table_info(b2b_partners)').all();
  if (b2bCols.length > 0) {
    if (!b2bCols.some(c => c.name === 'npi_number')) {
      db.exec('ALTER TABLE b2b_partners ADD COLUMN npi_number TEXT;');
    }
    if (!b2bCols.some(c => c.name === 'npi_verified')) {
      db.exec('ALTER TABLE b2b_partners ADD COLUMN npi_verified INTEGER NOT NULL DEFAULT 0;');
    }
    if (!b2bCols.some(c => c.name === 'payment_status')) {
      db.exec("ALTER TABLE b2b_partners ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'unpaid';");
    }
    if (!b2bCols.some(c => c.name === 'stripe_customer_id')) {
      db.exec('ALTER TABLE b2b_partners ADD COLUMN stripe_customer_id TEXT;');
    }
    if (!b2bCols.some(c => c.name === 'stripe_subscription_id')) {
      db.exec('ALTER TABLE b2b_partners ADD COLUMN stripe_subscription_id TEXT;');
    }
    if (!b2bCols.some(c => c.name === 'services')) {
      db.exec("ALTER TABLE b2b_partners ADD COLUMN services TEXT NOT NULL DEFAULT '';");
    }
    if (!b2bCols.some(c => c.name === 'cash_price_note')) {
      db.exec('ALTER TABLE b2b_partners ADD COLUMN cash_price_note TEXT;');
    }
    if (!b2bCols.some(c => c.name === 'impressions_count')) {
      db.exec('ALTER TABLE b2b_partners ADD COLUMN impressions_count INTEGER NOT NULL DEFAULT 0;');
    }
    if (!b2bCols.some(c => c.name === 'call_clicks')) {
      db.exec('ALTER TABLE b2b_partners ADD COLUMN call_clicks INTEGER NOT NULL DEFAULT 0;');
    }
    if (!b2bCols.some(c => c.name === 'transfer_clicks')) {
      db.exec('ALTER TABLE b2b_partners ADD COLUMN transfer_clicks INTEGER NOT NULL DEFAULT 0;');
    }
    if (!b2bCols.some(c => c.name === 'website_clicks')) {
      db.exec('ALTER TABLE b2b_partners ADD COLUMN website_clicks INTEGER NOT NULL DEFAULT 0;');
    }
  }
}

/**
 * Close the global database connection
 */
function closeDb() {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

module.exports = {
  getDb,
  initSchema,
  closeDb
};
