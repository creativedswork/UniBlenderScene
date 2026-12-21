import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type AssetRequirement = {
  nodeId: string;
  kind: "object" | "prototype" | "procedural_architecture" | "procedural_asset" | "procedural_scatter" | "structure" | "existing" | "holon";
  reason: string;
};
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
export type ProviderReferenceCrop = {
  sourceReference: HolonCroppedReference["sourceReference"];
  cropBox: [number, number, number, number];
  cropPath: string;
};
export type AssetStrategy = { nodeId: string; providers: string[]; evidence: string;
  discovery?: { tools: string; skills: string };
  provider?: string; taskId?: string; artifactPath?: string; sha256?: string; glbMaxMeshDatablocks?: number;
  referenceCrop?: ProviderReferenceCrop };
export type ReferenceInventoryElement = {
  id: string;
  label: string;
  layer: "foreground" | "midground" | "background";
  targetBox: [number, number, number, number];
  targetPolygon?: [number, number][];
  visualTraits: string;
  nodeId: string;
  distinctIdentity?: boolean;
};
export type ReferenceViewInventory = {
  reference: HolonCroppedReference["sourceReference"];
  elements: ReferenceInventoryElement[];
};
export type NodeChecklistItem = {
  nodeId: string;
  passed: boolean;
  evidence: string;
  correction?: string;
};
export type GraphReview = {
  checks: { id: string; passed: boolean; evidence: string }[];
  referenceEvidence: { reference: string; observation: string }[];
  unmappedVisualElements?: { reference: string; element: string }[];
};
export const GRAPH_CHECKS = ["coverage", "hierarchy", "spatial", "stage_checklists"];
const INVENTORY_LAYERS = new Set<ReferenceInventoryElement["layer"]>(["foreground", "midground", "background"]);
const PROMINENT_BOX_AREA = 0.02;
const LARGE_ARCHITECTURE_BOX_AREA = 0.08;
const LARGE_TERRAIN_BOX_AREA = 0.35;
const EXEMPT_EFFECT_ROLES = new Set(["background_envelope", "volume_effect"]);
const DISCRETE_ASSET_KINDS = new Set<AssetRequirement["kind"]>([
  "object",
  "prototype",
  "procedural_architecture",
  "procedural_asset",
  "procedural_scatter",
]);

function isValidImageHeader(bytes: Buffer): boolean {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return true;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return true;
  return false;
}

function boxArea(box: [number, number, number, number]): number {
  return Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
}

function boxIntersectionArea(a: [number, number, number, number], b: [number, number, number, number]): number {
  const w = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const h = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return w * h;
}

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
  if (review.unmappedVisualElements) {
    for (const item of review.unmappedVisualElements) {
      if (!references.includes(item.reference) || !item.element?.trim()) {
        throw new Error("unmappedVisualElements entries require a valid reference asset and nonempty element description.");
      }
    }
    const coverageCheck = review.checks.find((c) => c.id === "coverage");
    if (review.unmappedVisualElements.length > 0 && coverageCheck?.passed) {
      throw new Error("Graph coverage check cannot pass while unmappedVisualElements are reported; set coverage passed=false to return to planning.");
    }
  }
}

