import { useEffect, useState } from 'react'
import { ScrollText, Filter, RefreshCw, User, Clock, Download, Search, FileJson } from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { Layout } from '../components/shared/Layout'
import { authApi } from '../lib/api'
import { saveBlob } from '../lib/download'
import { formatPosDateTime, getPosTodayIso } from '../lib/clock'
import { Spinner } from '../components/shared/Spinner'

interface AuditLog {
  id: string; actor_name?: string; actor_role?: string;
  action: string; entity_type: string; entity_label?: string;
  summary: string; metadata?: string; created_at: string;
}

const ACTION_COLOR: Record<string, string> = {
  sale: 'bg-emerald-100 text-emerald-700',
  stock: 'bg-amber-100 text-amber-700',
  inventory: 'bg-violet-100 text-violet-700',
  staff: 'bg-blue-100 text-blue-700',
  shift: 'bg-amber-100 text-amber-800',
  register: 'bg-teal-100 text-teal-700',
  settings: 'bg-slate-200 text-slate-700',
  refund: 'bg-rose-100 text-rose-700',
  sync: 'bg-cyan-100 text-cyan-700',
  logs: 'bg-indigo-100 text-indigo-700',
}
function actionColor(action: string) {
  const prefix = action.split('.')[0]
  return ACTION_COLOR[prefix] ?? 'bg-slate-100 text-slate-600'
}

export default function LogsPage() {
  const [logs, setLogs] = useState<AuditLog[]>([])
  const [actions, setActions] = useState<string[]>([])
  const [entities, setEntities] = useState<string[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState<'csv' | 'json' | null>(null)

  const [actionFilter, setActionFilter] = useState('')
  const [entityFilter, setEntityFilter] = useState('')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [search, setSearch] = useState('')

  function buildParams(extra?: Record<string, any>) {
    const params: Record<string, any> = { limit: 300, ...extra }
    if (actionFilter) params.action = actionFilter
    if (entityFilter) params.entity = entityFilter
    if (startDate) params.start_date = startDate
    if (endDate) params.end_date = endDate
    if (search.trim()) params.search = search.trim()
    return params
  }

  async function load() {
    setLoading(true)
    const res = await authApi.auditLogs(buildParams()).catch(() => null)
    if (res) {
      const d = res.data.data
      setLogs(d.logs ?? []); setTotal(d.total ?? 0)
      setActions(d.actions ?? []); setEntities(d.entities ?? [])
    }
    setLoading(false)
  }

  useEffect(() => {
    const t = setTimeout(() => { load() }, 180)
    return () => clearTimeout(t)
  }, [actionFilter, entityFilter, startDate, endDate, search])

  async function handleExport(format: 'csv' | 'json') {
    setExporting(format)
    try {
      const res = await authApi.exportAuditLogs(buildParams({ format }))
      const rangeTag = startDate || endDate
        ? `${startDate || 'start'}_to_${endDate || 'now'}`
        : getPosTodayIso()
      const filename = `smeazy_audit_logs_${rangeTag}.${format}`
      const saved = await saveBlob(filename, res.data)
      if (saved) toast.success(`Exported logs (${format.toUpperCase()})`)
      load() // refresh so the logs.export audit entry appears immediately
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to export logs')
    } finally {
      setExporting(null)
    }
  }

  const hasFilters = Boolean(actionFilter || entityFilter || startDate || endDate || search.trim())

  return (
    <Layout>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold flex items-center gap-2">
            <ScrollText className="w-6 h-6 text-brand-600 shrink-0" /> Activity Logs
          </h1>
          <p className="text-slate-500 text-xs sm:text-sm mt-0.5">
            {total.toLocaleString()} total recorded actions · showing {logs.length.toLocaleString()} matching · complete audit trail
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => handleExport('csv')}
            disabled={exporting !== null}
            className="btn-primary text-xs sm:text-sm py-2 px-3"
          >
            {exporting === 'csv' ? <Spinner size="sm" /> : <Download className="w-4 h-4" />}
            Export CSV
          </button>
          <button
            onClick={() => handleExport('json')}
            disabled={exporting !== null}
            className="btn-secondary text-xs sm:text-sm py-2 px-3"
          >
            {exporting === 'json' ? <Spinner size="sm" /> : <FileJson className="w-4 h-4" />}
            Export JSON
          </button>
          <button onClick={load} className="btn-secondary p-2.5" title="Refresh">
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="card p-3 sm:p-4 mb-4 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 items-center">
          <div className="relative lg:col-span-2">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search actor, summary, action..."
              className="input pl-9 py-2"
            />
          </div>
          <select className="input py-2" value={actionFilter} onChange={e => setActionFilter(e.target.value)}>
            <option value="">All actions</option>
            {actions.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
          <select className="input py-2" value={entityFilter} onChange={e => setEntityFilter(e.target.value)}>
            <option value="">All entities</option>
            {entities.map(e => <option key={e} value={e}>{e}</option>)}
          </select>
          <div className="flex items-center gap-1.5">
            <Filter className="w-3.5 h-3.5 text-slate-400 shrink-0 hidden xl:block" />
            {hasFilters && (
              <button
                onClick={() => { setActionFilter(''); setEntityFilter(''); setStartDate(''); setEndDate(''); setSearch('') }}
                className="btn-secondary py-2 px-3 text-xs w-full"
              >
                Clear filters
              </button>
            )}
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          <div>
            <label className="text-[11px] font-medium text-slate-500 block mb-1">From date</label>
            <input type="date" className="input py-1.5" value={startDate} onChange={e => setStartDate(e.target.value)} />
          </div>
          <div>
            <label className="text-[11px] font-medium text-slate-500 block mb-1">To date</label>
            <input type="date" className="input py-1.5" value={endDate} onChange={e => setEndDate(e.target.value)} />
          </div>
        </div>
      </div>

      {loading ? <div className="flex justify-center pt-12"><Spinner size="lg" /></div> : (
        <div className="card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[640px]">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50">
                  {['When','Who','Action','Details'].map(h => (
                    <th key={h} className="text-left px-4 py-2.5 text-xs font-semibold text-slate-500 uppercase tracking-wide">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {logs.map(log => (
                  <tr key={log.id} className="hover:bg-slate-50 align-top">
                    <td className="px-4 py-3 whitespace-nowrap text-slate-500 text-xs">
                      <div className="flex items-center gap-1"><Clock className="w-3 h-3 shrink-0" />{formatPosDateTime(log.created_at)}</div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <div className="w-6 h-6 rounded-full bg-slate-200 flex items-center justify-center shrink-0">
                          <User className="w-3 h-3 text-slate-500" />
                        </div>
                        <div>
                          <p className="font-medium text-slate-800">{log.actor_name ?? 'System'}</p>
                          <p className="text-xs text-slate-400 capitalize">{(log.actor_role ?? '').replace(/_/g, ' ')}</p>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span className={clsx('px-2 py-0.5 rounded-full text-xs font-medium', actionColor(log.action))}>{log.action}</span>
                    </td>
                    <td className="px-4 py-3 text-slate-700">{log.summary}</td>
                  </tr>
                ))}
                {logs.length === 0 && <tr><td colSpan={4} className="px-4 py-16 text-center text-slate-400">No matching activity logs found.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Layout>
  )
}
