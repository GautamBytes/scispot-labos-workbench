import './calibration.css';
import React, { useState } from 'react';
import type { CalibrationStateResponse, OfflineVerifyResult } from '../../shared/types';
import { api, type ApiError, type TamperCheckResponse } from '../api';

interface Props {
  state: CalibrationStateResponse;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onUpdate: (next: CalibrationStateResponse) => void;
  onError: (msg: string | null) => void;
}

export const CalibrationDemo: React.FC<Props> = ({ state, busy, setBusy, onUpdate, onError }) => {
  const [feedback, setFeedback] = useState<{ kind: 'pass' | 'fail' | 'warn'; text: string } | null>(null);
  const [verifyResult, setVerifyResult] = useState<OfflineVerifyResult | null>(null);
  const [tamperResult, setTamperResult] = useState<TamperCheckResponse | null>(null);

  const activeCorrection = state.corrections[0] ?? null;
  const latestBundle = state.bundles[0] ?? null;

  const releasedFiles = state.reports.filter((r) => r.originalFileSha256 !== null);
  const intactReleasedCount = releasedFiles.filter((r) => r.bytesUnchanged === true).length;
  const controls = state.reports.filter((r) => r.controlCategory !== 'AFFECTED_TARGET');
  const untouchedControlsCount = controls.filter(
    (c) => c.holdId === null && c.correctionNoticeId === null && c.status !== 'HOLD_CALIBRATION_REVIEW',
  ).length;

  async function handleApplyCorrection() {
    setBusy(true);
    onError(null);
    try {
      const res = await api.applyCalibrationCorrection();
      onUpdate(res.state);
      setFeedback({
        kind: res.deduplicated ? 'warn' : 'pass',
        text: res.deduplicated
          ? 'Already recorded. No duplicate holds or notices were created.'
          : 'Correction recorded. Affected drafts are on hold. Notices await review and no email was sent.',
      });
    } catch (err) {
      const typed = err as ApiError;
      if (typed.status === 409) {
        setFeedback({ kind: 'fail', text: typed.message });
        try {
          const fresh = await api.getCalibrationState();
          onUpdate(fresh);
        } catch {
          // keep feedback
        }
      } else {
        onError(typed.message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleExportBundle() {
    setBusy(true);
    onError(null);
    setTamperResult(null);
    try {
      const res = await api.exportEvidenceBundle(activeCorrection?.correctionId);
      onUpdate(res.state);
      setVerifyResult(res.verification);
      setFeedback({
        kind: res.verification.valid ? 'pass' : 'fail',
        text: res.verification.valid
          ? 'Signed export saved locally. All files match the signed manifest.'
          : res.verification.reason,
      });
    } catch (err) {
      const typed = err as ApiError;
      if (typed.status === 409) {
        setFeedback({ kind: 'fail', text: typed.message });
        try {
          const fresh = await api.getCalibrationState();
          onUpdate(fresh);
        } catch {
          // keep feedback
        }
      } else {
        onError(typed.message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyBundle() {
    if (!latestBundle) return;
    setBusy(true);
    onError(null);
    try {
      const res = await api.verifyBundle(latestBundle.bundleId);
      setVerifyResult(res.verification);
      setFeedback({
        kind: res.verification.valid ? 'pass' : 'fail',
        text: res.verification.valid
          ? 'Offline verification passed. The original files match the signed manifest.'
          : res.verification.reason,
      });
    } catch (err) {
      const typed = err as ApiError;
      if (typed.status === 409) {
        setFeedback({ kind: 'fail', text: typed.message });
        try {
          const fresh = await api.getCalibrationState();
          onUpdate(fresh);
        } catch {
          // keep feedback
        }
      } else {
        onError(typed.message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleTamperCheck() {
    if (!latestBundle) return;
    setBusy(true);
    onError(null);
    try {
      const res = await api.runTamperCheck(latestBundle.bundleId);
      setTamperResult(res);
      setVerifyResult(res.originalVerification);
      const expected =
        res.originalVerification.valid &&
        !res.tamperedVerification.valid &&
        !res.tamperedVerification.signatureValid;
      setFeedback({
        kind: expected ? 'pass' : 'fail',
        text: expected
          ? 'Only the original passed. Recomputing the edited copy’s file hashes did not restore its signature.'
          : 'Unexpected result. Inspect the verification details below.',
      });
    } catch (err) {
      const typed = err as ApiError;
      if (typed.status === 409) {
        setFeedback({ kind: 'fail', text: typed.message });
        try {
          const fresh = await api.getCalibrationState();
          onUpdate(fresh);
        } catch {
          // keep feedback
        }
      } else {
        onError(typed.message);
      }
    } finally {
      setBusy(false);
    }
  }

  const { equipmentId, equipmentName, windowStartUtc, windowEndUtc } = state.defaultCorrectionSpec;
  const format = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const affected = state.reports.filter((r) => r.controlCategory === 'AFFECTED_TARGET');
  const groups = [
    { title: 'Drafts', rows: affected.filter((r) => !r.fileName), status: 'Held for review', tone: 'hold' },
    { title: 'Released', rows: affected.filter((r) => r.fileName), status: 'Notice drafted', tone: 'notice' },
    { title: 'Outside scope', rows: controls, status: 'Unchanged', tone: 'clear' },
  ];
  const metrics = [
    ['Drafts held', state.holds.length, 'cal-holds-count'],
    ['Notices to review', state.correctionNotices.length, 'cal-notices-count'],
    ['Original files intact', intactReleasedCount + '/' + releasedFiles.length, 'cal-bytes-intact'],
    ['Controls unchanged', untouchedControlsCount + '/' + controls.length, 'cal-controls-untouched'],
  ] as const;

  return (
    <div className="cal-lab" data-testid="calibration-screen">
      <div className="cal-row">
        <div>
          <h2>Calibration review</h2>
          <p>
            {equipmentName} · {equipmentId} · {format.format(new Date(windowStartUtc))} –{' '}
            {format.format(new Date(windowEndUtc))}, {windowStartUtc.slice(0, 4)} UTC
          </p>
        </div>
        <div className="action-row">
          <span
            className={'badge ' + (activeCorrection ? 'badge-warn' : 'badge-neutral')}
            data-testid="cal-correction-badge"
          >
            {activeCorrection
              ? activeCorrection.correctedStatus.replaceAll('_', ' ')
              : 'No correction recorded'}
          </span>
          <button
            className={'btn ' + (!activeCorrection ? 'btn-primary' : '')}
            disabled={busy}
            data-testid={activeCorrection ? 'btn-reapply-correction' : 'btn-apply-correction'}
            onClick={handleApplyCorrection}
          >
            {activeCorrection ? 'Reapply' : 'Record correction'}
          </button>
        </div>
      </div>

      <div className="cal-grid">
        <section className="card">
          <div className="cal-row">
            <h3>Report impact</h3>
            <small>{state.reports.length} reports checked</small>
          </div>
          <div className="cal-stats">
            {metrics.map(([title, value, id]) => (
              <div key={id}>
                <span>{title}</span>
                <b data-testid={id} key={value}>
                  {value}
                </b>
              </div>
            ))}
          </div>
          {groups.map((group) => (
            <div className="cal-group" key={group.title}>
              <strong>{group.title}</strong>
              <div>
                {group.rows.map((r) => (
                  <span className="cal-chip" key={r.reportId} title={r.reportId + ' · ' + r.title}>
                    #{r.reportId.split('-').pop()}
                  </span>
                ))}
              </div>
              <span className={'cal-state ' + (activeCorrection ? group.tone : '')}>
                {activeCorrection ? group.status : group.tone === 'clear' ? 'Unchanged' : 'In scope'}
              </span>
            </div>
          ))}
          <p className="cal-hint">
            The correction only affects reports linked to this equipment during the selected dates.
          </p>
        </section>
        <section className="card" data-testid="cal-evidence-card">
          <div className="cal-row">
            <h3>Signed evidence</h3>
            <small>Ed25519 · Offline</small>
          </div>
          <p>
            Compare the original export with a disposable copy after one file changes and its hash is
            recalculated.
          </p>
          <div className="cal-results">
            <div
              className={verifyResult ? (verifyResult.valid ? 'cal-good' : 'cal-bad') : ''}
              data-testid="cal-verify-result"
            >
              <div className="cal-row">
                <strong>Original export</strong>
                <b>{verifyResult ? (verifyResult.valid ? '✓ VALID' : 'FAILED') : 'Awaiting export'}</b>
              </div>
              <p>
                {verifyResult?.valid
                  ? verifyResult.checkedFiles + ' files checked against the trusted signature.'
                  : (verifyResult?.reason ??
                    (latestBundle
                      ? 'Verify the last signed export.'
                      : 'Record the correction and export the evidence.'))}
              </p>
            </div>
            <div
              className={
                tamperResult ? (tamperResult.tamperedVerification.valid ? 'cal-good' : 'cal-bad') : ''
              }
              data-testid="cal-tamper-result"
            >
              <div className="cal-row">
                <strong>Edited copy</strong>
                <b>
                  {tamperResult
                    ? tamperResult.tamperedVerification.valid
                      ? 'VALID'
                      : '× REJECTED'
                    : 'Not tested'}
                </b>
              </div>
              <p>
                {tamperResult
                  ? tamperResult.tamperedVerification.signatureValid
                    ? 'Ed25519 signature matched. Inspect file checks below.'
                    : 'Ed25519 signature no longer matches.'
                  : 'The original stays untouched during this test.'}
              </p>
            </div>
          </div>
          <div className="action-row">
            <button
              className={'btn ' + (activeCorrection && !latestBundle ? 'btn-primary' : '')}
              disabled={busy || !activeCorrection}
              onClick={handleExportBundle}
              data-testid="btn-export-bundle"
            >
              Export &amp; sign
            </button>
            <button
              className="btn"
              disabled={busy || !latestBundle}
              onClick={handleVerifyBundle}
              data-testid="btn-verify-bundle"
            >
              Verify offline
            </button>
            <button
              className="btn btn-danger-outline"
              disabled={busy || !latestBundle}
              onClick={handleTamperCheck}
              data-testid="btn-tamper-bundle"
            >
              Test edited copy
            </button>
          </div>
        </section>
      </div>
      {feedback && (
        <div
          key={feedback.text}
          className={'callout callout-' + feedback.kind}
          role="status"
          data-testid="cal-feedback"
        >
          {feedback.text}
        </div>
      )}

      <details className="cal-detail">
        <summary>Report history &amp; dependency paths · {state.reports.length}</summary>
        <p>
          {equipmentId} · {windowStartUtc} → {windowEndUtc}
        </p>
        {activeCorrection && (
          <p>
            {activeCorrection.correctionId} · {activeCorrection.reason} · Reapplied{' '}
            {activeCorrection.reapplyCount} times
          </p>
        )}
        <div className="table-wrap" data-testid="cal-reports-table">
          <table>
            <thead>
              <tr>
                <th>Report &amp; Scope</th>
                <th>Usage Timestamp (UTC)</th>
                <th>Dependency Path</th>
                <th>Status</th>
                <th>Original Bytes / Recipients</th>
              </tr>
            </thead>
            <tbody>
              {state.reports.map((rpt) => {
                const isControl = rpt.controlCategory !== 'AFFECTED_TARGET';
                const rowClass = isControl
                  ? 'row-control'
                  : rpt.holdId
                    ? 'row-held'
                    : rpt.correctionNoticeId
                      ? 'row-released-affected'
                      : '';
                return (
                  <tr key={rpt.reportId} data-testid={`cal-report-${rpt.reportId}`} className={rowClass}>
                    <td>
                      <div className="mono nowrap">
                        <strong>{rpt.reportId}</strong> (rev {rpt.reportRevision})
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>{rpt.title}</div>
                      <div style={{ marginTop: 4 }}>
                        {rpt.controlCategory === 'AFFECTED_TARGET' ? (
                          <span
                            className="status-text"
                            style={{
                              fontSize: 11.5,
                              color: rpt.holdId ? 'var(--fail-ink)' : 'var(--warn-ink)',
                            }}
                          >
                            {rpt.fileName
                              ? 'Affected Released · EQ-MT-104 (Oct 12-15)'
                              : 'Affected Draft · EQ-MT-104 (Oct 12-15)'}
                          </span>
                        ) : rpt.controlCategory === 'CONTROL_OUTSIDE_WINDOW' ? (
                          <span className="status-text" style={{ fontSize: 11.5, color: 'var(--pass-ink)' }}>
                            Unaffected Control · Outside Window
                          </span>
                        ) : (
                          <span className="status-text" style={{ fontSize: 11.5, color: 'var(--pass-ink)' }}>
                            Unaffected Control · Other Equipment
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="mono">{rpt.usageTimestamp}</td>
                    <td>
                      <div className="path-chain">
                        {rpt.dependencyPath.map((node, idx) => (
                          <React.Fragment key={`${rpt.reportId}-${idx}`}>
                            <span className="path-node">{node}</span>
                            {idx < rpt.dependencyPath.length - 1 && <span className="path-arrow">→</span>}
                          </React.Fragment>
                        ))}
                      </div>
                    </td>
                    <td>
                      <span
                        className={`badge ${
                          rpt.status === 'HOLD_CALIBRATION_REVIEW'
                            ? 'badge-fail'
                            : rpt.correctionNoticeId
                              ? 'badge-warn'
                              : isControl
                                ? 'badge-pass'
                                : 'badge-neutral'
                        }`}
                        data-testid={`cal-status-${rpt.reportId}`}
                      >
                        {rpt.status}
                      </span>
                      {rpt.correctionNoticeId && (
                        <div style={{ marginTop: 5 }}>
                          <span className="badge badge-violet">Notice {rpt.correctionNoticeId}</span>
                        </div>
                      )}
                    </td>
                    <td>
                      {rpt.fileName ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <div className="action-row">
                            <a
                              className="link-pill"
                              href={`/reports/${encodeURIComponent(rpt.fileName)}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {rpt.fileName}
                            </a>
                            <span
                              className="status-text"
                              style={{
                                fontSize: 11.5,
                                color: rpt.bytesUnchanged ? 'var(--pass-ink)' : 'var(--fail-ink)',
                              }}
                            >
                              {rpt.bytesUnchanged ? 'Bytes Unchanged' : 'HASH MISMATCH'}
                            </span>
                          </div>
                          <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                            sha256 {rpt.originalFileSha256?.slice(0, 14)}…
                          </div>
                          {rpt.delivery && (
                            <div style={{ fontSize: 11.5, color: 'var(--ink-secondary)' }}>
                              Delivered ({rpt.delivery.deliveryId}):{' '}
                              <span className="mono">{rpt.delivery.recipients.join(', ')}</span>
                            </div>
                          )}
                        </div>
                      ) : (
                        <span style={{ color: 'var(--ink-muted)', fontSize: 12 }}>
                          Unpublished draft (no release file)
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>
      <details className="cal-detail" data-testid="cal-correction-plan-card">
        <summary>Correction notices &amp; original recipients · {state.correctionNotices.length}</summary>
        <p>Recipient lists come from the original deliveries. No notices are sent.</p>
        {state.correctionNotices.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Notice ID</th>
                  <th>Released Revision</th>
                  <th>Original Delivery &amp; Recipients</th>
                  <th>Preserved SHA-256</th>
                  <th>Review Status</th>
                </tr>
              </thead>
              <tbody>
                {state.correctionNotices.map((n) => (
                  <tr key={n.noticeId} data-testid={`cal-notice-${n.reportId}`}>
                    <td className="mono">{n.noticeId}</td>
                    <td className="mono">
                      <strong>{n.reportId}</strong> rev {n.reportRevision}
                    </td>
                    <td>
                      <div className="mono">{n.originalDeliveryId}</div>
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-secondary)' }}>
                        {n.recipients.join(', ')}
                      </div>
                    </td>
                    <td className="mono">{n.originalFileSha256.slice(0, 16)}…</td>
                    <td>
                      <span className="badge badge-warn">{n.status}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="callout">
            Apply the late calibration correction above to generate the reviewable correction plan for
            previously released reports <span className="mono">RPT-MT-2026-401</span> and{' '}
            <span className="mono">RPT-MT-2026-402</span>.
          </div>
        )}
      </details>
      <details className="cal-detail">
        <summary>Verification details &amp; local command</summary>
        <p>Trusted key fingerprint · {state.publicKeyFingerprint}</p>
        {latestBundle ? (
          <div className="section-stack">
            <div className="kv-grid">
              <div className="kv-item">
                <div className="kv-item-label">Exported Bundle</div>
                <div className="mono">{latestBundle.bundleId}</div>
                <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                  {latestBundle.fileCount} files · manifest {latestBundle.manifestSha256.slice(0, 14)}…
                </div>
              </div>
              <div className="kv-item">
                <div className="kv-item-label">Trusted Public Key Fingerprint</div>
                <div className="mono">{latestBundle.publicKeyFingerprint}</div>
                <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                  Ed25519 (private key stays in runtime data dir only)
                </div>
              </div>
            </div>

            {verifyResult && <p>{verifyResult.reason}</p>}
            {tamperResult && (
              <p>
                Changed {tamperResult.tamperedFile} · Updated manifest SHA-256{' '}
                {tamperResult.rehashedManifestSha256} · {tamperResult.tamperedVerification.reason}
              </p>
            )}
            <pre className="code-block">
              {`# Standalone offline verifier command (no database or server needed):\nnpm run verify:evidence -- --bundle "${latestBundle.bundleDir}" --pubkey "${latestBundle.trustedPublicKeyPath}"`}
            </pre>
          </div>
        ) : (
          <div className="callout">
            Record the calibration correction first, then click <strong>Export &amp; sign</strong> to generate
            and verify the Ed25519 signed manifest offline.
          </div>
        )}
      </details>
    </div>
  );
};
