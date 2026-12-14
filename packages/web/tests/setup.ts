import { tmpdir } from "os";
import { unlinkSync } from "fs";

import { randomUUID } from "node:crypto";
// Per-file temp DB under os.tmpdir() (honors $TMPDIR; /tmp is read-only on
// some hosts), so tests never touch the host database regardless of any
// inherited WORK_DB_PATH. Mirrors packages/daemon/tests/setup.ts.
// pid alone is not unique: bun recycles pids across parallel test files, so
// two files can pin the same DB and one server's boot migration hits
// SQLITE_BUSY in the other's (seen in CI as an undiagnosable healthz timeout).
process.env.WORK_DB_PATH = `${tmpdir()}/ework-test-${process.pid}-${randomUUID()}.db`;
// PIDs recycle: a reused PID inherits a stale DB whose FK DDL can still
// reference users_old from a crashed surrogate-id migration era (seen
// 2026-10-28: "no such table main.users_old" on every insert). Start clean.
for (const suffix of ["", "-wal", "-shm"]) {
  try { unlinkSync(`${process.env.WORK_DB_PATH}${suffix}`); } catch {}
}
// Defense-in-depth, mirroring packages/daemon/tests/env-isolation.ts (incident
// ranxianglei/ework#7 / bc#853): the host shell may export WORK_DB_DRIVER=mysql
// plus WORK_DB_HOST/PORT/USER/PASSWORD/NAME and WORK_DB_PREFIX pointing at a
// LIVE engine DB. src/db picks its driver from WORK_DB_DRIVER at module-import
// time, so without pinning it here an inherited `bun test` applies
// schema-mysql.sql to the PRODUCTION database (seen 2026-12-15: web tests
// created orphaned eworkd_users/eworkd_projects in the daemon's MySQL before
// failing on a missing project_id column). Force the throwaway sqlite driver
// and scrub the mysql target vars so web tests are hermetic whatever env the
// invoking shell carries.
process.env.WORK_DB_DRIVER = "sqlite";
delete process.env.WORK_DB_PREFIX;
for (const k of ["WORK_DB_HOST", "WORK_DB_PORT", "WORK_DB_USER", "WORK_DB_PASSWORD", "WORK_DB_NAME"]) {
  delete process.env[k];
}
process.env.WORK_TOKEN ??= "ci-test-token-0123456789";
process.env.WORK_COOKIE_SECRET ??= "ci-test-cookie-secret-0123";
process.env.WORK_AUTOWIRE_ACTIVE = "false";
process.env.WORK_WEBHOOK_MAX_CONCURRENT = "3";
