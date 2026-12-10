/**
 * dsh-retrace — private/hotzone/card-projection.js（**私有能力**：不进公开构建/公开包）
 *
 * 热区卡**投影面载体**（2026-12-07 探测 `plugin:hotzone/card` → 2026-12-08 换
 * **已知载体 `image/offload`**）：卡不写成 `user/message`（宿主会把它当"待处理用户输入"：
 * 落尾⇒挂起 / 写点抢不到 n-1 ⇒ 跳过 ⇒ 卡永不出），改写成 **已知类型 `image/offload`**
 * 的一条 log-only 事件（`data` 内保留私有标记 `kind:'hotzone'`/`hotzone:true`/
 * `recallExempt`/`targetSeq`/`text`），卡文本进模型面靠本文件注册的 message projection：
 *
 *   ① 载体：`session.append('image/offload', data)`（无 surfaceOp / 无 sourceEventSeqs
 *      / 不带 role）⇒ 非 surface 词表 ⇒ **永不成为面节点** ⇒ 无 pending、不新建轮；
 *   ② 投影：`ctx.sessions.registerMessageProjection({type, project})` 把卡文本投进
 *      **"最后真实用户消息之前那条面节点"** 的 content（末尾追加一个 text block）；
 *   ③ 位置/遮蔽：目标 seq 在**注入时**算好写进 `data.targetSeq`（投影是纯函数，只读事件）；
 *      晚点写（错过旧 n-1 写点）也照样落在最后真实用户轮**之前** ⇒ 旧"晚点即跳过"闸
 *      对本载体不再需要；
 *   ④ 单卡（replace-self 语义在投影层）：只投影**最后一条**卡事件；更早卡事件的目标节点
 *      由后到者**移除其 text block 复位** ⇒ 面内恒 1 张卡。
 *
 * ── 换载体拿到什么 / 付什么（两个宿主闸，逐条实测行号）─────────────────────────
 *   **闸① 词表闸 —— 已过（本次收益）**：持久化读路径对"未知且非 ignorable"**整本拒读**
 *     （@deepseek-ai/dsh-session-persistence lib/index.js:182 `validateStoredEvents`）；
 *     `image/offload` 在 KNOWN 词表内（dsh-session lib/index.js:101，生成件
 *     lib/types/known-event-types.js:43）⇒ 不需要 `ignorable`，**写入 → 落盘 → 重开/跨进程
 *     读不再被词表闸拒**；旧载体 `plugin:hotzone/card` 不在 KNOWN（反例见用例）。
 *   **闸② 投影闸 —— 未过（本次代价 · 风险，见文末）**：`image/offload` 同时是
 *     `MESSAGE_PROJECTION_EVENT_TYPES`（dsh-session lib/index.js:141；生成件
 *     lib/types/known-event-types.js:84）⇒ 裸折没有同类型处理器就抛
 *     "requires a message projection"（lib/index.js:437，查找在 :426-436）；
 *     而宿主**第一方 detached 读路径硬编码官方投影**
 *     `currentSessionMessageProjections = [imageOffloadProjection]`
 *     （dsh-session-format-catalog lib/index.js:11 与 lib/types/message-projections.js:4；
 *     消费点 dsh-session-persistence-jsonl lib/index.js:1824、worker.cjs:6633/12771、
 *     dsh-session-query lib/index.js:632/949/1081、format-catalog lib/index.js:31），
 *     官方投影要求 `data` **只含 `targets` 一个键**且逐项严校
 *     （compaction-image-offload lib/types/projection.js:98-124）⇒ 我们的私有 `data`
 *     在这些路径上会被**官方投影抛错**（用例"风险对照"红证据固化在测试里）。
 *
 * ── 类型唯一所有者（注册冲突）────────────────────────────────────────────────
 *   · `SessionStore.registerMessageProjection` 对**重复类型抛错**
 *     （dsh-session lib/index.js:1571-1576）⇒ 本类型**只能有一个 owner**：
 *     官方 image-offload 插件先注册 ⇒ 我们**不抢**（返回 `owned-by-official-image-offload`，
 *     调用方退回 legacy 载体）；我们先注册 ⇒ 官方插件 `apply()` 注册时抛错
 *     （风险：官方插件加载失败 / image-offload 功能在本进程失效）。
 *   · 因此**只在 `DSH_RETRACE_HOTZONE_CARRIER=projection` 时才注册**（lib/index.js），
 *     默认 legacy 载体零占用，不碰官方类型。
 *
 * ── 官方语义兜底（不破坏 image-offload）──────────────────────────────────────
 *   我们占住类型后，**非热区**的 `image/offload` 事件（真官方决策，例如从别的 profile
 *   恢复进来的旧会话）必须交还官方语义 ⇒ 注册时尽力 `import
 *   '@deepseek-ai/dsh-compaction-image-offload/projection'`（包 exports 有 `./projection`），
 *   解析到就委托官方 `project`；解析不到（本仓/profile 未装该包）⇒ 可见 WARN +
 *   按内核缺处理器的原文抛错（不静默、不伪造语义）。
 *
 * ── 内核机制行号（@deepseek-ai/dsh-session 0.1.7-rc.2，仓内 node_modules 与
 *    `/Applications/DSH Desktop.app` 宿主同版）────────────────────────────────
 *   · `foldSurface(events, projections = [])`                    lib/index.js:486
 *   · 投影查找/调用 `projection.project(event, {nodes, events, baseSeq, messages})`
 *                                                               lib/index.js:426-436
 *   · project 结果并入 `state.projectedMessages`（**不改 node membership**）
 *                                                               lib/index.js:466-470
 *   · 注册入口 `SessionStore.registerMessageProjection`          lib/index.js:1571
 *     （`get messageProjections` :1561；`SessionStore.prepare` 把同一数组传给每个 Session
 *      lib/index.js:1651 ⇒ 注册后**已有会话也生效**）
 *   · 模型面 `deriveMessages()` 只走 `surface.nodes`             lib/index.js:1514-1529
 *     ⇒ 投影**不能**把 log-only 事件变成独立的一条消息，只能改写已有节点内容
 *   · 重开：`Session.create(id, seed, header, inheritedEventCount, projections)`
 *     lib/index.js:1262 —— 构造器对**每条 seed 事件**跑 `validateNext`
 *     （lib/index.js:1288-1296）⇒ **seed 里有 image/offload 而无处理器 = 建会话就抛**
 *     （"重开可读"用例即据此判定，不是只看不报错）
 *   · 处理器形状实例：@deepseek-ai/dsh-compaction-image-offload
 *     lib/types/projection.js:98-124（`{type, project}` → `Map<seq, message>`）、
 *     注册 lib/index.js:140
 *   · 本仓离线折 `foldSurfaceWithProjections`（lib/adapter/dsh.js:73-77）会把
 *     `store.messageProjections`（lib/rollback.js:91 注入）一并传入 ⇒ 离线折同样吃到本投影
 *
 * ── 风险与边界（如实记录）────────────────────────────────────────────────────
 *   1. **宿主第一方 detached 读路径会抛**（闸②）：persistence-jsonl / session-query /
 *      format-catalog 的还原与折**硬编码官方投影**，见上；本进程内活会话与本插件注册的
 *      折不受影响，但**带卡日志交给这些路径** ⇒ 抛 `data must contain a nonempty
 *      targets array`。⇒ 载体只在"默认关 +显式开"下可用，未解。
 *   2. **与官方 image-offload 插件争型**（唯一 owner）：先占/后占两向都写明在上；
 *      缓解 = 默认不注册 + 官方已占则退 legacy 载体。
 *   3. **真 image/offload 事件的委托**依赖该包在本进程可解析；解析不到 ⇒ 可见 WARN。
 */

