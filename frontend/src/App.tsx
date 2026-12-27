import { useEffect, lazy, Suspense } from 'react'
import { Routes, Route, Navigate } from 'react-router-dom'
import { useAuthStore, useDeviceStore } from './hooks/useAuth'
import { useLicenseStore } from './hooks/useLicenseStore'
import { can, defaultHomeForRoles, type Capability } from './lib/permissions'
import { authApi } from './lib/api'
import { useClockStore } from './lib/clock'
import { loadRemoteExecSnapshot, getClockSettingsFromSnapshot } from './lib/remoteExecStore'
import { installRemoteExecSnapshotAdapter, uninstallRemoteExecSnapshotAdapter } from './lib/remoteExecAdapter'
import { hydrateMembersConfigFromServer } from './lib/membersBridge'
import { startSyncRealtimeWakeup, stopSyncRealtimeWakeup } from './lib/syncRealtime'
import { PosLockGuard } from './components/shared/PosLockGuard'
import { LicenseGuard } from './components/shared/LicenseGuard'
import { AppErrorBoundary } from './components/shared/AppErrorBoundary'
import { Spinner } from './components/shared/Spinner'

// Route-level code splitting keeps initial load fast (especially for the Cloudflare Pages Live Demo)
const LoginPage              = lazy(() => import('./pages/LoginPage'))
const RegisterPage           = lazy(() => import('./pages/RegisterPage'))
const DashboardPage          = lazy(() => import('./pages/DashboardPage'))
const ExecutiveDashboardPage = lazy(() => import('./pages/ExecutiveDashboardPage'))
const RefundsPage            = lazy(() => import('./pages/RefundsPage'))
const OrdersPage             = lazy(() => import('./pages/OrdersPage'))
const ProfilePage            = lazy(() => import('./pages/ProfilePage'))
const StaffPage              = lazy(() => import('./pages/StaffPage'))
const RegistersPage          = lazy(() => import('./pages/RegistersPage'))
const LogsPage               = lazy(() => import('./pages/LogsPage'))
const SettingsPage           = lazy(() => import('./pages/SettingsPage'))
const AccommodationPage      = lazy(() => import('./pages/AccommodationPage'))
const BookingsPage           = lazy(() => import('./pages/BookingsPage'))
const FloorPlanPage          = lazy(() => import('./pages/FloorPlanPage'))
const PosOrderPage           = lazy(() => import('./pages/PosOrderPage'))
const KitchenPage            = lazy(() => import('./pages/KitchenPage'))
const InventoryPage          = lazy(() => import('./pages/InventoryPage'))
const AnalyticsPage          = lazy(() => import('./pages/AnalyticsPage'))
const CustomersPage          = lazy(() => import('./pages/CustomersPage'))
const MembersProgramPage     = lazy(() => import('./pages/MembersProgramPage'))

const IS_DEMO_MODE = import.meta.env.VITE_DEMO_MODE === 'true'
const DemoRibbon = IS_DEMO_MODE
  ? lazy(() => import('./demo/DemoRibbon').then(m => ({ default: m.DemoRibbon })))
  : null

function PageLoader() {
  return (
    <div className="min-h-[60vh] flex items-center justify-center">
      <Spinner size="lg" />
    </div>
  )
}

/** Requires a live session; redirects to login if the token is gone (e.g. after restart). */
function RequireAuth({ children }: { children: React.ReactNode }) {
  const token = useAuthStore(s => s.token)
  if (!token) return <Navigate to="/login" replace />
  return <>{children}</>
}

/** Requires a specific capability; falls back to the user's home if they lack it. */
function RequireCap({ cap, children }: { cap: Capability; children: React.ReactNode }) {
  const { token, user, isRemoteExec, remoteMode } = useAuthStore()
  if (!token) return <Navigate to="/login" replace />
  // Full-Functionality Executive Remote Portal: Executive & Owner accounts accessing remotely
  // (either via Cloud Snapshot Mode or Live Remote Mode) unlock all POS modules!
  if (isRemoteExec || remoteMode === 'live') {
    return <>{children}</>
  }
  if (!can(user?.roles, cap)) {
    return <Navigate to={defaultHomeForRoles(user?.roles)} replace />
  }
  return <>{children}</>
}

