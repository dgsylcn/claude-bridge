import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { AuditLog } from '../src/audit.js';
import type { BridgeConfig } from '../src/config.js';
import { BridgeError, TaskRegistry, type QueryFn, type TranscriptEntry } from '../src/tasks.js';

const SESSION_ID = '11111111-2222-4333-8444-555555555555';

let root: string;
let cwd: string;
let lockDir: string;
let stateDir: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-test-')));
  cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  lockDir = path.join(root, 'locks');
  stateDir = path.join(root, 'state');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function makeCfg(over: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    sessions: { web: { sessionId: SESSION_ID, cwd } },
    allowedBash: ['npm test'],
    disallowedTools: ['WebSearch'],
    limits: { maxTurns: 30, maxMinutes: 20, maxCostUsd: 2 },
    onRisky: 'deny',
    ...over,
  };
}

type Script = (options: Options) => AsyncGenerator<unknown, void, unknown>;

function fakeQuery(script: Script) {
  const calls: { prompt: unknown; options: Options }[] = [];
  const fn = ((params: { prompt: unknown; options?: Options }) => {
    const options = params.options as Options;
    calls.push({ prompt: params.prompt, options });
    return script(options);
  }) as unknown as QueryFn;
  return { fn, calls };
}

const signal = () => new AbortController().signal;

async function callHook(o: Options, tool: string, input: unknown, id: string) {
  const cb = o.hooks!.PreToolUse![0]!.hooks[0]!;
  return cb(
    {
      hook_event_name: 'PreToolUse',
      tool_name: tool,
      tool_input: input,
      tool_use_id: id,
      session_id: SESSION_ID,
      transcript_path: '/dev/null',
      cwd,
    } as never,
    id,
    { signal: signal() },
  );
}

async function callSkillShell(o: Options, command: string) {
  const cb = o.hooks!.PreSkillShellCommand![0]!.hooks[0]!;
  return cb(
    {
      hook_event_name: 'PreSkillShellCommand',
      tool_name: 'Bash',
      tool_input: { command },
      tool_use_id: 'skill-1',
      command_name: 'ship',
      invoked_by: 'claude',
      session_id: SESSION_ID,
      transcript_path: '/dev/null',
      cwd,
    } as never,
    'skill-1',
    { signal: signal() },
  );
}

async function callCanUse(o: Options, tool: string, input: Record<string, unknown>, id: string) {
  return o.canUseTool!(tool, input, { signal: signal(), toolUseID: id } as never);
}

function waitForAbort(o: Options): Promise<void> {
  return new Promise((resolve) => {
    const s = o.abortController!.signal;
    if (s.aborted) return resolve();
    s.addEventListener('abort', () => resolve(), { once: true });
  });
}

const assistant = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const toolResult = (text: string) => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: text }] },
});
const success = (cost: number, result = 'all good') => ({
  type: 'result',
  subtype: 'success',
  total_cost_usd: cost,
  num_turns: 1,
  result,
  is_error: false,
});