/** 卡载体类型：宿主**已知** `image/offload`（KNOWN 词表内 ⇒ 落盘读路径不整本拒读）。 */
export const HOTZONE_CARD_EVENT_TYPE = 'image/offload'

/** 与 inject.js#isRealUserTurn 同口径（不 import 以免与 inject 形成环）。 */
function isRealUserMessage(event) {
  if (!event || event?.data?.kind === 'hotzone' || event?.data?.recallExempt === true) return false
  if (event?.type !== 'user/message') return false
  const role = event?.data?.role ?? event?.data?.message?.role
  return role === 'user'
}

/** 热区卡载体事件判定：**按私有标记**（`kind='hotzone'`/`hotzone=true`），不按类型 ——
 *  类型现在与官方 image/offload 共用，按类型判会把**真官方 offload 决策**当卡。 */
export function isHotzoneCarrierEvent(event) {
  return event?.data?.kind === 'hotzone' || event?.data?.hotzone === true
}

/** 节点 seq → 事件（events 按 seq 建索引；下标==seq 的真实会话走快路径）。 */
function eventAt(events, seq) {
  const direct = events?.[seq]
  if (direct !== undefined && direct?.seq === seq) return direct
  for (const e of events ?? []) if (e?.seq === seq) return e
  return null
}

