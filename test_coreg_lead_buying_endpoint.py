#!/usr/bin/env python3

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import boto3
import numpy as np
import pandas as pd
from botocore.exceptions import ClientError


REGION = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-west-2"
ENDPOINT_NAME = os.environ.get("COREG_LEAD_BUYING_ENDPOINT_NAME", "coreg-lead-buying-model-endpoint")
DATASET_S3_PREFIX = os.environ.get(
    "COREG_LEAD_BUYING_DATASET_S3_PREFIX",
    "s3://mlbucket-sagemaker/ml-models-mlops/coreg-lead-buying-model/dataset/",
)

HERE = Path(__file__).parent
DATASET_DIR = HERE / "dataset"

LOCAL_JSON = os.environ.get(
    "COREG_LEAD_BUYING_LOCAL_JSON", str(HERE / "coreg_lead_buying_sample_data.json")
)
MAX_ROWS = int(os.environ.get("COREG_LEAD_BUYING_MAX_ROWS", "10"))
WARMUP_REQUESTS = int(os.environ.get("COREG_LEAD_BUYING_WARMUP_REQUESTS", "3"))
ATHENA_OUTPUT = os.environ.get("COREG_LEAD_BUYING_ATHENA_OUTPUT", "s3://mlbucket-sagemaker/athena-query-results/")


def _safe_pip_install(requirements: list[str]) -> None:
    try:
        subprocess.run([sys.executable, "-m", "pip", "install", *requirements, "--quiet"], check=False)
    except Exception:
        return


def _parse_s3_uri(uri: str) -> Tuple[str, str]:
    if not uri.startswith("s3://"):
        raise ValueError(f"Invalid s3 uri: {uri}")
    rest = uri[5:]
    bucket, _, key = rest.partition("/")
    if not bucket or not key:
        raise ValueError(f"Invalid s3 uri: {uri}")
    return bucket, key


def _download_if_missing(s3, *, s3_uri: str, local_path: Path) -> None:
    local_path.parent.mkdir(parents=True, exist_ok=True)
    if local_path.exists():
        return
    bucket, key = _parse_s3_uri(s3_uri)
    try:
        s3.download_file(bucket, key, str(local_path))
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code")
        if code in {"404", "NoSuchKey", "NotFound"}:
            prefix = "/".join(key.split("/")[:-1]) + "/"
            resp = s3.list_objects_v2(Bucket=bucket, Prefix=prefix, MaxKeys=50)
            keys = [obj["Key"] for obj in resp.get("Contents", [])]
            raise FileNotFoundError(
                f"Missing S3 object: {s3_uri}. Available keys under s3://{bucket}/{prefix} (first 50): {keys}"
            ) from e
        raise


def _normalize_zip_value(v: Any) -> str:
    if v is None:
        return "Unknown"
    s = str(v).strip()
    m = re.search(r"(\d+)", s)
    if not m:
        return "Unknown"
    return m.group(1).zfill(5)


def _bool_0_1_2_value(v: Any) -> int:
    if v is None:
        return 2
    if isinstance(v, bool):
        return 1 if v else 0
    s = str(v).strip()
    if s == "":
        return 2
    sl = s.lower()
    if sl in {"true", "t", "1", "yes", "y"}:
        return 1
    if sl in {"false", "f", "0", "no", "n"}:
        return 0
    if sl in {"unknown", "nan", "none", "null", "<na>"}:
        return 2
    try:
        num = float(sl)
        if num == 0:
            return 0
        if num == 1:
            return 1
    except ValueError:
        pass
    return 2


