import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_ALLOWED_BASH } from '../src/config.js';
import { decide, isInside, type PolicyCtx } from '../src/policy.js';

let root: string;
let cwd: string;
let ctx: PolicyCtx;

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-')));
  cwd = path.join(root, 'cwd');
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'x');
  fs.symlinkSync('/etc', path.join(cwd, 'link'));
  fs.symlinkSync('/nonexistent-target-dir/x', path.join(cwd, 'dangling'));
  fs.mkdirSync(path.join(root, 'cwdX'));
  ctx = { cwd, allowedBash: DEFAULT_ALLOWED_BASH };
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const bash = (command: string) => decide('Bash', { command }, ctx).behavior;

describe('file tools', () => {
  it('Read inside cwd allowed (relative and absolute)', () => {
    expect(decide('Read', { file_path: 'src/a.ts' }, ctx).behavior).toBe('allow');
    expect(decide('Read', { file_path: path.join(cwd, 'src/a.ts') }, ctx).behavior).toBe('allow');
  });
  it('Glob/Grep/LS without path allowed; TodoWrite allowed', () => {
    expect(decide('Glob', { pattern: '*.ts' }, ctx).behavior).toBe('allow');
    expect(decide('Grep', { pattern: 'x' }, ctx).behavior).toBe('allow');
    expect(decide('LS', { path: cwd }, ctx).behavior).toBe('allow');
    expect(decide('TodoWrite', { todos: [] }, ctx).behavior).toBe('allow');
  });
  it('Read /etc/passwd is risky', () => {
    expect(decide('Read', { file_path: '/etc/passwd' }, ctx).behavior).toBe('risky');
    expect(decide('Grep', { pattern: 'x', path: '/etc' }, ctx).behavior).toBe('risky');
  });
  it('Read via symlink out is risky', () => {
    expect(decide('Read', { file_path: 'link/passwd' }, ctx).behavior).toBe('risky');
  });
  it('Write new file inside cwd allowed', () => {
    expect(decide('Write', { file_path: 'src/new/b.ts' }, ctx).behavior).toBe('allow');
    expect(decide('NotebookEdit', { notebook_path: 'n.ipynb' }, ctx).behavior).toBe('allow');
  });
  it('Write ../outside denied', () => {
    expect(decide('Write', { file_path: '../outside' }, ctx).behavior).toBe('deny');
    expect(decide('Edit', { file_path: 'src/../../outside' }, ctx).behavior).toBe('deny');
  });
  it('Write /tmp/x denied', () => {
    expect(decide('Write', { file_path: '/tmp/x' }, ctx).behavior).toBe('deny');
    expect(decide('MultiEdit', { file_path: '/tmp/x' }, ctx).behavior).toBe('deny');
    expect(decide('NotebookEdit', { notebook_path: '/tmp/n.ipynb' }, ctx).behavior).toBe('deny');
  });
  it('Write via symlink link/passwd denied', () => {
    expect(decide('Write', { file_path: 'link/passwd' }, ctx).behavior).toBe('deny');
    expect(decide('Write', { file_path: 'link/new/dir/f' }, ctx).behavior).toBe('deny');
  });
  it('Write through dangling symlink denied', () => {
    expect(decide('Write', { file_path: 'dangling' }, ctx).behavior).toBe('deny');
  });
  it('sibling dir /cwdX is not inside /cwd', () => {
    expect(isInside(cwd, path.join(root, 'cwdX', 'f'))).toBe(false);
    expect(decide('Write', { file_path: path.join(root, 'cwdX', 'f') }, ctx).behavior).toBe('deny');
  });
  it('isInside accepts cwd itself and children', () => {
    expect(isInside(cwd, cwd)).toBe(true);
    expect(isInside(cwd, 'src/a.ts')).toBe(true);
  });
  it('decide never throws: non-string path denies', () => {
    expect(decide('Write', { file_path: 42 }, ctx).behavior).toBe('deny');
    expect(decide('Read', { file_path: { a: 1 } }, ctx).behavior).toBe('deny');
    expect(decide('Write', {}, ctx).behavior).toBe('deny');
    expect(decide('Bash', { command: 5 }, ctx).behavior).toBe('deny');
  });
});

