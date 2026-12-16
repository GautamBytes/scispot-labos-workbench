import type { DatabaseSync } from 'node:sqlite';
import type {
  CalibrationStatus,
  FrozenMaterialsRecord,
  JazzPromotionEvent,
  JazzReplayRecord,
  JazzRowComparison,
  JazzRuleEvaluation,
  JazzRuleSpec,
  JazzRuleVersionRecord,
  JazzStateResponse,
} from '../shared/types.js';
import { canonicalJson, makeDeterministicId, sha256Hex } from './cryptoUtils.js';
import { FIXTURE_VERSION, INITIAL_JAZZ_RULES } from './fixtures.js';
import { runInTransaction } from './db.js';

interface RawRuleRow {
  rule_id: string;
  version_label: string;
  title: string;
  description: string;
  spec_json: string;
  rule_hash: string;
  rule_revision: number;
  is_active: number;
  is_edited: number;
  updated_at: string;
}

interface RawReplayRow {
  replay_id: string;
  candidate_rule_id: string;
  candidate_rule_hash: string;
  candidate_rule_revision: number;
  baseline_rule_id: string;
  baseline_rule_hash: string;
  baseline_rule_revision: number;
  fixture_version: string;
  fixture_hash: string;
  total_records: number;
  bypass_count: number;
  added_review_count: number;
  recipient_diff_count: number;
  unchanged_count: number;
  verdict: 'PASSED' | 'BLOCKED';
  rows_json: string;
  replayed_at: string;
}

const VALID_STATUSES: ReadonlySet<CalibrationStatus> = new Set([
  'VALID',
  'OVERDUE_PENDING_RECAL',
  'OUT_OF_TOLERANCE',
  'PROVISIONAL_CHECK',
]);

export function validateJazzRuleSpec(spec: JazzRuleSpec): void {
  if (!spec || typeof spec !== 'object') {
    throw new Error('Rule specification must be an object.');
  }
  if (!Array.isArray(spec.reviewStatuses)) {
    throw new Error('reviewStatuses must be an array of calibration statuses.');
  }
  for (const s of spec.reviewStatuses) {
    if (!VALID_STATUSES.has(s)) {
      throw new Error(`Invalid calibration status in reviewStatuses: ${String(s)}`);
    }
  }
  if (
    typeof spec.maxCalibrationAgeDays !== 'number' ||
    !Number.isFinite(spec.maxCalibrationAgeDays) ||
    spec.maxCalibrationAgeDays <= 0
  ) {
    throw new Error('maxCalibrationAgeDays must be a positive finite number.');
  }
  if (typeof spec.enforceDriftLimit !== 'boolean') {
    throw new Error('enforceDriftLimit must be a boolean.');
  }
  if (!spec.qaRecipient?.trim() || !spec.autoReleaseRecipient?.trim()) {
    throw new Error('qaRecipient and autoReleaseRecipient are required.');
  }
}

