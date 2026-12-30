/**
 * Zero-Network In-Browser API Router for SMEazy POS Live Demo (`VITE_DEMO_MODE=true`).
 *
 * Replaces Axios's HTTP adapter on `api` so EVERY endpoint in `frontend/src/lib/api.ts`
 * executes deterministically against the visitor's isolated browser JSON state
 * (`demoStore.ts`) with ZERO external network calls and 1:1 DTO parity with every React page.
 */

import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios'
import { api } from '../lib/api'
import { computeExecutiveInsightsFromSnapshot, exportExecutiveBriefCsv } from '../lib/remoteExecAnalytics'
import type { RemoteExecSnapshot } from '../lib/remoteExecStore'
import { useAuthStore, useDeviceStore } from '../hooks/useAuth'
import {
  appendDemoAudit,
  demoId,
  ensureDemoState,
  getActiveDemoStaff,
  getDemoStateSync,
  nowSql,
  saveDemoState,
  setActiveDemoStaffId,
  type DemoState,
} from './demoStore'

function okResponse(config: InternalAxiosRequestConfig, payload: any, status = 200): AxiosResponse {
  return {
    data: payload,
    status,
    statusText: 'OK',
    headers: { 'x-smeazy-license-status': 'ACTIVE' },
    config,
  }
}

function errResponse(config: InternalAxiosRequestConfig, status: number, code: string, message: string): Promise<never> {
  const err: any = new Error(message)
  err.config = config
  err.isAxiosError = true
  err.response = {
    data: { success: false, error: { code, message } },
    status,
    statusText: message,
    headers: {},
    config,
  }
  return Promise.reject(err)
}

function wrap(data: any) {
  return { success: true, data }
}

function parseBody(raw: any): any {
  if (raw == null) return {}
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return raw }
  }
  return raw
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

function recalcOrder(order: any) {
  // Ghost-discount fix: recompute subtotal authoritatively from items & clamp discounts cleanly
  const sub = (order.items ?? []).reduce((sum: number, i: any) => {
    const lineGross = Math.max(0, Number(i.quantity || 0) * Number(i.unit_price || 0))
    const clampedDisc = Math.min(Math.max(0, Number(i.discount || 0)), lineGross)
    i.discount = Math.round(clampedDisc * 100) / 100
    return sum + (lineGross - i.discount)
  }, 0)
  order.subtotal = Math.round(sub * 100) / 100
  order.discount = Math.min(Math.max(0, Number(order.discount || 0)), order.subtotal)
  order.total_amount = Math.max(0, Math.round((order.subtotal - order.discount) * 100) / 100)
  order.paid_amount = (order.payments ?? []).reduce((s: number, p: any) => s + Number(p.amount || 0), 0)
  order.balance_due = Math.max(0, Math.round((order.total_amount - order.paid_amount) * 100) / 100)
  order.tax_amount = Math.round((order.total_amount - order.total_amount / 1.16) * 100) / 100
}

