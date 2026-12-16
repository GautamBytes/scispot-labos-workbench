import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CalibrationCorrectionNotice,
  CalibrationCorrectionRecord,
  CalibrationHoldRecord,
  CalibrationReportRecord,
  CalibrationStateResponse,
  CalibrationStatus,
  EvidenceBundleRecord,
  OfflineVerifyResult,
  ReportDeliveryRecord,
  ReportStatus,
} from '../shared/types.js';
import {
  canonicalJson,
  makeDeterministicId,
  sha256Hex,
  signManifestBytes,
  verifyBundleOffline,
  type BundleManifest,
  type BundleManifestFileEntry,
} from './cryptoUtils.js';
import { runInTransaction, type RuntimeContext } from './db.js';
import { DEFAULT_CORRECTION_SPEC } from './fixtures.js';

function parseIsoInstant(iso: string, label: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    const err = new Error(`Invalid UTC timestamp for ${label}: "${iso}"`);
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }
  return ms;
}

export function recordCalibrationCorrection(
  ctx: RuntimeContext,
  input?: {
    equipmentId?: string;
    correctedStatus?: CalibrationStatus;
    windowStartUtc?: string;
    windowEndUtc?: string;
    reason?: string;
    recordedBy?: string;
  }
): {
  deduplicated: boolean;
  correction: CalibrationCorrectionRecord;
  affectedDraftCount: number;
  affectedReleasedCount: number;
  state: CalibrationStateResponse;
} {
  const equipmentId = input?.equipmentId?.trim() || DEFAULT_CORRECTION_SPEC.equipmentId;
  const correctedStatus = input?.correctedStatus ?? DEFAULT_CORRECTION_SPEC.correctedStatus;
  const windowStartUtc = input?.windowStartUtc?.trim() || DEFAULT_CORRECTION_SPEC.windowStartUtc;
  const windowEndUtc = input?.windowEndUtc?.trim() || DEFAULT_CORRECTION_SPEC.windowEndUtc;
  const reason = input?.reason?.trim() || DEFAULT_CORRECTION_SPEC.reason;
  const recordedBy = input?.recordedBy?.trim() || 'Dr. Elena Vance (QA_LEAD)';

  const startMs = parseIsoInstant(windowStartUtc, 'windowStartUtc');
  const endMs = parseIsoInstant(windowEndUtc, 'windowEndUtc');
  if (endMs < startMs) {
    const err = new Error('windowEndUtc must be greater than or equal to windowStartUtc.');
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }

  const correctionKey = sha256Hex(
    canonicalJson({
      equipmentId,
      correctedStatus,
      windowStartUtc,
      windowEndUtc,
      reason,
    })
  );

  const txResult = runInTransaction(ctx.db, () => {
    const eqRow = ctx.db
      .prepare(`SELECT equipment_id, equipment_name FROM equipment_records WHERE equipment_id = ?`)
      .get(equipmentId) as { equipment_id: string; equipment_name: string } | undefined;

    if (!eqRow) {
      const err = new Error(`Equipment unit not found: ${equipmentId}`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const existing = ctx.db
      .prepare(
        `SELECT correction_id, correction_key, equipment_id, corrected_status,
                window_start_utc, window_end_utc, reason, recorded_by, recorded_at, reapply_count
           FROM calibration_corrections
          WHERE correction_key = ?`
      )
      .get(correctionKey) as
      | {
          correction_id: string;
          correction_key: string;
          equipment_id: string;
          corrected_status: CalibrationStatus;
          window_start_utc: string;
          window_end_utc: string;
          reason: string;
          recorded_by: string;
          recorded_at: string;
          reapply_count: number;
        }
      | undefined;

    if (existing) {
      ctx.db
        .prepare(
          `UPDATE calibration_corrections SET reapply_count = reapply_count + 1 WHERE correction_id = ?`
        )
        .run(existing.correction_id);

      const holdCnt = (
        ctx.db
          .prepare(`SELECT COUNT(*) AS cnt FROM calibration_holds WHERE correction_id = ?`)
          .get(existing.correction_id) as { cnt: number }
      ).cnt;
      const noticeCnt = (
        ctx.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM calibration_correction_notices WHERE correction_id = ?`
          )
          .get(existing.correction_id) as { cnt: number }
      ).cnt;

      return {
        deduplicated: true,
        correctionId: existing.correction_id,
        affectedDraftCount: holdCnt,
        affectedReleasedCount: noticeCnt,
      };
    }

    const now = new Date().toISOString();
    const correctionId = makeDeterministicId('cal', correctionKey);

    ctx.db
      .prepare(
        `INSERT INTO calibration_corrections (
          correction_id, correction_key, equipment_id, corrected_status,
          window_start_utc, window_end_utc, reason, recorded_by, recorded_at, reapply_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .run(
        correctionId,
        correctionKey,
        equipmentId,
        correctedStatus,
        windowStartUtc,
        windowEndUtc,
        reason,
        recordedBy,
        now
      );

    // Atomically advance the shared equipment record's monotonic revision along with its calibration status
    // so any previously approved Scibot change plan expecting the earlier revision aborts with 0/5 writes.
    ctx.db
      .prepare(
        `UPDATE equipment_records
            SET calibration_status = ?,
                revision = revision + 1,
                updated_at = ?,
                updated_by = ?
          WHERE equipment_id = ?`
      )
      .run(correctedStatus, now, `calibration_correction:${correctionId}`, equipmentId);

    // Traverse dependency graph: Equipment -> Usage Runs -> Measurements -> Reports
    const candidateRows = ctx.db
      .prepare(
        `SELECT r.report_id, r.report_revision, r.title, r.status, r.file_path, r.original_file_sha256,
                m.measurement_id, u.run_id, u.equipment_id, u.used_at
           FROM reports r
           JOIN measurements m ON m.measurement_id = r.measurement_id
           JOIN equipment_usage_runs u ON u.run_id = m.run_id
          WHERE u.equipment_id = ?
          ORDER BY u.used_at ASC, r.report_id ASC`
      )
      .all(equipmentId) as {
      report_id: string;
      report_revision: number;
      title: string;
      status: ReportStatus;
      file_path: string | null;
      original_file_sha256: string | null;
      measurement_id: string;
      run_id: string;
      equipment_id: string;
      used_at: string;
    }[];

    let affectedDraftCount = 0;
    let affectedReleasedCount = 0;

    for (const row of candidateRows) {
      const usedMs = Date.parse(row.used_at);
      if (usedMs < startMs || usedMs > endMs) {
        continue; // Strictly outside the bounded calibration window!
      }

      const dependencyPath = [
        row.equipment_id,
        row.run_id,
        row.measurement_id,
        `${row.report_id} (rev ${row.report_revision})`,
      ];

      if (row.status === 'DRAFT' || row.status === 'HOLD_CALIBRATION_REVIEW') {
        ctx.db
          .prepare(`UPDATE reports SET status = 'HOLD_CALIBRATION_REVIEW' WHERE report_id = ?`)
          .run(row.report_id);

        const holdId = makeDeterministicId('hld', `${correctionId}:${row.report_id}`);
        ctx.db
          .prepare(
            `INSERT OR IGNORE INTO calibration_holds (
              hold_id, correction_id, report_id, dependency_path_json, usage_timestamp, held_at
            ) VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(holdId, correctionId, row.report_id, JSON.stringify(dependencyPath), row.used_at, now);
        affectedDraftCount++;
      } else if (row.status === 'RELEASED') {
        // Released report files remain untouched byte-for-byte; look up original delivery recipients
        const deliveryRow = ctx.db
          .prepare(
            `SELECT delivery_id, recipients_json FROM report_deliveries WHERE report_id = ?`
          )
          .get(row.report_id) as { delivery_id: string; recipients_json: string } | undefined;

        if (!deliveryRow) {
          throw new Error(`Released report ${row.report_id} is missing its original delivery record.`);
        }

        const storedOriginalSha = row.original_file_sha256 ?? '';
        const noticeId = makeDeterministicId('ntc', `${correctionId}:${row.report_id}`);
        const recipients = JSON.parse(deliveryRow.recipients_json) as string[];
        const planSummary = `Append-only correction notice for immutable ${row.report_id} rev ${row.report_revision} (${eqRow.equipment_id} ${correctedStatus} during ${windowStartUtc}..${windowEndUtc}). Original file digest pinned (sha256 ${storedOriginalSha.slice(0, 12)}). Review before issuing correction to ${recipients.join(', ')}.`;

        ctx.db
          .prepare(
            `INSERT OR IGNORE INTO calibration_correction_notices (
              notice_id, correction_id, report_id, report_revision, original_delivery_id,
              recipients_json, original_file_sha256, dependency_path_json, usage_timestamp,
              plan_summary, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_REVIEW', ?)`
          )
          .run(
            noticeId,
            correctionId,
            row.report_id,
            row.report_revision,
            deliveryRow.delivery_id,
            deliveryRow.recipients_json,
            storedOriginalSha,
            JSON.stringify(dependencyPath),
            row.used_at,
            planSummary,
            now
          );
        affectedReleasedCount++;
      }
    }

    return {
      deduplicated: false,
      correctionId,
      affectedDraftCount,
      affectedReleasedCount,
    };
  });

  const state = getCalibrationState(ctx);
  const correction = state.corrections.find((c) => c.correctionId === txResult.correctionId)!;
  return {
    deduplicated: txResult.deduplicated,
    correction,
    affectedDraftCount: txResult.affectedDraftCount,
    affectedReleasedCount: txResult.affectedReleasedCount,
    state,
  };
}

export function exportSignedEvidenceBundle(
  ctx: RuntimeContext,
  correctionId?: string
): {
  bundle: EvidenceBundleRecord;
  verification: OfflineVerifyResult;
  state: CalibrationStateResponse;
} {
  const currentState = getCalibrationState(ctx);
  const correction = correctionId
    ? currentState.corrections.find((c) => c.correctionId === correctionId)
    : currentState.corrections[0];

  if (!correction) {
    const err = new Error(
      'No calibration correction recorded yet. Apply a calibration correction before exporting an evidence bundle.'
    );
    (err as Error & { statusCode?: number }).statusCode = 409;
    throw err;
  }

  const holds = currentState.holds.filter((h) => h.correctionId === correction.correctionId);
  const notices = currentState.correctionNotices.filter(
    (n) => n.correctionId === correction.correctionId
  );
  const affectedReportIds = new Set([
    ...holds.map((h) => h.reportId),
    ...notices.map((n) => n.reportId),
  ]);
  const affectedReports = currentState.reports.filter((r) => affectedReportIds.has(r.reportId));
  const controlReports = currentState.reports.filter((r) => !affectedReportIds.has(r.reportId));

  // Validate every required affected released report file against its stored original release digest
  // BEFORE creating any export directory, writing any files, or signing manifest.json.
  const requiredReleasedIds = new Set(notices.map((n) => n.reportId));
  const verifiedReleasedBytes = new Map<
    string,
    { fileName: string; bytes: Buffer; digest: string }
  >();
  const integrityErrors: string[] = [];

  for (const rpt of affectedReports) {
    if (!requiredReleasedIds.has(rpt.reportId) && rpt.status !== 'RELEASED') {
      continue;
    }
    if (!rpt.filePath || !rpt.fileName || !rpt.originalFileSha256) {
      integrityErrors.push(
        `${rpt.reportId}: missing required release file metadata or stored release digest.`
      );
      continue;
    }
    if (!fs.existsSync(rpt.filePath)) {
      integrityErrors.push(
        `${rpt.reportId} (${rpt.fileName}): required released report file is missing from disk.`
      );
      continue;
    }
    const bytes = fs.readFileSync(rpt.filePath);
    const actualDigest = sha256Hex(bytes);
    if (actualDigest !== rpt.originalFileSha256) {
      integrityErrors.push(
        `${rpt.reportId} (${rpt.fileName}): digest mismatch against stored release SHA-256 (expected ${rpt.originalFileSha256.slice(0, 12)}…, actual ${actualDigest.slice(0, 12)}…).`
      );
      continue;
    }
    verifiedReleasedBytes.set(rpt.reportId, {
      fileName: rpt.fileName,
      bytes,
      digest: actualDigest,
    });
  }

  if (integrityErrors.length > 0) {
    const err = new Error(
      `Evidence export rejected before signing: released report integrity check failed — ${integrityErrors.join(' ')}`
    );
    (err as Error & { statusCode?: number }).statusCode = 409;
    throw err;
  }

  const now = new Date().toISOString();
  const bundleId = makeDeterministicId(
    'evb',
    `${correction.correctionId}:${now}:${Math.random()}`
  );
  const bundleDir = path.join(ctx.exportsDir, bundleId);
  const filesSubdir = path.join(bundleDir, 'files');
  fs.mkdirSync(filesSubdir, { recursive: true });

  const bundledFiles: BundleManifestFileEntry[] = [];
  const copiedFileHashes: Record<string, string> = {};

  for (const [reportId, verified] of verifiedReleasedBytes.entries()) {
    const destPath = path.join(filesSubdir, verified.fileName);
    fs.writeFileSync(destPath, verified.bytes);
    const rel = `files/${verified.fileName}`;
    copiedFileHashes[reportId] = verified.digest;
    bundledFiles.push({
      relativePath: rel,
      sha256: verified.digest,
      bytes: verified.bytes.length,
    });
  }

  const evidencePayload = {
    bundleId,
    exportedAt: now,
    prototypeNotice:
      'Independent Scispot-inspired synthetic evidence bundle (local software integrity proof, not formal Part 11 certification).',
    correction,
    affectedIds: {
      equipmentId: correction.equipmentId,
      draftReportIds: holds.map((h) => h.reportId),
      releasedReportIds: notices.map((n) => n.reportId),
    },
    affectedDraftHolds: holds.map((h) => ({
      holdId: h.holdId,
      reportId: h.reportId,
      usageTimestamp: h.usageTimestamp,
      dependencyPath: h.dependencyPath,
      heldAt: h.heldAt,
    })),
    affectedReleasedCorrections: notices.map((n) => ({
      noticeId: n.noticeId,
      reportId: n.reportId,
      reportRevision: n.reportRevision,
      originalDeliveryId: n.originalDeliveryId,
      recipients: n.recipients,
      originalFileSha256: n.originalFileSha256,
      bundledFileSha256: copiedFileHashes[n.reportId] ?? null,
      usageTimestamp: n.usageTimestamp,
      dependencyPath: n.dependencyPath,
      planSummary: n.planSummary,
    })),
    unaffectedControls: controlReports.map((c) => ({
      reportId: c.reportId,
      controlCategory: c.controlCategory,
      equipmentId: c.equipmentId,
      usageTimestamp: c.usageTimestamp,
      statusUnchanged: c.status,
      holdCount: c.holdId ? 1 : 0,
      noticeCount: c.correctionNoticeId ? 1 : 0,
    })),
    fileHashes: copiedFileHashes,
  };

  const evidenceBytes = Buffer.from(JSON.stringify(evidencePayload, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(bundleDir, 'evidence.json'), evidenceBytes);
  bundledFiles.push({
    relativePath: 'evidence.json',
    sha256: sha256Hex(evidenceBytes),
    bytes: evidenceBytes.length,
  });

  bundledFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const manifest: BundleManifest = {
    manifestVersion: '1.0',
    bundleId,
    correctionId: correction.correctionId,
    generatedAt: now,
    signingAlgorithm: 'Ed25519',
    publicKeyFingerprint: ctx.signingKeys.publicKeyFingerprint,
    files: bundledFiles,
  };

  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const manifestSha256 = sha256Hex(manifestBytes);
  const signatureBase64 = signManifestBytes(manifestBytes, ctx.signingKeys.privateKeyPath);

  fs.writeFileSync(path.join(bundleDir, 'manifest.json'), manifestBytes);
  fs.writeFileSync(path.join(bundleDir, 'manifest.sig'), `${signatureBase64}\n`, 'utf8');

  runInTransaction(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO evidence_bundles (
          bundle_id, correction_id, bundle_dir, trusted_public_key_path,
          public_key_fingerprint, manifest_sha256, signature_base64, file_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        bundleId,
        correction.correctionId,
        bundleDir,
        ctx.signingKeys.publicKeyPath,
        ctx.signingKeys.publicKeyFingerprint,
        manifestSha256,
        signatureBase64,
        bundledFiles.length,
        now
      );
  });

  const verification = verifyBundleOffline(bundleDir, ctx.signingKeys.publicKeyPath);
  const state = getCalibrationState(ctx);
  const bundle = state.bundles.find((b) => b.bundleId === bundleId)!;
  return { bundle, verification, state };
}

export function verifyBundleById(
  ctx: RuntimeContext,
  bundleId: string
): { bundle: EvidenceBundleRecord; verification: OfflineVerifyResult } {
  const state = getCalibrationState(ctx);
  const bundle = state.bundles.find((b) => b.bundleId === bundleId);
  if (!bundle) {
    const err = new Error(`Evidence bundle not found: ${bundleId}`);
    (err as Error & { statusCode?: number }).statusCode = 404;
    throw err;
  }
  const verification = verifyBundleOffline(bundle.bundleDir, bundle.trustedPublicKeyPath);
  return { bundle, verification };
}

/**
 * Copies the exported bundle to a disposable directory, edits a bundled released report file
 * AND recomputes manifest.json with the new SHA-256 hash (which would fool an unsigned checksum),
 * then verifies offline against the separately trusted public key -> must fail Ed25519 signature check!
 */
export function runTamperAndRehashVerification(
  ctx: RuntimeContext,
  bundleId: string
): {
  bundleId: string;
  tamperedFile: string;
  manifestRehashed: boolean;
  rehashedManifestSha256: string;
  originalVerification: OfflineVerifyResult;
  tamperedVerification: OfflineVerifyResult;
} {
  const state = getCalibrationState(ctx);
  const bundle = state.bundles.find((b) => b.bundleId === bundleId);
  if (!bundle) {
    const err = new Error(`Evidence bundle not found: ${bundleId}`);
    (err as Error & { statusCode?: number }).statusCode = 404;
    throw err;
  }

  const originalVerification = verifyBundleOffline(bundle.bundleDir, bundle.trustedPublicKeyPath);
  const tempCopy = fs.mkdtempSync(path.join(os.tmpdir(), 'scispot-tamper-check-'));

  try {
    fs.cpSync(bundle.bundleDir, tempCopy, { recursive: true });
    const manifestPath = path.join(tempCopy, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BundleManifest;

    const targetEntry =
      manifest.files.find((f) => f.relativePath.startsWith('files/')) ?? manifest.files[0];
    if (!targetEntry) {
      throw new Error('Bundle contains no files to tamper-test.');
    }

    const targetAbs = path.join(tempCopy, targetEntry.relativePath);
    const originalText = fs.readFileSync(targetAbs, 'utf8');
    const tamperedBytes = Buffer.from(
      `${originalText}\n[TAMPERED COPY: altered measurement summary without trusted signing key]\n`,
      'utf8'
    );
    fs.writeFileSync(targetAbs, tamperedBytes);

    // Recompute manifest.json with the tampered file's new SHA-256 digest!
    targetEntry.sha256 = sha256Hex(tamperedBytes);
    targetEntry.bytes = tamperedBytes.length;
    const rehashedManifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    fs.writeFileSync(manifestPath, rehashedManifestBytes);

    const tamperedVerification = verifyBundleOffline(tempCopy, bundle.trustedPublicKeyPath);

    return {
      bundleId,
      tamperedFile: targetEntry.relativePath,
      manifestRehashed: true,
      rehashedManifestSha256: sha256Hex(rehashedManifestBytes),
      originalVerification,
      tamperedVerification,
    };
  } finally {
    fs.rmSync(tempCopy, { recursive: true, force: true });
  }
}

export function getCalibrationState(ctx: RuntimeContext): CalibrationStateResponse {
  const { db } = ctx;

  const correctionRows = db
    .prepare(
      `SELECT c.correction_id, c.correction_key, c.equipment_id, e.equipment_name,
              c.corrected_status, c.window_start_utc, c.window_end_utc, c.reason,
              c.recorded_by, c.recorded_at, c.reapply_count
         FROM calibration_corrections c
         JOIN equipment_records e ON e.equipment_id = c.equipment_id
        ORDER BY c.rowid DESC`
    )
    .all() as {
    correction_id: string;
    correction_key: string;
    equipment_id: string;
    equipment_name: string;
    corrected_status: CalibrationStatus;
    window_start_utc: string;
    window_end_utc: string;
    reason: string;
    recorded_by: string;
    recorded_at: string;
    reapply_count: number;
  }[];

  const holdRows = db
    .prepare(
      `SELECT hold_id, correction_id, report_id, dependency_path_json, usage_timestamp, held_at
         FROM calibration_holds
        ORDER BY usage_timestamp ASC, report_id ASC`
    )
    .all() as {
    hold_id: string;
    correction_id: string;
    report_id: string;
    dependency_path_json: string;
    usage_timestamp: string;
    held_at: string;
  }[];
  const holds: CalibrationHoldRecord[] = holdRows.map((h) => ({
    holdId: h.hold_id,
    correctionId: h.correction_id,
    reportId: h.report_id,
    dependencyPath: JSON.parse(h.dependency_path_json) as string[],
    usageTimestamp: h.usage_timestamp,
    heldAt: h.held_at,
  }));
  const holdByReport = new Map(holds.map((h) => [h.reportId, h]));

  const noticeRows = db
    .prepare(
      `SELECT notice_id, correction_id, report_id, report_revision, original_delivery_id,
              recipients_json, original_file_sha256, dependency_path_json, usage_timestamp,
              plan_summary, status, created_at
         FROM calibration_correction_notices
        ORDER BY usage_timestamp ASC, report_id ASC`
    )
    .all() as {
    notice_id: string;
    correction_id: string;
    report_id: string;
    report_revision: number;
    original_delivery_id: string;
    recipients_json: string;
    original_file_sha256: string;
    dependency_path_json: string;
    usage_timestamp: string;
    plan_summary: string;
    status: 'PENDING_REVIEW';
    created_at: string;
  }[];
  const correctionNotices: CalibrationCorrectionNotice[] = noticeRows.map((n) => ({
    noticeId: n.notice_id,
    correctionId: n.correction_id,
    reportId: n.report_id,
    reportRevision: n.report_revision,
    originalDeliveryId: n.original_delivery_id,
    recipients: JSON.parse(n.recipients_json) as string[],
    originalFileSha256: n.original_file_sha256,
    dependencyPath: JSON.parse(n.dependency_path_json) as string[],
    usageTimestamp: n.usage_timestamp,
    planSummary: n.plan_summary,
    status: n.status,
    createdAt: n.created_at,
  }));
  const noticeByReport = new Map(correctionNotices.map((n) => [n.reportId, n]));

  const deliveryRows = db
    .prepare(
      `SELECT delivery_id, report_id, report_revision, recipients_json, channel, delivered_at
         FROM report_deliveries`
    )
    .all() as {
    delivery_id: string;
    report_id: string;
    report_revision: number;
    recipients_json: string;
    channel: string;
    delivered_at: string;
  }[];
  const deliveryByReport = new Map<string, ReportDeliveryRecord>(
    deliveryRows.map((d) => [
      d.report_id,
      {
        deliveryId: d.delivery_id,
        reportId: d.report_id,
        reportRevision: d.report_revision,
        recipients: JSON.parse(d.recipients_json) as string[],
        channel: d.channel,
        deliveredAt: d.delivered_at,
      },
    ])
  );

  const reportRows = db
    .prepare(
      `SELECT r.report_id, r.report_revision, r.title, r.status, r.measurement_id, r.control_category,
              r.file_name, r.file_path, r.original_file_sha256,
              m.run_id, u.equipment_id, e.equipment_name, u.used_at
         FROM reports r
         JOIN measurements m ON m.measurement_id = r.measurement_id
         JOIN equipment_usage_runs u ON u.run_id = m.run_id
         JOIN equipment_records e ON e.equipment_id = u.equipment_id
        ORDER BY
          CASE r.control_category
            WHEN 'AFFECTED_TARGET' THEN 0
            WHEN 'CONTROL_OUTSIDE_WINDOW' THEN 1
            ELSE 2
          END,
          u.used_at ASC,
          r.report_id ASC`
    )
    .all() as {
    report_id: string;
    report_revision: number;
    title: string;
    status: ReportStatus;
    measurement_id: string;
    control_category: CalibrationReportRecord['controlCategory'];
    file_name: string | null;
    file_path: string | null;
    original_file_sha256: string | null;
    run_id: string;
    equipment_id: string;
    equipment_name: string;
    used_at: string;
  }[];

  const reports: CalibrationReportRecord[] = reportRows.map((r) => {
    const currentFileSha256 =
      r.file_path && fs.existsSync(r.file_path) ? sha256Hex(fs.readFileSync(r.file_path)) : null;
    const bytesUnchanged =
      r.original_file_sha256 !== null && currentFileSha256 !== null
        ? r.original_file_sha256 === currentFileSha256
        : null;
    const hold = holdByReport.get(r.report_id);
    const notice = noticeByReport.get(r.report_id);

    return {
      reportId: r.report_id,
      reportRevision: r.report_revision,
      title: r.title,
      status: r.status,
      measurementId: r.measurement_id,
      runId: r.run_id,
      equipmentId: r.equipment_id,
      equipmentName: r.equipment_name,
      usageTimestamp: r.used_at,
      controlCategory: r.control_category,
      filePath: r.file_path,
      fileName: r.file_name,
      originalFileSha256: r.original_file_sha256,
      currentFileSha256,
      bytesUnchanged,
      delivery: deliveryByReport.get(r.report_id) ?? null,
      dependencyPath: [
        r.equipment_id,
        r.run_id,
        r.measurement_id,
        `${r.report_id} (rev ${r.report_revision})`,
      ],
      holdId: hold?.holdId ?? null,
      correctionNoticeId: notice?.noticeId ?? null,
      correctionNoticeRecipients: notice?.recipients ?? [],
    };
  });

  const bundleRows = db
    .prepare(
      `SELECT bundle_id, correction_id, bundle_dir, trusted_public_key_path,
              public_key_fingerprint, manifest_sha256, signature_base64, file_count, created_at
         FROM evidence_bundles
        ORDER BY rowid DESC`
    )
    .all() as {
    bundle_id: string;
    correction_id: string;
    bundle_dir: string;
    trusted_public_key_path: string;
    public_key_fingerprint: string;
    manifest_sha256: string;
    signature_base64: string;
    file_count: number;
    created_at: string;
  }[];

  return {
    defaultCorrectionSpec: DEFAULT_CORRECTION_SPEC,
    corrections: correctionRows.map((c) => ({
      correctionId: c.correction_id,
      correctionKey: c.correction_key,
      equipmentId: c.equipment_id,
      equipmentName: c.equipment_name,
      correctedStatus: c.corrected_status,
      windowStartUtc: c.window_start_utc,
      windowEndUtc: c.window_end_utc,
      reason: c.reason,
      recordedBy: c.recorded_by,
      recordedAt: c.recorded_at,
      reapplyCount: c.reapply_count,
    })),
    reports,
    holds,
    correctionNotices,
    bundles: bundleRows.map((b) => ({
      bundleId: b.bundle_id,
      correctionId: b.correction_id,
      bundleDir: b.bundle_dir,
      trustedPublicKeyPath: b.trusted_public_key_path,
      publicKeyFingerprint: b.public_key_fingerprint,
      manifestSha256: b.manifest_sha256,
      signatureBase64: b.signature_base64,
      fileCount: b.file_count,
      createdAt: b.created_at,
    })),
    trustedPublicKeyPath: ctx.signingKeys.publicKeyPath,
    publicKeyFingerprint: ctx.signingKeys.publicKeyFingerprint,
  };
}
