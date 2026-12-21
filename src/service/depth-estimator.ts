import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { PNG } from "pngjs";
import { resampleDepthMap, type DepthMap } from "./depth-comparison.js";

export interface DepthEstimator {
  readonly name: string;
  isReadyLocally?(): boolean;
  estimate(imagePath: string): Promise<DepthMap | null>;
}

type CachedDepthPayload = {
  version: 1;
  estimator: string;
  sourceSha256: string;
  width: number;
  height: number;
  values: number[];
};

const MAX_CACHE_EDGE = 320;
const DAV2_INPUT_SIZE = 518;
const IMAGENET_MEAN: readonly [number, number, number] = [0.485, 0.456, 0.406];
const IMAGENET_STD: readonly [number, number, number] = [0.229, 0.224, 0.225];

const DEPTH_MODEL_PRESETS: Record<string, { modelId: string; modelFile: string }> = {
  small: {
    modelId: "onnx-community/depth-anything-v2-small",
    modelFile: "onnx/model_quantized.onnx",
  },
  base: {
    modelId: "onnx-community/depth-anything-v2-base",
    modelFile: "onnx/model_quantized.onnx",
  },
  metric_outdoor: {
    modelId: "onnx-community/depth-anything-v2-metric-outdoor-small",
    modelFile: "onnx/model_quantized.onnx",
  },
  metric_indoor: {
    modelId: "onnx-community/depth-anything-v2-metric-indoor-small",
    modelFile: "onnx/model_quantized.onnx",
  },
};

function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function compactDepthForCache(
  map: DepthMap,
  targetAspect?: { width: number; height: number },
): { width: number; height: number; values: number[] } {
  const refW = targetAspect?.width ?? map.width;
  const refH = targetAspect?.height ?? map.height;
  const maxDim = Math.max(refW, refH, 1);
  const scale = Math.min(1, MAX_CACHE_EDGE / maxDim);
  const width = Math.max(16, Math.round(refW * scale));
  const height = Math.max(16, Math.round(refH * scale));
  const resampled = resampleDepthMap(map, width, height);
  const values = new Array<number>(resampled.length);
  for (let i = 0; i < resampled.length; i++) {
    values[i] = Number(resampled[i]!.toFixed(5));
  }
  return { width, height, values };
}

export function preprocessPngForDepthAnything(pngBytes: Buffer, inputSize = DAV2_INPUT_SIZE): {
  tensorData: Float32Array;
  sourceWidth: number;
  sourceHeight: number;
} {
  const png = PNG.sync.read(pngBytes);
  const sw = png.width;
  const sh = png.height;
  const plane = inputSize * inputSize;
  const out = new Float32Array(3 * plane);

  for (let y = 0; y < inputSize; y++) {
    const sy = ((y + 0.5) / inputSize) * sh - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(sh - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let x = 0; x < inputSize; x++) {
      const sx = ((x + 0.5) / inputSize) * sw - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(sw - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));

      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const dst = y * inputSize + x;

      for (let c = 0; c < 3; c++) {
        const top = png.data[i00 + c]! + (png.data[i10 + c]! - png.data[i00 + c]!) * fx;
        const bot = png.data[i01 + c]! + (png.data[i11 + c]! - png.data[i01 + c]!) * fx;
        const val = (top + (bot - top) * fy) / 255;
        out[c * plane + dst] = (val - IMAGENET_MEAN[c]!) / IMAGENET_STD[c]!;
      }
    }
  }
  return { tensorData: out, sourceWidth: sw, sourceHeight: sh };
}

