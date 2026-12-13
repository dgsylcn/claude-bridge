#!/usr/bin/env node
// stdout is reserved for MCP frames: send every console channel that writes there to stderr.
for (const m of ['log', 'info', 'debug'] as const) {
  console[m] = (...args: unknown[]) => console.error(...args);
}

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AuditLog } from './audit.js';
import { ConfigError, loadConfig } from './config.js';
import { buildServer } from './server.js';
import { TaskRegistry } from './tasks.js';

async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`claude-bridge: ${e.message}`);
      process.exit(1);
    }
    throw e;
  }
  const reg = new TaskRegistry(cfg, new AuditLog());
  const transport = new StdioServerTransport();
  // Client gone (transport closed or stdin ended): stop every task rather than let it run unattended.
  const disconnected = () => reg.stopAll('client disconnected');
  transport.onclose = disconnected; // connect() chains its own handler after this one
  process.stdin.once('end', disconnected);
  process.stdin.once('close', disconnected);
  await buildServer(reg).connect(transport);
}

main().catch((e) => {
  console.error('claude-bridge: fatal:', e);
  process.exit(1);
});
