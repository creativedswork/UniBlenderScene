# 开放世界与大尺度场景的分层对偶构建方案（Holonic Generator–Critic SEIG）

## 结论与适用范围

本方案基于仓库 `origin/main` 分支（提交 `bb6afe3`，版本 `0.4.5`，核对日期 2026-11-25），面向开放世界、城市街区、大型园区及多区域复合场景，在不改变 `UniBlenderScene` 宿主驱动（Host-Driven）边界的前提下，将现有的单场景自演进逆向图形学工作流（下称 SEIG，即“计划 → 编辑 → 渲染 → 检查 → 复核 → 修正”内循环与技能库沉淀外循环）扩展为**基底先行的分层对偶工作流**。

核心设计包含三项决定：

1. **空间分层而非纯网格切块**：顶层主场景先建立并冻结**共享连续基底**（连续地形高度场、跨区域道路与水系曲线、远景包络体、全局日照基准及全局参考相机），再将需要高细节结构的地标或聚落拆分为独立的**子场景单元（Holon）**，并将树木、岩石、花草等大量重复自然物归入**生态原型散布层**。
2. **全阶段同构的 Generator–Critic 双子代理对偶循环**：从顶层规划、连续基底、每个子场景的几何／构图／材质／灯光阶段，到最终全局组装统合，统一复用两个读写物理隔离的宿主子代理——`Generator`（`blender-builder`，只写不审）与 `Critic`（`blender-reviewer`，`readonly: true`，只审不写），由主会话 `Main Orchestrator` 按波次并行调度（Wave-Parallel Dispatch）。
3. **Blender 原生数据块组装与两级确认**：子场景在近景相机与服务端数值检查下自治走完局部阶段，再通过 `bpy.data.libraries.load` 将验证通过的子场景 `Collection` 原生合入主场景（保留 Cycles 材质节点树与修改器栈）；人类用户仅在主场景合拢后的全局构图阶段执行 1 次确认。

单房间、单主体或中小尺度场景继续沿用现有单 `sceneId` 流程，不受本方案影响。本文第 1 节说明实测瓶颈与研究对照，第 2 至第 5 节规定目标架构、数据格式、MCP 工具与运行时改造，第 6 至第 7 节给出分阶段实施任务、验证命令与验收条件。

```mermaid
flowchart TB
  U[用户提示词 + 1..6 张全局参考图] --> M[Main Orchestrator 主会话]
  M -->|一次性确认付费额度与子代理授权| P_G[Stage 0: Plan Generator 冻结顶层图谱与子场景空间范围约定]
  P_G --> P_C{Plan Critic 只读复核图谱与视锥关系}
  P_C -->|未通过| P_G
  P_C -->|通过| S_G[Stage 1: Generator 构建 rootSceneId 共享连续基底]
  S_G --> S_C{Critic 复核地形山脊线、天际线与四机位视锥}
  S_C -->|未通过| S_G
  S_C -->|通过并切出只读地面切片| WAVE[Stage 2: 并行就绪队列 Ready Queue]

  subgraph 并行局部构建与原型准备
    WAVE --> A_W[Asset Worker 并行拉取单体与生态原型 GLB]
    WAVE --> H1[childSceneId 1: 城堡要塞区<br/>近景相机 Generator ↔ Critic 循环]
    WAVE --> H2[childSceneId 2: 风车工坊区<br/>近景相机 Generator ↔ Critic 循环]
    WAVE --> H3[childSceneId K: 近景巨石花坡<br/>近景相机 Generator ↔ Critic 循环]
  end

  A_W --> ASM[Stage 3A: scene_assemble 原生合入子场景 Collection + Geometry Nodes 生态实例化]
  H1 --> ASM
  H2 --> ASM
  H3 --> ASM
  ASM --> G_G[Stage 3B: rootSceneId 全局构图微调与光影雾效统合 Generator ↔ Critic]
  G_G --> H_GATE{用户唯一一次全局构图确认 + 最终复核}
  H_GATE -->|局部返修| WAVE
  H_GATE -->|确认通过| EXP[导出权威 .blend + 共享网格 GLB + ThreeRT / Three.js 预览]
```

---

## 1. 问题诊断与路线对比

### 1.1 `v0.4.5` 单场景工作流在开放世界尺度下的实测瓶颈

当前仓库代码（[`src/service/store.ts`](../src/service/store.ts)、[`src/service/blender.ts`](../src/service/blender.ts)、[`src/service/graph-export.ts`](../src/service/graph-export.ts)）围绕单个 `Scene` 对象设计。在千米级多机位开放世界重建中，实际运行暴露出四类结构性限制：