export default function App() {
  const token = useAuthStore(s => s.token)
  const user = useAuthStore(s => s.user)
  const isRemoteExec = useAuthStore(s => s.isRemoteExec)
  const business = useDeviceStore(s => s.business)

  useEffect(() => {
    if (!token) {
      uninstallRemoteExecSnapshotAdapter()
      useLicenseStore.getState().reset()
      return
    }
    if (isRemoteExec) {
      installRemoteExecSnapshotAdapter()
      useLicenseStore.getState().reset()
      loadRemoteExecSnapshot()
        .then(snap => {
          if (snap) {
            const bid = business?.id || snap.business.id
            useClockStore.getState().syncFromSettings(getClockSettingsFromSnapshot(snap, bid))
          }
        })
        .catch(() => {})
      return () => {
        uninstallRemoteExecSnapshotAdapter()
      }
    }
    uninstallRemoteExecSnapshotAdapter()
    authApi.paymentConfig()
      .then(r => useClockStore.getState().syncFromSettings(r.data.data))
      .catch(() => {})
    hydrateMembersConfigFromServer().catch(() => {})
    startSyncRealtimeWakeup(business?.id)
    useLicenseStore.getState().fetchStatus().catch(() => {})

    const pollId = setInterval(() => {
      useLicenseStore.getState().fetchStatus().catch(() => {})
    }, 60_000)

    const on402 = (ev: Event) => {
      const detail = (ev as CustomEvent).detail
      useLicenseStore.getState().markDisconnectedFrom402(detail)
    }
    window.addEventListener('smeazy:license-disconnected', on402)
    return () => {
      clearInterval(pollId)
      stopSyncRealtimeWakeup().catch(() => {})
      window.removeEventListener('smeazy:license-disconnected', on402)
    }
  }, [token, isRemoteExec, business?.id])

  const home = token ? (isRemoteExec ? '/executive' : defaultHomeForRoles(user?.roles)) : '/login'

  return (
    <AppErrorBoundary>
      <div className={IS_DEMO_MODE ? 'pt-[34px] min-h-screen' : undefined}>
        {IS_DEMO_MODE && DemoRibbon && (
          <Suspense fallback={null}>
            <DemoRibbon />
          </Suspense>
        )}
        <Suspense fallback={<PageLoader />}>
          <Routes>
            {/* Onboarding — only reachable if no business on device (else bounce to login) */}
            <Route path="/register" element={
              token ? <Navigate to={home} replace />
              : business ? <Navigate to="/login" replace />
              : <RegisterPage />
            } />
            <Route path="/login" element={token ? <Navigate to={home} replace /> : <LoginPage />} />

            {/* Executive-only Intelligence Dashboard (Executives & Owner — Admin excluded) */}
            <Route path="/executive" element={<RequireCap cap="executive_dashboard"><ExecutiveDashboardPage /></RequireCap>} />

            {/* Operational Dashboard-family routes — gated by capability */}
            <Route path="/dashboard" element={<RequireCap cap="dashboard"><PosLockGuard><DashboardPage /></PosLockGuard></RequireCap>} />
            <Route path="/orders"    element={<RequireCap cap="orders"><PosLockGuard><OrdersPage /></PosLockGuard></RequireCap>} />
            <Route path="/refunds"   element={<RequireCap cap="refund_request"><PosLockGuard><RefundsPage /></PosLockGuard></RequireCap>} />
            <Route path="/staff"     element={<RequireCap cap="staff"><PosLockGuard><StaffPage /></PosLockGuard></RequireCap>} />
            <Route path="/registers" element={<RequireCap cap="registers"><PosLockGuard><RegistersPage /></PosLockGuard></RequireCap>} />
            <Route path="/logs"      element={<RequireCap cap="logs"><PosLockGuard><LogsPage /></PosLockGuard></RequireCap>} />
            <Route path="/settings"  element={<RequireCap cap="settings"><PosLockGuard><SettingsPage /></PosLockGuard></RequireCap>} />
            <Route path="/accommodation" element={<RequireCap cap="accommodation"><PosLockGuard><AccommodationPage /></PosLockGuard></RequireCap>} />
            <Route path="/bookings"      element={<RequireCap cap="accommodation"><PosLockGuard><BookingsPage /></PosLockGuard></RequireCap>} />
            <Route path="/inventory" element={<RequireCap cap="inventory"><PosLockGuard><InventoryPage /></PosLockGuard></RequireCap>} />
            <Route path="/analytics" element={<RequireCap cap="analytics"><PosLockGuard><AnalyticsPage /></PosLockGuard></RequireCap>} />
            <Route path="/customers" element={<RequireCap cap="customers"><PosLockGuard><CustomersPage /></PosLockGuard></RequireCap>} />
            <Route path="/members"   element={<RequireCap cap="members"><PosLockGuard><MembersProgramPage /></PosLockGuard></RequireCap>} />

            {/* Profile — everyone with a session */}
            <Route path="/profile" element={<RequireAuth><PosLockGuard><ProfilePage /></PosLockGuard></RequireAuth>} />

            {/* POS-family routes — gated by pos capability + standalone LicenseGuard */}
            <Route path="/floor"        element={<RequireCap cap="pos"><PosLockGuard><LicenseGuard standalone><FloorPlanPage /></LicenseGuard></PosLockGuard></RequireCap>} />
            <Route path="/pos/:orderId" element={<RequireCap cap="pos"><PosLockGuard><LicenseGuard standalone><PosOrderPage /></LicenseGuard></PosLockGuard></RequireCap>} />
            <Route path="/kitchen"      element={<RequireCap cap="kitchen"><PosLockGuard><LicenseGuard standalone><KitchenPage /></LicenseGuard></PosLockGuard></RequireCap>} />

            <Route path="*" element={<Navigate to={home} replace />} />
          </Routes>
        </Suspense>
      </div>
    </AppErrorBoundary>
  )
}
