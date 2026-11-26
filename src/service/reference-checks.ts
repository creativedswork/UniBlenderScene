import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { PNG } from "pngjs";
import type { ImageBox, SceneNode } from "./store.js";

export type ImagePoint = [number, number];
export type ReferenceConsistency = "strict_euclidean" | "primary_anchored";
type CheckTarget = { id: string; reference: string; nodeId: string; tolerance: number };
export type ReferenceCheck = CheckTarget & (
  | { kind: "point"; landmarkId: string; target: ImagePoint }
  | { kind: "edge"; side: "left" | "right"; target: ImagePoint[] }
  | { kind: "box"; targetBox: ImageBox; objectName?: string }
  | { kind: "silhouette"; targetPolygon: ImagePoint[]; objectName?: string }
);
type Sample = { point: ImagePoint; objectName: string };
export type ReferenceCapture = {
  id: string;
  camera?: string;
  samples: (Sample | null)[];
  actualBox?: ImageBox;
  iou?: number;
  actualPixels?: number;
  targetPixels?: number;
  objectNames?: string[];
  reason?: string;
};
export type ReferenceMeasurement = CheckTarget & {
  kind: ReferenceCheck["kind"];
  camera?: string;
  target: ImagePoint[];
  samples: (Sample | null)[];
  targetBox?: ImageBox;
  targetPolygon?: ImagePoint[];
  actualBox?: ImageBox;
  iou?: number;
  objectName?: string;
  objectNames?: string[];
  status: "passed" | "failed" | "unmeasurable";
  maxError?: number;
  reason?: string;
};
type View = { reference: string; image: string; render: string; camera?: string; alignedReferencePng?: string };

function isValidBox(box: unknown): box is ImageBox {
  return Array.isArray(box) && box.length === 4 &&
    box.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1) &&
    box[0] < box[2] && box[1] < box[3];
}

function isValidPolygon(poly: unknown): poly is ImagePoint[] {
  if (!Array.isArray(poly) || poly.length < 4 || poly.length > 32) return false;
  for (const pt of poly) {
    if (!Array.isArray(pt) || pt.length !== 2 ||
        typeof pt[0] !== "number" || typeof pt[1] !== "number" ||
        !Number.isFinite(pt[0]) || !Number.isFinite(pt[1]) ||
        pt[0] < 0 || pt[0] > 1 || pt[1] < 0 || pt[1] > 1) {
      return false;
    }
  }
  let signedArea2 = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i]!;
    const [x1, y1] = poly[(i + 1) % poly.length]!;
    signedArea2 += x0 * y1 - x1 * y0;
  }
  return Math.abs(signedArea2) * 0.5 >= 0.0005;
}

export function applyConsistencyTolerances(
  checks: ReferenceCheck[],
  consistency?: ReferenceConsistency,
): ReferenceCheck[] {
  return checks.map((check) => {
    const copy = structuredClone(check);
    if (consistency === "primary_anchored" && copy.reference !== "reference") {
      copy.tolerance = Math.min(1, Number((copy.tolerance * 1.5).toFixed(6)));
    }
    return copy;
  });
}

const points = (check: ReferenceCheck): ImagePoint[] =>
  check.kind === "point" ? [check.target] : check.kind === "edge" ? check.target : [];

export function freezeReferenceChecks(
  frozen: ReferenceCheck[], proposed: ReferenceCheck[], references: string[], graph: SceneNode[],
): ReferenceCheck[] {
  const checks = new Map(frozen.map(check => [check.id, check]));
  const ids = new Set<string>();
  for (const check of proposed) {
    if (ids.has(check.id)) throw new Error("Reference check IDs must be unique.");
    ids.add(check.id);
    const existing = checks.get(check.id);
    if (existing && !isDeepStrictEqual(existing, check)) {
      throw new Error(`Frozen reference check ${check.id} cannot change during a refinement.`);
    }
    checks.set(check.id, check);
  }
  const checksToValidate = [...checks.values()];
  if (checksToValidate.length > 48) throw new Error("Use at most 48 reference checks.");
  const nodeIds = new Set(graph.map(node => node.id));
  for (const check of checksToValidate) {
    if (!check.id.trim() || !references.includes(check.reference) || !nodeIds.has(check.nodeId) ||
        !(check.tolerance > 0 && check.tolerance <= 1)) {
      throw new Error(`Reference check ${check.id} needs a paired reference, graph node, tolerance and normalized image coordinates.`);
    }
    if (check.kind === "silhouette") {
      if (!isValidPolygon(check.targetPolygon)) {
        throw new Error(`Reference silhouette ${check.id} needs a valid normalized targetPolygon with 4-32 vertices in [0, 1] and nonzero area.`);
      }
      if (check.objectName !== undefined && !check.objectName.trim()) {
        throw new Error(`Reference silhouette ${check.id} objectName cannot be empty when provided.`);
      }
      continue;
    }
    if (check.kind === "box") {
      if (!isValidBox(check.targetBox)) {
        throw new Error(`Reference box ${check.id} needs a valid normalized targetBox [left, top, right, bottom] with left < right and top < bottom.`);
      }
      if (check.objectName !== undefined && !check.objectName.trim()) {
        throw new Error(`Reference box ${check.id} objectName cannot be empty when provided.`);
      }
      continue;
    }
    const target = points(check);
    if (target.some(point => point.length !== 2 || point.some(value => !Number.isFinite(value) || value < 0 || value > 1))) {
      throw new Error(`Reference check ${check.id} needs a paired reference, graph node, tolerance and normalized image coordinates.`);
    }
    if (check.kind === "edge" && (target.length < 2 || target.length > 16 ||
        target.some((point, index) => point[1] <= 0 || point[1] >= 1 || index > 0 && point[1] <= target[index - 1]![1]))) {
      throw new Error(`Reference edge ${check.id} needs 2-16 samples with strictly increasing interior y coordinates.`);
    }
    if (check.kind === "point" && !check.landmarkId.trim()) throw new Error(`Reference point ${check.id} needs a landmarkId.`);
  }
  return checksToValidate;
}

