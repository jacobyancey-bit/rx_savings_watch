const test = require('node:test');
const assert = require('node:assert/strict');
const { getDb, initSchema, prepareDrugByRxcuiLookup, repointDrugRxcui } = require('../src/db');
const { runAllIngestions } = require('../src/ingestion');
const { GenericLaunchDetector } = require('../src/detector');
const { createApp } = require('../src/app');

// Helper to make mock requests to express app without spinning up network socket
function makeRequest(app, method, path, body = null, headers = {}) {
  return new Promise((resolve) => {
    const req = {
      method,
      url: path,
      body,
      headers: {
        'content-type': 'application/json',
        ...headers
      }
    };

    let statusCode = 200;
    const resHeaders = {};
    let responseBody = null;

    const res = {
      setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
      getHeader(k) { return resHeaders[k.toLowerCase()]; },
      removeHeader(k) { delete resHeaders[k.toLowerCase()]; },
      status(code) {
        statusCode = code;
        return this;
      },
      json(data) {
        responseBody = data;
        resolve({ statusCode, headers: resHeaders, body: responseBody });
      },
      send(data) {
        responseBody = data;
        resolve({ statusCode, headers: resHeaders, body: responseBody });
      }
    };

    app.handle(req, res);
  });
}

function freshDb() {
  const db = getDb(':memory:');
  initSchema(db);
  return db;
}

function insertDrug(db, rxcui, brand) {
  db.prepare('INSERT INTO drugs (rxcui, brand_name, generic_name) VALUES (?, ?, ?)').run(rxcui, brand, brand.toLowerCase());
  return db.prepare('SELECT id FROM drugs WHERE rxcui = ?').get(rxcui).id;
}

test('rxcui repoint: corrected rxcui becomes canonical and the old one stays resolvable as an alias', () => {
  const db = freshDb();
  const find = prepareDrugByRxcuiLookup(db);
  // Effexor XR was stored with the IR Effexor tablet's rxcui
  const id = insertDrug(db, '208851', 'Effexor XR');

  assert.deepEqual(repointDrugRxcui(db, id, '208851', '1000001'), { repointed: true });
  assert.equal(db.prepare('SELECT rxcui FROM drugs WHERE id = ?').get(id).rxcui, '1000001');
  assert.equal(find('1000001').id, id);
  assert.equal(find('208851').id, id, 'old on-device rxcui must still resolve');
  assert.equal(find(208851).id, id, 'numeric rxcuis resolve too');
  assert.equal(find('999'), undefined);
});

test('rxcui repoint: never merges two drugs, and moving back (A -> B -> A) leaves no stale alias', () => {
  const db = freshDb();
  const find = prepareDrugByRxcuiLookup(db);
  const cardizem = insertDrug(db, '830798', 'Cardizem CD');
  const other = insertDrug(db, '830876', 'Cardizem LA');

  // Target rxcui owned by another drug -> refused, nothing changes
  assert.deepEqual(repointDrugRxcui(db, cardizem, '830798', '830876'), { repointed: false, reason: 'rxcui_owned_by_other_drug' });
  assert.equal(find('830798').id, cardizem);
  assert.equal(find('830876').id, other);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM drug_rxcui_aliases').get().n, 0);

  // Target rxcui is an alias of another drug -> refused
  assert.equal(repointDrugRxcui(db, other, '830876', '2000002').repointed, true);
  assert.deepEqual(repointDrugRxcui(db, cardizem, '830798', '830876'), { repointed: false, reason: 'rxcui_alias_of_other_drug' });

  // A -> B -> A
  assert.equal(repointDrugRxcui(db, cardizem, '830798', '3000003').repointed, true);
  assert.equal(repointDrugRxcui(db, cardizem, '3000003', '830798').repointed, true);
  assert.equal(find('830798').id, cardizem);
  assert.equal(find('3000003').id, cardizem);
  const aliases = db.prepare('SELECT alias_rxcui FROM drug_rxcui_aliases WHERE drug_id = ? ORDER BY alias_rxcui').all(cardizem).map(r => r.alias_rxcui);
  assert.deepEqual(aliases, ['3000003']);

  assert.deepEqual(repointDrugRxcui(db, cardizem, '830798', '830798'), { repointed: false, reason: 'unchanged' });
});

