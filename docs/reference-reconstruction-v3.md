# Reference Reconstruction v3：面向高保真参考图复刻的通用闭环机制设计规格

## 1. 背景与问题定义

在对不同题材的多视角场景实测中（城市街区场景 `scene_7fed0fd0` 与自然建筑大场景 `scene_adac641f`），尽管系统已具备多机位相机与分层子场景能力，最终建模相对参考图仍出现显著的**造型失真、局部错位与质感割裂**。根因并非特定题材缺失模板，而是以下 **5 项跨题材的通用工程机制缺口**：

1. **几何阶段（`geometry`）复刻验证缺位与阶段死锁**：
   - 现有 `SceneStore.activeReferenceChecks` 仅在 `composition` 与 `final` 阶段启用参考图测量与叠底图，而在唯一允许修改网格拓扑与资产造型的 `geometry` 阶段完全关闭；
   - 一旦进入 `composition` 阶段，`factorGuardCode` 立即冻结 `geometry`（网格顶点、拓扑与修改器）。此时即便测出山坡斜率、建筑轮廓或部件结构与参考图不符，智能体也无法修改网格造型，只能靠刚体平移缩放硬凑。
2. **软约束绕过与父包围盒内挪动 `Empty` 刷分**：
   - `kind: "box"` 在规划层仅为可选建议，智能体倾向于全部填写 `point` / `edge`（`0` 个 `box`）；
   - `composition` 阶段未冻结 `scene_landmark_id` 空物体相对父网格的局部变换（`matrix_local`），智能体可在大型父网格包围盒内部通过三维网格搜索移动 `Empty` 凑满 `passed`，而完全不调整真实三维几何。
   - 此外，矩形 `box` 无法区分对角斜坡、阶梯轮廓与矩形方块，缺乏像素级剪影形状（Silhouette IoU）度量。
3. **`object / structure` 二元资产分类漏洞与混塞手搓原语**：
   - 现有分类仅有独立单件 `object` 与连续结构 `structure`。凡遇到参考图中重复出现的离散实体（如特定树种、岩块、路灯、桌椅、城墙塔楼模块），智能体为跳过 3D Provider 原型生成，将其归类为 `structure` 并用 `bmesh` 球体、圆柱体或双三角面片手搓简陋几何；
   - 同时，原 `_provider_assets` 校验不支持 `Collection Instance`（`instance_type == 'COLLECTION'`）引用的原型集合，且未限制向 Provider 资产节点混塞额外手搓 `bmesh` 网格块，造成“精模内核 + 简陋几何积木外壳”的割裂感。
4. **早期纯黑白无贴图粘土模式的朝向与观感盲区**：
   - `geometry` 与 `composition` 阶段仅输出 Workbench 纯黑白无贴图灰模（`color_type = 'SINGLE'`, `BW`），屏蔽了已导入 3D Provider GLB 自带的烘焙贴图与基础材质色，导致构建与审查阶段无法核验模型正反面旋转角（Yaw）是否贴合参考图，也使人工构图确认阶段的视觉反馈严重失真。
5. **多参考图缺乏“严格同空间刚体 vs 主图锚定概念组图”一致性契约**：
   - 将存在透视与细节漂移的多张 AI 概念图默认当作严格欧氏同空间摄影测量来死卡相同投影容差，迫使生成脚本扭曲主视角地形与建筑比例去迁就辅助图的漂移。

---

## 2. 设计目标与通用原则

1. **100% 题材无关（Domain-Agnostic）**：所有规则仅基于几何拓扑属性（连续场表面 vs 离散可实例化原型）、像素分割掩膜交并比（Mask IoU）、变换矩阵不变量与相机透视一致性，不包含任何特定题材或特定物体名称硬编码。
2. **复刻前移至 `geometry` 阶段闭环**：在 `geometry` 第 1 轮即开启参考图剪影/包围盒测量与带贴图 45% 叠底比对，确保“造型不像、轮廓不对、朝向反了”在网格尚未冻结的 `geometry` 阶段当场暴露并修正。
3. **硬门禁替代口头建议**：在 `scene_plan`、`scene_asset_strategy`、`scene_edit` 与 `scene_review` 四个节点通过服务端代码强制执行，堵死挪 `Empty` 刷分与 `structure` 钻空子路径。
4. **完全兼容既有测试与轻量架构**：保持 MCP 工具输入 Schema 全量使用同构数组（零 `z.tuple`），不引入任何外部深度学习权重或 Python 第三方依赖，兼容全部现有单测与无头 Blender 集成测试。

---

## 3. 核心架构与数据契约设计

### 模块一：像素级多边形剪影 IoU（`kind: "silhouette"`）、强制掩膜覆盖与锁死 `Empty`

