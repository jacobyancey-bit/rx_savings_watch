# Google Play Store Listing — Rx Savings Watch

Ready-to-paste copy and exact form answers for Google Play Console (`com.danglingdicestudios.rx`, `version 1.0.6+7` — keep in sync with `app/pubspec.yaml`).

> **Accuracy rule:** every claim here must match what the shipped Android build actually does. Do not
> advertise features that are not in the build (there is currently **no** pill-bottle / OCR scanner), and
> keep the Data Safety and Ads answers in sync with the code paths listed in section 2.

---

## 1. Main Store Listing

### App Name (≤ 30 chars)
`Rx Savings Watch` *(16 chars)*

### Short Description (≤ 80 chars)
`Track Rx & OTC meds, FDA generic launch alerts & reminders. No account needed.` *(78 chars)*

### Full Description (≤ 4,000 chars)
```text
Stop manually checking every few months to see whether a generic is finally available for your brand-name prescription. Rx Savings Watch is a free medication tracker and generic launch monitor that references publicly available U.S. healthcare datasets to help you stay informed.

KEY FEATURES
• 2-Signal Generic Launch Alerts
Many tools flag a generic the day it is approved on paper—months or years before pharmacies actually stock it. Rx Savings Watch checks for BOTH (1) an FDA approval with a therapeutic equivalence listing AND (2) commercial pharmacy distribution records before alerting you.

• Clear Pharmacist Substitution Guidance
See the generic name to ask about, whether a listing is marked A-rated (typically substitutable by a pharmacist) or may require a new prescription from your doctor, and known brand-name equivalents when viewing a generic.

• Dosage Forms & Strengths
Organized by dosage form (Oral Tablet, Extended-Release Capsule, Oral Solution, Injectable, Topical, Inhaler, etc.) so you can pick the prescription on your bottle.

• Medication Reminders & OTC / Supplements
Set daily, specific-day, or monthly reminders with optional discreet lock-screen mode (hides medication names on notifications), track Taken Today, and organize vitamins or over-the-counter items alongside prescriptions.

• Caregiver Multi-Cabinet Support
Managing medications for aging parents, children, or other family members? 1 personal cabinet is included free. Upgrade to optional Caregiver Plus (in-app subscription) for up to 25 color-coded family cabinets on your device with isolated lists and labeled reminders—no account required.

• Drug Shortage Monitoring
Get notified when your medication's dosage form appears in publicly listed U.S. drug shortage records.

• Local Pharmacies by ZIP (Optional)
Enter a 5-digit ZIP to see licensed retail pharmacies from the public CMS NPI Registry. Some listings may be clearly labeled sponsored local partners.

PRIVACY BY DESIGN
• No account, no login, no email required. No ad SDKs or analytics trackers.
• Your medication list, cabinets, and reminders are saved on your device.
• To check for generic and shortage updates, the app sends public drug codes to our server—never your name, account, or device ID—and adds a few decoy common medications to each check.
• Move your cabinet to a new device anytime with a QR code or private transfer link.

PRICE INFORMATION
Where shown, price comparisons use CMS NADAC pharmacy acquisition benchmarks for the same strength and dosage form. They are not the price you will pay; your cost depends on your pharmacy and coverage.

GOVERNMENT DISCLAIMER & PUBLIC DATA SOURCES
Rx Savings Watch is an independent application developed by Dangling Dice Studios. It is NOT affiliated with, endorsed by, sponsored by, or representing the FDA, NLM, CMS, or any U.S. government agency.

Public reference data displayed in this app is sourced from:
• FDA Orange Book: https://www.accessdata.fda.gov/scripts/cder/ob/
• Drugs@FDA: https://www.accessdata.fda.gov/scripts/cder/daf/
• openFDA (NDC & Shortages): https://open.fda.gov/
• FDA Drug Shortages: https://www.accessdata.fda.gov/scripts/drugshortages/
• NLM RxNorm: https://www.nlm.nih.gov/research/umls/rxnorm/
• NLM DailyMed: https://dailymed.nlm.nih.gov/
• CMS NADAC (Medicaid): https://data.medicaid.gov/
• CMS NPI Registry: https://npiregistry.cms.hhs.gov/

Informational only — not medical, clinical, or pharmacy advice. Always verify prescriptions, dosages, and generic substitutions with your prescribing doctor or licensed pharmacist.
```

### Graphics checklist
- **Feature graphic:** `feature_graphic_1024x500.png` — 1024×500, 24-bit RGB PNG, **no alpha** (Play rejects transparency).
  ⚠️ The current artwork contains the text "Zero Data Collected", which contradicts the Data Safety answers below. Re-export the artwork with different wording (e.g. "No Account Needed") before uploading.
- **App icon:** `app_icon_512x512.png` — 512×512, 32-bit PNG.

### Category & Contact Details
- **App category**: `Medical` (or `Health & Fitness`)
- **Tags**: `Medication reminder`, `Pharmacy`, `Health`, `Prescriptions`
- **Support Email**: `support@danglingdicestudios.com`
- **Privacy Policy URL**: `https://dangling-dice-studios.com/rx-savings-watch/privacy.html`
  ⚠️ The hosted privacy policy must describe the same data flows as the Data Safety form below (drug codes for update checks, optional ZIP lookup, optional reviews forwarded by email, ML Kit diagnostics).

---

## 2. Play Console Policy & Declaration Answers

### Data Safety Form
**Does your app collect or share any of the required user data types?** → **Yes**

