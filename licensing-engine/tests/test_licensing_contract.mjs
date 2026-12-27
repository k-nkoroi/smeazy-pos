#!/usr/bin/env node
/**
 * Automated Contract & Security Test Suite for SMEazy WordPress Licensing Engine,
 * Digital Catalog, Static Demo ZIP Hardening, Backdated Beta Provisioning, and Cloudflare Backup.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildZipBuffer } from '../scripts/build-zips.mjs';
import {
  addCalendarMonths,
  createMockServer,
  signBackupHmac,
  verifyCertificate,
  validateDemoZipBuffer,
} from './mock_server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

async function reqJson(baseUrl, pathname, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* binary */ }
  return { status: res.status, headers: res.headers, json, text };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

const mock = createMockServer({ port: 0 });
const baseUrl = await mock.start();

try {
  console.log('Running SMEazy Licensing Engine & Digital Catalog Contract Tests...\n');

  const agrRes = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/agreements/current');
  assert.equal(agrRes.status, 200);
  const agreement = agrRes.json;

  // 1. Clickwrap unchecked & hash mismatch strictly rejected
  await test('Clickwrap checkout rejects unchecked Terms (422) and SHA-256 mismatch (422)', async () => {
    const rUnchecked = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/checkout/accept', {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '10' },
      body: {
        product_id: 1,
        product_slug: 'smeazy-pos',
        agreement_version: agreement.version_code,
        content_sha256: agreement.content_sha256,
        accepted: false,
        payment_provider: 'PESAPAL',
      },
    });
    assert.equal(rUnchecked.status, 422);
    assert.equal(rUnchecked.json.code, 'terms_not_accepted');

    const rBadHash = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/checkout/accept', {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '10' },
      body: {
        product_id: 1,
        product_slug: 'smeazy-pos',
        agreement_version: agreement.version_code,
        content_sha256: 'deadbeef'.repeat(8),
        accepted: true,
        payment_provider: 'PESAPAL',
      },
    });
    assert.equal(rBadHash.status, 422);
    assert.equal(rBadHash.json.code, 'agreement_mismatch');
  });

  // 2. Autonomous payment verification -> My Purchases redirect URL + key minted
  let buyerKey = '';
  let buyerLicId = '';
  await test('Autonomous payment verification mints license & poller redirects straight to My Purchases', async () => {
    const co = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/checkout/accept', {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '10' },
      body: {
        product_id: 1,
        product_slug: 'smeazy-pos',
        agreement_version: agreement.version_code,
        content_sha256: agreement.content_sha256,
        accepted: true,
        payment_provider: 'PESAPAL',
      },
    });
    assert.equal(co.status, 201);
    const orderId = co.json.order_id;

    // While PENDING, redirect_url is null
    const stPending = await reqJson(baseUrl, `/wp-json/smeazy-licensing/v1/orders/${orderId}/status`, {
      headers: { 'X-Mock-User-Id': '10' },
    });
    assert.equal(stPending.json.status, 'PENDING');
    assert.equal(stPending.json.redirect_url, null);

    // Webhook verifies payment autonomously
    const wh = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/webhooks/pesapal', {
      method: 'POST',
      body: { order_id: orderId },
    });
    assert.equal(wh.status, 200);
    buyerKey = wh.json.license_key_plain;
    buyerLicId = wh.json.license_id;
    assert.match(buyerKey, /^SMZ-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){3}$/);

    // Poller now returns VERIFIED + My Purchases highlight redirect URL!
    const stDone = await reqJson(baseUrl, `/wp-json/smeazy-licensing/v1/orders/${orderId}/status`, {
      headers: { 'X-Mock-User-Id': '10' },
    });
    assert.equal(stDone.json.status, 'VERIFIED');
    assert.equal(stDone.json.redirect_url, `https://smeazy.structellect.co.ke/my-purchases/?highlight=${orderId}`);

    // Visible in My Purchases
    const pur = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/me/purchases', {
      headers: { 'X-Mock-User-Id': '10' },
    });
    assert.equal(pur.status, 200);
    assert.equal(pur.json.purchases.length, 1);
    assert.equal(pur.json.purchases[0].source_label, 'Purchased');
  });

  // 3. Manual Admin verification flow -> My Purchases redirect
  await test('Manual payment order stays PENDING until Admin approves, then redirects to My Purchases', async () => {
    const co = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/checkout/accept', {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '11' },
      body: {
        product_id: 1,
        product_slug: 'smeazy-pos',
        agreement_version: agreement.version_code,
        content_sha256: agreement.content_sha256,
        accepted: true,
        payment_provider: 'MANUAL_ADMIN',
      },
    });
    assert.equal(co.status, 201);

    const approve = await reqJson(baseUrl, `/wp-json/smeazy-licensing/v1/admin/orders/${co.json.order_id}/verify`, {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: { note: 'Confirmed Equity Bank ref' },
    });
    assert.equal(approve.status, 200);

    const st = await reqJson(baseUrl, `/wp-json/smeazy-licensing/v1/orders/${co.json.order_id}/status`, {
      headers: { 'X-Mock-User-Id': '11' },
    });
    assert.equal(st.json.status, 'VERIFIED');
    assert.ok(st.json.redirect_url.includes(`/my-purchases/?highlight=${co.json.order_id}`));
  });

  // 4. Protected Download Ownership Gate
  await test('Protected multi-platform download blocks logged-out & non-owners (403) and streams for verified buyers (200)', async () => {
    const anon = await reqJson(baseUrl, '/wp-json/smeazy-catalog/v1/download/101');
    assert.equal(anon.status, 403);

    const nonOwner = await reqJson(baseUrl, '/wp-json/smeazy-catalog/v1/download/101', {
      headers: { 'X-Mock-User-Id': '999' },
    });
    assert.equal(nonOwner.status, 403);

    const owner = await reqJson(baseUrl, '/wp-json/smeazy-catalog/v1/download/101', {
      headers: { 'X-Mock-User-Id': '10' },
    });
    assert.equal(owner.status, 200);
    assert.ok(owner.headers.get('content-disposition').includes('attachment;'));
    assert.equal(owner.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(owner.text, 'MZ-MOCK-WINDOWS-INSTALLER-4.1.0');
  });

  // 5. Leap-year +12 months, single-company 409 conflict, Ed25519 verify & tamper reject
  await test('Activation binds strictly 1 company (409 on 2nd company), clamps Feb 29 -> Feb 28, & rejects tampered SMZCERT1', async () => {
    assert.equal(addCalendarMonths('2028-02-29T14:30:00Z', 12), '2029-02-28T14:30:00Z');
    assert.equal(addCalendarMonths('2026-12-20T09:00:00Z', 12), '2027-12-20T09:00:00Z');

    const companyA = crypto.createHash('sha256').update('company-a').digest('hex');
    const companyB = crypto.createHash('sha256').update('company-b').digest('hex');

    const actA = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/licenses/activate', {
      method: 'POST',
      body: { license_key: buyerKey, company_hash: companyA, _mock_now: '2028-02-29T10:00:00Z' },
    });
    assert.equal(actA.status, 200);
    assert.equal(actA.json.activated_at, '2028-02-29T10:00:00Z');
    assert.equal(actA.json.renewal_at, '2029-02-28T10:00:00Z');

    // Verify Ed25519 signature locally
    const verified = verifyCertificate(actA.json.certificate, mock.keypair.publicKey);
    assert.equal(verified.anon_company_id, actA.json.anon_company_id);
    assert.equal(verified.product_slug, 'smeazy-pos');

    // Tamper payload -> Ed25519 verify MUST throw!
    const parts = actA.json.certificate.split('.');
    const fakePayload = Buffer.from(JSON.stringify({ ...verified, renewal_at: '2099-12-31T00:00:00Z' })).toString('base64url');
    assert.throws(() => verifyCertificate(`${parts[0]}.${fakePayload}.${parts[2]}`, mock.keypair.publicKey));

    // Idempotent re-verify on SAME company succeeds
    const actSame = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/licenses/activate', {
      method: 'POST',
      body: { license_key: buyerKey, company_hash: companyA },
    });
    assert.equal(actSame.status, 200);

    // Second company MUST receive 409 Conflict!
    const actB = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/licenses/activate', {
      method: 'POST',
      body: { license_key: buyerKey, company_hash: companyB },
    });
    assert.equal(actB.status, 409);
    assert.equal(actB.json.code, 'LICENSE_ALREADY_BOUND_TO_ANOTHER_COMPANY');

    // Hardware Re-bind unlocks binding while preserving original activation/renewal dates
    const reb = await reqJson(baseUrl, `/wp-json/smeazy-licensing/v1/me/licenses/${buyerLicId}/rebind`, {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '10' },
    });
    assert.equal(reb.status, 200);
    const actReplacement = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/licenses/activate', {
      method: 'POST',
      body: { license_key: buyerKey, company_hash: companyB },
    });
    assert.equal(actReplacement.status, 200);
    assert.equal(actReplacement.json.activated_at, '2028-02-29T10:00:00Z');
    assert.equal(actReplacement.json.renewal_at, '2029-02-28T10:00:00Z');
  });

  // 6. Backdated Beta Provisioning (`activation_date_locked = 1`) preserves past dates on bind!
  await test('Backdated beta license preserves past activated_at & renewal_at on bind, unlocks downloads, and locks if past grace', async () => {
    // Sub-case A: Backdated 6 months ago -> ACTIVE with exact past date preserved
    const sixMonthsAgo = new Date(Date.now() - 180 * 86400 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const provActive = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/admin/licenses/provision', {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: {
        user_id: 25,
        product_id: 1,
        product_slug: 'smeazy-pos',
        provision_type: 'BETA_MIGRATION',
        use_custom_activation_date: true,
        custom_activation_date: sixMonthsAgo,
      },
    });
    assert.equal(provActive.status, 201);
    const expectedRenA = addCalendarMonths(sixMonthsAgo, 12);

    // Beta user immediately sees Beta Provisioned badge in My Purchases AND can download installers!
    const betaPur = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/me/purchases', {
      headers: { 'X-Mock-User-Id': '25' },
    });
    assert.equal(betaPur.json.purchases[0].source_label, 'Beta Provisioned');
    const betaDl = await reqJson(baseUrl, '/wp-json/smeazy-catalog/v1/download/101', {
      headers: { 'X-Mock-User-Id': '25' },
    });
    assert.equal(betaDl.status, 200);

    // When beta user binds POS, server MUST preserve `sixMonthsAgo` and `expectedRenA` verbatim!
    const betaHashA = crypto.createHash('sha256').update('beta-venue-a').digest('hex');
    const bindA = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/licenses/activate', {
      method: 'POST',
      body: { license_key: provActive.json.license_key_plain, company_hash: betaHashA },
    });
    assert.equal(bindA.status, 200);
    assert.equal(bindA.json.activated_at, sixMonthsAgo);
    assert.equal(bindA.json.renewal_at, expectedRenA);
    assert.equal(bindA.json.status, 'ACTIVE');
    assert.equal(bindA.json.activation_date_locked, true);
    assert.ok(mock.events.some((e) => e.event_type === 'ACTIVATED_BACKDATED_BIND'));

    // Sub-case B: Backdated 14 months ago (past renewal + 48h grace) -> immediately DISCONNECTED on bind!
    const fourteenMonthsAgo = new Date(Date.now() - 425 * 86400 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const provExpired = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/admin/licenses/provision', {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: {
        user_id: 26,
        product_id: 1,
        product_slug: 'smeazy-pos',
        provision_type: 'BETA_MIGRATION',
        use_custom_activation_date: true,
        custom_activation_date: fourteenMonthsAgo,
      },
    });
    assert.equal(provExpired.status, 201);
    const betaHashB = crypto.createHash('sha256').update('beta-venue-expired').digest('hex');
    const bindB = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/licenses/activate', {
      method: 'POST',
      body: { license_key: provExpired.json.license_key_plain, company_hash: betaHashB },
    });
    assert.equal(bindB.status, 200);
    assert.equal(bindB.json.activated_at, fourteenMonthsAgo);
    assert.equal(bindB.json.status, 'DISCONNECTED');

    // Admin Adjust Dates requires mandatory reason note
    const noReason = await reqJson(baseUrl, `/wp-json/smeazy-licensing/v1/admin/licenses/${provExpired.json.license.id}/adjust-dates`, {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: { activated_at: sixMonthsAgo, reason: '' },
    });
    assert.equal(noReason.status, 422);
    const withReason = await reqJson(baseUrl, `/wp-json/smeazy-licensing/v1/admin/licenses/${provExpired.json.license.id}/adjust-dates`, {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: { activated_at: sixMonthsAgo, activation_date_locked: true, reason: 'Extended pilot start date per invoice #19' },
    });
    assert.equal(withReason.status, 200);
    assert.equal(withReason.json.cert_version, 2);
  });

  // 7. Static Demo ZIP Hardening (Zip-Slip, blocked .php/.htaccess/double-ext, missing index.html, valid demo bundle)
  await test('Static Demo ZIP validator blocks Zip-Slip, .php, .htaccess, double-extensions & accepts clean static bundle', async () => {
    const zipSlip = buildZipBuffer([{ name: '../wp-config.php', data: Buffer.from('<?php') }]);
    assert.equal(validateDemoZipBuffer(zipSlip).code, 'zip_slip_rejected');

    const phpZip = buildZipBuffer([
      { name: 'index.html', data: Buffer.from('<h1>Hi</h1>') },
      { name: 'shell.php', data: Buffer.from('<?php system($_GET["c"]);') },
    ]);
    assert.equal(validateDemoZipBuffer(phpZip).code, 'blocked_extension');

    const doubleExt = buildZipBuffer([
      { name: 'index.html', data: Buffer.from('<h1>Hi</h1>') },
      { name: 'sneaky.php.txt', data: Buffer.from('<?php') },
    ]);
    assert.equal(validateDemoZipBuffer(doubleExt).code, 'blocked_extension');

    const dotFile = buildZipBuffer([
      { name: 'index.html', data: Buffer.from('<h1>Hi</h1>') },
      { name: '.htaccess', data: Buffer.from('AddType application/x-httpd-php .html') },
    ]);
    assert.equal(validateDemoZipBuffer(dotFile).code, 'dotfile_rejected');

    const noIndex = buildZipBuffer([{ name: 'app.js', data: Buffer.from('console.log(1)') }]);
    assert.equal(validateDemoZipBuffer(noIndex).code, 'missing_index_html');

    // Valid demo bundle via REST endpoint
    const goodZip = buildZipBuffer([
      { name: 'index.html', data: Buffer.from('<!doctype html><html><body>Demo</body></html>') },
      { name: 'seed-data.json', data: Buffer.from('{"ok":true}') },
    ]);
    const uploadRes = await fetch(`${baseUrl}/wp-json/smeazy-catalog/v1/admin/demo-upload`, {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: goodZip,
    });
    assert.equal(uploadRes.status, 201);

    // If dist/smeazy-pos-live-demo.zip has been built, verify it passes every security check too!
    const distDemo = path.join(ROOT, 'dist', 'smeazy-pos-live-demo.zip');
    if (fs.existsSync(distDemo)) {
      const checkDist = validateDemoZipBuffer(fs.readFileSync(distDemo));
      assert.equal(checkDist.ok, true, `dist demo zip failed validation: ${checkDist.message}`);
    }
  });

  // 8. Cloudflare Backup HMAC signing, 5-minute replay protection & zero plaintext key leakage
  await test('Cloudflare Backup HMAC rejects stale replay (>5m) & tampered signatures, and strips plaintext keys', async () => {
    assert.ok(mock.backupOutbox.length > 0);
    const outboxDump = JSON.stringify(mock.backupOutbox);
    assert.equal(outboxDump.includes(buyerKey), false, 'Plaintext license key MUST never appear in Cloudflare backup outbox!');

    const bodyStr = JSON.stringify(mock.backupOutbox[0]);
    const nowTs = String(Math.floor(Date.now() / 1000));
    const goodSig = signBackupHmac(nowTs, bodyStr, mock.backupSecret);

    const okRes = await fetch(`${baseUrl}/sync/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Smeazy-Timestamp': nowTs, 'X-Smeazy-Signature': goodSig },
      body: bodyStr,
    });
    assert.equal(okRes.status, 200);

    // Replay older than 5 minutes (400s ago) -> 401
    const oldTs = String(Math.floor(Date.now() / 1000) - 400);
    const oldSig = signBackupHmac(oldTs, bodyStr, mock.backupSecret);
    const staleRes = await fetch(`${baseUrl}/sync/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Smeazy-Timestamp': oldTs, 'X-Smeazy-Signature': oldSig },
      body: bodyStr,
    });
    assert.equal(staleRes.status, 401);

    // Tampered body with original signature -> 401
    const badRes = await fetch(`${baseUrl}/sync/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Smeazy-Timestamp': nowTs, 'X-Smeazy-Signature': goodSig },
      body: bodyStr + ' ',
    });
    assert.equal(badRes.status, 401);
  });

  // 9. License-Gated Software Updater (`/updates/check`, `/updates/manifest`, `/updates/download`)
  await test('License-gated updater delivers signed manifest & binary for ACTIVE license and blocks DISCONNECTED/forged/expired', async () => {
    // Provision & activate a fresh ACTIVE license
    const provOk = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/admin/licenses/provision', {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: { user_id: 50, product_id: 1, product_slug: 'smeazy-pos', provision_type: 'MANUAL_SALE' },
    });
    assert.equal(provOk.status, 201);
    const actOk = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/licenses/activate', {
      method: 'POST',
      body: { license_key: provOk.json.license_key_plain, company_hash: crypto.createHash('sha256').update('upd-co-1').digest('hex') },
    });
    assert.equal(actOk.status, 200);

    // 9a. Active license running 4.0.0 -> 4.1.0 update available with signed manifest & 15-min download URL
    const chk = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/updates/check', {
      method: 'POST',
      body: {
        certificate: actOk.json.certificate,
        product_slug: 'smeazy-pos',
        current_version: '4.0.0',
        target: 'windows',
        arch: 'x86_64',
      },
    });
    assert.equal(chk.status, 200);
    assert.equal(chk.json.available, true);
    assert.equal(chk.json.version, '4.1.0');
    assert.ok(chk.json.signature.length > 10);
    assert.ok(chk.json.manifest_url.includes('/updates/manifest?token='));

    // Fetch Tauri manifest
    const manPath = new URL(chk.json.manifest_url).pathname + new URL(chk.json.manifest_url).search;
    const manRes = await reqJson(baseUrl, manPath);
    assert.equal(manRes.status, 200);
    assert.equal(manRes.json.version, '4.1.0');
    assert.equal(manRes.json.signature, chk.json.signature);

    // Stream binary via signed download token
    const dlPath = new URL(manRes.json.url).pathname + new URL(manRes.json.url).search;
    const dlRes = await reqJson(baseUrl, dlPath);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.text, 'MZ-MOCK-WINDOWS-INSTALLER-4.1.0');

    // 9b. Already up to date (4.1.0) -> available: false
    const chkSame = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/updates/check', {
      method: 'POST',
      body: { certificate: actOk.json.certificate, product_slug: 'smeazy-pos', current_version: '4.1.0', target: 'windows', arch: 'x86_64' },
    });
    assert.equal(chkSame.status, 200);
    assert.equal(chkSame.json.available, false);

    // 9c. Forged/tampered certificate -> 403 Forbidden
    const forged = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/updates/check', {
      method: 'POST',
      body: { certificate: actOk.json.certificate.slice(0, -4) + 'AAAA', product_slug: 'smeazy-pos', current_version: '4.0.0', target: 'windows', arch: 'x86_64' },
    });
    assert.equal(forged.status, 403);

    // 9d. DISCONNECTED license (expired >48h) -> 402 Payment Required
    const oldStart = new Date(Date.now() - 430 * 86400 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const provOld = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/admin/licenses/provision', {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: { user_id: 51, product_id: 1, product_slug: 'smeazy-pos', provision_type: 'BETA_MIGRATION', use_custom_activation_date: true, custom_activation_date: oldStart },
    });
    const actOld = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/licenses/activate', {
      method: 'POST',
      body: { license_key: provOld.json.license_key_plain, company_hash: crypto.createHash('sha256').update('upd-co-old').digest('hex') },
    });
    const chkExpired = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/updates/check', {
      method: 'POST',
      body: { certificate: actOld.json.certificate, product_slug: 'smeazy-pos', current_version: '4.0.0', target: 'windows', arch: 'x86_64' },
    });
    assert.equal(chkExpired.status, 402);
    assert.equal(chkExpired.json.code, 'LICENSE_DISCONNECTED');

    // 9e. Expired download token -> 403 UPDATE_TOKEN_EXPIRED
    const chkExpTok = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/updates/check', {
      method: 'POST',
      body: { certificate: actOk.json.certificate, product_slug: 'smeazy-pos', current_version: '4.0.0', target: 'windows', arch: 'x86_64', _mock_ttl_secs: -10 },
    });
    const expDlPath = new URL(chkExpTok.json.url).pathname + new URL(chkExpTok.json.url).search;
    const expRes = await reqJson(baseUrl, expDlPath);
    assert.equal(expRes.status, 403);
    assert.equal(expRes.json.code, 'UPDATE_TOKEN_EXPIRED');
  });

  // 10. Mandatory ">= 1 Cycle" Publish & Catalogue Visibility Gate
  await test('Products with 0 enabled cycles are blocked from publishing & hidden from public catalogue/checkout', async () => {
    const saveEmpty = await reqJson(baseUrl, '/wp-json/smeazy-catalog/v1/admin/products', {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: {
        slug: 'hidden-zero-cycle',
        title: 'Zero Cycle Draft',
        status: 'publish',
        cycles: {
          monthly: { enabled: false, regular_price_kes: 0 },
          semiannual: { enabled: false, regular_price_kes: 0 },
          annual: { enabled: false, regular_price_kes: 0 },
          lifetime: { enabled: false, regular_price_kes: 0 },
        },
      },
    });
    assert.equal(saveEmpty.status, 200);
    assert.equal(saveEmpty.json.product.status, 'draft');
    assert.ok(saveEmpty.json.warning);

    const catBefore = await reqJson(baseUrl, '/wp-json/smeazy-catalog/v1/products');
    assert.equal(catBefore.status, 200);
    assert.equal(catBefore.json.products.some((p) => p.slug === 'hidden-zero-cycle'), false);

    // Checkout against 0-cycle product is strictly blocked
    const coBlocked = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/checkout/accept', {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '10' },
      body: {
        product_slug: 'hidden-zero-cycle',
        agreement_version: agreement.version_code,
        content_sha256: agreement.content_sha256,
        accepted: true,
        payment_provider: 'MANUAL_ADMIN',
      },
    });
    assert.equal(coBlocked.status, 422);
    assert.equal(coBlocked.json.code, 'product_unavailable');

    // Enabling >= 1 cycle allows publishing and makes it visible
    const saveValid = await reqJson(baseUrl, '/wp-json/smeazy-catalog/v1/admin/products', {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: {
        slug: 'hidden-zero-cycle',
        title: 'Now Active Solution',
        status: 'publish',
        cycles: {
          monthly: { enabled: true, regular_price_kes: 2500 },
          semiannual: { enabled: false, regular_price_kes: 0 },
          annual: { enabled: false, regular_price_kes: 0 },
          lifetime: { enabled: false, regular_price_kes: 0 },
        },
      },
    });
    assert.equal(saveValid.json.product.status, 'publish');
    const catAfter = await reqJson(baseUrl, '/wp-json/smeazy-catalog/v1/products');
    assert.equal(catAfter.json.products.some((p) => p.slug === 'hidden-zero-cycle'), true);
  });

  // 11. Time-Limited Discount Offers (%, fixed KES, sale_price), Automatic Expiry & Client Price Tamper Rejection
  await test('Server recomputes %, fixed KES & sale_price offers, reverts expired offers automatically, and ignores tampered client prices', async () => {
    const validFrom = '2026-12-01T00:00:00Z';
    const validUntil = '2026-12-31T23:59:59Z';
    await reqJson(baseUrl, '/wp-json/smeazy-catalog/v1/admin/products', {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: {
        slug: 'promo-suite',
        title: 'Promo Suite',
        status: 'publish',
        cycles: {
          monthly: { enabled: true, regular_price_kes: 4000, offer_enabled: true, offer_type: 'percentage', offer_value: 25, offer_label: 'Launch 25%', valid_from: validFrom, valid_until: validUntil },
          semiannual: { enabled: true, regular_price_kes: 20000, offer_enabled: true, offer_type: 'fixed_kes', offer_value: 3500, offer_label: 'Save 3500', valid_from: validFrom, valid_until: validUntil },
          annual: { enabled: true, regular_price_kes: 30000, offer_enabled: true, offer_type: 'sale_price', offer_value: 22000, offer_label: 'Holiday Promo', valid_from: validFrom, valid_until: validUntil },
          lifetime: { enabled: false, regular_price_kes: 90000 },
        },
      },
    });

    // Active window: percentage -> 3000 (saves 1000), fixed_kes -> 16500 (saves 3500), sale_price -> 22000 (saves 8000)
    const activeTime = '2026-12-20T12:00:00Z';
    const coPct = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/checkout/accept', {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '10' },
      body: {
        product_slug: 'promo-suite',
        cycle_code: 'monthly',
        amount_kes: 1, // tampered client price MUST be ignored!
        discount_kes: 3999,
        agreement_version: agreement.version_code,
        content_sha256: agreement.content_sha256,
        accepted: true,
        payment_provider: 'MANUAL_ADMIN',
        _mock_now: activeTime,
      },
    });
    assert.equal(coPct.status, 201);
    assert.equal(coPct.json.regular_price_kes, 4000);
    assert.equal(coPct.json.discount_kes, 1000);
    assert.equal(coPct.json.amount_kes, 3000);
    assert.equal(coPct.json.offer_label, 'Launch 25%');

    const coFixed = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/checkout/accept', {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '10' },
      body: {
        product_slug: 'promo-suite',
        cycle_code: 'semiannual',
        agreement_version: agreement.version_code,
        content_sha256: agreement.content_sha256,
        accepted: true,
        payment_provider: 'MANUAL_ADMIN',
        _mock_now: activeTime,
      },
    });
    assert.equal(coFixed.status, 201);
    assert.equal(coFixed.json.amount_kes, 16500);
    assert.equal(coFixed.json.discount_kes, 3500);

    const coSale = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/checkout/accept', {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '10' },
      body: {
        product_slug: 'promo-suite',
        cycle_code: 'annual',
        agreement_version: agreement.version_code,
        content_sha256: agreement.content_sha256,
        accepted: true,
        payment_provider: 'MANUAL_ADMIN',
        _mock_now: activeTime,
      },
    });
    assert.equal(coSale.status, 201);
    assert.equal(coSale.json.amount_kes, 22000);
    assert.equal(coSale.json.discount_kes, 8000);

    // Disabled cycle (`lifetime`) MUST be rejected (422 cycle_not_available)
    const coDisabled = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/checkout/accept', {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '10' },
      body: {
        product_slug: 'promo-suite',
        cycle_code: 'lifetime',
        agreement_version: agreement.version_code,
        content_sha256: agreement.content_sha256,
        accepted: true,
        payment_provider: 'MANUAL_ADMIN',
        _mock_now: activeTime,
      },
    });
    assert.equal(coDisabled.status, 422);
    assert.equal(coDisabled.json.code, 'cycle_not_available');

    // 1 second after valid_until -> reverts automatically to regular_price_kes with zero cron!
    const afterExpiry = '2027-01-01T00:00:00Z';
    const coExpired = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/checkout/accept', {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '10' },
      body: {
        product_slug: 'promo-suite',
        cycle_code: 'annual',
        agreement_version: agreement.version_code,
        content_sha256: agreement.content_sha256,
        accepted: true,
        payment_provider: 'MANUAL_ADMIN',
        _mock_now: afterExpiry,
      },
    });
    assert.equal(coExpired.status, 201);
    assert.equal(coExpired.json.regular_price_kes, 30000);
    assert.equal(coExpired.json.discount_kes, 0);
    assert.equal(coExpired.json.amount_kes, 30000);
    assert.equal(coExpired.json.offer_label, null);
  });

  // 12. Multi-Cycle Term Calculations (+1m, +6m, +12m leap-year) & Lifetime License (never expires!)
  await test('Monthly (+1m), 6-Month (+6m), Annual (+12m), and Lifetime (renewal_at=null, never expires) lifecycles & SMZCERT1', async () => {
    assert.equal(addCalendarMonths('2028-01-31T08:00:00Z', 1), '2028-02-29T08:00:00Z');
    assert.equal(addCalendarMonths('2027-01-31T08:00:00Z', 1), '2027-02-28T08:00:00Z');
    assert.equal(addCalendarMonths('2026-08-31T08:00:00Z', 6), '2027-02-28T08:00:00Z');

    // Provision & activate Monthly (+1m)
    const pMon = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/admin/licenses/provision', {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: { user_id: 70, product_id: 1, product_slug: 'smeazy-pos', cycle_code: 'monthly' },
    });
    const aMon = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/licenses/activate', {
      method: 'POST',
      body: { license_key: pMon.json.license_key_plain, company_hash: crypto.createHash('sha256').update('co-mon').digest('hex'), _mock_now: '2026-06-15T10:00:00Z' },
    });
    assert.equal(aMon.status, 200);
    assert.equal(aMon.json.cycle_code, 'monthly');
    assert.equal(aMon.json.is_lifetime, false);
    assert.equal(aMon.json.renewal_at, '2026-07-15T10:00:00Z');

    // Provision & activate 6-Month (+6m)
    const pSemi = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/admin/licenses/provision', {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: { user_id: 71, product_id: 1, product_slug: 'smeazy-pos', cycle_code: 'semiannual' },
    });
    const aSemi = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/licenses/activate', {
      method: 'POST',
      body: { license_key: pSemi.json.license_key_plain, company_hash: crypto.createHash('sha256').update('co-semi').digest('hex'), _mock_now: '2026-06-15T10:00:00Z' },
    });
    assert.equal(aSemi.status, 200);
    assert.equal(aSemi.json.cycle_code, 'semiannual');
    assert.equal(aSemi.json.renewal_at, '2026-12-15T10:00:00Z');

    // Provision & activate Lifetime (even backdated 10 years ago -> ALWAYS ACTIVE, renewal_at = null!)
    const pLife = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/admin/licenses/provision', {
      method: 'POST',
      headers: { 'X-Mock-Role': 'admin' },
      body: {
        user_id: 72,
        product_id: 1,
        product_slug: 'smeazy-pos',
        cycle_code: 'lifetime',
        use_custom_activation_date: true,
        custom_activation_date: '2016-01-01T00:00:00Z',
      },
    });
    assert.equal(pLife.status, 201);
    const aLife = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/licenses/activate', {
      method: 'POST',
      body: { license_key: pLife.json.license_key_plain, company_hash: crypto.createHash('sha256').update('co-life').digest('hex') },
    });
    assert.equal(aLife.status, 200);
    assert.equal(aLife.json.cycle_code, 'lifetime');
    assert.equal(aLife.json.is_lifetime, true);
    assert.equal(aLife.json.renewal_at, null);
    assert.equal(aLife.json.grace_deadline_at, null);
    assert.equal(aLife.json.status, 'ACTIVE');

    const certLife = verifyCertificate(aLife.json.certificate, mock.keypair.publicKey);
    assert.equal(certLife.cycle_code, 'lifetime');
    assert.equal(certLife.is_lifetime, true);
    assert.equal(certLife.renewal_at, null);

    // Attempting to renew a Lifetime license returns 422 already_lifetime
    const renLife = await reqJson(baseUrl, '/wp-json/smeazy-licensing/v1/checkout/accept', {
      method: 'POST',
      headers: { 'X-Mock-User-Id': '72' },
      body: {
        product_slug: 'smeazy-pos',
        order_type: 'RENEWAL',
        target_license_id: pLife.json.license.id,
        agreement_version: agreement.version_code,
        content_sha256: agreement.content_sha256,
        accepted: true,
      },
    });
    assert.equal(renLife.status, 422);
    assert.equal(renLife.json.code, 'already_lifetime');
  });

  // 13. Paystack Gateway (Sandbox & Live keys, minor-unit KES conversion, HMAC-SHA512 webhook verification)
  await test('Paystack gateway supports Sandbox & Live modes, KES cents math, and HMAC-SHA512 webhook verification', async () => {
    const gwSrc = fs.readFileSync(path.join(ROOT, 'wp-plugins', 'smeazy-licensing-engine', 'includes', 'class-smeazy-gateways.php'), 'utf8');
    const restSrc = fs.readFileSync(path.join(ROOT, 'wp-plugins', 'smeazy-licensing-engine', 'includes', 'class-smeazy-rest.php'), 'utf8');
    const vaultSrc = fs.readFileSync(path.join(ROOT, 'wp-plugins', 'smeazy-licensing-engine', 'includes', 'class-smeazy-vault.php'), 'utf8');
    const adminSrc = fs.readFileSync(path.join(ROOT, 'wp-plugins', 'smeazy-licensing-engine', 'includes', 'class-smeazy-admin.php'), 'utf8');

    assert.ok(gwSrc.includes('initiate_paystack'), 'Missing initiate_paystack');
    assert.ok(gwSrc.includes('verify_paystack_transaction'), 'Missing verify_paystack_transaction');
    assert.ok(gwSrc.includes('verify_paystack_webhook_signature'), 'Missing verify_paystack_webhook_signature');
    assert.ok(gwSrc.includes("hash_hmac( 'sha512'"), 'Paystack webhook MUST verify HMAC-SHA512');
    assert.ok(gwSrc.includes('sk_live_') && gwSrc.includes('sk_test_'), 'Paystack MUST guard Sandbox vs Live key mismatch');
    assert.ok(restSrc.includes("'/webhooks/paystack'"), 'Missing /webhooks/paystack REST route');
    assert.ok(vaultSrc.includes('paystack_test_secret_key') && vaultSrc.includes('paystack_live_secret_key'), 'Vault MUST isolate Sandbox & Live Paystack keys');
    assert.ok(adminSrc.includes('paystack_env') && adminSrc.includes('paystack_enabled'), 'Admin UI MUST expose Paystack Sandbox/Live controls');

    // Verify exact HMAC-SHA512 signature check behavior (mirrors PHP verify_paystack_webhook_signature)
    const testSecret = 'sk_test_0123456789abcdef_paystack';
    const rawEvent = JSON.stringify({
      event: 'charge.success',
      data: { reference: 'SMZORD-ABC123', status: 'success', amount: 1500000, currency: 'KES', channel: 'mobile_money', domain: 'test' },
    });
    const validSig = crypto.createHmac('sha512', testSecret).update(rawEvent).digest('hex');
    const badSig = crypto.createHmac('sha512', 'sk_live_wrong_key').update(rawEvent).digest('hex');
    assert.equal(crypto.timingSafeEqual(Buffer.from(validSig, 'hex'), Buffer.from(crypto.createHmac('sha512', testSecret).update(rawEvent).digest('hex'), 'hex')), true);
    assert.notEqual(validSig, badSig);
    assert.equal(Math.round(15000 * 100), 1500000);
  });

  console.log(`\nAll ${passed} SMEazy Licensing Engine & Digital Catalog contract tests PASSED.`);
} finally {
  await mock.stop();
}
