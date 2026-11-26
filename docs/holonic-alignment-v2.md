# 局部精确对齐与视锥驱动 Holon 升级方案（Holonic Alignment v2）

> 本文档针对 `v0.5.0` 之后在复杂多视角场景（如五视图赛博朋克雨夜街道测试）中暴露的“数值测量满分通过、但局部区域位置与参考图严重不匹配”问题，给出根因剖析与四模块改进规格。

---

## 1. 背景与实测根因总结

在五张同风格参考图的复杂街区测试中，生成结果在全部 10 项 `referenceChecks` 上报告误差 `< 0.0002`，但局部构图（如街角小吃档、吧台凳、交谈市民、前景机器人比例、高空全息圆环造型与位置）仍与参考图显著偏离。经回溯运行快照、Blender 脚本与服务端源码，定位到五项根因：

1. **地标空物体反向射线刷分（Goodhart 漏洞）**：
   [`runtime/blender/reference_checks.py`](../runtime/blender/reference_checks.py) 的 `kind: "point"` 仅校验 `scene_landmark_id` 对应的 `Empty` 投影在目标 `[x, y]` 附近且该像素属于对应 `nodeId`。生成脚本通过将 `Empty` 解绑父对象（`parent = None`）并从相机向目标像素做反向 `scene.ray_cast`，把 `Empty` 直接贴在整栋百米高楼或整组车辆的任意交点上，绕过了真实局部几何对齐。
2. **辅助视角缺乏 2D 掩膜包围盒（Mask Box）约束**：
   `referenceAnchors` 仅作用于主参考图（`reference`）；辅助视角（`reference-2..6`）缺乏基于真实可见像素范围的 `[left, top, right, bottom]` 矩形框测量，单个孤立测点无法约束局部物体的屏幕尺寸、长宽比例与多部件排布。
3. **缺少“配对机位局部 Holon（Camera-Zone Holon）”相机透视继承**：
   原 [`runtime/blender/substrate.py`](../runtime/blender/substrate.py) 总是架设默认的斜向俯视 `Holon_Main_Camera`。当某张辅助参考图（如 `reference-4` 街角近景）特写某个局部区域时，子场景无法直接在 `Reference Camera 4` 的真实透视下做 1:1 像素框对齐。
4. **多张 AI 概念图的非共空间冲突被刚性对称网格掩盖**：
   多张 AI 生成图往往并非同一欧氏 3D 场景的实拍多机位。若强行用单一镜像对称循环把所有局部塞进同一条笔直窄走廊，会导致局部构图退化为均质方盒阵列。
5. **对齐叠图缺少原参考图底图，且长驻 MCP 桥接未热感知插件升级**：
   - `images="alignment"` 仅在灰模渲染图上绘制十字准星，未叠合原参考图，视觉复核难以直观发现位移与缩放误差；
   - [`scripts/codex-mcp.ts`](../scripts/codex-mcp.ts) 仅在进程启动与首次 `initialize` 时读取 `package.json` 版本号，插件本地升级后未重载窗口时会继续复用旧版后台服务。

---

## 2. 模块一：像素级掩膜框真值门禁与防刷分地标

### 2.1 新增 `kind: "box"` 全视角掩膜包围盒检查

扩展 [`src/service/reference-checks.ts`](../src/service/reference-checks.ts)、[`src/service/server.ts`](../src/service/server.ts) 与 [`runtime/blender/reference_checks.py`](../runtime/blender/reference_checks.py)：

```typescript
export type ImageBox = [number, number, number, number]; // [left, top, right, bottom] in [0, 1]

export type ReferenceCheck = CheckTarget & (
  | { kind: "point"; landmarkId: string; target: ImagePoint }
  | { kind: "edge"; side: "left" | "right"; target: ImagePoint[] }
  | { kind: "box"; targetBox: ImageBox; objectName?: string }
);
```

