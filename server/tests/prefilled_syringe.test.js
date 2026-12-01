const test = require('node:test');
const assert = require('node:assert/strict');
const { getDb, initSchema, prepareDrugByRxcuiLookup } = require('../src/db');
const { filterRxNormConcepts, extractRxNormDosageForm, ingestLiveDrug } = require('../src/ingestion/live_feeds');

// Real RxNav SBD lists (2026-12-01)
const STELARA = [
  { rxcui: '1654079', name: '0.5 ML ustekinumab 90 MG/ML Injection [Stelara]' },
  { rxcui: '1811257', name: '26 ML ustekinumab 5 MG/ML Injection [Stelara]' },
  { rxcui: '853354', name: '0.5 ML ustekinumab 90 MG/ML Prefilled Syringe [Stelara]' },
  { rxcui: '853356', name: '1 ML ustekinumab 90 MG/ML Prefilled Syringe [Stelara]' },
];
const HUMIRA = [
  { rxcui: '1655728', name: '0.8 ML adalimumab 50 MG/ML Auto-Injector [Humira]' },
  { rxcui: '1726846', name: '0.4 ML adalimumab 100 MG/ML Prefilled Syringe [Humira]' },
  { rxcui: '1855524', name: '0.8 ML adalimumab 100 MG/ML Prefilled Syringe [Humira]' },
  { rxcui: '1872980', name: '0.4 ML adalimumab 100 MG/ML Auto-Injector [Humira]' },
  { rxcui: '1921010', name: '0.1 ML adalimumab 100 MG/ML Prefilled Syringe [Humira]' },
  { rxcui: '1921017', name: '0.2 ML adalimumab 100 MG/ML Prefilled Syringe [Humira]' },
  { rxcui: '1921240', name: '0.8 ML adalimumab 100 MG/ML Auto-Injector [Humira]' },
  { rxcui: '727705', name: '0.8 ML adalimumab 50 MG/ML Prefilled Syringe [Humira]' },
];

test('Prefilled Syringe is a recognized form but never outranks an auto-injector (Humira has 5 PFS vs 3 auto-injectors)', () => {
  for (const order of [HUMIRA, [...HUMIRA].reverse()]) {
    const p = filterRxNormConcepts(order, { brandName: 'Humira', expectedIngredients: ['adalimumab'] })[0];
    assert.equal(extractRxNormDosageForm(p.name), 'auto-injector');
  }
  for (const order of [STELARA, [...STELARA].reverse()]) {
    const p = filterRxNormConcepts(order, { brandName: 'Stelara', expectedIngredients: ['ustekinumab'] })[0];
    assert.equal(p.rxcui, '853354', 'retail prefilled syringe outranks the bare-Injection vials');
    assert.equal(extractRxNormDosageForm(p.name), 'prefilled syringe');
  }
});

test('ingestLiveDrug: Stelara moves from its vial rxcui to the prefilled syringe, with a matching dosage_form and the old rxcui aliased', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const m = String(url).match(/rxnav\.nlm\.nih\.gov\/REST\/drugs\.json\?name=([^&]+)/);
    if (!m || decodeURIComponent(m[1]).toLowerCase() !== 'stelara') return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ drugGroup: { conceptGroup: [{ tty: 'SBD', conceptProperties: STELARA }] } }) };
  };
  try {
    const db = getDb(':memory:');
    initSchema(db);
    // Production state: vial rxcui + OpenFDA's raw form
    db.prepare("INSERT INTO drugs (rxcui, brand_name, generic_name, dosage_form, drug_type) VALUES ('1654079', 'Stelara', 'ustekinumab', 'injection, solution', 'biologic')").run();
    const id = db.prepare("SELECT id FROM drugs WHERE rxcui = '1654079'").get().id;
    const res = await ingestLiveDrug(db, { brand_name: 'Stelara', generic_name: 'ustekinumab', drug_type: 'biologic' });
    assert.equal(res.rxcui, '853354');
    const row = db.prepare('SELECT * FROM drugs WHERE id = ?').get(id);
    assert.equal(row.rxcui, '853354');
    assert.equal(row.dosage_form, 'prefilled syringe');
    assert.equal(prepareDrugByRxcuiLookup(db)('1654079').id, id, 'old vial rxcui still resolves');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
