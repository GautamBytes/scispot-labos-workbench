import type {
  CalibrationStateResponse,
  ChangePlanConflict,
  ChangePlanExecutionAttempt,
  ChangePlanRecord,
  CommittedBatchReceipt,
  EvidenceBundleRecord,
  JazzPromotionEvent,
  JazzReplayRecord,
  JazzRuleSpec,
  JazzStateResponse,
  OfflineVerifyResult,
  ScibotStateResponse,
  UserRole,
} from '../shared/types';

export interface ApiError extends Error {
  status?: number;
  body?: Record<string, unknown>;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { error: text };
  }
  if (!res.ok) {
    const err: ApiError = new Error(
      typeof parsed.detail === 'string'
        ? parsed.detail
        : typeof parsed.error === 'string'
          ? parsed.error
          : `Request failed with HTTP ${res.status}`
    );
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  return parsed as unknown as T;
}

export interface ExecutePlanResponse {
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

export interface TamperCheckResponse {
  bundleId: string;
  tamperedFile: string;
  manifestRehashed: boolean;
  rehashedManifestSha256: string;
  originalVerification: OfflineVerifyResult;
  tamperedVerification: OfflineVerifyResult;
}

export const api = {
  resetAll: () =>
    requestJson<{
      ok: boolean;
      jazz: JazzStateResponse;
      scibot: ScibotStateResponse;
      calibration: CalibrationStateResponse;
    }>('/api/reset', { method: 'POST', body: '{}' }),

  // Demo 1: Jazz Release Simulator
  getJazzState: () => requestJson<JazzStateResponse>('/api/jazz/state'),
  runJazzReplay: (candidateRuleId: string) =>
    requestJson<{ replay: JazzReplayRecord; state: JazzStateResponse }>('/api/jazz/replay', {
      method: 'POST',
      body: JSON.stringify({ candidateRuleId }),
    }),
  editJazzRule: (ruleId: string, patch: Partial<JazzRuleSpec>) =>
    requestJson<{ state: JazzStateResponse }>(`/api/jazz/rules/${encodeURIComponent(ruleId)}/edit`, {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  restoreJazzRule: (ruleId: string) =>
    requestJson<{ state: JazzStateResponse }>(
      `/api/jazz/rules/${encodeURIComponent(ruleId)}/restore`,
      { method: 'POST', body: '{}' }
    ),
  promoteJazzRule: (candidateRuleId: string) =>
    requestJson<{
      promoted: boolean;
      httpStatus: number;
      outcome: JazzPromotionEvent['outcome'];
      detail: string;
      state: JazzStateResponse;
    }>('/api/jazz/promote', {
      method: 'POST',
      body: JSON.stringify({ candidateRuleId }),
    }),

  // Demo 2: Scibot Change Plans (Real Local MCP)
  getScibotState: () => requestJson<ScibotStateResponse>('/api/scibot/state'),
  proposePlanViaMcp: (title?: string) =>
    requestJson<{ plan: ChangePlanRecord; state: ScibotStateResponse }>(
      '/api/scibot/plans/propose-via-mcp',
      {
        method: 'POST',
        body: JSON.stringify(title ? { title } : {}),
      }
    ),
  reviewPlan: (planId: string, decision: 'APPROVED' | 'REJECTED', comment?: string) =>
    requestJson<{ plan: ChangePlanRecord; state: ScibotStateResponse }>(
      `/api/scibot/plans/${encodeURIComponent(planId)}/review`,
      {
        method: 'POST',
        body: JSON.stringify({ reviewerUserId: 'usr_elena_qa', decision, comment }),
      }
    ),
  mutateSessionB: (action: 'update' | 'restore_previous_value', equipmentId = 'EQ-MT-103') =>
    requestJson<{ state: ScibotStateResponse }>('/api/scibot/session-b/mutate', {
      method: 'POST',
      body: JSON.stringify({ equipmentId, action }),
    }),
  setUserRole: (userId: string, role: UserRole) =>
    requestJson<{ state: ScibotStateResponse }>(
      `/api/scibot/users/${encodeURIComponent(userId)}/role`,
      {
        method: 'POST',
        body: JSON.stringify({ role }),
      }
    ),
  executePlanViaMcp: (planId: string, executorUserId: string, idempotencyKey: string) =>
    requestJson<ExecutePlanResponse>(
      `/api/scibot/plans/${encodeURIComponent(planId)}/execute-via-mcp`,
      {
        method: 'POST',
        body: JSON.stringify({ executorUserId, idempotencyKey }),
      }
    ),

  // Demo 3: Calibration Hold & Evidence Trail
  getCalibrationState: () => requestJson<CalibrationStateResponse>('/api/calibration/state'),
  applyCalibrationCorrection: () =>
    requestJson<{
      deduplicated: boolean;
      affectedDraftCount: number;
      affectedReleasedCount: number;
      state: CalibrationStateResponse;
    }>('/api/calibration/corrections', {
      method: 'POST',
      body: '{}',
    }),
  exportEvidenceBundle: (correctionId?: string) =>
    requestJson<{
      bundle: EvidenceBundleRecord;
      verification: OfflineVerifyResult;
      state: CalibrationStateResponse;
    }>('/api/calibration/export-bundle', {
      method: 'POST',
      body: JSON.stringify(correctionId ? { correctionId } : {}),
    }),
  verifyBundle: (bundleId: string) =>
    requestJson<{ bundle: EvidenceBundleRecord; verification: OfflineVerifyResult }>(
      `/api/calibration/bundles/${encodeURIComponent(bundleId)}/verify`,
      { method: 'POST', body: '{}' }
    ),
  runTamperCheck: (bundleId: string) =>
    requestJson<TamperCheckResponse>(
      `/api/calibration/bundles/${encodeURIComponent(bundleId)}/tamper-check`,
      { method: 'POST', body: '{}' }
    ),
};
