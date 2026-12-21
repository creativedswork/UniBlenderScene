import { PNG } from "pngjs";
import type { ExcludedReferenceRegion, ImageBox, REFERENCE_ASSETS } from "./store.js";
import type { ReferenceViewInventory } from "./workflow-guards.js";

// ---------------------------------------------------------------------------
// M01: Auto Geometry Regime types & helper
// ---------------------------------------------------------------------------

export type GeometryRegime = "open_sky" | "enclosed_or_tabletop" | "overhead";

export type RegimeDetectionResult = {
  regime: GeometryRegime;
  topSkyFraction: number;
  nonSkyDepthStd: number;
  ceilingLikeGradient: boolean;
  reason: string;
};

// ---------------------------------------------------------------------------
// M02: Generic Camera Intrinsics Prior (Vanishing Points + Horizon + Auto-Roll)
// ---------------------------------------------------------------------------

export type StraightLinePriorStatus = "two_vp" | "single_vp" | "vertical_only" | "unavailable";

export type CameraPriorEstimate = {
  reference: typeof REFERENCE_ASSETS[number];
  straightLinePrior: StraightLinePriorStatus;
  lineSegmentCount: number;
  verticalSegmentCount: number;
  horizontalSegmentCount: number;
  rollDeg: number;
  horizonY?: number;
  pitchHint?: "level" | "looking_up" | "looking_down";
  lensRangeMm?: [number, number];
  estimatedLensMm?: number;
  vanishingPoints?: [number, number][];
  confidence: number;
  summary: string;
};

type LineSegment = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  mx: number;
  my: number;
  length: number;
  angleRad: number; // direction along segment in [-pi/2, pi/2)
  // Normalized homogeneous line equation a*x + b*y + c = 0 with a^2 + b^2 = 1
  a: number;
  b: number;
  c: number;
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function round4(v: number): number {
  return Number(v.toFixed(4));
}

function weightedMedian(values: number[], weights: number[]): number {
  if (!values.length) return 0;
  const pairs = values.map((v, i) => ({ v, w: Math.max(1e-6, weights[i] ?? 1) }));
  pairs.sort((a, b) => a.v - b.v);
  const totalW = pairs.reduce((acc, p) => acc + p.w, 0);
  let acc = 0;
  for (const p of pairs) {
    acc += p.w;
    if (acc >= totalW * 0.5) return p.v;
  }
  return pairs[pairs.length - 1]!.v;
}

function downsampleLuma(png: PNG, maxEdge = 256): { width: number; height: number; luma: Float32Array; rgba: Uint8Array } {
  const scale = Math.min(1, maxEdge / Math.max(png.width, png.height, 1));
  const width = Math.max(16, Math.round(png.width * scale));
  const height = Math.max(16, Math.round(png.height * scale));
  const luma = new Float32Array(width * height);
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(png.height - 1, Math.floor(((y + 0.5) / height) * png.height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(png.width - 1, Math.floor(((x + 0.5) / width) * png.width));
      const src = (sy * png.width + sx) * 4;
      const dst = (y * width + x) * 4;
      const r = png.data[src]!;
      const g = png.data[src + 1]!;
      const b = png.data[src + 2]!;
      rgba[dst] = r;
      rgba[dst + 1] = g;
      rgba[dst + 2] = b;
      rgba[dst + 3] = png.data[src + 3]!;
      luma[y * width + x] = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    }
  }
  return { width, height, luma, rgba };
}

