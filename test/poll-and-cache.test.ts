import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startPollLoop, isTransientTransportError } from "../client/poll-loop";
import { invalidateArchiveCache, listArchivedWorkspaces } from "../server/archive-store";

test("poll loop never overlaps in-flight requests and backs off on failures", async () => {
  const scheduled: Array<{ fn: () => void; delayMs: number; cancelled: boolean }> = [];
  const errors: Array<{ error: unknown; isTransient: boolean }> = [];
  let calls = 0;
  let resolveFirst!: () => void;
  let mode: "hang" | "fail-transient" | "fail-other" | "ok" = "hang";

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

  // A different non-transient error logs once with isTransient=false.
  mode = "fail-other";
  scheduled[4].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(errors.length, 2);
  assert.equal(errors[1].isTransient, false);

  // Recovery resets delay back to base 5s and clears deduplication state.
  mode = "ok";
  scheduled[5].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduled[6].delayMs, 5_000);

  // Stopping cancels the pending timer.
  stop();
  assert.equal(scheduled[6].cancelled, true);
});

test("isTransientTransportError classifies connection/timeout errors accurately", () => {
  const connErr = new Error("No response to plugin.rpc.invoke.request after 60000ms");
  connErr.name = "DaemonConnectionError";
  assert.equal(isTransientTransportError(connErr), true);
  assert.equal(isTransientTransportError({ code: "DAEMON_REQUEST_TIMEOUT" }), true);
  assert.equal(isTransientTransportError(new Error("Invalid JSON")), false);
});

test("listArchivedWorkspaces coalesces concurrent calls, caches unchanged files, and skips malformed JSON", async () => {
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
    // Corrupt mid-write file should not break the whole scan.
    await writeFile(join(dir, "agents", "dir-a", "corrupt.json"), "{not-json");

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

    // Updating an agent file invalidates the file cache and reflects the newer agent.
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

    // Explicit invalidateArchiveCache forces a fresh result build.
    invalidateArchiveCache(dir);
    const r5 = await listArchivedWorkspaces();
    assert.notStrictEqual(r5, r4);
    assert.deepEqual(r5, r4);
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
});
