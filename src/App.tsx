import { useEffect, useMemo, useState } from 'react'
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { format, subDays, parseISO, startOfMonth } from 'date-fns'
import {
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
} from '@tanstack/react-table'
import type { ColumnDef, SortingState } from '@tanstack/react-table'
import { RefreshCw, AlertTriangle, CheckCircle, ChevronLeft, ChevronRight } from 'lucide-react'
import {
  Bar, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ComposedChart, Legend,
} from 'recharts'

// ── Types ──────────────────────────────────────────────────────────────────────

/** One aggregated row: a (date × source × publisher) bucket.
 *  - Ping volume covers ALL co-reg pings for this bucket.
 *  - Lead/spend/revenue/funnel cover ONLY leads that successfully joined
 *    ping_post_data ↔ revenue_leads_plus via promise_token = utm_content.
 */
type Row = {
  date: string          // ISO 'YYYY-MM-DD'
  sourceId: number
  sourceName: string
  publisherId: string
  campaignId: string
  zipTier: string       // '1' | '2' | '3' | 'Unknown'
  state: string
  device: string
  userType: string
  // ── Volume (all pings) ──────────────────────────────────────────────────────
  pings: number
  pingsAccepted: number
  posts: number
  postsAccepted: number
  // ── Joined-leads metrics only ───────────────────────────────────────────────
  leads: number
  spend: number
  clientRevenue: number
  qualified: number
  meetings: number
  oneDayMeetings: number
  listings: number
  closes: number
  badLeads: number
  duplicates: number
  trustedFormMissing: number
  tcpaMissing: number
}

type Filters = {
  dateFrom: string
  dateTo: string
  source: string
  publisher: string
  zipTier: string
  state: string
  device: string
  userType: string
}

type ComplianceException = {
  lead_id: string
  utm_content: string
  date: string
  source_id: string
  source_name: string
  publisher_id: string
  issue: string
  furthest_stage: string
}

type JoinDiagnostic = {
  overall: {
    total_revenue_leads: number
    total_posts_accepted: number
    matched: number
    match_rate: number           // joined / posts_accepted — primary operational metric
    pct_of_all_revenue_leads: number  // context: co-reg share of all leads
  }
  daily: { date: string; matched: number; total: number; rate: number }[]
}

type RejectionReasons = {
  ping_reasons: { reason: string; count: number }[]
  post_reasons: { reason: string; count: number }[]
}

const REVENUE_SHARE = 0.8

// ── Formatters ─────────────────────────────────────────────────────────────────

const fmt$ = (n: number) =>
  n === 0 ? '$0' : `$${Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(n)}`
