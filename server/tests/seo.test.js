const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { getDb, initSchema } = require('../src/db');
const { createApp } = require('../src/app');

function httpGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
}

describe('SEO Routes (/robots.txt, /sitemap.xml, /medications, /medications/:slug)', () => {
  let db;
  let server;
  let port;

  before(async () => {
    process.env.NODE_ENV = 'test';
    db = getDb(':memory:');
    initSchema(db);
    const info = db.prepare(`
      INSERT INTO drugs (rxcui, brand_name, generic_name, active_ingredient, dosage_form, route, strength, drug_type)
      VALUES ('262095', 'Lipitor', 'atorvastatin calcium', 'atorvastatin', 'tablet', 'oral', '10 mg', 'small_molecule')
    `).run();
    db.prepare(`
      INSERT INTO generic_status (drug_id, source, application_number, applicant, approval_date, is_approved_generic, te_code, patent_expiry_date)
      VALUES (?, 'orange_book', 'ANDA076477', 'Teva Pharmaceuticals', '2011-11-30', 1, 'AB', '2011-11-30')
    `).run(info.lastInsertRowid);
    db.prepare(`
      INSERT INTO market_availability (drug_id, source, ndc, labeler_name, marketing_category, is_commercialized, nadac_per_unit, nadac_effective_date, pricing_unit, package_description)
      VALUES (?, 'cms_nadac', '00071-0155-23', 'Pfizer', 'NDA', 1, 12.50, '2026-11-01', 'EA', '10 mg tablet'),
             (?, 'cms_nadac', '00093-5056-98', 'Teva', 'ANDA', 1, 0.15, '2026-11-01', 'EA', '10 mg tablet')
    `).run(info.lastInsertRowid, info.lastInsertRowid);
    db.prepare(`
      INSERT INTO alert_events (drug_id, event_type, signal_summary, signal_details, confidence_score, detected_at)
      VALUES (?, 'price_drop', 'Generic NADAC dropped 18% month-over-month', '{}', 0.95, '2026-11-15')
    `).run(info.lastInsertRowid);

    // Add a related oral tablet drug so internal related-drug links are tested
    const relatedInfo = db.prepare(`
      INSERT INTO drugs (rxcui, brand_name, generic_name, active_ingredient, dosage_form, route, strength, drug_type)
      VALUES ('301542', 'Crestor', 'rosuvastatin calcium', 'rosuvastatin', 'tablet', 'oral', '10 mg', 'small_molecule')
    `).run();
    db.prepare(`
      INSERT INTO generic_status (drug_id, source, application_number, is_approved_generic, patent_expiry_date)
      VALUES (?, 'orange_book', 'NDA021366', 0, '2028-06-15')
    `).run(relatedInfo.lastInsertRowid);

    const app = createApp(db, { enableRateLimiter: false });
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
    });
  });

  after(() => {
    if (server) server.close();
    if (db) db.close();
  });

  it('serves /robots.txt with sitemap pointer and /api/ disallow', async () => {
    const res = await httpGet(port, '/robots.txt');
    assert.strictEqual(res.status, 200);
    assert.match(res.body, /Sitemap: https:\/\/rx\.dangling-dice-studios\.com\/sitemap\.xml/);
    assert.match(res.body, /Disallow: \/api\//);
  });

  it('serves dynamic /sitemap.xml containing medication pages', async () => {
    const res = await httpGet(port, '/sitemap.xml');
    assert.strictEqual(res.status, 200);
    assert.match(res.body, /<urlset/);
    assert.match(res.body, /\/medications\/lipitor<\/loc>/);
  });

  it('serves /medications directory and individual /medications/lipitor page with JSON-LD', async () => {
    const dir = await httpGet(port, '/medications');
    assert.strictEqual(dir.status, 200);
    assert.match(dir.body, /Lipitor/);
    assert.match(dir.body, /Generic Available/);

    const page = await httpGet(port, '/medications/lipitor');
    assert.strictEqual(page.status, 200);
    assert.strictEqual(page.headers['referrer-policy'], 'no-referrer');
    assert.match(page.body, /application\/ld\+json/);
    assert.match(page.body, /atorvastatin calcium/);
    assert.match(page.body, /SingleCare Coupon/);
    assert.match(page.body, /GoodRx Coupon/);
    assert.match(page.body, /BreadcrumbList/);
    assert.match(page.body, /Teva Pharmaceuticals/);
    assert.match(page.body, /2011-11-30/);
    assert.match(page.body, /00093-5056-98/);
    assert.match(page.body, /Generic NADAC dropped 18%/);
    assert.match(page.body, /\/medications\/crestor/);

    // Brand-only page renders patent expiry note and links back to Lipitor
    const crestor = await httpGet(port, '/medications/crestor');
    assert.strictEqual(crestor.status, 200);
    assert.match(crestor.body, /2028-06-15/);
    assert.match(crestor.body, /\/medications\/lipitor/);
  });

  it('returns 404 for unknown medication slugs', async () => {
    const res = await httpGet(port, '/medications/nonexistent-drug-xyz');
    assert.strictEqual(res.status, 404);
  });
});
