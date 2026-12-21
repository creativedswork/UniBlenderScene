import { existsSync, readFileSync } from "node:fs";
import { PNG } from "pngjs";
import type { ReferenceConsistency } from "./reference-checks.js";
import type { CalibratedCameraRig, GeometryRegime, RegimeDetectionResult } from "./reference-perception.js";
import type { ImageBox, REFERENCE_ASSETS, SceneNode } from "./store.js";

export type DepthMap = {
  width: number;
  height: number;
  values: Float32Array;
};

export type SensitivityHint = {
  param: string;
  delta: string;
  expectedLossDelta: number;
  hint: string;
};

export type CausalRoutingHint = {
  priority: "camera_intrinsics" | "support_surface" | "subject_depth_order" | "local_shape" | "aligned";
  preferOptimizeCamerasFirst: boolean;
  action: string;
};

export type BlenderDepthCaptureMeta = {
  reference: string;
  camera?: string;
  width?: number;
  height?: number;
  overheadView?: boolean;
  depthFile?: string;
  binaryFile?: string;
  validFraction?: number;
  minDepth?: number | null;
  maxDepth?: number | null;
  nodeIds?: string[];
  cameraRig?: CalibratedCameraRig;
  sensitivityHints?: SensitivityHint[];
  reason?: string;
};

export type BlenderDepthCaptureData = {
  reference: string;
  camera?: string;
  width: number;
  height: number;
  overheadView?: boolean;
  clipStart?: number;
  clipEnd?: number;
  validFraction: number;
  minDepth?: number | null;
  maxDepth?: number | null;
  nodeIds: string[];
  depths: number[] | Float32Array;
  nodeIndices: number[] | Int16Array;
  binaryFile?: string;
  format?: string;
};

export type DepthAlignmentSeverity = "aligned" | "moderate_drift" | "severe_mismatch";

export type DepthHotspotReason =
  | "too_close"
  | "too_far"
  | "missing_occlusion_mass"
  | "excess_foreground_occlusion"
  | "slope_mismatch";

export type DepthLayer = "near" | "mid" | "far";

export type DepthLayerMetric = {
  layer: DepthLayer;
  pixelFraction: number;
  signedDelta: number;
  mae: number;
};

export type SkylineSegmentDiagnostic = {
  zone: "far_left" | "left_mid" | "center" | "right_mid" | "far_right";
  uRange: [number, number];
  refY: number;
  renderY: number;
  deltaY: number;
  status: "aligned" | "too_high" | "too_low";
  hint: string;
};

export type DepthResidualHotspot = {
  id: string;
  row: number;
  col: number;
  box: ImageBox;
  mae: number;
  signedDelta: number;
  reason: DepthHotspotReason;
  layer?: DepthLayer;
  nodeIds: string[];
};

export type PerspectiveStatus =
  | "aligned"
  | "compressed_telephoto_or_high_camera"
  | "exaggerated_wide_or_low_camera";

export type PerspectiveDiagnosis = {
  status: PerspectiveStatus;
  layerSpreadDelta: number;
  renderDepthRatio: number;
  refDepthRatio?: number;
  compressionFactor?: number;
  renderNearP10Meters?: number;
  renderFarP90Meters?: number;
  siLogRmse?: number;
  affineShift?: number;
  hint: string;
};

export type DepthOrderingViolation = {
  frontNodeId: string;
  backNodeId: string;
  refGap: number;
  renderGap: number;
  frontMedianMeters?: number;
  backMedianMeters?: number;
  hint: string;
};

export type NodeDepthDiagnostic = {
  nodeId: string;
  pixelFraction: number;
  meanRefDepth: number;
  meanRenderDepth: number;
  medianRenderMeters?: number;
  signedDelta: number;
  mae: number;
  status: "aligned" | "too_close" | "too_far" | "missing";
  hint: string;
};

export type DepthBandMetric = {
  band: "top" | "mid" | "bottom" | "left" | "center" | "right";
  signedDelta: number;
  mae: number;
};

export type DepthNormalMetrics = {
  cosineSim: number;
  meanAngleDeg: number;
  worstRegionAngleDeg?: number;
  worstRegionBox?: ImageBox;
};

export type DepthEdgeEdtMetrics = {
  edgePrecision: number;
  edgeRecall: number;
  edgeF1: number;
  chamferRefToRenderPx: number;
  chamferRenderToRefPx: number;
  meanChamferPx: number;
  refEdgeCount: number;
  renderEdgeCount: number;
};

export type TJunctionViolation = {
  nodeA: string;
  nodeB: string;
  refDelta: number;
  renderDelta: number;
  boundaryPixels: number;
  hint: string;
};

export type FrameEdgeCropDiagnostic = {
  edge: "top" | "bottom" | "left" | "right";
  refOccupancy: number;
  renderOccupancy: number;
  delta: number;
  status: "aligned" | "missing_edge_crop" | "excess_edge_crop";
  hint: string;
};

export type ViewDepthMetrics = {
  reference: typeof REFERENCE_ASSETS[number];
  camera?: string;
  estimator: string;
  width: number;
  height: number;
  isStructuredDepth: boolean;
  regime?: GeometryRegime;
  regimeDetail?: RegimeDetectionResult;
  validFraction: number;
  pearsonR: number;
  spearmanRho: number;
  mae: number;
  rmse: number;
  siLogRmse?: number;
  gradientMae: number;
  gradientCorrelation: number;
  normalCosineSim?: number;
  normalMetrics?: DepthNormalMetrics;
  depthEdgeMetrics?: DepthEdgeEdtMetrics;
  overexposedFraction?: number;
  tJunctionViolations?: TJunctionViolation[];
  frameEdgeCrop?: FrameEdgeCropDiagnostic[];
  skylineComparable: boolean;
  skylineMae?: number;
  skylineMaxError?: number;
  skylineBias?: number;
  skylineSegments?: SkylineSegmentDiagnostic[];
  bands: DepthBandMetric[];
  layerMetrics?: DepthLayerMetric[];
  perspectiveDiagnosis?: PerspectiveDiagnosis;
  orderingViolations?: DepthOrderingViolation[];
  ignoredFraction?: number;
  ignoredBoxes?: ImageBox[];
  excludedNodeIds?: string[];
  topDepthHotspots: DepthResidualHotspot[];
  nodeDiagnostics: NodeDepthDiagnostic[];
  sensitivityHints?: SensitivityHint[];
  causalRouting?: CausalRoutingHint;
  severity: DepthAlignmentSeverity;
  summary: string;
};

export type DepthComparisonResult = {
  metrics: ViewDepthMetrics;
  refNorm: Float32Array;
  renderAligned: Float32Array;
  refPerceptual?: Float32Array;
  renderPerceptual?: Float32Array;
  refDepthEdt?: Float32Array;
  ignoredMask?: Uint8Array;
  refSkyline?: number[];
  renderSkyline?: number[];
};

export type DepthCaptureView = {
  reference: string;
  image: string;
  render: string;
  camera?: string;
  output: string;
  alignedReferencePng?: string;
  refDepthCompact?: { width: number; height: number; values: number[] };
};

export function readBlenderDepthCapture(depthFile: string): BlenderDepthCaptureData | null {
  try {
    const raw = JSON.parse(readFileSync(depthFile, "utf8")) as Partial<BlenderDepthCaptureData>;
    if (!raw.width || !raw.height) return null;
    if (raw.format === "bin_f32_i16_v1" && raw.binaryFile && existsSync(raw.binaryFile)) {
      const buf = readFileSync(raw.binaryFile);
      const magic = buf.subarray(0, 4).toString("ascii");
      if (magic !== "UBD1" || buf.byteLength < 12) return null;
      const width = buf.readUInt32LE(4);
      const height = buf.readUInt32LE(8);
      const n = width * height;
      const depthsBytes = n * 4;
      const idxBytes = n * 2;
      if (buf.byteLength < 12 + depthsBytes + idxBytes) return null;
      const depths = new Float32Array(n);
      for (let i = 0; i < n; i++) depths[i] = buf.readFloatLE(12 + i * 4);
      const nodeIndices = new Int16Array(n);
      const idxOff = 12 + depthsBytes;
      for (let i = 0; i < n; i++) nodeIndices[i] = buf.readInt16LE(idxOff + i * 2);
      return {
        reference: raw.reference ?? "reference",
        camera: raw.camera,
        width,
        height,
        overheadView: raw.overheadView,
        clipStart: raw.clipStart,
        clipEnd: raw.clipEnd,
        validFraction: raw.validFraction ?? 0,
        minDepth: raw.minDepth,
        maxDepth: raw.maxDepth,
        nodeIds: Array.isArray(raw.nodeIds) ? raw.nodeIds : [],
        depths,
        nodeIndices,
        binaryFile: raw.binaryFile,
        format: raw.format,
      };
    }
    if (!Array.isArray(raw.depths) || !Array.isArray(raw.nodeIndices)) return null;
    return raw as BlenderDepthCaptureData;
  } catch {
    return null;
  }
}

export function deriveCausalRouting(metrics: Pick<
  ViewDepthMetrics,
  "severity" | "regime" | "perspectiveDiagnosis" | "skylineComparable" | "skylineMae" | "normalCosineSim" | "orderingViolations" | "tJunctionViolations" | "nodeDiagnostics" | "depthEdgeMetrics" | "sensitivityHints"
>): CausalRoutingHint {
  const hasPerspective = Boolean(metrics.perspectiveDiagnosis && metrics.perspectiveDiagnosis.status !== "aligned");
  const hasSevereSkyline = Boolean(metrics.skylineComparable && (metrics.skylineMae ?? 0) >= 0.08);
  const hasStrongCameraSensitivity = Boolean(
    metrics.sensitivityHints?.some((hint) => hint.param.startsWith("camera.") && hint.expectedLossDelta <= -0.01),
  );
  const signedDrifts = metrics.nodeDiagnostics.filter((n) => n.status === "too_close" || n.status === "too_far");
  const hasUniformSubjectDrift = signedDrifts.length >= 2 && new Set(signedDrifts.map((n) => n.status)).size === 1;
  const hasOrdering = (metrics.orderingViolations?.length ?? 0) > 0 || (metrics.tJunctionViolations?.length ?? 0) > 0;
  const hasNodeDrift = metrics.nodeDiagnostics.some((n) => n.status !== "aligned");

  if (metrics.severity === "aligned" && !hasPerspective && !hasSevereSkyline && !hasStrongCameraSensitivity && !hasOrdering && !hasNodeDrift) {
    return {
      priority: "aligned",
      preferOptimizeCamerasFirst: false,
      action: "Depth, perspective, and ordering are aligned; proceed to final visual checks or downstream stages.",
    };
  }
  if (hasPerspective || hasSevereSkyline || hasStrongCameraSensitivity || hasUniformSubjectDrift) {
    return {
      priority: "camera_intrinsics",
      preferOptimizeCamerasFirst: true,
      action: "Lock camera pose & focal length first via scene_optimize(optimizeCameras=true) before adjusting individual objects.",
    };
  }
  const hasNormalMismatch = metrics.normalCosineSim !== undefined && metrics.normalCosineSim < 0.78;
  if (hasNormalMismatch) {
    return {
      priority: "support_surface",
      preferOptimizeCamerasFirst: false,
      action: "Repair support surface slope/wall orientation (or run scene_optimize with deformMode='rbf_surface') before fine object edits.",
    };
  }
  if (hasOrdering || hasNodeDrift) {
    return {
      priority: "subject_depth_order",
      preferOptimizeCamerasFirst: false,
      action: "Fix discrete subject depth placement & front-back occlusion order (use scene_utils.ray_slide_node or scene_optimize with isoPrimaryRaySlide=true for multi-view).",
    };
  }
  return {
    priority: "local_shape",
    preferOptimizeCamerasFirst: false,
    action: "Refine local silhouettes and contours (check local_crops shapeDecoupling or run scene_optimize with deformMode='ffd_lattice').",
  };
}

export function depthCaptureCode(
  views: DepthCaptureView[],
  graph: SceneNode[],
  checkpoint: string,
  maxEdge = 240,
): string {
  if (!views.length) return "";
  const runtime = readFileSync(new URL("../../runtime/blender/depth_capture.py", import.meta.url), "utf8");
  const compactGraph = graph.map((node) => ({
    id: node.id,
    parentId: node.parentId,
    sceneRole: node.sceneRole,
    blenderObjectNames: node.blenderObjectNames,
  }));
  const request = JSON.stringify({ views, graph: compactGraph, checkpoint, maxEdge });
  return `
import json as _depth_json, types as _depth_types
_depth_capture_mod = _depth_types.ModuleType('scene_depth_capture')
exec(compile(${JSON.stringify(runtime)}, '<scene-depth-capture>', 'exec'), _depth_capture_mod.__dict__)
result["depthCaptures"] = _depth_capture_mod.capture(_depth_json.loads(${JSON.stringify(request)}))
`;
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

const PERCEPTUAL_DISPARITY_K = 10;
const PERCEPTUAL_DISPARITY_DENOM = Math.log1p(PERCEPTUAL_DISPARITY_K);

// Log-compress relative disparity so near-camera scatter/foreground does not crush mid/far hero
// structures (castle, windmill, cliffs) into the invisible <0.08 bottom end of [0, 1].
function toPerceptualDisparity(value: number): number {
  return Math.log1p(clamp01(value) * PERCEPTUAL_DISPARITY_K) / PERCEPTUAL_DISPARITY_DENOM;
}

function percentileSorted(sorted: Float32Array, fraction: number): number {
  if (!sorted.length) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(fraction * (sorted.length - 1))));
  return sorted[idx]!;
}