/**
 * 面节点列表：优先活会话 `session.surface.nodes`；否则退化 user/assistant 消息事件
 * （与 runtime.js#surfaceSeqsOf 同口径）。
 * @param {object|null} session
 * @param {Array} events
 * @returns {number[]}
 */
export function surfaceNodesOf(session, events) {
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes.filter((s) => Number.isSafeInteger(s)) : null
  if (nodes && nodes.length > 0) return nodes
  return (Array.isArray(events) ? events : [])
    .filter((e) => e?.type === 'user/message' || e?.type === 'assistant/message')
    .map((e) => e.seq)
    .filter((seq) => Number.isSafeInteger(seq))
}

/**
 * **n-1 目标位**：最后一条真实用户消息**之前**那条面节点的 seq（无真实用户轮 → null）。
 * 投影把卡文本挂到该节点 ⇒ 模型面上卡恒排在最后真实用户轮之前，且**与写点无关**
 * （投影只改写既有节点内容，不新增节点）。
 * @param {number[]} nodes 面节点（顺序 = 模型面顺序）
 * @param {Array} events 全量事件
 * @returns {number|null}
 */
export function targetSeqBeforeLastRealUser(nodes, events) {
  if (!Array.isArray(nodes) || nodes.length === 0) return null
  let lastIdx = -1
  nodes.forEach((seq, i) => { if (isRealUserMessage(eventAt(events, seq))) lastIdx = i })
  return lastIdx >= 1 ? nodes[lastIdx - 1] : null
}

/** 从 build 的卡事件里取卡文本（content[0].text 或 data.text）。 */
export function cardTextOf(card) {
  const data = card?.data ?? {}
  if (typeof data.text === 'string' && data.text !== '') return data.text
  if (Array.isArray(data.content)) {
    const block = data.content.find((b) => b?.type === 'text' && typeof b.text === 'string')
    if (block && block.text !== '') return block.text
  }
  return ''
}

/**
 * 把 build 产出的计划卡转成**载体事件**：
 * `type='image/offload'`（宿主已知类型）、`source.kind='plugin'`、`kind='hotzone'`、带 `targetSeq`；
 * ⛔ 去掉 role / surfaceOp / sourceEventSeqs（非 surface 类型带这些会被内核拒：
 * dsh-session lib/index.js:299-300 与契约 S2）。
 * ⚠ `data` **不能**做成官方 image/offload 形状（官方要求只含 `targets` 一个键），
 *   两者互斥 ⇒ 与官方投影的冲突见文件头"闸②"。
 * @param {object} card 计划卡（build 产物，形状仍是 legacy user/message）
 * @param {number} targetSeq 投影目标节点 seq（n-1 位）
 * @returns {{type:string, data:object}}
 */
export function toProjectionCard(card, targetSeq) {
  const src = card?.data ?? {}
  const data = { ...src }
  delete data.role
  delete data.surfaceOp
  delete data.sourceEventSeqs
  delete data.targets
  data.source = { kind: 'plugin' }
  data.kind = 'hotzone'
  data.hotzone = true
  data.recallExempt = true
  data.targetSeq = targetSeq
  data.text = cardTextOf(card)
  return { type: HOTZONE_CARD_EVENT_TYPE, data }
}

/** 还原某节点的"原消息"（与内核 deriveEventMessage 的 switch 同口径，去掉投影层）。 */
function originalMessageOf(event) {
  if (!event) return null
  if (event.type === 'user/message') return event.data ?? null
  if (event.type === 'system/message' || event.type === 'developer/message'
    || event.type === 'assistant/message' || event.type === 'tool/result') return event.data?.message ?? null
  return null
}

