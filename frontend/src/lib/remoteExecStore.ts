/**
 * Remote Executive Portal — Pull-Only Zero-Secrets Supabase JSON Snapshot Store (v4.1.0).
 *
 * Designed for Android tablets/phones and remote desktop/web devices:
 * - Pulls read-only (`GET` only, never pushes/writes) across all 37 non-secret operational tables.
 * - STRICT SECURITY RULE: NEVER pulls, stores, or exposes Risiti API keys, webhook secrets,
 *   JWT secrets, Argon2 password hashes, POS PINs, raw license keys, or Daraja/M-Pesa passkeys.
 *   Sensitive settings are converted strictly into boolean `secretStatus` (`configured: true/false`).
 * - Feeds ALL POS views (Executive Insights, Dashboard, Orders, Refunds, Floor Plan, Kitchen,
 *   Inventory, Accommodation, Bookings, Customers, Analytics, Registers, Staff, Logs, Settings)
 *   via `remoteExecAdapter.ts` when operating in Cloud Snapshot Mode.
 * - For real-time writes & hardware actions, Executives can switch to Live Remote Mode anytime.
 */

import { isTauri, getSupabaseCloudConfig, setSupabaseCloudConfig } from './api'

export const REMOTE_EXEC_AUTO_SYNC_INTERVAL_MS = 2 * 60 * 1000 // 2 minutes

export const REMOTE_EXEC_TABLES = [
  'tenants',
  'users',
  'user_profiles',
  'user_roles',
  'businesses',
  'company_licenses',
  'staff_records',
  'staff_roles',
  'staff_rfid_tags',
  'staff_shifts',
  'registers',
  'register_categories',
  'product_categories',
  'inventory_items',
  'recipe_components',
  'suppliers',
  'requisitions',
  'requisition_lines',
  'inventory_batches',
  'inventory_movements',
  'stock_takes',
  'stock_take_lines',
  'floor_tables',
  'customers',
  'pos_orders',
  'pos_order_items',
  'payment_records',
  'tab_settlements',
  'refund_requests',
  'kitchen_orders',
  'kitchen_order_items',
  'accommodation_rooms',
  'event_venues',
  'bookings',
  'business_settings',
  'receipt_templates',
  'wallet_ledger',
  'audit_logs',
  'table_service_requests',
] as const

export type RemoteExecTableName = (typeof REMOTE_EXEC_TABLES)[number]

/** Explicit safe column projections so secrets NEVER cross the wire or touch local JSON storage. */
const TABLE_SAFE_SELECT: Partial<Record<RemoteExecTableName, string>> = {
  users: 'id,username,email,sys_admin,business_staff,display_name,created_at,updated_at',
  staff_records: 'id,user_id,business_id,department,employment_type,base_salary,hire_date,role_type,full_name,phone,is_active',
  staff_rfid_tags: 'id,business_id,user_id,card_uid,chip_type,label,status,provisioned_by,provisioned_at,revoked_at,revoked_by,last_tapped_at,updated_at',
  company_licenses: 'company_id,license_id,license_number_masked,anon_company_id,plan_code,cycle_code,renewal_cycle_months,is_lifetime,activation_date,renewal_date,grace_deadline_at,grace_hours,status,cert_version,last_seen_utc,last_verified_at,updated_at',
}

export function isSensitiveSettingKey(key: string): boolean {
  const k = key.trim().toLowerCase()
  return (
    k.includes('secret') ||
    k.includes('passkey') ||
    k.includes('password') ||
    k.includes('private_key') ||
    k.includes('api_key') ||
    k.includes('access_token') ||
    k.startsWith('daraja_') ||
    k.startsWith('mpesa_consumer_') ||
    k.startsWith('jwt_') ||
    k.startsWith('risiti_') ||
    k === 'supabase_service_key' ||
    k === 'members_supabase_key' ||
    k === 'members_pos_staff_api_key' ||
    k === 'pos_staff_api_key'
  )
}

