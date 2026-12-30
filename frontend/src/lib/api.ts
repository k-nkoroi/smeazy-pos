import axios, { AxiosError, AxiosHeaders, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { useAuthStore } from '../hooks/useAuth'
import {
  getPairedHostUrl,
  getRuntimeMode,
  isAndroidRuntime,
  isTauriRuntime,
  isZeroPortMobileIpc,
  normalizeHostUrl,
  setPairedHostUrl,
  setRuntimeMode,
  type RuntimeMode,
} from './runtimeMode'

// Re-export runtime helpers so existing imports continue working cleanly
export {
  getRuntimeMode,
  setRuntimeMode,
  getPairedHostUrl,
  setPairedHostUrl,
  isZeroPortMobileIpc,
  type RuntimeMode,
}

export const isTauri = isTauriRuntime
export const isAndroid = isAndroidRuntime

const SUPA_CLOUD_KEY = 'smeazy-supabase-cloud'
const REMOTE_LIVE_URL_KEY = 'smeazy-remote-live-url'
const LOCAL_BASE = 'http://127.0.0.1:8000'
const STARTED_AT = Date.now()

export function getRemoteLiveUrl(): string | null {
  try {
    const v = localStorage.getItem(REMOTE_LIVE_URL_KEY)
    return v && v.trim() ? v.trim().replace(/\/+$/, '') : null
  } catch { return null }
}

export function setRemoteLiveUrl(url: string | null) {
  try {
    const clean = url?.trim() ? normalizeServerUrl(url) : null
    if (clean) localStorage.setItem(REMOTE_LIVE_URL_KEY, clean)
    else localStorage.removeItem(REMOTE_LIVE_URL_KEY)
  } catch { /* storage unavailable */ }
}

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
  return getPairedHostUrl()
}

export function setServerUrl(url: string | null) {
  if (url && url.trim()) {
    setPairedHostUrl(url)
    setRuntimeMode('LAN_CLIENT')
  } else {
    setPairedHostUrl(null)
    if (getRuntimeMode() === 'LAN_CLIENT') {
      setRuntimeMode(isTauriRuntime && isAndroidRuntime ? 'STANDALONE_MOBILE' : 'HOST_SERVER')
    }
  }
}

export function normalizeServerUrl(input: string): string {
  return normalizeHostUrl(input)
}

function resolveBase(): string {
  const mode = getRuntimeMode()
  if (mode === 'LAN_CLIENT') {
    const paired = getPairedHostUrl()
    if (paired) return paired
  }
  if (isZeroPortMobileIpc()) {
    return 'ipc://local'
  }
  if (isTauri) return LOCAL_BASE
  return (import.meta as any).env?.VITE_API_URL ?? '/api'
}

function emitHostConnectivity(reachable: boolean, host?: string | null) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('smeazy:host-status', { detail: { reachable, host: host ?? getPairedHostUrl() } }))
}

interface TauriLocalApiResponse {
  status: number
  headers: Record<string, string>
  body: string
  is_base64: boolean
}

function serializeParams(params: any): string {
  if (!params) return ''
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue
    sp.append(k, String(v))
  }
  return sp.toString()
}

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

async function invokeZeroPortIpc(
  method: string,
  path: string,
  query: string,
  headers: Record<string, string>,
  body: string | null,
): Promise<TauriLocalApiResponse> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<TauriLocalApiResponse>('local_api_request', {
    req: {
      method: method.toUpperCase(),
      path,
      query: query || undefined,
      headers,
      body,
      body_is_base64: false,
    },
  })
}

/**
 * Unified Transport Adapter for Axios:
 * - `STANDALONE_MOBILE` (Android Tauri): dispatches in-process via Tauri IPC `local_api_request` (ZERO port 8000!).
 * - `HOST_SERVER` (Desktop Tauri / Linux / Dev): standard HTTP to `http://127.0.0.1:8000` (or `VITE_API_URL`).
 * - `LAN_CLIENT` (Paired Wi-Fi terminal): HTTP to `pairedHostUrl` with host-reachability events.
 */
const defaultHttpAdapter = axios.getAdapter(axios.defaults.adapter)

