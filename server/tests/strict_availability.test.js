// Each test pins one way the old checks could call a generic "available" too soon.
const test = require('node:test');
const assert = require('node:assert/strict');
const { getDb, initSchema } = require('../src/db');
const { createApp } = require('../src/app');
const { evaluateGenericAvailability } = require('../src/detector/rules');

const TODAY = '2026-06-01';
const brandDrug = { brand_name: 'Zestoril', generic_name: 'lisinopril', drug_type: 'small_molecule' };

const approval = (overrides = {}) => ({
  source: 'orange_book',
  application_number: 'ANDA100001',
  applicant: 'Generic Co',
  approval_date: '2024-01-01',
  is_approved_generic: 1,
  te_code: 'AB',
  ...overrides,
});

const andaListing = (overrides = {}) => ({
  source: 'openfda_ndc',
  ndc: '11111-111',
  labeler_name: 'Generic Co',
  marketing_category: 'ANDA',
  marketing_start_date: '2024-03-01',
  marketing_end_date: null,
  is_commercialized: 1,
  package_description: 'LISINOPRIL 10 MG TABLET',
  ...overrides,
});

test('strict: a generic_status row that is not an approval (or is future-dated) does not count', () => {
  const notApproved = evaluateGenericAvailability(
    brandDrug, [approval({ is_approved_generic: 0 })], [andaListing()], TODAY);
  assert.equal(notApproved.approved, false);
  assert.equal(notApproved.available, false);

  const future = evaluateGenericAvailability(
    brandDrug, [approval({ approval_date: '2027-01-01' })], [andaListing()], TODAY);
  assert.equal(future.available, false);
});

test('strict: a brand NADAC price is not evidence of a generic, even without "(Brand)" in the text', () => {
  const brandNadac = {
    source: 'cms_nadac', ndc: '22222-222', marketing_category: null, is_commercialized: 1,
    package_description: 'ZESTORIL 10 MG TABLET', nadac_per_unit: 1.5, nadac_effective_date: '2026-05-20',
  };
  const res = evaluateGenericAvailability(brandDrug, [approval()], [brandNadac], TODAY);
  assert.equal(res.available, false);
});

test('strict: generic-only entries are not mistaken for brand rows', () => {
  const genericOnly = { brand_name: 'Metformin', generic_name: 'metformin hydrochloride' };
  const nadac = {
    source: 'cms_nadac', ndc: '33333-333', is_commercialized: 1,
    package_description: 'METFORMIN HCL 500 MG TABLET', nadac_per_unit: 0.02, nadac_effective_date: '2026-05-20',
  };
  const res = evaluateGenericAvailability(genericOnly, [approval()], [nadac], TODAY);
  assert.equal(res.available, true);
});

test('strict: a BLA product counts as a biosimilar only under an approved biosimilar application', () => {
  const biologic = { brand_name: 'Refmab', generic_name: 'examplimab', drug_type: 'biologic' };
  const biosimilarApproval = approval({
    source: 'purple_book', application_number: 'BLA761000', applicant: 'Biosim Holder Co Ltd',
    te_code: null, biosimilar_status: 'biosimilar',
  });
  // Reference product, and a co-branded reference sold by a third party (e.g. CVS's Cordavis
  // Humira): both under the brand's own application.
  const brandBla = andaListing({
    marketing_category: 'BLA', application_number: 'BLA125000', labeler_name: 'Originator Biotech',
    package_description: '1 SYRINGE in 1 CARTON',
  });
  const coBranded = andaListing({
    ndc: '66666-666', marketing_category: 'BLA', application_number: 'BLA125000', labeler_name: 'Pharmacy Label Ltd',
    package_description: '2 SYRINGE in 1 CARTON',
  });
  const notYet = evaluateGenericAvailability(biologic, [biosimilarApproval], [brandBla, coBranded], TODAY);
  assert.equal(notYet.approved, true);
  assert.equal(notYet.available, false, 'products under the reference BLA must not prove a biosimilar launch');

  // The biosimilar is sold by a marketing partner, not the approval holder (e.g. Samsung
  // Bioepis' Hadlima sold by Organon): the application number is what links them.
  const partnerSold = andaListing({
    ndc: '44444-444', marketing_category: 'BLA', application_number: 'BLA761000', labeler_name: 'Partner Marketing LLC',
    package_description: '2 SYRINGE in 1 CARTON',
  });
  const launched = evaluateGenericAvailability(biologic, [biosimilarApproval], [brandBla, partnerSold], TODAY);
  assert.equal(launched.available, true);
});

