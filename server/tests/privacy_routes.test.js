// Keeps medication data out of URLs. Request URLs (path and query string) end up in the hosting
// provider's access logs next to the caller's IP address, so drug codes, search text and ZIP codes must
// only ever travel in POST bodies. If one of these tests fails, move the value into the request body
// instead of widening the allowlist, and check the privacy policy still matches.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { getDb, initSchema } = require('../src/db');
const { createApp } = require('../src/app');

const SRC = path.join(__dirname, '..', 'src');
const sourceFiles = [path.join(SRC, 'app.js'), ...fs.readdirSync(path.join(SRC, 'routes')).map((f) => path.join(SRC, 'routes', f))];

// Query-string fields the server may read. `q` only appears where GET /api/drugs rejects it.
// `src` and `pid` are used strictly on GET / to count aggregate counter-flyer QR scans (zero PHI).
const ALLOWED_QUERY_FIELDS = new Set(['limit', 'offset', 'q', 'src', 'pid']);
// GET routes with a path parameter, and why each is fine.
const ALLOWED_GET_PARAMS = new Map([
  ['/partners/:id/flyer', "a business partner's printable flyer"],
  ['/medications/:slug', 'a public medication page, the same for every visitor'],
]);

test('privacy: no route reads medication data from the query string', () => {
  for (const file of sourceFiles) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/req\.query\.([A-Za-z_]+)|req\.query\[\s*['"]([A-Za-z_]+)['"]\s*\]/g)) {
      const field = m[1] || m[2];
      assert.ok(
        ALLOWED_QUERY_FIELDS.has(field),
        `${path.basename(file)} reads req.query.${field}: send it in a POST body instead`
      );
    }
    assert.doesNotMatch(src, /\{\s*[^}]*\}\s*=\s*req\.query/, `${path.basename(file)} destructures req.query`);
  }
});

test('privacy: GET routes take no path parameters except the allowlisted public ones', () => {
  for (const file of sourceFiles) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/(?:router|app)\.(?:get|all)\(\s*['"]([^'"]*:[^'"]*)['"]/g)) {
      assert.ok(ALLOWED_GET_PARAMS.has(m[1]), `${path.basename(file)}: GET ${m[1]} takes a path parameter`);
    }
  }
});

test('privacy: medication lookups are POST-only', () => {
  const routes = fs.readFileSync(path.join(SRC, 'routes', 'drugs.js'), 'utf8') +
    fs.readFileSync(path.join(SRC, 'routes', 'checkUpdates.js'), 'utf8');
  for (const p of ['/check-updates', '/drugs/search', '/drugs/detail', '/drugs/partners', '/drugs/flag']) {
    assert.match(routes, new RegExp(`router\\.post\\(\\s*['"]${p}['"]`), `${p} should be a POST route`);
    assert.doesNotMatch(routes, new RegExp(`router\\.get\\(\\s*['"]${p}['"]`), `${p} must not be a GET route`);
  }
});

test('privacy: GET /api/drugs?q=… is refused, so search text never lands in a URL', async () => {
  const db = getDb(':memory:');
  initSchema(db);
  const app = createApp(db, { enableRateLimiter: false });
  const res = await new Promise((resolve) => {
    const out = { statusCode: 200, headers: {} };
    app.handle(
      { method: 'GET', url: '/api/drugs?q=lisinopril', headers: {}, body: null },
      {
        setHeader(k, v) { out.headers[k.toLowerCase()] = v; },
        getHeader(k) { return out.headers[k.toLowerCase()]; },
        removeHeader(k) { delete out.headers[k.toLowerCase()]; },
        status(code) { out.statusCode = code; return this; },
        json(body) { resolve({ ...out, body }); },
        send(body) { resolve({ ...out, body }); },
      }
    );
  });
  assert.equal(res.statusCode, 400);
  assert.match(String(res.body?.message || ''), /POST \/api\/drugs\/search/);
});
