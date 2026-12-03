const test = require('node:test');
const assert = require('node:assert/strict');
const { matchesNadacIngredientProfile, filterRxNormConcepts, extractRxNormDosageForm, buildNadacQueryTokens, resolveCanonicalDosageForm, dropUnmarketedIrConcepts } = require('../src/ingestion/live_feeds');
const { evaluateGenericAvailability, calculateMatchedSavings } = require('../src/detector/rules');

const ADDERALL_XR = {
  brand_name: 'Adderall Xr',
  generic_name: 'dextroamphetamine sulfate, dextroamphetamine saccharate, amphetamine sulfate and amphetamine aspartate',
  dosage_form: 'capsule, extended release',
  strength: '5 mg, 10 mg, 15 mg, 20 mg, 25 mg, 30 mg',
  drug_type: 'small_molecule',
};

const CONCERTA = {
  brand_name: 'Concerta',
  generic_name: 'methylphenidate hydrochloride',
  dosage_form: 'tablet, extended release',
  strength: '18 mg, 27 mg, 36 mg, 54 mg',
  drug_type: 'small_molecule',
};

const RITALIN = {
  brand_name: 'Ritalin',
  generic_name: 'methylphenidate hydrochloride',
  dosage_form: 'tablet',
  strength: '5 mg, 10 mg, 20 mg',
  drug_type: 'small_molecule',
};

const LANTUS = {
  brand_name: 'Lantus',
  generic_name: 'insulin glargine',
  dosage_form: 'injection, solution',
  strength: '100 units/ml',
  drug_type: 'biologic',
};

const BASAGLAR = {
  brand_name: 'Basaglar Kwikpen',
  generic_name: 'insulin glargine',
  dosage_form: 'injection, solution',
  strength: '100 units/ml',
  drug_type: 'biologic',
};

const APPROVED_GENERIC = [{
  application_number: 'ANDA200001',
  applicant: 'GENERIC PHARMA',
  approval_date: '2020-01-01',
  is_approved_generic: 1,
  te_code: 'AB',
}];

test('form-aware: Adderall IR tablet is rejected as evidence for Adderall XR', () => {
  assert.equal(
    matchesNadacIngredientProfile('ADDERALL 20 MG TABLET', ADDERALL_XR.generic_name, false, { drug: ADDERALL_XR }),
    false
  );
  const res = evaluateGenericAvailability(ADDERALL_XR, APPROVED_GENERIC, [{
    source: 'cms_nadac',
    ndc: '54092038901',
    marketing_category: 'ANDA',
    is_commercialized: 1,
    nadac_per_unit: 12.20,
    nadac_effective_date: '2026-11-18',
    pricing_unit: 'EA',
    package_description: 'ADDERALL 20 MG TABLET',
  }]);
  assert.equal(res.available, false);
});

test('form-aware: methylphenidate IR tablet is rejected as evidence for Concerta (ER)', () => {
  assert.equal(
    matchesNadacIngredientProfile('METHYLPHENIDATE 20 MG TABLET', CONCERTA.generic_name, false, { drug: CONCERTA }),
    false
  );
  const res = evaluateGenericAvailability(CONCERTA, APPROVED_GENERIC, [{
    source: 'cms_nadac',
    ndc: '00406112401',
    marketing_category: 'ANDA',
    is_commercialized: 1,
    nadac_per_unit: 0.19,
    nadac_effective_date: '2026-11-18',
    pricing_unit: 'EA',
    package_description: 'METHYLPHENIDATE 20 MG TABLET',
  }]);
  assert.equal(res.available, false);
});

test('form-aware: INSULIN GLARGINE SOLOSTAR U300 is rejected for Lantus and Basaglar (U100)', () => {
  assert.equal(
    matchesNadacIngredientProfile('INSULIN GLARGINE SOLOSTAR U300', LANTUS.generic_name, false, { drug: LANTUS }),
    false
  );
  assert.equal(
    matchesNadacIngredientProfile('INSULIN GLARGINE SOLOSTAR U300', BASAGLAR.generic_name, false, { drug: BASAGLAR }),
    false
  );
  const res = evaluateGenericAvailability(LANTUS, [{
    application_number: 'BLA761100',
    applicant: 'BIOSIMILAR CO',
    approval_date: '2021-07-28',
    is_approved_generic: 1,
    biosimilar_status: 'interchangeable',
  }], [{
    source: 'cms_nadac',
    ndc: '00955390003',
    marketing_category: 'ANDA',
    application_number: 'BLA761100',
    is_commercialized: 1,
    nadac_per_unit: 36.58,
    nadac_effective_date: '2025-12-17',
    pricing_unit: 'ML',
    package_description: 'INSULIN GLARGINE SOLOSTAR U300',
  }]);
  assert.equal(res.available, false);
});

test('form-aware: AFREZZA inhaled insulin is rejected under injectable insulins even on brand query', () => {
  assert.equal(
    matchesNadacIngredientProfile(
      'AFREZZA (REGULAR INSULIN) 4 UNIT CARTRIDGE',
      LANTUS.generic_name,
      true,
      { drug: LANTUS }
    ),
    false
  );
  assert.equal(
    matchesNadacIngredientProfile(
      'LANTUS 100 UNIT/ML VIAL',
      LANTUS.generic_name,
      true,
      { drug: LANTUS }
    ),
    true
  );
});

