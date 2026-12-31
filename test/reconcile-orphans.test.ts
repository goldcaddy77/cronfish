// Boot reconcile of rows a previous daemon life left 'running'. Runs against
// every store backend (SQLite always, Postgres when a test database is
// reachable) via the shared harness.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { maxRunMs } from "../src/runner.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  reconcileOrphanedRuns,
  runHousekeeping,
  type DaemonCtx,
} from "../src/daemon.ts";
import type { CronStore } from "../src/store/index.ts";
import type { JobMeta } from "../src/jobs.ts";
import {
  groupBelongsToRun,
  groupRecordPath,
  isGroupAlive,
  processStartTime,
  writeGroupRecord,
  type GroupProbe,
} from "../src/run-group.ts";
import { BACKENDS, type StoreKit } from "./support/store-harness.ts";

function meta(overrides: Partial<JobMeta> & { slug: string }): JobMeta {
  return {
    path: `/cron/${overrides.slug}.md`,
    kind: "md",
    enabled: true,
    schedule: "5m",
    ...overrides,
  };
}

const HOUR_MS = 3_600_000;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

describe("maxRunMs", () => {
  test("covers every attempt's timeout, the retry waits and a grace", () => {
    // default timeout 300s, no retries: 300s + 60s grace
    expect(maxRunMs(null, 0)).toBe(360_000);
    // 2 retries at 100s: 3 * 100 + waits 5 + 15, + 60s grace
    expect(maxRunMs(100, 2)).toBe((300 + 5 + 15) * 1000 + 60_000);
  });
});

describe.each(BACKENDS)("boot reconcile [%s]", (_name, factory) => {
  let store: CronStore;
  let kit: StoreKit;
  let dispose: () => Promise<void>;
  let logs: string[];
  const log = (m: string): void => void logs.push(m);

  beforeEach(async () => {
    const built = await factory();
    store = built.store;
    kit = built.kit;
    dispose = built.dispose;
    logs = [];
  });
  afterEach(async () => {
    await dispose();
  });

  async function seedRunning(
    slug: string,
    startedAt: string,
    jobOpts: Partial<JobMeta> = {},
  ): Promise<number> {
    await store.upsertJob(meta({ slug, ...jobOpts }));
    const jobId = (await store.getJobIdBySlug(slug))!;
    const before = new Set(await kit.invocationIds());
    await kit.seedInvocation(jobId, { startedAt, status: "running" });
    return (await kit.invocationIds()).find((i) => !before.has(i))!;
  }

  const fields = async (id: number) =>
    (await kit.invocationFields(id, [
      "status",
      "finished_at",
      "duration_ms",
      "exit_code",
    ]))! as {
      status: string;
      finished_at: string | null;
      duration_ms: number | null;
      exit_code: number | null;
    };

  test("repairs an orphaned row and logs the count once", async () => {
    const id = await seedRunning("a-md", ago(2 * HOUR_MS));
    expect(await reconcileOrphanedRuns(store, { log })).toBe(1);
    const row = await fields(id);
    expect(row.status).toBe("crashed");
    expect(row.finished_at).not.toBeNull();
    expect(row.duration_ms).toBeGreaterThanOrEqual(HOUR_MS);
    expect(row.exit_code).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("reconciled 1 orphaned run");
  });

  test("leaves a live run alone", async () => {
    await store.upsertJob(meta({ slug: "live-md" }));
    const jobId = (await store.getJobIdBySlug("live-md"))!;
    const id = await store.startInvocation(jobId, "schedule", "/tmp/l.log");
    expect(await reconcileOrphanedRuns(store, { log })).toBe(0);
    expect((await fields(id)).status).toBe("running");
    expect(logs).toEqual([]);
  });

  test("judges each row against its own job's timeout", async () => {
    const started = ago(30 * 60_000); // 30 minutes ago
    const longJob = await seedRunning("long-md", started, { timeout: 3600 });
    const shortJob = await seedRunning("short-md", started, { timeout: 60 });
    expect(await reconcileOrphanedRuns(store, { log })).toBe(1);
    expect((await fields(longJob)).status).toBe("running");
    expect((await fields(shortJob)).status).toBe("crashed");
  });

  test("a runner that finishes after the reconcile wins", async () => {
    const id = await seedRunning("late-md", ago(2 * HOUR_MS));
    await reconcileOrphanedRuns(store, { log });
    expect((await fields(id)).status).toBe("crashed");
    await store.finishInvocation(id, "ok", 0, { summary: "done", ok: true });
    const row = await fields(id);
    expect(row.status).toBe("ok");
    expect(row.exit_code).toBe(0);
  });

  test("a reconcile never overwrites a row that already finished", async () => {
    const id = await seedRunning("done-md", ago(2 * HOUR_MS));
    await store.finishInvocation(id, "ok", 0);
    // Even a predicate that accepts everything cannot flip a finished row.
    expect(await store.reconcileRunningInvocations(() => true)).toBe(0);
    expect((await fields(id)).status).toBe("ok");
    expect(await reconcileOrphanedRuns(store, { log })).toBe(0);
    expect((await fields(id)).status).toBe("ok");
  });

  test("nothing to repair logs nothing and is idempotent", async () => {
    expect(await reconcileOrphanedRuns(store, { log })).toBe(0);
    await seedRunning("b-md", ago(2 * HOUR_MS));
    expect(await reconcileOrphanedRuns(store, { log })).toBe(1);
    expect(await reconcileOrphanedRuns(store, { log })).toBe(0);
    expect(logs).toHaveLength(1);
  });
});

