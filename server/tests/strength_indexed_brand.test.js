const test = require('node:test');
const assert = require('node:assert/strict');
const { strengthIndexedBrandBase, resolveRxNormBrandForBase } = require('../src/ingestion/live_feeds');

// Real OpenFDA NDC records (2026-12-01): one NDA, a brand name per strength
const CATAPRES_NDC = [
  { brand_name: 'Catapres-TTS-3', application_number: 'NDA018891' },
  { brand_name: 'Catapres-TTS-1', application_number: 'NDA018891' },
  { brand_name: 'Catapres-TTS-2', application_number: 'NDA018891' },
];

test('strengthIndexedBrandBase: one name for all strengths of a strength-numbered brand', () => {
  for (const primary of CATAPRES_NDC) {
    assert.equal(strengthIndexedBrandBase(primary, CATAPRES_NDC), 'Catapres-TTS');
  }
  // Only one strength visible (strength-specific search) -> not enough evidence
  assert.equal(strengthIndexedBrandBase(CATAPRES_NDC[1], [CATAPRES_NDC[1]]), null);
  // Same numbered names under DIFFERENT applications are different products
  assert.equal(strengthIndexedBrandBase(
    { brand_name: 'Foo 1', application_number: 'NDA1' },
    [{ brand_name: 'Foo 1', application_number: 'NDA1' }, { brand_name: 'Foo 2', application_number: 'NDA2' }]
  ), null);
  // Release suffixes and mixes are untouched
  for (const name of ['Toprol-XL', 'Cardizem CD', 'Novolog Mix 70/30', 'Humulin R U-500']) {
    assert.equal(strengthIndexedBrandBase({ brand_name: name, application_number: 'NDA9' },
      [{ brand_name: name, application_number: 'NDA9' }, { brand_name: `${name} Pen`, application_number: 'NDA9' }]), null, name);
  }
});

test('resolveRxNormBrandForBase: uses RxNorm\'s bracketed brand ("Catapres") when it leads the base and has the ingredient', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    const name = decodeURIComponent(String(url).match(/name=([^&]+)/)?.[1] || '');
    calls.push(name);
    const groups = name.toLowerCase() === 'catapres' ? [{ tty: 'SBD', conceptProperties: [
      { rxcui: '998673', name: '168 HR clonidine 0.00417 MG/HR Transdermal System [Catapres]' },
      { rxcui: '998677', name: '168 HR clonidine 0.00833 MG/HR Transdermal System [Catapres]' },
    ] }] : [];
    return { ok: true, status: 200, json: async () => ({ drugGroup: { conceptGroup: groups } }) };
  };
  try {
    assert.equal(await resolveRxNormBrandForBase('Catapres-TTS', ['CLONIDINE']), 'Catapres');
    assert.deepEqual(calls, ['Catapres TTS', 'Catapres']);
    // Ingredient mismatch -> no RxNorm brand (caller keeps the base name)
    assert.equal(await resolveRxNormBrandForBase('Catapres-TTS', ['GUANFACINE']), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
