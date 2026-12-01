#!/usr/bin/env python3
"""Unit tests for evals/clinical-accuracy/score.py so we know the scorer itself is accurate."""

from __future__ import annotations

import unittest

from score import score_run


class ScoreRunTests(unittest.TestCase):
    def test_perfect_run(self) -> None:
        cases = [
            {
                "id": "G01",
                "category": "generic_available",
                "query": "Lipitor",
                "expect_match_any": ["lipitor", "atorvastatin"],
                "expect_generic_available": True,
            },
            {
                "id": "B01",
                "category": "brand_only",
                "query": "Ozempic",
                "expect_match_any": ["ozempic", "semaglutide"],
                "expect_generic_available": False,
            },
            {
                "id": "N01",
                "category": "negative_non_drugs",
                "query": "xyzzyNotADrug",
                "expect_match_any": [],
                "expect_generic_available": None,
            },
        ]
        records = [
            {
                "id": "G01",
                "run_date": "2026-12-01",
                "search_status": 200,
                "search_ms": 12.0,
                "check_ms": 8.0,
                "top_drugs": [{"rxcui": "1", "brand_name": "Lipitor", "generic_name": "atorvastatin"}],
                "check_drug": {
                    "commercial_generic_available": True,
                    "pricing": {"brand_nadac_unit_price": 10.0, "generic_nadac_unit_price": 0.2,
                                "estimated_savings_pct": 98.0, "generic_nadac_as_of": "2026-11-18"},
                },
            },
            {
                "id": "B01",
                "search_status": 200,
                "search_ms": 15.0,
                "check_ms": 9.0,
                "top_drugs": [{"rxcui": "2", "brand_name": "Ozempic", "generic_name": "semaglutide"}],
                "check_drug": {"commercial_generic_available": False, "pricing": {}},
            },
            {
                "id": "N01",
                "search_status": 200,
                "search_ms": 5.0,
                "top_drugs": [],
                "check_drug": None,
            },
        ]
        summary, review = score_run(cases, records)
        self.assertEqual(summary["total_passed"], 3)
        self.assertEqual(summary["generic_status"]["precision"], 1.0)
        self.assertEqual(summary["generic_status"]["recall"], 1.0)
        self.assertEqual(summary["pricing_sanity"]["valid"], 1)
        self.assertEqual(review, [])

    def test_flags_false_positive_generic_and_pricing_inversion(self) -> None:
        cases = [
            {
                "id": "B01",
                "category": "brand_only",
                "query": "Ozempic",
                "expect_match_any": ["ozempic", "semaglutide"],
                "expect_generic_available": False,
            },
            {
                "id": "N01",
                "category": "negative_non_drugs",
                "query": "banana smoothie",
                "expect_match_any": [],
                "expect_generic_available": None,
            },
        ]
        records = [
            {
                "id": "B01",
                "search_status": 200,
                "search_ms": 10.0,
                "check_ms": 10.0,
                "top_drugs": [{"rxcui": "2", "brand_name": "Ozempic", "generic_name": "semaglutide"}],
                "check_drug": {
                    "commercial_generic_available": True,
                    "pricing": {"brand_nadac_unit_price": 5.0, "generic_nadac_unit_price": 12.0, "estimated_savings_pct": -140.0},
                },
            },
            {
                "id": "N01",
                "search_status": 200,
                "search_ms": 5.0,
                "top_drugs": [{"rxcui": "99", "brand_name": "Bogus", "generic_name": "bogus"}],
                "check_drug": None,
            },
        ]
        summary, review = score_run(cases, records)
        self.assertEqual(summary["total_passed"], 0)
        self.assertEqual(summary["generic_status"]["fp"], 1)
        self.assertEqual(summary["pricing_sanity"]["valid"], 0)
        self.assertEqual(summary["negative_rejection"]["passed"], 0)
        self.assertEqual(len(review), 2)
        self.assertIn("false_positive_generic_launch", review[0]["issue"])
        self.assertIn("pricing_inversion", review[0]["issue"])
        self.assertIn("false_match_on_non_drug", review[1]["issue"])


def _status_case(**overrides) -> dict:
    case = {
        "id": "G12",
        "category": "generic_available",
        "query": "Advair",
        "expect_match_any": ["advair", "fluticasone", "salmeterol"],
        "expect_generic_available": True,
        "accept_brands": ["advair"],
        "require_ingredients": ["fluticasone", "salmeterol"],
    }
    case.update(overrides)
    return case