function ensureDemoStaffShifts(state: DemoState) {
  if (!Array.isArray(state.staffRfidTags)) {
    state.staffRfidTags = [
      {
        id: 'stag_demo_1',
        user_id: 'usr_cashier',
        staff_name: 'Brian Ochieng',
        username: 'brian_cashier',
        role_type: 'cashier',
        department: 'Sales & Inventory',
        card_uid: '665A893B',
        chip_type: 'MIFARE_CLASSIC_1K',
        has_block4_token: true,
        label: 'Counter Badge #1',
        status: 'ACTIVE',
        provisioned_at: nowSql(),
        revoked_at: null,
        last_tapped_at: nowSql(),
        on_shift: true,
      },
      {
        id: 'stag_demo_2',
        user_id: 'usr_waiter',
        staff_name: 'Grace Wanjiku',
        username: 'grace_waiter',
        role_type: 'operational_staff',
        department: 'Front of House',
        card_uid: '449B21C8',
        chip_type: 'MIFARE_CLASSIC_1K',
        has_block4_token: true,
        label: 'Floor Badge #2',
        status: 'ACTIVE',
        provisioned_at: nowSql(),
        revoked_at: null,
        last_tapped_at: nowSql(),
        on_shift: false,
      },
    ]
  }
  if (!Array.isArray(state.staffShifts)) {
    const now = Date.now()
    const twoHrsAgo = new Date(now - 2 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const yestIn = new Date(now - 26 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const yestOut = new Date(now - 18 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    state.staffShifts = [
      {
        id: 'shf_demo_open',
        business_id: state.business.id,
        user_id: 'usr_cashier',
        staff_name: 'Brian Ochieng',
        role_type: 'cashier',
        department: 'Sales & Inventory',
        rfid_tag_id: 'stag_demo_1',
        rfid_uid: '665A893B',
        clock_in_at: twoHrsAgo,
        clock_out_at: null,
        duration_minutes: null,
        clock_in_method: 'rfid',
        clock_out_method: null,
        status: 'open',
        notes: null,
      },
      {
        id: 'shf_demo_closed',
        business_id: state.business.id,
        user_id: 'usr_waiter',
        staff_name: 'Grace Wanjiku',
        role_type: 'operational_staff',
        department: 'Front of House',
        rfid_tag_id: 'stag_demo_2',
        rfid_uid: '449B21C8',
        clock_in_at: yestIn,
        clock_out_at: yestOut,
        duration_minutes: 480,
        clock_in_method: 'rfid',
        clock_out_method: 'rfid',
        status: 'closed',
        notes: null,
      },
    ]
  }
}

function formatOrderSummaryRow(o: any) {
  const paid = Number(o.paid_amount ?? o.amount_paid ?? 0)
  const total = Number(o.total_amount ?? 0)
  const balance = Number(o.balance_due ?? Math.max(0, total - paid))
  const paymentStatus =
    o.status === 'voided'
      ? 'voided'
      : o.status === 'cancelled'
        ? 'cancelled'
        : paid >= total && total > 0
          ? 'paid'
          : paid > 0
            ? 'partial'
            : 'unpaid'
  return {
    id: o.id,
    order_number: o.order_number || o.id,
    opened_at: o.opened_at,
    closed_at: o.closed_at ?? null,
    table_id: o.table_id ?? null,
    table_name: o.table_name ?? 'Counter',
    customer_id: o.customer_id ?? null,
    customer_name: o.customer_name ?? null,
    customer_phone: o.customer_phone ?? null,
    cashier_id: o.cashier_id ?? o.waitstaff_id ?? 'usr_cashier',
    cashier_name: o.cashier_name ?? o.waitstaff_name ?? 'Peter Njoroge',
    waitstaff_id: o.waitstaff_id ?? null,
    waitstaff_name: o.waitstaff_name ?? null,
    status: o.status,
    payment_status: paymentStatus,
    total_amount: total,
    discount: Number(o.discount ?? 0),
    amount_paid: paid,
    balance_due: balance,
  }
}

function formatOrderFullDetail(o: any) {
  const summary = formatOrderSummaryRow(o)
  const net = Math.round((summary.total_amount / 1.16) * 100) / 100
  const vat = Math.round((summary.total_amount - net) * 100) / 100
  return {
    ...summary,
    guest_count: Number(o.guest_count ?? 1),
    notes: o.notes ?? null,
    net_amount: net,
    vat_amount: vat,
    discount_type: o.discount > 0 ? 'standard' : null,
    authorized_by: null,
    authorized_by_name: null,
    effective_balance: summary.balance_due,
    items: (o.items ?? []).map((it: any) => ({
      id: it.id,
      name: it.name,
      sku: it.sku ?? null,
      quantity: Number(it.quantity ?? 1),
      unit_price: Number(it.unit_price ?? 0),
      discount: Number(it.discount ?? 0),
      status: it.status ?? 'dispatched',
      notes: it.notes ?? null,
    })),
    payments: (o.payments ?? []).map((p: any) => ({
      id: p.id,
      order_id: o.id,
      method: p.method || 'cash',
      amount: Number(p.amount ?? 0),
      reference: p.reference ?? null,
      confirmed_by: o.cashier_id ?? 'usr_cashier',
      confirmed_by_name: summary.cashier_name,
      confirmed_at: p.created_at || o.closed_at || o.opened_at,
    })),
    status_history: [
      { timestamp: o.opened_at, event: 'Order Opened', actor: summary.waitstaff_name || 'Staff', details: `${summary.table_name} (${o.guest_count || 1} guests)` },
      ...(o.closed_at
        ? [{ timestamp: o.closed_at, event: `Order ${o.status.toUpperCase()}`, actor: summary.cashier_name, details: `KES ${summary.total_amount.toLocaleString()}` }]
        : []),
    ],
  }
}

function formatStaffRow(u: any) {
  const roles = Array.isArray(u.roles) && u.roles.length > 0 ? u.roles : [u.role || 'operational_staff']
  return {
    id: u.id,
    user_id: u.id,
    username: u.username,
    email: u.email,
    display_name: u.display_name || u.full_name || u.username,
    full_name: u.display_name || u.full_name || u.username,
    phone: u.phone || '',
    role: roles[0],
    role_type: roles[0],
    roles,
    department: u.department || (roles[0] === 'storekeeper' ? 'Sales & Inventory' : roles[0] === 'executive_staff' ? 'Executive' : 'Front of House'),
    pos_pin: u.pin || u.pos_pin || '1111',
    pin: u.pin || u.pos_pin || '1111',
    is_active: u.is_active !== false,
    hire_date: u.hire_date || '2025-01-15',
  }
}

function formatInventoryItem(item: any) {
  return {
    ...item,
    sku: item.sku || '',
    unit_of_measure: item.unit_of_measure || item.unit || 'unit',
    is_assembled: Boolean(item.is_assembled),
    production_type: item.production_type || (Number(item.wip_quantity || 0) > 0 ? 'two_step' : 'one_step'),
    quantity_on_hand: Number(item.quantity_on_hand ?? 0),
    wip_quantity: Number(item.wip_quantity ?? 0),
    reorder_level: Number(item.reorder_level ?? 5),
    cost_price: Number(item.cost_price ?? 0),
    sale_price: Number(item.sale_price ?? 0),
    is_active: item.is_active === false || item.is_active === 0 ? 0 : 1,
    is_unmanaged: item.is_unmanaged ? 1 : 0,
  }
}

function formatMemberSummary(m: any) {
  return {
    member_id: m.member_id,
    name: m.name || m.full_name || 'Member',
    phone: m.phone,
    status: m.status || 'ACTIVE',
    points_balance: Number(m.points_balance ?? 0),
    has_pin: m.has_pin !== false,
    always_require_pin: Boolean(m.always_require_pin),
    cards: (m.cards ?? []).map((c: any) => ({
      card_uid: c.card_uid,
      chip_type: c.chip_type || 'MIFARE_CLASSIC_1K',
      status: c.status || 'ACTIVE',
      last_ctr: Number(c.last_ctr ?? 0),
      label: c.label || 'Member Card',
      provisioned_at: c.provisioned_at || m.created_at,
    })),
    created_at: m.created_at,
  }
}

function formatMemberLedgerEntry(tx: any) {
  return {
    txn_id: tx.txn_id || tx.id || demoId('mtxn'),
    type: tx.type || 'TOPUP',
    points_delta: Number(tx.points_delta ?? 0),
    kes_equivalent: Number(tx.kes_equivalent ?? 0),
    pos_order_id: tx.pos_order_id ?? undefined,
    mpesa_receipt: tx.mpesa_receipt ?? undefined,
    receipt_ref: tx.receipt_ref ?? undefined,
    payment_method: tx.payment_method ?? undefined,
    verified_by: tx.verified_by ?? undefined,
    notes: tx.notes ?? undefined,
    timestamp: tx.timestamp || tx.created_at || new Date().toISOString(),
  }
}

function buildRemoteExecSnapshot(state: DemoState): RemoteExecSnapshot {
  const allItems = [...state.products, ...state.ingredients].map(formatInventoryItem)
  const orderItems: any[] = []
  const payments: any[] = []
  for (const o of state.orders) {
    for (const it of o.items ?? []) {
      orderItems.push({ ...it, order_id: o.id, business_id: state.business.id })
    }
    for (const p of o.payments ?? []) {
      payments.push({ ...p, order_id: o.id, business_id: state.business.id })
    }
  }
  const tablesMap: any = {
    tenants: [state.tenant],
    users: state.staff,
    user_profiles: state.staff.map((s) => ({ user_id: s.id, full_name: s.display_name, phone: s.phone })),
    user_roles: state.staff.map((s) => ({ user_id: s.id, tenant_id: state.tenant.id, role_type: s.role })),
    businesses: [state.business],
    staff_records: state.staff,
    staff_roles: state.staff.map((s) => ({ staff_id: s.id, role_type: s.role })),
    business_settings: Object.entries(state.settings).map(([k, v]) => ({ business_id: state.business.id, setting_key: k, setting_value: v })),
    product_categories: state.categories.map((c) => ({ ...c, business_id: state.business.id })),
    inventory_items: allItems.map((i) => ({ ...i, business_id: state.business.id })),
    inventory_batches: state.batches.map((b) => ({ ...b, business_id: state.business.id })),
    inventory_movements: [],
    pos_orders: state.orders.map((o) => ({ ...o, business_id: state.business.id })),
    pos_order_items: orderItems,
    payment_records: payments,
    refund_requests: state.refundRequests.map((r) => ({ ...r, business_id: state.business.id })),
    table_service_requests: state.serviceRequests,
  }
  return {
    schemaVersion: 2,
    syncedAt: new Date().toISOString(),
    supabaseUrl: 'https://demo.smeazy.local',
    business: state.business,
    tables: tablesMap,
    secretStatus: {
      daraja_configured: false,
      risiti_configured: false,
      members_configured: Boolean(state.membersProgram?.config?.enabled),
      supabase_sync_configured: true,
    },
    rowCounts: {},
    totalRows: state.orders.length + allItems.length,
  }
}

function filterOrdersByDate(orders: any[], startDate?: string, endDate?: string) {
  return orders.filter((o) => {
    if (o.status !== 'paid') return false
    const day = String(o.closed_at || o.opened_at || '').slice(0, 10)
    if (startDate && day < startDate) return false
    if (endDate && day > endDate) return false
    return true
  })
}

function ensureDemoTopupRequests(mp: any): any[] {
  if (!Array.isArray(mp.topup_requests)) {
    mp.topup_requests = [
      {
        request_id: 'req_topup_demo_1',
        member_id: 'mbr_kiprop',
        member_name: 'Samuel Kiprop',
        member_phone: '254711889900',
        payment_method: 'MPESA_MANUAL',
        amount_kes: 3000,
        points_expected: 3000,
        payment_reference: 'TL91DEMO88',
        payer_phone: '254711889900',
        notes: 'Sent to Paybill 522522 — please credit my card wallet',
        status: 'PENDING',
        created_at: new Date(Date.now() - 18 * 60000).toISOString(),
      },
    ]
  }
  return mp.topup_requests
}

function handleMembersProxy(state: DemoState, reqBody: any): { status: number; body: string } {
  const send = (status: number, obj: any) => ({ status, body: JSON.stringify(obj) })
  const method = String(reqBody.method || 'GET').toUpperCase()
  const url = String(reqBody.url || '')
  const body = reqBody.body || {}
  const mp = state.membersProgram
  const topupReqs = ensureDemoTopupRequests(mp)
  const idx = url.lastIndexOf('/v1/')
  const sub = idx >= 0 ? url.slice(idx) : url
  const [subPath, qs] = sub.split('?')
  const sp = new URLSearchParams(qs || '')

  if (subPath === '/v1/members/config') {
    if (method === 'POST') {
      if (body.default_discount_pct !== undefined) mp.config.default_discount_pct = Number(body.default_discount_pct)
      if (body.kes_to_points_rate !== undefined) mp.config.kes_to_points_rate = Number(body.kes_to_points_rate)
      if (body.require_member_pin !== undefined) mp.config.require_member_pin = Boolean(body.require_member_pin)
      if (body.sku_overrides !== undefined) mp.config.sku_overrides = body.sku_overrides
      if (body.manual_payment_instructions !== undefined) mp.config.manual_payment_instructions = String(body.manual_payment_instructions)
      saveDemoState(state)
    }
    return send(200, {
      kes_to_points_rate: Number(mp.config.kes_to_points_rate ?? 1),
      pin_threshold_points: 500,
      require_pin_always: Boolean(mp.config.require_member_pin),
      default_discount_pct: Number(mp.config.default_discount_pct ?? 10),
      sku_overrides: mp.config.sku_overrides ?? {},
      manual_payment_instructions:
        mp.config.manual_payment_instructions ||
        'Pay via M-Pesa Paybill 522522 (Account: Your Phone) or Cash at Reception, then verify with the cashier to load points.',
      api_version: '4.0.0',
    })
  }

  if (subPath === '/v1/staff/sync-roles') {
    return send(200, { synced: state.staff.length, eligible_count: state.staff.length })
  }

  if (subPath === '/v1/members/requests') {
    return send(200, { pending_count: 0, items: [] })
  }

  // ── Manual Cash / Offline M-Pesa Top-Ups & Verification Queue ──────────────
  if (subPath === '/v1/members/manual-topup' && method === 'POST') {
    const m = mp.members.find((x) => x.member_id === body.member_id)
    if (!m) return send(404, { code: 'MEMBER_NOT_FOUND', message: 'Member not found' })
    const amt = Number(body.amount_kes || 0)
    if (!Number.isFinite(amt) || amt <= 0) return send(400, { code: 'BAD_REQUEST', message: 'Amount must be positive' })
    const payMethod = String(body.payment_method || 'CASH').toUpperCase()
    const ref = String(body.payment_reference || (payMethod === 'CASH' ? `CASH-${Date.now().toString().slice(-6)}` : '')).trim().toUpperCase()
    if (payMethod === 'MPESA_MANUAL' && !ref) {
      return send(400, { code: 'BAD_REQUEST', message: 'M-Pesa confirmation code is required' })
    }
    const dup = (m.ledger ?? []).some((tx: any) => ref && String(tx.mpesa_receipt || tx.receipt_ref || '').toUpperCase() === ref)
    if (payMethod === 'MPESA_MANUAL' && dup) {
      return send(409, { code: 'DUPLICATE_RECEIPT', message: `M-Pesa code ${ref} has already been credited` })
    }
    const rate = Number(mp.config.kes_to_points_rate ?? 1)
    const pts = Math.round(amt * rate)
    m.points_balance = Number(m.points_balance || 0) + pts
    const actor = getActiveDemoStaff()?.display_name || 'Cashier'
    const entry = {
      txn_id: demoId('mtxn'),
      type: 'TOPUP',
      points_delta: pts,
      kes_equivalent: amt,
      payment_method: payMethod,
      mpesa_receipt: payMethod === 'MPESA_MANUAL' ? ref : undefined,
      receipt_ref: ref,
      verified_by: actor,
      notes: body.notes || `Manual ${payMethod === 'CASH' ? 'Cash' : 'M-Pesa'} top-up verified by ${actor}`,
      timestamp: new Date().toISOString(),
    }
    m.ledger = [entry, ...(m.ledger ?? [])]
    appendDemoAudit(state, 'members.manual_topup', 'member', m.member_id, `Credited +${pts} pts (${payMethod} KES ${amt.toLocaleString()}, ref ${ref}) to ${m.name || m.full_name}`)
    saveDemoState(state)
    return send(200, {
      ok: true,
      already_processed: false,
      member_id: m.member_id,
      member_name: m.name || m.full_name,
      payment_method: payMethod,
      payment_reference: ref,
      amount_kes: amt,
      points_credited: pts,
      new_balance: m.points_balance,
      txn_id: entry.txn_id,
      verified_by: actor,
    })
  }

  if (subPath === '/v1/members/topup-requests' && method === 'GET') {
    const stFilter = (sp.get('status') || 'PENDING').toUpperCase()
    const items = stFilter === 'ALL' ? topupReqs : topupReqs.filter((r) => r.status === stFilter)
    const pendingCount = topupReqs.filter((r) => r.status === 'PENDING').length
    return send(200, { pending_count: pendingCount, items })
  }

  let mReq = subPath.match(/^\/v1\/members\/topup-requests\/([^/]+)\/(approve|reject)$/)
  if (mReq && method === 'POST') {
    const reqRow = topupReqs.find((r) => r.request_id === mReq![1])
    if (!reqRow) return send(404, { code: 'NOT_FOUND', message: 'Top-up request not found' })
    if (reqRow.status !== 'PENDING') return send(409, { code: 'ALREADY_REVIEWED', message: `Request already ${reqRow.status}` })
    const actor = getActiveDemoStaff()?.display_name || 'Cashier'
    if (mReq[2] === 'reject') {
      reqRow.status = 'REJECTED'
      reqRow.reviewed_by = actor
      reqRow.reviewed_at = new Date().toISOString()
      reqRow.review_notes = body.reason || 'Declined by staff'
      saveDemoState(state)
      return send(200, { request_id: reqRow.request_id, status: 'REJECTED' })
    }
    const member = mp.members.find((x) => x.member_id === reqRow.member_id)
    if (!member) return send(404, { code: 'MEMBER_NOT_FOUND', message: 'Member not found' })
    const pts = Math.round(Number(reqRow.amount_kes) * Number(mp.config.kes_to_points_rate ?? 1))
    member.points_balance = Number(member.points_balance || 0) + pts
    const txnId = demoId('mtxn')
    member.ledger = [
      {
        txn_id: txnId,
        type: 'TOPUP',
        points_delta: pts,
        kes_equivalent: Number(reqRow.amount_kes),
        payment_method: reqRow.payment_method,
        mpesa_receipt: reqRow.payment_method === 'MPESA_MANUAL' ? reqRow.payment_reference : undefined,
        receipt_ref: reqRow.payment_reference,
        verified_by: actor,
        notes: body.review_notes || reqRow.notes || 'Approved manual payment',
        timestamp: new Date().toISOString(),
      },
      ...(member.ledger ?? []),
    ]
    reqRow.status = 'APPROVED'
    reqRow.reviewed_by = actor
    reqRow.reviewed_at = new Date().toISOString()
    reqRow.review_notes = body.review_notes || 'Verified & credited'
    reqRow.txn_id = txnId
    appendDemoAudit(state, 'members.topup_approve', 'member', member.member_id, `Approved ${reqRow.payment_method} top-up (+${pts} pts, ref ${reqRow.payment_reference})`)
    saveDemoState(state)
    return send(200, {
      request_id: reqRow.request_id,
      status: 'APPROVED',
      points_credited: pts,
      new_balance: member.points_balance,
      txn_id: txnId,
      member: formatMemberSummary(member),
    })
  }

  if (subPath === '/v1/members') {
    const q = (sp.get('search') || '').toLowerCase()
    const list = mp.members
      .filter((m) => !q || (m.name || m.full_name || '').toLowerCase().includes(q) || m.phone.includes(q))
      .map(formatMemberSummary)
    return send(200, { items: list })
  }

  if (subPath === '/v1/members/lookup') {
    const phone = sp.get('phone') || ''
    const found = mp.members.find((m) => m.phone === phone || m.phone.endsWith(phone.slice(-9)))
    if (!found) return send(404, { code: 'NOT_FOUND', message: 'Member not found' })
    return send(200, formatMemberSummary(found))
  }

  if (subPath === '/v1/members/register' && method === 'POST') {
    const m = {
      member_id: demoId('mbr'),
      name: body.name || body.full_name || 'New Member',
      full_name: body.name || body.full_name || 'New Member',
      phone: body.phone || '254700000000',
      email: body.email || null,
      status: 'ACTIVE',
      points_balance: Number(body.initial_points || 0),
      has_pin: Boolean(body.initial_pin),
      created_at: new Date().toISOString(),
      cards: [],
      ledger: [],
    }
    mp.members.unshift(m)
    appendDemoAudit(state, 'members.register', 'member', m.member_id, `Enrolled member ${m.name}`)
    saveDemoState(state)
    return send(201, { member_id: m.member_id, name: m.name, phone: m.phone, status: 'ACTIVE', points_balance: m.points_balance })
  }

  if (subPath === '/v1/members/ledger') {
    const mid = sp.get('member_id')
    const found = mp.members.find((m) => m.member_id === mid) ?? mp.members[0]
    return send(200, { items: (found?.ledger ?? []).map(formatMemberLedgerEntry) })
  }

  if (subPath === '/v1/members/pin-reset' && method === 'POST') {
    const found = mp.members.find((m) => m.member_id === body.member_id)
    if (found) { found.has_pin = true; saveDemoState(state) }
    return send(200, { ok: true })
  }

  if ((subPath === '/v1/cards/provision' || subPath === '/v1/admin/cards/provision') && method === 'POST') {
    const m = mp.members.find((x) => x.member_id === body.member_id) ?? mp.members[0]
    const uid = String(body.card_uid || '665A893B').toUpperCase()
    const tokenHex = '534D5A344B3950325738583351563554'
    if (m && body.phase !== 'prepare') {
      m.cards = (m.cards ?? []).filter((c: any) => c.card_uid !== uid)
      m.cards.push({
        card_uid: uid,
        chip_type: body.chip_type || 'MIFARE_CLASSIC_1K',
        label: body.label || 'Member RFID Card',
        status: 'ACTIVE',
        last_ctr: 0,
        block4_token: tokenHex,
        provisioned_at: new Date().toISOString(),
      })
      saveDemoState(state)
    }
    return send(201, {
      card_uid: uid,
      chip_type: body.chip_type || 'MIFARE_CLASSIC_1K',
      member_id: m?.member_id,
      key_id: 'demo-key-1',
      block4_token_hex: tokenHex,
      status: body.phase === 'prepare' ? 'PENDING_WRITE' : 'ACTIVE',
    })
  }

  if (subPath === '/v1/cards/revoke' && method === 'POST') {
    for (const m of mp.members) {
      for (const c of m.cards ?? []) {
        if (c.card_uid === body.card_uid) c.status = 'REVOKED'
      }
    }
    saveDemoState(state)
    return send(200, { status: 'REVOKED', card_uid: body.card_uid })
  }

  if (subPath === '/v1/pos/quote' && method === 'POST') {
    const regTotal = Number(body.regular_total_kes || 0)
    const pct = Number(mp.config.default_discount_pct ?? 10)
    const discountKes = Math.round((regTotal * pct) / 100)
    const memberTotal = Math.max(0, regTotal - discountKes)
    const rate = Number(mp.config.kes_to_points_rate || 1)
    const pointsRequired = Math.ceil(memberTotal * rate)
    let memberPreview: Record<string, any> = {}
    const uid = String(body.card_uid || String(body.nfc_tap_payload || '').split(':')[1] || '').toUpperCase()
    if (uid) {
      const found = mp.members.find((m) => (m.cards ?? []).some((c: any) => c.card_uid === uid)) ?? mp.members[0]
      if (found) {
        const suf = found.points_balance >= pointsRequired
        memberPreview = {
          member_id: found.member_id,
          member_name: found.name || found.full_name,
          member_phone: found.phone,
          member_points_balance: found.points_balance,
          sufficient_points: suf,
          points_shortfall: suf ? 0 : pointsRequired - found.points_balance,
          card_uid: uid,
          chip_type: 'MIFARE_CLASSIC_1K',
        }
      }
    }
    return send(200, {
      quote_id: demoId('qt'),
      member_total_kes: memberTotal,
      points_required: pointsRequired,
      discount_applied_kes: discountKes,
      require_member_pin: Boolean(mp.config.require_member_pin),
      pin_required_above_points: 500,
      expires_at: new Date(Date.now() + 600000).toISOString(),
      ...memberPreview,
    })
  }

  if (subPath === '/v1/pos/redeem' && method === 'POST') {
    const uid = String(body.card_uid || String(body.nfc_tap_payload || body.nfc_sun_payload || '').split(':')[1] || '665A893B').toUpperCase()
    const found = mp.members.find((m) => (m.cards ?? []).some((c: any) => c.card_uid === uid)) ?? mp.members[0]
    if (!found) return send(404, { code: 'CARD_NOT_FOUND', message: 'Card not linked to an active member' })
    const order = state.orders.find((o) => o.id === body.pos_order_id)
    const regTotal = order ? Number(order.total_amount || 0) : Number(body.regular_total_kes || 0)
    const pct = Number(mp.config.default_discount_pct ?? 10)
    const discountKes = Math.round((regTotal * pct) / 100)
    const memberTotal = Math.max(0, regTotal - discountKes)
    const ptsCost = Math.ceil(memberTotal * Number(mp.config.kes_to_points_rate || 1))
    if (found.points_balance < ptsCost) {
      return send(400, {
        code: 'INSUFFICIENT_POINTS',
        message: `Insufficient points: ${found.name || found.full_name} has ${found.points_balance.toLocaleString()} pts, needs ${ptsCost.toLocaleString()} pts.`,
        available_points: found.points_balance,
        required_points: ptsCost,
        shortfall_points: ptsCost - found.points_balance,
      })
    }
    found.points_balance -= ptsCost
    const ref = `MBR-${Date.now().toString().slice(-6)}`
    found.ledger.unshift({
      txn_id: demoId('mtxn'),
      type: 'REDEMPTION',
      points_delta: -ptsCost,
      kes_equivalent: memberTotal,
      pos_order_id: body.pos_order_id,
      receipt_ref: ref,
      timestamp: new Date().toISOString(),
    })
    saveDemoState(state)
    return send(200, {
      status: 'APPROVED',
      receipt_ref: ref,
      member_name: found.name || found.full_name,
      points_deducted: ptsCost,
      remaining_points: found.points_balance,
      discount_applied_kes: discountKes,
      member_total_kes: memberTotal,
    })
  }

  return send(200, { ok: true })
}

async function routeDemoRequest(config: InternalAxiosRequestConfig): Promise<AxiosResponse> {
  const state = await ensureDemoState()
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
  const body = parseBody(config.data)

  // ── LAN SERVER DISCOVERY ────────────────────────────────────────────────────
  if (path === '/discovery') {
    return okResponse(config, {
      app: 'SMEazy POS',
      version: '4.1.0',
      port: '8000',
      addresses: ['192.168.1.42'],
      business: {
        id: state.business.id,
        name: state.business.name,
        industry_package: state.business.industry_package || 'hospitality',
        logo_url: state.business.logo_url ?? null,
      },
    })
  }

  // ── AUTH & STAFF & BUSINESS ─────────────────────────────────────────────────
  if (path === '/auth/login' && method === 'POST') {
    const email = String(body.email || '').toLowerCase()
    const staff = state.staff.find((u) => u.email.toLowerCase() === email || u.username.toLowerCase() === email) ?? state.staff[0]
    setActiveDemoStaffId(staff.id)
    return okResponse(config, wrap({ token: `demo-jwt-${staff.id}`, user: staff, business: state.business, tenant: state.tenant, onboarding_complete: true }))
  }
  if (path === '/auth/pin-login' && method === 'POST') {
    const pin = String(body.pin || '')
    const staff = state.staff.find((u) => u.pin === pin)
    if (!staff) return errResponse(config, 401, 'INVALID_PIN', 'Invalid demo PIN. Try 1111 (Owner), 2222 (Admin), 3333 (Exec), 4444 (Cashier), 5555 (Storekeeper), or 6666 (Waitstaff).')
    setActiveDemoStaffId(staff.id)
    return okResponse(config, wrap({ token: `demo-jwt-${staff.id}`, user: staff, business: state.business, tenant: state.tenant, onboarding_complete: true }))
  }
  if (path === '/auth/verify-pin' && method === 'POST') {
    const staff = state.staff.find((u) => u.pin === String(body.pin || ''))
    if (!staff) return errResponse(config, 401, 'INVALID_PIN', 'Invalid PIN')
    return okResponse(config, wrap({ verified: true, user: staff }))
  }
  if (path === '/auth/logout') return okResponse(config, wrap({ ok: true }))
  if (path === '/auth/me') return okResponse(config, wrap({ user: getActiveDemoStaff(), business: state.business, tenant: state.tenant }))
  if (path === '/auth/profile') {
    const cur = getActiveDemoStaff()
    if (method === 'PUT') {
      if (body.full_name) cur.display_name = body.full_name
      if (body.phone !== undefined) cur.phone = body.phone
      if (body.bio !== undefined) cur.bio = body.bio
      saveDemoState(state)
    }
    return okResponse(config, wrap({ user_id: cur.id, full_name: cur.display_name, phone: cur.phone || '', email: cur.email, username: cur.username, bio: cur.bio || '', avatar_url: cur.avatar_url || '' }))
  }
  if (path === '/auth/business') {
    if (method === 'PUT') {
      if (body.name) state.business.name = body.name
      if (body.registration_no !== undefined) state.business.registration_no = body.registration_no
      if (body.clear_logo) state.business.logo_url = null
      else if (body.logo_url !== undefined) state.business.logo_url = body.logo_url
      appendDemoAudit(state, 'business.update', 'business', state.business.id, `Updated company profile: ${state.business.name}`)
      saveDemoState(state)
    }
    return okResponse(config, wrap(state.business))
  }
  if (path === '/auth/staff' || path === '/staff') {
    if (method === 'POST') {
      const roles = Array.isArray(body.roles) && body.roles.length > 0 ? body.roles : [body.role ?? 'operational_staff']
      const s = {
        id: demoId('usr'),
        username: body.username || body.email?.split('@')[0] || 'staff',
        email: body.email || `${demoId('u')}@savannahbreeze.co.ke`,
        display_name: body.full_name || body.display_name || body.username || 'New Staff',
        role: roles[0],
        roles,
        department: body.department || 'Front of House',
        pin: body.pin || String(Math.floor(1000 + Math.random() * 9000)),
        phone: body.phone || '',
        is_active: true,
        status: 'active',
        hire_date: todayIso(),
      }
      state.staff.push(s)
      appendDemoAudit(state, 'staff.create', 'user', s.id, `Added staff member ${s.display_name}`)
      saveDemoState(state)
      return okResponse(config, wrap(formatStaffRow(s)), 201)
    }
    return okResponse(config, wrap(state.staff.map(formatStaffRow)))
  }
  let m = path.match(/^\/staff\/([^/]+)(\/reset-pin)?$/)
  if (m) {
    const s = state.staff.find((u) => u.id === m![1])
    if (!s) return errResponse(config, 404, 'NOT_FOUND', 'Staff not found')
    if (m[2]) {
      s.pin = String(Math.floor(1000 + Math.random() * 9000))
      saveDemoState(state)
      return okResponse(config, wrap({ pin: s.pin, pos_pin: s.pin }))
    }
    if (method === 'PUT') {
      if (body.full_name) s.display_name = body.full_name
      Object.assign(s, body)
      if (Array.isArray(body.roles) && body.roles.length > 0) s.role = body.roles[0]
      saveDemoState(state)
    }
    return okResponse(config, wrap(formatStaffRow(s)))
  }

  // ── REGISTERS, SETTINGS, RECEIPT TEMPLATES, AUDIT, LICENSE, SYNC ────────────
  if (path === '/registers') {
    if (method === 'POST') {
      const reg = { id: demoId('reg'), name: body.name || 'New Register', description: body.description || '', departments: body.departments || [], is_active: true }
      state.registers.push(reg)
      saveDemoState(state)
      return okResponse(config, wrap(reg), 201)
    }
    return okResponse(config, wrap(state.registers))
  }
  m = path.match(/^\/registers\/([^/]+)$/)
  if (m && method === 'PUT') {
    const reg = state.registers.find((r) => r.id === m![1])
    if (reg) { Object.assign(reg, body); saveDemoState(state) }
    return okResponse(config, wrap(reg))
  }

  if (path === '/settings') {
    if (method === 'PUT') {
      Object.assign(state.settings, body.settings || body)
      appendDemoAudit(state, 'settings.update', 'settings', state.business.id, 'Updated business settings')
      saveDemoState(state)
    }
    return okResponse(config, wrap(state.settings))
  }
  if (path === '/payment-config') return okResponse(config, wrap(state.settings))
  if (path === '/members-config') {
    if (method === 'PUT') {
      Object.assign(state.membersProgram.config, body)
      saveDemoState(state)
    }
    return okResponse(config, wrap(state.membersProgram.config))
  }
  if (path === '/members-cloud/proxy' && method === 'POST') {
    const proxied = handleMembersProxy(state, body)
    return okResponse(config, wrap(proxied))
  }

  if (path === '/settings/receipt-templates') {
    if (method === 'POST') {
      const t = {
        id: demoId('tpl'),
        logo_width_px: Math.min(240, Math.max(24, Number(body.logo_width_px) || (body.template_type === 'order_note' ? 40 : 64))),
        ...body,
      }
      state.receiptTemplates.push(t)
      saveDemoState(state)
      return okResponse(config, wrap(t), 201)
    }
    const list = params.type ? state.receiptTemplates.filter((t) => t.template_type === params.type) : state.receiptTemplates
    return okResponse(config, wrap(list))
  }
  m = path.match(/^\/settings\/receipt-templates\/([^/]+)$/)
  if (m) {
    if (method === 'DELETE') {
      state.receiptTemplates = state.receiptTemplates.filter((t) => t.id !== m![1])
      saveDemoState(state)
      return okResponse(config, wrap({ deleted: true }))
    }
    const t = state.receiptTemplates.find((x) => x.id === m![1])
    if (t && method === 'PUT') {
      if (body.logo_width_px !== undefined) {
        body.logo_width_px = Math.min(240, Math.max(24, Number(body.logo_width_px) || 64))
      }
      Object.assign(t, body)
      appendDemoAudit(state, 'receipt_template.update', 'receipt_template', t.id, `Updated template "${t.name}" (logo ${t.logo_width_px ?? 64}px)`)
      saveDemoState(state)
    }
    return okResponse(config, wrap(t))
  }

  // ── STAFF RFID BADGES & SHIFT ATTENDANCE DEMO SIMULATION ──────────────────
  if (path.startsWith('/staff/') && path.includes('/rfid')) {
    ensureDemoStaffShifts(state)
    if (path === '/staff/rfid/tags' && method === 'GET') {
      const openIds = new Set(state.staffShifts!.filter((s) => s.status === 'open').map((s) => s.user_id))
      return okResponse(config, wrap(state.staffRfidTags!.map((t) => ({ ...t, on_shift: openIds.has(t.user_id) }))))
    }
    let rm = path.match(/^\/staff\/([^/]+)\/rfid\/prepare$/)
    if (rm && method === 'POST') {
      const member = state.staff.find((s) => s.id === rm![1] || s.user_id === rm![1])
      const uid = String(body.card_uid || '').replace(/[\s:-]/g, '').toUpperCase()
      return okResponse(config, wrap({
        staff_user_id: rm[1],
        staff_name: member?.display_name || member?.full_name || 'Staff',
        card_uid: uid,
        chip_type: body.chip_type || 'MIFARE_CLASSIC_1K',
        token_hex: 'A1B2C3D4E5F60718293A4B5C6D7E8F90',
      }))
    }
    rm = path.match(/^\/staff\/([^/]+)\/rfid\/bind$/)
    if (rm && method === 'POST') {
      const member = state.staff.find((s) => s.id === rm![1] || s.user_id === rm![1])
      const uid = String(body.card_uid || '').replace(/[\s:-]/g, '').toUpperCase()
      for (const t of state.staffRfidTags!) {
        if (t.user_id === rm[1] && t.status === 'ACTIVE') { t.status = 'REVOKED'; t.revoked_at = nowSql() }
      }
      const created = {
        id: demoId('stag'),
        user_id: rm[1],
        staff_name: member?.display_name || member?.full_name || 'Staff',
        username: member?.username || 'staff',
        role_type: member?.role || 'operational_staff',
        department: member?.department || null,
        card_uid: uid,
        chip_type: body.chip_type || 'MIFARE_CLASSIC_1K',
        has_block4_token: Boolean(body.token_hex),
        label: body.label || 'Staff Badge',
        status: 'ACTIVE',
        provisioned_at: nowSql(),
        revoked_at: null,
        last_tapped_at: null,
        on_shift: false,
      }
      state.staffRfidTags!.unshift(created)
      appendDemoAudit(state, 'staff.rfid_provision', 'staff_rfid_tag', created.id, `Provisioned RFID badge ${uid} for ${created.staff_name}`)
      saveDemoState(state)
      return okResponse(config, wrap(created), 201)
    }
    rm = path.match(/^\/staff\/rfid\/tags\/([^/]+)\/revoke$/)
    if (rm && method === 'POST') {
      const t = state.staffRfidTags!.find((x) => x.id === rm![1])
      if (t) { t.status = 'REVOKED'; t.revoked_at = nowSql(); saveDemoState(state) }
      return okResponse(config, wrap({ revoked: true, id: rm[1] }))
    }
  }

  if (path.startsWith('/shifts') || path === '/auth/rfid-shift-tap') {
    ensureDemoStaffShifts(state)
    if (path === '/shifts/active' && method === 'GET') {
      return okResponse(config, wrap(state.staffShifts!.filter((s) => s.status === 'open')))
    }
    if (path === '/shifts' && method === 'GET') {
      let list = state.staffShifts!.slice()
      if (params.status) list = list.filter((s) => s.status === params.status)
      if (params.user_id) list = list.filter((s) => s.user_id === params.user_id)
      const active = state.staffShifts!.filter((s) => s.status === 'open')
      const totalMins = list.reduce((acc, s) => acc + Number(s.duration_minutes ?? 120), 0)
      return okResponse(config, wrap({
        shifts: list,
        active_shifts: active,
        active_count: active.length,
        total_minutes: totalMins,
        total_hours: Math.round((totalMins / 60) * 100) / 100,
        summary_by_staff: [],
      }))
    }
    if (path === '/shifts/export' && method === 'GET') {
      const header = 'shift_id,staff_name,role,status,clock_in_utc,clock_out_utc,duration_minutes\n'
      const rows = state.staffShifts!.map((s) => `${s.id},"${s.staff_name}",${s.role_type},${s.status},${s.clock_in_at},${s.clock_out_at || ''},${s.duration_minutes ?? 0}`).join('\n')
      return okResponse(config, new Blob([header + rows], { type: 'text/csv' }))
    }
    if ((path === '/shifts/rfid-tap' || path === '/auth/rfid-shift-tap') && method === 'POST') {
      const uid = String(body.card_uid || '').replace(/[\s:-]/g, '').toUpperCase()
      const tag = state.staffRfidTags!.find((t) => t.card_uid === uid && t.status === 'ACTIVE')
      if (!tag) return errResponse(config, 404, 'NOT_FOUND', `RFID badge ${uid} is not registered to any staff member`)
      const open = state.staffShifts!.find((s) => s.user_id === tag.user_id && s.status === 'open')
      const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
      tag.last_tapped_at = nowIso
      if (open) {
        open.status = 'closed'
        open.clock_out_at = nowIso
        open.clock_out_method = 'rfid'
        open.duration_minutes = Math.max(1, Math.round((Date.now() - Date.parse(open.clock_in_at)) / 60_000))
        appendDemoAudit(state, 'shift.clock_out', 'staff_shift', open.id, `${tag.staff_name} clocked OUT via RFID`)
        saveDemoState(state)
        return okResponse(config, wrap({ action: 'clock_out', message: `Goodbye, ${tag.staff_name}! Clocked out.`, staff_user_id: tag.user_id, staff_name: tag.staff_name, role_type: tag.role_type, department: tag.department, shift: open }))
      }
      const created = {
        id: demoId('shf'),
        business_id: state.business.id,
        user_id: tag.user_id,
        staff_name: tag.staff_name,
        role_type: tag.role_type,
        department: tag.department,
        rfid_tag_id: tag.id,
        rfid_uid: tag.card_uid,
        clock_in_at: nowIso,
        clock_out_at: null,
        duration_minutes: null,
        clock_in_method: 'rfid',
        clock_out_method: null,
        status: 'open',
        notes: null,
      }
      state.staffShifts!.unshift(created)
      appendDemoAudit(state, 'shift.clock_in', 'staff_shift', created.id, `${tag.staff_name} clocked IN via RFID`)
      saveDemoState(state)
      return okResponse(config, wrap({ action: 'clock_in', message: `Welcome, ${tag.staff_name}! Shift started.`, staff_user_id: tag.user_id, staff_name: tag.staff_name, role_type: tag.role_type, department: tag.department, shift: created }))
    }
    if (path === '/shifts/manual-clock-in' && method === 'POST') {
      const member = state.staff.find((s) => s.id === body.user_id || s.user_id === body.user_id)
      const created = {
        id: demoId('shf'),
        business_id: state.business.id,
        user_id: body.user_id,
        staff_name: member?.display_name || member?.full_name || 'Staff',
        role_type: member?.role || 'operational_staff',
        department: member?.department || null,
        rfid_tag_id: null,
        rfid_uid: null,
        clock_in_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        clock_out_at: null,
        duration_minutes: null,
        clock_in_method: 'manual_manager',
        clock_out_method: null,
        status: 'open',
        notes: body.notes || null,
      }
      state.staffShifts!.unshift(created)
      saveDemoState(state)
      return okResponse(config, wrap(created), 201)
    }
    const sm = path.match(/^\/shifts\/([^/]+)\/manual-clock-out$/)
    if (sm && method === 'POST') {
      const sh = state.staffShifts!.find((s) => s.id === sm[1])
      if (sh) {
        sh.status = 'closed'
        sh.clock_out_at = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
        sh.clock_out_method = 'manual_manager'
        sh.duration_minutes = Math.max(1, Math.round((Date.now() - Date.parse(sh.clock_in_at)) / 60_000))
        saveDemoState(state)
      }
      return okResponse(config, wrap(sh))
    }
  }

  if (path === '/audit-logs') {
    const mapped = state.auditLogs.map((l) => ({
      id: l.id,
      actor_name: l.actor_name || 'System',
      actor_role: l.actor_role || 'staff',
      action: l.action,
      entity_type: l.entity_type,
      entity_label: l.entity_label || l.entity_id || '',
      summary: l.summary || l.details || l.action,
      metadata: l.metadata || null,
      created_at: l.created_at,
    }))
    let filtered = mapped
    if (params.action) filtered = filtered.filter((x) => x.action === params.action)
    if (params.entity) filtered = filtered.filter((x) => x.entity_type === params.entity)
    if (params.search) {
      const q = String(params.search).toLowerCase()
      filtered = filtered.filter((x) => x.summary.toLowerCase().includes(q) || x.actor_name.toLowerCase().includes(q) || x.action.toLowerCase().includes(q))
    }
    const actions = Array.from(new Set(mapped.map((x) => x.action))).sort()
    const entities = Array.from(new Set(mapped.map((x) => x.entity_type))).sort()
    return okResponse(config, wrap({ logs: filtered, total: mapped.length, actions, entities }))
  }
  if (path === '/audit-logs/export') {
    const csv = ['timestamp,actor,action,entity,summary', ...state.auditLogs.map((l) => `"${l.created_at}","${l.actor_name}","${l.action}","${l.entity_type}","${String(l.summary || l.details || '').replace(/"/g, '""')}"`)].join('\n')
    return okResponse(config, new Blob([csv], { type: 'text/csv' }))
  }

  if (path.startsWith('/license/')) {
    if (path === '/license/refresh' || path === '/license/apply-token' || path === '/license/activate-existing') {
      state.license.last_verified_at = new Date().toISOString()
      saveDemoState(state)
    }
    return okResponse(config, wrap(state.license))
  }
  if (path.startsWith('/sync/')) {
    return okResponse(config, wrap({ enabled: false, configured: false, mode: 'demo_isolated', last_sync_at: new Date().toISOString(), tables_synced: 36, message: 'Live Demo runs 100% locally in your browser JSON store.' }))
  }

  // ── TABLES & FLOOR PLAN ─────────────────────────────────────────────────────
  if (path === '/tables') {
    if (method === 'POST') {
      const tbl = { id: demoId('tbl'), area_name: body.area_name || 'Main Terrace', table_name: body.table_name || `Table ${state.tables.length + 1}`, capacity: Number(body.capacity || 4), status: 'available' }
      state.tables.push(tbl)
      appendDemoAudit(state, 'table.create', 'table', tbl.id, `Created table ${tbl.table_name}`)
      saveDemoState(state)
      return okResponse(config, wrap(tbl), 201)
    }
    return okResponse(config, wrap(state.tables))
  }
  if (path === '/tables/transfer' && method === 'POST') {
    const from = state.tables.find((t) => t.id === body.from_table_id)
    const to = state.tables.find((t) => t.id === body.to_table_id)
    if (from && to && from.order_id) {
      const ord = state.orders.find((o) => o.id === from.order_id)
      to.status = 'occupied'; to.order_id = from.order_id; to.order_total = from.order_total; to.waitstaff_name = from.waitstaff_name; to.guest_count = from.guest_count; to.opened_at = from.opened_at
      from.status = 'available'; delete from.order_id; delete from.order_total; delete from.waitstaff_name; delete from.guest_count; delete from.opened_at
      if (ord) { ord.table_id = to.id; ord.table_name = to.table_name }
      appendDemoAudit(state, 'table.transfer', 'table', to.id, `Transferred ${from.table_name} -> ${to.table_name}`)
      saveDemoState(state)
    }
    return okResponse(config, wrap({ ok: true }))
  }
  if (path === '/tables/merge' && method === 'POST') {
    const src = state.tables.find((t) => t.id === body.source_table_id)
    const dst = state.tables.find((t) => t.id === body.target_table_id)
    if (src?.order_id && dst?.order_id) {
      const sOrd = state.orders.find((o) => o.id === src.order_id)
      const dOrd = state.orders.find((o) => o.id === dst.order_id)
      if (sOrd && dOrd) {
        dOrd.items.push(...sOrd.items)
        recalcOrder(dOrd)
        sOrd.status = 'merged'
        dst.order_total = dOrd.total_amount
        src.status = 'available'; delete src.order_id; delete src.order_total
        appendDemoAudit(state, 'table.merge', 'table', dst.id, `Merged ${src.table_name} into ${dst.table_name}`)
        saveDemoState(state)
      }
    }
    return okResponse(config, wrap({ ok: true }))
  }
  if (path === '/tables/service-requests') {
    if (method === 'POST') {
      const idx = state.serviceRequests.findIndex((r) => r.id === body.id)
      if (idx >= 0) state.serviceRequests[idx] = { ...state.serviceRequests[idx], ...body }
      else state.serviceRequests.unshift({ ...body, id: body.id || demoId('tsr') })
      saveDemoState(state)
      return okResponse(config, wrap(body), 201)
    }
    return okResponse(config, wrap(state.serviceRequests))
  }
  m = path.match(/^\/tables\/([^/]+)$/)
  if (m) {
    const idx = state.tables.findIndex((t) => t.id === m![1])
    if (idx < 0) return errResponse(config, 404, 'NOT_FOUND', 'Table not found')
    if (method === 'DELETE') {
      state.tables.splice(idx, 1)
      saveDemoState(state)
      return okResponse(config, wrap({ deleted: true }))
    }
    if (method === 'PUT') {
      Object.assign(state.tables[idx], body)
      const ord = state.orders.find((o) => o.id === state.tables[idx].order_id)
      if (ord && body.table_name) ord.table_name = body.table_name
      saveDemoState(state)
    }
    return okResponse(config, wrap(state.tables[idx]))
  }

  // ── POS ORDERS & CHECKOUT ───────────────────────────────────────────────────
  if (path === '/pos/summary') {
    const date = params.date || todayIso()
    const paidToday = state.orders.filter((o) => o.status === 'paid' && String(o.closed_at || o.opened_at).slice(0, 10) === date)
    const rev = paidToday.reduce((s, o) => s + Number(o.total_amount || 0), 0)
    return okResponse(config, wrap({ date, paid: paidToday.length, total_revenue: rev, open: state.orders.filter((o) => o.status === 'open').length }))
  }
  if (path === '/pos/orders') {
    if (method === 'POST') {
      const tbl = state.tables.find((t) => t.id === body.table_id)
      const active = getActiveDemoStaff()
      const ord = {
        id: demoId('ord'),
        order_number: `ORD-${4100 + state.orders.length}`,
        table_id: body.table_id || null,
        table_name: tbl?.table_name || body.table_name || 'Counter',
        status: 'open',
        waitstaff_id: body.waitstaff_id || active.id,
        waitstaff_name: body.waitstaff_name || active.display_name,
        guest_count: Number(body.guest_count || 2),
        customer_id: null,
        customer_name: null,
        subtotal: 0, discount: 0, total_amount: 0, paid_amount: 0, balance_due: 0, refunded_amount: 0, tax_amount: 0,
        opened_at: nowSql(), closed_at: null, items: [], payments: [],
      }
      state.orders.unshift(ord)
      if (tbl) {
        tbl.status = 'occupied'; tbl.order_id = ord.id; tbl.order_total = 0; tbl.waitstaff_name = ord.waitstaff_name; tbl.guest_count = ord.guest_count; tbl.opened_at = ord.opened_at
      }
      appendDemoAudit(state, 'order.open', 'pos_order', ord.id, `Opened ${ord.order_number} on ${ord.table_name}`)
      saveDemoState(state)
      return okResponse(config, wrap(ord), 201)
    }
    return okResponse(config, wrap(state.orders.filter((o) => o.status === 'open')))
  }

  m = path.match(/^\/pos\/orders\/([^/]+)$/)
  if (m && method === 'GET') {
    const ord = state.orders.find((o) => o.id === m![1])
    if (!ord) return errResponse(config, 404, 'NOT_FOUND', 'Order not found')
    recalcOrder(ord)
    return okResponse(config, wrap({
      ...ord,
      total_amount: Number(ord.total_amount ?? 0),
      discount: Number(ord.discount ?? 0),
      paid_amount: Number(ord.paid_amount ?? 0),
      amount_paid: Number(ord.paid_amount ?? 0),
      balance_due: Number(ord.balance_due ?? 0),
      items: (ord.items ?? []).map((it: any) => ({
        ...it,
        quantity: Number(it.quantity ?? 1),
        unit_price: Number(it.unit_price ?? 0),
        discount: Number(it.discount ?? 0),
      })),
    }))
  }
  m = path.match(/^\/pos\/orders\/([^/]+)\/items$/)
  if (m && method === 'POST') {
    const ord = state.orders.find((o) => o.id === m![1])
    if (!ord) return errResponse(config, 404, 'NOT_FOUND', 'Order not found')
    const prod = [...state.products, ...state.rooms.map((r) => ({ id: r.item_id, name: r.room_name, sku: r.sku, sale_price: r.nightly_rate, cost_price: 0 })), ...state.venues.map((v) => ({ id: v.item_id, name: v.name, sku: v.code, sale_price: v.rate_kes, cost_price: 0 }))].find((p) => p.id === body.item_id)
    const qty = Math.max(1, Number(body.quantity || 1))
    const line = {
      id: demoId('oi'),
      item_id: body.item_id || prod?.id,
      name: body.name || prod?.name || 'Item',
      sku: prod?.sku || '',
      quantity: qty,
      unit_price: Number(body.unit_price ?? prod?.sale_price ?? 0),
      cost_price: Number((prod as any)?.cost_price ?? 0),
      discount: 0,
      paid_quantity: 0,
      status: 'new',
      notes: body.notes || '',
      added_at: nowSql(),
    }
    ord.items.push(line)
    recalcOrder(ord)
    const tbl = state.tables.find((t) => t.order_id === ord.id)
    if (tbl) tbl.order_total = ord.total_amount
    saveDemoState(state)
    return okResponse(config, wrap(ord), 201)
  }
  m = path.match(/^\/pos\/orders\/([^/]+)\/items\/([^/]+)(\/quantity|\/discount)?$/)
  if (m) {
    const ord = state.orders.find((o) => o.id === m![1])
    if (!ord) return errResponse(config, 404, 'NOT_FOUND', 'Order not found')
    const idx = ord.items.findIndex((i: any) => i.id === m![2])
    if (idx < 0) return errResponse(config, 404, 'NOT_FOUND', 'Item not found')
    if (method === 'DELETE') {
      ord.items.splice(idx, 1)
    } else if (m[3] === '/quantity') {
      ord.items[idx].quantity = Math.max(1, Number(body.quantity || 1))
    } else if (m[3] === '/discount') {
      ord.items[idx].discount = Math.max(0, Number(body.discount || 0))
    }
    recalcOrder(ord)
    const tbl = state.tables.find((t) => t.order_id === ord.id)
    if (tbl) tbl.order_total = ord.total_amount
    saveDemoState(state)
    return okResponse(config, wrap(ord))
  }
  m = path.match(/^\/pos\/items\/([^/]+)\/status$/)
  if (m && method === 'PUT') {
    for (const o of state.orders) {
      const it = (o.items ?? []).find((x: any) => x.id === m![1])
      if (it) { it.status = body.status || 'dispatched'; saveDemoState(state); break }
    }
    return okResponse(config, wrap({ ok: true }))
  }
  m = path.match(/^\/pos\/orders\/([^/]+)\/(waitstaff|customer|discount|kitchen|checkout|pay|tab|settle|mpesa-stk|void)$/)
  if (m) {
    const ord = state.orders.find((o) => o.id === m![1])
    if (!ord) return errResponse(config, 404, 'NOT_FOUND', 'Order not found')
    const act = m[2]
    if (act === 'waitstaff') {
      const st = state.staff.find((u) => u.id === body.waitstaff_id)
      ord.waitstaff_id = body.waitstaff_id
      ord.waitstaff_name = body.waitstaff_name || st?.display_name || ord.waitstaff_name
      const tbl = state.tables.find((t) => t.order_id === ord.id)
      if (tbl) tbl.waitstaff_name = ord.waitstaff_name
    } else if (act === 'customer') {
      const cus = state.customers.find((c) => c.id === body.customer_id)
      ord.customer_id = body.customer_id || null
      ord.customer_name = cus?.name || null
    } else if (act === 'discount') {
      ord.discount = Math.max(0, Number(body.discount ?? 0))
      recalcOrder(ord)
    } else if (act === 'kitchen') {
      const ko = {
        id: demoId('kds'),
        order_id: ord.id,
        table_name: ord.table_name,
        waitstaff_name: ord.waitstaff_name,
        status: 'pending',
        notes: body.notes || '',
        sent_at: nowSql(),
        acknowledged_at: null,
        items: ord.items.filter((i: any) => i.status === 'new').map((i: any) => ({ id: i.id, name: i.name, quantity: i.quantity, status: 'new', notes: i.notes || '' })),
      }
      if (ko.items.length > 0) state.kitchenOrders.unshift(ko)
      appendDemoAudit(state, 'kitchen.send', 'pos_order', ord.id, `Sent ${ko.items.length} item(s) to KDS for ${ord.table_name}`)
    } else if (act === 'checkout') {
      if (body.discount != null) ord.discount = Number(body.discount)
      const lines = Array.isArray(body.payments) ? body.payments : []
      let paidNow = 0
      const addedPayments: any[] = []
      for (const p of lines) {
        const pAmt = Number(p.amount || 0)
        paidNow += pAmt
        const rec = { id: demoId('pay'), method: p.method || 'cash', amount: pAmt, reference: p.reference || '', created_at: nowSql() }
        ord.payments.push(rec)
        addedPayments.push(rec)
      }
      recalcOrder(ord)
      const netTotal = Math.max(0, Number(ord.total_amount || 0) - Number(ord.discount || 0))
      const totalPaidAll = (ord.payments ?? []).reduce((s: number, p: any) => s + Number(p.amount || 0), 0)
      const changeDue = Math.max(0, totalPaidAll - netTotal)
      const balDue = Math.max(0, netTotal - totalPaidAll)
      const netExclVat = Math.round((netTotal / 1.16) * 100) / 100
      const vatAmt = Math.round((netTotal - netExclVat) * 100) / 100
      ord.paid_amount = totalPaidAll
      ord.balance_due = balDue
      ord.status = balDue > 0.01 && (ord.customer_id || body.allow_partial) ? 'tab' : 'paid'
      ord.closed_at = ord.status === 'paid' ? nowSql() : null
      for (const line of ord.items) {
        const prod = state.products.find((p) => p.id === line.item_id)
        if (prod && prod.track_inventory) prod.quantity_on_hand = Math.max(0, prod.quantity_on_hand - line.quantity)
      }
      const tbl = state.tables.find((t) => t.order_id === ord.id)
      if (tbl) { tbl.status = 'available'; delete tbl.order_id; delete tbl.order_total; delete tbl.waitstaff_name; delete tbl.guest_count; delete tbl.opened_at }
      appendDemoAudit(state, 'order.checkout', 'pos_order', ord.id, `Closed ${ord.order_number} (${ord.status.toUpperCase()}) — KES ${netTotal.toLocaleString()}`)
      saveDemoState(state)
      return okResponse(config, wrap({
        ...ord,
        order_id: ord.id,
        total: netTotal,
        net_amount: netExclVat,
        vat_amount: vatAmt,
        paid: paidNow,
        change_due: changeDue,
        balance_due: balDue,
        payments: addedPayments.length > 0 ? addedPayments : ord.payments,
      }))
    } else if (act === 'pay' || act === 'settle') {
      let amt = Number(body.custom_amount ?? body.amount ?? body.payments?.reduce((s: number, p: any) => s + Number(p.amount || 0), 0) ?? 0)
      if (Array.isArray(body.items) && body.items.length > 0) {
        let itemTotal = 0
        for (const sel of body.items) {
          const line = (ord.items ?? []).find((x: any) => x.id === sel.item_id)
          if (line) {
            const q = Math.min(Math.max(0, Number(sel.quantity || 0)), Math.max(0, Number(line.quantity || 0) - Number(line.paid_quantity || 0)))
            const perUnit = Number(line.unit_price || 0) - (Number(line.discount || 0) / Math.max(1, Number(line.quantity || 1)))
            line.paid_quantity = Number(line.paid_quantity || 0) + q
            itemTotal += perUnit * q
          }
        }
        amt = Math.round(itemTotal * 100) / 100
      }
      if (amt <= 0) amt = Number(ord.balance_due || 0)
      const tendered = Number(body.tendered_amount ?? amt)
      const changeDue = Math.max(0, Math.round((tendered - amt) * 100) / 100)
      const payRec = { id: demoId('pay'), method: body.method || body.payments?.[0]?.method || 'mpesa', amount: amt, reference: body.reference || '', created_at: nowSql() }
      ord.payments.push(payRec)
      recalcOrder(ord)
      if (ord.balance_due <= 0.01) { ord.status = 'paid'; ord.closed_at = nowSql() }
      const cus = state.customers.find((c) => c.id === ord.customer_id)
      if (cus) {
        const openTabs = state.orders.filter((o) => o.customer_id === cus.id && o.status === 'tab')
        cus.open_tabs_count = openTabs.length
        cus.open_tab_balance = openTabs.reduce((s, o) => s + Number(o.balance_due || 0), 0)
      }
      appendDemoAudit(state, 'tab.settle', 'pos_order', ord.id, `Settled KES ${amt.toLocaleString()} on tab ${ord.order_number}`)
      saveDemoState(state)
      const tabDetail = {
        ...formatOrderFullDetail(ord),
        remaining_balance: Number(ord.balance_due || 0),
        unallocated_paid_amount: 0,
      }
      return okResponse(config, wrap({
        ...ord,
        status: ord.status,
        paid_now: amt,
        change_due: changeDue,
        balance_due: Number(ord.balance_due || 0),
        payment: payRec,
        tab: tabDetail,
      }))
    } else if (act === 'tab') {
      return okResponse(config, wrap({
        ...formatOrderFullDetail(ord),
        remaining_balance: ord.balance_due,
        unallocated_paid_amount: 0,
      }))
    } else if (act === 'mpesa-stk') {
      return okResponse(config, wrap({ ok: true, checkout_request_id: demoId('ws_CO'), customer_message: `Simulated M-Pesa STK prompt sent to ${body.phone} for KES ${Number(body.amount || ord.balance_due).toLocaleString()}` }))
    } else if (act === 'void') {
      ord.status = 'voided'; ord.closed_at = nowSql()
      const tbl = state.tables.find((t) => t.order_id === ord.id)
      if (tbl) { tbl.status = 'available'; delete tbl.order_id; delete tbl.order_total }
      appendDemoAudit(state, 'order.void', 'pos_order', ord.id, `Voided ${ord.order_number}`)
    }
    saveDemoState(state)
    return okResponse(config, wrap(ord))
  }

  // ── ORDERS HISTORY & REFUNDS & CUSTOMERS ────────────────────────────────────
  if (path === '/orders') {
    let rows = state.orders.map(formatOrderSummaryRow)
    if (params.status && params.status !== 'all') rows = rows.filter((o) => o.status === params.status)
    if (params.payment_status && params.payment_status !== 'all') rows = rows.filter((o) => o.payment_status === params.payment_status)
    if (params.table) rows = rows.filter((o) => o.table_name === params.table || o.table_id === params.table)
    if (params.staff) rows = rows.filter((o) => o.waitstaff_id === params.staff || o.cashier_id === params.staff)
    if (params.start_date) rows = rows.filter((o) => String(o.opened_at).slice(0, 10) >= params.start_date)
    if (params.end_date) rows = rows.filter((o) => String(o.opened_at).slice(0, 10) <= params.end_date)
    if (params.search) {
      const q = String(params.search).toLowerCase()
      rows = rows.filter((o) =>
        o.order_number.toLowerCase().includes(q) ||
        (o.table_name || '').toLowerCase().includes(q) ||
        (o.customer_name || '').toLowerCase().includes(q),
      )
    }
    const page = Math.max(1, Number(params.page || 1))
    const limit = Math.max(1, Number(params.limit || 25))
    const total = rows.length
    const totalPages = Math.max(1, Math.ceil(total / limit))
    const slice = rows.slice((page - 1) * limit, page * limit)
    return okResponse(config, wrap({ items: slice, total, page, limit, total_pages: totalPages }))
  }
  m = path.match(/^\/orders\/([^/]+)(\/reprint)?$/)
  if (m) {
    const ord = state.orders.find((o) => o.id === m![1])
    if (!ord) return errResponse(config, 404, 'NOT_FOUND', 'Order not found')
    if (m[2]) appendDemoAudit(state, 'order.reprint', 'pos_order', ord.id, `Reprinted receipt ${ord.order_number}`)
    saveDemoState(state)
    return okResponse(config, wrap(formatOrderFullDetail(ord)))
  }

  if (path === '/pos/refund-requests') {
    if (method === 'POST') {
      const ord = state.orders.find((o) => o.id === body.order_id)
      const r = {
        id: demoId('ref'),
        order_id: body.order_id,
        order_number: ord?.order_number || body.order_id,
        table_name: ord?.table_name || null,
        customer_name: ord?.customer_name || null,
        order_total: Number(ord?.total_amount || 0),
        order_status: ord?.status || 'paid',
        order_refunded_amount: Number(ord?.refunded_amount || 0),
        request_type: body.request_type || 'partial_refund',
        amount: Number(body.amount || 0),
        refund_method: body.refund_method || 'cash',
        reason: body.reason || '',
        restock_items: body.restock_items ? 1 : 0,
        status: 'pending',
        requested_by: getActiveDemoStaff().id,
        requested_by_name: getActiveDemoStaff().display_name,
        requested_at: nowSql(),
        created_at: nowSql(),
        reviewed_by: null,
        reviewed_by_name: null,
        review_notes: null,
        reviewed_at: null,
      }
      state.refundRequests.unshift(r)
      appendDemoAudit(state, 'refund.request', 'refund_request', r.id, `Requested refund KES ${r.amount.toLocaleString()} for ${r.order_number}`)
      saveDemoState(state)
      return okResponse(config, wrap(r), 201)
    }
    const allFormatted = state.refundRequests.map((r) => {
      const ord = state.orders.find((o) => o.id === r.order_id)
      return {
        ...r,
        table_name: r.table_name ?? ord?.table_name ?? null,
        customer_name: r.customer_name ?? ord?.customer_name ?? null,
        order_total: Number(r.order_total ?? ord?.total_amount ?? 0),
        order_status: r.order_status ?? ord?.status ?? 'paid',
        order_refunded_amount: Number(r.order_refunded_amount ?? ord?.refunded_amount ?? 0),
        restock_items: Number(r.restock_items ?? 0),
        requested_by: r.requested_by ?? 'usr_cashier',
        requested_at: r.requested_at ?? r.created_at ?? nowSql(),
      }
    })
    const pendingCount = allFormatted.filter((r) => r.status === 'pending').length
    const approvedTotal = allFormatted.filter((r) => r.status === 'approved').reduce((s, r) => s + Number(r.amount || 0), 0)
    const items = params.status && params.status !== 'all' ? allFormatted.filter((r) => r.status === params.status) : allFormatted
    return okResponse(config, wrap({ items, pending_count: pendingCount, approved_total: approvedTotal }))
  }
  m = path.match(/^\/pos\/refund-requests\/([^/]+)\/(approve|reject)$/)
  if (m && method === 'POST') {
    const r = state.refundRequests.find((x) => x.id === m![1])
    if (r) {
      r.status = m[2] === 'approve' ? 'approved' : 'rejected'
      r.reviewed_by = getActiveDemoStaff().id
      r.reviewed_by_name = getActiveDemoStaff().display_name
      r.review_notes = body.review_notes || ''
      r.reviewed_at = nowSql()
      if (m[2] === 'approve') {
        const ord = state.orders.find((o) => o.id === r.order_id)
        if (ord) ord.refunded_amount = Number(ord.refunded_amount || 0) + Number(r.amount || 0)
      }
      appendDemoAudit(state, `refund.${m[2]}`, 'refund_request', r.id, `${r.status.toUpperCase()} refund KES ${Number(r.amount || 0).toLocaleString()}`)
      saveDemoState(state)
    }
    return okResponse(config, wrap(r))
  }

  const formatDemoCustomer = (c: any) => {
    const tabOrders = state.orders.filter((o) => o.customer_id === c.id && o.status === 'tab')
    const liveBalance = tabOrders.length > 0
      ? tabOrders.reduce((s, o) => s + Number(o.balance_due ?? 0), 0)
      : Number(c.balance_due ?? c.open_tab_balance ?? 0)
    const liveOpenTabs = tabOrders.length > 0 ? tabOrders.length : Number(c.open_tabs ?? c.open_tabs_count ?? 0)
    return {
      ...c,
      balance_due: liveBalance,
      open_tab_balance: liveBalance,
      open_tabs: liveOpenTabs,
      open_tabs_count: liveOpenTabs,
    }
  }

  if (path === '/customers') {
    if (method === 'POST') {
      const c = { id: demoId('cus'), name: body.name || 'Customer', phone: body.phone || '', email: body.email || '', notes: body.notes || '', open_tab_balance: 0, open_tabs_count: 0, balance_due: 0, open_tabs: 0 }
      state.customers.unshift(c)
      saveDemoState(state)
      return okResponse(config, wrap(formatDemoCustomer(c)), 201)
    }
    const q = String(params.search || '').toLowerCase()
    const list = state.customers
      .filter((c) => !q || c.name.toLowerCase().includes(q) || (c.phone || '').includes(q))
      .map(formatDemoCustomer)
    return okResponse(config, wrap(list))
  }
  m = path.match(/^\/customers\/([^/]+)$/)
  if (m) {
    const c = state.customers.find((x) => x.id === m![1])
    if (!c) return errResponse(config, 404, 'NOT_FOUND', 'Customer not found')
    if (method === 'PUT') { Object.assign(c, body); saveDemoState(state) }
    const orders = state.orders.filter((o) => o.customer_id === c.id).map(formatOrderSummaryRow)
    return okResponse(config, wrap({ ...formatDemoCustomer(c), orders }))
  }

  // ── KITCHEN DISPLAY SYSTEM (KDS) ────────────────────────────────────────────
  if (path === '/kitchen/orders') {
    return okResponse(config, wrap(state.kitchenOrders.filter((k) => k.items.some((i: any) => i.status !== 'dispatched'))))
  }
  m = path.match(/^\/kitchen\/orders\/([^/]+)\/ack$/)
  if (m && method === 'POST') {
    const ko = state.kitchenOrders.find((k) => k.id === m![1])
    if (ko) {
      ko.status = 'in_progress'
      ko.acknowledged_at = nowSql()
      ko.items.forEach((i: any) => { if (i.status === 'new') i.status = 'processing' })
      saveDemoState(state)
    }
    return okResponse(config, wrap(ko))
  }
  m = path.match(/^\/kitchen\/items\/([^/]+)\/dispatch$/)
  if (m && method === 'PUT') {
    for (const ko of state.kitchenOrders) {
      const it = ko.items.find((i: any) => i.id === m![1])
      if (it) { it.status = 'dispatched'; it.dispatched_at = nowSql() }
    }
    for (const o of state.orders) {
      const it = (o.items ?? []).find((i: any) => i.id === m![1])
      if (it) { it.status = 'dispatched'; it.dispatched_at = nowSql() }
    }
    saveDemoState(state)
    return okResponse(config, wrap({ ok: true }))
  }

  // ── ACCOMMODATION ROOMS ─────────────────────────────────────────────────────
  if (path === '/accommodation/rooms') {
    if (method === 'POST') {
      const rm = {
        item_id: demoId('rm'),
        room_name: body.name || 'New Room',
        sku: body.sku || `RM-${state.rooms.length + 101}`,
        nightly_rate: Number(body.nightly_rate || 5000),
        description: body.description || '',
        status: 'ready',
        current_order_id: null,
        guest_label: null,
        occupied_at: null,
        readying_at: null,
        next_readying_at: null,
        notes: body.notes || null,
        today_booking: null,
      }
      state.rooms.push(rm)
      appendDemoAudit(state, 'accommodation.room_create', 'room', rm.item_id, `Created room ${rm.room_name}`)
      saveDemoState(state)
      return okResponse(config, wrap(rm), 201)
    }
    return okResponse(config, wrap(state.rooms))
  }
  m = path.match(/^\/accommodation\/rooms\/([^/]+)(\/(ready|readying|occupied))?$/)
  if (m) {
    const idx = state.rooms.findIndex((r) => r.item_id === m![1])
    if (idx < 0) return errResponse(config, 404, 'NOT_FOUND', 'Room not found')
    const rm = state.rooms[idx]
    if (method === 'DELETE') {
      state.rooms.splice(idx, 1)
      saveDemoState(state)
      return okResponse(config, wrap({ deleted: true }))
    }
    if (m[3]) {
      rm.status = m[3]
      if (m[3] === 'ready') { rm.occupied_at = null; rm.readying_at = null; rm.current_order_id = null; rm.guest_label = null }
      if (m[3] === 'readying') { rm.readying_at = new Date().toISOString(); if (body.notes) rm.notes = body.notes }
      if (m[3] === 'occupied') { rm.occupied_at = new Date().toISOString() }
      appendDemoAudit(state, `accommodation.${m[3]}`, 'room', rm.item_id, `${rm.room_name} -> ${m[3]}`)
    } else if (method === 'PUT') {
      if (body.name) rm.room_name = body.name
      if (body.sku !== undefined) rm.sku = body.sku
      if (body.nightly_rate !== undefined) rm.nightly_rate = Number(body.nightly_rate)
      if (body.description !== undefined) rm.description = body.description
      if (body.notes !== undefined) rm.notes = body.notes
    }
    saveDemoState(state)
    return okResponse(config, wrap(rm))
  }

  // ── DYNAMIC EVENT VENUES ────────────────────────────────────────────────────
  if (path === '/venues') {
    if (method === 'POST') {
      const code = (body.code || `VEN-${String(body.name || 'NEW').replace(/[^A-Za-z0-9]/g, '').slice(0, 6)}`).toUpperCase()
      const v = {
        id: demoId('ven'),
        business_id: state.business.id,
        item_id: demoId('vitem'),
        name: body.name || 'New Event Venue',
        code,
        description: body.description || '',
        capacity_pax: Number(body.capacity_pax || 50),
        pricing_unit: body.pricing_unit || 'FULL_DAY',
        rate_kes: Number(body.rate_kes || 0),
        deposit_pct: Number(body.deposit_pct || 0),
        amenities: Array.isArray(body.amenities) ? body.amenities : [],
        status: body.status || 'READY',
        image_url: body.image_url || null,
        is_active: true,
        sort_order: state.venues.length + 1,
        notes: body.notes || null,
        created_at: nowSql(),
        updated_at: nowSql(),
        today_booking: null,
      }
      state.venues.push(v)
      appendDemoAudit(state, 'venue.create', 'event_venue', v.id, `Created Event Venue: ${v.name} (KES ${v.rate_kes.toLocaleString()} / ${v.pricing_unit})`)
      saveDemoState(state)
      return okResponse(config, wrap(v), 201)
    }
    const activeOnly = !params.include_inactive
    const list = state.venues.filter((v) => (!activeOnly || v.is_active) && (!params.status || v.status === params.status))
    return okResponse(config, wrap(list))
  }
  m = path.match(/^\/venues\/([^/]+)(\/status)?$/)
  if (m) {
    const v = state.venues.find((x) => x.id === m![1])
    if (!v) return errResponse(config, 404, 'NOT_FOUND', 'Venue not found')
    if (method === 'DELETE') {
      v.is_active = false
      appendDemoAudit(state, 'venue.delete', 'event_venue', v.id, `Deactivated venue ${v.name}`)
      saveDemoState(state)
      return okResponse(config, wrap({ deactivated: true }))
    }
    if (m[2] === '/status') {
      v.status = String(body.status || 'READY').toUpperCase()
      if (body.notes !== undefined) v.notes = body.notes
      v.updated_at = nowSql()
      appendDemoAudit(state, 'venue.status_change', 'event_venue', v.id, `${v.name} -> ${v.status}`)
    } else if (method === 'PUT') {
      Object.assign(v, body, { updated_at: nowSql() })
      appendDemoAudit(state, 'venue.update', 'event_venue', v.id, `Updated venue ${v.name}`)
    }
    saveDemoState(state)
    return okResponse(config, wrap(v))
  }

  // ── BOOKINGS CALENDAR ───────────────────────────────────────────────────────
  if (path === '/bookings/unread-count') {
    const cnt = state.bookings.filter((b) => b.is_read === 0 && b.status !== 'cancelled').length
    return okResponse(config, wrap({ unread_count: cnt }))
  }
  if (path === '/bookings/acknowledge-all' && method === 'POST') {
    state.bookings.forEach((b) => { b.is_read = 1 })
    saveDemoState(state)
    return okResponse(config, wrap({ ok: true }))
  }
  if (path === '/bookings/availability') {
    const btype = params.booking_type === 'room' ? 'room' : 'conference_hall'
    const dates: string[] = []
    for (const b of state.bookings) {
      if (b.status === 'cancelled') continue
      if (btype === 'room' && b.item_id !== params.item_id) continue
      if (btype !== 'room' && params.venue_id && b.venue_id !== params.venue_id) continue
      let cur = b.booking_date
      let guard = 0
      while (cur <= b.end_date && guard < 60) {
        dates.push(cur)
        cur = addDaysIso(cur, 1)
        guard++
      }
    }
    return okResponse(config, wrap({ booking_type: btype, item_id: params.item_id, venue_id: params.venue_id, booked_dates: Array.from(new Set(dates)) }))
  }
  if (path === '/bookings') {
    if (method === 'POST') {
      const isRoom = body.booking_type === 'room'
      const nights = Math.max(1, Number(body.nights || 1))
      const endDate = addDaysIso(body.booking_date, nights - 1)
      const rm = isRoom ? state.rooms.find((r) => r.item_id === body.item_id) : null
      const ven = !isRoom ? state.venues.find((v) => v.id === body.venue_id) : null
      const overlap = state.bookings.some((b) => {
        if (b.status === 'cancelled') return false
        const sameSpace = isRoom ? b.item_id === body.item_id : b.venue_id === ven?.id
        return sameSpace && b.booking_date <= endDate && b.end_date >= body.booking_date
      })
      if (overlap) return errResponse(config, 409, 'DOUBLE_BOOKING', 'That space is already booked on the selected date(s).')
      const baseUnit = isRoom ? Number(rm?.nightly_rate ?? 0) : Number(ven?.rate_kes ?? 0)
      const totalRate = body.rate_override_kes != null ? Number(body.rate_override_kes) : baseUnit * nights
      const bk = {
        id: demoId('bk'),
        business_id: state.business.id,
        booking_type: isRoom ? 'room' : 'conference_hall',
        item_id: isRoom ? rm?.item_id : ven?.item_id,
        venue_id: ven?.id ?? null,
        space_name: isRoom ? (rm?.room_name ?? 'Room') : (ven?.name ?? 'Event Venue'),
        venue_name_snapshot: ven?.name ?? null,
        pricing_unit: ven?.pricing_unit ?? null,
        booking_date: body.booking_date,
        end_date: endDate,
        nights,
        rate_kes: totalRate,
        customer_name: body.customer_name,
        customer_phone: body.customer_phone || null,
        customer_email: body.customer_email || null,
        guests_count: Number(body.guests_count || 1),
        notes: body.notes || null,
        status: 'confirmed',
        source: 'pos',
        is_read: 1,
        order_id: null,
        created_by: getActiveDemoStaff().id,
        created_at: nowSql(),
        updated_at: nowSql(),
      }
      state.bookings.unshift(bk)
      appendDemoAudit(state, 'booking.create', 'booking', bk.id, `Booked ${bk.space_name} for ${bk.customer_name} (${bk.booking_date})`)
      saveDemoState(state)
      return okResponse(config, wrap(bk), 201)
    }
    let list = [...state.bookings]
    if (!params.include_cancelled) list = list.filter((b) => b.status !== 'cancelled')
    if (params.booking_type) {
      const want = params.booking_type === 'room' ? 'room' : 'conference_hall'
      list = list.filter((b) => b.booking_type === want)
    }
    const unread = state.bookings.filter((b) => b.is_read === 0 && b.status !== 'cancelled').length
    return okResponse(config, wrap({ items: list, unread_count: unread, venues: state.venues.filter((v) => v.is_active) }))
  }
  m = path.match(/^\/bookings\/([^/]+)(\/(check-in|acknowledge|cancel))?$/)
  if (m) {
    const bk = state.bookings.find((b) => b.id === m![1])
    if (!bk) return errResponse(config, 404, 'NOT_FOUND', 'Booking not found')
    if (m[3] === 'acknowledge') {
      bk.is_read = 1; if (bk.status === 'pending') bk.status = 'confirmed'
      saveDemoState(state)
      return okResponse(config, wrap(bk))
    }
    if (m[3] === 'cancel') {
      bk.status = 'cancelled'
      saveDemoState(state)
      return okResponse(config, wrap(bk))
    }
    if (m[3] === 'check-in') {
      const ordId = demoId('ord')
      const ord = {
        id: ordId,
        order_number: `ORD-${4100 + state.orders.length}`,
        table_id: null,
        table_name: bk.space_name,
        status: 'open',
        waitstaff_id: getActiveDemoStaff().id,
        waitstaff_name: getActiveDemoStaff().display_name,
        guest_count: bk.guests_count,
        customer_id: null,
        customer_name: bk.customer_name,
        subtotal: bk.rate_kes, discount: 0, total_amount: bk.rate_kes, paid_amount: 0, balance_due: bk.rate_kes, refunded_amount: 0,
        tax_amount: Math.round((bk.rate_kes - bk.rate_kes / 1.16) * 100) / 100,
        opened_at: nowSql(), closed_at: null,
        items: [{ id: demoId('oi'), item_id: bk.item_id, name: bk.space_name, sku: '', quantity: bk.nights, unit_price: bk.rate_kes / Math.max(1, bk.nights), discount: 0, paid_quantity: 0, status: 'dispatched', added_at: nowSql() }],
        payments: [],
      }
      state.orders.unshift(ord)
      bk.status = 'checked_in'; bk.is_read = 1; bk.order_id = ordId
      if (bk.booking_type === 'room') {
        const rm = state.rooms.find((r) => r.item_id === bk.item_id)
        if (rm) { rm.status = 'occupied'; rm.current_order_id = ordId; rm.guest_label = bk.customer_name }
      } else if (bk.venue_id) {
        const ven = state.venues.find((v) => v.id === bk.venue_id)
        if (ven) ven.status = 'BOOKED'
      }
      appendDemoAudit(state, 'booking.check_in', 'booking', bk.id, `Checked in ${bk.space_name} -> ${ord.order_number}`)
      saveDemoState(state)
      return okResponse(config, wrap({ booking: bk, order_id: ordId }))
    }
    if (method === 'PUT') {
      Object.assign(bk, body, { updated_at: nowSql() })
      saveDemoState(state)
      return okResponse(config, wrap(bk))
    }
  }

  // ── INVENTORY, RECIPES, BATCHES, STOCK TAKES, POs ───────────────────────────
  if (path === '/inventory/categories') {
    if (method === 'POST') {
      const c = { id: demoId('cat'), name: body.name, color: body.color || '#6366f1', department: body.department || null, is_active: 1, is_system: 0, item_count: 0 }
      state.categories.push(c)
      saveDemoState(state)
      return okResponse(config, wrap(c), 201)
    }
    const colors = ['#6366f1', '#10b981', '#f59e0b', '#ec4899', '#06b6d4', '#8b5cf6', '#3b82f6']
    const all = state.categories.map((c, idx) => ({
      ...c,
      color: c.color || colors[idx % colors.length],
      is_active: c.is_active === false || c.is_active === 0 ? 0 : 1,
    }))
    return okResponse(config, wrap(params.include_inactive ? all : all.filter((c) => c.is_active !== 0)))
  }
  m = path.match(/^\/inventory\/categories\/([^/]+)$/)
  if (m) {
    const idx = state.categories.findIndex((c) => c.id === m![1])
    if (idx < 0) return errResponse(config, 404, 'NOT_FOUND', 'Category not found')
    if (method === 'DELETE') { state.categories.splice(idx, 1); saveDemoState(state); return okResponse(config, wrap({ deleted: true })) }
    if (method === 'PUT') { Object.assign(state.categories[idx], body); saveDemoState(state) }
    return okResponse(config, wrap(state.categories[idx]))
  }

  if (path === '/inventory/items') {
    if (method === 'POST') {
      const cat = state.categories.find((c) => c.id === body.category_id)
      const isIng = body.item_type === 'assembly'
      const costPrice = isIng && body.purchase_cost && body.units_per_cost
        ? Math.round((Number(body.purchase_cost) / Math.max(1, Number(body.units_per_cost))) * 100) / 100
        : Number(body.cost_price || 0)
      const item = formatInventoryItem({
        id: demoId(isIng ? 'ing' : 'prd'),
        category_id: body.category_id || null,
        category_name: cat?.name || 'General',
        category_department: cat?.department || null,
        sku: body.sku || `SKU-${Math.floor(1000 + Math.random() * 9000)}`,
        name: body.name,
        item_type: isIng ? 'assembly' : 'product',
        unit: body.unit_of_measure || body.unit || 'pcs',
        unit_of_measure: body.unit_of_measure || body.unit || 'pcs',
        purchase_cost: Number(body.purchase_cost || 0),
        units_per_cost: Number(body.units_per_cost || 1),
        cost_price: costPrice,
        sale_price: isIng ? 0 : Number(body.sale_price || 0),
        quantity_on_hand: Number(body.quantity ?? body.quantity_on_hand ?? 0),
        wip_quantity: 0,
        reorder_level: Number(body.reorder_level || 5),
        track_inventory: body.track_inventory !== false,
        is_active: 1,
        is_unmanaged: false,
      })
      if (isIng) state.ingredients.unshift(item)
      else state.products.unshift(item)
      saveDemoState(state)
      return okResponse(config, wrap(item), 201)
    }
    const roomItems = state.rooms.map((r) => formatInventoryItem({ id: r.item_id, category_id: 'cat_accom', category_name: 'Accommodation', category_department: 'Accommodation', sku: r.sku, name: r.room_name, item_type: 'product', unit_of_measure: 'night', cost_price: 0, sale_price: r.nightly_rate, quantity_on_hand: 0, track_inventory: false, is_active: 1 }))
    const venueItems = state.venues.filter((v) => v.is_active).map((v) => formatInventoryItem({ id: v.item_id, category_id: 'cat_events', category_name: 'Events & Venues', category_department: 'Events', sku: v.code, name: v.name, item_type: 'product', unit_of_measure: v.pricing_unit, cost_price: 0, sale_price: v.rate_kes, quantity_on_hand: 0, track_inventory: false, is_active: 1 }))
    const prods = state.products.map(formatInventoryItem)
    const ings = state.ingredients.map(formatInventoryItem)
    let list = params.item_type === 'assembly'
      ? ings
      : params.item_type === 'product'
        ? [...prods, ...(params.exclude_accommodation ? [] : [...roomItems, ...venueItems])]
        : [...prods, ...ings, ...(params.exclude_accommodation ? [] : [...roomItems, ...venueItems])]
    if (params.category_id) list = list.filter((i) => i.category_id === params.category_id)
    return okResponse(config, wrap(list))
  }
  if (path === '/inventory/items/bulk-delete' && method === 'POST') {
    const ids = new Set(body.ids || [])
    state.products = state.products.filter((i) => !ids.has(i.id))
    state.ingredients = state.ingredients.filter((i) => !ids.has(i.id))
    saveDemoState(state)
    return okResponse(config, wrap({ deleted: ids.size }))
  }
  if (path === '/inventory/alerts') {
    const low = [...state.products, ...state.ingredients].map(formatInventoryItem).filter((i) => i.track_inventory && i.quantity_on_hand <= i.reorder_level)
    return okResponse(config, wrap(low))
  }
  if (path === '/inventory/export' || path === '/inventory/export/products') {
    const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const csv = [
      'id,name,category,sku,sale_price,cost_price,stock_qty,reorder_level,is_assembled,production_mode,image_url,tags',
      ...state.products.map((p) =>
        [
          esc(p.id),
          esc(p.name),
          esc(p.category_name || ''),
          esc(p.sku || ''),
          p.sale_price ?? '',
          p.cost_price ?? '',
          p.quantity_on_hand ?? 0,
          p.reorder_level ?? 5,
          p.is_assembled ? 'true' : 'false',
          esc(p.production_type === 'staged' ? 'staged' : 'one_step'),
          esc(p.image_url || ''),
          esc(p.tags || ''),
        ].join(','),
      ),
    ].join('\n') + '\n'
    return okResponse(config, new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  }
  if (path === '/inventory/export/ingredients') {
    const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const csv = [
      'id,name,unit,cost_price,stock_qty,reorder_level',
      ...state.ingredients.map((i) =>
        [
          esc(i.id),
          esc(i.name),
          esc(i.unit_of_measure || i.unit || 'unit'),
          i.cost_price ?? '',
          i.quantity_on_hand ?? 0,
          i.reorder_level ?? 5,
        ].join(','),
      ),
    ].join('\n') + '\n'
    return okResponse(config, new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  }
  if (path === '/inventory/export/recipes') {
    const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const rows = Object.entries(state.recipes || {})
      .filter(([, comps]) => Array.isArray(comps) && comps.length > 0)
      .map(([prodId, comps]) => {
        const list = (comps as any[])
          .map((c) => {
            const q = Number(c.quantity ?? 1)
            return Math.abs(q - 1) < 1e-6 ? String(c.ingredient_id) : `${c.ingredient_id}:${q}`
          })
          .join('|')
        return `${esc(prodId)},${esc(list)}`
      })
    return okResponse(config, new Blob([['products,ingredients', ...rows].join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }))
  }
  if (
    (path === '/inventory/import' ||
      path === '/inventory/import/products' ||
      path === '/inventory/import/ingredients' ||
      path === '/inventory/import/recipes') &&
    method === 'POST'
  ) {
    const raw = typeof config.data === 'string' ? config.data : ''
    const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    if (lines.length < 2) {
      return okResponse(config, wrap({ imported: 0, updated: 0, skipped: 0, linked_recipes: 0, recalculated_products: 0, errors: ['CSV has no data rows'] }))
    }
    const parseLine = (line: string) =>
      line.split(',').map((s) => s.trim().replace(/^"|"$/g, ''))
    const headers = parseLine(lines[0]).map((h) => h.toLowerCase())
    const col = (row: string[], name: string) => {
      const idx = headers.indexOf(name)
      return idx >= 0 ? (row[idx] ?? '').trim() : ''
    }
    let imported = 0, updated = 0, skipped = 0, linked_recipes = 0, recalculated_products = 0
    const errors: string[] = []
    if (path.endsWith('/recipes')) {
      const seen = new Set<string>()
      for (let i = 1; i < lines.length; i++) {
        const row = parseLine(lines[i])
        const pRef = col(row, 'products') || col(row, 'product') || col(row, 'product_id')
        const ingSpec = col(row, 'ingredients') || col(row, 'ingredient_ids')
        if (!pRef || !ingSpec) { skipped++; errors.push(`Row ${i + 1}: missing products or ingredients`); continue }
        const prod = state.products.find((p) => p.id === pRef || p.sku === pRef || p.name.toLowerCase() === pRef.toLowerCase())
        if (!prod) { skipped++; errors.push(`Row ${i + 1}: unknown product "${pRef}"`); continue }
        if (seen.has(prod.id)) { skipped++; errors.push(`Row ${i + 1}: duplicate product "${pRef}" in recipes CSV`); continue }
        seen.add(prod.id)
        const comps: any[] = []
        let rowErr = false
        for (const tok of ingSpec.split('|').map((s) => s.trim()).filter(Boolean)) {
          const [ref, qtyStr] = tok.split(':')
          const ing = state.ingredients.find((x) => x.id === ref || x.sku === ref || x.name.toLowerCase() === ref.toLowerCase())
          if (!ing) { rowErr = true; errors.push(`Row ${i + 1}: unknown ingredient "${ref}"`); break }
          const q = qtyStr ? parseFloat(qtyStr) : 1
          if (!Number.isFinite(q) || q <= 0) { rowErr = true; errors.push(`Row ${i + 1}: invalid quantity for "${ref}"`); break }
          comps.push({ ingredient_id: ing.id, quantity: q })
        }
        if (rowErr || comps.length === 0) { skipped++; continue }
        state.recipes[prod.id] = comps
        prod.is_assembled = true
        prod.is_unmanaged = false
        const minBatch = comps.reduce((acc, c) => {
          const ing = state.ingredients.find((x) => x.id === c.ingredient_id)
          const avail = Math.floor(Number(ing?.quantity_on_hand ?? 0) / Math.max(1e-6, c.quantity))
          return Math.min(acc, avail)
        }, Number.MAX_SAFE_INTEGER)
        prod.quantity_on_hand = Number.isFinite(minBatch) ? Math.max(0, minBatch) : 0
        linked_recipes++; recalculated_products++; imported++
      }
    } else if (path.endsWith('/ingredients')) {
      for (let i = 1; i < lines.length; i++) {
        const row = parseLine(lines[i])
        const id = col(row, 'id')
        const name = col(row, 'name')
        if (!name) { skipped++; continue }
        const existing = state.ingredients.find((x) => (id && x.id === id) || x.name.toLowerCase() === name.toLowerCase())
        const payload = {
          name,
          unit_of_measure: col(row, 'unit') || 'unit',
          cost_price: parseFloat(col(row, 'cost_price')) || 0,
          quantity_on_hand: parseFloat(col(row, 'stock_qty')) || 0,
          reorder_level: parseFloat(col(row, 'reorder_level')) || 5,
        }
        if (existing) { Object.assign(existing, payload); updated++ }
        else { state.ingredients.push(formatInventoryItem({ id: id || demoId('ing'), sku: id || demoId('ING'), item_type: 'assembly', sale_price: 0, ...payload })); imported++ }
      }
    } else {
      for (let i = 1; i < lines.length; i++) {
        const row = parseLine(lines[i])
        const id = col(row, 'id')
        const name = col(row, 'name')
        if (!name) { skipped++; continue }
        const catName = col(row, 'category') || 'General'
        let cat = state.categories.find((c) => c.name.toLowerCase() === catName.toLowerCase())
        if (!cat) { cat = { id: demoId('cat'), name: catName, color: '#6366f1', department: null, is_active: 1, is_system: 0 }; state.categories.push(cat) }
        const sku = col(row, 'sku') || id || `SKU-${Math.floor(1000 + Math.random() * 9000)}`
        const existing = state.products.find((x) => (id && x.id === id) || (sku && x.sku === sku) || x.name.toLowerCase() === name.toLowerCase())
        const payload = {
          name, sku, category_id: cat.id, category_name: cat.name,
          sale_price: parseFloat(col(row, 'sale_price')) || 0,
          cost_price: parseFloat(col(row, 'cost_price')) || 0,
          quantity_on_hand: parseFloat(col(row, 'stock_qty')) || 0,
          reorder_level: parseFloat(col(row, 'reorder_level')) || 5,
          is_assembled: col(row, 'is_assembled').toLowerCase() === 'true',
          production_type: col(row, 'production_mode').toLowerCase() === 'staged' ? 'staged' : 'one_step',
          image_url: col(row, 'image_url') || null,
          tags: col(row, 'tags') || null,
        }
        if (existing) { Object.assign(existing, payload); updated++ }
        else { state.products.push(formatInventoryItem({ id: id || demoId('prd'), item_type: 'product', ...payload })); imported++ }
      }
    }
    saveDemoState(state)
    return okResponse(config, wrap({ imported, updated, skipped, linked_recipes, recalculated_products, errors }))
  }
  if (path === '/inventory/batches/expiring') {
    const days = Number(params.days || 30)
    const cutoff = addDaysIso(todayIso(), days)
    return okResponse(config, wrap(state.batches.filter((b) => b.quantity_remaining > 0 && b.expiry_date <= cutoff)))
  }
  m = path.match(/^\/inventory\/items\/([^/]+)(\/(price|adjust|spoil|recipe|batches|process|complete-processing))?$/)
  if (m) {
    const item = [...state.products, ...state.ingredients].find((i) => i.id === m![1])
    if (!item) return errResponse(config, 404, 'NOT_FOUND', 'Inventory item not found')
    const sub = m[3]
    if (!sub && method === 'PUT') { Object.assign(item, body); saveDemoState(state); return okResponse(config, wrap(formatInventoryItem(item))) }
    if (sub === 'price') { Object.assign(item, body); saveDemoState(state); return okResponse(config, wrap(formatInventoryItem(item))) }
    if (sub === 'adjust') { item.quantity_on_hand = Math.max(0, Number(item.quantity_on_hand) + Number(body.quantity_delta ?? body.quantity ?? 0)); saveDemoState(state); return okResponse(config, wrap(formatInventoryItem(item))) }
    if (sub === 'spoil') { item.quantity_on_hand = Math.max(0, Number(item.quantity_on_hand) - Math.abs(Number(body.quantity || 1))); appendDemoAudit(state, 'stock.spoil', 'inventory_item', item.id, `Recorded spoil on ${item.name}`); saveDemoState(state); return okResponse(config, wrap(formatInventoryItem(item))) }
    if (sub === 'recipe') {
      if (method === 'PUT') {
        state.recipes[item.id] = body.components || body.ingredients || []
        item.is_unmanaged = state.recipes[item.id].length === 0
        saveDemoState(state)
      }
      const comps = state.recipes[item.id] ?? []
      return okResponse(config, wrap({ item_id: item.id, is_assembled: comps.length > 0, components: comps }))
    }
    if (sub === 'batches') {
      if (method === 'POST') {
        const b = { id: demoId('bat'), item_id: item.id, item_name: item.name, batch_number: body.batch_number || `LOT-${Date.now().toString().slice(-4)}`, quantity_received: Number(body.quantity || 10), quantity_remaining: Number(body.quantity || 10), unit_cost: Number(body.unit_cost || item.cost_price), expiry_date: body.expiry_date || addDaysIso(todayIso(), 30), received_at: nowSql() }
        state.batches.unshift(b)
        saveDemoState(state)
        return okResponse(config, wrap(b), 201)
      }
      return okResponse(config, wrap(state.batches.filter((b) => b.item_id === item.id)))
    }
    if (sub === 'process') {
      const qty = Math.max(1, Number(body.quantity || 1))
      item.wip_quantity = Number(item.wip_quantity || 0) + qty
      appendDemoAudit(state, 'stock.process_start', 'inventory_item', item.id, `Started WIP batch of ${qty} on ${item.name}`)
      saveDemoState(state)
      return okResponse(config, wrap(formatInventoryItem(item)))
    }
    if (sub === 'complete-processing') {
      const qty = Math.min(Number(item.wip_quantity || 0), Math.max(1, Number(body.quantity || 1)))
      item.wip_quantity = Math.max(0, Number(item.wip_quantity || 0) - qty)
      item.quantity_on_hand = Number(item.quantity_on_hand || 0) + qty
      appendDemoAudit(state, 'stock.process_complete', 'inventory_item', item.id, `Completed WIP batch of ${qty} on ${item.name}`)
      saveDemoState(state)
      return okResponse(config, wrap(formatInventoryItem(item)))
    }
  }
  if (path === '/inventory/suppliers') {
    if (method === 'POST') { const s = { id: demoId('sup'), ...body }; state.suppliers.unshift(s); saveDemoState(state); return okResponse(config, wrap(s), 201) }
    return okResponse(config, wrap(state.suppliers))
  }
  if (path === '/inventory/requisitions') {
    if (method === 'POST') { const po = { id: demoId('po'), po_number: `PO-2026-0${43 + state.requisitions.length}`, status: 'draft', total_cost: 0, created_at: nowSql(), lines: [], ...body }; state.requisitions.unshift(po); saveDemoState(state); return okResponse(config, wrap(po), 201) }
    return okResponse(config, wrap(state.requisitions))
  }
  m = path.match(/^\/inventory\/requisitions\/([^/]+)(\/submit)?$/)
  if (m) {
    const po = state.requisitions.find((r) => r.id === m![1])
    if (po && m[2]) { po.status = 'submitted'; saveDemoState(state) }
    return okResponse(config, wrap(po))
  }
  if (path === '/inventory/stocktakes') {
    if (method === 'POST') {
      const scope = body.scope || 'counter'
      const pool = scope === 'kitchen' ? state.ingredients : state.products.filter((p) => p.category_department !== 'Kitchen')
      const st = {
        id: demoId('st'), scope, status: 'in_progress', started_by: getActiveDemoStaff().display_name, created_at: nowSql(), completed_at: null, notes: body.notes || '',
        lines: pool.map((i) => ({ id: demoId('stl'), item_id: i.id, item_name: i.name, system_quantity: i.quantity_on_hand, counted_quantity: i.quantity_on_hand, variance: 0, notes: '' })),
      }
      state.stockTakes.unshift(st)
      saveDemoState(state)
      return okResponse(config, wrap(st), 201)
    }
    return okResponse(config, wrap(state.stockTakes))
  }
  m = path.match(/^\/inventory\/stocktakes\/([^/]+)(\/complete)?$/)
  if (m) {
    const st = state.stockTakes.find((x) => x.id === m![1])
    if (method === 'DELETE') { state.stockTakes = state.stockTakes.filter((x) => x.id !== m![1]); saveDemoState(state); return okResponse(config, wrap({ deleted: true })) }
    if (st && m[2]) { st.status = 'completed'; st.completed_at = nowSql(); saveDemoState(state) }
    return okResponse(config, wrap(st))
  }
  m = path.match(/^\/inventory\/stocktake-lines\/([^/]+)\/count$/)
  if (m && method === 'PUT') {
    for (const st of state.stockTakes) {
      const line = st.lines.find((l: any) => l.id === m![1])
      if (line) { line.counted_quantity = Number(body.counted_quantity ?? line.counted_quantity); line.variance = line.counted_quantity - line.system_quantity; saveDemoState(state); return okResponse(config, wrap(line)) }
    }
  }

  // ── ANALYTICS & EXECUTIVE INSIGHTS (LIVE FROM JSON STATE) ───────────────────
  if (path === '/analytics/executive' || path === '/analytics/executive/export') {
    const snap = buildRemoteExecSnapshot(state)
    const endIso = params.end_date || todayIso()
    const startIso = params.start_date || addDaysIso(endIso, -30)
    const report = computeExecutiveInsightsFromSnapshot(snap, state.business.id, startIso, endIso)
    if (path.endsWith('/export')) {
      return okResponse(config, new Blob([exportExecutiveBriefCsv(report)], { type: 'text/csv' }))
    }
    return okResponse(config, wrap(report))
  }
  if (path === '/analytics/revenue' || path === '/analytics/revenue/export') {
    const paid = filterOrdersByDate(state.orders, params.start_date, params.end_date)
    const byDay: Record<string, any> = {}
    for (const o of paid) {
      const d = String(o.closed_at || o.opened_at).slice(0, 10)
      if (!byDay[d]) byDay[d] = { period: d, date: d, gross_sales: 0, discounts: 0, net_sales: 0, tax: 0, orders_count: 0 }
      byDay[d].gross_sales += o.subtotal
      byDay[d].discounts += o.discount
      byDay[d].net_sales += o.total_amount
      byDay[d].tax += o.tax_amount
      byDay[d].orders_count += 1
    }
    const summary = Object.values(byDay).sort((a: any, b: any) => a.date.localeCompare(b.date))
    const totalNet = paid.reduce((s, o) => s + o.total_amount, 0)
    if (path.endsWith('/export')) {
      const csv = ['date,orders,gross_sales,discounts,net_sales', ...summary.map((r: any) => `${r.date},${r.orders_count},${r.gross_sales},${r.discounts},${r.net_sales}`)].join('\n')
      return okResponse(config, new Blob([csv], { type: 'text/csv' }))
    }
    return okResponse(config, wrap({ summary, total_net_sales: totalNet, total_gross_sales: paid.reduce((s, o) => s + o.subtotal, 0), total_discounts: paid.reduce((s, o) => s + o.discount, 0), total_orders: paid.length }))
  }
  if (path === '/analytics/products' || path === '/analytics/products/export') {
    const paid = filterOrdersByDate(state.orders, params.start_date, params.end_date)
    const map: Record<string, any> = {}
    for (const o of paid) {
      for (const it of o.items ?? []) {
        const key = it.item_id || it.name
        if (!map[key]) map[key] = { item_id: key, sku: it.sku || '', name: it.name, items_sold: 0, net_sales: 0, orders_count: 0 }
        map[key].items_sold += it.quantity
        map[key].net_sales += it.quantity * it.unit_price
        map[key].orders_count += 1
      }
    }
    const items = Object.values(map).sort((a: any, b: any) => b.net_sales - a.net_sales)
    return okResponse(config, wrap({ items, total_items_sold: items.reduce((s: number, x: any) => s + x.items_sold, 0), total_net_sales: items.reduce((s: number, x: any) => s + x.net_sales, 0), total_orders: paid.length }))
  }
  if (path === '/analytics/categories' || path === '/analytics/categories/export') {
    const paid = filterOrdersByDate(state.orders, params.start_date, params.end_date)
    const prodCat: Record<string, string> = {}
    state.products.forEach((p) => { prodCat[p.id] = p.category_name })
    const map: Record<string, any> = {}
    for (const o of paid) {
      for (const it of o.items ?? []) {
        const cname = prodCat[it.item_id] || 'Other'
        if (!map[cname]) map[cname] = { category_name: cname, items_sold: 0, net_sales: 0, orders_count: 0 }
        map[cname].items_sold += it.quantity
        map[cname].net_sales += it.quantity * it.unit_price
        map[cname].orders_count += 1
      }
    }
    const cats = Object.values(map).sort((a: any, b: any) => b.net_sales - a.net_sales)
    return okResponse(config, wrap({ categories: cats, total_items_sold: cats.reduce((s: number, x: any) => s + x.items_sold, 0), total_net_sales: cats.reduce((s: number, x: any) => s + x.net_sales, 0) }))
  }
  if (path === '/analytics/staff' || path === '/analytics/staff/export') {
    const paid = filterOrdersByDate(state.orders, params.start_date, params.end_date)
    const map: Record<string, any> = {}
    for (const o of paid) {
      const name = o.waitstaff_name || 'Unassigned'
      if (!map[name]) map[name] = { staff_name: name, orders_count: 0, items_sold: 0, net_sales: 0, avg_order_value: 0 }
      map[name].orders_count += 1
      map[name].items_sold += (o.items ?? []).reduce((s: number, i: any) => s + i.quantity, 0)
      map[name].net_sales += o.total_amount
    }
    const list = Object.values(map).map((s: any) => ({ ...s, avg_order_value: s.orders_count ? Math.round(s.net_sales / s.orders_count) : 0 })).sort((a: any, b: any) => b.net_sales - a.net_sales)
    return okResponse(config, wrap({ staff: list, total_net_sales: list.reduce((s: number, x: any) => s + x.net_sales, 0), total_orders: paid.length }))
  }
  if (path === '/sync/config' && method === 'get') {
    return okResponse(config, wrap({
      company_id: state.business.id,
      device_id: 'demo-device-001',
      device_name: 'Demo Counter PC',
      runtime_mode: 'HOST_SERVER',
      supabase_url: 'https://demo.supabase.co',
      has_anon_key: true,
      sync_enabled: true,
      auth_email: 'sync@savannahbreeze.co.ke',
      authenticated: true,
      auth_expired: false,
      last_pull_cursor: 42,
      last_pull_at: new Date().toISOString(),
      last_push_at: new Date().toISOString(),
      last_backup_at: new Date().toISOString(),
      last_backup_size_bytes: 18432,
      last_error: null,
      pending_outbox_count: 0,
      failed_outbox_count: 0,
      synced_outbox_count: 18,
    }))
  }
  if (path === '/sync/config' && method === 'put') {
    return okResponse(config, wrap({
      company_id: state.business.id,
      device_id: 'demo-device-001',
      device_name: body?.device_name || 'Demo Counter PC',
      runtime_mode: body?.runtime_mode || 'HOST_SERVER',
      supabase_url: body?.supabase_url || 'https://demo.supabase.co',
      has_anon_key: true,
      sync_enabled: body?.sync_enabled ?? true,
      auth_email: body?.auth_email || 'sync@savannahbreeze.co.ke',
      authenticated: true,
      auth_expired: false,
      last_pull_cursor: 42,
      last_pull_at: new Date().toISOString(),
      last_push_at: new Date().toISOString(),
      last_backup_at: new Date().toISOString(),
      last_backup_size_bytes: 18432,
      last_error: null,
      pending_outbox_count: 0,
      failed_outbox_count: 0,
      synced_outbox_count: 18,
    }))
  }
  if (path === '/sync/outbox' && method === 'get') {
    return okResponse(config, wrap({ pending_count: 0, failed_count: 0, synced_count: 18, items: [] }))
  }
  if ((path === '/sync/push-now' || path === '/sync/pull-now') && method === 'post') {
    return okResponse(config, wrap({ attempted: 0, accepted: 0, applied: 0, skipped_echoes: 0, skipped_stale: 0, new_cursor: 42, error: null, auth_expired: false }))
  }
  if (path === '/sync/backup-now' && method === 'post') {
    return okResponse(config, wrap({
      id: `snap_demo_${Date.now()}`,
      company_id: state.business.id,
      device_id: 'demo-device-001',
      storage_path: `${state.business.id}/demo-backup.json.gz`,
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      schema_version: '4.4.0',
      size_bytes: 18944,
      row_counts_json: '{}',
      created_at: new Date().toISOString(),
    }))
  }
  if (path === '/sync/backups' && method === 'get') {
    return okResponse(config, wrap({
      backups: [{
        id: 'snap_demo_01',
        company_id: state.business.id,
        device_id: 'demo-device-001',
        storage_path: `${state.business.id}/20261227T000000Z.json.gz`,
        sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        schema_version: '4.4.0',
        size_bytes: 18432,
        row_counts_json: '{}',
        created_at: new Date().toISOString(),
      }],
    }))
  }
  if (path === '/sync/restore' && method === 'post') {
    return okResponse(config, wrap({ restored: true, restored_rows: 142, safety_copy: 'smeazy.db.pre-restore' }))
  }
  if (path === '/analytics/service-requests') {
    const reqs = state.serviceRequests
    return okResponse(config, wrap({
      total_requests: reqs.length,
      call_waiter_count: reqs.filter((r) => r.request_type === 'CALL_WAITER').length,
      request_bill_count: reqs.filter((r) => r.request_type === 'REQUEST_BILL').length,
      avg_response_seconds: 42,
      peak_hours: [{ hour: '13:00', requests_count: 4 }, { hour: '19:00', requests_count: 9 }, { hour: '20:00', requests_count: 11 }],
      per_table: [{ table_number: 14, total: 5, call_waiter: 2, request_bill: 3, avg_response_seconds: 38 }],
    }))
  }

  // ── DIGITAX KENYA eTIMS FISCAL DEMO SIMULATION ─────────────────────────────
  const demoFiscal = ((state as any).fiscalConfig ??= {
    provider: 'digitax',
    environment: 'sandbox',
    enabled: false,
    auto_submit_on_checkout: true,
    digitax_business_id: 'DEMO-BIZ-001',
    has_api_key: false,
    api_key_masked: null,
    auth_header_mode: 'bearer',
    callback_url: '',
    has_webhook_secret: false,
    default_catering_levy_pct: 2,
    default_service_charge_pct: 0,
    kra_connection_ready: false,
    pending_count: 0,
    submitted_count: 0,
    completed_count: 0,
    failed_count: 0,
  })
  if (path === '/fiscal/config') {
    if (method === 'PUT') {
      if (body.provider !== undefined) demoFiscal.provider = body.provider
      if (body.environment !== undefined) demoFiscal.environment = body.environment
      if (body.enabled !== undefined) demoFiscal.enabled = Boolean(body.enabled)
      if (body.auto_submit_on_checkout !== undefined) demoFiscal.auto_submit_on_checkout = Boolean(body.auto_submit_on_checkout)
      if (body.digitax_business_id !== undefined) demoFiscal.digitax_business_id = String(body.digitax_business_id || '').trim()
      if (body.auth_header_mode !== undefined) demoFiscal.auth_header_mode = body.auth_header_mode
      if (body.callback_url !== undefined) demoFiscal.callback_url = String(body.callback_url || '').trim()
      if (body.default_catering_levy_pct !== undefined) demoFiscal.default_catering_levy_pct = Number(body.default_catering_levy_pct || 0)
      if (body.default_service_charge_pct !== undefined) demoFiscal.default_service_charge_pct = Number(body.default_service_charge_pct || 0)
      if (body.clear_api_key) { demoFiscal.has_api_key = false; demoFiscal.api_key_masked = null }
      else if (body.api_key) {
        const k = String(body.api_key).trim()
        demoFiscal.has_api_key = true
        demoFiscal.api_key_masked = k.length > 8 ? `${k.slice(0, 4)}••••${k.slice(-4)}` : '••••••••'
      }
      if (body.clear_webhook_secret) demoFiscal.has_webhook_secret = false
      else if (body.webhook_secret) demoFiscal.has_webhook_secret = true
      saveDemoState(state)
    }
    return okResponse(config, wrap(demoFiscal))
  }
  if (path === '/fiscal/test-connection' && method === 'POST') {
    demoFiscal.kra_connection_ready = Boolean(demoFiscal.has_api_key)
    saveDemoState(state)
    return okResponse(config, wrap({
      ok: true,
      environment: demoFiscal.environment,
      message: 'Demo mode: DigiTax Kenya v2 connection check simulated cleanly.',
    }))
  }
  if (path === '/fiscal/items') {
    return okResponse(config, wrap(state.products.map((p) => ({
      local_item_id: p.id,
      name: p.name,
      sku: p.sku,
      sale_price: p.sale_price,
      item_class_code: '50202201',
      tax_type: 'B',
      item_type_code: '2',
      quantity_unit: 'U',
      package_unit: 'NT',
      catering_levy_pct: demoFiscal.default_catering_levy_pct ?? 0,
      digitax_item_id: `dt_item_${p.id.slice(-6)}`,
      synced_at: nowSql(),
    }))))
  }
  if (path === '/fiscal/items/sync-all' && method === 'POST') {
    return okResponse(config, wrap({ synced: state.products.length, failed: 0, errors: [] }))
  }
  if (path === '/fiscal/outbox') {
    return okResponse(config, wrap({ pending_count: 0, submitted_count: 0, completed_count: 0, failed_count: 0, items: [] }))
  }
  if ((path === '/fiscal/outbox/process' || path === '/fiscal/outbox/retry-failed') && method === 'POST') {
    return okResponse(config, wrap({ processed: 0, completed: 0, failed: 0 }))
  }
  m = path.match(/^\/fiscal\/orders\/([^/]+)$/)
  if (m) {
    if (!demoFiscal.enabled || demoFiscal.provider !== 'digitax') {
      return okResponse(config, wrap(null))
    }
    const shortInv = `SMZ-${m[1].replace(/[^A-Za-z0-9]/g, '').slice(-10).toUpperCase()}`
    const bizId = demoFiscal.digitax_business_id || 'DEMO-BIZ-001'
    return okResponse(config, wrap({
      id: `fisc_${m[1]}`,
      order_id: m[1],
      provider: 'digitax',
      doc_type: 'sale',
      status: 'completed',
      trader_invoice_number: shortInv,
      offline_qr_url: `https://receipt.dg.tax/r/${bizId}/${shortInv}`,
      etims_qr_url: `https://receipt.dg.tax/r/${bizId}/${shortInv}`,
      kra_receipt_number: `KRA-DEMO-${shortInv.slice(-6)}`,
      kra_invoice_number: shortInv,
      catering_levy_amount: 0,
      service_charge_amount: 0,
      error_message: null,
    }))
  }

  return okResponse(config, wrap({}))
}

let installed = false

export async function initDemoRuntime(): Promise<void> {
  if (!installed) {
    installed = true
    const demoAdapter: AxiosAdapter = (config) => routeDemoRequest(config)
    api.defaults.adapter = demoAdapter
  }

  const state = await ensureDemoState()
  const owner = state.staff[0]
  setActiveDemoStaffId(owner.id)
  useDeviceStore.getState().setBusiness(state.business)
  if (!useAuthStore.getState().token) {
    useAuthStore.getState().setAuth({
      token: `demo-jwt-${owner.id}`,
      user: {
        id: owner.id,
        username: owner.username,
        email: owner.email,
        role: owner.role,
        roles: owner.roles,
        display_name: owner.display_name,
      },
      business: state.business,
      tenant: state.tenant,
      onboarding_complete: true,
      isRemoteExec: false,
    })
  }
}

export async function demoTauriInvoke(cmd: string, args?: Record<string, unknown>): Promise<any> {
  const state = getDemoStateSync()
  if (cmd === 'pn532_get_reader_status') {
    return {
      connected: true,
      port: 'COM5 (Simulated Demo)',
      manual_override: null,
      firmware: 'PN532 IC 0x32 FW 1.6 (Live Demo)',
      vid: 0x1a86,
      pid: 0x7523,
      available_ports: [{ port: 'COM5', vid: 0x1a86, pid: 0x7523, label: 'USB-SERIAL CH340 (Demo PN532)' }],
      error: null,
    }
  }
  if (cmd === 'pn532_read_member_card') {
    const first = state.membersProgram.members[0]
    const card = first?.cards?.[0] ?? { card_uid: '665A893B', chip_type: 'MIFARE_CLASSIC_1K', block4_token: '534D5A344B3950325738583351563554' }
    return {
      uid: card.card_uid,
      chip_type: card.chip_type,
      sak: 0x08,
      block4_hex: card.block4_token,
      auth_key_used: 'Key A (FF..FF)',
      payload: `M1:${card.card_uid}:${card.block4_token}`,
    }
  }
  if (cmd === 'pn532_provision_member_card') {
    return {
      uid: String(args?.expected_uid || '665A893B'),
      chip_type: 'MIFARE_CLASSIC_1K',
      block4_hex: String(args?.token_hex || '534D5A344B3950325738583351563554'),
      verified: true,
    }
  }
  return null
}
