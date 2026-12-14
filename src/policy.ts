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
const PROTECTED_SEGMENTS = new Set(['.git', '.claude', '.husky', '.vscode', '.idea']);
/** Dashless names of flags that load config, run helper programs or relocate state. */
const DANGEROUS_FLAG_NAMES = [
  'exec',
  'toolexec',
  'config',
  'config-file',
  'script-shell',
  'node-options',
  'userconfig',
  'globalconfig',
  'basetemp',
  'rootdir',
  'prefix',
];
/** Go's "this package and everything below it" pattern; contains '..' but stays inside cwd. */
const GO_RECURSIVE_PATTERN = './...';
const DENY_COMMANDS = new Set(['sudo', 'curl', 'wget', 'ssh', 'scp']);

// ---------- path resolution ----------

/** Real path of `p` (resolved against cwd): nearest existing ancestor realpath'd, remainder re-appended. null = unresolvable (fail closed). */
function resolveReal(cwd: string, p: string): string | null {
  let existing = path.resolve(cwd, p);
  const rest: string[] = [];
  for (;;) {
    try {
      fs.lstatSync(existing);
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      const parent = path.dirname(existing);
      if (parent === existing) return null;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
  try {
    return path.join(fs.realpathSync(existing), ...rest); // fails on dangling symlink
  } catch {
    return null;
  }
}

function within(cwd: string, real: string): boolean {
  return real === cwd || real.startsWith(cwd + path.sep);
}

export function isInside(cwd: string, p: string): boolean {
  const real = resolveReal(cwd, p);
  return real !== null && within(cwd, real);
}

function isProtectedReal(cwd: string, real: string): boolean {
  const rel = path.relative(cwd, real).toLowerCase();
  const segs = rel.split(path.sep);
  return segs.some((s) => PROTECTED_SEGMENTS.has(s)) || rel === '.mcp.json';
}

function hasDotDot(p: string): boolean {
  return p.split(/[\\/]/).includes('..');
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

function stringField(input: Record<string, unknown>, f: string): string | undefined {
  const v = input[f];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new Error(`non-string ${f}`);
  return v;
}

// ---------- Bash: tokenizer ----------

const PLAIN_CHAR = /[A-Za-z0-9_\-./=:,@+%]/;

/** Split into segments of unquoted words; null if anything outside the safe grammar appears. */
function tokenize(cmd: string): string[][] | null {
  const segments: string[][] = [];
  let words: string[] = [];
  let cur = '';
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(cur);
    cur = '';
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (c === "'" || c === '"') {
      const end = cmd.indexOf(c, i + 1);
      if (end < 0) return null;
      const body = cmd.slice(i + 1, end);
      if (c === '"' && /[$`\\!]/.test(body)) return null;
      cur += body;
      inWord = true;
      i = end;
    } else if (PLAIN_CHAR.test(c)) {
      cur += c;
      inWord = true;
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === ';' || c === '&' || c === '|' || c === '\n') {
      endSegment();
    } else {
      return null;
    }
  }
  endSegment();
  return segments;
}

// ---------- Bash: checks on words ----------

/** Lenient deny pass on the raw command: quotes/backslashes stripped, split on shell punctuation, so wrappers (env, xargs, ...) cannot hide a denied command. */
function lenientDenyReason(command: string): string | null {
  const words = command
    .replace(/['"\\]/g, '')
    .split(/[\s;&|()$`{}<>]+/)
    .filter(Boolean)
    .map((w) => path.basename(w).toLowerCase());
  const denied = words.find((w) => DENY_COMMANDS.has(w));
  if (denied) return `denied command: ${denied}`;
  const git = words.indexOf('git');
  if (git >= 0 && words.slice(git + 1).includes('push')) return 'git push';
  const rm = words.indexOf('rm');
  if (rm >= 0 && words.slice(rm + 1).some((w) => (/^-[^-]/.test(w) && w.includes('r')) || w.startsWith('--rec'))) {
    return 'recursive rm';
  }
  return null;
}

function riskyWord(w: string): boolean {
  if (w === GO_RECURSIVE_PATTERN) return false;
  if (w.includes('..') || w.includes('--output')) return true;
  if (/(^|[=:,@])[/~]/.test(w) || /^-[A-Za-z]+[/~]/.test(w)) return true;
  return isDangerousFlag(w);
}

/** Any dash count, any case, `=value` ignored; abbreviations of 3+ letters match by prefix (npm); `-C`/`-c` shorthands. */
function isDangerousFlag(word: string): boolean {
  if (!word.startsWith('-')) return false;
  const head = word.split('=')[0]!;
  if (/^--?[Cc]$/.test(head)) return true;
  const name = head.replace(/^-+/, '').toLowerCase();
  if (DANGEROUS_FLAG_NAMES.includes(name)) return true;
  return name.length >= 3 && DANGEROUS_FLAG_NAMES.some((d) => d.startsWith(name));
}

function matchesAllowlist(words: string[], allowed: string[]): boolean {
  return allowed.some((prefix) => {
    const pw = prefix.split(/\s+/).filter(Boolean);
    return pw.length > 0 && pw.every((p, i) => words[i] === p);
  });
}

function decideBash(command: string, ctx: PolicyCtx): Decision {
  const why = lenientDenyReason(command);
  if (why) return { behavior: 'deny', reason: `Bash hard-deny: ${why}` };
  const segments = tokenize(command);
  if (segments === null) return { behavior: 'risky', reason: 'Bash command uses characters outside the safe grammar' };
  if (segments.length === 0) return { behavior: 'risky', reason: 'empty Bash command' };
  for (const words of segments) {
    const shown = words.join(' ');
    if (!matchesAllowlist(words, ctx.allowedBash)) return { behavior: 'risky', reason: `Bash segment not allowlisted: ${shown}` };
    if (words.some(riskyWord)) return { behavior: 'risky', reason: `Bash segment has risky argument: ${shown}` };
  }
  return { behavior: 'allow' };
}

// ---------- tool handlers ----------

function globEscapes(v: string): boolean {
  return v.includes('..') || /(^|[{,])[/~]/.test(v) || path.isAbsolute(v);
}

function decideReadOnly(tool: string, input: Record<string, unknown>, ctx: PolicyCtx): Decision {
  const globField = tool === 'Glob' ? 'pattern' : tool === 'Grep' ? 'glob' : null;
  const glob = globField ? stringField(input, globField) : undefined;
  if (glob !== undefined && globEscapes(glob)) return { behavior: 'risky', reason: `${tool} ${globField} escapes cwd: ${glob}` };
  for (const p of pathFields(input)) {
    if (hasDotDot(p)) return { behavior: 'risky', reason: `${tool} path has '..': ${p}` };
    if (!isInside(ctx.cwd, p)) return { behavior: 'risky', reason: `${tool} outside cwd: ${p}` };
  }
  return { behavior: 'allow' };
}

function decideWrite(tool: string, input: Record<string, unknown>, ctx: PolicyCtx): Decision {
  const paths = pathFields(input);
  if (paths.length === 0) return { behavior: 'deny', reason: `${tool} without a path` };
  for (const p of paths) {
    if (hasDotDot(p)) return { behavior: 'deny', reason: `${tool} path has '..': ${p}` };
    const real = resolveReal(ctx.cwd, p);
    if (real === null || !within(ctx.cwd, real)) return { behavior: 'deny', reason: `${tool} outside cwd: ${p}` };
    if (isProtectedReal(ctx.cwd, real)) return { behavior: 'deny', reason: `${tool} on protected path: ${p}` };
  }
  return { behavior: 'allow' };
}

export function decide(tool: string, input: Record<string, unknown>, ctx: PolicyCtx): Decision {
  try {
    if (READ_ONLY_TOOLS.has(tool)) return decideReadOnly(tool, input, ctx);
    if (WRITE_TOOLS.has(tool)) return decideWrite(tool, input, ctx);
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
