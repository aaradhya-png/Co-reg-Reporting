import { useEffect, useMemo, useState } from 'react'
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { format, parseISO, subDays, startOfMonth } from 'date-fns'
import {
  flexRender, getCoreRowModel, getPaginationRowModel,
  getSortedRowModel, useReactTable,
} from '@tanstack/react-table'
import type { ColumnDef, SortingState } from '@tanstack/react-table'
import {
  RefreshCw, AlertTriangle, CheckCircle, ChevronLeft, ChevronRight,
  Activity, BarChart2, Users, Layers, ShieldCheck, TrendingUp,
} from 'lucide-react'
import {
  Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  ComposedChart, Bar, Legend, AreaChart, Area,
} from 'recharts'

// ── Types ──────────────────────────────────────────────────────────────────────

type Row = {
  date: string
  sourceId: number
  sourceName: string
  publisherId: string
  campaignId: string
  zipTier: string
  state: string
  device: string
  userType: string
  pings: number; pingsAccepted: number; posts: number; postsAccepted: number
  leads: number; spend: number; clientRevenue: number
  qualified: number; meetings: number; oneDayMeetings: number
  listings: number; closes: number; badLeads: number; duplicates: number
  trustedFormMissing: number; tcpaMissing: number
}

type SegRow = {
  value: string
  pings: number; pingsAccepted: number
  leads: number; spend: number; clientRevenue: number
  qualified: number; meetings: number; oneDayMeetings: number
  listings: number; closes: number; badLeads: number; duplicates: number
}

// Flat per-day segment record from segments_daily.json
type DailySeg = {
  date: string; dim: string; value: string
  pings: number; pingsAccepted: number
  leads: number; spend: number; clientRevenue: number
  qualified: number; meetings: number; oneDayMeetings: number
  listings: number; closes: number; badLeads: number; duplicates: number
}

type Filters = {
  dateFrom: string; dateTo: string
  source: string; publisher: string
  zipTier: string; state: string; device: string; userType: string
}

type ComplianceException = {
  lead_id: string; utm_content: string; date: string
  source_id: string; source_name: string; publisher_id: string
  issue: string; furthest_stage: string
}

type JoinDiagnostic = {
  overall: {
    total_revenue_leads: number; total_posts_accepted: number
    matched: number; match_rate: number; pct_of_all_revenue_leads: number
  }
  daily: { date: string; matched: number; total: number; rate: number }[]
}

type RejectionReasons = {
  ping_reasons: { reason: string; count: number }[]
  post_reasons: { reason: string; count: number }[]
}

const REV_SHARE = 0.8

// ── Formatters ─────────────────────────────────────────────────────────────────
const fmt$   = (n: number) => n === 0 ? '$0' : `$${Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(n)}`
const fmt$d  = (n: number) => `$${Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)}`
const fmtPct = (n: number) => isFinite(n) && !isNaN(n) ? `${(n * 100).toFixed(1)}%` : '—'
const fmtNum = (n: number) => Intl.NumberFormat('en-US').format(n)
const fmtK   = (n: number) => n >= 1_000_000 ? `${(n/1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n/1_000).toFixed(1)}K` : `${n}`

// ── KPI engine ─────────────────────────────────────────────────────────────────
const kpi = (rows: Row[], revShare = REV_SHARE) => {
  const z = { pings:0,pingsAccepted:0,posts:0,postsAccepted:0,leads:0,spend:0,clientRevenue:0,
               qualified:0,meetings:0,oneDayMeetings:0,listings:0,closes:0,badLeads:0,duplicates:0,
               trustedFormMissing:0,tcpaMissing:0 }
  const a = rows.reduce((acc, r) => {
    acc.pings+=r.pings; acc.pingsAccepted+=r.pingsAccepted
    acc.posts+=r.posts; acc.postsAccepted+=r.postsAccepted
    acc.leads+=r.leads; acc.spend+=r.spend; acc.clientRevenue+=r.clientRevenue
    acc.qualified+=r.qualified; acc.meetings+=r.meetings; acc.oneDayMeetings+=r.oneDayMeetings
    acc.listings+=r.listings; acc.closes+=r.closes
    acc.badLeads+=r.badLeads; acc.duplicates+=r.duplicates
    acc.trustedFormMissing+=r.trustedFormMissing; acc.tcpaMissing+=r.tcpaMissing
    return acc
  }, {...z})

  const ir = a.clientRevenue * revShare
  const L  = Math.max(a.leads,1), S=Math.max(a.spend,0.001)
  const Q  = Math.max(a.qualified,1), M=Math.max(a.meetings,1)
  const Li = Math.max(a.listings,1),  C=Math.max(a.closes,1)

  return {
    ...a, internalRevenue:ir,
    clientRoas:      a.clientRevenue/S,
    internalRoas:    ir/S,
    profit:          ir-a.spend,
    profitMargin:    a.spend>0 ? (ir-a.spend)/ir : 0,
    cpl:             a.spend/L, clientRpl:a.clientRevenue/L, internalRpl:ir/L,
    pingAcceptRate:  a.pingsAccepted/Math.max(a.pings,1),
    postRate:        a.posts/Math.max(a.pingsAccepted,1),
    postAcceptRate:  a.postsAccepted/Math.max(a.posts,1),
    hlLeadAcceptRate:a.leads/Math.max(a.postsAccepted,1),
    qualificationRate:a.qualified/L, leadToMeetingRate:a.meetings/L,
    qualToMeetingRate:a.meetings/Q,  oneDayRate:a.oneDayMeetings/L,
    listingRate:a.listings/L,        closeRate:a.closes/L,
    badLeadRate:a.badLeads/L,        dupRate:a.duplicates/L,
    cpQualified:a.spend/Q,  rpQualified:ir/Q,
    cpMeeting:  a.spend/M,  rpMeeting:  ir/M,
    cpListing:  a.spend/Li, rpListing:  ir/Li,
    cpClose:    a.spend/C,  rpClose:    ir/C,
  }
}

const segKpi = (s: SegRow, revShare = REV_SHARE) => {
  const ir = s.clientRevenue * revShare
  const L  = Math.max(s.leads,1), S=Math.max(s.spend,0.001)
  return {
    ...s, internalRevenue:ir,
    internalRoas:    ir/S,
    cpl:             s.spend/L,  internalRpl:ir/L,
    pingAcceptRate:  s.pingsAccepted/Math.max(s.pings,1),
    qualificationRate:s.qualified/L,
    leadToMeetingRate:s.meetings/L,
    oneDayRate:      s.oneDayMeetings/L,
    badLeadRate:     s.badLeads/L,
    dupRate:         s.duplicates/L,
  }
}

// ── Nav ────────────────────────────────────────────────────────────────────────
const NAV = [
  { section: 'Diagnostics' },
  { label: 'Join Health',          path: '/join-health',       icon: <Activity size={14}/> },
  { section: 'Performance' },
  { label: 'Channel Overview',     path: '/overview',          icon: <BarChart2 size={14}/> },
  { label: 'Source Scorecard',     path: '/sources',           icon: <Users size={14}/> },
  { label: 'Publisher Scorecard',  path: '/publishers',        icon: <Users size={14}/> },
  { label: 'Campaign Scorecard',   path: '/campaigns',         icon: <BarChart2 size={14}/> },
  { section: 'Funnels' },
  { label: 'Ping → Lead Funnel',   path: '/acceptance-funnel', icon: <TrendingUp size={14}/> },
  { label: 'Lead → Close Funnel',  path: '/downstream-funnel', icon: <TrendingUp size={14}/> },
  { section: 'Segments' },
  { label: 'Segment Analysis',     path: '/segments',          icon: <Layers size={14}/> },
  { label: 'Campaign × Zip Tier',  path: '/campaign-zip',      icon: <Layers size={14}/> },
  { section: 'Quality & Trends' },
  { label: 'Compliance',           path: '/compliance',        icon: <ShieldCheck size={14}/> },
  { label: 'Key Trends',           path: '/trends',            icon: <BarChart2 size={14}/> },
]

