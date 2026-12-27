/**
 * Supabase Realtime Sync Wakeup Listener (v4.2.0)
 *
 * Runs ONLY on `HOST_SERVER` and `STANDALONE_MOBILE` (strictly disabled on `LAN_CLIENT` and Demo Mode).
 * Listens for `postgres_changes` across the mirrored `sync_*` tables and debounces calls to
 * `POST /sync/pull-now` so multi-tablet changes appear near-instantly without duplicating
 * WebSocket code in Rust.
 */

import type { RealtimeChannel } from '@supabase/supabase-js'
import { getSupabaseClient } from './tableServiceRealtime'
import { getRuntimeMode } from './runtimeMode'
import { syncApi } from './api'

const SYNC_REALTIME_TABLES = [
  'sync_orders',
  'sync_order_items',
  'sync_products',
  'sync_areas_tables',
  'sync_inventory_ledger',
  'sync_payment_ledger',
  'sync_rooms',
] as const

let activeChannel: RealtimeChannel | null = null
let pullTimer: ReturnType<typeof setTimeout> | null = null

function schedulePull() {
  if (pullTimer) clearTimeout(pullTimer)
  pullTimer = setTimeout(() => {
    pullTimer = null
    syncApi.pullNow().catch(() => {
      /* background wakeup is best-effort */
    })
  }, 1200)
}

export function startSyncRealtimeWakeup(companyId?: string): void {
  if (import.meta.env.VITE_DEMO_MODE === 'true') return
  if (getRuntimeMode() === 'LAN_CLIENT') return
  if (activeChannel) return

  const supabase = getSupabaseClient()
  if (!supabase) return

  let channel = supabase.channel(`smeazy-sync-wakeup-${Date.now()}`)
  for (const table of SYNC_REALTIME_TABLES) {
    channel = channel.on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table,
        ...(companyId ? { filter: `company_id=eq.${companyId}` } : {}),
      },
      () => {
        schedulePull()
      },
    )
  }

  activeChannel = channel.subscribe()
}

export async function stopSyncRealtimeWakeup(): Promise<void> {
  if (pullTimer) {
    clearTimeout(pullTimer)
    pullTimer = null
  }
  const supabase = getSupabaseClient()
  if (supabase && activeChannel) {
    try {
      await supabase.removeChannel(activeChannel)
    } catch {
      /* ignore teardown errors */
    }
  }
  activeChannel = null
}
