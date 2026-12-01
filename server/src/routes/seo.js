const express = require('express');
const { getVerifiedPartnersForDrug } = require('../services/partnerResolver');
const { calculateMatchedSavings, evaluateGenericAvailability } = require('../detector/rules');

const DRUG_LIST_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/** Human-readable label for a strengthFormKey match, e.g. "10mg|tab|EA" -> "10 mg tablet (per EA)". */
function describeMatchedKey(key) {
  if (!key) return '';
  const [strength, form, unit] = String(key).split('|');
  const strengthLabel = strength.replace(/^([d.]+)(MG|UNIT|%|G)/, (_, v, u) => `${v} ${u.toLowerCase()}`);
  const forms = { tab: 'tablet', cap: 'capsule', liq: 'liquid', inh: 'inhaler', inj: 'injection', other: '' };
  const isEr = form.startsWith('er-');
  const formLabel = forms[form.replace(/^er-/, '')] ?? '';
  return [strengthLabel, isEr ? 'extended-release' : '', formLabel].filter(Boolean).join(' ') + (unit ? ` (per ${unit})` : '');
}

const SITE_ORIGIN = 'https://rx.dangling-dice-studios.com';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function drugSlug(drug) {
  const base = (drug.brand_name && drug.brand_name.trim()) ? drug.brand_name.trim() : (drug.generic_name || '').trim();
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || String(drug.rxcui || 'medication');
}

