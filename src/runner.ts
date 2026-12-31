#!/usr/bin/env bun
// Cronfish runner. Invoked by launchd as:
//   /usr/bin/env bun <runner.ts> <abs-path-to-job-file>
//
// Bun auto-loads .env from cwd (set to consumer root via plist
// WorkingDirectory), so no shell pre-step is needed.
//
// Per-run log: <consumer>/.cronfish/logs/<slug>/<invocation-id>.log
// Concurrency lock: <consumer>/.cronfish/locks/<slug>/runner.pid (flock(2),
// plus the job's process group while it runs, so a killed runner's job still
// holds it).
// Ledger DB: <consumer>/.cronfish/db.sqlite (failure-safe — DB errors warn
// once and never block the run).

import {
  closeSync,
  existsSync,
  mkdirSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { extname, join, resolve } from "node:path";
import {
  RUNNER_POOL,
  tryOpenStore as tryOpenStoreImpl,
  type AlertLedgerStatus,
  type CronStore,
  type InvocationResultRow,
  type InvocationStatus,
  type InvocationTrigger,
} from "./store/index.ts";
import { loadJob, slugFromPath, type JobMeta } from "./jobs.ts";
import { resolveModel, claudeEnvFor, mergeChildEnv } from "./models.ts";
import {
  DEFAULT_GRACE_SECONDS,
  archiveOneTime,
  releaseFlock,
  resolveOneTime,
  setTsExecutedAt,
  tryFlockExclusive,
  writeAndFsync,
  writeSentinel,
  type FlockHandle,
} from "./oneTime.ts";
import { loadBundlePrefix, loadClaudeConfig } from "./config.ts";
import { platform } from "./platform/index.ts";
import { setFrontmatterKey, setShellFrontmatterKey } from "./frontmatter.ts";
import { parseLastResult } from "./result.ts";
import {
  groupRecordPath,
  isGroupAlive,
  processStartTime,
  removeGroupRecord,
  writeGroupRecord,
} from "./run-group.ts";
import {
  alertStatusFor,
  dispatchAlert,
  type DispatchOutcome,
} from "./alerts/dispatch.ts";

export const DEFAULT_TIMEOUT_S = 300;

// Seconds the runner waits before retry `attempt` (1-based).
function retryDelayS(attempt: number): number {
  return Math.min(5 * Math.pow(3, attempt - 1), 60);
}

// Slack on top of the computed ceiling: process-group kill, log flush, ledger
// write.
const RUN_CEILING_GRACE_MS = 60_000;

// The longest a single invocation can legitimately stay 'running': every
// attempt may use its full timeout (the runner kills the process group at
// timeoutS), plus the waits between retries, plus a grace. A 'running' row
// older than this cannot belong to a live runner. The daemon's boot reconcile
// uses it as its orphan test.
export function maxRunMs(timeoutS: number | null, retries: number): number {
  const t = timeoutS ?? DEFAULT_TIMEOUT_S;
  let s = (retries + 1) * t;
  for (let a = 1; a <= retries; a++) s += retryDelayS(a);
  return s * 1000 + RUN_CEILING_GRACE_MS;
}

const MD_RESULT_FOOTER = `---
When finished, print exactly one line, then nothing after it:
__CRONFISH_RESULT_V1__::{"summary":"...","ok":true|false,"metrics":{...}}
Set ok to false only if the work failed or could not complete (errors, blocked): cronfish records the run as failed. If there was nothing to do, set ok to true. Summary ≤140 chars. No markdown, no code fences.`;
const LOCK_POLL_MS = 2_000;
const KILL_GRACE_MS = 5_000;
// The longest a stopped runner waits for its ledger write before it exits.
export const SIGNAL_LEDGER_WAIT_MS = 3_000;

const CLAUDE_BIN =
  process.env.CLAUDE_BIN ??
  join(process.env.HOME ?? "", ".local", "bin", "claude");

function consumerRoot(): string {
  return process.env.CRONFISH_CONSUMER_ROOT || process.cwd();
}

function logsJobDir(slug: string): string {
  const dir = join(consumerRoot(), ".cronfish", "logs", slug);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function locksJobDir(slug: string): string {
  const dir = join(consumerRoot(), ".cronfish", "locks", slug);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function logPathFor(slug: string, invocationId: number | "preinit"): string {
  return join(logsJobDir(slug), `${invocationId}.log`);
}

function appendLog(fd: number, msg: string): void {
  writeSync(fd, msg.endsWith("\n") ? msg : msg + "\n");
}

function warn(msg: string): void {
  console.error(`[runner] WARN: ${msg}`);
}

// --- Concurrency lock (flock) ---
//
// One lock file per job, held with flock(2) for the life of the run. The
// kernel releases a flock when its holder exits, however it exits (SIGKILL
// and crashes included), so there is never a stale lock to detect or take
// over. That removes the races a pid-file lock has: two runners both taking
// over the same stale lock, or a rival reading a lock before its pid is
// written. The file is never removed (removing a flocked file lets a later
// runner lock a fresh inode while another still holds the old one).
//
// Compatibility with runners from before the flock (an O_EXCL pid file at the
// same path): a flock holder writes "<pid>\n<FLOCK_MARK>\n", whose leading
// digits an older runner reads as a live pid and so skips; and a file holding
// a bare pid was written by an older runner, which holds no flock, so a live
// bare pid also counts as held. Only a run that straddles an upgrade ever
// meets the other kind, and between the two kinds the guarantee is the older
// runner's own: its create-then-write pid file has brief windows (a file seen
// before its pid is written) in which two pid-file runners can both proceed,
// and those same windows exist between a pid-file runner and a flock runner.

// A runner killed by a daemon restart frees its flock, but its job runs
// detached (its own process group) and lives on. So while a job process is
// alive the lock record also names its group ("child <pgid>"), and the lock
// counts as held while that group is alive, even with the flock free.

const FLOCK_MARK = "flock";
const CHILD_MARK = "child";

function lockRecord(childPgid: number | null): string {
  const base = `${process.pid}\n${FLOCK_MARK}\n`;
  return childPgid === null ? base : `${base}${CHILD_MARK} ${childPgid}\n`;
}

function lockPath(slug: string): string {
  return join(locksJobDir(slug), "runner.pid");
}

// The concurrency lock this process holds, or null. Set in the same
// synchronous step that takes it, so a signal handler (which only runs
// between event-loop turns) always sees it in step with the kernel.
let heldLock: FlockHandle | null = null;

// The pgid of the job process this runner has spawned and not yet reaped, or
// null. Set in the same synchronous step as the spawn, like heldLock.
let liveChildPgid: number | null = null;

// Where this run's job-group record lives (see run-group.ts), or null before
// the log path is known. The runner's own start time is read once.
let groupRecordFile: string | null = null;
let runnerStartTime: string | null = null;

// Record the job's process group for the daemon's sweep, or clear the record
// when the job has been reaped.
function recordRunGroup(pgid: number | null): void {
  if (groupRecordFile === null) return;
  if (pgid === null) {
    removeGroupRecord(groupRecordFile);
    return;
  }
  runnerStartTime ??= processStartTime(process.pid);
  try {
    writeGroupRecord(groupRecordFile, {
      runnerPid: process.pid,
      runnerStart: runnerStartTime,
      pgid,
      pgidStart: processStartTime(pgid),
      bootStart: processStartTime(1),
    });
  } catch (e) {
    warn(`could not record job process group: ${(e as Error).message}`);
  }
}

// The live process group a lock record names as a running job, or null.
// EPERM reads as dead: jobs run as this user, so it means a reused pgid.
export function childGroupHolder(content: string): number | null {
  const m = /^child (\d+)$/m.exec(content);
  if (!m) return null;
  const pgid = parseInt(m[1]!, 10);
  if (pgid <= 0) return null;
  try {
    process.kill(-pgid, 0);
    return pgid;
  } catch {
    return null;
  }
}

// Update the child record in the held lock file. No-op without a held lock.
function recordChildGroup(pgid: number | null): void {
  if (heldLock === null) return;
  try {
    ftruncateSync(heldLock.fd, 0);
    writeSync(heldLock.fd, lockRecord(pgid), 0);
  } catch (e) {
    warn(`could not record job process group in lock: ${(e as Error).message}`);
  }
}

// The live pid an older, pid-file runner holds this lock under, or null.
function pidFileHolder(content: string): number | null {
  if (!/^\d+$/.test(content.trim())) return null;
  const pid = parseInt(content.trim(), 10);
  if (pid <= 0 || pid === process.pid) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

// Take the lock on `path` (created if missing). Returns the handle, or null
// when another runner holds it. A lock file this process cannot open throws
// rather than reading as "held": a skip-mode job would otherwise skip forever
// with only a misleading "already running" line.
export function tryAcquireJobLock(path: string): FlockHandle | null {
  writeFileSync(path, "", { flag: "a" });
  closeSync(openSync(path, "r+"));
  const h = tryFlockExclusive(path);
  if (!h) return null;
  let content = "";
  try {
    content = readFileSync(path, "utf-8");
  } catch {}
  if (pidFileHolder(content) !== null || childGroupHolder(content) !== null) {
    releaseFlock(h);
    return null;
  }
  try {
    ftruncateSync(h.fd, 0);
    writeSync(h.fd, lockRecord(null), 0);
  } catch {
    // The pid is for humans and older runners; the flock is the lock.
  }
  return h;
}

function tryAcquireLock(slug: string): boolean {
  const h = tryAcquireJobLock(lockPath(slug));
  if (!h) return false;
  heldLock = h;
  return true;
}

function releaseLock(): void {
  if (heldLock === null) return;
  releaseFlock(heldLock);
  heldLock = null;
}

async function waitForLock(
  slug: string,
  mode: "skip" | "queue",
  timeoutS: number,
): Promise<boolean> {
  if (tryAcquireLock(slug)) return true;
  if (mode === "skip") return false;
  const deadline = Date.now() + timeoutS * 1000;
  while (Date.now() < deadline) {
    await Bun.sleep(LOCK_POLL_MS);
    if (tryAcquireLock(slug)) return true;
  }
  return false;
}

// --- Spawn helpers ---

interface SpawnSpec {
  cmd: string[];
  cwd: string;
  stdin?: "ignore" | "pipe";
  stdinPayload?: string;
  env?: Record<string, string>;
}

interface SpawnResult {
  code: number;
  timedOut: boolean;
}

export async function runSpawn(
  spec: SpawnSpec,
  fd: number,
  timeoutS: number,
  opts: { killGraceMs?: number } = {},
): Promise<SpawnResult> {
  const killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
  const proc = Bun.spawn(spec.cmd, {
    cwd: spec.cwd,
    stdout: fd,
    stderr: fd,
    stdin: spec.stdin ?? "ignore",
    // A spec env is the child's whole env (claude children get theirs from
    // mergeChildEnv, which already holds the host env minus hidden keys).
    env: spec.env,
    // @ts-expect-error — Bun supports detached on spawn options
    detached: true,
  });
  liveChildPgid = proc.pid;
  recordChildGroup(proc.pid);
  recordRunGroup(proc.pid);
  if (spec.stdin === "pipe" && spec.stdinPayload && proc.stdin) {
    const writer = proc.stdin as unknown as {
      write: (s: string) => void;
      end: () => void;
    };
    writer.write(spec.stdinPayload);
    writer.end();
  }

  let timedOut = false;
  let termAt = 0;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    termAt = Date.now();
    appendLog(
      fd,
      `\n[runner] timeout after ${timeoutS}s — killing process group`,
    );
    killTree(proc.pid, "SIGTERM");
    killTimer = setTimeout(() => killTree(proc.pid, "SIGKILL"), killGraceMs);
  }, timeoutS * 1000);

  const code = await proc.exited;
  clearTimeout(timer);
  if (timedOut) {
    // The main process is gone but a grandchild may have ignored SIGTERM.
    // Give the group what is left of the grace to wind down, then SIGKILL
    // what remains, so nothing outlives the timeout.
    while (isGroupAlive(proc.pid) && Date.now() < termAt + killGraceMs) {
      await Bun.sleep(50);
    }
    clearTimeout(killTimer);
    if (isGroupAlive(proc.pid)) killTree(proc.pid, "SIGKILL");
  }
  liveChildPgid = null;
  recordChildGroup(null);
  recordRunGroup(null);
  return { code: timedOut ? 124 : code, timedOut };
}

function killTree(pid: number | undefined, sig: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {}
  }
}

// The handler for SIGTERM/SIGINT once the run's ledger row exists. It writes
// the crash status, waits for that write for at most `waitMs` (on Postgres the
// write is a network round-trip that process.exit would cut off, leaving the
// row 'running'), then runs `beforeExit` and exits 143/130. A write that
// fails or never answers still ends in the exit.
export function makeStopHandler(h: {
  finish: (exitCode: number) => Promise<void>;
  waitMs: number;
  exit: (code: number) => void;
  isStopping: () => boolean;
  markStopping: () => void;
  beforeExit: (sig: NodeJS.Signals) => void;
}): (sig: NodeJS.Signals) => void {
  return (sig) => {
    if (h.isStopping()) return;
    h.markStopping();
    const code = sig === "SIGTERM" ? 143 : 130;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((r) => {
      waitTimer = setTimeout(r, h.waitMs);
    });
    const write = h.finish(code).catch(() => {});
    void Promise.race([write, limit]).then(() => {
      clearTimeout(waitTimer);
      try {
        h.beforeExit(sig);
      } finally {
        h.exit(code);
      }
    });
  };
}

// --- Per-kind execution ---

// Custom runner registry loaded from .cronfish.json. Each entry maps a
// frontmatter `runner:` name to an executable script (resolved relative
// to consumer root). When a .md job declares `runner: <name>`, we spawn
// that script with the .md path as argv[2] instead of the default claude
// CLI path. The script is responsible for parsing the frontmatter + body,
// driving the model, and printing the __CRONFISH_RESULT_V1__ line.
//
// Failure-safe: malformed runners config logs a warning and falls back to
// claude CLI for that run. A typo in .cronfish.json shouldn't brick every
// .md cron.

interface RunnerSpec {
  path: string;
}

function loadRunners(): Record<string, RunnerSpec> {
  const cfgPath = join(consumerRoot(), ".cronfish.json");
  if (!existsSync(cfgPath)) return {};
  try {
    const raw = JSON.parse(readFileSync(cfgPath, "utf-8")) as {
      runners?: Record<string, { path?: string }>;
    };
    const out: Record<string, RunnerSpec> = {};
    for (const [name, spec] of Object.entries(raw.runners ?? {})) {
      if (!spec?.path || typeof spec.path !== "string") continue;
      out[name] = { path: spec.path };
    }
    return out;
  } catch (e) {
    warn(`runners config: ${(e as Error).message}`);
    return {};
  }
}

async function execMarkdownCustomRunner(
  job: JobMeta,
  spec: RunnerSpec,
  fd: number,
  timeoutS: number,
): Promise<SpawnResult> {
  const runnerPath = resolve(consumerRoot(), spec.path);
  appendLog(
    fd,
    `[runner] kind=md runner=${job.runner} path=${runnerPath} timeout=${timeoutS}s`,
  );
  if (!existsSync(runnerPath)) {
    appendLog(
      fd,
      `[runner] ERROR: runner script not found at ${runnerPath} — check .cronfish.json runners.${job.runner}.path`,
    );
    return { code: 1, timedOut: false };
  }
  return runSpawn(
    { cmd: ["bun", runnerPath, job.path], cwd: consumerRoot() },
    fd,
    timeoutS,
  );
}

// Build the `claude` CLI argv for a .md job. Pure (no I/O) so it's unit
// testable. Default posture is `--dangerously-skip-permissions` (backward
// compatible). When the job declares `allowed_tools`, swap to a capability
// fence: `--permission-mode default --allowedTools <list>` — off-list tools
// auto-deny in headless `-p` mode.
// Mutating built-in tools denied by `read_only:`. Reading/searching and MCP
// tools stay available; MCP sends must be fenced via `allowed_tools`.
const READ_ONLY_DENY = ["Write", "Edit", "NotebookEdit", "Bash"];

export function buildClaudeArgs(
  claudeBin: string,
  job: Pick<JobMeta, "allowed_tools" | "max_cost" | "read_only">,
  modelId: string,
  prompt: string,
  appendSystemPrompt?: string,
): string[] {
  const cmd = [claudeBin];
  if (job.allowed_tools) {
    cmd.push("--permission-mode", "default");
    cmd.push("--allowedTools", ...job.allowed_tools);
  } else {
    cmd.push("--dangerously-skip-permissions");
  }
  if (job.read_only) {
    // Hard-remove the mutating built-ins. `--disallowedTools` wins over both
    // skip-permissions and an `--allowedTools` overlap, so this holds under
    // either posture.
    cmd.push("--disallowedTools", ...READ_ONLY_DENY);
  }
  if (job.max_cost !== undefined) {
    // CLI stops making API calls once the budget is hit (works with -p/--print).
    cmd.push("--max-budget-usd", String(job.max_cost));
  }
  if (appendSystemPrompt) {
    // Consumer-supplied system-prompt prelude (see .cronfish.json claude.
    // entrypoint_command). Injected before -p so it prepends the job body.
    cmd.push("--append-system-prompt", appendSystemPrompt);
  }
  cmd.push("--model", modelId, "-p", prompt);
  return cmd;
}

// Resolve the optional consumer-supplied `--append-system-prompt` value for a
// `.md` job by running `.cronfish.json#claude.entrypoint_command` at the
// consumer root and returning its trimmed stdout. Opt out per-job with
// `entrypoint: false`. Non-blocking by design: an absent command, a non-zero
// exit, a timeout, or empty output logs a line and yields undefined, so a
// broken entrypoint degrades the run to "no prelude" rather than failing it.
const ENTRYPOINT_TIMEOUT_MS = 30_000;
export function resolveEntrypoint(
  job: JobMeta,
  fd: number,
): string | undefined {
  if (job.entrypoint === false) return undefined;
  const cfg = loadClaudeConfig(consumerRoot());
  if (!cfg?.entrypoint_command) return undefined;
  try {
    const proc = Bun.spawnSync(["/bin/sh", "-c", cfg.entrypoint_command], {
      cwd: consumerRoot(),
      stdout: "pipe",
      stderr: "pipe",
      timeout: ENTRYPOINT_TIMEOUT_MS,
    });
    if (proc.exitCode !== 0) {
      appendLog(
        fd,
        `[runner] claude.entrypoint_command exited ${proc.exitCode} — running without --append-system-prompt`,
      );
      return undefined;
    }
    const out = new TextDecoder().decode(proc.stdout).trim();
    if (!out) return undefined;
    appendLog(
      fd,
      `[runner] entrypoint: --append-system-prompt (${out.length} chars from claude.entrypoint_command)`,
    );
    return out;
  } catch (e) {
    appendLog(
      fd,
      `[runner] claude.entrypoint_command failed: ${e instanceof Error ? e.message : String(e)} — running without --append-system-prompt`,
    );
    return undefined;
  }
}

async function execMarkdown(
  job: JobMeta,
  fd: number,
  timeoutS: number,
): Promise<SpawnResult> {
  if (job.runner) {
    const runners = loadRunners();
    const spec = runners[job.runner];
    if (spec) return execMarkdownCustomRunner(job, spec, fd, timeoutS);
    // Hard-fail rather than fall back to claude CLI. The cron's prompt
    // is shaped for a specific runner; sending an ai-sdk-shaped prompt
    // (with tool-call protocol the CLI doesn't speak) through claude CLI
    // can corrupt vault files. Better to alert than to silently misroute.
    const known = Object.keys(runners).join(", ") || "(none)";
    appendLog(
      fd,
      `[runner] ERROR: runner "${job.runner}" not in .cronfish.json#runners — known: ${known}. Refusing to fall back to claude CLI.`,
    );
    return { code: 2, timedOut: false };
  }
  const raw = await Bun.file(job.path).text();
  const { parseFrontmatter } = await import("./frontmatter.ts");
  const { body } = parseFrontmatter(raw);
  const model = resolveModel(job.model);
  const prompt = body.trim() + "\n\n" + MD_RESULT_FOOTER;
  appendLog(
    fd,
    `[runner] kind=md model=${model.provider}:${model.id} timeout=${timeoutS}s`,
  );
  if (job.allowed_tools) {
    appendLog(
      fd,
      `[runner] permission fence: allowedTools=[${job.allowed_tools.join(", ")}]`,
    );
  }
  if (job.max_cost !== undefined) {
    appendLog(fd, `[runner] budget cap: max_cost=$${job.max_cost}`);
  }
  if (job.read_only) {
    appendLog(fd, `[runner] read-only: deny [${READ_ONLY_DENY.join(", ")}]`);
  }
  const appendSystemPrompt = resolveEntrypoint(job, fd);
  const cmd = buildClaudeArgs(
    CLAUDE_BIN,
    job,
    model.id,
    prompt,
    appendSystemPrompt,
  );
  const spawnEnv = await claudeEnvFor(model, { label: `cronfish:${job.slug}` });
  if (spawnEnv) {
    appendLog(
      fd,
      `[runner] ${model.provider} base_url=${spawnEnv.env.ANTHROPIC_BASE_URL} model=${model.id}`,
    );
    if (spawnEnv.trace) appendLog(fd, `[runner] route: ${spawnEnv.trace}`);
  }
  return runSpawn(
    {
      cmd,
      cwd: consumerRoot(),
      env: spawnEnv ? mergeChildEnv(process.env, spawnEnv) : undefined,
    },
    fd,
    timeoutS,
  );
}

async function execTypescript(
  job: JobMeta,
  fd: number,
  timeoutS: number,
): Promise<SpawnResult> {
  const shim = resolve(import.meta.dir, "ts-shim.ts");
  appendLog(fd, `[runner] kind=ts file=${job.path} timeout=${timeoutS}s`);
  return runSpawn(
    { cmd: ["bun", shim, job.path], cwd: consumerRoot() },
    fd,
    timeoutS,
  );
}

async function execShell(
  job: JobMeta,
  fd: number,
  timeoutS: number,
): Promise<SpawnResult> {
  appendLog(fd, `[runner] kind=sh file=${job.path} timeout=${timeoutS}s`);
  return runSpawn(
    { cmd: ["/bin/bash", job.path], cwd: consumerRoot() },
    fd,
    timeoutS,
  );
}

async function execOnce(
  job: JobMeta,
  fd: number,
  timeoutS: number,
): Promise<SpawnResult> {
  try {
    if (job.kind === "md") return await execMarkdown(job, fd, timeoutS);
    if (job.kind === "sh") return await execShell(job, fd, timeoutS);
    return await execTypescript(job, fd, timeoutS);
  } catch (e) {
    appendLog(
      fd,
      `[runner] ERROR: ${(e as Error).stack ?? (e as Error).message}`,
    );
    return { code: 1, timedOut: false };
  }
}

// --- Ledger helpers (failure-safe) ---

async function tryOpenStore(): Promise<CronStore | null> {
  // One connection for the whole run (RUNNER_POOL), closed in main's finally.
  const store = await tryOpenStoreImpl(consumerRoot(), { pool: RUNNER_POOL });
  if (!store) warn(`open ledger DB failed`);
  return store;
}

async function tryStartInvocation(
  store: CronStore | null,
  job: JobMeta,
  trigger: InvocationTrigger,
  logPath: string,
): Promise<number | null> {
  if (!store) return null;
  try {
    await store.upsertJob(job);
    const jobId = await store.getJobIdBySlug(job.slug);
    if (jobId === null) return null;
    // Daemon context, both optional: the planned fire time (lateness
    // reporting) and the `cron run` request this invocation fulfills.
    const scheduledFor = process.env.CRONFISH_SCHEDULED_FOR || undefined;
    const id = await store.startInvocation(jobId, trigger, logPath, {
      scheduledFor,
    });
    const reqId = process.env.CRONFISH_RUN_REQUEST_ID;
    if (reqId && /^\d+$/.test(reqId)) {
      try {
        await store.linkRunRequestInvocation(parseInt(reqId, 10), id);
      } catch (e) {
        warn(`linkRunRequestInvocation failed: ${(e as Error).message}`);
      }
    }
    return id;
  } catch (e) {
    warn(`startInvocation failed: ${(e as Error).message}`);
    return null;
  }
}

// Stamp cron_jobs.last_run_at/last_status at finish. The daemon's
// schedule-change rule (next = max(now, last_run + new_interval)) reads
// last_run_at, so the runner — the one place that knows how a run ended —
// maintains it. Failure-safe like every ledger write.
async function trySetJobLastRun(
  store: CronStore | null,
  jobSlug: string,
  startedAtIso: string,
  status: InvocationStatus,
): Promise<void> {
  if (!store) return;
  try {
    const jobId = await store.getJobIdBySlug(jobSlug);
    if (jobId === null) return;
    await store.setJobLastRun(jobId, startedAtIso, status);
  } catch (e) {
    warn(`setJobLastRun failed: ${(e as Error).message}`);
  }
}

async function tryFinishInvocation(
  store: CronStore | null,
  invocationId: number | null,
  status: InvocationStatus,
  exitCode: number | null,
  result?: InvocationResultRow,
  attempt?: number,
): Promise<void> {
  if (!store || invocationId === null) return;
  try {
    await store.finishInvocation(
      invocationId,
      status,
      exitCode,
      result,
      attempt,
    );
  } catch (e) {
    warn(`finishInvocation failed: ${(e as Error).message}`);
  }
}

async function trySetAlert(
  store: CronStore | null,
  invocationId: number | null,
  status: AlertLedgerStatus,
  error: string | null,
): Promise<void> {
  if (!store || invocationId === null) return;
  try {
    await store.setInvocationAlert(invocationId, status, error);
  } catch (e) {
    warn(`setInvocationAlert failed: ${(e as Error).message}`);
  }
}

async function tryPrevStatus(
  store: CronStore | null,
  jobSlug: string,
  invocationId: number,
): Promise<InvocationStatus | null> {
  if (!store) return null;
  try {
    const jobId = await store.getJobIdBySlug(jobSlug);
    if (jobId === null) return null;
    return await store.getPreviousFinishedStatus(jobId, invocationId);
  } catch (e) {
    warn(`getPreviousFinishedStatus failed: ${(e as Error).message}`);
    return null;
  }
}

function outcomeToLedger(o: DispatchOutcome): {
  status: AlertLedgerStatus;
  error: string | null;
} {
  if (o.kind === "sent") return { status: "sent", error: null };
  if (o.kind === "error") return { status: "error", error: o.error };
  return { status: "skipped", error: null };
}

const FAILURE_STATUSES = new Set<InvocationStatus>([
  "fail",
  "timeout",
  "crashed",
]);

async function tryParseResult(
  logPath: string,
  exitCode: number,
  fromOffset = 0,
): Promise<InvocationResultRow> {
  try {
    const { result, truncated } = await parseLastResult(logPath, fromOffset);
    if (!result) return { summary: null, ok: null, json: null, truncated };
    const ok = result.ok ?? exitCode === 0;
    return {
      summary: result.summary,
      ok,
      json: JSON.stringify(result),
      truncated,
    };
  } catch (e) {
    warn(`parseLastResult failed: ${(e as Error).message}`);
    return { summary: null, ok: null, json: null, truncated: false };
  }
}

// A run's recorded status. The exit code decides first (crash, timeout, non-zero
// exit). A clean exit is then overruled by the job's own parsed result: an
// explicit `ok: false` is a failure. A missing `ok`, or no parsed result at all,
// leaves the exit-code verdict untouched.
export function resolveStatus(
  crashed: boolean,
  run: SpawnResult,
  result: InvocationResultRow,
): InvocationStatus {
  if (crashed) return "crashed";
  if (run.timedOut) return "timeout";
  if (run.code !== 0) return "fail";
  return result.ok === false ? "fail" : "ok";
}

// --- One-shot completion ---
//
// On any termination of a one-time job (success or failure), stamp
// `executed_at: <ISO>` into the source file's frontmatter, fsync, and
// move the file to ~/Library/Application Support/cronfish/done/. The
// flock + executed_at re-fire guard depends on this write landing before
// the file is archived. Failures here surface as sentinels but never
// crash the runner.

function stampExecutedAt(job: JobMeta, iso: string): void {
  if (!existsSync(job.path)) return;
  const raw = readFileSync(job.path, "utf-8");
  let next: string;
  if (job.kind === "md") {
    next = setFrontmatterKey(raw, "executed_at", iso);
  } else if (job.kind === "sh") {
    next = setShellFrontmatterKey(raw, "executed_at", iso);
  } else {
    next = setTsExecutedAt(raw, iso);
  }
  writeAndFsync(job.path, next);
}

// Remove this one-time job's own launchd plist after it has fired. Without
// this, a fire-now plist (RunAtLoad=true, no calendar) lingers in
// ~/Library/LaunchAgents until the NEXT `cronfish sync` boots it out — and a
// reboot/login in that window reloads it and re-fires (against an already-
// archived file). Self-removing here closes that window regardless of when
// the consumer next syncs. Best-effort: failures never block completion.
function selfRemoveOneTimePlist(job: JobMeta): void {
  // Logs to console (→ launchd.out/err), not the per-run fd: this runs as the
  // last act after the log fd is already closed, and the bootout it performs
  // may terminate this process, so it must follow all ledger/alert work.
  try {
    const prefix = loadBundlePrefix(consumerRoot());
    const existed = platform().removeOneTimeSelf(prefix, job.slug);
    console.log(`[runner] one-time: removed own plist (existed=${existed})`);
  } catch (e) {
    console.error(
      `[runner] one-time: self-remove plist failed: ${(e as Error).message}`,
    );
  }
}

function completeOneTime(job: JobMeta, fd: number): void {
  if (!job.oneTime) return;
  const iso = new Date().toISOString();
  try {
    stampExecutedAt(job, iso);
  } catch (e) {
    appendLog(
      fd,
      `[runner] one-time: stampExecutedAt failed: ${(e as Error).message}`,
    );
    try {
      writeSentinel(
        join(consumerRoot(), "cron"),
        job.slug,
        `stampExecutedAt failed: ${(e as Error).message}`,
      );
    } catch {}
    return;
  }
  try {
    const dest = archiveOneTime(job.path);
    appendLog(fd, `[runner] one-time: archived to ${dest}`);
  } catch (e) {
    appendLog(fd, `[runner] one-time: archive failed: ${(e as Error).message}`);
    try {
      writeSentinel(
        join(consumerRoot(), "cron"),
        job.slug,
        `archive failed: ${(e as Error).message}`,
      );
    } catch {}
  }
}

// --- Top-level orchestration ---

async function main(): Promise<void> {
  const jobPath = process.argv[2];
  if (!jobPath) {
    console.error("usage: runner.ts <abs-path-to-job-file>");
    process.exit(2);
  }
  const abs = resolve(jobPath);
  if (!existsSync(abs)) {
    console.error(`runner: job file not found: ${abs}`);
    process.exit(2);
  }
  const ext = extname(abs);
  if (ext !== ".md" && ext !== ".ts" && ext !== ".sh") {
    console.error(`runner: unsupported extension ${ext}`);
    process.exit(2);
  }

  const cronDir = join(consumerRoot(), "cron");
  const slug = existsSync(cronDir) ? slugFromPath(cronDir, abs) : undefined;
  const job = loadJob(abs, slug, cronDir);
  const timeoutS = job.timeout ?? DEFAULT_TIMEOUT_S;
  const retries = job.retries ?? 0;
  const trigger: InvocationTrigger =
    (process.env.CRONFISH_TRIGGER as InvocationTrigger | undefined) ??
    "schedule";

  // One-time re-fire guard: flock the source file + re-check executed_at.
  // Both checks must happen before any work, so launchd retries / system
  // unsleep / crash recovery can't double-fire the job. Lock is held for
  // the lifetime of this process; release is implicit on exit.
  let oneTimeLock: FlockHandle | null = null;

  // Install signal handlers BEFORE any lock is taken, so a SIGTERM anywhere in
  // the setup between taking a lock and registering the full `cleanup`
  // handler (lock wait, DB open, log open) releases locks explicitly and exits
  // 143/130. Both locks are flocks, which the kernel also frees on any exit,
  // so this is belt and braces rather than the only release path. The handler
  // only releases what this process actually holds (heldLock, oneTimeLock),
  // so a SIGTERM while still queued leaves the holder's lock alone.
  // Superseded by `cleanup` once the invocation state exists.
  let releasing = false;
  const earlyCleanup = (sig: NodeJS.Signals): void => {
    if (releasing) return;
    releasing = true;
    releaseLock();
    if (oneTimeLock) releaseFlock(oneTimeLock);
    process.exit(sig === "SIGTERM" ? 143 : 130);
  };
  process.on("SIGTERM", earlyCleanup);
  process.on("SIGINT", earlyCleanup);

  if (job.oneTime) {
    if (job.executedAt) {
      console.log(
        `[runner] one-time: ${job.slug} already executed at ${job.executedAt} — exit`,
      );
      process.exit(0);
    }
    // An unopenable job file must fail loudly, not read as "held elsewhere".
    closeSync(openSync(abs, "r+"));
    oneTimeLock = tryFlockExclusive(abs);
    if (!oneTimeLock) {
      console.log(
        `[runner] one-time: ${job.slug} lock held by another process — exit`,
      );
      process.exit(0);
    }
    // Re-parse under lock — the file could have been stamped between
    // discovery and lock acquisition.
    try {
      const fresh = loadJob(abs, slug, cronDir);
      if (fresh.executedAt) {
        console.log(
          `[runner] one-time: ${job.slug} stamped under-lock at ${fresh.executedAt} — exit`,
        );
        releaseFlock(oneTimeLock);
        process.exit(0);
      }
    } catch {
      // re-parse failed; proceed with the original meta.
    }

    // Re-assert grace at RUN time. launchd fires a StartCalendarInterval job
    // once on wake if the machine was asleep/off through the scheduled minute
    // (coalesced) — which can land long past run_at. Grace is checked at sync
    // time, but nothing re-checks it when launchd actually fires. Refuse a
    // stale wake-up fire so a one-time job can't run hours/days late, and
    // remove the plist so it won't try again on the next wake.
    if (job.runAtMs !== undefined) {
      const grace = job.graceSeconds ?? DEFAULT_GRACE_SECONDS;
      const status = resolveOneTime(job.runAtMs, grace, Date.now(), undefined);
      if (status.kind === "past-grace") {
        console.error(
          `[runner] one-time: ${job.slug} fired past grace — refusing. ${status.reason}`,
        );
        try {
          writeSentinel(
            join(consumerRoot(), "cron"),
            job.slug,
            `runtime past grace: ${status.reason}`,
            "run",
          );
        } catch {}
        if (oneTimeLock) releaseFlock(oneTimeLock);
        selfRemoveOneTimePlist(job);
        process.exit(0);
      }
    }
  }

  if (job.concurrency) {
    const got = await waitForLock(job.slug, job.concurrency, timeoutS);
    if (!got) {
      const reason =
        job.concurrency === "skip"
          ? "already running — skipping"
          : "timed out waiting for previous run";
      console.log(`[runner] concurrency=${job.concurrency}: ${reason}`);
      process.exit(0);
    }
  }

  const store = await tryOpenStore();

  // Open the log file BEFORE we know the invocation id (we need a real
  // path to record). The DB row references the file path; if DB write
  // failed, the file still lands at preinit-<ts>.log so the run is
  // never blocked.
  const tsTag = new Date().toISOString().replace(/:/g, "-");
  const provisionalPath = logPathFor(job.slug, `preinit-${tsTag}`);
  const invocationId = await tryStartInvocation(
    store,
    job,
    trigger,
    provisionalPath,
  );
  const logFile =
    invocationId !== null
      ? logPathFor(job.slug, invocationId)
      : provisionalPath;
  if (invocationId !== null && logFile !== provisionalPath && store) {
    try {
      await store.setInvocationLogPath(invocationId, logFile);
    } catch (e) {
      warn(`update log_path failed: ${(e as Error).message}`);
    }
  }

  groupRecordFile = groupRecordPath(logFile);
  console.log(`[runner] logging to ${logFile}`);
  const fd = openSync(logFile, "a");
  appendLog(fd, `[runner] slug=${job.slug} start ${new Date().toISOString()}`);
  appendLog(fd, `[runner] cwd=${consumerRoot()}`);
  if (invocationId !== null) {
    appendLog(fd, `[runner] invocation_id=${invocationId} trigger=${trigger}`);
  }

  // Signal handlers — release lock + record crash on launchd shutdown. This
  // supersedes earlyCleanup now that the invocation row exists. A SIGTERM
  // records the run as crashed only when no job group is alive; otherwise the
  // row stays `running` for the daemon's sweep. The off→on swap is synchronous (no await
  // between), so no signal can slip through with zero handlers installed.
  process.off("SIGTERM", earlyCleanup);
  process.off("SIGINT", earlyCleanup);
  let leftRunning = false;
  const cleanup = makeStopHandler({
    // A job whose group is alive keeps its `running` row: the daemon's sweep
    // kills the group at its timeout or records the result it logged.
    finish: async (code) => {
      if (liveChildPgid !== null && isGroupAlive(liveChildPgid)) {
        leftRunning = true;
        return;
      }
      await tryFinishInvocation(store, invocationId, "crashed", code);
    },
    waitMs: SIGNAL_LEDGER_WAIT_MS,
    exit: (code) => process.exit(code),
    isStopping: () => releasing,
    markStopping: () => {
      releasing = true;
    },
    beforeExit: (sig) => {
      if (leftRunning) {
        appendLog(
          fd,
          `\n[runner] ${sig}: job process group ${liveChildPgid} left running` +
            (heldLock !== null
              ? "; concurrency lock stays held until it exits"
              : "") +
            "; the daemon's sweep times it and records its result",
        );
      }
      releaseLock();
      if (oneTimeLock) releaseFlock(oneTimeLock);
    },
  });
  process.on("SIGTERM", cleanup);
  process.on("SIGINT", cleanup);

  const start = Date.now();
  let lastResult: SpawnResult = { code: 1, timedOut: false };
  let crashed = false;
  // 1-based count of attempts actually made — recorded on the invocation row
  // at finish so `cron history` shows real retry data, not a constant 1.
  let attemptsUsed = 1;
  let attemptStartOffset = 0;
  try {
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        const delay = retryDelayS(attempt);
        appendLog(
          fd,
          `\n[runner] retry ${attempt}/${retries} — waiting ${delay}s`,
        );
        await Bun.sleep(delay * 1000);
      }
      attemptsUsed = attempt + 1;
      // Only the final attempt's output may decide the run's result.
      attemptStartOffset = fstatSync(fd).size;
      lastResult = await execOnce(job, fd, timeoutS);
      if (lastResult.code === 0) break;
    }
  } catch (e) {
    crashed = true;
    appendLog(
      fd,
      `\n[runner] CRASH: ${(e as Error).stack ?? (e as Error).message}`,
    );
  } finally {
    const dur = ((Date.now() - start) / 1000).toFixed(1);
    appendLog(fd, `\n[runner] exit=${lastResult.code} duration=${dur}s`);
    // The job's own verdict. Read before the log fd closes so a reported
    // failure can be written to the log tail the alert payload carries.
    const resultRow = await tryParseResult(
      logFile,
      lastResult.code,
      attemptStartOffset,
    );
    const status = resolveStatus(crashed, lastResult, resultRow);
    if (status === "fail" && lastResult.code === 0) {
      appendLog(
        fd,
        `[runner] job reported ok=false: ${JSON.stringify(resultRow.summary ?? "(no summary)")}; recording the run as failed`,
      );
    }
    // One-time completion: write executed_at + archive BEFORE we close the
    // log fd, so the archive line lands in the log. Then release flock.
    if (job.oneTime) {
      completeOneTime(job, fd);
      if (oneTimeLock) releaseFlock(oneTimeLock);
    }
    closeSync(fd);
    releaseLock();
    await tryFinishInvocation(
      store,
      invocationId,
      status,
      lastResult.code,
      resultRow,
      attemptsUsed,
    );
    await trySetJobLastRun(
      store,
      job.slug,
      new Date(start).toISOString(),
      status,
    );
    await maybeFireAlert({
      store,
      job,
      invocationId,
      status,
      trigger,
      exitCode: lastResult.code,
      durationMs: Date.now() - start,
      startedAtIso: new Date(start).toISOString(),
      logPath: logFile,
    });
    try {
      await store?.close();
    } catch {}
    // LAST act for a one-time job: remove its own plist. May SIGTERM us via
    // bootout, so everything above (ledger, alert) is already done.
    if (job.oneTime) selfRemoveOneTimePlist(job);
  }
  process.exit(lastResult.code);
}

