import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type TaskStatus = 'running' | 'blocked' | 'done' | 'failed' | 'stopped';

export type AuditEvent =
  | { kind: 'task_start'; taskId: string; session: string; prompt: string }
  | {
      kind: 'tool';
      taskId: string;
      tool: string;
      input: unknown;
      decision: 'allow' | 'deny';
      reason: string;
    }
  | {
      kind: 'task_end';
      taskId: string;
      status: TaskStatus;
      reason?: string;
      costUsd: number;
      turns: number;
    };

const MAX_INPUT_CHARS = 8192;
const TRUNCATED_SUFFIX = '…[truncated]';

function defaultDir(): string {
  return process.env.CLAUDE_BRIDGE_STATE_DIR ?? path.join(os.homedir(), '.local', 'state', 'claude-bridge');
}

function capInput(input: unknown): string {
  const s = String(JSON.stringify(input) ?? null);
  if (s.length <= MAX_INPUT_CHARS) return s;
  return s.slice(0, MAX_INPUT_CHARS - TRUNCATED_SUFFIX.length) + TRUNCATED_SUFFIX;
}

/** Append-only JSONL audit log. Writes are synchronous so every event is on disk before the caller moves on. */
export class AuditLog {
  private readonly file: string;

  constructor(dir: string = defaultDir()) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, 'audit.jsonl');
  }

  write(e: AuditEvent): void {
    const event = e.kind === 'tool' ? { ...e, input: capInput(e.input) } : e;
    const line = JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n';
    fs.appendFileSync(this.file, line, { mode: 0o600 });
  }
}
