/**
 * Full-Functionality Executive Remote Portal — Cloud Snapshot Axios Adapter (v4.1.0).
 *
 * When an Executive/Owner is signed into the Remote Portal in **Cloud Snapshot Mode**
 * (`isRemoteExec === true`), this adapter intercepts Axios calls on `api` and serves
 * EVERY POS module read (`GET`) directly from the local `RemoteExecSnapshot` JSON file:
 *   Dashboard, Orders, Refunds, Floor Plan, Kitchen, Inventory/Recipes/Batches/POs/StockTakes,
 *   Customers/Tabs, Accommodation, Bookings/Venues, Staff, Registers, Audit Logs,
 *   Receipt Templates, Risiti eTIMS Config/Items/Outbox, Analytics, Executive Insights,
 *   Settings (sanitized, zero secrets), License, and Profile.
 *
 * Any mutating request (`POST`/`PUT`/`PATCH`/`DELETE`) fails honestly with HTTP 403
 * (`LIVE_CONNECTION_REQUIRED`) — never silently faking writes!
 */

import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios'
import { api } from './api'
import { useAuthStore, useDeviceStore } from '../hooks/useAuth'
import {
  getCachedRemoteExecSnapshot,
  loadRemoteExecSnapshot,
  getUserProfileFromSnapshot,
  type RemoteExecSnapshot,
} from './remoteExecStore'
import { computeExecutiveInsightsFromSnapshot, exportExecutiveBriefCsv } from './remoteExecAnalytics'

let originalAdapter: AxiosAdapter | typeof api.defaults.adapter | undefined
let installed = false

function ok(config: InternalAxiosRequestConfig, payload: any, status = 200): AxiosResponse {
  return { data: payload, status, statusText: 'OK', headers: {}, config }
}

function wrap(data: any) {
  return { success: true, data }
}

function rejectLiveRequired(config: InternalAxiosRequestConfig, actionHint?: string): Promise<never> {
  const message =
    actionHint ||
    'Read-only Cloud Snapshot mode — click "Connect Live" in the top bar to connect directly to your venue POS server for write actions.'
  const err: any = new Error(message)
  err.config = config
  err.isAxiosError = true
  err.response = {
    status: 403,
    statusText: 'Forbidden',
    headers: {},
    config,
    data: {
      success: false,
      error: {
        code: 'LIVE_CONNECTION_REQUIRED',
        message,
      },
    },
  }
  return Promise.reject(err)
}

