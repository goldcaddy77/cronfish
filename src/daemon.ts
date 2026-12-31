// Cronfish v2 daemon — the tick loop (docs/v2-daemon.md).
//
// One foreground process, 1 Hz. Each tick: beat the heartbeat, mtime-scan
// cron/ and sync changed files into the ledger, dispatch every due job by
// spawning the existing runner as a child process, drain `cron run` requests,
// and (once a day, in the background) kick off housekeeping.
// The daemon decides WHEN a job runs; the runner keeps owning HOW (locks,
// logs, retries, invocation rows, alerts). Job code never executes in this
// process — a hung or OOMing job can't take the scheduler down.
//
// `tickOnce(ctx, now)` is the whole brain and is pure-ish: tests drive it
// with a fake clock and a stub spawn function. `runDaemon()` is the thin
// wall-clock loop around it (started via `cronfish daemon`).

import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  openStore,
  type CronStore,
  type InvocationResultRow,
  type InvocationStatus,
  type InvocationTrigger,
  type JobSyncStateRow,
  type RunningInvocationRow,
} from "./store/index.ts";
import { loadJob, slugFromPath, walkJobFiles } from "./jobs.ts";
import { maxRunMs } from "./runner.ts";
import { parseLastResult } from "./result.ts";
import {
  groupRecordPath,
  killRunGroup,
  readGroupRecord,
  removeGroupRecord,
  runnerIsAlive,
} from "./run-group.ts";
import { loadRetention } from "./config.ts";
import { ledgerPruneTotal, pruneLogsAsync } from "./prune.ts";
import { computeNextRun } from "./next-run.ts";
import { DEFAULT_GRACE_SECONDS, writeSentinel } from "./oneTime.ts";
import { runWatchdog, type WatchdogDecision } from "./watchdog.ts";
import pkg from "../package.json" with { type: "json" };

// A due job older than this at dispatch time is a post-downtime catch-up run
// (trigger='catchup'), not a normally-scheduled one. Missed occurrences
// always coalesce to ONE run regardless — next_run is a single timestamp and
// dispatch recomputes it from now.
export const CATCHUP_GRACE_MS = 60_000;

export const TICK_MS = 1_000;

// --- Post-restore thundering-herd jitter ---
//
// A db restored from backup (or a fresh db over existing job files) starts
// with every interval/cron job's next_run_at stale in the past — so the first
// tick would dispatch every overdue catch-up run at once, hammering whatever
// the jobs call (Ollama/claude/Linear/…). On a COLD start (absent heartbeat,
// or one so old the daemon was clearly down a while) we spread that initial
// wave of overdue catch-up dispatches across a few minutes instead.
//
// This fires at most once per process, on the first tick, and ONLY when the
// heartbeat says this is a cold start with more than one overdue job — a quick
// restart (fresh heartbeat) or a lone overdue job is left to dispatch normally.

// A heartbeat older than this at startup (or absent) means the daemon was down
// long enough for interval jobs to pile up — a herd worth staggering. Below
// it, a quick restart's handful of just-missed jobs dispatch immediately.
export const STARTUP_STALE_MS = 5 * 60_000;

// The window the initial catch-up wave is spread across. "A few minutes."
export const STARTUP_JITTER_MS = 3 * 60_000;

export interface SpawnRequest {
  slug: string;
  jobPath: string;
  trigger: InvocationTrigger;
  // The planned fire time this dispatch fulfills → invocation.scheduled_for.
  scheduledFor?: string;
  // The `cron run` request this dispatch drains → run-request linkage.
  runRequestId?: number;
}

export type SpawnFn = (req: SpawnRequest) => void;

export interface DaemonCtx {
  store: CronStore;
  consumerRoot: string;
  cronDir: string;
  spawn: SpawnFn;
  pid: number;
  startedAt: string;
  version?: string;
  log?: (msg: string) => void;
  // Jobs parked (next_run_at=NULL) because their stored schedule stopped
  // parsing / has no future occurrence. One warn per park, then silence —
  // cleared when the job file changes. Lazily created; per-process only
  // (a restart re-warns once, which is fine).
  parked?: Map<number, string>;
  // One-shot job ids THIS process successfully spawned. While a slug is in
  // here its next_run_at=NULL is the normal "runner owns it now" state, not
  // a lost dispatch — syncFiles' once-repair must leave it alone. In-memory
  // on purpose: after a daemon crash the set is empty, which is exactly the
  // window where a NULLed-but-never-spawned one-shot needs rescuing.
  dispatchedOnce?: Set<number>;
  // UTC day (YYYY-MM-DD) the daily housekeeping last ran — the once-per-day
  // gate. In-memory on purpose: a restart re-prunes once, which is idempotent.
  lastHousekeepingDay?: string;
  // The housekeeping run currently in flight, if any. Housekeeping runs OFF
  // the tick (POS-1114): tickOnce starts it and moves on, and a new day's run
  // waits until the previous one has finished. Tests await it.
  housekeeping?: Promise<void>;
  // Aborted on shutdown so an in-flight housekeeping run stops between fs
  // batches instead of outliving the tick loop, its lock and its store.
  shutdown?: AbortController;
  // Cold-start verdict, read on the first tick BEFORE that tick's heartbeat
  // (beating first would otherwise make every start look warm) and consumed
  // by the jitter step on the same tick.
  coldStart?: boolean;
  // Set on the first tick once the cold-start catch-up jitter has been
  // considered (applied or not). In-memory on purpose: the herd only forms on
  // the FIRST tick after a start, so a restart re-evaluating once is correct.
  startupJitterApplied?: boolean;
}

function parkedMap(ctx: DaemonCtx): Map<number, string> {
  return (ctx.parked ??= new Map());
}

function dispatchedOnceSet(ctx: DaemonCtx): Set<number> {
  return (ctx.dispatchedOnce ??= new Set());
}

function warn(ctx: DaemonCtx, msg: string): void {
  (ctx.log ?? ((m: string) => console.error(m)))(`[daemon] ${msg}`);
}

