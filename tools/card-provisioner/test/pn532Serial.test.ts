import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CMD_GET_FIRMWARE_VERSION,
  CMD_SAM_CONFIGURATION,
  Pn532SerialClient,
  SimulatedPn532M1Transport,
  assertSafeMifareWriteBlock,
  buildHsuFrame,
  classifyCardType,
  tryParseHsuResponse,
} from '../src/pn532Serial.ts';

test('PN532 HSU framing, ACK stripping, and MIFARE Classic 1K safety guardrails', () => {
  const frame = buildHsuFrame(CMD_SAM_CONFIGURATION, new Uint8Array([0x01, 0x14, 0x01]));
  assert.deepEqual(
    Array.from(frame),
    [0x00, 0x00, 0xff, 0x05, 0xfb, 0xd4, 0x14, 0x01, 0x14, 0x01, 0x02, 0x00],
  );

  // ACK + GetFirmwareVersion (IC=0x32, FW 1.6)
  const raw = new Uint8Array([
    0x00, 0x00, 0xff, 0x00, 0xff, 0x00,
    0x00, 0x00, 0xff, 0x06, 0xfa, 0xd5, 0x03, 0x32, 0x01, 0x06, 0x07, 0xe8, 0x00,
  ]);
  const payload = tryParseHsuResponse(raw, CMD_GET_FIRMWARE_VERSION);
  assert.deepEqual(Array.from(payload ?? []), [0x32, 0x01, 0x06, 0x07]);

  assert.throws(() => assertSafeMifareWriteBlock(0), /Block 0/);
  assert.throws(() => assertSafeMifareWriteBlock(3), /Sector Trailer/);
  assert.throws(() => assertSafeMifareWriteBlock(7), /Sector Trailer/);
  assert.throws(() => assertSafeMifareWriteBlock(11), /Sector Trailer/);
  assert.doesNotThrow(() => assertSafeMifareWriteBlock(4));

  assert.equal(classifyCardType(0x08, 4), 'MIFARE_CLASSIC_1K');
  assert.equal(classifyCardType(0x18, 4), 'MIFARE_CLASSIC_1K');
  assert.equal(classifyCardType(0x00, 7), 'NTAG21X');
});

test('PN532 resilient M1 auth re-selects after HALT (0x14), writes Block 4, and verifies read-back', async () => {
  const transport = new SimulatedPn532M1Transport({
    uidHex: 'A1B2C3D4',
    sak: 0x08,
    keyMode: 'ndef',
  });
  const client = new Pn532SerialClient(transport);

  await client.wakeup();
  const fw = await client.getFirmwareVersion();
  assert.equal(fw, 'PN532 (IC 0x32, FW 1.6)');
  await client.configureSam();

  const tokenHex = '9F123456789ABCDE0123456789ABCDEF';
  const res = await client.provisionMifareBlock4(tokenHex, 'A1B2C3D4');
  assert.equal(res.ok, true);
  assert.equal(res.uid, 'A1B2C3D4');
  assert.equal(res.blockWritten, 4);
  assert.equal(res.block4TokenHex, tokenHex);
  assert.equal(res.authKeyUsed, 'Key A (D3F7..F7)');
  assert.equal(res.verified, true);
  assert.ok(transport.reselectCount >= 3, 'Must re-select card after HALT on failed default keys');

  const read = await client.readMifareBlock4();
  assert.equal(read.uid, 'A1B2C3D4');
  assert.equal(read.isBlank, false);
  assert.equal(read.block4TokenHex, tokenHex);
});
