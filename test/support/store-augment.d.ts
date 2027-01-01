// Tests reach the SQLite handle through the SQLite store's test-only accessor
// (src/store/sqlite.ts); the CronStore interface does not carry it.
import type { Database } from "bun:sqlite";

declare module "../../src/store/interface.ts" {
  interface CronStore {
    rawHandleForTests?(): Database;
  }
}