// A job the daemon cannot load or cannot schedule will never fire. Warning
// into the daemon log is not enough — nobody reads a healthy-looking log
// (CAD-1577). Write a durable sentinel so `cronfish errors`, the dashboard,
// and any heartbeat sweeping cron/.errors/ all see it. Best-effort: a
// sentinel write must never take down a tick.
function flagBadJob(ctx: DaemonCtx, slug: string, reason: string): void {
  // The sentinel filename is hash(reason), so the SAME failure must produce
  // the SAME reason string from every code path that detects it. A broken job
  // is seen twice — once when its next-run computation throws, once when the
  // row is parked — and decorating each with its own suffix produced TWO
  // sentinel files for one job. Two rows in `cronfish errors` for one problem
  // is the same dilution this release exists to remove, in miniature.
  const detail =
    `${reason} — this job will NOT fire; it stays parked until the file is` +
    ` edited, and \`cronfish sync\` clears this once it parses`;
  warn(ctx, `sync ${slug}: ${detail}`);
  try {
    writeSentinel(ctx.cronDir, slug, detail, "sync");
  } catch {}
}

// --- 1. File sync (size+mtime scan) ---
//
// Stat every job file; only files whose size+mtime differ from the stored
// file_size/file_mtime (or that have no row) get re-parsed and upserted, then
// their next_run_at recomputed via computeNextRun(schedule, last_run_at, now)
// — which IS the locked schedule-change rule. (Size is part of the key
// because an mtime-preserving replacement — `cp -p` — keeps mtime intact.)
// One-time jobs (run_at, no schedule) map to schedule_kind='once' with
// next_run_at = run_at, NULL once executed_at is stamped. Files gone from
// disk → state='deleted' (row kept forever, never runs).
async function syncFiles(ctx: DaemonCtx, now: Date): Promise<void> {
  // strict scan: an UNREADABLE cron dir (EACCES/EIO/EMFILE — anything but
  // ENOENT) must not masquerade as "zero job files". If it did, markDeleted
  // below would tombstone EVERY job, and the next successful scan would
  // re-upsert them all as never-run → every interval job fires at once. On
  // scan failure we skip the whole sync (including markDeleted) this tick
  // and retry next tick. A genuinely missing or empty dir still returns []
  // and deletes normally — legit mass removal converges as before.
  let files: string[];
  try {
    files = walkJobFiles(ctx.cronDir, { strict: true });
  } catch (e) {
    warn(
      ctx,
      `job scan failed — skipping file sync this tick (nothing marked deleted): ${(e as Error).message}`,
    );
    return;
  }
  const stored = new Map<string, JobSyncStateRow>();
  for (const row of await ctx.store.listJobSyncState()) stored.set(row.slug, row);
  const parked = parkedMap(ctx);
  const dispatchedOnce = dispatchedOnceSet(ctx);

  const presentSlugs: string[] = [];
  for (const path of files) {
    const slug = slugFromPath(ctx.cronDir, path);
    presentSlugs.push(slug);
    let mtimeIso: string;
    let sizeBytes: number;
    try {
      const st = statSync(path);
      mtimeIso = new Date(st.mtimeMs).toISOString();
      sizeBytes = st.size;
    } catch {
      continue; // raced a deletion; next tick's markDeleted handles it
    }
    const prev = stored.get(slug);
    // Unchanged-but-unscheduled covers rows written by a v1 sync (no
    // file_mtime → treated as changed anyway) and any row whose next_run
    // write was lost: an active non-manual row must never sit at NULL.
    // Parked rows (unparseable schedule) are excluded — re-trying them every
    // tick is 1 Hz log spam; only a file edit un-parks.
    const changed =
      !prev || prev.file_mtime !== mtimeIso || prev.file_size !== sizeBytes;
    const unscheduled =
      !!prev &&
      prev.state === "active" &&
      prev.next_run_at === null &&
      prev.schedule_kind !== "manual" &&
      prev.schedule_kind !== "once" &&
      !parked.has(prev.id);
    // A once row at NULL whose file is still on disk and that THIS process
    // did not successfully spawn is a lost dispatch (crash between the
    // pre-spawn advance and the spawn, or a restore that never landed) —
    // the once-repair below rescues it. Executed jobs never trip this: the
    // runner's executed_at stamp changes the file → `changed` path.
    const onceUnscheduled =
      !!prev &&
      prev.state === "active" &&
      prev.schedule_kind === "once" &&
      prev.next_run_at === null &&
      !parked.has(prev.id) &&
      !dispatchedOnce.has(prev.id);
    if (!changed && !unscheduled && !onceUnscheduled) continue;
    try {
      if (changed) {
        const meta = loadJob(path, slug, ctx.cronDir);
        await ctx.store.upsertJob(meta, mtimeIso, sizeBytes);
        const jobId = await requireJobId(ctx.store, slug);
        parked.delete(jobId); // an edit is the un-park signal
        dispatchedOnce.delete(jobId); // an edit resets the one-shot ledger
        let next: Date | null;
        if (meta.oneTime) {
          // One-shot: next_run = run_at exactly once. Already-executed (or
          // missing run_at, which loadJob rejects anyway) → never scheduled.
          // Late fires are the RUNNER's call — it re-asserts grace_seconds
          // at run time and refuses past-grace with a sentinel.
          next =
            meta.enabled && !meta.executedAt && meta.runAtMs !== undefined
              ? new Date(meta.runAtMs)
              : null;
        } else {
          next = meta.enabled
            ? computeNextRun(
                meta.schedule,
                prev?.last_run_at ? new Date(prev.last_run_at) : null,
                now,
              )
            : null;
        }
        await ctx.store.setJobNextRun(jobId, next ? next.toISOString() : null);
      } else if (prev!.schedule_kind === "once") {
        await repairLostOnce(ctx, prev!, path, slug, now);
      } else {
        // unscheduled: recompute from the stored schedule, no re-parse.
        try {
          const next = computeNextRun(
            prev!.schedule,
            prev!.last_run_at ? new Date(prev!.last_run_at) : null,
            now,
          );
          await ctx.store.setJobNextRun(prev!.id, next ? next.toISOString() : null);
        } catch (e) {
          // Stored schedule no longer computes (e.g. cron expr with no
          // future occurrence). Park it — one warn, then quiet until edited.
          parked.set(prev!.id, (e as Error).message);
          flagBadJob(ctx, slug, (e as Error).message);
        }
      }
    } catch (e) {
      // A broken file must not kill the tick — and must not clobber the
      // existing row: leave state/schedule as-is until the file parses again.
      // It still gets a sentinel: an unloadable job never fires, and that has
      // to be visible outside the daemon log.
      flagBadJob(ctx, slug, (e as Error).message);
    }
  }

  await ctx.store.markDeleted(presentSlugs);
}