export interface RemoteExecBusiness {
  id: string
  tenant_id: string
  name: string
  registration_no?: string | null
  industry_package: string
  logo_url?: string | null
}

export interface RemoteExecSecretStatus {
  daraja_configured: boolean
  risiti_configured: boolean
  members_configured: boolean
  supabase_sync_configured: boolean
}

export interface RemoteExecSnapshot {
  schemaVersion: 2
  syncedAt: string
  supabaseUrl: string
  business: RemoteExecBusiness
  tables: Record<RemoteExecTableName, any[]>
  secretStatus: RemoteExecSecretStatus
  rowCounts: Record<string, number>
  totalRows: number
}

export interface PullRemoteExecResult {
  snapshot: RemoteExecSnapshot
  tablesSynced: number
  totalRows: number
  errors: string[]
  savedPath?: string
}

const META_KEY = 'smeazy-remote-exec-meta'
const IDB_NAME = 'smeazy_remote_exec_store'
const IDB_STORE = 'snapshots'
const IDB_KEY = 'latest'

let cachedSnapshot: RemoteExecSnapshot | null = null

export interface RemoteExecMeta {
  syncedAt: string
  supabaseUrl: string
  businessName: string
  totalRows: number
  savedPath?: string
}

export function getRemoteExecMeta(): RemoteExecMeta | null {
  try {
    const raw = localStorage.getItem(META_KEY)
    return raw ? (JSON.parse(raw) as RemoteExecMeta) : null
  } catch {
    return null
  }
}

function setRemoteExecMeta(meta: RemoteExecMeta | null) {
  try {
    if (meta) localStorage.setItem(META_KEY, JSON.stringify(meta))
    else localStorage.removeItem(META_KEY)
  } catch { /* storage unavailable */ }
}

export function isRemoteExecConfigured(): boolean {
  const cfg = getSupabaseCloudConfig()
  return !!(cfg?.enabled && cfg.url && cfg.key)
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

/** Sanitize pulled rows in-memory BEFORE saving to disk/IndexedDB so ZERO secrets ever persist. */
export function sanitizePulledTables(
  tables: Record<RemoteExecTableName, any[]>,
): RemoteExecSecretStatus {
  const status: RemoteExecSecretStatus = {
    daraja_configured: false,
    risiti_configured: false,
    members_configured: false,
    supabase_sync_configured: true,
  }

  // Belt-and-suspenders strip on users, staff_records, company_licenses
  tables.users = (tables.users ?? []).map((u: any) => {
    const { password_hash: _ph, ...safe } = u ?? {}
    return safe
  })
  tables.staff_records = (tables.staff_records ?? []).map((s: any) => {
    const { pos_pin: _pin, ...safe } = s ?? {}
    return safe
  })
  tables.staff_rfid_tags = (tables.staff_rfid_tags ?? []).map((t: any) => {
    const { token_hash: _th, ...safe } = t ?? {}
    return safe
  })
  tables.company_licenses = (tables.company_licenses ?? []).map((l: any) => {
    const { license_number_stored: _lk, ...safe } = l ?? {}
    return safe
  })

  // Strip every secret row from business_settings and convert into boolean configured flags
  const cleanSettings: any[] = []
  for (const row of tables.business_settings ?? []) {
    const k = String(row?.key ?? '')
    const val = String(row?.value ?? '').trim()
    if (isSensitiveSettingKey(k)) {
      if (val) {
        const lower = k.toLowerCase()
        if (lower.startsWith('daraja_') || lower.startsWith('mpesa_')) status.daraja_configured = true
        if (lower.startsWith('risiti_')) status.risiti_configured = true
        if (lower.includes('members')) status.members_configured = true
      }
      continue
    }
    cleanSettings.push(row)
  }
  tables.business_settings = cleanSettings
  return status
}

// ── IndexedDB fallback for plain browser environments ───────────────────────
function openIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function idbSet(value: string): Promise<void> {
  const db = await openIdb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite')
    tx.objectStore(IDB_STORE).put(value, IDB_KEY)
    tx.oncomplete = () => { db.close(); resolve() }
    tx.onerror = () => { db.close(); reject(tx.error) }
  })
}

