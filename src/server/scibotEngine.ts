import type { DatabaseSync } from 'node:sqlite';
import type {
  ChangePlanApproval,
  ChangePlanConflict,
  ChangePlanExecutionAttempt,
  ChangePlanItem,
  ChangePlanRecord,
  ChangePlanStatus,
  CommittedBatchReceipt,
  EquipmentPatchFields,
  EquipmentRecord,
  ScibotStateResponse,
  UserRole,
  WorkspaceUser,
} from '../shared/types.js';
import { canonicalJson, makeDeterministicId, sha256Hex } from './cryptoUtils.js';
import { runInTransaction } from './db.js';
import { INITIAL_EQUIPMENT } from './fixtures.js';

export const TARGET_PLAN_EQUIPMENT_IDS = [
  'EQ-MT-101',
  'EQ-MT-102',
  'EQ-MT-103',
  'EQ-MT-104',
  'EQ-MT-105',
] as const;

interface RawUserRow {
  user_id: string;
  display_name: string;
  email: string;
  role: UserRole;
  can_approve_change_plans: number;
  can_execute_change_plans: number;
}

interface RawEquipmentRow {
  equipment_id: string;
  equipment_name: string;
  category: string;
  location: string;
  owner_team: string;
  maintenance_window: string;
  calibration_interval_days: number;
  calibration_status: EquipmentRecord['calibrationStatus'];
  revision: number;
  updated_at: string;
  updated_by: string;
}

function mapUser(r: RawUserRow): WorkspaceUser {
  return {
    userId: r.user_id,
    displayName: r.display_name,
    email: r.email,
    role: r.role,
    canApproveChangePlans: r.can_approve_change_plans === 1,
    canExecuteChangePlans: r.can_execute_change_plans === 1,
  };
}

function mapEquipment(r: RawEquipmentRow): EquipmentRecord {
  return {
    equipmentId: r.equipment_id,
    equipmentName: r.equipment_name,
    category: r.category,
    location: r.location,
    ownerTeam: r.owner_team,
    maintenanceWindow: r.maintenance_window,
    calibrationIntervalDays: r.calibration_interval_days,
    calibrationStatus: r.calibration_status,
    revision: r.revision,
    updatedAt: r.updated_at,
    updatedBy: r.updated_by,
  };
}

function extractPatchFields(eq: EquipmentRecord): EquipmentPatchFields {
  return {
    ownerTeam: eq.ownerTeam,
    maintenanceWindow: eq.maintenanceWindow,
    calibrationIntervalDays: eq.calibrationIntervalDays,
  };
}

export function listEquipmentRecords(db: DatabaseSync): EquipmentRecord[] {
  const rows = db
    .prepare(
      `SELECT equipment_id, equipment_name, category, location, owner_team, maintenance_window,
              calibration_interval_days, calibration_status, revision, updated_at, updated_by
         FROM equipment_records
        ORDER BY equipment_id ASC`
    )
    .all() as unknown as RawEquipmentRow[];
  return rows.map(mapEquipment);
}

export function listWorkspaceUsers(db: DatabaseSync): WorkspaceUser[] {
  const rows = db
    .prepare(
      `SELECT user_id, display_name, email, role, can_approve_change_plans, can_execute_change_plans
         FROM workspace_users
        ORDER BY user_id ASC`
    )
    .all() as unknown as RawUserRow[];
  return rows.map(mapUser);
}

/**
 * Deterministic local planner (no live LLM): proposes a bounded 5-row equipment metadata
 * consolidation for EQ-MT-101..EQ-MT-105 anchored to each row's exact live monotonic revision.
 */
