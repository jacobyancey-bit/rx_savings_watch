const test = require('node:test');
const assert = require('node:assert/strict');
const {
  matchesNadacIngredientProfile,
  matchesExpectedIngredients,
  buildNadacQueryTokens,
} = require('../src/ingestion/live_feeds');

// Realistic CMS NADAC ndc_description strings for stereoisomer / active-metabolite pairs
// where one drug name is a substring of another distinct drug name.
const DISTINCT_DRUG_PAIRS = [
  {
    aName: 'esomeprazole magnesium',
    aNadac: 'ESOMEPRAZOLE MAG DR 40 MG CAP',
    bName: 'omeprazole magnesium',
    bNadac: 'OMEPRAZOLE MAG DR 20.6 MG TAB',
  },
  {
    aName: 'escitalopram oxalate',
    aNadac: 'ESCITALOPRAM 10 MG TABLET',
    bName: 'citalopram hydrobromide',
    bNadac: 'CITALOPRAM HBR 20 MG TABLET',
  },
  {
    aName: 'levocetirizine dihydrochloride',
    aNadac: 'LEVOCETIRIZINE 5 MG TABLET',
    bName: 'cetirizine hydrochloride',
    bNadac: 'CETIRIZINE HCL 10 MG TABLET',
  },
  {
    aName: 'dexmethylphenidate hydrochloride',
    aNadac: 'DEXMETHYLPHENIDATE HCL 10 MG TAB',
    bName: 'methylphenidate hydrochloride',
    bNadac: 'METHYLPHENIDATE HCL 10 MG TAB',
  },
  {
    aName: 'levalbuterol hydrochloride',
    aNadac: 'LEVALBUTEROL HFA 45 MCG INHALER',
    bName: 'albuterol sulfate',
    bNadac: 'ALBUTEROL SULFATE HFA 90 MCG INH',
  },
  {
    aName: 'armodafinil',
    aNadac: 'ARMODAFINIL 150 MG TABLET',
    bName: 'modafinil',
    bNadac: 'MODAFINIL 200 MG TABLET',
  },
  {
    aName: 'dexlansoprazole',
    aNadac: 'DEXLANSOPRAZOLE DR 60 MG CAPSULE',
    bName: 'lansoprazole',
    bNadac: 'LANSOPRAZOLE DR 30 MG CAPSULE',
  },
  {
    aName: 'desvenlafaxine succinate',
    aNadac: 'DESVENLAFAXINE SUCC ER 50 MG TAB',
    bName: 'venlafaxine hydrochloride',
    bNadac: 'VENLAFAXINE HCL ER 75 MG CAP',
  },
  {
    aName: 'levamlodipine maleate',
    aNadac: 'LEVAMLODIPINE 2.5 MG TABLET',
    bName: 'amlodipine besylate',
    bNadac: 'AMLODIPINE BESYLATE 5 MG TAB',
  },
];

test('NADAC identity: distinct stereoisomer / metabolite pairs never cross-match', () => {
  for (const pair of DISTINCT_DRUG_PAIRS) {
    assert.equal(
      matchesNadacIngredientProfile(pair.aNadac, pair.bName, false),
      false,
      `Expected ${pair.aNadac} NOT to match ${pair.bName}`
    );
    assert.equal(
      matchesNadacIngredientProfile(pair.bNadac, pair.aName, false),
      false,
      `Expected ${pair.bNadac} NOT to match ${pair.aName}`
    );
  }
});

test('openFDA ingredient matcher: distinct stereoisomer / metabolite pairs never cross-match', () => {
  for (const pair of DISTINCT_DRUG_PAIRS) {
    assert.equal(
      matchesExpectedIngredients([{ name: pair.aName.toUpperCase() }], pair.bName),
      false,
      `Expected openFDA ${pair.aName} NOT to match ${pair.bName}`
    );
    assert.equal(
      matchesExpectedIngredients([{ name: pair.bName.toUpperCase() }], pair.aName),
      false,
      `Expected openFDA ${pair.bName} NOT to match ${pair.aName}`
    );
  }
});

