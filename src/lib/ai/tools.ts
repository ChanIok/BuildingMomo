import type { ToolSet } from 'ai'
import { executeInput } from './toolInputs'
import { runScript, type ScriptExecutor } from './scriptClient'
import { serializeData, type HostCall } from './scriptRuntime'
import { scenarioGuides } from './guides'
import type { ConversationRepository } from './repository'
import {
  AiError,
  assertNotAborted,
  type ConversationRecords,
  type EditorHost,
  type ImageAttachment,
  type ItemReference,
  type JsonValue,
  type ScriptItem,
  type ToolRecord,
} from './types'
import { readObject, readString, readVector } from '@/lib/sceneAnalysis/validation'
import type { AnalysisCamera, ImageLayout } from '@/lib/sceneAnalysis/images'

const defaultScenePanelSize = 768
const maxScenePanelSize = 1024

// Sent with the tool declaration on every request; no opening help round trip.
const executionHelp = `执行支持 await 的 JavaScript 函数体；除 api.math 外，所有 API 方法均需 await。
vars 是会话持久化普通对象，仅支持有限数值 JSON 数据与家具对象（禁止 undefined、函数、Map/Set 或循环引用）；执行且保存成功后生效，失败保留旧值，删除用 delete vars.name。局部变量仅用于本次执行。
完整数据留在 vars 中供代码筛选与计算；仅 console.log/return 的内容进入上下文，图片回执与编辑结果由宿主自动附上。

## 通用约定
- 坐标与字段：Vector3 = {x,y,z}；position/bounds 为世界厘米、Z 向上；rotation 为视觉角度（度）；scale 为视觉 x/y/z；colors 为 {区域号:色盘编号}（未染色为 {}，写 0 或 {} 恢复默认色）。
- Furniture = {ref,instanceId,gameId,name,groupId,position,rotation,scale,colors,bounds:{min,max,source:'model-aabb'|'furniture-box'|'slide-path'}|null,load,localLoad}；load 为该家具首件总负载（同种重复件单件为 Math.ceil(load/2)），localLoad 为局部区块负载（重复不折半）。
- position 是家具轴点（未必在几何中心或底面），精确占空以 bounds 为准；bounds 为保守 AABB，接近不证明接触；ref 由宿主管理，须传读取到的家具对象或保留原 ref。
- 方案目标：省略 schemeId 时使用本轮固定的默认方案（createScheme/switchScheme 不改变默认方案，操作新方案须显式传其 id）；api.camera() 与 kind:'viewport' 面板始终读取当前打开的 3D 视口。

## 读取与方案
api.schemes() → [{id,name,active,source,itemCount}]，列出已加载方案。
api.createScheme(name?,options?) → 新建本地空方案，默认切为前台激活标签；传 {activate:false} 可在后台静默创建不打断用户当前视口。
api.switchScheme(schemeId) → 将前台激活标签切到指定已加载方案（仅 viewport 截屏要求前台视口，scene 渲染支持任意后台方案）。
api.items(schemeId?) → 可见、未锁定家具的完整数组。
api.selection(schemeId?) → 当前选区家具数组，空选区返回 []。
api.structure(schemeId?) → {groups:[{...,originInstanceId}],collections}，现有分组（含组原点）与分类树（含空分类），通过 groupId 对应家具。
api.refresh(items) → 按原成员及顺序重读当前数据；成员缺失、隐藏或锁定时整次报错。
api.camera() → 纯数据读取当前 3D 视口相机 {projection,position,forward,azimuth,elevation,fov?,viewMatrix,projectionMatrix}（无 3D 视口时返回 null）；不截图、不占图片预算。
api.categories() → 背包家具分类树 [{id,name,parentId,itemCount}]（含子分类累计数量）。
api.catalog({query?,categoryId?,gameIds?,offset?,limit?}) → 宿主端按关键词、分类（自动包含子分类）或精确 gameId 筛选；至少传三者之一，单次上限 100 条（超限时显式传 offset/limit 分页）。返回 {gameId,name,categoryId,sizeCm,scaleRange,rotationAllowed,colors,load,localLoad,combination,combinationColorPresets?}；sizeCm 为 [长,宽,高]（cm），scaleRange 约束视觉 x/y/z 各轴，colors 为 {区域号:可选色盘编号数组} 或 null，组合预制（combination:true）的 load/localLoad 为其独立展开后的参考总值（实际增量取决于场景已有同种家具）。
api.buildArea() → 世界空间可建造区域 {loaded,coordinateSystem,zRange,maxGroupSize,bounds,polygons}。
api.validate(schemeIdOrOptions?,options?) → 实时校验越界、缩放、染色、重复家具，以及可选的旋转轴限制（checkRotation）与单组 50 件上限（checkGroupSize）。可传 schemeId、{schemeId?,checkRotation?,checkGroupSize?} 或 (schemeId,{checkRotation?,checkGroupSize?})；后两项默认随编辑器限制开关，也可显式覆盖。
api.load(target?,options?) → 计算总负载与分层 5×5 局部负载，可传 ()、schemeId、(schemeId,options)、(items,options?) 或 ({schemeId?,items?,mode?,abilityLevel?,topCells?,topSpecies?})：
  - 分析整套方案时计入全部家具（含隐藏/锁定组，与游戏保存校验一致）；items 也支持场景 Furniture[] 或候选 [{gameId,position?,count?}]（组合 gameId 自动按成员展开测算）。
  - 公式：总负载按同 gameId 首件 load + (count-1)*Math.ceil(load/2) 累加，家园岛上限按建造等级 abilityLevel(1..10，默认10) 为 300k/350k/350k/400k/400k/450k/450k/500k/500k/500k，大世界(mode:'world')上限 100k；家园岛局部负载按 40×40 10m 区块与 4 个高度带（band 1..4: -3500~800 / 800~2000 / 2000~4000 / >=4000 cm），每格 areaLoad 为同层 5×5（50×50m）邻域 localLoad 之和（上限 3000，>=2700 预警）。
  - 返回 {mode,scope,abilityLevel,totalFurniture,hiddenOrLockedFurniture,uniqueSpecies,totalLoad,maxTotalLoad,totalPercent,totalOverLimit,overLimit,local:{limit,warningThreshold,occupiedCells,peakAreaLoad,peakCell,overLimitCellCount,nearLimitCellCount,overLimit,bands,hotCells}|null,topSpecies}；hotCells 含世界空间 worldBounds 与 5×5 windowWorldBounds。

## 渲染（唯一出图入口）
api.render(panels,layout?) → {imageId,width,height,details:{panels,...}}，生成并附上一张合图。panels 为非空数组，支持渲染前台或任意后台方案（可跨方案拼图）：
- scene（默认）：{items?,schemeId?,label,focus?,camera?,width?,height?,color?,labels?,lights?,shadows?,ao?,lightingMode?,todMinute?,moundGrass?,background?}。items（家具数组）或 schemeId（渲染整套方案全部可见家具）至少传其一；focus 为取景子集；labels=true 标出 InstanceID；默认 ${defaultScenePanelSize}px、长边上限 ${maxScenePanelSize}px。camera={azimuth?,elevation?,fov?,distance?,target?}：azimuth 0=相机在 +X 朝内看、90=在 +Y 朝内看，elevation>0 为俯视，默认 45°/25°/45° 自动取景。光影选项默认关闭 lights/shadows/ao、moundGrass=true、background='#edf0f4'；详见 api.help("render")。
- atlas：{items|gameIds,label,kind:'atlas',layout?}。items（场景家具）与 gameIds（目录候选，无需先摆放或打开方案）二选一；不接受 width/height/labels/camera；默认 4 列、240×232 单元格。
- viewport：{label,kind:'viewport'}。捕获用户当前带地形/天空/阴影的 3D 实景画布，仅接受 label 与 kind；可与 scene/atlas 面板拼在同一张合图。
layout={columns?,cellWidth?,cellHeight?}（面板内仅用于 atlas；外层省略时自动紧凑排版不裁切，显式指定时外层 cellHeight 须大于 32）。

## 编辑与回查
每次写入都是一笔可撤销的正式事务，直接生效；任何写入都会使旧家具引用过期（stale），同一脚本连续写入须先 api.refresh(items) 或改用 place/duplicate 返回的新数组。脚本后续失败不会回滚已完成写入，结果不明时先用 api.history() 回查。写入允许任意家具自由 XYZ 旋转、不拦截地图边界，缩放硬上下限随编辑器限制开关生效；建完用 api.validate() 自检。
api.edit(items) → 写回修改后的 position/rotation/scale/colors/gameId/groupId；可直接修改读取到的家具对象或传 {ref, ...要改的字段}，省略的字段保持原状。
api.place(items,schemeId?) → [{gameId,position,rotation?,scale?,groupId?,colors?,colorPresetId?}]，新增家具并返回新家具数组。目录组合预设（combination:true）会自动展开为同组子家具：摆放时仅接受默认旋转/缩放与整组配色 colorPresetId（不可传 colors，省略时自动套用预设 0），如需旋转/缩放或单件改色请在展开后对返回的子家具操作。
api.remove(items) → 删除给定家具数组。
api.translate(items,{delta}) / api.rotate(items,{delta,pivot}) / api.scale(items,{factors,pivot}) → 组合平移 / 围绕世界坐标 pivot 旋转 / 缩放。
api.duplicate(items,{offsets}) → 按多个世界坐标偏移复制家具（保留分组与组原点），返回按 offset 分组的新家具数组。
api.organize(groups,collections=[]) → 重新编组并可选新建分类。groups:[{name,items,collectionId?,order?,origin?}]；collections:[{id,name,parentId:string|null,order?}]。collections 仅放新建分类（id 自拟局部名且须被新组引用），已有分类直接引用原 id；origin 可选，须为该组 items 中一件家具，用于指定预制组原点；成员不可重复分配，未提及家具保持原状。
api.history({id?,offset?,limit?}) → 无 id 列执行目录；有 id 按字符 offset/limit（默认 0/10000）分段读完整记录 JSON。
api.showImage(imageId) → 重新附上本会话的历史原图。
api.help(topic) → 读取按需任务指南，如 api.help("render") 或 api.help("guide:organization")。

## 数学与统计（api.math.*，同步无需 await）
api.math.groupBy<T>(values,keyFn) → Record<string,T[]>，按 keyFn 返回值分组。
api.math.distribution(values,precision=1) → {value,count}[]，按步长归类并升序计数。
api.math.dominantFrame(items) → {yaw,origin,support}，估计非空家具集合的平面主轴（0≤yaw<90，origin 为平面包围盒中心、z=0）。
api.math.toFrame(pos,frame) / api.math.fromFrame(pos,frame) → 世界坐标与主轴局部坐标互转。
api.math.gap(boundsA,boundsB) → 保守 AABB 最短距离（cm，任一为 null 返回 null，0 表示接触或重叠）。
api.math.inBuildArea(point:{x,y,z?},buildArea) → 判断世界坐标点是否在 api.buildArea() 区域内。
api.math.speciesLoad(unitLoad,count=1) → 同种家具 count 件总负载（首件 unitLoad，重复件 Math.ceil(unitLoad/2)）。
api.math.homeLoadCell(point:{x,y,z?}) → 世界坐标点所属负载区块 {key,x,y,band,inGrid,zRangeCm,worldBounds,windowWorldBounds}（自动换算世界/存档 Y 轴；可用 c.band===hot.band && Math.abs(c.x-hot.x)<=2 && Math.abs(c.y-hot.y)<=2 筛出任一热点格 5×5 邻域内的贡献家具）。
api.math.inViewport(items,camera,{margin?}?) → {item,screen:{x,y},distance}[]，按 api.camera() 视锥筛选视野内家具（screen.x 0左→1右、y 0上→1下，按 distance 升序）。

## 常用工作流与示例
- 定位修改：目标已被选中、在命名组中或按名称/方位描述时，单轮读 selection()/structure()/items() 筛候选并按需带 labels:true 渲染；仅在用户指着眼前画布时用 api.camera()+inViewport() 筛前景再出图；目标唯一明确时可直接改后验收。
- 选材与试色：先 categories → catalog → atlas(gameIds) 看缩略图初筛；需确认 3D 形态、朝向或具体染色效果时，在空旷处临时 place（试色可按单个区域排开不同色盘）→ render 看图 → remove 清理。
批量合图：
const panels=vars.batches.flatMap(batch=>batch.views.map(view=>({items:batch.items,label:batch.name+" · "+view.name,camera:view.camera})));
await api.render(panels);
用户指着眼前画面修改时，单轮拿相机筛前景并直接出带标注的多视角图：
const cam=await api.camera();
vars.cand=(cam?api.math.inViewport(await api.items(),cam):[]).slice(0,24).map(v=>v.item);
if(cam&&vars.cand.length) await api.render([{items:vars.cand,label:"当前视角标注",labels:true,camera:{azimuth:cam.azimuth,elevation:cam.elevation}},{items:vars.cand,label:"俯视",camera:{azimuth:cam.azimuth,elevation:75}}]);`