export function evaluateRecordWithRule(
  record: FrozenMaterialsRecord,
  spec: JazzRuleSpec
): JazzRuleEvaluation {
  const statusSet = new Set(spec.reviewStatuses);
  const ccList =
    spec.outOfToleranceCc && record.calibrationStatus === 'OUT_OF_TOLERANCE'
      ? [spec.outOfToleranceCc]
      : [];

  if (statusSet.has(record.calibrationStatus)) {
    const codeMap: Record<CalibrationStatus, string> = {
      OUT_OF_TOLERANCE: 'R-CAL-OOT',
      OVERDUE_PENDING_RECAL: 'R-CAL-OVERDUE',
      PROVISIONAL_CHECK: 'R-CAL-PROVISIONAL',
      VALID: 'R-CAL-STATUS',
    };
    return {
      route: 'QA_REVIEW',
      decision: 'HOLD_FOR_QA',
      matchedRuleCode: codeMap[record.calibrationStatus],
      reason: `Calibration status "${record.calibrationStatus}" is in mandatory reviewStatuses (${spec.versionLabel}).`,
      recipients: [spec.qaRecipient, ...ccList],
    };
  }

  if (spec.enforceDriftLimit && record.driftPct > record.toleranceLimitPct) {
    return {
      route: 'QA_REVIEW',
      decision: 'HOLD_FOR_QA',
      matchedRuleCode: 'R-DRIFT-BREACH',
      reason: `Measured drift ${record.driftPct.toFixed(2)}% exceeds tolerance limit ${record.toleranceLimitPct.toFixed(2)}%.`,
      recipients: [spec.qaRecipient, ...ccList],
    };
  }

  if (record.calibrationAgeDays > spec.maxCalibrationAgeDays) {
    return {
      route: 'QA_REVIEW',
      decision: 'HOLD_FOR_QA',
      matchedRuleCode: 'R-AGE-EXPIRED',
      reason: `Calibration age ${record.calibrationAgeDays}d exceeds max threshold ${spec.maxCalibrationAgeDays}d.`,
      recipients: [spec.qaRecipient, ...ccList],
    };
  }

  return {
    route: 'AUTO_RELEASE',
    decision: 'RELEASE_AUTOMATICALLY',
    matchedRuleCode: 'R-AUTO-OK',
    reason: `No review trigger matched in ${spec.versionLabel} (status="${record.calibrationStatus}", drift=${record.driftPct.toFixed(2)}% <= ${record.toleranceLimitPct.toFixed(2)}%, age=${record.calibrationAgeDays}d <= ${spec.maxCalibrationAgeDays}d).`,
    recipients: [spec.autoReleaseRecipient],
  };
}

function getFrozenRecordsAndHash(db: DatabaseSync): {
  fixtureVersion: string;
  fixtureHash: string;
  records: FrozenMaterialsRecord[];
} {
  const rows = db
    .prepare(
      `SELECT fixture_version, payload_json
         FROM jazz_frozen_records
        ORDER BY record_order ASC`
    )
    .all() as { fixture_version: string; payload_json: string }[];

  const fixtureVersion = rows[0]?.fixture_version ?? FIXTURE_VERSION;
  const records = rows.map((r) => JSON.parse(r.payload_json) as FrozenMaterialsRecord);
  const fixtureHash = sha256Hex(canonicalJson({ version: fixtureVersion, records }));
  return { fixtureVersion, fixtureHash, records };
}

function mapRuleRow(row: RawRuleRow): JazzRuleVersionRecord {
  return {
    ruleId: row.rule_id,
    versionLabel: row.version_label,
    title: row.title,
    description: row.description,
    spec: JSON.parse(row.spec_json) as JazzRuleSpec,
    ruleHash: row.rule_hash,
    ruleRevision: row.rule_revision,
    isActive: row.is_active === 1,
    isEdited: row.is_edited === 1,
    updatedAt: row.updated_at,
  };
}

function getAllRules(db: DatabaseSync): JazzRuleVersionRecord[] {
  const rows = db
    .prepare(
      `SELECT rule_id, version_label, title, description, spec_json, rule_hash, rule_revision, is_active, is_edited, updated_at
         FROM jazz_rule_versions
        ORDER BY rule_id ASC`
    )
    .all() as unknown as RawRuleRow[];
  return rows.map(mapRuleRow);
}

function getRuleById(db: DatabaseSync, ruleId: string): JazzRuleVersionRecord | null {
  const row = db
    .prepare(
      `SELECT rule_id, version_label, title, description, spec_json, rule_hash, rule_revision, is_active, is_edited, updated_at
         FROM jazz_rule_versions
        WHERE rule_id = ?`
    )
    .get(ruleId) as unknown as RawRuleRow | undefined;
  return row ? mapRuleRow(row) : null;
}

function getActiveRule(db: DatabaseSync): JazzRuleVersionRecord {
  const row = db
    .prepare(
      `SELECT rule_id, version_label, title, description, spec_json, rule_hash, rule_revision, is_active, is_edited, updated_at
         FROM jazz_rule_versions
        WHERE is_active = 1
        LIMIT 1`
    )
    .get() as unknown as RawRuleRow | undefined;
  if (!row) {
    throw new Error('No active Jazz rule found in database.');
  }
  return mapRuleRow(row);
}

