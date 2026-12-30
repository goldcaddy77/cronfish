// The CLI must dispatch on the CONFIGURED store backend, not on whether a local
// SQLite file happens to exist. `status`, `list` and `prune` used to check for
// `.cronfish/db.sqlite` first, so on a Postgres consumer they always reported
// an empty store: a live daemon read as "not running (no heartbeat)" and ledger
// retention was never enforced.
//
// Drives the real CLI as a subprocess on a Postgres consumer with no SQLite
// file. Gated on a test Postgres (resolvePgUrl), like the store tests.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePgUrl } from "./support/store-harness.ts";

const CLI = new URL("../src/cli.ts", import.meta.url).pathname;

interface BunSqlLike {
  unsafe(text: string, values?: unknown[]): Promise<Record<string, unknown>[]>;
  end(): Promise<void>;
}
function newBunSql(url: string): BunSqlLike {
  const SQL = (Bun as unknown as { SQL: new (url: string) => BunSqlLike }).SQL;
  return new SQL(url);
}

const PG_URL = await resolvePgUrl();

if (!PG_URL) {
  describe.skip("postgres cli status [no postgres]", () => {
    test("skipped", () => {});
  });
} else {
  const url = PG_URL;

  describe("cli read paths on a postgres consumer", () => {
    function ephemeral(): string {
      return `cronfish_test_${Date.now().toString(36)}_${Math.random()
        .toString(36)
        .slice(2, 8)}`;
    }

    // A consumer root configured for Postgres and deliberately WITHOUT a
    // .cronfish/db.sqlite, the shape the old guard could not see.
    function setup(schema: string): { root: string; base: string } {
      const base = mkdtempSync(join(tmpdir(), "cronfish-pgcli-"));
      const root = join(base, "consumer");
      mkdirSync(join(root, "cron"), { recursive: true });
      writeFileSync(
        join(root, ".cronfish.json"),
        JSON.stringify({
          bundle_prefix: `com.cronfish.test.${schema}`,
          store: { type: "postgres", url_env: "CRONFISH_TEST_STORE_URL", schema },
        }),
      );
      return { root, base };
    }

    function runCli(root: string, args: string[]): { code: number; out: string } {
      const proc = Bun.spawnSync(["bun", CLI, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        cwd: root,
        env: {
          ...process.env,
          CRONFISH_CONSUMER_ROOT: root,
          CRONFISH_TEST_STORE_URL: url,
        },
      });
      return {
        code: proc.exitCode ?? 0,
        out:
          new TextDecoder().decode(proc.stdout) +
          new TextDecoder().decode(proc.stderr),
      };
    }

    async function dropSchema(schema: string): Promise<void> {
      const sql = newBunSql(url);
      try {
        await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await sql.end();
      }
    }

    test("a fresh heartbeat in postgres reads LIVE, with no sqlite file present", async () => {
      const schema = ephemeral();
      const { root, base } = setup(schema);
      try {
        const { PostgresStore } = await import("../src/store/index.ts");
        const store = await PostgresStore.open({ url, schema });
        await store.beatDaemonHeartbeat({
          pid: 424242,
          startedAt: new Date().toISOString(),
          version: "0.19.0",
        });
        await store.close();

        // The precondition that broke it: there is no sqlite file, and nothing
        // in a read path may create one.
        expect(existsSync(join(root, ".cronfish", "db.sqlite"))).toBe(false);

        const { out } = runCli(root, ["status"]);
        expect(out).toContain("daemon: LIVE");
        expect(out).toContain("pid=424242");
        expect(out).not.toContain("not running (no heartbeat)");

        // Read paths stay side-effect free: still no sqlite file, still no
        // .cronfish/ conjured on a consumer that does not use one.
        expect(existsSync(join(root, ".cronfish", "db.sqlite"))).toBe(false);
      } finally {
        rmSync(base, { recursive: true, force: true });
        await dropSchema(schema);
      }
    });

    test("a genuinely absent heartbeat still reads not-running", async () => {
      const schema = ephemeral();
      const { root, base } = setup(schema);
      try {
        // Migrate the schema so the store is reachable and healthy — the only
        // thing missing is the heartbeat row itself, i.e. a daemon that has
        // genuinely never run. The false-negative fix must not become a
        // false POSITIVE.
        const { PostgresStore } = await import("../src/store/index.ts");
        const store = await PostgresStore.open({ url, schema });
        await store.close();

        const { out } = runCli(root, ["status"]);
        expect(out).toContain("not running (no heartbeat)");
        expect(out).not.toContain("daemon: LIVE");
      } finally {
        rmSync(base, { recursive: true, force: true });
        await dropSchema(schema);
      }
    });

    test("a stale heartbeat reads STALE, not LIVE and not absent", async () => {
      const schema = ephemeral();
      const { root, base } = setup(schema);
      try {
        const { PostgresStore } = await import("../src/store/index.ts");
        const store = await PostgresStore.open({ url, schema });
        await store.beatDaemonHeartbeat({
          pid: 515151,
          startedAt: new Date(Date.now() - 3_600_000).toISOString(),
          version: "0.19.0",
        });
        await store.close();

        // Age the last tick past the 10s freshness window. A wedged daemon and
        // an absent one are different facts and must print differently.
        const sql = newBunSql(url);
        try {
          await sql.unsafe(
            `UPDATE "${schema}".cron_daemon_heartbeat SET last_tick_at = $1 WHERE id = 1`,
            [new Date(Date.now() - 600_000).toISOString()],
          );
        } finally {
          await sql.end();
        }

        const { out } = runCli(root, ["status"]);
        expect(out).toContain("daemon: STALE");
        expect(out).toContain("pid=515151");
      } finally {
        rmSync(base, { recursive: true, force: true });
        await dropSchema(schema);
      }
    });

    test("prune enforces retention on the postgres ledger", async () => {
      const schema = ephemeral();
      const { root, base } = setup(schema);
      const sql = newBunSql(url);
      try {
        const { PostgresStore } = await import("../src/store/index.ts");
        const store = await PostgresStore.open({ url, schema });
        await store.close();
        const now = new Date().toISOString();
        const old = new Date(Date.now() - 90 * 86_400_000).toISOString();
        const job = await sql.unsafe(
          `INSERT INTO "${schema}".cron_jobs (slug, kind, schedule, enabled, last_synced_at, state)
           VALUES ('demo', 'ts', 'manual', 1, $1, 'active') RETURNING id`,
          [now],
        );
        for (const at of [old, now]) {
          await sql.unsafe(
            `INSERT INTO "${schema}".cron_invocations (job_id, started_at, status, trigger, log_path)
             VALUES ($1, $2, 'ok', 'schedule', '/tmp/x.log')`,
            [job[0]!.id, at],
          );
        }

        const { code, out } = runCli(root, ["prune", "--max-age-days", "30"]);
        expect(code).toBe(0);
        expect(out).toContain("pruned ledger rows: 1 invocation(s)");
        const left = await sql.unsafe(
          `SELECT COUNT(*) AS n FROM "${schema}".cron_invocations`,
        );
        expect(Number(left[0]!.n)).toBe(1);
        expect(existsSync(join(root, ".cronfish", "db.sqlite"))).toBe(false);
      } finally {
        await sql.end();
        rmSync(base, { recursive: true, force: true });
        await dropSchema(schema);
      }
    });
  });
}