test('form-aware: calculateMatchedSavings separates vials from pens and matches U100 vial-for-vial and pen-for-pen', () => {
  // Brand vial ONLY vs generic pen ONLY must NOT match
  const mismatch = calculateMatchedSavings([
    { source: 'cms_nadac', marketing_category: 'NDA', nadac_per_unit: 6.36055, pricing_unit: 'ML', package_description: 'HUMALOG 100 UNIT/ML VIAL (Brand)' },
    { source: 'cms_nadac', marketing_category: 'ANDA', nadac_per_unit: 10.20167, pricing_unit: 'ML', package_description: 'INSULIN LISPRO 100 UNIT/ML KWIKPEN' },
  ], { brandName: 'Humalog' });
  assert.equal(mismatch.matchedKey, null);

  // Vial-for-vial matches cleanly (~62.2% savings)
  const vialMatch = calculateMatchedSavings([
    { source: 'cms_nadac', marketing_category: 'NDA', nadac_per_unit: 6.36055, pricing_unit: 'ML', package_description: 'HUMALOG 100 UNIT/ML VIAL (Brand)' },
    { source: 'cms_nadac', marketing_category: 'ANDA', nadac_per_unit: 2.40542, pricing_unit: 'ML', package_description: 'INSULIN LISPRO 100 UNIT/ML VL' },
  ], { brandName: 'Humalog' });
  assert.equal(vialMatch.brandPrice, 6.36055);
  assert.equal(vialMatch.genericPrice, 2.40542);
  assert.ok(vialMatch.savingsPct > 60);

  // Pen-for-pen matches cleanly
  const penMatch = calculateMatchedSavings([
    { source: 'cms_nadac', marketing_category: 'NDA', nadac_per_unit: 10.16949, pricing_unit: 'ML', package_description: 'HUMALOG 100 UNIT/ML KWIKPEN (Brand)' },
    { source: 'cms_nadac', marketing_category: 'ANDA', nadac_per_unit: 10.20167, pricing_unit: 'ML', package_description: 'INSULIN LISPRO 100 UNIT/ML KWIKPEN' },
  ], { brandName: 'Humalog' });
  assert.equal(penMatch.brandPrice, 10.16949);
  assert.equal(penMatch.genericPrice, 10.20167);
});

test('form-aware must-match: ER-for-ER, IR-for-IR, and U100-for-U100 still match', () => {
  assert.equal(
    matchesNadacIngredientProfile('DEXTROAMPHETAMINE-AMPHETAMINE ER 20 MG CAP', ADDERALL_XR.generic_name, false, { drug: ADDERALL_XR }),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('DEXTROAMP-AMPHET ER 15 MG CAP', ADDERALL_XR.generic_name, false, { drug: ADDERALL_XR }),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('DEXTROAMPH-AMPHET ER 25 MG CAP', ADDERALL_XR.generic_name, false, { drug: ADDERALL_XR }),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('METHYLPHENIDATE ER 36 MG TAB', CONCERTA.generic_name, false, { drug: CONCERTA }),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('METHYLPHENIDATE 20 MG TABLET', RITALIN.generic_name, false, { drug: RITALIN }),
    true
  );
  assert.equal(
    matchesNadacIngredientProfile('INSULIN GLARGINE 100 UNIT/ML PEN', LANTUS.generic_name, false, { drug: LANTUS }),
    true
  );
});

test('RxNorm concept picker: prefers IR Lyrica capsule over Lyrica CR extended-release tablet when "Lyrica" is requested', () => {
  const rxConcepts = [
    { rxcui: '1994389', name: '24 HR pregabalin 165 MG Extended Release Oral Tablet [Lyrica]' },
    { rxcui: '617993', name: 'pregabalin 100 MG Oral Capsule [Lyrica]' },
  ];
  const picked = filterRxNormConcepts(rxConcepts, {
    brandName: 'Lyrica',
    expectedIngredients: ['pregabalin'],
  });
  assert.equal(picked[0].rxcui, '617993');

  // When ER IS requested (e.g. "Lyrica CR"), prefer the ER concept
  const pickedCr = filterRxNormConcepts(rxConcepts, {
    brandName: 'Lyrica CR',
    expectedIngredients: ['pregabalin'],
  });
  assert.equal(pickedCr[0].rxcui, '1994389');

  // Inherently ER-only brand (Mydayis) still preserves "extended release oral capsule"
  assert.equal(
    extractRxNormDosageForm('16 HR amphetamine aspartate 6.25 MG / amphetamine sulfate 6.25 MG Extended Release Oral Capsule [Mydayis]'),
    'extended release oral capsule'
  );

  // Generic-only IR drug (prednisone) prefers IR Oral Tablet over Delayed Release Oral Tablet
  const predConcepts = [
    { rxcui: '1298944', name: 'prednisone 5 MG Delayed Release Oral Tablet' },
    { rxcui: '312615', name: 'prednisone 5 MG Oral Tablet' },
  ];
  const pickedPred = filterRxNormConcepts(predConcepts, {
    brandName: null,
    expectedIngredients: ['prednisone'],
  });
  assert.equal(pickedPred[0].rxcui, '312615');
});