test('strict: older BLA rows without an application number fall back to the approval holder selling it', () => {
  const biologic = { brand_name: 'Refmab', generic_name: 'examplimab', drug_type: 'biologic' };
  const biosimilarApproval = approval({
    source: 'purple_book', application_number: 'BLA761000', applicant: 'Biosim Pharma Inc.',
    te_code: null, biosimilar_status: 'biosimilar',
  });
  const legacy = (labeler) => andaListing({
    marketing_category: 'BLA', application_number: null, labeler_name: labeler, package_description: '1 SYRINGE in 1 CARTON',
  });
  assert.equal(evaluateGenericAvailability(biologic, [biosimilarApproval], [legacy('Originator Biotech')], TODAY).available, false);
  assert.equal(evaluateGenericAvailability(biologic, [biosimilarApproval], [legacy('Biosim Pharma, LLC')], TODAY).available, true);
});

test('strict: a listing that predates the generic approval is rejected as mismatched data', () => {
  const res = evaluateGenericAvailability(
    brandDrug, [approval({ approval_date: '2025-01-01' })], [andaListing({ marketing_start_date: '2023-06-01' })], TODAY);
  assert.equal(res.available, false);
  assert.match(res.commercial.reason, /predate/);
});

test('strict: a product whose marketing ended today is no longer sold', () => {
  const res = evaluateGenericAvailability(
    brandDrug, [approval()], [andaListing({ marketing_end_date: TODAY })], TODAY);
  assert.equal(res.available, false);
});

test('strict: one authorized-generic listing cannot prove both approval and sale', () => {
  const inferredApproval = approval({
    application_number: 'AUTH-GEN-55555-555', approval_date: '2025-02-01', applicant: 'AG Labs',
  });
  const agListing = andaListing({
    ndc: '55555-555', marketing_category: 'AUTHORIZED_GENERIC', labeler_name: 'AG Labs',
    marketing_start_date: '2025-02-01',
  });
  const alone = evaluateGenericAvailability(brandDrug, [inferredApproval], [agListing], TODAY);
  assert.equal(alone.available, false);
  assert.match(alone.commercial.reason, /NADAC/);

  const nadac = {
    source: 'cms_nadac', ndc: '55555-555', is_commercialized: 1, marketing_category: 'ANDA',
    package_description: 'LISINOPRIL 10 MG TABLET', nadac_per_unit: 0.05, nadac_effective_date: '2026-05-20',
  };
  const corroborated = evaluateGenericAvailability(brandDrug, [inferredApproval], [agListing, nadac], TODAY);
  assert.equal(corroborated.available, true);
});

async function checkUpdates(db, rxcui) {
  const app = createApp(db, { enableRateLimiter: false });
  const server = app.listen(0);
  try {
    await new Promise(r => server.once('listening', r));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/check-updates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rxcuis: [rxcui] }),
    });
    const body = await res.json();
    return body.drugs.find(d => d.rxcui === rxcui);
  } finally {
    server.close();
  }
}

test('strict: /api/check-updates ignores an approval with no date or a future date', async () => {
  const db = getDb(':memory:');
  initSchema(db);
  const drugId = db.prepare(`
    INSERT INTO drugs (rxcui, brand_name, generic_name, drug_type)
    VALUES ('990001', 'Zestoril', 'lisinopril', 'small_molecule')
  `).run().lastInsertRowid;
  db.prepare(`
    INSERT INTO generic_status (drug_id, source, application_number, approval_date, is_approved_generic)
    VALUES (?, 'orange_book', 'ANDA100001', NULL, 1), (?, 'orange_book', 'ANDA100002', '2099-01-01', 1)
  `).run(drugId, drugId);
  db.prepare(`
    INSERT INTO market_availability (drug_id, source, ndc, labeler_name, marketing_category, marketing_start_date, is_commercialized)
    VALUES (?, 'openfda_ndc', '11111-111', 'Generic Co', 'ANDA', '2024-03-01', 1)
  `).run(drugId);

  const drug = await checkUpdates(db, '990001');
  assert.equal(drug.has_approved_generic, false);
  assert.equal(drug.commercial_generic_available, false);
});

test("strict: /api/check-updates does not treat the brand biologic's own product as a biosimilar", async () => {
  const db = getDb(':memory:');
  initSchema(db);
  const drugId = db.prepare(`
    INSERT INTO drugs (rxcui, brand_name, generic_name, drug_type)
    VALUES ('990002', 'Refmab', 'examplimab', 'biologic')
  `).run().lastInsertRowid;
  db.prepare(`
    INSERT INTO generic_status (drug_id, source, application_number, applicant, approval_date, is_approved_generic, biosimilar_status)
    VALUES (?, 'purple_book', 'BLA761000', 'Biosim Pharma Inc.', '2024-01-01', 1, 'biosimilar')
  `).run(drugId);
  db.prepare(`
    INSERT INTO market_availability (drug_id, source, ndc, labeler_name, marketing_category, application_number, marketing_start_date, is_commercialized, package_description)
    VALUES (?, 'openfda_ndc', '77777-777', 'Originator Biotech', 'BLA', 'BLA125000', '2024-06-01', 1, '1 SYRINGE in 1 CARTON (77777-777-01)')
  `).run(drugId);

  const drug = await checkUpdates(db, '990002');
  assert.equal(drug.has_approved_generic, true);
  assert.equal(drug.commercial_generic_available, false);
});
