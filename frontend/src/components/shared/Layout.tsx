import { useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { Menu, LayoutDashboard, FileText, Grid3X3, Package, Sparkles, User, RotateCcw, Cloud, Wifi } from 'lucide-react'
import clsx from 'clsx'
import { Sidebar } from './Sidebar'
import { TableAlertsWidget } from './TableAlertsWidget'
import { PosClock } from './PosClock'
import { LicenseGuard } from './LicenseGuard'
import { useAuthStore } from '../../hooks/useAuth'
import { isLicenseLocked, useLicenseStore } from '../../hooks/useLicenseStore'
import { can, isExecutiveOnly } from '../../lib/permissions'
import { getServerUrl, getSupabaseCloudConfig } from '../../lib/api'

export function Layout({ children }: { children: React.ReactNode }) {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const location = useLocation()
  const roles = useAuthStore(s => s.user?.roles)
  const isRemoteExec = useAuthStore(s => s.isRemoteExec)
  const licenseInfo = useLicenseStore(s => s.info)
  const licenseLocked = !isRemoteExec && isLicenseLocked(licenseInfo)
  const execOnly = isExecutiveOnly(roles) || isRemoteExec
  const pairedLan = getServerUrl()
  const cloudCfg = getSupabaseCloudConfig()

  const mobileTabs = execOnly
    ? [
        { href: '/executive', label: 'Insights', icon: Sparkles },
        { href: '/profile',   label: 'Profile',  icon: User },
      ]
    : [
        can(roles, 'dashboard')      && { href: '/dashboard', label: 'Home',      icon: LayoutDashboard },
        can(roles, 'orders')         && { href: '/orders',    label: 'Orders',    icon: FileText },
        can(roles, 'pos')            && { href: '/floor',     label: 'Floor',     icon: Grid3X3 },
        can(roles, 'inventory')      && { href: '/inventory', label: 'Stock',     icon: Package },
        can(roles, 'refund_request') && { href: '/refunds',   label: 'Refunds',   icon: RotateCcw },
      ].filter(Boolean).slice(0, 5) as { href: string; label: string; icon: any }[]

  return (
    <div className="min-h-screen bg-slate-100 print:bg-white">
      <Sidebar mobileOpen={drawerOpen} onClose={() => setDrawerOpen(false)} />
      <main className="lg:ml-56 min-h-screen pb-16 lg:pb-0 print:ml-0 print:pb-0">
        {/* Responsive Top Header Bar */}
        <header className="sticky top-0 z-20 bg-slate-900 border-b border-slate-800 px-3 sm:px-6 py-2.5 flex items-center justify-between gap-2 safe-top print:hidden">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="lg:hidden p-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 shrink-0"
              aria-label="Open menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-xs text-slate-300 font-medium truncate hidden sm:flex items-center gap-2">
              <span>{isRemoteExec ? 'SMEazy Remote Executive Portal' : execOnly ? 'SMEazy Executive Suite' : 'SMEazy POS'}</span>
              {isRemoteExec && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-cyan-950 border border-cyan-800 text-cyan-300 text-[10px] font-semibold">
                  <Cloud className="w-3 h-3" /> Read-Only JSON
                </span>
              )}
              {!isRemoteExec && cloudCfg?.enabled && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-cyan-950 border border-cyan-800 text-cyan-300 text-[10px] font-semibold">
                  <Cloud className="w-3 h-3" /> Cloud
                </span>
              )}
              {!isRemoteExec && pairedLan && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-950 border border-emerald-800 text-emerald-300 text-[10px] font-semibold">
                  <Wifi className="w-3 h-3" /> LAN
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <PosClock />
            {!execOnly && !licenseLocked && <TableAlertsWidget />}
          </div>
        </header>

        <LicenseGuard>
          <div className="p-3 sm:p-5 lg:p-6 max-w-screen-2xl mx-auto print:p-0 print:max-w-none">
            {children}
          </div>
        </LicenseGuard>
      </main>

      {/* Adaptive Mobile Bottom Navigation Bar */}
      {mobileTabs.length > 0 && (
        <nav className="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-slate-900 border-t border-slate-800 flex items-center justify-around px-1 py-1.5 safe-bottom print:hidden">
          {mobileTabs.map(({ href, label, icon: Icon }) => {
            const active = location.pathname === href || location.pathname.startsWith(href + '/')
            if (licenseLocked) {
              return (
                <span
                  key={href}
                  className="flex flex-col items-center justify-center gap-0.5 px-2.5 py-1 rounded-lg text-[11px] font-medium min-w-[56px] text-slate-600 opacity-40 pointer-events-none select-none"
                >
                  <Icon className="w-4 h-4" />
                  <span className="truncate">{label}</span>
                </span>
              )
            }
            return (
              <Link
                key={href}
                to={href}
                className={clsx(
                  'flex flex-col items-center justify-center gap-0.5 px-2.5 py-1 rounded-lg text-[11px] font-medium min-w-[56px] transition-colors',
                  active ? 'text-white bg-brand-600/90' : 'text-slate-400 hover:text-white'
                )}
              >
                <Icon className="w-4 h-4" />
                <span className="truncate">{label}</span>
              </Link>
            )
          })}
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="flex flex-col items-center justify-center gap-0.5 px-2.5 py-1 rounded-lg text-[11px] font-medium text-slate-400 hover:text-white min-w-[56px]"
          >
            <Menu className="w-4 h-4" />
            <span>More</span>
          </button>
        </nav>
      )}
    </div>
  )
}
