import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';

const MAC_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function resolveExecutable(): string | undefined {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (override) return override;
  if (fs.existsSync(MAC_CHROME_PATH)) return MAC_CHROME_PATH;
  return undefined;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Could not bind free port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('Server health check timed out');
}

async function main(): Promise<void> {
  const root = process.cwd();
  const entry = path.join(root, 'dist', 'server', 'server', 'index.js');
  const shotsDir = path.join(root, 'docs', 'screenshots');
  fs.mkdirSync(shotsDir, { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scispot-shots-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const serverProc = spawn(process.execPath, [entry], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      DB_PATH: path.join(tmpDir, 'shots.db'),
      SIGNING_KEY_DIR: path.join(tmpDir, 'keys'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const executablePath = resolveExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  try {
    await waitForHealth(baseUrl);
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // 1. Jazz Release Simulator — signature blocked v2 state with 6 QA bypasses pinned first
    await page.getByTestId('btn-replay-v2').click();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="jazz-verdict-badge"]')?.textContent?.includes('BLOCKED')
    );
    await page.getByTestId('btn-promote-v2').click();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="jazz-feedback"]')?.textContent?.includes('BLOCKED')
    );
    await page.waitForTimeout(200);
    await page.screenshot({
      path: path.join(shotsDir, '01-jazz-release-simulator.png'),
      fullPage: true,
    });

    // 2. Scibot Change Plans — signature stale conflict on EQ-MT-103 (0/5 writes)
    await page.getByTestId('tab-scibot').click();
    await page.getByTestId('btn-propose-plan').click();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="scibot-plan-status"]')?.textContent?.includes('PROPOSED')
    );
    await page.getByTestId('btn-approve-plan').click();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="scibot-plan-status"]')?.textContent?.includes('APPROVED')
    );
    await page.getByTestId('btn-session-b-update').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="eq103-revision"]')?.textContent === 'rev 2'
    );
    await page.getByTestId('btn-execute-plan').click();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="scibot-plan-status"]')?.textContent?.includes('INVALIDATED_STALE')
    );
    await page.waitForTimeout(200);
    await page.screenshot({
      path: path.join(shotsDir, '02-scibot-change-plans.png'),
      fullPage: true,
    });

    // 3. Calibration Hold & Evidence Trail — correction applied + signed bundle verified & tamper-checked
    await page.getByTestId('tab-calibration').click();
    await page.getByTestId('btn-apply-correction').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="cal-holds-count"]')?.textContent === '2'
    );
    await page.getByTestId('btn-export-bundle').click();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="cal-verify-result"]')?.textContent?.includes('VALID')
    );
    await page.getByTestId('btn-tamper-bundle').click();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="cal-tamper-result"]')?.textContent?.includes('REJECTED')
    );
    await page.waitForTimeout(200);
    await page.screenshot({
      path: path.join(shotsDir, '03-calibration-hold-evidence.png'),
      fullPage: true,
    });

    console.log(`Captured fresh screenshots in ${shotsDir}`);
  } finally {
    await browser.close();
    if (serverProc.exitCode === null) {
      await new Promise<void>((resolve) => {
        serverProc.once('exit', () => resolve());
        serverProc.kill('SIGTERM');
        setTimeout(() => {
          if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
          resolve();
        }, 2000);
      });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
