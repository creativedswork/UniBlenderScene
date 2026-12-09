# UniBlenderScene

[English](README.md) | 简体中文

面向 **Codex**、**Claude Code**、**Cursor**、**TRAE** 和 **Antigravity** 的 Blender 场景创建与复核插件。

将参考图或文字描述转化为可编辑的 Blender 场景。通过 Agent 运行环境（Agent harness）配合 [Tripo](https://developers.tripo3d.ai/en/docs/introduction)、[Meshy](https://docs.meshy.ai/en/api) 等 3D API 生成单体资产，再在 Blender 中组装和细化场景。

交付渲染图、`.blend` 和 GLB 文件，并在支持 MCP Apps 的客户端中提供交互式 3D 预览。完成的场景还可以转换到 [Meshy 的 ThreeRT](https://github.com/meshy-dev/ThreeRT)，用于渲染和交互展示。

| Agent 运行环境 | 使用方式 |
| --- | --- |
| Codex | 安装插件，查看渲染图，并在支持 MCP Apps 的客户端中打开交互预览 |
| Claude Code | 加载插件，在终端中查看渲染图并获取 `.blend` / GLB 文件 |
| Cursor | 通过 `npm run install:cursor` 本地安装（或通过 Cursor CLI 加载），查看渲染图并在对话中打开交互预览 |
| TRAE | 通过 `npm run install:trae` 全局安装，在场景项目中加载共享 Skills 和托管 MCP 服务 |
| Antigravity | 通过 `npm run install:antigravity` 全局安装，自动发现共享 Skills、工作流规则、子代理、托管 MCP 服务与 MCP Apps 预览 |
| 其他 Agent 运行环境 | 连接 MCP 服务并加载场景工作流指引；预览能力取决于客户端 |

## 效果展示

<table>
  <tr>
    <th colspan="2" scope="colgroup">夕阳下的林间住宅</th>
    <th colspan="2" scope="colgroup">雨夜城市赛道</th>
  </tr>
  <tr>
    <th scope="col">参考图</th>
    <th scope="col">Blender</th>
    <th scope="col">参考图</th>
    <th scope="col">Blender</th>
  </tr>
  <tr>
    <td align="center" valign="middle"><a href="docs/forest-house-reference.webp"><img src="docs/forest-house-reference.webp" alt="夕阳下的玻璃住宅、池水和松林参考图" width="180" /></a></td>
    <td align="center" valign="middle"><a href="docs/forest-house-blender.webp"><img src="docs/forest-house-blender.webp" alt="Blender 成片中的室内暖光和穿林光束" width="180" /></a></td>
    <td align="center" valign="middle"><a href="docs/rainy-city-circuit-reference.webp"><img src="docs/rainy-city-circuit-reference.webp" alt="雨夜赛道低机位参考图，白色跑车和街边霓虹倒映在路面上" width="214" /></a></td>
    <td align="center" valign="middle"><a href="docs/rainy-city-circuit-blender.webp"><img src="docs/rainy-city-circuit-blender.webp" alt="Blender 成片中的车灯光束、湿路上的断续反光和塔楼成排亮窗" width="214" /></a></td>
  </tr>
  <tr>
    <th scope="col">Three.js</th>
    <th scope="col">ThreeRT</th>
    <th scope="col">Three.js</th>
    <th scope="col">ThreeRT</th>
  </tr>
  <tr>
    <td align="center" valign="middle"><a href="docs/forest-house-threejs.webp"><img src="docs/forest-house-threejs.webp" alt="Three.js 预览中的林间住宅、光束和水池" width="180" /></a></td>
    <td align="center" valign="middle"><a href="docs/forest-house-threert.webp"><img src="docs/forest-house-threert.webp" alt="ThreeRT 渲染中的林间住宅和光束，树木使用简化几何" width="180" /></a></td>
    <td align="center" valign="middle"><a href="docs/rainy-city-circuit-threejs.webp"><img src="docs/rainy-city-circuit-threejs.webp" alt="Three.js 低机位预览中的办公塔楼窗灯与湿路倒影" width="214" /></a></td>
    <td align="center" valign="middle"><a href="docs/rainy-city-circuit-threert.webp"><img src="docs/rainy-city-circuit-threert.webp" alt="ThreeRT 低机位渲染中的错落塔楼、街雾和车身倒影" width="214" /></a></td>
  </tr>
</table>

林间住宅根据一张参考图制作。Three.js 在部分建筑表面使用烘焙的漫反射光照。ThreeRT 图采用简化的树木几何，并按 Blender 的取景裁切。

雨夜赛道的三个渲染结果使用同一低机位。车灯照亮车前薄雾，在湿路上留下断续的白色高光。沿街店面后方是成排亮窗的办公塔楼。Three.js 用烘焙光照贴图显示道路、护栏和店面的静态光照，并实时计算湿路反射。Three.js 和 ThreeRT 都将预览雾量应用到局部雾效和深度薄雾。

## 插件包含什么

![UniBlenderScene 模块的三层结构示意图](docs/plugin-modules.svg)

共享 Skills 指导场景规划和视觉复核，专用 Blender 服务负责构建与渲染，预览器支持交互检查。Codex、Claude Code、Cursor、TRAE 和 Antigravity 使用同一套场景工作流。

独立物体使用适用且已单独配置的 3D 资产服务。通过 Agent 运行环境中的工具或 Skills 接入 Tripo、Meshy 等服务后，Agent 会将生成的资产导入 Blender，进行摆放与场景复核。房间表面和简单几何体可以程序化生成；没有适用的资产服务时，工作流可回退到 Blender 建模。服务访问权限、API Key 和生成费用需要单独配置。详见[资产工作流](skills/blender-scene/references/assets.md)。

## 快速开始

前置条件：运行本地服务的机器需安装 Node.js 22+ 和 Blender 4.5+。可直接让 Agent 阅读并执行[快速开始文档](docs/quick-start.md)，也可以在解压后的发布包根目录（源码检出需先执行 `npm ci && npm run build`）按对应客户端接入：

- **Codex：** 将插件根目录添加为本地插件源并安装 `uni-blender-scene`，连接 MCP 时会自动拉起或复用托管本地服务与专用 Blender 桥接进程。详见 [Codex 配置](docs/operations.md#codex)。
- **Claude Code：** 在插件根目录运行 `node --import tsx scripts/start-local.ts` 启动本地服务，再在独立的场景项目目录中执行 `claude --plugin-dir /absolute/path/to/UniBlenderScene`。详见 [Claude Code 配置](docs/operations.md#claude-code)。
- **Cursor：** 在插件根目录运行 `npm run install:cursor`，然后重启 Cursor 或执行 `Developer: Reload Window`。脚本会将 Skills、工作流规则和子代理复制到 `~/.cursor/plugins/local/uni-blender-scene`，并在全局 `~/.cursor/mcp.json` 中注册 `uni-blender-scene`，使 Cursor 桌面端能够自动管理本地服务并在对话中内联打开 MCP Apps 3D 预览。Cursor CLI 可直接执行 `agent --plugin-dir /absolute/path/to/UniBlenderScene`。详见 [Cursor 配置](docs/operations.md#cursor)。
- **TRAE：** 在插件根目录运行 `npm run install:trae` 全局安装插件，在 TRAE 中打开独立场景项目并开始新对话。选择 `uni-blender-scene`，检查场景 Skills 和 MCP 工具是否可用。详见 [TRAE 配置](docs/operations.md#trae)。
- **Antigravity：** 在插件根目录运行 `npm run install:antigravity`，将原生插件包（Skills、工作流规则、子代理与托管 MCP 服务）安装到 `~/.gemini/config/plugins/uni-blender-scene`（无需手动修改 `config.json`）。在独立场景项目中开始新对话，检查 `blender-scene` 与 `scene_*` MCP 工具是否可用。详见 [Antigravity 配置](docs/operations.md#antigravity)。

## 场景工作流

在支持视频附件的客户端上传不超过 200 MB 的 MP4、MOV、WebM 或 MKV 视频，也可以提供服务允许访问的本地路径。Agent 会查看抽取的画面，选出主视角和能补充空间信息的角度，再用这些画面重建同一个场景。视频输入需要服务主机的 PATH 中有 `ffmpeg` 和 `ffprobe`。

[场景 Skill](skills/blender-scene/SKILL.md) 指导以下分阶段流程：

1. **规划：** 根据用户意图和参考图确定场景分区、空间关系与视觉目标。用户指定复刻某个机位时，将该画面对齐纳入验收。
2. **构建：** 搭出全局灰模，从俯视和地面视角检查连接、尺度与关键视线，再细化几何。大场景分区合并后，重新检查整体布局。
3. **确认：** 从多个视角检查中性灰模场景（参考图重建可同时核对冻结的地标点与轮廓边检查项），确认构图后再开始制作材质和灯光。
4. **细化：** 用 Leap 改结构，用 Tweak 调整已有参数。确认构图后，先建立基础材质和语义分区，再建立基础灯光，随后联动细化材质与灯光。每轮对照中性光材质诊断图与场景灯光渲染，先检查全局目标，再检查局部细节。详见[外观制作流程](skills/blender-scene/references/appearance-workflow.md)。材质或灯光有多个可行方向时，从同一检查点渲染候选方案，与上一版比较后再选一个进入正式复核。有参考图的场景，每轮都要对照对应机位的原始参考图，单独调整交互预览时也一样。复核未通过但仍有改善时，在阶段额度内继续修订；额度耗尽或连续两轮无改善时暂停，列出未满足的检查项与视觉差异，由您选择继续修改，或接受所列差异进入下一阶段。
5. **交付：** 将复核后的最佳检查点导出为渲染图、`.blend` 和 GLB。

Agent 负责规划和视觉判断；服务负责执行 Blender 操作、保存检查点并跟踪复核进度。详见[工作流设计](docs/scene-generation-preview.md)。

## 记忆：跨场景任务积累经验

工作流将 **编辑 → 渲染 → 复核 → 修正** 的内循环，与从已完成场景中积累经验的外循环结合。经过验证的修复方法可在进一步校验后沉淀为可复用的指引、Blender 函数或检查项，供后续任务检索和使用。

记忆保存在服务本地的数据目录中，重启后仍会保留。学习在 Agent 执行任务期间进行，不会改变模型权重。详见[场景技能库](skills/blender-skill-library/SKILL.md)。

## 交互式 3D 预览

在支持 MCP Apps 的客户端（如 Codex、Cursor 桌面端、Antigravity）中，让 Agent 打开预览。你可以：

- 旋转视角、缩放、平移和重置相机。
- 点击 Three.js 或 ThreeRT 画面后，W/S 沿视线前后移动，俯视或仰视时可改变高度；A/D 左右平移，按住 Shift 加速。
- 在场景树或 3D 视图中选择物体，检查其边界框。
- 在 Blender 渲染图和交互式 3D 预览之间切换。
- 查看中性灰模视图，然后在聊天中确认构图或提出修改。

通过灰模视图检查比例和摆放，再用 Blender 渲染图确认灯光与材质。

### ThreeRT 预览

通过 ThreeRT 从不同视角浏览完成的场景，检查灯光、材质和空间层次。ThreeRT 可用时，完成的场景会默认打开这一预览模式。

想快速漫游、检查物体摆放时，在预览器中切换到 **Three.js · 网页交互**；选择 **Render** 可对照 Blender 渲染图。不同预览模式的外观可能有差异，确认最终效果时以 Blender 渲染图为准。

本机场景的 3D 预览准备好后，点击 **在浏览器中打开**。如果客户端未能打开浏览器，可从 **查看预览链接** 复制地址，在浏览器中查看同一场景。

ThreeRT 用渐变天空近似 Blender 的 HDR 环境照明。导出中包含烘焙天空全景（`background.exr`）时，原生客户端会用它显示背景。进展见[上游 HDRI 支持请求](https://github.com/meshy-dev/ThreeRT/issues/178)。

对于静态场景，可以让 Agent 优化浏览器预览，让漫游更流畅。ThreeRT 不可用时，仍可通过 Three.js 浏览场景。启用方式见[预览配置](docs/operations.md#threert-setup-and-limits)。

## 相关研究

- [GTA: Generative Tower of Agents for Scalable Holonic Scene Generation](https://arxiv.org/abs/2611.23727)（Tao 等，2026）启发了插件的开放世界分层构建，将独立复核的子场景（Holon）组装到共享地形和道路上。
- [Beyond Appearance: Evidence-Guided Programmatic 3D Scene Reconstruction with Agentic Lighting Reasoning](https://arxiv.org/abs/2611.24565)（Luo 等，2026）启发了插件的光源假设和诊断渲染，通过中性光、场景光和关闭指定灯光后的画面核对受光效果。
- [BlenderAlchemy: Editing 3D Graphics with Vision-Language Models](https://arxiv.org/abs/2404.17672)（Huang 等，2024）为本插件的 Leap 和 Tweak 编辑方式以及材质和灯光阶段的候选搜索提供了参考。
- [VIGA: Vision-as-Inverse-Graphics Agent via Interleaved Multimodal Reasoning](https://arxiv.org/abs/2601.11109)（Yin 等，2026）通过生成代码、渲染、观察和修正的循环，从图片重建可编辑场景。其视觉反馈方法与本插件的场景复核流程相关。
- [SceneCraft: An LLM Agent for Synthesizing 3D Scene as Blender Code](https://arxiv.org/abs/2403.01248)（Hu 等，2024）通过场景规划、Blender Python 生成和渲染反馈来细化 3D 场景。

## 文档

- [快速开始](docs/quick-start.md)：本地依赖检查，以及 Codex、Claude Code、Cursor、TRAE 和 Antigravity 的接入步骤。
- [服务配置与部署](docs/operations.md)：本地运行、插件源、远程连接、配置和打包。
- [场景 Skill](skills/blender-scene/SKILL.md)：场景工作流与工具使用。
- [验证结果](docs/validation.md)：本版本已执行的检查。

## 致谢与上游更新

插件包含 [Scenario Blender Skills](skills/scenario-blender-expert/SKILL.md)，原作者为 Scenario Labs 及其贡献者，采用 [MIT 许可证](skills/scenario/LICENSE)。固定的上游版本与更新流程详见[上游跟踪](docs/scenario-skills.md)。

插件还吸收了 [EL4CTEO Blender Skills](https://github.com/EL4CTEO/blender-skills) 的日夜氛围、天气和表面做旧技术，采用其 [MIT 许可证](skills/blender-effects/LICENSE)。固定来源、场景适配与交付限制见[效果集成说明](docs/blender-effects.md)。