test('form-aware: U300 glargine is rejected when strength uses RxNorm "100 unt/ml" or "100 unt" abbreviation, and biosimilar -YFGN U100 matches', () => {
  for (const strength of ['100 unt/ml', '100 unt']) {
    const lantusAfterReingest = {
      brand_name: 'Lantus',
      generic_name: 'insulin glargine',
      dosage_form: 'injectable solution',
      strength,
      drug_type: 'biologic',
    };
    assert.equal(
      matchesNadacIngredientProfile('INSULIN GLARGINE SOLOSTAR U300', 'insulin glargine', false, { drug: lantusAfterReingest }),
      false
    );
    assert.equal(
      matchesNadacIngredientProfile('INSULIN GLARGINE MAX SOLO U300', 'insulin glargine', false, { drug: lantusAfterReingest }),
      false
    );
    assert.equal(
      matchesNadacIngredientProfile('INSULIN GLARGINE 100 UNIT/ML PEN', 'insulin glargine', false, { drug: lantusAfterReingest }),
      true
    );
    // Real CMS NADAC biosimilar naming with FDA 4-letter suffix (-YFGN = Semglee)
    assert.equal(
      matchesNadacIngredientProfile('INSULIN GLARGINE-YFGN U100 PEN', 'insulin glargine', false, { drug: lantusAfterReingest }),
      true
    );
    assert.equal(
      matchesNadacIngredientProfile('INSULIN GLARGINE-YFGN U100 VL', 'insulin glargine', false, { drug: lantusAfterReingest }),
      true
    );
  }
  // Must NOT loosen small-molecule combo rejection (e.g. LISINOPRIL-HCTZ is a combo, not a biosimilar suffix)
  assert.equal(
    matchesNadacIngredientProfile('LISINOPRIL-HCTZ 20-12.5 MG TAB', 'lisinopril', false, {
      drug: { brand_name: 'Zestril', generic_name: 'lisinopril', dosage_form: 'oral tablet', drug_type: 'small_molecule' },
    }),
    false
  );
});

test('NADAC query narrowing: builds form/salt/multi-word tokens to avoid crowd-out', () => {
  // Multi-word insulin uses full moiety instead of bare "INSULIN"
  const glargineTokens = buildNadacQueryTokens('insulin glargine', 'insulin glargine', false, { drug: LANTUS });
  assert.ok(glargineTokens.includes('%INSULIN GLARGINE%'));

  // ER drug includes ER-narrowed token (Concerta)
  const concertaTokens = buildNadacQueryTokens('methylphenidate hydrochloride', 'methylphenidate hydrochloride', false, { drug: CONCERTA });
  assert.ok(concertaTokens.includes('%METHYLPHENIDATE%ER%'));

  // Salt-qualified drug includes salt-narrowed token (Lopressor = metoprolol tartrate)
  const lopressorTokens = buildNadacQueryTokens('metoprolol tartrate', 'metoprolol tartrate', false, {
    drug: { brand_name: 'Lopressor', generic_name: 'metoprolol tartrate', dosage_form: 'oral tablet' },
  });
  assert.ok(lopressorTokens.includes('%METOPROLOL%TART%'));

  // Unseen ER drug (Wellbutrin XL = bupropion hydrochloride, ER) also gets ER-narrowed token
  const wellbutrinTokens = buildNadacQueryTokens('bupropion hydrochloride', 'bupropion hydrochloride', false, {
    drug: { brand_name: 'Wellbutrin Xl', generic_name: 'bupropion hydrochloride', dosage_form: 'extended release oral tablet' },
  });
  assert.ok(wellbutrinTokens.includes('%BUPROPION%ER%'));

  // DR drug with different salt allowed (Prilosec = omeprazole magnesium DR):
  // must query prefix-anchored "OMEPRAZOLE%DR%" FIRST so ESOMEPRAZOLE never crowds it out
  // and plain OMEPRAZOLE DR capsules are fetched instead of only OTC OMEPRAZOLE MAG 20.6 MG.
  const prilosecTokens = buildNadacQueryTokens('omeprazole magnesium', 'omeprazole magnesium', false, {
    drug: { brand_name: 'Prilosec', generic_name: 'omeprazole magnesium', dosage_form: 'delayed release oral capsule' },
  });
  assert.equal(prilosecTokens[0], 'OMEPRAZOLE%DR%');
});

