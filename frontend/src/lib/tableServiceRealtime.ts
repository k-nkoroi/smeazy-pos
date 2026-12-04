import { createClient, RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';

export type TableRequestType = 'CALL_WAITER' | 'REQUEST_BILL';
export type BillPaymentMethod = 'MPESA' | 'CASH_CARD' | null;
export type TableRequestStatus = 'PENDING' | 'ACKNOWLEDGED' | 'COMPLETED' | 'CANCELLED';

export interface TableServiceAlert {
  id: string;
  table_number: number;
  request_type: TableRequestType;
  payment_method: BillPaymentMethod;
  customer_note?: string | null;
  status: TableRequestStatus;
  created_at: string;
  acknowledged_at?: string | null;
  completed_at?: string | null;
}

export interface PublicMenuItemPayload {
  pos_item_id: string;
  name: string;
  category: string;
  description?: string | null;
  price_kes: number;
  is_available: boolean;
  image_url?: string | null;
  updated_at?: string;
}

const ENV_SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || '';
const ENV_SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || '';
const RUNTIME_SUPA_KEY = 'smeazy-supabase-cloud';

function readRuntimeSupabase(): { url: string; key: string } {
  try {
    const raw = localStorage.getItem(RUNTIME_SUPA_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.url && parsed?.key) {
        return { url: String(parsed.url).trim().replace(/\/+$/, ''), key: String(parsed.key).trim() };
      }
    }
  } catch { /* ignore storage errors */ }
  return { url: ENV_SUPABASE_URL, key: ENV_SUPABASE_ANON_KEY };
}

let sharedSupabaseClient: SupabaseClient | null = null;
let sharedSupabaseSig = '';
export function getSupabaseClient(): SupabaseClient | null {
  const { url, key } = readRuntimeSupabase();
  if (!url || !key) return null;
  const sig = `${url}|${key}`;
  if (!sharedSupabaseClient || sharedSupabaseSig !== sig) {
    sharedSupabaseClient = createClient(url, key);
    sharedSupabaseSig = sig;
  }
  return sharedSupabaseClient;
}

export function isSupabaseConfigured(): boolean {
  const { url, key } = readRuntimeSupabase();
  return Boolean(url && key);
}

/**
 * Matches a numeric QR `table_number` (e.g. 4) to a floor table record
 * (`T4`, `Table 4`, `4`, `P4`, etc.).
 */
export function matchesTableNumber(tableName: string | undefined | null, tableNumber: number): boolean {
  if (!tableName) return false;
  const trimmed = tableName.trim().toLowerCase();
  const numStr = String(tableNumber);
  if (
    trimmed === numStr ||
    trimmed === `t${numStr}` ||
    trimmed === `t-${numStr}` ||
    trimmed === `table ${numStr}` ||
    trimmed === `table #${numStr}` ||
    trimmed === `p${numStr}`
  ) {
    return true;
  }
  const digits = trimmed.replace(/\D+/g, '');
  return digits === numStr;
}

/**
 * Pushes active POS menu items from local SQLite (`smeazy-inventory`) to the
 * Supabase `public_menu_items` table so the customer QR PWA "View Menu" modal
 * reflects current POS pricing and stock availability.
 */
export async function syncPublicMenuItemsToSupabase(
  items: PublicMenuItemPayload[]
): Promise<{ synced: number; configured: boolean; error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) {
    return {
      synced: 0,
      configured: false,
      error: 'VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY are not configured in frontend/.env',
    };
  }
  if (items.length === 0) {
    return { synced: 0, configured: true };
  }

  const nowIso = new Date().toISOString();
  const rows = items.map((item) => ({
    pos_item_id: item.pos_item_id,
    name: item.name,
    category: item.category || 'General',
    description: item.description || null,
    price_kes: Number(item.price_kes || 0),
    is_available: Boolean(item.is_available),
    image_url: item.image_url || null,
    updated_at: item.updated_at || nowIso,
  }));

  const { error } = await supabase
    .from('public_menu_items')
    .upsert(rows, { onConflict: 'pos_item_id' });

  if (error) {
    return { synced: 0, configured: true, error: error.message };
  }
  return { synced: rows.length, configured: true };
}

export class TableServiceRealtimeClient {
  private supabase: SupabaseClient | null = null;
  private channel: RealtimeChannel | null = null;
  private retryCount = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private onAlertCallback: (alert: TableServiceAlert) => void;
  private onStatusChangeCallback?: (connected: boolean) => void;

  constructor(
    onAlert: (alert: TableServiceAlert) => void,
    onStatusChange?: (connected: boolean) => void
  ) {
    this.onAlertCallback = onAlert;
    this.onStatusChangeCallback = onStatusChange;

    this.supabase = getSupabaseClient();
    if (!this.supabase) {
      console.warn(
        '[SMEazy TableService] Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY in frontend/.env (running in offline local SQLite mode)'
      );
    }
  }

  public async start(): Promise<void> {
    if (!this.supabase) return;
    await this.cleanup();

    const channelName = `smeazy-pos-alerts-${Date.now()}`;
    this.channel = this.supabase
      .channel(channelName)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'service_requests',
        },
        (payload) => {
          const newAlert = payload.new as TableServiceAlert;
          if (newAlert.status === 'PENDING') {
            this.onAlertCallback(newAlert);
          }
        }
      )
      .subscribe((status, err) => {
        if (status === 'SUBSCRIBED') {
          this.retryCount = 0;
          if (this.retryTimer) clearTimeout(this.retryTimer);
          this.onStatusChangeCallback?.(true);
        } else if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(status)) {
          console.warn(`[SMEazy TableService] Channel ${status}:`, err || '');
          this.onStatusChangeCallback?.(false);
          this.scheduleReconnect();
        }
      });
  }

  public async fetchPendingAlerts(): Promise<TableServiceAlert[]> {
    if (!this.supabase) return [];
    const { data, error } = await this.supabase
      .from('service_requests')
      .select('*')
      .eq('status', 'PENDING')
      .order('created_at', { ascending: true });

    if (error) {
      console.error('[SMEazy TableService] Failed to fetch pending requests:', error.message);
      return [];
    }
    return (data as TableServiceAlert[]) || [];
  }

  public async updateAlertStatus(
    id: string,
    status: 'ACKNOWLEDGED' | 'COMPLETED' | 'CANCELLED'
  ): Promise<boolean> {
    if (!this.supabase) return false;
    const updatePayload: Record<string, unknown> = { status };
    if (status === 'ACKNOWLEDGED') {
      updatePayload.acknowledged_at = new Date().toISOString();
    }

    const { error } = await this.supabase
      .from('service_requests')
      .update(updatePayload)
      .eq('id', id);

    if (error) {
      console.error('[SMEazy TableService] Failed to update status:', error.message);
      return false;
    }
    return true;
  }

  private scheduleReconnect(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const delay = Math.min(1000 * Math.pow(2, this.retryCount), 30000);
    this.retryCount += 1;

    this.retryTimer = setTimeout(async () => {
      await this.start();
      const missed = await this.fetchPendingAlerts();
      missed.forEach((alert) => this.onAlertCallback(alert));
    }, delay);
  }

  public async cleanup(): Promise<void> {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.supabase && this.channel) {
      try {
        await this.supabase.removeChannel(this.channel);
      } catch {
        // Ignore socket teardown errors
      }
      this.channel = null;
    }
  }
}
