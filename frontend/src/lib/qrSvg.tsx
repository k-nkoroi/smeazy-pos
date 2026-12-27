/**
 * Zero-dependency ISO/IEC 18004 QR Code SVG Component (Byte Mode, Error Correction Level L,
 * Versions 1–10 supporting up to 271 UTF-8 bytes — ideal for KRA eTIMS receipt verification URLs).
 * Renders crisp black-on-white thermal-printer-safe SVG with a 4-module quiet zone.
 */
import { useMemo } from 'react'

// (totalCodewords, ecCodewordsPerBlock, group1Blocks, group1Data, group2Blocks, group2Data) for EC Level L
const VERSION_SPEC: Record<number, [number, number, number, number, number, number]> = {
  1:  [26,  7, 1, 19, 0, 0],
  2:  [44,  10, 1, 34, 0, 0],
  3:  [70,  15, 1, 55, 0, 0],
  4:  [100, 20, 1, 80, 0, 0],
  5:  [134, 26, 1, 108, 0, 0],
  6:  [172, 18, 2, 68, 0, 0],
  7:  [196, 20, 2, 78, 0, 0],
  8:  [242, 24, 2, 97, 0, 0],
  9:  [292, 30, 2, 116, 0, 0],
  10: [346, 18, 2, 68, 2, 69],
}

const ALIGN_POS: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
}

const VERSION_INFO_BITS: Record<number, number> = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
}

// GF(256) tables (primitive polynomial 0x11D)
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], factor)
    }
    poly = next
  }
  return poly
}

function rsComputeEc(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen)
  const rem = new Uint8Array(ecLen)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1]
    rem[ecLen - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor)
      }
    }
  }
  return rem
}

function formatBitsLevelL(mask: number): number {
  // EC Level L = 01 (2 bits) + mask (3 bits)
  const data = (0b01 << 3) | (mask & 0b111)
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function pickVersion(byteLen: number): number | null {
  for (let v = 1; v <= 10; v++) {
    const [, , g1b, g1d, g2b, g2d] = VERSION_SPEC[v]
    const totalDataBytes = g1b * g1d + g2b * g2d
    const countBits = v <= 9 ? 8 : 16
    const overheadBits = 4 + countBits
    const capacityBytes = Math.floor((totalDataBytes * 8 - overheadBits) / 8)
    if (byteLen <= capacityBytes) return v
  }
  return null
}

function buildCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [, ecLen, g1b, g1d, g2b, g2d] = VERSION_SPEC[version]
  const totalDataBytes = g1b * g1d + g2b * g2d
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1)
  }
  // Byte mode indicator (0100) + byte length + UTF-8 bytes
  pushBits(0b0100, 4)
  pushBits(bytes.length, version <= 9 ? 8 : 16)
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8)

  const maxBits = totalDataBytes * 8
  const terminator = Math.min(4, maxBits - bits.length)
  for (let i = 0; i < terminator; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const data = new Uint8Array(totalDataBytes)
  for (let i = 0; i < bits.length / 8; i++) {
    let b = 0
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j]
    data[i] = b
  }
  let padIdx = 0
  const padBytes = [0xec, 0x11]
  for (let i = bits.length / 8; i < totalDataBytes; i++) {
    data[i] = padBytes[padIdx++ & 1]
  }

  // Split into RS blocks & interleave
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (let i = 0; i < g1b; i++) {
    const blk = data.slice(offset, offset + g1d)
    offset += g1d
    dataBlocks.push(blk)
    ecBlocks.push(rsComputeEc(blk, ecLen))
  }
  for (let i = 0; i < g2b; i++) {
    const blk = data.slice(offset, offset + g2d)
    offset += g2d
    dataBlocks.push(blk)
    ecBlocks.push(rsComputeEc(blk, ecLen))
  }

  const out: number[] = []
  const maxDataLen = Math.max(g1d, g2d)
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i])
    }
  }
  for (let i = 0; i < ecLen; i++) {
    for (const ec of ecBlocks) out.push(ec[i])
  }
  return new Uint8Array(out)
}

function encodeQrMatrix(text: string): boolean[][] | null {
  const bytes = new TextEncoder().encode(text)
  const version = pickVersion(bytes.length)
  if (!version) return null

  const size = version * 4 + 17
  const modules: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false))
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false))

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r][c] = dark
      isFunc[r][c] = true
    }
  }

  // Finder patterns + separators
  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr
        const c = c0 + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4))
        setFunc(r, c, dark)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  // Alignment patterns
  const align = ALIGN_POS[version]
  for (const ar of align) {
    for (const ac of align) {
      if (
        (ar <= 8 && ac <= 8) ||
        (ar <= 8 && ac >= size - 9) ||
        (ar >= size - 9 && ac <= 8)
      ) {
        continue
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc))
          setFunc(ar + dr, ac + dc, dist === 0 || dist === 2)
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false)
      setFunc(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, false)
  for (let i = 0; i < 7; i++) setFunc(size - 1 - i, 8, false)
  setFunc(size - 8, 8, true)

  // Version info for v >= 7
  const vBits = VERSION_INFO_BITS[version]
  if (vBits !== undefined) {
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunc(a, b, bit)
      setFunc(b, a, bit)
    }
  }

  // Place data + EC bits in zigzag upward/downward columns
  const codewords = buildCodewords(bytes, version)
  let bitIdx = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j++) {
        const c = right - j
        if (!isFunc[r][c]) {
          let dark = false
          if (bitIdx < totalBits) {
            dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0
          }
          modules[r][c] = dark
          bitIdx++
        }
      }
    }
  }

  // Apply mask 0 ((r + c) % 2 === 0) — deterministic & clean for all URLs, then write format info
  const mask = 0
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunc[r][c] && (r + c) % 2 === 0) {
        modules[r][c] = !modules[r][c]
      }
    }
  }

  const fmt = formatBitsLevelL(mask)
  for (let i = 0; i <= 5; i++) modules[8][i] = ((fmt >>> i) & 1) !== 0
  modules[8][7] = ((fmt >>> 6) & 1) !== 0
  modules[8][8] = ((fmt >>> 7) & 1) !== 0
  modules[7][8] = ((fmt >>> 8) & 1) !== 0
  for (let i = 9; i < 15; i++) modules[14 - i][8] = ((fmt >>> i) & 1) !== 0

  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = ((fmt >>> i) & 1) !== 0
  for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = ((fmt >>> i) & 1) !== 0
  modules[size - 8][8] = true

  return modules
}

export function QrCodeSvg({
  value,
  size = 112,
  className = '',
}: {
  value: string
  size?: number
  className?: string
}) {
  const matrix = useMemo(() => encodeQrMatrix(value), [value])
  if (!matrix) {
    return (
      <div className="text-[10px] font-mono break-all border border-black p-1.5 text-black">
        {value}
      </div>
    )
  }
  const n = matrix.length
  const quiet = 4
  const total = n + quiet * 2
  const rects: string[] = []
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) {
        rects.push(`M${c + quiet},${r + quiet}h1v1h-1z`)
      }
    }
  }
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${total} ${total}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      role="img"
      aria-label="QR Code"
      className={className}
      style={{ background: '#ffffff', display: 'block', margin: '0 auto' }}
    >
      <rect width={total} height={total} fill="#ffffff" />
      <path d={rects.join('')} fill="#000000" />
    </svg>
  )
}
