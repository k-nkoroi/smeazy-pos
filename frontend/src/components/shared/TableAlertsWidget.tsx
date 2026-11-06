import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Bell,
  Receipt,
  Volume2,
  VolumeX,
  CheckCircle2,
  Wifi,
  WifiOff,
  ExternalLink,
  Printer,
  Smartphone,
  Plus,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { useTableAlertsStore } from '../../hooks/useTableAlertsStore';
import {
  TableServiceAlert,
  matchesTableNumber,
  isSupabaseConfigured,
} from '../../lib/tableServiceRealtime';
import { tablesApi, posApi } from '../../lib/api';

interface TableAlertsWidgetProps {
  /**
   * Optional callback to jump straight to the Table Order / M-Pesa STK Push modal in SMEazy POS
   */
  onOpenTableOrder?: (tableNumber: number, alert: TableServiceAlert) => void;
}

export const TableAlertsWidget: React.FC<TableAlertsWidgetProps> = ({ onOpenTableOrder }) => {
  const {
    alerts,
    isConnected,
    soundEnabled,
    initListener,
    acknowledgeAlert,
    completeAlert,
    simulateLocalAlert,
    toggleSound,
  } = useTableAlertsStore();

  const navigate = useNavigate();
  const [isOpen, setIsOpen] = useState(false);
  const [stkModalAlert, setStkModalAlert] = useState<TableServiceAlert | null>(null);
  const [stkPhone, setStkPhone] = useState('');
  const [stkSending, setStkSending] = useState(false);
  const [showSimulate, setShowSimulate] = useState(false);
  const [simTable, setSimTable] = useState('1');
  const [simType, setSimType] = useState<'CALL_WAITER' | 'REQUEST_BILL'>('REQUEST_BILL');
  const [simMethod, setSimMethod] = useState<'MPESA' | 'CASH_CARD'>('MPESA');

  useEffect(() => {
    initListener();
  }, [initListener]);

  const pendingCount = alerts.filter((a) => a.status === 'PENDING').length;

  async function resolveTableAndOpen(
    tableNumber: number,
    alert: TableServiceAlert,
    intent?: 'open' | 'print_bill' | 'mpesa_stk'
  ) {
    if (alert.status === 'PENDING') {
      acknowledgeAlert(alert.id);
    }

    if (onOpenTableOrder && (!intent || intent === 'open')) {
      setIsOpen(false);
      onOpenTableOrder(tableNumber, alert);
      return;
    }

    try {
      const res = await tablesApi.list();
      const tables: any[] = res.data?.data ?? [];
      const matched = tables.find((t) => matchesTableNumber(t.table_name, tableNumber));

      if (matched && matched.order_id) {
        setIsOpen(false);
        const params = new URLSearchParams();
        if (intent === 'print_bill') {
          params.set('action', 'print_bill');
        } else if (intent === 'mpesa_stk' || (alert.request_type === 'REQUEST_BILL' && alert.payment_method === 'MPESA')) {
          params.set('action', 'checkout_mpesa');
        } else if (alert.request_type === 'REQUEST_BILL') {
          params.set('action', 'checkout');
        }
        params.set('alert_id', alert.id);
        const qs = params.toString();
        navigate(`/pos/${matched.order_id}${qs ? `?${qs}` : ''}`);
      } else if (matched) {
        setIsOpen(false);
        navigate(`/floor?table=${encodeURIComponent(matched.table_name)}&tableNumber=${tableNumber}`);
        toast(`Table ${matched.table_name} has no active order yet — click it on Floor Plan to open one.`, {
          icon: '🪑',
        });
      } else {
        setIsOpen(false);
        navigate(`/floor?tableNumber=${tableNumber}`);
        toast(`Navigated to Floor Plan for Table #${tableNumber}`, { icon: '🪑' });
      }
    } catch {
      toast.error(`Could not look up Table #${tableNumber}`);
    }
  }

  async function handleOneClickStkPush(e: React.FormEvent) {
    e.preventDefault();
    if (!stkModalAlert) return;
    if (!stkPhone.trim()) {
      toast.error('Enter the customer Safaricom phone number');
      return;
    }

    setStkSending(true);
    try {
      const res = await tablesApi.list();
      const tables: any[] = res.data?.data ?? [];
      const matched = tables.find((t) => matchesTableNumber(t.table_name, stkModalAlert.table_number));
      if (!matched || !matched.order_id) {
        toast.error(`Table #${stkModalAlert.table_number} does not have an open order in POS`);
        setStkSending(false);
        return;
      }

      const stkRes = await posApi.initiateMpesaStk(matched.order_id, {
        phone: stkPhone.trim(),
        account_reference: `TABLE-${stkModalAlert.table_number}`,
      });
      const data = stkRes.data?.data;
      toast.success(data?.message || `STK Push sent to ${stkPhone.trim()}`);
      if (stkModalAlert.status === 'PENDING') {
        await acknowledgeAlert(stkModalAlert.id);
      }
      setStkModalAlert(null);
      setIsOpen(false);
      navigate(`/pos/${matched.order_id}?action=checkout_mpesa&stk_ref=${encodeURIComponent(data?.checkout_request_id || '')}`);
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message || 'Failed to initiate M-Pesa STK Push');
    } finally {
      setStkSending(false);
    }
  }

  return (
    <div className="relative inline-block text-left print:hidden">
      {/* Top Navbar Trigger Button */}
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className={`relative inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-sm font-semibold transition-all border ${
          pendingCount > 0
            ? 'bg-amber-500/20 text-amber-300 border-amber-500/50 animate-pulse'
            : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
        }`}
      >
        <Bell className="w-4 h-4" />
        <span>Table Calls</span>
        {alerts.length > 0 && (
          <span
            className={`px-2 py-0.5 text-xs font-bold rounded-full ${
              pendingCount > 0 ? 'bg-amber-500 text-slate-950' : 'bg-slate-600 text-white'
            }`}
          >
            {alerts.length}
          </span>
        )}
      </button>

      {/* Dropdown / Popover Panel */}
      {isOpen && (
        <div className="absolute right-0 mt-2 w-[26rem] bg-slate-900 border border-slate-700 rounded-xl shadow-2xl z-50 overflow-hidden">
          {/* Header */}
          <div className="flex items-center justify-between px-4 py-3 bg-slate-800/80 border-b border-slate-700">
            <div className="flex items-center gap-2">
              <span className="font-bold text-slate-100 text-sm">Live Table Requests</span>
              {isConnected ? (
                <span className="inline-flex items-center gap-1 text-xs text-emerald-400">
                  <Wifi className="w-3.5 h-3.5" /> Live
                </span>
              ) : (
                <span
                  className="inline-flex items-center gap-1 text-xs text-amber-400"
                  title={
                    isSupabaseConfigured()
                      ? 'Reconnecting to Supabase Realtime...'
                      : 'Running in Local Offline Mode (set VITE_SUPABASE_URL & VITE_SUPABASE_ANON_KEY for cloud QR sync)'
                  }
                >
                  <WifiOff className="w-3.5 h-3.5" /> {isSupabaseConfigured() ? 'Offline' : 'Local Mode'}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setShowSimulate(!showSimulate)}
                title="Simulate a QR Table Call (Offline / Demo Test)"
                className="px-2 py-1 rounded-lg text-xs font-medium text-slate-300 hover:text-white hover:bg-slate-700 inline-flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> Test Call
              </button>
              <button
                type="button"
                onClick={toggleSound}
                title={soundEnabled ? 'Mute Bell' : 'Unmute Bell'}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700"
              >
                {soundEnabled ? (
                  <Volume2 className="w-4 h-4 text-emerald-400" />
                ) : (
                  <VolumeX className="w-4 h-4 text-rose-400" />
                )}
              </button>
            </div>
          </div>

          {/* Quick Local Test / Simulator Bar */}
          {showSimulate && (
            <div className="p-3 bg-slate-800/90 border-b border-slate-700 space-y-2 text-xs">
              <div className="flex items-center gap-2">
                <label className="text-slate-400">Table #</label>
                <input
                  type="number"
                  min={1}
                  value={simTable}
                  onChange={(e) => setSimTable(e.target.value)}
                  className="w-16 bg-slate-900 border border-slate-600 rounded px-2 py-1 text-white"
                />
                <select
                  value={simType}
                  onChange={(e) => setSimType(e.target.value as 'CALL_WAITER' | 'REQUEST_BILL')}
                  className="bg-slate-900 border border-slate-600 rounded px-2 py-1 text-white flex-1"
                >
                  <option value="REQUEST_BILL">🧾 Request Bill</option>
                  <option value="CALL_WAITER">🛎️ Call Waiter</option>
                </select>
                {simType === 'REQUEST_BILL' && (
                  <select
                    value={simMethod}
                    onChange={(e) => setSimMethod(e.target.value as 'MPESA' | 'CASH_CARD')}
                    className="bg-slate-900 border border-slate-600 rounded px-2 py-1 text-white"
                  >
                    <option value="MPESA">M-Pesa</option>
                    <option value="CASH_CARD">Cash/Card</option>
                  </select>
                )}
              </div>
              <button
                type="button"
                onClick={async () => {
                  const n = parseInt(simTable, 10) || 1;
                  await simulateLocalAlert(
                    n,
                    simType,
                    simType === 'REQUEST_BILL' ? simMethod : null
                  );
                  setShowSimulate(false);
                }}
                className="w-full py-1.5 bg-brand-600 hover:bg-brand-500 text-white font-semibold rounded-lg"
              >
                Trigger Alert for Table #{simTable || 1}
              </button>
            </div>
          )}

          {/* Alert List */}
          <div className="max-h-96 overflow-y-auto divide-y divide-slate-800">
            {alerts.length === 0 ? (
              <div className="py-10 text-center text-slate-400 text-sm">
                No active table requests right now.
              </div>
            ) : (
              alerts.map((alert) => {
                const isBill = alert.request_type === 'REQUEST_BILL';
                const isMpesa = alert.payment_method === 'MPESA';
                const isPending = alert.status === 'PENDING';

                return (
                  <div
                    key={alert.id}
                    className={`p-3.5 transition-colors ${
                      isPending ? 'bg-slate-800/50' : 'bg-slate-900 opacity-80'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <div
                          className={`p-2 rounded-lg ${
                            isBill
                              ? 'bg-amber-500/20 text-amber-400'
                              : 'bg-emerald-500/20 text-emerald-400'
                          }`}
                        >
                          {isBill ? <Receipt className="w-5 h-5" /> : <Bell className="w-5 h-5" />}
                        </div>
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-white text-base">
                              Table #{alert.table_number}
                            </span>
                            {alert.payment_method && (
                              <span className="text-xs font-semibold px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                                {alert.payment_method}
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-slate-300 mt-0.5">
                            {isBill ? 'Requested Bill / Lipa' : 'Calling Waiter to Table'}
                          </p>
                          {alert.customer_note && (
                            <p className="text-xs text-amber-300 mt-0.5 font-mono">
                              Note: {alert.customer_note}
                            </p>
                          )}
                          <span className="text-[11px] text-slate-500">
                            {new Date(alert.created_at).toLocaleTimeString()}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => resolveTableAndOpen(alert.table_number, alert, 'open')}
                          className="px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white inline-flex items-center gap-1"
                          title="Open Table Order in POS"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          Open
                        </button>

                        {isPending ? (
                          <button
                            type="button"
                            onClick={() => acknowledgeAlert(alert.id)}
                            className="px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950"
                          >
                            Ack
                          </button>
                        ) : null}

                        <button
                          type="button"
                          onClick={() => completeAlert(alert.id)}
                          className="p-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/40 text-emerald-300"
                          title="Mark Resolved"
                        >
                          <CheckCircle2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>

                    {/* 1-Click Bill Actions for REQUEST_BILL */}
                    {isBill && (
                      <div className="mt-2.5 pt-2 border-t border-slate-800 flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => resolveTableAndOpen(alert.table_number, alert, 'print_bill')}
                          className="flex-1 py-1.5 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-200 text-xs font-semibold inline-flex items-center justify-center gap-1.5"
                        >
                          <Printer className="w-3.5 h-3.5 text-amber-400" />
                          Print Bill
                        </button>
                        {isMpesa && (
                          <button
                            type="button"
                            onClick={() => {
                              const noteDigits = (alert.customer_note || '').replace(/\D+/g, '');
                              setStkPhone(noteDigits.length >= 9 ? noteDigits : '');
                              setStkModalAlert(alert);
                            }}
                            className="flex-1 py-1.5 px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5"
                          >
                            <Smartphone className="w-3.5 h-3.5" />
                            1-Click M-Pesa STK
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* 1-Click M-Pesa STK Push Modal */}
      {stkModalAlert && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
          <form
            onSubmit={handleOneClickStkPush}
            className="bg-slate-900 border border-slate-700 rounded-2xl p-5 w-full max-w-sm shadow-2xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-white font-bold text-base flex items-center gap-2">
                <Smartphone className="w-5 h-5 text-emerald-400" />
                M-Pesa STK Push · Table #{stkModalAlert.table_number}
              </h3>
              <button
                type="button"
                onClick={() => setStkModalAlert(null)}
                className="text-slate-400 hover:text-white text-sm"
              >
                ✕
              </button>
            </div>
            <p className="text-xs text-slate-400">
              Send an instant Lipa na M-Pesa STK prompt for the open balance on Table #
              {stkModalAlert.table_number}.
            </p>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">
                Customer Safaricom Number
              </label>
              <input
                type="tel"
                autoFocus
                required
                placeholder="e.g. 0712345678 or 254712345678"
                value={stkPhone}
                onChange={(e) => setStkPhone(e.target.value)}
                className="w-full bg-slate-800 border border-slate-600 rounded-lg px-3 py-2 text-white text-sm focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={stkSending}
                className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold text-xs"
              >
                {stkSending ? 'Sending STK Push...' : '📲 Send STK Prompt'}
              </button>
              <button
                type="button"
                onClick={() => setStkModalAlert(null)}
                className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold"
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
