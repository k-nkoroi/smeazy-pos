#!/usr/bin/env node
/**
 * Local Mock WordPress Licensing & Digital Catalog REST Server (`/wp-json/smeazy-licensing/v1/*`)
 * Mirrors the exact HTTP contract of `smeazy-licensing-engine` + `smeazy-digital-catalog`
 * so SMEazy POS onboarding, backdated beta activation, and contract tests can run 100% locally.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const CROCKFORD = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CERT_PREFIX = 'SMZCERT1';

const ALLOWED_DEMO_EXT = new Set([
  'html', 'htm', 'css', 'js', 'mjs', 'json', 'svg',
  'png', 'jpg', 'jpeg', 'gif', 'webp',
  'woff', 'woff2', 'ttf', 'ico', 'map', 'txt',
]);
const BLOCKED_DEMO_EXT = new Set([
  'php', 'phtml', 'phar', 'pht', 'php5', 'php7', 'php8',
  'htaccess', 'htpasswd', 'env', 'sh', 'bash', 'py', 'pl', 'rb', 'cgi',
  'exe', 'bat', 'cmd', 'com', 'msi', 'dll', 'so', 'jsp', 'asp', 'aspx',
]);

export function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

export function sortRecursive(val) {
  if (Array.isArray(val)) return val.map(sortRecursive);
  if (val && typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      out[k] = sortRecursive(val[k]);
    }
    return out;
  }
  return val;
}

export function canonicalJson(obj) {
  return JSON.stringify(sortRecursive(obj));
}

export function addCalendarMonths(isoUtc, months = 12) {
  const dt = new Date(isoUtc);
  const year = dt.getUTCFullYear();
  const month = dt.getUTCMonth();
  const day = dt.getUTCDate();
  const total = year * 12 + month + Math.max(1, Number(months) || 12);
  const targetYear = Math.floor(total / 12);
  const targetMonth = total % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDay);
  const res = new Date(Date.UTC(
    targetYear,
    targetMonth,
    clampedDay,
    dt.getUTCHours(),
    dt.getUTCMinutes(),
    dt.getUTCSeconds(),
  ));
  return res.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function generateEd25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const rawPub = spki.subarray(spki.length - 32);
  return {
    publicKey,
    privateKey,
    publicB64: rawPub.toString('base64'),
    publicHex: rawPub.toString('hex'),
  };
}

export function signCertificate(payload, privateKey) {
  const payloadB64 = b64urlEncode(Buffer.from(canonicalJson(payload), 'utf8'));
  const signingInput = `${CERT_PREFIX}.${payloadB64}`;
  const sig = crypto.sign(null, Buffer.from(signingInput, 'utf8'), privateKey);
  return `${signingInput}.${b64urlEncode(sig)}`;
}

export function verifyCertificate(certStr, publicKey) {
  const parts = String(certStr).trim().split('.');
  if (parts.length !== 3 || parts[0] !== CERT_PREFIX) {
    throw new Error('Malformed SMZCERT1 format');
  }
  const signingInput = `${parts[0]}.${parts[1]}`;
  const sig = b64urlDecode(parts[2]);
  const ok = crypto.verify(null, Buffer.from(signingInput, 'utf8'), publicKey, sig);
  if (!ok) {
    throw new Error('Ed25519 signature verification failed');
  }
  return JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
}

export function generateLicenseKey(prefix = 'SMZ') {
  const groups = [];
  for (let g = 0; g < 4; g++) {
    let s = '';
    for (let i = 0; i < 4; i++) {
      s += CROCKFORD[crypto.randomInt(0, CROCKFORD.length)];
    }
    groups.push(s);
  }
  return `${prefix}-${groups.join('-')}`;
}

export function maskLicenseKey(key) {
  const parts = String(key).split('-');
  return parts.length === 5 ? `${parts[0]}-${parts[1]}-••••-••••-${parts[4]}` : 'SMZ-••••-••••-••••';
}

export function signBackupHmac(timestamp, rawBody, secret) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

export function verifyBackupHmac(timestamp, sig, rawBody, secret, nowSecs = Math.floor(Date.now() / 1000)) {
  if (!timestamp || !sig || !/^\d+$/.test(String(timestamp))) {
    return { ok: false, reason: 'Missing headers' };
  }
  const ts = Number.parseInt(String(timestamp), 10);
  if (Math.abs(nowSecs - ts) > 300) {
    return { ok: false, reason: 'Timestamp outside 5-minute replay window' };
  }
  const expected = signBackupHmac(String(timestamp), rawBody, secret);
  if (expected.length !== String(sig).length) return { ok: false, reason: 'Invalid HMAC' };
  const match = crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(String(sig), 'utf8'));
  return match ? { ok: true } : { ok: false, reason: 'Invalid HMAC' };
}

/**
 * Inspect ZIP Central Directory entries strictly matching `Smeazy_Cat_Demo_Runner::install_demo_zip()`.
 * Rejects Zip-Slip, drive letters, backslashes, symlinks, blocked/disallowed extensions, and missing index.html.
 */