1. **全局相机渲染导致局部像素密度不足**：`SceneStore.create` 默认初始化 `512 × 512` 分辨率（后续编辑常设为 `960 × 540`）。当场景跨度达到 `640 m` 至 `1331 m` 时，`40 m` 宽的主体建筑在画面中仅占约 `180 px`，`2 m` 级的城垛、风车横梁、路沿石与花簇宽度不足 `5 px`。`Critic` 无法从全局渲染图中辨认微观穿模或悬空，近景植被被迫退化为粗糙三角面片，大型复合建筑只能作为单一外部 GLB 整体导入。
2. **全局状态锁死与阶段轮次耦合**：`Plan` 限定全局 `1–12` 条标准与每阶段 `1–8` 轮预算（`src/service/store.ts:694-755`），`factorGuardCode` 在全场景范围计算因子哈希（`src/service/blender.ts:76-147`）。调整单一局部区域（如修正风车高度或重铺前景花丛）必须重新渲染全部配对机位，任何局部脚本异常都会触发全场景回滚并消耗全局预算。
3. **大尺度摘要截断、五视图遮挡与纯体积导出报错**：
   - `sceneSummaryCode`（`src/service/blender.ts:52-59`）对 `bpy.context.scene.objects` 硬截断前 `300` 个对象，超出部分在运行时摘要中不可见。
   - `generateReviewViews`（`src/service/store.ts:1315-1335`）仅当对象名称包含 `background` 等词且满足扁平度条件 `min(dimensions) <= max(dimensions) * 0.08` 时才将其排除在聚焦包围盒之外。对于直径 `1331 m`、高 `128 m` 的环形远山（纵横比约 `0.096`），五视图正交相机会退到远山外侧约 `2100 m` 处，导致正视图与侧视图被外圈山体遮挡，中央主体缩成数个像素。
   - `writeGraphExport`（`src/service/graph-export.ts:56-60`）要求所有 `status === "built"` 的非组节点在 `final.glb` 中拥有实体网格；而 `runtime/blender/export.py:23-28` 会将纯体积材质盒子（如丁达尔光束或局部雾容器）转写进 `render-profile.json` 的 `effects` 字段并从 GLB 网格中剔除，两者叠加导致 `scene_preview` 与 `scene_export` 报错终止。
4. **单进程串行与单会话图片上限**：`SceneStore` 维护单一 `private queue: Promise<void>`（`src/service/store.ts:224`），所有请求发往监听 `9877` 端口的单个 `runtime/blender/bridge.py` 进程；同时 [`skills/blender-scene/SKILL.md`](../skills/blender-scene/SKILL.md) 规定单会话保守图片上限约为 `35` 张，多区域多机位反复查看渲染图会迅速耗尽单个主会话的视觉上下文。

### 1.2 与 GTA 论文方案的机制对比及必要修正

`GTA`（*Generative Tower of Agents for Scalable Holonic Scene Generation*，arXiv:2611.23727）提出将场景表示为递归的 `Holon`（既是独立构建任务，又是父级场景的可组合子节点），通过顶层递归规划、并行叶节点资产生成、自底向上组装精修三阶段实现千物体级扩展，其实验数据显示 Stage 3 局部组装与精修消耗了 `73.3%` 的系统 Token，在相同模型基座下显著降低了物体穿模率。

但 `GTA` 的原始假设不能直接照搬到 `UniBlenderScene`，需要针对以下三点做工程修正：

- **修正连续地形接缝问题**：`GTA` 第 6 节明确指出其局限性——倾向于生成边界分明的独立空间组，相邻区域之间缺乏平缓过渡。开放世界的地形起伏、道路和河流跨越多个区域，不能切成独立方块各自生成地面再拼接，必须先在根场景生成连续基底，再向子场景下发只读局部地面切片。
- **补齐多视角参考图的空间投影约束**：`GTA` 面向纯文本生成（Text-to-Scene），不涉及固定机位参考图像素对齐；而 `UniBlenderScene` 强依赖 1 至 6 张参考图的机位配准、锚点框（`referenceAnchors`）与地标边点测量（`referenceChecks`）。子场景除接收文本语义外，还必须接收由全局视锥反推的 3D 世界包围盒及局部裁剪参考图，并在合入主场景后执行一轮全局跨机位统合复核。
- **区分复合地标与重复生态实例**：本地宿主环境不具备论文实验中的 32 路云端 GPU 并发槽。对重复上百次的树木、碎石和花丛，不能逐实例启动子代理迭代，应采用“高精度单株／单簇原型生成 + Blender `Geometry Nodes` / `Collection Instance` 地形散布”。

| 对比维度 | `v0.4.5` 现有单场景工作流 | 原生 GTA 方案（arXiv:2611.23727） | 本方案（基底先行 + 分层 Generator–Critic） | 判断依据与未覆盖范围 |
|---|---|---|---|---|
| 空间组织流程 | 单 `sceneId` 扁平承载全场景对象与 `parentId` 层级树 | 纯树状递归 `Holon` 分组，自顶向下规划、自底向上摆放 | 根场景建共享连续基底 + `3–8` 个地标子场景独立 `childSceneId` + 生态散布层 | 依据 `src/service/store.ts` 与 GTA 第 3.2–3.3 节；本方案首版不覆盖动态角色管线（GTA 第 3.4 节） |
| 阶段产物 | 单个 `current.blend` / `best.blend` 及最终单文件 `final.glb` | 各层组脚本组装产物与最终合成 Blender 场景 | 基底 `substrate.blend`、各子场景独立 `best.blend`、原生 `Collection` 合入后的主场景 `.blend` 与共享网格 `final.glb` | 保留 Blender 原生材质节点与修改器，避免中间转存 GLB 造成信息丢失 |
| 校验与角色边界 | 支持 `blender-builder` 与 `blender-reviewer` 读写分离，但共享同一全局轮次与构图暂停 | 各槽位 Agent 执行规划、摆放与图像编辑引导精修 | 全阶段强制 `Generator`（只写）与 `Critic`（只读）对偶；子场景凭数值检查与 `Critic` 自治推进，根场景保留唯一一次人工构图确认 | 结合 [`skills/blender-scene/references/orchestration.md`](../skills/blender-scene/references/orchestration.md) 与角色不对称验证设计 |
| 资产生产方式 | 单体对象走宿主 3D Provider，房间结构走程序化建模 | GPT-6 Astra 文本引导 Blender 建模 + 图像生成精修 + 外部贴图 | 复合地标拆解为子场景内部多构件（Provider 单体 + Blender 结构组装）；自然群落采用单株 Provider 原型 + 实例化散布 | 外部 3D Provider 费用与鉴权仍由宿主统一向用户确认 |
| 并发执行机制 | 单 `bridge.py` 进程 + 全局串行队列 | 32 个 Codex CLI 并行槽位 + H100 集群渲染 | 按 `sceneId` 隔离队列 + 本地可配置 `1–4` 个后台 Blender Worker 进程 + 宿主单层波次并行子代理 | 本地并发上限受机器内存与 GPU 显存制约，需实测标定默认进程数 |

