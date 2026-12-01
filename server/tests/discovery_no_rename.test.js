const test = require('node:test');
const assert = require('node:assert/strict');
const { getDb, initSchema } = require('../src/db');
const { ingestLiveDrug } = require('../src/ingestion/live_feeds');

// The rxcui "Spiriva Respimat" resolved to on production: the HandiHaler capsule row's rxcui
const SPIRIVA_SBD = [{ rxcui: '580261', name: 'tiotropium 0.018 MG Inhalation Powder [Spiriva]' }];

async function withRxNav(fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const m = String(url).match(/rxnav\.nlm\.nih\.gov\/REST\/drugs\.json\?name=([^&]+)/);
    if (!m || !/^spiriva/i.test(decodeURIComponent(m[1]))) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ drugGroup: { conceptGroup: [{ tty: 'SBD', conceptProperties: SPIRIVA_SBD }] } }) };
  };
  try { return await fn(); } finally { globalThis.fetch = originalFetch; }
}

function dbWithHandihaler() {
  const db = getDb(':memory:');
  initSchema(db);
  db.prepare("INSERT INTO drugs (rxcui, brand_name, generic_name, dosage_form) VALUES ('580261', 'Spiriva Handihaler', 'tiotropium bromide', 'inhalation powder')").run();
  return db;
}

test('discovery never renames another drug: a "Spiriva" lookup that matched Respimat leaves the HandiHaler row untouched', async () => {
  await withRxNav(async () => {
    const db = dbWithHandihaler();
    const res = await ingestLiveDrug(db, { brand_name: 'Spiriva Respimat', generic_name: 'tiotropium bromide inhalation spray', from_discovery: true });
    assert.equal(res.skipped, true);
    assert.equal(res.reason, 'rxcui_held_by_other_brand');
    const row = db.prepare("SELECT * FROM drugs WHERE rxcui = '580261'").get();
    assert.equal(row.brand_name, 'Spiriva Handihaler');
    assert.equal(row.generic_name, 'tiotropium bromide');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM market_availability').get().n, 0, 'no Respimat data attached');
  });
});

test('curated seed runs (not discovery) still rename, e.g. "Glucotrol Xl" -> "Glucotrol"', async () => {
  await withRxNav(async () => {
    const db = dbWithHandihaler();
    const res = await ingestLiveDrug(db, { brand_name: 'Spiriva', generic_name: 'tiotropium bromide' });
    assert.equal(res.rxcui, '580261');
    assert.equal(db.prepare("SELECT brand_name FROM drugs WHERE rxcui = '580261'").get().brand_name, 'Spiriva');
  });
});
