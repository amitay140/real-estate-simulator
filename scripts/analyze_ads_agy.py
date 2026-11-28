#!/usr/bin/env python3
"""
Phase 5D: Headless Yad2 Ad Description Analyzer via local `agy --print`.

Uses your existing Gemini / Antigravity CLI subscription (`agy`) with strict JSON Schema
output — zero Gemini API key required.

Usage:
  python3 scripts/analyze_ads_agy.py shortlist-for-llm.json -o shortlist-enriched.json
  python3 scripts/analyze_ads_agy.py shortlist-for-llm.json --dry-run
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

VALID_PB_STAGES = {
    "none",
    "early_talk",
    "signatures",
    "developer_selected",
    "deposited",
    "approved",
    "permit_soon",
}

VALID_CONDITIONS = {
    "renovated",
    "livable",
    "needs_renovation",
    "unknown",
}

DEFAULT_SCHEMA_PATH = Path(__file__).resolve().parent / "ad_schema.json"


def normalize_llm_item(raw: Dict[str, Any]) -> Dict[str, Any]:
    stage = str(raw.get("pb_stage_claimed") or "none").strip()
    if stage not in VALID_PB_STAGES:
        stage = "none"

    cond = str(raw.get("condition") or "unknown").strip()
    if cond not in VALID_CONDITIONS:
        cond = "unknown"

    extra_raw = raw.get("claimed_extra_sqm")
    extra_sqm: Optional[float] = None
    if isinstance(extra_raw, (int, float)) and not isinstance(extra_raw, bool):
        if 0 < float(extra_raw) <= 80:
            extra_sqm = float(extra_raw)

    dev_raw = raw.get("claimed_developer")
    developer = str(dev_raw).strip() if isinstance(dev_raw, str) and dev_raw.strip() else None

    flags_raw = raw.get("red_flags")
    red_flags: List[str] = []
    if isinstance(flags_raw, list):
        for item in flags_raw[:6]:
            txt = str(item).strip()
            if txt:
                red_flags.append(txt)

    summary = str(raw.get("summary_he") or "").strip()[:240]

    return {
        "pb_stage_claimed": stage,
        "claimed_extra_sqm": extra_sqm,
        "claimed_developer": developer,
        "condition": cond,
        "red_flags": red_flags,
        "summary_he": summary,
    }


def build_prompt(listings: List[Dict[str, Any]]) -> str:
    compact = []
    for item in listings:
        compact.append({
            "canonicalId": item.get("canonicalId") or item.get("sourceId") or "",
            "address": item.get("address") or "",
            "price": item.get("price"),
            "sqm": item.get("sqm"),
            "rooms": item.get("rooms"),
            "description": str(item.get("description") or "").strip()[:1500],
        })

    instructions = (
        "You are an objective Israeli real-estate underwriting analyst.\n"
        "Extract ONLY facts explicitly stated in each listing's Hebrew `description`.\n"
        "Rules:\n"
        "1. Do NOT invent or assume facts not written in `description`.\n"
        "2. Map `pb_stage_claimed` strictly to: none, early_talk, signatures, developer_selected, deposited, approved, permit_soon.\n"
        "3. If no Pinui-Binui / TAMA renewal is mentioned, set `pb_stage_claimed` to \"none\".\n"
        "4. Extract `claimed_extra_sqm` ONLY if an explicit interior addition in sqm is stated (else null).\n"
        "5. Extract `claimed_developer` ONLY if a developer name is explicitly written (else null).\n"
        "6. Keep `red_flags` concise in Hebrew. ALWAYS explicitly check for & flag special occupancy/ownership risks: "
        "\"דייר מוגן\", \"זכות מגורים ללא שכירות\", \"דמי מפתח\", \"בעלות חלקית\", \"כונס נכסים\", \"מושכרת לטווח ארוך\", \"חריגת בנייה\", \"קומת קרקע\", \"ללא מעלית\".\n"
        "7. Return strictly valid JSON matching the schema with one entry per input `canonicalId`.\n\n"
        "Input listings:\n"
    )
    return instructions + json.dumps(compact, ensure_ascii=False, indent=2)


def find_agy_binary(explicit_path: Optional[str] = None) -> str:
    if explicit_path:
        return explicit_path
    found = shutil.which("agy")
    if found:
        return found
    for candidate in ("/opt/homebrew/bin/agy", "/usr/local/bin/agy"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return "agy"


def build_agy_command(
    agy_bin: str,
    schema_path: Path,
    prompt: str,
    model: Optional[str] = None,
    effort: Optional[str] = None,
    timeout_sec: int = 120,
) -> List[str]:
    cmd = [
        agy_bin,
        "--output-format", "json",
        "--json-schema", str(schema_path),
        "--disable-slash-commands",
        "--print-timeout", f"{timeout_sec}s",
    ]
    if model:
        cmd.extend(["--model", model])
    if effort:
        cmd.extend(["--effort", effort])
    cmd.extend(["--print", prompt])
    return cmd


def extract_results_from_agy_output(stdout_text: str) -> List[Dict[str, Any]]:
    """Unwrap various JSON envelopes returned by `agy --print --output-format json`."""
    raw = stdout_text.strip()
    if not raw:
        return []

    def try_parse(s: str) -> Any:
        try:
            return json.loads(s)
        except Exception:
            return None

    parsed = try_parse(raw)
    if parsed is None:
        # Fallback: extract last JSON object block if CLI printed log lines before JSON
        m = re.search(r"(\{[\s\S]*\})\s*$", raw)
        if m:
            parsed = try_parse(m.group(1))

    if isinstance(parsed, dict):
        if isinstance(parsed.get("results"), list):
            return parsed["results"]
        for key in ("structured_output", "output", "result", "response", "text", "content"):
            val = parsed.get(key)
            if isinstance(val, dict) and isinstance(val.get("results"), list):
                return val["results"]
            if isinstance(val, str):
                inner = try_parse(val.strip())
                if isinstance(inner, dict) and isinstance(inner.get("results"), list):
                    return inner["results"]
                # Strip markdown json fences if any
                m_fence = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", val)
                if m_fence:
                    inner2 = try_parse(m_fence.group(1))
                    if isinstance(inner2, dict) and isinstance(inner2.get("results"), list):
                        return inner2["results"]

    if isinstance(parsed, list):
        return parsed
    return []


def dry_run_extract(listings: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Deterministic zero-quota mock extraction for --dry-run testing."""
    results = []
    for item in listings:
        desc = str(item.get("description") or "")
        stage = "none"
        if "היתר" in desc:
            stage = "permit_soon"
        elif "מאושר" in desc or "תב\"ע מאושרת" in desc:
            stage = "approved"
        elif "הופקדה" in desc or "להפקדה" in desc:
            stage = "deposited"
        elif "יזם נבחר" in desc or "נבחר יזם" in desc:
            stage = "developer_selected"
        elif "חתימות" in desc:
            stage = "signatures"
        elif "פינוי בינוי" in desc or "התחדשות עירונית" in desc:
            stage = "early_talk"

        cond = "unknown"
        if "משופצ" in desc:
            cond = "renovated"
        elif "לשיפוץ" in desc:
            cond = "needs_renovation"
        elif "שמור" in desc or "מושכרת" in desc:
            cond = "livable"

        extra_m = re.search(r"\+\s*(\d{1,2})\s*מ[\"״']ר", desc)
        extra_sqm = float(extra_m.group(1)) if extra_m else None

        flags = []
        if any(k in desc for k in ("דייר מוגן", "דמי מפתח", "ללא שכירות", "לכל החיים", "קשיש", "מבוגר")):
            flags.append("דייר מוגן / זכות מגורים ללא שכירות")
        if any(k in desc for k in ("בעלות חלקית", "חלק מדירה", "שותפות")):
            flags.append("בעלות חלקית")
        if "כונס" in desc:
            flags.append("כונס נכסים")
        if "מושכרת" in desc:
            flags.append("מושכרת")
        if "תיווך" in desc:
            flags.append("תיווך")

        results.append({
            "canonicalId": item.get("canonicalId") or item.get("sourceId") or "",
            "pb_stage_claimed": stage,
            "claimed_extra_sqm": extra_sqm,
            "claimed_developer": None,
            "condition": cond,
            "red_flags": flags,
            "summary_he": "בדיקת dry-run מקומית ללא קריאת מודל.",
        })
    return results