---

## 2. 总体架构设计

### 2.1 三类空间单元划分

在规划阶段（`scene_plan`），主控根据空间跨度与物体复杂度将大场景划分为三类单元：

1. **共享连续基底（Shared Substrate，归属 `rootSceneId`）**
   - 包含连续地形网格、水体平面、跨区域道路／桥梁样条曲线、远景山环或天际背景（统一写入自定义属性 `obj["scene_role"] = "background_envelope"`）、全局主光源方向以及全部配对参考相机（`Reference Camera 1..N`）。
   - 在子场景启动前率先在 `rootSceneId` 中通过 `Generator ↔ Critic` 完成低频轮廓校准（对齐参考图山脊线、谷底高程与地标落位台面），生成稳定的地面高度基准。
2. **独立子场景单元（Holon Subscene，归属各自 `childSceneId`）**
   - 适用于包含多个子部件、需要近景几何结构与材质细节的局部区域，例如“中央高原城堡要塞（含城门、外墙、角塔、主堡、内院地面与道具）”“东侧山肩风车工坊（含石木塔身、六翼风帆、围栏、木桶堆）”“前景草坡观景石群”。
   - 每个子场景在 `.canova/runs/` 下拥有独立的 `scene_<uuid>` 目录，但在局部近景相机下工作（子场景原点置于父场景分配区域的中心，或保持世界坐标但将局部主相机对准该子场景包围盒，使目标占满画面 `60%–85%` 宽度）。
3. **生态原型散布层（Biome Scatter Layer，归属 `rootSceneId` 组装阶段）**
   - 适用于森林树木、草甸花簇、碎石带、路灯护栏阵列等高重复度元素。
   - 单株／单簇高精度网格作为普通 `object` 资产通过 Provider 生成或局部建模完成校验，随后在 `rootSceneId` 中通过 Blender `Geometry Nodes` 或 `Collection Instance` 依据地形高度、法线坡度、道路掩码与参考相机视锥权重进行实例化分布，不创建独立子场景。

### 2.2 全阶段同构的 Generator–Critic 多 Agent 编排

遵循 [`AGENTS.md`](../AGENTS.md) 规定，MCP 服务不内置任何大语言模型调用或自托管循环；所有智能体调度均在宿主（Codex、Claude Code、Cursor）中通过原生的单层子代理（`Task` 工具或对应子代理接口）完成。

#### 角色定义与权限隔离

| 角色名称 | 实例数量与生命周期 | 允许调用的 MCP 工具 | 明确禁止的动作 |
|---|---|---|---|
| `Main Orchestrator`（主会话） | 单实例，贯穿任务始终，唯一与用户对话 | `scene_create`、`scene_plan`、`scene_asset_strategy`、`scene_extract_substrate`、`scene_assemble`、`scene_review_decision`、`scene_revise`、`scene_bake`、`scene_export`、`scene_view`、`scene_get(images="none")` | 禁止直接读取子场景中间轮次的渲染图片块；禁止跳过 `Critic` 自行编造复核结论 |
| `Generator`（`blender-builder`） | 按就绪场景数 `1..K` 并行拉起，单轮执行完毕即退出 | 目标 `sceneId` 上的 `scene_get(images="none")`、`scene_edit`、`scene_optimize`、`scene_appearance_search`、`scene_graph` | 禁止调用 `scene_plan_review`、`scene_review`、`scene_review_decision`、`scene_export`；禁止读写其他 `sceneId` |
| `Critic`（`blender-reviewer`，`readonly: true`） | 按待审场景数 `1..K` 并行拉起，单轮审完即销毁上下文 | 目标 `sceneId` 上的 `scene_get(images="render" \| "camera" \| "alignment" \| "references")`、`scene_plan_review`、`scene_review` | 禁止调用 `scene_edit`、`scene_optimize` 或任何修改 `.blend`、本地文件的工具 |
| `Asset Worker`（单体资产子代理） | 按独立 `object` 资产 `1..3` 并发拉起，下载完 GLB 即退出 | 宿主已连接的 3D Provider 工具（如 Meshy、Tripo、Canova 对应工具） | 禁止调用任何 `scene_*` 修改工具；禁止未经 `Main Orchestrator` 授权发起付费生成 |

#### 为什么不在宿主侧做多层子代理嵌套？

