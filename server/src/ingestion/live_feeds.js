/**
 * Live Multi-Source Government Cross-Reference Ingestion Engine
 *
 * 100% Free, Zero-Subscription Official U.S. Government APIs:
 *   1. NLM RxNav / RxNorm REST API (canonical RXCUI, strengths, dosage forms)
 *   2. OpenFDA Drugs@FDA API (FDA Orange Book ANDA / BLA approvals & TE codes)
 *   3. OpenFDA NDC Directory API (finished commercial NDCs, start/end dates)
 *   4. CMS Medicaid NADAC Open Data API (live pharmacy acquisition prices, B vs G)
 *   5. OpenFDA Drug Shortages API (live active FDA shortages)
 *   6. NLM DailyMed SPL API (active published FDA product labeling verification)
 */

const { recordIngestionRun } = require('./index');
const { prepareDrugByRxcuiLookup, repointDrugRxcui } = require('../db');
const { matchesDrugFormAndConcentration } = require('../detector/rules');

const FETCH_TIMEOUT_MS = 12000;
let cachedNadacDatasetId = null;
let cachedNadacDatasetFetchedAt = 0;
const NADAC_DATASET_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (auto-rolls over on new calendar year)

async function fetchJsonSafe(url) {
  try {
    let targetUrl = url;
    const fdaKey = (process.env.OPENFDA_API_KEY || '').trim();
    if (fdaKey && targetUrl.startsWith('https://api.fda.gov/')) {
      const sep = targetUrl.includes('?') ? '&' : '?';
      targetUrl = `${targetUrl}${sep}api_key=${encodeURIComponent(fdaKey)}`;
    }
    const res = await fetch(targetUrl, {
      headers: { 'User-Agent': 'RxSavingsWatch/1.0 (https://dangling-dice-studios.com)' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  }
}

function formatFdaDate(raw) {
  if (!raw) return null;
  const str = String(raw).trim();
  // Handle MM/DD/YYYY (used by OpenFDA Drug Shortages initial_posting_date)
  const usMatch = str.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (usMatch) {
    return `${usMatch[3]}-${usMatch[1]}-${usMatch[2]}`;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
    return str.slice(0, 10);
  }
  const s = str.replace(/[^0-9]/g, '');
  if (s.length === 8) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  return null;
}

const SALT_SUFFIX_REGEX = /\b(hydrochloride|hcl|dihydrochloride|sodium|potassium|calcium|magnesium|mesylate|besylate|tartrate|bitartrate|succinate|fumarate|hemifumarate|maleate|citrate|acetate|phosphate|sulfate|bisulfate|bromide|chloride|dimesylate|monohydrate|dihydrate|trihydrate|anhydrous|tromethamine|olamine|propionate|valerate|oxalate|hydrobromide|hbr|dipropionate|acetonide|saccharate|aspartate|gluconate|lactate|nitrate|oxide|benzoate|pamoate|stearate|tosylate|xinafoate|furoate|malate|carbonate|bicarbonate|erbumine|medoxomil|cilexetil|pivoxil|k\b|na\b)\b/gi;
// NOTE: "disoproxil" and "alafenamide" are intentionally NOT stripped: tenofovir disoproxil (TDF)
// and tenofovir alafenamide (TAF) are clinically distinct, non-substitutable prodrugs.

/**
 * Normalize an active ingredient string to its base chemical moiety (salt-stripped, lowercase).
 */
function normalizeIngredientName(name) {
  if (!name) return '';
  const cleaned = String(name)
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9\s\-]/g, ' ')
    .replace(SALT_SUFFIX_REGEX, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || String(name).toLowerCase().trim();
}

/**
 * Parse a generic name string or ingredient array into a sorted, deduplicated list of base moieties.
 */
function parseExpectedIngredients(genericNameOrList) {
  if (!genericNameOrList) return [];
  const rawParts = Array.isArray(genericNameOrList)
    ? genericNameOrList
    : String(genericNameOrList).split(/\s*(?:,|;|\/|\band\b|\bwith\b)\s*/i);

  const normalized = rawParts
    .map(p => normalizeIngredientName(p))
    .filter(Boolean);

  return [...new Set(normalized)].sort();
}

function isMixedAmphetamineSet(baseNames) {
  // Mixed-salt products (Adderall / Mydayis) contain BOTH amphetamine and dextroamphetamine.
  // A single-moiety product (Dexedrine = dextroamphetamine only, Evekeo = amphetamine only)
  // must never be treated as equivalent to a mixed-salt product.
  if (!Array.isArray(baseNames) || baseNames.length === 0) return false;
  if (!baseNames.every(n => n.includes('amphetamine'))) return false;
  const hasDextro = baseNames.some(n => n.startsWith('dextroamphetamine'));
  const hasRacemic = baseNames.some(n => n.startsWith('amphetamine') || n.startsWith('levoamphetamine'));
  return hasDextro && hasRacemic;
}

/**
 * Verify that two single normalized ingredient names refer to the same active moiety.
 */
function ingredientTokensMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  // First-word match is only safe when one side is a bare single-word moiety
  // (e.g. "tamsulosin" vs "tamsulosin xyz"). Two multi-word names that merely share a
  // first word are distinct drugs (insulin glargine vs insulin lispro,
  // tenofovir alafenamide vs tenofovir disoproxil).
  const aTokens = a.split(/[\s\-]+/).filter(Boolean);
  const bTokens = b.split(/[\s\-]+/).filter(Boolean);
  if (aTokens.length > 1 && bTokens.length > 1) return false;
  return aTokens[0].length >= 5 && aTokens[0] === bTokens[0];
}

/**
 * Clinical Accuracy Invariant:
 * Strictly verify that a candidate product's active ingredient list has the EXACT SAME
 * ingredient count AND matching active moieties as the expected drug formulation.
 * Prevents single-ingredient brands (e.g. Flomax = tamsulosin, Glucophage = metformin)
 * from ever colliding with multi-ingredient combos (e.g. Jalyn = dutasteride/tamsulosin,
 * Janumet = sitagliptin/metformin), and vice versa.
 */
function matchesExpectedIngredients(candidateIngredients, expectedBaseIngredients) {
  const expected = Array.isArray(expectedBaseIngredients)
    ? expectedBaseIngredients.map(normalizeIngredientName).filter(Boolean)
    : parseExpectedIngredients(expectedBaseIngredients);
  if (expected.length === 0) return true;

  if (!Array.isArray(candidateIngredients) || candidateIngredients.length === 0) {
    return false;
  }

  const candidateRaw = candidateIngredients
    .map(item => (typeof item === 'string' ? item : item?.name || ''))
    .filter(Boolean);
  const candidateBases = [...new Set(candidateRaw.map(normalizeIngredientName).filter(Boolean))].sort();
  if (candidateBases.length === 0) return false;

  // Mixed-salt amphetamine formulations (e.g. Adderall XR / Mydayis) list 4 amphetamine salts
  // that map to 1-2 RxNorm base ingredients (amphetamine / dextroamphetamine).
  if (isMixedAmphetamineSet(expected) && isMixedAmphetamineSet(candidateBases)) {
    return true;
  }

  // Exact active ingredient count MUST match (1 !== 2!)
  if (candidateBases.length !== expected.length) {
    return false;
  }

  // Bijective 1-to-1 ingredient match
  const used = new Set();
  for (const exp of expected) {
    const idx = candidateBases.findIndex((cand, i) => !used.has(i) && ingredientTokensMatch(exp, cand));
    if (idx === -1) return false;
    used.add(idx);
  }
  return true;
}

/**
 * Detect whether an RxNorm concept name (SBD/SCD/BPCK/GPCK) represents a multi-ingredient product.
 * RxNorm separates distinct active ingredients with " / " (spaces around slash),
 * whereas single-ingredient concentrations use "MG/ML" or "MG/0.8 ML" (no space before slash).
 */
function isMultiIngredientRxNormName(name) {
  return /\s\/\s/.test(String(name || ''));
}

/**
 * Extract the bracketed brand name from an RxNorm SBD name, e.g. "... [Flomax]" -> "flomax".
 */
function extractRxNormBrand(name) {
  const m = String(name || '').match(/\[([^\]]+)\]\s*$/);
  return m ? m[1].trim().toLowerCase() : null;
}

const RXNORM_ER_CONCEPT_REGEX = /\b(extended release|sustained release|controlled release|24 hr|16 hr|12 hr)\b/i;
const RXNORM_DR_CONCEPT_REGEX = /\b(delayed release|enteric coated)\b/i;
const RXNORM_ODT_CONCEPT_REGEX = /\b(disintegrating oral tablet|orally disintegrating|odt)\b/i;
const BRAND_ER_REQUEST_REGEX = /\b(xr|er|cr|xl|la|sr|cd|extended|sustained|controlled|24hr)\b/i;
const BRAND_DR_REQUEST_REGEX = /\b(dr|ec|delayed|enteric)\b/i;
const BRAND_ODT_REQUEST_REGEX = /\b(odt|solutab|disintegrating)\b/i;
// "Protonix I.V.", "... Injection", "... Intravenous": the facility-administered injectable product
const BRAND_INJECTION_REQUEST_REGEX = /(^|\s)(i\.v\.?|iv|injection|intravenous)(?=\s|$)/i;

function extractRxNormDosageForm(fullName) {
  if (!fullName) return null;
  if (RXNORM_ODT_CONCEPT_REGEX.test(fullName)) {
    return 'orally disintegrating tablet';
  }
  const m = String(fullName).match(
    /\b(Extended Release Oral Capsule|Extended Release Oral Tablet|Delayed Release Oral Capsule|Delayed Release Oral Tablet|Metered Dose Inhaler|Dry Powder Inhaler|Inhalation Powder|Injectable Solution|Subcutaneous Solution|Ophthalmic Solution|Auto-Injector|Pen Injector|Prefilled Syringe|Injection|Oral Tablet|Oral Capsule)\b/i
  );
  return m ? m[1].toLowerCase() : null;
}

/**
 * Strength from an RxNorm concept name. A concentration ("100 UNT/ML", "0.68 MG/ML",
 * "0.09 MG/ACTUAT") wins over a leading package quantity: "3 ML insulin lispro 100 UNT/ML Pen
 * Injector" is "100 unt/ml", not "3 ml" (insulin NADAC matching keys off the concentration).
 */
function extractRxNormStrength(fullName) {
  const name = String(fullName || '');
  const conc = name.match(/\b(\d+(?:\.\d+)?\s*(?:MG|MCG|G|UNT|%)\s*\/\s*(?:\d+(?:\.\d+)?\s*)?(?:ML|MG|ACTUAT))\b/i);
  if (conc) return conc[1].toLowerCase();
  const m = name.match(/\b(\d+(?:\.\d+)?\s*(?:MG|MCG|ML|G|%|UNT)(?:\s*\/\s*\d+(?:\.\d+)?\s*(?:ML|MG|ACTUAT))?)\b/i);
  return m ? m[1].toLowerCase() : null;
}

function resolveCanonicalDosageForm(rxConcept, fallbackDosageForm = null) {
  return rxConcept?.dosage_form || fallbackDosageForm || null;
}

/**
 * Filter an RxNorm conceptProperties list by exact brand (when provided), release class
 * (ER vs DR vs ODT vs IR — never interchangeable), sprinkle vs standard form, and exact
 * ingredient multiplicity, with deterministic ordering so repeated runs never flip forms.
 */
