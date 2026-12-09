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
      return {
        ...common,
        ...(isValidBox(capture.actualBox) ? { actualBox: capture.actualBox } : {}),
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
      return {
        ...common,
        actualBox,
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

export type LocalCropItem = {
  nodeId: string;
  label: string;
  targetBox: ImageBox;
  actualBox?: ImageBox;
  status?: "passed" | "failed" | "unmeasurable";
};

export type LocalCropRowMeta = {
  rowIndex: number;
  nodeId: string;
  label: string;
  cropBox: ImageBox;
  targetBox: ImageBox;
  actualBox?: ImageBox;
  status: "passed" | "failed" | "unmeasurable";
};

export function buildLocalCropsPanel(
  referenceBytes: Buffer | undefined,
  renderBytes: Buffer,
  items: LocalCropItem[],
  options: { offset?: number; limit?: number } = {},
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

  const TILE = 160;
  const GAP = 8;
  const panelWidth = TILE * 3 + GAP * 2;
  const panelHeight = effectiveItems.length * TILE + Math.max(0, effectiveItems.length - 1) * GAP;
  const out = new PNG({ width: panelWidth, height: panelHeight });
  for (let i = 0; i < panelWidth * panelHeight; i++) {
    out.data[i * 4] = 24;
    out.data[i * 4 + 1] = 26;
    out.data[i * 4 + 2] = 30;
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

  const rows: LocalCropRowMeta[] = [];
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
    if (item.actualBox && isValidBox(item.actualBox)) {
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

    for (let ry = 0; ry < TILE; ry++) {
      const ny = cropBox[1] + (ry / (TILE - 1)) * (cropBox[3] - cropBox[1]);
      for (let rx = 0; rx < TILE; rx++) {
        const nx = cropBox[0] + (rx / (TILE - 1)) * (cropBox[2] - cropBox[0]);
        const renderRgb = sampleRgb(renderImg, nx, ny);
        const refRgb = refImg ? sampleRgb(refImg, nx, ny) : renderRgb;
        const blendRgb: [number, number, number] = [
          Math.round(0.45 * refRgb[0] + 0.55 * renderRgb[0]),
          Math.round(0.45 * refRgb[1] + 0.55 * renderRgb[1]),
          Math.round(0.45 * refRgb[2] + 0.55 * renderRgb[2]),
        ];
        setOutPixel(col0X + rx, rowY + ry, refRgb);
        setOutPixel(col1X + rx, rowY + ry, renderRgb);
        setOutPixel(col2X + rx, rowY + ry, blendRgb);
      }
    }

    drawTileBox(col0X, rowY, cropBox, tbox, [42, 225, 255], 1);
    drawTileBox(col2X, rowY, cropBox, tbox, [42, 225, 255], 1);
    const statusColor: [number, number, number] = status === "passed" ? [255, 176, 41] : [255, 68, 68];
    if (item.actualBox && isValidBox(item.actualBox)) {
      drawTileBox(col1X, rowY, cropBox, item.actualBox, statusColor, 1);
      drawTileBox(col2X, rowY, cropBox, item.actualBox, statusColor, 2);
    } else {
      drawTileBox(col2X, rowY, cropBox, cropBox, statusColor, 2);
    }

    rows.push({
      rowIndex: offset + idx + 1,
      nodeId: item.nodeId,
      label: item.label,
      cropBox,
      targetBox: tbox,
      ...(item.actualBox ? { actualBox: item.actualBox } : {}),
      status,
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
