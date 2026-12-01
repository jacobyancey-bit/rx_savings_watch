#!/usr/bin/env python3
"""Score an evals/clinical-accuracy JSONL run against the gold dataset.

Produces:
  - <run>.scored.json : full structured summary metrics
  - <run>.review.csv  : every miss or pricing anomaly for manual triage
"""

from __future__ import annotations

import argparse
import csv
import json
import math
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_CASES = HERE / "data" / "cases.json"


def _matches_drug(drug: dict, expect_any: list[str]) -> bool:
    haystack = f"{drug.get('brand_name') or ''} {drug.get('generic_name') or ''}".lower()
    return any(term.lower() in haystack for term in expect_any)


def _percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    k = max(0, min(len(ordered) - 1, math.ceil((p / 100.0) * len(ordered)) - 1))
    return round(ordered[k], 2)


def score_run(cases: list[dict], records: list[dict]) -> tuple[dict, list[dict]]:
    by_id = {r["id"]: r for r in records}

    categories: dict[str, dict[str, int]] = {}
    search_top1_hits = 0
    search_top3_hits = 0
    search_total = 0

    neg_pass = 0
    neg_total = 0

    # Binary classification for commercial_generic_available
    tp = fp = fn = tn = 0

    pricing_checked = 0
    pricing_valid = 0

    search_latencies: list[float] = []
    check_latencies: list[float] = []

    review_rows: list[dict] = []

    for case in cases:
        cid = case["id"]
        cat = case["category"]
        rec = by_id.get(cid)
        cat_bucket = categories.setdefault(cat, {"total": 0, "passed": 0})
        cat_bucket["total"] += 1

        if rec is None:
            review_rows.append({
                "id": cid,
                "category": cat,
                "query": case["query"],
                "issue": "missing_record",
                "expected": json.dumps(case.get("expect_match_any")),
                "actual": "no result in JSONL",
            })
            continue

        if rec.get("search_ms") is not None:
            search_latencies.append(float(rec["search_ms"]))
        if rec.get("check_ms") is not None:
            check_latencies.append(float(rec["check_ms"]))

        top_drugs = rec.get("top_drugs") or []

        if cat == "negative_non_drugs":
            neg_total += 1
            if len(top_drugs) == 0 and rec.get("search_status") == 200:
                neg_pass += 1
                cat_bucket["passed"] += 1
            else:
                review_rows.append({
                    "id": cid,
                    "category": cat,
                    "query": case["query"],
                    "issue": "false_match_on_non_drug",
                    "expected": "0 matches",
                    "actual": f"{len(top_drugs)} match(es): {top_drugs[0].get('brand_name') if top_drugs else rec.get('search_error')}",
                })
            continue

        # Positive search cases
        search_total += 1
        expect_any = case.get("expect_match_any") or []
        top1_ok = bool(top_drugs) and _matches_drug(top_drugs[0], expect_any)
        top3_ok = any(_matches_drug(d, expect_any) for d in top_drugs[:3])

        if top1_ok:
            search_top1_hits += 1
        if top3_ok:
            search_top3_hits += 1

        issues: list[str] = []
        if not top3_ok:
            issues.append("search_miss")

        expected_gen = case.get("expect_generic_available")
        check_drug = rec.get("check_drug")
        if expected_gen is not None:
            if check_drug is None:
                issues.append("missing_check_updates")
            else:
                actual_gen = bool(check_drug.get("commercial_generic_available"))
                if expected_gen and actual_gen:
                    tp += 1
                elif not expected_gen and actual_gen:
                    fp += 1
                    issues.append("false_positive_generic_launch")
                elif expected_gen and not actual_gen:
                    fn += 1
                    issues.append("false_negative_generic_launch")
                else:
                    tn += 1

                # NADAC pricing sanity when commercial generic is available
                pricing = check_drug.get("pricing") or {}
                b_price = pricing.get("brand_nadac_unit_price")
                g_price = pricing.get("generic_nadac_unit_price")
                sav_pct = pricing.get("estimated_savings_pct")
                if actual_gen and b_price is not None and g_price is not None:
                    pricing_checked += 1
                    if float(g_price) <= float(b_price) and (sav_pct is None or float(sav_pct) >= 0):
                        pricing_valid += 1
                    else:
                        issues.append(f"pricing_inversion(brand={b_price},generic={g_price},sav={sav_pct})")

        if not issues:
            cat_bucket["passed"] += 1
        else:
            actual_summary = (
                f"top1={(top_drugs[0].get('brand_name') or top_drugs[0].get('generic_name')) if top_drugs else 'NONE'}, "
                f"gen={check_drug.get('commercial_generic_available') if check_drug else 'N/A'}"
            )
            review_rows.append({
                "id": cid,
                "category": cat,
                "query": case["query"],
                "issue": "; ".join(issues),
                "expected": f"match={expect_any}, gen={expected_gen}",
                "actual": actual_summary,
            })

    precision = (tp / (tp + fp)) if (tp + fp) > 0 else 1.0
    recall = (tp / (tp + fn)) if (tp + fn) > 0 else 1.0
    f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) > 0 else 0.0

    summary = {
        "total_cases": len(cases),
        "total_passed": sum(v["passed"] for v in categories.values()),
        "overall_pass_rate": round(sum(v["passed"] for v in categories.values()) / max(1, len(cases)), 4),
        "search": {
            "total": search_total,
            "top1_hits": search_top1_hits,
            "top1_rate": round(search_top1_hits / max(1, search_total), 4),
            "top3_hits": search_top3_hits,
            "top3_rate": round(search_top3_hits / max(1, search_total), 4),
        },
        "generic_status": {
            "tp": tp,
            "fp": fp,
            "fn": fn,
            "tn": tn,
            "precision": round(precision, 4),
            "recall": round(recall, 4),
            "f1": round(f1, 4),
        },
        "negative_rejection": {
            "passed": neg_pass,
            "total": neg_total,
            "rate": round(neg_pass / max(1, neg_total), 4),
        },
        "pricing_sanity": {
            "valid": pricing_valid,
            "checked": pricing_checked,
            "rate": round(pricing_valid / pricing_checked, 4) if pricing_checked > 0 else None,
        },
        "latency_ms": {
            "search_p50": _percentile(search_latencies, 50),
            "search_p95": _percentile(search_latencies, 95),
            "check_p50": _percentile(check_latencies, 50),
            "check_p95": _percentile(check_latencies, 95),
        },
        "by_category": categories,
        "misses_count": len(review_rows),
    }
    return summary, review_rows