// The once-repair (see onceUnscheduled above). Re-parses the still-present
// file: executed_at absent + run_at within grace → restore next_run_at from
// run_at so the next tick re-dispatches (the runner's flock + executed_at
// guard + runtime grace check make a duplicate spawn harmless). run_at +
// grace already passed → the occurrence is unrecoverable: write a
// cron/.errors/ sentinel so the loss is visible and park the row (any file
// edit un-parks). All outcomes park or reschedule, so this re-parses a given
// row at most once, not at 1 Hz.
async function repairLostOnce(
  ctx: DaemonCtx,
  prev: JobSyncStateRow,
  path: string,
  slug: string,
  now: Date,
): Promise<void> {
  const parked = parkedMap(ctx);
  try {
    const meta = loadJob(path, slug, ctx.cronDir);
    if (meta.executedAt || !meta.enabled || meta.runAtMs === undefined) {
      // Executed/disabled with an unchanged file — nothing to restore; park
      // so we stop re-parsing every tick.
      parked.set(prev.id, "one-time job has nothing to restore");
      return;
    }
    const graceMs = (meta.graceSeconds ?? DEFAULT_GRACE_SECONDS) * 1_000;
    const runAtIso = new Date(meta.runAtMs).toISOString();
    if (now.getTime() > meta.runAtMs + graceMs) {
      const reason = `one-time dispatch lost (daemon crash or spawn failure) and run_at ${runAtIso} + grace already passed — job will NOT run`;
      try {
        writeSentinel(ctx.cronDir, slug, reason, "sync");
      } catch {}
      parked.set(prev.id, reason);
      warn(
        ctx,
        `sync ${slug}: ${reason} — sentinel written, parked until the file is edited`,
      );
      return;
    }
    await ctx.store.setJobNextRun(prev.id, runAtIso);
    warn(
      ctx,
      `sync ${slug}: lost one-time dispatch — next_run_at restored to ${runAtIso} for retry`,
    );
  } catch (e) {
    parked.set(prev.id, (e as Error).message);
    warn(
      ctx,
      `sync ${slug}: once-repair failed: ${(e as Error).message} — parked until the file is edited`,
    );
  }
}

async function requireJobId(store: CronStore, slug: string): Promise<number> {
  const id = await store.getJobIdBySlug(slug);
  if (id === null) throw new Error(`job row missing after upsert: ${slug}`);
  return id;
}

// --- 2. Dispatch due jobs ---
//
// next_run is advanced BEFORE spawning (computeNextRun from now, so N missed
// occurrences collapse to exactly one overdue run) — a spawn failure can log
// every interval but can never hot-loop at 1 Hz.
async function dispatchDue(ctx: DaemonCtx, now: Date): Promise<void> {
  const parked = parkedMap(ctx);
  for (const job of await ctx.store.listDueJobs(now.toISOString())) {
    // next_run is advanced BEFORE spawning — the deliberate at-most-once
    // trade-off: a crash between the advance and the spawn DROPS this slot
    // (the run simply doesn't happen and next_run points at the future).
    // That's preferred over advance-after-spawn, which can double-fire. For
    // interval jobs the in-daemon missed-run check catches a persistently
    // dropped schedule and alerts; it can NOT see one-shot jobs (they sync
    // with schedule text "manual", which the watchdog skips), so those get
    // two dedicated nets instead: a spawn failure restores next_run_at right
    // here in the catch below, and a crash in the advance→spawn window is
    // rescued by syncFiles' once-repair (repairLostOnce), which re-schedules
    // any NULLed-but-never-spawned one-shot from its file's run_at.
    let nextIso: string | null = null;
    let scheduleErr: string | null = null;
    if (job.schedule_kind === "once") {
      // One-shot: never recurs. NULL immediately so it can never
      // re-dispatch; the runner owns executed_at stamping + archival.
      nextIso = null;
    } else {
      try {
        const next = computeNextRun(job.schedule, now, now);
        nextIso = next ? next.toISOString() : null;
      } catch (e) {
        // Unparseable schedule on a due row — park it (NULL never
        // re-dispatches) until the next file edit resyncs it.
        scheduleErr = (e as Error).message;
        nextIso = null;
      }
    }
    try {
      await ctx.store.setJobNextRun(job.id, nextIso);
    } catch (e) {
      // DB error ≠ schedule error: leave next_run_at untouched and do NOT
      // spawn — the row stays due and the next tick retries the whole step.
      // (Spawning here with the advance unrecorded would double-run.)
      warn(
        ctx,
        `advance ${job.slug}: DB error, retrying next tick: ${(e as Error).message}`,
      );
      continue;
    }
    if (scheduleErr) {
      if (!parked.has(job.id)) {
        parked.set(job.id, scheduleErr);
        warn(
          ctx,
          `advance ${job.slug}: ${scheduleErr} — parked until the file is edited`,
        );
      }
    }
    try {
      if (!job.file_path) {
        warn(ctx, `dispatch ${job.slug}: no file_path on ledger row — skipped`);
        continue;
      }
      // Tolerant parse: next_run_at should be ISO, but a hand-written
      // `YYYY-MM-DD HH:MM:SS` must not break trigger classification.
      const scheduledForMs = Date.parse(job.next_run_at);
      const overdueMs = Number.isFinite(scheduledForMs)
        ? now.getTime() - scheduledForMs
        : 0;
      const trigger: InvocationTrigger =
        overdueMs > CATCHUP_GRACE_MS ? "catchup" : "schedule";
      ctx.spawn({
        slug: job.slug,
        jobPath: job.file_path,
        trigger,
        scheduledFor: job.next_run_at,
      });
      if (job.schedule_kind === "once") {
        // The runner owns this one-shot now — tell the once-repair to leave
        // its next_run_at=NULL alone (flock + executed_at guard re-fires).
        dispatchedOnceSet(ctx).add(job.id);
      }
    } catch (e) {
      warn(ctx, `dispatch ${job.slug}: ${(e as Error).message}`);
      if (job.schedule_kind === "once") {
        // A lost spawn must not silently consume the job's ONLY occurrence:
        // put next_run_at back so the next tick retries (mirrors the
        // DB-error path's "row stays due" semantics). The runner's own
        // flock, executed_at guard, and runtime grace check make a
        // duplicate or late retry harmless.
        try {
          await ctx.store.setJobNextRun(job.id, job.next_run_at);
          warn(
            ctx,
            `dispatch ${job.slug}: one-time next_run_at restored for retry`,
          );
        } catch (e2) {
          warn(
            ctx,
            `dispatch ${job.slug}: one-time restore failed (once-repair will rescue it): ${(e2 as Error).message}`,
          );
        }
      }
    }
  }
}

