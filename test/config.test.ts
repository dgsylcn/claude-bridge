import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConfigError, DEFAULT_ALLOWED_BASH, loadConfig } from '../src/config.js';

const UUID = '123e4567-e89b-12d3-a456-426614174000';
let root: string;
let dir: string;
let file: string;
let cwd: string;

function write(cfg: unknown, fileMode = 0o600, dirMode = 0o700): string {
  fs.writeFileSync(file, JSON.stringify(cfg));
  fs.chmodSync(file, fileMode);
  fs.chmodSync(dir, dirMode);
  return file;
}
const web = (over: Record<string, unknown> = {}) => ({
  sessions: { web: { sessionId: UUID, cwd, ...over } },
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-config-'));
  dir = path.join(root, 'cfg');
  fs.mkdirSync(dir);
  file = path.join(dir, 'config.json');
  cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
});

afterEach(() => {
  fs.chmodSync(dir, 0o700);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('loadConfig', () => {
  it('loads valid config and fills defaults', () => {
    const cfg = loadConfig(write(web()));
    expect(cfg.sessions.web).toEqual({ sessionId: UUID, cwd: fs.realpathSync(cwd) });
    expect(cfg.limits).toEqual({ maxTurns: 30, maxMinutes: 20, maxCostUsd: 2 });
    expect(cfg.onRisky).toBe('deny');
    expect(cfg.allowedBash).toEqual(DEFAULT_ALLOWED_BASH);
    expect(cfg.disallowedTools).toEqual([]);
  });

  it('accepts uppercase uuid', () => {
    const cfg = loadConfig(write(web({ sessionId: UUID.toUpperCase() })));
    expect(cfg.sessions.web.sessionId).toBe(UUID.toUpperCase());
  });

  it('rejects group-writable file', () => {
    expect(() => loadConfig(write(web(), 0o620))).toThrow(ConfigError);
    expect(() => loadConfig(write(web(), 0o620))).toThrow(/permissions/);
  });

  it('rejects group-writable directory', () => {
    expect(() => loadConfig(write(web(), 0o600, 0o770))).toThrow(ConfigError);
  });

  it('rejects relative cwd', () => {
    expect(() => loadConfig(write(web({ cwd: 'project' })))).toThrow(ConfigError);
  });

  it('rejects non-existent cwd', () => {
    expect(() => loadConfig(write(web({ cwd: path.join(root, 'nope') })))).toThrow(ConfigError);
  });

  it('rejects bad session name', () => {
    expect(() =>
      loadConfig(write({ sessions: { 'Web App': { sessionId: UUID, cwd } } })),
    ).toThrow(ConfigError);
  });

  it('rejects non-uuid sessionId', () => {
    expect(() => loadConfig(write(web({ sessionId: 'abc' })))).toThrow(ConfigError);
  });

  it('rejects onRisky other than deny|ask', () => {
    expect(() => loadConfig(write({ ...web(), onRisky: 'allow' }))).toThrow(ConfigError);
  });

  it('stores cwd as realpath', () => {
    const link = path.join(root, 'link');
    fs.symlinkSync(cwd, link);
    const cfg = loadConfig(write(web({ cwd: link })));
    expect(cfg.sessions.web.cwd).toBe(fs.realpathSync(cwd));
  });

  it('throws ConfigError for missing file and invalid JSON', () => {
    expect(() => loadConfig(path.join(dir, 'missing.json'))).toThrow(ConfigError);
    fs.writeFileSync(file, '{nope');
    fs.chmodSync(file, 0o600);
    expect(() => loadConfig(file)).toThrow(ConfigError);
  });

  it('rejects unknown top-level keys (e.g. allowedTools, typo allowed_bash)', () => {
    expect(() => loadConfig(write({ ...web(), allowedTools: ['Bash'] }))).toThrow(ConfigError);
    expect(() => loadConfig(write({ ...web(), allowed_bash: ['npm test'] }))).toThrow(/allowed_bash/);
  });

  it('rejects unknown session keys', () => {
    expect(() => loadConfig(write(web({ permissionMode: 'bypassPermissions' })))).toThrow(ConfigError);
  });

  it('rejects unknown limits keys', () => {
    expect(() => loadConfig(write({ ...web(), limits: { maxCost: 0.5 } }))).toThrow(ConfigError);
  });

  it('rejects two sessions with the same sessionId', () => {
    const cfg = { sessions: { web: { sessionId: UUID, cwd }, api: { sessionId: UUID.toUpperCase(), cwd } } };
    expect(() => loadConfig(write(cfg))).toThrow(ConfigError);
    expect(() => loadConfig(write(cfg))).toThrow(/sessionId/);
  });

  it('skips the permission check on win32 only', () => {
    expect(loadConfig(write(web(), 0o620, 0o770), { platform: 'win32' }).sessions.web.sessionId).toBe(UUID);
    expect(() => loadConfig(write(web(), 0o620), { platform: 'linux' })).toThrow(/permissions/);
    expect(() => loadConfig(write(web(), 0o600, 0o770), { platform: 'linux' })).toThrow(/permissions/);
  });

  it('example config parses', () => {
    const example = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'config.example.json'), 'utf8'),
    );
    example.sessions['my-project'].cwd = fs.realpathSync(cwd);
    const cfg = loadConfig(write(example));
    expect(cfg.sessions['my-project']).toEqual({
      sessionId: '00000000-0000-4000-8000-000000000000',
      cwd: fs.realpathSync(cwd),
    });
    expect(cfg.allowedBash).toEqual(DEFAULT_ALLOWED_BASH);
    expect(cfg.limits).toEqual({ maxTurns: 30, maxMinutes: 20, maxCostUsd: 2 });
    expect(cfg.onRisky).toBe('deny');
  });
});
