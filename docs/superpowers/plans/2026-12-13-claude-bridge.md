# claude-bridge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local stdio MCP server that lets Antigravity send tasks to allowlisted Claude Code sessions under a strict permission gate, with limits and an audit log.

**Architecture:** Antigravity launches `claude-bridge` over stdio. Each `send_task` runs one Agent SDK `query()` that resumes the configured session in its folder; every tool call passes through a `PreToolUse` hook (and `canUseTool` as backstop) driven by a pure policy function. A task registry holds state, transcript, limits and locks; an append-only JSONL audit log records everything.

**Tech Stack:** TypeScript (ESM, Node ≥ 20), `@anthropic-ai/claude-agent-sdk` ^0.3.346, `@modelcontextprotocol/sdk` ^1.32, `zod` ^4, `vitest`.

**Spec:** `docs/superpowers/specs/2026-12-13-claude-bridge-design.md`

## Global Constraints

- Never pass `permissionMode: 'bypassPermissions'`; always `permissionMode: 'default'`.
- No network listener of any kind; stdio transport only.
- Gate = `hooks.PreToolUse` with `onFailure: 'block'` **and** `canUseTool`, both calling the same `decide()`. Do **not** pass `allowedTools` to the SDK (allow rules skip `canUseTool`); pass the config's `disallowedTools` through.
- Config path `~/.config/claude-bridge/config.json`; refuse to start if file or its dir has group/other write bit (`mode & 0o022`). Override path via env `CLAUDE_BRIDGE_CONFIG` (tests only use this).
- Audit log `~/.local/state/claude-bridge/audit.jsonl`, file mode `0o600`, dir `0o700`. Override dir via env `CLAUDE_BRIDGE_STATE_DIR`.
- Defaults: `maxTurns` 30, `maxMinutes` 20, `maxCostUsd` 2.00, `onRisky` `"deny"`.
- Prompt cap 32 KB (32768 bytes UTF-8); session name `^[a-z0-9][a-z0-9-]{0,63}$`.
- Nothing ever writes to stdout except the MCP transport (logs go to stderr).

## Review Focus

1. **Path escape via `..`, symlinks, or absolute paths in Edit/Write/NotebookEdit** — must deny anything that resolves outside `cwd`, including a symlink inside `cwd` pointing out, and paths of files that don't exist yet (resolve the nearest existing parent). Tests in Task 3.
2. **Compound Bash commands** (`npm test && curl x`, `git status; rm -rf /`, `$(…)`, backticks, pipes into `sh`, redirects `>` outside cwd) — must deny unless *every* segment is allowlisted; any `$(`, backtick, `>`/`>>`, `|` into `sh|bash|zsh` is risky outright. Tests in Task 3.
3. **Unknown / new tool names** (e.g. `WebFetch`, `mcp__*`, `Task`/`Agent`) — default is risky, never allowed. Tests in Task 3.
4. **Second `send_task` on a busy session, and a stale lock after a crash** — second call refused with clear error; lock older than `maxMinutes + 5` or whose pid is dead is reclaimed. Tests in Task 5.
5. **Hook throws / approval dialog unavailable or times out** — action denied, task continues. Tests in Task 3 (`decide` never throws to caller; wrapper denies on error) and Task 4 (no dialog binary ⇒ deny).

---

## File Structure

```
package.json, tsconfig.json, vitest.config.ts, .gitignore
src/config.ts        load + validate config, permission check
src/policy.ts        decide(tool, input, ctx) -> Decision  (pure, no I/O except realpath)
src/approval.ts      native OS dialog for onRisky:"ask"
src/audit.ts         append-only JSONL logger
src/tasks.ts         TaskRegistry: state, transcript, locks, limits, runs query()
src/server.ts        MCP tool registration (schemas → registry)
src/index.ts         entry: load config, build registry, connect stdio
test/*.test.ts       one per src module
README.md            install, Antigravity config, security notes
```

---