1. **新增 `kind: "silhouette"` 多边形像素剪影检查（`src/service/reference-checks.ts`、`src/service/server.ts`）**
   - `ReferenceCheck` 联合类型扩展：
     ```ts
     export type ReferenceCheck = ReferenceCheckBase & (
       | { kind: "point"; landmarkId: string; target: ImagePoint }
       | { kind: "edge"; side: "left" | "right"; target: ImagePoint[] }
       | { kind: "box"; targetBox: ImageBox; objectName?: string }
       | { kind: "silhouette"; targetPolygon: ImagePoint[]; objectName?: string }
     );
     ```
   - **参数与校验**：
     - `targetPolygon`：3 至 32 个归一化二维顶点 `[[x, y], ...]`（$x, y \in [0, 1]$，多边形面积须 $> 0.0005$，使用同构数组 Schema `z.array(imagePoint).min(3).max(32)`）；
     - `tolerance`：最大允许剪影缺失误差 $1 - \text{IoU}_{\min} \in (0, 0.75]$（例如 `tolerance: 0.35` 代表要求像素交并比 $\text{IoU} \ge 0.65$）。
   - **Blender 端测量实现（`runtime/blender/reference_checks.py`）**：
     - 复用已渲染的 Workbench Object-ID 像素缓冲（最长边 $\le 1024\text{ px}$）；
     - 使用纯 Python 扫描线多边形光栅化计算目标多边形像素掩膜 $M_{\text{target}}$，与节点（或 `objectName` 实例子树）的真实可见像素掩膜 $M_{\text{actual}}$ 逐行求交集 $|M_{\text{target}} \cap M_{\text{actual}}|$ 与并集 $|M_{\text{target}} \cup M_{\text{actual}}|$；
     - 输出实测 `iou = intersection / union`、`actualBox` 与 `objectNames`；
     - `measureReferenceChecks` 计算 `maxError = 1 - iou`：若可见像素为空返回 `status: "unmeasurable"`；若 `maxError <= effectiveTolerance`（即 `iou >= 1 - effectiveTolerance`）返回 `"passed"`，否则返回 `"failed"`。
   - **叠底可视化增强（`referenceOverlay`）**：
     - 对 `kind: "silhouette"` 检查，在 45% 原图叠底图上用**青色闭合折线**绘制 `targetPolygon` 目标轮廓，并用琥珀色（通过）或亮红色（未通过）叠加实测边界框与 IoU 标注色块。

2. **多物体参考图场景强制掩膜覆盖门禁（`src/service/store.ts`）**
   - 当多视角场景（参考图数量 $\ge 2$ 且非组主体节点数 $\ge 3$）采用从 `geometry` 起步的重建工作流时，必须显式声明 `plan.referenceConsistency`；
   - 凡声明了 `plan.referenceConsistency`，或非组主体节点数 $\ge 3$ 且提供了 `plan.referenceChecks` 时：
     - `plan.referenceChecks` 不能为空；
     - **每一个配对参考视图（`reference` 至 `reference-N`）必须至少包含 1 项 `kind: "box"` 或 `kind: "silhouette"` 检查**；若某个视图仅包含 `point` 或 `edge` 检查，`scene_plan` 直接拒绝并提示补充 `box` 或 `silhouette` 掩膜检查。

3. **冻结 `composition` 及后续阶段的 `Empty` 地标局部变换（`src/service/blender.ts`）**
   - 在 `factorGuardCode` 的 `"geometry"` 因子快照中，对场景内所有携带 `scene_landmark_id` 且已有父级对象（`o.parent is not None`）的对象，额外记录：
     `(o.name, str(o.get("scene_landmark_id")), o.parent.name, [round(float(v), 5) for row in o.matrix_local for v in row])`。
   - 一旦离开 `geometry` 进入 `composition`、`materials`、`lighting` 或 `final`，任何修改已挂载地标 `Empty` 的父子关系或局部坐标（包括在父包围盒内网格搜点平移 `Empty`）的脚本都会触发确定性因子违规并自动回滚至 `checkpoint.blend`。

---

### 模块二：复刻验证前移至 `geometry` 阶段 + 多图空间一致性模式（`referenceConsistency`）

1. **`geometry` 阶段即刻启用测量与轮廓准出校验（`src/service/store.ts`）**
   - **测量前移**：新增 ` measurableReferenceChecks(scene)`，在 `geometry`、`composition` 与 `final` 三个阶段均执行 `referenceChecksCode` 捕获，使 `geometry` 第 1 轮起即可读取 `inspection.summary.referenceMeasurements`（含 `actualBox`、`iou`、`maxError`）以及调用 `scene_get(images="alignment")` 获取 45% 原图叠底诊断图。
   - **`geometry` 阶段准出门禁**：
     - 当计划声明了 `referenceConsistency`（或包含任何 `kind: "silhouette"` 检查）时，在 `geometry` 阶段调用 `scene_review` 准备进入 `composition` 前，校验主视角（`reference`）的所有 `box` 与 `silhouette` 检查：
       - 不得处于 `unmeasurable`（不可见/出画）；
       - 粗轮廓误差不得超过几何阶段放宽阈值（`effectiveGeometryTolerance = Math.min(0.65, check.tolerance * 1.6 + 0.06)`），确保主体比例、地形斜率与大轮廓在网格冻结前已基本复刻到位；
     - 进入 `composition` 与 `final` 后，切换为严格执行冻结的精确容差。

