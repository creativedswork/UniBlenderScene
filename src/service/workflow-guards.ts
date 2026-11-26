import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type AssetRequirement = { nodeId: string; kind: "object" | "prototype" | "structure" | "existing" | "holon"; reason: string };
export type WorldBounds = {
  min: [number, number, number];
  max: [number, number, number];
};
export type HolonPort = {
  id: string;
  kind: "road" | "gate" | "bridge" | "waterway" | "sightline" | "contact";
  worldPosition: [number, number, number];
  worldDirection: [number, number, number];
  tolerance: number;
};
export type HolonCroppedReference = {
  sourceReference: "reference" | "reference-2" | "reference-3" | "reference-4" | "reference-5" | "reference-6";
  cropBox: [number, number, number, number];
  label: string;
};
export type HolonSpec = {
  holonId: string;
  nodeId: string;
  summary: string;
  worldBounds: WorldBounds;
  localOrigin: [number, number, number];
  groundMargin?: number;
  pairedReference?: HolonCroppedReference["sourceReference"];
  ports?: HolonPort[];
  croppedReferences?: HolonCroppedReference[];
  childSceneId?: string;
};
export type HolonBoundsViolation = {
  objectName: string;
  axis: "x" | "y" | "z";
  direction: "min" | "max";
  excess: number;
};
export type HolonBoundsCheck = {
  status: "passed" | "failed" | "empty";
  worldBounds: WorldBounds;
  measuredWorldBounds: WorldBounds | null;
  tolerance: [number, number, number];
  violations: HolonBoundsViolation[];
};
export type HolonPortCheck = {
  portId: string;
  kind: HolonPort["kind"];
  status: "passed" | "failed" | "unmeasurable";
  tolerance: number;
  positionError?: number;
  angleErrorDegrees?: number;
  angleToleranceDegrees?: number;
  objectName?: string;
  reason?: string;
};

const HOLON_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PORT_KINDS = new Set<HolonPort["kind"]>(["road", "gate", "bridge", "waterway", "sightline", "contact"]);

function isFiniteVec3(value: unknown): value is [number, number, number] {
  return Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === "number" && Number.isFinite(n));
}

function isValidCropBox(box: unknown): box is [number, number, number, number] {
  return Array.isArray(box) && box.length === 4 &&
    box.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1) &&
    box[0] < box[2] && box[1] < box[3];
}

