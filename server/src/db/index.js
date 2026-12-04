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

  // Backwards-compatible migration for zero-PII outbound partner click aggregates
  db.exec(`
    CREATE TABLE IF NOT EXISTS partner_clicks (
      partner_id TEXT NOT NULL,
      year_month TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (partner_id, year_month)
    );
    CREATE INDEX IF NOT EXISTS idx_partner_clicks_month ON partner_clicks(year_month);
  `);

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

  // Backwards-compatible migrations for B2B persistence & monthly metrics tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS b2b_monthly_metrics (
      partner_id INTEGER NOT NULL REFERENCES b2b_partners(id) ON DELETE CASCADE,
      year_month TEXT NOT NULL,
      impressions INTEGER NOT NULL DEFAULT 0,
      call_clicks INTEGER NOT NULL DEFAULT 0,
      transfer_clicks INTEGER NOT NULL DEFAULT 0,
      website_clicks INTEGER NOT NULL DEFAULT 0,
      flyer_scans INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (partner_id, year_month)
    );
    CREATE INDEX IF NOT EXISTS idx_b2b_monthly_metrics_month ON b2b_monthly_metrics(year_month);

    CREATE TABLE IF NOT EXISTS b2b_counter_dedupe (
      dedupe_key TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_b2b_counter_dedupe_expires ON b2b_counter_dedupe(expires_at);

    CREATE TABLE IF NOT EXISTS npi_zip_cache (
      zip TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_npi_zip_cache_expires ON npi_zip_cache(expires_at);

    CREATE TABLE IF NOT EXISTS stripe_webhook_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      received_at TEXT DEFAULT (datetime('now'))
    );
  `);

  const monthlyCols = db.prepare('PRAGMA table_info(b2b_monthly_metrics)').all();
  if (monthlyCols.length > 0 && !monthlyCols.some(c => c.name === 'flyer_scans')) {
    db.exec('ALTER TABLE b2b_monthly_metrics ADD COLUMN flyer_scans INTEGER NOT NULL DEFAULT 0;');
  }
}

/**
 * Build a lookup that resolves an rxcui to its drug row: the current rxcui first, then any
 * previous rxcui recorded in drug_rxcui_aliases (so on-device watchlists survive corrections).
 * @param {DatabaseSync} db
 * @returns {(rxcui: string) => object|undefined}
 */
function prepareDrugByRxcuiLookup(db) {
  const byRxcui = db.prepare('SELECT * FROM drugs WHERE rxcui = ?');
  const byAlias = db.prepare(`
    SELECT d.* FROM drug_rxcui_aliases a JOIN drugs d ON d.id = a.drug_id WHERE a.alias_rxcui = ?
  `);
  return (rxcui) => {
    const key = String(rxcui);
    return byRxcui.get(key) || byAlias.get(key);
  };
}

/**
 * Correct a drug's stored rxcui to the canonical concept, keeping the old one as an alias.
 * Never merges two drugs: if another drug already owns newRxcui, nothing changes.
 * @returns {{ repointed: boolean, reason?: string }}
 */
function repointDrugRxcui(db, drugId, oldRxcui, newRxcui) {
  const oldKey = String(oldRxcui);
  const newKey = String(newRxcui);
  if (!newKey || oldKey === newKey) return { repointed: false, reason: 'unchanged' };

  const owner = db.prepare('SELECT id FROM drugs WHERE rxcui = ?').get(newKey);
  if (owner && owner.id !== drugId) return { repointed: false, reason: 'rxcui_owned_by_other_drug' };
  const aliasOwner = db.prepare('SELECT drug_id FROM drug_rxcui_aliases WHERE alias_rxcui = ?').get(newKey);
  if (aliasOwner && aliasOwner.drug_id !== drugId) return { repointed: false, reason: 'rxcui_alias_of_other_drug' };

  db.exec('BEGIN');
  try {
    db.prepare(`
      INSERT INTO drug_rxcui_aliases (alias_rxcui, drug_id) VALUES (?, ?)
      ON CONFLICT(alias_rxcui) DO UPDATE SET drug_id = excluded.drug_id
    `).run(oldKey, drugId);
    // The new rxcui becomes canonical again (e.g. a drug moved A -> B -> A)
    db.prepare('DELETE FROM drug_rxcui_aliases WHERE alias_rxcui = ?').run(newKey);
    db.prepare("UPDATE drugs SET rxcui = ?, updated_at = datetime('now') WHERE id = ?").run(newKey, drugId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { repointed: true };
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
  closeDb,
  prepareDrugByRxcuiLookup,
  repointDrugRxcui,
};
