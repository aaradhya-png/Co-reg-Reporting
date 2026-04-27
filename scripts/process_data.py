"""
Co-Reg Dashboard Data Preprocessing Script

Reads raw CSV data, performs the ping_post_data ↔ revenue_leads_plus join,
and outputs aggregated JSON files for the React dashboard to consume.

Run from the all_context directory:
  python scripts/process_data.py

Outputs to coreg-dashboard/public/data/
"""

import csv
import json
import os
from datetime import datetime, timedelta
from collections import defaultdict

# ── Paths ──────────────────────────────────────────────────────────────────────
BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PING_CSV  = os.path.join(BASE, 'ping_post_data_only.csv')
LEADS_CSV = os.path.join(BASE, 'revenue_leads_plus.csv')
SOURCE_CSV = os.path.join(BASE, 'Co_reg_Source_ID_to_Metadata.csv')
ZIP_XLSX  = os.path.join(BASE, 'Nationwide Zipcode Tiers Ranking.xlsx')
OUT_DIR   = os.path.join(BASE, 'coreg-dashboard', 'public', 'data')

os.makedirs(OUT_DIR, exist_ok=True)

# ── Source metadata ─────────────────────────────────────────────────────────────
print('Loading source metadata...')
SOURCE_MAP = {}  # id (str) -> nickname
with open(SOURCE_CSV, newline='', encoding='utf-8') as f:
    reader = csv.DictReader(f)
    for row in reader:
        sid = row['Source ID'].strip()
        nick = row['Nickname'].strip()
        SOURCE_MAP[sid] = nick

# Apply corrections from spec §3.2
SOURCE_MAP['1029'] = 'Flex Marketing Co_Reg'
SOURCE_MAP['1032'] = 'Revenue Click Media Co_Reg'
SOURCE_MAP.pop('1033', None)   # canonical is 1032; remove duplicate
SOURCE_MAP.pop('1039', None)   # deprecated
SOURCE_MAP.pop('2', None)      # test traffic — always exclude

# Only keep co-reg sources (nickname contains "Co_Reg")
CO_REG_SOURCES = {
    sid: nick for sid, nick in SOURCE_MAP.items()
    if 'Co_Reg' in nick
}
print(f'  Co-reg sources: {len(CO_REG_SOURCES)}, IDs: {sorted(CO_REG_SOURCES.keys())}')

# ── Zip tier lookup ─────────────────────────────────────────────────────────────
print('Loading zip tier data...')
ZIP_TIER = {}  # zip (str) -> tier int
try:
    import openpyxl
    wb = openpyxl.load_workbook(ZIP_XLSX, read_only=True, data_only=True)
    ws = wb.active
    headers = [str(c.value).strip() if c.value else '' for c in next(ws.iter_rows(min_row=1, max_row=1))]
    zip_col = next((i for i, h in enumerate(headers) if 'zip' in h.lower()), None)
    tier_col = next((i for i, h in enumerate(headers) if 'tier' in h.lower()), None)
    if zip_col is not None and tier_col is not None:
        for row in ws.iter_rows(min_row=2, values_only=True):
            zc = str(row[zip_col]).zfill(5) if row[zip_col] else None
            t = row[tier_col]
            if zc and t:
                try:
                    ZIP_TIER[zc] = int(t)
                except (ValueError, TypeError):
                    pass
    wb.close()
    print(f'  Loaded {len(ZIP_TIER):,} zip tier mappings')
except Exception as e:
    print(f'  Warning: could not load zip tiers ({e}), using Unknown for all')

def get_zip_tier(zip_code: str) -> str:
    if not zip_code:
        return 'Unknown'
    zc = str(zip_code).zfill(5)[:5]
    t = ZIP_TIER.get(zc)
    if t in (1, 2, 3):
        return str(t)
    return 'Unknown'

# ── Funnel stage mapping ────────────────────────────────────────────────────────
QUALIFIED_STAGES = {
    'introduced', 'agent_left_vm', 'connected', 'meeting_scheduled',
    'met_in_person', 'coming_soon', 'listing', 'in_escrow',
    'closed', 'closed_booked', 'closed_paid',
}
MEETING_STAGES = {
    'meeting_scheduled', 'met_in_person', 'coming_soon', 'listing',
    'in_escrow', 'closed', 'closed_booked', 'closed_paid',
}
LISTING_STAGES = {'listing', 'in_escrow', 'closed', 'closed_booked', 'closed_paid'}
CLOSE_STAGES   = {'closed', 'closed_booked', 'closed_paid'}
BAD_STAGES     = {'bad_number', 'fake', 'spam', 'not_interested'}
DUPLICATE_STAGES = {'duplicate'}

