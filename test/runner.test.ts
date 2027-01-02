import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildClaudeArgs,
  resolveEntrypoint,
  resolveStatus,
  childGroupHolder,
  makeStopHandler,
  runSpawn,
  tryAcquireJobLock,
} from "../src/runner.ts";
import { reconcileOrphanedRuns } from "../src/daemon.ts";
import { isGroupAlive, isPidAlive, readGroupRecord } from "../src/run-group.ts";
import { MAX_SUMMARY } from "../src/result.ts";
import { errorSummary } from "../src/ts-shim.ts";
import { Database } from "bun:sqlite";
import { releaseFlock } from "../src/oneTime.ts";
import { openStore } from "../src/store/index.ts";
import { loadJob, type JobMeta } from "../src/jobs.ts";

const RUNNER = new URL("../src/runner.ts", import.meta.url).pathname;

interface SpawnResult {
  code: number;
  out: string;
  err: string;
  durationMs: number;
}

function spawnRunner(
  root: string,
  jobPath: string,
  extraEnv: Record<string, string> = {},
): SpawnResult {
  const t0 = Date.now();
  const proc = Bun.spawnSync(["bun", RUNNER, jobPath], {
    stdout: "pipe",
    stderr: "pipe",
    cwd: root,
    env: { ...process.env, CRONFISH_CONSUMER_ROOT: root, ...extraEnv },
  });
  return {
    code: proc.exitCode ?? 0,
    out: new TextDecoder().decode(proc.stdout),
    err: new TextDecoder().decode(proc.stderr),
    durationMs: Date.now() - t0,
  };
}

function writeJob(root: string, name: string, body: string): string {
  const cron = join(root, "cron");
  mkdirSync(cron, { recursive: true });
  const path = join(cron, name);
  writeFileSync(path, body, "utf-8");
  return path;
}

function latestLog(root: string, slug: string): string {
  const dir = join(root, ".cronfish", "logs", slug);
  if (!existsSync(dir)) return "";
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".log"))
    .sort();
  if (files.length === 0) return "";
  return readFileSync(join(dir, files[files.length - 1]!), "utf-8");
}

function lockPath(root: string, slug: string): string {
  return join(root, ".cronfish", "locks", slug, "runner.pid");
}

// The pid a lock file names (its leading digits, as any runner reads it).
function lockPid(path: string): number {
  return parseInt(readFileSync(path, "utf-8"), 10);
}

// Is the job lock at `path` free right now? Takes and drops it.
function lockIsFree(path: string): boolean {
  const h = tryAcquireJobLock(path);
  if (!h) return false;
  releaseFlock(h);
  return true;
}

// A child process that takes the lock at `path`, prints the outcome, and
// holds it until killed.
function spawnLockHolder(path: string): Bun.Subprocess<"ignore", "pipe", "inherit"> {
  const code = `
    const { tryAcquireJobLock } = await import(${JSON.stringify(RUNNER)});
    const h = tryAcquireJobLock(${JSON.stringify(path)});
    console.log(h ? "held" : "refused");
    setInterval(() => {}, 1000);
  `;
  return Bun.spawn(["bun", "-e", code], { stdout: "pipe", stderr: "inherit" });
}

async function firstLine(proc: Bun.Subprocess<"ignore", "pipe", "inherit">): Promise<string> {
  const reader = proc.stdout.getReader();
  let buf = "";
  while (!buf.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return buf.trim();
}

describe("tryAcquireJobLock", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cronfish-lock-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("excludes a second holder until released, and records the pid", () => {
    const path = join(dir, "runner.pid");
    const h = tryAcquireJobLock(path);
    expect(h).not.toBeNull();
    expect(lockPid(path)).toBe(process.pid);
    expect(tryAcquireJobLock(path)).toBeNull();
    releaseFlock(h!);
    expect(lockIsFree(path)).toBe(true);
  });

  test("a lock file this process cannot open throws, not 'held'", () => {
    const path = join(dir, "runner.pid");
    writeFileSync(path, "");
    chmodSync(path, 0o200);
    expect(() => tryAcquireJobLock(path)).toThrow();
  });

  test("a live bare pid from an older pid-file runner counts as held", () => {
    const path = join(dir, "runner.pid");
    writeFileSync(path, String(process.ppid));
    expect(tryAcquireJobLock(path)).toBeNull();
    expect(readFileSync(path, "utf-8")).toBe(String(process.ppid));
  });

  test("a dead bare pid is simply overwritten", () => {
    const path = join(dir, "runner.pid");
    writeFileSync(path, String(Bun.spawnSync(["true"]).pid));
    const h = tryAcquireJobLock(path);
    expect(h).not.toBeNull();
    expect(lockPid(path)).toBe(process.pid);
    releaseFlock(h!);
  });

  test("a flock runner's record is not mistaken for a pid-file holder", () => {
    // Left by a flock runner that has since exited, naming a pid that is now
    // some unrelated live process: the flock, not the content, decides.
    const path = join(dir, "runner.pid");
    writeFileSync(path, `${process.ppid}\nflock\n`);
    const h = tryAcquireJobLock(path);
    expect(h).not.toBeNull();
    releaseFlock(h!);
  });

  test("an older pid-file runner sees a held lock as running", async () => {
    const path = join(dir, "runner.pid");
    const holder = spawnLockHolder(path);
    try {
      expect(await firstLine(holder)).toBe("held");
      // The pid-file runner's own check, verbatim: O_EXCL create fails, then
      // parseInt of the content and a liveness probe decide.
      expect(() => openSync(path, "wx")).toThrow();
      const pid = parseInt(readFileSync(path, "utf-8").trim(), 10);
      expect(pid).toBe(holder.pid);
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      holder.kill("SIGKILL");
      await holder.exited;
    }
  }, 15_000);

  test("a holder killed with SIGKILL frees the lock at once", async () => {
    const path = join(dir, "runner.pid");
    const holder = spawnLockHolder(path);
    expect(await firstLine(holder)).toBe("held");
    expect(lockIsFree(path)).toBe(false);
    holder.kill("SIGKILL");
    await holder.exited;
    // No stale lock to detect or take over: the kernel released it.
    expect(lockIsFree(path)).toBe(true);
  }, 15_000);

  test("of many processes racing for the lock, exactly one gets it", async () => {
    const path = join(dir, "runner.pid");
    // Start from a file a dead run left behind, the case a pid-file lock
    // had to take over.
    writeFileSync(path, String(Bun.spawnSync(["true"]).pid));
    const racers = Array.from({ length: 6 }, () => spawnLockHolder(path));
    try {
      const outcomes = await Promise.all(racers.map(firstLine));
      expect(outcomes.filter((o) => o === "held").length).toBe(1);
      expect(outcomes.filter((o) => o === "refused").length).toBe(5);
    } finally {
      for (const r of racers) r.kill("SIGKILL");
      await Promise.all(racers.map((r) => r.exited));
    }
  }, 30_000);
});

