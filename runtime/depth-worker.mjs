import { parentPort } from "node:worker_threads";
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web";

if (ort.env?.wasm) {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
}
if (ort.env) {
  ort.env.logLevel = "error";
}

let cachedModelPath = null;
let cachedSession = null;

async function getSession(modelPath) {
  if (cachedSession && cachedModelPath === modelPath) return cachedSession;
  const bytes = new Uint8Array(readFileSync(modelPath));
  cachedSession = await ort.InferenceSession.create(bytes, {
    executionProviders: ["wasm"],
  });
  cachedModelPath = modelPath;
  return cachedSession;
}

parentPort?.on("message", async (msg) => {
  const { id, modelPath, tensorBuffer, inputSize } = msg;
  try {
    const session = await getSession(modelPath);
    const tensorData = new Float32Array(tensorBuffer);
    const inputName = session.inputNames[0] ?? "pixel_values";
    const outputName = session.outputNames[0] ?? "predicted_depth";
    const feed = {
      [inputName]: new ort.Tensor("float32", tensorData, [1, 3, inputSize, inputSize]),
    };
    const results = await session.run(feed);
    const out = results[outputName] ?? Object.values(results)[0];
    if (!out?.data || !out.dims?.length) {
      parentPort?.postMessage({ id, ok: false, error: "Empty ONNX depth output tensor." });
      return;
    }
    const height = out.dims[out.dims.length - 2] ?? 0;
    const width = out.dims[out.dims.length - 1] ?? 0;
    if (width <= 0 || height <= 0 || out.data.length < width * height) {
      parentPort?.postMessage({ id, ok: false, error: "Invalid ONNX depth output shape." });
      return;
    }
    const values = out.data instanceof Float32Array
      ? out.data.slice(0, width * height)
      : Float32Array.from(out.data.slice(0, width * height));
    parentPort?.postMessage(
      { id, ok: true, width, height, valuesBuffer: values.buffer },
      [values.buffer],
    );
  } catch (error) {
    parentPort?.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
