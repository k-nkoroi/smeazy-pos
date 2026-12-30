import { useEffect, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileCheck2,
  KeyRound,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  Trash2,
  UploadCloud,
} from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { apiErrorMessage, fiscalApi } from '../../lib/api'
import { Spinner } from '../shared/Spinner'

interface FiscalConfigState {
  provider: 'none' | 'digitax' | 'risiti_direct'
  environment: 'sandbox' | 'production'
  enabled: boolean
  kra_connection_ready: boolean
  auto_submit_on_checkout: boolean
  digitax_business_id: string
  has_api_key: boolean
  api_key_masked: string | null
  auth_header_mode: 'bearer' | 'x_api_key'
  callback_url: string
  has_webhook_secret: boolean
  default_catering_levy_pct: number
  default_service_charge_pct: number
  pending_count: number
  submitted_count: number
  completed_count: number
  failed_count: number
}

interface FiscalItemRow {
  local_item_id: string
  name: string
  sku: string
  sale_price: number | null
  item_class_code: string
  tax_type: 'A' | 'B' | 'C' | 'D'
  item_type_code: string
  quantity_unit: string
  package_unit: string
  catering_levy_pct: number
  digitax_item_id: string | null
  synced_at: string | null
}

interface OutboxEntry {
  id: string
  order_id: string
  doc_type: string
  status: 'pending' | 'submitted' | 'completed' | 'failed'
  trader_invoice_number: string | null
  offline_qr_url: string | null
  etims_qr_url: string | null
  kra_receipt_number: string | null
  credit_note_reason_code: string | null
  catering_levy_amount: number
  service_charge_amount: number
  error_message: string | null
  attempts: number
  created_at: string
}

const DEFAULT_CFG: FiscalConfigState = {
  provider: 'none',
  environment: 'sandbox',
  enabled: false,
  kra_connection_ready: false,
  auto_submit_on_checkout: true,
  digitax_business_id: '',
  has_api_key: false,
  api_key_masked: null,
  auth_header_mode: 'bearer',
  callback_url: '',
  has_webhook_secret: false,
  default_catering_levy_pct: 0,
  default_service_charge_pct: 0,
  pending_count: 0,
  submitted_count: 0,
  completed_count: 0,
  failed_count: 0,
}