// --- 2b. Cold-start catch-up jitter (post-restore thundering-herd guard) ---
//
// Runs once, on the first tick, AFTER syncFiles (so restored/first-sight rows
// have their next_run_at settled) and BEFORE dispatchDue (so the rewrite lands
// before anything would fire). When the heartbeat proves a cold start and more
// than one recurring job is already overdue past the catch-up grace, leave the
// most-overdue one to fire this tick and push the rest out over STARTUP_JITTER_MS
// so their catch-up runs trickle rather than stampede. The rewritten next_run_at
// is persisted, so a re-restart mid-window can't re-form the herd.
async function jitterColdStartCatchup(ctx: DaemonCtx, now: Date): Promise<void> {
  if (ctx.startupJitterApplied) return;
  ctx.startupJitterApplied = true; // strictly once, even if the checks below throw
  const cold = ctx.coldStart ?? (await isColdStart(ctx, now));
  ctx.coldStart = undefined; // one-shot: consumed by the first tick only
  if (!cold) return;

  const overdue = (await ctx.store.listDueJobs(now.toISOString())).filter(
    (j) =>
      (j.schedule_kind === "interval" || j.schedule_kind === "cron") &&
      now.getTime() - Date.parse(j.next_run_at) > CATCHUP_GRACE_MS,
  );
  if (overdue.length <= 1) return; // a lone catch-up isn't a herd

  // Deterministic order: most-overdue first (oldest next_run_at), slug breaks
  // ties. Index 0 keeps its past next_run_at and fires on this very tick; the
  // rest get future slots evenly spaced across the jitter window.
  overdue.sort(
    (a, b) =>
      Date.parse(a.next_run_at) - Date.parse(b.next_run_at) ||
      (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0),
  );
  const n = overdue.length;
  for (let i = 1; i < n; i++) {
    const delayMs = Math.round((i * STARTUP_JITTER_MS) / n);
    await ctx.store.setJobNextRun(
      overdue[i]!.id,
      new Date(now.getTime() + delayMs).toISOString(),
    );
  }
  warn(
    ctx,
    `cold start (stale/absent heartbeat): staggering ${n} overdue catch-up job(s) over ${Math.round(STARTUP_JITTER_MS / 1000)}s to avoid a thundering herd`,
  );
}

// A cold start = no heartbeat row at all (fresh db, or a restore that dropped
// the table), or one whose last tick predates now by more than STARTUP_STALE_MS
// (a restore carrying an ancient heartbeat, or genuinely long downtime). Our
// own in-process heartbeat never counts. tickOnce reads this verdict once, at
// the top of the first tick and before its heartbeat, so the row we read is
// always the prior instance's or absent.
async function isColdStart(ctx: DaemonCtx, now: Date): Promise<boolean> {
  let hb: Awaited<ReturnType<CronStore["getDaemonHeartbeat"]>>;
  try {
    hb = await ctx.store.getDaemonHeartbeat();
  } catch {
    return false; // heartbeat unreadable → don't gamble on staggering
  }
  if (!hb) return true;
  if (hb.pid === ctx.pid && hb.started_at === ctx.startedAt) return false;
  return now.getTime() - Date.parse(hb.last_tick_at) > STARTUP_STALE_MS;
}

// --- 3. Drain `cron run` requests ---
//
// claimPendingRunRequests marks picked_up_at atomically, so a request is
// spawned at most once (stale requests past RUN_REQUEST_EXPIRY_MS are stamped
// expired and never spawned). A spawn FAILURE releases the claim so the next
// tick retries; the runner links the invocation row back via
// CRONFISH_RUN_REQUEST_ID (it owns the invocation's creation).
async function drainRunRequests(ctx: DaemonCtx, now: Date): Promise<void> {
  for (const req of await ctx.store.claimPendingRunRequests(now.toISOString())) {
    try {
      if (!req.file_path) {
        // Terminal: without the expired_at stamp this claimed request would
        // look in-flight forever (picked_up_at set, no invocation ever).
        warn(ctx, `run request #${req.id} (${req.slug}): job file gone — expired`);
        try {
          await ctx.store.expireRunRequest(req.id);
        } catch (e2) {
          warn(
            ctx,
            `run request #${req.id}: expire failed: ${(e2 as Error).message}`,
          );
        }
        continue;
      }
      ctx.spawn({
        slug: req.slug,
        jobPath: req.file_path,
        trigger: "manual",
        runRequestId: req.id,
      });
    } catch (e) {
      warn(ctx, `run request #${req.id} (${req.slug}): ${(e as Error).message}`);
      try {
        await ctx.store.clearRunRequestClaim(req.id);
      } catch (e2) {
        warn(
          ctx,
          `run request #${req.id}: claim release failed: ${(e2 as Error).message}`,
        );
      }
    }
  }
}

