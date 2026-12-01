/**
 * Detection Rules & Signal Evaluators for Commercial Generic Launches
 */

/**
 * Evaluate Signal 1: Regulatory Approval
 * Check whether FDA has approved a generic ANDA (Orange Book) or biosimilar/interchangeable BLA (Purple Book)
 * 
 * @param {Array<object>} genericStatuses List of generic_status rows for a drug
 * @param {string} [asOfDate] Optional ISO date string (YYYY-MM-DD) for historical backtest
 * @returns {{ satisfied: boolean, signal: object|null }}
 */
function evaluateRegulatorySignal(genericStatuses, asOfDate) {
  const cutoff = asOfDate || new Date().toISOString().split('T')[0];

  // Filter for approved generics on or before the cutoff date
  const approved = genericStatuses.filter(gs => {
    if (!gs.is_approved_generic) return false;
    if (!gs.approval_date) return false;
    return gs.approval_date <= cutoff;
  });

  if (approved.length === 0) {
    return { satisfied: false, signal: null };
  }

  // Pick earliest approval among approved generics
  approved.sort((a, b) => a.approval_date.localeCompare(b.approval_date));
  const earliest = approved[0];

  return {
    satisfied: true,
    signal: {
      type: 'regulatory_approval',
      source: earliest.source,
      application_number: earliest.application_number,
      applicant: earliest.applicant,
      approval_date: earliest.approval_date,
      te_code: earliest.te_code || null,
      biosimilar_status: approved.find(a => a.biosimilar_status)?.biosimilar_status || null,
      total_approved_applications: approved.length,
      // Makers of approved biosimilars: a BLA product only counts as biosimilar if one of
      // these companies sells it (the reference brand is a BLA product too).
      biosimilar_applicants: [...new Set(approved.filter(a => a.biosimilar_status && a.applicant).map(a => a.applicant))],
      biosimilar_applications: [...new Set(approved.filter(a => a.biosimilar_status).map(a => applicationDigits(a.application_number)).filter(Boolean))],
      // True when every "approval" was inferred from an openFDA authorized-generic listing
      // (see live_feeds.js). Then that same listing can't also be the proof of sale.
      only_authorized_generic: approved.every(a => String(a.application_number || '').startsWith(AUTH_GEN_PREFIX)),
    }
  };
}

const AUTH_GEN_PREFIX = 'AUTH-GEN-';