function extractStraightLineSegments(luma: Float32Array, width: number, height: number): LineSegment[] {
  const n = width * height;
  if (width < 20 || height < 20) return [];
  // Light 3x3 Gaussian blur suppresses pixel staircasing on rasterized diagonals for crisp Sobel angles.
  const smooth = new Float32Array(n);
  for (let y = 0; y < height; y++) {
    const ym = Math.max(0, y - 1);
    const yp = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(width - 1, x + 1);
      smooth[y * width + x] = (
        luma[ym * width + xm]! + 2 * luma[ym * width + x]! + luma[ym * width + xp]! +
        2 * luma[y * width + xm]! + 4 * luma[y * width + x]! + 2 * luma[y * width + xp]! +
        luma[yp * width + xm]! + 2 * luma[yp * width + x]! + luma[yp * width + xp]!
      ) * 0.0625;
    }
  }
  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  const mag = new Float32Array(n);
  let maxMag = 0;
  let sumMag = 0;
  let count = 0;

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      const tl = smooth[(y - 1) * width + x - 1]!;
      const t = smooth[(y - 1) * width + x]!;
      const tr = smooth[(y - 1) * width + x + 1]!;
      const ml = smooth[y * width + x - 1]!;
      const mr = smooth[y * width + x + 1]!;
      const bl = smooth[(y + 1) * width + x - 1]!;
      const b = smooth[(y + 1) * width + x]!;
      const br = smooth[(y + 1) * width + x + 1]!;
      const dx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const dy = -tl - 2 * t - tr + bl + 2 * b + br;
      const m = Math.hypot(dx, dy);
      gx[idx] = dx;
      gy[idx] = dy;
      mag[idx] = m;
      if (m > maxMag) maxMag = m;
      sumMag += m;
      count++;
    }
  }
  if (maxMag < 0.10 || !count) return [];
  const meanMag = sumMag / count;
  const thresh = Math.max(0.11, Math.min(maxMag * 0.42, Math.max(meanMag * 2.1, maxMag * 0.14)));

  // Quantize edge tangent direction (perpendicular to gradient) into 24 bins (7.5 deg each).
  const BINS = 24;
  const binMap = new Int8Array(n).fill(-1);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      if (mag[idx]! < thresh) continue;
      // Tangent vector is (-gy, gx); map angle into [0, pi)
      let ang = Math.atan2(gx[idx]!, -gy[idx]!);
      if (ang < 0) ang += Math.PI;
      if (ang >= Math.PI) ang -= Math.PI;
      const b = Math.min(BINS - 1, Math.floor((ang / Math.PI) * BINS));
      binMap[idx] = b;
    }
  }

  const visited = new Uint8Array(n);
  const minLenPx = Math.max(10, Math.min(width, height) * 0.065);
  const segments: LineSegment[] = [];
  const stackX = new Int32Array(n);
  const stackY = new Int32Array(n);

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const seedIdx = y * width + x;
      const seedBin = binMap[seedIdx]!;
      if (seedBin < 0 || visited[seedIdx]) continue;

      let top = 0;
      stackX[top] = x;
      stackY[top] = y;
      top++;
      visited[seedIdx] = 1;

      const ptsX: number[] = [];
      const ptsY: number[] = [];
      const ptsW: number[] = [];

      while (top > 0) {
        top--;
        const cx = stackX[top]!;
        const cy = stackY[top]!;
        const cIdx = cy * width + cx;
        ptsX.push(cx);
        ptsY.push(cy);
        ptsW.push(mag[cIdx]!);

        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 1 || ny >= height - 1) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            if (nx < 1 || nx >= width - 1) continue;
            const nIdx = ny * width + nx;
            if (visited[nIdx]) continue;
            const nb = binMap[nIdx]!;
            if (nb < 0) continue;
            const diff = Math.abs(nb - seedBin);
            const circDiff = Math.min(diff, BINS - diff);
            if (circDiff <= 1) {
              visited[nIdx] = 1;
              stackX[top] = nx;
              stackY[top] = ny;
              top++;
            }
          }
        }
      }

      if (ptsX.length < 8) continue;

      // Weighted 2D PCA to test straightness and extract endpoints.
      let wSum = 0;
      let mx = 0;
      let my = 0;
      for (let i = 0; i < ptsX.length; i++) {
        const w = ptsW[i]!;
        wSum += w;
        mx += w * ptsX[i]!;
        my += w * ptsY[i]!;
      }
      mx /= wSum;
      my /= wSum;

      let cxx = 0;
      let cxy = 0;
      let cyy = 0;
      for (let i = 0; i < ptsX.length; i++) {
        const w = ptsW[i]!;
        const dx = ptsX[i]! - mx;
        const dy = ptsY[i]! - my;
        cxx += w * dx * dx;
        cxy += w * dx * dy;
        cyy += w * dy * dy;
      }
      cxx /= wSum;
      cxy /= wSum;
      cyy /= wSum;

      const trace = cxx + cyy;
      const disc = Math.sqrt(Math.max(0, (cxx - cyy) * (cxx - cyy) + 4 * cxy * cxy));
      const lam1 = 0.5 * (trace + disc);
      const lam2 = Math.max(1e-6, 0.5 * (trace - disc));
      const linearity = lam1 / lam2;
      if (linearity < 14) continue;

      const ang = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
      const ux = Math.cos(ang);
      const uy = Math.sin(ang);

      let minT = Infinity;
      let maxT = -Infinity;
      for (let i = 0; i < ptsX.length; i++) {
        const t = (ptsX[i]! - mx) * ux + (ptsY[i]! - my) * uy;
        if (t < minT) minT = t;
        if (t > maxT) maxT = t;
      }
      const lenPx = maxT - minT;
      if (lenPx < minLenPx) continue;

      // Normalize coordinates into [0, 1] x [0, 1] (aspect-preserving width units for geometry).
      const x1 = (mx + minT * ux) / width;
      const y1 = (my + minT * uy) / height;
      const x2 = (mx + maxT * ux) / width;
      const y2 = (my + maxT * uy) / height;
      const segDx = x2 - x1;
      const segDy = y2 - y1;
      const segLen = Math.hypot(segDx, segDy);
      if (segLen < 0.04) continue;

      // Normal vector in normalized coords
      const a = -segDy / segLen;
      const b = segDx / segLen;
      const c = -(a * x1 + b * y1);
      let angleRad = Math.atan2(segDy, segDx);
      if (angleRad >= Math.PI * 0.5) angleRad -= Math.PI;
      if (angleRad < -Math.PI * 0.5) angleRad += Math.PI;

      segments.push({
        x1,
        y1,
        x2,
        y2,
        mx: 0.5 * (x1 + x2),
        my: 0.5 * (y1 + y2),
        length: segLen,
        angleRad,
        a,
        b,
        c,
      });
    }
  }

  segments.sort((a, b) => b.length - a.length);
  return segments.slice(0, 160);
}

function intersectLines(l1: LineSegment, l2: LineSegment): [number, number] | null {
  const det = l1.a * l2.b - l2.a * l1.b;
  if (Math.abs(det) < 1e-4) return null;
  const x = (l1.b * l2.c - l2.b * l1.c) / det;
  const y = (l2.a * l1.c - l1.a * l2.c) / det;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (Math.abs(x) > 12 || Math.abs(y) > 12) return null;
  return [x, y];
}

function pointLineAngleResidualRad(vp: [number, number], seg: LineSegment): number {
  const vx = vp[0] - seg.mx;
  const vy = vp[1] - seg.my;
  const vLen = Math.hypot(vx, vy);
  if (vLen < 1e-5) return 0;
  const sx = (seg.x2 - seg.x1) / Math.max(1e-6, seg.length);
  const sy = (seg.y2 - seg.y1) / Math.max(1e-6, seg.length);
  const dot = clamp(Math.abs((vx * sx + vy * sy) / vLen), 0, 1);
  return Math.acos(dot);
}

