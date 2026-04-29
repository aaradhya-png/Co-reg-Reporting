# Co-Reg Affiliate Reporting Dashboard — Lovable Prompt

> **How to use this prompt:** Paste the entire document into Lovable.dev. The prompt is structured so Lovable can build the data model, pages, components, and metric calculations in one pass. The final section ("Design Brief") is a placeholder for you to fill in your visual direction — Lovable will pick up styling, brand, and aesthetic from that block.

---

## 1. Product Vision

Build a **real-time affiliate co-registration reporting dashboard** for HomeLight's co-reg lead-buying program. The dashboard helps a Program Manager run a portfolio of publisher partners daily, optimize bids, surface lead-quality issues, and hit a channel target of **Internal ROAS ≥ 130%**.

Today the channel does ~30,000 pings/day across ~10 publishers. The system must scale to **millions of pings/day across hundreds of publishers and thousands of SubIDs** without breaking.

This is not a static report. It is an **operational tool** — the Program Manager opens it Monday 9am, decides which publishers to scale, pause, or renegotiate, and writes the weekly update directly from what's on screen.

---

## 2. Primary Users & Workflow

### Primary user: Program Manager
- Opens dashboard Monday 9am
- Compares MTD pacing vs. monthly targets
- Compares this-week metrics vs. KPIs at the source / publisher / SubID level
- Drafts a written weekly update from the dashboard
- Walks the leadership team through the numbers on review calls

### Secondary users
- **Affiliate Manager** — drills into individual publishers; sends quality feedback
- **Leadership** — exec-summary view + month-pacing
- **Analyst / Ad-hoc** — deep-dive cross-tabs, experiment readouts

### Key workflows the dashboard must support
1. "How are we pacing this month vs. ROAS, RPL, CPL, 1D meeting-rate targets?"
2. "Which publishers/SubIDs are underperforming and why?"
3. "When ROAS missed yesterday, what was the root cause — quality? volume? mix?"
4. "What ping price wins us the most leads at margin-positive economics for this campaign × zip tier?"
5. "Which leads are missing TrustedForm/Jornaya consent records?" (compliance)
6. "Did the latest RPL model version beat the previous one?"

---

## 3. Data Model

### 3.1 Tables (live data sources)

#### `ping_post_data` — every ping & post received from publishers
Key fields (full schema is loaded from CSV):
- `ping_id`, `post_id` — identifiers
- `promise_token` — **JOIN KEY** to revenue_leads_plus
- `ping_timestamp`, `post_timestamp`
- `ping_accepted` (bool), `post_accepted` (bool)
- `ping_reason`, `post_reason` — rejection reasons when not accepted
- `ping_price` — **what HomeLight paid for the lead (= our spend)**
- `source_id` — billing partner (joins to source_metadata)
- `publisher_id` — sub-affiliate within the partner
- `publisher_id1` — duplicate of publisher_id, **IGNORE in all reporting**
- `campaign_id` — joins to campaign_metadata
- `product_id` — Phonexa product (constant 267 for co-reg, **IGNORE as filter**)
- `zip_code`, `city`, `state`
- `user_type` — buyer or seller
- `device_type`, `device_os`, `user_agent`, `ip_address`
- `website_url`, `referer`
- `trusted_form_url`, `tcpa_text` — consent capture (compliance)
- `email_matches`, `phone_matches`, `zip_matches` — **non-operational today**, treat as null

#### `revenue_leads_plus` — leads delivered downstream + their revenue/funnel outcomes
Key fields:
- `lead_id`
- `utm_content` — **JOIN KEY** equals `promise_token` from ping_post_data
- `created_at` — lead creation timestamp (use this for "1D Meeting Rate" clock, NOT ping_timestamp)
- `furthest_stage` — funnel stage reached (see §4 for stage mappings)
- `expected_revenue` — **forward-looking revenue proxy; use this everywhere "Client Revenue" is referenced**
- `sub_source` — publisher-level identifier from buyer side
- `calculated_value_g6_5`, `expected_net_revenue_no_buyer`, `vintage_factor`, `time_decay`
- `one_week_calc_val`, `one_month_calc_val`, `three_month_calc_val`, `six_month_calc_val` — vintage-curve revenue snapshots
- `msa_name`, `property_type`, `property_value`
- `outgoing_call_count`, contact-attempt timestamps
- `duplicate`, `fake`, `bad_number` flags

