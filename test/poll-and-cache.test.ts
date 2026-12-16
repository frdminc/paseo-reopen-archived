import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startPollLoop, isTransientTransportError } from "../client/poll-loop.ts";
import { invalidateArchiveCache, listArchivedWorkspaces } from "../server/archive-store.ts";

test("poll loop never overlaps in-flight requests, backs off on failures, and deduplicates errors", async () => {
  const scheduled: Array<{ fn: () => void; delayMs: number; cancelled: boolean }> = [];
  const errors: Array<{ error: unknown; isTransient: boolean }> = [];
  let calls = 0;
  let resolveFirst!: () => void;
  let mode: "hang" | "fail-transient" | "fail-obj-a" | "fail-obj-b" | "fail-other" | "ok" = "hang";

  const stop = startPollLoop({
    intervalMs: 5_000,
    maxBackoffMs: 20_000,
    async run() {
      calls += 1;
      if (mode === "hang") {
        await new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      } else if (mode === "fail-transient") {
        const err = new Error("Transport not connected");
        err.name = "DaemonConnectionError";
        throw err;
      } else if (mode === "fail-obj-a") {
        throw { code: "DAEMON_REQUEST_TIMEOUT", message: "timeout a" };
      } else if (mode === "fail-obj-b") {
        throw { code: "OTHER_CODE", message: "other b" };
      } else if (mode === "fail-other") {
        throw new Error("Unexpected schema failure");
      }
    },
    onError(error, isTransient) {
      errors.push({ error, isTransient });
    },
    schedule(fn, delayMs) {
      const entry = { fn, delayMs, cancelled: false };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    },
    cancel(handle) {
      (handle as unknown as { cancelled: boolean }).cancelled = true;
    },
  });

  // While the first run is still in flight, nothing is scheduled yet.
  assert.equal(calls, 1);
  assert.equal(scheduled.length, 0);

  // Completing the first run schedules the next tick at base interval (5s).
  resolveFirst();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delayMs, 5_000);

  // Consecutive transient failures back off (5s -> 10s -> 20s -> 20s) and log only once.
  mode = "fail-transient";
  scheduled[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduled[1].delayMs, 5_000);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].isTransient, true);

  scheduled[1].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduled[2].delayMs, 10_000);
  assert.equal(errors.length, 1, "identical consecutive errors must be deduplicated");

  scheduled[2].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduled[3].delayMs, 20_000);

  scheduled[3].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduled[4].delayMs, 20_000, "backoff must cap at maxBackoffMs");

  // Distinct plain-object errors do not collide in errorSignature deduplication.
  mode = "fail-obj-a";
  scheduled[4].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(errors.length, 2);
  assert.equal(errors[1].isTransient, true);

  mode = "fail-obj-b";
  scheduled[5].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(errors.length, 3);
  assert.equal(errors[2].isTransient, false);

  // A non-transient Error logs once with isTransient=false.
  mode = "fail-other";
  scheduled[6].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(errors.length, 4);
  assert.equal(errors[3].isTransient, false);

  // Recovery resets delay back to base 5s and clears deduplication state.
  mode = "ok";
  scheduled[7].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduled[8].delayMs, 5_000);

  // Stopping cancels the pending timer.
  stop();
  assert.equal(scheduled[8].cancelled, true);
});

test("stop() while run() is in-flight suppresses rescheduling and post-stop onError", async () => {
  const scheduled: Array<unknown> = [];
  const errors: Array<unknown> = [];
  let rejectInFlight!: (err: Error) => void;

  const stop = startPollLoop({
    intervalMs: 5_000,
    async run() {
      await new Promise<void>((_, reject) => {
        rejectInFlight = reject;
      });
    },
    onError(error) {
      errors.push(error);
    },
    schedule(fn, delayMs) {
      const entry = { fn, delayMs };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    },
    cancel() {},
  });

  stop();
  rejectInFlight(new Error("Transport closed"));
  await new Promise((r) => setImmediate(r));

  assert.equal(scheduled.length, 0, "must not reschedule after stop()");
  assert.equal(errors.length, 0, "must not invoke onError after stop()");
});