/** Company name reduced to comparable words ("Amgen Inc." -> "amgen"). */
function normalizeCompany(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\b(inc|llc|ltd|corp|corporation|co|company|pharmaceuticals?|pharma|usa|us|lp|plc|gmbh|ag|sa|limited|holdings|labs?|laboratories)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "BLA761059" / "761059" -> "761059" so listings and approvals compare reliably. */
function applicationDigits(appNo) {
  const digits = String(appNo || '').replace(/\D/g, '');
  return digits || null;
}

function isSameCompany(a, b) {
  const x = normalizeCompany(a);
  const y = normalizeCompany(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);
}

const ER_MARKER_REGEX = /\b(ER|XR|XL|SR|CR|LA|CD|ER24|EXTENDED|SUSTAINED|CONTROLLED|PROLONGED|24HR|12HR)\b/i;
const DR_MARKER_REGEX = /\b(DR|EC|DELAYED|ENTERIC)\b/i;
const INSULIN_CONC_300_REGEX = /\b(U300|300\s*(?:UNIT(?:S)?|UNT)(?:\s*\/\s*ML)?)\b/i;
const INSULIN_CONC_200_REGEX = /\b(U200|200\s*(?:UNIT(?:S)?|UNT)(?:\s*\/\s*ML)?)\b/i;
const INSULIN_CONC_100_REGEX = /\b(U100|100\s*(?:UNIT(?:S)?|UNT)(?:\s*\/\s*ML)?)\b/i;
const INHALED_INSULIN_REGEX = /\b(AFREZZA|INHALATION|INHALED|INHALER)\b/i;

/**
 * Unified form-aware & concentration-aware evidence filter shared by ingestion (live_feeds.js),
 * availability checks (evaluateGenericAvailability), and matched savings (calculateMatchedSavings).
 *
 * Enforces:
 *  - Inhaled insulin (e.g. Afrezza) never matches injectable insulins.
 *  - Insulin concentration (U100 vs U200 vs U300) must agree when specified on both sides.
 *  - Release type (ER vs IR) must agree when the drug is explicitly extended-release or IR-only.
 */
function matchesDrugFormAndConcentration(description, drug, options = {}) {
  if (!drug || !description) return true;
  const desc = String(description).trim();
  if (!desc) return true;

  const brand = String(drug.brand_name || '');
  const generic = String(drug.generic_name || '').toLowerCase();
  const dosageForm = String(drug.dosage_form || '');
  const strength = String(drug.strength || '');

  // 1. Insulin route & concentration checks
  if (generic.includes('insulin')) {
    const drugIsInhaled = /inhal/i.test(dosageForm) || /afrezza/i.test(brand);
    const candIsInhaled = INHALED_INSULIN_REGEX.test(desc);
    if (!drugIsInhaled && candIsInhaled) return false;
    if (drugIsInhaled && !candIsInhaled) return false;

    const expHas100 = INSULIN_CONC_100_REGEX.test(strength);
    const expHas200 = INSULIN_CONC_200_REGEX.test(strength);
    const expHas300 = INSULIN_CONC_300_REGEX.test(strength);
    if (expHas100 || expHas200 || expHas300) {
      const cand300 = INSULIN_CONC_300_REGEX.test(desc);
      const cand200 = INSULIN_CONC_200_REGEX.test(desc);
      const cand100 = INSULIN_CONC_100_REGEX.test(desc);
      if (cand300 && !expHas300) return false;
      if (cand200 && !expHas200) return false;
      if (cand100 && !expHas100) return false;
    }
  }

  // 2. Release-type check: ER, DR, and IR are three distinct classes (never interchangeable)
  const drugIsEr =
    ER_MARKER_REGEX.test(brand) ||
    /\b(EXTENDED|SUSTAINED|CONTROLLED|PROLONGED)\s+RELEASE\b/i.test(dosageForm);
  const drugIsDr =
    !drugIsEr &&
    (DR_MARKER_REGEX.test(brand) || /\b(DELAYED|ENTERIC)\b/i.test(dosageForm));
  const drugIsOdt = /\b(DISINTEGRATING|ODT|SOLUTAB)\b/i.test(`${brand} ${dosageForm}`);
  const drugIsIrSolid =
    !drugIsEr &&
    !drugIsDr &&
    !drugIsOdt &&
    /\b(TABLET|CAPSULE)\b/i.test(dosageForm);

  const candIsEr = ER_MARKER_REGEX.test(desc);
  const candIsDr = !candIsEr && DR_MARKER_REGEX.test(desc);

  // Unmarked own-brand CMS NADAC rows (e.g. "CYMBALTA 20 MG CAPSULE (Brand)",
  // "JORNAY PM 40 MG CAPSULE (Brand)", "KAPSPARGO SPRINKLE 50 MG CAP (Brand)")
  // often omit DR/ER in CMS's description. Keep them when the description starts
  // with the drug's own brand name and carries no conflicting ER/DR marker, while
  // still rejecting explicit wrong-release brand variants (DEPAKOTE ER, AMBIEN CR)
  // and IR sibling brands (FOCALIN 10 MG for Focalin XR).
  const brandBase = brand.replace(/\b(extended[\s-]release|delayed[\s-]release)\b/gi, '').trim().toUpperCase();
  const isBrandRow = Boolean(options.isBrandRow || /\(BRAND\)/i.test(desc));
  const isUnmarkedOwnBrand = Boolean(
    isBrandRow &&
    brandBase &&
    !candIsEr &&
    !candIsDr &&
    desc.toUpperCase().startsWith(`${brandBase} `)
  );

  if (drugIsEr && !candIsEr && !isUnmarkedOwnBrand) return false;
  if (drugIsDr && !candIsDr && !isUnmarkedOwnBrand) return false;
  if (drugIsIrSolid && (candIsEr || candIsDr)) return false;

  return true;
}

/**
 * Evaluate Signal 2: Market Commercialization & Distribution
 * Requires evidence that a generic product is actually sold, not just approved or listed:
 *  - the row is a generic (ANDA / authorized generic / biosimilar BLA sold by an approved
 *    biosimilar maker / CMS NADAC generic pharmacy price), never the brand;
 *  - it started on or before the cutoff and hasn't ended;
 *  - it started on or after the earliest generic approval (earlier means mismatched data);
 *  - when the only approval was inferred from an authorized-generic listing, an independent
 *    CMS NADAC pharmacy price is also required, so one record can't satisfy both signals.
 *
 * @param {Array<object>} marketRows List of market_availability rows for a drug
 * @param {object|null} regulatorySignal Signal 1 details if available
 * @param {string} [asOfDate] Optional ISO date string (YYYY-MM-DD)
 * @param {object} [context]
 * @param {string|null} [context.brandName] Used to spot brand rows by product name
 * @returns {{ satisfied: boolean, signal: object|null, reason?: string }}
 */
function evaluateCommercialSignal(marketRows, regulatorySignal, asOfDate, context = {}) {
  const cutoff = asOfDate || new Date().toISOString().split('T')[0];
  const brandName = context.brandName || null;
  const biosimilarMakers = regulatorySignal?.biosimilar_applicants || [];
  const biosimilarApplications = regulatorySignal?.biosimilar_applications || [];

  const isGenericRow = (m) => {
    if (!m.is_commercialized) return false;
    if (isBrandMarketRow(m, brandName)) return false;
    if (m.marketing_category === 'BLA') {
      // The reference biologic is a BLA product too. Count a BLA product only when it is
      // sold under an approved biosimilar's application (the seller is often a partner,
      // e.g. Samsung Bioepis' Hadlima is sold by Organon, and co-branded reference
      // products are sold under the brand's application).
      if (!regulatorySignal?.biosimilar_status) return false;
      const listedApp = applicationDigits(m.application_number);
      if (listedApp) return biosimilarApplications.includes(listedApp);
      // Rows saved before application numbers were stored: fall back to the approval
      // holder selling it directly. Re-running ingestion fills in the number.
      return biosimilarMakers.some(maker => isSameCompany(maker, m.labeler_name));
    }
    return m.marketing_category === 'ANDA' ||
      m.marketing_category === 'AUTHORIZED_GENERIC' ||
      m.source === 'cms_nadac';
  };

  const earliestApproval = regulatorySignal?.approval_date || null;
  const drugContext = context.drug || null;
  let rejectedBeforeApproval = 0;

  const activeGenerics = marketRows.filter(m => {
    if (!isGenericRow(m)) return false;
    if (drugContext && m.package_description && !matchesDrugFormAndConcentration(m.package_description, drugContext)) {
      return false;
    }
    const marketDate = m.marketing_start_date || m.nadac_effective_date;
    if (!marketDate) return false;
    if (marketDate > cutoff) return false;
    // Ended on or before the cutoff: no longer sold
    if (m.marketing_end_date && m.marketing_end_date <= cutoff) return false;
    if (earliestApproval && marketDate < earliestApproval) {
      rejectedBeforeApproval++;
      return false;
    }
    return true;
  });

  if (activeGenerics.length === 0) {
    return {
      satisfied: false,
      signal: null,
      reason: rejectedBeforeApproval > 0
        ? `${rejectedBeforeApproval} generic listing(s) predate the earliest generic approval (mismatched data)`
        : 'no generic product observed on the market',
    };
  }

  const hasNadacGeneric = activeGenerics.some(g => g.source === 'cms_nadac');
  if (regulatorySignal?.only_authorized_generic && !hasNadacGeneric) {
    return {
      satisfied: false,
      signal: null,
      reason: 'authorized-generic listing is the only evidence; needs independent CMS NADAC pharmacy pricing',
    };
  }

  // Find earliest commercial date and available pricing on or before cutoff
  let earliestCommercialDate = null;
  let firstNdc = null;
  let latestNadacPrice = null;
  let latestNadacDate = null;
  let pricingUnit = null;

  for (const item of activeGenerics) {
    const d = item.marketing_start_date || item.nadac_effective_date;
    if (!earliestCommercialDate || d < earliestCommercialDate) {
      earliestCommercialDate = d;
      firstNdc = item.ndc;
    }
    if (item.nadac_per_unit && item.nadac_effective_date && item.nadac_effective_date <= cutoff &&
        (!latestNadacDate || item.nadac_effective_date > latestNadacDate)) {
      latestNadacPrice = item.nadac_per_unit;
      latestNadacDate = item.nadac_effective_date;
      pricingUnit = item.pricing_unit;
    }
  }

  return {
    satisfied: true,
    signal: {
      type: 'commercial_distribution',
      earliest_commercial_date: earliestCommercialDate,
      first_commercial_ndc: firstNdc,
      nadac_per_unit: latestNadacPrice,
      pricing_unit: pricingUnit,
      sources: [...new Set(activeGenerics.map(g => g.source))],
      active_generic_ndcs_count: activeGenerics.length,
      distinct_labelers: new Set(activeGenerics.map(g => normalizeCompany(g.labeler_name)).filter(Boolean)).size,
      rejected_before_approval: rejectedBeforeApproval,
    }
  };
}

/**
 * Brand name usable for spotting brand rows by product name, or null when it isn't a real
 * brand (e.g. brand_name "Metformin" for a generic entry would make every generic row look
 * like a brand row).
 */
function distinctBrandName(drug) {
  const brand = String(drug?.brand_name || '').trim().toLowerCase();
  const generic = String(drug?.generic_name || '').trim().toLowerCase();
  if (!brand || brand.length < 3) return null;
  if (generic && (generic.startsWith(brand) || brand.startsWith(generic))) return null;
  return brand;
}

/**
 * The single definition of "a generic is available" used by the app (check-updates), the
 * public medication pages and launch alerts, so they can never disagree.
 *
 * @param {object} drug drugs row (brand_name, drug_type)
 * @param {Array<object>} genericStatuses generic_status rows
 * @param {Array<object>} marketRows market_availability rows
 * @param {string} [asOfDate] YYYY-MM-DD
 */
function evaluateGenericAvailability(drug, genericStatuses, marketRows, asOfDate) {
  const regulatory = evaluateRegulatorySignal(genericStatuses || [], asOfDate);
  const commercial = evaluateCommercialSignal(marketRows || [], regulatory.signal, asOfDate, {
    brandName: distinctBrandName(drug),
    drug,
  });
  return {
    approved: regulatory.satisfied,
    available: regulatory.satisfied && commercial.satisfied,
    regulatory,
    commercial,
  };
}

/**
 * Shared brand-row classifier for NADAC / NDC market rows.
 * @param {object} m market_availability row
 * @param {string|null} [brandName]
 */
function isBrandMarketRow(m, brandName = null) {
  const desc = (m.package_description || '').toLowerCase();
  const labeler = (m.labeler_name || '').toLowerCase();
  const brandLower = brandName ? String(brandName).toLowerCase() : null;
  return m.marketing_category === 'NDA' ||
    desc.includes('(brand)') ||
    labeler.includes('brand') ||
    Boolean(brandLower && desc.startsWith(brandLower));
}

/**
 * Extract a comparable strength + form key from a NADAC / NDC package description,
 * e.g. "LIPITOR 10 MG TABLET (Brand)" and "ATORVASTATIN CALCIUM 10 MG TABLET" -> "10mg|tab".
 * Returns null when no strength can be parsed (such rows are never compared).
 * @param {string} description
 */
function strengthFormKey(description) {
  const desc = String(description || '')
    .toUpperCase()
    .replace(/\(BRAND\)/g, ' ')
    .replace(/\bU(100|200|300)\b/g, '$1 UNIT/ML');
  const m = desc.match(/(\d+(?:\.\d+)?)\s*(MG|MCG|UNIT|UNITS|%|G)\b(\s*\/\s*(\d+(?:\.\d+)?)?\s*(ML|ACTUAT|G))?/);
  if (!m) return null;
  let value = Number.parseFloat(m[1]);
  let unit = m[2];
  if (unit === 'MCG') { value = value / 1000; unit = 'MG'; }
  if (unit === 'UNITS') unit = 'UNIT';
  const per = m[3] ? `/${m[4] || '1'}${m[5]}` : '';
  let form = /\b(ER|XR|XL|SR|CR|ER24|EXTENDED|24HR|12HR)\b/.test(desc)
    ? 'er-'
    : (DR_MARKER_REGEX.test(desc) ? 'dr-' : '');
  if (/TABLET|\bTAB\b/.test(desc)) form += 'tab';
  else if (/CAPSULE|\bCAP\b/.test(desc)) form += 'cap';
  else if (/SOLUTION|SUSP|SYRUP|ELIXIR/.test(desc)) form += 'liq';
  else if (/INHAL|AEROSOL|DISKUS|ELLIPTA|HANDIHALER|RESPIMAT/.test(desc)) form += 'inh';
  else if (/\b(VIAL|VL)\b/.test(desc)) form += 'inj-vial';
  else if (/\b(PEN|KWIKPEN|KWKPN|FLEXPEN|FLEXTOUCH|SOLOSTAR|AUTOINJ|AUTOINJECTOR)\b/.test(desc)) form += 'inj-pen';
  else if (/\b(CARTRIDGE|PENFILL)\b/.test(desc)) form += 'inj-cartridge';
  else if (/\b(SYRINGE|SYR)\b/.test(desc)) form += 'inj-syringe';
  else if (/INJ/.test(desc)) form += 'inj';
  else form += 'other';
  return `${Number(value.toFixed(6))}${unit}${per}|${form}`;
}

/**
 * Strength-matched brand vs generic NADAC comparison.
 * Only compares brand and generic rows that share the SAME strength, dosage form and
 * NADAC pricing unit, so e.g. a 80 mg brand tablet is never compared against a 10 mg generic.
 * When several strengths match, the most conservative (lowest) savings figure is reported.
 *
 * @param {Array<object>} marketRows
 * @param {object} [options]
 * @param {string|null} [options.brandName]
 * @param {(row: object) => boolean} [options.isBrand] custom brand classifier
 * @param {(row: object) => boolean} [options.isGeneric] custom generic classifier
 * @returns {{ brandPrice: number|null, genericPrice: number|null, savingsPct: number|null, matchedKey: string|null, priceAnomaly: boolean }}
 */
function calculateMatchedSavings(marketRows, options = {}) {
  const opts = typeof options === 'string' ? { brandName: options } : (options || {});
  const isBrand = opts.isBrand || ((m) => isBrandMarketRow(m, opts.brandName || opts.drug?.brand_name || null));
  const isGeneric = opts.isGeneric || ((m) => !isBrand(m));
  const priced = (marketRows || []).filter(m =>
    Number(m.nadac_per_unit) > 0 &&
    (!opts.drug || matchesDrugFormAndConcentration(m.package_description, opts.drug))
  );

  const brandByKey = new Map();
  const genericByKey = new Map();
  for (const m of priced) {
    const key = strengthFormKey(m.package_description);
    if (!key) continue;
    const fullKey = `${key}|${(m.pricing_unit || 'EA').toUpperCase()}`;
    const price = Number(m.nadac_per_unit);
    const target = isBrand(m) ? brandByKey : (isGeneric(m) ? genericByKey : null);
    if (!target) continue;
    // Keep the lowest observed price per strength (most representative pharmacy acquisition cost)
    if (!target.has(fullKey) || price < target.get(fullKey)) target.set(fullKey, price);
  }

  let best = null;
  for (const [key, brandPrice] of brandByKey) {
    const genericPrice = genericByKey.get(key);
    if (genericPrice === undefined || brandPrice <= 0) continue;
    const pct = ((brandPrice - genericPrice) / brandPrice) * 100;
    if (best === null || pct < best.pct) best = { key, brandPrice, genericPrice, pct };
  }

  if (!best) {
    return { brandPrice: null, genericPrice: null, savingsPct: null, matchedKey: null, priceAnomaly: false };
  }
  return {
    brandPrice: best.brandPrice,
    genericPrice: best.genericPrice,
    savingsPct: Math.max(0, Number(best.pct.toFixed(1))),
    matchedKey: best.key,
    priceAnomaly: best.genericPrice > best.brandPrice,
  };
}

/**
 * Calculate Brand vs Generic Savings Percentage (strength-matched).
 * @param {Array<object>} marketRows
 * @param {number|null} genericPrice Kept for backwards compatibility; matched generic price is used instead.
 * @returns {{ brandPrice: number|null, savingsPct: number|null, priceAnomaly: boolean }}
 */
function calculateSavings(marketRows, genericPrice) {
  if (!genericPrice || genericPrice <= 0) return { brandPrice: null, savingsPct: null, priceAnomaly: false };
  const matched = calculateMatchedSavings(marketRows);
  return {
    brandPrice: matched.brandPrice,
    savingsPct: matched.savingsPct,
    priceAnomaly: matched.priceAnomaly,
  };
}

/**
 * Evaluate pharmacist auto-substitution eligibility based on FDA Orange Book TE codes
 * and FDA Purple Book interchangeable biologic designations.
 *
 * @param {Array<object>} genericStatuses
 * @param {string} drugType 'small_molecule' | 'biologic'
 * @returns {{ substitution_status: string, te_code: string|null, biosimilar_status: string|null }}
 */
function evaluateSubstitutionStatus(genericStatuses, drugType = 'small_molecule') {
  const approved = (genericStatuses || []).filter(gs => gs.is_approved_generic);
  if (approved.length === 0) {
    return { substitution_status: 'brand_only', te_code: null, biosimilar_status: null };
  }

  if (drugType === 'biologic') {
    const interchangeable = approved.find(gs => gs.biosimilar_status === 'interchangeable');
    if (interchangeable) {
      return {
        substitution_status: 'auto_substitutable',
        te_code: null,
        biosimilar_status: 'interchangeable'
      };
    }
    return {
      substitution_status: 'doctor_prescription_required',
      te_code: null,
      biosimilar_status: approved[0].biosimilar_status || 'biosimilar'
    };
  }

  // Small molecule: FDA Orange Book 'A'-rated (AB, AA, AP, etc.) is therapeutically equivalent
  const aRated = approved.find(gs => gs.te_code && gs.te_code.toUpperCase().startsWith('A'));
  if (aRated) {
    return {
      substitution_status: 'auto_substitutable',
      te_code: aRated.te_code.toUpperCase(),
      biosimilar_status: null
    };
  }

  return {
    substitution_status: 'doctor_prescription_required',
    te_code: approved[0].te_code ? approved[0].te_code.toUpperCase() : null,
    biosimilar_status: null
  };
}

module.exports = {
  matchesDrugFormAndConcentration,
  evaluateRegulatorySignal,
  evaluateCommercialSignal,
  evaluateGenericAvailability,
  distinctBrandName,
  isSameCompany,
  calculateSavings,
  calculateMatchedSavings,
  strengthFormKey,
  isBrandMarketRow,
  evaluateSubstitutionStatus
};