def classify_stage(fs: str):
    fs = (fs or '').strip().lower()
    return {
        'is_lead':      bool(fs),
        'is_qualified': fs in QUALIFIED_STAGES,
        'is_meeting':   fs in MEETING_STAGES,
        'is_listing':   fs in LISTING_STAGES,
        'is_close':     fs in CLOSE_STAGES,
        'is_bad':       fs in BAD_STAGES,
        'is_duplicate': fs in DUPLICATE_STAGES,
    }

# ── Pass 1: index all co-reg ping rows ─────────────────────────────────────────
print('Pass 1: Reading ping_post_data...')
# token -> ping row (for join with revenue_leads)
token_to_ping = {}
# daily ping aggregates: key=(date_str, source_id, publisher_id) -> dict of counters
ping_agg = defaultdict(lambda: {
    'pings': 0, 'pings_accepted': 0,
    'posts': 0, 'posts_accepted': 0,
    'ping_reasons': defaultdict(int),
    'post_reasons': defaultdict(int),
    # ping-level data (for unjoined spend tracking)
    'accepted_spend': 0.0,
    'trusted_form_missing': 0,
    'tcpa_missing': 0,
})

total_pings = 0
total_ping_rows = 0
with open(PING_CSV, newline='', encoding='utf-8') as f:
    reader = csv.DictReader(f)
    for row in reader:
        src = row.get('source_id', '').strip()
        if src not in CO_REG_SOURCES:
            continue
        total_ping_rows += 1

        ts = row.get('ping_timestamp', '').strip()
        date_str = ts[:10] if ts else ''
        if not date_str:
            continue

        pub = row.get('publisher_id', '').strip()
        key = (date_str, src, pub)
        ag = ping_agg[key]

        ping_accepted = row.get('ping_accepted', '').strip().lower() == 'true'
        post_accepted = row.get('post_accepted', '').strip().lower() == 'true'
        stage = row.get('journey_stage', '').strip()

        ag['pings'] += 1
        if ping_accepted:
            ag['pings_accepted'] += 1
            price = row.get('ping_price', '').strip()
            ag['accepted_spend'] += float(price) if price else 0.0
            # Compliance
            if not row.get('trusted_form_url', '').strip():
                ag['trusted_form_missing'] += 1
            if not row.get('tcpa_text', '').strip():
                ag['tcpa_missing'] += 1

        # Post metrics: FULL_CYCLE or POST_ONLY stage
        if stage in ('FULL_CYCLE', 'POST_ONLY'):
            ag['posts'] += 1
            if post_accepted:
                ag['posts_accepted'] += 1

        # Rejection reasons
        if not ping_accepted:
            reason = row.get('ping_reason', '').strip()
            if reason:
                ag['ping_reasons'][reason] += 1
        if stage in ('FULL_CYCLE', 'POST_ONLY') and not post_accepted:
            reason = row.get('post_reason', '').strip()
            if reason:
                ag['post_reasons'][reason] += 1

        # Build promise_token index (for join)
        token = row.get('promise_token', '').strip()
        if token and ping_accepted:
            token_to_ping[token] = {
                'date': date_str,
                'source_id': src,
                'publisher_id': pub,
                'campaign_id': row.get('campaign_id', '').strip(),
                'zip_code': row.get('zip_code', '').strip(),
                'state': row.get('state', '').strip().upper(),
                'device': row.get('device_type', '').strip(),
                'user_type': row.get('user_type', '').strip().lower(),
                'ping_price': float(row.get('ping_price', '0') or '0'),
                'trusted_form_url': row.get('trusted_form_url', '').strip(),
                'tcpa_text': row.get('tcpa_text', '').strip(),
            }

print(f'  Total co-reg ping rows: {total_ping_rows:,}')
print(f'  Indexed promise tokens: {len(token_to_ping):,}')
print(f'  Ping aggregation keys: {len(ping_agg):,}')

# ── Pass 2: join revenue_leads_plus ────────────────────────────────────────────
print('Pass 2: Reading revenue_leads_plus and joining...')
# lead aggregates: key=(date_str, source_id, publisher_id) -> dict
lead_agg = defaultdict(lambda: {
    'leads': 0,
    'spend': 0.0,
    'client_revenue': 0.0,
    'qualified': 0,
    'meetings': 0,
    'one_day_meetings': 0,
    'listings': 0,
    'closes': 0,
    'bad_leads': 0,
    'duplicates': 0,
    'trusted_form_missing': 0,
    'tcpa_missing': 0,
    'campaign_ids': defaultdict(int),
    'zip_tiers': defaultdict(int),
    'states': defaultdict(int),
    'devices': defaultdict(int),
    'user_types': defaultdict(int),
})

