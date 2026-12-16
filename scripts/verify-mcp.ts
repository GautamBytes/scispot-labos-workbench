import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startWorkbenchServer } from '../src/server/index.js';

function parseToolJson<T>(result: Awaited<ReturnType<Client['callTool']>>): {
  isError: boolean;
  data: T;
} {
  const list = Array.isArray(result.content) ? result.content : [];
  const textEntry = list.find(
    (c): c is { type: 'text'; text: string } =>
      typeof c === 'object' && c !== null && 'type' in c && c.type === 'text' && 'text' in c
  );
  assert.ok(textEntry, 'Expected JSON text content from MCP tool call');
  return {
    isError: Boolean(result.isError),
    data: JSON.parse(textEntry.text) as T,
  };
}

async function httpPost(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function main(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scispot-mcp-verify-'));
  const dbPath = path.join(tmpDir, 'mcp-verify.db');
  const keyDir = path.join(tmpDir, 'keys');

  const srv = await startWorkbenchServer({ port: 0, dbPath, signingKeyDir: keyDir });
  const httpClient = new Client({ name: 'separate-mcp-http-verifier', version: '0.1.0' });
  const httpTransport = new StreamableHTTPClientTransport(new URL(srv.mcpUrl));

  try {
    await httpClient.connect(httpTransport);

    // 1. Verify MCP tool catalog (and confirm approval is NOT exposed on MCP)
    const toolList = await httpClient.listTools();
    const toolNames = toolList.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'execute_change_plan',
      'get_change_plan',
      'list_equipment_records',
      'propose_change_plan',
    ]);
    console.log('PASS [HTTP MCP] Tool catalog verified (4 tools; approval cleanly separated from MCP)');

    // 2. Propose plan_001 via MCP, approve via separate human review surface
    const prop1 = parseToolJson<{ planId: string; itemCount: number; status: string }>(
      await httpClient.callTool({ name: 'propose_change_plan', arguments: { proposedBy: 'external-mcp-verifier' } })
    );
    assert.equal(prop1.isError, false);
    assert.equal(prop1.data.planId, 'plan_001');
    assert.equal(prop1.data.itemCount, 5);

    const rev1 = await httpPost(`${srv.baseUrl}/api/scibot/plans/plan_001/review`, {
      reviewerUserId: 'usr_elena_qa',
      decision: 'APPROVED',
    });
    assert.equal(rev1.status, 200);

    // 3. Mutate EQ-MT-103 via second local session -> execute plan_001 via MCP must abort 0/5
    await httpPost(`${srv.baseUrl}/api/scibot/session-b/mutate`, {
      equipmentId: 'EQ-MT-103',
      action: 'update',
    });
    const stale1 = parseToolJson<{
      ok: boolean;
      outcome: string;
      writtenCount: number;
      conflicts: Array<{ equipmentId: string; expectedRevision: number; actualRevision: number }>;
    }>(
      await httpClient.callTool({
        name: 'execute_change_plan',
        arguments: {
          planId: 'plan_001',
          executorUserId: 'usr_alex_exec',
          idempotencyKey: 'verify-stale-001',
        },
      })
    );
    assert.equal(stale1.isError, true);
    assert.equal(stale1.data.outcome, 'ABORTED_STALE');
    assert.equal(stale1.data.writtenCount, 0);
    assert.equal(stale1.data.conflicts[0]?.equipmentId, 'EQ-MT-103');

    // 4. Restore EQ-MT-103 previous field value (rev advances to 3) -> old approval stays invalid
    await httpPost(`${srv.baseUrl}/api/scibot/session-b/mutate`, {
      equipmentId: 'EQ-MT-103',
      action: 'restore_previous_value',
    });
    const stale2 = parseToolJson<{ outcome: string; writtenCount: number }>(
      await httpClient.callTool({
        name: 'execute_change_plan',
        arguments: {
          planId: 'plan_001',
          executorUserId: 'usr_alex_exec',
          idempotencyKey: 'verify-stale-002',
        },
      })
    );
    assert.equal(stale2.isError, true);
    assert.equal(stale2.data.outcome, 'ABORTED_STALE');
    assert.equal(stale2.data.writtenCount, 0);
    console.log('PASS [HTTP MCP] Stale batch aborted 0/5 on EQ-MT-103 and stayed invalid after value restore');

    // 5. Fresh plan_002 -> approve -> downgrade executor -> blocked 0/5 -> restore -> commit 5/5 -> lost-response idempotent retry
    const prop2 = parseToolJson<{ planId: string }>(
      await httpClient.callTool({ name: 'propose_change_plan', arguments: { proposedBy: 'external-mcp-verifier' } })
    );
    assert.equal(prop2.data.planId, 'plan_002');
    await httpPost(`${srv.baseUrl}/api/scibot/plans/plan_002/review`, {
      reviewerUserId: 'usr_elena_qa',
      decision: 'APPROVED',
    });

    await httpPost(`${srv.baseUrl}/api/scibot/users/usr_alex_exec/role`, { role: 'VIEWER' });
    const permBlock = parseToolJson<{ outcome: string; writtenCount: number; httpStatus: number }>(
      await httpClient.callTool({
        name: 'execute_change_plan',
        arguments: {
          planId: 'plan_002',
          executorUserId: 'usr_alex_exec',
          idempotencyKey: 'verify-perm-001',
        },
      })
    );
    assert.equal(permBlock.isError, true);
    assert.equal(permBlock.data.outcome, 'BLOCKED_PERMISSION');
    assert.equal(permBlock.data.httpStatus, 403);
    assert.equal(permBlock.data.writtenCount, 0);
    console.log('PASS [HTTP MCP] Commit-time permission downgrade blocked batch with 0/5 writes');

    await httpPost(`${srv.baseUrl}/api/scibot/users/usr_alex_exec/role`, {
      role: 'METROLOGY_EXECUTOR',
    });
    const commit1 = parseToolJson<{
      ok: boolean;
      outcome: string;
      writtenCount: number;
      receipt: { batchId: string; appliedCount: number; auditEntryCount: number };
    }>(
      await httpClient.callTool({
        name: 'execute_change_plan',
        arguments: {
          planId: 'plan_002',
          executorUserId: 'usr_alex_exec',
          idempotencyKey: 'verify-commit-002',
        },
      })
    );
    assert.equal(commit1.isError, false);
    assert.equal(commit1.data.outcome, 'COMMITTED');
    assert.equal(commit1.data.writtenCount, 5);

    const retry1 = parseToolJson<{
      ok: boolean;
      outcome: string;
      writtenCount: number;
      idempotentReplay: boolean;
      receipt: { batchId: string };
    }>(
      await httpClient.callTool({
        name: 'execute_change_plan',
        arguments: {
          planId: 'plan_002',
          executorUserId: 'usr_alex_exec',
          idempotencyKey: 'verify-commit-002',
        },
      })
    );
    assert.equal(retry1.isError, false);
    assert.equal(retry1.data.outcome, 'IDEMPOTENT_REPLAY');
    assert.equal(retry1.data.idempotentReplay, true);
    assert.equal(retry1.data.writtenCount, 0);
    assert.equal(retry1.data.receipt.batchId, commit1.data.receipt.batchId);

    // Cross-check SQLite directly
    const batchCount = (
      srv.ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM scibot_committed_batches`).get() as {
        cnt: number;
      }
    ).cnt;
    const auditCount = (
      srv.ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM scibot_audit_log`).get() as { cnt: number }
    ).cnt;
    assert.equal(batchCount, 1);
    assert.equal(auditCount, 5);
    console.log(
      `PASS [HTTP MCP + SQLite] Atomic 5/5 commit + lost-response idempotent retry verified (${batchCount} batch, ${auditCount} audit rows)`
    );

    // 6. Also verify separate stdio MCP transport against the SAME SQLite WAL database (if built)
    const stdioEntry = path.resolve(process.cwd(), 'dist', 'server', 'mcp', 'stdio.js');
    if (fs.existsSync(stdioEntry)) {
      const stdioClient = new Client({ name: 'separate-mcp-stdio-verifier', version: '0.1.0' });
      const stdioTransport = new StdioClientTransport({
        command: process.execPath,
        args: [stdioEntry],
        env: {
          ...process.env,
          DB_PATH: dbPath,
          SIGNING_KEY_DIR: keyDir,
        },
      });
      await stdioClient.connect(stdioTransport);
      try {
        const listed = parseToolJson<{
          count: number;
          equipment: Array<{ equipmentId: string; ownerTeam: string; revision: number }>;
        }>(await stdioClient.callTool({ name: 'list_equipment_records', arguments: {} }));
        assert.equal(listed.isError, false);
        assert.equal(listed.data.count, 6);
        assert.equal(
          listed.data.equipment.find((e) => e.equipmentId === 'EQ-MT-103')?.ownerTeam,
          'Metrology & Calibration Ops'
        );

        // Re-verify idempotent replay over stdio too!
        const stdioReplay = parseToolJson<{
          outcome: string;
          idempotentReplay: boolean;
          receipt: { batchId: string };
        }>(
          await stdioClient.callTool({
            name: 'execute_change_plan',
            arguments: {
              planId: 'plan_002',
              executorUserId: 'usr_alex_exec',
              idempotencyKey: 'verify-commit-002',
            },
          })
        );
        assert.equal(stdioReplay.isError, false);
        assert.equal(stdioReplay.data.outcome, 'IDEMPOTENT_REPLAY');
        assert.equal(stdioReplay.data.receipt.batchId, commit1.data.receipt.batchId);
        console.log('PASS [STDIO MCP] Separate stdio MCP client verified live SQLite state and idempotent replay');

        // 7. Cross-demo check: reset DB, approve 5-row plan, apply Calibration correction to EQ-MT-104,
        //    prove old plan commits 0/5 via HTTP MCP and fresh approved plan commits once via STDIO MCP!
        const resetRes = await httpPost(`${srv.baseUrl}/api/reset`, {});
        assert.equal(resetRes.status, 200);

        const crossProp1 = parseToolJson<{ planId: string }>(
          await httpClient.callTool({
            name: 'propose_change_plan',
            arguments: { proposedBy: 'external-mcp-cross-demo' },
          })
        );
        assert.equal(crossProp1.data.planId, 'plan_001');
        assert.equal(
          (
            await httpPost(`${srv.baseUrl}/api/scibot/plans/plan_001/review`, {
              reviewerUserId: 'usr_elena_qa',
              decision: 'APPROVED',
            })
          ).status,
          200
        );

        // Apply seeded Calibration correction on EQ-MT-104 (advances revision 1 -> 2 atomically)
        const calCorr = await httpPost(`${srv.baseUrl}/api/calibration/corrections`, {});
        assert.equal(calCorr.status, 200);

        const crossAbort = parseToolJson<{
          ok: boolean;
          outcome: string;
          writtenCount: number;
          conflicts: Array<{ equipmentId: string; expectedRevision: number; actualRevision: number }>;
        }>(
          await httpClient.callTool({
            name: 'execute_change_plan',
            arguments: {
              planId: 'plan_001',
              executorUserId: 'usr_alex_exec',
              idempotencyKey: 'verify-cross-cal-old',
            },
          })
        );
        assert.equal(crossAbort.isError, true);
        assert.equal(crossAbort.data.outcome, 'ABORTED_STALE');
        assert.equal(crossAbort.data.writtenCount, 0);
        assert.equal(crossAbort.data.conflicts[0]?.equipmentId, 'EQ-MT-104');

        const crossProp2 = parseToolJson<{ planId: string }>(
          await stdioClient.callTool({
            name: 'propose_change_plan',
            arguments: { proposedBy: 'external-stdio-cross-demo' },
          })
        );
        assert.equal(crossProp2.data.planId, 'plan_002');
        assert.equal(
          (
            await httpPost(`${srv.baseUrl}/api/scibot/plans/plan_002/review`, {
              reviewerUserId: 'usr_elena_qa',
              decision: 'APPROVED',
            })
          ).status,
          200
        );

        const crossCommit = parseToolJson<{
          ok: boolean;
          outcome: string;
          writtenCount: number;
          receipt: { batchId: string; appliedCount: number };
        }>(
          await stdioClient.callTool({
            name: 'execute_change_plan',
            arguments: {
              planId: 'plan_002',
              executorUserId: 'usr_alex_exec',
              idempotencyKey: 'verify-cross-cal-fresh',
            },
          })
        );
        assert.equal(crossCommit.isError, false);
        assert.equal(crossCommit.data.outcome, 'COMMITTED');
        assert.equal(crossCommit.data.writtenCount, 5);
        assert.equal(
          (
            srv.ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM scibot_committed_batches`).get() as {
              cnt: number;
            }
          ).cnt,
          1
        );
        console.log(
          'PASS [HTTP + STDIO MCP] Calibration correction on EQ-MT-104 rejected old plan (0/5) and fresh approved plan committed once (5/5)'
        );
      } finally {
        await stdioClient.close();
      }
    }
  } finally {
    await httpClient.close();
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('MCP verification failed:', err);
  process.exit(1);
});