test('form-aware release classes: DR matches DR only, ER matches ER only, IR matches IR only (Depakote DR vs Depakote ER)', () => {
  const DEPAKOTE_DR = {
    brand_name: 'Depakote',
    generic_name: 'divalproex sodium',
    dosage_form: 'delayed release oral tablet',
  };
  const DEPAKOTE_ER = {
    brand_name: 'Depakote ER',
    generic_name: 'divalproex sodium',
    dosage_form: 'extended release oral tablet',
  };
  const PREDNISONE_IR = {
    brand_name: null,
    generic_name: 'prednisone',
    dosage_form: 'oral tablet',
  };

  // Depakote ER rows must be rejected for Depakote (DR)
  assert.equal(
    matchesNadacIngredientProfile('DIVALPROEX SOD ER 500 MG TAB', DEPAKOTE_DR.generic_name, false, { drug: DEPAKOTE_DR }),
    false
  );
  assert.equal(
    matchesNadacIngredientProfile('DEPAKOTE ER 500 MG TABLET (Brand)', DEPAKOTE_DR.generic_name, true, { drug: DEPAKOTE_DR }),
    false
  );
  // Plain IR rows must also be rejected for Depakote (DR)
  assert.equal(
    matchesNadacIngredientProfile('DIVALPROEX SODIUM 500 MG TAB', DEPAKOTE_DR.generic_name, false, { drug: DEPAKOTE_DR }),
    false
  );
  // Depakote DR rows match Depakote (DR)
  assert.equal(
    matchesNadacIngredientProfile('DIVALPROEX SOD DR 500 MG TAB', DEPAKOTE_DR.generic_name, false, { drug: DEPAKOTE_DR }),
    true
  );

  // Reverse: Depakote DR rows must be rejected for Depakote ER
  assert.equal(
    matchesNadacIngredientProfile('DIVALPROEX SOD DR 500 MG TAB', DEPAKOTE_ER.generic_name, false, { drug: DEPAKOTE_ER }),
    false
  );
  // Depakote ER rows match Depakote ER
  assert.equal(
    matchesNadacIngredientProfile('DIVALPROEX SOD ER 500 MG TAB', DEPAKOTE_ER.generic_name, false, { drug: DEPAKOTE_ER }),
    true
  );

  // IR drug rejects DR rows (and matches IR rows)
  assert.equal(
    matchesNadacIngredientProfile('PREDNISONE DR 5 MG TABLET', PREDNISONE_IR.generic_name, false, { drug: PREDNISONE_IR }),
    false
  );
  assert.equal(
    matchesNadacIngredientProfile('PREDNISONE 5 MG TABLET', PREDNISONE_IR.generic_name, false, { drug: PREDNISONE_IR }),
    true
  );

  // RxNorm picker: Depakote (no ER suffix) prefers DR over ER when both exist, while Depakote ER prefers ER
  const depakoteConcepts = [
    { rxcui: '891878', name: '24 HR divalproex sodium 500 MG Extended Release Oral Tablet [Depakote]' },
    { rxcui: '891881', name: 'divalproex sodium 500 MG Delayed Release Oral Tablet [Depakote]' },
  ];
  assert.equal(
    filterRxNormConcepts(depakoteConcepts, { brandName: 'Depakote', expectedIngredients: ['divalproex'] })[0].rxcui,
    '891881'
  );
  assert.equal(
    filterRxNormConcepts(depakoteConcepts, { brandName: 'Depakote ER', expectedIngredients: ['divalproex'] })[0].rxcui,
    '891878'
  );
});

test('RxNorm picker & ODT form: "Prevacid" resolves to DR capsule, "Prevacid SoluTab" to ODT, and ODT is never plain IR', () => {
  const prevacidConcepts = [
    { rxcui: '403878', name: 'lansoprazole 15 MG Disintegrating Oral Tablet [Prevacid]' },
    { rxcui: '206205', name: 'lansoprazole 30 MG Delayed Release Oral Capsule [Prevacid]' },
  ];

  // Plain "Prevacid" (no ODT/SoluTab) prefers standard Delayed Release Oral Capsule
  const pickedStandard = filterRxNormConcepts(prevacidConcepts, {
    brandName: 'Prevacid',
    expectedIngredients: ['lansoprazole'],
  });
  assert.equal(pickedStandard[0].rxcui, '206205');
  assert.equal(extractRxNormDosageForm(pickedStandard[0].name), 'delayed release oral capsule');

  // "Prevacid SoluTab" (or "Prevacid ODT") resolves to Disintegrating Oral Tablet -> 'orally disintegrating tablet'
  const pickedSoluTab = filterRxNormConcepts(prevacidConcepts, {
    brandName: 'Prevacid SoluTab',
    expectedIngredients: ['lansoprazole'],
  });
  assert.equal(pickedSoluTab[0].rxcui, '403878');
  assert.equal(extractRxNormDosageForm(pickedSoluTab[0].name), 'orally disintegrating tablet');

  // ODT is its own form, not plain IR (must NOT reject ODT delayed-release rows as IR)
  const prevacidOdtDrug = {
    brand_name: 'Prevacid SoluTab',
    generic_name: 'lansoprazole',
    dosage_form: 'orally disintegrating tablet',
  };
  assert.equal(
    matchesNadacIngredientProfile('LANSOPRAZOLE DR 15 MG ODT', 'lansoprazole', false, { drug: prevacidOdtDrug }),
    true
  );
});

