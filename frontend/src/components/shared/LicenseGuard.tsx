import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { AlertTriangle, KeyRound, Lock, LogOut, Mail, RefreshCw, Settings } from 'lucide-react'
import toast from 'react-hot-toast'
import { useAuthStore } from '../../hooks/useAuth'
import {
  formatGraceCountdown,
  isLicenseLocked,
  useLicenseStore,
} from '../../hooks/useLicenseStore'
import { can } from '../../lib/permissions'
import { apiErrorMessage } from '../../lib/api'

interface LicenseGuardProps {
  children: React.ReactNode
  /** True on standalone full-screen POS routes (/floor, /pos/:orderId, /kitchen) outside <Layout> */
  standalone?: boolean
}

function formatDateShort(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' })
}

/**
 * Enforces company-scoped offline licensing across the SMEazy POS UI:
 * - ACTIVE: renders children normally.
 * - EXPIRED_GRACE: shows a persistent calm amber banner with a live 1-second offline countdown
 *   (DD:HH:MM:SS) while keeping operations usable during the 48-hour grace period.
 * - DISCONNECTED / SUSPENDED: pins a clear renewal/support prompt (z-40, below PosLockGuard's z-[100])
 *   and visually greys out & disables all operational views while keeping Settings -> License and
 *   Logout 100% interactive.
 */