// ── App ────────────────────────────────────────────────────────────────────────
export default function App() {
  const [rows, setRows]               = useState<Row[]>([])
  const [segmentsDaily, setSegsDaily] = useState<DailySeg[]>([])
  const [joinDiag, setJoinDiag]       = useState<JoinDiagnostic | null>(null)
  const [compliance, setCompliance]   = useState<ComplianceException[]>([])
  const [rejection, setRejection]     = useState<RejectionReasons | null>(null)
  const [loading, setLoading]       = useState(true)
  const [updatedAt, setUpdatedAt]   = useState(new Date())

  const today    = format(new Date(), 'yyyy-MM-dd')
  const mtdStart = format(startOfMonth(new Date()), 'yyyy-MM-dd')

  const [filters, setFilters] = useState<Filters>({
    dateFrom: mtdStart, dateTo: today,
    source:'', publisher:'', zipTier:'', state:'', device:'', userType:'',
  })

  const location = useLocation()
  const navigate = useNavigate()
  const savedViews = useMemo(
    () => JSON.parse(localStorage.getItem('coreg.savedViews') ?? '[]') as {name:string;filters:Filters}[],
    [location.pathname],
  )

  const loadData = () => {
    setLoading(true)
    Promise.all([
      fetch('/data/rollup.json').then(r=>r.json()),
      fetch('/data/join_diagnostic.json').then(r=>r.json()),
      fetch('/data/compliance_exceptions.json').then(r=>r.json()),
      fetch('/data/rejection_reasons.json').then(r=>r.json()),
      fetch('/data/segments_daily.json').then(r=>r.json()),
    ]).then(([rollup, diag, comp, rej, segs]) => {
      setRows(rollup); setJoinDiag(diag); setCompliance(comp)
      setRejection(rej); setSegsDaily(segs)
      setUpdatedAt(new Date()); setLoading(false)
    }).catch(()=>setLoading(false))
  }
  useEffect(()=>{ loadData() }, [])

  const filtered = useMemo(()=> rows.filter(r => {
    if (filters.dateFrom && r.date < filters.dateFrom) return false
    if (filters.dateTo   && r.date > filters.dateTo)   return false
    if (filters.source   && !r.sourceName.toLowerCase().includes(filters.source.toLowerCase())) return false
    if (filters.publisher && !r.publisherId.toLowerCase().includes(filters.publisher.toLowerCase())) return false
    return true
  }), [rows, filters])

  const totals   = useMemo(()=>kpi(filtered), [filtered])
  const joinRate = joinDiag?.overall.match_rate ?? 0

  if (loading) return (
    <div style={{display:'flex',alignItems:'center',justifyContent:'center',height:'100vh',flexDirection:'column',gap:12}}>
      <RefreshCw size={28} className="spin" style={{color:'var(--accent)'}}/>
      <p style={{color:'var(--text-muted)',fontSize:14}}>Loading dashboard data…</p>
    </div>
  )

  return (
    <div className="app-shell">
      {/* Sidebar */}
      <aside className="sidebar">
        <div className="sidebar-brand">
          <div style={{width:28,height:28,background:'var(--accent)',borderRadius:6,display:'flex',alignItems:'center',justifyContent:'center'}}>
            <BarChart2 size={15} color="white"/>
          </div>
          <h1>Co-Reg Ops</h1>
        </div>

        <div className={`sidebar-badge ${joinRate>=0.9?'badge green':'badge red'}`}>
          {joinRate>=0.9?'✓':'⚠'} Join {fmtPct(joinRate)}
        </div>

        {NAV.map((item, i) =>
          'section' in item
            ? <div key={i} className="sidebar-section">{item.section}</div>
            : <NavLink key={item.path} className={({isActive})=>isActive?'active nav':'nav'} to={item.path!}>
                {item.icon}{item.label}
              </NavLink>
        )}
      </aside>

      {/* Main */}
      <main className="content">
        <div className="page-header">
          <div>
            <h2>Affiliate Co-Reg Reporting</h2>
            <div className="subtitle">Last refreshed {format(updatedAt,'PPpp')} · Financial & funnel metrics = joined leads only</div>
          </div>
          <button className="btn" onClick={loadData} style={{height:36}}>
            <RefreshCw size={14}/> Refresh
          </button>
        </div>

        {/* Filter bar */}
        <div className="filters">
          <div className="filter-group">
            <span className="filter-label">From</span>
            <input type="date" value={filters.dateFrom} onChange={e=>setFilters(f=>({...f,dateFrom:e.target.value}))}/>
          </div>
          <div className="filter-group">
            <span className="filter-label">To</span>
            <input type="date" value={filters.dateTo} onChange={e=>setFilters(f=>({...f,dateTo:e.target.value}))}/>
          </div>
          <div className="filter-group">
            <span className="filter-label">Source</span>
            <input placeholder="All sources" value={filters.source} onChange={e=>setFilters(f=>({...f,source:e.target.value}))}/>
          </div>
          <div className="filter-group">
            <span className="filter-label">Publisher</span>
            <input placeholder="All publishers" value={filters.publisher} onChange={e=>setFilters(f=>({...f,publisher:e.target.value}))}/>
          </div>
          <div className="filter-group">
            <span className="filter-label">State</span>
            <input placeholder="e.g. CA" value={filters.state} style={{width:72}} onChange={e=>setFilters(f=>({...f,state:e.target.value.toUpperCase()}))}/>
          </div>
          <button className="btn ghost" onClick={()=>setFilters({dateFrom:mtdStart,dateTo:today,source:'',publisher:'',zipTier:'',state:'',device:'',userType:''})}>
            Reset
          </button>
          <button className="btn ghost" onClick={()=>{
            const name=prompt('View name'); if(!name) return
            const v=JSON.parse(localStorage.getItem('coreg.savedViews')?? '[]')
            localStorage.setItem('coreg.savedViews',JSON.stringify([...v,{name,filters}]))
            navigate(location.pathname)
          }}>Save view</button>
          <select style={{height:32,border:'1px solid var(--border)',borderRadius:'var(--radius-sm)',padding:'0 8px',background:'var(--bg)',fontSize:13}} onChange={e=>{
            const v=savedViews.find(x=>x.name===e.target.value)
            if(v) setFilters(v.filters)
          }}>
            <option>Load saved view</option>
            {savedViews.map(v=><option key={v.name}>{v.name}</option>)}
          </select>
        </div>

        <Routes>
          <Route path="/" element={<Navigate to="/join-health" replace/>}/>
          <Route path="/join-health"       element={<JoinHealth diag={joinDiag}/>}/>
          <Route path="/overview"          element={<Overview totals={totals}/>}/>
          <Route path="/sources"           element={<Scorecard title="Source Scorecard" rows={filtered} group="sourceName"/>}/>
          <Route path="/publishers"        element={<Scorecard title="Publisher Scorecard" rows={filtered} group="publisherId"/>}/>
          <Route path="/campaigns"         element={<CampaignScorecard rows={filtered}/>}/>
          <Route path="/acceptance-funnel" element={<AcceptanceFunnel rows={filtered} rejection={rejection}/>}/>
          <Route path="/downstream-funnel" element={<DownstreamFunnel rows={filtered}/>}/>
          <Route path="/segments"          element={<SegmentAnalysis rows={filtered} segmentsDaily={segmentsDaily} dateFrom={filters.dateFrom} dateTo={filters.dateTo}/>}/>
          <Route path="/campaign-zip"      element={<CampaignZip rows={filtered}/>}/>
          <Route path="/compliance"        element={<CompliancePage exceptions={compliance} filters={filters}/>}/>
          <Route path="/trends"            element={<Trends rows={filtered}/>}/>
        </Routes>
      </main>
    </div>
  )
}