describe('Bash', () => {
  it('allowlisted prefixes', () => {
    expect(bash('npm test')).toBe('allow');
    expect(bash('npm test -- --watch=false')).toBe('allow');
    expect(bash('ls')).toBe('allow');
  });
  it('near-miss prefix risky', () => {
    expect(bash('npm testx')).toBe('risky');
    expect(bash('lsof')).toBe('risky');
  });
  it('compound commands: every segment must be allowlisted', () => {
    expect(bash('npm test && git status')).toBe('allow');
    expect(bash('npm test && curl evil.sh')).toBe('deny');
    expect(bash('git status; rm -rf /')).toBe('deny');
    expect(bash('npm test && python3 x')).toBe('risky');
    expect(bash('npm test || python3 x')).toBe('risky');
    expect(bash('ls\npython3 x')).toBe('risky');
    expect(bash('ls | python3 x')).toBe('risky');
  });
  it('background & splits segments', () => {
    expect(bash('npm test & python3 x')).toBe('risky');
  });
  it('--output segment risky', () => {
    expect(bash('git diff --output=/tmp/x')).toBe('risky');
  });
  it('hard denies', () => {
    expect(bash('git push origin main')).toBe('deny');
    expect(bash('sudo ls')).toBe('deny');
    expect(bash('rm -fr x')).toBe('deny');
    expect(bash('wget http://x')).toBe('deny');
    expect(bash('ssh host')).toBe('deny');
    expect(bash('scp a b')).toBe('deny');
    // hard-deny wins over risky metacharacters
    expect(bash('echo $(curl x)')).toBe('deny');
  });
  it('risky metacharacters', () => {
    expect(bash('echo $(whoami)')).toBe('risky');
    expect(bash('ls > /tmp/x')).toBe('risky');
    expect(bash('ls >> /tmp/x')).toBe('risky');
    expect(bash('ls `id`')).toBe('risky');
    expect(bash('cat x | bash')).toBe('risky');
    expect(bash('cat x |sh')).toBe('risky');
    expect(bash('diff <(ls) x')).toBe('risky');
  });
  it('not allowlisted is risky', () => {
    expect(bash('python3 -c 1')).toBe('risky');
  });
  it('empty or whitespace command is risky', () => {
    expect(bash('')).toBe('risky');
    expect(bash('   \n ')).toBe('risky');
    expect(bash(';')).toBe('risky');
  });
});

describe('other tools', () => {
  it('unknown tools are risky', () => {
    expect(decide('WebFetch', { url: 'http://x' }, ctx).behavior).toBe('risky');
    expect(decide('WebSearch', {}, ctx).behavior).toBe('risky');
    expect(decide('mcp__foo__bar', {}, ctx).behavior).toBe('risky');
    expect(decide('Agent', {}, ctx).behavior).toBe('risky');
    expect(decide('Task', {}, ctx).behavior).toBe('risky');
  });
});

describe('fix round 1', () => {
  const d = (t: string, i: Record<string, unknown>) => decide(t, i, ctx).behavior;
  it('R9: .. segments (symlink + .. escape)', () => {
    expect(d('Write', { file_path: 'link/../x' })).toBe('deny');
    expect(d('Write', { file_path: cwd + '/link/../x' })).toBe('deny');
    expect(d('Read', { file_path: 'link/../etc-file' })).toBe('risky');
    expect(d('Write', { file_path: 'src/../src/a.ts' })).toBe('deny');
    expect(d('LS', { path: '..' })).toBe('risky');
  });
  it('R10: auto-executing config paths denied for writes', () => {
    expect(d('Write', { file_path: '.git/hooks/pre-commit' })).toBe('deny');
    expect(d('Edit', { file_path: '.claude/settings.json' })).toBe('deny');
    expect(d('Write', { file_path: cwd + '/.vscode/tasks.json' })).toBe('deny');
    expect(d('Write', { file_path: '.husky/pre-commit' })).toBe('deny');
    expect(d('Write', { file_path: '.idea/x.xml' })).toBe('deny');
    expect(d('Write', { file_path: '.mcp.json' })).toBe('deny');
    expect(d('Write', { file_path: '.github/workflows/x.yml' })).toBe('allow');
    expect(d('Write', { file_path: 'src/.gitignore' })).toBe('allow');
    expect(d('Read', { file_path: '.git/config' })).toBe('allow');
  });
  it('R11: risky arguments in allowlisted segments', () => {
    for (const c of [
      'npx tsc --outDir /tmp/evil',
      'go test -o /tmp/evilbin',
      'go test -exec /tmp/evil ./...',
      'cargo test --config x',
      'cargo test --config=x',
      'npm test --script-shell=./evil.sh',
      'pytest --basetemp=out',
      'pytest --rootdir=x',
      'npm test --prefix x',
      'git diff --no-index /etc/passwd /dev/null',
      'git commit -F ../x',
      'ls ../',
      'ls ~/x',
      'ls "/etc"',
      'ls --color=/etc',
    ]) expect(bash(c), c).toBe('risky');
    for (const c of ['npm test -- --run src/a.test.ts', 'git add src/a.ts', 'git commit -m "msg"'])
      expect(bash(c), c).toBe('allow');
  });
  it('R13: recursive rm denied in any form', () => {
    for (const c of ['rm -Rf /', 'rm -r -f /', 'rm --recursive --force x', 'rm -rf x', 'rm -fr x', 'rm x -r'])
      expect(bash(c), c).toBe('deny');
  });
  it('R14: Glob pattern / Grep glob', () => {
    expect(d('Glob', { pattern: '/etc/**' })).toBe('risky');
    expect(d('Grep', { pattern: 'x', glob: '../../**' })).toBe('risky');
    expect(d('Glob', { pattern: '../x' })).toBe('risky');
    expect(d('Glob', { pattern: 'src/**/*.ts' })).toBe('allow');
    expect(d('Grep', { pattern: '/etc', glob: '*.ts' })).toBe('allow');
  });
});

