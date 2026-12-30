import { useEffect, useState } from 'react'
import { Printer } from 'lucide-react'
import { fiscalApi, receiptTemplatesApi } from '../../lib/api'
import { QrCodeSvg } from '../../lib/qrSvg'
import { useDeviceStore } from '../../hooks/useAuth'
import { formatPosDateTime, getPosNow } from '../../lib/clock'
import clsx from 'clsx'

export interface ReceiptItemRow {
  id: string
  name: string
  quantity: number
  paid_quantity?: number
  unit_price: number
  discount?: number
}

export interface ReceiptPaymentRow {
  id: string
  method: string
  amount: number
  reference?: string | null
  confirmed_at?: string
  confirmed_by_name?: string | null
}

export interface ReceiptModalData {
  order_id?: string
  order_number?: string
  opened_at?: string
  closed_at?: string | null
  table_name?: string | null
  waitstaff_name?: string | null
  cashier_name?: string | null
  customer_name?: string | null
  customer_phone?: string | null
  status: string
  total_amount: number
  discount?: number
  discount_type?: string | null
  net_amount: number
  vat_amount: number
  amount_paid: number
  effective_balance: number
  change_due?: number
  items: ReceiptItemRow[]
  payments: ReceiptPaymentRow[]
  /** When true, marks the receipt clearly as COPY / DUPLICATE */
  isCopy?: boolean
  /** Optional custom banner text (e.g. "COPY / DUPLICATE RECEIPT" or "CUSTOMER TAB RECEIPT") */
  bannerText?: string
  /** When true (for Customer Tabs), separates paid items and outstanding items on the receipt */
  showTabBreakdown?: boolean
}

function templateClasses(tpl: any): string {
  const font = tpl?.font_family === 'sans' ? 'font-sans' : tpl?.font_family === 'serif' ? 'font-serif' : 'font-mono'
  const size = tpl?.font_size === 'sm' ? 'text-xs' : tpl?.font_size === 'lg' ? 'text-base' : 'text-sm'
  return `${font} ${size}`
}