def _status_record(top: dict, gen: bool = True, pricing: dict | None = None, case_id: str = "G12") -> dict:
    return {
        "id": case_id,
        "run_date": "2026-12-01",
        "search_status": 200,
        "search_ms": 10.0,
        "top_drugs": [top],
        "check_drug": {"commercial_generic_available": gen, "pricing": pricing or {}},
    }


class StrictnessTests(unittest.TestCase):
    """Each test is a way the old scorer passed too soon."""

    def test_wrong_drug_ranked_first_fails_and_is_not_scored(self) -> None:
        # Flonase contains "fluticasone", which the loose match accepted as Advair.
        flonase = {"rxcui": "9", "brand_name": "Flonase", "generic_name": "fluticasone propionate"}
        summary, review = score_run([_status_case()], [_status_record(flonase)])
        self.assertEqual(summary["total_passed"], 0)
        self.assertEqual(summary["wrong_drug_unscored"], 1)
        self.assertEqual(summary["generic_status"]["tp"], 0)
        self.assertIn("wrong_drug_top1", review[0]["issue"])

    def test_combination_product_is_not_the_single_ingredient_drug(self) -> None:
        case = _status_case(id="G01", query="Lipitor", expect_match_any=["lipitor", "atorvastatin"],
                            accept_brands=["lipitor"], require_ingredients=["atorvastatin"])
        caduet_generic = {"rxcui": "8", "brand_name": None, "generic_name": "amlodipine besylate and atorvastatin calcium"}
        summary, _ = score_run([case], [_status_record(caduet_generic, case_id="G01")])
        self.assertEqual(summary["wrong_drug_unscored"], 1)

    def test_brand_variant_and_exact_unbranded_generic_are_accepted(self) -> None:
        fresh = {"generic_nadac_unit_price": 0.5, "generic_nadac_as_of": "2026-11-25"}
        for top in (
            {"rxcui": "1", "brand_name": "Advair Diskus", "generic_name": "fluticasone propionate and salmeterol xinafoate"},
            {"rxcui": "2", "brand_name": None, "generic_name": "fluticasone propionate and salmeterol xinafoate"},
        ):
            summary, review = score_run([_status_case()], [_status_record(top, pricing=fresh)])
            self.assertEqual(summary["total_passed"], 1, review)

    def test_brand_only_case_needs_the_named_brand(self) -> None:
        case = _status_case(id="B01", category="brand_only", query="Ozempic", expect_generic_available=False,
                            expect_match_any=["ozempic", "semaglutide"], accept_brands=["ozempic"], require_ingredients=[])
        wegovy = {"rxcui": "3", "brand_name": "Wegovy", "generic_name": "semaglutide"}
        summary, _ = score_run([case], [_status_record(wegovy, gen=False, case_id="B01")])
        self.assertEqual(summary["wrong_drug_unscored"], 1)

    def test_stale_or_undated_generic_price_fails(self) -> None:
        advair = {"rxcui": "1", "brand_name": "Advair", "generic_name": "fluticasone propionate and salmeterol xinafoate"}
        stale = {"generic_nadac_unit_price": 0.5, "generic_nadac_as_of": "2025-12-17"}
        summary, review = score_run([_status_case()], [_status_record(advair, pricing=stale)])
        self.assertEqual(summary["total_passed"], 0)
        self.assertEqual(summary["pricing_sanity"]["stale_or_undated"], 1)
        self.assertIn("stale_price(2025-12-17", review[0]["issue"])

        undated = {"generic_nadac_unit_price": 0.5}
        summary, review = score_run([_status_case()], [_status_record(advair, pricing=undated)])
        self.assertIn("price_date_missing", review[0]["issue"])

    def test_stale_price_date_fails_even_when_no_price_is_shown(self) -> None:
        # Production Prilosec: "generic available", no matched price, newest generic price a
        # year old. The old scorer only checked dates when a price was shown, so this passed.
        advair = {"rxcui": "1", "brand_name": "Advair", "generic_name": "fluticasone propionate and salmeterol xinafoate"}
        stale_no_price = {"generic_nadac_unit_price": None, "generic_nadac_as_of": "2025-12-17"}
        summary, review = score_run([_status_case()], [_status_record(advair, pricing=stale_no_price)])
        self.assertEqual(summary["total_passed"], 0)
        self.assertIn("stale_price(2025-12-17", review[0]["issue"])

        fresh_no_price = {"generic_nadac_unit_price": None, "generic_nadac_as_of": "2026-11-25"}
        summary, _ = score_run([_status_case()], [_status_record(advair, pricing=fresh_no_price)])
        self.assertEqual(summary["total_passed"], 1)

        # No price and no date: availability rests on FDA listings alone. Not a freshness failure
        # (whether listings alone are enough is a separate, open policy decision).
        summary, _ = score_run([_status_case()], [_status_record(advair, pricing={})])
        self.assertEqual(summary["total_passed"], 1)

    def test_future_generic_price_date_fails(self) -> None:
        advair = {"rxcui": "1", "brand_name": "Advair", "generic_name": "fluticasone propionate and salmeterol xinafoate"}
        future = {"generic_nadac_unit_price": 0.03668, "generic_nadac_as_of": "2026-12-02"}
        rec = _status_record(advair, pricing=future)
        rec["run_date"] = "2026-12-01"
        summary, review = score_run([_status_case()], [rec])
        self.assertEqual(summary["total_passed"], 0)
        self.assertEqual(summary["pricing_sanity"]["stale_or_undated"], 1)
        self.assertIn("future_price(2026-12-02", review[0]["issue"])

    def test_dosage_form_drift_between_runs_fails(self) -> None:
        case = _status_case(
            id="G19",
            query="Depakote",
            expect_match_any=["depakote", "divalproex"],
            accept_brands=["depakote"],
            require_ingredients=["divalproex"],
        )
        base_drug = {"rxcui": "1099626", "brand_name": "Depakote", "generic_name": "divalproex sodium", "dosage_form": "delayed release oral tablet"}
        drifted_drug = {"rxcui": "1099598", "brand_name": "Depakote", "generic_name": "divalproex sodium", "dosage_form": "delayed release oral capsule"}
        baseline = [_status_record(base_drug, case_id="G19")]
        drifted = [_status_record(drifted_drug, case_id="G19")]

        # Unexplained drift between runs must fail
        summary, review = score_run([case], drifted, baseline_records=baseline)
        self.assertEqual(summary["total_passed"], 0)
        self.assertEqual(summary["dosage_form_drift"], 1)
        self.assertIn("dosage_form_drift(delayed release oral tablet->delayed release oral capsule)", review[0]["issue"])

        # Identical dosage_form across runs passes
        summary_same, review_same = score_run([case], baseline, baseline_records=baseline)
        self.assertEqual(summary_same["total_passed"], 1)
        self.assertEqual(summary_same["dosage_form_drift"], 0)
        self.assertEqual(review_same, [])

        # Explicitly allowed form change (explained by a code change) passes
        summary_ok, review_ok = score_run([case], drifted, baseline_records=baseline, allowed_form_changes={"G19"})
        self.assertEqual(summary_ok["total_passed"], 1)
        self.assertEqual(summary_ok["dosage_form_drift"], 0)
        self.assertEqual(review_ok, [])