export function validateDemoZipBuffer(zipBuf) {
  // Locate End of Central Directory (0x06054b50)
  let eocdOff = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) return { ok: false, code: 'invalid_zip', message: 'Invalid ZIP archive (missing EOCD)' };

  const totalEntries = zipBuf.readUInt16LE(eocdOff + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOff + 16);
  if (totalEntries === 0) return { ok: false, code: 'empty_zip', message: 'ZIP archive is empty' };
  if (totalEntries > 1500) return { ok: false, code: 'too_many_files', message: 'Too many files in demo ZIP' };

  let pos = cdOffset;
  let totalBytes = 0;
  let hasIndex = false;
  const topDirs = new Set();
  const names = [];

  for (let i = 0; i < totalEntries; i++) {
    if (zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      return { ok: false, code: 'corrupt_zip', message: 'Corrupt ZIP central directory' };
    }
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const extAttr = zipBuf.readUInt32LE(pos + 38);
    const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.startsWith('__MACOSX/') || name === '.DS_Store' || name.endsWith('/.DS_Store')) continue;
    if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || /(^|\/)\.\.(\/|$)/.test(name)) {
      return { ok: false, code: 'zip_slip_rejected', message: `Unsafe path rejected: ${name}` };
    }
    const unixMode = (extAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      return { ok: false, code: 'symlink_rejected', message: `Symlink rejected: ${name}` };
    }
    if (name.endsWith('/')) continue;

    const base = name.split('/').pop();
    if (base.startsWith('.')) {
      return { ok: false, code: 'dotfile_rejected', message: `Hidden file rejected: ${name}` };
    }
    const segs = base.toLowerCase().split('.');
    if (segs.length < 2) {
      return { ok: false, code: 'disallowed_file', message: `File missing extension: ${name}` };
    }
    for (const seg of segs.slice(1)) {
      if (BLOCKED_DEMO_EXT.has(seg)) {
        return { ok: false, code: 'blocked_extension', message: `Blocked executable/script extension: ${name}` };
      }
    }
    const ext = segs[segs.length - 1];
    if (!ALLOWED_DEMO_EXT.has(ext)) {
      return { ok: false, code: 'disallowed_extension', message: `Disallowed extension .${ext}: ${name}` };
    }

    totalBytes += uncompSize;
    if (totalBytes > 104857600) {
      return { ok: false, code: 'demo_too_large', message: 'Demo exceeds 100 MB uncompressed limit' };
    }

    const parts = name.split('/');
    if (parts.length > 1) topDirs.add(parts[0]);
    else topDirs.add('__ROOT__');
    if (name.toLowerCase() === 'index.html') hasIndex = true;
    names.push(name);
  }

  if (!hasIndex && topDirs.size === 1 && !topDirs.has('__ROOT__')) {
    const only = [...topDirs][0];
    if (names.some((n) => n.toLowerCase() === `${only}/index.html`.toLowerCase())) {
      hasIndex = true;
    }
  }
  if (!hasIndex) {
    return { ok: false, code: 'missing_index_html', message: 'Demo ZIP must include index.html' };
  }
  return { ok: true, fileCount: names.length, totalBytes, names };
}

