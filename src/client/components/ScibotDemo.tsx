import './scibot.css';
import React, { useEffect, useState } from 'react';
import type { ChangePlanRecord, ScibotStateResponse } from '../../shared/types';
import { api, type ApiError, type ExecutePlanResponse } from '../api';

interface Props {
  state: ScibotStateResponse;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onUpdate: (next: ScibotStateResponse) => void;
  onError: (msg: string | null) => void;
}

export const ScibotDemo: React.FC<Props> = ({ state, busy, setBusy, onUpdate, onError }) => {
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(state.plans[0]?.planId ?? null);
  const [feedback, setFeedback] = useState<{ kind: 'pass' | 'fail' | 'warn'; text: string } | null>(null);
  const [lastExecResult, setLastExecResult] = useState<ExecutePlanResponse | null>(null);

  useEffect(() => {
    if (state.plans.length === 0) {
      setSelectedPlanId(null);
      return;
    }
    if (!selectedPlanId || !state.plans.some((p) => p.planId === selectedPlanId)) {
      setSelectedPlanId(state.plans[0].planId);
    }
  }, [state.plans, selectedPlanId]);

  const activePlan: ChangePlanRecord | null =
    state.plans.find((p) => p.planId === selectedPlanId) ?? state.plans[0] ?? null;
  const executor = state.users.find((u) => u.userId === 'usr_alex_exec') ?? state.users[0];
  const eq103 = state.equipment.find((e) => e.equipmentId === 'EQ-MT-103');

  const idempotencyKeyForPlan = activePlan ? `idem-${activePlan.planId}-batch-01` : 'idem-none';

  async function handleProposeViaMcp() {
    setBusy(true);
    onError(null);
    try {
      const res = await api.proposePlanViaMcp();
      onUpdate(res.state);
      setSelectedPlanId(res.plan.planId);
      setLastExecResult(null);
      setFeedback({
        kind: 'pass',
        text: `Deterministic local planner proposed ${res.plan.planId} over local MCP (/mcp) for 5 equipment records (plan hash ${res.plan.planHash.slice(0, 12)}). Separate human review is required before execution.`,
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleReview(decision: 'APPROVED' | 'REJECTED') {
    if (!activePlan) return;
    setBusy(true);
    onError(null);
    try {
      const res = await api.reviewPlan(activePlan.planId, decision);
      onUpdate(res.state);
      setFeedback({
        kind: decision === 'APPROVED' ? 'pass' : 'warn',
        text:
          decision === 'APPROVED'
            ? `Reviewer Dr. Elena Vance (QA_LEAD) approved ${res.plan.planId} bound to exact plan hash ${res.plan.planHash.slice(0, 12)}.`
            : `Reviewer Dr. Elena Vance rejected ${res.plan.planId}.`,
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSessionBMutate(action: 'update' | 'restore_previous_value') {
    setBusy(true);
    onError(null);
    try {
      const res = await api.mutateSessionB(action, 'EQ-MT-103');
      onUpdate(res.state);
      const updated = res.state.equipment.find((e) => e.equipmentId === 'EQ-MT-103');
      setFeedback({
        kind: 'warn',
        text:
          action === 'update'
            ? `Second local session updated EQ-MT-103 independently (now rev ${updated?.revision}, owner "${updated?.ownerTeam}"). Any approved plan expecting an earlier revision will abort with 0/5 writes.`
            : `Second local session restored EQ-MT-103 back to its prior field value, advancing its monotonic revision to rev ${updated?.revision}. Earlier invalidated approvals remain permanently invalid.`,
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleExecutorRole() {
    if (!executor) return;
    setBusy(true);
    onError(null);
    const nextRole = executor.role === 'METROLOGY_EXECUTOR' ? 'VIEWER' : 'METROLOGY_EXECUTOR';
    try {
      const res = await api.setUserRole(executor.userId, nextRole);
      onUpdate(res.state);
      setFeedback({
        kind: nextRole === 'VIEWER' ? 'warn' : 'pass',
        text:
          nextRole === 'VIEWER'
            ? `Downgraded ${executor.displayName} to VIEWER after approval. Commit-time permission check will block MCP batch execution with 0/5 writes.`
            : `Restored ${executor.displayName} to METROLOGY_EXECUTOR.`,
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleExecuteViaMcp(retryLabel = false) {
    if (!activePlan || !executor) return;
    setBusy(true);
    onError(null);
    try {
      const res = await api.executePlanViaMcp(activePlan.planId, executor.userId, idempotencyKeyForPlan);
      onUpdate(res.state);
      setLastExecResult(res);
      setFeedback({
        kind: 'pass',
        text: retryLabel
          ? `Lost-response retry succeeded idempotently (${res.outcome}): ${res.detail}`
          : res.detail,
      });
    } catch (err) {
      const typed = err as ApiError;
      if (typed.body?.state) {
        onUpdate(typed.body.state as ScibotStateResponse);
        setLastExecResult(typed.body as unknown as ExecutePlanResponse);
      }
      setFeedback({
        kind: 'fail',
        text: typed.message,
      });
    } finally {
      setBusy(false);
    }
  }

  const receipt = activePlan?.commitReceipt;
  const stale = activePlan?.status === 'INVALIDATED_STALE';
  const pending = activePlan?.status === 'PROPOSED';
  const approved = activePlan?.status === 'APPROVED';
  const replay = receipt && lastExecResult?.idempotentReplay;
  const conflicts = activePlan?.latestConflicts ?? [];
  const mismatch = activePlan?.items.find((item) => !item.revisionMatchesNow);
  const selectedEquipment = state.equipment.filter((eq) => /^EQ-MT-10[1-5]$/.test(eq.equipmentId));
  const failed = !receipt && (stale || feedback?.kind === 'fail');
  const title = replay
    ? 'Same receipt returned'
    : receipt
      ? 'All changes saved'
      : stale
        ? 'Plan out of date'
        : failed
          ? 'No changes applied'
          : activePlan?.status === 'REJECTED'
            ? 'Plan rejected'
            : mismatch
              ? 'A record changed'
              : approved
                ? 'Approved by Elena'
                : pending
                  ? 'Review the changes'
                  : 'Waiting for a plan';
  const tone = receipt ? 'pass' : failed ? 'fail' : mismatch ? 'warn' : 'violet';
  return (
    <div className="sp-work" data-testid="scibot-screen">
      <div className="sp-row sp-title">
        <div>
          <h2>Scibot change plans</h2>
          <p>Review five ownership updates together. A single conflict blocks the whole batch.</p>
        </div>
        <div className="sp-acts">
          {state.plans.length > 1 && (
            <select
              aria-label="Plan history"
              disabled={busy}
              value={activePlan?.planId}
              onChange={(event) => {
                setSelectedPlanId(event.currentTarget.value);
                setFeedback(null);
                setLastExecResult(null);
              }}
            >
              {state.plans.map((plan) => (
                <option key={plan.planId} data-testid={'select-plan-' + plan.planId} value={plan.planId}>
                  {plan.planId} · {plan.status}
                </option>
              ))}
            </select>
          )}
          <button
            className={
              'btn ' + (!activePlan || stale || activePlan.status === 'REJECTED' ? 'btn-primary' : '')
            }
            data-testid="btn-propose-plan"
            disabled={busy}
            onClick={() => void handleProposeViaMcp()}
          >
            {activePlan ? 'New plan' : 'Propose via MCP'}
          </button>
        </div>
      </div>
      <div className="sp-grid">
        <section className="sp-pane" data-testid="scibot-review-panel">
          <div className="sp-row">
            <h3>Record review</h3>
            <span className={'badge badge-' + tone} data-testid="scibot-plan-status">
              {activePlan ? activePlan.planId + ' · ' + activePlan.status : 'No Plan Yet'}
            </span>
          </div>
          <p>Expand a record for all field changes and revision details.</p>
          <div className="sp-columns sp-label">
            <span>Record</span>
            <span>Owner change</span>
            <span>Revision</span>
          </div>
          {selectedEquipment.map((eq) => {
            const item = activePlan?.items.find((i) => i.equipmentId === eq.equipmentId);
            const changed = item && !item.revisionMatchesNow && !receipt;
            return (
              <details
                key={eq.equipmentId}
                className={'sp-item ' + (changed ? 'changed' : '')}
                data-testid={item ? 'plan-item-' + item.equipmentId : undefined}
              >
                <summary className="sp-columns">
                  <b className="mono">{eq.equipmentId}</b>
                  <span>
                    {item?.before.ownerTeam ?? eq.ownerTeam}
                    {item && (
                      <>
                        <i> → </i>
                        <strong>{item.after.ownerTeam}</strong>
                      </>
                    )}
                  </span>
                  <span className={changed ? 'sp-bad' : ''}>
                    {item && <>v{item.expectedRevision} → </>}v{eq.revision}
                    {changed && <small>STALE CONFLICT</small>}
                  </span>
                </summary>
                <div className="sp-extra">
                  <b>{eq.equipmentName}</b>
                  {item && (
                    <>
                      <p>
                        Maintenance window · {item.before.maintenanceWindow} → {item.after.maintenanceWindow}
                      </p>
                      <p>
                        Review interval · {item.before.calibrationIntervalDays} →{' '}
                        {item.after.calibrationIntervalDays} days
                      </p>
                    </>
                  )}
                  <p>
                    Current record · {eq.ownerTeam} · {eq.maintenanceWindow} · {eq.calibrationIntervalDays}{' '}
                    days
                  </p>
                </div>
              </details>
            );
          })}
          <div className="sp-row sp-review">
            <div data-testid={activePlan?.approval ? 'scibot-approval-record' : undefined}>
              <strong>Dr. Elena Vance · QA lead</strong>
              <p>
                {activePlan?.approval
                  ? activePlan.approval.decision + ' · ' + activePlan.approval.planHash.slice(0, 12)
                  : 'Only a human reviewer can approve.'}
              </p>
            </div>
            {activePlan && (
              <div className="sp-acts">
                <button
                  className="btn"
                  disabled={busy || !pending}
                  data-testid="btn-reject-plan"
                  onClick={() => void handleReview('REJECTED')}
                >
                  Reject
                </button>
                <button
                  className={'btn ' + (pending ? 'btn-primary' : '')}
                  disabled={busy || !pending}
                  data-testid="btn-approve-plan"
                  onClick={() => void handleReview('APPROVED')}
                >
                  Approve plan
                </button>
              </div>
            )}
          </div>
        </section>
        <div className="sp-side">
          <section className="sp-pane">
            <div className="sp-row">
              <h3>Execution receipt</h3>
              <span className="badge badge-violet" data-testid="scibot-mcp-badge">
                Local MCP
              </span>
            </div>
            <div className={'sp-result sp-' + tone} aria-live="polite" key={title}>
              <div className="sp-row">
                <strong>{title}</strong>
                <b>{receipt?.appliedCount ?? 0}/5</b>
              </div>
              {receipt ? (
                <div data-testid="scibot-receipt-card">
                  <span>
                    {receipt.batchId} · {receipt.auditEntryCount} audit entries in one transaction.
                  </span>
                  {replay && (
                    <div data-testid="scibot-idempotent-badge">The retry created no duplicate writes.</div>
                  )}
                </div>
              ) : conflicts.length ? (
                <div data-testid="scibot-conflict-card">
                  {conflicts.map((c) => (
                    <div key={c.equipmentId}>
                      {c.equipmentId} · expected v{c.expectedRevision}, found v{c.actualRevision}. Start a new
                      plan.
                    </div>
                  ))}
                </div>
              ) : (
                <span>
                  {failed
                    ? 'Review the last attempt below.'
                    : mismatch
                      ? mismatch.equipmentId + ' has changed since the preview.'
                      : approved
                        ? 'Permissions and revisions will be checked again.'
                        : pending
                          ? 'Approve the exact changes before running them.'
                          : 'Start with a proposal from the local planner.'}
                </span>
              )}
            </div>
            <div className="sp-acts">
              <button
                className={'btn ' + (approved ? 'btn-primary' : '')}
                disabled={busy || !activePlan}
                data-testid="btn-execute-plan"
                onClick={() => void handleExecuteViaMcp(false)}
              >
                Execute via MCP
              </button>
              <button
                className={'btn ' + (receipt ? 'btn-primary' : '')}
                disabled={busy || !receipt}
                data-testid="btn-retry-idempotent"
                onClick={() => void handleExecuteViaMcp(true)}
              >
                Retry same request
              </button>
            </div>
            <div className="sp-stats">
              <span>
                <b data-testid="scibot-committed-batches">{state.committedBatches.length}</b> committed
                batches
              </span>
              <span>
                <b data-testid="scibot-audit-count">{state.auditLog.length}</b> audit entries
              </span>
            </div>
          </section>
          <section className="sp-pane sp-sim">
            <div className="sp-row">
              <strong>Simulate a second session</strong>
              <span className="mono" data-testid="eq103-revision">
                rev {eq103?.revision ?? 1}
              </span>
            </div>
            <div className="sp-acts">
              <button
                className="btn btn-sm"
                data-testid="btn-session-b-update"
                disabled={busy}
                onClick={() => void handleSessionBMutate('update')}
              >
                Edit EQ-MT-103
              </button>
              <button
                className="btn btn-sm"
                data-testid="btn-session-b-restore"
                disabled={busy}
                onClick={() => void handleSessionBMutate('restore_previous_value')}
              >
                Restore value
              </button>
            </div>
            <div className="sp-row">
              <div>
                {executor?.displayName} ·{' '}
                <span className="mono" data-testid="scibot-executor-role">
                  {executor?.role}
                </span>
              </div>
              <button
                className="btn btn-sm"
                data-testid="btn-toggle-executor-role"
                disabled={busy}
                onClick={() => void handleToggleExecutorRole()}
              >
                {executor?.canExecuteChangePlans ? 'Make viewer' : 'Restore access'}
              </button>
            </div>
          </section>
        </div>
      </div>
      {feedback && (
        <details className="disclosure" key={feedback.text} open={failed && !stale}>
          <summary>
            Last action · {title}
            <span>Details +</span>
          </summary>
          <div className="disclosure-body" data-testid="scibot-exec-feedback">
            {feedback.text}
          </div>
        </details>
      )}
      <details className="disclosure">
        <summary>
          <span>
            Live SQLite equipment table ({state.equipment.length}), committed audit log (
            {state.auditLog.length}) &amp; MCP attempts ({state.executionAttempts.length})
          </span>
          <span className="mono">Source of truth: SQLite WAL</span>
        </summary>
        <div className="disclosure-body section-stack">
          <p>{state.plannerNote}</p>
          <div className="mono">
            {state.mcpEndpoint} · execute_change_plan · {idempotencyKeyForPlan}
          </div>
          {activePlan && (
            <p>
              {activePlan.title} · {activePlan.planHash} · {activePlan.approval?.comment}
            </p>
          )}
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Equipment ID</th>
                  <th>Owner Team</th>
                  <th>Maintenance Window</th>
                  <th>Cal Interval</th>
                  <th>Monotonic Rev</th>
                  <th>Updated By</th>
                </tr>
              </thead>
              <tbody>
                {state.equipment.map((eq) => (
                  <tr key={eq.equipmentId} data-testid={`live-eq-${eq.equipmentId}`}>
                    <td className="mono">
                      <strong>{eq.equipmentId}</strong>
                    </td>
                    <td>{eq.ownerTeam}</td>
                    <td className="mono">{eq.maintenanceWindow}</td>
                    <td className="tabular">{eq.calibrationIntervalDays}d</td>
                    <td className="mono tabular">
                      <strong>rev {eq.revision}</strong>
                    </td>
                    <td className="mono">{eq.updatedBy}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {state.executionAttempts.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Outcome</th>
                    <th>Plan</th>
                    <th>Channel</th>
                    <th>Executor Role</th>
                    <th>Written</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {state.executionAttempts.map((a) => (
                    <tr key={a.attemptId}>
                      <td>
                        <span
                          className={`badge ${
                            a.outcome === 'COMMITTED'
                              ? 'badge-pass'
                              : a.outcome === 'IDEMPOTENT_REPLAY'
                                ? 'badge-violet'
                                : 'badge-fail'
                          }`}
                        >
                          {a.outcome}
                        </span>
                      </td>
                      <td className="mono">{a.planId}</td>
                      <td className="mono">{a.sourceChannel}</td>
                      <td className="mono">{a.executorRole}</td>
                      <td className="tabular">{a.writtenCount}</td>
                      <td>{a.detail}</td>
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
