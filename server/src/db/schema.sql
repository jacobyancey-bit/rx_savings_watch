-- rx_savings_watch Normalized SQLite Schema
-- Built for Node.js 22+ with node:sqlite

PRAGMA foreign_keys = ON;

-- 1. Drugs Table: Canonical concept registry mapped to NLM RxNorm RXCUI
CREATE TABLE IF NOT EXISTS drugs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rxcui TEXT UNIQUE NOT NULL,
    brand_name TEXT,
    generic_name TEXT NOT NULL,
    active_ingredient TEXT,
    dosage_form TEXT,
    strength TEXT,
    dosage_options TEXT,
    reference_brands TEXT,
    route TEXT,
    drug_type TEXT CHECK(drug_type IN ('small_molecule', 'biologic')) DEFAULT 'small_molecule',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_drugs_rxcui ON drugs(rxcui);
CREATE INDEX IF NOT EXISTS idx_drugs_brand_name ON drugs(brand_name);
CREATE INDEX IF NOT EXISTS idx_drugs_generic_name ON drugs(generic_name);

-- 2. Generic Status Table: FDA Orange Book (ANDA) and Purple Book (Biosimilar/Interchangeable BLA)
CREATE TABLE IF NOT EXISTS generic_status (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drug_id INTEGER NOT NULL REFERENCES drugs(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK(source IN ('orange_book', 'purple_book')),
    application_number TEXT NOT NULL,
    applicant TEXT,
    approval_date TEXT, -- Format: YYYY-MM-DD
    is_approved_generic INTEGER NOT NULL DEFAULT 0, -- 1 = approved generic/biosimilar
    te_code TEXT, -- Orange Book Therapeutic Equivalence code (AB, AP, AA, BX, etc.)
    biosimilar_status TEXT, -- Purple Book designation: 'biosimilar', 'interchangeable', or NULL
    reference_product_id TEXT, -- Reference NDA/BLA application number
    exclusivity_expiry_date TEXT,
    patent_expiry_date TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    UNIQUE(drug_id, application_number, source)
);

CREATE INDEX IF NOT EXISTS idx_generic_status_drug ON generic_status(drug_id);
CREATE INDEX IF NOT EXISTS idx_generic_status_approval ON generic_status(approval_date);
CREATE INDEX IF NOT EXISTS idx_generic_status_app_no ON generic_status(application_number);
CREATE INDEX IF NOT EXISTS idx_generic_status_approved ON generic_status(is_approved_generic);

-- 3. Market Availability Table: OpenFDA NDC Directory, CMS NADAC pricing, and DailyMed
CREATE TABLE IF NOT EXISTS market_availability (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drug_id INTEGER NOT NULL REFERENCES drugs(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK(source IN ('openfda_ndc', 'cms_nadac', 'dailymed')),
    ndc TEXT NOT NULL, -- 10 or 11 digit NDC
    labeler_name TEXT,
    marketing_category TEXT, -- 'ANDA', 'NDA', 'BLA', 'AUTHORIZED_GENERIC', etc.
    application_number TEXT, -- FDA approval the product is sold under (openFDA NDC), e.g. 'BLA761059'
    marketing_start_date TEXT, -- Format: YYYY-MM-DD
    marketing_end_date TEXT,
    is_commercialized INTEGER NOT NULL DEFAULT 0, -- 1 = observed active commercial presence
    nadac_per_unit REAL, -- CMS National Average Drug Acquisition Cost per unit ($)
    nadac_effective_date TEXT, -- Date of recorded NADAC acquisition cost
    pricing_unit TEXT, -- 'EA', 'ML', 'GM', etc.
    package_description TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    UNIQUE(drug_id, ndc, source)
);

CREATE INDEX IF NOT EXISTS idx_market_availability_drug ON market_availability(drug_id);
CREATE INDEX IF NOT EXISTS idx_market_availability_ndc ON market_availability(ndc);
CREATE INDEX IF NOT EXISTS idx_market_availability_start ON market_availability(marketing_start_date);
CREATE INDEX IF NOT EXISTS idx_market_availability_pricing ON market_availability(nadac_effective_date);
CREATE INDEX IF NOT EXISTS idx_market_availability_comm ON market_availability(is_commercialized);

-- 4. Drug Shortages Table: FDA Drug Shortages / Market supply disruptions
CREATE TABLE IF NOT EXISTS drug_shortages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drug_id INTEGER REFERENCES drugs(id) ON DELETE CASCADE,
    generic_name TEXT NOT NULL,
    dosage_form TEXT,
    status TEXT NOT NULL CHECK(status IN ('Current', 'Resolved', 'Discontinued')),
    reason TEXT,
    shortage_start_date TEXT, -- Format: YYYY-MM-DD
    shortage_resolved_date TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_shortages_drug ON drug_shortages(drug_id);
CREATE INDEX IF NOT EXISTS idx_shortages_status ON drug_shortages(status);

-- 5. Ingestion Runs Audit Table: Source provenance & freshness tracking
CREATE TABLE IF NOT EXISTS ingestion_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feed_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('success', 'warning', 'failed')),
    records_processed INTEGER NOT NULL DEFAULT 0,
    anomalies_rejected INTEGER NOT NULL DEFAULT 0,
    source_date TEXT,
    notes TEXT,
    started_at TEXT DEFAULT (datetime('now')),
    completed_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ingestion_runs_feed ON ingestion_runs(feed_name, completed_at DESC);

-- 5b. RxCUI Aliases: previous rxcuis of a drug whose stored rxcui was corrected to the canonical
-- RxNorm concept. App watchlists, reminders and transfer links store rxcuis on-device, so every
-- rxcui ever served must keep resolving to the same drug.
CREATE TABLE IF NOT EXISTS drug_rxcui_aliases (
    alias_rxcui TEXT PRIMARY KEY,
    drug_id INTEGER NOT NULL REFERENCES drugs(id) ON DELETE CASCADE,
    created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_drug_rxcui_aliases_drug ON drug_rxcui_aliases(drug_id);

-- 6. Anonymous Data Quality Flags: Zero-PII crowd-sourced accuracy feedback
CREATE TABLE IF NOT EXISTS data_flags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drug_id INTEGER REFERENCES drugs(id) ON DELETE CASCADE,
    rxcui TEXT NOT NULL,
    issue_type TEXT NOT NULL CHECK(issue_type IN (
      'missing_dosage', 'generic_available', 'brand_only_now', 'price_looks_off', 'shortage_incorrect'
    )),
    created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_data_flags_rxcui ON data_flags(rxcui, issue_type);

-- 7. App Metadata Table (stores auto-generated VAPID keys persistently on volume)
CREATE TABLE IF NOT EXISTS app_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now'))
);

-- 8. Anonymous Web Push Subscriptions (Zero PII: stores ONLY browser push endpoint & keys, NEVER drug lists)
CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT UNIQUE NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
);