Cursor、Claude Code 与 Codex 的子代理机制普遍限制为单层委派（主会话可派发子代理，子代理内部不能继续派发孙代理）。因此本方案采用**“存储层支持多层树，调度层保持单层扁平波次派发”**：

- 若某个大型区域需要两级拆分（例如 `root` → `castle_district` → `gatehouse` + `main_keep`），父子依赖关系完整记录在 `SceneStore` 中。
- `SceneStore` 计算出当前所有前置子节点均已完成的就绪场景列表 `readySceneIds`。
- `Main Orchestrator` 每次只需针对 `readySceneIds` 执行标准的**两拍波次循环（Two-Beat Wave Loop）**：
  1. **生成波（Generation Wave）**：在同一轮响应中，并行启动 `K` 个 `Generator` 子代理，各自修改对应的 `sceneId` 并等待后台 Blender 渲染完成，仅向主会话返回 `{ sceneId, phase, iteration, inspectionId }` 纯文本回执。
  2. **评判波（Critique Wave）**：在同一轮响应中，并行启动 `K` 个只读 `Critic` 子代理，各自在全新无历史包袱的上下文中读取当轮渲染图与数值检查结果，调用 `scene_review`，向主会话返回 `{ sceneId, phase, status, passed, visualScore, topRepairs }` 纯文本回执。

通过这一设计：
- **消除自审放水**：生成代码的子代理在工具权限层面无法调用 `scene_review`。
- **根除图片上下文累积**：每个 `Critic` 实例最多摄入当轮的 `2–6` 张图片，审完即释放，主会话全程零中间渲染图摄入，不会触发 `35` 张图的会话上限。
- **消除跨轮次失忆**：虽然每轮 `Generator` 是新实例，但服务端在 `scene_get(images="none")` 中返回最近 `3` 轮的结构化执行轨迹摘要（`recentTrajectory`，见 3.3 节），确保下一轮 `Generator` 准确获知前序改动造成哪些数值误差下降或回退。
- **兼容无子代理降级运行**：当宿主不支持子代理或用户未授权子代理时，单会话 Agent 按 `readySceneIds` 拓扑顺序串行切换 `sceneId` 执行相同步骤，并在切换子场景时通过 `.canova/runs/<root-id>/handoff.md` 归档清理历史图片块，保留局部高分辨率构建与局部独立回滚能力。

---

## 3. 数据结构与接口格式设计

本节所有类型定义均在 [`src/service/store.ts`](../src/service/store.ts) 与 [`src/service/workflow-guards.ts`](../src/service/workflow-guards.ts) 现有结构上增量扩展，所有新增字段对单场景请求均为可选（`optional`），保持向后兼容。

### 3.1 子场景空间范围约定（`HolonSpec`）

在 `Plan` 中新增可选的 `holons` 数组，同时将 `AssetRequirement.kind` 扩展为支持 `"holon"`，用于声明某个 `group` 节点由独立子场景交付：

```typescript
// src/service/workflow-guards.ts 扩展
export type AssetRequirement = {
  nodeId: string;
  kind: "object" | "structure" | "existing" | "holon";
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

export type HolonSpec = {
  holonId: string;
  nodeId: string; // 必须对应 plan.graph 中 kind === "group" 的节点 ID
  summary: string;
  worldBounds: WorldBounds; // 子场景在父世界坐标系中的允许包络范围（Blender 米）
  localOrigin: [number, number, number]; // 子场景局部原点对应的父世界坐标
  groundMargin?: number; // 提取只读地形切片时向外扩充的边距，默认 4.0 m
  ports?: HolonPort[]; // 与相邻区域或连续道路连接的对齐点
  croppedReferences?: {
    sourceReference: "reference" | "reference-2" | "reference-3" | "reference-4" | "reference-5" | "reference-6";
    cropBox: [number, number, number, number]; // 归一化 [left, top, right, bottom]
    label: string;
  }[];
  childSceneId?: string; // 创建子场景后由服务端回填绑定
};
```

### 3.2 `Scene` 状态扩展与父子绑定

在 `src/service/store.ts` 的 `Scene` 类型中增加父子关联与组装记录字段：

```typescript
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

// Scene 新增可选字段：
export type SceneHolonLink = {
  parentSceneId?: string;
  holonId?: string;
  autonomousComposition?: boolean; // 仅当 parentSceneId 存在且父场景已通过图谱复核时允许为 true
  substratePatch?: {
    parentIteration: number;
    parentBlendSha256: string;
    patchObjectName: string; // 固定为 "Substrate_Reference_Patch"
    worldBounds: WorldBounds;
    localOrigin: [number, number, number];
  };
  assembledHolons?: AssembledHolonRecord[];
};
```

同时扩展 `SceneNode.status`：

```typescript
export type SceneNode = {
  id: string;
  label: string;
  kind: "group" | "object" | "part";
  parentId: string | null;
  blenderObjectNames: string[];
  description: string;
  status?: "planned" | "built" | "hidden" | "unsupported" | "effect_only";
  sceneRole?: "subject" | "terrain" | "background_envelope" | "scatter_layer" | "volume_effect";
  relations?: { targetId: string; description: string }[];
};
```

### 3.3 面向无状态 Generator 的最近轨迹摘要（`recentTrajectory`）