# Compliance exceptions list
compliance_exceptions = []

total_leads = 0
matched_leads = 0
unmatched_tokens = []

with open(LEADS_CSV, newline='', encoding='utf-8') as f:
    reader = csv.DictReader(f)
    for row in reader:
        total_leads += 1
        utm = row.get('utm_content', '').strip()

        if not utm or utm not in token_to_ping:
            if utm:
                unmatched_tokens.append(utm)
            continue

        matched_leads += 1
        ping = token_to_ping[utm]
        key = (ping['date'], ping['source_id'], ping['publisher_id'])
        ag = lead_agg[key]

        # Financial
        rev_str = row.get('expected_revenue', '').strip()
        rev = float(rev_str) if rev_str else 0.0
        ag['leads'] += 1
        ag['spend'] += ping['ping_price']
        ag['client_revenue'] += rev

        # Funnel
        fs = row.get('furthest_stage', '').strip()
        cl = classify_stage(fs)
        if cl['is_qualified']:  ag['qualified'] += 1
        if cl['is_bad']:        ag['bad_leads'] += 1
        if cl['is_duplicate']:  ag['duplicates'] += 1

        if cl['is_meeting']:
            ag['meetings'] += 1
            # 1D meeting rate
            created_str = row.get('created_at', '').strip()
            if created_str:
                try:
                    # Remove fractional seconds for parsing
                    created_str_clean = created_str.split('.')[0]
                    created_dt = datetime.strptime(created_str_clean, '%Y-%m-%d %H:%M:%S')
                    ping_dt = datetime.strptime(ping['date'], '%Y-%m-%d')
                    # Use ping date as proxy for lead creation if meeting within 24h of date
                    if (created_dt - ping_dt).total_seconds() <= 86400:
                        ag['one_day_meetings'] += 1
                except Exception:
                    pass

        if cl['is_listing']: ag['listings'] += 1
        if cl['is_close']:   ag['closes'] += 1

        # Compliance
        has_tf = bool(ping.get('trusted_form_url'))
        has_tcpa = bool(ping.get('tcpa_text'))
        if not has_tf:
            ag['trusted_form_missing'] += 1
            compliance_exceptions.append({
                'lead_id': row.get('id', ''),
                'utm_content': utm,
                'date': ping['date'],
                'source_id': ping['source_id'],
                'source_name': CO_REG_SOURCES.get(ping['source_id'], ping['source_id']),
                'publisher_id': ping['publisher_id'],
                'issue': 'missing_trusted_form',
                'furthest_stage': fs,
            })
        if not has_tcpa:
            ag['tcpa_missing'] += 1
            compliance_exceptions.append({
                'lead_id': row.get('id', ''),
                'utm_content': utm,
                'date': ping['date'],
                'source_id': ping['source_id'],
                'source_name': CO_REG_SOURCES.get(ping['source_id'], ping['source_id']),
                'publisher_id': ping['publisher_id'],
                'issue': 'missing_tcpa_text',
                'furthest_stage': fs,
            })

        # Dimension breakdowns (for enriching aggregated rows)
        cid = ping.get('campaign_id', '') or 'Unknown'
        ag['campaign_ids'][cid] += 1
        zt = get_zip_tier(ping.get('zip_code', ''))
        ag['zip_tiers'][zt] += 1
        st = ping.get('state', '') or 'Unknown'
        ag['states'][st] += 1
        dev = ping.get('device', '') or 'Unknown'
        ag['devices'][dev] += 1
        ut = ping.get('user_type', '') or 'unknown'
        ag['user_types'][ut] += 1

total_posts_accepted = sum(ag.get('posts_accepted', 0) for ag in ping_agg.values())
print(f'  Total revenue_leads rows: {total_leads:,}')
print(f'  Total post-accepted pings: {total_posts_accepted:,}')
print(f'  Matched (joined) leads: {matched_leads:,}')
print(f'  Join match rate (vs total RL): {matched_leads/max(total_leads,1):.1%}')
print(f'  Join match rate (vs post-accepted): {matched_leads/max(total_posts_accepted,1):.1%}')
print(f'  Compliance exceptions: {len(compliance_exceptions):,}')

# ── Merge ping + lead aggregates into output rows ─────────────────────────────
print('Merging and writing output...')

# Collect all keys
all_keys = set(ping_agg.keys()) | set(lead_agg.keys())

