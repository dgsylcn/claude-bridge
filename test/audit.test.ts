import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLog } from '../src/audit.js';

let root: string;
let dir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'));
  dir = path.join(root, 'state');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('AuditLog', () => {
  it('appends one JSON line per event with ts', () => {
    const log = new AuditLog(dir);
    log.write({ kind: 'task_start', taskId: 't1', session: 'web', prompt: 'hi' });
    log.write({ kind: 'task_end', taskId: 't1', status: 'done', costUsd: 0.1, turns: 2 });

    const lines = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').split('\n');
    expect(lines.at(-1)).toBe('');
    const events = lines.slice(0, -1).map((l) => JSON.parse(l));
    expect(events).toHaveLength(2);
    for (const e of events) {
      expect(typeof e.ts).toBe('string');
      expect(new Date(e.ts).toISOString()).toBe(e.ts);
      expect(typeof e.kind).toBe('string');
    }
    expect(events[0]).toMatchObject({ kind: 'task_start', taskId: 't1', session: 'web', prompt: 'hi' });
    expect(events[1]).toMatchObject({ kind: 'task_end', status: 'done', turns: 2 });
  });

  it('creates dir 0700 and file 0600', () => {
    const log = new AuditLog(dir);
    log.write({ kind: 'task_start', taskId: 't1', session: 'web', prompt: 'hi' });

    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dir, 'audit.jsonl')).mode & 0o777).toBe(0o600);
  });

  it('tightens a pre-existing 0755 dir to 0700 and 0644 file to 0600', () => {
    fs.mkdirSync(dir, { mode: 0o755 });
    fs.chmodSync(dir, 0o755);
    const file = path.join(dir, 'audit.jsonl');
    fs.writeFileSync(file, '');
    fs.chmodSync(file, 0o644);
    const log = new AuditLog(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    log.write({ kind: 'task_start', taskId: 't1', session: 'web', prompt: 'hi' });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('truncates huge tool input', () => {
    const log = new AuditLog(dir);
    log.write({
      kind: 'tool',
      taskId: 't1',
      tool: 'Bash',
      input: 'x'.repeat(100 * 1024),
      decision: 'deny',
      reason: 'too big',
    });

    const [line] = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split('\n');
    const e = JSON.parse(line);
    expect(typeof e.input).toBe('string');
    expect(e.input.length).toBeLessThanOrEqual(8192);
    expect(e.input.endsWith('…[truncated]')).toBe(true);
  });

  it('keeps small tool input intact', () => {
    const log = new AuditLog(dir);
    log.write({
      kind: 'tool',
      taskId: 't1',
      tool: 'Read',
      input: { file_path: 'a.ts' },
      decision: 'allow',
      reason: 'ok',
    });

    const [line] = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split('\n');
    expect(JSON.parse(line).input).toBe(JSON.stringify({ file_path: 'a.ts' }));
  });
});