def _athena_wait_and_fetch_all_rows(
    *,
    athena: Any,
    query: str,
    database: str,
    output_location: str,
    poll_seconds: float = 2.0,
    max_wait_seconds: float = 300.0,
) -> list[Dict[str, str]]:
    resp = athena.start_query_execution(
        QueryString=query,
        QueryExecutionContext={"Database": database},
        ResultConfiguration={"OutputLocation": output_location},
    )
    qid = resp["QueryExecutionId"]

    t0 = time.time()
    while True:
        st = athena.get_query_execution(QueryExecutionId=qid)
        state = st["QueryExecution"]["Status"]["State"]
        if state in {"SUCCEEDED", "FAILED", "CANCELLED"}:
            break
        if time.time() - t0 > max_wait_seconds:
            raise TimeoutError(f"Athena query timed out after {max_wait_seconds}s (qid={qid})")
        time.sleep(poll_seconds)

    if state != "SUCCEEDED":
        reason = st["QueryExecution"]["Status"].get("StateChangeReason", "")
        raise RuntimeError(f"Athena query {state}: {reason}")

    paginator = athena.get_paginator("get_query_results")
    rows: list[Dict[str, str]] = []
    header: list[str] = []
    first = True
    for page in paginator.paginate(QueryExecutionId=qid):
        for r in page["ResultSet"]["Rows"]:
            vals = [c.get("VarCharValue", "") for c in r.get("Data", [])]
            if first:
                header = vals
                first = False
                continue
            row = {header[i]: (vals[i] if i < len(vals) else "") for i in range(len(header))}
            rows.append(row)
    return rows


def _load_ip2_for_ips_from_athena(
    *,
    region: str,
    ips: set[str],
    table: str = "raw.ip2locations_data",
    database: str = "raw",
    output_location: str,
    chunk_size: int = 200,
) -> Dict[str, Dict[str, str]]:
    athena = boto3.client("athena", region_name=region)
    out: Dict[str, Dict[str, str]] = {}
    ip_list = sorted({ip.strip() for ip in ips if isinstance(ip, str) and ip.strip()})
    if not ip_list:
        return out
    for i in range(0, len(ip_list), chunk_size):
        chunk = ip_list[i : i + chunk_size]
        in_list = ", ".join("'" + ip.replace("'", "''") + "'" for ip in chunk)
        q = f"SELECT * FROM {table} WHERE ip IN ({in_list})"
        rows = _athena_wait_and_fetch_all_rows(
            athena=athena,
            query=q,
            database=database,
            output_location=output_location,
        )
        for r in rows:
            ip = (r.get("ip") or "").strip()
            if not ip or ip in out:
                continue
            out[ip] = {k: (v if v is not None else "") for k, v in r.items()}
    return out


def _load_phone_metadata_for_numbers_from_athena(
    *,
    region: str,
    phone_numbers: set[str],
    output_location: str,
    database: str = "unified",
    table: str = "unified.phone_metadata",
    chunk_size: int = 500,
) -> Dict[str, Dict[str, str]]:
    athena = boto3.client("athena", region_name=region)
    out: Dict[str, Dict[str, str]] = {}
    nums = sorted({n.strip() for n in phone_numbers if isinstance(n, str) and n.strip()})
    if not nums:
        return out
    for i in range(0, len(nums), chunk_size):
        chunk = nums[i : i + chunk_size]
        in_list = ", ".join("'" + n.replace("'", "''") + "'" for n in chunk)
        q = f"SELECT number, valid_or_invalid, phone_vs_landline FROM {table} WHERE number IN ({in_list})"
        rows = _athena_wait_and_fetch_all_rows(
            athena=athena,
            query=q,
            database=database,
            output_location=output_location,
        )
        for r in rows:
            num = (r.get("number") or "").strip()
            if not num or num in out:
                continue
            out[num] = {
                "valid_or_invalid": (r.get("valid_or_invalid") or "") if r.get("valid_or_invalid") is not None else "",
                "phone_vs_landline": (r.get("phone_vs_landline") or "") if r.get("phone_vs_landline") is not None else "",
            }
    return out


