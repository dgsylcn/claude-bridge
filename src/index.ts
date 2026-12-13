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
  await buildServer(reg).connect(new StdioServerTransport());
}

main().catch((e) => {
  console.error('claude-bridge: fatal:', e);
  process.exit(1);
});