在 `SceneStore.snapshot()` 返回的元数据（即 `scene_get(images="none")` 的读取结果）中，自动从 `scene.reviews` 与历史 `inspection` 计算最近 `3` 轮的紧凑轨迹摘要（单条控制在 `300` 字符以内），供新启动的 `Generator` 子代理读取：

```typescript
export type IterationDigest = {
  iteration: number;
  phase: StageName | "scene";
  visualScore: number;
  passedCriteriaIds: string[];
  failedCriteriaIds: string[];
  failedRelations: { relationId: string; error?: number; tolerance?: number }[];
  failedReferenceChecks: { id: string; maxError?: number; tolerance: number }[];
  regressions: string[];
  repairs: string[];
};
```

---

## 4. 新增与扩展的 MCP 工具规范

保持现有 25 个 MCP 工具名称与已有参数语义不变，在 [`src/service/server.ts`](../src/service/server.ts) 中扩展 `scene_create`、`scene_plan`、`scene_get`，并新增 2 个专用工具：`scene_extract_substrate` 与 `scene_assemble`。

### 4.1 `scene_extract_substrate`：从父场景提取子场景只读地面切片与裁剪参考图

- **调用时机**：父场景（`rootSceneId`）已完成连续基底初稿（如 `Terrain_OpenWorld` 与道路曲线），且父场景 `plan.holons` 已通过 `scene_plan_review`。
- **输入参数**：
  - `parentSceneId: string`
  - `holonId: string`
- **服务端执行逻辑**：
  1. 校验 `parentSceneId` 处于空闲状态，存在对应的 `HolonSpec`，且尚未创建未完成的冲突子场景。
  2. 在后台 Blender Worker 中打开父场景 `current.blend`（只读副本），截取 `[worldBounds.min - groundMargin, worldBounds.max + groundMargin]` 水平范围内的地形与道路表面网格，将顶点平移 `-localOrigin` 转入子场景局部坐标系（保持局部 `+Z` 向上、尺度 `1:1`），生成单一只读参考网格对象 `Substrate_Reference_Patch`，写入自定义属性 `scene_substrate_patch = True`，并锁定其变换。
  3. 按 `HolonSpec.croppedReferences` 从父场景原始参考图中裁剪对应子区域（若裁剪后短边小于 `256 px`，保留原分辨率裁剪块并记录原始视窗坐标，不伪造超分细节），存入新创建的 `childSceneId` 作为辅助视觉参考。
  4. 在 `childSceneId` 的初始 `current.blend` 中自动架设对准局部包围盒的默认透视主相机 `Holon_Main_Camera`，将 `childSceneId` 写回父场景 `HolonSpec.childSceneId`，返回新子场景快照。

### 4.2 子场景局部硬性检查（集成于 `scene_edit` 与 `scene_review`）

当目标场景存在 `parentSceneId` 与 `substratePatch` 时，服务端在每次 `scene_edit` 事务内自动追加三项检查：

1. **只读地面切片防篡改检查**：计算编辑前后 `Substrate_Reference_Patch` 的顶点哈希与世界变换矩阵；若被修改或删除，直接抛错并回滚检查点。
2. **包络越界检查（`holonBoundsCheck`）**：统计子场景内所有非相机、非灯光、非 `Substrate_Reference_Patch` 可见网格的世界包围盒并集（加回 `localOrigin` 后），若超出 `HolonSpec.worldBounds` 容差（默认水平 `0.5 m`，垂直 `1.0 m`），在 `inspection.summary.holonBoundsCheck` 中标记 `status: "failed"` 及具体越界对象名与超出米数；`scene_review` 禁止在 `holonBoundsCheck.status === "failed"` 时判定几何或构图阶段通过。
3. **端口对齐测量（`holonPortChecks`）**：若声明了 `ports`（如城门入口需对齐外部道路端点），要求子场景对应空物体标记 `obj["scene_port_id"] = port.id`，自动计算世界坐标距离与朝向夹角误差，写入 `inspection.summary.holonPortChecks` 供 `Critic` 核验。

### 4.3 子场景自治构图推进规则

修改 [`src/service/store.ts`](../src/service/store.ts) 第 `731–738` 行与第 `1168–1176` 行：

- **根场景（`!scene.parentSceneId`）**：完全保留现有规则——强制包含 `composition` 阶段，拒绝 `compositionApproval: false`，在 `composition` 结束后必须生成五张中性灰模视图并进入 `awaiting_review`，等待人类用户通过 `scene_review_decision` 明确批准后才可进入 `materials`。
- **子场景（`Boolean(scene.parentSceneId) && scene.autonomousComposition === true`）**：
  - 仍然强制包含 `composition` 阶段，且必须生成五张局部灰模视图供只读 `Critic` 检查。
  - 当 `Critic` 提交的 `scene_review` 满足 `passesReview(reviewed, visualThreshold) === true`（包括全部阶段标准通过、`holonBoundsCheck` 通过、`holonPortChecks` 通过、所有关联 `relationChecks` 通过）时，服务端保存 `best.blend` 后**自动将 `compositionApproved` 置为 `true` 并调用 `advanceWorkflow(scene)` 进入 `materials` 阶段**，不暂停等待人工点击。
  - 若子场景连续两轮无改善或耗尽当前阶段轮次预算仍未通过，服务端将其置为 `awaiting_review` 并返回 `pendingDecision`，由 `Main Orchestrator` 决定补充局部修正轮次或向用户报告具体受阻区域。