const fmtPct = (n: number) => isFinite(n) ? `${(n * 100).toFixed(2)}%` : '—'
const fmtNum = (n: number) => Intl.NumberFormat('en-US').format(n)
const fmtK = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}K` : `${n}`

// ── KPI computation ────────────────────────────────────────────────────────────

const kpi = (rows: Row[], revShare = REVENUE_SHARE) => {
  const z = {
    pings: 0, pingsAccepted: 0, posts: 0, postsAccepted: 0,
    leads: 0, spend: 0, clientRevenue: 0,
    qualified: 0, meetings: 0, oneDayMeetings: 0,
    listings: 0, closes: 0, badLeads: 0, duplicates: 0,
    trustedFormMissing: 0, tcpaMissing: 0,
  }
  const agg = rows.reduce((a, r) => {
    a.pings += r.pings; a.pingsAccepted += r.pingsAccepted
    a.posts += r.posts; a.postsAccepted += r.postsAccepted
    a.leads += r.leads; a.spend += r.spend; a.clientRevenue += r.clientRevenue
    a.qualified += r.qualified; a.meetings += r.meetings
    a.oneDayMeetings += r.oneDayMeetings
    a.listings += r.listings; a.closes += r.closes
    a.badLeads += r.badLeads; a.duplicates += r.duplicates
    a.trustedFormMissing += r.trustedFormMissing; a.tcpaMissing += r.tcpaMissing
    return a
  }, { ...z })

  const ir = agg.clientRevenue * revShare
  const L  = Math.max(agg.leads, 1)
  const S  = Math.max(agg.spend, 0.001)
  const Q  = Math.max(agg.qualified, 1)
  const M  = Math.max(agg.meetings, 1)
  const Li = Math.max(agg.listings, 1)
  const C  = Math.max(agg.closes, 1)

  return {
    ...agg,
    internalRevenue: ir,
    clientRoas:      agg.clientRevenue / S,
    internalRoas:    ir / S,
    profit:          ir - agg.spend,
    profitMargin:    agg.spend > 0 ? (ir - agg.spend) / ir : 0,
    cpl:             agg.spend / L,
    clientRpl:       agg.clientRevenue / L,
    internalRpl:     ir / L,
    pingAcceptRate:  agg.pingsAccepted / Math.max(agg.pings, 1),
    postRate:        agg.posts / Math.max(agg.pingsAccepted, 1),
    postAcceptRate:  agg.postsAccepted / Math.max(agg.posts, 1),
    hlLeadAcceptRate: agg.leads / Math.max(agg.postsAccepted, 1),
    qualificationRate: agg.qualified / L,
    leadToMeetingRate: agg.meetings / L,
    qualToMeetingRate: agg.meetings / Q,
    oneDayRate:      agg.oneDayMeetings / L,
    listingRate:     agg.listings / L,
    closeRate:       agg.closes / L,
    badLeadRate:     agg.badLeads / L,
    dupRate:         agg.duplicates / L,
    cpQualified:     agg.spend / Q,
    rpQualified:     ir / Q,
    cpMeeting:       agg.spend / M,
    rpMeeting:       ir / M,
    cpListing:       agg.spend / Li,
    rpListing:       ir / Li,
    cpClose:         agg.spend / C,
    rpClose:         ir / C,
  }
}

// ── Nav ────────────────────────────────────────────────────────────────────────

const NAV = [
  ['Join Match Diagnostic', '/join-health'],
  ['Channel Overview',      '/overview'],
  ['Source Scorecard',      '/sources'],
  ['Publisher Scorecard',   '/publishers'],
  ['SubID Scorecard',       '/subids'],
  ['Ping to Lead Funnel',   '/acceptance-funnel'],
  ['Lead to Close Funnel',  '/downstream-funnel'],
  ['Campaign x Zip Tier',   '/campaign-zip'],
  ['Predicted vs Actual RPL', '/rpl-variance'],
  ['Compliance Exceptions', '/compliance'],
  ['Key Trends',            '/trends'],
]

// ── App ────────────────────────────────────────────────────────────────────────

function App() {
  const [rows, setRows]             = useState<Row[]>([])
  const [loading, setLoading]       = useState(true)
  const [joinDiag, setJoinDiag]     = useState<JoinDiagnostic | null>(null)
  const [compliance, setCompliance] = useState<ComplianceException[]>([])
  const [rejection, setRejection]   = useState<RejectionReasons | null>(null)
  const [updatedAt, setUpdatedAt]   = useState(new Date())
  const location  = useLocation()
  const navigate  = useNavigate()

  const today = format(new Date(), 'yyyy-MM-dd')
  const mtdStart = format(startOfMonth(new Date()), 'yyyy-MM-dd')

  const [filters, setFilters] = useState<Filters>({
    dateFrom: mtdStart,
    dateTo:   today,
    source:   '',
    publisher: '',
    zipTier:  '',
    state:    '',
    device:   '',
    userType: '',
  })

  const savedViews = useMemo(
    () => JSON.parse(localStorage.getItem('coreg.savedViews') ?? '[]') as Array<{ name: string; filters: Filters }>,
    [location],
  )

  const loadData = () => {
    setLoading(true)
    Promise.all([
      fetch('/data/rollup.json').then(r => r.json()),
      fetch('/data/join_diagnostic.json').then(r => r.json()),
      fetch('/data/compliance_exceptions.json').then(r => r.json()),
      fetch('/data/rejection_reasons.json').then(r => r.json()),
    ]).then(([rollup, diag, comp, rej]) => {
      setRows(rollup)
      setJoinDiag(diag)
      setCompliance(comp)
      setRejection(rej)
      setUpdatedAt(new Date())
      setLoading(false)
    }).catch(() => setLoading(false))
  }

  useEffect(() => { loadData() }, [])

  const filtered = useMemo(
    () => rows.filter(r => {
      if (filters.dateFrom && r.date < filters.dateFrom) return false
      if (filters.dateTo   && r.date > filters.dateTo)   return false
      if (filters.source   && !r.sourceName.toLowerCase().includes(filters.source.toLowerCase())) return false
      if (filters.publisher && !r.publisherId.toLowerCase().includes(filters.publisher.toLowerCase())) return false
      if (filters.zipTier  && r.zipTier !== filters.zipTier) return false
      if (filters.state    && r.state !== filters.state)    return false
      if (filters.device   && !r.device.toLowerCase().includes(filters.device.toLowerCase())) return false
      if (filters.userType && r.userType !== filters.userType) return false
      return true
    }),
    [rows, filters],
  )

  const totals = useMemo(() => kpi(filtered), [filtered])
  const joinRate = joinDiag?.overall.match_rate ?? 0   // joined / posts_accepted

  if (loading) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', flexDirection: 'column', gap: 12 }}>
        <RefreshCw size={32} className="spin" />
        <p style={{ color: '#6b7280' }}>Loading dashboard data…</p>
      </div>
    )
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <h1>Co-Reg Ops</h1>
        <div style={{ fontSize: 12, color: joinRate >= 0.9 ? '#4ade80' : '#f87171', marginBottom: 4 }}>
          {joinRate >= 0.9 ? '✓' : '⚠'} Join rate: {fmtPct(joinRate)}
        </div>
        {NAV.map(([label, path]) => (
          <NavLink key={path} className={({ isActive }) => isActive ? 'active nav' : 'nav'} to={path}>
            {label}
          </NavLink>
        ))}
      </aside>

      <main className="content">
        <header className="header">
          <div>
            <h2>Affiliate Co-Reg Reporting</h2>
            <span>Last refreshed: {format(updatedAt, 'PPpp')} · All metrics reflect joined leads only</span>
          </div>
          <button type="button" className="btn" onClick={loadData}>
            <RefreshCw size={16} /> Refresh now
          </button>
        </header>

        {/* Filter bar */}
        <section className="filters">
          <label style={{ display: 'flex', flexDirection: 'column', fontSize: 11, color: '#6b7280' }}>
            From
            <input type="date" value={filters.dateFrom} onChange={e => setFilters(f => ({ ...f, dateFrom: e.target.value }))} />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', fontSize: 11, color: '#6b7280' }}>
            To
            <input type="date" value={filters.dateTo} onChange={e => setFilters(f => ({ ...f, dateTo: e.target.value }))} />
          </label>
          <input placeholder="Source" value={filters.source} onChange={e => setFilters(f => ({ ...f, source: e.target.value }))} />
          <input placeholder="Publisher" value={filters.publisher} onChange={e => setFilters(f => ({ ...f, publisher: e.target.value }))} />
          <select value={filters.zipTier} onChange={e => setFilters(f => ({ ...f, zipTier: e.target.value }))}>
            <option value="">Zip Tier</option>
            <option value="1">Tier 1</option><option value="2">Tier 2</option>
            <option value="3">Tier 3</option><option value="Unknown">Unknown</option>
          </select>
          <input placeholder="State (e.g. CA)" value={filters.state} onChange={e => setFilters(f => ({ ...f, state: e.target.value.toUpperCase() }))} />
          <select value={filters.userType} onChange={e => setFilters(f => ({ ...f, userType: e.target.value }))}>
            <option value="">User Type</option>
            <option value="buyer">Buyer</option><option value="seller">Seller</option>
          </select>
          <button className="btn ghost" onClick={() => setFilters({ dateFrom: mtdStart, dateTo: today, source: '', publisher: '', zipTier: '', state: '', device: '', userType: '' })}>
            Reset all
          </button>
          <button className="btn ghost" onClick={() => {
            const name = prompt('Saved view name')
            if (!name) return
            const views = JSON.parse(localStorage.getItem('coreg.savedViews') ?? '[]')
            localStorage.setItem('coreg.savedViews', JSON.stringify([...views, { name, filters }]))
            navigate(location.pathname)
          }}>
            Save view
          </button>
          <select onChange={e => {
            const v = savedViews.find(x => x.name === e.target.value)
            if (v) setFilters(v.filters)
          }}>
            <option>Load saved view</option>
            {savedViews.map(v => <option key={v.name} value={v.name}>{v.name}</option>)}
          </select>
        </section>

        <Routes>
          <Route path="/"                  element={<Navigate to="/join-health" replace />} />
          <Route path="/join-health"       element={<JoinHealth diag={joinDiag} />} />
          <Route path="/overview"          element={<Overview totals={totals} rows={filtered} />} />
          <Route path="/sources"           element={<Scorecard title="Source Scorecard" rows={filtered} group="sourceName" />} />
          <Route path="/publishers"        element={<Scorecard title="Publisher Scorecard" rows={filtered} group="publisherId" />} />
          <Route path="/subids"            element={<Scorecard title="SubID Scorecard" rows={filtered} group="publisherId" />} />
          <Route path="/acceptance-funnel" element={<AcceptanceFunnel rows={filtered} rejection={rejection} />} />
          <Route path="/downstream-funnel" element={<DownstreamFunnel rows={filtered} />} />
          <Route path="/campaign-zip"      element={<CampaignZip rows={filtered} />} />
          <Route path="/rpl-variance"      element={<RplVariance />} />
          <Route path="/compliance"        element={<CompliancePage exceptions={compliance} filters={filters} />} />
          <Route path="/trends"            element={<Trends rows={filtered} />} />
        </Routes>
      </main>
    </div>
  )
}

// ── Page 0: Join Match Rate Diagnostic ────────────────────────────────────────

function JoinHealth({ diag }: { diag: JoinDiagnostic | null }) {
  if (!diag) return <div className="card"><p>Loading…</p></div>
  const { overall, daily } = diag
  const good = overall.match_rate >= 0.9
  const last30 = daily.slice(-30)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="card" style={{ background: '#eff6ff', border: '1px solid #bfdbfe', fontSize: 13, lineHeight: 1.6 }}>
        <strong>How to read this page:</strong> The primary metric is <em>Joined Leads / Post-Accepted Pings</em>.
        Of the {fmtNum(overall.total_posts_accepted)} pings where HomeLight accepted the full post,{' '}
        {fmtNum(overall.matched)} ({fmtPct(overall.match_rate)}) are traceable in revenue_leads_plus via promise_token.
        All financial and funnel metrics in this dashboard use only these joined leads.
        <br />
        The revenue_leads_plus file contains {fmtNum(overall.total_revenue_leads)} leads across all channels (not just co-reg),
        so co-reg represents {fmtPct(overall.pct_of_all_revenue_leads)} of all revenue leads.
      </div>
      <div className="grid">
        <KpiTile label="Join Match Rate (vs Posts Accepted)" value={fmtPct(overall.match_rate)} warn={!good} target="≥ 90%" />
        <KpiTile label="Joined Leads" value={fmtNum(overall.matched)} />
        <KpiTile label="Post-Accepted Pings" value={fmtNum(overall.total_posts_accepted)} />
        <KpiTile label="Missing from Revenue Leads" value={fmtNum(overall.total_posts_accepted - overall.matched)} warn={(overall.total_posts_accepted - overall.matched) > 0} />
      </div>
      <div className="card">
        <h3>Daily Join Rate (last 30 days)</h3>
        <p style={{ fontSize: 13, color: '#6b7280', margin: '0 0 12px' }}>
          A low join rate means revenue_leads_plus rows cannot be attributed to a co-reg ping.
          Only matched leads appear in financial and funnel metrics.
        </p>
        <ResponsiveContainer width="100%" height={220}>
          <LineChart data={last30}>
            <CartesianGrid strokeDasharray="3 3" />
            <XAxis dataKey="date" tick={{ fontSize: 11 }} tickFormatter={d => d.slice(5)} />
            <YAxis tickFormatter={v => fmtPct(v)} domain={[0, 1]} tick={{ fontSize: 11 }} />
            <Tooltip formatter={(v) => fmtPct(Number(v))} />
            <Line type="monotone" dataKey="rate" stroke="#1f3a8a" dot={false} strokeWidth={2} />
          </LineChart>
        </ResponsiveContainer>
        <table style={{ marginTop: 12 }}>
          <thead><tr><th>Date</th><th>Matched</th><th>Total RL</th><th>Rate</th></tr></thead>
          <tbody>
            {last30.slice(-10).reverse().map(d => (
              <tr key={d.date}>
                <td>{d.date}</td>
                <td>{fmtNum(d.matched)}</td>
                <td>{fmtNum(d.total)}</td>
                <td className={d.rate < 0.9 ? 'danger' : 'ok'}>{fmtPct(d.rate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ── Page 1: Channel Overview ───────────────────────────────────────────────────

function Overview({ totals }: { totals: ReturnType<typeof kpi>; rows?: Row[] }) {
  const roasOk = totals.internalRoas >= 1.3

  const summary = [
    `MTD internal ROAS is ${fmtPct(totals.internalRoas)} on ${fmt$(totals.spend)} spend`,
    `and ${fmt$(totals.internalRevenue)} internal revenue (${fmtNum(totals.leads)} joined leads).`,
    `1D meeting rate: ${fmtPct(totals.oneDayRate)}.`,
    `Qualification rate: ${fmtPct(totals.qualificationRate)}.`,
    `Lead-to-meeting: ${fmtPct(totals.leadToMeetingRate)}.`,
    `Bad lead rate: ${fmtPct(totals.badLeadRate)}.`,
    `Ping acceptance: ${fmtPct(totals.pingAcceptRate)} (${fmtK(totals.pings)} pings → ${fmtK(totals.pingsAccepted)} accepted).`,
    roasOk ? 'Internal ROAS is on target.' : 'Internal ROAS is BELOW the 130% target — review underperforming sources.',
  ].join(' ')

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="grid">
        <KpiTile label="Internal ROAS" value={fmtPct(totals.internalRoas)} warn={!roasOk} target="≥ 130%" />
        <KpiTile label="Internal Revenue" value={fmt$(totals.internalRevenue)} />
        <KpiTile label="Client Revenue" value={fmt$(totals.clientRevenue)} />
        <KpiTile label="Spend" value={fmt$(totals.spend)} />
        <KpiTile label="Joined Leads" value={fmtNum(totals.leads)} />
        <KpiTile label="Internal RPL" value={fmt$(totals.internalRpl)} />
        <KpiTile label="CPL" value={fmt$(totals.cpl)} />
        <KpiTile label="1D Meeting Rate" value={fmtPct(totals.oneDayRate)} />
        <KpiTile label="Qualification Rate" value={fmtPct(totals.qualificationRate)} />
        <KpiTile label="Lead-to-Meeting" value={fmtPct(totals.leadToMeetingRate)} />
        <KpiTile label="Bad Lead Rate" value={fmtPct(totals.badLeadRate)} warn={totals.badLeadRate > 0.05} />
        <KpiTile label="Ping Acceptance" value={fmtPct(totals.pingAcceptRate)} />
      </div>

      <div className="grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
        <div className="card">
          <h4 style={{ margin: '0 0 8px' }}>Ping Funnel</h4>
          <FunnelSteps steps={[
            ['Pings', totals.pings],
            ['Pings Accepted', totals.pingsAccepted],
            ['Posts', totals.posts],
            ['Posts Accepted', totals.postsAccepted],
            ['Joined Leads', totals.leads],
          ]} />
        </div>
        <div className="card">
          <h4 style={{ margin: '0 0 8px' }}>Lead Funnel</h4>
          <FunnelSteps steps={[
            ['Leads', totals.leads],
            ['Qualified', totals.qualified],
            ['Meetings', totals.meetings],
            ['Listings', totals.listings],
            ['Closes', totals.closes],
          ]} />
        </div>
        <div className="card">
          <h4 style={{ margin: '0 0 8px' }}>Per-Stage Costs (Internal)</h4>
          <table><tbody>
            {[
              ['CP-Qualified', fmt$(totals.cpQualified)],
              ['RP-Qualified', fmt$(totals.rpQualified)],
              ['CP-Meeting', fmt$(totals.cpMeeting)],
              ['RP-Meeting', fmt$(totals.rpMeeting)],
              ['CP-Listing', fmt$(totals.cpListing)],
              ['CP-Close', fmt$(totals.cpClose)],
            ].map(([k, v]) => (
              <tr key={k}><td>{k}</td><td><strong>{v}</strong></td></tr>
            ))}
          </tbody></table>
        </div>
      </div>

      <div className="card full">
        <h3>Weekly Summary (copy to paste in update)</h3>
        <p style={{ lineHeight: 1.6 }}>{summary}</p>
      </div>
    </div>
  )
}

// ── Pages 2/3/4: Scorecards ────────────────────────────────────────────────────

function aggregateBy(rows: Row[], key: keyof Row) {
  const map = new Map<string, Row[]>()
  rows.forEach(r => {
    const k = String(r[key])
    map.set(k, [...(map.get(k) ?? []), r])
  })
  return [...map.entries()].map(([id, set]) => {
    const m = kpi(set)
    const sample = set[0]
    return { id, sourceName: sample.sourceName, sourceId: sample.sourceId, ...m }
  })
}

type ScorecardRow = ReturnType<typeof aggregateBy>[number]

function Scorecard({ title, rows, group }: { title: string; rows: Row[]; group: keyof Row }) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'leads', desc: true }])
  const data = useMemo(() => aggregateBy(rows, group), [rows, group])

  const cols = useMemo<ColumnDef<ScorecardRow>[]>(() => [
    { accessorKey: 'id', header: group === 'sourceName' ? 'Source' : 'Publisher', size: 160 },
    { accessorKey: 'pings', header: 'Pings', cell: c => fmtK(c.getValue() as number) },
    { accessorKey: 'pingsAccepted', header: 'Ping Accept', cell: c => fmtK(c.getValue() as number) },
    { accessorKey: 'pingAcceptRate', header: 'Ping Acc %', cell: c => fmtPct(c.getValue() as number) },
    { accessorKey: 'posts', header: 'Posts', cell: c => fmtK(c.getValue() as number) },
    { accessorKey: 'postsAccepted', header: 'Post Accept', cell: c => fmtK(c.getValue() as number) },
    { accessorKey: 'leads', header: 'Leads', cell: c => fmtNum(c.getValue() as number) },
    { accessorKey: 'spend', header: 'Spend', cell: c => fmt$(c.getValue() as number) },
    { accessorKey: 'clientRevenue', header: 'Client Rev', cell: c => fmt$(c.getValue() as number) },
    { accessorKey: 'internalRevenue', header: 'Int Revenue', cell: c => fmt$(c.getValue() as number) },
    {
      accessorKey: 'internalRoas', header: 'Int ROAS',
      cell: c => <span className={(c.getValue() as number) < 1.3 ? 'danger' : 'ok'}>{fmtPct(c.getValue() as number)}</span>
    },
    { accessorKey: 'cpl', header: 'CPL', cell: c => fmt$(c.getValue() as number) },
    { accessorKey: 'internalRpl', header: 'Int RPL', cell: c => fmt$(c.getValue() as number) },
    { accessorKey: 'qualificationRate', header: 'Qual Rate', cell: c => fmtPct(c.getValue() as number) },
    { accessorKey: 'leadToMeetingRate', header: 'L2M Rate', cell: c => fmtPct(c.getValue() as number) },
    { accessorKey: 'oneDayRate', header: '1D Meeting', cell: c => fmtPct(c.getValue() as number) },
    {
      accessorKey: 'badLeadRate', header: 'Bad Lead %',
      cell: c => <span className={(c.getValue() as number) > 0.05 ? 'danger' : ''}>{fmtPct(c.getValue() as number)}</span>
    },
    { accessorKey: 'dupRate', header: 'Dup %', cell: c => fmtPct(c.getValue() as number) },
  ], [group])

  const table = useReactTable({
    data, columns: cols,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    initialState: { pagination: { pageSize: 50 } },
  })

  return (
    <div className="card" style={{ overflowX: 'auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <h3 style={{ margin: 0 }}>{title} <span style={{ fontWeight: 400, fontSize: 13, color: '#6b7280' }}>({data.length} rows)</span></h3>
        <span style={{ fontSize: 12, color: '#6b7280' }}>All financial/funnel metrics = joined leads only</span>
      </div>
      <table>
        <thead>
          {table.getHeaderGroups().map(hg => (
            <tr key={hg.id}>
              {hg.headers.map(h => (
                <th key={h.id} style={{ cursor: 'pointer', whiteSpace: 'nowrap' }}
                  onClick={h.column.getToggleSortingHandler()}>
                  {flexRender(h.column.columnDef.header, h.getContext())}
                  {h.column.getIsSorted() === 'asc' ? ' ↑' : h.column.getIsSorted() === 'desc' ? ' ↓' : ''}
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map(r => (
            <tr key={r.id}>
              {r.getVisibleCells().map(c => (
                <td key={c.id} style={{ whiteSpace: 'nowrap' }}>
                  {c.column.columnDef.cell
                    ? flexRender(c.column.columnDef.cell, c.getContext())
                    : String(c.getValue() ?? '')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <PaginationBar table={table} />
    </div>
  )
}

// ── Page 5: Ping → Post → Lead Acceptance Funnel ──────────────────────────────

function AcceptanceFunnel({ rows, rejection }: { rows: Row[]; rejection: RejectionReasons | null }) {
  const m = kpi(rows)
  const steps = [
    { label: 'Pings',          value: m.pings },
    { label: 'Pings Accepted', value: m.pingsAccepted },
    { label: 'Posts',          value: m.posts },
    { label: 'Posts Accepted', value: m.postsAccepted },
    { label: 'Joined Leads',   value: m.leads },
  ]

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="grid">
        <KpiTile label="Total Pings" value={fmtK(m.pings)} />
        <KpiTile label="Ping Accept Rate" value={fmtPct(m.pingAcceptRate)} />
        <KpiTile label="Post Rate (Win Rate)" value={fmtPct(m.postRate)} />
        <KpiTile label="Post Accept Rate" value={fmtPct(m.postAcceptRate)} />
        <KpiTile label="HL Lead Accept Rate" value={fmtPct(m.hlLeadAcceptRate)} />
      </div>

      <div className="card">
        <h3>Funnel Conversion</h3>
        <table>
          <thead><tr><th>Stage</th><th>Count</th><th>% of Previous</th><th>% of Pings</th></tr></thead>
          <tbody>
            {steps.map((s, i) => (
              <tr key={s.label}>
                <td><strong>{s.label}</strong></td>
                <td>{fmtNum(s.value)}</td>
                <td>{i === 0 ? '—' : fmtPct(s.value / Math.max(steps[i - 1].value, 1))}</td>
                <td>{fmtPct(s.value / Math.max(m.pings, 1))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {rejection && (
        <div className="grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
          <div className="card">
            <h3>Top Ping Rejection Reasons</h3>
            <table>
              <thead><tr><th>Reason</th><th>Count</th></tr></thead>
              <tbody>
                {rejection.ping_reasons.slice(0, 10).map(r => (
                  <tr key={r.reason}><td>{r.reason || '(blank)'}</td><td>{fmtNum(r.count)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card">
            <h3>Top Post Rejection Reasons</h3>
            {rejection.post_reasons.length === 0
              ? <p style={{ color: '#6b7280', fontSize: 13 }}>No post rejections in selected period.</p>
              : <table>
                  <thead><tr><th>Reason</th><th>Count</th></tr></thead>
                  <tbody>
                    {rejection.post_reasons.slice(0, 10).map(r => (
                      <tr key={r.reason}><td>{r.reason || '(blank)'}</td><td>{fmtNum(r.count)}</td></tr>
                    ))}
                  </tbody>
                </table>
            }
          </div>
        </div>
      )}
    </div>
  )
}

// ── Page 6: Lead → Meeting → Close Downstream Funnel ─────────────────────────

function DownstreamFunnel({ rows }: { rows: Row[] }) {
  const m = kpi(rows)
  const steps = [
    { label: 'Leads',     value: m.leads },
    { label: 'Qualified', value: m.qualified },
    { label: 'Meetings',  value: m.meetings },
    { label: 'Listings',  value: m.listings },
    { label: 'Closes',    value: m.closes },
  ]

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="grid">
        <KpiTile label="Leads" value={fmtNum(m.leads)} />
        <KpiTile label="Qual Rate" value={fmtPct(m.qualificationRate)} />
        <KpiTile label="Lead-to-Meeting" value={fmtPct(m.leadToMeetingRate)} />
        <KpiTile label="1D Meeting Rate" value={fmtPct(m.oneDayRate)} />
        <KpiTile label="Listing Rate" value={fmtPct(m.listingRate)} />
        <KpiTile label="Close Rate" value={fmtPct(m.closeRate)} />
        <KpiTile label="Bad Lead Rate" value={fmtPct(m.badLeadRate)} warn={m.badLeadRate > 0.05} />
        <KpiTile label="Dup Rate" value={fmtPct(m.dupRate)} />
      </div>

      <div className="grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
        <div className="card">
          <h3>Funnel Conversion (from Leads)</h3>
          <table>
            <thead><tr><th>Stage</th><th>Count</th><th>% of Previous</th><th>% of Leads</th></tr></thead>
            <tbody>
              {steps.map((s, i) => (
                <tr key={s.label}>
                  <td><strong>{s.label}</strong></td>
                  <td>{fmtNum(s.value)}</td>
                  <td>{i === 0 ? '—' : fmtPct(s.value / Math.max(steps[i - 1].value, 1))}</td>
                  <td>{fmtPct(s.value / Math.max(m.leads, 1))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="card">
          <h3>Per-Stage Economics</h3>
          <table>
            <thead><tr><th>Stage</th><th>Count</th><th>CP-Stage (Spend)</th><th>RP-Stage (Int Rev)</th></tr></thead>
            <tbody>
              <tr><td>Qualified</td><td>{fmtNum(m.qualified)}</td><td>{fmt$(m.cpQualified)}</td><td>{fmt$(m.rpQualified)}</td></tr>
              <tr><td>Meeting</td><td>{fmtNum(m.meetings)}</td><td>{fmt$(m.cpMeeting)}</td><td>{fmt$(m.rpMeeting)}</td></tr>
              <tr><td>Listing</td><td>{fmtNum(m.listings)}</td><td>{fmt$(m.cpListing)}</td><td>{fmt$(m.rpListing)}</td></tr>
              <tr><td>Close</td><td>{fmtNum(m.closes)}</td><td>{fmt$(m.cpClose)}</td><td>{fmt$(m.rpClose)}</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

// ── Page 7: Campaign × Zip-Tier Cross-Tab ─────────────────────────────────────

function CampaignZip({ rows }: { rows: Row[] }) {
  const tiers = ['1', '2', '3', 'Unknown']
  const campaigns = [...new Set(rows.map(r => r.campaignId))].sort()

  return (
    <div className="card" style={{ overflowX: 'auto' }}>
      <h3>Campaign × Zip-Tier — Internal ROAS & Lead Count</h3>
      <p style={{ fontSize: 12, color: '#6b7280', margin: '0 0 12px' }}>
        Green = ROAS ≥ 130%. Red = below target. Counts = joined leads only.
      </p>
      <table>
        <thead>
          <tr>
            <th>Campaign</th>
            {tiers.map(t => <th key={t}>Tier {t}</th>)}
            <th>Total</th>
          </tr>
        </thead>
        <tbody>
          {campaigns.map(camp => {
            const campRows = rows.filter(r => r.campaignId === camp)
            const totalM = kpi(campRows)
            return (
              <tr key={camp}>
                <td><strong>{camp || 'Unknown'}</strong></td>
                {tiers.map(t => {
                  const cell = campRows.filter(r => r.zipTier === t)
                  if (cell.length === 0) return <td key={t} style={{ color: '#d1d5db' }}>—</td>
                  const m = kpi(cell)
                  const good = m.internalRoas >= 1.3
                  return (
                    <td key={t} style={{ background: m.leads > 0 ? (good ? '#f0fdf4' : '#fef2f2') : undefined }}>
                      <div className={m.leads > 0 ? (good ? 'ok' : 'danger') : ''}>{fmtPct(m.internalRoas)}</div>
                      <div style={{ fontSize: 11, color: '#6b7280' }}>{fmtNum(m.leads)} leads · {fmt$(m.spend)}</div>
                    </td>
                  )
                })}
                <td>
                  <div className={totalM.internalRoas >= 1.3 ? 'ok' : 'danger'}>{fmtPct(totalM.internalRoas)}</div>
                  <div style={{ fontSize: 11, color: '#6b7280' }}>{fmtNum(totalM.leads)} leads</div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ── Page 8: Predicted vs Actual RPL ───────────────────────────────────────────

function RplVariance() {
  return (
    <div className="card">
      <h3>Predicted vs Actual RPL</h3>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#92400e', background: '#fffbeb', border: '1px solid #fcd34d', borderRadius: 8, padding: '10px 14px', marginBottom: 12 }}>
        <AlertTriangle size={16} />
        <span style={{ fontSize: 13 }}><strong>Coming soon</strong> — requires ML model with model_version_id per ping (see engineering dependencies §10)</span>
      </div>
      <p style={{ color: '#6b7280', fontSize: 13 }}>
        This page will show: predicted RPL scatter vs actual RPL, MAPE metric, variance by zip tier / state / device,
        and model accuracy trend over time. The predicted-RPL ML model with version tracking is a v2 engineering dependency.
      </p>
      <p style={{ color: '#6b7280', fontSize: 13 }}>
        Current approach: average RPL per zip. No version_id is logged per ping yet.
      </p>
    </div>
  )
}

// ── Page 9: Compliance Exceptions ─────────────────────────────────────────────

function CompliancePage({ exceptions, filters }: { exceptions: ComplianceException[]; filters: Filters }) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'date', desc: true }])

  const filtered = useMemo(() => exceptions.filter(e => {
    if (filters.dateFrom && e.date < filters.dateFrom) return false
    if (filters.dateTo   && e.date > filters.dateTo)   return false
    if (filters.source   && !e.source_name.toLowerCase().includes(filters.source.toLowerCase())) return false
    if (filters.publisher && !e.publisher_id.toLowerCase().includes(filters.publisher.toLowerCase())) return false
    return true
  }), [exceptions, filters])

  const tfMissing   = filtered.filter(e => e.issue === 'missing_trusted_form').length
  const tcpaMissing = filtered.filter(e => e.issue === 'missing_tcpa_text').length
  const totalLeads  = filtered.length
  const pctCoverage = totalLeads === 0 ? 1 : (totalLeads - tfMissing) / totalLeads

  const cols: ColumnDef<ComplianceException>[] = [
    { accessorKey: 'date', header: 'Date' },
    { accessorKey: 'source_name', header: 'Source' },
    { accessorKey: 'publisher_id', header: 'Publisher' },
    { accessorKey: 'issue', header: 'Issue', cell: c => (
      <span className="danger">{(c.getValue() as string).replace('_', ' ')}</span>
    )},
    { accessorKey: 'furthest_stage', header: 'Stage' },
    { accessorKey: 'utm_content', header: 'Token' },
  ]

  const table = useReactTable({
    data: filtered, columns: cols,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    initialState: { pagination: { pageSize: 50 } },
  })

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="grid">
        <KpiTile label="TrustedForm Missing" value={fmtNum(tfMissing)} warn={tfMissing > 0} target="Target: 0" />
        <KpiTile label="TCPA Text Missing" value={fmtNum(tcpaMissing)} warn={tcpaMissing > 0} target="Target: 0" />
        <KpiTile label="Coverage" value={fmtPct(pctCoverage)} warn={pctCoverage < 1} target="Target: 100%" />
        <KpiTile label="Total Exceptions" value={fmtNum(filtered.length)} warn={filtered.length > 0} />
      </div>
      {filtered.length === 0
        ? <div className="card" style={{ display: 'flex', gap: 8, alignItems: 'center', color: '#047857' }}>
            <CheckCircle size={18} /><span>No compliance exceptions in selected period.</span>
          </div>
        : <div className="card" style={{ overflowX: 'auto' }}>
            <h3>Exceptions ({fmtNum(filtered.length)} total)</h3>
            <table>
              <thead>{table.getHeaderGroups().map(hg => (
                <tr key={hg.id}>{hg.headers.map(h => (
                  <th key={h.id} style={{ cursor: 'pointer' }} onClick={h.column.getToggleSortingHandler()}>
                    {flexRender(h.column.columnDef.header, h.getContext())}
                    {h.column.getIsSorted() === 'asc' ? ' ↑' : h.column.getIsSorted() === 'desc' ? ' ↓' : ''}
                  </th>
                ))}</tr>
              ))}</thead>
              <tbody>{table.getRowModel().rows.map(r => (
                <tr key={r.id}>{r.getVisibleCells().map(c => (
                  <td key={c.id}>{c.column.columnDef.cell ? flexRender(c.column.columnDef.cell, c.getContext()) : String(c.getValue() ?? '')}</td>
                ))}</tr>
              ))}</tbody>
            </table>
            <PaginationBar table={table} />
          </div>
      }
    </div>
  )
}

// ── Page 10: Key Trends ────────────────────────────────────────────────────────

function Trends({ rows }: { rows: Row[] }) {
  // Aggregate by week (rows are already pre-filtered by the global filter bar)
  const weeklyData = useMemo(() => {
    const byWeek = new Map<string, Row[]>()
    rows.forEach(r => {
        const d = parseISO(r.date)
        const mon = subDays(d, d.getDay() === 0 ? 6 : d.getDay() - 1)
        const wk = format(mon, 'MM/dd')
        byWeek.set(wk, [...(byWeek.get(wk) ?? []), r])
      })
    return [...byWeek.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([week, rs]) => {
        const m = kpi(rs)
        return {
          week,
          leads: m.leads,
          spend: Math.round(m.spend),
          internalRevenue: Math.round(m.internalRevenue),
          clientRevenue: Math.round(m.clientRevenue),
          internalRoas: parseFloat((m.internalRoas * 100).toFixed(1)),
          cpl: parseFloat(m.cpl.toFixed(2)),
          internalRpl: parseFloat(m.internalRpl.toFixed(2)),
          pings: m.pings,
          pingsAccepted: m.pingsAccepted,
          pingAcceptRate: parseFloat((m.pingAcceptRate * 100).toFixed(1)),
          badLeadRate: parseFloat((m.badLeadRate * 100).toFixed(2)),
          qualRate: parseFloat((m.qualificationRate * 100).toFixed(2)),
          l2mRate: parseFloat((m.leadToMeetingRate * 100).toFixed(2)),
          oneDayRate: parseFloat((m.oneDayRate * 100).toFixed(2)),
        }
      })
  }, [rows])

  const chartProps = { data: weeklyData, margin: { top: 5, right: 10, left: 0, bottom: 0 } }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <div className="grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
        <div className="card">
          <h4 style={{ margin: '0 0 10px' }}>Leads & Internal Revenue by Week</h4>
          <ResponsiveContainer width="100%" height={200}>
            <ComposedChart {...chartProps}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="week" tick={{ fontSize: 11 }} />
              <YAxis yAxisId="l" tick={{ fontSize: 11 }} />
              <YAxis yAxisId="r" orientation="right" tickFormatter={v => `$${v}`} tick={{ fontSize: 11 }} />
              <Tooltip />
              <Legend />
              <Bar yAxisId="l" dataKey="leads" fill="#3b82f6" name="Leads" />
              <Line yAxisId="r" type="monotone" dataKey="internalRevenue" stroke="#f97316" strokeWidth={2} name="Int Revenue ($)" dot={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>

        <div className="card">
          <h4 style={{ margin: '0 0 10px' }}>Internal ROAS & CPL by Week</h4>
          <ResponsiveContainer width="100%" height={200}>
            <ComposedChart {...chartProps}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="week" tick={{ fontSize: 11 }} />
              <YAxis yAxisId="l" tick={{ fontSize: 11 }} unit="%" />
              <YAxis yAxisId="r" orientation="right" tickFormatter={v => `$${v}`} tick={{ fontSize: 11 }} />
              <Tooltip />
              <Legend />
              <Line yAxisId="l" type="monotone" dataKey="internalRoas" stroke="#10b981" strokeWidth={2} name="Int ROAS (%)" dot={false} />
              <Line yAxisId="r" type="monotone" dataKey="cpl" stroke="#ef4444" strokeWidth={2} name="CPL ($)" dot={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>

        <div className="card">
          <h4 style={{ margin: '0 0 10px' }}>Pings & Ping Acceptance Rate</h4>
          <ResponsiveContainer width="100%" height={200}>
            <ComposedChart {...chartProps}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="week" tick={{ fontSize: 11 }} />
              <YAxis yAxisId="l" tick={{ fontSize: 11 }} />
              <YAxis yAxisId="r" orientation="right" tick={{ fontSize: 11 }} unit="%" />
              <Tooltip />
              <Legend />
              <Bar yAxisId="l" dataKey="pings" fill="#8b5cf6" name="Pings" />
              <Line yAxisId="r" type="monotone" dataKey="pingAcceptRate" stroke="#f59e0b" strokeWidth={2} name="Ping Accept %" dot={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>

        <div className="card">
          <h4 style={{ margin: '0 0 10px' }}>Lead Quality Rates</h4>
          <ResponsiveContainer width="100%" height={200}>
            <LineChart {...chartProps}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="week" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} unit="%" />
              <Tooltip />
              <Legend />
              <Line type="monotone" dataKey="qualRate" stroke="#10b981" strokeWidth={2} name="Qual Rate %" dot={false} />
              <Line type="monotone" dataKey="l2mRate" stroke="#3b82f6" strokeWidth={2} name="L2M Rate %" dot={false} />
              <Line type="monotone" dataKey="badLeadRate" stroke="#ef4444" strokeWidth={2} name="Bad Lead %" dot={false} />
              <Line type="monotone" dataKey="oneDayRate" stroke="#f59e0b" strokeWidth={2} name="1D Meeting %" dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="card" style={{ overflowX: 'auto' }}>
        <h4 style={{ margin: '0 0 10px' }}>Weekly Summary Table</h4>
        <table>
          <thead>
            <tr>
              <th>Week</th><th>Pings</th><th>Leads</th><th>Spend</th>
              <th>Int Revenue</th><th>Int ROAS</th><th>CPL</th>
              <th>Qual %</th><th>L2M %</th><th>1D Mtg %</th><th>Bad %</th>
            </tr>
          </thead>
          <tbody>
            {weeklyData.map(w => (
              <tr key={w.week}>
                <td>{w.week}</td>
                <td>{fmtK(w.pings)}</td>
                <td>{fmtNum(w.leads)}</td>
                <td>{fmt$(w.spend)}</td>
                <td>{fmt$(w.internalRevenue)}</td>
                <td className={w.internalRoas < 130 && w.leads > 0 ? 'danger' : w.leads > 0 ? 'ok' : ''}>{w.leads > 0 ? `${w.internalRoas}%` : '—'}</td>
                <td>{w.leads > 0 ? fmt$(w.cpl) : '—'}</td>
                <td>{w.leads > 0 ? `${w.qualRate}%` : '—'}</td>
                <td>{w.leads > 0 ? `${w.l2mRate}%` : '—'}</td>
                <td>{w.leads > 0 ? `${w.oneDayRate}%` : '—'}</td>
                <td className={w.badLeadRate > 5 ? 'danger' : ''}>{w.leads > 0 ? `${w.badLeadRate}%` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ── Shared components ─────────────────────────────────────────────────────────

function KpiTile({ label, value, warn, target }: { label: string; value: string; warn?: boolean; target?: string }) {
  return (
    <div className="card" style={{ borderLeft: warn ? '3px solid #b91c1c' : '3px solid #1f3a8a' }}>
      <span style={{ fontSize: 12, color: '#6b7280' }}>{label}</span>
      <strong className={warn ? 'danger' : ''} style={{ fontSize: 22, display: 'block', marginTop: 4 }}>{value}</strong>
      {target && <span style={{ fontSize: 11, color: '#9ca3af' }}>{target}</span>}
    </div>
  )
}

function FunnelSteps({ steps }: { steps: [string, number][] }) {
  const max = steps[0]?.[1] ?? 1
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {steps.map(([label, value], i) => (
        <div key={label} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{ width: `${Math.max((value / Math.max(max, 1)) * 100, 2)}%`, background: `hsl(${220 - i * 25},70%,${50 + i * 5}%)`, height: 20, borderRadius: 4, minWidth: 4 }} />
          <span style={{ fontSize: 12, whiteSpace: 'nowrap' }}>{label}: <strong>{fmtNum(value)}</strong></span>
        </div>
      ))}
    </div>
  )
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function PaginationBar({ table }: { table: any }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 12, fontSize: 13 }}>
      <button className="btn ghost" style={{ padding: '4px 8px', height: 30 }}
        onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()}>
        <ChevronLeft size={14} />
      </button>
      <span>
        Page {table.getState().pagination.pageIndex + 1} of {table.getPageCount()}
      </span>
      <button className="btn ghost" style={{ padding: '4px 8px', height: 30 }}
        onClick={() => table.nextPage()} disabled={!table.getCanNextPage()}>
        <ChevronRight size={14} />
      </button>
      <select style={{ height: 30, border: '1px solid #d1d5db', borderRadius: 6, padding: '0 6px' }}
        value={table.getState().pagination.pageSize}
        onChange={e => table.setPageSize(Number(e.target.value))}>
        {[50, 100, 250].map(s => <option key={s} value={s}>{s} rows</option>)}
      </select>
    </div>
  )
}

export default App
