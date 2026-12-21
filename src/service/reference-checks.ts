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
export type CameraProjectionMeta = {
  isOrtho?: boolean;
  fovXRad?: number;
  fovYRad?: number;
  focalMm?: number;
  orthoWidth?: number;
  orthoHeight?: number;
  subjectDepth?: number;
};
export type AlignmentDelta = {
  du: number;
  dv: number;
  widthRatio: number;
  heightRatio: number;
  scaleRatio: number;
  edgeDeltas: [number, number, number, number];
  estShiftRightMeters?: number;
  estShiftUpMeters?: number;
  estScaleFactor: number;
  repairHint: string;
};
export type ReferenceCapture = {
  id: string;
  camera?: string;
  samples: (Sample | null)[];
  actualBox?: ImageBox;
  actualContour?: ImagePoint[];
  cameraProjection?: CameraProjectionMeta;
  pcaEigenRatios?: [number, number, number];
  iou?: number;
  actualPixels?: number;
  targetPixels?: number;
  terrainOcclusion?: number;
  lowerTerrainOcclusion?: number;
  overheadView?: boolean;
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
  actualContour?: ImagePoint[];
  cameraProjection?: CameraProjectionMeta;
  pcaEigenRatios?: [number, number, number];
  alignmentDelta?: AlignmentDelta;
  iou?: number;
  terrainOcclusion?: number;
  lowerTerrainOcclusion?: number;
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
  if (checksToValidate.length > 128) throw new Error("Use at most 128 reference checks.");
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

function polygonBounds(poly: ImagePoint[]): ImageBox | undefined {
  if (!poly.length) return undefined;
  const xs = poly.map((p) => p[0]);
  const ys = poly.map((p) => p[1]);
  const box: ImageBox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  return isValidBox(box) ? box : undefined;
}

function isValidContour(contour: unknown): contour is ImagePoint[] {
  return Array.isArray(contour) && contour.length >= 4 && contour.length <= 256 &&
    contour.every((pt) =>
      Array.isArray(pt) && pt.length === 2 &&
      typeof pt[0] === "number" && typeof pt[1] === "number" &&
      Number.isFinite(pt[0]) && Number.isFinite(pt[1]) &&
      pt[0] >= 0 && pt[0] <= 1 && pt[1] >= 0 && pt[1] <= 1,
    );
}

export function computeAlignmentDelta(
  targetBox: ImageBox,
  actualBox: ImageBox,
  projection?: CameraProjectionMeta,
): AlignmentDelta {
  const r3 = (v: number) => Number(v.toFixed(3));
  const r4 = (v: number) => Number(v.toFixed(4));
  const tw = Math.max(1e-4, targetBox[2] - targetBox[0]);
  const th = Math.max(1e-4, targetBox[3] - targetBox[1]);
  const aw = Math.max(1e-4, actualBox[2] - actualBox[0]);
  const ah = Math.max(1e-4, actualBox[3] - actualBox[1]);
  const du = r4(0.5 * (actualBox[0] + actualBox[2]) - 0.5 * (targetBox[0] + targetBox[2]));
  const dv = r4(0.5 * (actualBox[1] + actualBox[3]) - 0.5 * (targetBox[1] + targetBox[3]));
  const widthRatio = r3(aw / tw);
  const heightRatio = r3(ah / th);
  const scaleRatio = r3(Math.sqrt(widthRatio * heightRatio));
  const estScaleFactor = r3(1 / Math.max(0.1, scaleRatio));
  const edgeDeltas: [number, number, number, number] = [
    r4(actualBox[0] - targetBox[0]),
    r4(actualBox[1] - targetBox[1]),
    r4(actualBox[2] - targetBox[2]),
    r4(actualBox[3] - targetBox[3]),
  ];

  let estShiftRightMeters: number | undefined;
  let estShiftUpMeters: number | undefined;
  if (projection) {
    if (projection.isOrtho && projection.orthoWidth && projection.orthoHeight) {
      estShiftRightMeters = r3(-du * projection.orthoWidth);
      estShiftUpMeters = r3(dv * projection.orthoHeight);
    } else if (
      typeof projection.subjectDepth === "number" && projection.subjectDepth > 0.05 &&
      typeof projection.fovXRad === "number" && projection.fovXRad > 0.01 &&
      typeof projection.fovYRad === "number" && projection.fovYRad > 0.01
    ) {
      const viewW = 2 * projection.subjectDepth * Math.tan(projection.fovXRad * 0.5);
      const viewH = 2 * projection.subjectDepth * Math.tan(projection.fovYRad * 0.5);
      estShiftRightMeters = r3(-du * viewW);
      estShiftUpMeters = r3(dv * viewH);
    }
  }

  const parts: string[] = [];
  if (Math.abs(du) >= 0.015) {
    const dir = du > 0 ? "left" : "right";
    const pct = `${(Math.abs(du) * 100).toFixed(1)}%`;
    const meters = estShiftRightMeters !== undefined ? ` (~${Math.abs(estShiftRightMeters).toFixed(2)}m)` : "";
    parts.push(`shift ${dir} ${pct}${meters}`);
  }
  if (Math.abs(dv) >= 0.015) {
    const dir = dv > 0 ? "up" : "down";
    const pct = `${(Math.abs(dv) * 100).toFixed(1)}%`;
    const meters = estShiftUpMeters !== undefined ? ` (~${Math.abs(estShiftUpMeters).toFixed(2)}m)` : "";
    parts.push(`shift ${dir} ${pct}${meters}`);
  }
  const wPct = Math.round((widthRatio - 1) * 100);
  const hPct = Math.round((heightRatio - 1) * 100);
  if (Math.abs(wPct) >= 8 || Math.abs(hPct) >= 8) {
    const aspectNote = Math.abs(widthRatio - heightRatio) >= 0.14
      ? `aspect mismatch (w=${widthRatio.toFixed(2)}x, h=${heightRatio.toFixed(2)}x)`
      : `w=${widthRatio.toFixed(2)}x, h=${heightRatio.toFixed(2)}x`;
    const scaleAction = scaleRatio > 1.06
      ? `shrink ~${estScaleFactor.toFixed(2)}x or push +${Math.round((scaleRatio - 1) * 100)}% farther`
      : scaleRatio < 0.94
        ? `enlarge ~${estScaleFactor.toFixed(2)}x or pull ${Math.round((1 - scaleRatio) * 100)}% closer`
        : `reshape aspect ratio`;
    parts.push(`${aspectNote} -> ${scaleAction}`);
  }

  return {
    du,
    dv,
    widthRatio,
    heightRatio,
    scaleRatio,
    edgeDeltas,
    ...(estShiftRightMeters !== undefined ? { estShiftRightMeters } : {}),
    ...(estShiftUpMeters !== undefined ? { estShiftUpMeters } : {}),
    estScaleFactor,
    repairHint: parts.length ? parts.join("; ") : "framing closely matches target box (check silhouette details)",
  };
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
      const terrainOcc = typeof capture.terrainOcclusion === "number" && Number.isFinite(capture.terrainOcclusion)
        ? capture.terrainOcclusion
        : undefined;
      const occludedByTerrain = !capture.overheadView && terrainOcc !== undefined && terrainOcc > 0.22;
      const targetBounds = polygonBounds(check.targetPolygon);
      const validActualBox = isValidBox(capture.actualBox) ? capture.actualBox : undefined;
      const alignmentDelta = targetBounds && validActualBox
        ? computeAlignmentDelta(targetBounds, validActualBox, capture.cameraProjection)
        : undefined;
      return {
        ...common,
        ...(validActualBox ? { actualBox: validActualBox } : {}),
        ...(isValidContour(capture.actualContour) ? { actualContour: capture.actualContour } : {}),
        ...(capture.cameraProjection ? { cameraProjection: capture.cameraProjection } : {}),
        ...(Array.isArray(capture.pcaEigenRatios) && capture.pcaEigenRatios.length === 3 ? { pcaEigenRatios: capture.pcaEigenRatios } : {}),
        ...(alignmentDelta ? { alignmentDelta } : {}),
        ...(terrainOcc !== undefined ? { terrainOcclusion: terrainOcc } : {}),
        iou,
        status: !occludedByTerrain && maxError <= check.tolerance + 1e-9 ? "passed" : "failed",
        maxError,
        ...(occludedByTerrain ? {
          reason: `Terrain occlusion violation: ${(terrainOcc * 100).toFixed(1)}% of target silhouette is buried/occluded behind terrain geometry (max 22%). Lower the blocking ridge or elevate the subject foundation.`,
        } : {}),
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
      const terrainOcc = typeof capture.terrainOcclusion === "number" && Number.isFinite(capture.terrainOcclusion)
        ? capture.terrainOcclusion
        : undefined;
      const lowerOcc = typeof capture.lowerTerrainOcclusion === "number" && Number.isFinite(capture.lowerTerrainOcclusion)
        ? capture.lowerTerrainOcclusion
        : undefined;
      const targetArea = Math.max(1e-6, (check.targetBox[2] - check.targetBox[0]) * (check.targetBox[3] - check.targetBox[1]));
      const actualArea = Math.max(0, actualBox[2] - actualBox[0]) * Math.max(0, actualBox[3] - actualBox[1]);
      const bottomClip = check.targetBox[3] - actualBox[3];
      const occludedByTerrain = !capture.overheadView && (
        (bottomClip > 0.05 && lowerOcc !== undefined && lowerOcc > 0.45) ||
        (terrainOcc !== undefined && terrainOcc > 0.35 && (bottomClip > 0.04 || actualArea / targetArea < 0.35))
      );
      const alignmentDelta = computeAlignmentDelta(check.targetBox, actualBox, capture.cameraProjection);
      return {
        ...common,
        actualBox,
        ...(isValidContour(capture.actualContour) ? { actualContour: capture.actualContour } : {}),
        ...(capture.cameraProjection ? { cameraProjection: capture.cameraProjection } : {}),
        ...(Array.isArray(capture.pcaEigenRatios) && capture.pcaEigenRatios.length === 3 ? { pcaEigenRatios: capture.pcaEigenRatios } : {}),
        alignmentDelta,
        ...(terrainOcc !== undefined ? { terrainOcclusion: terrainOcc } : {}),
        ...(lowerOcc !== undefined ? { lowerTerrainOcclusion: lowerOcc } : {}),
        status: !occludedByTerrain && maxError <= check.tolerance ? "passed" : "failed",
        maxError,
        ...(occludedByTerrain ? {
          reason: `Terrain occlusion violation: lower ${(Math.max(0, bottomClip) * 100).toFixed(1)}% of target box is buried behind terrain (${(((lowerOcc ?? terrainOcc ?? 0)) * 100).toFixed(1)}% terrain pixels in occluded zone). Carve/flatten the foreground hill or raise the subject.`,
        } : {}),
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

function extractStructuralEdgesFromRgb(
  rgb: Float32Array,
  width: number,
  height: number,
): { mask: Uint8Array; strength: Float32Array; edgeCount: number } {
  const n = width * height;
  const mask = new Uint8Array(n);
  const strength = new Float32Array(n);
  if (width < 3 || height < 3) return { mask, strength, edgeCount: 0 };

  // Light 3x3 Gaussian blur per RGB channel suppresses brushstroke / grass micro-texture while preserving
  // chromatic boundaries (e.g. blue sky vs green meadow that have nearly identical grayscale luminance).
  const smooth = new Float32Array(n * 3);
  for (let y = 0; y < height; y++) {
    const ym = Math.max(0, y - 1);
    const yp = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(width - 1, x + 1);
      const dst = (y * width + x) * 3;
      const i00 = (ym * width + xm) * 3, i01 = (ym * width + x) * 3, i02 = (ym * width + xp) * 3;
      const i10 = (y * width + xm) * 3, i11 = dst, i12 = (y * width + xp) * 3;
      const i20 = (yp * width + xm) * 3, i21 = (yp * width + x) * 3, i22 = (yp * width + xp) * 3;
      for (let c = 0; c < 3; c++) {
        smooth[dst + c] = (
          rgb[i00 + c]! + 2 * rgb[i01 + c]! + rgb[i02 + c]! +
          2 * rgb[i10 + c]! + 4 * rgb[i11 + c]! + 2 * rgb[i12 + c]! +
          rgb[i20 + c]! + 2 * rgb[i21 + c]! + rgb[i22 + c]!
        ) * 0.0625;
      }
    }
  }

  let maxMag = 0;
  let sumMag = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i00 = ((y - 1) * width + x - 1) * 3, i01 = ((y - 1) * width + x) * 3, i02 = ((y - 1) * width + x + 1) * 3;
      const i10 = (y * width + x - 1) * 3, i12 = (y * width + x + 1) * 3;
      const i20 = ((y + 1) * width + x - 1) * 3, i21 = ((y + 1) * width + x) * 3, i22 = ((y + 1) * width + x + 1) * 3;
      let magSq = 0;
      let maxChanMag = 0;
      for (let c = 0; c < 3; c++) {
        const gx = -smooth[i00 + c]! + smooth[i02 + c]! - 2 * smooth[i10 + c]! + 2 * smooth[i12 + c]! - smooth[i20 + c]! + smooth[i22 + c]!;
        const gy = -smooth[i00 + c]! - 2 * smooth[i01 + c]! - smooth[i02 + c]! + smooth[i20 + c]! + 2 * smooth[i21 + c]! + smooth[i22 + c]!;
        const chMag = Math.hypot(gx, gy);
        if (chMag > maxChanMag) maxChanMag = chMag;
        magSq += chMag * chMag;
      }
      // Blend max-channel & RMS color gradient so iso-luminant hue boundaries (blue sky vs green hill) stay crisp.
      const mag = Math.max(maxChanMag, Math.sqrt(magSq / 3));
      strength[y * width + x] = mag;
      if (mag > maxMag) maxMag = mag;
      sumMag += mag;
      count++;
    }
  }
  if (maxMag < 30 || !count) return { mask, strength, edgeCount: 0 };
  const meanMag = sumMag / count;
  const threshold = Math.max(36, Math.min(maxMag * 0.45, Math.max(meanMag * 2.1, maxMag * 0.16)));
  let edgeCount = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      const mag = strength[idx]!;
      if (mag >= threshold) {
        mask[idx] = 1;
        edgeCount++;
      }
    }
  }
  return { mask, strength, edgeCount };
}