export function proposeBoundedChangePlan(
  db: DatabaseSync,
  options?: {
    title?: string;
    proposedBy?: string;
    proposedVia?: 'MCP_TOOL' | 'UI_VIA_MCP';
  }
): { plan: ChangePlanRecord; state: ScibotStateResponse } {
  const proposedBy = options?.proposedBy ?? 'scibot-deterministic-planner';
  const proposedVia = options?.proposedVia ?? 'MCP_TOOL';

  const planId = runInTransaction(db, () => {
    const placeholders = TARGET_PLAN_EQUIPMENT_IDS.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT equipment_id, equipment_name, category, location, owner_team, maintenance_window,
                calibration_interval_days, calibration_status, revision, updated_at, updated_by
           FROM equipment_records
          WHERE equipment_id IN (${placeholders})
          ORDER BY equipment_id ASC`
      )
      .all(...TARGET_PLAN_EQUIPMENT_IDS) as unknown as RawEquipmentRow[];

    if (rows.length !== 5) {
      throw new Error(`Expected 5 target equipment records, found ${rows.length}.`);
    }

    const targets = rows.map(mapEquipment);
    const alreadyAligned = targets.every(
      (eq) =>
        eq.ownerTeam === 'Metrology & Calibration Ops' &&
        eq.maintenanceWindow === 'Sat 03:00 UTC' &&
        eq.calibrationIntervalDays === 60
    );

    const targetPatch: EquipmentPatchFields = alreadyAligned
      ? {
          ownerTeam: 'QA Metrology Core',
          maintenanceWindow: 'Sun 05:00 UTC',
          calibrationIntervalDays: 45,
        }
      : {
          ownerTeam: 'Metrology & Calibration Ops',
          maintenanceWindow: 'Sat 03:00 UTC',
          calibrationIntervalDays: 60,
        };

    const existingCount = (
      db.prepare(`SELECT COUNT(*) AS cnt FROM scibot_change_plans`).get() as { cnt: number }
    ).cnt;
    const seq = existingCount + 1;
    const generatedPlanId = `plan_${String(seq).padStart(3, '0')}`;
    const title =
      options?.title?.trim() ||
      (alreadyAligned
        ? `Q1 Metrology Tightening · 5-Unit Equipment Metadata Batch (#${seq})`
        : `Q4 Metrology Standardization · 5-Unit Equipment Metadata Batch (#${seq})`);

    const itemsPayload = targets.map((eq, idx) => {
      const before = extractPatchFields(eq);
      return {
        itemId: `${generatedPlanId}_item_${idx + 1}`,
        itemOrder: idx + 1,
        equipmentId: eq.equipmentId,
        expectedRevision: eq.revision,
        before,
        after: targetPatch,
        rationale: `Standardize ${eq.equipmentId} (${eq.category}) to ${targetPatch.ownerTeam} with ${targetPatch.calibrationIntervalDays}-day calibration cadence.`,
      };
    });

    const planHash = sha256Hex(
      canonicalJson({
        planId: generatedPlanId,
        title,
        plannerMode: 'DETERMINISTIC_LOCAL_PLANNER',
        items: itemsPayload.map((it) => ({
          equipmentId: it.equipmentId,
          expectedRevision: it.expectedRevision,
          before: it.before,
          after: it.after,
        })),
      })
    );

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO scibot_change_plans (
        plan_id, title, planner_mode, plan_hash, status, proposed_by, proposed_via, proposed_at, latest_conflicts_json
      ) VALUES (?, ?, 'DETERMINISTIC_LOCAL_PLANNER', ?, 'PROPOSED', ?, ?, ?, '[]')`
    ).run(generatedPlanId, title, planHash, proposedBy, proposedVia, now);

    const insertItem = db.prepare(
      `INSERT INTO scibot_change_plan_items (
        item_id, plan_id, item_order, equipment_id, expected_revision, before_json, after_json, rationale
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const it of itemsPayload) {
      insertItem.run(
        it.itemId,
        generatedPlanId,
        it.itemOrder,
        it.equipmentId,
        it.expectedRevision,
        canonicalJson(it.before),
        canonicalJson(it.after),
        it.rationale
      );
    }

    return generatedPlanId;
  });

  const state = getScibotState(db);
  const plan = state.plans.find((p) => p.planId === planId)!;
  return { plan, state };
}