function renderLayout({ title, description, canonicalUrl, jsonLd, bodyHtml }) {
  const ldScript = jsonLd
    ? `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="referrer" content="no-referrer">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}">
  <meta property="og:site_name" content="Rx Savings Watch">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta name="theme-color" content="#0F5132">
  ${ldScript}
  <style>
    :root { --teal: #0F5132; --teal-dark: #0A3622; --bg: #FAF9F6; --card: #FFFFFF; --text: #11181C; --muted: #59636E; --border: #E5E4E0; --subtle: #F3F2EE; --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.55; -webkit-font-smoothing: antialiased; }
    header { background: var(--bg); border-bottom: 1px solid var(--border); padding: 14px 20px; position: sticky; top: 0; z-index: 10; }
    .nav { max-width: 1040px; margin: 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
    .brand { display: flex; align-items: center; gap: 10px; text-decoration: none; color: var(--text); font-weight: 700; font-size: 16px; letter-spacing: -0.02em; }
    .brand-badge { background: var(--teal); color: #fff; font-family: var(--mono); padding: 4px 8px; border-radius: 5px; font-size: 12px; letter-spacing: 0.04em; }
    .nav-links { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; }
    .nav-links a { text-decoration: none; color: var(--teal); font-weight: 600; font-size: 14px; }
    .btn { display: inline-flex; align-items: center; gap: 8px; background: var(--teal); color: #fff !important; padding: 9px 16px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 14px; }
    .btn:hover { background: var(--teal-dark); }
    .btn-outline { display: inline-flex; align-items: center; gap: 8px; background: var(--card); color: var(--text) !important; border: 1px solid #757D7A; padding: 9px 14px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 14px; }
    .btn-outline:hover { background: var(--subtle); }
    main { max-width: 1040px; margin: 0 auto; padding: 28px 20px 56px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 22px; margin-bottom: 18px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 18px; }
    .pill { display: inline-block; font-family: var(--mono); padding: 3px 9px; border-radius: 4px; font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
    .pill-green { background: #ECFDF5; color: #065F46; border: 1px solid #A7F3D0; }
    .pill-slate { background: var(--subtle); color: #364148; border: 1px solid var(--border); }
    .pill-amber { background: #FEFCE8; color: #854D0E; border: 1px solid #FDE047; }
    h1 { margin: 8px 0 6px; font-size: 28px; line-height: 1.2; letter-spacing: -0.02em; }
    h2 { margin: 0 0 10px; font-size: 17px; letter-spacing: -0.01em; }
    .muted { color: var(--muted); font-size: 14px; }
    .btn-row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
    .dir-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
    .dir-item { display: block; background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 14px; text-decoration: none; color: var(--text); transition: border-color 150ms cubic-bezier(0.16, 1, 0.3, 1); }
    .dir-item:hover { border-color: var(--teal); }
    .breadcrumb { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--muted); margin-bottom: 14px; flex-wrap: wrap; }
    .breadcrumb a { color: var(--teal); text-decoration: none; font-weight: 600; }
    .breadcrumb a:hover { text-decoration: underline; }
    .mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
    .micro { font-family: var(--mono); font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
    .meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--border); }
    .meta-cell dt { font-family: var(--mono); font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin-bottom: 2px; }
    .meta-cell dd { margin: 0; font-weight: 600; font-size: 14px; color: var(--text); font-variant-numeric: tabular-nums; }
    .table-wrap { overflow-x: auto; margin-top: 12px; border: 1px solid var(--border); border-radius: 6px; }
    table.data-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
    table.data-table th { text-align: left; font-family: var(--mono); font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); background: var(--subtle); padding: 9px 12px; border-bottom: 1px solid var(--border); white-space: nowrap; }
    table.data-table td { padding: 9px 12px; border-bottom: 1px solid var(--border); color: var(--text); vertical-align: top; }
    table.data-table tbody tr:last-child td { border-bottom: 0; }
    table.data-table tr.best-row td { background: #ECFDF5; }
    table.data-table tr.best-row td:first-child { border-left: 4px solid var(--teal); padding-left: 8px; }
    table.data-table td.num, table.data-table th.num { text-align: right; font-family: var(--mono); font-variant-numeric: tabular-nums; white-space: nowrap; }
    .event-list { list-style: none; margin: 10px 0 0; padding: 0; }
    .event-list li { padding: 10px 0; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; gap: 12px; align-items: baseline; flex-wrap: wrap; }
    .event-list li:last-child { border-bottom: 0; padding-bottom: 0; }
    footer { max-width: 1040px; margin: 0 auto; padding: 20px; border-top: 1px solid var(--border); color: var(--muted); font-size: 12.5px; text-align: center; }
  </style>
</head>
<body>
  <header>
    <div class="nav">
      <a class="brand" href="/">
        <span class="brand-badge">Rx</span>
        <span>Rx Savings Watch</span>
      </a>
      <div class="nav-links">
        <a href="/medications">Medication Directory</a>
        <a class="btn" href="/">Open Free App</a>
      </div>
    </div>
  </header>
  <main>
    ${bodyHtml}
  </main>
  <footer>
    <p><strong>Not a government website.</strong> Rx Savings Watch is an independent application by Dangling Dice Studios™ and is NOT affiliated with, endorsed by, or representing the FDA, NIH/NLM, CMS, HHS, or any U.S. government agency.</p>
    <p>Public data sources:
      <a href="https://www.accessdata.fda.gov/scripts/cder/ob/" rel="noopener noreferrer">FDA Orange Book</a> •
      <a href="https://www.accessdata.fda.gov/scripts/cder/daf/" rel="noopener noreferrer">Drugs@FDA</a> •
      <a href="https://open.fda.gov/" rel="noopener noreferrer">openFDA</a> •
      <a href="https://www.accessdata.fda.gov/scripts/drugshortages/" rel="noopener noreferrer">FDA Drug Shortages</a> •
      <a href="https://www.nlm.nih.gov/research/umls/rxnorm/" rel="noopener noreferrer">NLM RxNorm</a> •
      <a href="https://dailymed.nlm.nih.gov/" rel="noopener noreferrer">NLM DailyMed</a> •
      <a href="https://data.medicaid.gov/" rel="noopener noreferrer">CMS NADAC</a> •
      <a href="https://npiregistry.cms.hhs.gov/" rel="noopener noreferrer">CMS NPI Registry</a>
    </p>
    <p><strong>Privacy:</strong> No accounts and no ad trackers. Medication cabinets and reminders are stored on your device; anonymous status checks send only public drug codes and are never linked to you.</p>
    <p>Informational only — not medical advice and not insurance. Always verify prescriptions, dosages, and generic substitutions with your doctor or pharmacist. Prices shown are CMS NADAC pharmacy acquisition benchmarks, not what you will pay. As an Amazon Associate, Dangling Dice Studios™ earns from qualifying purchases.</p>
    <p>© 2026 Dangling Dice Studios™</p>
  </footer>
</body>
</html>`;
}

/**
 * Server-rendered SEO router for organic Google discovery (/robots.txt, /sitemap.xml,
 * /medications directory, and /medications/:slug pages).
 * @param {import('node:sqlite').DatabaseSync} db
 */