### Task 1: Scaffold + config loader

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `src/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type SessionCfg = { sessionId: string; cwd: string };
  export type Limits = { maxTurns: number; maxMinutes: number; maxCostUsd: number };
  export type BridgeConfig = {
    sessions: Record<string, SessionCfg>;
    allowedBash: string[];        // command prefixes, e.g. "npm test", "git status"
    disallowedTools: string[];
    limits: Limits;
    onRisky: 'deny' | 'ask';
  };
  export function configPath(): string;            // env CLAUDE_BRIDGE_CONFIG or ~/.config/claude-bridge/config.json
  export function loadConfig(path?: string): BridgeConfig; // throws ConfigError
  export class ConfigError extends Error {}
  export const DEFAULT_ALLOWED_BASH: string[];
  ```

- [ ] **Step 1: Scaffold.** `package.json` with `"type":"module"`, `"bin": {"claude-bridge":"dist/index.js"}`, scripts `build: tsc`, `test: vitest run`, deps/devDeps per Tech Stack + `typescript`, `@types/node`. `tsconfig`: `target ES2022`, `module NodeNext`, `strict`, `outDir dist`. `.gitignore`: `node_modules dist`. Run `npm install`.

- [ ] **Step 2: Write failing tests** in `test/config.test.ts` (write configs into a `fs.mkdtempSync` dir, chmod dir `0o700`, file `0o600`):
  - `loads valid config and fills defaults` → minimal `{sessions:{web:{sessionId:"<uuid>",cwd:<tmpdir>}}}` gives `limits` `{maxTurns:30,maxMinutes:20,maxCostUsd:2}`, `onRisky:"deny"`, `allowedBash` equal to `DEFAULT_ALLOWED_BASH`.
  - `rejects group-writable file` (chmod `0o620`) → throws `ConfigError` matching `/permissions/`.
  - `rejects group-writable directory` (dir `0o770`) → `ConfigError`.
  - `rejects relative cwd` / `rejects non-existent cwd` → `ConfigError`.
  - `rejects bad session name` (`"Web App"`) → `ConfigError`.
  - `rejects non-uuid sessionId` → `ConfigError`.
  - `rejects onRisky other than deny|ask` → `ConfigError`.
  - `stores cwd as realpath` (cwd given via a symlink) → `sessions.web.cwd === fs.realpathSync(target)`.

- [ ] **Step 3: Run** `npx vitest run test/config.test.ts` → FAIL (module not found).

- [ ] **Step 4: Implement `src/config.ts`.** zod schema; `DEFAULT_ALLOWED_BASH = ["npm test","npm run test","npm run build","npm run lint","npx tsc","pytest","go test","cargo test","git status","git diff","git log","git add","git commit","ls","pwd"]`. Permission check via `fs.statSync(...).mode & 0o022` on file and dir.

- [ ] **Step 5: Run** `npx vitest run test/config.test.ts` → PASS.

- [ ] **Step 6: Commit** `git add -A && git commit -m "Scaffold project and config loader"`

---

### Task 2: Audit log

**Files:** Create `src/audit.ts`; Test `test/audit.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type AuditEvent =
    | { kind: 'task_start'; taskId: string; session: string; prompt: string }
    | { kind: 'tool'; taskId: string; tool: string; input: unknown; decision: 'allow'|'deny'; reason: string }
    | { kind: 'task_end'; taskId: string; status: TaskStatus; reason?: string; costUsd: number; turns: number };
  export type TaskStatus = 'running'|'blocked'|'done'|'failed'|'stopped';
  export class AuditLog {
    constructor(dir?: string);         // default env CLAUDE_BRIDGE_STATE_DIR or ~/.local/state/claude-bridge
    write(e: AuditEvent): void;        // sync append of JSON + "\n" with { ts: ISO string, ...e }
  }
  ```

- [ ] **Step 1: Failing tests:**
  - `appends one JSON line per event with ts` → two writes ⇒ file has 2 lines, each `JSON.parse`s, has `ts` and `kind`.
  - `creates dir 0700 and file 0600` → `stat.mode & 0o777` equals `0o700` / `0o600`.
  - `truncates huge tool input` → input of 100 KB string is stored as a string ≤ 8192 chars ending in `…[truncated]`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** with `fs.mkdirSync(dir,{recursive:true,mode:0o700})`, `fs.appendFileSync(path, line, {mode:0o600})`; stringify input, cap at 8192.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `"Add audit log"`

---

### Task 3: Policy (the gate)