function chamferDistanceMap(edgeMask: Uint8Array, width: number, height: number): Float32Array {
  const n = width * height;
  const INF = width + height + 10;
  const dist = new Float32Array(n);
  for (let i = 0; i < n; i++) dist[i] = edgeMask[i] ? 0 : INF;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      let d = dist[idx]!;
      if (x > 0) d = Math.min(d, dist[idx - 1]! + 1);
      if (y > 0) {
        d = Math.min(d, dist[idx - width]! + 1);
        if (x > 0) d = Math.min(d, dist[idx - width - 1]! + 1.414);
        if (x + 1 < width) d = Math.min(d, dist[idx - width + 1]! + 1.414);
      }
      dist[idx] = d;
    }
  }
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const idx = y * width + x;
      let d = dist[idx]!;
      if (x + 1 < width) d = Math.min(d, dist[idx + 1]! + 1);
      if (y + 1 < height) {
        d = Math.min(d, dist[idx + width]! + 1);
        if (x > 0) d = Math.min(d, dist[idx + width - 1]! + 1.414);
        if (x + 1 < width) d = Math.min(d, dist[idx + width + 1]! + 1.414);
      }
      dist[idx] = d;
    }
  }
  return dist;
}

export type EdgeAlignmentMetrics = {
  edgePrecision: number;
  edgeRecall: number;
  edgeF1: number;
  chamferRefToRenderPx: number;
  chamferRenderToRefPx: number;
  meanChamferPx: number;
  refEdgeCount: number;
  renderEdgeCount: number;
};

export function computeEdgeAlignmentMetrics(
  refEdges: Uint8Array,
  renderEdges: Uint8Array,
  width: number,
  height: number,
  tolerancePx = 2.5,
): EdgeAlignmentMetrics {
  const n = width * height;
  const distToRender = chamferDistanceMap(renderEdges, width, height);
  const distToRef = chamferDistanceMap(refEdges, width, height);
  const cap = Math.max(12, Math.hypot(width, height) * 0.25);

  let refCount = 0;
  let refMatched = 0;
  let refDistSum = 0;
  let renCount = 0;
  let renMatched = 0;
  let renDistSum = 0;

  for (let i = 0; i < n; i++) {
    if (refEdges[i]) {
      refCount++;
      const d = Math.min(cap, distToRender[i]!);
      refDistSum += d;
      if (d <= tolerancePx) refMatched++;
    }
    if (renderEdges[i]) {
      renCount++;
      const d = Math.min(cap, distToRef[i]!);
      renDistSum += d;
      if (d <= tolerancePx) renMatched++;
    }
  }

  const edgeRecall = refCount > 0 ? refMatched / refCount : 1;
  const edgePrecision = renCount > 0 ? renMatched / renCount : 1;
  const edgeF1 = edgePrecision + edgeRecall > 1e-9
    ? (2 * edgePrecision * edgeRecall) / (edgePrecision + edgeRecall)
    : 0;
  const chamferRefToRenderPx = refCount > 0 ? refDistSum / refCount : 0;
  const chamferRenderToRefPx = renCount > 0 ? renDistSum / renCount : 0;
  const meanChamferPx = 0.5 * (chamferRefToRenderPx + chamferRenderToRefPx);
  const r3 = (v: number) => Number(v.toFixed(3));
  const r2 = (v: number) => Number(v.toFixed(2));
  return {
    edgePrecision: r3(edgePrecision),
    edgeRecall: r3(edgeRecall),
    edgeF1: r3(edgeF1),
    chamferRefToRenderPx: r2(chamferRefToRenderPx),
    chamferRenderToRefPx: r2(chamferRenderToRefPx),
    meanChamferPx: r2(meanChamferPx),
    refEdgeCount: refCount,
    renderEdgeCount: renCount,
  };
}

export type ContourDiffHotspot = {
  id: string;
  row: number;
  col: number;
  box: ImageBox;
  edgeF1: number;
  meanChamferPx: number;
  nodeIds: string[];
};

export type ContourDiffMetrics = EdgeAlignmentMetrics & {
  width: number;
  height: number;
  isStructured: boolean;
  severity: "aligned" | "moderate_drift" | "severe_mismatch";
  topContourHotspots: ContourDiffHotspot[];
  summary: string;
};

function rasterizePolygonOnMask(
  mask: Uint8Array,
  width: number,
  height: number,
  poly: ImagePoint[],
  closed = true,
): void {
  if (poly.length < 2) return;
  const count = closed ? poly.length : poly.length - 1;
  for (let i = 0; i < count; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    const x0 = Math.max(0, Math.min(width - 1, Math.round(a[0] * (width - 1))));
    const y0 = Math.max(0, Math.min(height - 1, Math.round(a[1] * (height - 1))));
    const x1 = Math.max(0, Math.min(width - 1, Math.round(b[0] * (width - 1))));
    const y1 = Math.max(0, Math.min(height - 1, Math.round(b[1] * (height - 1))));
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    for (let s = 0; s <= steps; s++) {
      const px = Math.round(x0 + ((x1 - x0) * s) / steps);
      const py = Math.round(y0 + ((y1 - y0) * s) / steps);
      mask[py * width + px] = 1;
    }
  }
}

function fillPolygonOnMask(
  mask: Uint8Array,
  width: number,
  height: number,
  poly: ImagePoint[],
): void {
  if (poly.length < 3) return;
  const pts = poly.map(([u, v]) => [u * (width - 1), v * (height - 1)] as const);
  let minY = height;
  let maxY = -1;
  for (const [, y] of pts) {
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(height - 1, Math.ceil(maxY));
  const xs: number[] = [];
  for (let y = y0; y <= y1; y++) {
    xs.length = 0;
    const sy = y + 0.5;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i]!;
      const [xj, yj] = pts[j]!;
      if ((yi > sy) !== (yj > sy)) {
        xs.push(xi + ((sy - yi) * (xj - xi)) / (yj - yi));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xStart = Math.max(0, Math.floor(xs[k]!));
      const xEnd = Math.min(width - 1, Math.ceil(xs[k + 1]!));
      const rowOff = y * width;
      for (let x = xStart; x <= xEnd; x++) mask[rowOff + x] = 1;
    }
  }
}

export function measurePngAlphaCoverage(bytes: Buffer): number {
  const img = PNG.sync.read(bytes);
  const total = img.width * img.height;
  if (total <= 0) return 0;
  let opaque = 0;
  for (let i = 0; i < total; i++) {
    if (img.data[i * 4 + 3]! > 8) opaque++;
  }
  return Number((opaque / total).toFixed(4));
}

export function buildContourDiffPanel(
  renderBytes: Buffer,
  referenceBytes: Buffer,
  measurements: ReferenceMeasurement[] = [],
  options: { maxEdge?: number } = {},
): { png: Buffer; metrics: ContourDiffMetrics } {
  const renImg = PNG.sync.read(renderBytes);
  const refImg = PNG.sync.read(referenceBytes);
  const maxEdge = Math.max(96, Math.min(640, options.maxEdge ?? 420));
  const scale = Math.min(1, maxEdge / Math.max(renImg.width, renImg.height, 1));
  const width = Math.max(32, Math.round(renImg.width * scale));
  const height = Math.max(32, Math.round(renImg.height * scale));

  const refRgbBuf = new Float32Array(width * height * 3);
  const renRgbBuf = new Float32Array(width * height * 3);
  const renGray = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const ny = y / Math.max(1, height - 1);
    const refY = Math.min(refImg.height - 1, Math.round(ny * (refImg.height - 1)));
    const renY = Math.min(renImg.height - 1, Math.round(ny * (renImg.height - 1)));
    for (let x = 0; x < width; x++) {
      const nx = x / Math.max(1, width - 1);
      const refX = Math.min(refImg.width - 1, Math.round(nx * (refImg.width - 1)));
      const renX = Math.min(renImg.width - 1, Math.round(nx * (renImg.width - 1)));
      const rIdx = (refY * refImg.width + refX) * 4;
      const bIdx = (renY * renImg.width + renX) * 4;
      const p3 = (y * width + x) * 3;
      refRgbBuf[p3] = refImg.data[rIdx]!;
      refRgbBuf[p3 + 1] = refImg.data[rIdx + 1]!;
      refRgbBuf[p3 + 2] = refImg.data[rIdx + 2]!;
      renRgbBuf[p3] = renImg.data[bIdx]!;
      renRgbBuf[p3 + 1] = renImg.data[bIdx + 1]!;
      renRgbBuf[p3 + 2] = renImg.data[bIdx + 2]!;
      renGray[y * width + x] = 0.2126 * renImg.data[bIdx]! + 0.7152 * renImg.data[bIdx + 1]! + 0.0722 * renImg.data[bIdx + 2]!;
    }
  }

  const refEdgeRes = extractStructuralEdgesFromRgb(refRgbBuf, width, height);
  const renEdgeRes = extractStructuralEdgesFromRgb(renRgbBuf, width, height);

  // Reinforce render edge map with crisp Blender Workbench actualContour masks when captured.
  for (const m of measurements) {
    if (m.actualContour && m.actualContour.length >= 4) {
      rasterizePolygonOnMask(renEdgeRes.mask, width, height, m.actualContour, true);
    }
  }

  const tolerancePx = Math.max(2.0, Math.min(5.0, Math.max(width, height) * 0.012));
  const baseMetrics = computeEdgeAlignmentMetrics(refEdgeRes.mask, renEdgeRes.mask, width, height, tolerancePx);
  const distToRender = chamferDistanceMap(renEdgeRes.mask, width, height);
  const distToRef = chamferDistanceMap(refEdgeRes.mask, width, height);
  const isStructured = baseMetrics.refEdgeCount >= Math.max(24, Math.floor(width * height * 0.004));

  // Build crisp dual-color ghosting image: dark render backdrop + Cyan (Ref) + Magenta (Render) + White/Lime (Aligned).
  const out = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    const bg = Math.round(14 + renGray[i]! * 0.18);
    let r = bg;
    let g = bg + 2;
    let b = bg + 6;
    const isRef = refEdgeRes.mask[i] === 1;
    const isRen = renEdgeRes.mask[i] === 1;
    const refAligned = isRef && distToRender[i]! <= tolerancePx;
    const renAligned = isRen && distToRef[i]! <= tolerancePx;
    if ((isRef && isRen) || (refAligned && renAligned)) {
      r = 232; g = 255; b = 212; // Crisp white-lime overlap
    } else if (isRef && refAligned) {
      r = 160; g = 250; b = 225; // Near-aligned ref edge
    } else if (isRen && renAligned) {
      r = 235; g = 210; b = 235; // Near-aligned render edge
    } else if (isRef) {
      r = 40; g = 235; b = 255; // Unmatched reference edge (Cyan)
    } else if (isRen) {
      r = 255; g = 68; b = 148; // Unmatched render edge (Magenta-Red)
    }
    out.data[i * 4] = r;
    out.data[i * 4 + 1] = g;
    out.data[i * 4 + 2] = b;
    out.data[i * 4 + 3] = 255;
  }

  // Compute 8x6 contour mismatch hotspots.
  const pCols = 8;
  const pRows = 6;
  const hotspots: ContourDiffHotspot[] = [];
  for (let row = 0; row < pRows; row++) {
    for (let col = 0; col < pCols; col++) {
      const box: ImageBox = [
        Number((col / pCols).toFixed(4)),
        Number((row / pRows).toFixed(4)),
        Number(((col + 1) / pCols).toFixed(4)),
        Number(((row + 1) / pRows).toFixed(4)),
      ];
      const x0 = Math.floor(box[0] * width);
      const x1 = Math.min(width, Math.ceil(box[2] * width));
      const y0 = Math.floor(box[1] * height);
      const y1 = Math.min(height, Math.ceil(box[3] * height));
      let cRef = 0, cRefHit = 0, cRen = 0, cRenHit = 0, cDist = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const idx = y * width + x;
          if (refEdgeRes.mask[idx]) {
            cRef++;
            const d = Math.min(25, distToRender[idx]!);
            cDist += d;
            if (d <= tolerancePx) cRefHit++;
          }
          if (renEdgeRes.mask[idx]) {
            cRen++;
            const d = Math.min(25, distToRef[idx]!);
            cDist += d;
            if (d <= tolerancePx) cRenHit++;
          }
        }
      }
      const totalEdges = cRef + cRen;
      if (totalEdges < 10) continue;
      const rec = cRef > 0 ? cRefHit / cRef : 1;
      const prec = cRen > 0 ? cRenHit / cRen : 1;
      const f1 = prec + rec > 1e-9 ? (2 * prec * rec) / (prec + rec) : 0;
      const meanD = cDist / totalEdges;
      const cx = 0.5 * (box[0] + box[2]);
      const cy = 0.5 * (box[1] + box[3]);
      const nodeIds: string[] = [];
      for (const m of measurements) {
        const b = m.targetBox ?? (m.targetPolygon ? polygonBounds(m.targetPolygon) : undefined);
        if (b && cx >= b[0] && cx <= b[2] && cy >= b[1] && cy <= b[3] && !nodeIds.includes(m.nodeId)) {
          nodeIds.push(m.nodeId);
        }
      }
      hotspots.push({
        id: `E${row * pCols + col + 1}`,
        row: row + 1,
        col: col + 1,
        box,
        edgeF1: Number(f1.toFixed(3)),
        meanChamferPx: Number(meanD.toFixed(2)),
        nodeIds: nodeIds.slice(0, 3),
      });
    }
  }
  hotspots.sort((a, b) => (1 - b.edgeF1) * Math.max(1, b.meanChamferPx) - (1 - a.edgeF1) * Math.max(1, a.meanChamferPx));
  const topContourHotspots = hotspots.slice(0, 3).map((h, i) => ({ ...h, id: `E${i + 1}` }));

  // Overlay displacement arrows & numeric badges on the contour diff panel.
  const pixel = ([x, y]: ImagePoint) => [
    Math.max(0, Math.min(width - 1, Math.round(x * (width - 1)))),
    Math.max(0, Math.min(height - 1, Math.round(y * (height - 1)))),
  ] as const;
  const stroke = (from: ImagePoint, to: ImagePoint, color: [number, number, number, number]) => {
    const [x, y] = pixel(from), [endX, endY] = pixel(to);
    const steps = Math.max(Math.abs(endX - x), Math.abs(endY - y), 1);
    for (let s = 0; s <= steps; s++) {
      const col = Math.round(x + ((endX - x) * s) / steps);
      const row = Math.round(y + ((endY - y) * s) / steps);
      out.data.set(color, (row * width + col) * 4);
    }
  };
  const drawArrow = (from: ImagePoint, to: ImagePoint, color: [number, number, number, number]) => {
    stroke(from, to, color);
    const dx = to[0] - from[0];
    const dy = to[1] - from[1];
    const len = Math.hypot(dx, dy);
    if (len < 0.015) return;
    const ux = dx / len;
    const uy = dy / len;
    const head = Math.min(0.03, Math.max(0.014, len * 0.28));
    const wing = head * 0.55;
    stroke(to, [Math.max(0, Math.min(1, to[0] - ux * head - uy * wing)), Math.max(0, Math.min(1, to[1] - uy * head + ux * wing))], color);
    stroke(to, [Math.max(0, Math.min(1, to[0] - ux * head + uy * wing)), Math.max(0, Math.min(1, to[1] - uy * head - ux * wing))], color);
  };

  for (const [idx, m] of measurements.entries()) {
    const tBox = m.targetBox ?? (m.targetPolygon ? polygonBounds(m.targetPolygon) : undefined);
    if (m.actualBox && tBox && m.status !== "passed") {
      const ac: ImagePoint = [0.5 * (m.actualBox[0] + m.actualBox[2]), 0.5 * (m.actualBox[1] + m.actualBox[3])];
      const tc: ImagePoint = [0.5 * (tBox[0] + tBox[2]), 0.5 * (tBox[1] + tBox[3])];
      drawArrow(ac, tc, [255, 224, 64, 255]);
    }
    if (tBox) {
      const [bx, by] = pixel([tBox[0], tBox[1]]);
      drawTinyLabel(out, Math.min(width - 16, bx + 3), Math.min(height - 12, by + 3), String(idx + 1), [255, 240, 120], [16, 22, 34], 1);
    }
  }

  let severity: ContourDiffMetrics["severity"] = "aligned";
  if (isStructured) {
    if (baseMetrics.edgeF1 < 0.32 || baseMetrics.meanChamferPx >= 11) {
      severity = "severe_mismatch";
    } else if (baseMetrics.edgeF1 < 0.52 || baseMetrics.meanChamferPx >= 6) {
      severity = "moderate_drift";
    }
  }
  const spotText = topContourHotspots.length
    ? `, topContourGaps=${topContourHotspots.map((h) => `${h.id}(r${h.row}c${h.col}:F1=${h.edgeF1},chamfer=${h.meanChamferPx}px${h.nodeIds.length ? `@${h.nodeIds[0]}` : ""})`).join("/")}`
    : "";
  const summary = `contour [${severity}]: edgeF1=${baseMetrics.edgeF1} (P=${baseMetrics.edgePrecision}, R=${baseMetrics.edgeRecall}), chamfer=${baseMetrics.meanChamferPx}px${spotText}`;

  return {
    png: PNG.sync.write(out),
    metrics: {
      ...baseMetrics,
      width,
      height,
      isStructured,
      severity,
      topContourHotspots,
      summary,
    },
  };
}

