import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import type { CanUseTool, HookCallback, Options } from '@anthropic-ai/claude-agent-sdk';
import { askHuman, ASK_TIMEOUT_MS } from './approval.js';
import type { AuditEvent, AuditLog, TaskStatus } from './audit.js';
import type { BridgeConfig, SessionCfg } from './config.js';
import { decide } from './policy.js';

export type QueryFn = typeof import('@anthropic-ai/claude-agent-sdk').query;

export type TranscriptEntry =
  | { type: 'assistant'; text: string }
  | { type: 'tool_call'; tool: string; input: unknown; decision: 'allow' | 'deny'; reason: string }
  | { type: 'tool_result'; text: string }
  | { type: 'result'; text: string };

export type TaskInfo = {
  taskId: string;
  session: string;
  status: TaskStatus;
  reason?: string;
  turns: number;
  /** Session cumulative estimate reported by Claude Code; includes earlier turns of a resumed session. */
  costUsd: number;
  elapsedMs: number;
  lastAction?: string;
  pendingApproval?: string;
};

export class BridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeError';
  }
}

const MAX_PROMPT_BYTES = 32768;
const MAX_TOOL_RESULT_CHARS = 4000;
const MAX_ASSISTANT_CHARS = 8000;
const MAX_ACTION_INPUT_CHARS = 120;
const MAX_TRANSCRIPT_INPUT_CHARS = 4000;
const TRUNCATED_SUFFIX = '…[truncated]';
const REUSED_ID_REASON = 'tool-use id reused with different input';
const MAX_SUMMARY_INPUT_CHARS = 600;
const MAX_TIMER_MS = 2 ** 31 - 1; // larger setTimeout delays fire immediately
const HOOK_TIMEOUT_S = Math.ceil(ASK_TIMEOUT_MS / 1000) + 30;

type Verdict = { allow: boolean; reason: string };
type CachedVerdict = { tool: string; inputJson: string; verdict: Promise<Verdict> };
type Outcome = { status: TaskStatus; reason?: string };

type Task = {
  taskId: string;
  session: string;
  sess: SessionCfg;
  status: TaskStatus;
  reason?: string;
  turns: number;
  costUsd: number;
  startedAt: number;
  endedAt?: number;
  lastAction?: string;
  pendingApproval?: string;
  transcript: TranscriptEntry[];
  abort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  lockPath: string;
  lockContent: string;
  verdicts: Map<string, CachedVerdict>;
  /** Approval dialogs currently open; status is 'blocked' while > 0. */
  pendingAsks: number;
  /** Final status reported by a result message; applied once the run has ended and the lock is released. */
  outcome?: Outcome;
};

function defaultLockDir(): string {
  const state = process.env.CLAUDE_BRIDGE_STATE_DIR ?? path.join(os.homedir(), '.local', 'state', 'claude-bridge');
  return path.join(state, 'locks');
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function safeJson(v: unknown): string {
  try {
    return String(JSON.stringify(v));
  } catch {
    return String(v);
  }
}

/** JSON with object keys sorted at every level, so equal inputs compare equal regardless of key order. */
function stableJson(v: unknown): string {
  try {
    return String(
      JSON.stringify(v, (_k, val: unknown) =>
        isRecord(val) ? Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]])) : val,
      ),
    );
  } catch {
    return String(v);
  }
}

/** Input as stored in the transcript: the original value, or its JSON cut to MAX_TRANSCRIPT_INPUT_CHARS. */
function transcriptInput(input: unknown): unknown {
  const json = safeJson(input);
  return json.length <= MAX_TRANSCRIPT_INPUT_CHARS ? input : json.slice(0, MAX_TRANSCRIPT_INPUT_CHARS) + TRUNCATED_SUFFIX;
}