function filterRxNormConcepts(concepts, { brandName = null, expectedIngredients = [] } = {}) {
  if (!Array.isArray(concepts) || concepts.length === 0) return [];
  const expected = parseExpectedIngredients(expectedIngredients);
  const expectedIsMixedAmp = isMixedAmphetamineSet(expected);
  const expectedIsCombo = expected.length > 1 && !expectedIsMixedAmp;
  const brandLower = brandName ? brandName.trim().toLowerCase() : null;
  const brandBaseLower = brandLower
    ? brandLower
      .replace(/\b(sprinkle|solutab|odt|disintegrating|er|xr|cr|xl|la|sr|cd)\b/gi, '')
      .replace(BRAND_INJECTION_REQUEST_REGEX, ' ')
      .replace(/\s+/g, ' ').trim()
    : null;
  const requestedOdt = Boolean(brandName && BRAND_ODT_REQUEST_REGEX.test(brandName));
  const requestedSprinkle = Boolean(brandName && /\bsprinkle\b/i.test(brandName));
  // "CD" brands are always capsules (Cardizem CD vs the Cardizem LA tablet, Metadate CD). RxNorm
  // brackets both Cardizem CD and LA as [Cardizem], so without this the ER tie broke to the LA tablet.
  // "LA" is NOT mapped: Cardizem LA is a tablet but Ritalin LA is a capsule.
  const requestedCapsule = requestedSprinkle || Boolean(brandName && /\bcd\b/i.test(brandName));
  // "HFA" = hydrofluoroalkane-propelled metered dose inhaler. RxNav brackets ProAir HFA (MDI) and
  // ProAir RespiClick/Digihaler (2 DPIs) all as [ProAir], so the majority sort picked a DPI.
  const requestedMdi = Boolean(brandName && /\bhfa\b/i.test(brandName));
  const requestedInjection = Boolean(brandName && BRAND_INJECTION_REQUEST_REGEX.test(brandName));
  // RxNorm names connected inhalers "Sensor ..." (ProAir Digihaler = Sensor DPI; RespiClick = plain DPI)
  const requestedSensor = Boolean(brandName && /\bdigihaler\b/i.test(brandName));
  // Rank: named retail forms (tablet, capsule, auto-injector, pen, inhaler...) > unrecognized >
  // bare "Injection" (usually a facility-administered vial) unless an injection was requested.
  // "prefilled syringe" is recognized (so a drug whose best concept is one, e.g. Stelara, gets a
  // dosage_form matching its rxcui) but ranks with unrecognized forms: it never outranks an
  // auto-injector/pen/solution, so Humira, Cosentyx, Dupixent, Aimovig and Enbrel keep their picks.
  const formRank = (f) => (!f || f === 'prefilled syringe' ? 1 : f === 'injection' ? 0 : 2);
  const requestedEr = Boolean(brandName && BRAND_ER_REQUEST_REGEX.test(brandName));
  const requestedDr = Boolean(!requestedEr && brandName && BRAND_DR_REQUEST_REGEX.test(brandName));

  const stabilizeOrder = (list) => {
    if (list.length <= 1) return list;
    let working = list;
    if (requestedCapsule) {
      const caps = working.filter(p => /\bcapsule\b/i.test(p.name || ''));
      if (caps.length > 0) working = caps;
    }
    if (requestedMdi) {
      const mdis = working.filter(p => /\bmetered dose inhaler\b/i.test(p.name || ''));
      if (mdis.length > 0) working = mdis;
    }
    if (requestedSensor) {
      const sensors = working.filter(p => /\bsensor\b/i.test(p.name || ''));
      if (sensors.length > 0) working = sensors;
    }
    // When both oral tablets and oral capsules are present (e.g. Depakote's 3 DR Tablets vs
    // 1 Sprinkle DR Capsule), prefer the majority oral solid form; for unbranded generics,
    // never let injectable/auto-injector variants outrank oral tablets on frequency alone.
    const formCounts = new Map();
    for (const p of working) {
      const f = extractRxNormDosageForm(p.name);
      if (f) formCounts.set(f, (formCounts.get(f) || 0) + 1);
    }
    const isOralSolid = (f) => Boolean(f && /\b(tablet|capsule)\b/i.test(f));
    const hasOralSolid = [...formCounts.keys()].some(isOralSolid);
    return [...working].sort((a, b) => {
      const fa = extractRxNormDosageForm(a.name);
      const fb = extractRxNormDosageForm(b.name);
      const rankDiff = formRank(fb) - formRank(fa);
      if (rankDiff !== 0) return rankDiff;
      // For unbranded generic lookups (e.g. methotrexate), prefer oral solids over injectables
      if (!brandLower && hasOralSolid) {
        const oralA = isOralSolid(fa) ? 1 : 0;
        const oralB = isOralSolid(fb) ? 1 : 0;
        if (oralB !== oralA) return oralB - oralA;
      }
      const countDiff = (formCounts.get(fb) || 0) - (formCounts.get(fa) || 0);
      if (countDiff !== 0) return countDiff;
      // Insulins: U-100 is the standard concentration; U-200/U-300/U-500 are specialty products.
      // The concept's strength seeds drugs.strength, which gates NADAC insulin concentration matching.
      const u100A = /\b100 UNT\/ML\b/i.test(a.name || '') ? 1 : 0;
      const u100B = /\b100 UNT\/ML\b/i.test(b.name || '') ? 1 : 0;
      if (u100B !== u100A) return u100B - u100A;
      return Number(a.rxcui || 0) - Number(b.rxcui || 0);
    });
  };

  const preferRelease = (list) => {
    if (list.length <= 1) return list;
    if (requestedInjection) {
      const injOnly = list.filter(p => /\b(injection|injectable)\b/i.test(p.name || ''));
      return stabilizeOrder(injOnly.length > 0 ? injOnly : list);
    }
    if (requestedOdt) {
      const odtOnly = list.filter(p => RXNORM_ODT_CONCEPT_REGEX.test(p.name || ''));
      return stabilizeOrder(odtOnly.length > 0 ? odtOnly : list);
    }
    if (requestedEr) {
      const erOnly = list.filter(p => RXNORM_ER_CONCEPT_REGEX.test(p.name || ''));
      return stabilizeOrder(erOnly.length > 0 ? erOnly : list);
    }
    if (requestedDr) {
      const drOnly = list.filter(p => RXNORM_DR_CONCEPT_REGEX.test(p.name || '') && !RXNORM_ER_CONCEPT_REGEX.test(p.name || ''));
      return stabilizeOrder(drOnly.length > 0 ? drOnly : list);
    }
    // Plain request (no ER/DR/ODT suffix): prefer standard IR first (excluding ODT),
    // then standard DR (e.g. Prevacid -> Delayed Release Oral Capsule, Depakote -> Delayed Release Oral Tablet),
    // before ODT or ER.
    const irOnly = list.filter(p =>
      !RXNORM_ER_CONCEPT_REGEX.test(p.name || '') &&
      !RXNORM_DR_CONCEPT_REGEX.test(p.name || '') &&
      !RXNORM_ODT_CONCEPT_REGEX.test(p.name || '')
    );
    // IR only counts when it includes a named retail form: Protonix/Prilosec/Nexium list only oral
    // granules or a bare Injection as "IR", so their standard product is the DR tablet/capsule.
    const isRetail = (p) => formRank(extractRxNormDosageForm(p.name)) === 2;
    if (irOnly.some(isRetail)) return stabilizeOrder(irOnly);
    const drOnly = list.filter(p => RXNORM_DR_CONCEPT_REGEX.test(p.name || '') && !RXNORM_ER_CONCEPT_REGEX.test(p.name || ''));
    if (drOnly.some(isRetail)) return stabilizeOrder(drOnly);
    return stabilizeOrder(list);
  };

  const matchesMultiplicity = (prop) => {
    if (expected.length === 0 || expectedIsMixedAmp) return true;
    const isMulti = isMultiIngredientRxNormName(prop.name);
    if (isMulti !== expectedIsCombo) return false;
    const nameLower = (prop.name || '').toLowerCase();
    return expected.every(ing => {
      const stem = ing.split(/[\s\-]+/)[0];
      return stem.length < 4 || nameLower.includes(stem);
    });
  };

  // 1. If a brandName was requested, prefer exact [Brand] match first; only fall back to
  //    base brand (for Sprinkle/SoluTab/ER suffixes not in RxNorm's bracketed brand) when exact has 0 hits.
  if (brandLower) {
    const exactBrandAndIng = concepts.filter(
      p => extractRxNormBrand(p.name) === brandLower && matchesMultiplicity(p)
    );
    if (exactBrandAndIng.length > 0) return preferRelease(exactBrandAndIng);

    const exactBrand = concepts.filter(p => extractRxNormBrand(p.name) === brandLower);
    if (exactBrand.length > 0) return preferRelease(exactBrand);

    if (brandBaseLower && brandBaseLower !== brandLower) {
      const baseBrandAndIng = concepts.filter(
        p => extractRxNormBrand(p.name) === brandBaseLower && matchesMultiplicity(p)
      );
      if (baseBrandAndIng.length > 0) return preferRelease(baseBrandAndIng);

      const baseBrand = concepts.filter(p => extractRxNormBrand(p.name) === brandBaseLower);
      if (baseBrand.length > 0) return preferRelease(baseBrand);
    }
  }

  // 2. Otherwise enforce exact ingredient multiplicity & stems
  const byIng = concepts.filter(matchesMultiplicity);
  return byIng.length > 0 ? preferRelease(byIng) : [];
}

/**
 * True when RxNav lists at least one active NDC for the concept, false when it lists none,
 * null when RxNav could not be reached (callers treat unknown as marketed).
 */
async function rxcuiHasActiveNdcs(rxcui) {
  const data = await fetchJsonSafe(`https://rxnav.nlm.nih.gov/REST/rxcui/${encodeURIComponent(rxcui)}/ndcs.json`);
  if (!data) return null;
  const ndcs = data?.ndcGroup?.ndcList?.ndc;
  return Array.isArray(ndcs) && ndcs.length > 0;
}

/**
 * Plain generic lookups prefer immediate-release concepts (filterRxNormConcepts), but RxNorm keeps
 * unmarketed IR concepts active for decades: "omeprazole 20 MG Oral Tablet" (389172) has had no NDC
 * since 2005, so "Omeprazole" resolved to a plain tablet and the DR-only generic market was filtered
 * out as a release-class mismatch. When the list also offers a DR/ER retail form, drop the IR
 * concepts if none of them is sold. Stops at the first marketed IR concept to bound RxNav calls.
 * Only concepts with the requested ingredients count: the marketed omeprazole / sodium bicarbonate
 * IR capsule (Zegerid) says nothing about whether plain omeprazole tablets are sold.
 */
async function dropUnmarketedIrConcepts(concepts, { expectedIngredients = [], hasActiveNdcs = rxcuiHasActiveNdcs } = {}) {
  if (!Array.isArray(concepts) || concepts.length === 0) return concepts;
  const isRetail = (p) => {
    const f = extractRxNormDosageForm(p.name);
    return Boolean(f && f !== 'injection');
  };
  const isModified = (p) => RXNORM_ER_CONCEPT_REGEX.test(p.name || '') || RXNORM_DR_CONCEPT_REGEX.test(p.name || '');
  const isCandidate = (p) => filterRxNormConcepts([p], { expectedIngredients }).length > 0;
  const isIrRetail = (p) =>
    !isModified(p) && !RXNORM_ODT_CONCEPT_REGEX.test(p.name || '') && isRetail(p) && isCandidate(p);

  const irRetail = concepts.filter(isIrRetail);
  if (irRetail.length === 0) return concepts;
  if (!concepts.some(p => isModified(p) && isRetail(p) && isCandidate(p))) return concepts;

  for (const p of irRetail) {
    if ((await hasActiveNdcs(p.rxcui)) !== false) return concepts;
  }
  return concepts.filter(p => !isIrRetail(p));
}

/**
 * 1. NLM RxNav: Resolve a drug name to a canonical RxNorm concept (strictly matching brand & ingredient count).
 */
async function fetchRxNormConcept(brandName, genericName, expectedIngredients = null) {
  const expected = parseExpectedIngredients(expectedIngredients || genericName);
  const expectedIsCombo = expected.length > 1 && !isMixedAmphetamineSet(expected);

  const candidates = [
    brandName,
    brandName && brandName.includes(' ') ? brandName.split(' ')[0] : null,
    genericName,
    // NEVER truncate a multi-ingredient generic name to its first ingredient!
    !expectedIsCombo && genericName ? genericName.split(/[,/]/)[0].trim() : null,
  ].filter(Boolean);

  const seenCandidates = new Set();
  for (const candidate of candidates) {
    const candKey = candidate.toLowerCase();
    if (seenCandidates.has(candKey)) continue;
    seenCandidates.add(candKey);

    const query = encodeURIComponent(candidate);
    const data = await fetchJsonSafe(`https://rxnav.nlm.nih.gov/REST/drugs.json?name=${query}`);
    const groups = data?.drugGroup?.conceptGroup || [];

    // Prefer SBD for branded drugs, SCD for unbranded generic searches
    const preferredOrder = brandName ? ['SBD', 'SCD', 'BPCK', 'GPCK'] : ['SCD', 'SBD', 'GPCK', 'BPCK'];
    for (const tty of preferredOrder) {
      const group = groups.find(g => g.tty === tty && Array.isArray(g.conceptProperties) && g.conceptProperties.length > 0);
      if (!group) continue;

      const pool = tty === 'SCD'
        ? await dropUnmarketedIrConcepts(group.conceptProperties, { expectedIngredients: expected })
        : group.conceptProperties;
      const filtered = filterRxNormConcepts(pool, {
        brandName: tty === 'SBD' || tty === 'BPCK' ? brandName : null,
        expectedIngredients: expected,
      });
      const prop = filtered[0];
      if (!prop) continue;

      const fullName = prop.name || '';
      return {
        rxcui: String(prop.rxcui),
        name: fullName,
        tty,
        strength: extractRxNormStrength(fullName),
        dosage_form: extractRxNormDosageForm(fullName),
      };
    }
  }
  return null;
}

/**
 * 1b. NLM RxNav: Fetch canonical sorted Ingredient (IN) names for an RxCUI.
 * Enables order-independent, salt-independent cross-referencing for multi-ingredient drugs.
 */
async function fetchRxNormIngredients(rxcui) {
  if (!rxcui) return [];
  const data = await fetchJsonSafe(`https://rxnav.nlm.nih.gov/REST/rxcui/${encodeURIComponent(rxcui)}/related.json?tty=IN`);
  const groups = data?.relatedGroup?.conceptGroup || [];
  const names = [];
  for (const g of groups) {
    for (const prop of g.conceptProperties || []) {
      if (prop.name) names.push(prop.name.toLowerCase().trim());
    }
  }
  return [...new Set(names)].sort();
}

/**
 * Extract the active ingredient list from an OpenFDA Drugs@FDA application record.
 */
function getFdaAppIngredients(app) {
  const prods = app?.products || [];
  const activeProds = prods.filter(p => (p.marketing_status || '').toLowerCase() !== 'discontinued');
  const sampleProd = activeProds[0] || prods[0];
  if (Array.isArray(sampleProd?.active_ingredients) && sampleProd.active_ingredients.length > 0) {
    return sampleProd.active_ingredients;
  }
  if (Array.isArray(app?.openfda?.substance_name) && app.openfda.substance_name.length > 0) {
    return app.openfda.substance_name.map(name => ({ name }));
  }
  return [];
}

/**
 * 2. OpenFDA Drugs@FDA: Reference-NDA-First FDA Orange Book Lookup!
 *
 * CRITICAL FDA ORANGE BOOK INVARIANTS:
 * 1. A brand-name NDA ONLY receives a `te_code` (AB, AB1, AB2, AP, AA, etc.) once FDA approves
 *    a therapeutically equivalent generic ANDA for that exact formulation.
 *    If the reference brand NDA has NO `te_code` (e.g. Jornay PM NDA209311, Ozempic, Eliquis),
 *    then ZERO therapeutically equivalent generics exist — we MUST NOT pull generic ANDAs
 *    belonging to OTHER brands that merely share the same active ingredient (e.g. Ritalin/Concerta)!
 * 2. Exact Active Ingredient Count & Set Match: Every generic ANDA attached to a drug MUST have
 *    the exact same active ingredient count and moieties as the reference NDA (e.g. Flomax NDA020579
 *    has 1 ingredient: tamsulosin -> NEVER attach 2-ingredient Jalyn/dutasteride+tamsulosin ANDAs!).
 */
