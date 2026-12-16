import fs from 'node:fs';
import path from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type Express, type Request, type Response } from 'express';
import { callLocalMcpTool, createScibotMcpServer } from '../mcp/server.js';
import type { CalibrationStatus, JazzRuleSpec, UserRole } from '../shared/types.js';
import {
  exportSignedEvidenceBundle,
  getCalibrationState,
  recordCalibrationCorrection,
  runTamperAndRehashVerification,
  verifyBundleById,
} from './calibrationEngine.js';
import { resetDatabase, type RuntimeContext } from './db.js';
import {
  editJazzRule,
  getJazzState,
  promoteJazzRule,
  restoreJazzRule,
  runJazzReplay,
} from './jazzEngine.js';
import {
  getScibotState,
  mutateEquipmentInSecondSession,
  reviewChangePlan,
  setWorkspaceUserRole,
  type ExecuteChangePlanResult,
} from './scibotEngine.js';

function getErrorStatus(err: unknown): number {
  if (err && typeof err === 'object' && 'statusCode' in err) {
    const code = (err as { statusCode?: number }).statusCode;
    if (typeof code === 'number' && code >= 400 && code < 600) return code;
  }
  return 500;
}

export function createApp(ctx: RuntimeContext, getBaseUrl: () => string): Express {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Health
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      dbPath: ctx.dbPath,
      mcpEndpoint: `${getBaseUrl()}/mcp`,
      trustedPublicKeyFingerprint: ctx.signingKeys.publicKeyFingerprint,
    });
  });

  // Real Local MCP Server (Streamable HTTP JSON-RPC endpoint)
  app.post('/mcp', async (req: Request, res: Response) => {
    const mcpServer = createScibotMcpServer(ctx.db);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'Internal MCP error',
          },
          id: null,
        });
      }
    }
  });

  // Reset all 3 demos cleanly to deterministic seed
  app.post('/api/reset', (_req: Request, res: Response) => {
    try {
      resetDatabase(ctx);
      res.json({
        ok: true,
        jazz: getJazzState(ctx.db),
        scibot: getScibotState(ctx.db, `${getBaseUrl()}/mcp`),
        calibration: getCalibrationState(ctx),
      });
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // =========================================================================
  // Demo 1: Jazz Release Simulator
  // =========================================================================
  app.get('/api/jazz/state', (_req: Request, res: Response) => {
    try {
      res.json(getJazzState(ctx.db));
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jazz/replay', (req: Request, res: Response) => {
    try {
      const candidateRuleId = String(req.body?.candidateRuleId ?? '').trim();
      if (!candidateRuleId) {
        res.status(400).json({ error: 'candidateRuleId is required.' });
        return;
      }
      const result = runJazzReplay(ctx.db, candidateRuleId);
      res.json(result);
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jazz/rules/:ruleId/edit', (req: Request, res: Response) => {
    try {
      const ruleId = String(req.params.ruleId);
      const patch = (req.body ?? {}) as Partial<JazzRuleSpec>;
      const result = editJazzRule(ctx.db, ruleId, patch);
      res.json(result);
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jazz/rules/:ruleId/restore', (req: Request, res: Response) => {
    try {
      const ruleId = String(req.params.ruleId);
      const result = restoreJazzRule(ctx.db, ruleId);
      res.json(result);
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jazz/promote', (req: Request, res: Response) => {
    try {
      const candidateRuleId = String(req.body?.candidateRuleId ?? '').trim();
      if (!candidateRuleId) {
        res.status(400).json({ error: 'candidateRuleId is required.' });
        return;
      }
      const result = promoteJazzRule(ctx.db, candidateRuleId);
      res.status(result.httpStatus).json(result);
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // =========================================================================
  // Demo 2: Scibot Change Plans (Real Local MCP + Separate Human Review Surface)
  // =========================================================================
  app.get('/api/scibot/state', (_req: Request, res: Response) => {
    try {
      res.json(getScibotState(ctx.db, `${getBaseUrl()}/mcp`));
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Browser triggers proposal through the real local MCP HTTP endpoint!
  app.post('/api/scibot/plans/propose-via-mcp', async (req: Request, res: Response) => {
    try {
      const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
      const mcpResult = await callLocalMcpTool<{ planId: string }>(
        `${getBaseUrl()}/mcp`,
        'propose_change_plan',
        {
          ...(title ? { title } : {}),
          proposedBy: 'scibot-deterministic-planner',
          proposedVia: 'UI_VIA_MCP',
        }
      );
      if (mcpResult.isError) {
        res.status(400).json({ error: 'MCP propose_change_plan returned an error', mcpResult });
        return;
      }
      const state = getScibotState(ctx.db, `${getBaseUrl()}/mcp`);
      const plan = state.plans.find((p) => p.planId === mcpResult.payload.planId) ?? state.plans[0];
      res.json({ plan, mcpResponse: mcpResult.payload, state });
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Separate human review decision surface (intentionally NOT exposed as an MCP tool)
  app.post('/api/scibot/plans/:planId/review', (req: Request, res: Response) => {
    try {
      const planId = String(req.params.planId);
      const reviewerUserId = String(req.body?.reviewerUserId ?? 'usr_elena_qa');
      const decision = req.body?.decision === 'REJECTED' ? 'REJECTED' : 'APPROVED';
      const comment = typeof req.body?.comment === 'string' ? req.body.comment : undefined;
      const result = reviewChangePlan(ctx.db, { planId, reviewerUserId, decision, comment });
      res.json({
        plan: result.plan,
        state: getScibotState(ctx.db, `${getBaseUrl()}/mcp`),
      });
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Second local session mutation on record 3 (EQ-MT-103)
  app.post('/api/scibot/session-b/mutate', (req: Request, res: Response) => {
    try {
      const equipmentId =
        typeof req.body?.equipmentId === 'string' ? req.body.equipmentId : 'EQ-MT-103';
      const action =
        req.body?.action === 'restore_previous_value' ? 'restore_previous_value' : 'update';
      const result = mutateEquipmentInSecondSession(ctx.db, { equipmentId, action });
      res.json({
        equipment: result.equipment,
        state: getScibotState(ctx.db, `${getBaseUrl()}/mcp`),
      });
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Workspace role admin control (downgrade/restore executor after approval)
  app.post('/api/scibot/users/:userId/role', (req: Request, res: Response) => {
    try {
      const userId = String(req.params.userId);
      const role = req.body?.role as UserRole;
      if (role !== 'QA_LEAD' && role !== 'METROLOGY_EXECUTOR' && role !== 'VIEWER') {
        res.status(400).json({ error: `Invalid role: ${String(role)}` });
        return;
      }
      const result = setWorkspaceUserRole(ctx.db, userId, role);
      res.json({
        user: result.user,
        state: getScibotState(ctx.db, `${getBaseUrl()}/mcp`),
      });
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Browser triggers plan execution through the real local MCP HTTP endpoint!
  app.post('/api/scibot/plans/:planId/execute-via-mcp', async (req: Request, res: Response) => {
    try {
      const planId = String(req.params.planId);
      const executorUserId = String(req.body?.executorUserId ?? 'usr_alex_exec');
      const idempotencyKey = String(req.body?.idempotencyKey ?? '').trim();
      if (!idempotencyKey) {
        res.status(400).json({ error: 'idempotencyKey is required.' });
        return;
      }
      const mcpResult = await callLocalMcpTool<Omit<ExecuteChangePlanResult, 'state'>>(
        `${getBaseUrl()}/mcp`,
        'execute_change_plan',
        {
          planId,
          executorUserId,
          idempotencyKey,
          sourceChannel: 'UI_VIA_MCP',
        }
      );
      const state = getScibotState(ctx.db, `${getBaseUrl()}/mcp`);
      const status = mcpResult.payload.httpStatus ?? (mcpResult.isError ? 409 : 200);
      res.status(status).json({
        ...mcpResult.payload,
        state,
      });
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // =========================================================================
  // Demo 3: Calibration Hold & Evidence Trail
  // =========================================================================
  app.get('/api/calibration/state', (_req: Request, res: Response) => {
    try {
      res.json(getCalibrationState(ctx));
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/calibration/corrections', (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        equipmentId?: string;
        correctedStatus?: CalibrationStatus;
        windowStartUtc?: string;
        windowEndUtc?: string;
        reason?: string;
        recordedBy?: string;
      };
      const result = recordCalibrationCorrection(ctx, body);
      res.json(result);
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/calibration/export-bundle', (req: Request, res: Response) => {
    try {
      const correctionId =
        typeof req.body?.correctionId === 'string' ? req.body.correctionId : undefined;
      const result = exportSignedEvidenceBundle(ctx, correctionId);
      res.json(result);
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/calibration/bundles/:bundleId/verify', (req: Request, res: Response) => {
    try {
      const bundleId = String(req.params.bundleId);
      const result = verifyBundleById(ctx, bundleId);
      res.json(result);
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/calibration/bundles/:bundleId/tamper-check', (req: Request, res: Response) => {
    try {
      const bundleId = String(req.params.bundleId);
      const result = runTamperAndRehashVerification(ctx, bundleId);
      res.json(result);
    } catch (err) {
      res.status(getErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Read-only serving of synthetic released report files so reviewers can inspect original bytes
  app.get('/reports/:fileName', (req: Request, res: Response) => {
    const safeName = path.basename(String(req.params.fileName));
    const absPath = path.join(ctx.releasedReportsDir, safeName);
    if (!fs.existsSync(absPath)) {
      res.status(404).type('text/plain').send('Report file not found');
      return;
    }
    res.type('text/plain; charset=utf-8').send(fs.readFileSync(absPath, 'utf8'));
  });

  // Serve built Vite client in production
  const clientDistDir = path.resolve(process.cwd(), 'dist', 'client');
  if (fs.existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.get(/^(?!\/api\/|\/mcp|\/reports\/).*/, (_req: Request, res: Response) => {
      res.sendFile(path.join(clientDistDir, 'index.html'));
    });
  }

  return app;
}