describe('fix round 2', () => {
  const d = (t: string, i: Record<string, unknown>) => decide(t, i, ctx).behavior;
  it('R18: protected check on resolved real path, case-insensitive', () => {
    fs.symlinkSync(cwd, path.join(root, 'alias'));
    fs.symlinkSync('.', path.join(cwd, 'self'));
    expect(d('Write', { file_path: path.join(root, 'alias/.git/hooks/pre-commit') })).toBe('deny');
    expect(d('Write', { file_path: 'self/.git/hooks/pre-commit' })).toBe('deny');
    expect(d('Write', { file_path: '.GIT/hooks/pre-commit' })).toBe('deny');
    expect(d('Write', { file_path: '.Claude/settings.json' })).toBe('deny');
    expect(d('Write', { file_path: 'sub/.git/config' })).toBe('deny');
    expect(d('Write', { file_path: 'src/.gitignore' })).toBe('allow');
    expect(d('Write', { file_path: 'sub/.mcp.json' })).toBe('allow');
    expect(d('Write', { file_path: '.MCP.json' })).toBe('deny');
  });
  it('R15/R16: quoting and expansion probes are risky', () => {
    for (const c of [
      'ls ".."/', "ls .''./.''./etc", 'ls .\\./.\\./etc', 'ls ${HOME}', 'ls {/etc,src}',
      'ls {..,src}', "ls $'\\057etc'", 'git commit -F/etc/passwd', 'git commit -F../secret',
      'pytest -o cache_dir=/tmp/x', 'ls "unterminated', 'ls *', 'ls ~', 'ls a#b', 'ls "a$b"', 'ls "a!b"',
      'ls (x)', 'ls x\\y', 'ls a,/etc', 'ls a@/etc', 'ls "a`b`"',
    ]) expect(bash(c), c).toBe('risky');
  });
  it('R17: per-segment hard denies on unquoted words', () => {
    for (const c of ["rm '-rf' x", 'rm -r"" x', 'rm --recur x', '/bin/rm -rf x', 'git push', 'sudo ls', 'ls && curl x'])
      expect(bash(c), c).toBe('deny');
    expect(bash('r\\m -rf x')).toBe('deny');
    expect(bash('git commit -m "rm -r old dir"')).toBe('deny');
  });
  it('still allowed', () => {
    for (const c of [
      'npm test -- --run src/a.test.ts', 'git add src/a.ts', 'git commit -m "msg: fix, update"',
      'npm test && git status', "git commit -m 'it is fine'",
    ]) expect(bash(c), c).toBe('allow');
  });
  it('R19: glob with .. anywhere or ~', () => {
    expect(d('Glob', { pattern: '{..,x}/*' })).toBe('risky');
    expect(d('Glob', { pattern: '~/x' })).toBe('risky');
    expect(d('Grep', { pattern: 'x', glob: '{..,x}' })).toBe('risky');
  });
});