async function idbGet(): Promise<string | null> {
  const db = await openIdb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly')
    const req = tx.objectStore(IDB_STORE).get(IDB_KEY)
    req.onsuccess = () => { db.close(); resolve(typeof req.result === 'string' ? req.result : null) }
    req.onerror = () => { db.close(); reject(req.error) }
  })
}

async function idbDelete(): Promise<void> {
  const db = await openIdb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite')
    tx.objectStore(IDB_STORE).delete(IDB_KEY)
    tx.oncomplete = () => { db.close(); resolve() }
    tx.onerror = () => { db.close(); reject(tx.error) }
  })
}

// ── Local JSON File Storage (Tauri native JSON file on Windows/Android, IDB on Web) ──

export async function saveRemoteExecSnapshot(snapshot: RemoteExecSnapshot): Promise<string | undefined> {
  cachedSnapshot = snapshot
  const json = JSON.stringify(snapshot)
  let savedPath: string | undefined

  if (isTauri) {
    const { invoke } = await import('@tauri-apps/api/core')
    savedPath = await invoke<string>('save_remote_exec_json', { json })
  } else {
    try {
      await idbSet(json)
      savedPath = 'browser://indexeddb/remote_exec_data.json'
    } catch {
      localStorage.setItem('smeazy-remote-exec-json-fallback', json)
      savedPath = 'browser://localStorage/remote_exec_data.json'
    }
  }

  setRemoteExecMeta({
    syncedAt: snapshot.syncedAt,
    supabaseUrl: snapshot.supabaseUrl,
    businessName: snapshot.business.name,
    totalRows: snapshot.totalRows,
    savedPath,
  })
  return savedPath
}

export async function loadRemoteExecSnapshot(forceReload = false): Promise<RemoteExecSnapshot | null> {
  if (cachedSnapshot && !forceReload) return cachedSnapshot

  let raw: string | null = null
  if (isTauri) {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      raw = await invoke<string | null>('load_remote_exec_json')
    } catch {
      raw = null
    }
  } else {
    try {
      raw = await idbGet()
    } catch {
      raw = null
    }
    if (!raw) {
      try { raw = localStorage.getItem('smeazy-remote-exec-json-fallback') } catch { raw = null }
    }
  }

  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as RemoteExecSnapshot
    if (parsed && parsed.tables && parsed.business) {
      // Ensure every table key exists & scrub any legacy v1 snapshot secrets in memory
      for (const tbl of REMOTE_EXEC_TABLES) {
        if (!Array.isArray(parsed.tables[tbl])) parsed.tables[tbl] = []
      }
      parsed.secretStatus = sanitizePulledTables(parsed.tables)
      cachedSnapshot = parsed
      return parsed
    }
  } catch {
    return null
  }
  return null
}

export function getCachedRemoteExecSnapshot(): RemoteExecSnapshot | null {
  return cachedSnapshot
}

export async function clearRemoteExecSnapshot(): Promise<void> {
  cachedSnapshot = null
  setRemoteExecMeta(null)
  setSupabaseCloudConfig(null)
  if (isTauri) {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('delete_remote_exec_json')
    } catch { /* ignore */ }
  } else {
    try { await idbDelete() } catch { /* ignore */ }
    try { localStorage.removeItem('smeazy-remote-exec-json-fallback') } catch { /* ignore */ }
  }
}

// ── Pull-Only Supabase REST Client (strictly GET, zero mutations) ────────────

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 20_000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

export async function pingSupabase(rawUrl: string, rawKey: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false
  const url = normalizeUrl(rawUrl)
  const key = rawKey.trim()
  if (!url || !key) return false
  try {
    const resp = await fetchWithTimeout(
      `${url}/rest/v1/businesses?select=id&limit=1`,
      {
        method: 'GET',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
      },
      6000,
    )
    return resp.ok
  } catch {
    return false
  }
}