describe("runner", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cronfish-runner-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("retries failing job and logs each attempt", () => {
    const counter = join(root, "counter.txt");
    const job = writeJob(
      root,
      "fail.ts",
      `export const config = {
  schedule: "manual",
  enabled: true,
  retries: 1,
  timeout: 30,
};
export default async function run() {
  const fs = await import("node:fs");
  fs.appendFileSync(${JSON.stringify(counter)}, "x");
  process.exit(1);
}
`,
    );
    const r = spawnRunner(root, job);
    expect(r.code).toBe(1);
    const runs = readFileSync(counter, "utf-8").length;
    expect(runs).toBe(2); // initial + 1 retry
    const log = latestLog(root, "fail-ts");
    expect(log).toContain("retry 1/1");
    expect(log).toContain("exit=1");
  }, 20_000);

  test("one-time fired past grace is refused, not run, and writes a sentinel", () => {
    const sentinel = join(root, "ran.txt");
    const oneTime = join(root, "cron", "one-time");
    mkdirSync(oneTime, { recursive: true });
    const job = join(oneTime, "expired.ts");
    writeFileSync(
      job,
      `export const config = { run_at: "2020-01-01T00:00:00Z", enabled: true };
export default async function run() {
  const fs = await import("node:fs");
  fs.writeFileSync(${JSON.stringify(sentinel)}, "ran");
}
`,
      "utf-8",
    );
    const r = spawnRunner(root, job);
    expect(r.code).toBe(0);
    expect(r.out + r.err).toContain("past grace");
    expect(existsSync(sentinel)).toBe(false); // job body never ran
    const errs = readdirSync(join(root, "cron", ".errors")).filter((f) =>
      f.endsWith(".txt"),
    );
    expect(errs).toHaveLength(1);
    expect(
      readFileSync(join(root, "cron", ".errors", errs[0]!), "utf-8"),
    ).toContain("runtime past grace");
  });

  test("concurrency=skip with live lock exits 0 without running", () => {
    const sentinel = join(root, "ran.txt");
    const job = writeJob(
      root,
      "skip.ts",
      `export const config = {
  schedule: "manual",
  enabled: true,
  concurrency: "skip",
  timeout: 5,
};
export default async function run() {
  const fs = await import("node:fs");
  fs.writeFileSync(${JSON.stringify(sentinel)}, "ran");
}
`,
    );
    // This test process holds the lock.
    const lp = lockPath(root, "skip-ts");
    mkdirSync(join(root, ".cronfish", "locks", "skip-ts"), { recursive: true });
    const held = tryAcquireJobLock(lp)!;
    try {
      const r = spawnRunner(root, job);
      expect(r.code).toBe(0);
      expect(r.out + r.err).toContain("concurrency=skip");
      expect(existsSync(sentinel)).toBe(false);
      // The runner did not claim it.
      expect(lockPid(lp)).toBe(process.pid);
    } finally {
      releaseFlock(held);
    }
  });

  test("a skip job yields to a live run of an older pid-file runner", () => {
    const sentinel = join(root, "ran.txt");
    const job = writeJob(
      root,
      "legacy.ts",
      `export const config = {
  schedule: "manual",
  enabled: true,
  concurrency: "skip",
  timeout: 5,
};
export default async function run() {
  const fs = await import("node:fs");
  fs.writeFileSync(${JSON.stringify(sentinel)}, "ran");
}
`,
    );
    // An older runner's lock: a bare live pid and no flock.
    const lp = lockPath(root, "legacy-ts");
    mkdirSync(join(root, ".cronfish", "locks", "legacy-ts"), { recursive: true });
    writeFileSync(lp, String(process.ppid));
    const r = spawnRunner(root, job);
    expect(r.code).toBe(0);
    expect(r.out + r.err).toContain("concurrency=skip");
    expect(existsSync(sentinel)).toBe(false);
    expect(readFileSync(lp, "utf-8")).toBe(String(process.ppid));
  });

  test("a lock file left by an old run does not block the job", () => {
    const sentinel = join(root, "ran.txt");
    const job = writeJob(
      root,
      "stale.ts",
      `export const config = {
  schedule: "manual",
  enabled: true,
  concurrency: "skip",
  timeout: 5,
};
export default async function run() {
  const fs = await import("node:fs");
  fs.writeFileSync(${JSON.stringify(sentinel)}, "ran");
}
`,
    );
    // A previous run's file, with a pid, but no process holding the flock.
    mkdirSync(join(root, ".cronfish", "locks", "stale-ts"), {
      recursive: true,
    });
    writeFileSync(
      lockPath(root, "stale-ts"),
      String(Bun.spawnSync(["true"]).pid),
      "utf-8",
    );
    const r = spawnRunner(root, job);
    expect(r.code).toBe(0);
    expect(existsSync(sentinel)).toBe(true);
    // Released on exit.
    expect(lockIsFree(lockPath(root, "stale-ts"))).toBe(true);
  });

  test("two runs of a skip job started together: exactly one runs", async () => {
    const ran = join(root, "ran.txt");
    const job = writeJob(
      root,
      "pair.ts",
      `export const config = {
  schedule: "manual",
  enabled: true,
  concurrency: "skip",
  timeout: 30,
};
export default async function run() {
  const fs = await import("node:fs");
  fs.appendFileSync(${JSON.stringify(ran)}, "x");
  await new Promise((r) => setTimeout(r, 3000));
}
`,
    );
    // A smoke test (process start-up is far slower than any lock window):
    // from a previous run's file, two simultaneous runs still yield one.
    mkdirSync(join(root, ".cronfish", "locks", "pair-ts"), { recursive: true });
    writeFileSync(lockPath(root, "pair-ts"), String(Bun.spawnSync(["true"]).pid));
    const spawnOne = () =>
      Bun.spawn(["bun", RUNNER, job], {
        stdout: "ignore",
        stderr: "ignore",
        cwd: root,
        env: { ...process.env, CRONFISH_CONSUMER_ROOT: root },
      });
    const procs = [spawnOne(), spawnOne()];
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes).toEqual([0, 0]);
    expect(readFileSync(ran, "utf-8")).toBe("x");
  }, 30_000);

  test("a one-time job whose file cannot be opened fails loudly", () => {
    const dirOT = join(root, "cron", "one-time");
    mkdirSync(dirOT, { recursive: true });
    const job = join(dirOT, "ro.ts");
    const runAt = new Date(Date.now() + 60_000).toISOString();
    writeFileSync(
      job,
      `export const config = { run_at: ${JSON.stringify(runAt)}, enabled: true };
export default async function run() {}
`,
    );
    chmodSync(job, 0o444);
    const r = spawnRunner(root, job, { HOME: root });
    // Not "lock held by another process", which would exit 0 silently.
    expect(r.code).not.toBe(0);
    expect(r.out + r.err).toContain("EACCES");
  });

  // Start a long skip job, wait for its lock record to name the job's group,
  // kill the runner with `sig`, and check a second start skips while the job
  // lives and the lock frees once the group is gone.
  async function killedRunnerKeepsLock(
    sig: "SIGTERM" | "SIGKILL",
    expectedCode: number,
  ): Promise<void> {
    const job = writeJob(
      root,
      "long.ts",
      `export const config = {
  schedule: "manual",
  enabled: true,
  concurrency: "skip",
  timeout: 60,
};
export default async function run() {
  await new Promise(r => setTimeout(r, 30_000));
}
`,
    );
    const proc = Bun.spawn(["bun", RUNNER, job], {
      stdout: "ignore",
      stderr: "ignore",
      cwd: root,
      env: { ...process.env, CRONFISH_CONSUMER_ROOT: root },
    });
    const lp = lockPath(root, "long-ts");
    // Read without probing: a probe could take the lock itself.
    const childPgid = (): number | null => {
      try {
        const m = /^child (\d+)$/m.exec(readFileSync(lp, "utf-8"));
        return m ? parseInt(m[1]!, 10) : null;
      } catch {
        return null;
      }
    };
    let pgid: number | null = null;
    try {
      const deadline = Date.now() + 10_000;
      while ((pgid = childPgid()) === null && Date.now() < deadline) {
        await Bun.sleep(50);
      }
      expect(pgid).not.toBeNull();
      expect(lockPid(lp)).toBe(proc.pid);
      proc.kill(sig);
      expect(await proc.exited).toBe(expectedCode);
      // The job outlives its runner and still holds the lock.
      expect(childGroupHolder(readFileSync(lp, "utf-8"))).toBe(pgid);
      expect(lockIsFree(lp)).toBe(false);
      const second = spawnRunner(root, job);
      expect(second.code).toBe(0);
      expect(second.out + second.err).toContain("concurrency=skip");
      if (sig === "SIGTERM") {
        expect(latestLog(root, "long-ts")).toContain("left running");
      }
    } finally {
      if (pgid !== null) {
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {}
      }
    }
    const gone = Date.now() + 5000;
    while (childGroupHolder(`child ${pgid}\n`) !== null && Date.now() < gone) {
      await Bun.sleep(50);
    }
    expect(lockIsFree(lp)).toBe(true);
  }

  test("SIGTERM on the runner keeps a skip lock held while its job still runs", async () => {
    await killedRunnerKeepsLock("SIGTERM", 143);
  }, 30_000);

  test("SIGKILL on the runner keeps a skip lock held while its job still runs", async () => {
    await killedRunnerKeepsLock("SIGKILL", 137);
  }, 30_000);

  test("a finished run leaves no child record in the lock", () => {
    const job = writeJob(
      root,
      "short.ts",
      `export const config = {
  schedule: "manual",
  enabled: true,
  concurrency: "skip",
  timeout: 60,
};
export default async function run() {}
`,
    );
    expect(spawnRunner(root, job).code).toBe(0);
    const lp = lockPath(root, "short-ts");
    expect(readFileSync(lp, "utf-8")).not.toContain("child ");
    expect(lockIsFree(lp)).toBe(true);
  }, 15_000);

  test("childGroupHolder: live group, dead group, and records without one", async () => {
    const p = Bun.spawn(["sleep", "30"], { detached: true });
    try {
      expect(childGroupHolder(`1\nflock\nchild ${p.pid}\n`)).toBe(p.pid);
    } finally {
      process.kill(-p.pid, "SIGKILL");
    }
    await p.exited;
    expect(childGroupHolder(`1\nflock\nchild ${p.pid}\n`)).toBeNull();
    expect(childGroupHolder("1\nflock\n")).toBeNull();
    expect(childGroupHolder("1234\n")).toBeNull();
  });

  test("tryAcquireJobLock refuses a record naming a live child group, takes a dead one", async () => {
    const dir = join(root, "lockdir");
    mkdirSync(dir, { recursive: true });
    const lp = join(dir, "runner.pid");
    const p = Bun.spawn(["sleep", "30"], { detached: true });
    try {
      writeFileSync(lp, `999999999\nflock\nchild ${p.pid}\n`);
      expect(tryAcquireJobLock(lp)).toBeNull();
    } finally {
      process.kill(-p.pid, "SIGKILL");
    }
    await p.exited;
    const h = tryAcquireJobLock(lp);
    expect(h).not.toBeNull();
    try {
      expect(readFileSync(lp, "utf-8")).not.toContain("child ");
    } finally {
      releaseFlock(h!);
    }
  });

  test("SIGTERM while queued for the lock leaves the holder's lock alone", async () => {
    const job = writeJob(
      root,
      "queued.ts",
      `export const config = {
  schedule: "manual",
  enabled: true,
  concurrency: "queue",
  timeout: 60,
};
export default async function run() {}
`,
    );
    // Another process (this test runner) holds the lock.
    const lp = lockPath(root, "queued-ts");
    mkdirSync(join(root, ".cronfish", "locks", "queued-ts"), {
      recursive: true,
    });
    const held = tryAcquireJobLock(lp)!;
    try {
      const proc = Bun.spawn(["bun", RUNNER, job], {
        stdout: "ignore",
        stderr: "ignore",
        cwd: root,
        env: { ...process.env, CRONFISH_CONSUMER_ROOT: root },
      });
      // Let the runner reach the lock wait, then stop it there.
      await Bun.sleep(1500);
      proc.kill("SIGTERM");
      const code = await proc.exited;
      expect(code).toBe(143);
      // Still ours: the queued runner neither took nor disturbed it.
      expect(lockIsFree(lp)).toBe(false);
      expect(lockPid(lp)).toBe(process.pid);
    } finally {
      releaseFlock(held);
    }
  }, 15_000);

  test("daemon env: links the run request, records scheduled_for, stamps last_run", async () => {
    const job = writeJob(
      root,
      "linked.ts",
      `export const config = {
  schedule: "manual",
  enabled: true,
  timeout: 30,
};
export default async function run() {
  console.log("[linked] ran");
}
`,
    );
    // The daemon seeds the job row + run request before spawning the runner.
    const cronDir = join(root, "cron");
    const seed = await openStore(root);
    await seed.upsertJob(loadJob(job, undefined, cronDir));
    const jobId = (await seed.getJobIdBySlug("linked-ts"))!;
    const reqId = await seed.insertRunRequest(jobId);
    await seed.close();

    const scheduledFor = "2026-07-17T12:00:00.000Z";
    const r = spawnRunner(root, job, {
      CRONFISH_TRIGGER: "manual",
      CRONFISH_RUN_REQUEST_ID: String(reqId),
      CRONFISH_SCHEDULED_FOR: scheduledFor,
    });
    expect(r.code).toBe(0);

    const store = await openStore(root);
    const db = store.rawHandleForTests!();
    const req = (await store.getRunRequest(reqId))!;
    expect(req.invocation_id).not.toBeNull();
    const inv = db
      .query(
        "SELECT trigger, scheduled_for, status FROM cron_invocations WHERE id = $id",
      )
      .get({ $id: req.invocation_id }) as {
      trigger: string;
      scheduled_for: string | null;
      status: string;
    };
    expect(inv.trigger).toBe("manual");
    expect(inv.scheduled_for).toBe(scheduledFor);
    expect(inv.status).toBe("ok");
    const jobRow = db
      .query(
        "SELECT last_run_at, last_status FROM cron_jobs WHERE slug = 'linked-ts'",
      )
      .get() as { last_run_at: string | null; last_status: string | null };
    expect(jobRow.last_run_at).not.toBeNull();
    expect(jobRow.last_status).toBe("ok");
    await store.close();
  }, 20_000);

  test("runs a .sh job and captures stdout to the log", () => {
    const sentinel = join(root, "ran.txt");
    const job = writeJob(
      root,
      "hello.sh",
      `#!/bin/bash
# ---
# schedule: manual
# enabled: true
# timeout: 10
# ---
echo hello-from-sh
touch ${JSON.stringify(sentinel)}
`,
    );
    const r = spawnRunner(root, job);
    expect(r.code).toBe(0);
    expect(existsSync(sentinel)).toBe(true);
    const log = latestLog(root, "hello-sh");
    expect(log).toContain("kind=sh");
    expect(log).toContain("hello-from-sh");
    expect(log).toContain("exit=0");
  }, 15_000);

  test("timeout kills the child and reports 124", () => {
    const job = writeJob(
      root,
      "slow.ts",
      `export const config = {
  schedule: "manual",
  enabled: true,
  timeout: 1,
};
export default async function run() {
  await new Promise(r => setTimeout(r, 10_000));
}
`,
    );
    const r = spawnRunner(root, job);
    expect(r.code).toBe(124);
    // Should complete well under the 10s sleep.
    expect(r.durationMs).toBeLessThan(8_000);
    const log = latestLog(root, "slow-ts");
    expect(log).toContain("timeout after 1s");
  }, 15_000);
});