const renderHelpGuide = `# api.render 场景离屏渲染选项指南

\`kind: "scene"\` 支持前台与任意后台已加载方案（无需切换用户当前视口），支持一次调用混合多个方案面板对比。

## 渲染目标
- \`items\`: 传入 \`api.items()\` / \`api.selection()\` / 筛选后的家具数组，仅渲染该子集。
- \`schemeId\`: 省略 \`items\` 时，直接渲染该方案全部可见可编辑家具（无需传递数千个引用）。
- \`focus\`: 仅用于自动取景的家具子集，其余家具仍完整显示在画面中。

## 光影与背景控制（均为可选，仅 \`kind: "scene"\`）
- \`lightingMode\`: \`"studio"\`（中性影棚光，清晰查验几何与配色）或 \`"home"\`（家园 TOD 真实光影）；省略时若提供 \`todMinute\` 或 \`background: "sky"\` 则自动使用 \`"home"\`，否则使用 \`"studio"\`。
- \`todMinute\`: \`0..1440\` 分钟（例如日出 360、正午 720、日落 1230、午夜 0），用于 \`"home"\` 光照时间。
- \`lights\`: \`boolean\`（默认 \`false\`），设为 \`true\` 开启家具自带局域点光/聚光（夜景灯光查验推荐搭配 \`todMinute: 1230\` 或 \`0\`）。
- \`shadows\`: \`boolean\`（默认 \`false\`），设为 \`true\` 开启主光方向阴影贴图。
- \`ao\`: \`boolean\`（默认 \`false\`），设为 \`true\` 开启 GTAO / 接触阴影。
- \`moundGrass\`: \`boolean\`（默认 \`true\`），渲染地形类家具自带的草堆/花丛（离屏渲染始终跳过家园岛地形、码头与大草坪）。
- \`background\`: \`"#rrggbb"\` 纯色背景（默认 \`"#edf0f4"\`）或 \`"sky"\`（在 \`"home"\` 模式下使用家园天空大气背景）。

## 示例
\`\`\`js
// 后台整套方案夜景灯光预览（不切前台标签）
await api.render([{
  schemeId: vars.bgSchemeId,
  label: "夜景灯光",
  lightingMode: "home",
  todMinute: 1260,
  lights: true,
  shadows: true,
  background: "sky",
}])
\`\`\``

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

