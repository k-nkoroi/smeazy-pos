import { useEffect, useState } from 'react'
import {
  RotateCcw, CheckCircle2, XCircle, Clock, Plus, RefreshCw, ShieldAlert, PackageCheck, X, Search,
} from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { Layout } from '../components/shared/Layout'
import { Spinner } from '../components/shared/Spinner'
import { refundsApi, ordersApi } from '../lib/api'
import { useAuthStore } from '../hooks/useAuth'
import { can } from '../lib/permissions'
import { formatPosDateTime } from '../lib/clock'

interface RefundRequestItem {
  id: string
  order_id: string
  order_number: string
  table_name?: string | null
  customer_name?: string | null
  order_total: number
  order_status: string
  order_refunded_amount: number
  request_type: string
  amount: number
  refund_method: string
  reason: string
  restock_items: number
  status: 'pending' | 'approved' | 'rejected'
  requested_by: string
  requested_by_name?: string | null
  requested_at: string
  reviewed_by?: string | null
  reviewed_by_name?: string | null
  reviewed_at?: string | null
  review_notes?: string | null
}

const TYPE_LABELS: Record<string, string> = {
  refund: 'Full Refund',
  partial_refund: 'Partial Refund',
  reversal: 'Transaction Reversal',
  void_paid: 'Void Paid Order',
  adjustment: 'Payment Adjustment',
}

const STATUS_BADGE: Record<string, string> = {
  pending: 'bg-amber-100 text-amber-800 border-amber-200',
  approved: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  rejected: 'bg-red-100 text-red-700 border-red-200',
}

