# Clinical Accuracy & Search Eval (`evals/clinical-accuracy`)

Empirical Python benchmark for **Rx Savings Watch**, following the same reproducible eval pattern used across Dangling Dice Studios:

1. **Build the gold dataset:** `python evals/clinical-accuracy/build_set.py` → `data/cases.json` (54 cases across 5 categories).
2. **Unit-test the scorer:** `python -m unittest discover -s evals/clinical-accuracy -p "test_*.py" -v`
3. **Run against a local server (or production):**
   - Local (spawns `server/src/server.js` automatically):
     ```bash
     python evals/clinical-accuracy/run.py --out evals/clinical-accuracy/results/run-1.jsonl
     ```
   - Production:
     ```bash
     python evals/clinical-accuracy/run.py --url https://rx.dangling-dice-studios.com --out evals/clinical-accuracy/results/prod-1.jsonl
     ```
4. **Score and generate triage CSV:**
   ```bash
   python evals/clinical-accuracy/score.py evals/clinical-accuracy/results/run-1.jsonl
   ```
   Writes `<run>.scored.json` (summary metrics) and `<run>.review.csv` (every miss or pricing anomaly for inspection).

## What it measures
- **Search Top-1 / Top-3 Recall** across brand names, generic ingredients, and patient misspellings (`POST /api/drugs/search`).
- **Generic Launch Precision, Recall & F1** (`POST /api/check-updates`): commercial generic available vs. patent-protected / brand-only drugs (zero false-positive generic launches).
- **Negative Rejection Rate**: non-drug / gibberish queries must return 0 matches with no hallucinations.
- **NADAC Pricing Sanity**: whenever a commercial generic is available and both NADAC unit prices exist, `generic_nadac_unit_price <= brand_nadac_unit_price` and `estimated_savings_pct >= 0`.
- **Latency**: p50 and p95 response times for search and check-updates.

Uses Python 3 standard library only (no third-party `pip` packages required).