export function resampleDepthMap(src: DepthMap, targetWidth: number, targetHeight: number): Float32Array {
  if (src.width === targetWidth && src.height === targetHeight) {
    return new Float32Array(src.values);
  }
  const out = new Float32Array(targetWidth * targetHeight);
  const sw = src.width;
  const sh = src.height;
  for (let y = 0; y < targetHeight; y++) {
    const sy = ((y + 0.5) / targetHeight) * sh - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(sh - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let x = 0; x < targetWidth; x++) {
      const sx = ((x + 0.5) / targetWidth) * sw - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(sw - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));
      const v00 = src.values[y0 * sw + x0]!;
      const v10 = src.values[y0 * sw + x1]!;
      const v01 = src.values[y1 * sw + x0]!;
      const v11 = src.values[y1 * sw + x1]!;
      const top = v00 + (v10 - v00) * fx;
      const bot = v01 + (v11 - v01) * fx;
      out[y * targetWidth + x] = top + (bot - top) * fy;
    }
  }
  return out;
}

function pearsonCorrelation(a: Float32Array, b: Float32Array): number {
  const n = a.length;
  if (n < 2) return 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i]!;
    sumB += b[i]!;
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let varA = 0;
  let varB = 0;
  let cov = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - meanA;
    const db = b[i]! - meanB;
    varA += da * da;
    varB += db * db;
    cov += da * db;
  }
  const denom = Math.sqrt(varA * varB);
  if (denom <= 1e-12) return 0;
  return Math.max(-1, Math.min(1, cov / denom));
}

function rankArray(values: Float32Array): Float32Array {
  const n = values.length;
  const indices = new Uint32Array(n);
  for (let i = 0; i < n; i++) indices[i] = i;
  indices.sort((i, j) => values[i]! - values[j]!);
  const ranks = new Float32Array(n);
  let i = 0;
  while (i < n) {
    let j = i + 1;
    const v = values[indices[i]!]!;
    while (j < n && values[indices[j]!] === v) j++;
    const avgRank = 0.5 * (i + j - 1);
    for (let k = i; k < j; k++) ranks[indices[k]!] = avgRank;
    i = j;
  }
  return ranks;
}

function spearmanCorrelation(a: Float32Array, b: Float32Array, stride = 1): number {
  const step = Math.max(1, stride);
  const count = Math.ceil(a.length / step);
  if (count < 4) return 0;
  const subA = new Float32Array(count);
  const subB = new Float32Array(count);
  let out = 0;
  for (let i = 0; i < a.length && out < count; i += step, out++) {
    subA[out] = a[i]!;
    subB[out] = b[i]!;
  }
  return pearsonCorrelation(rankArray(subA), rankArray(subB));
}

function fitAffineHuber(
  x: Float32Array,
  y: Float32Array,
  iterations = 4,
  baseWeights?: Float32Array,
): { scale: number; shift: number; rawScale: number } {
  const n = x.length;
  const weights = new Float32Array(n);
  if (baseWeights) {
    weights.set(baseWeights);
  } else {
    weights.fill(1);
  }
  let scale = 1;
  let shift = 0;
  let rawScale = 0;

  for (let iter = 0; iter < iterations; iter++) {
    let wSum = 0;
    let wx = 0;
    let wy = 0;
    for (let i = 0; i < n; i++) {
      const w = weights[i]!;
      if (w <= 0) continue;
      wSum += w;
      wx += w * x[i]!;
      wy += w * y[i]!;
    }
    if (wSum <= 1e-9) return { scale: 0, shift: 0, rawScale: 0 };
    const meanX = wx / wSum;
    const meanY = wy / wSum;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      const w = weights[i]!;
      if (w <= 0) continue;
      const dx = x[i]! - meanX;
      num += w * dx * (y[i]! - meanY);
      den += w * dx * dx;
    }
    rawScale = den > 1e-12 ? num / den : 0;
    scale = Math.max(0, rawScale);
    shift = meanY - scale * meanX;

    if (iter + 1 < iterations) {
      const delta = 0.12;
      for (let i = 0; i < n; i++) {
        const bw = baseWeights ? baseWeights[i]! : 1;
        if (bw <= 0) {
          weights[i] = 0;
          continue;
        }
        const resid = Math.abs(scale * x[i]! + shift - y[i]!);
        weights[i] = bw * (resid <= delta ? 1 : delta / resid);
      }
    }
  }
  return { scale, shift, rawScale };
}

function trimmedMean(values: number[], trimFraction = 0.1): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const trim = Math.floor(sorted.length * trimFraction);
  const start = Math.min(trim, Math.floor((sorted.length - 1) / 2));
  const end = Math.max(start + 1, sorted.length - start);
  let sum = 0;
  for (let i = start; i < end; i++) sum += sorted[i]!;
  return sum / (end - start);
}

function computeGradients(grid: Float32Array, width: number, height: number): { gx: Float32Array; gy: Float32Array } {
  const n = width * height;
  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      const tl = grid[(y - 1) * width + x - 1]!;
      const t = grid[(y - 1) * width + x]!;
      const tr = grid[(y - 1) * width + x + 1]!;
      const ml = grid[y * width + x - 1]!;
      const mr = grid[y * width + x + 1]!;
      const bl = grid[(y + 1) * width + x - 1]!;
      const b = grid[(y + 1) * width + x]!;
      const br = grid[(y + 1) * width + x + 1]!;
      gx[idx] = (-tl + tr - 2 * ml + 2 * mr - bl + br) * 0.25;
      gy[idx] = (-tl - 2 * t - tr + bl + 2 * b + br) * 0.25;
    }
  }
  return { gx, gy };
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : 0.5 * (sorted[mid - 1]! + sorted[mid]!);
}

// ---------------------------------------------------------------------------
// M01: Auto Geometry Regime Detection (open_sky / enclosed_or_tabletop / overhead)
// ---------------------------------------------------------------------------

export function detectGeometryRegime(
  refNorm: Float32Array,
  depths: ArrayLike<number>,
  width: number,
  height: number,
  overheadView: boolean,
  skyComparable: boolean,
  ignoredMask?: Uint8Array,
): RegimeDetectionResult {
  const n = width * height;
  const topRows = Math.max(2, Math.floor(height * 0.06));
  let topSkyCount = 0;
  let topTotal = 0;
  for (let y = 0; y < topRows; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (ignoredMask?.[idx]) continue;
      topTotal++;
      if (refNorm[idx]! <= 0.12) topSkyCount++;
    }
  }
  const topSkyFraction = round4(topSkyCount / Math.max(1, topTotal));

  // Detect enclosed ceiling/tabletop wall gradient in top 22% band:
  // Open sky has flat ~0 disparity across top band; an indoor ceiling or tabletop backdrop
  // has significant disparity variance or steadily increasing/decreasing depth along Y.
  const ceilRows = Math.max(4, Math.floor(height * 0.22));
  const rowMeans: number[] = [];
  let renderTopHit = 0;
  let renderTopCount = 0;
  for (let y = 0; y < ceilRows; y++) {
    let sum = 0;
    let cnt = 0;
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (ignoredMask?.[idx]) continue;
      sum += refNorm[idx]!;
      cnt++;
      if (y < topRows) {
        renderTopCount++;
        if ((depths[idx] ?? 0) > 0) renderTopHit++;
      }
    }
    if (cnt > 0) rowMeans.push(sum / cnt);
  }
  let topMeanFirst = rowMeans.length >= 2 ? rowMeans[0]! : 0;
  let topMeanLast = rowMeans.length >= 2 ? rowMeans[rowMeans.length - 1]! : 0;
  // Ceiling recedes from camera (top edge is closer/higher disparity than deeper wall below it -> decreasing disparity)
  // OR tabletop backdrop rises smoothly with no true zero-disparity sky band.
  const ceilingLikeGradient =
    topMeanFirst > 0.22 && (topMeanFirst - topMeanLast) > 0.08 && topSkyFraction < 0.18;

  // Non-sky depth std-dev
  let nsSum = 0;
  let nsCount = 0;
  for (let i = 0; i < n; i++) {
    if (ignoredMask?.[i]) continue;
    const v = refNorm[i]!;
    if (v > 0.08) {
      nsSum += v;
      nsCount++;
    }
  }
  const nsMean = nsSum / Math.max(1, nsCount);
  let nsVar = 0;
  for (let i = 0; i < n; i++) {
    if (ignoredMask?.[i]) continue;
    const v = refNorm[i]!;
    if (v > 0.08) {
      const d = v - nsMean;
      nsVar += d * d;
    }
  }
  const nonSkyDepthStd = round4(Math.sqrt(nsVar / Math.max(1, nsCount)));

  if (overheadView) {
    return {
      regime: "overhead",
      topSkyFraction,
      nonSkyDepthStd,
      ceilingLikeGradient,
      reason: "Camera forward pitch is steep downward (overhead/isometric); disabling eye-level skyline & perspective compression checks.",
    };
  }
  const enclosedByNoSky = !skyComparable || topSkyFraction < 0.15 || ceilingLikeGradient;
  const renderFullyEnclosed = renderTopCount > 0 && renderTopHit / renderTopCount >= 0.92 && topSkyFraction < 0.25;
  if (enclosedByNoSky || renderFullyEnclosed) {
    return {
      regime: "enclosed_or_tabletop",
      topSkyFraction,
      nonSkyDepthStd,
      ceilingLikeGradient,
      reason: `No open sky band detected (topSky=${(topSkyFraction * 100).toFixed(1)}%${ceilingLikeGradient ? ", ceiling-like top gradient" : ""}); disabling skyline checks and prioritizing surface normals, depth-edge EDT, and 4-edge crop alignment.`,
    };
  }
  return {
    regime: "open_sky",
    topSkyFraction,
    nonSkyDepthStd,
    ceilingLikeGradient: false,
    reason: `Open-sky horizon detected (topSky=${(topSkyFraction * 100).toFixed(1)}%); enabling skyline curve, segment diagnostics, and perspective depth-ratio checks.`,
  };
}

// ---------------------------------------------------------------------------
// M05: Depth-to-Normal Cosine Similarity (100% scale & shift invariant)
// ---------------------------------------------------------------------------

export function computeDepthNormalMetrics(
  refField: Float32Array,
  renField: Float32Array,
  depths: ArrayLike<number>,
  width: number,
  height: number,
  skyThresh: number,
  ignoredMask: Uint8Array,
  confidenceWeights?: Float32Array,
): DepthNormalMetrics | undefined {
  const n = width * height;
  if (width < 4 || height < 4) return undefined;

  // Compute non-sky std for each field independently so normal vectors are strictly invariant to global scale/shift.
  const fieldStd = (arr: Float32Array, requireRenderHit: boolean): number => {
    let sum = 0;
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      if (ignoredMask[i]) continue;
      if (refField[i]! <= skyThresh) continue;
      if (requireRenderHit && (depths[i] ?? 0) <= 0) continue;
      sum += arr[i]!;
      cnt++;
    }
    if (cnt < 16) return 0;
    const mean = sum / cnt;
    let vSum = 0;
    for (let i = 0; i < n; i++) {
      if (ignoredMask[i]) continue;
      if (refField[i]! <= skyThresh) continue;
      if (requireRenderHit && (depths[i] ?? 0) <= 0) continue;
      const d = arr[i]! - mean;
      vSum += d * d;
    }
    return Math.sqrt(vSum / cnt);
  };

  const refStd = fieldStd(refField, true);
  const renStd = fieldStd(renField, true);
  if (refStd < 1e-5 || renStd < 1e-5) return undefined;

  // Normalize derivatives by std * spatial step so alpha represents dimensionless surface tilt sensitivity.
  const refInvScale = 1 / refStd;
  const renInvScale = 1 / renStd;
  const alpha = 0.12 * (64 / Math.max(32, Math.min(width, height)));

  let wSum = 0;
  let cosSum = 0;
  let angSum = 0;
  const pCols = 8;
  const pRows = 6;
  const cellAngSum = new Float64Array(pCols * pRows);
  const cellW = new Float64Array(pCols * pRows);

  for (let y = 1; y < height - 1; y++) {
    const row = Math.min(pRows - 1, Math.floor((y / height) * pRows));
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      if (ignoredMask[idx]) continue;
      if (refField[idx]! <= skyThresh || (depths[idx] ?? 0) <= 0) continue;
      // Skip 1px border right next to sky/ignored discontinuity so edge jumps don't corrupt surface slope.
      if (
        (depths[idx - 1] ?? 0) <= 0 ||
        (depths[idx + 1] ?? 0) <= 0 ||
        (depths[idx - width] ?? 0) <= 0 ||
        (depths[idx + width] ?? 0) <= 0
      ) {
        continue;
      }
      const rDx = (refField[idx + 1]! - refField[idx - 1]!) * 0.5 * refInvScale;
      const rDy = (refField[idx + width]! - refField[idx - width]!) * 0.5 * refInvScale;
      const bDx = (renField[idx + 1]! - renField[idx - 1]!) * 0.5 * renInvScale;
      const bDy = (renField[idx + width]! - renField[idx - width]!) * 0.5 * renInvScale;

      const rLen = Math.hypot(-rDx, -rDy, alpha);
      const bLen = Math.hypot(-bDx, -bDy, alpha);
      const cos = Math.max(-1, Math.min(1, (rDx * bDx + rDy * bDy + alpha * alpha) / (rLen * bLen)));
      const deg = (Math.acos(cos) * 180) / Math.PI;
      const w = confidenceWeights ? confidenceWeights[idx]! : 1;
      if (w <= 0) continue;
      wSum += w;
      cosSum += w * cos;
      angSum += w * deg;

      const col = Math.min(pCols - 1, Math.floor((x / width) * pCols));
      const cIdx = row * pCols + col;
      cellAngSum[cIdx] = cellAngSum[cIdx]! + w * deg;
      cellW[cIdx] = cellW[cIdx]! + w;
    }
  }
  if (wSum < 16) return undefined;

  let worstAngle = 0;
  let worstBox: ImageBox | undefined;
  for (let row = 0; row < pRows; row++) {
    for (let col = 0; col < pCols; col++) {
      const cIdx = row * pCols + col;
      if (cellW[cIdx]! < 8) continue;
      const avgDeg = cellAngSum[cIdx]! / cellW[cIdx]!;
      if (avgDeg > worstAngle) {
        worstAngle = avgDeg;
        worstBox = [
          round4(col / pCols),
          round4(row / pRows),
          round4((col + 1) / pCols),
          round4((row + 1) / pRows),
        ];
      }
    }
  }

  return {
    cosineSim: round4(cosSum / wSum),
    meanAngleDeg: round3(angSum / wSum),
    ...(worstBox ? { worstRegionAngleDeg: round3(worstAngle), worstRegionBox: worstBox } : {}),
  };
}