test('API: an aliased (pre-correction) rxcui still works in /check-updates and /drugs/detail, echoed back unchanged', async () => {
  const db = freshDb();
  await runAllIngestions(db);
  new GenericLaunchDetector(db).runAll({ persistAlert: true });
  const app = createApp(db, { enableRateLimiter: false });

  const before = await makeRequest(app, 'POST', '/api/check-updates', { rxcuis: ['855333'], last_checked: '2020-01-01T00:00:00Z' });
  assert.equal(before.body.drugs.length, 1);
  const vyvanseId = db.prepare("SELECT id FROM drugs WHERE rxcui = '855333'").get().id;

  assert.equal(repointDrugRxcui(db, vyvanseId, '855333', '9990001').repointed, true);

  // Old app install still sends the old rxcui: same drug, same data, rxcui echoed so the app's match + chaff filter keep it
  const after = await makeRequest(app, 'POST', '/api/check-updates', { rxcuis: ['855333'], last_checked: '2020-01-01T00:00:00Z' });
  assert.equal(after.statusCode, 200);
  assert.equal(after.body.drugs.length, 1);
  const d = after.body.drugs[0];
  assert.equal(d.rxcui, '855333');
  assert.equal(d.canonical_rxcui, '9990001');
  assert.equal(d.brand_name, 'Vyvanse');
  assert.equal(d.commercial_generic_available, before.body.drugs[0].commercial_generic_available);
  assert.equal(d.new_alerts_count, before.body.drugs[0].new_alerts_count);

  // New rxcui works as well
  const byNew = await makeRequest(app, 'POST', '/api/check-updates', { rxcuis: ['9990001'] });
  assert.equal(byNew.body.drugs[0].rxcui, '9990001');
  assert.equal(byNew.body.drugs[0].canonical_rxcui, '9990001');

  const detail = await makeRequest(app, 'POST', '/api/drugs/detail', { rxcui: '855333' });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.body.rxcui, '855333');
  assert.equal(detail.body.canonical_rxcui, '9990001');
  assert.equal(detail.body.brand_name, 'Vyvanse');
});