2. **多参考图空间一致性模式（`referenceConsistency`）**
   - `Plan` 新增可选字段 `referenceConsistency?: "strict_euclidean" | "primary_anchored"`（当参考图数量 $\ge 2$ 且非组主体节点数 $\ge 3$ 时必填）：
     - `"strict_euclidean"`（同一三维刚体的实拍/CAD/多机位渲染）：主视角与所有辅助视角均按各自声明的 `tolerance` 严格考核；
     - `"primary_anchored"`（AI 多视角概念组图 / 存在跨图透视漂移）：`reference`（主视角）及任何 `pairedReference` 局部子场景严格按原 `tolerance` 考核；根场景上的辅助参考图（`reference-2..6`）在判定通过状态时自动放宽容差倍率（`Math.min(0.22, check.tolerance * 1.75)`），优先保障主视角几何与地形不被辅助图的透视漂移拉扯变形。

---

### 模块三：通用“连续基底 vs 离散原型（`prototype`）”资产机制与纯净度护栏

1. **扩展 `AssetRequirement.kind` 并收紧 `structure` 边界（`src/service/workflow-guards.ts`、`src/service/server.ts`、`src/service/store.ts`）**
   - `assets[].kind` 枚举扩展为：`["object", "prototype", "structure", "existing", "holon"]`：
     - `"object"`：单件独立离散主体，必须通过 `scene_asset_strategy` 走 3D Provider 获取（或经双清单核验无可用 Provider 后回退）；
     - `"prototype"`：**重复散布的离散实体原型**（如特定树簇、岩块、路灯、桌椅、模块化塔楼/城垛单元），同样必须通过 `scene_asset_strategy` 从参考图裁剪独立局部特写交由 3D Provider 生成高细节原型 GLB，再在 Blender 中通过 `Collection Instance`（或共享网格链接复制）散布；
     - `"structure"`：**仅限纯连续场表面与特效容器**。在非组主体节点数 $\ge 3$ 的场景中，凡声明 `kind: "structure"` 的节点，其 `SceneNode.sceneRole` 必须显式属于连续角色集合 `{"terrain", "room_shell", "road", "water", "background_envelope", "volume_effect"}`（`SceneNode.sceneRole` 同步扩展 `"room_shell"`、`"road"`、`"water"`），严禁将离散道具、独立建筑部件或植被岩石伪装成 `structure`。

2. **支持 `Collection Instance` 原型溯源 + Provider 网格纯净度护栏（`src/service/workflow-guards.ts`、`src/service/store.ts`）**
   - **记录 GLB 原始网格数**：`verifyAssetStrategy` 在校验本地 Provider `.glb` 文件时，使用 `readGlbSummary(path)` 解析并保存 `glbMeshCount`（GLB 容器内的网格数量）。
   - **升级 Blender 端 `_provider_assets` 校验**：
     - 同时识别直接位于场景中的可见 `MESH`，以及通过 `instance_type == 'COLLECTION'` 引用的原型集合（`instance_collection.all_objects`）中携带 `provider_task_id` 与 `provider_asset_sha256` 的原型网格，打通 `kind: "prototype"` 的 `Collection Instance` 高密散布流程；
     - **Provider 网格纯净度检查**：统计归属于该 Provider `nodeId` 的所有可见网格所引用的去重 `Mesh` 数据块数量 `len(distinct_mesh_ptrs)`；若 `glbMeshCount > 0` 且 `len(distinct_mesh_ptrs) > glbMeshCount`，立即抛出 `RuntimeError("Provider asset purity violation: node '<nodeId>' mixes extra procedural meshes with its imported GLB; model separate continuous structures as distinct graph nodes.")` 并回滚，彻底禁止往 Provider 精模节点下硬塞手搓 `bmesh` 方块/圆锥补丁；
     - **`structure` 禁散布检查**：若场景中存在 `instance_type == 'COLLECTION'` 的实例对象归属于 `kind == "structure"` 的节点，立即抛出 `RuntimeError("Structure scatter violation: node '<nodeId>' uses Collection Instances but is classified as 'structure'; classify discrete scattered prototypes as 'prototype'.")`。

---