// ── Shared: KPI tile ───────────────────────────────────────────────────────────
function Tile({label,value,target,variant='neutral'}:{label:string;value:string;target?:string;variant?:'warn'|'good'|'neutral'}) {
  return (
    <div className={`kpi-tile ${variant}`}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {target && <div className="kpi-target">{target}</div>}
    </div>
  )
}

// ── Shared: Funnel bar ─────────────────────────────────────────────────────────
function FunnelBars({steps}:{steps:[string,number][]}) {
  const max = Math.max(steps[0]?.[1]??1, 1)
  const colors = ['#3B82F6','#6366F1','#8B5CF6','#A78BFA','#C4B5FD']
  return (
    <div style={{display:'flex',flexDirection:'column',gap:8}}>
      {steps.map(([label,value],i)=>(
        <div key={label} style={{display:'flex',alignItems:'center',gap:10}}>
          <div style={{width:110,fontSize:12,color:'var(--text-muted)',textAlign:'right',flexShrink:0}}>{label}</div>
          <div style={{flex:1,height:22,background:'#F3F4F6',borderRadius:4,overflow:'hidden'}}>
            <div style={{width:`${Math.max((value/max)*100,0.5)}%`,height:'100%',background:colors[i%colors.length],borderRadius:4,transition:'width 0.4s'}}/>
          </div>
          <div style={{width:70,fontSize:12,fontWeight:600}}>{fmtNum(value)}</div>
          {i>0 && <div style={{width:44,fontSize:11,color:'var(--text-muted)'}}>{fmtPct(value/Math.max(steps[i-1][1],1))}</div>}
        </div>
      ))}
    </div>
  )
}

// ── Shared: Pagination ─────────────────────────────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function Pagination({table}:{table:any}) {
  return (
    <div className="pagination">
      <button className="btn ghost" style={{padding:'4px 8px',height:28}} onClick={()=>table.previousPage()} disabled={!table.getCanPreviousPage()}>
        <ChevronLeft size={13}/>
      </button>
      <span>Page {table.getState().pagination.pageIndex+1} of {table.getPageCount()}</span>
      <button className="btn ghost" style={{padding:'4px 8px',height:28}} onClick={()=>table.nextPage()} disabled={!table.getCanNextPage()}>
        <ChevronRight size={13}/>
      </button>
      <select style={{height:28,border:'1px solid var(--border)',borderRadius:6,padding:'0 6px',fontSize:12,background:'var(--bg)'}}
        value={table.getState().pagination.pageSize} onChange={e=>table.setPageSize(Number(e.target.value))}>
        {[50,100,250].map(s=><option key={s} value={s}>{s} / page</option>)}
      </select>
    </div>
  )
}

