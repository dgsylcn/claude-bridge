# claude-bridge — design

Status: approved (2026-12-13)

## Intent

Let the Antigravity agent hand coding work to a specific local Claude Code
session and get the results back, so Antigravity orchestrates and Claude Code
executes in the user's repo, without copy-pasting prompts between them. It must
be locked down: only the sessions and folders the user names can be driven, and
risky actions never happen silently.

## Goals

- Antigravity can send a task to an allowlisted Claude Code session, see its
  progress, read what it did, and stop it.
- Every instruction and every action is recorded in a local audit log.
- Hard limits on turns, wall-clock time and cost per task.

## Non-goals

- Typing into a Claude Code TUI that is already open in a terminal (not
  possible from outside; the bridge resumes the session's conversation by ID).
- Remote / networked control. Local machine only.
- A general multi-session orchestrator or UI.

## Anti-goals (failure even if it "works")

- Any path that runs Claude Code with permission bypass.
- Antigravity (or text it relays) being able to change the bridge's config,
  widen the allowlist, or approve its own risky actions through the bridge.
- Opening a network port.

## Approaches considered

1. **Local stdio MCP server wrapping the Claude Agent SDK** (chosen). Antigravity
   launches it as an MCP server; it drives Claude Code via the SDK with `resume`,
   `cwd`, tool allow/deny lists and a `canUseTool` gate. No port, structured
   streaming output, fine-grained permission hook.
2. Same server shelling out to `claude -p --resume … --output-format stream-json`.
   Fewer dependencies but coarser permission control (no per-call hook) and
   brittle output parsing. Kept as a fallback only.
3. `claude mcp serve` (Claude Code exposes its own tools over MCP). Gives
   Antigravity Claude Code's *tools*, not the Claude Code *agent* or a session —
   doesn't meet the goal.

## Design

**Shape:** TypeScript (Node ≥ 20) package `claude-bridge`, run by Antigravity
as a stdio MCP server. Dependencies: `@modelcontextprotocol/sdk`,
`@anthropic-ai/claude-agent-sdk`, a schema validator (zod).

**MCP tools exposed to Antigravity:**

| Tool | Does |
|---|---|
| `send_task(session, prompt)` | Starts a task on an allowlisted session (resumes it by ID in its configured folder). Returns a `task_id` immediately; runs in background. |
| `get_status(task_id)` | running / done / failed / stopped / blocked, turns used, cost so far, elapsed time, last action. |
| `get_transcript(task_id, since?)` | Assistant messages, tool calls and results, final answer. |
| `stop(task_id)` | Aborts the task. |
| `list_sessions()` | The allowlisted session names (not IDs' secrets, just name + folder). |

No tool can edit config, approve actions, or touch the allowlist.

**Config** (`~/.config/claude-bridge/config.json`, created/edited by the user
only; bridge refuses to start if the file or its directory is writable by
group/others):

- `sessions`: name → `{ sessionId, cwd }`. `cwd` must be an absolute path to an
  existing directory.
- `allowedTools` / `disallowedTools`: passed to the SDK. Default allows read,
  search, edit/write inside `cwd`, and a short list of safe Bash commands
  (tests, build, `git status/diff/add/commit`).
- `limits`: `maxTurns` (default 30), `maxMinutes` (default 20),
  `maxCostUsd` (default 2.00).
- `onRisky`: `"deny"` (default) or `"ask"`.

**Permission gate** (`canUseTool`):

- Permission mode is never `bypassPermissions`.
- Always refused: writes/edits outside `cwd` (after resolving symlinks),
  `git push`, `rm -rf`, `sudo`, `curl`/`wget`, and any Bash not on the allowlist.
- "Risky" = anything not explicitly allowed. With `onRisky: "deny"` it's
  refused with a message Claude Code sees. With `"ask"` the task goes to
  `blocked` and the bridge shows a native OS dialog (macOS `osascript`,
  Linux `zenity`, Windows PowerShell) describing the exact action; the human
  clicks Allow/Deny. No MCP tool can answer it. Dialog times out → deny.

**Prompt containment:** the prompt from Antigravity is passed only as the user
message for that turn. It cannot set options, tools, folder or session. Inputs
are schema-validated and size-capped (e.g. 32 KB).

**Concurrency:** one running task per session, enforced with a lock file. A
second `send_task` on a busy session is refused. Docs tell the user not to have
the same session open in a terminal while the bridge drives it.

**Audit log:** append-only JSONL at `~/.local/state/claude-bridge/audit.jsonl`
(owner-only permissions): timestamp, task_id, session, prompt, each tool call
with its allow/deny decision and reason, final status, cost.

**Limits:** turns and cost passed to the SDK where supported, and also enforced
by the bridge; wall-clock enforced by an abort timer. Hitting a limit ends the
task as `stopped` with the reason.

## Honest limit (goes in the README)

The bridge controls what flows *through* it. Antigravity's own agent can run
terminal commands as the same user, so it could bypass the bridge entirely.
For real protection the user should keep Antigravity's terminal auto-run off /
on review. The bridge doesn't pretend otherwise.

## Calls made by Claude (user can override)

- Hands-off by default (risky actions denied); "ask" mode via native dialog is
  opt-in. The user hadn't answered the "watch vs hands-off" question.
- TypeScript + Agent SDK; CLI shell-out as fallback only.
- Default limits above.

## Left to the builder

- Exact Agent SDK option names (verify against current SDK docs).
- Antigravity MCP config snippet for the README.
- Tests: config validation, permission gate (path escape, symlinks, Bash
  allowlist), lock contention, limit enforcement, audit log content — with the
  SDK mocked.