/** 从消息里剥掉卡文本块（只按**逐字文本**匹配；其它投影改写过的块不动）。 */
function stripCardText(message, texts) {
  if (!message || !Array.isArray(message.content) || texts.length === 0) return message
  const set = new Set(texts)
  const content = message.content.filter((b) => !(b?.type === 'text' && typeof b.text === 'string' && set.has(b.text)))
  return content.length === message.content.length ? message : { ...message, content }
}

/**
 * 卡投影（**热区分支**，形状 = image/offload：`{type, project(event, ctx) → Map<seq, message>}`）。
 *
 * 关键口径（活会话与离线折两种时序都对）：
 *   · 活会话 `project()` 在 `validateNext` 内**同步**执行 ⇒ `ctx.events` 尚不含当前事件；
 *     离线全量折则含全部（含后续）卡 ⇒ `lastSeq = max(当前事件 seq, 日志内卡 seq)` 统一两态；
 *   · 非最后一条卡 ⇒ 只做"旧卡复位"（把它投过的节点剥回原样），不写新内容；
 *   · 最后一条卡 ⇒ 在 `data.targetSeq`（须为当前面节点且早于本事件）上
 *     `原消息(或投影链上游) + 卡文本块`；同目标的更早卡文本先剥掉（replace-self 单卡）。
 */
function projectHotzoneCard(event, context) {
  const out = new Map()
  const events = Array.isArray(context?.events) ? context.events : []
  const nodes = Array.isArray(context?.nodes) ? context.nodes : []
  const cards = events.filter((e) => e?.type === HOTZONE_CARD_EVENT_TYPE && isHotzoneCarrierEvent(e))
  const lastSeq = Math.max(event?.seq ?? -1, ...cards.map((c) => c.seq))
  // ① 旧卡复位：其目标节点若已有投影内容 ⇒ 剥掉它的卡文本（其它内容保留）
  for (const c of cards) {
    if (c.seq === lastSeq) continue
    const t = c?.data?.targetSeq
    if (!Number.isSafeInteger(t) || !nodes.includes(t)) continue
    const current = context.messages.get(t)
    if (current === undefined) continue
    const restored = stripCardText(current, [String(c.data?.text ?? '')])
    if (restored !== current) out.set(t, restored)
  }
  if (event?.seq !== lastSeq) return out
  // ② 最后一条卡：写目标节点（目标必须是既有面节点且早于本事件）
  const target = event?.data?.targetSeq
  if (!Number.isSafeInteger(target) || !nodes.includes(target) || target >= event.seq) return out
  let base = context.messages.get(target) ?? originalMessageOf(eventAt(events, target))
  if (!base || !Array.isArray(base.content)) return out
  const ownEarlier = cards
    .filter((c) => c.seq !== lastSeq && c?.data?.targetSeq === target)
    .map((c) => String(c.data?.text ?? ''))
  base = stripCardText(base, ownEarlier)
  const text = String(event?.data?.text ?? '')
  if (text === '') return out
  out.set(target, { ...base, content: [...base.content, { type: 'text', text }] })
  return out
}

/** 官方 image/offload 投影（懒解析缓存；null = 本进程解析不到，见 `loadOfficialImageOffload`）。 */
let officialImageOffloadProjection = null
let officialLoadAttempted = false

/**
 * 尽力解析**官方** image/offload 投影（我们占住该类型时，非热区事件必须交还官方语义）。
 * 解析不到（本仓/profile 未装 `@deepseek-ai/dsh-compaction-image-offload`）⇒ 保持 null
 * 并打**可见** WARN（不静默吞，不伪造语义）。幂等：只尝试一次。
 * @param {Function} [log]
 * @returns {Promise<object|null>} 官方投影对象或 null
 */
