/**
 * Isolated Per-Visitor In-Browser JSON Store for SMEazy POS Live Demo (`VITE_DEMO_MODE=true`).
 *
 * Loads `./seed-data.json` once per visitor into browser `localStorage` (falling back
 * cleanly to `sessionStorage` and in-memory storage if private browsing / quota blocks writes).
 * Concurrent visitors on `https://smeazy.structellect.co.ke/smeazy-pos/demo/` NEVER collide.
 */

const STORAGE_KEY = 'smeazy_live_demo_state_v4_3'

export interface DemoState {
  schema_version: string
  demo_label: string
  generated_at: string
  business: any
  tenant: any
  staff: any[]
  registers: any[]
  categories: any[]
  products: any[]
  ingredients: any[]
  recipes: Record<string, any[]>
  batches: any[]
  suppliers: any[]
  requisitions: any[]
  stockTakes: any[]
  rooms: any[]
  venues: any[]
  bookings: any[]
  customers: any[]
  tables: any[]
  orders: any[]
  kitchenOrders: any[]
  refundRequests: any[]
  membersProgram: {
    config: any
    members: any[]
  }
  receiptTemplates: any[]
  auditLogs: any[]
  settings: Record<string, string>
  license: any
  serviceRequests: any[]
  staffRfidTags?: any[]
  staffShifts?: any[]
}

let memoryState: DemoState | null = null
let seedTemplateCache: DemoState | null = null
let activeStaffId = 'usr_owner'

function readFromStorage(): DemoState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && parsed.schema_version === '4.3.0' && parsed.business) return parsed
    }
  } catch { /* ignore */ }
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && parsed.schema_version === '4.3.0' && parsed.business) return parsed
    }
  } catch { /* ignore */ }
  return null
}

function writeToStorage(state: DemoState) {
  memoryState = state
  const raw = JSON.stringify(state)
  try {
    localStorage.setItem(STORAGE_KEY, raw)
    return
  } catch { /* quota / private mode */ }
  try {
    sessionStorage.setItem(STORAGE_KEY, raw)
  } catch { /* stay in memory */ }
}

export function clearDemoStorage() {
  memoryState = null
  try { localStorage.removeItem(STORAGE_KEY) } catch { /* ignore */ }
  try { sessionStorage.removeItem(STORAGE_KEY) } catch { /* ignore */ }
}

async function fetchSeedJson(): Promise<DemoState> {
  if (seedTemplateCache) {
    return JSON.parse(JSON.stringify(seedTemplateCache))
  }
  const res = await fetch('./seed-data.json', { cache: 'no-store' })
  if (!res.ok) {
    throw new Error(`Failed to load ./seed-data.json (HTTP ${res.status})`)
  }
  const parsed = (await res.json()) as DemoState
  seedTemplateCache = parsed
  return JSON.parse(JSON.stringify(parsed))
}

export async function ensureDemoState(): Promise<DemoState> {
  if (memoryState) return memoryState
  const stored = readFromStorage()
  if (stored) {
    memoryState = stored
    return memoryState
  }
  const fresh = await fetchSeedJson()
  writeToStorage(fresh)
  return fresh
}

export function getDemoStateSync(): DemoState {
  if (!memoryState) {
    const stored = readFromStorage()
    if (stored) memoryState = stored
  }
  if (!memoryState) {
    throw new Error('Demo state not initialized yet')
  }
  return memoryState
}

export function saveDemoState(next: DemoState) {
  writeToStorage(next)
  window.dispatchEvent(new CustomEvent('smeazy:demo-state-updated'))
}

export async function resetDemoState(): Promise<DemoState> {
  clearDemoStorage()
  const fresh = await fetchSeedJson()
  writeToStorage(fresh)
  window.dispatchEvent(new CustomEvent('smeazy:demo-state-updated'))
  return fresh
}

export function setActiveDemoStaffId(id: string) {
  activeStaffId = id
}

export function getActiveDemoStaff(): any {
  const s = getDemoStateSync()
  return s.staff.find((u) => u.id === activeStaffId) ?? s.staff[0]
}

export function demoId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

export function nowSql(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19)
}

export function appendDemoAudit(
  state: DemoState,
  action: string,
  entityType: string,
  entityId: string,
  details: string,
) {
  const actor = state.staff.find((u) => u.id === activeStaffId) ?? state.staff[0]
  state.auditLogs.unshift({
    id: demoId('aud'),
    action,
    entity_type: entityType,
    entity_id: entityId,
    actor_name: actor?.display_name ?? actor?.username ?? 'Demo User',
    details,
    created_at: nowSql(),
  })
  if (state.auditLogs.length > 200) {
    state.auditLogs.length = 200
  }
}
