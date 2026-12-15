/**
 * Desktop RFID Provisioning CLI Companion (USB-Serial PN532 CH340 + Optional ACR122U).
 *
 * Supports:
 * - `--simulate-m1` (default): Simulates PN532 USB-Serial MIFARE Classic 1K Block 4 write + read-back verification.
 * - `--simulate-ntag`: Simulates NTAG 21x ACR122U NDEF ASCII mirror provisioning.
 * - `--ports`: Lists detected serial ports and highlights CH340 (`VID:1A86 PID:7523`).
 */

import {
  buildNtag21xWritePlan,
  parseNtag21xTapPayload,
} from '../../../modules/members-program/src/ntag21x.ts';
import {
  SimulatedNtag21xTag,
  buildAcr122uProvisionApdus,
} from './acr122u.ts';
import {
  Pn532SerialClient,
  SimulatedPn532M1Transport,
  discoverPn532SerialPorts,
} from './pn532Serial.ts';

async function main() {
  const args = new Set(process.argv.slice(2));

  if (args.has('--ports')) {
    const discovered = await discoverPn532SerialPorts();
    console.log('Detected USB-Serial ports:', JSON.stringify(discovered, null, 2));
    return;
  }

  if (args.has('--simulate-m1') || args.size === 0) {
    const transport = new SimulatedPn532M1Transport({
      uidHex: 'A1B2C3D4',
      sak: 0x08,
      keyMode: 'ndef',
    });
    const client = new Pn532SerialClient(transport);
    await client.wakeup();
    const fw = await client.getFirmwareVersion();
    await client.configureSam();
    const tokenHex = '9F123456789ABCDE0123456789ABCDEF';
    const provisioned = await client.provisionMifareBlock4(tokenHex, 'A1B2C3D4');
    const read = await client.readMifareBlock4();

    console.log('SMEazy USB-Serial PN532 MIFARE Classic 1K Provisioner (Simulation Mode)');
    console.log(`- Reader: ${fw} | Baud: 115200 | CH340 VID:1A86 PID:7523`);
    console.log(`- Card: ${provisioned.chipType} | UID: ${provisioned.uid} | SAK: 0x0${provisioned.sak.toString(16)}`);
    console.log(`- Auth Key: ${provisioned.authKeyUsed} (auto-reselects on 0x14 HALT)`);
    console.log(`- Block 4 Written & Verified: ${read.block4TokenHex}`);
    return;
  }

  if (args.has('--simulate') || args.has('--simulate-ntag')) {
    const tag = new SimulatedNtag21xTag('04A1B2C3D4E5F6', 'NTAG215');
    const plan = buildNtag21xWritePlan({
      chipType: 'NTAG215',
      tapBaseUrl: 'https://members.smeazypos.app',
      cardToken: 'demoToken0123456789ABCDEFabcdef1',
      pwdHex: 'A1B2C3D4',
      packHex: '99AA',
      expectedUid: tag.uid,
    });
    const apdus = buildAcr122uProvisionApdus(plan);
    tag.applyWritePlan(plan);
    const tap1 = tag.tap();
    const tap2 = tag.tap();
    const parsed = parseNtag21xTapPayload(tap2.ndefUri ?? '');

    console.log('SMEazy NTAG 21x ACR122U Provisioner (Simulation Mode)');
    console.log(`- Chip: ${tag.chipType} | UID: ${tag.uid} | APDU commands: ${apdus.length}`);
    console.log(`- Mirror position: page 0x${plan.mirrorPage.toString(16)} byte ${plan.mirrorByte}`);
    console.log(`- Tap #1 URI: ${tap1.ndefUri}`);
    console.log(`- Tap #2 URI: ${tap2.ndefUri}`);
    console.log(`- Parsed Tap #2: uid=${parsed.uid}, ctr=${parsed.ctr}, token=${parsed.cardToken.slice(0, 10)}...`);
    return;
  }

  console.log('Usage: npm run provision:simulate | --simulate-m1 | --simulate-ntag | --ports');
  console.log('For live desktop provisioning, open SMEazy POS -> Members -> NFC Card Provisioner with your USB PN532 plugged in.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