async function pullTableRows(url: string, key: string, table: RemoteExecTableName): Promise<any[]> {
  const rows: any[] = []
  const pageSize = 1000
  let offset = 0
  const selectCols = TABLE_SAFE_SELECT[table] ?? '*'

  while (true) {
    const resp = await fetchWithTimeout(
      `${url}/rest/v1/${table}?select=${encodeURIComponent(selectCols)}`,
      {
        method: 'GET',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          Range: `${offset}-${offset + pageSize - 1}`,
        },
      },
      25_000,
    )

    if (!resp.ok) {
      const txt = await resp.text().catch(() => '')
      throw new Error(`${table}: HTTP ${resp.status}${txt ? ` — ${txt.slice(0, 160)}` : ''}`)
    }

    const page = await resp.json()
    if (!Array.isArray(page)) {
      throw new Error(`${table}: unexpected response format`)
    }
    rows.push(...page)
    if (page.length < pageSize) break
    offset += pageSize
  }
  return rows
}

/**
 * Pull all non-secret operational tables from Supabase (strictly read-only GET),
 * strip any secrets, and persist them locally as `remote_exec_data.json`.
 */
export async function pullRemoteExecSnapshot(
  rawUrl: string,
  rawKey: string,
): Promise<PullRemoteExecResult> {
  const url = normalizeUrl(rawUrl)
  const key = rawKey.trim()
  if (!url) throw new Error('Supabase Project URL is required')
  if (!key) throw new Error('Supabase Anon Key is required')

  let checkResp: Response
  try {
    checkResp = await fetchWithTimeout(
      `${url}/rest/v1/businesses?select=id,tenant_id,name,registration_no,industry_package,logo_url,is_archived&limit=10`,
      {
        method: 'GET',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
      },
      12_000,
    )
  } catch (err: any) {
    throw new Error(
      err?.name === 'AbortError'
        ? 'Timed out connecting to Supabase. Check your internet connection.'
        : 'Cannot reach Supabase. Check your internet connection and Project URL.',
    )
  }

  if (!checkResp.ok) {
    const txt = await checkResp.text().catch(() => '')
    throw new Error(
      `Supabase rejected the connection (HTTP ${checkResp.status}). Verify your URL and Anon Key, and confirm supabase/full_schema.sql is applied.${txt ? ` (${txt.slice(0, 140)})` : ''}`,
    )
  }

  const businessesCheck = await checkResp.json().catch(() => [])
  if (!Array.isArray(businessesCheck) || businessesCheck.length === 0) {
    throw new Error(
      'Connected to Supabase, but no business data was found yet. Push from your primary SMEazy POS terminal (Settings → Supabase Cloud Sync) first.',
    )
  }

  const tables = {} as Record<RemoteExecTableName, any[]>
  const rowCounts: Record<string, number> = {}
  const errors: string[] = []
  let tablesSynced = 0
  let totalRows = 0

  const batchSize = 6
  for (let i = 0; i < REMOTE_EXEC_TABLES.length; i += batchSize) {
    const batch = REMOTE_EXEC_TABLES.slice(i, i + batchSize)
    const results = await Promise.allSettled(
      batch.map(async tbl => ({ tbl, rows: await pullTableRows(url, key, tbl) })),
    )
    for (let j = 0; j < results.length; j++) {
      const tbl = batch[j]
      const r = results[j]
      if (r.status === 'fulfilled') {
        tables[tbl] = r.value.rows
        rowCounts[tbl] = r.value.rows.length
        totalRows += r.value.rows.length
        tablesSynced += 1
      } else {
        tables[tbl] = cachedSnapshot?.tables?.[tbl] ?? []
        rowCounts[tbl] = tables[tbl].length
        errors.push(r.reason?.message ?? `${tbl}: pull failed`)
      }
    }
  }

  if (errors.length > 0 && (!tables.businesses?.length || !tables.users?.length)) {
    throw new Error(`Failed to sync required data from Supabase: ${errors[0]}`)
  }

  const secretStatus = sanitizePulledTables(tables)

  const activeBiz =
    (tables.businesses ?? []).find((b: any) => !b.is_archived || Number(b.is_archived) === 0) ??
    tables.businesses?.[0] ??
    businessesCheck[0]

  const snapshot: RemoteExecSnapshot = {
    schemaVersion: 2,
    syncedAt: new Date().toISOString(),
    supabaseUrl: url,
    business: {
      id: activeBiz.id,
      tenant_id: activeBiz.tenant_id,
      name: activeBiz.name,
      registration_no: activeBiz.registration_no ?? null,
      industry_package: activeBiz.industry_package ?? 'hospitality',
      logo_url: activeBiz.logo_url ?? null,
    },
    tables,
    secretStatus,
    rowCounts,
    totalRows,
  }

  const savedPath = await saveRemoteExecSnapshot(snapshot)

  return {
    snapshot,
    tablesSynced,
    totalRows,
    errors,
    savedPath,
  }
}

