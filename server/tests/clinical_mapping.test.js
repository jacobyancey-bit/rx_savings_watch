const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeIngredientName,
  parseExpectedIngredients,
  matchesExpectedIngredients,
  isMultiIngredientRxNormName,
  extractRxNormBrand,
  filterRxNormConcepts,
  matchesNadacIngredientProfile,
} = require('../src/ingestion/live_feeds');

test('Clinical Mapping: normalizes salts to base chemical moiety', () => {
  assert.equal(normalizeIngredientName('TAMSULOSIN HYDROCHLORIDE'), 'tamsulosin');
  assert.equal(normalizeIngredientName('Metformin Hydrochloride'), 'metformin');
  assert.equal(normalizeIngredientName('Losartan Potassium'), 'losartan');
  assert.equal(normalizeIngredientName('Amlodipine Besylate'), 'amlodipine');
  assert.equal(normalizeIngredientName('Dutasteride'), 'dutasteride');
});

test('Clinical Mapping: Flomax (1 ingredient) strictly rejects Jalyn (2 ingredients) and vice versa', () => {
  const flomaxExpected = parseExpectedIngredients(['tamsulosin']);
  const jalynExpected = parseExpectedIngredients(['dutasteride', 'tamsulosin']);

  const tamsulosinOnlyNdc = [{ name: 'TAMSULOSIN HYDROCHLORIDE', strength: '0.4 mg/1' }];
  const jalynComboNdc = [
    { name: 'DUTASTERIDE', strength: '0.5 mg/1' },
    { name: 'TAMSULOSIN HYDROCHLORIDE', strength: '0.4 mg/1' },
  ];

  // Flomax MUST accept tamsulosin-only and REJECT dutasteride + tamsulosin
  assert.equal(matchesExpectedIngredients(tamsulosinOnlyNdc, flomaxExpected), true);
  assert.equal(matchesExpectedIngredients(jalynComboNdc, flomaxExpected), false);

  // Jalyn MUST accept dutasteride + tamsulosin and REJECT tamsulosin-only
  assert.equal(matchesExpectedIngredients(jalynComboNdc, jalynExpected), true);
  assert.equal(matchesExpectedIngredients(tamsulosinOnlyNdc, jalynExpected), false);
});

test('Clinical Mapping: Glucophage/Prinivil/Omeprazole strictly reject combination NDAs', () => {
  // Glucophage (metformin) must reject Janumet (sitagliptin + metformin)
  assert.equal(
    matchesExpectedIngredients(
      [{ name: 'SITAGLIPTIN PHOSPHATE' }, { name: 'METFORMIN HYDROCHLORIDE' }],
      ['metformin']
    ),
    false
  );
  assert.equal(
    matchesExpectedIngredients([{ name: 'METFORMIN HYDROCHLORIDE' }], ['metformin']),
    true
  );

  // Prinivil (lisinopril) must reject lisinopril + hydrochlorothiazide
  assert.equal(
    matchesExpectedIngredients(
      [{ name: 'LISINOPRIL' }, { name: 'HYDROCHLOROTHIAZIDE' }],
      ['lisinopril']
    ),
    false
  );

  // Omeprazole must reject Talicia (omeprazole + amoxicillin + rifabutin)
  assert.equal(
    matchesExpectedIngredients(
      [{ name: 'OMEPRAZOLE' }, { name: 'AMOXICILLIN' }, { name: 'RIFABUTIN' }],
      ['omeprazole']
    ),
    false
  );
});

test('Clinical Mapping: mixed-salt amphetamine formulations (Adderall XR / Mydayis) still match', () => {
  const adderallSalts = [
    { name: 'AMPHETAMINE ASPARTATE' },
    { name: 'AMPHETAMINE SULFATE' },
    { name: 'DEXTROAMPHETAMINE SACCHARATE' },
    { name: 'DEXTROAMPHETAMINE SULFATE' },
  ];
  assert.equal(
    matchesExpectedIngredients(adderallSalts, ['amphetamine', 'dextroamphetamine']),
    true
  );
});

