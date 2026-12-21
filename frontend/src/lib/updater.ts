// License-gated software updater bridge (src-tauri/src/lib.rs).
// Authenticates automatically via the local company's signed SMZCERT1 certificate
// against https://smeazy.structellect.co.ke/wp-json/smeazy-licensing/v1/updates/*
// and coordinates safe WAL-checkpointed sidecar shutdown before NSIS installation.

const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
const isDemo = import.meta.env.VITE_DEMO_MODE === 'true'

export interface UpdateInfo {
  available: boolean
  current_version: string
  latest_version?: string | null
  notes?: string | null
  pub_date?: string | null
  file_size?: number | null
  signed?: boolean
  portal_url?: string | null
  license_error?: string | null
}

export interface UpdateProgressEvent {
  phase: 'checking' | 'downloading' | 'verifying' | 'shutting_down' | 'installing' | 'relaunching' | string
  message: string
  downloaded: number
  total?: number | null
  percent?: number | null
}

export async function checkForUpdate(): Promise<UpdateInfo> {
  if (isDemo) {
    return {
      available: false,
      current_version: '4.0.0',
      latest_version: '4.0.0',
      notes: 'You are running the latest SMEazy POS v4.0.0 release (Interactive Live Demo).',
      signed: true,
      portal_url: 'https://smeazy.structellect.co.ke/smeazy-pos/downloads/',
      license_error: null,
    }
  }
  if (!isTauri) throw new Error('Updates are only available in the installed desktop app')
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<UpdateInfo>('check_for_update')
}

export async function installUpdate(): Promise<void> {
  if (isDemo) return
  if (!isTauri) throw new Error('Updates are only available in the installed desktop app')
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('install_update')
}

export async function listenUpdateStatus(
  cb: (ev: UpdateProgressEvent) => void,
): Promise<() => void> {
  if (isDemo || !isTauri) return () => {}
  const { listen } = await import('@tauri-apps/api/event')
  const unlisten = await listen<UpdateProgressEvent>('update-status', (event) => {
    if (event.payload) cb(event.payload)
  })
  return unlisten
}

export async function relaunchApp(): Promise<void> {
  if (isDemo || !isTauri) return
  const { relaunch } = await import('@tauri-apps/plugin-process')
  await relaunch()
}

export function isDesktopApp(): boolean {
  return isTauri || isDemo
}