test('form-aware brand rows: unmarked own-brand CMS NADAC rows (Cymbalta, Jornay PM, Kapspargo) are kept while conflicting brand variants stay rejected', () => {
  const CYMBALTA = { brand_name: 'Cymbalta', generic_name: 'duloxetine hydrochloride', dosage_form: 'delayed release oral capsule' };
  const JORNAY = { brand_name: 'Jornay Pm Extended-release', generic_name: 'methylphenidate hydrochloride', dosage_form: 'extended release oral capsule' };
  const KAPSPARGO = { brand_name: 'Kapspargo', generic_name: 'metoprolol succinate', dosage_form: 'extended release oral capsule' };
  const DEPAKOTE = { brand_name: 'Depakote', generic_name: 'divalproex sodium', dosage_form: 'delayed release oral tablet' };
  const AMBIEN = { brand_name: 'Ambien', generic_name: 'zolpidem tartrate', dosage_form: 'oral tablet' };
  const FOCALIN_XR = { brand_name: 'Focalin Xr', generic_name: 'dexmethylphenidate hydrochloride', dosage_form: 'extended release oral capsule' };

  // Unmarked own-brand rows must NOT be rejected just because CMS omitted DR/ER
  assert.equal(matchesNadacIngredientProfile('CYMBALTA 20 MG CAPSULE (Brand)', CYMBALTA.generic_name, true, { drug: CYMBALTA }), true);
  assert.equal(matchesNadacIngredientProfile('JORNAY PM 40 MG CAPSULE (Brand)', JORNAY.generic_name, true, { drug: JORNAY }), true);
  assert.equal(matchesNadacIngredientProfile('KAPSPARGO SPRINKLE 50 MG CAP (Brand)', KAPSPARGO.generic_name, true, { drug: KAPSPARGO }), true);

  // Explicit conflicting brand variants & IR sibling brands MUST STILL be rejected
  assert.equal(matchesNadacIngredientProfile('DEPAKOTE ER 500 MG TABLET (Brand)', DEPAKOTE.generic_name, true, { drug: DEPAKOTE }), false);
  assert.equal(matchesNadacIngredientProfile('AMBIEN CR 12.5 MG TABLET (Brand)', AMBIEN.generic_name, true, { drug: AMBIEN }), false);
  assert.equal(matchesNadacIngredientProfile('FOCALIN 10 MG TABLET (Brand)', FOCALIN_XR.generic_name, true, { drug: FOCALIN_XR }), false);
});

test('RxNorm picker stability: "Depakote" -> DR tablet, "Depakote Sprinkle" -> DR capsule, and Humira is stable across paths and concept ordering', () => {
  // Exact real RxNav concept order for Depakote (Sprinkle capsule 1099598 appears BEFORE the 3 DR tablets)
  const depakoteRx = [
    { rxcui: '1099565', name: '24 HR divalproex sodium 250 MG Extended Release Oral Tablet [Depakote]' },
    { rxcui: '1099571', name: '24 HR divalproex sodium 500 MG Extended Release Oral Tablet [Depakote]' },
    { rxcui: '1099598', name: 'divalproex sodium 125 MG Delayed Release Oral Capsule [Depakote]' },
    { rxcui: '1099626', name: 'divalproex sodium 125 MG Delayed Release Oral Tablet [Depakote]' },
    { rxcui: '1099679', name: 'divalproex sodium 250 MG Delayed Release Oral Tablet [Depakote]' },
    { rxcui: '1099871', name: 'divalproex sodium 500 MG Delayed Release Oral Tablet [Depakote]' },
  ];

  const pickedDepakote = filterRxNormConcepts(depakoteRx, {
    brandName: 'Depakote',
    expectedIngredients: ['divalproex'],
  });
  assert.equal(extractRxNormDosageForm(pickedDepakote[0].name), 'delayed release oral tablet');

  const pickedSprinkle = filterRxNormConcepts(depakoteRx, {
    brandName: 'Depakote Sprinkle',
    expectedIngredients: ['divalproex'],
  });
  assert.equal(extractRxNormDosageForm(pickedSprinkle[0].name), 'delayed release oral capsule');
  assert.equal(pickedSprinkle[0].rxcui, '1099598');

  // Humira: must resolve to the exact same form regardless of RxNav ordering OR OpenFDA "kit" seed
  const humiraRxOrderA = [
    { rxcui: '1655728', name: '0.8 ML adalimumab 50 MG/ML Auto-Injector [Humira]' },
    { rxcui: '1726846', name: '0.4 ML adalimumab 100 MG/ML Prefilled Syringe [Humira]' },
    { rxcui: '1872980', name: '0.4 ML adalimumab 100 MG/ML Auto-Injector [Humira]' },
  ];
  const humiraRxOrderB = [...humiraRxOrderA].reverse();

  const hA = filterRxNormConcepts(humiraRxOrderA, { brandName: 'Humira', expectedIngredients: ['adalimumab'] });
  const hB = filterRxNormConcepts(humiraRxOrderB, { brandName: 'Humira', expectedIngredients: ['adalimumab'] });
  assert.equal(extractRxNormDosageForm(hA[0].name), 'auto-injector');
  assert.equal(extractRxNormDosageForm(hB[0].name), 'auto-injector');
  assert.equal(hA[0].rxcui, hB[0].rxcui);

  // discoverAndIngestDrug passes OpenFDA "kit", ingestLiveDrug passes null -> both must produce "auto-injector"
  assert.equal(resolveCanonicalDosageForm({ dosage_form: 'auto-injector' }, 'kit'), 'auto-injector');
  assert.equal(resolveCanonicalDosageForm({ dosage_form: 'auto-injector' }, null), 'auto-injector');
  assert.equal(resolveCanonicalDosageForm(null, 'kit'), 'kit');
});

