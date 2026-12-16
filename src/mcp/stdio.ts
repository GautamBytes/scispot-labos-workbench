import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { openRuntimeContext } from '../server/db.js';
import { createScibotMcpServer } from './server.js';

async function main(): Promise<void> {
  const ctx = openRuntimeContext();
  const mcpServer = createScibotMcpServer(ctx.db);
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}

main().catch((err) => {
  console.error('[scispot-mcp-stdio] fatal:', err);
  process.exit(1);
});
