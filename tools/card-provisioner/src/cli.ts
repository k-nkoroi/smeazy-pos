/**
 * Optional Desktop ACR122U NTAG 21x Provisioning CLI.
 *
 * Primary provisioning is built directly into SMEazy POS on any NFC Android smartphone.
 * This CLI is provided as a desktop companion for reception PCs using a USB ACR122U reader,
 * plus a `--simulate` mode for offline verification without hardware plugged in.
 */

import {
  buildNtag21xWritePlan,
  parseNtag21xTapPayload,
} from '../../../modules/members-program/src/ntag21x.ts';
import {
  SimulatedNtag21xTag,
  buildAcr122uProvisionApdus,
} from './acr122u.ts';

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--simulate') || args.size === 0) {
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

  console.log('Usage: npm run provision:simulate');
  console.log('For live NFC card provisioning with zero external hardware, open SMEazy POS -> Members NFC on an NFC-enabled Android smartphone.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