describe.each(BACKENDS)("daily housekeeping reconcile [%s]", (_name, factory) => {
  test("runHousekeeping repairs an aged orphan even with no retention config", async () => {
    const { store, kit, dispose } = await factory();
    try {
      await store.upsertJob(meta({ slug: "h-md" }));
      const jobId = (await store.getJobIdBySlug("h-md"))!;
      await kit.seedInvocation(jobId, {
        startedAt: ago(2 * HOUR_MS),
        status: "running",
      });
      const root = mkdtempSync(join(tmpdir(), "cronfish-hk-"));
      try {
        await runHousekeeping({ store, consumerRoot: root } as DaemonCtx, new Date());
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
      const id = (await kit.invocationIds())[0]!;
      expect((await kit.invocationFields(id, ["status"]))!.status).toBe("crashed");
    } finally {
      await dispose();
    }
  });
});

// --- The sweep's reach: process groups and logs ---

describe("groupBelongsToRun — never a reused process id", () => {
  const rec = {
    runnerPid: 1,
    runnerStart: "r",
    pgid: 500,
    pgidStart: "Mon Jan  1 00:00:00 2026",
    bootStart: "boot-1",
  };
  const probe = (p: {
    group: boolean;
    leader: boolean;
    start: string | null;
    boot?: string | null;
  }): GroupProbe => ({
    bootStart: () => (p.boot === undefined ? "boot-1" : p.boot),
    isGroupAlive: () => p.group,
    isPidAlive: () => p.leader,
    startOf: () => p.start,
  });

  test.each([
    ["group gone", { group: false, leader: false, start: null }, false],
    ["leader gone, members remain, same boot", { group: true, leader: false, start: null }, true],
    ["leader gone, machine rebooted since", { group: true, leader: false, start: null, boot: "boot-2" }, false],
    ["leader gone, boot unreadable", { group: true, leader: false, start: null, boot: null }, false],
    ["leader alive, same start", { group: true, leader: true, start: rec.pgidStart }, true],
    ["leader alive, other start (reused id)", { group: true, leader: true, start: "Tue Feb  2 00:00:00 2026" }, false],
    ["leader alive, start unreadable", { group: true, leader: true, start: null }, false],
  ])("%s", (_n, p, expected) => {
    expect(groupBelongsToRun(rec, probe(p))).toBe(expected);
  });

  test("a leader-less group with no recorded start or boot is never signalled", () => {
    const p = probe({ group: true, leader: false, start: null });
    expect(groupBelongsToRun({ ...rec, pgidStart: null }, p)).toBe(false);
    expect(groupBelongsToRun({ ...rec, bootStart: null }, p)).toBe(false);
  });

  test("a leader alive with no recorded start is never signalled", () => {
    const noStart = { ...rec, pgidStart: null };
    expect(
      groupBelongsToRun(noStart, probe({ group: true, leader: true, start: "x" })),
    ).toBe(false);
  });
});

describe("sweep of an orphan's process group and log", () => {
  let store: CronStore;
  let kit: StoreKit;
  let dispose: () => Promise<void>;
  let dir: string;
  const sleepers: Bun.Subprocess[] = [];
  const log = (): void => {};

  beforeEach(async () => {
    const built = await BACKENDS[0]![1]();
    store = built.store;
    kit = built.kit;
    dispose = built.dispose;
    dir = mkdtempSync(join(tmpdir(), "cronfish-sweep-"));
  });
  afterEach(async () => {
    for (const p of sleepers.splice(0)) {
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
    await dispose();
  });

  // An overdue running row whose log is `logText`; returns its id and log path.
  async function orphan(logText: string): Promise<{ id: number; logPath: string }> {
    await store.upsertJob(meta({ slug: "sweep-md" }));
    const jobId = (await store.getJobIdBySlug("sweep-md"))!;
    const id = await store.startInvocation(jobId, "schedule", "/tmp/unused.log");
    const logPath = join(dir, `${id}.log`);
    writeFileSync(logPath, logText);
    await store.setInvocationLogPath(id, logPath);
    return { id, logPath };
  }
  const later = (): Date => new Date(Date.now() + 2 * HOUR_MS);
  const status = async (id: number): Promise<unknown> =>
    (await store.listRunningInvocations()).some((r) => r.id === id) ? "running" : "closed";

  function detachedSleeper(): Bun.Subprocess {
    const p = Bun.spawn(["sleep", "60"], {
      stdout: "ignore",
      stderr: "ignore",
      // @ts-expect-error — Bun supports detached on spawn options
      detached: true,
    });
    sleepers.push(p);
    return p;
  }
  const alive = (pgid: number): boolean => isGroupAlive(pgid);

  test("kills the group of a dead runner when it is provably the run's own", async () => {
    const { id, logPath } = await orphan("");
    const job = detachedSleeper();
    writeGroupRecord(groupRecordPath(logPath), {
      runnerPid: 2_000_000_000,
      runnerStart: "gone",
      pgid: job.pid,
      pgidStart: processStartTime(job.pid),
      bootStart: processStartTime(1),
    });
    expect(await reconcileOrphanedRuns(store, { now: later(), killGraceMs: 300, log })).toBe(1);
    await job.exited;
    expect(alive(job.pid)).toBe(false);
    expect(await status(id)).toBe("closed");
  });

  test("never signals a group that is not the run's own (reused id), and still closes the row", async () => {
    const { id, logPath } = await orphan("");
    const stranger = detachedSleeper();
    writeGroupRecord(groupRecordPath(logPath), {
      runnerPid: 2_000_000_000,
      runnerStart: "gone",
      pgid: stranger.pid,
      pgidStart: "Thu Jan  1 00:00:00 1970",
      bootStart: processStartTime(1),
    });
    expect(await reconcileOrphanedRuns(store, { now: later(), killGraceMs: 300, log })).toBe(1);
    expect(alive(stranger.pid)).toBe(true);
    expect(await status(id)).toBe("closed");
  });

  test("never signals a leader-less foreign group (stale start, other boot, no start)", async () => {
    // A group whose leader has exited while a member lives on.
    const stranger = Bun.spawn(["sh", "-c", "sleep 60 &"], {
      stdout: "ignore",
      stderr: "ignore",
      // @ts-expect-error — Bun supports detached on spawn options
      detached: true,
    });
    sleepers.push(stranger);
    await stranger.exited;
    expect(alive(stranger.pid)).toBe(true);
    const cases = [
      { pgidStart: "Thu Jan  1 00:00:00 1970", bootStart: "other boot" },
      { pgidStart: null, bootStart: processStartTime(1) },
    ];
    for (const c of cases) {
      const { id, logPath } = await orphan("");
      writeGroupRecord(groupRecordPath(logPath), {
        runnerPid: 2_000_000_000,
        runnerStart: "gone",
        pgid: stranger.pid,
        ...c,
      });
      await reconcileOrphanedRuns(store, { now: later(), killGraceMs: 300, log });
      expect(alive(stranger.pid)).toBe(true);
      expect(await status(id)).toBe("closed");
    }
  });

  test("leaves the group alone while its runner is alive", async () => {
    const { logPath } = await orphan("");
    const job = detachedSleeper();
    writeGroupRecord(groupRecordPath(logPath), {
      runnerPid: process.pid,
      runnerStart: processStartTime(process.pid),
      pgid: job.pid,
      pgidStart: processStartTime(job.pid),
      bootStart: processStartTime(1),
    });
    await reconcileOrphanedRuns(store, { now: later(), killGraceMs: 300, log });
    expect(alive(job.pid)).toBe(true);
  });

  const ledger = async (id: number) =>
    (await kit.invocationFields(id, ["status", "exit_code", "result_summary"]))!;
  const line = (o: object): string => `__CRONFISH_RESULT_V1__::${JSON.stringify(o)}\n`;

  test("an orphan whose last attempt left a valid result is recorded with it, not crashed", async () => {
    const { id } = await orphan(
      line({ summary: "first attempt", ok: false }) +
        "\n[runner] retry 1/1 — waiting 5s\n" +
        line({ summary: "second attempt", ok: true }) +
        "\n[runner] exit=0 duration=1.0s\n",
    );
    await reconcileOrphanedRuns(store, { now: later(), log });
    expect(await ledger(id)).toEqual({
      status: "ok",
      exit_code: 0,
      result_summary: "second attempt",
    });
  });

  test("a result only from an earlier attempt is not taken for the last one", async () => {
    const { id } = await orphan(
      line({ summary: "first attempt", ok: true }) +
        "\n[runner] retry 1/1 — waiting 5s\nno result yet\n",
    );
    await reconcileOrphanedRuns(store, { now: later(), log });
    expect(await ledger(id)).toEqual({
      status: "crashed",
      exit_code: null,
      result_summary: null,
    });
  });

  test("a result with ok:false is recorded as fail", async () => {
    const { id } = await orphan(line({ summary: "could not finish", ok: false }));
    await reconcileOrphanedRuns(store, { now: later(), log });
    expect((await ledger(id)).status).toBe("fail");
  });
});
