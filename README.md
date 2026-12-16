# Scispot-Inspired LabOS Workbench

[Watch the 2:22 demo](https://drive.google.com/file/d/1FyqPULenZaFG_ad-MYgahsQP7ZcIitjD/view)

An **independent Scispot-inspired prototype** built strictly locally around one fictional materials-testing workspace (**Apex Materials Testing Lab (Synthetic)**) using TypeScript, React, Express, SQLite WAL, a real local Model Context Protocol (MCP) server, and offline Ed25519 evidence signing.

> **Independent prototype & local-only notice**: All equipment records, calibration statuses, runs, measurements, reports, users, and delivery recipients are fictional and synthetic. Services bind strictly to `127.0.0.1` backed by local SQLite WAL storage. No live APIs, hosted models, real lab data, physical equipment commands, telemetry, or real notifications are used.

---

## Three Workflows (Nav & Demo Order)

### 1. Jazz Release Simulator *(Lead Demo)*
- Evaluates active rule **`v1`** and candidate rule **`v2`** (plus corrected **`v3`**) dynamically against the exact same **24 frozen synthetic materials-testing records** (`mt-fixture-2026.10-v1`).
- **`v2`** is syntactically valid, passes 18 of 24 records unchanged, and causes **exactly 6 `OVERDUE_PENDING_RECAL` records to silently bypass mandatory `QA_REVIEW`** (`QA_BYPASS` rows are pinned at the top with a per-row decision & rule inspector).
- Blocks **`v2`** from activating (`v1` remains active), guarantees **0 live review-queue writes and 0 mock notifications** during replay, and pins passing replay evidence to the exact `(candidate_rule_hash, baseline_rule_hash, fixture_version, fixture_hash)`.
- Editing **`v3`** after it passes immediately marks its replay **`STALE`** and blocks promotion until retested cleanly.

### 2. Scibot Change Plans *(Real Local MCP)*
- Runs a real local MCP server (`@modelcontextprotocol/sdk` over Streamable HTTP at `POST /mcp` and standalone stdio at `dist/server/mcp/stdio.js`) exercised by both the UI and a separate MCP client verifier.
- Uses an explicitly labeled **deterministic local planner** (no hosted LLM) to propose a bounded 5-row metadata update (`EQ-MT-101..EQ-MT-105`). Human approval is kept on a separate review surface (`Dr. Elena Vance · QA_LEAD`, intentionally excluded from MCP tools).
- Enforces inside a single SQLite `BEGIN IMMEDIATE` transaction:
  - **Stale-batch rejection**: Updating record #3 (`EQ-MT-103`) in a second local session aborts execution with **`0/5` rows written**, names `EQ-MT-103`, and permanently invalidates the old approval — even if `EQ-MT-103`'s field value is later restored, because revisions are strictly monotonic.
  - **Commit-time permission recheck**: Downgrading executor `Alex Rivera` to `VIEWER` after approval blocks the entire batch (`HTTP 403`, **`0/5` rows written**).
  - **Atomic commit & lost-response idempotency**: Re-approving a fresh plan commits all 5 rows + 5 audit entries in one transaction; retrying the same execution with the same `idempotency_key` returns the exact original commit receipt with strictly **1 committed batch and 5 audit entries**.

### 3. Calibration Hold & Evidence Trail *(Post-Release Correction)*
- Records a late calibration correction for **`EQ-MT-104`** (`OUT_OF_TOLERANCE`) over bounded UTC window **`2026-10-12T00:00:00Z → 2026-10-15T23:59:59Z`**.
- Traces `Equipment → Usage Runs → Measurements → Reports` with exact dependency paths and timestamps:
  - Holds **2 affected draft reports** (`RPT-MT-2026-403`, `RPT-MT-2026-404` → `HOLD_CALIBRATION_REVIEW`).
  - Creates a reviewable append-only correction plan for **2 previously released reports** (`RPT-MT-2026-401`, `RPT-MT-2026-402`) using recipients recorded on original deliveries (`DEL-2026-401`, `DEL-2026-402`), while preserving original released report files **byte-for-byte** (verified by live SHA-256).
  - Preserves **both controls strictly unchanged**: 1 out-of-window released report on `EQ-MT-104` (`RPT-MT-2026-398`, Oct 8) and 2 reports on unaffected equipment `EQ-MT-109` (`RPT-MT-2026-405`, `RPT-MT-2026-406`, Oct 13).
  - Reapplying the exact same correction creates **0 duplicate holds and 0 duplicate notices**.
- Closing proof: exports a scoped evidence bundle signed locally with a runtime-only **Ed25519** private key (stored under the gitignored runtime `keys/` dir, never tracked in Git), verifies offline against a separately supplied trusted public key, and proves that editing a bundled file and recomputing `manifest.json` still fails Ed25519 verification.

---

## Local Setup & Run

Requires Node.js `>= 22.15` (uses Node's built-in `node:sqlite` WAL driver).

```bash
npm install
npm run build
DB_PATH=/tmp/scispot-demo/workbench.db PORT=4320 npm start
```

Open `http://127.0.0.1:4320`. Click **Reset demo** in the top bar (or run `DB_PATH=/tmp/scispot-demo/workbench.db npm run reset`) to return all three demos cleanly to the seeded opening state.

---

## Verification Commands

```bash
npm run typecheck         # Client + server strict TypeScript check
npm run build             # Production Vite client + Node/MCP server build
npm test                  # Vitest DB, HTTP, MCP, and Ed25519 regression suite
npm run verify:mcp        # Separate external MCP client (HTTP + stdio) + SQLite checks
npm run verify:evidence   # Standalone offline Ed25519 verifier (original pass + tamper/rehash fail)
npm run test:e2e          # Playwright across all 3 journeys, desktop/mobile overflow, focus & reset
npm run screenshots       # Refreshes docs/screenshots/*.png from the production build
```

You can also verify any exported bundle directly offline with no database or server running:

```bash
npm run verify:evidence -- --bundle "<exported-bundle-dir>" --pubkey "<trusted-public.pem>"
```

---

## Local verification & Screenshots

- Local verification: [`docs/local-verification.md`](docs/local-verification.md)
- Screenshots:
  - [`docs/screenshots/01-jazz-release-simulator.png`](docs/screenshots/01-jazz-release-simulator.png)
  - [`docs/screenshots/02-scibot-change-plans.png`](docs/screenshots/02-scibot-change-plans.png)
  - [`docs/screenshots/03-calibration-hold-evidence.png`](docs/screenshots/03-calibration-hold-evidence.png)