> **Important caveat** — `revenue_leads_plus` contains leads from multiple channels, not just co-reg. Always filter to co-reg by joining on `promise_token = utm_content` AND/OR by source_id mapped through the source-metadata table.

### 3.2 Metadata Tables (lookup / reference)

#### `campaign_metadata` (`Campaign_id_Meta_Data`)
Columns: `campaign_id`, `tier` (1 / 2 / 3), `price` (USD)

Behavior rules:
- Most campaigns have **multiple tier rows** with different prices (`b6k9f2` = $0.75/$0.40/$0.25 for tier 1/2/3)
- Some campaigns are **flat-rate**: same price across all tiers (`4z9k2p` = $1 across tier 1/2/3)
- Some campaigns are **tier-restricted**: only one tier active (`k4n8b1` = tier 1 only at $1)
- Going forward, each new campaign_id maps to a single tier; legacy campaigns may map to multiple
- **Once a campaign_id is created, its price/filters never change.** New rules → new campaign_id (slowly-changing dimension by version, no in-place updates)
- Campaign_id is populated on ~80% of pre-April pings, ~100% of April-onward pings

#### `source_metadata` (`Co_reg_Source_ID_to_Metadata`)
Columns: `source_id`, `nickname`

**Corrections to apply at ingest:**
- `1029` → "Flex Marketing Co_Reg" (canonical mapping)
- `1032` → "Revenue Click Media Co_Reg" (canonical; ignore any 1033 row mapping to same nickname)
- `1039` is unused/deprecated — treat as null
- `2` → test traffic — **always exclude from reporting**

**Filtering rule:** Only sources whose nickname contains "Co_Reg" or whose ID is in the canonical list are part of this dashboard's scope. Non-co-reg sources (e.g., "Zbuyer Pub", "Realty Pub", "Lead Genesis") must be **excluded**.

#### `zip_tier_ranking` (US zips only)
Columns: `zip_code`, `tier` (1 / 2 / 3)
- 3-tier ranking based on historical RPL performance
- Tier 1 = highest-quality zips (top historical RPL)
- Used both as a reporting dimension AND to sanity-check the campaign_id tier the publisher submitted
- **Assume coverage = all US zip codes** (no international zips in scope)

#### `revenue_share_config` (configurable, default 80%)
Columns: `source_id` (nullable for default), `campaign_id` (nullable for default), `revenue_share_pct`, `effective_start_date`, `effective_end_date`
- **Internal Revenue = Client Revenue (`expected_revenue`) × revenue_share_pct**
- Default 80% if no source/campaign-specific override exists
- Effective-dated (allows historical accuracy when % changes)
- Single channel-wide value at launch; structure supports per-source/per-campaign overrides later

### 3.3 Join Logic

Master join for the Homelight Master Report:
```
ping_post_data pp
  LEFT JOIN revenue_leads_plus rl
    ON pp.promise_token = rl.utm_content
  LEFT JOIN source_metadata src
    ON pp.source_id = src.source_id
  LEFT JOIN campaign_metadata cm
    ON pp.campaign_id = cm.campaign_id
  LEFT JOIN zip_tier_ranking zt
    ON pp.zip_code = zt.zip_code
  LEFT JOIN revenue_share_config rsc
    ON (pp.source_id = rsc.source_id OR rsc.source_id IS NULL)
   AND (pp.campaign_id = rsc.campaign_id OR rsc.campaign_id IS NULL)
   AND pp.ping_timestamp BETWEEN rsc.effective_start_date AND COALESCE(rsc.effective_end_date, NOW())
```

**Target join match rate:** > 90% of `revenue_leads_plus` rows must successfully join to `ping_post_data` via promise_token. Build a **Join Match Rate Diagnostic** as the very first page so users can trust the rest.

### 3.4 Data Latency

- **Goal:** real-time / sub-5-minute freshness on operational dashboards
- **Acceptable for v1:** hourly batch (Athena → dashboard refresh)
- **Required for v2:** streaming pipeline so bid pacing, cap management, and ping-response anomalies surface live
- Build the dashboard with a **last-refreshed timestamp** clearly visible in the header and a "Refresh now" button

---

## 4. Funnel Stage Definitions (Canonical)

The pipeline:

```
Ping → Post → Lead → Contact → Qualified (= Referral) → Meeting → Listing → Close
```

