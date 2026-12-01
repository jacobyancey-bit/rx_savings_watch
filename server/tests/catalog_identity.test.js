const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ndcRecordMatchesExpected,
  resolveCanonicalGenericName,
} = require('../src/ingestion/live_feeds');

test('Humira: OpenFDA BLA kit with missing active_ingredients still matches expected ["adalimumab"] via generic_name', () => {
  const humiraNdc = {
    brand_name: 'Humira',
    generic_name: 'Adalimumab',
    marketing_category: 'BLA',
    product_type: 'HUMAN PRESCRIPTION DRUG',
    active_ingredients: undefined,
  };
  assert.equal(ndcRecordMatchesExpected(humiraNdc, ['adalimumab'], 'humira'), true);

  // Even if a fallback BLA row has a 4-letter biosimilar suffix (adalimumab-bwwd = Hadlima),
  // resolving canonical generic_name for reference brand "Humira" strips the suffix to "adalimumab".
  const hadlimaFallback = {
    brand_name: 'Hadlima',
    generic_name: 'adalimumab-bwwd',
    marketing_category: 'BLA',
  };
  assert.equal(
    resolveCanonicalGenericName(hadlimaFallback, {
      drugType: 'biologic',
      expectedIngredients: ['adalimumab'],
      cleanQuery: 'Humira',
      legacyBrandAlias: 'Humira',
    }),
    'adalimumab'
  );

  // Searching a specific biosimilar brand ("Hadlima") preserves its own suffix
  assert.equal(
    resolveCanonicalGenericName(hadlimaFallback, {
      drugType: 'biologic',
      expectedIngredients: ['adalimumab'],
      cleanQuery: 'Hadlima',
      legacyBrandAlias: null,
    }),
    'adalimumab-bwwd'
  );
});

test('Depakote: exact Rx NDA brand (Divalproex Sodium) is accepted even when RxNorm IN collapses to ["valproate"]', () => {
  const depakoteNda = {
    brand_name: 'Depakote',
    generic_name: 'Divalproex Sodium',
    marketing_category: 'NDA',
    product_type: 'HUMAN PRESCRIPTION DRUG',
    active_ingredients: [{ name: 'DIVALPROEX SODIUM', strength: '500 mg/1' }],
  };
  assert.equal(ndcRecordMatchesExpected(depakoteNda, ['valproate'], 'depakote'), true);

  // Non-exact combo brand ("Micardis HCT" when searching "micardis") is still rejected
  const micardisHct = {
    brand_name: 'Micardis HCT',
    generic_name: 'Telmisartan and Hydrochlorothiazide',
    marketing_category: 'NDA',
    product_type: 'HUMAN PRESCRIPTION DRUG',
    active_ingredients: [
      { name: 'TELMISARTAN', strength: '80 mg/1' },
      { name: 'HYDROCHLOROTHIAZIDE', strength: '12.5 mg/1' },
    ],
  };
  assert.equal(ndcRecordMatchesExpected(micardisHct, ['telmisartan'], 'micardis'), false);
});
