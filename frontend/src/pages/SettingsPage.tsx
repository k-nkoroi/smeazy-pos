import { useEffect, useRef, useState } from 'react'
import { Settings as SettingsIcon, Percent, Smartphone, Save, Download, RefreshCw, CheckCircle2, Receipt, Plus, Star, Trash2, Edit2, X, Wifi, Clock, RotateCcw, Cloud, UploadCloud, DownloadCloud, Building2, Upload, Usb, KeyRound, Copy, Eye, EyeOff, ShieldAlert, ExternalLink, Mail } from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { Layout } from '../components/shared/Layout'
import { api, apiErrorMessage, authApi, receiptTemplatesApi, syncApi, getServerUrl, setSupabaseCloudConfig, type ServerInfo } from '../lib/api'
import { useAuthStore, useDeviceStore } from '../hooks/useAuth'
import { formatGraceCountdown, isLicenseLocked, useLicenseStore } from '../hooks/useLicenseStore'
import { can } from '../lib/permissions'
import {
  getPn532PortOverride,
  getPn532ReaderStatus,
  isDesktopTauriRuntime,
  setPn532PortOverride,
  type Pn532ReaderStatus,
} from '../lib/membersBridge'
import { Spinner } from '../components/shared/Spinner'
import { checkForUpdate, installUpdate, listenUpdateStatus, relaunchApp, isDesktopApp, type UpdateInfo, type UpdateProgressEvent } from '../lib/updater'
import { useClockStore, COMMON_TIMEZONES, formatPosDateTime, toDateTimeLocalValue } from '../lib/clock'

const EMPTY_TEMPLATE = {
  name: '', template_type: 'receipt' as 'receipt'|'order_note',
  font_family: 'mono', font_weight: 'normal', font_size: 'sm',
  header_text: '', footer_text: '', show_logo: true, show_vat_note: true,
}

