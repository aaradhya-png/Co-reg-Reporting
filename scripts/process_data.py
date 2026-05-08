"""
Co-Reg Dashboard Data Preprocessing Script

Run from the all_context directory:
  python scripts/process_data.py

Outputs to coreg-dashboard/public/data/
"""

import csv
import json
import os
import re
from datetime import datetime
from collections import defaultdict

# ── Paths ──────────────────────────────────────────────────────────────────────
BASE      = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PING_CSV  = os.path.join(BASE, 'ping_post_data_only.csv')
LEADS_CSV = os.path.join(BASE, 'revenue_leads_plus.csv')
SOURCE_CSV = os.path.join(BASE, 'Co_reg_Source_ID_to_Metadata.csv')
ZIP_XLSX  = os.path.join(BASE, 'Nationwide Zipcode Tiers Ranking.xlsx')
OUT_DIR   = os.path.join(BASE, 'coreg-dashboard', 'public', 'data')

os.makedirs(OUT_DIR, exist_ok=True)

# ── Source metadata ─────────────────────────────────────────────────────────────
print('Loading source metadata...')
SOURCE_MAP = {}
with open(SOURCE_CSV, newline='', encoding='utf-8') as f:
    for row in csv.DictReader(f):
        SOURCE_MAP[row['Source ID'].strip()] = row['Nickname'].strip()

SOURCE_MAP['1029'] = 'Flex Marketing Co_Reg'
SOURCE_MAP['1032'] = 'Revenue Click Media Co_Reg'
SOURCE_MAP.pop('1033', None)
SOURCE_MAP.pop('1039', None)
SOURCE_MAP.pop('2', None)

CO_REG_SOURCES = {sid: nick for sid, nick in SOURCE_MAP.items() if 'Co_Reg' in nick}
print(f'  Co-reg sources: {len(CO_REG_SOURCES)}')

# ── Zip tier lookup — 3 tiers, any unfound zip → Tier 3 ───────────────────────
print('Loading zip tier data...')
ZIP_TIER = {}
try:
    import openpyxl
    wb = openpyxl.load_workbook(ZIP_XLSX, data_only=True)
    for sheet_name in wb.sheetnames:
        tier_label = sheet_name.strip()           # 'Tier 1', 'Tier 2', 'Tier 3'
        ws = wb[sheet_name]
        for row in ws.iter_rows(min_row=2, values_only=True):
            val = row[0]
            if val is None:
                continue
            try:
                zc = str(int(float(val))).zfill(5)   # handles '33319.0' float cells
                ZIP_TIER[zc] = tier_label
            except (ValueError, TypeError):
                pass
    wb.close()
    print(f'  Loaded {len(ZIP_TIER):,} zip-tier mappings across {wb.sheetnames}')
except Exception as e:
    print(f'  Warning: could not load zip tiers ({e})')

def get_zip_tier(zip_code):
    """Return tier for zip code; any zip not in Tier 1/2 defaults to Tier 3."""
    if not zip_code:
        return 'Tier 3'
    zc = str(zip_code).split('.')[0].zfill(5)[:5]
    return ZIP_TIER.get(zc, 'Tier 3')

# ── Device normalisation helpers ───────────────────────────────────────────────
def norm_device_type(raw):
    r = (raw or '').strip().lower()
    if 'mobile' in r or 'phone' in r:   return 'Mobile'
    if 'tablet' in r:                   return 'Tablet'
    if 'desktop' in r or 'pc' in r:     return 'Desktop'
    if 'set top' in r or 'tv' in r:     return 'TV/Other'
    if r and r not in ('unknown', '0'): return 'Desktop'
    return 'Unknown'

def norm_device_type_from_ua(ua):
    u = (ua or '').lower()
    if 'ipad' in u:                          return 'Tablet'
    if 'tablet' in u:                        return 'Tablet'
    if 'android' in u and 'mobile' not in u: return 'Tablet'
    if 'mobi' in u or 'iphone' in u or 'ipod' in u: return 'Mobile'
    if 'android' in u:                       return 'Mobile'
    if 'windows nt' in u or 'macintosh' in u or 'x11' in u: return 'Desktop'
    if 'windows' in u or 'linux' in u:       return 'Desktop'
    return 'Unknown'

