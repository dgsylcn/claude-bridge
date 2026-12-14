import { execFile } from 'node:child_process';

export const ASK_TIMEOUT_MS = 120000;

export type Runner = (
  cmd: string,
  args: string[],
  timeoutMs: number,
  env?: Record<string, string>,
) => Promise<{ code: number | null; timedOut: boolean; stdout: string }>;

const HEADER = 'Claude Code (via Antigravity) wants to:\n\n';
const MAX_SUMMARY_CHARS = 1000;

const WIN_SCRIPT =
  'Add-Type -AssemblyName PresentationFramework; ' +
  "$r = [System.Windows.MessageBox]::Show($env:CLAUDE_BRIDGE_MSG,'claude-bridge','YesNo','Question','No'); " +
  'Write-Output $r';

const MAC_SCRIPT = [
  'on run argv',
  'display dialog (item 1 of argv) with title "claude-bridge" buttons {"Deny", "Allow"} default button "Deny" cancel button "Deny"',
  'end run',
];

const defaultRun: Runner = (cmd, args, timeoutMs, env) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, env: { ...process.env, ...env }, encoding: 'utf8' },
      (err, stdout) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }) | null;
        if (!e) return resolve({ code: 0, timedOut: false, stdout: String(stdout) });
        const timedOut = e.killed === true && e.signal != null;
        const code = typeof e.code === 'number' ? e.code : null;
        resolve({ code, timedOut, stdout: String(stdout ?? '') });
      },
    );
  });

// C0/C1 controls except \n, plus zero-width and bidi controls that can disguise what the dialog shows.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

function sanitize(summary: string): string {
  const cleaned = String(summary).replace(UNSAFE_CHARS, '');
  return HEADER + Array.from(cleaned).slice(0, MAX_SUMMARY_CHARS).join('');
}

/** Ask a human to approve a risky action. Never throws; any failure means false. */
export async function askHuman(
  summary: string,
  opts: { platform?: NodeJS.Platform; run?: Runner; timeoutMs?: number } = {},
): Promise<boolean> {
  try {
    const platform = opts.platform ?? process.platform;
    const run = opts.run ?? defaultRun;
    const timeoutMs = opts.timeoutMs ?? ASK_TIMEOUT_MS;
    const text = sanitize(summary);

    if (platform === 'darwin') {
      const args = MAC_SCRIPT.flatMap((l) => ['-e', l]).concat(text);
      const r = await run('osascript', args, timeoutMs);
      return !r.timedOut && r.code === 0 && r.stdout.includes('button returned:Allow');
    }
    if (platform === 'linux') {
      const r = await run(
        'zenity',
        ['--question', '--no-markup', '--default-cancel', '--title', 'claude-bridge', '--ok-label', 'Allow', '--cancel-label', 'Deny', '--text', text],
        timeoutMs,
      );
      return !r.timedOut && r.code === 0;
    }
    if (platform === 'win32') {
      const r = await run(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', WIN_SCRIPT],
        timeoutMs,
        { CLAUDE_BRIDGE_MSG: text },
      );
      return !r.timedOut && r.code === 0 && r.stdout.trim() === 'Yes';
    }
    return false;
  } catch {
    return false;
  }
}
