import { useEffect } from 'react'
import { Routes, Route, Navigate } from 'react-router-dom'
import { useAuthStore, useDeviceStore } from './hooks/useAuth'
import { can, defaultHomeForRoles, type Capability } from './lib/permissions'
import { authApi } from './lib/api'
import { useClockStore } from './lib/clock'
import { loadRemoteExecSnapshot, getClockSettingsFromSnapshot } from './lib/remoteExecStore'
import { hydrateMembersConfigFromServer } from './lib/membersBridge'
import { PosLockGuard } from './components/shared/PosLockGuard'
import LoginPage      from './pages/LoginPage'
import RegisterPage   from './pages/RegisterPage'
import DashboardPage  from './pages/DashboardPage'
import ExecutiveDashboardPage from './pages/ExecutiveDashboardPage'
import RefundsPage    from './pages/RefundsPage'
import OrdersPage     from './pages/OrdersPage'
import ProfilePage    from './pages/ProfilePage'
import StaffPage      from './pages/StaffPage'
import RegistersPage  from './pages/RegistersPage'
import LogsPage       from './pages/LogsPage'
import SettingsPage   from './pages/SettingsPage'
import AccommodationPage from './pages/AccommodationPage'
import BookingsPage   from './pages/BookingsPage'
import FloorPlanPage  from './pages/FloorPlanPage'
import PosOrderPage   from './pages/PosOrderPage'
import KitchenPage    from './pages/KitchenPage'
import InventoryPage  from './pages/InventoryPage'
import AnalyticsPage  from './pages/AnalyticsPage'
import CustomersPage  from './pages/CustomersPage'
import MembersProgramPage from './pages/MembersProgramPage'

/** Requires a live session; redirects to login if the token is gone (e.g. after restart). */
function RequireAuth({ children }: { children: React.ReactNode }) {
  const token = useAuthStore(s => s.token)
  if (!token) return <Navigate to="/login" replace />
  return <>{children}</>
}

/** Requires a specific capability; falls back to the user's home if they lack it. */
function RequireCap({ cap, children }: { cap: Capability; children: React.ReactNode }) {
  const { token, user, isRemoteExec } = useAuthStore()
  if (!token) return <Navigate to="/login" replace />
  // Remote Executive Portal sessions are strictly scoped to the Executive Dashboard
  if (isRemoteExec && cap !== 'executive_dashboard') {
    return <Navigate to="/executive" replace />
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

  // Hydrate POS clock configuration whenever a user signs in.
  // In Remote Exec mode, read from the local JSON snapshot instead of calling 127.0.0.1:8000.
  useEffect(() => {
    if (!token) return
    if (isRemoteExec) {
      loadRemoteExecSnapshot()
        .then(snap => {
          if (snap) {
            const bid = business?.id || snap.business.id
            useClockStore.getState().syncFromSettings(getClockSettingsFromSnapshot(snap, bid))
          }
        })
        .catch(() => {})
      return
    }
    authApi.paymentConfig()
      .then(r => useClockStore.getState().syncFromSettings(r.data.data))
      .catch(() => {})
    hydrateMembersConfigFromServer().catch(() => {})
  }, [token, isRemoteExec, business?.id])

  const home = token ? (isRemoteExec ? '/executive' : defaultHomeForRoles(user?.roles)) : '/login'

  return (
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

      {/* POS-family routes — gated by pos capability */}
      <Route path="/floor"        element={<RequireCap cap="pos"><PosLockGuard><FloorPlanPage /></PosLockGuard></RequireCap>} />
      <Route path="/pos/:orderId" element={<RequireCap cap="pos"><PosLockGuard><PosOrderPage /></PosLockGuard></RequireCap>} />
      <Route path="/kitchen"      element={<RequireCap cap="kitchen"><PosLockGuard><KitchenPage /></PosLockGuard></RequireCap>} />

      <Route path="*" element={<Navigate to={home} replace />} />
    </Routes>
  )
}
