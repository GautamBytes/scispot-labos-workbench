export type JazzRoute = 'QA_REVIEW' | 'AUTO_RELEASE';

export type CalibrationStatus =
  | 'VALID'
  | 'OVERDUE_PENDING_RECAL'
  | 'OUT_OF_TOLERANCE'
  | 'PROVISIONAL_CHECK';

export interface JazzRuleSpec {
  ruleId: string;
  versionLabel: string;
  title: string;
  description: string;
  /** Calibration statuses that unconditionally route to QA_REVIEW */
  reviewStatuses: CalibrationStatus[];
  /** Maximum calibration age in days before mandatory QA_REVIEW */
  maxCalibrationAgeDays: number;
  /** Whether driftPct > toleranceLimitPct triggers mandatory QA_REVIEW */
  enforceDriftLimit: boolean;
  /** Default recipient for QA_REVIEW records */
  qaRecipient: string;
  /** Default recipient for AUTO_RELEASE records */
  autoReleaseRecipient: string;
  /** Optional secondary CC recipient for OUT_OF_TOLERANCE records */
  outOfToleranceCc?: string | null;
}

export interface JazzRuleVersionRecord {
  ruleId: string;
  versionLabel: string;
  title: string;
  description: string;
  spec: JazzRuleSpec;
  ruleHash: string;
  ruleRevision: number;
  isActive: boolean;
  isEdited: boolean;
  updatedAt: string;
}

export interface FrozenMaterialsRecord {
  recordId: string;
  equipmentId: string;
  equipmentName: string;
  specimenBatch: string;
  testMethod: string;
  calibrationStatus: CalibrationStatus;
  calibrationAgeDays: number;
  driftPct: number;
  toleranceLimitPct: number;
  observedRequiredRoute: JazzRoute;
  recordedAt: string;
}

export interface JazzRuleEvaluation {
  route: JazzRoute;
  decision: 'HOLD_FOR_QA' | 'RELEASE_AUTOMATICALLY';
  matchedRuleCode: string;
  reason: string;
  recipients: string[];
}

export interface JazzRowComparison {
  record: FrozenMaterialsRecord;
  baseline: JazzRuleEvaluation;
  candidate: JazzRuleEvaluation;
  routeChanged: boolean;
  qaBypass: boolean;
  recipientChanged: boolean;
  classification: 'QA_BYPASS' | 'ADDED_REVIEW' | 'RECIPIENT_DIFF' | 'UNCHANGED';
}

export interface JazzReplayRecord {
  replayId: string;
  candidateRuleId: string;
  candidateRuleHash: string;
  candidateRuleRevision: number;
  baselineRuleId: string;
  baselineRuleHash: string;
  baselineRuleRevision: number;
  fixtureVersion: string;
  fixtureHash: string;
  totalRecords: number;
  bypassCount: number;
  addedReviewCount: number;
  recipientDiffCount: number;
  unchangedCount: number;
  verdict: 'PASSED' | 'BLOCKED';
  isStale: boolean;
  staleReason: string | null;
  rows: JazzRowComparison[];
  replayedAt: string;
}

export interface JazzPromotionEvent {
  eventId: string;
  candidateRuleId: string;
  candidateRuleHash: string;
  baselineRuleId: string;
  replayId: string | null;
  outcome: 'PROMOTED' | 'BLOCKED_BYPASS' | 'BLOCKED_STALE' | 'BLOCKED_NO_REPLAY';
  detail: string;
  createdAt: string;
}

export interface JazzStateResponse {
  fixtureVersion: string;
  fixtureHash: string;
  frozenRecordCount: number;
  activeRuleId: string;
  activeRuleHash: string;
  rules: JazzRuleVersionRecord[];
  latestReplaysByRule: Record<string, JazzReplayRecord | null>;
  promotionHistory: JazzPromotionEvent[];
  liveSideEffects: {
    liveQueueCount: number;
    liveQueueBaselineCount: number;
    mockNotificationCount: number;
  };
}