// --- 4. In-daemon missed-run detection (the folded-in watchdog) ---
//
// Low-frequency phase (every MISSED_CHECK_EVERY_TICKS ticks): a job whose
// expected fire time is more than grace past due WHILE the daemon was live
// the whole window means something is wrong below the scheduler (runner
// failing to spawn, job never succeeding) → fire the existing missed-run
// alert path, deduped via cron_missed_alerts exactly like the standalone
// `cronfish watchdog`. Misses whose expected time predates this process's
// startedAt are downtime gaps — the catch-up dispatch owns those, no alert.
export const MISSED_CHECK_EVERY_TICKS = 60;

// The orphan sweep (reconcileOrphanedRuns) runs once a minute, off the tick:
// it may wait on a killed job group, so the loop never awaits it.
export const SWEEP_EVERY_TICKS = 60;

export async function checkMissedRuns(
  ctx: DaemonCtx,
  now: Date,
): Promise<WatchdogDecision[]> {
  const decisions = await runWatchdog({
    consumerRoot: ctx.consumerRoot,
    now,
    store: ctx.store,
    liveSince: new Date(ctx.startedAt),
  });
  for (const d of decisions) {
    if (d.outcome === "fired") {
      warn(ctx, `missed-run alert fired: ${d.slug} (expected ${d.expected_at})`);
    } else if (d.outcome === "fire-failed") {
      warn(
        ctx,
        `missed-run alert FAILED: ${d.slug}: ${d.error ?? "unknown"} (expected ${d.expected_at})`,
      );
    }
  }
  return decisions;
}

// --- 5. Daily housekeeping (auto-prune) ---
//
// Mirrors `cronfish sync`'s opt-in auto-prune: when .cronfish.json configures
// retention, prune old per-run logs AND ledger rows once per UTC day. The
// gate is a date-change check (simpler and directly testable with a fake
// clock, vs counting 86 400 ticks whose count drifts across restarts). No
// retention configured → no deletion, ever. The day is stamped BEFORE the
// work so a throwing prune can't retry at 1 Hz.
//
// It never blocks a tick (POS-1114). On a tree of a few hundred thousand logs
// the first prune after a start takes minutes; run inline it held the tick,
// so the heartbeat went stale and a supervisor restarted the "dead" daemon
// mid-walk, which began the walk again. startHousekeeping kicks the run off
// in the background and returns at once; the log walk is fully async so it
// yields the event loop between fs calls. One run at a time: a run still in
// flight when the day rolls over defers the new day's run until it finishes.
// On shutdown the run is aborted between batches and awaited briefly.
// Upper bound on how long shutdown waits for an aborted housekeeping run.
// One fs batch or one ledger batch is milliseconds; this is slack, and well
// inside launchd's default 20s exit timeout.
export const HOUSEKEEPING_STOP_WAIT_MS = 5_000;

export async function runHousekeeping(ctx: DaemonCtx, now: Date): Promise<void> {
  // Daily, independent of retention config: a runner killed by a reboot leaves
  // a row too young for the boot pass to call orphaned, so re-check here.
  await reconcileOrphanedRuns(ctx.store, { now });
  const retention = loadRetention(ctx.consumerRoot);
  if (!retention) return;
  const signal = ctx.shutdown?.signal;
  const logs = await pruneLogsAsync({
    consumerRoot: ctx.consumerRoot,
    global: retention.global,
    perSlug: retention.perSlug,
    nowMs: now.getTime(),
    signal,
  });
  if (signal?.aborted) return;
  const ledger = await ctx.store.pruneLedger({
    global: retention.global,
    perSlug: retention.perSlug,
    nowMs: now.getTime(),
    signal,
  });
  if (logs.totalDeleted > 0 || ledgerPruneTotal(ledger) > 0) {
    warn(
      ctx,
      `housekeeping: pruned ${logs.totalDeleted} log(s), ${ledger.invocations} invocation(s), ${ledger.runRequests} run request(s), ${ledger.missedAlerts} missed alert(s)`,
    );
  }
}

// Shutdown half: abort an in-flight run and give it a moment to reach a batch
// boundary, so it never keeps deleting after the lock is released and the
// store is closed. Anything it did not get to resumes on the next start.
// runDaemon calls this BEFORE releaseDaemonLock and store.close.
export async function stopHousekeeping(
  ctx: DaemonCtx,
  waitMs: number = HOUSEKEEPING_STOP_WAIT_MS,
): Promise<void> {
  ctx.shutdown?.abort();
  const run = ctx.housekeeping;
  if (!run) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    run,
    new Promise<void>((r) => {
      timer = setTimeout(r, waitMs);
    }),
  ]);
  clearTimeout(timer);
}

export function startHousekeeping(ctx: DaemonCtx, now: Date): void {
  if (ctx.housekeeping) return;
  const day = now.toISOString().slice(0, 10);
  if (ctx.lastHousekeepingDay === day) return;
  ctx.lastHousekeepingDay = day;
  const run = runHousekeeping(ctx, now)
    .catch((e) => {
      warn(ctx, `housekeeping: ${(e as Error).message}`);
    })
    .finally(() => {
      if (ctx.housekeeping === run) ctx.housekeeping = undefined;
    });
  ctx.housekeeping = run;
}

// One full tick. Every phase is fenced — an error in one job's sync or
// dispatch logs to stderr and the loop keeps going. The heartbeat goes FIRST
// so no slow phase can make a live daemon read as dead (POS-1114); on the
// first tick the cold-start verdict is read just before it.
export async function tickOnce(ctx: DaemonCtx, now: Date): Promise<void> {
  if (!ctx.startupJitterApplied && ctx.coldStart === undefined) {
    try {
      ctx.coldStart = await isColdStart(ctx, now);
    } catch {
      ctx.coldStart = false;
    }
  }
  try {
    await ctx.store.beatDaemonHeartbeat({
      pid: ctx.pid,
      startedAt: ctx.startedAt,
      version: ctx.version,
    });
  } catch (e) {
    warn(ctx, `heartbeat: ${(e as Error).message}`);
  }
  try {
    await syncFiles(ctx, now);
  } catch (e) {
    warn(ctx, `file sync: ${(e as Error).message}`);
  }
  try {
    await jitterColdStartCatchup(ctx, now);
  } catch (e) {
    warn(ctx, `startup jitter: ${(e as Error).message}`);
  }
  try {
    await dispatchDue(ctx, now);
  } catch (e) {
    warn(ctx, `dispatch: ${(e as Error).message}`);
  }
  try {
    await drainRunRequests(ctx, now);
  } catch (e) {
    warn(ctx, `run requests: ${(e as Error).message}`);
  }
  try {
    startHousekeeping(ctx, now);
  } catch (e) {
    warn(ctx, `housekeeping: ${(e as Error).message}`);
  }
}

