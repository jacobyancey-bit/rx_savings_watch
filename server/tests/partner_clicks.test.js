const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { getDb, initSchema } = require('../src/db');
const { createApp } = require('../src/app');
const config = require('../src/config');
const {
  ALLOWED_PARTNER_CLICK_IDS,
  recordPartnerClick,
  getPartnerClickSummary,
} = require('../src/services/partnerResolver');

describe('Zero-PII Outbound Partner Click Aggregates (partner_clicks)', () => {
  let db;
  let server;
  let baseUrl;

  before(async () => {
    db = getDb(':memory:');
    initSchema(db);
    const app = createApp(db, { enableRateLimiter: false });
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (db) db.close();
  });

  it('creates partner_clicks with aggregate-only columns (partner_id, year_month, count) and migrates legacy DBs', () => {
    const legacyDb = getDb(':memory:');
    legacyDb.exec(`
      CREATE TABLE drugs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rxcui TEXT UNIQUE NOT NULL,
        brand_name TEXT,
        generic_name TEXT NOT NULL
      );
      INSERT INTO drugs (rxcui, brand_name, generic_name) VALUES ('153165', 'Lipitor', 'atorvastatin');
    `);
    initSchema(legacyDb);

    try {
      const cols = legacyDb.prepare('PRAGMA table_info(partner_clicks)').all();
      assert.deepEqual(
        cols.map((c) => c.name),
        ['partner_id', 'year_month', 'count'],
        'partner_clicks must contain ONLY partner_id, year_month, and count (zero drug/user/IP columns)',
      );
      const pkCols = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
      assert.deepEqual(pkCols, ['partner_id', 'year_month']);
      assert.equal(legacyDb.prepare('SELECT rxcui FROM drugs').get().rxcui, '153165');
    } finally {
      legacyDb.close();
    }
  });

  it('aggregates counts per (partner_id, year_month) and rejects non-allowlisted IDs', () => {
    const unitDb = getDb(':memory:');
    initSchema(unitDb);
    try {
      const nov = new Date(Date.UTC(2026, 10, 15, 12, 0, 0));
      const dec = new Date(Date.UTC(2026, 11, 3, 12, 0, 0));

      assert.deepEqual(recordPartnerClick(unitDb, 'cost_plus_drugs', nov), {
        recorded: true,
        partner_id: 'cost_plus_drugs',
        year_month: '2026-11',
      });
      assert.deepEqual(recordPartnerClick(unitDb, 'cost_plus_drugs', nov), {
        recorded: true,
        partner_id: 'cost_plus_drugs',
        year_month: '2026-11',
      });
      assert.deepEqual(recordPartnerClick(unitDb, 'COST_PLUS_DRUGS', dec), {
        recorded: true,
        partner_id: 'cost_plus_drugs',
        year_month: '2026-12',
      });
      assert.deepEqual(recordPartnerClick(unitDb, 'goodrx', dec), {
        recorded: true,
        partner_id: 'goodrx',
        year_month: '2026-12',
      });

      // Reject drug names, RxCUIs, empty strings, and unknown partner IDs
      for (const bad of ['', null, undefined, 'lipitor', '153165', 'unknown_pharmacy', 'goodrx; DROP TABLE drugs']) {
        assert.deepEqual(recordPartnerClick(unitDb, bad, dec), { recorded: false });
      }

      const summary = getPartnerClickSummary(unitDb);
      assert.deepEqual(summary.by_month, [
        { partner_id: 'cost_plus_drugs', year_month: '2026-12', count: 1 },
        { partner_id: 'goodrx', year_month: '2026-12', count: 1 },
        { partner_id: 'cost_plus_drugs', year_month: '2026-11', count: 2 },
      ]);
      assert.deepEqual(summary.all_time, {
        cost_plus_drugs: 3,
        goodrx: 1,
      });
      assert.ok(ALLOWED_PARTNER_CLICK_IDS.has('amazon_pharmacy'));
      assert.ok(ALLOWED_PARTNER_CLICK_IDS.has('singlecare'));
    } finally {
      unitDb.close();
    }
  });

  it('POST /api/partners/click records aggregate clicks, ignores extra fields, and exposes totals in /api/admin/stats', async () => {
    // GET must not exist (POST-only)
    const getRes = await fetch(`${baseUrl}/api/partners/click?partner_id=goodrx`);
    assert.equal(getRes.status, 404);

    // Invalid partner_id returns 400
    const badRes = await fetch(`${baseUrl}/api/partners/click`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ partner_id: 'lipitor_10mg' }),
    });
    assert.equal(badRes.status, 400);

    // Valid click with extraneous PHI-like fields -> only partner_id + year_month + count persisted
    const ok1 = await fetch(`${baseUrl}/api/partners/click`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partner_id: 'amazon_pharmacy',
        rxcui: '153165',
        drug: 'Lipitor',
        user_id: 'user_abc',
        ip: '203.0.113.10',
      }),
    });
    assert.equal(ok1.status, 200);
    const ok1Body = await ok1.json();
    assert.equal(ok1Body.recorded, true);
    assert.equal(ok1Body.partner_id, 'amazon_pharmacy');
    assert.match(ok1Body.year_month, /^\d{4}-\d{2}$/);

    const ok2 = await fetch(`${baseUrl}/api/partners/click`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ partner_id: 'singlecare' }),
    });
    assert.equal(ok2.status, 200);

    const rows = db.prepare('SELECT * FROM partner_clicks ORDER BY partner_id ASC').all();
    assert.equal(rows.length, 2);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['count', 'partner_id', 'year_month']);
    assert.equal(rows[0].partner_id, 'amazon_pharmacy');
    assert.equal(rows[0].count, 1);
    assert.equal(rows[1].partner_id, 'singlecare');
    assert.equal(rows[1].count, 1);

    // Admin stats endpoint surfaces partner_clicks summary behind X-Admin-Key
    const statsRes = await fetch(`${baseUrl}/api/admin/stats`, {
      headers: { 'X-Admin-Key': config.ADMIN_API_KEY },
    });
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json();
    assert.equal(stats.partner_clicks.all_time.amazon_pharmacy, 1);
    assert.equal(stats.partner_clicks.all_time.singlecare, 1);
    assert.equal(stats.partner_clicks.by_month.length, 2);
  });
});
