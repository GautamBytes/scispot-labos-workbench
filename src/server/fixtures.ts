import type {
  CalibrationStatus,
  EquipmentRecord,
  FrozenMaterialsRecord,
  JazzRuleSpec,
  WorkspaceUser,
} from '../shared/types.js';
import { canonicalJson, sha256Hex } from './cryptoUtils.js';

export const FIXTURE_VERSION = 'mt-fixture-2026.10-v1';
export const DEFAULT_CORRECTION_WINDOW_START = '2026-10-12T00:00:00Z';
export const DEFAULT_CORRECTION_WINDOW_END = '2026-10-15T23:59:59Z';
export const DEFAULT_CORRECTION_EQUIPMENT_ID = 'EQ-MT-104';

export const INITIAL_JAZZ_RULES: JazzRuleSpec[] = [
  {
    ruleId: 'rule_v1',
    versionLabel: 'v1',
    title: 'Active Baseline · Strict Calibration & Drift Gate',
    description:
      'Production workflow rule requiring QA review for OUT_OF_TOLERANCE, OVERDUE_PENDING_RECAL, PROVISIONAL_CHECK, drift breaches (> limit), and calibration age > 90 days.',
    reviewStatuses: ['OUT_OF_TOLERANCE', 'OVERDUE_PENDING_RECAL', 'PROVISIONAL_CHECK'],
    maxCalibrationAgeDays: 90,
    enforceDriftLimit: true,
    qaRecipient: 'qa-review@apex-materials.local',
    autoReleaseRecipient: 'ops-release@apex-materials.local',
    outOfToleranceCc: null,
  },
  {
    ruleId: 'rule_v2',
    versionLabel: 'v2',
    title: 'Candidate v2 · Simplified Status Normalization (Silent Bypass Regression)',
    description:
      'Syntactically valid rule refactor that narrows status routing to OUT_OF_TOLERANCE and PROVISIONAL_CHECK, relying on drift and 90-day age caps — quietly omitting OVERDUE_PENDING_RECAL.',
    reviewStatuses: ['OUT_OF_TOLERANCE', 'PROVISIONAL_CHECK'],
    maxCalibrationAgeDays: 90,
    enforceDriftLimit: true,
    qaRecipient: 'qa-review@apex-materials.local',
    autoReleaseRecipient: 'ops-release@apex-materials.local',
    outOfToleranceCc: null,
  },
  {
    ruleId: 'rule_v3',
    versionLabel: 'v3',
    title: 'Candidate v3 · Restored Overdue Gate + Metrology Escalation CC',
    description:
      'Restores OVERDUE_PENDING_RECAL to mandatory QA_REVIEW (0 review bypasses) while adding metrology-lead CC visibility on OUT_OF_TOLERANCE exceptions.',
    reviewStatuses: ['OUT_OF_TOLERANCE', 'OVERDUE_PENDING_RECAL', 'PROVISIONAL_CHECK'],
    maxCalibrationAgeDays: 90,
    enforceDriftLimit: true,
    qaRecipient: 'qa-review@apex-materials.local',
    autoReleaseRecipient: 'ops-release@apex-materials.local',
    outOfToleranceCc: 'metrology-lead@apex-materials.local',
  },
];

/**
 * 24 frozen synthetic materials-testing records:
 * - 6 OVERDUE_PENDING_RECAL with drift <= limit and age <= 90 -> v1 routes QA_REVIEW, v2 silently bypasses to AUTO_RELEASE!
 * - 3 OUT_OF_TOLERANCE -> v1/v2/v3 route QA_REVIEW (v3 adds metrology-lead CC)
 * - 1 PROVISIONAL_CHECK -> v1/v2/v3 route QA_REVIEW
 * - 1 VALID with drift > limit -> v1/v2/v3 route QA_REVIEW
 * - 1 VALID with age > 90 -> v1/v2/v3 route QA_REVIEW
 * - 12 cleanly VALID records -> v1/v2/v3 route AUTO_RELEASE
 */
