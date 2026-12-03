#!/usr/bin/env python3
"""Run the clinical accuracy & search eval against a local or remote Rx Savings Watch server.

Usage:
  python evals/clinical-accuracy/run.py --out evals/clinical-accuracy/results/run-1.jsonl
  python evals/clinical-accuracy/run.py --url https://rx.dangling-dice-studios.com --out evals/clinical-accuracy/results/prod-1.jsonl
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
DEFAULT_CASES = HERE / "data" / "cases.json"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _http_json(url: str, payload: dict | None = None, timeout: float = 20.0) -> tuple[int, dict | None, float, str | None]:
    t0 = time.perf_counter()
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            return resp.status, json.loads(raw), elapsed_ms, None
    except urllib.error.HTTPError as e:
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        body = e.read().decode("utf-8", errors="replace")[:300]
        return e.code, None, elapsed_ms, f"HTTP {e.code}: {body}"
    except Exception as e:  # noqa: BLE001
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        return 0, None, elapsed_ms, str(e)


def _wait_healthy(base_url: str, timeout_s: float = 15.0) -> None:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        status, body, _, _ = _http_json(f"{base_url}/health", timeout=2.0)
        if status == 200 and body and body.get("status") == "healthy":
            return
        time.sleep(0.25)
    raise RuntimeError(f"Server at {base_url} did not become healthy within {timeout_s}s")


def _start_local_server(port: int) -> subprocess.Popen:
    env = os.environ.copy()
    env["PORT"] = str(port)
    env["RATE_LIMIT_MAX_REQUESTS"] = "10000"
    env["LIVE_DISCOVERY_MAX_PER_IP"] = "500"
    return subprocess.Popen(
        ["node", "src/server.js"],
        cwd=str(REPO_ROOT / "server"),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def run_eval(cases: list[dict], base_url: str, skip_live: bool = False) -> list[dict]:
    results: list[dict] = []
    for idx, case in enumerate(cases, start=1):
        allow_live = bool(case.get("allow_live", False)) and not skip_live
        search_payload = {"q": case["query"], "limit": 10, "live": allow_live}
        s_status, s_body, s_ms, s_err = _http_json(f"{base_url}/api/drugs/search", search_payload)
        drugs = (s_body or {}).get("drugs", []) if s_status == 200 else []

        top_rxcui = drugs[0].get("rxcui") if drugs else None
        check_record = None
        c_ms = None
        c_err = None

        # Only call /api/check-updates when we have a matched drug and expect clinical status/pricing
        if top_rxcui and case["category"] in ("generic_available", "brand_only", "generic_name_lookup"):
            c_status, c_body, c_ms, c_err = _http_json(
                f"{base_url}/api/check-updates",
                {"rxcuis": [str(top_rxcui)]},
            )
            if c_status == 200 and c_body and c_body.get("drugs"):
                check_record = c_body["drugs"][0]

        rec = {
            "id": case["id"],
            "run_date": time.strftime("%Y-%m-%d"),
            "category": case["category"],
            "query": case["query"],
            "allow_live": allow_live,
            "search_status": s_status,
            "search_ms": round(s_ms, 2),
            "search_error": s_err,
            "discovered_live": bool((s_body or {}).get("discovered_live", False)),
            "top_drugs": [
                {
                    "rxcui": d.get("rxcui"),
                    "brand_name": d.get("brand_name"),
                    "generic_name": d.get("generic_name"),
                    "dosage_form": d.get("dosage_form"),
                }
                for d in drugs[:5]
            ],
            "check_ms": round(c_ms, 2) if c_ms is not None else None,
            "check_error": c_err,
            "check_drug": {
                "rxcui": check_record.get("rxcui"),
                "brand_name": check_record.get("brand_name"),
                "generic_name": check_record.get("generic_name"),
                # score.py --baseline compares this between runs (dosage_form_drift); without it
                # the drift check had nothing to compare and always passed.
                "dosage_form": check_record.get("dosage_form"),
                "canonical_rxcui": check_record.get("canonical_rxcui"),
                "has_approved_generic": check_record.get("has_approved_generic"),
                "commercial_generic_available": check_record.get("commercial_generic_available"),
                "substitution_status": check_record.get("substitution_status"),
                "te_code": check_record.get("te_code"),
                "pricing": check_record.get("pricing"),
                "has_active_shortage": check_record.get("has_active_shortage"),
            } if check_record else None,
        }
        results.append(rec)
        print(f"[{idx:02d}/{len(cases)}] {case['id']} ({case['category']}) q={case['query']!r} -> {len(drugs)} hit(s) in {s_ms:.0f}ms")
    return results


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Rx Savings Watch clinical accuracy eval")
    parser.add_argument("--cases", type=Path, default=DEFAULT_CASES)
    parser.add_argument("--url", type=str, default=None, help="Existing server URL (omit to spawn local server)")
    parser.add_argument("--out", type=Path, required=True, help="Output JSONL path")
    parser.add_argument("--skip-live", action="store_true", help="Disable live FDA/RxNorm discovery for typo queries")
    args = parser.parse_args()

    cases = json.loads(args.cases.read_text(encoding="utf-8"))
    proc: subprocess.Popen | None = None
    base_url = args.url.rstrip("/") if args.url else None

    try:
        if not base_url:
            port = _free_port()
            base_url = f"http://127.0.0.1:{port}"
            proc = _start_local_server(port)
            _wait_healthy(base_url)
            print(f"Started local server on {base_url}")

        results = run_eval(cases, base_url, skip_live=args.skip_live)
        args.out.parent.mkdir(parents=True, exist_ok=True)
        with args.out.open("w", encoding="utf-8") as f:
            for rec in results:
                f.write(json.dumps(rec) + "\n")
        print(f"Wrote {len(results)} records to {args.out}")
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


if __name__ == "__main__":
    main()