def merge_llm_into_listings(
    listings: List[Dict[str, Any]],
    extracted: List[Dict[str, Any]],
) -> int:
    by_id: Dict[str, Dict[str, Any]] = {}
    for row in extracted:
        if not isinstance(row, dict):
            continue
        cid = str(row.get("canonicalId") or "").strip()
        if cid:
            by_id[cid] = normalize_llm_item(row)

    merged_count = 0
    for item in listings:
        cid = str(item.get("canonicalId") or item.get("sourceId") or "").strip()
        if cid and cid in by_id:
            item["llm"] = by_id[cid]
            merged_count += 1
    return merged_count


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Analyze Yad2 ad descriptions with local headless `agy --print --json-schema`."
    )
    parser.add_argument("input_json", help="Path to shortlist-for-llm.json exported from Workspace 3")
    parser.add_argument("-o", "--output", help="Output enriched JSON path (default: <input>-enriched.json)")
    parser.add_argument("--schema", default=str(DEFAULT_SCHEMA_PATH), help="Path to ad_schema.json")
    parser.add_argument("--model", default=None, help="Optional agy model override (e.g. gemini-2.5-flash)")
    parser.add_argument("--effort", default=None, choices=["low", "medium", "high"], help="Optional reasoning effort (only for models that support --effort)")
    parser.add_argument("--timeout", type=int, default=120, help="Timeout in seconds for agy CLI")
    parser.add_argument("--agy-bin", default=None, help="Explicit path to agy binary")
    parser.add_argument("--dry-run", action="store_true", help="Validate command & run local deterministic mock without calling agy")
    args = parser.parse_args(argv)

    input_path = Path(args.input_json).expanduser().resolve()
    if not input_path.is_file():
        print(f"Error: Input file not found: {input_path}", file=sys.stderr)
        return 1

    schema_path = Path(args.schema).expanduser().resolve()
    if not schema_path.is_file():
        print(f"Error: Schema file not found: {schema_path}", file=sys.stderr)
        return 1

    payload = json.loads(input_path.read_text(encoding="utf-8"))
    if isinstance(payload, list):
        listings = payload
        wrapper_obj = None
    elif isinstance(payload, dict) and isinstance(payload.get("listings"), list):
        listings = payload["listings"]
        wrapper_obj = payload
    else:
        print("Error: Expected a JSON array or an object with a 'listings' array.", file=sys.stderr)
        return 1

    eligible = [item for item in listings if len(str(item.get("description") or "").strip()) >= 5]
    if not eligible:
        print("No listings with non-empty descriptions found to analyze.", file=sys.stderr)
        return 0

    prompt = build_prompt(eligible)
    agy_bin = find_agy_binary(args.agy_bin)
    cmd = build_agy_command(agy_bin, schema_path, prompt, model=args.model, effort=args.effort, timeout_sec=args.timeout)

    if args.dry_run:
        extracted = dry_run_extract(eligible)
    else:
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=args.timeout + 15,
                check=False,
            )
        except FileNotFoundError:
            print(f"Error: Could not find `agy` binary ({agy_bin}).", file=sys.stderr)
            return 2
        except subprocess.TimeoutExpired:
            print(f"Error: `agy` timed out after {args.timeout}s.", file=sys.stderr)
            return 3

        if proc.returncode != 0:
            print(f"Error: `agy` exited with code {proc.returncode}:\n{proc.stderr}", file=sys.stderr)
            return proc.returncode

        extracted = extract_results_from_agy_output(proc.stdout)
        if not extracted:
            print("Error: Could not parse structured JSON results from `agy` output.", file=sys.stderr)
            return 4

    merged_count = merge_llm_into_listings(listings, extracted)

    output_path = (
        Path(args.output).expanduser().resolve()
        if args.output
        else input_path.with_name(input_path.stem + "-enriched.json")
    )
    out_data = wrapper_obj if wrapper_obj is not None else listings
    output_path.write_text(json.dumps(out_data, ensure_ascii=False, indent=2), encoding="utf-8")

    summary = {
        "ok": True,
        "dryRun": bool(args.dry_run),
        "input": str(input_path),
        "output": str(output_path),
        "analyzedCount": len(eligible),
        "mergedCount": merged_count,
        "commandPreview": cmd[:-1] + ["<prompt>"],
    }
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