export function reviewChangePlan(
  db: DatabaseSync,
  input: {
    planId: string;
    reviewerUserId: string;
    decision: 'APPROVED' | 'REJECTED';
    comment?: string;
  }
): { plan: ChangePlanRecord; state: ScibotStateResponse } {
  runInTransaction(db, () => {
    const reviewerRow = db
      .prepare(
        `SELECT user_id, display_name, email, role, can_approve_change_plans, can_execute_change_plans
           FROM workspace_users
          WHERE user_id = ?`
      )
      .get(input.reviewerUserId) as unknown as RawUserRow | undefined;

    if (!reviewerRow) {
      const err = new Error(`Unknown reviewer user: ${input.reviewerUserId}`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    if (reviewerRow.can_approve_change_plans !== 1) {
      const err = new Error(
        `User ${reviewerRow.display_name} (${reviewerRow.role}) is not authorized to approve change plans.`
      );
      (err as Error & { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const planRow = db
      .prepare(`SELECT plan_id, plan_hash, status FROM scibot_change_plans WHERE plan_id = ?`)
      .get(input.planId) as
      | { plan_id: string; plan_hash: string; status: ChangePlanStatus }
      | undefined;

    if (!planRow) {
      const err = new Error(`Change plan not found: ${input.planId}`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (planRow.status !== 'PROPOSED') {
      const err = new Error(
        `Change plan ${input.planId} cannot be reviewed from status ${planRow.status}.`
      );
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }

    const now = new Date().toISOString();
    const approvalId = makeDeterministicId('apr', `${planRow.plan_id}:${planRow.plan_hash}:${now}`);
    const comment =
      input.comment?.trim() ||
      (input.decision === 'APPROVED'
        ? `Approved exact 5-row diff bound to plan hash ${planRow.plan_hash.slice(0, 12)}.`
        : 'Rejected proposed metadata update.');

    db.prepare(
      `INSERT INTO scibot_plan_approvals (
        approval_id, plan_id, plan_hash, reviewer_user_id, reviewer_name, reviewer_role,
        decision, comment, decided_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      approvalId,
      planRow.plan_id,
      planRow.plan_hash,
      reviewerRow.user_id,
      reviewerRow.display_name,
      reviewerRow.role,
      input.decision,
      comment,
      now
    );

    db.prepare(`UPDATE scibot_change_plans SET status = ? WHERE plan_id = ?`).run(
      input.decision === 'APPROVED' ? 'APPROVED' : 'REJECTED',
      planRow.plan_id
    );
  });

  const state = getScibotState(db);
  const plan = state.plans.find((p) => p.planId === input.planId)!;
  return { plan, state };
}

/**
 * Second independent local session mutation on EQ-MT-103 (record 3 in the 5-record plan).
 * Both 'update' and 'restore_previous_value' strictly increment monotonic revision.
 */
export function mutateEquipmentInSecondSession(
  db: DatabaseSync,
  input: {
    equipmentId?: string;
    action: 'update' | 'restore_previous_value';
    actor?: string;
  }
): { equipment: EquipmentRecord; state: ScibotStateResponse } {
  const equipmentId = input.equipmentId ?? 'EQ-MT-103';
  const actor = input.actor ?? 'session_b_floor_supervisor';

  runInTransaction(db, () => {
    const row = db
      .prepare(
        `SELECT equipment_id, equipment_name, category, location, owner_team, maintenance_window,
                calibration_interval_days, calibration_status, revision, updated_at, updated_by
           FROM equipment_records
          WHERE equipment_id = ?`
      )
      .get(equipmentId) as unknown as RawEquipmentRow | undefined;

    if (!row) {
      const err = new Error(`Equipment record not found: ${equipmentId}`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const seed = INITIAL_EQUIPMENT.find((e) => e.equipmentId === equipmentId);
    const now = new Date().toISOString();

    let nextOwnerTeam: string;
    let nextMaintenanceWindow: string;
    let nextIntervalDays: number;

    if (input.action === 'restore_previous_value' && seed) {
      nextOwnerTeam = seed.ownerTeam;
      nextMaintenanceWindow = seed.maintenanceWindow;
      nextIntervalDays = seed.calibrationIntervalDays;
    } else {
      nextOwnerTeam = 'Urgent Impact Ops (Session B)';
      nextMaintenanceWindow = 'Wed 01:00 UTC';
      nextIntervalDays = 75;
    }

    db.prepare(
      `UPDATE equipment_records
          SET owner_team = ?,
              maintenance_window = ?,
              calibration_interval_days = ?,
              revision = revision + 1,
              updated_at = ?,
              updated_by = ?
        WHERE equipment_id = ?`
    ).run(nextOwnerTeam, nextMaintenanceWindow, nextIntervalDays, now, actor, equipmentId);
  });

  const state = getScibotState(db);
  const equipment = state.equipment.find((e) => e.equipmentId === equipmentId)!;
  return { equipment, state };
}

export function setWorkspaceUserRole(
  db: DatabaseSync,
  userId: string,
  role: UserRole
): { user: WorkspaceUser; state: ScibotStateResponse } {
  runInTransaction(db, () => {
    const existing = db
      .prepare(`SELECT user_id FROM workspace_users WHERE user_id = ?`)
      .get(userId) as { user_id: string } | undefined;
    if (!existing) {
      const err = new Error(`Unknown user: ${userId}`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const canApprove = role === 'QA_LEAD' ? 1 : 0;
    const canExecute = role === 'METROLOGY_EXECUTOR' ? 1 : 0;
    db.prepare(
      `UPDATE workspace_users
          SET role = ?,
              can_approve_change_plans = ?,
              can_execute_change_plans = ?
        WHERE user_id = ?`
    ).run(role, canApprove, canExecute, userId);
  });

  const state = getScibotState(db);
  const user = state.users.find((u) => u.userId === userId)!;
  return { user, state };
}

export interface ExecuteChangePlanResult {
  ok: boolean;
  httpStatus: number;
  outcome: ChangePlanExecutionAttempt['outcome'];
  writtenCount: number;
  idempotentReplay: boolean;
  detail: string;
  conflicts: ChangePlanConflict[];
  receipt: CommittedBatchReceipt | null;
  state: ScibotStateResponse;
}

export function executeChangePlan(
  db: DatabaseSync,
  input: {
    planId: string;
    executorUserId: string;
    idempotencyKey: string;
    sourceChannel?: 'MCP_TOOL' | 'UI_VIA_MCP';
  }
): ExecuteChangePlanResult {
  const sourceChannel = input.sourceChannel ?? 'MCP_TOOL';
  const idempotencyKey = input.idempotencyKey?.trim();
  if (!idempotencyKey) {
    const err = new Error('idempotencyKey is required for change plan execution.');
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }

  const txResult = runInTransaction(db, () => {
    const now = new Date().toISOString();

    const planRow = db
      .prepare(`SELECT plan_id, title, plan_hash, status FROM scibot_change_plans WHERE plan_id = ?`)
      .get(input.planId) as
      | { plan_id: string; title: string; plan_hash: string; status: ChangePlanStatus }
      | undefined;

    if (!planRow) {
      const err = new Error(`Change plan not found: ${input.planId}`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const executorRow = db
      .prepare(
        `SELECT user_id, display_name, email, role, can_approve_change_plans, can_execute_change_plans
           FROM workspace_users
          WHERE user_id = ?`
      )
      .get(input.executorUserId) as unknown as RawUserRow | undefined;

    if (!executorRow) {
      const err = new Error(`Unknown executor user: ${input.executorUserId}`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const recordAttempt = (
      outcome: ChangePlanExecutionAttempt['outcome'],
      writtenCount: number,
      detail: string,
      conflicts: ChangePlanConflict[] = []
    ) => {
      const attemptId = makeDeterministicId(
        'att',
        `${planRow.plan_id}:${idempotencyKey}:${outcome}:${now}:${Math.random()}`
      );
      db.prepare(
        `INSERT INTO scibot_execution_attempts (
          attempt_id, plan_id, idempotency_key, executor_user_id, executor_role,
          source_channel, outcome, written_count, detail, conflicts_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        attemptId,
        planRow.plan_id,
        idempotencyKey,
        executorRow.user_id,
        executorRow.role,
        sourceChannel,
        outcome,
        writtenCount,
        detail,
        JSON.stringify(conflicts),
        now
      );
    };

    // 1. Lost-response idempotency check FIRST (returns original commit receipt without duplicate writes or audit entries)
    const existingBatchByKey = db
      .prepare(
        `SELECT batch_id, plan_id, plan_hash, idempotency_key, executor_user_id,
                executor_role_at_commit, applied_count, audit_entry_count, committed_at
           FROM scibot_committed_batches
          WHERE idempotency_key = ?`
      )
      .get(idempotencyKey) as
      | {
          batch_id: string;
          plan_id: string;
          plan_hash: string;
          idempotency_key: string;
          executor_user_id: string;
          executor_role_at_commit: UserRole;
          applied_count: number;
          audit_entry_count: number;
          committed_at: string;
        }
      | undefined;

    if (existingBatchByKey) {
      if (existingBatchByKey.plan_id !== planRow.plan_id) {
        const detail = `Idempotency key "${idempotencyKey}" was already committed for ${existingBatchByKey.plan_id}, not ${planRow.plan_id}.`;
        recordAttempt('BLOCKED_ALREADY_COMMITTED', 0, detail);
        return {
          ok: false,
          httpStatus: 409,
          outcome: 'BLOCKED_ALREADY_COMMITTED' as const,
          writtenCount: 0,
          idempotentReplay: false,
          detail,
          conflicts: [],
          receipt: null,
        };
      }

      const receipt: CommittedBatchReceipt = {
        batchId: existingBatchByKey.batch_id,
        planId: existingBatchByKey.plan_id,
        planHash: existingBatchByKey.plan_hash,
        idempotencyKey: existingBatchByKey.idempotency_key,
        executorUserId: existingBatchByKey.executor_user_id,
        executorRoleAtCommit: existingBatchByKey.executor_role_at_commit,
        appliedCount: existingBatchByKey.applied_count,
        auditEntryCount: existingBatchByKey.audit_entry_count,
        committedAt: existingBatchByKey.committed_at,
      };
      const detail = `Idempotent replay for ${planRow.plan_id} (key ${idempotencyKey}): returned original receipt ${receipt.batchId} with 0 duplicate mutations and 0 new audit entries.`;
      recordAttempt('IDEMPOTENT_REPLAY', 0, detail);
      return {
        ok: true,
        httpStatus: 200,
        outcome: 'IDEMPOTENT_REPLAY' as const,
        writtenCount: 0,
        idempotentReplay: true,
        detail,
        conflicts: [],
        receipt,
      };
    }

    // 2. Plan already committed under a different key -> block duplicate execution
    if (planRow.status === 'COMMITTED') {
      const detail = `Plan ${planRow.plan_id} was already committed under another idempotency key; 0 rows written.`;
      recordAttempt('BLOCKED_ALREADY_COMMITTED', 0, detail);
      return {
        ok: false,
        httpStatus: 409,
        outcome: 'BLOCKED_ALREADY_COMMITTED' as const,
        writtenCount: 0,
        idempotentReplay: false,
        detail,
        conflicts: [],
        receipt: null,
      };
    }

    // 3. Previously invalidated stale plan remains permanently unusable even if field values were reverted
    if (planRow.status === 'INVALIDATED_STALE') {
      const priorConflicts = JSON.parse(
        (
          db
            .prepare(`SELECT latest_conflicts_json FROM scibot_change_plans WHERE plan_id = ?`)
            .get(planRow.plan_id) as { latest_conflicts_json: string }
        ).latest_conflicts_json
      ) as ChangePlanConflict[];

      const detail = `Plan ${planRow.plan_id} was permanently invalidated by a revision conflict (${priorConflicts.map((c) => c.equipmentId).join(', ') || 'stale revision'}). Restoring field values does not restore old approval; generate and approve a fresh plan. 0/5 rows changed.`;
      recordAttempt('ABORTED_STALE', 0, detail, priorConflicts);
      return {
        ok: false,
        httpStatus: 409,
        outcome: 'ABORTED_STALE' as const,
        writtenCount: 0,
        idempotentReplay: false,
        detail,
        conflicts: priorConflicts,
        receipt: null,
      };
    }

    // 4. Separate human approval must exist and match exact plan_hash
    const approvalRow = db
      .prepare(
        `SELECT approval_id, plan_hash, decision FROM scibot_plan_approvals WHERE plan_id = ?`
      )
      .get(planRow.plan_id) as
      | { approval_id: string; plan_hash: string; decision: 'APPROVED' | 'REJECTED' }
      | undefined;

    if (
      planRow.status !== 'APPROVED' ||
      !approvalRow ||
      approvalRow.decision !== 'APPROVED' ||
      approvalRow.plan_hash !== planRow.plan_hash
    ) {
      const detail = `Plan ${planRow.plan_id} requires separate human reviewer approval bound to plan hash ${planRow.plan_hash.slice(0, 12)} before MCP execution (current status: ${planRow.status}). 0/5 rows changed.`;
      recordAttempt('BLOCKED_NOT_APPROVED', 0, detail);
      return {
        ok: false,
        httpStatus: 409,
        outcome: 'BLOCKED_NOT_APPROVED' as const,
        writtenCount: 0,
        idempotentReplay: false,
        detail,
        conflicts: [],
        receipt: null,
      };
    }

    // 5. Commit-time permission recheck (inside the SAME transaction!)
    if (executorRow.can_execute_change_plans !== 1 || executorRow.role !== 'METROLOGY_EXECUTOR') {
      const detail = `Commit-time permission check BLOCKED batch ${planRow.plan_id}: executor ${executorRow.display_name} currently holds role ${executorRow.role} (METROLOGY_EXECUTOR required). 0/5 rows changed.`;
      recordAttempt('BLOCKED_PERMISSION', 0, detail);
      return {
        ok: false,
        httpStatus: 403,
        outcome: 'BLOCKED_PERMISSION' as const,
        writtenCount: 0,
        idempotentReplay: false,
        detail,
        conflicts: [],
        receipt: null,
      };
    }

    // 6. All-or-nothing per-row monotonic revision check BEFORE any write
    const itemRows = db
      .prepare(
        `SELECT item_id, item_order, equipment_id, expected_revision, before_json, after_json, rationale
           FROM scibot_change_plan_items
          WHERE plan_id = ?
          ORDER BY item_order ASC`
      )
      .all(planRow.plan_id) as {
      item_id: string;
      item_order: number;
      equipment_id: string;
      expected_revision: number;
      before_json: string;
      after_json: string;
      rationale: string;
    }[];

    const conflicts: ChangePlanConflict[] = [];
    const currentByEq = new Map<string, EquipmentRecord>();

    for (const item of itemRows) {
      const curRaw = db
        .prepare(
          `SELECT equipment_id, equipment_name, category, location, owner_team, maintenance_window,
                  calibration_interval_days, calibration_status, revision, updated_at, updated_by
             FROM equipment_records
            WHERE equipment_id = ?`
        )
        .get(item.equipment_id) as unknown as RawEquipmentRow | undefined;

      if (!curRaw) {
        throw new Error(`Target equipment ${item.equipment_id} missing from database.`);
      }
      const cur = mapEquipment(curRaw);
      currentByEq.set(item.equipment_id, cur);

      if (cur.revision !== item.expected_revision) {
        const expectedBefore = JSON.parse(item.before_json) as EquipmentPatchFields;
        const actualCurrent = extractPatchFields(cur);
        conflicts.push({
          equipmentId: item.equipment_id,
          expectedRevision: item.expected_revision,
          actualRevision: cur.revision,
          expectedBefore,
          actualCurrent,
          currentCalibrationStatus: cur.calibrationStatus,
          updatedBy: cur.updatedBy,
          valueRevertedButRevisionAdvanced:
            !cur.updatedBy.startsWith('calibration_correction:') &&
            canonicalJson(expectedBefore) === canonicalJson(actualCurrent),
        });
      }
    }

    if (conflicts.length > 0) {
      db.prepare(
        `UPDATE scibot_change_plans
            SET status = 'INVALIDATED_STALE',
                latest_conflicts_json = ?
          WHERE plan_id = ?`
      ).run(JSON.stringify(conflicts), planRow.plan_id);

      const conflictNames = conflicts
        .map((c) => `${c.equipmentId} (expected rev ${c.expectedRevision}, actual rev ${c.actualRevision})`)
        .join('; ');
      const detail = `Stale revision conflict on ${conflictNames}. Transaction aborted with 0/${itemRows.length} rows changed; plan ${planRow.plan_id} is permanently invalidated.`;
      recordAttempt('ABORTED_STALE', 0, detail, conflicts);
      return {
        ok: false,
        httpStatus: 409,
        outcome: 'ABORTED_STALE' as const,
        writtenCount: 0,
        idempotentReplay: false,
        detail,
        conflicts,
        receipt: null,
      };
    }

    // 7. Atomic all-or-nothing commit of all 5 rows + 5 audit entries + 1 committed batch receipt
    const batchId = makeDeterministicId('bat', `${planRow.plan_id}:${idempotencyKey}:${now}`);

    db.prepare(
      `INSERT INTO scibot_committed_batches (
        batch_id, plan_id, plan_hash, idempotency_key, executor_user_id,
        executor_role_at_commit, applied_count, audit_entry_count, committed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      batchId,
      planRow.plan_id,
      planRow.plan_hash,
      idempotencyKey,
      executorRow.user_id,
      executorRow.role,
      itemRows.length,
      itemRows.length,
      now
    );

    const updateEq = db.prepare(
      `UPDATE equipment_records
          SET owner_team = ?,
              maintenance_window = ?,
              calibration_interval_days = ?,
              revision = revision + 1,
              updated_at = ?,
              updated_by = ?
        WHERE equipment_id = ? AND revision = ?`
    );

    const insertAudit = db.prepare(
      `INSERT INTO scibot_audit_log (
        audit_id, batch_id, plan_id, equipment_id, prev_revision, new_revision,
        executor_user_id, before_json, after_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const item of itemRows) {
      const after = JSON.parse(item.after_json) as EquipmentPatchFields;
      const before = extractPatchFields(currentByEq.get(item.equipment_id)!);

      const res = updateEq.run(
        after.ownerTeam,
        after.maintenanceWindow,
        after.calibrationIntervalDays,
        now,
        `${executorRow.user_id}:${sourceChannel}`,
        item.equipment_id,
        item.expected_revision
      );
      if (Number(res.changes) !== 1) {
        throw new Error(
          `CAS update failed unexpectedly for ${item.equipment_id} at rev ${item.expected_revision}`
        );
      }

      const auditId = makeDeterministicId('aud', `${batchId}:${item.equipment_id}`);
      insertAudit.run(
        auditId,
        batchId,
        planRow.plan_id,
        item.equipment_id,
        item.expected_revision,
        item.expected_revision + 1,
        executorRow.user_id,
        canonicalJson(before),
        canonicalJson(after),
        now
      );
    }

    db.prepare(`UPDATE scibot_change_plans SET status = 'COMMITTED' WHERE plan_id = ?`).run(
      planRow.plan_id
    );

    const receipt: CommittedBatchReceipt = {
      batchId,
      planId: planRow.plan_id,
      planHash: planRow.plan_hash,
      idempotencyKey,
      executorUserId: executorRow.user_id,
      executorRoleAtCommit: executorRow.role,
      appliedCount: itemRows.length,
      auditEntryCount: itemRows.length,
      committedAt: now,
    };

    const detail = `Committed batch ${batchId} for ${planRow.plan_id}: ${itemRows.length}/${itemRows.length} equipment records updated and ${itemRows.length} audit entries written in 1 SQLite WAL transaction.`;
    recordAttempt('COMMITTED', itemRows.length, detail);

    return {
      ok: true,
      httpStatus: 200,
      outcome: 'COMMITTED' as const,
      writtenCount: itemRows.length,
      idempotentReplay: false,
      detail,
      conflicts: [],
      receipt,
    };
  });

  return {
    ...txResult,
    state: getScibotState(db),
  };
}

export function getChangePlanById(db: DatabaseSync, planId: string): ChangePlanRecord | null {
  const state = getScibotState(db);
  return state.plans.find((p) => p.planId === planId) ?? null;
}

export function getScibotState(
  db: DatabaseSync,
  mcpEndpoint = 'http://127.0.0.1:4320/mcp'
): ScibotStateResponse {
  const users = listWorkspaceUsers(db);
  const equipment = listEquipmentRecords(db);
  const eqMap = new Map(equipment.map((e) => [e.equipmentId, e]));

  const planRows = db
    .prepare(
      `SELECT plan_id, title, planner_mode, plan_hash, status, proposed_by, proposed_via,
              proposed_at, latest_conflicts_json
         FROM scibot_change_plans
        ORDER BY rowid DESC`
    )
    .all() as {
    plan_id: string;
    title: string;
    planner_mode: 'DETERMINISTIC_LOCAL_PLANNER';
    plan_hash: string;
    status: ChangePlanStatus;
    proposed_by: string;
    proposed_via: 'MCP_TOOL' | 'UI_VIA_MCP';
    proposed_at: string;
    latest_conflicts_json: string;
  }[];

  const allItems = db
    .prepare(
      `SELECT item_id, plan_id, item_order, equipment_id, expected_revision,
              before_json, after_json, rationale
         FROM scibot_change_plan_items
        ORDER BY item_order ASC`
    )
    .all() as {
    item_id: string;
    plan_id: string;
    item_order: number;
    equipment_id: string;
    expected_revision: number;
    before_json: string;
    after_json: string;
    rationale: string;
  }[];

  const approvals = db
    .prepare(
      `SELECT approval_id, plan_id, plan_hash, reviewer_user_id, reviewer_name,
              reviewer_role, decision, comment, decided_at
         FROM scibot_plan_approvals`
    )
    .all() as {
    approval_id: string;
    plan_id: string;
    plan_hash: string;
    reviewer_user_id: string;
    reviewer_name: string;
    reviewer_role: UserRole;
    decision: 'APPROVED' | 'REJECTED';
    comment: string;
    decided_at: string;
  }[];
  const approvalByPlan = new Map<string, ChangePlanApproval>(
    approvals.map((a) => [
      a.plan_id,
      {
        approvalId: a.approval_id,
        planId: a.plan_id,
        planHash: a.plan_hash,
        reviewerUserId: a.reviewer_user_id,
        reviewerName: a.reviewer_name,
        reviewerRole: a.reviewer_role,
        decision: a.decision,
        comment: a.comment,
        decidedAt: a.decided_at,
      },
    ])
  );

  const batchRows = db
    .prepare(
      `SELECT batch_id, plan_id, plan_hash, idempotency_key, executor_user_id,
              executor_role_at_commit, applied_count, audit_entry_count, committed_at
         FROM scibot_committed_batches
        ORDER BY committed_at DESC, rowid DESC`
    )
    .all() as {
    batch_id: string;
    plan_id: string;
    plan_hash: string;
    idempotency_key: string;
    executor_user_id: string;
    executor_role_at_commit: UserRole;
    applied_count: number;
    audit_entry_count: number;
    committed_at: string;
  }[];

  const committedBatches: CommittedBatchReceipt[] = batchRows.map((b) => ({
    batchId: b.batch_id,
    planId: b.plan_id,
    planHash: b.plan_hash,
    idempotencyKey: b.idempotency_key,
    executorUserId: b.executor_user_id,
    executorRoleAtCommit: b.executor_role_at_commit,
    appliedCount: b.applied_count,
    auditEntryCount: b.audit_entry_count,
    committedAt: b.committed_at,
  }));
  const batchByPlan = new Map(committedBatches.map((b) => [b.planId, b]));

  const plans: ChangePlanRecord[] = planRows.map((p) => {
    const items: ChangePlanItem[] = allItems
      .filter((it) => it.plan_id === p.plan_id)
      .map((it) => {
        const cur = eqMap.get(it.equipment_id)!;
        return {
          itemId: it.item_id,
          equipmentId: it.equipment_id,
          equipmentName: cur.equipmentName,
          expectedRevision: it.expected_revision,
          currentRevision: cur.revision,
          revisionMatchesNow: cur.revision === it.expected_revision,
          before: JSON.parse(it.before_json) as EquipmentPatchFields,
          after: JSON.parse(it.after_json) as EquipmentPatchFields,
          currentValues: extractPatchFields(cur),
          rationale: it.rationale,
        };
      });

    return {
      planId: p.plan_id,
      title: p.title,
      plannerMode: p.planner_mode,
      planHash: p.plan_hash,
      status: p.status,
      proposedBy: p.proposed_by,
      proposedVia: p.proposed_via,
      proposedAt: p.proposed_at,
      items,
      approval: approvalByPlan.get(p.plan_id) ?? null,
      commitReceipt: batchByPlan.get(p.plan_id) ?? null,
      latestConflicts: JSON.parse(p.latest_conflicts_json) as ChangePlanConflict[],
    };
  });

  const attemptRows = db
    .prepare(
      `SELECT attempt_id, plan_id, idempotency_key, executor_user_id, executor_role,
              source_channel, outcome, written_count, detail, conflicts_json, created_at
         FROM scibot_execution_attempts
        ORDER BY rowid DESC
        LIMIT 30`
    )
    .all() as {
    attempt_id: string;
    plan_id: string;
    idempotency_key: string;
    executor_user_id: string;
    executor_role: UserRole;
    source_channel: 'MCP_TOOL' | 'UI_VIA_MCP';
    outcome: ChangePlanExecutionAttempt['outcome'];
    written_count: number;
    detail: string;
    conflicts_json: string;
    created_at: string;
  }[];

  const auditRows = db
    .prepare(
      `SELECT audit_id, batch_id, plan_id, equipment_id, prev_revision, new_revision,
              executor_user_id, before_json, after_json, created_at
         FROM scibot_audit_log
        ORDER BY rowid DESC
        LIMIT 50`
    )
    .all() as {
    audit_id: string;
    batch_id: string;
    plan_id: string;
    equipment_id: string;
    prev_revision: number;
    new_revision: number;
    executor_user_id: string;
    before_json: string;
    after_json: string;
    created_at: string;
  }[];

  return {
    mcpEndpoint,
    plannerNote:
      'Deterministic local planner (no hosted LLM) connected through a real local MCP server.',
    users,
    equipment,
    plans,
    executionAttempts: attemptRows.map((a) => ({
      attemptId: a.attempt_id,
      planId: a.plan_id,
      idempotencyKey: a.idempotency_key,
      executorUserId: a.executor_user_id,
      executorRole: a.executor_role,
      sourceChannel: a.source_channel,
      outcome: a.outcome,
      writtenCount: a.written_count,
      detail: a.detail,
      conflicts: JSON.parse(a.conflicts_json) as ChangePlanConflict[],
      createdAt: a.created_at,
    })),
    committedBatches,
    auditLog: auditRows.map((a) => ({
      auditId: a.audit_id,
      batchId: a.batch_id,
      planId: a.plan_id,
      equipmentId: a.equipment_id,
      prevRevision: a.prev_revision,
      newRevision: a.new_revision,
      executorUserId: a.executor_user_id,
      before: JSON.parse(a.before_json) as EquipmentPatchFields,
      after: JSON.parse(a.after_json) as EquipmentPatchFields,
      createdAt: a.created_at,
    })),
  };
}