function findDominantVanishingPoint(
  segments: LineSegment[],
  excludeIndices: Set<number>,
  angleTolRad = (4.5 * Math.PI) / 180,
): { vp: [number, number]; inliers: number[]; score: number } | null {
  const active = segments.map((s, idx) => ({ s, idx })).filter((item) => !excludeIndices.has(item.idx));
  if (active.length < 3) return null;
  const pool = active.slice(0, 48);

  let bestVp: [number, number] | null = null;
  let bestScore = 0;
  let bestInliers: number[] = [];

  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const a = pool[i]!.s;
      const b = pool[j]!.s;
      const angDiff = Math.abs(a.angleRad - b.angleRad);
      const minAngDiff = Math.min(angDiff, Math.PI - angDiff);
      if (minAngDiff < (5 * Math.PI) / 180) continue;
      const cand = intersectLines(a, b);
      if (!cand) continue;
      // Reject vanishing points that fall right on top of one of the generating segments' midpoints unless converging
      let score = 0;
      const inliers: number[] = [];
      for (const item of active) {
        const err = pointLineAngleResidualRad(cand, item.s);
        if (err <= angleTolRad) {
          const w = item.s.length * (1 - err / angleTolRad);
          score += w;
          inliers.push(item.idx);
        }
      }
      if (score > bestScore && inliers.length >= 3) {
        bestScore = score;
        bestVp = cand;
        bestInliers = inliers;
      }
    }
  }
  if (!bestVp || bestInliers.length < 3) return null;

  // Refine VP by weighted least-squares on inlier line equations a*x + b*y + c = 0.
  let sAA = 0;
  let sAB = 0;
  let sBB = 0;
  let sAC = 0;
  let sBC = 0;
  for (const idx of bestInliers) {
    const seg = segments[idx]!;
    const w = seg.length;
    sAA += w * seg.a * seg.a;
    sAB += w * seg.a * seg.b;
    sBB += w * seg.b * seg.b;
    sAC += w * seg.a * seg.c;
    sBC += w * seg.b * seg.c;
  }
  const det = sAA * sBB - sAB * sAB;
  if (Math.abs(det) > 1e-8) {
    const rx = -(sBB * sAC - sAB * sBC) / det;
    const ry = -(-sAB * sAC + sAA * sBC) / det;
    if (Number.isFinite(rx) && Number.isFinite(ry) && Math.abs(rx) <= 12 && Math.abs(ry) <= 12) {
      bestVp = [rx, ry];
    }
  }
  return { vp: bestVp, inliers: bestInliers, score: bestScore };
}

export function estimateCameraPrior(
  pngBytes: Buffer,
  reference: typeof REFERENCE_ASSETS[number] = "reference",
): CameraPriorEstimate {
  try {
    const png = PNG.sync.read(pngBytes);
    const { width, height, luma } = downsampleLuma(png, 256);
    const aspect = width / Math.max(1, height);
    const segments = extractStraightLineSegments(luma, width, height);

    if (segments.length < 4) {
      return {
        reference,
        straightLinePrior: "unavailable",
        lineSegmentCount: segments.length,
        verticalSegmentCount: 0,
        horizontalSegmentCount: 0,
        rollDeg: 0,
        confidence: 0,
        summary: `${reference} camera prior: unavailable (${segments.length} straight segments; organic/curved subject — default roll=0°).`,
      };
    }

    // Separate near-vertical lines (within 16 deg of vertical) vs converging perspective lines.
    const verticals: LineSegment[] = [];
    const nonVerticals: LineSegment[] = [];
    const vertLimitRad = (16 * Math.PI) / 180;
    for (const seg of segments) {
      const distFromVert = Math.abs(Math.abs(seg.angleRad) - Math.PI * 0.5);
      if (distFromVert <= vertLimitRad) {
        verticals.push(seg);
      } else {
        nonVerticals.push(seg);
      }
    }

    // Estimate roll from vertical lines (tilt relative to true vertical in image aspect space).
    let rollDeg = 0;
    if (verticals.length >= 2) {
      const tilts: number[] = [];
      const weights: number[] = [];
      for (const seg of verticals) {
        const dx = (seg.x2 - seg.x1) * aspect;
        const dy = seg.y2 - seg.y1;
        // Signed angle from vertical axis (0, 1)
        const signedTilt = dy >= 0 ? Math.atan2(dx, dy) : Math.atan2(-dx, -dy);
        tilts.push((signedTilt * 180) / Math.PI);
        weights.push(seg.length);
      }
      const medTilt = weightedMedian(tilts, weights);
      // Only claim nonzero roll if verticals are consistently tilted; otherwise snap small noise to 0.
      rollDeg = Math.abs(medTilt) < 1.2 ? 0 : round3(clamp(medTilt, -15, 15));
    }

    // Filter out near-perfectly-horizontal lines for VP intersection only if needed, keep angled lines.
    const vpCandidates = nonVerticals.filter((s) => Math.abs(s.angleRad) >= (2.5 * Math.PI) / 180);
    const excluded = new Set<number>();
    const vp1 = findDominantVanishingPoint(vpCandidates, excluded);
    if (vp1) {
      for (const idx of vp1.inliers) excluded.add(idx);
    }
    const vp2 = vp1 ? findDominantVanishingPoint(vpCandidates, excluded) : null;

    // Filter out spurious VPs that are way outside plausible horizontal horizon band [-0.6, 1.6]
    const validVps: { vp: [number, number]; inliers: number[]; score: number }[] = [];
    if (vp1 && vp1.vp[1] >= -0.6 && vp1.vp[1] <= 1.6) validVps.push(vp1);
    if (vp2 && vp2.vp[1] >= -0.6 && vp2.vp[1] <= 1.6) {
      const sep = vp1 ? Math.hypot(vp2.vp[0] - vp1.vp[0], vp2.vp[1] - vp1.vp[1]) : 1;
      if (sep >= 0.25) validVps.push(vp2);
    }

    if (validVps.length === 0) {
      const status: StraightLinePriorStatus = verticals.length >= 3 ? "vertical_only" : "unavailable";
      return {
        reference,
        straightLinePrior: status,
        lineSegmentCount: segments.length,
        verticalSegmentCount: verticals.length,
        horizontalSegmentCount: nonVerticals.length,
        rollDeg,
        confidence: status === "vertical_only" ? 0.35 : 0.1,
        summary: `${reference} camera prior: ${status} (${segments.length} segments, roll=${rollDeg}°).`,
      };
    }

    let horizonY: number;
    let estimatedLensMm: number | undefined;
    let lensRangeMm: [number, number] | undefined;

    if (validVps.length >= 2) {
      const p1 = validVps[0]!.vp;
      const p2 = validVps[1]!.vp;
      // Horizon line passes through p1 and p2; evaluate at image center x = 0.5
      if (Math.abs(p2[0] - p1[0]) > 0.08) {
        const t = (0.5 - p1[0]) / (p2[0] - p1[0]);
        horizonY = p1[1] + t * (p2[1] - p1[1]);
      } else {
        horizonY = 0.5 * (p1[1] + p2[1]);
      }
      // Two-point orthogonal vanishing point focal length recovery in sensor-width units (36mm full-frame):
      // (u1 - 0.5)*(u2 - 0.5) + ((v1 - 0.5)/aspect)*((v2 - 0.5)/aspect) + f_norm^2 = 0
      const dx1 = p1[0] - 0.5;
      const dx2 = p2[0] - 0.5;
      const dy1 = (p1[1] - 0.5) / aspect;
      const dy2 = (p2[1] - 0.5) / aspect;
      const fSq = -(dx1 * dx2 + dy1 * dy2);
      if (fSq > 0.04 && fSq < 16.0) {
        const fMm = 36 * Math.sqrt(fSq);
        if (fMm >= 14 && fMm <= 120) {
          estimatedLensMm = round3(fMm);
          lensRangeMm = [
            Math.max(14, Math.round(fMm * 0.78)),
            Math.min(120, Math.round(fMm * 1.25)),
          ];
        }
      }
    } else {
      horizonY = validVps[0]!.vp[1];
    }

    horizonY = round4(clamp(horizonY, -0.5, 1.5));
    const pitchHint: CameraPriorEstimate["pitchHint"] =
      horizonY < 0.42 ? "looking_down" : horizonY > 0.58 ? "looking_up" : "level";

    const totalInliers = validVps.reduce((acc, v) => acc + v.inliers.length, 0);
    const confidence = round3(clamp(totalInliers / Math.max(8, vpCandidates.length * 0.65), 0.25, 0.98));
    const status: StraightLinePriorStatus = validVps.length >= 2 ? "two_vp" : "single_vp";
    const lensText = lensRangeMm
      ? `, lens~${estimatedLensMm}mm [${lensRangeMm[0]}..${lensRangeMm[1]}mm]`
      : "";

    return {
      reference,
      straightLinePrior: status,
      lineSegmentCount: segments.length,
      verticalSegmentCount: verticals.length,
      horizontalSegmentCount: nonVerticals.length,
      rollDeg,
      horizonY,
      pitchHint,
      ...(estimatedLensMm !== undefined ? { estimatedLensMm } : {}),
      ...(lensRangeMm ? { lensRangeMm } : {}),
      vanishingPoints: validVps.map((v) => [round4(v.vp[0]), round4(v.vp[1])]),
      confidence,
      summary: `${reference} camera prior [${status}]: horizonY=${horizonY} (${pitchHint}), roll=${rollDeg}°${lensText}, conf=${confidence}.`,
    };
  } catch {
    return {
      reference,
      straightLinePrior: "unavailable",
      lineSegmentCount: 0,
      verticalSegmentCount: 0,
      horizontalSegmentCount: 0,
      rollDeg: 0,
      confidence: 0,
      summary: `${reference} camera prior: unavailable (non-PNG or unreadable reference image).`,
    };
  }
}