-- 9. Verified Cash & Discount Pharmacy Partner Links Cache (7-day TTL, prevents dead buttons)
CREATE TABLE IF NOT EXISTS partner_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drug_id INTEGER NOT NULL REFERENCES drugs(id) ON DELETE CASCADE,
    partner_id TEXT NOT NULL,
    label TEXT NOT NULL,
    url TEXT,
    price_hint TEXT,
    verified INTEGER NOT NULL DEFAULT 0,
    checked_at TEXT DEFAULT (datetime('now')),
    UNIQUE(drug_id, partner_id)
);

CREATE INDEX IF NOT EXISTS idx_partner_links_drug ON partner_links(drug_id, verified);

-- 9b. Zero-PII Outbound Partner Click Aggregates (partner_id + YYYY-MM + count ONLY; no drug, user, or IP data)
CREATE TABLE IF NOT EXISTS partner_clicks (
    partner_id TEXT NOT NULL,
    year_month TEXT NOT NULL, -- Format: YYYY-MM (UTC)
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (partner_id, year_month)
);

CREATE INDEX IF NOT EXISTS idx_partner_clicks_month ON partner_clicks(year_month);

CREATE INDEX IF NOT EXISTS idx_shortages_generic ON drug_shortages(generic_name);

-- 5. Alert Events Table: Detected commercial generic launches, price drops, and shortages
CREATE TABLE IF NOT EXISTS alert_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drug_id INTEGER NOT NULL REFERENCES drugs(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL CHECK(event_type IN (
        'commercial_generic_launch',
        'fda_generic_approved',
        'first_nadac_price',
        'price_drop',
        'shortage_started',
        'shortage_resolved'
    )),
    signal_summary TEXT NOT NULL,
    signal_details TEXT NOT NULL, -- JSON formatted details (signals, lag_days, savings_pct)
    confidence_score REAL NOT NULL CHECK(confidence_score >= 0.0 AND confidence_score <= 1.0),
    detected_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_alert_events_drug_type ON alert_events(drug_id, event_type);
CREATE INDEX IF NOT EXISTS idx_alert_events_detected ON alert_events(detected_at);
CREATE INDEX IF NOT EXISTS idx_alert_events_drug ON alert_events(drug_id);

-- 6. Private User Reviews Table (Admin-only; never exposed publicly)
CREATE TABLE IF NOT EXISTS user_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rating INTEGER NOT NULL CHECK(rating >= 1 AND rating <= 5),
    category TEXT NOT NULL DEFAULT 'general',
    message TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT 'unknown',
    emailed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_user_reviews_created ON user_reviews(created_at);

-- 7. Zero-PII Aggregate Daily Stats (Plain daily integers only; no IPs, cookies, or user IDs)
CREATE TABLE IF NOT EXISTS daily_stats (
    date_key TEXT PRIMARY KEY,
    web_visits INTEGER NOT NULL DEFAULT 0,
    api_searches INTEGER NOT NULL DEFAULT 0,
    cabinet_syncs INTEGER NOT NULL DEFAULT 0
);

-- 8. B2B Pharmacy & Clinic Partner Directory (Public business listings only; zero patient PHI)
CREATE TABLE IF NOT EXISTS b2b_partners (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    business_name TEXT NOT NULL,
    business_type TEXT NOT NULL DEFAULT 'pharmacy' CHECK(business_type IN ('pharmacy', 'clinic', 'senior_care')),
    contact_name TEXT NOT NULL,
    contact_email TEXT NOT NULL,
    phone TEXT,
    address TEXT,
    website_url TEXT,
    transfer_url TEXT,
    tagline TEXT,
    services TEXT NOT NULL DEFAULT '', -- Comma-separated public service badges
    cash_price_note TEXT, -- Public store cash-price highlight (zero PHI)
    zip_codes TEXT NOT NULL DEFAULT '', -- Comma-separated 5-digit U.S. ZIP codes
    plan_tier TEXT NOT NULL DEFAULT 'pilot_60d',
    npi_number TEXT,
    npi_verified INTEGER NOT NULL DEFAULT 0,
    payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment_status IN ('unpaid', 'trial', 'paid', 'past_due', 'canceled')),
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    impressions_count INTEGER NOT NULL DEFAULT 0,
    call_clicks INTEGER NOT NULL DEFAULT 0,
    transfer_clicks INTEGER NOT NULL DEFAULT 0,
    website_clicks INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'active', 'paused')),
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_b2b_partners_status ON b2b_partners(status);

