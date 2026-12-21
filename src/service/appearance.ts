import { z } from "zod";
import { PNG } from "pngjs";
import { referenceRendersCode, renderCode } from "./blender.js";
import type { ImageBox, REFERENCE_ASSETS } from "./store.js";

const name = z.string().min(1).max(256);
const value = z.union([z.number(), z.array(z.number()).min(2).max(4)]);
const socket = { node: name, socket: name, value };
const tweakSchema = z.discriminatedUnion("target", [
  z.object({ target: z.literal("materialInput"), material: name, ...socket }),
  z.object({ target: z.literal("worldInput"), ...socket }),
  z.object({ target: z.literal("light"), object: name, value,
    property: z.enum(["energy", "color", "size", "size_y", "shadow_soft_size", "angle", "spot_size", "spot_blend"]) }),
  z.object({ target: z.literal("exposure"), value: z.number() }),
  z.object({ target: z.literal("objectTransform"), object: name, value: z.array(z.number()).length(3),
    property: z.enum(["location", "rotation_euler", "scale"]) }),
]);
export const tweaksSchema = z.array(tweakSchema).min(1).max(30);
export const leapCodeSchema = z.string().min(1).max(120000);
export const appearanceCandidateSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("leap"), label: name, code: leapCodeSchema }),
  z.object({ mode: z.literal("tweak"), label: name, tweaks: tweaksSchema }),
]);
export type AppearanceCandidate = z.infer<typeof appearanceCandidateSchema>;
type Tweak = z.infer<typeof tweakSchema>;

export type AppearanceTarget = {
  id: string;
  criterionId: string;
  reference: typeof REFERENCE_ASSETS[number];
  targetBox: ImageBox;
  protectedBox: ImageBox;
  geometryNodeIds?: string[];
};

export type LightingHypothesis = {
  id: string;
  targetIds: string[];
  visibility: "visible" | "inferred";
  evidence: string;
};

export type AppearanceDiagnostic =
  | { kind: "lights_off"; lightId: string; objectNames: string[] }
  | { kind: "compositor_off" };

export type AppearanceFinding = {
  targetId: string;
  evidenceId: string;
  targetPassed: boolean;
  protectedPassed: boolean;
  lightingAssessment?: { lightId: string; status: "supported" | "uncertain" | "rejected"; observation: string };
};

export type RegionValues = {
  p5?: number;
  p50: number;
  p90: number;
  p95?: number;
  p99?: number;
  highlightFrac?: number;
  darkFrac?: number;
  lumaStd?: number;
  meanRgb?: [number, number, number];
  meanLab?: [number, number, number];
  meanSat?: number;
  detailGrad?: number;
};

export type ColorAlignmentSeverity = "aligned" | "moderate_drift" | "severe_mismatch";

export type RegionColorComparison = {
  deltaE: number;
  deltaRgb: number;
  deltaLumaP5?: number;
  deltaLumaP50: number;
  deltaLumaP95: number;
  deltaLumaP99?: number;
  contrastRatio?: number;
  lumaStdRatio?: number;
  deltaHighlightFrac?: number;
  deltaSat: number;
  detailRatio: number;
  highFreqRatio?: number;
  severity: ColorAlignmentSeverity;
  summary: string;
};

export type ResidualHotspot = {
  id: string;
  row: number;
  col: number;
  box: ImageBox;
  score: number;
  reason: string;
};

export type ViewBandColorMetrics = {
  band: "whole" | "top_sky" | "mid_subject" | "bottom_foreground";
  box: ImageBox;
  reference: RegionValues;
  render: RegionValues;
  comparison: RegionColorComparison;
};

export type ViewColorMetrics = {
  reference: typeof REFERENCE_ASSETS[number];
  isStructuredReference: boolean;
  gridMeanDeltaE: number;
  gridMaxDeltaE: number;
  worstGridCell: { row: number; col: number; deltaE: number };
  patchSsimMean?: number;
  worstPatch?: ResidualHotspot;
  topResidualBoxes?: ResidualHotspot[];
  whole: RegionColorComparison;
  bands: ViewBandColorMetrics[];
  severity: ColorAlignmentSeverity;
  summary: string;
};

export type AppearanceEvidence = {
  id: string;
  targetId: string;
  file: string;
  diagnostic?: AppearanceDiagnostic;
  columns: { label: string; target: RegionValues; protected: RegionValues }[];
  comparison?: {
    isStructuredReference: boolean;
    target: RegionColorComparison;
    protected: RegionColorComparison;
  };
  inspected?: boolean;
};

export function tweakCode(tweaks: Tweak[]): string {
  return `
def _apply_tweak(change):
    kind = change['target']
    scene = bpy.context.scene
    if kind in ('materialInput', 'worldInput'):
        owner = bpy.data.materials.get(change['material']) if kind == 'materialInput' else scene.world
        node = owner.node_tree.nodes.get(change['node']) if owner and owner.node_tree else None
        inputs = [s for s in node.inputs if s.identifier == change['socket']] if node else []
        if not inputs and node:
            inputs = [s for s in node.inputs if s.name == change['socket']]
        if len(inputs) != 1 or inputs[0].is_linked:
            raise ValueError('Tweak needs one existing unlinked input: ' + change['node'] + ' / ' + change['socket'])
        target, prop = inputs[0], 'default_value'
    elif kind == 'exposure':
        target, prop = scene.view_settings, 'exposure'
    else:
        obj = scene.objects.get(change['object'])
        if obj is None or (kind == 'light' and obj.type != 'LIGHT'):
            raise ValueError('Tweak target is missing or has the wrong type: ' + change['object'])
        target, prop = (obj.data if kind == 'light' else obj), change['property']
        if prop == 'rotation_euler' and obj.rotation_mode in {'QUATERNION', 'AXIS_ANGLE'}:
            raise ValueError('Tweak rotation_euler requires an existing Euler rotation mode')
    spec = target.bl_rna.properties.get(prop)
    value = change['value']
    if not spec or spec.is_readonly or spec.type not in {'FLOAT', 'INT'}:
        raise ValueError('Tweak needs a writable numeric property: ' + prop)
    values = value if isinstance(value, list) else [value]
    if spec.is_array != isinstance(value, list) or (spec.is_array and spec.array_length != len(values)):
        raise ValueError('Tweak value must match the property dimensions: ' + prop)
    if any(v < spec.hard_min or v > spec.hard_max or (spec.type == 'INT' and int(v) != v) for v in values):
        raise ValueError('Tweak value is outside the property range: ' + prop)
    if spec.type == 'INT':
        value = [int(v) for v in values] if spec.is_array else int(value)
    setattr(target, prop, value)

for _change in ${JSON.stringify(tweaks)}:
    _apply_tweak(_change)
`;
}

