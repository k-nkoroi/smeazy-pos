import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Clock,
  CreditCard,
  Download,
  LogIn,
  LogOut,
  Nfc,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Usb,
  UserCheck,
  Users,
  X,
} from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import { apiErrorMessage, shiftsApi, staffRfidApi } from '../../lib/api'
import {
  cancelNfcOperation,
  detectNfcCapabilities,
  getPn532PortOverride,
  getPn532ReaderStatus,
  isDesktopTauriRuntime,
  provisionMifareCardBlock4,
  readMemberCard,
  type Pn532ReaderStatus,
} from '../../lib/membersBridge'
import { saveBlob } from '../../lib/download'
import { formatPosDateTime, getPosTodayIso } from '../../lib/clock'
import { ROLE_LABELS } from '../../lib/permissions'
import { Spinner } from '../shared/Spinner'

export interface StaffOption {
  user_id: string
  username: string
  full_name?: string
  roles?: string[]
  role_type: string
  department?: string
  is_active: boolean
  rfid_uid?: string | null
  rfid_chip_type?: string | null
  on_shift?: boolean
}

export interface StaffShiftRecord {
  id: string
  user_id: string
  staff_name: string
  role_type: string
  department?: string | null
  rfid_tag_id?: string | null
  rfid_uid?: string | null
  clock_in_at: string
  clock_out_at?: string | null
  duration_minutes?: number | null
  clock_in_method: string
  clock_out_method?: string | null
  status: string
  notes?: string | null
}

export interface StaffShiftSummary {
  user_id: string
  staff_name: string
  role_type: string
  department?: string | null
  shifts_count: number
  open_shifts_count: number
  total_minutes: number
  total_hours: number
  on_shift: boolean
}

export interface StaffRfidTag {
  id: string
  user_id: string
  staff_name: string
  username: string
  role_type: string
  department?: string | null
  card_uid: string
  chip_type: string
  has_block4_token: boolean
  label?: string | null
  status: string
  provisioned_at: string
  revoked_at?: string | null
  last_tapped_at?: string | null
  on_shift: boolean
}

function formatDurationMinutes(mins?: number | null): string {
  const m = Math.max(0, Math.floor(mins ?? 0))
  const h = Math.floor(m / 60)
  const r = m % 60
  return h > 0 ? `${h}h ${r}m` : `${r}m`
}

function elapsedMinutesSince(iso: string, nowMs: number): number {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 0
  return Math.max(0, Math.floor((nowMs - t) / 60_000))
}