Map `furthest_stage` from `revenue_leads_plus` to funnel buckets:

| Funnel Stage | Counted when `furthest_stage` is in… |
|---|---|
| **Lead** | Any non-null furthest_stage |
| **Qualified** (synonym: Intro / Referral) | `introduced`, `agent_left_vm`, `connected`, `meeting_scheduled`, `met_in_person`, `coming_soon`, `listing`, `in_escrow`, `closed`, `closed_booked`, `closed_paid` |
| **Meeting** | `meeting_scheduled`, `met_in_person`, `coming_soon`, `listing`, `in_escrow`, `closed`, `closed_booked`, `closed_paid` |
| **Listing** | `listing`, `in_escrow`, `closed`, `closed_booked`, `closed_paid` |
| **Close** | `closed`, `closed_booked`, `closed_paid` |
| **Bad Lead** | `bad_number`, `fake`, `spam`, `not_interested` |
| **Duplicate** | `duplicate` |

**1D Meeting Rate:** A lead is a "1-day meeting" if it reached the Meeting stage within 24 hours of `created_at` (lead creation timestamp). **Not measured from ping_timestamp.**

---

## 5. Core Metrics & Formulas

### 5.1 Volume

| Metric | Formula |
|---|---|
| Pings | count of pings |
| Pings Accepted | count where `ping_accepted = TRUE` |
| Ping Acceptance Rate | Pings Accepted / Pings |
| Posts | count of posts |
| Post Rate (= Win Rate) | Posts / Pings Accepted |
| Posts Accepted | count where `post_accepted = TRUE` |
| Post Acceptance Rate | Posts Accepted / Posts |
| Leads | count of leads in revenue_leads_plus joined to accepted posts |
| HL Lead Acceptance Rate | Leads / Posts Accepted |

### 5.2 Financial (corrected formulas — Round 1 answer)

| Metric | Formula |
|---|---|
| Spend | sum(`ping_price`) on accepted/posted leads |
| **Client Revenue** | sum(`expected_revenue`) |
| **Internal Revenue** | **Client Revenue × revenue_share_pct** (default 0.80) |
| **Client ROAS** | Client Revenue / Spend |
| **Internal ROAS** | Internal Revenue / Spend ← **PRIMARY KPI, target ≥ 130%** |
| CPL | Spend / Leads |
| Client RPL | Client Revenue / Leads |
| Internal RPL | Internal Revenue / Leads |
| Profit | Internal Revenue − Spend |
| Profit Margin | Profit / Internal Revenue |

### 5.3 Per-funnel-stage cost & revenue

For each downstream stage (Qualified, Meeting, Listing, Close):

| Pattern | Formula |
|---|---|
| CP-{stage} | Spend / count({stage}) |
| Client RP-{stage} | Client Revenue / count({stage}) |
| Internal RP-{stage} | Internal Revenue / count({stage}) |

So: CP-Qualified, RP-Qualified, CP-Meeting, RP-Meeting, CP-Listing, RP-Listing, CP-Close, RP-Close.

### 5.4 Conversion rates

| Metric | Formula |
|---|---|
| Lead Contact Rate | Contacted / Leads |
| Qualification Rate | Qualified / Leads |
| Lead-to-Meeting Rate | Meetings / Leads |
| Qualification-to-Meeting Rate | Meetings / Qualified |
| 1D Meeting Rate | Meetings within 24h of `created_at` / Leads |
| Listing Rate | Listings / Leads |
| Close Rate | Closes / Leads |

### 5.5 Quality

| Metric | Formula |
|---|---|
| Bad Lead Rate | Bad Leads / Leads |
| Duplicate Rate | Duplicates / Leads |
| Fake Lead Rate | leads where `fake = TRUE` / Leads |
| Avg Home Value | mean(`property_value`) |
| % Homes over $250k | leads with property_value > 250000 / Leads |
| % Leads in Tier-1 Zip | leads with zip_tier = 1 / Leads |

### 5.6 Compliance (hard requirement)

| Metric | Target |
|---|---|
| % Leads with TrustedForm URL OR Jornaya ID | **100%** |
| % Leads with TCPA Text Captured | 100% |
| Compliance Exceptions Count | 0 (any non-zero triggers alert) |

### 5.7 KPI defaults at launch