def norm_device_os(raw):
    r = (raw or '').strip()
    rl = r.lower()
    if rl in ('unknown', '0', ''):  return 'Unknown'
    if 'ipad' in rl:        return 'iPadOS'
    if 'ios' in rl or 'iphone' in rl: return 'iOS'
    if 'android' in rl:     return 'Android'
    if 'chrome os' in rl:   return 'Chrome OS'
    if 'windows' in rl:     return 'Windows'
    if 'mac' in rl or 'osx' in rl: return 'macOS'
    if 'linux' in rl:       return 'Linux'
    return 'Other'

def get_browser(ua):
    u = (ua or '').lower()
    if 'samsungbrowser' in u:       return 'Samsung Browser'
    if 'fban' in u or 'fbav' in u:  return 'Facebook In-App'
    if 'instagram' in u:            return 'Instagram In-App'
    if 'tiktok' in u:               return 'TikTok In-App'
    if 'edg/' in u:                 return 'Edge'
    if 'opr/' in u or 'opera' in u: return 'Opera'
    if 'firefox' in u:              return 'Firefox'
    if 'chrome' in u:               return 'Chrome'
    if 'safari' in u:               return 'Safari'
    return 'Other'

def get_domain(url):
    """Extract bare domain from a full URL."""
    if not url:
        return 'Unknown'
    u = url.strip().lower()
    u = re.sub(r'^https?://', '', u)
    u = u.split('/')[0].split('?')[0].split('#')[0]
    u = re.sub(r'^www\.', '', u)
    return u if u else 'Unknown'

# ── Funnel stage mapping ────────────────────────────────────────────────────────
QUALIFIED_STAGES = {
    'introduced','agent_left_vm','connected','meeting_scheduled',
    'met_in_person','coming_soon','listing','in_escrow',
    'closed','closed_booked','closed_paid',
}
MEETING_STAGES  = {'meeting_scheduled','met_in_person','coming_soon','listing','in_escrow','closed','closed_booked','closed_paid'}
LISTING_STAGES  = {'listing','in_escrow','closed','closed_booked','closed_paid'}
CLOSE_STAGES    = {'closed','closed_booked','closed_paid'}
BAD_STAGES      = {'bad_number','fake','spam','not_interested'}
DUPLICATE_STAGES = {'duplicate'}

def classify_stage(fs):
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

# ── Zero-metric template ───────────────────────────────────────────────────────
def zero_lead():
    return dict(leads=0, spend=0.0, client_revenue=0.0, qualified=0, meetings=0,
                one_day_meetings=0, listings=0, closes=0, bad_leads=0, duplicates=0,
                trusted_form_missing=0, tcpa_missing=0,
                outgoing_call_count=0, contacted=0)

def zero_ping():
    return dict(pings=0, pings_accepted=0, posts=0, posts_accepted=0,
                ping_reasons=defaultdict(int), post_reasons=defaultdict(int),
                unmappable_pings=0)

# ── Pass 1: index ping data ────────────────────────────────────────────────────
print('Pass 1: Reading ping_post_data...')
token_to_ping        = {}
post_accepted_tokens = {}   # token -> details for every post-accepted ping
ping_agg      = defaultdict(zero_ping)   # (date, src, pub, campaign, zip_tier) -> ping metrics
seg_ping      = defaultdict(lambda: dict(pings=0, pings_accepted=0))  # (date, src, dim, val)

# RPL model: aggregate ping_meta_predicted_rpl by segment dimension
rpl_pred_agg  = defaultdict(lambda: dict(total=0.0, count=0))  # (dim, val) -> stats
total_pings_with_pred = 0