export async function loadOfficialImageOffload(log = () => {}) {
  if (officialLoadAttempted) return officialImageOffloadProjection
  officialLoadAttempted = true
  try {
    const m = await import('@deepseek-ai/dsh-compaction-image-offload/projection')
    officialImageOffloadProjection = m?.imageOffloadProjection ?? null
    if (officialImageOffloadProjection === null) {
      try { log('retrace-hotzone: 官方 image/offload 投影形状不符（可见）：包未导出 imageOffloadProjection') } catch { /* 日志出口失败不影响注册 */ }
    }
  } catch (error) {
    try { log(`retrace-hotzone: ⚠ 官方 image/offload 投影不可解析（可见）：${String(error?.message ?? error).slice(0, 140)} ⇒ 非热区 image/offload 事件按内核"缺处理器"原文抛错（不伪造语义）`) } catch { /* 日志出口失败不影响注册 */ }
  }
  return officialImageOffloadProjection
}

/**
 * 注入/清除**官方** image/offload 投影（测试与宿主装配接线用）：置入后非热区事件即委托
 * 官方语义；传 `null` 清空 ⇒ 回到"按内核原文抛"。同时标记已尝试，避免懒加载覆盖。
 * @param {object|null} projection 官方投影对象（`{type:'image/offload', project}`）
 */
export function setOfficialImageOffload(projection) {
  officialImageOffloadProjection = projection ?? null
  officialLoadAttempted = true
}

/**
 * 卡投影处理器：`type='image/offload'`（与官方同型 ⇒ 只能有一个 owner）。
 * 分派：热区标记事件 → 卡投影；**其它**（真官方 offload 决策）→ 官方投影委托，
 * 官方解析不到 ⇒ 按内核原文抛错（lib/index.js:437 的同一句话）。
 */
export const hotzoneCardProjection = {
  type: HOTZONE_CARD_EVENT_TYPE,
  project(event, context) {
    if (isHotzoneCarrierEvent(event)) return projectHotzoneCard(event, context)
    if (officialImageOffloadProjection && typeof officialImageOffloadProjection.project === 'function') {
      return officialImageOffloadProjection.project(event, context)
    }
    throw new Error(`session event "${HOTZONE_CARD_EVENT_TYPE}" requires a message projection; load its owning plugin or supply its projection definition`)
  },
}

/**
 * 注册卡投影（幂等）：**只在类型空闲时占位**（官方已占 ⇒ 不抢，返回
 * `owned-by-official-image-offload` 由调用方退 legacy 载体），并尽力解析官方投影做非热区委托。
 * `knownTypes` 传 null ⇒ 只注册、可见 WARN 说明词表未并集。
 * @param {object|null} sessions `ctx.sessions`（SessionStore）
 * @param {{knownTypes?:object|null, log?:Function}} [opts]
 * @returns {Promise<{ok:boolean, registered:boolean, knownAdded:boolean, already?:boolean, reason?:string}>}
 */
export async function registerHotzoneCardProjection(sessions, { knownTypes = null, log = () => {} } = {}) {
  let knownAdded = false
  if (knownTypes && typeof knownTypes.add === 'function') {
    try { knownTypes.add(HOTZONE_CARD_EVENT_TYPE); knownAdded = true }
    catch (error) { try { log(`retrace-hotzone: 事件词表并集失败（可见）：${String(error?.message ?? error).slice(0, 160)}`) } catch { /* 日志出口失败不影响注册 */ } }
  } else {
    try { log('retrace-hotzone: ⚠ 未提供 KNOWN 词表（image/offload 在现役内核本就已知；旧内核缺该型时落盘会被读路径拒）') } catch { /* 日志出口失败不影响注册 */ }
  }
  await loadOfficialImageOffload(log)
  if (!sessions || typeof sessions.registerMessageProjection !== 'function') {
    return { ok: false, registered: false, knownAdded, reason: 'sessions.registerMessageProjection 不可用' }
  }
  const existing = sessions.messageProjections
  const found = Array.isArray(existing) ? existing.find((p) => p?.type === HOTZONE_CARD_EVENT_TYPE) : null
  if (found === hotzoneCardProjection) return { ok: true, registered: true, knownAdded, already: true }
  if (found !== null && found !== undefined) {
    return { ok: false, registered: false, knownAdded, reason: 'owned-by-official-image-offload' }
  }
  try {
    sessions.registerMessageProjection(hotzoneCardProjection)
    return { ok: true, registered: true, knownAdded }
  } catch (error) {
    return { ok: false, registered: false, knownAdded, reason: String(error?.message ?? error).slice(0, 200) }
  }
}
