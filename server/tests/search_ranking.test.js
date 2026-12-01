const test = require('node:test');
const assert = require('node:assert/strict');
const { getDb, initSchema } = require('../src/db');
const { createApp } = require('../src/app');

async function search(db, q) {
  const app = createApp(db, { enableRateLimiter: false });
  const server = app.listen(0);
  try {
    await new Promise(r => server.once('listening', r));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/drugs/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ q, limit: 10, live: false }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).drugs;
  } finally {
    server.close();
  }
}

test('search: a name that starts with the query outranks one that merely contains it', async () => {
  const db = getDb(':memory:');
  initSchema(db);
  const insert = db.prepare('INSERT INTO drugs (rxcui, brand_name, generic_name, drug_type) VALUES (?, ?, ?, ?)');
  insert.run('1297660', 'Nexium', 'esomeprazole magnesium', 'small_molecule');
  insert.run('207212', 'Prilosec', 'omeprazole magnesium', 'small_molecule');
  insert.run('1', 'Aaa Combo', 'sodium bicarbonate and omeprazole', 'small_molecule');

  const drugs = await search(db, 'omeprazole');
  assert.deepEqual(drugs.map(d => d.brand_name), ['Prilosec', 'Aaa Combo', 'Nexium']);
});

test('search: LIKE wildcards in the query are treated as plain text', async () => {
  const db = getDb(':memory:');
  initSchema(db);
  db.prepare('INSERT INTO drugs (rxcui, brand_name, generic_name, drug_type) VALUES (?, ?, ?, ?)')
    .run('2', 'Prilosec', 'omeprazole magnesium', 'small_molecule');
  assert.equal((await search(db, '%')).length, 0);
  assert.equal((await search(db, 'pri_osec')).length, 0);
});