function cap(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFinished(s: TaskStatus): boolean {
  return s === 'done' || s === 'failed' || s === 'stopped';
}

/** Text of a tool_result block's content: a string or an array of {type:'text', text} blocks. */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: 'text'; text: string } => isRecord(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

export class TaskRegistry {
  private readonly tasks = new Map<string, Task>();
  private readonly query: QueryFn;
  private readonly ask: typeof askHuman;
  private readonly lockDir: string;
  private readonly now: () => number;

  constructor(
    private readonly cfg: BridgeConfig,
    private readonly audit: AuditLog,
    deps: { query?: QueryFn; ask?: typeof askHuman; lockDir?: string; now?: () => number } = {},
  ) {
    this.query = deps.query ?? sdkQuery;
    this.ask = deps.ask ?? askHuman;
    this.lockDir = deps.lockDir ?? defaultLockDir();
    this.now = deps.now ?? Date.now;
  }

  listSessions(): { name: string; cwd: string }[] {
    return Object.entries(this.cfg.sessions).map(([name, s]) => ({ name, cwd: s.cwd }));
  }

  start(session: string, prompt: string): string {
    if (!Object.hasOwn(this.cfg.sessions, session)) throw new BridgeError(`unknown session: ${session}`);
    const sess = this.cfg.sessions[session]!;
    if (typeof prompt !== 'string' || prompt.trim() === '') throw new BridgeError('prompt must not be empty');
    // A leading "/" would run a slash command (custom commands can embed shell and tool grants).
    if (prompt.trimStart().startsWith('/')) throw new BridgeError('slash commands are not allowed');
    const bytes = Buffer.byteLength(prompt, 'utf8');
    if (bytes > MAX_PROMPT_BYTES) {
      throw new BridgeError(`prompt too long: ${bytes} bytes (max ${MAX_PROMPT_BYTES})`);
    }

    const taskId = randomUUID();
    const startedAt = this.now();
    const { lockPath, lockContent } = this.acquireLock(session, taskId, startedAt);

    const task: Task = {
      taskId,
      session,
      sess,
      status: 'running',
      turns: 0,
      costUsd: 0,
      startedAt,
      transcript: [],
      abort: new AbortController(),
      lockPath,
      lockContent,
      verdicts: new Map(),
      pendingAsks: 0,
    };
    this.tasks.set(taskId, task);
    this.safeAudit({ kind: 'task_start', taskId, session, prompt });

    const ms = Math.min(this.cfg.limits.maxMinutes * 60000, MAX_TIMER_MS);
    task.timer = setTimeout(() => this.halt(task, 'time limit'), ms);

    this.run(task, prompt).catch((e) => console.error(`claude-bridge: task ${taskId} crashed: ${errMsg(e)}`));
    return taskId;
  }

  status(taskId: string): TaskInfo {
    const t = this.get(taskId);
    const info: TaskInfo = {
      taskId: t.taskId,
      session: t.session,
      status: t.status,
      turns: t.turns,
      costUsd: t.costUsd,
      elapsedMs: (t.endedAt ?? this.now()) - t.startedAt,
    };
    if (t.reason !== undefined) info.reason = t.reason;
    if (t.lastAction !== undefined) info.lastAction = t.lastAction;
    if (t.pendingApproval !== undefined) info.pendingApproval = t.pendingApproval;
    return info;
  }

  transcript(taskId: string, since = 0): { entries: TranscriptEntry[]; next: number } {
    const t = this.get(taskId);
    const from = Number.isFinite(since) && since > 0 ? Math.floor(since) : 0;
    return { entries: t.transcript.slice(from), next: t.transcript.length };
  }

  stop(taskId: string): TaskInfo {
    this.halt(this.get(taskId), 'stopped by caller');
    return this.status(taskId);
  }

  /** Halt every task that is still running or blocked (e.g. when the MCP client goes away). */
  stopAll(reason: string): void {
    for (const t of this.tasks.values()) {
      if (!isFinished(t.status)) this.halt(t, reason);
    }
  }

  // ---------- internals ----------

  private get(taskId: string): Task {
    const t = this.tasks.get(taskId);
    if (!t) throw new BridgeError(`unknown task: ${taskId}`);
    return t;
  }

  /** Mark the task stopped (unless already finished) and abort the query. */
  private halt(task: Task, reason: string): void {
    if (!isFinished(task.status)) {
      task.status = 'stopped';
      task.reason = reason;
      task.pendingApproval = undefined;
    }
    task.abort.abort();
  }

  private safeAudit(e: AuditEvent): void {
    try {
      this.audit.write(e);
    } catch (err) {
      console.error(`claude-bridge: audit write failed (${e.kind}): ${errMsg(err)}`);
    }
  }

  private async run(task: Task, prompt: string): Promise<void> {
    let thrown: unknown;
    let threw = false;
    try {
      const q = this.query({ prompt, options: this.options(task) });
      for await (const msg of q) {
        this.onMessage(task, msg);
        if (task.status === 'stopped') break;
      }
    } catch (e) {
      threw = true;
      thrown = e;
    } finally {
      if (task.timer) clearTimeout(task.timer);
      this.releaseLock(task);
      task.verdicts.clear();
      task.pendingApproval = undefined;
      if (!isFinished(task.status)) {
        const o: Outcome = task.outcome ??
          (threw ? { status: 'failed', reason: errMsg(thrown) } : { status: 'failed', reason: 'query ended without a result' });
        task.status = o.status;
        task.reason = o.reason;
      }
      task.endedAt = this.now();
      const end: AuditEvent = {
        kind: 'task_end',
        taskId: task.taskId,
        status: task.status,
        costUsd: task.costUsd,
        turns: task.turns,
      };
      if (task.reason !== undefined) end.reason = task.reason;
      this.safeAudit(end);
    }
  }

  private options(task: Task): Options {
    const canUseTool: CanUseTool = async (toolName, input, { toolUseID }) => {
      try {
        const v = await this.gate(task, toolName, input, toolUseID);
        return v.allow ? { behavior: 'allow' } : { behavior: 'deny', message: v.reason };
      } catch (e) {
        return { behavior: 'deny', message: `gate error: ${errMsg(e)}` };
      }
    };
    const hookGate: HookCallback = async (input, toolUseID) => {
      let v: Verdict;
      try {
        const h = input as { tool_name?: unknown; tool_input?: unknown; tool_use_id?: unknown };
        const id = typeof h.tool_use_id === 'string' ? h.tool_use_id : toolUseID;
        v =
          typeof h.tool_name === 'string'
            ? await this.gate(task, h.tool_name, h.tool_input, id)
            : { allow: false, reason: 'missing tool name' };
      } catch (e) {
        v = { allow: false, reason: `gate error: ${errMsg(e)}` };
      }
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: v.allow ? 'allow' : 'deny',
          permissionDecisionReason: v.reason,
        },
      };
    };
    // Skill / slash-command inline shell is disabled via settings; this hook is the fallback gate if it ever runs.
    const skillShellGate: HookCallback = async (input) => {
      let v: Verdict;
      try {
        const h = input as { tool_input?: unknown };
        const command = isRecord(h.tool_input) ? h.tool_input.command : undefined;
        v =
          typeof command === 'string'
            ? await this.evaluate(task, 'SkillShell', { command }, () => this.decideFor(task, 'Bash', { command }))
            : { allow: false, reason: 'missing skill shell command' };
      } catch (e) {
        v = { allow: false, reason: `gate error: ${errMsg(e)}` };
      }
      return {
        hookSpecificOutput: {
          hookEventName: 'PreSkillShellCommand',
          permissionDecision: v.allow ? 'allow' : 'deny',
          permissionDecisionReason: v.reason,
        },
      };
    };
    return {
      resume: task.sess.sessionId,
      cwd: task.sess.cwd,
      permissionMode: 'default',
      settingSources: ['project'],
      settings: { disableSkillShellExecution: true },
      strictMcpConfig: true,
      disallowedTools: [...this.cfg.disallowedTools],
      maxTurns: this.cfg.limits.maxTurns,
      maxBudgetUsd: this.cfg.limits.maxCostUsd,
      abortController: task.abort,
      canUseTool,
      hooks: {
        PreToolUse: [{ hooks: [hookGate], timeout: HOOK_TIMEOUT_S, onFailure: 'block' }],
        PreSkillShellCommand: [{ hooks: [skillShellGate], timeout: HOOK_TIMEOUT_S, onFailure: 'block' }],
      },
    };
  }

  /**
   * Shared gate for the PreToolUse hook and canUseTool. One verdict per tool-use id, so a call is asked and
   * logged once; a reused id with a different tool or input is denied (and recorded) instead of reusing the verdict.
   */
  private gate(task: Task, tool: string, input: unknown, toolUseId: string | undefined): Promise<Verdict> {
    if (toolUseId === undefined) return this.evaluate(task, tool, input, () => this.decideFor(task, tool, input));
    const inputJson = stableJson(input);
    const cached = task.verdicts.get(toolUseId);
    if (cached) {
      if (cached.tool === tool && cached.inputJson === inputJson) return cached.verdict;
      return this.evaluate(task, tool, input, async () => ({ allow: false, reason: REUSED_ID_REASON }));
    }
    const verdict = this.evaluate(task, tool, input, () => this.decideFor(task, tool, input));
    task.verdicts.set(toolUseId, { tool, inputJson, verdict });
    return verdict;
  }

  /** Decide, record and audit one tool call. Never rejects; any failure is a deny. */
  private async evaluate(task: Task, tool: string, input: unknown, decideFn: () => Promise<Verdict>): Promise<Verdict> {
    let v: Verdict;
    try {
      v = await decideFn();
      this.audit.write({ kind: 'tool', taskId: task.taskId, tool, input, decision: v.allow ? 'allow' : 'deny', reason: v.reason });
    } catch (e) {
      v = { allow: false, reason: `gate error: ${errMsg(e)}` };
      this.safeAudit({ kind: 'tool', taskId: task.taskId, tool, input, decision: 'deny', reason: v.reason });
    }
    try {
      task.transcript.push({
        type: 'tool_call',
        tool,
        input: transcriptInput(input),
        decision: v.allow ? 'allow' : 'deny',
        reason: v.reason,
      });
      task.lastAction = `${tool}: ${safeJson(input).slice(0, MAX_ACTION_INPUT_CHARS)}`;
    } catch (e) {
      console.error(`claude-bridge: transcript update failed: ${errMsg(e)}`);
    }
    return v;
  }

  private async decideFor(task: Task, tool: string, input: unknown): Promise<Verdict> {
    if (isFinished(task.status) || task.abort.signal.aborted) return { allow: false, reason: 'task is not running' };
    if (!isRecord(input)) return { allow: false, reason: 'tool input is not an object' };

    const d = decide(tool, input, { cwd: task.sess.cwd, allowedBash: this.cfg.allowedBash });
    if (d.behavior === 'allow') return { allow: true, reason: 'allowed by policy' };
    if (d.behavior === 'deny') return { allow: false, reason: d.reason };
    if (this.cfg.onRisky !== 'ask') return { allow: false, reason: `risky (onRisky=deny): ${d.reason}` };

    const summary = `[${task.session}] ${tool}: ${safeJson(input).slice(0, MAX_SUMMARY_INPUT_CHARS)}\nReason: ${d.reason}`;
    task.pendingAsks++;
    if (task.status === 'running') task.status = 'blocked';
    task.pendingApproval = summary;
    let approved = false;
    try {
      approved = (await this.ask(summary)) === true;
    } finally {
      task.pendingAsks--;
      if (task.pendingAsks === 0) {
        if (task.status === 'blocked') task.status = 'running';
        task.pendingApproval = undefined;
      }
    }
    if (isFinished(task.status) || task.abort.signal.aborted) return { allow: false, reason: 'task is not running' };
    return approved
      ? { allow: true, reason: `approved by human (risky: ${d.reason})` }
      : { allow: false, reason: `denied by human (risky: ${d.reason})` };
  }

  private onMessage(task: Task, msg: unknown): void {
    if (!isRecord(msg)) return;
    const content = isRecord(msg.message) ? msg.message.content : undefined;

    if (msg.type === 'assistant') {
      task.turns++;
      if (!Array.isArray(content)) return;
      for (const b of content) {
        if (isRecord(b) && b.type === 'text' && typeof b.text === 'string') {
          task.transcript.push({ type: 'assistant', text: cap(b.text, MAX_ASSISTANT_CHARS) });
        }
      }
      return;
    }

    if (msg.type === 'user') {
      if (!Array.isArray(content)) return;
      for (const b of content) {
        if (isRecord(b) && b.type === 'tool_result') {
          task.transcript.push({ type: 'tool_result', text: cap(toolResultText(b.content), MAX_TOOL_RESULT_CHARS) });
        }
      }
      return;
    }

    if (msg.type === 'result') {
      if (typeof msg.total_cost_usd === 'number') task.costUsd = msg.total_cost_usd;
      if (typeof msg.num_turns === 'number') task.turns = Math.max(task.turns, msg.num_turns);
      if (msg.subtype === 'success') {
        task.transcript.push({ type: 'result', text: cap(typeof msg.result === 'string' ? msg.result : '', MAX_ASSISTANT_CHARS) });
        task.outcome = { status: 'done' };
      } else if (msg.subtype === 'error_max_turns') {
        task.outcome = { status: 'stopped', reason: 'turn limit' };
      } else if (msg.subtype === 'error_max_budget_usd') {
        task.outcome = { status: 'stopped', reason: 'cost limit' };
      } else {
        task.outcome = { status: 'failed', reason: String(msg.subtype ?? 'unknown error') };
      }
      // No bridge-side cost check: total_cost_usd is session-cumulative on a resumed session.
      // The budget is enforced by the SDK's maxBudgetUsd, which counts only this query's spend.
    }
  }

  // ---------- locks ----------

  private acquireLock(session: string, taskId: string, startedAt: number): { lockPath: string; lockContent: string } {
    try {
      fs.mkdirSync(this.lockDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.lockDir, 0o700);
    } catch (e) {
      throw new BridgeError(`cannot prepare lock dir ${this.lockDir}: ${errMsg(e)}`);
    }
    const lockPath = path.join(this.lockDir, `${session}.lock`);
    const lockContent = JSON.stringify({ pid: process.pid, startedAt, taskId });

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fd = fs.openSync(lockPath, 'wx', 0o600);
        try {
          fs.writeSync(fd, lockContent);
        } finally {
          fs.closeSync(fd);
        }
        return { lockPath, lockContent };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new BridgeError(`cannot create lock ${lockPath}: ${errMsg(e)}`);
        }
      }
      let existing: string;
      try {
        existing = fs.readFileSync(lockPath, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; // released meanwhile; retry
        throw new BridgeError(`cannot read lock ${lockPath}: ${errMsg(e)}`);
      }
      if (!this.isStale(existing)) throw new BridgeError(`session busy: ${session}`);
      try {
        // Re-check just before removing so we don't delete a lock someone else just took.
        if (fs.readFileSync(lockPath, 'utf8') === existing) fs.unlinkSync(lockPath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new BridgeError(`cannot reclaim stale lock ${lockPath}: ${errMsg(e)}`);
        }
      }
    }
    throw new BridgeError(`session busy: ${session}`);
  }

  private isStale(content: string): boolean {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return true;
    }
    if (!isRecord(parsed)) return true;
    const { pid, startedAt } = parsed;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return true;
    if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return true;
    if (this.now() - startedAt > (this.cfg.limits.maxMinutes + 5) * 60000) return true;
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }

  private releaseLock(task: Task): void {
    try {
      if (fs.readFileSync(task.lockPath, 'utf8') === task.lockContent) fs.unlinkSync(task.lockPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`claude-bridge: cannot release lock ${task.lockPath}: ${errMsg(e)}`);
      }
    }
  }
}