function auditEvents(): Record<string, unknown>[] {
  const f = path.join(stateDir, 'audit.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function lockPath(session = 'web') {
  return path.join(lockDir, `${session}.lock`);
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function registry(script: Script, cfg = makeCfg(), ask = vi.fn(async () => false)) {
  const q = fakeQuery(script);
  const reg = new TaskRegistry(cfg, new AuditLog(stateDir), { query: q.fn, ask, lockDir });
  return { reg, q, ask };
}

async function settled(reg: TaskRegistry, id: string) {
  await vi.waitFor(() => {
    expect(['done', 'failed', 'stopped']).toContain(reg.status(id).status);
    expect(fs.existsSync(lockPath())).toBe(false);
  });
}

describe('TaskRegistry.start validation', () => {
  it('passes safe options to query', async () => {
    const { reg, q } = registry(async function* () {
      yield success(0.1);
    });
    const id = reg.start('web', 'do the thing');
    await settled(reg, id);
    expect(q.calls).toHaveLength(1);
    const { prompt, options } = q.calls[0]!;
    expect(prompt).toBe('do the thing');
    expect(options.resume).toBe(SESSION_ID);
    expect(options.cwd).toBe(cwd);
    expect(options.permissionMode).toBe('default');
    expect(options.settingSources).toEqual(['project']);
    expect(options.disallowedTools).toEqual(['WebSearch']);
    expect(options).not.toHaveProperty('allowedTools');
    expect(options.maxTurns).toBe(30);
    expect(options.maxBudgetUsd).toBe(2);
    expect(options.abortController).toBeInstanceOf(AbortController);
    expect(typeof options.canUseTool).toBe('function');
    const matcher = options.hooks!.PreToolUse![0]!;
    expect(matcher.onFailure).toBe('block');
    expect(matcher.timeout).toBe(150);
    expect(matcher.hooks).toHaveLength(1);
    expect((options.settings as { disableSkillShellExecution?: boolean }).disableSkillShellExecution).toBe(true);
    expect(options.strictMcpConfig).toBe(true);
    const skill = options.hooks!.PreSkillShellCommand![0]!;
    expect(skill.onFailure).toBe('block');
    expect(skill.timeout).toBe(150);
    expect(skill.hooks).toHaveLength(1);
  });

  it('slash-command prompt throws', () => {
    const { reg, q } = registry(async function* () {});
    expect(() => reg.start('web', '/ship')).toThrow(BridgeError);
    expect(() => reg.start('web', '  \n /review now')).toThrow(/slash commands are not allowed/);
    expect(q.calls).toHaveLength(0);
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  it('unknown session throws', () => {
    const { reg } = registry(async function* () {});
    expect(() => reg.start('nope', 'hi')).toThrow(BridgeError);
    expect(() => reg.start('constructor', 'hi')).toThrow(BridgeError);
  });

  it('empty prompt throws', () => {
    const { reg, q } = registry(async function* () {});
    expect(() => reg.start('web', '')).toThrow(BridgeError);
    expect(() => reg.start('web', '  \n\t ')).toThrow(BridgeError);
    expect(q.calls).toHaveLength(0);
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  it('prompt over 32768 bytes throws', async () => {
    const { reg } = registry(async function* () {
      yield success(0);
    });
    expect(() => reg.start('web', 'é'.repeat(16385))).toThrow(BridgeError); // 32770 bytes, 16385 chars
    expect(fs.existsSync(lockPath())).toBe(false);
    const id = reg.start('web', 'a'.repeat(32768));
    expect(typeof id).toBe('string');
    await settled(reg, id);
  });

  it('listSessions returns names and cwds', () => {
    const { reg } = registry(async function* () {});
    expect(reg.listSessions()).toEqual([{ name: 'web', cwd }]);
  });

  it('status/transcript/stop on unknown task throw BridgeError', () => {
    const { reg } = registry(async function* () {});
    expect(() => reg.status('nope')).toThrow(BridgeError);
    expect(() => reg.transcript('nope')).toThrow(BridgeError);
    expect(() => reg.stop('nope')).toThrow(BridgeError);
  });
});

describe('locks', () => {
  it('second start on busy session throws "session busy"', async () => {
    const { reg } = registry(async function* (o) {
      await waitForAbort(o);
    });
    const id = reg.start('web', 'first');
    expect(fs.existsSync(lockPath())).toBe(true);
    expect((fs.statSync(lockPath()).mode & 0o777).toString(8)).toBe('600');
    expect((fs.statSync(lockDir).mode & 0o777).toString(8)).toBe('700');
    expect(() => reg.start('web', 'second')).toThrow(/session busy/);
    reg.stop(id);
    await settled(reg, id);
  });

  it('a pre-existing 0755 lockDir is tightened to 0700', async () => {
    fs.mkdirSync(lockDir, { mode: 0o755 });
    fs.chmodSync(lockDir, 0o755);
    const { reg } = registry(async function* () {
      yield success(0);
    });
    const id = reg.start('web', 'go');
    expect((fs.statSync(lockDir).mode & 0o777).toString(8)).toBe('700');
    await settled(reg, id);
  });

  it('stale lock with dead pid is reclaimed', async () => {
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(lockPath(), JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now() }));
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid === 2 ** 22 + 12345) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      return true;
    }) as typeof process.kill);
    const { reg } = registry(async function* () {
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(reg.status(id).status).toBe('done');
  });

  it('live pid (EPERM) with fresh lock is not reclaimed', () => {
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(lockPath(), JSON.stringify({ pid: 1, startedAt: Date.now() }));
    vi.spyOn(process, 'kill').mockImplementation((() => {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    }) as typeof process.kill);
    const { reg } = registry(async function* () {});
    expect(() => reg.start('web', 'go')).toThrow(/session busy/);
    expect(fs.existsSync(lockPath())).toBe(true);
  });

  it('lock older than maxMinutes+5 is reclaimed even if pid alive', async () => {
    fs.mkdirSync(lockDir, { recursive: true });
    const old = Date.now() - (20 + 5) * 60000 - 1000;
    fs.writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, startedAt: old }));
    const { reg } = registry(async function* () {
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(reg.status(id).status).toBe('done');
  });

  it('unparsable lock is reclaimed', async () => {
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(lockPath(), 'garbage{');
    const { reg } = registry(async function* () {
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(reg.status(id).status).toBe('done');
  });

  it('does not release a lock whose content is no longer ours', async () => {
    const gate = deferred<void>();
    const { reg } = registry(async function* () {
      await gate.promise;
      yield success(0);
    });
    const id = reg.start('web', 'go');
    const foreign = JSON.stringify({ pid: process.pid, startedAt: Date.now(), taskId: 'other' });
    fs.writeFileSync(lockPath(), foreign);
    gate.resolve();
    await vi.waitFor(() => expect(reg.status(id).status).toBe('done'));
    expect(fs.readFileSync(lockPath(), 'utf8')).toBe(foreign);
  });
});

describe('running tasks', () => {
  it('success result ⇒ done with cost and transcript entries in order', async () => {
    const { reg } = registry(async function* (o) {
      yield assistant('looking');
      await callHook(o, 'Read', { file_path: path.join(cwd, 'a.txt') }, 'tu1');
      yield toolResult('file contents');
      yield assistant('finished');
      yield success(0.42, 'summary text');
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    const info = reg.status(id);
    expect(info).toMatchObject({ taskId: id, session: 'web', status: 'done', costUsd: 0.42 });
    expect(info.turns).toBeGreaterThanOrEqual(2);
    expect(info.lastAction).toBe(`Read: ${JSON.stringify({ file_path: path.join(cwd, 'a.txt') })}`);
    expect(info.pendingApproval).toBeUndefined();
    expect(typeof info.elapsedMs).toBe('number');
    const { entries, next } = reg.transcript(id);
    expect(next).toBe(5);
    expect(entries.map((e) => e.type)).toEqual(['assistant', 'tool_call', 'tool_result', 'assistant', 'result']);
    expect(entries[0]).toEqual({ type: 'assistant', text: 'looking' });
    expect(entries[1]).toMatchObject({ type: 'tool_call', tool: 'Read', decision: 'allow' });
    expect(entries[2]).toEqual({ type: 'tool_result', text: 'file contents' });
    expect(entries[4]).toEqual({ type: 'result', text: 'summary text' });

    const ev = auditEvents();
    expect(ev.map((e) => e.kind)).toEqual(['task_start', 'tool', 'task_end']);
    expect(ev[0]).toMatchObject({ taskId: id, session: 'web', prompt: 'go' });
    expect(ev[2]).toMatchObject({ taskId: id, status: 'done', costUsd: 0.42 });
  });

  it('caps tool_result at 4000 chars and assistant text at 8000', async () => {
    const { reg } = registry(async function* () {
      yield assistant('a'.repeat(9000));
      yield {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: [{ type: 'text', text: 'b'.repeat(5000) }] }] },
      };
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    const { entries } = reg.transcript(id);
    expect((entries[0] as { text: string }).text.length).toBeLessThanOrEqual(8000);
    expect((entries[1] as { text: string }).text.length).toBeLessThanOrEqual(4000);
  });

  it('error_max_turns ⇒ stopped with reason', async () => {
    const { reg } = registry(async function* () {
      yield { type: 'result', subtype: 'error_max_turns', total_cost_usd: 0.5, num_turns: 30, is_error: true };
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    const info = reg.status(id);
    expect(info.status).toBe('stopped');
    expect(info.reason).toMatch(/turn/);
    expect(info.costUsd).toBe(0.5);
  });

  it('error_max_budget_usd ⇒ stopped with reason', async () => {
    const { reg } = registry(async function* () {
      yield { type: 'result', subtype: 'error_max_budget_usd', total_cost_usd: 2.1, num_turns: 3, is_error: true };
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(reg.status(id)).toMatchObject({ status: 'stopped', reason: 'cost limit', costUsd: 2.1 });
  });

  it('other error result ⇒ failed', async () => {
    const { reg } = registry(async function* () {
      yield { type: 'result', subtype: 'error_during_execution', total_cost_usd: 0, num_turns: 1, is_error: true };
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(reg.status(id).status).toBe('failed');
  });

  it('success with session-cumulative cost above maxCostUsd ⇒ done (budget is enforced by the SDK only)', async () => {
    const { reg } = registry(async function* () {
      yield success(50);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    const info = reg.status(id);
    expect(info).toMatchObject({ status: 'done', costUsd: 50 });
    expect(info.reason).toBeUndefined();
  });

  it('thrown error from the loop ⇒ failed with message', async () => {
    const { reg } = registry(async function* () {
      yield assistant('hi');
      throw new Error('boom');
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(reg.status(id)).toMatchObject({ status: 'failed', reason: expect.stringMatching(/boom/) });
  });

  it('query ending without a result ⇒ failed', async () => {
    const { reg } = registry(async function* () {
      yield assistant('hi');
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(reg.status(id).status).toBe('failed');
  });

  it('transcript(since) returns only newer entries and next', async () => {
    const { reg } = registry(async function* () {
      yield assistant('one');
      yield assistant('two');
      yield assistant('three');
      yield success(0, 'r');
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(reg.transcript(id, 2)).toEqual({
      entries: [
        { type: 'assistant', text: 'three' },
        { type: 'result', text: 'r' },
      ],
      next: 4,
    });
    expect(reg.transcript(id, 4)).toEqual({ entries: [], next: 4 });
    expect(reg.transcript(id, 99)).toEqual({ entries: [], next: 4 });
  });
});

describe('gate', () => {
  it('risky tool with onRisky deny ⇒ denied, ask not called', async () => {
    const results: unknown[] = [];
    const { reg, ask } = registry(async function* (o) {
      results.push(await callCanUse(o, 'WebFetch', { url: 'https://example.com' }, 'tu1'));
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(ask).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ behavior: 'deny' });
    expect(reg.transcript(id).entries[0]).toMatchObject({ type: 'tool_call', tool: 'WebFetch', decision: 'deny' });
  });

  it('risky tool with onRisky ask ⇒ status blocked while ask pending, then allow when ask resolves true', async () => {
    const answer = deferred<boolean>();
    const ask = vi.fn(() => answer.promise);
    const results: unknown[] = [];
    const { reg } = registry(
      async function* (o) {
        results.push(await callCanUse(o, 'WebFetch', { url: 'https://example.com' }, 'tu1'));
        yield success(0);
      },
      makeCfg({ onRisky: 'ask' }),
      ask,
    );
    const id = reg.start('web', 'go');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    const blocked = reg.status(id);
    expect(blocked.status).toBe('blocked');
    expect(blocked.pendingApproval).toMatch(/WebFetch/);
    answer.resolve(true);
    await settled(reg, id);
    expect(results[0]).toMatchObject({ behavior: 'allow' });
    const info = reg.status(id);
    expect(info.status).toBe('done');
    expect(info.pendingApproval).toBeUndefined();
    expect(reg.transcript(id).entries[0]).toMatchObject({ type: 'tool_call', decision: 'allow' });
  });

  it('stays blocked until every concurrent ask has resolved', async () => {
    const answers = [deferred<boolean>(), deferred<boolean>()];
    let n = 0;
    const ask = vi.fn(() => answers[n++]!.promise);
    const { reg } = registry(
      async function* (o) {
        await Promise.all([callCanUse(o, 'WebFetch', { url: 'a' }, 't1'), callCanUse(o, 'WebFetch', { url: 'b' }, 't2')]);
        yield success(0);
      },
      makeCfg({ onRisky: 'ask' }),
      ask,
    );
    const id = reg.start('web', 'go');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    answers[0]!.resolve(true);
    await vi.waitFor(() => expect(reg.transcript(id).next).toBe(1));
    expect(reg.status(id).status).toBe('blocked');
    expect(reg.status(id).pendingApproval).toBeDefined();
    answers[1]!.resolve(false);
    await settled(reg, id);
    expect(reg.status(id).status).toBe('done');
  });

  it('risky tool with onRisky ask ⇒ deny when human says no', async () => {
    const results: unknown[] = [];
    const { reg, ask } = registry(
      async function* (o) {
        results.push(await callHook(o, 'WebFetch', { url: 'https://example.com' }, 'tu1'));
        yield success(0);
      },
      makeCfg({ onRisky: 'ask' }),
    );
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(results[0]).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
  });

  it('hook gate denies Write outside cwd and audit has decision deny', async () => {
    const results: unknown[] = [];
    const outside = path.join(root, 'evil.txt');
    const { reg } = registry(async function* (o) {
      results.push(await callHook(o, 'Write', { file_path: outside, content: 'x' }, 'tu1'));
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(results[0]).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringMatching(/outside cwd/),
      },
    });
    const tool = auditEvents().find((e) => e.kind === 'tool');
    expect(tool).toMatchObject({ taskId: id, tool: 'Write', decision: 'deny' });
    expect(reg.status(id).lastAction).toMatch(/^Write: /);
  });

  it('hook gate allows a safe call', async () => {
    const results: unknown[] = [];
    const { reg } = registry(async function* (o) {
      results.push(await callHook(o, 'Bash', { command: 'npm test' }, 'tu1'));
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(results[0]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
  });

  it('hook and canUseTool for the same tool-use id ask once and log once', async () => {
    const results: unknown[] = [];
    const { reg, ask } = registry(
      async function* (o) {
        results.push(await callHook(o, 'WebFetch', { url: 'u' }, 'same'));
        results.push(await callCanUse(o, 'WebFetch', { url: 'u' }, 'same'));
        yield success(0);
      },
      makeCfg({ onRisky: 'ask' }),
      vi.fn(async () => true),
    );
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(results[0]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    expect(results[1]).toMatchObject({ behavior: 'allow' });
    expect(auditEvents().filter((e) => e.kind === 'tool')).toHaveLength(1);
    expect(reg.transcript(id).entries.filter((e) => e.type === 'tool_call')).toHaveLength(1);
  });

  it('same tool-use id with a different input is denied and recorded', async () => {
    const results: unknown[] = [];
    const { reg } = registry(async function* (o) {
      results.push(await callHook(o, 'Bash', { command: 'npm test' }, 'dup'));
      results.push(await callCanUse(o, 'Bash', { command: 'rm -rf /' }, 'dup'));
      results.push(await callCanUse(o, 'Write', { command: 'npm test' }, 'dup'));
      results.push(await callCanUse(o, 'Bash', { command: 'npm test' }, 'dup'));
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(results[0]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    expect(results[1]).toEqual({ behavior: 'deny', message: 'tool-use id reused with different input' });
    expect(results[2]).toEqual({ behavior: 'deny', message: 'tool-use id reused with different input' });
    expect(results[3]).toMatchObject({ behavior: 'allow' });
    const tools = auditEvents().filter((e) => e.kind === 'tool');
    expect(tools.map((e) => [e.tool, e.decision, e.reason])).toEqual([
      ['Bash', 'allow', 'allowed by policy'],
      ['Bash', 'deny', 'tool-use id reused with different input'],
      ['Write', 'deny', 'tool-use id reused with different input'],
    ]);
    const calls = reg.transcript(id).entries.filter((e) => e.type === 'tool_call');
    expect(calls).toHaveLength(3);
    expect(calls[1]).toMatchObject({ tool: 'Bash', decision: 'deny', reason: 'tool-use id reused with different input' });
  });

  it('transcript tool_call input is capped at 4000 chars of JSON', async () => {
    const big = { file_path: path.join(cwd, 'big.txt'), content: 'x'.repeat(10 * 1024) };
    const small = { file_path: path.join(cwd, 'small.txt'), content: 'y' };
    const { reg } = registry(async function* (o) {
      await callHook(o, 'Write', big, 'tu1');
      await callHook(o, 'Write', small, 'tu2');
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    const [first, second] = reg.transcript(id).entries as Extract<TranscriptEntry, { type: 'tool_call' }>[];
    expect(first!.input).toBe(JSON.stringify(big).slice(0, 4000) + '…[truncated]');
    expect(second!.input).toEqual(small);
  });

  it('hook input with no tool_name is denied', async () => {
    const results: unknown[] = [];
    const { reg } = registry(async function* (o) {
      const cb = o.hooks!.PreToolUse![0]!.hooks[0]!;
      results.push(
        await cb(
          { hook_event_name: 'PreToolUse', tool_input: {}, tool_use_id: 'tu1', session_id: SESSION_ID } as never,
          'tu1',
          { signal: signal() },
        ),
      );
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(results[0]).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } });
  });

  it('audit write failure inside the gate ⇒ deny (fail closed)', async () => {
    const audit = new AuditLog(stateDir);
    const orig = audit.write.bind(audit);
    vi.spyOn(audit, 'write').mockImplementation((e) => {
      if (e.kind === 'tool') throw new Error('disk full');
      orig(e);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const results: unknown[] = [];
    const q = fakeQuery(async function* (o) {
      results.push(await callCanUse(o, 'Read', { file_path: path.join(cwd, 'a') }, 'tu1'));
      yield success(0);
    });
    const reg = new TaskRegistry(makeCfg(), audit, { query: q.fn, lockDir });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(results[0]).toMatchObject({ behavior: 'deny' });
  });

  it('skill shell hook denies git push origin HEAD and audits it', async () => {
    const results: unknown[] = [];
    const { reg } = registry(async function* (o) {
      results.push(await callSkillShell(o, 'git push origin HEAD'));
      results.push(await callSkillShell(o, 'npm test'));
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(results[0]).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreSkillShellCommand',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringMatching(/git push/),
      },
    });
    expect(results[1]).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreSkillShellCommand', permissionDecision: 'allow' },
    });
    const tools = auditEvents().filter((e) => e.kind === 'tool');
    expect(tools[0]).toMatchObject({ taskId: id, tool: 'SkillShell', decision: 'deny', reason: expect.stringMatching(/git push/) });
    expect(JSON.parse(tools[0]!.input as string)).toEqual({ command: 'git push origin HEAD' });
    expect(tools[1]).toMatchObject({ tool: 'SkillShell', decision: 'allow' });
  });

  it('skill shell hook with malformed input is denied', async () => {
    const results: unknown[] = [];
    const { reg } = registry(async function* (o) {
      const cb = o.hooks!.PreSkillShellCommand![0]!.hooks[0]!;
      results.push(await cb({ hook_event_name: 'PreSkillShellCommand', tool_name: 'Bash' } as never, undefined, { signal: signal() }));
      results.push(await cb(null as never, undefined, { signal: signal() }));
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreSkillShellCommand', permissionDecision: 'deny' } });
    }
  });

  it('same tool-use id with the same input in a different key order reuses the verdict', async () => {
    const results: unknown[] = [];
    const { reg, ask } = registry(
      async function* (o) {
        results.push(await callHook(o, 'WebFetch', { url: 'u', prompt: 'p', opts: { a: 1, b: 2 } }, 'same'));
        results.push(await callCanUse(o, 'WebFetch', { opts: { b: 2, a: 1 }, prompt: 'p', url: 'u' }, 'same'));
        yield success(0);
      },
      makeCfg({ onRisky: 'ask' }),
      vi.fn(async () => true),
    );
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(results[1]).toMatchObject({ behavior: 'allow' });
    expect(auditEvents().filter((e) => e.kind === 'tool')).toHaveLength(1);
  });

  it('non-object tool input is denied', async () => {
    const results: unknown[] = [];
    const { reg } = registry(async function* (o) {
      results.push(await callHook(o, 'Read', 'not-an-object', 'tu1'));
      yield success(0);
    });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(results[0]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  });
});

describe('stopping', () => {
  it('stop() aborts ⇒ status stopped, lock released', async () => {
    const { reg } = registry(async function* (o) {
      yield assistant('working');
      await waitForAbort(o);
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const id = reg.start('web', 'go');
    await vi.waitFor(() => expect(reg.transcript(id).next).toBe(1));
    const info = reg.stop(id);
    expect(info.status).toBe('stopped');
    expect(info.reason).toBe('stopped by caller');
    await vi.waitFor(() => expect(fs.existsSync(lockPath())).toBe(false));
    expect(reg.status(id)).toMatchObject({ status: 'stopped', reason: 'stopped by caller' });
    const end = auditEvents().find((e) => e.kind === 'task_end');
    expect(end).toMatchObject({ status: 'stopped', reason: 'stopped by caller' });
  });

  it('stop() while ask is pending ⇒ call denied even if the human later approves', async () => {
    const answer = deferred<boolean>();
    const ask = vi.fn(() => answer.promise);
    const results: unknown[] = [];
    const { reg } = registry(
      async function* (o) {
        results.push(await callCanUse(o, 'WebFetch', { url: 'u' }, 'tu1'));
      },
      makeCfg({ onRisky: 'ask' }),
      ask,
    );
    const id = reg.start('web', 'go');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(reg.status(id).status).toBe('blocked');
    expect(reg.stop(id).status).toBe('stopped');
    answer.resolve(true);
    await settled(reg, id);
    expect(results[0]).toMatchObject({ behavior: 'deny' });
    expect(reg.status(id)).toMatchObject({ status: 'stopped', reason: 'stopped by caller' });
    expect(auditEvents().find((e) => e.kind === 'tool')).toMatchObject({ decision: 'deny' });
  });

  it('a result after stop does not overwrite stopped', async () => {
    const { reg } = registry(async function* (o) {
      await waitForAbort(o);
      yield success(0.1);
    });
    const id = reg.start('web', 'go');
    reg.stop(id);
    await settled(reg, id);
    expect(reg.status(id).status).toBe('stopped');
  });

  it('stopAll halts every running and blocked task with the reason; finished tasks keep their status', async () => {
    const api = path.join(root, 'api');
    const cli = path.join(root, 'cli');
    fs.mkdirSync(api);
    fs.mkdirSync(cli);
    const cfg = makeCfg({
      onRisky: 'ask',
      sessions: {
        web: { sessionId: SESSION_ID, cwd },
        api: { sessionId: '21111111-2222-4333-8444-555555555555', cwd: api },
        cli: { sessionId: '31111111-2222-4333-8444-555555555555', cwd: cli },
      },
    });
    const answer = deferred<boolean>();
    const ask = vi.fn(() => answer.promise);
    const results: unknown[] = [];
    const { reg } = registry(
      async function* (o) {
        if (o.cwd === cli) {
          yield success(0);
          return;
        }
        if (o.cwd === api) results.push(await callCanUse(o, 'WebFetch', { url: 'u' }, 'tu1'));
        await waitForAbort(o);
        throw new Error('aborted');
      },
      cfg,
      ask,
    );
    const done = reg.start('cli', 'go');
    await vi.waitFor(() => expect(reg.status(done).status).toBe('done'));
    const running = reg.start('web', 'go');
    const blocked = reg.start('api', 'go');
    await vi.waitFor(() => expect(reg.status(blocked).status).toBe('blocked'));
    expect(reg.status(running).status).toBe('running');

    reg.stopAll('client disconnected');

    expect(reg.status(running)).toMatchObject({ status: 'stopped', reason: 'client disconnected' });
    expect(reg.status(blocked)).toMatchObject({ status: 'stopped', reason: 'client disconnected' });
    expect(reg.status(done).status).toBe('done');
    answer.resolve(true);
    await vi.waitFor(() => {
      for (const s of ['web', 'api', 'cli']) expect(fs.existsSync(lockPath(s))).toBe(false);
      expect(results[0]).toMatchObject({ behavior: 'deny' });
    });
    const ends = auditEvents().filter((e) => e.kind === 'task_end' && e.reason === 'client disconnected');
    expect(ends.map((e) => e.taskId).sort()).toEqual([running, blocked].sort());
  });

  it('time limit ⇒ stopped, reason "time limit"', async () => {
    vi.useFakeTimers();
    const { reg } = registry(
      async function* (o) {
        await waitForAbort(o);
        throw new Error('aborted');
      },
      makeCfg({ limits: { maxTurns: 30, maxMinutes: 1, maxCostUsd: 2 } }),
    );
    const id = reg.start('web', 'go');
    await vi.advanceTimersByTimeAsync(59_000);
    expect(reg.status(id).status).toBe('running');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reg.status(id)).toMatchObject({ status: 'stopped', reason: 'time limit' });
    await vi.advanceTimersByTimeAsync(10);
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  it('task_start audit failure does not crash and lock is still released', async () => {
    const audit = new AuditLog(stateDir);
    vi.spyOn(audit, 'write').mockImplementation((e) => {
      if (e.kind !== 'tool') throw new Error('disk full');
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const q = fakeQuery(async function* () {
      yield success(0);
    });
    const reg = new TaskRegistry(makeCfg(), audit, { query: q.fn, lockDir });
    const id = reg.start('web', 'go');
    await settled(reg, id);
    expect(err).toHaveBeenCalled();
  });
});