def main() -> None:
    parser = argparse.ArgumentParser(description="Score Rx Savings Watch clinical accuracy eval run")
    parser.add_argument("jsonl", type=Path, help="Input JSONL produced by run.py")
    parser.add_argument("--cases", type=Path, default=DEFAULT_CASES)
    args = parser.parse_args()

    cases = json.loads(args.cases.read_text(encoding="utf-8"))
    records = [json.loads(line) for line in args.jsonl.read_text(encoding="utf-8").splitlines() if line.strip()]
    summary, review_rows = score_run(cases, records)

    scored_path = args.jsonl.with_suffix(".scored.json")
    review_path = args.jsonl.with_suffix(".review.csv")

    scored_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    with review_path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=["id", "category", "query", "issue", "expected", "actual"])
        writer.writeheader()
        writer.writerows(review_rows)

    print(f"Overall: {summary['total_passed']}/{summary['total_cases']} ({summary['overall_pass_rate']*100:.1f}%)")
    print(f"Search Top-1: {summary['search']['top1_hits']}/{summary['search']['total']} ({summary['search']['top1_rate']*100:.1f}%) | Top-3: {summary['search']['top3_hits']}/{summary['search']['total']} ({summary['search']['top3_rate']*100:.1f}%)")
    gs = summary["generic_status"]
    print(f"Generic status: P={gs['precision']*100:.1f}% R={gs['recall']*100:.1f}% F1={gs['f1']*100:.1f}% (TP={gs['tp']} FP={gs['fp']} FN={gs['fn']} TN={gs['tn']})")
    print(f"Negative rejection: {summary['negative_rejection']['passed']}/{summary['negative_rejection']['total']}")
    print(f"Wrote {scored_path} and {review_path} ({len(review_rows)} row(s) to review)")


if __name__ == "__main__":
    main()
