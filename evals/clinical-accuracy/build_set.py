#!/usr/bin/env python3
"""Build the gold clinical accuracy & search benchmark dataset for Rx Savings Watch.

Writes evals/clinical-accuracy/data/cases.json with deterministic IDs across 5 categories:
  - generic_available: drugs with FDA-approved commercial generics stocked at U.S. pharmacies
  - brand_only: patent-protected / biologic brand drugs without a commercial generic
  - generic_name_lookup: searches by generic ingredient name
  - typo_resilience: realistic patient misspellings
  - negative_non_drugs: non-drug strings that must return zero results
"""

from __future__ import annotations

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT_PATH = HERE / "data" / "cases.json"


# Strict identity for cases whose generic status is scored: the top search result must be one
# of these brands, or an unbranded generic with exactly these ingredients (score._is_drug).
IDENTITY: dict[str, tuple[list[str], list[str]]] = {
    "Lipitor": (["lipitor"], ["atorvastatin"]),
    "Crestor": (["crestor"], ["rosuvastatin"]),
    "Synthroid": (["synthroid"], ["levothyroxine"]),
    "Plavix": (["plavix"], ["clopidogrel"]),
    "Norvasc": (["norvasc"], ["amlodipine"]),
    "Zoloft": (["zoloft"], ["sertraline"]),
    "Prozac": (["prozac"], ["fluoxetine"]),
    "Lexapro": (["lexapro"], ["escitalopram"]),
    "Lyrica": (["lyrica"], ["pregabalin"]),
    "Celebrex": (["celebrex"], ["celecoxib"]),
    "Adderall": (["adderall"], ["amphetamine"]),
    "Advair": (["advair"], ["fluticasone", "salmeterol"]),
    "Metformin": (["glucophage"], ["metformin"]),
    "Lisinopril": (["prinivil", "zestril"], ["lisinopril"]),
    "Losartan": (["cozaar"], ["losartan"]),
    "Omeprazole": (["prilosec"], ["omeprazole"]),
    "Gabapentin": (["neurontin"], ["gabapentin"]),
    "Symbicort": (["symbicort"], ["budesonide", "formoterol"]),
    # Boundary cases: DR vs ER release classes, U100 vs U300 insulin, combination product
    "Depakote": (["depakote"], ["divalproex"]),
    "Depakote ER": (["depakote er"], ["divalproex"]),
    "Lantus": (["lantus"], ["insulin glargine"]),
    "Hyzaar": (["hyzaar"], ["losartan", "hydrochlorothiazide"]),
    "Ozempic": (["ozempic"], []),
    "Wegovy": (["wegovy"], []),
    "Rybelsus": (["rybelsus"], []),
    "Mounjaro": (["mounjaro"], []),
    "Zepbound": (["zepbound"], []),
    "Jardiance": (["jardiance"], []),
    "Dupixent": (["dupixent"], []),
    "Skyrizi": (["skyrizi"], []),
    "Rinvoq": (["rinvoq"], []),
    "Cosentyx": (["cosentyx"], []),
    "Taltz": (["taltz"], []),
    "Otezla": (["otezla"], []),
    "Trulicity": (["trulicity"], []),
    "Enbrel": (["enbrel"], []),
    "Eliquis": (["eliquis"], []),
}
# Brand-only cases list no ingredients on purpose: semaglutide alone would let Wegovy stand
# in for Ozempic, so only the named brand counts.


def _identity(query: str) -> dict:
    brands, ingredients = IDENTITY[query]
    return {"accept_brands": brands, "require_ingredients": ingredients}