// ---------------------------------------------------------------------------
// M06: Exact 2D Euclidean Distance Transform (Felzenszwalb & Huttenlocher O(W*H))
//      + Depth Discontinuity Edge Extraction & Smooth EDT Alignment
// ---------------------------------------------------------------------------

function edt1D(f: Float64Array, d: Float64Array, v: Int32Array, z: Float64Array, n: number): void {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (k > 0 && s <= z[k]!) {
      k--;
      s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const diff = q - v[k]!;
    d[q] = diff * diff + f[v[k]!]!;
  }
}

export function euclideanDistanceTransform2D(edgeMask: Uint8Array, width: number, height: number): Float32Array {
  const n = width * height;
  const INF = 1e12;
  const sqDist = new Float64Array(n);
  let hasEdge = false;
  for (let i = 0; i < n; i++) {
    if (edgeMask[i]) {
      sqDist[i] = 0;
      hasEdge = true;
    } else {
      sqDist[i] = INF;
    }
  }
  const out = new Float32Array(n);
  if (!hasEdge) {
    out.fill(Math.hypot(width, height));
    return out;
  }

  const maxDim = Math.max(width, height);
  const f = new Float64Array(maxDim);
  const d = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);

  // Pass 1: transform along columns
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) f[y] = sqDist[y * width + x]!;
    edt1D(f, d, v, z, height);
    for (let y = 0; y < height; y++) sqDist[y * width + x] = d[y]!;
  }
  // Pass 2: transform along rows
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) f[x] = sqDist[rowOff + x]!;
    edt1D(f, d, v, z, width);
    for (let x = 0; x < width; x++) out[rowOff + x] = Math.sqrt(Math.max(0, d[x]!));
  }
  return out;
}

export function extractDepthDiscontinuityEdges(
  refField: Float32Array,
  depths: ArrayLike<number>,
  nodeIndices: ArrayLike<number>,
  width: number,
  height: number,
  ignoredMask: Uint8Array,
): { refEdges: Uint8Array; renderEdges: Uint8Array } {
  const n = width * height;
  const refEdges = new Uint8Array(n);
  const renderEdges = new Uint8Array(n);
  if (width < 4 || height < 4) return { refEdges, renderEdges };

  // Reference depth jump edges from Sobel gradient magnitude on refField (perceptual disparity).
  const refGrad = computeGradients(refField, width, height);
  const mags = new Float32Array(n);
  let maxMag = 0;
  let sumMag = 0;
  let cnt = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      if (ignoredMask[idx]) continue;
      const m = Math.hypot(refGrad.gx[idx]!, refGrad.gy[idx]!);
      mags[idx] = m;
      if (m > maxMag) maxMag = m;
      sumMag += m;
      cnt++;
    }
  }
  const meanMag = cnt > 0 ? sumMag / cnt : 0;
  const refThresh = Math.max(0.055, Math.min(maxMag * 0.45, Math.max(meanMag * 2.4, maxMag * 0.18)));
  if (maxMag >= 0.055) {
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * width + x;
        if (!ignoredMask[idx] && mags[idx]! >= refThresh) {
          refEdges[idx] = 1;
        }
      }
    }
  }

  // Blender true geometric occlusion edges: Object-ID boundary OR relative Z-depth jump (>=12%) OR sky transition.
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      if (ignoredMask[idx]) continue;
      const z0 = depths[idx] ?? 0;
      const n0 = nodeIndices[idx] ?? -1;
      const neighbors = [idx - 1, idx + 1, idx - width, idx + width];
      let isEdge = false;
      for (const nb of neighbors) {
        if (ignoredMask[nb]) continue;
        const z1 = depths[nb] ?? 0;
        const n1 = nodeIndices[nb] ?? -1;
        if ((z0 > 0) !== (z1 > 0)) {
          isEdge = true;
          break;
        }
        if (n0 !== n1 && (n0 >= 0 || n1 >= 0)) {
          isEdge = true;
          break;
        }
        if (z0 > 0 && z1 > 0) {
          const relJump = Math.abs(z0 - z1) / Math.max(z0, z1, 1e-4);
          if (relJump >= 0.12) {
            isEdge = true;
            break;
          }
        }
      }
      if (isEdge) renderEdges[idx] = 1;
    }
  }

  return { refEdges, renderEdges };
}

export function computeDepthEdgeEdtMetrics(
  refEdges: Uint8Array,
  renderEdges: Uint8Array,
  width: number,
  height: number,
): { metrics: DepthEdgeEdtMetrics; refEdt: Float32Array; renderEdt: Float32Array } {
  const n = width * height;
  const refEdt = euclideanDistanceTransform2D(refEdges, width, height);
  const renderEdt = euclideanDistanceTransform2D(renderEdges, width, height);
  const tolPx = Math.max(2.0, Math.min(4.5, Math.max(width, height) * 0.015));
  const cap = Math.max(12, Math.hypot(width, height) * 0.25);

  let refCount = 0;
  let refHit = 0;
  let refDistSum = 0;
  let renCount = 0;
  let renHit = 0;
  let renDistSum = 0;

  for (let i = 0; i < n; i++) {
    if (refEdges[i]) {
      refCount++;
      const d = Math.min(cap, renderEdt[i]!);
      refDistSum += d;
      if (d <= tolPx) refHit++;
    }
    if (renderEdges[i]) {
      renCount++;
      const d = Math.min(cap, refEdt[i]!);
      renDistSum += d;
      if (d <= tolPx) renHit++;
    }
  }

  const edgeRecall = refCount > 0 ? refHit / refCount : 1;
  const edgePrecision = renCount > 0 ? renHit / renCount : 1;
  const edgeF1 = edgePrecision + edgeRecall > 1e-9
    ? (2 * edgePrecision * edgeRecall) / (edgePrecision + edgeRecall)
    : 0;
  const chamferRefToRenderPx = refCount > 0 ? refDistSum / refCount : 0;
  const chamferRenderToRefPx = renCount > 0 ? renDistSum / renCount : 0;
  const meanChamferPx = 0.5 * (chamferRefToRenderPx + chamferRenderToRefPx);

  return {
    refEdt,
    renderEdt,
    metrics: {
      edgePrecision: round3(edgePrecision),
      edgeRecall: round3(edgeRecall),
      edgeF1: round3(edgeF1),
      chamferRefToRenderPx: Number(chamferRefToRenderPx.toFixed(2)),
      chamferRenderToRefPx: Number(chamferRenderToRefPx.toFixed(2)),
      meanChamferPx: Number(meanChamferPx.toFixed(2)),
      refEdgeCount: refCount,
      renderEdgeCount: renCount,
    },
  };
}

// ---------------------------------------------------------------------------
// M07: 2px Edge Erosion Core Sampling + Overexposure Confidence Downweighting
// ---------------------------------------------------------------------------

export function erodeBinaryMask(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (radius <= 0) return mask;
  let cur = mask;
  for (let step = 0; step < radius; step++) {
    const next = new Uint8Array(width * height);
    for (let y = 1; y < height - 1; y++) {
      const rowOff = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = rowOff + x;
        if (
          cur[idx] &&
          cur[idx - 1] &&
          cur[idx + 1] &&
          cur[idx - width] &&
          cur[idx + width]
        ) {
          next[idx] = 1;
        }
      }
    }
    cur = next;
  }
  return cur;
}

export function computeOverexposureConfidenceMap(
  pngBytes: Buffer | undefined,
  width: number,
  height: number,
): { weights: Float32Array; overexposedFraction: number } {
  const n = width * height;
  const weights = new Float32Array(n).fill(1);
  if (!pngBytes) return { weights, overexposedFraction: 0 };
  try {
    const png = PNG.sync.read(pngBytes);
    let overCount = 0;
    for (let y = 0; y < height; y++) {
      const sy = Math.min(png.height - 1, Math.floor(((y + 0.5) / height) * png.height));
      for (let x = 0; x < width; x++) {
        const sx = Math.min(png.width - 1, Math.floor(((x + 0.5) / width) * png.width));
        const pIdx = (sy * png.width + sx) * 4;
        const r = png.data[pIdx]! / 255;
        const g = png.data[pIdx + 1]! / 255;
        const b = png.data[pIdx + 2]! / 255;
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const lightness = 0.5 * (maxC + minC);
        const sat = maxC <= 1e-6 ? 0 : (maxC - minC) / maxC;
        if (lightness > 0.88 && sat < 0.15) {
          weights[y * width + x] = 0.25;
          overCount++;
        }
      }
    }
    return { weights, overexposedFraction: round4(overCount / Math.max(1, n)) };
  } catch {
    return { weights, overexposedFraction: 0 };
  }
}

// ---------------------------------------------------------------------------
// M09: Shared-Boundary T-Junction Audit + 4-Edge Frame Crop Validation
// ---------------------------------------------------------------------------

function detectTJunctionViolations(
  refPerceptual: Float32Array,
  renderPerceptual: Float32Array,
  depths: ArrayLike<number>,
  nodeIndices: ArrayLike<number>,
  nodeIds: string[],
  width: number,
  height: number,
  ignoredMask: Uint8Array,
  excludedSet: Set<string>,
  nodeRoles?: Record<string, string | undefined>,
): TJunctionViolation[] {
  const isDiscrete = (nid: string | undefined): boolean => {
    if (!nid || excludedSet.has(nid)) return false;
    const role = nodeRoles?.[nid];
    if (role && ["terrain", "scatter_layer", "background_envelope", "volume_effect"].includes(role)) return false;
    if (!role && /(terrain|ground|valley|floor|scatter|wildflower|grass|mountain)/i.test(nid)) return false;
    return true;
  };

  // Collect paired boundary pixels within a 3px neighborhood across distinct discrete nodes.
  const pairStats = new Map<string, { a: string; b: string; refDiffs: number[]; renDiffs: number[]; zDiffs: number[] }>();
  const offsets: [number, number][] = [
    [1, 0], [2, 0], [3, 0],
    [0, 1], [0, 2], [0, 3],
  ];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (ignoredMask[idx]) continue;
      const na = nodeIndices[idx] ?? -1;
      if (na < 0) continue;
      const idA = nodeIds[na];
      if (!isDiscrete(idA)) continue;
      const zA = depths[idx] ?? 0;
      if (zA <= 0) continue;

      for (const [dx, dy] of offsets) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx >= width || ny >= height) continue;
        const nIdx = ny * width + nx;
        if (ignoredMask[nIdx]) continue;
        const nb = nodeIndices[nIdx] ?? -1;
        if (nb < 0 || nb === na) continue;
        const idB = nodeIds[nb];
        if (!isDiscrete(idB) || idB === idA) continue;
        const zB = depths[nIdx] ?? 0;
        if (zB <= 0) continue;

        const [first, second, flip] = idA! < idB! ? [idA!, idB!, 1] : [idB!, idA!, -1];
        const key = `${first}::${second}`;
        let bucket = pairStats.get(key);
        if (!bucket) {
          bucket = { a: first, b: second, refDiffs: [], renDiffs: [], zDiffs: [] };
          pairStats.set(key, bucket);
        }
        bucket.refDiffs.push(flip * (refPerceptual[idx]! - refPerceptual[nIdx]!));
        bucket.renDiffs.push(flip * (renderPerceptual[idx]! - renderPerceptual[nIdx]!));
        // Positive zDiff means B is farther than A (A is in front of B -> positive disparity diff)
        bucket.zDiffs.push(flip * (zB - zA));
      }
    }
  }

  const violations: TJunctionViolation[] = [];
  for (const bucket of pairStats.values()) {
    if (bucket.refDiffs.length < 8) continue;
    const medRef = median(bucket.refDiffs);
    const medRen = median(bucket.renDiffs);
    const medZ = median(bucket.zDiffs);
    // Reference clearly puts one node in front at the shared boundary, but render reverses it.
    if (Math.abs(medRef) >= 0.08 && ((medRef > 0 && (medRen < -0.02 || medZ < -0.15)) || (medRef < 0 && (medRen > 0.02 || medZ > 0.15)))) {
      const [front, back] = medRef > 0 ? [bucket.a, bucket.b] : [bucket.b, bucket.a];
      violations.push({
        nodeA: front,
        nodeB: back,
        refDelta: round3(Math.abs(medRef)),
        renderDelta: round3(medRef > 0 ? medRen : -medRen),
        boundaryPixels: bucket.refDiffs.length,
        hint: `T-Junction occlusion reversal at shared boundary (${bucket.refDiffs.length}px): ${front} should occlude ${back} in reference, but render places ${back} in front.`,
      });
    }
  }
  violations.sort((a, b) => b.refDelta - a.refDelta);
  return violations.slice(0, 6);
}

