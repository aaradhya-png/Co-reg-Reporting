#!/usr/bin/env python3
"""
compare_rpl_models.py

Compares Model A vs Model B predicted RPL for every "bought" co-reg lead.

  Model A — ping_meta_predicted_rpl stored on the ping row at bid time (old model).
             Falls back to segment-mean from rpl_model.json when the field is empty.
  Model B — local XGBoost model (xgb_model.json + target_encoders.pkl).
             Features are extracted from ping_post_data at ping time:
             zip_code, state, device_type/browser/os (parsed from user_agent).
             Demographics (generation, gender, ethnicity) are unknown at ping time
             and fall back to the encoder's global_mean.

"Bought" = post_accepted=True AND promise_token matched in revenue_leads_plus.csv.

Run from all_context/:
    python scripts/compare_rpl_models.py

Outputs:
    rpl_model_comparison.csv
    coreg-dashboard/public/data/rpl_model_comparison.json  (picked up by dashboard)
"""

from __future__ import annotations

import csv
import json
import shutil
from collections import defaultdict
from pathlib import Path
from typing import Dict, List, Optional

import joblib
import numpy as np
import pandas as pd
import xgboost as xgb

# ── Paths ──────────────────────────────────────────────────────────────────────
BASE          = Path(__file__).resolve().parent.parent
PING_CSV      = BASE / "ping_post_data_only.csv"
LEADS_CSV     = BASE / "revenue_leads_plus.csv"
SOURCE_CSV    = BASE / "Co_reg_Source_ID_to_Metadata.csv"
ENCODERS_PKL  = BASE / "target_encoders.pkl"
XGB_MODEL     = BASE / "xgb_model.json"
RPL_MODEL_JSON = BASE / "coreg-dashboard" / "public" / "data" / "rpl_model.json"
OUT_CSV       = BASE / "rpl_model_comparison.csv"
OUT_JSON      = BASE / "coreg-dashboard" / "public" / "data" / "rpl_model_comparison.json"