### 4.4 `scene_assemble`：将经验收的子场景原生合入父场景

- **调用时机**：父场景处于 `geometry` 或 `composition` 编辑阶段，且指定的 1 个或多个 `holonId` 对应的子场景已达到 `stage === "completed"`（或经用户明确接受差距的 `best_effort`）。
- **输入参数**：
  - `sceneId: string`（父场景 ID）
  - `items: { holonId: string; transformOffset?: { translation?: [number, number, number]; rotationZDegrees?: number; uniformScale?: number } }[]`
- **服务端执行逻辑**（独立封装于 `runtime/blender/assemble.py`，走标准 `checkpoint → execute → render → inspect` 事务）：
  1. 逐项校验子场景状态、`best.blend` 存在性及 SHA-256 完整性。
  2. 若父场景此前已合入过同一 `holonId`，先干净移除旧的 `Holon_<holonId>` 集合及其独占数据块，支持幂等重装。
  3. 使用 `bpy.data.libraries.load(child_best_blend, link=False)` 追加子场景对象（排除相机、独立太阳／世界背景灯光以及 `scene_substrate_patch == True` 的参考地面切片），归入新建集合 `Holon_<holonId>`，并在父场景创建根定位空物体 `HolonRoot_<holonId>`，将其世界位置设为 `localOrigin + transformOffset.translation`。
  4. **稳定节点 ID 映射重写**：子场景内部对象的 `obj["scene_node_id"]` 自动重写为 `<holonId>::<childNodeId>`（若父场景图谱未展开子场景细粒度节点，则统一写入子场景对应的父图谱 `nodeId`，确保 `writeGraphExport` 沿父子链准确归集全部可渲染网格）。材质与节点组名称自动添加 `<holonId>_` 前缀，防止不同子场景的同名材质（如 `Stone_Wall`）在合入时互相覆盖。
  5. 执行父场景渲染、配对相机渲染、跨视角地标测量与空间关系评估，更新 `scene.assembledHolons` 并进入父场景 `review` 状态，交由父场景 `Critic` 执行全局复核。

---

## 5. 并发进程池与大尺度场景改造细节

### 5.1 按场景隔离队列与多 Blender Worker 进程池

针对 `src/service/store.ts:223-225` 单队列瓶颈，新增 `src/service/blender-pool.ts`：

1. **双层并发控制**：
   - **单场景严格串行**：`SceneStore` 将单一 `queue` 替换为 `sceneQueues: Map<string, Promise<void>>`。同一 `sceneId` 的所有写与检查操作严格按提交顺序串行执行，防止并发读写同一个 `current.blend`。
   - **跨场景受控并行**：`BlenderWorkerPool` 管理 `N` 个后台 `bridge.py` 进程（通过环境变量 `BLENDER_WORKER_COUNT` 配置，默认值设为 `2`，上限 `8`，监听连续本地端口 `BLENDER_MCP_PORT .. BLENDER_MCP_PORT + N - 1`）。不同 `sceneId` 的任务可同时占用不同 Worker 并行执行 Python 与 Cycles 渲染。
2. **场景亲和性路由（Scene Affinity）**：
   - `BlenderWorkerPool` 记录每个 Worker 最近一次打开的 `sceneId`。当某个空闲 Worker 恰好持有目标 `sceneId` 时优先分配给该 Worker，减少跨场景切换带来的纹理缓存失效；若该 Worker 忙，则立即分配其他空闲 Worker（因为每次任务均从磁盘权威 `.blend` 打开，正确性不依赖内存常驻状态）。
3. **单 Worker 故障隔离恢复**：
   - 若某个 Worker 超时或断开连接，仅重启该端口对应的子进程并回滚当前绑定 `sceneId` 的 `checkpoint.blend`，不中断其他正在并行渲染的子场景，也不将整个服务标记为全局 `recoveryRequired`（除非重启连续失败）。

### 5.2 开放世界大尺度三处既有限制修复

1. **解除 `300` 对象摘要盲截断（`src/service/blender.ts` 与 `scene_get`）**
   - 在 `scene_get` 新增可选过滤参数 `scopeNodeId?: string` 与 `objectOffset?: number`（步长 `300`）。
   - 默认 `sceneSummaryCode` 优先完整返回所有顶层根对象、相机、灯光、地标空物体（带 `scene_landmark_id` 或 `scene_port_id`）及每个 `SceneNode` 的聚合世界包围盒（`nodeBounds`），再按顺序填充具体网格明细，避免第 `301` 个关键对象在复核时丢失坐标证据。
2. **修复五视图远景包络遮挡（`src/service/store.ts:1315-1335`）**
   - 在 `generateReviewViews` 中，若对象带有 `obj.get("scene_role") == "background_envelope"`（或归属 `sceneRole === "background_envelope"` 的图谱节点），无条件将其从 `focus` 包围盒计算集合中排除，并在渲染 `review-front`、`review-side`、`review-top`、`review-perspective` 四张辅助结构视图时临时设 `obj.hide_render = True`（主相机 `review-main.png` 仍保留完整远景天际线）。