total_ping_rows = 0
with open(PING_CSV, newline='', encoding='utf-8') as f:
    reader = csv.DictReader(f)
    for row in reader:
        src = row.get('source_id','').strip()
        if src not in CO_REG_SOURCES:
            continue
        total_ping_rows += 1

        ts       = row.get('ping_timestamp','').strip()
        date_str = ts[:10] if ts else ''
        if not date_str:
            continue

        try:
            _ts_dt = datetime.strptime(ts[:19], '%Y-%m-%d %H:%M:%S') if len(ts) >= 19 else None
        except Exception:
            _ts_dt = None
        hour_val = f'{_ts_dt.hour:02d}:00' if _ts_dt else 'Unknown'
        dow_val  = _ts_dt.strftime('%A') if _ts_dt else 'Unknown'

        pub      = row.get('publisher_id','').strip()
        campaign = row.get('campaign_id','').strip() or 'Unknown'
        raw_zip  = row.get('zip_code','').strip()
        zip_tier = get_zip_tier(raw_zip)
        key      = (date_str, src, pub, campaign, zip_tier)
        ag       = ping_agg[key]
        # Track pings whose zip isn't in the tier lookup (data quality signal)
        if raw_zip:
            zc_norm = str(raw_zip).split('.')[0].zfill(5)[:5]
            if zc_norm not in ZIP_TIER:
                ag['unmappable_pings'] += 1
        else:
            ag['unmappable_pings'] += 1

        ping_accepted = row.get('ping_accepted','').strip().lower() == 'true'
        post_accepted = row.get('post_accepted','').strip().lower() == 'true'
        stage         = row.get('journey_stage','').strip()

        ag['pings'] += 1
        if ping_accepted:
            ag['pings_accepted'] += 1

        if stage in ('FULL_CYCLE','POST_ONLY'):
            ag['posts'] += 1
            if post_accepted:
                ag['posts_accepted'] += 1

        if not ping_accepted:
            reason = row.get('ping_reason','').strip()
            if reason:
                ag['ping_reasons'][reason] += 1
        if stage in ('FULL_CYCLE','POST_ONLY') and not post_accepted:
            reason = row.get('post_reason','').strip()
            if reason:
                ag['post_reasons'][reason] += 1

        # Normalise device + extract URL domain
        raw_dt  = row.get('device_type','')
        raw_os  = row.get('device_os','')
        raw_ua  = row.get('user_agent','')
        d_type  = norm_device_type(raw_dt)
        if d_type == 'Unknown' and raw_ua:
            d_type = norm_device_type_from_ua(raw_ua)
        d_os    = norm_device_os(raw_os)
        browser = get_browser(raw_ua)
        state   = row.get('state','').strip().upper() or 'Unknown'
        u_type  = row.get('user_type','').strip().title() or 'Unknown'
        domain  = get_domain(row.get('website_url',''))

        # Segment ping counters keyed by (date, src, dim, val)
        for dim, val in [
            ('device_type', d_type), ('device_os', d_os),
            ('browser', browser), ('state', state),
            ('user_type', u_type), ('website_url', domain),
            ('hour_of_day', hour_val), ('day_of_week', dow_val),
        ]:
            seg_ping[(date_str, src, dim, val)]['pings'] += 1
            if ping_accepted:
                seg_ping[(date_str, src, dim, val)]['pings_accepted'] += 1

        # Aggregate ping_meta_predicted_rpl by segment
        pred_rpl_str = row.get('ping_meta_predicted_rpl', '').strip()
        if pred_rpl_str:
            try:
                pred_rpl_val = float(pred_rpl_str)
                total_pings_with_pred += 1
                src_name = CO_REG_SOURCES.get(src, src)
                for dim, val in [
                    ('source',      src_name),
                    ('zip_tier',    zip_tier),
                    ('state',       state),
                    ('device_type', d_type),
                    ('user_type',   u_type),
                    ('hour_of_day', hour_val),
                    ('day_of_week', dow_val),
                    ('campaign',    campaign),
                ]:
                    rpl_pred_agg[(dim, val)]['total'] += pred_rpl_val
                    rpl_pred_agg[(dim, val)]['count'] += 1
            except (ValueError, TypeError):
                pass

        # Build token index for join
        token = row.get('promise_token','').strip()
        ping_email = row.get('email','').strip()
        ping_phone = row.get('phone_number','').strip()
        if token and ping_accepted:
            pred_rpl_raw = row.get('ping_meta_predicted_rpl', '').strip()
            try:
                model_a_val = float(pred_rpl_raw) if pred_rpl_raw else None
            except (ValueError, TypeError):
                model_a_val = None
            token_to_ping[token] = {
                'date':        date_str,
                'source_id':   src,
                'publisher_id': pub,
                'campaign_id': campaign,
                'zip_code':    row.get('zip_code','').strip(),
                'zip_tier':    zip_tier,
                'state':       state,
                'device_type': d_type,
                'device_os':   d_os,
                'browser':     browser,
                'user_type':   u_type,
                'website_url': domain,
                'hour_of_day': hour_val,
                'day_of_week': dow_val,
                'ping_price':  float(row.get('ping_price','0') or '0'),
                'trusted_form_url': row.get('trusted_form_url','').strip(),
                'tcpa_text':   row.get('tcpa_text','').strip(),
                'email':       ping_email,
                'phone_number': ping_phone,
                'model_a_prediction': model_a_val,
            }
        # Track all post-accepted tokens for unmatched-ping export
        if token and post_accepted:
            post_accepted_tokens[token] = {
                'promise_token': token,
                'date':          date_str,
                'source_id':     src,
                'source_name':   CO_REG_SOURCES.get(src, src),
                'publisher_id':  pub,
                'campaign_id':   campaign,
                'zip_code':      row.get('zip_code','').strip(),
                'zip_tier':      zip_tier,
                'state':         state,
                'device_type':   d_type,
                'ping_price':    float(row.get('ping_price','0') or '0'),
                'email':         ping_email,
                'phone_number':  ping_phone,
                'trusted_form_url': row.get('trusted_form_url','').strip(),
                'tcpa_text':     row.get('tcpa_text','').strip(),
            }