export const workbenchTools = {
  execute_js: {
    description: executionHelp,
    inputSchema: executeInput,
  },
} satisfies ToolSet

function readLayout(value: unknown, board = false): ImageLayout | undefined {
  if (value === undefined) return undefined
  const layout = readObject(value, ['columns', 'cellWidth', 'cellHeight'])
  for (const [key, n] of Object.entries(layout))
    if (!Number.isSafeInteger(n) || (n as number) <= (board && key === 'cellHeight' ? 32 : 0))
      throw new AiError(
        'invalid_input',
        `${board ? 'board' : 'atlas'} layout.${key} must be an integer greater than ${board && key === 'cellHeight' ? 32 : 0}`
      )
  return layout as ImageLayout
}

export function describeVariables(records: ConversationRecords) {
  return Object.fromEntries(
    Object.entries(records.variables.values).map(([name, value]) => [
      name,
      Array.isArray(value)
        ? { type: 'array', length: value.length }
        : value === null
          ? { type: 'null' }
          : { type: typeof value },
    ])
  )
}

export const TOOL_OUTPUT_BYTES = 50 * 1024
export function estimateText(text: string) {
  let units = 0
  for (const char of text) units += char.charCodeAt(0) > 127 ? 1 : 1 / 3
  return Math.ceil(units)
}
export function toolModelResult(tool: ToolRecord, maxBytes = TOOL_OUTPUT_BYTES) {
  const receipts = tool.assets.length ? { images: tool.assets } : {}
  const text = JSON.stringify({
    ...tool.result,
    recordId: tool.id,
    ...receipts,
    edits: tool.edits.map(publicEdit),
  })
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= maxBytes) return text
  return JSON.stringify({
    ok: tool.result?.ok,
    recordId: tool.id,
    truncated: true,
    preview: new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true }),
    totalBytes: bytes.length,
    ...receipts,
    edits: tool.edits.map(publicEdit),
    instruction:
      '输出已保存，用 api.history({id:recordId,offset,limit}) 分段读取；从已记录的编辑结果继续。',
  })
}
export function publicEdit(edit: ToolRecord['edits'][number]) {
  return {
    id: edit.id,
    schemeId: edit.schemeId,
    state: edit.state,
    ...(edit.result === undefined ? {} : { result: edit.result }),
  }
}

function summarizeEditInput(command: unknown): Record<string, unknown> {
  if (!command || typeof command !== 'object' || Array.isArray(command)) return {}
  const raw = command as Record<string, unknown>
  if (typeof raw.kind === 'string') {
    return {
      kind: raw.kind,
      ...(Array.isArray(raw.items) ? { count: raw.items.length } : {}),
      ...(Array.isArray(raw.itemIds) ? { count: raw.itemIds.length } : {}),
      ...(Array.isArray(raw.offsets) ? { copies: raw.offsets.length } : {}),
    }
  }
  return {
    kind: 'organize',
    groups: Array.isArray(raw.groups) ? raw.groups.length : 0,
    collections: Array.isArray(raw.collections) ? raw.collections.length : 0,
  }
}

const standardFurnitureFields = new Set([
  'ref',
  'instanceId',
  'gameId',
  'groupId',
  'name',
  'position',
  'rotation',
  'scale',
  'colors',
  'bounds',
  'load',
  'localLoad',
])

function collectReachableRefs(
  value: unknown,
  knownRefs: ReadonlyMap<number, ItemReference>,
  target: Set<number>
) {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && knownRefs.has(value)) target.add(value)
    return
  }
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const entry of value) collectReachableRefs(entry, knownRefs, target)
    return
  }
  const obj = value as Record<string, unknown>
  const ref = obj.ref
  const hasKnownRef = typeof ref === 'number' && Number.isSafeInteger(ref) && knownRefs.has(ref)
  if (hasKnownRef) target.add(ref)
  // Skip standard furniture scalar/geometry subfields, but still inspect custom nested properties.
  const isFurnitureLike = hasKnownRef && typeof obj.gameId === 'number'
  for (const [key, entry] of Object.entries(obj)) {
    if (isFurnitureLike && standardFurnitureFields.has(key)) continue
    collectReachableRefs(entry, knownRefs, target)
  }
}