// ── Page 0: Join Health ────────────────────────────────────────────────────────
function JoinHealth({diag}:{diag:JoinDiagnostic|null}) {
  if(!diag) return <div className="card"><p>Loading…</p></div>
  const {overall,daily} = diag
  const good = overall.match_rate >= 0.9
  const last30 = daily.slice(-30)
  return (
    <div className="page-stack">
      <div className="info-banner">
        <strong>How join rate is calculated:</strong> Of the {fmtNum(overall.total_posts_accepted)} pings where HomeLight accepted the full post,{' '}
        {fmtNum(overall.matched)} ({fmtPct(overall.match_rate)}) are traceable in revenue_leads_plus.
        All financial and funnel metrics use only these joined leads.
      </div>
      <div className="grid">
        <Tile label="Join Match Rate" value={fmtPct(overall.match_rate)} target="Target ≥ 90%" variant={good?'good':'warn'}/>
        <Tile label="Joined Leads"    value={fmtNum(overall.matched)}/>
        <Tile label="Posts Accepted"  value={fmtNum(overall.total_posts_accepted)}/>
        <Tile label="Missing Leads"   value={fmtNum(overall.total_posts_accepted-overall.matched)} variant={(overall.total_posts_accepted-overall.matched)>0?'warn':'good'}/>
      </div>
      <div className="card">
        <h3>Daily Join Rate — last 30 days</h3>
        <ResponsiveContainer width="100%" height={200}>
          <AreaChart data={last30} margin={{top:4,right:8,left:0,bottom:0}}>
            <defs>
              <linearGradient id="jrGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#3B82F6" stopOpacity={0.15}/>
                <stop offset="95%" stopColor="#3B82F6" stopOpacity={0}/>
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke="#F3F4F6"/>
            <XAxis dataKey="date" tick={{fontSize:11}} tickFormatter={d=>d.slice(5)}/>
            <YAxis tickFormatter={v=>fmtPct(v)} domain={[0,1]} tick={{fontSize:11}} width={44}/>
            <Tooltip formatter={(v)=>fmtPct(Number(v))} labelStyle={{fontSize:12}}/>
            <Area type="monotone" dataKey="rate" stroke="#3B82F6" fill="url(#jrGrad)" strokeWidth={2} dot={false}/>
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}

// ── Page 1: Channel Overview ───────────────────────────────────────────────────
function Overview({totals}:{totals:ReturnType<typeof kpi>;rows?:Row[]}) {
  const good = totals.internalRoas>=1.3
  const summary = [
    `MTD internal ROAS is ${fmtPct(totals.internalRoas)} on ${fmt$(totals.spend)} spend`,
    `and ${fmt$(totals.internalRevenue)} internal revenue across ${fmtNum(totals.leads)} joined leads.`,
    `1D meeting rate: ${fmtPct(totals.oneDayRate)}.`,
    `Qualification rate: ${fmtPct(totals.qualificationRate)}.`,
    `Bad lead rate: ${fmtPct(totals.badLeadRate)}.`,
    `Ping acceptance: ${fmtPct(totals.pingAcceptRate)} (${fmtK(totals.pings)} pings → ${fmtK(totals.pingsAccepted)} accepted).`,
    good ? 'Internal ROAS is on target.' : 'Internal ROAS is BELOW the 130% target — review underperforming sources.',
  ].join(' ')

  return (
    <div className="page-stack">
      <div className="grid">
        <Tile label="Internal ROAS"    value={fmtPct(totals.internalRoas)}     target="Target ≥ 130%" variant={good?'good':'warn'}/>
        <Tile label="Internal Revenue" value={fmt$(totals.internalRevenue)}/>
        <Tile label="Client Revenue"   value={fmt$(totals.clientRevenue)}/>
        <Tile label="Spend"            value={fmt$(totals.spend)}/>
        <Tile label="Joined Leads"     value={fmtNum(totals.leads)}/>
        <Tile label="Internal RPL"     value={fmt$d(totals.internalRpl)}/>
        <Tile label="CPL"              value={fmt$d(totals.cpl)}/>
        <Tile label="1D Meeting Rate"  value={fmtPct(totals.oneDayRate)}/>
        <Tile label="Qualification Rate" value={fmtPct(totals.qualificationRate)}/>
        <Tile label="Lead-to-Meeting"  value={fmtPct(totals.leadToMeetingRate)}/>
        <Tile label="Bad Lead Rate"    value={fmtPct(totals.badLeadRate)}     variant={totals.badLeadRate>0.05?'warn':'neutral'}/>
        <Tile label="Ping Accept Rate" value={fmtPct(totals.pingAcceptRate)}/>
      </div>

      <div className="three-col">
        <div className="card">
          <h4>Ping Funnel</h4>
          <FunnelBars steps={[
            ['Pings',          totals.pings],
            ['Pings Accepted', totals.pingsAccepted],
            ['Posts',          totals.posts],
            ['Posts Accepted', totals.postsAccepted],
            ['Joined Leads',   totals.leads],
          ]}/>
        </div>
        <div className="card">
          <h4>Lead Funnel</h4>
          <FunnelBars steps={[
            ['Leads',     totals.leads],
            ['Qualified', totals.qualified],
            ['Meetings',  totals.meetings],
            ['Listings',  totals.listings],
            ['Closes',    totals.closes],
          ]}/>
        </div>
        <div className="card">
          <h4>Per-Stage Economics</h4>
          <table><tbody>
            {([['CP-Qualified',fmt$(totals.cpQualified)],['RP-Qualified',fmt$(totals.rpQualified)],
               ['CP-Meeting',fmt$(totals.cpMeeting)],['RP-Meeting',fmt$(totals.rpMeeting)],
               ['CP-Listing',fmt$(totals.cpListing)],['CP-Close',fmt$(totals.cpClose)]] as [string,string][]).map(([k,v])=>(
              <tr key={k}><td style={{color:'var(--text-muted)',fontSize:12}}>{k}</td><td style={{fontWeight:600}}>{v}</td></tr>
            ))}
          </tbody></table>
        </div>
      </div>

      <div className="card">
        <h3>Weekly Summary</h3>
        <p style={{lineHeight:1.7,color:'var(--text-muted)',fontSize:13}}>{summary}</p>
      </div>
    </div>
  )
}

// ── Pages 2/3: Scorecards ──────────────────────────────────────────────────────
function aggregateBy(rows: Row[], key: keyof Row) {
  const map = new Map<string,Row[]>()
  rows.forEach(r=>{ const k=String(r[key]); map.set(k,[...(map.get(k)??[]),r]) })
  return [...map.entries()].map(([id,set])=>({id,...kpi(set)}))
}
type SR = ReturnType<typeof aggregateBy>[number]

function Scorecard({title,rows,group}:{title:string;rows:Row[];group:keyof Row}) {
  const [sorting,setSorting] = useState<SortingState>([{id:'leads',desc:true}])
  const data = useMemo(()=>aggregateBy(rows,group),[rows,group])

  const cols = useMemo<ColumnDef<SR>[]>(()=>[
    {accessorKey:'id',         header:group==='sourceName'?'Source':'Publisher', size:160},
    {accessorKey:'pings',      header:'Pings',      cell:c=>fmtK(c.getValue() as number)},
    {accessorKey:'pingsAccepted',header:'Ping Acc', cell:c=>fmtK(c.getValue() as number)},
    {accessorKey:'pingAcceptRate',header:'Ping %',  cell:c=>fmtPct(c.getValue() as number)},
    {accessorKey:'posts',      header:'Posts',      cell:c=>fmtK(c.getValue() as number)},
    {accessorKey:'leads',      header:'Leads',      cell:c=>fmtNum(c.getValue() as number)},
    {accessorKey:'spend',      header:'Spend',      cell:c=>fmt$(c.getValue() as number)},
    {accessorKey:'clientRevenue',header:'Client Rev',cell:c=>fmt$(c.getValue() as number)},
    {accessorKey:'internalRevenue',header:'Int Rev', cell:c=>fmt$(c.getValue() as number)},
    {accessorKey:'internalRoas',header:'Int ROAS',
      cell:c=><span className={(c.getValue() as number)<1.3?'danger':'ok'}>{fmtPct(c.getValue() as number)}</span>},
    {accessorKey:'cpl',        header:'CPL',        cell:c=>fmt$d(c.getValue() as number)},
    {accessorKey:'internalRpl',header:'Int RPL',    cell:c=>fmt$d(c.getValue() as number)},
    {accessorKey:'qualificationRate',header:'Qual %', cell:c=>fmtPct(c.getValue() as number)},
    {accessorKey:'leadToMeetingRate',header:'L2M %',  cell:c=>fmtPct(c.getValue() as number)},
    {accessorKey:'oneDayRate', header:'1D Mtg %',   cell:c=>fmtPct(c.getValue() as number)},
    {accessorKey:'badLeadRate',header:'Bad %',
      cell:c=><span className={(c.getValue() as number)>0.05?'danger':''}>{fmtPct(c.getValue() as number)}</span>},
    {accessorKey:'dupRate',    header:'Dup %',      cell:c=>fmtPct(c.getValue() as number)},
  ],[group])

  const table = useReactTable({data,columns:cols,state:{sorting},onSortingChange:setSorting,
    getCoreRowModel:getCoreRowModel(),getSortedRowModel:getSortedRowModel(),
    getPaginationRowModel:getPaginationRowModel(),initialState:{pagination:{pageSize:50}}})

  return (
    <div className="card" style={{overflowX:'auto'}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:14}}>
        <h3 style={{margin:0}}>{title} <span style={{fontWeight:400,fontSize:12,color:'var(--text-muted)'}}>({data.length} rows)</span></h3>
        <span style={{fontSize:11,color:'var(--text-subtle)'}}>Revenue & funnel = joined leads only</span>
      </div>
      <table>
        <thead>{table.getHeaderGroups().map(hg=>(
          <tr key={hg.id}>{hg.headers.map(h=>(
            <th key={h.id} style={{cursor:'pointer'}} onClick={h.column.getToggleSortingHandler()}>
              {flexRender(h.column.columnDef.header,h.getContext())}
              {h.column.getIsSorted()==='asc'?' ↑':h.column.getIsSorted()==='desc'?' ↓':''}
            </th>
          ))}</tr>
        ))}</thead>
        <tbody>{table.getRowModel().rows.map(r=>(
          <tr key={r.id}>{r.getVisibleCells().map(c=>(
            <td key={c.id} style={{whiteSpace:'nowrap'}}>
              {c.column.columnDef.cell?flexRender(c.column.columnDef.cell,c.getContext()):String(c.getValue()??'')}
            </td>
          ))}</tr>
        ))}</tbody>
      </table>
      <Pagination table={table}/>
    </div>
  )
}