function createSeoRouter(db) {
  const router = express.Router();

  const listAllDrugsStmt = db.prepare(`
    SELECT d.*,
      (SELECT MAX(is_approved_generic) FROM generic_status gs WHERE gs.drug_id = d.id) AS has_approved_generic,
      (SELECT MAX(CASE WHEN ma.is_commercialized = 1 AND UPPER(COALESCE(ma.marketing_category, '')) IN ('ANDA', 'AUTHORIZED_GENERIC', 'BIOSIMILAR') THEN 1 ELSE 0 END)
         FROM market_availability ma WHERE ma.drug_id = d.id) AS has_commercial_generic,
      (SELECT AVG(ma.nadac_per_unit) FROM market_availability ma
         WHERE ma.drug_id = d.id AND ma.nadac_per_unit IS NOT NULL AND UPPER(COALESCE(ma.marketing_category, '')) IN ('NDA', 'BLA')) AS brand_nadac,
      (SELECT AVG(ma.nadac_per_unit) FROM market_availability ma
         WHERE ma.drug_id = d.id AND ma.nadac_per_unit IS NOT NULL AND UPPER(COALESCE(ma.marketing_category, '')) IN ('ANDA', 'AUTHORIZED_GENERIC', 'BIOSIMILAR')) AS generic_nadac,
      (SELECT COUNT(*) FROM drug_shortages ds WHERE ds.drug_id = d.id AND ds.status = 'Current') AS active_shortages
    FROM drugs d
    ORDER BY LOWER(COALESCE(NULLIF(TRIM(d.brand_name), ''), d.generic_name)) ASC
  `);

  const allGenericStatusStmt = db.prepare('SELECT * FROM generic_status');
  const allMarketRowsStmt = db.prepare('SELECT * FROM market_availability');
  const groupByDrug = (rows) => {
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.drug_id)) map.set(r.drug_id, []);
      map.get(r.drug_id).push(r);
    }
    return map;
  };

  const getMarketRowsStmt = db.prepare(`
    SELECT * FROM market_availability
    WHERE drug_id = ?
    ORDER BY
      CASE WHEN nadac_per_unit IS NOT NULL THEN 0 ELSE 1 END ASC,
      nadac_per_unit ASC,
      nadac_effective_date DESC
  `);

  const getGenericStatusStmt = db.prepare(`
    SELECT source, application_number, applicant, approval_date, is_approved_generic,
           te_code, biosimilar_status, exclusivity_expiry_date, patent_expiry_date
    FROM generic_status
    WHERE drug_id = ?
    ORDER BY is_approved_generic DESC, approval_date ASC
  `);

  const getShortagesStmt = db.prepare(`
    SELECT status, dosage_form, reason, shortage_start_date, shortage_resolved_date
    FROM drug_shortages
    WHERE drug_id = ?
    ORDER BY CASE WHEN status = 'Current' THEN 0 ELSE 1 END ASC, shortage_start_date DESC
    LIMIT 6
  `);

  const getAlertEventsStmt = db.prepare(`
    SELECT event_type, signal_summary, detected_at
    FROM alert_events
    WHERE drug_id = ?
    ORDER BY detected_at DESC
    LIMIT 6
  `);

  /**
   * Selects up to `limit` related drugs for internal linking across /medications/:slug pages.
   * Prioritizes shared active ingredient, same drug_type/route/dosage_form, and same watch status.
   */
  function selectRelatedDrugs(current, allDrugs, limit = 8) {
    const currentSlug = drugSlug(current);
    const currentIng = String(current.active_ingredient || current.generic_name || '').trim().toLowerCase();
    const currentRoot = currentIng.split(/[\s,/]+/)[0] || '';
    const currentHasGen = Boolean(current.has_approved_generic && current.has_commercial_generic);

    const seen = new Set([currentSlug]);
    const scored = [];

    for (const d of allDrugs) {
      const slug = drugSlug(d);
      if (seen.has(slug)) continue;
      seen.add(slug);

      const ing = String(d.active_ingredient || d.generic_name || '').trim().toLowerCase();
      const root = ing.split(/[\s,/]+/)[0] || '';
      const hasGen = Boolean(d.has_approved_generic && d.has_commercial_generic);

      let score = 0;
      if (currentIng && ing && ing === currentIng) score += 12;
      else if (currentRoot && currentRoot.length >= 4 && root === currentRoot) score += 8;
      if (current.drug_type && d.drug_type === current.drug_type) score += 3;
      if (current.route && d.route && d.route.toLowerCase() === current.route.toLowerCase()) score += 2;
      if (current.dosage_form && d.dosage_form && d.dosage_form.toLowerCase() === current.dosage_form.toLowerCase()) score += 2;
      if (hasGen === currentHasGen) score += 1;

      scored.push({ drug: d, slug, score });
    }

    scored.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug));
    return scored.slice(0, limit);
  }

  // Strict CSP for server-rendered medication pages: no executable scripts at all
  // (JSON-LD data blocks are not executed and are unaffected).
  router.use('/medications', (req, res, next) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'self'"
    );
    next();
  });

  // Short-lived in-memory cache: the full directory query runs at most once per TTL instead of
  // on every /sitemap.xml, /medications and /medications/:slug request.
  let drugListCache = null; // { expiresAt, drugs, bySlug }
  function getDrugList() {
    const now = Date.now();
    if (drugListCache && drugListCache.expiresAt > now) return drugListCache;
    const drugs = listAllDrugsStmt.all();
    // Replace the SQL shortcut flags with the shared, stricter definition (dates, brand vs
    // generic, biosimilar maker, independent evidence) so these pages match the app.
    const today = new Date().toISOString().split('T')[0];
    const statusesByDrug = groupByDrug(allGenericStatusStmt.all());
    const marketByDrug = groupByDrug(allMarketRowsStmt.all());
    for (const d of drugs) {
      const availability = evaluateGenericAvailability(
        d,
        statusesByDrug.get(d.id) || [],
        marketByDrug.get(d.id) || [],
        today,
      );
      d.has_approved_generic = availability.approved ? 1 : 0;
      d.has_commercial_generic = availability.commercial.satisfied ? 1 : 0;
    }
    const bySlug = new Map();
    for (const d of drugs) {
      const slug = drugSlug(d);
      if (!bySlug.has(slug)) bySlug.set(slug, d);
    }
    drugListCache = { expiresAt: now + DRUG_LIST_CACHE_TTL_MS, drugs, bySlug };
    return drugListCache;
  }

  router.get('/robots.txt', (req, res) => {
    res.type('text/plain; charset=utf-8');
    res.send([
      'User-agent: *',
      'Allow: /',
      'Allow: /medications',
      'Allow: /medications/',
      'Disallow: /api/',
      `Sitemap: ${SITE_ORIGIN}/sitemap.xml`,
      '',
    ].join('\n'));
  });

  router.get('/sitemap.xml', (req, res) => {
    const { drugs } = getDrugList();
    const today = new Date().toISOString().split('T')[0];
    const seenSlugs = new Set();

    const urls = [
      `  <url><loc>${SITE_ORIGIN}/</loc><lastmod>${today}</lastmod><changefreq>weekly</changefreq><priority>1.0</priority></url>`,
      `  <url><loc>${SITE_ORIGIN}/medications</loc><lastmod>${today}</lastmod><changefreq>daily</changefreq><priority>0.9</priority></url>`,
      `  <url><loc>${SITE_ORIGIN}/partners</loc><lastmod>${today}</lastmod><changefreq>monthly</changefreq><priority>0.8</priority></url>`,
    ];

    for (const d of drugs) {
      const slug = drugSlug(d);
      if (seenSlugs.has(slug)) continue;
      seenSlugs.add(slug);
      const lastmod = (d.updated_at || today).toString().split('T')[0].split(' ')[0];
      urls.push(
        `  <url><loc>${SITE_ORIGIN}/medications/${encodeURIComponent(slug)}</loc><lastmod>${escapeHtml(lastmod)}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority></url>`
      );
    }

    res.type('application/xml; charset=utf-8');
    res.send(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>`
    );
  });

  router.get('/medications', (req, res) => {
    const { drugs } = getDrugList();
    const seenSlugs = new Set();
    const cards = [];

    for (const d of drugs) {
      const slug = drugSlug(d);
      if (seenSlugs.has(slug)) continue;
      seenSlugs.add(slug);
      const displayName = (d.brand_name && d.brand_name.trim()) ? d.brand_name.trim() : d.generic_name;
      const hasGeneric = Boolean(d.has_approved_generic && d.has_commercial_generic);
      const pill = hasGeneric
        ? '<span class="pill pill-green">Generic Available</span>'
        : '<span class="pill pill-slate">Brand-Only Watch</span>';
      cards.push(`
        <a class="dir-item" href="/medications/${encodeURIComponent(slug)}">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
            <strong>${escapeHtml(displayName)}</strong>
            ${pill}
          </div>
          <div class="muted">${escapeHtml(d.generic_name || '')}</div>
        </a>
      `);
    }

    const html = renderLayout({
      title: 'Prescription Generic Availability & Cash Price Directory — Rx Savings Watch',
      description: `Check FDA-approved generic availability, supply shortages, and cash-pay pharmacy coupons for ${seenSlugs.size}+ top U.S. prescriptions—100% free with zero login.`,
      canonicalUrl: `${SITE_ORIGIN}/medications`,
      bodyHtml: `
        <div class="card">
          <h1>Prescription Savings &amp; Generic Directory</h1>
          <p class="muted">Browse ${seenSlugs.size} top U.S. medications for FDA-approved generic availability, supply shortage alerts, and free cash-pay pharmacy coupons. Zero login or tracking required.</p>
          <div class="btn-row">
            <a class="btn" href="/">Open Interactive Medication Cabinet</a>
          </div>
        </div>
        <div class="dir-grid">${cards.join('\n')}</div>
      `,
    });

    res.type('text/html; charset=utf-8').send(html);
  });

  router.get('/medications/:slug', async (req, res) => {
    const requested = String(req.params.slug || '').trim().toLowerCase();
    if (!requested || requested.length > 100) {
      return res.status(404).type('text/plain').send('Medication not found');
    }

    const drug = getDrugList().bySlug.get(requested);
    if (!drug) {
      return res.status(404).type('text/html; charset=utf-8').send(
        renderLayout({
          title: 'Medication Not Found — Rx Savings Watch',
          description: 'Search thousands of FDA-approved medications in Rx Savings Watch.',
          canonicalUrl: `${SITE_ORIGIN}/medications`,
          bodyHtml: `
            <div class="card">
              <h1>Medication Not Found</h1>
              <p class="muted">We couldn't find that medication slug in our directory, but you can search live FDA databases directly inside the app.</p>
              <div class="btn-row">
                <a class="btn" href="/">Search in Rx Savings Watch</a>
                <a class="btn-outline" href="/medications">Browse All Medications</a>
              </div>
            </div>
          `,
        })
      );
    }

    const displayName = (drug.brand_name && drug.brand_name.trim()) ? drug.brand_name.trim() : drug.generic_name;
    const isUnbranded = !drug.brand_name || drug.brand_name.trim().toLowerCase() === String(drug.generic_name || '').trim().toLowerCase();
    const hasGeneric = Boolean(drug.has_approved_generic && drug.has_commercial_generic);
    const hasShortage = Number(drug.active_shortages || 0) > 0;
    const partners = await getVerifiedPartnersForDrug(db, drug).catch(() => []);

    const statusBadge = hasGeneric
      ? '<span class="pill pill-green">FDA Generic Available</span>'
      : '<span class="pill pill-slate">Currently Brand-Name Only</span>';
    const shortageBadge = hasShortage
      ? ' <span class="pill pill-amber">Active FDA Supply Shortage</span>'
      : '';

    const genericGuidance = isUnbranded
      ? `${displayName} is already an FDA-approved generic medication.`
      : hasGeneric
        ? `An FDA-approved commercial generic (${drug.generic_name}) is available. Ask your pharmacist if automatic substitution applies to your prescription.`
        : `${displayName} (${drug.generic_name}) is currently available as brand-name only. Add it to your private Rx Savings Watch cabinet to get alerted when a generic launches.`;

    // Strength-matched NADAC comparison only (same strength, form & pricing unit) — never averages
    // across strengths, so the displayed gap cannot be inflated by mismatched products.
    const marketRows = getMarketRowsStmt.all(drug.id);
    const genericRows = getGenericStatusStmt.all(drug.id);
    const shortageRows = getShortagesStmt.all(drug.id);
    const alertRows = getAlertEventsStmt.all(drug.id);
    const related = selectRelatedDrugs(drug, getDrugList().drugs, 8);

    const pricingLines = [];
    const matched = calculateMatchedSavings(marketRows, { brandName: drug.brand_name });
    if (matched.brandPrice != null && matched.genericPrice != null) {
      const strengthLabel = describeMatchedKey(matched.matchedKey);
      pricingLines.push(`<div><strong>Compared strength:</strong> ${escapeHtml(strengthLabel)}</div>`);
      pricingLines.push(`<div><strong>Brand Acquisition Benchmark (CMS NADAC):</strong> <span class="mono">$${matched.brandPrice.toFixed(2)}</span> / unit</div>`);
      pricingLines.push(`<div><strong>Generic Acquisition Benchmark (CMS NADAC):</strong> <span class="mono">$${matched.genericPrice.toFixed(2)}</span> / unit</div>`);
      if (matched.savingsPct > 0) {
        pricingLines.push(`<div><strong>Brand vs. Generic Acquisition Gap (same strength):</strong> <span class="mono">~${Math.round(matched.savingsPct)}%</span></div>`);
      }
      pricingLines.push(`<div class="muted" style="font-size:12px;">NADAC is the average price pharmacies pay to acquire a drug, not the price you pay. Your actual cost depends on your pharmacy and coverage.</div>`);
    }

    // FDA Orange Book / Purple Book generic approvals, patent & exclusivity timeline
    const approvedGenerics = genericRows.filter((r) => Number(r.is_approved_generic) === 1);
    const earliestGenericDate = approvedGenerics
      .map((r) => r.approval_date)
      .filter(Boolean)
      .sort()[0] || null;
    const teCodes = [...new Set(approvedGenerics.map((r) => r.te_code).filter(Boolean))];
    const applicants = [...new Set(approvedGenerics.map((r) => r.applicant).filter(Boolean))].slice(0, 5);
    const patentDates = genericRows.map((r) => r.patent_expiry_date).filter(Boolean).sort();
    const exclusivityDates = genericRows.map((r) => r.exclusivity_expiry_date).filter(Boolean).sort();
    const latestPatentDate = patentDates.length ? patentDates[patentDates.length - 1] : null;
    const latestExclusivityDate = exclusivityDates.length ? exclusivityDates[exclusivityDates.length - 1] : null;
    const isBiologic = drug.drug_type === 'biologic';
    const fdaBookLabel = isBiologic ? 'FDA Purple Book (Biologics / Biosimilars)' : 'FDA Orange Book (Small-Molecule Generics)';

    const fdaNotesHtml = (() => {
      const items = [];
      if (approvedGenerics.length > 0) {
        items.push(`<li><strong>Approved ${isBiologic ? 'biosimilars' : 'generics'} on file:</strong> <span class="mono">${approvedGenerics.length}</span> FDA application${approvedGenerics.length === 1 ? '' : 's'}${earliestGenericDate ? ` (earliest approval: <span class="mono">${escapeHtml(earliestGenericDate)}</span>)` : ''}.</li>`);
        if (teCodes.length > 0) {
          items.push(`<li><strong>Therapeutic Equivalence (TE) rating:</strong> <span class="mono">${escapeHtml(teCodes.join(', '))}</span>${teCodes.some((c) => c.startsWith('A')) ? ' — FDA A-rated generics are therapeutically equivalent to the reference brand.' : '.'}</li>`);
        }
        if (applicants.length > 0) {
          items.push(`<li><strong>FDA-approved generic manufacturers:</strong> ${escapeHtml(applicants.join(', '))}${approvedGenerics.length > applicants.length ? ', and others' : ''}.</li>`);
        }
      } else {
        items.push(`<li><strong>Generic watch status:</strong> No commercial FDA-approved ${isBiologic ? 'biosimilar' : 'generic'} is currently listed in our ${escapeHtml(fdaBookLabel)} feed for ${escapeHtml(displayName)}.</li>`);
      }
      if (latestPatentDate) {
        items.push(`<li><strong>Latest listed FDA patent expiration:</strong> <span class="mono">${escapeHtml(latestPatentDate)}</span> (patents and litigation can shift actual generic entry dates).</li>`);
      }
      if (latestExclusivityDate) {
        items.push(`<li><strong>Latest listed FDA exclusivity expiration:</strong> <span class="mono">${escapeHtml(latestExclusivityDate)}</span>.</li>`);
      }
      if (drug.dosage_options) {
        items.push(`<li><strong>Tracked strengths / forms:</strong> ${escapeHtml(drug.dosage_options)}.</li>`);
      }
      return items.length > 0
        ? `<ul style="margin:8px 0 0;padding-left:18px;display:grid;gap:6px;font-size:14px;">${items.join('')}</ul>`
        : '';
    })();

    // Tabular CMS NADAC & NDC acquisition cost table (deduplicated by NDC, up to 8 rows)
    const nadacRows = [];
    const seenNdcs = new Set();
    for (const r of marketRows) {
      if (r.nadac_per_unit == null) continue;
      if (seenNdcs.has(r.ndc)) continue;
      seenNdcs.add(r.ndc);
      nadacRows.push(r);
      if (nadacRows.length >= 8) break;
    }
    const lowestGenericNadac = nadacRows
      .filter((r) => ['ANDA', 'AUTHORIZED_GENERIC', 'BIOSIMILAR'].includes(String(r.marketing_category || '').toUpperCase()))
      .reduce((min, r) => (min == null || r.nadac_per_unit < min ? r.nadac_per_unit : min), null);

    const nadacTableHtml = nadacRows.length > 0
      ? `
        <div class="card">
          <div class="micro">CMS Medicaid NADAC Acquisition Benchmarks</div>
          <h2 style="margin-top:4px;">Recorded NDC Pharmacy Acquisition Costs for ${escapeHtml(displayName)}</h2>
          <p class="muted" style="margin-top:0;">National Average Drug Acquisition Cost (NADAC) reflects what retail pharmacies pay to acquire each NDC package before dispensing fees, insurance copays, or cash discounts.</p>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>NDC</th>
                  <th>Category</th>
                  <th>Labeler / Package</th>
                  <th class="num">NADAC / Unit</th>
                  <th class="num">Effective Date</th>
                </tr>
              </thead>
              <tbody>
                ${nadacRows.map((r) => {
                  const cat = String(r.marketing_category || '').toUpperCase();
                  const isGenRow = ['ANDA', 'AUTHORIZED_GENERIC', 'BIOSIMILAR'].includes(cat);
                  const isBest = isGenRow && lowestGenericNadac != null && r.nadac_per_unit === lowestGenericNadac;
                  const unitLabel = r.pricing_unit ? ` / ${escapeHtml(r.pricing_unit)}` : '';
                  const desc = [r.labeler_name, r.package_description].filter(Boolean).join(' — ') || 'Commercial NDC';
                  return `<tr${isBest ? ' class="best-row"' : ''}>
                    <td class="mono">${escapeHtml(r.ndc)}</td>
                    <td><span class="pill ${isGenRow ? 'pill-green' : 'pill-slate'}">${escapeHtml(cat || 'NDC')}</span></td>
                    <td>${escapeHtml(desc)}</td>
                    <td class="num">$${Number(r.nadac_per_unit).toFixed(4)}${unitLabel}</td>
                    <td class="num">${escapeHtml(r.nadac_effective_date || '—')}</td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `
      : '';

    // FDA Supply Shortages & Recent Alert Events timeline
    const timelineItems = [];
    for (const s of shortageRows) {
      const badgeClass = s.status === 'Current' ? 'pill-amber' : 'pill-slate';
      const detail = [s.dosage_form, s.reason].filter(Boolean).join(' — ') || 'FDA Drug Shortage entry';
      const dateLabel = s.status === 'Resolved' && s.shortage_resolved_date
        ? `Resolved ${s.shortage_resolved_date}`
        : (s.shortage_start_date ? `Started ${s.shortage_start_date}` : s.status);
      timelineItems.push(`<li>
        <div><span class="pill ${badgeClass}">FDA Shortage: ${escapeHtml(s.status)}</span> <span style="margin-left:6px;">${escapeHtml(detail)}</span></div>
        <span class="mono muted" style="font-size:12px;">${escapeHtml(dateLabel)}</span>
      </li>`);
    }
    for (const a of alertRows) {
      const dateStr = String(a.detected_at || '').split(' ')[0].split('T')[0];
      timelineItems.push(`<li>
        <div><span class="pill pill-green">${escapeHtml(String(a.event_type || '').replace(/_/g, ' '))}</span> <span style="margin-left:6px;">${escapeHtml(a.signal_summary)}</span></div>
        <span class="mono muted" style="font-size:12px;">${escapeHtml(dateStr)}</span>
      </li>`);
    }
    const timelineHtml = timelineItems.length > 0
      ? `
        <div class="card">
          <div class="micro">FDA &amp; Market Monitoring Log</div>
          <h2 style="margin-top:4px;">Supply Shortages &amp; Price History Events</h2>
          <ul class="event-list">${timelineItems.join('')}</ul>
        </div>
      `
      : '';

    // Related Medications internal link grid
    const relatedHtml = related.length > 0
      ? `
        <div class="card">
          <div class="micro">Related Medications</div>
          <h2 style="margin-top:4px;">Compare Related Prescriptions &amp; Generic Status</h2>
          <div class="dir-grid" style="margin-top:12px;">
            ${related.map(({ drug: rd, slug: rSlug }) => {
              const rName = (rd.brand_name && rd.brand_name.trim()) ? rd.brand_name.trim() : rd.generic_name;
              const rHasGen = Boolean(rd.has_approved_generic && rd.has_commercial_generic);
              const rPill = rHasGen
                ? '<span class="pill pill-green">Generic</span>'
                : '<span class="pill pill-slate">Brand Watch</span>';
              return `<a class="dir-item" href="/medications/${encodeURIComponent(rSlug)}">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;">
                  <strong>${escapeHtml(rName)}</strong>
                  ${rPill}
                </div>
                <div class="muted" style="font-size:13px;">${escapeHtml(rd.generic_name || '')}</div>
              </a>`;
            }).join('')}
          </div>
        </div>
      `
      : '';

    const partnerButtons = partners.map(p => {
      const label = p.price_hint ? `${p.label} (${p.price_hint})` : p.label;
      return `<a class="btn-outline" href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
    }).join('\n');

    const title = `${displayName} (${drug.generic_name}) — Generic Availability, Cash Prices & Refill Tracker | Rx Savings Watch`;
    const description = `Check FDA generic availability${latestPatentDate ? `, patent expiry (${latestPatentDate})` : ''}, CMS NADAC pharmacy acquisition benchmarks, and cash-pay coupons for ${displayName} (${drug.generic_name}).`;
    const canonicalUrl = `${SITE_ORIGIN}/medications/${encodeURIComponent(drugSlug(drug))}`;

    const drugLd = {
      '@type': 'Drug',
      name: displayName,
      nonProprietaryName: drug.generic_name,
      url: canonicalUrl,
      code: {
        '@type': 'MedicalCode',
        codeValue: drug.rxcui,
        codingSystem: 'RxNorm',
      },
    };
    if (drug.active_ingredient) drugLd.activeIngredient = drug.active_ingredient;
    if (drug.dosage_form) drugLd.dosageForm = drug.dosage_form;
    if (drug.route) drugLd.administrationRoute = drug.route;

    const jsonLd = {
      '@context': 'https://schema.org',
      '@graph': [
        drugLd,
        {
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'Rx Savings Watch', item: `${SITE_ORIGIN}/` },
            { '@type': 'ListItem', position: 2, name: 'Medication Directory', item: `${SITE_ORIGIN}/medications` },
            { '@type': 'ListItem', position: 3, name: displayName, item: canonicalUrl },
          ],
        },
      ],
    };

    const html = renderLayout({
      title,
      description,
      canonicalUrl,
      jsonLd,
      bodyHtml: `
        <nav class="breadcrumb" aria-label="Breadcrumb">
          <a href="/">Rx Savings Watch</a>
          <span aria-hidden="true">/</span>
          <a href="/medications">Medication Directory</a>
          <span aria-hidden="true">/</span>
          <span>${escapeHtml(displayName)}</span>
        </nav>

        <div class="card">
          <div>${statusBadge}${shortageBadge}</div>
          <h1>${escapeHtml(displayName)}</h1>
          <div class="muted">${escapeHtml(drug.generic_name || '')}${drug.strength ? ` • ${escapeHtml(drug.strength)}` : ''}</div>
          <dl class="meta-grid">
            <div class="meta-cell">
              <dt>RxNorm RXCUI</dt>
              <dd class="mono">${escapeHtml(drug.rxcui || '—')}</dd>
            </div>
            <div class="meta-cell">
              <dt>Drug Class / Type</dt>
              <dd>${isBiologic ? 'Biologic (Purple Book)' : 'Small Molecule (Orange Book)'}</dd>
            </div>
            <div class="meta-cell">
              <dt>Route / Form</dt>
              <dd>${escapeHtml([drug.route, drug.dosage_form].filter(Boolean).join(' • ') || 'Prescription')}</dd>
            </div>
            <div class="meta-cell">
              <dt>${hasGeneric ? 'Earliest Generic Approval' : 'Listed Patent Expiry'}</dt>
              <dd class="mono">${escapeHtml(hasGeneric ? (earliestGenericDate || 'FDA Approved') : (latestPatentDate || 'Monitoring'))}</dd>
            </div>
          </dl>
          <div class="btn-row" style="margin-top:16px;">
            <a class="btn" href="/">Track Refills &amp; Alerts in Free App</a>
            <a class="btn-outline" href="/medications">All Medications</a>
          </div>
        </div>

        <div class="grid">
          <div class="card">
            <div class="micro">${escapeHtml(fdaBookLabel)}</div>
            <h2 style="margin-top:4px;">Generic Status, Patent &amp; Pharmacy Guidance</h2>
            <p>${escapeHtml(genericGuidance)}</p>
            ${fdaNotesHtml}
            ${pricingLines.length > 0 ? `<div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:6px;">${pricingLines.join('')}</div>` : ''}
          </div>

          <div class="card">
            <div class="micro">Cash-Pay Pharmacy Options</div>
            <h2 style="margin-top:4px;">Compare Cash &amp; Pharmacy Prices</h2>
            <p class="muted">Free cash-pay prices and retail pharmacy coupons for ${escapeHtml(displayName)} (no account required):</p>
            <div class="btn-row">
              ${partnerButtons || '<a class="btn" href="/">Open App to Check Prices</a>'}
            </div>
            <p class="muted" style="font-size:12px;margin-top:14px;">Cash-pay discounts only — not insurance. Clicking an external link opens that pharmacy's site under its own privacy policy.</p>
          </div>
        </div>

        ${nadacTableHtml}
        ${timelineHtml}
        ${relatedHtml}
      `,
    });

    res.type('text/html; charset=utf-8').send(html);
  });

  return router;
}

module.exports = {
  createSeoRouter,
  drugSlug,
};