export const FROZEN_MATERIALS_RECORDS: FrozenMaterialsRecord[] = [
  // --- 6 OVERDUE_PENDING_RECAL records (silent bypasses under v2) ---
  {
    recordId: 'REC-MT-001',
    equipmentId: 'EQ-MT-101',
    equipmentName: 'Instron 5982 Tensile Frame #1',
    specimenBatch: 'ALLOY-TI64-B01',
    testMethod: 'Tensile ASTM E8',
    calibrationStatus: 'OVERDUE_PENDING_RECAL',
    calibrationAgeDays: 74,
    driftPct: 0.32,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-10T08:15:00Z',
  },
  {
    recordId: 'REC-MT-002',
    equipmentId: 'EQ-MT-102',
    equipmentName: 'Mitutoyo Rockwell Hardness #2',
    specimenBatch: 'STEEL-4140-B02',
    testMethod: 'Rockwell ASTM E18',
    calibrationStatus: 'OVERDUE_PENDING_RECAL',
    calibrationAgeDays: 68,
    driftPct: 0.21,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-10T09:05:00Z',
  },
  {
    recordId: 'REC-MT-003',
    equipmentId: 'EQ-MT-103',
    equipmentName: 'Tinius Olsen Charpy Impact #3',
    specimenBatch: 'ALLOY-IN718-B03',
    testMethod: 'Charpy ASTM E23',
    calibrationStatus: 'OVERDUE_PENDING_RECAL',
    calibrationAgeDays: 82,
    driftPct: 0.44,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-10T10:20:00Z',
  },
  {
    recordId: 'REC-MT-004',
    equipmentId: 'EQ-MT-104',
    equipmentName: 'Instron 5969 Tensile Frame #4',
    specimenBatch: 'COMP-CFRP-B04',
    testMethod: 'Flexural ASTM D790',
    calibrationStatus: 'OVERDUE_PENDING_RECAL',
    calibrationAgeDays: 61,
    driftPct: 0.19,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-10T11:10:00Z',
  },
  {
    recordId: 'REC-MT-005',
    equipmentId: 'EQ-MT-105',
    equipmentName: 'TA Instruments DSC Thermal #5',
    specimenBatch: 'POLY-PEEK-B05',
    testMethod: 'DSC ASTM E1269',
    calibrationStatus: 'OVERDUE_PENDING_RECAL',
    calibrationAgeDays: 79,
    driftPct: 0.28,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-10T13:30:00Z',
  },
  {
    recordId: 'REC-MT-006',
    equipmentId: 'EQ-MT-106',
    equipmentName: 'ZwickRoell Compression Rig #6',
    specimenBatch: 'ALUM-7075-B06',
    testMethod: 'Compression ASTM E9',
    calibrationStatus: 'OVERDUE_PENDING_RECAL',
    calibrationAgeDays: 85,
    driftPct: 0.37,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-10T14:40:00Z',
  },

  // --- 6 Mandatory QA_REVIEW records caught by v1, v2, and v3 ---
  {
    recordId: 'REC-MT-007',
    equipmentId: 'EQ-MT-104',
    equipmentName: 'Instron 5969 Tensile Frame #4',
    specimenBatch: 'ALLOY-TI64-B07',
    testMethod: 'Tensile ASTM E8',
    calibrationStatus: 'OUT_OF_TOLERANCE',
    calibrationAgeDays: 42,
    driftPct: 0.88,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-10T15:10:00Z',
  },
  {
    recordId: 'REC-MT-008',
    equipmentId: 'EQ-MT-107',
    equipmentName: 'Shimadzu Micro-Hardness #7',
    specimenBatch: 'STEEL-316L-B08',
    testMethod: 'Vickers ASTM E384',
    calibrationStatus: 'OUT_OF_TOLERANCE',
    calibrationAgeDays: 39,
    driftPct: 0.74,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-10T15:45:00Z',
  },
  {
    recordId: 'REC-MT-009',
    equipmentId: 'EQ-MT-108',
    equipmentName: 'MTS Fatigue Load Frame #8',
    specimenBatch: 'ALLOY-IN718-B09',
    testMethod: 'Fatigue ASTM E466',
    calibrationStatus: 'OUT_OF_TOLERANCE',
    calibrationAgeDays: 51,
    driftPct: 0.91,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-10T16:15:00Z',
  },
  {
    recordId: 'REC-MT-010',
    equipmentId: 'EQ-MT-102',
    equipmentName: 'Mitutoyo Rockwell Hardness #2',
    specimenBatch: 'COMP-CFRP-B10',
    testMethod: 'Rockwell ASTM E18',
    calibrationStatus: 'PROVISIONAL_CHECK',
    calibrationAgeDays: 14,
    driftPct: 0.18,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-10T17:00:00Z',
  },
  {
    recordId: 'REC-MT-011',
    equipmentId: 'EQ-MT-105',
    equipmentName: 'TA Instruments DSC Thermal #5',
    specimenBatch: 'POLY-PEEK-B11',
    testMethod: 'DSC ASTM E1269',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 33,
    driftPct: 0.64,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-11T08:25:00Z',
  },
  {
    recordId: 'REC-MT-012',
    equipmentId: 'EQ-MT-103',
    equipmentName: 'Tinius Olsen Charpy Impact #3',
    specimenBatch: 'STEEL-4140-B12',
    testMethod: 'Charpy ASTM E23',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 104,
    driftPct: 0.22,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'QA_REVIEW',
    recordedAt: '2026-10-11T09:10:00Z',
  },

  // --- 12 Cleanly VALID AUTO_RELEASE records ---
  {
    recordId: 'REC-MT-013',
    equipmentId: 'EQ-MT-101',
    equipmentName: 'Instron 5982 Tensile Frame #1',
    specimenBatch: 'ALUM-6061-B13',
    testMethod: 'Tensile ASTM E8',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 18,
    driftPct: 0.11,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T09:45:00Z',
  },
  {
    recordId: 'REC-MT-014',
    equipmentId: 'EQ-MT-102',
    equipmentName: 'Mitutoyo Rockwell Hardness #2',
    specimenBatch: 'ALUM-7075-B14',
    testMethod: 'Rockwell ASTM E18',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 22,
    driftPct: 0.09,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T10:15:00Z',
  },
  {
    recordId: 'REC-MT-015',
    equipmentId: 'EQ-MT-103',
    equipmentName: 'Tinius Olsen Charpy Impact #3',
    specimenBatch: 'STEEL-316L-B15',
    testMethod: 'Charpy ASTM E23',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 29,
    driftPct: 0.14,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T10:50:00Z',
  },
  {
    recordId: 'REC-MT-016',
    equipmentId: 'EQ-MT-104',
    equipmentName: 'Instron 5969 Tensile Frame #4',
    specimenBatch: 'ALLOY-TI64-B16',
    testMethod: 'Tensile ASTM E8',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 12,
    driftPct: 0.08,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T11:30:00Z',
  },
  {
    recordId: 'REC-MT-017',
    equipmentId: 'EQ-MT-105',
    equipmentName: 'TA Instruments DSC Thermal #5',
    specimenBatch: 'POLY-ULTEM-B17',
    testMethod: 'DSC ASTM E1269',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 41,
    driftPct: 0.17,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T12:15:00Z',
  },
  {
    recordId: 'REC-MT-018',
    equipmentId: 'EQ-MT-106',
    equipmentName: 'ZwickRoell Compression Rig #6',
    specimenBatch: 'COMP-GFRP-B18',
    testMethod: 'Compression ASTM E9',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 35,
    driftPct: 0.16,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T13:05:00Z',
  },
  {
    recordId: 'REC-MT-019',
    equipmentId: 'EQ-MT-107',
    equipmentName: 'Shimadzu Micro-Hardness #7',
    specimenBatch: 'STEEL-4140-B19',
    testMethod: 'Vickers ASTM E384',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 19,
    driftPct: 0.12,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T13:45:00Z',
  },
  {
    recordId: 'REC-MT-020',
    equipmentId: 'EQ-MT-108',
    equipmentName: 'MTS Fatigue Load Frame #8',
    specimenBatch: 'ALLOY-IN718-B20',
    testMethod: 'Fatigue ASTM E466',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 47,
    driftPct: 0.23,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T14:20:00Z',
  },
  {
    recordId: 'REC-MT-021',
    equipmentId: 'EQ-MT-109',
    equipmentName: 'Mitutoyo Hardness Tester #9',
    specimenBatch: 'ALUM-6061-B21',
    testMethod: 'Rockwell ASTM E18',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 16,
    driftPct: 0.07,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T15:00:00Z',
  },
  {
    recordId: 'REC-MT-022',
    equipmentId: 'EQ-MT-109',
    equipmentName: 'Mitutoyo Hardness Tester #9',
    specimenBatch: 'ALLOY-TI64-B22',
    testMethod: 'Rockwell ASTM E18',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 27,
    driftPct: 0.13,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T15:40:00Z',
  },
  {
    recordId: 'REC-MT-023',
    equipmentId: 'EQ-MT-101',
    equipmentName: 'Instron 5982 Tensile Frame #1',
    specimenBatch: 'POLY-PEEK-B23',
    testMethod: 'Tensile ASTM E8',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 55,
    driftPct: 0.25,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T16:15:00Z',
  },
  {
    recordId: 'REC-MT-024',
    equipmentId: 'EQ-MT-106',
    equipmentName: 'ZwickRoell Compression Rig #6',
    specimenBatch: 'STEEL-316L-B24',
    testMethod: 'Compression ASTM E9',
    calibrationStatus: 'VALID',
    calibrationAgeDays: 63,
    driftPct: 0.29,
    toleranceLimitPct: 0.5,
    observedRequiredRoute: 'AUTO_RELEASE',
    recordedAt: '2026-10-11T17:00:00Z',
  },
];