export function validateHolonSpecs(
  holons: HolonSpec[],
  graph: { id: string; kind: "group" | "object" | "part" }[],
  availableReferences: string[],
): HolonSpec[] {
  if (holons.length > 32) throw new Error("Plan supports at most 32 holon subscenes.");
  const holonIds = new Set<string>();
  const nodeIds = new Set<string>();
  const graphById = new Map(graph.map((node) => [node.id, node]));
  const refSet = new Set(availableReferences);

  return holons.map((holon) => {
    if (!HOLON_ID_PATTERN.test(holon.holonId) || holonIds.has(holon.holonId)) {
      throw new Error(`Holon ID must be unique and match ${HOLON_ID_PATTERN}: ${holon.holonId}`);
    }
    holonIds.add(holon.holonId);
    const targetNode = graphById.get(holon.nodeId);
    if (!targetNode || targetNode.kind !== "group") {
      throw new Error(`Holon ${holon.holonId} must bind to an existing group node in plan.graph (got ${holon.nodeId}).`);
    }
    if (nodeIds.has(holon.nodeId)) {
      throw new Error(`Graph group node ${holon.nodeId} cannot be bound to multiple holons.`);
    }
    nodeIds.add(holon.nodeId);
    if (!holon.summary?.trim()) {
      throw new Error(`Holon ${holon.holonId} requires a nonempty summary.`);
    }
    if (!holon.worldBounds || !isFiniteVec3(holon.worldBounds.min) || !isFiniteVec3(holon.worldBounds.max) ||
        holon.worldBounds.min.some((low, axis) => low >= holon.worldBounds.max[axis]!)) {
      throw new Error(`Holon ${holon.holonId} requires valid 3D worldBounds with min < max on every axis.`);
    }
    if (!isFiniteVec3(holon.localOrigin)) {
      throw new Error(`Holon ${holon.holonId} requires a finite 3D localOrigin.`);
    }
    const groundMargin = holon.groundMargin ?? 4.0;
    if (!Number.isFinite(groundMargin) || groundMargin < 0 || groundMargin > 500) {
      throw new Error(`Holon ${holon.holonId} groundMargin must be in [0, 500] meters.`);
    }
    const portIds = new Set<string>();
    const ports = holon.ports?.map((port) => {
      if (!HOLON_ID_PATTERN.test(port.id) || portIds.has(port.id)) {
        throw new Error(`Holon ${holon.holonId} port IDs must be unique valid identifiers.`);
      }
      portIds.add(port.id);
      if (!PORT_KINDS.has(port.kind)) {
        throw new Error(`Holon ${holon.holonId} port ${port.id} has invalid kind ${String(port.kind)}.`);
      }
      if (!isFiniteVec3(port.worldPosition) || !isFiniteVec3(port.worldDirection) ||
          Math.hypot(...port.worldDirection) <= 1e-6 || !Number.isFinite(port.tolerance) || port.tolerance <= 0) {
        throw new Error(`Holon ${holon.holonId} port ${port.id} needs finite position, nonzero direction and positive tolerance.`);
      }
      return {
        id: port.id,
        kind: port.kind,
        worldPosition: [...port.worldPosition] as [number, number, number],
        worldDirection: [...port.worldDirection] as [number, number, number],
        tolerance: port.tolerance,
      };
    });
    if (holon.pairedReference !== undefined && !refSet.has(holon.pairedReference)) {
      throw new Error(`Holon ${holon.holonId} pairedReference refers to unavailable asset ${holon.pairedReference}.`);
    }
    const maxCrops = holon.pairedReference ? 5 : 6;
    if ((holon.croppedReferences?.length ?? 0) > maxCrops) {
      throw new Error(`Holon ${holon.holonId} supports at most ${maxCrops} cropped references${holon.pairedReference ? " when pairedReference is set" : ""}.`);
    }
    const croppedReferences = holon.croppedReferences?.map((crop) => {
      if (!refSet.has(crop.sourceReference)) {
        throw new Error(`Holon ${holon.holonId} cropped reference refers to unavailable asset ${crop.sourceReference}.`);
      }
      if (!isValidCropBox(crop.cropBox) || !crop.label?.trim()) {
        throw new Error(`Holon ${holon.holonId} cropped references require valid normalized cropBox and nonempty label.`);
      }
      return {
        sourceReference: crop.sourceReference,
        cropBox: [...crop.cropBox] as [number, number, number, number],
        label: crop.label.trim(),
      };
    });
    return {
      holonId: holon.holonId,
      nodeId: holon.nodeId,
      summary: holon.summary.trim(),
      worldBounds: {
        min: [...holon.worldBounds.min] as [number, number, number],
        max: [...holon.worldBounds.max] as [number, number, number],
      },
      localOrigin: [...holon.localOrigin] as [number, number, number],
      groundMargin,
      ...(holon.pairedReference ? { pairedReference: holon.pairedReference } : {}),
      ...(ports?.length ? { ports } : {}),
      ...(croppedReferences?.length ? { croppedReferences } : {}),
      ...(holon.childSceneId ? { childSceneId: holon.childSceneId } : {}),
    };
  });
}
export type AssetStrategy = { nodeId: string; providers: string[]; evidence: string;
  discovery?: { tools: string; skills: string };
  provider?: string; taskId?: string; artifactPath?: string; sha256?: string; glbMaxMeshDatablocks?: number };
export type GraphReview = { checks: { id: string; passed: boolean; evidence: string }[];
  referenceEvidence: { reference: string; observation: string }[] };
export const GRAPH_CHECKS = ["coverage", "hierarchy", "spatial", "stage_checklists"];