test('Clinical Mapping: RxNorm SBD/SCD concept filtering distinguishes Flomax vs Jalyn', () => {
  const rxConcepts = [
    { rxcui: '996101', name: 'dutasteride 0.5 MG / tamsulosin hydrochloride 0.4 MG Oral Capsule [Jalyn]' },
    { rxcui: '863671', name: 'tamsulosin hydrochloride 0.4 MG Oral Capsule [Flomax]' },
  ];

  assert.equal(isMultiIngredientRxNormName(rxConcepts[0].name), true);
  assert.equal(isMultiIngredientRxNormName(rxConcepts[1].name), false);
  // Concentration slash without spaces is NOT multi-ingredient
  assert.equal(isMultiIngredientRxNormName('adalimumab 40 MG/0.8 ML Prefilled Syringe [Humira]'), false);

  assert.equal(extractRxNormBrand(rxConcepts[0].name), 'jalyn');
  assert.equal(extractRxNormBrand(rxConcepts[1].name), 'flomax');

  const forFlomax = filterRxNormConcepts(rxConcepts, {
    brandName: 'Flomax',
    expectedIngredients: ['tamsulosin'],
  });
  assert.equal(forFlomax.length, 1);
  assert.equal(forFlomax[0].rxcui, '863671');

  const forJalyn = filterRxNormConcepts(rxConcepts, {
    brandName: 'Jalyn',
    expectedIngredients: ['dutasteride', 'tamsulosin'],
  });
  assert.equal(forJalyn.length, 1);
  assert.equal(forJalyn[0].rxcui, '996101');

  const forSingleGeneric = filterRxNormConcepts(rxConcepts, {
    brandName: null,
    expectedIngredients: ['tamsulosin'],
  });
  assert.equal(forSingleGeneric.length, 1);
  assert.equal(forSingleGeneric[0].rxcui, '863671');
});

test('Clinical Mapping: CMS NADAC filtering prevents combo prices on single-ingredient drugs', () => {
  assert.equal(matchesNadacIngredientProfile('TAMSULOSIN HCL 0.4 MG CAPSULE', ['tamsulosin'], false), true);
  assert.equal(matchesNadacIngredientProfile('DUTASTERIDE-TAMSULOSIN 0.5-0.4', ['tamsulosin'], false), false);
  assert.equal(matchesNadacIngredientProfile('LISINOPRIL-HCTZ 20-12.5 MG TAB', ['lisinopril'], false), false);
  assert.equal(matchesNadacIngredientProfile('LISINOPRIL 20 MG TABLET', ['lisinopril'], false), true);
  assert.equal(
    matchesNadacIngredientProfile('DUTASTERIDE-TAMSULOSIN 0.5-0.4', ['dutasteride', 'tamsulosin'], false),
    true
  );
});

test('Clinical Mapping: a salt-form generic listed as brand_name is not a brand (Warfarin Sodium)', () => {
  const { isGenericNameAsBrand } = require('../src/ingestion/live_feeds');
  assert.equal(isGenericNameAsBrand('Warfarin Sodium', 'warfarin'), true);
  assert.equal(isGenericNameAsBrand('WARFARIN SODIUM', 'warfarin sodium'), true);
  assert.equal(isGenericNameAsBrand('Propranolol Hydrochloride', 'propranolol'), true);
  assert.equal(isGenericNameAsBrand('Jantoven', 'warfarin sodium'), false);
  assert.equal(isGenericNameAsBrand('Coumadin', 'warfarin'), false);
  assert.equal(isGenericNameAsBrand(null, 'warfarin'), false);
});

test('Clinical Mapping: loose fallback must offer the form the query asks for (ProAir HFA)', () => {
  const { ndcPayloadHasRequestedForm } = require('../src/ingestion/live_feeds');
  // OpenFDA "ProAir" today: ProAir HFA is discontinued, only the two dry-powder inhalers remain
  const proair = { results: [
    { brand_name: 'ProAir Digihaler', dosage_form: 'INHALANT' },
    { brand_name: 'ProAir RespiClick', dosage_form: 'POWDER, METERED' },
  ] };
  assert.equal(ndcPayloadHasRequestedForm(proair, 'ProAir HFA'), false);
  assert.equal(ndcPayloadHasRequestedForm(proair, 'ProAir Digihaler'), true);
  assert.equal(ndcPayloadHasRequestedForm(
    { results: [{ brand_name: 'Ventolin HFA', dosage_form: 'AEROSOL, METERED' }] }, 'Ventolin HFA'), true);
  assert.equal(ndcPayloadHasRequestedForm(
    { results: [{ brand_name: 'Lamictal', dosage_form: 'TABLET' }] }, 'Lamictal ODT'), false);
  assert.equal(ndcPayloadHasRequestedForm(
    { results: [{ brand_name: 'Lamictal ODT', dosage_form: 'TABLET, ORALLY DISINTEGRATING' }] }, 'Lamictal ODT'), true);
});