test("isTransientTransportError classifies connection/timeout errors accurately", () => {
  const connErr = new Error("No response to plugin.rpc.invoke.request after 60000ms");
  connErr.name = "DaemonConnectionError";
  assert.equal(isTransientTransportError(connErr), true);
  assert.equal(isTransientTransportError({ code: "DAEMON_REQUEST_TIMEOUT" }), true);
  assert.equal(isTransientTransportError(new Error("Invalid JSON")), false);
});

test("listArchivedWorkspaces coalesces concurrent calls, caches unchanged/0-byte/malformed files, and handles invalidation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "reopen-archived-test-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  try {
    await mkdir(join(dir, "projects"), { recursive: true });
    await mkdir(join(dir, "agents", "dir-a"), { recursive: true });
    await writeFile(
      join(dir, "projects", "workspaces.json"),
      JSON.stringify([
        {
          workspaceId: "wks_1",
          cwd: "/tmp/proj-a",
          title: "Project A",
          archivedAt: "2026-12-16T10:00:00.000Z",
        },
        {
          workspaceId: "wks_active",
          cwd: "/tmp/proj-b",
          title: "Active",
        },
      ]),
    );
    await writeFile(
      join(dir, "agents", "dir-a", "a1.json"),
      JSON.stringify({
        id: "agent-1",
        workspaceId: "wks_1",
        archivedAt: "2026-12-16T10:00:00.000Z",
        updatedAt: "2026-12-16T10:00:00.000Z",
        provider: "claude",
      }),
    );
    // Corrupt and 0-byte files must not break the scan or defeat cache reuse.
    await writeFile(join(dir, "agents", "dir-a", "corrupt.json"), "{not-json");
    await writeFile(join(dir, "agents", "dir-a", "empty.json"), "");

    // Concurrent calls share the exact same in-flight promise.
    const p1 = listArchivedWorkspaces();
    const p2 = listArchivedWorkspaces();
    assert.strictEqual(p1, p2);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.length, 1);
    assert.equal(r1[0].workspaceId, "wks_1");
    assert.equal(r1[0].agentId, "agent-1");
    assert.deepEqual(r1, r2);

    // Second sequential call with unchanged mtimes returns the cached result reference.
    const r3 = await listArchivedWorkspaces();
    assert.strictEqual(r3, r1);

    // Invalidation while a scan is in flight detaches the stale scan and prevents clobbering.
    const staleScan = listArchivedWorkspaces();
    invalidateArchiveCache(dir);
    const freshScan = listArchivedWorkspaces();
    assert.notStrictEqual(freshScan, staleScan);
    await Promise.all([staleScan, freshScan]);

    // Adding a newer archived agent file updates the result.
    await new Promise((r) => setTimeout(r, 20));
    await writeFile(
      join(dir, "agents", "dir-a", "a2.json"),
      JSON.stringify({
        id: "agent-2",
        workspaceId: "wks_1",
        archivedAt: "2026-12-16T11:00:00.000Z",
        updatedAt: "2026-12-16T11:00:00.000Z",
        provider: "codex",
      }),
    );
    const r4 = await listArchivedWorkspaces();
    assert.equal(r4[0].agentId, "agent-2");
    assert.equal(r4[0].agentProvider, "codex");

    // Transitioning workspaces.json to empty archives returns [].
    await new Promise((r) => setTimeout(r, 20));
    await writeFile(
      join(dir, "projects", "workspaces.json"),
      JSON.stringify([{ workspaceId: "wks_active", cwd: "/tmp/proj-b", title: "Active" }]),
    );
    assert.deepEqual(await listArchivedWorkspaces(), []);

    // Missing workspaces.json returns [] cleanly.
    await unlink(join(dir, "projects", "workspaces.json"));
    assert.deepEqual(await listArchivedWorkspaces(), []);
  } finally {
    invalidateArchiveCache(dir);
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
});
