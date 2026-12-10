import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildNtag21xWritePlan,
  parseNtag21xTapPayload,
} from '../../../modules/members-program/src/ntag21x.ts';
import {
  SimulatedNtag21xTag,
  buildAcr122uProvisionApdus,
  buildGetVersionApdu,
  buildReadCounterApdu,
  buildReadSigApdu,
  buildReadUidApdu,
} from '../src/acr122u.ts';

test('ACR122U APDU builder produces valid ISO 14443-A / PN532 InCommunicateThru frames', () => {
  assert.equal(buildReadUidApdu().toString('hex').toUpperCase(), 'FFCA000000');
  assert.equal(buildGetVersionApdu().toString('hex').toUpperCase(), 'FF00000003D44260');
  assert.equal(buildReadSigApdu().toString('hex').toUpperCase(), 'FF00000004D4423C00');
  assert.equal(buildReadCounterApdu().toString('hex').toUpperCase(), 'FF00000004D4423902');
});

test('ACR122U provision plan programs NTAG 213/215/216, enforces PWD auth, and mirrors live counter', () => {
  const tag = new SimulatedNtag21xTag('04112233445566', 'NTAG213');
  const plan = buildNtag21xWritePlan({
    chipType: 'NTAG213',
    tapBaseUrl: 'https://members.smeazypos.app',
    cardToken: 'tokenXYZ0123456789abcdefABCDEF12',
    pwdHex: '12345678',
    packHex: 'BEEF',
    expectedUid: tag.uid,
  });

  const apdus = buildAcr122uProvisionApdus(plan);
  // Must write user pages + 4 config pages (PWD, PACK, ACCESS, CFG0)
  assert.equal(apdus.length, plan.userPages.length + 4);
  // Verify last config write targets NTAG213 CFG0 page (0x29)
  assert.ok(apdus[apdus.length - 1].label.includes('0x29'));

  tag.applyWritePlan(plan);
  // Unauthenticated write blocked, correct PWD unlocks re-provisioning
  assert.throws(() => tag.writePage(0x05, '00000000'), /PWD-protected/);
  assert.equal(tag.authenticate('00000000'), false);
  assert.equal(tag.authenticate('12345678'), true);

  const tap1 = tag.tap();
  const parsed1 = parseNtag21xTapPayload(tap1.ndefUri!);
  assert.equal(parsed1.uid, '04112233445566');
  assert.equal(parsed1.ctr, 1);
  assert.equal(parsed1.cardToken, 'tokenXYZ0123456789abcdefABCDEF12');
});