async function fetchDrugsAtFda(genericName, brandName, drugType = 'small_molecule', expectedIngredients = null) {
  const fallbackExpected = parseExpectedIngredients(expectedIngredients || genericName);

  // Step A: For small-molecule branded drugs, ALWAYS inspect the Reference Brand NDA first!
  if (brandName && drugType !== 'biologic') {
    const bTerm = encodeURIComponent(`"${brandName}"`);
    const brandData = await fetchJsonSafe(
      `https://api.fda.gov/drug/drugsfda.json?search=products.brand_name:${bTerm}+OR+openfda.brand_name:${bTerm}&limit=10`
    );
    const brandResults = brandData?.results || [];
    const ndaCandidates = brandResults.filter(a => (a.application_number || '').startsWith('NDA'));

    // When a brand has multiple NDAs (e.g. Lyrica capsules AB vs Lyrica oral solution),
    // prefer an exact-brand NDA that carries an active FDA TE code.
    const brandLower = brandName.toLowerCase();
    const getActiveTeCodes = (nda) => {
      const refProds = (nda.products || []).filter(
        p => (p.marketing_status || '').toLowerCase() !== 'discontinued'
      );
      const prods = refProds.length > 0 ? refProds : (nda.products || []);
      return [...new Set(prods.map(p => p.te_code).filter(Boolean))];
    };
    const isExactBrandNda = (nda) =>
      (nda.products || []).some(p => (p.brand_name || '').toLowerCase() === brandLower);

    const refNda =
      ndaCandidates.find(a => isExactBrandNda(a) && getActiveTeCodes(a).length > 0) ||
      ndaCandidates.find(a => getActiveTeCodes(a).length > 0) ||
      ndaCandidates.find(a => isExactBrandNda(a)) ||
      ndaCandidates[0];

    if (refNda) {
      const refProducts = (refNda.products || []).filter(
        p => (p.marketing_status || '').toLowerCase() !== 'discontinued'
      );
      const isEntireBrandDiscontinued = refProducts.length === 0;
      const activeProducts = refProducts.length > 0 ? refProducts : (refNda.products || []);
      const teCodes = [...new Set(activeProducts.map(p => p.te_code).filter(Boolean))];
      const refDosageForms = [...new Set(activeProducts.map(p => p.dosage_form).filter(Boolean))];
      const refIngredientsRaw = getFdaAppIngredients(refNda);
      const refExpected = parseExpectedIngredients(refIngredientsRaw.map(a => a.name));
      const strictExpected = refExpected.length > 0 ? refExpected : fallbackExpected;
      const substances =
        refNda.openfda?.substance_name?.length > 0
          ? refNda.openfda.substance_name
          : refIngredientsRaw.map(a => a.name).filter(Boolean);

      // FDA Orange Book Rule:
      // - If the reference brand NDA is ACTIVELY marketed and has NO TE code (e.g. Jornay PM, Ozempic, Jardiance),
      //   ZERO therapeutically equivalent generics exist -> return strictly [refNda] (Brand Name Only).
      // - If the entire reference brand NDA is DISCONTINUED (e.g. Glucophage, Prinivil), OR another NDA for the
      //   same brand is discontinued/OTC (e.g. Prilosec has active pediatric suspension NDA022056 alongside
      //   discontinued/OTC Prilosec NDA019810/NDA021229 with approved ANDAs), fall through to Step B to fetch active generic ANDAs.
      const hasDiscontinuedOrOtcSibling = ndaCandidates.some(a => {
        if (a.application_number === refNda.application_number) return false;
        const prods = a.products || [];
        return prods.length > 0 && prods.every(p => {
          const ms = (p.marketing_status || '').toLowerCase();
          return ms === 'discontinued' || ms === 'over-the-counter';
        });
      });
      if (teCodes.length === 0 && !isEntireBrandDiscontinued && !hasDiscontinuedOrOtcSibling) {
        return [refNda];
      }

      if (teCodes.length > 0) {
        // Reference NDA HAS a TE code (e.g. AB, AB1, AB2, AP) -> fetch ONLY matching-TE, matching-ingredient ANDAs!
        let results = [refNda];
        const teCode = teCodes[0];
        const formClause = refDosageForms[0]
          ? `+AND+products.dosage_form:${encodeURIComponent(`"${refDosageForms[0]}"`)}`
          : '';
        const teClause = `+AND+products.te_code:${encodeURIComponent(`"${teCode}"`)}`;

        if (substances.length > 0) {
          const subQuery = encodeURIComponent(`"${substances[0]}"`);
          const matched = await fetchJsonSafe(
            `https://api.fda.gov/drug/drugsfda.json?search=openfda.substance_name:${subQuery}${formClause}${teClause}&limit=25`
          );
          if (matched?.results?.length) {
            const exactMatched = matched.results.filter(a =>
              matchesExpectedIngredients(getFdaAppIngredients(a), strictExpected)
            );
            results = [...results, ...exactMatched];
          }
        }

        // Fallback if substance_name query missed (e.g. generic_name exact match with matching TE code)
        if (!results.some(a => (a.application_number || '').startsWith('ANDA'))) {
          const gTerm = encodeURIComponent(`"${genericName}"`);
          const matched2 = await fetchJsonSafe(
            `https://api.fda.gov/drug/drugsfda.json?search=openfda.generic_name:${gTerm}${teClause}&limit=25`
          );
          if (matched2?.results?.length) {
            const exactMatched2 = matched2.results.filter(a =>
              matchesExpectedIngredients(getFdaAppIngredients(a), strictExpected)
            );
            results = [...results, ...exactMatched2];
          }
        }

        const seen = new Set();
        return results.filter(a => {
          if (!a.application_number || seen.has(a.application_number)) return false;
          seen.add(a.application_number);
          return true;
        });
      }
    }
  }

  // Step B: Biologics (Purple Book / BLA), discontinued legacy brands, or unbranded generic searches
  const term = encodeURIComponent(`"${genericName}"`);
  let data = await fetchJsonSafe(`https://api.fda.gov/drug/drugsfda.json?search=openfda.generic_name:${term}&limit=25`);
  let results = data?.results || [];

  if (results.length > 0 && fallbackExpected.length > 0) {
    const exactFiltered = results.filter(a =>
      matchesExpectedIngredients(getFdaAppIngredients(a), fallbackExpected)
    );
    // Fail closed: never fall back to unfiltered name-search hits (which may be different
    // salts, prodrugs, or combinations) when nothing matches the exact ingredient profile.
    results = exactFiltered;
  }

  if (results.length === 0 && brandName) {
    const bTerm = encodeURIComponent(`"${brandName}"`);
    const brandData = await fetchJsonSafe(
      `https://api.fda.gov/drug/drugsfda.json?search=products.brand_name:${bTerm}+OR+openfda.brand_name:${bTerm}&limit=10`
    );
    results = brandData?.results || [];
  }

  const seen = new Set();
  return results.filter(a => {
    if (!a.application_number || seen.has(a.application_number)) return false;
    seen.add(a.application_number);
    return true;
  });
}

/**
 * 3. OpenFDA NDC Directory: Pull FINISHED commercial drug listings (excluding bulk ingredients).
 * Strictly filters returned NDCs by exact active ingredient count & moieties so single-ingredient
 * drugs never absorb combination NDCs (and vice versa).
 */
async function fetchOpenFdaNdcs(genericName, expectedIngredients = null) {
  const expected = parseExpectedIngredients(expectedIngredients || genericName);
  const term = encodeURIComponent(`"${genericName}"`);
  const data = await fetchJsonSafe(
    `https://api.fda.gov/drug/ndc.json?search=finished:true+AND+generic_name:${term}&limit=50`
  );
  let results = data?.results || [];

  if (expected.length > 0) {
    results = results.filter(r => matchesExpectedIngredients(r.active_ingredients, expected));
  }

  const hasCommercialAnda = results.some(r => {
    const c = (r.marketing_category || '').toUpperCase();
    return c.includes('ANDA') || c.includes('AUTHORIZED GENERIC');
  });
  if (!hasCommercialAnda && (genericName.includes(',') || genericName.includes(' and ') || genericName.includes('/'))) {
    const primaryIngredient = genericName.split(/[,/]| and /i)[0].trim();
    if (primaryIngredient.length >= 4) {
      const ingTerm = encodeURIComponent(`"${primaryIngredient}"`);
      const fallback = await fetchJsonSafe(
        `https://api.fda.gov/drug/ndc.json?search=finished:true+AND+(marketing_category:"ANDA"+OR+marketing_category:"NDA+AUTHORIZED+GENERIC")+AND+active_ingredients.name:${ingTerm}&limit=50`
      );
      if (fallback?.results?.length) {
        const filteredFallback = expected.length > 0
          ? fallback.results.filter(r => matchesExpectedIngredients(r.active_ingredients, expected))
          : fallback.results;
        results = [...results, ...filteredFallback];
      }
    }
  }

  return results;
}

/**
 * 4. CMS Medicaid NADAC: Auto-discover latest yearly NADAC dataset UUID and query prices.
 */
async function getLatestNadacDatasetId() {
  if (cachedNadacDatasetId && (Date.now() - cachedNadacDatasetFetchedAt) < NADAC_DATASET_CACHE_TTL_MS) {
    return cachedNadacDatasetId;
  }
  const items = await fetchJsonSafe('https://data.medicaid.gov/api/1/metastore/schemas/dataset/items');
  if (!Array.isArray(items)) return cachedNadacDatasetId;
  const nadacs = items
    .filter(i => i.title && i.title.includes('NADAC (National Average Drug Acquisition Cost)'))
    .sort((a, b) => b.title.localeCompare(a.title));
  if (nadacs[0]?.identifier) {
    cachedNadacDatasetId = nadacs[0].identifier;
    cachedNadacDatasetFetchedAt = Date.now();
    return cachedNadacDatasetId;
  }
  return cachedNadacDatasetId;
}

// Policy toggle: whether a CMS NADAC row with a different/absent salt of the same active
// moiety (e.g. plain "OMEPRAZOLE DR 20 MG CAPSULE" for "omeprazole magnesium" / Prilosec)
// should match. Flip to false to require matching magnesium/salt when expected specifies one.
const ALLOW_DIFFERENT_SALT_FOR_NADAC = true;

// CMS NADAC abbreviated salt & dosage/release/device modifiers that appear before the numeric strength.
const NADAC_ABBREV_MODIFIER_REGEX = /\b(dr|er|xr|sr|cr|la|xl|cd|ec|ir|ds|ss|hfa|odt|otc|iv|im|sc|sq|sl|inj|tab|tabs|tablet|cap|caps|capsule|sol|soln|susp|syr|oint|crm|gel|lot|pat|pen|vl|vial|spr|inh|powd|pkt|chw|loz|supp|drops|brand|oral|topical|ophth|otic|nasal|mcr|macrocrystalline|flexpen|penfill|kwikpen|solostar|flextouch|max|solo|u300|u200|u100|jr|mag|succ|succnt|hbr|tart|besyl|pot|sod|calc|sulf|sul|phos|fum|mal|acet|citr|brom|chlor|oxal|mesyl|hyc|hyclate|hydrobromide|oxalate|hemifumarate|succinate|fumarate|maleate|besylate|tartrate|mesylate|calcium|magnesium|sodium|potassium|hydrochloride|dihydrochloride|hcl|sulfate|phosphate|acetate|citrate)\b/gi;

// Leading OTC store-brand / pediatric prefixes that CMS NADAC prepends before the drug name.
const NADAC_LEADING_PREFIX_REGEX = /^(?:gnp|gs|ft|qc|hm|sm|ra|eq|sb|cvs|walgreens|children|childrens|child|infant|infants|adult|adults)\s+/i;

// Non-ingredient dosage/crystal-form phrases that can appear in drugs.generic_name
// (e.g. "clonidine transdermal system", "nitrofurantoin monohydrate/macrocrystalline").
const EXPECTED_FORM_PHRASE_REGEX = /\b(?:monohydrate\s*\/\s*macrocrystalline|macrocrystalline|transdermal(?:\s+system)?)\b/gi;

