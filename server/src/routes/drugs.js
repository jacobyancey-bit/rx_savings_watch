const express = require('express');
const config = require('../config');
const { discoverAndIngestDrug } = require('../ingestion/live_feeds');
const { prepareDrugByRxcuiLookup } = require('../db');
const {
  getVerifiedPartnersForDrug,
  getConfiguredDiscountCard,
  getBrandAssistanceForDrug,
  recordPartnerClick,
} = require('../services/partnerResolver');

const RXCUI_PATTERN = /^\d{1,12}$/;
const ALLOWED_FLAG_TYPES = new Set([
  'missing_dosage',
  'generic_available',
  'brand_only_now',
  'price_looks_off',
  'shortage_incorrect',
]);
const NEGATIVE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CACHE_ENTRIES = 500;

function escapeLike(str) {
  return str.replace(/[\\%_]/g, '\\$&');
}

/**
 * Bounded Levenshtein edit distance for strict local typo fallback.
 * Returns maxDist + 1 early when distance exceeds maxDist.
 */
function boundedEditDistance(a, b, maxDist) {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function findFuzzyCatalogMatches(allDrugs, rawQuery, limit) {
  const q = rawQuery.toLowerCase().trim();
  // Require single alphabetic word >= 4 chars (keeps non-drugs / multi-word phrases / numbers out)
  if (q.length < 4 || !/^[a-z-]+$/.test(q)) return [];

  const maxDist = q.length >= 8 ? 2 : 1;
  const scored = [];

  for (const drug of allDrugs) {
    const candidates = [];
    if (drug.brand_name) {
      candidates.push(drug.brand_name.toLowerCase().trim());
      for (const tok of drug.brand_name.toLowerCase().split(/[^a-z-]+/)) {
        if (tok.length >= 4) candidates.push(tok);
      }
    }
    if (drug.generic_name) {
      for (const tok of drug.generic_name.toLowerCase().split(/[^a-z-]+/)) {
        if (tok.length >= 4) candidates.push(tok);
      }
    }

    let bestDist = maxDist + 1;
    for (const cand of candidates) {
      // Must share first letter to prevent unrelated short-word collisions
      if (cand[0] !== q[0]) continue;
      const d = boundedEditDistance(q, cand, maxDist);
      const maxLen = Math.max(q.length, cand.length);
      if (d <= maxDist && d / maxLen <= 0.25 && d < bestDist) {
        bestDist = d;
      }
    }

    if (bestDist <= maxDist) {
      scored.push({ drug, dist: bestDist });
    }
  }

  scored.sort((a, b) => {
    if (a.dist !== b.dist) return a.dist - b.dist;
    const na = (a.drug.brand_name || a.drug.generic_name || '').toLowerCase();
    const nb = (b.drug.brand_name || b.drug.generic_name || '').toLowerCase();
    return na.localeCompare(nb);
  });

  return scored.slice(0, limit).map((s) => s.drug);
}

/**
 * Drug details and lookup router with search, pagination, and abuse-protected live discovery
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {express.Router}
 */
function createDrugsRouter(db) {
  const router = express.Router();

  // Bounded in-memory caches to prevent outbound API flooding & duplicate concurrent lookups
  const negativeCache = new Map(); // queryLower -> expiresAtMs
  const inFlightLookups = new Map(); // queryLower -> Promise<object|null>
  const ipDiscoveryBuckets = new Map(); // ip -> { count, resetAt }
  const ipFlagBuckets = new Map(); // ip -> { count, resetAt }
  const FLAG_MAX_PER_IP = 10;

  function canSubmitFlagForIp(ip) {
    const now = Date.now();
    if (ipFlagBuckets.size > MAX_CACHE_ENTRIES) {
      for (const [k, v] of ipFlagBuckets) {
        if (v.resetAt <= now) ipFlagBuckets.delete(k);
      }
    }
    const bucket = ipFlagBuckets.get(ip);
    if (!bucket || bucket.resetAt <= now) {
      ipFlagBuckets.set(ip, { count: 1, resetAt: now + config.RATE_LIMIT_WINDOW_MS });
      return true;
    }
    if (bucket.count >= FLAG_MAX_PER_IP) return false;
    bucket.count++;
    return true;
  }

  function canRunLiveDiscoveryForIp(ip) {
    const now = Date.now();
    if (ipDiscoveryBuckets.size > MAX_CACHE_ENTRIES) {
      for (const [k, v] of ipDiscoveryBuckets) {
        if (v.resetAt <= now) ipDiscoveryBuckets.delete(k);
      }
    }
    const bucket = ipDiscoveryBuckets.get(ip);
    if (!bucket || bucket.resetAt <= now) {
      ipDiscoveryBuckets.set(ip, { count: 1, resetAt: now + config.RATE_LIMIT_WINDOW_MS });
      return true;
    }
    if (bucket.count >= config.LIVE_DISCOVERY_MAX_PER_IP) {
      return false;
    }
    bucket.count++;
    return true;
  }

  // Resolves current rxcuis AND previous (aliased) ones, so watchlists stored on-device survive rxcui corrections
  const findDrugByRxcui = prepareDrugByRxcuiLookup(db);
  const getGenericStatus = db.prepare('SELECT * FROM generic_status WHERE drug_id = ?');
  const getMarket = db.prepare('SELECT * FROM market_availability WHERE drug_id = ?');
  const getShortages = db.prepare('SELECT * FROM drug_shortages WHERE drug_id = ?');
  const getAlerts = db.prepare('SELECT * FROM alert_events WHERE drug_id = ? ORDER BY detected_at DESC');

  const searchDrugsStmt = db.prepare(`
    SELECT * FROM drugs 
    WHERE brand_name LIKE ? ESCAPE '\\'
       OR generic_name LIKE ? ESCAPE '\\'
       OR rxcui LIKE ? ESCAPE '\\'
    -- Relevance first: exact name, then names starting with the query, then the query at the
    -- start of a later word, then anywhere. Alphabetical alone ranked Nexium (esOMEPRAZOLE)
    -- above Prilosec (omeprazole) for "omeprazole".
    ORDER BY
      CASE
        WHEN LOWER(brand_name) = LOWER(?) OR LOWER(generic_name) = LOWER(?) THEN 0
        WHEN brand_name LIKE ? ESCAPE '\\' OR generic_name LIKE ? ESCAPE '\\' THEN 1
        WHEN brand_name LIKE ? ESCAPE '\\' OR generic_name LIKE ? ESCAPE '\\' THEN 2
        ELSE 3
      END ASC,
      LOWER(COALESCE(NULLIF(TRIM(brand_name), ''), generic_name)) ASC
    LIMIT ? OFFSET ?
  `);

  const countSearchDrugsStmt = db.prepare(`
    SELECT count(*) as total FROM drugs 
    WHERE brand_name LIKE ? ESCAPE '\\'
       OR generic_name LIKE ? ESCAPE '\\'
       OR rxcui LIKE ? ESCAPE '\\'
  `);
  const listAllDrugsStmt = db.prepare('SELECT * FROM drugs');

  async function handleDrugSearch(req, res, { rawQuery, rawLimit, rawOffset, rawLive }) {
    const query = rawQuery ? String(rawQuery).trim().slice(0, 80) : '';
    const limit = Math.min(Math.max(parseInt(rawLimit, 10) || 50, 1), 500);
    const offset = Math.max(parseInt(rawOffset, 10) || 0, 0);
    const allowLive = rawLive !== false && rawLive !== 'false' && process.env.NODE_ENV !== 'test';

    const pattern = `%${escapeLike(query)}%`;
    const prefix = `${escapeLike(query)}%`;
    const wordPrefix = `% ${escapeLike(query)}%`;
    let drugs = searchDrugsStmt.all(
      pattern, pattern, pattern,
      query, query, prefix, prefix, wordPrefix, wordPrefix,
      limit, offset,
    );
    let totalCount = countSearchDrugsStmt.get(pattern, pattern, pattern).total;
    let discoveredLive = false;

    // Fast local fuzzy typo fallback before hitting external federal APIs
    if (drugs.length === 0 && offset === 0 && query.length >= 4) {
      const fuzzyMatches = findFuzzyCatalogMatches(listAllDrugsStmt.all(), query, limit);
      if (fuzzyMatches.length > 0) {
        drugs = fuzzyMatches;
        totalCount = fuzzyMatches.length;
      }
    }

    // On-demand canonical federal cross-reference with negative-caching & per-IP abuse cap
    const queryKey = query.toLowerCase();
    const negExpires = negativeCache.get(queryKey);
    const isNegativelyCached = negExpires !== undefined && negExpires > Date.now();

    if (drugs.length === 0 && query.length >= 3 && offset === 0 && allowLive && !isNegativelyCached) {
      const clientIp = req.ip || 'unknown';
      if (canRunLiveDiscoveryForIp(clientIp)) {
        try {
          let lookupPromise = inFlightLookups.get(queryKey);
          if (!lookupPromise) {
            lookupPromise = discoverAndIngestDrug(db, query).finally(() => {
              inFlightLookups.delete(queryKey);
            });
            inFlightLookups.set(queryKey, lookupPromise);
          }

          const discovered = await lookupPromise;
          if (discovered) {
            discoveredLive = true;
            drugs = [discovered];
            totalCount = 1;
          } else {
            if (negativeCache.size >= MAX_CACHE_ENTRIES) {
              negativeCache.clear();
            }
            negativeCache.set(queryKey, Date.now() + NEGATIVE_CACHE_TTL_MS);
          }
        } catch (err) {
          console.error('[DrugsRouter] Live discovery error:', err.message);
        }
      }
    }

    res.json({
      query,
      count: drugs.length,
      total: totalCount,
      limit,
      offset,
      discovered_live: discoveredLive,
      drugs
    });
  }

  // Privacy-hardened POST search: keeps drug queries out of HTTP URL access logs
  router.post('/drugs/search', async (req, res) => {
    const body = req.body || {};
    return handleDrugSearch(req, res, {
      rawQuery: body.q,
      rawLimit: body.limit,
      rawOffset: body.offset,
      rawLive: body.live,
    });
  });

  // Privacy-hardened POST partners lookup: keeps RxCUIs out of HTTP URL access logs
  router.post('/drugs/partners', async (req, res) => {
    const rxcui = String(req.body?.rxcui || '').trim();
    return handlePartnersLookup(req, res, rxcui);
  });

  // Zero-PII outbound partner click counter: accepts ONLY an allowlisted partner_id.
  // Stores plain monthly totals (partner_id, year_month, count) with no drug, user, or IP data.
  router.post('/partners/click', (req, res) => {
    const result = recordPartnerClick(db, req.body?.partner_id);
    if (!result.recorded) {
      return res.status(400).json({ error: 'Bad Request', message: 'Invalid partner_id.' });
    }
    return res.json(result);
  });

  // Unfiltered catalog listing only (limit/offset). Search terms are NEVER accepted in the URL:
  // use POST /api/drugs/search so drug names stay out of HTTP access logs.
  router.get('/drugs', async (req, res) => {
    if (typeof req.query.q === 'string' && req.query.q.trim().length > 0) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'Search queries must be sent via POST /api/drugs/search.'
      });
    }
    return handleDrugSearch(req, res, {
      rawQuery: '',
      rawLimit: req.query.limit,
      rawOffset: req.query.offset,
      rawLive: false,
    });
  });

  // Privacy-hardened POST drug detail lookup (RxCUI in body, never in the URL)
  router.post('/drugs/detail', (req, res) => {
    const rxcui = String(req.body?.rxcui || '').trim();
    if (!RXCUI_PATTERN.test(rxcui)) {
      return res.status(400).json({ error: 'Bad Request', message: 'Invalid RxCUI format.' });
    }

    const drug = findDrugByRxcui(rxcui);
    if (!drug) {
      return res.status(404).json({ error: 'Drug not found' });
    }

    const genericStatus = getGenericStatus.all(drug.id);
    const market = getMarket.all(drug.id);
    const shortages = getShortages.all(drug.id);
    const alerts = getAlerts.all(drug.id).map(a => ({
      ...a,
      signal_details: JSON.parse(a.signal_details)
    }));

    res.json({
      ...drug,
      // Echo the requested rxcui (clients key watchlists by it); canonical_rxcui is the current concept
      rxcui,
      canonical_rxcui: drug.rxcui,
      generic_status: genericStatus,
      market_availability: market,
      shortages,
      alerts
    });
  });

  // Zero-PII anonymous data quality flag endpoint (strict enum, no free-text)
  const insertFlagStmt = db.prepare(`
    INSERT INTO data_flags (drug_id, rxcui, issue_type)
    VALUES (?, ?, ?)
  `);

  // Privacy-hardened POST flag: RxCUI travels in the JSON body, never in the URL path
  router.post('/drugs/flag', (req, res) => {
    const clientIp = req.ip || 'unknown';
    if (!canSubmitFlagForIp(clientIp)) {
      return res.status(429).json({
        error: 'Too Many Requests',
        message: 'Too many data flags submitted. Please try again later.'
      });
    }

    const rxcui = String(req.body?.rxcui || '').trim();
    if (!RXCUI_PATTERN.test(rxcui)) {
      return res.status(400).json({ error: 'Bad Request', message: 'Invalid RxCUI format.' });
    }

    const issueType = String(req.body?.issue_type || '').trim();
    if (!ALLOWED_FLAG_TYPES.has(issueType)) {
      return res.status(400).json({ error: 'Bad Request', message: 'Invalid issue_type.' });
    }

    const drug = findDrugByRxcui(rxcui);
    if (!drug) {
      return res.status(404).json({ error: 'Drug not found' });
    }

    insertFlagStmt.run(drug.id, rxcui, issueType);

    // Self-healing: if user flagged missing dosage, generic availability, or false-positive brand-only, trigger background refresh
    if (
      (issueType === 'missing_dosage' || issueType === 'generic_available' || issueType === 'brand_only_now') &&
      process.env.NODE_ENV !== 'test'
    ) {
      const clientIp = req.ip || 'unknown';
      if (canRunLiveDiscoveryForIp(clientIp)) {
        discoverAndIngestDrug(db, drug.brand_name || drug.generic_name, { forceRefresh: true, rxcui: drug.rxcui })
          .catch(err => console.error('[DrugsRouter] Flag-triggered refresh error:', err.message));
      }
    }

    res.status(201).json({
      success: true,
      message: 'Thank you. Flag recorded anonymously with zero personal data.'
    });
  });

  async function handlePartnersLookup(req, res, rxcui) {
    if (!RXCUI_PATTERN.test(rxcui)) {
      return res.status(400).json({ error: 'Bad Request', message: 'Invalid RxCUI format.' });
    }

    const drug = findDrugByRxcui(rxcui);
    if (!drug) {
      return res.status(404).json({ error: 'Drug not found' });
    }

    const hasGenericApproved = db.prepare(
      'SELECT 1 FROM generic_status WHERE drug_id = ? AND is_approved_generic = 1 LIMIT 1'
    ).get(drug.id) != null;

    const discountCard = getConfiguredDiscountCard();
    const brandAssistance = getBrandAssistanceForDrug(drug, hasGenericApproved);

    try {
      const partners = await getVerifiedPartnersForDrug(db, drug);
      res.json({
        rxcui,
        partners,
        discount_card: discountCard,
        brand_assistance: brandAssistance,
      });
    } catch (err) {
      console.error('[DrugsRouter] Partner resolution error:', err.message);
      res.json({
        rxcui,
        partners: [],
        discount_card: discountCard,
        brand_assistance: brandAssistance,
      });
    }
  }

  return router;
}

module.exports = {
  createDrugsRouter
};