// ---------------------------------------------------------------------------
// M03: Generic Reference Image Masking (Watermark / Letterbox Auto-Mask)
// ---------------------------------------------------------------------------

export type AutoIgnoreBox = {
  reference: typeof REFERENCE_ASSETS[number];
  box: ImageBox;
  kind: "letterbox" | "screenshot_bar" | "corner_watermark";
  reason: string;
};

function rowStats(rgba: Uint8Array, width: number, y: number): { meanR: number; meanG: number; meanB: number; std: number } {
  let sr = 0;
  let sg = 0;
  let sb = 0;
  for (let x = 0; x < width; x++) {
    const idx = (y * width + x) * 4;
    sr += rgba[idx]!;
    sg += rgba[idx + 1]!;
    sb += rgba[idx + 2]!;
  }
  const mr = sr / width;
  const mg = sg / width;
  const mb = sb / width;
  let vSum = 0;
  for (let x = 0; x < width; x++) {
    const idx = (y * width + x) * 4;
    const dr = rgba[idx]! - mr;
    const dg = rgba[idx + 1]! - mg;
    const db = rgba[idx + 2]! - mb;
    vSum += (dr * dr + dg * dg + db * db) / 3;
  }
  return { meanR: mr, meanG: mg, meanB: mb, std: Math.sqrt(vSum / width) };
}

function colStats(rgba: Uint8Array, width: number, height: number, x: number): { meanR: number; meanG: number; meanB: number; std: number } {
  let sr = 0;
  let sg = 0;
  let sb = 0;
  for (let y = 0; y < height; y++) {
    const idx = (y * width + x) * 4;
    sr += rgba[idx]!;
    sg += rgba[idx + 1]!;
    sb += rgba[idx + 2]!;
  }
  const mr = sr / height;
  const mg = sg / height;
  const mb = sb / height;
  let vSum = 0;
  for (let y = 0; y < height; y++) {
    const idx = (y * width + x) * 4;
    const dr = rgba[idx]! - mr;
    const dg = rgba[idx + 1]! - mg;
    const db = rgba[idx + 2]! - mb;
    vSum += (dr * dr + dg * dg + db * db) / 3;
  }
  return { meanR: mr, meanG: mg, meanB: mb, std: Math.sqrt(vSum / height) };
}

function colorDist(a: { meanR: number; meanG: number; meanB: number }, b: { meanR: number; meanG: number; meanB: number }): number {
  return Math.hypot(a.meanR - b.meanR, a.meanG - b.meanG, a.meanB - b.meanB);
}

