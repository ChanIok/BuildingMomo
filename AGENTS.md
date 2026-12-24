# AGENTS.md

本文件用于约束在本仓库中工作的 AI Agent。代码是功能现状的事实来源；本文件只记录开发时必须遵守、且无法从局部代码轻易判断的规则。

## 第一性原理

请使用第一性原理思考。不能默认用户非常清楚自己想要什么以及如何实现。应从真实目标和问题出发；如果动机、目标或关键语义不明确，先与用户讨论。

## 方案规范

- 修改或重构必须解决根本问题，不新增掩盖架构问题的兼容层或双轨实现。
- 在完整满足需求和架构约束的前提下选择最短实现路径，避免过度设计。
- 先搜索并理解现有调用链，再决定修改位置；不要仅根据文件名猜测职责。
- 保留工作区中与当前任务无关的修改，不擅自重置、覆盖或暂存用户的改动。

## 项目概览

BuildingMomo 是基于 Vue 3、TypeScript、Pinia、Three.js/TresJS 的无限暖暖家园方案编辑器，另有云协同后端和 Windows 桌面外壳。

## 常用命令

- `pnpm dev`：启动前端开发服务器。
- `pnpm exec vue-tsc -b`：TypeScript 类型检查。
- `pnpm run build`：前端构建并生成英文入口；`VITE_ENABLE_SECURE_MODE=true` 时自动清理 SEO。
- `pnpm run fetch-data`：更新 `public/assets` 下的游戏数据和图标。
- `pnpm test`：运行 Vitest 测试。
- 云端开发与桌面构建命令见 `package.json`。

注意：

- 使用 Node.js 24 和 pnpm；安装须应用 `pnpm-workspace.yaml` 中的 TresJS patch，不直接修改 `node_modules`。
- 测试位于 `tests/`，使用独立 Vitest 配置，不加载 PWA 插件。
- 格式化由 Husky 的 pre-commit `lint-staged` 统一执行。不要主动运行 Prettier 或制造与任务无关的格式化 diff。
- 不主动执行构建和全量测试：`pnpm run build`、`build:cpp`、`pnpm exec vue-tsc -b`、无参数 `pnpm test` 只有在用户明确要求时才运行。
- 针对当前修改的定向测试不受此限制：`pnpm test tests/<相关文件或目录>` 可直接运行。

## 不可破坏的核心约束

### 场景、选择与历史事务

- 修改家具必须生成新的顶层 `AppItem` 引用；修改 `extra`、`Scale`、`ColorMap`、`TempInfo.points` 等嵌套数据时，被修改的层级也必须生成新引用。
- 未变化的 item 保留原引用；修改 `groupOrigins` 必须生成新 Map。`editorTransactions.ts` 依靠引用比较识别差异。
- 正式编辑通过 `useEditorHistory().recordTransaction()` 记录；纯选择变化使用选择历史入口，预览不得污染正式数据或历史。
- 事务同时服务撤销、增量渲染和云同步；场景或选择变化后，使用 `editorStore` 现有更新入口，不绕过通知链路。
- 云方案撤销/重做也通过事务同步；远端更新不得重新记作本地编辑或再次上行。修改事务结构或重放语义时联查前后端。
- 撤销/重做不得回退 InstanceID 和 GroupID 分配器。
- 显隐和锁定不改变完整方案数据；选择、组扩展和编辑操作应遵守同一限制。撤销/重做仍保持全局历史顺序，不自动显示或解锁家具。

### 坐标空间

项目同时使用数据空间、Three.js 世界空间和 UI 视觉空间。不要在业务组件中自行复制转换公式。

- 数据位置与世界位置互转均对 Y 取反，使用 `matrixTransform.dataPositionToWorld()` 和 `worldPositionToData()`。
- 数据旋转与视觉旋转使用 `matrixTransform.dataRotationToVisual()` 和 `visualRotationToData()`。
- 工作坐标系角度属于视觉空间；优先使用 `uiStore` 的 `dataToWorking()`、`workingToData()`、`workingDeltaToData()` 和 `getEffectiveCoordinateRotation()`。
- 构建工作坐标系四元数时统一使用 `ZYX` 欧拉顺序，并对视觉 Z 角取反。
- 如需修改坐标语义，必须同时检查 `matrixTransform.ts`、`coordinateTransform.ts`、`rotationTransform.ts`、Gizmo、侧栏输入和渲染矩阵。

