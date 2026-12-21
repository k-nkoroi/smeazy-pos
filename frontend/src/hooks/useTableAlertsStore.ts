import { create } from 'zustand';
import toast from 'react-hot-toast';
import {
  TableServiceAlert,
  TableServiceRealtimeClient,
  TableRequestType,
  BillPaymentMethod,
} from '../lib/tableServiceRealtime';
import { tablesApi } from '../lib/api';

interface TableAlertsState {
  alerts: TableServiceAlert[];
  isConnected: boolean;
  soundEnabled: boolean;
  client: TableServiceRealtimeClient | null;
  initListener: () => Promise<void>;
  stopListener: () => Promise<void>;
  acknowledgeAlert: (id: string) => Promise<void>;
  completeAlert: (id: string) => Promise<void>;
  simulateLocalAlert: (
    tableNumber: number,
    requestType: TableRequestType,
    paymentMethod?: BillPaymentMethod,
    customerNote?: string
  ) => Promise<void>;
  toggleSound: () => void;
}

/**
 * Plays a pleasant two-tone reception bell chime using the browser's native Web Audio API.
 * No external MP3 files required!
 */
function playReceptionChime(isBillRequest: boolean) {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const gain = ctx.createGain();

    // Higher pitch for bill request, standard ding-dong for waiter call
    osc1.type = 'sine';
    osc2.type = 'triangle';
    osc1.frequency.setValueAtTime(isBillRequest ? 880 : 659.25, now); // A5 or E5
    osc1.frequency.setValueAtTime(isBillRequest ? 1174.66 : 523.25, now + 0.18); // D6 or C5

    osc2.frequency.setValueAtTime(isBillRequest ? 440 : 329.63, now);

    gain.gain.setValueAtTime(0.35, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.85);

    osc1.connect(gain);
    osc2.connect(gain);
    gain.connect(ctx.destination);

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + 0.85);
    osc2.stop(now + 0.85);
  } catch (e) {
    console.warn('[SMEazy Audio] Could not play chime:', e);
  }
}

async function syncAlertToLocalSqlite(alert: TableServiceAlert) {
  try {
    await tablesApi.logServiceRequest({
      id: alert.id,
      table_number: alert.table_number,
      request_type: alert.request_type,
      payment_method: alert.payment_method ?? null,
      status: alert.status,
      customer_note: alert.customer_note ?? null,
      created_at: alert.created_at,
      acknowledged_at: alert.acknowledged_at ?? null,
      completed_at: alert.completed_at ?? null,
    });
  } catch (e) {
    console.warn('[SMEazy TableService] Could not persist alert to local SQLite:', e);
  }
}

export const useTableAlertsStore = create<TableAlertsState>((set, get) => ({
  alerts: [],
  isConnected: false,
  soundEnabled: true,
  client: null,

  initListener: async () => {
    if (import.meta.env.VITE_DEMO_MODE === 'true') {
      set({ isConnected: true });
      return;
    }
    const existing = get().client;
    if (existing) return;

    const client = new TableServiceRealtimeClient(
      (incomingAlert) => {
        set((state) => {
          const alreadyExists = state.alerts.some((a) => a.id === incomingAlert.id);
          if (alreadyExists) return state;

          if (state.soundEnabled) {
            playReceptionChime(incomingAlert.request_type === 'REQUEST_BILL');
          }

          const label =
            incomingAlert.request_type === 'REQUEST_BILL'
              ? `Table #${incomingAlert.table_number} requested BILL (${incomingAlert.payment_method || 'Any'})`
              : `Table #${incomingAlert.table_number} is calling a waiter!`;

          toast(label, {
            icon: incomingAlert.request_type === 'REQUEST_BILL' ? '🧾' : '🛎️',
            duration: 6000,
          });

          syncAlertToLocalSqlite(incomingAlert);
          return { alerts: [incomingAlert, ...state.alerts] };
        });
      },
      (connected) => set({ isConnected: connected })
    );

    set({ client });
    await client.start();

    // Load active alerts from Supabase if configured, plus any local SQLite PENDING/ACKNOWLEDGED alerts
    const initialPending = await client.fetchPendingAlerts();
    for (const alert of initialPending) {
      syncAlertToLocalSqlite(alert);
    }

    let localActive: TableServiceAlert[] = [];
    try {
      const res = await tablesApi.listServiceRequests({ limit: 50 });
      const rows = (res.data?.data ?? []) as TableServiceAlert[];
      localActive = rows.filter((r) => r.status === 'PENDING' || r.status === 'ACKNOWLEDGED');
    } catch {
      // ignore if unauthenticated or offline
    }

    const mergedMap = new Map<string, TableServiceAlert>();
    for (const a of [...initialPending, ...localActive]) {
      if (!mergedMap.has(a.id)) {
        mergedMap.set(a.id, a);
      }
    }
    set({ alerts: Array.from(mergedMap.values()) });
  },

  stopListener: async () => {
    const { client } = get();
    if (client) {
      await client.cleanup();
      set({ client: null, isConnected: false });
    }
  },

  acknowledgeAlert: async (id: string) => {
    const { client, alerts } = get();
    const ackAt = new Date().toISOString();
    const target = alerts.find((a) => a.id === id);

    // Optimistic UI update
    set({
      alerts: alerts.map((a) =>
        a.id === id ? { ...a, status: 'ACKNOWLEDGED', acknowledged_at: ackAt } : a
      ),
    });

    if (target) {
      await syncAlertToLocalSqlite({
        ...target,
        status: 'ACKNOWLEDGED',
        acknowledged_at: ackAt,
      });
    }
    if (client) {
      await client.updateAlertStatus(id, 'ACKNOWLEDGED');
    }
  },

  completeAlert: async (id: string) => {
    const { client, alerts } = get();
    const nowIso = new Date().toISOString();
    const target = alerts.find((a) => a.id === id);

    set({ alerts: alerts.filter((a) => a.id !== id) });

    if (target) {
      await syncAlertToLocalSqlite({
        ...target,
        status: 'COMPLETED',
        acknowledged_at: target.acknowledged_at || nowIso,
        completed_at: nowIso,
      });
    }
    if (client) {
      await client.updateAlertStatus(id, 'COMPLETED');
    }
  },

  simulateLocalAlert: async (
    tableNumber: number,
    requestType: TableRequestType,
    paymentMethod: BillPaymentMethod = null,
    customerNote?: string
  ) => {
    const newAlert: TableServiceAlert = {
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `local-${Date.now()}`,
      table_number: tableNumber,
      request_type: requestType,
      payment_method: paymentMethod,
      customer_note: customerNote ?? null,
      status: 'PENDING',
      created_at: new Date().toISOString(),
    };

    const state = get();
    if (state.soundEnabled) {
      playReceptionChime(requestType === 'REQUEST_BILL');
    }
    const label =
      requestType === 'REQUEST_BILL'
        ? `Table #${tableNumber} requested BILL (${paymentMethod || 'Any'})`
        : `Table #${tableNumber} is calling a waiter!`;
    toast(label, {
      icon: requestType === 'REQUEST_BILL' ? '🧾' : '🛎️',
      duration: 6000,
    });

    set({ alerts: [newAlert, ...state.alerts] });
    await syncAlertToLocalSqlite(newAlert);
  },

  toggleSound: () => set((state) => ({ soundEnabled: !state.soundEnabled })),
}));