describe("runner — reported result decides status", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cronfish-result-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // Runs a .sh job that prints `body` and exits with `code`, then returns the
  // ledger row the runner wrote for it.
  async function runShJob(name: string, body: string, code = 0) {
    const job = writeJob(
      root,
      `${name}.sh`,
      `#!/bin/bash
# ---
# schedule: manual
# enabled: true
# timeout: 10
# ---
${body}
exit ${code}
`,
    );
    const r = spawnRunner(root, job, { CRONFISH_TRIGGER: "manual" });
    const store = await openStore(root);
    const inv = store
      .rawHandleForTests!()
      .query(
        `SELECT i.status, i.exit_code, i.result_ok, i.result_summary, j.last_status
           FROM cron_invocations i JOIN cron_jobs j ON j.id = i.job_id
          WHERE j.slug = $slug ORDER BY i.id DESC LIMIT 1`,
      )
      .get({ $slug: `${name}-sh` }) as {
      status: string;
      exit_code: number;
      result_ok: number | null;
      result_summary: string | null;
      last_status: string;
    };
    await store.close();
    return { r, inv, log: latestLog(root, `${name}-sh`) };
  }

  const sentinel = (o: object) =>
    `echo '__CRONFISH_RESULT_V1__::${JSON.stringify(o)}'`;

  test("exit 0 with ok:false is recorded as a failure, with the reason", async () => {
    const { r, inv, log } = await runShJob(
      "softfail",
      sentinel({ summary: "upstream rejected 3 items", ok: false }),
    );
    expect(r.code).toBe(0);
    expect(inv.status).toBe("fail");
    expect(inv.last_status).toBe("fail");
    expect(inv.exit_code).toBe(0);
    expect(inv.result_ok).toBe(0);
    expect(inv.result_summary).toBe("upstream rejected 3 items");
    expect(log).toContain('job reported ok=false: "upstream rejected 3 items"');
  }, 20_000);

  test("exit 0 with ok:true is ok", async () => {
    const { inv } = await runShJob(
      "softok",
      sentinel({ summary: "all good", ok: true }),
    );
    expect(inv.status).toBe("ok");
    expect(inv.last_status).toBe("ok");
  }, 20_000);

  test("exit 0 with a result that has no ok field is ok", async () => {
    const { inv } = await runShJob(
      "nook",
      sentinel({ summary: "no verdict given" }),
    );
    expect(inv.status).toBe("ok");
  }, 20_000);

  test("exit 0 with no parsed result is ok", async () => {
    const { inv } = await runShJob("noresult", "echo just some output");
    expect(inv.status).toBe("ok");
    expect(inv.result_summary).toBeNull();
  }, 20_000);

  test("exit 0 with malformed result output is ok", async () => {
    const { inv } = await runShJob(
      "badresult",
      `echo '__CRONFISH_RESULT_V1__::{not json'`,
    );
    expect(inv.status).toBe("ok");
  }, 20_000);

  test("non-zero exit is a failure regardless of a reported ok:true", async () => {
    const { inv } = await runShJob(
      "hardfail",
      sentinel({ summary: "claimed fine", ok: true }),
      3,
    );
    expect(inv.status).toBe("fail");
    expect(inv.exit_code).toBe(3);
  }, 20_000);

  test("ok:false does not trigger retries (retries follow the exit code)", async () => {
    const job = writeJob(
      root,
      "noretry.sh",
      `#!/bin/bash
# ---
# schedule: manual
# enabled: true
# timeout: 10
# retries: 2
# ---
${sentinel({ summary: "nothing to do", ok: false })}
`,
    );
    const r = spawnRunner(root, job, { CRONFISH_TRIGGER: "manual" });
    expect(r.code).toBe(0);
    const log = latestLog(root, "noretry-sh");
    expect(log).not.toContain("[runner] retry");
    expect(log).toContain('job reported ok=false: "nothing to do"');
  }, 20_000);

  test("a retry that succeeds is not failed by an earlier attempt's ok:false", async () => {
    const flag = join(root, "attempted");
    const job = writeJob(
      root,
      "retryok.sh",
      `#!/bin/bash
# ---
# schedule: manual
# enabled: true
# timeout: 20
# retries: 1
# ---
if [ ! -e ${JSON.stringify(flag)} ]; then
  touch ${JSON.stringify(flag)}
  ${sentinel({ summary: "transient upstream error", ok: false })}
  exit 1
fi
echo recovered
`,
    );
    const r = spawnRunner(root, job, { CRONFISH_TRIGGER: "manual" });
    expect(r.code).toBe(0);
    const store = await openStore(root);
    const inv = store
      .rawHandleForTests!()
      .query(
        "SELECT status, result_summary FROM cron_invocations ORDER BY id DESC LIMIT 1",
      )
      .get() as { status: string; result_summary: string | null };
    await store.close();
    expect(inv.status).toBe("ok");
    expect(inv.result_summary).toBeNull();
  }, 30_000);

  test("a newline in the summary cannot forge runner log lines", async () => {
    const { inv, log } = await runShJob(
      "forge",
      sentinel({ summary: "a\n[runner] exit=0 forged", ok: false }),
    );
    expect(inv.status).toBe("fail");
    expect(log).not.toContain("\n[runner] exit=0 forged");
  }, 20_000);

  test("resolveStatus: crash and timeout outrank the result", () => {
    const okRow = { summary: "s", ok: true, json: "{}", truncated: false };
    const badRow = { summary: "s", ok: false, json: "{}", truncated: false };
    expect(resolveStatus(true, { code: 0, timedOut: false }, okRow)).toBe(
      "crashed",
    );
    expect(resolveStatus(false, { code: 124, timedOut: true }, okRow)).toBe(
      "timeout",
    );
    expect(resolveStatus(false, { code: 0, timedOut: false }, badRow)).toBe(
      "fail",
    );
  });
});