print(f'  Co-reg ping rows : {total_ping_rows:,}')
print(f'  Tokens indexed   : {len(token_to_ping):,}')

# ── Pass 2: join revenue_leads_plus ────────────────────────────────────────────
print('Pass 2: Reading revenue_leads_plus and joining...')
lead_agg  = defaultdict(zero_lead)    # (date, src, pub, campaign, zip_tier) -> lead metrics
seg_lead  = defaultdict(zero_lead)    # (date, src, dim, val) -> lead metrics

compliance_exceptions = []
total_leads = 0
matched_leads = 0
matched_token_set = set()
unmatched_tokens = []

with open(LEADS_CSV, newline='', encoding='utf-8') as f:
    reader = csv.DictReader(f)
    for row in reader:
        total_leads += 1
        utm = row.get('utm_content','').strip()
        if not utm or utm not in token_to_ping:
            if utm:
                unmatched_tokens.append(utm)
            continue

        matched_leads += 1
        matched_token_set.add(utm)
        ping = token_to_ping[utm]

        # Use lead's zip_code for tier if available — falls back to ping's tier
        lead_zip = row.get('zip_code','').strip()
        lead_zt  = get_zip_tier(lead_zip) if lead_zip else ping['zip_tier']

        key = (ping['date'], ping['source_id'], ping['publisher_id'], ping['campaign_id'], lead_zt)

        rev_str = row.get('expected_revenue','').strip()
        rev     = float(rev_str) if rev_str else 0.0
        fs      = row.get('furthest_stage','').strip()
        cl      = classify_stage(fs)

        call_count_raw = row.get('outgoing_call_count', '0').strip()
        call_count = int(float(call_count_raw)) if call_count_raw else 0

        def update_metrics(ag, ping_price, rev, cl, created_str, ping_date, calls):
            ag['leads'] += 1
            ag['spend']  += ping_price
            ag['client_revenue'] += rev
            ag['outgoing_call_count'] += calls
            if calls > 0:
                ag['contacted'] += 1
            if cl['is_qualified']:  ag['qualified']  += 1
            if cl['is_bad']:        ag['bad_leads']   += 1
            if cl['is_duplicate']:  ag['duplicates']  += 1
            if cl['is_meeting']:
                ag['meetings'] += 1
                if created_str:
                    try:
                        cdt = datetime.strptime(created_str.split('.')[0], '%Y-%m-%d %H:%M:%S')
                        pdt = datetime.strptime(ping_date, '%Y-%m-%d')
                        if (cdt - pdt).total_seconds() <= 86400:
                            ag['one_day_meetings'] += 1
                    except Exception:
                        pass
            if cl['is_listing']:  ag['listings'] += 1
            if cl['is_close']:    ag['closes']   += 1

        created_str = row.get('created_at','').strip()
        update_metrics(lead_agg[key], ping['ping_price'], rev, cl, created_str, ping['date'], call_count)

        # Compliance
        has_tf   = bool(ping.get('trusted_form_url'))
        has_tcpa = bool(ping.get('tcpa_text'))
        lead_email = row.get('email','').strip() or ping.get('email','')
        lead_phone = ping.get('phone_number','')
        if not has_tf:
            lead_agg[key]['trusted_form_missing'] += 1
            compliance_exceptions.append({
                'lead_id': row.get('id',''), 'utm_content': utm,
                'date': ping['date'], 'source_id': ping['source_id'],
                'source_name': CO_REG_SOURCES.get(ping['source_id'], ping['source_id']),
                'publisher_id': ping['publisher_id'], 'issue': 'missing_trusted_form',
                'furthest_stage': fs,
                'email': lead_email, 'phone_number': lead_phone,
            })
        if not has_tcpa:
            lead_agg[key]['tcpa_missing'] += 1
            compliance_exceptions.append({
                'lead_id': row.get('id',''), 'utm_content': utm,
                'date': ping['date'], 'source_id': ping['source_id'],
                'source_name': CO_REG_SOURCES.get(ping['source_id'], ping['source_id']),
                'publisher_id': ping['publisher_id'], 'issue': 'missing_tcpa_text',
                'furthest_stage': fs,
                'email': lead_email, 'phone_number': lead_phone,
            })

        # Segment lead metrics keyed by (date, src, dim, val)
        lead_date  = ping['date']
        lead_src   = ping['source_id']
        for dim, val in [
            ('device_type', ping['device_type']), ('device_os', ping['device_os']),
            ('browser', ping['browser']), ('state', ping['state']),
            ('user_type', ping['user_type']), ('website_url', ping['website_url']),
            ('hour_of_day', ping.get('hour_of_day', 'Unknown')),
            ('day_of_week', ping.get('day_of_week', 'Unknown')),
        ]:
            update_metrics(seg_lead[(lead_date, lead_src, dim, val)], ping['ping_price'], rev, cl, created_str, lead_date, call_count)