def _parse_user_agent(ua: str) -> Tuple[str, str, str]:
    ua = ua or ""
    try:
        from user_agents import parse as ua_parse  # type: ignore

        p = ua_parse(ua)
        if p.is_mobile:
            device_type = "Mobile Phone"
        elif p.is_tablet:
            device_type = "Tablet"
        elif p.is_pc:
            device_type = "Desktop"
        else:
            device_type = "Unknown"

        device_os = p.os.family or "Unknown"
        browser = p.browser.family or "Unknown"
        return device_os, browser, device_type
    except Exception:
        pass

    u = ua.lower()
    if "iphone" in u or "ipad" in u or "ios" in u:
        device_os = "iOS"
    elif "android" in u:
        device_os = "Android"
    elif "windows" in u:
        device_os = "Windows"
    elif "mac os x" in u or "macintosh" in u:
        device_os = "macOS"
    else:
        device_os = "Unknown"

    if "chrome/" in u or "crios/" in u:
        browser = "Chrome"
    elif "safari" in u and "chrome" not in u and "crios" not in u:
        browser = "Safari"
    elif "firefox" in u:
        browser = "Firefox"
    elif "edg/" in u:
        browser = "Edge"
    else:
        browser = "Unknown"

    if "mobile" in u or "iphone" in u or "android" in u:
        device_type = "Mobile Phone"
    elif "ipad" in u or "tablet" in u:
        device_type = "Tablet"
    elif "windows" in u or "macintosh" in u or "x11" in u:
        device_type = "Desktop"
    else:
        device_type = "Unknown"
    return device_os, browser, device_type


def _install_and_import_demographics_deps() -> tuple[Any, Any, Any]:
    try:
        import gender_guesser.detector as gender_detector  # type: ignore
    except Exception:
        _safe_pip_install(["gender-guesser==0.4.0"])
        import gender_guesser.detector as gender_detector  # type: ignore

    try:
        from agefromname import GenerationFromName  # type: ignore
    except Exception:
        _safe_pip_install(["agefromname==0.5.2"])
        from agefromname import GenerationFromName  # type: ignore

    try:
        from langdetect import LangDetectException, detect  # type: ignore
    except Exception:
        _safe_pip_install(["langdetect==1.0.9"])
        from langdetect import LangDetectException, detect  # type: ignore

    return gender_detector, GenerationFromName, (LangDetectException, detect)


def _gender_label_to_code(gender_label: str) -> Optional[str]:
    label = str(gender_label).strip().lower()
    if label == "male":
        return "m"
    if label == "female":
        return "f"
    return None


def _guess_gender(first_name: str, detector: Any) -> Optional[str]:
    if not isinstance(first_name, str) or not first_name.strip():
        return None
    raw = detector.get_gender(first_name.strip())
    mapping = {
        "male": "Male",
        "mostly_male": "Male",
        "female": "Female",
        "mostly_female": "Female",
        "andy": "Androgynous",
        "unknown": None,
    }
    return mapping.get(raw, None)


def _guess_generation(first_name: str, gender_label: Optional[str], gen_model: Any) -> Optional[str]:
    if not isinstance(first_name, str) or not first_name.strip():
        return None
    if not gender_label:
        return None
    gender_code = _gender_label_to_code(gender_label)
    if gender_code is None:
        return None
    try:
        return gen_model.argmax(first_name.strip(), gender_code)
    except Exception:
        return None


def _guess_language(full_name: str, langdetect_exc: Any, detect_func: Any) -> Optional[str]:
    if not isinstance(full_name, str) or not full_name.strip():
        return None
    try:
        code = detect_func(full_name)
    except langdetect_exc:
        return None
    code_to_label = {
        "en": "English",
        "es": "Spanish",
        "fr": "French",
        "de": "German",
        "pt": "Portuguese",
        "it": "Italian",
    }
    return code_to_label.get(code, code)