interface AlertFireInput {
  store: CronStore | null;
  job: JobMeta;
  invocationId: number | null;
  status: InvocationStatus;
  trigger: InvocationTrigger;
  exitCode: number | null;
  durationMs: number;
  startedAtIso: string;
  logPath: string;
}

async function maybeFireAlert(input: AlertFireInput): Promise<void> {
  // Manual runs never fire alerts (debugging path).
  if (input.trigger !== "schedule") return;
  if (input.invocationId === null) return;
  const failureStatus = alertStatusFor(input.status);
  const isFailure = failureStatus !== null;
  const isRecovery =
    input.status === "ok" &&
    FAILURE_STATUSES.has(
      (await tryPrevStatus(input.store, input.job.slug, input.invocationId)) ??
        ("ok" as InvocationStatus),
    );
  if (!isFailure && !isRecovery) return;
  try {
    const outcome = await dispatchAlert({
      job: input.job,
      invocationId: input.invocationId,
      invocationStatus: input.status,
      alertStatus: isFailure ? failureStatus : "recovered",
      exitCode: input.exitCode,
      durationMs: input.durationMs,
      startedAt: input.startedAtIso,
      logPath: input.logPath,
      consumerRoot: consumerRoot(),
    });
    if (isRecovery && outcome.kind === "sent") {
      await trySetAlert(input.store, input.invocationId, "recovered", null);
    } else {
      const ledger = outcomeToLedger(outcome);
      await trySetAlert(
        input.store,
        input.invocationId,
        ledger.status,
        ledger.error,
      );
    }
  } catch (e) {
    // dispatchAlert is meant to be failure-safe; this catch is a last-resort
    // guard so a runner crash here never blocks the run.
    warn(`maybeFireAlert: ${(e as Error).message}`);
    await trySetAlert(
      input.store,
      input.invocationId,
      "error",
      (e as Error).message,
    );
  }
}

// Guarded so the module can be imported (e.g. by unit tests for the pure
// helpers above) without launching a run. launchd invokes this file as the
// program entry, where import.meta.main is true.
if (import.meta.main) {
  main().catch((e) => {
    console.error("runner: fatal", e);
    process.exit(1);
  });
}
