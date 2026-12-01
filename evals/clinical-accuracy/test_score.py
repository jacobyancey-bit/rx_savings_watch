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
                "search_status": 200,
                "search_ms": 12.0,
                "check_ms": 8.0,
                "top_drugs": [{"rxcui": "1", "brand_name": "Lipitor", "generic_name": "atorvastatin"}],
                "check_drug": {
                    "commercial_generic_available": True,
                    "pricing": {"brand_nadac_unit_price": 10.0, "generic_nadac_unit_price": 0.2, "estimated_savings_pct": 98.0},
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


if __name__ == "__main__":
    unittest.main()