export default function RefundsPage() {
  const roles = useAuthStore(s => s.user?.roles)
  const canRequest = can(roles, 'refund_request')
  const canApprove = can(roles, 'refund_approve')

  const [items, setItems] = useState<RefundRequestItem[]>([])
  const [pendingCount, setPendingCount] = useState(0)
  const [approvedTotal, setApprovedTotal] = useState(0)
  const [statusTab, setStatusTab] = useState<'pending' | 'approved' | 'rejected' | 'all'>('pending')
  const [loading, setLoading] = useState(true)

  // Review modal (Admin / Owner)
  const [reviewTarget, setReviewTarget] = useState<{ item: RefundRequestItem; action: 'approve' | 'reject' } | null>(null)
  const [reviewNotes, setReviewNotes] = useState('')
  const [submittingReview, setSubmittingReview] = useState(false)

  // New request modal
  const [showNewModal, setShowNewModal] = useState(false)
  const [orderSearch, setOrderSearch] = useState('')
  const [orderOptions, setOrderOptions] = useState<any[]>([])
  const [selectedOrder, setSelectedOrder] = useState<any | null>(null)
  const [reqType, setReqType] = useState<'refund' | 'partial_refund' | 'reversal' | 'void_paid' | 'adjustment'>('refund')
  const [reqAmount, setReqAmount] = useState('')
  const [reqMethod, setReqMethod] = useState<'cash' | 'mpesa' | 'card' | 'tab_credit'>('cash')
  const [reqReason, setReqReason] = useState('')
  const [reqRestock, setReqRestock] = useState(false)
  const [submittingNew, setSubmittingNew] = useState(false)

  async function load() {
    setLoading(true)
    try {
      const res = await refundsApi.list({ status: statusTab })
      const d = res.data.data
      setItems(d?.items ?? [])
      setPendingCount(d?.pending_count ?? 0)
      setApprovedTotal(d?.approved_total ?? 0)
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to load refund requests')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [statusTab])

  useEffect(() => {
    if (!showNewModal) return
    const t = setTimeout(() => {
      ordersApi.list({ limit: 15, search: orderSearch.trim() || undefined })
        .then(r => {
          const eligible = (r.data.data?.items ?? []).filter((o: any) => !['open', 'voided', 'cancelled'].includes(o.status))
          setOrderOptions(eligible)
        })
        .catch(() => {})
    }, 200)
    return () => clearTimeout(t)
  }, [showNewModal, orderSearch])

  function pickOrder(o: any) {
    setSelectedOrder(o)
    setReqAmount(String(o.amount_paid > 0 ? o.amount_paid : o.total_amount))
  }

  async function submitNewRequest(e: React.FormEvent) {
    e.preventDefault()
    if (!selectedOrder) return toast.error('Select an order first')
    const amt = parseFloat(reqAmount)
    if (!Number.isFinite(amt) || amt <= 0) return toast.error('Enter a valid amount')
    if (reqReason.trim().length < 3) return toast.error('Provide a reason for this request')
    setSubmittingNew(true)
    try {
      await refundsApi.create({
        order_id: selectedOrder.id,
        request_type: reqType,
        amount: amt,
        refund_method: reqMethod,
        reason: reqReason.trim(),
        restock_items: reqRestock,
      })
      toast.success('Refund / reversal request submitted for Admin authorization')
      setShowNewModal(false)
      setSelectedOrder(null); setReqAmount(''); setReqReason(''); setReqRestock(false)
      setStatusTab('pending')
      load()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Failed to submit request')
    } finally {
      setSubmittingNew(false)
    }
  }

  async function confirmReview() {
    if (!reviewTarget) return
    setSubmittingReview(true)
    try {
      if (reviewTarget.action === 'approve') {
        await refundsApi.approve(reviewTarget.item.id, reviewNotes.trim() || undefined)
        toast.success(`Authorized ${TYPE_LABELS[reviewTarget.item.request_type] ?? 'request'} of KES ${reviewTarget.item.amount.toLocaleString()}`)
      } else {
        await refundsApi.reject(reviewTarget.item.id, reviewNotes.trim() || undefined)
        toast.success('Request rejected and logged')
      }
      setReviewTarget(null)
      setReviewNotes('')
      load()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? 'Action failed')
    } finally {
      setSubmittingReview(false)
    }
  }

  return (
    <Layout>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900 flex items-center gap-2">
            <RotateCcw className="w-6 h-6 text-rose-600 shrink-0" />
            Refunds &amp; Transaction Reversals
          </h1>
          <p className="text-slate-500 text-xs sm:text-sm mt-0.5">
            {canApprove
              ? 'Review and authorize staff refund, reversal, and adjustment requests. All approvals update payments, revenue, and audit logs.'
              : 'Submit refund or transaction reversal requests for Admin authorization.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canRequest && (
            <button onClick={() => setShowNewModal(true)} className="btn-primary text-xs sm:text-sm">
              <Plus className="w-4 h-4" /> New Request
            </button>
          )}
          <button onClick={load} className="btn-secondary p-2.5" title="Refresh">
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Summary KPI strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-5">
        <div className="card p-4 flex items-center justify-between">
          <div>
            <p className="text-xs uppercase font-semibold text-slate-400">Pending Authorization</p>
            <p className="text-2xl font-bold text-amber-600 mt-0.5">{pendingCount}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-600 flex items-center justify-center">
            <Clock className="w-5 h-5" />
          </div>
        </div>
        <div className="card p-4 flex items-center justify-between">
          <div>
            <p className="text-xs uppercase font-semibold text-slate-400">Total Approved Refunds</p>
            <p className="text-2xl font-bold text-rose-600 mt-0.5">KES {approvedTotal.toLocaleString()}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-rose-100 text-rose-600 flex items-center justify-center">
            <RotateCcw className="w-5 h-5" />
          </div>
        </div>
        <div className="card p-4 flex items-center justify-between">
          <div>
            <p className="text-xs uppercase font-semibold text-slate-400">Your Authority</p>
            <p className="text-sm font-bold text-slate-800 mt-1">
              {canApprove ? 'Can Request & Authorize' : 'Can Submit Requests Only'}
            </p>
          </div>
          <div className={clsx('w-10 h-10 rounded-xl flex items-center justify-center', canApprove ? 'bg-emerald-100 text-emerald-600' : 'bg-blue-100 text-blue-600')}>
            <ShieldAlert className="w-5 h-5" />
          </div>
        </div>
      </div>

      {/* Status filter tabs */}
      <div className="flex flex-wrap gap-1.5 mb-4">
        {(['pending', 'approved', 'rejected', 'all'] as const).map(st => (
          <button
            key={st}
            onClick={() => setStatusTab(st)}
            className={clsx(
              'px-3.5 py-2 rounded-lg text-xs font-semibold capitalize transition-colors flex items-center gap-1.5',
              statusTab === st ? 'bg-brand-600 text-white' : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
            )}
          >
            {st}
            {st === 'pending' && pendingCount > 0 && (
              <span className={clsx('px-1.5 py-0.5 rounded-full text-[10px] font-bold', statusTab === st ? 'bg-white/20 text-white' : 'bg-amber-100 text-amber-800')}>
                {pendingCount}
              </span>
            )}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="flex justify-center py-16"><Spinner size="lg" /></div>
      ) : items.length === 0 ? (
        <div className="card p-12 text-center text-slate-400">
          <RotateCcw className="w-10 h-10 mx-auto mb-2 opacity-30" />
          <p className="font-medium">No {statusTab === 'all' ? '' : statusTab} refund or reversal requests.</p>
          <p className="text-xs mt-1">You can submit a request here or directly from any order in the Orders page.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map(item => (
            <div key={item.id} className="card p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="space-y-1.5 min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-bold text-slate-900">Order {item.order_number}</span>
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-700">
                    {TYPE_LABELS[item.request_type] ?? item.request_type}
                  </span>
                  <span className={clsx('px-2 py-0.5 rounded-full text-[11px] font-semibold border uppercase', STATUS_BADGE[item.status])}>
                    {item.status}
                  </span>
                  {item.restock_items === 1 && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-violet-100 text-violet-700">
                      <PackageCheck className="w-3 h-3" /> Restock items
                    </span>
                  )}
                </div>

                <p className="text-sm text-slate-700 font-medium">{item.reason}</p>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
                  <span>Amount: <strong className="text-rose-600">KES {item.amount.toLocaleString()}</strong> (Order total: KES {item.order_total.toLocaleString()})</span>
                  <span>Method: <strong className="uppercase">{item.refund_method.replace('_', ' ')}</strong></span>
                  {item.customer_name && <span>Customer: <strong>{item.customer_name}</strong></span>}
                  {item.table_name && <span>Table: {item.table_name}</span>}
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
                  <span>Requested by <strong className="text-slate-600">{item.requested_by_name ?? 'Staff'}</strong> · {formatPosDateTime(item.requested_at)}</span>
                  {item.reviewed_at && (
                    <span>
                      {item.status === 'approved' ? 'Authorized' : 'Rejected'} by <strong className="text-slate-600">{item.reviewed_by_name ?? 'Admin'}</strong> · {formatPosDateTime(item.reviewed_at)}
                    </span>
                  )}
                </div>
                {item.review_notes && (
                  <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5 mt-1">
                    Admin note: {item.review_notes}
                  </p>
                )}
              </div>

              {item.status === 'pending' && canApprove && (
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    onClick={() => { setReviewTarget({ item, action: 'approve' }); setReviewNotes('') }}
                    className="btn-primary bg-emerald-600 hover:bg-emerald-700 text-xs py-2 px-3.5"
                  >
                    <CheckCircle2 className="w-4 h-4" /> Authorize &amp; Apply
                  </button>
                  <button
                    onClick={() => { setReviewTarget({ item, action: 'reject' }); setReviewNotes('') }}
                    className="btn-danger text-xs py-2 px-3.5"
                  >
                    <XCircle className="w-4 h-4" /> Reject
                  </button>
                </div>
              )}
              {item.status === 'pending' && !canApprove && (
                <span className="text-xs text-amber-700 bg-amber-50 border border-amber-200 px-3 py-1.5 rounded-lg shrink-0 self-start lg:self-center">
                  Awaiting Admin Authorization
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Admin Approve / Reject Confirmation Modal */}
      {reviewTarget && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md overflow-hidden shadow-2xl">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <h2 className="font-bold text-lg text-slate-900">
                {reviewTarget.action === 'approve' ? 'Authorize Refund / Reversal' : 'Reject Request'}
              </h2>
              <button onClick={() => setReviewTarget(null)} className="p-1 rounded-lg hover:bg-slate-100"><X className="w-5 h-5" /></button>
            </div>
            <div className="p-5 space-y-4">
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-sm space-y-1">
                <p className="font-bold text-slate-900">
                  Order {reviewTarget.item.order_number} · {TYPE_LABELS[reviewTarget.item.request_type] ?? reviewTarget.item.request_type}
                </p>
                <p className="text-rose-600 font-bold text-base">KES {reviewTarget.item.amount.toLocaleString()} ({reviewTarget.item.refund_method.toUpperCase()})</p>
                <p className="text-xs text-slate-600">Reason: {reviewTarget.item.reason}</p>
                {reviewTarget.item.restock_items === 1 && reviewTarget.action === 'approve' && (
                  <p className="text-xs text-violet-700 font-medium">Inventory items from this order will also be restocked.</p>
                )}
              </div>
              {reviewTarget.action === 'approve' && (
                <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-3">
                  Approving this request will immediately record a negative payment adjustment, update order status/revenue totals, and log your authorization in the audit trail.
                </p>
              )}
              <div>
                <label className="label">Admin Notes {reviewTarget.action === 'reject' ? '(recommended)' : '(optional)'}</label>
                <textarea
                  className="input min-h-[72px] resize-none"
                  value={reviewNotes}
                  onChange={e => setReviewNotes(e.target.value)}
                  placeholder={reviewTarget.action === 'approve' ? 'e.g. Verified receipt & M-Pesa reversal code...' : 'e.g. Reason for declining...'}
                />
              </div>
            </div>
            <div className="px-5 py-4 border-t border-slate-100 flex gap-2">
              <button
                onClick={confirmReview}
                disabled={submittingReview}
                className={clsx('flex-1', reviewTarget.action === 'approve' ? 'btn-primary bg-emerald-600 hover:bg-emerald-700' : 'btn-danger')}
              >
                {submittingReview ? <Spinner size="sm" /> : reviewTarget.action === 'approve' ? 'Confirm Authorization' : 'Confirm Rejection'}
              </button>
              <button onClick={() => setReviewTarget(null)} className="btn-secondary">Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* New Refund / Reversal Request Modal */}
      {showNewModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-lg max-h-[92vh] overflow-y-auto shadow-2xl">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between sticky top-0 bg-white">
              <h2 className="font-bold text-lg">Request Refund / Reversal</h2>
              <button onClick={() => setShowNewModal(false)} className="p-1 rounded-lg hover:bg-slate-100"><X className="w-5 h-5" /></button>
            </div>
            <form onSubmit={submitNewRequest} className="p-5 space-y-4">
              <div>
                <label className="label">1. Select Order *</label>
                {selectedOrder ? (
                  <div className="flex items-center justify-between p-3 rounded-xl bg-brand-50 border border-brand-200">
                    <div>
                      <p className="font-mono font-bold text-sm text-brand-900">
                        Order {selectedOrder.order_number} · KES {selectedOrder.total_amount.toLocaleString()}
                      </p>
                      <p className="text-xs text-slate-600">
                        Paid: KES {selectedOrder.amount_paid.toLocaleString()} · {selectedOrder.customer_name || selectedOrder.table_name || 'Takeaway'}
                      </p>
                    </div>
                    <button type="button" onClick={() => setSelectedOrder(null)} className="text-xs text-brand-700 hover:underline font-medium">Change</button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="relative">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        className="input pl-9 py-2"
                        value={orderSearch}
                        onChange={e => setOrderSearch(e.target.value)}
                        placeholder="Search paid/tab order #, customer, or table..."
                        autoFocus
                      />
                    </div>
                    <div className="border border-slate-200 rounded-xl max-h-44 overflow-y-auto divide-y divide-slate-100">
                      {orderOptions.map(o => (
                        <button
                          key={o.id}
                          type="button"
                          onClick={() => pickOrder(o)}
                          className="w-full text-left px-3 py-2 hover:bg-slate-50 flex items-center justify-between text-xs"
                        >
                          <div>
                            <span className="font-mono font-bold text-slate-900">{o.order_number}</span>
                            <span className="ml-2 text-slate-500">{o.customer_name || o.table_name || 'Takeaway'}</span>
                          </div>
                          <span className="font-semibold text-emerald-700">Paid KES {o.amount_paid.toLocaleString()}</span>
                        </button>
                      ))}
                      {orderOptions.length === 0 && <p className="p-4 text-center text-xs text-slate-400">No eligible paid/tab orders found</p>}
                    </div>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="label">2. Request Type *</label>
                  <select className="input" value={reqType} onChange={e => setReqType(e.target.value as any)}>
                    <option value="refund">Full Refund</option>
                    <option value="partial_refund">Partial Refund</option>
                    <option value="reversal">Transaction Reversal</option>
                    <option value="void_paid">Void Paid Order</option>
                    <option value="adjustment">Payment Adjustment</option>
                  </select>
                </div>
                <div>
                  <label className="label">3. Refund Method *</label>
                  <select className="input" value={reqMethod} onChange={e => setReqMethod(e.target.value as any)}>
                    <option value="cash">Cash</option>
                    <option value="mpesa">M-Pesa</option>
                    <option value="card">Card</option>
                    <option value="tab_credit">Customer Tab Credit</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="label">4. Refund / Adjustment Amount (KES) *</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  className="input"
                  value={reqAmount}
                  onChange={e => setReqAmount(e.target.value)}
                  placeholder="e.g. 1500"
                />
              </div>

              <div>
                <label className="label">5. Reason *</label>
                <textarea
                  className="input min-h-[76px] resize-none"
                  value={reqReason}
                  onChange={e => setReqReason(e.target.value)}
                  placeholder="Explain why this refund or reversal is needed (e.g. duplicate M-Pesa charge, wrong item billed, returned bottle)..."
                />
              </div>

              <label className="flex items-center gap-2 cursor-pointer text-sm text-slate-700">
                <input type="checkbox" checked={reqRestock} onChange={e => setReqRestock(e.target.checked)} className="w-4 h-4" />
                Return items from this order back into inventory upon approval
              </label>

              <div className="flex gap-2 pt-2">
                <button type="submit" disabled={submittingNew} className="btn-primary flex-1">
                  {submittingNew ? <Spinner size="sm" /> : 'Submit for Admin Approval'}
                </button>
                <button type="button" onClick={() => setShowNewModal(false)} className="btn-secondary">Cancel</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Layout>
  )
}