- **Channel-wide:** Internal ROAS ≥ 130%
- **Per-source / per-publisher / per-SubID KPIs:** configurable; UI must let the Program Manager set and edit per-entity targets for ROAS, RPL, CPL, 1D Meeting Rate
- KPI breach → triggers alert (see §8)

---

## 6. Pages / Views to Build (v1 Scope)

Build **10 pages** plus a global filter/header system. Organize as a left-rail nav with these sections.

### Page 0: Join Match Rate Diagnostic (Health Check)
- KPI tile: % of revenue_leads_plus rows successfully joined to ping_post_data via promise_token
- Trend chart: join match rate over time (daily, last 90 days)
- Breakdown table: unmatched-lead reasons (missing utm_content, malformed token, date mismatch, etc.)
- **Color-code red if < 90%**
- This is the trust-the-numbers gate for everything downstream

### Page 1: Channel Overview & Pacing (the Monday 9am page)
**Top row — KPI tiles with MTD value, monthly target, projected month-end:**
- Internal ROAS (target 130%)
- Internal Revenue
- Spend
- Leads
- Internal RPL
- CPL
- 1D Meeting Rate

**Second row — comparison panel:** This Month MTD vs. Last Month at same point vs. Trailing 3-Month average. Show delta arrows.

**Third row — Key Trends** (matches Arman's Looker layout):
- Leads & Revenue over time (combo bar+line by week)
- Clicks/Pings & CVR over time (Total CVR + Non-Bot CVR overlay)
- Bot Click Rate over time
- CPC & RPC over time (all clicks + non-bot clicks split)
- CPL & RPL over time
- Qualification metrics over time (CP-Qualified, RP-Qualified, Qualification Rate)
- Meeting metrics over time (Lead-to-Meeting, Qualification-to-Meeting, CP-Meeting, RP-Meeting)
- Avg Home Value over time
- Bad & Duplicate Lead Rate over time

**Bottom row — Auto-generated weekly summary text** (LLM-generated paragraph, copy-to-clipboard) so the Program Manager can paste it into the team update.

### Page 2: Source / Partner Scorecard
Table — one row per source_id (with nickname), columns:
- Pings, Pings Accepted, Posts, Leads
- Spend, Client Revenue, Internal Revenue
- Internal ROAS (target indicator), CPL, Internal RPL
- Lead-to-Meeting Rate, 1D Meeting Rate, Qualification Rate
- Bad Lead Rate, Duplicate Rate, Post Acceptance Rate
- MTD value + sparkline of last 3 months

**Sortable, paginated, with row-level drill-through to publisher view.**
KPI breach cells highlighted red. New partners (<30 days) flagged with a "new" badge.

### Page 3: Publisher Scorecard
Same column set as Source Scorecard, but per `publisher_id` within source. Filterable by parent source. Drill through to SubID view.

### Page 4: SubID Scorecard
Same column set, per SubID. **Must paginate cleanly across thousands of rows.** Search box for SubID lookup. Sortable on every column. Top-N and Bottom-N quick filters.

### Page 5: Ping → Post → Lead Acceptance Funnel
- Funnel visualization: Pings → Pings Accepted → Posts → Posts Accepted → Leads
- Conversion % between each stage
- Side panel: rejection-reason distribution (top 10 ping_reason + top 10 post_reason values, with %)
- Filterable by source / publisher / campaign / zip tier
- Drill into any rejection reason → list of example rows

### Page 6: Lead → Meeting → Close Downstream Funnel
- Funnel viz: Lead → Contact → Qualified → Meeting → Listing → Close
- Conversion % at each stage
- Stage-velocity panel: median + p90 time spent at each stage
- 1D Meeting Rate prominent
- Filterable by source / publisher / SubID / zip tier / campaign

### Page 7: Campaign × Zip-Tier Cross-Tab (Win Rate & ROAS)
- Matrix: rows = campaign_id, columns = zip tier (1/2/3) + "Unknown"
- Cells show: Pings, Win Rate, Spend, Internal ROAS
- Toggle between Win Rate view and ROAS view
- Heatmap coloring: green = above 130% ROAS, red = below
- Click a cell to drill into all pings in that segment

### Page 8: Predicted RPL vs. Actual RPL Variance
- Top KPI: Model accuracy (mean absolute % error)
- Scatter: predicted RPL (x) vs. actual RPL (y) with 1:1 reference line
- Variance distribution histogram: |predicted − actual| / actual
- Breakdown table: variance by zip tier, state, device, day-of-week, source
- Time-series: model accuracy over time (so we see drift)
- **Hold a `model_version_id` column placeholder** — currently we use avg-RPL-per-zip; future versions will have IDs (engineering dependency)

### Page 9: Compliance Exceptions
- KPI tile: % Leads with valid TrustedForm OR Jornaya (target 100%)
- Table of all exceptions: leads missing TrustedForm URL, missing TCPA text, invalid TrustedForm cert (post-validation)
- Filterable by source/publisher
- "Send to compliance" action button per exception
- **Non-zero count triggers alert** (see §8)

### Page 10: Key Trends Time-Series (full-screen)
The Key Trends section from Page 1 expanded into its own page with:
- Configurable date range (4-week / 90-day / YTD / custom)
- Configurable granularity (daily / weekly / monthly)
- Side-by-side overlay: pick any 2 metrics to compare on one chart
- Export as image/CSV

---

## 7. Global Filter Bar

Persistent across all pages. Filters apply to every chart & table.

**Filter set (matches Arman's pattern, adapted for co-reg):**
- **Date range** (default: MTD)
- **Source** (multi-select, with nickname display)
- **Publisher** (multi-select, scoped to selected sources)
- **SubID** (search-as-you-type, multi-select)
- **Campaign ID** (multi-select)
- **Zip Tier** (1 / 2 / 3 / Unknown)
- **State** (US states only — assume all zips in data are US)
- **Device** (mobile / desktop / tablet)
- **User Type** (buyer / seller)
- **Funnel Type** (placeholder — confirm taxonomy with user)

**Filter behavior:**
- Filters URL-synced (shareable links)
- "Reset all" button
- Saved-views feature: name a filter combination, save, reload later
- Filter chips visible at top showing active filters

---

## 8. Alerting (built into the dashboard)

Configurable alert rules with delivery to **Email + Google Chat**. Recipients: Program Manager, Affiliate Manager, Leadership.

**Default rules at launch:**
1. Internal ROAS < 130% on rolling 24-hour window
2. Any source's Ping Acceptance Rate drops > 20% day-over-day
3. Any publisher's Bad Lead Rate exceeds 5%
4. Any compliance exception (TrustedForm/Jornaya/TCPA missing) — instant alert
5. Spend pacing > 110% of monthly budget
6. Join match rate (Page 0) drops below 90%
7. Any model-prediction variance segment exceeds 30% (model drift)

**Alert UI:**
- Settings page lists all rules
- Per-rule: enable/disable, threshold, recipients, channel
- Alert history log

---

## 9. Visual Patterns to Match (Reference: Existing Looker Dashboard)

Style cues from the existing Looker dashboard the Program Manager already uses:
- **High-Level Overview** layout: Affiliate / Page URL / SubID / Offer breakdown tables, each showing Total Revenue, TUNE Payout, Total ROAS, Clicks, Bot Click Rate, Total CVR, Total Non-Bot CVR, CPC. Replicate this *table density and layout* for our Source/Publisher/SubID scorecards.
- **Key Trends section**: bar+line combo charts (revenue as bar, leads as line); 4-period x-axis with value labels printed above each point.
- **Color palette**: orange for revenue/cost bars, blue for volume metrics, purple for tertiary metrics, red/yellow for alerts. Table headers black with white text.
- **Tabular density**: many compact rows preferred over fewer expanded rows; Program Manager scans 50+ rows at once.
- **Numbers format**: currency with $ and commas, percentages to 2 decimals, large numbers abbreviated (K/M).
- **Time granularity**: weekly default, with daily and monthly toggle.

Do **not** copy these exactly — improve on them per the design brief in §13.

---

## 10. Engineering Dependencies (for v2/v3 — not blocking v1 build)

The following must be marked clearly in the dashboard with "coming soon" badges or empty-state placeholders. Do not block the v1 build on them.

- IP / device fraud vendor integration (IPQS / Anura / FingerprintJS)
- Email validation API (for `email_matches`)
- Phone validation + landline/VoIP detection (Twilio Lookup / Numverify)
- Address validation/standardization (USPS / Melissa / Smarty)
- Name-to-property-owner match (ATTOM / CoreLogic)
- TrustedForm URL live validation (ActiveProspect API)
- Lead-data-quality composite scoring layer (20+ indicators, weighted)
- Predicted-RPL ML model with `model_version_id` logged per ping
- Streaming/sub-5-minute data pipeline (replaces Athena batch)
- Experimentation framework (treatment/control assignment + readouts)
- Cap management engine (per-publisher daily/weekly/monthly with auto-pause)
- Filter/campaign-id metadata management UI (single source of truth + audit log)
- Landing-page client-side telemetry (time-on-page, scroll, form-field abandonment)

---

## 11. Tech Stack & Implementation Notes

### Data approach (phased)
- **Phase A (build/dev):** Mock data using the provided sample CSVs (`Sample_ping_post_data.csv`, `sample_revenue_leads_data.csv`, `Campaign_id_Meta_Data.csv`, `Co_reg_Source_ID_to_Metadata.csv`) plus synthetic generation to fill volume. Ship with ~30 days × 30K pings of realistic mock data so all charts populate.
- **Phase B (integration):** Abstract data fetching behind a `dataAdapter` interface. Implement `MockAdapter` first; swap in `AthenaAdapter` / `SnowflakeAdapter` later.
- **Phase C (production):** Connect to live data warehouse via secure server-side proxy.

### Performance
- Server-side pagination on every table (default 50 rows/page; user can change to 100/250/500)
- Aggregate-first queries: pre-compute daily rollups in a `daily_rollup` view; only drill to row-level on click
- Charts must render < 500ms with 90 days of data

### Stack preferences
- React + TypeScript
- TanStack Table for the scorecards (sortable, paginated, virtualized)
- Recharts or Visx for charts
- TailwindCSS
- Use shadcn/ui for components
- Date-fns for date math
- Supabase or similar for the saved-views / KPI-config persistence layer

### Accessibility & responsiveness
- Desktop-first (this is an analyst tool); but readable on tablet
- Keyboard-navigable tables
- High-contrast mode for the Program Manager who reads in bright-light conference rooms

---

## 12. Out of Scope (do not build in v1)

- The fraud / device-fingerprinting reports themselves (no underlying data)
- Real-time auto-pause / auto-routing engine
- A/B testing framework
- Cohort-revenue / vintage-curve report (v2)
- Forecasting & scaling report (v2)
- Cap management engine (v2)
- Model registry UI (v2)
- LTV report (v3)

---

## 13. DESIGN BRIEF

> **The user will fill in this section with their design brief — visual direction, brand, typography, mood, layout preferences, reference apps, anything that defines the look and feel.**
>
> Lovable: when generating styling, components, and visual hierarchy, **prioritize the contents of this section over the visual cues from §9 (which is just a reference to existing tooling, not a target aesthetic).**

```

[ PASTE YOUR DESIGN BRIEF HERE ]

```

---

## 14. Out-of-the-Box Setup the Build Should Include

When Lovable scaffolds the project, it should ship with:
- All 4 metadata + sample CSVs loaded into mock data
- The corrected source mapping (1029 = Flex Marketing, 1032 canonical, 1039 ignored, 2 excluded as test)
- Default `revenue_share_pct = 0.80` (configurable on a Settings page)
- Default channel KPI: Internal ROAS ≥ 130%
- Page 0 (Join Match Rate Diagnostic) reachable from the home screen with a "data trustworthiness" badge in the global header

---

## 15. Acceptance Criteria for v1

The build is done when:
1. ✅ All 10 pages render with mock data
2. ✅ Global filter bar works on every page
3. ✅ Internal Revenue uses Client Revenue × revenue_share_pct (NOT the broken PRD formula)
4. ✅ All funnel-stage mappings match §4 exactly
5. ✅ Source mapping corrections applied (Flex Marketing = 1029, etc.)
6. ✅ Compliance Exceptions page shows 0 today (mock) but alerts trigger when a row is added
7. ✅ Tables paginate cleanly to 1000+ rows
8. ✅ KPI breach cells are visually distinct (red highlight)
9. ✅ Last-refreshed timestamp visible in header
10. ✅ Saved-views feature works
11. ✅ Mobile responsive down to tablet width
12. ✅ Auto-generated weekly-summary text on Page 1 produces a coherent paragraph

---

*End of Lovable prompt. Paste everything above into Lovable.dev. Fill in section §13 with your design brief before submitting.*