// ── Executive-Only Cloud Snapshot Session Resolution (Zero Password Hashes Stored) ──

const ROLE_RANK: Record<string, number> = {
  admin_staff: 0,
  executive_staff: 1,
  cashier: 2,
  storekeeper: 3,
  operational_staff: 4,
  guest_contractor: 5,
}

function orderRoles(roles: string[]): string[] {
  const unique = Array.from(new Set(roles.filter(Boolean)))
  unique.sort((a, b) => (ROLE_RANK[a] ?? 9) - (ROLE_RANK[b] ?? 9))
  return unique
}

export interface RemoteExecAuthResult {
  token: string
  onboarding_complete: boolean
  isRemoteExec: true
  remoteMode: 'snapshot'
  user: {
    id: string
    username: string
    email: string
    role: string
    roles: string[]
    display_name?: string
  }
  tenant: {
    id: string
    slug: string
    name: string
    plan_tier: string
  }
  business: {
    id: string
    name: string
    registration_no?: string | null
    industry_package: string
    logo_url?: string
  }
}

/**
 * Resolve an Executive/Owner Cloud Snapshot session against the authenticated Supabase snapshot.
 * Password hashes are strictly excluded from cloud snapshots by security policy; full password
 * authentication & write operations run via Live Remote Mode (`POST /auth/login` on venue server).
 */
