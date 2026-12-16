import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callLocalMcpTool } from '../src/mcp/server.js';
import { sha256Hex, verifyBundleOffline } from '../src/server/cryptoUtils.js';
import { startWorkbenchServer, type StartedWorkbenchServer } from '../src/server/index.js';

let tmpDir: string;
let srv: StartedWorkbenchServer;

async function jsonReq<T = Record<string, unknown>>(
  urlPath: string,
  body?: unknown
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${srv.baseUrl}${urlPath}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

describe('Scispot-Inspired LabOS Workbench (Materials-Testing Synthetic Workspace)', () => {
  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scispot-vitest-'));
    srv = await startWorkbenchServer({
      port: 0,
      dbPath: path.join(tmpDir, 'workbench.db'),
      signingKeyDir: path.join(tmpDir, 'keys'),
    });
  });

  afterEach(async () => {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Demo 1A (Jazz Lead): replays v1 vs v2 over 24 frozen records, surfaces 6 silent QA bypasses first, blocks v2, and creates 0 live side effects', async () => {
    const initial = await jsonReq<{
      activeRuleId: string;
      frozenRecordCount: number;
      liveSideEffects: { liveQueueCount: number; mockNotificationCount: number };
    }>('/api/jazz/state');
    expect(initial.status).toBe(200);
    expect(initial.body.activeRuleId).toBe('rule_v1');
    expect(initial.body.frozenRecordCount).toBe(24);
    expect(initial.body.liveSideEffects.liveQueueCount).toBe(2);
    expect(initial.body.liveSideEffects.mockNotificationCount).toBe(0);

    const replayV2 = await jsonReq<{
      replay: {
        verdict: string;
        bypassCount: number;
        totalRecords: number;
        rows: Array<{ record: { recordId: string }; qaBypass: boolean; classification: string }>;
      };
      state: { liveSideEffects: { liveQueueCount: number; mockNotificationCount: number } };
    }>('/api/jazz/replay', { candidateRuleId: 'rule_v2' });

    expect(replayV2.status).toBe(200);
    expect(replayV2.body.replay.totalRecords).toBe(24);
    expect(replayV2.body.replay.bypassCount).toBe(6);
    expect(replayV2.body.replay.verdict).toBe('BLOCKED');
    // Verify the 6 bypassed QA-review rows are sorted first
    expect(replayV2.body.replay.rows.slice(0, 6).every((r) => r.qaBypass)).toBe(true);
    expect(replayV2.body.replay.rows.slice(6).every((r) => !r.qaBypass)).toBe(true);
    // Zero live queue or notification side effects
    expect(replayV2.body.state.liveSideEffects.liveQueueCount).toBe(2);
    expect(replayV2.body.state.liveSideEffects.mockNotificationCount).toBe(0);

    // Promoting v2 must be blocked and leave v1 active
    const promoV2 = await jsonReq<{
      promoted: boolean;
      outcome: string;
      state: { activeRuleId: string };
    }>('/api/jazz/promote', { candidateRuleId: 'rule_v2' });
    expect(promoV2.status).toBe(409);
    expect(promoV2.body.promoted).toBe(false);
    expect(promoV2.body.outcome).toBe('BLOCKED_BYPASS');
    expect(promoV2.body.state.activeRuleId).toBe('rule_v1');
  });

  it('Demo 1B (Jazz Pinned Evidence & Active Rule Lock): edit or restore requires fresh replay even with identical hash, and active rule cannot be edited', async () => {
    const replayV3 = await jsonReq<{
      replay: { verdict: string; bypassCount: number; isStale: boolean; candidateRuleRevision: number };
    }>('/api/jazz/replay', { candidateRuleId: 'rule_v3' });
    expect(replayV3.status).toBe(200);
    expect(replayV3.body.replay.verdict).toBe('PASSED');
    expect(replayV3.body.replay.bypassCount).toBe(0);
    expect(replayV3.body.replay.isStale).toBe(false);
    expect(replayV3.body.replay.candidateRuleRevision).toBe(1);

    // Edit v3 after pass -> old replay becomes STALE and promotion must fail
    const editRes = await jsonReq<{
      state: { latestReplaysByRule: Record<string, { isStale: boolean; staleReason: string | null }> };
    }>('/api/jazz/rules/rule_v3/edit', { maxCalibrationAgeDays: 95 });
    expect(editRes.status).toBe(200);
    expect(editRes.body.state.latestReplaysByRule['rule_v3'].isStale).toBe(true);
    expect(editRes.body.state.latestReplaysByRule['rule_v3'].staleReason).toContain('edited after replay');

    const blockedPromo = await jsonReq<{
      promoted: boolean;
      outcome: string;
      state: { activeRuleId: string };
    }>('/api/jazz/promote', { candidateRuleId: 'rule_v3' });
    expect(blockedPromo.status).toBe(409);
    expect(blockedPromo.body.promoted).toBe(false);
    expect(blockedPromo.body.outcome).toBe('BLOCKED_STALE');
    expect(blockedPromo.body.state.activeRuleId).toBe('rule_v1');

    // Restore clean v3 (same canonical hash as rev 1, but rev advances to 3) -> MUST STILL BE STALE & BLOCKED until replayed!
    const restoreRes = await jsonReq<{
      rule: { ruleRevision: number; ruleHash: string };
      state: { latestReplaysByRule: Record<string, { isStale: boolean; staleReason: string | null }> };
    }>('/api/jazz/rules/rule_v3/restore', {});
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.rule.ruleRevision).toBe(3);
    expect(restoreRes.body.state.latestReplaysByRule['rule_v3'].isStale).toBe(true);

    const blockedAfterRestore = await jsonReq<{
      promoted: boolean;
      outcome: string;
      state: { activeRuleId: string };
    }>('/api/jazz/promote', { candidateRuleId: 'rule_v3' });
    expect(blockedAfterRestore.status).toBe(409);
    expect(blockedAfterRestore.body.promoted).toBe(false);
    expect(blockedAfterRestore.body.outcome).toBe('BLOCKED_STALE');
    expect(blockedAfterRestore.body.state.activeRuleId).toBe('rule_v1');

    // Fresh replay at rev 3 passes and allows promotion
    const retest = await jsonReq<{
      replay: { verdict: string; isStale: boolean; candidateRuleRevision: number };
    }>('/api/jazz/replay', { candidateRuleId: 'rule_v3' });
    expect(retest.body.replay.verdict).toBe('PASSED');
    expect(retest.body.replay.isStale).toBe(false);
    expect(retest.body.replay.candidateRuleRevision).toBe(3);

    const promoOk = await jsonReq<{
      promoted: boolean;
      outcome: string;
      state: {
        activeRuleId: string;
        activeRuleHash: string;
        liveSideEffects: { liveQueueCount: number; mockNotificationCount: number };
      };
    }>('/api/jazz/promote', { candidateRuleId: 'rule_v3' });
    expect(promoOk.status).toBe(200);
    expect(promoOk.body.promoted).toBe(true);
    expect(promoOk.body.outcome).toBe('PROMOTED');
    expect(promoOk.body.state.activeRuleId).toBe('rule_v3');
    expect(promoOk.body.state.liveSideEffects.liveQueueCount).toBe(2);
    expect(promoOk.body.state.liveSideEffects.mockNotificationCount).toBe(0);

    const activeHashBefore = promoOk.body.state.activeRuleHash;

    // Attempting to edit or restore active rule v3 MUST be rejected at the server (HTTP 409)
    const activeEditBlocked = await jsonReq<{ error: string }>('/api/jazz/rules/rule_v3/edit', {
      maxCalibrationAgeDays: 120,
    });
    expect(activeEditBlocked.status).toBe(409);
    expect(activeEditBlocked.body.error).toContain('Cannot edit active production rule');

    const activeRestoreBlocked = await jsonReq<{ error: string }>(
      '/api/jazz/rules/rule_v3/restore',
      {}
    );
    expect(activeRestoreBlocked.status).toBe(409);
    expect(activeRestoreBlocked.body.error).toContain('Cannot restore active production rule');

    const afterState = await jsonReq<{ activeRuleId: string; activeRuleHash: string }>(
      '/api/jazz/state'
    );
    expect(afterState.body.activeRuleId).toBe('rule_v3');
    expect(afterState.body.activeRuleHash).toBe(activeHashBefore);
  });

  it('Demo 2A (Scibot MCP Stale-Batch Rejection): aborts 0/5 rows on EQ-MT-103 conflict and stays invalid even after value restore', async () => {
    const proposed = await callLocalMcpTool<{
      planId: string;
      itemCount: number;
      status: string;
    }>(srv.mcpUrl, 'propose_change_plan', { proposedBy: 'vitest-mcp-client' });
    expect(proposed.isError).toBe(false);
    expect(proposed.payload.planId).toBe('plan_001');
    expect(proposed.payload.itemCount).toBe(5);
    expect(proposed.payload.status).toBe('PROPOSED');

    // Unapproved execution over MCP must be blocked (0 writes)
    const unapprovedExec = await callLocalMcpTool<{
      ok: boolean;
      outcome: string;
      writtenCount: number;
    }>(srv.mcpUrl, 'execute_change_plan', {
      planId: 'plan_001',
      executorUserId: 'usr_alex_exec',
      idempotencyKey: 'idem-unapproved-1',
    });
    expect(unapprovedExec.isError).toBe(true);
    expect(unapprovedExec.payload.outcome).toBe('BLOCKED_NOT_APPROVED');
    expect(unapprovedExec.payload.writtenCount).toBe(0);

    // Approve plan on separate human review surface
    const approveRes = await jsonReq('/api/scibot/plans/plan_001/review', {
      reviewerUserId: 'usr_elena_qa',
      decision: 'APPROVED',
    });
    expect(approveRes.status).toBe(200);

    // Mutate EQ-MT-103 through a second local session (rev 1 -> 2)
    await jsonReq('/api/scibot/session-b/mutate', {
      equipmentId: 'EQ-MT-103',
      action: 'update',
    });

    // Execute original approved plan via MCP -> 0 of 5 rows change, names EQ-MT-103
    const staleExec = await callLocalMcpTool<{
      ok: boolean;
      outcome: string;
      writtenCount: number;
      conflicts: Array<{ equipmentId: string; expectedRevision: number; actualRevision: number }>;
    }>(srv.mcpUrl, 'execute_change_plan', {
      planId: 'plan_001',
      executorUserId: 'usr_alex_exec',
      idempotencyKey: 'idem-stale-1',
    });
    expect(staleExec.isError).toBe(true);
    expect(staleExec.payload.outcome).toBe('ABORTED_STALE');
    expect(staleExec.payload.writtenCount).toBe(0);
    expect(staleExec.payload.conflicts[0]?.equipmentId).toBe('EQ-MT-103');
    expect(staleExec.payload.conflicts[0]?.expectedRevision).toBe(1);
    expect(staleExec.payload.conflicts[0]?.actualRevision).toBe(2);

    // Verify SQLite directly: EQ-MT-101, 102, 104, 105 untouched (rev 1), 0 committed batches, 0 audit entries
    const eqAfterStale = await jsonReq<{
      equipment: Array<{ equipmentId: string; revision: number; ownerTeam: string }>;
      committedBatches: unknown[];
      auditLog: unknown[];
    }>('/api/scibot/state');
    expect(eqAfterStale.body.committedBatches).toHaveLength(0);
    expect(eqAfterStale.body.auditLog).toHaveLength(0);
    for (const id of ['EQ-MT-101', 'EQ-MT-102', 'EQ-MT-104', 'EQ-MT-105']) {
      expect(eqAfterStale.body.equipment.find((e) => e.equipmentId === id)?.revision).toBe(1);
    }

    // Restore EQ-MT-103 previous field value (rev 2 -> 3) -> old plan_001 MUST remain invalid!
    await jsonReq('/api/scibot/session-b/mutate', {
      equipmentId: 'EQ-MT-103',
      action: 'restore_previous_value',
    });
    const retryAfterRestore = await callLocalMcpTool<{
      ok: boolean;
      outcome: string;
      writtenCount: number;
    }>(srv.mcpUrl, 'execute_change_plan', {
      planId: 'plan_001',
      executorUserId: 'usr_alex_exec',
      idempotencyKey: 'idem-stale-after-restore',
    });
    expect(retryAfterRestore.isError).toBe(true);
    expect(retryAfterRestore.payload.outcome).toBe('ABORTED_STALE');
    expect(retryAfterRestore.payload.writtenCount).toBe(0);
  });

  it('Demo 2B (Scibot Permission Recheck + Atomic Commit + Lost-Response Idempotency): blocks downgraded executor, commits 5/5 once, and returns original receipt on retry', async () => {
    const proposed = await callLocalMcpTool<{ planId: string }>(
      srv.mcpUrl,
      'propose_change_plan',
      { proposedBy: 'vitest-mcp-client' }
    );
    const planId = proposed.payload.planId;

    await jsonReq(`/api/scibot/plans/${planId}/review`, {
      reviewerUserId: 'usr_elena_qa',
      decision: 'APPROVED',
    });

    // Downgrade executor after approval -> commit-time permission check blocks entire batch
    await jsonReq('/api/scibot/users/usr_alex_exec/role', { role: 'VIEWER' });
    const blockedPerm = await callLocalMcpTool<{
      ok: boolean;
      httpStatus: number;
      outcome: string;
      writtenCount: number;
    }>(srv.mcpUrl, 'execute_change_plan', {
      planId,
      executorUserId: 'usr_alex_exec',
      idempotencyKey: 'idem-perm-check-1',
    });
    expect(blockedPerm.isError).toBe(true);
    expect(blockedPerm.payload.httpStatus).toBe(403);
    expect(blockedPerm.payload.outcome).toBe('BLOCKED_PERMISSION');
    expect(blockedPerm.payload.writtenCount).toBe(0);

    // Restore executor role -> atomic commit applies all 5 edits + 5 audit entries in 1 transaction
    await jsonReq('/api/scibot/users/usr_alex_exec/role', { role: 'METROLOGY_EXECUTOR' });
    const committed = await callLocalMcpTool<{
      ok: boolean;
      outcome: string;
      writtenCount: number;
      idempotentReplay: boolean;
      receipt: { batchId: string; appliedCount: number; auditEntryCount: number; committedAt: string };
    }>(srv.mcpUrl, 'execute_change_plan', {
      planId,
      executorUserId: 'usr_alex_exec',
      idempotencyKey: 'idem-commit-01',
    });
    expect(committed.isError).toBe(false);
    expect(committed.payload.outcome).toBe('COMMITTED');
    expect(committed.payload.writtenCount).toBe(5);
    expect(committed.payload.idempotentReplay).toBe(false);
    expect(committed.payload.receipt.appliedCount).toBe(5);
    expect(committed.payload.receipt.auditEntryCount).toBe(5);

    // Simulate lost response: retry same execution with exact same idempotencyKey
    const replayed = await callLocalMcpTool<{
      ok: boolean;
      outcome: string;
      writtenCount: number;
      idempotentReplay: boolean;
      receipt: { batchId: string; committedAt: string };
    }>(srv.mcpUrl, 'execute_change_plan', {
      planId,
      executorUserId: 'usr_alex_exec',
      idempotencyKey: 'idem-commit-01',
    });
    expect(replayed.isError).toBe(false);
    expect(replayed.payload.outcome).toBe('IDEMPOTENT_REPLAY');
    expect(replayed.payload.writtenCount).toBe(0);
    expect(replayed.payload.idempotentReplay).toBe(true);
    expect(replayed.payload.receipt.batchId).toBe(committed.payload.receipt.batchId);
    expect(replayed.payload.receipt.committedAt).toBe(committed.payload.receipt.committedAt);

    // Verify directly in SQLite: strictly 1 committed batch, 5 audit rows, all 5 records at rev 2
    const batchesCount = (
      srv.ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM scibot_committed_batches`).get() as {
        cnt: number;
      }
    ).cnt;
    const auditCount = (
      srv.ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM scibot_audit_log`).get() as { cnt: number }
    ).cnt;
    expect(batchesCount).toBe(1);
    expect(auditCount).toBe(5);
    for (const id of ['EQ-MT-101', 'EQ-MT-102', 'EQ-MT-103', 'EQ-MT-104', 'EQ-MT-105']) {
      const row = srv.ctx.db
        .prepare(`SELECT revision, owner_team FROM equipment_records WHERE equipment_id = ?`)
        .get(id) as { revision: number; owner_team: string };
      expect(row.revision).toBe(2);
      expect(row.owner_team).toBe('Metrology & Calibration Ops');
    }
  });

  it('Demo 2C (Cross-Demo Scibot + Calibration): calibration correction advances EQ-MT-104 revision atomically, causing old MCP plan to commit 0/5 while a fresh approved plan commits once', async () => {
    const prop1 = await callLocalMcpTool<{ planId: string }>(srv.mcpUrl, 'propose_change_plan', {
      proposedBy: 'vitest-cross-demo',
    });
    expect(prop1.payload.planId).toBe('plan_001');

    const approve1 = await jsonReq('/api/scibot/plans/plan_001/review', {
      reviewerUserId: 'usr_elena_qa',
      decision: 'APPROVED',
    });
    expect(approve1.status).toBe(200);

    // Apply seeded Calibration correction to EQ-MT-104 before executing plan_001
    const calRes = await jsonReq<{ deduplicated: boolean }>('/api/calibration/corrections', {});
    expect(calRes.status).toBe(200);
    expect(calRes.body.deduplicated).toBe(false);

    // EQ-MT-104 revision must have advanced atomically from 1 -> 2
    const eq104AfterCal = srv.ctx.db
      .prepare(`SELECT revision, calibration_status FROM equipment_records WHERE equipment_id = 'EQ-MT-104'`)
      .get() as { revision: number; calibration_status: string };
    expect(eq104AfterCal.revision).toBe(2);
    expect(eq104AfterCal.calibration_status).toBe('OUT_OF_TOLERANCE');

    // Executing old approved plan_001 via MCP must commit 0/5 and name EQ-MT-104
    const staleExec = await callLocalMcpTool<{
      ok: boolean;
      outcome: string;
      writtenCount: number;
      conflicts: Array<{
        equipmentId: string;
        expectedRevision: number;
        actualRevision: number;
        currentCalibrationStatus: string;
      }>;
    }>(srv.mcpUrl, 'execute_change_plan', {
      planId: 'plan_001',
      executorUserId: 'usr_alex_exec',
      idempotencyKey: 'idem-cross-demo-old',
    });
    expect(staleExec.isError).toBe(true);
    expect(staleExec.payload.outcome).toBe('ABORTED_STALE');
    expect(staleExec.payload.writtenCount).toBe(0);
    expect(staleExec.payload.conflicts[0]?.equipmentId).toBe('EQ-MT-104');
    expect(staleExec.payload.conflicts[0]?.expectedRevision).toBe(1);
    expect(staleExec.payload.conflicts[0]?.actualRevision).toBe(2);
    expect(staleExec.payload.conflicts[0]?.currentCalibrationStatus).toBe('OUT_OF_TOLERANCE');

    const batchesAfterAbort = (
      srv.ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM scibot_committed_batches`).get() as {
        cnt: number;
      }
    ).cnt;
    expect(batchesAfterAbort).toBe(0);

    // Propose fresh plan_002 (pinned to EQ-MT-104 rev 2), approve, and execute via MCP -> commits 5/5 once
    const prop2 = await callLocalMcpTool<{ planId: string }>(srv.mcpUrl, 'propose_change_plan', {
      proposedBy: 'vitest-cross-demo',
    });
    expect(prop2.payload.planId).toBe('plan_002');
    await jsonReq('/api/scibot/plans/plan_002/review', {
      reviewerUserId: 'usr_elena_qa',
      decision: 'APPROVED',
    });

    const freshCommit = await callLocalMcpTool<{
      ok: boolean;
      outcome: string;
      writtenCount: number;
      receipt: { batchId: string; appliedCount: number };
    }>(srv.mcpUrl, 'execute_change_plan', {
      planId: 'plan_002',
      executorUserId: 'usr_alex_exec',
      idempotencyKey: 'idem-cross-demo-fresh',
    });
    expect(freshCommit.isError).toBe(false);
    expect(freshCommit.payload.outcome).toBe('COMMITTED');
    expect(freshCommit.payload.writtenCount).toBe(5);
    expect(freshCommit.payload.receipt.appliedCount).toBe(5);

    const eq104Final = srv.ctx.db
      .prepare(
        `SELECT revision, calibration_status, owner_team FROM equipment_records WHERE equipment_id = 'EQ-MT-104'`
      )
      .get() as { revision: number; calibration_status: string; owner_team: string };
    expect(eq104Final.revision).toBe(3);
    expect(eq104Final.calibration_status).toBe('OUT_OF_TOLERANCE');
    expect(eq104Final.owner_team).toBe('Metrology & Calibration Ops');
  });

  it('Demo 3A (Calibration Hold & Controls): holds affected drafts, creates released correction notices with original recipients, keeps files byte-intact, leaves both controls unchanged, and dedupes reapply', async () => {
    const beforeState = await jsonReq<{
      reports: Array<{
        reportId: string;
        filePath: string | null;
        originalFileSha256: string | null;
      }>;
    }>('/api/calibration/state');
    const preHashes = new Map<string, string>();
    for (const r of beforeState.body.reports) {
      if (r.filePath) {
        preHashes.set(r.reportId, sha256Hex(fs.readFileSync(r.filePath)));
      }
    }

    const apply1 = await jsonReq<{
      deduplicated: boolean;
      affectedDraftCount: number;
      affectedReleasedCount: number;
      state: {
        holds: Array<{ reportId: string; dependencyPath: string[] }>;
        correctionNotices: Array<{
          reportId: string;
          originalDeliveryId: string;
          recipients: string[];
        }>;
        reports: Array<{
          reportId: string;
          status: string;
          controlCategory: string;
          bytesUnchanged: boolean | null;
          filePath: string | null;
          holdId: string | null;
          correctionNoticeId: string | null;
        }>;
      };
    }>('/api/calibration/corrections', {});

    expect(apply1.status).toBe(200);
    expect(apply1.body.deduplicated).toBe(false);
    expect(apply1.body.affectedDraftCount).toBe(2);
    expect(apply1.body.affectedReleasedCount).toBe(2);
    expect(apply1.body.state.holds.map((h) => h.reportId).sort()).toEqual([
      'RPT-MT-2026-403',
      'RPT-MT-2026-404',
    ]);
    expect(apply1.body.state.correctionNotices.map((n) => n.reportId).sort()).toEqual([
      'RPT-MT-2026-401',
      'RPT-MT-2026-402',
    ]);
    expect(
      apply1.body.state.correctionNotices.find((n) => n.reportId === 'RPT-MT-2026-401')?.recipients
    ).toEqual(['qa-archive@apex-materials.local', 'intake@nordic-alloys.example']);

    // Verify released report files are byte-for-byte identical on disk
    for (const r of apply1.body.state.reports) {
      if (r.filePath) {
        expect(sha256Hex(fs.readFileSync(r.filePath))).toBe(preHashes.get(r.reportId));
        expect(r.bytesUnchanged).toBe(true);
      }
    }

    // Both controls (outside window on EQ-MT-104 & different equipment EQ-MT-109) strictly unchanged
    const outsideCtrl = apply1.body.state.reports.find((r) => r.reportId === 'RPT-MT-2026-398');
    const otherEqDraft = apply1.body.state.reports.find((r) => r.reportId === 'RPT-MT-2026-405');
    const otherEqRel = apply1.body.state.reports.find((r) => r.reportId === 'RPT-MT-2026-406');
    expect(outsideCtrl?.status).toBe('RELEASED');
    expect(outsideCtrl?.correctionNoticeId).toBeNull();
    expect(otherEqDraft?.status).toBe('DRAFT');
    expect(otherEqDraft?.holdId).toBeNull();
    expect(otherEqRel?.status).toBe('RELEASED');
    expect(otherEqRel?.correctionNoticeId).toBeNull();

    // Reapplying the same correction creates 0 duplicate holds and 0 duplicate notices
    const apply2 = await jsonReq<{
      deduplicated: boolean;
      state: { holds: unknown[]; correctionNotices: unknown[] };
    }>('/api/calibration/corrections', {});
    expect(apply2.status).toBe(200);
    expect(apply2.body.deduplicated).toBe(true);
    expect(apply2.body.state.holds).toHaveLength(2);
    expect(apply2.body.state.correctionNotices).toHaveLength(2);
  });

  it('Demo 3B (Ed25519 Signed Evidence Bundle): original bundle verifies offline, while editing a file AND recomputing manifest.json fails Ed25519 verification', async () => {
    await jsonReq('/api/calibration/corrections', {});

    const exported = await jsonReq<{
      bundle: { bundleId: string; bundleDir: string; trustedPublicKeyPath: string };
      verification: { valid: boolean; signatureValid: boolean; hashMismatches: string[] };
    }>('/api/calibration/export-bundle', {});
    expect(exported.status).toBe(200);
    expect(exported.body.verification.valid).toBe(true);
    expect(exported.body.verification.signatureValid).toBe(true);
    expect(exported.body.verification.hashMismatches).toEqual([]);

    // Confirm offline verification works with NO database dependency
    const offlineOk = verifyBundleOffline(
      exported.body.bundle.bundleDir,
      exported.body.bundle.trustedPublicKeyPath
    );
    expect(offlineOk.valid).toBe(true);
    expect(offlineOk.signatureValid).toBe(true);

    // Confirm private signing key is NOT inside the exported bundle
    const bundleEntries = fs.readdirSync(exported.body.bundle.bundleDir);
    expect(bundleEntries.some((f) => f.includes('private') || f.endsWith('.pem'))).toBe(false);

    // Edit bundled file AND recompute manifest.json -> unsigned hash matches, Ed25519 signature MUST FAIL
    const tamper = await jsonReq<{
      manifestRehashed: boolean;
      originalVerification: { valid: boolean };
      tamperedVerification: {
        valid: boolean;
        signatureValid: boolean;
        hashMismatches: string[];
      };
    }>(`/api/calibration/bundles/${exported.body.bundle.bundleId}/tamper-check`, {});
    expect(tamper.status).toBe(200);
    expect(tamper.body.manifestRehashed).toBe(true);
    expect(tamper.body.originalVerification.valid).toBe(true);
    expect(tamper.body.tamperedVerification.hashMismatches).toEqual([]);
    expect(tamper.body.tamperedVerification.signatureValid).toBe(false);
    expect(tamper.body.tamperedVerification.valid).toBe(false);
  });

  it('Demo 3C (Pre-Sign Export Digest Guard): rejects export with 409 and creates zero signed bundles when a released file is modified or missing before export', async () => {
    await jsonReq('/api/calibration/corrections', {});

    const report401Path = path.join(srv.ctx.releasedReportsDir, 'RPT-MT-2026-401_rev1.txt');
    const report402Path = path.join(srv.ctx.releasedReportsDir, 'RPT-MT-2026-402_rev1.txt');
    const original401Bytes = fs.readFileSync(report401Path);

    // 1. Modify released report file BEFORE export -> export must reject with 409 and leave 0 signed bundles
    fs.appendFileSync(report401Path, '\n[ALTERED BEFORE EXPORT]\n', 'utf8');
    const mismatchedExport = await jsonReq<{ error: string }>('/api/calibration/export-bundle', {});
    expect(mismatchedExport.status).toBe(409);
    expect(mismatchedExport.body.error).toContain('RPT-MT-2026-401');
    expect(mismatchedExport.body.error).toContain('digest mismatch');

    expect(
      (srv.ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM evidence_bundles`).get() as { cnt: number })
        .cnt
    ).toBe(0);
    expect(fs.readdirSync(srv.ctx.exportsDir)).toHaveLength(0);

    // 2. Restore 401 and remove 402 -> missing required released file must also reject with 409 and leave 0 signed bundles
    fs.writeFileSync(report401Path, original401Bytes);
    fs.unlinkSync(report402Path);
    const missingExport = await jsonReq<{ error: string }>('/api/calibration/export-bundle', {});
    expect(missingExport.status).toBe(409);
    expect(missingExport.body.error).toContain('RPT-MT-2026-402');
    expect(missingExport.body.error).toContain('missing from disk');

    expect(
      (srv.ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM evidence_bundles`).get() as { cnt: number })
        .cnt
    ).toBe(0);
    expect(fs.readdirSync(srv.ctx.exportsDir)).toHaveLength(0);
  });

  it('Reset restores all three demos cleanly to their seeded starting state', async () => {
    await jsonReq('/api/jazz/replay', { candidateRuleId: 'rule_v3' });
    await jsonReq('/api/jazz/promote', { candidateRuleId: 'rule_v3' });
    await callLocalMcpTool(srv.mcpUrl, 'propose_change_plan', {});
    await jsonReq('/api/calibration/corrections', {});

    const reset = await jsonReq<{
      ok: boolean;
      jazz: { activeRuleId: string };
      scibot: { plans: unknown[]; committedBatches: unknown[]; auditLog: unknown[] };
      calibration: { corrections: unknown[]; holds: unknown[]; correctionNotices: unknown[] };
    }>('/api/reset', {});

    expect(reset.status).toBe(200);
    expect(reset.body.ok).toBe(true);
    expect(reset.body.jazz.activeRuleId).toBe('rule_v1');
    expect(reset.body.scibot.plans).toHaveLength(0);
    expect(reset.body.scibot.committedBatches).toHaveLength(0);
    expect(reset.body.scibot.auditLog).toHaveLength(0);
    expect(reset.body.calibration.corrections).toHaveLength(0);
    expect(reset.body.calibration.holds).toHaveLength(0);
    expect(reset.body.calibration.correctionNotices).toHaveLength(0);
  });
});