3. **支持纯体积效果节点与实例化网格导出（`src/service/graph-export.ts` 与 `runtime/blender/export.py`）**
   - 在 `writeGraphExport` 中，当节点声明 `status === "effect_only"`（或 `sceneRole === "volume_effect"`），且 `render-profile.json` 的 `effects.shafts` 或 `effects.fog` 中已存在匹配该节点所属对象名的导出条目时，允许其在 `final.glb` 中没有实体三角网格，将其导出状态记为 `"effect_only"` 而非抛错。
   - 在 `runtime/blender/export.py` 调用 `bpy.ops.export_scene.gltf` 时，保持共享 `Mesh` 数据块不被逐实例复制展开（对 `Collection Instance` 在导出副本中转为共享同一 `bpy.types.Mesh` 数据块的轻量 `Object` 节点并继承父级 `scene_node_id`），使上千棵散布树木或花簇在 GLB 中共用同一份顶点／法线缓冲区，避免超过 `256 MiB` 预览资产上限。

---

## 6. 分阶段实施计划与文件改动清单

遵循最小复杂度原则，严禁一次性捆绑所有特性大改。整个工程拆分为三个可独立交付、独立回滚的阶段，每个阶段结束均保持全部既有测试通过。

### Phase 1（MVP，最优先落地）：两级子场景数据模型、原生 `.blend` 组装、全阶段 Generator–Critic 指引与大尺度缺陷修复

- **本阶段目标**：在不改动单进程启动脚本的前提下，打通“根场景建连续基底 → 提取只读地面切片创建子场景 → 子场景在近景相机下通过 `Generator ↔ Critic` 自治收敛 → `scene_assemble` 原生合入主场景 → 全局复核与导出”的完整闭环，并解决五视图远景遮挡、`300` 对象截断和体积节点导出报错。
- **复杂度边界说明**：Phase 1 暂保持单 Blender Bridge 进程，先验证两级空间分解与原生 `.blend` 组装对开放世界局部细节和全局跨机位对齐的实际增益；确认有效后再进入 Phase 2 扩展多进程池。
- **涉及文件清单**：
  - 修改 `src/service/workflow-guards.ts`：扩展 `AssetRequirement.kind` 支持 `"holon"`，新增 `HolonSpec`、`WorldBounds`、`HolonPort` 校验函数 `validateHolonSpecs`。
  - 修改 `src/service/blender.ts`：扩展 `sceneSummaryCode` 输出按图谱节点聚合的 `nodeBounds` 并支持 `scopeNodeId` / `objectOffset`；新增子场景只读地面切片保护与 `holonBoundsCheck` / `holonPortChecks` 内联检测代码生成函数。
  - 新建 `runtime/blender/substrate.py`：实现从父场景 `.blend` 截取指定 `WorldBounds` 地面网格、转换局部原点并生成 `Substrate_Reference_Patch` 与局部默认相机的 Blender Python 脚本模板。
  - 新建 `runtime/blender/assemble.py`：实现 `bpy.data.libraries.load` 原生追加子场景 `Collection`、剔除 `Substrate_Reference_Patch`、材质防撞名重命名、重写 `scene_node_id` 前缀及幂等替换逻辑。
  - 修改 `src/service/store.ts`：
    - 接入 `plan.holons`、`parentSceneId`、`autonomousComposition`、`recentTrajectory`；
    - 修改 `review()` 支持绑定父场景的子场景在 `composition` 通过全部检查后自动推进至 `materials`；
    - 新增 `extractSubstrate()` 与 `assemble()` 方法；
    - 修复 `generateReviewViews()` 中的 `background_envelope` 排除逻辑。
  - 修改 `src/service/graph-export.ts`：支持 `effect_only` 体积效果节点与 `<holonId>::<childNodeId>` 映射校验。
  - 修改 `src/service/server.ts` 与 `scripts/check-mcp-tools.ts`：注册 `scene_extract_substrate` 与 `scene_assemble` 两个 MCP 工具及对应 Zod 输入 Schema。
  - 修改 `skills/blender-scene/SKILL.md`、`skills/blender-scene/references/orchestration.md`，新建 `skills/blender-scene/references/open-world-holarchy.md`：规定大尺度场景判定条件、基底先行规则、全阶段 `Generator ↔ Critic` 两拍波次协议及无子代理降级步骤。
  - 修改 `harnesses/cursor/agents/blender-builder.md`、`harnesses/cursor/agents/blender-reviewer.md`、`harnesses/codex/agents/blender-builder.toml`、`harnesses/codex/agents/blender-reviewer.toml`：补充 `recentTrajectory` 读取、子场景 `holonBoundsCheck` / `holonPortChecks` 检查及严格禁止越权工具说明。
  - 新建 `tests/holon-workflow.test.ts`，扩充 `tests/blender.integration.ts`：覆盖子场景空间范围约定校验、越界阻断、子场景自治构图推进、失败暂停冒泡、原生 `.blend` Collection 组装（含 Cycles 材质节点保留断言）、`background_envelope` 五视图聚焦与 `effect_only` 导出。

### Phase 2（吞吐扩展）：按场景队列隔离与多 Blender Worker 进程池

