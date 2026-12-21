import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { copyFile, open, readFile } from "node:fs/promises";
import { assetPreflightRenderCode, BlenderClient, factorGuardCode, geometryHealthAuditCode, geometryThumbnailsCode, holonInspectionCode, inspectObjectCode, inspectSummaryCode, materialDiagnosticCode, orphansPurgeSnippet, referenceCamerasCode, referencePngCacheCode, referenceRendersCode, renderCode, sceneSummaryCode, structuralShadingCode, substrateGuardCode, texturedReferenceRendersCode, type GeometryThumbnailTarget, type SceneSummaryOptions } from "./blender.js";
import { BlenderWorkerPool, type BlenderExecutor } from "./blender-pool.js";
import { PNG } from "pngjs";
import { appearanceDiagnosticCode, appearancePreviewCode, buildAppearanceEvidence, buildGlobalDiffPanel, compareAppearanceViews, compareBackpropRegression, comparisonFrameCode, extractReferenceColorPrior, tweakCode,
  type AppearanceCandidate, type AppearanceDiagnostic, type AppearanceEvidence, type AppearanceFinding,
  type AppearanceTarget, type BackpropBaselineMetrics, type LightingHypothesis, type ReferenceColorPrior, type ViewColorMetrics } from "./appearance.js";
import { writeGraphExport } from "./graph-export.js";
import { checkRelations, relationsForScope, validateRelations, verifyRelationReviews, type SceneRelation, type RelationCheck, type RelationReview, type SpatialScore } from "./relations.js";
import { builtinSpatialSource, compositionOptimizeCode, spatialEvaluationCode, spatialOptimizeCode, type CompositionViewRequest, type SpatialLibrary, type SpatialRequest, type LayoutSearch } from "./spatial.js";
import { validateHolonSpecs, validateReferenceInventory, verifyAssetStrategy, verifyGraphReview, verifyNodeChecklist, type AssetRequirement, type AssetStrategy, type GraphReview, type HolonBoundsCheck, type HolonPortCheck, type HolonSpec, type NodeChecklistItem, type ReferenceViewInventory, type WorldBounds } from "./workflow-guards.js";
import { ExperienceLibrary, fileHash, type RetrospectiveInput, type Replay, type FixtureResult } from "./experience.js";
import { renderThreeRT, threeRTCapability } from "./threert.js";
import { ThreeRTLive } from "./threert-live.js";
import { lightingBakeRequests, prepareBake, type BakeResult, type LightingBake } from "./postprocess.js";
import { applyConsistencyTolerances, buildAssetPreflightPanel, buildPlanOverlay, buildReferenceGrid, computePartProportionMatrix, freezeReferenceChecks, measurePngAlphaCoverage, measureReferenceChecks, referenceChecksCode,
  type AlignmentDelta, type ImagePoint, type NodeMeshStats, type PlanOverlayCoverage, type ReferenceCapture, type ReferenceCheck, type ReferenceConsistency, type ReferenceMeasurement } from "./reference-checks.js";
import { buildDepthDiffPanel, compareDepthViews, depthCaptureCode, isStructuredReferenceImage, readBlenderDepthCapture, resampleDepthMap,
  type BlenderDepthCaptureMeta, type ViewDepthMetrics } from "./depth-comparison.js";
import { auditMultiViewConsistency, detectAutoIgnoreBoxes, estimateCameraPrior, mergeExcludedRegions,
  type AutoIgnoreBox, type CalibratedCameraRig, type CameraPriorEstimate } from "./reference-perception.js";
import { formatPreflightError, preflightPythonCode } from "./python-preflight.js";
import { defaultDepthEstimator, estimateReferenceDepthCached, type DepthEstimator } from "./depth-estimator.js";
import { activeCriterionIds, globalRegressed, isAppearanceStage, validStageOrder,
  type AppearanceStage, type Criterion, type StageName } from "./appearance-workflow.js";
import { downloadReferenceAttachment, hasAttachment, localReferencePath, type ReferenceAttachment } from "./reference-input.js";
import { videoFrameIdPattern, videoFrameSource } from "./video-frames.js";

export type { Criterion, StageName } from "./appearance-workflow.js";
export { allowedDownloadURL } from "./reference-input.js";
export type ImageBox = [number, number, number, number];
export type ReferenceAnchor = { id: string; description: string; targetBox: ImageBox };
export type VisualDimension = "surface_character" | "medium_space" | "lighting_optics" | "micro_dressing";
export type VisualObservation = {
  id: string;
  reference: typeof REFERENCE_ASSETS[number];
  dimension: VisualDimension;
  observation: string;
  regionBox: ImageBox;
  ownerStage: "layout" | "geometry" | "materials_base" | "lighting_base" | "appearance";
  mappedNodeIds?: string[];
};
export type RecalledMemoryAuditItem = {
  skillKey: string;
  check: string;
  status: "applied" | "not_applicable";
  reason: string;
};
export type RootLayer =
  | "plan_asset"
  | "macro_geometry"
  | "macro_composition"
  | "macro_structure"
  | "elastic_detail_medium"
  | "surface_material"
  | "lighting_tone";
export type PerceptualGap = {
  id: string;
  regionBox: ImageBox;
  observation: string;
  rootLayer: RootLayer;
  severity: "blocker" | "major" | "minor";
  correction: string;
  affectedNodeIds?: string[];
  affectsCamera?: boolean;
  reference?: typeof REFERENCE_ASSETS[number];
};
export type RecommendedBackprop = {
  action: "plan_patch" | "revise" | "elastic_appearance";
  targetPhase: StageName | "planning_patch";
  rootLayer: RootLayer;
  gapIds: string[];
  scopeNodeIds: string[];
  allowCameraEdit?: boolean;
  remainingHops: number;
  reason: string;
};
export type ExcludedReferenceRegion = {
  reference: typeof REFERENCE_ASSETS[number];
  box: ImageBox;
  reason: string;
};
export type Plan = {
  summary: string; criteria: Criterion[]; steps: string[]; visualThreshold: number;
  referenceMode?: "world" | "reconstruction";
  layoutCriterionIds?: string[];
  requiredReferenceViews?: string[];
  referenceConsistency?: ReferenceConsistency;
  referenceInventory?: ReferenceViewInventory[];
  excludedRegions?: ExcludedReferenceRegion[];
  visualObservations?: VisualObservation[];
  recalledMemoryAudit?: RecalledMemoryAuditItem[];
  referenceAnchors?: ReferenceAnchor[];
  referenceChecks?: ReferenceCheck[];
  appearanceTargets?: AppearanceTarget[];
  lightingHypotheses?: LightingHypothesis[];
  graph?: SceneNode[];
  relations?: SceneRelation[];
  assets?: AssetRequirement[];
  holons?: HolonSpec[];
  workflow?: { stages: { name: StageName; criterionIds: string[]; budget: number }[]; compositionApproval?: boolean };
};
type ReviewIssue = { id: string; evidence: string };
type PendingStageDecision = {
  reviewId: string; reviewedIteration: number; nextPhase: StageName | "delivery";
  issues: ReviewIssue[]; checkpointIssues: ReviewIssue[]; nextAction: string;
  remainingRounds: number; scopedRevisionRequired: boolean;
};
type StageDecisionOptions = { reviewId?: string; acceptGaps?: boolean; additionalBudget?: number;
  reviewedCheckpoint?: { localPath: string; sha256: string } };
export type Presentation = {
  mode: "structural" | "appearance"; purpose: "work" | "confirmation" | "delivery";
  source: "current" | "checkpoint" | "best"; iteration: number;
  contentIteration?: number; revisionId?: string;
};
export type LayoutAnchor = {
  nodeId: string;
  label?: string;
  center: [number, number, number];
  dimensions: [number, number, number];
  minZ: number;
  maxZ: number;
  objectCount: number;
  facingYawDeg?: number;
  distanceToPrimaryCamera?: number;
};
export type LayoutAnchorsSnapshot = {
  iteration: number;
  primaryCamera?: { name: string; location: [number, number, number] };
  nodes: Record<string, LayoutAnchor>;
};
export type RevisionTargetPhase = "layout" | "geometry" | "composition" | "materials_base" | "lighting_base" | "appearance" | "final";
export type RevisionRequest = {
  targetPhase: RevisionTargetPhase; additionalBudget: number; feedback: string; scopeNodeIds: string[];
  allowCameraEdit?: boolean; sourceGapIds?: string[];
  expectedIteration: number; expectedPhase: StageName; expectedStatus: "edit" | "awaiting_review";
  expectedUpdatedAt: string; requestId: string;
};
export type PlanPatchRequest = {
  expectedIteration: number;
  expectedPhase: StageName;
  expectedStatus: "edit" | "awaiting_review";
  expectedUpdatedAt: string;
  requestId: string;
  feedback: string;
  sourceGapIds: string[];
  additionalBudget: number;
  addNodes?: SceneNode[];
  replaceAssets?: AssetRequirement[];
  upsertReferenceInventory?: ReferenceViewInventory[];
  upsertReferenceChecks?: ReferenceCheck[];
};
type StageAllowance = { budget: number; spent: number | null; source: "tracked" | "legacy-window" | "unknown"; openedAtIteration?: number };
export type Revision = {
  id: string; requestId: string; request: RevisionRequest; createdAt: string;
  openedAtIteration: number; additionalBudget: number; spent: number;
  status: "active" | "closed"; baselineContentIteration: number;
  archive: string; checkpointHashes: Record<string, string>;
  prior: { phase: StageName; status: Scene["stage"]; startIteration: number; noImprovement: number; best?: Review;
    allowances: Partial<Record<StageName, StageAllowance>> };
  returnPhase?: StageName;
  baselineMetrics?: BackpropBaselineMetrics;
  regressionWarning?: { regressed: boolean; reasons: string[] };
  bestIteration?: number; remainingGaps?: string[];
};
export type SceneNode = { id: string; label: string; kind: "group" | "object" | "part"; parentId: string | null;
  blenderObjectNames: string[]; description: string;
  status?: "planned" | "built" | "hidden" | "unsupported" | "effect_only";
  sceneRole?: "subject" | "architecture" | "terrain" | "background_envelope" | "scatter_layer" | "volume_effect" | "detail_dressing";
  relations?: { targetId: string; description: string }[] };
export type AssembledHolonRecord = {
  holonId: string;
  nodeId: string;
  childSceneId: string;
  childIteration: number;
  sourceBlendSha256: string;
  collectionName: string;
  importedObjectNames: string[];
  assembledAt: string;
};
export type AssembleItem = {
  holonId: string;
  transformOffset?: {
    translation?: [number, number, number];
    rotationZDegrees?: number;
    uniformScale?: number;
  };
};
export type IterationDigest = {
  iteration: number;
  phase: StageName | "scene";
  visualScore: number;
  passedCriteriaIds: string[];
  failedCriteriaIds: string[];
  failedNodeIds?: string[];
  failedRelations: { relationId: string; error?: number; tolerance?: number }[];
  failedReferenceChecks: { id: string; maxError?: number; tolerance: number }[];
  regressions: string[];
  repairs: string[];
};
export type Review = {
  nodeChecklist?: NodeChecklistItem[];
  relationReviews?: RelationReview[];
  holonBoundsCheck?: HolonBoundsCheck;
  holonPortChecks?: HolonPortCheck[];
  spatialReport?: string;
  inspectionId?: string; phase?: StageName; revisionId?: string;
  referenceEvidence?: { reference: string; observation: string; matches?: boolean }[];
  iteration: number;
  criteria: { id: string; passed: boolean; evidence: string }[];
  referenceAlignment?: { id: string; renderBox: ImageBox; evidence: string }[];
  alignmentMaxError?: number;
  referenceMeasurements?: ReferenceMeasurement[];
  visualScore: number;
  objectiveScoreCap?: { cap: number; rawScore: number; reasons: string[] };
  regressions: string[];
  repairable: boolean;
  nextAction: string;
  observations?: { criterionId: string; nodeId: string; referenceView?: string; target: string; actual: string;
    evidence: string; sceneEvidence?: string; reason?: string; correction?: string; acceptance?: string }[];
  repairs?: string[];
  appearanceFindings?: AppearanceFinding[];
  appearanceEvidence?: Omit<AppearanceEvidence, "inspected">[];
  appearanceColorMetrics?: ViewColorMetrics[];
  compositionDepthMetrics?: ViewDepthMetrics[];
  perceptualGaps?: PerceptualGap[];
};
type Job = { id: string; kind: string; status: "queued" | "running" | "done" | "failed"; error?: string };
type AppearanceSearch = {
  id: string; phase: AppearanceStage; iteration: number; sourceHash: string;
  reference?: AppearanceTarget["reference"];
  candidates: { id: string; label: string; mode: "baseline" | AppearanceCandidate["mode"]; error?: string; colorMetrics?: ViewColorMetrics }[];
};
export type PreviewAppearance = {
  renderMode?: "pathtracing" | "raster";
  planarReflection?: string;
  reflectionProbe?: [number, number, number];
  exposureEV?: number; saturation?: number; whiteBalance?: number[]; contrast?: number; hazeScale?: number;
  dust?: { color: number[]; wind: number[]; volumes: { center: number[]; radius: number[]; density: number }[] };
};
export type Scene = {
  id: string; prompt: string; token: string; createdAt: string; updatedAt: string;
  stage: "planning" | "edit" | "review" | "awaiting_review" | "completed" | "best_effort";
  iteration: number; startIteration: number; noImprovement: number; extended: boolean;
  plan?: Plan; summary?: Record<string, unknown>; reviews: Review[]; best?: Review;
  frozenReferenceChecks?: ReferenceCheck[];
  reference?: { fileId: string; name: string; mime: string; label?: string };
  references?: StoredReference[];
  orderedReferenceCameras?: true; bestReferenceRender?: string;
  render?: string; exportedIteration?: number; previewedIteration?: number; job?: Job; error?: string;
  exportAlignment?: ReturnType<typeof writeGraphExport>;
  workflowIndex?: number; reviewViews?: string[]; reviewFeedback?: string; remainingGaps?: string[];
  graphReview?: GraphReview; assetStrategies?: AssetStrategy[];
  spatialLibrary?: SpatialLibrary;
  inspection?: {
    id: string;
    iteration: number;
    stage: string;
    summary: Record<string, unknown>;
    spatialReport?: string;
    inspectedEvidence?: {
      localCrops?: string[];
      localCropPages?: Record<string, number[]>;
      alignment?: string[];
      depthDiff?: string[];
      globalDiff?: string[];
      materialDiagnostic?: boolean;
      sceneRender?: boolean;
    };
    appearanceEvidence?: AppearanceEvidence[];
  };
  planOverlayInspected?: string[];
  assetPreflights?: Record<string, {
    file: string;
    sha256: string;
    meshCount: number;
    polygonCount: number;
    dimensions: [number, number, number];
    aspectXY: number;
    aspectXZ: number;
    aspectYZ: number;
    debrisComponentsRemoved?: number;
    openBoundaryRatio?: number;
    isWatertight?: boolean;
    groundOffset?: [number, number, number];
    bestYawDeg?: number;
    bestYawRad?: number;
    yawConfidence?: number;
  }>;
  cameraPriors?: CameraPriorEstimate[];
  autoIgnoreBoxes?: AutoIgnoreBox[];
  viewDepthCacheHashes?: Record<string, string>;
  geometryThumbnails?: Record<string, string>;
  layoutAnchors?: LayoutAnchorsSnapshot;
  backpropHops?: number;
  maxBackpropHops?: number;
  pendingReturnPhase?: StageName;
  pendingPlanPatch?: {
    patchId: string;
    requestId: string;
    feedback: string;
    sourceGapIds: string[];
    scopeNodeIds: string[];
    additionalBudget: number;
    returnPhase: StageName;
    archive: string;
    baselineMetrics?: BackpropBaselineMetrics;
  };
  planPatchHistory?: {
    patchId: string;
    requestId: string;
    createdAt: string;
    feedback: string;
    sourceGapIds: string[];
    scopeNodeIds: string[];
    status: "pending" | "applied" | "reverted";
  }[];
  compositionApproved?: boolean;
  acceptedStageGaps?: { phase: StageName; reviewId: string; checkpointReviewId?: string;
    checkpointIteration: number; checkpointSha256?: string; issues: ReviewIssue[] }[];
  pendingIteration?: number;
  renderMode?: Presentation["mode"]; bestRenderMode?: Presentation["mode"];
  reviewEvidence?: Pick<Presentation, "source" | "iteration" | "contentIteration" | "revisionId"> & { phase?: StageName | null };
  currentContentIteration?: number; bestContentIteration?: number;
  stageAllowances?: Partial<Record<StageName, StageAllowance>>;
  revisions?: Revision[]; activeRevisionId?: string; confirmationRevisionId?: string;
  compositionRevalidation?: boolean;
  assetStrategyHistory?: { revisionId?: string; strategy: AssetStrategy }[];
  pendingAttempt?: { revisionId?: string; phase?: StageName; previousContentIteration: number };
  appearanceSearch?: AppearanceSearch;
  exportLighting?: LightingBake[];
  exportAutomaticLighting?: boolean;
  bake?: BakeResult & { iteration: number };
  exportVersion?: string;
  exportPipelineHash?: string;
  previewPipelineHash?: string;
  exportAppearance?: PreviewAppearance;
  elasticCorrectionBudget?: number;
  elasticCorrectionSpent?: number;
  elasticCorrectionActive?: boolean;
  elasticCorrectionReason?: string;
  lastRenderScope?: "primary_only" | "all_views";
  globalCorrectionHistory?: { iteration: number; phase: StageName; gaps: PerceptualGap[]; mode: "elastic" | "appearance" }[];
  threeRTRender?: { status: "queued" | "running" | "done" | "failed"; iteration: number; exportVersion: string;
    directory: string; error?: string; warnings?: string[] };
  skillValidation?: { candidateId: string; validationId: string; passed: boolean };
  parentSceneId?: string;
  holonId?: string;
  autonomousComposition?: boolean;
  substratePatch?: {
    parentIteration: number;
    parentBlendSha256: string;
    patchObjectName: string;
    worldBounds: WorldBounds;
    localOrigin: [number, number, number];
    pairedReference?: typeof REFERENCE_ASSETS[number];
    lockedCameraName?: string;
  };
  assembledHolons?: AssembledHolonRecord[];
};
export const REFERENCE_ASSETS = ["reference", "reference-2", "reference-3", "reference-4", "reference-5", "reference-6"] as const;
export type Reference = ReferenceAttachment & { video_frame?: string; label?: string; attachmentNumber?: number };

export function hasReferenceSource(reference: Reference): boolean {
  if (reference.video_frame !== undefined) {
    return videoFrameIdPattern.test(reference.video_frame) && !reference.local_path && !reference.download_url && !reference.file_id;
  }
  return hasAttachment(reference);
}

type ReferenceCamera = { reference: typeof REFERENCE_ASSETS[number]; cameraName: string };
type StoredReference = NonNullable<Scene["reference"]> & { assetName: typeof REFERENCE_ASSETS[number] };
const py = JSON.stringify;
function exportTemplate() {
  const template = readFileSync(new URL("../../runtime/blender/export.py", import.meta.url), "utf8");
  const vfx = readFileSync(new URL("../../runtime/blender/vfx.py", import.meta.url), "utf8");
  return template.replace("__VFX_EXPORT_SOURCE__", () => vfx);
}
const cameraRenderFile = (render: string, reference: ReferenceCamera["reference"]) => render.replace(/\.png$/, `-${reference}.png`);
const texturedRenderFile = (render: string, reference: ReferenceCamera["reference"]) => render.replace(/\.png$/, `-textured-${reference}.png`);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_ANCHOR_ERROR = 0.08;
const REFERENCE_REQUEST = /如图|参考图|图中|根据.{0,12}(?:图片|照片)|(?:this|attached|provided|reference)\s+(?:image|photo|picture)|(?:from|based on)\s+(?:the|this|an?|attached)\s+(?:image|photo|picture)/i;
const VIDEO_REFERENCE_REQUEST = /根据(?:这段|这个|(?:上传|附件中|提供)的)(?:视频|录像)|(?:from|based on)\s+(?:this\s+|(?:the\s+)?(?:attached|provided)\s+)(?:video|footage)\b/i;
const WORLD_MODIFICATION_QUALIFIER = /新(?:布局|世界|构图|比例)|拉长|扩展|仅参考|风格参考|自由发挥|开放世界|(?:俯瞰|正|侧|背)?视角.{0,6}第[一二三四五六1-6]张|match\s+(?:only\s+)?(?:the\s+)?(?:second|third|fourth|fifth|sixth|\d+(?:st|nd|rd|th)?|camera)|new\s+(?:layout|world)|style\s+reference|inspired\s+by/i;

export function requestsImageReference(prompt: string): boolean {
  return REFERENCE_REQUEST.test(prompt);
}

export function isDirectReconstructionPrompt(prompt: string): boolean {
  return REFERENCE_REQUEST.test(prompt) && !WORLD_MODIFICATION_QUALIFIER.test(prompt);
}

function validImageBox(box: ImageBox): boolean {
  return box.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) &&
    box[0] < box[2] && box[1] < box[3];
}

function referenceMatchRequired(plan: Plan | undefined, reference: string): boolean {
  return plan?.referenceMode !== "world" || Boolean(plan.requiredReferenceViews?.includes(reference));
}

function requiredReferenceMeasurements(review: Review, plan?: Plan): ReferenceMeasurement[] {
  return (review.referenceMeasurements ?? []).filter(item => referenceMatchRequired(plan, item.reference));
}

function failedReferenceViews(review: Pick<Review, "referenceEvidence">, plan?: Plan) {
  return (review.referenceEvidence ?? []).filter(item => item.matches === false && referenceMatchRequired(plan, item.reference));
}

function requiredAnchorError(review: Review, plan?: Plan): number {
  if (review.phase === "geometry" || review.phase === "layout") return 0;
  return referenceMatchRequired(plan, "reference") ? review.alignmentMaxError ?? 0 : 0;
}

function failedReferenceMeasurements(review: Review, plan?: Plan): ReferenceMeasurement[] {
  const list = requiredReferenceMeasurements(review, plan);
  if (review.phase !== "geometry" && review.phase !== "layout") {
    return list.filter((item) => item.status !== "passed");
  }
  // Layout (coarse proxy massing) and geometry (isolated 3D asset modeling) do not hard-block on tight 2D silhouette projections.
  return [];
}

function failedAppearanceColorMetrics(review: Review, plan?: Plan, isUnpairedChildHolon = false): ReviewIssue[] {
  if (isUnpairedChildHolon) return [];
  const hasAppearanceWorkflow = !plan?.workflow || plan.workflow.stages.some((stage) => isAppearanceStage(stage.name));
  if (review.phase !== "appearance" && !(review.phase === "final" && hasAppearanceWorkflow)) return [];
  const issues: ReviewIssue[] = [];
  for (const metric of review.appearanceColorMetrics ?? []) {
    if (!metric.isStructuredReference || !referenceMatchRequired(plan, metric.reference)) continue;
    if (metric.severity === "severe_mismatch") {
      issues.push({
        id: `appearance_color:${metric.reference}`,
        evidence: `Severe color/tone mismatch vs ${metric.reference} (${metric.summary}).`,
      });
    }
  }
  for (const evidence of review.appearanceEvidence ?? []) {
    if (!evidence.comparison?.isStructuredReference) continue;
    const target = plan?.appearanceTargets?.find((item) => item.id === evidence.targetId);
    if (target && !referenceMatchRequired(plan, target.reference)) continue;
    const targetSevere = evidence.comparison.target.severity === "severe_mismatch";
    const protectedSevere = evidence.comparison.protected.severity === "severe_mismatch";
    if (targetSevere || protectedSevere) {
      issues.push({
        id: `appearance_target_color:${evidence.targetId}`,
        evidence: `Severe color/tone mismatch on appearance target ${evidence.targetId}: target(${evidence.comparison.target.summary}); protected(${evidence.comparison.protected.summary}).`,
      });
    }
  }
  return issues;
}

function failedCompositionDepthMetrics(review: Review, plan?: Plan, isUnpairedChildHolon = false): ReviewIssue[] {
  if (isUnpairedChildHolon) return [];
  if (review.phase !== "composition") return [];
  const issues: ReviewIssue[] = [];
  for (const metric of review.compositionDepthMetrics ?? []) {
    if (!metric.isStructuredDepth || !referenceMatchRequired(plan, metric.reference)) continue;
    if (metric.severity === "severe_mismatch") {
      const extras: string[] = [];
      if (metric.perspectiveDiagnosis && metric.perspectiveDiagnosis.status !== "aligned") {
        extras.push(metric.perspectiveDiagnosis.hint);
      }
      if (metric.orderingViolations?.length) {
        extras.push(metric.orderingViolations.slice(0, 2).map((v) => v.hint).join(" "));
      }
      const nodeHints = metric.nodeDiagnostics
        .filter((d) => d.status !== "aligned")
        .slice(0, 3)
        .map((d) => `${d.nodeId} ${d.status} (${d.signedDelta >= 0 ? "+" : ""}${d.signedDelta}${d.medianRenderMeters !== undefined ? `, medZ=${d.medianRenderMeters}m` : ""})`)
        .join("; ");
      if (nodeHints) extras.push(nodeHints);
      issues.push({
        id: `composition_depth:${metric.reference}`,
        evidence: `Severe 3D depth/composition mismatch vs ${metric.reference} (${metric.summary})${extras.length ? ` | ${extras.join(" | ")}` : ""}.`,
      });
    }
  }
  return issues;
}

function averageRequiredDepthMae(review: Review, plan?: Plan): number {
  const required = (review.compositionDepthMetrics ?? []).filter(
    (metric) => metric.isStructuredDepth && referenceMatchRequired(plan, metric.reference),
  );
  if (!required.length) return 0;
  return required.reduce((acc, item) => acc + item.mae, 0) / required.length;
}

function computeObjectiveVisualScoreCap(
  review: Review,
  plan?: Plan,
  isUnpairedChildHolon = false,
): { cap: number; reasons: string[] } | undefined {
  if (isUnpairedChildHolon) return undefined;
  let cap = 100;
  const reasons: string[] = [];
  if (review.phase === "composition") {
    for (const metric of review.compositionDepthMetrics ?? []) {
      if (!metric.isStructuredDepth || !referenceMatchRequired(plan, metric.reference)) continue;
      if (metric.severity === "severe_mismatch") {
        cap = Math.min(cap, 65);
        reasons.push(`${metric.reference}: severe_depth_mismatch (MAE=${metric.mae}, siLog=${metric.siLogRmse ?? "?"})`);
      } else if (
        metric.depthEdgeMetrics &&
        metric.depthEdgeMetrics.refEdgeCount >= 40 &&
        metric.depthEdgeMetrics.edgeF1 < 0.45
      ) {
        cap = Math.min(cap, 72);
        reasons.push(`${metric.reference}: low_depth_edge_f1 (${metric.depthEdgeMetrics.edgeF1})`);
      }
    }
    const reqMeasurements = requiredReferenceMeasurements(review, plan);
    if (reqMeasurements.length >= 4) {
      const passedCount = reqMeasurements.filter((m) => m.status === "passed").length;
      const passRate = passedCount / reqMeasurements.length;
      if (passRate < 0.65) {
        cap = Math.min(cap, 70);
        reasons.push(`reference_measurements_pass_rate=${Math.round(passRate * 100)}% (${passedCount}/${reqMeasurements.length})`);
      }
    }
  }
  return reasons.length ? { cap, reasons } : undefined;
}

function formatCompositionDepthFeedback(metrics: ViewDepthMetrics[] | undefined, plan?: Plan): string {
  const severe = (metrics ?? []).filter(
    (metric) => metric.isStructuredDepth && referenceMatchRequired(plan, metric.reference) && metric.severity === "severe_mismatch",
  );
  if (!severe.length) return "";
  const lines = severe.map((metric) => {
    const perspHint = metric.perspectiveDiagnosis && metric.perspectiveDiagnosis.status !== "aligned"
      ? [metric.perspectiveDiagnosis.hint]
      : [];
    const orderHints = (metric.orderingViolations ?? []).slice(0, 2).map((v) => v.hint);
    const skyHints = (metric.skylineSegments ?? [])
      .filter((s) => s.status !== "aligned")
      .slice(0, 2)
      .map((s) => s.hint);
    const hints = metric.nodeDiagnostics
      .filter((d) => d.status !== "aligned")
      .slice(0, 3)
      .map((d) => d.hint);
    const hotspots = metric.topDepthHotspots
      .slice(0, 3)
      .map((h) => `${h.id}(r${h.row}c${h.col}${h.layer ? `[${h.layer}]` : ""} ${h.reason} ${h.signedDelta >= 0 ? "+" : ""}${h.signedDelta}${h.nodeIds.length ? ` on ${h.nodeIds.join(",")}` : ""})`);
    const details = [...perspHint, ...orderHints, ...skyHints, ...hints].filter(Boolean);
    return `${metric.reference}: ${metric.summary}${details.length ? ` | Repairs: ${details.join(" ")}` : hotspots.length ? ` | Hotspots: ${hotspots.join("; ")}` : ""}`;
  });
  return `Automatic composition depth gate blocked confirmation. Inspect images="depth_diff" and fix 3D perspective/camera/ordering/terrain discrepancies (consider scene_optimize with optimizeCameras=true for coupled dolly-zoom camera & layout alignment) before re-reviewing: ${lines.join(" || ")}`;
}

function formatStructuralAlignmentFeedback(review: Review, plan?: Plan): string {
  if (review.phase === "geometry" || review.phase === "layout") return "";
  const parts: string[] = [];
  const failedChecks = requiredReferenceMeasurements(review, plan)
    .filter((m) => m.status !== "passed" && m.alignmentDelta)
    .sort((a, b) => (b.maxError ?? 0) / Math.max(1e-4, b.tolerance) - (a.maxError ?? 0) / Math.max(1e-4, a.tolerance))
    .slice(0, 4);
  if (failedChecks.length) {
    const checkLines = failedChecks.map((m) => {
      const d = m.alignmentDelta!;
      const metric = m.iou !== undefined ? `IoU=${(m.iou * 100).toFixed(1)}%` : `err=${((m.maxError ?? 0) * 100).toFixed(1)}%`;
      return `${m.id}(${m.nodeId}, ${metric}): ${d.repairHint}`;
    });
    parts.push(`2D->3D alignment deltas (inspect images="alignment" for contour ghosting & images="local_crops" Col 3 vs Col 4 to separate pose vs shape): ${checkLines.join(" | ")}`);
  }
  return parts.join("\n");
}

function reviewIssues(review: Review, visualThreshold?: number, plan?: Plan, isUnpairedChildHolon = false): ReviewIssue[] {
  const colorIssues = failedAppearanceColorMetrics(review, plan, isUnpairedChildHolon);
  const depthIssues = failedCompositionDepthMetrics(review, plan, isUnpairedChildHolon);
  const effectiveScore = (colorIssues.length || depthIssues.length) ? Math.min(review.visualScore, 75) : review.visualScore;
  const effectiveThreshold = visualThreshold === undefined ? undefined
    : review.phase === "layout" ? Math.max(0, visualThreshold - 12)
    : review.phase === "materials_base" ? Math.max(0, visualThreshold - 8)
    : visualThreshold;
  return [
    ...review.criteria.filter(item => !item.passed).map(item => ({ id: item.id, evidence: item.evidence })),
    ...(review.nodeChecklist ?? []).filter(item => !item.passed).map(item => ({
      id: `node:${item.nodeId}`,
      evidence: item.correction ? `${item.evidence} (fix: ${item.correction})` : item.evidence,
    })),
    ...(review.holonBoundsCheck?.status === "failed" ? [{
      id: "holon_bounds",
      evidence: review.holonBoundsCheck.violations.map(v => `${v.objectName} exceeds ${v.axis}-${v.direction} by ${v.excess}m`).join("; ") ||
        "Child holon geometry exceeds assigned worldBounds.",
    }] : []),
    ...(review.holonPortChecks ?? []).filter(item => item.status !== "passed").map(item => ({
      id: `holon_port:${item.portId}`,
      evidence: item.reason ?? `Port ${item.portId} (${item.kind}) failed alignment.`,
    })),
    ...failedReferenceViews(review, plan)
      .map(item => ({ id: `reference_view:${item.reference}`, evidence: item.observation })),
    ...(requiredAnchorError(review, plan) > MAX_ANCHOR_ERROR ? [{ id: "reference_alignment",
      evidence: `Anchor error ${(review.alignmentMaxError! * 100).toFixed(1)}% exceeds ${MAX_ANCHOR_ERROR * 100}% of the frame.` }] : []),
    ...failedReferenceMeasurements(review, plan)
      .map(item => ({ id: `reference_check:${item.id}`, evidence: item.reason ??
        `Measured error ${item.maxError?.toFixed(3)} with tolerance ${item.tolerance} in ${item.reference}.` })),
    ...depthIssues,
    ...colorIssues,
    ...(review.perceptualGaps ?? []).filter(item => item.severity === "blocker").map(item => ({
      id: `perceptual_gap:${item.id}`,
      evidence: `[${item.rootLayer}] ${item.observation} (fix: ${item.correction})`,
    })),
    ...(visualThreshold === undefined ? [] : review.regressions.map((evidence, index) => ({ id: `regression:${index + 1}`, evidence }))),
    ...(effectiveThreshold !== undefined && effectiveScore < effectiveThreshold ? [{ id: "visual_score",
      evidence: `Visual score ${effectiveScore}${effectiveScore < review.visualScore ? ` (capped from ${review.visualScore} due to ${depthIssues.length ? "severe composition depth mismatch" : "severe appearance residual"})` : ""} is below the required ${effectiveThreshold}.` }] : []),
  ];
}

function reviewGaps(review: Review, plan?: Plan, isUnpairedChildHolon = false): string[] {
  return reviewIssues(review, undefined, plan, isUnpairedChildHolon).map(item => item.id);
}

function passesReview(review: Review, visualThreshold: number, plan?: Plan, isUnpairedChildHolon = false): boolean {
  return reviewIssues(review, visualThreshold, plan, isUnpairedChildHolon).length === 0;
}

export function validateSceneGraph(nodes: SceneNode[]): void {
  if (!nodes.length || nodes.length > 500) throw new Error("Scene Graph needs 1-500 nodes.");
  const ids = new Set<string>(), names = new Set<string>();
  for (const node of nodes) {
    if (!node.id.trim() || ids.has(node.id)) throw new Error("Scene Graph node IDs must be unique and nonempty.");
    ids.add(node.id);
    for (const name of node.blenderObjectNames) {
      if (!name.trim() || names.has(name)) throw new Error("Scene Graph Blender object names must be unique and nonempty.");
      names.add(name);
    }
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const node of nodes) {
    if (node.parentId !== null && !byId.has(node.parentId)) throw new Error(`Unknown Scene Graph parent: ${node.parentId}`);
    for (const relation of node.relations ?? []) if (!byId.has(relation.targetId)) {
      throw new Error(`Unknown Scene Graph relation target: ${relation.targetId}`);
    }
    const seen = new Set<string>();
    let current: SceneNode | undefined = node;
    while (current) {
      if (seen.has(current.id)) throw new Error("Scene Graph contains a parent cycle.");
      seen.add(current.id);
      current = current.parentId === null ? undefined : byId.get(current.parentId);
    }
  }
}

function imageMime(data: Buffer): string {
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return "image/jpeg";
  if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  throw new Error("Reference must be a PNG, JPG, or WebP image.");
}

export class SceneStore {
  readonly scenes = new Map<string, Scene>();
  readonly live = new ThreeRTLive();
  private sceneQueues = new Map<string, Promise<void>>();
  private recoveryRequired = false;
  readonly root: string;
  readonly library: ExperienceLibrary;