export function referenceOverlay(bytes: Buffer, measurements: ReferenceMeasurement[], referenceBytes?: Buffer): Buffer {
  const image = PNG.sync.read(bytes);
  if (referenceBytes) {
    try {
      const ref = PNG.sync.read(referenceBytes);
      // Precompute grayscale luminance for fast Sobel structural-edge overlay.
      const rw = ref.width, rh = ref.height;
      const gray = new Float32Array(rw * rh);
      for (let i = 0; i < rw * rh; i++) {
        gray[i] = 0.2126 * ref.data[i * 4]! + 0.7152 * ref.data[i * 4 + 1]! + 0.0722 * ref.data[i * 4 + 2]!;
      }
      const edgeMag = new Float32Array(rw * rh);
      let maxMag = 0;
      for (let y = 1; y < rh - 1; y++) {
        for (let x = 1; x < rw - 1; x++) {
          const tl = gray[(y - 1) * rw + x - 1]!, t = gray[(y - 1) * rw + x]!, tr = gray[(y - 1) * rw + x + 1]!;
          const ml = gray[y * rw + x - 1]!, mr = gray[y * rw + x + 1]!;
          const bl = gray[(y + 1) * rw + x - 1]!, b = gray[(y + 1) * rw + x]!, br = gray[(y + 1) * rw + x + 1]!;
          const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
          const gy = -tl - 2 * t - tr + bl + 2 * b + br;
          const mag = Math.hypot(gx, gy);
          edgeMag[y * rw + x] = mag;
          if (mag > maxMag) maxMag = mag;
        }
      }
      const edgeThreshold = Math.max(90, maxMag * 0.28);
      for (let row = 0; row < image.height; row++) {
        const refRow = Math.min(rh - 1, Math.round(row * (rh - 1) / Math.max(1, image.height - 1)));
        for (let col = 0; col < image.width; col++) {
          const refCol = Math.min(rw - 1, Math.round(col * (rw - 1) / Math.max(1, image.width - 1)));
          const dstIdx = (row * image.width + col) * 4;
          const srcIdx = (refRow * rw + refCol) * 4;
          let r = Math.round(0.45 * ref.data[srcIdx]! + 0.55 * image.data[dstIdx]!);
          let g = Math.round(0.45 * ref.data[srcIdx + 1]! + 0.55 * image.data[dstIdx + 1]!);
          let b = Math.round(0.45 * ref.data[srcIdx + 2]! + 0.55 * image.data[dstIdx + 2]!);
          if (maxMag >= 90 && edgeMag[refRow * rw + refCol]! >= edgeThreshold) {
            r = Math.round(0.65 * r + 0.35 * 140);
            g = Math.round(0.65 * g + 0.35 * 245);
            b = Math.round(0.65 * b + 0.35 * 255);
          }
          image.data[dstIdx] = r;
          image.data[dstIdx + 1] = g;
          image.data[dstIdx + 2] = b;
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
  const drawArrow = (from: ImagePoint, to: ImagePoint, color: number[]) => {
    stroke(from, to, color, 0);
    const dx = to[0] - from[0];
    const dy = to[1] - from[1];
    const len = Math.hypot(dx, dy);
    if (len < 0.02) return;
    const ux = dx / len;
    const uy = dy / len;
    const head = Math.min(0.03, Math.max(0.015, len * 0.25));
    const wing = head * 0.55;
    stroke(to, [Math.max(0, Math.min(1, to[0] - ux * head - uy * wing)), Math.max(0, Math.min(1, to[1] - uy * head + ux * wing))], color, 0);
    stroke(to, [Math.max(0, Math.min(1, to[0] - ux * head + uy * wing)), Math.max(0, Math.min(1, to[1] - uy * head - ux * wing))], color, 0);
  };
  const drawBadge = (box: ImageBox, index: number, passed: boolean) => {
    const [x0, y0] = pixel([box[0], box[1]]);
    const [x1, y1] = pixel([box[2], box[3]]);
    if (x1 - x0 < 14 || y1 - y0 < 12) return;
    const scale = Math.min(image.width, image.height) >= 360 ? 2 : 1;
    const lx = Math.max(2, Math.min(image.width - 14 * scale, x0 + 3));
    const ly = Math.max(2, Math.min(image.height - 10 * scale, y0 + 3));
    drawTinyLabel(image, lx, ly, String(index), passed ? [255, 224, 96] : [255, 110, 110], [18, 22, 32], scale);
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
  for (const [idx, measurement] of measurements.entries()) {
    if (measurement.kind === "silhouette" && measurement.targetPolygon?.length) {
      const boxColor = measurement.status === "passed" ? [255, 176, 41, 255] : [255, 68, 68, 255];
      if (measurement.actualBox) {
        drawRect(measurement.actualBox, boxColor);
      }
      if (measurement.actualContour && measurement.actualContour.length >= 4) {
        const contourColor = measurement.status === "passed" ? [255, 210, 80, 255] : [255, 56, 132, 255];
        for (let i = 0; i < measurement.actualContour.length; i++) {
          stroke(measurement.actualContour[i]!, measurement.actualContour[(i + 1) % measurement.actualContour.length]!, contourColor, 0);
        }
      }
      const poly = measurement.targetPolygon;
      for (let i = 0; i < poly.length; i++) {
        stroke(poly[i]!, poly[(i + 1) % poly.length]!, [42, 225, 255, 255], 0);
      }
      const tBounds = polygonBounds(poly);
      if (tBounds && measurement.actualBox && measurement.status !== "passed") {
        const ac: ImagePoint = [0.5 * (measurement.actualBox[0] + measurement.actualBox[2]), 0.5 * (measurement.actualBox[1] + measurement.actualBox[3])];
        const tc: ImagePoint = [0.5 * (tBounds[0] + tBounds[2]), 0.5 * (tBounds[1] + tBounds[3])];
        drawArrow(ac, tc, boxColor);
      }
      if (tBounds) drawBadge(tBounds, idx + 1, measurement.status === "passed");
      continue;
    }
    if (measurement.kind === "box" && measurement.targetBox) {
      drawRect(measurement.targetBox, [42, 225, 255, 255]);
      if (measurement.actualBox) {
        const boxColor = measurement.status === "passed" ? [255, 176, 41, 255] : [255, 68, 68, 255];
        drawRect(measurement.actualBox, boxColor);
        if (measurement.actualContour && measurement.actualContour.length >= 4) {
          const contourColor = measurement.status === "passed" ? [255, 210, 80, 255] : [255, 56, 132, 255];
          for (let i = 0; i < measurement.actualContour.length; i++) {
            stroke(measurement.actualContour[i]!, measurement.actualContour[(i + 1) % measurement.actualContour.length]!, contourColor, 0);
          }
        }
        if (measurement.status !== "passed") {
          const tc: ImagePoint = [
            0.5 * (measurement.targetBox[0] + measurement.targetBox[2]),
            0.5 * (measurement.targetBox[1] + measurement.targetBox[3]),
          ];
          const ac: ImagePoint = [
            0.5 * (measurement.actualBox[0] + measurement.actualBox[2]),
            0.5 * (measurement.actualBox[1] + measurement.actualBox[3]),
          ];
          drawArrow(ac, tc, boxColor);
        }
      }
      drawBadge(measurement.targetBox, idx + 1, measurement.status === "passed");
      continue;
    }
    draw(measurement.target, [42, 225, 255, 255]);
    draw(measurement.samples.map(sample => sample?.point ?? null), [255, 176, 41, 255]);
  }
  return PNG.sync.write(image);
}

export type NodeMeshStats = {
  prototypeFaceCount: number;
  prototypeVertCount: number;
  flatShadedRatio: number;
  instanceCount: number;
  meshPartCount: number;
  isRepresentativeSingle?: boolean;
  isMergedScatterField?: boolean;
  componentCount?: number;
  avgComponentFaces?: number;
  thumbCoverageRatio?: number;
};

export type LocalCropItem = {
  nodeId: string;
  label: string;
  assetKind?: string;
  targetBox: ImageBox;
  targetPolygon?: ImagePoint[];
  actualBox?: ImageBox;
  actualContour?: ImagePoint[];
  hasMeasurement?: boolean;
  pcaEigenRatios?: [number, number, number];
  alignmentDelta?: AlignmentDelta;
  status?: "passed" | "failed" | "unmeasurable";
  isolatedThumbBytes?: Buffer;
  meshStats?: NodeMeshStats;
};

export type LocalCropDiagnosis =
  | "aligned"
  | "placement_or_scale_drift"
  | "geometry_shape_mismatch"
  | "missing_or_unmeasurable";

export type ShapeDefectTag =
  | "missing_top"
  | "excess_width_barrel"
  | "missing_hollow_cutout"
  | "inverted_taper"
  | "excess_mass"
  | "missing_mass";

export type LocalShapeDecoupling = {
  missingMassGrid: number[]; // 9 cells in row-major 3x3 order
  excessMassGrid: number[];  // 9 cells in row-major 3x3 order
  massDriftSummary: string;
  refSolidity?: number;
  renderSolidity?: number;
  solidityDelta?: number;
  refTaperRatio?: number;
  renderTaperRatio?: number;
  taperDelta?: number;
  pcaEigenRatios?: [number, number, number];
  defectTags: ShapeDefectTag[];
};

export type LocalCropRowMeta = {
  rowIndex: number;
  nodeId: string;
  label: string;
  cropBox: ImageBox;
  targetBox: ImageBox;
  actualBox?: ImageBox;
  status: "passed" | "failed" | "unmeasurable";
  poseEdgeF1?: number;
  shapeEdgeF1?: number;
  diagnosis: LocalCropDiagnosis;
  shapeDecoupling?: LocalShapeDecoupling;
  alignmentDelta?: AlignmentDelta;
  maskIoU?: number;
  refMaskCoverage?: number;
  maskExcessRatio?: number;
  maskBlank?: boolean;
  thumbCoverageRatio?: number;
  thumbBlank?: boolean;
};

export type PartProportionMismatch = {
  reference: string;
  nodeA: string;
  nodeB: string;
  relation: "sibling" | "parent_child";
  axis: "width" | "height";
  targetRatio: number;
  actualRatio: number;
  relativeError: number;
  hint: string;
};

const GRID_CELL_NAMES = [
  "top-left", "top-center", "top-right",
  "mid-left", "center", "mid-right",
  "bottom-left", "bottom-center", "bottom-right",
] as const;

function rasterizeFilledPolygon(poly: ImagePoint[], width: number, height: number): Uint8Array {
  const mask = new Uint8Array(width * height);
  if (poly.length < 3) return mask;
  const pts = poly.map(([u, v]) => [u * (width - 1), v * (height - 1)] as const);
  let minY = height;
  let maxY = 0;
  for (const [, y] of pts) {
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const r0 = Math.max(0, Math.floor(minY));
  const r1 = Math.min(height - 1, Math.ceil(maxY));
  for (let y = r0; y <= r1; y++) {
    const py = y + 0.5;
    const xs: number[] = [];
    for (let i = 0; i < pts.length; i++) {
      const [x0, y0] = pts[i]!;
      const [x1, y1] = pts[(i + 1) % pts.length]!;
      if ((y0 <= py && y1 > py) || (y1 <= py && y0 > py)) {
        xs.push(x0 + ((py - y0) * (x1 - x0)) / (y1 - y0));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.floor(xs[k]!));
      const c1 = Math.min(width - 1, Math.ceil(xs[k + 1]!));
      const rowOff = y * width;
      for (let x = c0; x <= c1; x++) mask[rowOff + x] = 1;
    }
  }
  return mask;
}

function fillSilhouetteFromEdges(edgeMask: Uint8Array, width: number, height: number): Uint8Array {
  // Approximate filled silhouette per scanline between leftmost and rightmost strong edge pixel,
  // preserving clear interior background pockets when edge density is low.
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    let first = -1;
    let last = -1;
    for (let x = 0; x < width; x++) {
      if (edgeMask[rowOff + x]) {
        if (first < 0) first = x;
        last = x;
      }
    }
    if (first >= 0 && last > first) {
      for (let x = first; x <= last; x++) out[rowOff + x] = 1;
    }
  }
  return out;
}

function convexHullArea(points: [number, number][]): number {
  if (points.length < 3) return 0;
  const pts = [...points].sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  const hull = lower.concat(upper);
  if (hull.length < 3) return 0;
  let area2 = 0;
  for (let i = 0; i < hull.length; i++) {
    const [x0, y0] = hull[i]!;
    const [x1, y1] = hull[(i + 1) % hull.length]!;
    area2 += x0 * y1 - x1 * y0;
  }
  return Math.abs(area2) * 0.5;
}

function measureMaskSolidityAndTaper(mask: Uint8Array, width: number, height: number): {
  area: number;
  solidity?: number;
  taperRatio?: number;
} {
  let area = 0;
  let minY = height;
  let maxY = -1;
  const boundaryPts: [number, number][] = [];
  const rowWidths: { y: number; span: number }[] = [];

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    let rowFirst = -1;
    let rowLast = -1;
    for (let x = 0; x < width; x++) {
      if (mask[rowOff + x]) {
        area++;
        if (rowFirst < 0) rowFirst = x;
        rowLast = x;
      }
    }
    if (rowFirst >= 0) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      boundaryPts.push([rowFirst, y]);
      if (rowLast !== rowFirst) boundaryPts.push([rowLast, y]);
      rowWidths.push({ y, span: rowLast - rowFirst + 1 });
    }
  }
  if (area < 16 || maxY <= minY + 4) return { area };

  const hullA = convexHullArea(boundaryPts);
  const solidity = hullA > 16 ? Number(Math.min(1, area / hullA).toFixed(3)) : undefined;

  const spanY = maxY - minY;
  const topCut = minY + spanY * 0.33;
  const botCut = minY + spanY * 0.67;
  let topSum = 0;
  let topCnt = 0;
  let botSum = 0;
  let botCnt = 0;
  for (const rw of rowWidths) {
    if (rw.y <= topCut) {
      topSum += rw.span;
      topCnt++;
    } else if (rw.y >= botCut) {
      botSum += rw.span;
      botCnt++;
    }
  }
  const topMean = topCnt > 0 ? topSum / topCnt : 0;
  const botMean = botCnt > 0 ? botSum / botCnt : 0;
  const taperRatio = botMean > 1 ? Number((topMean / botMean).toFixed(3)) : undefined;
  return { area, solidity, taperRatio };
}

export function computeLocalShapeDecoupling(params: {
  tileSize: number;
  shapeRefBox: ImageBox;
  shapeRenBox: ImageBox;
  shapeRefEdges: Uint8Array;
  shapeRenEdges: Uint8Array;
  targetPolygon?: ImagePoint[];
  actualContour?: ImagePoint[];
  pcaEigenRatios?: [number, number, number];
  tolPx?: number;
}): LocalShapeDecoupling {
  const { tileSize: S, shapeRefBox, shapeRenBox, shapeRefEdges, shapeRenEdges, targetPolygon, actualContour, pcaEigenRatios } = params;
  const tolPx = params.tolPx ?? 3.0;

  // Build silhouette masks in tightly-aligned Col-4 coordinates: prefer explicit polygon/contour masks when provided.
  let refMask: Uint8Array;
  if (targetPolygon && targetPolygon.length >= 4) {
    const sw = Math.max(1e-6, shapeRefBox[2] - shapeRefBox[0]);
    const sh = Math.max(1e-6, shapeRefBox[3] - shapeRefBox[1]);
    const localPoly: ImagePoint[] = targetPolygon.map(([u, v]) => [
      Math.max(0, Math.min(1, (u - shapeRefBox[0]) / sw)),
      Math.max(0, Math.min(1, (v - shapeRefBox[1]) / sh)),
    ]);
    refMask = rasterizeFilledPolygon(localPoly, S, S);
  } else {
    refMask = fillSilhouetteFromEdges(shapeRefEdges, S, S);
  }

  let renMask: Uint8Array;
  if (actualContour && actualContour.length >= 4) {
    const sw = Math.max(1e-6, shapeRenBox[2] - shapeRenBox[0]);
    const sh = Math.max(1e-6, shapeRenBox[3] - shapeRenBox[1]);
    const localPoly: ImagePoint[] = actualContour.map(([u, v]) => [
      Math.max(0, Math.min(1, (u - shapeRenBox[0]) / sw)),
      Math.max(0, Math.min(1, (v - shapeRenBox[1]) / sh)),
    ]);
    renMask = rasterizeFilledPolygon(localPoly, S, S);
  } else {
    renMask = fillSilhouetteFromEdges(shapeRenEdges, S, S);
  }

  // 3x3 missing (cyan: in ref, absent in render) & excess (magenta: in render, absent in ref) mass grid.
  const useFilledMass = targetPolygon && targetPolygon.length >= 4 && actualContour && actualContour.length >= 4;
  const distRen = useFilledMass ? undefined : chamferDistanceMap(shapeRenEdges, S, S);
  const distRef = useFilledMass ? undefined : chamferDistanceMap(shapeRefEdges, S, S);

  const missingMassGrid: number[] = [];
  const excessMassGrid: number[] = [];
  const driftTags: { text: string; score: number }[] = [];

  for (let gr = 0; gr < 3; gr++) {
    const y0 = Math.floor((gr * S) / 3);
    const y1 = Math.floor(((gr + 1) * S) / 3);
    for (let gc = 0; gc < 3; gc++) {
      const x0 = Math.floor((gc * S) / 3);
      const x1 = Math.floor(((gc + 1) * S) / 3);
      let miss = 0;
      let exc = 0;
      let denom = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const idx = y * S + x;
          if (useFilledMass) {
            const inRef = refMask[idx] === 1;
            const inRen = renMask[idx] === 1;
            if (inRef || inRen) denom++;
            if (inRef && !inRen) miss++;
            else if (inRen && !inRef) exc++;
          } else {
            const isRef = shapeRefEdges[idx] === 1;
            const isRen = shapeRenEdges[idx] === 1;
            if (isRef || isRen) denom++;
            if (isRef && distRen![idx]! > tolPx) miss++;
            if (isRen && distRef![idx]! > tolPx) exc++;
          }
        }
      }
      const cellArea = Math.max(1, (x1 - x0) * (y1 - y0));
      const base = useFilledMass ? cellArea : Math.max(12, denom);
      const missFrac = Number((miss / base).toFixed(3));
      const excFrac = Number((exc / base).toFixed(3));
      missingMassGrid.push(missFrac);
      excessMassGrid.push(excFrac);
      const cellName = GRID_CELL_NAMES[gr * 3 + gc]!;
      if (missFrac >= 0.14) driftTags.push({ text: `${cellName} missing ${Math.round(missFrac * 100)}%`, score: missFrac });
      if (excFrac >= 0.14) driftTags.push({ text: `${cellName} excess ${Math.round(excFrac * 100)}%`, score: excFrac });
    }
  }

  driftTags.sort((a, b) => b.score - a.score);
  const massDriftSummary = driftTags.length
    ? driftTags.slice(0, 4).map((t) => t.text).join(", ")
    : "local mass distribution balanced across 3x3 grid";

  const refGeom = measureMaskSolidityAndTaper(refMask, S, S);
  const renGeom = measureMaskSolidityAndTaper(renMask, S, S);
  const solidityDelta =
    refGeom.solidity !== undefined && renGeom.solidity !== undefined
      ? Number((renGeom.solidity - refGeom.solidity).toFixed(3))
      : undefined;
  const taperDelta =
    refGeom.taperRatio !== undefined && renGeom.taperRatio !== undefined
      ? Number((renGeom.taperRatio - refGeom.taperRatio).toFixed(3))
      : undefined;

  // Classify geometric shape defect tags (missing top, fat barrel, missing hollow cutout, inverted taper).
  const defectTags: ShapeDefectTag[] = [];
  const topMissingAvg = (missingMassGrid[0]! + missingMassGrid[1]! + missingMassGrid[2]!) / 3;
  const midSideExcessAvg = (excessMassGrid[3]! + excessMassGrid[5]!) / 2;
  const totalMissAvg = missingMassGrid.reduce((a, b) => a + b, 0) / 9;
  const totalExcAvg = excessMassGrid.reduce((a, b) => a + b, 0) / 9;

  if (topMissingAvg >= 0.18) defectTags.push("missing_top");
  if (midSideExcessAvg >= 0.18) defectTags.push("excess_width_barrel");
  if (solidityDelta !== undefined && solidityDelta >= 0.12 && (refGeom.solidity ?? 1) <= 0.85) {
    defectTags.push("missing_hollow_cutout");
  }
  if (
    refGeom.taperRatio !== undefined &&
    renGeom.taperRatio !== undefined &&
    ((refGeom.taperRatio < 0.85 && renGeom.taperRatio > 1.12) ||
      (refGeom.taperRatio > 1.15 && renGeom.taperRatio < 0.88) ||
      Math.abs(renGeom.taperRatio - refGeom.taperRatio) >= 0.35)
  ) {
    defectTags.push("inverted_taper");
  }
  if (!defectTags.length && totalMissAvg >= 0.16) defectTags.push("missing_mass");
  if (!defectTags.length && totalExcAvg >= 0.16) defectTags.push("excess_mass");

  return {
    missingMassGrid,
    excessMassGrid,
    massDriftSummary,
    ...(refGeom.solidity !== undefined ? { refSolidity: refGeom.solidity } : {}),
    ...(renGeom.solidity !== undefined ? { renderSolidity: renGeom.solidity } : {}),
    ...(solidityDelta !== undefined ? { solidityDelta } : {}),
    ...(refGeom.taperRatio !== undefined ? { refTaperRatio: refGeom.taperRatio } : {}),
    ...(renGeom.taperRatio !== undefined ? { renderTaperRatio: renGeom.taperRatio } : {}),
    ...(taperDelta !== undefined ? { taperDelta } : {}),
    ...(pcaEigenRatios ? { pcaEigenRatios } : {}),
    defectTags,
  };
}

export function computePartProportionMatrix(
  graph: SceneNode[],
  measurements: ReferenceMeasurement[],
  relErrorThreshold = 0.18,
): PartProportionMismatch[] {
  const nodeById = new Map(graph.map((n) => [n.id, n]));
  const byRef = new Map<string, { nodeId: string; targetBox: ImageBox; actualBox: ImageBox }[]>();
  for (const m of measurements) {
    const tBox = m.targetBox ?? (m.targetPolygon ? polygonBounds(m.targetPolygon) : undefined);
    if (!tBox || !m.actualBox) continue;
    const list = byRef.get(m.reference) ?? [];
    if (!list.some((item) => item.nodeId === m.nodeId)) {
      list.push({ nodeId: m.nodeId, targetBox: tBox, actualBox: m.actualBox });
      byRef.set(m.reference, list);
    }
  }

  const mismatches: PartProportionMismatch[] = [];
  for (const [reference, items] of byRef.entries()) {
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i]!;
        const b = items[j]!;
        const nodeA = nodeById.get(a.nodeId);
        const nodeB = nodeById.get(b.nodeId);
        let relation: PartProportionMismatch["relation"] | undefined;
        if (nodeA && nodeB) {
          if (nodeA.parentId && nodeA.parentId === nodeB.parentId) relation = "sibling";
          else if (nodeA.parentId === nodeB.id || nodeB.parentId === nodeA.id) relation = "parent_child";
        }
        if (!relation) continue;

        const twA = Math.max(1e-4, a.targetBox[2] - a.targetBox[0]);
        const twB = Math.max(1e-4, b.targetBox[2] - b.targetBox[0]);
        const awA = Math.max(1e-4, a.actualBox[2] - a.actualBox[0]);
        const awB = Math.max(1e-4, b.actualBox[2] - b.actualBox[0]);
        const targetW = twA / twB;
        const actualW = awA / awB;
        const relW = Math.abs(actualW / Math.max(1e-4, targetW) - 1);
        if (relW >= relErrorThreshold) {
          mismatches.push({
            reference,
            nodeA: a.nodeId,
            nodeB: b.nodeId,
            relation,
            axis: "width",
            targetRatio: Number(targetW.toFixed(3)),
            actualRatio: Number(actualW.toFixed(3)),
            relativeError: Number(relW.toFixed(3)),
            hint: `Width proportion mismatch (${relation}): ${a.nodeId}/${b.nodeId} actual=${actualW.toFixed(2)} vs target=${targetW.toFixed(2)} (${Math.round(relW * 100)}% off).`,
          });
        }

        const thA = Math.max(1e-4, a.targetBox[3] - a.targetBox[1]);
        const thB = Math.max(1e-4, b.targetBox[3] - b.targetBox[1]);
        const ahA = Math.max(1e-4, a.actualBox[3] - a.actualBox[1]);
        const ahB = Math.max(1e-4, b.actualBox[3] - b.actualBox[1]);
        const targetH = thA / thB;
        const actualH = ahA / ahB;
        const relH = Math.abs(actualH / Math.max(1e-4, targetH) - 1);
        if (relH >= relErrorThreshold) {
          mismatches.push({
            reference,
            nodeA: a.nodeId,
            nodeB: b.nodeId,
            relation,
            axis: "height",
            targetRatio: Number(targetH.toFixed(3)),
            actualRatio: Number(actualH.toFixed(3)),
            relativeError: Number(relH.toFixed(3)),
            hint: `Height proportion mismatch (${relation}): ${a.nodeId}/${b.nodeId} actual=${actualH.toFixed(2)} vs target=${targetH.toFixed(2)} (${Math.round(relH * 100)}% off).`,
          });
        }
      }
    }
  }
  mismatches.sort((a, b) => b.relativeError - a.relativeError);
  return mismatches.slice(0, 12);
}

