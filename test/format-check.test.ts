// `bun run format:check` must fail a badly formatted file the change touches,
// ignore a badly formatted file it does not touch, and be off (pass, say so)
// without .git-blame-ignore-revs.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = join(import.meta.dir, '..');
const script = join(repo, 'scripts', 'format-check.ts');
const bad = "const   a = {b:1}\n";
const good = "const a = { b: 1 };\n";
let dir: string;

function git(...args: string[]) {
  const proc = Bun.spawnSync(['git', ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
}
function commitAll(message: string) {
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message);
}
function check() {
  const proc = Bun.spawnSync([process.execPath, script], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
  return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'format-check-'));
  git('init', '-q', '-b', 'main');
  copyFileSync(join(repo, '.oxfmtrc.json'), join(dir, '.oxfmtrc.json'));
  writeFileSync(join(dir, 'untouched.ts'), bad);
  writeFileSync(join(dir, 'touched.ts'), good);
  commitAll('base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'new.ts'), good);
  commitAll('change');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('format:check', () => {
  test('is off and passes without .git-blame-ignore-revs', () => {
    const result = check();
    expect(result.code).toBe(0);
    expect(result.out.trim()).toBe(
      'format check is off until .git-blame-ignore-revs is added to the repo'
    );
  });

  describe('with .git-blame-ignore-revs', () => {
    beforeAll(() => writeFileSync(join(dir, '.git-blame-ignore-revs'), ''));

    test('passes when only a well formatted file is touched, whatever else is bad', () => {
      expect(check().code).toBe(0);
    });

    test('fails on a badly formatted touched file and names only that file', () => {
      writeFileSync(join(dir, 'touched.ts'), bad);
      const result = check();
      expect(result.code).toBe(1);
      expect(result.out).toContain('touched.ts');
      expect(result.out).not.toContain('untouched.ts');
    });
  });
});