export default function SettingsPage() {
  const user = useAuthStore(st => st.user)
  const deviceBusiness = useDeviceStore(st => st.business)
  const setDeviceBusiness = useDeviceStore(st => st.setBusiness)
  const canEditCompany = can(user?.roles, 'settings')
  const logoInputRef = useRef<HTMLInputElement>(null)
  const [companyName, setCompanyName] = useState(deviceBusiness?.name ?? '')
  const [companyRegNo, setCompanyRegNo] = useState(deviceBusiness?.registration_no ?? '')
  const [companyLogo, setCompanyLogo] = useState<string>(deviceBusiness?.logo_url ?? '')
  const [logoCleared, setLogoCleared] = useState(false)
  const [savingCompany, setSavingCompany] = useState(false)

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [s, setS] = useState<Record<string, string>>({})
  const [checking, setChecking] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)
  const [updateProgress, setUpdateProgress] = useState<UpdateProgressEvent | null>(null)
  const [confirmUpdateModal, setConfirmUpdateModal] = useState(false)
  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null)
  const [nowTick, setNowTick] = useState(() => new Date())
  const [customDateTimeInput, setCustomDateTimeInput] = useState('')
  const syncClockFromSettings = useClockStore(st => st.syncFromSettings)
  // Supabase full-DB cloud sync state
  const [syncStatus, setSyncStatus] = useState<any | null>(null)
  const [syncBusy, setSyncBusy] = useState<'test' | 'push' | 'pull' | 'full' | null>(null)
  // Desktop USB-Serial PN532 RFID Reader status & manual COM override
  const [pn532Status, setPn532Status] = useState<Pn532ReaderStatus | null>(null)
  const [pn532Override, setPn532Override] = useState<string>(() => getPn532PortOverride() ?? '')
  const [pn532Checking, setPn532Checking] = useState(false)
  // Company License & Subscription state
  const licenseInfo = useLicenseStore(st => st.info)
  const licenseServerOffsetMs = useLicenseStore(st => st.serverOffsetMs)
  const licenseRefreshing = useLicenseStore(st => st.refreshing)
  const fetchLicenseStatus = useLicenseStore(st => st.fetchStatus)
  const refreshLicenseOnline = useLicenseStore(st => st.refreshOnline)
  const applyOfflineLicenseToken = useLicenseStore(st => st.applyOfflineToken)
  const activateExistingLicense = useLicenseStore(st => st.activateExisting)
  const [revealLicenseKey, setRevealLicenseKey] = useState(false)
  const [showOfflineTokenModal, setShowOfflineTokenModal] = useState(false)
  const [offlineTokenInput, setOfflineTokenInput] = useState('')
  const [legacyKeyInput, setLegacyKeyInput] = useState('')
  const [activatingLegacy, setActivatingLegacy] = useState(false)
  const licenseLocked = isLicenseLocked(licenseInfo)

  useEffect(() => {
    const t = setInterval(() => setNowTick(new Date()), 1000)
    return () => clearInterval(t)
  }, [])

  // Receipt / Order Note templates
  const [templates, setTemplates] = useState<any[]>([])
  const [templatesLoading, setTemplatesLoading] = useState(true)
  const [editingTemplate, setEditingTemplate] = useState<any|null>(null)   // existing template being edited, or null
  const [showTemplateModal, setShowTemplateModal] = useState(false)
  const [templateForm, setTemplateForm] = useState({ ...EMPTY_TEMPLATE })
  const [savingTemplate, setSavingTemplate] = useState(false)

  async function load() {
    setLoading(true)
    const res = await authApi.getSettings().catch(() => null)
    if (res) {
      const data = res.data.data ?? {}
      setS(data)
      syncClockFromSettings(data)
      const offsetMin = parseInt(data.clock_offset_minutes ?? '0', 10) || 0
      const posD = new Date(Date.now() + (data.clock_mode === 'custom' ? offsetMin * 60_000 : 0))
      setCustomDateTimeInput(toDateTimeLocalValue(posD))
    }
    setLoading(false)
  }
  async function loadTemplates() {
    setTemplatesLoading(true)
    const res = await receiptTemplatesApi.list().catch(() => null)
    if (res) setTemplates(res.data.data ?? [])
    setTemplatesLoading(false)
  }
  async function loadSyncStatus() {
    const res = await syncApi.status().catch(() => null)
    if (res) setSyncStatus(res.data.data)
  }

  useEffect(() => {
    api.get('/discovery').then(r => setServerInfo(r.data)).catch(() => setServerInfo(null))
  }, [])

  async function loadCompany() {
    const res = await authApi.getBusiness().catch(() => null)
    const biz = res?.data?.data
    if (biz) {
      setCompanyName(biz.name ?? '')
      setCompanyRegNo(biz.registration_no ?? '')
      setCompanyLogo(biz.logo_url ?? '')
      setLogoCleared(false)
      setDeviceBusiness({
        id: biz.id,
        name: biz.name,
        registration_no: biz.registration_no ?? undefined,
        industry_package: biz.industry_package,
        logo_url: biz.logo_url ?? undefined,
      })
    }
  }

  function handleCompanyLogoChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    if (!file.type.startsWith('image/')) {
      toast.error('Please select a PNG, JPG, or WebP image')
      return
    }
    if (file.size > 500 * 1024) {
      toast.error('Logo must be under 500 KB')
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      setCompanyLogo(reader.result as string)
      setLogoCleared(false)
    }
    reader.readAsDataURL(file)
    e.target.value = ''
  }

  async function saveCompanyProfile(e: React.FormEvent) {
    e.preventDefault()
    if (!canEditCompany) {
      toast.error('You do not have permission to update company details')
      return
    }
    if (!companyName.trim()) {
      toast.error('Business name is required')
      return
    }
    setSavingCompany(true)
    try {
      const payload: {
        name: string
        registration_no: string
        logo_url?: string
        clear_logo?: boolean
      } = {
        name: companyName.trim(),
        registration_no: companyRegNo.trim(),
      }
      if (logoCleared) {
        payload.clear_logo = true
      } else if (companyLogo) {
        payload.logo_url = companyLogo
      }
      const res = await authApi.updateBusiness(payload)
      const updated = res.data?.data
      if (updated) {
        setCompanyName(updated.name ?? '')
        setCompanyRegNo(updated.registration_no ?? '')
        setCompanyLogo(updated.logo_url ?? '')
        setLogoCleared(false)
        setDeviceBusiness({
          id: updated.id,
          name: updated.name,
          registration_no: updated.registration_no ?? undefined,
          industry_package: updated.industry_package,
          logo_url: updated.logo_url ?? undefined,
        })
      }
      toast.success('Company details saved')
    } catch (err: any) {
      toast.error(err?.response?.data?.error?.message ?? 'Failed to update company details')
    } finally {
      setSavingCompany(false)
    }
  }

  async function probePn532(override?: string | null) {
    if (!isDesktopTauriRuntime()) return
    setPn532Checking(true)
    try {
      const st = await getPn532ReaderStatus(override)
      setPn532Status(st)
    } finally {
      setPn532Checking(false)
    }
  }

  useEffect(() => { load(); loadCompany(); loadTemplates(); loadSyncStatus(); probePn532(); fetchLicenseStatus() }, [])

  async function handleRefreshLicense() {
    try {
      const updated = await refreshLicenseOnline()
      if (updated.status === 'ACTIVE') {
        toast.success('License status verified — Active!')
      } else {
        toast(`License status: ${updated.status}`)
      }
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Unable to reach smeazy.structellect.co.ke. If offline, use Apply Offline Renewal Code.'))
    }
  }

  async function handleApplyOfflineToken(e: React.FormEvent) {
    e.preventDefault()
    if (!offlineTokenInput.trim()) return toast.error('Paste the signed SMZCERT1... renewal token first')
    try {
      const updated = await applyOfflineLicenseToken(offlineTokenInput.trim())
      setShowOfflineTokenModal(false)
      setOfflineTokenInput('')
      toast.success(`Offline renewal applied! New renewal date: ${updated.renewal_date ? new Date(updated.renewal_date).toLocaleDateString() : 'updated'}`)
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Invalid or mismatched offline renewal token'))
    }
  }

  async function handleActivateLegacy(e: React.FormEvent) {
    e.preventDefault()
    if (!legacyKeyInput.trim()) return toast.error('Enter your License Number (SMZ-XXXX-XXXX-XXXX-XXXX)')
    setActivatingLegacy(true)
    try {
      await activateExistingLicense(legacyKeyInput.trim())
      setLegacyKeyInput('')
      toast.success('SMEazy POS license activated for this company!')
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'License activation failed'))
    } finally {
      setActivatingLegacy(false)
    }
  }

  const liveGraceSecs = (() => {
    if (!licenseInfo || licenseInfo.status !== 'EXPIRED_GRACE') return 0
    if (licenseInfo.grace_deadline_at) {
      const dl = Date.parse(licenseInfo.grace_deadline_at)
      if (!Number.isNaN(dl)) {
        return Math.max(0, Math.floor((dl - (nowTick.getTime() + licenseServerOffsetMs)) / 1000))
      }
    }
    return Math.max(0, licenseInfo.seconds_until_disconnect)
  })()

  const receiptTemplates = templates.filter(t => t.template_type === 'receipt')
  const orderNoteTemplates = templates.filter(t => t.template_type === 'order_note')

  function openNewTemplate(type: 'receipt'|'order_note') {
    setEditingTemplate(null)
    setTemplateForm({ ...EMPTY_TEMPLATE, template_type: type })
    setShowTemplateModal(true)
  }
  function openEditTemplate(tpl: any) {
    setEditingTemplate(tpl)
    setTemplateForm({
      name: tpl.name, template_type: tpl.template_type,
      font_family: tpl.font_family, font_weight: tpl.font_weight, font_size: tpl.font_size,
      header_text: tpl.header_text ?? '', footer_text: tpl.footer_text ?? '',
      show_logo: !!tpl.show_logo, show_vat_note: !!tpl.show_vat_note,
    })
    setShowTemplateModal(true)
  }
  async function saveTemplate() {
    if (!templateForm.name.trim()) return toast.error('Template name is required')
    setSavingTemplate(true)
    const payload = {
      name: templateForm.name.trim(), template_type: templateForm.template_type,
      font_family: templateForm.font_family, font_weight: templateForm.font_weight, font_size: templateForm.font_size,
      header_text: templateForm.header_text.trim() || undefined, footer_text: templateForm.footer_text.trim() || undefined,
      show_logo: templateForm.show_logo, show_vat_note: templateForm.show_vat_note,
    }
    try {
      if (editingTemplate) { await receiptTemplatesApi.update(editingTemplate.id, payload); toast.success('Template saved') }
      else { await receiptTemplatesApi.create(payload); toast.success('Template created') }
      setShowTemplateModal(false); loadTemplates()
    } catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to save template') }
    finally { setSavingTemplate(false) }
  }
  async function makeDefaultTemplate(tpl: any) {
    try { await receiptTemplatesApi.update(tpl.id, { is_default: true }); toast.success(`"${tpl.name}" is now the default`); loadTemplates() }
    catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to set default') }
  }
  async function deleteTemplate(tpl: any) {
    if (!confirm(`Delete the "${tpl.name}" template?`)) return
    try { await receiptTemplatesApi.remove(tpl.id); toast.success('Template deleted'); loadTemplates() }
    catch (e: any) { toast.error(e.response?.data?.error?.message ?? 'Failed to delete template') }
  }

  function set(k: string, v: string) { setS(p => ({ ...p, [k]: v })) }

  async function save() {
    setSaving(true)
    try {
      await authApi.updateSettings(s)
      syncClockFromSettings(s)
      if (s.supabase_url && (s.supabase_anon_key || s.supabase_service_key)) {
        setSupabaseCloudConfig({
          url: s.supabase_url,
          key: s.supabase_anon_key || s.supabase_service_key,
          enabled: s.supabase_auto_sync === 'true',
        })
      }
      loadSyncStatus()
      toast.success('Settings saved')
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Failed to save')
    } finally { setSaving(false) }
  }

  async function handleTestSupabase() {
    setSyncBusy('test')
    try {
      const res = await syncApi.test({
        supabase_url: s.supabase_url,
        supabase_key: s.supabase_service_key || s.supabase_anon_key,
      })
      const d = res.data.data
      toast.success(`Connected to Supabase! (${d.remote_businesses} business(es) found)`)
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? 'Supabase connection failed')
    } finally { setSyncBusy(null) }
  }

  async function handleRunSync(mode: 'push' | 'pull' | 'full') {
    setSyncBusy(mode)
    try {
      // Persist credentials first so backend uses latest inputs
      if (s.supabase_url && (s.supabase_anon_key || s.supabase_service_key)) {
        await authApi.updateSettings(s)
        setSupabaseCloudConfig({
          url: s.supabase_url,
          key: s.supabase_anon_key || s.supabase_service_key,
          enabled: s.supabase_auto_sync === 'true',
        })
      }
      if (mode === 'push') {
        const res = await syncApi.push()
        const d = res.data.data
        if (d.errors?.length) toast.error(`Push finished with ${d.errors.length} error(s): ${d.errors[0]}`)
        else toast.success(`Pushed ${d.total_rows.toLocaleString()} rows across ${d.tables_synced} tables to Supabase`)
      } else if (mode === 'pull') {
        const res = await syncApi.pull()
        const d = res.data.data
        if (d.errors?.length) toast.error(`Pull finished with ${d.errors.length} error(s): ${d.errors[0]}`)
        else toast.success(`Pulled ${d.total_rows.toLocaleString()} rows across ${d.tables_synced} tables from Supabase`)
      } else {
        const res = await syncApi.full()
        const d = res.data.data
        toast.success(`Full sync complete · Pushed ${d.push?.total_rows ?? 0} · Pulled ${d.pull?.total_rows ?? 0} rows`)
      }
      loadSyncStatus()
    } catch (e: any) {
      toast.error(e.response?.data?.error?.message ?? `Supabase ${mode} failed`)
    } finally { setSyncBusy(null) }
  }

  function applyCustomDateTime(val: string) {
    setCustomDateTimeInput(val)
    if (!val) return
    const target = new Date(val)
    if (Number.isNaN(target.getTime())) return
    const diffMin = Math.round((target.getTime() - Date.now()) / 60_000)
    setS(p => ({ ...p, clock_mode: 'custom', clock_offset_minutes: String(diffMin) }))
  }

  function resetClockToSystem() {
    setS(p => ({ ...p, clock_mode: 'system', clock_offset_minutes: '0', clock_timezone: 'system' }))
    setCustomDateTimeInput(toDateTimeLocalValue(new Date()))
  }

  async function handleCheckForUpdate() {
    setChecking(true); setUpdateInfo(null); setUpdateProgress(null)
    try {
      const info = await checkForUpdate()
      setUpdateInfo(info)
      if (info.license_error) {
        toast.error(info.license_error)
      } else if (!info.available) {
        toast.success(`You're on the latest version (v${info.current_version})`)
      }
    } catch (e: any) {
      toast.error(e.message ?? 'Update check failed')
    } finally { setChecking(false) }
  }

  async function handleInstallUpdate() {
    setConfirmUpdateModal(false)
    setInstalling(true)
    setUpdateProgress({ phase: 'checking', message: 'Verifying active SMEazy license...', downloaded: 0, total: null, percent: null })
    const unlisten = await listenUpdateStatus((ev) => setUpdateProgress(ev))
    try {
      await installUpdate()
      setUpdateProgress({ phase: 'relaunching', message: 'Update installed — restarting SMEazy POS...', downloaded: 100, total: 100, percent: 100 })
      toast.success('Update installed — restarting...')
      await relaunchApp()
    } catch (e: any) {
      toast.error(e.message ?? 'Update install failed')
      setUpdateProgress(null)
    } finally {
      unlisten()
      setInstalling(false)
    }
  }

  const darajaOn = s.daraja_enabled === 'true'

  if (loading) return <Layout><div className="flex justify-center pt-16"><Spinner size="lg" /></div></Layout>

  return (
    <Layout>
      <div className="mb-6">
        <h1 className="text-2xl font-bold flex items-center gap-2"><SettingsIcon className="w-6 h-6 text-brand-600" /> Settings</h1>
        <p className="text-slate-500 text-sm mt-0.5">Business configuration</p>
      </div>

      <div className="space-y-6 max-w-2xl">
        {/* License & Subscription — ALWAYS interactive even when DISCONNECTED */}
        <div id="license" className="card p-5 sm:p-6 space-y-4 border-2 border-slate-200">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="w-5 h-5 text-brand-600" />
              <h2 className="font-semibold text-lg">License &amp; Subscription</h2>
            </div>
            {licenseInfo && (
              <span
                className={clsx(
                  'text-xs font-bold px-3 py-1 rounded-full uppercase tracking-wide',
                  licenseInfo.status === 'ACTIVE' && 'bg-emerald-50 text-emerald-700 border border-emerald-200',
                  licenseInfo.status === 'EXPIRED_GRACE' && 'bg-amber-50 text-amber-800 border border-amber-300',
                  (licenseInfo.status === 'DISCONNECTED' || licenseInfo.status === 'SUSPENDED') && 'bg-rose-50 text-rose-700 border border-rose-300',
                  licenseInfo.status === 'UNLICENSED' && 'bg-slate-100 text-slate-700 border border-slate-300',
                )}
              >
                {licenseInfo.status === 'ACTIVE'
                  ? 'Active'
                  : licenseInfo.status === 'EXPIRED_GRACE'
                    ? 'Expired'
                    : licenseInfo.status === 'DISCONNECTED'
                      ? 'Disconnected'
                      : licenseInfo.status === 'SUSPENDED'
                        ? 'Suspended'
                        : 'Not Activated'}
              </span>
            )}
          </div>

          <p className="text-xs text-slate-500">
            Single-company annual license (unlimited authorized devices) issued by <strong>Structellect Industries — SMEazy Digital Solutions</strong>. Stored offline inside your company database.
          </p>

          {licenseInfo?.clock_rollback_warning && (
            <div className="rounded-xl bg-rose-50 border border-rose-300 text-rose-800 px-3.5 py-2.5 text-xs flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                <strong>System clock rollback detected.</strong> License validity is evaluated against the last recorded POS timestamp. Check your PC date and time settings.
              </span>
            </div>
          )}

          {licenseInfo?.status === 'ACTIVE' && licenseInfo.days_until_renewal <= 30 && licenseInfo.days_until_renewal >= 0 && (
            <div className="rounded-xl bg-amber-50 border border-amber-200 text-amber-900 px-3.5 py-2.5 text-xs">
              Renewal approaching: <strong>{licenseInfo.days_until_renewal} day{licenseInfo.days_until_renewal === 1 ? '' : 's'}</strong> remaining until{' '}
              <strong>{licenseInfo.renewal_date ? new Date(licenseInfo.renewal_date).toLocaleDateString() : '—'}</strong>. Renew early at{' '}
              <a href={licenseInfo.portal_url} target="_blank" rel="noreferrer" className="underline font-semibold">smeazy.structellect.co.ke</a> — early renewals add +12 calendar months without losing any days.
            </div>
          )}

          {licenseInfo?.status === 'EXPIRED_GRACE' && (
            <div className="rounded-xl bg-amber-50 border border-amber-300 text-amber-950 px-4 py-3 text-xs space-y-1">
              <p className="font-semibold">
                Grace Period Active — Disconnection in{' '}
                <span className="font-mono font-bold bg-amber-200/80 px-1.5 py-0.5 rounded">
                  {formatGraceCountdown(liveGraceSecs)}
                </span>
              </p>
              <p className="text-amber-800">
                Renew on your User Account at{' '}
                <a href={licenseInfo.portal_url} target="_blank" rel="noreferrer" className="underline font-semibold">smeazy.structellect.co.ke</a>{' '}
                or contact <a href={`mailto:${licenseInfo.support_email}`} className="underline font-semibold">{licenseInfo.support_email}</a>.
              </p>
            </div>
          )}

          {licenseInfo && !licenseInfo.is_legacy_unlicensed ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50 border border-slate-200 rounded-xl p-4 text-xs">
                <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-200">
                  <div>
                    <p className="text-slate-500">License Number</p>
                    <p className="font-mono font-bold text-sm text-slate-900 mt-0.5">
                      {revealLicenseKey && licenseInfo.license_number
                        ? licenseInfo.license_number
                        : licenseInfo.license_number_masked ?? '—'}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {licenseInfo.license_number && (
                      <button
                        type="button"
                        onClick={() => setRevealLicenseKey(v => !v)}
                        className="btn-secondary py-1 px-2.5 text-xs"
                      >
                        {revealLicenseKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        {revealLicenseKey ? 'Mask' : 'Reveal'}
                      </button>
                    )}
                    {(licenseInfo.license_number || licenseInfo.license_number_masked) && (
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(licenseInfo.license_number || licenseInfo.license_number_masked || '')
                          toast.success('License Number copied')
                        }}
                        className="btn-secondary py-1 px-2.5 text-xs"
                      >
                        <Copy className="w-3.5 h-3.5" /> Copy
                      </button>
                    )}
                  </div>
                </div>

                <div>
                  <p className="text-slate-500">Activation Date</p>
                  <p className="font-semibold text-slate-800 mt-0.5">
                    {licenseInfo.activation_date ? new Date(licenseInfo.activation_date).toLocaleString() : '—'}
                  </p>
                </div>
                <div>
                  <p className="text-slate-500">Renewal Date (+12 Months)</p>
                  <p className="font-semibold text-slate-800 mt-0.5">
                    {licenseInfo.renewal_date ? new Date(licenseInfo.renewal_date).toLocaleString() : '—'}
                    {licenseInfo.status === 'ACTIVE' && (
                      <span className="ml-1.5 text-emerald-700 font-medium">({licenseInfo.days_until_renewal}d left)</span>
                    )}
                  </p>
                </div>
                <div>
                  <p className="text-slate-500">Company Identifier</p>
                  <p className="font-mono text-slate-700 mt-0.5">{licenseInfo.anon_company_id ?? '—'}</p>
                </div>
                <div>
                  <p className="text-slate-500">Last Online Check</p>
                  <p className="text-slate-700 mt-0.5">
                    {licenseInfo.last_verified_at ? new Date(licenseInfo.last_verified_at).toLocaleString() : 'Offline only'}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={handleRefreshLicense}
                  disabled={licenseRefreshing}
                  className="btn-primary text-xs sm:text-sm"
                >
                  {licenseRefreshing ? <Spinner size="sm" /> : <RefreshCw className="w-4 h-4" />}
                  Check Renewal Status
                </button>
                <button
                  type="button"
                  onClick={() => setShowOfflineTokenModal(true)}
                  className="btn-secondary text-xs sm:text-sm"
                >
                  <KeyRound className="w-4 h-4" /> Apply Offline Renewal Code
                </button>
              </div>
            </>
          ) : (
            <form onSubmit={handleActivateLegacy} className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
              <p className="text-xs font-semibold text-slate-900">Activate Existing / Beta Install</p>
              <p className="text-xs text-slate-700">
                This existing company database does not have an activated License Number yet. Enter your serialized License Number from{' '}
                <strong>smeazy.structellect.co.ke</strong> (including admin-provisioned beta migration keys) to bind this company without losing any local data.
              </p>
              <div className="flex flex-wrap gap-2">
                <input
                  className="input font-mono flex-1 min-w-[220px]"
                  value={legacyKeyInput}
                  onChange={e => setLegacyKeyInput(e.target.value.toUpperCase())}
                  placeholder="SMZ-XXXX-XXXX-XXXX-XXXX"
                />
                <button type="submit" disabled={activatingLegacy} className="btn-primary text-xs sm:text-sm">
                  {activatingLegacy ? <Spinner size="sm" /> : 'Activate Existing Install'}
                </button>
              </div>
            </form>
          )}

          <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
            <a
              href={licenseInfo?.portal_url || 'https://smeazy.structellect.co.ke'}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-brand-600 hover:underline font-medium"
            >
              <ExternalLink className="w-3.5 h-3.5" /> smeazy.structellect.co.ke
            </a>
            <div className="flex items-center gap-2">
              <a
                href={`mailto:${licenseInfo?.support_email || 'support@structellect.co.ke'}`}
                className="inline-flex items-center gap-1 text-slate-600 hover:text-slate-900 font-medium"
              >
                <Mail className="w-3.5 h-3.5" /> {licenseInfo?.support_email || 'support@structellect.co.ke'}
              </a>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(licenseInfo?.support_email || 'support@structellect.co.ke')
                  toast.success('Support email copied')
                }}
                className="text-slate-400 hover:text-slate-700"
                title="Copy support email"
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {/* Remaining operational settings are greyed out & non-interactive while DISCONNECTED */}
        <div className={clsx('space-y-6', licenseLocked && 'grayscale opacity-50 pointer-events-none select-none')}>
        {/* Company Details & Logo (Onboarding details editor) */}
        <form onSubmit={saveCompanyProfile} id="company" className="card p-5 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Building2 className="w-5 h-5 text-brand-600" />
              <h2 className="font-semibold text-lg">Company Details &amp; Logo</h2>
            </div>
            <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-600">
              Sidebar · Receipts · Paired Devices
            </span>
          </div>
          <p className="text-xs text-slate-500">
            Update the business name, registration number, and company logo entered during onboarding. Changes apply immediately to receipts, the sidebar, and paired terminals.
          </p>

          <div className="flex flex-wrap items-center gap-4">
            <button
              type="button"
              disabled={!canEditCompany}
              onClick={() => logoInputRef.current?.click()}
              className="w-20 h-20 rounded-2xl border-2 border-dashed border-slate-300 hover:border-brand-500 disabled:opacity-60 flex items-center justify-center overflow-hidden bg-slate-50 shrink-0 transition-colors"
              title="Click to upload company logo"
            >
              {companyLogo ? (
                <img src={companyLogo} alt="Company logo" className="w-full h-full object-contain p-1" />
              ) : (
                <Upload className="w-6 h-6 text-slate-400" />
              )}
            </button>
            <div className="flex-1 min-w-[200px] space-y-1.5">
              <p className="text-sm font-medium text-slate-800">Company Logo</p>
              <p className="text-xs text-slate-500">PNG, JPG, or WebP under 500 KB. Printed on thermal receipts when enabled in your receipt template.</p>
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  disabled={!canEditCompany}
                  onClick={() => logoInputRef.current?.click()}
                  className="btn-secondary py-1.5 px-3 text-xs"
                >
                  <Upload className="w-3.5 h-3.5" /> {companyLogo ? 'Replace Logo' : 'Upload Logo'}
                </button>
                {companyLogo && (
                  <button
                    type="button"
                    disabled={!canEditCompany}
                    onClick={() => { setCompanyLogo(''); setLogoCleared(true) }}
                    className="btn-secondary py-1.5 px-3 text-xs text-red-600 hover:text-red-700"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Remove Logo
                  </button>
                )}
              </div>
              <input
                ref={logoInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/*"
                className="hidden"
                onChange={handleCompanyLogoChange}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="label">Business Name *</label>
              <input
                className="input"
                required
                disabled={!canEditCompany}
                value={companyName}
                onChange={e => setCompanyName(e.target.value)}
                placeholder="e.g. Cats on the Rocks"
              />
            </div>
            <div>
              <label className="label">Registration Number (Optional)</label>
              <input
                className="input"
                disabled={!canEditCompany}
                value={companyRegNo}
                onChange={e => setCompanyRegNo(e.target.value)}
                placeholder="e.g. P051234567X / PVT-XXXX"
              />
            </div>
          </div>

          <div className="flex items-center justify-end">
            <button
              type="submit"
              disabled={!canEditCompany || savingCompany}
              className="btn-primary py-2 px-4 text-sm flex items-center gap-2"
            >
              {savingCompany ? <Spinner size="sm" /> : <><Save className="w-4 h-4" /> Save Company Details</>}
            </button>
          </div>
        </form>

        {/* POS Clock & Time */}
        <div id="clock" className="card p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <div className="flex items-center gap-2">
              <Clock className="w-5 h-5 text-brand-600" />
              <h2 className="font-semibold text-lg">POS Clock &amp; Time</h2>
            </div>
            {(s.clock_mode === 'custom' || (s.clock_timezone && s.clock_timezone !== 'system')) && (
              <button type="button" onClick={resetClockToSystem} className="btn-secondary py-1.5 px-3 text-xs">
                <RotateCcw className="w-3.5 h-3.5" /> Match System Clock
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3">
              <p className="text-[11px] uppercase tracking-wide font-semibold text-slate-400">System Clock</p>
              <p className="font-mono font-bold text-slate-800 text-sm mt-1">
                {nowTick.toLocaleString('en-KE', { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: s.clock_24h !== 'true' })}
              </p>
            </div>
            <div className={clsx('rounded-xl border p-3', s.clock_mode === 'custom' ? 'bg-amber-50 border-amber-200' : 'bg-emerald-50 border-emerald-200')}>
              <p className="text-[11px] uppercase tracking-wide font-semibold text-slate-500">
                Active POS Clock {s.clock_mode === 'custom' ? '(Custom)' : '(Synced)'}
              </p>
              <p className="font-mono font-bold text-slate-900 text-sm mt-1">
                {formatPosDateTime(nowTick, { showSeconds: true }, {
                  mode: s.clock_mode === 'custom' ? 'custom' : 'system',
                  offsetMinutes: parseInt(s.clock_offset_minutes ?? '0', 10) || 0,
                  timezone: s.clock_timezone || 'system',
                  hour24: s.clock_24h === 'true',
                  setClockConfig: () => {},
                  syncFromSettings: () => {},
                  resetToSystem: () => {},
                })}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="label">Clock Source</label>
              <select
                className="input"
                value={s.clock_mode ?? 'system'}
                onChange={e => {
                  const next = e.target.value
                  set('clock_mode', next)
                  if (next === 'system') {
                    set('clock_offset_minutes', '0')
                    setCustomDateTimeInput(toDateTimeLocalValue(new Date()))
                  } else if (!customDateTimeInput) {
                    setCustomDateTimeInput(toDateTimeLocalValue(new Date()))
                  }
                }}
              >
                <option value="system">Match Device System Clock (Recommended)</option>
                <option value="custom">Custom POS Date &amp; Time</option>
              </select>
            </div>
            <div>
              <label className="label">Timezone</label>
              <select className="input" value={s.clock_timezone ?? 'system'} onChange={e => set('clock_timezone', e.target.value)}>
                {COMMON_TIMEZONES.map(tz => (
                  <option key={tz.value} value={tz.value}>{tz.label}</option>
                ))}
              </select>
            </div>
          </div>

          {s.clock_mode === 'custom' && (
            <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4 p-3.5 rounded-xl bg-amber-50/70 border border-amber-200">
              <div>
                <label className="label">Set POS Date &amp; Time</label>
                <input
                  type="datetime-local"
                  className="input"
                  value={customDateTimeInput}
                  onChange={e => applyCustomDateTime(e.target.value)}
                />
              </div>
              <div>
                <label className="label">Offset from System Clock (minutes)</label>
                <input
                  type="number"
                  className="input"
                  value={s.clock_offset_minutes ?? '0'}
                  onChange={e => {
                    const mins = parseInt(e.target.value || '0', 10) || 0
                    set('clock_offset_minutes', String(mins))
                    setCustomDateTimeInput(toDateTimeLocalValue(new Date(Date.now() + mins * 60_000)))
                  }}
                />
              </div>
            </div>
          )}

          <div className="mt-4 flex items-center justify-between">
            <label className="flex items-center gap-2 cursor-pointer text-sm text-slate-700">
              <input
                type="checkbox"
                className="w-4 h-4"
                checked={s.clock_24h === 'true'}
                onChange={e => set('clock_24h', e.target.checked ? 'true' : 'false')}
              />
              Use 24-hour clock format (e.g. 22:30 instead of 10:30 PM)
            </label>
          </div>
          <p className="text-xs text-slate-400 mt-2">
            Controls the live POS clock, receipt timestamps, kitchen order timers, and audit log display. Save Settings below to apply across all connected terminals.
          </p>
        </div>

        {/* VAT */}
        <div className="card p-6">
          <div className="flex items-center gap-2 mb-4">
            <Percent className="w-5 h-5 text-brand-600" />
            <h2 className="font-semibold text-lg">VAT</h2>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="label">VAT Rate (%)</label>
              <input type="number" className="input" value={s.vat_rate ?? '16'} onChange={e => set('vat_rate', e.target.value)} min="0" max="100" step="0.1" />
            </div>
            <div>
              <label className="label">Pricing</label>
              <select className="input" value={s.vat_inclusive ?? 'true'} onChange={e => set('vat_inclusive', e.target.value)}>
                <option value="true">Prices include VAT</option>
                <option value="false">Prices exclude VAT</option>
              </select>
            </div>
          </div>
          <p className="text-xs text-slate-400 mt-3">
            When prices include VAT, a KES 100 item is shown on the receipt as KES {(100 * (1 - (parseFloat(s.vat_rate ?? '16') / 100))).toFixed(0)} net + KES {(100 * (parseFloat(s.vat_rate ?? '16') / 100)).toFixed(0)} VAT.
          </p>
        </div>

        {/* M-Pesa Daraja (scaffold — activated in a later update) */}
        <div className="card p-6">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <Smartphone className="w-5 h-5 text-emerald-600" />
              <h2 className="font-semibold text-lg">M-Pesa Daraja (STK Push)</h2>
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <span className="text-sm text-slate-500">{darajaOn ? 'Enabled' : 'Disabled'}</span>
              <button type="button" onClick={() => set('daraja_enabled', darajaOn ? 'false' : 'true')}
                className={clsx('w-11 h-6 rounded-full transition-colors relative', darajaOn ? 'bg-emerald-500' : 'bg-slate-300')}>
                <span className={clsx('absolute top-0.5 w-5 h-5 bg-white rounded-full transition-all', darajaOn ? 'left-5.5' : 'left-0.5')} style={{ left: darajaOn ? '22px' : '2px' }} />
              </button>
            </label>
          </div>
          <p className="text-xs text-slate-500 mb-4">
            Connect an existing Paybill to accept M-Pesa via STK push at checkout. When disabled, cashiers enter the confirmation code manually (default).
          </p>
          <div className={clsx('grid grid-cols-1 sm:grid-cols-2 gap-4', !darajaOn && 'opacity-50 pointer-events-none')}>
            <div>
              <label className="label">Paybill / Shortcode</label>
              <input className="input" value={s.daraja_shortcode ?? ''} onChange={e => set('daraja_shortcode', e.target.value)} placeholder="e.g. 174379" />
            </div>
            <div>
              <label className="label">Environment</label>
              <select className="input" value={s.daraja_env ?? 'sandbox'} onChange={e => set('daraja_env', e.target.value)}>
                <option value="sandbox">Sandbox</option>
                <option value="production">Production</option>
              </select>
            </div>
            <div>
              <label className="label">Consumer Key</label>
              <input className="input" value={s.daraja_consumer_key ?? ''} onChange={e => set('daraja_consumer_key', e.target.value)} placeholder="Consumer key" />
            </div>
            <div>
              <label className="label">Consumer Secret</label>
              <input type="password" className="input" value={s.daraja_consumer_secret ?? ''} onChange={e => set('daraja_consumer_secret', e.target.value)} placeholder="Consumer secret" />
            </div>
            <div>
              <label className="label">Passkey</label>
              <input type="password" className="input" value={s.daraja_passkey ?? ''} onChange={e => set('daraja_passkey', e.target.value)} placeholder="STK passkey" />
            </div>
            <div>
              <label className="label">Callback URL</label>
              <input className="input" value={s.daraja_callback_url ?? ''} onChange={e => set('daraja_callback_url', e.target.value)} placeholder="https://your-callback" />
            </div>
          </div>
          <p className="text-xs text-amber-600 mt-3">Live STK push activates in an upcoming update. Configuration is saved now so it's ready to switch on.</p>
        </div>

        {/* Receipt Templates */}
        <div className="card p-6">
          <div className="flex items-center gap-2 mb-4">
            <Receipt className="w-5 h-5 text-brand-600" />
            <h2 className="font-semibold text-lg">Receipt Templates</h2>
          </div>
          <p className="text-xs text-slate-500 mb-4">
            Customize the font, header and footer of what prints at checkout. The <strong>Order Note</strong> is a separate,
            small internal ticket staff can print from an open order to track what's been sent to the kitchen — it never
            shows prices.
          </p>

          {templatesLoading ? <div className="flex justify-center py-8"><Spinner size="lg" /></div> : (
            <div className="space-y-5">
              {([['receipt', 'Customer Receipts', receiptTemplates], ['order_note', 'Order Notes', orderNoteTemplates]] as const).map(([type, label, list]) => (
                <div key={type}>
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="text-sm font-semibold text-slate-600">{label}</h3>
                    <button onClick={() => openNewTemplate(type)} className="flex items-center gap-1 text-brand-600 text-xs font-medium hover:underline">
                      <Plus className="w-3.5 h-3.5" /> New template
                    </button>
                  </div>
                  <div className="space-y-2">
                    {list.map((tpl: any) => (
                      <div key={tpl.id} className="flex items-center gap-3 border border-slate-200 rounded-xl px-4 py-2.5">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <p className="font-medium text-sm truncate">{tpl.name}</p>
                            {!!tpl.is_default && <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-brand-100 text-brand-700 shrink-0">DEFAULT</span>}
                          </div>
                          <p className="text-xs text-slate-400 capitalize">{tpl.font_family} · {tpl.font_weight} · {tpl.font_size}</p>
                        </div>
                        {!tpl.is_default && (
                          <button onClick={() => makeDefaultTemplate(tpl)} title="Make default" className="p-1.5 rounded hover:bg-amber-50 text-slate-400 hover:text-amber-500"><Star className="w-4 h-4" /></button>
                        )}
                        <button onClick={() => openEditTemplate(tpl)} title="Edit" className="p-1.5 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-700"><Edit2 className="w-4 h-4" /></button>
                        <button onClick={() => deleteTemplate(tpl)} title="Delete" className="p-1.5 rounded hover:bg-red-50 text-slate-400 hover:text-red-500"><Trash2 className="w-4 h-4" /></button>
                      </div>
                    ))}
                    {list.length === 0 && <p className="text-xs text-slate-400 py-2">No {label.toLowerCase()} yet.</p>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Supabase Cloud Sync (Full Database Mirror + Cross-Platform Remote Login) */}
        <div className="card p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-2">
              <Cloud className="w-5 h-5 text-cyan-600" />
              <h2 className="font-semibold text-lg">Supabase Cloud Database Sync</h2>
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <span className="text-xs font-medium text-slate-500">Auto-Sync {s.supabase_auto_sync === 'true' ? 'On' : 'Off'}</span>
              <button
                type="button"
                onClick={() => set('supabase_auto_sync', s.supabase_auto_sync === 'true' ? 'false' : 'true')}
                className={clsx('w-11 h-6 rounded-full transition-colors relative', s.supabase_auto_sync === 'true' ? 'bg-cyan-600' : 'bg-slate-300')}
              >
                <span className="absolute top-0.5 w-5 h-5 bg-white rounded-full transition-all" style={{ left: s.supabase_auto_sync === 'true' ? '22px' : '2px' }} />
              </button>
            </label>
          </div>
          <p className="text-xs text-slate-500 mb-4">
            Sync your entire SQLite database ({syncStatus?.tables_count ?? 34} tables: users, roles, orders, payments, refunds, inventory, stock takes, audit logs, and settings) to Supabase PostgreSQL so Executives on remote Windows or Android devices can sign in via the read-only <strong>Remote Executive Portal</strong> (in addition to local Wi-Fi pairing). Run <code className="bg-slate-100 px-1 py-0.5 rounded">supabase/full_schema.sql</code> in your Supabase SQL Editor first.
          </p>

          <div className="space-y-3">
            <div>
              <label className="label">Supabase Project URL</label>
              <input
                className="input"
                value={s.supabase_url ?? ''}
                onChange={e => set('supabase_url', e.target.value)}
                placeholder="https://your-project-ref.supabase.co"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="label">Anon / Publishable Key</label>
                <input
                  type="password"
                  className="input"
                  value={s.supabase_anon_key ?? ''}
                  onChange={e => set('supabase_anon_key', e.target.value)}
                  placeholder="eyJhbGciOi..."
                />
              </div>
              <div>
                <label className="label">Service Role Key (optional)</label>
                <input
                  type="password"
                  className="input"
                  value={s.supabase_service_key ?? ''}
                  onChange={e => set('supabase_service_key', e.target.value)}
                  placeholder="Optional — bypasses strict RLS"
                />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="label">Auto-Sync Interval (seconds)</label>
                <input
                  type="number"
                  min="15"
                  max="3600"
                  className="input"
                  value={s.supabase_sync_interval_secs ?? '60'}
                  onChange={e => set('supabase_sync_interval_secs', e.target.value)}
                />
              </div>
              <div className="flex flex-col justify-end">
                <button
                  type="button"
                  onClick={handleTestSupabase}
                  disabled={syncBusy !== null}
                  className="btn-secondary w-full"
                >
                  {syncBusy === 'test' ? <Spinner size="sm" /> : <CheckCircle2 className="w-4 h-4 text-cyan-600" />}
                  Test Supabase Connection
                </button>
              </div>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" onClick={() => handleRunSync('full')} disabled={syncBusy !== null} className="btn-primary bg-cyan-600 hover:bg-cyan-700 text-xs sm:text-sm">
              {syncBusy === 'full' ? <Spinner size="sm" /> : <RefreshCw className="w-4 h-4" />}
              Full Bidirectional Sync
            </button>
            <button type="button" onClick={() => handleRunSync('push')} disabled={syncBusy !== null} className="btn-secondary text-xs sm:text-sm">
              {syncBusy === 'push' ? <Spinner size="sm" /> : <UploadCloud className="w-4 h-4" />}
              Push Local → Cloud
            </button>
            <button type="button" onClick={() => handleRunSync('pull')} disabled={syncBusy !== null} className="btn-secondary text-xs sm:text-sm">
              {syncBusy === 'pull' ? <Spinner size="sm" /> : <DownloadCloud className="w-4 h-4" />}
              Pull Cloud → Local
            </button>
          </div>

          {syncStatus && (
            <div className="mt-4 rounded-xl bg-slate-50 border border-slate-200 p-3 text-xs text-slate-600 space-y-1">
              <div className="flex flex-wrap justify-between gap-2">
                <span>Last Push: <strong>{syncStatus.last_push_at ? formatPosDateTime(syncStatus.last_push_at) : 'Never'}</strong> ({syncStatus.last_push_rows ?? 0} rows)</span>
                <span>Last Pull: <strong>{syncStatus.last_pull_at ? formatPosDateTime(syncStatus.last_pull_at) : 'Never'}</strong> ({syncStatus.last_pull_rows ?? 0} rows)</span>
              </div>
              {syncStatus.last_error && (
                <p className="text-rose-600 font-medium">Last sync warning: {syncStatus.last_error}</p>
              )}
            </div>
          )}
        </div>

        {/* Connect other devices (Network Pairing) */}
        {(
          <div className="card p-6">
            <div className="flex items-center gap-2 mb-4">
              <Wifi className="w-5 h-5 text-brand-600" />
              <h2 className="font-semibold text-lg">Connect Other Devices</h2>
            </div>
            {getServerUrl() ? (
              <p className="text-sm text-slate-500">This device is paired with another server ({getServerUrl()}). Other devices should connect to that server.</p>
            ) : (
              <>
                <p className="text-sm text-slate-500 mb-3">
                  On a phone or tablet on the same Wi-Fi, open SMEazy POS, choose <b>Join Existing Business</b> and enter:
                </p>
                {serverInfo && serverInfo.addresses.length > 0 ? (
                  <div className="space-y-2">
                    {serverInfo.addresses.map(a => (
                      <div key={a} className="inline-block mr-2 px-4 py-2 rounded-lg bg-slate-100 font-mono text-lg tracking-wide select-all">{a}:{serverInfo.port}</div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-amber-600">Could not detect this PC's network address. Connect to Wi-Fi or Ethernet, or find it with <span className="font-mono">ipconfig</span> and use port {serverInfo?.port ?? '8000'}.</p>
                )}
                <p className="text-xs text-slate-400 mt-3">
                  If a device cannot connect, allow SMEazy POS through Windows Firewall on Private networks. Keep this PC on and the app open while other devices are working.
                </p>
              </>
            )}
          </div>
        )}

        {/* USB-Serial PN532 RFID Reader (Desktop CH340 115200 baud) */}
        {isDesktopTauriRuntime() && (
          <div id="rfid-reader" className="card p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-2">
                <Usb className="w-5 h-5 text-brand-600" />
                <h2 className="font-semibold text-lg">USB RFID Reader (PN532 Serial)</h2>
              </div>
              <span
                className={clsx(
                  'text-xs font-semibold px-2.5 py-1 rounded-full',
                  pn532Status?.connected
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-slate-100 text-slate-600 border border-slate-200',
                )}
              >
                {pn532Status?.connected
                  ? `Connected · ${pn532Status.port}`
                  : 'Not Connected'}
              </span>
            </div>
            <p className="text-xs text-slate-500 mb-4">
              Auto-detects the CH340 USB-Serial PN532 reader (<code className="bg-slate-100 px-1 py-0.5 rounded">VID:1A86 PID:7523</code>, <code className="bg-slate-100 px-1 py-0.5 rounded">115200</code> baud) for MIFARE Classic 1K &amp; NTAG 21x member cards. Leave override blank for automatic discovery, or enter a specific COM port (e.g. <code className="bg-slate-100 px-1 py-0.5 rounded">COM5</code>) if multiple serial devices are attached.
            </p>
            {pn532Status?.firmware && (
              <p className="text-xs text-emerald-700 font-mono mb-3">
                Detected hardware: {pn532Status.firmware} on {pn532Status.port}
              </p>
            )}
            {pn532Status && !pn532Status.connected && pn532Status.error && (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
                {pn532Status.error}
              </p>
            )}
            <div className="flex flex-wrap gap-2 items-end">
              <div className="flex-1 min-w-[200px]">
                <label className="label">Manual COM Port Override (optional)</label>
                <input
                  className="input font-mono"
                  value={pn532Override}
                  onChange={e => setPn532Override(e.target.value.toUpperCase())}
                  placeholder="Auto-detect CH340 (e.g. COM5)"
                />
              </div>
              <button
                type="button"
                disabled={pn532Checking}
                onClick={() => {
                  const clean = pn532Override.trim() || null
                  setPn532PortOverride(clean)
                  probePn532(clean)
                  toast.success(clean ? `PN532 port set to ${clean}` : 'Restored CH340 auto-detection')
                }}
                className="btn-secondary flex items-center gap-1.5"
              >
                {pn532Checking ? <Spinner size="sm" /> : <RefreshCw className="w-4 h-4" />}
                Apply &amp; Detect
              </button>
            </div>
            {pn532Status && pn532Status.available_ports.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {pn532Status.available_ports.map(p => (
                  <button
                    key={p.port_name}
                    type="button"
                    onClick={() => {
                      setPn532Override(p.port_name)
                      setPn532PortOverride(p.port_name)
                      probePn532(p.port_name)
                    }}
                    className={clsx(
                      'text-[11px] font-mono px-2.5 py-1 rounded-lg border transition-colors',
                      p.is_ch340
                        ? 'bg-emerald-50 border-emerald-300 text-emerald-800 hover:bg-emerald-100'
                        : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100',
                    )}
                  >
                    {p.port_name}{p.is_ch340 ? ' (CH340)' : ''}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Software Update (License-Gated Structellect Release Channel) */}
        <div className="card p-6">
          <div className="flex items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-2">
              <Download className="w-5 h-5 text-brand-600" />
              <h2 className="font-semibold text-lg">Software Update</h2>
            </div>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-slate-100 text-slate-700">
              Current: v{updateInfo?.current_version ?? '4.0.0'}
            </span>
          </div>
          {!isDesktopApp() ? (
            <p className="text-sm text-slate-500">
              In-app updates are available in the Windows desktop app. For Android updates, download the latest APK from your{' '}
              <a href="https://smeazy.structellect.co.ke/my-purchases/" target="_blank" rel="noopener noreferrer" className="text-brand-600 underline font-medium">
                My Purchases
              </a>{' '}
              portal.
            </p>
          ) : (
            <>
              <p className="text-xs text-slate-500 mb-4">
                Updates are delivered securely from <strong>smeazy.structellect.co.ke</strong> using your company&apos;s active license certificate and cryptographic signature verification. Your local SQLite database is safely saved and untouched across updates.
              </p>

              <div className="flex flex-wrap items-center gap-3">
                <button onClick={handleCheckForUpdate} disabled={checking || installing} className="btn-secondary flex items-center gap-2">
                  {checking ? <Spinner size="sm" /> : <RefreshCw className="w-4 h-4" />} Check for Updates
                </button>
                {updateInfo && !updateInfo.available && !updateInfo.license_error && (
                  <span className="flex items-center gap-1.5 text-sm text-emerald-600 font-medium">
                    <CheckCircle2 className="w-4 h-4" /> Up to date (v{updateInfo.current_version})
                  </span>
                )}
              </div>

              {updateInfo?.license_error && (
                <div className="mt-4 p-4 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 text-xs space-y-2">
                  <p className="font-semibold">{updateInfo.license_error}</p>
                  <a
                    href="https://smeazy.structellect.co.ke/my-purchases/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-bold text-amber-900 underline"
                  >
                    Open My Purchases &amp; Renew License
                  </a>
                </div>
              )}

              {updateInfo?.available && (
                <div className="mt-4 p-4 rounded-xl bg-brand-50 border border-brand-200 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-semibold text-sm text-brand-900">
                      SMEazy POS v{updateInfo.latest_version} is available (installed: v{updateInfo.current_version})
                    </p>
                    {updateInfo.file_size ? (
                      <span className="text-xs text-slate-600 font-mono">
                        {(updateInfo.file_size / (1024 * 1024)).toFixed(1)} MB
                      </span>
                    ) : null}
                  </div>
                  {updateInfo.notes && (
                    <p className="text-xs text-slate-700 whitespace-pre-wrap bg-white/70 p-3 rounded-lg border border-brand-100">
                      {updateInfo.notes}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {updateInfo.signed ? (
                      <button
                        onClick={() => setConfirmUpdateModal(true)}
                        disabled={installing}
                        className="btn-primary flex items-center gap-2"
                      >
                        {installing ? <Spinner size="sm" /> : <Download className="w-4 h-4" />} Update Now &amp; Restart
                      </button>
                    ) : (
                      <a
                        href={updateInfo.portal_url || 'https://smeazy.structellect.co.ke/smeazy-pos/downloads/'}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn-primary inline-flex items-center gap-2"
                      >
                        <Download className="w-4 h-4" /> Download Installer from Portal
                      </a>
                    )}
                  </div>
                </div>
              )}

              {updateProgress && (
                <div className="mt-4 p-4 rounded-xl bg-slate-900 text-white space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold">{updateProgress.message}</span>
                    {typeof updateProgress.percent === 'number' && (
                      <span className="font-mono text-brand-300">{updateProgress.percent}%</span>
                    )}
                  </div>
                  <div className="w-full h-2 rounded-full bg-slate-700 overflow-hidden">
                    <div
                      className="h-full bg-brand-400 transition-all duration-200"
                      style={{ width: `${typeof updateProgress.percent === 'number' ? updateProgress.percent : 25}%` }}
                    />
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Do not power off this terminal while the database is being saved and updated.
                  </p>
                </div>
              )}
            </>
          )}
        </div>

        {/* Confirm Safe Sidecar Shutdown & Update Modal */}
        {confirmUpdateModal && updateInfo?.available && (
          <div className="fixed inset-0 bg-black/55 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-2xl p-6 w-full max-w-md shadow-2xl space-y-4">
              <h3 className="font-bold text-lg text-slate-900">
                Install SMEazy POS v{updateInfo.latest_version}?
              </h3>
              <p className="text-sm text-slate-600">
                SMEazy POS will download and cryptographically verify the signed update, safely flush and close your local database service, install the new version, and relaunch automatically.
              </p>
              <p className="text-xs text-slate-500">
                All orders, inventory, staff records, and license data remain safely preserved in your app data folder.
              </p>
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={handleInstallUpdate}
                  className="btn-primary flex-1 flex items-center justify-center gap-2"
                >
                  <Download className="w-4 h-4" /> Update Now &amp; Restart
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmUpdateModal(false)}
                  className="btn-secondary"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}

        <button onClick={save} disabled={saving} className="btn-primary flex items-center gap-2">
          {saving ? <Spinner size="sm" /> : <><Save className="w-4 h-4" /> Save Settings</>}
        </button>
        </div>
      </div>

      {/* Offline Renewal Certificate Modal */}
      {showOfflineTokenModal && (
        <div className="fixed inset-0 bg-black bg-opacity-55 flex items-center justify-center z-50 p-4">
          <form onSubmit={handleApplyOfflineToken} className="bg-white rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between">
              <h2 className="font-bold text-lg flex items-center gap-2">
                <KeyRound className="w-5 h-5 text-brand-600" /> Apply Offline Renewal Code
              </h2>
              <button type="button" onClick={() => setShowOfflineTokenModal(false)} className="p-1 rounded hover:bg-slate-100">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <p className="text-xs text-slate-600 leading-relaxed">
                For air-gapped or offline POS venues: sign in to your account at <strong>smeazy.structellect.co.ke</strong>, open <strong>My Licenses → Offline Token</strong>, and paste the signed <code className="bg-slate-100 px-1 py-0.5 rounded">SMZCERT1...</code> string below. Verified cryptographically offline via Ed25519.
              </p>
              <textarea
                className="input font-mono text-xs min-h-[120px]"
                value={offlineTokenInput}
                onChange={e => setOfflineTokenInput(e.target.value)}
                placeholder="SMZCERT1.eyJhY3RpdmF0ZWRfYXQi..."
                required
                autoFocus
              />
            </div>
            <div className="p-5 border-t border-slate-100 flex gap-2 justify-end">
              <button type="button" onClick={() => setShowOfflineTokenModal(false)} className="btn-secondary">Cancel</button>
              <button type="submit" disabled={licenseRefreshing} className="btn-primary">
                {licenseRefreshing ? <Spinner size="sm" /> : 'Verify & Apply Renewal'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Receipt template editor modal */}
      {showTemplateModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="p-6 border-b border-slate-100 flex items-center justify-between">
              <h2 className="font-bold text-xl">{editingTemplate ? 'Edit Template' : `New ${templateForm.template_type === 'receipt' ? 'Receipt' : 'Order Note'} Template`}</h2>
              <button onClick={() => setShowTemplateModal(false)} className="p-1 rounded hover:bg-slate-100"><X className="w-5 h-5" /></button>
            </div>
            <div className="p-6 space-y-4">
              <div>
                <label className="label">Template name *</label>
                <input className="input" value={templateForm.name} onChange={e => setTemplateForm(p => ({ ...p, name: e.target.value }))} placeholder="e.g. Compact receipt" autoFocus />
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="label">Font</label>
                  <select className="input" value={templateForm.font_family} onChange={e => setTemplateForm(p => ({ ...p, font_family: e.target.value }))}>
                    <option value="mono">Monospace</option>
                    <option value="sans">Sans-serif</option>
                    <option value="serif">Serif</option>
                  </select>
                </div>
                <div>
                  <label className="label">Weight</label>
                  <select className="input" value={templateForm.font_weight} onChange={e => setTemplateForm(p => ({ ...p, font_weight: e.target.value }))}>
                    <option value="normal">Normal</option>
                    <option value="medium">Medium</option>
                    <option value="bold">Bold</option>
                  </select>
                </div>
                <div>
                  <label className="label">Size</label>
                  <select className="input" value={templateForm.font_size} onChange={e => setTemplateForm(p => ({ ...p, font_size: e.target.value }))}>
                    <option value="xs">Extra small</option>
                    <option value="sm">Small</option>
                    <option value="base">Normal</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="label">Header text</label>
                <textarea className="input min-h-[60px] resize-none" value={templateForm.header_text} onChange={e => setTemplateForm(p => ({ ...p, header_text: e.target.value }))} placeholder="Shown below your business name/logo — e.g. address, tagline" />
              </div>
              <div>
                <label className="label">Footer text</label>
                <textarea className="input min-h-[60px] resize-none" value={templateForm.footer_text} onChange={e => setTemplateForm(p => ({ ...p, footer_text: e.target.value }))} placeholder="Shown at the bottom of the ticket — e.g. a thank-you note" />
              </div>
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <input type="checkbox" checked={templateForm.show_logo} onChange={e => setTemplateForm(p => ({ ...p, show_logo: e.target.checked }))} className="w-4 h-4" />
                Show business logo
              </label>
              {templateForm.template_type === 'receipt' && (
                <label className="flex items-center gap-2 cursor-pointer text-sm">
                  <input type="checkbox" checked={templateForm.show_vat_note} onChange={e => setTemplateForm(p => ({ ...p, show_vat_note: e.target.checked }))} className="w-4 h-4" />
                  Show "Price inclusive of VAT" note
                </label>
              )}
            </div>
            <div className="p-6 border-t border-slate-100 flex gap-3">
              <button className="btn-primary flex-1" onClick={saveTemplate} disabled={savingTemplate}>
                {savingTemplate ? <Spinner size="sm" /> : (editingTemplate ? 'Save Changes' : 'Create Template')}
              </button>
              <button className="btn-secondary" onClick={() => setShowTemplateModal(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </Layout>
  )
}
