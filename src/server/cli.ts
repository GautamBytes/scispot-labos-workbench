import { openRuntimeContext, resetDatabase, seedDatabase } from './db.js';

const cmd = process.argv[2] ?? 'seed';
const ctx = openRuntimeContext();

try {
  if (cmd === 'reset') {
    resetDatabase(ctx);
    console.log(`Reset SQLite WAL workbench at ${ctx.dbPath}`);
  } else if (cmd === 'seed') {
    seedDatabase(ctx);
    console.log(`Seeded SQLite WAL workbench at ${ctx.dbPath}`);
  } else {
    console.error(`Unknown command: ${cmd}. Use "seed" or "reset".`);
    process.exitCode = 1;
  }
} finally {
  ctx.db.close();
}
