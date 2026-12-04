import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Clock } from 'lucide-react'
import clsx from 'clsx'
import { useClockStore, getPosNow, formatPosTime, formatPosDate } from '../../lib/clock'
import { useAuthStore } from '../../hooks/useAuth'
import { can } from '../../lib/permissions'

interface PosClockProps {
  compact?: boolean
  showDate?: boolean
  className?: string
}

export function PosClock({ compact = false, showDate = true, className }: PosClockProps) {
  const navigate = useNavigate()
  const roles = useAuthStore(s => s.user?.roles)
  const clockState = useClockStore()
  const [now, setNow] = useState(() => getPosNow(clockState))

  useEffect(() => {
    setNow(getPosNow(clockState))
    const timer = setInterval(() => {
      setNow(getPosNow(useClockStore.getState()))
    }, 1000)
    return () => clearInterval(timer)
  }, [clockState.mode, clockState.offsetMinutes, clockState.timezone, clockState.hour24])

  const isCustom = clockState.mode === 'custom' && clockState.offsetMinutes !== 0
  const canEditSettings = can(roles, 'settings')

  const timeText = formatPosTime(now, !compact, clockState)
  const dateText = showDate && !compact ? formatPosDate(now, 'short', clockState) : null

  const content = (
    <>
      <Clock className={clsx('w-3.5 h-3.5 shrink-0', isCustom ? 'text-amber-400' : 'text-emerald-400')} />
      <span className="font-mono font-semibold tabular-nums whitespace-nowrap">{timeText}</span>
      {dateText && <span className="hidden md:inline text-slate-400 text-[11px] whitespace-nowrap">· {dateText}</span>}
      {isCustom && (
        <span className="hidden sm:inline px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/30">
          CUSTOM
        </span>
      )}
    </>
  )

  const baseCls = clsx(
    'inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border transition-colors',
    isCustom
      ? 'bg-amber-950/50 border-amber-700/60 text-amber-100'
      : 'bg-slate-800/80 border-slate-700 text-slate-100',
    canEditSettings && 'hover:border-brand-500 cursor-pointer',
    className
  )

  if (canEditSettings) {
    return (
      <button
        type="button"
        onClick={() => navigate('/settings#clock')}
        title={isCustom ? `POS Clock (custom offset: ${clockState.offsetMinutes > 0 ? '+' : ''}${clockState.offsetMinutes} min) — click to adjust in Settings` : 'POS Clock (synced with system clock) — click to configure in Settings'}
        className={baseCls}
      >
        {content}
      </button>
    )
  }

  return (
    <div
      title={isCustom ? 'POS Clock (custom offset configured in Settings)' : 'POS Clock (synced with system clock)'}
      className={baseCls}
    >
      {content}
    </div>
  )
}