test('RxNorm picker: "Cardizem CD" -> ER capsule even though RxNav brackets CD capsules and LA tablets as [Cardizem]', () => {
  // Real RxNav order (2026-12-01): 5 ER capsules (CD), 6 ER tablets (LA), 3 IR tablets, all [Cardizem]
  const cardizemRx = [
    { rxcui: '830798', name: '24 HR diltiazem hydrochloride 360 MG Extended Release Oral Capsule [Cardizem]' },
    { rxcui: '830803', name: '24 HR diltiazem hydrochloride 300 MG Extended Release Oral Capsule [Cardizem]' },
    { rxcui: '830839', name: '24 HR diltiazem hydrochloride 240 MG Extended Release Oral Capsule [Cardizem]' },
    { rxcui: '830847', name: '24 HR diltiazem hydrochloride 180 MG Extended Release Oral Capsule [Cardizem]' },
    { rxcui: '830863', name: '24 HR diltiazem hydrochloride 120 MG Extended Release Oral Capsule [Cardizem]' },
    { rxcui: '830876', name: '24 HR diltiazem hydrochloride 120 MG Extended Release Oral Tablet [Cardizem]' },
    { rxcui: '830878', name: '24 HR diltiazem hydrochloride 180 MG Extended Release Oral Tablet [Cardizem]' },
    { rxcui: '830880', name: '24 HR diltiazem hydrochloride 240 MG Extended Release Oral Tablet [Cardizem]' },
    { rxcui: '830883', name: '24 HR diltiazem hydrochloride 300 MG Extended Release Oral Tablet [Cardizem]' },
    { rxcui: '830898', name: '24 HR diltiazem hydrochloride 360 MG Extended Release Oral Tablet [Cardizem]' },
    { rxcui: '830902', name: '24 HR diltiazem hydrochloride 420 MG Extended Release Oral Tablet [Cardizem]' },
    { rxcui: '831055', name: 'diltiazem hydrochloride 120 MG Oral Tablet [Cardizem]' },
    { rxcui: '833219', name: 'diltiazem hydrochloride 30 MG Oral Tablet [Cardizem]' },
    { rxcui: '834393', name: 'diltiazem hydrochloride 60 MG Oral Tablet [Cardizem]' },
  ];
  const opts = (brandName) => ({ brandName, expectedIngredients: ['diltiazem'] });

  for (const order of [cardizemRx, [...cardizemRx].reverse()]) {
    const cd = filterRxNormConcepts(order, opts('Cardizem CD'));
    assert.equal(extractRxNormDosageForm(cd[0].name), 'extended release oral capsule');
    assert.equal(cd[0].rxcui, '830798');

    const la = filterRxNormConcepts(order, opts('Cardizem LA'));
    assert.equal(extractRxNormDosageForm(la[0].name), 'extended release oral tablet');

    const plain = filterRxNormConcepts(order, opts('Cardizem'));
    assert.equal(extractRxNormDosageForm(plain[0].name), 'oral tablet');
  }
});

test('RxNorm picker: "ProAir HFA" -> metered dose inhaler, not the 2 ProAir DPIs RxNav also brackets as [ProAir]', () => {
  // Real RxNav order (2026-12-01)
  const proairRx = [
    { rxcui: '1649961', name: '200 ACTUAT albuterol 0.09 MG/ACTUAT Dry Powder Inhaler [ProAir]' },
    { rxcui: '2166797', name: 'Sensor 200 ACTUAT albuterol 0.09 MG/ACTUAT Dry Powder Inhaler [ProAir]' },
    { rxcui: '745752', name: 'NDA021457 200 ACTUAT albuterol 0.09 MG/ACTUAT Metered Dose Inhaler [ProAir]' },
  ];
  for (const order of [proairRx, [...proairRx].reverse()]) {
    const picked = filterRxNormConcepts(order, { brandName: 'ProAir HFA', expectedIngredients: ['albuterol'] });
    assert.equal(picked[0].rxcui, '745752');
    assert.equal(extractRxNormDosageForm(picked[0].name), 'metered dose inhaler');
  }
});