export function buildLocalCropsPanel(
  referenceBytes: Buffer | undefined,
  renderBytes: Buffer,
  items: LocalCropItem[],
  options: { offset?: number; limit?: number; geometryIsolatedOnly?: boolean; includeMaskDiff?: boolean } = {},
): { png: Buffer; rows: LocalCropRowMeta[]; totalItems: number; offset: number; pageIndex: number; pageCount: number } {
  const renderImg = PNG.sync.read(renderBytes);
  let refImg: PNG | undefined;
  if (referenceBytes) {
    try {
      refImg = PNG.sync.read(referenceBytes);
    } catch {
      refImg = undefined;
    }
  }
  const validItems = items.filter((item) => isValidBox(item.targetBox));
  const limit = Math.max(1, Math.min(8, options.limit ?? 8));
  const totalItems = validItems.length;
  const pageCount = Math.max(1, Math.ceil(totalItems / limit));
  const rawOffset = Math.max(0, options.offset ?? 0);
  const offset = totalItems > 0 ? Math.min(rawOffset, Math.max(0, totalItems - 1)) : 0;
  const pageIndex = Math.floor(offset / limit);
  const selected = validItems.slice(offset, offset + limit);
  const effectiveItems: LocalCropItem[] = selected.length > 0
    ? selected
    : [{ nodeId: "scene_full", label: "Scene Overview", targetBox: [0.05, 0.05, 0.95, 0.95], status: "passed" }];

  const hasIsolatedCol = effectiveItems.some((item) => Boolean(item.isolatedThumbBytes?.length));
  const isolatedOnly = Boolean(options.geometryIsolatedOnly && hasIsolatedCol);
  const showMaskCol = Boolean(isolatedOnly && options.includeMaskDiff);
  const TILE = isolatedOnly ? 320 : 224;
  const GAP = 8;
  const COLS = isolatedOnly ? (showMaskCol ? 3 : 2) : hasIsolatedCol ? 5 : 4;
  const panelWidth = TILE * COLS + GAP * (COLS - 1);
  const panelHeight = effectiveItems.length * TILE + Math.max(0, effectiveItems.length - 1) * GAP;
  const out = new PNG({ width: panelWidth, height: panelHeight });
  for (let i = 0; i < panelWidth * panelHeight; i++) {
    out.data[i * 4] = 20;
    out.data[i * 4 + 1] = 23;
    out.data[i * 4 + 2] = 29;
    out.data[i * 4 + 3] = 255;
  }

  const sampleRgb = (src: PNG, nx: number, ny: number): [number, number, number] => {
    const cx = Math.max(0, Math.min(src.width - 1, Math.round(nx * (src.width - 1))));
    const cy = Math.max(0, Math.min(src.height - 1, Math.round(ny * (src.height - 1))));
    const idx = (cy * src.width + cx) * 4;
    return [src.data[idx]!, src.data[idx + 1]!, src.data[idx + 2]!];
  };

  const setOutPixel = (px: number, py: number, rgb: [number, number, number]) => {
    if (px < 0 || px >= panelWidth || py < 0 || py >= panelHeight) return;
    const idx = (py * panelWidth + px) * 4;
    out.data[idx] = rgb[0];
    out.data[idx + 1] = rgb[1];
    out.data[idx + 2] = rgb[2];
    out.data[idx + 3] = 255;
  };

  const drawTileLine = (
    tileX: number,
    tileY: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: [number, number, number],
  ) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    for (let s = 0; s <= steps; s++) {
      const px = Math.round(x0 + ((x1 - x0) * s) / steps);
      const py = Math.round(y0 + ((y1 - y0) * s) / steps);
      if (px >= 0 && px < TILE && py >= 0 && py < TILE) setOutPixel(tileX + px, tileY + py, color);
    }
  };

  const drawTilePoly = (
    tileX: number,
    tileY: number,
    cropBox: ImageBox,
    poly: ImagePoint[],
    color: [number, number, number],
  ) => {
    if (poly.length < 3) return;
    const cw = Math.max(1e-6, cropBox[2] - cropBox[0]);
    const ch = Math.max(1e-6, cropBox[3] - cropBox[1]);
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      const x0 = Math.round(((a[0] - cropBox[0]) / cw) * (TILE - 1));
      const y0 = Math.round(((a[1] - cropBox[1]) / ch) * (TILE - 1));
      const x1 = Math.round(((b[0] - cropBox[0]) / cw) * (TILE - 1));
      const y1 = Math.round(((b[1] - cropBox[1]) / ch) * (TILE - 1));
      drawTileLine(tileX, tileY, x0, y0, x1, y1, color);
    }
  };

  const drawTileBox = (tileX: number, tileY: number, cropBox: ImageBox, box: ImageBox, color: [number, number, number], thickness = 1) => {
    const cw = Math.max(1e-6, cropBox[2] - cropBox[0]);
    const ch = Math.max(1e-6, cropBox[3] - cropBox[1]);
    const x0 = Math.max(0, Math.min(TILE - 1, Math.round(((box[0] - cropBox[0]) / cw) * (TILE - 1))));
    const y0 = Math.max(0, Math.min(TILE - 1, Math.round(((box[1] - cropBox[1]) / ch) * (TILE - 1))));
    const x1 = Math.max(0, Math.min(TILE - 1, Math.round(((box[2] - cropBox[0]) / cw) * (TILE - 1))));
    const y1 = Math.max(0, Math.min(TILE - 1, Math.round(((box[3] - cropBox[1]) / ch) * (TILE - 1))));
    for (let t = 0; t < thickness; t++) {
      for (let x = x0; x <= x1; x++) {
        setOutPixel(tileX + x, tileY + Math.min(TILE - 1, y0 + t), color);
        setOutPixel(tileX + x, tileY + Math.max(0, y1 - t), color);
      }
      for (let y = y0; y <= y1; y++) {
        setOutPixel(tileX + Math.min(TILE - 1, x0 + t), tileY + y, color);
        setOutPixel(tileX + Math.max(0, x1 - t), tileY + y, color);
      }
    }
  };

  const renderDualContourTile = (
    tileX: number,
    tileY: number,
    refGray: Float32Array,
    renGray: Float32Array,
    refEdges: Uint8Array,
    renEdges: Uint8Array,
    tolPx: number,
  ) => {
    const distRen = chamferDistanceMap(renEdges, TILE, TILE);
    const distRef = chamferDistanceMap(refEdges, TILE, TILE);
    for (let ry = 0; ry < TILE; ry++) {
      for (let rx = 0; rx < TILE; rx++) {
        const k = ry * TILE + rx;
        const bg = Math.round(14 + 0.14 * renGray[k]! + 0.08 * refGray[k]!);
        let rgb: [number, number, number] = [bg, bg + 2, bg + 6];
        const isRef = refEdges[k] === 1;
        const isRen = renEdges[k] === 1;
        const refHit = isRef && distRen[k]! <= tolPx;
        const renHit = isRen && distRef[k]! <= tolPx;
        if ((isRef && isRen) || (refHit && renHit)) {
          rgb = [232, 255, 212];
        } else if (isRef && refHit) {
          rgb = [160, 250, 225];
        } else if (isRen && renHit) {
          rgb = [235, 210, 235];
        } else if (isRef) {
          rgb = [40, 235, 255];
        } else if (isRen) {
          rgb = [255, 68, 148];
        }
        setOutPixel(tileX + rx, tileY + ry, rgb);
      }
    }
  };

  const rows: LocalCropRowMeta[] = [];
  const cropTolPx = 3.0;
  for (const [idx, item] of effectiveItems.entries()) {
    const tbox = item.targetBox;
    const tw = tbox[2] - tbox[0];
    const th = tbox[3] - tbox[1];
    const padX = Math.max(0.03, tw * 0.12);
    const padY = Math.max(0.03, th * 0.12);
    let left = Math.max(0, tbox[0] - padX);
    let top = Math.max(0, tbox[1] - padY);
    let right = Math.min(1, tbox[2] + padX);
    let bottom = Math.min(1, tbox[3] + padY);
    if (!isolatedOnly && item.actualBox && isValidBox(item.actualBox)) {
      const maxSpanX = Math.min(1, tw * 1.8 + 0.08);
      const maxSpanY = Math.min(1, th * 1.8 + 0.08);
      const candLeft = Math.min(left, item.actualBox[0]);
      const candRight = Math.max(right, item.actualBox[2]);
      const candTop = Math.min(top, item.actualBox[1]);
      const candBottom = Math.max(bottom, item.actualBox[3]);
      if (candRight - candLeft <= maxSpanX) {
        left = Math.max(0, candLeft - 0.01);
        right = Math.min(1, candRight + 0.01);
      }
      if (candBottom - candTop <= maxSpanY) {
        top = Math.max(0, candTop - 0.01);
        bottom = Math.min(1, candBottom + 0.01);
      }
    }
    const cropBox: ImageBox = [
      Number(left.toFixed(4)),
      Number(top.toFixed(4)),
      Number(Math.max(left + 0.02, right).toFixed(4)),
      Number(Math.max(top + 0.02, bottom).toFixed(4)),
    ];
    const status = item.status ?? "passed";
    const rowY = idx * (TILE + GAP);
    const col0X = 0;
    const col1X = TILE + GAP;
    const col2X = (TILE + GAP) * 2;
    const col3X = (TILE + GAP) * 3;
    const col4X = isolatedOnly ? col1X : (TILE + GAP) * 4;

    const blitIsolatedThumb = (): { thumbCoverageRatio?: number; thumbBlank: boolean } => {
      const bg: [number, number, number] = [34, 38, 48];
      for (let ry = 0; ry < TILE; ry++) {
        for (let rx = 0; rx < TILE; rx++) {
          setOutPixel(col4X + rx, rowY + ry, bg);
        }
      }
      if (!item.isolatedThumbBytes?.length) {
        return { thumbBlank: false };
      }
      try {
        const thumb = PNG.sync.read(item.isolatedThumbBytes);
        let minX = thumb.width;
        let minY = thumb.height;
        let maxX = -1;
        let maxY = -1;
        let opaqueCount = 0;
        const totalPx = Math.max(1, thumb.width * thumb.height);
        for (let ty = 0; ty < thumb.height; ty++) {
          for (let tx = 0; tx < thumb.width; tx++) {
            const a = thumb.data[(ty * thumb.width + tx) * 4 + 3]!;
            if (a > 8) {
              opaqueCount++;
              if (tx < minX) minX = tx;
              if (ty < minY) minY = ty;
              if (tx > maxX) maxX = tx;
              if (ty > maxY) maxY = ty;
            }
          }
        }
        const thumbCoverageRatio = Number((opaqueCount / totalPx).toFixed(4));
        const thumbBlank = thumbCoverageRatio < 0.008;
        if (maxX < minX || maxY < minY) {
          minX = 0; minY = 0; maxX = thumb.width - 1; maxY = thumb.height - 1;
        }
        const contentW = Math.max(1, maxX - minX + 1);
        const contentH = Math.max(1, maxY - minY + 1);
        const pad = Math.round(Math.max(contentW, contentH) * 0.08);
        const srcX0 = Math.max(0, minX - pad);
        const srcY0 = Math.max(0, minY - pad);
        const srcX1 = Math.min(thumb.width - 1, maxX + pad);
        const srcY1 = Math.min(thumb.height - 1, maxY + pad);
        const srcW = Math.max(1, srcX1 - srcX0 + 1);
        const srcH = Math.max(1, srcY1 - srcY0 + 1);
        const scale = Math.min((TILE - 8) / srcW, (TILE - 8) / srcH);
        const dstW = Math.max(1, Math.round(srcW * scale));
        const dstH = Math.max(1, Math.round(srcH * scale));
        const offX = Math.floor((TILE - dstW) / 2);
        const offY = Math.floor((TILE - dstH) / 2);
        for (let dy = 0; dy < dstH; dy++) {
          const sy = Math.min(srcY1, srcY0 + Math.floor((dy / Math.max(1, dstH - 1)) * (srcH - 1)));
          for (let dx = 0; dx < dstW; dx++) {
            const sx = Math.min(srcX1, srcX0 + Math.floor((dx / Math.max(1, dstW - 1)) * (srcW - 1)));
            const idx = (sy * thumb.width + sx) * 4;
            const alpha = thumb.data[idx + 3]! / 255;
            if (alpha <= 0.01) continue;
            const r = Math.round(thumb.data[idx]! * alpha + bg[0] * (1 - alpha));
            const g = Math.round(thumb.data[idx + 1]! * alpha + bg[1] * (1 - alpha));
            const b = Math.round(thumb.data[idx + 2]! * alpha + bg[2] * (1 - alpha));
            setOutPixel(col4X + offX + dx, rowY + offY + dy, [r, g, b]);
          }
        }
        if (thumbBlank) {
          drawTileBox(col4X, rowY, [0, 0, 1, 1], [0, 0, 1, 1], [255, 68, 88], 3);
          drawTinyLabel(out, col4X + 6, rowY + 6, "BLANK", [255, 220, 220], [160, 24, 38], 2);
        }
        return { thumbCoverageRatio, thumbBlank };
      } catch {
        // Corrupt/non-PNG thumbnail falls back to neutral tile cleanly.
        return { thumbBlank: false };
      }
    };

    const computeMaskMetrics = (
      renderTileX?: number,
    ): { maskIoU?: number; refMaskCoverage?: number; maskExcessRatio?: number; maskBlank?: boolean; refMask: Uint8Array } => {
      const refMask = new Uint8Array(TILE * TILE);
      const renMask = new Uint8Array(TILE * TILE);
      const cw = Math.max(1e-6, cropBox[2] - cropBox[0]);
      const ch = Math.max(1e-6, cropBox[3] - cropBox[1]);
      const toLocalPoly = (poly: ImagePoint[]): ImagePoint[] =>
        poly.map(([u, v]) => [(u - cropBox[0]) / cw, (v - cropBox[1]) / ch]);
      const boxToPoly = (b: ImageBox): ImagePoint[] => [
        [b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]],
      ];
      const refPoly = item.targetPolygon && item.targetPolygon.length >= 3 ? item.targetPolygon : boxToPoly(tbox);
      fillPolygonOnMask(refMask, TILE, TILE, toLocalPoly(refPoly));
      const hasActualContour = Boolean(item.actualContour && item.actualContour.length >= 3);
      const hasActualValidBox = Boolean(item.actualBox && isValidBox(item.actualBox));
      const hasRenderMask = hasActualContour || hasActualValidBox;
      if (hasRenderMask) {
        const renPoly = hasActualContour ? item.actualContour! : boxToPoly(item.actualBox!);
        fillPolygonOnMask(renMask, TILE, TILE, toLocalPoly(renPoly));
      }
      const hasExplicitEmptyActual = Boolean(item.actualBox && !isValidBox(item.actualBox));
      const isMeasured = item.hasMeasurement === true || hasRenderMask || hasExplicitEmptyActual || item.status === "failed" || item.status === "unmeasurable";
      let refArea = 0;
      let renArea = 0;
      let inter = 0;
      for (let k = 0; k < TILE * TILE; k++) {
        const rf = refMask[k] === 1;
        const rn = renMask[k] === 1;
        if (rf) refArea++;
        if (rn) renArea++;
        if (rf && rn) inter++;
      }
      const union = refArea + renArea - inter;
      const maskIoU = isMeasured && union > 0 ? Number((inter / union).toFixed(3)) : isMeasured ? 0 : undefined;
      const refMaskCoverage = isMeasured && refArea > 0 ? Number((inter / refArea).toFixed(3)) : isMeasured ? 0 : undefined;
      const maskExcessRatio = isMeasured && renArea > 0 ? Number(((renArea - inter) / renArea).toFixed(3)) : undefined;
      const maskBlank = isMeasured ? (refArea > 0 && (refMaskCoverage ?? 0) === 0) : false;

      if (renderTileX !== undefined) {
        for (let ry = 0; ry < TILE; ry++) {
          const fy = ry / (TILE - 1);
          const ny = cropBox[1] + fy * (cropBox[3] - cropBox[1]);
          for (let rx = 0; rx < TILE; rx++) {
            const fx = rx / (TILE - 1);
            const nx = cropBox[0] + fx * (cropBox[2] - cropBox[0]);
            const base = refImg ? sampleRgb(refImg, nx, ny) : [30, 34, 44] as [number, number, number];
            const k = ry * TILE + rx;
            const rf = refMask[k] === 1;
            const rn = renMask[k] === 1;
            let r = Math.round(base[0] * 0.24 + 8);
            let g = Math.round(base[1] * 0.24 + 10);
            let b = Math.round(base[2] * 0.24 + 14);
            if (rf && rn) {
              r = Math.round(r * 0.3 + 72 * 0.7);
              g = Math.round(g * 0.3 + 240 * 0.7);
              b = Math.round(b * 0.3 + 128 * 0.7);
            } else if (rf) {
              r = Math.round(r * 0.4 + 36 * 0.6);
              g = Math.round(g * 0.4 + 215 * 0.6);
              b = Math.round(b * 0.4 + 255 * 0.6);
            } else if (rn) {
              r = Math.round(r * 0.4 + 255 * 0.6);
              g = Math.round(g * 0.4 + 72 * 0.6);
              b = Math.round(b * 0.4 + 138 * 0.6);
            }
            setOutPixel(renderTileX + rx, rowY + ry, [r, g, b]);
          }
        }
        if (item.targetPolygon && item.targetPolygon.length >= 3) {
          drawTilePoly(renderTileX, rowY, cropBox, item.targetPolygon, [42, 225, 255]);
        } else {
          drawTileBox(renderTileX, rowY, cropBox, tbox, [42, 225, 255], 1);
        }
        if (hasActualContour && item.actualContour) {
          drawTilePoly(renderTileX, rowY, cropBox, item.actualContour, [255, 86, 152]);
        } else if (hasActualValidBox && item.actualBox) {
          drawTileBox(renderTileX, rowY, cropBox, item.actualBox, [255, 86, 152], 1);
        }
        if (isMeasured) {
          const pct = Math.round((refMaskCoverage ?? 0) * 100);
          if (maskBlank || pct < 5) {
            drawTileBox(renderTileX, rowY, [0, 0, 1, 1], [0, 0, 1, 1], [255, 68, 88], 2);
            drawTinyLabel(out, renderTileX + 6, rowY + 6, `MISS ${pct}%`, [255, 220, 220], [160, 24, 38], 2);
          } else {
            drawTinyLabel(out, renderTileX + 6, rowY + 6, `MASK ${pct}%`, [220, 255, 230], [20, 56, 36], 2);
          }
        } else {
          drawTinyLabel(out, renderTileX + 6, rowY + 6, "NA", [200, 210, 225], [34, 40, 52], 2);
        }
      }
      return { maskIoU, refMaskCoverage, maskExcessRatio, maskBlank, refMask };
    };

    if (isolatedOnly) {
      const maskRes = computeMaskMetrics(showMaskCol ? col2X : undefined);
      const hasPolyTint = Boolean(item.targetPolygon && item.targetPolygon.length >= 3);
      for (let ry = 0; ry < TILE; ry++) {
        const fy = ry / (TILE - 1);
        const ny = cropBox[1] + fy * (cropBox[3] - cropBox[1]);
        for (let rx = 0; rx < TILE; rx++) {
          const fx = rx / (TILE - 1);
          const nx = cropBox[0] + fx * (cropBox[2] - cropBox[0]);
          const refRgb = refImg ? sampleRgb(refImg, nx, ny) : [34, 38, 48] as [number, number, number];
          if (hasPolyTint && maskRes.refMask[ry * TILE + rx] === 1) {
            setOutPixel(col0X + rx, rowY + ry, [
              Math.round(refRgb[0] * 0.84 + 42 * 0.16),
              Math.round(refRgb[1] * 0.84 + 225 * 0.16),
              Math.round(refRgb[2] * 0.84 + 255 * 0.16),
            ]);
          } else {
            setOutPixel(col0X + rx, rowY + ry, refRgb);
          }
        }
      }
      drawTileBox(col0X, rowY, cropBox, tbox, [42, 225, 255], 1);
      if (item.targetPolygon && item.targetPolygon.length >= 3) {
        drawTilePoly(col0X, rowY, cropBox, item.targetPolygon, [42, 225, 255]);
      }
      drawTinyLabel(out, col0X + 4, rowY + 4, String(offset + idx + 1), [255, 230, 110], [16, 20, 30], 2);
      const thumbRes = blitIsolatedThumb();
      const isBlankFailure = Boolean(thumbRes.thumbBlank || maskRes.maskBlank);
      rows.push({
        rowIndex: offset + idx + 1,
        nodeId: item.nodeId,
        label: item.label,
        targetBox: tbox,
        ...(item.actualBox ? { actualBox: item.actualBox } : {}),
        status: isBlankFailure ? "failed" : "passed",
        diagnosis: isBlankFailure ? "missing_or_unmeasurable" : "aligned",
        cropBox,
        ...(maskRes.maskIoU !== undefined ? { maskIoU: maskRes.maskIoU } : {}),
        ...(maskRes.refMaskCoverage !== undefined ? { refMaskCoverage: maskRes.refMaskCoverage } : {}),
        ...(maskRes.maskExcessRatio !== undefined ? { maskExcessRatio: maskRes.maskExcessRatio } : {}),
        ...(maskRes.maskBlank ? { maskBlank: true } : {}),
        ...(thumbRes.thumbCoverageRatio !== undefined ? { thumbCoverageRatio: thumbRes.thumbCoverageRatio } : {}),
        ...(thumbRes.thumbBlank ? { thumbBlank: true } : {}),
      });
      continue;
    }

    const refGray = new Float32Array(TILE * TILE);
    const renGray = new Float32Array(TILE * TILE);
    const refRgbTile = new Float32Array(TILE * TILE * 3);
    const renRgbTile = new Float32Array(TILE * TILE * 3);
    // Shape-normalized crop box tightly framing targetBox vs actualBox so Col 3 decouples geometry from placement.
    const shapeRefBox: ImageBox = [
      Math.max(0, tbox[0] - tw * 0.1),
      Math.max(0, tbox[1] - th * 0.1),
      Math.min(1, tbox[2] + tw * 0.1),
      Math.min(1, tbox[3] + th * 0.1),
    ];
    const hasActual = Boolean(item.actualBox && isValidBox(item.actualBox));
    const abox = hasActual ? item.actualBox! : tbox;
    const aw = Math.max(1e-4, abox[2] - abox[0]);
    const ah = Math.max(1e-4, abox[3] - abox[1]);
    const shapeRenBox: ImageBox = [
      Math.max(0, abox[0] - aw * 0.1),
      Math.max(0, abox[1] - ah * 0.1),
      Math.min(1, abox[2] + aw * 0.1),
      Math.min(1, abox[3] + ah * 0.1),
    ];
    const shapeRefGray = new Float32Array(TILE * TILE);
    const shapeRenGray = new Float32Array(TILE * TILE);
    const shapeRefRgbTile = new Float32Array(TILE * TILE * 3);
    const shapeRenRgbTile = new Float32Array(TILE * TILE * 3);

    for (let ry = 0; ry < TILE; ry++) {
      const fy = ry / (TILE - 1);
      const ny = cropBox[1] + fy * (cropBox[3] - cropBox[1]);
      const snyRef = shapeRefBox[1] + fy * (shapeRefBox[3] - shapeRefBox[1]);
      const snyRen = shapeRenBox[1] + fy * (shapeRenBox[3] - shapeRenBox[1]);
      for (let rx = 0; rx < TILE; rx++) {
        const fx = rx / (TILE - 1);
        const nx = cropBox[0] + fx * (cropBox[2] - cropBox[0]);
        const renderRgb = sampleRgb(renderImg, nx, ny);
        const refRgb = refImg ? sampleRgb(refImg, nx, ny) : renderRgb;
        setOutPixel(col0X + rx, rowY + ry, refRgb);
        setOutPixel(col1X + rx, rowY + ry, renderRgb);
        const k = ry * TILE + rx;
        const k3 = k * 3;
        refGray[k] = 0.2126 * refRgb[0] + 0.7152 * refRgb[1] + 0.0722 * refRgb[2];
        renGray[k] = 0.2126 * renderRgb[0] + 0.7152 * renderRgb[1] + 0.0722 * renderRgb[2];
        refRgbTile[k3] = refRgb[0]; refRgbTile[k3 + 1] = refRgb[1]; refRgbTile[k3 + 2] = refRgb[2];
        renRgbTile[k3] = renderRgb[0]; renRgbTile[k3 + 1] = renderRgb[1]; renRgbTile[k3 + 2] = renderRgb[2];

        const snxRef = shapeRefBox[0] + fx * (shapeRefBox[2] - shapeRefBox[0]);
        const snxRen = shapeRenBox[0] + fx * (shapeRenBox[2] - shapeRenBox[0]);
        const sRefRgb = refImg ? sampleRgb(refImg, snxRef, snyRef) : sampleRgb(renderImg, snxRef, snyRef);
        const sRenRgb = sampleRgb(renderImg, snxRen, snyRen);
        shapeRefGray[k] = 0.2126 * sRefRgb[0] + 0.7152 * sRefRgb[1] + 0.0722 * sRefRgb[2];
        shapeRenGray[k] = 0.2126 * sRenRgb[0] + 0.7152 * sRenRgb[1] + 0.0722 * sRenRgb[2];
        shapeRefRgbTile[k3] = sRefRgb[0]; shapeRefRgbTile[k3 + 1] = sRefRgb[1]; shapeRefRgbTile[k3 + 2] = sRefRgb[2];
        shapeRenRgbTile[k3] = sRenRgb[0]; shapeRenRgbTile[k3 + 1] = sRenRgb[1]; shapeRenRgbTile[k3 + 2] = sRenRgb[2];
      }
    }

    const poseRefEdges = extractStructuralEdgesFromRgb(refRgbTile, TILE, TILE);
    const poseRenEdges = extractStructuralEdgesFromRgb(renRgbTile, TILE, TILE);
    const shapeRefEdges = extractStructuralEdgesFromRgb(shapeRefRgbTile, TILE, TILE);
    const shapeRenEdges = extractStructuralEdgesFromRgb(shapeRenRgbTile, TILE, TILE);

    // Reinforce render edges with actualContour when available.
    if (item.actualContour && item.actualContour.length >= 4) {
      const cw = Math.max(1e-6, cropBox[2] - cropBox[0]);
      const ch = Math.max(1e-6, cropBox[3] - cropBox[1]);
      const localPosePoly: ImagePoint[] = item.actualContour.map(([u, v]) => [
        Math.max(0, Math.min(1, (u - cropBox[0]) / cw)),
        Math.max(0, Math.min(1, (v - cropBox[1]) / ch)),
      ]);
      rasterizePolygonOnMask(poseRenEdges.mask, TILE, TILE, localPosePoly, true);
      const sw = Math.max(1e-6, shapeRenBox[2] - shapeRenBox[0]);
      const sh = Math.max(1e-6, shapeRenBox[3] - shapeRenBox[1]);
      const localShapePoly: ImagePoint[] = item.actualContour.map(([u, v]) => [
        Math.max(0, Math.min(1, (u - shapeRenBox[0]) / sw)),
        Math.max(0, Math.min(1, (v - shapeRenBox[1]) / sh)),
      ]);
      rasterizePolygonOnMask(shapeRenEdges.mask, TILE, TILE, localShapePoly, true);
    }

    renderDualContourTile(col2X, rowY, refGray, renGray, poseRefEdges.mask, poseRenEdges.mask, cropTolPx);
    renderDualContourTile(col3X, rowY, shapeRefGray, shapeRenGray, shapeRefEdges.mask, shapeRenEdges.mask, cropTolPx);

    const thumbRes = hasIsolatedCol ? blitIsolatedThumb() : { thumbBlank: false };
    const maskRes = computeMaskMetrics(undefined);

    const hasRefEdges = Boolean(refImg) && poseRefEdges.edgeCount >= 16;
    const poseMetrics = hasRefEdges
      ? computeEdgeAlignmentMetrics(poseRefEdges.mask, poseRenEdges.mask, TILE, TILE, cropTolPx)
      : undefined;
    const shapeMetrics = hasRefEdges
      ? computeEdgeAlignmentMetrics(shapeRefEdges.mask, shapeRenEdges.mask, TILE, TILE, cropTolPx)
      : undefined;
    const shapeDecoupling = hasRefEdges || (item.targetPolygon && item.actualContour)
      ? computeLocalShapeDecoupling({
          tileSize: TILE,
          shapeRefBox,
          shapeRenBox,
          shapeRefEdges: shapeRefEdges.mask,
          shapeRenEdges: shapeRenEdges.mask,
          targetPolygon: item.targetPolygon,
          actualContour: item.actualContour,
          pcaEigenRatios: item.pcaEigenRatios,
          tolPx: cropTolPx,
        })
      : undefined;

    drawTileBox(col0X, rowY, cropBox, tbox, [42, 225, 255], 1);
    drawTileBox(col2X, rowY, cropBox, tbox, [42, 225, 255], 1);
    if (item.targetPolygon && item.targetPolygon.length >= 4) {
      drawTilePoly(col0X, rowY, cropBox, item.targetPolygon, [42, 225, 255]);
    }
    const statusColor: [number, number, number] = status === "passed" ? [255, 176, 41] : [255, 68, 68];
    if (hasActual && item.actualBox) {
      drawTileBox(col1X, rowY, cropBox, item.actualBox, statusColor, 1);
      drawTileBox(col2X, rowY, cropBox, item.actualBox, statusColor, 2);
      if (item.actualContour && item.actualContour.length >= 4) {
        drawTilePoly(col1X, rowY, cropBox, item.actualContour, status === "passed" ? [255, 210, 80] : [255, 56, 132]);
      }
      if (status !== "passed") {
        const cw = Math.max(1e-6, cropBox[2] - cropBox[0]);
        const ch = Math.max(1e-6, cropBox[3] - cropBox[1]);
        const ax = Math.round(((0.5 * (item.actualBox[0] + item.actualBox[2]) - cropBox[0]) / cw) * (TILE - 1));
        const ay = Math.round(((0.5 * (item.actualBox[1] + item.actualBox[3]) - cropBox[1]) / ch) * (TILE - 1));
        const tx = Math.round(((0.5 * (tbox[0] + tbox[2]) - cropBox[0]) / cw) * (TILE - 1));
        const ty = Math.round(((0.5 * (tbox[1] + tbox[3]) - cropBox[1]) / ch) * (TILE - 1));
        drawTileLine(col2X, rowY, ax, ay, tx, ty, [255, 224, 64]);
      }
    } else {
      drawTileBox(col2X, rowY, cropBox, cropBox, statusColor, 2);
    }
    drawTinyLabel(out, col0X + 4, rowY + 4, String(offset + idx + 1), [255, 230, 110], [16, 20, 30], 2);

    const computedDelta = item.alignmentDelta ?? (hasActual && item.actualBox ? computeAlignmentDelta(tbox, item.actualBox) : undefined);
    let diagnosis: LocalCropDiagnosis = "aligned";
    if (status === "unmeasurable" || !hasActual) {
      diagnosis = status === "passed" ? "aligned" : "missing_or_unmeasurable";
    } else if (status === "failed") {
      const poseF1 = poseMetrics?.edgeF1;
      const shapeF1 = shapeMetrics?.edgeF1;
      if (poseF1 !== undefined && shapeF1 !== undefined) {
        diagnosis = shapeF1 >= poseF1 + 0.12 && shapeF1 >= 0.45
          ? "placement_or_scale_drift"
          : "geometry_shape_mismatch";
      } else {
        diagnosis = computedDelta && (Math.abs(computedDelta.du) >= 0.04 || Math.abs(computedDelta.dv) >= 0.04 || Math.abs(computedDelta.scaleRatio - 1) >= 0.15)
          ? "placement_or_scale_drift"
          : "geometry_shape_mismatch";
      }
    } else if (shapeMetrics && shapeMetrics.edgeF1 < 0.36 && poseMetrics && poseMetrics.edgeF1 < 0.36) {
      diagnosis = "geometry_shape_mismatch";
    }

    rows.push({
      rowIndex: offset + idx + 1,
      nodeId: item.nodeId,
      label: item.label,
      cropBox,
      targetBox: tbox,
      ...(item.actualBox ? { actualBox: item.actualBox } : {}),
      status,
      ...(poseMetrics ? { poseEdgeF1: poseMetrics.edgeF1 } : {}),
      ...(shapeMetrics ? { shapeEdgeF1: shapeMetrics.edgeF1 } : {}),
      diagnosis,
      ...(shapeDecoupling ? { shapeDecoupling } : {}),
      ...(computedDelta ? { alignmentDelta: computedDelta } : {}),
      ...(maskRes.maskIoU !== undefined ? { maskIoU: maskRes.maskIoU } : {}),
      ...(maskRes.refMaskCoverage !== undefined ? { refMaskCoverage: maskRes.refMaskCoverage } : {}),
      ...(maskRes.maskExcessRatio !== undefined ? { maskExcessRatio: maskRes.maskExcessRatio } : {}),
      ...(maskRes.maskBlank ? { maskBlank: true } : {}),
      ...(thumbRes.thumbCoverageRatio !== undefined ? { thumbCoverageRatio: thumbRes.thumbCoverageRatio } : {}),
      ...(thumbRes.thumbBlank ? { thumbBlank: true } : {}),
    });
  }

  return { png: PNG.sync.write(out), rows, totalItems, offset, pageIndex, pageCount };
}