describe("buildClaudeArgs — permission posture", () => {
  const BIN = "/usr/bin/claude";

  test("no allowed_tools → skip-permissions (backward compatible)", () => {
    const args = buildClaudeArgs(BIN, {}, "haiku", "do the thing");
    expect(args).toEqual([
      BIN,
      "--dangerously-skip-permissions",
      "--model",
      "haiku",
      "-p",
      "do the thing",
    ]);
  });

  test("allowed_tools → capability fence, no skip-permissions", () => {
    const args = buildClaudeArgs(
      BIN,
      { allowed_tools: ["Read", "Bash(git *)", "mcp__linear__*"] },
      "sonnet",
      "prompt",
    );
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args).toContain("--permission-mode");
    expect(args).toContain("default");
    const i = args.indexOf("--allowedTools");
    expect(i).toBeGreaterThan(-1);
    // each tool is its own variadic arg
    expect(args.slice(i + 1, i + 4)).toEqual([
      "Read",
      "Bash(git *)",
      "mcp__linear__*",
    ]);
    expect(args).toContain("--model");
    expect(args[args.length - 2]).toBe("-p");
    expect(args[args.length - 1]).toBe("prompt");
  });

  test("empty allowed_tools [] still fences (denies everything off-list)", () => {
    const args = buildClaudeArgs(BIN, { allowed_tools: [] }, "haiku", "p");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args).toContain("--allowedTools");
  });

  test("max_cost adds --max-budget-usd", () => {
    const args = buildClaudeArgs(BIN, { max_cost: 0.5 }, "haiku", "p");
    const i = args.indexOf("--max-budget-usd");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("0.5");
  });

  test("no max_cost omits the budget flag", () => {
    const args = buildClaudeArgs(BIN, {}, "haiku", "p");
    expect(args).not.toContain("--max-budget-usd");
  });

  test("max_cost composes with the permission fence", () => {
    const args = buildClaudeArgs(
      BIN,
      { allowed_tools: ["Read"], max_cost: 2 },
      "haiku",
      "p",
    );
    expect(args).toContain("--allowedTools");
    expect(args).toContain("--max-budget-usd");
    expect(args).not.toContain("--dangerously-skip-permissions");
  });

  test("read_only denies the mutating built-ins", () => {
    const args = buildClaudeArgs(BIN, { read_only: true }, "haiku", "p");
    const i = args.indexOf("--disallowedTools");
    expect(i).toBeGreaterThan(-1);
    expect(args.slice(i + 1, i + 5)).toEqual([
      "Write",
      "Edit",
      "NotebookEdit",
      "Bash",
    ]);
    // read_only alone keeps the skip-permissions default for everything else
    expect(args).toContain("--dangerously-skip-permissions");
  });

  test("read_only composes with the allowlist (deny + allow both present)", () => {
    const args = buildClaudeArgs(
      BIN,
      { allowed_tools: ["Read", "mcp__linear__*"], read_only: true },
      "haiku",
      "p",
    );
    expect(args).toContain("--allowedTools");
    expect(args).toContain("--disallowedTools");
    expect(args).not.toContain("--dangerously-skip-permissions");
  });

  test("no read_only omits the deny flag", () => {
    const args = buildClaudeArgs(BIN, {}, "haiku", "p");
    expect(args).not.toContain("--disallowedTools");
  });

  test("appendSystemPrompt injects --append-system-prompt before -p", () => {
    const args = buildClaudeArgs(BIN, {}, "haiku", "body", "SYSTEM PRELUDE");
    const i = args.indexOf("--append-system-prompt");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("SYSTEM PRELUDE");
    // The prelude precedes --model ... -p, so it prepends the job body.
    expect(i).toBeLessThan(args.indexOf("--model"));
    expect(args[args.length - 2]).toBe("-p");
    expect(args[args.length - 1]).toBe("body");
  });

  test("no appendSystemPrompt omits the flag (backward compatible)", () => {
    const args = buildClaudeArgs(BIN, {}, "haiku", "p");
    expect(args).not.toContain("--append-system-prompt");
  });

  test("empty appendSystemPrompt omits the flag", () => {
    const args = buildClaudeArgs(BIN, {}, "haiku", "p", "");
    expect(args).not.toContain("--append-system-prompt");
  });

  test("appendSystemPrompt composes with the capability fence", () => {
    const args = buildClaudeArgs(
      BIN,
      { allowed_tools: ["Read"] },
      "haiku",
      "p",
      "PRELUDE",
    );
    expect(args).toContain("--allowedTools");
    const i = args.indexOf("--append-system-prompt");
    expect(i).toBeGreaterThan(-1);
    expect(i).toBeLessThan(args.indexOf("--model"));
  });
});