export function ReceiptModal({
  data,
  onClose,
}: {
  data: ReceiptModalData
  onClose: () => void
}) {
  const business = useDeviceStore(s => s.business)
  const [receiptTemplate, setReceiptTemplate] = useState<any>(null)
  const [fiscalInfo, setFiscalInfo] = useState<any>(null)

  useEffect(() => {
    receiptTemplatesApi.list('receipt').then(r => {
      const list = r.data.data ?? []
      setReceiptTemplate(list.find((t: any) => t.is_default) ?? list[0] ?? null)
    }).catch(() => {})
  }, [])

  useEffect(() => {
    if (!data.order_id) { setFiscalInfo(null); return }
    let active = true
    fiscalApi.getOrderFiscal(data.order_id)
      .then(r => { if (active) setFiscalInfo(r.data?.data ?? null) })
      .catch(() => { if (active) setFiscalInfo(null) })
    return () => { active = false }
  }, [data.order_id])

  // Ghost-discount fix: sum ONLY explicit item discounts + explicit order discount.
  // Only compute grossList - total_amount when a Director's Rate override is explicitly active.
  const grossList = data.items.reduce((s, it) => s + it.unit_price * it.quantity, 0)
  const explicitItemDiscounts = data.items.reduce((s, it) => s + Math.max(0, it.discount || 0), 0)
  const explicitOrderDiscount = Math.max(0, data.discount || 0)
  const isDirectorRate = data.discount_type === 'directors_promo' || data.discount_type === 'directors_discount'
  const totalDiscount = isDirectorRate
    ? Math.max(0, grossList - data.total_amount)
    : Math.round((explicitItemDiscounts + explicitOrderDiscount) * 100) / 100
  const logoWidthPx = Math.min(240, Math.max(24, Number(receiptTemplate?.logo_width_px) || 64))

  const banner = data.bannerText ?? (data.isCopy ? 'COPY / DUPLICATE RECEIPT' : null)

  // Compute paid vs outstanding items when showTabBreakdown is active
  const paidLines: { key: string; name: string; qty: number; lineTotal: number }[] = []
  const outstandingLines: { key: string; name: string; qty: number; lineTotal: number }[] = []

  if (data.showTabBreakdown) {
    for (const it of data.items) {
      const paidQty = Math.min(it.quantity, Math.max(0, it.paid_quantity ?? (data.effective_balance <= 0.01 ? it.quantity : 0)))
      const unpaidQty = Math.max(0, it.quantity - paidQty)
      const effectiveUnit = it.quantity > 0 ? (it.unit_price * it.quantity - (it.discount || 0)) / it.quantity : it.unit_price
      if (paidQty > 0) {
        paidLines.push({
          key: `${it.id}-paid`,
          name: it.name,
          qty: paidQty,
          lineTotal: Math.round(effectiveUnit * paidQty * 100) / 100,
        })
      }
      if (unpaidQty > 0) {
        outstandingLines.push({
          key: `${it.id}-unpaid`,
          name: it.name,
          qty: unpaidQty,
          lineTotal: Math.round(effectiveUnit * unpaidQty * 100) / 100,
        })
      }
    }
  }

  return (
    <div className="fixed inset-0 bg-black bg-opacity-80 flex items-center justify-center z-50 print:bg-white print:relative print:inset-auto">
      <div
        className="bg-white rounded-2xl w-80 max-h-[92vh] overflow-y-auto print:rounded-none print:w-full print:max-h-none print:shadow-none border border-slate-300 print:border-none"
        id="receipt"
      >
        {banner && (
          <div className="border-b-2 border-black text-black text-center text-xs font-black py-1.5 tracking-widest uppercase">
            *** {banner} ***
          </div>
        )}

        <div className="p-6 text-center border-b border-dashed border-slate-300">
          {(receiptTemplate?.show_logo ?? true) && business?.logo_url && (
            <img
              src={business.logo_url}
              alt=""
              className="object-contain mx-auto mb-2"
              style={{ width: `${logoWidthPx}px`, maxWidth: '100%', height: 'auto' }}
            />
          )}
          <h2 className="font-black text-lg">{business?.name ?? 'SMEazy POS'}</h2>
          {receiptTemplate?.header_text && (
            <p className="receipt-sub mt-1 whitespace-pre-wrap">{receiptTemplate.header_text}</p>
          )}
          {data.order_number && (
            <p className="font-bold text-xs mt-1">Order {data.order_number} · {data.status.toUpperCase()}</p>
          )}
          <p className="receipt-sub mt-0.5">
            {formatPosDateTime(data.opened_at ?? getPosNow())}
          </p>
          <p className="receipt-sub">
            {data.table_name ?? 'Takeaway'}
            {data.waitstaff_name ? ` · Served by ${data.waitstaff_name}` : ''}
          </p>
          {data.cashier_name && (
            <p className="receipt-sub">Cashier: {data.cashier_name}</p>
          )}
          {data.customer_name && (
            <p className="receipt-sub font-semibold">
              Customer: {data.customer_name}{data.customer_phone ? ` (${data.customer_phone})` : ''}
            </p>
          )}
        </div>

        {!data.showTabBreakdown ? (
          <div className={clsx('p-6 space-y-1.5 border-b border-dashed border-slate-300', templateClasses(receiptTemplate))}>
            {data.items.map(it => {
              const line = it.quantity * it.unit_price
              const disc = it.discount || 0
              return (
                <div key={it.id}>
                  <div className="flex justify-between gap-2">
                    <span className="truncate">{it.quantity}× {it.name}</span>
                    <span className="shrink-0">{(line - disc).toLocaleString()}</span>
                  </div>
                  {disc > 0 && (
                    <div className="flex justify-between gap-2 receipt-sub">
                      <span className="truncate pl-3">discount (was {line.toLocaleString()})</span>
                      <span className="shrink-0">-{disc.toLocaleString()}</span>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        ) : (
          <div className={clsx('p-6 space-y-3 border-b border-dashed border-slate-300', templateClasses(receiptTemplate))}>
            <div>
              <p className="font-bold text-xs uppercase border-b border-slate-300 pb-1 mb-1.5">All Bill Items</p>
              <div className="space-y-1">
                {data.items.map(it => {
                  const line = it.quantity * it.unit_price - (it.discount || 0)
                  return (
                    <div key={it.id} className="flex justify-between gap-2">
                      <span className="truncate">{it.quantity}× {it.name}</span>
                      <span className="shrink-0">{line.toLocaleString()}</span>
                    </div>
                  )
                })}
              </div>
            </div>

            {paidLines.length > 0 && (
              <div>
                <p className="font-bold text-xs uppercase border-b border-slate-300 pb-1 mb-1.5">Settled Items</p>
                <div className="space-y-1">
                  {paidLines.map(pl => (
                    <div key={pl.key} className="flex justify-between gap-2 receipt-sub">
                      <span className="truncate">{pl.qty}× {pl.name} [PAID]</span>
                      <span className="shrink-0">{pl.lineTotal.toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {outstandingLines.length > 0 && (
              <div>
                <p className="font-bold text-xs uppercase border-b border-slate-300 pb-1 mb-1.5">Outstanding Items</p>
                <div className="space-y-1">
                  {outstandingLines.map(ol => (
                    <div key={ol.key} className="flex justify-between gap-2 receipt-sub">
                      <span className="truncate">{ol.qty}× {ol.name} [OWING]</span>
                      <span className="shrink-0">{ol.lineTotal.toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <div className={clsx('p-6 space-y-1.5 border-b border-dashed border-slate-300', templateClasses(receiptTemplate))}>
          {data.discount_type && (
            <div className="flex justify-between font-semibold">
              <span>{data.discount_type === 'directors_promo' ? "DIRECTOR'S PROMO" : "DIRECTOR'S RATE"}</span>
              <span>{data.discount_type === 'directors_promo' ? '100% OFF' : 'AT COST'}</span>
            </div>
          )}
          {totalDiscount > 0.009 && (
            <div className="flex justify-between font-semibold">
              <span>Total discount</span>
              <span>- KES {Math.round(totalDiscount).toLocaleString()}</span>
            </div>
          )}
          <div className="flex justify-between receipt-sub">
            <span>Net (excl. VAT)</span>
            <span>KES {data.net_amount.toFixed(2)}</span>
          </div>
          <div className="flex justify-between receipt-sub">
            <span>VAT (16%)</span>
            <span>KES {data.vat_amount.toFixed(2)}</span>
          </div>
          <div className="flex justify-between font-bold text-base pt-1 border-t border-slate-300">
            <span>TOTAL</span>
            <span>KES {data.total_amount.toLocaleString()}</span>
          </div>

          {data.payments.length > 0 && (
            <div className="pt-2 space-y-1 border-t border-dashed border-slate-300">
              <p className="font-bold text-xs uppercase">Payments</p>
              {data.payments.map(p => (
                <div key={p.id} className="flex justify-between receipt-sub gap-2">
                  <span className="truncate">
                    {p.method.toUpperCase()}
                    {p.reference ? ` (${p.reference})` : ''}
                    {p.confirmed_at ? ` · ${new Date(p.confirmed_at).toLocaleDateString('en-KE')}` : ''}
                  </span>
                  <span className="shrink-0">KES {p.amount.toLocaleString()}</span>
                </div>
              ))}
              <div className="flex justify-between font-semibold receipt-sub pt-1">
                <span>TOTAL PAID</span>
                <span>KES {data.amount_paid.toLocaleString()}</span>
              </div>
            </div>
          )}

          {(data.change_due ?? 0) > 0.01 && (
            <div className="flex justify-between font-bold">
              <span>CHANGE GIVEN</span>
              <span>KES {(data.change_due ?? 0).toFixed(2)}</span>
            </div>
          )}

          {data.effective_balance > 0.01 ? (
            <div className="flex justify-between font-black pt-1 border-t border-slate-300">
              <span>BALANCE OWED</span>
              <span>KES {data.effective_balance.toFixed(2)}</span>
            </div>
          ) : (
            <div className="flex justify-between font-bold pt-1 border-t border-slate-300">
              <span>BALANCE OWED</span>
              <span>KES 0.00</span>
            </div>
          )}
        </div>

        {(receiptTemplate?.show_vat_note ?? true) && (
          <div className="px-6 pb-2 text-center receipt-sub font-mono">Price inclusive of 16% VAT</div>
        )}
        {fiscalInfo && (fiscalInfo.etims_qr_url || fiscalInfo.offline_qr_url) && (
          <div className="px-6 py-3 border-t border-dashed border-slate-300 text-center space-y-1">
            <p className="font-bold text-xs tracking-wide uppercase">KRA eTIMS Verification</p>
            {fiscalInfo.catering_levy_amount > 0 && (
              <p className="receipt-sub font-mono">Catering Levy: KES {Number(fiscalInfo.catering_levy_amount).toFixed(2)}</p>
            )}
            {fiscalInfo.service_charge_amount > 0 && (
              <p className="receipt-sub font-mono">Service Charge: KES {Number(fiscalInfo.service_charge_amount).toFixed(2)}</p>
            )}
            <div className="py-1">
              <QrCodeSvg value={fiscalInfo.etims_qr_url || fiscalInfo.offline_qr_url} size={104} />
            </div>
            {fiscalInfo.trader_invoice_number && (
              <p className="receipt-sub font-mono">Inv: {fiscalInfo.trader_invoice_number}</p>
            )}
            {fiscalInfo.kra_receipt_number ? (
              <p className="receipt-sub font-mono font-bold">KRA Receipt: {fiscalInfo.kra_receipt_number}</p>
            ) : (
              <p className="receipt-sub font-mono">Offline eTIMS QR · Queued for KRA sync</p>
            )}
          </div>
        )}
        <div className="p-4 text-center receipt-sub whitespace-pre-wrap">
          {data.isCopy
            ? `COPY RECEIPT · Printed ${new Date().toLocaleString('en-KE')}\n${receiptTemplate?.footer_text || 'Thank you! Powered by SMEazy POS'}`
            : (receiptTemplate?.footer_text || 'Thank you! Powered by SMEazy POS')}
        </div>

        <div className="p-4 flex gap-2 print:hidden">
          <button
            onClick={() => window.print()}
            className="btn-secondary flex-1 flex items-center justify-center gap-2"
          >
            <Printer className="w-4 h-4" />
            Print
          </button>
          <button onClick={onClose} className="btn-primary flex-1">
            Close
          </button>
        </div>
      </div>
    </div>
  )
}

