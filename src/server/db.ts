import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  canonicalJson,
  ensureRuntimeSigningKeypair,
  sha256Hex,
  type SigningKeyPaths,
} from './cryptoUtils.js';
import {
  FIXTURE_HASH,
  FIXTURE_VERSION,
  FROZEN_MATERIALS_RECORDS,
  INITIAL_EQUIPMENT,
  INITIAL_JAZZ_RULES,
  INITIAL_MEASUREMENTS,
  INITIAL_REPORTS,
  INITIAL_USAGE_RUNS,
  INITIAL_USERS,
} from './fixtures.js';

export interface RuntimeContext {
  db: DatabaseSync;
  dbPath: string;
  runtimeDir: string;
  releasedReportsDir: string;
  exportsDir: string;
  signingKeys: SigningKeyPaths;
}

export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore secondary rollback failure
    }
    throw err;
  }
}

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    -- Demo 1: Jazz Release Simulator
    CREATE TABLE IF NOT EXISTS jazz_rule_versions (
      rule_id TEXT PRIMARY KEY,
      version_label TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      rule_hash TEXT NOT NULL,
      rule_revision INTEGER NOT NULL DEFAULT 1,
      is_active INTEGER NOT NULL DEFAULT 0,
      is_edited INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jazz_frozen_records (
      record_id TEXT PRIMARY KEY,
      fixture_version TEXT NOT NULL,
      record_order INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jazz_replay_runs (
      replay_id TEXT PRIMARY KEY,
      candidate_rule_id TEXT NOT NULL,
      candidate_rule_hash TEXT NOT NULL,
      candidate_rule_revision INTEGER NOT NULL DEFAULT 1,
      baseline_rule_id TEXT NOT NULL,
      baseline_rule_hash TEXT NOT NULL,
      baseline_rule_revision INTEGER NOT NULL DEFAULT 1,
      fixture_version TEXT NOT NULL,
      fixture_hash TEXT NOT NULL,
      total_records INTEGER NOT NULL,
      bypass_count INTEGER NOT NULL,
      added_review_count INTEGER NOT NULL,
      recipient_diff_count INTEGER NOT NULL,
      unchanged_count INTEGER NOT NULL,
      verdict TEXT NOT NULL,
      rows_json TEXT NOT NULL,
      replayed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jazz_promotion_events (
      event_id TEXT PRIMARY KEY,
      candidate_rule_id TEXT NOT NULL,
      candidate_rule_hash TEXT NOT NULL,
      baseline_rule_id TEXT NOT NULL,
      replay_id TEXT,
      outcome TEXT NOT NULL,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS live_review_queue (
      queue_item_id TEXT PRIMARY KEY,
      record_ref TEXT NOT NULL,
      route TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mock_notification_ledger (
      notification_id TEXT PRIMARY KEY,
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Demo 2: Scibot Change Plans (Real Local MCP)
    CREATE TABLE IF NOT EXISTS workspace_users (
      user_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL,
      can_approve_change_plans INTEGER NOT NULL,
      can_execute_change_plans INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS equipment_records (
      equipment_id TEXT PRIMARY KEY,
      equipment_name TEXT NOT NULL,
      category TEXT NOT NULL,
      location TEXT NOT NULL,
      owner_team TEXT NOT NULL,
      maintenance_window TEXT NOT NULL,
      calibration_interval_days INTEGER NOT NULL,
      calibration_status TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scibot_change_plans (
      plan_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      planner_mode TEXT NOT NULL,
      plan_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      proposed_by TEXT NOT NULL,
      proposed_via TEXT NOT NULL,
      proposed_at TEXT NOT NULL,
      latest_conflicts_json TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS scibot_change_plan_items (
      item_id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL REFERENCES scibot_change_plans(plan_id) ON DELETE CASCADE,
      item_order INTEGER NOT NULL,
      equipment_id TEXT NOT NULL REFERENCES equipment_records(equipment_id),
      expected_revision INTEGER NOT NULL,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      rationale TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scibot_plan_approvals (
      approval_id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL UNIQUE REFERENCES scibot_change_plans(plan_id) ON DELETE CASCADE,
      plan_hash TEXT NOT NULL,
      reviewer_user_id TEXT NOT NULL REFERENCES workspace_users(user_id),
      reviewer_name TEXT NOT NULL,
      reviewer_role TEXT NOT NULL,
      decision TEXT NOT NULL,
      comment TEXT NOT NULL,
      decided_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scibot_committed_batches (
      batch_id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL UNIQUE REFERENCES scibot_change_plans(plan_id),
      plan_hash TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      executor_user_id TEXT NOT NULL REFERENCES workspace_users(user_id),
      executor_role_at_commit TEXT NOT NULL,
      applied_count INTEGER NOT NULL,
      audit_entry_count INTEGER NOT NULL,
      committed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scibot_execution_attempts (
      attempt_id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL REFERENCES scibot_change_plans(plan_id),
      idempotency_key TEXT NOT NULL,
      executor_user_id TEXT NOT NULL,
      executor_role TEXT NOT NULL,
      source_channel TEXT NOT NULL,
      outcome TEXT NOT NULL,
      written_count INTEGER NOT NULL,
      detail TEXT NOT NULL,
      conflicts_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scibot_audit_log (
      audit_id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL REFERENCES scibot_committed_batches(batch_id),
      plan_id TEXT NOT NULL REFERENCES scibot_change_plans(plan_id),
      equipment_id TEXT NOT NULL REFERENCES equipment_records(equipment_id),
      prev_revision INTEGER NOT NULL,
      new_revision INTEGER NOT NULL,
      executor_user_id TEXT NOT NULL,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Demo 3: Calibration Hold & Evidence Trail
    CREATE TABLE IF NOT EXISTS equipment_usage_runs (
      run_id TEXT PRIMARY KEY,
      equipment_id TEXT NOT NULL REFERENCES equipment_records(equipment_id),
      used_at TEXT NOT NULL,
      operator_name TEXT NOT NULL,
      specimen_lot TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS measurements (
      measurement_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES equipment_usage_runs(run_id),
      equipment_id TEXT NOT NULL REFERENCES equipment_records(equipment_id),
      metric_name TEXT NOT NULL,
      measured_value REAL NOT NULL,
      unit TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reports (
      report_id TEXT PRIMARY KEY,
      report_revision INTEGER NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      measurement_id TEXT NOT NULL REFERENCES measurements(measurement_id),
      control_category TEXT NOT NULL,
      file_name TEXT,
      file_path TEXT,
      original_file_sha256 TEXT
    );

    CREATE TABLE IF NOT EXISTS report_deliveries (
      delivery_id TEXT PRIMARY KEY,
      report_id TEXT NOT NULL UNIQUE REFERENCES reports(report_id),
      report_revision INTEGER NOT NULL,
      recipients_json TEXT NOT NULL,
      channel TEXT NOT NULL,
      delivered_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS calibration_corrections (
      correction_id TEXT PRIMARY KEY,
      correction_key TEXT NOT NULL UNIQUE,
      equipment_id TEXT NOT NULL REFERENCES equipment_records(equipment_id),
      corrected_status TEXT NOT NULL,
      window_start_utc TEXT NOT NULL,
      window_end_utc TEXT NOT NULL,
      reason TEXT NOT NULL,
      recorded_by TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      reapply_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS calibration_holds (
      hold_id TEXT PRIMARY KEY,
      correction_id TEXT NOT NULL REFERENCES calibration_corrections(correction_id),
      report_id TEXT NOT NULL REFERENCES reports(report_id),
      dependency_path_json TEXT NOT NULL,
      usage_timestamp TEXT NOT NULL,
      held_at TEXT NOT NULL,
      UNIQUE(correction_id, report_id)
    );

    CREATE TABLE IF NOT EXISTS calibration_correction_notices (
      notice_id TEXT PRIMARY KEY,
      correction_id TEXT NOT NULL REFERENCES calibration_corrections(correction_id),
      report_id TEXT NOT NULL REFERENCES reports(report_id),
      report_revision INTEGER NOT NULL,
      original_delivery_id TEXT NOT NULL REFERENCES report_deliveries(delivery_id),
      recipients_json TEXT NOT NULL,
      original_file_sha256 TEXT NOT NULL,
      dependency_path_json TEXT NOT NULL,
      usage_timestamp TEXT NOT NULL,
      plan_summary TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(correction_id, report_id)
    );

    CREATE TABLE IF NOT EXISTS evidence_bundles (
      bundle_id TEXT PRIMARY KEY,
      correction_id TEXT NOT NULL REFERENCES calibration_corrections(correction_id),
      bundle_dir TEXT NOT NULL,
      trusted_public_key_path TEXT NOT NULL,
      public_key_fingerprint TEXT NOT NULL,
      manifest_sha256 TEXT NOT NULL,
      signature_base64 TEXT NOT NULL,
      file_count INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workbench_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Idempotent migration for databases created before rule_revision columns existed
  const ruleCols = new Set(
    (db.prepare(`PRAGMA table_info(jazz_rule_versions)`).all() as { name: string }[]).map(
      (c) => c.name
    )
  );
  if (!ruleCols.has('rule_revision')) {
    db.exec(`ALTER TABLE jazz_rule_versions ADD COLUMN rule_revision INTEGER NOT NULL DEFAULT 1`);
  }

  const replayCols = new Set(
    (db.prepare(`PRAGMA table_info(jazz_replay_runs)`).all() as { name: string }[]).map(
      (c) => c.name
    )
  );
  if (!replayCols.has('candidate_rule_revision')) {
    db.exec(
      `ALTER TABLE jazz_replay_runs ADD COLUMN candidate_rule_revision INTEGER NOT NULL DEFAULT 1`
    );
  }
  if (!replayCols.has('baseline_rule_revision')) {
    db.exec(
      `ALTER TABLE jazz_replay_runs ADD COLUMN baseline_rule_revision INTEGER NOT NULL DEFAULT 1`
    );
  }
}

export function seedDatabase(ctx: RuntimeContext): void {
  const { db, releasedReportsDir } = ctx;
  fs.mkdirSync(releasedReportsDir, { recursive: true });
  fs.mkdirSync(ctx.exportsDir, { recursive: true });

  const seededRow = db
    .prepare(`SELECT value FROM workbench_meta WHERE key = 'seeded_version'`)
    .get() as { value: string } | undefined;

  if (seededRow?.value === FIXTURE_VERSION) {
    // Ensure released report artifact files exist on disk even if DB was reopened
    for (const rpt of INITIAL_REPORTS) {
      if (rpt.fileName && rpt.fileContent) {
        const dest = path.join(releasedReportsDir, rpt.fileName);
        if (!fs.existsSync(dest)) {
          fs.writeFileSync(dest, rpt.fileContent, 'utf8');
        }
      }
    }
    return;
  }

  runInTransaction(db, () => {
    const seededAt = '2026-10-16T08:00:00Z';

    // Demo 1: Jazz rules & 24 frozen records
    const insertRule = db.prepare(`
      INSERT INTO jazz_rule_versions (
        rule_id, version_label, title, description, spec_json, rule_hash, rule_revision, is_active, is_edited, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 0, ?)
    `);
    for (const spec of INITIAL_JAZZ_RULES) {
      const specJson = canonicalJson(spec);
      insertRule.run(
        spec.ruleId,
        spec.versionLabel,
        spec.title,
        spec.description,
        specJson,
        sha256Hex(specJson),
        spec.ruleId === 'rule_v1' ? 1 : 0,
        seededAt
      );
    }

    const insertFrozen = db.prepare(`
      INSERT INTO jazz_frozen_records (record_id, fixture_version, record_order, payload_json)
      VALUES (?, ?, ?, ?)
    `);
    FROZEN_MATERIALS_RECORDS.forEach((rec, idx) => {
      insertFrozen.run(rec.recordId, FIXTURE_VERSION, idx + 1, canonicalJson(rec));
    });

    // Seed 2 existing baseline live queue rows (to prove replays add 0 live queue entries)
    const insertQueue = db.prepare(`
      INSERT INTO live_review_queue (queue_item_id, record_ref, route, created_at)
      VALUES (?, ?, ?, ?)
    `);
    insertQueue.run('LIVE-Q-001', 'HIST-BASELINE-01', 'QA_REVIEW', '2026-10-15T20:00:00Z');
    insertQueue.run('LIVE-Q-002', 'HIST-BASELINE-02', 'QA_REVIEW', '2026-10-15T21:15:00Z');

    // Demo 2: Users & Equipment
    const insertUser = db.prepare(`
      INSERT INTO workspace_users (
        user_id, display_name, email, role, can_approve_change_plans, can_execute_change_plans
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const u of INITIAL_USERS) {
      insertUser.run(
        u.userId,
        u.displayName,
        u.email,
        u.role,
        u.canApproveChangePlans ? 1 : 0,
        u.canExecuteChangePlans ? 1 : 0
      );
    }

    const insertEq = db.prepare(`
      INSERT INTO equipment_records (
        equipment_id, equipment_name, category, location, owner_team, maintenance_window,
        calibration_interval_days, calibration_status, revision, updated_at, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const eq of INITIAL_EQUIPMENT) {
      insertEq.run(
        eq.equipmentId,
        eq.equipmentName,
        eq.category,
        eq.location,
        eq.ownerTeam,
        eq.maintenanceWindow,
        eq.calibrationIntervalDays,
        eq.calibrationStatus,
        eq.revision,
        eq.updatedAt,
        eq.updatedBy
      );
    }

    // Demo 3: Usage runs, measurements, reports, original released files & deliveries
    const insertRun = db.prepare(`
      INSERT INTO equipment_usage_runs (run_id, equipment_id, used_at, operator_name, specimen_lot)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const run of INITIAL_USAGE_RUNS) {
      insertRun.run(run.runId, run.equipmentId, run.usedAt, run.operatorName, run.specimenLot);
    }

    const insertMeas = db.prepare(`
      INSERT INTO measurements (
        measurement_id, run_id, equipment_id, metric_name, measured_value, unit, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const m of INITIAL_MEASUREMENTS) {
      insertMeas.run(
        m.measurementId,
        m.runId,
        m.equipmentId,
        m.metricName,
        m.measuredValue,
        m.unit,
        m.recordedAt
      );
    }

    const insertReport = db.prepare(`
      INSERT INTO reports (
        report_id, report_revision, title, status, measurement_id, control_category,
        file_name, file_path, original_file_sha256
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertDelivery = db.prepare(`
      INSERT INTO report_deliveries (
        delivery_id, report_id, report_revision, recipients_json, channel, delivered_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);

    for (const rpt of INITIAL_REPORTS) {
      let absFilePath: string | null = null;
      let originalHash: string | null = null;
      if (rpt.fileName && rpt.fileContent) {
        absFilePath = path.join(releasedReportsDir, rpt.fileName);
        fs.writeFileSync(absFilePath, rpt.fileContent, 'utf8');
        originalHash = sha256Hex(Buffer.from(rpt.fileContent, 'utf8'));
      }

      insertReport.run(
        rpt.reportId,
        rpt.reportRevision,
        rpt.title,
        rpt.status,
        rpt.measurementId,
        rpt.controlCategory,
        rpt.fileName,
        absFilePath,
        originalHash
      );

      if (rpt.delivery) {
        insertDelivery.run(
          rpt.delivery.deliveryId,
          rpt.reportId,
          rpt.reportRevision,
          JSON.stringify(rpt.delivery.recipients),
          rpt.delivery.channel,
          rpt.delivery.deliveredAt
        );
      }
    }

    db.prepare(`INSERT OR REPLACE INTO workbench_meta (key, value) VALUES ('seeded_version', ?)`).run(
      FIXTURE_VERSION
    );
    db.prepare(`INSERT OR REPLACE INTO workbench_meta (key, value) VALUES ('fixture_hash', ?)`).run(
      FIXTURE_HASH
    );
  });
}

export function resetDatabase(ctx: RuntimeContext): void {
  const { db, releasedReportsDir, exportsDir } = ctx;

  runInTransaction(db, () => {
    db.exec(`
      DELETE FROM evidence_bundles;
      DELETE FROM calibration_correction_notices;
      DELETE FROM calibration_holds;
      DELETE FROM calibration_corrections;
      DELETE FROM report_deliveries;
      DELETE FROM reports;
      DELETE FROM measurements;
      DELETE FROM equipment_usage_runs;

      DELETE FROM scibot_audit_log;
      DELETE FROM scibot_execution_attempts;
      DELETE FROM scibot_committed_batches;
      DELETE FROM scibot_plan_approvals;
      DELETE FROM scibot_change_plan_items;
      DELETE FROM scibot_change_plans;
      DELETE FROM equipment_records;
      DELETE FROM workspace_users;

      DELETE FROM mock_notification_ledger;
      DELETE FROM live_review_queue;
      DELETE FROM jazz_promotion_events;
      DELETE FROM jazz_replay_runs;
      DELETE FROM jazz_frozen_records;
      DELETE FROM jazz_rule_versions;
      DELETE FROM workbench_meta;
    `);
  });

  if (fs.existsSync(releasedReportsDir)) {
    fs.rmSync(releasedReportsDir, { recursive: true, force: true });
  }
  if (fs.existsSync(exportsDir)) {
    fs.rmSync(exportsDir, { recursive: true, force: true });
  }
  fs.mkdirSync(releasedReportsDir, { recursive: true });
  fs.mkdirSync(exportsDir, { recursive: true });

  seedDatabase(ctx);
}

export function openRuntimeContext(options?: {
  dbPath?: string;
  signingKeyDir?: string;
}): RuntimeContext {
  const defaultDbPath = path.resolve(process.cwd(), 'data', 'scispot-workbench.db');
  const dbPath = path.resolve(options?.dbPath ?? process.env.DB_PATH ?? defaultDbPath);
  const runtimeDir = path.dirname(dbPath);
  fs.mkdirSync(runtimeDir, { recursive: true });

  const releasedReportsDir = path.join(runtimeDir, 'released-reports');
  const exportsDir = path.join(runtimeDir, 'evidence-exports');
  const keyDir = path.resolve(
    options?.signingKeyDir ?? process.env.SIGNING_KEY_DIR ?? path.join(runtimeDir, 'keys')
  );

  const signingKeys = ensureRuntimeSigningKeypair(keyDir);
  const db = new DatabaseSync(dbPath);
  initSchema(db);

  const ctx: RuntimeContext = {
    db,
    dbPath,
    runtimeDir,
    releasedReportsDir,
    exportsDir,
    signingKeys,
  };
  seedDatabase(ctx);
  return ctx;
}