- **测量算法（零 `Empty` 依赖）**：
  1. 在 `_measure_view` 中对 Workbench Object ID 掩膜执行单次像素扫描，统计每个可见映射对象索引的像素包围盒 `[minCol, minRow, maxCol, maxRow]`。
  2. 对 `kind === "box"` 检查，收集属于 `check.nodeId`（若指定了 `check.objectName`，则进一步过滤为等于或挂载于该 Blender 对象名子树下的网格）的全部可见像素范围，汇总得到归一化实测框：
     `actualBox = [minCol / width, minRow / height, (maxCol + 1) / width, (maxRow + 1) / height]`。
  3. 若目标节点/对象在当前相机画面中无可见像素，返回 `status: "unmeasurable"`（阻断 `composition` 与 `final` 通过）。
  4. 计算四边最大绝对误差：
     `maxError = max(|actualBox[0] - targetBox[0]|, |actualBox[1] - targetBox[1]|, |actualBox[2] - targetBox[2]|, |actualBox[3] - targetBox[3]|)`；
     当 `maxError <= check.tolerance` 时判定 `passed`，否则判定 `failed`，并在 `ReferenceMeasurement` 中返回 `targetBox`、`actualBox` 及贡献像素的 `objectNames`。

### 2.2 收紧 `kind: "point"` 防反向射线刷分校验

在 [`runtime/blender/reference_checks.py`](../runtime/blender/reference_checks.py) 中对 `kind === "point"` 增加三项物理绑定约束：

1. **禁止悬空解绑地标**：`marker.parent` 必须非空（`marker.parent is not None`），且 `marker.parent` 自身必须归属于同一个 `check.nodeId`（`_belongs(marker.parent, node_ids, graph)` 为真）。解绑为世界根节点的 `Empty` 直接返回 `unmeasurable`（原因：`"Landmark Empty must be parented to a mapped object in the target node."`）。
2. **父对象表面邻域约束**：收集 `marker.parent` 及其子层级中所有可见网格的评估态世界包围盒 `[pmin, pmax]`；若无网格或 `marker` 世界坐标超出 `[pmin - margin, pmax + margin]`（其中 `margin = max(0.25, 0.08 * bbox_diagonal)` 且上限 `1.0 m`），返回 `unmeasurable`（原因：`"Landmark Empty lies outside its parent mesh bounds."`）。
3. **同子树可见性**：投影像素处的最前可见网格 `owner(px, py)` 不仅要属于 `check.nodeId`，还必须位于 `marker.parent` 所在的同一实例子树内，防止同一节点下不同实例之间互相顶替。

---

## 3. 模块二：配对机位局部 Holon（Camera-Zone Holon）与相机锁定继承

### 3.1 `HolonSpec.pairedReference` 数据契约

在 [`src/service/workflow-guards.ts`](../src/service/workflow-guards.ts) 的 `HolonSpec` 中新增可选字段：

```typescript
export type ReferenceAssetName = "reference" | "reference-2" | "reference-3" | "reference-4" | "reference-5" | "reference-6";

export type HolonSpec = {
  holonId: string;
  nodeId: string;
  summary: string;
  worldBounds: WorldBounds;
  localOrigin: [number, number, number];
  groundMargin?: number;
  pairedReference?: ReferenceAssetName; // 绑定父场景的某个参考视角（如 "reference-4"）
  ports?: HolonPort[];
  croppedReferences?: HolonCroppedReference[];
  childSceneId?: string;
};
```

- `validateHolonSpecs()` 校验：若声明了 `pairedReference`，该参考图必须存在于父场景已保存的参考图列表中；若同时声明了 `croppedReferences`，总数不超过 `5` 张（保留槽位 `0` 给继承的 `pairedReference` 主图，总参考图不超过 `6` 张）。

### 3.2 `scene_extract_substrate` 配对相机与参考图精确继承

当 `HolonSpec.pairedReference` 存在时，[`src/service/store.ts`](../src/service/store.ts) 与 [`runtime/blender/substrate.py`](../runtime/blender/substrate.py) 执行以下确定性继承：