export function createWorkbenchTools(
  records: ConversationRecords,
  repository: ConversationRepository,
  host: EditorHost,
  language: string,
  execute: ScriptExecutor = runScript,
  defaultSchemeId: string | null = host.context().schemeId
) {
  return {
    definitions: workbenchTools,
    async execute(tool: ToolRecord, signal: AbortSignal) {
      const variables = structuredClone(records.variables)
      const attachments: ImageAttachment[] = []
      const referenceKey = (r: ItemReference) => `${r.schemeId}:${r.internalId}:${r.revision}`
      const refById = new Map<number, ItemReference>()
      const referenceKeyToRef = new Map<string, number>()
      let maxRef = 0
      variables.references.forEach((raw, index) => {
        const ref =
          typeof raw.ref === 'number' && Number.isSafeInteger(raw.ref) && raw.ref >= 1
            ? raw.ref
            : index + 1
        const entry: ItemReference = raw.ref === ref ? raw : { ...raw, ref }
        refById.set(ref, entry)
        referenceKeyToRef.set(referenceKey(entry), ref)
        if (ref > maxRef) maxRef = ref
      })
      let nextRef = Math.max(
        typeof variables.nextRef === 'number' && Number.isSafeInteger(variables.nextRef)
          ? variables.nextRef
          : 1,
        maxRef + 1
      )
      const initialNextRef = nextRef
      const data = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value))
      let storageFailure: unknown
      const controller = new AbortController()
      const abort = () => controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) controller.abort()
      let accepting = true
      let tail = Promise.resolve()
      const references = (items: unknown): ItemReference[] => {
        if (!Array.isArray(items))
          throw new AiError('invalid_input', 'Expected a furniture array, e.g. vars.selected')
        const refs = items.map((item) => {
          const ref = item?.ref
          const resolved =
            typeof ref === 'number' && Number.isSafeInteger(ref) && ref >= 1
              ? refById.get(ref)
              : undefined
          if (!resolved)
            throw new AiError(
              'invalid_input',
              'Use furniture returned by api.items/selection/refresh, without rebuilding objects'
            )
          return resolved
        })
        if (new Set(refs.map((r) => `${r.schemeId}:${r.internalId}`)).size !== refs.length)
          throw new AiError('invalid_input', 'Furniture array contains duplicate members')
        return refs
      }
      const read = (schemeId: string, members?: string[]): ScriptItem[] => {
        const snapshot = host.snapshot(schemeId, members)
        const catalog = new Map(snapshot.furniture.map((f) => [f.gameId, f]))
        return snapshot.items.map(({ id, ...item }) => {
          const reference: ItemReference = { schemeId, internalId: id, revision: snapshot.id }
          const key = referenceKey(reference)
          let ref = referenceKeyToRef.get(key)
          if (ref === undefined) {
            ref = nextRef++
            const stored: ItemReference = { ...reference, ref }
            refById.set(ref, stored)
            referenceKeyToRef.set(key, ref)
          }
          const info = catalog.get(item.gameId)
          return {
            ...item,
            ref,
            name: (language === 'en' ? info?.nameEn : info?.nameZh) ?? null,
            load: info?.load ?? 0,
            localLoad: info?.localLoad ?? 0,
          }
        })
      }
      const oneScheme = (refs: ItemReference[]) => {
        const id = refs[0]?.schemeId
        if (!id || refs.some((r) => r.schemeId !== id))
          throw new AiError('invalid_input', 'Use a nonempty set from one scheme')
        return id
      }
      const checkRevision = (refs: ItemReference[], id: string) => {
        const version = host.revision(id)
        if (refs.some((r) => r.revision !== version))
          throw new AiError(
            'stale',
            'Furniture snapshot changed. Refresh the members and reconsider the grouping before editing.'
          )
        return version
      }
      /** 所有写入共用同一套 prepared/uncertain 门禁与逐次编辑回执。 */
      const commitEdit = async (schemeId: string, command: unknown, version: string) => {
        const acknowledged = new Set(records.messages.flatMap((m) => m.acknowledges ?? []))
        if (
          records.tools.some((t) =>
            t.edits.some(
              (e) => ['prepared', 'uncertain'].includes(e.state) && !acknowledged.has(e.id)
            )
          )
        )
          throw new AiError(
            'uncertain_edit',
            'Check and acknowledge the unresolved edit before editing again'
          )
        const edit: ToolRecord['edits'][number] = {
          id: `${tool.id}:edit:${tool.edits.length}`,
          schemeId,
          state: 'prepared',
          input: summarizeEditInput(command),
        }
        tool.edits.push(edit)
        try {
          records.conversation = await repository.save(records.conversation, [tool])
        } catch (error) {
          storageFailure = error
          edit.state = 'failed'
          throw error
        }
        let appliedEdit: ToolRecord['edits'][number]['outcome']
        try {
          assertNotAborted(controller.signal)
          const result = host.apply(schemeId, command, version)
          edit.result = result.data
          appliedEdit = result.edit
          if (result.edit && !records.conversation.external) {
            const {
              itemIds: _itemIds,
              itemIdGroups: _itemIdGroups,
              ...persistedOutcome
            } = result.edit
            edit.outcome = persistedOutcome
          }
          edit.state = result.ok ? 'succeeded' : 'failed'
        } catch (error) {
          edit.state = 'failed'
          edit.result = { error: error instanceof Error ? error.message : String(error) }
          records.conversation = await repository.save(records.conversation, [tool])
          throw error
        }
        try {
          records.conversation = await repository.save(records.conversation, [tool])
        } catch (error) {
          storageFailure = error
          edit.state = 'uncertain'
          throw error
        }
        return {
          receipt: data(publicEdit(edit)),
          itemIds: appliedEdit?.itemIds ?? [],
          itemIdGroups: appliedEdit?.itemIdGroups ?? [],
        }
      }
      const dispatch: HostCall = async (method, args) => {
        assertNotAborted(controller.signal)
        const schemeId = () =>
          readString(args[0] ?? defaultSchemeId, 'schemeId (no default scheme; call api.schemes())')
        if (method === 'schemes') return serializeData(host.schemes())
        if (method === 'createScheme') {
          if (args.length > 2)
            throw new AiError('invalid_input', 'createScheme accepts at most (name?, options?)')
          let name: string | undefined
          let rawOptions: unknown
          if (
            args.length === 1 &&
            args[0] !== undefined &&
            typeof args[0] === 'object' &&
            args[0] !== null
          ) {
            const spec = readObject(args[0], ['name', 'activate'])
            if (spec.name !== undefined) name = readString(spec.name, 'scheme name', 200)
            rawOptions = spec.activate !== undefined ? { activate: spec.activate } : undefined
          } else {
            name = args[0] === undefined ? undefined : readString(args[0], 'scheme name', 200)
            rawOptions = args[1]
          }
          const parsedOptions =
            rawOptions === undefined ? undefined : readObject(rawOptions, ['activate'])
          if (
            parsedOptions?.activate !== undefined &&
            typeof parsedOptions.activate !== 'boolean'
          ) {
            throw new AiError('invalid_input', 'createScheme activate must be boolean')
          }
          const created =
            parsedOptions?.activate !== undefined
              ? await host.createScheme(name, { activate: parsedOptions.activate as boolean })
              : await host.createScheme(name)
          assertNotAborted(controller.signal)
          return serializeData(created)
        }
        if (method === 'switchScheme') {
          const id = readString(args[0], 'schemeId')
          const switched = await host.switchScheme(id)
          assertNotAborted(controller.signal)
          return serializeData(switched)
        }
        if (method === 'help') {
          if (args[0] === 'render' || args[0] === 'guide:render') {
            return renderHelpGuide
          }
          const guide = scenarioGuides.find((g) => `guide:${g.id}` === args[0])
          if (!guide)
            throw new AiError(
              'invalid_input',
              'Choose a guide topic, e.g. api.help("render") or api.help("guide:organization"). Basic API usage is in the execute_js tool description.'
            )
          return guide.content
        }
        if (method === 'structure') return serializeData(host.structure(schemeId()))
        if (method === 'categories') {
          if (args.length)
            throw new AiError('invalid_input', 'categories does not accept arguments')
          return serializeData(
            host.categories().map((category) => ({
              id: category.id,
              name:
                (language === 'en'
                  ? (category.nameEn ?? category.nameZh)
                  : (category.nameZh ?? category.nameEn)) ?? null,
              parentId: category.parentId,
              itemCount: category.itemCount,
            }))
          )
        }
        if (method === 'camera') {
          if (args.length) throw new AiError('invalid_input', 'camera does not accept arguments')
          return serializeData(host.camera())
        }
        if (method === 'buildArea') {
          if (args.length) throw new AiError('invalid_input', 'buildArea does not accept arguments')
          return serializeData(host.buildArea())
        }
        if (method === 'validate') {
          if (args.length > 2)
            throw new AiError('invalid_input', 'validate accepts at most (schemeId, options)')
          let targetSchemeId: unknown = defaultSchemeId
          let rawOptions: unknown
          if (args.length === 1 && args[0] !== undefined && typeof args[0] === 'object') {
            rawOptions = args[0]
          } else {
            if (args[0] !== undefined) targetSchemeId = args[0]
            rawOptions = args[1]
          }
          const parsedOptions =
            rawOptions === undefined
              ? {}
              : readObject(rawOptions, ['schemeId', 'checkRotation', 'checkGroupSize'])
          if (parsedOptions.schemeId !== undefined) {
            if (args.length === 2 && args[0] !== undefined)
              throw new AiError(
                'invalid_input',
                'Pass schemeId either as the first argument or inside options, not both'
              )
            targetSchemeId = parsedOptions.schemeId
          }
          for (const key of ['checkRotation', 'checkGroupSize'] as const) {
            if (parsedOptions[key] !== undefined && typeof parsedOptions[key] !== 'boolean')
              throw new AiError('invalid_input', `validate ${key} must be boolean`)
          }
          const id = readString(targetSchemeId, 'schemeId (no default scheme; call api.schemes())')
          const options = {
            ...(parsedOptions.checkRotation !== undefined
              ? { checkRotation: parsedOptions.checkRotation as boolean }
              : {}),
            ...(parsedOptions.checkGroupSize !== undefined
              ? { checkGroupSize: parsedOptions.checkGroupSize as boolean }
              : {}),
          }
          return serializeData(host.validate(id, Object.keys(options).length ? options : undefined))
        }
        if (method === 'load') {
          if (args.length > 2)
            throw new AiError('invalid_input', 'load accepts at most (target, options)')
          const allowedCandidateKeys = [...standardFurnitureFields, 'count']
          const parseCandidates = (rawList: unknown) => {
            if (!Array.isArray(rawList))
              throw new AiError('invalid_input', 'load items must be an array')
            return rawList.map((value, index) => {
              try {
                const entry = readObject(value, allowedCandidateKeys)
                if (!Number.isSafeInteger(entry.gameId) || (entry.gameId as number) <= 0)
                  throw new AiError('invalid_input', 'gameId must be a positive integer')
                if (
                  entry.count !== undefined &&
                  (!Number.isSafeInteger(entry.count) || (entry.count as number) < 0)
                )
                  throw new AiError('invalid_input', 'count must be a nonnegative integer')
                return {
                  gameId: entry.gameId as number,
                  ...(entry.position !== undefined ? { position: readVector(entry.position) } : {}),
                  ...(entry.count !== undefined ? { count: entry.count as number } : {}),
                }
              } catch (error) {
                throw new AiError(
                  'invalid_input',
                  `items[${index}]: ${error instanceof Error ? error.message : String(error)}`
                )
              }
            })
          }
          let targetSchemeId: unknown
          let rawItems: unknown
          let rawOptions: unknown
          if (Array.isArray(args[0])) {
            rawItems = args[0]
            rawOptions = args[1]
          } else if (args[0] !== undefined && typeof args[0] === 'object' && args[0] !== null) {
            if (args.length > 1 && args[1] !== undefined)
              throw new AiError(
                'invalid_input',
                'Pass options as the single object argument or after (schemeId|items)'
              )
            rawOptions = args[0]
          } else {
            targetSchemeId = args[0]
            rawOptions = args[1]
          }
          const parsedOptions =
            rawOptions === undefined
              ? {}
              : readObject(rawOptions, [
                  'schemeId',
                  'items',
                  'mode',
                  'abilityLevel',
                  'topCells',
                  'topSpecies',
                ])
          if (parsedOptions.schemeId !== undefined) {
            if (targetSchemeId !== undefined)
              throw new AiError(
                'invalid_input',
                'Pass schemeId either as the first argument or inside options, not both'
              )
            targetSchemeId = parsedOptions.schemeId
          }
          if (parsedOptions.items !== undefined) {
            if (rawItems !== undefined)
              throw new AiError(
                'invalid_input',
                'Pass items either as the first argument or inside options, not both'
              )
            rawItems = parsedOptions.items
          }
          if (
            parsedOptions.mode !== undefined &&
            parsedOptions.mode !== 'island' &&
            parsedOptions.mode !== 'world'
          )
            throw new AiError('invalid_input', 'load mode must be "island" or "world"')
          if (
            parsedOptions.abilityLevel !== undefined &&
            (!Number.isSafeInteger(parsedOptions.abilityLevel) ||
              (parsedOptions.abilityLevel as number) < 1 ||
              (parsedOptions.abilityLevel as number) > 10)
          )
            throw new AiError('invalid_input', 'load abilityLevel must be an integer in 1..10')
          for (const key of ['topCells', 'topSpecies'] as const) {
            const n = parsedOptions[key]
            if (
              n !== undefined &&
              (!Number.isSafeInteger(n) || (n as number) < 0 || (n as number) > 100)
            )
              throw new AiError('invalid_input', `load ${key} must be an integer in 0..100`)
          }
          const items = rawItems === undefined ? undefined : parseCandidates(rawItems)
          let resolvedSchemeId: string | undefined
          if (targetSchemeId !== undefined) {
            resolvedSchemeId = readString(targetSchemeId, 'schemeId')
          } else if (items === undefined) {
            resolvedSchemeId = readString(
              defaultSchemeId,
              'schemeId (no default scheme; call api.schemes() or pass items)'
            )
          } else if (
            defaultSchemeId &&
            host.schemes().some((entry) => entry.id === defaultSchemeId)
          ) {
            resolvedSchemeId = defaultSchemeId
          }
          return serializeData(
            host.load(
              {
                ...(resolvedSchemeId !== undefined ? { schemeId: resolvedSchemeId } : {}),
                ...(items !== undefined ? { items } : {}),
                ...(parsedOptions.mode !== undefined
                  ? { mode: parsedOptions.mode as 'island' | 'world' }
                  : {}),
                ...(parsedOptions.abilityLevel !== undefined
                  ? { abilityLevel: parsedOptions.abilityLevel as number }
                  : {}),
                ...(parsedOptions.topCells !== undefined
                  ? { topCells: parsedOptions.topCells as number }
                  : {}),
                ...(parsedOptions.topSpecies !== undefined
                  ? { topSpecies: parsedOptions.topSpecies as number }
                  : {}),
              },
              language
            )
          )
        }
        if (method === 'items') return serializeData(read(schemeId()))
        if (method === 'selection') {
          const id = schemeId()
          return serializeData(read(id, host.selection(id)))
        }
        if (method === 'refresh') {
          const refs = references(args[0])
          if (!refs.length) return []
          const groups = new Map<string, ItemReference[]>()
          for (const ref of refs) {
            const group = groups.get(ref.schemeId) ?? []
            group.push(ref)
            groups.set(ref.schemeId, group)
          }
          const refreshed = new Map<string, ScriptItem>()
          for (const [id, group] of groups)
            for (const item of read(
              id,
              group.map((r) => r.internalId)
            )) {
              const ref = refById.get(item.ref)!
              refreshed.set(`${id}:${ref.internalId}`, item)
            }
          return serializeData(refs.map((r) => refreshed.get(`${r.schemeId}:${r.internalId}`)!))
        }
        if (method === 'render') {
          if (!Array.isArray(args[0]) || !args[0].length)
            throw new AiError(
              'invalid_input',
              'render expects a nonempty panels array, e.g. [{items:vars.selected,label:"Selection"}]'
            )
          const layout = readLayout(args[1], true)
          const referencedSchemes = new Set<string>()
          let knownGameIds: Set<number> | null = null
          const sceneOnlyKeys = [
            'schemeId',
            'focus',
            'camera',
            'width',
            'height',
            'color',
            'labels',
            'lights',
            'shadows',
            'ao',
            'lightingMode',
            'todMinute',
            'moundGrass',
            'background',
          ] as const
          // Validate the entire batch before rendering its first panel.
          const panels = args[0].map((value, index) => {
            try {
              const p = readObject(value, [
                'items',
                'gameIds',
                'label',
                'kind',
                'layout',
                ...sceneOnlyKeys,
              ])
              const label = readString(p.label, 'panel label')
              if (
                p.kind !== undefined &&
                p.kind !== 'scene' &&
                p.kind !== 'atlas' &&
                p.kind !== 'viewport'
              )
                throw new AiError('invalid_input', 'kind must be scene, atlas or viewport')
              const kind =
                p.kind === 'atlas'
                  ? ('atlas' as const)
                  : p.kind === 'viewport'
                    ? ('viewport' as const)
                    : ('scene' as const)
              if (
                kind === 'viewport' &&
                ['items', 'gameIds', 'layout', ...sceneOnlyKeys].some((key) => p[key] !== undefined)
              )
                throw new AiError('invalid_input', 'viewport only accepts label and kind')
              if (kind === 'viewport') return { label, kind }
              if (kind === 'atlas' && sceneOnlyKeys.some((key) => p[key] !== undefined))
                throw new AiError(
                  'invalid_input',
                  'atlas only accepts items/gameIds, label, kind and layout'
                )
              if (kind === 'scene' && p.gameIds !== undefined)
                throw new AiError(
                  'invalid_input',
                  'scene panels require items or schemeId, not gameIds'
                )
              if (kind === 'scene' && p.layout !== undefined)
                throw new AiError(
                  'invalid_input',
                  'scene does not accept panel.layout; pass the board layout as the second argument'
                )
              const atlasLayout = readLayout(p.layout)
              if (kind === 'atlas' && p.gameIds !== undefined) {
                if (p.items !== undefined)
                  throw new AiError(
                    'invalid_input',
                    'atlas accepts either items or gameIds, not both'
                  )
                if (
                  !Array.isArray(p.gameIds) ||
                  !p.gameIds.length ||
                  !p.gameIds.every((id) => Number.isSafeInteger(id) && (id as number) > 0)
                )
                  throw new AiError(
                    'invalid_input',
                    'gameIds must be a nonempty array of positive integers'
                  )
                knownGameIds ??= new Set(host.catalog().map((entry) => entry.gameId))
                const uniqueGameIds = [...new Set(p.gameIds as number[])]
                const unknown = uniqueGameIds.filter((id) => !knownGameIds!.has(id))
                if (unknown.length)
                  throw new AiError(
                    'invalid_input',
                    `Unknown catalog gameIds: ${unknown.slice(0, 10).join(', ')}`
                  )
                return {
                  label,
                  kind,
                  gameIds: uniqueGameIds,
                  layout: atlasLayout,
                }
              }

              let panelSchemeId: string
              let members: string[] | undefined
              if (p.items !== undefined) {
                const refs = references(p.items)
                panelSchemeId = oneScheme(refs)
                if (p.schemeId !== undefined) {
                  const explicitSchemeId = readString(p.schemeId, 'schemeId')
                  if (explicitSchemeId !== panelSchemeId)
                    throw new AiError(
                      'invalid_input',
                      'panel.schemeId must match the scheme of panel.items'
                    )
                }
                members = [...new Set(refs.map((r) => r.internalId))]
              } else if (kind === 'scene' && p.schemeId !== undefined) {
                panelSchemeId = readString(p.schemeId, 'schemeId')
                members = undefined
              } else {
                throw new AiError(
                  'invalid_input',
                  kind === 'scene'
                    ? 'scene panels require items or schemeId'
                    : 'atlas requires items or gameIds'
                )
              }
              referencedSchemes.add(panelSchemeId)

              for (const key of ['width', 'height']) {
                const n = p[key]
                if (n !== undefined && (!Number.isSafeInteger(n) || (n as number) < 1))
                  throw new AiError('invalid_input', `${key} must be a positive integer`)
              }
              if (p.labels !== undefined && typeof p.labels !== 'boolean')
                throw new AiError('invalid_input', 'labels must be boolean')
              if (p.color !== undefined) readString(p.color, 'color')
              for (const key of ['lights', 'shadows', 'ao', 'moundGrass'] as const) {
                if (p[key] !== undefined && typeof p[key] !== 'boolean')
                  throw new AiError('invalid_input', `${key} must be boolean`)
              }
              if (
                p.lightingMode !== undefined &&
                p.lightingMode !== 'studio' &&
                p.lightingMode !== 'home'
              )
                throw new AiError('invalid_input', 'lightingMode must be "studio" or "home"')
              if (
                p.todMinute !== undefined &&
                (typeof p.todMinute !== 'number' ||
                  !Number.isFinite(p.todMinute) ||
                  p.todMinute < 0 ||
                  p.todMinute > 1440)
              )
                throw new AiError('invalid_input', 'todMinute must be a finite number in 0..1440')
              if (p.background !== undefined) {
                const bg = readString(p.background, 'background')
                if (bg !== 'sky' && !HEX_COLOR_RE.test(bg))
                  throw new AiError(
                    'invalid_input',
                    'background must be "sky" or a #rrggbb hex color'
                  )
              }

              const camera =
                p.camera === undefined
                  ? undefined
                  : readObject(p.camera, ['azimuth', 'elevation', 'fov', 'distance', 'target'])
              if (camera) {
                for (const key of ['azimuth', 'elevation', 'fov', 'distance'])
                  if (
                    camera[key] !== undefined &&
                    (typeof camera[key] !== 'number' || !Number.isFinite(camera[key]))
                  )
                    throw new AiError('invalid_input', `camera.${key} must be finite`)
                if (
                  camera.fov !== undefined &&
                  ((camera.fov as number) <= 0 || (camera.fov as number) >= 180)
                )
                  throw new AiError('invalid_input', 'camera.fov must be between 0 and 180 degrees')
                if (camera.distance !== undefined && (camera.distance as number) <= 0)
                  throw new AiError('invalid_input', 'camera.distance must be positive')
                if (camera.target !== undefined) readVector(camera.target)
              }
              const focus = p.focus === undefined ? undefined : references(p.focus)
              if (focus && !focus.length)
                throw new AiError('invalid_input', 'focus must be nonempty when provided')
              const memberSet = members ? new Set(members) : null
              if (
                focus?.some(
                  (r) => r.schemeId !== panelSchemeId || (memberSet && !memberSet.has(r.internalId))
                )
              )
                throw new AiError(
                  'invalid_input',
                  'focus must be a subset of the rendered furniture'
                )
              const width = (p.width as number | undefined) ?? defaultScenePanelSize
              const height = (p.height as number | undefined) ?? defaultScenePanelSize
              const scale = Math.min(1, maxScenePanelSize / Math.max(width, height))
              return {
                label,
                kind,
                schemeId: panelSchemeId,
                ...(members !== undefined ? { members } : {}),
                focus: focus?.map((r) => r.internalId),
                camera: camera as AnalysisCamera | undefined,
                ...(kind === 'scene'
                  ? {
                      width: Math.max(1, Math.round(width * scale)),
                      height: Math.max(1, Math.round(height * scale)),
                      ...(p.lights !== undefined ? { lights: p.lights as boolean } : {}),
                      ...(p.shadows !== undefined ? { shadows: p.shadows as boolean } : {}),
                      ...(p.ao !== undefined ? { ao: p.ao as boolean } : {}),
                      ...(p.lightingMode !== undefined
                        ? { lightingMode: p.lightingMode as 'studio' | 'home' }
                        : {}),
                      ...(p.todMinute !== undefined ? { todMinute: p.todMinute as number } : {}),
                      ...(p.moundGrass !== undefined
                        ? { moundGrass: p.moundGrass as boolean }
                        : {}),
                      ...(p.background !== undefined ? { background: p.background as string } : {}),
                    }
                  : {}),
                color: p.color as string | undefined,
                labels: p.labels as boolean | undefined,
                layout: atlasLayout,
              }
            } catch (error) {
              throw new AiError(
                'invalid_input',
                `panels[${index}]: ${error instanceof Error ? error.message : String(error)}`
              )
            }
          })
          const singleSchemeId = referencedSchemes.size === 1 ? [...referencedSchemes][0]! : null
          const image = await host.render(singleSchemeId, panels, controller.signal, layout)
          assertNotAborted(controller.signal)
          const imageId = `asset:${records.conversation.id}:${crypto.randomUUID()}`
          attachments.push({
            imageId,
            blob: image.blob,
            width: image.width,
            height: image.height,
            details: { ...(singleSchemeId ? { schemeId: singleSchemeId } : {}), ...image.details },
          })
          return data({ imageId, width: image.width, height: image.height, details: image.details })
        }
        if (method === 'catalog') {
          const filter =
            args[0] === undefined
              ? {}
              : readObject(args[0], ['query', 'categoryId', 'gameIds', 'offset', 'limit'])
          const queries =
            filter.query === undefined
              ? []
              : Array.isArray(filter.query)
                ? filter.query.map((query) =>
                    readString(query, 'catalog query').toLocaleLowerCase()
                  )
                : [readString(filter.query, 'catalog query').toLocaleLowerCase()]
          let categoryIds: Set<number> | null = null
          if (filter.categoryId !== undefined) {
            if (
              typeof filter.categoryId !== 'number' ||
              !Number.isSafeInteger(filter.categoryId) ||
              filter.categoryId < 0
            )
              throw new AiError('invalid_input', 'catalog categoryId must be a nonnegative integer')
            const allCategories = host.categories()
            const childrenByParent = new Map<number, number[]>()
            for (const category of allCategories) {
              if (category.parentId !== null) {
                const list = childrenByParent.get(category.parentId) ?? []
                list.push(category.id)
                childrenByParent.set(category.parentId, list)
              }
            }
            categoryIds = new Set<number>([filter.categoryId])
            const queue = [filter.categoryId]
            while (queue.length) {
              const current = queue.shift()!
              for (const child of childrenByParent.get(current) ?? []) {
                if (!categoryIds.has(child)) {
                  categoryIds.add(child)
                  queue.push(child)
                }
              }
            }
          }
          const gameIds =
            filter.gameIds === undefined
              ? null
              : (() => {
                  if (
                    !Array.isArray(filter.gameIds) ||
                    !filter.gameIds.every((id) => Number.isSafeInteger(id) && (id as number) > 0)
                  )
                    throw new AiError('invalid_input', 'catalog gameIds must be positive integers')
                  return new Set(filter.gameIds as number[])
                })()
          const maxPageSize = 100
          const hasExplicitPage = filter.offset !== undefined || filter.limit !== undefined
          const offset = filter.offset ?? 0
          const limit = filter.limit ?? maxPageSize
          if (
            typeof offset !== 'number' ||
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            typeof limit !== 'number' ||
            !Number.isSafeInteger(limit) ||
            limit < 1 ||
            limit > maxPageSize
          )
            throw new AiError(
              'invalid_input',
              `catalog offset must be >= 0 and limit must be an integer in 1..${maxPageSize}`
            )
          if (!queries.length && !categoryIds && !gameIds)
            throw new AiError(
              'invalid_input',
              'catalog requires query, categoryId or gameIds; call api.categories() to browse categories'
            )
          const matches = host.catalog().filter((entry) => {
            if (gameIds && !gameIds.has(entry.gameId)) return false
            if (categoryIds && (entry.categoryId === null || !categoryIds.has(entry.categoryId)))
              return false
            if (!queries.length) return true
            const haystack = [entry.nameZh, entry.nameEn, entry.categoryZh, entry.categoryEn]
              .filter((value): value is string => Boolean(value))
              .map((value) => value.toLocaleLowerCase())
            return queries.some((query) => haystack.some((value) => value.includes(query)))
          })
          if (!hasExplicitPage && matches.length > maxPageSize)
            throw new AiError(
              'invalid_input',
              `catalog query matched ${matches.length} items; refine the query or paginate with offset/limit (max ${maxPageSize})`
            )
          const page = matches.slice(offset, offset + limit)
          return serializeData(
            page.map((entry) => ({
              gameId: entry.gameId,
              name: (language === 'en' ? entry.nameEn : entry.nameZh) ?? null,
              categoryId: entry.categoryId,
              sizeCm: entry.sizeCm,
              scaleRange: entry.scaleRange,
              rotationAllowed: entry.rotationAllowed,
              colors: entry.colors,
              load: entry.load,
              localLoad: entry.localLoad,
              combination: entry.combination,
              ...(entry.combinationColorPresets
                ? { combinationColorPresets: entry.combinationColorPresets }
                : {}),
            }))
          )
        }
        if (method === 'organize') {
          if (!Array.isArray(args[0]) || !args[0].length)
            throw new AiError('invalid_input', 'organize expects a nonempty groups array')
          const groups = args[0].map((value, index) => {
            const g = readObject(value, ['name', 'items', 'collectionId', 'order', 'origin'])
            const refs = references(g.items)
            let originItemId: string | undefined
            if (g.origin !== undefined) {
              const originRefs = references([g.origin])
              const originRef = originRefs[0]!
              if (
                !refs.some(
                  (r) => r.schemeId === originRef.schemeId && r.internalId === originRef.internalId
                )
              )
                throw new AiError(
                  'invalid_input',
                  `groups[${index}].origin must belong to groups[${index}].items`
                )
              originItemId = originRef.internalId
            }
            return { input: g, refs, originItemId, id: `group-${index}` }
          })
          const refs = groups.flatMap((g) => g.refs),
            id = oneScheme(refs)
          const command = {
            collections: args[1] ?? [],
            groups: groups.map((g) => ({
              id: g.id,
              name: g.input.name,
              collectionId: g.input.collectionId ?? null,
              itemIds: g.refs.map((r) => r.internalId),
              ...(g.input.order === undefined ? {} : { order: g.input.order }),
              ...(g.originItemId === undefined ? {} : { originItemId: g.originItemId }),
            })),
          }
          return (await commitEdit(id, command, checkRevision(refs, id))).receipt
        }
        if (method === 'edit') {
          const refs = references(args[0])
          if (!refs.length)
            throw new AiError('invalid_input', 'edit expects a nonempty furniture array')
          const id = oneScheme(refs)
          const version = checkRevision(refs, id)
          const items = (args[0] as unknown as Record<string, unknown>[]).map((entry, index) => {
            try {
              return {
                itemId: refs[index]!.internalId,
                ...(entry.position !== undefined ? { position: readVector(entry.position) } : {}),
                ...(entry.rotation !== undefined ? { rotation: readVector(entry.rotation) } : {}),
                ...(entry.scale !== undefined ? { scale: readVector(entry.scale) } : {}),
                ...(entry.colors !== undefined ? { colors: entry.colors } : {}),
                ...(entry.gameId !== undefined ? { gameId: entry.gameId } : {}),
                ...(entry.groupId !== undefined ? { groupId: entry.groupId } : {}),
              }
            } catch (error) {
              throw new AiError(
                'invalid_input',
                `items[${index}]: ${error instanceof Error ? error.message : String(error)}`
              )
            }
          })
          return (await commitEdit(id, { kind: 'edit', items }, version)).receipt
        }
        if (method === 'place') {
          if (!Array.isArray(args[0]) || !args[0].length)
            throw new AiError('invalid_input', 'place expects a nonempty items array')
          const id = readString(
            args[1] ?? defaultSchemeId,
            'schemeId (no default scheme; call api.schemes())'
          )
          const items = args[0].map((value, index) => {
            try {
              const spec = readObject(value, [
                'gameId',
                'position',
                'rotation',
                'scale',
                'groupId',
                'colors',
                'colorPresetId',
              ])
              if (!Number.isSafeInteger(spec.gameId) || (spec.gameId as number) <= 0)
                throw new AiError('invalid_input', 'gameId must be a positive integer')
              return {
                gameId: spec.gameId as number,
                position: readVector(spec.position),
                ...(spec.rotation !== undefined ? { rotation: readVector(spec.rotation) } : {}),
                ...(spec.scale !== undefined ? { scale: readVector(spec.scale) } : {}),
                ...(spec.groupId !== undefined ? { groupId: spec.groupId } : {}),
                ...(spec.colors !== undefined ? { colors: spec.colors } : {}),
                ...(spec.colorPresetId !== undefined ? { colorPresetId: spec.colorPresetId } : {}),
              }
            } catch (error) {
              throw new AiError(
                'invalid_input',
                `items[${index}]: ${error instanceof Error ? error.message : String(error)}`
              )
            }
          })
          const committed = await commitEdit(id, { kind: 'place', items }, host.revision(id))
          return serializeData(read(id, committed.itemIds))
        }
        if (method === 'remove') {
          const refs = references(args[0])
          if (!refs.length)
            throw new AiError('invalid_input', 'remove expects a nonempty furniture array')
          const id = oneScheme(refs)
          const version = checkRevision(refs, id)
          return (
            await commitEdit(
              id,
              { kind: 'remove', itemIds: refs.map((r) => r.internalId) },
              version
            )
          ).receipt
        }
        if (method === 'rotate' || method === 'translate' || method === 'scale') {
          const refs = references(args[0])
          if (!refs.length)
            throw new AiError('invalid_input', `${method} expects a nonempty furniture array`)
          const id = oneScheme(refs)
          const options = readObject(args[1], ['delta', 'factors', 'pivot'])
          const command = {
            kind: method,
            itemIds: refs.map((r) => r.internalId),
            ...(method === 'rotate'
              ? { delta: readVector(options.delta), pivot: readVector(options.pivot) }
              : method === 'translate'
                ? { delta: readVector(options.delta) }
                : { factors: readVector(options.factors), pivot: readVector(options.pivot) }),
          }
          const version = checkRevision(refs, id)
          return (await commitEdit(id, command, version)).receipt
        }
        if (method === 'duplicate') {
          const refs = references(args[0])
          if (!refs.length)
            throw new AiError('invalid_input', 'duplicate expects a nonempty furniture array')
          const id = oneScheme(refs)
          const options = readObject(args[1], ['offsets'])
          if (!Array.isArray(options.offsets) || !options.offsets.length)
            throw new AiError('invalid_input', 'duplicate expects a nonempty offsets array')
          const offsets = options.offsets.map((offset, index) => {
            try {
              return readVector(offset)
            } catch (error) {
              throw new AiError(
                'invalid_input',
                `offsets[${index}]: ${error instanceof Error ? error.message : String(error)}`
              )
            }
          })
          const version = checkRevision(refs, id)
          const committed = await commitEdit(
            id,
            { kind: 'duplicate', itemIds: refs.map((r) => r.internalId), offsets },
            version
          )
          const groups = committed.itemIdGroups.length
            ? committed.itemIdGroups
            : [committed.itemIds]
          return serializeData(groups.map((itemIds) => read(id, itemIds)))
        }
        if (method === 'history') {
          const options =
            args[0] === undefined ? {} : readObject(args[0], ['id', 'offset', 'limit'])
          if (!options.id)
            return serializeData(
              records.tools.map((t) => ({
                id: t.id,
                state: t.state,
                edits: t.edits.map(publicEdit),
                images: t.assets,
              }))
            )
          const found = records.tools.find((t) => t.id === options.id)
          if (!found)
            throw new AiError('invalid_input', 'Unknown execution ID in this conversation')
          const offset = options.offset ?? 0,
            limit = options.limit ?? 10000
          if (
            !Number.isSafeInteger(offset) ||
            (offset as number) < 0 ||
            !Number.isSafeInteger(limit) ||
            (limit as number) < 1
          )
            throw new AiError(
              'invalid_input',
              'offset/limit must be nonnegative/positive integers (characters)'
            )
          const text = JSON.stringify({
            code: found.input,
            result: found.result,
            edits: found.edits.map(publicEdit),
            images: found.assets,
          })
          return {
            text: text.slice(offset as number, (offset as number) + (limit as number)),
            total: text.length,
            nextOffset:
              (offset as number) + (limit as number) < text.length
                ? (offset as number) + (limit as number)
                : null,
          }
        }
        if (method === 'showImage') {
          const asset = await repository.read<import('./types').AssetRecord>(
            readString(args[0], 'imageId')
          )
          if (!asset || asset.conversationId !== records.conversation.id)
            throw new AiError('invalid_input', 'Unknown image in this conversation')
          attachments.push({
            imageId: asset.id,
            blob: asset.blob,
            width: asset.width,
            height: asset.height,
            details: asset.details,
          })
          return { imageId: asset.id, width: asset.width, height: asset.height }
        }
        throw new AiError('invalid_input', `Unknown API method: ${method}`)
      }
      const call: HostCall = (method, args) => {
        if (!accepting) return Promise.reject(new AiError('cancelled'))
        const pending = tail.then(() => dispatch(method, args))
        tail = pending.then(
          () => {},
          () => {}
        )
        return pending
      }
      try {
        const result = await execute(
          readString((tool.input as { code: string }).code, 'code'),
          variables.values,
          call,
          controller.signal
        )
        accepting = false
        if (!result.ok) controller.abort()
        await tail
        if (storageFailure) throw storageFailure
        if (result.ok) {
          assertNotAborted(controller.signal)
          variables.values = result.values!
          // Retain refs reachable from persisted vars and recent outputs without shifting ref IDs.
          const live = new Set<number>()
          collectReachableRefs(variables.values, refById, live)
          collectReachableRefs(result.logs, refById, live)
          collectReachableRefs(result.result, refById, live)
          const currentIndex = records.tools.findIndex((entry) => entry.id === tool.id)
          const startIndex = currentIndex >= 0 ? currentIndex - 1 : records.tools.length - 1
          let retainedTurns = 0
          for (let i = startIndex; i >= 0 && retainedTurns < 2; i--) {
            const previous = records.tools[i]!
            const output = previous.result?.data as { logs?: unknown; result?: unknown } | undefined
            if (!output) continue
            retainedTurns++
            collectReachableRefs(output.logs, refById, live)
            collectReachableRefs(output.result, refById, live)
          }
          variables.references = [...refById.entries()]
            .filter(([ref]) => live.has(ref))
            .map(([, reference]) => reference)
          variables.nextRef = nextRef
        }
        // Failed runs keep old vars/references, but still advance nextRef so logged IDs never collide.
        const nextVariables = result.ok
          ? variables
          : nextRef > initialNextRef
            ? { ...records.variables, nextRef }
            : undefined
        return {
          ok: result.ok,
          data: {
            logs: result.logs,
            ...(result.result === undefined ? {} : { result: result.result }),
            variables: describeVariables(result.ok ? { ...records, variables } : records),
          },
          error: result.error,
          attachments,
          ...(nextVariables ? { variables: nextVariables } : {}),
        }
      } finally {
        accepting = false
        controller.abort()
        await tail
        signal.removeEventListener('abort', abort)
      }
    },
  }
}