test('NADAC identity: valid salt forms of the same active drug still match', () => {
  assert.equal(
    matchesNadacIngredientProfile('ATORVASTATIN CALCIUM 10 MG TAB', 'atorvastatin', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('METFORMIN HCL 500 MG TABLET', 'metformin hydrochloride', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('OMEPRAZOLE MAG DR 20.6 MG TAB', 'omeprazole magnesium', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('ESOMEPRAZOLE MAG DR 40 MG CAP', 'esomeprazole magnesium', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('LOSARTAN POTASSIUM 50 MG TAB', 'losartan potassium', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('SERTRALINE HCL 50 MG TABLET', 'sertraline hydrochloride', false),
    true
  );
});

test('NADAC identity: Adderall mixed amphetamine salts still match', () => {
  assert.equal(
    matchesNadacIngredientProfile(
      'DEXTROAMPHETAMINE-AMPHETAMINE 20 MG TAB',
      ['amphetamine', 'dextroamphetamine'],
      false
    ),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile(
      'AMPHETAMINE-DEXTROAMPHETAMINE ER 20 MG CAP',
      ['amphetamine', 'dextroamphetamine'],
      false
    ),
    true
  );
});

test('NADAC identity: single vs multi-ingredient combos stay strictly separated', () => {
  assert.equal(
    matchesNadacIngredientProfile('DUTASTERIDE-TAMSULOSIN 0.5-0.4 MG CAP', 'tamsulosin', false),
    false
  );
  assert.equal(
    matchesNadacIngredientProfile('DUTASTERIDE-TAMSULOSIN 0.5-0.4 MG CAP', ['dutasteride', 'tamsulosin'], false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('LISINOPRIL-HCTZ 20-12.5 MG TAB', ['lisinopril', 'hydrochlorothiazide'], false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('TAMSULOSIN HCL 0.4 MG CAP', ['dutasteride', 'tamsulosin'], false),
    false
  );
});

test('NADAC identity: dosage-form words in generic_name (Catapres transdermal, Macrobid monohydrate/macrocrystalline)', () => {
  assert.equal(
    matchesNadacIngredientProfile('CLONIDINE 0.1 MG/DAY PATCH', 'clonidine transdermal system', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('CLONIDINE HCL 0.1 MG TABLET', 'clonidine transdermal system', false),
    true
  );
  // Must STILL reject apraclonidine eye drops
  assert.equal(
    matchesNadacIngredientProfile('APRACLONIDINE HCL 0.5% DROPS', 'clonidine transdermal system', false),
    false
  );
  assert.equal(
    matchesNadacIngredientProfile('NITROFURANTOIN MCR 100 MG CAP', 'nitrofurantoin monohydrate/macrocrystalline', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('NITROFURANTOIN 25 MG/5 ML SUSP', 'nitrofurantoin monohydrate/macrocrystalline', false),
    true
  );
});

test('NADAC identity: OTC store-brand and pediatric prefixes still match while distinct drugs stay rejected', () => {
  assert.equal(
    matchesNadacIngredientProfile('GNP LANSOPRAZOLE DR 15 MG CAP', 'lansoprazole', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('GS LANSOPRAZOLE DR 15 MG CAP', 'lansoprazole', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('DEXLANSOPRAZOLE DR 60 MG CAP', 'lansoprazole', false),
    false
  );
  assert.equal(
    matchesNadacIngredientProfile('CHILDREN IBUPROFEN 100 MG/5 ML', 'ibuprofen', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('GNP NAPROXEN SOD 220 MG CAPLET', 'naproxen', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('GS NAPROXEN SOD 220 MG TABLET', 'naproxen', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('FT NAPROXEN SODIUM 220 MG CAP', 'naproxen', false),
    true
  );
});

test('NADAC combo abbreviations: Caduet, Hyzaar, Augmentin, Bactrim match and generate clinical-order query tokens', () => {
  // Real CMS NADAC combo strings must match their 2-ingredient drugs
  assert.equal(
    matchesNadacIngredientProfile('AMLODIPINE-ATORVAST 10-40 MG', 'amlodipine and atorvastatin', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('LOSARTAN-HYDROCHLOROTHIAZIDE 100-25 MG TAB', 'losartan potassium and hydrochlorothiazide', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('AMOX-CLAV 400-57 MG/5 ML SUSP', 'amoxicillin and clavulanate potassium', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('SULFAMETHOXAZOLE-TMP DS TABLET', 'sulfamethoxazole and trimethoprim', false),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('SULFAMETHOXAZOLE-TMP SS TABLET', 'sulfamethoxazole and trimethoprim', false),
    true
  );

  // Single-ingredient drugs must STILL reject these combo rows
  assert.equal(matchesNadacIngredientProfile('AMLODIPINE-ATORVAST 10-40 MG', 'amlodipine', false), false);
  assert.equal(matchesNadacIngredientProfile('AMOX-CLAV 400-57 MG/5 ML SUSP', 'amoxicillin', false), false);
  assert.equal(matchesNadacIngredientProfile('SULFAMETHOXAZOLE-TMP DS TABLET', 'sulfamethoxazole', false), false);

  // Query tokens must preserve clinical order and include CMS abbreviations/prefixes
  const hyzaarTokens = buildNadacQueryTokens('losartan potassium and hydrochlorothiazide', 'losartan potassium and hydrochlorothiazide', false);
  assert.ok(hyzaarTokens.some(t => t.startsWith('%LOSART') && (t.includes('HYDRO') || t.includes('HCTZ'))), `Hyzaar tokens: ${hyzaarTokens}`);

  const caduetTokens = buildNadacQueryTokens('amlodipine and atorvastatin', 'amlodipine and atorvastatin', false);
  assert.ok(caduetTokens.some(t => t.includes('AMLOD') && t.includes('ATORV')), `Caduet tokens: ${caduetTokens}`);

  const augmentinTokens = buildNadacQueryTokens('amoxicillin and clavulanate potassium', 'amoxicillin and clavulanate potassium', false);
  assert.ok(augmentinTokens.some(t => t.includes('AMOX') && t.includes('CLAV')), `Augmentin tokens: ${augmentinTokens}`);

  const bactrimTokens = buildNadacQueryTokens('sulfamethoxazole and trimethoprim', 'sulfamethoxazole and trimethoprim', false);
  assert.ok(bactrimTokens.some(t => t.includes('SULFA') && t.includes('TMP')), `Bactrim tokens: ${bactrimTokens}`);
});