const BITMAP_FONT_3X5: Record<string, string[]> = {
  "0": ["111", "101", "101", "101", "111"],
  "1": ["010", "110", "010", "010", "111"],
  "2": ["111", "001", "111", "100", "111"],
  "3": ["111", "001", "111", "001", "111"],
  "4": ["101", "101", "111", "001", "001"],
  "5": ["111", "100", "111", "001", "111"],
  "6": ["111", "100", "111", "101", "111"],
  "7": ["111", "001", "001", "001", "001"],
  "8": ["111", "101", "111", "101", "111"],
  "9": ["111", "101", "111", "001", "111"],
  ".": ["000", "000", "000", "000", "010"],
  " ": ["000", "000", "000", "000", "000"],
  "%": ["101", "001", "010", "100", "101"],
  "A": ["010", "101", "111", "101", "101"],
  "B": ["110", "101", "110", "101", "110"],
  "I": ["111", "010", "010", "010", "111"],
  "K": ["101", "101", "110", "101", "101"],
  "L": ["100", "100", "100", "100", "111"],
  "M": ["101", "111", "111", "101", "101"],
  "N": ["111", "101", "101", "101", "101"],
  "S": ["011", "100", "010", "001", "110"],
};

function drawTinyLabel(img: PNG, x: number, y: number, text: string, fg: [number, number, number], bg: [number, number, number], scale = 2): void {
  const charW = 4 * scale;
  const totalW = text.length * charW + scale;
  const totalH = 5 * scale + 2 * scale;
  for (let dy = 0; dy < totalH; dy++) {
    const py = y + dy;
    if (py < 0 || py >= img.height) continue;
    for (let dx = 0; dx < totalW; dx++) {
      const px = x + dx;
      if (px < 0 || px >= img.width) continue;
      const idx = (py * img.width + px) * 4;
      img.data[idx] = Math.round(img.data[idx]! * 0.25 + bg[0] * 0.75);
      img.data[idx + 1] = Math.round(img.data[idx + 1]! * 0.25 + bg[1] * 0.75);
      img.data[idx + 2] = Math.round(img.data[idx + 2]! * 0.25 + bg[2] * 0.75);
      img.data[idx + 3] = 255;
    }
  }
  for (let i = 0; i < text.length; i++) {
    const glyph = BITMAP_FONT_3X5[text[i]!];
    if (!glyph) continue;
    const gx0 = x + scale + i * charW;
    const gy0 = y + scale;
    for (let row = 0; row < 5; row++) {
      for (let col = 0; col < 3; col++) {
        if (glyph[row]![col] !== "1") continue;
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            const px = gx0 + col * scale + sx;
            const py = gy0 + row * scale + sy;
            if (px < 0 || px >= img.width || py < 0 || py >= img.height) continue;
            const idx = (py * img.width + px) * 4;
            img.data[idx] = fg[0];
            img.data[idx + 1] = fg[1];
            img.data[idx + 2] = fg[2];
            img.data[idx + 3] = 255;
          }
        }
      }
    }
  }
}