function normalizeNadacPart(part) {
  if (!part) return '';
  let s = String(part)
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  while (NADAC_LEADING_PREFIX_REGEX.test(s)) {
    s = s.replace(NADAC_LEADING_PREFIX_REGEX, '').trim();
  }
  s = s
    .replace(/\bhctz\b/g, 'hydrochlorothiazide')
    .replace(/\btmp\b/g, 'trimethoprim')
    .replace(/\bamox\b/g, 'amoxicillin')
    .replace(/\bclav\b/g, 'clavulanate')
    .replace(/\batorvast\b/g, 'atorvastatin')
    .replace(/\bdextroamph(?:et)?\b/g, 'dextroamphetamine')
    .replace(/\bdextroamp\b/g, 'dextroamphetamine')
    .replace(/\bamphet\b/g, 'amphetamine')
    .replace(NADAC_ABBREV_MODIFIER_REGEX, ' ')
    .replace(SALT_SUFFIX_REGEX, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

function parseExpectedForNadac(expectedIngredients) {
  if (!expectedIngredients) return [];
  if (Array.isArray(expectedIngredients)) {
    return parseExpectedIngredients(
      expectedIngredients.map(x => String(x || '').replace(EXPECTED_FORM_PHRASE_REGEX, ' '))
    );
  }
  const cleaned = String(expectedIngredients).replace(EXPECTED_FORM_PHRASE_REGEX, ' ');
  return parseExpectedIngredients(cleaned);
}

/**
 * Check whether a CMS NADAC ndc_description matches the expected active ingredient(s) by
 * whole-ingredient name equality after salt/form removal (never substring matching).
 * CMS NADAC formats combination drugs with a hyphen between ingredient names before the strength,
 * e.g. "DUTASTERIDE-TAMSULOSIN 0.5-0.4", "LISINOPRIL-HCTZ 20-12.5 MG", "SITAGLIPTIN-METFORMIN 50-500".
 */
function matchesNadacIngredientProfile(
  ndcDescription,
  expectedIngredients,
  isBrandQuery = false,
  options = {}
) {
  const desc = String(ndcDescription || '').toUpperCase().trim();
  if (!desc) return false;

  // Enforce unified form-aware & insulin concentration rule for both brand and generic rows
  if (options.drug && !matchesDrugFormAndConcentration(desc, options.drug, { isBrandRow: isBrandQuery })) {
    return false;
  }

  if (isBrandQuery) {
    // Brand queries must still match the expected brand name (blocks e.g. AFREZZA under Lantus/Humalog)
    const brandName = String(options.brandName || options.drug?.brand_name || '').trim();
    if (brandName) {
      const brandLead = brandName.toUpperCase().split(/[\s\-]+/)[0];
      if (brandLead.length >= 3) {
        const escaped = brandLead.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!new RegExp(`\\b${escaped}\\b`).test(desc)) return false;
      }
    }
    return true;
  }

  const allowDifferentSalt = options.allowDifferentSalt !== undefined
    ? Boolean(options.allowDifferentSalt)
    : ALLOW_DIFFERENT_SALT_FOR_NADAC;

  const expected = parseExpectedForNadac(expectedIngredients);
  if (expected.length === 0) return true;

  // Portion of the description before the first numeric strength token
  let namePart = desc.split(/\s+\d/)[0] || desc;

  if (isMixedAmphetamineSet(expected)) {
    const parts = namePart.split(/[-\/]/).map(normalizeNadacPart).filter(Boolean);
    return isMixedAmphetamineSet(parts);
  }

  // FDA 4-letter biosimilar suffixes (e.g. "INSULIN GLARGINE-YFGN", "ADALIMUMAB-ADBM")
  // are NOT combination drugs. Strip the 4-letter suffix for biologic/insulin products
  // before checking looksLikeCombo so real biosimilars match their reference moiety.
  const isBiologicExpected = options.drug?.drug_type === 'biologic'
    || (expected.length === 1 && /\b(?:insulin|mab|cept|grastim|poetin|tropin|plase|kinra|feron|lukin)\b/i.test(expected[0]));
  if (isBiologicExpected && expected.length === 1) {
    namePart = namePart.replace(/-(?!(?:HCTZ|APAP)\b)[A-Z]{4}\b/g, '');
  }

  const looksLikeCombo = /[A-Z]{3,}-[A-Z]{3,}/.test(namePart) || namePart.includes('/');

  if (expected.length === 1) {
    // Reject combination NADAC rows (e.g. DUTASTERIDE-TAMSULOSIN) for single-ingredient drugs
    if (looksLikeCombo) return false;
    const candBase = normalizeNadacPart(namePart);
    if (!candBase || candBase !== expected[0]) return false;

    if (!allowDifferentSalt && typeof expectedIngredients === 'string') {
      const expLower = expectedIngredients.toLowerCase();
      if (/\bmagnesium\b/.test(expLower) && !/\b(mag|magnesium)\b/i.test(namePart)) {
        return false;
      }
    }
    return true;
  }

  // Multi-ingredient drugs: split on combo delimiter and require exact 1-to-1 whole-name match
  if (!looksLikeCombo) return false;
  const candParts = [...new Set(namePart.split(/[-\/]/).map(normalizeNadacPart).filter(Boolean))].sort();
  if (candParts.length !== expected.length) return false;
  return expected.every((exp, i) => candParts[i] === exp);
}

const NADAC_SALT_PREFIX_MAP = {
  tartrate: 'TART',
  succinate: 'SUCC',
  fumarate: 'FUM',
  maleate: 'MAL',
  besylate: 'BESYL',
  mesylate: 'MESYL',
  magnesium: 'MAG',
  sodium: 'SOD',
  potassium: 'POT',
  calcium: 'CALC',
  sulfate: 'SULF',
  phosphate: 'PHOS',
  acetate: 'ACET',
  citrate: 'CITR',
  oxalate: 'OXAL',
  hyclate: 'HYC',
  hydrobromide: 'HBR',
  valerate: 'VAL',
  propionate: 'PROP',
};

const NADAC_ER_HINT_REGEX = /\b(ER|XR|XL|SR|CR|LA|CD|ER24|EXTENDED|SUSTAINED|CONTROLLED|PROLONGED|24HR|12HR)\b/i;

/**
 * Build prioritized CMS NADAC LIKE query patterns to avoid limit=100 crowd-out
 * when a drug's first word is dominated by another form, salt, or moiety
 * (e.g. "INSULIN" -> "INSULIN GLARGINE", "METOPROLOL" -> "METOPROLOL%TART",
 * "METHYLPHENIDATE" -> "METHYLPHENIDATE%ER").
 */
function buildNadacQueryTokens(searchKeyword, expectedIngredients = null, isBrandQuery = false, options = {}) {
  const tokens = [];
  const add = (pattern) => {
    if (pattern && !tokens.includes(pattern)) tokens.push(pattern);
  };

  const upperKeyword = String(searchKeyword || '').toUpperCase().trim();
  const words = upperKeyword.replace(/[^A-Z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  const firstWord = words[0];
  if (!firstWord) return [];

  if (isBrandQuery) {
    if (words.length >= 2) {
      add(`%${words.slice(0, 2).join(' ')}%`);
    }
    add(`%${firstWord}%`);
    return tokens;
  }

  const expectedParsed = parseExpectedForNadac(expectedIngredients);
  const drug = options.drug || {};
  const isEr = NADAC_ER_HINT_REGEX.test(`${drug.brand_name || ''} ${drug.dosage_form || ''}`);
  const isDr = !isEr && /\b(DR|EC|DELAYED|ENTERIC)\b/i.test(`${drug.brand_name || ''} ${drug.dosage_form || ''}`);

  // 1. Mixed-salt amphetamines (Adderall XR / Mydayis)
  if (isMixedAmphetamineSet(expectedParsed)) {
    if (isEr) add('%DEXTROAMP%AMPHET%ER%');
    add('%DEXTROAMP%AMPHET%');
    return tokens;
  }

  // 2. Multi-ingredient combos (preserve clinical order + handle CMS NADAC abbreviations/truncation
  //    such as AMLODIPINE-ATORVAST, LOSARTAN-HYDROCHLOROTHIAZIDE, AMOX-CLAV, SULFAMETHOXAZOLE-TMP)
  if (expectedParsed.length >= 2) {
    const COMBO_ABBREV = {
      HYDROCHLOROTHIAZIDE: 'HCTZ',
      TRIMETHOPRIM: 'TMP',
      AMOXICILLIN: 'AMOX',
      CLAVULANATE: 'CLAV',
    };
    const rawOrdered = String(searchKeyword || '')
      .split(/\s+and\s+|[,\/]/i)
      .map(p => p.trim().toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').split(/\s+/)[0])
      .filter(Boolean);
    const w1 = rawOrdered[0] || expectedParsed[0].split(' ')[0].toUpperCase();
    const w2 = rawOrdered[1] || expectedParsed[1].split(' ')[0].toUpperCase();
    if (w1 && w2) {
      const p1 = w1.slice(0, 6);
      const p2 = w2.slice(0, 5);
      const a1 = COMBO_ABBREV[w1] || p1;
      const a2 = COMBO_ABBREV[w2] || p2;
      if (isEr) {
        add(`%${p1}%${p2}%ER%`);
        if (a1 !== p1 || a2 !== p2) add(`%${a1}%${a2}%ER%`);
      }
      add(`%${p1}%${p2}%`);
      if (a1 !== p1 || a2 !== p2) add(`%${a1}%${a2}%`);
    }
  }

  // 3. Multi-word single active moiety (e.g. "INSULIN GLARGINE", "INSULIN LISPRO")
  if (expectedParsed.length === 1 && expectedParsed[0].includes(' ')) {
    const fullMoiety = expectedParsed[0].toUpperCase();
    add(`%${fullMoiety}%`);
  }

  // 3b. DR drugs (e.g. Prilosec = omeprazole magnesium DR): prefix-anchored "OMEPRAZOLE%DR%"
  // avoids prefix-superstring crowd-out (ESOMEPRAZOLE) and fetches plain OMEPRAZOLE DR capsules
  // alongside OMEPRAZOLE MAG DR when ALLOW_DIFFERENT_SALT_FOR_NADAC is true.
  if (isDr && expectedParsed.length === 1) {
    add(`${firstWord}%DR%`);
  }

  // 4. Salt-narrowed token when generic_name specifies a non-HCl salt (e.g. metoprolol tartrate -> %METOPROLOL%TART%)
  let saltPrefix = null;
  for (let i = 1; i < words.length; i++) {
    const mapped = NADAC_SALT_PREFIX_MAP[words[i].toLowerCase()];
    if (mapped) {
      saltPrefix = mapped;
      break;
    }
  }
  if (saltPrefix) {
    if (isEr) add(`%${firstWord}%${saltPrefix}%ER%`);
    add(`%${firstWord}%${saltPrefix}%`);
  }

  // 5. ER-narrowed token when the drug is extended-release (e.g. Concerta -> %METHYLPHENIDATE%ER%)
  if (isEr) {
    add(`%${firstWord}%ER%`);
    const brandSuffix = String(drug.brand_name || '').toUpperCase().match(/\b(XL|XR|CD|LA|SR|CR)\b/);
    if (brandSuffix && brandSuffix[1] !== 'ER') {
      add(`%${firstWord}%${brandSuffix[1]}%`);
    }
  }

  // 6. Base fallback (prefix-anchored first to avoid prefix-superstring crowd-out, then contains)
  add(`${firstWord}%`);
  add(`%${firstWord}%`);
  return tokens;
}

async function fetchCmsNadacPrices(searchKeyword, expectedIngredients = null, isBrandQuery = false, options = {}) {
  const datasetId = await getLatestNadacDatasetId();
  if (!datasetId) return [];

  const tokens = buildNadacQueryTokens(searchKeyword, expectedIngredients, isBrandQuery, options);
  if (tokens.length === 0) return [];

  const MIN_MATCHES = 5;
  const MAX_REQUESTS = 4;
  const matched = [];
  const seenNdc = new Set();
  let requestsMade = 0;

  for (const likePattern of tokens) {
    if (matched.length >= MIN_MATCHES || requestsMade >= MAX_REQUESTS) break;
    const encodedToken = encodeURIComponent(likePattern);

    for (let offset = 0; offset <= 200; offset += 100) {
      if (matched.length >= MIN_MATCHES || requestsMade >= MAX_REQUESTS) break;
      requestsMade++;
      // Sort newest-first so we always get the latest weekly CMS NADAC survey (not Jan 1 rows)
      // and fetch up to 100 rows per page so multi-strength drugs retain coverage across strengths.
      const url = `https://data.medicaid.gov/api/1/datastore/query/${datasetId}/0?limit=100&offset=${offset}`
        + `&conditions[0][property]=ndc_description&conditions[0][value]=${encodedToken}&conditions[0][operator]=LIKE`
        + `&sorts[0][property]=as_of_date&sorts[0][order]=desc`
        + `&sorts[1][property]=effective_date&sorts[1][order]=desc`;
      const data = await fetchJsonSafe(url);
      const rows = data?.results || [];

      const surviving = (!expectedIngredients && !isBrandQuery)
        ? rows
        : rows.filter(r => matchesNadacIngredientProfile(r.ndc_description, expectedIngredients, isBrandQuery, options));

      for (const row of surviving) {
        const key = row.ndc || `${row.ndc_description}|${row.effective_date || ''}`;
        if (!seenNdc.has(key)) {
          seenNdc.add(key);
          matched.push(row);
        }
      }

      // Only page further when the page was full (100 rows) — meaning CMS truncated results
      // and crowd-out may have pushed matching rows onto later pages.
      if (rows.length < 100) break;
    }
  }

  return matched;
}

/**
 * 5. NLM DailyMed: Cross-verify active FDA Structured Product Labels (SPLs).
 */
async function fetchDailyMedSpls(genericName) {
  const q = encodeURIComponent(genericName.split(' ')[0]);
  const data = await fetchJsonSafe(`https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json?drug_name=${q}&pagesize=5`);
  return data?.data || [];
}

/**
 * 6. OpenFDA Drug Shortages: Pull current live FDA shortages.
 */
async function fetchLiveFdaShortages() {
  const data = await fetchJsonSafe('https://api.fda.gov/drug/shortages.json?search=status:"Current"&limit=1000');
  return data?.results || [];
}

/**
 * Cross-reference and ingest a single drug across all live government APIs.
 */
async function ingestLiveDrug(db, seed) {
  const { brand_name: brandName, generic_name: genericName, drug_type: drugType = 'small_molecule' } = seed;
  const expectedIngredients = parseExpectedIngredients(seed.expected_ingredients || genericName);

  // Step 1: Resolve canonical RxNorm RXCUI (match strictly by brand_name when present so distinct
  // brands sharing ingredients — e.g. Ozempic vs Wegovy, Mydayis vs Adderall XR, Flomax vs Jalyn — NEVER collide!)
  const existing = (seed.rxcui ? prepareDrugByRxcuiLookup(db)(seed.rxcui) : null) ||
    (brandName
      ? db.prepare('SELECT * FROM drugs WHERE LOWER(brand_name) = LOWER(?)').get(brandName)
      : db.prepare('SELECT * FROM drugs WHERE brand_name IS NULL AND LOWER(generic_name) = LOWER(?)').get(genericName));

  const rxConcept = await fetchRxNormConcept(brandName, genericName, expectedIngredients);
  let rxcui = existing?.rxcui || rxConcept?.rxcui;
  // A stored rxcui from an older picker can point at a different product than the drug's
  // dosage_form (e.g. Effexor XR stored as the IR Effexor tablet). Correct it to the concept
  // picked now, keeping the old rxcui as an alias so on-device watchlists still resolve.
  // A branded drug only moves to a branded concept (SBD/BPCK), never to a generic fallback match,
  // and only to a concept whose dosage form is recognized: otherwise the stored dosage_form would
  // describe a different product than the new rxcui (e.g. Prilosec -> Granules for Oral Suspension).
  const conceptFitsDrug = Boolean(rxConcept?.dosage_form) &&
    (!brandName || ['SBD', 'BPCK'].includes(rxConcept?.tty));
  if (existing && rxConcept?.rxcui && conceptFitsDrug && String(existing.rxcui) !== rxConcept.rxcui) {
    const res = repointDrugRxcui(db, existing.id, existing.rxcui, rxConcept.rxcui);
    if (res.repointed) {
      rxcui = rxConcept.rxcui;
    } else {
      console.warn(`[rxcui] kept ${existing.rxcui} for ${brandName || genericName}: ${rxConcept.rxcui} ${res.reason}`);
    }
  }
  if (!rxcui) {
    return { skipped: true, reason: 'No RxNorm RXCUI resolved' };
  }

  // The upsert below is ON CONFLICT(rxcui): for a NEW drug whose picked rxcui is still held by a
  // different drug of another route (e.g. "Protonix" oral picking 284400 while "Protonix I.V." still
  // holds it), that would overwrite the other drug's row. Brand renames (same route) still merge.
  if (!existing) {
    const owner = db.prepare('SELECT * FROM drugs WHERE rxcui = ?').get(String(rxcui));
    const newForm = resolveCanonicalDosageForm(rxConcept, seed.dosage_form);
    if (owner && owner.dosage_form && newForm &&
        classifyDosageBucket(owner.dosage_form) !== classifyDosageBucket(newForm)) {
      console.warn(`[rxcui] not creating ${brandName || genericName}: ${rxcui} is held by ${owner.brand_name || owner.generic_name} (${owner.dosage_form})`);
      return { skipped: true, reason: 'rxcui_held_by_other_route_drug' };
    }
    // Discovery names come from whichever OpenFDA record matched first (a "Spiriva" lookup matched
    // Spiriva Respimat and relabeled the Spiriva HandiHaler row). Discovery never renames another
    // drug's row; curated seed runs (no from_discovery) still may, e.g. "Glucotrol Xl" -> "Glucotrol".
    if (owner && seed.from_discovery &&
        String(owner.brand_name || '').trim().toLowerCase() !== String(brandName || '').trim().toLowerCase()) {
      console.warn(`[rxcui] discovery of ${brandName || genericName} resolved to ${rxcui}, held by ${owner.brand_name || owner.generic_name}; leaving it unchanged`);
      return { skipped: true, reason: 'rxcui_held_by_other_brand', owner_id: owner.id };
    }
  }

  // Upsert canonical drug record
  const dosageOptionsJson = Array.isArray(seed.dosage_options) && seed.dosage_options.length > 0
    ? JSON.stringify(seed.dosage_options)
    : null;
  const referenceBrandsJson = Array.isArray(seed.reference_brands) && seed.reference_brands.length > 0
    ? JSON.stringify(seed.reference_brands)
    : null;

  // Keep a stored generic name that names the same moieties as the incoming one: the seed list
  // says "escitalopram oxalate" while discovery says "escitalopram", and each run used to
  // overwrite the other. A genuinely different ingredient set still replaces it.
  const storedRow = db.prepare('SELECT generic_name FROM drugs WHERE rxcui = ?').get(String(rxcui));
  const stableGenericName = storedRow?.generic_name &&
    JSON.stringify(parseExpectedIngredients(storedRow.generic_name)) === JSON.stringify(parseExpectedIngredients(genericName))
    ? storedRow.generic_name
    : genericName;

  db.prepare(`
    INSERT INTO drugs (
      rxcui, brand_name, generic_name, active_ingredient, dosage_form, strength, dosage_options, reference_brands, drug_type, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(rxcui) DO UPDATE SET
      brand_name = COALESCE(excluded.brand_name, drugs.brand_name),
      generic_name = excluded.generic_name,
      dosage_form = COALESCE(excluded.dosage_form, drugs.dosage_form),
      strength = COALESCE(excluded.strength, drugs.strength),
      dosage_options = COALESCE(excluded.dosage_options, drugs.dosage_options),
      reference_brands = COALESCE(excluded.reference_brands, drugs.reference_brands),
      drug_type = excluded.drug_type,
      updated_at = datetime('now')
  `).run(
    rxcui,
    brandName || null,
    stableGenericName,
    stableGenericName,
    resolveCanonicalDosageForm(rxConcept, seed.dosage_form),
    seed.strength || rxConcept?.strength || null,
    dosageOptionsJson,
    referenceBrandsJson,
    drugType
  );

  const drugRow = db.prepare('SELECT id FROM drugs WHERE rxcui = ?').get(rxcui);
  const drugId = drugRow.id;

  // Fetch FDA Drugs@FDA first so we know if this brand has an approved TE-rated generic
  const fdaApps = await fetchDrugsAtFda(genericName, brandName, drugType, expectedIngredients);
  const hasExistingApprovedGeneric = Boolean(
    db.prepare('SELECT 1 FROM generic_status WHERE drug_id = ? AND is_approved_generic = 1 LIMIT 1').get(drugId)
  );
  const hasFdaApprovedGeneric = hasExistingApprovedGeneric || fdaApps.some(app => {
    const appNo = app.application_number || '';
    if (appNo.startsWith('ANDA')) return true;
    if (appNo.startsWith('BLA') && drugType === 'biologic') {
      const products = app.products || [];
      const isRefBrand = brandName && products.some(p => (p.brand_name || '').toLowerCase() === brandName.toLowerCase());
      return !isRefBrand;
    }
    return false;
  });

  const resolvedDosageForm = resolveCanonicalDosageForm(rxConcept, seed.dosage_form) || existing?.dosage_form || null;
  const nadacDrugCtx = {
    brand_name: brandName || null,
    generic_name: stableGenericName,
    dosage_form: resolvedDosageForm,
    strength: existing?.strength || seed.strength || rxConcept?.strength || null,
    drug_type: drugType,
  };

  // For brand-only formulations (no TE-rated generic, e.g. Jornay PM), only pull brand NDCs/pricing
  // so generic NDCs from OTHER brands sharing the same ingredient (e.g. Ritalin/Concerta) never pollute this drug!
  const [ndcRows, nadacGenericRows, nadacBrandRows, dailyMedRows, rxIngredients] = await Promise.all([
    hasFdaApprovedGeneric
      ? fetchOpenFdaNdcs(genericName, expectedIngredients)
      : (brandName ? fetchJsonSafe(`https://api.fda.gov/drug/ndc.json?search=finished:true+AND+brand_name:${encodeURIComponent(`"${brandName}"`)}&limit=25`).then(d => d?.results || []) : Promise.resolve([])),
    hasFdaApprovedGeneric ? fetchCmsNadacPrices(genericName, expectedIngredients, false, { drug: nadacDrugCtx }) : Promise.resolve([]),
    brandName ? fetchCmsNadacPrices(brandName, expectedIngredients, true, { drug: nadacDrugCtx, brandName }) : Promise.resolve([]),
    fetchDailyMedSpls(brandName || genericName),
    fetchRxNormIngredients(rxcui),
  ]);

  if (rxIngredients.length > 0) {
    db.prepare("UPDATE drugs SET active_ingredient = ?, updated_at = datetime('now') WHERE id = ?")
      .run(rxIngredients.join(' / '), drugId);
  }

  let regulatoryCount = 0;
  let ndcCount = 0;
  let nadacCount = 0;
  let dailyMedCount = 0;
  let anomaliesRejected = 0;

  // Step 2: Persist FDA Drugs@FDA (Orange Book / Purple Book approvals & TE codes)
  const upsertGeneric = db.prepare(`
    INSERT INTO generic_status (
      drug_id, source, application_number, applicant, approval_date,
      is_approved_generic, te_code, biosimilar_status, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(drug_id, application_number, source) DO UPDATE SET
      applicant = excluded.applicant,
      approval_date = COALESCE(excluded.approval_date, generic_status.approval_date),
      is_approved_generic = excluded.is_approved_generic,
      te_code = COALESCE(excluded.te_code, generic_status.te_code),
      biosimilar_status = COALESCE(excluded.biosimilar_status, generic_status.biosimilar_status),
      updated_at = datetime('now')
  `);

  for (const app of fdaApps) {
    const appNo = app.application_number;
    if (!appNo) continue;
    const isAnda = appNo.startsWith('ANDA');
    const isBla = appNo.startsWith('BLA');
    const source = drugType === 'biologic' || isBla ? 'purple_book' : 'orange_book';

    const origSub = (app.submissions || []).find(s => s.submission_type === 'ORIG' && s.submission_status === 'AP');
    const approvalDate = formatFdaDate(origSub?.submission_status_date);

    // Extract TE code from products list
    const products = app.products || [];
    const teCode = products.find(p => p.te_code)?.te_code || null;
    const isRefBrand = brandName && products.some(p => (p.brand_name || '').toLowerCase() === brandName.toLowerCase());

    const isApprovedGeneric = isAnda || (isBla && drugType === 'biologic' && !isRefBrand);
    const biosimilarStatus = isBla && isApprovedGeneric ? 'biosimilar' : null;

    upsertGeneric.run(
      drugId,
      source,
      appNo,
      app.sponsor_name || null,
      approvalDate,
      isApprovedGeneric ? 1 : 0,
      teCode,
      biosimilarStatus
    );
    regulatoryCount++;
  }

  // Detect patent-litigation-delayed generics (e.g., Eliquis):
  // If CMS NADAC actively tracks the Brand (B) but has ZERO Generic (G) pharmacy acquisition rows,
  // and OpenFDA only shows a handful of pre-registered ANDA NDCs (not yet dispensed at retail),
  // do NOT mark those pre-registered ANDA NDCs as commercially launched!
  const hasBrandNadac = [...nadacGenericRows, ...nadacBrandRows].some(
    r => r.classification_for_rate_setting === 'B' && Number.parseFloat(r.nadac_per_unit) > 0
  );
  const hasGenericNadac = [...nadacGenericRows, ...nadacBrandRows].some(
    r => r.classification_for_rate_setting === 'G' && Number.parseFloat(r.nadac_per_unit) > 0
  );
  const distinctAndaLabelers = new Set(
    ndcRows
      .filter(r => {
        const c = (r.marketing_category || '').toUpperCase();
        return c.includes('ANDA') || c.includes('AUTHORIZED GENERIC');
      })
      .map(r => (r.labeler_name || '').toLowerCase().trim())
      .filter(Boolean)
  );
  const patentDelayedPreRegistration =
    hasBrandNadac && !hasGenericNadac && distinctAndaLabelers.size < 4;

  // Step 3: Persist OpenFDA NDC Directory (finished commercial products with expiration dates)
  const upsertNdc = db.prepare(`
    INSERT INTO market_availability (
      drug_id, source, ndc, labeler_name, marketing_category, application_number,
      marketing_start_date, marketing_end_date, is_commercialized, package_description, updated_at
    ) VALUES (?, 'openfda_ndc', ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(drug_id, ndc, source) DO UPDATE SET
      labeler_name = excluded.labeler_name,
      marketing_category = excluded.marketing_category,
      application_number = excluded.application_number,
      marketing_start_date = COALESCE(excluded.marketing_start_date, market_availability.marketing_start_date),
      marketing_end_date = excluded.marketing_end_date,
      is_commercialized = excluded.is_commercialized,
      package_description = excluded.package_description,
      updated_at = datetime('now')
  `);

  for (const item of ndcRows) {
    const ndc = item.product_ndc;
    if (!ndc) continue;
    const cat = (item.marketing_category || '').toUpperCase();
    const normCat = cat.includes('AUTHORIZED GENERIC')
      ? 'AUTHORIZED_GENERIC'
      : cat.includes('ANDA')
        ? 'ANDA'
        : cat.includes('BLA')
          ? 'BLA'
          : cat.includes('NDA')
            ? 'NDA'
            : cat;

    // If FDA lists an Authorized Generic under the brand's NDA, record equivalent generic approval
    if (normCat === 'AUTHORIZED_GENERIC') {
      upsertGeneric.run(
        drugId,
        'orange_book',
        `AUTH-GEN-${ndc}`,
        item.labeler_name || 'Authorized Generic',
        formatFdaDate(item.marketing_start_date),
        1,
        'AB',
        null
      );
      regulatoryCount++;
    }

    const isCommercialFlag =
      (normCat === 'ANDA' || normCat === 'AUTHORIZED_GENERIC') && patentDelayedPreRegistration
        ? 0
        : 1;

    upsertNdc.run(
      drugId,
      ndc,
      item.labeler_name || null,
      normCat,
      item.application_number || null,
      formatFdaDate(item.marketing_start_date),
      formatFdaDate(item.marketing_expiration_date),
      isCommercialFlag,
      item.packaging?.[0]?.description || item.brand_name || null
    );
    ndcCount++;
  }

  // Step 4: Persist CMS NADAC 2026 live acquisition prices (strictly validating > 0 and tagging B vs G)
  const upsertNadac = db.prepare(`
    INSERT INTO market_availability (
      drug_id, source, ndc, marketing_category, package_description,
      nadac_per_unit, nadac_effective_date, pricing_unit, is_commercialized, updated_at
    ) VALUES (?, 'cms_nadac', ?, ?, ?, ?, ?, ?, 1, datetime('now'))
    ON CONFLICT(drug_id, ndc, source) DO UPDATE SET
      marketing_category = excluded.marketing_category,
      package_description = excluded.package_description,
      nadac_per_unit = excluded.nadac_per_unit,
      nadac_effective_date = excluded.nadac_effective_date,
      pricing_unit = excluded.pricing_unit,
      is_commercialized = 1,
      updated_at = datetime('now')
  `);

  const allNadac = [...nadacGenericRows, ...nadacBrandRows];
  const seenNdc = new Set();
  for (const row of allNadac) {
    if (!row.ndc || seenNdc.has(row.ndc)) continue;
    seenNdc.add(row.ndc);

    const price = Number.parseFloat(row.nadac_per_unit);
    if (!Number.isFinite(price) || price <= 0) {
      anomaliesRejected++;
      continue;
    }

    const isBrand = row.classification_for_rate_setting === 'B';
    const desc = `${row.ndc_description || ''}${isBrand ? ' (Brand)' : ''}`.trim();

    upsertNadac.run(
      drugId,
      row.ndc,
      isBrand ? 'NDA' : 'ANDA',
      desc,
      price,
      formatFdaDate(row.effective_date),
      row.pricing_unit || 'EA'
    );
    nadacCount++;
  }

  // Step 5: Persist NLM DailyMed SPL verification
  const upsertDailyMed = db.prepare(`
    INSERT INTO market_availability (
      drug_id, source, ndc, package_description, is_commercialized, updated_at
    ) VALUES (?, 'dailymed', ?, ?, 1, datetime('now'))
    ON CONFLICT(drug_id, ndc, source) DO UPDATE SET
      package_description = excluded.package_description,
      updated_at = datetime('now')
  `);

  for (const spl of dailyMedRows.slice(0, 3)) {
    if (!spl.setid) continue;
    upsertDailyMed.run(drugId, `SPL-${spl.setid.slice(0, 12)}`, spl.title || null);
    dailyMedCount++;
  }

  return {
    rxcui,
    brand_name: brandName,
    generic_name: genericName,
    regulatoryCount,
    ndcCount,
    nadacCount,
    dailyMedCount,
    anomaliesRejected,
  };
}

function classifyDosageBucket(formStr) {
  const f = String(formStr || '').toLowerCase();
  if (!f) return 'unknown';
  if (/inject|intraven|infus|syringe|cartridge|vial|ampul|subcut|intramusc/.test(f)) return 'injection';
  if (/inhal|aerosol|nebul|spray/.test(f)) return 'inhalation';
  if (/ophthalm|eye|otic|ear/.test(f)) return 'ophthalmic';
  if (/cream|oint|gel|lotion|patch|film|transdermal|topical/.test(f)) return 'topical';
  if (/tablet|capsule|oral|chew|lozenge|powder/.test(f)) return 'oral';
  return 'other';
}

function extractShortageStrength(presentation) {
  if (!presentation) return null;
  const m = String(presentation).match(/\b(\d*(?:\.\d+)?)\s*(mg|mcg|ug|ml|g|%)\b/i);
  if (!m || !m[1]) return null;
  const num = m[1].startsWith('.') ? `0${m[1]}` : m[1];
  const unit = m[2].toLowerCase() === 'ug' ? 'mcg' : m[2].toLowerCase();
  return unit === '%' ? `${num}%` : `${num} ${unit}`;
}

function isExtendedRelease(str) {
  return /\b(extended|delayed|sustained|controlled)\s*[- ]?release\b|\b(er|xr|sr|dr|cr|la|cd)\b/i.test(String(str || ''));
}

/**
 * Sync live FDA Drug Shortages and match them STRICTLY to drugs in our catalog.
 * - Replaces stale 'Current' rows so resolved shortages clear immediately.
 * - Enforces route/dosage-form compatibility (oral vs injection vs inhalation vs ophthalmic vs topical).
 * - Enforces extended-release vs immediate-release compatibility and exact strength compatibility.
 * - Stores the specific affected strength + dosage form so the UI only warns on the exact affected dose.
 * - Excludes FDA entries explicitly marked availability="Available".
 */
async function ingestLiveShortages(db) {
  const shortages = await fetchLiveFdaShortages();
  if (shortages.length === 0) return { matched: 0, fetched: 0 };

  const allDrugs = db.prepare('SELECT id, generic_name, brand_name, dosage_form, strength FROM drugs').all();

  // Clear previously cached 'Current' shortages so resolved shortages never linger and cause false panic
  db.prepare("DELETE FROM drug_shortages WHERE status = 'Current'").run();

  const findExisting = db.prepare(
    'SELECT id FROM drug_shortages WHERE drug_id = ? AND status = ? AND generic_name = ? AND COALESCE(dosage_form, \'\') = ?'
  );
  const insertShortage = db.prepare(`
    INSERT INTO drug_shortages (
      drug_id, generic_name, dosage_form, status, reason, shortage_start_date, updated_at
    ) VALUES (?, ?, ?, 'Current', ?, ?, datetime('now'))
  `);

  let matched = 0;
  for (const s of shortages) {
    if ((s.status || '').toLowerCase() !== 'current') continue;
    const avail = (s.availability || '').toLowerCase().trim();
    if (avail === 'available') continue;

    const genLower = (s.generic_name || '').toLowerCase().trim();
    if (!genLower) continue;

    const presentation = String(s.presentation || '');
    const shortageFormRaw = String(s.dosage_form || '');
    const shortageBucket = classifyDosageBucket(shortageFormRaw || presentation || genLower);
    const shortageStrength = extractShortageStrength(presentation);
    const shortageIsEr = isExtendedRelease(`${shortageFormRaw} ${presentation} ${genLower}`);
    const shortageIsTablet = /\btablet/i.test(`${shortageFormRaw} ${presentation}`);
    const shortageIsCapsule = /\bcapsule/i.test(`${shortageFormRaw} ${presentation}`);

    const formattedForm = [shortageStrength, shortageFormRaw].filter(Boolean).join(' • ') || null;

    // Find all matching drugs in our catalog with compatible dosage form, release type, and strength
    const matchingDrugs = allDrugs.filter(d => {
      const drugGen = (d.generic_name || '').toLowerCase().trim();
      const firstWord = drugGen.split(/[\s,/]+/)[0];
      if (firstWord.length < 5) return false;

      const wordRegex = new RegExp(`\\b${firstWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
      if (!wordRegex.test(genLower)) return false;

      // Single-ingredient vs multi-ingredient combo check
      const drugIsCombo = drugGen.includes(',') || drugGen.includes(' and ');
      const shortageIsCombo = genLower.includes(',') || genLower.includes(' and ') || genLower.includes('/');
      if (drugIsCombo !== shortageIsCombo) return false;

      // Route/dosage-form bucket check (oral vs injection vs inhalation vs ophthalmic vs topical)
      const drugForm = String(d.dosage_form || '');
      const drugBucket = classifyDosageBucket(drugForm);
      if (shortageBucket !== 'unknown' && drugBucket !== 'unknown' && shortageBucket !== drugBucket) {
        return false;
      }

      // Oral tablet vs capsule & extended-release vs immediate-release check
      if (shortageBucket === 'oral' && drugBucket === 'oral') {
        const drugIsEr = isExtendedRelease(`${d.brand_name || ''} ${drugForm}`);
        if (shortageIsEr !== drugIsEr) return false;
        const drugIsTablet = /\btablet/i.test(drugForm);
        const drugIsCapsule = /\bcapsule/i.test(drugForm);
        if ((shortageIsTablet && drugIsCapsule && !drugIsTablet) || (shortageIsCapsule && drugIsTablet && !drugIsCapsule)) {
          return false;
        }
      }

      // Strength compatibility: if shortage specifies a strength and drug lists strengths, require match
      if (shortageStrength && d.strength) {
        const drugStrengthsNorm = String(d.strength)
          .toLowerCase()
          .replace(/\s+/g, ' ');
        if (!drugStrengthsNorm.includes(shortageStrength.toLowerCase())) {
          return false;
        }
      }

      return true;
    });

    for (const drug of matchingDrugs) {
      const existing = findExisting.get(drug.id, 'Current', s.generic_name, formattedForm || '');
      if (!existing) {
        insertShortage.run(
          drug.id,
          s.generic_name,
          formattedForm,
          s.shortage_reason || 'Reported by FDA Drug Shortages',
          formatFdaDate(s.initial_posting_date)
        );
        matched++;
      }
    }
  }

  recordIngestionRun(db, {
    feedName: 'live_fda_shortages',
    status: 'success',
    recordsProcessed: matched,
    notes: `Scanned ${shortages.length} active FDA shortages (strict form+ER+strength match)`,
  });

  return { matched, fetched: shortages.length };
}

/**
 * Run full live cross-referenced ingestion across a seed list of drugs.
 */
async function runLiveIngestion(db, seedList, options = {}) {
  const delayMs = options.delayMs ?? 150;
  const summary = {
    drugsProcessed: 0,
    drugsSkipped: 0,
    regulatoryRecords: 0,
    ndcRecords: 0,
    nadacRecords: 0,
    dailyMedRecords: 0,
    anomaliesRejected: 0,
    shortagesMatched: 0,
  };

  for (const seed of seedList) {
    const res = await ingestLiveDrug(db, seed);
    if (res.skipped) {
      summary.drugsSkipped++;
    } else {
      summary.drugsProcessed++;
      summary.regulatoryRecords += res.regulatoryCount;
      summary.ndcRecords += res.ndcCount;
      summary.nadacRecords += res.nadacCount;
      summary.dailyMedRecords += res.dailyMedCount;
      summary.anomaliesRejected += res.anomaliesRejected;
    }
    if (delayMs > 0) {
      await new Promise(r => setTimeout(r, delayMs));
    }
  }

  const shortageRes = await ingestLiveShortages(db);
  summary.shortagesMatched = shortageRes.matched;

  recordIngestionRun(db, {
    feedName: 'live_multi_source_sync',
    status: 'success',
    recordsProcessed: summary.drugsProcessed,
    anomaliesRejected: summary.anomaliesRejected,
    notes: `Cross-referenced RxNorm, OpenFDA Drugs@FDA, OpenFDA NDC, CMS NADAC, DailyMed, FDA Shortages`,
  });

  return summary;
}

function toTitleCase(str) {
  if (!str) return null;
  return str
    .toLowerCase()
    .split(' ')
    .map(w => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
}

function parseNumericStrength(str) {
  const m = String(str).match(/(\d+(?:\.\d+)?)\s*(mcg|ug|mg|g)?/i);
  if (!m) return Number.MAX_SAFE_INTEGER;
  const value = Number.parseFloat(m[1]);
  const unit = (m[2] || '').toLowerCase();
  // Sort in mg-equivalent so "25 mcg" sorts before "1 mg"
  if (unit === 'mcg' || unit === 'ug') return value / 1000;
  if (unit === 'g') return value * 1000;
  return value;
}

function formatStrengthNumber(num) {
  return Number(num.toFixed(3)).toString();
}

/**
 * Canonicalize unit spelling in a strength label (display value otherwise unchanged):
 *   "25 ug" -> "25 mcg", "100 [iu]/ml" / "100 unt/ml" -> "100 units/ml", "1000 mcg" -> "1 mg"
 */
function canonicalizeStrength(raw) {
  if (!raw) return raw;
  const canonPart = (part) => {
    const p = String(part)
      .toLowerCase()
      .replace(/\[iu\]|\biu\b|\bunt\b|\bunits?\b/g, 'units')
      .replace(/\bug\b|µg|\bmcg\b/g, 'mcg')
      .replace(/\s+/g, ' ')
      .trim();
    const m = p.match(/^(\d*(?:\.\d+)?)\s*(mg|mcg)(\s*\/.*)?$/);
    if (!m || m[1] === '') return p;
    let value = Number.parseFloat(m[1]);
    let unit = m[2];
    if (unit === 'mcg' && value >= 1000) { value = value / 1000; unit = 'mg'; }
    const rest = (m[3] || '').replace(/\s*\/\s*/, '/');
    // Preserve full precision (e.g. 0.00125 mg/actuat) — never round clinical strengths
    return `${Number(value.toPrecision(10))} ${unit}${rest}`;
  };
  return String(raw).split(/\s\/\s/).map(canonPart).join(' / ');
}

/** mg-equivalent identity key so "0.025 mg" and "25 mcg" are recognized as the same strength. */
function strengthIdentityKey(label) {
  return String(label).split(/\s\/\s/).map(part => {
    const m = String(part).match(/^(\d*(?:\.\d+)?)\s*(mg|mcg)(\/.*)?$/);
    if (!m || m[1] === '') return part;
    const mg = m[2] === 'mcg' ? Number.parseFloat(m[1]) / 1000 : Number.parseFloat(m[1]);
    return `${Number(mg.toFixed(6))}mg${m[3] || ''}`;
  }).join(' / ');
}

/**
 * Collapse equivalent strengths (e.g. "0.025 mg" + "25 mcg") into one label.
 * Prefers the mcg label when the source itself published one (e.g. levothyroxine "25 mcg").
 */
function dedupeStrengths(labels) {
  const byKey = new Map();
  for (const raw of labels) {
    const label = canonicalizeStrength(raw);
    if (!label) continue;
    const key = strengthIdentityKey(label);
    const existing = byKey.get(key);
    if (!existing || (/\bmg\b/.test(existing) && /\bmcg\b/.test(label))) byKey.set(key, label);
  }
  return [...byKey.values()];
}

function normalizeDosageFormLabel(rawForm, rawRoute = '') {
  const f = `${rawForm || ''} ${rawRoute || ''}`.toLowerCase();
  if (!f.trim()) return 'Oral';
  if (/ophthalm|eye/.test(f)) return 'Eye Drops';
  if (/otic|ear/.test(f)) return 'Ear Drops';
  if (/inhal|aerosol|nebul|diskus|ellipta|metered|spray/.test(f)) return 'Inhaler / Spray';
  if (/inject|intraven|infus|syringe|cartridge|vial|ampul|subcut|intramusc|auto-injector/.test(f)) return 'Injectable';
  if (/patch|transdermal/.test(f)) return 'Patch';
  if (/cream|oint|gel|lotion|foam|shampoo|topical/.test(f)) return 'Topical';
  if (/tablet/.test(f)) {
    if (/extended|sustained|controlled/.test(f)) return 'Extended-Release Tablet';
    if (/delayed/.test(f)) return 'Delayed-Release Tablet';
    if (/disintegrat|odt/.test(f)) return 'Orally Disintegrating Tablet';
    if (/chew/.test(f)) return 'Chewable Tablet';
    return 'Oral Tablet';
  }
  if (/capsule/.test(f)) {
    if (/extended|sustained|controlled/.test(f)) return 'Extended-Release Capsule';
    if (/delayed/.test(f)) return 'Delayed-Release Capsule';
    return 'Oral Capsule';
  }
  if (/solution|syrup|suspension|elixir|liquid|concentrate|drops/.test(f)) return 'Oral Solution';
  if (/granule|powder|packet/.test(f)) return 'Oral Powder / Granules';
  return 'Oral';
}

function extractStrengthFromNdcRecord(r) {
  if (!Array.isArray(r.active_ingredients) || r.active_ingredients.length === 0) return null;

  const isMixedAmphetamine =
    r.active_ingredients.length >= 2 &&
    r.active_ingredients.every(ai => (ai.name || '').toLowerCase().includes('amphetamine'));

  if (isMixedAmphetamine) {
    let totalMg = 0;
    let valid = true;
    for (const ai of r.active_ingredients) {
      const m = String(ai.strength || '').match(/(\d+(?:\.\d+)?)\s*mg/i);
      if (!m) {
        valid = false;
        break;
      }
      totalMg += Number.parseFloat(m[1]);
    }
    if (valid && totalMg > 0) {
      return `${formatStrengthNumber(totalMg)} mg`;
    }
  }

  const combined = r.active_ingredients
    .map(ai =>
      (ai.strength || '')
        .toLowerCase()
        .replace(/\/1\b/g, '')
        .replace(/(^|[\s\/])\.(\d)/g, '$10.$2')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean)
    .join(' / ');
  return combined || null;
}

/**
 * Group official FDA strengths strictly by their exact Dosage Form (e.g. Oral Tablet,
 * Extended-Release Capsule, Oral Solution, Injectable) sorted ascending within each form.
 */
function extractDosageOptions(ndcResults) {
  const formMap = new Map();
  for (const r of (ndcResults || [])) {
    const strength = extractStrengthFromNdcRecord(r);
    if (!strength) continue;
    const routeStr = Array.isArray(r.route) ? r.route.join(' ') : (r.route || '');
    const formLabel = normalizeDosageFormLabel(r.dosage_form, routeStr);
    if (!formMap.has(formLabel)) {
      formMap.set(formLabel, new Set());
    }
    formMap.get(formLabel).add(canonicalizeStrength(strength));
  }

  const preferredOrder = [
    'Oral Tablet',
    'Extended-Release Tablet',
    'Delayed-Release Tablet',
    'Orally Disintegrating Tablet',
    'Chewable Tablet',
    'Oral Capsule',
    'Extended-Release Capsule',
    'Delayed-Release Capsule',
    'Oral Solution',
    'Oral Powder / Granules',
    'Inhaler / Spray',
    'Topical',
    'Patch',
    'Eye Drops',
    'Ear Drops',
    'Injectable',
  ];

  const ordered = [];
  for (const form of preferredOrder) {
    if (formMap.has(form)) {
      ordered.push({
        form,
        strengths: dedupeStrengths(formMap.get(form)).sort((a, b) => parseNumericStrength(a) - parseNumericStrength(b)),
      });
      formMap.delete(form);
    }
  }
  for (const [form, set] of formMap.entries()) {
    ordered.push({
      form,
      strengths: dedupeStrengths(set).sort((a, b) => parseNumericStrength(a) - parseNumericStrength(b)),
    });
  }
  return ordered;
}

/**
 * Extract clean, clinician-accurate total strengths from OpenFDA NDC results & RxNav concepts.
 * Handles mixed-salt medications (e.g. Mydayis / Adderall: 4 equal amphetamine salts summed to
 * 12.5 mg, 25 mg, 37.5 mg, 50 mg), ignores bare container volumes (e.g. "1 ML"), and sorts numerically ascending.
 */
function extractCleanStrengths(ndcResults, rxConcepts = []) {
  const strengthSet = new Set();

  for (const r of ndcResults) {
    const s = extractStrengthFromNdcRecord(r);
    if (s) strengthSet.add(s);
  }

  // Cross-check NLM RxNav SBD/SCD concepts to catch any strengths missing from NDC sample.
  // NOTE: Strictly match real dose/concentration units (MG, MCG, G, %, UNT, MG/ML, etc.) —
  // NEVER bare container volumes like "1 ML" or "3 ML" from "1 ML propranolol 1 MG/ML Injection"!
  const rxStrengthRegex = /\b(\d*(?:\.\d+)?\s*(?:MG|MCG|G|%|UNT)(?:\s*\/\s*\d*(?:\.\d+)?\s*(?:ML|MG|G|ACTUAT))?)\b/i;

  for (const prop of rxConcepts) {
    const name = prop.name || '';
    if (name.toLowerCase().includes('amphetamine') && name.includes('/')) {
      const matches = [...name.matchAll(/(\d+(?:\.\d+)?)\s*MG/gi)];
      if (matches.length >= 2) {
        const sum = matches.reduce((acc, m) => acc + Number.parseFloat(m[1]), 0);
        if (sum > 0) strengthSet.add(`${formatStrengthNumber(sum)} mg`);
        continue;
      }
    }
    if (isMultiIngredientRxNormName(name)) {
      const parts = name.split(/\s\/\s/).map(part => {
        const pm = part.match(rxStrengthRegex);
        if (!pm) return null;
        const norm = pm[1]
          .toLowerCase()
          .replace(/(^|[\s\/])\.(\d)/g, '$10.$2')
          .replace(/\s+/g, ' ')
          .trim();
        return /^\d/.test(norm) ? norm : null;
      }).filter(Boolean);
      if (parts.length >= 2) {
        strengthSet.add(canonicalizeStrength(parts.join(' / ')));
      }
      continue;
    }
    const m = name.match(rxStrengthRegex);
    if (m) {
      const norm = m[1]
        .toLowerCase()
        .replace(/(^|[\s\/])\.(\d)/g, '$10.$2')
        .replace(/\s+/g, ' ')
        .trim();
      if (/^\d/.test(norm)) {
        strengthSet.add(norm);
      }
    }
  }

  return dedupeStrengths(strengthSet).sort((a, b) => parseNumericStrength(a) - parseNumericStrength(b));
}

/**
 * Check whether an OpenFDA NDC record matches expectedIngredients.
 * - Handles kit/auto-injector BLA rows whose active_ingredients array is omitted
 *   by falling back to parseExpectedIngredients(record.generic_name) (e.g. Humira).
 * - Accepts an exact Rx NDA/BLA brand match (e.g. Depakote = Divalproex Sodium)
 *   even when RxNorm's IN relation collapses a prodrug/coordination compound to its
 *   base ion (valproate), while still rejecting non-exact combo brands (Micardis HCT).
 */
function ndcRecordMatchesExpected(record, expectedIngredients, cleanLower = null) {
  if (!record) return false;
  const expected = Array.isArray(expectedIngredients)
    ? expectedIngredients
    : parseExpectedIngredients(expectedIngredients);
  if (expected.length === 0) return true;

  const candIngs = Array.isArray(record.active_ingredients) && record.active_ingredients.length > 0
    ? record.active_ingredients
    : parseExpectedIngredients(record.generic_name);

  if (matchesExpectedIngredients(candIngs, expected)) return true;

  const isRx = (record.product_type || '').toUpperCase().includes('PRESCRIPTION');
  const isNdaOrBla = record.marketing_category === 'NDA' || record.marketing_category === 'BLA';
  const isExactBrand = Boolean(cleanLower && (record.brand_name || '').trim().toLowerCase() === cleanLower);
  if (isRx && isNdaOrBla && isExactBrand && candIngs.length > 0) {
    return true;
  }
  return false;
}

/**
 * OpenFDA names some products' strengths as separate brands under ONE application
 * ("Catapres-TTS-1", "-2", "-3" = 0.1/0.2/0.3 mg/day, all NDA018891). Using the primary
 * record's name made the drug's brand depend on which strength OpenFDA listed first.
 * Returns the shared base ("Catapres-TTS") when the primary's brand ends in a number and at
 * least two brand names under the same application differ only by that trailing number;
 * otherwise null. Release suffixes (Toprol-XL, Cardizem CD) never match.
 */
function strengthIndexedBrandBase(primary, results) {
  const brand = String(primary?.brand_name || '').trim();
  const m = brand.match(/^(.*?\S)[\s-]+\d+$/);
  if (!m || !primary.application_number) return null;
  const base = m[1];
  const baseLower = base.toLowerCase();
  const variants = new Set(
    results
      .filter(r => r.application_number === primary.application_number)
      .map(r => String(r.brand_name || '').trim().toLowerCase())
      .filter(b => b.startsWith(baseLower) && /^[\s-]+\d+$/.test(b.slice(baseLower.length)))
  );
  return variants.size >= 2 ? base : null;
}

/**
 * For a strength-indexed base ("Catapres-TTS"), prefer RxNorm's bracketed brand when it is the
 * leading word(s) of the base and its SBDs contain the product's ingredients ("[Catapres]"
 * clonidine patches), so discovery and the seed list name the drug the same way.
 */
async function resolveRxNormBrandForBase(base, activeIngredientNames) {
  const words = base.split(/[\s-]+/).filter(Boolean);
  const ings = activeIngredientNames.map(n => normalizeIngredientName(n)).filter(Boolean);
  for (let n = words.length; n >= 1; n--) {
    const candidate = words.slice(0, n).join(' ');
    const data = await fetchJsonSafe(`https://rxnav.nlm.nih.gov/REST/drugs.json?name=${encodeURIComponent(candidate)}`);
    const sbds = (data?.drugGroup?.conceptGroup || [])
      .filter(g => g.tty === 'SBD')
      .flatMap(g => g.conceptProperties || []);
    for (const p of sbds) {
      const b = extractRxNormBrand(p.name);
      const nameLower = String(p.name || '').toLowerCase();
      if (!b || ings.length === 0 || !ings.every(i => nameLower.includes(i))) continue;
      const baseLower = base.toLowerCase();
      if (baseLower === b || baseLower.startsWith(`${b}-`) || baseLower.startsWith(`${b} `)) {
        return p.name.match(/\[([^\]]+)\]\s*$/)[1].trim();
      }
    }
  }
  return null;
}

/**
 * OpenFDA dosage_form a query's own form word asks for, mirroring filterRxNormConcepts:
 * "HFA" is a metered dose inhaler ("AEROSOL, METERED"), "ODT"/"SoluTab" a disintegrating tablet.
 */
const QUERY_FORM_REQUESTS = [
  { query: /\bhfa\b/i, ndcForm: /\bAEROSOL\b/i },
  { query: BRAND_ODT_REQUEST_REGEX, ndcForm: /\bDISINTEGRATING\b/i },
];

/**
 * False when the query asks for a form that no product in the payload has. The loose one-word
 * fallback otherwise swaps a discontinued product for a sibling: "ProAir HFA" (no active NDCs)
 * became the ProAir Digihaler from the "ProAir" search. Rejecting it sends the query down the
 * discontinued-brand path (RxNorm ingredients -> active generic NDCs).
 */
function ndcPayloadHasRequestedForm(payload, query) {
  const list = payload?.results || [];
  return QUERY_FORM_REQUESTS
    .filter(req => req.query.test(query))
    .every(req => list.some(r => req.ndcForm.test(r.dosage_form || '')));
}

/**
 * True when an OpenFDA brand_name is just the generic name, salt included or not. Generic
 * labelers list warfarin as brand "Warfarin Sodium" while the canonical generic is "warfarin";
 * an exact string compare made "Warfarin" a branded drug named "Warfarin Sodium".
 */
function isGenericNameAsBrand(rawBrand, canonicalGeneric) {
  if (!rawBrand || !canonicalGeneric) return false;
  if (rawBrand.trim().toLowerCase() === canonicalGeneric.trim().toLowerCase()) return true;
  const brandNorm = normalizeIngredientName(rawBrand);
  return Boolean(brandNorm) && brandNorm === normalizeIngredientName(canonicalGeneric);
}

/**
 * Resolve canonical drugs.generic_name from the selected primary OpenFDA NDC record.
 * Strips FDA 4-letter biosimilar suffixes (e.g. "adalimumab-bwwd") when resolving a
 * reference biologic brand (e.g. "Humira") that fell back to a biosimilar listing,
 * while preserving the suffix when the user explicitly queried a biosimilar brand ("Hadlima").
 */
function resolveCanonicalGenericName(primary, { drugType = 'small_molecule', expectedIngredients = [], cleanQuery = '', legacyBrandAlias = null } = {}) {
  let canonicalGeneric = (primary?.generic_name || '').trim().toLowerCase();
  if (!canonicalGeneric) return '';
  if (drugType === 'biologic' && /-[a-z]{4}$/.test(canonicalGeneric)) {
    const cleanLower = String(cleanQuery || '').trim().toLowerCase();
    const isExactBiosimilarBrand = !legacyBrandAlias &&
      Boolean(cleanLower && (primary?.brand_name || '').trim().toLowerCase() === cleanLower);
    const expUnsuffixed = expectedIngredients.length === 1 && !/-[a-z]{4}$/i.test(expectedIngredients[0]);
    if (!isExactBiosimilarBrand && (legacyBrandAlias || expUnsuffixed)) {
      canonicalGeneric = canonicalGeneric.replace(/-[a-z]{4}$/, '');
    }
  }
  return canonicalGeneric;
}

/**
 * Live On-Demand Discovery & Canonical Cross-Reference:
 * Resolves a user search term strictly to an official FDA/RxNorm canonical drug
 * (user text is NEVER stored as the medication name), deduplicates by canonical name/RXCUI,
 * collects ALL official dosages into one record, runs 6-source ingestion + 2-signal detection,
 * and saves it to SQLite for instant future lookups.
 */
async function discoverAndIngestDrug(db, rawQuery, options = {}) {
  const clean = String(rawQuery || '').replace(/[^a-zA-Z0-9\s\-]/g, '').trim();
  if (clean.length < 3 || clean.length > 80) return null;

  const cleanLower = clean.toLowerCase();
  const term = encodeURIComponent(`"${clean}"`);
  // 1. Resolve canonical brand/generic/strengths via OpenFDA NDC (up to 100 finished products) + RxNav
  let [ndcData, rxData] = await Promise.all([
    fetchJsonSafe(
      `https://api.fda.gov/drug/ndc.json?search=finished:true+AND+(brand_name:${term}+OR+generic_name:${term})&limit=100`
    ),
    fetchJsonSafe(`https://rxnav.nlm.nih.gov/REST/drugs.json?name=${encodeURIComponent(clean)}`),
  ]);

  // Extract authoritative RxNorm exact-brand SBD ingredients if the user searched a brand name
  // (e.g. Flomax -> SBD "... [Flomax]" -> ['tamsulosin']; Jalyn -> SBD "... [Jalyn]" -> ['dutasteride', 'tamsulosin'])
  let expectedIngredients = [];
  const allInitialRxConcepts = (rxData?.drugGroup?.conceptGroup || [])
    .filter(g => g.tty === 'SBD' || g.tty === 'SCD' || g.tty === 'BPCK')
    .flatMap(g => g.conceptProperties || []);
  const exactRxBrandSbd = allInitialRxConcepts.find(p => extractRxNormBrand(p.name) === cleanLower);
  if (exactRxBrandSbd?.rxcui) {
    expectedIngredients = await fetchRxNormIngredients(exactRxBrandSbd.rxcui);
  }

  // Helper: verify that an OpenFDA NDC payload actually contains at least one product
  // matching expectedIngredients (e.g. searching "Micardis" returns only 2-ingredient
  // "Micardis HCT" in active NDCs, so we must trigger Fallback 2 for single-ingredient telmisartan!)
  const hasIngredientMatchingNdc = (payload) => {
    const list = payload?.results || [];
    if (list.length === 0) return false;
    if (expectedIngredients.length === 0) return true;
    return list.some(r => ndcRecordMatchesExpected(r, expectedIngredients, cleanLower));
  };

  // Fallback: unquoted token search if exact phrase missed
  if (!hasIngredientMatchingNdc(ndcData)) {
    const loose = encodeURIComponent(clean.split(' ')[0]);
    const looseData = await fetchJsonSafe(
      `https://api.fda.gov/drug/ndc.json?search=finished:true+AND+(brand_name:${loose}+OR+generic_name:${loose})&limit=100`
    );
    if (hasIngredientMatchingNdc(looseData) && ndcPayloadHasRequestedForm(looseData, clean)) {
      ndcData = looseData;
    }
  }

  // Fallback 2: Discontinued legacy brand names (e.g., Glucophage -> metformin, Prinivil -> lisinopril,
  // Flomax -> tamsulosin, Micardis -> telmisartan where only Micardis HCT remains in active NDCs)
  // Resolve the legacy brand via RxNav SBD/BN -> exact Ingredient (IN) set, then pull active generic NDCs!
  let legacyBrandAlias = null;
  if (!hasIngredientMatchingNdc(ndcData)) {
    let ingNames = expectedIngredients;
    if (ingNames.length === 0) {
      const rxcuiLookup = await fetchJsonSafe(
        `https://rxnav.nlm.nih.gov/REST/rxcui.json?name=${encodeURIComponent(clean)}&search=2`
      );
      const candidateId = rxcuiLookup?.idGroup?.rxnormId?.[0];
      if (candidateId) {
        ingNames = await fetchRxNormIngredients(candidateId);
      }
    }
    if (ingNames.length > 0) {
      expectedIngredients = ingNames;
      legacyBrandAlias = toTitleCase(clean);
      const ndcSearchClause = ingNames
        .map(ing => `generic_name:${encodeURIComponent(`"${ing}"`)}`)
        .join('+AND+');
      ndcData = await fetchJsonSafe(
        `https://api.fda.gov/drug/ndc.json?search=finished:true+AND+${ndcSearchClause}&limit=100`
      );
      if (!rxData?.drugGroup?.conceptGroup?.length) {
        rxData = await fetchJsonSafe(
          `https://rxnav.nlm.nih.gov/REST/drugs.json?name=${encodeURIComponent(ingNames.join(' '))}`
        );
      }
    }
  }

  const rawResults = ndcData?.results || [];
  if (rawResults.length === 0) {
    // Fallback 3: Official NLM RxNav spelling suggestions for minor typos (e.g. "pramapexole" -> "pramipexole")
    if (!options._fromSpellingSuggestion) {
      const spellData = await fetchJsonSafe(
        `https://rxnav.nlm.nih.gov/REST/spellingsuggestions.json?name=${encodeURIComponent(clean)}`
      );
      const suggestion = spellData?.suggestionGroup?.suggestionList?.suggestion?.[0];
      if (suggestion && suggestion.toLowerCase() !== cleanLower) {
        return discoverAndIngestDrug(db, suggestion, { ...options, _fromSpellingSuggestion: true });
      }
    }
    return null;
  }

  const isRx = (r) => (r.product_type || '').toUpperCase().includes('PRESCRIPTION');
  const isNdaOrBla = (r) => r.marketing_category === 'NDA' || r.marketing_category === 'BLA';
  const isExactBrand = (r) => (r.brand_name || '').trim().toLowerCase() === cleanLower;
  const isExactGeneric = (r) => (r.generic_name || '').trim().toLowerCase() === cleanLower;

  // If no RxNorm brand SBD was matched AND there is no distinct brand match
  // (where brand_name is NOT itself one of the generic ingredients — e.g. "Propranolol" vs
  // "Propranolol Hydrochloride" or "Ibuprofen" vs "Ibuprofen and Diphenhydramine" is a generic search,
  // NOT a distinct brand!), derive expectedIngredients from the query so multi-ingredient combos
  // (e.g. Jalyn, Talicia, Inderide, OTC ibuprofen cold combos) can NEVER pollute a single-ingredient generic!
  const isDistinctBrand = (r) => {
    if (!isRx(r) || !isNdaOrBla(r) || !isExactBrand(r)) return false;
    const brandNorm = normalizeIngredientName(r.brand_name);
    const genIngs = parseExpectedIngredients(r.generic_name);
    if (genIngs.length === 0) return false;
    return brandNorm && !genIngs.some(g => ingredientTokensMatch(g, brandNorm));
  };

  if (expectedIngredients.length === 0 && !rawResults.some(isDistinctBrand)) {
    const queryIngredients = parseExpectedIngredients(clean);
    if (
      queryIngredients.length > 0 &&
      rawResults.some(r => matchesExpectedIngredients(r.active_ingredients, queryIngredients))
    ) {
      expectedIngredients = queryIngredients;
    }
  }

  // Strictly filter OpenFDA NDC candidates to the exact active ingredient count & moieties!
  // For Flomax (['tamsulosin']), this eliminates Jalyn (['dutasteride', 'tamsulosin']) BEFORE
  // primary selection AND BEFORE strength extraction!
  const ingredientMatchedResults =
    expectedIngredients.length > 0
      ? rawResults.filter(r => ndcRecordMatchesExpected(r, expectedIngredients, cleanLower))
      : rawResults;
  const results = ingredientMatchedResults.length > 0 ? ingredientMatchedResults : rawResults;

  const rawRxConcepts = (rxData?.drugGroup?.conceptGroup || [])
    .filter(g => g.tty === 'SBD' || g.tty === 'SCD')
    .flatMap(g => g.conceptProperties || []);
  const rxConcepts =
    expectedIngredients.length > 0
      ? filterRxNormConcepts(rawRxConcepts, {
          brandName: legacyBrandAlias || (exactRxBrandSbd ? clean : null),
          expectedIngredients,
        })
      : rawRxConcepts;

  // Pick the best canonical match from the ingredient-verified candidate set:
  // 1. Prefer exact brand match + Prescription NDA/BLA (avoiding OTC variants like "Prilosec Otc")
  // 2. If user searched an exact generic name (e.g. "Omeprazole", "Tamsulosin"), prefer exact generic match
  // 3. Prefer unsuffixed reference biologic BLA over biosimilar 4-letter suffix BLA
  // 4. For legacy brands (where brand NDA is discontinued), prefer Rx NDA/BLA or Rx ANDA within the exact ingredient set
  const primary =
    results.find(r => isRx(r) && isNdaOrBla(r) && isExactBrand(r)) ||
    results.find(r => isRx(r) && isExactGeneric(r) && isNdaOrBla(r)) ||
    results.find(r => isRx(r) && isExactGeneric(r)) ||
    results.find(r => isRx(r) && isNdaOrBla(r) && !/-[a-z]{4}$/i.test(r.generic_name || '')) ||
    results.find(r => isRx(r) && isNdaOrBla(r)) ||
    results.find(r => isRx(r) && isExactBrand(r)) ||
    results.find(r => isRx(r)) ||
    results.find(r => isNdaOrBla(r)) ||
    results[0];

  const drugType = (primary.marketing_category || '').includes('BLA') ? 'biologic' : 'small_molecule';
  const canonicalGeneric = resolveCanonicalGenericName(primary, {
    drugType,
    expectedIngredients,
    cleanQuery: clean,
    legacyBrandAlias,
  });
  if (!canonicalGeneric) return null;

  // If an exact Rx NDA/BLA brand match used a distinct FDA generic name from RxNorm's IN
  // (e.g. Depakote NDA = "divalproex sodium" vs RxNorm IN = "valproate"), trust the FDA NDA's
  // generic_name for downstream ANDA/NDC/NADAC ingredient matching!
  if (isRx(primary) && isNdaOrBla(primary) && isExactBrand(primary)) {
    const primaryIngs = parseExpectedIngredients(canonicalGeneric);
    if (primaryIngs.length > 0 && !matchesExpectedIngredients(primaryIngs, expectedIngredients)) {
      expectedIngredients = primaryIngs;
    }
  }

  // For pure generic ANDA searches (where brand_name === generic_name), keep brand_name null
  let rawBrand = primary.brand_name ? primary.brand_name.trim() : null;
  let strengthBase = legacyBrandAlias ? null : strengthIndexedBrandBase(primary, results);
  // A strength-specific query ("Catapres-tts-1") only returns that strength's records, so look up
  // the application's other brand names (only for brands ending in a separate number).
  if (!legacyBrandAlias && !strengthBase && /[\s-]\d+$/.test(rawBrand || '') && primary.application_number) {
    const appData = await fetchJsonSafe(
      `https://api.fda.gov/drug/ndc.json?search=application_number:${encodeURIComponent(`"${primary.application_number}"`)}&limit=100`
    );
    strengthBase = strengthIndexedBrandBase(primary, appData?.results || []);
  }
  if (strengthBase) {
    const ingredientNames = (primary.active_ingredients || []).map(a => a.name || '');
    rawBrand = (await resolveRxNormBrandForBase(strengthBase, ingredientNames)) || strengthBase;
  }
  const isUnbrandedGeneric = !legacyBrandAlias && isGenericNameAsBrand(rawBrand, canonicalGeneric);
  const canonicalBrand = legacyBrandAlias || (isUnbrandedGeneric ? null : (rawBrand ? toTitleCase(rawBrand) : null));
  const dosageForm = primary.dosage_form ? primary.dosage_form.toLowerCase() : null;

  // For unbranded generic searches, extract known FDA/RxNorm reference brand names
  // (e.g. propranolol -> ["Inderal", "Inderal LA", "Hemangeol"], tamsulosin -> ["Flomax"])
  // strictly from ingredient-verified RxNorm SBDs and OpenFDA NDAs!
  const referenceBrandSet = new Map(); // lower -> display Title Case
  if (!canonicalBrand) {
    const genNorm = normalizeIngredientName(canonicalGeneric);
    const addRefBrand = (raw) => {
      if (!raw) return;
      const trimmed = String(raw).trim();
      if (trimmed.length < 3 || trimmed.length > 40) return;
      const norm = normalizeIngredientName(trimmed);
      if (!norm || norm === genNorm || trimmed.toLowerCase() === canonicalGeneric) return;
      const key = trimmed.toLowerCase();
      if (!referenceBrandSet.has(key)) {
        referenceBrandSet.set(key, toTitleCase(trimmed));
      }
    };
    for (const p of rxConcepts) {
      const m = String(p.name || '').match(/\[([^\]]+)\]\s*$/);
      if (m) addRefBrand(m[1]);
    }
    for (const r of results) {
      if ((r.marketing_category === 'NDA' || r.marketing_category === 'BLA') && r.brand_name) {
        addRefBrand(r.brand_name);
      }
    }
  }
  const referenceBrands = [...referenceBrandSet.values()].slice(0, 5);

  // Deduplicate ALL official strengths cleanly (strictly from ingredient-matched results & RxNorm concepts!)
  // and build exact FDA Dosage Form -> Strengths groups so multi-form drugs (e.g. propranolol) never lose oral doses!
  const dosageOptions = extractDosageOptions(results);
  const allStrengths = extractCleanStrengths(results, rxConcepts);
  const combinedStrengths = allStrengths.slice(0, 30).join(', ') || null;

  // Check if this canonical drug already exists (prefer explicit rxcui on forceRefresh,
  // otherwise match by brand_name when present so distinct brands never collide!)
  const existing = (options.rxcui ? prepareDrugByRxcuiLookup(db)(options.rxcui) : null) ||
    (canonicalBrand
      ? db.prepare('SELECT * FROM drugs WHERE LOWER(brand_name) = LOWER(?)').get(canonicalBrand)
      : db.prepare('SELECT * FROM drugs WHERE brand_name IS NULL AND LOWER(generic_name) = LOWER(?)').get(canonicalGeneric));

  if (existing && !options.forceRefresh) {
    if (combinedStrengths && combinedStrengths.length > (existing.strength || '').length) {
      db.prepare("UPDATE drugs SET strength = ?, dosage_options = COALESCE(?, dosage_options), reference_brands = COALESCE(?, reference_brands), updated_at = datetime('now') WHERE id = ?")
        .run(
          combinedStrengths,
          dosageOptions.length > 0 ? JSON.stringify(dosageOptions) : null,
          referenceBrands.length > 0 ? JSON.stringify(referenceBrands) : null,
          existing.id
        );
      return db.prepare('SELECT * FROM drugs WHERE id = ?').get(existing.id);
    }
    return existing;
  }

  // Run full 6-source cross-referenced live ingestion (only clear stale rows after live API confirms match)
  // Preserve the original launch-detection timestamp across forced refreshes so a routine
  // re-audit never re-announces an already-known generic launch as a "new" alert.
  let priorLaunchDetectedAt = null;
  if (existing && options.forceRefresh && results.length > 0) {
    priorLaunchDetectedAt = db.prepare(
      "SELECT MIN(detected_at) AS first FROM alert_events WHERE drug_id = ? AND event_type = 'commercial_generic_launch'"
    ).get(existing.id)?.first || null;
    db.prepare('DELETE FROM generic_status WHERE drug_id = ?').run(existing.id);
    db.prepare('DELETE FROM market_availability WHERE drug_id = ?').run(existing.id);
    db.prepare('DELETE FROM alert_events WHERE drug_id = ?').run(existing.id);
  }
  const ingestRes = await ingestLiveDrug(db, {
    rxcui: existing?.rxcui,
    brand_name: canonicalBrand,
    generic_name: canonicalGeneric,
    expected_ingredients: expectedIngredients.length > 0 ? expectedIngredients : undefined,
    drug_type: drugType,
    dosage_form: dosageForm,
    strength: combinedStrengths,
    dosage_options: dosageOptions,
    reference_brands: referenceBrands,
    from_discovery: true,
  });
  // Resolved to a drug already in the catalog under another name: return that drug untouched
  if (ingestRes.reason === 'rxcui_held_by_other_brand' && ingestRes.owner_id) {
    return db.prepare('SELECT * FROM drugs WHERE id = ?').get(ingestRes.owner_id) || null;
  }

  if (ingestRes.skipped || !ingestRes.rxcui) return null;

  const savedDrug = db.prepare('SELECT * FROM drugs WHERE rxcui = ?').get(ingestRes.rxcui);
  if (!savedDrug) return null;

  // Immediately evaluate 2-signal commercial generic launch for the newly discovered drug
  const { GenericLaunchDetector } = require('../detector');
  const detector = new GenericLaunchDetector(db);
  detector.evaluateDrug(savedDrug, {
    persistAlert: true,
    ...(priorLaunchDetectedAt ? { detectedAt: priorLaunchDetectedAt } : {}),
  });

  return savedDrug;
}

/**
 * Incrementally seed ONLY missing drugs from a seed list (leaving existing rows untouched).
 * Uses discoverAndIngestDrug so every newly seeded medication gets full FDA dosage_options,
 * reference_brands, strict ingredient matching, and 2-signal generic launch evaluation.
 */
async function seedMissingDrugs(db, seedList, options = {}) {
  const delayMs = options.delayMs ?? 350;
  const maxPerRun = options.maxPerRun ?? seedList.length;

  const existingRows = db.prepare('SELECT brand_name, generic_name FROM drugs').all();
  const existingBrands = new Set(
    existingRows.map(r => (r.brand_name || '').trim().toLowerCase()).filter(Boolean)
  );
  const existingUnbrandedGenerics = new Set(
    existingRows
      .filter(r => !r.brand_name || !r.brand_name.trim())
      .map(r => normalizeIngredientName(r.generic_name))
      .filter(Boolean)
  );

  const missing = seedList.filter(seed => {
    const b = (seed.brand_name || '').trim().toLowerCase();
    if (b) return !existingBrands.has(b);
    const gNorm = normalizeIngredientName(seed.generic_name);
    return gNorm && !existingUnbrandedGenerics.has(gNorm);
  }).slice(0, maxPerRun);

  const summary = {
    totalInSeedList: seedList.length,
    missingCount: missing.length,
    seeded: 0,
    skipped: 0,
    errors: 0,
  };

  if (missing.length === 0) return summary;

  for (let i = 0; i < missing.length; i++) {
    const seed = missing[i];
    const query = (seed.brand_name || seed.generic_name || '').trim();
    if (!query) continue;
    try {
      const saved = await discoverAndIngestDrug(db, query);
      if (saved) {
        summary.seeded++;
      } else {
        summary.skipped++;
      }
    } catch (err) {
      summary.errors++;
      console.error(`[SeedMissing] Error seeding "${query}":`, err.message);
    }
    if (delayMs > 0 && i < missing.length - 1) {
      await new Promise(r => setTimeout(r, delayMs));
    }
  }

  recordIngestionRun(db, {
    feedName: 'incremental_seed',
    status: summary.errors === 0 ? 'success' : 'warning',
    recordsProcessed: summary.seeded,
    notes: `seeded=${summary.seeded}/${summary.missingCount} missing (skipped=${summary.skipped}, errors=${summary.errors})`,
  });

  return summary;
}

module.exports = {
  runLiveIngestion,
  seedMissingDrugs,
  ingestLiveDrug,
  ingestLiveShortages,
  discoverAndIngestDrug,
  normalizeIngredientName,
  parseExpectedIngredients,
  matchesExpectedIngredients,
  isMultiIngredientRxNormName,
  extractRxNormBrand,
  filterRxNormConcepts,
  extractRxNormDosageForm,
  resolveCanonicalDosageForm,
  strengthIndexedBrandBase,
  resolveRxNormBrandForBase,
  dropUnmarketedIrConcepts,
  extractRxNormStrength,
  matchesNadacIngredientProfile,
  buildNadacQueryTokens,
  ndcRecordMatchesExpected,
  resolveCanonicalGenericName,
  isGenericNameAsBrand,
  ndcPayloadHasRequestedForm,
  canonicalizeStrength,
  dedupeStrengths,
};