// Production spawn: the exact invocation shape launchd used —
// `bun src/runner.ts <abs job path>` with the consumer root + trigger in env.
// Children are tracked but never awaited; the runner owns its own lifecycle.
export function makeRunnerSpawn(consumerRoot: string): SpawnFn {
  const runnerTs = new URL("./runner.ts", import.meta.url).pathname;
  const children = new Set<number>();
  return (req) => {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      CRONFISH_CONSUMER_ROOT: consumerRoot,
      CRONFISH_TRIGGER: req.trigger,
    };
    if (req.scheduledFor) env.CRONFISH_SCHEDULED_FOR = req.scheduledFor;
    if (req.runRequestId !== undefined) {
      env.CRONFISH_RUN_REQUEST_ID = String(req.runRequestId);
    }
    // Detached: the runner gets its own process group, so a daemon restart
    // (launchd signals the daemon's whole group) leaves it running to time the
    // job and write the result. The job it starts is detached the same way.
    const proc = Bun.spawn(["bun", runnerTs, req.jobPath], {
      cwd: consumerRoot,
      env,
      stdout: "inherit",
      stderr: "inherit",
      // @ts-expect-error — Bun supports detached on spawn options
      detached: true,
    });
    // The runner outlives the daemon on purpose; do not let its handle hold the
    // daemon's event loop open when the daemon shuts down.
    // The runner outlives the daemon on purpose; do not let its handle hold the
    // daemon's event loop open when the daemon shuts down.
    proc.unref();
    children.add(proc.pid);
    console.error(
      `[daemon] spawn ${req.slug} trigger=${req.trigger} pid=${proc.pid}`,
    );
    proc.exited
      .catch(() => {})
      .finally(() => {
        children.delete(proc.pid);
      });
  };
}

// --- Daemon mutual exclusion ---
//
// Two daemons on one consumer (a foreground debug run next to the launchd
// one) would BOTH dispatch every due job. Startup refuses when (a) the
// heartbeat row shows another live pid ticking recently, or (b) the exclusive
// lock file is held by a live pid (atomic O_EXCL with a stale-takeover
// read-back; see acquireDaemonExclusivity).

// A heartbeat this fresh from another pid proves a live daemon (1 Hz ticks
// make anything past 10s a wedge or a dead process). Mirrors cli.ts's
// DAEMON_FRESH_MS.
export const DAEMON_EXCLUSIVE_FRESH_MS = 10_000;

