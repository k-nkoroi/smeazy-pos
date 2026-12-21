#!/usr/bin/env node
/**
 * Zero-dependency POSIX forward-slash ZIP packager for HostAfrica / Linux WordPress uploads.
 *
 * Unlike Windows PowerShell `Compress-Archive` (which emits `\` separators that break Linux WP
 * plugin/theme unzippers), this script builds compliant DEFLATE ZIP archives using strictly `/`
 * path separators on Windows, macOS, and Linux.
 *
 * Outputs into `licensing-engine/dist/`:
 *   1. smeazy-licensing-engine.zip         (WordPress Plugin 1 — v1.1.0)
 *   2. smeazy-digital-catalog.zip          (WordPress Plugin 2 — v1.1.0)
 *   3. saaslauncher-structellect-child.zip (Zero-Custom-CSS SaasLauncher Child Theme)
 *   4. smeazy-pos-live-demo.zip            (Real SMEazy POS v4.0.0 Static React Live Demo)
 *   5. structellect-saaslauncher-import.xml (Ready-to-import WXR 1.2 WordPress Content & Menu)
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

// Standard IEEE 802.3 CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function walkFiles(dir, baseRel = '') {
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.name === '.DS_Store' || ent.name === 'Thumbs.db' || ent.name === 'node_modules') {
      continue;
    }
    const abs = path.join(dir, ent.name);
    const rel = baseRel ? `${baseRel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      results.push(...walkFiles(abs, rel));
    } else if (ent.isFile()) {
      results.push({ abs, rel });
    }
  }
  return results;
}

/**
 * Create a POSIX forward-slash ZIP archive from an array of `{ name, data }` entries.
 * @param {Array<{ name: string, data: Buffer }>} entries
 * @returns {Buffer}
 */
export function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Fixed DOS timestamp (2026-12-21 12:00:00) for deterministic builds
  const dosTime = (12 << 11) | (0 << 5) | 0;
  const dosDate = ((2026 - 1980) << 9) | (12 << 5) | 21;

  for (const entry of entries) {
    const posixName = entry.name.replace(/\\/g, '/');
    const nameBuf = Buffer.from(posixName, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw);

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed 2.0
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // version made by UNIX 2.0
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file permissions 0644
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function packageDir(srcDir, outZipPath, rootPrefix = '') {
  const files = walkFiles(srcDir);
  const entries = files.map((f) => ({
    name: rootPrefix ? `${rootPrefix}/${f.rel}` : f.rel,
    data: fs.readFileSync(f.abs),
  }));
  const buf = buildZipBuffer(entries);
  fs.mkdirSync(path.dirname(outZipPath), { recursive: true });
  fs.writeFileSync(outZipPath, buf);
  return { count: entries.length, bytes: buf.length, outZipPath };
}

function main() {
  fs.mkdirSync(DIST, { recursive: true });

  const WORKSPACE_ROOT = path.resolve(ROOT, '..');
  const DEMO_DIST_DIR = path.join(WORKSPACE_ROOT, 'frontend', 'dist-demo');
  const WXR_SRC = path.join(ROOT, 'wp-import', 'structellect-saaslauncher-import.xml');
  const WXR_DEST = path.join(DIST, 'structellect-saaslauncher-import.xml');

  const targets = [
    {
      label: 'Plugin 1 (SMEazy Licensing Engine v1.1.0)',
      src: path.join(ROOT, 'wp-plugins', 'smeazy-licensing-engine'),
      out: path.join(DIST, 'smeazy-licensing-engine.zip'),
      prefix: 'smeazy-licensing-engine',
    },
    {
      label: 'Plugin 2 (SMEazy Digital Catalog v1.1.0)',
      src: path.join(ROOT, 'wp-plugins', 'smeazy-digital-catalog'),
      out: path.join(DIST, 'smeazy-digital-catalog.zip'),
      prefix: 'smeazy-digital-catalog',
    },
    {
      label: 'SaasLauncher Child Theme (Structellect Industries)',
      src: path.join(ROOT, 'wp-themes', 'saaslauncher-structellect-child'),
      out: path.join(DIST, 'saaslauncher-structellect-child.zip'),
      prefix: 'saaslauncher-structellect-child',
    },
  ];

  if (fs.existsSync(DEMO_DIST_DIR)) {
    targets.push({
      label: 'Live React Demo Bundle (SMEazy POS v4.0.0)',
      src: DEMO_DIST_DIR,
      out: path.join(DIST, 'smeazy-pos-live-demo.zip'),
      prefix: '',
    });
  } else {
    console.warn('  [WARN] frontend/dist-demo not found — run `cd frontend && npm run build:demo` before packaging smeazy-pos-live-demo.zip');
  }

  console.log('Packaging SMEazy v4.0.0 WordPress Portal & Demo artifacts (POSIX forward slashes)...');
  for (const t of targets) {
    const res = packageDir(t.src, t.out, t.prefix);
    console.log(`  [OK] ${t.label} -> ${path.relative(ROOT, res.outZipPath)} (${res.count} files, ${res.bytes} bytes)`);
  }

  if (fs.existsSync(WXR_SRC)) {
    fs.copyFileSync(WXR_SRC, WXR_DEST);
    const sz = fs.statSync(WXR_DEST).size;
    console.log(`  [OK] WXR 1.2 Site Import XML -> ${path.relative(ROOT, WXR_DEST)} (${sz} bytes)`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
