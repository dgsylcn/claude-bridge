import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';

export type SessionCfg = { sessionId: string; cwd: string };
export type Limits = { maxTurns: number; maxMinutes: number; maxCostUsd: number };
export type BridgeConfig = {
  sessions: Record<string, SessionCfg>;
  allowedBash: string[]; // command prefixes, e.g. "npm test", "git status"
  disallowedTools: string[];
  limits: Limits;
  onRisky: 'deny' | 'ask';
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const DEFAULT_ALLOWED_BASH: string[] = [
  'npm test',
  'npm run test',
  'npm run build',
  'npm run lint',
  'pytest',
  'go test',
  'cargo test',
  'git status',
  'git diff',
  'git log',
  'git add',
  'git commit',
  'ls',
  'pwd',
];

const SESSION_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

const sessionSchema = z
  .object({
    sessionId: z.uuid(),
    cwd: z.string().min(1),
  })
  .strict();

const limitsSchema = z
  .object({
    maxTurns: z.number().int().positive().default(30),
    maxMinutes: z.number().positive().default(20),
    maxCostUsd: z.number().positive().default(2),
  })
  .strict()
  .default({ maxTurns: 30, maxMinutes: 20, maxCostUsd: 2 });

// strict: an unknown key (a typo, or a setting this bridge does not support) is an error, not silently ignored.
const configSchema = z
  .object({
    sessions: z.record(z.string().regex(SESSION_NAME, 'invalid session name'), sessionSchema),
    allowedBash: z.array(z.string().min(1)).default(DEFAULT_ALLOWED_BASH),
    disallowedTools: z.array(z.string().min(1)).default([]),
    limits: limitsSchema,
    onRisky: z.enum(['deny', 'ask']).default('deny'),
  })
  .strict();

export function configPath(): string {
  return (
    process.env.CLAUDE_BRIDGE_CONFIG ??
    path.join(os.homedir(), '.config', 'claude-bridge', 'config.json')
  );
}

function checkPermissions(p: string, what: string): void {
  let mode: number;
  try {
    mode = fs.statSync(p).mode;
  } catch (e) {
    throw new ConfigError(`cannot stat ${what} ${p}: ${(e as Error).message}`);
  }
  if (mode & 0o022) {
    throw new ConfigError(
      `${what} ${p} has unsafe permissions (${(mode & 0o777).toString(8)}): group/other must not have write access`,
    );
  }
}

export function loadConfig(
  p: string = configPath(),
  opts: { platform?: NodeJS.Platform } = {},
): BridgeConfig {
  // POSIX mode bits mean nothing on Windows; there the file relies on the user profile's ACLs.
  if ((opts.platform ?? process.platform) !== 'win32') {
    checkPermissions(p, 'config file');
    checkPermissions(path.dirname(p), 'config directory');
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    throw new ConfigError(`cannot read config ${p}: ${(e as Error).message}`);
  }

  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new ConfigError(`invalid config: ${msg}`);
  }

  const sessions: Record<string, SessionCfg> = {};
  const seenIds = new Map<string, string>();
  for (const [name, s] of Object.entries(parsed.data.sessions)) {
    const id = s.sessionId.toLowerCase();
    const other = seenIds.get(id);
    if (other !== undefined) {
      throw new ConfigError(`sessions "${other}" and "${name}" use the same sessionId`);
    }
    seenIds.set(id, name);
    if (!path.isAbsolute(s.cwd)) {
      throw new ConfigError(`session "${name}": cwd must be an absolute path`);
    }
    let real: string;
    try {
      real = fs.realpathSync(s.cwd);
    } catch {
      throw new ConfigError(`session "${name}": cwd does not exist: ${s.cwd}`);
    }
    if (!fs.statSync(real).isDirectory()) {
      throw new ConfigError(`session "${name}": cwd is not a directory: ${s.cwd}`);
    }
    sessions[name] = { sessionId: s.sessionId, cwd: real };
  }

  return { ...parsed.data, sessions };
}