export const FIXTURE_HASH = sha256Hex(
  canonicalJson({ version: FIXTURE_VERSION, records: FROZEN_MATERIALS_RECORDS })
);

export const INITIAL_USERS: WorkspaceUser[] = [
  {
    userId: 'usr_elena_qa',
    displayName: 'Dr. Elena Vance',
    email: 'elena.vance@apex-materials.local',
    role: 'QA_LEAD',
    canApproveChangePlans: true,
    canExecuteChangePlans: false,
  },
  {
    userId: 'usr_alex_exec',
    displayName: 'Alex Rivera',
    email: 'alex.rivera@apex-materials.local',
    role: 'METROLOGY_EXECUTOR',
    canApproveChangePlans: false,
    canExecuteChangePlans: true,
  },
  {
    userId: 'usr_sam_viewer',
    displayName: 'Sam Patel',
    email: 'sam.patel@apex-materials.local',
    role: 'VIEWER',
    canApproveChangePlans: false,
    canExecuteChangePlans: false,
  },
];

export const INITIAL_EQUIPMENT: EquipmentRecord[] = [
  {
    equipmentId: 'EQ-MT-101',
    equipmentName: 'Instron 5982 Tensile Frame #1',
    category: 'Mechanical Tensile',
    location: 'Bay A · Lab 101',
    ownerTeam: 'Mechanical Ops North',
    maintenanceWindow: 'Sun 02:00 UTC',
    calibrationIntervalDays: 90,
    calibrationStatus: 'VALID',
    revision: 1,
    updatedAt: '2026-10-01T08:00:00Z',
    updatedBy: 'seed',
  },
  {
    equipmentId: 'EQ-MT-102',
    equipmentName: 'Mitutoyo Rockwell Hardness #2',
    category: 'Surface Hardness',
    location: 'Bay A · Lab 102',
    ownerTeam: 'Mechanical Ops North',
    maintenanceWindow: 'Sun 02:00 UTC',
    calibrationIntervalDays: 90,
    calibrationStatus: 'VALID',
    revision: 1,
    updatedAt: '2026-10-01T08:00:00Z',
    updatedBy: 'seed',
  },
  {
    equipmentId: 'EQ-MT-103',
    equipmentName: 'Tinius Olsen Charpy Impact #3',
    category: 'Impact Toughness',
    location: 'Bay B · Lab 104',
    ownerTeam: 'Mechanical Ops North',
    maintenanceWindow: 'Sun 02:00 UTC',
    calibrationIntervalDays: 90,
    calibrationStatus: 'VALID',
    revision: 1,
    updatedAt: '2026-10-01T08:00:00Z',
    updatedBy: 'seed',
  },
  {
    equipmentId: 'EQ-MT-104',
    equipmentName: 'Instron 5969 Tensile Frame #4',
    category: 'Mechanical Tensile',
    location: 'Bay B · Lab 105',
    ownerTeam: 'Mechanical Ops North',
    maintenanceWindow: 'Sun 02:00 UTC',
    calibrationIntervalDays: 90,
    calibrationStatus: 'VALID',
    revision: 1,
    updatedAt: '2026-10-01T08:00:00Z',
    updatedBy: 'seed',
  },
  {
    equipmentId: 'EQ-MT-105',
    equipmentName: 'TA Instruments DSC Thermal #5',
    category: 'Thermal Analysis',
    location: 'Bay C · Lab 108',
    ownerTeam: 'Thermal Ops West',
    maintenanceWindow: 'Sun 04:00 UTC',
    calibrationIntervalDays: 90,
    calibrationStatus: 'VALID',
    revision: 1,
    updatedAt: '2026-10-01T08:00:00Z',
    updatedBy: 'seed',
  },
  {
    equipmentId: 'EQ-MT-109',
    equipmentName: 'Mitutoyo Hardness Tester #9',
    category: 'Surface Hardness',
    location: 'Bay D · Lab 112',
    ownerTeam: 'QA Metrology Core',
    maintenanceWindow: 'Sat 06:00 UTC',
    calibrationIntervalDays: 60,
    calibrationStatus: 'VALID',
    revision: 1,
    updatedAt: '2026-10-01T08:00:00Z',
    updatedBy: 'seed',
  },
];