def build_cases() -> list[dict]:
    cases: list[dict] = []

    # 1. Commercial generic available (indisputable U.S. pharmacy generics)
    generic_available = [
        ("Lipitor", ["lipitor", "atorvastatin"]),
        ("Crestor", ["crestor", "rosuvastatin"]),
        ("Synthroid", ["synthroid", "levothyroxine"]),
        ("Plavix", ["plavix", "clopidogrel"]),
        ("Norvasc", ["norvasc", "amlodipine"]),
        ("Zoloft", ["zoloft", "sertraline"]),
        ("Prozac", ["prozac", "fluoxetine"]),
        ("Lexapro", ["lexapro", "escitalopram"]),
        ("Lyrica", ["lyrica", "pregabalin"]),
        ("Celebrex", ["celebrex", "celecoxib"]),
        ("Adderall", ["adderall", "amphetamine", "dextroamphetamine"]),
        ("Advair", ["advair", "fluticasone", "salmeterol"]),
        ("Metformin", ["metformin", "glucophage"]),
        ("Lisinopril", ["lisinopril", "prinivil", "zestril"]),
        ("Losartan", ["losartan", "cozaar"]),
        ("Omeprazole", ["omeprazole", "prilosec"]),
        ("Gabapentin", ["gabapentin", "neurontin"]),
        ("Symbicort", ["symbicort", "budesonide", "formoterol"]),
        # Boundary cases: DR vs ER (Depakote vs Depakote ER), U100 vs U300 insulin (Lantus), combo (Hyzaar)
        ("Depakote", ["depakote", "divalproex"]),
        ("Depakote ER", ["depakote er", "divalproex"]),
        ("Lantus", ["lantus", "insulin glargine"]),
        ("Hyzaar", ["hyzaar", "losartan", "hydrochlorothiazide"]),
    ]
    for i, (query, expect_any) in enumerate(generic_available, start=1):
        cases.append({
            "id": f"G{i:02d}",
            "category": "generic_available",
            "query": query,
            "expect_match_any": expect_any,
            **_identity(query),
            "expect_generic_available": True,
            "allow_live": query == "Depakote ER",
        })

    # 2. Brand-only (patent-protected / no commercial small-molecule generic)
    brand_only = [
        ("Ozempic", ["ozempic", "semaglutide"]),
        ("Wegovy", ["wegovy", "semaglutide"]),
        ("Rybelsus", ["rybelsus", "semaglutide"]),
        ("Mounjaro", ["mounjaro", "tirzepatide"]),
        ("Zepbound", ["zepbound", "tirzepatide"]),
        ("Jardiance", ["jardiance", "empagliflozin"]),
        ("Dupixent", ["dupixent", "dupilumab"]),
        ("Skyrizi", ["skyrizi", "risankizumab"]),
        ("Rinvoq", ["rinvoq", "upadacitinib"]),
        ("Cosentyx", ["cosentyx", "secukinumab"]),
        ("Taltz", ["taltz", "ixekizumab"]),
        ("Otezla", ["otezla", "apremilast"]),
        ("Trulicity", ["trulicity", "dulaglutide"]),
        # FDA-approved biosimilars NOT yet sold in the U.S. (patent-blocked):
        # - FDA Drugs@FDA BLA761042 (Erelzi, Sandoz, approved 2016-08-30; 0 finished commercial NDCs in OpenFDA NDC)
        # - FDA Drugs@FDA BLA761066 (Eticovo, Samsung Bioepis Co Ltd, approved 2019-04-25; 0 finished commercial NDCs in OpenFDA NDC)
        ("Enbrel", ["enbrel", "etanercept"]),
        # FDA-approved small-molecule generics NOT yet sold in the U.S. (patent-blocked; pre-registered OpenFDA NDCs are not proof of sale):
        # - FDA Drugs@FDA ANDA209898 (Regcon Holdings, approved 2020-09-11)
        # - FDA Drugs@FDA ANDA209810 (Impax, approved 2025-02-14)
        ("Eliquis", ["eliquis", "apixaban"]),
    ]
    for i, (query, expect_any) in enumerate(brand_only, start=1):
        cases.append({
            "id": f"B{i:02d}",
            "category": "brand_only",
            "query": query,
            "expect_match_any": expect_any,
            **_identity(query),
            "expect_generic_available": False,
            "allow_live": False,
        })

    # 3. Generic ingredient lookups
    generic_lookups = [
        ("atorvastatin", ["atorvastatin", "lipitor"]),
        ("apixaban", ["apixaban", "eliquis"]),
        ("empagliflozin", ["empagliflozin", "jardiance"]),
        ("semaglutide", ["semaglutide", "ozempic", "wegovy", "rybelsus"]),
        ("sertraline", ["sertraline", "zoloft"]),
        ("rosuvastatin", ["rosuvastatin", "crestor"]),
        ("levothyroxine", ["levothyroxine", "synthroid"]),
        ("rivaroxaban", ["rivaroxaban", "xarelto"]),
    ]
    for i, (query, expect_any) in enumerate(generic_lookups, start=1):
        cases.append({
            "id": f"I{i:02d}",
            "category": "generic_name_lookup",
            "query": query,
            "expect_match_any": expect_any,
            "expect_generic_available": None,
            "allow_live": False,
        })

    # 4. Realistic patient misspellings (tests live-discovery / typo fallback)
    typos = [
        ("lipiter", ["lipitor", "atorvastatin"]),
        ("ozempik", ["ozempic", "semaglutide"]),
        ("metformn", ["metformin"]),
        ("eliqus", ["eliquis", "apixaban"]),
        ("jardince", ["jardiance", "empagliflozin"]),
        ("synthriod", ["synthroid", "levothyroxine"]),
        ("atorvastin", ["atorvastatin", "lipitor"]),
        ("gabapntin", ["gabapentin", "neurontin"]),
    ]
    for i, (query, expect_any) in enumerate(typos, start=1):
        cases.append({
            "id": f"T{i:02d}",
            "category": "typo_resilience",
            "query": query,
            "expect_match_any": expect_any,
            "expect_generic_available": None,
            "allow_live": True,
        })

    # 5. Negative non-drug queries (must return 0 matches, no hallucinations)
    negatives = [
        "xyzzyNotADrug123",
        "qwertyuiopzxcv",
        "banana smoothie",
        "vitamin unicorn",
        "999999999999",
        "asdfghjkl",
    ]
    for i, query in enumerate(negatives, start=1):
        cases.append({
            "id": f"N{i:02d}",
            "category": "negative_non_drugs",
            "query": query,
            "expect_match_any": [],
            "expect_generic_available": None,
            "allow_live": False,
        })

    return cases


def main() -> None:
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    cases = build_cases()
    OUT_PATH.write_text(json.dumps(cases, indent=2) + "\n", encoding="utf-8")
    by_cat: dict[str, int] = {}
    for c in cases:
        by_cat[c["category"]] = by_cat.get(c["category"], 0) + 1
    print(f"Wrote {len(cases)} cases to {OUT_PATH}")
    for cat, count in by_cat.items():
        print(f"  {cat}: {count}")


if __name__ == "__main__":
    main()