function evaluateFrameEdgeCrop(
  refNorm: Float32Array,
  depths: ArrayLike<number>,
  width: number,
  height: number,
  skyThresh: number,
  ignoredMask: Uint8Array,
): FrameEdgeCropDiagnostic[] {
  const strip = Math.max(2, Math.min(4, Math.floor(Math.min(width, height) * 0.02)));
  const edges: { edge: FrameEdgeCropDiagnostic["edge"]; x0: number; x1: number; y0: number; y1: number }[] = [
    { edge: "top", x0: 0, x1: width, y0: 0, y1: strip },
    { edge: "bottom", x0: 0, x1: width, y0: Math.max(0, height - strip), y1: height },
    { edge: "left", x0: 0, x1: strip, y0: 0, y1: height },
    { edge: "right", x0: Math.max(0, width - strip), x1: width, y0: 0, y1: height },
  ];
  return edges.map(({ edge, x0, x1, y0, y1 }) => {
    let refOcc = 0;
    let renOcc = 0;
    let total = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = y * width + x;
        if (ignoredMask[idx]) continue;
        total++;
        if (refNorm[idx]! > skyThresh + 0.03) refOcc++;
        if ((depths[idx] ?? 0) > 0) renOcc++;
      }
    }
    const refFrac = round3(refOcc / Math.max(1, total));
    const renFrac = round3(renOcc / Math.max(1, total));
    const delta = round3(renFrac - refFrac);
    let status: FrameEdgeCropDiagnostic["status"] = "aligned";
    let hint = `${edge} frame edge crop matches reference.`;
    if (delta <= -0.28) {
      status = "missing_edge_crop";
      hint = `${edge} edge has ${(refFrac * 100).toFixed(0)}% foreground occupancy in reference vs ${(renFrac * 100).toFixed(0)}% in render — extend subject/enclosure to bleed cleanly off the ${edge} frame edge.`;
    } else if (delta >= 0.28) {
      status = "excess_edge_crop";
      hint = `${edge} edge has ${(renFrac * 100).toFixed(0)}% foreground occupancy in render vs ${(refFrac * 100).toFixed(0)}% in reference — pull framing back or trim excess geometry clipping the ${edge} edge.`;
    }
    return { edge, refOccupancy: refFrac, renderOccupancy: renFrac, delta, status, hint };
  });
}

function detectSkylines(
  refNorm: Float32Array,
  depths: ArrayLike<number>,
  width: number,
  height: number,
  overheadView: boolean,
): { comparable: boolean; skyThresh?: number; refSkyline?: number[]; renderSkyline?: number[]; mae?: number; maxError?: number; bias?: number } {
  if (overheadView || width < 16 || height < 16) return { comparable: false };
  const topRows = Math.max(2, Math.floor(height * 0.06));
  const topSkyCandidates: number[] = [];
  let refTopSky = 0;
  const topTotal = topRows * width;
  for (let y = 0; y < topRows; y++) {
    for (let x = 0; x < width; x++) {
      const v = refNorm[y * width + x]!;
      if (v <= 0.12) {
        refTopSky++;
        topSkyCandidates.push(v);
      }
    }
  }
  if (refTopSky / Math.max(1, topTotal) < 0.15) return { comparable: false };
  topSkyCandidates.sort((a, b) => a - b);
  const skyP75 = topSkyCandidates.length
    ? topSkyCandidates[Math.floor(0.75 * (topSkyCandidates.length - 1))]!
    : 0;
  // Adaptive sky threshold anchored to the actual top-band sky floor so distant landmarks
  // compressed to 0.025..0.08 by close foreground geometry are not swallowed as sky.
  const skyThresh = Math.max(0.025, Math.min(0.06, skyP75 + 0.025));

  const cols = 16;
  const refSkyline: number[] = [];
  const renderSkyline: number[] = [];
  for (let c = 0; c < cols; c++) {
    const x0 = Math.floor((c / cols) * width);
    const x1 = Math.max(x0 + 1, Math.floor(((c + 1) / cols) * width));
    const refYs: number[] = [];
    const renYs: number[] = [];
    for (let x = x0; x < x1; x++) {
      let ry = height;
      for (let y = 0; y < height; y++) {
        if (refNorm[y * width + x]! > skyThresh) {
          ry = y;
          break;
        }
      }
      refYs.push(ry / height);

      let by = height;
      for (let y = 0; y < height; y++) {
        if ((depths[y * width + x] ?? 0) > 0) {
          by = y;
          break;
        }
      }
      renYs.push(by / height);
    }
    refSkyline.push(round4(median(refYs)));
    renderSkyline.push(round4(median(renYs)));
  }

  let absSum = 0;
  let signedSum = 0;
  let maxErr = 0;
  for (let c = 0; c < cols; c++) {
    const diff = renderSkyline[c]! - refSkyline[c]!;
    const ad = Math.abs(diff);
    absSum += ad;
    signedSum += diff;
    if (ad > maxErr) maxErr = ad;
  }
  return {
    comparable: true,
    skyThresh,
    refSkyline,
    renderSkyline,
    mae: round4(absSum / cols),
    maxError: round4(maxErr),
    bias: round4(signedSum / cols),
  };
}

function buildSkylineSegments(
  refSkyline: number[],
  renderSkyline: number[],
): SkylineSegmentDiagnostic[] {
  const cols = Math.min(refSkyline.length, renderSkyline.length);
  if (cols < 5) return [];
  const defs: { zone: SkylineSegmentDiagnostic["zone"]; start: number; end: number }[] = [
    { zone: "far_left", start: 0, end: Math.max(1, Math.floor(cols * 0.19)) },
    { zone: "left_mid", start: Math.max(1, Math.floor(cols * 0.19)), end: Math.max(2, Math.floor(cols * 0.38)) },
    { zone: "center", start: Math.max(2, Math.floor(cols * 0.38)), end: Math.max(3, Math.floor(cols * 0.63)) },
    { zone: "right_mid", start: Math.max(3, Math.floor(cols * 0.63)), end: Math.max(4, Math.floor(cols * 0.81)) },
    { zone: "far_right", start: Math.max(4, Math.floor(cols * 0.81)), end: cols },
  ];
  return defs.map(({ zone, start, end }) => {
    const span = Math.max(1, end - start);
    let sumRef = 0;
    let sumRen = 0;
    for (let i = start; i < end; i++) {
      sumRef += refSkyline[i]!;
      sumRen += renderSkyline[i]!;
    }
    const refY = round3(sumRef / span);
    const renderY = round3(sumRen / span);
    const deltaY = round3(renderY - refY);
    const u0 = round3(start / cols);
    const u1 = round3(end / cols);
    let status: SkylineSegmentDiagnostic["status"] = "aligned";
    let hint = `${zone} [u=${u0}..${u1}] skyline aligned.`;
    if (deltaY <= -0.055) {
      status = "too_high";
      hint = `${zone} [u=${u0}..${u1}] silhouette is ${(Math.abs(deltaY) * 100).toFixed(1)}% TOO HIGH in frame (lower ridge/subject or adjust camera pitch/focal length).`;
    } else if (deltaY >= 0.055) {
      status = "too_low";
      hint = `${zone} [u=${u0}..${u1}] silhouette is ${(Math.abs(deltaY) * 100).toFixed(1)}% TOO LOW in frame (raise framing slope/subject or tighten camera framing).`;
    }
    return { zone, uRange: [u0, u1], refY, renderY, deltaY, status, hint };
  });
}

function classifyHotspotReason(
  meanRef: number,
  meanRen: number,
  signedDelta: number,
  gradMae: number,
  renderSkyFrac: number,
  refSkyFrac: number,
): DepthHotspotReason {
  if (renderSkyFrac - refSkyFrac >= 0.35 && meanRef >= 0.18) return "missing_occlusion_mass";
  if (refSkyFrac - renderSkyFrac >= 0.35 && meanRen >= 0.18) return "excess_foreground_occlusion";
  if (signedDelta >= 0.12) return "too_close";
  if (signedDelta <= -0.12) return "too_far";
  if (gradMae >= 0.08) return "slope_mismatch";
  return signedDelta >= 0 ? "too_close" : "too_far";
}

export function isStructuredReferenceImage(pngBytes: Buffer): boolean {
  try {
    const png = PNG.sync.read(pngBytes);
    const w = png.width;
    const h = png.height;
    if (w < 8 || h < 8) return false;
    const sw = Math.min(w, 64);
    const sh = Math.min(h, 64);
    const luma = new Float32Array(sw * sh);
    for (let y = 0; y < sh; y++) {
      const sy = Math.min(h - 1, Math.floor(((y + 0.5) / sh) * h));
      for (let x = 0; x < sw; x++) {
        const sx = Math.min(w - 1, Math.floor(((x + 0.5) / sw) * w));
        const idx = (sy * w + sx) * 4;
        luma[y * sw + x] = (0.2126 * png.data[idx]! + 0.7152 * png.data[idx + 1]! + 0.0722 * png.data[idx + 2]!) / 255;
      }
    }
    let gxSum = 0;
    let gySum = 0;
    let count = 0;
    for (let y = 0; y < sh - 1; y++) {
      for (let x = 0; x < sw - 1; x++) {
        const c = luma[y * sw + x]!;
        gxSum += Math.abs(luma[y * sw + x + 1]! - c);
        gySum += Math.abs(luma[(y + 1) * sw + x]! - c);
        count++;
      }
    }
    if (!count) return false;
    return gxSum / count >= 0.004 && gySum / count >= 0.004;
  } catch {
    return true;
  }
}

