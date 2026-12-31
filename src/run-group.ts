// The record of a run's job process group, and the checks that make killing it
// safe.
//
// A runner starts its job detached, in its own process group, and writes
// `<log path>.group` naming that group. If the runner dies (killed, out of
// memory, reboot) while the job lives on, nothing is left to enforce the
// timeout; the daemon's sweep reads this record, and only if the group still
// belongs to the run does it signal it.
//
// "Belongs to the run" guards against a reused process id. The kernel does not
// hand out a pid while a process group still carries it, so within one boot a
// group that is alive with its leader gone is the run's own group. That holds
// only until the group empties: once its last member exits the id is free and
// may be reused by an unrelated group. A reboot also resets it, so the record
// carries the boot's identity. A leader that is
// alive must be the same process the runner saw: same start time. A record
// without a start time is never signalled.

import { readFileSync, rmSync, writeFileSync } from "node:fs";

export interface RunGroupRecord {
  runnerPid: number;
  runnerStart: string | null;
  pgid: number;
  pgidStart: string | null;
  // Start time of pid 1: changes on reboot, so a leader-less group recorded
  // before a reboot is never mistaken for one after it.
  bootStart: string | null;
}

export function groupRecordPath(logPath: string): string {
  return `${logPath}.group`;
}

// The process's start time as `ps` prints it, or null when it is not running.
// Whole seconds: enough to tell a reused pid from the original.
export function processStartTime(pid: number): string | null {
  try {
    const p = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (p.exitCode !== 0) return null;
    const out = new TextDecoder().decode(p.stdout).trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// EPERM reads as gone: jobs run as this user, so it is somebody else's group.
export function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

export function writeGroupRecord(path: string, rec: RunGroupRecord): void {
  writeFileSync(path, JSON.stringify(rec), "utf-8");
}

export function removeGroupRecord(path: string): void {
  try {
    rmSync(path);
  } catch {}
}

export function readGroupRecord(path: string): RunGroupRecord | null {
  try {
    const o = JSON.parse(readFileSync(path, "utf-8")) as Partial<RunGroupRecord>;
    if (!Number.isInteger(o.pgid) || (o.pgid as number) <= 1) return null;
    if (!Number.isInteger(o.runnerPid)) return null;
    return {
      runnerPid: o.runnerPid as number,
      runnerStart: typeof o.runnerStart === "string" ? o.runnerStart : null,
      pgid: o.pgid as number,
      pgidStart: typeof o.pgidStart === "string" ? o.pgidStart : null,
      bootStart: typeof o.bootStart === "string" ? o.bootStart : null,
    };
  } catch {
    return null;
  }
}

export interface GroupProbe {
  startOf: (pid: number) => string | null;
  isGroupAlive: (pgid: number) => boolean;
  isPidAlive: (pid: number) => boolean;
  bootStart: () => string | null;
}

const REAL_PROBE: GroupProbe = {
  startOf: processStartTime,
  isGroupAlive,
  isPidAlive,
  bootStart: () => processStartTime(1),
};

// Is the runner that wrote this record still the same live process?
export function runnerIsAlive(
  rec: RunGroupRecord,
  probe: GroupProbe = REAL_PROBE,
): boolean {
  if (!probe.isPidAlive(rec.runnerPid)) return false;
  // Without a recorded start time the pid cannot be told from a reused one;
  // read it as dead so a hung job is not left running for good.
  if (rec.runnerStart === null) return false;
  return probe.startOf(rec.runnerPid) === rec.runnerStart;
}

// True only when the recorded group is alive and is the run's own.
export function groupBelongsToRun(
  rec: RunGroupRecord,
  probe: GroupProbe = REAL_PROBE,
): boolean {
  if (!probe.isGroupAlive(rec.pgid)) return false;
  if (rec.pgidStart === null) return false; // cannot prove it is the same
  if (!probe.isPidAlive(rec.pgid)) {
    // Leader gone, members remain. Our own group while the machine has not
    // rebooted since it was recorded; after a reboot the id may be anyone's.
    return rec.bootStart !== null && probe.bootStart() === rec.bootStart;
  }
  return probe.startOf(rec.pgid) === rec.pgidStart;
}

export type KillOutcome = "killed" | "not-the-runs-group";

// SIGTERM the group, wait up to `graceMs` for it to empty, then SIGKILL
// whatever is left. Re-checks ownership before each signal.
export async function killRunGroup(
  rec: RunGroupRecord,
  graceMs: number,
  probe: GroupProbe = REAL_PROBE,
  signal: (pgid: number, sig: NodeJS.Signals) => void = (g, s) =>
    process.kill(-g, s),
): Promise<KillOutcome> {
  if (!groupBelongsToRun(rec, probe)) return "not-the-runs-group";
  try {
    signal(rec.pgid, "SIGTERM");
  } catch {}
  const deadline = Date.now() + graceMs;
  while (probe.isGroupAlive(rec.pgid) && Date.now() < deadline) {
    await Bun.sleep(50);
  }
  if (groupBelongsToRun(rec, probe)) {
    try {
      signal(rec.pgid, "SIGKILL");
    } catch {}
  }
  return "killed";
}
