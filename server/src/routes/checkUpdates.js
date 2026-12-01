const express = require('express');
const config = require('../config');
const { evaluateSubstitutionStatus, calculateMatchedSavings, evaluateGenericAvailability, distinctBrandName, isBrandMarketRow } = require('../detector/rules');
const { getDataFreshness } = require('../ingestion');
const { prepareDrugByRxcuiLookup } = require('../db');

/**
 * Anonymous Check Updates Endpoint
 * Privacy-first: No user ID, account, IP logging, or PII tracked or stored.
 * 
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {express.Router}
 */
function createCheckUpdatesRouter(db) {
  const router = express.Router();

  // Resolves current rxcuis AND previous (aliased) ones, so watchlists stored on-device survive rxcui corrections
  const findDrugByRxcui = prepareDrugByRxcuiLookup(db);
  const getAlertsForDrug = db.prepare(`
    SELECT * FROM alert_events 
    WHERE drug_id = ? AND detected_at > ?
    ORDER BY detected_at DESC
  `);
  const getAllAlertsForDrug = db.prepare(`
    SELECT * FROM alert_events 
    WHERE drug_id = ?
    ORDER BY detected_at DESC
  `);
  const getGenericStatusForDrug = db.prepare(`
    SELECT * FROM generic_status 
    WHERE drug_id = ? AND is_approved_generic = 1
  `);
  const getMarketForDrug = db.prepare(`
    SELECT * FROM market_availability 
    WHERE drug_id = ?
  `);
  const getShortagesForDrug = db.prepare(`
    SELECT * FROM drug_shortages 
    WHERE drug_id = ? AND status = 'Current'
  `);

  router.post('/check-updates', (req, res) => {
    const { rxcuis, last_checked } = req.body || {};

    // 1. Strict Validation: Array of strings
    if (!Array.isArray(rxcuis) || rxcuis.length === 0) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'Must provide an array of rxcuis to check for updates.'
      });
    }

    // 2. Strict Bounds Checking: Max RXCUIs to prevent memory exhaustion
    if (rxcuis.length > config.MAX_RXCUIS_PER_CHECK) {
      return res.status(400).json({
        error: 'Bad Request',
        message: `Maximum allowed rxcuis per check is ${config.MAX_RXCUIS_PER_CHECK}.`
      });
    }

    // 3. Strictly validate and deduplicate each rxcui (numeric 1-12 digits)
    const uniqueRxcuis = [];
    const seenRxcuis = new Set();
    for (const rxcui of rxcuis) {
      if (typeof rxcui !== 'string' && typeof rxcui !== 'number') {
        return res.status(400).json({
          error: 'Bad Request',
          message: 'Each rxcui must be a string or number.'
        });
      }
      const cleanRxcui = String(rxcui).trim();
      if (!/^\d{1,12}$/.test(cleanRxcui)) {
        return res.status(400).json({
          error: 'Bad Request',
          message: 'Each rxcui must be a numeric RxNorm concept identifier.'
        });
      }
      if (!seenRxcuis.has(cleanRxcui)) {
        seenRxcuis.add(cleanRxcui);
        uniqueRxcuis.push(cleanRxcui);
      }
    }

    // 4. Validate last_checked timestamp if provided
    let lastCheckedDate = '1970-01-01T00:00:00Z';
    if (last_checked) {
      if (typeof last_checked !== 'string' || isNaN(Date.parse(last_checked))) {
        return res.status(400).json({
          error: 'Bad Request',
          message: 'last_checked must be a valid ISO-8601 date string.'
        });
      }
      lastCheckedDate = last_checked;
    }

    const checkedAt = new Date().toISOString();
    const results = [];
    let totalUpdatesFound = 0;

    for (const rxcui of uniqueRxcuis) {
      const drug = findDrugByRxcui(rxcui);
      if (!drug) {
        continue;
      }

      const alertsSince = getAlertsForDrug.all(drug.id, lastCheckedDate);
      const allAlerts = getAllAlertsForDrug.all(drug.id);
      const genericRows = getGenericStatusForDrug.all(drug.id);
      const marketRows = getMarketForDrug.all(drug.id);
      const activeShortages = getShortagesForDrug.all(drug.id);

      const today = checkedAt.split('T')[0];

      // One shared definition (detector/rules.js) so the app, public pages and launch alerts
      // agree. Previously any generic_status row counted as "approved" (even unapproved or
      // future-dated ones) and every BLA product counted as a biosimilar.
      const availability = evaluateGenericAvailability(drug, genericRows, marketRows, today);
      const hasApprovedGeneric = availability.approved;
      const commercialGenericAvailable = availability.available;
      const substitution = evaluateSubstitutionStatus(genericRows, drug.drug_type);
      const genericManufacturers = [
        ...new Set(
          genericRows
            .map(g => (g.applicant || '').trim())
            .filter(Boolean)
        )
      ].slice(0, 6);

      // Build human-readable official verification sources
      const sourceSet = new Set(['NLM RxNorm']);
      for (const g of genericRows) {
        if (g.source === 'orange_book') sourceSet.add('FDA Orange Book');
        if (g.source === 'purple_book') sourceSet.add('FDA Purple Book');
      }
      for (const m of marketRows) {
        if (m.source === 'openfda_ndc') sourceSet.add('OpenFDA NDC Directory');
        if (m.source === 'cms_nadac') sourceSet.add('CMS NADAC Pricing');
        if (m.source === 'dailymed') sourceSet.add('NLM DailyMed SPL');
      }
      if (activeShortages.length > 0) sourceSet.add('FDA Drug Shortages');

      // Strength-matched brand vs generic NADAC comparison (same strength, form & pricing unit only).
      // Unmatched rows never produce a savings % so mismatched strengths cannot inflate claims.
      const matchedSavings = calculateMatchedSavings(marketRows, { brandName: distinctBrandName(drug) });
      const brandPrice = matchedSavings.brandPrice;
      const latestGenericPrice = matchedSavings.genericPrice;
      const estimatedSavingsPct = matchedSavings.savingsPct;
      // Date of the newest generic pharmacy price, so clients and the eval can tell a
      // current price from a stale one (CMS publishes NADAC weekly).
      const brandForRows = distinctBrandName(drug);
      const genericNadacAsOf = marketRows
        .filter(m => m.source === 'cms_nadac' && m.nadac_effective_date && m.nadac_effective_date <= today && !isBrandMarketRow(m, brandForRows))
        .map(m => m.nadac_effective_date)
        .sort()
        .pop() || null;

      const formattedAlerts = alertsSince.map(a => ({
        id: a.id,
        event_type: a.event_type,
        signal_summary: a.signal_summary,
        details: JSON.parse(a.signal_details),
        confidence_score: a.confidence_score,
        detected_at: a.detected_at
      }));

      totalUpdatesFound += formattedAlerts.length;

      results.push({
        // Echo the rxcui the client sent: the app matches results (and strips chaff) by it.
        // canonical_rxcui is the corrected current concept when the requested one is an alias.
        rxcui,
        canonical_rxcui: drug.rxcui,
        brand_name: drug.brand_name,
        generic_name: drug.generic_name,
        drug_type: drug.drug_type,
        dosage_form: drug.dosage_form,
        strength: drug.strength,
        dosage_options: (() => {
          if (!drug.dosage_options) return null;
          try {
            return JSON.parse(drug.dosage_options);
          } catch (_) {
            return null;
          }
        })(),
        reference_brands: (() => {
          if (!drug.reference_brands) return [];
          try {
            return JSON.parse(drug.reference_brands);
          } catch (_) {
            return [];
          }
        })(),
        has_approved_generic: hasApprovedGeneric,
        commercial_generic_available: commercialGenericAvailable,
        substitution_status: commercialGenericAvailable ? substitution.substitution_status : 'brand_only',
        te_code: substitution.te_code,
        biosimilar_status: substitution.biosimilar_status,
        verification_sources: [...sourceSet],
        generic_manufacturers_count: genericRows.length,
        generic_manufacturers: genericManufacturers,
        pricing: {
          brand_nadac_unit_price: brandPrice,
          generic_nadac_unit_price: latestGenericPrice,
          estimated_savings_pct: estimatedSavingsPct,
          generic_nadac_as_of: genericNadacAsOf
        },
        has_active_shortage: activeShortages.length > 0,
        active_shortage_details: activeShortages.map(s => ({
          status: s.status,
          dosage_form: s.dosage_form || null,
          reason: s.reason,
          start_date: s.shortage_start_date
        })),
        new_alerts_count: formattedAlerts.length,
        alerts: formattedAlerts,
        total_historical_alerts_count: allAlerts.length
      });
    }

    return res.json({
      success: true,
      checked_at: checkedAt,
      data_freshness: getDataFreshness(db),
      updates_found: totalUpdatesFound,
      drugs: results
    });
  });

  return router;
}

module.exports = {
  createCheckUpdatesRouter
};