export function daemonLockPath(consumerRoot: string): string {
  return join(consumerRoot, ".cronfish", "daemon.lock");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the pid EXISTS but belongs to another user — that IS a
    // live process (benign on a single-user machine, but correct is correct).
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// A lock holder that hasn't produced a heartbeat tick this long is not a
// ticking daemon (1 Hz ticks; even a freshly started daemon beats within
// ~1s — 120s is generous slack for slow ticks). Used both to spot a wedged
// daemon and to detect pid reuse: a hard-crashed daemon's lock pid can be
// recycled by an unrelated live process, and without this cross-check every
// KeepAlive respawn would refuse forever.
export const LOCK_HOLDER_STALE_MS = 120_000;

// NaN = readable but garbage content; null = unreadable (vanished mid-race).
function lockHolderPid(lockFile: string): number | null {
  try {
    return parseInt(readFileSync(lockFile, "utf-8").trim(), 10);
  } catch {
    return null;
  }
}

export type ExclusivityResult =
  | { ok: true }
  | { ok: false; reason: string };

export async function acquireDaemonExclusivity(
  store: CronStore,
  consumerRoot: string,
  pid: number,
  now: Date = new Date(),
): Promise<ExclusivityResult> {
  // 1. Heartbeat check — a fresh tick from another LIVE pid means a daemon
  // is already running (stale heartbeats and dead pids don't block).
  try {
    const hb = await store.getDaemonHeartbeat();
    if (
      hb &&
      hb.pid !== pid &&
      now.getTime() - Date.parse(hb.last_tick_at) <= DAEMON_EXCLUSIVE_FRESH_MS &&
      isPidAlive(hb.pid)
    ) {
      return {
        ok: false,
        reason: `another daemon is live (pid ${hb.pid}, last tick ${hb.last_tick_at})`,
      };
    }
  } catch {
    // heartbeat table unreadable → fall through to the lock file
  }

  // 2. Exclusive lock file (atomic O_EXCL, stale-lock takeover via atomic
  // rename + read-back verify). Two racing starters can both conclude a
  // lock is stale; naive rm + O_EXCL lets B's rm delete A's FRESH lock
  // (TOCTOU → two daemons). Instead: every acquisition path re-reads the
  // lock after writing it and only the process the file names wins; a
  // takeover writes a temp file and renames it over the lock, so the last
  // rename decides and everyone else sees a pid that isn't theirs and
  // refuses.
  const lockFile = daemonLockPath(consumerRoot);
  mkdirSync(dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    let created = false;
    try {
      const fd = openSync(lockFile, "wx");
      writeSync(fd, String(pid));
      closeSync(fd);
      created = true;
    } catch {
      // lock exists (or the create raced) — examine the holder below.
    }
    if (created) {
      // Read-back verify: a concurrent stale-takeover rename can clobber a
      // lock created moments ago. Whoever the file names after the dust
      // settles is the daemon; a mismatch means we lost the race.
      if (lockHolderPid(lockFile) === pid) return { ok: true };
      return {
        ok: false,
        reason: `lost daemon lock race for ${lockFile}`,
      };
    }

    const holder = lockHolderPid(lockFile);
    if (holder === null) continue; // vanished between open and read — retry
    if (!Number.isNaN(holder) && holder !== pid && isPidAlive(holder)) {
      // An alive pid is NOT proof of a live daemon: after a hard crash the
      // lock survives, and the OS can recycle the pid for an unrelated
      // process — refusing on pid-aliveness alone wedges every KeepAlive
      // respawn forever. Cross-check the heartbeat: only a holder that is
      // actually ticking blocks startup. A young lock also blocks — a
      // just-started daemon holds the lock briefly before its first beat.
      let hb: Awaited<ReturnType<CronStore["getDaemonHeartbeat"]>> = null;
      try {
        hb = await store.getDaemonHeartbeat();
      } catch {}
      const holderTicking =
        !!hb &&
        hb.pid === holder &&
        now.getTime() - Date.parse(hb.last_tick_at) <= LOCK_HOLDER_STALE_MS;
      let lockAgeMs: number;
      try {
        lockAgeMs = now.getTime() - statSync(lockFile).mtimeMs;
      } catch {
        continue; // lock vanished — retry the create
      }
      if (holderTicking || lockAgeMs <= LOCK_HOLDER_STALE_MS) {
        return {
          ok: false,
          reason: `daemon lock ${lockFile} held by live pid ${holder}`,
        };
      }
      // Alive pid, no matching heartbeat, old lock → pid reuse or a wedged
      // corpse. Fall through to the takeover.
    }
    // Stale (dead pid / garbage / pid-reuse impostor) — take it over
    // atomically: temp file + rename, then the shared read-back verify.
    const tmp = `${lockFile}.${pid}.tmp`;
    try {
      writeFileSync(tmp, String(pid), "utf-8");
      renameSync(tmp, lockFile);
    } catch {
      try {
        rmSync(tmp);
      } catch {}
      continue;
    }
    if (lockHolderPid(lockFile) === pid) return { ok: true };
    return { ok: false, reason: `lost daemon lock race for ${lockFile}` };
  }
  return { ok: false, reason: `could not acquire daemon lock ${lockFile}` };
}

export function releaseDaemonLock(consumerRoot: string, pid: number): void {
  const lockFile = daemonLockPath(consumerRoot);
  try {
    const holder = parseInt(readFileSync(lockFile, "utf-8").trim(), 10);
    if (holder === pid) rmSync(lockFile);
  } catch {}
}

// How long the sweep gives a job's process group to exit on SIGTERM before it
// sends SIGKILL.
export const SWEEP_KILL_GRACE_MS = 5_000;

// The last attempt's result and exit code, read from a run's log. A log holds
// every attempt; a retry starts after the last "[runner] retry" line, so an
// earlier attempt's result is never taken for the final one.
export async function lastAttemptOutcome(
  logPath: string,
): Promise<{ result: InvocationResultRow | null; exitCode: number | null }> {
  let buf: Buffer;
  try {
    buf = readFileSync(logPath);
  } catch {
    return { result: null, exitCode: null };
  }
  let offset = 0;
  const retryAt = buf.lastIndexOf("\n[runner] retry ");
  if (retryAt !== -1) {
    const eol = buf.indexOf("\n", retryAt + 1);
    offset = eol === -1 ? buf.length : eol + 1;
  }
  let result: InvocationResultRow | null = null;
  try {
    const parsed = await parseLastResult(logPath, offset);
    if (parsed.result) {
      result = {
        summary: parsed.result.summary,
        ok: parsed.result.ok ?? null,
        json: JSON.stringify(parsed.result),
        truncated: parsed.truncated,
      };
    }
  } catch {}
  const exits = [...buf.subarray(offset).toString("utf-8").matchAll(/^\[runner\] exit=(-?\d+) /gm)];
  const last = exits[exits.length - 1];
  return { result, exitCode: last ? parseInt(last[1]!, 10) : null };
}

// Repair ledger rows a run left 'running' past the longest it can last.
//
// A runner is its own process (its own group, so a daemon restart leaves it
// alone) and writes its own result, so a 'running' row is NOT proof of a dead
// run. The ledger records no runner pid, so the rule uses what it does record:
// a row is orphaned only when it is older than the longest a run of that job
// can last (maxRunMs: every attempt's timeout plus retry waits plus a grace).
// Past that, a live runner has already killed its job at its own timeout.
//
// For each orphan: if the runner that started it is dead and the job's process
// group (named in the run's `.group` record) is still alive and provably the
// run's own, the group gets SIGTERM, then SIGKILL, so a hung job cannot keep
// its concurrency lock. Then the row is closed: with the result its log holds
// from the last attempt, when there is a valid one, otherwise 'crashed'.
// A runner that finishes later still writes its real result over 'crashed',
// and the store never rewrites a row that already finished.
//
// The daemon runs this at boot and every minute (SWEEP_EVERY_TICKS), and with
// the daily housekeeping. Logs one line with the count when it repaired
// anything; silent otherwise.
//
// Known limit: the ceiling is computed from the job's CURRENT timeout/retries.
// If the job file was edited to a lower timeout while a run was in flight, the
// live run can be marked 'crashed' early; its real result still replaces that
// when it finishes.
export async function reconcileOrphanedRuns(
  store: CronStore,
  opts: {
    now?: Date;
    log?: (msg: string) => void;
    killGraceMs?: number;
  } = {},
): Promise<number> {
  const nowMs = (opts.now ?? new Date()).getTime();
  const log = opts.log ?? ((m) => console.error(m));
  const rows = await store.listRunningInvocations();
  let repaired = 0;
  for (const row of rows) {
    const startedMs = Date.parse(row.started_at);
    if (Number.isNaN(startedMs)) continue;
    if (nowMs - startedMs <= maxRunMs(row.timeout_s, row.retries)) continue;
    try {
      if (await closeOrphan(store, row, opts.killGraceMs ?? SWEEP_KILL_GRACE_MS, log)) {
        repaired++;
      }
    } catch (e) {
      // One bad row never stops the rest; the next sweep tries it again.
      log(`[daemon] orphan ${row.slug} #${row.id}: ${(e as Error).message}`);
    }
  }
  if (repaired > 0) {
    log(`[daemon] reconciled ${repaired} orphaned run(s) left running`);
  }
  return repaired;
}

async function closeOrphan(
  store: CronStore,
  row: RunningInvocationRow,
  killGraceMs: number,
  log: (msg: string) => void,
): Promise<boolean> {
  const logPath = await store.getInvocationLogPath(row.id);
  const recordPath = logPath === null ? null : groupRecordPath(logPath);
  const rec = recordPath === null ? null : readGroupRecord(recordPath);
  if (rec && !runnerIsAlive(rec)) {
    const outcome = await killRunGroup(rec, killGraceMs);
    if (outcome === "killed") {
      log(`[daemon] killed job process group ${rec.pgid} of ${row.slug} #${row.id}`);
    }
  }
  const { result, exitCode } =
    logPath === null
      ? { result: null, exitCode: null }
      : await lastAttemptOutcome(logPath);
  // The guarded flip: a row that finished since it was listed is left alone.
  const flipped = await store.reconcileRunningInvocations((r) => r.id === row.id);
  if (flipped === 0) return false;
  if (result) {
    const status: InvocationStatus =
      exitCode === 124
        ? "timeout"
        : exitCode !== null && exitCode !== 0
          ? "fail"
          : result.ok === false
            ? "fail"
            : "ok";
    await store.finishInvocation(row.id, status, exitCode, result);
  }
  if (recordPath !== null && !(rec && runnerIsAlive(rec))) {
    removeGroupRecord(recordPath);
  }
  return true;
}

// Foreground loop for `cronfish daemon`. SIGTERM/SIGINT stop the ticking and
// exit; in-flight children are independent runner processes and are left
// running (they hold their own locks and finish their own ledger rows).
export async function runDaemon(opts: { consumerRoot: string }): Promise<void> {
  const consumerRoot = opts.consumerRoot;
  const store = await openStore(consumerRoot);
  const excl = await acquireDaemonExclusivity(store, consumerRoot, process.pid);
  if (!excl.ok) {
    console.error(`[daemon] refusing to start: ${excl.reason}`);
    try {
      await store.close();
    } catch {}
    process.exit(1);
  }
  // Lock held, store open, before the first tick: repair rows stranded by a
  // previous daemon. A failure here must not stop the daemon from scheduling.
  try {
    await reconcileOrphanedRuns(store);
  } catch (e) {
    console.error(`[daemon] orphan reconcile failed: ${(e as Error).message}`);
  }
  const ctx: DaemonCtx = {
    store,
    consumerRoot,
    cronDir: join(consumerRoot, "cron"),
    spawn: makeRunnerSpawn(consumerRoot),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    version: pkg.version,
  };

  let running = true;
  const stop = (sig: NodeJS.Signals): void => {
    if (!running) return;
    running = false;
    console.error(
      `[daemon] ${sig} — stopping tick loop (children left running)`,
    );
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));

  console.error(
    `[daemon] cronfish ${pkg.version} pid=${ctx.pid} consumer=${consumerRoot} tick=${TICK_MS}ms`,
  );
  await runDaemonLoop(ctx, { isRunning: () => running });
}

