import * as fs from 'node:fs';
import * as path from 'node:path';

export type Decision =
  | { behavior: 'allow' }
  | { behavior: 'deny'; reason: string }
  | { behavior: 'risky'; reason: string };
export type PolicyCtx = { cwd: string /* realpath */; allowedBash: string[] };

const READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'TodoWrite']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const PATH_FIELDS = ['file_path', 'path', 'notebook_path'] as const;

const HARD_DENY =
  /\bsudo\b|\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|\bgit\s+push\b|\bcurl\b|\bwget\b|\bssh\b|\bscp\b/;
const RISKY_META = /\$\(|`|>|<\(|\|\s*(sh|bash|zsh)\b/;

/**
 * True iff `p` (resolved against `cwd`) lands inside `cwd` after following symlinks.
 * For paths that do not exist yet, the nearest existing ancestor is realpath'd and the
 * remainder re-appended. A dangling symlink on the way is treated as outside (fail closed).
 */
export function isInside(cwd: string, p: string): boolean {
  const abs = path.resolve(cwd, p);
  let existing = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      fs.lstatSync(existing);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && (e as NodeJS.ErrnoException).code !== 'ENOTDIR') {
        return false;
      }
      const parent = path.dirname(existing);
      if (parent === existing) return false;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
  let real: string;
  try {
    real = fs.realpathSync(existing); // fails on a dangling symlink => fail closed
  } catch {
    return false;
  }
  const full = path.join(real, ...rest);
  return full === cwd || full.startsWith(cwd + path.sep);
}

function pathFields(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const f of PATH_FIELDS) {
    const v = input[f];
    if (v === undefined) continue;
    if (typeof v !== 'string') throw new Error(`non-string ${f}`);
    out.push(v);
  }
  return out;
}

function decideBash(command: string, ctx: PolicyCtx): Decision {
  if (HARD_DENY.test(command)) return { behavior: 'deny', reason: 'Bash command matches hard-deny pattern' };
  if (RISKY_META.test(command)) {
    return { behavior: 'risky', reason: 'Bash command uses substitution, redirection or pipe-to-shell' };
  }
  const segments = command
    .split(/[;&|\n]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segments.length === 0) return { behavior: 'risky', reason: 'empty Bash command' };
  for (const seg of segments) {
    if (seg.includes('--output')) return { behavior: 'risky', reason: `segment uses --output: ${seg}` };
    const ok = ctx.allowedBash.some((prefix) => seg === prefix || seg.startsWith(prefix + ' '));
    if (!ok) return { behavior: 'risky', reason: `Bash segment not allowlisted: ${seg}` };
  }
  return { behavior: 'allow' };
}

export function decide(tool: string, input: Record<string, unknown>, ctx: PolicyCtx): Decision {
  try {
    if (READ_ONLY_TOOLS.has(tool)) {
      for (const p of pathFields(input)) {
        if (!isInside(ctx.cwd, p)) return { behavior: 'risky', reason: `${tool} outside cwd: ${p}` };
      }
      return { behavior: 'allow' };
    }
    if (WRITE_TOOLS.has(tool)) {
      const paths = pathFields(input);
      if (paths.length === 0) return { behavior: 'deny', reason: `${tool} without a path` };
      for (const p of paths) {
        if (!isInside(ctx.cwd, p)) return { behavior: 'deny', reason: `${tool} outside cwd: ${p}` };
      }
      return { behavior: 'allow' };
    }
    if (tool === 'Bash') {
      const command = input['command'];
      if (typeof command !== 'string') return { behavior: 'deny', reason: 'Bash command is not a string' };
      return decideBash(command, ctx);
    }
    return { behavior: 'risky', reason: `unknown tool: ${tool}` };
  } catch (e) {
    return { behavior: 'deny', reason: `policy error: ${e instanceof Error ? e.message : String(e)}` };
  }
}