export function buildReferenceGrid(referenceBytes: Buffer): Buffer {
  const image = PNG.sync.read(referenceBytes);
  const { width, height } = image;
  const blendPixel = (px: number, py: number, rgb: [number, number, number], alpha: number) => {
    if (px < 0 || px >= width || py < 0 || py >= height) return;
    const idx = (py * width + px) * 4;
    image.data[idx] = Math.round(image.data[idx]! * (1 - alpha) + rgb[0] * alpha);
    image.data[idx + 1] = Math.round(image.data[idx + 1]! * (1 - alpha) + rgb[1] * alpha);
    image.data[idx + 2] = Math.round(image.data[idx + 2]! * (1 - alpha) + rgb[2] * alpha);
    image.data[idx + 3] = 255;
  };
  for (let step = 1; step <= 9; step++) {
    const frac = step / 10;
    const major = step === 5;
    const col = Math.round(frac * (width - 1));
    const row = Math.round(frac * (height - 1));
    const rgb: [number, number, number] = major ? [255, 224, 96] : [180, 235, 255];
    const alpha = major ? 0.65 : 0.4;
    for (let y = 0; y < height; y++) blendPixel(col, y, rgb, alpha);
    for (let x = 0; x < width; x++) blendPixel(x, row, rgb, alpha);
    const label = `0.${step}`;
    const scale = Math.max(1, Math.min(2, Math.floor(Math.min(width, height) / 280)));
    drawTinyLabel(image, Math.min(width - 24, col + 2), 3, label, rgb, [16, 20, 28], scale);
    drawTinyLabel(image, 3, Math.min(height - 14, row + 2), label, rgb, [16, 20, 28], scale);
  }
  return PNG.sync.write(image);
}