# ── Source metadata ────────────────────────────────────────────────────────────
def load_co_reg_sources(source_csv: Path) -> Dict[str, str]:
    source_map: Dict[str, str] = {}
    with open(source_csv, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            source_map[row["Source ID"].strip()] = row["Nickname"].strip()
    source_map["1029"] = "Flex Marketing Co_Reg"
    source_map["1032"] = "Revenue Click Media Co_Reg"
    source_map.pop("1033", None)
    source_map.pop("1039", None)
    source_map.pop("2", None)
    return {sid: nick for sid, nick in source_map.items() if "Co_Reg" in nick}


# ── Device parsing (reuse logic from process_data.py) ─────────────────────────
def _device_type_from_ua(ua: str) -> str:
    u = (ua or "").lower()
    if "ipad" in u or ("android" in u and "mobile" not in u) or "tablet" in u:
        return "Tablet"
    if "mobi" in u or "iphone" in u or "ipod" in u or "android" in u:
        return "Mobile"
    if "windows nt" in u or "macintosh" in u or "x11" in u or "windows" in u or "linux" in u:
        return "Desktop"
    return "Unknown"

def _device_os_from_ua(ua: str) -> str:
    u = (ua or "").lower()
    if "ipad" in u:          return "iPadOS"
    if "iphone" in u or "ios" in u: return "iOS"
    if "android" in u:       return "Android"
    if "chrome os" in u:     return "Chrome OS"
    if "windows" in u:       return "Windows"
    if "mac" in u:           return "macOS"
    if "linux" in u:         return "Linux"
    return "Unknown"

def _browser_from_ua(ua: str) -> str:
    u = (ua or "").lower()
    if "samsungbrowser" in u: return "Samsung Browser"
    if "fban" in u or "fbav" in u: return "Facebook In-App"
    if "instagram" in u:      return "Instagram In-App"
    if "tiktok" in u:         return "TikTok In-App"
    if "edg/" in u:           return "Edge"
    if "opr/" in u or "opera" in u: return "Opera"
    if "firefox" in u:        return "Firefox"
    if "chrome" in u:         return "Chrome"
    if "safari" in u:         return "Safari"
    return "Other"


# ── Pass 1: collect post-accepted co-reg pings ─────────────────────────────────
def load_post_accepted_pings(ping_csv: Path, co_reg_sources: Dict[str, str]) -> Dict[str, Dict]:
    pings: Dict[str, Dict] = {}
    print(f"Pass 1: scanning {ping_csv.name} for post-accepted co-reg pings...")
    with open(ping_csv, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            src = row.get("source_id", "").strip()
            if src not in co_reg_sources:
                continue
            if row.get("post_accepted", "").strip().lower() != "true":
                continue
            token = row.get("promise_token", "").strip()
            if not token:
                continue

            ua = row.get("user_agent", "").strip()
            raw_dt = row.get("device_type", "").strip()
            device_type = raw_dt if raw_dt and raw_dt.lower() not in ("unknown", "0", "") else _device_type_from_ua(ua)
            device_os   = _device_os_from_ua(ua)
            browser     = _browser_from_ua(ua)

            pred_raw = row.get("ping_meta_predicted_rpl", "").strip()
            try:
                model_a = float(pred_raw) if pred_raw else None
            except (ValueError, TypeError):
                model_a = None

            pings[token] = {
                "promise_token":      token,
                "date":               (row.get("ping_timestamp", "") or "")[:10],
                "source_id":          src,
                "source_name":        co_reg_sources[src],
                "publisher_id":       row.get("publisher_id", "").strip(),
                "campaign_id":        row.get("campaign_id", "").strip() or "Unknown",
                "zip_code":           row.get("zip_code", "").strip(),
                "state":              row.get("state", "").strip().upper(),
                "city":               row.get("city", "").strip(),
                "user_agent":         ua,
                "device_type":        device_type,
                "device_os":          device_os,
                "browser":            browser,
                "model_a_prediction": model_a,
            }
    print(f"  Post-accepted co-reg pings: {len(pings):,}")
    return pings


# ── Pass 2: match against revenue leads ───────────────────────────────────────
def load_bought_leads(leads_csv: Path, post_accepted: Dict[str, Dict]) -> List[Dict]:
    bought: List[Dict] = []
    print(f"Pass 2: scanning {leads_csv.name} for matched leads...")
    with open(leads_csv, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            utm = row.get("utm_content", "").strip()
            if not utm or utm not in post_accepted:
                continue
            ping = post_accepted[utm]
            try:
                actual_rpl = float(row.get("expected_revenue", "") or 0)
            except (ValueError, TypeError):
                actual_rpl = 0.0

            bought.append({
                **ping,
                # Prefer lead-level geo if ping was missing it
                "zip_code":       row.get("zip_code", "").strip() or ping["zip_code"],
                "city":           row.get("city", "").strip() or ping["city"],
                "state":          row.get("state", "").strip().upper() or ping["state"],
                # Name fields for demographics (only available post-lead)
                "first_name":     row.get("first_name", "").strip(),
                "last_name":      row.get("last_name", "").strip(),
                # Outcome
                "actual_rpl":     actual_rpl,
                "furthest_stage": row.get("furthest_stage", "").strip(),
                "lead_id":        row.get("id", "").strip(),
            })
    print(f"  Bought (matched) leads: {len(bought):,}")
    return bought


# ── Model A: segment fallback when ping_meta_predicted_rpl is empty ──────────
def build_model_a_segment_lookup(rpl_model_json: Path) -> Dict:
    if not rpl_model_json.exists():
        return {}
    data = json.loads(rpl_model_json.read_text(encoding="utf-8"))
    return {(s["dim"], s["value"]): s["predicted_rpl_mean"] for s in data.get("by_segment", [])}

def model_a_segment_fallback(row: Dict, lookup: Dict) -> Optional[float]:
    candidates = [
        ("zip_tier",    row.get("zip_tier", "")),
        ("state",       row.get("state", "")),
        ("device_type", row.get("device_type", "")),
        ("source",      row.get("source_name", "")),
    ]
    hits = [lookup[k] for k in candidates if k in lookup]
    return float(np.mean(hits)) if hits else None


# ── Model B: local XGBoost inference ─────────────────────────────────────────
def load_model_b(encoders_pkl: Path, xgb_model: Path):
    print("Loading local model (target_encoders.pkl + xgb_model.json)...")
    encoders = joblib.load(str(encoders_pkl))
    model = xgb.XGBRegressor()
    model.load_model(str(xgb_model))
    print(f"  Encoder features: {encoders['features']}")
    print(f"  XGB trees: {model.n_estimators}, calibration scale: {encoders['portfolio_calibration_scale']:.4f}")
    return encoders, model

def _target_encode(value: str, series: "pd.Series", global_mean: float) -> float:
    """Look up encoded value; fall back to global_mean for unseen/missing."""
    v = str(value).strip() if value else ""
    if not v or v.lower() in ("unknown", "nan", "none", ""):
        return global_mean
    return float(series.get(v, global_mean))

def predict_model_b_batch(rows: List[Dict], encoders: Dict, model) -> List[float]:
    """Apply target encoding then run XGBoost on all rows at once."""
    em   = encoders["encoding_maps"]
    gm   = encoders["global_mean"]
    cs   = encoders["portfolio_calibration_scale"]
    feat = encoders["features"]

    records = []
    for row in rows:
        records.append({
            "zip_code":           _target_encode(row.get("zip_code", ""),     em.get("zip_code", pd.Series(dtype=float)),     gm),
            "state_code":         _target_encode(row.get("state", ""),        em.get("state_code", pd.Series(dtype=float)),    gm),
            "city_name":          _target_encode(row.get("city", ""),         em.get("city_name", pd.Series(dtype=float)),     gm),
            "county":             _target_encode(row.get("county", ""),       em.get("county", pd.Series(dtype=float)),        gm),
            "device_type":        _target_encode(row.get("device_type", ""),  em.get("device_type", pd.Series(dtype=float)),   gm),
            "device_browser":     _target_encode(row.get("browser", ""),      em.get("device_browser", pd.Series(dtype=float)),gm),
            "device_os":          _target_encode(row.get("device_os", ""),    em.get("device_os", pd.Series(dtype=float)),     gm),
            # Demographics unknown at ping time — fall back to global_mean
            "generation":         gm,
            "ethnicity":          gm,
            "gender":             gm,
            "language_preference":gm,
            # Numeric feature (NaN if unavailable)
            "avg_zip_home_price": row.get("avg_zip_home_price", np.nan),
        })

    X = pd.DataFrame(records)[feat]
    raw_scores = model.predict(X)
    return [float(s * cs) for s in raw_scores]


# ── Main ───────────────────────────────────────────────────────────────────────
def main() -> int:
    # Step 1: source metadata
    print("Loading source metadata...")
    co_reg_sources = load_co_reg_sources(SOURCE_CSV)
    print(f"  Co-reg sources: {len(co_reg_sources)}")

    # Step 2: collect bought leads
    post_accepted = load_post_accepted_pings(PING_CSV, co_reg_sources)
    bought = load_bought_leads(LEADS_CSV, post_accepted)
    if not bought:
        print("No bought leads found.")
        return 1

    # Step 3: Model A segment fallback lookup
    seg_lookup = build_model_a_segment_lookup(RPL_MODEL_JSON)

    # Step 4: load local Model B
    encoders, model = load_model_b(ENCODERS_PKL, XGB_MODEL)

    # Step 5: run Model B on all bought leads at once
    print(f"Running Model B inference on {len(bought):,} leads...")
    model_b_preds = predict_model_b_batch(bought, encoders, model)
    print("  Done.")

    # Step 6: assemble results
    print("Assembling comparison table...")
    results: List[Dict] = []
    for idx, row in enumerate(bought):
        model_a = row["model_a_prediction"]
        if model_a is None:
            model_a = model_a_segment_fallback(row, seg_lookup)

        model_b  = model_b_preds[idx]
        actual   = row["actual_rpl"] if row["actual_rpl"] > 0 else None

        def _diff(pred, act):
            return round(act - pred, 4) if (pred is not None and act is not None) else None
        def _pct(pred, act):
            return round((act - pred) / pred, 4) if (pred and act is not None) else None

        results.append({
            "promise_token":         row["promise_token"],
            "lead_id":               row["lead_id"],
            "date":                  row["date"],
            "source_name":           row["source_name"],
            "publisher_id":          row["publisher_id"],
            "campaign_id":           row["campaign_id"],
            "zip_code":              row["zip_code"],
            "state":                 row["state"],
            "device_type":           row["device_type"],
            "furthest_stage":        row["furthest_stage"],
            "model_a_prediction":    round(model_a, 4) if model_a is not None else None,
            "model_b_prediction":    round(model_b, 4),
            "actual_rpl":            round(actual, 4) if actual is not None else None,
            "model_a_vs_actual":     _diff(model_a, actual),
            "model_b_vs_actual":     _diff(model_b, actual),
            "model_a_vs_actual_pct": _pct(model_a, actual),
            "model_b_vs_actual_pct": _pct(model_b, actual),
            "model_b_vs_model_a":    round(model_b - model_a, 4) if model_a is not None else None,
            "model_a_source":        "ping_field" if row["model_a_prediction"] is not None else "segment_fallback",
        })

    # Step 7: summary
    rdf = pd.DataFrame(results)
    print("\n-- Comparison Summary --")
    print(f"  Total bought leads:              {len(results):,}")
    ma_avail = rdf["model_a_prediction"].notna().sum()
    print(f"  Model A available (ping field):  {rdf['model_a_source'].eq('ping_field').sum():,} "
          f"({rdf['model_a_source'].eq('ping_field').mean():.1%})")
    print(f"  Model A via segment fallback:    {rdf['model_a_source'].eq('segment_fallback').sum():,}")
    print(f"  Leads with actual RPL > 0:       {(rdf['actual_rpl'].fillna(0) > 0).sum():,}")

    for col, label in [
        ("model_a_prediction", "Model A predicted RPL"),
        ("model_b_prediction", "Model B predicted RPL"),
        ("actual_rpl",         "Actual RPL"),
    ]:
        s = rdf[col].dropna()
        if not s.empty:
            print(f"\n  {label}:")
            print(f"    mean={s.mean():.4f}  median={s.median():.4f}  "
                  f"min={s.min():.4f}  max={s.max():.4f}")

    for col, label in [
        ("model_a_vs_actual_pct", "Model A error %"),
        ("model_b_vs_actual_pct", "Model B error %"),
    ]:
        s = rdf[col].dropna()
        if not s.empty:
            print(f"\n  {label}: MAE={s.abs().mean():.1%}  bias={s.mean():+.1%}")

    # Step 8: write outputs
    rdf.to_csv(OUT_CSV, index=False)
    print(f"\n  Wrote {OUT_CSV.name} ({len(results):,} rows)")

    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(
        json.dumps(results, indent=2, default=lambda x: None if (isinstance(x, float) and np.isnan(x)) else x),
        encoding="utf-8",
    )
    print(f"  Wrote {OUT_JSON.relative_to(BASE)}")
    print("\nDone.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