### 模块四：`geometry` 与 `composition` 双模态带贴图叠底预览（消除死灰块与朝向盲区）

1. **生成全彩带贴图快速参考渲染（`src/service/blender.ts`、`src/service/store.ts`）**
   - 保持现有 `renders/iteration-N.png`、`review-*.png`（五视图）及 `previews/N/final.glb` 的 `structural` 黑白灰模契约完全不变，确保纯几何穿模审查与全部既有测试 100% 兼容；
   - 当场景存在参考图且处于 `structural` 阶段（`geometry` 或 `composition`）时，在切换单色灰模前，先通过 `texturedReferenceRendersCode` 使用 `BLENDER_WORKBENCH`（`color_type = 'TEXTURE'`、`color_mode = 'RGB'`、开启 `show_shadows` 与 `show_cavity`，并自动将 Principled BSDF 的 `Base Color` 同步至材质视口 `diffuse_color`）为每个配对机位渲染全彩带贴图预览图 `renders/iteration-N-textured-<reference>.png`（OpenGL 光栅化，单图耗时 $< 0.1\text{ s}$）。
2. **升级 `images: "alignment"` 为“45% 原图 + 55% 全彩带贴图渲染”融合叠图**
   - `SceneStore.referenceAlignmentEvidence` 返回新增可选字段 `texturedFile?: string`（保留原 `file` 字段不变以兼容既有快照断言）；
   - `server.ts` 在生成 `images: "alignment"` 叠底图时优先读取 `texturedFile` 与缓存原图 `.ref-overlay-<reference>.png` 做 55% / 45% RGB 融合，再绘制青色目标框/多边形与琥珀/亮红实测掩膜框。构建者、审查者与用户在 `geometry` 和 `composition` 阶段均能一眼看清：**已导入 GLB 的贴图正反面朝向是否正确、色彩块面是否与原图吻合、剪影轮廓偏差在哪里**。

---

## 4. Skills 与智能体执行规范同步

同步更新以下文档与子智能体提示词，保持通用性（不写任何特定资产名称）：
- `skills/blender-scene/SKILL.md`：明确相机与复刻前移至 `geometry` 阶段、`referenceConsistency` 判别准则、`prototype` vs `structure` 分类边界。
- `skills/blender-scene/references/reference-checks.md`：补充 `kind: "silhouette"` 多边形剪影 IoU 用法、多视角强制 `box / silhouette` 门禁、以及 `composition` 冻结 `Empty.matrix_local` 的硬性规则。
- `skills/blender-scene/references/assets.md`：新增 `kind: "prototype"`（从参考图裁剪离散重复元素 → 3D Provider 生成原型 GLB → `Collection Instance` 散布）与 Provider 节点纯净度要求。
- `harnesses/cursor/agents/blender-{builder,reviewer}.md` 与 `harnesses/codex/agents/blender-{builder,reviewer}.toml`：同步在 `geometry` 阶段即调用 `referenceMeasurements` 与全彩 `images: "alignment"` 核验造型、剪影 IoU 与 GLB 旋转朝向。

---

## 5. 验证标准

1. **单元测试（`tests/reference-reconstruction-v3.test.ts`）**：
   - `kind: "silhouette"` 多边形合法性校验、IoU 计算与叠底多边形绘制；
   - 多主体参考图场景缺失 `box / silhouette` 或缺失 `referenceConsistency` 时的确定性拦截；
   - 非连续 `sceneRole` 伪装成 `structure` 时的规划拦截，以及 `kind: "prototype"` 走 `verifyAssetStrategy` 记录 `glbMeshCount`；
   - `geometry` 阶段激活 `referenceMeasurements`、粗轮廓准出门禁与 `primary_anchored` 辅助视角容差放宽。
2. **真实无头 Blender 端到端集成测试（扩展 `tests/open-world-holon.integration.ts` / `tests/blender.integration.ts`）**：
   - 验证 `kind: "silhouette"` 在真实 Blender Workbench 分割掩膜下区分“矩形块（低 IoU 失败）”与“匹配斜坡/尖顶多边形（高 IoU 通过）”，且在 **`geometry` 阶段**即拦截低 IoU 造型；
   - 验证在 `composition` 阶段移动已挂载 `Empty` 局部坐标自动触发 `Factor guard violation: geometry` 并回滚；
   - 验证 `kind: "prototype"` 导入 GLB 后通过 `Collection Instance` 散布通过校验，而往该节点混塞手搓 `bmesh` 方块触发 `Provider asset purity violation` 回滚；
   - 验证 `geometry` 阶段 `images: "alignment"` 输出包含材质/贴图 RGB 色彩的 45% 原图融合叠图。
3. **全量回归**：`npm run check`、`npm run build`、`npm run check:scenario-skills`、`npm test`、以及 `npm run test:blender` 全绿通过。