test('ingestLiveDrug: corrects a stale stored rxcui to the picked concept (aliasing the old one), but never moves a brand onto a generic fallback', async () => {
  const { ingestLiveDrug } = require('../src/ingestion/live_feeds');
  // Real RxNav concepts (2026-12-01): Effexor XR was stored as 208851, the IR Effexor 50 MG tablet
  const effexorSbd = [
    { rxcui: '208851', name: 'venlafaxine 50 MG Oral Tablet [Effexor]' },
    { rxcui: '729929', name: '24 HR venlafaxine 75 MG Extended Release Oral Capsule [Effexor]' },
    { rxcui: '729931', name: '24 HR venlafaxine 150 MG Extended Release Oral Capsule [Effexor]' },
    { rxcui: '729932', name: '24 HR venlafaxine 37.5 MG Extended Release Oral Capsule [Effexor]' },
  ];
  const genericOnly = [{ rxcui: '313583', name: 'venlafaxine 75 MG Oral Tablet' }];
  let rxnavByName = {};
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const m = String(url).match(/rxnav\.nlm\.nih\.gov\/REST\/drugs\.json\?name=([^&]+)/);
    const groups = m ? rxnavByName[decodeURIComponent(m[1]).toLowerCase()] : null;
    if (!groups) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ drugGroup: { conceptGroup: groups } }) };
  };
  try {
    const db = freshDb();
    const find = prepareDrugByRxcuiLookup(db);

    const effexorId = insertDrug(db, '208851', 'Effexor XR');
    rxnavByName = { effexor: [{ tty: 'SBD', conceptProperties: effexorSbd }] };
    const res = await ingestLiveDrug(db, { brand_name: 'Effexor XR', generic_name: 'venlafaxine' });
    assert.equal(res.rxcui, '729929');
    const row = db.prepare('SELECT * FROM drugs WHERE id = ?').get(effexorId);
    assert.equal(row.rxcui, '729929');
    assert.equal(row.dosage_form, 'extended release oral capsule');
    assert.equal(find('208851').id, effexorId);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM drugs').get().n, 1, 'no duplicate row created');

    // Brand only matched via a generic (SCD) fallback -> stored brand rxcui is kept
    const brandId = insertDrug(db, '555001', 'Venlaxbrand');
    rxnavByName = { venlafaxine: [{ tty: 'SCD', conceptProperties: genericOnly }] };
    const res2 = await ingestLiveDrug(db, { brand_name: 'Venlaxbrand', generic_name: 'venlafaxine' });
    assert.equal(res2.rxcui, '555001');
    assert.equal(db.prepare('SELECT rxcui FROM drugs WHERE id = ?').get(brandId).rxcui, '555001');

    // Picked concept's form is outside the normalized vocabulary (real Prilosec case: plain request
    // picks Granules for Oral Suspension) -> keep the stored DR capsule rxcui that matches dosage_form
    const prilosecId = insertDrug(db, '207212', 'Prilosec');
    db.prepare("UPDATE drugs SET dosage_form = 'delayed release oral capsule' WHERE id = ?").run(prilosecId);
    rxnavByName = { prilosec: [{ tty: 'SBD', conceptProperties: [
      { rxcui: '207212', name: 'omeprazole 20 MG Delayed Release Oral Capsule [Prilosec]' },
      { rxcui: '797061', name: 'omeprazole 10 MG Granules for Oral Suspension [Prilosec]' },
    ] }] };
    const res3 = await ingestLiveDrug(db, { brand_name: 'Prilosec', generic_name: 'omeprazole' });
    assert.equal(res3.rxcui, '207212');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM drug_rxcui_aliases WHERE drug_id = ?').get(prilosecId).n, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ingestLiveDrug: a NEW drug never overwrites a different-route drug that still holds its picked rxcui', async () => {
  const { ingestLiveDrug } = require('../src/ingestion/live_feeds');
  const protonixSbd = [
    { rxcui: '284400', name: 'pantoprazole 40 MG Delayed Release Oral Tablet [Protonix]' },
    { rxcui: '885257', name: 'pantoprazole 40 MG Injection [Protonix]' },
  ];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const m = String(url).match(/rxnav\.nlm\.nih\.gov\/REST\/drugs\.json\?name=([^&]+)/);
    if (!m || decodeURIComponent(m[1]).toLowerCase() !== 'protonix') return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ drugGroup: { conceptGroup: [{ tty: 'SBD', conceptProperties: protonixSbd }] } }) };
  };
  try {
    const db = freshDb();
    const find = prepareDrugByRxcuiLookup(db);
    // Production state: "Protonix I.v." holds the ORAL tablet rxcui
    const ivId = insertDrug(db, '284400', 'Protonix I.v.');
    db.prepare("UPDATE drugs SET dosage_form = 'injection, powder, for solution', generic_name = 'pantoprazole sodium' WHERE id = ?").run(ivId);

    // Seeded oral "Protonix" ingested first -> skipped, I.V. row untouched
    const oral1 = await ingestLiveDrug(db, { brand_name: 'Protonix', generic_name: 'pantoprazole sodium' });
    assert.equal(oral1.skipped, true);
    const iv = db.prepare('SELECT * FROM drugs WHERE id = ?').get(ivId);
    assert.equal(iv.brand_name, 'Protonix I.v.');
    assert.equal(iv.dosage_form, 'injection, powder, for solution');

    // I.V. refreshed -> moves to its injection rxcui (old one aliased)
    const ivRes = await ingestLiveDrug(db, { brand_name: 'Protonix I.v.', generic_name: 'pantoprazole sodium', rxcui: '284400' });
    assert.equal(ivRes.rxcui, '885257');
    assert.equal(db.prepare('SELECT dosage_form FROM drugs WHERE id = ?').get(ivId).dosage_form, 'injection');

    // Oral Protonix can now be created on its own row
    const oral2 = await ingestLiveDrug(db, { brand_name: 'Protonix', generic_name: 'pantoprazole sodium' });
    assert.equal(oral2.rxcui, '284400');
    const oralRow = db.prepare("SELECT * FROM drugs WHERE brand_name = 'Protonix'").get();
    assert.notEqual(oralRow.id, ivId);
    assert.equal(oralRow.dosage_form, 'delayed release oral tablet');
    assert.equal(find('885257').id, ivId);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
