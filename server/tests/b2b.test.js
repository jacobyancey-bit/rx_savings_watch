const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { getDb, initSchema } = require('../src/db');
const { createApp } = require('../src/app');
const { buildFlyerTargetUrl } = require('../src/routes/b2b');
const config = require('../src/config');

describe('B2B Pharmacy & Clinic Partner Program', () => {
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

  it('serves the standalone /partners B2B landing page', async () => {
    const res = await fetch(`${baseUrl}/partners`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /For Independent Pharmacies/);
    assert.match(html, /60-Day Free Pilot/);
  });

  it('handles full lifecycle: apply -> pending hidden -> admin approve -> visible in ZIP lookup', async () => {
    // 1. Submit partner application
    const applyRes = await fetch(`${baseUrl}/api/b2b/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        business_name: 'Main Street Independent Pharmacy',
        business_type: 'pharmacy',
        contact_name: 'Dr. Jane Smith',
        contact_email: 'owner@mainstreetrx.com',
        phone: '(555) 234-5678',
        address: '123 Main St, Addison, TX 75001',
        website_url: 'https://mainstreetrx.com',
        transfer_url: 'https://mainstreetrx.com/transfer',
        tagline: 'Transparent cash prices & free local delivery',
        cash_price_note: 'Most 30-day generics $10 cash',
        services: ['free_delivery', 'blister_packs'],
        zip_codes: '75001, 75002',
        plan_tier: 'pilot_60d',
      }),
    });
    assert.equal(applyRes.status, 201);
    const created = await applyRes.json();
    assert.equal(created.success, true);
    assert.deepEqual(created.zip_codes, ['75001', '75002']);
    assert.deepEqual(created.services, ['free_delivery', 'blister_packs']);

    // 2. While pending, must NOT show up in public local lookup
    const beforeApprove = await fetch(`${baseUrl}/api/b2b/local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zip: '75001' }),
    }).then(r => r.json());
    assert.equal(beforeApprove.partners.length, 0);

    // 3. Admin endpoint rejects unauthorized calls
    const unauth = await fetch(`${baseUrl}/api/admin/b2b/partners`);
    assert.equal(unauth.status, 401);

    // 4. Admin approves partner
    const approveRes = await fetch(`${baseUrl}/api/admin/b2b/partners/${created.id}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Key': config.ADMIN_API_KEY,
      },
      body: JSON.stringify({ status: 'active' }),
    });
    assert.equal(approveRes.status, 200);

    // 5. Public ZIP lookup now returns the approved local pharmacy for 75001, not 90210
    const matched = await fetch(`${baseUrl}/api/b2b/local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zip: '75001' }),
    }).then(r => r.json());
    assert.equal(matched.partners.length, 1);
    assert.equal(matched.partners[0].business_name, 'Main Street Independent Pharmacy');
    assert.equal(matched.partners[0].cash_price_note, 'Most 30-day generics $10 cash');
    assert.deepEqual(matched.partners[0].services, ['Free Local Delivery', 'Blister Packs']);
    assert.equal(matched.partners[0].contact_email, undefined); // Private email never exposed publicly

    // 6. Zero-PII click event increments aggregate counters + flyer page renders for active partner
    const evRes = await fetch(`${baseUrl}/api/b2b/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ partner_id: created.id, event_type: 'transfer' }),
    });
    assert.equal(evRes.status, 200);

    const adminList = await fetch(`${baseUrl}/api/admin/b2b/partners`, {
      headers: { 'X-Admin-Key': config.ADMIN_API_KEY },
    }).then(r => r.json());
    const row = adminList.partners.find(p => p.id === created.id);
    assert.equal(row.impressions_count, 1);
    assert.equal(row.transfer_clicks, 1);
    assert.match(row.flyer_url, /\/partners\/\d+\/flyer$/);

    const flyerRes = await fetch(`${baseUrl}/partners/${created.id}/flyer`);
    assert.equal(flyerRes.status, 200);
    const flyerCsp = flyerRes.headers.get('content-security-policy') || '';
    assert.doesNotMatch(flyerCsp, /qrserver\.com/i);
    const flyerHtml = await flyerRes.text();
    assert.match(flyerHtml, /Main Street Independent Pharmacy/);
    assert.match(flyerHtml, /Most 30-day generics \$10 cash/);
    assert.match(flyerHtml, /<svg\b[^>]*>/);
    assert.doesNotMatch(flyerHtml, /api\.qrserver\.com/i);
    assert.equal(
      buildFlyerTargetUrl({ id: created.id, zip_codes: '75001, 75002' }),
      `https://rx.dangling-dice-studios.com/?src=flyer&pid=${created.id}&zip=75001`,
    );
    assert.match(
      flyerHtml,
      new RegExp(`data-qr-url="https://rx\\.dangling-dice-studios\\.com/\\?src=flyer&amp;pid=${created.id}&amp;zip=75001"`),
    );

    const unmatched = await fetch(`${baseUrl}/api/b2b/local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zip: '90210' }),
    }).then(r => r.json());
    assert.equal(unmatched.partners.length, 0);
  });

  it('verifies Stripe webhook HMAC signatures and updates partner payment & subscription lifecycle', async () => {
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret_123';
    try {
      // Create a partner with pre-verified NPI
      const info = db.prepare(`
        INSERT INTO b2b_partners (
          business_name, business_type, contact_name, contact_email,
          zip_codes, plan_tier, npi_number, npi_verified, payment_status, status
        ) VALUES ('Oakwood Apothecary', 'pharmacy', 'Sam Lee', 'sam@oakwoodrx.com', '75006', 'local_149', '1234567890', 1, 'unpaid', 'pending')
      `).run();
      const partnerId = Number(info.lastInsertRowid);

      const signPayload = (bodyStr) => {
        const ts = Math.floor(Date.now() / 1000);
        const sig = crypto
          .createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET)
          .update(`${ts}.${bodyStr}`, 'utf8')
          .digest('hex');
        return `t=${ts},v1=${sig}`;
      };

      // 1. Reject tampered signature
      const badRes = await fetch(`${baseUrl}/api/b2b/stripe-webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': 't=12345,v1=deadbeef' },
        body: JSON.stringify({ type: 'checkout.session.completed' }),
      });
      assert.equal(badRes.status, 400);

      // 2. Accept valid checkout.session.completed -> marks paid + auto-activates NPI-verified partner
      const completedBody = JSON.stringify({
        type: 'checkout.session.completed',
        data: {
          object: {
            client_reference_id: String(partnerId),
            customer: 'cus_test_123',
            subscription: 'sub_test_456',
          },
        },
      });
      const okRes = await fetch(`${baseUrl}/api/b2b/stripe-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Stripe-Signature': signPayload(completedBody),
        },
        body: completedBody,
      });
      assert.equal(okRes.status, 200);

      const activeRow = db.prepare('SELECT payment_status, status, stripe_customer_id, stripe_subscription_id FROM b2b_partners WHERE id = ?').get(partnerId);
      assert.equal(activeRow.payment_status, 'paid');
      assert.equal(activeRow.status, 'active');
      assert.equal(activeRow.stripe_customer_id, 'cus_test_123');
      assert.equal(activeRow.stripe_subscription_id, 'sub_test_456');

      // 3. Accept valid customer.subscription.deleted -> auto-pauses listing
      const cancelBody = JSON.stringify({
        type: 'customer.subscription.deleted',
        data: { object: { id: 'sub_test_456' } },
      });
      const cancelRes = await fetch(`${baseUrl}/api/b2b/stripe-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Stripe-Signature': signPayload(cancelBody),
        },
        body: cancelBody,
      });
      assert.equal(cancelRes.status, 200);

      const pausedRow = db.prepare('SELECT payment_status, status FROM b2b_partners WHERE id = ?').get(partnerId);
      assert.equal(pausedRow.payment_status, 'canceled');
      assert.equal(pausedRow.status, 'paused');
    } finally {
      delete process.env.STRIPE_WEBHOOK_SECRET;
    }
  });

  it('enforces MAX_ACTIVE_PARTNERS_PER_ZIP = 2 before Stripe checkout and returns waitlist when full', async () => {
    const capDb = getDb(':memory:');
    initSchema(capDb);
    let checkoutCalls = 0;
    const capApp = createApp(capDb, {
      enableRateLimiter: false,
      b2bOptions: {
        createCheckoutSession: async ({ partnerId }) => {
          checkoutCalls++;
          return `https://checkout.stripe.com/test_session_${partnerId}`;
        },
      },
    });
    const capServer = await new Promise((resolve) => {
      const s = capApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const capUrl = `http://127.0.0.1:${capServer.address().port}`;
    try {
      // Seed 1 active partner and 1 paused partner in 75010 -> still only 1 active (< 2)
      capDb.prepare(`
        INSERT INTO b2b_partners (business_name, business_type, contact_name, contact_email, zip_codes, plan_tier, status)
        VALUES
          ('Alpha Rx', 'pharmacy', 'Alice', 'alice@alpharx.com', '75010', 'local_149', 'active'),
          ('Paused Rx', 'pharmacy', 'Paul', 'paul@pausedrx.com', '75010', 'local_149', 'paused')
      `).run();

      // 2nd applicant in 75010 proceeds to Stripe checkout
      const openRes = await fetch(`${capUrl}/api/b2b/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_name: 'Beta Rx',
          contact_name: 'Bob',
          contact_email: 'bob@betarx.com',
          zip_codes: '75010',
          plan_tier: 'local_149',
        }),
      });
      assert.equal(openRes.status, 201);
      const openBody = await openRes.json();
      assert.equal(openBody.waitlisted, false);
      assert.match(openBody.checkout_url, /^https:\/\/checkout\.stripe\.com\/test_session_/);
      assert.equal(checkoutCalls, 1);

      // Activate Beta Rx so 75010 now has 2 active partners (at cap)
      capDb.prepare("UPDATE b2b_partners SET status = 'active' WHERE id = ?").run(openBody.id);

      // 3rd applicant requesting 75010 (alongside open 75011) is waitlisted BEFORE checkout
      const fullRes = await fetch(`${capUrl}/api/b2b/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_name: 'Gamma Rx',
          contact_name: 'Grace',
          contact_email: 'grace@gammarx.com',
          zip_codes: '75010, 75011',
          plan_tier: 'local_149',
        }),
      });
      assert.equal(fullRes.status, 202);
      const fullBody = await fullRes.json();
      assert.equal(fullBody.success, true);
      assert.equal(fullBody.waitlisted, true);
      assert.equal(fullBody.status, 'waitlisted');
      assert.deepEqual(fullBody.full_zips, ['75010']);
      assert.deepEqual(fullBody.available_zips, ['75011']);
      assert.equal(fullBody.checkout_url, null);
      assert.match(fullBody.message, /waitlist/i);
      assert.equal(checkoutCalls, 1, 'Stripe checkout must NOT be created when a requested ZIP is full');
    } finally {
      await new Promise((resolve) => capServer.close(resolve));
      capDb.close();
    }
  });

  it('persists counterSeen dedupe and npiZipCache in SQLite across router restarts and honors 24h TTL', async () => {
    const persistDb = getDb(':memory:');
    initSchema(persistDb);
    const info = persistDb.prepare(`
      INSERT INTO b2b_partners (business_name, business_type, contact_name, contact_email, zip_codes, plan_tier, status)
      VALUES ('Persist Rx', 'pharmacy', 'Pat', 'pat@persistrx.com', '75020', 'local_149', 'active')
    `).run();
    const partnerId = Number(info.lastInsertRowid);

    let fakeNow = Date.UTC(2026, 11, 3, 12, 0, 0);
    let npiFetchCalls = 0;
    const fakeNpiFetch = async (zip, taxonomy) => {
      npiFetchCalls++;
      if (taxonomy !== 'Community/Retail Pharmacy') return [];
      return [
        {
          number: '1112223334',
          basic: { status: 'A', organization_name: 'COMMUNITY CARE PHARMACY INC' },
          addresses: [
            {
              address_purpose: 'LOCATION',
              address_1: '500 OAK ST',
              city: 'ALLEN',
              state: 'TX',
              postal_code: `${zip}1234`,
              telephone_number: '2145550199',
            },
          ],
        },
      ];
    };

    const startInstance = async () => {
      const app = createApp(persistDb, {
        enableRateLimiter: false,
        b2bOptions: {
          now: () => fakeNow,
          fetchNpiByTaxonomy: fakeNpiFetch,
        },
      });
      const srv = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      return { srv, url: `http://127.0.0.1:${srv.address().port}` };
    };

    // Instance 1: populates SQLite dedupe + SQLite NPI cache
    const inst1 = await startInstance();
    try {
      const local1 = await fetch(`${inst1.url}/api/b2b/local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zip: '75020' }),
      }).then((r) => r.json());
      assert.equal(local1.partners.length, 1);
      assert.equal(local1.local_pharmacies.length, 1);
      assert.equal(local1.local_pharmacies[0].name, 'Community Care Pharmacy');
      assert.equal(npiFetchCalls, 1);

      const ev1 = await fetch(`${inst1.url}/api/b2b/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partner_id: partnerId, event_type: 'call' }),
      }).then((r) => r.json());
      assert.equal(ev1.recorded, true);
    } finally {
      await new Promise((resolve) => inst1.srv.close(resolve));
    }

    // Verify dedupe rows exist in SQLite and contain ZERO raw IP addresses
    const dedupeRows = persistDb.prepare('SELECT dedupe_key, expires_at FROM b2b_counter_dedupe').all();
    assert.ok(dedupeRows.length >= 2);
    for (const r of dedupeRows) {
      assert.match(r.dedupe_key, /^[0-9a-f]{64}$/);
      assert.ok(!r.dedupe_key.includes('127.0.0.1'));
    }

    // Instance 2 (fresh router on same SQLite DB = simulates server restart)
    const inst2 = await startInstance();
    try {
      // Within 24h: NPI cache hits SQLite (no fetch) and impression + click are deduped
      const local2 = await fetch(`${inst2.url}/api/b2b/local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zip: '75020' }),
      }).then((r) => r.json());
      assert.equal(local2.local_pharmacies.length, 1);
      assert.equal(npiFetchCalls, 1, 'npi_zip_cache must survive router restart without refetching');

      const ev2 = await fetch(`${inst2.url}/api/b2b/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partner_id: partnerId, event_type: 'call' }),
      }).then((r) => r.json());
      assert.equal(ev2.recorded, false);
      assert.equal(ev2.deduplicated, true);

      let monthly = persistDb
        .prepare('SELECT impressions, call_clicks FROM b2b_monthly_metrics WHERE partner_id = ? AND year_month = ?')
        .get(partnerId, '2026-12');
      assert.equal(monthly.impressions, 1);
      assert.equal(monthly.call_clicks, 1);

      // Advance past 24h TTL: both dedupe and NPI cache expire and refresh
      fakeNow += 24 * 60 * 60 * 1000 + 1000;
      await fetch(`${inst2.url}/api/b2b/local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zip: '75020' }),
      });
      assert.equal(npiFetchCalls, 2, 'expired npi_zip_cache entry must re-fetch after 24h');

      const ev3 = await fetch(`${inst2.url}/api/b2b/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partner_id: partnerId, event_type: 'call' }),
      }).then((r) => r.json());
      assert.equal(ev3.recorded, true);

      monthly = persistDb
        .prepare('SELECT impressions, call_clicks FROM b2b_monthly_metrics WHERE partner_id = ? AND year_month = ?')
        .get(partnerId, '2026-12');
      assert.equal(monthly.impressions, 2);
      assert.equal(monthly.call_clicks, 2);
    } finally {
      await new Promise((resolve) => inst2.srv.close(resolve));
      persistDb.close();
    }
  });

  it('rotates b2b_dedupe_salt every 24h and deletes old dedupe rows hashed with the previous salt', async () => {
    const saltDb = getDb(':memory:');
    initSchema(saltDb);
    const info = saltDb.prepare(`
      INSERT INTO b2b_partners (business_name, business_type, contact_name, contact_email, zip_codes, plan_tier, status)
      VALUES ('Salt Rotate Rx', 'pharmacy', 'Sora', 'sora@saltrx.com', '75025', 'local_149', 'active')
    `).run();
    const partnerId = Number(info.lastInsertRowid);

    let fakeNow = Date.UTC(2026, 11, 3, 0, 0, 0);
    const app = createApp(saltDb, {
      enableRateLimiter: false,
      b2bOptions: { now: () => fakeNow },
    });
    const srv = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      const initialSalt = saltDb.prepare("SELECT value FROM app_metadata WHERE key = 'b2b_dedupe_salt'").get()?.value;
      const initialCreated = saltDb
        .prepare("SELECT value FROM app_metadata WHERE key = 'b2b_dedupe_salt_created_at'")
        .get()?.value;
      assert.match(initialSalt, /^[0-9a-f]{64}$/);
      assert.equal(initialCreated, String(fakeNow));

      // Record impression + call + transfer clicks under initial salt
      await fetch(`${url}/api/b2b/local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zip: '75025' }),
      });
      await fetch(`${url}/api/b2b/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partner_id: partnerId, event_type: 'call' }),
      });
      await fetch(`${url}/api/b2b/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partner_id: partnerId, event_type: 'transfer' }),
      });

      const oldKeys = saltDb
        .prepare('SELECT dedupe_key FROM b2b_counter_dedupe')
        .all()
        .map((r) => r.dedupe_key);
      assert.equal(oldKeys.length, 3);

      // At +23h: salt must NOT rotate yet and dedupe still blocks duplicates
      fakeNow += 23 * 60 * 60 * 1000;
      const dupRes = await fetch(`${url}/api/b2b/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partner_id: partnerId, event_type: 'call' }),
      }).then((r) => r.json());
      assert.equal(dupRes.deduplicated, true);
      assert.equal(
        saltDb.prepare("SELECT value FROM app_metadata WHERE key = 'b2b_dedupe_salt'").get()?.value,
        initialSalt,
      );

      // Cross 24h boundary: salt rotates and ALL old dedupe rows hashed with initialSalt are deleted
      fakeNow += 60 * 60 * 1000 + 1;
      const postRotateRes = await fetch(`${url}/api/b2b/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partner_id: partnerId, event_type: 'website' }),
      }).then((r) => r.json());
      assert.equal(postRotateRes.recorded, true);

      const rotatedSalt = saltDb.prepare("SELECT value FROM app_metadata WHERE key = 'b2b_dedupe_salt'").get()?.value;
      const rotatedCreated = saltDb
        .prepare("SELECT value FROM app_metadata WHERE key = 'b2b_dedupe_salt_created_at'")
        .get()?.value;
      assert.match(rotatedSalt, /^[0-9a-f]{64}$/);
      assert.notEqual(rotatedSalt, initialSalt, 'b2b_dedupe_salt must rotate after 24h');
      assert.equal(rotatedCreated, String(fakeNow));

      const remainingKeys = saltDb
        .prepare('SELECT dedupe_key FROM b2b_counter_dedupe')
        .all()
        .map((r) => r.dedupe_key);
      assert.equal(remainingKeys.length, 1, 'all dedupe rows from the previous salt must be deleted on rotation');
      for (const oldKey of oldKeys) {
        assert.ok(!remainingKeys.includes(oldKey), 'old hash must no longer exist after salt rotation');
      }
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      saltDb.close();
    }
  });

  it('tracks monthly aggregate metrics including flyer QR scans (?src=flyer&pid=<id>) and migrates legacy DBs', async () => {
    // 1. Backwards-compatible migration from a pre-Task-7 DB containing only the old b2b_partners table
    const legacyDb = getDb(':memory:');
    legacyDb.exec(`
      CREATE TABLE b2b_partners (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        business_name TEXT NOT NULL,
        business_type TEXT NOT NULL DEFAULT 'pharmacy',
        contact_name TEXT NOT NULL,
        contact_email TEXT NOT NULL,
        phone TEXT,
        address TEXT,
        website_url TEXT,
        transfer_url TEXT,
        tagline TEXT,
        zip_codes TEXT NOT NULL DEFAULT '',
        plan_tier TEXT NOT NULL DEFAULT 'pilot_60d',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
      INSERT INTO b2b_partners (business_name, contact_name, contact_email, zip_codes, status)
      VALUES ('Legacy Pharmacy', 'Lee', 'lee@legacyrx.com', '75030', 'active');
    `);
    initSchema(legacyDb);

    const tables = legacyDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name);
    for (const required of ['b2b_monthly_metrics', 'b2b_counter_dedupe', 'npi_zip_cache', 'stripe_webhook_events']) {
      assert.ok(tables.includes(required), `migration must create ${required}`);
    }
    const monthlyCols = legacyDb.prepare('PRAGMA table_info(b2b_monthly_metrics)').all().map((c) => c.name);
    assert.deepEqual(monthlyCols, [
      'partner_id',
      'year_month',
      'impressions',
      'call_clicks',
      'transfer_clicks',
      'website_clicks',
      'flyer_scans',
    ]);

    const legacyPartner = legacyDb.prepare("SELECT id FROM b2b_partners WHERE business_name = 'Legacy Pharmacy'").get();
    const pendingInfo = legacyDb.prepare(`
      INSERT INTO b2b_partners (business_name, contact_name, contact_email, zip_codes, status)
      VALUES ('Pending Pharmacy', 'Pat', 'pat@pendingrx.com', '75030', 'pending')
    `).run();
    const pendingId = Number(pendingInfo.lastInsertRowid);

    const fixedNow = Date.UTC(2026, 11, 15, 10, 0, 0);
    const app = createApp(legacyDb, {
      enableRateLimiter: false,
      b2bOptions: { now: () => fixedNow },
    });
    const srv = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      // Impression + call + transfer + website clicks
      await fetch(`${url}/api/b2b/local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zip: '75030' }),
      });
      for (const eventType of ['call', 'transfer', 'website']) {
        const res = await fetch(`${url}/api/b2b/event`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ partner_id: legacyPartner.id, event_type: eventType }),
        });
        assert.equal(res.status, 200);
      }

      // Flyer QR scan from mobile browser counts once (2nd scan within 24h deduped)
      const mobileHeaders = { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' };
      // The scan is counted before the web app is served: 200 with a local Flutter build in
      // server/public, 404 in CI where the build is absent. Never a server error.
      const scan1 = await fetch(`${url}/?src=flyer&pid=${legacyPartner.id}&zip=75030`, { headers: mobileHeaders });
      assert.ok([200, 404].includes(scan1.status), `unexpected status ${scan1.status}`);
      const scan2 = await fetch(`${url}/?src=flyer&pid=${legacyPartner.id}&zip=75030`, { headers: mobileHeaders });
      assert.ok([200, 404].includes(scan2.status), `unexpected status ${scan2.status}`);

      // Bot scan and pending/unknown partner scans must NOT be counted
      await fetch(`${url}/?src=flyer&pid=${legacyPartner.id}&zip=75030`, {
        headers: { 'User-Agent': 'curl/8.5.0' },
      });
      await fetch(`${url}/?src=flyer&pid=${pendingId}&zip=75030`, { headers: mobileHeaders });
      await fetch(`${url}/?src=flyer&pid=999999&zip=75030`, { headers: mobileHeaders });

      const metricsRow = legacyDb
        .prepare('SELECT * FROM b2b_monthly_metrics WHERE partner_id = ? AND year_month = ?')
        .get(legacyPartner.id, '2026-12');
      assert.deepEqual(
        {
          impressions: metricsRow.impressions,
          call_clicks: metricsRow.call_clicks,
          transfer_clicks: metricsRow.transfer_clicks,
          website_clicks: metricsRow.website_clicks,
          flyer_scans: metricsRow.flyer_scans,
        },
        {
          impressions: 1,
          call_clicks: 1,
          transfer_clicks: 1,
          website_clicks: 1,
          flyer_scans: 1,
        },
      );
      assert.equal(
        legacyDb.prepare('SELECT * FROM b2b_monthly_metrics WHERE partner_id = ?').get(pendingId),
        undefined,
      );

      // Admin endpoint exposes monthly_metrics alongside lifetime totals
      const adminRes = await fetch(`${url}/api/admin/b2b/partners`, {
        headers: { 'X-Admin-Key': config.ADMIN_API_KEY },
      }).then((r) => r.json());
      const adminPartner = adminRes.partners.find((p) => p.id === legacyPartner.id);
      assert.equal(adminPartner.monthly_metrics.length, 1);
      assert.equal(adminPartner.monthly_metrics[0].year_month, '2026-12');
      assert.equal(adminPartner.monthly_metrics[0].flyer_scans, 1);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      legacyDb.close();
    }
  });

  it('Stripe webhook records event ID only after handler succeeds, returns 500 on failure, and allows retry', async () => {
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_idempotency_retry_test';
    const whDb = getDb(':memory:');
    initSchema(whDb);
    const whApp = createApp(whDb, { enableRateLimiter: false });
    const whServer = await new Promise((resolve) => {
      const s = whApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const whUrl = `http://127.0.0.1:${whServer.address().port}`;
    try {
      const info = whDb.prepare(`
        INSERT INTO b2b_partners (
          business_name, business_type, contact_name, contact_email,
          zip_codes, plan_tier, npi_number, npi_verified, payment_status, status
        ) VALUES ('Webhook Retry Rx', 'pharmacy', 'Sam', 'sam@retryrx.com', '75040', 'local_149', '1234567890', 1, 'unpaid', 'pending')
      `).run();
      const partnerId = Number(info.lastInsertRowid);

      const signPayload = (bodyStr) => {
        const ts = Math.floor(Date.now() / 1000);
        const sig = crypto
          .createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET)
          .update(`${ts}.${bodyStr}`, 'utf8')
          .digest('hex');
        return `t=${ts},v1=${sig}`;
      };

      const eventBody = JSON.stringify({
        id: 'evt_b2b_retry_001',
        type: 'checkout.session.completed',
        data: {
          object: {
            client_reference_id: String(partnerId),
            customer: 'cus_retry_1',
            subscription: 'sub_retry_1',
          },
        },
      });

      // 1. Simulate transient DB failure during webhook handler execution
      whDb.exec(`
        CREATE TRIGGER fail_b2b_update
        BEFORE UPDATE ON b2b_partners
        BEGIN
          SELECT RAISE(ABORT, 'simulated transient db failure');
        END;
      `);

      const failRes = await fetch(`${whUrl}/api/b2b/stripe-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Stripe-Signature': signPayload(eventBody),
        },
        body: eventBody,
      });
      assert.equal(failRes.status, 500, 'failed webhook handler must return 500 so Stripe retries');
      assert.equal(
        whDb.prepare('SELECT event_id FROM stripe_webhook_events WHERE event_id = ?').get('evt_b2b_retry_001'),
        undefined,
        'event ID must NOT be recorded when handler throws',
      );
      assert.equal(
        whDb.prepare('SELECT payment_status, status FROM b2b_partners WHERE id = ?').get(partnerId).status,
        'pending',
      );

      // 2. Transient failure clears -> Stripe retries the exact same event ID and succeeds
      whDb.exec('DROP TRIGGER fail_b2b_update;');

      const retryRes = await fetch(`${whUrl}/api/b2b/stripe-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Stripe-Signature': signPayload(eventBody),
        },
        body: eventBody,
      });
      assert.equal(retryRes.status, 200);
      const retryBody = await retryRes.json();
      assert.equal(retryBody.received, true);
      assert.equal(retryBody.duplicate, undefined);

      const paidRow = whDb
        .prepare('SELECT payment_status, status, stripe_customer_id, stripe_subscription_id FROM b2b_partners WHERE id = ?')
        .get(partnerId);
      assert.equal(paidRow.payment_status, 'paid');
      assert.equal(paidRow.status, 'active');
      assert.equal(paidRow.stripe_customer_id, 'cus_retry_1');
      assert.equal(paidRow.stripe_subscription_id, 'sub_retry_1');
      assert.ok(
        whDb.prepare('SELECT event_id FROM stripe_webhook_events WHERE event_id = ?').get('evt_b2b_retry_001'),
        'event ID must be recorded after handler succeeds',
      );

      // 3. Duplicate delivery of same event ID is skipped without re-applying side effects
      whDb.prepare("UPDATE b2b_partners SET status = 'paused' WHERE id = ?").run(partnerId);
      const dupRes = await fetch(`${whUrl}/api/b2b/stripe-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Stripe-Signature': signPayload(eventBody),
        },
        body: eventBody,
      });
      assert.equal(dupRes.status, 200);
      const dupBody = await dupRes.json();
      assert.equal(dupBody.received, true);
      assert.equal(dupBody.duplicate, true);
      assert.equal(
        whDb.prepare('SELECT status FROM b2b_partners WHERE id = ?').get(partnerId).status,
        'paused',
        'duplicate webhook delivery must not re-run handler',
      );
    } finally {
      delete process.env.STRIPE_WEBHOOK_SECRET;
      await new Promise((resolve) => whServer.close(resolve));
      whDb.close();
    }
  });
});
