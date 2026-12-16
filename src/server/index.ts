import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { openRuntimeContext, type RuntimeContext } from './db.js';

export interface StartedWorkbenchServer {
  port: number;
  baseUrl: string;
  mcpUrl: string;
  ctx: RuntimeContext;
  close: () => Promise<void>;
}

export async function startWorkbenchServer(options?: {
  port?: number;
  dbPath?: string;
  signingKeyDir?: string;
}): Promise<StartedWorkbenchServer> {
  const ctx = openRuntimeContext({
    dbPath: options?.dbPath,
    signingKeyDir: options?.signingKeyDir,
  });

  let boundPort = options?.port ?? Number(process.env.PORT ?? 4320);
  const app = createApp(ctx, () => `http://127.0.0.1:${boundPort}`);
  const server = http.createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(boundPort, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr !== 'string') {
        boundPort = addr.port;
      }
      resolve();
    });
  });

  const baseUrl = `http://127.0.0.1:${boundPort}`;
  const mcpUrl = `${baseUrl}/mcp`;

  return {
    port: boundPort,
    baseUrl,
    mcpUrl,
    ctx,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      ctx.db.close();
    },
  };
}

const isDirectEntry =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectEntry) {
  startWorkbenchServer()
    .then((srv) => {
      console.log(`Scispot-Inspired LabOS Workbench listening at ${srv.baseUrl}`);
      console.log(`Local MCP endpoint: ${srv.mcpUrl}`);
      console.log(`SQLite WAL DB: ${srv.ctx.dbPath}`);
      console.log(`Trusted Ed25519 Public Key: ${srv.ctx.signingKeys.publicKeyPath}`);

      const shutdown = () => {
        void srv.close().then(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start Scispot LabOS Workbench:', err);
      process.exit(1);
    });
}