export function validateReferenceInventory(
  inventory: ReferenceViewInventory[],
  availableReferences: string[],
  pairedReferences: string[],
  graph: { id: string; kind: "group" | "object" | "part"; parentId: string | null; status?: string; sceneRole?: string }[],
  assets: AssetRequirement[],
  checks: { id: string; reference: string; nodeId: string; kind: string; objectName?: string }[],
  delegatedHolonGroupIds: Set<string>,
  selective = false,
): ReferenceViewInventory[] {
  if (selective) {
    if (new Set(inventory.map(view => view.reference)).size !== inventory.length ||
        inventory.some(view => !availableReferences.includes(view.reference) || !view.elements?.length)) {
      throw new Error("World referenceInventory needs unique supplied views with nonempty visual element lists.");
    }
  } else if (
    inventory.length !== availableReferences.length ||
    new Set(inventory.map((v) => v.reference)).size !== availableReferences.length ||
    availableReferences.some((ref) => !inventory.some((v) => v.reference === ref && v.elements?.length > 0))
  ) {
    throw new Error("referenceInventory must provide one nonempty visual element list for every supplied reference image.");
  }
  const graphById = new Map(graph.map((node) => [node.id, node]));
  const isDelegatedToHolon = (nodeId: string): boolean => {
    if (delegatedHolonGroupIds.has(nodeId)) return true;
    let cur = graphById.get(nodeId);
    const seen = new Set<string>();
    while (cur?.parentId && !seen.has(cur.parentId)) {
      seen.add(cur.parentId);
      if (delegatedHolonGroupIds.has(cur.parentId)) return true;
      cur = graphById.get(cur.parentId);
    }
    return false;
  };
  const pairedSet = new Set(pairedReferences);
  const groundedNodeIds = new Set<string>();

  const normalized = inventory.map((view) => {
    const elemIds = new Set<string>();
    const distinctByNode = new Map<string, string[]>();
    const prominentByNode = new Map<string, ReferenceInventoryElement[]>();

    const elements = view.elements.map((el) => {
      if (!el.id?.trim() || elemIds.has(el.id)) {
        throw new Error(`referenceInventory in ${view.reference} needs unique nonempty element IDs (got "${el.id}").`);
      }
      elemIds.add(el.id);
      if (!el.label?.trim() || !el.visualTraits?.trim() || !INVENTORY_LAYERS.has(el.layer) || !isValidCropBox(el.targetBox)) {
        throw new Error(`referenceInventory element "${el.id}" in ${view.reference} requires label, visualTraits, layer, and normalized targetBox.`);
      }
      const targetNode = graphById.get(el.nodeId);
      if (!targetNode) {
        throw new Error(`referenceInventory element "${el.id}" in ${view.reference} maps to unknown Scene Graph node "${el.nodeId}".`);
      }
      if (targetNode.kind === "group" && !delegatedHolonGroupIds.has(targetNode.id)) {
        throw new Error(`referenceInventory element "${el.id}" in ${view.reference} cannot map to non-holon group "${targetNode.id}"; map to a concrete object or part node.`);
      }
      groundedNodeIds.add(targetNode.id);
      if (el.distinctIdentity && !isDelegatedToHolon(targetNode.id)) {
        const list = distinctByNode.get(targetNode.id) ?? [];
        list.push(el.id);
        distinctByNode.set(targetNode.id, list);
      }
      const area = (el.targetBox[2] - el.targetBox[0]) * (el.targetBox[3] - el.targetBox[1]);
      if (el.layer !== "background" && area >= PROMINENT_BOX_AREA && !isDelegatedToHolon(targetNode.id)) {
        const list = prominentByNode.get(targetNode.id) ?? [];
        list.push(el);
        prominentByNode.set(targetNode.id, list);
      }
      let targetPolygon: [number, number][] | undefined;
      if (el.targetPolygon !== undefined) {
        if (!Array.isArray(el.targetPolygon) || el.targetPolygon.length < 3 || el.targetPolygon.length > 32 ||
            el.targetPolygon.some((pt) => !Array.isArray(pt) || pt.length !== 2 || !pt.every((v) => Number.isFinite(v) && v >= 0 && v <= 1))) {
          throw new Error(`referenceInventory element "${el.id}" in ${view.reference} targetPolygon must have 3-32 normalized [x, y] points.`);
        }
        targetPolygon = el.targetPolygon.map(([x, y]) => [x, y] as [number, number]);
      }
      return {
        id: el.id.trim(),
        label: el.label.trim(),
        layer: el.layer,
        targetBox: [...el.targetBox] as [number, number, number, number],
        ...(targetPolygon ? { targetPolygon } : {}),
        visualTraits: el.visualTraits.trim(),
        nodeId: el.nodeId,
        ...(el.distinctIdentity !== undefined ? { distinctIdentity: el.distinctIdentity } : {}),
      };
    });

    for (const [nodeId, ids] of distinctByNode.entries()) {
      if (ids.length >= 2) {
        throw new Error(
          `Reference view "${view.reference}" lumps ${ids.length} distinctIdentity elements (${ids.join(", ")}) into one Scene Graph node "${nodeId}". Give visually distinct characters, signs, storefronts, or structures separate Scene Graph nodes instead of cloning one model.`,
        );
      }
    }

    if (!selective && pairedSet.has(view.reference)) {
      const assetKindByNode = new Map(assets.map((a) => [a.nodeId, a.kind]));
      for (const [nodeId, promList] of prominentByNode.entries()) {
        const node = graphById.get(nodeId)!;
        if (
          node.status === "effect_only" ||
          node.status === "hidden" ||
          node.status === "unsupported" ||
          EXEMPT_EFFECT_ROLES.has(node.sceneRole ?? "")
        ) {
          continue;
        }
        const maskChecks = checks.filter(
          (c) => c.reference === view.reference && c.nodeId === nodeId && (c.kind === "box" || c.kind === "silhouette"),
        );
        if (!maskChecks.length) {
          throw new Error(
            `Prominent referenceInventory node "${nodeId}" in paired view "${view.reference}" requires at least one kind="box" or kind="silhouette" referenceCheck on "${view.reference}" to lock its layout.`,
          );
        }
        const isProcArch = assetKindByNode.get(nodeId) === "procedural_architecture" || node.sceneRole === "architecture";
        if (isProcArch && view.reference === "reference") {
          if (!maskChecks.some((c) => c.kind === "silhouette")) {
            throw new Error(
              `Prominent procedural_architecture node "${nodeId}" in primary view "reference" requires at least one kind="silhouette" polygon referenceCheck to verify spires, roofs, and contours (kind="box" alone cannot detect silhouette collapse).`,
            );
          }
          const maxElemArea = Math.max(...promList.map((el) => boxArea(el.targetBox)));
          if (maxElemArea >= LARGE_ARCHITECTURE_BOX_AREA && node.kind !== "part") {
            const hasSubPart = graph.some(
              (child) => child.parentId === nodeId && child.status !== "hidden" && child.status !== "unsupported",
            );
            if (!hasSubPart) {
              throw new Error(
                `Large procedural_architecture node "${nodeId}" (box area ${maxElemArea.toFixed(3)} >= ${LARGE_ARCHITECTURE_BOX_AREA}) must decompose its primary mass and distinctive sub-structures (e.g., central keep, spires, gates, or wings) into at least one child part node in plan.graph (or delegate a group to holon).`,
              );
            }
          }
        }
        if (node.sceneRole === "terrain" && view.reference === "reference") {
          const maxTerrainArea = Math.max(...promList.map((el) => boxArea(el.targetBox)));
          if (maxTerrainArea >= LARGE_TERRAIN_BOX_AREA && !maskChecks.some((c) => c.kind === "silhouette")) {
            throw new Error(
              `Large-scale terrain node "${nodeId}" in primary view "reference" (box area ${maxTerrainArea.toFixed(3)} >= ${LARGE_TERRAIN_BOX_AREA}) requires at least one kind="silhouette" polygon referenceCheck tracing the horizon/valley ridge profile (kind="box" alone cannot prevent flat or isolated-stump terrain collapse).`,
            );
          }
        }
        if (promList.length >= 2) {
          const distinctObjectTargets = new Set(maskChecks.map((c) => c.objectName?.trim()).filter(Boolean));
          if (maskChecks.length < promList.length || distinctObjectTargets.size < promList.length) {
            throw new Error(
              `Node "${nodeId}" has ${promList.length} prominent elements in paired view "${view.reference}" and requires ${promList.length} separate box/silhouette referenceChecks with distinct objectName targets so instances cannot merge into one union box.`,
            );
          }
        }
      }
    }

    return { reference: view.reference, elements };
  });

  if (selective) return normalized;

  const activeTerrainStructures = assets.filter((asset) => {
    if (asset.kind !== "structure") return false;
    const node = graphById.get(asset.nodeId);
    return Boolean(node && node.sceneRole === "terrain" && !isDelegatedToHolon(node.id) &&
      node.status !== "hidden" && node.status !== "unsupported");
  });

  for (const asset of assets) {
    const isSecondaryTerrainStructure =
      asset.kind === "structure" && activeTerrainStructures.length >= 2 &&
      activeTerrainStructures.some((item) => item.nodeId === asset.nodeId);
    if (!DISCRETE_ASSET_KINDS.has(asset.kind) && !isSecondaryTerrainStructure) continue;
    const node = graphById.get(asset.nodeId);
    if (!node || isDelegatedToHolon(node.id) || node.status === "hidden" || node.status === "unsupported" || EXEMPT_EFFECT_ROLES.has(node.sceneRole ?? "")) {
      continue;
    }
    if (!groundedNodeIds.has(node.id)) {
      throw new Error(
        isSecondaryTerrainStructure
          ? `Terrain feature node "${node.id}" (structure) is not grounded by any element in referenceInventory; remove unreferenced paths/outcrops or cite the reference view showing it.`
          : `Discrete Scene Graph node "${node.id}" (${asset.kind}) is not grounded by any element in referenceInventory.`,
      );
    }
  }

  return normalized;
}