export function compareDepthViews(
  referenceDepth: DepthMap,
  capture: BlenderDepthCaptureData,
  options: {
    reference: typeof REFERENCE_ASSETS[number];
    estimator: string;
    consistency?: ReferenceConsistency;
    referenceImageStructured?: boolean;
    referencePngBytes?: Buffer;
    sensitivityHints?: SensitivityHint[];
    inventoryElements?: { nodeId: string; label: string; layer: string; targetBox: ImageBox }[];
    ignoreBoxes?: ImageBox[];
    excludedNodeIds?: string[];
    nodeRoles?: Record<string, string | undefined>;
  },
): DepthComparisonResult {
  const { width, height } = capture;
  const n = width * height;
  const refResampled = resampleDepthMap(referenceDepth, width, height);

  const refSorted = new Float32Array(refResampled);
  refSorted.sort();
  const refP2 = percentileSorted(refSorted, 0.02);
  const refP98 = percentileSorted(refSorted, 0.98);
  const refSpan = refP98 - refP2;

  const refNorm = new Float32Array(n);
  let refMean = 0;
  if (refSpan > 1e-6) {
    for (let i = 0; i < n; i++) {
      const v = clamp01((refResampled[i]! - refP2) / refSpan);
      refNorm[i] = v;
      refMean += v;
    }
    refMean /= Math.max(1, n);
  }
  let refVar = 0;
  for (let i = 0; i < n; i++) {
    const d = refNorm[i]! - refMean;
    refVar += d * d;
  }
  const refStd = Math.sqrt(refVar / Math.max(1, n));
  const isStructuredDepth = (options.referenceImageStructured ?? true) && refSpan > 1e-6 && refStd >= 0.08;

  // Convert Blender linear Z-depth (meters) into inverse depth (disparity); sky/miss = 0.
  const rawDisp = new Float32Array(n);
  const validDispValues: number[] = [];
  for (let i = 0; i < n; i++) {
    const z = capture.depths[i] ?? 0;
    if (z > 0 && Number.isFinite(z)) {
      const disp = 1 / z;
      rawDisp[i] = disp;
      validDispValues.push(disp);
    }
  }

  let validFraction = validDispValues.length / Math.max(1, n);
  if (validDispValues.length > 0) {
    const sortedValid = Float32Array.from(validDispValues);
    sortedValid.sort();
    const clipHi = percentileSorted(sortedValid, 0.985);
    if (clipHi > 0) {
      for (let i = 0; i < n; i++) {
        if (rawDisp[i]! > clipHi) rawDisp[i] = clipHi;
      }
    }
  }

  const skyline = detectSkylines(refNorm, capture.depths, width, height, Boolean(capture.overheadView));
  const refSkyThresh = skyline.skyThresh ?? 0.03;

  // Build multi-view conflict ignore mask (explicit ignoreBoxes + excluded auxiliary nodes + un-inventoried conflict silhouettes).
  const ignoredMask = new Uint8Array(n);
  const ignoreBoxes = options.ignoreBoxes ?? [];
  const excludedSet = new Set(options.excludedNodeIds ?? []);
  for (const box of ignoreBoxes) {
    const x0 = Math.max(0, Math.floor(box[0] * width));
    const x1 = Math.min(width, Math.ceil(box[2] * width));
    const y0 = Math.max(0, Math.floor(box[1] * height));
    const y1 = Math.min(height, Math.ceil(box[3] * height));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) ignoredMask[y * width + x] = 1;
    }
  }
  const autoMaskUninventoriedAux =
    options.consistency === "primary_anchored" &&
    options.reference !== "reference" &&
    Boolean(options.inventoryElements?.length) &&
    excludedSet.size > 0;
  const invBoxes = (options.inventoryElements ?? []).map((el) => el.targetBox);
  let ignoredCount = 0;
  for (let i = 0; i < n; i++) {
    if (ignoredMask[i]) {
      ignoredCount++;
      continue;
    }
    const nidx = capture.nodeIndices[i] ?? -1;
    if (nidx >= 0) {
      const nid = capture.nodeIds[nidx];
      if (nid && excludedSet.has(nid)) {
        ignoredMask[i] = 1;
        ignoredCount++;
        continue;
      }
    }
    if (autoMaskUninventoriedAux && refNorm[i]! > refSkyThresh + 0.06 && (capture.depths[i] ?? 0) <= 0) {
      const u = ((i % width) + 0.5) / width;
      const v = (Math.floor(i / width) + 0.5) / height;
      const insideAnyInv = invBoxes.some(
        (b) => u >= b[0] - 0.03 && u <= b[2] + 0.03 && v >= b[1] - 0.03 && v <= b[3] + 0.03,
      );
      if (!insideAnyInv) {
        ignoredMask[i] = 1;
        ignoredCount++;
      }
    }
  }
  const ignoredFraction = round4(ignoredCount / Math.max(1, n));

  // M01: Auto Geometry Regime detection (open_sky / enclosed_or_tabletop / overhead).
  const regimeDetail = detectGeometryRegime(
    refNorm,
    capture.depths,
    width,
    height,
    Boolean(capture.overheadView),
    skyline.comparable,
    ignoredMask,
  );
  const effectiveSkylineComparable = regimeDetail.regime === "open_sky" && skyline.comparable;
  const effectiveSkyThresh = effectiveSkylineComparable ? refSkyThresh : 0.0;

  // M07: Overexposure / low-saturation confidence map downweights specular/blown-out pixels to 0.25.
  const { weights: confidenceWeights, overexposedFraction } = computeOverexposureConfidenceMap(
    options.referencePngBytes,
    width,
    height,
  );

  // Non-sky focused Huber affine fit: fit disparity scale/shift on non-sky pixels so large sky regions
  // never crush foreground/midground slope, while true Blender sky rays always stay anchored at disparity 0.
  const fitWeights = new Float32Array(n);
  let nonSkyFitCount = 0;
  for (let i = 0; i < n; i++) {
    const conf = confidenceWeights[i]!;
    if (ignoredMask[i]) {
      fitWeights[i] = 0;
    } else if (rawDisp[i]! > 0 && refNorm[i]! > effectiveSkyThresh) {
      fitWeights[i] = 1.0 * conf;
      nonSkyFitCount++;
    } else if (refNorm[i]! <= effectiveSkyThresh && rawDisp[i]! <= 0) {
      fitWeights[i] = 0.2 * conf;
    } else {
      fitWeights[i] = 0.4 * conf;
    }
  }
  const { scale, shift } = fitAffineHuber(rawDisp, refNorm, 4, nonSkyFitCount >= 16 ? fitWeights : undefined);
  const renderAligned = new Float32Array(n);
  const refPerceptual = new Float32Array(n);
  const renderPerceptual = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const ren = (capture.depths[i] ?? 0) <= 0 ? 0 : clamp01(scale * rawDisp[i]! + shift);
    renderAligned[i] = ren;
    refPerceptual[i] = toPerceptualDisparity(refNorm[i]!);
    renderPerceptual[i] = toPerceptualDisparity(ren);
  }

  // Correlations on active (non-ignored) pixels so depth-inversion yields negative r/rho and excluded
  // multi-view conflicts do not pollute auxiliary metrics.
  const activeRefList: number[] = [];
  const activeDispList: number[] = [];
  for (let i = 0; i < n; i++) {
    if (ignoredMask[i]) continue;
    activeRefList.push(refNorm[i]!);
    activeDispList.push(rawDisp[i]!);
  }
  const activeRef = Float32Array.from(activeRefList);
  const activeDisp = Float32Array.from(activeDispList);
  const pearsonR = validFraction >= 0.02 && activeRef.length >= 16 ? round3(pearsonCorrelation(activeDisp, activeRef)) : 0;
  const spearmanStride = activeRef.length > 6000 ? Math.ceil(activeRef.length / 4000) : 1;
  const globalSpearman = validFraction >= 0.02 && activeRef.length >= 16 ? spearmanCorrelation(activeDisp, activeRef, spearmanStride) : 0;
  let fgSpearman = globalSpearman;
  if (effectiveSkylineComparable && validFraction >= 0.25) {
    const fgRef: number[] = [];
    const fgRen: number[] = [];
    let fgRefMin = Infinity;
    let fgRefMax = -Infinity;
    for (let i = 0; i < n; i += spearmanStride) {
      if (!ignoredMask[i] && refNorm[i]! > effectiveSkyThresh && rawDisp[i]! > 0) {
        const rv = refNorm[i]!;
        fgRef.push(rv);
        fgRen.push(rawDisp[i]!);
        if (rv < fgRefMin) fgRefMin = rv;
        if (rv > fgRefMax) fgRefMax = rv;
      }
    }
    if (fgRef.length >= 64 && fgRefMax - fgRefMin > 1e-4) {
      fgSpearman = spearmanCorrelation(Float32Array.from(fgRen), Float32Array.from(fgRef), 1);
    }
  }
  const spearmanRho = validFraction >= 0.02 ? round3(Math.min(globalSpearman, fgSpearman)) : 0;

  let maeSum = 0;
  let mseSum = 0;
  let activeErrCount = 0;
  let logDiffSum = 0;
  let logDiffSqSum = 0;
  let logCount = 0;
  const activeRenderMeters: number[] = [];
  const structuralRenderMeters: number[] = [];
  for (let i = 0; i < n; i++) {
    if (ignoredMask[i]) continue;
    const diff = renderAligned[i]! - refNorm[i]!;
    maeSum += Math.abs(diff);
    mseSum += diff * diff;
    activeErrCount++;
    const z = capture.depths[i] ?? 0;
    if (z > 0 && Number.isFinite(z)) {
      activeRenderMeters.push(z);
      const nidx = capture.nodeIndices[i] ?? -1;
      const nid = nidx >= 0 ? capture.nodeIds[nidx] : undefined;
      const role = nid ? options.nodeRoles?.[nid] : undefined;
      if (role !== "scatter_layer" && role !== "volume_effect") {
        structuralRenderMeters.push(z);
      }
    }
    if (refNorm[i]! > refSkyThresh + 0.02 && rawDisp[i]! > 0) {
      const ld = Math.log(rawDisp[i]!) - Math.log(refNorm[i]!);
      logDiffSum += ld;
      logDiffSqSum += ld * ld;
      logCount++;
    }
  }
  const mae = round4(maeSum / Math.max(1, activeErrCount));
  const rmse = round4(Math.sqrt(mseSum / Math.max(1, activeErrCount)));
  const siLogRmse = logCount >= 32
    ? round4(Math.sqrt(Math.max(0, logDiffSqSum / logCount - (logDiffSum / logCount) ** 2)))
    : undefined;

  const refGrad = computeGradients(refPerceptual, width, height);
  const renGrad = computeGradients(renderPerceptual, width, height);
  let gradAbsSum = 0;
  let gradCount = 0;
  const refGradList: number[] = [];
  const renGradList: number[] = [];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      if (ignoredMask[idx]) continue;
      const dx = renGrad.gx[idx]! - refGrad.gx[idx]!;
      const dy = renGrad.gy[idx]! - refGrad.gy[idx]!;
      gradAbsSum += Math.hypot(dx, dy);
      refGradList.push(Math.hypot(refGrad.gx[idx]!, refGrad.gy[idx]!));
      renGradList.push(Math.hypot(renGrad.gx[idx]!, renGrad.gy[idx]!));
      gradCount++;
    }
  }
  const gradientMae = round4(gradAbsSum / Math.max(1, gradCount));
  const gradientCorrelation = validFraction >= 0.02 && gradCount >= 16
    ? round3(pearsonCorrelation(Float32Array.from(refGradList), Float32Array.from(renGradList)))
    : 0;

  // Directional depth bands (top/mid/bottom + left/center/right).
  const bandBoxes: { band: DepthBandMetric["band"]; box: ImageBox }[] = [
    { band: "top", box: [0, 0, 1, 0.333] },
    { band: "mid", box: [0, 0.333, 1, 0.667] },
    { band: "bottom", box: [0, 0.667, 1, 1] },
    { band: "left", box: [0, 0, 0.333, 1] },
    { band: "center", box: [0.333, 0, 0.667, 1] },
    { band: "right", box: [0.667, 0, 1, 1] },
  ];
  const bands: DepthBandMetric[] = bandBoxes.map(({ band, box }) => {
    const x0 = Math.max(0, Math.floor(box[0] * width));
    const x1 = Math.min(width, Math.ceil(box[2] * width));
    const y0 = Math.max(0, Math.floor(box[1] * height));
    const y1 = Math.min(height, Math.ceil(box[3] * height));
    let sumSigned = 0;
    let sumAbs = 0;
    let cnt = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = y * width + x;
        if (ignoredMask[idx]) continue;
        const d = renderAligned[idx]! - refNorm[idx]!;
        sumSigned += d;
        sumAbs += Math.abs(d);
        cnt++;
      }
    }
    return {
      band,
      signedDelta: round3(sumSigned / Math.max(1, cnt)),
      mae: round3(sumAbs / Math.max(1, cnt)),
    };
  });

  // Stratify non-sky perceptual disparity into near/mid/far layers so close foreground scatter
  // cannot monopolize every residual hotspot and blind midground hero structures.
  const nonSkyRefPercep: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!ignoredMask[i] && refNorm[i]! > refSkyThresh) nonSkyRefPercep.push(refPerceptual[i]!);
  }
  let nearThresh = 0.72;
  let farThresh = 0.24;
  if (nonSkyRefPercep.length >= 16) {
    const sortedNs = Float32Array.from(nonSkyRefPercep);
    sortedNs.sort();
    nearThresh = Math.max(0.55, Math.min(0.82, percentileSorted(sortedNs, 0.70)));
    farThresh = Math.max(0.12, Math.min(nearThresh - 0.12, percentileSorted(sortedNs, 0.25)));
  }

  const layerAccum: Record<DepthLayer, { count: number; sumSigned: number; sumAbs: number }> = {
    near: { count: 0, sumSigned: 0, sumAbs: 0 },
    mid: { count: 0, sumSigned: 0, sumAbs: 0 },
    far: { count: 0, sumSigned: 0, sumAbs: 0 },
  };
  for (let i = 0; i < n; i++) {
    if (ignoredMask[i]) continue;
    if (refNorm[i]! <= refSkyThresh && (capture.depths[i] ?? 0) <= 0) continue;
    const r0 = refPerceptual[i]!;
    const r1 = renderPerceptual[i]!;
    const layer: DepthLayer = r0 >= nearThresh ? "near" : r0 >= farThresh ? "mid" : "far";
    const diff = r1 - r0;
    const acc = layerAccum[layer];
    acc.count++;
    acc.sumSigned += diff;
    acc.sumAbs += Math.abs(diff);
  }
  const layerMetrics: DepthLayerMetric[] = (["near", "mid", "far"] as const)
    .filter((layer) => layerAccum[layer].count > 0)
    .map((layer) => {
      const acc = layerAccum[layer];
      return {
        layer,
        pixelFraction: round4(acc.count / Math.max(1, activeErrCount)),
        signedDelta: round3(acc.sumSigned / acc.count),
        mae: round3(acc.sumAbs / acc.count),
      };
    });

  // Perspective / camera-height / focal-length compression diagnosis from near-vs-far seesaw + scale-invariant Z dynamic range.
  // Exclude sparse foreground scatter_layer / volume_effect pixels so a few near-camera blades/flowers cannot
  // artificially shrink renderNearP10Meters and mask a compressed terrain-to-landmark depth ratio.
  let renderNearP10Meters: number | undefined;
  let renderFarP90Meters: number | undefined;
  let renderDepthRatio = 1;
  const ratioSamples =
    structuralRenderMeters.length >= 16 && structuralRenderMeters.length >= activeRenderMeters.length * 0.25
      ? structuralRenderMeters
      : activeRenderMeters;
  if (ratioSamples.length >= 16) {
    const sortedZ = Float32Array.from(ratioSamples);
    sortedZ.sort();
    renderNearP10Meters = round3(percentileSorted(sortedZ, 0.10));
    renderFarP90Meters = round3(percentileSorted(sortedZ, 0.90));
    renderDepthRatio = round3(renderFarP90Meters / Math.max(0.1, renderNearP10Meters));
  }
  const activeRefNonSky: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!ignoredMask[i] && refNorm[i]! > refSkyThresh) activeRefNonSky.push(refNorm[i]!);
  }
  let refDepthRatio: number | undefined;
  let compressionFactor: number | undefined;
  if (activeRefNonSky.length >= 16) {
    const sortedR = Float32Array.from(activeRefNonSky);
    sortedR.sort();
    const rP10 = Math.max(0.03, percentileSorted(sortedR, 0.10));
    const rP90 = Math.max(rP10, percentileSorted(sortedR, 0.90));
    refDepthRatio = round3(rP90 / rP10);
    compressionFactor = round3(refDepthRatio / Math.max(0.5, renderDepthRatio));
  }
  const nearLayer = layerMetrics.find((l) => l.layer === "near");
  const midLayer = layerMetrics.find((l) => l.layer === "mid");
  const farLayer = layerMetrics.find((l) => l.layer === "far");
  const farOrMidDelta =
    nearLayer && farLayer && midLayer
      ? Math.abs(midLayer.signedDelta - nearLayer.signedDelta) > Math.abs(farLayer.signedDelta - nearLayer.signedDelta)
        ? midLayer.signedDelta
        : farLayer.signedDelta
      : farLayer
        ? farLayer.signedDelta
        : midLayer
          ? midLayer.signedDelta
          : 0;
  const layerSpreadDelta = nearLayer ? round3(farOrMidDelta - nearLayer.signedDelta) : 0;
  let perspectiveDiagnosis: PerspectiveDiagnosis | undefined;
  if (nearLayer && (midLayer || farLayer)) {
    let pStatus: PerspectiveStatus = "aligned";
    let pHint = "Near-to-far perspective depth ratio aligns with reference.";
    const isOpenSky = regimeDetail.regime === "open_sky";
    const seesawCompressed =
      (nearLayer.signedDelta <= -0.065 && farOrMidDelta >= 0.085 && layerSpreadDelta >= 0.17) ||
      (layerSpreadDelta >= 0.20 && (farOrMidDelta >= 0.12 || nearLayer.signedDelta <= -0.05)) ||
      (isOpenSky && (siLogRmse ?? 0) >= 0.50 && layerSpreadDelta >= 0.17 && shift <= -0.08);
    const ratioCompressed =
      isOpenSky &&
      (siLogRmse ?? 0) >= 0.40 &&
      (((compressionFactor ?? 1) >= 2.0 && renderDepthRatio <= 6.5 && shift <= -0.06) ||
        ((compressionFactor ?? 1) >= 2.5 && renderDepthRatio <= 8.0));
    const farLayerCompressed = Boolean(
      isOpenSky &&
      farLayer &&
      farLayer.pixelFraction >= 0.10 &&
      farLayer.signedDelta >= 0.065 &&
      layerSpreadDelta >= 0.075 &&
      (siLogRmse ?? 0) >= 0.35 &&
      (compressionFactor ?? 1) >= 1.8,
    );
    const seesawWide =
      (nearLayer.signedDelta >= 0.075 && farOrMidDelta <= -0.085 && layerSpreadDelta <= -0.17) ||
      (layerSpreadDelta <= -0.20 && (farOrMidDelta <= -0.12 || nearLayer.signedDelta >= 0.05));
    const ratioWide =
      isOpenSky &&
      (siLogRmse ?? 0) >= 0.42 &&
      (compressionFactor ?? 1) <= 0.42 &&
      shift >= 0.08;
    if (!capture.overheadView && (seesawCompressed || ratioCompressed || farLayerCompressed)) {
      pStatus = "compressed_telephoto_or_high_camera";
      pHint =
        `Global perspective compression detected (near=${nearLayer.signedDelta}, far/mid=${farOrMidDelta >= 0 ? "+" : ""}${farOrMidDelta}, spread=${layerSpreadDelta >= 0 ? "+" : ""}${layerSpreadDelta}, ` +
        `siLog=${siLogRmse ?? "?"}, Blender Z p10=${renderNearP10Meters ?? "?"}m vs p90=${renderFarP90Meters ?? "?"}m, ratio=${renderDepthRatio}x vs ref~${refDepthRatio ?? "?"}x). ` +
        `Lower camera height closer to the foreground ground/scatter and widen lens (shorter focal length / dolly-zoom closer), or push the distant far layer farther back while jointly re-solving camera distance & focal length to match both 2D framing and depth ratio.`;
    } else if (!capture.overheadView && (seesawWide || ratioWide)) {
      pStatus = "exaggerated_wide_or_low_camera";
      pHint =
        `Over-exaggerated wide/low perspective detected (near=+${nearLayer.signedDelta}, far/mid=${farOrMidDelta}, spread=${layerSpreadDelta}, ` +
        `siLog=${siLogRmse ?? "?"}, Blender Z p10=${renderNearP10Meters ?? "?"}m vs p90=${renderFarP90Meters ?? "?"}m, ratio=${renderDepthRatio}x vs ref~${refDepthRatio ?? "?"}x). ` +
        `Raise camera slightly or use a slightly longer focal length while stepping back.`;
    }
    perspectiveDiagnosis = {
      status: pStatus,
      layerSpreadDelta,
      renderDepthRatio,
      ...(refDepthRatio !== undefined ? { refDepthRatio } : {}),
      ...(compressionFactor !== undefined ? { compressionFactor } : {}),
      ...(renderNearP10Meters !== undefined ? { renderNearP10Meters } : {}),
      ...(renderFarP90Meters !== undefined ? { renderFarP90Meters } : {}),
      ...(siLogRmse !== undefined ? { siLogRmse } : {}),
      affineShift: round3(shift),
      hint: pHint,
    };
  }

  // 8x6 patch residual hotspots with dominant Scene Graph node attribution & depth-layer tagging.
  const pCols = 8;
  const pRows = 6;
  const hotspotCandidates: DepthResidualHotspot[] = [];
  for (let row = 0; row < pRows; row++) {
    for (let col = 0; col < pCols; col++) {
      const box: ImageBox = [
        round4(col / pCols),
        round4(row / pRows),
        round4((col + 1) / pCols),
        round4((row + 1) / pRows),
      ];
      const x0 = Math.max(0, Math.floor(box[0] * width));
      const x1 = Math.min(width, Math.ceil(box[2] * width));
      const y0 = Math.max(0, Math.floor(box[1] * height));
      const y1 = Math.min(height, Math.ceil(box[3] * height));
      let sumRef = 0;
      let sumRen = 0;
      let sumSigned = 0;
      let sumAbs = 0;
      let sumGradErr = 0;
      let renSky = 0;
      let refSky = 0;
      let cnt = 0;
      const nodeCounts = new Map<string, number>();
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const idx = y * width + x;
          if (ignoredMask[idx]) continue;
          const r0 = refPerceptual[idx]!;
          const r1 = renderPerceptual[idx]!;
          const diff = r1 - r0;
          sumRef += r0;
          sumRen += r1;
          sumSigned += diff;
          sumAbs += Math.abs(diff);
          sumGradErr += Math.hypot(renGrad.gx[idx]! - refGrad.gx[idx]!, renGrad.gy[idx]! - refGrad.gy[idx]!);
          if ((capture.depths[idx] ?? 0) <= 0) renSky++;
          if (refNorm[idx]! <= refSkyThresh) refSky++;
          const nidx = capture.nodeIndices[idx] ?? -1;
          if (nidx >= 0 && capture.nodeIds[nidx]) {
            const nid = capture.nodeIds[nidx]!;
            if (!excludedSet.has(nid)) nodeCounts.set(nid, (nodeCounts.get(nid) ?? 0) + 1);
          }
          cnt++;
        }
      }
      const cellArea = Math.max(1, (x1 - x0) * (y1 - y0));
      if (!cnt || cnt / cellArea < 0.35) continue;
      const meanRef = sumRef / cnt;
      const meanRen = sumRen / cnt;
      const signedDelta = round3(sumSigned / cnt);
      const cellMae = round3(sumAbs / cnt);
      const cellGradMae = sumGradErr / cnt;
      const reason = classifyHotspotReason(meanRef, meanRen, signedDelta, cellGradMae, renSky / cnt, refSky / cnt);
      const cellLayer: DepthLayer = meanRef >= nearThresh ? "near" : meanRef >= farThresh ? "mid" : "far";
      const topNodes = [...nodeCounts.entries()]
        .filter(([, c]) => c / cnt >= 0.08)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([nid]) => nid);
      // Also attach overlapping referenceInventory nodes when geometry is missing from this cell.
      if (!topNodes.length && options.inventoryElements?.length) {
        const cx = 0.5 * (box[0] + box[2]);
        const cy = 0.5 * (box[1] + box[3]);
        for (const el of options.inventoryElements) {
          if (el.layer === "background" || excludedSet.has(el.nodeId)) continue;
          if (cx >= el.targetBox[0] && cx <= el.targetBox[2] && cy >= el.targetBox[1] && cy <= el.targetBox[3]) {
            if (!topNodes.includes(el.nodeId)) topNodes.push(el.nodeId);
          }
        }
      }
      hotspotCandidates.push({
        id: `D${row * pCols + col + 1}`,
        row: row + 1,
        col: col + 1,
        box,
        mae: cellMae,
        signedDelta,
        reason,
        layer: cellLayer,
        nodeIds: topNodes.slice(0, 3),
      });
    }
  }
  hotspotCandidates.sort((a, b) => b.mae - a.mae);
  // Stratified Top-3 selection: keep the single worst overall cell, but reserve at least 1 slot
  // (up to 2 if strong) for mid/far non-foreground errors so foreground grass cannot blind hero drift.
  const selectedHotspots: DepthResidualHotspot[] = [];
  if (hotspotCandidates.length > 0) {
    selectedHotspots.push(hotspotCandidates[0]!);
    const midFarCandidates = hotspotCandidates
      .slice(1)
      .filter((c) => c.layer !== "near" && (c.mae >= 0.08 || (c.mae >= 0.06 && c.nodeIds.length > 0)));
    if (selectedHotspots[0]!.layer === "near" && midFarCandidates.length > 0) {
      selectedHotspots.push(midFarCandidates[0]!);
      if (midFarCandidates.length > 1 && midFarCandidates[1]!.mae >= 0.11) {
        selectedHotspots.push(midFarCandidates[1]!);
      }
    }
    for (const cand of hotspotCandidates) {
      if (selectedHotspots.length >= 3) break;
      if (!selectedHotspots.includes(cand)) selectedHotspots.push(cand);
    }
  }
  const topDepthHotspots = selectedHotspots.slice(0, 3).map((item, idx) => ({ ...item, id: `D${idx + 1}` }));

  // M05: Scale/shift-invariant Depth-to-Normal cosine similarity.
  const normalMetrics = computeDepthNormalMetrics(
    refNorm,
    rawDisp,
    capture.depths,
    width,
    height,
    effectiveSkyThresh,
    ignoredMask,
    confidenceWeights,
  );
  const normalCosineSim = normalMetrics?.cosineSim;

  // M06: Depth discontinuity edges + 2D Euclidean Distance Transform (EDT) smooth alignment.
  const { refEdges: refDepthEdges, renderEdges: renDepthEdges } = extractDepthDiscontinuityEdges(
    refPerceptual,
    capture.depths,
    capture.nodeIndices,
    width,
    height,
    ignoredMask,
  );
  const depthEdgeEdt = computeDepthEdgeEdtMetrics(refDepthEdges, renDepthEdges, width, height);
  const depthEdgeMetrics = depthEdgeEdt.metrics;

  // M09: T-Junction shared-boundary occlusion reversal + 4-edge frame crop check.
  const tJunctionViolations = detectTJunctionViolations(
    refPerceptual,
    renderPerceptual,
    capture.depths,
    capture.nodeIndices,
    capture.nodeIds,
    width,
    height,
    ignoredMask,
    excludedSet,
    options.nodeRoles,
  );
  const frameEdgeCrop = evaluateFrameEdgeCrop(
    refNorm,
    capture.depths,
    width,
    height,
    effectiveSkyThresh,
    ignoredMask,
  );

  // Per-node depth diagnostics using M07 2px morphological edge erosion (with 1px/0px fallback for tiny nodes)
  // + 10%-trimmed perceptual disparity (eliminates flying-pixel sky bleed) + physical median Z-depth in meters.
  const nodeTotalCounts = new Map<string, number>();
  const nodePixels = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    if (ignoredMask[i]) continue;
    const nidx = capture.nodeIndices[i] ?? -1;
    if (nidx < 0) continue;
    const nid = capture.nodeIds[nidx];
    if (!nid || excludedSet.has(nid)) continue;
    nodeTotalCounts.set(nid, (nodeTotalCounts.get(nid) ?? 0) + 1);
    let list = nodePixels.get(nid);
    if (!list) {
      list = [];
      nodePixels.set(nid, list);
    }
    list.push(i);
  }

  const nodeSamples = new Map<string, { totalPixels: number; ref: number[]; ren: number[]; abs: number[]; meters: number[] }>();
  for (const [nid, pixels] of nodePixels.entries()) {
    const totalPixels = nodeTotalCounts.get(nid) ?? pixels.length;
    let coreIndices = pixels;
    if (pixels.length >= 24 && width >= 12 && height >= 12) {
      const mask = new Uint8Array(n);
      for (const idx of pixels) mask[idx] = 1;
      const eroded2 = erodeBinaryMask(mask, width, height, 2);
      const core2: number[] = [];
      for (const idx of pixels) {
        if (eroded2[idx]) core2.push(idx);
      }
      if (core2.length >= 8) {
        coreIndices = core2;
      } else {
        const eroded1 = erodeBinaryMask(mask, width, height, 1);
        const core1: number[] = [];
        for (const idx of pixels) {
          if (eroded1[idx]) core1.push(idx);
        }
        if (core1.length >= 6) coreIndices = core1;
      }
    }
    const bucket = { totalPixels, ref: [] as number[], ren: [] as number[], abs: [] as number[], meters: [] as number[] };
    for (const idx of coreIndices) {
      const r0 = refPerceptual[idx]!;
      const r1 = renderPerceptual[idx]!;
      bucket.ref.push(r0);
      bucket.ren.push(r1);
      bucket.abs.push(Math.abs(r1 - r0));
      const z = capture.depths[idx] ?? 0;
      if (z > 0 && Number.isFinite(z)) bucket.meters.push(z);
    }
    nodeSamples.set(nid, bucket);
  }

  const globalCompressed = perspectiveDiagnosis?.status === "compressed_telephoto_or_high_camera";
  const nodeDiagnostics: NodeDepthDiagnostic[] = [];
  for (const [nodeId, bucket] of nodeSamples.entries()) {
    const frac = bucket.totalPixels / Math.max(1, activeErrCount);
    if (frac < 0.004 || !bucket.ref.length) continue;
    const meanRef = trimmedMean(bucket.ref, 0.1);
    const meanRen = trimmedMean(bucket.ren, 0.1);
    const medianRenderMeters = bucket.meters.length ? round3(median(bucket.meters)) : undefined;
    const signedDelta = round3(meanRen - meanRef);
    const nodeMae = round3(trimmedMean(bucket.abs, 0.1));
    let status: NodeDepthDiagnostic["status"] = "aligned";
    let hint = "Depth placement aligns with reference.";
    const relTooClose = meanRef >= 0.05 && meanRen / meanRef >= 1.75 && signedDelta >= 0.09;
    const relTooFar = meanRef >= 0.15 && meanRen / meanRef <= 0.55 && signedDelta <= -0.09;
    if (signedDelta >= 0.13 || relTooClose) {
      status = "too_close";
      hint = globalCompressed
        ? `${nodeId} reads too close (+${signedDelta} disparity, medZ=${medianRenderMeters ?? "?"}m) — part of global perspective compression: lower camera height / widen focal length to expand foreground-to-midground depth ratio before pushing distant landmarks back.`
        : `${nodeId} appears too close (+${signedDelta} disparity, medZ=${medianRenderMeters ?? "?"}m) — move farther along camera axis, lower foreground protrusion, or adjust camera distance/lens.`;
    } else if (signedDelta <= -0.13 || relTooFar) {
      status = "too_far";
      hint = `${nodeId} appears too far (${signedDelta} disparity, medZ=${medianRenderMeters ?? "?"}m) — move closer to camera, increase depth relief, or tighten focal length.`;
    }
    nodeDiagnostics.push({
      nodeId,
      pixelFraction: round4(frac),
      meanRefDepth: round3(meanRef),
      meanRenderDepth: round3(meanRen),
      ...(medianRenderMeters !== undefined ? { medianRenderMeters } : {}),
      signedDelta,
      mae: nodeMae,
      status,
      hint,
    });
  }
  // Check prominent inventory elements completely absent from the depth map.
  if (options.inventoryElements?.length) {
    const seen = new Set(nodeDiagnostics.map((d) => d.nodeId));
    for (const el of options.inventoryElements) {
      if (el.layer === "background" || excludedSet.has(el.nodeId) || seen.has(el.nodeId)) continue;
      const area = (el.targetBox[2] - el.targetBox[0]) * (el.targetBox[3] - el.targetBox[1]);
      if (area < 0.02) continue;
      const x0 = Math.max(0, Math.floor(el.targetBox[0] * width));
      const x1 = Math.min(width, Math.ceil(el.targetBox[2] * width));
      const y0 = Math.max(0, Math.floor(el.targetBox[1] * height));
      const y1 = Math.min(height, Math.ceil(el.targetBox[3] * height));
      let sumRef = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const idx = y * width + x;
          if (ignoredMask[idx]) continue;
          sumRef += refPerceptual[idx]!;
          cnt++;
        }
      }
      const meanRef = cnt > 0 ? sumRef / cnt : 0;
      if (meanRef >= 0.18) {
        seen.add(el.nodeId);
        nodeDiagnostics.push({
          nodeId: el.nodeId,
          pixelFraction: 0,
          meanRefDepth: round3(meanRef),
          meanRenderDepth: 0,
          signedDelta: round3(-meanRef),
          mae: round3(meanRef),
          status: "missing",
          hint: `${el.nodeId} (${el.label}) has zero visible depth pixels in ${options.reference} while reference shows depth=${round3(meanRef)} in its targetBox.`,
        });
      }
    }
  }
  nodeDiagnostics.sort((a, b) => Math.abs(b.signedDelta) - Math.abs(a.signedDelta));

  // Pairwise relative depth-ordering verification between discrete subjects/structures.
  // Catches front-to-back inversions (e.g. windmill physically closer than central keep) even when global Spearman > 0.85.
  const orderingCandidates = nodeDiagnostics.filter((d) => {
    if (d.status === "missing" || d.pixelFraction < 0.008 || d.medianRenderMeters === undefined) return false;
    const role = options.nodeRoles?.[d.nodeId];
    if (role && ["terrain", "scatter_layer", "background_envelope", "volume_effect"].includes(role)) return false;
    if (!role && /(terrain|ground|valley|floor|scatter|wildflower|grass|mountain)/i.test(d.nodeId)) return false;
    return true;
  });
  const orderingViolations: DepthOrderingViolation[] = [];
  for (let a = 0; a < orderingCandidates.length; a++) {
    for (let b = a + 1; b < orderingCandidates.length; b++) {
      const nA = orderingCandidates[a]!;
      const nB = orderingCandidates[b]!;
      const [front, back] = nA.meanRefDepth >= nB.meanRefDepth ? [nA, nB] : [nB, nA];
      const refGap = round3(front.meanRefDepth - back.meanRefDepth);
      if (refGap < 0.10) continue;
      const renderGap = round3(front.meanRenderDepth - back.meanRenderDepth);
      const frontZ = front.medianRenderMeters!;
      const backZ = back.medianRenderMeters!;
      // Reversed if reference puts `front` clearly closer than `back`, yet Blender places `front` physically farther (or equal/behind in disparity).
      if (frontZ > backZ + 0.5 || renderGap <= -0.025) {
        orderingViolations.push({
          frontNodeId: front.nodeId,
          backNodeId: back.nodeId,
          refGap,
          renderGap,
          frontMedianMeters: frontZ,
          backMedianMeters: backZ,
          hint: `Depth order inverted: ${back.nodeId} (medZ=${backZ}m) is closer to camera than ${front.nodeId} (medZ=${frontZ}m), contradicting reference order (ref disparity ${back.meanRefDepth} vs ${front.meanRefDepth}).`,
        });
      }
    }
  }
  orderingViolations.sort((a, b) => b.refGap - a.refGap);

  // Severity classification with relaxed auxiliary thresholds under primary_anchored multi-view consistency.
  const relaxedAux = options.consistency === "primary_anchored" && options.reference !== "reference";
  const severeSpearman = relaxedAux ? 0.45 : 0.58;
  const severePearson = relaxedAux ? 0.42 : 0.55;
  const severeMae = relaxedAux ? 0.25 : 0.20;
  const severeSkyline = relaxedAux ? 0.18 : 0.14;
  const moderateSpearman = relaxedAux ? 0.65 : 0.76;
  const moderatePearson = relaxedAux ? 0.62 : 0.72;
  const moderateMae = relaxedAux ? 0.17 : 0.13;
  const moderateSkyline = relaxedAux ? 0.11 : 0.08;

  const prominentDrifts = nodeDiagnostics
    .filter((d) => d.status !== "missing" && d.pixelFraction >= 0.01)
    .map((d) => Math.abs(d.signedDelta));
  const maxProminentNodeDrift = prominentDrifts.length ? Math.max(...prominentDrifts) : 0;
  const hasSeverePerspective =
    Boolean(perspectiveDiagnosis && perspectiveDiagnosis.status !== "aligned") &&
    (Math.abs(perspectiveDiagnosis!.layerSpreadDelta) >= (relaxedAux ? 0.30 : 0.23) ||
      ((siLogRmse ?? 0) >= (relaxedAux ? 0.65 : 0.50) &&
        ((perspectiveDiagnosis!.compressionFactor ?? 1) >= (relaxedAux ? 3.5 : 2.6) ||
          (perspectiveDiagnosis!.compressionFactor ?? 1) <= (relaxedAux ? 0.28 : 0.36))));
  const hasSevereOrdering = orderingViolations.some((v) => v.refGap >= (relaxedAux ? 0.20 : 0.14)) ||
    tJunctionViolations.some((v) => v.refDelta >= (relaxedAux ? 0.20 : 0.14) && v.boundaryPixels >= 12);
  const hasSevereGradMismatch =
    gradientCorrelation < (relaxedAux ? 0.16 : 0.22) && mae >= (relaxedAux ? 0.11 : 0.08);
  const hasSevereNodeDrift = maxProminentNodeDrift >= (relaxedAux ? 0.34 : 0.25);
  const isEnclosedOrOverhead = regimeDetail.regime !== "open_sky";
  const hasSevereNormalMismatch =
    normalCosineSim !== undefined &&
    normalCosineSim < (isEnclosedOrOverhead ? (relaxedAux ? 0.58 : 0.68) : (relaxedAux ? 0.50 : 0.60)) &&
    mae >= (relaxedAux ? 0.12 : 0.09);
  const hasModerateNormalMismatch =
    normalCosineSim !== undefined &&
    normalCosineSim < (isEnclosedOrOverhead ? (relaxedAux ? 0.72 : 0.80) : (relaxedAux ? 0.65 : 0.74)) &&
    mae >= 0.06;
  const hasSevereDepthEdgeMismatch =
    isEnclosedOrOverhead &&
    depthEdgeMetrics.refEdgeCount >= 40 &&
    depthEdgeMetrics.edgeF1 < (relaxedAux ? 0.22 : 0.30) &&
    depthEdgeMetrics.meanChamferPx >= (relaxedAux ? 12 : 9) &&
    mae >= 0.10;
  const edgeCropDrifts = frameEdgeCrop.filter((e) => e.status !== "aligned");

  const worstHotspot = topDepthHotspots[0];
  let severity: DepthAlignmentSeverity = "aligned";
  if (isStructuredDepth) {
    const severe =
      validFraction < 0.03 ||
      spearmanRho < severeSpearman ||
      pearsonR < severePearson ||
      mae >= severeMae ||
      (effectiveSkylineComparable && (skyline.mae ?? 0) >= severeSkyline) ||
      (Boolean(worstHotspot && worstHotspot.mae >= (relaxedAux ? 0.36 : 0.30)) && spearmanRho < (relaxedAux ? 0.62 : 0.72)) ||
      hasSeverePerspective ||
      hasSevereNodeDrift ||
      hasSevereOrdering ||
      hasSevereGradMismatch ||
      hasSevereNormalMismatch ||
      hasSevereDepthEdgeMismatch;
    const moderate =
      !severe &&
      (spearmanRho < moderateSpearman ||
        pearsonR < moderatePearson ||
        mae >= moderateMae ||
        (effectiveSkylineComparable && (skyline.mae ?? 0) >= moderateSkyline) ||
        Boolean(perspectiveDiagnosis && perspectiveDiagnosis.status !== "aligned") ||
        maxProminentNodeDrift >= (relaxedAux ? 0.22 : 0.16) ||
        orderingViolations.length > 0 ||
        tJunctionViolations.length > 0 ||
        gradientCorrelation < (relaxedAux ? 0.26 : 0.33) ||
        hasModerateNormalMismatch ||
        (isEnclosedOrOverhead && edgeCropDrifts.length >= 2 && mae >= 0.08));
    severity = severe ? "severe_mismatch" : moderate ? "moderate_drift" : "aligned";
  }

  const skylineSegments = effectiveSkylineComparable && skyline.refSkyline && skyline.renderSkyline
    ? buildSkylineSegments(skyline.refSkyline, skyline.renderSkyline)
    : undefined;
  const driftingSkySegs = (skylineSegments ?? []).filter((s) => s.status !== "aligned");
  const skyText = effectiveSkylineComparable
    ? `, skylineMae=${skyline.mae}(bias=${(skyline.bias ?? 0) >= 0 ? "+" : ""}${skyline.bias}${driftingSkySegs.length ? `, zones=${driftingSkySegs.slice(0, 3).map((s) => `${s.zone}:${s.status}(${s.deltaY >= 0 ? "+" : ""}${s.deltaY})`).join("/")}` : ""})`
    : "";
  const normalText = normalCosineSim !== undefined ? `, normalCos=${normalCosineSim}` : "";
  const edgeText = depthEdgeMetrics.refEdgeCount >= 16
    ? `, depthEdgeF1=${depthEdgeMetrics.edgeF1}(edt=${depthEdgeMetrics.meanChamferPx}px)`
    : "";
  const tJuncText = tJunctionViolations.length
    ? `, tJunction=${tJunctionViolations.slice(0, 2).map((v) => `${v.nodeB}<${v.nodeA}`).join("/")}`
    : "";
  const perspText = perspectiveDiagnosis && perspectiveDiagnosis.status !== "aligned"
    ? `, perspective=${perspectiveDiagnosis.status}(spread=${perspectiveDiagnosis.layerSpreadDelta >= 0 ? "+" : ""}${perspectiveDiagnosis.layerSpreadDelta}, zRatio=${perspectiveDiagnosis.renderDepthRatio}x)`
    : "";
  const orderText = orderingViolations.length
    ? `, orderFlip=${orderingViolations.slice(0, 2).map((v) => `${v.backNodeId}<${v.frontNodeId}`).join("/")}`
    : "";
  const spotText = topDepthHotspots.length
    ? `, topGaps=${topDepthHotspots
        .map((h) => `${h.id}(r${h.row}c${h.col}${h.layer ? `[${h.layer}]` : ""}:${h.reason}:${h.signedDelta >= 0 ? "+" : ""}${h.signedDelta}${h.nodeIds.length ? `@${h.nodeIds[0]}` : ""})`)
        .join("/")}`
    : "";
  const driftingNodes = nodeDiagnostics.filter((d) => d.status !== "aligned").slice(0, 3);
  const nodeText = driftingNodes.length
    ? `, nodeDrift=${driftingNodes.map((d) => `${d.nodeId}:${d.status}(${d.signedDelta >= 0 ? "+" : ""}${d.signedDelta})`).join("/")}`
    : "";
  const summary =
    `${options.reference} depth [${severity}|${regimeDetail.regime}]: spearman=${spearmanRho}, pearson=${pearsonR}, mae=${mae}${siLogRmse !== undefined ? `, siLog=${siLogRmse}` : ""}, gradR=${gradientCorrelation}${normalText}${edgeText}${perspText}${orderText}${tJuncText}${skyText}${spotText}${nodeText}`;

  validFraction = round4(validFraction);
  const metrics: ViewDepthMetrics = {
    reference: options.reference,
    ...(capture.camera ? { camera: capture.camera } : {}),
    estimator: options.estimator,
    width,
    height,
    isStructuredDepth,
    regime: regimeDetail.regime,
    regimeDetail,
    validFraction,
    pearsonR,
    spearmanRho,
    mae,
    rmse,
    ...(siLogRmse !== undefined ? { siLogRmse } : {}),
    gradientMae,
    gradientCorrelation,
    ...(normalCosineSim !== undefined ? { normalCosineSim, normalMetrics } : {}),
    depthEdgeMetrics,
    ...(overexposedFraction > 0 ? { overexposedFraction } : {}),
    ...(tJunctionViolations.length ? { tJunctionViolations } : {}),
    ...(frameEdgeCrop.length ? { frameEdgeCrop } : {}),
    skylineComparable: effectiveSkylineComparable,
    ...(effectiveSkylineComparable
      ? {
          skylineMae: skyline.mae,
          skylineMaxError: skyline.maxError,
          skylineBias: skyline.bias,
          ...(skylineSegments?.length ? { skylineSegments } : {}),
        }
      : {}),
    bands,
    ...(layerMetrics.length ? { layerMetrics } : {}),
    ...(perspectiveDiagnosis ? { perspectiveDiagnosis } : {}),
    ...(orderingViolations.length ? { orderingViolations: orderingViolations.slice(0, 6) } : {}),
    ...(ignoredFraction > 0 ? { ignoredFraction } : {}),
    ...(ignoreBoxes.length ? { ignoredBoxes: ignoreBoxes } : {}),
    ...(excludedSet.size ? { excludedNodeIds: [...excludedSet] } : {}),
    topDepthHotspots,
    nodeDiagnostics: nodeDiagnostics.slice(0, 12),
    ...(options.sensitivityHints?.length ? { sensitivityHints: options.sensitivityHints } : {}),
    severity,
    summary,
  };
  metrics.causalRouting = deriveCausalRouting(metrics);

  return {
    metrics,
    refNorm,
    renderAligned,
    refPerceptual,
    renderPerceptual,
    refDepthEdt: depthEdgeEdt.refEdt,
    ...(ignoredCount > 0 ? { ignoredMask } : {}),
    ...(effectiveSkylineComparable && skyline.refSkyline ? { refSkyline: skyline.refSkyline } : {}),
    ...(effectiveSkylineComparable && skyline.renderSkyline ? { renderSkyline: skyline.renderSkyline } : {}),
  };
}

