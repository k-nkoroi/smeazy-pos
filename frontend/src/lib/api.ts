import axios from 'axios'
import { useAuthStore } from '../hooks/useAuth'

// ── Where is the server? ────────────────────────────────────────────────────
// Every Tauri build (Windows and Android) carries its own backend on 127.0.0.1:8000:
//   Windows: sidecar exe.  Android: smeazy-api embedded in the app (src-tauri/src/lib.rs).
// A device can instead be PAIRED with another device's server (Join Existing Business,
// the waiter-terminal mode). A paired address in localStorage always wins.
// Plain browser/dev: VITE_API_URL or the /api proxy.
export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
export const isAndroid = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)

const SERVER_KEY = 'smeazy-server-url'
const LEGACY_IP_KEY = 'SMEAZY_PAIRED_IP'   // written by the earlier NetworkPairing.tsx
const SUPA_CLOUD_KEY = 'smeazy-supabase-cloud'
const LOCAL_BASE = 'http://127.0.0.1:8000'
const STARTED_AT = Date.now()

export interface SupabaseCloudConfig {
  url: string
  key: string
  enabled: boolean
}

export function getSupabaseCloudConfig(): SupabaseCloudConfig | null {
  try {
    const raw = localStorage.getItem(SUPA_CLOUD_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (parsed?.url && parsed?.key) return parsed
  } catch { /* storage unavailable */ }
  return null
}

export function setSupabaseCloudConfig(cfg: SupabaseCloudConfig | null) {
  try {
    if (cfg && cfg.url && cfg.key) {
      localStorage.setItem(SUPA_CLOUD_KEY, JSON.stringify({
        url: cfg.url.trim().replace(/\/+$/, ''),
        key: cfg.key.trim(),
        enabled: cfg.enabled,
      }))
    } else {
      localStorage.removeItem(SUPA_CLOUD_KEY)
    }
  } catch { /* storage unavailable */ }
}

export function getServerUrl(): string | null {
  try {
    const v = localStorage.getItem(SERVER_KEY)
    if (v) return v
    const legacy = localStorage.getItem(LEGACY_IP_KEY)
    if (legacy) return `http://${legacy}:8000`
  } catch { /* storage unavailable */ }
  return null
}
export function setServerUrl(url: string | null) {
  try {
    localStorage.removeItem(LEGACY_IP_KEY)
    url ? localStorage.setItem(SERVER_KEY, url) : localStorage.removeItem(SERVER_KEY)
  } catch { /* storage unavailable */ }
}

/** "192.168.1.20" -> "http://192.168.1.20:8000". Accepts a pasted http://host[:port] too. */
export function normalizeServerUrl(input: string): string {
  let v = input.trim().replace(/\/+$/, '')
  if (!v) return ''
  if (!/^https?:\/\//i.test(v)) v = 'http://' + v
  const hostPart = v.replace(/^https?:\/\//i, '')
  if (!hostPart.includes(':')) v += ':8000'
  return v
}

function resolveBase(): string {
  const paired = getServerUrl()
  if (paired) return paired
  if (isTauri) return LOCAL_BASE
  return (import.meta as any).env?.VITE_API_URL ?? '/api'
}

/** Back-compat for code written against the guide's getApiBaseUrl()/apiFetch(). */
export const getApiBaseUrl = resolveBase
export const apiFetch = async (endpoint: string, options: RequestInit = {}) => {
  const token = useAuthStore.getState().token
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers as Record<string, string> | undefined),
  }
  return fetch(`${resolveBase()}${endpoint}`, { ...options, headers })
}

export const api = axios.create({ baseURL: resolveBase(), timeout: 15000 })

api.interceptors.request.use((config) => {
  config.baseURL = resolveBase()
  const token = useAuthStore.getState().token
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

const isLocalBase = (b?: string) => !!b && /^http:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(b)

api.interceptors.response.use(r => r, async err => {
  // The embedded Android backend starts a moment after the webview. During the first
  // seconds a refused connection is expected, so retry quietly instead of failing the screen.
  const cfg: any = err.config
  if (cfg && !err.response && err.code === 'ERR_NETWORK' && isLocalBase(cfg.baseURL)
      && Date.now() - STARTED_AT < 20000 && (cfg.__retry ?? 0) < 10) {
    cfg.__retry = (cfg.__retry ?? 0) + 1
    await new Promise(r => setTimeout(r, 700))
    return api.request(cfg)
  }
  if (err.response?.status === 401) {
    useAuthStore.getState().logout()
    if (import.meta.env.VITE_DEMO_MODE === 'true') {
      window.location.hash = '#/login'
    } else {
      window.location.href = '/login'
    }
  }
  if (err.response?.status === 402 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('smeazy:license-disconnected', { detail: err.response.data }))
  }
  return Promise.reject(err)
})

/** Human-readable reason for a failed API call. Prefers the server's own message. */
export function apiErrorMessage(err: any, fallback: string): string {
  const serverMsg = err?.response?.data?.error?.message
  if (serverMsg) return serverMsg
  if (!err?.response) {
    return getServerUrl()
      ? 'Cannot reach the main PC. Check the Wi-Fi connection and that SMEazy POS is running there.'
      : 'Cannot reach the SMEazy backend on this device. Close and reopen the app.'
  }
  return fallback
}

export interface ServerInfo {
  app: string
  version: string
  port: string
  addresses: string[]
  business: { id: string; name: string; industry_package: string; logo_url?: string | null } | null
}

/** Ask a candidate address whether it is a SMEazy server. Uses a bare axios call so no auth/base is applied. */
export async function probeServer(address: string, timeoutMs = 5000): Promise<{ url: string; info: ServerInfo }> {
  const url = normalizeServerUrl(address)
  const res = await axios.get(`${url}/discovery`, { timeout: timeoutMs })
  if (res.data?.app !== 'smeazy-pos') throw new Error('NOT_SMEAZY')
  return { url, info: res.data as ServerInfo }
}

export const authApi = {
  register:        (d: any) => api.post('/auth/register', d),
  login:           (d: any) => api.post('/auth/login', d),
  logout:          ()       => api.post('/auth/logout'),
  pinLogin:        (d: any) => api.post('/auth/pin-login', d),
  verifyPin:       (d: any) => api.post('/auth/verify-pin', d),
  listRegisters:   ()       => api.get('/registers'),
  createRegister:  (d: any) => api.post('/registers', d),
  updateRegister:  (id: string, d: any) => api.put(`/registers/${id}`, d),
  auditLogs:       (params?: any) => api.get('/audit-logs', { params }),
  exportAuditLogs: (params?: any) => api.get('/audit-logs/export', { params, responseType: 'blob' }),
  getSettings:     ()       => api.get('/settings'),
  paymentConfig:   ()       => api.get('/payment-config'),
  membersConfig:   ()       => api.get('/members-config'),
  updateMembersConfig: (d: {
    enabled?: boolean
    provider?: 'supabase' | 'aws'
    supabase_url?: string
    supabase_anon_key?: string
    pos_staff_api_key?: string
    api_base_url?: string
    bridge_mode?: string
  }) => api.put('/members-config', d),
  membersCloudProxy: (d: {
    method: string
    url: string
    headers?: Record<string, string>
    body?: unknown
  }) => api.post('/members-cloud/proxy', d),
  updateSettings:  (d: any) => api.put('/settings', { settings: d }),
  me:              ()       => api.get('/auth/me'),
  listStaffPos:    ()       => api.get('/auth/staff'),
  listStaff:       ()       => api.get('/staff'),
  createStaff:     (d: any) => api.post('/staff', d),
  updateStaff:     (uid: string, d: any) => api.put(`/staff/${uid}`, d),
  resetPin:        (uid: string) => api.post(`/staff/${uid}/reset-pin`),
  getProfile:      ()       => api.get('/auth/profile'),
  updateProfile:   (d: any) => api.put('/auth/profile', d),
  getBusiness:     ()       => api.get('/auth/business'),
  updateBusiness:  (d: any) => api.put('/auth/business', d),
}

export const receiptTemplatesApi = {
  list:   (type?: 'receipt'|'order_note') => api.get('/settings/receipt-templates', { params: { type } }),
  create: (d: any)                        => api.post('/settings/receipt-templates', d),
  update: (id: string, d: any)            => api.put(`/settings/receipt-templates/${id}`, d),
  remove: (id: string)                    => api.delete(`/settings/receipt-templates/${id}`),
}

export const tablesApi = {
  list:               ()       => api.get('/tables'),
  create:             (d: any) => api.post('/tables', d),
  update:             (id: string, d: any) => api.put(`/tables/${id}`, d),
  delete:             (id: string) => api.delete(`/tables/${id}`),
  transfer:           (d: any) => api.post('/tables/transfer', d),
  merge:              (d: any) => api.post('/tables/merge', d),
  logServiceRequest:  (d: any) => api.post('/tables/service-requests', d),
  listServiceRequests:(params?: { status?: string; limit?: number }) => api.get('/tables/service-requests', { params }),
}

export const posApi = {
  listOrders:       ()                        => api.get('/pos/orders'),
  getOrder:         (id: string)              => api.get(`/pos/orders/${id}`),
  createOrder:      (d: any)                  => api.post('/pos/orders', d),
  addItem:          (orderId: string, d: any) => api.post(`/pos/orders/${orderId}/items`, d),
  removeItem:       (orderId: string, itemId: string) => api.delete(`/pos/orders/${orderId}/items/${itemId}`),
  updateItemQuantity: (orderId: string, itemId: string, quantity: number) => api.put(`/pos/orders/${orderId}/items/${itemId}/quantity`, { quantity }),
  setItemDiscount:  (orderId: string, itemId: string, discount: number) => api.post(`/pos/orders/${orderId}/items/${itemId}/discount`, { discount }),
  updateItemStatus: (itemId: string, d: any)  => api.put(`/pos/items/${itemId}/status`, d),
  updateWaitstaff:  (orderId: string, d: any) => api.put(`/pos/orders/${orderId}/waitstaff`, d),
  attachCustomer:   (orderId: string, d: any) => api.put(`/pos/orders/${orderId}/customer`, d),
  applyDiscount:    (orderId: string, d: { discount: number }) => api.post(`/pos/orders/${orderId}/discount`, d),
  sendToKitchen:    (orderId: string, d: any) => api.post(`/pos/orders/${orderId}/kitchen`, d),
  checkout:         (orderId: string, d: any) => api.post(`/pos/orders/${orderId}/checkout`, d),
  payTab:           (orderId: string, d: any) => api.post(`/pos/orders/${orderId}/pay`, d),
  getTabDetail:     (orderId: string)         => api.get(`/pos/orders/${orderId}/tab`),
  settleTab:        (orderId: string, d: any) => api.post(`/pos/orders/${orderId}/settle`, d),
  initiateMpesaStk: (orderId: string, d: { phone: string; amount?: number; account_reference?: string }) => api.post(`/pos/orders/${orderId}/mpesa-stk`, d),
  voidOrder:        (orderId: string)         => api.post(`/pos/orders/${orderId}/void`),
  summary:          (date?: string)           => api.get('/pos/summary', { params: { date } }),
}

export const customersApi = {
  search:  (q: string)      => api.get('/customers', { params: { search: q } }),
  list:    ()               => api.get('/customers'),
  create:  (d: any)         => api.post('/customers', d),
  get:     (id: string)     => api.get(`/customers/${id}`),
  update:  (id: string, d: { name: string; phone?: string; notes?: string }) => api.put(`/customers/${id}`, d),
}

export const ordersApi = {
  list:    (params?: any)   => api.get('/orders', { params }),
  get:     (id: string)     => api.get(`/orders/${id}`),
  reprint: (id: string)     => api.post(`/orders/${id}/reprint`),
}

export const refundsApi = {
  list:    (params?: { status?: string; order_id?: string }) => api.get('/pos/refund-requests', { params }),
  create:  (d: { order_id: string; payment_id?: string; request_type: string; amount: number; refund_method?: string; reason: string; restock_items?: boolean }) =>
    api.post('/pos/refund-requests', d),
  approve: (id: string, review_notes?: string) => api.post(`/pos/refund-requests/${id}/approve`, { review_notes }),
  reject:  (id: string, review_notes?: string) => api.post(`/pos/refund-requests/${id}/reject`, { review_notes }),
}

export const accommodationApi = {
  listRooms:   () => api.get('/accommodation/rooms'),
  createRoom:  (d: { name: string; sku?: string; nightly_rate: number; description?: string; notes?: string }) =>
    api.post('/accommodation/rooms', d),
  updateRoom:  (itemId: string, d: { name?: string; sku?: string; nightly_rate?: number; description?: string; notes?: string }) =>
    api.put(`/accommodation/rooms/${itemId}`, d),
  deleteRoom:  (itemId: string) => api.delete(`/accommodation/rooms/${itemId}`),
  setReady:    (itemId: string, notes?: string) => api.put(`/accommodation/rooms/${itemId}/ready`, { notes }),
  setReadying: (itemId: string, notes?: string) => api.put(`/accommodation/rooms/${itemId}/readying`, { notes }),
  setOccupied: (itemId: string, notes?: string) => api.put(`/accommodation/rooms/${itemId}/occupied`, { notes }),
}

export const venuesApi = {
  list:      (params?: { status?: string; include_inactive?: boolean }) => api.get('/venues', { params }),
  create:    (d: {
    name: string
    code?: string
    description?: string
    capacity_pax?: number
    pricing_unit?: 'HOURLY' | 'HALF_DAY' | 'FULL_DAY' | 'PER_EVENT' | string
    rate_kes: number
    deposit_pct?: number
    amenities?: string[]
    status?: 'READY' | 'BOOKED' | 'READYING' | 'MAINTENANCE' | string
    image_url?: string
    sort_order?: number
    notes?: string
  }) => api.post('/venues', d),
  update:    (id: string, d: {
    name?: string
    code?: string
    description?: string
    capacity_pax?: number
    pricing_unit?: string
    rate_kes?: number
    deposit_pct?: number
    amenities?: string[]
    image_url?: string
    is_active?: boolean
    sort_order?: number
    notes?: string
  }) => api.put(`/venues/${id}`, d),
  setStatus: (id: string, status: 'READY' | 'BOOKED' | 'READYING' | 'MAINTENANCE' | string, notes?: string) =>
    api.patch(`/venues/${id}/status`, { status, notes }),
  remove:    (id: string) => api.delete(`/venues/${id}`),
}

export const bookingsApi = {
  list:           (params?: { month?: string; start_date?: string; end_date?: string; booking_type?: string; venue_id?: string; status?: string; include_cancelled?: boolean }) =>
    api.get('/bookings', { params }),
  unreadCount:    () => api.get('/bookings/unread-count'),
  availability:   (params: { booking_type: 'room' | 'venue' | 'conference_hall'; item_id?: string; venue_id?: string; month?: string }) =>
    api.get('/bookings/availability', { params }),
  create:         (d: {
    booking_type: 'room' | 'venue' | 'conference_hall'
    item_id?: string
    venue_id?: string
    booking_date: string
    nights?: number
    rate_override_kes?: number
    customer_name: string
    customer_phone?: string
    customer_email?: string
    guests_count?: number
    notes?: string
    status?: string
  }) => api.post('/bookings', d),
  update:         (id: string, d: any) => api.put(`/bookings/${id}`, d),
  checkIn:        (id: string) => api.post(`/bookings/${id}/check-in`),
  acknowledge:    (id: string) => api.post(`/bookings/${id}/acknowledge`),
  acknowledgeAll: () => api.post('/bookings/acknowledge-all'),
  cancel:         (id: string) => api.post(`/bookings/${id}/cancel`),
}

export const inventoryApi = {
  listCategories: (includeInactive?: boolean) => api.get('/inventory/categories', { params: includeInactive ? { include_inactive: 'true' } : undefined }),
  createCategory: (d: any)         => api.post('/inventory/categories', d),
  updateCategory: (id: string, d: any) => api.put(`/inventory/categories/${id}`, d),
  deleteCategory: (id: string)     => api.delete(`/inventory/categories/${id}`),
  listItems:      (catId?: string, itemType?: string, excludeAccommodation?: boolean) => api.get('/inventory/items', {
    params: {
      ...(catId ? { category_id: catId } : {}),
      ...(itemType ? { item_type: itemType } : {}),
      ...(excludeAccommodation ? { exclude_accommodation: 'true' } : {}),
    },
  }),
  createItem:     (d: any)         => api.post('/inventory/items', d),
  updateItem:     (id: string, d: any) => api.put(`/inventory/items/${id}`, d),
  updatePrice:    (id: string, d: { sale_price?: number; cost_price?: number }) => api.put(`/inventory/items/${id}/price`, d),
  bulkDeleteItems: (ids: string[])     => api.post('/inventory/items/bulk-delete', { ids }),
  adjustStock:    (id: string, d: any) => api.post(`/inventory/items/${id}/adjust`, d),
  recordSpoil:    (id: string, d: any) => api.post(`/inventory/items/${id}/spoil`, d),
  getRecipe:      (id: string) => api.get(`/inventory/items/${id}/recipe`),
  setRecipe:      (id: string, d: any) => api.put(`/inventory/items/${id}/recipe`, d),
  alerts:         ()               => api.get('/inventory/alerts'),
  importCsv:      (csvText: string) => api.post('/inventory/import', csvText, { headers: { 'Content-Type': 'text/csv' } }),
  exportCsv:      ()               => api.get('/inventory/export', { responseType: 'blob' }),
  listStockTakes:    ()            => api.get('/inventory/stocktakes'),
  startStockTake:    (d: any)      => api.post('/inventory/stocktakes', d),
  getStockTake:      (id: string)  => api.get(`/inventory/stocktakes/${id}`),
  deleteStockTake:   (id: string)  => api.delete(`/inventory/stocktakes/${id}`),
  completeStockTake: (id: string)  => api.post(`/inventory/stocktakes/${id}/complete`),
  countLine:         (lineId: string, d: any) => api.put(`/inventory/stocktake-lines/${lineId}/count`, d),
  listSuppliers:  ()               => api.get('/inventory/suppliers'),
  createSupplier: (d: any)         => api.post('/inventory/suppliers', d),
  updateSupplier: (id: string, d: any) => api.put(`/inventory/suppliers/${id}`, d),
  listRequisitions:  ()            => api.get('/inventory/requisitions'),
  createRequisition: (d: any)      => api.post('/inventory/requisitions', d),
  getRequisition:    (id: string)  => api.get(`/inventory/requisitions/${id}`),
  submitRequisition: (id: string)  => api.post(`/inventory/requisitions/${id}/submit`),
  receiveLine:       (lineId: string, d: any) => api.put(`/inventory/requisition-lines/${lineId}/receive`, d),
  listBatches:       (itemId: string)         => api.get(`/inventory/items/${itemId}/batches`),
  createBatch:       (itemId: string, d: any) => api.post(`/inventory/items/${itemId}/batches`, d),
  updateBatch:       (batchId: string, d: any) => api.put(`/inventory/batches/${batchId}`, d),
  expiringBatches:   (days?: number)          => api.get('/inventory/batches/expiring', { params: { days } }),
  processBatch:      (itemId: string, d: any) => api.post(`/inventory/items/${itemId}/process`, d),
  completeProcessing: (itemId: string, d: any) => api.post(`/inventory/items/${itemId}/complete-processing`, d),
}

export const kitchenApi = {
  listActive:  ()               => api.get('/kitchen/orders'),
  acknowledge: (id: string)     => api.post(`/kitchen/orders/${id}/ack`),
  dispatch:    (itemId: string) => api.put(`/kitchen/items/${itemId}/dispatch`),
}

export const analyticsApi = {
  revenue:          (params?: any) => api.get('/analytics/revenue', { params }),
  products:         (params?: any) => api.get('/analytics/products', { params }),
  categories:       (params?: any) => api.get('/analytics/categories', { params }),
  staff:            (params?: any) => api.get('/analytics/staff', { params }),
  serviceRequests:  (params?: any) => api.get('/analytics/service-requests', { params }),
  executive:        (params?: any) => api.get('/analytics/executive', { params }),
  exportExecutive:  (params?: any) => api.get('/analytics/executive/export',  { params, responseType: 'blob' }),
  exportRevenue:    (params?: any) => api.get('/analytics/revenue/export',    { params, responseType: 'blob' }),
  exportProducts:   (params?: any) => api.get('/analytics/products/export',   { params, responseType: 'blob' }),
  exportCategories: (params?: any) => api.get('/analytics/categories/export', { params, responseType: 'blob' }),
  exportStaff:      (params?: any) => api.get('/analytics/staff/export',      { params, responseType: 'blob' }),
}

export const syncApi = {
  status:    () => api.get('/sync/status'),
  test:      (d?: { supabase_url?: string; supabase_key?: string }) => api.post('/sync/test', d ?? {}),
  push:      () => api.post('/sync/push', {}, { timeout: 120000 }),
  pull:      () => api.post('/sync/pull', {}, { timeout: 120000 }),
  full:      () => api.post('/sync/full', {}, { timeout: 180000 }),
  bootstrap: (d: { supabase_url: string; supabase_key: string; auto_sync?: boolean }) =>
    api.post('/sync/bootstrap', d, { timeout: 180000 }),
}

export const licenseApi = {
  status:           () => api.get('/license/status'),
  refresh:          () => api.post('/license/refresh', {}),
  applyToken:       (token: string) => api.post('/license/apply-token', { token }),
  activateExisting: (license_key: string) => api.post('/license/activate-existing', { license_key }),
}