export function StaffShiftsPanel({
  mode,
  staff,
  initialStaffUserId,
  onStaffChanged,
}: {
  mode: 'shifts' | 'rfid'
  staff: StaffOption[]
  initialStaffUserId?: string | null
  onStaffChanged: () => void
}) {
  const [shifts, setShifts] = useState<StaffShiftRecord[]>([])
  const [activeShifts, setActiveShifts] = useState<StaffShiftRecord[]>([])
  const [summary, setSummary] = useState<StaffShiftSummary[]>([])
  const [totalHours, setTotalHours] = useState(0)
  const [tags, setTags] = useState<StaffRfidTag[]>([])
  const [loading, setLoading] = useState(true)
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Filters
  const [statusFilter, setStatusFilter] = useState<string>('')
  const [userFilter, setUserFilter] = useState<string>('')
  const [startDate, setStartDate] = useState<string>('')
  const [endDate, setEndDate] = useState<string>('')
  const [exporting, setExporting] = useState(false)

  // Reader status
  const [pn532Status, setPn532Status] = useState<Pn532ReaderStatus | null>(null)
  const [probingReader, setProbingReader] = useState(false)
  const isDesktop = isDesktopTauriRuntime()
  const nfcCaps = detectNfcCapabilities()

  // Live RFID Clock-In/Out state
  const [scanningTap, setScanningTap] = useState(false)
  const [manualTapUid, setManualTapUid] = useState('')
  const [manualTapToken, setManualTapToken] = useState('')
  const [submittingTap, setSubmittingTap] = useState(false)
  const [lastTapBanner, setLastTapBanner] = useState<{
    action: 'clock_in' | 'clock_out'
    message: string
    staffName: string
    at: string
  } | null>(null)
  const scanAbortRef = useRef<AbortController | null>(null)

  // Manual manager clock-in modal
  const [showManualModal, setShowManualModal] = useState(false)
  const [manualUserId, setManualUserId] = useState('')
  const [manualNotes, setManualNotes] = useState('')
  const [savingManual, setSavingManual] = useState(false)

  // RFID Badge Provisioning state
  const [provUserId, setProvUserId] = useState<string>(initialStaffUserId ?? '')
  const [provUid, setProvUid] = useState('')
  const [provChipType, setProvChipType] = useState<string>('MIFARE_CLASSIC_1K')
  const [provLabel, setProvLabel] = useState('')
  const [scanningCard, setScanningCard] = useState(false)
  const [provisioning, setProvisioning] = useState(false)
  const [provStepMsg, setProvStepMsg] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  useEffect(() => {
    if (initialStaffUserId) {
      setProvUserId(initialStaffUserId)
    } else if (!provUserId && staff.length > 0) {
      const firstActive = staff.find(s => s.is_active)
      if (firstActive) setProvUserId(firstActive.user_id)
    }
  }, [initialStaffUserId, staff, provUserId])

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    return () => {
      scanAbortRef.current?.abort()
      cancelNfcOperation()
    }
  }, [])

  const probeReader = useCallback(async () => {
    if (!isDesktop) return
    setProbingReader(true)
    try {
      const st = await getPn532ReaderStatus(getPn532PortOverride())
      setPn532Status(st)
    } catch {
      setPn532Status(null)
    } finally {
      setProbingReader(false)
    }
  }, [isDesktop])

  const loadData = useCallback(async () => {
    setLoading(true)
    try {
      const [shiftsRes, tagsRes] = await Promise.all([
        shiftsApi
          .list({
            status: statusFilter || undefined,
            user_id: userFilter || undefined,
            start_date: startDate || undefined,
            end_date: endDate || undefined,
            limit: 300,
          })
          .catch(() => null),
        staffRfidApi.listTags().catch(() => null),
      ])
      if (shiftsRes?.data?.data) {
        const d = shiftsRes.data.data
        setShifts(d.shifts ?? [])
        setActiveShifts(d.active_shifts ?? [])
        setSummary(d.summary_by_staff ?? [])
        setTotalHours(Number(d.total_hours ?? 0))
      }
      if (tagsRes?.data?.data) {
        setTags(tagsRes.data.data ?? [])
      }
    } finally {
      setLoading(false)
    }
  }, [statusFilter, userFilter, startDate, endDate])

  useEffect(() => {
    loadData()
    probeReader()
  }, [loadData, probeReader])

  const hardwareReady = isDesktop
    ? Boolean(pn532Status?.connected)
    : Boolean(nfcCaps.supported && nfcCaps.enabled)

  const hardwareLabel = isDesktop
    ? pn532Status?.connected
      ? `USB PN532 Ready (${pn532Status.port})`
      : 'USB PN532 Not Detected'
    : nfcCaps.supported && nfcCaps.enabled
      ? 'Android NFC Ready'
      : 'Manual / Desktop Browser Mode'

  async function handleRfidTapScan() {
    scanAbortRef.current?.abort()
    const ac = new AbortController()
    scanAbortRef.current = ac
    setScanningTap(true)
    try {
      const read = await readMemberCard({ timeoutMs: 25_000, signal: ac.signal })
      setSubmittingTap(true)
      const res = await shiftsApi.rfidTap({
        card_uid: read.uid,
        block4_token_hex: read.block4TokenHex ?? undefined,
        chip_type: read.chipType,
      })
      const d = res.data.data
      setLastTapBanner({
        action: d.action,
        message: d.message,
        staffName: d.staff_name,
        at: new Date().toISOString(),
      })
      toast.success(d.message)
      loadData()
      onStaffChanged()
    } catch (err: any) {
      if (err?.message?.toLowerCase().includes('cancel')) return
      toast.error(apiErrorMessage(err, err?.message ?? 'RFID shift tap failed'))
    } finally {
      setScanningTap(false)
      setSubmittingTap(false)
    }
  }

  function cancelActiveScan() {
    scanAbortRef.current?.abort()
    cancelNfcOperation()
    setScanningTap(false)
    setScanningCard(false)
  }

  async function handleManualUidTap(e: React.FormEvent) {
    e.preventDefault()
    if (!manualTapUid.trim()) return toast.error('Enter RFID card UID')
    setSubmittingTap(true)
    try {
      const res = await shiftsApi.rfidTap({
        card_uid: manualTapUid.trim(),
        block4_token_hex: manualTapToken.trim() || undefined,
      })
      const d = res.data.data
      setLastTapBanner({
        action: d.action,
        message: d.message,
        staffName: d.staff_name,
        at: new Date().toISOString(),
      })
      setManualTapUid('')
      setManualTapToken('')
      toast.success(d.message)
      loadData()
      onStaffChanged()
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Shift tap failed'))
    } finally {
      setSubmittingTap(false)
    }
  }

  async function handleManualClockIn() {
    if (!manualUserId) return toast.error('Select a staff member')
    setSavingManual(true)
    try {
      await shiftsApi.manualClockIn({
        user_id: manualUserId,
        notes: manualNotes.trim() || undefined,
      })
      toast.success('Staff member clocked in')
      setShowManualModal(false)
      setManualNotes('')
      loadData()
      onStaffChanged()
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Failed to clock in staff member'))
    } finally {
      setSavingManual(false)
    }
  }

  async function handleManualClockOut(shift: StaffShiftRecord) {
    try {
      await shiftsApi.manualClockOut(shift.id, 'Clocked out by manager')
      toast.success(`${shift.staff_name} clocked out`)
      loadData()
      onStaffChanged()
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Failed to clock out'))
    }
  }

  async function handleExportCsv() {
    setExporting(true)
    try {
      const res = await shiftsApi.exportCsv({
        status: statusFilter || undefined,
        user_id: userFilter || undefined,
        start_date: startDate || undefined,
        end_date: endDate || undefined,
      })
      const filename = `smeazy-staff-shifts-${startDate || getPosTodayIso()}.csv`
      const ok = await saveBlob(filename, res.data)
      if (ok) toast.success('Shift timesheet exported (CSV)')
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Failed to export timesheet'))
    } finally {
      setExporting(false)
    }
  }

  // ── RFID Badge Provisioning ───────────────────────────────────────────────

  async function handleScanBadgeForProvision() {
    scanAbortRef.current?.abort()
    const ac = new AbortController()
    scanAbortRef.current = ac
    setScanningCard(true)
    setProvStepMsg('Hold the RFID card or keyfob steady on the reader...')
    try {
      const read = await readMemberCard({ timeoutMs: 25_000, signal: ac.signal })
      setProvUid(read.uid)
      setProvChipType(read.chipType || 'MIFARE_CLASSIC_1K')
      setProvStepMsg(`Detected ${read.chipType || 'MIFARE_CLASSIC_1K'} card · UID ${read.uid}`)
      toast.success(`Card UID ${read.uid} detected`)
    } catch (err: any) {
      if (!err?.message?.toLowerCase().includes('cancel')) {
        toast.error(err?.message ?? 'Failed to read RFID card')
      }
      setProvStepMsg(null)
    } finally {
      setScanningCard(false)
    }
  }

  async function handleProvisionStaffBadge() {
    if (!provUserId) return toast.error('Select a staff member')
    if (!provUid.trim()) return toast.error('Scan an RFID card or enter its UID first')
    setProvisioning(true)
    setProvStepMsg('Generating cryptographic badge token...')
    try {
      const prepRes = await staffRfidApi.prepare(provUserId, {
        card_uid: provUid.trim(),
        chip_type: provChipType,
      })
      const prep = prepRes.data.data
      let tokenToBind: string | undefined = undefined

      if (prep.chip_type === 'MIFARE_CLASSIC_1K') {
        if (!hardwareReady) {
          throw new Error(
            'MIFARE Classic 1K provisioning requires a connected USB PN532 reader or Android NFC. Switch card type to UID-Only if binding without Block 4 write.',
          )
        }
        setProvStepMsg('Hold the MIFARE Classic 1K badge steady on the reader to write & verify Block 4...')
        const writeRes = await provisionMifareCardBlock4(
          {
            chipType: 'MIFARE_CLASSIC_1K',
            expectedUid: prep.card_uid,
            sector: 1,
            block: 4,
            tokenHex: prep.token_hex,
          },
          { timeoutMs: 30_000 },
        )
        if (!writeRes.ok || !writeRes.verified) {
          throw new Error('Block 4 read-back verification failed. Keep the card steady and retry.')
        }
        tokenToBind = prep.token_hex
      }

      setProvStepMsg('Saving badge binding offline to local database...')
      await staffRfidApi.bind(provUserId, {
        card_uid: prep.card_uid,
        chip_type: prep.chip_type,
        token_hex: tokenToBind,
        label: provLabel.trim() || undefined,
      })

      toast.success(`RFID badge ${prep.card_uid} provisioned for ${prep.staff_name}`)
      setProvUid('')
      setProvLabel('')
      setProvStepMsg(null)
      loadData()
      onStaffChanged()
    } catch (err: any) {
      const msg = apiErrorMessage(err, err?.message ?? 'Failed to provision RFID badge')
      toast.error(msg)
      setProvStepMsg(null)
    } finally {
      setProvisioning(false)
    }
  }

  async function handleRevokeTag(tag: StaffRfidTag) {
    if (!window.confirm(`Revoke RFID badge ${tag.card_uid} assigned to ${tag.staff_name}?`)) return
    setRevokingId(tag.id)
    try {
      await staffRfidApi.revoke(tag.id)
      toast.success(`Badge ${tag.card_uid} revoked`)
      loadData()
      onStaffChanged()
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Failed to revoke badge'))
    } finally {
      setRevokingId(null)
    }
  }

  const activeStaffOptions = staff.filter(s => s.is_active)

  if (mode === 'rfid') {
    const activeTags = tags.filter(t => t.status === 'ACTIVE')
    const revokedTags = tags.filter(t => t.status !== 'ACTIVE')

    return (
      <div className="space-y-6">
        {/* Hardware Status & Provision Form */}
        <div className="grid grid-cols-1 lg:grid-cols-5 gap-5">
          <div className="lg:col-span-3 card p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CreditCard className="w-5 h-5 text-brand-600" />
                <h2 className="font-semibold text-lg">Provision Staff RFID Badge</h2>
              </div>
              <div className="flex items-center gap-2">
                <span
                  className={clsx(
                    'inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-full border',
                    hardwareReady
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : 'bg-amber-50 text-amber-700 border-amber-200',
                  )}
                >
                  {isDesktop ? <Usb className="w-3.5 h-3.5" /> : <Nfc className="w-3.5 h-3.5" />}
                  {hardwareLabel}
                </span>
                {isDesktop && (
                  <button
                    type="button"
                    onClick={probeReader}
                    disabled={probingReader}
                    className="btn-secondary p-1.5"
                    title="Re-detect USB PN532 reader"
                  >
                    <RefreshCw className={clsx('w-3.5 h-3.5', probingReader && 'animate-spin')} />
                  </button>
                )}
              </div>
            </div>

            <p className="text-xs text-slate-500">
              Works 100% offline using your existing USB-Serial PN532 reader or Android built-in NFC. For MIFARE Classic 1K cards, a unique 16-byte token is written &amp; read-back verified on Sector 1 Block 4 and stored strictly as a salted SHA-256 hash.
            </p>

            <div>
              <label className="label">Staff Member *</label>
              <select
                className="input"
                value={provUserId}
                onChange={e => setProvUserId(e.target.value)}
              >
                <option value="">Select staff member...</option>
                {activeStaffOptions.map(s => (
                  <option key={s.user_id} value={s.user_id}>
                    {s.full_name || s.username} ({ROLE_LABELS[s.role_type] ?? s.role_type})
                    {s.rfid_uid ? ` · Current badge: ${s.rfid_uid}` : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-wrap gap-2">
              {!scanningCard ? (
                <button
                  type="button"
                  onClick={handleScanBadgeForProvision}
                  disabled={provisioning || !hardwareReady}
                  className="btn-secondary flex items-center gap-2"
                >
                  <Nfc className="w-4 h-4 text-brand-600" />
                  Step 1: Tap Card on Reader to Detect UID
                </button>
              ) : (
                <button
                  type="button"
                  onClick={cancelActiveScan}
                  className="btn-secondary text-rose-600 border-rose-200 flex items-center gap-2"
                >
                  <X className="w-4 h-4" /> Cancel Scan
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="label">Card UID (Hex) *</label>
                <input
                  className="input font-mono uppercase"
                  value={provUid}
                  onChange={e => setProvUid(e.target.value.toUpperCase())}
                  placeholder="e.g. 665A893B"
                />
              </div>
              <div>
                <label className="label">Card Hardware Type</label>
                <select
                  className="input"
                  value={provChipType}
                  onChange={e => setProvChipType(e.target.value)}
                >
                  <option value="MIFARE_CLASSIC_1K">MIFARE Classic 1K (Block 4 Token — Recommended)</option>
                  <option value="NTAG213">NTAG 213 (UID Binding)</option>
                  <option value="NTAG215">NTAG 215 (UID Binding)</option>
                  <option value="NTAG216">NTAG 216 (UID Binding)</option>
                  <option value="RFID_UID">UID-Only Keyfob / Badge</option>
                </select>
              </div>
            </div>

            <div>
              <label className="label">Badge Label (Optional)</label>
              <input
                className="input"
                value={provLabel}
                onChange={e => setProvLabel(e.target.value)}
                placeholder="e.g. Bar Shift Badge #1"
              />
            </div>

            {provStepMsg && (
              <div className="p-3 rounded-xl bg-brand-50 border border-brand-200 text-brand-800 text-xs flex items-center gap-2">
                <Spinner size="sm" />
                <span>{provStepMsg}</span>
              </div>
            )}

            <button
              type="button"
              onClick={handleProvisionStaffBadge}
              disabled={provisioning || scanningCard || !provUserId || !provUid.trim()}
              className="btn-primary w-full flex items-center justify-center gap-2 py-2.5"
            >
              {provisioning ? <Spinner size="sm" /> : <ShieldCheck className="w-4 h-4" />}
              {provChipType === 'MIFARE_CLASSIC_1K'
                ? 'Step 2: Write Block 4 Token & Provision Staff Badge'
                : 'Step 2: Bind RFID Badge to Staff Member'}
            </button>
          </div>

          <div className="lg:col-span-2 card p-6 space-y-3 bg-slate-50/70">
            <h3 className="font-semibold text-base flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-600" />
              Badge Security &amp; Usage
            </h3>
            <ul className="text-xs text-slate-600 space-y-2 list-disc pl-4">
              <li>Each staff member holds <strong>one active RFID badge</strong> at a time; issuing a new badge automatically revokes any previous lost badge.</li>
              <li>A single RFID UID cannot be assigned to two staff members simultaneously.</li>
              <li>For <strong>MIFARE Classic 1K</strong> cards, Block 0 and Sector Trailers are never written, preventing accidental card bricking.</li>
              <li>Staff can tap in or out either on the <strong>Shifts &amp; Attendance</strong> tab or directly from the <strong>Login Screen</strong> without signing in.</li>
              <li>A built-in <strong>15-second anti-double-tap guard</strong> prevents accidental instant clock-outs.</li>
            </ul>
          </div>
        </div>

        {/* Active & Revoked Badges List */}
        <div className="card overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
            <h3 className="font-semibold text-sm">
              Provisioned Badges ({activeTags.length} active{revokedTags.length > 0 ? ` · ${revokedTags.length} revoked` : ''})
            </h3>
            <button onClick={loadData} className="btn-secondary p-1.5" title="Refresh">
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
          {loading ? (
            <div className="flex justify-center py-10"><Spinner /></div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-100 bg-slate-50 text-left text-xs font-semibold text-slate-500 uppercase">
                    <th className="px-4 py-2.5">Staff Member</th>
                    <th className="px-4 py-2.5">Card UID</th>
                    <th className="px-4 py-2.5">Chip &amp; Security</th>
                    <th className="px-4 py-2.5">Last Tap</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {tags.map(t => (
                    <tr key={t.id} className={clsx('hover:bg-slate-50', t.status !== 'ACTIVE' && 'opacity-55')}>
                      <td className="px-4 py-3">
                        <p className="font-medium flex items-center gap-2">
                          {t.staff_name}
                          {t.on_shift && t.status === 'ACTIVE' && (
                            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-700">
                              ON SHIFT
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-slate-400">
                          {ROLE_LABELS[t.role_type] ?? t.role_type}
                          {t.department ? ` · ${t.department}` : ''}
                          {t.label ? ` · ${t.label}` : ''}
                        </p>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs font-semibold text-slate-700">
                        {t.card_uid}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <span className="font-medium text-slate-700">{t.chip_type}</span>
                        {t.has_block4_token && (
                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-semibold">
                            Block 4 Hash
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-500">
                        {t.last_tapped_at ? formatPosDateTime(t.last_tapped_at) : 'Never'}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={clsx(
                            'px-2 py-0.5 rounded-full text-xs font-medium',
                            t.status === 'ACTIVE'
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-slate-200 text-slate-600',
                          )}
                        >
                          {t.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {t.status === 'ACTIVE' ? (
                          <button
                            type="button"
                            disabled={revokingId === t.id}
                            onClick={() => handleRevokeTag(t)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium text-rose-600 hover:bg-rose-50 border border-rose-200"
                          >
                            <Trash2 className="w-3.5 h-3.5" /> Revoke
                          </button>
                        ) : (
                          <span className="text-xs text-slate-400">Revoked</span>
                        )}
                      </td>
                    </tr>
                  ))}
                  {tags.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-12 text-center text-slate-400">
                        No staff RFID badges provisioned yet. Tap a blank MIFARE Classic 1K or NTAG card above to issue the first badge.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    )
  }

  // ── SHIFTS & ATTENDANCE VIEW ──────────────────────────────────────────────
  return (
    <div className="space-y-6">
      {/* Top Grid: RFID Clock Station + Currently On Shift */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-5">
        {/* RFID Tap Station */}
        <div className="lg:col-span-2 card p-6 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Nfc className="w-5 h-5 text-brand-600" />
              <h2 className="font-semibold text-lg">RFID Clock-In / Out</h2>
            </div>
            <span
              className={clsx(
                'text-[11px] font-semibold px-2 py-0.5 rounded-full border',
                hardwareReady
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-slate-100 text-slate-600 border-slate-200',
              )}
            >
              {hardwareLabel}
            </span>
          </div>

          {!scanningTap ? (
            <button
              type="button"
              onClick={handleRfidTapScan}
              disabled={submittingTap || !hardwareReady}
              className="w-full py-5 px-4 rounded-2xl border-2 border-dashed border-brand-400 bg-brand-50/70 hover:bg-brand-100/70 text-brand-800 font-semibold flex flex-col items-center justify-center gap-2 transition-colors disabled:opacity-50"
            >
              <Nfc className="w-8 h-8 text-brand-600" />
              <span>Tap Staff RFID Badge to Clock In / Out</span>
              <span className="text-xs font-normal text-brand-600">
                Automatically clocks IN if off-shift, or clocks OUT if on-shift
              </span>
            </button>
          ) : (
            <div className="w-full py-5 px-4 rounded-2xl border-2 border-brand-500 bg-brand-600 text-white flex flex-col items-center justify-center gap-2.5">
              <Spinner size="md" />
              <p className="font-semibold text-sm">Waiting for RFID badge tap...</p>
              <button
                type="button"
                onClick={cancelActiveScan}
                className="px-3 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-xs font-medium"
              >
                Cancel
              </button>
            </div>
          )}

          {lastTapBanner && (
            <div
              className={clsx(
                'p-3.5 rounded-xl border text-sm flex items-start gap-2.5',
                lastTapBanner.action === 'clock_in'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : 'bg-indigo-50 border-indigo-200 text-indigo-900',
              )}
            >
              {lastTapBanner.action === 'clock_in' ? (
                <LogIn className="w-4 h-4 mt-0.5 shrink-0 text-emerald-600" />
              ) : (
                <LogOut className="w-4 h-4 mt-0.5 shrink-0 text-indigo-600" />
              )}
              <div className="min-w-0">
                <p className="font-semibold">{lastTapBanner.message}</p>
                <p className="text-xs opacity-75 mt-0.5">{formatPosDateTime(lastTapBanner.at)}</p>
              </div>
            </div>
          )}

          {/* Quick Manual UID / Manager Fallback */}
          <form onSubmit={handleManualUidTap} className="pt-3 border-t border-slate-100 space-y-2">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              Manual UID Tap Fallback
            </p>
            <div className="flex gap-2">
              <input
                className="input font-mono text-xs uppercase flex-1"
                value={manualTapUid}
                onChange={e => setManualTapUid(e.target.value.toUpperCase())}
                placeholder="Card UID (e.g. 665A893B)"
              />
              <button
                type="submit"
                disabled={submittingTap || !manualTapUid.trim()}
                className="btn-secondary text-xs px-3"
              >
                Tap
              </button>
            </div>
            <input
              className="input font-mono text-xs uppercase"
              value={manualTapToken}
              onChange={e => setManualTapToken(e.target.value.toUpperCase())}
              placeholder="Optional Block 4 Hex Token (if M1 badge)"
            />
          </form>

          <button
            type="button"
            onClick={() => {
              const firstOff = activeStaffOptions.find(
                s => !activeShifts.some(sh => sh.user_id === s.user_id),
              )
              setManualUserId(firstOff?.user_id ?? activeStaffOptions[0]?.user_id ?? '')
              setShowManualModal(true)
            }}
            className="btn-secondary w-full text-xs flex items-center justify-center gap-1.5"
          >
            <UserCheck className="w-3.5 h-3.5" /> Manager Manual Clock-In (No Badge)
          </button>
        </div>

        {/* Live On-Shift Board */}
        <div className="lg:col-span-3 card p-6 flex flex-col">
          <div className="flex items-center justify-between gap-2 mb-4">
            <div className="flex items-center gap-2">
              <Users className="w-5 h-5 text-emerald-600" />
              <h2 className="font-semibold text-lg">Currently On Shift</h2>
              <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-700">
                {activeShifts.length}
              </span>
            </div>
            <button onClick={loadData} className="btn-secondary p-1.5" title="Refresh shifts">
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>

          {activeShifts.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center py-10 text-center text-slate-400">
              <Clock className="w-10 h-10 mb-2 opacity-40" />
              <p className="text-sm font-medium text-slate-500">No staff currently clocked in</p>
              <p className="text-xs mt-1">Have staff tap their provisioned RFID badge to start a shift.</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {activeShifts.map(sh => {
                const elapsed = elapsedMinutesSince(sh.clock_in_at, nowMs)
                return (
                  <div
                    key={sh.id}
                    className="p-3.5 rounded-xl border border-emerald-200 bg-emerald-50/40 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="font-semibold text-sm text-slate-900 truncate">{sh.staff_name}</p>
                      <p className="text-xs text-slate-500 truncate">
                        {ROLE_LABELS[sh.role_type] ?? sh.role_type}
                        {sh.department ? ` · ${sh.department}` : ''}
                      </p>
                      <p className="text-[11px] text-emerald-700 font-medium mt-1">
                        In {formatPosDateTime(sh.clock_in_at)} · {formatDurationMinutes(elapsed)} elapsed
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleManualClockOut(sh)}
                      className="shrink-0 px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:border-rose-300 hover:text-rose-600 text-xs font-semibold flex items-center gap-1"
                    >
                      <LogOut className="w-3.5 h-3.5" /> Out
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* Hours Summary by Staff */}
      {summary.length > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {summary.slice(0, 8).map(row => (
            <div key={row.user_id} className="card p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="font-semibold text-sm truncate">{row.staff_name}</p>
                {row.on_shift && (
                  <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" title="Currently on shift" />
                )}
              </div>
              <p className="text-2xl font-bold text-brand-700 mt-1">{row.total_hours.toFixed(1)}h</p>
              <p className="text-xs text-slate-400">
                {row.shifts_count} shift{row.shifts_count !== 1 ? 's' : ''} · {ROLE_LABELS[row.role_type] ?? row.role_type}
              </p>
            </div>
          ))}
        </div>
      )}

      {/* Shift History Table + Filters + Export */}
      <div className="card overflow-hidden">
        <div className="p-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-semibold text-sm">
              Shift Attendance History ({shifts.length} records · {totalHours.toFixed(1)} hrs total)
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              className="input text-xs py-1.5 w-32"
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value)}
            >
              <option value="">All Status</option>
              <option value="open">On Shift (Open)</option>
              <option value="closed">Completed</option>
            </select>
            <select
              className="input text-xs py-1.5 w-40"
              value={userFilter}
              onChange={e => setUserFilter(e.target.value)}
            >
              <option value="">All Staff</option>
              {staff.map(s => (
                <option key={s.user_id} value={s.user_id}>
                  {s.full_name || s.username}
                </option>
              ))}
            </select>
            <input
              type="date"
              className="input text-xs py-1.5 w-36"
              value={startDate}
              onChange={e => setStartDate(e.target.value)}
              title="From date"
            />
            <input
              type="date"
              className="input text-xs py-1.5 w-36"
              value={endDate}
              onChange={e => setEndDate(e.target.value)}
              title="To date"
            />
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={exporting}
              className="btn-secondary text-xs flex items-center gap-1.5 py-1.5"
            >
              {exporting ? <Spinner size="sm" /> : <Download className="w-3.5 h-3.5" />}
              Export CSV
            </button>
          </div>
        </div>

        {loading ? (
          <div className="flex justify-center py-10"><Spinner /></div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50 text-left text-xs font-semibold text-slate-500 uppercase">
                  <th className="px-4 py-2.5">Staff Member</th>
                  <th className="px-4 py-2.5">Clock In</th>
                  <th className="px-4 py-2.5">Clock Out</th>
                  <th className="px-4 py-2.5">Duration</th>
                  <th className="px-4 py-2.5">Method / Tag</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {shifts.map(sh => {
                  const mins =
                    sh.status === 'open'
                      ? elapsedMinutesSince(sh.clock_in_at, nowMs)
                      : sh.duration_minutes ?? 0
                  return (
                    <tr key={sh.id} className="hover:bg-slate-50">
                      <td className="px-4 py-3">
                        <p className="font-medium">{sh.staff_name}</p>
                        <p className="text-xs text-slate-400">
                          {ROLE_LABELS[sh.role_type] ?? sh.role_type}
                          {sh.department ? ` · ${sh.department}` : ''}
                        </p>
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-700">
                        {formatPosDateTime(sh.clock_in_at)}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-500">
                        {sh.clock_out_at ? formatPosDateTime(sh.clock_out_at) : '—'}
                      </td>
                      <td className="px-4 py-3 font-semibold text-xs text-slate-800">
                        {formatDurationMinutes(mins)}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-medium">
                          {sh.clock_in_method === 'rfid' ? 'RFID' : 'Manual'}
                        </span>
                        {sh.rfid_uid && (
                          <span className="ml-1.5 font-mono text-[11px] text-slate-400">
                            {sh.rfid_uid}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={clsx(
                            'px-2 py-0.5 rounded-full text-xs font-medium',
                            sh.status === 'open'
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-slate-100 text-slate-600',
                          )}
                        >
                          {sh.status === 'open' ? 'On Shift' : 'Completed'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {sh.status === 'open' && (
                          <button
                            type="button"
                            onClick={() => handleManualClockOut(sh)}
                            className="text-xs font-medium text-rose-600 hover:underline"
                          >
                            Clock Out
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
                {shifts.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-12 text-center text-slate-400">
                      No shift records match the selected filters.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Manager Manual Clock-In Modal */}
      {showManualModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md p-6 space-y-4">
            <h3 className="font-bold text-lg">Manager Manual Clock-In</h3>
            <div>
              <label className="label">Staff Member *</label>
              <select
                className="input"
                value={manualUserId}
                onChange={e => setManualUserId(e.target.value)}
              >
                <option value="">Select staff member...</option>
                {activeStaffOptions.map(s => (
                  <option key={s.user_id} value={s.user_id}>
                    {s.full_name || s.username} ({ROLE_LABELS[s.role_type] ?? s.role_type})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">Notes (Optional)</label>
              <input
                className="input"
                value={manualNotes}
                onChange={e => setManualNotes(e.target.value)}
                placeholder="e.g. Forgot badge at home"
              />
            </div>
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={handleManualClockIn}
                disabled={savingManual}
                className="btn-primary flex-1"
              >
                {savingManual ? <Spinner size="sm" /> : 'Clock In Now'}
              </button>
              <button
                type="button"
                onClick={() => setShowManualModal(false)}
                className="btn-secondary"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