**Files:** Create `src/policy.ts`; Test `test/policy.test.ts`

**Interfaces:**
- Consumes: `BridgeConfig['allowedBash']` from Task 1.
- Produces:
  ```ts
  export type Decision = { behavior: 'allow' } | { behavior: 'deny'; reason: string } | { behavior: 'risky'; reason: string };
  export type PolicyCtx = { cwd: string /* realpath */; allowedBash: string[] };
  export function decide(tool: string, input: Record<string, unknown>, ctx: PolicyCtx): Decision; // never throws: internal error ⇒ deny
  export function isInside(cwd: string, p: string): boolean;
  ```
  `deny` = always refused, never asked. `risky` = refused under `onRisky:"deny"`, asked under `"ask"`.

Rules (in order):
1. Read-only tools `Read`, `Glob`, `Grep`, `LS`, `TodoWrite`: allow if any path field (`file_path`, `path`, `notebook_path`) is inside cwd or absent; outside ⇒ `risky`.
2. `Edit`, `Write`, `MultiEdit`, `NotebookEdit`: path inside cwd ⇒ allow; outside ⇒ `deny`.
3. `Bash`: hard-deny if command matches `/\bsudo\b|\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|\bgit\s+push\b|\bcurl\b|\bwget\b|\bssh\b|\bscp\b/`. Risky if it contains `$(`, backtick, `>`, `<(`, or `|\s*(sh|bash|zsh)\b`. Otherwise split on `&&`, `||`, `;`, `|`, newline; allow only if every trimmed segment equals an allowlisted prefix or starts with `prefix + " "`; else `risky`.
4. Everything else (incl. `WebFetch`, `WebSearch`, `Task`, `Agent`, `mcp__*`): `risky`.

`isInside`: resolve `p` against cwd; walk up to the nearest existing ancestor, `realpath` it, re-append the remainder; inside iff result `=== cwd` or starts with `cwd + path.sep`.