describe("resolveEntrypoint — claude.entrypoint_command", () => {
  let root: string;
  let fd: number;
  const prevConsumerRoot = process.env.CRONFISH_CONSUMER_ROOT;
  const job = (entrypoint?: boolean) => ({ entrypoint }) as JobMeta;
  const configure = (command: string) =>
    writeFileSync(
      join(root, ".cronfish.json"),
      JSON.stringify({ claude: { entrypoint_command: command } }),
    );

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cronfish-ep-"));
    process.env.CRONFISH_CONSUMER_ROOT = root;
    fd = openSync(join(root, "run.log"), "a");
  });
  afterEach(() => {
    closeSync(fd);
    if (prevConsumerRoot === undefined)
      delete process.env.CRONFISH_CONSUMER_ROOT;
    else process.env.CRONFISH_CONSUMER_ROOT = prevConsumerRoot;
    rmSync(root, { recursive: true, force: true });
  });

  test("returns the command's trimmed stdout", () => {
    configure("printf '  PRELUDE\\n  '");
    expect(resolveEntrypoint(job(), fd)).toBe("PRELUDE");
  });

  test("entrypoint: false opts the job out even when configured", () => {
    configure("echo SHOULD_NOT_RUN");
    expect(resolveEntrypoint(job(false), fd)).toBeUndefined();
  });

  test("undefined entrypoint still applies the command (default on)", () => {
    configure("echo ON_BY_DEFAULT");
    expect(resolveEntrypoint(job(undefined), fd)).toBe("ON_BY_DEFAULT");
  });

  test("no config → undefined", () => {
    expect(resolveEntrypoint(job(), fd)).toBeUndefined();
  });

  test("non-zero exit → undefined (non-blocking)", () => {
    configure("echo partial; exit 3");
    expect(resolveEntrypoint(job(), fd)).toBeUndefined();
  });

  test("empty output → undefined", () => {
    configure("true");
    expect(resolveEntrypoint(job(), fd)).toBeUndefined();
  });
});