class RunRecordTests(unittest.TestCase):
    def test_run_eval_records_dosage_form_for_the_drift_check(self) -> None:
        """run.py must record dosage_form, or score.py --baseline has nothing to compare."""
        import run
        from score import _record_dosage_form

        def fake_http_json(url, payload=None, timeout=20.0):
            if url.endswith("/api/drugs/search"):
                return 200, {"drugs": [{"rxcui": "1099626", "brand_name": "Depakote", "generic_name": "divalproex sodium",
                                         "dosage_form": "delayed release oral tablet"}]}, 5.0, None
            return 200, {"drugs": [{"rxcui": "1099565", "canonical_rxcui": "1099626", "brand_name": "Depakote",
                                    "generic_name": "divalproex sodium", "dosage_form": "delayed release oral tablet",
                                    "has_approved_generic": True, "commercial_generic_available": True}]}, 5.0, None

        original = run._http_json
        run._http_json = fake_http_json
        try:
            recs = run.run_eval([{"id": "G99", "category": "generic_available", "query": "Depakote"}], "http://x")
        finally:
            run._http_json = original
        rec = recs[0]
        self.assertEqual(rec["top_drugs"][0]["dosage_form"], "delayed release oral tablet")
        self.assertEqual(rec["check_drug"]["dosage_form"], "delayed release oral tablet")
        self.assertEqual(rec["check_drug"]["canonical_rxcui"], "1099626")
        self.assertEqual(_record_dosage_form(rec), "delayed release oral tablet")


if __name__ == "__main__":
    unittest.main()