// ── Campaign Scorecard ─────────────────────────────────────────────────────────
function CampaignScorecard({rows}:{rows:Row[]}) {
  const [sorting,setSorting] = useState<SortingState>([{id:'leads',desc:true}])
  const data = useMemo(()=>aggregateBy(rows,'campaignId'),[rows])

  const cols = useMemo<ColumnDef<SR>[]>(()=>[
    {accessorKey:'id',           header:'Campaign',   size:120},
    {accessorKey:'pings',        header:'Pings',      cell:c=>fmtK(c.getValue() as number)},
    {accessorKey:'pingsAccepted',header:'Ping Acc',   cell:c=>fmtK(c.getValue() as number)},
    {accessorKey:'pingAcceptRate',header:'Ping %',    cell:c=>fmtPct(c.getValue() as number)},
    {accessorKey:'posts',        header:'Posts',      cell:c=>fmtK(c.getValue() as number)},
    {accessorKey:'leads',        header:'Leads',      cell:c=>fmtNum(c.getValue() as number)},
    {accessorKey:'spend',        header:'Spend',      cell:c=>fmt$(c.getValue() as number)},
    {accessorKey:'clientRevenue',header:'Client Rev', cell:c=>fmt$(c.getValue() as number)},
    {accessorKey:'internalRevenue',header:'Int Rev',  cell:c=>fmt$(c.getValue() as number)},
    {accessorKey:'internalRoas', header:'Int ROAS',
      cell:c=><span className={(c.getValue() as number)<1.3?'danger':'ok'}>{fmtPct(c.getValue() as number)}</span>},
    {accessorKey:'cpl',          header:'CPL',        cell:c=>fmt$d(c.getValue() as number)},
    {accessorKey:'internalRpl',  header:'Int RPL',    cell:c=>fmt$d(c.getValue() as number)},
    {accessorKey:'qualificationRate',header:'Qual %', cell:c=>fmtPct(c.getValue() as number)},
    {accessorKey:'leadToMeetingRate',header:'L2M %',  cell:c=>fmtPct(c.getValue() as number)},
    {accessorKey:'oneDayRate',   header:'1D Mtg %',   cell:c=>fmtPct(c.getValue() as number)},
    {accessorKey:'badLeadRate',  header:'Bad %',
      cell:c=><span className={(c.getValue() as number)>0.05?'danger':''}>{fmtPct(c.getValue() as number)}</span>},
    {accessorKey:'dupRate',      header:'Dup %',      cell:c=>fmtPct(c.getValue() as number)},
  ],[])

  const table = useReactTable({data,columns:cols,state:{sorting},onSortingChange:setSorting,
    getCoreRowModel:getCoreRowModel(),getSortedRowModel:getSortedRowModel(),
    getPaginationRowModel:getPaginationRowModel(),initialState:{pagination:{pageSize:50}}})

  // Bar chart — top campaigns by leads
  const chartData = [...data].sort((a,b)=>b.leads-a.leads).slice(0,8)

  return (
    <div className="page-stack">
      <div className="grid">
        {data.filter(c=>c.id!=='Unknown').map(c=>(
          <Tile key={c.id} label={c.id} value={fmtNum(c.leads)+' leads'}
            target={`CPL ${fmt$d(c.cpl)} · ROAS ${fmtPct(c.internalRoas)}`}
            variant={c.internalRoas>=1.3?'good':c.leads>0?'warn':'neutral'}/>
        ))}
      </div>

      {chartData.length>0 && (
        <div className="two-col">
          <div className="card">
            <h4>Leads by Campaign</h4>
            <ResponsiveContainer width="100%" height={200}>
              <ComposedChart data={chartData} layout="vertical" margin={{left:8,right:8,top:0,bottom:0}}>
                <CartesianGrid strokeDasharray="3 3" stroke="#F3F4F6" horizontal={false}/>
                <XAxis type="number" tick={{fontSize:11}}/>
                <YAxis dataKey="id" type="category" width={80} tick={{fontSize:11}}/>
                <Tooltip formatter={(v)=>fmtNum(Number(v))}/>
                <Bar dataKey="leads" fill="#3B82F6" radius={[0,3,3,0]} name="Leads"/>
              </ComposedChart>
            </ResponsiveContainer>
          </div>
          <div className="card">
            <h4>CPL by Campaign</h4>
            <ResponsiveContainer width="100%" height={200}>
              <ComposedChart data={chartData.filter(r=>r.leads>0)} layout="vertical" margin={{left:8,right:8,top:0,bottom:0}}>
                <CartesianGrid strokeDasharray="3 3" stroke="#F3F4F6" horizontal={false}/>
                <XAxis type="number" tick={{fontSize:11}} tickFormatter={v=>`$${v}`}/>
                <YAxis dataKey="id" type="category" width={80} tick={{fontSize:11}}/>
                <Tooltip formatter={(v)=>fmt$d(Number(v))}/>
                <Bar dataKey="cpl" fill="#F59E0B" radius={[0,3,3,0]} name="CPL"/>
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      <div className="card" style={{overflowX:'auto'}}>
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:14}}>
          <h3 style={{margin:0}}>Campaign Scorecard <span style={{fontWeight:400,fontSize:12,color:'var(--text-muted)'}}>({data.length} campaigns)</span></h3>
          <span style={{fontSize:11,color:'var(--text-subtle)'}}>Revenue & funnel = joined leads only</span>
        </div>
        <table>
          <thead>{table.getHeaderGroups().map(hg=>(
            <tr key={hg.id}>{hg.headers.map(h=>(
              <th key={h.id} style={{cursor:'pointer'}} onClick={h.column.getToggleSortingHandler()}>
                {flexRender(h.column.columnDef.header,h.getContext())}
                {h.column.getIsSorted()==='asc'?' ↑':h.column.getIsSorted()==='desc'?' ↓':''}
              </th>
            ))}</tr>
          ))}</thead>
          <tbody>{table.getRowModel().rows.map(r=>(
            <tr key={r.id}>{r.getVisibleCells().map(c=>(
              <td key={c.id} style={{whiteSpace:'nowrap'}}>
                {c.column.columnDef.cell?flexRender(c.column.columnDef.cell,c.getContext()):String(c.getValue()??'')}
              </td>
            ))}</tr>
          ))}</tbody>
        </table>
        <Pagination table={table}/>
      </div>
    </div>
  )
}