function hydrateReplay(
  raw: RawReplayRow,
  currentRule: JazzRuleVersionRecord,
  activeRule: JazzRuleVersionRecord,
  currentFixtureVersion: string,
  currentFixtureHash: string
): JazzReplayRecord {
  let staleReason: string | null = null;
  if (
    raw.candidate_rule_revision !== currentRule.ruleRevision ||
    raw.candidate_rule_hash !== currentRule.ruleHash
  ) {
    staleReason =
      raw.candidate_rule_hash === currentRule.ruleHash
        ? `Candidate ${currentRule.versionLabel} was modified/restored after replay (tested rev ${raw.candidate_rule_revision} != current rev ${currentRule.ruleRevision}); fresh replay evidence is required even when content hash matches.`
        : `Candidate ${currentRule.versionLabel} was edited after replay (tested rev ${raw.candidate_rule_revision} hash ${raw.candidate_rule_hash.slice(0, 10)} != current rev ${currentRule.ruleRevision} hash ${currentRule.ruleHash.slice(0, 10)}).`;
  } else if (
    raw.baseline_rule_id !== activeRule.ruleId ||
    raw.baseline_rule_revision !== activeRule.ruleRevision ||
    raw.baseline_rule_hash !== activeRule.ruleHash
  ) {
    staleReason = `Active baseline changed after replay (tested ${raw.baseline_rule_id} rev ${raw.baseline_rule_revision} ${raw.baseline_rule_hash.slice(0, 10)} != current ${activeRule.ruleId} rev ${activeRule.ruleRevision} ${activeRule.ruleHash.slice(0, 10)}).`;
  } else if (
    raw.fixture_version !== currentFixtureVersion ||
    raw.fixture_hash !== currentFixtureHash
  ) {
    staleReason = `Frozen fixture changed after replay (${raw.fixture_version} != ${currentFixtureVersion}).`;
  }

  return {
    replayId: raw.replay_id,
    candidateRuleId: raw.candidate_rule_id,
    candidateRuleHash: raw.candidate_rule_hash,
    candidateRuleRevision: raw.candidate_rule_revision,
    baselineRuleId: raw.baseline_rule_id,
    baselineRuleHash: raw.baseline_rule_hash,
    baselineRuleRevision: raw.baseline_rule_revision,
    fixtureVersion: raw.fixture_version,
    fixtureHash: raw.fixture_hash,
    totalRecords: raw.total_records,
    bypassCount: raw.bypass_count,
    addedReviewCount: raw.added_review_count,
    recipientDiffCount: raw.recipient_diff_count,
    unchangedCount: raw.unchanged_count,
    verdict: raw.verdict,
    isStale: staleReason !== null,
    staleReason,
    rows: JSON.parse(raw.rows_json) as JazzRowComparison[],
    replayedAt: raw.replayed_at,
  };
}

function getLatestReplayForRule(
  db: DatabaseSync,
  rule: JazzRuleVersionRecord,
  activeRule: JazzRuleVersionRecord,
  fixtureVersion: string,
  fixtureHash: string
): JazzReplayRecord | null {
  const row = db
    .prepare(
      `SELECT replay_id, candidate_rule_id, candidate_rule_hash, candidate_rule_revision,
              baseline_rule_id, baseline_rule_hash, baseline_rule_revision,
              fixture_version, fixture_hash, total_records, bypass_count, added_review_count,
              recipient_diff_count, unchanged_count, verdict, rows_json, replayed_at
         FROM jazz_replay_runs
        WHERE candidate_rule_id = ?
        ORDER BY replayed_at DESC, rowid DESC
        LIMIT 1`
    )
    .get(rule.ruleId) as unknown as RawReplayRow | undefined;

  if (!row) return null;
  return hydrateReplay(row, rule, activeRule, fixtureVersion, fixtureHash);
}

