import { BlenderClient } from "./blender.js";

export interface BlenderExecutor {
  execute(code: string, sceneId?: string): Promise<Record<string, unknown>>;
}

export interface BlenderWorkerClient {
  execute(code: string): Promise<Record<string, unknown>>;
}

export interface BlenderWorkerPoolOptions {
  host?: string;
  ports?: number[];
  timeout?: number;
  clientFactory?: (port: number, host: string, timeout: number) => BlenderWorkerClient;
  restartWorker?: (port: number, index: number) => Promise<void>;
}

type WorkerSlot = {
  index: number;
  port: number;
  client: BlenderWorkerClient;
  busy: boolean;
  dead: boolean;
  lastSceneId?: string;
  consecutiveFailures: number;
};

type QueuedTask = {
  code: string;
  sceneId?: string;
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: unknown) => void;
};

export function parseWorkerPorts(env: NodeJS.ProcessEnv = process.env): number[] {
  const explicit = env.BLENDER_MCP_PORTS?.split(",").map((part) => Number(part.trim()))
    .filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535);
  if (explicit?.length) {
    return [...new Set(explicit)].slice(0, 8);
  }
  const basePort = Number(env.BLENDER_MCP_PORT ?? "9877");
  const rawCount = Number(env.BLENDER_WORKER_COUNT ?? "1");
  const count = Number.isFinite(rawCount) ? Math.min(8, Math.max(1, Math.trunc(rawCount))) : 1;
  return Array.from({ length: count }, (_, index) => basePort + index);
}

export function isBlenderTransportError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (code && ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH"].includes(code)) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /Blender operation timed out|Blender disconnected before returning|ECONNREFUSED|ECONNRESET|socket hang up/i.test(message);
}

export class BlenderWorkerPool implements BlenderExecutor {
  readonly ports: readonly number[];
  private readonly host: string;
  private readonly timeout: number;
  private readonly clientFactory: (port: number, host: string, timeout: number) => BlenderWorkerClient;
  private readonly restartWorker?: (port: number, index: number) => Promise<void>;
  private readonly workers: WorkerSlot[];
  private readonly waiters: QueuedTask[] = [];

  constructor(options: BlenderWorkerPoolOptions = {}) {
    this.host = options.host ?? process.env.BLENDER_MCP_HOST ?? "127.0.0.1";
    this.timeout = options.timeout ?? Number(process.env.BLENDER_TIMEOUT_MS ?? "300000");
    const ports = options.ports?.length ? [...new Set(options.ports)].slice(0, 8) : parseWorkerPorts();
    if (!ports.length || ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error("BlenderWorkerPool requires 1-8 valid TCP ports.");
    }
    this.ports = ports;
    this.clientFactory = options.clientFactory ?? ((port, host, timeout) => new BlenderClient(host, port, timeout));
    this.restartWorker = options.restartWorker;
    this.workers = ports.map((port, index) => ({
      index,
      port,
      client: this.clientFactory(port, this.host, this.timeout),
      busy: false,
      dead: false,
      consecutiveFailures: 0,
    }));
  }

  get size(): number {
    return this.workers.length;
  }

  get healthyWorkerCount(): number {
    return this.workers.filter((worker) => !worker.dead).length;
  }

  workerAffinities(): { port: number; lastSceneId?: string; busy: boolean; dead: boolean }[] {
    return this.workers.map(({ port, lastSceneId, busy, dead }) => ({ port, lastSceneId, busy, dead }));
  }

  execute(code: string, sceneId?: string): Promise<Record<string, unknown>> {
    if (this.healthyWorkerCount === 0) {
      return Promise.reject(new Error("All Blender workers are unavailable. Restart the dedicated bridge and service."));
    }
    const worker = this.selectIdleWorker(sceneId);
    if (worker) {
      return this.runOnWorker(worker, code, sceneId);
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.waiters.push({ code, sceneId, resolve, reject });
    });
  }

  private selectIdleWorker(sceneId?: string): WorkerSlot | undefined {
    const idle = this.workers.filter((worker) => !worker.busy && !worker.dead);
    if (!idle.length) return undefined;
    if (sceneId) {
      const affine = idle.find((worker) => worker.lastSceneId === sceneId);
      if (affine) return affine;
    }
    return idle.find((worker) => worker.lastSceneId === undefined) ?? idle[0];
  }

  private dequeueNextForWorker(worker: WorkerSlot): QueuedTask | undefined {
    if (!this.waiters.length || worker.dead) return undefined;
    if (worker.lastSceneId) {
      const affineIndex = this.waiters.findIndex((task) => task.sceneId === worker.lastSceneId);
      if (affineIndex >= 0) {
        return this.waiters.splice(affineIndex, 1)[0];
      }
    }
    return this.waiters.shift();
  }

  private drainWaitersIfAllDead(): void {
    if (this.healthyWorkerCount > 0) return;
    while (this.waiters.length) {
      const waiter = this.waiters.shift()!;
      waiter.reject(new Error("All Blender workers failed recovery. Restart the dedicated bridge and service."));
    }
  }

  private async runOnWorker(worker: WorkerSlot, code: string, sceneId?: string): Promise<Record<string, unknown>> {
    worker.busy = true;
    try {
      const output = await worker.client.execute(code);
      worker.consecutiveFailures = 0;
      if (sceneId) worker.lastSceneId = sceneId;
      return output;
    } catch (error) {
      if (isBlenderTransportError(error)) {
        worker.consecutiveFailures++;
        worker.lastSceneId = undefined;
        if (this.restartWorker) {
          try {
            await this.restartWorker(worker.port, worker.index);
            worker.client = this.clientFactory(worker.port, this.host, this.timeout);
            worker.consecutiveFailures = 0;
          } catch {
            worker.dead = true;
          }
        } else {
          worker.client = this.clientFactory(worker.port, this.host, this.timeout);
        }
      } else {
        worker.consecutiveFailures = 0;
        if (sceneId) worker.lastSceneId = sceneId;
      }
      throw error;
    } finally {
      worker.busy = false;
      this.drainWaitersIfAllDead();
      const next = this.dequeueNextForWorker(worker);
      if (next) {
        void this.runOnWorker(worker, next.code, next.sceneId).then(next.resolve, next.reject);
      }
    }
  }
}