export function comparisonFrameCode(): string {
  return `
def _appearance_frame():
    s = bpy.context.scene
    r = s.render
    return (s.name, s.frame_current, s.frame_subframe, s.camera.name if s.camera else None,
            r.engine, r.resolution_x, r.resolution_y, r.resolution_percentage,
            r.pixel_aspect_x, r.pixel_aspect_y, r.use_border, r.use_crop_to_border,
            r.border_min_x, r.border_min_y, r.border_max_x, r.border_max_y,
            s.cycles.samples, s.cycles.seed)
`;
}

export function appearancePreviewCode(path: string): string {
  return `
_r = bpy.context.scene.render
_scale = min(_r.resolution_percentage / 100, 512 / max(_r.resolution_x, _r.resolution_y))
_r.resolution_x = max(4, int(_r.resolution_x * _scale))
_r.resolution_y = max(4, int(_r.resolution_y * _scale))
_r.resolution_percentage = 100
bpy.context.scene.cycles.samples = min(bpy.context.scene.cycles.samples, 8)
${renderCode(path)}
`;
}

export function appearanceDiagnosticCode(
  baseline: string,
  variant: string,
  diagnostic: AppearanceDiagnostic,
  camera?: { cameraName: string; image: string },
): string {
  const paired = (output: string) => camera ? referenceRendersCode([{ ...camera, output }]) : undefined;
  const toggle = diagnostic.kind === "lights_off" ? `
_lights = [_scene.objects.get(name) for name in ${JSON.stringify(diagnostic.objectNames)}]
if any(obj is None or obj.type != 'LIGHT' or obj.hide_render for obj in _lights):
    raise ValueError("Diagnostic requires visible Blender light objects in the selected scene.")
` : "";
  const change = diagnostic.kind === "lights_off" ? `
for _light in _lights:
    _light.hide_render = True
` : "_scene.render.use_compositing = False";
  return `
_scene = bpy.context.scene
${toggle}
${paired(baseline) ?? appearancePreviewCode(baseline)}
${change}
${paired(variant) ?? renderCode(variant)}
`;
}

function srgbChannelToLinear(c: number): number {
  const n = Math.max(0, Math.min(255, c)) / 255;
  return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
}

export function srgbToLab(r: number, g: number, b: number): [number, number, number] {
  const rl = srgbChannelToLinear(r);
  const gl = srgbChannelToLinear(g);
  const bl = srgbChannelToLinear(b);
  const x = (rl * 0.4124564 + gl * 0.3575761 + bl * 0.1804375) / 0.95047;
  const y = (rl * 0.2126729 + gl * 0.7151522 + bl * 0.0721750) / 1.0;
  const z = (rl * 0.0193339 + gl * 0.1191920 + bl * 0.9503041) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [
    Number((116 * fy - 16).toFixed(1)),
    Number((500 * (fx - fy)).toFixed(1)),
    Number((200 * (fy - fz)).toFixed(1)),
  ];
}