test('RxNorm picker: Ozempic resolves to its pen injector (not the new Ozempic oral tablets), insulins to U-100', () => {
  // Real RxNav concepts (2026-12-01)
  const ozempicRx = [
    { rxcui: '2398842', name: '3 ML semaglutide 1.34 MG/ML Pen Injector [Ozempic]' },
    { rxcui: '2599365', name: '3 ML semaglutide 2.68 MG/ML Pen Injector [Ozempic]' },
    { rxcui: '2619154', name: '0.25 MG, 0.5 MG Dose 3 ML semaglutide 0.68 MG/ML Pen Injector [Ozempic]' },
    { rxcui: '2736944', name: 'semaglutide 1.5 MG Oral Tablet [Ozempic]' },
    { rxcui: '2736946', name: 'semaglutide 4 MG Oral Tablet [Ozempic]' },
    { rxcui: '2736948', name: 'semaglutide 9 MG Oral Tablet [Ozempic]' },
  ];
  const humalogRx = [
    { rxcui: '1652242', name: '3 ML insulin lispro 200 UNT/ML Pen Injector [Humalog]' },
    { rxcui: '1652640', name: '3 ML insulin lispro 100 UNT/ML Pen Injector [Humalog]' },
    { rxcui: '1652646', name: '3 ML insulin lispro 100 UNT/ML Cartridge [Humalog]' },
    { rxcui: '1926332', name: '0.5 UNT Doses 3 ML insulin lispro 100 UNT/ML Pen Injector [Humalog]' },
    { rxcui: '2621572', name: 'Sensor 3 ML insulin lispro 100 UNT/ML Pen Injector [Humalog]' },
    { rxcui: '865098', name: 'insulin lispro 100 UNT/ML Injectable Solution [Humalog]' },
  ];
  for (const order of [ozempicRx, [...ozempicRx].reverse()]) {
    const p = filterRxNormConcepts(order, { brandName: 'Ozempic', expectedIngredients: ['semaglutide'] })[0];
    assert.equal(p.rxcui, '2398842');
    assert.equal(extractRxNormDosageForm(p.name), 'pen injector');
  }
  for (const order of [humalogRx, [...humalogRx].reverse()]) {
    const p = filterRxNormConcepts(order, { brandName: 'Humalog', expectedIngredients: ['insulin lispro'] })[0];
    assert.equal(p.rxcui, '1652640', 'U-100 KwikPen, never the U-200 pen');
  }
});

test('RxNorm strength: concentration wins over a leading package quantity (insulin NADAC matching keys off it)', () => {
  const { extractRxNormStrength } = require('../src/ingestion/live_feeds');
  assert.equal(extractRxNormStrength('3 ML insulin lispro 100 UNT/ML Pen Injector [Humalog]'), '100 unt/ml');
  assert.equal(extractRxNormStrength('3 ML insulin lispro 200 UNT/ML Pen Injector [Humalog]'), '200 unt/ml');
  assert.equal(extractRxNormStrength('3 ML semaglutide 1.34 MG/ML Pen Injector [Ozempic]'), '1.34 mg/ml');
  assert.equal(extractRxNormStrength('0.8 ML adalimumab 50 MG/ML Auto-Injector [Humira]'), '50 mg/ml');
  assert.equal(extractRxNormStrength('200 ACTUAT albuterol 0.09 MG/ACTUAT Metered Dose Inhaler [ProAir]'), '0.09 mg/actuat');
  // Oral solids unchanged
  assert.equal(extractRxNormStrength('24 HR venlafaxine 75 MG Extended Release Oral Capsule [Effexor]'), '75 mg');
  assert.equal(extractRxNormStrength('amoxicillin 500 MG / clavulanate 125 MG Oral Tablet [Augmentin]'), '500 mg');
});

test('RxNorm picker: I.V. brands -> Injection; plain PPI brands -> DR product (not granules/injection); Digihaler -> Sensor DPI', () => {
  // Real RxNav concepts (2026-12-01)
  const protonixRx = [
    { rxcui: '284400', name: 'pantoprazole 40 MG Delayed Release Oral Tablet [Protonix]' },
    { rxcui: '352125', name: 'pantoprazole 20 MG Delayed Release Oral Tablet [Protonix]' },
    { rxcui: '763308', name: 'pantoprazole 40 MG Oral Granules [Protonix]' },
    { rxcui: '885257', name: 'pantoprazole 40 MG Injection [Protonix]' },
  ];
  const prilosecRx = [
    { rxcui: '207212', name: 'omeprazole 20 MG Delayed Release Oral Capsule [Prilosec]' },
    { rxcui: '211691', name: 'omeprazole 10 MG Delayed Release Oral Capsule [Prilosec]' },
    { rxcui: '213295', name: 'omeprazole 40 MG Delayed Release Oral Capsule [Prilosec]' },
    { rxcui: '608796', name: 'omeprazole 20 MG Delayed Release Oral Tablet [Prilosec]' },
    { rxcui: '797061', name: 'omeprazole 10 MG Granules for Oral Suspension [Prilosec]' },
    { rxcui: '797065', name: 'omeprazole 2.5 MG Granules for Oral Suspension [Prilosec]' },
  ];
  const nexiumRx = [
    { rxcui: '1297660', name: 'esomeprazole 2.5 MG Granules for Oral Suspension [Nexium]' },
    { rxcui: '1297763', name: 'esomeprazole 5 MG Granules for Oral Suspension [Nexium]' },
    { rxcui: '1743279', name: 'esomeprazole 20 MG Delayed Release Oral Tablet [Nexium]' },
    { rxcui: '603536', name: 'esomeprazole 40 MG Injection [Nexium]' },
    { rxcui: '606728', name: 'esomeprazole 20 MG Delayed Release Oral Capsule [Nexium]' },
    { rxcui: '606731', name: 'esomeprazole 40 MG Delayed Release Oral Capsule [Nexium]' },
    { rxcui: '861570', name: 'esomeprazole 10 MG Granules for Oral Suspension [Nexium]' },
    { rxcui: '861576', name: 'esomeprazole 20 MG Granules for Oral Suspension [Nexium]' },
    { rxcui: '861583', name: 'esomeprazole 40 MG Granules for Oral Suspension [Nexium]' },
  ];
  const proairRx = [
    { rxcui: '1649961', name: '200 ACTUAT albuterol 0.09 MG/ACTUAT Dry Powder Inhaler [ProAir]' },
    { rxcui: '2166797', name: 'Sensor 200 ACTUAT albuterol 0.09 MG/ACTUAT Dry Powder Inhaler [ProAir]' },
    { rxcui: '745752', name: 'NDA021457 200 ACTUAT albuterol 0.09 MG/ACTUAT Metered Dose Inhaler [ProAir]' },
  ];
  const pick = (list, brandName, ing) => filterRxNormConcepts(list, { brandName, expectedIngredients: [ing] })[0];
  for (const rev of [false, true]) {
    const o = (l) => (rev ? [...l].reverse() : l);
    assert.equal(pick(o(protonixRx), 'Protonix', 'pantoprazole').rxcui, '284400');
    const iv = pick(o(protonixRx), 'Protonix I.v.', 'pantoprazole');
    assert.equal(iv.rxcui, '885257');
    assert.equal(extractRxNormDosageForm(iv.name), 'injection');
    assert.equal(pick(o(protonixRx), 'Protonix IV', 'pantoprazole').rxcui, '885257');
    assert.equal(extractRxNormDosageForm(pick(o(prilosecRx), 'Prilosec', 'omeprazole').name), 'delayed release oral capsule');
    assert.equal(extractRxNormDosageForm(pick(o(nexiumRx), 'Nexium', 'esomeprazole').name), 'delayed release oral capsule');
    assert.equal(pick(o(proairRx), 'Proair Digihaler', 'albuterol').rxcui, '2166797');
    assert.equal(pick(o(proairRx), 'ProAir HFA', 'albuterol').rxcui, '745752');
  }
});

