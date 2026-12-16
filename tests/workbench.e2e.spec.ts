import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Could not acquire free port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Workbench server did not become healthy at ${baseUrl}`);
}

let tmpDir: string;
let serverProc: ChildProcess;
let baseUrl: string;

test.beforeAll(async () => {
  const entry = path.resolve(process.cwd(), 'dist', 'server', 'server', 'index.js');
  if (!fs.existsSync(entry)) {
    throw new Error(`Missing production build at ${entry}. Run "npm run build" first.`);
  }
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scispot-e2e-'));
  const port = await getFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  serverProc = spawn(process.execPath, [entry], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      DB_PATH: path.join(tmpDir, 'e2e.db'),
      SIGNING_KEY_DIR: path.join(tmpDir, 'keys'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForHealth(baseUrl);
});

test.afterAll(async () => {
  if (serverProc && serverProc.exitCode === null) {
    await new Promise<void>((resolve) => {
      serverProc.once('exit', () => resolve());
      serverProc.kill('SIGTERM');
      setTimeout(() => {
        if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
        resolve();
      }, 2500);
    });
  }
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function attachGuards(page: import('@playwright/test').Page) {
  const outbound: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('request', (req) => {
    const url = req.url();
    if (
      !url.startsWith('http://127.0.0.1') &&
      !url.startsWith('http://localhost') &&
      !url.startsWith('data:') &&
      !url.startsWith('blob:')
    ) {
      outbound.push(url);
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  return { outbound, consoleErrors, pageErrors };
}

test('Flow 1 (Lead): Jazz Release Simulator catches 6 QA bypasses, blocks v2, invalidates edited v3, and promotes clean v3 with zero side effects', async ({
  page,
}) => {
  const guards = attachGuards(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseUrl);
  await page.getByTestId('btn-reset-demo').click();

  await expect(page.getByTestId('prototype-label')).toContainText('Independent Scispot-inspired prototype');
  await expect(page.getByTestId('jazz-screen')).toBeVisible();
  await expect(page.getByTestId('jazz-active-version')).toHaveText('v1');

  // Replay v2 -> 6 silent QA bypasses pinned first
  await page.getByTestId('btn-replay-v2').click();
  await expect(page.getByTestId('jazz-verdict-badge')).toContainText('BLOCKED · 6 QA Bypasses');
  await expect(page.getByTestId('jazz-side-effects')).toContainText('+0 queue · 0 notices');
  await expect(page.getByTestId('jazz-row-REC-MT-001')).toContainText('QA_BYPASS');

  // Click second bypassed row to inspect its decision
  await page.getByTestId('jazz-row-REC-MT-002').click();
  await expect(page.getByTestId('jazz-row-inspector')).toContainText('REC-MT-002');
  await expect(page.getByTestId('jazz-row-inspector')).toContainText('R-CAL-OVERDUE');

  // Try activating v2 -> blocked, v1 stays active
  await page.getByTestId('btn-promote-v2').click();
  await expect(page.getByTestId('jazz-feedback')).toContainText('BLOCKED v2');
  await expect(page.getByTestId('jazz-active-version')).toHaveText('v1');

  // Replay v3 -> passes, then edit v3 after pass -> evidence becomes STALE & promotion blocked
  await page.getByTestId('btn-replay-v3').click();
  await expect(page.getByTestId('jazz-verdict-badge')).toContainText('PASSED · 0 QA Bypasses');

  await page.getByTestId('btn-edit-v3-after-pass').click();
  await expect(page.getByTestId('jazz-verdict-badge')).toContainText('STALE');
  await expect(page.getByTestId('jazz-stale-banner')).toBeVisible();

  await page.getByTestId('btn-promote-v3').click();
  await expect(page.getByTestId('jazz-feedback')).toContainText('STALE');
  await expect(page.getByTestId('jazz-active-version')).toHaveText('v1');

  // Restore clean v3 -> MUST STAY STALE until retested cleanly (even though restored content has same hash!)
  await page.getByTestId('btn-restore-v3').click();
  await expect(page.getByTestId('jazz-verdict-badge')).toContainText('STALE');
  await page.getByTestId('btn-promote-v3').click();
  await expect(page.getByTestId('jazz-feedback')).toContainText('STALE');
  await expect(page.getByTestId('jazz-active-version')).toHaveText('v1');

  // Fresh replay passes and activates v3 locally; once active, v3 edit button is locked & server rejects edits
  await page.getByTestId('btn-replay-v3').click();
  await expect(page.getByTestId('jazz-verdict-badge')).toContainText('PASSED · 0 QA Bypasses');

  await page.getByTestId('btn-promote-v3').click();
  await expect(page.getByTestId('jazz-active-version')).toHaveText('v3');
  await expect(page.getByTestId('btn-edit-v3-after-pass')).toBeDisabled();
  await expect(page.getByTestId('btn-edit-v3-after-pass')).toContainText('Immutable');
  await expect(page.getByTestId('jazz-side-effects')).toContainText('+0 queue · 0 notices');

  const activeEditStatus = await page.evaluate(async () => {
    const res = await fetch('/api/jazz/rules/rule_v3/edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxCalibrationAgeDays: 120 }),
    });
    return res.status;
  });
  expect(activeEditStatus).toBe(409);

  expect(guards.outbound).toEqual([]);
  expect(guards.pageErrors).toEqual([]);
});

test('Flow 2: Scibot Change Plans over local MCP rejects stale batch (even after value restore), blocks downgraded executor, commits 5/5 once, and dedupes lost-response retry', async ({
  page,
}) => {
  const guards = attachGuards(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseUrl);
  await page.getByTestId('btn-reset-demo').click();
  await page.getByTestId('tab-scibot').click();
  await expect(page.getByTestId('scibot-screen')).toBeVisible();

  // Propose plan_001 via MCP & approve via separate human review surface
  await page.getByTestId('btn-propose-plan').click();
  await expect(page.getByTestId('scibot-plan-status')).toContainText('plan_001 · PROPOSED');
  await page.getByTestId('btn-approve-plan').click();
  await expect(page.getByTestId('scibot-plan-status')).toContainText('plan_001 · APPROVED');

  // Session B edits EQ-MT-103 -> executing plan_001 via MCP aborts with 0/5 writes
  await page.getByTestId('btn-session-b-update').click();
  await expect(page.getByTestId('eq103-revision')).toHaveText('rev 2');
  await page.getByTestId('btn-execute-plan').click();
  await expect(page.getByTestId('scibot-plan-status')).toContainText('plan_001 · INVALIDATED_STALE');
  await expect(page.getByTestId('scibot-conflict-card')).toContainText('EQ-MT-103');
  await expect(page.getByTestId('scibot-committed-batches')).toHaveText('0');
  await expect(page.getByTestId('scibot-audit-count')).toHaveText('0');

  // Restore EQ-MT-103 previous field value (rev 2 -> 3) -> old approval remains permanently invalid
  await page.getByTestId('btn-session-b-restore').click();
  await expect(page.getByTestId('eq103-revision')).toHaveText('rev 3');
  await page.getByTestId('btn-execute-plan').click();
  await expect(page.getByTestId('scibot-exec-feedback')).toContainText('permanently invalidated');
  await expect(page.getByTestId('scibot-committed-batches')).toHaveText('0');

  // Propose fresh plan_002, approve, downgrade executor -> commit-time permission block (0/5 writes)
  await page.getByTestId('btn-propose-plan').click();
  await expect(page.getByTestId('scibot-plan-status')).toContainText('plan_002 · PROPOSED');
  await page.getByTestId('btn-approve-plan').click();
  await page.getByTestId('btn-toggle-executor-role').click();
  await expect(page.getByTestId('scibot-executor-role')).toHaveText('VIEWER');
  await page.getByTestId('btn-execute-plan').click();
  await expect(page.getByTestId('scibot-exec-feedback')).toContainText('permission check BLOCKED');
  await expect(page.getByTestId('scibot-committed-batches')).toHaveText('0');

  // Restore executor, commit 5/5 atomically, then simulate lost-response retry with same key
  await page.getByTestId('btn-toggle-executor-role').click();
  await expect(page.getByTestId('scibot-executor-role')).toHaveText('METROLOGY_EXECUTOR');
  await page.getByTestId('btn-execute-plan').click();
  await expect(page.getByTestId('scibot-plan-status')).toContainText('plan_002 · COMMITTED');
  await expect(page.getByTestId('scibot-committed-batches')).toHaveText('1');
  await expect(page.getByTestId('scibot-audit-count')).toHaveText('5');
  await expect(page.getByTestId('scibot-receipt-card')).toBeVisible();

  await page.getByTestId('btn-retry-idempotent').click();
  await expect(page.getByTestId('scibot-idempotent-badge')).toBeVisible();
  await expect(page.getByTestId('scibot-committed-batches')).toHaveText('1');
  await expect(page.getByTestId('scibot-audit-count')).toHaveText('5');

  expect(guards.outbound).toEqual([]);
  expect(guards.pageErrors).toEqual([]);
});

test('Flow 2B (Cross-Demo Calibration + Scibot): calibration correction on EQ-MT-104 invalidates approved MCP plan (0/5) while fresh plan commits once', async ({
  page,
}) => {
  const guards = attachGuards(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseUrl);
  await page.getByTestId('btn-reset-demo').click();

  // Propose & approve 5-row Scibot plan_001
  await page.getByTestId('tab-scibot').click();
  await page.getByTestId('btn-propose-plan').click();
  await expect(page.getByTestId('scibot-plan-status')).toContainText('plan_001 · PROPOSED');
  await page.getByTestId('btn-approve-plan').click();
  await expect(page.getByTestId('scibot-plan-status')).toContainText('plan_001 · APPROVED');

  // Switch to Calibration and apply late correction to EQ-MT-104 (advances shared revision)
  await page.getByTestId('tab-calibration').click();
  await page.getByTestId('btn-apply-correction').click();
  await expect(page.getByTestId('cal-holds-count')).toHaveText('2');

  // Switch back to Scibot -> EQ-MT-104 shows STALE CONFLICT; executing old plan_001 writes 0/5
  await page.getByTestId('tab-scibot').click();
  await expect(page.getByTestId('plan-item-EQ-MT-104')).toContainText('STALE CONFLICT');
  await page.getByTestId('btn-execute-plan').click();
  await expect(page.getByTestId('scibot-plan-status')).toContainText('plan_001 · INVALIDATED_STALE');
  await expect(page.getByTestId('scibot-conflict-card')).toContainText('EQ-MT-104');
  await expect(page.getByTestId('scibot-committed-batches')).toHaveText('0');

  // Propose fresh plan_002, approve, and commit once via MCP
  await page.getByTestId('btn-propose-plan').click();
  await expect(page.getByTestId('scibot-plan-status')).toContainText('plan_002 · PROPOSED');
  await page.getByTestId('btn-approve-plan').click();
  await page.getByTestId('btn-execute-plan').click();
  await expect(page.getByTestId('scibot-plan-status')).toContainText('plan_002 · COMMITTED');
  await expect(page.getByTestId('scibot-committed-batches')).toHaveText('1');
  await expect(page.getByTestId('scibot-audit-count')).toHaveText('5');

  expect(guards.outbound).toEqual([]);
  expect(guards.pageErrors).toEqual([]);
});

test('Flow 3: Calibration Hold & Evidence Trail holds affected drafts, plans released corrections byte-intact, protects controls, and proves Ed25519 tamper detection', async ({
  page,
}) => {
  const guards = attachGuards(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseUrl);
  await page.getByTestId('btn-reset-demo').click();
  await page.getByTestId('tab-calibration').click();
  await expect(page.getByTestId('calibration-screen')).toBeVisible();

  await page.getByTestId('btn-apply-correction').click();
  await expect(page.getByTestId('cal-holds-count')).toHaveText('2');
  await expect(page.getByTestId('cal-notices-count')).toHaveText('2');
  await expect(page.getByTestId('cal-bytes-intact')).toHaveText('4/4');
  await expect(page.getByTestId('cal-controls-untouched')).toHaveText('3/3');

  await expect(page.getByTestId('cal-status-RPT-MT-2026-403')).toHaveText('HOLD_CALIBRATION_REVIEW');
  await expect(page.getByTestId('cal-status-RPT-MT-2026-404')).toHaveText('HOLD_CALIBRATION_REVIEW');
  await expect(page.getByTestId('cal-status-RPT-MT-2026-398')).toHaveText('RELEASED');
  await expect(page.getByTestId('cal-status-RPT-MT-2026-405')).toHaveText('DRAFT');
  await expect(page.getByTestId('cal-notice-RPT-MT-2026-401')).toContainText(
    'intake@nordic-alloys.example'
  );

  // Reapply same correction -> zero duplicates
  await page.getByTestId('btn-reapply-correction').click();
  await expect(page.getByTestId('cal-holds-count')).toHaveText('2');
  await expect(page.getByTestId('cal-notices-count')).toHaveText('2');

  // Export signed evidence bundle, verify offline VALID, then tamper + recompute manifest REJECTED
  await page.getByTestId('btn-export-bundle').click();
  await expect(page.getByTestId('cal-verify-result')).toContainText('VALID');

  await page.getByTestId('btn-tamper-bundle').click();
  await expect(page.getByTestId('cal-tamper-result')).toContainText('REJECTED');
  await expect(page.getByTestId('cal-tamper-result')).toContainText('Ed25519 signature');

  expect(guards.outbound).toEqual([]);
  expect(guards.pageErrors).toEqual([]);
});

test('Responsive layouts (1440x900 & 390x844), visible keyboard focus, and Reset Demo work cleanly', async ({
  page,
}) => {
  const guards = attachGuards(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseUrl);

  // Verify keyboard focus outline visibility via Tab
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const focusOutline = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { tag: el.tagName, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth };
  });
  expect(focusOutline?.outlineStyle).toBe('solid');
  expect(focusOutline?.outlineWidth).toBe('2px');

  // Check horizontal overflow at both desktop and mobile across all 3 tabs
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    for (const tabId of ['tab-jazz', 'tab-scibot', 'tab-calibration'] as const) {
      await page.getByTestId(tabId).click();
      await page.waitForTimeout(80);
      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(
        metrics.scrollWidth,
        `${tabId} overflowed horizontally at ${viewport.width}x${viewport.height}`
      ).toBeLessThanOrEqual(metrics.innerWidth);
    }
  }

  // Verify Reset returns all three demos cleanly to initial state
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId('btn-reset-demo').click();
  await page.getByTestId('tab-jazz').click();
  await expect(page.getByTestId('jazz-active-version')).toHaveText('v1');
  await expect(page.getByTestId('jazz-verdict-badge')).toHaveText('Not Replayed');
  await page.getByTestId('tab-scibot').click();
  await expect(page.getByTestId('scibot-committed-batches')).toHaveText('0');
  await page.getByTestId('tab-calibration').click();
  await expect(page.getByTestId('cal-holds-count')).toHaveText('0');

  expect(guards.outbound).toEqual([]);
  expect(guards.consoleErrors).toEqual([]);
  expect(guards.pageErrors).toEqual([]);
});