export function DigiTaxFiscalSection({ canEdit }: { canEdit: boolean }) {
  const [loading, setLoading] = useState(true)
  const [cfg, setCfg] = useState<FiscalConfigState>(DEFAULT_CFG)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [webhookSecretInput, setWebhookSecretInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [syncingItems, setSyncingItems] = useState(false)
  const [processingQueue, setProcessingQueue] = useState(false)

  // Expandable Item Mapper & Queue Drawer
  const [showItems, setShowItems] = useState(false)
  const [items, setItems] = useState<FiscalItemRow[]>([])
  const [itemsLoading, setItemsLoading] = useState(false)
  const [syncingOneItem, setSyncingOneItem] = useState<string | null>(null)

  const [showQueue, setShowQueue] = useState(false)
  const [outbox, setOutbox] = useState<OutboxEntry[]>([])
  const [outboxLoading, setOutboxLoading] = useState(false)

  async function loadConfig() {
    setLoading(true)
    try {
      const res = await fiscalApi.getConfig()
      const d = res.data?.data
      if (d) {
        setCfg({
          provider: d.provider || 'none',
          environment: d.environment === 'production' ? 'production' : 'sandbox',
          enabled: Boolean(d.enabled),
          kra_connection_ready: Boolean(d.kra_connection_ready),
          auto_submit_on_checkout: d.auto_submit_on_checkout !== false,
          digitax_business_id: d.digitax_business_id ?? '',
          has_api_key: Boolean(d.has_api_key),
          api_key_masked: d.api_key_masked ?? null,
          auth_header_mode: d.auth_header_mode === 'x_api_key' ? 'x_api_key' : 'bearer',
          callback_url: d.callback_url ?? '',
          has_webhook_secret: Boolean(d.has_webhook_secret),
          default_catering_levy_pct: Number(d.default_catering_levy_pct ?? 0),
          default_service_charge_pct: Number(d.default_service_charge_pct ?? 0),
          pending_count: Number(d.pending_count ?? 0),
          submitted_count: Number(d.submitted_count ?? 0),
          completed_count: Number(d.completed_count ?? 0),
          failed_count: Number(d.failed_count ?? 0),
        })
      }
    } catch {
      // Non-manager or unavailable; keep defaults quietly
    } finally {
      setLoading(false)
    }
  }

  async function loadItems() {
    setItemsLoading(true)
    try {
      const res = await fiscalApi.listItems()
      setItems(res.data?.data ?? [])
    } catch (e: any) {
      toast.error(apiErrorMessage(e, 'Failed to load fiscal item mappings'))
    } finally {
      setItemsLoading(false)
    }
  }

  async function loadOutbox() {
    setOutboxLoading(true)
    try {
      const res = await fiscalApi.listOutbox({ limit: 50 })
      const d = res.data?.data
      if (d) {
        setOutbox(d.items ?? [])
        setCfg(prev => ({
          ...prev,
          pending_count: Number(d.pending_count ?? prev.pending_count),
          submitted_count: Number(d.submitted_count ?? prev.submitted_count),
          completed_count: Number(d.completed_count ?? prev.completed_count),
          failed_count: Number(d.failed_count ?? prev.failed_count),
        }))
      }
    } catch (e: any) {
      toast.error(apiErrorMessage(e, 'Failed to load fiscal queue'))
    } finally {
      setOutboxLoading(false)
    }
  }

  useEffect(() => {
    loadConfig()
  }, [])

  useEffect(() => {
    if (showItems) loadItems()
  }, [showItems])

  useEffect(() => {
    if (showQueue) loadOutbox()
  }, [showQueue])

  async function saveConfig(clearOpts?: { clear_api_key?: boolean; clear_webhook_secret?: boolean }) {
    if (!canEdit) return toast.error('Only managers or admins can update fiscal settings')
    setSaving(true)
    try {
      const payload: any = {
        provider: cfg.provider,
        environment: cfg.environment,
        enabled: cfg.provider !== 'none' && cfg.enabled,
        auto_submit_on_checkout: cfg.auto_submit_on_checkout,
        digitax_business_id: cfg.digitax_business_id.trim(),
        auth_header_mode: cfg.auth_header_mode,
        callback_url: cfg.callback_url.trim(),
        default_catering_levy_pct: Number(cfg.default_catering_levy_pct) || 0,
        default_service_charge_pct: Number(cfg.default_service_charge_pct) || 0,
        ...clearOpts,
      }
      if (apiKeyInput.trim()) payload.api_key = apiKeyInput.trim()
      if (webhookSecretInput.trim()) payload.webhook_secret = webhookSecretInput.trim()

      const res = await fiscalApi.updateConfig(payload)
      const d = res.data?.data
      if (d) {
        setCfg(prev => ({
          ...prev,
          ...d,
          digitax_business_id: d.digitax_business_id ?? '',
          callback_url: d.callback_url ?? '',
        }))
      }
      setApiKeyInput('')
      setWebhookSecretInput('')
      toast.success('eTIMS / DigiTax fiscal settings saved locally (AES-256-GCM encrypted)')
    } catch (e: any) {
      toast.error(apiErrorMessage(e, 'Failed to save fiscal settings'))
    } finally {
      setSaving(false)
    }
  }

  async function handleTestConnection() {
    setTesting(true)
    try {
      const res = await fiscalApi.testConnection()
      toast.success(res.data?.data?.message || 'DigiTax Kenya v2 connection verified!')
      loadConfig()
    } catch (e: any) {
      toast.error(apiErrorMessage(e, 'DigiTax connection test failed'))
      loadConfig()
    } finally {
      setTesting(false)
    }
  }

  async function handleSyncAllItems() {
    setSyncingItems(true)
    try {
      const res = await fiscalApi.syncAllItems()
      const d = res.data?.data
      toast.success(`Synced ${d?.synced ?? 0} menu item(s) to DigiTax${d?.failed ? ` (${d.failed} failed)` : ''}`)
      if (showItems) loadItems()
    } catch (e: any) {
      toast.error(apiErrorMessage(e, 'Item sync to DigiTax failed'))
    } finally {
      setSyncingItems(false)
    }
  }

  async function handleSyncSingleItem(item: FiscalItemRow) {
    setSyncingOneItem(item.local_item_id)
    try {
      await fiscalApi.updateItemMap(item.local_item_id, {
        item_class_code: item.item_class_code,
        tax_type: item.tax_type,
        item_type_code: item.item_type_code,
        catering_levy_pct: item.catering_levy_pct,
      })
      await fiscalApi.syncItem(item.local_item_id)
      toast.success(`Synced "${item.name}" to DigiTax`)
      loadItems()
    } catch (e: any) {
      toast.error(apiErrorMessage(e, `Failed to sync "${item.name}"`))
    } finally {
      setSyncingOneItem(null)
    }
  }

  async function handleProcessQueue(retryFailed: boolean) {
    setProcessingQueue(true)
    try {
      const res = retryFailed ? await fiscalApi.retryFailed() : await fiscalApi.processOutbox()
      const d = res.data?.data
      toast.success(
        `Fiscal queue: ${d?.processed ?? 0} processed, ${d?.completed ?? 0} completed${d?.failed ? `, ${d.failed} failed` : ''}`,
      )
      loadConfig()
      if (showQueue) loadOutbox()
    } catch (e: any) {
      toast.error(apiErrorMessage(e, 'Failed to process fiscal outbox'))
    } finally {
      setProcessingQueue(false)
    }
  }

  const isDigiTax = cfg.provider === 'digitax'
  const offlineQrPreview = cfg.digitax_business_id.trim()
    ? `https://receipt.dg.tax/r/${cfg.digitax_business_id.trim()}/SMZ-000123`
    : 'https://receipt.dg.tax/r/{business_id}/{trader_invoice_number}'

  return (
    <div id="etims-fiscal" className="card p-5 sm:p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <FileCheck2 className="w-5 h-5 text-brand-600 shrink-0" />
          <div>
            <h2 className="font-semibold text-lg text-slate-900">KRA eTIMS Compliance (DigiTax Kenya BYOK)</h2>
            <p className="text-xs text-slate-500">
              Offline-first eTIMS OSCU fiscalization via DigiTax Kenya v2. API keys stay encrypted locally and are never synced to cloud backups.
            </p>
          </div>
        </div>
        <span
          className={clsx(
            'px-2.5 py-1 rounded-full text-xs font-semibold border',
            cfg.enabled && isDigiTax
              ? cfg.kra_connection_ready
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-amber-50 text-amber-700 border-amber-200'
              : 'bg-slate-100 text-slate-600 border-slate-200',
          )}
        >
          {cfg.enabled && isDigiTax
            ? cfg.kra_connection_ready
              ? `Active · DigiTax (${cfg.environment})`
              : `Enabled · Test Pending (${cfg.environment})`
            : 'Disabled'}
        </span>
      </div>

      {loading ? (
        <div className="flex justify-center py-6"><Spinner /></div>
      ) : (
        <>
          {/* Provider + Environment + Active Toggle */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="label">Fiscal Provider</label>
              <select
                className="input"
                disabled={!canEdit}
                value={cfg.provider}
                onChange={e => {
                  const next = e.target.value as FiscalConfigState['provider']
                  setCfg(prev => ({
                    ...prev,
                    provider: next,
                    enabled: next === 'none' ? false : prev.enabled,
                  }))
                }}
              >
                <option value="none">Disabled (No eTIMS Sync)</option>
                <option value="digitax">DigiTax Kenya (eTIMS OSCU v2)</option>
                <option value="risiti_direct" disabled>Risiti Direct (Deferred)</option>
              </select>
            </div>
            <div>
              <label className="label">Environment</label>
              <select
                className="input"
                disabled={!canEdit || !isDigiTax}
                value={cfg.environment}
                onChange={e => setCfg(prev => ({ ...prev, environment: e.target.value as 'sandbox' | 'production' }))}
              >
                <option value="sandbox">Sandbox / Test</option>
                <option value="production">Production / Live</option>
              </select>
            </div>
            <div>
              <label className="label">Auth Header Mode</label>
              <select
                className="input"
                disabled={!canEdit || !isDigiTax}
                value={cfg.auth_header_mode}
                onChange={e => setCfg(prev => ({ ...prev, auth_header_mode: e.target.value as 'bearer' | 'x_api_key' }))}
              >
                <option value="bearer">Authorization: Bearer (Default)</option>
                <option value="x_api_key">X-API-Key Header</option>
              </select>
            </div>
          </div>

          {isDigiTax && (
            <>
              <div className="flex flex-wrap gap-5 pt-1">
                <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    className="w-4 h-4"
                    disabled={!canEdit}
                    checked={cfg.enabled}
                    onChange={e => setCfg(prev => ({ ...prev, enabled: e.target.checked }))}
                  />
                  <span>Enable DigiTax eTIMS fiscalization on this company</span>
                </label>
                <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    className="w-4 h-4"
                    disabled={!canEdit}
                    checked={cfg.auto_submit_on_checkout}
                    onChange={e => setCfg(prev => ({ ...prev, auto_submit_on_checkout: e.target.checked }))}
                  />
                  <span>Queue invoices automatically on POS checkout &amp; print offline QR</span>
                </label>
              </div>

              {/* Credentials & Business ID */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="label">DigiTax Business ID (for Offline QR)</label>
                  <input
                    className="input font-mono text-xs"
                    disabled={!canEdit}
                    value={cfg.digitax_business_id}
                    onChange={e => setCfg(prev => ({ ...prev, digitax_business_id: e.target.value }))}
                    placeholder="e.g. biz_01JXYZ..."
                  />
                  <p className="text-[11px] text-slate-400 mt-1 font-mono truncate" title={offlineQrPreview}>
                    Offline QR: {offlineQrPreview}
                  </p>
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-sm font-medium text-slate-700 flex items-center gap-1.5">
                      <KeyRound className="w-3.5 h-3.5 text-slate-400" />
                      DigiTax API Key (Write-Only)
                    </label>
                    {cfg.has_api_key && (
                      <span className="text-[11px] font-mono bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-full border border-emerald-200">
                        Configured {cfg.api_key_masked ? `(${cfg.api_key_masked})` : ''}
                      </span>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      className="input font-mono text-xs flex-1"
                      disabled={!canEdit}
                      value={apiKeyInput}
                      onChange={e => setApiKeyInput(e.target.value)}
                      placeholder={cfg.has_api_key ? 'Leave blank to keep existing key' : 'Paste DigiTax v2 API key'}
                      autoComplete="new-password"
                    />
                    {cfg.has_api_key && canEdit && (
                      <button
                        type="button"
                        onClick={() => saveConfig({ clear_api_key: true })}
                        className="btn-secondary px-2.5 text-red-600 hover:bg-red-50"
                        title="Remove saved API key"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Hospitality Levies */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-slate-50 border border-slate-200 rounded-xl p-3.5">
                <div>
                  <label className="label">Default Catering Levy (%)</label>
                  <input
                    type="number"
                    min="0"
                    max="25"
                    step="0.5"
                    className="input"
                    disabled={!canEdit}
                    value={cfg.default_catering_levy_pct}
                    onChange={e => setCfg(prev => ({ ...prev, default_catering_levy_pct: parseFloat(e.target.value) || 0 }))}
                  />
                  <p className="text-[11px] text-slate-500 mt-1">Kenya hospitality standard is 2% where applicable (0% to disable).</p>
                </div>
                <div>
                  <label className="label">Default Service Charge (%)</label>
                  <input
                    type="number"
                    min="0"
                    max="30"
                    step="0.5"
                    className="input"
                    disabled={!canEdit}
                    value={cfg.default_service_charge_pct}
                    onChange={e => setCfg(prev => ({ ...prev, default_service_charge_pct: parseFloat(e.target.value) || 0 }))}
                  />
                  <p className="text-[11px] text-slate-500 mt-1">Invoice-level hospitality service charge passed to DigiTax v2 (0% to disable).</p>
                </div>
              </div>

              {/* Optional Svix Webhook Receiver */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="label">Webhook Callback URL (Optional)</label>
                  <input
                    className="input font-mono text-xs"
                    disabled={!canEdit}
                    value={cfg.callback_url}
                    onChange={e => setCfg(prev => ({ ...prev, callback_url: e.target.value }))}
                    placeholder="https://your-pos-host/fiscal/digitax/webhook"
                  />
                  <p className="text-[11px] text-slate-400 mt-1">
                    Optional for NAT/offline venues — SMEazy polls DigiTax automatically if omitted.
                  </p>
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-sm font-medium text-slate-700">Svix Webhook Secret (Optional)</label>
                    {cfg.has_webhook_secret && (
                      <span className="text-[11px] font-semibold bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-full border border-emerald-200">
                        Configured
                      </span>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      className="input font-mono text-xs flex-1"
                      disabled={!canEdit}
                      value={webhookSecretInput}
                      onChange={e => setWebhookSecretInput(e.target.value)}
                      placeholder={cfg.has_webhook_secret ? 'Leave blank to keep secret' : 'whsec_...'}
                      autoComplete="new-password"
                    />
                    {cfg.has_webhook_secret && canEdit && (
                      <button
                        type="button"
                        onClick={() => saveConfig({ clear_webhook_secret: true })}
                        className="btn-secondary px-2.5 text-red-600 hover:bg-red-50"
                        title="Remove saved webhook secret"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}

          {/* Action Bar */}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {canEdit && (
              <button
                type="button"
                disabled={saving}
                onClick={() => saveConfig()}
                className="btn-primary text-xs sm:text-sm"
              >
                {saving ? <Spinner size="sm" /> : <Save className="w-4 h-4" />}
                Save Fiscal Settings
              </button>
            )}
            {isDigiTax && (
              <>
                <button
                  type="button"
                  disabled={testing || !cfg.has_api_key}
                  onClick={handleTestConnection}
                  className="btn-secondary text-xs sm:text-sm"
                >
                  {testing ? <Spinner size="sm" /> : <ShieldCheck className="w-4 h-4 text-emerald-600" />}
                  Test Connection
                </button>
                <button
                  type="button"
                  disabled={syncingItems || !cfg.has_api_key}
                  onClick={handleSyncAllItems}
                  className="btn-secondary text-xs sm:text-sm"
                >
                  {syncingItems ? <Spinner size="sm" /> : <UploadCloud className="w-4 h-4 text-brand-600" />}
                  Sync Menu Items to DigiTax
                </button>
              </>
            )}
          </div>

          {/* Fiscal Queue Summary Strip */}
          {isDigiTax && (
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-semibold text-slate-700 mr-1">Fiscal Outbox:</span>
                  <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-semibold">
                    {cfg.pending_count} Pending
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 font-semibold">
                    {cfg.submitted_count} Submitted
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-semibold">
                    {cfg.completed_count} Completed
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-800 font-semibold">
                    {cfg.failed_count} Failed
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={processingQueue || !cfg.has_api_key}
                    onClick={() => handleProcessQueue(false)}
                    className="btn-secondary py-1.5 px-3 text-xs"
                  >
                    {processingQueue ? <Spinner size="sm" /> : <Send className="w-3.5 h-3.5" />}
                    Process Now
                  </button>
                  {cfg.failed_count > 0 && (
                    <button
                      type="button"
                      disabled={processingQueue}
                      onClick={() => handleProcessQueue(true)}
                      className="btn-secondary py-1.5 px-3 text-xs text-amber-700 border-amber-300"
                    >
                      <RotateCcw className="w-3.5 h-3.5" /> Retry Failed
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setShowQueue(v => !v)}
                    className="btn-secondary py-1.5 px-3 text-xs"
                  >
                    {showQueue ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    {showQueue ? 'Hide Queue' : 'Inspect Queue'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowItems(v => !v)}
                    className="btn-secondary py-1.5 px-3 text-xs"
                  >
                    {showItems ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    {showItems ? 'Hide Item Mapper' : 'KRA Item Mapper'}
                  </button>
                </div>
              </div>

              {/* Queue Table */}
              {showQueue && (
                <div className="border-t border-slate-200 pt-3">
                  {outboxLoading ? (
                    <div className="flex justify-center py-4"><Spinner size="sm" /></div>
                  ) : outbox.length === 0 ? (
                    <p className="text-xs text-slate-500 text-center py-3">
                      No fiscal submissions queued yet. Completed POS checkouts and approved refunds will appear here automatically.
                    </p>
                  ) : (
                    <div className="overflow-x-auto max-h-64 overflow-y-auto">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="text-left text-slate-500 border-b border-slate-200">
                            <th className="py-1.5 pr-3">Invoice #</th>
                            <th className="py-1.5 pr-3">Type</th>
                            <th className="py-1.5 pr-3">Status</th>
                            <th className="py-1.5 pr-3">KRA Receipt</th>
                            <th className="py-1.5">Detail / Error</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {outbox.map(entry => (
                            <tr key={entry.id}>
                              <td className="py-1.5 pr-3 font-mono">{entry.trader_invoice_number || entry.order_id.slice(-8)}</td>
                              <td className="py-1.5 pr-3 capitalize">{entry.doc_type.replace('_', ' ')}</td>
                              <td className="py-1.5 pr-3">
                                <span
                                  className={clsx(
                                    'px-1.5 py-0.5 rounded font-semibold uppercase text-[10px]',
                                    entry.status === 'completed'
                                      ? 'bg-emerald-100 text-emerald-700'
                                      : entry.status === 'failed'
                                        ? 'bg-red-100 text-red-700'
                                        : entry.status === 'submitted'
                                          ? 'bg-blue-100 text-blue-700'
                                          : 'bg-amber-100 text-amber-700',
                                  )}
                                >
                                  {entry.status}
                                </span>
                              </td>
                              <td className="py-1.5 pr-3 font-mono">{entry.kra_receipt_number || '—'}</td>
                              <td className="py-1.5 text-slate-500 truncate max-w-[240px]" title={entry.error_message || entry.etims_qr_url || entry.offline_qr_url || ''}>
                                {entry.error_message ? (
                                  <span className="text-red-600">{entry.error_message}</span>
                                ) : entry.etims_qr_url ? (
                                  <span className="text-emerald-700 inline-flex items-center gap-1"><CheckCircle2 className="w-3 h-3" /> Synced to KRA</span>
                                ) : (
                                  <span>Queued (attempts: {entry.attempts})</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* Item Mapper Table */}
              {showItems && (
                <div className="border-t border-slate-200 pt-3">
                  {itemsLoading ? (
                    <div className="flex justify-center py-4"><Spinner size="sm" /></div>
                  ) : items.length === 0 ? (
                    <p className="text-xs text-slate-500 text-center py-3">No active products found to map.</p>
                  ) : (
                    <div className="overflow-x-auto max-h-72 overflow-y-auto">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="text-left text-slate-500 border-b border-slate-200">
                            <th className="py-1.5 pr-2">Product</th>
                            <th className="py-1.5 pr-2">UNSPSC Code</th>
                            <th className="py-1.5 pr-2">KRA Tax</th>
                            <th className="py-1.5 pr-2">Catering %</th>
                            <th className="py-1.5 pr-2">DigiTax ID</th>
                            <th className="py-1.5 text-right">Sync</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {items.slice(0, 80).map((it, idx) => (
                            <tr key={it.local_item_id}>
                              <td className="py-1.5 pr-2 font-medium text-slate-800 max-w-[160px] truncate">{it.name}</td>
                              <td className="py-1.5 pr-2">
                                <input
                                  className="input py-1 px-2 text-xs font-mono w-24"
                                  value={it.item_class_code}
                                  onChange={e =>
                                    setItems(prev => prev.map((x, i) => (i === idx ? { ...x, item_class_code: e.target.value } : x)))
                                  }
                                />
                              </td>
                              <td className="py-1.5 pr-2">
                                <select
                                  className="input py-1 px-1.5 text-xs w-28"
                                  value={it.tax_type}
                                  onChange={e =>
                                    setItems(prev => prev.map((x, i) => (i === idx ? { ...x, tax_type: e.target.value as any } : x)))
                                  }
                                >
                                  <option value="B">B (16% VAT)</option>
                                  <option value="A">A (Exempt)</option>
                                  <option value="C">C (Zero-Rated)</option>
                                  <option value="D">D (Non-VAT)</option>
                                </select>
                              </td>
                              <td className="py-1.5 pr-2">
                                <input
                                  type="number"
                                  min="0"
                                  max="25"
                                  step="0.5"
                                  className="input py-1 px-2 text-xs w-16"
                                  value={it.catering_levy_pct}
                                  onChange={e =>
                                    setItems(prev =>
                                      prev.map((x, i) => (i === idx ? { ...x, catering_levy_pct: parseFloat(e.target.value) || 0 } : x)),
                                    )
                                  }
                                />
                              </td>
                              <td className="py-1.5 pr-2 font-mono text-[11px] text-slate-500">
                                {it.digitax_item_id ? it.digitax_item_id.slice(0, 14) : 'Not synced'}
                              </td>
                              <td className="py-1.5 text-right">
                                <button
                                  type="button"
                                  disabled={syncingOneItem === it.local_item_id || !cfg.has_api_key}
                                  onClick={() => handleSyncSingleItem(it)}
                                  className="px-2 py-1 rounded border border-slate-200 hover:bg-slate-100 text-slate-700 inline-flex items-center gap-1"
                                >
                                  {syncingOneItem === it.local_item_id ? <Spinner size="sm" /> : <RefreshCw className="w-3 h-3" />}
                                  Sync
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
