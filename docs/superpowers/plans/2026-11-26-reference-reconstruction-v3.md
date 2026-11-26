# Reference Reconstruction v3 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a domain-agnostic 4-layer reference-image reconstruction closed loop (`v0.7.0`) covering pixel-level polygon silhouette IoU, `geometry`-phase early alignment & textured 45% overlays, `prototype` discrete asset gating with GLB mesh purity, `Empty.matrix_local` anti-gaming freeze, and `strict_euclidean` / `primary_anchored` multi-view consistency.

**Architecture:** Extend `src/service/reference-checks.ts` and `runtime/blender/reference_checks.py` with scanline-rasterized polygon `silhouette` IoU checks and cyan polygon overlay rendering; extend `src/service/blender.ts` with parented landmark `matrix_local` freezing and fast Workbench `TEXTURE` paired camera renders; update `src/service/workflow-guards.ts`, `src/service/store.ts`, and `src/service/server.ts` for `prototype` assets, GLB mesh-datablock purity, `referenceConsistency` multi-view contracts, and `geometry`-phase measurement + coarse exit gating; and update portable Skills (`skills/blender-scene/**` and Builder/Reviewer harness instructions).

**Tech Stack:** TypeScript (Node.js ESM, `zod`, `pngjs`), Blender Python (`bpy`, Workbench visibility masks & textured previews), Node native test runner (`tsx --test`).

## Global Constraints

- Never use `z.tuple` in `src/service/server.ts`; all vector schemas must use homogeneous `z.array(...)` so MCP tool schemas contain zero JSON Schema tuple definitions (`tests/workflow.test.ts`).
- Preserve `renders/iteration-N.png`, five gray `review-*.png` views, and `previews/N/final.glb` structural contracts; write full-color Workbench `TEXTURE` paired renders to `renders/iteration-N-textured-<reference>.png` for `images: "alignment"`.
- Maintain 100% compatibility with all 116 existing unit tests and real Blender integration tests (`npm test`, `npm run test:blender`, `npm run test:viewer`).
- Never commit `.canova/runs/` runtime artifacts, logs, or personal connection settings.

---

### Task 1: Polygon Silhouette IoU (`kind: "silhouette"`) & Overlay Rendering

**Files:**
- Modify: `src/service/reference-checks.ts`
- Modify: `runtime/blender/reference_checks.py`
- Modify: `src/service/server.ts`
- Create: `tests/reference-reconstruction-v3.test.ts`

**Interfaces:**
- Produces:
  - `ReferenceCheck` union branch `{ kind: "silhouette"; targetPolygon: ImagePoint[]; objectName?: string }`
  - `ReferenceCapture` fields `iou?: number; actualPixels?: number; targetPixels?: number`
  - `ReferenceMeasurement` fields `targetPolygon?: ImagePoint[]; iou?: number`
  - `applyConsistencyTolerances(checks: ReferenceCheck[], consistency?: "strict_euclidean" | "primary_anchored"): ReferenceCheck[]`

- [ ] **Step 1: Write failing unit tests in `tests/reference-reconstruction-v3.test.ts` for `silhouette` validation, IoU measurement, `primary_anchored` auxiliary tolerance scaling, and cyan polygon overlay**
- [ ] **Step 2: Run `npm test` to verify RED failure**
- [ ] **Step 3: Implement `kind: "silhouette"` validation, measurement (`maxError = 1 - iou`), cyan polygon stroke in `src/service/reference-checks.ts`, scanline polygon rasterizer IoU in `runtime/blender/reference_checks.py`, and homogeneous array schema in `src/service/server.ts`**
- [ ] **Step 4: Run `npm test` to verify GREEN**

---

### Task 2: `prototype` Asset Kind, GLB Mesh Purity & Reconstruction Plan Guards

**Files:**
- Modify: `src/service/workflow-guards.ts`
- Modify: `src/service/store.ts`
- Modify: `src/service/server.ts`
- Modify: `tests/reference-reconstruction-v3.test.ts`