rollup_rows = []
for key in sorted(all_keys):
    date_str, src, pub = key
    pa = ping_agg.get(key, {})
    la = lead_agg.get(key, {})

    # Dominant campaign/zip/state/device for this row (most common value)
    def top_key(d):
        if not d:
            return 'Unknown'
        return max(d.items(), key=lambda x: x[1])[0]

    row_out = {
        'date': date_str,
        'sourceId': int(src) if src.isdigit() else 0,
        'sourceName': CO_REG_SOURCES.get(src, src),
        'publisherId': pub,
        # Volume (all pings)
        'pings': pa.get('pings', 0),
        'pingsAccepted': pa.get('pings_accepted', 0),
        'posts': pa.get('posts', 0),
        'postsAccepted': pa.get('posts_accepted', 0),
        # Lead metrics (joined leads only)
        'leads': la.get('leads', 0),
        'spend': round(la.get('spend', 0.0), 2),
        'clientRevenue': round(la.get('client_revenue', 0.0), 2),
        'qualified': la.get('qualified', 0),
        'meetings': la.get('meetings', 0),
        'oneDayMeetings': la.get('one_day_meetings', 0),
        'listings': la.get('listings', 0),
        'closes': la.get('closes', 0),
        'badLeads': la.get('bad_leads', 0),
        'duplicates': la.get('duplicates', 0),
        'trustedFormMissing': la.get('trusted_form_missing', 0),
        'tcpaMissing': la.get('tcpa_missing', 0),
        # Most-common dimension values for this row (for filtering)
        'campaignId': top_key(la.get('campaign_ids', {})),
        'zipTier': top_key(la.get('zip_tiers', {})),
        'state': top_key(la.get('states', {})),
        'device': top_key(la.get('devices', {})),
        'userType': top_key(la.get('user_types', {})),
    }
    rollup_rows.append(row_out)

print(f'  Total rollup rows: {len(rollup_rows):,}')

# ── Join diagnostic ──────────────────────────────────────────────────────────
# Build daily join rate
daily_join = defaultdict(lambda: {'matched': 0, 'total_revenue_leads': 0})

# Re-count by date
with open(LEADS_CSV, newline='', encoding='utf-8') as f:
    reader = csv.DictReader(f)
    for row in reader:
        d = row.get('created_at', '')[:10]
        if not d:
            continue
        daily_join[d]['total_revenue_leads'] += 1
        utm = row.get('utm_content', '').strip()
        if utm and utm in token_to_ping:
            daily_join[d]['matched'] += 1

join_diagnostic = {
    'overall': {
        'total_revenue_leads': total_leads,
        'total_posts_accepted': total_posts_accepted,
        'matched': matched_leads,
        # Primary metric: joined leads vs post-accepted pings (operational join health)
        'match_rate': round(matched_leads / max(total_posts_accepted, 1), 4),
        # Secondary: % of all revenue_leads that are co-reg (context only)
        'pct_of_all_revenue_leads': round(matched_leads / max(total_leads, 1), 4),
    },
    'daily': [
        {
            'date': d,
            'matched': v['matched'],
            'total': v['total_revenue_leads'],
            'rate': round(v['matched'] / max(v['total_revenue_leads'], 1), 4),
        }
        for d, v in sorted(daily_join.items())
    ],
    'unmatched_sample': unmatched_tokens[:20],
}

# ── Rejection reasons ────────────────────────────────────────────────────────
# Aggregate all ping/post reasons across all keys
all_ping_reasons = defaultdict(int)
all_post_reasons = defaultdict(int)
for ag in ping_agg.values():
    for r, c in ag['ping_reasons'].items():
        all_ping_reasons[r] += c
    for r, c in ag['post_reasons'].items():
        all_post_reasons[r] += c

rejection_reasons = {
    'ping_reasons': sorted(
        [{'reason': r, 'count': c} for r, c in all_ping_reasons.items()],
        key=lambda x: -x['count']
    )[:20],
    'post_reasons': sorted(
        [{'reason': r, 'count': c} for r, c in all_post_reasons.items()],
        key=lambda x: -x['count']
    )[:20],
}

# ── Write outputs ────────────────────────────────────────────────────────────
def write_json(name, data):
    path = os.path.join(OUT_DIR, name)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(data, f, separators=(',', ':'))
    size_kb = os.path.getsize(path) / 1024
    print(f'  Wrote {name} ({len(data) if isinstance(data, list) else "dict"}, {size_kb:.0f} KB)')

write_json('rollup.json', rollup_rows)
write_json('join_diagnostic.json', join_diagnostic)
write_json('compliance_exceptions.json', compliance_exceptions)
write_json('rejection_reasons.json', rejection_reasons)

print('\nDone! Run `npm run dev` in coreg-dashboard to see results.')