export function referenceChecksCode(checks: ReferenceCheck[], views: View[], graph: SceneNode[], checkpoint: string): string {
  if (!checks.length) return "";
  const runtime = readFileSync(new URL("../../runtime/blender/reference_checks.py", import.meta.url), "utf8");
  const request = JSON.stringify({ checks, views, graph, checkpoint });
  return `
import json as _reference_json, types as _reference_types
_reference_checks = _reference_types.ModuleType('scene_reference_checks')
exec(compile(${JSON.stringify(runtime)}, '<scene-reference-checks>', 'exec'), _reference_checks.__dict__)
result["referenceCaptures"] = _reference_checks.capture(_reference_json.loads(${JSON.stringify(request)}))
`;
}

export function measureReferenceChecks(checks: ReferenceCheck[], captures: ReferenceCapture[] = []): ReferenceMeasurement[] {
  return checks.map(check => {
    const capture = captures.find(item => item.id === check.id);
    if (check.kind === "silhouette") {
      const common = {
        id: check.id,
        kind: check.kind,
        reference: check.reference,
        nodeId: check.nodeId,
        tolerance: check.tolerance,
        camera: capture?.camera,
        target: [] as ImagePoint[],
        samples: [] as (Sample | null)[],
        targetPolygon: check.targetPolygon,
        ...(check.objectName ? { objectName: check.objectName } : {}),
        ...(capture?.objectNames ? { objectNames: capture.objectNames } : {}),
      };
      if (capture?.reason || typeof capture?.iou !== "number" || !Number.isFinite(capture.iou)) {
        return {
          ...common,
          status: "unmeasurable",
          reason: capture?.reason ?? "Missing visible silhouette mask pixels from the current checkpoint.",
        };
      }
      const iou = Math.max(0, Math.min(1, capture.iou));
      const maxError = Number((1 - iou).toFixed(6));
      return {
        ...common,
        ...(isValidBox(capture.actualBox) ? { actualBox: capture.actualBox } : {}),
        iou,
        status: maxError <= check.tolerance + 1e-9 ? "passed" : "failed",
        maxError,
      };
    }
    if (check.kind === "box") {
      const common = {
        id: check.id,
        kind: check.kind,
        reference: check.reference,
        nodeId: check.nodeId,
        tolerance: check.tolerance,
        camera: capture?.camera,
        target: [] as ImagePoint[],
        samples: [] as (Sample | null)[],
        targetBox: check.targetBox,
        ...(check.objectName ? { objectName: check.objectName } : {}),
        ...(capture?.objectNames ? { objectNames: capture.objectNames } : {}),
      };
      if (capture?.reason || !isValidBox(capture?.actualBox)) {
        return {
          ...common,
          status: "unmeasurable",
          reason: capture?.reason ?? "Missing visible mask pixels from the current checkpoint.",
        };
      }
      const actualBox = capture.actualBox;
      const maxError = Math.max(
        Math.abs(actualBox[0] - check.targetBox[0]),
        Math.abs(actualBox[1] - check.targetBox[1]),
        Math.abs(actualBox[2] - check.targetBox[2]),
        Math.abs(actualBox[3] - check.targetBox[3]),
      );
      return {
        ...common,
        actualBox,
        status: maxError <= check.tolerance ? "passed" : "failed",
        maxError,
      };
    }
    const target = points(check);
    const samples = capture?.samples ?? [];
    const common = { id: check.id, kind: check.kind, reference: check.reference, nodeId: check.nodeId,
      tolerance: check.tolerance, camera: capture?.camera, target, samples };
    if (capture?.reason || samples.length !== target.length || samples.some(sample => !sample)) {
      return { ...common, status: "unmeasurable", reason: capture?.reason ?? "Missing visible samples from the current checkpoint." };
    }
    const maxError = Math.max(...target.map(([x, y], index) => {
      const [actualX, actualY] = samples[index]!.point;
      return check.kind === "edge" ? Math.abs(actualX - x) : Math.hypot(actualX - x, actualY - y);
    }));
    return { ...common, status: maxError <= check.tolerance ? "passed" : "failed", maxError };
  });
}

