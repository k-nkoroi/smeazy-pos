import { useEffect, useState } from 'react'
import {
  Search, Users, Wallet, ArrowLeft, CheckCircle, Pencil, Printer, CreditCard, Receipt, CheckSquare, DollarSign,
} from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { Layout } from '../components/shared/Layout'
import { ReceiptModal, type ReceiptModalData } from '../components/shared/ReceiptModal'
import { customersApi, posApi } from '../lib/api'
import { Spinner } from '../components/shared/Spinner'

const METHOD_COLORS: Record<string, string> = {
  cash: 'bg-emerald-600 hover:bg-emerald-700',
  mpesa: 'bg-green-600 hover:bg-green-700',
  card: 'bg-blue-600 hover:bg-blue-700',
}

function makeIdempotencyKey(orderId: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${orderId}-${crypto.randomUUID()}`
  }
  return `${orderId}-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export default function CustomersPage() {
  const [loading, setLoading] = useState(true)
  const [customers, setCustomers] = useState<any[]>([])
  const [search, setSearch] = useState('')
  const [detail, setDetail] = useState<any | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)

  // Edit customer modal state
  const [editingCustomer, setEditingCustomer] = useState(false)
  const [editName, setEditName] = useState('')
  const [editPhone, setEditPhone] = useState('')
  const [editNotes, setEditNotes] = useState('')
  const [savingCustomer, setSavingCustomer] = useState(false)

  // Tab detail & settlement state (Phase 4)
  const [activeTab, setActiveTab] = useState<any | null>(null)
  const [tabLoading, setTabLoading] = useState(false)
  const [settleMode, setSettleMode] = useState<'items' | 'custom'>('items')
  const [selectedItemQtys, setSelectedItemQtys] = useState<Record<string, number>>({})
  const [customAmount, setCustomAmount] = useState('')
  const [cashTendered, setCashTendered] = useState('')
  const [settleMethod, setSettleMethod] = useState<'cash' | 'mpesa' | 'card'>('cash')
  const [settleRef, setSettleRef] = useState('')
  const [idempotencyKey, setIdempotencyKey] = useState('')
  const [settling, setSettling] = useState(false)
  const [lastSettlement, setLastSettlement] = useState<any | null>(null)
  const [receiptData, setReceiptData] = useState<ReceiptModalData | null>(null)

  async function load() {
    setLoading(true)
    const res = await customersApi.list().catch(() => null)
    if (res) setCustomers(res.data.data ?? [])
    setLoading(false)
  }

  useEffect(() => {
    load()
  }, [])

  async function openCustomer(id: string) {
    setDetailLoading(true)
    const res = await customersApi.get(id).catch(() => null)
    if (res) setDetail(res.data.data)
    setDetailLoading(false)
  }

  async function openTabDetail(orderId: string) {
    setTabLoading(true)
    setLastSettlement(null)
    try {
      const res = await posApi.getTabDetail(orderId)
      const tab = res.data.data
      setActiveTab(tab)
      setSettleMode('items')
      setSelectedItemQtys({})
      setCustomAmount(tab.balance_due > 0 ? String(tab.balance_due) : '')
      setCashTendered('')
      setSettleMethod('cash')
      setSettleRef('')
      setIdempotencyKey(makeIdempotencyKey(orderId))
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to load tab details')
    } finally {
      setTabLoading(false)
    }
  }

  function startEditCustomer() {
    if (!detail) return
    setEditName(detail.name ?? '')
    setEditPhone(detail.phone ?? '')
    setEditNotes(detail.notes ?? '')
    setEditingCustomer(true)
  }

  async function saveCustomer() {
    if (!detail) return
    if (!editName.trim()) return toast.error('Customer name is required')
    setSavingCustomer(true)
    try {
      await customersApi.update(detail.id, {
        name: editName.trim(),
        phone: editPhone.trim() || undefined,
        notes: editNotes.trim() || undefined,
      })
      toast.success('Customer updated')
      setEditingCustomer(false)
      await openCustomer(detail.id)
      load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to update customer')
    } finally {
      setSavingCustomer(false)
    }
  }

  function switchSettleMode(mode: 'items' | 'custom') {
    setSettleMode(mode)
    if (mode === 'items') {
      setCustomAmount('')
    } else {
      setSelectedItemQtys({})
      setCashTendered('')
      if (activeTab?.balance_due > 0) {
        setCustomAmount(String(activeTab.balance_due))
      }
    }
    if (activeTab) {
      setIdempotencyKey(makeIdempotencyKey(activeTab.id))
    }
  }

  function toggleItemSelection(item: any) {
    const unpaidQty = Math.max(0, (item.quantity || 0) - (item.paid_quantity || 0))
    if (unpaidQty <= 0) return
    setSelectedItemQtys(prev => {
      const next = { ...prev }
      if (next[item.id]) {
        delete next[item.id]
      } else {
        next[item.id] = unpaidQty
      }
      return next
    })
    if (activeTab) setIdempotencyKey(makeIdempotencyKey(activeTab.id))
  }

  function updateSelectedItemQty(item: any, qty: number) {
    const unpaidQty = Math.max(0, (item.quantity || 0) - (item.paid_quantity || 0))
    const clamped = Math.max(0, Math.min(unpaidQty, Math.floor(qty || 0)))
    setSelectedItemQtys(prev => {
      const next = { ...prev }
      if (clamped <= 0) {
        delete next[item.id]
      } else {
        next[item.id] = clamped
      }
      return next
    })
    if (activeTab) setIdempotencyKey(makeIdempotencyKey(activeTab.id))
  }

  async function submitTabSettlement() {
    if (!activeTab || settling) return

    const payload: any = {
      method: settleMethod,
      reference: settleRef.trim() || undefined,
      idempotency_key: idempotencyKey || makeIdempotencyKey(activeTab.id),
    }

    if (settleMode === 'items') {
      const items = Object.entries(selectedItemQtys)
        .filter(([, q]) => q > 0)
        .map(([item_id, quantity]) => ({ item_id, quantity }))
      if (items.length === 0) {
        return toast.error('Select at least one item (and quantity) to settle')
      }
      payload.items = items
      if (settleMethod === 'cash' && cashTendered.trim() !== '') {
        const t = Number(cashTendered)
        if (!Number.isFinite(t) || t <= 0) {
          return toast.error('Enter a valid positive cash tendered amount')
        }
        payload.tendered_amount = t
      }
    } else {
      const amt = Number(customAmount)
      if (!Number.isFinite(amt) || amt <= 0) {
        return toast.error('Enter a valid positive settlement amount')
      }
      payload.custom_amount = amt
    }

    setSettling(true)
    try {
      const res = await posApi.settleTab(activeTab.id, payload)
      const result = res.data.data
      setActiveTab(result.tab)
      setLastSettlement(result)
      setSelectedItemQtys({})
      setCashTendered('')
      setCustomAmount(result.balance_due > 0 ? String(result.balance_due) : '')
      setSettleRef('')
      setIdempotencyKey(makeIdempotencyKey(activeTab.id))

      if (result.change_due > 0.01) {
        toast.success(`Settled KES ${result.paid_now.toLocaleString()} · Change due: KES ${result.change_due.toFixed(2)}`)
      } else if (result.status === 'paid') {
        toast.success('Tab settled in full!')
      } else {
        toast.success(`Payment of KES ${result.paid_now.toLocaleString()} recorded`)
      }

      if (detail?.id) {
        await openCustomer(detail.id)
      }
      load()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to settle tab')
    } finally {
      setSettling(false)
    }
  }

  function openTabReceipt(tabObj: any, changeDue = 0) {
    if (!tabObj) return
    setReceiptData({
      order_number: tabObj.order_number,
      opened_at: tabObj.opened_at,
      closed_at: tabObj.closed_at,
      table_name: tabObj.table_name,
      waitstaff_name: tabObj.waitstaff_name,
      cashier_name: tabObj.cashier_name,
      customer_name: tabObj.customer?.name ?? tabObj.customer_name,
      customer_phone: tabObj.customer?.phone ?? tabObj.customer_phone,
      status: tabObj.status,
      total_amount: tabObj.total_amount,
      discount: tabObj.discount,
      net_amount: tabObj.net_amount,
      vat_amount: tabObj.vat_amount,
      amount_paid: tabObj.amount_paid,
      effective_balance: tabObj.balance_due,
      change_due: changeDue,
      items: tabObj.items ?? [],
      payments: tabObj.payments ?? [],
      bannerText: 'CUSTOMER TAB STATEMENT',
      showTabBreakdown: true,
    })
  }

  const filtered = customers.filter(
    (c: any) =>
      !search ||
      c.name.toLowerCase().includes(search.toLowerCase()) ||
      c.phone?.toLowerCase().includes(search.toLowerCase())
  )

  const totalOwed = customers.reduce((s, c) => s + (c.balance_due || 0), 0)
  const activeTabOrders = (detail?.orders ?? []).filter((o: any) => o.status === 'tab')
  const pastOrders = (detail?.orders ?? []).filter((o: any) => o.status !== 'tab')

  return (
    <Layout>
      <div className="print:hidden">
        {!detail ? (
          <>
            <div className="mb-6 flex items-center justify-between flex-wrap gap-3">
              <div>
                <h1 className="text-2xl font-bold">Customer Tabs & Directory</h1>
                <p className="text-slate-500 text-sm mt-0.5">
                  {customers.length} customers · KES {totalOwed.toLocaleString()} outstanding on open tabs
                </p>
              </div>
              <div className="relative max-w-xs w-full">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                <input
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  className="input pl-9"
                  placeholder="Search name or phone..."
                />
              </div>
            </div>

            {loading ? (
              <div className="flex justify-center pt-12">
                <Spinner size="lg" />
              </div>
            ) : (
              <div className="card overflow-hidden">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-slate-100 bg-slate-50">
                      {['Customer', 'Phone', 'Open Tabs', 'Balance Due', ''].map(h => (
                        <th key={h} className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-50">
                    {filtered.map((c: any) => (
                      <tr
                        key={c.id}
                        className="hover:bg-slate-50 cursor-pointer"
                        onClick={() => openCustomer(c.id)}
                      >
                        <td className="px-4 py-3 font-medium">{c.name}</td>
                        <td className="px-4 py-3 text-slate-500">{c.phone ?? '—'}</td>
                        <td className="px-4 py-3">
                          {c.open_tabs > 0 ? (
                            <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-700">
                              {c.open_tabs} open
                            </span>
                          ) : (
                            <span className="text-slate-300">—</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {c.balance_due > 0.01 ? (
                            <span className="font-bold text-amber-600">KES {c.balance_due.toLocaleString()}</span>
                          ) : (
                            <span className="text-emerald-600 text-xs">Settled</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-brand-600 text-xs font-medium">View Tabs →</td>
                      </tr>
                    ))}
                    {filtered.length === 0 && (
                      <tr>
                        <td colSpan={5} className="px-4 py-12 text-center text-slate-400">
                          No customers yet — they're created automatically from the POS order screen
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : activeTab ? (
          /* ═══ CLICKABLE TAB DETAIL & SETTLEMENT VIEW (Phase 4) ═══ */
          <div>
            <div className="flex items-center justify-between flex-wrap gap-3 mb-4">
              <button
                onClick={() => {
                  setActiveTab(null)
                  setLastSettlement(null)
                }}
                className="flex items-center gap-1.5 text-brand-600 text-sm hover:underline"
              >
                <ArrowLeft className="w-4 h-4" /> Back to {detail.name}'s tabs
              </button>

              <button
                onClick={() => openTabReceipt(activeTab, lastSettlement?.change_due ?? 0)}
                className="btn-secondary text-xs py-2"
              >
                <Printer className="w-4 h-4" /> Print Receipt
              </button>
            </div>

            {lastSettlement && (
              <div className="mb-6 p-4 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between flex-wrap gap-3">
                <div className="flex items-center gap-3">
                  <CheckCircle className="w-5 h-5 text-emerald-600 shrink-0" />
                  <div className="text-sm">
                    <p className="font-bold text-emerald-900">
                      Settlement Recorded: KES {lastSettlement.paid_now.toLocaleString()} ({lastSettlement.payment?.method?.toUpperCase()})
                    </p>
                    <p className="text-emerald-700 text-xs">
                      {lastSettlement.change_due > 0.01 && `Change due: KES ${lastSettlement.change_due.toFixed(2)} · `}
                      {lastSettlement.status === 'paid'
                        ? 'This tab is now fully settled and marked paid.'
                        : `Remaining tab balance: KES ${lastSettlement.balance_due.toLocaleString()}`}
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => openTabReceipt(activeTab, lastSettlement.change_due)}
                  className="btn-primary text-xs py-2 bg-emerald-600 hover:bg-emerald-700"
                >
                  <Printer className="w-4 h-4" /> Print Settlement Receipt
                </button>
              </div>
            )}

            {/* Tab Header Card */}
            <div className="card p-5 mb-6 flex items-center justify-between flex-wrap gap-4">
              <div>
                <div className="flex items-center gap-2.5">
                  <h1 className="text-xl font-bold text-slate-900 font-mono">
                    Tab {activeTab.order_number}
                  </h1>
                  <span
                    className={clsx(
                      'px-2.5 py-0.5 rounded-full text-xs font-bold uppercase',
                      activeTab.status === 'paid'
                        ? 'bg-emerald-100 text-emerald-700'
                        : 'bg-amber-100 text-amber-800'
                    )}
                  >
                    {activeTab.status}
                  </span>
                </div>
                <p className="text-sm text-slate-600 mt-1">
                  Customer: <strong>{activeTab.customer?.name ?? activeTab.customer_name ?? detail.name}</strong>
                  {(activeTab.customer?.phone ?? activeTab.customer_phone) &&
                    ` (${activeTab.customer?.phone ?? activeTab.customer_phone})`}
                </p>
                <p className="text-xs text-slate-400 mt-0.5">
                  Opened {new Date(activeTab.opened_at).toLocaleString('en-KE')} ·{' '}
                  {activeTab.table_name ?? 'Takeaway'}
                  {activeTab.cashier_name ? ` · Cashier: ${activeTab.cashier_name}` : ''}
                </p>
              </div>

              <div className="flex items-center gap-4">
                <div className="text-right">
                  <p className="text-xs text-slate-400 uppercase">Bill Total</p>
                  <p className="text-base font-bold text-slate-800">
                    KES {activeTab.total_amount.toLocaleString()}
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-xs text-slate-400 uppercase">Paid So Far</p>
                  <p className="text-base font-bold text-emerald-700">
                    KES {activeTab.amount_paid.toLocaleString()}
                  </p>
                </div>
                <div
                  className={clsx(
                    'rounded-xl px-4 py-2.5 border text-right',
                    activeTab.balance_due > 0.01
                      ? 'bg-amber-50 border-amber-200'
                      : 'bg-emerald-50 border-emerald-200'
                  )}
                >
                  <p className="text-xs text-slate-500 uppercase">Remaining Balance</p>
                  <p
                    className={clsx(
                      'text-lg font-black',
                      activeTab.balance_due > 0.01 ? 'text-amber-700' : 'text-emerald-700'
                    )}
                  >
                    KES {activeTab.balance_due.toLocaleString()}
                  </p>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              {/* Left 2 cols: Bill Items & Payment History */}
              <div className="lg:col-span-2 space-y-6">
                <div className="card overflow-hidden">
                  <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-600 flex items-center gap-1.5">
                      <Receipt className="w-4 h-4" /> Items on the Bill ({activeTab.items?.length ?? 0})
                    </h2>
                    {activeTab.unallocated_paid_amount > 0.01 && (
                      <span className="text-xs text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded">
                        Prior custom/upfront payments applied: KES {activeTab.unallocated_paid_amount.toLocaleString()}
                      </span>
                    )}
                  </div>
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50 border-b border-slate-100 text-xs uppercase text-slate-500">
                      <tr>
                        {activeTab.status === 'tab' && settleMode === 'items' && (
                          <th className="px-4 py-2.5 text-left w-28">Settle Qty</th>
                        )}
                        <th className="px-4 py-2.5 text-left">Item</th>
                        <th className="px-4 py-2.5 text-right">Ordered</th>
                        <th className="px-4 py-2.5 text-right">Paid Status</th>
                        <th className="px-4 py-2.5 text-right">Unit Price</th>
                        <th className="px-4 py-2.5 text-right">Line Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(activeTab.items ?? []).map((it: any) => {
                        const paidQty = it.paid_quantity || 0
                        const unpaidQty = Math.max(0, it.quantity - paidQty)
                        const isFullyPaid = unpaidQty === 0
                        const selectedQty = selectedItemQtys[it.id] || 0
                        const lineNet = it.quantity * it.unit_price - (it.discount || 0)

                        return (
                          <tr
                            key={it.id}
                            className={clsx(
                              isFullyPaid ? 'bg-emerald-50/40 text-slate-400' : 'hover:bg-slate-50'
                            )}
                          >
                            {activeTab.status === 'tab' && settleMode === 'items' && (
                              <td className="px-4 py-3">
                                {isFullyPaid ? (
                                  <span className="text-xs text-emerald-600 font-semibold">Paid</span>
                                ) : (
                                  <div className="flex items-center gap-1.5">
                                    <input
                                      type="checkbox"
                                      checked={selectedQty > 0}
                                      onChange={() => toggleItemSelection(it)}
                                      className="rounded border-slate-300 text-brand-600 focus:ring-brand-500"
                                    />
                                    {selectedQty > 0 && unpaidQty > 1 && (
                                      <input
                                        type="number"
                                        min={1}
                                        max={unpaidQty}
                                        value={selectedQty}
                                        onChange={e => updateSelectedItemQty(it, parseInt(e.target.value, 10))}
                                        className="w-14 px-1.5 py-1 text-xs border border-slate-300 rounded text-center"
                                        title={`Max unpaid quantity: ${unpaidQty}`}
                                      />
                                    )}
                                  </div>
                                )}
                              </td>
                            )}
                            <td className="px-4 py-3 font-medium text-slate-900">
                              {it.name}
                              {it.discount > 0 && (
                                <span className="block text-xs text-amber-600">
                                  Discount: -KES {it.discount.toLocaleString()}
                                </span>
                              )}
                            </td>
                            <td className="px-4 py-3 text-right">{it.quantity}</td>
                            <td className="px-4 py-3 text-right">
                              {isFullyPaid ? (
                                <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-700">
                                  Paid ({it.quantity}/{it.quantity})
                                </span>
                              ) : paidQty > 0 ? (
                                <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">
                                  {paidQty}/{it.quantity} paid · {unpaidQty} owing
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-600">
                                  Unpaid ({unpaidQty} owing)
                                </span>
                              )}
                            </td>
                            <td className="px-4 py-3 text-right">KES {it.unit_price.toLocaleString()}</td>
                            <td className="px-4 py-3 text-right font-semibold">
                              KES {lineNet.toLocaleString()}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Payments History */}
                <div className="card overflow-hidden">
                  <div className="px-4 py-3 bg-slate-50 border-b border-slate-200">
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-600 flex items-center gap-1.5">
                      <CreditCard className="w-4 h-4" /> Payments Made ({activeTab.payments?.length ?? 0})
                    </h2>
                  </div>
                  {(activeTab.payments ?? []).length === 0 ? (
                    <div className="p-6 text-center text-sm text-slate-400">
                      No payments recorded yet on this tab.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-100">
                      {(activeTab.payments ?? []).map((p: any) => (
                        <div key={p.id} className="px-4 py-3 flex items-center justify-between text-sm">
                          <div>
                            <span className="font-bold uppercase text-slate-800">{p.method}</span>
                            {p.reference && (
                              <span className="ml-2 text-xs font-mono text-slate-500">Ref: {p.reference}</span>
                            )}
                            <p className="text-xs text-slate-400">
                              {new Date(p.confirmed_at).toLocaleString('en-KE')}
                              {p.confirmed_by_name ? ` · Recorded by ${p.confirmed_by_name}` : ''}
                            </p>
                          </div>
                          <span className="font-bold text-emerald-700">
                            KES {p.amount.toLocaleString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Right col: Settlement Controls */}
              <div>
                {activeTab.status === 'tab' && activeTab.balance_due > 0.01 ? (
                  <div className="card p-5 space-y-4">
                    <h2 className="font-bold text-base text-slate-900">Settle Tab</h2>
                    <p className="text-xs text-slate-500">
                      Choose one settlement mode below. The backend computes and validates the exact amount applied.
                    </p>

                    {/* Mode switcher (mutually exclusive) */}
                    <div className="grid grid-cols-2 gap-2 p-1 bg-slate-100 rounded-xl">
                      <button
                        type="button"
                        onClick={() => switchSettleMode('items')}
                        className={clsx(
                          'py-2 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors',
                          settleMode === 'items'
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        )}
                      >
                        <CheckSquare className="w-3.5 h-3.5" /> Select Items
                      </button>
                      <button
                        type="button"
                        onClick={() => switchSettleMode('custom')}
                        className={clsx(
                          'py-2 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors',
                          settleMode === 'custom'
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        )}
                      >
                        <DollarSign className="w-3.5 h-3.5" /> Custom Amount
                      </button>
                    </div>

                    {settleMode === 'items' ? (
                      <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-2">
                        <p className="text-slate-600">
                          Tick items (and adjust quantities if partial) in the bill table on the left.
                        </p>
                        <p className="font-semibold text-slate-800">
                          Selected lines: {Object.keys(selectedItemQtys).length}
                        </p>
                        {settleMethod === 'cash' && (
                          <div className="pt-1">
                            <label className="label text-xs">Cash Tendered (optional, for change calculation)</label>
                            <input
                              type="number"
                              min="0"
                              step="any"
                              value={cashTendered}
                              onChange={e => setCashTendered(e.target.value)}
                              placeholder="Leave blank if exact cash"
                              className="input"
                            />
                          </div>
                        )}
                      </div>
                    ) : (
                      <div>
                        <label className="label">Amount to Settle / Tendered (KES) *</label>
                        <input
                          type="number"
                          min="0.01"
                          step="any"
                          value={customAmount}
                          onChange={e => {
                            setCustomAmount(e.target.value)
                            setIdempotencyKey(makeIdempotencyKey(activeTab.id))
                          }}
                          className="input"
                          placeholder={`Up to KES ${activeTab.balance_due}`}
                        />
                        {settleMethod === 'cash' && (
                          <p className="text-[11px] text-slate-400 mt-1">
                            For cash, tendering above the remaining balance automatically returns change.
                          </p>
                        )}
                      </div>
                    )}

                    <div>
                      <label className="label">Payment Method</label>
                      <select
                        className="input"
                        value={settleMethod}
                        onChange={e => setSettleMethod(e.target.value as 'cash' | 'mpesa' | 'card')}
                      >
                        <option value="cash">💵 Cash</option>
                        <option value="mpesa">📱 M-Pesa</option>
                        <option value="card">💳 Card</option>
                      </select>
                    </div>

                    {settleMethod !== 'cash' && (
                      <div>
                        <label className="label">Reference</label>
                        <input
                          className="input"
                          value={settleRef}
                          onChange={e => setSettleRef(e.target.value)}
                          placeholder={
                            settleMethod === 'mpesa' ? 'M-Pesa confirmation code' : 'Card slip reference'
                          }
                        />
                      </div>
                    )}

                    <button
                      onClick={submitTabSettlement}
                      disabled={settling}
                      className={clsx(
                        'w-full flex items-center justify-center gap-2 text-white py-3 rounded-xl font-semibold transition-colors disabled:opacity-50',
                        METHOD_COLORS[settleMethod] ?? 'bg-brand-600 hover:bg-brand-700'
                      )}
                    >
                      {settling ? <Spinner size="sm" /> : 'Confirm Settlement'}
                    </button>
                  </div>
                ) : (
                  <div className="card p-6 text-center space-y-3 bg-emerald-50/50 border-emerald-200">
                    <CheckCircle className="w-8 h-8 text-emerald-600 mx-auto" />
                    <h3 className="font-bold text-slate-900">Tab Settled in Full</h3>
                    <p className="text-xs text-slate-600">
                      This order has zero remaining balance and has been marked as paid.
                    </p>
                    <button
                      onClick={() => openTabReceipt(activeTab, lastSettlement?.change_due ?? 0)}
                      className="btn-primary w-full text-xs"
                    >
                      <Printer className="w-4 h-4" /> Print Final Receipt
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          /* ═══ CUSTOMER DETAIL VIEW (WITH CLICKABLE TABS) ═══ */
          <>
            <button
              onClick={() => setDetail(null)}
              className="flex items-center gap-1.5 text-brand-600 text-sm hover:underline mb-4"
            >
              <ArrowLeft className="w-4 h-4" /> All customers
            </button>
            {detailLoading || tabLoading ? (
              <div className="flex justify-center pt-12">
                <Spinner size="lg" />
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between flex-wrap gap-3 mb-6">
                  <div className="flex items-center gap-4">
                    <div className="w-14 h-14 rounded-2xl bg-brand-100 flex items-center justify-center">
                      <Users className="w-6 h-6 text-brand-600" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h1 className="text-2xl font-bold">{detail.name}</h1>
                        <button
                          onClick={startEditCustomer}
                          className="text-xs text-slate-500 hover:text-brand-600 flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-slate-100"
                          title="Edit customer details"
                        >
                          <Pencil className="w-3.5 h-3.5" /> Edit
                        </button>
                      </div>
                      <p className="text-slate-500 text-sm">
                        {detail.phone ?? 'no phone on file'}
                        {detail.email ? ` · ${detail.email}` : ''}
                      </p>
                      {detail.notes && <p className="text-slate-400 text-xs mt-0.5">{detail.notes}</p>}
                    </div>
                  </div>
                  <div
                    className={clsx(
                      'rounded-xl px-5 py-3 flex items-center gap-3',
                      detail.balance_due > 0.01
                        ? 'bg-amber-50 border border-amber-200'
                        : 'bg-emerald-50 border border-emerald-200'
                    )}
                  >
                    <Wallet
                      className={clsx(
                        'w-5 h-5',
                        detail.balance_due > 0.01 ? 'text-amber-600' : 'text-emerald-600'
                      )}
                    />
                    <div>
                      <p className="text-xs text-slate-500">Outstanding balance</p>
                      <p
                        className={clsx(
                          'font-bold text-lg',
                          detail.balance_due > 0.01 ? 'text-amber-700' : 'text-emerald-700'
                        )}
                      >
                        KES {detail.balance_due.toLocaleString()}
                      </p>
                    </div>
                  </div>
                </div>

                {/* Active Open Tabs section */}
                <h2 className="font-semibold mb-2 text-slate-900">
                  Open Customer Tabs ({activeTabOrders.length})
                </h2>
                <div className="card overflow-hidden mb-6">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-slate-100 bg-slate-50">
                        {['Order #', 'Opened', 'Table', 'Total', 'Remaining Balance', 'Status', ''].map(h => (
                          <th key={h} className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase">
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-50">
                      {activeTabOrders.map((o: any) => (
                        <tr
                          key={o.id}
                          onClick={() => openTabDetail(o.id)}
                          className="hover:bg-amber-50/40 cursor-pointer transition-colors"
                        >
                          <td className="px-4 py-3 font-mono font-bold text-slate-900">
                            #{o.id.slice(-6).toUpperCase()}
                          </td>
                          <td className="px-4 py-3 text-slate-500">
                            {new Date(o.opened_at).toLocaleString('en-KE')}
                          </td>
                          <td className="px-4 py-3">{o.table_name ?? 'Takeaway'}</td>
                          <td className="px-4 py-3 font-semibold">KES {o.total_amount.toLocaleString()}</td>
                          <td className="px-4 py-3">
                            <span className="font-bold text-amber-600">
                              KES {o.balance_due.toLocaleString()}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-700">
                              {o.status}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right">
                            <span className="inline-flex items-center gap-1.5 bg-brand-600 hover:bg-brand-700 text-white text-xs font-semibold px-3 py-1.5 rounded-lg">
                              <CheckCircle className="w-3.5 h-3.5" /> View & Settle →
                            </span>
                          </td>
                        </tr>
                      ))}
                      {activeTabOrders.length === 0 && (
                        <tr>
                          <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                            No open tabs for this customer.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Settled / Past Orders */}
                <h2 className="font-semibold mb-2 text-slate-700">Past / Settled Orders ({pastOrders.length})</h2>
                <div className="card overflow-hidden">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-slate-100 bg-slate-50">
                        {['Order #', 'Opened', 'Table', 'Total', 'Status', ''].map(h => (
                          <th key={h} className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase">
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-50">
                      {pastOrders.map((o: any) => (
                        <tr
                          key={o.id}
                          onClick={() => openTabDetail(o.id)}
                          className="hover:bg-slate-50 cursor-pointer"
                        >
                          <td className="px-4 py-3 font-mono font-semibold text-slate-700">
                            #{o.id.slice(-6).toUpperCase()}
                          </td>
                          <td className="px-4 py-3 text-slate-500">
                            {new Date(o.opened_at).toLocaleString('en-KE')}
                          </td>
                          <td className="px-4 py-3">{o.table_name ?? 'Takeaway'}</td>
                          <td className="px-4 py-3 font-semibold">KES {o.total_amount.toLocaleString()}</td>
                          <td className="px-4 py-3">
                            <span
                              className={clsx(
                                'px-2 py-0.5 rounded-full text-xs font-medium',
                                o.status === 'paid'
                                  ? 'bg-emerald-100 text-emerald-700'
                                  : o.status === 'voided'
                                  ? 'bg-red-100 text-red-700'
                                  : 'bg-slate-100 text-slate-600'
                              )}
                            >
                              {o.status}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right text-brand-600 text-xs font-medium">
                            View Receipt →
                          </td>
                        </tr>
                      ))}
                      {pastOrders.length === 0 && (
                        <tr>
                          <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                            No settled orders yet.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </>
        )}

        {editingCustomer && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
            <div className="bg-white rounded-2xl p-6 w-96">
              <h2 className="font-bold text-xl mb-3">Edit Customer</h2>
              <div className="mb-3">
                <label className="label">Name *</label>
                <input
                  className="input"
                  value={editName}
                  onChange={e => setEditName(e.target.value)}
                  autoFocus
                />
              </div>
              <div className="mb-3">
                <label className="label">Phone</label>
                <input
                  className="input"
                  value={editPhone}
                  onChange={e => setEditPhone(e.target.value)}
                  placeholder="e.g. 0712345678"
                />
              </div>
              <div className="mb-4">
                <label className="label">Notes</label>
                <textarea
                  className="input"
                  rows={2}
                  value={editNotes}
                  onChange={e => setEditNotes(e.target.value)}
                  placeholder="Optional notes..."
                />
              </div>
              <div className="flex gap-3">
                <button onClick={saveCustomer} disabled={savingCustomer} className="btn-primary flex-1">
                  {savingCustomer ? <Spinner size="sm" /> : 'Save'}
                </button>
                <button className="btn-secondary" onClick={() => setEditingCustomer(false)}>
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Printable Tab Statement / Receipt Modal */}
      {receiptData && (
        <ReceiptModal data={receiptData} onClose={() => setReceiptData(null)} />
      )}
    </Layout>
  )
}
