import type { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  executeChangePlan,
  getChangePlanById,
  listEquipmentRecords,
  proposeBoundedChangePlan,
} from '../server/scibotEngine.js';

export function createScibotMcpServer(db: DatabaseSync): McpServer {
  const server = new McpServer({
    name: 'scispot-labos-workbench-mcp',
    version: '0.1.0',
  });

  server.registerTool(
    'list_equipment_records',
    {
      title: 'List Synthetic Equipment Records',
      description:
        'Returns fictional materials-testing equipment metadata records and their current monotonic revision numbers from SQLite WAL.',
      inputSchema: {},
    },
    async () => {
      const records = listEquipmentRecords(db);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ count: records.length, equipment: records }, null, 2),
          },
        ],
      };
    }
  );

  server.registerTool(
    'propose_change_plan',
    {
      title: 'Propose Bounded 5-Record Change Plan',
      description:
        'Runs the deterministic local planner (no hosted LLM) to propose a bounded bulk metadata update to EQ-MT-101..EQ-MT-105 anchored to their exact live revisions. Approval must happen separately on the human review surface.',
      inputSchema: {
        title: z.string().optional().describe('Optional custom title for the proposed change plan'),
        proposedBy: z.string().optional().describe('Identifier of the proposing client/agent'),
        proposedVia: z.enum(['MCP_TOOL', 'UI_VIA_MCP']).optional(),
      },
    },
    async ({ title, proposedBy, proposedVia }) => {
      const { plan } = proposeBoundedChangePlan(db, {
        title,
        proposedBy: proposedBy ?? 'mcp-client-planner',
        proposedVia: proposedVia ?? 'MCP_TOOL',
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                planId: plan.planId,
                planHash: plan.planHash,
                status: plan.status,
                plannerMode: plan.plannerMode,
                itemCount: plan.items.length,
                items: plan.items.map((it) => ({
                  equipmentId: it.equipmentId,
                  expectedRevision: it.expectedRevision,
                  before: it.before,
                  after: it.after,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'get_change_plan',
    {
      title: 'Inspect Change Plan',
      description:
        'Returns full row diffs, expected vs. current revisions, reviewer decision, conflicts, and commit receipt for a change plan.',
      inputSchema: {
        planId: z.string().min(1).describe('Change plan ID, e.g. plan_001'),
      },
    },
    async ({ planId }) => {
      const plan = getChangePlanById(db, planId);
      if (!plan) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: false, error: `Change plan not found: ${planId}` }),
            },
          ],
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(plan, null, 2),
          },
        ],
      };
    }
  );

  server.registerTool(
    'execute_change_plan',
    {
      title: 'Execute Approved Change Plan Atomically',
      description:
        'Commits an approved 5-record change plan in one SQLite WAL transaction with per-row monotonic revision checks, commit-time permission recheck, and lost-response idempotency.',
      inputSchema: {
        planId: z.string().min(1).describe('Approved plan ID to execute'),
        executorUserId: z
          .string()
          .min(1)
          .describe('Workspace user ID executing the plan (e.g. usr_alex_exec)'),
        idempotencyKey: z
          .string()
          .min(1)
          .describe('Caller-supplied idempotency key for safe retry on lost response'),
        sourceChannel: z.enum(['MCP_TOOL', 'UI_VIA_MCP']).optional(),
      },
    },
    async ({ planId, executorUserId, idempotencyKey, sourceChannel }) => {
      const res = executeChangePlan(db, {
        planId,
        executorUserId,
        idempotencyKey,
        sourceChannel: sourceChannel ?? 'MCP_TOOL',
      });
      return {
        isError: !res.ok,
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: res.ok,
                httpStatus: res.httpStatus,
                outcome: res.outcome,
                writtenCount: res.writtenCount,
                idempotentReplay: res.idempotentReplay,
                detail: res.detail,
                conflicts: res.conflicts,
                receipt: res.receipt,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  return server;
}

export async function callLocalMcpTool<T = unknown>(
  mcpUrl: string,
  toolName: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; payload: T }> {
  const client = new Client({
    name: 'scispot-workbench-loopback-mcp-client',
    version: '0.1.0',
  });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl));
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: toolName, arguments: args });
    const contentList = Array.isArray(result.content) ? result.content : [];
    const firstText = contentList.find(
      (c): c is { type: 'text'; text: string } =>
        typeof c === 'object' && c !== null && 'type' in c && c.type === 'text' && 'text' in c
    );
    const parsed = firstText ? (JSON.parse(firstText.text) as T) : ({} as T);
    return {
      isError: Boolean(result.isError),
      payload: parsed,
    };
  } finally {
    await client.close();
  }
}