- **本阶段目标**：当宿主并行派发 `2–4` 个子场景的 `Generator` 或 `Critic` 时，服务端真正并行执行 Blender Python 与 Cycles 渲染，消除单队列串行等待。
- **启动前置条件**：Phase 1 集成测试通过，且在至少 1 个包含 3 个以上子场景的开放世界样例中确认单进程排队时间占总耗时 `40%` 以上。
- **涉及文件清单**：
  - 新建 `src/service/blender-pool.ts`：实现端口池管理、按 `sceneId` 亲和性分配、空闲抢占与单 Worker 崩溃重启隔离。
  - 修改 `src/service/store.ts`：将 `private queue` 改为 `private sceneQueues = new Map<string, Promise<void>>()`，所有 `this.blender.execute(...)` 改为 `this.blenderPool.execute(scene.id, ...)`。
  - 修改 `scripts/managed-local.ts` 与 `scripts/start-local.ts`：支持读取 `BLENDER_WORKER_COUNT`（默认 `2`，当设为 `1` 时退化为单端口 `9877` 行为），维护 `managed.json` 中的 `bridgePorts: number[]` 列表与退出清理。
  - 新建 `tests/blender-pool.test.ts`：验证同一 `sceneId` 严格串行、不同 `sceneId` 并行执行、单 Worker 超时异常仅回滚所属场景而不中断并发兄弟场景。

### Phase 3（生态规模化与预览性能优化）：生态散布模板与共享网格导出

- **本阶段目标**：提供标准化的地形高度／坡度／视锥权重实例化散布辅助函数，并确保数千个植被岩石实例导出至 `final.glb` 时共享底层网格缓冲，在 Three.js 与 ThreeRT 中流畅漫游。
- **涉及文件清单**：
  - 在 `skills/scenario-blender-geometry-nodes/` 协同指引或 `skills/blender-scene/references/open-world-holarchy.md` 中补充可复用的地形射线／坡度掩码 `Collection Instance` 散布模式。
  - 修改 `runtime/blender/export.py` 与 `src/service/graph-export.ts`：在导出副本中将 `Collection Instance`（`instance_type == 'COLLECTION'`）展开为共享同一 `Mesh` 数据块的轻量节点，校验生成的 GLB `meshes` 数组长度与原型数一致（不随实例数线性膨胀）。
  - 新建 `tests/open-world-export.integration.ts`：构造含 `1000` 个树木／花簇实例与 `2` 个合入子场景的测试场景，断言 `final.glb` 文件体积、网格共享率与 `scene-graph.json` 框选边界正确。

---

## 7. 验证命令与验收标准

### 7.1 本地自动化验证命令

所有命令在仓库根目录执行，前置条件为已安装 Node.js 22+ 与 Blender 4.5+：

```bash
# 1. TypeScript 静态类型检查（零错误通过）
npm run check

# 2. 构建服务端与内嵌 Three.js / ThreeRT 预览前端产物
npm run build

# 3. 运行全部单元测试（含 workflow、holon-workflow、blender-pool、relations、spatial）
npm test

# 4. 运行真实后台 Blender 集成测试（验证子场景切片提取、越界阻断、原生 Collection 合入、五视图与 GLB 导出）
npm run test:blender

# 5. 运行浏览器预览集成测试（验证合入子场景后的层级树展开、父子联动框选与相机聚焦）
npm run test:viewer
```

若启用了 Cursor 本地插件安装，代码构建通过后还需执行同步命令并在客户端重载窗口，使更新后的子代理定义与 Skills 生效：

```bash
npm run install:cursor
```

### 7.2 功能与质量验收标准

1. **向后兼容性**：不传 `holons` 与 `parentSceneId` 的所有既有单场景测试（`tests/workflow.test.ts`、`tests/blender.integration.ts` 原有用例）无需修改即可 100% 通过；根场景的 `composition` 人工确认不可被绕过。
2. **Generator–Critic 权限硬隔离**：在子代理配置与流程测试中，`Generator` 不持有 `scene_plan_review` 与 `scene_review` 权限，`Critic` 设置 `readonly: true` 且不持有任何写工具；任一阶段未经过 `Critic` 提交匹配的 `inspectionId` 复核均无法推进阶段。
3. **子场景局部越界与篡改自动阻断**：当子场景脚本删除或移动 `Substrate_Reference_Patch` 时，`scene_edit` 立即抛错并回滚至 `checkpoint.blend`；当子场景网格超出 `worldBounds` 容差时，`scene_review` 拒绝判定几何或构图阶段通过。
4. **原生数据块无损合入**：子场景中包含程序化 Cycles 节点树（如噪声凹凸石墙材质）与未应用的 `Bevel` / `Array` 修改器时，经 `scene_assemble` 合入父场景后，父场景 `.blend` 中的材质节点连接与修改器参数完整保留，同名材质不发生跨子场景覆盖。
5. **大尺度五视图与体积导出正常**：在包含直径 `1300 m` 远景山环（标记 `scene_role = "background_envelope"`）与丁达尔体积光束容器（标记 `status = "effect_only"`）的场景中，`review-front.png`、`review-side.png` 清晰聚焦中央主体区域不被山环遮挡，`scene_preview` 与 `scene_export` 均正常生成 `final.glb`、`render-profile.json` 与 `scene-graph.json`。
6. **对照评测要求**：在宣称开放世界重建质量优于单场景基线前，需按 [`docs/scene-relations-comparison.md`](scene-relations-comparison.md) 的对照规程，使用相同的 4 张开放世界参考图、相同宿主模型和相同的单体 Provider 资产，对比“单 `sceneId` 全局构建”与“Phase 1 分层对偶构建”在跨视角地标误差（`referenceMeasurements`）、局部建筑构件完整度、地面穿模／悬空率、主会话图片块消耗数与端到端耗时上的实测数据，并如实记录未控制变量。