// Perceptually uniform Inferno-inspired colormap for relative disparity (0=far/sky dark indigo -> 1=near bright yellow).
function infernoRgb(t: number): [number, number, number] {
  const v = clamp01(t);
  const stops: [number, [number, number, number]][] = [
    [0.0, [8, 8, 24]],
    [0.2, [58, 15, 110]],
    [0.45, [140, 41, 129]],
    [0.7, [222, 73, 104]],
    [0.88, [252, 165, 10]],
    [1.0, [252, 255, 164]],
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i]!;
    const [t1, c1] = stops[i + 1]!;
    if (v <= t1) {
      const f = (v - t0) / Math.max(1e-6, t1 - t0);
      return [
        Math.round(c0[0] + (c1[0] - c0[0]) * f),
        Math.round(c0[1] + (c1[1] - c0[1]) * f),
        Math.round(c0[2] + (c1[2] - c0[2]) * f),
      ];
    }
  }
  return [252, 255, 164];
}

// Signed residual ramp: Red = render TOO CLOSE (+delta), Cyan/Blue = render TOO FAR / MISSING (-delta), Dark = aligned.
function signedDepthErrorRgb(delta: number): [number, number, number] {
  const abs = Math.abs(delta);
  if (abs < 0.04) return [24, 28, 36];
  const intensity = clamp01((abs - 0.04) / 0.36);
  if (delta > 0) {
    return [
      Math.round(28 + intensity * 227),
      Math.round(26 + intensity * (intensity > 0.5 ? 54 : 95)),
      Math.round(32 + intensity * 18),
    ];
  }
  return [
    Math.round(22 + intensity * 26),
    Math.round(30 + intensity * 185),
    Math.round(42 + intensity * 213),
  ];
}