export interface SeedUsageRun {
  runId: string;
  equipmentId: string;
  usedAt: string;
  operatorName: string;
  specimenLot: string;
}

export interface SeedMeasurement {
  measurementId: string;
  runId: string;
  equipmentId: string;
  metricName: string;
  measuredValue: number;
  unit: string;
  recordedAt: string;
}

export interface SeedReport {
  reportId: string;
  reportRevision: number;
  title: string;
  status: 'DRAFT' | 'RELEASED';
  measurementId: string;
  controlCategory: 'AFFECTED_TARGET' | 'CONTROL_OUTSIDE_WINDOW' | 'CONTROL_OTHER_EQUIPMENT';
  fileName: string | null;
  fileContent: string | null;
  delivery: {
    deliveryId: string;
    recipients: string[];
    channel: string;
    deliveredAt: string;
  } | null;
}

export const INITIAL_USAGE_RUNS: SeedUsageRun[] = [
  // Inside window on EQ-MT-104 (Oct 12 - Oct 15)
  {
    runId: 'RUN-MT-2026-1012A',
    equipmentId: 'EQ-MT-104',
    usedAt: '2026-10-12T14:20:00Z',
    operatorName: 'M. Lindqvist',
    specimenLot: 'LOT-TI64-2026-1012',
  },
  {
    runId: 'RUN-MT-2026-1014B',
    equipmentId: 'EQ-MT-104',
    usedAt: '2026-10-14T16:45:00Z',
    operatorName: 'R. Deshmukh',
    specimenLot: 'LOT-CFRP-2026-1014',
  },
  {
    runId: 'RUN-MT-2026-1015C',
    equipmentId: 'EQ-MT-104',
    usedAt: '2026-10-15T10:15:00Z',
    operatorName: 'M. Lindqvist',
    specimenLot: 'LOT-IN718-2026-1015',
  },
  {
    runId: 'RUN-MT-2026-1015D',
    equipmentId: 'EQ-MT-104',
    usedAt: '2026-10-15T19:30:00Z',
    operatorName: 'R. Deshmukh',
    specimenLot: 'LOT-AL7075-2026-1015',
  },
  // Control #1: Outside time window on SAME equipment EQ-MT-104 (Oct 8)
  {
    runId: 'RUN-MT-2026-1008Z',
    equipmentId: 'EQ-MT-104',
    usedAt: '2026-10-08T11:00:00Z',
    operatorName: 'M. Lindqvist',
    specimenLot: 'LOT-STEEL-2026-1008',
  },
  // Control #2: Inside window on DIFFERENT equipment EQ-MT-109 (Oct 13)
  {
    runId: 'RUN-MT-2026-1013K',
    equipmentId: 'EQ-MT-109',
    usedAt: '2026-10-13T15:00:00Z',
    operatorName: 'K. Okafor',
    specimenLot: 'LOT-AL6061-2026-1013',
  },
];