async function unifiedAxiosAdapter(config: InternalAxiosRequestConfig): Promise<AxiosResponse> {
  if (!isZeroPortMobileIpc()) {
    try {
      const resp = await defaultHttpAdapter(config)
      if (getRuntimeMode() === 'LAN_CLIENT') emitHostConnectivity(true)
      return resp
    } catch (err: any) {
      if (getRuntimeMode() === 'LAN_CLIENT' && !err?.response) {
        emitHostConnectivity(false)
      }
      throw err
    }
  }

  // Zero-port in-process Tauri IPC on Standalone Mobile
  const rawUrl = config.url ?? '/'
  const [pathPart, inlineQuery = ''] = rawUrl.split('?')
  const cleanPath = pathPart.startsWith('/') ? pathPart : `/${pathPart}`
  const extraQuery = serializeParams(config.params)
  const query = [inlineQuery, extraQuery].filter(Boolean).join('&')

  const headers: Record<string, string> = {}
  if (config.headers) {
    const entries = typeof (config.headers as any).toJSON === 'function'
      ? Object.entries((config.headers as any).toJSON())
      : Object.entries(config.headers as any)
    for (const [k, v] of entries) {
      if (v !== undefined && v !== null) headers[k.toLowerCase()] = String(v)
    }
  }

  let bodyStr: string | null = null
  if (config.data !== undefined && config.data !== null) {
    if (typeof config.data === 'string') {
      bodyStr = config.data
      if (!headers['content-type']) headers['content-type'] = 'text/plain; charset=utf-8'
    } else {
      bodyStr = JSON.stringify(config.data)
      if (!headers['content-type']) headers['content-type'] = 'application/json'
    }
  }

  let ipcResp: TauriLocalApiResponse
  try {
    ipcResp = await invokeZeroPortIpc(config.method ?? 'GET', cleanPath, query, headers, bodyStr)
  } catch (e: any) {
    const err = new AxiosError(
      typeof e === 'string' ? e : e?.message || 'Local Android POS engine unavailable',
      'ERR_NETWORK',
      config,
    )
    throw err
  }

  let data: any
  const ct = (ipcResp.headers['content-type'] || '').toLowerCase()
  if (config.responseType === 'blob') {
    const bytes = ipcResp.is_base64
      ? base64ToUint8Array(ipcResp.body)
      : new TextEncoder().encode(ipcResp.body)
    data = new Blob([bytes.buffer as ArrayBuffer], { type: ct || 'application/octet-stream' })
  } else if (ipcResp.is_base64) {
    data = ipcResp.body
  } else if (ct.includes('application/json') || ipcResp.body.trim().startsWith('{') || ipcResp.body.trim().startsWith('[')) {
    try {
      data = ipcResp.body ? JSON.parse(ipcResp.body) : null
    } catch {
      data = ipcResp.body
    }
  } else {
    data = ipcResp.body
  }

  const response: AxiosResponse = {
    data,
    status: ipcResp.status,
    statusText: ipcResp.status >= 200 && ipcResp.status < 300 ? 'OK' : 'Error',
    headers: AxiosHeaders.from(ipcResp.headers),
    config,
  }

  if (ipcResp.status >= 200 && ipcResp.status < 300) {
    return response
  }

  throw new AxiosError(
    data?.error?.message || `Request failed with status code ${ipcResp.status}`,
    ipcResp.status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
    config,
    undefined,
    response,
  )
}

/** Back-compat unified fetch helper routing all 3 runtime modes transparently. */
export const getApiBaseUrl = resolveBase
export const apiFetch = async (endpoint: string, options: RequestInit = {}): Promise<Response> => {
  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...((options.headers as Record<string, string>) || {}),
  }

  if (isZeroPortMobileIpc()) {
    const [pathPart, query = ''] = endpoint.split('?')
    const body = typeof options.body === 'string' ? options.body : options.body ? String(options.body) : null
    const ipcResp = await invokeZeroPortIpc(options.method || 'GET', pathPart, query, headers, body)
    const rawBody = ipcResp.is_base64 ? base64ToUint8Array(ipcResp.body) : ipcResp.body
    return new Response(rawBody as BodyInit, { status: ipcResp.status, headers: ipcResp.headers })
  }

  return fetch(`${resolveBase()}${endpoint}`, { ...options, headers })
}

/**
 * Cross-platform file export helper (CSV / receipt exports):
 * Uses Tauri Save Dialog + FS plugin when running inside Tauri (including Android WebView),
 * falling back to standard browser anchor blob download on web/demo.
 */