export function detectAutoIgnoreBoxes(
  pngBytes: Buffer,
  reference: typeof REFERENCE_ASSETS[number] = "reference",
): AutoIgnoreBox[] {
  try {
    const png = PNG.sync.read(pngBytes);
    const { width, height, luma, rgba } = downsampleLuma(png, 256);
    if (width < 32 || height < 32) return [];
    const results: AutoIgnoreBox[] = [];

    // Check overall image variance first — do not mask a uniform synthetic solid image.
    let imgMean = 0;
    for (let i = 0; i < luma.length; i++) imgMean += luma[i]!;
    imgMean /= luma.length;
    let imgVar = 0;
    for (let i = 0; i < luma.length; i++) {
      const d = luma[i]! - imgMean;
      imgVar += d * d;
    }
    if (Math.sqrt(imgVar / luma.length) < 0.03) return [];

    // 1. Scan top/bottom letterbox / pillarbox pure-color borders (up to 22% of frame).
    const maxBandH = Math.floor(height * 0.22);
    const maxBandW = Math.floor(width * 0.22);
    const stdThresh = 5.0;
    const minBarPx = Math.max(3, Math.floor(Math.min(width, height) * 0.02));

    // Top band
    const topRef = rowStats(rgba, width, 0);
    let topEnd = 0;
    if (topRef.std <= stdThresh) {
      for (let y = 0; y < maxBandH; y++) {
        const st = rowStats(rgba, width, y);
        if (st.std <= stdThresh && colorDist(st, topRef) <= 8) topEnd = y + 1;
        else break;
      }
      if (topEnd >= minBarPx && topEnd < maxBandH) {
        // Verify sharp transition into real image content (avoid masking flat cloudless sky).
        const nextSt = rowStats(rgba, width, Math.min(height - 1, topEnd + 1));
        const isBlackOrWhite = (topRef.meanR < 24 && topRef.meanG < 24 && topRef.meanB < 24) ||
          (topRef.meanR > 238 && topRef.meanG > 238 && topRef.meanB > 238);
        if (isBlackOrWhite || (colorDist(nextSt, topRef) >= 24 && nextSt.std >= 10)) {
          results.push({
            reference,
            box: [0, 0, 1, round4(topEnd / height)],
            kind: "letterbox",
            reason: "Auto-detected uniform top letterbox/border strip.",
          });
        }
      }
    }

    // Bottom band
    const botRef = rowStats(rgba, width, height - 1);
    let botCount = 0;
    if (botRef.std <= stdThresh) {
      for (let y = height - 1; y >= height - maxBandH; y--) {
        const st = rowStats(rgba, width, y);
        if (st.std <= stdThresh && colorDist(st, botRef) <= 8) botCount++;
        else break;
      }
      if (botCount >= minBarPx && botCount < maxBandH) {
        const prevSt = rowStats(rgba, width, Math.max(0, height - botCount - 2));
        const isBlackOrWhite = (botRef.meanR < 24 && botRef.meanG < 24 && botRef.meanB < 24) ||
          (botRef.meanR > 238 && botRef.meanG > 238 && botRef.meanB > 238);
        if (isBlackOrWhite || (colorDist(prevSt, botRef) >= 24 && prevSt.std >= 10)) {
          results.push({
            reference,
            box: [0, round4((height - botCount) / height), 1, 1],
            kind: "letterbox",
            reason: "Auto-detected uniform bottom letterbox/border strip.",
          });
        }
      }
    }

    // Left band
    const leftRef = colStats(rgba, width, height, 0);
    let leftEnd = 0;
    if (leftRef.std <= stdThresh) {
      for (let x = 0; x < maxBandW; x++) {
        const st = colStats(rgba, width, height, x);
        if (st.std <= stdThresh && colorDist(st, leftRef) <= 8) leftEnd = x + 1;
        else break;
      }
      if (leftEnd >= minBarPx && leftEnd < maxBandW) {
        const nextSt = colStats(rgba, width, height, Math.min(width - 1, leftEnd + 1));
        const isBlackOrWhite = (leftRef.meanR < 24 && leftRef.meanG < 24 && leftRef.meanB < 24) ||
          (leftRef.meanR > 238 && leftRef.meanG > 238 && leftRef.meanB > 238);
        if (isBlackOrWhite || (colorDist(nextSt, leftRef) >= 24 && nextSt.std >= 10)) {
          results.push({
            reference,
            box: [0, 0, round4(leftEnd / width), 1],
            kind: "letterbox",
            reason: "Auto-detected uniform left pillarbox/border strip.",
          });
        }
      }
    }

    // Right band
    const rightRef = colStats(rgba, width, height, width - 1);
    let rightCount = 0;
    if (rightRef.std <= stdThresh) {
      for (let x = width - 1; x >= width - maxBandW; x--) {
        const st = colStats(rgba, width, height, x);
        if (st.std <= stdThresh && colorDist(st, rightRef) <= 8) rightCount++;
        else break;
      }
      if (rightCount >= minBarPx && rightCount < maxBandW) {
        const prevSt = colStats(rgba, width, height, Math.max(0, width - rightCount - 2));
        const isBlackOrWhite = (rightRef.meanR < 24 && rightRef.meanG < 24 && rightRef.meanB < 24) ||
          (rightRef.meanR > 238 && rightRef.meanG > 238 && rightRef.meanB > 238);
        if (isBlackOrWhite || (colorDist(prevSt, rightRef) >= 24 && prevSt.std >= 10)) {
          results.push({
            reference,
            box: [round4((width - rightCount) / width), 0, 1, 1],
            kind: "letterbox",
            reason: "Auto-detected uniform right pillarbox/border strip.",
          });
        }
      }
    }

    // 2. Scan the 4 corners for isolated high-contrast small watermark/text blobs surrounded by a quiet moat.
    // Restrict search inside active non-letterbox interior.
    const activeTop = results.find((r) => r.kind === "letterbox" && r.box[1] === 0 && r.box[3] < 0.3)?.box[3] ?? 0;
    const activeBot = results.find((r) => r.kind === "letterbox" && r.box[3] === 1 && r.box[1] > 0.7)?.box[1] ?? 1;
    const activeLeft = results.find((r) => r.kind === "letterbox" && r.box[0] === 0 && r.box[2] < 0.3)?.box[2] ?? 0;
    const activeRight = results.find((r) => r.kind === "letterbox" && r.box[2] === 1 && r.box[0] > 0.7)?.box[0] ?? 1;

    const ax0 = Math.floor(activeLeft * width);
    const ax1 = Math.ceil(activeRight * width);
    const ay0 = Math.floor(activeTop * height);
    const ay1 = Math.ceil(activeBot * height);
    const aw = ax1 - ax0;
    const ah = ay1 - ay0;

    if (aw >= 48 && ah >= 48) {
      const cw = Math.max(12, Math.floor(aw * 0.20));
      const ch = Math.max(10, Math.floor(ah * 0.14));
      const corners: { name: string; x0: number; y0: number; x1: number; y1: number; innerBorderSide: "right_bottom" | "left_bottom" | "right_top" | "left_top" }[] = [
        { name: "top-left", x0: ax0, y0: ay0, x1: ax0 + cw, y1: ay0 + ch, innerBorderSide: "right_bottom" },
        { name: "top-right", x0: ax1 - cw, y0: ay0, x1: ax1, y1: ay0 + ch, innerBorderSide: "left_bottom" },
        { name: "bottom-left", x0: ax0, y0: ay1 - ch, x1: ax0 + cw, y1: ay1, innerBorderSide: "right_top" },
        { name: "bottom-right", x0: ax1 - cw, y0: ay1 - ch, x1: ax1, y1: ay1, innerBorderSide: "left_top" },
      ];

      for (const corner of corners) {
        const bw = corner.x1 - corner.x0;
        const bh = corner.y1 - corner.y0;
        // Compute local high-frequency gradient mask inside the corner patch.
        const grad = new Float32Array(bw * bh);
        const hiMask = new Uint8Array(bw * bh);
        let hiCount = 0;
        let minX = bw;
        let maxX = -1;
        let minY = bh;
        let maxY = -1;
        let borderHi = 0;
        let borderTotal = 0;

        for (let ly = 1; ly < bh - 1; ly++) {
          const gy = corner.y0 + ly;
          for (let lx = 1; lx < bw - 1; lx++) {
            const gx = corner.x0 + lx;
            const c = luma[gy * width + gx]!;
            const gVal =
              Math.abs(luma[gy * width + Math.min(width - 1, gx + 1)]! - c) +
              Math.abs(luma[Math.min(height - 1, gy + 1) * width + gx]! - c);
            grad[ly * bw + lx] = gVal;
            const isInnerBorder =
              (corner.innerBorderSide.includes("right") && lx >= bw - 3) ||
              (corner.innerBorderSide.includes("left") && lx <= 2) ||
              (corner.innerBorderSide.includes("bottom") && ly >= bh - 3) ||
              (corner.innerBorderSide.includes("top") && ly <= 2);
            if (isInnerBorder) {
              borderTotal++;
              if (gVal >= 0.22) borderHi++;
            } else if (gVal >= 0.26) {
              hiMask[ly * bw + lx] = 1;
              hiCount++;
              if (lx < minX) minX = lx;
              if (lx > maxX) maxX = lx;
              if (ly < minY) minY = ly;
              if (ly > maxY) maxY = ly;
            }
          }
        }

        const innerBorderQuiet = borderTotal > 0 && borderHi / borderTotal <= 0.04;
        if (!innerBorderQuiet || hiCount < 10) continue;
        const blobW = maxX - minX + 1;
        const blobH = maxY - minY + 1;
        const blobArea = Math.max(1, blobW * blobH);
        const density = hiCount / blobArea;
        // Isolated corner text/logo has compact dimensions, high edge density inside its tight box,
        // and does NOT touch the inner corner boundary (meaning it is isolated from scene structures).
        if (
          blobW >= 5 &&
          blobH >= 4 &&
          blobW <= bw * 0.82 &&
          blobH <= bh * 0.72 &&
          density >= 0.18 &&
          density <= 0.92
        ) {
          const pad = 2;
          const bx0 = clamp((corner.x0 + Math.max(0, minX - pad)) / width, 0, 1);
          const by0 = clamp((corner.y0 + Math.max(0, minY - pad)) / height, 0, 1);
          const bx1 = clamp((corner.x0 + Math.min(bw, maxX + 1 + pad)) / width, 0, 1);
          const by1 = clamp((corner.y0 + Math.min(bh, maxY + 1 + pad)) / height, 0, 1);
          if (bx1 > bx0 + 0.01 && by1 > by0 + 0.01) {
            results.push({
              reference,
              box: [round4(bx0), round4(by0), round4(bx1), round4(by1)],
              kind: "corner_watermark",
              reason: `Auto-detected isolated high-contrast ${corner.name} corner watermark/logo.`,
            });
          }
        }
      }
    }

    return results;
  } catch {
    return [];
  }
}