function drawRectBorder(
  png: PNG,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rgb: [number, number, number],
  thickness = 2,
): void {
  const clampX = (v: number) => Math.max(0, Math.min(png.width - 1, Math.round(v)));
  const clampY = (v: number) => Math.max(0, Math.min(png.height - 1, Math.round(v)));
  const left = clampX(x0);
  const right = clampX(x1);
  const top = clampY(y0);
  const bottom = clampY(y1);
  const put = (x: number, y: number) => {
    const idx = (y * png.width + x) * 4;
    png.data[idx] = rgb[0];
    png.data[idx + 1] = rgb[1];
    png.data[idx + 2] = rgb[2];
    png.data[idx + 3] = 255;
  };
  for (let t = 0; t < thickness; t++) {
    for (let x = left; x <= right; x++) {
      put(x, clampY(top + t));
      put(x, clampY(bottom - t));
    }
    for (let y = top; y <= bottom; y++) {
      put(clampX(left + t), y);
      put(clampX(right - t), y);
    }
  }
}

function drawPolyline(
  png: PNG,
  offsetX: number,
  offsetY: number,
  panelW: number,
  panelH: number,
  ys: number[],
  rgb: [number, number, number],
): void {
  if (ys.length < 2) return;
  const cols = ys.length;
  for (let i = 0; i < cols - 1; i++) {
    const x0 = offsetX + ((i + 0.5) / cols) * panelW;
    const y0 = offsetY + ys[i]! * panelH;
    const x1 = offsetX + ((i + 1.5) / cols) * panelW;
    const y1 = offsetY + ys[i + 1]! * panelH;
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
    for (let s = 0; s <= steps; s++) {
      const px = Math.max(0, Math.min(png.width - 1, Math.round(x0 + ((x1 - x0) * s) / steps)));
      const py = Math.max(0, Math.min(png.height - 1, Math.round(y0 + ((y1 - y0) * s) / steps)));
      for (let dy = -1; dy <= 1; dy++) {
        const y = Math.max(0, Math.min(png.height - 1, py + dy));
        const idx = (y * png.width + px) * 4;
        png.data[idx] = rgb[0];
        png.data[idx + 1] = rgb[1];
        png.data[idx + 2] = rgb[2];
        png.data[idx + 3] = 255;
      }
    }
  }
}

