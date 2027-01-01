// The check command must fail on a type error and on a lint error, and the
// pre-push hook must refuse the push when the check fails.
//
// The test runs `check:static` (types + lint), not `check`: `check` runs
// `bun test`, which would run this file again without end.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const repo = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};
const bunDir = dirname(process.execPath);

function run(cmd: string, cwd: string, extraPath: string[] = []) {
  const proc = Bun.spawnSync(["sh", "-c", cmd], {
    cwd,
    env: {
      ...process.env,
      PATH: [...extraPath, bunDir, process.env.PATH ?? ""].join(delimiter),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    out: proc.stdout.toString() + proc.stderr.toString(),
  };
}

describe("check:static", () => {
  let dir = "";
  const planted = () => join(dir, "src", "planted.ts");

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "cronfish-check-"));
    mkdirSync(join(dir, "src"));
    for (const f of ["tsconfig.json", ".oxlintrc.json"]) {
      copyFileSync(join(repo, f), join(dir, f));
    }
    symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const staticCheck = () => run(pkg.scripts["check:static"]!, dir, [join(repo, "node_modules", ".bin")]);

  test("does not run the tests, so this file cannot recurse", () => {
    expect(pkg.scripts["check:static"]).not.toContain("test");
    expect(pkg.scripts["check"]).toContain("check:static");
  });

  test("passes on clean code", () => {
    writeFileSync(planted(), "export const n: number = 1;\n");
    const r = staticCheck();
    expect(r.out).toContain("No type errors");
    expect(r.code).toBe(0);
  });

  test("exits non-zero on a planted type error", () => {
    writeFileSync(planted(), 'export const n: number = "text";\n');
    const r = staticCheck();
    expect(r.out).toContain("TS2322");
    expect(r.code).not.toBe(0);
  });

  test("exits non-zero on a planted lint error", () => {
    writeFileSync(
      planted(),
      "import { join } from 'node:path';\nexport const n: number = 1;\n",
    );
    const r = staticCheck();
    expect(r.out).toContain("no-unused-vars");
    expect(r.code).not.toBe(0);
  });
});

describe(".githooks/pre-push", () => {
  const hook = join(repo, ".githooks", "pre-push");
  let stubDir = "";
  let argsFile = "";

  beforeAll(() => {
    stubDir = mkdtempSync(join(tmpdir(), "cronfish-hook-"));
    argsFile = join(stubDir, "args");
  });
  afterAll(() => rmSync(stubDir, { recursive: true, force: true }));

  function withStub(exitCode: number) {
    const stub = join(stubDir, "bun");
    writeFileSync(stub, `#!/bin/sh\necho "$@" > "${argsFile}"\nexit ${exitCode}\n`);
    chmodSync(stub, 0o755);
    return run(hook, repo, [stubDir]);
  }

  test("runs the check command and refuses the push when it fails", () => {
    expect(withStub(1).code).toBe(1);
    expect(readFileSync(argsFile, "utf8").trim()).toBe("run check");
  });

  test("lets the push through when the check passes", () => {
    expect(withStub(0).code).toBe(0);
  });
});