### 缩放轴语义

UI、编辑操作 API 和高级粘贴统一使用视觉 `x/y/z`：

- 视觉 X → 存档 `Scale.Y`
- 视觉 Y → 存档 `Scale.X`
- 视觉 Z → 存档 `Scale.Z`

编辑写入的轴映射集中在 `selectionScaleTransform.ts`，调用方不得提前交换 X/Y 或另写缩放算法。显示读取与渲染矩阵遵循相同对应关系，不重复转换。这不适用于位置坐标。

缩放范围由调用方提供；相对缩放对所有选中家具取共同合法倍率。关闭限制检测时，仅 Gizmo 使用绝对 Scale `0.01` 下限，Input 不继承该交互限制。不要把调用方策略写入共享数学。

### 选择变换架构

- Gizmo、Input 和高级粘贴复用 `selectionTransform.ts`、`selectionScaleTransform.ts`、`rotationTransform.ts`，不另写近似算法。组合相对变换固定为 `Scale → Rotate → Translate`。
- `useEditorManipulation.ts` 负责选择、Pivot、限制策略、历史事务和场景更新。绝对设置与相对变换使用独立入口，不恢复 `{ mode, position?, rotation?, scale? }` 式通用入口。
- 相对旋转和相对缩放的 Pivot：自定义 Pivot → 完整选中组合时的组合原点 → 选中家具轴点包围盒中心。
- 绝对位置不使用自定义 Pivot：完整组合使用组合原点，否则使用轴点包围盒中心。该中心是位置点范围的 `(min + max) / 2`，不是模型中心或位置平均值。

### 渲染与交互

- `ThreeEditor.vue` 组装视口，复杂行为放入 composable；实例化渲染由 `renderer/` 管理。拾取和区域候选复用 interaction adapter；显示模式变更须兼顾矩阵、选择、拾取、高亮和轮廓。
- `useFurnitureRender.ts` 管理 `@nuan5-pro/render` 共享上下文，业务消费者不得自行释放库拥有的资源。普通编辑复用增量更新，不销毁重建整场景。
- 切换方案、可见范围、资源档位或销毁上下文后，过期异步任务不得发布结果；任务只能结束自己拥有的加载会话。
- 直接修改 Three.js 对象后调用 `invalidateScene()`；影响阴影时才请求阴影更新。
- Gizmo 拖拽用实例矩阵或专用 renderer 预览，结束时以不可变数据和单笔事务提交，提交结果与最终预览一致。
- 显示补偿复用 `scaleRenderCompensation.ts`，不得写回原始存档坐标；飞花道点位转换与不可变更新复用 `slidePath.ts`。
- 几何边界计算优先复用 `collision.ts` 的 OBB 工具；相机构图复用 `spatialBounds.ts` 的 AABB 与降级策略，不与变换 Pivot 混用。

### Worker、持久化与文件操作

- `editorStore` 是编辑会话状态中心，自动保存和验证由 Workspace Worker 协作；数据结构、限制或恢复变更须联查快照、Worker 类型、恢复与验证逻辑。
- 文件操作从 `useFileOperations.ts` 进入，不在 UI 中复制流程。游戏格式兼容解析与序列化集中在 `gameDataFormat.ts`，保留未知 extra 字段，染色按既定规则规范化。
- 家具规则由 `gameDataStore` 提供；编辑、Worker 验证和导出统一复用 `scaleLimits.ts` 的 float32 缩放合法性判断，不自行加 epsilon 或四舍五入。导出前验证实际数据，不依赖防抖中的旧结果。
- 工作台恢复、磁盘备份和撤销历史不互相替代，持久化复用现有入口。磁盘方案历史不写空方案或云方案；后台备份只查询权限，不弹权限申请。