total_posts_accepted = sum(ag.get('posts_accepted', 0) for ag in ping_agg.values())
unique_compliance_leads = len(set(e['utm_content'] for e in compliance_exceptions))
unmatched_pings = [
    details for token, details in post_accepted_tokens.items()
    if token not in matched_token_set
]
print(f'  Total revenue_leads  : {total_leads:,}')
print(f'  Post-accepted pings  : {total_posts_accepted:,}')
print(f'  Matched (joined)     : {matched_leads:,}')
print(f'  Join match rate      : {matched_leads/max(total_posts_accepted,1):.1%} (vs posts_accepted)')
print(f'  Unmatched pings      : {len(unmatched_pings):,}')
print(f'  Compliance exceptions: {len(compliance_exceptions):,} ({unique_compliance_leads:,} unique leads)')

# ── Merge into daily rollup ────────────────────────────────────────────────────
print('Merging...')
all_keys = set(ping_agg.keys()) | set(lead_agg.keys())
rollup_rows = []

for key in sorted(all_keys):
    date_str, src, pub, campaign, zip_tier = key
    pa = ping_agg.get(key, {})
    la = lead_agg.get(key, {})

    rollup_rows.append({
        'date':       date_str,
        'sourceId':   int(src) if src.isdigit() else 0,
        'sourceName': CO_REG_SOURCES.get(src, src),
        'publisherId': pub,
        'campaignId': campaign,
        'zipTier':    zip_tier,
        'pings':          pa.get('pings', 0),
        'pingsAccepted':  pa.get('pings_accepted', 0),
        'posts':          pa.get('posts', 0),
        'postsAccepted':  pa.get('posts_accepted', 0),
        'leads':          la.get('leads', 0),
        'spend':          round(la.get('spend', 0.0), 2),
        'clientRevenue':  round(la.get('client_revenue', 0.0), 2),
        'qualified':      la.get('qualified', 0),
        'meetings':       la.get('meetings', 0),
        'oneDayMeetings': la.get('one_day_meetings', 0),
        'listings':       la.get('listings', 0),
        'closes':         la.get('closes', 0),
        'badLeads':       la.get('bad_leads', 0),
        'duplicates':     la.get('duplicates', 0),
        'trustedFormMissing': la.get('trusted_form_missing', 0),
        'tcpaMissing':    la.get('tcpa_missing', 0),
        'contacted':      la.get('contacted', 0),
        'outgoingCallCount': la.get('outgoing_call_count', 0),
        'unmappablePings':   pa.get('unmappable_pings', 0),
    })

