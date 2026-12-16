import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { openDatabase } from "@openuptime/db-pg";
import type { Repo } from "@openuptime/repo";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configureNetGuard } from "./netguard";
import { checkOne } from "./scheduler";

const url = process.env.TEST_DATABASE_URL;

/** Run two checks from the same snapshot; hold the first inside its state transaction so the second really interleaves. */
function interleavingRepo(repo: Repo) {
  let entered!: () => void;
  let release!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  let started = 0;
  const paused: Repo = {
    ...repo,
    withMonitorResult: async (snapshot, apply) => {
      started++;
      return repo.withMonitorResult(snapshot, async (tx, current) => apply({
        ...tx,
        recordCheck: async (row) => {
          if (first) {
            first = false;
            entered();
            await gate;
          }
          await tx.recordCheck(row);
        },
      }, current));
    },
  };
  const runPair = async (snapshot: Parameters<typeof checkOne>[1]) => {
    const one = checkOne(paused, snapshot);
    await inside;
    const two = checkOne(paused, snapshot);
    for (let i = 0; i < 50 && started < 2; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    expect(started).toBe(2);
    release();
    await Promise.all([one, two]);
  };
  return { runPair, release };
}

// Needs an empty Postgres (the suite migrates it); skipped when TEST_DATABASE_URL is not set.
describe.skipIf(!url)("scheduler check state races", () => {
  beforeAll(() => configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" }));
  afterAll(() => configureNetGuard({}));

  async function database() {
    const db = openDatabase(url!, { max: 4 });
    await db.migrate();
    const orgId = `race-${crypto.randomUUID()}`;
    await db.query("insert into organization (id, name, slug, created_at) values ($1, $2, $3, now())", [orgId, "Race", orgId]);
    const [{ id: projectId }] = await db.query<{ id: string }>("insert into project (organization_id, name) values ($1, 'Default') returning id", [orgId]);
    return { db, orgId, projectId };
  }

  async function finish(db: ReturnType<typeof openDatabase>, orgId: string, release: () => void) {
    release();
    await db.query("delete from organization where id = $1", [orgId]).catch(() => {});
    await db.close(1);
  }

  it("counts interleaved failing checks once each", async () => {
    const { db, orgId, projectId } = await database();
    let release = () => {};
    try {
      const [{ id }] = await db.query<{ id: string }>(
        "insert into monitor (organization_id, project_id, name, type, target, interval_sec, grace_sec, failure_threshold) values ($1, $3, $2, 'heartbeat', '', 60, 0, 3) returning id",
        [orgId, "Job", projectId],
      );
      const snapshot = (await db.repo.getMonitor(orgId, id, null))!;
      const interleaved = interleavingRepo(db.repo);
      release = interleaved.release;
      await interleaved.runPair(snapshot);
      expect((await db.repo.getMonitor(orgId, id, null))?.consecutiveFailures).toBe(2);
    } finally {
      await finish(db, orgId, release);
    }
  });

  it("counts interleaved slow checks once each", async () => {
    const server = createServer((_req, res) => setTimeout(() => res.end("ok"), 15));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const target = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { db, orgId, projectId } = await database();
    let release = () => {};
    try {
      const [{ id }] = await db.query<{ id: string }>(
        "insert into monitor (organization_id, project_id, name, type, target, interval_sec, timeout_ms, failure_threshold, slow_threshold_ms, slow_alert_after) values ($1, $4, $2, 'http', $3, 60, 3000, 3, 1, 5) returning id",
        [orgId, "Slow", target, projectId],
      );
      const snapshot = (await db.repo.getMonitor(orgId, id, null))!;
      const interleaved = interleavingRepo(db.repo);
      release = interleaved.release;
      await interleaved.runPair(snapshot);
      expect((await db.repo.getMonitor(orgId, id, null))?.consecutiveSlow).toBe(2);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await finish(db, orgId, release);
    }
  });
});
