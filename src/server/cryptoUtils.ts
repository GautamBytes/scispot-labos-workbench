import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { OfflineVerifyResult } from '../shared/types.js';

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function makeDeterministicId(prefix: string, seed: string): string {
  return `${prefix}_${sha256Hex(seed).slice(0, 12)}`;
}

export interface SigningKeyPaths {
  privateKeyPath: string;
  publicKeyPath: string;
  publicKeyFingerprint: string;
}

export function ensureRuntimeSigningKeypair(keyDir: string): SigningKeyPaths {
  fs.mkdirSync(keyDir, { recursive: true });
  const privateKeyPath = path.join(keyDir, 'evidence-signing-private.pem');
  const publicKeyPath = path.join(keyDir, 'trusted-public.pem');

  if (!fs.existsSync(privateKeyPath) || !fs.existsSync(publicKeyPath)) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    fs.writeFileSync(privateKeyPath, privateKey, { mode: 0o600 });
    fs.writeFileSync(publicKeyPath, publicKey, { mode: 0o644 });
  }

  const pubPem = fs.readFileSync(publicKeyPath, 'utf8');
  return {
    privateKeyPath,
    publicKeyPath,
    publicKeyFingerprint: sha256Hex(pubPem).slice(0, 16),
  };
}

export function signManifestBytes(manifestBytes: Buffer, privateKeyPath: string): string {
  const privateKeyPem = fs.readFileSync(privateKeyPath, 'utf8');
  const signature = crypto.sign(null, manifestBytes, privateKeyPem);
  return signature.toString('base64');
}

export interface BundleManifestFileEntry {
  relativePath: string;
  sha256: string;
  bytes: number;
}

export interface BundleManifest {
  manifestVersion: string;
  bundleId: string;
  correctionId: string;
  generatedAt: string;
  signingAlgorithm: 'Ed25519';
  publicKeyFingerprint: string;
  files: BundleManifestFileEntry[];
}

export function verifyBundleOffline(
  bundleDir: string,
  trustedPublicKeyPath: string
): OfflineVerifyResult {
  if (!fs.existsSync(trustedPublicKeyPath)) {
    return {
      valid: false,
      reason: `Trusted public key file not found at ${trustedPublicKeyPath}`,
      publicKeyFingerprint: '',
      checkedFiles: 0,
      signatureValid: false,
      hashMismatches: [],
      manifestSha256: '',
    };
  }

  const pubPem = fs.readFileSync(trustedPublicKeyPath, 'utf8');
  const publicKeyFingerprint = sha256Hex(pubPem).slice(0, 16);

  const manifestPath = path.join(bundleDir, 'manifest.json');
  const sigPath = path.join(bundleDir, 'manifest.sig');

  if (!fs.existsSync(manifestPath)) {
    return {
      valid: false,
      reason: 'manifest.json is missing from evidence bundle',
      publicKeyFingerprint,
      checkedFiles: 0,
      signatureValid: false,
      hashMismatches: ['manifest.json (missing)'],
      manifestSha256: '',
    };
  }
  if (!fs.existsSync(sigPath)) {
    return {
      valid: false,
      reason: 'manifest.sig is missing from evidence bundle',
      publicKeyFingerprint,
      checkedFiles: 0,
      signatureValid: false,
      hashMismatches: ['manifest.sig (missing)'],
      manifestSha256: '',
    };
  }

  const manifestBytes = fs.readFileSync(manifestPath);
  const manifestSha256 = sha256Hex(manifestBytes);
  const sigBase64 = fs.readFileSync(sigPath, 'utf8').trim();

  let signatureValid = false;
  try {
    signatureValid = crypto.verify(
      null,
      manifestBytes,
      pubPem,
      Buffer.from(sigBase64, 'base64')
    );
  } catch {
    signatureValid = false;
  }

  let manifest: BundleManifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8')) as BundleManifest;
  } catch {
    return {
      valid: false,
      reason: 'manifest.json is not valid JSON',
      publicKeyFingerprint,
      checkedFiles: 0,
      signatureValid: false,
      hashMismatches: ['manifest.json (invalid JSON)'],
      manifestSha256,
    };
  }

  const hashMismatches: string[] = [];
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  for (const entry of files) {
    const absPath = path.resolve(bundleDir, entry.relativePath);
    if (!absPath.startsWith(path.resolve(bundleDir) + path.sep)) {
      hashMismatches.push(`${entry.relativePath} (invalid path traversal)`);
      continue;
    }
    if (!fs.existsSync(absPath)) {
      hashMismatches.push(`${entry.relativePath} (missing file)`);
      continue;
    }
    const actualBytes = fs.readFileSync(absPath);
    const actualHash = sha256Hex(actualBytes);
    if (actualHash !== entry.sha256) {
      hashMismatches.push(
        `${entry.relativePath} (expected ${entry.sha256.slice(0, 12)}, got ${actualHash.slice(0, 12)})`
      );
    }
  }

  if (!signatureValid) {
    return {
      valid: false,
      reason:
        hashMismatches.length === 0
          ? 'Ed25519 signature verification failed against trusted public key (manifest.json was modified or re-hashed without the trusted signing key).'
          : 'Ed25519 signature verification failed AND bundle file hashes disagree with manifest.json.',
      publicKeyFingerprint,
      checkedFiles: files.length,
      signatureValid: false,
      hashMismatches,
      manifestSha256,
    };
  }

  if (hashMismatches.length > 0) {
    return {
      valid: false,
      reason: `Manifest signature matched, but ${hashMismatches.length} bundled file(s) failed SHA-256 integrity checks.`,
      publicKeyFingerprint,
      checkedFiles: files.length,
      signatureValid: true,
      hashMismatches,
      manifestSha256,
    };
  }

  return {
    valid: true,
    reason: `Verified Ed25519 signature against trusted public key (${publicKeyFingerprint}) and confirmed SHA-256 digests for all ${files.length} bundled files.`,
    publicKeyFingerprint,
    checkedFiles: files.length,
    signatureValid: true,
    hashMismatches: [],
    manifestSha256,
  };
}