export function createMockServer({ port = 0, keypair = generateEd25519Keypair(), backupSecret = 'test-backup-hmac-secret-32chars!!' } = {}) {
  const agreementText = 'STRUCTELLECT INDUSTRIES — SMEAZY DIGITAL SOLUTIONS\nTERMS OF USE & SOFTWARE LICENSE AGREEMENT (VERSION 2.0)';
  const agreement = {
    version_code: 'v2.0-2026-12',
    title: 'SMEazy Digital Solutions — Terms of Use (v2.0)',
    content_sha256: crypto.createHash('sha256').update(agreementText).digest('hex'),
    canonical_text: agreementText,
  };

  const orders = new Map();
  const licenses = new Map(); // id -> row
  const licensesByPlain = new Map(); // normalized key -> id
  const events = [];
  const backupOutbox = [];
  const files = new Map([
    [101, {
      id: 101,
      product_id: 1,
      product_slug: 'smeazy-pos',
      version: '4.1.0',
      target: 'windows-x86_64',
      pub_date: '2026-12-21T00:00:00Z',
      notes: 'SMEazy POS v4.1.0 maintenance & security release',
      updater_sig: 'dW50cnVzdGVkIGNvbW1lbnQ6IG1vY2sgbWluaXNpZ24gc2lnbmF0dXJlCg==',
      file_name: 'SMEazy-POS-4.1.0-x64-setup.exe',
      content: Buffer.from('MZ-MOCK-WINDOWS-INSTALLER-4.1.0'),
    }],
  ]);

  function compareSemver(a, b) {
    const pa = String(a).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
    const pb = String(b).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
    }
    return 0;
  }

  function mintUpdateToken(licenseId, fileId, ttlSecs = 900) {
    const payload = { lid: licenseId, fid: fileId, exp: Math.floor(Date.now() / 1000) + ttlSecs, rnd: crypto.randomBytes(4).toString('hex') };
    const b64 = b64urlEncode(Buffer.from(JSON.stringify(payload), 'utf8'));
    const mac = b64urlEncode(crypto.createHmac('sha256', backupSecret).update(`SMZUPD1.${b64}`).digest());
    return `SMZUPD1.${b64}.${mac}`;
  }

  function verifyUpdateToken(tok) {
    const parts = String(tok || '').trim().split('.');
    if (parts.length !== 3 || parts[0] !== 'SMZUPD1') return { ok: false, code: 'INVALID_UPDATE_TOKEN' };
    const expMac = b64urlEncode(crypto.createHmac('sha256', backupSecret).update(`${parts[0]}.${parts[1]}`).digest());
    if (expMac !== parts[2]) return { ok: false, code: 'INVALID_UPDATE_TOKEN' };
    const data = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
    if (Math.floor(Date.now() / 1000) > Number(data.exp)) return { ok: false, code: 'UPDATE_TOKEN_EXPIRED' };
    return { ok: true, data };
  }

  function computeLifecycle(lic, nowDt = new Date()) {
    if (lic.status === 'SUSPENDED') return { portal_status: 'SUSPENDED', pos_status: 'SUSPENDED', grace_deadline_at: null };
    if (!lic.activated_at || !lic.renewal_at) return { portal_status: 'UNUSED', pos_status: 'UNUSED', grace_deadline_at: null };
    const ren = new Date(lic.renewal_at);
    const grace = new Date(ren.getTime() + (lic.grace_hours ?? 48) * 3600 * 1000);
    if (nowDt >= grace) return { portal_status: 'DISCONNECTED', pos_status: 'DISCONNECTED', grace_deadline_at: grace.toISOString().replace(/\.\d{3}Z$/, 'Z') };
    if (nowDt >= ren) return { portal_status: 'EXPIRED', pos_status: 'EXPIRED_GRACE', grace_deadline_at: grace.toISOString().replace(/\.\d{3}Z$/, 'Z') };
    return { portal_status: 'ACTIVE', pos_status: 'ACTIVE', grace_deadline_at: grace.toISOString().replace(/\.\d{3}Z$/, 'Z') };
  }

  function signRow(lic, nowDt = new Date()) {
    const lc = computeLifecycle(lic, nowDt);
    return signCertificate({
      activated_at: lic.activated_at,
      anon_company_id: lic.anon_company_id,
      cert_version: lic.cert_version,
      grace_hours: lic.grace_hours,
      iss: 'smeazy.structellect.co.ke',
      issued_at: nowDt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      license_id: lic.id,
      license_key_masked: lic.license_key_masked,
      plan_code: lic.plan_code,
      product_slug: lic.product_slug,
      renewal_at: lic.renewal_at,
      status: lc.pos_status,
    }, keypair.privateKey);
  }

  function enqueueBackup(eventType, payload) {
    // Strip plaintext license_key defensively
    const sanitized = JSON.parse(JSON.stringify(payload, (k, v) => (k === 'license_key' || k === 'license_key_plain' ? undefined : v)));
    backupOutbox.push({ event_id: crypto.randomUUID(), event_type: eventType, payload: sanitized });
  }

  function fulfillOrder(orderId, note = '') {
    const ord = orders.get(orderId);
    if (!ord) return null;
    if (ord.status === 'VERIFIED') return { order: ord, license: licenses.get(ord.license_id) };
    ord.status = 'VERIFIED';
    ord.notes = `${ord.notes} | ${note}`;

    if (ord.order_type === 'RENEWAL' && ord.target_license_id) {
      const lic = licenses.get(ord.target_license_id);
      const now = new Date();
      const base = lic.renewal_at && new Date(lic.renewal_at) > now ? lic.renewal_at : now.toISOString().replace(/\.\d{3}Z$/, 'Z');
      lic.renewal_at = addCalendarMonths(base, lic.renewal_cycle_months || 12);
      lic.cert_version += 1;
      lic.status = 'ACTIVE';
      events.push({ license_id: lic.id, event_type: 'RENEWED', renewal_at: lic.renewal_at });
      enqueueBackup('LICENSE_RENEWED', { order: ord, license: lic });
      return { order: ord, license: lic };
    }

    const plain = generateLicenseKey('SMZ');
    const licId = crypto.randomUUID();
    const lic = {
      id: licId,
      user_id: ord.user_id,
      product_id: ord.product_id,
      product_slug: ord.product_slug,
      order_id: ord.id,
      license_key_plain: plain,
      license_key_masked: maskLicenseKey(plain),
      plan_code: 'SMEAZY_POS_STANDARD',
      renewal_cycle_months: 12,
      status: 'UNUSED',
      activated_at: null,
      activation_date_locked: 0,
      renewal_at: null,
      grace_hours: 48,
      anon_company_id: null,
      company_hash: null,
      cert_version: 1,
      provision_type: 'PURCHASED',
    };
    licenses.set(licId, lic);
    licensesByPlain.set(plain, licId);
    ord.license_id = licId;
    events.push({ license_id: licId, event_type: 'ISSUED' });
    enqueueBackup('LICENSE_ISSUED', { order: ord, license: lic });
    return { order: ord, license: lic, license_key_plain: plain };
  }

  function sendJson(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks);
    const body = rawBody.length && (req.headers['content-type'] || '').includes('json')
      ? JSON.parse(rawBody.toString('utf8'))
      : {};
    const userId = Number(req.headers['x-mock-user-id'] || 0);
    const isAdmin = req.headers['x-mock-role'] === 'admin';

    // 1. Current agreement
    if (req.method === 'GET' && url.pathname === '/wp-json/smeazy-licensing/v1/agreements/current') {
      return sendJson(res, 200, agreement);
    }

    // 2. Clickwrap checkout accept
    if (req.method === 'POST' && url.pathname === '/wp-json/smeazy-licensing/v1/checkout/accept') {
      if (!userId) return sendJson(res, 401, { code: 'rest_not_logged_in', message: 'Login required' });
      if (body.accepted !== true) return sendJson(res, 422, { code: 'terms_not_accepted', message: 'Terms checkbox must be checked' });
      if (body.agreement_version !== agreement.version_code || body.content_sha256 !== agreement.content_sha256) {
        return sendJson(res, 422, { code: 'agreement_mismatch', message: 'Agreement version/SHA-256 mismatch' });
      }
      const orderId = crypto.randomUUID();
      const ord = {
        id: orderId,
        user_id: userId,
        product_id: body.product_id ?? 1,
        product_slug: body.product_slug ?? 'smeazy-pos',
        order_type: body.order_type ?? 'NEW_LICENSE',
        target_license_id: body.target_license_id ?? null,
        payment_provider: body.payment_provider ?? 'MANUAL_ADMIN',
        payment_ref: `SMZORD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
        status: 'PENDING',
        notes: '',
      };
      orders.set(orderId, ord);
      return sendJson(res, 201, { order_id: orderId, payment_ref: ord.payment_ref, status: 'PENDING' });
    }

    // 3. Order status polling -> My Purchases redirect
    const ordMatch = url.pathname.match(/^\/wp-json\/smeazy-licensing\/v1\/orders\/([^/]+)\/status$/);
    if (req.method === 'GET' && ordMatch) {
      const ord = orders.get(ordMatch[1]);
      if (!ord) return sendJson(res, 404, { code: 'not_found', message: 'Order not found' });
      return sendJson(res, 200, {
        order_id: ord.id,
        status: ord.status,
        redirect_url: ord.status === 'VERIFIED' ? `https://smeazy.structellect.co.ke/my-purchases/?highlight=${ord.id}` : null,
      });
    }

    // 4. Autonomous Payment Webhook (PesaPal / M-Pesa)
    if (req.method === 'POST' && url.pathname === '/wp-json/smeazy-licensing/v1/webhooks/pesapal') {
      const resFul = fulfillOrder(body.order_id, 'PesaPal:CONFIRMED');
      if (!resFul) return sendJson(res, 404, { code: 'not_found' });
      return sendJson(res, 200, { verified: true, order_id: body.order_id, license_id: resFul.license.id, license_key_plain: resFul.license_key_plain });
    }

    // 5. Admin manual order verification
    const adminVerifyMatch = url.pathname.match(/^\/wp-json\/smeazy-licensing\/v1\/admin\/orders\/([^/]+)\/verify$/);
    if (req.method === 'POST' && adminVerifyMatch) {
      if (!isAdmin) return sendJson(res, 403, { code: 'rest_forbidden' });
      const resFul = fulfillOrder(adminVerifyMatch[1], 'Manual Admin Approval');
      if (!resFul) return sendJson(res, 404, { code: 'not_found' });
      return sendJson(res, 200, resFul);
    }

    // 6. Admin Beta Provisioning (supports custom past activation date!)
    if (req.method === 'POST' && url.pathname === '/wp-json/smeazy-licensing/v1/admin/licenses/provision') {
      if (!isAdmin) return sendJson(res, 403, { code: 'rest_forbidden' });
      const plain = generateLicenseKey('SMZ');
      const licId = crypto.randomUUID();
      const orderId = crypto.randomUUID();
      const cycle = Number(body.renewal_cycle_months || 12);
      const locked = Boolean(body.use_custom_activation_date && body.custom_activation_date);
      const actIso = locked ? new Date(body.custom_activation_date).toISOString().replace(/\.\d{3}Z$/, 'Z') : null;
      const renIso = locked ? addCalendarMonths(actIso, cycle) : null;

      const ord = { id: orderId, user_id: Number(body.user_id), product_id: Number(body.product_id || 1), product_slug: body.product_slug || 'smeazy-pos', order_type: 'ADMIN_PROVISION', status: 'VERIFIED', license_id: licId };
      const lic = {
        id: licId,
        user_id: Number(body.user_id),
        product_id: Number(body.product_id || 1),
        product_slug: body.product_slug || 'smeazy-pos',
        order_id: orderId,
        license_key_plain: plain,
        license_key_masked: maskLicenseKey(plain),
        plan_code: body.plan_code || 'SMEAZY_POS_STANDARD',
        renewal_cycle_months: cycle,
        status: locked ? 'ACTIVE' : 'UNUSED',
        activated_at: actIso,
        activation_date_locked: locked ? 1 : 0,
        renewal_at: renIso,
        grace_hours: 48,
        anon_company_id: null,
        company_hash: null,
        cert_version: 1,
        provision_type: body.provision_type || 'BETA_MIGRATION',
      };
      orders.set(orderId, ord);
      licenses.set(licId, lic);
      licensesByPlain.set(plain, licId);
      events.push({ license_id: licId, event_type: 'ADMIN_PROVISIONED', activation_date_locked: lic.activation_date_locked });
      enqueueBackup('LICENSE_ADMIN_PROVISIONED', { order: ord, license: lic });
      return sendJson(res, 201, { order: ord, license: lic, license_key_plain: plain, lifecycle: computeLifecycle(lic) });
    }

    // 7. Admin Adjust Dates (mandatory reason!)
    const adjMatch = url.pathname.match(/^\/wp-json\/smeazy-licensing\/v1\/admin\/licenses\/([^/]+)\/adjust-dates$/);
    if (req.method === 'POST' && adjMatch) {
      if (!isAdmin) return sendJson(res, 403, { code: 'rest_forbidden' });
      if (!String(body.reason || '').trim()) return sendJson(res, 422, { code: 'reason_required', message: 'Reason is mandatory' });
      const lic = licenses.get(adjMatch[1]);
      if (!lic) return sendJson(res, 404, { code: 'not_found' });
      lic.activated_at = body.activated_at || lic.activated_at;
      lic.renewal_at = body.renewal_at || addCalendarMonths(lic.activated_at, lic.renewal_cycle_months);
      lic.activation_date_locked = body.activation_date_locked ? 1 : 0;
      lic.cert_version += 1;
      events.push({ license_id: lic.id, event_type: 'ADMIN_DATE_ADJUST', reason: body.reason });
      return sendJson(res, 200, lic);
    }

    // 8. My Purchases
    if (req.method === 'GET' && url.pathname === '/wp-json/smeazy-licensing/v1/me/purchases') {
      if (!userId) return sendJson(res, 401, { code: 'rest_not_logged_in' });
      const list = [...licenses.values()].filter((l) => l.user_id === userId).map((l) => ({
        license_id: l.id,
        order_id: l.order_id,
        product_slug: l.product_slug,
        source_label: l.provision_type === 'BETA_MIGRATION' ? 'Beta Provisioned' : 'Purchased',
        license_key_masked: l.license_key_masked,
        status: computeLifecycle(l).portal_status,
        activated_at: l.activated_at,
        renewal_at: l.renewal_at,
        download_url: `https://smeazy.structellect.co.ke/${l.product_slug}/downloads/`,
      }));
      return sendJson(res, 200, { purchases: list });
    }

    // 9. Offline Renewal Cert export
    const offMatch = url.pathname.match(/^\/wp-json\/smeazy-licensing\/v1\/me\/licenses\/([^/]+)\/offline-cert$/);
    if (req.method === 'POST' && offMatch) {
      const lic = licenses.get(offMatch[1]);
      if (!lic || (lic.user_id !== userId && !isAdmin)) return sendJson(res, 403, { code: 'forbidden' });
      return sendJson(res, 200, { license_id: lic.id, certificate: signRow(lic) });
    }

    // 10. Hardware Re-bind (preserves original activation & renewal dates!)
    const rebindMatch = url.pathname.match(/^\/wp-json\/smeazy-licensing\/v1\/me\/licenses\/([^/]+)\/rebind$/);
    if (req.method === 'POST' && rebindMatch) {
      const lic = licenses.get(rebindMatch[1]);
      if (!lic || (lic.user_id !== userId && !isAdmin)) return sendJson(res, 403, { code: 'forbidden' });
      lic.company_hash = null;
      lic.activation_date_locked = lic.activated_at ? 1 : 0;
      lic.cert_version += 1;
      events.push({ license_id: lic.id, event_type: 'HARDWARE_REBIND_RESET' });
      return sendJson(res, 200, { rebound: true, license_id: lic.id });
    }

    // 11. Public POS Activation (`POST /wp-json/smeazy-licensing/v1/licenses/activate`)
    if (req.method === 'POST' && url.pathname === '/wp-json/smeazy-licensing/v1/licenses/activate') {
      const key = String(body.license_key || '').trim().toUpperCase();
      const chash = String(body.company_hash || '').trim().toLowerCase();
      const lid = licensesByPlain.get(key);
      if (!lid) return sendJson(res, 404, { code: 'LICENSE_NOT_FOUND', message: 'License key not found' });
      const lic = licenses.get(lid);
      if (lic.status === 'SUSPENDED') return sendJson(res, 403, { code: 'LICENSE_SUSPENDED', message: 'Suspended' });
      if (lic.company_hash && lic.company_hash !== chash) {
        return sendJson(res, 409, { code: 'LICENSE_ALREADY_BOUND_TO_ANOTHER_COMPANY', message: 'Already bound to another company' });
      }
      const nowDt = body._mock_now ? new Date(body._mock_now) : new Date();
      const nowIso = nowDt.toISOString().replace(/\.\d{3}Z$/, 'Z');
      if (!lic.company_hash) {
        lic.anon_company_id = lic.anon_company_id || `cmp_${crypto.randomBytes(6).toString('hex')}`;
        lic.company_hash = chash;
        if (lic.activation_date_locked === 1 && lic.activated_at && lic.renewal_at) {
          // CRITICAL: Preserve admin backdated activation & renewal dates verbatim!
          events.push({ license_id: lic.id, event_type: 'ACTIVATED_BACKDATED_BIND', activated_at: lic.activated_at, renewal_at: lic.renewal_at });
        } else {
          lic.activated_at = nowIso;
          lic.renewal_at = addCalendarMonths(nowIso, lic.renewal_cycle_months || 12);
          events.push({ license_id: lic.id, event_type: 'ACTIVATED', activated_at: lic.activated_at, renewal_at: lic.renewal_at });
        }
        const lc = computeLifecycle(lic, nowDt);
        lic.status = lc.pos_status === 'ACTIVE' ? 'ACTIVE' : 'EXPIRED';
        enqueueBackup('LICENSE_ACTIVATED', { license: lic });
      }
      const lc = computeLifecycle(lic, nowDt);
      return sendJson(res, 200, {
        certificate: signRow(lic, nowDt),
        license_id: lic.id,
        license_key_masked: lic.license_key_masked,
        anon_company_id: lic.anon_company_id,
        activated_at: lic.activated_at,
        renewal_at: lic.renewal_at,
        grace_deadline_at: lc.grace_deadline_at,
        status: lc.pos_status,
        cert_version: lic.cert_version,
        activation_date_locked: lic.activation_date_locked === 1,
      });
    }

    // 12. POS Heartbeat / Status
    if (req.method === 'POST' && url.pathname === '/wp-json/smeazy-licensing/v1/licenses/status') {
      const lic = [...licenses.values()].find((l) => l.anon_company_id === body.anon_company_id);
      if (!lic) return sendJson(res, 404, { code: 'LICENSE_NOT_FOUND' });
      const lc = computeLifecycle(lic);
      return sendJson(res, 200, {
        certificate: signRow(lic),
        status: lc.pos_status,
        renewal_at: lic.renewal_at,
        cert_version: lic.cert_version,
      });
    }

    // 12b. License-Gated Software Update Check (`POST /wp-json/smeazy-licensing/v1/updates/check`)
    if (req.method === 'POST' && url.pathname === '/wp-json/smeazy-licensing/v1/updates/check') {
      const certStr = String(body.certificate || '').trim();
      if (!certStr) return sendJson(res, 403, { code: 'LICENSE_REQUIRED', message: 'Certificate required' });
      let verified;
      try {
        verified = verifyCertificate(certStr, keypair.publicKey);
      } catch {
        return sendJson(res, 403, { code: 'INVALID_SIGNATURE', message: 'Invalid certificate signature' });
      }
      const lic = licenses.get(verified.license_id);
      if (!lic || lic.anon_company_id !== verified.anon_company_id) {
        return sendJson(res, 403, { code: 'COMPANY_MISMATCH', message: 'License company mismatch' });
      }
      const lc = computeLifecycle(lic);
      if (lc.pos_status === 'SUSPENDED') return sendJson(res, 403, { code: 'LICENSE_SUSPENDED', message: 'License suspended' });
      if (lc.pos_status === 'DISCONNECTED' || lc.pos_status === 'UNUSED') {
        return sendJson(res, 402, { code: 'LICENSE_DISCONNECTED', message: 'License expired; renew to receive updates' });
      }
      const wantTarget = `${body.target || 'windows'}-${body.arch || 'x86_64'}`.toLowerCase();
      const file = [...files.values()].find((f) => f.product_slug === (body.product_slug || 'smeazy-pos') && f.target === wantTarget);
      if (!file || compareSemver(file.version, body.current_version || '0.0.0') <= 0) {
        return sendJson(res, 200, { available: false, current_version: body.current_version, version: file?.version || body.current_version });
      }
      const tok = mintUpdateToken(lic.id, file.id, Number(body._mock_ttl_secs || 900));
      const host = `http://${req.headers.host}`;
      events.push({ license_id: lic.id, event_type: 'UPDATE_CHECK', version: file.version });
      return sendJson(res, 200, {
        available: true,
        current_version: body.current_version,
        version: file.version,
        notes: file.notes,
        pub_date: file.pub_date,
        url: `${host}/wp-json/smeazy-licensing/v1/updates/download?token=${encodeURIComponent(tok)}`,
        manifest_url: `${host}/wp-json/smeazy-licensing/v1/updates/manifest?token=${encodeURIComponent(tok)}`,
        signature: file.updater_sig,
        sha256: crypto.createHash('sha256').update(file.content).digest('hex'),
        file_size: file.content.length,
        license_status: lc.pos_status,
      });
    }

    // 12c. Signed Update Manifest (`GET /wp-json/smeazy-licensing/v1/updates/manifest?token=...`)
    if (req.method === 'GET' && url.pathname === '/wp-json/smeazy-licensing/v1/updates/manifest') {
      const check = verifyUpdateToken(url.searchParams.get('token'));
      if (!check.ok) return sendJson(res, 403, { code: check.code });
      const file = files.get(Number(check.data.fid));
      if (!file) return sendJson(res, 404, { code: 'FILE_NOT_FOUND' });
      const host = `http://${req.headers.host}`;
      return sendJson(res, 200, {
        version: file.version,
        notes: file.notes,
        pub_date: file.pub_date,
        url: `${host}/wp-json/smeazy-licensing/v1/updates/download?token=${encodeURIComponent(url.searchParams.get('token'))}`,
        signature: file.updater_sig,
      });
    }

    // 12d. Licensed Update Binary Download (`GET /wp-json/smeazy-licensing/v1/updates/download?token=...`)
    if (req.method === 'GET' && url.pathname === '/wp-json/smeazy-licensing/v1/updates/download') {
      const check = verifyUpdateToken(url.searchParams.get('token'));
      if (!check.ok) return sendJson(res, 403, { code: check.code });
      const lic = licenses.get(check.data.lid);
      if (!lic) return sendJson(res, 403, { code: 'LICENSE_NOT_FOUND' });
      const lc = computeLifecycle(lic);
      if (lc.pos_status !== 'ACTIVE' && lc.pos_status !== 'EXPIRED_GRACE') {
        return sendJson(res, 402, { code: 'LICENSE_DISCONNECTED' });
      }
      const file = files.get(Number(check.data.fid));
      if (!file) return sendJson(res, 404, { code: 'FILE_NOT_FOUND' });
      events.push({ license_id: lic.id, event_type: 'UPDATE_DOWNLOAD', version: file.version });
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${file.file_name}"`,
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(file.content);
    }

    // 13. Protected Download Endpoint (`/wp-json/smeazy-catalog/v1/download/{file_id}`)
    const dlMatch = url.pathname.match(/^\/wp-json\/smeazy-catalog\/v1\/download\/(\d+)$/);
    if (req.method === 'GET' && dlMatch) {
      const file = files.get(Number(dlMatch[1]));
      if (!file) return sendJson(res, 404, { code: 'not_found' });
      const owns = isAdmin || (userId > 0 && [...licenses.values()].some((l) => l.user_id === userId && l.product_id === file.product_id && l.status !== 'SUSPENDED'));
      if (!owns) return sendJson(res, 403, { code: 'download_forbidden', message: 'Verified purchase or provisioned license required' });
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${file.file_name}"`,
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(file.content);
    }

    // 14. Static Demo ZIP Upload Validator (`/wp-json/smeazy-catalog/v1/admin/demo-upload`)
    if (req.method === 'POST' && url.pathname === '/wp-json/smeazy-catalog/v1/admin/demo-upload') {
      if (!isAdmin) return sendJson(res, 403, { code: 'forbidden' });
      const check = validateDemoZipBuffer(rawBody);
      if (!check.ok) return sendJson(res, 422, check);
      return sendJson(res, 201, { active: true, file_count: check.fileCount, total_bytes: check.totalBytes });
    }

    // 15. Simulated Cloudflare Backup Receiver (`/sync/event`)
    if (req.method === 'POST' && url.pathname === '/sync/event') {
      const check = verifyBackupHmac(req.headers['x-smeazy-timestamp'], req.headers['x-smeazy-signature'], rawBody.toString('utf8'), backupSecret);
      if (!check.ok) return sendJson(res, 401, { code: 'UNAUTHORIZED', message: check.reason });
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { code: 'not_found', path: url.pathname });
  });

  return {
    server,
    keypair,
    backupSecret,
    events,
    backupOutbox,
    start: () => new Promise((resolve) => {
      server.listen(port, '127.0.0.1', () => {
        const addr = server.address();
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    }),
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const mock = createMockServer({ port: Number(process.env.PORT || 8787) });
  const baseUrl = await mock.start();
  console.log(`SMEazy WP Licensing Mock Server running at ${baseUrl}`);
  console.log(`Test Ed25519 Public Key (Base64): ${mock.keypair.publicB64}`);
  console.log('Set LICENSE_API_URL=' + baseUrl + ' and SMEAZY_LICENSE_PUBKEY_B64=' + mock.keypair.publicB64 + ' to test SMEazy POS locally.');
}
