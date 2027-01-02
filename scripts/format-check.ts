// `bun run format:check`: runs `oxfmt --check` on the code and style files this
// change touches against origin/main, by explicit path.
//
// It stays off until the repo is formatted: without `.git-blame-ignore-revs` at
// the repo root it prints one line saying so and passes.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const checkedExtensions = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.css',
  '.scss',
];
const oxfmtPath = join(import.meta.dir, '..', 'node_modules', '.bin', 'oxfmt');

function git(args: string[]): { code: number; out: string } {
  const proc = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' });
  return { code: proc.exitCode, out: proc.stdout.toString() };
}

const top = git(['rev-parse', '--show-toplevel']);
if (top.code !== 0) {
  console.error('format:check: not inside a git repository');
  process.exit(1);
}
const root = top.out.trim();

if (!existsSync(join(root, '.git-blame-ignore-revs'))) {
  console.log('format check is off until .git-blame-ignore-revs is added to the repo');
  process.exit(0);
}

const base = git(['merge-base', 'origin/main', 'HEAD']);
if (base.code !== 0) {
  console.error('format:check: cannot find origin/main to compare against; fetch it first');
  process.exit(1);
}

const changed = git([
  '-C',
  root,
  'diff',
  '-z',
  '--name-only',
  '--diff-filter=ACMR',
  base.out.trim(),
]);
const untracked = git(['-C', root, 'ls-files', '-z', '--others', '--exclude-standard']);
if (changed.code !== 0 || untracked.code !== 0) {
  console.error('format:check: git could not list the changed files');
  process.exit(1);
}

const files = [...new Set([...changed.out.split('\0'), ...untracked.out.split('\0')])]
  .filter((file) => file !== '' && checkedExtensions.some((extension) => file.endsWith(extension)))
  .sort();

if (files.length === 0) {
  console.log('format:check: no changed code or style files');
  process.exit(0);
}

const proc = Bun.spawnSync([oxfmtPath, '--check', '--no-error-on-unmatched-pattern', ...files], {
  cwd: root,
  stdout: 'inherit',
  stderr: 'inherit',
});
process.exit(proc.exitCode);
