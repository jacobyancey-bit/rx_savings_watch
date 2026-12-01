const test = require('node:test');
const assert = require('node:assert/strict');
const { getDb, initSchema } = require('../src/db');
const { ingestLiveDrug, matchesNadacIngredientProfile } = require('../src/ingestion/live_feeds');

test('NADAC matcher: oxalate / hydrobromide (HBR) salts match their base-name NADAC rows', () => {
  // Real NADAC descriptions; the seed list names these drugs with their salts
  assert.equal(matchesNadacIngredientProfile('ESCITALOPRAM 10 MG TABLET', 'escitalopram oxalate', false, {}), true);
  assert.equal(matchesNadacIngredientProfile('CITALOPRAM HBR 20 MG TABLET', 'citalopram hydrobromide', false, {}), true);
  assert.equal(matchesNadacIngredientProfile('CITALOPRAM HBR 20 MG TABLET', 'citalopram', false, {}), true);
  // Unchanged: other salts and a different ingredient
  assert.equal(matchesNadacIngredientProfile('METFORMIN HCL 500 MG TABLET', 'metformin hydrochloride', false, {}), true);
  assert.equal(matchesNadacIngredientProfile('CITALOPRAM HBR 20 MG TABLET', 'escitalopram oxalate', false, {}), false);
});

test('ingestLiveDrug: a salt-only generic_name difference never overwrites the stored name; a different ingredient still does', async () => {
  const sbd = {
    lexapro: [{ rxcui: '352272', name: 'escitalopram 10 MG Oral Tablet [Lexapro]' }],
    augmentin: [{ rxcui: '824190', name: 'amoxicillin 500 MG / clavulanate 125 MG Oral Tablet [Augmentin]' }],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const m = String(url).match(/rxnav\.nlm\.nih\.gov\/REST\/drugs\.json\?name=([^&]+)/);
    const list = m ? sbd[decodeURIComponent(m[1]).toLowerCase()] : null;
    if (!list) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ drugGroup: { conceptGroup: [{ tty: 'SBD', conceptProperties: list }] } }) };
  };
  try {
    const db = getDb(':memory:');
    initSchema(db);
    const genericOf = (rxcui) => db.prepare('SELECT generic_name FROM drugs WHERE rxcui = ?').get(rxcui).generic_name;
    db.prepare("INSERT INTO drugs (rxcui, brand_name, generic_name) VALUES ('352272', 'Lexapro', 'escitalopram')").run();

    // Seed run (salt name) keeps the stored base name
    await ingestLiveDrug(db, { brand_name: 'Lexapro', generic_name: 'escitalopram oxalate' });
    assert.equal(genericOf('352272'), 'escitalopram');

    // And the other direction: stored salt name survives a base-name refresh
    db.prepare("UPDATE drugs SET generic_name = 'escitalopram oxalate' WHERE rxcui = '352272'").run();
    await ingestLiveDrug(db, { brand_name: 'Lexapro', generic_name: 'escitalopram', rxcui: '352272' });
    assert.equal(genericOf('352272'), 'escitalopram oxalate');

    // A different ingredient set (a stale single-ingredient name on a combo) is still corrected
    db.prepare("INSERT INTO drugs (rxcui, brand_name, generic_name) VALUES ('824190', 'Augmentin', 'amoxicillin')").run();
    await ingestLiveDrug(db, { brand_name: 'Augmentin', generic_name: 'amoxicillin and clavulanate potassium' });
    assert.equal(genericOf('824190'), 'amoxicillin and clavulanate potassium');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