export function verifyNodeChecklist(
  expectedNodes: { id: string; status?: string; sceneRole?: string }[],
  submitted: NodeChecklistItem[] | undefined,
  required: boolean,
  nodeBounds: Record<string, { objectCount?: number }> | undefined,
  failedMeasurementNodeIds: Set<string>,
): NodeChecklistItem[] | undefined {
  if (!submitted?.length) {
    if (required && expectedNodes.length > 0) {
      throw new Error(`Scene review requires nodeChecklist covering all ${expectedNodes.length} active Scene Graph nodes: ${expectedNodes.map((n) => n.id).join(", ")}.`);
    }
    return undefined;
  }
  const expectedById = new Map(expectedNodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  for (const item of submitted) {
    if (!item.nodeId?.trim() || seen.has(item.nodeId)) {
      throw new Error(`Duplicate or empty nodeChecklist entry: ${item.nodeId}`);
    }
    seen.add(item.nodeId);
    const node = expectedById.get(item.nodeId);
    if (!node) {
      throw new Error(`Unknown or out-of-scope nodeChecklist nodeId: ${item.nodeId}`);
    }
    if (!item.evidence?.trim()) {
      throw new Error(`nodeChecklist entry "${item.nodeId}" requires visual and spatial evidence.`);
    }
    if (!item.passed && !item.correction?.trim()) {
      throw new Error(`Failed nodeChecklist entry "${item.nodeId}" requires a concrete correction.`);
    }
    if (item.passed) {
      const isEffect = node.status === "effect_only" || node.sceneRole === "volume_effect";
      if (!isEffect && nodeBounds !== undefined) {
        const count = Number(nodeBounds[item.nodeId]?.objectCount ?? 0);
        if (!(count > 0)) {
          throw new Error(`Scene Graph node "${item.nodeId}" has no visible geometry in inspection.summary.nodeBounds and cannot pass nodeChecklist.`);
        }
      }
      if (failedMeasurementNodeIds.has(item.nodeId)) {
        throw new Error(`Scene Graph node "${item.nodeId}" cannot pass nodeChecklist while one of its active referenceChecks failed or is unmeasurable.`);
      }
    }
  }
  const missing = expectedNodes.filter((n) => !seen.has(n.id)).map((n) => n.id);
  if (missing.length > 0) {
    throw new Error(`nodeChecklist is missing active Scene Graph nodes: ${missing.join(", ")}.`);
  }
  return submitted.map((item) => ({
    nodeId: item.nodeId,
    passed: item.passed,
    evidence: item.evidence.trim(),
    ...(item.correction?.trim() ? { correction: item.correction.trim() } : {}),
  }));
}

export type AssetCropContext = {
  availableReferences: string[];
  inventory?: ReferenceViewInventory[];
};

export function verifyAssetStrategy(
  root: string,
  requirement: AssetRequirement,
  strategy: AssetStrategy,
  allowPending = false,
  cropContext?: AssetCropContext,
): AssetStrategy {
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
  const workspaceReal = realpathSync(root);
  const path = realpathSync(resolve(strategy.artifactPath)), rel = relative(workspaceReal, path);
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

  const inventoryMatchesNode = Boolean(
    cropContext?.inventory?.some((view) => view.elements.some((el) => el.nodeId === strategy.nodeId)),
  );
  let normalizedCrop: ProviderReferenceCrop | undefined;
  if (strategy.referenceCrop || inventoryMatchesNode) {
    const rc = strategy.referenceCrop;
    if (!rc) {
      throw new Error(
        `Provider-generated asset for "${strategy.nodeId}" in an inventory-backed reference scene requires referenceCrop { sourceReference, cropBox, cropPath } cropped directly from the supplied reference image (do not substitute text-to-image renders).`,
      );
    }
    if (cropContext?.availableReferences?.length && !cropContext.availableReferences.includes(rc.sourceReference)) {
      throw new Error(`Provider referenceCrop.sourceReference "${rc.sourceReference}" is not an available reference image on this scene.`);
    }
    if (!isValidCropBox(rc.cropBox) || !rc.cropPath?.trim()) {
      throw new Error(`Provider referenceCrop for "${strategy.nodeId}" requires a valid normalized cropBox [left, top, right, bottom] and nonempty cropPath.`);
    }
    let cropReal: string;
    try {
      cropReal = realpathSync(resolve(rc.cropPath));
    } catch {
      throw new Error(`Provider referenceCrop.cropPath does not exist: ${rc.cropPath}`);
    }
    const cropRel = relative(workspaceReal, cropReal);
    if (!cropRel || cropRel === ".." || cropRel.startsWith(`..${sep}`) || isAbsolute(cropRel) || !statSync(cropReal).isFile()) {
      throw new Error("Provider referenceCrop.cropPath must be a file inside the task scene workspace.");
    }
    const cropBytes = readFileSync(cropReal);
    if (!isValidImageHeader(cropBytes)) {
      throw new Error("Provider referenceCrop.cropPath must be a valid PNG, JPEG, or WebP image file.");
    }
    if (cropContext?.inventory?.length) {
      const viewInv = cropContext.inventory.find((v) => v.reference === rc.sourceReference);
      const nodeElems = viewInv?.elements.filter((el) => el.nodeId === strategy.nodeId) ?? [];
      if (!nodeElems.length) {
        throw new Error(
          `Provider referenceCrop for "${strategy.nodeId}" cites "${rc.sourceReference}", where "${strategy.nodeId}" has no mapped referenceInventory element.`,
        );
      }
      const cropA = boxArea(rc.cropBox);
      const matchesAny = nodeElems.some((el) => {
        const elemA = boxArea(el.targetBox);
        if (elemA <= 0 || cropA <= 0) return false;
        const inter = boxIntersectionArea(rc.cropBox, el.targetBox);
        const union = cropA + elemA - inter;
        const elemCoverage = inter / elemA;
        const cropInsideElem = inter / cropA;
        const iou = union > 0 ? inter / union : 0;
        const notUncroppedFullFrame = elemA >= 0.35 || cropA <= Math.max(0.45, elemA * 5.0);
        if (requirement.kind === "prototype") {
          return notUncroppedFullFrame && ((elemCoverage >= 0.25 && iou >= 0.12) || (cropInsideElem >= 0.60 && cropA >= 0.002));
        }
        return notUncroppedFullFrame && elemCoverage >= 0.25 && iou >= 0.12;
      });
      if (!matchesAny) {
        throw new Error(
          `Provider referenceCrop.cropBox [${rc.cropBox.join(", ")}] does not overlap "${strategy.nodeId}" targetBox in referenceInventory (${rc.sourceReference}); crop tightly around the reference subject instead of passing an unrelated region or uncropped full frame.`,
        );
      }
    }
    normalizedCrop = {
      sourceReference: rc.sourceReference,
      cropBox: [...rc.cropBox] as [number, number, number, number],
      cropPath: cropReal,
    };
  }

  return {
    ...strategy,
    artifactPath: path,
    sha256,
    ...(glbMaxMeshDatablocks !== undefined ? { glbMaxMeshDatablocks } : {}),
    ...(normalizedCrop ? { referenceCrop: normalizedCrop } : {}),
  };
}