function parseGlbMaxMeshDatablocks(bytes: Buffer): number | undefined {
  if (bytes.length < 20) return undefined;
  const chunkLen = bytes.readUInt32LE(12);
  const chunkType = bytes.readUInt32LE(16);
  if (chunkType !== 0x4e4f534a || chunkLen === 0 || 20 + chunkLen > bytes.length) return undefined;
  try {
    const gltf = JSON.parse(bytes.toString("utf8", 20, 20 + chunkLen).replace(/\0+$/, "").trim()) as {
      meshes?: { primitives?: unknown[] }[];
      nodes?: { mesh?: number }[];
    };
    const primTotal = Array.isArray(gltf.meshes)
      ? gltf.meshes.reduce((acc, m) => acc + Math.max(1, Array.isArray(m?.primitives) ? m.primitives.length : 1), 0)
      : 0;
    const meshNodes = Array.isArray(gltf.nodes)
      ? gltf.nodes.filter((n) => typeof n?.mesh === "number").length
      : 0;
    const count = Math.max(primTotal, meshNodes);
    return count > 0 ? count : undefined;
  } catch {
    return undefined;
  }
}

export function verifyGraphReview(review: GraphReview, references: string[]): void {
  if (review.checks.length !== GRAPH_CHECKS.length || new Set(review.checks.map((c) => c.id)).size !== GRAPH_CHECKS.length ||
      GRAPH_CHECKS.some((id) => !review.checks.some((c) => c.id === id && c.evidence.trim()))) {
    throw new Error("Graph review must cover coverage, hierarchy, spatial and stage_checklists exactly once.");
  }
  if (review.referenceEvidence.length !== references.length ||
      new Set(review.referenceEvidence.map((r) => r.reference)).size !== references.length ||
      references.some((name) => !review.referenceEvidence.some((r) => r.reference === name && r.observation.trim()))) {
    throw new Error("Graph review needs a spatial observation for every supplied reference asset.");
  }
}

export function verifyAssetStrategy(root: string, requirement: AssetRequirement, strategy: AssetStrategy, allowPending = false): AssetStrategy {
  if (!strategy.evidence.trim() || new Set(strategy.providers).size !== strategy.providers.length ||
      strategy.providers.some((p) => !p.trim())) throw new Error("Record provider discovery evidence and distinct provider IDs (tools or Skills).");
  if (requirement.kind !== "object" && requirement.kind !== "prototype") {
    throw new Error("Only standalone object or prototype assets require a provider strategy.");
  }
  if (!strategy.providers.length) {
    if (strategy.provider || strategy.artifactPath || strategy.taskId) throw new Error("Blender fallback requires no applicable provider.");
    if (!strategy.discovery?.tools?.trim() || !strategy.discovery?.skills?.trim()) {
      throw new Error("Blender fallback requires discovery.tools and discovery.skills evidence. Check connected tools and available Skills, including CLI providers, then record the strategy again.");
    }
    return { nodeId: strategy.nodeId, providers: [], evidence: strategy.evidence, discovery: { ...strategy.discovery } };
  }
  if (allowPending && !strategy.artifactPath) {
    if (strategy.provider && !strategy.providers.includes(strategy.provider)) throw new Error("Select a discovered provider.");
    return { ...strategy, sha256: undefined, glbMaxMeshDatablocks: undefined };
  }
  if (!strategy.provider || !strategy.providers.includes(strategy.provider) || !strategy.taskId?.trim() || !strategy.artifactPath) {
    throw new Error("An available provider requires its task ID and downloaded local GLB; activation or failure is not a Blender fallback.");
  }
  const path = realpathSync(resolve(strategy.artifactPath)), rel = relative(realpathSync(root), path);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !statSync(path).isFile()) {
    throw new Error("Provider GLB must be inside the task scene workspace.");
  }
  const bytes = readFileSync(path);
  if (bytes.length < 20 || bytes.toString("ascii", 0, 4) !== "glTF" || bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length) {
    throw new Error("Provider artifact must be a nonempty valid GLB 2 container.");
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (!allowPending && strategy.sha256 && strategy.sha256 !== sha256) throw new Error("Recorded provider artifact changed; record the new result before importing.");
  const glbMaxMeshDatablocks = parseGlbMaxMeshDatablocks(bytes);
  return { ...strategy, artifactPath: path, sha256, ...(glbMaxMeshDatablocks !== undefined ? { glbMaxMeshDatablocks } : {}) };
}
