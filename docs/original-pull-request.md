# Original pull request: claude-bridge, a secure MCP bridge from Antigravity to Claude Code

This is the description of the pull request that first added claude-bridge (merged 2026-12-14). It is kept here because the repository was re-created from a clean history and the pull request page did not carry over.

## Summary

claude-bridge is a local **stdio MCP server**. Google Antigravity's agent can use it to drive specific Claude Code sessions that you have allowlisted. Claude Code is driven through the Claude Agent SDK, and every tool call passes a fail-closed permission gate.

- **Five MCP tools:** `send_task`, `get_status`, `get_transcript`, `stop`, `list_sessions`. Sessions are addressed by a name from your config, so Antigravity never handles raw session IDs or paths.
- **No network port.** Antigravity launches the bridge as a child process over stdio.
- **Policy gate** (`src/policy.ts`). Each tool call comes out allow, deny or risky.
  - Bash goes through an allowlist tokenizer. A lenient deny pass runs first.
  - File paths are resolved with realpath and must stay inside the session's cwd.
  - Writes to `.git`, `.claude`, `.husky`, `.vscode`, `.idea` and the root `.mcp.json` are denied.
- **Risky calls** open a native approval dialog: osascript, zenity or PowerShell. The dialog defaults to Deny, and the summary is passed via argv/env, never embedded in script text. If you don't answer within 120s, the call is denied.
- **Hardening**
  - Hooks use `onFailure:'block'`.
  - `disableSkillShellExecution` is set, and a PreSkillShellCommand hook gates skill shell commands.
  - `strictMcpConfig` is on, and prompts starting with a slash command are refused.
  - `allowedTools` and bypassPermissions are never used.
- **Limits and safety:** per-task turn, time and budget limits, per-session lock files, and a JSONL audit log (mode 0600). The config file is refused if it is group- or world-writable.

## Testing

- `npx vitest run`: 135/135 pass across 6 files.
- `npx tsc --noEmit`: clean.
- **Not tested end-to-end** against the real Claude Code CLI or Antigravity.
- The macOS and Windows dialogs were tested only with fake runners.

## Rulings I made

- **R1:** The config uses `allowedBash` and `disallowedTools`, never `allowedTools`, because SDK allow rules skip `canUseTool`.
- **R2:** The order of Bash checks is deny, then risky checks, then the segment allowlist.
- **R3:** The dialog runner returns `{code, timedOut, stdout}`.
- **R4:** The hook timeout is `ceil(askTimeout/1000)+30` s, so a pending approval isn't blocked by the hook's own timeout.
- **R5:** The hook and `canUseTool` share one verdict cache, so you never get two dialogs for one call.
- **R6:** `ls` stays allowed. It shows directory listings, not file contents.
- **R7:** A lone `&` splits a Bash command into separate segments.
- **R8:** `--output` makes a command risky.
- **R9:** A path with a `..` segment is denied for writes and risky for reads.
- **R10/R18:** Paths into protected config directories are denied, checked on the realpath, case-insensitively, at any depth.
- **R11/R16:** Arguments that escape cwd are risky: absolute paths, `~`, `..`, and `=`, `:`, `,`, `@` or `-X` followed by a path.
- **R12 (accepted residual risk):** Allowed test, build and commit commands can run arbitrary code from inside the project. The README says this plainly.
- **R13/R17/R20:** A single lenient deny pass runs first. It denies sudo, curl, wget, ssh, scp, `git … push`, and recursive `rm`.
- **R14/R19/R21:** Glob and Grep patterns that escape cwd are risky.
- **R15:** An allowlist shell-word tokenizer replaces metacharacter blocklists.
- **R22:** The dialog summary is never interpolated into script text.
- **R23:** No bridge-side cost check, because a resumed session's `total_cost_usd` is cumulative. The SDK's `maxBudgetUsd` enforces the budget instead.
- **R24:** On win32 the config permission check is skipped. The config file lives in your user profile, protected by its ACLs.
- **R25:** Skill and slash-command shell runs are disabled or gated, and leading-`/` prompts are refused.
- **R26:** `strictMcpConfig: true`.
- **R27:** Duplicate sessionIds are rejected. Tasks stop when the client disconnects. `npx tsc` is out of the default allowlist, and more dangerous flags are added.
- **R28 (parked):** The hook returns an explicit allow, which may override your own Claude Code deny rules. The README says the bridge's policy decides.
- **R29:** Commit trailers were normalized on the unpushed branch.
- **R30:** The dangerous-flag list catches any dash count, any case and 3+ letter abbreviations. It does **not** chase clustered or attached short-flag spellings such as `-cx.ini`. The README calls the list best-effort.

## Deferred items

Known minors, none blocking:

- `{curl,x}` and `env -Scurl x` come out risky (they need approval) instead of denied.
- Extglob and character-class glob forms (`@(/etc/*)`, `[/]etc`) aren't flagged. The impact is listing names only.
- Clustered or attached short flags (`-cx.ini`, `-vc x.ini`) aren't caught (R30).
- Quoted text that mentions a denied word causes a false deny, e.g. `git commit -m "push fix"`.
- The `pendingApproval` text can be stale while several approvals are pending at once.
- Finished tasks are never evicted from memory.
- A deny for a call stopped mid-approval is audited after `task_end`. This only affects ordering in the log.
- `stop()` reports "stopped" before the lock file is released.
- The prompt schema description counts characters. The registry enforces 32768 bytes.
- The `console.log` → stderr redirect in `index.ts` runs after hoisted imports.
- The audit code chmods an existing state dir to 0700. If the dir belongs to someone else this fails with EPERM, so it fails closed.
- Two bridge processes reclaiming the same stale lock at once can race. This is a single-user local tool.
- R28: your own Claude Code deny rules may not apply through the bridge.

Accepted residual risks, also in the README:

- Antigravity's agent can bypass the bridge and act on your machine directly.
- The project's own `.claude` settings and hooks still load.
- User-level Claude Code settings are not loaded.
- `@path` mentions can attach files to a prompt.

---
_Generated by [Claude Code](https://claude.ai/code/session_01At5aWp3KhddJkyfc8agxBL)_