function round1(value: number): number {
  return Number(value.toFixed(1));
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

export function isStructuredRegion(values: RegionValues): boolean {
  const dynamicRange = (values.p95 ?? values.p90) - (values.p5 ?? values.p50);
  return dynamicRange >= 10 || (values.detailGrad ?? 0) >= 0.003;
}

export function measureImageRegion(
  image: PNG,
  box: ImageBox,
  sampleWidth = 120,
  sampleHeight = 90,
  background: readonly [number, number, number] = [0x13, 0x1a, 0x25],
): RegionValues {
  const [left, top, right, bottom] = box;
  const width = Math.max(1, sampleWidth);
  const height = Math.max(1, sampleHeight);
  const histogram = new Uint32Array(256);
  const lumas = new Float32Array(width * height);
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumSat = 0;
  let sumLuma = 0;
  let sumLumaSq = 0;
  let highlightCount = 0;
  let darkCount = 0;
  for (let y = 0; y < height; y++) {
    const sourceY = Math.min(image.height - 1, Math.floor((top + (bottom - top) * (y + 0.5) / height) * image.height));
    for (let x = 0; x < width; x++) {
      const sourceX = Math.min(image.width - 1, Math.floor((left + (right - left) * (x + 0.5) / width) * image.width));
      const idx = (sourceY * image.width + sourceX) * 4;
      const alpha = image.data[idx + 3]! / 255;
      const r = Math.round(image.data[idx]! * alpha + background[0] * (1 - alpha));
      const g = Math.round(image.data[idx + 1]! * alpha + background[1] * (1 - alpha));
      const b = Math.round(image.data[idx + 2]! * alpha + background[2] * (1 - alpha));
      sumR += r;
      sumG += g;
      sumB += b;
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      const sat = mx > 0 ? (mx - mn) / mx : 0;
      sumSat += sat;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const lumaNorm = luma / 255;
      lumas[y * width + x] = lumaNorm;
      sumLuma += lumaNorm;
      sumLumaSq += lumaNorm * lumaNorm;
      if (luma >= 210 || (sat >= 0.45 && mx >= 215)) highlightCount++;
      if (luma <= 25) darkCount++;
      const bucket = Math.max(0, Math.min(255, Math.round(luma)));
      histogram[bucket] = histogram[bucket]! + 1;
    }
  }
  const total = width * height;
  const percentile = (fraction: number): number => {
    let seen = 0;
    for (let i = 0; i < histogram.length; i++) {
      seen += histogram[i]!;
      if (seen >= total * fraction) return i;
    }
    return 255;
  };
  let gradSum = 0;
  const gradCount = Math.max(1, (width - 1) * (height - 1));
  if (width > 1 && height > 1) {
    for (let y = 0; y < height - 1; y++) {
      for (let x = 0; x < width - 1; x++) {
        const c = lumas[y * width + x]!;
        gradSum += Math.abs(lumas[y * width + x + 1]! - c) + Math.abs(lumas[(y + 1) * width + x]! - c);
      }
    }
  }
  const meanLuma = sumLuma / total;
  const lumaStd = Math.sqrt(Math.max(0, sumLumaSq / total - meanLuma * meanLuma));
  const meanRgb: [number, number, number] = [round1(sumR / total), round1(sumG / total), round1(sumB / total)];
  return {
    p5: percentile(0.05),
    p50: percentile(0.5),
    p90: percentile(0.9),
    p95: percentile(0.95),
    p99: percentile(0.99),
    highlightFrac: round4(highlightCount / total),
    darkFrac: round4(darkCount / total),
    lumaStd: round4(lumaStd),
    meanRgb,
    meanLab: srgbToLab(meanRgb[0], meanRgb[1], meanRgb[2]),
    meanSat: round3(sumSat / total),
    detailGrad: round4(gradSum / gradCount),
  };
}

export function compareRegionColor(reference: RegionValues, render: RegionValues): RegionColorComparison {
  const refLab = reference.meanLab ?? [reference.p50 * 100 / 255, 0, 0];
  const renLab = render.meanLab ?? [render.p50 * 100 / 255, 0, 0];
  const deltaE = round1(Math.hypot(renLab[0] - refLab[0], renLab[1] - refLab[1], renLab[2] - refLab[2]));
  const refRgb = reference.meanRgb ?? [reference.p50, reference.p50, reference.p50];
  const renRgb = render.meanRgb ?? [render.p50, render.p50, render.p50];
  const deltaRgb = round1(Math.hypot(renRgb[0] - refRgb[0], renRgb[1] - refRgb[1], renRgb[2] - refRgb[2]));
  const refP5 = reference.p5 ?? reference.p50;
  const renP5 = render.p5 ?? render.p50;
  const refP95 = reference.p95 ?? reference.p90;
  const renP95 = render.p95 ?? render.p90;
  const refP99 = reference.p99 ?? refP95;
  const renP99 = render.p99 ?? renP95;
  const deltaLumaP5 = renP5 - refP5;
  const deltaLumaP50 = render.p50 - reference.p50;
  const deltaLumaP95 = renP95 - refP95;
  const deltaLumaP99 = renP99 - refP99;
  const refRange = Math.max(0, refP95 - refP5);
  const renRange = Math.max(0, renP95 - renP5);
  const contrastRatio = refRange >= 16 ? Number((renRange / refRange).toFixed(2)) : 1;
  const refStd = reference.lumaStd ?? 0;
  const renStd = render.lumaStd ?? 0;
  const lumaStdRatio = refStd >= 0.06 ? Number((renStd / refStd).toFixed(2)) : 1;
  const refHighlight = reference.highlightFrac ?? 0;
  const renHighlight = render.highlightFrac ?? 0;
  const deltaHighlightFrac = round4(renHighlight - refHighlight);
  const deltaSat = round3((render.meanSat ?? 0) - (reference.meanSat ?? 0));
  const refGrad = reference.detailGrad ?? 0;
  const renGrad = render.detailGrad ?? 0;
  const detailRatio = refGrad >= 0.003 ? Number((renGrad / refGrad).toFixed(2)) : 1;

  const severeContrast = (refRange >= 32 && (contrastRatio < 0.55 || contrastRatio > 1.75))
    || (refStd >= 0.09 && lumaStdRatio < 0.58);
  const severeDarkFloor = Math.abs(deltaLumaP5) >= 34;
  const severeHighlightLoss = refHighlight >= 0.035 && deltaHighlightFrac <= -0.025;
  const severeDetailLoss = refGrad >= 0.008 && detailRatio < 0.35;
  const moderateContrast = (refRange >= 32 && (contrastRatio < 0.70 || contrastRatio > 1.45))
    || (refStd >= 0.09 && lumaStdRatio < 0.75);
  const moderateDarkFloor = Math.abs(deltaLumaP5) >= 20;
  const moderateHighlightLoss = refHighlight >= 0.025 && deltaHighlightFrac <= -0.015;

  const severe = deltaE >= 22 || Math.abs(deltaLumaP50) >= 42 || Math.abs(deltaSat) >= 0.22
    || severeContrast || severeDarkFloor || severeHighlightLoss || severeDetailLoss;
  const moderate = !severe && (deltaE >= 12 || Math.abs(deltaLumaP50) >= 24 || Math.abs(deltaSat) >= 0.12
    || detailRatio < 0.45 || moderateContrast || moderateDarkFloor || moderateHighlightLoss);
  const severity: ColorAlignmentSeverity = severe ? "severe_mismatch" : moderate ? "moderate_drift" : "aligned";

  const notes: string[] = [
    `dE=${deltaE}`,
    `dLuma50=${deltaLumaP50 >= 0 ? "+" : ""}${deltaLumaP50}`,
    `dP5=${deltaLumaP5 >= 0 ? "+" : ""}${deltaLumaP5}`,
    `contrast=${contrastRatio}`,
    ...(refStd >= 0.06 ? [`stdRatio=${lumaStdRatio}`] : []),
    `dSat=${deltaSat >= 0 ? "+" : ""}${deltaSat}`,
  ];
  if (refHighlight >= 0.015 || Math.abs(deltaHighlightFrac) >= 0.015) {
    notes.push(`dHi=${deltaHighlightFrac >= 0 ? "+" : ""}${(deltaHighlightFrac * 100).toFixed(1)}%`);
  }
  if (refGrad >= 0.003) notes.push(`detailRatio=${detailRatio}`);
  if (renLab[1] - refLab[1] <= -8) notes.push("greener cast");
  else if (renLab[1] - refLab[1] >= 8) notes.push("redder/magenta cast");
  if (renLab[2] - refLab[2] >= 8) notes.push("warmer/yellower cast");
  else if (renLab[2] - refLab[2] <= -8) notes.push("cooler/bluer cast");
  if (deltaLumaP50 <= -24) notes.push("darker exposure");
  else if (deltaLumaP50 >= 24) notes.push("brighter/washed exposure");
  if ((severeContrast || moderateContrast) && (contrastRatio < 0.70 || lumaStdRatio < 0.75)) notes.push("flat/compressed lighting contrast");
  else if (severeContrast && contrastRatio > 1.75) notes.push("excessive contrast");
  if (deltaLumaP5 >= 34) notes.push("washed dark floor");
  else if (deltaLumaP5 <= -34) notes.push("crushed shadows");
  if (severeHighlightLoss) notes.push("missing bright/neon highlights");
  if (severeDetailLoss) notes.push("missing high-freq detail");
  return {
    deltaE,
    deltaRgb,
    deltaLumaP5,
    deltaLumaP50,
    deltaLumaP95,
    deltaLumaP99,
    contrastRatio,
    lumaStdRatio,
    deltaHighlightFrac,
    deltaSat,
    detailRatio,
    highFreqRatio: detailRatio,
    severity,
    summary: notes.join(", "),
  };
}

const BAND_SPECS: { band: ViewBandColorMetrics["band"]; box: ImageBox }[] = [
  { band: "whole", box: [0, 0, 1, 1] },
  { band: "top_sky", box: [0, 0, 1, 0.33] },
  { band: "mid_subject", box: [0, 0.33, 1, 0.67] },
  { band: "bottom_foreground", box: [0, 0.67, 1, 1] },
];

function patchLuminanceSsim(refPng: PNG, renPng: PNG, box: ImageBox, w = 16, h = 16): number {
  const [left, top, right, bottom] = box;
  const n = w * h;
  let meanX = 0, meanY = 0;
  const xs = new Float32Array(n);
  const ys = new Float32Array(n);
  for (let py = 0; py < h; py++) {
    const syRef = Math.min(refPng.height - 1, Math.floor((top + (bottom - top) * (py + 0.5) / h) * refPng.height));
    const syRen = Math.min(renPng.height - 1, Math.floor((top + (bottom - top) * (py + 0.5) / h) * renPng.height));
    for (let px = 0; px < w; px++) {
      const sxRef = Math.min(refPng.width - 1, Math.floor((left + (right - left) * (px + 0.5) / w) * refPng.width));
      const sxRen = Math.min(renPng.width - 1, Math.floor((left + (right - left) * (px + 0.5) / w) * renPng.width));
      const iRef = (syRef * refPng.width + sxRef) * 4;
      const iRen = (syRen * renPng.width + sxRen) * 4;
      const lx = (0.2126 * refPng.data[iRef]! + 0.7152 * refPng.data[iRef + 1]! + 0.0722 * refPng.data[iRef + 2]!) / 255;
      const ly = (0.2126 * renPng.data[iRen]! + 0.7152 * renPng.data[iRen + 1]! + 0.0722 * renPng.data[iRen + 2]!) / 255;
      const k = py * w + px;
      xs[k] = lx;
      ys[k] = ly;
      meanX += lx;
      meanY += ly;
    }
  }
  meanX /= n;
  meanY /= n;
  let varX = 0, varY = 0, covXY = 0;
  for (let k = 0; k < n; k++) {
    const dx = xs[k]! - meanX;
    const dy = ys[k]! - meanY;
    varX += dx * dx;
    varY += dy * dy;
    covXY += dx * dy;
  }
  varX /= n;
  varY /= n;
  covXY /= n;
  const c1 = 0.01 * 0.01;
  const c2 = 0.03 * 0.03;
  const num = (2 * meanX * meanY + c1) * (2 * covXY + c2);
  const den = (meanX * meanX + meanY * meanY + c1) * (varX + varY + c2);
  return Math.max(0, Math.min(1, den > 0 ? num / den : 1));
}

function classifyPatchReason(refVals: RegionValues, renVals: RegionValues, comp: RegionColorComparison, ssim: number): string {
  const refHi = refVals.highlightFrac ?? 0;
  const dHi = comp.deltaHighlightFrac ?? 0;
  if (refHi >= 0.03 && dHi <= -0.02) return "missing_highlight";
  if (dHi >= 0.04) return "excess_highlight";
  if ((comp.contrastRatio ?? 1) < 0.62) return "low_contrast";
  if (Math.abs(comp.deltaLumaP5 ?? 0) >= 24) return (comp.deltaLumaP5 ?? 0) > 0 ? "washed_dark_floor" : "crushed_shadows";
  if ((refVals.detailGrad ?? 0) >= 0.006 && comp.detailRatio < 0.45) return "low_detail";
  if (comp.deltaE >= 15) return "color_drift";
  if (ssim < 0.65) return "structure_drift";
  return "tone_drift";
}

export function compareAppearanceViews(
  referencePng: PNG,
  renderPng: PNG,
  reference: typeof REFERENCE_ASSETS[number],
): ViewColorMetrics {
  const bands: ViewBandColorMetrics[] = BAND_SPECS.map(({ band, box }) => {
    const refVals = measureImageRegion(referencePng, box, 120, 60);
    const renVals = measureImageRegion(renderPng, box, 120, 60);
    return { band, box, reference: refVals, render: renVals, comparison: compareRegionColor(refVals, renVals) };
  });
  const wholeBand = bands[0]!;
  const isStructuredReference = isStructuredRegion(wholeBand.reference);

  const gridCols = 4;
  const gridRows = 3;
  let gridSum = 0;
  let worstGridCell = { row: 0, col: 0, deltaE: 0 };
  for (let row = 0; row < gridRows; row++) {
    for (let col = 0; col < gridCols; col++) {
      const cellBox: ImageBox = [col / gridCols, row / gridRows, (col + 1) / gridCols, (row + 1) / gridRows];
      const refCell = measureImageRegion(referencePng, cellBox, 24, 24);
      const renCell = measureImageRegion(renderPng, cellBox, 24, 24);
      const de = compareRegionColor(refCell, renCell).deltaE;
      gridSum += de;
      if (de >= worstGridCell.deltaE) {
        worstGridCell = { row: row + 1, col: col + 1, deltaE: de };
      }
    }
  }
  const gridMeanDeltaE = round1(gridSum / (gridCols * gridRows));
  const gridMaxDeltaE = worstGridCell.deltaE;

  // 8x6 patch SSIM + multi-dimensional residual hotspot ranking (catches missing fog/rain/highlights/contrast even at low mean dE).
  const pCols = 8;
  const pRows = 6;
  let ssimSum = 0;
  const patchCandidates: ResidualHotspot[] = [];
  for (let row = 0; row < pRows; row++) {
    for (let col = 0; col < pCols; col++) {
      const box: ImageBox = [
        Number((col / pCols).toFixed(4)),
        Number((row / pRows).toFixed(4)),
        Number(((col + 1) / pCols).toFixed(4)),
        Number(((row + 1) / pRows).toFixed(4)),
      ];
      const ssim = patchLuminanceSsim(referencePng, renderPng, box, 16, 16);
      ssimSum += ssim;
      const refCell = measureImageRegion(referencePng, box, 18, 18);
      const renCell = measureImageRegion(renderPng, box, 18, 18);
      const comp = compareRegionColor(refCell, renCell);
      const contrastPen = Math.abs(1 - (comp.contrastRatio ?? 1));
      const detailPen = (refCell.detailGrad ?? 0) >= 0.005 ? Math.max(0, 1 - comp.detailRatio) : 0;
      const hiPen = Math.abs(comp.deltaHighlightFrac ?? 0) * 6;
      const darkPen = Math.abs(comp.deltaLumaP5 ?? 0) / 80;
      const score = round3((1 - ssim) * 0.45 + Math.min(1, comp.deltaE / 35) * 0.25 + Math.min(1, contrastPen) * 0.12 + Math.min(1, detailPen) * 0.10 + Math.min(1, hiPen + darkPen) * 0.08);
      patchCandidates.push({
        id: `G${row * pCols + col + 1}`,
        row: row + 1,
        col: col + 1,
        box,
        score,
        reason: classifyPatchReason(refCell, renCell, comp, ssim),
      });
    }
  }
  const patchSsimMean = round3(ssimSum / (pCols * pRows));
  patchCandidates.sort((a, b) => b.score - a.score);
  const topResidualBoxes = patchCandidates.slice(0, 3).map((item, idx) => ({ ...item, id: `G${idx + 1}` }));
  const worstPatch = topResidualBoxes[0];

  const severeBand = bands.some((b) => b.comparison.severity === "severe_mismatch");
  const moderateBand = bands.some((b) => b.comparison.severity === "moderate_drift");
  const severeSsim = isStructuredReference && patchSsimMean < 0.45;
  const moderateSsim = isStructuredReference && patchSsimMean < 0.62;
  const severity: ColorAlignmentSeverity =
    wholeBand.comparison.severity === "severe_mismatch" || gridMeanDeltaE >= 20 || (severeBand && gridMaxDeltaE >= 20) || severeSsim
      ? "severe_mismatch"
      : wholeBand.comparison.severity === "moderate_drift" || moderateBand || gridMeanDeltaE >= 11 || moderateSsim
        ? "moderate_drift"
        : "aligned";

  const worstBand = [...bands].slice(1).sort((a, b) => b.comparison.deltaE - a.comparison.deltaE)[0]!;
  const hotspotSummary = topResidualBoxes.length
    ? `, topGaps=${topResidualBoxes.map((h) => `${h.id}(r${h.row}c${h.col}:${h.reason})`).join("/")}`
    : "";
  const summary =
    `${reference} [${severity}]: ssim=${patchSsimMean}, grid4x3 mean dE=${gridMeanDeltaE} (max ${gridMaxDeltaE} at r${worstGridCell.row}c${worstGridCell.col}), ` +
    `whole(${wholeBand.comparison.summary}), worstBand=${worstBand.band}(${worstBand.comparison.summary})${hotspotSummary}`;

  return {
    reference,
    isStructuredReference,
    gridMeanDeltaE,
    gridMaxDeltaE,
    worstGridCell,
    patchSsimMean,
    ...(worstPatch ? { worstPatch } : {}),
    topResidualBoxes,
    whole: wholeBand.comparison,
    bands,
    severity,
    summary,
  };
}

function drawRectBorder(png: PNG, x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number], thickness = 2) {
  const clampX = (v: number) => Math.max(0, Math.min(png.width - 1, Math.round(v)));
  const clampY = (v: number) => Math.max(0, Math.min(png.height - 1, Math.round(v)));
  const left = clampX(x0), right = clampX(x1), top = clampY(y0), bottom = clampY(y1);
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

export function buildGlobalDiffPanel(
  referencePng: PNG,
  renderPng: PNG,
  metrics: ViewColorMetrics,
  maxPanelEdge = 420,
): Buffer {
  const aspect = referencePng.width / Math.max(1, referencePng.height);
  const panelW = aspect >= 1 ? maxPanelEdge : Math.max(64, Math.round(maxPanelEdge * aspect));
  const panelH = aspect >= 1 ? Math.max(64, Math.round(maxPanelEdge / aspect)) : maxPanelEdge;
  const gap = 8;
  const outW = panelW * 3 + gap * 4;
  const outH = panelH + gap * 2;
  const out = new PNG({ width: outW, height: outH });
  for (let i = 0; i < out.data.length; i += 4) out.data.writeUInt32BE(0x131a25ff, i);

  const refLuma = new Float32Array(panelW * panelH);
  const renLuma = new Float32Array(panelW * panelH);
  const refSat = new Float32Array(panelW * panelH);
  const renSat = new Float32Array(panelW * panelH);

  const xRefOff = gap;
  const xRenOff = gap * 2 + panelW;
  const xMapOff = gap * 3 + panelW * 2;

  for (let y = 0; y < panelH; y++) {
    const syRef = Math.min(referencePng.height - 1, Math.floor(((y + 0.5) / panelH) * referencePng.height));
    const syRen = Math.min(renderPng.height - 1, Math.floor(((y + 0.5) / panelH) * renderPng.height));
    for (let x = 0; x < panelW; x++) {
      const sxRef = Math.min(referencePng.width - 1, Math.floor(((x + 0.5) / panelW) * referencePng.width));
      const sxRen = Math.min(renderPng.width - 1, Math.floor(((x + 0.5) / panelW) * renderPng.width));
      const iRef = (syRef * referencePng.width + sxRef) * 4;
      const iRen = (syRen * renderPng.width + sxRen) * 4;
      const r0 = referencePng.data[iRef]!, g0 = referencePng.data[iRef + 1]!, b0 = referencePng.data[iRef + 2]!;
      const r1 = renderPng.data[iRen]!, g1 = renderPng.data[iRen + 1]!, b1 = renderPng.data[iRen + 2]!;
      const oRef = ((gap + y) * outW + xRefOff + x) * 4;
      out.data[oRef] = r0; out.data[oRef + 1] = g0; out.data[oRef + 2] = b0; out.data[oRef + 3] = 255;
      const oRen = ((gap + y) * outW + xRenOff + x) * 4;
      out.data[oRen] = r1; out.data[oRen + 1] = g1; out.data[oRen + 2] = b1; out.data[oRen + 3] = 255;
      const k = y * panelW + x;
      refLuma[k] = (0.2126 * r0 + 0.7152 * g0 + 0.0722 * b0) / 255;
      renLuma[k] = (0.2126 * r1 + 0.7152 * g1 + 0.0722 * b1) / 255;
      const mx0 = Math.max(r0, g0, b0), mn0 = Math.min(r0, g0, b0);
      const mx1 = Math.max(r1, g1, b1), mn1 = Math.min(r1, g1, b1);
      refSat[k] = mx0 > 0 ? (mx0 - mn0) / mx0 : 0;
      renSat[k] = mx1 > 0 ? (mx1 - mn1) / mx1 : 0;
    }
  }

  for (let y = 0; y < panelH; y++) {
    const yNext = Math.min(panelH - 1, y + 1);
    for (let x = 0; x < panelW; x++) {
      const xNext = Math.min(panelW - 1, x + 1);
      const k = y * panelW + x;
      const l0 = refLuma[k]!, l1 = renLuma[k]!;
      const gRef = Math.abs(refLuma[y * panelW + xNext]! - l0) + Math.abs(refLuma[yNext * panelW + x]! - l0);
      const gRen = Math.abs(renLuma[y * panelW + xNext]! - l1) + Math.abs(renLuma[yNext * panelW + x]! - l1);
      // Red: luma/highlight deficit or excess; Green: high-frequency texture/weather deficit; Blue: saturation/dark-floor shift.
      const lumaErr = Math.min(1, Math.abs(l1 - l0) * 2.6 + Math.max(0, (l0 - 0.75) - (l1 - 0.75)) * 2.5);
      const detailErr = Math.min(1, Math.max(0, gRef - gRen) * 6.5);
      const chromaErr = Math.min(1, Math.abs(renSat[k]! - refSat[k]!) * 2.0 + Math.max(0, (l1 - l0) * (1 - l0)) * 2.2);
      const oMap = ((gap + y) * outW + xMapOff + x) * 4;
      out.data[oMap] = Math.round(24 + lumaErr * 231);
      out.data[oMap + 1] = Math.round(20 + detailErr * 225);
      out.data[oMap + 2] = Math.round(32 + chromaErr * 223);
      out.data[oMap + 3] = 255;
    }
  }

  // Highlight Top-3 residual hotspot boxes on both the render panel (amber) and heatmap panel (bright red/yellow).
  const colors: [number, number, number][] = [[255, 64, 64], [255, 168, 48], [255, 224, 96]];
  for (const [idx, spot] of (metrics.topResidualBoxes ?? []).entries()) {
    const [l, t, r, b] = spot.box;
    const color = colors[idx] ?? [255, 168, 48];
    drawRectBorder(out, xMapOff + l * panelW, gap + t * panelH, xMapOff + r * panelW, gap + b * panelH, color, 2);
    drawRectBorder(out, xRenOff + l * panelW, gap + t * panelH, xRenOff + r * panelW, gap + b * panelH, color, 1);
  }
  return PNG.sync.write(out);
}

export function buildAppearanceEvidence(
  sources: { label: string; image: PNG }[],
  target: AppearanceTarget,
): { png: Buffer; columns: AppearanceEvidence["columns"]; comparison?: AppearanceEvidence["comparison"] } {
  const tile = 300, height = 180, swatchHeight = 16, rowHeight = height + swatchHeight, gap = 8;
  const output = new PNG({ width: sources.length * (tile + gap) + gap, height: 2 * rowHeight + 3 * gap });
  const background = [0x13, 0x1a, 0x25] as const;
  for (let index = 0; index < output.data.length; index += 4) {
    output.data.writeUInt32BE(0x131a25ff, index);
  }
  const boxes = [target.targetBox, target.protectedBox] as const;
  const columns = sources.map(({ label, image }, column) => {
    const values = boxes.map(([left, top, right, bottom], row) => {
      const ratio = (right - left) * image.width / ((bottom - top) * image.height);
      const width = Math.max(1, Math.min(tile, Math.round(height * ratio)));
      const rows = Math.max(1, Math.min(height, Math.round(tile / ratio)));
      const xOffset = gap + column * (tile + gap) + Math.floor((tile - width) / 2);
      const yOffset = gap + row * (rowHeight + gap) + Math.floor((height - rows) / 2);
      const histogram = new Uint32Array(256);
      const lumas = new Float32Array(width * rows);
      let sumR = 0, sumG = 0, sumB = 0, sumSat = 0, sumLuma = 0, sumLumaSq = 0, highlightCount = 0, darkCount = 0;
      for (let y = 0; y < rows; y++) {
        const sourceY = Math.min(image.height - 1, Math.floor((top + (bottom - top) * (y + 0.5) / rows) * image.height));
        for (let x = 0; x < width; x++) {
          const sourceX = Math.min(image.width - 1, Math.floor((left + (right - left) * (x + 0.5) / width) * image.width));
          const index = (sourceY * image.width + sourceX) * 4;
          const out = ((y + yOffset) * output.width + x + xOffset) * 4;
          const alpha = image.data[index + 3]! / 255;
          for (let channel = 0; channel < 3; channel++) {
            output.data[out + channel] = Math.round(image.data[index + channel]! * alpha + background[channel]! * (1 - alpha));
          }
          const r = output.data[out]!;
          const g = output.data[out + 1]!;
          const b = output.data[out + 2]!;
          sumR += r; sumG += g; sumB += b;
          const mx = Math.max(r, g, b);
          const mn = Math.min(r, g, b);
          const sat = mx > 0 ? (mx - mn) / mx : 0;
          sumSat += sat;
          const lumaFloat = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const lumaNorm = lumaFloat / 255;
          lumas[y * width + x] = lumaNorm;
          sumLuma += lumaNorm;
          sumLumaSq += lumaNorm * lumaNorm;
          if (lumaFloat >= 210 || (sat >= 0.45 && mx >= 215)) highlightCount++;
          if (lumaFloat <= 25) darkCount++;
          const luma = Math.round(lumaFloat);
          histogram[luma] = histogram[luma]! + 1;
        }
      }
      const total = width * rows;
      function percentile(fraction: number): number {
        let seen = 0;
        for (let i = 0; i < histogram.length; i++) {
          seen += histogram[i]!;
          if (seen >= total * fraction) return i;
        }
        return 255;
      }
      let gradSum = 0;
      const gradCount = Math.max(1, (width - 1) * (rows - 1));
      if (width > 1 && rows > 1) {
        for (let y = 0; y < rows - 1; y++) {
          for (let x = 0; x < width - 1; x++) {
            const c = lumas[y * width + x]!;
            gradSum += Math.abs(lumas[y * width + x + 1]! - c) + Math.abs(lumas[(y + 1) * width + x]! - c);
          }
        }
      }
      const meanR = Math.round(sumR / total);
      const meanG = Math.round(sumG / total);
      const meanB = Math.round(sumB / total);
      // Draw a bottom mean-color swatch strip under each tile for instant side-by-side cast inspection.
      const swatchX = gap + column * (tile + gap);
      const swatchY = gap + row * (rowHeight + gap) + height + 2;
      for (let sy = 0; sy < swatchHeight - 2; sy++) {
        for (let sx = 0; sx < tile; sx++) {
          const out = ((swatchY + sy) * output.width + swatchX + sx) * 4;
          output.data[out] = meanR;
          output.data[out + 1] = meanG;
          output.data[out + 2] = meanB;
          output.data[out + 3] = 255;
        }
      }
      const meanLuma = sumLuma / total;
      const lumaStd = Math.sqrt(Math.max(0, sumLumaSq / total - meanLuma * meanLuma));
      const meanRgb: [number, number, number] = [round1(sumR / total), round1(sumG / total), round1(sumB / total)];
      return {
        p5: percentile(0.05),
        p50: percentile(0.5),
        p90: percentile(0.9),
        p95: percentile(0.95),
        p99: percentile(0.99),
        highlightFrac: round4(highlightCount / total),
        darkFrac: round4(darkCount / total),
        lumaStd: round4(lumaStd),
        meanRgb,
        meanLab: srgbToLab(meanRgb[0], meanRgb[1], meanRgb[2]),
        meanSat: round3(sumSat / total),
        detailGrad: round4(gradSum / gradCount),
      };
    });
    return { label, target: values[0]!, protected: values[1]! };
  });
  const refCol = columns.find((col) => col.label === "Reference");
  const curCol = columns.find((col) => col.label === "Current render");
  const comparison = refCol && curCol ? {
    isStructuredReference: isStructuredRegion(refCol.target) || isStructuredRegion(refCol.protected),
    target: compareRegionColor(refCol.target, curCol.target),
    protected: compareRegionColor(refCol.protected, curCol.protected),
  } : undefined;
  return { png: PNG.sync.write(output), columns, ...(comparison ? { comparison } : {}) };
}

export type ReferenceBandPrior = {
  band: "whole" | "top_sky" | "mid_subject" | "bottom_foreground";
  box: ImageBox;
  p5: number;
  p50: number;
  p95: number;
  highlightFrac: number;
  darkFrac: number;
  meanRgb: [number, number, number];
  meanLab: [number, number, number];
  meanSat: number;
  warmth: "warm" | "neutral" | "cool";
};

export type ReferenceTargetPrior = {
  targetId: string;
  targetLab: [number, number, number];
  protectedLab: [number, number, number];
  targetP50: number;
  protectedP50: number;
  deltaL: number;
  targetLighterThanProtected: boolean;
};

export type ReferenceColorPrior = {
  reference: typeof REFERENCE_ASSETS[number];
  bands: ReferenceBandPrior[];
  targets: ReferenceTargetPrior[];
  summary: string;
};

export function extractReferenceColorPrior(
  refPng: PNG,
  reference: typeof REFERENCE_ASSETS[number],
  targets: AppearanceTarget[] = [],
): ReferenceColorPrior {
  const bandDefs: { band: ReferenceBandPrior["band"]; box: ImageBox }[] = [
    { band: "whole", box: [0, 0, 1, 1] },
    { band: "top_sky", box: [0, 0, 1, 0.34] },
    { band: "mid_subject", box: [0, 0.33, 1, 0.67] },
    { band: "bottom_foreground", box: [0, 0.66, 1, 1] },
  ];
  const bands: ReferenceBandPrior[] = bandDefs.map(({ band, box }) => {
    const m = measureImageRegion(refPng, box);
    const lab = m.meanLab ?? [round1(m.p50 * 100 / 255), 0, 0];
    const warmth: ReferenceBandPrior["warmth"] = lab[2] >= 6 ? "warm" : lab[2] <= -6 ? "cool" : "neutral";
    return {
      band,
      box,
      p5: m.p5 ?? m.p50,
      p50: m.p50,
      p95: m.p95 ?? m.p90,
      highlightFrac: m.highlightFrac ?? 0,
      darkFrac: m.darkFrac ?? 0,
      meanRgb: m.meanRgb ?? [m.p50, m.p50, m.p50],
      meanLab: lab,
      meanSat: m.meanSat ?? 0,
      warmth,
    };
  });
  const targetPriors: ReferenceTargetPrior[] = targets
    .filter((t) => t.reference === reference)
    .map((t) => {
      const tm = measureImageRegion(refPng, t.targetBox);
      const pm = measureImageRegion(refPng, t.protectedBox);
      const targetLab = tm.meanLab ?? [round1(tm.p50 * 100 / 255), 0, 0];
      const protectedLab = pm.meanLab ?? [round1(pm.p50 * 100 / 255), 0, 0];
      return {
        targetId: t.id,
        targetLab,
        protectedLab,
        targetP50: tm.p50,
        protectedP50: pm.p50,
        deltaL: round1(targetLab[0] - protectedLab[0]),
        targetLighterThanProtected: targetLab[0] >= protectedLab[0],
      };
    });
  const whole = bands[0]!;
  const sky = bands[1]!;
  const fg = bands[3]!;
  const summary =
    `${reference} prior: whole p5=${whole.p5}/p50=${whole.p50}/p95=${whole.p95} ` +
    `(hi=${(whole.highlightFrac * 100).toFixed(1)}%, dark=${(whole.darkFrac * 100).toFixed(1)}%, sat=${whole.meanSat}, ${whole.warmth}); ` +
    `sky p50=${sky.p50} (${sky.warmth}); fg p50=${fg.p50} (${fg.warmth})` +
    (targetPriors.length
      ? `; targets: ${targetPriors.map((t) => `${t.targetId}(dL=${t.deltaL >= 0 ? "+" : ""}${t.deltaL})`).join(", ")}`
      : "");
  return { reference, bands, targets: targetPriors, summary };
}

export type BackpropBaselineMetrics = {
  failedChecksCount: number;
  maxErrorRatio: number;
  gridMeanDeltaE?: number;
  patchSsimMean?: number;
  visualScore?: number;
};

export function compareBackpropRegression(
  before: BackpropBaselineMetrics,
  after: BackpropBaselineMetrics,
): { regressed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (after.failedChecksCount > before.failedChecksCount) {
    reasons.push(`failed referenceChecks increased (${before.failedChecksCount} -> ${after.failedChecksCount})`);
  }
  if (Number.isFinite(before.maxErrorRatio) && Number.isFinite(after.maxErrorRatio) &&
      after.maxErrorRatio > before.maxErrorRatio + 0.25 && after.maxErrorRatio > 1.0) {
    reasons.push(`worst referenceCheck error ratio worsened (${before.maxErrorRatio.toFixed(2)} -> ${after.maxErrorRatio.toFixed(2)})`);
  }
  if (before.gridMeanDeltaE !== undefined && after.gridMeanDeltaE !== undefined &&
      after.gridMeanDeltaE > before.gridMeanDeltaE + 6.0 && after.gridMeanDeltaE >= 16) {
    reasons.push(`global gridMeanDeltaE worsened (${before.gridMeanDeltaE.toFixed(1)} -> ${after.gridMeanDeltaE.toFixed(1)})`);
  }
  if (before.patchSsimMean !== undefined && after.patchSsimMean !== undefined &&
      after.patchSsimMean < before.patchSsimMean - 0.08 && after.patchSsimMean < 0.72) {
    reasons.push(`global patchSsimMean dropped (${before.patchSsimMean.toFixed(3)} -> ${after.patchSsimMean.toFixed(3)})`);
  }
  return { regressed: reasons.length > 0, reasons };
}
