# 家具视觉标签离线生成与增量维护指南

本文档面向开发者与 AI 助手：当游戏更新了新家具、或需要调整标签词表时，按本指南执行即可完成「一键多视角出图 → 批量直连视觉 API 打标 → 词频统计归并 → 编译发布索引」全流程。

## 核心设计

1. **提示词单一事实源**：`scripts/furniture-tags/PROMPT.md` 与 `scripts/furniture-tags/taxonomy.json` 是唯一标注规范；`tag.mjs` 运行时直接读取二者组装系统提示词，代码内不另维护重复提示词。
2. **原始输出与发布索引分家**：
   - `scripts/furniture-tags/raw/*.json`：原始打标结果缓存（`tag.mjs` 默认增量写入 `api-tags.json`，不放进 `public/` 以免构建发布到公网）。
   - `scripts/furniture-tags/taxonomy.json`：推荐种子词表（`seedTags`）、同义词归并/复合词拆分表（`aliases`）、剔除词（`drop`）与最低词频阈值（`minCount`）。
   - `public/assets/data/furniture-tags.json`：由 `build.mjs` 本地确定性编译生成的运行时紧凑索引，与 `building-momo-furniture.json`、`home-buildable-area.json` 位于同一数据目录，前端启动时由 `gameDataStore` 并行 `fetch` 加载。**调整归并/裁剪规则不需要重新调 API。**
3. **两类极简标签**：
   - `tags`：缩略图及整体外观可见的视觉特征短词。
   - `hiddenFaces`：稀疏字段，仅记录缩略图无法预见、存在显著差异且完整规整的隐藏面，键名固定为默认摆放（`rotation = 0,0,0`）下的世界方向：`bottom`（`-Z`）、`top`（`+Z`）、`+X`、`-X`、`+Y`、`-Y`，直接对应编辑器 `api.render` 相机方向。
4. **自动跳过组合预制**：只处理 `building-momo-furniture.json` 中的单件且具备 3D 模型的家具。

## 文件导航

| 路径                                                | 作用                                                                     | 是否入库             |
| --------------------------------------------------- | ------------------------------------------------------------------------ | -------------------- |
| `scripts/furniture-tags/studio.html` / `studio.mjs` | 仅在 `vite dev` 下运行的单件多视角拼图渲染页（复用 `@nuan5-pro/render`） | 是                   |
| `scripts/furniture-tags/render.mjs`                 | 一键批量出图 CLI（CDP 驱动本机 Edge/Chrome + Vite dev）                  | 是                   |
| `scripts/furniture-tags/tag.mjs`                    | 一键批量增量直连 OpenAI 兼容视觉 API 打标 CLI                            | 是                   |
| `scripts/furniture-tags/build.mjs`                  | 词频统计报告、待标注清单导出与最终索引编译 CLI                           | 是                   |
| `scripts/furniture-tags/PROMPT.md`                  | 视觉标注原则与输出格式（`tag.mjs` 直接读取）                             | 是                   |
| `scripts/furniture-tags/README.md`                  | 本离线流水线使用与维护文档                                               | 是                   |
| `scripts/furniture-tags/taxonomy.json`              | 种子词表、同义词归并/复合词拆分表与裁剪规则                              | 是                   |
| `scripts/furniture-tags/raw/*.json`                 | 原始打标结果缓存（不发布到 `public/`）                                   | 是                   |
| `temp/furniture-tags/views/<gameId>.webp`           | 渲染出的 `1536×824` 4×2 多视角拼图缓存                                   | 否（`temp/` 已忽略） |
| `public/assets/data/furniture-tags.json`            | 最终发布的运行时标签索引（`.gitignore` 单独放行）                        | 是                   |

## 处理新家具标准流程

### 第 1 步：更新游戏数据

```bash
pnpm run fetch-data
```

### 第 2 步：一键渲染新增家具的多视角拼图

```bash
node scripts/furniture-tags/render.mjs --missing
```

- `--missing`（默认）只渲染 `temp/furniture-tags/views/` 中尚不存在的单件家具；使用 WebGPU 离屏管线（`renderOffscreenFrame`），按每批 16 件并行预加载模型与缩略图，批末释放离屏资源与未用显存；单批或单件超时/异常会自动重启浏览器会话恢复，不会整批卡死。
- 若本机已运行 `pnpm dev`，可传 `--url http://127.0.0.1:5173` 复用。
- 常用参数：`--pilot`（24 件代表样本）、`--ids 1170001384,...`、`--all`、`--limit 20`、`--headed`。

### 第 3 步：一键批量调用视觉 API 打标

在 `.env.local` 或当前终端环境变量中配置 OpenAI 兼容中转站参数：

```bash
FURNITURE_TAG_API_BASE_URL=https://你的中转站/v1
FURNITURE_TAG_API_KEY=sk-...
FURNITURE_TAG_MODEL=gpt-6.3-astra
FURNITURE_TAG_REASONING_EFFORT=medium
# 若切换为非思考模型，可额外配：
# FURNITURE_TAG_REASONING_EFFORT=none
# FURNITURE_TAG_TEMPERATURE=0
```

运行增量打标（默认每批 `4` 张图、并发 `4`、思考等级 `medium`，自动跳过 `scripts/furniture-tags/raw/*.json` 中已打标的家具，每批完成立即落盘，漏号自动补重试）：

```bash
# 全量 / 增量跑所有缺失条目
node scripts/furniture-tags/tag.mjs --missing --batch-size 4 --concurrency 4

# 仅跑 24 件试跑样本（加 --force 可覆盖已有记录）
node scripts/furniture-tags/tag.mjs --pilot --batch-size 4 --concurrency 4 --force

# 预览组装后的提示词和批次计划（不发起 API 请求）
node scripts/furniture-tags/tag.mjs --pilot --force --dry-run
```

> 备选：如果不想走 API，也可以用 `node scripts/furniture-tags/build.mjs --pending --batch-size 25 --out-dir temp/furniture-tags/batches` 导出待打标 JSON 清单，直接交给本地 AI 客户端按 `scripts/furniture-tags/PROMPT.md` 逐张看原图打标并写入 `scripts/furniture-tags/raw/<batch>.json`。

### 第 4 步：词频统计、归并长尾并生成最终索引

```bash
node scripts/furniture-tags/build.mjs
```

1. 查看输出的词频表与 `Unlisted / New Tags to Review`：
   - 近义词加入 `taxonomy.json` 的 `aliases`（如 `"红色软包": "软包"`）；
   - 有价值的高频新词加入 `seedTags`（如 `"圆形"`、`"椭圆"`）；
   - 噪音词加入 `drop` 或调高 `minCount`。
2. 抽查 `hiddenFaces Hits` 确认隐藏面质量。
3. 改完 `taxonomy.json` 后再次运行 `node scripts/furniture-tags/build.mjs` 即可即时重新编译 `public/assets/data/furniture-tags.json`。