-- 8b. B2B Partner Monthly Aggregate Metrics (Zero PII: plain monthly integer totals per partner)
CREATE TABLE IF NOT EXISTS b2b_monthly_metrics (
    partner_id INTEGER NOT NULL REFERENCES b2b_partners(id) ON DELETE CASCADE,
    year_month TEXT NOT NULL, -- Format: YYYY-MM (UTC)
    impressions INTEGER NOT NULL DEFAULT 0,
    call_clicks INTEGER NOT NULL DEFAULT 0,
    transfer_clicks INTEGER NOT NULL DEFAULT 0,
    website_clicks INTEGER NOT NULL DEFAULT 0,
    flyer_scans INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (partner_id, year_month)
);

CREATE INDEX IF NOT EXISTS idx_b2b_monthly_metrics_month ON b2b_monthly_metrics(year_month);

-- 8c. B2B ROI Counter Dedupe (24h TTL; keyed by salted SHA-256 HMAC — never stores raw IP addresses)
CREATE TABLE IF NOT EXISTS b2b_counter_dedupe (
    dedupe_key TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_b2b_counter_dedupe_expires ON b2b_counter_dedupe(expires_at);

-- 8d. CMS NPI Registry Local Pharmacy ZIP Cache (24h TTL; public business directory data only, zero PII)
CREATE TABLE IF NOT EXISTS npi_zip_cache (
    zip TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    updated_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_npi_zip_cache_expires ON npi_zip_cache(expires_at);

-- 8e. Stripe Webhook Event Idempotency Log (recorded only after handler succeeds)
CREATE TABLE IF NOT EXISTS stripe_webhook_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    received_at TEXT DEFAULT (datetime('now'))
);