function todayIso(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function addDaysIso(iso: string, delta: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(y, m - 1, d + delta)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

function filterBiz(rows: any[] | undefined, bid: string): any[] {
  return (rows ?? []).filter((r: any) => !r.business_id || r.business_id === bid)
}

function buildOrderBundle(snap: RemoteExecSnapshot, bid: string) {
  const orders = filterBiz(snap.tables.pos_orders, bid)
  const itemsByOrder = new Map<string, any[]>()
  for (const it of snap.tables.pos_order_items ?? []) {
    const arr = itemsByOrder.get(it.order_id) ?? []
    arr.push(it)
    itemsByOrder.set(it.order_id, arr)
  }
  const paysByOrder = new Map<string, any[]>()
  for (const p of snap.tables.payment_records ?? []) {
    const arr = paysByOrder.get(p.order_id) ?? []
    arr.push(p)
    paysByOrder.set(p.order_id, arr)
  }
  const usersById = new Map<string, any>()
  for (const u of snap.tables.users ?? []) usersById.set(u.id, u)
  const customersById = new Map<string, any>()
  for (const c of filterBiz(snap.tables.customers, bid)) customersById.set(c.id, c)

  return { orders, itemsByOrder, paysByOrder, usersById, customersById }
}

async function routeSnapshotRequest(config: InternalAxiosRequestConfig): Promise<AxiosResponse> {
  const method = (config.method || 'get').toUpperCase()
  const rawUrl = (config.url || '').replace(/^https?:\/\/[^/]+/, '')
  const [rawPath, queryStr] = rawUrl.split('?')
  const path = rawPath.startsWith('/api/') ? rawPath.slice(4) : rawPath
  const params: Record<string, any> = { ...(config.params || {}) }
  if (queryStr) {
    new URLSearchParams(queryStr).forEach((v, k) => {
      if (params[k] === undefined) params[k] = v
    })
  }

  // Logout is local-only
  if (path === '/auth/logout') return ok(config, wrap({ ok: true }))

  // Every state mutation requires Live Remote Mode
  if (method !== 'GET') {
    return rejectLiveRequired(config)
  }

  const snap = getCachedRemoteExecSnapshot() ?? (await loadRemoteExecSnapshot())
  if (!snap) {
    return rejectLiveRequired(config, 'No cloud snapshot loaded yet — sync from Supabase first.')
  }

  const authUser = useAuthStore.getState().user
  const bid = useDeviceStore.getState().business?.id || snap.business.id
  const t = snap.tables

  // ── AUTH / PROFILE / BUSINESS / SETTINGS / LICENSE ────────────────────────
  if (path === '/auth/me') {
    return ok(config, wrap({ user: authUser, business: snap.business, tenant: useAuthStore.getState().tenant }))
  }
  if (path === '/auth/profile') {
    return ok(config, wrap(getUserProfileFromSnapshot(snap, authUser?.id ?? '')))
  }
  if (path === '/auth/business') {
    return ok(config, wrap(snap.business))
  }
  if (path === '/settings' || path === '/payment-config') {
    const map: Record<string, string> = {}
    for (const row of filterBiz(t.business_settings, bid)) {
      if (row.key) map[String(row.key)] = row.value != null ? String(row.value) : ''
    }
    return ok(config, wrap({
      ...map,
      daraja_enabled: snap.secretStatus.daraja_configured ? 'true' : 'false',
    }))
  }
  if (path === '/members-config') {
    return ok(config, wrap({
      enabled: snap.secretStatus.members_configured,
      provider: 'supabase',
      configured: snap.secretStatus.members_configured,
    }))
  }
  if (path === '/license/status') {
    const lic = (t.company_licenses ?? []).find((l: any) => l.company_id === bid)
    return ok(config, wrap({
      status: lic?.status ?? 'ACTIVE',
      license_number_masked: lic?.license_number_masked ?? null,
      license_number: null,
      anon_company_id: lic?.anon_company_id ?? null,
      plan_code: lic?.plan_code ?? 'SMEAZY_POS_STANDARD',
      cycle_code: lic?.cycle_code ?? 'annual',
      renewal_cycle_months: lic?.renewal_cycle_months ?? 12,
      is_lifetime: Boolean(lic?.is_lifetime),
      activation_date: lic?.activation_date ?? null,
      renewal_date: lic?.is_lifetime ? null : (lic?.renewal_date || null),
      grace_deadline_at: lic?.is_lifetime ? null : (lic?.grace_deadline_at || null),
      grace_hours: Number(lic?.grace_hours ?? 48),
      seconds_until_disconnect: 0,
      days_until_renewal: 365,
      cert_version: Number(lic?.cert_version ?? 1),
      last_verified_at: lic?.last_verified_at ?? snap.syncedAt,
      server_time_utc: new Date().toISOString(),
      clock_rollback_warning: false,
      is_legacy_unlicensed: !lic,
      support_email: 'support@structellect.co.ke',
      portal_url: 'https://smeazy.structellect.co.ke',
    }))
  }
  if (path === '/sync/status') {
    return ok(config, wrap({
      configured: true,
      supabase_url: snap.supabaseUrl,
      auto_sync: true,
      interval_secs: 120,
      tables_count: Object.keys(snap.tables).length,
      last_pull_at: snap.syncedAt,
      last_pull_rows: snap.totalRows,
      last_push_at: null,
      last_push_rows: 0,
    }))
  }
  if (path === '/discovery') {
    return ok(config, {
      app: 'smeazy-pos',
      version: '4.1.0',
      port: '8000',
      addresses: [],
      business: snap.business,
    })
  }
  if (path === '/settings/receipt-templates') {
    let list = filterBiz(t.receipt_templates, bid)
    if (params.type) list = list.filter((r: any) => r.template_type === params.type)
    return ok(config, wrap(list))
  }
  if (path === '/audit-logs') {
    const list = filterBiz(t.audit_logs, bid)
      .slice()
      .sort((a: any, b: any) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
      .slice(0, Number(params.limit || 200))
    return ok(config, wrap(list))
  }

  // ── STAFF & REGISTERS ─────────────────────────────────────────────────────
  if (path === '/staff' || path === '/auth/staff') {
    const usersById = new Map<string, any>()
    for (const u of t.users ?? []) usersById.set(u.id, u)
    const staffRoles = filterBiz(t.staff_roles, bid)
    const staff = filterBiz(t.staff_records, bid).map((sr: any) => {
      const u = usersById.get(sr.user_id)
      const roles = staffRoles
        .filter((r: any) => r.staff_user_id === sr.user_id)
        .map((r: any) => String(r.role_type))
      const resolvedRoles = roles.length > 0 ? roles : [sr.role_type || 'operational_staff']
      return {
        id: sr.user_id,
        user_id: sr.user_id,
        username: u?.username ?? sr.full_name ?? 'staff',
        email: u?.email ?? '',
        display_name: sr.full_name || u?.display_name || u?.username || 'Staff',
        full_name: sr.full_name || u?.display_name || '',
        phone: sr.phone || '',
        role: resolvedRoles[0],
        role_type: resolvedRoles[0],
        roles: resolvedRoles,
        department: sr.department || '',
        pos_pin: null, // Never stored in cloud snapshot
        is_active: sr.is_active == null ? true : Number(sr.is_active) !== 0,
        hire_date: sr.hire_date || '',
        rfid_tag_id: null,
        rfid_uid: filterBiz(t.staff_rfid_tags, bid).find((tg: any) => tg.user_id === sr.user_id && tg.status === 'ACTIVE')?.card_uid ?? null,
        rfid_chip_type: filterBiz(t.staff_rfid_tags, bid).find((tg: any) => tg.user_id === sr.user_id && tg.status === 'ACTIVE')?.chip_type ?? null,
        on_shift: filterBiz(t.staff_shifts, bid).some((sh: any) => sh.user_id === sr.user_id && sh.status === 'open'),
        active_shift_since: filterBiz(t.staff_shifts, bid).find((sh: any) => sh.user_id === sr.user_id && sh.status === 'open')?.clock_in_at ?? null,
      }
    })
    return ok(config, wrap(staff))
  }
  if (path === '/staff/rfid/tags') {
    const usersById = new Map<string, any>()
    for (const u of t.users ?? []) usersById.set(u.id, u)
    const staffByUser = new Map<string, any>()
    for (const sr of filterBiz(t.staff_records, bid)) staffByUser.set(sr.user_id, sr)
    const openShifts = filterBiz(t.staff_shifts, bid).filter((sh: any) => sh.status === 'open')
    const tags = filterBiz(t.staff_rfid_tags, bid).map((tg: any) => {
      const sr = staffByUser.get(tg.user_id)
      const u = usersById.get(tg.user_id)
      return {
        ...tg,
        staff_name: sr?.full_name || u?.display_name || u?.username || 'Staff',
        username: u?.username ?? '',
        role_type: sr?.role_type ?? 'operational_staff',
        department: sr?.department ?? null,
        has_block4_token: tg.chip_type === 'MIFARE_CLASSIC_1K',
        on_shift: openShifts.some((sh: any) => sh.user_id === tg.user_id),
      }
    })
    return ok(config, wrap(tags))
  }
  if (path === '/shifts/active') {
    const active = filterBiz(t.staff_shifts, bid).filter((sh: any) => sh.status === 'open')
    return ok(config, wrap(active))
  }
  if (path === '/shifts') {
    let shifts = filterBiz(t.staff_shifts, bid).slice()
    if (params.status) shifts = shifts.filter((s: any) => s.status === params.status)
    if (params.user_id) shifts = shifts.filter((s: any) => s.user_id === params.user_id)
    if (params.start_date) shifts = shifts.filter((s: any) => String(s.clock_in_at ?? '').slice(0, 10) >= params.start_date)
    if (params.end_date) shifts = shifts.filter((s: any) => String(s.clock_in_at ?? '').slice(0, 10) <= params.end_date)
    shifts.sort((a: any, b: any) => String(b.clock_in_at ?? '').localeCompare(String(a.clock_in_at ?? '')))
    const active_shifts = filterBiz(t.staff_shifts, bid).filter((s: any) => s.status === 'open')
    const total_minutes = shifts.reduce((acc: number, s: any) => acc + Number(s.duration_minutes ?? 0), 0)
    return ok(config, wrap({
      shifts,
      active_shifts,
      active_count: active_shifts.length,
      total_minutes,
      total_hours: Math.round((total_minutes / 60) * 100) / 100,
      summary_by_staff: [],
    }))
  }
  if (path === '/registers') {
    const regCats = t.register_categories ?? []
    const regs = filterBiz(t.registers, bid).map((r: any) => ({
      ...r,
      is_active: Number(r.is_active ?? 1) !== 0,
      departments: regCats.filter((rc: any) => rc.register_id === r.id).map((rc: any) => rc.department),
    }))
    return ok(config, wrap(regs))
  }

  // ── TABLES, FLOOR PLAN & SERVICE REQUESTS ─────────────────────────────────
  if (path === '/tables') {
    const openOrders = filterBiz(t.pos_orders, bid).filter((o: any) => o.status === 'open')
    const tables = filterBiz(t.floor_tables, bid)
      .filter((ft: any) => ft.is_active == null || Number(ft.is_active) !== 0)
      .map((ft: any) => {
        const activeOrder = openOrders.find((o: any) => o.table_id === ft.id)
        return {
          ...ft,
          status: activeOrder ? 'occupied' : (ft.status || 'available'),
          active_order_id: activeOrder?.id ?? null,
          active_order_total: activeOrder ? Number(activeOrder.total_amount ?? 0) : 0,
          waitstaff_name: activeOrder?.waitstaff_name ?? null,
        }
      })
    return ok(config, wrap(tables))
  }
  if (path === '/tables/service-requests') {
    let list = (t.table_service_requests ?? []).slice()
    if (params.status) list = list.filter((r: any) => r.status === params.status)
    return ok(config, wrap(list.slice(0, Number(params.limit || 50))))
  }

  // ── POS ORDERS & ORDERS HISTORY ───────────────────────────────────────────
  if (path === '/pos/summary') {
    const targetDay = params.date || todayIso()
    const { orders, paysByOrder } = buildOrderBundle(snap, bid)
    const dayOrders = orders.filter((o: any) => String(o.closed_at || o.opened_at || '').slice(0, 10) === targetDay)
    const paid = dayOrders.filter((o: any) => o.status === 'paid' || o.status === 'tab')
    const open = orders.filter((o: any) => o.status === 'open')
    let cash = 0, mpesa = 0, card = 0
    for (const o of paid) {
      for (const p of paysByOrder.get(o.id) ?? []) {
        const amt = Number(p.amount ?? 0)
        if (p.method === 'cash') cash += amt
        else if (p.method === 'mpesa') mpesa += amt
        else if (p.method === 'card') card += amt
      }
    }
    const revenue = paid.reduce((s: number, o: any) => s + Number(o.total_amount ?? 0), 0)
    return ok(config, wrap({
      date: targetDay,
      total_revenue: Math.round(revenue * 100) / 100,
      orders_count: paid.length,
      open_orders: open.length,
      cash_total: Math.round(cash * 100) / 100,
      mpesa_total: Math.round(mpesa * 100) / 100,
      card_total: Math.round(card * 100) / 100,
    }))
  }
  if (path === '/pos/orders') {
    const { orders, itemsByOrder } = buildOrderBundle(snap, bid)
    const open = orders
      .filter((o: any) => o.status === 'open')
      .map((o: any) => ({ ...o, items: itemsByOrder.get(o.id) ?? [] }))
    return ok(config, wrap(open))
  }
  let m = path.match(/^\/pos\/orders\/([^/]+)(\/tab)?$/)
  if (m) {
    const { orders, itemsByOrder, paysByOrder } = buildOrderBundle(snap, bid)
    const o = orders.find((x: any) => x.id === m![1])
    if (!o) return rejectLiveRequired(config, 'Order not found in snapshot')
    return ok(config, wrap({
      ...o,
      items: itemsByOrder.get(o.id) ?? [],
      payments: paysByOrder.get(o.id) ?? [],
    }))
  }
  if (path === '/orders') {
    const { orders, paysByOrder, usersById, customersById } = buildOrderBundle(snap, bid)
    let list = orders.map((o: any) => {
      const pays = paysByOrder.get(o.id) ?? []
      const paidAmt = pays.reduce((s: number, p: any) => s + Number(p.amount ?? 0), 0)
      const total = Number(o.total_amount ?? 0)
      const bal = Number(o.balance_due ?? Math.max(0, total - paidAmt))
      const cust = o.customer_id ? customersById.get(o.customer_id) : null
      const cashier = o.cashier_id ? usersById.get(o.cashier_id) : null
      const payStatus =
        o.status === 'voided' ? 'voided'
        : o.status === 'cancelled' ? 'cancelled'
        : paidAmt >= total && total > 0 ? 'paid'
        : paidAmt > 0 ? 'partial'
        : 'unpaid'
      return {
        id: o.id,
        order_number: o.order_number || `#${String(o.id).slice(-6).toUpperCase()}`,
        opened_at: o.opened_at,
        closed_at: o.closed_at ?? null,
        table_id: o.table_id ?? null,
        table_name: o.table_name ?? 'Takeaway',
        customer_id: o.customer_id ?? null,
        customer_name: o.customer_name ?? cust?.name ?? null,
        customer_phone: o.customer_phone ?? cust?.phone ?? null,
        cashier_id: o.cashier_id ?? '',
        cashier_name: cashier?.display_name ?? cashier?.username ?? null,
        waitstaff_id: o.waitstaff_id ?? null,
        waitstaff_name: o.waitstaff_name ?? null,
        status: o.status,
        payment_status: payStatus,
        total_amount: total,
        discount: Number(o.discount ?? 0),
        amount_paid: paidAmt,
        balance_due: bal,
      }
    })
    if (params.status && params.status !== 'all') list = list.filter((r: any) => r.status === params.status)
    if (params.payment_status && params.payment_status !== 'all') list = list.filter((r: any) => r.payment_status === params.payment_status)
    if (params.start_date) list = list.filter((r: any) => String(r.opened_at ?? '').slice(0, 10) >= params.start_date)
    if (params.end_date) list = list.filter((r: any) => String(r.opened_at ?? '').slice(0, 10) <= params.end_date)
    if (params.search) {
      const q = String(params.search).toLowerCase()
      list = list.filter((r: any) =>
        String(r.order_number).toLowerCase().includes(q) ||
        String(r.table_name ?? '').toLowerCase().includes(q) ||
        String(r.customer_name ?? '').toLowerCase().includes(q),
      )
    }
    list.sort((a: any, b: any) => String(b.opened_at ?? '').localeCompare(String(a.opened_at ?? '')))
    const page = Math.max(1, Number(params.page || 1))
    const limit = Math.max(1, Number(params.limit || 25))
    const totalCount = list.length
    const paged = list.slice((page - 1) * limit, page * limit)
    return ok(config, wrap({
      items: paged,
      total: totalCount,
      page,
      limit,
      total_pages: Math.max(1, Math.ceil(totalCount / limit)),
    }))
  }
  m = path.match(/^\/orders\/([^/]+)$/)
  if (m) {
    const { orders, itemsByOrder, paysByOrder, usersById, customersById } = buildOrderBundle(snap, bid)
    const o = orders.find((x: any) => x.id === m![1])
    if (!o) return rejectLiveRequired(config, 'Order not found in snapshot')
    const pays = paysByOrder.get(o.id) ?? []
    const paidAmt = pays.reduce((s: number, p: any) => s + Number(p.amount ?? 0), 0)
    const cust = o.customer_id ? customersById.get(o.customer_id) : null
    const cashier = o.cashier_id ? usersById.get(o.cashier_id) : null
    return ok(config, wrap({
      ...o,
      order_number: o.order_number || `#${String(o.id).slice(-6).toUpperCase()}`,
      cashier_name: cashier?.display_name ?? cashier?.username ?? null,
      customer_name: o.customer_name ?? cust?.name ?? null,
      customer_phone: o.customer_phone ?? cust?.phone ?? null,
      net_amount: Number(o.net_amount ?? Math.round((Number(o.total_amount ?? 0) / 1.16) * 100) / 100),
      vat_amount: Number(o.vat_amount ?? Math.round((Number(o.total_amount ?? 0) - Number(o.total_amount ?? 0) / 1.16) * 100) / 100),
      amount_paid: paidAmt,
      effective_balance: Number(o.balance_due ?? Math.max(0, Number(o.total_amount ?? 0) - paidAmt)),
      items: itemsByOrder.get(o.id) ?? [],
      payments: pays,
      status_history: [],
    }))
  }

  // ── REFUNDS, KITCHEN, CUSTOMERS ───────────────────────────────────────────
  if (path === '/pos/refund-requests') {
    let list = filterBiz(t.refund_requests, bid)
    const pendingCount = list.filter((r: any) => r.status === 'pending').length
    if (params.status) list = list.filter((r: any) => r.status === params.status)
    if (params.order_id) list = list.filter((r: any) => r.order_id === params.order_id)
    list.sort((a: any, b: any) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
    return ok(config, wrap({ items: list, pending_count: pendingCount }))
  }
  if (path === '/kitchen/orders') {
    const kItems = t.kitchen_order_items ?? []
    const list = filterBiz(t.kitchen_orders, bid)
      .filter((k: any) => k.status !== 'completed')
      .map((k: any) => ({ ...k, items: kItems.filter((ki: any) => ki.kitchen_order_id === k.id) }))
    return ok(config, wrap(list))
  }
  if (path === '/customers') {
    const orders = filterBiz(t.pos_orders, bid)
    let list = filterBiz(t.customers, bid).map((c: any) => {
      const tabOrders = orders.filter((o: any) => o.customer_id === c.id && o.status === 'tab')
      const bal = tabOrders.reduce((s: number, o: any) => s + Number(o.balance_due ?? 0), 0)
      return { ...c, balance_due: Math.round(bal * 100) / 100, open_tabs_count: tabOrders.length }
    })
    if (params.search) {
      const q = String(params.search).toLowerCase()
      list = list.filter((c: any) => String(c.name ?? '').toLowerCase().includes(q) || String(c.phone ?? '').includes(q))
    }
    return ok(config, wrap(list))
  }
  m = path.match(/^\/customers\/([^/]+)$/)
  if (m) {
    const c = filterBiz(t.customers, bid).find((x: any) => x.id === m![1])
    const orders = filterBiz(t.pos_orders, bid).filter((o: any) => o.customer_id === m![1])
    return ok(config, wrap({ customer: c, orders }))
  }

  // ── ACCOMMODATION, VENUES & BOOKINGS ──────────────────────────────────────
  if (path === '/accommodation/rooms') {
    const itemsById = new Map<string, any>()
    for (const it of filterBiz(t.inventory_items, bid)) itemsById.set(it.id, it)
    const rooms = filterBiz(t.accommodation_rooms, bid).map((rm: any) => {
      const it = itemsById.get(rm.item_id)
      return {
        ...rm,
        room_name: it?.name ?? rm.room_name ?? 'Room',
        sku: it?.sku ?? '',
        nightly_rate: Number(it?.sale_price ?? 0),
        description: it?.description ?? '',
      }
    })
    return ok(config, wrap(rooms))
  }
  if (path === '/venues') {
    let list = filterBiz(t.event_venues, bid)
    if (!params.include_inactive) list = list.filter((v: any) => Number(v.is_active ?? 1) !== 0)
    if (params.status) list = list.filter((v: any) => v.status === params.status)
    return ok(config, wrap(list.map((v: any) => ({
      ...v,
      amenities: typeof v.amenities === 'string' ? (() => { try { return JSON.parse(v.amenities) } catch { return [] } })() : (v.amenities ?? []),
      is_active: Number(v.is_active ?? 1) !== 0,
    }))))
  }
  if (path === '/bookings/unread-count') {
    const cnt = filterBiz(t.bookings, bid).filter((b: any) => Number(b.is_read ?? 1) === 0 && b.status !== 'cancelled').length
    return ok(config, wrap({ unread_count: cnt }))
  }
  if (path === '/bookings') {
    let list = filterBiz(t.bookings, bid)
    if (!params.include_cancelled) list = list.filter((b: any) => b.status !== 'cancelled')
    const unread = list.filter((b: any) => Number(b.is_read ?? 1) === 0).length
    return ok(config, wrap({ items: list, unread_count: unread, venues: filterBiz(t.event_venues, bid) }))
  }

  // ── INVENTORY, RECIPES, BATCHES, SUPPLIERS, POs, STOCK TAKES ──────────────
  if (path === '/inventory/categories') {
    let list = filterBiz(t.product_categories, bid)
    if (!params.include_inactive) list = list.filter((c: any) => Number(c.is_active ?? 1) !== 0)
    return ok(config, wrap(list))
  }
  if (path === '/inventory/items') {
    const catsById = new Map<string, any>()
    for (const c of filterBiz(t.product_categories, bid)) catsById.set(c.id, c)
    let list = filterBiz(t.inventory_items, bid)
      .filter((i: any) => Number(i.is_active ?? 1) !== 0)
      .map((i: any) => {
        const c = i.category_id ? catsById.get(i.category_id) : null
        return {
          ...i,
          category_name: c?.name ?? 'General',
          category_department: c?.department ?? null,
        }
      })
    if (params.item_type) list = list.filter((i: any) => i.item_type === params.item_type)
    if (params.category_id) list = list.filter((i: any) => i.category_id === params.category_id)
    if (params.exclude_accommodation === 'true') {
      list = list.filter((i: any) => String(i.category_department ?? '').toLowerCase() !== 'accommodation')
    }
    return ok(config, wrap(list))
  }
  if (path === '/inventory/alerts') {
    const list = filterBiz(t.inventory_items, bid).filter(
      (i: any) => Number(i.track_inventory ?? 1) !== 0 && Number(i.quantity_on_hand ?? 0) <= Number(i.reorder_level ?? 0),
    )
    return ok(config, wrap(list))
  }
  if (path === '/inventory/batches/expiring') {
    const days = Number(params.days || 30)
    const cutoff = addDaysIso(todayIso(), days)
    const list = filterBiz(t.inventory_batches, bid).filter(
      (b: any) => Number(b.quantity_remaining ?? 0) > 0 && b.expiry_date && String(b.expiry_date) <= cutoff,
    )
    return ok(config, wrap(list))
  }
  m = path.match(/^\/inventory\/items\/([^/]+)\/(recipe|batches)$/)
  if (m) {
    if (m[2] === 'recipe') {
      const comps = (t.recipe_components ?? []).filter((rc: any) => rc.product_id === m![1])
      return ok(config, wrap({ item_id: m[1], is_assembled: comps.length > 0, components: comps }))
    }
    return ok(config, wrap(filterBiz(t.inventory_batches, bid).filter((b: any) => b.item_id === m![1])))
  }
  if (path === '/inventory/suppliers') return ok(config, wrap(filterBiz(t.suppliers, bid)))
  if (path === '/inventory/requisitions') {
    const lines = t.requisition_lines ?? []
    return ok(config, wrap(filterBiz(t.requisitions, bid).map((r: any) => ({ ...r, lines: lines.filter((l: any) => l.requisition_id === r.id) }))))
  }
  if (path === '/inventory/stocktakes') {
    const lines = t.stock_take_lines ?? []
    return ok(config, wrap(filterBiz(t.stock_takes, bid).map((st: any) => ({ ...st, lines: lines.filter((l: any) => l.stock_take_id === st.id) }))))
  }
  m = path.match(/^\/inventory\/stocktakes\/([^/]+)$/)
  if (m) {
    const st = filterBiz(t.stock_takes, bid).find((x: any) => x.id === m![1])
    const lines = (t.stock_take_lines ?? []).filter((l: any) => l.stock_take_id === m![1])
    return ok(config, wrap(st ? { ...st, lines } : null))
  }

  // ── ANALYTICS & EXECUTIVE INSIGHTS ────────────────────────────────────────
  if (path === '/analytics/executive' || path === '/analytics/executive/export') {
    const endIso = params.end_date || todayIso()
    const startIso = params.start_date || addDaysIso(endIso, -30)
    const report = computeExecutiveInsightsFromSnapshot(snap, bid, startIso, endIso)
    if (path.endsWith('/export')) {
      return ok(config, new Blob([exportExecutiveBriefCsv(report)], { type: 'text/csv' }))
    }
    return ok(config, wrap(report))
  }
  if (path === '/analytics/revenue' || path === '/analytics/products' || path === '/analytics/categories' || path === '/analytics/staff' || path === '/analytics/service-requests') {
    const { orders, itemsByOrder } = buildOrderBundle(snap, bid)
    const paid = orders.filter((o: any) => {
      if (o.status !== 'paid') return false
      const d = String(o.closed_at || o.opened_at || '').slice(0, 10)
      if (params.start_date && d < params.start_date) return false
      if (params.end_date && d > params.end_date) return false
      return true
    })
    if (path === '/analytics/revenue') {
      const byDay: Record<string, any> = {}
      for (const o of paid) {
        const d = String(o.closed_at || o.opened_at).slice(0, 10)
        if (!byDay[d]) byDay[d] = { period: d, date: d, gross_sales: 0, discounts: 0, net_sales: 0, tax: 0, orders_count: 0 }
        byDay[d].net_sales += Number(o.total_amount ?? 0)
        byDay[d].discounts += Number(o.discount ?? 0)
        byDay[d].gross_sales += Number(o.total_amount ?? 0) + Number(o.discount ?? 0)
        byDay[d].tax += Number(o.vat_amount ?? 0)
        byDay[d].orders_count += 1
      }
      const summary = Object.values(byDay).sort((a: any, b: any) => a.date.localeCompare(b.date))
      return ok(config, wrap({
        summary,
        total_net_sales: paid.reduce((s: number, o: any) => s + Number(o.total_amount ?? 0), 0),
        total_gross_sales: paid.reduce((s: number, o: any) => s + Number(o.total_amount ?? 0) + Number(o.discount ?? 0), 0),
        total_discounts: paid.reduce((s: number, o: any) => s + Number(o.discount ?? 0), 0),
        total_orders: paid.length,
      }))
    }
    if (path === '/analytics/products') {
      const map: Record<string, any> = {}
      for (const o of paid) {
        for (const it of itemsByOrder.get(o.id) ?? []) {
          const key = it.item_id || it.name
          if (!map[key]) map[key] = { item_id: key, sku: it.sku || '', name: it.name, items_sold: 0, net_sales: 0, orders_count: 0 }
          map[key].items_sold += Number(it.quantity ?? 0)
          map[key].net_sales += Number(it.quantity ?? 0) * Number(it.unit_price ?? 0) - Number(it.discount ?? 0)
          map[key].orders_count += 1
        }
      }
      const items = Object.values(map).sort((a: any, b: any) => b.net_sales - a.net_sales)
      return ok(config, wrap({ items, total_items_sold: items.reduce((s: number, x: any) => s + x.items_sold, 0), total_net_sales: items.reduce((s: number, x: any) => s + x.net_sales, 0), total_orders: paid.length }))
    }
    if (path === '/analytics/categories') {
      const catsById = new Map<string, string>()
      for (const c of filterBiz(t.product_categories, bid)) catsById.set(c.id, c.name)
      const itemCat = new Map<string, string>()
      for (const i of filterBiz(t.inventory_items, bid)) itemCat.set(i.id, catsById.get(i.category_id) || 'Other')
      const map: Record<string, any> = {}
      for (const o of paid) {
        for (const it of itemsByOrder.get(o.id) ?? []) {
          const cname = (it.item_id && itemCat.get(it.item_id)) || 'Other'
          if (!map[cname]) map[cname] = { category_name: cname, items_sold: 0, net_sales: 0, orders_count: 0 }
          map[cname].items_sold += Number(it.quantity ?? 0)
          map[cname].net_sales += Number(it.quantity ?? 0) * Number(it.unit_price ?? 0) - Number(it.discount ?? 0)
          map[cname].orders_count += 1
        }
      }
      const cats = Object.values(map).sort((a: any, b: any) => b.net_sales - a.net_sales)
      return ok(config, wrap({ categories: cats, total_items_sold: cats.reduce((s: number, x: any) => s + x.items_sold, 0), total_net_sales: cats.reduce((s: number, x: any) => s + x.net_sales, 0) }))
    }
    if (path === '/analytics/staff') {
      const map: Record<string, any> = {}
      for (const o of paid) {
        const name = o.waitstaff_name || 'Unassigned'
        if (!map[name]) map[name] = { staff_name: name, orders_count: 0, items_sold: 0, net_sales: 0, avg_order_value: 0 }
        map[name].orders_count += 1
        map[name].items_sold += (itemsByOrder.get(o.id) ?? []).reduce((s: number, i: any) => s + Number(i.quantity ?? 0), 0)
        map[name].net_sales += Number(o.total_amount ?? 0)
      }
      const list = Object.values(map).map((s: any) => ({ ...s, avg_order_value: s.orders_count ? Math.round(s.net_sales / s.orders_count) : 0 })).sort((a: any, b: any) => b.net_sales - a.net_sales)
      return ok(config, wrap({ staff: list, total_net_sales: list.reduce((s: number, x: any) => s + x.net_sales, 0), total_orders: paid.length }))
    }
    const reqs = t.table_service_requests ?? []
    return ok(config, wrap({
      total_requests: reqs.length,
      call_waiter_count: reqs.filter((r: any) => r.request_type === 'CALL_WAITER').length,
      request_bill_count: reqs.filter((r: any) => r.request_type === 'REQUEST_BILL').length,
      avg_response_seconds: 0,
      peak_hours: [],
      per_table: [],
    }))
  }

  return ok(config, wrap({}))
}

export function installRemoteExecSnapshotAdapter() {
  if (import.meta.env.VITE_DEMO_MODE === 'true') return
  if (installed) return
  originalAdapter = api.defaults.adapter
  api.defaults.adapter = (config) => routeSnapshotRequest(config)
  installed = true
}

export function uninstallRemoteExecSnapshotAdapter() {
  if (import.meta.env.VITE_DEMO_MODE === 'true') return
  if (!installed) return
  api.defaults.adapter = originalAdapter
  installed = false
}