export function mergeExcludedRegions(
  manual: ExcludedReferenceRegion[] | undefined,
  auto: AutoIgnoreBox[] | undefined,
  reference: typeof REFERENCE_ASSETS[number],
): ImageBox[] {
  const out: ImageBox[] = [];
  for (const r of manual ?? []) {
    if (r.reference === reference) out.push(r.box);
  }
  for (const a of auto ?? []) {
    if (a.reference === reference) out.push(a.box);
  }
  return out;
}

// ---------------------------------------------------------------------------
// M04: Multi-View Epipolar / Triangulation Rigid Consistency Audit
// ---------------------------------------------------------------------------

export type CalibratedCameraRig = {
  reference: typeof REFERENCE_ASSETS[number];
  cameraName?: string;
  matrixWorld: number[][]; // 4x4 row-major Blender camera matrix_world (camera looks down -Z, +Y up, +X right)
  isOrtho?: boolean;
  fovXRad?: number;
  fovYRad?: number;
  orthoWidth?: number;
  orthoHeight?: number;
};

export type MultiViewConflictItem = {
  nodeId: string;
  views: (typeof REFERENCE_ASSETS[number])[];
  reprojectionError: number; // max normalized screen-space residual across views
  perViewErrors: { reference: typeof REFERENCE_ASSETS[number]; error: number; behindCamera?: boolean }[];
  triangulatedPoint: [number, number, number];
  worstReference: typeof REFERENCE_ASSETS[number];
  suggestedExcludedRegion?: ExcludedReferenceRegion;
  hint: string;
};

export type MultiViewConsistencyAudit = {
  auditedNodeCount: number;
  consistentNodeCount: number;
  conflicts: MultiViewConflictItem[];
  summary: string;
};