/* =========================================================================
 * Demo 2: Scibot Change Plans (Real Local MCP)
 * ========================================================================= */

export type UserRole = 'QA_LEAD' | 'METROLOGY_EXECUTOR' | 'VIEWER';

export interface WorkspaceUser {
  userId: string;
  displayName: string;
  email: string;
  role: UserRole;
  canApproveChangePlans: boolean;
  canExecuteChangePlans: boolean;
}

export interface EquipmentRecord {
  equipmentId: string;
  equipmentName: string;
  category: string;
  location: string;
  ownerTeam: string;
  maintenanceWindow: string;
  calibrationIntervalDays: number;
  calibrationStatus: CalibrationStatus;
  revision: number;
  updatedAt: string;
  updatedBy: string;
}

export interface EquipmentPatchFields {
  ownerTeam: string;
  maintenanceWindow: string;
  calibrationIntervalDays: number;
}

export interface ChangePlanItem {
  itemId: string;
  equipmentId: string;
  equipmentName: string;
  expectedRevision: number;
  currentRevision: number;
  revisionMatchesNow: boolean;
  before: EquipmentPatchFields;
  after: EquipmentPatchFields;
  currentValues: EquipmentPatchFields;
  rationale: string;
}

export type ChangePlanStatus =
  | 'PROPOSED'
  | 'APPROVED'
  | 'REJECTED'
  | 'INVALIDATED_STALE'
  | 'COMMITTED';

export interface ChangePlanApproval {
  approvalId: string;
  planId: string;
  planHash: string;
  reviewerUserId: string;
  reviewerName: string;
  reviewerRole: UserRole;
  decision: 'APPROVED' | 'REJECTED';
  comment: string;
  decidedAt: string;
}

export interface ChangePlanConflict {
  equipmentId: string;
  expectedRevision: number;
  actualRevision: number;
  expectedBefore: EquipmentPatchFields;
  actualCurrent: EquipmentPatchFields;
  currentCalibrationStatus: CalibrationStatus;
  updatedBy: string;
  valueRevertedButRevisionAdvanced: boolean;
}

export interface CommittedBatchReceipt {
  batchId: string;
  planId: string;
  planHash: string;
  idempotencyKey: string;
  executorUserId: string;
  executorRoleAtCommit: UserRole;
  appliedCount: number;
  auditEntryCount: number;
  committedAt: string;
}

export interface ChangePlanExecutionAttempt {
  attemptId: string;
  planId: string;
  idempotencyKey: string;
  executorUserId: string;
  executorRole: UserRole;
  sourceChannel: 'MCP_TOOL' | 'UI_VIA_MCP';
  outcome:
    | 'COMMITTED'
    | 'IDEMPOTENT_REPLAY'
    | 'ABORTED_STALE'
    | 'BLOCKED_PERMISSION'
    | 'BLOCKED_NOT_APPROVED'
    | 'BLOCKED_ALREADY_COMMITTED';
  writtenCount: number;
  detail: string;
  conflicts: ChangePlanConflict[];
  createdAt: string;
}

export interface ChangePlanRecord {
  planId: string;
  title: string;
  plannerMode: 'DETERMINISTIC_LOCAL_PLANNER';
  planHash: string;
  status: ChangePlanStatus;
  proposedBy: string;
  proposedVia: 'MCP_TOOL' | 'UI_VIA_MCP';
  proposedAt: string;
  items: ChangePlanItem[];
  approval: ChangePlanApproval | null;
  commitReceipt: CommittedBatchReceipt | null;
  latestConflicts: ChangePlanConflict[];
}

export interface ScibotAuditEntry {
  auditId: string;
  batchId: string;
  planId: string;
  equipmentId: string;
  prevRevision: number;
  newRevision: number;
  executorUserId: string;
  before: EquipmentPatchFields;
  after: EquipmentPatchFields;
  createdAt: string;
}