export type PlanOverlayCoverage = {
  annotatedFrac: number;
  unannotatedHighContrastFrac: number;
  unannotatedHotspots: ImageBox[];
  legend: { index: number; nodeId: string; label: string; targetBox: ImageBox }[];
};

export function buildPlanOverlay(
  referenceBytes: Buffer,
  options: {
    inventory?: { nodeId: string; label: string; targetBox: ImageBox; layer: string }[];
    checks?: ReferenceCheck[];
    anchors?: { id: string; targetBox: ImageBox }[];
    appearanceTargets?: { id: string; targetBox: ImageBox; protectedBox: ImageBox }[];
  },
): { png: Buffer; coverage: PlanOverlayCoverage } {
  const image = PNG.sync.read(referenceBytes);
  const { width, height } = image;
  // Compute grayscale gradient on the clean reference BEFORE drawing overlays so coverage audit is accurate.
  const gray = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    gray[i] = 0.2126 * image.data[i * 4]! + 0.7152 * image.data[i * 4 + 1]! + 0.0722 * image.data[i * 4 + 2]!;
  }
  const annotatedBoxes: ImageBox[] = [];
  for (const item of options.inventory ?? []) {
    if (isValidBox(item.targetBox)) annotatedBoxes.push(item.targetBox);
  }
  for (const check of options.checks ?? []) {
    if (check.kind === "box" && isValidBox(check.targetBox)) annotatedBoxes.push(check.targetBox);
    else if (check.kind === "silhouette" && check.targetPolygon.length >= 4) {
      annotatedBoxes.push([
        Math.min(...check.targetPolygon.map((p) => p[0])),
        Math.min(...check.targetPolygon.map((p) => p[1])),
        Math.max(...check.targetPolygon.map((p) => p[0])),
        Math.max(...check.targetPolygon.map((p) => p[1])),
      ]);
    }
  }
  const COLS = 8, ROWS = 6;
  let coveredCells = 0;
  let unannotatedHighContrastCells = 0;
  const unannotatedCandidates: { box: ImageBox; energy: number }[] = [];
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const box: ImageBox = [
        Number((c / COLS).toFixed(3)),
        Number((r / ROWS).toFixed(3)),
        Number(((c + 1) / COLS).toFixed(3)),
        Number(((r + 1) / ROWS).toFixed(3)),
      ];
      const cx = (box[0] + box[2]) * 0.5;
      const cy = (box[1] + box[3]) * 0.5;
      const covered = annotatedBoxes.some((b) => cx >= b[0] && cx <= b[2] && cy >= b[1] && cy <= b[3]);
      if (covered) {
        coveredCells++;
        continue;
      }
      const x0 = Math.max(1, Math.floor(box[0] * width));
      const x1 = Math.min(width - 2, Math.ceil(box[2] * width));
      const y0 = Math.max(1, Math.floor(box[1] * height));
      const y1 = Math.min(height - 2, Math.ceil(box[3] * height));
      let gradSum = 0;
      let count = 0;
      for (let y = y0; y <= y1; y += 2) {
        for (let x = x0; x <= x1; x += 2) {
          const cur = gray[y * width + x]!;
          gradSum += Math.abs(gray[y * width + x + 1]! - cur) + Math.abs(gray[(y + 1) * width + x]! - cur);
          count++;
        }
      }
      const energy = count > 0 ? gradSum / (count * 255) : 0;
      if (energy >= 0.045) {
        unannotatedHighContrastCells++;
        unannotatedCandidates.push({ box, energy });
      }
    }
  }
  unannotatedCandidates.sort((a, b) => b.energy - a.energy);
  const unannotatedHotspots = unannotatedCandidates.slice(0, 3).map((item) => item.box);

  const pixel = ([x, y]: ImagePoint) => [
    Math.max(0, Math.min(width - 1, Math.round(x * (width - 1)))),
    Math.max(0, Math.min(height - 1, Math.round(y * (height - 1)))),
  ] as const;
  const stroke = (from: ImagePoint, to: ImagePoint, color: [number, number, number, number], thickness = 1) => {
    const [x, y] = pixel(from), [endX, endY] = pixel(to);
    const steps = Math.max(Math.abs(endX - x), Math.abs(endY - y), 1);
    for (let step = 0; step <= steps; step++) {
      const col = Math.round(x + (endX - x) * step / steps);
      const row = Math.round(y + (endY - y) * step / steps);
      for (let offset = -thickness; offset <= thickness; offset++) {
        if (col + offset >= 0 && col + offset < width) image.data.set(color, (row * width + col + offset) * 4);
        if (row + offset >= 0 && row + offset < height) image.data.set(color, ((row + offset) * width + col) * 4);
      }
    }
  };
  const drawRect = ([left, top, right, bottom]: ImageBox, color: [number, number, number, number], thickness = 1) => {
    stroke([left, top], [right, top], color, thickness);
    stroke([right, top], [right, bottom], color, thickness);
    stroke([right, bottom], [left, bottom], color, thickness);
    stroke([left, bottom], [left, top], color, thickness);
  };

  // Subtle 0.1 ticks along outer borders for coordinate sanity checking.
  for (let step = 1; step <= 9; step++) {
    const f = step / 10;
    stroke([f, 0], [f, 0.02], [200, 220, 240, 255], 0);
    stroke([0, f], [0.02, f], [200, 220, 240, 255], 0);
  }
  // Highlight unannotated high-contrast cells in dashed/thin red so omissions pop out.
  for (const box of unannotatedHotspots) {
    drawRect(box, [255, 72, 72, 255], 0);
  }
  // Inventory elements in amber with numeric indices.
  const legend: PlanOverlayCoverage["legend"] = [];
  const labelScale = Math.max(1, Math.min(2, Math.floor(Math.min(width, height) / 300)));
  for (const [idx, item] of (options.inventory ?? []).entries()) {
    if (!isValidBox(item.targetBox)) continue;
    drawRect(item.targetBox, [255, 196, 48, 255], 1);
    const [px, py] = pixel([item.targetBox[0], item.targetBox[1]]);
    drawTinyLabel(image, px + 2, py + 2, String(idx + 1), [255, 220, 96], [20, 18, 12], labelScale);
    legend.push({ index: idx + 1, nodeId: item.nodeId, label: item.label, targetBox: item.targetBox });
  }
  // Reference anchors in pale blue-white.
  for (const anchor of options.anchors ?? []) {
    if (isValidBox(anchor.targetBox)) drawRect(anchor.targetBox, [160, 200, 255, 255], 0);
  }
  // Reference checks in crisp cyan.
  for (const check of options.checks ?? []) {
    if (check.kind === "silhouette" && check.targetPolygon.length >= 4) {
      for (let i = 0; i < check.targetPolygon.length; i++) {
        stroke(check.targetPolygon[i]!, check.targetPolygon[(i + 1) % check.targetPolygon.length]!, [42, 225, 255, 255], 1);
      }
    } else if (check.kind === "box" && isValidBox(check.targetBox)) {
      drawRect(check.targetBox, [42, 225, 255, 255], 1);
    } else if (check.kind === "edge") {
      for (let i = 1; i < check.target.length; i++) {
        stroke(check.target[i - 1]!, check.target[i]!, [42, 225, 255, 255], 1);
      }
    } else if (check.kind === "point") {
      const [x, y] = check.target;
      const dx = 6 / width, dy = 6 / height;
      stroke([Math.max(0, x - dx), y], [Math.min(1, x + dx), y], [42, 225, 255, 255], 1);
      stroke([x, Math.max(0, y - dy)], [x, Math.min(1, y + dy)], [42, 225, 255, 255], 1);
    }
  }
  // Appearance targets: targetBox in green, protectedBox in magenta.
  for (const target of options.appearanceTargets ?? []) {
    if (isValidBox(target.targetBox)) drawRect(target.targetBox, [64, 235, 110, 255], 1);
    if (isValidBox(target.protectedBox)) drawRect(target.protectedBox, [235, 96, 220, 255], 1);
  }

  return {
    png: PNG.sync.write(image),
    coverage: {
      annotatedFrac: Number((coveredCells / (COLS * ROWS)).toFixed(3)),
      unannotatedHighContrastFrac: Number((unannotatedHighContrastCells / (COLS * ROWS)).toFixed(3)),
      unannotatedHotspots,
      legend,
    },
  };
}