1. **主参考图直通继承**：将父场景的 `pairedReference` 原图完整复制为子场景的 `reference`（主参考图），后续 `croppedReferences` 顺延存为 `reference-2..`。
2. **配对相机位姿与画幅 1:1 继承**：
   - 解析父场景中与 `pairedReference` 配对的相机对象名（多参考图场景下 `"reference"` 对应 `"Reference Camera 1"`，`"reference-k"` 对应 `"Reference Camera k"`；单参考图场景对应 `parent_scene.camera`）。
   - 父场景若存在多张参考图且尚未创建该配对相机，`extractSubstrate` 立即报错提示先在父场景基底中建立配对相机。
   - 在 `substrate.py` 中读取该父相机的完整内参与外参（`type`、`lens`、`ortho_scale`、`sensor_width`、`sensor_height`、`sensor_fit`、`shift_x`、`shift_y`、`clip_start`、`clip_end` 及世界旋转矩阵），将世界位置平移 `cam_world_loc - localOrigin` 创建子场景激活相机 `Holon_Main_Camera`，并将子场景渲染分辨率设为与 `pairedReference` 相同的宽高比（长边不超过 `1024 px`）。
3. **子场景配对相机防篡改锁定**：
   - 在子场景 `substratePatch` 元数据中记录 `lockedCameraName: "Holon_Main_Camera"` 及初始相机世界矩阵与焦距。
   - 扩展 `substrateGuardCode`（[`src/service/blender.ts`](../src/service/blender.ts)）：当 `lockedCameraName` 存在时，在每次子场景 `scene_edit` 前后校验 `Holon_Main_Camera` 的世界变换、投影类型、焦距与传感器参数未被篡改，且 `scene.camera` 仍指向 `Holon_Main_Camera`；若子场景脚本试图移动相机刷分，立即抛错并回滚检查点。

### 3.3 多参考图分解与非共空间概念图布局规范（Skills 升级）

更新 [`skills/blender-scene/references/open-world-holarchy.md`](../skills/blender-scene/references/open-world-holarchy.md)、[`skills/blender-scene/references/reference-checks.md`](../skills/blender-scene/references/reference-checks.md) 与 [`skills/blender-scene/SKILL.md`](../skills/blender-scene/SKILL.md)：

- **新增触发条件（Camera-Zone Holon）**：即使总水平跨度 `< 120 m`，只要场景存在 **3 张及以上参考图且包含不同局部特写视角**（如街角摊位近景、屋顶停机坪俯瞰、空中局部走廊），推荐将每个高密度局部特写划分为绑定 `pairedReference` 的 `Holon` 子场景，在锁定的配对相机视锥内用 3–6 个 `kind: "box"` 掩膜框逐一对齐局部主体后再 `scene_assemble` 合回父场景。
- **多张 AI 概念图空间一致性判别准则**：
  在 `scene_plan` 前必须判断各参考图是**严格共空间实拍**还是**同风格多概念图（存在巷宽、层高或背景透视差异）**：
  - 对同风格多概念图：以图 1（`reference`）锁定主走廊宽度与天际线开口；将局部特写机位（如图 4 夜市档口、图 5 高空局部）布置在主走廊的分段街区、十字路口转角或侧向退台空间内，严禁用单一镜像对称的循环函数同时充当所有机位的背景。
  - 每个配对视角必须优先使用 `kind: "box"` 约束关键主体（摊位、招牌、角色、载具、全息装置）的真实可见范围与大小比例，禁止全图仅放置单个 `point` 地标。

---

## 4. 模块三：参考图半透明叠底与掩膜框诊断叠图（`images: "alignment"`）

升级 [`runtime/blender/reference_checks.py`](../runtime/blender/reference_checks.py)、[`src/service/reference-checks.ts`](../src/service/reference-checks.ts) 与 [`src/service/server.ts`](../src/service/server.ts)：