export interface ScibotStateResponse {
  mcpEndpoint: string;
  plannerNote: string;
  users: WorkspaceUser[];
  equipment: EquipmentRecord[];
  plans: ChangePlanRecord[];
  executionAttempts: ChangePlanExecutionAttempt[];
  committedBatches: CommittedBatchReceipt[];
  auditLog: ScibotAuditEntry[];
}

/* =========================================================================
 * Demo 3: Calibration Hold & Evidence Trail (Post-Release Correction)
 * ========================================================================= */

export type ReportStatus = 'DRAFT' | 'HOLD_CALIBRATION_REVIEW' | 'RELEASED';

export interface CalibrationUsageRun {
  runId: string;
  equipmentId: string;
  equipmentName: string;
  usedAt: string;
  operatorName: string;
  specimenLot: string;
}

export interface CalibrationMeasurement {
  measurementId: string;
  runId: string;
  equipmentId: string;
  metricName: string;
  measuredValue: number;
  unit: string;
  recordedAt: string;
}

export interface ReportDeliveryRecord {
  deliveryId: string;
  reportId: string;
  reportRevision: number;
  recipients: string[];
  channel: string;
  deliveredAt: string;
}

export interface CalibrationReportRecord {
  reportId: string;
  reportRevision: number;
  title: string;
  status: ReportStatus;
  measurementId: string;
  runId: string;
  equipmentId: string;
  equipmentName: string;
  usageTimestamp: string;
  controlCategory: 'AFFECTED_TARGET' | 'CONTROL_OUTSIDE_WINDOW' | 'CONTROL_OTHER_EQUIPMENT';
  filePath: string | null;
  fileName: string | null;
  originalFileSha256: string | null;
  currentFileSha256: string | null;
  bytesUnchanged: boolean | null;
  delivery: ReportDeliveryRecord | null;
  dependencyPath: string[];
  holdId: string | null;
  correctionNoticeId: string | null;
  correctionNoticeRecipients: string[];
}

export interface CalibrationCorrectionRecord {
  correctionId: string;
  correctionKey: string;
  equipmentId: string;
  equipmentName: string;
  correctedStatus: CalibrationStatus;
  windowStartUtc: string;
  windowEndUtc: string;
  reason: string;
  recordedBy: string;
  recordedAt: string;
  reapplyCount: number;
}

export interface CalibrationHoldRecord {
  holdId: string;
  correctionId: string;
  reportId: string;
  dependencyPath: string[];
  usageTimestamp: string;
  heldAt: string;
}

export interface CalibrationCorrectionNotice {
  noticeId: string;
  correctionId: string;
  reportId: string;
  reportRevision: number;
  originalDeliveryId: string;
  recipients: string[];
  originalFileSha256: string;
  dependencyPath: string[];
  usageTimestamp: string;
  planSummary: string;
  status: 'PENDING_REVIEW';
  createdAt: string;
}

export interface EvidenceBundleRecord {
  bundleId: string;
  correctionId: string;
  bundleDir: string;
  trustedPublicKeyPath: string;
  publicKeyFingerprint: string;
  manifestSha256: string;
  signatureBase64: string;
  fileCount: number;
  createdAt: string;
}

export interface OfflineVerifyResult {
  valid: boolean;
  reason: string;
  publicKeyFingerprint: string;
  checkedFiles: number;
  signatureValid: boolean;
  hashMismatches: string[];
  manifestSha256: string;
}

export interface CalibrationStateResponse {
  defaultCorrectionSpec: {
    equipmentId: string;
    equipmentName: string;
    correctedStatus: CalibrationStatus;
    windowStartUtc: string;
    windowEndUtc: string;
    reason: string;
  };
  corrections: CalibrationCorrectionRecord[];
  reports: CalibrationReportRecord[];
  holds: CalibrationHoldRecord[];
  correctionNotices: CalibrationCorrectionNotice[];
  bundles: EvidenceBundleRecord[];
  trustedPublicKeyPath: string;
  publicKeyFingerprint: string;
}