def _load_census_surname_table_local(path: Path) -> Optional[pd.DataFrame]:
    if not path or not str(path) or not path.exists():
        return None
    df = pd.read_csv(path, low_memory=False)
    df.columns = [str(c).strip().upper() for c in df.columns]
    if "NAME" not in df.columns:
        return None
    rename_map = {
        "NAME": "surname",
        "PCTWHITE": "pctwhite",
        "PCTBLACK": "pctblack",
        "PCTAPI": "pctapi",
        "PCTHISPANIC": "pcthispanic",
        "PCTAIAN": "pctaian",
        "PCT2PRACE": "pct2prace",
    }
    df = df.rename(columns=rename_map)
    keep_cols = ["surname", "pctwhite", "pctblack", "pctapi", "pcthispanic", "pctaian", "pct2prace"]
    df = df[[c for c in keep_cols if c in df.columns]].copy()
    df["surname_upper"] = df["surname"].astype(str).str.strip().str.upper()
    for pct_col in ("pctwhite", "pctblack", "pctapi", "pcthispanic", "pctaian", "pct2prace"):
        if pct_col in df.columns:
            df[pct_col] = pd.to_numeric(df[pct_col], errors="coerce")
    pct_cols = [c for c in ("pctwhite", "pctblack", "pctapi", "pcthispanic", "pctaian", "pct2prace") if c in df.columns]
    return df[["surname_upper", *pct_cols]].drop_duplicates(subset=["surname_upper"]).set_index("surname_upper")


def _infer_ethnicity_from_census(df: pd.DataFrame, census_table: Optional[pd.DataFrame]) -> pd.Series:
    if census_table is None:
        return pd.Series(pd.NA, index=df.index)
    last_upper = df["last_name"].fillna("").astype(str).str.strip().str.upper()
    tmp = pd.DataFrame({"last_name_upper": last_upper})
    tmp = tmp.join(census_table, on="last_name_upper")
    pct_cols = [c for c in ("pctwhite", "pctblack", "pctapi", "pcthispanic", "pctaian", "pct2prace") if c in tmp.columns]
    if pct_cols:
        pct = tmp[pct_cols]
        all_na = pct.isna().all(axis=1)
        tmp["race"] = pd.NA
        if (~all_na).any():
            tmp.loc[~all_na, "race"] = pct.loc[~all_na].idxmax(axis=1)
    else:
        tmp["race"] = pd.NA
    mapping = {
        "pctwhite": "White / Caucasian",
        "pctblack": "Black / African American",
        "pctapi": "Asian / Pacific Islander",
        "pcthispanic": "Hispanic / Latino",
        "pctaian": "American Indian / Alaska Native",
        "pct2prace": "Two or More Races",
    }
    return tmp["race"].astype(str).str.lower().map(mapping)