1. **跨格式校准参考底图导出**：
   在 `reference_checks.py` 执行 `capture()` 时，由于 Blender 原生支持读取 JPEG/PNG/WebP 等任意参考图格式，顺带将每个 `view["image"]` 按当前渲染分辨率 `(width, height)` 生成等尺寸校准 PNG 缓存（保存在场景运行目录 `renders/.ref-overlay-<reference>.png`）。
2. **像素融合与双框可视化（`referenceOverlay`）**：
   `referenceOverlay(renderBytes, measurements, referenceBytes?)` 支持可选的同尺寸校准参考图：
   - 当 `referenceBytes` 可用时，按 **`45% 原参考图 + 55% 当前渲染图`** 逐像素线性混合，使原图中的招牌、人物轮廓、车道边界直接浮现在灰模或彩色渲染图上；
   - 对 `kind === "box"` 测量项：
     - 用 **青色（`[42, 225, 255, 255]`）** 绘制 `targetBox` 矩形边框（2px 宽）及四角刻度；
     - 用 **琥珀色（`[255, 176, 41, 255]`，当 `status === "passed"`）** 或 **亮红色（`[255, 68, 68, 255]`，当 `status !== "passed"`）** 绘制实测 `actualBox` 矩形边框，并绘制从目标框中心指向实测框中心的偏移指示线；
   - 保留原有 `point` 十字准星与 `edge` 折线绘制。

---

## 5. 模块四：MCP 桥接动态版本感知与平滑热升级

升级 [`scripts/managed-local.ts`](../scripts/managed-local.ts) 与 [`scripts/codex-mcp.ts`](../scripts/codex-mcp.ts)：

1. 在 `managed-local.ts` 新增导出函数 `readCurrentPluginVersion(): string`，动态读取插件源码目录下的 `package.json` 版本号（带 2 秒轻量缓存），并在 `ensureManagedService()` 内部使用该实时版本号替代模块加载时的静态常量，确保长驻桥接进程在 `npm run install:cursor` 覆盖安装新文件后立即识别新版本。
2. 在 `codex-mcp.ts` 中记录最近一次已对齐的服务端版本 `syncedVersion`：
   - 每次收到客户端请求时，若 `readCurrentPluginVersion() !== syncedVersion`，先执行 `await ensureService()` 将后台守护进程平滑切换至最新版本；
   - 若本次切换发生了版本变更（且非首次 `initialize`），主动向客户端发送标准 MCP 通知 `{ jsonrpc: "2.0", method: "notifications/tools/list_changed" }`，通知宿主刷新工具列表。

---

## 6. 验证标准

1. **单元测试（`tests/`）**：
   - 验证 `freezeReferenceChecks` 与 `measureReferenceChecks` 对 `kind: "box"` 的参数校验、四边误差计算、无像素 `unmeasurable` 阻断及 `referenceOverlay` 参考图融合与矩形框绘制；
   - 验证 `HolonSpec.pairedReference` 校验、子场景主图与配对相机锁定元数据写入；
   - 验证 `readCurrentPluginVersion()` 在 `package.json` 更新后返回新版本号。
2. **真实无头 Blender 集成测试（`npm run test:blender`）**：
   - 验证 `kind: "box"` 在真实 Workbench 掩膜下精确捕获网格 2D 框（位置吻合时 `passed`，平移/缩放偏离时 `failed`）；
   - 验证解绑父节点的 `Empty`（`parent = None`）或飞出父网格包围盒的 `Empty` 被 `reference_checks.py` 拦截为 `unmeasurable`，彻底阻断反向射线刷分；
   - 验证绑定 `pairedReference` 的 Camera-Zone Holon 子场景 1:1 继承父配对相机透视、篡改 `Holon_Main_Camera` 自动回滚，且子场景对齐 `box` 后经 `scene_assemble` 合回父场景在原配对相机下保持同等像素精度；
   - 全量回归 `npm run check`、`npm run build`、`npm test`、`npm run test:blender` 全部通过。