export async function estimateReferenceDepthCached(
  estimator: DepthEstimator,
  imagePath: string,
  cachePath: string,
): Promise<DepthMap | null> {
  if (!existsSync(imagePath)) return null;
  let sourceSha256: string;
  let sourceAspect: { width: number; height: number } | undefined;
  try {
    const raw = readFileSync(imagePath);
    sourceSha256 = createHash("sha256").update(raw).digest("hex");
    try {
      const png = PNG.sync.read(raw);
      sourceAspect = { width: png.width, height: png.height };
    } catch {
      sourceAspect = undefined;
    }
  } catch {
    return null;
  }

  if (existsSync(cachePath)) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, "utf8")) as CachedDepthPayload;
      if (
        cached.version === 1 &&
        cached.estimator === estimator.name &&
        cached.sourceSha256 === sourceSha256 &&
        cached.width > 0 &&
        cached.height > 0 &&
        Array.isArray(cached.values) &&
        cached.values.length === cached.width * cached.height
      ) {
        return {
          width: cached.width,
          height: cached.height,
          values: Float32Array.from(cached.values),
        };
      }
    } catch {
      // Ignore corrupt cache and recompute.
    }
  }

  const estimated = await estimator.estimate(imagePath);
  if (!estimated || estimated.width <= 0 || estimated.height <= 0 || estimated.values.length !== estimated.width * estimated.height) {
    return null;
  }

  try {
    const compact = compactDepthForCache(estimated, sourceAspect);
    const payload: CachedDepthPayload = {
      version: 1,
      estimator: estimator.name,
      sourceSha256,
      width: compact.width,
      height: compact.height,
      values: compact.values,
    };
    mkdirSync(dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload), "utf8");
    renameSync(tmp, cachePath);
    return {
      width: compact.width,
      height: compact.height,
      values: Float32Array.from(compact.values),
    };
  } catch {
    return estimated;
  }
}

async function downloadModelFile(urls: string[], targetPath: string): Promise<boolean> {
  mkdirSync(dirname(targetPath), { recursive: true });
  for (const url of urls) {
    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) continue;
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length < 1_000_000) continue;
      const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, buf);
      renameSync(tmp, targetPath);
      return true;
    } catch {
      // Try next mirror URL.
    }
  }
  return false;
}

type WorkerResponse =
  | { id: number; ok: true; width: number; height: number; valuesBuffer: ArrayBuffer }
  | { id: number; ok: false; error: string };

export class OnnxDepthAnythingEstimator implements DepthEstimator {
  readonly modelId: string;
  readonly modelFile: string;
  readonly name: string;
  private modelReadyPromise: Promise<string | null> | null = null;
  private worker: Worker | null = null;
  private nextRequestId = 1;
  private pending = new Map<number, { resolve: (res: WorkerResponse) => void; reject: (err: Error) => void }>();
  private lastError: string | null = null;

  constructor(options: { modelId?: string; modelFile?: string; preset?: string } = {}) {
    const presetKey = (options.preset ?? process.env.UNIBLENDER_DEPTH_PRESET ?? "").trim().toLowerCase();
    const preset = DEPTH_MODEL_PRESETS[presetKey] ?? DEPTH_MODEL_PRESETS.small!;
    this.modelId = options.modelId ?? process.env.UNIBLENDER_DEPTH_MODEL ?? preset.modelId;
    this.modelFile = options.modelFile ?? process.env.UNIBLENDER_DEPTH_MODEL_FILE ?? preset.modelFile;
    this.name = `depth-anything-v2-onnx:${this.modelId}:${this.modelFile}`;
  }

  get error(): string | null {
    return this.lastError;
  }

  isReadyLocally(): boolean {
    if (process.env.UNIBLENDER_DEPTH_DISABLED === "1" || process.env.UNIBLENDER_DEPTH_DISABLED === "true") {
      return false;
    }
    return existsSync(this.resolveModelCachePath());
  }