const CLASSIFICATION_ORDER: Record<JazzRowComparison['classification'], number> = {
  QA_BYPASS: 0,
  ADDED_REVIEW: 1,
  RECIPIENT_DIFF: 2,
  UNCHANGED: 3,
};

export function runJazzReplay(
  db: DatabaseSync,
  candidateRuleId: string
): { replay: JazzReplayRecord; state: JazzStateResponse } {
  const candidate = getRuleById(db, candidateRuleId);
  if (!candidate) {
    const err = new Error(`Unknown Jazz rule version: ${candidateRuleId}`);
    (err as Error & { statusCode?: number }).statusCode = 404;
    throw err;
  }

  validateJazzRuleSpec(candidate.spec);

  const activeBaseline = getActiveRule(db);
  const { fixtureVersion, fixtureHash, records } = getFrozenRecordsAndHash(db);

  const comparisons: JazzRowComparison[] = records.map((record) => {
    const baselineEval = evaluateRecordWithRule(record, activeBaseline.spec);
    const candidateEval = evaluateRecordWithRule(record, candidate.spec);
    const routeChanged = baselineEval.route !== candidateEval.route;
    // Count a QA bypass if the baseline OR immutable observed requirement required QA_REVIEW and candidate dropped it
    const requiresQa =
      baselineEval.route === 'QA_REVIEW' || record.observedRequiredRoute === 'QA_REVIEW';
    const qaBypass = requiresQa && candidateEval.route !== 'QA_REVIEW';
    const addedReview = !requiresQa && candidateEval.route === 'QA_REVIEW';
    const recipientChanged =
      canonicalJson(baselineEval.recipients) !== canonicalJson(candidateEval.recipients);

    let classification: JazzRowComparison['classification'] = 'UNCHANGED';
    if (qaBypass) classification = 'QA_BYPASS';
    else if (addedReview) classification = 'ADDED_REVIEW';
    else if (recipientChanged) classification = 'RECIPIENT_DIFF';

    return {
      record,
      baseline: baselineEval,
      candidate: candidateEval,
      routeChanged,
      qaBypass,
      recipientChanged,
      classification,
    };
  });

  // Always sort the bypassed QA-review rows to the very top so reviewers inspect them first
  comparisons.sort((a, b) => {
    const rankDiff = CLASSIFICATION_ORDER[a.classification] - CLASSIFICATION_ORDER[b.classification];
    if (rankDiff !== 0) return rankDiff;
    return a.record.recordId.localeCompare(b.record.recordId);
  });

  const bypassCount = comparisons.filter((r) => r.qaBypass).length;
  const addedReviewCount = comparisons.filter((r) => r.classification === 'ADDED_REVIEW').length;
  const recipientDiffCount = comparisons.filter((r) => r.recipientChanged).length;
  const unchangedCount = comparisons.filter((r) => r.classification === 'UNCHANGED').length;
  const verdict: 'PASSED' | 'BLOCKED' = bypassCount === 0 ? 'PASSED' : 'BLOCKED';
  const now = new Date().toISOString();
  const replayId = makeDeterministicId(
    'rpl',
    `${candidate.ruleId}:${candidate.ruleHash}:${activeBaseline.ruleHash}:${fixtureHash}:${now}:${Math.random()}`
  );

  // Side-effect-free shadow replay: writes ONLY to jazz_replay_runs, NEVER to live_review_queue or mock_notification_ledger
  runInTransaction(db, () => {
    db.prepare(
      `INSERT INTO jazz_replay_runs (
        replay_id, candidate_rule_id, candidate_rule_hash, candidate_rule_revision,
        baseline_rule_id, baseline_rule_hash, baseline_rule_revision,
        fixture_version, fixture_hash, total_records, bypass_count, added_review_count,
        recipient_diff_count, unchanged_count, verdict, rows_json, replayed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      replayId,
      candidate.ruleId,
      candidate.ruleHash,
      candidate.ruleRevision,
      activeBaseline.ruleId,
      activeBaseline.ruleHash,
      activeBaseline.ruleRevision,
      fixtureVersion,
      fixtureHash,
      records.length,
      bypassCount,
      addedReviewCount,
      recipientDiffCount,
      unchangedCount,
      verdict,
      JSON.stringify(comparisons),
      now
    );
  });

  const state = getJazzState(db);
  const replay = state.latestReplaysByRule[candidateRuleId]!;
  return { replay, state };
}

export function editJazzRule(
  db: DatabaseSync,
  ruleId: string,
  patch: Partial<
    Pick<
      JazzRuleSpec,
      | 'description'
      | 'reviewStatuses'
      | 'maxCalibrationAgeDays'
      | 'enforceDriftLimit'
      | 'qaRecipient'
      | 'autoReleaseRecipient'
      | 'outOfToleranceCc'
    >
  >
): { rule: JazzRuleVersionRecord; state: JazzStateResponse } {
  runInTransaction(db, () => {
    const existing = getRuleById(db, ruleId);
    if (!existing) {
      const err = new Error(`Unknown Jazz rule version: ${ruleId}`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    if (existing.isActive) {
      const err = new Error(
        `Cannot edit active production rule ${existing.versionLabel} (${existing.ruleHash.slice(0, 10)}). Active rule revisions are immutable; edit an inactive candidate and pass replay before promoting.`
      );
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }

    const nextSpec: JazzRuleSpec = {
      ...existing.spec,
      ...patch,
      ruleId: existing.spec.ruleId,
      versionLabel: existing.spec.versionLabel,
    };
    validateJazzRuleSpec(nextSpec);

    const nextSpecJson = canonicalJson(nextSpec);
    const nextHash = sha256Hex(nextSpecJson);
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE jazz_rule_versions
          SET description = ?,
              spec_json = ?,
              rule_hash = ?,
              rule_revision = rule_revision + 1,
              is_edited = 1,
              updated_at = ?
        WHERE rule_id = ? AND is_active = 0`
    ).run(nextSpec.description, nextSpecJson, nextHash, now, ruleId);
  });

  const state = getJazzState(db);
  const updated = state.rules.find((r) => r.ruleId === ruleId)!;
  return { rule: updated, state };
}