describe("runner — timeout, stop signal, thrown error", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cronfish-stop-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("a grandchild that ignores SIGTERM is dead once the timeout is over", async () => {
    const pidFile = join(root, "grandchild.pid");
    const fd = openSync(join(root, "run.log"), "a");
    // The inner shell ignores SIGTERM (and passes that on to its sleep).
    const inner = `trap "" TERM; echo $$ > ${pidFile}; sleep 30`;
    const r = await runSpawn(
      { cmd: ["sh", "-c", `sh -c '${inner}' & sleep 30`], cwd: root },
      fd,
      0.5,
      { killGraceMs: 200 },
    );
    closeSync(fd);
    expect(r).toEqual({ code: 124, timedOut: true });
    const pid = parseInt(readFileSync(pidFile, "utf-8"), 10);
    // The SIGKILL is sent, but on a busy machine the process can stay visible
    // for a moment. Left alone it would live 30s, so 5s still proves the kill.
    const deadline = Date.now() + 5_000;
    while (isPidAlive(pid) && Date.now() < deadline) await Bun.sleep(20);
    expect(isPidAlive(pid)).toBe(false);
  }, 10_000);

  // The ledger write of a stopped runner: waits for it, but only so long.
  function stopWith(finish: () => Promise<void>, waitMs: number) {
    const events: string[] = [];
    let stopping = false;
    let done!: () => void;
    const exited = new Promise<number>((r) => {
      done = () => r(0);
    });
    const t0 = Date.now();
    const handler = makeStopHandler({
      finish: async () => {
        await finish();
        events.push("written");
      },
      waitMs,
      exit: (code) => {
        events.push(`exit ${code}`);
        done();
      },
      isStopping: () => stopping,
      markStopping: () => {
        stopping = true;
      },
      beforeExit: () => {},
    });
    return { events, handler, exited, elapsed: () => Date.now() - t0 };
  }

  test("a SIGTERM-stopped runner waits for a slow ledger write, then exits 143", async () => {
    const s = stopWith(() => Bun.sleep(300), 5_000);
    s.handler("SIGTERM");
    await s.exited;
    expect(s.events).toEqual(["written", "exit 143"]);
  });

  test("a ledger write that never answers does not hold the exit past the limit", async () => {
    const s = stopWith(() => new Promise<void>(() => {}), 200);
    s.handler("SIGINT");
    await s.exited;
    expect(s.events).toEqual(["exit 130"]);
    expect(s.elapsed()).toBeLessThan(2_000);
  });

  test("a ledger write that fails still exits", async () => {
    const s = stopWith(() => Promise.reject(new Error("db down")), 5_000);
    s.handler("SIGTERM");
    await s.exited;
    expect(s.events).toEqual(["exit 143"]);
  });

  test("a job that throws has its error's first line as the run's summary", async () => {
    const job = writeJob(
      root,
      "boom.ts",
      `export const config = { schedule: "manual", enabled: true, timeout: 30 };
export default async function run() {
  throw new Error("upstream said no\\nsecond line of detail");
}
`,
    );
    expect(spawnRunner(root, job).code).toBe(1);
    const db = new Database(join(root, ".cronfish", "db.sqlite"));
    try {
      expect(
        db.query("SELECT status, result_summary FROM cron_invocations").get(),
      ).toEqual({ status: "fail", result_summary: "upstream said no" });
    } finally {
      db.close();
    }
  }, 15_000);

  test("errorSummary cuts a long first line to the summary limit", () => {
    expect(errorSummary(new Error("x".repeat(500)))).toHaveLength(MAX_SUMMARY);
    expect(errorSummary("plain string thrown")).toBe("plain string thrown");
    expect(errorSummary(new Error(""))).toBe("job threw an error");
  });

  // A runner stopped by SIGTERM: what the row says right after, and after the
  // sweep runs at a time past the run's timeout.
  async function sigtermRunner(
    name: string,
    jobBody: string,
    ready: (logs: string) => boolean,
    needsGroup = true,
  ) {
    const job = writeJob(root, name, jobBody);
    const slug = name.replace(".", "-");
    const proc = Bun.spawn(["bun", RUNNER, job], {
      stdout: "ignore",
      stderr: "ignore",
      cwd: root,
      env: { ...process.env, CRONFISH_CONSUMER_ROOT: root },
    });
    const logs = join(root, ".cronfish", "logs", slug);
    const groupPgid = (): number => {
      const rec = existsSync(logs) ? readdirSync(logs).find((f) => f.endsWith(".group")) : undefined;
      // The record is written non-atomically: a half-written file reads as null.
      return (rec ? readGroupRecord(join(logs, rec))?.pgid : undefined) ?? 0;
    };
    let pgid = 0;
    try {
      const deadline = Date.now() + 15_000;
      while (!(ready(logs) && (!needsGroup || groupPgid() > 0)) && Date.now() < deadline) {
        await Bun.sleep(50);
      }
      expect(ready(logs)).toBe(true);
      pgid = groupPgid();
      proc.kill("SIGTERM");
      expect(await proc.exited).toBe(143);
    } catch (e) {
      proc.kill("SIGKILL");
      const leaked = groupPgid();
      if (leaked > 0) {
        try {
          process.kill(-leaked, "SIGKILL");
        } catch {}
      }
      throw e;
    }
    const rows = (): unknown[] => {
      const db = new Database(join(root, ".cronfish", "db.sqlite"));
      try {
        return db.query("SELECT status, exit_code, result_summary FROM cron_invocations").all();
      } finally {
        db.close();
      }
    };
    const sweep = async (): Promise<number> => {
      const store = await openStore(root);
      try {
        return await reconcileOrphanedRuns(store, {
          now: new Date(Date.now() + 2 * 3_600_000),
          killGraceMs: 300,
          log: () => {},
        });
      } finally {
        await store.close();
      }
    };
    return { pgid, rows, sweep };
  }

  const hasGroupRecord = (logs: string): boolean =>
    existsSync(logs) && readdirSync(logs).some((f) => f.endsWith(".group"));

  test("SIGTERM on a runner whose job hangs leaves the row running; the sweep kills the group and closes it", async () => {
    const r = await sigtermRunner(
      "stopped-hang.ts",
      `export const config = { schedule: "manual", enabled: true, timeout: 600 };
export default async function run() {
  await new Promise((r) => setTimeout(r, 120_000));
}
`,
      hasGroupRecord,
    );
    try {
      expect(isGroupAlive(r.pgid)).toBe(true);
      expect(r.rows()).toEqual([{ status: "running", exit_code: null, result_summary: null }]);
      expect(await r.sweep()).toBe(1);
      expect(isGroupAlive(r.pgid)).toBe(false);
      expect(r.rows()).toEqual([{ status: "crashed", exit_code: null, result_summary: null }]);
    } finally {
      try {
        process.kill(-r.pgid, "SIGKILL");
      } catch {}
    }
  }, 40_000);

  test("SIGTERM on a runner whose job then finishes: the sweep records the job's real result", async () => {
    const r = await sigtermRunner(
      "stopped-finish.ts",
      `import { existsSync } from "node:fs";
export const config = { schedule: "manual", enabled: true, timeout: 600 };
export default async function run() {
  // Waits for the test's flag file (written once the runner is stopped); 20s is the fallback.
  const flag = ${JSON.stringify(join(root, "stopped-finish-go"))};
  const end = Date.now() + 20_000;
  while (!existsSync(flag) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return { summary: "finished without its runner", ok: true };
}
`,
      hasGroupRecord,
    );
    try {
      expect(r.rows()).toEqual([{ status: "running", exit_code: null, result_summary: null }]);
      writeFileSync(join(root, "stopped-finish-go"), "");
      const end = Date.now() + 15_000;
      while (isGroupAlive(r.pgid) && Date.now() < end) await Bun.sleep(50);
      expect(isGroupAlive(r.pgid)).toBe(false);
      expect(await r.sweep()).toBe(1);
      expect(r.rows()).toEqual([
        { status: "ok", exit_code: null, result_summary: "finished without its runner" },
      ]);
    } finally {
      try {
        process.kill(-r.pgid, "SIGKILL");
      } catch {}
    }
  }, 40_000);

  test("SIGTERM on a runner with no live job still records crashed", async () => {
    // The job failed and the runner waits to retry: no job group is alive.
    const r = await sigtermRunner(
      "stopped-idle.ts",
      `export const config = { schedule: "manual", enabled: true, timeout: 600, retries: 1 };
export default async function run() {
  throw new Error("first attempt fails");
}
`,
      (logs) => latestLog(root, "stopped-idle-ts").includes("retry 1/1") && existsSync(logs),
      false,
    );
    expect(r.rows()).toEqual([{ status: "crashed", exit_code: 143, result_summary: null }]);
  }, 40_000);

  // The runner is killed with SIGKILL while its job hangs. The daemon's sweep
  // then kills the job's group, closes the row, and the next run starts.
  test.each([["with", true], ["without", false]] as const)(
    "SIGKILLed runner, job hangs, %s concurrency: the sweep frees the job and the next run starts",
    async (_name, withLock) => {
      const flag = join(root, "second-run");
      const job = writeJob(
        root,
        "hang.ts",
        `import { existsSync } from "node:fs";
export const config = { schedule: "manual", enabled: true, timeout: 600${withLock ? ', concurrency: "skip"' : ""} };
export default async function run() {
  if (existsSync(${JSON.stringify(flag)})) return { summary: "second run", ok: true };
  await new Promise((r) => setTimeout(r, 120_000));
}
`,
      );
      const proc = Bun.spawn(["bun", RUNNER, job], {
        stdout: "ignore",
        stderr: "ignore",
        cwd: root,
        env: { ...process.env, CRONFISH_CONSUMER_ROOT: root },
      });
      const logs = join(root, ".cronfish", "logs", "hang-ts");
      const recordFile = (): string | undefined =>
        existsSync(logs) ? readdirSync(logs).find((f) => f.endsWith(".group")) : undefined;
      let pgid = 0;
      try {
        const deadline = Date.now() + 15_000;
        while (!recordFile() && Date.now() < deadline) await Bun.sleep(50);
        expect(recordFile()).toBeDefined();
        pgid = readGroupRecord(join(logs, recordFile()!))!.pgid;
        proc.kill("SIGKILL");
        await proc.exited;
        expect(isGroupAlive(pgid)).toBe(true); // the job outlived its runner
        if (withLock) expect(lockIsFree(lockPath(root, "hang-ts"))).toBe(false);

        const store = await openStore(root);
        try {
          const swept = await reconcileOrphanedRuns(store, {
            now: new Date(Date.now() + 2 * 3_600_000),
            killGraceMs: 300,
            log: () => {},
          });
          expect(swept).toBe(1);
          expect(await store.listRunningInvocations()).toEqual([]);
        } finally {
          await store.close();
        }
        expect(isGroupAlive(pgid)).toBe(false);
        if (withLock) expect(lockIsFree(lockPath(root, "hang-ts"))).toBe(true);

        writeFileSync(flag, "");
        const second = spawnRunner(root, job);
        expect(second.code).toBe(0);
        expect(second.out + second.err).not.toContain("skipping");
        const db = new Database(join(root, ".cronfish", "db.sqlite"));
        try {
          expect(
            db.query("SELECT status, result_summary FROM cron_invocations ORDER BY id").all(),
          ).toEqual([
            { status: "crashed", result_summary: null },
            { status: "ok", result_summary: "second run" },
          ]);
        } finally {
          db.close();
        }
      } finally {
        if (pgid) {
          try {
            process.kill(-pgid, "SIGKILL");
          } catch {}
        }
      }
    },
    40_000,
  );
});
