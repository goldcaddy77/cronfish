// `bun run format:check` must fail a badly formatted file the change touches,
// ignore a badly formatted file it does not touch, and be off (pass, say so)
// without .git-blame-ignore-revs. It must also only ever touch its scratch
// repos, even when the caller (a pre-push hook in a linked worktree) exports
// GIT_DIR.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = join(import.meta.dir, '..');
const script = join(repo, 'scripts', 'format-check.ts');
const bad = 'const   a = {b:1}\n';
const good = 'const a = { b: 1 };\n';
const gitLocationVariables = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];
const scratchDirs: string[] = [];

function scratchEnv() {
  const env = { ...process.env };
  for (const name of gitLocationVariables) delete env[name];
  return env;
}

function git(dir: string, ...args: string[]) {
  const proc = Bun.spawnSync(['git', ...args], {
    cwd: dir,
    env: scratchEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}
function commitAll(dir: string, message: string) {
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message);
}
function check(dir: string) {
  const proc = Bun.spawnSync([process.execPath, script], {
    cwd: dir,
    env: scratchEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
}

/** A repo with a badly formatted untouched.ts on origin/main and one well formatted change on top. */
function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'format-check-'));
  scratchDirs.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  copyFileSync(join(repo, '.oxfmtrc.json'), join(dir, '.oxfmtrc.json'));
  writeFileSync(join(dir, 'untouched.ts'), bad);
  writeFileSync(join(dir, 'touched.ts'), good);
  commitAll(dir, 'base');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'new.ts'), good);
  commitAll(dir, 'change');
  return dir;
}

let dir: string;
beforeAll(() => {
  dir = makeRepo();
});
afterAll(() => {
  for (const scratch of scratchDirs) rmSync(scratch, { recursive: true, force: true });
});

describe('format:check', () => {
  test('is off and passes without .git-blame-ignore-revs', () => {
    const result = check(dir);
    expect(result.code).toBe(0);
    expect(result.out.trim()).toBe(
      'format check is off until .git-blame-ignore-revs is added to the repo'
    );
  });

  describe('with .git-blame-ignore-revs', () => {
    beforeAll(() => writeFileSync(join(dir, '.git-blame-ignore-revs'), ''));

    test('passes when only a well formatted file is touched, whatever else is bad', () => {
      expect(check(dir).code).toBe(0);
    });

    test('passes when the only changed code file is on the ignore list', () => {
      // Its own repo, with origin/main at HEAD: in the shared one src/new.ts is
      // changed too, so oxfmt would always have a file to check.
      const own = makeRepo();
      git(own, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      writeFileSync(join(own, '.git-blame-ignore-revs'), '');
      mkdirSync(join(own, 'ui', 'dist'), { recursive: true });
      writeFileSync(join(own, 'ui', 'dist', 'a.js'), bad);
      const result = check(own);
      expect(result.out).not.toContain('no changed code or style files');
      expect(result.code).toBe(0);
    });

    test('fails on a badly formatted touched file with a non-ASCII name', () => {
      writeFileSync(join(dir, 'é.ts'), bad);
      const result = check(dir);
      rmSync(join(dir, 'é.ts'));
      expect(result.code).toBe(1);
      expect(result.out).toContain('é.ts');
    });

    test('fails on a badly formatted touched file and names only that file', () => {
      writeFileSync(join(dir, 'touched.ts'), bad);
      const result = check(dir);
      expect(result.code).toBe(1);
      expect(result.out).toContain('touched.ts');
      expect(result.out).not.toContain('untouched.ts');
    });
  });

  test('leaves a repo named by an inherited GIT_DIR unchanged', () => {
    const other = mkdtempSync(join(tmpdir(), 'format-check-other-'));
    scratchDirs.push(other);
    git(other, 'init', '-q', '-b', 'main');
    writeFileSync(join(other, 'keep.txt'), 'keep\n');
    commitAll(other, 'keep');
    const headBefore = git(other, 'rev-parse', 'HEAD');

    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, '.git');
    let made: string;
    let result: ReturnType<typeof check>;
    try {
      made = makeRepo();
      // The check is on and has one bad file to name, so a check that looked at
      // the inherited repo instead would be seen.
      writeFileSync(join(made, '.git-blame-ignore-revs'), '');
      writeFileSync(join(made, 'bad.ts'), bad);
      result = check(made);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }

    expect(git(other, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(git(other, 'rev-list', '--count', 'HEAD')).toBe('1');
    expect(git(made, 'rev-list', '--count', 'HEAD')).toBe('2');
    expect(result.code).toBe(1);
    expect(result.out).toContain('bad.ts');
  });
});