## 架构导航

- 应用与状态：`src/App.vue`、`src/stores/`、`src/composables/app/`
- 领域内核（纯逻辑，禁止反向依赖 `stores/` 或 `composables/`）：
  - `src/lib/transform/`（坐标、矩阵、旋转、缩放、显示补偿）
  - `src/lib/geometry/`（碰撞、边界、对齐、吸附、飞花道、屏幕几何）
  - `src/lib/scheme/`（存档格式、分类树、事务、历史、剪贴板、染色校验）
  - `src/lib/viewport/`（相机数学、裁剪面、相机构图包围盒、渲染档位）
  - `src/lib/environment/`（家园昼夜/天空/大气数据与计算）
  - `src/lib/persistence/`（IndexedDB 与句柄存储）
  - `src/lib/sceneAnalysis/`、`src/lib/ai/`（场景分析与 AI 执行引擎，各自另有 `README.md`）
- 视图组件（`src/components/`，根目录无散落业务组件）：
  - `layout/`（应用外壳：`EditorLayout`、`Toolbar`、`StatusBar`、`WelcomeScreen`）
  - `viewport/`（3D 视口与 HUD：`ThreeEditor`、`ThreeEditorOverlays`、`LogDepthGrid`、`CanvasToolbar`、`LoadingProgress`、`FpsMonitor`、`DebugPanel`）
  - `panels/`（画布浮层业务面板：`FurnitureLibrary`、`DyePanel`、`GroupPanel*`、`GroupMetadataImportDialog`、`GroupMergeDialog`）
  - `sidebar/`（右侧边栏视图与选区/变换子节，含 `Transform*` 与 `SlidePathPointEditor`）
  - `workspace/`（存档、云协同与方案导入/设置浮层及弹窗）
  - `dialogs/`（全局设置、坐标系、高级粘贴、提示与横屏引导弹窗）
  - `ai/`、`docs/`、`icons/`、`ui/`（AI 助手、内嵌文档、SVG 图标与 shadcn-vue 基础原语）
- 编辑命令与面板：`src/composables/editor/`（纯编辑事务命令）、`src/composables/panels/`（组面板/变换面板/浮层 ViewModel）
- 视口、环境与渲染：
  - `src/components/viewport/ThreeEditor.vue`、`src/composables/viewport/`（相机、输入路由、选区、截图、`gizmo/`）
  - `src/composables/environment/`（家园天空、地形、光照、背景）
  - `src/composables/renderer/`（实例化家具与飞花道渲染引擎、模型与图标资源管理；共享家具入口为 `src/composables/renderer/useFurnitureRender.ts`）
- 文件、持久化与云协同：
  - `src/composables/fileOps/`（导入导出、监听、存档、磁盘历史；主入口为 `src/composables/fileOps/useFileOperations.ts`）
  - `src/composables/workspace/`（`useWorkspaceWorker.ts`、`useCloudSchemeSync.ts`）
  - `src/workers/workspace.worker.ts`、`server/internal/`（Go 云协同与 SQLite）、`server/pages/functions/`（海外鉴权与转发）
- AI 宿主：`src/composables/ai/`、`src/workers/aiScript.worker.ts`
- 桌面桥接：`src/stores/desktopStore.ts`、`src/types/desktop.ts`、`desktop/src/desktop_bridge.cpp`；协议变更须检查两端
- 类型与文案：`src/types/`、`src/locales/zh.ts`、`src/locales/en.ts`

## 修改后的验证

- 按风险验证，不以测试数量或覆盖率为目标。
- 普通 UI、文案、样式和轻量交互默认不新增测试；人工检查关键行为，并运行 `git diff --check`。
- 核心契约变更（事务、存档格式、坐标/缩放、渲染生命周期、Worker 验证等）必须运行相关定向测试；缺少关键覆盖时，只补最小必要用例。
- 优先复用已有测试，避免为简单改动搭建模拟环境或测试基础设施。
- 不主动运行全量测试、类型检查或完整构建。
- 无法完成的关键验证，交付时简要说明。
