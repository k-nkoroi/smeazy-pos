import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import {
  LayoutDashboard, Grid3X3, UtensilsCrossed, Package, BarChart2, Users, User, LogOut,
  Monitor, CreditCard, ScrollText, Settings, BedDouble, CalendarDays, Wallet, FileText, Sparkles, RotateCcw, X, Nfc,
} from 'lucide-react'
import { useAuthStore, useDeviceStore } from '../../hooks/useAuth'
import { isLicenseLocked, useLicenseStore } from '../../hooks/useLicenseStore'
import { can, isExecutiveOnly } from '../../lib/permissions'
import { bookingsApi, refundsApi } from '../../lib/api'
import { createMembersApiClient, hasMembersCloudAuth, isMembersProgramEnabled } from '../../lib/membersBridge'
import clsx from 'clsx'

interface SidebarProps {
  mobileOpen?: boolean
  onClose?: () => void
}

export function Sidebar({ mobileOpen = false, onClose }: SidebarProps) {
  const location = useLocation()
  const navigate = useNavigate()
  const { user, logout, isRemoteExec, remoteMode } = useAuthStore()
  const licenseInfo = useLicenseStore(s => s.info)
  const licenseLocked = !isRemoteExec && isLicenseLocked(licenseInfo)
  const business = useDeviceStore(s => s.business)
  const roles = user?.roles
  const isRemotePortal = isRemoteExec || remoteMode === 'live'
  const execOnly = !isRemotePortal && isExecutiveOnly(roles)
  const [pendingRefunds, setPendingRefunds] = useState(0)
  const [unreadBookings, setUnreadBookings] = useState(0)
  const [pendingMembers, setPendingMembers] = useState(0)

  const canApproveRefunds = can(roles, 'refund_approve') && !isRemoteExec
  const canViewBookings = can(roles, 'accommodation') && !isRemoteExec
  const canManageMembers = can(roles, 'members') && !isRemoteExec
  useEffect(() => {
    if (!canApproveRefunds) return
    refundsApi.list({ status: 'pending' })
      .then(r => setPendingRefunds(r.data.data?.pending_count ?? 0))
      .catch(() => {})
  }, [canApproveRefunds, location.pathname])

  useEffect(() => {
    if (!canViewBookings) return
    const fetchUnread = () =>
      bookingsApi.unreadCount()
        .then(r => setUnreadBookings(r.data.data?.unread_count ?? 0))
        .catch(() => {})
    fetchUnread()
    const timer = setInterval(fetchUnread, 30000)
    return () => clearInterval(timer)
  }, [canViewBookings, location.pathname])

  useEffect(() => {
    if (!canManageMembers) return
    const fetchPendingMembers = () => {
      if (!isMembersProgramEnabled() || !hasMembersCloudAuth()) return
      const client = createMembersApiClient()
      Promise.allSettled([
        client.listRegistrationRequests('PENDING'),
        client.listManualTopUpRequests('PENDING'),
      ])
        .then(([regRes, topupRes]) => {
          const regCount = regRes.status === 'fulfilled' ? (regRes.value.pending_count ?? 0) : 0
          const topupCount = topupRes.status === 'fulfilled' ? (topupRes.value.pending_count ?? 0) : 0
          setPendingMembers(regCount + topupCount)
        })
        .catch(() => {})
    }
    fetchPendingMembers()
    const timer = setInterval(fetchPendingMembers, 45000)
    return () => clearInterval(timer)
  }, [canManageMembers, location.pathname])

  const nav: { href: string; label: string; icon: any; show: boolean; badge?: number; accent?: boolean }[] = [
    { href: '/executive',     label: 'Executive Insights', icon: Sparkles,        show: isRemotePortal || can(roles, 'executive_dashboard'), accent: true },
    { href: '/dashboard',     label: 'Dashboard',          icon: LayoutDashboard, show: isRemotePortal || can(roles, 'dashboard') },
    { href: '/orders',        label: 'Orders',             icon: FileText,        show: isRemotePortal || can(roles, 'orders') },
    { href: '/refunds',       label: 'Refunds',            icon: RotateCcw,       show: isRemotePortal || can(roles, 'refund_request'), badge: pendingRefunds },
    { href: '/floor',         label: 'Floor Plan',         icon: Grid3X3,         show: isRemotePortal || can(roles, 'pos') },
    { href: '/kitchen',       label: 'Kitchen',            icon: UtensilsCrossed, show: isRemotePortal || can(roles, 'kitchen') },
    { href: '/inventory',     label: 'Inventory',          icon: Package,         show: isRemotePortal || can(roles, 'inventory') },
    { href: '/accommodation', label: 'Accommodation',      icon: BedDouble,       show: isRemotePortal || can(roles, 'accommodation') },
    { href: '/bookings',      label: 'Bookings',           icon: CalendarDays,    show: isRemotePortal || can(roles, 'accommodation'), badge: unreadBookings },
    { href: '/customers',     label: 'Customers',          icon: Wallet,          show: isRemotePortal || can(roles, 'customers') },
    { href: '/members',       label: 'Members',            icon: Nfc,             show: (remoteMode === 'live' || (!isRemoteExec && can(roles, 'members'))) },
    { href: '/analytics',     label: 'Analytics',          icon: BarChart2,       show: isRemotePortal || can(roles, 'analytics') },
    { href: '/registers',     label: 'Registers',          icon: CreditCard,      show: isRemotePortal || can(roles, 'registers') },
    { href: '/staff',         label: 'Staff',              icon: Users,           show: isRemotePortal || can(roles, 'staff') },
    { href: '/logs',          label: 'Logs',               icon: ScrollText,      show: isRemotePortal || can(roles, 'logs') },
    { href: '/settings',      label: 'Settings',           icon: Settings,        show: isRemotePortal || can(roles, 'settings') },
  ].filter(n => n.show)

  const hasPos = !isRemoteExec && (remoteMode === 'live' || can(roles, 'pos'))

  const sidebarContent = (
    <div className="flex flex-col h-full">
      <div className="p-4 border-b border-slate-700 flex items-center justify-between gap-2 safe-top">
        <div className="flex items-center gap-3 min-w-0">
          {business?.logo_url
            ? <img src={business.logo_url} alt="logo" className="w-10 h-10 rounded-xl object-contain bg-white p-0.5 shrink-0" />
            : <div className="w-10 h-10 bg-brand-600 rounded-xl flex items-center justify-center text-white font-black text-lg shrink-0">
                {business?.name?.[0]?.toUpperCase() ?? 'S'}
              </div>}
          <div className="min-w-0">
            <p className="text-sm font-bold text-white truncate">{business?.name ?? 'SMEazy POS'}</p>
            <p className="text-[11px] text-slate-400 truncate">
              {isRemoteExec ? 'Remote Snapshot · v4.4.0' : remoteMode === 'live' ? 'Remote Live · v4.4.0' : execOnly ? 'Executive Suite · v4.4.0' : 'SMEazy POS · v4.4.0'}
            </p>
          </div>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="lg:hidden p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
            aria-label="Close navigation"
          >
            <X className="w-5 h-5" />
          </button>
        )}
      </div>

      <nav className="flex-1 p-3 space-y-0.5 overflow-y-auto">
        {nav.map(({ href, label, icon: Icon, badge, accent }) => {
          const active = location.pathname === href || location.pathname.startsWith(href + '/')
          const disabledByLicense = licenseLocked && href !== '/settings'
          if (disabledByLicense) {
            return (
              <div
                key={href}
                aria-disabled="true"
                className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg text-sm font-medium text-slate-600 opacity-40 pointer-events-none select-none cursor-not-allowed"
              >
                <span className="flex items-center gap-3 min-w-0">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{label}</span>
                </span>
              </div>
            )
          }
          return (
            <Link
              key={href}
              to={href}
              onClick={onClose}
              className={clsx(
                'flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors',
                active
                  ? (accent ? 'bg-indigo-600 text-white' : 'bg-brand-600 text-white')
                  : (accent ? 'text-indigo-300 hover:bg-indigo-950/80 hover:text-white' : 'text-slate-400 hover:bg-slate-800 hover:text-white')
              )}
            >
              <span className="flex items-center gap-3 min-w-0">
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{label}</span>
              </span>
              {badge != null && badge > 0 && (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-slate-950 shrink-0">
                  {badge}
                </span>
              )}
            </Link>
          )
        })}
      </nav>

      {/* Quick jump to POS floor for users who have both dashboard + pos */}
      {hasPos && can(roles, 'dashboard') && (
        <div className="px-3 pb-2">
          <button
            disabled={licenseLocked}
            onClick={() => { onClose?.(); navigate('/floor') }}
            className="w-full flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-35 disabled:pointer-events-none text-white text-sm font-medium transition-colors"
          >
            <Monitor className="w-4 h-4" /> Go to POS
          </button>
        </div>
      )}

      <div className="p-3 border-t border-slate-700 safe-bottom">
        <Link
          to="/profile"
          onClick={onClose}
          className="flex items-center gap-3 px-3 py-2 mb-1 rounded-lg hover:bg-slate-800 transition-colors group"
        >
          <div className="w-7 h-7 rounded-full bg-brand-600 flex items-center justify-center text-white font-bold text-xs shrink-0">
            {user?.username?.[0]?.toUpperCase()}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-white truncate">{user?.display_name ?? user?.username}</p>
            <p className="text-xs text-slate-400 capitalize truncate">
              {(user?.roles ?? []).map(r => r.replace(/_/g, ' ')).join(', ')}
            </p>
          </div>
          <User className="w-3.5 h-3.5 text-slate-500 group-hover:text-slate-300 shrink-0" />
        </Link>
        <button
          onClick={() => { onClose?.(); logout(); navigate('/login') }}
          className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium text-slate-400 hover:bg-red-900 hover:text-red-300 transition-colors"
        >
          <LogOut className="w-4 h-4" /> Sign out
        </button>
      </div>
    </div>
  )

  return (
    <>
      {/* Desktop fixed sidebar */}
      <aside className="hidden lg:flex w-56 bg-slate-900 h-dvh-screen flex-col fixed left-0 top-0 z-30 print:hidden">
        {sidebarContent}
      </aside>

      {/* Mobile / Tablet slide-over drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex print:hidden">
          <div className="fixed inset-0 bg-slate-950/70 backdrop-blur-xs" onClick={onClose} />
          <aside className="relative w-72 max-w-[82vw] bg-slate-900 h-full shadow-2xl z-10 flex flex-col">
            {sidebarContent}
          </aside>
        </div>
      )}
    </>
  )
}