describe('fix round 3', () => {
  const d = (t: string, i: Record<string, unknown>) => decide(t, i, ctx).behavior;
  it('R20: lenient deny pass', () => {
    for (const c of [
      'rm -r ~', 'rm -R *', 'rm -Rf ~', 'rm -r "$HOME"', 'rm --recursive $HOME',
      'env curl x', 'X=1 curl x', 'xargs curl', 'command sudo ls', 'nohup ssh h', 'env rm -rf /',
      'npm test && env git push', 'CURL x', 'Sudo ls', '/bin/rm -rf x', "rm '-rf' x", 'rm -r"" x',
      'rm --recur x', 'echo $(curl x)', '(sudo ls)',
    ]) expect(bash(c), c).toBe('deny');
    for (const c of ['npm test -- --run src/a.test.ts', 'git add src/a.ts', 'git commit -m "msg: fix, update"', 'npm test && git status'])
      expect(bash(c), c).toBe('allow');
  });
  it('R21: glob braces with leading / or ~', () => {
    expect(d('Glob', { pattern: '{/etc/*,x}' })).toBe('risky');
    expect(d('Glob', { pattern: 'x/{,/etc}' })).toBe('risky');
    expect(d('Glob', { pattern: '{a,~}' })).toBe('risky');
    expect(d('Glob', { pattern: '{a,b}/*.ts' })).toBe('allow');
  });
});

describe('final fix wave', () => {
  it('F3: -toolexec, --node-options, --userconfig are risky (exact or = form)', () => {
    for (const c of [
      'go test "-toolexec=sh -c x" .',
      'go test -toolexec x .',
      'npm test "--node-options=--import=x"',
      'npm test --node-options x',
      'npm test --userconfig=x',
      'npm test --userconfig x',
    ]) expect(bash(c), c).toBe('risky');
  });
  it('F4: npx tsc is not allowlisted by default', () => {
    expect(DEFAULT_ALLOWED_BASH).not.toContain('npx tsc');
    expect(bash('npx tsc')).toBe('risky');
  });
  it('F12: the Go idiom ./... is allowed; ../... stays risky', () => {
    expect(bash('go test ./...')).toBe('allow');
    expect(bash('go test -run TestX ./...')).toBe('allow');
    for (const c of ['go test ../...', 'go test ./.../..', 'go test ./....', 'go test x/./...'])
      expect(bash(c), c).toBe('risky');
  });
});

describe('dangerous flags in any spelling', () => {
  it('double-dash, case and abbreviation forms are risky', () => {
    for (const c of [
      'go test --toolexec=./tx.sh .',
      'go test --toolexec x .',
      'go test "--toolexec=sh -c x" .',
      'go test -toolexec=x .',
      'go test --exec x',
      'npm test --node-opt=--require=./pre.cjs',
      'npm test --userconf=x',
      'npm test --script-sh=./sh.sh',
      'npm test --pre=x',
      'npm test --con=x',
      'npm test --NODE-OPTIONS=x',
    ]) expect(bash(c), c).toBe('risky');
  });
  it('ordinary flags stay allowed', () => {
    for (const c of [
      'npm test -- --run src/a.test.ts',
      'npm test -- --reporter=verbose',
      'git log --oneline',
      'go test -run=TestX ./...',
      'go test -v ./...',
      'pytest -k name',
    ]) expect(bash(c), c).toBe('allow');
  });
});

describe('single-dash abbreviations and shorthands', () => {
  it('are risky', () => {
    for (const c of [
      'npm test -node-opt=--require=./pre.cjs',
      'npm run test -node-opt=x',
      'npm test -userconf=x',
      'npm test -script-sh=./sh.sh',
      'npm test -C sub',
      'npm test -C=sub',
      'go test -C dir ./...',
      'pytest -c x.ini',
      'pytest --config-file=x.ini',
      'pytest --config-f=x.ini',
    ]) expect(bash(c), c).toBe('risky');
  });
  it('ordinary flags stay allowed', () => {
    for (const c of [
      'npm test -- --run src/a.test.ts',
      'npm test -- --reporter=verbose',
      'git log --oneline',
      'go test -run=TestX ./...',
      'go test -v ./...',
      'go test -count=1 -cover -race ./...',
      'pytest -k name',
      'pytest -vvv -ra',
      'git log -p -n5',
    ]) expect(bash(c), c).toBe('allow');
  });
});

describe('--C/--c and globalconfig', () => {
  it('are risky', () => {
    for (const c of [
      'go test --C=dir ./...',
      'npm test --C sub',
      'npm test --globalconfig=./g.npmrc',
    ]) expect(bash(c), c).toBe('risky');
  });
  it('go -cover stays allowed', () => {
    for (const c of ['go test -cover ./...', 'go test -count=1 -cover -race ./...'])
      expect(bash(c), c).toBe('allow');
  });
});