export function restoreJazzRule(
  db: DatabaseSync,
  ruleId: string
): { rule: JazzRuleVersionRecord; state: JazzStateResponse } {
  const seedSpec = INITIAL_JAZZ_RULES.find((r) => r.ruleId === ruleId);
  if (!seedSpec) {
    const err = new Error(`No seeded definition found for rule ${ruleId}`);
    (err as Error & { statusCode?: number }).statusCode = 404;
    throw err;
  }

  runInTransaction(db, () => {
    const existing = getRuleById(db, ruleId);
    if (!existing) {
      const err = new Error(`Unknown Jazz rule version: ${ruleId}`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    if (existing.isActive) {
      const err = new Error(
        `Cannot restore active production rule ${existing.versionLabel} (${existing.ruleHash.slice(0, 10)}). Active rule revisions are immutable.`
      );
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }

    const specJson = canonicalJson(seedSpec);
    const hash = sha256Hex(specJson);
    const now = new Date().toISOString();

    // Always advance rule_revision on restore so fresh replay evidence is required
    // even when restored content produces the same canonical hash as a prior revision.
    db.prepare(
      `UPDATE jazz_rule_versions
          SET title = ?,
              description = ?,
              spec_json = ?,
              rule_hash = ?,
              rule_revision = rule_revision + 1,
              is_edited = 0,
              updated_at = ?
        WHERE rule_id = ? AND is_active = 0`
    ).run(seedSpec.title, seedSpec.description, specJson, hash, now, ruleId);
  });

  const state = getJazzState(db);
  const restored = state.rules.find((r) => r.ruleId === ruleId)!;
  return { rule: restored, state };
}

export function promoteJazzRule(
  db: DatabaseSync,
  candidateRuleId: string
): {
  promoted: boolean;
  httpStatus: number;
  outcome: JazzPromotionEvent['outcome'];
  detail: string;
  state: JazzStateResponse;
} {
  const result = runInTransaction(db, () => {
    const candidate = getRuleById(db, candidateRuleId);
    if (!candidate) {
      const err = new Error(`Unknown Jazz rule version: ${candidateRuleId}`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const active = getActiveRule(db);
    const { fixtureVersion, fixtureHash } = getFrozenRecordsAndHash(db);
    const latestReplay = getLatestReplayForRule(db, candidate, active, fixtureVersion, fixtureHash);
    const now = new Date().toISOString();
    const eventId = makeDeterministicId(
      'prm',
      `${candidate.ruleId}:${candidate.ruleHash}:${now}:${Math.random()}`
    );

    if (!latestReplay) {
      const detail = `Blocked promotion of ${candidate.versionLabel}: no historical replay evidence exists for rule hash ${candidate.ruleHash.slice(0, 10)}. ${active.versionLabel} remains active.`;
      db.prepare(
        `INSERT INTO jazz_promotion_events (
          event_id, candidate_rule_id, candidate_rule_hash, baseline_rule_id, replay_id, outcome, detail, created_at
        ) VALUES (?, ?, ?, ?, NULL, 'BLOCKED_NO_REPLAY', ?, ?)`
      ).run(eventId, candidate.ruleId, candidate.ruleHash, active.ruleId, detail, now);
      return {
        promoted: false,
        httpStatus: 409,
        outcome: 'BLOCKED_NO_REPLAY' as const,
        detail,
      };
    }

    if (latestReplay.isStale) {
      const detail = `Blocked promotion of ${candidate.versionLabel}: replay ${latestReplay.replayId} is STALE (${latestReplay.staleReason}) Retest the current artifact before activating. ${active.versionLabel} remains active.`;
      db.prepare(
        `INSERT INTO jazz_promotion_events (
          event_id, candidate_rule_id, candidate_rule_hash, baseline_rule_id, replay_id, outcome, detail, created_at
        ) VALUES (?, ?, ?, ?, ?, 'BLOCKED_STALE', ?, ?)`
      ).run(
        eventId,
        candidate.ruleId,
        candidate.ruleHash,
        active.ruleId,
        latestReplay.replayId,
        detail,
        now
      );
      return {
        promoted: false,
        httpStatus: 409,
        outcome: 'BLOCKED_STALE' as const,
        detail,
      };
    }

    if (latestReplay.verdict !== 'PASSED' || latestReplay.bypassCount > 0) {
      const detail = `Release gate BLOCKED ${candidate.versionLabel}: ${latestReplay.bypassCount} frozen records bypassed mandatory QA review in replay ${latestReplay.replayId}. ${active.versionLabel} remains active.`;
      db.prepare(
        `INSERT INTO jazz_promotion_events (
          event_id, candidate_rule_id, candidate_rule_hash, baseline_rule_id, replay_id, outcome, detail, created_at
        ) VALUES (?, ?, ?, ?, ?, 'BLOCKED_BYPASS', ?, ?)`
      ).run(
        eventId,
        candidate.ruleId,
        candidate.ruleHash,
        active.ruleId,
        latestReplay.replayId,
        detail,
        now
      );
      return {
        promoted: false,
        httpStatus: 409,
        outcome: 'BLOCKED_BYPASS' as const,
        detail,
      };
    }

    // Re-verify freshly against current frozen records inside the same transaction to guarantee zero drift
    const { records } = getFrozenRecordsAndHash(db);
    let liveBypassCheck = 0;
    for (const rec of records) {
      const baseEval = evaluateRecordWithRule(rec, active.spec);
      const candEval = evaluateRecordWithRule(rec, candidate.spec);
      const requiresQa =
        baseEval.route === 'QA_REVIEW' || rec.observedRequiredRoute === 'QA_REVIEW';
      if (requiresQa && candEval.route !== 'QA_REVIEW') {
        liveBypassCheck++;
      }
    }
    if (liveBypassCheck > 0) {
      const detail = `Release gate BLOCKED ${candidate.versionLabel} on commit-time recheck (${liveBypassCheck} QA bypasses). ${active.versionLabel} remains active.`;
      db.prepare(
        `INSERT INTO jazz_promotion_events (
          event_id, candidate_rule_id, candidate_rule_hash, baseline_rule_id, replay_id, outcome, detail, created_at
        ) VALUES (?, ?, ?, ?, ?, 'BLOCKED_BYPASS', ?, ?)`
      ).run(
        eventId,
        candidate.ruleId,
        candidate.ruleHash,
        active.ruleId,
        latestReplay.replayId,
        detail,
        now
      );
      return {
        promoted: false,
        httpStatus: 409,
        outcome: 'BLOCKED_BYPASS' as const,
        detail,
      };
    }

    db.prepare(`UPDATE jazz_rule_versions SET is_active = 0`).run();
    db.prepare(`UPDATE jazz_rule_versions SET is_active = 1, updated_at = ? WHERE rule_id = ?`).run(
      now,
      candidate.ruleId
    );

    const detail = `Activated ${candidate.versionLabel} (${candidate.ruleHash.slice(0, 10)}) pinned to passing replay ${latestReplay.replayId} on fixture ${fixtureVersion} (0 QA bypasses).`;
    db.prepare(
      `INSERT INTO jazz_promotion_events (
        event_id, candidate_rule_id, candidate_rule_hash, baseline_rule_id, replay_id, outcome, detail, created_at
      ) VALUES (?, ?, ?, ?, ?, 'PROMOTED', ?, ?)`
    ).run(
      eventId,
      candidate.ruleId,
      candidate.ruleHash,
      active.ruleId,
      latestReplay.replayId,
      detail,
      now
    );

    return {
      promoted: true,
      httpStatus: 200,
      outcome: 'PROMOTED' as const,
      detail,
    };
  });

  return {
    ...result,
    state: getJazzState(db),
  };
}

export function getJazzState(db: DatabaseSync): JazzStateResponse {
  const { fixtureVersion, fixtureHash, records } = getFrozenRecordsAndHash(db);
  const rules = getAllRules(db);
  const activeRule = getActiveRule(db);

  const latestReplaysByRule: Record<string, JazzReplayRecord | null> = {};
  for (const r of rules) {
    latestReplaysByRule[r.ruleId] = getLatestReplayForRule(
      db,
      r,
      activeRule,
      fixtureVersion,
      fixtureHash
    );
  }

  const promoRows = db
    .prepare(
      `SELECT event_id, candidate_rule_id, candidate_rule_hash, baseline_rule_id, replay_id,
              outcome, detail, created_at
         FROM jazz_promotion_events
        ORDER BY created_at DESC, rowid DESC
        LIMIT 20`
    )
    .all() as {
    event_id: string;
    candidate_rule_id: string;
    candidate_rule_hash: string;
    baseline_rule_id: string;
    replay_id: string | null;
    outcome: JazzPromotionEvent['outcome'];
    detail: string;
    created_at: string;
  }[];

  const liveQueueCount = (
    db.prepare(`SELECT COUNT(*) AS cnt FROM live_review_queue`).get() as { cnt: number }
  ).cnt;
  const mockNotificationCount = (
    db.prepare(`SELECT COUNT(*) AS cnt FROM mock_notification_ledger`).get() as { cnt: number }
  ).cnt;

  return {
    fixtureVersion,
    fixtureHash,
    frozenRecordCount: records.length,
    activeRuleId: activeRule.ruleId,
    activeRuleHash: activeRule.ruleHash,
    rules,
    latestReplaysByRule,
    promotionHistory: promoRows.map((p) => ({
      eventId: p.event_id,
      candidateRuleId: p.candidate_rule_id,
      candidateRuleHash: p.candidate_rule_hash,
      baselineRuleId: p.baseline_rule_id,
      replayId: p.replay_id,
      outcome: p.outcome,
      detail: p.detail,
      createdAt: p.created_at,
    })),
    liveSideEffects: {
      liveQueueCount,
      liveQueueBaselineCount: 2,
      mockNotificationCount,
    },
  };
}