// The wall-clock loop plus its shutdown tail, split out of runDaemon so tests
// can drive the real path (POS-1114): ticks until isRunning() goes false,
// then shutdownDaemon. Owns ctx.shutdown, so housekeeping is always abortable.
export async function runDaemonLoop(
  ctx: DaemonCtx,
  opts: {
    isRunning: () => boolean;
    release?: (consumerRoot: string, pid: number) => void;
  },
): Promise<void> {
  ctx.shutdown ??= new AbortController();
  let ticks = 0;
  // The missed-run check does network I/O (alert sends) — run it
  // fire-and-forget with a re-entrancy flag so a slow adapter can never
  // stall the tick loop (a stalled loop = stale heartbeat = `cron sync`
  // mistaking the daemon for dead).
  let missedCheckInFlight = false;
  // One sweep at a time: a slow one (waiting on a job group to die) is not
  // started over by the next minute's.
  let sweepInFlight = false;
  let lastSweep: Promise<void> = Promise.resolve();
  while (opts.isRunning()) {
    const t0 = Date.now();
    // MUST await: today the tick runs to completion before the next sleep,
    // serializing every ledger write on one connection. A fire-and-forget tick
    // would let two ticks interleave and corrupt scheduler state.
    await tickOnce(ctx, new Date());
    if (++ticks % MISSED_CHECK_EVERY_TICKS === 0 && !missedCheckInFlight) {
      missedCheckInFlight = true;
      checkMissedRuns(ctx, new Date())
        .catch((e) => {
          console.error(`[daemon] missed-run check: ${(e as Error).message}`);
        })
        .finally(() => {
          missedCheckInFlight = false;
        });
    }
    if (ticks % SWEEP_EVERY_TICKS === 0 && !sweepInFlight) {
      sweepInFlight = true;
      lastSweep = reconcileOrphanedRuns(ctx.store)
        .then(() => {})
        .catch((e) => {
          console.error(`[daemon] orphan sweep: ${(e as Error).message}`);
        })
        .finally(() => {
          sweepInFlight = false;
        });
    }
    const elapsed = Date.now() - t0;
    if (elapsed > TICK_MS) {
      console.error(`[daemon] slow tick: ${elapsed}ms`);
    }
    if (!opts.isRunning()) break;
    await Bun.sleep(Math.max(0, TICK_MS - elapsed));
  }
  // A sweep mid-kill finishes (at most its grace) before the store closes.
  await lastSweep;
  await shutdownDaemon(ctx, opts.release);
}

// The tail of runDaemon, in order: stop housekeeping FIRST, then release the
// lock, then close the store. Reversing it lets a still-running prune delete
// after another daemon may already hold the lock, against a closed store.
export async function shutdownDaemon(
  ctx: DaemonCtx,
  release: (consumerRoot: string, pid: number) => void = releaseDaemonLock,
): Promise<void> {
  await stopHousekeeping(ctx);
  release(ctx.consumerRoot, ctx.pid);
  try {
    await ctx.store.close();
  } catch {}
}
