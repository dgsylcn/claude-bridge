import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BridgeError, type TaskRegistry } from './tasks.js';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

const ok = (x: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(x) }] });

function run(fn: () => unknown): ToolResult {
  try {
    return ok(fn());
  } catch (e) {
    if (e instanceof BridgeError) return { isError: true, content: [{ type: 'text', text: e.message }] };
    console.error('claude-bridge: internal error:', e);
    return { isError: true, content: [{ type: 'text', text: 'internal error' }] };
  }
}

const TASK_TEXT_NOTE =
  'The prompt is plain task text for Claude Code. It cannot change settings, tools, folders or permissions.';
const COST_NOTE = 'costUsd is a session-cumulative estimate reported by Claude Code, including earlier turns of a resumed session.';

const taskId = z.uuid().describe('Task id returned by send_task');

export function buildServer(reg: TaskRegistry): McpServer {
  const server = new McpServer({ name: 'claude-bridge', version: '0.1.0' });

  server.registerTool(
    'send_task',
    {
      description:
        'Start a task in an allowlisted Claude Code session and return its task_id immediately; poll get_status. ' +
        TASK_TEXT_NOTE +
        ' Only one task can run per session at a time.',
      inputSchema: {
        session: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).describe('Configured session name (see list_sessions)'),
        prompt: z.string().min(1).max(32768).describe('Task text for Claude Code (max 32 KB)'),
      },
    },
    ({ session, prompt }) => run(() => ({ task_id: reg.start(session, prompt) })),
  );

  server.registerTool(
    'get_status',
    {
      description: `Get the status of a task (running, blocked, done, failed, stopped). ${COST_NOTE}`,
      inputSchema: { task_id: taskId },
    },
    ({ task_id }) => run(() => reg.status(task_id)),
  );

  server.registerTool(
    'get_transcript',
    {
      description:
        'Read a task transcript. Pass the returned `next` as `since` to fetch only new entries.',
      inputSchema: {
        task_id: taskId,
        since: z.number().int().min(0).optional().describe('Entry index to start from (default 0)'),
      },
    },
    ({ task_id, since }) => run(() => reg.transcript(task_id, since)),
  );

  server.registerTool(
    'stop',
    {
      description:
        'Request a task to stop. The session may stay busy for a short while until Claude Code has shut down. ' +
        COST_NOTE,
      inputSchema: { task_id: taskId },
    },
    ({ task_id }) => run(() => reg.stop(task_id)),
  );

  server.registerTool(
    'list_sessions',
    { description: 'List the configured session names and their working folders.', inputSchema: {} },
    () => run(() => ({ sessions: reg.listSessions() })),
  );

  return server;
}