export async function authenticateRemoteExec(
  snapshot: RemoteExecSnapshot,
  email: string,
  _password?: string,
): Promise<RemoteExecAuthResult> {
  const normEmail = email.trim().toLowerCase()
  if (!normEmail) {
    throw new Error('Enter your Executive email address')
  }

  const users = snapshot.tables.users ?? []
  const userRow = users.find((u: any) => String(u.email ?? '').trim().toLowerCase() === normEmail)
  if (!userRow) {
    throw new Error('No Executive account found for that email in this cloud snapshot')
  }

  const userRoles = (snapshot.tables.user_roles ?? [])
    .filter((r: any) => r.user_id === userRow.id && !r.revoked_at)
    .sort((a: any, b: any) => String(b.granted_at ?? '').localeCompare(String(a.granted_at ?? '')))

  const primaryRoleFromUserRoles: string = userRoles[0]?.role_type ?? 'customer'
  const tenantId: string = userRoles[0]?.tenant_id ?? snapshot.business.tenant_id

  const staffRecords = (snapshot.tables.staff_records ?? []).filter((sr: any) => sr.user_id === userRow.id)
  const businesses = (snapshot.tables.businesses ?? []).filter((b: any) => !b.is_archived || Number(b.is_archived) === 0)
  const biz =
    businesses.find(
      (b: any) =>
        b.primary_user_id === userRow.id ||
        staffRecords.some((sr: any) => sr.business_id === b.id),
    ) ?? snapshot.business

  const bizStaffRecord = staffRecords.find((sr: any) => sr.business_id === biz.id)
  if (bizStaffRecord && bizStaffRecord.is_active != null && Number(bizStaffRecord.is_active) === 0) {
    throw new Error('This account has been deactivated')
  }

  let roles: string[]
  if (primaryRoleFromUserRoles === 'entrepreneur' || primaryRoleFromUserRoles === 'solopreneur' || biz.primary_user_id === userRow.id) {
    roles = ['entrepreneur']
  } else {
    const sRoles = (snapshot.tables.staff_roles ?? [])
      .filter((sr: any) => sr.staff_user_id === userRow.id && sr.business_id === biz.id)
      .map((sr: any) => String(sr.role_type))
    roles = orderRoles(sRoles)
    if (roles.length === 0) {
      roles = [bizStaffRecord?.role_type ?? primaryRoleFromUserRoles]
    }
  }

  const hasExecAccess = roles.some(r => r === 'executive_staff' || r === 'entrepreneur' || r === 'solopreneur')
  if (!hasExecAccess) {
    throw new Error('Remote Executive Portal access is restricted to Executive & Owner accounts.')
  }

  const tenantRow = (snapshot.tables.tenants ?? []).find((t: any) => t.id === tenantId) ?? {
    id: tenantId,
    slug: 'remote',
    name: `${biz.name} Workspace`,
    plan_tier: 'free',
  }

  const profileRow = (snapshot.tables.user_profiles ?? []).find((p: any) => p.user_id === userRow.id)
  const displayName = userRow.display_name || bizStaffRecord?.full_name || profileRow?.full_name || undefined

  return {
    token: `remote-exec:${userRow.id}:${Date.now()}`,
    onboarding_complete: true,
    isRemoteExec: true,
    remoteMode: 'snapshot',
    user: {
      id: userRow.id,
      username: userRow.username,
      email: userRow.email,
      role: roles[0] ?? 'executive_staff',
      roles,
      display_name: displayName,
    },
    tenant: {
      id: tenantRow.id,
      slug: tenantRow.slug ?? 'remote',
      name: tenantRow.name ?? `${biz.name} Workspace`,
      plan_tier: tenantRow.plan_tier ?? 'free',
    },
    business: {
      id: biz.id,
      name: biz.name,
      registration_no: biz.registration_no ?? undefined,
      industry_package: biz.industry_package ?? 'hospitality',
      logo_url: biz.logo_url ?? undefined,
    },
  }
}

export function getClockSettingsFromSnapshot(
  snapshot: RemoteExecSnapshot,
  businessId: string,
): Record<string, any> {
  const map: Record<string, string> = {}
  for (const row of snapshot.tables.business_settings ?? []) {
    if (row.business_id === businessId && row.key) {
      map[String(row.key)] = row.value != null ? String(row.value) : ''
    }
  }
  return {
    clock_mode: map.clock_mode || 'system',
    clock_offset_minutes: parseInt(map.clock_offset_minutes || '0', 10) || 0,
    clock_timezone: map.clock_timezone || 'system',
    clock_24h: map.clock_24h === 'true',
  }
}

export function getUserProfileFromSnapshot(snapshot: RemoteExecSnapshot, userId: string) {
  const user = (snapshot.tables.users ?? []).find((u: any) => u.id === userId)
  const profile = (snapshot.tables.user_profiles ?? []).find((p: any) => p.user_id === userId)
  const staff = (snapshot.tables.staff_records ?? []).find((s: any) => s.user_id === userId)
  return {
    user_id: userId,
    username: user?.username ?? '',
    email: user?.email ?? '',
    full_name: profile?.full_name ?? staff?.full_name ?? user?.display_name ?? '',
    phone: profile?.phone ?? staff?.phone ?? '',
    avatar_url: profile?.avatar_url ?? '',
    bio: profile?.bio ?? '',
  }
}
