import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { askHuman, ASK_TIMEOUT_MS, type Runner } from '../src/approval.js';

type Call = { cmd: string; args: string[]; timeoutMs: number; env?: Record<string, string> };

function fake(result: { code: number | null; timedOut?: boolean; stdout?: string }) {
  const calls: Call[] = [];
  const run: Runner = async (cmd, args, timeoutMs, env) => {
    calls.push({ cmd, args, timeoutMs, env });
    return { code: result.code, timedOut: result.timedOut ?? false, stdout: result.stdout ?? '' };
  };
  return { run, calls };
}

const HOSTILE = `"; do shell script "rm -rf ~" --"' $(x) <b>bold</b>`;

describe('askHuman', () => {
  it('returns true when linux zenity exits 0', async () => {
    const { run, calls } = fake({ code: 0 });
    expect(await askHuman('x', { platform: 'linux', run })).toBe(true);
    expect(calls[0].cmd).toBe('zenity');
    expect(calls[0].args).toContain('--no-markup');
    expect(calls[0].timeoutMs).toBe(ASK_TIMEOUT_MS);
    expect(ASK_TIMEOUT_MS).toBe(120000);
  });

  it('returns false when linux zenity exits 1', async () => {
    const { run } = fake({ code: 1 });
    expect(await askHuman('x', { platform: 'linux', run })).toBe(false);
  });

  it('returns false on timeout', async () => {
    const { run } = fake({ code: 0, timedOut: true });
    expect(await askHuman('x', { platform: 'linux', run })).toBe(false);
  });

  it('returns false when runner throws (binary missing)', async () => {
    const run: Runner = async () => { throw new Error('ENOENT'); };
    expect(await askHuman('x', { platform: 'linux', run })).toBe(false);
  });

  it('returns false on unsupported platform', async () => {
    const { run, calls } = fake({ code: 0 });
    expect(await askHuman('x', { platform: 'aix', run })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('darwin allow requires button returned:Allow in stdout', async () => {
    expect(await askHuman('x', { platform: 'darwin', run: fake({ code: 0, stdout: 'button returned:Allow\n' }).run })).toBe(true);
    expect(await askHuman('x', { platform: 'darwin', run: fake({ code: 0, stdout: 'button returned:Deny\n' }).run })).toBe(false);
    expect(await askHuman('x', { platform: 'darwin', run: fake({ code: 0, stdout: '' }).run })).toBe(false);
    expect(await askHuman('x', { platform: 'darwin', run: fake({ code: 1, stdout: 'button returned:Allow' }).run })).toBe(false);
  });

  it('win32 Yes => true, No => false', async () => {
    expect(await askHuman('x', { platform: 'win32', run: fake({ code: 0, stdout: 'Yes\r\n' }).run })).toBe(true);
    expect(await askHuman('x', { platform: 'win32', run: fake({ code: 0, stdout: 'No\r\n' }).run })).toBe(false);
  });

  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    it(`summary is passed as argv/env, never inside script text (${platform})`, async () => {
      const { run, calls } = fake({ code: 0, stdout: 'button returned:Allow\nYes' });
      await askHuman(HOSTILE, { platform, run });
      const { args, env } = calls[0];
      const fragments = ['rm -rf', 'shell script', '$(x)', '<b>bold</b>', 'bold'];
      if (platform === 'darwin') {
        for (let i = 0; i < args.length - 1; i++) {
          if (args[i] === '-e') for (const f of fragments) expect(args[i + 1]).not.toContain(f);
        }
        expect(args[args.length - 1]).toContain(HOSTILE);
      } else if (platform === 'linux') {
        const text = args[args.length - 1];
        expect(args[args.length - 2]).toBe('--text');
        expect(text).toContain(HOSTILE);
        for (const a of args.slice(0, -1)) for (const f of fragments) expect(a).not.toContain(f);
      } else {
        const script = args[args.indexOf('-Command') + 1];
        expect(args.indexOf('-Command')).toBe(args.length - 2);
        for (const f of fragments) expect(script).not.toContain(f);
        expect(script).toContain('$env:CLAUDE_BRIDGE_MSG');
        expect(env?.CLAUDE_BRIDGE_MSG).toContain(HOSTILE);
        expect(args.join(' ')).not.toContain('rm -rf');
      }
    });
  }

  it('strips control characters but keeps newlines, and adds header', async () => {
    const { run, calls } = fake({ code: 0 });
    await askHuman('a\u0007b\u001b[31mc\nd\u0000', { platform: 'linux', run });
    const text = calls[0].args[calls[0].args.length - 1];
    expect(text).toBe('Claude Code (via Antigravity) wants to:\n\nab[31mc\nd');
  });

  it('caps summary length at 1000 chars', async () => {
    const { run, calls } = fake({ code: 0 });
    await askHuman('z'.repeat(5000), { platform: 'linux', run });
    const text = calls[0].args[calls[0].args.length - 1];
    const body = text.slice('Claude Code (via Antigravity) wants to:\n\n'.length);
    expect(body.length).toBe(1000);
  });

  it('default runner never throws when the dialog binary is missing (PATH has no zenity)', async () => {
    // PATH points at an empty dir, so no real dialog can be spawned.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-empty-path-'));
    vi.stubEnv('PATH', empty);
    try {
      expect(await askHuman('x', { platform: 'linux', timeoutMs: 500 })).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it('linux zenity defaults to Deny (--default-cancel)', async () => {
    const { run, calls } = fake({ code: 0 });
    await askHuman('x', { platform: 'linux', run });
    expect(calls[0].args).toContain('--default-cancel');
    expect(calls[0].args.indexOf('--default-cancel')).toBeLessThan(calls[0].args.indexOf('--text'));
  });

  it('win32 MessageBox defaults to No', async () => {
    const { run, calls } = fake({ code: 0, stdout: 'No' });
    await askHuman('x', { platform: 'win32', run });
    const script = calls[0].args[calls[0].args.indexOf('-Command') + 1];
    expect(script).toContain("Show($env:CLAUDE_BRIDGE_MSG,'claude-bridge','YesNo','Question','No')");
  });

  it('strips zero-width and bidi control characters', async () => {
    const { run, calls } = fake({ code: 0 });
    const invisible = ['\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e',
      '\u2066', '\u2067', '\u2068', '\u2069', '\ufeff'];
    await askHuman(`rm${invisible.join('')} -rf\u202eexe.txt`, { platform: 'linux', run });
    const text = calls[0].args[calls[0].args.length - 1];
    expect(text).toBe('Claude Code (via Antigravity) wants to:\n\nrm -rfexe.txt');
  });
});
