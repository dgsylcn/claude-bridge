# claude-bridge

## What it is

A local MCP server (stdio only, no network listener) that lets the Antigravity IDE agent hand tasks to **Claude Code sessions you have chosen in advance**. Each task resumes one of your configured Claude Code sessions in its project folder. Every tool call Claude Code makes passes a permission gate in the bridge first, and everything is written to an audit log.

Antigravity can only name a session from your list and send it plain task text. It cannot pick folders, change settings, or approve actions.

> **Status: early.** A basic round trip works: on macOS, Antigravity sent a task through the bridge, Claude Code resumed the configured session and answered, and Antigravity read the result back. That test used no tools, so the permission gate and the macOS/Windows approval dialogs have not yet been tried against real Claude Code tool calls (the dialogs have only been tested with stand-ins). The test suite (135 tests) and type-check pass. The permission gate is best-effort (see "Security notes"). Do not rely on it as your only safeguard.

## Requirements

- Node.js 20 or newer.
- Claude Code installed and logged in normally on the same machine. The bridge drives it through the Claude Agent SDK. Your user-level Claude Code settings (`~/.claude/settings.json`: model, env, `apiKeyHelper`, ...) are not loaded, so login must work without them. If tasks come back with "Not logged in", run `claude auth login` once.
- macOS, Linux or Windows. On Windows the config permission check is skipped (POSIX file modes mean nothing there); the config relies on your user profile's permissions instead.

## Install

```sh
git clone <this repo> claude-bridge && cd claude-bridge
npm install && npm run build && npm link
```

`npm link` puts `claude-bridge` on your PATH. If you skip it, see "Connect Antigravity" for the `node` form.

## Configure

1. Find a session ID. Sessions live as `<uuid>.jsonl` files under `~/.claude/projects/<encoded-project-path>/`; the filename without `.jsonl` is the ID. Or start a fresh one: run `claude` in the project, send a message, exit, and use the new file's ID. The session must belong to the same project folder you put in `cwd`.
2. Create the config (the directory and file must not be writable by group or others):

```sh
mkdir -p ~/.config/claude-bridge && chmod 700 ~/.config/claude-bridge
cp config.example.json ~/.config/claude-bridge/config.json
chmod 600 ~/.config/claude-bridge/config.json
```

3. Edit it. Example (also in [`config.example.json`](config.example.json)):

```json
{
  "sessions": {
    "my-project": {
      "sessionId": "00000000-0000-4000-8000-000000000000",
      "cwd": "/absolute/path/to/your/project"
    }
  },
  "allowedBash": ["npm test", "npm run test", "npm run build", "npm run lint",
                  "pytest", "go test", "cargo test",
                  "git status", "git diff", "git log", "git add", "git commit", "ls", "pwd"],
  "disallowedTools": [],
  "limits": { "maxTurns": 30, "maxMinutes": 20, "maxCostUsd": 2 },
  "onRisky": "deny"
}
```

| Field | Meaning |
| --- | --- |
| `sessions` | Name (lowercase letters, digits, `-`, max 64 chars) to `{ sessionId, cwd }`. `sessionId` must be a UUID, and two names may not share one. `cwd` must be an existing absolute directory; it is stored as its real path (symlinks resolved). |
| `allowedBash` | Command prefixes Claude Code may run. A command matches if its words start with the prefix words (`"git status"` matches `git status -s`). Default is the list above. |
| `disallowedTools` | Tool names passed to Claude Code as disallowed. Default empty. |
| `limits` | `maxTurns` (30), `maxMinutes` (20), `maxCostUsd` (2). All optional. |
| `onRisky` | `"deny"` (default) or `"ask"`. See "Approval dialogs". |

The bridge refuses to start if the config file or its directory is group/other-writable (not checked on Windows), or if the config is invalid. Unknown keys are invalid too, so a typo such as `allowed_bash` stops the bridge instead of being ignored. Environment overrides: `CLAUDE_BRIDGE_CONFIG` (config path), `CLAUDE_BRIDGE_STATE_DIR` (audit log and lock files).

## Connect Antigravity

Open Antigravity's MCP settings and edit the raw config (typically a file named `mcp_config.json`; the location varies by version, e.g. `~/.gemini/config/mcp_config.json` on macOS). Add:

```json
{ "mcpServers": { "claude-bridge": { "command": "claude-bridge" } } }
```

If `claude-bridge` is not on the PATH Antigravity sees, point at the build directly. Apps started from the macOS Dock usually do not see Homebrew's `/opt/homebrew/bin`, so use the full path to `node` there (`which node` shows it):

```json
{ "mcpServers": { "claude-bridge": { "command": "node", "args": ["/abs/path/to/claude-bridge/dist/index.js"] } } }
```