# ── Build segments_daily ───────────────────────────────────────────────────────
print('Building segments_daily...')
DIMENSIONS = ['device_type', 'device_os', 'browser', 'state', 'user_type', 'website_url',
              'hour_of_day', 'day_of_week']

all_seg_keys = set(seg_ping.keys()) | set(seg_lead.keys())
segments_daily = []
for (date_str, src, dim, val) in sorted(all_seg_keys):
    if dim not in DIMENSIONS:
        continue
    p = seg_ping.get((date_str, src, dim, val), {})
    l = seg_lead.get((date_str, src, dim, val), {})
    if p.get('pings', 0) == 0 and l.get('leads', 0) == 0:
        continue
    segments_daily.append({
        'date':           date_str,
        'sourceId':       int(src) if src.isdigit() else 0,
        'dim':            dim,
        'value':          val,
        'pings':          p.get('pings', 0),
        'pingsAccepted':  p.get('pings_accepted', 0),
        'leads':          l.get('leads', 0),
        'spend':          round(l.get('spend', 0.0), 2),
        'clientRevenue':  round(l.get('client_revenue', 0.0), 2),
        'qualified':      l.get('qualified', 0),
        'meetings':       l.get('meetings', 0),
        'oneDayMeetings': l.get('one_day_meetings', 0),
        'listings':       l.get('listings', 0),
        'closes':         l.get('closes', 0),
        'badLeads':       l.get('bad_leads', 0),
        'duplicates':     l.get('duplicates', 0),
        'contacted':      l.get('contacted', 0),
    })

# ── Join diagnostic — daily rate uses posts_accepted as denominator ────────────
# Build date-keyed stats directly from aggregation dicts (no second CSV pass)
date_posts_accepted = defaultdict(int)
date_matched        = defaultdict(int)
for (date_str, *_), pa in ping_agg.items():
    date_posts_accepted[date_str] += pa.get('posts_accepted', 0)
for (date_str, *_), la in lead_agg.items():
    date_matched[date_str] += la.get('leads', 0)

join_diagnostic = {
    'overall': {
        'total_revenue_leads':      total_leads,
        'total_posts_accepted':     total_posts_accepted,
        'matched':                  matched_leads,
        'match_rate':               round(matched_leads / max(total_posts_accepted, 1), 4),
        'pct_of_all_revenue_leads': round(matched_leads / max(total_leads, 1), 4),
    },
    'daily': [
        {
            'date':          d,
            'matched':       date_matched.get(d, 0),
            'postsAccepted': date_posts_accepted.get(d, 0),
            'rate':          round(date_matched.get(d, 0) / max(date_posts_accepted.get(d, 0), 1), 4),
        }
        for d in sorted(set(date_posts_accepted) | set(date_matched))
    ],
    'unmatched_sample': unmatched_tokens[:20],
}

# ── Rejection reasons ──────────────────────────────────────────────────────────
all_ping_reasons = defaultdict(int)
all_post_reasons = defaultdict(int)
for ag in ping_agg.values():
    for r, c in ag['ping_reasons'].items():
        all_ping_reasons[r] += c
    for r, c in ag['post_reasons'].items():
        all_post_reasons[r] += c

rejection_reasons = {
    'ping_reasons': sorted([{'reason': r, 'count': c} for r, c in all_ping_reasons.items()], key=lambda x: -x['count'])[:20],
    'post_reasons': sorted([{'reason': r, 'count': c} for r, c in all_post_reasons.items()], key=lambda x: -x['count'])[:20],
}