export const INITIAL_MEASUREMENTS: SeedMeasurement[] = [
  {
    measurementId: 'MEAS-9001',
    runId: 'RUN-MT-2026-1012A',
    equipmentId: 'EQ-MT-104',
    metricName: 'Ultimate Tensile Strength',
    measuredValue: 948.4,
    unit: 'MPa',
    recordedAt: '2026-10-12T14:35:00Z',
  },
  {
    measurementId: 'MEAS-9002',
    runId: 'RUN-MT-2026-1014B',
    equipmentId: 'EQ-MT-104',
    metricName: 'Flexural Modulus',
    measuredValue: 64.2,
    unit: 'GPa',
    recordedAt: '2026-10-14T17:00:00Z',
  },
  {
    measurementId: 'MEAS-9003',
    runId: 'RUN-MT-2026-1015C',
    equipmentId: 'EQ-MT-104',
    metricName: 'Yield Strength (0.2% Offset)',
    measuredValue: 1031.8,
    unit: 'MPa',
    recordedAt: '2026-10-15T10:30:00Z',
  },
  {
    measurementId: 'MEAS-9004',
    runId: 'RUN-MT-2026-1015D',
    equipmentId: 'EQ-MT-104',
    metricName: 'Ultimate Tensile Strength',
    measuredValue: 571.6,
    unit: 'MPa',
    recordedAt: '2026-10-15T19:45:00Z',
  },
  {
    measurementId: 'MEAS-9005',
    runId: 'RUN-MT-2026-1008Z',
    equipmentId: 'EQ-MT-104',
    metricName: 'Ultimate Tensile Strength',
    measuredValue: 655.0,
    unit: 'MPa',
    recordedAt: '2026-10-08T11:20:00Z',
  },
  {
    measurementId: 'MEAS-9006',
    runId: 'RUN-MT-2026-1013K',
    equipmentId: 'EQ-MT-109',
    metricName: 'Rockwell B Hardness',
    measuredValue: 60.4,
    unit: 'HRB',
    recordedAt: '2026-10-13T15:18:00Z',
  },
];

