import { useEffect, useState, useCallback, useRef } from 'react'
import {
  TrendingUp, TrendingDown, Sparkles, Download, Printer, RefreshCw,
  DollarSign, Users, Layers, ShieldAlert, Clock, Award, AlertTriangle, PieChart as PieIcon, BarChart3,
  Wifi, WifiOff, Cloud,
} from 'lucide-react'
import {
  ResponsiveContainer, AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip,
  BarChart, Bar, PieChart, Pie, Cell, Legend,
} from 'recharts'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { Layout } from '../components/shared/Layout'
import { Spinner } from '../components/shared/Spinner'
import { analyticsApi, getSupabaseCloudConfig } from '../lib/api'
import { saveBlob, saveTextFile } from '../lib/download'
import { getPosTodayIso, getPosNow, posTimeAgo, formatPosDateTime, useClockStore } from '../lib/clock'
import { useAuthStore, useDeviceStore } from '../hooks/useAuth'
import {
  REMOTE_EXEC_AUTO_SYNC_INTERVAL_MS,
  loadRemoteExecSnapshot,
  pullRemoteExecSnapshot,
  getClockSettingsFromSnapshot,
  type RemoteExecSnapshot,
} from '../lib/remoteExecStore'
import {
  computeExecutiveInsightsFromSnapshot,
  exportExecutiveBriefCsv,
} from '../lib/remoteExecAnalytics'

type Lens = 'overview' | 'demand' | 'menu' | 'staff' | 'risk'
type Preset = 'today' | '7d' | '30d' | '90d' | 'custom'

const PIE_COLORS = ['#6366f1', '#10b981', '#f59e0b', '#ec4899', '#06b6d4', '#8b5cf6']

const MENU_CLASS_META: Record<string, { label: string; badge: string; hint: string }> = {
  star:      { label: 'Star ★',     badge: 'bg-emerald-100 text-emerald-800 border-emerald-200', hint: 'High popularity & high margin — protect quality and feature prominently.' },
  plowhorse: { label: 'Plowhorse',  badge: 'bg-blue-100 text-blue-800 border-blue-200',          hint: 'Popular but lower margin — optimize portion/COGS or test modest price lift.' },
  puzzle:    { label: 'Puzzle',     badge: 'bg-violet-100 text-violet-800 border-violet-200',    hint: 'High margin but lower volume — upsell via staff training & menu placement.' },
  dog:       { label: 'Dog',        badge: 'bg-slate-200 text-slate-700 border-slate-300',       hint: 'Low volume & low margin — consider repricing, reworking, or pruning.' },
}

function fmtKes(n: number) {
  return `KES ${Math.round(n || 0).toLocaleString('en-KE')}`
}