function solve3x3(A: number[][], b: [number, number, number]): [number, number, number] | null {
  const m = [
    [A[0]![0]!, A[0]![1]!, A[0]![2]!, b[0]],
    [A[1]![0]!, A[1]![1]!, A[1]![2]!, b[1]],
    [A[2]![0]!, A[2]![1]!, A[2]![2]!, b[2]],
  ];
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let row = col + 1; row < 3; row++) {
      if (Math.abs(m[row]![col]!) > Math.abs(m[pivot]![col]!)) pivot = row;
    }
    if (Math.abs(m[pivot]![col]!) < 1e-9) return null;
    if (pivot !== col) {
      const tmp = m[col]!;
      m[col] = m[pivot]!;
      m[pivot] = tmp;
    }
    const diag = m[col]![col]!;
    for (let j = col; j < 4; j++) m[col]![j] = m[col]![j]! / diag;
    for (let row = 0; row < 3; row++) {
      if (row === col) continue;
      const factor = m[row]![col]!;
      for (let j = col; j < 4; j++) {
        m[row]![j] = m[row]![j]! - factor * m[col]![j]!;
      }
    }
  }
  return [m[0]![3]!, m[1]![3]!, m[2]![3]!];
}

function cameraRayForUv(
  rig: CalibratedCameraRig,
  u: number,
  v: number,
): { origin: [number, number, number]; dir: [number, number, number] } | null {
  const M = rig.matrixWorld;
  if (!Array.isArray(M) || M.length < 3 || M.some((row) => !Array.isArray(row) || row.length < 4)) return null;
  const rx: [number, number, number] = [M[0]![0]!, M[1]![0]!, M[2]![0]!];
  const ry: [number, number, number] = [M[0]![1]!, M[1]![1]!, M[2]![1]!];
  const rz: [number, number, number] = [M[0]![2]!, M[1]![2]!, M[2]![2]!];
  const camPos: [number, number, number] = [M[0]![3]!, M[1]![3]!, M[2]![3]!];

  const ndcX = (u - 0.5) * 2; // [-1, 1], right = +1
  const ndcY = (0.5 - v) * 2; // [-1, 1], top = +1

  if (rig.isOrtho) {
    const ow = Math.max(1e-4, rig.orthoWidth ?? 10);
    const oh = Math.max(1e-4, rig.orthoHeight ?? 10);
    const ox = camPos[0] + rx[0] * (ndcX * 0.5 * ow) + ry[0] * (ndcY * 0.5 * oh);
    const oy = camPos[1] + rx[1] * (ndcX * 0.5 * ow) + ry[1] * (ndcY * 0.5 * oh);
    const oz = camPos[2] + rx[2] * (ndcX * 0.5 * ow) + ry[2] * (ndcY * 0.5 * oh);
    const dLen = Math.hypot(rz[0], rz[1], rz[2]) || 1;
    return {
      origin: [ox, oy, oz],
      dir: [-rz[0] / dLen, -rz[1] / dLen, -rz[2] / dLen],
    };
  }

  const fovX = rig.fovXRad ?? (50 * Math.PI) / 180;
  const fovY = rig.fovYRad ?? (35 * Math.PI) / 180;
  const lx = ndcX * Math.tan(fovX * 0.5);
  const ly = ndcY * Math.tan(fovY * 0.5);
  const lz = -1;
  const dx = rx[0] * lx + ry[0] * ly + rz[0] * lz;
  const dy = rx[1] * lx + ry[1] * ly + rz[1] * lz;
  const dz = rx[2] * lx + ry[2] * ly + rz[2] * lz;
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-8) return null;
  return { origin: camPos, dir: [dx / len, dy / len, dz / len] };
}

function projectPointToRig(
  rig: CalibratedCameraRig,
  pt: [number, number, number],
): { u: number; v: number; depth: number } | null {
  const M = rig.matrixWorld;
  const rx: [number, number, number] = [M[0]![0]!, M[1]![0]!, M[2]![0]!];
  const ry: [number, number, number] = [M[0]![1]!, M[1]![1]!, M[2]![1]!];
  const rz: [number, number, number] = [M[0]![2]!, M[1]![2]!, M[2]![2]!];
  const tx = pt[0] - M[0]![3]!;
  const ty = pt[1] - M[1]![3]!;
  const tz = pt[2] - M[2]![3]!;

  // Camera local coordinates (assuming orthonormal rotation basis; normalize each axis for robustness)
  const rxLen = Math.hypot(rx[0], rx[1], rx[2]) || 1;
  const ryLen = Math.hypot(ry[0], ry[1], ry[2]) || 1;
  const rzLen = Math.hypot(rz[0], rz[1], rz[2]) || 1;
  const cx = (tx * rx[0] + ty * rx[1] + tz * rx[2]) / rxLen;
  const cy = (tx * ry[0] + ty * ry[1] + tz * ry[2]) / ryLen;
  const cz = (tx * rz[0] + ty * rz[1] + tz * rz[2]) / rzLen;
  const depth = -cz;

  if (rig.isOrtho) {
    const ow = Math.max(1e-4, rig.orthoWidth ?? 10);
    const oh = Math.max(1e-4, rig.orthoHeight ?? 10);
    return { u: 0.5 + cx / ow, v: 0.5 - cy / oh, depth };
  }
  if (depth <= 1e-4) {
    return { u: 0.5, v: 0.5, depth };
  }
  const fovX = rig.fovXRad ?? (50 * Math.PI) / 180;
  const fovY = rig.fovYRad ?? (35 * Math.PI) / 180;
  const u = 0.5 + (cx / depth) / (2 * Math.tan(fovX * 0.5));
  const v = 0.5 - (cy / depth) / (2 * Math.tan(fovY * 0.5));
  return { u, v, depth };
}