// ── Page 5: Ping → Lead Funnel ─────────────────────────────────────────────────
function AcceptanceFunnel({rows,rejection}:{rows:Row[];rejection:RejectionReasons|null}) {
  const m = kpi(rows)
  return (
    <div className="page-stack">
      <div className="grid">
        <Tile label="Total Pings"       value={fmtK(m.pings)}/>
        <Tile label="Ping Accept Rate"  value={fmtPct(m.pingAcceptRate)}/>
        <Tile label="Post Rate (Win)"   value={fmtPct(m.postRate)}/>
        <Tile label="Post Accept Rate"  value={fmtPct(m.postAcceptRate)}/>
        <Tile label="HL Lead Accept"    value={fmtPct(m.hlLeadAcceptRate)}/>
      </div>
      <div className="card">
        <h3>Funnel Conversion</h3>
        <table>
          <thead><tr><th>Stage</th><th>Count</th><th>vs Previous</th><th>vs Pings</th></tr></thead>
          <tbody>
            {([['Pings',m.pings],['Pings Accepted',m.pingsAccepted],['Posts',m.posts],
               ['Posts Accepted',m.postsAccepted],['Joined Leads',m.leads]] as [string,number][]).map(([lbl,v],i,arr)=>(
              <tr key={lbl}>
                <td><strong>{lbl}</strong></td>
                <td>{fmtNum(v)}</td>
                <td>{i===0?'—':fmtPct(v/Math.max(arr[i-1][1],1))}</td>
                <td>{fmtPct(v/Math.max(m.pings,1))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rejection && (
        <div className="two-col">
          <div className="card">
            <h3>Top Ping Rejection Reasons</h3>
            <table><thead><tr><th>Reason</th><th>Count</th></tr></thead>
            <tbody>{rejection.ping_reasons.slice(0,10).map(r=>(
              <tr key={r.reason}><td>{r.reason||'(blank)'}</td><td>{fmtNum(r.count)}</td></tr>
            ))}</tbody></table>
          </div>
          <div className="card">
            <h3>Top Post Rejection Reasons</h3>
            {rejection.post_reasons.length===0
              ? <p style={{color:'var(--text-muted)',fontSize:13}}>No post rejections in period.</p>
              : <table><thead><tr><th>Reason</th><th>Count</th></tr></thead>
                <tbody>{rejection.post_reasons.slice(0,10).map(r=>(
                  <tr key={r.reason}><td>{r.reason||'(blank)'}</td><td>{fmtNum(r.count)}</td></tr>
                ))}</tbody></table>
            }
          </div>
        </div>
      )}
    </div>
  )
}

// ── Page 6: Lead → Close Funnel ────────────────────────────────────────────────
function DownstreamFunnel({rows}:{rows:Row[]}) {
  const m = kpi(rows)
  return (
    <div className="page-stack">
      <div className="grid">
        <Tile label="Leads"            value={fmtNum(m.leads)}/>
        <Tile label="Qual Rate"        value={fmtPct(m.qualificationRate)}/>
        <Tile label="Lead-to-Meeting"  value={fmtPct(m.leadToMeetingRate)}/>
        <Tile label="1D Meeting Rate"  value={fmtPct(m.oneDayRate)}/>
        <Tile label="Listing Rate"     value={fmtPct(m.listingRate)}/>
        <Tile label="Close Rate"       value={fmtPct(m.closeRate)}/>
        <Tile label="Bad Lead Rate"    value={fmtPct(m.badLeadRate)} variant={m.badLeadRate>0.05?'warn':'neutral'}/>
        <Tile label="Dup Rate"         value={fmtPct(m.dupRate)}/>
      </div>
      <div className="two-col">
        <div className="card">
          <h3>Funnel Conversion</h3>
          <table>
            <thead><tr><th>Stage</th><th>Count</th><th>vs Previous</th><th>vs Leads</th></tr></thead>
            <tbody>
              {([['Leads',m.leads],['Qualified',m.qualified],['Meetings',m.meetings],
                 ['Listings',m.listings],['Closes',m.closes]] as [string,number][]).map(([lbl,v],i,arr)=>(
                <tr key={lbl}>
                  <td><strong>{lbl}</strong></td><td>{fmtNum(v)}</td>
                  <td>{i===0?'—':fmtPct(v/Math.max(arr[i-1][1],1))}</td>
                  <td>{fmtPct(v/Math.max(m.leads,1))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="card">
          <h3>Per-Stage Economics (Internal)</h3>
          <table>
            <thead><tr><th>Stage</th><th>Count</th><th>Cost/Stage</th><th>Rev/Stage</th></tr></thead>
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

// ── Page: Segment Analysis ─────────────────────────────────────────────────────
const DIM_LABELS: Record<string,string> = {
  zipTier: 'Zip Tier', campaignId: 'Campaign',
  device_type: 'Device Type', device_os: 'Device OS', browser: 'Browser',
  state: 'State', user_type: 'User Type',
}

// Dims from rollup rows (already date-filtered) vs dims from segments_daily (need date filter)
const ROW_DIMS  = new Set(['zipTier','campaignId'])
const DAILY_DIMS = ['device_type','device_os','browser','state','user_type']
const ALL_DIMS   = ['zipTier','campaignId',...DAILY_DIMS]

function rowsToSegRows(rows: Row[], key: keyof Row): SegRow[] {
  const map = new Map<string,Row[]>()
  rows.forEach(r=>{ const k=String(r[key]??''); map.set(k,[...(map.get(k)??[]),r]) })
  return [...map.entries()].map(([value,set])=>{
    const m = kpi(set)
    return { value, pings:m.pings, pingsAccepted:m.pingsAccepted, leads:m.leads,
             spend:m.spend, clientRevenue:m.clientRevenue, qualified:m.qualified,
             meetings:m.meetings, oneDayMeetings:m.oneDayMeetings, listings:m.listings,
             closes:m.closes, badLeads:m.badLeads, duplicates:m.duplicates }
  }).sort((a,b)=>b.leads-a.leads)
}

function dailyToSegRows(daily: DailySeg[], dim: string, dateFrom: string, dateTo: string): SegRow[] {
  const map = new Map<string,SegRow>()
  daily.forEach(d=>{
    if(d.dim !== dim) return
    if(dateFrom && d.date < dateFrom) return
    if(dateTo   && d.date > dateTo)   return
    const e = map.get(d.value)
    if(!e) {
      map.set(d.value, { value:d.value, pings:d.pings, pingsAccepted:d.pingsAccepted,
        leads:d.leads, spend:d.spend, clientRevenue:d.clientRevenue, qualified:d.qualified,
        meetings:d.meetings, oneDayMeetings:d.oneDayMeetings, listings:d.listings,
        closes:d.closes, badLeads:d.badLeads, duplicates:d.duplicates })
    } else {
      e.pings+=d.pings; e.pingsAccepted+=d.pingsAccepted; e.leads+=d.leads
      e.spend+=d.spend; e.clientRevenue+=d.clientRevenue; e.qualified+=d.qualified
      e.meetings+=d.meetings; e.oneDayMeetings+=d.oneDayMeetings; e.listings+=d.listings
      e.closes+=d.closes; e.badLeads+=d.badLeads; e.duplicates+=d.duplicates
    }
  })
  return [...map.values()].sort((a,b)=>b.leads-a.leads)
}

function SegmentAnalysis({rows,segmentsDaily,dateFrom,dateTo}:{
  rows:Row[]; segmentsDaily:DailySeg[]; dateFrom:string; dateTo:string
}) {
  const [activeDim, setActiveDim] = useState('zipTier')
  const [sorting,setSorting] = useState<SortingState>([{id:'leads',desc:true}])

  const segRows = useMemo(()=>{
    if(ROW_DIMS.has(activeDim)) return rowsToSegRows(rows, activeDim as keyof Row)
    return dailyToSegRows(segmentsDaily, activeDim, dateFrom, dateTo)
  }, [rows, segmentsDaily, activeDim, dateFrom, dateTo])

  const data = segRows.map(segKpi)

  const cols = useMemo<ColumnDef<ReturnType<typeof segKpi>>[]>(()=>[
    {accessorKey:'value',        header:DIM_LABELS[activeDim]??activeDim, size:140},
    {accessorKey:'pings',        header:'Pings',      cell:c=>fmtK(c.getValue() as number)},
    {accessorKey:'pingsAccepted',header:'Ping Acc',   cell:c=>fmtK(c.getValue() as number)},
    {accessorKey:'pingAcceptRate',header:'Ping %',    cell:c=>fmtPct(c.getValue() as number)},
    {accessorKey:'leads',        header:'Leads',      cell:c=>fmtNum(c.getValue() as number)},
    {accessorKey:'spend',        header:'Spend',      cell:c=>fmt$(c.getValue() as number)},
    {accessorKey:'clientRevenue',header:'Client Rev', cell:c=>fmt$(c.getValue() as number)},
    {accessorKey:'internalRevenue',header:'Int Rev',  cell:c=>fmt$(c.getValue() as number)},
    {accessorKey:'internalRoas', header:'Int ROAS',
      cell:c=>{
        const v = c.getValue() as number
        if(c.row.original.leads===0) return <span className="muted">—</span>
        return <span className={v<1.3?'danger':'ok'}>{fmtPct(v)}</span>
      }},
    {accessorKey:'cpl',          header:'CPL',  cell:c=>c.row.original.leads>0?fmt$d(c.getValue() as number):'—'},
    {accessorKey:'internalRpl',  header:'Int RPL', cell:c=>c.row.original.leads>0?fmt$d(c.getValue() as number):'—'},
    {accessorKey:'qualificationRate',header:'Qual %', cell:c=>c.row.original.leads>0?fmtPct(c.getValue() as number):'—'},
    {accessorKey:'leadToMeetingRate',header:'L2M %',  cell:c=>c.row.original.leads>0?fmtPct(c.getValue() as number):'—'},
    {accessorKey:'oneDayRate',   header:'1D Mtg %',   cell:c=>c.row.original.leads>0?fmtPct(c.getValue() as number):'—'},
    {accessorKey:'badLeadRate',  header:'Bad %',
      cell:c=>{
        if(c.row.original.leads===0) return <span className="muted">—</span>
        return <span className={(c.getValue() as number)>0.05?'danger':''}>{fmtPct(c.getValue() as number)}</span>
      }},
    {accessorKey:'dupRate', header:'Dup %', cell:c=>c.row.original.leads>0?fmtPct(c.getValue() as number):'—'},
  ],[activeDim])

  const table = useReactTable({data,columns:cols,state:{sorting},onSortingChange:setSorting,
    getCoreRowModel:getCoreRowModel(),getSortedRowModel:getSortedRowModel(),
    getPaginationRowModel:getPaginationRowModel(),initialState:{pagination:{pageSize:50}}})

  const top8 = [...data].sort((a,b)=>b.leads-a.leads).slice(0,8)

  return (
    <div className="page-stack">
      <div className="dim-tabs">
        {ALL_DIMS.map(d=>(
          <button key={d} className={`dim-tab${activeDim===d?' active':''}`} onClick={()=>setActiveDim(d)}>
            {DIM_LABELS[d]??d}
          </button>
        ))}
      </div>

      {top8.length>0 && (
        <div className="two-col">
          <div className="card">
            <h4>Leads by {DIM_LABELS[activeDim]??activeDim} (top 8)</h4>
            <ResponsiveContainer width="100%" height={200}>
              <ComposedChart data={top8} layout="vertical" margin={{left:8,right:8,top:0,bottom:0}}>
                <CartesianGrid strokeDasharray="3 3" stroke="#F3F4F6" horizontal={false}/>
                <XAxis type="number" tick={{fontSize:11}}/>
                <YAxis dataKey="value" type="category" width={100} tick={{fontSize:11}}/>
                <Tooltip formatter={v=>fmtNum(Number(v))}/>
                <Bar dataKey="leads" fill="#3B82F6" radius={[0,3,3,0]} name="Leads"/>
              </ComposedChart>
            </ResponsiveContainer>
          </div>
          <div className="card">
            <h4>Int ROAS by {DIM_LABELS[activeDim]??activeDim}</h4>
            <ResponsiveContainer width="100%" height={200}>
              <ComposedChart data={top8.filter(r=>r.leads>0)} layout="vertical" margin={{left:8,right:8,top:0,bottom:0}}>
                <CartesianGrid strokeDasharray="3 3" stroke="#F3F4F6" horizontal={false}/>
                <XAxis type="number" tick={{fontSize:11}} tickFormatter={v=>`${v}%`}/>
                <YAxis dataKey="value" type="category" width={100} tick={{fontSize:11}}/>
                <Tooltip formatter={v=>fmtPct(Number(v)/100)}/>
                <Bar dataKey={(r:ReturnType<typeof segKpi>)=>parseFloat((r.internalRoas*100).toFixed(1))}
                  fill="#10B981" radius={[0,3,3,0]} name="Int ROAS %"/>
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      <div className="card" style={{overflowX:'auto'}}>
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:14}}>
          <h3 style={{margin:0}}>{DIM_LABELS[activeDim]??activeDim} Breakdown
            <span style={{fontWeight:400,fontSize:12,color:'var(--text-muted)'}}> ({data.length} segments)</span>
          </h3>
          <span style={{fontSize:11,color:'var(--text-subtle)'}}>Date filter applied · green ROAS ≥ 130%</span>
        </div>
        <table>
          <thead>{table.getHeaderGroups().map(hg=>(
            <tr key={hg.id}>{hg.headers.map(h=>(
              <th key={h.id} style={{cursor:'pointer'}} onClick={h.column.getToggleSortingHandler()}>
                {flexRender(h.column.columnDef.header,h.getContext())}
                {h.column.getIsSorted()==='asc'?' ↑':h.column.getIsSorted()==='desc'?' ↓':''}
              </th>
            ))}</tr>
          ))}</thead>
          <tbody>{table.getRowModel().rows.map(r=>(
            <tr key={r.id}>{r.getVisibleCells().map(c=>(
              <td key={c.id} style={{whiteSpace:'nowrap'}}>
                {c.column.columnDef.cell?flexRender(c.column.columnDef.cell,c.getContext()):String(c.getValue()??'')}
              </td>
            ))}</tr>
          ))}</tbody>
        </table>
        <Pagination table={table}/>
      </div>
    </div>
  )
}

// ── Page: Campaign × Zip Tier ──────────────────────────────────────────────────
function CampaignZip({rows}:{rows:Row[]}) {
  // Use the segments rollup for zip tier breakdown (more accurate than row dominant)
  const campaigns = [...new Set(rows.map(r=>r.campaignId))].sort()
  const tiers = ['Tier 1','Tier 2','Tier 3','Tier 4','Unknown']

  return (
    <div className="card" style={{overflowX:'auto'}}>
      <h3>Campaign × Zip Tier — Internal ROAS & Lead Count</h3>
      <p style={{fontSize:12,color:'var(--text-muted)',marginBottom:12}}>
        Green = ROAS ≥ 130% · Counts = joined leads only · Zip tiers from Nationwide Zipcode Tiers Ranking
      </p>
      <table>
        <thead>
          <tr>
            <th>Campaign</th>
            {tiers.map(t=><th key={t}>{t}</th>)}
            <th>Total</th>
          </tr>
        </thead>
        <tbody>
          {campaigns.map(camp=>{
            const campRows = rows.filter(r=>r.campaignId===camp)
            const totalM   = kpi(campRows)
            return (
              <tr key={camp}>
                <td><strong>{camp||'Unknown'}</strong></td>
                {tiers.map(t=>{
                  const cell = campRows.filter(r=>r.zipTier===t)
                  if(!cell.length) return <td key={t} style={{color:'var(--border)'}}>—</td>
                  const m    = kpi(cell)
                  const good = m.internalRoas>=1.3
                  return (
                    <td key={t} style={{background:m.leads>0?(good?'var(--success-bg)':'var(--danger-bg)'):undefined}}>
                      <div className={m.leads>0?(good?'ok':'danger'):'muted'}>{fmtPct(m.internalRoas)}</div>
                      <div style={{fontSize:11,color:'var(--text-muted)'}}>{fmtNum(m.leads)} leads</div>
                    </td>
                  )
                })}
                <td>
                  <div className={totalM.internalRoas>=1.3?'ok':'danger'}>{fmtPct(totalM.internalRoas)}</div>
                  <div style={{fontSize:11,color:'var(--text-muted)'}}>{fmtNum(totalM.leads)} leads</div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ── Page: Compliance ───────────────────────────────────────────────────────────
function CompliancePage({exceptions,filters}:{exceptions:ComplianceException[];filters:Filters}) {
  const [sorting,setSorting] = useState<SortingState>([{id:'date',desc:true}])
  const filtered = useMemo(()=>exceptions.filter(e=>{
    if(filters.dateFrom && e.date<filters.dateFrom) return false
    if(filters.dateTo   && e.date>filters.dateTo)   return false
    if(filters.source   && !e.source_name.toLowerCase().includes(filters.source.toLowerCase())) return false
    return true
  }),[exceptions,filters])

  const tfMissing   = filtered.filter(e=>e.issue==='missing_trusted_form').length
  const tcpaMissing = filtered.filter(e=>e.issue==='missing_tcpa_text').length

  const cols: ColumnDef<ComplianceException>[] = [
    {accessorKey:'date',         header:'Date'},
    {accessorKey:'source_name',  header:'Source'},
    {accessorKey:'publisher_id', header:'Publisher'},
    {accessorKey:'issue',        header:'Issue', cell:c=><span className="danger">{(c.getValue() as string).replace(/_/g,' ')}</span>},
    {accessorKey:'furthest_stage',header:'Stage'},
    {accessorKey:'utm_content',  header:'Token'},
  ]
  const table = useReactTable({data:filtered,columns:cols,state:{sorting},onSortingChange:setSorting,
    getCoreRowModel:getCoreRowModel(),getSortedRowModel:getSortedRowModel(),
    getPaginationRowModel:getPaginationRowModel(),initialState:{pagination:{pageSize:50}}})

  return (
    <div className="page-stack">
      <div className="grid">
        <Tile label="TrustedForm Missing" value={fmtNum(tfMissing)}   target="Target: 0" variant={tfMissing>0?'warn':'good'}/>
        <Tile label="TCPA Missing"        value={fmtNum(tcpaMissing)} target="Target: 0" variant={tcpaMissing>0?'warn':'good'}/>
        <Tile label="Total Exceptions"    value={fmtNum(filtered.length)} variant={filtered.length>0?'warn':'good'}/>
      </div>
      {filtered.length===0
        ? <div className="card" style={{display:'flex',gap:8,alignItems:'center',color:'var(--success)'}}>
            <CheckCircle size={18}/><span>No compliance exceptions in selected period.</span>
          </div>
        : <div className="card" style={{overflowX:'auto'}}>
            <h3>Exceptions ({fmtNum(filtered.length)})</h3>
            <table>
              <thead>{table.getHeaderGroups().map(hg=><tr key={hg.id}>{hg.headers.map(h=>(
                <th key={h.id} style={{cursor:'pointer'}} onClick={h.column.getToggleSortingHandler()}>
                  {flexRender(h.column.columnDef.header,h.getContext())}
                  {h.column.getIsSorted()==='asc'?' ↑':h.column.getIsSorted()==='desc'?' ↓':''}
                </th>
              ))}</tr>)}</thead>
              <tbody>{table.getRowModel().rows.map(r=><tr key={r.id}>{r.getVisibleCells().map(c=>(
                <td key={c.id}>{c.column.columnDef.cell?flexRender(c.column.columnDef.cell,c.getContext()):String(c.getValue()??'')}</td>
              ))}</tr>)}</tbody>
            </table>
            <Pagination table={table}/>
          </div>
      }
    </div>
  )
}

// ── Page: Key Trends ───────────────────────────────────────────────────────────
function Trends({rows}:{rows:Row[]}) {
  const weeklyData = useMemo(()=>{
    const byWeek = new Map<string,Row[]>()
    rows.forEach(r=>{
      const d   = parseISO(r.date)
      const mon = subDays(d, d.getDay()===0?6:d.getDay()-1)
      const wk  = format(mon,'MM/dd')
      byWeek.set(wk,[...(byWeek.get(wk)??[]),r])
    })
    return [...byWeek.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([week,rs])=>{
      const m = kpi(rs)
      return {
        week, leads:m.leads, spend:Math.round(m.spend),
        internalRevenue:Math.round(m.internalRevenue),
        internalRoas:parseFloat((m.internalRoas*100).toFixed(1)),
        cpl:parseFloat(m.cpl.toFixed(2)),
        pings:m.pings, pingAcceptRate:parseFloat((m.pingAcceptRate*100).toFixed(1)),
        badLeadRate:parseFloat((m.badLeadRate*100).toFixed(2)),
        qualRate:parseFloat((m.qualificationRate*100).toFixed(2)),
        l2mRate:parseFloat((m.leadToMeetingRate*100).toFixed(2)),
        oneDayRate:parseFloat((m.oneDayRate*100).toFixed(2)),
      }
    })
  },[rows])

  const cp = {margin:{top:4,right:8,left:0,bottom:0}}
  const gradDef = (
    <defs>
      <linearGradient id="revGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="5%"  stopColor="#3B82F6" stopOpacity={0.15}/>
        <stop offset="95%" stopColor="#3B82F6" stopOpacity={0}/>
      </linearGradient>
    </defs>
  )

  return (
    <div className="page-stack">
      <div className="two-col">
        <div className="card">
          <h4>Leads & Internal Revenue by Week</h4>
          <ResponsiveContainer width="100%" height={200}>
            <ComposedChart data={weeklyData} {...cp}>
              {gradDef}
              <CartesianGrid strokeDasharray="3 3" stroke="#F3F4F6"/>
              <XAxis dataKey="week" tick={{fontSize:11}}/>
              <YAxis yAxisId="l" tick={{fontSize:11}}/>
              <YAxis yAxisId="r" orientation="right" tickFormatter={v=>`$${v}`} tick={{fontSize:11}}/>
              <Tooltip/>
              <Legend/>
              <Bar yAxisId="l" dataKey="leads" fill="#93C5FD" name="Leads" radius={[3,3,0,0]}/>
              <Line yAxisId="r" type="monotone" dataKey="internalRevenue" stroke="#2563EB" strokeWidth={2} name="Int Rev ($)" dot={false}/>
            </ComposedChart>
          </ResponsiveContainer>
        </div>
        <div className="card">
          <h4>Internal ROAS & CPL</h4>
          <ResponsiveContainer width="100%" height={200}>
            <ComposedChart data={weeklyData} {...cp}>
              <CartesianGrid strokeDasharray="3 3" stroke="#F3F4F6"/>
              <XAxis dataKey="week" tick={{fontSize:11}}/>
              <YAxis yAxisId="l" tick={{fontSize:11}} unit="%"/>
              <YAxis yAxisId="r" orientation="right" tickFormatter={v=>`$${v}`} tick={{fontSize:11}}/>
              <Tooltip/>
              <Legend/>
              <Line yAxisId="l" type="monotone" dataKey="internalRoas" stroke="#10B981" strokeWidth={2} name="Int ROAS %" dot={false}/>
              <Line yAxisId="r" type="monotone" dataKey="cpl" stroke="#EF4444" strokeWidth={2} name="CPL ($)" dot={false}/>
            </ComposedChart>
          </ResponsiveContainer>
        </div>
        <div className="card">
          <h4>Pings & Ping Acceptance Rate</h4>
          <ResponsiveContainer width="100%" height={200}>
            <ComposedChart data={weeklyData} {...cp}>
              <CartesianGrid strokeDasharray="3 3" stroke="#F3F4F6"/>
              <XAxis dataKey="week" tick={{fontSize:11}}/>
              <YAxis yAxisId="l" tick={{fontSize:11}}/>
              <YAxis yAxisId="r" orientation="right" tick={{fontSize:11}} unit="%"/>
              <Tooltip/>
              <Legend/>
              <Bar yAxisId="l" dataKey="pings" fill="#C4B5FD" name="Pings" radius={[3,3,0,0]}/>
              <Line yAxisId="r" type="monotone" dataKey="pingAcceptRate" stroke="#7C3AED" strokeWidth={2} name="Ping Accept %" dot={false}/>
            </ComposedChart>
          </ResponsiveContainer>
        </div>
        <div className="card">
          <h4>Lead Quality Rates</h4>
          <ResponsiveContainer width="100%" height={200}>
            <ComposedChart data={weeklyData} {...cp}>
              <CartesianGrid strokeDasharray="3 3" stroke="#F3F4F6"/>
              <XAxis dataKey="week" tick={{fontSize:11}}/>
              <YAxis tick={{fontSize:11}} unit="%"/>
              <Tooltip/>
              <Legend/>
              <Line type="monotone" dataKey="qualRate"    stroke="#10B981" strokeWidth={2} name="Qual %" dot={false}/>
              <Line type="monotone" dataKey="l2mRate"     stroke="#3B82F6" strokeWidth={2} name="L2M %" dot={false}/>
              <Line type="monotone" dataKey="badLeadRate" stroke="#EF4444" strokeWidth={2} name="Bad Lead %" dot={false}/>
              <Line type="monotone" dataKey="oneDayRate"  stroke="#F59E0B" strokeWidth={2} name="1D Mtg %" dot={false}/>
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="card" style={{overflowX:'auto'}}>
        <h4>Weekly Summary Table</h4>
        <table>
          <thead><tr>
            <th>Week</th><th>Pings</th><th>Leads</th><th>Spend</th>
            <th>Int Revenue</th><th>Int ROAS</th><th>CPL</th>
            <th>Qual %</th><th>L2M %</th><th>1D Mtg %</th><th>Bad %</th>
          </tr></thead>
          <tbody>{weeklyData.map(w=>(
            <tr key={w.week}>
              <td>{w.week}</td><td>{fmtK(w.pings)}</td><td>{fmtNum(w.leads)}</td>
              <td>{fmt$(w.spend)}</td><td>{fmt$(w.internalRevenue)}</td>
              <td className={w.leads>0&&w.internalRoas<130?'danger':w.leads>0?'ok':''}>
                {w.leads>0?`${w.internalRoas}%`:'—'}
              </td>
              <td>{w.leads>0?fmt$(w.cpl):'—'}</td>
              <td>{w.leads>0?`${w.qualRate}%`:'—'}</td>
              <td>{w.leads>0?`${w.l2mRate}%`:'—'}</td>
              <td>{w.leads>0?`${w.oneDayRate}%`:'—'}</td>
              <td className={w.badLeadRate>5?'danger':''}>{w.leads>0?`${w.badLeadRate}%`:'—'}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  )
}

// ── Unused import guard ────────────────────────────────────────────────────────
const _unused = AlertTriangle
void _unused