function daysAgoIso(days: number): string {
  const d = getPosNow()
  d.setDate(d.getDate() - days)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function GrowthBadge({ value }: { value?: number | null }) {
  if (value == null) return null
  const up = value >= 0
  return (
    <span className={clsx(
      'inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[11px] font-bold',
      up ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'
    )}>
      {up ? <TrendingUp className="w-3 h-3" /> : <TrendingDown className="w-3 h-3" />}
      {up ? '+' : ''}{value.toFixed(1)}%
    </span>
  )
}

export default function ExecutiveDashboardPage() {
  const isRemoteExec = useAuthStore(s => s.isRemoteExec)
  const business = useDeviceStore(s => s.business)

  const [lens, setLens] = useState<Lens>('overview')
  const [preset, setPreset] = useState<Preset>('30d')
  const [startDate, setStartDate] = useState(() => daysAgoIso(30))
  const [endDate, setEndDate] = useState(() => getPosTodayIso())
  const [data, setData] = useState<any | null>(null)
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [menuClassFilter, setMenuClassFilter] = useState<string>('all')

  // Remote JSON snapshot + Online/Offline & auto-sync state
  const [snapshot, setSnapshot] = useState<RemoteExecSnapshot | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  )
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null)
  const [, setTimeTick] = useState(0)
  const syncingRef = useRef(false)
  const lastSyncMsRef = useRef<number>(0)

  function applyPreset(p: Preset) {
    setPreset(p)
    const today = getPosTodayIso()
    if (p === 'today') { setStartDate(today); setEndDate(today) }
    else if (p === '7d') { setStartDate(daysAgoIso(7)); setEndDate(today) }
    else if (p === '30d') { setStartDate(daysAgoIso(30)); setEndDate(today) }
    else if (p === '90d') { setStartDate(daysAgoIso(90)); setEndDate(today) }
  }

  /** Pull fresh read-only JSON snapshot from Supabase (Remote Exec mode only). */
  const syncFromSupabase = useCallback(async (opts?: { silent?: boolean }) => {
    if (!isRemoteExec || syncingRef.current) return
    const cfg = getSupabaseCloudConfig()
    if (!cfg?.url || !cfg?.key) return

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setIsOnline(false)
      if (!opts?.silent) {
        toast.error('You are offline — showing last synced local snapshot')
      }
      return
    }

    syncingRef.current = true
    setSyncing(true)
    try {
      const res = await pullRemoteExecSnapshot(cfg.url, cfg.key)
      setSnapshot(res.snapshot)
      setLastSyncedAt(res.snapshot.syncedAt)
      lastSyncMsRef.current = Date.now()
      setIsOnline(true)
      const bid = business?.id || res.snapshot.business.id
      useClockStore.getState().syncFromSettings(getClockSettingsFromSnapshot(res.snapshot, bid))
      if (!opts?.silent) {
        toast.success(`Synced ${res.totalRows.toLocaleString()} records from Supabase`)
      }
    } catch (err: any) {
      setIsOnline(false)
      if (!opts?.silent) {
        toast.error(err?.message ?? 'Sync failed — showing cached local snapshot')
      }
    } finally {
      syncingRef.current = false
      setSyncing(false)
    }
  }, [isRemoteExec, business?.id])

  // Track browser/OS online & offline events (and auto-sync when connection returns)
  useEffect(() => {
    function handleOnline() {
      setIsOnline(true)
      if (isRemoteExec) {
        syncFromSupabase({ silent: true })
      }
    }
    function handleOffline() {
      setIsOnline(false)
    }
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [isRemoteExec, syncFromSupabase])

  // Remote Exec mode: hydrate immediately from saved local JSON file, then auto-sync every 2 minutes
  useEffect(() => {
    if (!isRemoteExec) return
    let cancelled = false

    loadRemoteExecSnapshot().then(snap => {
      if (cancelled) return
      if (snap) {
        setSnapshot(snap)
        setLastSyncedAt(snap.syncedAt)
        const ts = Date.parse(snap.syncedAt)
        if (!Number.isNaN(ts)) lastSyncMsRef.current = ts
        setLoading(false)
      }
      // Run an initial silent background pull so fresh numbers arrive automatically
      syncFromSupabase({ silent: true }).finally(() => {
        if (!cancelled) setLoading(false)
      })
    })

    const syncTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncFromSupabase({ silent: true })
      }
    }, REMOTE_EXEC_AUTO_SYNC_INTERVAL_MS)

    function handleVisibility() {
      if (
        document.visibilityState === 'visible' &&
        Date.now() - lastSyncMsRef.current >= REMOTE_EXEC_AUTO_SYNC_INTERVAL_MS
      ) {
        syncFromSupabase({ silent: true })
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)

    // Keep "Synced Xm ago" relative label fresh
    const labelTimer = setInterval(() => setTimeTick(t => t + 1), 30_000)

    return () => {
      cancelled = true
      clearInterval(syncTimer)
      clearInterval(labelTimer)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [isRemoteExec, syncFromSupabase])

  // Recompute Executive Insights whenever date range or JSON snapshot changes
  const load = useCallback(async () => {
    if (isRemoteExec) {
      if (!snapshot) return
      const bid = business?.id || snapshot.business.id
      const report = computeExecutiveInsightsFromSnapshot(snapshot, bid, startDate, endDate)
      setData(report)
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const res = await analyticsApi.executive({ start_date: startDate, end_date: endDate })
      setData(res.data.data)
      setLastSyncedAt(new Date().toISOString())
      setIsOnline(typeof navigator !== 'undefined' ? navigator.onLine !== false : true)
    } catch (e: any) {
      if (!e?.response) setIsOnline(false)
      toast.error(e.response?.data?.error?.message ?? 'Failed to load Executive Insights')
    } finally {
      setLoading(false)
    }
  }, [isRemoteExec, snapshot, business?.id, startDate, endDate])

  useEffect(() => { load() }, [load])

  async function handleRefresh() {
    if (isRemoteExec) {
      await syncFromSupabase({ silent: false })
    } else {
      await load()
    }
  }

  async function handleExport() {
    setExporting(true)
    try {
      if (isRemoteExec) {
        if (!data) return
        const csv = exportExecutiveBriefCsv(data)
        const ok = await saveTextFile(`smeazy_executive_brief_${startDate}_${endDate}.csv`, csv, 'text/csv')
        if (ok) toast.success('Executive brief exported (CSV)')
      } else {
        const res = await analyticsApi.exportExecutive({ start_date: startDate, end_date: endDate })
        const ok = await saveBlob(`smeazy_executive_brief_${startDate}_${endDate}.csv`, res.data)
        if (ok) toast.success('Executive brief exported (CSV)')
      }
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Export failed')
    } finally {
      setExporting(false)
    }
  }

  const kpis = data?.kpis
  const dailyTrend: any[] = data?.daily_trend ?? []
  const hourlyHeatmap: any[] = data?.hourly_heatmap ?? []
  const weekdayPattern: any[] = data?.weekday_pattern ?? []
  const categories: any[] = data?.category_profitability ?? []
  const menuItems: any[] = data?.menu_engineering ?? []
  const paymentMix: any[] = data?.payment_mix ?? []
  const staff: any[] = data?.staff_leaderboard ?? []
  const risk = data?.risk_radar
  const takeaways: string[] = data?.executive_takeaways ?? []

  const filteredMenu = menuClassFilter === 'all'
    ? menuItems
    : menuItems.filter(m => m.classification === menuClassFilter)

  return (
    <Layout>
      {/* Header & Controls */}
      <div className="mb-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2 mb-1.5">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700 text-[11px] font-bold uppercase tracking-wider">
              <Sparkles className="w-3 h-3" /> Executive Intelligence
            </div>
            {/* Online / Offline & Sync Status Indicator */}
            <div
              className={clsx(
                'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold border',
                syncing
                  ? 'bg-cyan-50 text-cyan-700 border-cyan-200'
                  : isOnline
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-rose-50 text-rose-700 border-rose-200'
              )}
              title={
                lastSyncedAt
                  ? `Last synced: ${formatPosDateTime(lastSyncedAt)}`
                  : 'Connection status'
              }
            >
              {syncing ? (
                <>
                  <RefreshCw className="w-3 h-3 animate-spin" />
                  <span>Syncing Cloud...</span>
                </>
              ) : isOnline ? (
                <>
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                  <Wifi className="w-3 h-3" />
                  <span>Online</span>
                  {isRemoteExec && lastSyncedAt && (
                    <span className="font-normal text-emerald-700/80">· Synced {posTimeAgo(lastSyncedAt)}</span>
                  )}
                </>
              ) : (
                <>
                  <span className="w-2 h-2 rounded-full bg-rose-500" />
                  <WifiOff className="w-3 h-3" />
                  <span>Offline</span>
                  {isRemoteExec && lastSyncedAt && (
                    <span className="font-normal text-rose-700/80">· Cached {posTimeAgo(lastSyncedAt)}</span>
                  )}
                </>
              )}
            </div>
            {isRemoteExec && (
              <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-200/80 text-slate-600 text-[11px] font-medium">
                <Cloud className="w-3 h-3 text-cyan-600" />
                <span>Pull-Only JSON · Auto-sync 2m</span>
              </div>
            )}
          </div>
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">Executive Insights &amp; Reports</h1>
          <p className="text-slate-500 text-xs sm:text-sm mt-0.5">
            Profitability, demand curves, menu engineering, staff productivity, and risk radar · {startDate} to {endDate}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <button onClick={handleExport} disabled={exporting || loading} className="btn-primary text-xs sm:text-sm py-2 px-3">
            {exporting ? <Spinner size="sm" /> : <Download className="w-4 h-4" />} Export Brief
          </button>
          <button onClick={() => window.print()} className="btn-secondary text-xs sm:text-sm py-2 px-3">
            <Printer className="w-4 h-4" /> Print / PDF
          </button>
          <button
            onClick={handleRefresh}
            disabled={syncing || loading}
            className="btn-secondary p-2.5 flex items-center gap-1.5 text-xs sm:text-sm"
            title={isRemoteExec ? 'Pull latest records from Supabase Cloud' : 'Refresh'}
          >
            <RefreshCw className={clsx('w-4 h-4', (loading || syncing) && 'animate-spin')} />
            {isRemoteExec && <span className="hidden sm:inline font-semibold">{syncing ? 'Syncing...' : 'Sync Now'}</span>}
          </button>
        </div>
      </div>

      {/* Offline warning banner so Exec immediately sees syncs are paused */}
      {!isOnline && (
        <div className="mb-4 rounded-xl bg-amber-50 border border-amber-300 px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm text-amber-900 print:hidden">
          <div className="flex items-center gap-2">
            <WifiOff className="w-4 h-4 text-amber-700 shrink-0" />
            <span>
              <strong>Connection lost — live sync paused.</strong>{' '}
              {isRemoteExec
                ? `Showing locally saved JSON records${lastSyncedAt ? ` from ${formatPosDateTime(lastSyncedAt)}` : ''}. Auto-sync will resume automatically once back online.`
                : 'Your device is offline. Reconnect to load updated figures.'}
            </span>
          </div>
          <button
            onClick={handleRefresh}
            disabled={syncing}
            className="px-3 py-1 rounded-lg bg-amber-200/80 hover:bg-amber-300 text-amber-950 font-semibold text-xs shrink-0"
          >
            Retry Sync
          </button>
        </div>
      )}

      {/* Date Range & Lens Bar */}
      <div className="card p-3 sm:p-4 mb-5 flex flex-col xl:flex-row xl:items-center justify-between gap-3 print:hidden">
        <div className="flex flex-wrap items-center gap-1.5">
          {([['today', 'Today'], ['7d', '7D'], ['30d', '30D'], ['90d', '90D'], ['custom', 'Custom']] as const).map(([key, label]) => (
            <button
              key={key}
              onClick={() => applyPreset(key)}
              className={clsx(
                'px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors',
                preset === key ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              )}
            >
              {label}
            </button>
          ))}
          <div className="flex items-center gap-1.5 ml-0 sm:ml-2">
            <input
              type="date"
              value={startDate}
              onChange={e => { setPreset('custom'); setStartDate(e.target.value) }}
              className="input py-1 px-2 text-xs w-32"
            />
            <span className="text-slate-400 text-xs">to</span>
            <input
              type="date"
              value={endDate}
              onChange={e => { setPreset('custom'); setEndDate(e.target.value) }}
              className="input py-1 px-2 text-xs w-32"
            />
          </div>
        </div>

        <div className="flex items-center gap-1 overflow-x-auto pb-1 xl:pb-0">
          {([
            ['overview', 'Overview', BarChart3],
            ['demand', 'Peak & Trends', Clock],
            ['menu', 'Menu & Margin', Layers],
            ['staff', 'Staff & Service', Users],
            ['risk', 'Risk & Cashflow', ShieldAlert],
          ] as const).map(([key, label, Icon]) => (
            <button
              key={key}
              onClick={() => setLens(key)}
              className={clsx(
                'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors',
                lens === key ? 'bg-brand-600 text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
              )}
            >
              <Icon className="w-3.5 h-3.5" /> {label}
            </button>
          ))}
        </div>
      </div>

      {loading || !kpis ? (
        <div className="flex justify-center py-20"><Spinner size="lg" /></div>
      ) : (
        <div className="space-y-6">
          {/* Executive Takeaways Banner */}
          {takeaways.length > 0 && (
            <div className="rounded-2xl bg-gradient-to-br from-slate-900 via-slate-900 to-indigo-950 text-white p-4 sm:p-5 shadow-md">
              <div className="flex items-center gap-2 text-indigo-300 text-xs font-bold uppercase tracking-wider mb-2.5">
                <Sparkles className="w-4 h-4" /> Key Executive Takeaways
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-xs sm:text-sm text-slate-200">
                {takeaways.map((t, i) => (
                  <div key={i} className="flex items-start gap-2 bg-white/5 border border-white/10 rounded-xl px-3 py-2">
                    <span className="text-indigo-400 font-bold">•</span>
                    <span>{t}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Core Headline KPI Strip (always visible) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <div className="card p-5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">Net Revenue</span>
                <GrowthBadge value={kpis.revenue_growth_pct} />
              </div>
              <p className="text-2xl font-black text-slate-900 mt-1.5">{fmtKes(kpis.net_sales)}</p>
              <p className="text-xs text-slate-500 mt-1">
                Gross {fmtKes(kpis.gross_sales)} · Prev {fmtKes(kpis.prev_net_sales)}
              </p>
            </div>

            <div className="card p-5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">Est. Gross Profit</span>
                <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-indigo-100 text-indigo-700">
                  {kpis.gross_margin_pct.toFixed(1)}% margin
                </span>
              </div>
              <p className="text-2xl font-black text-emerald-700 mt-1.5">{fmtKes(kpis.gross_profit)}</p>
              <p className="text-xs text-slate-500 mt-1">
                Est. COGS {fmtKes(kpis.estimated_cogs)}
              </p>
            </div>

            <div className="card p-5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">Orders &amp; Avg Ticket</span>
                <GrowthBadge value={kpis.orders_growth_pct} />
              </div>
              <p className="text-2xl font-black text-slate-900 mt-1.5">{kpis.total_orders.toLocaleString()}</p>
              <p className="text-xs text-slate-500 mt-1">
                AOV {fmtKes(kpis.average_order_value)} · Rev/Guest {fmtKes(kpis.revenue_per_guest)} ({kpis.total_guests} guests)
              </p>
            </div>

            <div className="card p-5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">Leakage &amp; Receivables</span>
                {kpis.refund_count > 0 && (
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-700">
                    {kpis.refund_rate_pct.toFixed(1)}% refund
                  </span>
                )}
              </div>
              <p className="text-2xl font-black text-amber-600 mt-1.5">{fmtKes(kpis.open_tabs_balance)}</p>
              <p className="text-xs text-slate-500 mt-1">
                {kpis.open_tabs_count} open tabs · Discounts {fmtKes(kpis.total_discounts)} · Refunds {fmtKes(kpis.total_refunds)}
              </p>
            </div>
          </div>

          {/* ═══ LENS 1: OVERVIEW ═══ */}
          {lens === 'overview' && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                <div className="card p-5 lg:col-span-2">
                  <div className="flex items-center justify-between mb-4">
                    <div>
                      <h2 className="font-bold text-slate-900">Revenue &amp; Gross Profit Trend</h2>
                      <p className="text-xs text-slate-400">Daily net sales vs estimated gross profit</p>
                    </div>
                  </div>
                  {dailyTrend.length === 0 ? (
                    <p className="text-center text-slate-400 py-16 text-sm">No completed orders in this period.</p>
                  ) : (
                    <div className="h-72">
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart data={dailyTrend}>
                          <defs>
                            <linearGradient id="revGrad" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="5%" stopColor="#6366f1" stopOpacity={0.35} />
                              <stop offset="95%" stopColor="#6366f1" stopOpacity={0} />
                            </linearGradient>
                            <linearGradient id="profGrad" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="5%" stopColor="#10b981" stopOpacity={0.35} />
                              <stop offset="95%" stopColor="#10b981" stopOpacity={0} />
                            </linearGradient>
                          </defs>
                          <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                          <XAxis dataKey="date" tick={{ fontSize: 11 }} />
                          <YAxis tick={{ fontSize: 11 }} tickFormatter={(v) => `${Math.round(v / 1000)}k`} />
                          <Tooltip formatter={(val: any) => fmtKes(Number(val))} />
                          <Legend />
                          <Area type="monotone" dataKey="net_sales" name="Net Sales" stroke="#6366f1" strokeWidth={2.5} fill="url(#revGrad)" />
                          <Area type="monotone" dataKey="gross_profit" name="Est. Gross Profit" stroke="#10b981" strokeWidth={2.5} fill="url(#profGrad)" />
                        </AreaChart>
                      </ResponsiveContainer>
                    </div>
                  )}
                </div>

                <div className="card p-5">
                  <h2 className="font-bold text-slate-900 flex items-center gap-2 mb-1">
                    <PieIcon className="w-4 h-4 text-brand-600" /> Payment Mix
                  </h2>
                  <p className="text-xs text-slate-400 mb-3">Customer inflows by method</p>
                  {paymentMix.length === 0 ? (
                    <p className="text-center text-slate-400 py-16 text-sm">No payments recorded.</p>
                  ) : (
                    <>
                      <div className="h-48">
                        <ResponsiveContainer width="100%" height="100%">
                          <PieChart>
                            <Pie data={paymentMix} dataKey="total_amount" nameKey="method" innerRadius={48} outerRadius={75} paddingAngle={3}>
                              {paymentMix.map((_, idx) => <Cell key={idx} fill={PIE_COLORS[idx % PIE_COLORS.length]} />)}
                            </Pie>
                            <Tooltip formatter={(val: any) => fmtKes(Number(val))} />
                          </PieChart>
                        </ResponsiveContainer>
                      </div>
                      <div className="space-y-2 mt-2">
                        {paymentMix.map((p, idx) => (
                          <div key={p.method} className="flex items-center justify-between text-xs">
                            <span className="flex items-center gap-2 font-medium uppercase text-slate-700">
                              <span className="w-2.5 h-2.5 rounded-full" style={{ background: PIE_COLORS[idx % PIE_COLORS.length] }} />
                              {p.method} ({p.transactions_count})
                            </span>
                            <span className="font-bold text-slate-900">{fmtKes(p.total_amount)} · {p.share_pct}%</span>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>

              {/* Quick Top Categories & Top Staff Side by Side */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="card p-5">
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="font-bold text-slate-900">Top Categories by Revenue</h3>
                    <button onClick={() => setLens('menu')} className="text-xs text-brand-600 hover:underline font-semibold">Full Margin Report →</button>
                  </div>
                  <div className="space-y-3">
                    {categories.slice(0, 6).map(c => (
                      <div key={c.category_name}>
                        <div className="flex items-center justify-between text-xs mb-1">
                          <span className="font-semibold text-slate-800">{c.category_name}</span>
                          <span className="text-slate-600">{fmtKes(c.net_sales)} · <strong className="text-emerald-700">{c.margin_pct}% margin</strong></span>
                        </div>
                        <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                          <div className="h-full bg-brand-600 rounded-full" style={{ width: `${Math.min(100, c.revenue_share_pct)}%` }} />
                        </div>
                      </div>
                    ))}
                    {categories.length === 0 && <p className="text-xs text-slate-400 py-6 text-center">No category sales yet.</p>}
                  </div>
                </div>

                <div className="card p-5">
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="font-bold text-slate-900 flex items-center gap-1.5"><Award className="w-4 h-4 text-amber-500" /> Top Performing Staff</h3>
                    <button onClick={() => setLens('staff')} className="text-xs text-brand-600 hover:underline font-semibold">Full Leaderboard →</button>
                  </div>
                  <div className="space-y-3">
                    {staff.slice(0, 6).map((s, i) => (
                      <div key={s.staff_name} className="flex items-center justify-between text-xs gap-3">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className={clsx('w-6 h-6 rounded-full flex items-center justify-center font-bold text-[11px] shrink-0',
                            i === 0 ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-600')}>
                            {i + 1}
                          </span>
                          <div className="min-w-0">
                            <p className="font-semibold text-slate-800 truncate">{s.staff_name}</p>
                            <p className="text-slate-400">{s.orders_count} orders · AOV {fmtKes(s.avg_order_value)}</p>
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <p className="font-bold text-slate-900">{fmtKes(s.net_sales)}</p>
                          <p className="text-slate-400">{s.revenue_share_pct}% share</p>
                        </div>
                      </div>
                    ))}
                    {staff.length === 0 && <p className="text-xs text-slate-400 py-6 text-center">No staff sales yet.</p>}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ═══ LENS 2: DEMAND & TRENDS ═══ */}
          {lens === 'demand' && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="card p-5">
                  <h2 className="font-bold text-slate-900">Hourly Rush-Hour Curve</h2>
                  <p className="text-xs text-slate-400 mb-4">Revenue by hour of day (local time) — optimize shift staffing</p>
                  <div className="h-72">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={hourlyHeatmap}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                        <XAxis dataKey="hour" tick={{ fontSize: 11 }} />
                        <YAxis tick={{ fontSize: 11 }} tickFormatter={(v) => `${Math.round(v / 1000)}k`} />
                        <Tooltip formatter={(val: any, name: any) => name === 'sales' ? fmtKes(Number(val)) : val} />
                        <Bar dataKey="sales" name="Sales (KES)" fill="#6366f1" radius={[6, 6, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className="card p-5">
                  <h2 className="font-bold text-slate-900">Day-of-Week Performance</h2>
                  <p className="text-xs text-slate-400 mb-4">Compare weekday vs weekend demand &amp; ticket size</p>
                  <div className="h-72">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={weekdayPattern}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                        <XAxis dataKey="day_name" tick={{ fontSize: 12 }} />
                        <YAxis tick={{ fontSize: 11 }} tickFormatter={(v) => `${Math.round(v / 1000)}k`} />
                        <Tooltip formatter={(val: any) => fmtKes(Number(val))} />
                        <Bar dataKey="sales" name="Net Sales" fill="#10b981" radius={[6, 6, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              </div>

              <div className="card overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100">
                  <h3 className="font-bold text-slate-900">Daily Financial Ledger</h3>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm min-w-[680px]">
                    <thead className="bg-slate-50 border-b border-slate-100 text-xs uppercase text-slate-500">
                      <tr>
                        <th className="text-left px-4 py-3">Date</th>
                        <th className="text-right px-4 py-3">Orders</th>
                        <th className="text-right px-4 py-3">Gross Sales</th>
                        <th className="text-right px-4 py-3">Discounts</th>
                        <th className="text-right px-4 py-3">Refunds</th>
                        <th className="text-right px-4 py-3">Net Sales</th>
                        <th className="text-right px-4 py-3">Est. Profit</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-50">
                      {dailyTrend.map(d => (
                        <tr key={d.date} className="hover:bg-slate-50">
                          <td className="px-4 py-2.5 font-mono text-xs font-semibold">{d.date}</td>
                          <td className="px-4 py-2.5 text-right">{d.orders_count}</td>
                          <td className="px-4 py-2.5 text-right">{fmtKes(d.gross_sales)}</td>
                          <td className="px-4 py-2.5 text-right text-amber-600">{d.discounts > 0 ? `- ${fmtKes(d.discounts)}` : '—'}</td>
                          <td className="px-4 py-2.5 text-right text-rose-600">{d.refunds > 0 ? `- ${fmtKes(d.refunds)}` : '—'}</td>
                          <td className="px-4 py-2.5 text-right font-bold text-slate-900">{fmtKes(d.net_sales)}</td>
                          <td className="px-4 py-2.5 text-right font-bold text-emerald-700">{fmtKes(d.gross_profit)}</td>
                        </tr>
                      ))}
                      {dailyTrend.length === 0 && <tr><td colSpan={7} className="py-12 text-center text-slate-400">No daily data</td></tr>}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* ═══ LENS 3: MENU ENGINEERING & CATEGORIES ═══ */}
          {lens === 'menu' && (
            <div className="space-y-6">
              <div className="card overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100">
                  <h2 className="font-bold text-slate-900">Category Profitability &amp; Share</h2>
                  <p className="text-xs text-slate-400">Revenue, estimated COGS, gross profit, and margin % by department/category</p>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm min-w-[680px]">
                    <thead className="bg-slate-50 border-b border-slate-100 text-xs uppercase text-slate-500">
                      <tr>
                        <th className="text-left px-4 py-3">Category</th>
                        <th className="text-right px-4 py-3">Units</th>
                        <th className="text-right px-4 py-3">Net Sales</th>
                        <th className="text-right px-4 py-3">Est. COGS</th>
                        <th className="text-right px-4 py-3">Gross Profit</th>
                        <th className="text-right px-4 py-3">Margin %</th>
                        <th className="text-right px-4 py-3">Rev Share</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-50">
                      {categories.map(c => (
                        <tr key={c.category_name} className="hover:bg-slate-50">
                          <td className="px-4 py-3 font-semibold text-slate-900">{c.category_name}</td>
                          <td className="px-4 py-3 text-right">{c.items_sold.toLocaleString()}</td>
                          <td className="px-4 py-3 text-right font-semibold">{fmtKes(c.net_sales)}</td>
                          <td className="px-4 py-3 text-right text-slate-500">{fmtKes(c.estimated_cogs)}</td>
                          <td className="px-4 py-3 text-right font-bold text-emerald-700">{fmtKes(c.gross_profit)}</td>
                          <td className="px-4 py-3 text-right">
                            <span className={clsx('px-2 py-0.5 rounded-full text-xs font-bold',
                              c.margin_pct >= 50 ? 'bg-emerald-100 text-emerald-700' : c.margin_pct >= 25 ? 'bg-amber-100 text-amber-700' : 'bg-rose-100 text-rose-700')}>
                              {c.margin_pct.toFixed(1)}%
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right text-slate-600">{c.revenue_share_pct.toFixed(1)}%</td>
                        </tr>
                      ))}
                      {categories.length === 0 && <tr><td colSpan={7} className="py-12 text-center text-slate-400">No category data</td></tr>}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Menu Engineering BCG Matrix */}
              <div className="card overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="font-bold text-slate-900">Menu Engineering Matrix (BCG)</h2>
                    <p className="text-xs text-slate-400">Classifies products by sales popularity vs unit profit margin</p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(['all', 'star', 'plowhorse', 'puzzle', 'dog'] as const).map(k => (
                      <button
                        key={k}
                        onClick={() => setMenuClassFilter(k)}
                        className={clsx(
                          'px-2.5 py-1 rounded-lg text-xs font-semibold capitalize',
                          menuClassFilter === k ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                        )}
                      >
                        {k === 'all' ? `All (${menuItems.length})` : `${MENU_CLASS_META[k].label} (${menuItems.filter(m => m.classification === k).length})`}
                      </button>
                    ))}
                  </div>
                </div>
                {menuClassFilter !== 'all' && MENU_CLASS_META[menuClassFilter] && (
                  <div className="px-5 py-2.5 bg-slate-50 border-b border-slate-100 text-xs text-slate-600">
                    <strong>Strategy:</strong> {MENU_CLASS_META[menuClassFilter].hint}
                  </div>
                )}
                <div className="overflow-x-auto">
                  <table className="w-full text-sm min-w-[680px]">
                    <thead className="bg-slate-50 border-b border-slate-100 text-xs uppercase text-slate-500">
                      <tr>
                        <th className="text-left px-4 py-3">Product</th>
                        <th className="text-left px-4 py-3">Category</th>
                        <th className="text-left px-4 py-3">Class</th>
                        <th className="text-right px-4 py-3">Qty Sold</th>
                        <th className="text-right px-4 py-3">Net Sales</th>
                        <th className="text-right px-4 py-3">Unit Margin</th>
                        <th className="text-right px-4 py-3">Total Profit</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-50">
                      {filteredMenu.map(m => {
                        const meta = MENU_CLASS_META[m.classification] ?? MENU_CLASS_META.dog
                        return (
                          <tr key={m.name} className="hover:bg-slate-50">
                            <td className="px-4 py-2.5 font-semibold text-slate-900">{m.name}</td>
                            <td className="px-4 py-2.5 text-xs text-slate-500">{m.category_name}</td>
                            <td className="px-4 py-2.5">
                              <span className={clsx('px-2 py-0.5 rounded-full text-[11px] font-bold border', meta.badge)}>
                                {meta.label}
                              </span>
                            </td>
                            <td className="px-4 py-2.5 text-right">{m.items_sold}</td>
                            <td className="px-4 py-2.5 text-right font-medium">{fmtKes(m.net_sales)}</td>
                            <td className="px-4 py-2.5 text-right text-slate-600">{fmtKes(m.unit_margin)} ({m.margin_pct}%)</td>
                            <td className="px-4 py-2.5 text-right font-bold text-emerald-700">{fmtKes(m.total_profit)}</td>
                          </tr>
                        )
                      })}
                      {filteredMenu.length === 0 && <tr><td colSpan={7} className="py-12 text-center text-slate-400">No items in this classification</td></tr>}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* ═══ LENS 4: STAFF & SERVICE ═══ */}
          {lens === 'staff' && (
            <div className="space-y-6">
              <div className="card overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-bold text-slate-900">Staff Revenue &amp; Productivity Leaderboard</h2>
                    <p className="text-xs text-slate-400">Orders, average ticket, guest spend, and discounts granted per team member</p>
                  </div>
                  {risk?.avg_qr_response_seconds != null && (
                    <div className="px-3 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-800">
                      Avg QR Table Response: {Math.round(risk.avg_qr_response_seconds)}s
                    </div>
                  )}
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm min-w-[740px]">
                    <thead className="bg-slate-50 border-b border-slate-100 text-xs uppercase text-slate-500">
                      <tr>
                        <th className="text-left px-4 py-3">Staff Member</th>
                        <th className="text-right px-4 py-3">Orders</th>
                        <th className="text-right px-4 py-3">Items</th>
                        <th className="text-right px-4 py-3">Guests</th>
                        <th className="text-right px-4 py-3">Avg Ticket</th>
                        <th className="text-right px-4 py-3">Rev / Guest</th>
                        <th className="text-right px-4 py-3">Discounts</th>
                        <th className="text-right px-4 py-3">Net Sales</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-50">
                      {staff.map(s => (
                        <tr key={s.staff_name} className="hover:bg-slate-50">
                          <td className="px-4 py-3">
                            <p className="font-semibold text-slate-900">{s.staff_name}</p>
                            <div className="w-28 h-1.5 bg-slate-100 rounded-full overflow-hidden mt-1">
                              <div className="h-full bg-brand-600 rounded-full" style={{ width: `${Math.min(100, s.revenue_share_pct)}%` }} />
                            </div>
                          </td>
                          <td className="px-4 py-3 text-right">{s.orders_count}</td>
                          <td className="px-4 py-3 text-right">{s.items_sold}</td>
                          <td className="px-4 py-3 text-right">{s.total_guests}</td>
                          <td className="px-4 py-3 text-right">{fmtKes(s.avg_order_value)}</td>
                          <td className="px-4 py-3 text-right">{fmtKes(s.revenue_per_guest)}</td>
                          <td className="px-4 py-3 text-right text-amber-600">{s.discounts_given > 0 ? fmtKes(s.discounts_given) : '—'}</td>
                          <td className="px-4 py-3 text-right font-bold text-slate-900">
                            {fmtKes(s.net_sales)}
                            <span className="block text-[11px] font-normal text-slate-400">{s.revenue_share_pct}% share</span>
                          </td>
                        </tr>
                      ))}
                      {staff.length === 0 && <tr><td colSpan={8} className="py-12 text-center text-slate-400">No staff data in this period</td></tr>}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* ═══ LENS 5: RISK & CASHFLOW RADAR ═══ */}
          {lens === 'risk' && risk && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <div className="card p-5 border-l-4 border-rose-500">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-bold uppercase text-slate-500">Approved Refunds</span>
                    <DollarSign className="w-4 h-4 text-rose-500" />
                  </div>
                  <p className="text-2xl font-black text-rose-600">{fmtKes(risk.approved_refunds_value)}</p>
                  <p className="text-xs text-slate-500 mt-1">{risk.approved_refunds_count} authorized in period ({kpis.refund_rate_pct}% of gross)</p>
                </div>

                <div className="card p-5 border-l-4 border-amber-500">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-bold uppercase text-slate-500">Pending Refund Queue</span>
                    <Clock className="w-4 h-4 text-amber-500" />
                  </div>
                  <p className="text-2xl font-black text-amber-600">{fmtKes(risk.pending_refunds_value)}</p>
                  <p className="text-xs text-slate-500 mt-1">{risk.pending_refunds_count} request(s) awaiting Admin authorization</p>
                </div>

                <div className="card p-5 border-l-4 border-red-500">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-bold uppercase text-slate-500">Voided Orders</span>
                    <AlertTriangle className="w-4 h-4 text-red-500" />
                  </div>
                  <p className="text-2xl font-black text-slate-900">{fmtKes(risk.voided_orders_value)}</p>
                  <p className="text-xs text-slate-500 mt-1">{risk.voided_orders_count} voided order(s) in period</p>
                </div>

                <div className="card p-5 border-l-4 border-orange-500">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-bold uppercase text-slate-500">Spoilage &amp; Shrinkage</span>
                    <ShieldAlert className="w-4 h-4 text-orange-500" />
                  </div>
                  <p className="text-2xl font-black text-orange-600">{fmtKes(risk.spoilage_value)}</p>
                  <p className="text-xs text-slate-500 mt-1">{risk.spoilage_events} recorded spoilage incident(s)</p>
                </div>

                <div className="card p-5 border-l-4 border-violet-500">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-bold uppercase text-slate-500">Stock &amp; Expiry Health</span>
                    <Layers className="w-4 h-4 text-violet-500" />
                  </div>
                  <p className="text-2xl font-black text-slate-900">{risk.low_stock_count} low · {risk.expiring_soon_batches_count} expiring</p>
                  <p className="text-xs text-slate-500 mt-1">Items at/below reorder &amp; batches expiring within 14 days</p>
                </div>

                <div className="card p-5 border-l-4 border-blue-500">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-bold uppercase text-slate-500">Open Customer Tabs</span>
                    <Users className="w-4 h-4 text-blue-500" />
                  </div>
                  <p className="text-2xl font-black text-blue-700">{fmtKes(kpis.open_tabs_balance)}</p>
                  <p className="text-xs text-slate-500 mt-1">Unsettled credit across {kpis.open_tabs_count} open tab(s)</p>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </Layout>
  )
}