def _add_email_features(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    if "email" not in df.columns:
        df["email_domain"] = "Unknown"
        df["name_email_match_score"] = np.nan
        return df

    try:
        from thefuzz import fuzz  # type: ignore
    except Exception:
        _safe_pip_install(["thefuzz[speedup]==0.22.1"])
        from thefuzz import fuzz  # type: ignore

    try:
        from disposable_email_domains import blocklist  # type: ignore
    except Exception:
        _safe_pip_install(["disposable-email-domains==0.0.99"])
        from disposable_email_domains import blocklist  # type: ignore

    blocklist_set = set(blocklist)
    email = df["email"].astype("string").fillna("").str.strip().str.lower()
    df["email_domain"] = email.str.split("@").str[1].fillna("").str.strip()
    df.loc[df["email_domain"] == "", "email_domain"] = "Unknown"

    email_username = email.str.split("@").str[0].fillna("").str.strip()
    name_clean = (
        (df.get("first_name", "").astype("string").fillna("").str.strip() + " " + df.get("last_name", "").astype("string").fillna("").str.strip())
        .str.strip()
        .str.lower()
    )
    df["is_disposable"] = df["email_domain"].isin(blocklist_set)
    df["name_email_match_score"] = [
        fuzz.token_sort_ratio(u, n) if (u and n) else 0 for u, n in zip(email_username.tolist(), name_clean.tolist())
    ]
    df["name_email_match_score"] = pd.to_numeric(df["name_email_match_score"], errors="coerce")
    return df


def derive_demographics_from_name(df: pd.DataFrame, *, census_surname_csv: Path | None = None) -> pd.DataFrame:
    gender_detector, GenerationFromName, (LangDetectException, detect) = _install_and_import_demographics_deps()
    det = gender_detector.Detector(case_sensitive=False)
    gen_model = GenerationFromName()

    out = df.copy()
    out["first_name"] = out.get("first_name", pd.Series(index=out.index, dtype="string")).fillna("").astype(str)
    out["last_name"] = out.get("last_name", pd.Series(index=out.index, dtype="string")).fillna("").astype(str)
    full_name = (out["first_name"].str.strip() + " " + out["last_name"].str.strip()).str.strip()

    genders: list[Optional[str]] = []
    generations: list[Optional[str]] = []
    languages: list[Optional[str]] = []
    for fn, nm in zip(out["first_name"].tolist(), full_name.tolist()):
        g = _guess_gender(fn, det)
        genders.append(g)
        generations.append(_guess_generation(fn, g, gen_model))
        languages.append(_guess_language(nm, LangDetectException, detect))

    out["gender"] = pd.Series(genders, index=out.index, dtype="string")
    out["generation"] = pd.Series(generations, index=out.index, dtype="string")
    out["language_preference"] = pd.Series(languages, index=out.index, dtype="string")

    census = _load_census_surname_table_local(census_surname_csv) if census_surname_csv and census_surname_csv.exists() else None
    out["ethnicity"] = _infer_ethnicity_from_census(out, census)
    return out


def _load_zip_county_tier_json(path: Path) -> Dict[str, Dict[str, Any]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise SystemExit(f"{path}: expected a JSON object at top-level")
    return data


def prepare_coreg_features(
    df: pd.DataFrame,
    *,
    ip2_lookup: Dict[str, Dict[str, str]],
    phone_lookup: Dict[str, Dict[str, str]],
    zip_map: Dict[str, Dict[str, Any]],
    census_surname_csv: Optional[Path],
) -> pd.DataFrame:
    df = df.copy()
    df["zip_code"] = df.get("zip_code", pd.Series(index=df.index)).apply(_normalize_zip_value)
    df["state_code"] = df.get("state", "Unknown")
    df["city_name"] = df.get("city", "Unknown")

    if "user_agent" in df.columns:
        parsed = df["user_agent"].astype(str).apply(_parse_user_agent)
        df["device_os"] = parsed.apply(lambda t: t[0])
        df["device_browser"] = parsed.apply(lambda t: t[1])
        df["device_type"] = parsed.apply(lambda t: t[2])
    else:
        df["device_os"] = df.get("device_os", "Unknown")
        df["device_browser"] = "Unknown"
        df["device_type"] = df.get("device_type", "Unknown")

    df = derive_demographics_from_name(df, census_surname_csv=census_surname_csv)
    df = _add_email_features(df)

    df["county"] = df["zip_code"].map(lambda z: (zip_map.get(z) or {}).get("county")).fillna("Unknown")
    df["tier"] = df["zip_code"].map(lambda z: (zip_map.get(z) or {}).get("tier")).fillna("Unknown")
    df["avg_zip_home_price"] = df["zip_code"].map(
        lambda z: (zip_map.get(z) or {}).get("avg_zip_home_price", (zip_map.get(z) or {}).get("avg_home_price"))
    )
    df["avg_zip_home_price"] = pd.to_numeric(df["avg_zip_home_price"], errors="coerce")

    def ip_get(col: str, default: Any = "Unknown") -> List[Any]:
        vals: List[Any] = []
        for ip in df.get("user_ip", "Unknown").astype(str).str.strip():
            row: Dict[str, str] | None = ip2_lookup.get(ip)
            vals.append(row.get(col, default) if row else default)
        return vals

    df["is_proxy"] = ip_get("is_proxy", "Unknown")
    df["proxy.is_vpn"] = ip_get("proxy.is_vpn", "Unknown")
    df["proxy.is_residential_proxy"] = ip_get("proxy.is_residential_proxy", "Unknown")
    df["proxy.is_data_center"] = ip_get("proxy.is_data_center", "Unknown")
    df["net_speed"] = ip_get("net_speed", "Unknown")
    df["domain"] = ip_get("domain", "Unknown")
    df["isp"] = ip_get("isp", "Unknown")

    df["is_vpn"] = df.get("proxy.is_vpn", pd.Series(index=df.index)).map(_bool_0_1_2_value).astype("Int64")
    df["is_residential_proxy"] = df.get("proxy.is_residential_proxy", pd.Series(index=df.index)).map(_bool_0_1_2_value).astype("Int64")
    df["is_data_center"] = df.get("proxy.is_data_center", pd.Series(index=df.index)).map(_bool_0_1_2_value).astype("Int64")
    df["is_proxy"] = df.get("is_proxy", pd.Series(index=df.index)).map(_bool_0_1_2_value).astype("Int64")

    def phone_get(col: str, default: Any = "Unknown") -> List[Any]:
        vals: List[Any] = []
        for n in df.get("phone_number", "Unknown").astype(str).str.strip():
            row = phone_lookup.get(n)
            vals.append(row.get(col, default) if row else default)
        return vals

    df["valid_or_invalid"] = phone_get("valid_or_invalid", "Unknown")
    df["phone_vs_landline"] = phone_get("phone_vs_landline", "Unknown")

    # Normalize key categorical columns
    cat_cols = [
        "zip_code",
        "state_code",
        "city_name",
        "county",
        "tier",
        "net_speed",
        "domain",
        "isp",
        "device_type",
        "device_browser",
        "device_os",
        "generation",
        "ethnicity",
        "gender",
        "language_preference",
        "email_domain",
        "phone_vs_landline",
        "valid_or_invalid",
    ]
    for c in cat_cols:
        if c not in df.columns:
            df[c] = "Unknown"
        df[c] = df[c].astype("string").fillna("Unknown").str.strip()
        df.loc[df[c] == "", c] = "Unknown"

    return df


def _invoke(runtime, *, endpoint_name: str, payload: Dict[str, Any]) -> Tuple[Dict[str, Any], float]:
    body = json.dumps(payload).encode("utf-8")
    t0 = time.perf_counter()
    resp = runtime.invoke_endpoint(
        EndpointName=endpoint_name,
        ContentType="application/json",
        Accept="application/json",
        Body=body,
    )
    latency_ms = (time.perf_counter() - t0) * 1000.0
    raw = resp["Body"].read()
    out = json.loads(raw.decode("utf-8"))
    return out, latency_ms


def main() -> int:
    s3 = boto3.client("s3", region_name=REGION)
    runtime = boto3.client("sagemaker-runtime", region_name=REGION)

    # Load input from CSV or JSON (prefer local)
    in_path = Path(LOCAL_JSON)
    if not in_path.exists():
        s3_uri = DATASET_S3_PREFIX.rstrip("/") + "/coreg_lead_buying_sample_data.json"
        print(f"Local input missing. Downloading from {s3_uri} -> {in_path}")
        _download_if_missing(s3, s3_uri=s3_uri, local_path=in_path)

    print(f"Loading input rows from {in_path} ...")
    raw_text = in_path.read_text(encoding="utf-8", errors="ignore").lstrip()
    if not (raw_text.startswith("[") or raw_text.startswith("{")):
        raise SystemExit(f"{in_path}: expected JSON (file must start with '[' or '{{').")
    obj = json.loads(raw_text)
    if isinstance(obj, dict) and "instances" in obj:
        obj = obj["instances"]
    if not isinstance(obj, list):
        raise SystemExit(f"{in_path}: expected a JSON list of objects (or {{'instances':[... ]}})")
    df = pd.DataFrame(obj)
    if len(df) == 0:
        raise SystemExit(f"Empty input: {in_path}")
    if MAX_ROWS and len(df) > MAX_ROWS:
        df = df.head(MAX_ROWS).copy()

    # Download support assets
    zip_json_path = DATASET_DIR / "zip_county_tier_map.json"
    census_path = DATASET_DIR / "census_surnames_2010.csv"
    _download_if_missing(s3, s3_uri=DATASET_S3_PREFIX.rstrip("/") + "/zip_county_tier_map.json", local_path=zip_json_path)
    _download_if_missing(s3, s3_uri=DATASET_S3_PREFIX.rstrip("/") + "/census_surnames_2010.csv", local_path=census_path)

    zip_map = _load_zip_county_tier_json(zip_json_path)

    # IP2 via Athena (only for valid-looking IPs)
    raw_ips = df.get("user_ip", pd.Series([], dtype=str)).astype(str).str.strip()
    bad_ip = {"", "nan", "none", "null", "unknown", "<na>"}
    ip_re = re.compile(r"^(?:\d{1,3}\.){3}\d{1,3}$")
    ips = {ip for ip in raw_ips.tolist() if ip and ip.lower() not in bad_ip and ip_re.match(ip)}
    if ips:
        print(f"Loading IP2 rows from Athena for {len(ips):,} IPs ...")
        ip2_lookup = _load_ip2_for_ips_from_athena(region=REGION, ips=ips, output_location=ATHENA_OUTPUT)
    else:
        ip2_lookup = {}

    # Phone metadata via Athena (only for non-empty numbers)
    raw_phones = df.get("phone_number", pd.Series([], dtype=str)).astype(str).str.strip()
    bad_phone = {"", "nan", "none", "null", "unknown", "<na>"}
    phone_numbers = {p for p in raw_phones.tolist() if p and p.lower() not in bad_phone}
    if phone_numbers:
        print(f"Loading phone metadata from Athena for {len(phone_numbers):,} numbers ...")
        phone_lookup = _load_phone_metadata_for_numbers_from_athena(
            region=REGION, phone_numbers=phone_numbers, output_location=ATHENA_OUTPUT
        )
    else:
        phone_lookup = {}

    print("Preparing rows for coreg endpoint (aligned to coreg inference.py expectations)...")
    prepared = prepare_coreg_features(
        df,
        ip2_lookup=ip2_lookup,
        phone_lookup=phone_lookup,
        zip_map=zip_map,
        census_surname_csv=census_path if census_path.exists() else None,
    )

    # Canonical coreg model features
    prepared_cols = [
        "zip_code",
        "state_code",
        "city_name",
        "county",
        "tier",
        "is_vpn",
        "is_proxy",
        "is_residential_proxy",
        "is_data_center",
        "net_speed",
        "domain",
        "isp",
        "device_type",
        "device_browser",
        "device_os",
        "generation",
        "ethnicity",
        "gender",
        "language_preference",
        "email_domain",
        "name_email_match_score",
        "avg_zip_home_price",
        "phone_vs_landline",
        "valid_or_invalid",
    ]

    instances = prepared.to_dict(orient="records")
    warm_instance = {k: instances[0].get(k, "") for k in prepared_cols} if instances else {}
    warm_payload = {"prepared": True, "instances": [warm_instance]} if warm_instance else {"prepared": True, "instances": []}

    print("Payload instance being sent to endpoint (warmup/single-row):")
    print(json.dumps(warm_instance, indent=2)[:4000])

    for i in range(max(WARMUP_REQUESTS, 0)):
        _, warm_ms = _invoke(runtime, endpoint_name=ENDPOINT_NAME, payload=warm_payload)
        print(f"[warmup {i+1}/{WARMUP_REQUESTS}] latency_ms={warm_ms:.2f}")

    # Single-row latency
    one = warm_instance
    out, latency_ms = _invoke(runtime, endpoint_name=ENDPOINT_NAME, payload={"prepared": True, "instances": [one]})
    print(f"[single-row] latency_ms={latency_ms:.2f}")
    print(json.dumps(out, indent=2)[:4000])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

