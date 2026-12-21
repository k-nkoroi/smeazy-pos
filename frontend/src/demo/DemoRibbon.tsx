import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Bell, Code2, Copy, ExternalLink, RotateCcw, ShieldCheck, Users, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { useAuthStore, useDeviceStore } from '../hooks/useAuth'
import { useTableAlertsStore } from '../hooks/useTableAlertsStore'
import { defaultHomeForRoles } from '../lib/permissions'
import { getDemoStateSync, resetDemoState, setActiveDemoStaffId } from './demoStore'

const DEMO_ROLES = [
  { id: 'usr_owner',   label: 'Owner / Director (PIN 1111)', role: 'entrepreneur' },
  { id: 'usr_admin',   label: 'Admin Manager (PIN 2222)',    role: 'admin_staff' },
  { id: 'usr_exec',    label: 'Executive Only (PIN 3333)',   role: 'executive_staff' },
  { id: 'usr_cashier', label: 'Cashier (PIN 4444)',          role: 'cashier' },
  { id: 'usr_store',   label: 'Storekeeper (PIN 5555)',      role: 'storekeeper' },
  { id: 'usr_waiter',  label: 'Waitstaff (PIN 6666)',        role: 'operational_staff' },
]

export function DemoRibbon() {
  const navigate = useNavigate()
  const user = useAuthStore((s) => s.user)
  const setAuth = useAuthStore((s) => s.setAuth)
  const setBusiness = useDeviceStore((s) => s.setBusiness)
  const simulateLocalAlert = useTableAlertsStore((s) => s.simulateLocalAlert)

  const [inspectOpen, setInspectOpen] = useState(false)
  const [jsonPreview, setJsonPreview] = useState('')
  const [resetting, setResetting] = useState(false)

  function handleRoleChange(staffId: string) {
    try {
      const state = getDemoStateSync()
      const member = state.staff.find((s) => s.id === staffId) ?? state.staff[0]
      if (!member) return
      setActiveDemoStaffId(member.id)
      setAuth({
        token: `demo-jwt-${member.id}`,
        user: {
          id: member.id,
          username: member.username,
          email: member.email,
          role: member.role,
          roles: member.roles,
          display_name: member.display_name,
        },
        business: state.business,
        tenant: state.tenant,
        onboarding_complete: true,
        isRemoteExec: false,
      })
      toast.success(`Switched demo role to ${member.display_name} (${member.role.replace('_', ' ')})`)
      navigate(defaultHomeForRoles(member.roles))
    } catch {
      toast.error('Demo state is still loading')
    }
  }

  async function handleSimulateQrCall() {
    await simulateLocalAlert(
      14,
      'REQUEST_BILL',
      'MPESA',
      'Table #14 corporate party requested M-Pesa bill via table QR code',
    )
    toast.success('Simulated live QR Bill Request for Table #14 — check Table Calls alert bell!')
  }

  function openJsonInspector() {
    try {
      const state = getDemoStateSync()
      setJsonPreview(JSON.stringify(state, null, 2))
      setInspectOpen(true)
    } catch {
      toast.error('Demo JSON not loaded')
    }
  }

  async function handleReset() {
    setResetting(true)
    try {
      const fresh = await resetDemoState()
      setBusiness(fresh.business)
      handleRoleChange('usr_owner')
      toast.success('Demo reset to fresh Savannah Breeze sample data')
      window.location.reload()
    } catch {
      toast.error('Could not reset demo data')
    } finally {
      setResetting(false)
    }
  }

  function copyJson() {
    navigator.clipboard?.writeText(jsonPreview).then(
      () => toast.success('Demo JSON copied to clipboard'),
      () => toast.error('Copy failed'),
    )
  }

  const buyUrl = (() => {
    try {
      const q = new URLSearchParams(window.location.search).get('buy_url')
      if (q && /^https?:\/\//i.test(q)) return q
    } catch { /* ignore */ }
    return 'https://smeazy.structellect.co.ke/checkout/?product=smeazy-pos'
  })()

  return (
    <>
      <div
        className="fixed top-0 inset-x-0 z-[9999] h-[34px] px-2.5 sm:px-4 flex items-center justify-between gap-2 text-[11px] text-white border-b border-white/10 select-none"
        style={{ backgroundColor: '#192650' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 font-bold tracking-wide shrink-0">
            <ShieldCheck className="w-3 h-3" /> LIVE DEMO
          </span>
          <span className="font-semibold truncate hidden md:inline">
            SMEazy POS v4.0.0 · Savannah Breeze Resort (In-Browser Sample Data)
          </span>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <label className="inline-flex items-center gap-1 bg-white/10 rounded px-1.5 py-0.5">
            <Users className="w-3 h-3 text-sky-300 shrink-0" />
            <select
              aria-label="Switch demo staff role"
              className="bg-transparent text-white text-[11px] font-medium focus:outline-none cursor-pointer"
              value={user?.id ?? 'usr_owner'}
              onChange={(e) => handleRoleChange(e.target.value)}
            >
              {DEMO_ROLES.map((r) => (
                <option key={r.id} value={r.id} className="text-slate-900 bg-white">
                  {r.label}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            onClick={handleSimulateQrCall}
            className="hidden lg:inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/35 text-amber-200 font-semibold transition-colors"
            title="Trigger a live Table #14 QR bill request"
          >
            <Bell className="w-3 h-3" /> Simulate QR Call
          </button>

          <button
            type="button"
            onClick={openJsonInspector}
            className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/10 hover:bg-white/20 text-slate-200 font-medium transition-colors"
            title="Inspect live temporary browser JSON store"
          >
            <Code2 className="w-3 h-3" /> JSON
          </button>

          <button
            type="button"
            disabled={resetting}
            onClick={handleReset}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/10 hover:bg-white/20 text-slate-200 font-medium transition-colors"
            title="Reset all demo data to initial seed"
          >
            <RotateCcw className="w-3 h-3" /> <span className="hidden sm:inline">Reset</span>
          </button>

          <a
            href={buyUrl}
            target="_top"
            className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded font-bold text-white transition-opacity hover:opacity-90"
            style={{ backgroundColor: '#2A5EE8' }}
          >
            Purchase License <ExternalLink className="w-3 h-3" />
          </a>
        </div>
      </div>

      {inspectOpen && (
        <div className="fixed inset-0 z-[10000] bg-black/60 flex justify-end">
          <div className="bg-slate-950 text-slate-100 w-full max-w-2xl h-full flex flex-col shadow-2xl border-l border-slate-800">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="font-bold text-sm">Temporary Browser JSON Store (Per-Visitor Isolated)</h3>
                <p className="text-[11px] text-slate-400">
                  Zero server database calls — edits stay in your browser localStorage until you click Reset.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={copyJson}
                  className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-xs inline-flex items-center gap-1"
                >
                  <Copy className="w-3.5 h-3.5" /> Copy
                </button>
                <button
                  type="button"
                  onClick={() => setInspectOpen(false)}
                  className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <pre className="flex-1 overflow-auto p-4 text-[11px] font-mono text-emerald-300 leading-relaxed">
              {jsonPreview}
            </pre>
          </div>
        </div>
      )}
    </>
  )
}