export function LicenseGuard({ children, standalone = false }: LicenseGuardProps) {
  const location = useLocation()
  const navigate = useNavigate()
  const { user, logout, isRemoteExec } = useAuthStore()
  const { info, serverOffsetMs, refreshing, fetchStatus, refreshOnline } = useLicenseStore()
  const [tickNow, setTickNow] = useState(() => Date.now())

  const isOnSettings = location.pathname === '/settings' || location.pathname.startsWith('/settings/')
  const canOpenSettings = can(user?.roles, 'settings')

  // Live 1-second tick for offline 48h grace countdown (automatically triggers status re-check at 0)
  useEffect(() => {
    if (isRemoteExec || info?.status !== 'EXPIRED_GRACE') return
    const id = setInterval(() => {
      setTickNow(Date.now())
    }, 1000)
    return () => clearInterval(id)
  }, [isRemoteExec, info?.status])

  const liveSecondsLeft = (() => {
    if (!info || info.status !== 'EXPIRED_GRACE') return 0
    if (info.grace_deadline_at) {
      const deadlineMs = Date.parse(info.grace_deadline_at)
      if (!Number.isNaN(deadlineMs)) {
        return Math.max(0, Math.floor((deadlineMs - (tickNow + serverOffsetMs)) / 1000))
      }
    }
    return Math.max(0, info.seconds_until_disconnect)
  })()

  // Once the 48h grace timer hits zero offline, re-evaluate immediately so UI locks smoothly
  useEffect(() => {
    if (!isRemoteExec && info?.status === 'EXPIRED_GRACE' && liveSecondsLeft === 0) {
      fetchStatus().catch(() => {})
    }
  }, [isRemoteExec, info?.status, liveSecondsLeft, fetchStatus])

  if (isRemoteExec || !info) {
    return <>{children}</>
  }
  if (info.is_lifetime && info.status !== 'SUSPENDED') {
    return <>{children}</>
  }

  const locked = isLicenseLocked(info)
  const shouldGreyOutChildren = locked && !isOnSettings
  const portalUrl = info.portal_url || 'https://smeazy.structellect.co.ke'
  const supportEmail = info.support_email || 'support@structellect.co.ke'

  async function handleCheckRenewal() {
    try {
      const updated = await refreshOnline()
      if (updated.status === 'ACTIVE') {
        toast.success('License renewal confirmed! SMEazy POS is active.')
      } else {
        toast('Checked licensing server — renewal not yet posted.', { icon: 'ℹ️' })
      }
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Could not reach licensing server while offline. Use an Offline Renewal Code in Settings.'))
    }
  }

  return (
    <div className={standalone ? 'min-h-screen flex flex-col' : ''}>
      {/* Legacy pre-license upgrade notice (non-blocking) */}
      {info.status === 'UNLICENSED' && !isOnSettings && canOpenSettings && (
        <div className="z-40 bg-indigo-950 text-indigo-100 border-b border-indigo-700 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs print:hidden">
          <div className="flex items-center gap-2 min-w-0">
            <KeyRound className="w-4 h-4 text-indigo-300 shrink-0" />
            <span>
              <strong>License Activation Required:</strong> Activate your SMEazy POS License Number from{' '}
              <span className="underline">{portalUrl.replace(/^https?:\/\//, '')}</span> inside Settings.
            </span>
          </div>
          <Link
            to="/settings#license"
            className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-semibold shrink-0"
          >
            Activate in Settings
          </Link>
        </div>
      )}

      {/* EXPIRED_GRACE — persistent calm amber banner with live DD:HH:MM:SS countdown */}
      {info.status === 'EXPIRED_GRACE' && (
        <div className="z-40 bg-amber-50 border-b-2 border-amber-400 text-amber-950 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs sm:text-sm print:hidden">
          <div className="flex items-start sm:items-center gap-2.5 min-w-0">
            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5 sm:mt-0" />
            <div className="min-w-0">
              <p className="font-semibold">
                Your SMEazy POS license expired on {formatDateShort(info.renewal_date)}.{' '}
                <span className="inline-flex items-center px-2 py-0.5 rounded bg-amber-200/80 text-amber-950 font-mono font-bold">
                  Disconnection in {formatGraceCountdown(liveSecondsLeft, true)}
                </span>{' '}
                without renewal.
              </p>
              <p className="text-xs text-amber-800 mt-0.5">
                Renew in your User Account at{' '}
                <a href={portalUrl} target="_blank" rel="noreferrer" className="underline font-medium">
                  {portalUrl.replace(/^https?:\/\//, '')}
                </a>{' '}
                or contact{' '}
                <a href={`mailto:${supportEmail}`} className="underline font-medium">
                  {supportEmail}
                </a>
                .
                {info.clock_rollback_warning && (
                  <span className="ml-2 font-semibold text-rose-700">
                    (System clock rollback detected — check PC date/time.)
                  </span>
                )}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleCheckRenewal}
              disabled={refreshing}
              className="px-3 py-1.5 rounded-lg bg-white border border-amber-400 hover:bg-amber-100 text-amber-950 text-xs font-semibold inline-flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              Check Renewal
            </button>
            {canOpenSettings && !isOnSettings && (
              <Link
                to="/settings#license"
                className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <Settings className="w-3.5 h-3.5" /> Settings → License
              </Link>
            )}
          </div>
        </div>
      )}

      {/* DISCONNECTED / SUSPENDED — prominent renewal & support prompt pinned above workspace */}
      {locked && (
        <div className="z-40 bg-rose-950 text-white border-b-2 border-rose-500 px-4 py-4 shadow-lg print:hidden">
          <div className="max-w-5xl mx-auto flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-600/30 border border-rose-500/60 flex items-center justify-center shrink-0">
                <Lock className="w-5 h-5 text-rose-300" />
              </div>
              <div>
                <h2 className="text-sm sm:text-base font-bold text-white">
                  {info.status === 'SUSPENDED'
                    ? 'SMEazy POS License Suspended — Operational Functions Locked'
                    : 'SMEazy POS Disconnected — Annual License Renewal Required'}
                </h2>
                <p className="text-xs sm:text-sm text-rose-100/90 mt-1">
                  {info.status === 'SUSPENDED'
                    ? 'This company license has been suspended by Structellect licensing.'
                    : `Your 48-hour grace period ended after the ${formatDateShort(info.renewal_date)} renewal date. All POS, Kitchen, Inventory, Accommodation, and Bookings operations are paused until renewed.`}
                </p>
                <p className="text-xs text-rose-200 mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1">
                  <span>
                    Renew online:{' '}
                    <a href={portalUrl} target="_blank" rel="noreferrer" className="underline font-semibold text-white">
                      {portalUrl}
                    </a>
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Mail className="w-3.5 h-3.5" />
                    Support:{' '}
                    <a href={`mailto:${supportEmail}`} className="underline font-semibold text-white">
                      {supportEmail}
                    </a>
                  </span>
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {canOpenSettings && !isOnSettings && (
                <button
                  type="button"
                  onClick={() => navigate('/settings#license')}
                  className="px-3.5 py-2 rounded-lg bg-white text-rose-950 hover:bg-rose-50 text-xs font-bold inline-flex items-center gap-1.5"
                >
                  <Settings className="w-3.5 h-3.5" /> Open Settings / Enter Renewal
                </button>
              )}
              <button
                type="button"
                onClick={handleCheckRenewal}
                disabled={refreshing}
                className="px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                Check Renewal Status
              </button>
              <button
                type="button"
                onClick={() => {
                  logout()
                  navigate('/login')
                }}
                className="px-3 py-2 rounded-lg bg-slate-900/70 hover:bg-slate-800 border border-rose-500/40 text-rose-100 text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <LogOut className="w-3.5 h-3.5" /> Log Out
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content — visually greyed out & non-interactive on operational pages when DISCONNECTED */}
      <div
        className={
          shouldGreyOutChildren
            ? `${standalone ? 'flex-1 ' : ''}grayscale opacity-50 pointer-events-none select-none transition-all`
            : standalone
              ? 'flex-1'
              : ''
        }
        aria-disabled={shouldGreyOutChildren || undefined}
      >
        {children}
      </div>
    </div>
  )
}