  private resolveModelCachePath(): string {
    if (process.env.UNIBLENDER_DEPTH_MODEL_PATH?.trim()) {
      return process.env.UNIBLENDER_DEPTH_MODEL_PATH.trim();
    }
    const cacheDir =
      process.env.UNIBLENDER_DEPTH_CACHE_DIR ??
      join(homedir(), ".cache", "uni-blender-scene", "models");
    const safeRepo = this.modelId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const safeFile = this.modelFile.replace(/[^a-zA-Z0-9._-]/g, "_");
    return join(cacheDir, `${safeRepo}__${safeFile}`);
  }

  private modelDownloadUrls(): string[] {
    const customEndpoint = process.env.HF_ENDPOINT?.trim().replace(/\/+$/, "");
    const hosts = customEndpoint
      ? [customEndpoint]
      : ["https://huggingface.co", "https://hf-mirror.com"];
    return hosts.map((host) => `${host}/${this.modelId}/resolve/main/${this.modelFile}`);
  }

  private async ensureModelPath(): Promise<string | null> {
    if (process.env.UNIBLENDER_DEPTH_DISABLED === "1" || process.env.UNIBLENDER_DEPTH_DISABLED === "true") {
      return null;
    }
    if (!this.modelReadyPromise) {
      this.modelReadyPromise = (async () => {
        try {
          const modelPath = this.resolveModelCachePath();
          if (!existsSync(modelPath)) {
            if (process.env.UNIBLENDER_DEPTH_OFFLINE === "1" || process.env.UNIBLENDER_DEPTH_OFFLINE === "true") {
              this.lastError = `Depth model not found in offline cache: ${modelPath}`;
              return null;
            }
            const ok = await downloadModelFile(this.modelDownloadUrls(), modelPath);
            if (!ok) {
              this.lastError = `Failed to download Depth Anything V2 ONNX weights to ${modelPath}`;
              return null;
            }
          }
          return modelPath;
        } catch (error) {
          this.lastError = error instanceof Error ? error.message : String(error);
          this.modelReadyPromise = null;
          return null;
        }
      })();
    }
    return this.modelReadyPromise;
  }

  private getWorker(): Worker {
    if (this.worker) return this.worker;
    const workerUrl = new URL("../../runtime/depth-worker.mjs", import.meta.url);
    const worker = new Worker(workerUrl);
    worker.unref();
    worker.on("message", (msg: WorkerResponse) => {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      entry.resolve(msg);
    });
    const failAll = (reason: string) => {
      this.worker = null;
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        entry.reject(new Error(reason));
      }
    };
    worker.on("error", (err) => failAll(err.message));
    worker.on("exit", (code) => {
      if (this.worker === worker) failAll(`Depth worker exited with code ${code}`);
    });
    this.worker = worker;
    return worker;
  }

  async estimate(imagePath: string): Promise<DepthMap | null> {
    if (!existsSync(imagePath)) return null;
    const modelPath = await this.ensureModelPath();
    if (!modelPath) return null;
    try {
      const pngBytes = readFileSync(imagePath);
      const { tensorData } = preprocessPngForDepthAnything(pngBytes, DAV2_INPUT_SIZE);
      const worker = this.getWorker();
      const id = this.nextRequestId++;
      const response = await new Promise<WorkerResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error("Depth estimation worker timed out."));
        }, 60_000);
        timer.unref();
        this.pending.set(id, {
          resolve: (res) => {
            clearTimeout(timer);
            resolve(res);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        const buffer = tensorData.buffer as ArrayBuffer;
        worker.postMessage(
          { id, modelPath, tensorBuffer: buffer, inputSize: DAV2_INPUT_SIZE },
          [buffer],
        );
      });
      if (!response.ok) {
        this.lastError = response.error;
        return null;
      }
      this.lastError = null;
      return {
        width: response.width,
        height: response.height,
        values: new Float32Array(response.valuesBuffer),
      };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return null;
    }
  }
}

let sharedEstimator: DepthEstimator | undefined;

export function defaultDepthEstimator(): DepthEstimator {
  sharedEstimator ??= new OnnxDepthAnythingEstimator();
  return sharedEstimator;
}