export function auditMultiViewConsistency(params: {
  inventory: ReferenceViewInventory[];
  cameras: CalibratedCameraRig[];
  residualThreshold?: number;
  ignoreNodeRoles?: Record<string, string | undefined>;
}): MultiViewConsistencyAudit {
  const residualThreshold = params.residualThreshold ?? 0.11;
  const rigByRef = new Map(params.cameras.map((c) => [c.reference, c]));

  // Group observations by nodeId across views.
  const obsByNode = new Map<string, { reference: typeof REFERENCE_ASSETS[number]; box: ImageBox; label: string }[]>();
  for (const view of params.inventory) {
    if (!rigByRef.has(view.reference)) continue;
    for (const el of view.elements) {
      if (el.layer === "background") continue;
      const role = params.ignoreNodeRoles?.[el.nodeId];
      if (role && ["terrain", "scatter_layer", "background_envelope", "volume_effect"].includes(role)) continue;
      const list = obsByNode.get(el.nodeId) ?? [];
      if (!list.some((o) => o.reference === view.reference)) {
        list.push({ reference: view.reference, box: el.targetBox, label: el.label });
        obsByNode.set(el.nodeId, list);
      }
    }
  }

  let auditedNodeCount = 0;
  let consistentNodeCount = 0;
  const conflicts: MultiViewConflictItem[] = [];

  for (const [nodeId, observations] of obsByNode.entries()) {
    if (observations.length < 2) continue;
    const rays: {
      obs: typeof observations[number];
      rig: CalibratedCameraRig;
      u: number;
      v: number;
      origin: [number, number, number];
      dir: [number, number, number];
    }[] = [];

    for (const obs of observations) {
      const rig = rigByRef.get(obs.reference);
      if (!rig) continue;
      const u = 0.5 * (obs.box[0] + obs.box[2]);
      const v = 0.5 * (obs.box[1] + obs.box[3]);
      const ray = cameraRayForUv(rig, u, v);
      if (!ray) continue;
      rays.push({ obs, rig, u, v, ...ray });
    }
    if (rays.length < 2) continue;

    // Check ray parallax (if cameras are nearly identical, skip triangulation).
    let maxSinAngle = 0;
    for (let i = 0; i < rays.length; i++) {
      for (let j = i + 1; j < rays.length; j++) {
        const d1 = rays[i]!.dir;
        const d2 = rays[j]!.dir;
        const dot = clamp(Math.abs(d1[0] * d2[0] + d1[1] * d2[1] + d1[2] * d2[2]), 0, 1);
        const sinA = Math.sqrt(Math.max(0, 1 - dot * dot));
        if (sinA > maxSinAngle) maxSinAngle = sinA;
      }
    }
    if (maxSinAngle < 0.04) continue;

    auditedNodeCount++;

    // Least-squares ray intersection: sum_k (I - d_k d_k^T) X = sum_k (I - d_k d_k^T) o_k
    const A = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    const b: [number, number, number] = [0, 0, 0];
    for (const r of rays) {
      const d = r.dir;
      const o = r.origin;
      // Weight primary view slightly higher so conflicts attribute clearly to auxiliary views.
      const w = r.obs.reference === "reference" ? 1.35 : 1.0;
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
          const p = ((i === j ? 1 : 0) - d[i]! * d[j]!) * w;
          A[i]![j] = A[i]![j]! + p;
          b[i] = b[i]! + p * o[j]!;
        }
      }
    }
    const X = solve3x3(A, b);
    if (!X) continue;

    const perViewErrors: MultiViewConflictItem["perViewErrors"] = [];
    let maxErr = 0;
    let anyBehind = false;
    for (const r of rays) {
      const proj = projectPointToRig(r.rig, X);
      if (!proj || proj.depth <= 0.05) {
        anyBehind = true;
        perViewErrors.push({ reference: r.obs.reference, error: 1.0, behindCamera: true });
        maxErr = Math.max(maxErr, 1.0);
      } else {
        const err = Math.hypot(proj.u - r.u, proj.v - r.v);
        perViewErrors.push({ reference: r.obs.reference, error: round4(err) });
        if (err > maxErr) maxErr = err;
      }
    }

    if (anyBehind || maxErr > residualThreshold) {
      // Pick worst auxiliary view (prefer non-primary when errors are comparable)
      const auxErrors = perViewErrors.filter((e) => e.reference !== "reference");
      const worst = (auxErrors.length ? auxErrors : perViewErrors).reduce((best, cur) =>
        cur.error > best.error ? cur : best,
      );
      const worstObs = observations.find((o) => o.reference === worst.reference);
      conflicts.push({
        nodeId,
        views: observations.map((o) => o.reference),
        reprojectionError: round4(maxErr),
        perViewErrors,
        triangulatedPoint: [round3(X[0]), round3(X[1]), round3(X[2])],
        worstReference: worst.reference,
        ...(worstObs
          ? {
              suggestedExcludedRegion: {
                reference: worst.reference,
                box: worstObs.box,
                reason: `Multi-view epipolar conflict on ${nodeId} (reprojection error ${(maxErr * 100).toFixed(1)}% frame).`,
              },
            }
          : {}),
        hint: `Multi-view rigid conflict on ${nodeId}: 2D targetBoxes across [${observations.map((o) => o.reference).join(", ")}] violate 3D epipolar geometry (max reprojection residual=${(maxErr * 100).toFixed(1)}%${anyBehind ? ", ray intersection behind camera" : ""}). Add ${worst.reference} box to plan.excludedRegions or lower auxiliary weight under primary_anchored consistency.`,
      });
    } else {
      consistentNodeCount++;
    }
  }

  conflicts.sort((a, b) => b.reprojectionError - a.reprojectionError);
  const summary =
    auditedNodeCount === 0
      ? "Multi-view consistency: skipped (need >=2 calibrated views sharing discrete inventory nodes)."
      : conflicts.length === 0
        ? `Multi-view consistency: passed (${consistentNodeCount}/${auditedNodeCount} shared nodes satisfy 3D epipolar rigidity).`
        : `Multi-view consistency: ${conflicts.length}/${auditedNodeCount} shared nodes show 3D epipolar conflicts (${conflicts.slice(0, 3).map((c) => `${c.nodeId}@${c.worstReference}:${(c.reprojectionError * 100).toFixed(1)}%`).join(", ")}).`;

  return {
    auditedNodeCount,
    consistentNodeCount,
    conflicts,
    summary,
  };
}