export function buildAssetPreflightPanel(
  refCropBytes: Buffer | undefined,
  viewTileBytes: Buffer[],
): Buffer {
  const TILE = 224;
  const GAP = 8;
  const tiles: (PNG | undefined)[] = [];
  if (refCropBytes) {
    try { tiles.push(PNG.sync.read(refCropBytes)); } catch { tiles.push(undefined); }
  }
  for (const buf of viewTileBytes) {
    try { tiles.push(PNG.sync.read(buf)); } catch { tiles.push(undefined); }
  }
  const cols = Math.max(1, tiles.length);
  const width = cols * TILE + Math.max(0, cols - 1) * GAP;
  const height = TILE;
  const out = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    out.data[i * 4] = 22;
    out.data[i * 4 + 1] = 25;
    out.data[i * 4 + 2] = 31;
    out.data[i * 4 + 3] = 255;
  }
  for (const [colIdx, src] of tiles.entries()) {
    if (!src) continue;
    const xOffset = colIdx * (TILE + GAP);
    const scale = Math.min(TILE / Math.max(1, src.width), TILE / Math.max(1, src.height));
    const drawW = Math.max(1, Math.round(src.width * scale));
    const drawH = Math.max(1, Math.round(src.height * scale));
    const padX = Math.floor((TILE - drawW) / 2);
    const padY = Math.floor((TILE - drawH) / 2);
    for (let y = 0; y < drawH; y++) {
      const sy = Math.min(src.height - 1, Math.floor((y / drawH) * src.height));
      for (let x = 0; x < drawW; x++) {
        const sx = Math.min(src.width - 1, Math.floor((x / drawW) * src.width));
        const srcIdx = (sy * src.width + sx) * 4;
        const dstIdx = ((padY + y) * width + (xOffset + padX + x)) * 4;
        out.data[dstIdx] = src.data[srcIdx]!;
        out.data[dstIdx + 1] = src.data[srcIdx + 1]!;
        out.data[dstIdx + 2] = src.data[srcIdx + 2]!;
        out.data[dstIdx + 3] = 255;
      }
    }
    // Cyan border around reference crop (col 0 when present), subtle gray border around GLB views.
    const border: [number, number, number] = refCropBytes && colIdx === 0 ? [42, 225, 255] : [110, 125, 145];
    for (let x = 0; x < TILE; x++) {
      for (const y of [0, TILE - 1]) {
        const idx = (y * width + xOffset + x) * 4;
        out.data[idx] = border[0]; out.data[idx + 1] = border[1]; out.data[idx + 2] = border[2]; out.data[idx + 3] = 255;
      }
    }
    for (let y = 0; y < TILE; y++) {
      for (const x of [0, TILE - 1]) {
        const idx = (y * width + xOffset + x) * 4;
        out.data[idx] = border[0]; out.data[idx + 1] = border[1]; out.data[idx + 2] = border[2]; out.data[idx + 3] = 255;
      }
    }
  }
  return PNG.sync.write(out);
}