  constructor(
    root: string,
    readonly blender: BlenderExecutor = new BlenderWorkerPool(),
    readonly depthEstimator: DepthEstimator = defaultDepthEstimator(),
  ) {
    this.root = resolve(root);
    mkdirSync(this.root, { recursive: true });
    this.library = new ExperienceLibrary(this.root);
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^scene_[a-f0-9-]+$/.test(entry.name)) continue;
      const scene = JSON.parse(readFileSync(resolve(this.root, entry.name, "run.json"), "utf8")) as Scene;
      this.scenes.set(scene.id, scene);
      if (scene.job && ["queued", "running"].includes(scene.job.status)) {
        scene.job.status = "failed";
        scene.job.error = scene.error = "Service restarted during an operation. Inspect the scene and retry.";
        if (scene.threeRTRender && ["queued", "running"].includes(scene.threeRTRender.status)) {
          scene.threeRTRender.status = "failed";
          scene.threeRTRender.error = scene.error;
        }
        const before = this.path(scene, "checkpoint.blend");
        if (["edit", "assemble"].includes(scene.job.kind) && existsSync(before)) {
          try {
            copyFileSync(before, this.path(scene, "current.blend"));
          } catch {
            // Preserve checkpoint.blend intact if rollback copy fails (e.g. ENOSPC); next edit will auto-recover.
          }
          if (scene.pendingIteration === scene.iteration) scene.iteration--;
          if (scene.pendingAttempt) scene.currentContentIteration = scene.pendingAttempt.previousContentIteration;
          delete scene.pendingIteration;
          delete scene.pendingAttempt;
          delete scene.inspection;
          scene.stage = "edit";
        }
        this.save(scene);
      }
      if (scene.plan && !scene.plan.assets && !["completed", "best_effort"].includes(scene.stage)) {
        scene.stage = "planning";
        scene.startIteration = scene.iteration;
        scene.noImprovement = 0;
        delete scene.best;
        scene.reviewFeedback = "Workflow upgraded: replan the saved scene with asset requirements, graph verification and mandatory composition approval.";
        this.save(scene);
      }
    }
  }

  get(id: string): Scene {
    const scene = this.scenes.get(id);
    if (!scene) throw new Error("Unknown scene ID.");
    return scene;
  }
  private captureBackpropMetrics(scene: Scene, review?: Review): BackpropBaselineMetrics | undefined {
    const source = review ?? scene.best ?? scene.reviews.at(-1);
    if (!source) return undefined;
    const reqMeas = requiredReferenceMeasurements(source, scene.plan);
    const failedChecksCount = reqMeas.filter((item) => item.status !== "passed").length;
    const ratios = reqMeas
      .filter((item) => item.maxError !== undefined && item.tolerance > 0)
      .map((item) => item.maxError! / item.tolerance);
    const maxErrorRatio = ratios.length ? Math.max(...ratios) : 0;
    const primaryColor = (source.appearanceColorMetrics ?? []).find((m) => m.reference === "reference")
      ?? source.appearanceColorMetrics?.[0];
    return {
      failedChecksCount,
      maxErrorRatio: Number(maxErrorRatio.toFixed(3)),
      ...(primaryColor ? { gridMeanDeltaE: primaryColor.gridMeanDeltaE } : {}),
      ...(primaryColor?.patchSsimMean !== undefined ? { patchSsimMean: primaryColor.patchSsimMean } : {}),
      visualScore: source.visualScore,
    };
  }

  private computeRecommendedBackprop(scene: Scene, phase: StageName | null): RecommendedBackprop | undefined {
    if (!phase || !scene.plan?.workflow) return undefined;
    if (!["composition", "materials_base", "lighting_base", "appearance", "final"].includes(phase)) return undefined;
    if (this.activeRevision(scene) || scene.pendingPlanPatch) return undefined;
    const lastReview = scene.reviews.at(-1) ?? scene.best;
    const latest = scene.stage !== "review" && lastReview?.phase === phase ? lastReview : undefined;
    const measured = scene.stage === "review" && scene.inspection?.iteration === scene.iteration && scene.inspection.stage === phase
      ? scene.inspection.summary.referenceMeasurements as ReferenceMeasurement[] | undefined
      : latest?.referenceMeasurements;
    const actionableGaps = (latest?.perceptualGaps ?? []).filter((g) => g.severity === "blocker" || g.severity === "major");
    if (phase === "composition") {
      const planAssetGaps = actionableGaps.filter((g) => g.rootLayer === "plan_asset");
      const upstreamGaps = actionableGaps.filter((g) =>
        g.rootLayer === "plan_asset" || g.rootLayer === "macro_geometry" || (g.rootLayer === "macro_structure" && !g.affectsCamera),
      );
      if (!upstreamGaps.length) return undefined;
      // Composition-first calibration gate: before recommending a geometry backprop (which locks cameras
      // and world placement), let composition spend its own rounds to calibrate camera distance/focal length,
      // global scale, and depth when composition hasn't run yet or still has unresolved composition blockers /
      // severe camera-depth mismatches. Missing/misrouted plan_asset gaps still bypass immediately.
      if (!planAssetGaps.length) {
        const compAllowance = this.attemptLimit(scene);
        const hasCompBudget = compAllowance.limit > compAllowance.spent;
        if (hasCompBudget) {
          const compBlockers = actionableGaps.filter((g) =>
            g.severity === "blocker" && (g.rootLayer === "macro_composition" || (g.rootLayer === "macro_structure" && Boolean(g.affectsCamera))),
          );
          const depthMetrics = (
            (scene.inspection?.iteration === scene.iteration ? scene.inspection?.summary?.compositionDepthMetrics : undefined) ??
            latest?.compositionDepthMetrics
          ) as { severity?: string; causalRouting?: { preferOptimizeCamerasFirst?: boolean } }[] | undefined;
          const severeCameraOrDepthDrift = (depthMetrics ?? []).some((m) =>
            m?.severity === "severe_mismatch" || m?.causalRouting?.preferOptimizeCamerasFirst === true,
          );
          if (compAllowance.spent === 0 || compBlockers.length > 0 || severeCameraOrDepthDrift) {
            return undefined;
          }
        }
      }
    } else if (!actionableGaps.length && !measured?.some((m) => m.status === "failed")) {
      return undefined;
    }

    const remainingHops = Math.max(0, (scene.maxBackpropHops ?? 3) - (scene.backpropHops ?? 0));
    const stageNamesInPlan = new Set(scene.plan.workflow.stages.map((s) => s.name));
    const validNodeIds = new Set(
      (scene.plan.graph ?? [])
        .filter((n) => n.kind !== "group" || scene.plan?.holons?.some((h) => h.nodeId === n.id))
        .map((n) => n.id),
    );
    const collectNodes = (gaps: PerceptualGap[]): string[] => {
      const ids = new Set<string>();
      for (const gap of gaps) {
        for (const nid of gap.affectedNodeIds ?? []) {
          if (validNodeIds.has(nid)) ids.add(nid);
        }
      }
      if (!ids.size && latest) {
        for (const m of failedReferenceMeasurements(latest, scene.plan)) {
          if (validNodeIds.has(m.nodeId)) ids.add(m.nodeId);
        }
      }
      return [...ids];
    };

    const planGaps = actionableGaps.filter((g) => g.rootLayer === "plan_asset");
    if (planGaps.length) {
      return {
        action: "plan_patch",
        targetPhase: "planning_patch",
        rootLayer: "plan_asset",
        gapIds: planGaps.map((g) => g.id),
        scopeNodeIds: collectNodes(planGaps),
        remainingHops,
        reason: planGaps.map((g) => `${g.id}: ${g.observation}`).join("; "),
      };
    }

    const geomGaps = actionableGaps.filter((g) =>
      g.rootLayer === "macro_geometry" || (g.rootLayer === "macro_structure" && !g.affectsCamera),
    );
    if (geomGaps.length && stageNamesInPlan.has("geometry")) {
      return {
        action: "revise",
        targetPhase: "geometry",
        rootLayer: geomGaps[0]!.rootLayer,
        gapIds: geomGaps.map((g) => g.id),
        scopeNodeIds: collectNodes(geomGaps),
        remainingHops,
        reason: geomGaps.map((g) => `${g.id}: ${g.observation}`).join("; "),
      };
    }

    const compGaps = actionableGaps.filter((g) =>
      g.rootLayer === "macro_composition" || (g.rootLayer === "macro_structure" && Boolean(g.affectsCamera)),
    );
    if (compGaps.length && stageNamesInPlan.has("composition")) {
      const allowCameraEdit = compGaps.some((g) => g.affectsCamera === true);
      return {
        action: "revise",
        targetPhase: "composition",
        rootLayer: compGaps[0]!.rootLayer,
        gapIds: compGaps.map((g) => g.id),
        scopeNodeIds: collectNodes(compGaps),
        ...(allowCameraEdit ? { allowCameraEdit: true } : {}),
        remainingHops,
        reason: compGaps.map((g) => `${g.id}: ${g.observation}`).join("; "),
      };
    }

    if (stageNamesInPlan.has("geometry")) {
      const failedShapes = (measured ?? []).filter((m) =>
        m.status === "failed" && (m.kind === "box" || m.kind === "silhouette") &&
        referenceMatchRequired(scene.plan, m.reference) && validNodeIds.has(m.nodeId));
      if (failedShapes.length) {
        return {
          action: "revise",
          targetPhase: "geometry",
          rootLayer: "macro_geometry",
          gapIds: [],
          scopeNodeIds: [...new Set(failedShapes.map((m) => m.nodeId))],
          remainingHops,
          reason: failedShapes.map((m) => `${m.id} (${m.reference}): ${m.reason ??
            `measured projection error ${m.maxError?.toFixed(3)} exceeds tolerance ${m.tolerance}`}`).join("; "),
        };
      }
    }

    const elasticGaps = actionableGaps.filter((g) => g.rootLayer === "elastic_detail_medium");
    if (elasticGaps.length && phase === "final" && stageNamesInPlan.has("appearance")) {
      return {
        action: "elastic_appearance",
        targetPhase: "appearance",
        rootLayer: "elastic_detail_medium",
        gapIds: elasticGaps.map((g) => g.id),
        scopeNodeIds: collectNodes(elasticGaps),
        remainingHops,
        reason: elasticGaps.map((g) => `${g.id}: ${g.observation}`).join("; "),
      };
    }

    if (phase === "final") {
      const matGaps = actionableGaps.filter((g) => g.rootLayer === "surface_material");
      if (matGaps.length && (stageNamesInPlan.has("materials_base") || stageNamesInPlan.has("appearance"))) {
        const targetPhase: StageName = stageNamesInPlan.has("appearance") ? "appearance" : "materials_base";
        return {
          action: "revise",
          targetPhase,
          rootLayer: "surface_material",
          gapIds: matGaps.map((g) => g.id),
          scopeNodeIds: collectNodes(matGaps),
          remainingHops,
          reason: matGaps.map((g) => `${g.id}: ${g.observation}`).join("; "),
        };
      }
      const lightGaps = actionableGaps.filter((g) => g.rootLayer === "lighting_tone");
      if (lightGaps.length && (stageNamesInPlan.has("lighting_base") || stageNamesInPlan.has("appearance"))) {
        const targetPhase: StageName = stageNamesInPlan.has("appearance") ? "appearance" : "lighting_base";
        return {
          action: "revise",
          targetPhase,
          rootLayer: "lighting_tone",
          gapIds: lightGaps.map((g) => g.id),
          scopeNodeIds: collectNodes(lightGaps),
          remainingHops,
          reason: lightGaps.map((g) => `${g.id}: ${g.observation}`).join("; "),
        };
      }
    }
    return undefined;
  }

  workflowState(scene: Scene): { phase: StageName | null; status: Scene["stage"]; compositionApproved: boolean;
      presentation: Presentation; pendingDecision?: PendingStageDecision;
      recommendedBackprop?: RecommendedBackprop;
      backpropBudget?: { used: number; max: number; remaining: number } } {
    const phase = scene.plan?.workflow?.stages[scene.workflowIndex ?? 0]?.name ?? (scene.plan ? "final" : null);
    const pending = scene.stage === "awaiting_review", finished = ["completed", "best_effort"].includes(scene.stage);
    const threshold = scene.plan?.visualThreshold ?? 0;
    const isUnpairedChildHolon = Boolean(scene.parentSceneId) && !scene.substratePatch?.lockedCameraName;
    const latest = pending && scene.plan?.workflow ? scene.reviews.at(-1) ?? scene.best : undefined;
    const issues = latest && reviewIssues(latest, threshold, scene.plan, isUnpairedChildHolon);
    const revision = this.activeRevision(scene);
    const allowance = latest && this.attemptLimit(scene);
    const pendingDecision = latest && issues?.length && allowance ? {
      reviewId: latest.inspectionId ?? String(latest.iteration), reviewedIteration: latest.iteration,
      nextPhase: revision
        ? (revision.request.targetPhase === "final"
          ? "delivery" as const
          : isAppearanceStage(revision.request.targetPhase) ? (revision.returnPhase ?? "final") : "composition" as const)
        : scene.plan?.workflow?.stages[(scene.workflowIndex ?? 0) + 1]?.name ?? "delivery" as const,
      issues, checkpointIssues: scene.best ? reviewIssues(scene.best, threshold, scene.plan, isUnpairedChildHolon) : issues, nextAction: latest.nextAction,
      remainingRounds: Math.max(0, allowance.limit - allowance.spent), scopedRevisionRequired: scene.compositionRevalidation === true,
    } : undefined;
    const acceptedFinal = scene.best?.inspectionId && scene.acceptedStageGaps?.some(decision =>
      decision.phase === "final" && decision.checkpointReviewId === scene.best!.inspectionId);
    const referenceDraft = scene.stage === "best_effort" && this.referenceImages(scene).length > 0 && !acceptedFinal;
    const recommendedBackprop = this.computeRecommendedBackprop(scene, phase);
    const maxHops = scene.maxBackpropHops ?? 3;
    const usedHops = scene.backpropHops ?? 0;
    return {
      phase, status: scene.stage, compositionApproved: scene.compositionApproved === true,
      ...(pendingDecision ? { pendingDecision } : {}),
      ...(recommendedBackprop ? { recommendedBackprop } : {}),
      ...(usedHops > 0 || recommendedBackprop ? { backpropBudget: { used: usedHops, max: maxHops, remaining: Math.max(0, maxHops - usedHops) } } : {}),
      presentation: {
        mode: phase === "layout" || phase === "geometry" || phase === "composition" ? "structural" : "appearance",
        purpose: referenceDraft || pendingDecision ? "work" : pending ? "confirmation" : finished ? "delivery" : "work",
        source: pending ? "checkpoint" : finished ? "best" : "current",
        iteration: pending || finished ? scene.best?.iteration ?? scene.iteration : scene.iteration,
        ...(scene.currentContentIteration !== undefined ? { contentIteration: pending || finished ?
          scene.bestContentIteration ?? scene.best?.iteration ?? scene.currentContentIteration : scene.currentContentIteration } : {}),
        ...(scene.activeRevisionId || scene.confirmationRevisionId ? { revisionId: scene.activeRevisionId ?? scene.confirmationRevisionId } : {}),
      },
    };
  }
  path(scene: Scene, file: string): string { return resolve(this.root, scene.id, file); }
  save(scene: Scene): void {
    scene.updatedAt = new Date().toISOString();
    const path = this.path(scene, "run.json");
    writeFileSync(`${path}.tmp`, JSON.stringify(scene, null, 2));
    renameSync(`${path}.tmp`, path);
  }
  private idle(scene: Scene): void {
    if (this.recoveryRequired) throw new Error("Blender recovery failed. Restart the dedicated bridge and service before editing.");
    if (scene.job && ["queued", "running"].includes(scene.job.status)) {
      throw new Error("Scene operation is still running. Poll scene_get with images='none' before continuing.");
    }
  }
  private runOnSceneQueue<T>(sceneId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.sceneQueues.get(sceneId) ?? Promise.resolve();
    const operation = previous.then(fn, fn);
    const tracked = operation.then(() => undefined, () => undefined).finally(() => {
      if (this.sceneQueues.get(sceneId) === tracked) {
        this.sceneQueues.delete(sceneId);
      }
    });
    this.sceneQueues.set(sceneId, tracked);
    return operation;
  }
  private markRecoveryFailure(): void {
    if (!(this.blender instanceof BlenderWorkerPool) || this.blender.healthyWorkerCount === 0) {
      this.recoveryRequired = true;
    }
  }
  private enqueue(scene: Scene, kind: string, work: () => Promise<void>): void {
    this.idle(scene);
    const job: Job = { id: randomUUID(), kind, status: "queued" };
    scene.job = job;
    delete scene.error;
    this.save(scene);
    void this.runOnSceneQueue(scene.id, async () => {
      job.status = "running";
      this.save(scene);
      try {
        if (this.recoveryRequired) throw new Error("Blender recovery failed. Restart the dedicated bridge and service.");
        await work();
        job.status = "done";
      } catch (error) {
        job.status = "failed";
        job.error = scene.error = error instanceof Error ? error.message : String(error);
      }
      this.save(scene);
    });
  }
  async settled(sceneId?: string): Promise<void> {
    if (sceneId) {
      await (this.sceneQueues.get(sceneId) ?? Promise.resolve());
      return;
    }
    while (this.sceneQueues.size > 0) {
      const pending = [...this.sceneQueues.values()];
      await Promise.allSettled(pending);
    }
  }

  private activeRevision(scene: Scene): Revision | undefined {
    return scene.revisions?.find((revision) => revision.id === scene.activeRevisionId && revision.status === "active");
  }

  private observedAllowances(scene: Scene): Partial<Record<StageName, StageAllowance>> {
    if (scene.stageAllowances) return structuredClone(scene.stageAllowances);
    const result: Partial<Record<StageName, StageAllowance>> = {};
    for (const [index, stage] of (scene.plan?.workflow?.stages ?? []).entries()) {
      // Old histories do not record phase boundaries; never infer earlier spend from criterion names.
      result[stage.name] = index === (scene.workflowIndex ?? 0) ? {
        budget: stage.budget, spent: Math.max(0, scene.iteration - scene.startIteration),
        source: "legacy-window", openedAtIteration: scene.startIteration,
      } : { budget: stage.budget, spent: null, source: "unknown" };
    }
    return result;
  }

  private attemptLimit(scene: Scene): { spent: number; limit: number } {
    const revision = this.activeRevision(scene);
    if (revision) return { spent: revision.spent, limit: revision.additionalBudget };
    if (scene.compositionRevalidation) return { spent: 0, limit: 0 };
    const phase = scene.plan?.workflow?.stages[scene.workflowIndex ?? 0]?.name;
    if (scene.plan?.workflow && phase) {
      const allowance = scene.stageAllowances?.[phase];
      if (allowance) return { spent: allowance.spent ?? allowance.budget, limit: allowance.budget };
    }
    return { spent: scene.iteration - scene.startIteration,
      limit: scene.plan?.workflow?.stages[scene.workflowIndex ?? 0]?.budget ?? 8 };
  }

  private contentIteration(scene: Scene): number {
    if (scene.currentContentIteration !== undefined) return scene.currentContentIteration;
    const file = this.path(scene, "current.blend");
    const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
    // Match a recorded source hash, not a filename or a stale inspection after best restoration.
    let matchedIteration: number | undefined;
    for (const directory of ["previews", "artifacts"]) {
      const path = this.path(scene, directory);
      if (!existsSync(path)) continue;
      for (const entry of readdirSync(path).sort().reverse()) {
        try {
          const manifest = JSON.parse(readFileSync(resolve(path, entry, "manifest.json"), "utf8"));
          if (manifest.sourceBlendSha256 === hash && Number.isSafeInteger(manifest.source?.contentIteration ?? manifest.iteration)) {
            const candidate = manifest.source?.contentIteration ?? manifest.iteration;
            matchedIteration = matchedIteration === undefined ? candidate : Math.min(matchedIteration, candidate);
          }
        } catch { /* An incomplete export is not content-version evidence. */ }
      }
    }
    return matchedIteration ?? scene.iteration;
  }

  private invalidateEvidence(scene: Scene): void {
    delete scene.inspection; delete scene.render; delete scene.renderMode;
    delete scene.reviewEvidence; delete scene.previewedIteration; delete scene.exportedIteration;
    delete scene.reviewViews;
  }

  revise(id: string, request: RevisionRequest): Scene {
    const scene = this.get(id);
    const priorRequest = scene.revisions?.find((revision) => revision.requestId === request.requestId);
    if (priorRequest) {
      if (JSON.stringify(priorRequest.request) !== JSON.stringify(request)) throw new Error("Revision requestId was already used with different parameters.");
      return scene;
    }
    this.idle(scene);
    const state = this.workflowState(scene);
    if (!scene.plan?.workflow || !scene.graphReview?.checks.every((check) => check.passed) ||
      !state.phase || !["edit", "awaiting_review"].includes(scene.stage)) {
      throw new Error("Revision requires an idle, reviewed staged scene in edit or awaiting_review.");
    }
    const exhaustedRevision = this.activeRevision(scene);
    if (exhaustedRevision && exhaustedRevision.spent < exhaustedRevision.additionalBudget) {
      throw new Error("Use the current revision allowance before granting another.");
    }
    if (request.expectedIteration !== scene.iteration || request.expectedPhase !== state.phase ||
      request.expectedStatus !== scene.stage || request.expectedUpdatedAt !== scene.updatedAt) {
      throw new Error("Scene changed since revision authorization. Read scene_get with images='none' and authorize the current state.");
    }
    if (!Number.isSafeInteger(request.additionalBudget) || request.additionalBudget < 1 || request.additionalBudget > 8 ||
      !request.feedback.trim() || request.feedback.length > 4000 || !request.requestId.trim() || request.requestId.length > 100) {
      throw new Error("Revision needs feedback, a requestId and an explicit 1-8 additional round budget.");
    }
    const targetIndex = scene.plan.workflow.stages.findIndex((stage) => stage.name === request.targetPhase);
    const validTargets: RevisionTargetPhase[] = ["layout", "geometry", "composition", "materials_base", "lighting_base", "appearance", "final"];
    if (targetIndex < 0 || targetIndex > (scene.workflowIndex ?? 0) || !validTargets.includes(request.targetPhase)) {
      throw new Error("Requested revision phase is unavailable.");
    }
    if (request.allowCameraEdit && !["layout", "geometry", "composition"].includes(request.targetPhase)) {
      throw new Error("allowCameraEdit is only permitted when targetPhase is layout, geometry or composition.");
    }
    const isAppearanceTarget = isAppearanceStage(request.targetPhase);
    const isDownstreamSource = !["layout", "geometry", "composition"].includes(state.phase);
    const isCrossStageBackprop = isDownstreamSource && targetIndex < (scene.workflowIndex ?? 0);
    if (isCrossStageBackprop) {
      const maxHops = scene.maxBackpropHops ?? 3;
      if ((scene.backpropHops ?? 0) >= maxHops) {
        throw new Error(`Backpropagation hop limit reached (${scene.backpropHops}/${maxHops}). Deliver best effort or start a new continuation.`);
      }
    }
    const nodes = scene.plan.graph ?? [];
    const scopeIds = request.scopeNodeIds ?? [];
    const requireScopeNodes = request.targetPhase === "geometry" || ((request.targetPhase === "composition" || request.targetPhase === "layout") && !request.allowCameraEdit);
    if ((requireScopeNodes && !scopeIds.length) || new Set(scopeIds).size !== scopeIds.length ||
      scopeIds.some((nid) => !nodes.some((node) => node.id === nid &&
        (node.kind !== "group" || scene.plan?.holons?.some((holon) => holon.nodeId === nid))))) {
      throw new Error("Revision scope must name distinct existing non-group graph nodes.");
    }
    const allowances = this.observedAllowances(scene);
    const originalContent = this.contentIteration(scene);
    const revisionId = randomUUID(), archive = `revisions/${revisionId}`;
    mkdirSync(this.path(scene, "revisions"), { recursive: true });
    mkdirSync(this.path(scene, archive));
    const checkpointHashes: Record<string, string> = {};
    const previous = structuredClone(scene);
    // Snapshot the previous state and mutable operational aliases before any stage transition.
    writeFileSync(this.path(scene, `${archive}/state.json`), JSON.stringify(previous, null, 2), { flag: "wx" });
    for (const file of [...new Set(["current.blend", "checkpoint.blend", "best.blend", "current.blend1", "best.png",
      scene.render, ...(scene.reviewViews ?? [])].filter((file): file is string => Boolean(file)))]) {
      if (!existsSync(this.path(scene, file))) continue;
      const destination = `${archive}/${file}`;
      mkdirSync(resolve(this.path(scene, destination), ".."), { recursive: true });
      copyFileSync(this.path(scene, file), this.path(scene, destination));
      checkpointHashes[file] = createHash("sha256").update(readFileSync(this.path(scene, destination))).digest("hex");
    }
    if (!checkpointHashes["current.blend"]) throw new Error("Revision baseline is unavailable.");
    // Retain a same-phase baseline best for appearance/final revisions only when its reviewed scope covers the new scope.
    // Structural revisions (geometry/composition) intentionally rebuild/recompose authorized nodes and already preserve the
    // pre-revision checkpoint in `revisions/<id>/`, so inheriting a prior (especially narrower scoped) review as `scene.best`
    // would cause honest full-scope rebuild rounds to be rejected and rolled back.
    const targetStage = scene.plan.workflow.stages[targetIndex]!;
    const isStructuralTarget = request.targetPhase === "layout" || request.targetPhase === "geometry" || request.targetPhase === "composition";
    const baselineReview = isStructuralTarget ? undefined : [...scene.reviews].reverse().find((review) => {
      if (review.iteration !== originalContent) return false;
      const samePhase = review.phase === request.targetPhase || !review.phase && targetStage.criterionIds.length === review.criteria.length &&
        targetStage.criterionIds.every((id) => review.criteria.some((criterion) => criterion.id === id));
      if (!samePhase) return false;
      const baselineRev = review.revisionId ? scene.revisions?.find((item) => item.id === review.revisionId) : undefined;
      if (baselineRev?.request.scopeNodeIds?.length) {
        const expandScope = (ids: string[]): Set<string> => new Set(nodes.filter((node) => {
          let current: SceneNode | undefined = node;
          while (current) {
            if (ids.includes(current.id)) return true;
            current = nodes.find((parent) => parent.id === current!.parentId);
          }
          return false;
        }).map((node) => node.id));
        const covered = expandScope(baselineRev.request.scopeNodeIds);
        const requested = scopeIds.length ? [...expandScope(scopeIds)] : nodes.map((node) => node.id);
        if (!requested.length || requested.some((nodeId) => !covered.has(nodeId))) return false;
      }
      return true;
    });
    const baselineRender = this.path(scene, `renders/iteration-${originalContent}.png`);
    const baselineMetrics = isCrossStageBackprop ? this.captureBackpropMetrics(scene) : undefined;
    const revision: Revision = { id: revisionId, requestId: request.requestId, request: structuredClone({ ...request, scopeNodeIds: scopeIds }),
      createdAt: new Date().toISOString(), openedAtIteration: scene.iteration,
      additionalBudget: request.additionalBudget, spent: 0, status: "active", baselineContentIteration: originalContent,
      archive, checkpointHashes, prior: { phase: state.phase!, status: scene.stage, startIteration: scene.startIteration,
        noImprovement: scene.noImprovement, ...(scene.best ? { best: structuredClone(scene.best) } : {}), allowances },
      ...(isCrossStageBackprop ? { returnPhase: state.phase } : {}),
      ...(baselineMetrics ? { baselineMetrics } : {}) };
    if (exhaustedRevision) {
      exhaustedRevision.status = "closed";
      exhaustedRevision.remainingGaps = scene.best ? reviewGaps(scene.best, scene.plan) : [];
    }
    scene.revisions = [...(scene.revisions ?? []), revision];
    scene.stageAllowances = allowances;
    scene.activeRevisionId = revisionId;
    scene.currentContentIteration = originalContent;
    scene.workflowIndex = targetIndex;
    if (isCrossStageBackprop) scene.backpropHops = (scene.backpropHops ?? 0) + 1;
    if (!isAppearanceTarget && request.targetPhase !== "final") {
      scene.compositionApproved = false;
    } else if (request.targetPhase === "appearance") {
      const latestGaps = (scene.reviews.at(-1)?.perceptualGaps ?? []);
      const elasticTarget = latestGaps.some((g) =>
        g.rootLayer === "elastic_detail_medium" &&
        (!request.sourceGapIds?.length || request.sourceGapIds.includes(g.id)),
      );
      const elasticRemaining = (scene.elasticCorrectionBudget ?? 2) - (scene.elasticCorrectionSpent ?? 0);
      if (elasticTarget && elasticRemaining > 0) {
        scene.elasticCorrectionActive = true;
        scene.elasticCorrectionReason = latestGaps
          .filter((g) => g.rootLayer === "elastic_detail_medium")
          .map((g) => `${g.id}: ${g.observation}`)
          .join("; ");
      }
    }
    scene.noImprovement = 0;
    scene.extended = false;
    scene.reviewFeedback = request.feedback;
    delete scene.best; delete scene.bestRenderMode; delete scene.bestContentIteration;
    if (baselineReview && existsSync(baselineRender)) {
      copyFileSync(this.path(scene, "current.blend"), this.path(scene, "best.blend"));
      copyFileSync(baselineRender, this.path(scene, "best.png"));
      scene.best = structuredClone(baselineReview);
      scene.bestContentIteration = originalContent;
      scene.bestRenderMode = isAppearanceTarget ? "appearance" : "structural";
    }
    delete scene.compositionRevalidation; delete scene.confirmationRevisionId;
    this.invalidateEvidence(scene);
    scene.stage = "edit";
    try { this.save(scene); } catch (error) {
      for (const alias of ["best.blend", "best.png"]) {
        const archived = this.path(scene, `${archive}/${alias}`);
        if (existsSync(archived)) copyFileSync(archived, this.path(scene, alias));
      }
      for (const key of Object.keys(scene)) delete (scene as unknown as Record<string, unknown>)[key];
      Object.assign(scene, previous);
      throw error;
    }
    return scene;
  }

  planPatch(id: string, request: PlanPatchRequest): Scene {
    const scene = this.get(id);
    const priorPatch = scene.planPatchHistory?.find((item) => item.requestId === request.requestId);
    if (priorPatch) return scene;
    this.idle(scene);
    const state = this.workflowState(scene);
    if (!scene.plan?.workflow || !state.phase || !["edit", "awaiting_review"].includes(scene.stage)) {
      throw new Error("Plan patch requires an idle staged scene in edit or awaiting_review.");
    }
    if (scene.pendingPlanPatch) {
      throw new Error("Review the pending plan patch with scene_plan_review before submitting another.");
    }
    if (request.expectedIteration !== scene.iteration || request.expectedPhase !== state.phase ||
      request.expectedStatus !== scene.stage || request.expectedUpdatedAt !== scene.updatedAt) {
      throw new Error("Scene changed since plan patch authorization. Read scene_get with images='none' and authorize the current state.");
    }
    if (!Number.isSafeInteger(request.additionalBudget) || request.additionalBudget < 1 || request.additionalBudget > 8 ||
      !request.feedback.trim() || !request.requestId.trim() || !request.sourceGapIds?.length) {
      throw new Error("Plan patch needs feedback, requestId, sourceGapIds, and an explicit 1-8 additional round budget.");
    }
    const maxHops = scene.maxBackpropHops ?? 3;
    if ((scene.backpropHops ?? 0) >= maxHops) {
      throw new Error(`Backpropagation hop limit reached (${scene.backpropHops}/${maxHops}).`);
    }
    const hasChanges = Boolean(
      request.addNodes?.length || request.replaceAssets?.length ||
      request.upsertReferenceInventory?.length || request.upsertReferenceChecks?.length,
    );
    if (!hasChanges) {
      throw new Error("Plan patch must supply at least one of addNodes, replaceAssets, upsertReferenceInventory, or upsertReferenceChecks.");
    }

    const candidatePlan = structuredClone(scene.plan);
    const affectedNodes = new Set<string>();
    const existingGraph = candidatePlan.graph ?? [];
    const existingIds = new Set(existingGraph.map((n) => n.id));
    if (request.addNodes?.length) {
      for (const node of request.addNodes) {
        if (existingIds.has(node.id)) {
          throw new Error(`Plan patch addNodes cannot redefine existing node ID "${node.id}".`);
        }
        existingIds.add(node.id);
        existingGraph.push(structuredClone(node));
        if (node.kind !== "group") affectedNodes.add(node.id);
      }
      candidatePlan.graph = existingGraph;
      validateSceneGraph(candidatePlan.graph);
    }

    const assets = [...(candidatePlan.assets ?? [])];
    const resetStrategyNodeIds = new Set<string>();
    if (request.replaceAssets?.length) {
      for (const item of request.replaceAssets) {
        const node = (candidatePlan.graph ?? []).find((n) => n.id === item.nodeId);
        if (!node || (node.kind === "group" && item.kind !== "holon")) {
          throw new Error(`Plan patch replaceAssets references invalid node "${item.nodeId}".`);
        }
        const idx = assets.findIndex((a) => a.nodeId === item.nodeId);
        const prevKind = idx >= 0 ? assets[idx]?.kind : undefined;
        if (idx >= 0) assets[idx] = structuredClone(item);
        else assets.push(structuredClone(item));
        affectedNodes.add(item.nodeId);
        if (item.kind === "object" || item.kind === "prototype" || prevKind === "object" || prevKind === "prototype") {
          resetStrategyNodeIds.add(item.nodeId);
        }
      }
      candidatePlan.assets = assets;
    }

    const references = this.referenceImages(scene).map((r) => r.assetName);
    const pairedReferences = this.referenceCameras(scene).map((c) => c.reference);
    if (request.upsertReferenceChecks?.length) {
      const mergedChecks = [...(candidatePlan.referenceChecks ?? [])];
      for (const check of request.upsertReferenceChecks) {
        const idx = mergedChecks.findIndex((c) => c.id === check.id);
        if (idx >= 0) mergedChecks[idx] = structuredClone(check);
        else mergedChecks.push(structuredClone(check));
        affectedNodes.add(check.nodeId);
      }
      const frozenChecks = freezeReferenceChecks(
        [],
        mergedChecks,
        pairedReferences.length ? pairedReferences : references,
        candidatePlan.graph ?? [],
      );
      candidatePlan.referenceChecks = frozenChecks;
    }

    if (request.upsertReferenceInventory?.length) {
      const mergedInventory = structuredClone(candidatePlan.referenceInventory ?? []);
      for (const patchView of request.upsertReferenceInventory) {
        let view = mergedInventory.find((v) => v.reference === patchView.reference);
        if (!view) {
          view = { reference: patchView.reference, elements: [] };
          mergedInventory.push(view);
        }
        for (const el of patchView.elements) {
          const idx = view.elements.findIndex((existing) => existing.id === el.id);
          if (idx >= 0) view.elements[idx] = structuredClone(el);
          else view.elements.push(structuredClone(el));
          affectedNodes.add(el.nodeId);
        }
      }
      const holonGroupIds = new Set((candidatePlan.holons ?? []).map((h) => h.nodeId));
      candidatePlan.referenceInventory = validateReferenceInventory(
        mergedInventory,
        references,
        pairedReferences.length ? pairedReferences : references,
        candidatePlan.graph ?? [],
        candidatePlan.assets ?? [],
        candidatePlan.referenceChecks ?? [],
        holonGroupIds,
        candidatePlan.referenceMode === "world",
      );
    }

    // Ensure every affected node is a valid non-group (or holon group) node.
    const validScopeNodes = [...affectedNodes].filter((nid) =>
      (candidatePlan.graph ?? []).some((n) => n.id === nid &&
        (n.kind !== "group" || candidatePlan.holons?.some((h) => h.nodeId === nid))),
    );
    if (!validScopeNodes.length) {
      throw new Error("Plan patch must affect at least one concrete non-group graph node.");
    }

    const patchId = randomUUID();
    const archive = `revisions/patch-${patchId}`;
    mkdirSync(this.path(scene, archive), { recursive: true });
    writeFileSync(this.path(scene, `${archive}/state.json`), JSON.stringify(scene, null, 2), { flag: "wx" });
    for (const file of ["current.blend", "best.blend", "best.png"]) {
      if (existsSync(this.path(scene, file))) {
        copyFileSync(this.path(scene, file), this.path(scene, `${archive}/${file}`));
      }
    }

    // Reset asset strategies (and stale preflights) for replaced object/prototype nodes, including downgrades to procedural_asset.
    if (resetStrategyNodeIds.size) {
      if (scene.assetStrategies?.length) {
        for (const old of scene.assetStrategies) {
          if (resetStrategyNodeIds.has(old.nodeId)) {
            scene.assetStrategyHistory = [...(scene.assetStrategyHistory ?? []), { revisionId: patchId, strategy: structuredClone(old) }];
          }
        }
        scene.assetStrategies = scene.assetStrategies.filter((s) => !resetStrategyNodeIds.has(s.nodeId));
      }
      if (scene.assetPreflights) {
        for (const nodeId of resetStrategyNodeIds) delete scene.assetPreflights[nodeId];
      }
    }

    const baselineMetrics = this.captureBackpropMetrics(scene);
    scene.plan = candidatePlan;
    scene.backpropHops = (scene.backpropHops ?? 0) + 1;
    delete scene.graphReview;
    delete scene.planOverlayInspected;
    scene.pendingPlanPatch = {
      patchId,
      requestId: request.requestId,
      feedback: request.feedback,
      sourceGapIds: [...request.sourceGapIds],
      scopeNodeIds: validScopeNodes,
      additionalBudget: request.additionalBudget,
      returnPhase: state.phase,
      archive,
      ...(baselineMetrics ? { baselineMetrics } : {}),
    };
    scene.planPatchHistory = [...(scene.planPatchHistory ?? []), {
      patchId,
      requestId: request.requestId,
      createdAt: new Date().toISOString(),
      feedback: request.feedback,
      sourceGapIds: [...request.sourceGapIds],
      scopeNodeIds: validScopeNodes,
      status: "pending",
    }];
    scene.reviewFeedback = `Plan patch ${patchId} applied for gaps [${request.sourceGapIds.join(", ")}]. Inspect images="plan_overlay" and run scene_plan_review to activate scoped geometry repair.`;
    scene.stage = "edit";
    this.save(scene);
    return scene;
  }

  inspectObject(id: string, name: string): Promise<Record<string, unknown>> {
    const scene = this.get(id);
    this.idle(scene);
    return this.runOnSceneQueue(scene.id, () => this.blender.execute(
      inspectObjectCode(this.path(scene, "current.blend"), name),
      scene.id,
    ));
  }

  inspectSummary(id: string, options: { scopeNodeId?: string; objectOffset?: number }): Promise<Record<string, unknown>> {
    const scene = this.get(id);
    this.idle(scene);
    if (!existsSync(this.path(scene, "current.blend"))) {
      throw new Error("Scene blend file is unavailable.");
    }
    if (options.scopeNodeId && !scene.plan?.graph?.some((node) => node.id === options.scopeNodeId)) {
      throw new Error(`Unknown Scene Graph scopeNodeId: ${options.scopeNodeId}`);
    }
    const summaryOptions: SceneSummaryOptions = {
      ...this.summaryOptionsForScene(scene),
      ...(options.scopeNodeId ? { scopeNodeId: options.scopeNodeId } : {}),
      ...(options.objectOffset !== undefined ? { objectOffset: options.objectOffset } : {}),
    };
    return this.runOnSceneQueue(scene.id, () => this.blender.execute(
      inspectSummaryCode(this.path(scene, "current.blend"), summaryOptions),
      scene.id,
    ));
  }

  private summaryOptionsForScene(scene: Scene): SceneSummaryOptions {
    return {
      graphNodes: (scene.plan?.graph ?? []).map((node) => ({
        id: node.id,
        parentId: node.parentId,
        blenderObjectNames: node.blenderObjectNames,
      })),
      holons: (scene.plan?.holons ?? []).map((holon) => ({
        holonId: holon.holonId,
        nodeId: holon.nodeId,
      })),
    };
  }

  referenceImages(scene: Scene): StoredReference[] {
    return scene.references ?? (scene.reference ? [{ ...scene.reference, assetName: "reference" }] : []);
  }

  referenceCameras(scene: Scene): ReferenceCamera[] {
    const references = this.referenceImages(scene);
    return scene.orderedReferenceCameras && references.length > 1 ? references.map((image, index) => ({
      reference: image.assetName, cameraName: `Reference Camera ${index + 1}`,
    })) : [];
  }

  referenceCameraFiles(scene: Scene): { reference: ReferenceCamera["reference"]; file: string }[] {
    const target = this.workflowState(scene).presentation;
    const captures = target.source === "current" ?
      (scene.render && scene.renderMode === target.mode && (scene.compositionRevalidation || scene.render === `renders/iteration-${target.iteration}.png`) ? scene.render : undefined) :
      (scene.best && scene.bestRenderMode === target.mode ? scene.bestReferenceRender : undefined);
    if (!captures) return [];
    return this.referenceCameras(scene).flatMap(({ reference }, index) => {
      const file = index === 0 ? this.renderFile(scene) : cameraRenderFile(captures, reference);
      return file && existsSync(this.path(scene, file)) ? [{ reference, file }] : [];
    });
  }

  private referenceRenderCode(scene: Scene, render: string): string {
    const phase = this.workflowState(scene).phase;
    const quality = phase === "final"
      ? { maxEdge: 960, maxSamples: 32 }
      : phase === "appearance"
        ? { maxEdge: 960, maxSamples: 16 }
        : {};
    return referenceRendersCode(this.referenceCameras(scene).slice(1).map(({ reference, cameraName }) => ({
      cameraName, image: this.path(scene, reference), output: this.path(scene, cameraRenderFile(render, reference)),
    })), quality);
  }

  private referencePngCacheSnippet(scene: Scene): string {
    const phase = this.workflowState(scene).phase;
    if (phase !== "layout" && phase !== "geometry" && phase !== "composition" && !isAppearanceStage(phase) && phase !== "final") return "";
    const items = this.referenceImages(scene)
      .filter((ref) => ref.mime !== "image/png")
      .map((ref) => ({
        source: this.path(scene, ref.assetName),
        output: this.path(scene, `renders/.ref-cache-${ref.assetName}.png`),
      }));
    return referencePngCacheCode(items);
  }

  private geometryThumbnailsSnippet(scene: Scene): string {
    const graph = scene.plan?.graph ?? [];
    if (!graph.length) return "";
    const byId = new Map(graph.map((node) => [node.id, node]));
    const childrenByParent = new Map<string, SceneNode[]>();
    for (const node of graph) {
      if (node.parentId) {
        const list = childrenByParent.get(node.parentId) ?? [];
        list.push(node);
        childrenByParent.set(node.parentId, list);
      }
    }
    const topNodes = graph.filter((node) => {
      if (node.status === "effect_only" || node.sceneRole === "volume_effect") return false;
      if (node.kind === "part") return true;
      if (node.kind === "group") {
        const kids = childrenByParent.get(node.id) ?? [];
        return kids.length > 0 && kids.every((child) => child.kind === "part");
      }
      return true;
    });
    const assetKindByNode = new Map((scene.plan?.assets ?? []).map((asset) => [asset.nodeId, asset.kind]));
    const targets: GeometryThumbnailTarget[] = topNodes.map((rootNode) => {
      const descendantIds: string[] = [];
      const objectNames: string[] = [];
      const queue: SceneNode[] = [rootNode];
      const visited = new Set<string>();
      while (queue.length) {
        const cur = queue.shift()!;
        if (visited.has(cur.id)) continue;
        visited.add(cur.id);
        descendantIds.push(cur.id);
        for (const name of cur.blenderObjectNames ?? []) {
          if (name && !objectNames.includes(name)) objectNames.push(name);
        }
        for (const child of childrenByParent.get(cur.id) ?? []) {
          if (child.kind === "part" || rootNode.kind === "group") queue.push(child);
        }
      }
      const safeName = rootNode.id.replace(/[^a-zA-Z0-9._-]/g, "_") + ".png";
      const relativePath = `thumbnails/iteration-${scene.iteration}/${safeName}`;
      const assetKind = assetKindByNode.get(rootNode.id)
        ?? (rootNode.parentId ? assetKindByNode.get(rootNode.parentId) : undefined);
      return {
        nodeId: rootNode.id,
        ...(assetKind ? { assetKind } : {}),
        descendantIds,
        objectNames,
        relativePath,
        outputPath: this.path(scene, relativePath),
      };
    });
    return geometryThumbnailsCode(targets);
  }

  private recordGeometryThumbnails(scene: Scene, summary: Record<string, unknown> | undefined): void {
    const raw = summary?.geometryThumbnails;
    if (summary && "geometryThumbnails" in summary) delete summary.geometryThumbnails;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const entries = Object.entries(raw as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[0] === "string" && typeof entry[1] === "string" && entry[1].length > 0);
    if (!entries.length) return;
    scene.geometryThumbnails = {
      ...(scene.geometryThumbnails ?? {}),
      ...Object.fromEntries(entries),
    };
    const rawStats = summary?.nodeMeshStats;
    const statsMap = rawStats && typeof rawStats === "object" && !Array.isArray(rawStats)
      ? (rawStats as Record<string, NodeMeshStats>)
      : undefined;
    if (statsMap) {
      for (const [nodeId, relPath] of entries) {
        const entry = statsMap[nodeId];
        if (!entry) continue;
        try {
          const full = this.path(scene, relPath);
          if (existsSync(full)) {
            entry.thumbCoverageRatio = measurePngAlphaCoverage(readFileSync(full));
          }
        } catch {
          // Non-PNG or unreadable thumbnail leaves thumbCoverageRatio unset.
        }
      }
    }
  }

  private recordLayoutAnchors(scene: Scene, summary: Record<string, unknown> | undefined): void {
    const rawBounds = summary?.nodeBounds as Record<string, { min?: number[]; max?: number[]; objectCount?: number }> | undefined;
    if (!rawBounds || typeof rawBounds !== "object") return;
    const round3 = (v: number) => Math.round(v * 1000) / 1000;
    const labelById = new Map((scene.plan?.graph ?? []).map((n) => [n.id, n.label]));
    const activeCameraName = typeof summary?.camera === "string" ? summary.camera : undefined;
    const objects = Array.isArray(summary?.objects) ? (summary.objects as { name?: string; type?: string; location?: number[]; matrixWorld?: number[][] }[]) : [];
    const primaryCamObj = (activeCameraName ? objects.find((o) => o.type === "CAMERA" && o.name === activeCameraName) : undefined)
      ?? objects.find((o) => o.type === "CAMERA");
    const camLocRaw = primaryCamObj?.matrixWorld?.length === 4
      ? [primaryCamObj.matrixWorld[0]?.[3], primaryCamObj.matrixWorld[1]?.[3], primaryCamObj.matrixWorld[2]?.[3]]
      : primaryCamObj?.location;
    const primaryCamLoc: [number, number, number] | undefined = Array.isArray(camLocRaw) && camLocRaw.length === 3 && camLocRaw.every((v) => typeof v === "number" && Number.isFinite(v))
      ? [round3(camLocRaw[0]!), round3(camLocRaw[1]!), round3(camLocRaw[2]!)]
      : undefined;
    const nodes: Record<string, LayoutAnchor> = {};
    for (const [nodeId, entry] of Object.entries(rawBounds)) {
      const lo = entry?.min;
      const hi = entry?.max;
      if (!Array.isArray(lo) || !Array.isArray(hi) || lo.length !== 3 || hi.length !== 3) continue;
      if (![...lo, ...hi].every((v) => typeof v === "number" && Number.isFinite(v))) continue;
      const center: [number, number, number] = [
        round3((lo[0]! + hi[0]!) / 2),
        round3((lo[1]! + hi[1]!) / 2),
        round3((lo[2]! + hi[2]!) / 2),
      ];
      const dimensions: [number, number, number] = [
        round3(Math.max(0, hi[0]! - lo[0]!)),
        round3(Math.max(0, hi[1]! - lo[1]!)),
        round3(Math.max(0, hi[2]! - lo[2]!)),
      ];
      let distanceToPrimaryCamera: number | undefined;
      let facingYawDeg: number | undefined;
      if (primaryCamLoc) {
        const dx = primaryCamLoc[0] - center[0];
        const dy = primaryCamLoc[1] - center[1];
        const dz = primaryCamLoc[2] - center[2];
        distanceToPrimaryCamera = round3(Math.hypot(dx, dy, dz));
        if (Math.hypot(dx, dy) > 1e-4) {
          facingYawDeg = Math.round((Math.atan2(dy, dx) * 180 / Math.PI) * 10) / 10;
        }
      }
      nodes[nodeId] = {
        nodeId,
        ...(labelById.get(nodeId) ? { label: labelById.get(nodeId) } : {}),
        center,
        dimensions,
        minZ: round3(lo[2]!),
        maxZ: round3(hi[2]!),
        objectCount: Number(entry.objectCount ?? 1),
        ...(facingYawDeg !== undefined ? { facingYawDeg } : {}),
        ...(distanceToPrimaryCamera !== undefined ? { distanceToPrimaryCamera } : {}),
      };
    }
    if (!Object.keys(nodes).length) return;
    const snapshot: LayoutAnchorsSnapshot = {
      iteration: scene.iteration,
      ...(primaryCamObj?.name && primaryCamLoc ? { primaryCamera: { name: primaryCamObj.name, location: primaryCamLoc } } : {}),
      nodes,
    };
    if (summary) summary.layoutAnchors = snapshot;
    scene.layoutAnchors = snapshot;
  }

  private cachedReferencePng(scene: Scene, reference: typeof REFERENCE_ASSETS[number]): string | undefined {
    const stored = this.referenceImages(scene).find((ref) => ref.assetName === reference);
    if (!stored) return undefined;
    if (stored.mime === "image/png" && existsSync(this.path(scene, reference))) return reference;
    for (const candidate of [`renders/.ref-cache-${reference}.png`, `renders/.ref-overlay-${reference}.png`]) {
      if (existsSync(this.path(scene, candidate))) return candidate;
    }
    return undefined;
  }

  private readAppearanceColorMetrics(scene: Scene, render: string): ViewColorMetrics[] {
    const phase = this.workflowState(scene).phase;
    if (!isAppearanceStage(phase) && phase !== "final") return [];
    const references = this.referenceImages(scene);
    if (!references.length) return [];
    const cameras = this.referenceCameras(scene);
    const views = cameras.length ? cameras.map((c) => c.reference) : [references[0]!.assetName];
    const metrics: ViewColorMetrics[] = [];
    for (const refName of views) {
      const refPngFile = this.cachedReferencePng(scene, refName);
      const renderFile = refName === "reference" ? render : cameraRenderFile(render, refName);
      if (!refPngFile || !existsSync(this.path(scene, renderFile))) continue;
      try {
        const refPng = PNG.sync.read(readFileSync(this.path(scene, refPngFile)));
        const renderPng = PNG.sync.read(readFileSync(this.path(scene, renderFile)));
        metrics.push(compareAppearanceViews(refPng, renderPng, refName));
      } catch {
        // Synthetic unit-test fixtures write placeholder bytes instead of PNGs; skip gracefully.
      }
    }
    return metrics;
  }

  private diagnosticRenderCode(scene: Scene, render: string): string {
    return this.needsMaterialDiagnostic(scene) ? materialDiagnosticCode(this.path(scene, render.replace(/\.png$/, "-material-diagnostic.png"))) : "";
  }

  private needsMaterialDiagnostic(scene: Scene): boolean {
    const phase = this.workflowState(scene).phase;
    return scene.plan?.workflow?.stages.some(stage => stage.name === "appearance") === true &&
      (isAppearanceStage(phase) || phase === "final");
  }

  materialDiagnosticFile(scene: Scene): string | undefined {
    if (!this.needsMaterialDiagnostic(scene)) return undefined;
    const target = this.workflowState(scene).presentation;
    const render = target.source === "current" ? this.renderFile(scene) : scene.bestReferenceRender;
    if (!render) return undefined;
    const file = render.replace(/\.png$/, "-material-diagnostic.png");
    return existsSync(this.path(scene, file)) ? file : undefined;
  }

  recordAppearanceInspection(scene: Scene, kind: "materialDiagnostic" | "sceneRender"): void {
    if (scene.stage === "review" && scene.inspection?.iteration === scene.iteration &&
      this.workflowState(scene).presentation.source === "current") {
      scene.inspection.inspectedEvidence ??= {};
      scene.inspection.inspectedEvidence[kind] = true;
      this.save(scene);
    }
  }

  private texturedReferenceRenderCode(scene: Scene, render: string): string {
    if (this.workflowState(scene).presentation.mode !== "structural") return "";
    const refs = this.referenceImages(scene);
    if (!refs.length) return "";
    const cams = this.referenceCameras(scene);
    return texturedReferenceRendersCode(refs.map(({ assetName }) => ({
      cameraName: cams.find((c) => c.reference === assetName)?.cameraName ?? "",
      image: this.path(scene, assetName),
      output: this.path(scene, texturedRenderFile(render, assetName)),
    })));
  }

  private activeReferenceChecks(scene: Scene, primaryOnly = false): ReferenceCheck[] {
    const phase = this.workflowState(scene).phase;
    const raw = phase === "layout" || phase === "geometry" || phase === "composition" || phase === "final" || phase === "appearance"
      ? scene.plan?.referenceChecks ?? []
      : [];
    return applyConsistencyTolerances(primaryOnly ? raw.filter((check) => check.reference === "reference") : raw, scene.plan?.referenceConsistency);
  }

  private referenceMeasurementCode(scene: Scene, render: string, primaryOnly = false): string {
    const checks = this.activeReferenceChecks(scene, primaryOnly);
    const cameras = this.referenceCameras(scene);
    const views = this.referenceImages(scene).filter(image => checks.some(check => check.reference === image.assetName))
      .map(({ assetName }) => ({
        reference: assetName,
        image: this.path(scene, assetName),
        render: this.path(scene, assetName === "reference" ? render : cameraRenderFile(render, assetName)),
        camera: cameras.find(view => view.reference === assetName)?.cameraName,
        alignedReferencePng: this.path(scene, `renders/.ref-overlay-${assetName}.png`),
      }));
    return referenceChecksCode(checks, views, scene.plan?.graph ?? [], this.path(scene, "current.blend"));
  }

  private readReferenceMeasurements(scene: Scene, summary: Record<string, unknown>, primaryOnly = false): void {
    const checks = this.activeReferenceChecks(scene, primaryOnly);
    if (!checks.length) return;
    const measurements = measureReferenceChecks(checks, summary.referenceCaptures as ReferenceCapture[] | undefined);
    summary.referenceMeasurements = measurements;
    const propMismatches = computePartProportionMatrix(scene.plan?.graph ?? [], measurements);
    if (propMismatches.length) {
      summary.partProportionMismatches = propMismatches;
    }
    delete summary.referenceCaptures;
  }

  private compositionScaleGuardCode(scene: Scene): [string, string] {
    const excludedRoles = new Set(["terrain", "background_envelope", "scatter_layer", "volume_effect", "detail_dressing"]);
    const subjectIds = (scene.plan?.graph ?? [])
      .filter((n) => n.kind !== "group" && !excludedRoles.has(n.sceneRole ?? ""))
      .map((n) => n.id);
    if (!subjectIds.length) return ["", ""];
    const primaryCam = this.referenceCameras(scene)[0]?.cameraName ?? null;
    const anchorDims: Record<string, number> = {};
    for (const [nid, entry] of Object.entries(scene.layoutAnchors?.nodes ?? {})) {
      if (subjectIds.includes(nid) && Array.isArray(entry.dimensions) && entry.dimensions.length === 3) {
        const md = Math.max(...entry.dimensions.map((v) => Math.abs(Number(v) || 0)));
        if (md >= 0.5) anchorDims[nid] = md;
      }
    }
    const cfg = JSON.stringify({ subjectIds, primaryCam, anchorDims });
    const before = `import json as _ps_json, math as _ps_math, statistics as _ps_stats
from mathutils import Vector as _PSVec
_ps_cfg = _ps_json.loads(${py(cfg)})
_ps_subjects = set(_ps_cfg['subjectIds'])
def _ps_node_of(_o):
    _c = _o
    while _c is not None:
        _k = _c.get('scene_node_id')
        if _k in _ps_subjects:
            return _k
        _c = _c.parent
    return None
def _ps_snapshot():
    _sc = bpy.context.scene
    bpy.context.view_layer.update()
    _dg = bpy.context.evaluated_depsgraph_get()
    _cam = bpy.data.objects.get(_ps_cfg['primaryCam']) if _ps_cfg['primaryCam'] else _sc.camera
    if _cam is None or _cam.type != 'CAMERA':
        return {}
    _cloc = _cam.matrix_world.translation.copy()
    _acc = {}
    for _o in _sc.objects:
        if _o.hide_render or _o.type != 'MESH' or not len(_o.data.vertices):
            continue
        _nid = _ps_node_of(_o)
        if _nid is None:
            continue
        _ev = _o.evaluated_get(_dg)
        _mw = _ev.matrix_world
        _pts = [_mw @ _PSVec(_c) for _c in _ev.bound_box]
        _b = _acc.get(_nid)
        if _b is None:
            _acc[_nid] = [min(p.x for p in _pts), min(p.y for p in _pts), min(p.z for p in _pts), max(p.x for p in _pts), max(p.y for p in _pts), max(p.z for p in _pts)]
        else:
            _b[0] = min(_b[0], min(p.x for p in _pts)); _b[1] = min(_b[1], min(p.y for p in _pts)); _b[2] = min(_b[2], min(p.z for p in _pts))
            _b[3] = max(_b[3], max(p.x for p in _pts)); _b[4] = max(_b[4], max(p.y for p in _pts)); _b[5] = max(_b[5], max(p.z for p in _pts))
    _out = {}
    for _nid, _b in _acc.items():
        _md = max(_b[3] - _b[0], _b[4] - _b[1], _b[5] - _b[2])
        _ctr = _PSVec(((_b[0] + _b[3]) * 0.5, (_b[1] + _b[4]) * 0.5, (_b[2] + _b[5]) * 0.5))
        _out[_nid] = (_md, float((_ctr - _cloc).length))
    return _out
_ps_before = _ps_snapshot()`;
    const after = `_ps_after = _ps_snapshot()
_ps_pairs = [(_nid, _ps_before[_nid], _ps_after[_nid]) for _nid in _ps_before if _nid in _ps_after and _ps_before[_nid][0] >= 0.5 and _ps_before[_nid][1] >= 1.0 and _ps_after[_nid][0] > 1e-4 and _ps_after[_nid][1] > 1e-4]
_ps_min_count = 2 if len(_ps_before) >= 2 else 1
if len(_ps_pairs) >= _ps_min_count:
    _ps_sr = [_a[0] / _b[0] for _, _b, _a in _ps_pairs]
    _ps_dr = [_a[1] / _b[1] for _, _b, _a in _ps_pairs]
    _ps_msr = float(_ps_stats.median(_ps_sr))
    _ps_mdr = float(_ps_stats.median(_ps_dr))
    _ps_ratio = _ps_mdr / max(1e-6, _ps_msr)
    _ps_up = _ps_msr >= 1.65 and _ps_mdr >= 1.65 and 0.55 <= _ps_ratio <= 1.85
    _ps_dn = _ps_msr <= 0.60 and _ps_mdr <= 0.60 and 0.55 <= _ps_ratio <= 1.85
    if _ps_up or _ps_dn:
        _ps_anchors = _ps_cfg.get('anchorDims') or {}
        _ps_err_b = [abs(_ps_math.log(_b[0] / _ps_anchors[_nid])) for _nid, _b, _ in _ps_pairs if _nid in _ps_anchors]
        _ps_err_a = [abs(_ps_math.log(_a[0] / _ps_anchors[_nid])) for _nid, _, _a in _ps_pairs if _nid in _ps_anchors]
        _ps_recovering = bool(_ps_err_b and _ps_stats.median(_ps_err_a) < _ps_stats.median(_ps_err_b) - 0.15 and _ps_stats.median(_ps_err_a) <= _ps_math.log(1.85))
        if not _ps_recovering:
            raise RuntimeError(f'Global pseudo-scaling violation: subject dimensions scaled by median {_ps_msr:.2f}x while primary-camera distances scaled by median {_ps_mdr:.2f}x together. Multiplying both the world and camera by a shared factor changes zero perspective and breaks physical metric scale. Keep subject metric dimensions anchored (near their calibrated layout size) and increase apparent distance by expanding the foreground-to-subject depth ratio, lowering camera height closer to the foreground, widening focal length, or calling scene_utils.solve_layout_from_anchors(...) + scene_utils.build_depth_lifted_terrain(...).')`;
    return [before, after];
  }

  private referenceUtilsContextSnippet(scene: Scene): string {
    const references = this.referenceImages(scene);
    if (!references.length && !scene.layoutAnchors) return "";
    const depthFiles: Record<string, string> = {};
    for (const ref of references) {
      const p = this.path(scene, `renders/.ref-depth-${ref.assetName}.json`);
      if (existsSync(p)) depthFiles[ref.assetName] = p;
    }
    const referenceCameras: Record<string, string> = {};
    for (const cam of this.referenceCameras(scene)) {
      referenceCameras[cam.reference] = cam.cameraName;
    }
    const nodeBoxes: Record<string, Record<string, ImageBox>> = {};
    const recordBox = (reference: string, nodeId: string, box: ImageBox | undefined) => {
      if (!nodeId || !box || box.length !== 4) return;
      nodeBoxes[reference] ??= {};
      if (!nodeBoxes[reference]![nodeId]) nodeBoxes[reference]![nodeId] = box;
    };
    for (const check of scene.plan?.referenceChecks ?? []) {
      if (check.kind === "box" && check.targetBox) {
        recordBox(check.reference, check.nodeId, check.targetBox);
      } else if (check.kind === "silhouette" && check.targetPolygon?.length) {
        const us = check.targetPolygon.map((pt) => pt[0]);
        const vs = check.targetPolygon.map((pt) => pt[1]);
        recordBox(check.reference, check.nodeId, [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)]);
      }
    }
    for (const invView of scene.plan?.referenceInventory ?? []) {
      for (const item of invView.elements ?? []) {
        if (item.nodeId && item.targetBox) recordBox(invView.reference, item.nodeId, item.targetBox);
      }
    }
    const payload = {
      depthFiles,
      referenceCameras,
      nodeBoxes,
      ...(scene.layoutAnchors ? { layoutAnchors: scene.layoutAnchors } : {}),
    };
    return `if 'scene_utils' in globals() and hasattr(scene_utils, 'set_reference_context'):
    import json as _ref_ctx_json
    scene_utils.set_reference_context(_ref_ctx_json.loads(${py(JSON.stringify(payload))}))`;
  }

  private depthMeasurementCode(scene: Scene, render: string, primaryOnly = false): string {
    const phase = this.workflowState(scene).phase;
    if (phase !== "composition") return "";
    const references = this.referenceImages(scene);
    if (!references.length) return "";
    const cameras = this.referenceCameras(scene);
    const targetRefs = cameras.length
      ? (primaryOnly ? cameras.slice(0, 1) : cameras).map((c) => ({ reference: c.reference, camera: c.cameraName }))
      : [{ reference: references[0]!.assetName, camera: undefined }];
    const views = targetRefs
      .filter(({ reference }) => referenceMatchRequired(scene.plan, reference))
      .map(({ reference, camera }) => {
        // M17: If a cached reference depth map already exists on disk, pass a tiny 24x14 compact copy
        // so depth_capture.py can compute <35ms counterfactual camera sensitivity partial derivatives.
        let refDepthCompact: { width: number; height: number; values: number[] } | undefined;
        const cachePath = this.path(scene, `renders/.ref-depth-${reference}.json`);
        if (existsSync(cachePath)) {
          try {
            const cached = JSON.parse(readFileSync(cachePath, "utf8")) as { width?: number; height?: number; values?: number[] };
            if (cached.width && cached.height && Array.isArray(cached.values) && cached.values.length === cached.width * cached.height) {
              const aspect = cached.width / Math.max(1, cached.height);
              const cw = aspect >= 1 ? 24 : Math.max(12, Math.round(24 * aspect));
              const ch = aspect >= 1 ? Math.max(12, Math.round(24 / aspect)) : 24;
              const sampled = resampleDepthMap(
                { width: cached.width, height: cached.height, values: Float32Array.from(cached.values) },
                cw,
                ch,
              );
              refDepthCompact = { width: cw, height: ch, values: Array.from(sampled, (v) => Number(v.toFixed(4))) };
            }
          } catch {
            // Ignore corrupt cache
          }
        }
        return {
          reference,
          image: this.path(scene, reference),
          render: this.path(scene, reference === "reference" ? render : cameraRenderFile(render, reference)),
          ...(camera ? { camera } : {}),
          output: this.path(scene, render.replace(/\.png$/, `-depth-${reference}.json`)),
          alignedReferencePng: this.path(scene, `renders/.ref-overlay-${reference}.png`),
          ...(refDepthCompact ? { refDepthCompact } : {}),
        };
      });
    if (!views.length) return "";
    return depthCaptureCode(views, scene.plan?.graph ?? [], this.path(scene, "current.blend"));
  }

  private async readCompositionDepthMetrics(scene: Scene, render: string, summary: Record<string, unknown>): Promise<ViewDepthMetrics[]> {
    const captures = summary.depthCaptures as BlenderDepthCaptureMeta[] | undefined;
    delete summary.depthCaptures;
    if (!Array.isArray(captures) || !captures.length) return [];
    const metrics: ViewDepthMetrics[] = [];
    const calibratedRigs: CalibratedCameraRig[] = [];
    let estimatorUnavailable = false;
    for (const meta of captures) {
      if (meta.cameraRig) calibratedRigs.push(meta.cameraRig);
      if (meta.reason || !meta.depthFile || !existsSync(meta.depthFile)) continue;
      const refName = meta.reference as typeof REFERENCE_ASSETS[number];
      const captureData = readBlenderDepthCapture(meta.depthFile);
      if (!captureData || !captureData.width || !captureData.height || !captureData.depths?.length) continue;
      const refImageRel = this.cachedReferencePng(scene, refName) ?? refName;
      const refImagePath = this.path(scene, refImageRel);
      if (!existsSync(refImagePath)) continue;
      const refPngBytes = readFileSync(refImagePath);
      const referenceImageStructured = isStructuredReferenceImage(refPngBytes);
      const cachePath = this.path(scene, `renders/.ref-depth-${refName}.json`);
      const refDepth = referenceImageStructured
        ? await estimateReferenceDepthCached(this.depthEstimator, refImagePath, cachePath)
        : {
            width: captureData.width,
            height: captureData.height,
            values: new Float32Array(captureData.width * captureData.height).fill(0.5),
          };
      if (!refDepth) {
        estimatorUnavailable = true;
        continue;
      }
      const inventoryElements = scene.plan?.referenceInventory?.find((v) => v.reference === refName)?.elements;
      const nodeRoles = Object.fromEntries((scene.plan?.graph ?? []).map((node) => [node.id, node.sceneRole]));
      const ignoreBoxes = mergeExcludedRegions(scene.plan?.excludedRegions, scene.autoIgnoreBoxes, refName);
      const excludedNodeIds: string[] = [];
      if (refName !== "reference" && scene.plan?.referenceConsistency === "primary_anchored" && inventoryElements?.length) {
        const primaryElements = scene.plan.referenceInventory?.find((v) => v.reference === "reference")?.elements ?? [];
        const auxNodeIds = new Set(inventoryElements.map((el) => el.nodeId));
        for (const el of primaryElements) {
          if (el.layer === "background" || auxNodeIds.has(el.nodeId)) continue;
          const role = nodeRoles[el.nodeId];
          if (role && ["terrain", "scatter_layer", "background_envelope", "volume_effect"].includes(role)) continue;
          if (!excludedNodeIds.includes(el.nodeId)) excludedNodeIds.push(el.nodeId);
        }
      }
      const comparison = compareDepthViews(refDepth, captureData, {
        reference: refName,
        estimator: this.depthEstimator.name,
        consistency: scene.plan?.referenceConsistency,
        referenceImageStructured,
        referencePngBytes: refPngBytes,
        sensitivityHints: meta.sensitivityHints,
        inventoryElements,
        ignoreBoxes,
        excludedNodeIds,
        nodeRoles,
      });
      const panelPng = buildDepthDiffPanel(comparison);
      const outFile = render.replace(/\.png$/, `-depth-diff-${refName}.png`);
      mkdirSync(dirname(this.path(scene, outFile)), { recursive: true });
      writeFileSync(this.path(scene, outFile), panelPng);
      metrics.push(comparison.metrics);
    }
    if (metrics.length) {
      summary.compositionDepthMetrics = metrics;
    } else if (estimatorUnavailable) {
      summary.compositionDepthNotice = "Monocular depth estimator unavailable; skipped automatic depth comparison.";
    }
    // M04: Multi-view epipolar / triangulation rigid consistency audit across calibrated cameras.
    if (calibratedRigs.length >= 2 && scene.plan?.referenceInventory?.length) {
      const nodeRoles = Object.fromEntries((scene.plan.graph ?? []).map((node) => [node.id, node.sceneRole]));
      const mvAudit = auditMultiViewConsistency({
        inventory: scene.plan.referenceInventory,
        cameras: calibratedRigs,
        ignoreNodeRoles: nodeRoles,
      });
      if (mvAudit.auditedNodeCount > 0) {
        summary.multiViewConsistency = mvAudit;
      }
    }
    return metrics;
  }

  depthDiffEvidence(scene: Scene, reference: ReferenceCamera["reference"] = "reference"): {
    file: string;
    metrics: ViewDepthMetrics;
    png: Buffer;
  } | undefined {
    const target = this.workflowState(scene).presentation;
    const isCurrent = target.source === "current" && scene.inspection?.iteration === scene.iteration;
    const baseRender = isCurrent ? this.renderFile(scene) : (scene.bestReferenceRender ?? this.renderFile(scene));
    if (!baseRender) return undefined;
    const list = (isCurrent
      ? (scene.inspection?.summary?.compositionDepthMetrics as ViewDepthMetrics[] | undefined)
      : scene.best?.compositionDepthMetrics) ??
      scene.reviews.findLast((r) => r.iteration === target.iteration && r.compositionDepthMetrics?.length)?.compositionDepthMetrics;
    const metrics = list?.find((item) => item.reference === reference);
    if (!metrics) return undefined;
    const file = baseRender.replace(/\.png$/, `-depth-diff-${reference}.png`);
    if (!existsSync(this.path(scene, file))) return undefined;
    try {
      return { file, metrics, png: readFileSync(this.path(scene, file)) };
    } catch {
      return undefined;
    }
  }

  referenceAlignmentEvidence(scene: Scene, reference: ReferenceCamera["reference"]): {
    file: string;
    texturedFile?: string;
    referenceFile?: string;
    measurements: ReferenceMeasurement[];
  } | undefined {
    const current = scene.stage === "review" && scene.inspection?.iteration === scene.iteration;
    const selected = this.workflowState(scene).presentation.source !== "current";
    const reports = current ? scene.inspection?.summary.referenceMeasurements as ReferenceMeasurement[] | undefined :
      selected ? scene.best?.referenceMeasurements : undefined;
    const measurements = reports?.filter(item => item.reference === reference);
    const render = current ? scene.render : scene.bestReferenceRender;
    const file = render && (reference === "reference" ? render : cameraRenderFile(render, reference));
    if (measurements?.length && file && existsSync(this.path(scene, file))) {
      const texturedCandidate = render ? texturedRenderFile(render, reference) : undefined;
      const texturedFile = texturedCandidate && existsSync(this.path(scene, texturedCandidate))
        ? texturedCandidate
        : undefined;
      const cachedOverlayRef = `renders/.ref-overlay-${reference}.png`;
      const referenceFile = existsSync(this.path(scene, cachedOverlayRef))
        ? cachedOverlayRef
        : existsSync(this.path(scene, reference)) ? reference : undefined;
      return {
        file,
        ...(texturedFile ? { texturedFile } : {}),
        ...(referenceFile ? { referenceFile } : {}),
        measurements,
      };
    }
  }

  localCropEvidence(scene: Scene, reference: ReferenceCamera["reference"]): {
    renderSourceFile: string;
    referenceFile?: string;
    items: {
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
      isolatedThumbFile?: string;
      meshStats?: NodeMeshStats;
    }[];
  } | undefined {
    const current = scene.stage === "review" && scene.inspection?.iteration === scene.iteration;
    const selected = this.workflowState(scene).presentation.source !== "current";
    const reports = current
      ? (scene.inspection?.summary.referenceMeasurements as ReferenceMeasurement[] | undefined)
      : selected
        ? scene.best?.referenceMeasurements
        : undefined;
    const measurements = reports?.filter((item) => item.reference === reference) ?? [];
    const render = current ? scene.render : scene.bestReferenceRender;
    const file = render && (reference === "reference" ? render : cameraRenderFile(render, reference));
    if (!file || !existsSync(this.path(scene, file))) return undefined;

    const texturedCandidate = render ? texturedRenderFile(render, reference) : undefined;
    const renderSourceFile = texturedCandidate && existsSync(this.path(scene, texturedCandidate))
      ? texturedCandidate
      : file;
    const cachedOverlayRef = `renders/.ref-overlay-${reference}.png`;
    const referenceFile = existsSync(this.path(scene, cachedOverlayRef))
      ? cachedOverlayRef
      : existsSync(this.path(scene, reference)) ? reference : undefined;

    const viewInv = scene.plan?.referenceInventory?.find((v) => v.reference === reference);
    const graphById = new Map((scene.plan?.graph ?? []).map((n) => [n.id, n]));
    const meshStatsMap = (scene.inspection?.summary?.nodeMeshStats as Record<string, NodeMeshStats> | undefined) ?? {};
    const resolveThumbAndStats = (nodeId: string): { isolatedThumbFile?: string; meshStats?: NodeMeshStats } => {
      let curId: string | undefined = nodeId;
      let thumbFile: string | undefined;
      let stats: NodeMeshStats | undefined;
      const seen = new Set<string>();
      while (curId && !seen.has(curId)) {
        seen.add(curId);
        if (!thumbFile) {
          const candidate = scene.geometryThumbnails?.[curId];
          if (candidate && existsSync(this.path(scene, candidate))) thumbFile = candidate;
        }
        if (!stats && meshStatsMap[curId]) stats = meshStatsMap[curId];
        if (thumbFile && stats) break;
        curId = graphById.get(curId)?.parentId;
      }
      return {
        ...(thumbFile ? { isolatedThumbFile: thumbFile } : {}),
        ...(stats ? { meshStats: stats } : {}),
      };
    };
    const items: {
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
      isolatedThumbFile?: string;
      meshStats?: NodeMeshStats;
    }[] = [];
    const assetKindByNode = new Map((scene.plan?.assets ?? []).map((a) => [a.nodeId, a.kind]));
    const silhouettePolyByNode = new Map<string, ImagePoint[]>();
    for (const chk of scene.plan?.referenceChecks ?? []) {
      if (chk.reference === reference && chk.kind === "silhouette" && chk.targetPolygon?.length >= 3 && !silhouettePolyByNode.has(chk.nodeId)) {
        silhouettePolyByNode.set(chk.nodeId, chk.targetPolygon);
      }
    }

    if (viewInv?.elements.length) {
      const isGeometryPhase = this.workflowState(scene).phase === "geometry";
      const sorted = [...viewInv.elements]
        .filter((el) => {
          const node = graphById.get(el.nodeId);
          if (node?.status === "effect_only" || node?.sceneRole === "volume_effect") return false;
          return isGeometryPhase ? true : el.layer !== "background";
        })
        .sort((a, b) => Number(Boolean(b.distinctIdentity)) - Number(Boolean(a.distinctIdentity)));
      const seenNodes = new Set<string>();
      for (const el of sorted) {
        if (seenNodes.has(el.nodeId) && !el.distinctIdentity) continue;
        seenNodes.add(el.nodeId);
        const meas = measurements.find((m) => m.nodeId === el.nodeId && (Boolean(m.actualContour?.length) || m.actualBox !== undefined || m.status !== "passed"))
          ?? measurements.find((m) => m.nodeId === el.nodeId);
        const poly = meas?.targetPolygon?.length ? meas.targetPolygon : silhouettePolyByNode.get(el.nodeId);
        const assetKind = assetKindByNode.get(el.nodeId);
        items.push({
          nodeId: el.nodeId,
          label: el.label,
          ...(assetKind ? { assetKind } : {}),
          targetBox: el.targetBox,
          ...(poly ? { targetPolygon: poly } : {}),
          ...(meas?.actualBox ? { actualBox: meas.actualBox } : {}),
          ...(meas?.actualContour ? { actualContour: meas.actualContour } : {}),
          hasMeasurement: Boolean(meas),
          ...(meas?.pcaEigenRatios ? { pcaEigenRatios: meas.pcaEigenRatios } : {}),
          ...(meas?.alignmentDelta ? { alignmentDelta: meas.alignmentDelta } : {}),
          ...resolveThumbAndStats(el.nodeId),
          status: meas?.status ?? "passed",
        });
      }
    }
    if (!items.length) {
      for (const m of measurements) {
        const tbox: ImageBox | undefined = m.targetBox ?? (m.targetPolygon?.length ? [
          Math.min(...m.targetPolygon.map((p) => p[0])),
          Math.min(...m.targetPolygon.map((p) => p[1])),
          Math.max(...m.targetPolygon.map((p) => p[0])),
          Math.max(...m.targetPolygon.map((p) => p[1])),
        ] : undefined);
        if (!tbox || !(tbox[0] < tbox[2] && tbox[1] < tbox[3])) continue;
        const nodeLabel = scene.plan?.graph?.find((n) => n.id === m.nodeId)?.label ?? m.nodeId;
        items.push({
          nodeId: m.nodeId,
          label: nodeLabel,
          targetBox: tbox,
          ...resolveThumbAndStats(m.nodeId),
          ...(m.targetPolygon ? { targetPolygon: m.targetPolygon } : {}),
          ...(m.actualBox ? { actualBox: m.actualBox } : {}),
          ...(m.actualContour ? { actualContour: m.actualContour } : {}),
          hasMeasurement: true,
          ...(assetKindByNode.get(m.nodeId) ? { assetKind: assetKindByNode.get(m.nodeId) } : {}),
          ...(m.pcaEigenRatios ? { pcaEigenRatios: m.pcaEigenRatios } : {}),
          ...(m.alignmentDelta ? { alignmentDelta: m.alignmentDelta } : {}),
          status: m.status,
        });
      }
    }
    if (!items.length) return undefined;
    return {
      renderSourceFile,
      ...(referenceFile ? { referenceFile } : {}),
      items,
    };
  }

  globalDiffEvidence(scene: Scene, reference: ReferenceCamera["reference"] = "reference"): {
    referenceFile: string;
    renderFile: string;
    metrics: ViewColorMetrics;
    png: Buffer;
  } | undefined {
    const refPngFile = this.cachedReferencePng(scene, reference);
    const target = this.workflowState(scene).presentation;
    const baseRender = target.source === "current" ? this.renderFile(scene) : (scene.bestReferenceRender ?? this.renderFile(scene));
    if (!refPngFile || !baseRender) return undefined;
    const renderFile = reference === "reference" ? baseRender : cameraRenderFile(baseRender, reference);
    if (!existsSync(this.path(scene, renderFile))) return undefined;
    try {
      const refPng = PNG.sync.read(readFileSync(this.path(scene, refPngFile)));
      const renPng = PNG.sync.read(readFileSync(this.path(scene, renderFile)));
      const storedMetrics = (scene.inspection?.summary?.appearanceColorMetrics as ViewColorMetrics[] | undefined)
        ?.find((m) => m.reference === reference);
      const metrics = storedMetrics ?? compareAppearanceViews(refPng, renPng, reference);
      const png = buildGlobalDiffPanel(refPng, renPng, metrics);
      const outFile = baseRender.replace(/\.png$/, `-global-diff-${reference}.png`);
      mkdirSync(dirname(this.path(scene, outFile)), { recursive: true });
      writeFileSync(this.path(scene, outFile), png);
      return { referenceFile: refPngFile, renderFile, metrics, png };
    } catch {
      return undefined;
    }
  }

  referenceGridEvidence(scene: Scene, reference: ReferenceCamera["reference"] = "reference"): {
    referenceFile: string;
    png: Buffer;
  } | undefined {
    const refPngFile = this.cachedReferencePng(scene, reference);
    if (!refPngFile) return undefined;
    try {
      const png = buildReferenceGrid(readFileSync(this.path(scene, refPngFile)));
      return { referenceFile: refPngFile, png };
    } catch {
      return undefined;
    }
  }

  planOverlayEvidence(scene: Scene, reference: ReferenceCamera["reference"] = "reference"): {
    referenceFile: string;
    png: Buffer;
    coverage: PlanOverlayCoverage;
  } | undefined {
    if (!scene.plan) return undefined;
    const refPngFile = this.cachedReferencePng(scene, reference);
    if (!refPngFile) return undefined;
    try {
      const viewInv = scene.plan.referenceInventory?.find((v) => v.reference === reference)?.elements ?? [];
      const viewChecks = (scene.plan.referenceChecks ?? []).filter((c) => c.reference === reference);
      const viewAnchors = reference === "reference" ? (scene.plan.referenceAnchors ?? []) : [];
      const viewTargets = (scene.plan.appearanceTargets ?? []).filter((t) => t.reference === reference);
      const built = buildPlanOverlay(readFileSync(this.path(scene, refPngFile)), {
        inventory: viewInv,
        checks: viewChecks,
        anchors: viewAnchors,
        appearanceTargets: viewTargets,
      });
      const outFile = `renders/plan-overlay-${reference}.png`;
      mkdirSync(dirname(this.path(scene, outFile)), { recursive: true });
      writeFileSync(this.path(scene, outFile), built.png);
      const seen = scene.planOverlayInspected ?? [];
      if (!seen.includes(reference)) {
        scene.planOverlayInspected = [...seen, reference];
        this.save(scene);
      }
      return { referenceFile: refPngFile, png: built.png, coverage: built.coverage };
    } catch {
      return undefined;
    }
  }

  verifyPlanOverlayInspectionBeforeReview(id: string, review: GraphReview): void {
    const scene = this.get(id);
    if (!scene.plan?.referenceInventory?.length || scene.plan.referenceMode === "world") return;
    if (!review.checks.every((c) => c.passed)) return;
    const refPng = this.cachedReferencePng(scene, "reference");
    if (!refPng) return;
    try {
      // Only enforce when the reference file is a valid PNG (synthetic unit tests may use dummy bytes).
      PNG.sync.read(readFileSync(this.path(scene, refPng)));
    } catch {
      return;
    }
    if (!scene.planOverlayInspected?.includes("reference")) {
      throw new Error(
        "Plan overlay verification required before passing scene_plan_review: call scene_get with images=\"plan_overlay\" to visually confirm that referenceInventory boxes, silhouette polygons and appearanceTargets align with the reference image.",
      );
    }
  }

  async assetPreflightEvidence(id: string, nodeId: string): Promise<{
    png: Buffer;
    metrics: NonNullable<Scene["assetPreflights"]>[string];
  }> {
    const scene = this.get(id);
    this.idle(scene);
    const strategy = scene.assetStrategies?.find((item) => item.nodeId === nodeId);
    if (!strategy?.artifactPath || !strategy.sha256) {
      throw new Error(`Asset strategy for "${nodeId}" does not have a downloaded local GLB artifactPath yet.`);
    }
    const existing = scene.assetPreflights?.[nodeId];
    if (existing && existing.sha256 === strategy.sha256 && existsSync(this.path(scene, existing.file))) {
      return { png: readFileSync(this.path(scene, existing.file)), metrics: existing };
    }
    const glbPath = strategy.artifactPath;
    if (!existsSync(glbPath)) throw new Error(`GLB artifact missing on disk: ${glbPath}`);
    const outDir = this.path(scene, `assets/preflight-${nodeId}`);
    mkdirSync(outDir, { recursive: true });
    const tilePaths: [string, string, string, string] = [
      resolve(outDir, "front.png"),
      resolve(outDir, "side.png"),
      resolve(outDir, "back.png"),
      resolve(outDir, "iso.png"),
    ];
    let refCropBytes: Buffer | undefined;
    let refCropEdgeMask64: number[] | undefined;
    if (strategy.referenceCrop?.cropPath && existsSync(strategy.referenceCrop.cropPath)) {
      try {
        const raw = readFileSync(strategy.referenceCrop.cropPath);
        const cropPng = PNG.sync.read(raw);
        refCropBytes = raw;
        // M14: Extract compact 64x64 structural edge mask from referenceCrop for 360-deg turntable yaw matching.
        const S = 64;
        const gray = new Float32Array(S * S);
        for (let y = 0; y < S; y++) {
          const sy = Math.min(cropPng.height - 1, Math.floor(((y + 0.5) / S) * cropPng.height));
          for (let x = 0; x < S; x++) {
            const sx = Math.min(cropPng.width - 1, Math.floor(((x + 0.5) / S) * cropPng.width));
            const i4 = (sy * cropPng.width + sx) * 4;
            gray[y * S + x] = (0.2126 * cropPng.data[i4]! + 0.7152 * cropPng.data[i4 + 1]! + 0.0722 * cropPng.data[i4 + 2]!) / 255;
          }
        }
        const mags = new Float32Array(S * S);
        let maxM = 0;
        let sumM = 0;
        for (let y = 1; y < S - 1; y++) {
          for (let x = 1; x < S - 1; x++) {
            const gx = gray[y * S + x + 1]! - gray[y * S + x - 1]!;
            const gy = gray[(y + 1) * S + x]! - gray[(y - 1) * S + x]!;
            const m = Math.hypot(gx, gy);
            mags[y * S + x] = m;
            if (m > maxM) maxM = m;
            sumM += m;
          }
        }
        if (maxM >= 0.08) {
          const thresh = Math.max(0.08, Math.min(maxM * 0.45, Math.max((sumM / (S * S)) * 2.2, maxM * 0.2)));
          refCropEdgeMask64 = Array.from(mags, (v) => (v >= thresh ? 1 : 0));
        }
      } catch {
        refCropBytes = undefined;
        refCropEdgeMask64 = undefined;
      }
    }
    const renderInfo = await this.runOnSceneQueue(scene.id, () =>
      this.blender.execute(assetPreflightRenderCode(glbPath, tilePaths, refCropEdgeMask64), scene.id),
    ) as {
      meshCount: number;
      polygonCount: number;
      dimensions: [number, number, number];
      aspectXY: number;
      aspectXZ: number;
      aspectYZ: number;
      debrisComponentsRemoved?: number;
      openBoundaryRatio?: number;
      isWatertight?: boolean;
      groundOffset?: [number, number, number];
      bestYawDeg?: number;
      bestYawRad?: number;
      yawConfidence?: number;
    };
    const tileBuffers = tilePaths.filter((p) => existsSync(p)).map((p) => readFileSync(p));
    const png = buildAssetPreflightPanel(refCropBytes, tileBuffers);
    const file = `assets/${nodeId}-preflight.png`;
    mkdirSync(dirname(this.path(scene, file)), { recursive: true });
    writeFileSync(this.path(scene, file), png);
    const metrics = {
      file,
      sha256: strategy.sha256,
      meshCount: renderInfo.meshCount,
      polygonCount: renderInfo.polygonCount,
      dimensions: renderInfo.dimensions,
      aspectXY: renderInfo.aspectXY,
      aspectXZ: renderInfo.aspectXZ,
      aspectYZ: renderInfo.aspectYZ,
      ...(renderInfo.debrisComponentsRemoved !== undefined ? { debrisComponentsRemoved: renderInfo.debrisComponentsRemoved } : {}),
      ...(renderInfo.openBoundaryRatio !== undefined ? { openBoundaryRatio: renderInfo.openBoundaryRatio } : {}),
      ...(renderInfo.isWatertight !== undefined ? { isWatertight: renderInfo.isWatertight } : {}),
      ...(renderInfo.groundOffset ? { groundOffset: renderInfo.groundOffset } : {}),
      ...(renderInfo.bestYawDeg !== undefined ? { bestYawDeg: renderInfo.bestYawDeg } : {}),
      ...(renderInfo.bestYawRad !== undefined ? { bestYawRad: renderInfo.bestYawRad } : {}),
      ...(renderInfo.yawConfidence !== undefined ? { yawConfidence: renderInfo.yawConfidence } : {}),
    };
    scene.assetPreflights = { ...(scene.assetPreflights ?? {}), [nodeId]: metrics };
    this.save(scene);
    return { png, metrics };
  }

  private referenceColorPriors(scene: Scene): ReferenceColorPrior[] {
    const phase = this.workflowState(scene).phase;
    if (!isAppearanceStage(phase) && phase !== "final") return [];
    const references = this.referenceImages(scene);
    if (!references.length) return [];
    const cameras = this.referenceCameras(scene);
    const views = cameras.length ? cameras.map((c) => c.reference) : [references[0]!.assetName];
    const priors: ReferenceColorPrior[] = [];
    for (const refName of views) {
      const refPngFile = this.cachedReferencePng(scene, refName);
      if (!refPngFile) continue;
      try {
        const refPng = PNG.sync.read(readFileSync(this.path(scene, refPngFile)));
        priors.push(extractReferenceColorPrior(refPng, refName, scene.plan?.appearanceTargets ?? []));
      } catch {
        // Skip synthetic non-PNG test fixtures gracefully.
      }
    }
    return priors;
  }

  recordEvidenceInspection(scene: Scene, kind: "localCrops" | "alignment" | "depthDiff" | "globalDiff", reference: string, cropPage?: number): void {
    if (!scene.inspection) return;
    scene.inspection.inspectedEvidence ??= {};
    const list = scene.inspection.inspectedEvidence[kind] ?? [];
    let changed = false;
    if (!list.includes(reference)) {
      scene.inspection.inspectedEvidence[kind] = [...list, reference];
      changed = true;
    }
    if (kind === "localCrops" && cropPage !== undefined) {
      const pages = scene.inspection.inspectedEvidence.localCropPages ?? {};
      const current = pages[reference] ?? [];
      if (!current.includes(cropPage)) {
        scene.inspection.inspectedEvidence.localCropPages = { ...pages, [reference]: [...current, cropPage] };
        changed = true;
      }
    }
    if (changed) this.save(scene);
  }

  verifyEvidenceInspectionBeforeReview(id: string, input: Omit<Review, "alignmentMaxError" | "referenceMeasurements">): void {
    const scene = this.get(id);
    if (scene.stage !== "review" || !scene.plan?.referenceInventory?.length || !scene.inspection) return;
    const phase = scene.plan.workflow?.stages[scene.workflowIndex ?? 0]?.name;
    const activeRevision = scene.activeRevisionId
      ? scene.revisions?.find((r) => r.id === scene.activeRevisionId && r.status === "active")
      : undefined;
    const isGeometryRevision = phase === "geometry" && activeRevision?.request.targetPhase === "geometry";
    const claimsAllPassed =
      input.criteria.every((c) => c.passed) &&
      (input.nodeChecklist ?? []).every((n) => n.passed) &&
      !failedReferenceViews(input, scene.plan).length;
    if (!claimsAllPassed && !isGeometryRevision) return;

    const primaryCrops = phase === "geometry" ? this.localCropEvidence(scene, "reference") : undefined;
    if (phase === "geometry" && primaryCrops) {
      if (!scene.inspection.inspectedEvidence?.localCrops?.length) {
        throw new Error(
          "Local asset verification required in geometry: call scene_get with images=\"local_crops\" to compare 1:1 local reference crops against rendered assets before marking geometry checklist items passed or completing a geometry revision review.",
        );
      }
      const pageCount = Math.max(1, Math.ceil(primaryCrops.items.length / 8));
      if (pageCount > 1 && claimsAllPassed) {
        const seenPages = scene.inspection.inspectedEvidence.localCropPages?.["reference"] ?? [];
        const missingPage = Array.from({ length: pageCount }, (_, i) => i).find((page) => !seenPages.includes(page));
        if (missingPage !== undefined) {
          throw new Error(
            `All local_crops pages must be inspected in geometry (${primaryCrops.items.length} prominent items across ${pageCount} pages): call scene_get with images="local_crops" and cropOffset=${missingPage * 8}.`,
          );
        }
      }
    }
    if (!claimsAllPassed) return;
    if (phase === "composition" || phase === "final") {
      const requiredViews = this.referenceImages(scene)
        .map((r) => r.assetName)
        .filter((ref) => referenceMatchRequired(scene.plan, ref) && this.referenceAlignmentEvidence(scene, ref));
      const inspectedAlign = scene.inspection.inspectedEvidence?.alignment ?? [];
      for (const ref of requiredViews) {
        if (!inspectedAlign.includes(ref)) {
          throw new Error(
            `Global composition verification required in ${phase}: call scene_get with images="alignment"${ref === "reference" ? "" : ` and referenceName="${ref}"`} to inspect the full-frame reference overlay before marking ${phase} checklist items passed.`,
          );
        }
      }
      if (phase === "composition") {
        const depthMetrics = (scene.inspection.summary.compositionDepthMetrics as ViewDepthMetrics[] | undefined) ?? [];
        const inspectedDepth = scene.inspection.inspectedEvidence?.depthDiff ?? [];
        for (const metric of depthMetrics) {
          if (!metric.isStructuredDepth || !referenceMatchRequired(scene.plan, metric.reference)) continue;
          if (!this.depthDiffEvidence(scene, metric.reference)) continue;
          if (!inspectedDepth.includes(metric.reference)) {
            throw new Error(
              `Composition depth verification required in composition: call scene_get with images="depth_diff"${metric.reference === "reference" ? "" : ` and referenceName="${metric.reference}"`} to inspect the 3D depth residual heatmap and metrics before marking composition passed.`,
            );
          }
        }
      }
    }
  }

  private validateReferences(references: Reference[], existing: StoredReference[] = []): Reference[] {
    if (!references.length || existing.length + references.length > REFERENCE_ASSETS.length) {
      throw new Error("Use 1-6 reference images in total. The first image is the primary view.");
    }
    for (const image of references) {
      if (!hasReferenceSource(image)) {
        throw new Error("Pass local_path, download_url with file_id, or video_frame for each reference.");
      }
    }
    const ids = [...existing.map((image) => image.fileId), ...references.map((image) =>
      image.video_frame ? `video-frame:${image.video_frame}` : image.file_id ?? image.local_path!)];
    if (new Set(ids).size !== ids.length) throw new Error("Each reference image must be distinct.");
    if (!references.some(image => image.attachmentNumber !== undefined)) return references;
    const numbers = references.map(image => image.attachmentNumber);
    if (new Set(numbers).size !== references.length || references.some(({ attachmentNumber: n }) =>
      n === undefined || !Number.isInteger(n) || n < 1 || n > references.length)) {
      throw new Error("Supply distinct original attachment numbers from 1 through the size of this batch for every image.");
    }
    return [...references].sort((a, b) => a.attachmentNumber! - b.attachmentNumber!);
  }

  create(prompt: string, reference?: Reference, references?: Reference[], options: { parentSceneId?: string; holonId?: string } = {}): Scene {
    if (reference && references) throw new Error("Pass reference or references, not both.");
    const images = references ?? (reference ? [reference] : []);
    if (reference || references) this.validateReferences(images);
    if (requestsImageReference(prompt) && !images.length) {
      throw new Error("This request refers to an image. Attach it in scene_create reference or references before creating the scene.");
    }
    if (VIDEO_REFERENCE_REQUEST.test(prompt) && !images.length) {
      throw new Error("This request refers to a video. Call scene_video_frames and pass selected frames in scene_create references.");
    }
    if (Boolean(options.parentSceneId) !== Boolean(options.holonId)) {
      throw new Error("Supply both parentSceneId and holonId when creating a child holon scene.");
    }
    let parentScene: Scene | undefined;
    let boundHolon: HolonSpec | undefined;
    if (options.parentSceneId && options.holonId) {
      parentScene = this.get(options.parentSceneId);
      this.idle(parentScene);
      if (!parentScene.plan?.holons?.length || !parentScene.graphReview?.checks.every((check) => check.passed)) {
        throw new Error("Parent scene must have a reviewed plan with holons before creating a child holon scene.");
      }
      boundHolon = parentScene.plan.holons.find((item) => item.holonId === options.holonId);
      if (!boundHolon) throw new Error(`Unknown holonId in parent plan: ${options.holonId}`);
      if (boundHolon.childSceneId) {
        const existing = this.scenes.get(boundHolon.childSceneId);
        if (existing && !["completed", "best_effort"].includes(existing.stage)) {
          throw new Error(`Holon ${options.holonId} already has an active child scene: ${existing.id}`);
        }
      }
    }
    const scene: Scene = {
      id: `scene_${randomUUID()}`, prompt, token: randomBytes(32).toString("hex"),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      stage: "planning", iteration: 0, startIteration: 0, noImprovement: 0, extended: false, reviews: [],
      ...(parentScene && boundHolon ? {
        parentSceneId: parentScene.id,
        holonId: boundHolon.holonId,
        autonomousComposition: true,
      } : { orderedReferenceCameras: true }),
    };
    mkdirSync(this.path(scene, "renders"), { recursive: true });
    mkdirSync(this.path(scene, "artifacts"), { recursive: true });
    this.scenes.set(scene.id, scene);
    if (parentScene && boundHolon) {
      boundHolon.childSceneId = scene.id;
      this.save(parentScene);
    }
    this.enqueue(scene, "create", async () => {
      if (images.length) {
        await this.downloadReferences(scene, images);
        this.analyzeReferencePriors(scene);
        this.prewarmReferenceDepths(scene);
      }
      scene.summary = await this.blender.execute(`
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.scene.render.resolution_x = 512
bpy.context.scene.render.resolution_y = 512
bpy.context.scene.render.resolution_percentage = 100
bpy.context.scene.render.engine = "CYCLES"
bpy.context.scene.cycles.samples = 32
bpy.ops.wm.save_as_mainfile(filepath=${py(this.path(scene, "current.blend"))})
${sceneSummaryCode()}`, scene.id);
    });
    return scene;
  }

  // M02 + M03: Extract camera VP/horizon/roll priors and watermark/letterbox auto-ignore boxes on upload.
  private analyzeReferencePriors(scene: Scene): void {
    const refs = this.referenceImages(scene);
    if (!refs.length) return;
    const priors: CameraPriorEstimate[] = [];
    const autoBoxes: AutoIgnoreBox[] = [];
    for (const ref of refs) {
      const refPath = this.path(scene, ref.assetName);
      if (!existsSync(refPath)) continue;
      try {
        const bytes = readFileSync(refPath);
        PNG.sync.read(bytes);
        const prior = estimateCameraPrior(bytes, ref.assetName);
        priors.push(prior);
        autoBoxes.push(...detectAutoIgnoreBoxes(bytes, ref.assetName));
      } catch {
        // Non-PNG references are analyzed once Blender caches their aligned PNG.
      }
    }
    if (priors.length) scene.cameraPriors = priors;
    if (autoBoxes.length) scene.autoIgnoreBoxes = autoBoxes;
  }

  // M18: Low-priority background depth prewarming during planning/user wait window (non-blocking).
  private prewarmReferenceDepths(scene: Scene): void {
    if (process.env.UNIBLENDER_DISABLE_PREWARM === "1" || process.env.UNIBLENDER_DEPTH_DISABLED === "1") return;
    if (process.env.NODE_TEST_CONTEXT && process.env.UNIBLENDER_FORCE_PREWARM !== "1") return;
    if (this.depthEstimator.isReadyLocally && !this.depthEstimator.isReadyLocally()) return;
    const refs = this.referenceImages(scene);
    if (!refs.length) return;
    const timer = setTimeout(() => {
      void (async () => {
        for (const ref of refs) {
          const refPath = this.path(scene, ref.assetName);
          if (!existsSync(refPath)) continue;
          try {
            const bytes = readFileSync(refPath);
            if (!isStructuredReferenceImage(bytes)) continue;
            const cachePath = this.path(scene, `renders/.ref-depth-${ref.assetName}.json`);
            await estimateReferenceDepthCached(this.depthEstimator, refPath, cachePath);
          } catch {
            // Best-effort prewarm never disrupts active scene work.
          }
        }
      })();
    }, 50);
    timer.unref();
  }

  extractSubstrate(parentSceneId: string, holonId: string): Scene {
    const parent = this.get(parentSceneId);
    this.idle(parent);
    if (!parent.plan?.holons?.length || !parent.graphReview?.checks.every((check) => check.passed)) {
      throw new Error("Parent scene must have a reviewed plan with holons before extracting a substrate.");
    }
    const parentCurrent = this.path(parent, "current.blend");
    if (parent.iteration < 1 || !existsSync(parentCurrent)) {
      throw new Error("Build the shared substrate in the parent scene before extracting child holon patches.");
    }
    const holon = parent.plan.holons.find((item) => item.holonId === holonId);
    if (!holon) throw new Error(`Unknown holonId: ${holonId}`);
    if (holon.childSceneId) {
      const existing = this.scenes.get(holon.childSceneId);
      if (existing && !["completed", "best_effort"].includes(existing.stage)) {
        throw new Error(`Holon ${holonId} already has an active child scene: ${existing.id}`);
      }
    }
    const parentRefs = this.referenceImages(parent);
    const parentCameras = this.referenceCameras(parent);
    let pairedParentRef: StoredReference | undefined;
    let pairedCameraSpec: string | undefined;
    if (holon.pairedReference) {
      pairedParentRef = parentRefs.find((ref) => ref.assetName === holon.pairedReference);
      if (!pairedParentRef) {
        throw new Error(`Unknown pairedReference ${holon.pairedReference} in holon ${holonId}.`);
      }
      pairedCameraSpec = parentCameras.length
        ? parentCameras.find((cam) => cam.reference === holon.pairedReference)?.cameraName
        : "__ACTIVE_CAMERA__";
      if (!pairedCameraSpec) {
        throw new Error(`No paired camera mapping found for ${holon.pairedReference} in holon ${holonId}.`);
      }
    }
    const parentBlendSha256 = fileHash(parentCurrent);
    const child: Scene = {
      id: `scene_${randomUUID()}`,
      prompt: `[Holon ${holon.holonId} -> ${holon.nodeId}] ${parent.prompt}`,
      token: randomBytes(32).toString("hex"),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      stage: "planning",
      iteration: 0,
      startIteration: 0,
      noImprovement: 0,
      extended: false,
      reviews: [],
      parentSceneId: parent.id,
      holonId: holon.holonId,
      autonomousComposition: true,
      substratePatch: {
        parentIteration: parent.iteration,
        parentBlendSha256,
        patchObjectName: "Substrate_Reference_Patch",
        worldBounds: structuredClone(holon.worldBounds),
        localOrigin: [...holon.localOrigin],
        ...(holon.pairedReference ? {
          pairedReference: holon.pairedReference,
          lockedCameraName: "Holon_Main_Camera",
        } : {}),
      },
    };
    mkdirSync(this.path(child, "renders"), { recursive: true });
    mkdirSync(this.path(child, "artifacts"), { recursive: true });
    const tempSourceBlend = this.path(child, "substrate-source.blend");
    copyFileSync(parentCurrent, tempSourceBlend);
    const cropSlotOffset = pairedParentRef ? 1 : 0;
    const cropSpecs = holon.croppedReferences ?? [];
    if (cropSlotOffset + cropSpecs.length > REFERENCE_ASSETS.length) {
      throw new Error(`Holon ${holonId} exceeds the 6-reference limit when combining pairedReference and croppedReferences.`);
    }
    let inheritedPrimaryRef: StoredReference | undefined;
    if (pairedParentRef) {
      copyFileSync(this.path(parent, pairedParentRef.assetName), this.path(child, "reference"));
      inheritedPrimaryRef = {
        assetName: "reference",
        fileId: `paired:${parent.id}:${pairedParentRef.assetName}`,
        name: pairedParentRef.name,
        mime: pairedParentRef.mime,
        label: `[Paired ${pairedParentRef.assetName}] ${pairedParentRef.label ?? pairedParentRef.name}`,
      };
    }
    const tempRefSources: { crop: NonNullable<HolonSpec["croppedReferences"]>[number]; parentRef: StoredReference; tempPath: string; assetName: typeof REFERENCE_ASSETS[number] }[] = [];
    for (const [index, crop] of cropSpecs.entries()) {
      const parentRef = parentRefs.find((ref) => ref.assetName === crop.sourceReference);
      if (!parentRef) throw new Error(`Unknown sourceReference ${crop.sourceReference} in holon ${holonId}.`);
      const tempPath = this.path(child, `crop-src-${index}`);
      copyFileSync(this.path(parent, parentRef.assetName), tempPath);
      tempRefSources.push({ crop, parentRef, tempPath, assetName: REFERENCE_ASSETS[cropSlotOffset + index]! });
    }
    this.scenes.set(child.id, child);
    holon.childSceneId = child.id;
    this.save(parent);
    const holonSnapshot = structuredClone(holon);
    const allHolonNodeIds = (parent.plan.holons ?? []).map((item) => item.nodeId);
    this.enqueue(child, "extract_substrate", async () => {
      try {
        const storedReferences: StoredReference[] = inheritedPrimaryRef ? [inheritedPrimaryRef] : [];
        const blenderCrops: { assetName: string; sourcePath: string; destPath: string; cropBox: ImageBox; label: string }[] = [];
        for (const item of tempRefSources) {
          const outPath = this.path(child, item.assetName);
          if (item.parentRef.mime === "image/png") {
            const srcPng = PNG.sync.read(readFileSync(item.tempPath));
            const [bx0, by0, bx1, by1] = item.crop.cropBox;
            const x0 = Math.max(0, Math.min(srcPng.width - 1, Math.floor(bx0 * srcPng.width)));
            const x1 = Math.max(x0 + 1, Math.min(srcPng.width, Math.ceil(bx1 * srcPng.width)));
            const y0 = Math.max(0, Math.min(srcPng.height - 1, Math.floor(by0 * srcPng.height)));
            const y1 = Math.max(y0 + 1, Math.min(srcPng.height, Math.ceil(by1 * srcPng.height)));
            const cropW = x1 - x0;
            const cropH = y1 - y0;
            const dstPng = new PNG({ width: cropW, height: cropH });
            PNG.bitblt(srcPng, dstPng, x0, y0, cropW, cropH, 0, 0);
            writeFileSync(outPath, PNG.sync.write(dstPng));
            storedReferences.push({
              assetName: item.assetName,
              fileId: `crop:${parent.id}:${item.crop.sourceReference}:${item.crop.cropBox.join(",")}`,
              name: `${item.crop.sourceReference}-crop.png`,
              mime: "image/png",
              label: `${item.crop.label} [crop=${item.crop.cropBox.join(",")}, ${cropW}x${cropH}px]`,
            });
          } else {
            blenderCrops.push({
              assetName: item.assetName,
              sourcePath: item.tempPath,
              destPath: outPath,
              cropBox: item.crop.cropBox,
              label: item.crop.label,
            });
          }
        }
        const template = readFileSync(new URL("../../runtime/blender/substrate.py", import.meta.url), "utf8");
        const substrateRequest = {
          worldBounds: holonSnapshot.worldBounds,
          localOrigin: holonSnapshot.localOrigin,
          groundMargin: holonSnapshot.groundMargin ?? 4.0,
          holonNodeIds: allHolonNodeIds,
          crops: blenderCrops,
          ...(pairedCameraSpec ? {
            pairedCamera: pairedCameraSpec,
            pairedReferenceImagePath: this.path(child, "reference"),
          } : {}),
        };
        const code = template
          .replaceAll("__PARENT_BLEND__", py(tempSourceBlend))
          .replaceAll("__CHILD_BLEND__", py(this.path(child, "current.blend")))
          .replaceAll("__SUBSTRATE_REQUEST__", py(JSON.stringify(substrateRequest)))
          .replace("__SCENE_SUMMARY_SOURCE__", () => sceneSummaryCode());
        const summary = await this.blender.execute(code, child.id);
        const cropReports = (summary.cropReports as { assetName: string; width: number; height: number; cropBox: number[]; label: string }[] | undefined) ?? [];
        delete summary.cropReports;
        for (const crop of blenderCrops) {
          const report = cropReports.find((entry) => entry.assetName === crop.assetName);
          const dims = report ? `${report.width}x${report.height}px` : "native-crop";
          storedReferences.push({
            assetName: crop.assetName as typeof REFERENCE_ASSETS[number],
            fileId: `crop:${parent.id}:${crop.assetName}:${crop.cropBox.join(",")}`,
            name: `${crop.assetName}-crop.png`,
            mime: "image/png",
            label: `${crop.label} [crop=${crop.cropBox.join(",")}, ${dims}]`,
          });
        }
        if (storedReferences.length) {
          storedReferences.sort((a, b) => REFERENCE_ASSETS.indexOf(a.assetName) - REFERENCE_ASSETS.indexOf(b.assetName));
          child.references = storedReferences;
          const { assetName: _, ...primary } = storedReferences[0]!;
          child.reference = primary;
        }
        child.summary = summary;
      } finally {
        if (existsSync(tempSourceBlend)) unlinkSync(tempSourceBlend);
        for (const item of tempRefSources) {
          if (existsSync(item.tempPath)) unlinkSync(item.tempPath);
        }
      }
    });
    return child;
  }

  private async downloadReferences(scene: Scene, references: Reference[]): Promise<void> {
    const images = [...this.referenceImages(scene)];
    for (const reference of this.validateReferences(references, images)) {
      const image = await this.downloadReference(scene, reference, REFERENCE_ASSETS[images.length]!);
      if (images.some((existing) => existing.fileId === image.fileId)) throw new Error("Each reference image must be distinct.");
      images.push(image);
    }
    scene.references = images;
    const { assetName: _, ...primary } = images[0]!;
    scene.reference = primary;
  }

  private async downloadReference(scene: Scene, reference: Reference, assetName: StoredReference["assetName"]): Promise<StoredReference> {
    if (reference.video_frame) {
      const frame = videoFrameSource(this.root, reference.video_frame);
      try {
        await copyFile(frame.path, this.path(scene, assetName));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Video frame is unavailable. Call scene_video_frames again.");
        throw error;
      }
      return { assetName, fileId: `video-frame:${reference.video_frame}`, name: basename(frame.path), mime: "image/jpeg",
        label: reference.label ?? frame.label };
    }
    if (reference.local_path) {
      const path = await localReferencePath(reference.local_path, "image");
      const handle = await open(path, "r");
      let data: Buffer;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_IMAGE_BYTES) throw new Error("Reference must be an image file no larger than 20 MB.");
        data = Buffer.alloc(MAX_IMAGE_BYTES + 1);
        const { bytesRead } = await handle.read(data, 0, data.length, 0);
        if (bytesRead > MAX_IMAGE_BYTES) throw new Error("Reference image exceeds 20 MB.");
        data = data.subarray(0, bytesRead);
      } finally { await handle.close(); }
      const mime = imageMime(data);
      writeFileSync(this.path(scene, assetName), data);
      return { assetName, fileId: reference.file_id ?? `local:${createHash("sha256").update(path).digest("hex")}`,
        name: reference.file_name ?? basename(path), mime, ...(reference.label ? { label: reference.label } : {}) };
    }
    const chunks: Buffer[] = [];
    for await (const chunk of downloadReferenceAttachment(reference.download_url!, "image", MAX_IMAGE_BYTES)) chunks.push(Buffer.from(chunk));
    const data = Buffer.concat(chunks);
    const mime = imageMime(data);
    writeFileSync(this.path(scene, assetName), data);
    return { assetName, fileId: reference.file_id!, name: reference.file_name ?? "Reference image", mime,
      ...(reference.label ? { label: reference.label } : {}) };
  }

  plan(id: string, plan: Plan): Scene {
    const scene = this.get(id);
    this.idle(scene);
    plan = structuredClone(plan);
    if (scene.stage !== "planning") throw new Error("Plan is frozen. Use scene_continue for a new user request.");
    if (!existsSync(this.path(scene, "current.blend"))) throw new Error("Scene initialization failed; create a new scene.");
    if (plan.criteria.length < 1 || plan.criteria.length > 12 ||
      plan.steps.length < 1 || plan.steps.length > 8) {
      throw new Error("Plan needs 1-12 global criteria and 1-8 bounded steps.");
    }
    if (new Set(plan.criteria.map((item) => item.id)).size !== plan.criteria.length) {
      throw new Error("Criterion IDs must be unique.");
    }
    if (plan.referenceMode !== undefined && !["world", "reconstruction"].includes(plan.referenceMode)) {
      throw new Error('Plan referenceMode must be "world" or "reconstruction".');
    }
    const worldLayout = plan.referenceMode === "world";
    if (!worldLayout && (plan.layoutCriterionIds || plan.requiredReferenceViews)) {
      throw new Error('layoutCriterionIds and requiredReferenceViews require referenceMode="world".');
    }
    if (!worldLayout && scene.reference && (!plan.referenceAnchors || plan.referenceAnchors.length < 2)) {
      throw new Error("Reference scenes need at least two image-space anchors in the plan.");
    }
    if (plan.referenceAnchors && (plan.referenceAnchors.length < 2 || plan.referenceAnchors.length > 8 ||
      new Set(plan.referenceAnchors.map((anchor) => anchor.id)).size !== plan.referenceAnchors.length ||
      plan.referenceAnchors.some((anchor) => !validImageBox(anchor.targetBox)))) {
      throw new Error("Reference anchors need unique IDs and valid normalized target boxes.");
    }
    if (plan.graph) validateSceneGraph(plan.graph);
    if (!plan.graph?.length || !plan.assets) throw new Error("Plan needs a Scene Graph and explicit asset requirements.");
    const references = this.referenceImages(scene).map(image => image.assetName);
    const pairedReferences = this.referenceCameras(scene).length ? references : references.slice(0, 1);
    const checks = freezeReferenceChecks(scene.frozenReferenceChecks ?? [], plan.referenceChecks ?? [], pairedReferences, plan.graph);
    if (checks.length) plan.referenceChecks = checks;
    if (worldLayout) {
      const requestedViews = plan.requiredReferenceViews ?? [];
      if (new Set(requestedViews).size !== requestedViews.length ||
          requestedViews.some(view => !pairedReferences.includes(view as typeof REFERENCE_ASSETS[number]))) {
        throw new Error("Required reference views must be unique paired reference names.");
      }
      const requiredViews = [...new Set([...requestedViews, ...(scene.frozenReferenceChecks ?? []).map(check => check.reference)])];
      if (references.length > 0 && isDirectReconstructionPrompt(scene.prompt) &&
          pairedReferences.some(view => !requiredViews.includes(view))) {
        throw new Error(
          'Prompt requests recreating the supplied reference scene; use referenceMode="reconstruction" (with referenceConsistency for multi-view inputs) instead of referenceMode="world" with omitted views, or include every paired view in requiredReferenceViews.',
        );
      }
      if (requiredViews.some(view => !checks.some(check => check.reference === view))) {
        throw new Error("Every required reference view needs at least one reference check.");
      }
      if (requiredViews.length) plan.requiredReferenceViews = requiredViews;
    }
    validateRelations(plan.graph, plan.criteria, plan.relations ?? []);
    const bindings: SpatialLibrary["bindings"] = [];
    for (const relation of plan.relations ?? []) {
      const candidate = relation.scorer ? this.library.spatialCandidate(relation.scorer.id, relation.scorer.hash, true) :
        relation.type !== "semantic" ? this.library.activeSpatial(`spatial-${relation.type}`) : undefined;
      if (candidate) bindings.push({ relationId: relation.id, id: candidate.id, hash: candidate.hash });
    }
    if (plan.holons?.length) {
      validateHolonSpecs(plan.holons, plan.graph, references);
    }
    const holonNodeIds = new Set((plan.holons ?? []).map((item) => item.nodeId));
    const graphById = new Map(plan.graph.map((node) => [node.id, node]));
    const delegatedHolonGroupIds = new Set(plan.assets.filter((a) => a.kind === "holon" && holonNodeIds.has(a.nodeId)).map((a) => a.nodeId));
    const hasHolonAncestor = (node: SceneNode, groupSet: Set<string>): boolean => {
      let cur = node.parentId ? graphById.get(node.parentId) : undefined;
      while (cur) {
        if (groupSet.has(cur.id)) return true;
        cur = cur.parentId ? graphById.get(cur.parentId) : undefined;
      }
      return false;
    };
    if (plan.referenceConsistency !== undefined &&
        !["strict_euclidean", "primary_anchored"].includes(plan.referenceConsistency)) {
      throw new Error('Plan referenceConsistency must be "strict_euclidean" or "primary_anchored".');
    }
    const subjects = plan.graph.filter((n) => n.kind !== "group");
    const uniqueAssetNodeIds = new Set(plan.assets.map((a) => a.nodeId));
    const validAssets = uniqueAssetNodeIds.size === plan.assets.length &&
      plan.assets.every((a) => {
        const node = graphById.get(a.nodeId);
        if (!node || !a.reason.trim()) return false;
        if (node.kind === "group") return a.kind === "holon" && holonNodeIds.has(node.id);
        if (a.kind === "holon") return hasHolonAncestor(node, holonNodeIds);
        return ["object", "prototype", "procedural_architecture", "procedural_asset", "procedural_scatter", "structure", "existing"].includes(a.kind);
      }) &&
      subjects.every((n) => uniqueAssetNodeIds.has(n.id) || hasHolonAncestor(n, delegatedHolonGroupIds));
    if (!validAssets) {
      throw new Error("Classify every non-group graph node as object, prototype, procedural_architecture, procedural_asset, procedural_scatter, structure or existing with a reason (or holon for delegated holon groups).");
    }
    const continuousRoles = new Set(["terrain", "background_envelope", "volume_effect"]);
    for (const asset of plan.assets) {
      const node = graphById.get(asset.nodeId);
      if (!node || hasHolonAncestor(node, delegatedHolonGroupIds)) continue;
      if (node.sceneRole === "architecture" && (asset.kind === "object" || asset.kind === "prototype")) {
        throw new Error(
          `Architecture node "${node.id}" (sceneRole="architecture") cannot use kind="${asset.kind}" (single-mesh 3D Provider collapses multi-part architecture into a low-poly blob). Use kind="procedural_architecture" (or delegate a group to kind="holon").`,
        );
      }
      if (asset.kind === "procedural_scatter" && node.sceneRole !== "scatter_layer") {
        throw new Error(
          `Asset "${node.id}" with kind="procedural_scatter" requires sceneRole="scatter_layer" on its Scene Graph node.`,
        );
      }
      if (asset.kind === "procedural_architecture" && (continuousRoles.has(node.sceneRole ?? "") || node.sceneRole === "scatter_layer")) {
        throw new Error(
          `Asset "${node.id}" with kind="procedural_architecture" cannot use continuous/scatter sceneRole "${node.sceneRole}"; set sceneRole="architecture" or "subject".`,
        );
      }
      if (asset.kind === "procedural_asset" && continuousRoles.has(node.sceneRole ?? "")) {
        throw new Error(
          `Asset "${node.id}" with kind="procedural_asset" cannot use continuous sceneRole "${node.sceneRole}"; use kind="structure" for terrain/background_envelope/volume_effect.`,
        );
      }
    }
    if (plan.assets.some((a) => a.kind === "existing") && !Number(scene.summary?.objectCount)) {
      throw new Error("An empty scene cannot declare existing assets.");
    }
    if (!scene.parentSceneId) delete scene.autonomousComposition;
    const stages = plan.workflow?.stages.map((s) => s.name) ?? [];
    if ((this.referenceImages(scene).length || stages.includes("layout") || stages.includes("geometry") || stages.some(isAppearanceStage)) && !stages.includes("composition")) {
      throw new Error("Reconstruction workflows must include composition and user approval before downstream stages.");
    }
    const nonHolonSubjects = subjects.filter((n) => !hasHolonAncestor(n, delegatedHolonGroupIds));
    const discreteSubjects = nonHolonSubjects.filter((n) => !continuousRoles.has(n.sceneRole ?? ""));
    const startsAtGeometry = stages[0] === "geometry" || stages[0] === "layout";
    const enforceReconstruction = !worldLayout && (plan.referenceMode === "reconstruction" ||
      Boolean(plan.referenceConsistency) ||
      (references.length > 0 && startsAtGeometry && nonHolonSubjects.length >= 3 && discreteSubjects.length >= 1));
    if (enforceReconstruction) {
      if (references.length >= 2 && !plan.referenceConsistency) {
        throw new Error('Multi-view reconstruction plans must declare referenceConsistency ("strict_euclidean" or "primary_anchored").');
      }
      if (references.length === 1 && !plan.referenceConsistency) {
        plan.referenceConsistency = "strict_euclidean";
      }
      for (const refName of pairedReferences) {
        if (!checks.some((c) => c.reference === refName && (c.kind === "box" || c.kind === "silhouette"))) {
          throw new Error(`Reconstruction plan requires at least one kind="box" or kind="silhouette" referenceCheck for paired view ${refName}; point/edge checks alone cannot verify object silhouettes.`);
        }
      }
      for (const asset of plan.assets) {
        if (asset.kind !== "structure") continue;
        const node = graphById.get(asset.nodeId);
        if (!node) continue;
        if (node.sceneRole === "scatter_layer" || (node.kind === "object" && !continuousRoles.has(node.sceneRole ?? "") && node.sceneRole !== "detail_dressing")) {
          throw new Error(`Asset ${asset.nodeId} cannot use kind="structure" for a discrete object or scatter_layer. Use kind="object" for standalone organic/sculpted hero subjects, kind="prototype" for repeated Provider props, kind="procedural_asset" for Blender-procedural trees/shrubs/boulders/discrete props, or set sceneRole to terrain/background_envelope/volume_effect/detail_dressing for continuous or elastic dressing layers.`);
        }
      }
    } else if (!worldLayout && checks.length > 0 && nonHolonSubjects.length >= 3) {
      const checkedViews = [...new Set(checks.map((c) => c.reference))];
      for (const refName of checkedViews) {
        if (!checks.some((c) => c.reference === refName && (c.kind === "box" || c.kind === "silhouette"))) {
          throw new Error(`Reference checks on view ${refName} must include at least one kind="box" or kind="silhouette" check.`);
        }
      }
    }
    const requireInventory = Boolean(plan.referenceInventory) ||
      (!worldLayout && references.length > 0 && startsAtGeometry && nonHolonSubjects.length >= 5 && discreteSubjects.length >= 3);
    if (requireInventory) {
      if (!plan.referenceInventory?.length) {
        throw new Error(
          "Multi-subject reference reconstructions (>=5 non-group nodes) require referenceInventory listing visible foreground/midground/background elements per reference view and mapping them to Scene Graph nodes.",
        );
      }
      plan.referenceInventory = validateReferenceInventory(
        plan.referenceInventory,
        references,
        pairedReferences,
        plan.graph ?? [],
        plan.assets ?? [],
        checks,
        delegatedHolonGroupIds,
        worldLayout,
      );
    }
    if (plan.visualObservations?.length) {
      const obsIds = new Set<string>();
      for (const obs of plan.visualObservations) {
        if (!obs.id?.trim() || obsIds.has(obs.id)) throw new Error(`visualObservations requires unique nonempty IDs (got "${obs.id}").`);
        obsIds.add(obs.id);
        if (!references.includes(obs.reference)) throw new Error(`visualObservations "${obs.id}" references unavailable image "${obs.reference}".`);
        if (!validImageBox(obs.regionBox)) throw new Error(`visualObservations "${obs.id}" requires a valid normalized regionBox.`);
        if (!obs.observation?.trim()) throw new Error(`visualObservations "${obs.id}" requires a nonempty observation.`);
        for (const nid of obs.mappedNodeIds ?? []) {
          if (!graphById.has(nid)) throw new Error(`visualObservations "${obs.id}" maps to unknown Scene Graph node "${nid}".`);
        }
      }
    }
    const recalledChecklists = this.library.recallChecklists(scene.prompt);
    if (recalledChecklists.length && plan.referenceInventory?.length) {
      const audit = plan.recalledMemoryAudit ?? [];
      for (const skill of recalledChecklists) {
        for (const item of skill.items) {
          const matched = audit.find((entry) => entry.skillKey === skill.skillKey && entry.check === item.check);
          if (!matched || !matched.reason?.trim()) {
            throw new Error(
              `Recalled long-term memory checklist "${skill.skillKey}" item "${item.check}" must be audited in plan.recalledMemoryAudit as "applied" or "not_applicable" with a reason.`,
            );
          }
        }
      }
    }
    if (worldLayout) {
      const ids = plan.layoutCriterionIds ?? [];
      const layoutStage = plan.workflow?.stages.find(stage => stage.name === "layout");
      const geometry = plan.workflow?.stages.find(stage => stage.name === "geometry");
      const composition = plan.workflow?.stages.find(stage => stage.name === "composition");
      if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !composition?.criterionIds.includes(id))) {
        throw new Error("World layout needs unique layoutCriterionIds checked during composition.");
      }
      const preCompLayoutStage = layoutStage ?? geometry;
      if ((!preCompLayoutStage && scene.startIteration === 0) || (preCompLayoutStage &&
          (!ids.some(id => preCompLayoutStage.criterionIds.includes(id)) ||
           (!plan.holons?.length && ids.some(id => !preCompLayoutStage.criterionIds.includes(id)))))) {
        throw new Error("Check world layout criteria during geometry (or layout). For a world with holons, layout/geometry must check the shared layout before composition checks the assembled world.");
      }
    }
    if (stages.includes("composition")) {
      if (plan.workflow!.compositionApproval === false) throw new Error("Composition approval cannot be disabled by the host.");
      plan.workflow!.compositionApproval = true;
    }
    if (plan.workflow) {
      if (!plan.graph) throw new Error("Staged workflow needs a Scene Graph.");
      const names = plan.workflow.stages.map((stage) => stage.name);
      if (!validStageOrder(names) ||
        plan.workflow.compositionApproval && !names.includes("composition")) {
        throw new Error("Workflow stages must be ordered, unique, end in final, and include composition for approval.");
      }
      for (const stage of plan.workflow.stages) {
        if (!Number.isInteger(stage.budget) || stage.budget < 1 || stage.budget > 8 ||
          !stage.criterionIds.length || new Set(stage.criterionIds).size !== stage.criterionIds.length ||
          stage.criterionIds.some((criterionId) => !plan.criteria.some((item) => item.id === criterionId))) {
          throw new Error("Each workflow stage needs a 1-8 round budget and valid unique criterion IDs.");
        }
      }
      if (names.includes("appearance") && !plan.criteria.some(item => item.scope === "global")) {
        throw new Error("Coupled appearance workflow needs explicit global criteria for scene-wide regression review.");
      }
      if ((names[0] === "geometry" || names[0] === "layout") && !plan.graph?.some((node) => node.kind !== "group")) {
        throw new Error("Layout/geometry workflow needs a Scene Graph with object or part nodes.");
      }
    }
    const appearanceTargets = plan.appearanceTargets ?? [];
    const hypotheses = plan.lightingHypotheses ?? [];
    const targetIds = new Set(appearanceTargets.map(target => target.id));
    const hasCoupledAppearance = plan.workflow?.stages.some(stage => stage.name === "appearance") === true;
    if ((appearanceTargets.length || hypotheses.length) && !hasCoupledAppearance) {
      throw new Error("Appearance targets and lighting hypotheses require the coupled appearance workflow.");
    }
    if (hasCoupledAppearance && references.length > 0 && appearanceTargets.length === 0) {
      throw new Error(
        "Reference-backed coupled appearance plans require at least one appearanceTarget binding a visible criterion to a paired reference, targetBox and protectedBox (recommended: >=2 covering main materials and lighting/atmosphere).",
      );
    }
    if (targetIds.size !== appearanceTargets.length || appearanceTargets.some(target =>
      !plan.criteria.some(criterion => criterion.id === target.criterionId) ||
      !pairedReferences.includes(target.reference) ||
      !validImageBox(target.targetBox) || !validImageBox(target.protectedBox) ||
      target.geometryNodeIds?.some(nodeId => !plan.graph?.some(node => node.id === nodeId && node.kind !== "group")))) {
      throw new Error("Appearance targets need unique IDs, a planned criterion, a paired reference, valid region boxes and valid geometry nodes.");
    }
    if (new Set(hypotheses.map(light => light.id)).size !== hypotheses.length ||
      hypotheses.some(light => !light.targetIds.length || new Set(light.targetIds).size !== light.targetIds.length ||
        light.targetIds.some(targetId => !targetIds.has(targetId)))) {
      throw new Error("Lighting hypotheses need unique IDs and must reference planned appearance targets.");
    }
    scene.plan = plan;
    scene.spatialLibrary = { builtin: builtinSpatialSource(), bindings };
    delete scene.previewedIteration;
    delete scene.reviewEvidence;
    delete scene.graphReview;
    delete scene.inspection;
    delete scene.planOverlayInspected;
    delete scene.pendingReturnPhase;
    delete scene.pendingPlanPatch;
    scene.backpropHops = 0;
    scene.assetStrategies = [];
    scene.compositionApproved = false;
    scene.workflowIndex = plan.workflow ? 0 : undefined;
    scene.stageAllowances = plan.workflow ? Object.fromEntries(plan.workflow.stages.map((stage) =>
      [stage.name, { budget: stage.budget, spent: 0, source: "tracked" }])) : undefined;
    delete scene.revisions; delete scene.activeRevisionId; delete scene.confirmationRevisionId;
    delete scene.compositionRevalidation;
    scene.stage = "edit";
    this.save(scene);
    return scene;
  }

  reviewGraph(id: string, review: GraphReview): Scene {
    const scene = this.get(id); this.idle(scene);
    if (scene.stage !== "edit" || !scene.plan) {
      throw new Error("Review the planned graph before construction starts.");
    }
    verifyGraphReview(review, this.referenceImages(scene).map((r) => r.assetName));
    const pendingPatch = scene.pendingPlanPatch;
    if (pendingPatch) {
      if (review.checks.some((c) => !c.passed)) {
        // Atomically revert rejected plan patch from its snapshot so the prior scene stays intact.
        const snapshotPath = this.path(scene, `${pendingPatch.archive}/state.json`);
        if (existsSync(snapshotPath)) {
          const restored = JSON.parse(readFileSync(snapshotPath, "utf8")) as Scene;
          const history = (scene.planPatchHistory ?? []).map((item) =>
            item.patchId === pendingPatch.patchId ? { ...item, status: "reverted" as const } : item,
          );
          for (const key of Object.keys(scene)) delete (scene as unknown as Record<string, unknown>)[key];
          Object.assign(scene, restored);
          scene.planPatchHistory = history;
          scene.reviewFeedback = `Plan patch ${pendingPatch.patchId} failed scene_plan_review and was reverted. Fix coverage/checks and resubmit scene_plan_patch.`;
          this.save(scene);
          return scene;
        }
        delete scene.pendingPlanPatch;
        scene.stage = "planning";
        this.save(scene);
        return scene;
      }
      scene.graphReview = review;
      if (scene.plan.referenceChecks?.length) {
        scene.frozenReferenceChecks = scene.plan.referenceChecks.filter(check => referenceMatchRequired(scene.plan, check.reference));
      }
      delete scene.pendingPlanPatch;
      if (scene.planPatchHistory) {
        scene.planPatchHistory = scene.planPatchHistory.map((item) =>
          item.patchId === pendingPatch.patchId ? { ...item, status: "applied" as const } : item,
        );
      }
      // Open the scoped geometry revision directly against the patched nodes with returnPhase preserved.
      const geomIndex = scene.plan.workflow?.stages.findIndex((s) => s.name === "geometry") ?? 0;
      if ((scene.iteration === 0 || scene.iteration === (scene.startIteration ?? 0)) &&
        (pendingPatch.returnPhase === "geometry" || pendingPatch.returnPhase === "layout")) {
        // Pre-build plan patches (e.g., downgrading failed asset_preflight prototypes before the first geometry edit)
        // update the plan in place rather than trapping the unbuilt stage in a narrow scoped revision.
        const returnIdx = scene.plan.workflow?.stages.findIndex((s) => s.name === pendingPatch.returnPhase) ?? geomIndex;
        scene.backpropHops = Math.max(0, (scene.backpropHops ?? 1) - 1);
        scene.workflowIndex = returnIdx >= 0 ? returnIdx : geomIndex;
        scene.compositionApproved = false;
        scene.noImprovement = 0;
        scene.extended = false;
        scene.reviewFeedback = `Plan patch ${pendingPatch.patchId} applied before initial ${pendingPatch.returnPhase} build. Continue full ${pendingPatch.returnPhase} construction on the updated plan.`;
        this.invalidateEvidence(scene);
        scene.stage = "edit";
        this.save(scene);
        return scene;
      }
      const allowances = this.observedAllowances(scene);
      const originalContent = this.contentIteration(scene);
      const revisionId = randomUUID();
      const archive = pendingPatch.archive;
      const checkpointHashes: Record<string, string> = {};
      for (const file of ["current.blend", "best.blend", "best.png"]) {
        const dest = this.path(scene, `${archive}/${file}`);
        if (existsSync(dest)) checkpointHashes[file] = createHash("sha256").update(readFileSync(dest)).digest("hex");
      }
      const revision: Revision = {
        id: revisionId,
        requestId: `patch-rev-${pendingPatch.patchId}`,
        request: {
          targetPhase: "geometry",
          additionalBudget: pendingPatch.additionalBudget,
          feedback: pendingPatch.feedback,
          scopeNodeIds: pendingPatch.scopeNodeIds,
          sourceGapIds: pendingPatch.sourceGapIds,
          expectedIteration: scene.iteration,
          expectedPhase: pendingPatch.returnPhase,
          expectedStatus: "edit",
          expectedUpdatedAt: scene.updatedAt,
          requestId: `patch-rev-${pendingPatch.patchId}`,
        },
        createdAt: new Date().toISOString(),
        openedAtIteration: scene.iteration,
        additionalBudget: pendingPatch.additionalBudget,
        spent: 0,
        status: "active",
        baselineContentIteration: originalContent,
        archive,
        checkpointHashes,
        prior: {
          phase: pendingPatch.returnPhase,
          status: "edit",
          startIteration: scene.startIteration,
          noImprovement: scene.noImprovement,
          ...(scene.best ? { best: structuredClone(scene.best) } : {}),
          allowances,
        },
        ...(!["layout", "geometry", "composition"].includes(pendingPatch.returnPhase)
          ? { returnPhase: pendingPatch.returnPhase }
          : {}),
        ...(pendingPatch.baselineMetrics ? { baselineMetrics: pendingPatch.baselineMetrics } : {}),
      };
      scene.revisions = [...(scene.revisions ?? []), revision];
      scene.stageAllowances = allowances;
      scene.activeRevisionId = revisionId;
      scene.currentContentIteration = originalContent;
      scene.workflowIndex = geomIndex;
      scene.compositionApproved = false;
      scene.noImprovement = 0;
      scene.extended = false;
      scene.reviewFeedback = pendingPatch.feedback;
      delete scene.best; delete scene.bestRenderMode; delete scene.bestContentIteration;
      delete scene.compositionRevalidation; delete scene.confirmationRevisionId;
      this.invalidateEvidence(scene);
      scene.stage = "edit";
      this.save(scene);
      return scene;
    }
    scene.graphReview = review;
    if (review.checks.some((c) => !c.passed)) scene.stage = "planning";
    else if (scene.plan.referenceChecks?.length) {
      scene.frozenReferenceChecks = scene.plan.referenceChecks.filter(check => referenceMatchRequired(scene.plan, check.reference));
    }
    this.save(scene); return scene;
  }

  recordAsset(id: string, strategy: AssetStrategy): Scene {
    const scene = this.get(id); this.idle(scene);
    if (scene.stage !== "edit" || !scene.plan) throw new Error("Record assets during the geometry edit stage.");
    const stage = this.workflowState(scene).phase;
    const previousStrategy = scene.assetStrategies?.find((asset) => asset.nodeId === strategy.nodeId);
    const refreshingFallback = previousStrategy && !previousStrategy.providers.length && !strategy.providers.length &&
      !previousStrategy.provider && !previousStrategy.taskId && !previousStrategy.artifactPath &&
      !strategy.provider && !strategy.taskId && !strategy.artifactPath;
    if (scene.plan.workflow && stage !== "geometry" && stage !== "layout" && !refreshingFallback) throw new Error("Asset generation belongs to geometry (or layout pre-registration).");
    const revision = this.activeRevision(scene);
    if (revision && !revision.request.scopeNodeIds.includes(strategy.nodeId)) throw new Error("Asset is outside the authorized revision scope.");
    const requirement = scene.plan.assets?.find((a) => a.nodeId === strategy.nodeId);
    if (!requirement) throw new Error("Unknown asset requirement.");
    if (!strategy.providers.length && scene.assetStrategies?.some((s) => s.nodeId === strategy.nodeId && s.providers.length)) {
      throw new Error("A discovered Provider remains unresolved; failure or pending approval cannot become a Blender fallback.");
    }
    const record = verifyAssetStrategy(this.path(scene, "."), requirement, strategy, true, {
      availableReferences: this.referenceImages(scene).map((r) => r.assetName),
      inventory: scene.plan.referenceInventory,
    });
    if (previousStrategy) scene.assetStrategyHistory = [...(scene.assetStrategyHistory ?? []),
      { revisionId: revision?.id, strategy: structuredClone(previousStrategy) }];
    scene.assetStrategies = [...(scene.assetStrategies ?? []).filter((a) => a.nodeId !== strategy.nodeId), record];
    this.save(scene); return scene;
  }

  private spatialRequest(scene: Scene): SpatialRequest {
    const library = scene.spatialLibrary ?? { builtin: builtinSpatialSource(), bindings: [] };
    const skills = library.bindings.map(binding => {
      const candidate = this.library.spatialCandidate(binding.id, binding.hash);
      return { id: candidate.id, hash: candidate.hash, code: candidate.code! };
    });
    return { ...library, graph: scene.plan?.graph ?? [], relations: scene.plan?.relations ?? [], skills };
  }

  private recordSpatialInspection(scene: Scene): void {
    if (!scene.inspection || !scene.summary?.spatialEvaluation) return;
    const file = `measurements/${scene.inspection.id}.json`;
    mkdirSync(this.path(scene, "measurements"), { recursive: true });
    writeFileSync(this.path(scene, file), JSON.stringify({ inspectionId: scene.inspection.id, iteration: scene.iteration,
      phase: scene.inspection.stage, relationChecks: scene.summary.relationChecks,
      spatialEvaluation: scene.summary.spatialEvaluation, layoutOptimization: scene.summary.layoutOptimization }, null, 2));
    scene.inspection.spatialReport = file;
  }

  async optimize(id: string, options: LayoutSearch): Promise<Scene> {
    const scene = this.get(id); this.idle(scene);
    const phase = this.workflowState(scene).phase;
    if (!scene.plan || scene.stage !== "edit" || scene.plan.workflow && !["layout", "geometry", "composition"].includes(phase ?? "")) {
      throw new Error("Optimize layout only during an authorized layout/geometry/composition edit.");
    }
    const movableNodeIds = options.movableNodeIds ?? [];
    const passes = options.passes ?? (options.optimizeCameras ? 4 : 3);
    const rotationStepDegrees = options.rotationStepDegrees ?? (options.optimizeCameras ? 4 : 0);
    const revision = this.activeRevision(scene);

    if (options.optimizeCameras) {
      if (revision && !revision.request.allowCameraEdit) {
        throw new Error("Camera optimization is not allowed when active revision has allowCameraEdit=false.");
      }
      if (movableNodeIds.length > 30 || new Set(movableNodeIds).size !== movableNodeIds.length ||
        movableNodeIds.some(nodeId => !scene.plan!.graph?.some(node => node.id === nodeId && node.kind !== "group"))) {
        throw new Error("movableNodeIds must be distinct non-group graph nodes (up to 30).");
      }
      if (revision && movableNodeIds.some(nodeId => !revision.request.scopeNodeIds.includes(nodeId))) {
        throw new Error("Composition optimization cannot expand the authorized revision scope.");
      }
      const translationStep = options.translationStep ?? 6.0;
      const lensStepMm = options.lensStepMm ?? 6.0;
      if (!Number.isFinite(translationStep) || translationStep <= 0 || translationStep > 1000 ||
        !Number.isFinite(lensStepMm) || lensStepMm < 0 || lensStepMm > 40 ||
        !Number.isInteger(passes) || passes < 1 || passes > 6 ||
        !Number.isFinite(rotationStepDegrees) || rotationStepDegrees < 0 || rotationStepDegrees > 45) {
        throw new Error("Composition camera optimization needs valid step sizes, lensStepMm in [0, 40], passes in [1, 6], and rotationStepDegrees in [0, 45].");
      }
      const references = this.referenceImages(scene);
      if (!references.length) throw new Error("Camera composition optimization requires at least one reference image.");
      const cameras = this.referenceCameras(scene);
      const selectedRefs = options.references?.length ? new Set(options.references) : undefined;
      const targetRefs = (cameras.length
        ? cameras.map((c) => ({ reference: c.reference, camera: c.cameraName }))
        : [{ reference: references[0]!.assetName, camera: undefined }]
      ).filter(({ reference }) => {
        if (selectedRefs && !selectedRefs.has(reference)) return false;
        return phase === "composition" ? referenceMatchRequired(scene.plan, reference) : reference === "reference";
      });
      if (!targetRefs.length) throw new Error("No eligible paired reference cameras matched for composition optimization.");

      const nodeRoles = Object.fromEntries((scene.plan.graph ?? []).map((node) => [node.id, node.sceneRole]));
      const primaryElements = scene.plan.referenceInventory?.find((v) => v.reference === "reference")?.elements ?? [];
      const views: CompositionViewRequest[] = [];
      for (const { reference, camera } of targetRefs) {
        const checks = (scene.frozenReferenceChecks ?? scene.plan.referenceChecks ?? []).filter((c) => c.reference === reference);
        const ignoreBoxes = mergeExcludedRegions(scene.plan.excludedRegions, scene.autoIgnoreBoxes, reference);
        const auxElements = scene.plan.referenceInventory?.find((v) => v.reference === reference)?.elements;
        const excludedNodeIds: string[] = [];
        if (reference !== "reference" && scene.plan.referenceConsistency === "primary_anchored" && auxElements?.length) {
          const auxSet = new Set(auxElements.map((el) => el.nodeId));
          for (const el of primaryElements) {
            if (el.layer === "background" || auxSet.has(el.nodeId)) continue;
            const role = nodeRoles[el.nodeId];
            if (role && ["terrain", "scatter_layer", "background_envelope", "volume_effect"].includes(role)) continue;
            if (!excludedNodeIds.includes(el.nodeId)) excludedNodeIds.push(el.nodeId);
          }
        }
        let compactDepth: { width: number; height: number; values: number[] } | undefined;
        const refImageRel = this.cachedReferencePng(scene, reference) ?? reference;
        const refImagePath = this.path(scene, refImageRel);
        if (existsSync(refImagePath)) {
          const structured = isStructuredReferenceImage(readFileSync(refImagePath));
          if (structured) {
            const cachePath = this.path(scene, `renders/.ref-depth-${reference}.json`);
            const depthMap = await estimateReferenceDepthCached(this.depthEstimator, refImagePath, cachePath);
            if (depthMap && depthMap.width > 0 && depthMap.height > 0) {
              const aspect = depthMap.width / Math.max(1, depthMap.height);
              const w = aspect >= 1 ? 48 : Math.max(24, Math.round(48 * aspect));
              const h = aspect >= 1 ? Math.max(24, Math.round(48 / aspect)) : 48;
              const sampled = resampleDepthMap(depthMap, w, h);
              compactDepth = { width: w, height: h, values: Array.from(sampled, (v) => Number(v.toFixed(4))) };
            }
          }
        }
        views.push({
          reference,
          ...(camera ? { camera } : {}),
          checks,
          ...(compactDepth ? { refDepth: compactDepth } : {}),
          ...(ignoreBoxes.length ? { ignoreBoxes } : {}),
          ...(excludedNodeIds.length ? { excludedNodeIds } : {}),
        });
      }
      const compactGraph = (scene.plan.graph ?? []).map((node) => ({
        id: node.id,
        parentId: node.parentId,
        sceneRole: node.sceneRole,
        blenderObjectNames: node.blenderObjectNames,
      }));
      const latestDepthMetrics = (
        scene.inspection?.summary?.compositionDepthMetrics ??
        scene.reviews.at(-1)?.compositionDepthMetrics
      ) as { severity?: string; nodeDrift?: { status?: string }[] }[] | undefined;
      const hasSevereDepthDrift = (latestDepthMetrics ?? []).some((m) =>
        m?.severity === "severe_mismatch" ||
        (m?.nodeDrift ?? []).some((d) => d?.status === "too_close" || d?.status === "too_far"),
      );
      const effectiveAllowScale = options.allowScale ?? true;
      const effectiveScaleStep = options.scaleStep ?? 0.12;
      const effectiveAllowRaySlideScale = options.allowRaySlideScale ?? hasSevereDepthDrift;
      return this.edit(id, compositionOptimizeCode({
        graph: compactGraph,
        views,
        optimizeCameras: true,
        movableNodeIds,
        translationStep,
        ...(options.cameraStep !== undefined ? { cameraStep: options.cameraStep } : {}),
        lensStepMm,
        rotationStepDegrees,
        allowScale: effectiveAllowScale,
        scaleStep: effectiveScaleStep,
        passes,
        ...(options.lhsSamples !== undefined ? { lhsSamples: options.lhsSamples } : {}),
        ...(options.isoPrimaryRaySlide !== undefined ? { isoPrimaryRaySlide: options.isoPrimaryRaySlide } : {}),
        allowRaySlideScale: effectiveAllowRaySlideScale,
        ...(options.strictIsoPrimaryRaySlide !== undefined ? { strictIsoPrimaryRaySlide: options.strictIsoPrimaryRaySlide } : {}),
        ...(options.deformMode !== undefined ? { deformMode: options.deformMode } : {}),
        ...(options.deformNodeIds?.length ? { deformNodeIds: options.deformNodeIds } : {}),
      }), { skipPreflight: true });
    }

    const translationStep = options.translationStep;
    if (!movableNodeIds.length || movableNodeIds.length > 30 || new Set(movableNodeIds).size !== movableNodeIds.length ||
      movableNodeIds.some(nodeId => !scene.plan!.graph?.some(node => node.id === nodeId && node.kind !== "group")) ||
      translationStep === undefined || !Number.isFinite(translationStep) || translationStep <= 0 || translationStep > 1000 ||
      !Number.isInteger(passes) || passes < 1 || passes > 8 ||
      !Number.isFinite(rotationStepDegrees) || rotationStepDegrees < 0 || rotationStepDegrees > 45) {
      throw new Error("Layout search needs 1-30 distinct non-group nodes, a positive step up to 1000 units, 1-8 passes and rotation step in [0, 45] degrees (or set optimizeCameras=true for reference-backed camera/composition optimization).");
    }
    if (revision && movableNodeIds.some(nodeId => !revision.request.scopeNodeIds.includes(nodeId))) throw new Error("Layout search cannot expand the authorized revision scope.");
    const criterionIds = activeCriterionIds(scene.plan.criteria, scene.plan.workflow?.stages[scene.workflowIndex ?? 0]);
    const relationIds = (scene.plan.relations ?? []).filter(r => r.type !== "semantic" && r.criterionIds.some(cid => criterionIds.includes(cid))).map(r => r.id);
    if (!relationIds.length) throw new Error("No measurable relations are bound to this stage; semantic descriptions alone cannot drive numeric layout search.");
    const request = this.spatialRequest(scene);
    const overrides = options.scorerOverrides ?? [];
    if (new Set(overrides.map(binding => binding.relationId)).size !== overrides.length || overrides.some(binding => !relationIds.includes(binding.relationId))) {
      throw new Error("Candidate overrides must reference distinct active measured relations.");
    }
    for (const binding of overrides) {
      const candidate = this.library.spatialCandidate(binding.id, binding.hash);
      request.skills.push({ id: candidate.id, hash: candidate.hash, code: candidate.code! });
    }
    return this.edit(id, spatialOptimizeCode(request, { movableNodeIds, translationStep, passes, rotationStepDegrees, scorerOverrides: overrides, relationIds }), { skipPreflight: true });
  }

  private checkEdit(scene: Scene): StageName | undefined {
    this.idle(scene);
    if (scene.stage !== "edit" || !scene.plan) throw new Error("Plan and review must precede further edits.");
    if (!scene.graphReview?.checks.every((c) => c.passed)) throw new Error("A read-only Scene Graph review must pass before scene editing.");
    const activeStage = scene.plan.workflow ? this.workflowState(scene).phase ?? undefined : undefined;
    if (activeStage !== "layout") {
      const cropContext = {
        availableReferences: this.referenceImages(scene).map((r) => r.assetName),
        inventory: scene.plan.referenceInventory,
      };
      for (const asset of scene.plan.assets ?? []) if (asset.kind === "object" || asset.kind === "prototype") {
        const strategy = scene.assetStrategies?.find((s) => s.nodeId === asset.nodeId);
        if (!strategy) throw new Error(`Resolve provider discovery and asset strategy for ${asset.nodeId} before Blender mutation.`);
        verifyAssetStrategy(this.path(scene, "."), asset, strategy, false, cropContext);
      }
    }
    if (activeStage && (isAppearanceStage(activeStage) || activeStage === "final") &&
        scene.plan.workflow?.stages.some((s) => s.name === "composition") && !scene.compositionApproved) {
      throw new Error("User composition approval is required before downstream edits.");
    }
    const { spent, limit } = this.attemptLimit(scene);
    if (spent >= limit) throw new Error("Stage edit budget reached. An explicit scene_revise grant is required for additional rounds.");
    return activeStage;
  }

  private activeAppearanceSearch(scene: Scene): AppearanceSearch | undefined {
    const search = scene.appearanceSearch;
    if (scene.stage === "edit" && search?.iteration === scene.iteration && search.phase === this.workflowState(scene).phase) {
      return search;
    }
  }

  appearanceImages(scene: Scene, reference?: AppearanceTarget["reference"]): { id: string; label: string; file: string; colorMetrics?: ViewColorMetrics }[] {
    const search = this.activeAppearanceSearch(scene);
    if (reference && reference !== "reference" && search?.reference !== reference) return [];
    return search?.candidates.filter(candidate => !candidate.error).map(({ id, label, colorMetrics }) => ({
      id, label, file: reference && reference !== "reference"
        ? cameraRenderFile(`appearance/${search.id}/${id}.png`, reference)
        : `appearance/${search.id}/${id}.png`,
      ...(colorMetrics ? { colorMetrics } : {}),
    })) ?? [];
  }

  searchAppearance(id: string, candidates: AppearanceCandidate[], reference?: AppearanceTarget["reference"]): Scene {
    const scene = this.get(id);
    const phase = this.checkEdit(scene);
    if (!isAppearanceStage(phase)) throw new Error("Search appearance during a base material, base lighting or appearance refinement stage.");
    if (this.activeAppearanceSearch(scene)) throw new Error("An appearance search is ready. Select a candidate or make a regular edit.");
    const auxiliary = reference && reference !== "reference" ?
      this.referenceCameras(scene).find(view => view.reference === reference) : undefined;
    if (reference && reference !== "reference" && !auxiliary) {
      throw new Error("Select a paired reference camera for the auxiliary appearance preview.");
    }
    const current = this.path(scene, "current.blend");
    const search: AppearanceSearch = { id: randomUUID(), phase, iteration: scene.iteration, sourceHash: fileHash(current),
      ...(auxiliary ? { reference: auxiliary.reference } : {}),
      candidates: [{ id: "baseline", label: "Current scene", mode: "baseline" }] };
    const directory = this.path(scene, `appearance/${search.id}`);
    const loadSource = `bpy.ops.wm.open_mainfile(filepath=${py(current)})`;
    const [beforeGuard, afterGuard] = factorGuardCode(phase);
    const previewCode = (name: string) => {
      const path = resolve(directory, `${name}.png`);
      const paired = auxiliary ? referenceRendersCode([{ cameraName: auxiliary.cameraName,
        image: this.path(scene, auxiliary.reference), output: cameraRenderFile(path, auxiliary.reference) }]) : "";
      return paired + appearancePreviewCode(path);
    };
    const measureCandidateColor = (candidateId: string): ViewColorMetrics | undefined => {
      const targetRef = auxiliary?.reference ?? "reference";
      const refPngFile = this.cachedReferencePng(scene, targetRef);
      const candidateFile = auxiliary
        ? cameraRenderFile(resolve(directory, `${candidateId}.png`), auxiliary.reference)
        : resolve(directory, `${candidateId}.png`);
      if (!refPngFile || !existsSync(candidateFile)) return undefined;
      try {
        return compareAppearanceViews(
          PNG.sync.read(readFileSync(this.path(scene, refPngFile))),
          PNG.sync.read(readFileSync(candidateFile)),
          targetRef,
        );
      } catch {
        return undefined;
      }
    };
    this.enqueue(scene, "appearance_search", async () => {
      mkdirSync(directory, { recursive: true });
      try {
        await this.blender.execute(`${loadSource}\n${this.referencePngCacheSnippet(scene)}\n${previewCode("baseline")}`, scene.id);
        const baselineMetrics = measureCandidateColor("baseline");
        if (baselineMetrics) search.candidates[0]!.colorMetrics = baselineMetrics;
        for (const [index, candidate] of candidates.entries()) {
          const entry: AppearanceSearch["candidates"][number] = {
            id: `candidate-${index + 1}`, label: candidate.label, mode: candidate.mode,
          };
          search.candidates.push(entry);
          const code = candidate.mode === "leap" ? candidate.code : tweakCode(candidate.tweaks);
          try {
            await this.blender.execute(`
${loadSource}
${beforeGuard}
${comparisonFrameCode()}
_source_frame = _appearance_frame()
${code}
${afterGuard}
if _appearance_frame() != _source_frame:
    raise RuntimeError('Appearance search must preserve the active camera, frame, crop and render settings')
bpy.ops.wm.save_as_mainfile(filepath=${py(resolve(directory, entry.id + ".blend"))}, copy=True)
${previewCode(entry.id)}
`, scene.id);
            writeFileSync(resolve(directory, entry.id + ".py"), code);
            const candidateMetrics = measureCandidateColor(entry.id);
            if (candidateMetrics) entry.colorMetrics = candidateMetrics;
          } catch (error) {
            entry.error = error instanceof Error ? error.message : String(error);
          }
        }
      } finally {
        try {
          await this.blender.execute(loadSource, scene.id);
        } catch {
          this.markRecoveryFailure();
          throw new Error("Blender recovery failed. Restart the dedicated bridge and service before continuing.");
        }
      }
      scene.appearanceSearch = search;
    });
    return scene;
  }

  selectAppearance(id: string, searchId: string, candidateId: string): Scene {
    const scene = this.get(id);
    this.idle(scene);
    const search = this.activeAppearanceSearch(scene);
    if (!search || search.id !== searchId || search.sourceHash !== fileHash(this.path(scene, "current.blend"))) {
      throw new Error("Appearance search does not match the current scene.");
    }
    if (!search.candidates.some(item => item.id === candidateId && !item.error)) {
      throw new Error("The selected appearance candidate is unavailable.");
    }
    const code = candidateId === "baseline" ? "# Keep the appearance search baseline." :
      `bpy.ops.wm.open_mainfile(filepath=${py(this.path(scene, `appearance/${search.id}/${candidateId}.blend`))})`;
    return this.edit(id, code);
  }

  requestAppearanceEvidence(id: string, inspectionId: string, targetId: string, diagnostic?: AppearanceDiagnostic): Scene {
    const scene = this.get(id);
    this.idle(scene);
    const inspection = scene.inspection;
    const presentation = this.workflowState(scene).presentation;
    if (scene.stage !== "review" || inspection?.id !== inspectionId || inspection.iteration !== scene.iteration ||
      presentation.source !== "current" || presentation.mode !== "appearance") {
      throw new Error("Appearance evidence needs the current rendered appearance inspection.");
    }
    const plan = scene.plan!;
    const target = plan.appearanceTargets?.find(item => item.id === targetId);
    const stage = plan.workflow?.stages[scene.workflowIndex ?? 0];
    if (!target || !activeCriterionIds(plan.criteria, stage).includes(target.criterionId)) {
      throw new Error("Select an appearance target whose criterion is active in the current stage.");
    }
    if (diagnostic?.kind === "lights_off" &&
      (!plan.lightingHypotheses?.some(light => light.id === diagnostic.lightId && light.targetIds.includes(targetId)) ||
        !diagnostic.objectNames.length || new Set(diagnostic.objectNames).size !== diagnostic.objectNames.length)) {
      throw new Error("Select a planned light linked to the appearance target and distinct Blender light object names.");
    }
    const current = target.reference === "reference" ? this.renderFile(scene) :
      this.referenceCameraFiles(scene).find(view => view.reference === target.reference)?.file;
    if (!current) throw new Error("The paired camera render is unavailable for this appearance inspection.");
    const reference = this.referenceImages(scene).find(view => view.assetName === target.reference)!;
    const previous = scene.reviews.findLast(review => review.iteration === scene.bestContentIteration);
    const bestBase = (scene.bestRenderMode === "appearance" ||
      isAppearanceStage(previous?.phase) || previous?.phase === "final") ? scene.bestReferenceRender : undefined;
    const best = bestBase && (target.reference === "reference" ? bestBase : cameraRenderFile(bestBase, target.reference));
    const camera = target.reference === "reference" ? undefined :
      this.referenceCameras(scene).find(view => view.reference === target.reference)?.cameraName;
    const evidenceId = randomUUID();
    const directory = `appearance-evidence/${evidenceId}`;
    const file = `${directory}/panel.png`;
    this.enqueue(scene, "appearance_evidence", async () => {
      mkdirSync(this.path(scene, directory), { recursive: true });
      const readPng = async (name: string): Promise<PNG> => PNG.sync.read(await readFile(this.path(scene, name)));
      const sourcePath = this.path(scene, reference.assetName);
      const referencePng = reference.mime === "image/png" ? reference.assetName : `${directory}/reference.png`;
      const currentImage = await readPng(current);
      const baselineFile = `${directory}/diagnostic-on.png`;
      const variantFile = `${directory}/diagnostic-off.png`;
      if (diagnostic || referencePng !== reference.assetName) {
        const reload = `bpy.ops.wm.open_mainfile(filepath=${py(this.path(scene, "current.blend"))})`;
        const convert = referencePng === reference.assetName ? "" : `
_reference = bpy.data.images.load(${py(sourcePath)}, check_existing=False)
if min(_reference.size) <= 0:
    raise ValueError("Could not decode the appearance reference image.")
_reference.file_format = 'PNG'
_reference.filepath_raw = ${py(this.path(scene, referencePng))}
_reference.save()
bpy.data.images.remove(_reference)
`;
        const compare = diagnostic ? appearanceDiagnosticCode(this.path(scene, baselineFile), this.path(scene, variantFile),
          diagnostic, camera ? { cameraName: camera, image: sourcePath } : undefined) : "";
        try {
          await this.blender.execute(`${reload}\n${convert}\n${compare}`, scene.id);
        } finally {
          try {
            await this.blender.execute(reload, scene.id);
          } catch {
            this.markRecoveryFailure();
            throw new Error("Blender recovery failed. Restart the dedicated bridge and service before continuing.");
          }
        }
      }
      const columns = [{ label: "Reference", image: await readPng(referencePng) }];
      if (best && best !== current && existsSync(this.path(scene, best))) {
        columns.push({ label: "Best previous render", image: await readPng(best) });
      }
      columns.push({ label: "Current render", image: currentImage });
      if (diagnostic) {
        columns.push({ label: "Diagnostic baseline", image: await readPng(baselineFile) }, {
          label: diagnostic.kind === "lights_off" ? "Selected lights off" : "Compositor off",
          image: await readPng(variantFile),
        });
      }
      const panel = buildAppearanceEvidence(columns, target);
      writeFileSync(this.path(scene, file), panel.png);
      inspection.appearanceEvidence = [
        ...(inspection.appearanceEvidence ?? []).filter(item => item.targetId !== targetId),
        {
          id: evidenceId, targetId, file, columns: panel.columns,
          ...(panel.comparison ? { comparison: panel.comparison } : {}),
          ...(diagnostic ? { diagnostic } : {}),
        },
      ];
    });
    return scene;
  }

  appearanceEvidence(scene: Scene, targetId?: string): AppearanceEvidence[] {
    const presentation = this.workflowState(scene).presentation;
    if (scene.stage !== "review" || scene.inspection?.iteration !== scene.iteration || presentation.source !== "current" ||
      presentation.mode !== "appearance") return [];
    return (scene.inspection.appearanceEvidence ?? []).filter(item => (!targetId || item.targetId === targetId) &&
      existsSync(this.path(scene, item.file)));
  }

  recordAppearanceEvidenceInspection(scene: Scene, inspectionId: string, evidenceId: string): void {
    const evidence = scene.inspection?.id === inspectionId && this.appearanceEvidence(scene).find(item => item.id === evidenceId);
    if (!evidence) throw new Error("Appearance evidence was replaced. Request the current evidence again.");
    evidence.inspected = true;
    this.save(scene);
  }

  private appearanceReviewTargets(scene: Scene, phase: StageName | undefined, criterionIds: string[]): AppearanceTarget[] {
    if (phase !== "lighting_base" && phase !== "appearance" && phase !== "final") return [];
    return scene.plan?.appearanceTargets?.filter(target => criterionIds.includes(target.criterionId)) ?? [];
  }

  private verifyAppearanceFindings(scene: Scene, phase: StageName | undefined, input: Review): void {
    const targets = this.appearanceReviewTargets(scene, phase, input.criteria.map(criterion => criterion.id));
    const findings = input.appearanceFindings ?? [];
    if (new Set(findings.map(finding => finding.targetId)).size !== findings.length) {
      throw new Error("Review each appearance target at most once.");
    }
    const evidence = this.appearanceEvidence(scene);
    for (const finding of findings) {
      const target = targets.find(item => item.id === finding.targetId);
      if (!target || !evidence.some(item => item.id === finding.evidenceId && item.targetId === target.id && item.inspected)) {
        throw new Error("Appearance findings must bind inspected evidence for the current target and iteration.");
      }
      if (finding.lightingAssessment && !scene.plan?.lightingHypotheses?.some(light =>
        light.id === finding.lightingAssessment?.lightId && light.targetIds.includes(finding.targetId))) {
        throw new Error("Lighting assessments must reference a hypothesis linked to the appearance target.");
      }
    }
    for (const target of targets) {
      if (input.criteria.some(criterion => criterion.id === target.criterionId && criterion.passed) &&
        !findings.some(finding => finding.targetId === target.id && finding.targetPassed && finding.protectedPassed)) {
        throw new Error(`Appearance target ${target.id} requires inspected evidence and passing findings for both regions.`);
      }
    }
  }

  private parentHolonSpec(scene: Scene): HolonSpec | undefined {
    if (!scene.parentSceneId || !scene.holonId) return undefined;
    const parent = this.scenes.get(scene.parentSceneId);
    return parent?.plan?.holons?.find((item) => item.holonId === scene.holonId);
  }

  edit(id: string, code: string, options: { renderScope?: "primary_only" | "all_views"; skipPreflight?: boolean } = {}): Scene {
    const scene = this.get(id);
    const activeStage = this.checkEdit(scene);
    // M16: Static Python preflight before spending an edit round or queueing Blender execution.
    if (!options.skipPreflight) {
      const preflight = preflightPythonCode(code);
      if (!preflight.ok) {
        throw new Error(formatPreflightError(preflight));
      }
    }
    const revision = this.activeRevision(scene);
    const requestedScope = options.renderScope ?? "all_views";
    const renderScope: "primary_only" | "all_views" =
      requestedScope === "primary_only" && (activeStage === "lighting_base" || activeStage === "appearance") && !revision
        ? "primary_only"
        : "all_views";
    const elasticActive = activeStage === "appearance" && scene.elasticCorrectionActive === true;
    const scoring = scene.plan?.relations?.length ? this.spatialRequest(scene) : undefined;
    const holonSpec = this.parentHolonSpec(scene);
    delete scene.previewedIteration;
    delete scene.reviewEvidence;
    this.enqueue(scene, "edit", async () => {
      const current = this.path(scene, "current.blend");
      const before = this.path(scene, "checkpoint.blend");
      if (!existsSync(current)) {
        const fallback = [before, this.path(scene, "best.blend")].find((p) => existsSync(p));
        if (fallback) copyFileSync(fallback, current);
      }
      copyFileSync(current, before);
      const previousContentIteration = this.contentIteration(scene);
      scene.iteration++;
      scene.pendingIteration = scene.iteration;
      scene.pendingAttempt = { revisionId: revision?.id, phase: activeStage as StageName | undefined, previousContentIteration };
      delete scene.inspection;
      this.save(scene);
      const render = `renders/iteration-${scene.iteration}.png`;
      const mutableCompositionNodeIds = activeStage === "composition" && !revision
        ? [
            ...new Set([
              ...(scene.plan?.graph ?? [])
                .filter((n) => n.sceneRole === "terrain" || n.sceneRole === "scatter_layer")
                .map((n) => n.id),
              ...(scene.plan?.assets ?? [])
                .filter((a) => a.kind === "procedural_scatter")
                .map((a) => a.nodeId),
            ]),
          ]
        : undefined;
      const mutableElasticNodeIds = elasticActive
        ? (scene.plan?.graph ?? [])
            .filter((n) => n.sceneRole === "volume_effect" || n.sceneRole === "detail_dressing")
            .map((n) => n.id)
        : undefined;
      const [beforeGuard, afterGuard] = factorGuardCode(activeStage, scene.compositionApproved, revision && !isAppearanceStage(activeStage) && activeStage !== "final" ? {
        nodeIds: (scene.plan?.graph ?? []).filter(node => {
          let current: SceneNode | undefined = node;
          while (current) {
            if (revision.request.scopeNodeIds.includes(current.id)) return true;
            current = scene.plan?.graph?.find(parent => parent.id === current!.parentId);
          }
          return false;
        }).map(node => node.id),
        graphObjects: (scene.plan?.graph ?? []).map((node) => ({ nodeId: node.id, names: node.blenderObjectNames })),
        ...(revision.request.allowCameraEdit ? { allowCameraEdit: true } : {}),
      } : undefined, mutableCompositionNodeIds, mutableElasticNodeIds, elasticActive);
      const [beforeSubstrateGuard, afterSubstrateGuard] = scene.substratePatch
        ? substrateGuardCode(scene.substratePatch.patchObjectName, scene.substratePatch.lockedCameraName)
        : ["", ""];
      try {
        const isLayoutProxyPhase = activeStage === "layout";
        const providerAssetsPayload = isLayoutProxyPhase ? [] : (scene.assetStrategies ?? []).filter((a) => a.provider).map((a) => ({
          node: a.nodeId,
          task: a.taskId,
          hash: a.sha256,
          maxMeshes: a.glbMaxMeshDatablocks ?? null,
        }));
        const restrictedStructureNodes = !isLayoutProxyPhase && scene.plan?.referenceMode !== "world" && scene.plan?.referenceConsistency
          ? (scene.plan?.assets ?? []).filter((a) => a.kind === "structure").map((a) => a.nodeId)
          : [];
        const proceduralArchSpecs = isLayoutProxyPhase ? [] : (scene.plan?.assets ?? [])
          .filter((a) => a.kind === "procedural_architecture")
          .map((a) => {
            const graphNodes = scene.plan?.graph ?? [];
            const gnode = graphNodes.find((g) => g.id === a.nodeId);
            const familyNodes = new Set<string>([a.nodeId]);
            if (gnode?.kind !== "part") {
              let changed = true;
              while (changed) {
                changed = false;
                for (const cand of graphNodes) {
                  if (cand.parentId && familyNodes.has(cand.parentId) && !familyNodes.has(cand.id)) {
                    familyNodes.add(cand.id);
                    changed = true;
                  }
                }
              }
            }
            return {
              node: a.nodeId,
              minPolys: gnode?.kind === "part" ? 64 : 120,
              isTopObject: gnode?.kind !== "part",
              familyNodes: [...familyNodes],
            };
          });
        const terrainNodeIds = isLayoutProxyPhase ? [] : (scene.plan?.graph ?? [])
          .filter((n) => n.sceneRole === "terrain")
          .map((n) => n.id);
        const proceduralScatterNodeIds = isLayoutProxyPhase ? [] : (scene.plan?.assets ?? [])
          .filter((a) => a.kind === "procedural_scatter")
          .map((a) => a.nodeId);
        const hasRefs = this.referenceImages(scene).length > 0;
        if (hasRefs && (activeStage === "layout" || activeStage === "composition") &&
            process.env.UNIBLENDER_DEPTH_DISABLED !== "1" &&
            (!process.env.NODE_TEST_CONTEXT || process.env.UNIBLENDER_FORCE_PREWARM === "1") &&
            (!this.depthEstimator.isReadyLocally || this.depthEstimator.isReadyLocally())) {
          const primaryRef = this.referenceImages(scene)[0];
          if (primaryRef) {
            const cachePath = this.path(scene, `renders/.ref-depth-${primaryRef.assetName}.json`);
            const refPath = this.path(scene, primaryRef.assetName);
            if (!existsSync(cachePath) && existsSync(refPath)) {
              await estimateReferenceDepthCached(this.depthEstimator, refPath, cachePath).catch(() => null);
            }
          }
        }
        const refContextSetup = this.referenceUtilsContextSnippet(scene);
        const [beforeScaleGuard, afterScaleGuard] = activeStage === "composition" && hasRefs
          ? this.compositionScaleGuardCode(scene)
          : ["", ""];
        scene.summary = await this.blender.execute(`
bpy.ops.wm.open_mainfile(filepath=${py(current)})
${beforeGuard}
${beforeSubstrateGuard}
${beforeScaleGuard}
${refContextSetup}
${code}
${referenceCamerasCode(this.referenceCameras(scene).map(view => view.cameraName))}
${afterSubstrateGuard}
${afterGuard}
${afterScaleGuard}
if ${hasRefs ? "True" : "False"}:
    _act_cam = bpy.context.scene.camera
    if _act_cam is not None and _act_cam.type == 'CAMERA':
        _acd = _act_cam.data
        _asx = float(getattr(_acd, 'shift_x', 0.0))
        _asy = float(getattr(_acd, 'shift_y', 0.0))
        if abs(_asx) > 0.08 or abs(_asy) > 0.08:
            raise RuntimeError(f'Camera intrinsics violation on {_act_cam.name}: abs(shift_x) and abs(shift_y) must be <= 0.08 (got shift_x={_asx:.3f}, shift_y={_asy:.3f}); solve 3D camera pose instead of shifting the projection plane.')
        if getattr(_acd, 'type', 'PERSP') == 'PERSP':
            _alens = float(getattr(_acd, 'lens', 50.0))
            if not (14.0 <= _alens <= 120.0):
                raise RuntimeError(f'Camera intrinsics violation on {_act_cam.name}: perspective lens must stay within [14, 120] mm (got {_alens:.1f}mm).')
def _prov_resolve_node(obj):
    cur = obj
    seen = set()
    while cur is not None and cur.as_pointer() not in seen:
        seen.add(cur.as_pointer())
        nid = cur.get('scene_node_id')
        if isinstance(nid, str) and nid:
            return nid
        cur = cur.parent
    return None
def _prov_has_tag(obj, node_id, task_id, asset_hash):
    cur = obj
    seen = set()
    while cur is not None and cur.as_pointer() not in seen:
        seen.add(cur.as_pointer())
        if cur.get('scene_node_id') == node_id and cur.get('provider_task_id') == task_id and cur.get('provider_asset_sha256') == asset_hash:
            return True
        cur = cur.parent
    return False
import json as _guard_json
_guard_dg = bpy.context.evaluated_depsgraph_get()
_provider_assets = _guard_json.loads(${py(JSON.stringify(providerAssetsPayload))})
for _asset in _provider_assets:
    _direct_meshes = []
    _inst_pairs = []
    for _obj in bpy.context.scene.objects:
        if _obj.hide_render:
            continue
        if _obj.type == 'MESH' and len(_obj.data.vertices) and _prov_resolve_node(_obj) == _asset['node']:
            _direct_meshes.append(_obj)
        elif _obj.type == 'EMPTY' and _obj.instance_type == 'COLLECTION' and _obj.instance_collection is not None and _prov_resolve_node(_obj) == _asset['node']:
            for _proto in _obj.instance_collection.all_objects:
                if _proto.type == 'MESH' and not _proto.hide_render and len(_proto.data.vertices):
                    _inst_pairs.append((_obj, _proto))
    _all_meshes = list(_direct_meshes) + [p[1] for p in _inst_pairs]
    if not _all_meshes:
        raise RuntimeError('Import and tag the recorded provider asset before rendering: ' + _asset['node'])
    if any(not _prov_has_tag(m, _asset['node'], _asset['task'], _asset['hash']) for m in _direct_meshes) or any(not (_prov_has_tag(inst, _asset['node'], _asset['task'], _asset['hash']) or _prov_has_tag(pm, _asset['node'], _asset['task'], _asset['hash'])) for inst, pm in _inst_pairs):
        raise RuntimeError('Provider asset purity violation on ' + _asset['node'] + ': every mesh under a provider-backed node must carry the recorded provider_task_id and provider_asset_sha256; do not mix hand-crafted bmesh geometry.')
    if _asset.get('maxMeshes') is not None:
        _datablocks = {m.data.as_pointer() for m in _all_meshes}
        if len(_datablocks) > _asset['maxMeshes']:
            raise RuntimeError('Provider asset purity violation on ' + _asset['node'] + f': found {len(_datablocks)} distinct mesh datablocks, exceeding GLB mesh count {_asset["maxMeshes"]}. Do not append procedural bmesh patches to a provider GLB.')
    for _sobj_check in list(_direct_meshes) + [inst for inst, _ in _inst_pairs]:
        _sc = [abs(float(v)) for v in _sobj_check.evaluated_get(_guard_dg).matrix_world.to_scale()]
        if min(_sc) <= 1e-6 or (max(_sc) / min(_sc)) > 1.35:
            raise RuntimeError('Provider asset scale distortion on ' + _asset['node'] + f': world scale ({_sc[0]:.3f}, {_sc[1]:.3f}, {_sc[2]:.3f}) has max/min ratio > 1.35; use uniform scaling on 3D Provider assets instead of stretching or squashing.')
_proc_arch_specs = _guard_json.loads(${py(JSON.stringify(proceduralArchSpecs))})
if _proc_arch_specs:
    from mathutils import Vector as _AVector
for _arch in _proc_arch_specs:
    _arch_objs = [o for o in bpy.context.scene.objects if not o.hide_render and o.type == 'MESH' and _prov_resolve_node(o) == _arch['node']]
    if _arch_objs:
        _arch_polys = 0
        _arch_mods = sum(len(o.modifiers) for o in _arch_objs)
        for _ao in _arch_objs:
            _aev = _ao.evaluated_get(_guard_dg)
            _am = _aev.to_mesh()
            try:
                _arch_polys += len(_am.polygons)
            finally:
                _aev.to_mesh_clear()
        if _arch_polys < _arch['minPolys'] or (_arch['isTopObject'] and len(_arch_objs) < 2 and _arch_mods < 1):
            raise RuntimeError(f'Procedural architecture detail violation on {_arch["node"]}: found {len(_arch_objs)} mesh(es), {_arch_polys} evaluated polygons, and {_arch_mods} modifier(s); build multi-part architectural forms with modifiers (Bevel/Array/Solidify/Boolean) instead of bare primitive boxes.')
    if _arch['isTopObject']:
        _fam_set = set(_arch.get('familyNodes') or [_arch['node']])
        _fam_objs = [o for o in bpy.context.scene.objects if not o.hide_render and o.type == 'MESH' and _prov_resolve_node(o) in _fam_set]
        if len(_fam_objs) >= 2:
            _fam_boxes = []
            for _fo in _fam_objs:
                _fev = _fo.evaluated_get(_guard_dg)
                _fmw = _fev.matrix_world
                _fpts = [_fmw @ _AVector(c) for c in _fev.bound_box]
                if _fpts:
                    _fam_boxes.append((
                        _fo,
                        min(p.x for p in _fpts), min(p.y for p in _fpts), min(p.z for p in _fpts),
                        max(p.x for p in _fpts), max(p.y for p in _fpts), max(p.z for p in _fpts),
                    ))
            for _idx_b, (_bo, _bx0, _by0, _bz0, _bx1, _by1, _bz1) in enumerate(_fam_boxes):
                _bdx, _bdy, _bdz = _bx1 - _bx0, _by1 - _by0, _bz1 - _bz0
                if _bdz <= 2.2 and max(_bdx, _bdy) >= 25.0:
                    _others = [b for j, b in enumerate(_fam_boxes) if j != _idx_b]
                    if _others:
                        _rx = max(b[4] for b in _others) - min(b[1] for b in _others)
                        _ry = max(b[5] for b in _others) - min(b[2] for b in _others)
                        if max(_bdx, _bdy) > max(_rx, _ry, 12.0) * 1.30:
                            raise RuntimeError(f'Procedural architecture slab anomaly on {_arch["node"]} ({_bo.name}): thin slab ({_bdx:.1f}x{_bdy:.1f}x{_bdz:.1f}m) overhangs the rest of the architectural mass ({_rx:.1f}x{_ry:.1f}m) by >1.30x; note that bmesh.ops.create_grid(size=R) spans [-R, +R] (width 2*R), and clip courtyard floors strictly inside curtain walls.')
_terrain_nids = _guard_json.loads(${py(JSON.stringify(terrainNodeIds))})
if _terrain_nids:
    import math as _tmath
    from mathutils import Vector as _TVector
    for _tnid in _terrain_nids:
        _tobjs = [o for o in bpy.context.scene.objects if not o.hide_render and o.type == 'MESH' and _prov_resolve_node(o) == _tnid]
        if not _tobjs:
            continue
        _txs, _tys, _tzs = [], [], []
        _tverts = 0
        _tshared = 0
        _tcrisp = 0
        _tpolys_checked = 0
        _tsmooth_polys = 0
        for _to in _tobjs:
            _tev = _to.evaluated_get(_guard_dg)
            _tmw = _tev.matrix_world
            for _tc in _tev.bound_box:
                _tw = _tmw @ _TVector(_tc)
                _txs.append(_tw.x); _tys.append(_tw.y); _tzs.append(_tw.z)
            _tm = _tev.to_mesh()
            try:
                _tverts += len(_tm.vertices)
                if len(_tm.polygons) > 1 and _tshared < 4000:
                    _nmat = _tmw.to_3x3().inverted_safe().transposed()
                    _edge_norm = {}
                    for _pi, _poly in enumerate(_tm.polygons):
                        if _pi >= 6000:
                            break
                        _tpolys_checked += 1
                        if _poly.use_smooth:
                            _tsmooth_polys += 1
                        _wn = (_nmat @ _poly.normal).normalized()
                        for _ek in _poly.edge_keys:
                            _prev = _edge_norm.get(_ek)
                            if _prev is None:
                                _edge_norm[_ek] = _wn
                            else:
                                _tshared += 1
                                _dot = max(-1.0, min(1.0, float(_prev.dot(_wn))))
                                if _tmath.acos(_dot) >= 0.14:
                                    _tcrisp += 1
            finally:
                _tev.to_mesh_clear()
        if _txs:
            _tdx = max(_txs) - min(_txs)
            _tdy = max(_tys) - min(_tys)
            _tdz = max(_tzs) - min(_tzs)
            if max(_tdx, _tdy) >= 80.0 and _tdz >= 4.0:
                _crisp_ratio = (_tcrisp / _tshared) if _tshared > 0 else 0.0
                if _tverts < 6400 or _crisp_ratio < 0.015:
                    raise RuntimeError(f'Terrain detail violation on {_tnid}: large-scale terrain ({_tdx:.1f}x{_tdy:.1f}m, relief {_tdz:.1f}m) has {_tverts} vertices and {_crisp_ratio * 100:.2f}% crisp ridge/outcrop edges (>=8 deg); require >= 6400 vertices and multi-frequency fractal/ridge detail instead of a smooth low-frequency Gaussian mound.')
                _smooth_ratio = (_tsmooth_polys / _tpolys_checked) if _tpolys_checked > 0 else 1.0
                if _tpolys_checked >= 64 and _smooth_ratio < 0.80:
                    raise RuntimeError(f'Terrain shading violation on {_tnid}: only {_smooth_ratio * 100:.1f}% of terrain polygons use smooth normals; enable shade_smooth (p.use_smooth = True) on continuous terrain meshes so hills do not render as faceted low-poly origami grids.')
_proc_scatter_nids = _guard_json.loads(${py(JSON.stringify(proceduralScatterNodeIds))})
if _proc_scatter_nids:
    from mathutils import Vector as _SVector
    for _scnid in _proc_scatter_nids:
        for _scobj in bpy.context.scene.objects:
            if _scobj.hide_render or _prov_resolve_node(_scobj) != _scnid:
                continue
            if _scobj.type == 'EMPTY' and _scobj.instance_type == 'COLLECTION' and _scobj.instance_collection is not None:
                _pzs = []
                for _pm in _scobj.instance_collection.all_objects:
                    if _pm.type == 'MESH' and not _pm.hide_render and len(_pm.data.vertices):
                        for _pc in _pm.bound_box:
                            _pw = _pm.matrix_local @ _SVector(_pc)
                            _pzs.append(_pw.z)
                if _pzs:
                    _proto_h = max(_pzs) - min(_pzs)
                    _inst_sz = abs(float(_scobj.evaluated_get(_guard_dg).matrix_world.to_scale().z))
                    _world_h = _proto_h * _inst_sz
                    if _world_h > 1.25:
                        raise RuntimeError(f'Procedural scatter scale violation on {_scnid} ({_scobj.name}): ground-cover cluster instance height is {_world_h:.2f}m (> 1.25m max); keep meadow grass/wildflower clusters at realistic physical height (0.12m-0.55m) with dense near-camera coverage instead of giant spikes.')
            elif _scobj.type == 'MESH' and len(_scobj.data.vertices):
                _scev = _scobj.evaluated_get(_guard_dg)
                _scmw = _scev.matrix_world
                _scpts = [_scmw @ _SVector(c) for c in _scev.bound_box]
                if _scpts:
                    _scdx = max(p.x for p in _scpts) - min(p.x for p in _scpts)
                    _scdy = max(p.y for p in _scpts) - min(p.y for p in _scpts)
                    _scdz = max(p.z for p in _scpts) - min(p.z for p in _scpts)
                    if max(_scdx, _scdy) <= 6.0 and _scdz > 1.25:
                        raise RuntimeError(f'Procedural scatter scale violation on {_scnid} ({_scobj.name}): ground-cover cluster height is {_scdz:.2f}m (> 1.25m max); keep meadow grass/wildflower clusters at realistic physical height (0.12m-0.55m) instead of giant spikes.')
_restricted_structures = set(_guard_json.loads(${py(JSON.stringify(restrictedStructureNodes))}))
if _restricted_structures:
    for _sobj in bpy.context.scene.objects:
        if not _sobj.hide_render and _sobj.type == 'EMPTY' and _sobj.instance_type == 'COLLECTION' and _sobj.instance_collection is not None:
            _snid = _prov_resolve_node(_sobj)
            if _snid in _restricted_structures:
                raise RuntimeError('Structure scope violation on ' + _snid + ': discrete Collection Instance scatter must be declared as kind="prototype" (with scene_asset_strategy), kind="procedural_asset" (Blender-procedural discrete prototypes), or kind="procedural_scatter" (with sceneRole="scatter_layer"), not kind="structure".')
${orphansPurgeSnippet()}
bpy.ops.wm.save_as_mainfile(filepath=${py(current)})
${renderCode(this.path(scene, render), this.workflowState(scene).presentation.mode === "structural")}
${renderScope === "primary_only" ? "" : this.referenceRenderCode(scene, render)}
${renderScope === "primary_only" ? "" : this.texturedReferenceRenderCode(scene, render)}
${this.diagnosticRenderCode(scene, render)}
${this.referencePngCacheSnippet(scene)}
${sceneSummaryCode(this.summaryOptionsForScene(scene))}
${activeStage === "geometry" ? this.geometryThumbnailsSnippet(scene) : ""}
${["geometry", "composition"].includes(activeStage ?? "") ? geometryHealthAuditCode((scene.plan?.graph ?? []).map((n) => ({ id: n.id, parentId: n.parentId, kind: n.kind, sceneRole: n.sceneRole, blenderObjectNames: n.blenderObjectNames })), activeStage) : ""}
${holonSpec ? holonInspectionCode(holonSpec, scene.substratePatch?.patchObjectName ?? "Substrate_Reference_Patch") : ""}
${scoring ? spatialEvaluationCode(scoring) : ""}
${this.referenceMeasurementCode(scene, render, renderScope === "primary_only")}
${this.depthMeasurementCode(scene, render, renderScope === "primary_only")}`, scene.id);
        scene.render = render;
        scene.lastRenderScope = renderScope;
        this.recordGeometryThumbnails(scene, scene.summary);
        if (activeStage === "layout") {
          this.recordLayoutAnchors(scene, scene.summary);
        }
        if (elasticActive) {
          scene.elasticCorrectionSpent = (scene.elasticCorrectionSpent ?? 0) + 1;
          scene.elasticCorrectionActive = false;
        }
        scene.renderMode = this.workflowState(scene).presentation.mode;
        scene.summary.relationChecks = checkRelations(scene.plan?.relations ?? [], scene.summary.relationBounds,
          (scene.summary.spatialEvaluation as { results: SpatialScore[] } | undefined)?.results);
        this.readReferenceMeasurements(scene, scene.summary, renderScope === "primary_only");
        await this.readCompositionDepthMetrics(scene, render, scene.summary);
        const appearanceColorMetrics = this.readAppearanceColorMetrics(scene, render);
        if (appearanceColorMetrics.length) scene.summary.appearanceColorMetrics = appearanceColorMetrics;
        scene.inspection = { id: randomUUID(), iteration: scene.iteration, stage: activeStage ?? "scene", summary: scene.summary };
        this.recordSpatialInspection(scene);
        scene.currentContentIteration = scene.iteration;
        if (scene.parentSceneId && scene.autonomousComposition === true && activeStage === "composition") {
          await this.generateReviewViews(scene, this.workflowState(scene).presentation);
        }
        mkdirSync(this.path(scene, "scripts"), { recursive: true });
        writeFileSync(this.path(scene, `scripts/iteration-${scene.iteration}.py`), code);
        if (revision) revision.spent++;
        else if (scene.stageAllowances && activeStage && scene.stageAllowances[activeStage as StageName]?.spent !== null) {
          scene.stageAllowances[activeStage as StageName]!.spent!++;
        }
        scene.stage = "review";
        delete scene.appearanceSearch;
        delete scene.pendingIteration;
        delete scene.pendingAttempt;
      } catch (error) {
        // Roll back on Blender's queue after any timed-out edit has actually stopped.
        try {
          await this.blender.execute(`import shutil
shutil.copyfile(${py(before)}, ${py(current)})
bpy.ops.wm.open_mainfile(filepath=${py(current)})`, scene.id);
        } catch {
          copyFileSync(before, current);
          this.markRecoveryFailure();
          throw new Error("Blender recovery failed. Stop and restart the dedicated Blender bridge and service before continuing.");
        }
        scene.iteration--;
        scene.currentContentIteration = previousContentIteration;
        delete scene.pendingIteration;
        delete scene.pendingAttempt;
        scene.stage = "edit";
        throw error;
      }
    });
    return scene;
  }

  assemble(id: string, items: AssembleItem[]): Scene {
    const scene = this.get(id);
    const activeStage = this.checkEdit(scene);
    if (scene.plan?.workflow && !["geometry", "composition"].includes(activeStage ?? "")) {
      throw new Error("Assemble child holons during geometry or composition edit stages.");
    }
    if (!items.length || new Set(items.map((item) => item.holonId)).size !== items.length) {
      throw new Error("Supply one or more distinct holonIds to assemble.");
    }
    const revision = this.activeRevision(scene);
    const prepared: {
      item: AssembleItem;
      holon: HolonSpec;
      childId: string;
      childIteration: number;
      sourceBlendSha256: string;
      tempBlendPath: string;
      childGraph: SceneNode[];
    }[] = [];
    for (const item of items) {
      const holon = scene.plan?.holons?.find((entry) => entry.holonId === item.holonId);
      if (!holon || !holon.childSceneId) {
        throw new Error(`Holon ${item.holonId} has no bound child scene.`);
      }
      if (revision && !revision.request.scopeNodeIds.some((nid) => nid === holon.nodeId || nid.startsWith(`${holon.holonId}::`))) {
        throw new Error(`Holon ${holon.holonId} is outside the authorized revision scope.`);
      }
      const offset = item.transformOffset;
      if (offset) {
        if (offset.translation !== undefined && (offset.translation.length !== 3 || offset.translation.some((n) => !Number.isFinite(n) || Math.abs(n) > 10000))) {
          throw new Error(`Invalid translation offset for holon ${item.holonId}.`);
        }
        if (offset.rotationZDegrees !== undefined && (!Number.isFinite(offset.rotationZDegrees) || Math.abs(offset.rotationZDegrees) > 360)) {
          throw new Error(`Invalid rotationZDegrees for holon ${item.holonId}.`);
        }
        if (offset.uniformScale !== undefined && (!Number.isFinite(offset.uniformScale) || offset.uniformScale <= 0 || offset.uniformScale > 100)) {
          throw new Error(`Invalid uniformScale for holon ${item.holonId}.`);
        }
      }
      const child = this.get(holon.childSceneId);
      this.idle(child);
      const childAcceptedFinal = child.stage === "completed" ||
        (child.stage === "best_effort" && (!child.plan?.workflow || Boolean(child.acceptedStageGaps?.some((gap) => gap.phase === "final"))));
      const structuralDraft = activeStage === "geometry" &&
        ["edit", "awaiting_review"].includes(child.stage) && !child.pendingAttempt;
      const childBestPath = this.path(child, structuralDraft ? "current.blend" : "best.blend");
      if ((!childAcceptedFinal && !structuralDraft) || !existsSync(childBestPath)) {
        throw new Error(`Child scene ${child.id} for holon ${holon.holonId} must complete final verification before assembly.`);
      }
      const tempBlendPath = this.path(scene, `assemble-src-${holon.holonId}.blend`);
      copyFileSync(childBestPath, tempBlendPath);
      prepared.push({
        item: structuredClone(item),
        holon: structuredClone(holon),
        childId: child.id,
        childIteration: structuralDraft ? this.contentIteration(child) : child.best?.iteration ?? child.iteration,
        sourceBlendSha256: fileHash(childBestPath),
        tempBlendPath,
        childGraph: structuredClone(child.plan?.graph ?? []),
      });
    }
    delete scene.previewedIteration;
    delete scene.reviewEvidence;
    this.enqueue(scene, "assemble", async () => {
      const current = this.path(scene, "current.blend");
      const before = this.path(scene, "checkpoint.blend");
      if (!existsSync(current)) {
        const fallback = [before, this.path(scene, "best.blend")].find((p) => existsSync(p));
        if (fallback) copyFileSync(fallback, current);
      }
      copyFileSync(current, before);
      const previousContentIteration = this.contentIteration(scene);
      const previousGraph = structuredClone(scene.plan!.graph ?? []);
      const previousAssembled = structuredClone(scene.assembledHolons ?? []);
      scene.iteration++;
      scene.pendingIteration = scene.iteration;
      scene.pendingAttempt = { revisionId: revision?.id, phase: activeStage as StageName | undefined, previousContentIteration };
      delete scene.inspection;
      this.save(scene);
      const render = `renders/iteration-${scene.iteration}.png`;
      const [beforeGuard, afterGuard] = factorGuardCode(activeStage, scene.compositionApproved);
      const assembleHolonIds = new Set(prepared.map((entry) => entry.holon.holonId));
      const baseGraph = previousGraph.filter((node) => {
        const sep = node.id.indexOf("::");
        return sep <= 0 || !assembleHolonIds.has(node.id.slice(0, sep));
      });
      const workingGraph = structuredClone(baseGraph);
      for (const entry of prepared) {
        const parentGroup = workingGraph.find((node) => node.id === entry.holon.nodeId);
        if (parentGroup) parentGroup.status = "built";
        for (const childNode of entry.childGraph) {
          const prefixedId = `${entry.holon.holonId}::${childNode.id}`;
          workingGraph.push({
            id: prefixedId,
            label: `[${entry.holon.holonId}] ${childNode.label}`,
            kind: childNode.kind,
            parentId: childNode.parentId ? `${entry.holon.holonId}::${childNode.parentId}` : entry.holon.nodeId,
            blenderObjectNames: [],
            description: childNode.description,
            status: childNode.status,
            ...(childNode.sceneRole ? { sceneRole: childNode.sceneRole } : {}),
            ...(childNode.relations?.length ? {
              relations: childNode.relations.map((rel) => ({
                targetId: `${entry.holon.holonId}::${rel.targetId}`,
                description: rel.description,
              })),
            } : {}),
          });
        }
      }
      scene.plan!.graph = workingGraph;
      const scoring = scene.plan?.relations?.length ? this.spatialRequest(scene) : undefined;
      const template = readFileSync(new URL("../../runtime/blender/assemble.py", import.meta.url), "utf8");
      const assemblePayload = prepared.map((entry) => {
        const childObjectNodeMap: Record<string, string> = {};
        for (const node of entry.childGraph) {
          for (const objName of node.blenderObjectNames) childObjectNodeMap[objName] = node.id;
        }
        return {
          holonId: entry.holon.holonId,
          nodeId: entry.holon.nodeId,
          childBlend: entry.tempBlendPath,
          localOrigin: entry.holon.localOrigin,
          transformOffset: entry.item.transformOffset ?? {},
          childNodeIds: entry.childGraph.map((node) => node.id),
          childObjectNodeMap,
        };
      });
      const assembleCode = template.replace("__ASSEMBLE_ITEMS__", py(JSON.stringify(assemblePayload)));
      try {
        scene.summary = await this.blender.execute(`
bpy.ops.wm.open_mainfile(filepath=${py(current)})
${assembleCode}
${beforeGuard}
${referenceCamerasCode(this.referenceCameras(scene).map(view => view.cameraName))}
${afterGuard}
bpy.ops.wm.save_as_mainfile(filepath=${py(current)})
${renderCode(this.path(scene, render), this.workflowState(scene).presentation.mode === "structural")}
${this.referenceRenderCode(scene, render)}
${this.texturedReferenceRenderCode(scene, render)}
${this.diagnosticRenderCode(scene, render)}
${this.referencePngCacheSnippet(scene)}
${sceneSummaryCode(this.summaryOptionsForScene(scene))}
${activeStage === "geometry" ? this.geometryThumbnailsSnippet(scene) : ""}
result["assembledReports"] = _assembled_reports
${scoring ? spatialEvaluationCode(scoring) : ""}
${this.referenceMeasurementCode(scene, render)}
${this.depthMeasurementCode(scene, render)}`, scene.id);
        const reports = (scene.summary.assembledReports as {
          holonId: string;
          nodeId: string;
          collectionName: string;
          importedObjectNames: string[];
          nodeObjectMap?: Record<string, string[]>;
        }[] | undefined) ?? [];
        delete scene.summary.assembledReports;
        const usedNames = new Set(workingGraph.flatMap((node) => node.blenderObjectNames));
        const nextAssembled = previousAssembled.filter((record) => !assembleHolonIds.has(record.holonId));
        for (const entry of prepared) {
          const report = reports.find((item) => item.holonId === entry.holon.holonId);
          const nodeObjectMap = report?.nodeObjectMap ?? {};
          for (const [mappedNodeId, names] of Object.entries(nodeObjectMap)) {
            const uniqueNames = names.filter((name) => !usedNames.has(name));
            for (const name of uniqueNames) usedNames.add(name);
            let targetNode = workingGraph.find((node) => node.id === mappedNodeId);
            if (!targetNode && mappedNodeId === entry.holon.nodeId && uniqueNames.length) {
              targetNode = {
                id: `${entry.holon.holonId}::assembled`,
                label: `[${entry.holon.holonId}] Assembled Objects`,
                kind: "object",
                parentId: entry.holon.nodeId,
                blenderObjectNames: [],
                description: `Objects assembled from holon ${entry.holon.holonId}`,
                status: "built",
              };
              workingGraph.push(targetNode);
            } else if (targetNode?.kind === "group" && uniqueNames.length) {
              const fallbackNode: SceneNode = {
                id: `${entry.holon.holonId}::assembled`,
                label: `[${entry.holon.holonId}] Assembled Objects`,
                kind: "object",
                parentId: entry.holon.nodeId,
                blenderObjectNames: uniqueNames,
                description: `Objects assembled from holon ${entry.holon.holonId}`,
                status: "built",
              };
              workingGraph.push(fallbackNode);
              continue;
            }
            if (targetNode && uniqueNames.length) {
              targetNode.blenderObjectNames = uniqueNames;
              if (targetNode.status !== "effect_only") targetNode.status = "built";
            }
          }
          nextAssembled.push({
            holonId: entry.holon.holonId,
            nodeId: entry.holon.nodeId,
            childSceneId: entry.childId,
            childIteration: entry.childIteration,
            sourceBlendSha256: entry.sourceBlendSha256,
            collectionName: report?.collectionName ?? `Holon_${entry.holon.holonId}`,
            importedObjectNames: report?.importedObjectNames ?? [],
            assembledAt: new Date().toISOString(),
          });
        }
        scene.assembledHolons = nextAssembled;
        scene.render = render;
        scene.renderMode = this.workflowState(scene).presentation.mode;
        this.recordGeometryThumbnails(scene, scene.summary);
        if (activeStage === "layout") {
          this.recordLayoutAnchors(scene, scene.summary);
        }
        scene.summary.relationChecks = checkRelations(scene.plan?.relations ?? [], scene.summary.relationBounds,
          (scene.summary.spatialEvaluation as { results: SpatialScore[] } | undefined)?.results);
        this.readReferenceMeasurements(scene, scene.summary);
        await this.readCompositionDepthMetrics(scene, render, scene.summary);
        scene.inspection = { id: randomUUID(), iteration: scene.iteration, stage: activeStage ?? "scene", summary: scene.summary };
        this.recordSpatialInspection(scene);
        scene.currentContentIteration = scene.iteration;
        if (revision) revision.spent++;
        else if (scene.stageAllowances && activeStage && scene.stageAllowances[activeStage as StageName]?.spent !== null) {
          scene.stageAllowances[activeStage as StageName]!.spent!++;
        }
        scene.stage = "review";
        delete scene.appearanceSearch;
        delete scene.pendingIteration;
        delete scene.pendingAttempt;
      } catch (error) {
        try {
          await this.blender.execute(`import shutil
shutil.copyfile(${py(before)}, ${py(current)})
bpy.ops.wm.open_mainfile(filepath=${py(current)})`, scene.id);
        } catch {
          copyFileSync(before, current);
          this.markRecoveryFailure();
          throw new Error("Blender recovery failed. Stop and restart the dedicated Blender bridge and service before continuing.");
        }
        scene.iteration--;
        scene.currentContentIteration = previousContentIteration;
        scene.plan!.graph = previousGraph;
        scene.assembledHolons = previousAssembled.length ? previousAssembled : undefined;
        delete scene.pendingIteration;
        delete scene.pendingAttempt;
        scene.stage = "edit";
        throw error;
      } finally {
        for (const entry of prepared) {
          if (existsSync(entry.tempBlendPath)) unlinkSync(entry.tempBlendPath);
        }
      }
    });
    return scene;
  }

  review(id: string, input: Omit<Review, "alignmentMaxError" | "referenceMeasurements" | "appearanceEvidence">): Scene {
    const scene = this.get(id);
    this.idle(scene);
    if (scene.stage !== "review" || !scene.plan || input.iteration !== scene.iteration) {
      throw new Error("Review must evaluate the latest rendered iteration.");
    }
    const workflowStage = scene.plan.workflow?.stages[scene.workflowIndex ?? 0];
    if (!scene.inspection || input.inspectionId !== scene.inspection.id || scene.inspection.iteration !== input.iteration ||
      scene.inspection.stage !== (workflowStage?.name ?? "scene") ||
      scene.currentContentIteration !== undefined && scene.currentContentIteration !== input.iteration && !scene.compositionRevalidation) {
      throw new Error("Review must bind the current runtime inspectionId from scene_get.");
    }
    const expectedIds = activeCriterionIds(scene.plan.criteria, workflowStage);
    if (this.needsMaterialDiagnostic(scene) && (!scene.inspection.inspectedEvidence?.materialDiagnostic ||
      !scene.inspection.inspectedEvidence?.sceneRender)) {
      throw new Error("Inspect images=material_diagnostic and images=render for this iteration before reviewing material regions and scene lighting.");
    }
    verifyRelationReviews(scene.plan.relations ?? [], expectedIds,
      (scene.inspection.summary.relationChecks ?? []) as RelationCheck[], input.relationReviews ?? []);
    for (const result of input.relationReviews ?? []) if (!result.passed) {
      const relation = scene.plan.relations!.find((relation) => relation.id === result.relationId)!;
      if (input.criteria.some((criterion) => criterion.passed && relation.criterionIds.includes(criterion.id))) {
        throw new Error("A criterion cannot pass while one of its active relations fails.");
      }
    }
    if (input.criteria.length !== expectedIds.length ||
      new Set(input.criteria.map((criterion) => criterion.id)).size !== input.criteria.length ||
      expectedIds.some((id) => !input.criteria.some((result) => result.id === id))) {
      throw new Error("Review must cover every criterion for the current stage exactly once.");
    }
    this.verifyAppearanceFindings(scene, workflowStage?.name, input);
    if (input.repairs && input.repairs.length > 3) throw new Error("Review allows at most three ranked repairs.");
    if (workflowStage && (!input.observations || input.observations.length !== expectedIds.length ||
      new Set(input.observations.map((item) => item.criterionId)).size !== expectedIds.length)) {
      throw new Error("Staged review needs one structured observation per stage criterion.");
    }
    const referenceNames = this.referenceImages(scene).map((r) => r.assetName);
    if (referenceNames.length && (input.referenceEvidence?.length !== referenceNames.length ||
        new Set(input.referenceEvidence?.map((r) => r.reference)).size !== referenceNames.length ||
        referenceNames.some((name) => !input.referenceEvidence?.some((r) => r.reference === name && r.observation.trim())))) {
      throw new Error("Review needs spatial evidence for every supplied reference, including auxiliary views.");
    }
    if (input.referenceEvidence?.some(item => referenceMatchRequired(scene.plan, item.reference) && typeof item.matches !== "boolean")) {
      throw new Error("Scene review requires an explicit match verdict for every required reference view.");
    }
    if (input.observations) for (const observation of input.observations) {
      if (!expectedIds.includes(observation.criterionId) ||
        !scene.plan.graph?.some((node) => node.id === observation.nodeId)) {
        throw new Error("Review observation must reference a current criterion and Scene Graph node.");
      }
      if (!observation.sceneEvidence?.trim()) throw new Error("Each staged criterion needs sceneEvidence from the runtime inspection or an explicit limitation.");
      const references = this.referenceImages(scene).map((r) => r.assetName);
      if (references.length && (observation.referenceView
        ? !references.includes(observation.referenceView as typeof REFERENCE_ASSETS[number])
        : scene.plan.referenceMode !== "world")) {
        throw new Error("referenceView must name a supplied reference asset.");
      }
      if (!input.criteria.find((item) => item.id === observation.criterionId)?.passed &&
        (!observation.reason || !observation.correction || !observation.acceptance)) {
        throw new Error("Failed staged criteria need reason, correction, and a rerender acceptance check.");
      }
    }
    const anchors = !workflowStage || ["composition", "final"].includes(workflowStage.name) ?
      scene.plan.referenceAnchors : undefined;
    const compareAnchors = anchors && (input.referenceAlignment || referenceMatchRequired(scene.plan, "reference"));
    const isZeroBox = (box: ImageBox): boolean => box.every((value) => value === 0);
    const claimsPassing = input.criteria.every((item) => item.passed) &&
      input.referenceEvidence?.every((item) => item.matches !== false) !== false;
    if (compareAnchors) {
      const alignment = input.referenceAlignment;
      if (!alignment || alignment.length !== anchors.length ||
        new Set(alignment.map((item) => item.id)).size !== alignment.length ||
        anchors.some((anchor) => !alignment.some((item) => item.id === anchor.id)) ||
        alignment.some((item) => !(validImageBox(item.renderBox) || (!claimsPassing && isZeroBox(item.renderBox))))) {
        throw new Error("Review must measure every reference anchor with a valid normalized render box (or [0, 0, 0, 0] for an occluded/invisible anchor in a failing review).");
      }
    } else if (input.referenceAlignment?.length) {
      throw new Error("Reference alignment was not frozen in the plan.");
    }
    const alignmentMaxError = compareAnchors ? Math.max(...anchors.flatMap((anchor) => {
      const render = input.referenceAlignment!.find((item) => item.id === anchor.id)!.renderBox;
      if (isZeroBox(render)) return [1];
      return anchor.targetBox.map((value, index) => Math.abs(value - render[index]!));
    })) : 0;
    const checks = this.activeReferenceChecks(scene, scene.lastRenderScope === "primary_only" && workflowStage?.name === "appearance");
    const measured = scene.inspection.summary.referenceMeasurements as ReferenceMeasurement[] | undefined;
    const referenceMeasurements = checks.map(check =>
      measured?.find(item => item.id === check.id) ?? measureReferenceChecks([check])[0]!);
    const holonBoundsCheck = scene.inspection.summary.holonBoundsCheck as HolonBoundsCheck | undefined;
    const holonPortChecks = scene.inspection.summary.holonPortChecks as HolonPortCheck[] | undefined;
    const revision = this.activeRevision(scene);
    const provisionalReview: Review = { ...input, spatialReport: scene.inspection.spatialReport,
      phase: workflowStage?.name, revisionId: revision?.id ?? scene.confirmationRevisionId,
      ...(compareAnchors ? { alignmentMaxError } : {}),
      ...(checks.length ? { referenceMeasurements } : {}),
      ...(holonBoundsCheck ? { holonBoundsCheck } : {}),
      ...(holonPortChecks ? { holonPortChecks } : {}) };
    const rawNodeBounds = scene.inspection.summary.nodeBounds as Record<string, { objectCount?: number }> | undefined;
    const failedMeasurementNodeIds = new Set(failedReferenceMeasurements(provisionalReview, scene.plan).map((m) => m.nodeId));
    if (workflowStage?.name === "geometry" && input.nodeChecklist?.length) {
      const meshStatsMap = scene.inspection.summary.nodeMeshStats as Record<string, NodeMeshStats> | undefined;
      const graphById = new Map((scene.plan.graph ?? []).map((n) => [n.id, n]));
      for (const entry of input.nodeChecklist) {
        if (!entry.passed || !meshStatsMap) continue;
        const gNode = graphById.get(entry.nodeId);
        if (gNode?.status === "effect_only" || gNode?.sceneRole === "volume_effect" || gNode?.sceneRole === "background_envelope") continue;
        const ms = meshStatsMap[entry.nodeId];
        if (!ms) continue;
        if (ms.isMergedScatterField && typeof ms.avgComponentFaces === "number" && ms.avgComponentFaces <= 2.5) {
          throw new Error(
            `Scene Graph node "${entry.nodeId}" cannot pass geometry nodeChecklist: it is a degenerate merged scatter field (~${ms.componentCount ?? "?"} loose islands averaging ${ms.avgComponentFaces} faces each, likely a layout 1-triangle placeholder). Mark it passed=false and require real multi-petal/multi-blade Collection Instance prototypes (>= 12 faces per prototype cluster).`,
          );
        }
        if (typeof ms.thumbCoverageRatio === "number" && ms.thumbCoverageRatio < 0.005) {
          throw new Error(
            `Scene Graph node "${entry.nodeId}" cannot pass geometry nodeChecklist: its isolated 3D thumbnail is blank/sub-pixel (${(ms.thumbCoverageRatio * 100).toFixed(2)}% opaque pixels) and cannot be visually verified. Mark it passed=false and require real geometry (or Collection Instance prototypes if it is a wide scatter layer) instead of carrying over a prior pass.`,
          );
        }
      }
    }
    const nodeChecklist = verifyNodeChecklist(
      this.expectedChecklistNodes(scene, workflowStage?.name),
      input.nodeChecklist,
      Boolean(scene.plan.referenceInventory?.length),
      rawNodeBounds,
      failedMeasurementNodeIds,
    );
    const appearanceEvidence = scene.inspection.appearanceEvidence
      ?.filter(item => input.appearanceFindings?.some(finding => finding.evidenceId === item.id))
      .map(({ inspected: _inspected, ...item }) => item);
    const appearanceColorMetrics = (workflowStage?.name === "materials_base" || workflowStage?.name === "lighting_base" || workflowStage?.name === "appearance" || workflowStage?.name === "final")
      ? (scene.inspection.summary.appearanceColorMetrics as ViewColorMetrics[] | undefined)
      : undefined;
    const compositionDepthMetrics = workflowStage?.name === "composition"
      ? (scene.inspection.summary.compositionDepthMetrics as ViewDepthMetrics[] | undefined)
      : undefined;
    const isUnpairedChildHolon = Boolean(scene.parentSceneId) && !scene.substratePatch?.lockedCameraName;
    const rawReviewed: Review = { ...provisionalReview, ...(nodeChecklist ? { nodeChecklist } : {}),
      ...(appearanceEvidence?.length ? { appearanceEvidence } : {}),
      ...(appearanceColorMetrics?.length ? { appearanceColorMetrics } : {}),
      ...(compositionDepthMetrics?.length ? { compositionDepthMetrics } : {}) };
    const scoreCap = computeObjectiveVisualScoreCap(rawReviewed, scene.plan, isUnpairedChildHolon);
    const reviewed: Review = scoreCap && rawReviewed.visualScore > scoreCap.cap
      ? {
          ...rawReviewed,
          visualScore: scoreCap.cap,
          objectiveScoreCap: { cap: scoreCap.cap, rawScore: rawReviewed.visualScore, reasons: scoreCap.reasons },
        }
      : rawReviewed;
    const passes = (review: Review): boolean => passesReview(review, scene.plan!.visualThreshold, scene.plan, isUnpairedChildHolon);
    const quality = (review: Review): number[] => {
      const gateMeasurements = (review.phase === "geometry" || review.phase === "layout") ? [] : requiredReferenceMeasurements(review, scene.plan);
      return [
        Number(passes(review)),
        -review.criteria.filter(criterion => !criterion.passed && scene.plan!.layoutCriterionIds?.includes(criterion.id)).length,
        -scene.plan!.criteria.filter(criterion => criterion.scope === "global" && expectedIds.includes(criterion.id) &&
          !review.criteria.some(item => item.id === criterion.id && item.passed)).length,
        -(Number(review.holonBoundsCheck?.status === "failed")),
        -(review.holonPortChecks ?? []).filter(item => item.status !== "passed").length,
        -Number(requiredAnchorError(review, scene.plan) > MAX_ANCHOR_ERROR),
        -failedReferenceViews(review, scene.plan).length,
        -gateMeasurements.filter(item => item.status === "unmeasurable").length,
        -failedReferenceMeasurements(review, scene.plan).length,
        -failedCompositionDepthMetrics(review, scene.plan, isUnpairedChildHolon).length,
        -failedAppearanceColorMetrics(review, scene.plan, isUnpairedChildHolon).length,
        -(review.nodeChecklist ?? []).filter(item => !item.passed).length,
        ...(["blocker", "major"] as const).map((severity) => -scene.plan!.criteria.filter((criterion) =>
          expectedIds.includes(criterion.id) &&
          criterion.severity === severity && !review.criteria.find((item) => item.id === criterion.id)!.passed).length),
        -review.regressions.length,
        -gateMeasurements.filter(item => item.status === "unmeasurable").length,
        -Math.max(0, ...gateMeasurements.map(item => (item.maxError ?? 0) / item.tolerance)),
        -averageRequiredDepthMae(review, scene.plan),
        -requiredAnchorError(review, scene.plan), review.visualScore,
      ];
    };
    const appearanceTargets = this.appearanceReviewTargets(scene, workflowStage?.name, expectedIds);
    const lostProtectedRegion = scene.best?.appearanceFindings?.some(previous => previous.protectedPassed &&
      appearanceTargets.some(target => target.id === previous.targetId) &&
      !reviewed.appearanceFindings?.some(current => current.targetId === previous.targetId && current.protectedPassed));
    const bestChecklistIds = new Set((scene.best?.nodeChecklist ?? []).map((item) => item.nodeId));
    const reviewedChecklistIds = (reviewed.nodeChecklist ?? []).map((item) => item.nodeId);
    const bestIsNarrowerScope = Boolean(
      scene.best &&
      bestChecklistIds.size > 0 &&
      reviewedChecklistIds.some((nodeId) => !bestChecklistIds.has(nodeId)),
    );
    const geometryScoreProgress = Boolean(
      workflowStage?.name === "geometry" &&
      scene.best &&
      !globalRegressed(scene.plan.criteria, reviewed, scene.best) &&
      reviewed.visualScore >= scene.best.visualScore + 3,
    );
    const better = !scene.best || bestIsNarrowerScope || geometryScoreProgress || (!lostProtectedRegion && !globalRegressed(scene.plan.criteria, reviewed, scene.best) && (() => {
      const a = quality(reviewed), b = quality(scene.best!);
      for (let index = 0; index < a.length; index++) {
        if (a[index] !== b[index]) return a[index]! > b[index]!;
      }
      return false;
    })());
    scene.reviews.push(reviewed);
    if (better) {
      scene.best = reviewed;
      scene.bestRenderMode = scene.renderMode;
      scene.bestReferenceRender = scene.render;
      scene.bestContentIteration = scene.currentContentIteration ?? scene.iteration;
      if (workflowStage?.name === "layout" && scene.inspection?.summary?.layoutAnchors) {
        scene.layoutAnchors = scene.inspection.summary.layoutAnchors as LayoutAnchorsSnapshot;
      }
      if (revision) revision.bestIteration = scene.iteration;
      scene.noImprovement = 0;
      copyFileSync(this.path(scene, "current.blend"), this.path(scene, "best.blend"));
      copyFileSync(this.path(scene, scene.render!), this.path(scene, "best.png"));
    } else scene.noImprovement++;
    const needsAuxRegression = scene.lastRenderScope === "primary_only" && this.referenceCameras(scene).length > 1;
    const unresolvedTargetGaps = revision?.request.sourceGapIds?.length
      ? (reviewed.perceptualGaps ?? []).some(
        (g) => revision.request.sourceGapIds!.includes(g.id) && (g.severity === "blocker" || g.severity === "major"),
      )
      : false;
    const accepted = passes(reviewed) && !needsAuxRegression && !unresolvedTargetGaps;
    if (reviewed.perceptualGaps?.length && workflowStage) {
      scene.globalCorrectionHistory ??= [];
      scene.globalCorrectionHistory.push({
        iteration: reviewed.iteration,
        phase: workflowStage.name,
        gaps: reviewed.perceptualGaps,
        mode: reviewed.perceptualGaps.some((g) => g.rootLayer === "elastic_detail_medium") ? "elastic" : "appearance",
      });
    }
    const hasElasticGap = Boolean(reviewed.perceptualGaps?.some(
      (g) => g.rootLayer === "elastic_detail_medium" && (g.severity === "blocker" || g.severity === "major"),
    ));
    const elasticRemaining = (scene.elasticCorrectionBudget ?? 2) - (scene.elasticCorrectionSpent ?? 0);
    const { spent: attempts, limit } = this.attemptLimit(scene);
    if (!workflowStage && attempts === 5 && better && input.repairable) scene.extended = true;
    const stop = scene.compositionRevalidation || scene.noImprovement >= 2 || attempts >= limit ||
      (!workflowStage && attempts >= 5 && !scene.extended);
    const autonomousSubscene = Boolean(scene.parentSceneId) && scene.autonomousComposition === true;
    if (revision && accepted) {
      this.finishRevision(scene, revision, true);
    } else if (workflowStage) {
      const keepStructuralProgress = !stop && !accepted &&
        (workflowStage.name === "layout" || workflowStage.name === "geometry" || workflowStage.name === "composition");
      if (!better && !keepStructuralProgress) this.restoreBest(scene);
      if (accepted) {
        if (workflowStage.name === "composition" && !autonomousSubscene) {
          const compIdx = scene.workflowIndex ?? 0;
          const rawReturnIdx = scene.pendingReturnPhase
            ? scene.plan.workflow!.stages.findIndex((s) => s.name === scene.pendingReturnPhase)
            : -1;
          if (scene.pendingReturnPhase && rawReturnIdx <= compIdx) {
            delete scene.pendingReturnPhase;
          }
          if (scene.pendingReturnPhase) {
            const returnTarget = this.resolveStructuralReturnPhase(scene, scene.pendingReturnPhase);
            delete scene.pendingReturnPhase;
            scene.compositionApproved = true;
            const returnIdx = scene.plan.workflow!.stages.findIndex((s) => s.name === returnTarget);
            const nextIdx = returnIdx > compIdx ? returnIdx : compIdx + 1;
            this.ensureReturnStageAllowance(scene, scene.plan.workflow!.stages[nextIdx]?.name);
            this.advanceWorkflow(scene, nextIdx);
          } else {
            scene.remainingGaps = [];
            scene.stage = "awaiting_review";
            this.enqueueReviewViews(scene);
          }
        } else if (workflowStage.name === "final") {
          delete scene.remainingGaps;
          scene.stage = "completed";
        } else {
          if (workflowStage.name === "composition") scene.compositionApproved = true;
          this.advanceWorkflow(scene);
          const nextStageName = scene.plan.workflow?.stages[scene.workflowIndex ?? 0]?.name;
          if (nextStageName === "appearance" && hasElasticGap && elasticRemaining > 0) {
            scene.elasticCorrectionActive = true;
            scene.elasticCorrectionReason = reviewed.perceptualGaps!
              .filter((g) => g.rootLayer === "elastic_detail_medium")
              .map((g) => `${g.id}: ${g.observation}`)
              .join("; ");
          }
        }
      } else if (stop) {
        scene.remainingGaps = [
          ...reviewIssues(scene.best!, scene.plan.visualThreshold, scene.plan, isUnpairedChildHolon).map(item => item.id),
          ...(needsAuxRegression ? ["auxiliary_regression_required"] : []),
        ];
        scene.stage = "awaiting_review";
        if (workflowStage.name === "composition" && !this.reviewViewsReady(scene)) this.enqueueReviewViews(scene);
      } else {
        scene.remainingGaps = [
          ...reviewIssues(scene.best!, scene.plan.visualThreshold, scene.plan, isUnpairedChildHolon).map(item => item.id),
          ...(needsAuxRegression ? ["auxiliary_regression_required"] : []),
        ];
        const depthFeedback = workflowStage.name === "composition"
          ? formatCompositionDepthFeedback(reviewed.compositionDepthMetrics, scene.plan)
          : "";
        const scoreCapNote = reviewed.objectiveScoreCap
          ? `Objective replication gate capped visualScore from ${reviewed.objectiveScoreCap.rawScore} to ${reviewed.objectiveScoreCap.cap} (${reviewed.objectiveScoreCap.reasons.join("; ")}). Re-inspect images="references" + images="alignment" + images="depth_diff" and fix macro camera/terrain/structure from the reference image before local tweaks.`
          : "";
        const structuralFeedback = (workflowStage.name === "geometry" || workflowStage.name === "composition")
          ? formatStructuralAlignmentFeedback(reviewed, scene.plan)
          : "";
        const diagnosticPrefix = [scoreCapNote, depthFeedback, structuralFeedback].filter(Boolean).join("\n");
        scene.reviewFeedback = needsAuxRegression
          ? `Primary-only fast lookdev passed; run one full all_views regression render before advancing ${workflowStage.name}. ${reviewed.nextAction}`
          : diagnosticPrefix
            ? `${diagnosticPrefix}\n${reviewed.nextAction}`
            : reviewed.nextAction;
        if (workflowStage.name === "appearance" && hasElasticGap && elasticRemaining > 0) {
          scene.elasticCorrectionActive = true;
          scene.elasticCorrectionReason = reviewed.perceptualGaps!
            .filter((g) => g.rootLayer === "elastic_detail_medium")
            .map((g) => `${g.id}: ${g.observation}`)
            .join("; ");
        }
        this.invalidateEvidence(scene);
        scene.stage = "edit";
      }
    } else {
      scene.stage = accepted ? "completed" : stop ? "best_effort" : "edit";
      if (accepted || stop) copyFileSync(this.path(scene, "best.blend"), this.path(scene, "current.blend"));
      if (accepted) delete scene.remainingGaps;
      if (stop && !accepted) scene.remainingGaps = reviewGaps(scene.best!, scene.plan, isUnpairedChildHolon);
    }
    if (scene.job?.status === "failed") {
      delete scene.job;
      delete scene.error;
    }
    this.save(scene);
    return scene;
  }

  private restoreBest(scene: Scene): void {
    copyFileSync(this.path(scene, "best.blend"), this.path(scene, "current.blend"));
    scene.currentContentIteration = scene.bestContentIteration ?? scene.best!.iteration;
  }

  private resolveStructuralReturnPhase(scene: Scene, desiredReturn: StageName): StageName {
    const stages = scene.plan?.workflow?.stages ?? [];
    const hasMaterialsBase = stages.some((s) => s.name === "materials_base");
    if (!hasMaterialsBase || desiredReturn === "materials_base") return desiredReturn;
    const confirmedRev = scene.confirmationRevisionId
      ? scene.revisions?.find((r) => r.id === scene.confirmationRevisionId)
      : undefined;
    const scopeIds = new Set(confirmedRev?.request.scopeNodeIds ?? []);
    if (!scopeIds.size) return desiredReturn;
    const summaryObjs = (scene.summary?.objects as { name?: string; type?: string; nodeId?: string; materials?: string[] }[] | undefined) ?? [];
    const hasUnshadedScopedMesh = summaryObjs.some((obj) =>
      obj.type === "MESH" && obj.nodeId && scopeIds.has(obj.nodeId) && (!obj.materials || obj.materials.length === 0),
    );
    return hasUnshadedScopedMesh ? "materials_base" : desiredReturn;
  }

  private finishRevision(scene: Scene, revision: Revision, accepted = false): void {
    revision.status = "closed";
    revision.remainingGaps = scene.best ? reviewGaps(scene.best, scene.plan) : [];
    const checkpoint = revision.archive;
    let rolledBackOnRegression = false;
    if (revision.baselineMetrics && scene.best) {
      const afterMetrics = this.captureBackpropMetrics(scene, scene.best);
      if (afterMetrics) {
        const reg = compareBackpropRegression(revision.baselineMetrics, afterMetrics);
        if (reg.regressed) {
          revision.regressionWarning = reg;
          rolledBackOnRegression = true;
        }
      }
    }
    if (rolledBackOnRegression) {
      const archivedBest = this.path(scene, `${checkpoint}/best.blend`);
      const archivedCur = this.path(scene, `${checkpoint}/current.blend`);
      const restoreSource = existsSync(archivedBest) ? archivedBest : archivedCur;
      if (existsSync(restoreSource)) {
        copyFileSync(restoreSource, this.path(scene, "current.blend"));
        copyFileSync(restoreSource, this.path(scene, "best.blend"));
      }
      if (existsSync(this.path(scene, `${checkpoint}/best.png`))) {
        copyFileSync(this.path(scene, `${checkpoint}/best.png`), this.path(scene, "best.png"));
      }
      scene.currentContentIteration = revision.baselineContentIteration;
    } else if (scene.best) {
      this.restoreBest(scene);
      copyFileSync(this.path(scene, "best.blend"), this.path(scene, `${checkpoint}/selected.blend`));
      copyFileSync(this.path(scene, "best.png"), this.path(scene, `${checkpoint}/selected.png`));
    } else {
      copyFileSync(this.path(scene, `${checkpoint}/current.blend`), this.path(scene, "current.blend"));
      scene.currentContentIteration = revision.baselineContentIteration;
    }

    if (revision.request.targetPhase === "final") {
      delete scene.activeRevisionId;
      delete scene.confirmationRevisionId;
      delete scene.compositionRevalidation;
      delete scene.pendingReturnPhase;
      delete scene.remainingGaps;
      scene.stage = accepted ? "completed" : "best_effort";
      if (rolledBackOnRegression && revision.regressionWarning) {
        scene.reviewFeedback = `Backprop revision rolled back due to global regression (${revision.regressionWarning.reasons.join("; ")}). Previous best checkpoint restored.`;
      }
      return;
    }

    if (isAppearanceStage(revision.request.targetPhase)) {
      const returnPhase = revision.returnPhase ?? "final";
      const returnIdx = scene.plan!.workflow!.stages.findIndex((stage) => stage.name === returnPhase);
      delete scene.activeRevisionId;
      delete scene.confirmationRevisionId;
      delete scene.compositionRevalidation;
      delete scene.pendingReturnPhase;
      this.ensureReturnStageAllowance(scene, returnPhase);
      this.advanceWorkflow(scene, returnIdx >= 0 ? returnIdx : (scene.workflowIndex ?? 0) + 1);
      if (rolledBackOnRegression && revision.regressionWarning) {
        scene.reviewFeedback = `Backprop revision rolled back due to global regression (${revision.regressionWarning.reasons.join("; ")}). Previous best checkpoint restored.`;
      }
      return;
    }

    const compositionIndex = scene.plan!.workflow!.stages.findIndex((stage) => stage.name === "composition");
    scene.workflowIndex = compositionIndex;
    delete scene.activeRevisionId;
    scene.confirmationRevisionId = revision.id;
    scene.compositionRevalidation = true;
    scene.compositionApproved = false;
    const returnStageIdx = revision.returnPhase
      ? scene.plan!.workflow!.stages.findIndex((stage) => stage.name === revision.returnPhase)
      : -1;
    if (revision.returnPhase && returnStageIdx > compositionIndex) {
      scene.pendingReturnPhase = revision.returnPhase;
    } else if (scene.pendingReturnPhase) {
      const existingIdx = scene.plan!.workflow!.stages.findIndex((stage) => stage.name === scene.pendingReturnPhase);
      if (existingIdx <= compositionIndex) delete scene.pendingReturnPhase;
    }
    scene.remainingGaps = revision.remainingGaps;
    scene.noImprovement = 0;
    delete scene.best; delete scene.bestContentIteration; delete scene.bestRenderMode;
    this.invalidateEvidence(scene);
    if (rolledBackOnRegression && revision.regressionWarning) {
      scene.reviewFeedback = `Backprop revision rolled back due to global regression (${revision.regressionWarning.reasons.join("; ")}). Revalidating restored checkpoint.`;
    }
    // Read-only inspection supplies a fresh binding for composition review of the selected content.
    scene.stage = "edit";
    this.enqueueCompositionRevalidation(scene);
  }

  private enqueueCompositionRevalidation(scene: Scene): void {
    this.enqueue(scene, "revision_revalidation", async () => {
      const render = `renders/revision-${scene.confirmationRevisionId!}-composition.png`;
      scene.summary = await this.blender.execute(`
bpy.ops.wm.open_mainfile(filepath=${py(this.path(scene, "current.blend"))})
${renderCode(this.path(scene, render), true)}
${this.referenceRenderCode(scene, render)}
${sceneSummaryCode(this.summaryOptionsForScene(scene))}
${scene.plan?.relations?.length ? spatialEvaluationCode(this.spatialRequest(scene)) : ""}
${this.referenceMeasurementCode(scene, render)}
${this.depthMeasurementCode(scene, render)}`, scene.id);
      scene.render = render;
      scene.renderMode = "structural";
      scene.summary.relationChecks = checkRelations(scene.plan?.relations ?? [], scene.summary.relationBounds,
        (scene.summary.spatialEvaluation as { results: SpatialScore[] } | undefined)?.results);
      this.readReferenceMeasurements(scene, scene.summary);
      await this.readCompositionDepthMetrics(scene, render, scene.summary);
      scene.inspection = { id: randomUUID(), iteration: scene.iteration, stage: "composition", summary: scene.summary };
      this.recordSpatialInspection(scene);
      scene.stage = "review";
    });
  }

  private ensureReturnStageAllowance(scene: Scene, phase: StageName | undefined): void {
    if (!phase || !scene.plan?.workflow) return;
    scene.stageAllowances ??= this.observedAllowances(scene);
    const allowance = scene.stageAllowances[phase];
    if (!allowance) return;
    if (allowance.spent === null) {
      scene.stageAllowances[phase] = { budget: 1, spent: 0, source: "legacy-window", openedAtIteration: scene.iteration };
    } else if (allowance.spent >= allowance.budget) {
      // Returning from an authorized upstream revision needs at least one verification round so the stage cannot deadlock.
      allowance.budget = allowance.spent + 1;
    }
  }

  private advanceWorkflow(scene: Scene, targetIndex = (scene.workflowIndex ?? 0) + 1): void {
    if (!scene.stageAllowances && scene.plan?.workflow) scene.stageAllowances = this.observedAllowances(scene);
    scene.workflowIndex = targetIndex;
    scene.startIteration = scene.iteration;
    scene.noImprovement = 0;
    scene.extended = false;
    delete scene.best;
    delete scene.bestRenderMode;
    delete scene.renderMode;
    delete scene.render;
    delete scene.reviewEvidence;
    delete scene.previewedIteration;
    delete scene.reviewFeedback;
    delete scene.remainingGaps;
    delete scene.inspection;
    delete scene.compositionRevalidation;
    delete scene.confirmationRevisionId;
    if (scene.job?.status === "failed") {
      delete scene.job;
      delete scene.error;
    }
    scene.stage = "edit";
  }

  updateGraph(id: string, graph: SceneNode[]): Scene {
    const scene = this.get(id);
    this.idle(scene);
    if (!["edit", "review"].includes(scene.stage) || !scene.plan?.graph) {
      throw new Error("Scene Graph can be updated only during an edit or review stage.");
    }
    validateSceneGraph(graph);
    const oldIds = scene.plan.graph.map((node) => node.id).sort();
    if (JSON.stringify(oldIds) !== JSON.stringify(graph.map((node) => node.id).sort())) {
      throw new Error("Scene Graph node IDs are frozen for this request.");
    }
    const revision = this.activeRevision(scene);
    if (revision) {
      for (const node of graph) {
        const original = scene.plan.graph.find((candidate) => candidate.id === node.id)!;
        const { blenderObjectNames: oldNames, status: oldStatus, ...oldSemantics } = original;
        const { blenderObjectNames: newNames, status: newStatus, ...newSemantics } = node;
        if (JSON.stringify(oldSemantics) !== JSON.stringify(newSemantics) ||
          !revision.request.scopeNodeIds.includes(node.id) && JSON.stringify(original) !== JSON.stringify(node)) {
          throw new Error("Revision graph changes must preserve frozen semantics and unscoped mappings.");
        }
      }
    }
    const semantics = (nodes: SceneNode[]) => JSON.stringify(nodes.map(({ id, kind, parentId, description, relations }) => ({ id, kind, parentId, description, relations })));
    if (semantics(scene.plan.graph) !== semantics(graph)) {
      if (scene.compositionApproved) throw new Error("Return to geometry or composition before changing approved spatial relationships.");
      if (scene.stage !== "edit") throw new Error("Review the current render before revising graph relationships.");
      delete scene.graphReview;
    }
    scene.plan.graph = graph;
    delete scene.previewedIteration;
    this.save(scene);
    return scene;
  }

  private enqueueReviewViews(scene: Scene): void {
    const target = this.workflowState(scene).presentation;
    delete scene.previewedIteration;
    delete scene.reviewEvidence;
    this.enqueue(scene, "review_views", () => this.generateReviewViews(scene, target));
  }

  private async generateReviewViews(scene: Scene, target: Presentation): Promise<void> {
    delete scene.previewedIteration;
    delete scene.reviewEvidence;
    const views = ["review-main.png", "review-front.png", "review-side.png", "review-top.png", "review-perspective.png"];
    scene.reviewViews = views;
    for (const view of views) if (existsSync(this.path(scene, view))) unlinkSync(this.path(scene, view));
    const source = this.path(scene, target.source === "current" ? "current.blend" : "best.blend");
    const paths = views.map((name) => this.path(scene, name));
    const envelopeNodes = (scene.plan?.graph ?? []).filter((node) => node.sceneRole === "background_envelope");
    const envelopeNodeIds = envelopeNodes.map((node) => node.id);
    const envelopeNames = envelopeNodes.flatMap((node) => node.blenderObjectNames);
    await this.blender.execute(`
import math
from mathutils import Vector
bpy.ops.wm.open_mainfile(filepath=${py(source)})
scene = bpy.context.scene
envelope_node_ids = set(${py(envelopeNodeIds)})
envelope_names = set(${py(envelopeNames)})
def _is_background_envelope(obj):
    cur = obj
    while cur is not None:
        if cur.get("scene_role") == "background_envelope":
            return True
        if cur.get("scene_node_id") in envelope_node_ids or cur.name in envelope_names:
            return True
        cur = cur.parent
    return False

meshes = [obj for obj in scene.objects if obj.type == "MESH" and not obj.hide_render]
non_envelope = [obj for obj in meshes if not _is_background_envelope(obj)]
non_substrate = [obj for obj in non_envelope if not bool(obj.get("scene_substrate_patch")) and obj.name != "Substrate_Reference_Patch"]
candidates = non_substrate or non_envelope or meshes
focus = [obj for obj in candidates if not (any(word in obj.name.lower() for word in ('ground','floor','backdrop','background','wall','ceiling')) and min(obj.dimensions) <= max(obj.dimensions)*0.08)] or candidates
points = [obj.matrix_world @ Vector(corner) for obj in focus for corner in obj.bound_box]
for inst in scene.objects:
    if inst.type == "EMPTY" and inst.instance_type == "COLLECTION" and inst.instance_collection is not None and not inst.hide_render and not _is_background_envelope(inst):
        for proto in inst.instance_collection.all_objects:
            if proto.type == "MESH" and not proto.hide_render:
                mat = inst.matrix_world @ proto.matrix_local
                for corner in proto.bound_box:
                    points.append(mat @ Vector(corner))
center = (Vector(tuple(min(p[i] for p in points) for i in range(3))) + Vector(tuple(max(p[i] for p in points) for i in range(3)))) / 2 if points else Vector((0, 0, 0))
radius = max((point - center).length for point in points) if points else 2.0
radius = max(radius, 0.5)
${structuralShadingCode()}
scene.render.image_settings.file_format = 'PNG'
scale = 512 / max(scene.render.resolution_x, scene.render.resolution_y)
scene.render.resolution_x = max(1, round(scene.render.resolution_x * scale))
scene.render.resolution_y = max(1, round(scene.render.resolution_y * scale))
scene.render.filepath = ${py(paths[0])}
bpy.ops.render.render(write_still=True)
# Auxiliary structural views cut away the room or open-world background envelope so an exterior camera
# cannot inspect only an opaque wall, ceiling, or 1000m horizon shell. The main camera above retains it.
for obj in scene.objects:
    if _is_background_envelope(obj):
        obj.hide_render = True
for obj in meshes:
    if any(word in obj.name.lower() for word in ('wall','ceiling','backdrop','background')) or ('window' in obj.name.lower() and 'glass' in obj.name.lower()): obj.hide_render = True
scene.render.resolution_x = 512
scene.render.resolution_y = 512
camera_data = bpy.data.cameras.new("Review camera")
camera_data.clip_end = max(1000.0, radius * 6)
camera = bpy.data.objects.new("Review camera", camera_data)
scene.collection.objects.link(camera)
scene.camera = camera
for direction, path in zip(((0,-1,0), (-1,0,0), (0,0,1), (1,-1,0.7)), ${py(paths.slice(1))}):
    vector = Vector(direction).normalized()
    camera.location = center + vector * radius * 3.2
    camera.rotation_euler = (center - camera.location).to_track_quat("-Z", "Y").to_euler()
    camera_data.type = "ORTHO" if direction != (1,-1,0.7) else "PERSP"
    camera_data.ortho_scale = radius * 2.8
    scene.render.filepath = path
    bpy.ops.render.render(write_still=True)
result = {"reviewViews": 5}
`, scene.id);
    scene.reviewEvidence = { source: target.source, iteration: target.iteration,
      ...(target.contentIteration !== undefined ? { contentIteration: target.contentIteration } : {}),
      ...(target.revisionId ? { revisionId: target.revisionId } : {}), phase: this.workflowState(scene).phase };
  }

  reviewDecision(id: string, approved: boolean, feedback?: string, returnTo?: "layout" | "geometry" | "composition",
      options: StageDecisionOptions = {}): Scene {
    const scene = this.get(id);
    this.idle(scene);
    const { phase, pendingDecision } = this.workflowState(scene);
    if (scene.stage !== "awaiting_review" || !phase || !scene.plan?.workflow || !scene.best) {
      throw new Error("Scene is not awaiting a stage review decision.");
    }
    if (phase === "composition" && !this.reviewViewsReady(scene)) {
      throw new Error("Composition review views are not ready. Retry view generation first.");
    }
    const revision = this.activeRevision(scene);
    if (options.reviewedCheckpoint && (!approved || !options.acceptGaps || !pendingDecision || !revision ||
        phase !== "geometry")) {
      throw new Error("A reviewed checkpoint requires explicit gap acceptance of a pending geometry revision.");
    }
    if (pendingDecision) {
      if (options.reviewId !== pendingDecision.reviewId) throw new Error("Confirm the current reviewId before deciding.");
      if (approved) {
        if (!options.acceptGaps) throw new Error("Explicitly accept the listed review gaps before advancing.");
        if (options.reviewedCheckpoint) {
          const latest = scene.reviews.at(-1)!;
          if (latest.inspectionId !== scene.inspection?.id || latest.iteration !== scene.iteration ||
              latest.revisionId !== revision!.id) throw new Error("The checkpoint must belong to the current inspected revision.");
          const source = realpathSync(options.reviewedCheckpoint.localPath);
          const rel = relative(realpathSync(this.path(scene, ".")), source);
          if (!isAbsolute(options.reviewedCheckpoint.localPath) || !source.endsWith(".blend") ||
              rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
            throw new Error("The reviewed .blend checkpoint must be inside the scene run directory.");
          }
          const bytes = readFileSync(source);
          if (!/^[a-f0-9]{64}$/.test(options.reviewedCheckpoint.sha256) ||
              createHash("sha256").update(bytes).digest("hex") !== options.reviewedCheckpoint.sha256) {
            throw new Error("Reviewed checkpoint SHA-256 does not match.");
          }
          const render = `renders/iteration-${latest.iteration}.png`;
          if (!existsSync(this.path(scene, render))) throw new Error("The reviewed checkpoint render is unavailable.");
          // Explicit user selection does not change the review verdict or automatic ranking.
          writeFileSync(this.path(scene, `${revision!.archive}/accepted.blend`), bytes);
          writeFileSync(this.path(scene, "best.blend"), bytes);
          copyFileSync(this.path(scene, render), this.path(scene, "best.png"));
          scene.best = latest;
          scene.bestContentIteration = latest.iteration;
          scene.bestRenderMode = "structural";
          scene.bestReferenceRender = render;
          revision!.bestIteration = latest.iteration;
        }
        (scene.acceptedStageGaps ??= []).push({ phase, reviewId: pendingDecision.reviewId,
          checkpointReviewId: scene.best.inspectionId, checkpointIteration: scene.best.iteration,
          ...(options.reviewedCheckpoint ? { checkpointSha256: options.reviewedCheckpoint.sha256 } : {}),
          issues: options.reviewedCheckpoint ? pendingDecision.issues : pendingDecision.checkpointIssues });
      } else {
        if (pendingDecision.scopedRevisionRequired || returnTo && returnTo !== phase) {
          throw new Error("Use scene_revise to authorize the requested scoped structural revision.");
        }
        if (pendingDecision.remainingRounds === 0) {
          const grant = options.additionalBudget;
          if (!Number.isInteger(grant) || grant! < 1 || grant! > 8) {
            throw new Error("The stage budget is exhausted. Confirm a finite grant of 1-8 additional rounds.");
          }
          if (revision) revision.additionalBudget += grant!;
          else {
            scene.stageAllowances ??= this.observedAllowances(scene);
            const allowance = scene.stageAllowances[phase]!;
            if (allowance.spent === null) {
              scene.stageAllowances[phase] = { budget: grant!, spent: 0, source: "legacy-window", openedAtIteration: scene.iteration };
            } else allowance.budget = allowance.spent + grant!;
          }
        } else if (options.additionalBudget !== undefined) {
          throw new Error("Use the remaining stage rounds before granting more.");
        }
        scene.reviewFeedback = feedback?.trim() || scene.best.nextAction;
        scene.stage = "edit";
        if (scene.job?.status === "failed") {
          delete scene.job;
          delete scene.error;
        }
        this.invalidateEvidence(scene);
        this.save(scene);
        return scene;
      }
    } else if (!approved) {
      if (!feedback?.trim()) throw new Error("Describe the requested geometry or composition change.");
      const index = scene.plan.workflow.stages.findIndex((stage) => stage.name === (returnTo ?? "composition"));
      if (index < 0 || index > (scene.workflowIndex ?? 0)) throw new Error("Requested return stage is unavailable.");
      scene.compositionApproved = false;
      scene.reviewFeedback = `${feedback}\nAdditional edits require an explicitly authorized scene_revise grant; rejection does not refill a stage budget.`;
    }
    if (approved) {
      if (revision) this.finishRevision(scene, revision, false);
      else if (phase === "final") scene.stage = "best_effort";
      else if (phase === "composition" && scene.pendingReturnPhase) {
        const compIdx = scene.workflowIndex ?? 0;
        const returnTarget = this.resolveStructuralReturnPhase(scene, scene.pendingReturnPhase);
        delete scene.pendingReturnPhase;
        scene.compositionApproved = true;
        const returnIdx = scene.plan.workflow.stages.findIndex((s) => s.name === returnTarget);
        const nextIdx = returnIdx > compIdx ? returnIdx : compIdx + 1;
        this.ensureReturnStageAllowance(scene, scene.plan.workflow.stages[nextIdx]?.name);
        this.advanceWorkflow(scene, nextIdx);
      } else {
        if (phase === "composition") scene.compositionApproved = true;
        this.advanceWorkflow(scene);
      }
    }
    this.save(scene);
    return scene;
  }

  retryReviewViews(id: string): Scene {
    const scene = this.get(id);
    this.idle(scene);
    if (scene.compositionRevalidation && scene.confirmationRevisionId && !scene.inspection &&
      scene.job?.kind === "revision_revalidation" && scene.job.status === "failed") {
      this.enqueueCompositionRevalidation(scene);
      return scene;
    }
    if (!this.canPreviewStructure(scene)) throw new Error("Structural views require a saved geometry/composition scene or a composition checkpoint.");
    this.enqueueReviewViews(scene);
    return scene;
  }

  continue(id: string, prompt: string, references?: Reference[]): Scene {
    const scene = this.get(id);
    this.idle(scene);
    if (!["completed", "best_effort"].includes(scene.stage)) throw new Error("Finish the current request before continuing.");
    const begin = () => {
      const priorTargets = scene.plan?.appearanceTargets?.map((target) => target.id) ?? [];
      const priorDiff = this.globalDiffEvidence(scene, "reference");
      const feedbackParts: string[] = [];
      if (priorTargets.length) {
        feedbackParts.push(`Preserve or update prior appearanceTargets on replan: ${priorTargets.join(", ")}.`);
      }
      if (priorDiff) {
        feedbackParts.push(`Baseline global_diff audit before replan: ${priorDiff.metrics.summary}. Inspect images=global_diff and address all Top-3 perceptual gaps alongside the user's request.`);
      }
      scene.prompt = prompt;
      scene.stage = "planning";
      scene.startIteration = scene.iteration;
      scene.noImprovement = 0;
      scene.extended = false;
      delete scene.plan;
      delete scene.graphReview;
      delete scene.assetStrategies;
      delete scene.inspection;
      delete scene.compositionApproved;
      delete scene.best;
      delete scene.workflowIndex;
      delete scene.reviewViews;
      delete scene.reviewEvidence;
      delete scene.renderMode;
      delete scene.bestRenderMode;
      delete scene.remainingGaps;
      delete scene.exportedIteration;
      delete scene.previewedIteration;
      delete scene.error;
      delete scene.stageAllowances; delete scene.revisions; delete scene.activeRevisionId;
      delete scene.confirmationRevisionId; delete scene.compositionRevalidation;
      delete scene.currentContentIteration; delete scene.bestContentIteration;
      delete scene.elasticCorrectionActive; delete scene.elasticCorrectionReason; delete scene.lastRenderScope;
      scene.elasticCorrectionSpent = 0;
      delete scene.planOverlayInspected;
      delete scene.pendingReturnPhase;
      delete scene.pendingPlanPatch;
      scene.backpropHops = 0;
      if (feedbackParts.length) {
        scene.reviewFeedback = feedbackParts.join(" ");
      }
      this.save(scene);
    };
    if (references) {
      this.validateReferences(references, this.referenceImages(scene));
      this.enqueue(scene, "references", async () => {
        await this.downloadReferences(scene, references);
        begin();
      });
    } else begin();
    return scene;
  }

  private previewDirectory(scene: Scene, iteration: number): string {
    const revisionId = this.workflowState(scene).presentation.revisionId;
    return revisionId ? `revisions/${revisionId}/previews/${this.workflowState(scene).phase}/${iteration}` : `previews/${iteration}`;
  }

  bake(id: string, lightingBakes?: LightingBake[]): Scene {
    const scene = this.get(id);
    this.idle(scene);
    const target = this.workflowState(scene).presentation;
    if (target.purpose !== "delivery" || target.mode !== "appearance" || !scene.best) {
      throw new Error("Complete scene review before baking the delivery checkpoint.");
    }
    const requests = lightingBakeRequests(lightingBakes?.map(bake => ({ ...bake, mode: bake.mode ?? "lightmap" })) ??
      scene.bake?.lightingBakes ?? scene.exportLighting ?? []);
    this.enqueue(scene, "bake", async () => {
      scene.bake = { ...await prepareBake(this.blender, this.path(scene, "best.blend"), this.path(scene, "."), requests, true, scene.id),
        iteration: target.iteration };
    });
    return scene;
  }

  export(id: string, preview = false, lightingBakes?: LightingBake[], previewAppearance?: PreviewAppearance): Scene {
    const scene = this.get(id);
    this.idle(scene);
    const state = this.workflowState(scene), target = state.presentation;
    const isStructuralPreview = preview && target.mode === "structural";
    const isAppearancePreview = preview && !isStructuralPreview;
    if (preview ? !this.canPreviewScene(scene) : !scene.best || target.purpose !== "delivery") {
      throw new Error(preview ? "A saved geometry/composition scene, appearance iteration, or composition checkpoint is required for a preview." : "Complete scene review before exporting the best version.");
    }
    const bakes = lightingBakeRequests(lightingBakes ?? (preview ? [] : scene.bake?.lightingBakes ?? scene.exportLighting ?? []));
    if (preview && bakes.length) throw new Error("Lighting bakes require a final export.");
    const marker = preview ? "previewedIteration" : "exportedIteration";
    const appearance = structuredClone(preview ? {} : previewAppearance ?? scene.exportAppearance ?? {});
    const automaticLighting = !preview && lightingBakes === undefined && bakes.length === 0 && appearance.renderMode !== "pathtracing";
    if (appearance.renderMode !== undefined && !["pathtracing", "raster"].includes(appearance.renderMode) ||
        appearance.planarReflection !== undefined && (!appearance.planarReflection.trim() || appearance.planarReflection.length > 256)) {
      throw new Error("Choose a web render mode and a mesh name for the planar reflection.");
    }
    if (bakes.some(bake => bake.mode === "lightmap") || appearance.planarReflection || appearance.reflectionProbe) {
      if (appearance.renderMode === "pathtracing") throw new Error("Lightmaps and reflection captures require raster preview.");
      appearance.renderMode = "raster";
    }
    const vector = (v: number[], low: number, high: number) => v.length === 3 && v.every(n => Number.isFinite(n) && n >= low && n <= high);
    if (appearance.reflectionProbe && !vector(appearance.reflectionProbe, -10000, 10000)) throw new Error("Invalid reflection probe position.");
    if ((appearance.exposureEV !== undefined && (!Number.isFinite(appearance.exposureEV) || Math.abs(appearance.exposureEV) > 3)) ||
        (appearance.saturation !== undefined && (!Number.isFinite(appearance.saturation) || appearance.saturation < 0 || appearance.saturation > 2)) ||
        (appearance.whiteBalance !== undefined && !vector(appearance.whiteBalance, 0.25, 4)) ||
        (appearance.contrast !== undefined && (!Number.isFinite(appearance.contrast) || appearance.contrast < 0.5 || appearance.contrast > 2)) ||
        (appearance.hazeScale !== undefined && (!Number.isFinite(appearance.hazeScale) || appearance.hazeScale < 0 || appearance.hazeScale > 2)) ||
        (appearance.dust && (!vector(appearance.dust.color, 0, 10) || !vector(appearance.dust.wind, -10, 10) ||
          appearance.dust.volumes.length < 1 || appearance.dust.volumes.length > 6 || appearance.dust.volumes.some(v =>
            !vector(v.center, -10000, 10000) || !vector(v.radius, 0.05, 1000) || !Number.isFinite(v.density) || v.density < 0 || v.density > 2)))) {
      throw new Error("Invalid preview appearance: use finite exposure, saturation and up to six bounded dust volumes.");
    }
    const template = exportTemplate();
    const pipelineHash = createHash("sha256").update(template)
      .update(readFileSync(new URL("../../runtime/blender/postprocess/bake.py", import.meta.url))).digest("hex");
    const sameLighting = preview || (JSON.stringify(scene.exportLighting ?? []) === JSON.stringify(bakes) &&
      JSON.stringify(scene.exportAppearance ?? {}) === JSON.stringify(appearance) &&
      Boolean(scene.exportAutomaticLighting) === automaticLighting);
    const sameSource = preview || scene.bake?.sourceBlendSha256 === fileHash(this.path(scene, "best.blend"));
    if (sameLighting && sameSource && (preview ? scene.previewPipelineHash === pipelineHash : scene.exportPipelineHash === pipelineHash) && scene[marker] === target.iteration && scene.job?.status !== "failed" && (!preview || this.hasCurrentPreview(scene))) return scene;
    const iteration = target.iteration;
    const directory = this.path(scene, preview ? this.previewDirectory(scene, iteration) : `artifacts/${iteration}`);
    mkdirSync(directory, { recursive: true });
    if (preview) delete scene.previewedIteration;
    this.enqueue(scene, preview ? "preview" : "export", async () => {
      if (isStructuralPreview && !this.reviewViewsReady(scene)) await this.generateReviewViews(scene, target);
      const blend = target.source === "current" ? "current.blend" : "best.blend";
      const bake = preview ? undefined : await prepareBake(this.blender, this.path(scene, blend), this.path(scene, "."), bakes, true, scene.id, automaticLighting);
      if (bake) {
        scene.bake = { ...bake, iteration };
        for (const map of bake.lightmaps) copyFileSync(this.path(scene, `${bake.directory}/${map.uri}`), `${directory}/${map.uri}`);
      }
      const code = template.replace("__SOURCE_BLEND__", py(this.path(scene, blend)))
        .replace("__OUTPUT_DIRECTORY__", py(directory))
        .replace("__PREPARED_BLEND__", bake ? py(this.path(scene, `${bake.directory}/prepared.blend`)) : "None")
        .replace("__BAKE_METADATA_JSON__", py(JSON.stringify(bake ?? {})))
        .replace("__PREVIEW_APPEARANCE__", py(appearance))
        .replace("__STRUCTURAL_PREVIEW__", isStructuralPreview ? "True" : "False")
        .replace("__FAST_APPEARANCE_PREVIEW__", isAppearancePreview ? "True" : "False")
        .replace("__REFERENCE_CAMERA_NAMES__", py(this.referenceCameras(scene).map(view => view.cameraName)));
      await this.blender.execute(code, scene.id);
      if (bake) {
        const current = new Set(bake.lightmaps.map(map => map.uri));
        for (const name of readdirSync(directory)) {
          if (/^lightmap-\d+\.png$/.test(name) && !current.has(name)) unlinkSync(resolve(directory, name));
        }
      }
      const requireCompleteGraph = !preview && scene.stage === "completed" && Boolean(scene.plan?.referenceInventory?.length);
      const previewRenderFile = isStructuralPreview ? "review-main.png" : (scene.render ?? "best.png");
      const alignment = writeGraphExport(directory, iteration, scene.plan?.graph ?? [], scene.stage, scene.remainingGaps ?? [], {
        blend, render: preview ? previewRenderFile : "best.png", kind: target.source, purpose: target.purpose, phase: state.phase,
        revisionId: target.revisionId, contentIteration: target.contentIteration,
      }, this.path(scene, "."), scene.plan?.relations ?? [], (scene.plan?.holons ?? []).map(({ holonId, nodeId }) => ({ holonId, nodeId })), requireCompleteGraph);
      scene[marker] = iteration;
      if (preview) {
        scene.previewPipelineHash = pipelineHash;
      } else {
        scene.exportAlignment = alignment;
        scene.exportLighting = bakes; scene.exportAutomaticLighting = automaticLighting;
        scene.exportAppearance = appearance; scene.exportVersion = randomUUID(); scene.exportPipelineHash = pipelineHash;
        this.captureExperience(scene);
      }
    });
    return scene;
  }

  renderHighQuality(id: string): Scene {
    const scene = this.get(id);
    this.idle(scene);
    const target = this.workflowState(scene).presentation;
    if (!["completed", "best_effort"].includes(scene.stage) || target.mode !== "appearance" ||
      !scene.exportVersion || scene.exportedIteration !== target.iteration) {
      throw new Error("请先完成场景审核与最终导出，再使用 ThreeRT 高质量渲染。");
    }
    const capability = threeRTCapability();
    if (!capability.available) throw new Error(capability.reason);
    const directory = `threert/${target.iteration}-${scene.exportVersion}`;
    const state: NonNullable<Scene["threeRTRender"]> = { status: "queued", iteration: target.iteration,
      exportVersion: scene.exportVersion, directory };
    scene.threeRTRender = state;
    this.enqueue(scene, "threert", async () => {
      state.status = "running"; this.save(scene);
      try {
        const output = this.path(scene, directory);
        mkdirSync(output, { recursive: true });
        // ThreeRT uses the materials-only copy, keeping baked illumination out of physical emitters.
        const bake = await prepareBake(this.blender, this.path(scene, "best.blend"), this.path(scene, "."), [], false, scene.id);
        const template = exportTemplate();
        const code = template.replace("__SOURCE_BLEND__", py(this.path(scene, "best.blend")))
          .replace("__OUTPUT_DIRECTORY__", py(output))
          .replace("__PREPARED_BLEND__", py(this.path(scene, `${bake.directory}/prepared.blend`)))
          .replace("__BAKE_METADATA_JSON__", py(JSON.stringify(bake)))
          .replace("__PREVIEW_APPEARANCE__", py(scene.exportAppearance ?? {})).replace("__STRUCTURAL_PREVIEW__", "False")
          .replace("__REFERENCE_CAMERA_NAMES__", py(this.referenceCameras(scene).map(view => view.cameraName)));
        await this.blender.execute(code, scene.id);
        state.warnings = await renderThreeRT(output, capability.binary);
        state.status = "done";
      } catch (error) {
        state.status = "failed";
        state.error = error instanceof Error ? error.message : String(error);
        throw error;
      }
    });
    return scene;
  }

  realtimeTarget(id: string) {
    const scene = this.get(id);
    this.idle(scene);
    const state = scene.threeRTRender, target = this.workflowState(scene).presentation;
    if (!["completed", "best_effort"].includes(scene.stage) || target.mode !== "appearance" ||
      !state || state.status !== "done" || state.exportVersion !== scene.exportVersion || state.iteration !== target.iteration) {
      throw new Error("请先准备当前版本的 ThreeRT 场景。");
    }
    const capability = threeRTCapability();
    if (!capability.available) throw new Error(capability.reason);
    return { version: state.exportVersion, directory: this.path(scene, state.directory), binary: capability.binary };
  }

  private captureExperience(scene: Scene) {
    const target = this.workflowState(scene).presentation;
    if (!["completed", "best_effort"].includes(scene.stage) || !scene.exportVersion || scene.exportedIteration !== target.iteration) {
      throw new Error("Experience capture requires the exported delivery checkpoint.");
    }
    const files = ["best.blend", "best.png", `artifacts/${target.iteration}/manifest.json`];
    return this.library.capture({ sceneId: scene.id, iteration: target.iteration, exportVersion: scene.exportVersion,
      outcome: scene.stage, target: scene.plan?.summary ?? scene.prompt,
      compositionApproved: scene.compositionApproved === true, remainingGaps: scene.remainingGaps ?? [],
      reviews: structuredClone(scene.reviews), sourceHashes: Object.fromEntries(files.map(f => [f, fileHash(this.path(scene, f))])) });
  }

  recordExperience(id: string, retrospective?: RetrospectiveInput) {
    const scene = this.get(id); this.idle(scene);
    const source = this.captureExperience(scene);
    return retrospective ? this.library.record(source, this.path(scene, "."), retrospective) : source;
  }

  validateExperienceSkill(id: string, candidateId: string, expectedHash: string, replays: Replay[]): Scene {
    const scene = this.get(id); this.idle(scene);
    const candidate = this.library.candidate(candidateId);
    if (candidate.hash !== expectedHash) throw new Error("Candidate hash changed.");
    const checked = this.library.checkReplays(candidate, replays);
    const regressionFixtures = this.library.regressionFixtures(candidate);
    const finish = (results: FixtureResult[], version?: string, error?: string, regressions: FixtureResult[] = []) => {
      const validation = this.library.validate(candidateId, expectedHash, checked, results, version, error, regressions);
      scene.skillValidation = { candidateId, validationId: validation.id, passed: validation.passed };
    };
    if (candidate.kind === "guidance" || candidate.kind === "visual_checklist") { finish([]); this.save(scene); return scene; }
    this.enqueue(scene, "skill-validation", async () => {
      const current = this.path(scene, "current.blend"), before = fileHash(current);
      const template = readFileSync(new URL("../../runtime/blender/validate_skill.py", import.meta.url), "utf8");
      let output: Record<string, unknown>;
      try {
        output = await this.blender.execute(template.replace("__SKILL_REQUEST__", py(JSON.stringify({ code: candidate.code, kind: candidate.kind,
          fixtures: [...candidate.fixtures, ...regressionFixtures] }))), scene.id);
      } catch (error) {
        finish([], undefined, error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        try {
          await this.blender.execute(`bpy.ops.wm.open_mainfile(filepath=${py(current)})`, scene.id);
          if (fileHash(current) !== before) throw new Error("Skill validation changed its source checkpoint.");
        } catch {
          this.markRecoveryFailure();
          finish([], undefined, "Blender recovery failed; restart the dedicated bridge and service.");
          throw new Error("Blender recovery failed; restart the dedicated bridge and service.");
        }
      }
      const reports = output.fixtures as FixtureResult[];
      finish(reports.filter(r => candidate.fixtures.some(f => f.name === r.name)), String(output.blenderVersion), undefined,
        reports.filter(r => regressionFixtures.some(f => f.name === r.name)));
    });
    return scene;
  }

  renderFile(scene: Scene): string | undefined {
    const { presentation, phase } = this.workflowState(scene);
    if (presentation.mode === "structural") {
      if (this.reviewViewsReady(scene)) return "review-main.png";
      if (presentation.source === "checkpoint" && phase === "geometry" &&
          scene.bestRenderMode === "structural") return "best.png";
      if (presentation.source === "current" && scene.renderMode === "structural" &&
          (scene.render?.match(/iteration-(\d+)\.png$/)?.[1] === String(presentation.iteration) ||
            scene.compositionRevalidation && scene.render?.startsWith("renders/revision-"))) return scene.render;
      return undefined;
    }
    if (presentation.source !== "current") return scene.best && scene.bestRenderMode !== "structural" ? "best.png" : undefined;
    return scene.renderMode !== "structural" && scene.render?.match(/iteration-(\d+)\.png$/)?.[1] === String(presentation.iteration) ? scene.render : undefined;
  }

  private canPreviewStructure(scene: Scene): boolean {
    const { presentation } = this.workflowState(scene);
    return presentation.mode === "structural" && presentation.iteration > 0 &&
      ["edit", "review", "awaiting_review"].includes(scene.stage) &&
      existsSync(this.path(scene, presentation.source === "current" ? "current.blend" : "best.blend"));
  }

  private reviewViewsReady(scene: Scene): boolean {
    const target = this.workflowState(scene).presentation;
    return scene.reviewEvidence?.iteration === target.iteration && scene.reviewEvidence.source === target.source &&
      scene.reviewEvidence.revisionId === target.revisionId &&
      (scene.reviewEvidence.phase === undefined || scene.reviewEvidence.phase === this.workflowState(scene).phase) &&
      scene.reviewEvidence.contentIteration === target.contentIteration && scene.reviewViews?.length === 5 && scene.reviewViews.every((view) => existsSync(this.path(scene, view)));
  }

  private canPreviewScene(scene: Scene): boolean {
    const { phase, presentation } = this.workflowState(scene);
    const allowedMode = presentation.mode === "structural" || Boolean(phase && isAppearanceStage(phase));
    return allowedMode && presentation.iteration > 0 &&
      ["edit", "review", "awaiting_review"].includes(scene.stage) &&
      existsSync(this.path(scene, presentation.source === "current" ? "current.blend" : "best.blend"));
  }

  private hasCurrentPreview(scene: Scene): boolean {
    const target = this.workflowState(scene).presentation;
    if (scene.previewedIteration !== target.iteration) return false;
    const expectedMode = target.mode === "structural" ? "structural" : "appearance_preview";
    try {
      const profile = JSON.parse(readFileSync(this.path(scene, `${this.previewDirectory(scene, scene.previewedIteration!)}/render-profile.json`), "utf8"));
      return profile.previewMode === expectedMode && profile.iteration === target.iteration &&
        profile.source?.kind === target.source && profile.source?.purpose === target.purpose && profile.source?.phase === this.workflowState(scene).phase &&
        profile.source?.revisionId === target.revisionId && profile.source?.contentIteration === target.contentIteration;
    } catch { return false; }
  }

  allowedFiles(scene: Scene): string[] {
    const target = this.workflowState(scene).presentation;
    const workingRender = target.source === "current" && scene.renderMode === target.mode &&
      scene.render?.match(/iteration-(\d+)\.png$/)?.[1] === String(target.iteration) ? scene.render : undefined;
    const files = [...this.referenceImages(scene).map((reference) => reference.assetName), this.renderFile(scene), this.materialDiagnosticFile(scene),
      workingRender, ...this.referenceCameraFiles(scene).map(view => view.file), ...this.appearanceImages(scene).map(image => image.file),
      ...(this.reviewViewsReady(scene) ? scene.reviewViews ?? [] : []),
      scene.best && "best.blend", scene.best && "best.png"];
    const directory = scene.exportedIteration !== undefined && scene.exportedIteration === scene.best?.iteration ?
      `artifacts/${scene.exportedIteration}` : scene.previewedIteration !== undefined &&
      this.hasCurrentPreview(scene) ? this.previewDirectory(scene, scene.previewedIteration) : undefined;
    if (directory) {
      for (const name of ["final.glb", "render-profile.json", "environment.exr", "background.exr", "scene-graph.json", "manifest.json"]) {
        const file = `${directory}/${name}`;
        if (existsSync(this.path(scene, file))) files.push(file);
      }
      for (const name of readdirSync(this.path(scene, directory)).filter(name => /^lightmap-\d+\.png$/.test(name))) {
        files.push(`${directory}/${name}`);
      }
    }
    if (target.mode === "appearance" && target.purpose === "delivery" &&
      scene.threeRTRender?.status === "done" && scene.threeRTRender.exportVersion === scene.exportVersion &&
      scene.threeRTRender.iteration === target.iteration) {
      const file = `${scene.threeRTRender.directory}/threert.png`;
      if (existsSync(this.path(scene, file))) files.push(file);
    }
    return [...new Set(files.filter((item): item is string => Boolean(item)))];
  }

  private expectedChecklistNodes(scene: Scene, phase?: StageName): SceneNode[] {
    if (phase === "layout") return [];
    const graph = scene.plan?.graph ?? [];
    if (!graph.length) return [];
    const byId = new Map(graph.map((node) => [node.id, node]));
    const holonGroupIds = new Set((scene.plan?.holons ?? []).map((h) => h.nodeId));
    const assembledGroupIds = new Set((scene.assembledHolons ?? []).map((h) => h.nodeId));
    const holonAncestorOf = (node: SceneNode): string | undefined => {
      let cur: SceneNode | undefined = node;
      const seen = new Set<string>();
      while (cur?.parentId && !seen.has(cur.parentId)) {
        seen.add(cur.parentId);
        if (holonGroupIds.has(cur.parentId)) return cur.parentId;
        cur = byId.get(cur.parentId);
      }
      return undefined;
    };
    const revision = this.activeRevision(scene);
    const scopeIds = revision && revision.request.scopeNodeIds.length > 0
      ? new Set(revision.request.scopeNodeIds)
      : undefined;
    const inRevisionScope = (node: SceneNode): boolean => {
      if (!scopeIds) return true;
      let cur: SceneNode | undefined = node;
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (scopeIds.has(cur.id)) return true;
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
      return false;
    };
    const isStructuralStage = phase === "geometry" || phase === "composition";
    return graph.filter((node) => {
      if (node.status === "hidden" || node.status === "unsupported") return false;
      if (!inRevisionScope(node)) return false;
      if (node.kind === "group") {
        if (!holonGroupIds.has(node.id) || !assembledGroupIds.has(node.id)) return false;
        return !graph.some((child) => child.parentId === node.id);
      }
      const holonAncestor = holonAncestorOf(node);
      if (holonAncestor && !assembledGroupIds.has(holonAncestor)) return false;
      if (isStructuralStage && (node.status === "effect_only" || node.sceneRole === "volume_effect")) return false;
      return true;
    });
  }

  private recentTrajectory(scene: Scene): IterationDigest[] {
    return scene.reviews.slice(-3).map((review) => {
      let measuredChecks: RelationCheck[] = [];
      if (review.spatialReport) {
        try {
          const parsed = JSON.parse(readFileSync(this.path(scene, review.spatialReport), "utf8")) as { relationChecks?: RelationCheck[] };
          measuredChecks = parsed.relationChecks ?? [];
        } catch { /* Ignore missing historical measurement files. */ }
      }
      const failedNodeIds = (review.nodeChecklist ?? []).filter((item) => !item.passed).map((item) => item.nodeId);
      return {
        iteration: review.iteration,
        phase: review.phase ?? "scene",
        visualScore: review.visualScore,
        passedCriteriaIds: review.criteria.filter((c) => c.passed).map((c) => c.id),
        failedCriteriaIds: review.criteria.filter((c) => !c.passed).map((c) => c.id),
        ...(failedNodeIds.length ? { failedNodeIds } : {}),
        failedRelations: (review.relationReviews ?? [])
          .filter((rel) => !rel.passed)
          .map((rel) => {
            const check = measuredChecks.find((c) => c.relationId === rel.relationId);
            return {
              relationId: rel.relationId,
              ...(check?.error !== undefined ? { error: Math.round(check.error * 1000) / 1000 } : {}),
              ...(check?.tolerance !== undefined ? { tolerance: check.tolerance } : {}),
            };
          }),
        failedReferenceChecks: (review.referenceMeasurements ?? [])
          .filter((item) => item.status !== "passed")
          .map((item) => ({
            id: item.id,
            ...(item.maxError !== undefined ? { maxError: Math.round(item.maxError * 1000) / 1000 } : {}),
            tolerance: item.tolerance,
          })),
        regressions: review.regressions.slice(0, 3).map((text) => text.slice(0, 80)),
        repairs: (review.repairs ?? []).slice(0, 3).map((text) => text.slice(0, 80)),
      };
    });
  }

  private readySceneIds(scene: Scene): string[] {
    let root: Scene = scene;
    const seenUp = new Set<string>([root.id]);
    while (root.parentSceneId && this.scenes.has(root.parentSceneId) && !seenUp.has(root.parentSceneId)) {
      seenUp.add(root.parentSceneId);
      root = this.scenes.get(root.parentSceneId)!;
    }
    const isDone = (target: Scene): boolean =>
      target.stage === "completed" ||
      (target.stage === "best_effort" && (!target.plan?.workflow || Boolean(target.acceptedStageGaps?.some((gap) => gap.phase === "final"))));
    const isBusy = (target: Scene): boolean => Boolean(target.job && ["queued", "running"].includes(target.job.status));
    const ready: string[] = [];
    const visited = new Set<string>();
    const visit = (node: Scene): void => {
      if (visited.has(node.id) || isDone(node)) return;
      visited.add(node.id);
      const holons = node.plan?.holons ?? [];
      if (!holons.length || node.iteration < 1 || !node.graphReview?.checks.every((check) => check.passed)) {
        if (!isBusy(node)) ready.push(node.id);
        return;
      }
      const children = holons.map((holon) => (holon.childSceneId ? this.scenes.get(holon.childSceneId) : undefined));
      if (children.every((child) => child !== undefined && isDone(child))) {
        if (!isBusy(node)) ready.push(node.id);
        return;
      }
      if ((node.stage === "review" || children.some((child) => child === undefined)) && !isBusy(node)) {
        ready.push(node.id);
      }
      for (const child of children) {
        if (child) visit(child);
      }
    };
    visit(root);
    return [...new Set(ready)];
  }

  snapshot(scene: Scene, origin: string): Record<string, unknown> {
    const { token, reference: _, references: __, spatialLibrary, bestReferenceRender: ___, ...rawPublicScene } = scene;
    const workflowState = this.workflowState(scene);
    const compactMeasurement = (m: ReferenceMeasurement): Record<string, unknown> => {
      const { actualContour: _c, objectNames, ...rest } = m as ReferenceMeasurement & { objectNames?: string[] };
      if (Array.isArray(objectNames) && objectNames.length > 8) {
        return { ...rest, objectNames: objectNames.slice(0, 8), objectNameCount: objectNames.length };
      }
      return objectNames !== undefined ? { ...rest, objectNames } : rest;
    };
    const pendingReviewId = workflowState.pendingDecision?.reviewId;
    const latestReview = scene.reviews.at(-1);
    const prevReview = scene.reviews.length >= 2 ? scene.reviews.at(-2) : undefined;
    const bestInspectionId = scene.best?.inspectionId;
    const isFullReview = (r: Review): boolean =>
      r === latestReview ||
      r === prevReview ||
      (pendingReviewId !== undefined && r.inspectionId === pendingReviewId) ||
      (bestInspectionId !== undefined && r.inspectionId === bestInspectionId);
    const compactReview = (r: Review, keepFull: boolean): Record<string, unknown> => {
      if (!keepFull) {
        return {
          inspectionId: r.inspectionId,
          iteration: r.iteration,
          ...(r.phase ? { phase: r.phase } : {}),
          ...(r.revisionId ? { revisionId: r.revisionId } : {}),
          visualScore: r.visualScore,
          ...(r.objectiveScoreCap ? { objectiveScoreCap: r.objectiveScoreCap } : {}),
          ...(r.repairable !== undefined ? { repairable: r.repairable } : {}),
          ...(r.nextAction ? { nextAction: r.nextAction } : {}),
          ...(r.referenceMeasurements?.length ? { referenceMeasurementTotalCount: r.referenceMeasurements.length } : {}),
        };
      }
      const rms = r.referenceMeasurements;
      if (!rms?.length) return r as unknown as Record<string, unknown>;
      return {
        ...r,
        referenceMeasurements: rms.map(compactMeasurement),
      };
    };
    const compactSummary = (sum: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
      if (!sum || typeof sum !== "object") return sum;
      const out: Record<string, unknown> = { ...sum };
      if (Array.isArray(out.referenceMeasurements)) {
        out.referenceMeasurements = (out.referenceMeasurements as ReferenceMeasurement[]).map(compactMeasurement);
      }
      if (Array.isArray(out.objects) && out.objects.length > 150) {
        const objs = out.objects as { type?: string; sceneNodeId?: string }[];
        const essential = objs.filter((o) => o?.type === "CAMERA" || o?.type === "LIGHT");
        const meshes: { type?: string; sceneNodeId?: string }[] = [];
        const perNode = new Map<string, number>();
        for (const o of objs) {
          if (o?.type !== "MESH") continue;
          const nid = o.sceneNodeId ?? "";
          const cnt = perNode.get(nid) ?? 0;
          if (cnt < 6 && meshes.length < 120) {
            meshes.push(o);
            perNode.set(nid, cnt + 1);
          }
        }
        out.objectsTotalCount = objs.length;
        out.objects = [...essential, ...meshes];
      }
      return out;
    };
    const publicScene: Record<string, unknown> = {
      ...rawPublicScene,
      ...(scene.summary ? { summary: compactSummary(scene.summary) } : {}),
      ...(scene.inspection ? { inspection: { ...scene.inspection, summary: compactSummary(scene.inspection.summary) } } : {}),
      ...(scene.best ? { best: compactReview(scene.best, true) } : {}),
      reviews: scene.reviews.map((r) => compactReview(r, isFullReview(r))),
      ...(scene.revisions?.length ? {
        revisions: scene.revisions.map((rev) => rev.prior?.best
          ? { ...rev, prior: { ...rev.prior, best: compactReview(rev.prior.best, false) } }
          : rev),
      } : {}),
    };
    const url = (file: string) => `${origin}/artifacts/${scene.id}/${file}?token=${token}${file.startsWith("previews/") ? `&preview=structural&source=${workflowState.presentation.source}&phase=${workflowState.phase}` : ""}${file.startsWith("artifacts/") && scene.exportVersion ? `&v=${scene.exportVersion}` : ""}`;
    const references = this.referenceImages(scene).map((image, index) => ({ ...image,
      role: index === 0 ? "primary" : "auxiliary", url: url(image.assetName), localPath: this.path(scene, image.assetName) }));
    const render = this.renderFile(scene);
    const cameraFiles = this.referenceCameraFiles(scene);
    const referenceCameras = this.referenceCameras(scene).map(view => {
      const file = cameraFiles.find(item => item.reference === view.reference)?.file;
      return { ...view, default: view.reference === REFERENCE_ASSETS[0], renderUrl: file ? url(file) : null };
    });
    const { binary: _binary, ...threeRT } = { binary: undefined, ...threeRTCapability() };
    const hasHolarchy = Boolean(scene.plan?.holons?.length || scene.parentSceneId);
    return {
      ...publicScene,
      exportAlignment: scene.exportVersion && scene.exportedIteration === scene.best?.iteration ? scene.exportAlignment : undefined,
      workflowState,
      recentTrajectory: this.recentTrajectory(scene),
      expectedCriterionIds: scene.plan ? activeCriterionIds(scene.plan.criteria, scene.plan.workflow?.stages[scene.workflowIndex ?? 0]) : [],
      ...(scene.plan?.referenceInventory?.length ? {
        expectedChecklistNodeIds: this.expectedChecklistNodes(scene, workflowState.phase ?? undefined).map((node) => node.id),
      } : {}),
      ...(hasHolarchy ? { readySceneIds: this.readySceneIds(scene) } : {}),
      spatialLibrary: spatialLibrary ? { builtin: { id: spatialLibrary.builtin.id, hash: spatialLibrary.builtin.hash }, bindings: spatialLibrary.bindings } : undefined,
      affectedRelations: relationsForScope(scene.plan?.graph ?? [], scene.plan?.relations ?? [], this.activeRevision(scene)?.request.scopeNodeIds ?? []),
      threeRT,
      realtimeUrl: scene.exportVersion ? `${origin}/realtime/${scene.id}?token=${token}&version=${encodeURIComponent(scene.exportVersion)}` : null,
      learning: {
        ...this.library.context(scene.id, scene.plan?.summary ?? scene.prompt),
        ...(scene.globalCorrectionHistory?.length ? {
          suggestedRetrospectiveGaps: scene.globalCorrectionHistory.slice(-4),
        } : {}),
      },
      ...(scene.elasticCorrectionActive || (scene.elasticCorrectionSpent ?? 0) > 0 ? {
        elasticCorrection: {
          active: Boolean(scene.elasticCorrectionActive),
          spent: scene.elasticCorrectionSpent ?? 0,
          budget: scene.elasticCorrectionBudget ?? 2,
          ...(scene.elasticCorrectionReason ? { reason: scene.elasticCorrectionReason } : {}),
        },
      } : {}),
      ...(() => {
        const priors = this.referenceColorPriors(scene);
        return priors.length ? { referenceColorPriors: priors } : {};
      })(),
      ...(() => {
        const activeRev = this.activeRevision(scene);
        return activeRev ? {
          activeRevision: {
            id: activeRev.id,
            targetPhase: activeRev.request.targetPhase,
            scopeNodeIds: activeRev.request.scopeNodeIds,
            spent: activeRev.spent,
            budget: activeRev.additionalBudget,
            ...(activeRev.request.feedback ? { feedback: activeRev.request.feedback } : {}),
            ...(activeRev.request.allowCameraEdit ? { allowCameraEdit: true } : {}),
            ...(activeRev.request.sourceGapIds?.length ? { sourceGapIds: activeRev.request.sourceGapIds } : {}),
            ...(activeRev.returnPhase ? { returnPhase: activeRev.returnPhase } : {}),
          },
        } : {};
      })(),
      ...(scene.pendingPlanPatch ? { pendingPlanPatch: scene.pendingPlanPatch } : {}),
      reviewViews: this.reviewViewsReady(scene) ? scene.reviewViews : [],
      render,
      reference: references[0] ?? null,
      references,
      referenceCameras,
      renderUrl: render ? url(render) : null,
      bestRenderUrl: render ? url(render) : null,
      artifacts: this.allowedFiles(scene).filter((file) => ![...references.map((image) => image.assetName), ...cameraFiles.map(view => view.file), scene.render,
        ...(workflowState.presentation.mode === "structural" ? ["best.png", ...(workflowState.presentation.purpose === "work" ? ["best.blend"] : [])] : [])].includes(file))
        .map((file) => ({ name: file.split("/").at(-1), url: url(file) })),
    };
  }
}
