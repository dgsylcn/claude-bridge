import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AuditLog } from '../src/audit.js';
import type { BridgeConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { TaskRegistry, type QueryFn } from '../src/tasks.js';

let root: string;
let client: Client;

function setup(over: { reg?: (r: TaskRegistry) => void } = {}) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'server-test-')));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const cfg: BridgeConfig = {
    sessions: { web: { sessionId: '11111111-2222-4333-8444-555555555555', cwd } },
    allowedBash: ['npm test'],
    disallowedTools: [],
    limits: { maxTurns: 30, maxMinutes: 20, maxCostUsd: 2 },
    onRisky: 'deny',
  };
  const query = (() =>
    (async function* () {
      yield { type: 'result', subtype: 'success', total_cost_usd: 0.1, num_turns: 1, result: 'done', is_error: false };
    })()) as unknown as QueryFn;
  const reg = new TaskRegistry(cfg, new AuditLog(path.join(root, 'state')), { query, lockDir: path.join(root, 'locks') });
  over.reg?.(reg);
  return reg;
}

async function connect(reg: TaskRegistry) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = buildServer(reg);
  await server.connect(a);
  client = new Client({ name: 't', version: '0' });
  await client.connect(b);
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;
const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });

beforeEach(async () => {
  await connect(setup());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await client.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('server', () => {
  it('lists exactly five tools', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['get_status', 'get_transcript', 'list_sessions', 'send_task', 'stop']);
  });

  it('descriptions state the safety notes', async () => {
    const { tools } = await client.listTools();
    const d = (n: string) => tools.find((t) => t.name === n)!.description!;
    expect(d('send_task')).toMatch(/cannot change settings, tools, folders or permissions/);
    expect(d('stop')).toMatch(/busy/);
    expect(d('get_status')).toMatch(/session-cumulative estimate/);
  });

  it('send_task then get_status reaches done', async () => {
    const r = await call('send_task', { session: 'web', prompt: 'hello' });
    expect(r.isError).toBeFalsy();
    const { task_id } = JSON.parse(text(r));
    await vi.waitFor(async () => {
      const s = JSON.parse(text(await call('get_status', { task_id })));
      expect(s.status).toBe('done');
    });
    const t = JSON.parse(text(await call('get_transcript', { task_id, since: 0 })));
    expect(Array.isArray(t.entries)).toBe(true);
    expect(typeof t.next).toBe('number');
  });

  it('list_sessions returns configured sessions', async () => {
    const r = JSON.parse(text(await call('list_sessions')));
    expect(r.sessions).toHaveLength(1);
    expect(r.sessions[0].name).toBe('web');
  });

  it('send_task with bad session name returns isError', async () => {
    const r = await call('send_task', { session: 'Bad Name!', prompt: 'x' });
    expect(r.isError).toBe(true);
  });

  it('send_task with unknown (valid-format) session returns the bridge message', async () => {
    const r = await call('send_task', { session: 'nope', prompt: 'x' });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/unknown session/);
  });

  it('rejects empty and oversize prompts', async () => {
    expect((await call('send_task', { session: 'web', prompt: '' })).isError).toBe(true);
    expect((await call('send_task', { session: 'web', prompt: 'a'.repeat(32769) })).isError).toBe(true);
  });

  it('get_status unknown id returns isError', async () => {
    const r = await call('get_status', { task_id: '11111111-2222-4333-8444-555555555555' });
    expect(r.isError).toBe(true);
  });

  it('get_status with non-uuid id and negative since return isError', async () => {
    expect((await call('get_status', { task_id: 'abc' })).isError).toBe(true);
    const id = '11111111-2222-4333-8444-555555555555';
    expect((await call('get_transcript', { task_id: id, since: -1 })).isError).toBe(true);
    expect((await call('get_transcript', { task_id: id, since: 1.5 })).isError).toBe(true);
  });

  it('unexpected errors return a generic message without leaking details', async () => {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
    const reg = setup();
    vi.spyOn(reg, 'listSessions').mockImplementation(() => {
      throw new Error('secret /etc/passwd stack detail');
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await connect(reg);
    const r = await call('list_sessions');
    expect(r.isError).toBe(true);
    expect(text(r)).toBe('internal error');
    expect(err).toHaveBeenCalled();
  });
});