**Interfaces:**
- Consumes: `ReferenceCheck`, `applyConsistencyTolerances` from `src/service/reference-checks.ts`
- Produces:
  - `AssetRequirement["kind"]` including `"prototype"`
  - `AssetStrategy.glbMaxMeshDatablocks?: number` parsed from GLB JSON chunk
  - `Plan.referenceConsistency?: "strict_euclidean" | "primary_anchored"`
  - Reconstruction contract validation in `SceneStore.plan`: multi-view `referenceConsistency` requirement, per-view `box | silhouette` mask requirement, and `structure` continuous-role restriction on discrete `object` nodes
  - Runtime `_provider_assets` verification in `SceneStore.edit` supporting `instance_type == "COLLECTION"` prototypes, full node mesh ownership, GLB mesh-datablock count purity, and forbidding `Collection Instance` scatter on `structure` nodes in reconstruction plans

- [ ] **Step 1: Append failing unit tests in `tests/reference-reconstruction-v3.test.ts` for `prototype` asset strategy, GLB mesh count parsing, reconstruction `scene_plan` guards (`referenceConsistency`, per-view `box`/`silhouette`, discrete `structure` rejection), and `geometry`-phase reference check activation + coarse silhouette/box gating**
- [ ] **Step 2: Run `npm test` to verify RED failure**
- [ ] **Step 3: Implement `workflow-guards.ts`, `store.ts`, and `server.ts` changes**
- [ ] **Step 4: Run `npm test` to verify GREEN**

---

### Task 3: Parented Landmark `Empty.matrix_local` Freeze & Full-Color Textured Alignment Previews

**Files:**
- Modify: `src/service/blender.ts`
- Modify: `src/service/store.ts`
- Modify: `src/service/server.ts`
- Modify: `tests/reference-reconstruction-v3.test.ts`
- Modify: `tests/open-world-holon.integration.ts`

**Interfaces:**
- Produces:
  - `factorGuardCode` freezing `(o.parent.name, o.matrix_local)` on pre-existing parented `scene_landmark_id` objects whenever `geometry` is frozen
  - `texturedReferenceRendersCode(shots: { cameraName: string; image: string; output: string }[]): string` in `src/service/blender.ts`
  - `referenceAlignmentEvidence` returning `texturedFile?: string` preferred by `scene_get(images="alignment")` in `src/service/server.ts`

- [ ] **Step 1: Add failing unit & integration assertions for landmark `matrix_local` freeze, `texturedFile` selection in `referenceAlignmentEvidence`, real Blender scanline `silhouette` IoU (diagonal slope vs flat box), `prototype` Collection Instance + `bmesh` purity blocking, and textured 45% alignment overlay**
- [ ] **Step 2: Run `npm test` to verify RED failure**
- [ ] **Step 3: Implement `factorGuardCode` landmark lock and `texturedReferenceRendersCode` in `src/service/blender.ts`, wire into `store.ts` and `server.ts`**
- [ ] **Step 4: Run `npm run check`, `npm run build`, `npm test`, and `npm run test:blender` to verify GREEN**

---

### Task 4: Portable Skills, Builder/Reviewer Rules & v0.7.0 Local Service Upgrade

**Files:**
- Modify: `skills/blender-scene/SKILL.md`
- Modify: `skills/blender-scene/references/reference-checks.md`
- Modify: `skills/blender-scene/references/assets.md`
- Modify: `.cursor/agents/blender-builder.md` (and packaged agent/rule files under `harnesses/` or `agents/` as present)
- Modify: `package.json`, `package-lock.json`, `plugin.json`, `.claude-plugin/plugin.json`, `.cursor-plugin/plugin.json`

- [ ] **Step 1: Update `skills/blender-scene/SKILL.md`, `references/reference-checks.md`, `references/assets.md`, and Builder/Reviewer instructions with v3 general workflow rules**
- [ ] **Step 2: Run `npm run check:scenario-skills`, `npm run check`, `npm run build`, `npm test`, `npm run test:blender`, and `npm run test:viewer`**
- [ ] **Step 3: Bump version to `0.7.0`, run `npm run install:cursor`, hot-upgrade managed local service on `127.0.0.1:4312`, and commit cleanly**