export const INITIAL_REPORTS: SeedReport[] = [
  {
    reportId: 'RPT-MT-2026-401',
    reportRevision: 1,
    title: 'Ti-6Al-4V Lot 1012 Tensile Qualification Certificate',
    status: 'RELEASED',
    measurementId: 'MEAS-9001',
    controlCategory: 'AFFECTED_TARGET',
    fileName: 'RPT-MT-2026-401_rev1.txt',
    fileContent: [
      'APEX MATERIALS TESTING LAB (SYNTHETIC RECORD)',
      'Report ID: RPT-MT-2026-401 (Revision 1)',
      'Equipment: EQ-MT-104 (Instron 5969 Tensile Frame #4)',
      'Usage Run: RUN-MT-2026-1012A @ 2026-10-12T14:20:00Z',
      'Measurement: MEAS-9001 — Ultimate Tensile Strength = 948.4 MPa',
      'Status at Release: RELEASED (Calibration recorded VALID on 2026-10-12)',
      'Released At: 2026-10-12T18:00:00Z',
    ].join('\n') + '\n',
    delivery: {
      deliveryId: 'DEL-2026-401',
      recipients: ['qa-archive@apex-materials.local', 'intake@nordic-alloys.example'],
      channel: 'MOCK_PORTAL_PACKAGE',
      deliveredAt: '2026-10-12T18:05:00Z',
    },
  },
  {
    reportId: 'RPT-MT-2026-402',
    reportRevision: 1,
    title: 'CFRP Laminate Lot 1014 Flexural Acceptance Report',
    status: 'RELEASED',
    measurementId: 'MEAS-9002',
    controlCategory: 'AFFECTED_TARGET',
    fileName: 'RPT-MT-2026-402_rev1.txt',
    fileContent: [
      'APEX MATERIALS TESTING LAB (SYNTHETIC RECORD)',
      'Report ID: RPT-MT-2026-402 (Revision 1)',
      'Equipment: EQ-MT-104 (Instron 5969 Tensile Frame #4)',
      'Usage Run: RUN-MT-2026-1014B @ 2026-10-14T16:45:00Z',
      'Measurement: MEAS-9002 — Flexural Modulus = 64.2 GPa',
      'Status at Release: RELEASED (Calibration recorded VALID on 2026-10-14)',
      'Released At: 2026-10-14T20:10:00Z',
    ].join('\n') + '\n',
    delivery: {
      deliveryId: 'DEL-2026-402',
      recipients: ['materials-qa@titan-structures.example'],
      channel: 'MOCK_PORTAL_PACKAGE',
      deliveredAt: '2026-10-14T20:15:00Z',
    },
  },
  {
    reportId: 'RPT-MT-2026-403',
    reportRevision: 1,
    title: 'Inconel 718 Lot 1015 Yield Screening Draft',
    status: 'DRAFT',
    measurementId: 'MEAS-9003',
    controlCategory: 'AFFECTED_TARGET',
    fileName: null,
    fileContent: null,
    delivery: null,
  },
  {
    reportId: 'RPT-MT-2026-404',
    reportRevision: 1,
    title: 'Al-7075 Lot 1015 Tensile Summary Draft',
    status: 'DRAFT',
    measurementId: 'MEAS-9004',
    controlCategory: 'AFFECTED_TARGET',
    fileName: null,
    fileContent: null,
    delivery: null,
  },
  {
    reportId: 'RPT-MT-2026-398',
    reportRevision: 1,
    title: 'Steel 4140 Lot 1008 Pre-Window Control Certificate',
    status: 'RELEASED',
    measurementId: 'MEAS-9005',
    controlCategory: 'CONTROL_OUTSIDE_WINDOW',
    fileName: 'RPT-MT-2026-398_rev1.txt',
    fileContent: [
      'APEX MATERIALS TESTING LAB (SYNTHETIC RECORD)',
      'Report ID: RPT-MT-2026-398 (Revision 1)',
      'Equipment: EQ-MT-104 (Instron 5969 Tensile Frame #4)',
      'Usage Run: RUN-MT-2026-1008Z @ 2026-10-08T11:00:00Z (BEFORE Oct 12-15 window)',
      'Measurement: MEAS-9005 — Ultimate Tensile Strength = 655.0 MPa',
      'Status at Release: RELEASED',
      'Released At: 2026-10-08T15:00:00Z',
    ].join('\n') + '\n',
    delivery: {
      deliveryId: 'DEL-2026-398',
      recipients: ['ops-qa@delta-composites.example'],
      channel: 'MOCK_PORTAL_PACKAGE',
      deliveredAt: '2026-10-08T15:05:00Z',
    },
  },
  {
    reportId: 'RPT-MT-2026-405',
    reportRevision: 1,
    title: 'Al-6061 Lot 1013 Hardness Control Draft (EQ-MT-109)',
    status: 'DRAFT',
    measurementId: 'MEAS-9006',
    controlCategory: 'CONTROL_OTHER_EQUIPMENT',
    fileName: null,
    fileContent: null,
    delivery: null,
  },
  {
    reportId: 'RPT-MT-2026-406',
    reportRevision: 1,
    title: 'Al-6061 Lot 1013 Hardness Control Certificate (EQ-MT-109)',
    status: 'RELEASED',
    measurementId: 'MEAS-9006',
    controlCategory: 'CONTROL_OTHER_EQUIPMENT',
    fileName: 'RPT-MT-2026-406_rev1.txt',
    fileContent: [
      'APEX MATERIALS TESTING LAB (SYNTHETIC RECORD)',
      'Report ID: RPT-MT-2026-406 (Revision 1)',
      'Equipment: EQ-MT-109 (Mitutoyo Hardness Tester #9 — Unaffected Control)',
      'Usage Run: RUN-MT-2026-1013K @ 2026-10-13T15:00:00Z',
      'Measurement: MEAS-9006 — Rockwell B Hardness = 60.4 HRB',
      'Status at Release: RELEASED',
      'Released At: 2026-10-13T18:30:00Z',
    ].join('\n') + '\n',
    delivery: {
      deliveryId: 'DEL-2026-406',
      recipients: ['quality@helios-metals.example'],
      channel: 'MOCK_PORTAL_PACKAGE',
      deliveredAt: '2026-10-13T18:35:00Z',
    },
  },
];

export const DEFAULT_CORRECTION_SPEC = {
  equipmentId: DEFAULT_CORRECTION_EQUIPMENT_ID,
  equipmentName: 'Instron 5969 Tensile Frame #4',
  correctedStatus: 'OUT_OF_TOLERANCE' as CalibrationStatus,
  windowStartUtc: DEFAULT_CORRECTION_WINDOW_START,
  windowEndUtc: DEFAULT_CORRECTION_WINDOW_END,
  reason:
    'External metrology reference check found load cell #4 out of +/-0.5% tolerance during Oct 12-15 window prior to Oct 16 re-zeroing.',
};