# ── Write ──────────────────────────────────────────────────────────────────────
def write_json(name, data):
    path = os.path.join(OUT_DIR, name)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(data, f, separators=(',', ':'))
    kb = os.path.getsize(path) / 1024
    count = len(data) if isinstance(data, list) else (sum(len(v) for v in data.values()) if isinstance(data, dict) else '?')
    print(f'  Wrote {name} ({count} records, {kb:.0f} KB)')

# Deduplicate compliance: one row per (lead, issue); collapse to one row per lead
# showing which issues they have as a combined string
seen = {}
for e in compliance_exceptions:
    k = e['utm_content']
    if k not in seen:
        seen[k] = {**e, 'issues': e['issue']}
    else:
        seen[k]['issues'] += ',' + e['issue']
        seen[k]['issue']   = seen[k]['issues']   # keep 'issue' field for compat
compliance_deduped = list(seen.values())

rpl_model = {
    'coverage': {
        'total_pings': total_ping_rows,
        'pings_with_prediction': total_pings_with_pred,
        'coverage_pct': round(total_pings_with_pred / max(total_ping_rows, 1), 4),
    },
    'by_segment': sorted([
        {
            'dim':                  dim,
            'value':                val,
            'predicted_rpl_mean':   round(stats['total'] / stats['count'], 4),
            'predicted_rpl_count':  stats['count'],
        }
        for (dim, val), stats in rpl_pred_agg.items()
        if stats['count'] >= 5 and val not in ('Unknown', '')
    ], key=lambda x: (x['dim'], -x['predicted_rpl_count'])),
}

# ── Per-lead Model A vs Actual RPL comparison ─────────────────────────────────
# One record per bought lead: model_a_prediction (ping_meta_predicted_rpl at
# bid time) vs realised actual_rpl (expected_revenue / 1 lead).
# model_b_prediction is left null here; compare_rpl_models.py fills it when
# AWS credentials are available.
print('Building rpl_model_comparison...')
rpl_comparison_rows = []
with open(LEADS_CSV, newline='', encoding='utf-8') as f:
    reader = csv.DictReader(f)
    for row in reader:
        utm = row.get('utm_content', '').strip()
        if not utm or utm not in token_to_ping:
            continue
        ping = token_to_ping[utm]
        rev_str = row.get('expected_revenue', '').strip()
        try:
            actual_revenue = float(rev_str) if rev_str else 0.0
        except (ValueError, TypeError):
            actual_revenue = 0.0
        actual_rpl = actual_revenue  # one lead per row

        model_a_raw = ''
        # ping_meta_predicted_rpl is not stored in token_to_ping — re-read via
        # a second indexed lookup built during Pass 1 (see below)
        model_a = ping.get('model_a_prediction')

        variance = round(actual_rpl - model_a, 4) if model_a is not None else None
        variance_pct = round((actual_rpl - model_a) / model_a, 4) if model_a else None

        rpl_comparison_rows.append({
            'promise_token':      utm,
            'lead_id':            row.get('id', ''),
            'date':               ping['date'],
            'source_name':        CO_REG_SOURCES.get(ping['source_id'], ping['source_id']),
            'publisher_id':       ping['publisher_id'],
            'campaign_id':        ping['campaign_id'],
            'zip_tier':           ping['zip_tier'],
            'state':              ping['state'],
            'device_type':        ping['device_type'],
            'furthest_stage':     row.get('furthest_stage', '').strip(),
            'model_a_prediction': model_a,
            'model_b_prediction': None,
            'actual_rpl':         actual_rpl,
            'variance':           variance,
            'variance_pct':       variance_pct,
        })

write_json('rollup.json',                rollup_rows)
write_json('join_diagnostic.json',       join_diagnostic)
write_json('compliance_exceptions.json', compliance_deduped)
write_json('rejection_reasons.json',     rejection_reasons)
write_json('segments_daily.json',        segments_daily)
write_json('unmatched_pings.json',       unmatched_pings)
write_json('rpl_model.json',             rpl_model)
write_json('rpl_model_comparison.json',  rpl_comparison_rows)

print('\nDone.')
