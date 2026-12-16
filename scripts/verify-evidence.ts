import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  exportSignedEvidenceBundle,
  recordCalibrationCorrection,
  runTamperAndRehashVerification,
} from '../src/server/calibrationEngine.js';
import { verifyBundleOffline } from '../src/server/cryptoUtils.js';
import { openRuntimeContext } from '../src/server/db.js';

function parseArgs(argv: string[]): { bundle?: string; pubkey?: string; selfTest: boolean } {
  let bundle: string | undefined;
  let pubkey: string | undefined;
  let selfTest = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--bundle' && argv[i + 1]) {
      bundle = argv[++i];
    } else if (argv[i] === '--pubkey' && argv[i + 1]) {
      pubkey = argv[++i];
    } else if (argv[i] === '--self-test') {
      selfTest = true;
    }
  }
  return { bundle, pubkey, selfTest: selfTest || (!bundle && !pubkey) };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (!args.selfTest) {
    if (!args.bundle || !args.pubkey) {
      console.error('Usage: npm run verify:evidence -- --bundle <dir> --pubkey <path>');
      process.exit(2);
    }
    const result = verifyBundleOffline(path.resolve(args.bundle), path.resolve(args.pubkey));
    console.log(JSON.stringify(result, null, 2));
    if (!result.valid) {
      process.exit(1);
    }
    return;
  }

  // Self-test mode: disposable local DB + Ed25519 keypair outside repo -> export -> verify valid -> tamper + rehash manifest -> verify rejected
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scispot-evidence-verify-'));
  const ctx = openRuntimeContext({
    dbPath: path.join(tmpDir, 'evidence.db'),
    signingKeyDir: path.join(tmpDir, 'keys'),
  });

  try {
    const corr = recordCalibrationCorrection(ctx);
    assert.equal(corr.affectedDraftCount, 2);
    assert.equal(corr.affectedReleasedCount, 2);

    const exported = exportSignedEvidenceBundle(ctx, corr.correction.correctionId);
    const offlinePass = verifyBundleOffline(
      exported.bundle.bundleDir,
      exported.bundle.trustedPublicKeyPath
    );
    assert.equal(offlinePass.valid, true, 'Original Ed25519 signed bundle must verify valid');
    assert.equal(offlinePass.signatureValid, true);
    assert.deepEqual(offlinePass.hashMismatches, []);
    console.log(
      `PASS [Offline Ed25519 Verifier] Original bundle ${exported.bundle.bundleId} verified VALID (${offlinePass.checkedFiles} files, pubkey ${offlinePass.publicKeyFingerprint})`
    );

    const tamper = runTamperAndRehashVerification(ctx, exported.bundle.bundleId);
    assert.equal(tamper.manifestRehashed, true);
    assert.deepEqual(tamper.tamperedVerification.hashMismatches, []);
    assert.equal(tamper.tamperedVerification.signatureValid, false);
    assert.equal(tamper.tamperedVerification.valid, false);
    console.log(
      `PASS [Offline Ed25519 Verifier] Edited ${tamper.tamperedFile} + recomputed manifest.json still FAILED Ed25519 signature verification`
    );

    // Pre-sign guard check: altering a released report file BEFORE export must reject and create 0 new bundles
    const bundlesBefore = fs.readdirSync(ctx.exportsDir).length;
    const report401 = path.join(ctx.releasedReportsDir, 'RPT-MT-2026-401_rev1.txt');
    fs.appendFileSync(report401, '\n[ALTERED BEFORE SIGNING]\n', 'utf8');
    let rejectedPreSign = false;
    try {
      exportSignedEvidenceBundle(ctx, corr.correction.correctionId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(msg.includes('digest mismatch'), `Unexpected pre-sign error: ${msg}`);
      rejectedPreSign = true;
    }
    assert.equal(rejectedPreSign, true, 'Pre-sign export must reject mismatched released report bytes');
    assert.equal(
      fs.readdirSync(ctx.exportsDir).length,
      bundlesBefore,
      'Failed pre-sign export must leave zero new bundle directories'
    );
    console.log(
      'PASS [Pre-Sign Digest Guard] Altered released report before export rejected with 0 signed bundles created'
    );
  } finally {
    ctx.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Evidence verification failed:', err);
  process.exit(1);
});