export function referenceOverlay(bytes: Buffer, measurements: ReferenceMeasurement[], referenceBytes?: Buffer): Buffer {
  const image = PNG.sync.read(bytes);
  if (referenceBytes) {
    try {
      const ref = PNG.sync.read(referenceBytes);
      for (let row = 0; row < image.height; row++) {
        const refRow = Math.min(ref.height - 1, Math.round(row * (ref.height - 1) / Math.max(1, image.height - 1)));
        for (let col = 0; col < image.width; col++) {
          const refCol = Math.min(ref.width - 1, Math.round(col * (ref.width - 1) / Math.max(1, image.width - 1)));
          const dstIdx = (row * image.width + col) * 4;
          const srcIdx = (refRow * ref.width + refCol) * 4;
          image.data[dstIdx] = Math.round(0.45 * ref.data[srcIdx]! + 0.55 * image.data[dstIdx]!);
          image.data[dstIdx + 1] = Math.round(0.45 * ref.data[srcIdx + 1]! + 0.55 * image.data[dstIdx + 1]!);
          image.data[dstIdx + 2] = Math.round(0.45 * ref.data[srcIdx + 2]! + 0.55 * image.data[dstIdx + 2]!);
          image.data[dstIdx + 3] = 255;
        }
      }
    } catch {
      // Non-PNG fallback continues with the render image alone when reference PNG cache is absent.
    }
  }
  const pixel = ([x, y]: ImagePoint) => [
    Math.max(0, Math.min(image.width - 1, Math.round(x * (image.width - 1)))),
    Math.max(0, Math.min(image.height - 1, Math.round(y * (image.height - 1)))),
  ] as const;
  const stroke = (from: ImagePoint, to: ImagePoint, color: number[], thickness = 1) => {
    const [x, y] = pixel(from), [endX, endY] = pixel(to);
    const steps = Math.max(Math.abs(endX - x), Math.abs(endY - y), 1);
    for (let step = 0; step <= steps; step++) {
      const col = Math.round(x + (endX - x) * step / steps), row = Math.round(y + (endY - y) * step / steps);
      for (let offset = -thickness; offset <= thickness; offset++) {
        if (col + offset >= 0 && col + offset < image.width) image.data.set(color, (row * image.width + col + offset) * 4);
        if (row + offset >= 0 && row + offset < image.height) image.data.set(color, ((row + offset) * image.width + col) * 4);
      }
    }
  };
  const drawRect = ([left, top, right, bottom]: ImageBox, color: number[]) => {
    stroke([left, top], [right, top], color, 0);
    stroke([right, top], [right, bottom], color, 0);
    stroke([right, bottom], [left, bottom], color, 0);
    stroke([left, bottom], [left, top], color, 0);
  };
  const draw = (positions: (ImagePoint | null)[], color: number[]) => {
    for (const [index, point] of positions.entries()) {
      if (!point) continue;
      const previous = positions[index - 1];
      if (previous) stroke(previous, point, color);
      const [x, y] = point;
      const dx = 5 / image.width, dy = 5 / image.height;
      stroke([Math.max(0, x - dx), y], [Math.min(1, x + dx), y], color);
      stroke([x, Math.max(0, y - dy)], [x, Math.min(1, y + dy)], color);
    }
  };
  for (const measurement of measurements) {
    if (measurement.kind === "silhouette" && measurement.targetPolygon?.length) {
      if (measurement.actualBox) {
        const boxColor = measurement.status === "passed" ? [255, 176, 41, 255] : [255, 68, 68, 255];
        drawRect(measurement.actualBox, boxColor);
      }
      const poly = measurement.targetPolygon;
      for (let i = 0; i < poly.length; i++) {
        stroke(poly[i]!, poly[(i + 1) % poly.length]!, [42, 225, 255, 255], 0);
      }
      continue;
    }
    if (measurement.kind === "box" && measurement.targetBox) {
      drawRect(measurement.targetBox, [42, 225, 255, 255]);
      if (measurement.actualBox) {
        const boxColor = measurement.status === "passed" ? [255, 176, 41, 255] : [255, 68, 68, 255];
        drawRect(measurement.actualBox, boxColor);
        if (measurement.status !== "passed") {
          const tc: ImagePoint = [
            0.5 * (measurement.targetBox[0] + measurement.targetBox[2]),
            0.5 * (measurement.targetBox[1] + measurement.targetBox[3]),
          ];
          const ac: ImagePoint = [
            0.5 * (measurement.actualBox[0] + measurement.actualBox[2]),
            0.5 * (measurement.actualBox[1] + measurement.actualBox[3]),
          ];
          stroke(tc, ac, boxColor, 0);
        }
      }
      continue;
    }
    draw(measurement.target, [42, 225, 255, 255]);
    draw(measurement.samples.map(sample => sample?.point ?? null), [255, 176, 41, 255]);
  }
  return PNG.sync.write(image);
}
