import './jazz.css';
import React, { useEffect, useState } from 'react';
import type { JazzRowComparison, JazzStateResponse } from '../../shared/types';
import { api, type ApiError } from '../api';

interface Props {
  state: JazzStateResponse;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onUpdate: (next: JazzStateResponse) => void;
  onError: (msg: string | null) => void;
}

type RowFilter = 'ALL' | 'BYPASS' | 'CHANGED' | 'UNCHANGED';

export const JazzDemo: React.FC<Props> = ({ state, busy, setBusy, onUpdate, onError }) => {
  const [selectedRuleId, setSelectedRuleId] = useState<string>('rule_v2');
  const [filter, setFilter] = useState<RowFilter>('ALL');
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'pass' | 'fail' | 'warn'; text: string } | null>(null);

  const activeRule = state.rules.find((r) => r.ruleId === state.activeRuleId) ?? state.rules[0];
  const selectedRule = state.rules.find((r) => r.ruleId === selectedRuleId) ?? state.rules[1];
  const activeReplay = state.latestReplaysByRule[selectedRuleId] ?? null;

  const v2Rule = state.rules.find((r) => r.ruleId === 'rule_v2');
  const v3Rule = state.rules.find((r) => r.ruleId === 'rule_v3');

  const v3Replay = state.latestReplaysByRule['rule_v3'] ?? null;

  const filteredRows: JazzRowComparison[] = activeReplay
    ? activeReplay.rows.filter((row) => {
        if (filter === 'BYPASS') return row.qaBypass;
        if (filter === 'CHANGED') return row.classification !== 'UNCHANGED';
        if (filter === 'UNCHANGED') return row.classification === 'UNCHANGED';
        return true;
      })
    : [];

  useEffect(() => {
    if (!activeReplay) {
      setSelectedRecordId(null);
      return;
    }
    if (!selectedRecordId || !activeReplay.rows.some((r) => r.record.recordId === selectedRecordId)) {
      setSelectedRecordId(activeReplay.rows[0]?.record.recordId ?? null);
    }
  }, [activeReplay, selectedRecordId]);

  const inspectedRow =
    filteredRows.find((r) => r.record.recordId === selectedRecordId) ?? filteredRows[0] ?? null;

  async function handleReplay(ruleId: string) {
    setBusy(true);
    onError(null);
    setSelectedRuleId(ruleId);
    setFilter('ALL');
    try {
      const res = await api.runJazzReplay(ruleId);
      onUpdate(res.state);
      setSelectedRecordId(res.replay.rows[0]?.record.recordId ?? null);
      setFeedback({
        kind: res.replay.verdict === 'BLOCKED' ? 'fail' : 'pass',
        text: res.replay.bypassCount
          ? 'BLOCKED ' +
            res.replay.candidateRuleId.replace('rule_', '') +
            ' · ' +
            res.replay.bypassCount +
            ' records would skip quality review.'
          : 'All required reviews kept. Check the comparison before activating.',
      });
    } catch (err) {
      const typed = err as ApiError;
      if (typed.status === 409) {
        setFeedback({ kind: 'fail', text: typed.message });
      } else {
        onError(typed.message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handlePromote(ruleId: string) {
    setBusy(true);
    onError(null);
    setSelectedRuleId(ruleId);
    setFilter('ALL');
    try {
      const res = await api.promoteJazzRule(ruleId);
      onUpdate(res.state);
      setFeedback({
        kind: 'pass',
        text: 'Activated v3. The release history now includes the verified replay.',
      });
    } catch (err) {
      const typed = err as ApiError;
      if (typed.body?.state) {
        onUpdate(typed.body.state as JazzStateResponse);
      }
      setFeedback({
        kind: typed.status === 409 ? 'fail' : 'warn',
        text: typed.message.includes('BLOCKED v2')
          ? 'BLOCKED v2 · Required reviews would be skipped. The active version is unchanged.'
          : typed.message.includes('STALE')
            ? 'STALE · Run a fresh replay before activating this revision.'
            : typed.message,
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleEditV3AfterPass() {
    setBusy(true);
    onError(null);
    setSelectedRuleId('rule_v3');
    try {
      const res = await api.editJazzRule('rule_v3', {
        maxCalibrationAgeDays: 95,
        description:
          'Edited post-pass: raised maxCalibrationAgeDays from 90 to 95 days — invalidates prior passing replay hash until retested.',
      });
      onUpdate(res.state);
      setFeedback({
        kind: 'warn',
        text: 'The candidate changed after review.',
      });
    } catch (err) {
      const typed = err as ApiError;
      if (typed.status === 409) {
        setFeedback({ kind: 'fail', text: typed.message });
      } else {
        onError(typed.message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRestoreV3() {
    setBusy(true);
    onError(null);
    setSelectedRuleId('rule_v3');
    try {
      const res = await api.restoreJazzRule('rule_v3');
      onUpdate(res.state);
      setFeedback({
        kind: 'warn',
        text: 'Restored v3. This revision still needs its own replay.',
      });
    } catch (err) {
      const typed = err as ApiError;
      if (typed.status === 409) {
        setFeedback({ kind: 'fail', text: typed.message });
      } else {
        onError(typed.message);
      }
    } finally {
      setBusy(false);
    }
  }

  const queueDelta = state.liveSideEffects.liveQueueCount - state.liveSideEffects.liveQueueBaselineCount;

  const candidates = [v2Rule, v3Rule];
  const baselineChanged = activeReplay?.isStale && activeReplay.baselineRuleId !== activeRule.ruleId;
  return (
    <div className="jz" data-testid="jazz-screen">
      <div className="jz-heading">
        <div>
          <h2>Jazz release simulator</h2>
          <p>Compare routing decisions on the same {state.frozenRecordCount} synthetic records.</p>
        </div>
        <div className="jz-heading">
          <span className="badge badge-violet" data-testid="jazz-active-rule">
            Active rule <b data-testid="jazz-active-version">{activeRule.versionLabel}</b>
          </span>
          <span className="mono" data-testid="jazz-side-effects">
            +{queueDelta} queue · {state.liveSideEffects.mockNotificationCount} notices
          </span>
        </div>
      </div>
      <div className="jz-compare">
        {candidates.map((rule) => {
          if (!rule) return null;
          const replay = state.latestReplaysByRule[rule.ruleId];
          const selected = rule.ruleId === selectedRuleId;
          const tone = !replay ? 'neutral' : replay.isStale ? 'warn' : replay.bypassCount ? 'fail' : 'pass';
          const summary = rule.isActive
            ? 'Active'
            : !replay
              ? 'Not Replayed'
              : replay.isStale
                ? 'STALE · Retest Required'
                : replay.bypassCount
                  ? 'BLOCKED · ' + replay.bypassCount + ' QA Bypasses'
                  : 'PASSED · 0 QA Bypasses';
          const isV2 = rule.ruleId === 'rule_v2';
          return (
            <article key={rule.ruleId} data-current={selected} className="card jz-version">
              <div className="jz-heading">
                <button
                  className="jz-pick"
                  aria-pressed={selected}
                  disabled={busy}
                  onClick={() => {
                    setSelectedRuleId(rule.ruleId);
                    setFilter('ALL');
                    setFeedback(null);
                  }}
                >
                  {rule.versionLabel} · {isV2 ? 'Proposed rule' : 'Corrected rule'}
                </button>
                <span
                  data-testid={selected ? 'jazz-verdict-badge' : undefined}
                  className={'badge badge-' + tone}
                >
                  {summary}
                </span>
              </div>
              <div className="jz-plot">
                <div>
                  <b>{replay ? replay.bypassCount : '–'}</b>
                  <span>{replay?.isStale ? 'Prior bypasses' : 'QA bypasses'}</span>
                </div>
                <div className="jz-strip" key={replay?.replayId} aria-hidden="true">
                  {Array.from({ length: state.frozenRecordCount }, (_, i) => (
                    <i
                      key={i}
                      data-kind={
                        !replay
                          ? 'empty'
                          : replay.isStale
                            ? 'stale'
                            : replay.rows[i]?.qaBypass
                              ? 'miss'
                              : 'ok'
                      }
                    />
                  ))}
                </div>
              </div>
              <div className="action-row">
                <button
                  type="button"
                  className={'btn ' + (!replay || replay.isStale ? 'btn-primary' : '')}
                  disabled={busy || rule.isActive}
                  data-testid={'btn-replay-' + rule.versionLabel}
                  onClick={() => void handleReplay(rule.ruleId)}
                >
                  Replay {rule.versionLabel}
                </button>
                <button
                  className={'btn ' + (replay?.verdict === 'PASSED' && !replay.isStale ? 'btn-primary' : '')}
                  disabled={busy || !replay || rule.isActive}
                  data-testid={'btn-promote-' + rule.versionLabel}
                  onClick={() => void handlePromote(rule.ruleId)}
                >
                  {rule.isActive ? 'Active' : 'Activate ' + rule.versionLabel}
                </button>
                {!isV2 && (
                  <button
                    type="button"
                    className="btn"
                    data-testid="btn-edit-v3-after-pass"
                    disabled={busy || !v3Replay || rule.isEdited || rule.isActive}
                    onClick={() => void handleEditV3AfterPass()}
                  >
                    {rule.isActive ? 'Immutable' : 'Edit v3'}
                  </button>
                )}
                {rule.isEdited && !rule.isActive && !isV2 && (
                  <button
                    type="button"
                    className="btn"
                    data-testid="btn-restore-v3"
                    disabled={busy}
                    onClick={() => void handleRestoreV3()}
                  >
                    Restore v3
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>
      {feedback && (
        <div role="status" data-testid="jazz-feedback" className={'callout callout-' + feedback.kind}>
          {feedback.text}
        </div>
      )}
      {activeReplay?.isStale && !selectedRule.isActive && (
        <div className="callout callout-warn" data-testid="jazz-stale-banner">
          {baselineChanged ? 'The active version changed.' : 'This revision has no current result.'} Replay{' '}
          {selectedRule.versionLabel} to verify it again.
        </div>
      )}
      <div className="grid-2-wide">
        <div className="card">
          <div className="jz-heading">
            <h3 className="card-title">
              {activeReplay
                ? activeReplay.baselineRuleId.replace('rule_', '') +
                  ' → ' +
                  selectedRule.versionLabel +
                  ' · Record comparison'
                : 'How the replay works'}
            </h3>
            {activeReplay && <small>Bypasses shown first</small>}
          </div>
          {activeReplay ? (
            <>
              <div className="action-row" style={{ margin: '10px 0' }}>
                <button
                  type="button"
                  className={`btn btn-sm ${filter === 'ALL' ? 'btn-selected' : ''}`}
                  onClick={() => setFilter('ALL')}
                >
                  All ({activeReplay.totalRecords})
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${filter === 'BYPASS' ? 'btn-selected' : ''}`}
                  data-testid="filter-bypasses"
                  onClick={() => setFilter('BYPASS')}
                >
                  QA Bypasses ({activeReplay.bypassCount})
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${filter === 'CHANGED' ? 'btn-selected' : ''}`}
                  onClick={() => setFilter('CHANGED')}
                >
                  Any Diff ({activeReplay.totalRecords - activeReplay.unchangedCount})
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${filter === 'UNCHANGED' ? 'btn-selected' : ''}`}
                  onClick={() => setFilter('UNCHANGED')}
                >
                  Unchanged ({activeReplay.unchangedCount})
                </button>
              </div>

              <div className="table-wrap" data-testid="jazz-comparison-table">
                <table>
                  <thead>
                    <tr>
                      <th>Record</th>

                      <th>Baseline ({activeReplay.baselineRuleId.replace('rule_', '')})</th>
                      <th>Candidate ({selectedRule.versionLabel})</th>

                      <th>Diff</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRows.map((row) => {
                      const isSelected = inspectedRow?.record.recordId === row.record.recordId;
                      return (
                        <tr
                          key={row.record.recordId}
                          tabIndex={0}
                          data-testid={`jazz-row-${row.record.recordId}`}
                          className={`row-selectable ${
                            row.qaBypass ? 'row-bypass' : ''
                          } ${isSelected ? 'row-selected' : ''}`}
                          onClick={() => setSelectedRecordId(row.record.recordId)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSelectedRecordId(row.record.recordId);
                            }
                          }}
                        >
                          <td className="mono nowrap">
                            <strong>{row.record.recordId}</strong>
                            <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                              {row.record.equipmentId}
                            </div>
                          </td>
                          <td>
                            {row.baseline.route === 'QA_REVIEW' ? (
                              <span className="badge badge-warn">{row.baseline.route}</span>
                            ) : (
                              <span className="status-text status-text--muted mono">
                                {row.baseline.route}
                              </span>
                            )}
                          </td>
                          <td>
                            {row.qaBypass ? (
                              <span className="badge badge-fail">{row.candidate.route}</span>
                            ) : row.candidate.route === 'QA_REVIEW' ? (
                              <span className="badge badge-warn">{row.candidate.route}</span>
                            ) : (
                              <span className="status-text status-text--muted mono">
                                {row.candidate.route}
                              </span>
                            )}
                          </td>
                          <td>
                            {row.classification === 'QA_BYPASS' ? (
                              <span className="badge badge-fail">QA_BYPASS</span>
                            ) : row.classification === 'RECIPIENT_DIFF' ? (
                              <span className="badge badge-violet">CC_ADDED</span>
                            ) : row.classification === 'ADDED_REVIEW' ? (
                              <span className="badge badge-warn">ADDED_REVIEW</span>
                            ) : (
                              <span className="status-text" style={{ color: 'var(--pass-ink)' }}>
                                MATCH
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <p>
              Run a candidate against the archived records. Each square represents one record. Red marks a
              skipped review. Green means the required review was preserved or no review was required.
            </p>
          )}
        </div>

        {/* Decision Inspector for Selected Row (sticky beside the 6 blocked routes on desktop) */}
        <div className="card sticky-panel" data-testid="jazz-row-inspector">
          <div className="card-header">
            <div>
              <div className="card-eyebrow">Selected Row Decision</div>
              <h3 className="card-title">
                {inspectedRow
                  ? inspectedRow.record.recordId
                  : activeReplay
                    ? 'No matching record'
                    : 'Review before activation'}
              </h3>
              <p className="card-subtitle">
                {inspectedRow
                  ? `${inspectedRow.record.equipmentName} · ${inspectedRow.record.testMethod}`
                  : ''}
              </p>
            </div>
            {inspectedRow && (
              <span
                className={`badge ${
                  inspectedRow.qaBypass
                    ? 'badge-fail'
                    : inspectedRow.classification === 'RECIPIENT_DIFF'
                      ? 'badge-violet'
                      : 'badge-pass'
                }`}
              >
                {inspectedRow.classification}
              </span>
            )}
          </div>

          {inspectedRow ? (
            <div className="section-stack">
              <div className="jz-comparison">
                {[inspectedRow.baseline, inspectedRow.candidate].map((item, i) => (
                  <div key={i} data-alert={i === 1 && inspectedRow.qaBypass}>
                    <small>{i === 0 ? 'Baseline' : 'Candidate'}</small>
                    <b>{item.route === 'QA_REVIEW' ? 'QA review' : 'Auto release'}</b>
                    <span className="mono">{item.matchedRuleCode}</span>
                  </div>
                ))}
              </div>
              <p>{inspectedRow.candidate.reason}</p>
              <details className="jz-info">
                <summary>Decision evidence</summary>
                <div className="kv-grid">
                  <div className="kv-item">
                    <div className="kv-item-label">Equipment &amp; Batch</div>
                    <div className="mono">
                      {inspectedRow.record.equipmentId} · {inspectedRow.record.specimenBatch}
                    </div>
                  </div>
                  <div className="kv-item">
                    <div className="kv-item-label">Calibration Metrics</div>
                    <div className="mono tabular">
                      {inspectedRow.record.calibrationStatus} · {inspectedRow.record.calibrationAgeDays}d ·
                      drift {inspectedRow.record.driftPct.toFixed(2)}% / limit{' '}
                      {inspectedRow.record.toleranceLimitPct.toFixed(2)}%
                    </div>
                  </div>
                </div>

                <div className="callout callout-warn">
                  <strong>Baseline ({activeReplay?.baselineRuleId.replace('rule_', '')}):</strong>{' '}
                  <span className="mono">{inspectedRow.baseline.route}</span> (
                  {inspectedRow.baseline.decision}) via{' '}
                  <span className="mono">{inspectedRow.baseline.matchedRuleCode}</span>
                  <div style={{ marginTop: 4 }}>{inspectedRow.baseline.reason}</div>
                  <div className="mono" style={{ marginTop: 4 }}>
                    Recipients: {inspectedRow.baseline.recipients.join(', ')}
                  </div>
                </div>

                <div className={`callout ${inspectedRow.qaBypass ? 'callout-fail' : 'callout-pass'}`}>
                  <strong>Candidate ({selectedRule.versionLabel}):</strong>{' '}
                  <span className="mono">{inspectedRow.candidate.route}</span> (
                  {inspectedRow.candidate.decision}) via{' '}
                  <span className="mono">{inspectedRow.candidate.matchedRuleCode}</span>
                  <div style={{ marginTop: 4 }}>{inspectedRow.candidate.reason}</div>
                  <div className="mono" style={{ marginTop: 4 }}>
                    Recipients: {inspectedRow.candidate.recipients.join(', ')}
                  </div>
                </div>

                <div className="kv-item">
                  <div className="kv-item-label">Pinned Replay Evidence Metadata</div>
                  <div className="mono" style={{ fontSize: 11.5 }}>
                    replay_id: {activeReplay?.replayId}
                    <br />
                    candidate_hash: {activeReplay?.candidateRuleHash.slice(0, 16)}…
                    <br />
                    baseline_hash: {activeReplay?.baselineRuleHash.slice(0, 16)}…
                    <br />
                    fixture_hash: {activeReplay?.fixtureHash.slice(0, 16)}…
                  </div>
                </div>
              </details>
            </div>
          ) : (
            <p>
              {activeReplay
                ? 'No records match the selected filter.'
                : 'Start with Replay v2. You can compare both versions before changing the active rule.'}
            </p>
          )}
        </div>
      </div>

      {/* Technical Details: Rule Specs & Promotion Audit */}
      <details className="disclosure">
        <summary>
          <span>
            Rule specifications ({state.rules.length}) &amp; promotion gate audit (
            {state.promotionHistory.length})
          </span>
          <span className="mono">
            {state.fixtureVersion} · {state.fixtureHash.slice(0, 10)}
          </span>
        </summary>
        <div className="disclosure-body section-stack">
          <div className="mono">
            Queue {state.liveSideEffects.liveQueueCount} · Baseline{' '}
            {state.liveSideEffects.liveQueueBaselineCount}
          </div>
          {state.rules.map((rule) => (
            <div className="mono" key={rule.ruleId}>
              {rule.versionLabel} · revision {rule.ruleRevision} · {rule.ruleHash}
            </div>
          ))}
          {activeReplay?.staleReason && <p>{activeReplay.staleReason}</p>}
          <div className="grid-2">
            <div>
              <div className="metric-label">Selected Candidate Spec ({selectedRule.versionLabel})</div>
              <pre className="code-block">{JSON.stringify(selectedRule.spec, null, 2)}</pre>
            </div>
            <div>
              <div className="metric-label">
                Active Baseline Spec ({activeRule.versionLabel})
                {v2Rule && selectedRuleId !== 'rule_v2' ? ' · vs current baseline' : ''}
              </div>
              <pre className="code-block">{JSON.stringify(activeRule.spec, null, 2)}</pre>
            </div>
          </div>

          {state.promotionHistory.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Outcome</th>
                    <th>Candidate</th>
                    <th>Rule Hash</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {state.promotionHistory.map((ev) => (
                    <tr key={ev.eventId}>
                      <td>
                        <span className={`badge ${ev.outcome === 'PROMOTED' ? 'badge-pass' : 'badge-fail'}`}>
                          {ev.outcome}
                        </span>
                      </td>
                      <td className="mono">{ev.candidateRuleId}</td>
                      <td className="mono">{ev.candidateRuleHash.slice(0, 12)}</td>
                      <td>{ev.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </details>
    </div>
  );
};