export function buildDepthDiffPanel(
  comparison: DepthComparisonResult,
  maxPanelEdge = 360,
): Buffer {
  const { metrics, refNorm, renderAligned, refSkyline, renderSkyline, ignoredMask } = comparison;
  const visRef = comparison.refPerceptual ?? refNorm;
  const visRen = comparison.renderPerceptual ?? renderAligned;
  const srcW = metrics.width;
  const srcH = metrics.height;
  const aspect = srcW / Math.max(1, srcH);
  const panelW = aspect >= 1 ? maxPanelEdge : Math.max(64, Math.round(maxPanelEdge * aspect));
  const panelH = aspect >= 1 ? Math.max(64, Math.round(maxPanelEdge / aspect)) : maxPanelEdge;
  const gap = 8;
  const outW = panelW * 3 + gap * 4;
  const outH = panelH + gap * 2;
  const out = new PNG({ width: outW, height: outH });
  for (let i = 0; i < out.data.length; i += 4) out.data.writeUInt32BE(0x131a25ff, i);

  const xRefOff = gap;
  const xRenOff = gap * 2 + panelW;
  const xMapOff = gap * 3 + panelW * 2;

  for (let y = 0; y < panelH; y++) {
    const sy = Math.min(srcH - 1, Math.floor(((y + 0.5) / panelH) * srcH));
    for (let x = 0; x < panelW; x++) {
      const sx = Math.min(srcW - 1, Math.floor(((x + 0.5) / panelW) * srcW));
      const k = sy * srcW + sx;
      const r0 = visRef[k]!;
      const r1 = visRen[k]!;
      const c0 = infernoRgb(r0);
      const c1 = infernoRgb(r1);
      const isIgnored = Boolean(ignoredMask && ignoredMask[k]);
      const cDiff: [number, number, number] = isIgnored
        ? (((x + y) & 4) === 0 ? [58, 66, 78] : [36, 42, 52])
        : signedDepthErrorRgb(r1 - r0);

      const oRef = ((gap + y) * outW + xRefOff + x) * 4;
      out.data[oRef] = c0[0];
      out.data[oRef + 1] = c0[1];
      out.data[oRef + 2] = c0[2];
      out.data[oRef + 3] = 255;

      const oRen = ((gap + y) * outW + xRenOff + x) * 4;
      out.data[oRen] = c1[0];
      out.data[oRen + 1] = c1[1];
      out.data[oRen + 2] = c1[2];
      out.data[oRen + 3] = 255;

      const oMap = ((gap + y) * outW + xMapOff + x) * 4;
      out.data[oMap] = cDiff[0];
      out.data[oMap + 1] = cDiff[1];
      out.data[oMap + 2] = cDiff[2];
      out.data[oMap + 3] = 255;
    }
  }

  // Overlay reference (cyan) and render (amber) skylines on the diff panel when sky is present.
  if (metrics.skylineComparable && refSkyline && renderSkyline) {
    drawPolyline(out, xMapOff, gap, panelW, panelH, refSkyline, [42, 225, 255]);
    drawPolyline(out, xMapOff, gap, panelW, panelH, renderSkyline, [255, 196, 48]);
  }

  // Outline explicitly masked conflict boxes in muted slate gray.
  for (const box of metrics.ignoredBoxes ?? []) {
    const [l, t, r, b] = box;
    drawRectBorder(out, xMapOff + l * panelW, gap + t * panelH, xMapOff + r * panelW, gap + b * panelH, [130, 145, 165], 1);
  }

  // Highlight Top-3 depth residual hotspot boxes on both the render depth panel and signed diff panel.
  const colors: [number, number, number][] = [[255, 64, 64], [255, 168, 48], [255, 224, 96]];
  for (const [idx, spot] of metrics.topDepthHotspots.entries()) {
    const [l, t, r, b] = spot.box;
    const color = colors[idx] ?? [255, 168, 48];
    drawRectBorder(out, xMapOff + l * panelW, gap + t * panelH, xMapOff + r * panelW, gap + b * panelH, color, 2);
    drawRectBorder(out, xRenOff + l * panelW, gap + t * panelH, xRenOff + r * panelW, gap + b * panelH, color, 1);
  }

  return PNG.sync.write(out);
}