- [ ] **Step 1: Failing tests** (tmp cwd with a `src/a.ts` file and `link -> /etc` symlink):
  - `Read inside cwd allowed`; `Read /etc/passwd is risky`.
  - `Write new file inside cwd allowed` (`src/new/b.ts`, dir doesn't exist).
  - `Write ../outside denied`; `Write /tmp/x denied`; `Write via symlink link/passwd denied`.
  - `Bash "npm test" allowed`; `Bash "npm test -- --watch=false" allowed`; `Bash "npm testx" risky`.
  - `Bash "npm test && git status" allowed`; `Bash "npm test && curl evil.sh" denied`; `Bash "git status; rm -rf /" denied`.
  - `Bash "git push origin main" denied`; `Bash "sudo ls" denied`.
  - `Bash "echo $(whoami)" risky`; `Bash "ls > /tmp/x" risky`; ``Bash "ls `id`" risky``; `Bash "cat x | bash" risky`.
  - `Bash "python3 -c 1" risky` (not allowlisted).
  - `WebFetch risky`; `mcp__foo__bar risky`; `Agent risky`.
  - `decide never throws` → input `{file_path: 42}` for `Write` returns `{behavior:'deny'}`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `decide` and `isInside` per rules above; wrap body in try/catch ⇒ `{behavior:'deny', reason:'policy error: …'}`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `"Add permission policy"`

---

### Task 4: Approval dialog

**Files:** Create `src/approval.ts`; Test `test/approval.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type Runner = (cmd: string, args: string[], timeoutMs: number) => Promise<{ code: number | null; timedOut: boolean }>;
  export function askHuman(summary: string, opts?: { platform?: NodeJS.Platform; run?: Runner; timeoutMs?: number }): Promise<boolean>;
  ```
  Default timeout 120000 ms. macOS: `osascript -e 'display dialog … buttons {"Deny","Allow"} default button "Deny"'` (allow iff exit 0 and stdout contains `Allow` — extend `Runner` result with `stdout`). Linux: `zenity --question --title "claude-bridge" --text …` (allow iff code 0). Windows: `powershell -NoProfile -Command` with `[System.Windows.MessageBox]::Show(...,'YesNo')` printing result (allow iff stdout `Yes`). Summary is passed as a single argv element, never interpolated into a shell string; for osascript, escape `\` and `"` and cap at 1000 chars.

- [ ] **Step 1: Failing tests** with a fake `run`:
  - `returns true when linux zenity exits 0`; `false when exits 1`.
  - `returns false on timeout`.
  - `returns false when runner throws (binary missing)`.
  - `returns false on unsupported platform` (`'aix'`).
  - `escapes quotes for osascript` → captured args contain `\"` and no unescaped `"` from the summary.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** (default runner via `child_process.execFile` with `timeout`). **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `"Add native approval dialog"`

---

### Task 5: Task registry (runs Claude Code)

**Files:** Create `src/tasks.ts`; Test `test/tasks.test.ts`

**Interfaces:**
- Consumes: `BridgeConfig`, `AuditLog`, `TaskStatus`, `decide`, `askHuman`.
- Produces:
  ```ts
  export type QueryFn = typeof import('@anthropic-ai/claude-agent-sdk').query;
  export type TranscriptEntry =
    | { type: 'assistant'; text: string }
    | { type: 'tool_call'; tool: string; input: unknown; decision: 'allow'|'deny'; reason: string }
    | { type: 'tool_result'; text: string }
    | { type: 'result'; text: string };
  export type TaskInfo = { taskId: string; session: string; status: TaskStatus; reason?: string;
                           turns: number; costUsd: number; elapsedMs: number; lastAction?: string; pendingApproval?: string };
  export class BridgeError extends Error {}
  export class TaskRegistry {
    constructor(cfg: BridgeConfig, audit: AuditLog, deps?: { query?: QueryFn; ask?: typeof askHuman; lockDir?: string; now?: () => number });
    start(session: string, prompt: string): string;  // returns taskId (crypto.randomUUID); throws BridgeError
    status(taskId: string): TaskInfo;                 // throws BridgeError on unknown id
    transcript(taskId: string, since?: number): { entries: TranscriptEntry[]; next: number };
    stop(taskId: string): TaskInfo;
    listSessions(): { name: string; cwd: string }[];
  }
  ```

Behavior:
- `start`: validate name exists, prompt ≤ 32768 bytes and non-empty, acquire lock `lockDir/<session>.lock` with `fs.openSync(…,'wx')` containing `{pid, startedAt}`; if exists and (pid dead via `process.kill(pid,0)` throws, or older than `maxMinutes+5` min) reclaim, else throw `BridgeError("session busy")`. Default `lockDir` = state dir `/locks`.
- Calls `query({ prompt, options: { resume: sessionId, cwd, permissionMode: 'default', settingSources: ['project'], disallowedTools, maxTurns, maxBudgetUsd: maxCostUsd, abortController, canUseTool: gate, hooks: { PreToolUse: [{ hooks: [hookGate], onFailure: 'block' }] } } })`.
- `gate`/`hookGate` share one function: `decide` → `allow` ⇒ allow; `deny` ⇒ deny with reason; `risky` ⇒ if `onRisky==='ask'` set status `blocked` + `pendingApproval`, `await ask(summary)`, restore `running`; else deny. Each decision → transcript `tool_call` + audit `tool`. Hook returns `{ hookSpecificOutput: { hookEventName:'PreToolUse', permissionDecision, permissionDecisionReason } }`.
- `lastAction` = `"<tool>: <first 120 chars of input>"` of the latest tool_call.
- Message loop: `assistant` text blocks → `assistant` entries, increment `turns` per assistant message; `user` tool_result blocks → `tool_result` (text capped 4000 chars); `result` → set `costUsd = total_cost_usd`, `subtype==='success'` ⇒ `done` + `result` entry, `error_max_turns`/`error_max_budget_usd` ⇒ `stopped` with reason, other ⇒ `failed`.
- Wall clock: `setTimeout(maxMinutes*60000)` ⇒ abort, status `stopped`, reason `time limit`. Also stop if `costUsd > maxCostUsd` on any result.
- `stop`: abort ⇒ `stopped`, reason `stopped by caller`. Thrown errors from the loop ⇒ `failed` with message unless already `stopped`.
- Always (finally): release lock, clear timer, audit `task_end`.

- [ ] **Step 1: Failing tests** with a fake `query` (async generator yielding scripted SDK messages; it records the `options` it got and can invoke `options.canUseTool` / the PreToolUse hook):
  - `passes safe options to query` → captured options have `resume`, realpath `cwd`, `permissionMode:'default'`, no `allowedTools`, `hooks.PreToolUse[0].onFailure==='block'`, `maxTurns:30`, `maxBudgetUsd:2`.
  - `unknown session throws`; `empty prompt throws`; `prompt over 32768 bytes throws`.
  - `second start on busy session throws "session busy"`; `stale lock with dead pid is reclaimed`.
  - `success result ⇒ done with cost and transcript entries in order`.
  - `error_max_turns ⇒ stopped with reason`.
  - `risky tool with onRisky deny ⇒ denied, ask not called`.
  - `risky tool with onRisky ask ⇒ status blocked while ask pending, then allow when ask resolves true`.
  - `hook gate denies Write outside cwd and audit has decision deny`.
  - `stop() aborts ⇒ status stopped, lock released`.
  - `time limit` (inject `maxMinutes` small via cfg + fake timers) ⇒ `stopped`, reason `time limit`.
  - `transcript(since)` returns only newer entries and `next`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `"Add task registry driving Claude Code"`

---

### Task 6: MCP server + entry point

**Files:** Create `src/server.ts`, `src/index.ts`; Test `test/server.test.ts`

**Interfaces:**
- Consumes: `TaskRegistry`.
- Produces: `export function buildServer(reg: TaskRegistry): McpServer;` registering via `server.registerTool(name, { description, inputSchema }, handler)`:
  - `send_task` `{ session: string(regex), prompt: string(max 32768) }` → `{ task_id }`
  - `get_status` `{ task_id: string uuid }` → `TaskInfo`
  - `get_transcript` `{ task_id, since?: int ≥ 0 }` → `{ entries, next }`
  - `stop` `{ task_id }` → `TaskInfo`
  - `list_sessions` `{}` → `{ sessions }`
  Results as `{ content: [{ type:'text', text: JSON.stringify(x) }] }`; `BridgeError` ⇒ `{ isError: true, content:[{type:'text', text: message}] }`. Tool descriptions state that prompts are task text only and cannot change settings.
- `src/index.ts`: `#!/usr/bin/env node`; `loadConfig()` (on `ConfigError` print to stderr, exit 1), `new AuditLog()`, `new TaskRegistry(cfg, audit)`, `buildServer(reg).connect(new StdioServerTransport())`. Redirect `console.log` to stderr.

- [ ] **Step 1: Failing tests** using `InMemoryTransport.createLinkedPair()` + MCP `Client` with a registry built on a fake query:
  - `lists exactly five tools` with the names above (no approve/config tool).
  - `send_task then get_status returns running/done`.
  - `send_task with bad session name returns isError`.
  - `get_status unknown id returns isError`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `npm test && npm run build` → all PASS, `dist/index.js` exists.
- [ ] **Step 5: Smoke:** `CLAUDE_BRIDGE_CONFIG=/nonexistent node dist/index.js` → exits 1 with config error on stderr, nothing on stdout.
- [ ] **Step 6: Commit** `"Add MCP server and entry point"`

---

### Task 7: README

**Files:** Create `README.md`, `config.example.json`

- [ ] **Step 1:** Write README: what it is; install (`npm install && npm run build && npm link`); how to find a session ID (`ls ~/.claude/projects/<dir>/` — the `.jsonl` filenames; or `/status` in Claude Code); create config with `chmod 600`; Antigravity MCP config snippet:
  ```json
  { "mcpServers": { "claude-bridge": { "command": "claude-bridge" } } }
  ```
  (users paste via Antigravity's MCP settings → "View raw config"); the five tools; `onRisky` modes; where the audit log lives; **Security notes**: don't have the same session open in a terminal while bridged; the bridge only governs what flows through it — keep Antigravity's terminal auto-execution off/on review, since its agent can run commands as you directly; config is user-only and no MCP tool can change it.
- [ ] **Step 2:** `config.example.json` matching Task 1 schema; test `example config parses` added to `test/config.test.ts` (copy to tmp, swap cwd to tmp dir) → PASS.
- [ ] **Step 3: Commit** `"Add README and example config"`