Restart or refresh MCP servers in Antigravity. Config errors are printed to stderr (check Antigravity's MCP server log).

## Tools

| Tool | What it does |
| --- | --- |
| `list_sessions` | Configured session names and their folders. |
| `send_task` | `session`, `prompt` (up to 32 KB of text). Starts a task and returns a `task_id` immediately. One task per session at a time (lock file); a second call is refused with "session busy". A prompt that starts with `/` (a slash command) is refused. |
| `get_status` | `running`, `blocked` (waiting on an approval dialog), `done`, `failed` or `stopped`, with a reason, turns, elapsed time, last action and `costUsd`. |
| `get_transcript` | Assistant text, tool calls with the gate's decision, tool results, final result. Pass the returned `next` as `since` to get only new entries. Transcripts are held in memory and are gone when the bridge exits. |
| `stop` | Asks the task to stop. The session may stay busy for a short while until Claude Code has shut down. |

Closing Antigravity (the MCP client disconnecting) stops every running task.

## What Claude Code may do

Every tool call gets one of three outcomes: **allow**, **deny** (always refused), or **risky**. Risky is refused when `onRisky` is `"deny"`, or put to you in a dialog when it is `"ask"`.

| Action | Outcome |
| --- | --- |
| Read, Glob, Grep, LS, TodoWrite inside the project | Allow |
| The same reads outside the project (symlinks are resolved), or any path containing `..` | Risky |
| Edit, Write, MultiEdit, NotebookEdit inside the project | Allow |
| Those writes outside the project, any path containing `..`, or no path | Deny |
| Writes inside a `.git`, `.claude`, `.husky`, `.vscode` or `.idea` folder (any depth, case-insensitive), or the root `.mcp.json` | Deny |
| Bash, when every part of the command (split on `;` `&` `\|` and newlines) starts with an `allowedBash` prefix and uses only plain characters (letters, digits, `_ - . / = : , @ + %`, spaces, and quoted text) | Allow |
| Bash with `$`, `~`, `*`, `?`, braces, parentheses, redirects, backticks, backslashes or other special characters, a part that is not on the allowlist, or an unclosed quote | Risky |
| Bash arguments that are absolute paths (`/etc/x`, also after `=`), start with `~`, contain `..` (except Go's `./...`) or `--output`, or use a known dangerous flag (`exec`, `toolexec`, `config`, `config-file`, `script-shell`, `node-options`, `userconfig`, `globalconfig`, `basetemp`, `rootdir`, `prefix`, with any number of dashes or abbreviated to 3+ letters, and `-C`/`--C`/`-c`/`--c`) | Risky |
| Bash mentioning `sudo`, `curl`, `wget`, `ssh`, `scp`, `git push`, or a recursive `rm`, anywhere in the command, even inside a quoted commit message | Deny |
| Any other tool: web access, MCP tools, sub-agents, and so on | Risky |

This flag list is best-effort: test and build tools accept more spellings (attached or clustered short flags, config files) than it can catch. Treat any allowed test, build or commit command as able to run anything — see Security notes.

If the gate itself fails, the call is denied and the task continues.

The bridge's policy decides every tool call; your own Claude Code permission rules may not apply on top of it.

## Approval dialogs

With `"onRisky": "ask"`, a risky call opens a native dialog on your machine showing the tool, its input and the reason. The task shows as `blocked` while it is open.

- macOS: `osascript` dialog.
- Linux: `zenity` (must be installed).
- Windows: PowerShell message box.

Deny is the default button. Allow runs the call; anything else denies it. Closing the dialog, no dialog tool being available, an error, or no answer within 120 seconds all count as deny.

## Limits & cost

- `maxTurns`: when reached, the task ends as `stopped` ("turn limit").
- `maxMinutes`: wall-clock limit; the task ends as `stopped` ("time limit").
- `maxCostUsd`: a per-task budget checked by Claude Code as the task runs (one expensive turn can overshoot); the task ends as `stopped` ("cost limit"). The `costUsd` in `get_status` is the session's cumulative estimate reported by Claude Code, so on a resumed session it includes earlier work and can exceed the per-task limit.

A lock left by a crashed bridge is reclaimed automatically once its process is gone or it is older than `maxMinutes` + 5 minutes.

## Audit log

`~/.local/state/claude-bridge/audit.jsonl` (or under `CLAUDE_BRIDGE_STATE_DIR`), one JSON object per line. The file and directory modes are set to 600/700 (also when they already exist). It records each task start (with the **full prompt**), each tool call with its input (cut at 8 KB) and the allow/deny decision and reason, and each task end with status, turns and cost. Tool inputs can include file contents Claude Code wrote, so treat the log as sensitive.

## Security notes

- **Do not have the same session open in a terminal while it is bridged.** Two writers on one session will conflict.
- **The bridge only governs what flows through it.** Antigravity's own agent can run terminal commands as you and edit files directly, with no gate from this project. That includes the bridge config, Antigravity's MCP config and the environment overrides above. Set Antigravity's terminal command execution and file edits to require review.
- **Test, build and commit commands can run anything you can.** With test/build commands allowed (`npm test`, `npm run build`, `pytest`, `go test`, `cargo test`) and `git commit` (runs git hooks), Claude Code can make those commands run anything you can — e.g. by editing `package.json` scripts or test files. The deny list then guards against mistakes, not against a hostile or prompt-injected task. Remove those commands from `allowedBash` if you need a hard boundary.
- **The project's own Claude Code setup still applies.** The project's `.claude` settings, hooks and `CLAUDE.md` still load and run as you; the bridge only stops them being written through it. Project MCP servers (`.mcp.json`) are not loaded (strict MCP config). Slash commands are refused and skill inline shell is disabled.
- **Prompts can read what you can.** `@path` mentions in a prompt may attach files, so treat prompts from Antigravity as able to read anything you can.
- **`ls` can list directories outside the project** (for example through a symlink inside it). It gives directory listings (names and metadata), not file contents. Remove `ls` from `allowedBash` if that matters.
- No MCP tool can approve an action or change the config. Only you can, by editing the file or answering the dialog. The config is user-only: keep it writable by you alone.
- Claude Code runs with the default permission mode, never bypass mode, and the bridge opens no network port.

## Development

```sh
npm install
npm run build     # tsc -> dist/
npm test          # vitest run
```

Layout: `src/config.ts` (config), `src/policy.ts` (the gate rules), `src/approval.ts` (dialogs), `src/tasks.ts` (tasks, locks, limits), `src/audit.ts` (log), `src/server.ts` (MCP tools), `src/index.ts` (entry).

## License

MIT. See [LICENSE](LICENSE).