test('Plain generic omeprazole skips unmarketed IR tablets and resolves to the DR capsule', async () => {
  // RxNav drugs.json SCDs for "omeprazole" (Dec 2026): the 389171-389173 "Oral Tablet" concepts
  // are active but have no NDCs, so they must not outrank the DR capsules everyone sells.
  const omeprazoleScd = [
    { rxcui: '198051', name: 'omeprazole 20 MG Delayed Release Oral Capsule' },
    { rxcui: '199119', name: 'omeprazole 10 MG Delayed Release Oral Capsule' },
    { rxcui: '200329', name: 'omeprazole 40 MG Delayed Release Oral Capsule' },
    { rxcui: '2003656', name: 'omeprazole 20 MG Disintegrating Oral Tablet' },
    { rxcui: '389171', name: 'omeprazole 10 MG Oral Tablet' },
    { rxcui: '389172', name: 'omeprazole 20 MG Oral Tablet' },
    { rxcui: '389173', name: 'omeprazole 40 MG Oral Tablet' },
    { rxcui: '402013', name: 'omeprazole 10 MG Delayed Release Oral Tablet' },
    { rxcui: '402014', name: 'omeprazole 20 MG Delayed Release Oral Tablet' },
    { rxcui: '402015', name: 'omeprazole 40 MG Delayed Release Oral Tablet' },
    { rxcui: '797058', name: 'omeprazole 10 MG Granules for Oral Suspension' },
    // Marketed IR combo (Zegerid): must not count as a marketed plain-omeprazole IR form
    { rxcui: '616539', name: 'omeprazole 20 MG / sodium bicarbonate 1100 MG Oral Capsule' },
  ];
  const opts = (hasActiveNdcs) => ({ expectedIngredients: ['omeprazole'], hasActiveNdcs });
  const unmarketed = new Set(['389171', '389172', '389173']);
  const calls = [];
  const hasNdcs = async (rxcui) => { calls.push(rxcui); return !unmarketed.has(rxcui); };

  const pool = await dropUnmarketedIrConcepts(omeprazoleScd, opts(hasNdcs));
  assert.ok(!calls.includes('616539'));
  assert.ok(!pool.some(p => unmarketed.has(p.rxcui)));
  const pick = filterRxNormConcepts(pool, { expectedIngredients: ['omeprazole'] })[0];
  assert.match(pick.name, /Delayed Release Oral Capsule/);

  // Unchanged without the NDC check, which is the regression this guards against
  assert.equal(filterRxNormConcepts(omeprazoleScd, { expectedIngredients: ['omeprazole'] })[0].name,
    'omeprazole 10 MG Oral Tablet');

  // A marketed IR concept keeps IR preferred (aspirin, doxycycline); the check stops at the first hit
  calls.length = 0;
  const kept = await dropUnmarketedIrConcepts(omeprazoleScd, opts(async (rxcui) => { calls.push(rxcui); return true; }));
  assert.equal(kept, omeprazoleScd);
  assert.deepEqual(calls, ['389171']);

  // RxNav unreachable (null) is treated as marketed: never drop on missing data
  assert.equal(await dropUnmarketedIrConcepts(omeprazoleScd, opts(async () => null)), omeprazoleScd);

  // IR-only lists never trigger a lookup
  calls.length = 0;
  const irOnly = omeprazoleScd.filter(p => unmarketed.has(p.rxcui));
  assert.equal(await dropUnmarketedIrConcepts(irOnly, opts(hasNdcs)), irOnly);
  assert.deepEqual(calls, []);
});