**Is all of the user data collected by your app encrypted in transit?** → **Yes** (HTTPS only)

**Do you provide a way for users to request that their data is deleted?** → Medication data is stored on-device and can be erased in Settings → *Erase My Medication List*. Reviews can be deleted on request via support@danglingdicestudios.com.

| Data type (Play category) | What & where in code | Collected | Shared | Processed ephemerally | Required / Optional | Purpose |
|---|---|---|---|---|---|---|
| **Location → Approximate location** | Optional 5-digit ZIP sent to `POST /api/b2b/local` for the CMS NPI pharmacy lookup and to select sponsored local partners; NPI results are cached in server memory by ZIP for up to 24h (not linked to any user) | Yes | No | **No** (24h in-memory ZIP cache) | Optional | App functionality, Advertising or marketing (selects sponsored listings) |
| **Health and fitness → Health info** | Drug codes (RxCUIs) sent by cabinet update checks (`POST /api/check-updates`), savings lookups (`POST /api/drugs/partners`), and data-quality flags (`POST /api/drugs/flag` — RxCUI + issue type are **stored** in `data_flags`, unlinked to any user) | Yes | No | **No** (flags are stored) | Required (core generic/shortage checks) | App functionality |
| **App activity → In-app search history** | Medication search terms (`POST /api/drugs/search`); never written to the database, but searches with no match are kept in server memory for up to 10 minutes (negative cache) to avoid repeat FDA lookups. Unmatched terms are looked up anonymously against public FDA/NLM/CMS APIs | Yes | No | **No** (10-minute in-memory negative cache outlives the request) | Required | App functionality |
| **App activity → App interactions** | Taps on a sponsored partner's Call / Transfer / Website buttons (`POST /api/b2b/event`: partner_id + event type only); only aggregate per-partner counters are kept (plus a 24h in-memory IP+partner+event key for de-duplication) | Yes | No | **No** (aggregate counter is stored; dedupe key held up to 24h) | Optional | Analytics, Advertising or marketing (measuring sponsored-listing performance) |
| **App activity → Other user-generated content** | Optional in-app review / feedback text + star rating (`POST /api/reviews`), stored on the server and emailed to support via a service provider (Resend) | Yes | No | No (stored) | Optional | App functionality |
| **App info and performance → Diagnostics** | Bundled Google ML Kit barcode scanning (`mobile_scanner` 7.5.0 → `com.google.mlkit:barcode-scanning`, QR transfer scanner): device/app info, latency, error codes | Yes | No | No | Optional (only when the QR scanner is used) | Analytics |
| **Device or other IDs → Device or other IDs** | Same ML Kit SDK: per-installation identifier "not intended to uniquely identify a user or physical device"; also RevenueCat's anonymous app user ID (`purchases_flutter`, Caregiver Plus) | Yes | No | No | Optional (only when the QR scanner or Caregiver Plus is used) | Analytics, App functionality |
| **Financial info → Purchase history** | Caregiver Plus subscription status and purchase records, handled by Google Play Billing and RevenueCat (`purchases_flutter`, `app/lib/services/subscription_service.dart`); no medication data attached (no `setAttributes`, no `logIn`) | Yes | No (RevenueCat is a service provider) | No | Optional (only if the user subscribes) | App functionality |

Notes for the reviewer field (optional):
- No account, name, email (except a review the user chooses to write), contact list, photos, device ID, or advertising ID is collected.
- Drug search terms that are not yet in the catalog are looked up server-side against public FDA/NLM APIs without any user identifier (anonymous data), so this is not counted as sharing.
- The bare ZIP is sent server-side to the public CMS NPI Registry without any identifier.

### Ads
- **Does your app contain ads?** → **Yes**
  - The app shows directly-sold, clearly labeled **"Sponsored Local Partner (Ad)"** listings for local pharmacies in the user's ZIP (`app/lib/screens/drug_detail_screen.dart`). No ad networks or ad SDKs are used.

### Health Apps Declaration
- **Select applicable health features**:
  - ✅ **Medication and pain management** *(medication tracking, reminders, and public FDA/CMS generic drug information)*
- **Is your app a medical device?** → **No** *(informational and personal organization tool only; does not diagnose, treat, cure, or prevent any disease).*

### App Access
- **All functionality is available without special access** → **Yes** *(no login or test credentials required).*

### Target Audience & Content Rating (IARC)
- **Target age group**: `18 and over`
- **Violence / Sexual / Gambling / Profanity**: None
- **User-to-user interaction**: None

### Payments
- **In-app purchases: Yes.** Caregiver Plus is an optional auto-renewing subscription sold through Google Play Billing and managed with RevenueCat (`app/lib/services/subscription_service.dart`). Declare "Contains in-app purchases" on the store listing.
- No external payment links in the Android build. The optional tip jar and the B2B `/partners` sign-up (Stripe) are shown on the website only (`kIsWeb`-gated).
- Fonts are bundled (`app/assets/google_fonts/`, `GoogleFonts.config.allowRuntimeFetching = false`), so the app makes no requests to Google Fonts. Versions up to 1.0.4 did; the privacy policy says so.

---

## 3. Release Notes (v1.0.6)
```text
• Your personal medication cabinet (plus doctor handouts, pharmacy discount cards, and QR/link device transfer) stays free with 1 cabinet included.
• Caregiver Plus on Android unlocks up to 25 color-coded family cabinets for parents, kids, and loved ones.
• Existing users who already created extra cabinets keep full read, switch, and edit access to all of them — nothing is locked or removed.
```