export async function saveOrDownloadBlob(blob: Blob, filename: string): Promise<void> {
  if (isTauriRuntime) {
    try {
      const [{ save }, { writeFile }] = await Promise.all([
        import('@tauri-apps/plugin-dialog'),
        import('@tauri-apps/plugin-fs'),
      ])
      const target = await save({ defaultPath: filename })
      if (target) {
        const bytes = new Uint8Array(await blob.arrayBuffer())
        await writeFile(target, bytes)
        return
      }
      return
    } catch {
      // Fall back to WebView blob anchor if native dialog is unavailable on this Android build
    }
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

export const api = axios.create({
  baseURL: resolveBase(),
  timeout: 15000,
  adapter: unifiedAxiosAdapter,
})

api.interceptors.request.use((config) => {
  config.baseURL = resolveBase()
  const token = useAuthStore.getState().token
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

const isLocalBase = (b?: string) => !!b && /^http:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(b)

api.interceptors.response.use(r => r, async err => {
  // Desktop sidecar may take ~1-2s to listen right after app launch; retry quietly during boot window.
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
    if (getRuntimeMode() === 'LAN_CLIENT') {
      return `Cannot reach the Host Server (${getPairedHostUrl() ?? 'paired PC'}). Check Wi-Fi and that SMEazy POS is running on the host.`
    }
    if (isZeroPortMobileIpc()) {
      return err?.message || 'Local Android database engine error. Close and reopen SMEazy POS.'
    }
    return 'Cannot reach the SMEazy backend on this device. Close and reopen the app.'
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

export interface HostHealthCheckResult {
  url: string
  latencyMs: number
  status: string
  version: string
  runtimeMode?: string
  business: { id: string; name: string; industry_package: string; logo_url?: string | null } | null
  info: ServerInfo
}

/** Ask a candidate address whether it is a SMEazy server via /discovery. */
export async function probeServer(address: string, timeoutMs = 5000): Promise<{ url: string; info: ServerInfo }> {
  const url = normalizeServerUrl(address)
  const res = await axios.get(`${url}/discovery`, { timeout: timeoutMs })
  if (res.data?.app !== 'smeazy-pos') throw new Error('NOT_SMEAZY')
  return { url, info: res.data as ServerInfo }
}

/** Full connection diagnostics calling GET /health + GET /discovery with latency measurement. */
export async function testHostHealth(address: string, timeoutMs = 5000): Promise<HostHealthCheckResult> {
  const url = normalizeServerUrl(address)
  const t0 = performance.now()
  const healthRes = await axios.get(`${url}/health`, { timeout: timeoutMs })
  const latencyMs = Math.max(1, Math.round(performance.now() - t0))
  const h = healthRes.data || {}
  if (h.status !== 'healthy') throw new Error('NOT_SMEAZY')
  let info: ServerInfo
  try {
    const disc = await axios.get(`${url}/discovery`, { timeout: timeoutMs })
    if (disc.data?.app !== 'smeazy-pos') throw new Error('NOT_SMEAZY')
    info = disc.data as ServerInfo
  } catch {
    info = {
      app: 'smeazy-pos',
      version: h.version || '4.2.0',
      port: String(h.port || '8000'),
      addresses: [],
      business: h.business ?? null,
    }
  }
  return {
    url,
    latencyMs,
    status: h.status || 'healthy',
    version: info.version || h.version || '4.2.0',
    runtimeMode: h.runtime_mode,
    business: info.business ?? h.business ?? null,
    info,
  }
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
  importCsv:            (csvText: string) => api.post('/inventory/import', csvText, { headers: { 'Content-Type': 'text/csv' } }),
  exportCsv:            ()                => api.get('/inventory/export', { responseType: 'blob' }),
  importProductsCsv:    (csvText: string) => api.post('/inventory/import/products', csvText, { headers: { 'Content-Type': 'text/csv' } }),
  exportProductsCsv:    ()                => api.get('/inventory/export/products', { responseType: 'blob' }),
  importIngredientsCsv: (csvText: string) => api.post('/inventory/import/ingredients', csvText, { headers: { 'Content-Type': 'text/csv' } }),
  exportIngredientsCsv: ()                => api.get('/inventory/export/ingredients', { responseType: 'blob' }),
  importRecipesCsv:     (csvText: string) => api.post('/inventory/import/recipes', csvText, { headers: { 'Content-Type': 'text/csv' } }),
  exportRecipesCsv:     ()                => api.get('/inventory/export/recipes', { responseType: 'blob' }),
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
  status:       () => api.get('/sync/status'),
  getConfig:    () => api.get('/sync/config'),
  updateConfig: (d: {
    supabase_url?: string
    supabase_anon_key?: string
    sync_enabled?: boolean
    runtime_mode?: RuntimeMode
    device_name?: string
    auth_email?: string
    auth_password?: string
  }) => api.put('/sync/config', d),
  disconnect:   () => api.post('/sync/disconnect', {}),
  listOutbox:   (params?: { status?: string; limit?: number }) => api.get('/sync/outbox', { params }),
  retryFailed:  () => api.post('/sync/retry-failed', {}),
  pushNow:      () => api.post('/sync/push-now', {}, { timeout: 60000 }),
  pullNow:      () => api.post('/sync/pull-now', {}, { timeout: 60000 }),
  backupNow:    () => api.post('/sync/backup-now', {}, { timeout: 120000 }),
  listBackups:  () => api.get('/sync/backups'),
  restoreBackup:(d: { storage_path: string; expected_sha256?: string }) =>
    api.post('/sync/restore', d, { timeout: 180000 }),
  test:         (d?: { supabase_url?: string; supabase_key?: string; auth_email?: string; auth_password?: string }) =>
    api.post('/sync/test', d ?? {}),
  push:         () => api.post('/sync/push', {}, { timeout: 120000 }),
  pull:         () => api.post('/sync/pull', {}, { timeout: 120000 }),
  full:         () => api.post('/sync/full', {}, { timeout: 180000 }),
  bootstrap:    (d: {
    supabase_url: string
    supabase_key: string
    auth_email?: string
    auth_password?: string
    auto_sync?: boolean
    runtime_mode?: RuntimeMode
  }) => api.post('/sync/bootstrap', d, { timeout: 180000 }),
}

export const licenseApi = {
  status:           () => api.get('/license/status'),
  refresh:          () => api.post('/license/refresh', {}),
  applyToken:       (token: string) => api.post('/license/apply-token', { token }),
  activateExisting: (license_key: string) => api.post('/license/activate-existing', { license_key }),
}

export const staffRfidApi = {
  listTags: () => api.get('/staff/rfid/tags'),
  prepare:  (userId: string, d: { card_uid: string; chip_type?: string }) =>
    api.post(`/staff/${userId}/rfid/prepare`, d),
  bind:     (userId: string, d: { card_uid: string; chip_type?: string; token_hex?: string; label?: string }) =>
    api.post(`/staff/${userId}/rfid/bind`, d),
  revoke:   (tagId: string) => api.post(`/staff/rfid/tags/${tagId}/revoke`, {}),
}

export const shiftsApi = {
  list:           (params?: { status?: string; user_id?: string; start_date?: string; end_date?: string; limit?: number }) =>
    api.get('/shifts', { params }),
  listActive:     () => api.get('/shifts/active'),
  rfidTap:        (d: { card_uid: string; block4_token_hex?: string; chip_type?: string; notes?: string }) =>
    api.post('/shifts/rfid-tap', d),
  publicRfidTap:  (d: { business_id: string; card_uid: string; block4_token_hex?: string; chip_type?: string; notes?: string }) =>
    api.post('/auth/rfid-shift-tap', d),
  manualClockIn:  (d: { user_id: string; notes?: string }) => api.post('/shifts/manual-clock-in', d),
  manualClockOut: (shiftId: string, notes?: string) =>
    api.post(`/shifts/${shiftId}/manual-clock-out`, { notes }),
  exportCsv:      (params?: { status?: string; user_id?: string; start_date?: string; end_date?: string }) =>
    api.get('/shifts/export', { params, responseType: 'blob' }),
}

export const fiscalApi = {
  getConfig:      () => api.get('/fiscal/config'),
  updateConfig:   (d: {
    provider?: 'none' | 'digitax' | 'risiti_direct'
    environment?: 'sandbox' | 'production'
    enabled?: boolean
    auto_submit_on_checkout?: boolean
    digitax_business_id?: string
    api_key?: string
    clear_api_key?: boolean
    auth_header_mode?: 'bearer' | 'x_api_key'
    callback_url?: string
    webhook_secret?: string
    clear_webhook_secret?: boolean
    default_catering_levy_pct?: number
    default_service_charge_pct?: number
  }) => api.put('/fiscal/config', d),
  testConnection: () => api.post('/fiscal/test-connection', {}),
  listItems:      () => api.get('/fiscal/items'),
  updateItemMap:  (localItemId: string, d: {
    item_class_code?: string
    tax_type?: 'A' | 'B' | 'C' | 'D'
    item_type_code?: string
    quantity_unit?: string
    package_unit?: string
    catering_levy_pct?: number
  }) => api.put(`/fiscal/items/${localItemId}`, d),
  syncItem:       (localItemId: string) => api.post(`/fiscal/items/${localItemId}/sync`, {}),
  syncAllItems:   () => api.post('/fiscal/items/sync-all', {}, { timeout: 120000 }),
  listOutbox:     (params?: { status?: string; limit?: number }) => api.get('/fiscal/outbox', { params }),
  processOutbox:  () => api.post('/fiscal/outbox/process', {}, { timeout: 60000 }),
  retryFailed:    () => api.post('/fiscal/outbox/retry-failed', {}, { timeout: 60000 }),
  retryEntry:     (id: string) => api.post(`/fiscal/outbox/${id}/retry`, {}, { timeout: 60000 }),
  getOrderFiscal: (orderId: string) => api.get(`/fiscal/orders/${orderId}`),
}
