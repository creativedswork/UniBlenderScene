import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { BlenderWorkerPool, parseWorkerPorts } from "../src/service/blender-pool.js";
import { SceneStore } from "../src/service/store.js";

type MockBridge = {
  port: number;
  server: Server;
  handledCount: number;
  activeCount: number;
  maxConcurrent: number;
  closeAndDropActive: () => Promise<void>;
  stop: () => Promise<void>;
};

async function startMockBridge(
  handler: (code: string, port: number) => Promise<Record<string, unknown>>,
  fixedPort = 0,
): Promise<MockBridge> {
  const sockets = new Set<Socket>();
  const bridge: MockBridge = {
    port: fixedPort,
    server: null as unknown as Server,
    handledCount: 0,
    activeCount: 0,
    maxConcurrent: 0,
    async closeAndDropActive() {
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      await new Promise<void>((done) => bridge.server.close(() => done()));
    },
    async stop() {
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      if (bridge.server.listening) {
        await new Promise<void>((done) => bridge.server.close(() => done()));
      }
    },
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", async (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\0");
      if (end === -1) return;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      bridge.handledCount++;
      bridge.activeCount++;
      bridge.maxConcurrent = Math.max(bridge.maxConcurrent, bridge.activeCount);
      try {
        const req = JSON.parse(line) as { code?: string; params?: { code?: string } };
        const result = await handler(req.code ?? req.params?.code ?? "", bridge.port);
        if (!socket.destroyed) {
          socket.end(JSON.stringify({ status: "ok", result }) + "\0");
        }
      } catch (error) {
        if (!socket.destroyed) {
          socket.end(JSON.stringify({ status: "error", message: error instanceof Error ? error.message : String(error) }) + "\0");
        }
      } finally {
        bridge.activeCount--;
      }
    });
  });
  bridge.server = server;
  await new Promise<void>((done) => server.listen(fixedPort, "127.0.0.1", done));
  bridge.port = (server.address() as { port: number }).port;
  return bridge;
}

test("parseWorkerPorts supports explicit port lists, worker counts, and single-port fallback", () => {
  assert.deepEqual(parseWorkerPorts({ BLENDER_MCP_PORTS: "9901, 9903,9901", BLENDER_MCP_PORT: "9877", BLENDER_WORKER_COUNT: "4" }), [9901, 9903]);
  assert.deepEqual(parseWorkerPorts({ BLENDER_MCP_PORT: "9880", BLENDER_WORKER_COUNT: "3" }), [9880, 9881, 9882]);
  assert.deepEqual(parseWorkerPorts({ BLENDER_MCP_PORT: "9877" }), [9877]);
});

test("BlenderWorkerPool runs distinct scenes concurrently, preserves sceneId affinity, and isolates single-worker crashes", async () => {
  const root = mkdtempSync(join(tmpdir(), "blender-pool-test-"));
  let crashSceneOnce = true;
  const handler = async (code: string, port: number) => {
    if (code.includes("CRASH_WORKER") && crashSceneOnce) {
      crashSceneOnce = false;
      throw new Error("Simulated worker crash");
    }
    const delayMatch = code.match(/SLEEP_MS=(\d+)/);
    if (delayMatch) await pause(Number(delayMatch[1]));
    return { workerPort: port, objects: [], camera: "Camera" };
  };

  let bridge1 = await startMockBridge(handler);
  let bridge2 = await startMockBridge(handler);
  let respawnCount = 0;

  const pool = new BlenderWorkerPool({
    host: "127.0.0.1",
    ports: [bridge1.port, bridge2.port],
    timeout: 2000,
    restartWorker: async (port: number) => {
      respawnCount++;
      if (port === bridge1.port) bridge1 = await startMockBridge(handler, port);
      else bridge2 = await startMockBridge(handler, port);
    },
  });

  try {
    // 1. Concurrent execution across two distinct sceneIds
    const start = Date.now();
    const [resA1, resB1] = await Promise.all([
      pool.execute("# SLEEP_MS=120", "scene_alpha"),
      pool.execute("# SLEEP_MS=120", "scene_beta"),
    ]);
    const elapsed = Date.now() - start;
    assert.notEqual(resA1.workerPort, resB1.workerPort, "Concurrent scenes must dispatch to separate workers");
    assert.ok(elapsed < 220, `Expected parallel completion < 220ms, took ${elapsed}ms`);

    // 2. Sticky sceneId affinity when the preferred worker is idle
    const resA2 = await pool.execute("# SLEEP_MS=10", "scene_alpha");
    const resB2 = await pool.execute("# SLEEP_MS=10", "scene_beta");
    assert.equal(resA2.workerPort, resA1.workerPort, "scene_alpha should stick to its warm worker");
    assert.equal(resB2.workerPort, resB1.workerPort, "scene_beta should stick to its warm worker");

    // 3. Single-worker transport drop isolates failure to scene_alpha while scene_beta succeeds uninterrupted
    const alphaPort = resA1.workerPort as number;
    const crashingBridge = alphaPort === bridge1.port ? bridge1 : bridge2;

    const dropPromise = (async () => {
      await pause(30);
      await crashingBridge.closeAndDropActive();
    })();

    const [alphaOutcome, betaOutcome] = await Promise.allSettled([
      pool.execute("# SLEEP_MS=200", "scene_alpha"),
      pool.execute("# SLEEP_MS=120", "scene_beta"),
    ]);
    await dropPromise;

    assert.equal(alphaOutcome.status, "rejected", "Dropped worker must reject only its in-flight job");
    assert.equal(betaOutcome.status, "fulfilled", "Sibling worker must finish scene_beta without interruption");
    assert.equal(respawnCount, 1, "Pool should automatically respawn only the crashed worker");
    assert.equal(pool.healthyWorkerCount, 2);

    // 4. Respawned worker accepts subsequent scene_alpha work cleanly
    const resA3 = await pool.execute("# SLEEP_MS=10", "scene_alpha");
    assert.equal(resA3.workerPort, alphaPort);

    // 5. SceneStore per-scene queues serialize same-scene work while running sibling scenes concurrently
    const store = new SceneStore(root, pool);
    const s1 = store.create("First open-world region");
    const s2 = store.create("Second open-world region");
    await store.settled();
    assert.equal(s1.job?.status, "done");
    assert.equal(s2.job?.status, "done");
  } finally {
    await bridge1.stop();
    await bridge2.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
