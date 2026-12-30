// Cross-environment file download & Android-safe CSV picker helpers (v4.4.0).
// - On Desktop Tauri: uses native Save Dialog + FS writeTextFile.
// - On Android Tauri / Mobile WebView: tries Tauri dialog/fs, then gracefully falls back to
//   Web Share API (File share sheet) or Blob anchor download so CSV exports never silently fail.
// - CSV file picking uses permissive accept rules on Android WebView because Android SAF often
//   maps .csv files to text/comma-separated-values, application/vnd.ms-excel, text/plain, or
//   application/octet-stream (which causes accept=".csv" to grey them out).

const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
const isAndroidUa =
  typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '')

/** Permissive accept attribute for <input type="file"> that never greys out CSVs on Android. */
export const CSV_FILE_ACCEPT = isAndroidUa
  ? '*/*'
  : '.csv,text/csv,text/comma-separated-values,application/csv,application/vnd.ms-excel,text/plain'

/** Client-side validation for a chosen CSV file (guards against accidentally selecting images/PDFs when accept="*/*" is used on Android). */
export async function readAndValidateCsvFile(file: File): Promise<string> {
  const name = (file.name || '').trim()
  const lower = name.toLowerCase()
  const blockedExts = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', '.zip', '.apk', '.exe', '.mp4', '.mp3']
  if (blockedExts.some(ext => lower.endsWith(ext))) {
    throw new Error(`"${name}" is not a CSV file. Please select a .csv spreadsheet file.`)
  }
  const text = await file.text()
  const cleaned = text.replace(/^\uFEFF/, '').trim()
  if (!cleaned) {
    throw new Error('The selected CSV file is empty.')
  }
  // Detect binary NUL bytes
  if (cleaned.includes('\u0000')) {
    throw new Error(`"${name || 'Selected file'}" appears to be binary, not a valid UTF-8 CSV file.`)
  }
  const firstLine = cleaned.split(/\r?\n/)[0] || ''
  if (!firstLine.includes(',') && !lower.endsWith('.csv') && !lower.endsWith('.txt')) {
    throw new Error('Invalid CSV format: header row must contain comma-separated columns.')
  }
  return text
}

/** Save text content (CSV, JSON, etc.) across Desktop Tauri, Android WebView, and Web browsers. */
export async function saveTextFile(filename: string, content: string, mime = 'text/csv;charset=utf-8') {
  // 1. Desktop Tauri native save dialog (skip native desktop dialog crash paths on Android if unavailable)
  if (isTauri && !isAndroidUa) {
    try {
      const { save } = await import('@tauri-apps/plugin-dialog')
      const { writeTextFile } = await import('@tauri-apps/plugin-fs')
      const ext = filename.split('.').pop() || 'csv'
      const path = await save({
        defaultPath: filename,
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      })
      if (!path) return false // user cancelled
      await writeTextFile(path, content)
      return true
    } catch (e) {
      console.warn('Tauri desktop save failed, falling back to browser download', e)
    }
  }

  // 2. On Android Tauri: try native Tauri dialog/fs first, then Web Share file sheet, then Blob download
  if (isTauri && isAndroidUa) {
    try {
      const { save } = await import('@tauri-apps/plugin-dialog')
      const { writeTextFile } = await import('@tauri-apps/plugin-fs')
      const path = await save({ defaultPath: filename })
      if (path) {
        await writeTextFile(path, content)
        return true
      }
    } catch (e) {
      console.warn('Android Tauri dialog save unavailable, trying share/blob fallback', e)
    }

    try {
      const file = new File([content], filename, { type: mime })
      if (typeof navigator !== 'undefined' && typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename })
        return true
      }
    } catch (e: any) {
      if (e?.name === 'AbortError') return false
      console.warn('Web Share fallback unavailable, using blob anchor download', e)
    }
  }

  // 3. Universal Blob download fallback
  try {
    const blob = new Blob([content], { type: mime })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    setTimeout(() => {
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
    }, 1500)
    return true
  } catch (e) {
    console.error('File download failed', e)
    return false
  }
}

/** Save a Blob (already-fetched binary/text) to a file. */
export async function saveBlob(filename: string, blob: Blob) {
  const text = await blob.text()
  return saveTextFile(filename, text, blob.type || 'text/csv;charset=utf-8')
}
