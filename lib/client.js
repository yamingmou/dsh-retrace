/**
 * dsh-retrace — Client plugin entry (published form).
 *
 * Adds to the Web conversation view:
 *  1. an action strip on assistant replies (撤回 / 重新生成) via the
 *     `conversation.chat.assistant-actions` list seat,
 *  2. an action row under every user message (编辑 / 撤回) with an inline
 *     editor; after a recall the recalled text is echoed into the composer,
 *  3. a `recall-marker` node that HIDES every shadowed message row from the
 *     flow (CSS `data-chat-anchor-key` rules) and renders a notice row with an
 *     optional "original input" comparison block,
 *  4. two preference toggles under Settings → General (original-input
 *     comparison row, fresh-start editing) backed by localStorage.
 *
 * Operations reach the Host through the same-origin route
 * `/api/plugins/retrace/*` registered by the Host half.
 */
import { Component, createElement, useEffect, useRef, useState } from 'react'
const createSidebarBadge = null
const codeKeyOf = (sessionId) => String(sessionId ?? '')
const dedupeCodeText = (text) => String(text ?? '')
const oneCodePerSession = (entries) => new Map((Array.isArray(entries) ? entries : []).map((entry, index) => [`${entry?.sessionId ?? index}`, entry]))
import { AUDIT_CONTEXT_KIND, auditContextDefinition, carrierShadowedSeqs, carrierTargetSeq, isCarrierMarkerEvent, shadowedSeqsOfAudit, spanRangeOf } from './marker-carrier.js'
import {
  GUARD_POLL_MS,
  classifySnapshot,
  buildRunningCopy,
  runningLines,
  createGuardStore,
  shouldArmNativeGate,
} from './close-guard-client.js'
import { isCompactCheckpointSource as isCompactCheckpoint, isReplacementSurfaceEvent } from './version-index.js'
import { CSS, STYLE_ID } from './client-css.js'
import { buildZip } from './zip-store.js'
import { en, isCjkText, isReopenBlocked, opFailureText, rollbackFailureText, zh } from './client-i18n.js'
import {
  RETENTION_MAX,
  RETENTION_MIN,
  RETENTION_STEP,
  clampRetention,
  configStore,
} from './client-config.js'
// The i18n surface stays part of this module's public exports even though the
// dictionaries now live in lib/client-i18n.js (published per-file byte limit).
export { en, isCjkText, isReopenBlocked, opFailureText, rollbackFailureText, zh }

const SIDEBAR_BADGE_PUBLIC_BUILD = true

export const name = 'dsh-retrace'
// ⚠️ 只列**新基座确实存在**的客户端服务。旧名 `conversationEvents`（由已移除的
//    `@deepseek-ai/dsh-client-runtime` 提供）**已删** —— 留一个不存在的服务名在 inject 里
//    会让本插件永远不就绪，进而让整个 renderer boot 失败（实测；官方社区市场
//    自检脚本亦把"仍请求该旧 runtime"定义为**直接判错**的形态）。
//    读端在 apply 里按 `uiConversation → conversationEvents` 顺序防御性查找。
export const inject = ['slots', 'locale']

const NS = 'retrace'
const ROUTE_BASE = '/api/plugins/retrace'
const MARKER_PREFIX = 'retrace'
/**
 * Every marker-id prefix this build can recognise. `MARKER_PREFIX` is the
 * prefix NEW markers are written with; the rest are LEGACY prefixes produced
 * by earlier plugin names (dsh-message-editor). RENAME RULE: when the plugin
 * changes its identity again, keep the old prefix in this list (and in
 * LEGACY_MARKER_PREFIXES) so markers written under the previous name keep
 * rendering — recognition must never be broken by a rename.
 */
const MARKER_PREFIXES = [MARKER_PREFIX, 'message-editor']
/**
 * Legacy prefixes whose markers are treated as annotations only: the notice
 * and the "original input" reference render, but their shadowed ranges are
 * NEVER hidden. Rationale: a marker written by an older plugin name may not
 * match this build's edit semantics; hiding content based on it would
 * silently re-hide conversations the user already sees. Renames must ADD the
 * retired prefix here (soft-compat: renamed-era markers become annotations,
 * so a rename can never hide previously visible content).
 */
const LEGACY_MARKER_PREFIXES = ['message-editor']
/** Recognise any marker id this build can interpret, current or legacy. */
function isMarkerId(id) {
  return typeof id === 'string' && MARKER_PREFIXES.some((p) => id.startsWith(`${p}-`))
}
/** Whether a marker id was written under a legacy (renamed-away) prefix. */
function isLegacyMarkerId(id) {
  return typeof id === 'string' && LEGACY_MARKER_PREFIXES.some((p) => id.startsWith(`${p}-`))
}

// zh/en dictionaries + operation-failure copy: ./client-i18n.js (split out for
// the published per-file byte limit; imported and re-exported at the top).
// Preferences (storage, bounds, migration, cross-tab sync): ./client-config.js.

// ---------------------------------------------------------------------------
// Durable-surface helpers (mirror of @deepseek-ai/dsh-session/surface).
// ---------------------------------------------------------------------------
// 面判定(是否替换型面事件)不再在这里另持一份词表:直接用
// lib/version-index.js 的 `isReplacementSurfaceEvent`(它的 5 型词表与内核
// `SURFACE_EVENT_TYPES` 逐型对照,见 test/session-v4-vocab.test.js)。
// 旧的本地 3 型表会把 system/developer 的替换漏在门外。

/**
 * 「取消标记」(撤销撤回,0.4.124)判定 —— **不要求 surfaceOp replace**。
 *
 * 为什么不能复用 `isReplacementSurfaceEvent`/`isCarrierMarkerEvent` 规则:
 *  · 取消标记是**单段 append**(`surfaceOp:'append'`),不是两段结构的第 2 段;
 *  · 更要紧的是**读端要抗管道**:官方事件管道可能把顶层 provenance 剥掉/截断
 *    (marker-carrier.js 文件头已登记同一现象),若规则依赖 surfaceOp 形状,一旦被剥
 *    就**没有节点** ⇒ 隐藏效果不会被取消(marker 没进 snapshot 的那条失败路径,
 *    正是 0.4.123 起 hide-miss 要抓的东西)。
 * 故规则 = `user/message` + 本插件 marker id + `data.op === 'unhide'`
 * (写入端形状见 lib/host-core.js 的 UNHIDE_* 常量;id 前缀独立,不复用 restore)。
 */
function isUnhideMarkerEvent(event) {
  return event?.type === 'user/message'
    && event.data?.op === 'unhide'
    // 前缀必须是 **unhide 段**(不是"任意 marker id"):`retrace-recall-x` 上挂一个
    // op:'unhide' 的数据不算取消标记 —— 否则一条被改坏/伪造的行就能取消别人的隐藏。
    && markerOpFromId(String(event.data?.id ?? '')) === 'unhide'
}

/**
 * 取消标记指向的目标(**读端宽进**):`cancels` 是数值 = 被取消 marker 的载体 seq;
 * 字符串 = marker id(写入端取 seq,见 host-core;id 也认,手工修过的日志不失效);
 * 也接受 `start()` 归一化后的 `{seqs, ids}` 形态(节点 data 上就是这个形态)。
 * @returns {{seqs:number[], ids:string[]}}
 */
function cancelsOf(event) {
  const raw = event?.data?.cancels
  if (Number.isSafeInteger(raw) && raw >= 0) return { seqs: [raw], ids: [] }
  if (typeof raw === 'string' && raw.length > 0) return { seqs: [], ids: [raw] }
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' ? [...(raw.seqs ?? []), ...(raw.ids ?? [])] : [])
  const seqs = []
  const ids = []
  for (const item of list) {
    if (Number.isSafeInteger(item) && item >= 0) seqs.push(item)
    else if (typeof item === 'string' && item.length > 0) ids.push(item)
  }
  return { seqs, ids }
}

// ---------------------------------------------------------------------------
// Wire call
// ---------------------------------------------------------------------------
// The published client calls the same-origin HTTP route registered by the Host
// half. The generated dynamic client (scripts/generate-dynamic.mjs) swaps in
// `host.call` before apply runs, so ONE source serves both runtimes and the
// two can never drift apart.
let wire = null

/**
 * 规范会话标识缓存（客户端**同步渲染路径**的唯一来源）。
 *
 * 为什么客户端不能自己算:客户端侧只有一个 FNV 兜底模块 `badge.js`,那套值与宿主
 * 的规范码（表 + 解析器）**不是同一个值** —— 横幅用 FNV、读档点视图用宿主 op,
 * 同一会话就会显示两个码。
 * 这里由宿主 op `badgeMap` 一次下发填充;取不到返回空串（调用方显示占位）,
 * **绝不回落 FNV**。
 */
const badgeBySession = new Map()
/**
 * 名字缓存（id → **纯名字**），由宿主 titleMap 填充；拿不到 ⇒ 只显示会话标识。
 *
 * 渲染去重（本轮）：宿主真值标题在 pin 过之后是 `[会话标识] 名字`；若把它原样当"名字"
 * 交给注入层再拼一次，就会拼成 `[码] [码] 名字`（"一行两组码"的来源之一）。
 * ⇒ 缓存里只存**剥掉开头码组后的名字**，码由徽标单独渲染一次。
 */
const titleBySession = new Map()
/**
 * 去重键 = 规范化 uuid（与 `lib/identity/dedupe.js#codeKeyOf` 单一实现）。
 * 同一会话的 `session-<uuid>` / 裸 uuid 两种形态折算成同一个键。
 */
const badgeKeyOf = (id) => codeKeyOf(id)
/** 标题里**开头连续**的码组（形状口径与注入层 CODE_PREFIX 一致：`[` + 4–24 个非空白 + `]`）。 */
const LEADING_CODE_RE = /^\s*(?:\[[^\]\s]{4,24}\]\s*)+/
/** 侧栏挂载层重扫钩子（未装配 = no-op）。见 apply 里装配处与副作用调用点。 */
let refreshSidebarBadges = () => {}
function rememberBadge(sessionId, badge) {
  if (typeof badge !== 'string' || badge === '') return
  const key = badgeKeyOf(sessionId)
  if (key === '') return
  badgeBySession.set(key, badge)
}
function canonicalBadgeOf(sessionId) {
  const hit = badgeBySession.get(badgeKeyOf(sessionId))
  return typeof hit === 'string' ? hit : ''
}
/**
 * 批量填充（宿主 badgeMap 载荷形状:`{ <verbatim id>: <会话标识> }`）;返回新增条数。
 *
 * 数据源去重（本轮）：同一会话在载荷里可能有多个来源 / 两种 id 形态，这里先按去重键
 * 折算成**一条**码（`oneCodePerSession`，先出现者稳定优先）再入缓存 ⇒ 渲染读到的
 * 永远只有一组码；重复下发幂等（added 不重复计）。
 */
function rememberBadgeMap(badges) {
  if (!badges || typeof badges !== 'object') return 0
  const entries = Object.entries(badges)
    .filter(([, code]) => typeof code === 'string' && code.trim() !== '')
    .map(([sessionId, code]) => ({ sessionId, code }))
  let added = 0
  for (const held of oneCodePerSession(entries).values()) {
    const before = canonicalBadgeOf(held.sessionId)
    rememberBadge(held.sessionId, held.code)
    if (before === '' && canonicalBadgeOf(held.sessionId) !== '') added += 1
  }
  return added
}
/**
 * 渲染用名字：压缩重复码组 + 剥掉**开头**码组 ⇒ 只留名字；空 = 没有名字（不伪造）。
 * 幂等：对同一输入重复调用结果逐字相等。
 */
function displayNameOf(title) {
  const text = typeof title === 'string' ? title : ''
  if (text === '') return ''
  return dedupeCodeText(text)
    .replace(LEADING_CODE_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
}
/** 名字缓存写入（去重键 + 纯名字）。返回归一后的名字；幂等：同输入重复写不改变缓存。 */
function rememberBadgeTitle(sessionId, title) {
  const key = badgeKeyOf(sessionId)
  if (key === '') return ''
  const name = displayNameOf(title)
  if (name === '') titleBySession.delete(key)
  else titleBySession.set(key, name)
  return name
}
/** 名字缓存读取（渲染路径唯一入口；两种 id 形态同键）。 */
function badgeTitleOf(sessionId) {
  const key = badgeKeyOf(sessionId)
  const hit = key === '' ? undefined : titleBySession.get(key)
  return typeof hit === 'string' ? hit : null
}

export function __setMessageEditorWire(fn) {
  wire = fn
}

function callOp(op, payload) {
  if (typeof wire === 'function') return wire(op, payload)
  return fetch(`${ROUTE_BASE}/${op}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...retraceConfigHeaders() },
    body: JSON.stringify(payload),
  }).then((res) => {
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`)
    return res.json()
  })
}

/** The localStorage plugin config, carried to the Host on every request
 * (: the host honors it per request and does not persist it). */
function retraceConfigHeaders() {
  const { versioning, git, retentionLimit, summary } = getConfig()
  return { 'x-retrace-config': JSON.stringify({ versioning, git, retentionLimit, summary }) }
}

// ---------------------------------------------------------------------------
// 撤回前先暂停在飞轮次
// ---------------------------------------------------------------------------
/**
 * 现状（勘察结论，逐条 `file:行号`）：本体 host-core 写撤回标记**之前**已经会
 * `ensureIdle`（`agent.cancel({kind:'user'})` + `await agent.whenIdle()`，见
 * lib/host-core.js → :215-233），但客户端此前是**直接**发 recall：
 *   ① 运行中点确认后界面没有任何"正在暂停"的反馈（弹窗先关了，只剩 chip 变灰）；
 *   ② `ensureIdle` 只看 `agent.status === 'running'`；排队中（inbox 有 pending）/
 *      后台 job / 未闭合轮这三类它不拦（四规则定义见 lib/close-guard.js）。
 * 所以客户端补一道**前置暂停**：读 host 真值 → 运行中就先调**官方停止入口**并等它
 * 真的停下（有限超时）→ 再发 recall。暂停任何形式的失败都**不阻塞撤回**（host 侧
 * recall 自己还会再 ensureIdle），但一律留痕：console.warn + clientReport 宿主日志
 * +（失败/超时）界面文案。本函数**永不 reject**。
 *
 * 官方停止入口（实测源码，客户端侧唯一与"停止按钮"同源的一条）：
 *   ctx.get('sessions').binding(sessionId).session.cancel()
 *   → dsh-api-session-controller/lib/types/client/sessions/session.js
 *     `remote.session.cancel({sessionId})`
 *   → 宿主 dsh-api-session-controller/lib/index.js
 *     `agent.cancel({ kind: 'user' }, { keepInbox: true })`
 *   同一入口被官方停止按钮使用：dsh-client-ui-conversation/lib/client.js
 *   （并在 :3666-3669 转调）。注意它只回"已受理"（accepted）而**不等收尾**
 *   ⇒ 必须自己按 runningState 复查，直到 running=false 或超时。
 */
const RECALL_PAUSE_DEFAULTS = Object.freeze({ timeoutMs: 6000, pollMs: 200 })
/** 挂载点（真实运行时由 apply 接线；测试用 __setRecallPauseDeps 注入 probe/interrupt/…）。 */
let recallPauseDeps = null
export function __setRecallPauseDeps(deps) { recallPauseDeps = deps ?? null }

/** 错误 → 单行可读文本（只进日志/提示，不抛）。 */
function pauseErrorText(error) {
  if (error === null || error === undefined) return 'unknown'
  if (typeof error === 'string') return error.slice(0, 200)
  const code = typeof error.code === 'string' && error.code !== '' ? `${error.code}: ` : ''
  const message = typeof error.message === 'string' && error.message !== '' ? error.message : String(error)
  return `${code}${message}`.slice(0, 200)
}

/**
 * 运行态取真值：`callOp` 的两种通道返回**信封**（`{ok, value}`：harness wire 原样、
 * HTTP `res.json()`），测试/宿主也可能直接喂 `{running}` 本体 ⇒ 两种形状都认。
 */
function runningFlagOf(payload) {
  const value = payload && typeof payload === 'object' && 'value' in payload ? payload.value : payload
  return value?.running === true
}

/**
 * 暂停一个会话的在飞轮次。**永不 reject**（fail-soft：任何失败都只是状态）。
 * @param {string} sessionId
 * @param {object} [overrides] - 覆盖注入依赖（probe/interrupt/sleep/now/timeoutMs/pollMs）。
 * @returns {Promise<{status:'idle'|'paused'|'failed'|'unavailable'|'timeout'|'unknown', detail:string}>}
 */
async function pauseRunningTurn(sessionId, overrides = {}) {
  const deps = { ...RECALL_PAUSE_DEFAULTS, ...(recallPauseDeps ?? {}), ...(overrides ?? {}) }
  const probe = typeof deps.probe === 'function' ? deps.probe : () => callOp('runningState', { sessionId })
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : RECALL_PAUSE_DEFAULTS.timeoutMs
  const pollMs = Number.isFinite(deps.pollMs) && deps.pollMs >= 0 ? deps.pollMs : RECALL_PAUSE_DEFAULTS.pollMs
  // ① 运行中吗？读运行态失败/信封报错 = **未知** ⇒ 不猜、也不去停（保守：不打断一个没能
  //    确认在跑的会话），交给 host 侧 recall 自己的 ensureIdle；只留一条日志。
  let state = null
  try { state = await probe() } catch (error) { return { status: 'unknown', detail: pauseErrorText(error) } }
  if (state && state.ok === false) return { status: 'unknown', detail: pauseErrorText(state.error) }
  if (!runningFlagOf(state)) return { status: 'idle', detail: '' }
  // ② 中断：没有接线（宿主没有客户端会话面）= 不可用 ⇒ 留痕后照常撤回。
  if (typeof deps.interrupt !== 'function') return { status: 'unavailable', detail: '' }
  try {
    const fired = await deps.interrupt(sessionId)
    if (fired && fired.ok === false) return { status: 'failed', detail: pauseErrorText(fired.error) }
  } catch (error) {
    return { status: 'failed', detail: pauseErrorText(error) }
  }
  // ③ 有限等待收尾（cancel 只回"已受理"）。复查失败 ≠ 已停：继续等，直到超时。
  const deadline = now() + timeoutMs
  let polls = 0
  while (now() < deadline && polls < 200) {
    polls += 1
    await sleep(pollMs)
    try {
      const after = await probe()
      if (after && after.ok !== false && !runningFlagOf(after)) return { status: 'paused', detail: '' }
    } catch { /* 复查失败：继续等（deadline 兜底，绝不永久卡住） */ }
  }
  return { status: 'timeout', detail: '' }
}

/** 暂停结果的界面文案键（缺键 = 成功或不需要提示）。 */
const RECALL_PAUSE_NOTICE = {
  failed: 'action.recallPauseFailed',
  unavailable: 'action.recallPauseFailed',
  timeout: 'action.recallPauseTimeout',
}

/**
 * 暂停失败/超时/不可用/未知**不许静默**：渲染器 console.warn + `clientReport`
 * （客户端进入宿主日志的唯一通道，`lib/http.js` 原样打印 `source`），与
 * reportBadgeFailure 同一双出口。诊断绝不抛回点击路径。
 */
function reportRecallPause(sessionId, outcome) {
  const line = `recall-pause ${outcome.status} session=${String(sessionId)} ${outcome.detail || ''}`.trim()
  console.warn(`[dsh-retrace] ${line}`)
  try {
    const sent = callOp('clientReport', { id: name, source: line.slice(0, 200) })
    if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
  } catch { /* diagnostics must never break the click path */ }
}

// ---------------------------------------------------------------------------
// 真正恢复:写后「需重读」信号的消费侧(「当场可见」)
// ---------------------------------------------------------------------------
/**
 * 平台调研结论(**逐字** file:行号;全部为 0.1.7-rc.2 / 2.0.9 现役件):
 *
 *  ① **没有**官方「会话日志重读 / 缓存失效」接口。三条硬证据:
 *     · 宿主 history 路由是 **live-preferred**:`@deepseek-ai/dsh-session-query`
 *       `lib/index.js`
 *         `const live = this.ctx.sessions.get(sessionId);`
 *         `if (live !== void 0) return this.live(live, projectionMode);`
 *       而 `live()` 直接取内存视图(`lib/index.js`:`session.snapshotEvents(...)`)
 *       ⇒ 磁盘上的中和**进不了**宿主内存日志,客户端重新拉页拿回的仍是旧事件。
 *     · 宿主 SessionService 公开面只有 create/prepare/enter/announce/get/list/fork/flush
 *       (`@deepseek-ai/dsh-session` `lib/index.js/1640/1694/1742/1821/1828/1847/1792`),
 *       没有 reload / re-read / invalidate;`detachEntered`(`:1727`)只摘除、不重读。
 *     · 客户端 `sessions` 服务**声明**的会话级刷新只有 `refreshProjections`
 *       (`@deepseek-ai/dsh-cordis-client-runner` `lib/client.js` 的服务目录,
 *       实现 `dsh-api-session-controller/lib/types/client/sessions/service.js`)
 *       与 `refresh()`(= refreshList,`:253-254`)—— 两者都只刷**投影/列表**,不刷事件日志。
 *
 *  ② 客户端**唯一**的「把该会话事件窗口重读一遍」原语 = 官方客户端 Session 类的
 *     `resync()`:`dsh-api-session-controller/lib/types/client/sessions/session.js`
 *     (`openGeneration++` → 丢弃 eventSource → `await this.open()`),
 *     它**未进声明契约**(`lib/types/client/contract/session.js` 只有 `export {}`),
 *     故按"官方实现里真实存在、但非公开声明"使用:**可用即用、取不到就退**。
 *
 * 因此本插件用**两级**「当场可见」,边界如实写在下面:
 *   ① **本地视图账本**(主路径,零平台依赖,恒可用):宿主写成功后,客户端把该 marker
 *      记进 `trueRestoredLedger` ⇒ `RecallMarkerRow` 当帧不再注入隐藏 CSS、动作行不再被
 *      `useShadowed` 抑制 ⇒ 被撤回内容**当帧**重新可见(这正是"真正恢复"的可见后果)。
 *      即:宿主回报写成功之后,本会话视图**必须**当帧不再隐藏该区间(不许等用户切走/重开)。
 *      边界:这是**客户端视图**的修正,不改宿主内存日志;它是"宿主已如实回报写成功"的
 *      下游动作,不代替磁盘事实(磁盘由引擎的写后校验负责)。
 *   ② **官方 resync**(尽力,可失败):`sessions.binding(sessionId).session.resync()`。
 *      边界:宿主 live-preferred ⇒ 热会话(界面正在用)resync 后仍是内存旧事件,由 ① 兜住;
 *      冷会话(宿主未 resume)能从磁盘拿到中和后的日志,视图与磁盘一致。
 *   ③ ①②都不可用/失败 ⇒ `clientReport` 留痕 + 界面**必须**明写「刷新页面/重开会话」这一档
 *      手动兜底(不许静默装作已生效)。
 */
let trueRestoreRereadDeps = null
/** 测试挂载点(真实运行时由 apply 接线:`{ sessions: () => ctx.get('sessions') }`)。 */
export function __setTrueRestoreRereadDeps(deps) { trueRestoreRereadDeps = deps ?? null }

/** 本地「已真正恢复」账本:sessionId → { seqs:Set<number>, ids:Set<string> }。 */
const trueRestoredLedger = new Map()
const trueRestoredListeners = new Set()
function subscribeTrueRestored(listener) {
  trueRestoredListeners.add(listener)
  return () => { trueRestoredListeners.delete(listener) }
}
function trueRestoredOf(sessionId) {
  const key = String(sessionId ?? '')
  if (key === '') return null
  return trueRestoredLedger.get(key) ?? null
}
/**
 * 记下「该会话的这枚 marker 已在日志层被中和」。
 * 规则 = 载体 seq(必给)与 markerId(可选);auditSeq 一并记入(它也被中和,但不影响渲染规则)。
 * 幂等:重复记同一枚不重复通知。
 * @param {string} sessionId
 * @param {{seq?:number, markerId?:string, auditSeq?:number|null}} info
 * @returns {boolean} 是否新增(第一次记下该 marker)
 */
export function markTrueRestored(sessionId, info = {}) {
  const key = String(sessionId ?? '')
  if (key === '') return false
  const seq = Number.isSafeInteger(info.seq) ? info.seq : null
  const markerId = typeof info.markerId === 'string' && info.markerId !== '' ? info.markerId : ''
  if (seq === null && markerId === '') return false
  const entry = trueRestoredLedger.get(key) ?? { seqs: new Set(), ids: new Set() }
  const before = entry.seqs.size + entry.ids.size
  if (seq !== null && Number.isSafeInteger(info.auditSeq)) entry.seqs.add(info.auditSeq)
  if (seq !== null) entry.seqs.add(seq)
  if (markerId !== '') entry.ids.add(markerId)
  trueRestoredLedger.set(key, entry)
  const added = entry.seqs.size + entry.ids.size !== before
  if (added) for (const listener of [...trueRestoredListeners]) {
    try { listener(key) } catch { /* 账本通知失败不打断写路径 */ }
  }
  return added
}
/** 该会话账本里是否已记下这枚 marker(规则:载体 seq 或 markerId 命中)。 */
export function isLocallyTrueRestored(sessionId, node) {
  const entry = trueRestoredOf(sessionId)
  if (entry === null) return false
  const seq = node?.data?.seq
  if (Number.isSafeInteger(seq) && entry.seqs.has(seq)) return true
  const id = typeof node?.data?.markerId === 'string' ? node.data.markerId : ''
  return id !== '' && entry.ids.has(id)
}
/** React 订阅面:账本一变就让该会话的 marker 行重渲染。 */
function useLocallyTrueRestored(sessionId, node) {
  const [, force] = useState(0)
  useEffect(() => subscribeTrueRestored(() => force((x) => x + 1)), [sessionId])
  return isLocallyTrueRestored(sessionId, node)
}

/**
 * 官方客户端会话面重读(`session.resync()`)。失败只以状态返回(不抛),失败/不可用
 * 一律 `clientReport` 留痕(诊断通道见 reportRecallPause 的注释)。
 * @returns {Promise<{status:'reloaded'|'unavailable'|'failed', detail:string}>}
 */
async function rereadSessionView(sessionId) {
  let session
  try {
    const sessions = typeof trueRestoreRereadDeps?.sessions === 'function' ? trueRestoreRereadDeps.sessions() : undefined
    session = typeof sessions?.binding === 'function' ? sessions.binding(sessionId)?.session : undefined
  } catch (error) {
    return { status: 'failed', detail: pauseErrorText(error) }
  }
  if (!session || typeof session.resync !== 'function') return { status: 'unavailable', detail: '' }
  try {
    await session.resync()
    return { status: 'reloaded', detail: '' }
  } catch (error) {
    return { status: 'failed', detail: pauseErrorText(error) }
  }
}

/** 重读结果留痕(renderer console.warn + clientReport;`reloaded` 不刷屏)。 */
function reportTrueRestoreReread(sessionId, outcome) {
  if (outcome.status === 'reloaded') return
  const line = `true-restore-reread ${outcome.status} session=${String(sessionId)} ${outcome.detail || ''}`.trim()
  try { console.warn(`[dsh-retrace] ${line}`) } catch { /* 重读留痕的告警不打断渲染 */ }
  try {
    const sent = callOp('clientReport', { id: name, source: line.slice(0, 200) })
    if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
  } catch { /* diagnostics must never break the click path */ }
}

// ---------------------------------------------------------------------------
// 撤回连带终止派生任务（方案 A）—— 兜底提示的客户端读法
// ---------------------------------------------------------------------------
/**
 * 兜底提示（B）在客户端的**唯一**读法。
 *
 * host 的 recall 结果里只有「枚举到派生任务 且 终止调用失败/超时 且 重试 1 次仍
 * 没停」才会带 `derivedNotice`（唯一产出点：lib/host-core.js 的
 * `derivedStuckNotice`）。正常路径恒为空串 —— 由
 * test/rollback-derived-tasks.test.js 的断言钉住出现次数 = 0。
 * @param {object} value - recall 的 result.value
 * @returns {string} 提示原文；空串 = 不需要提示
 */
export function derivedStuckNoticeOf(value, t) {
  // 新路径：按结构化 derived.stuck + 当前 locale 的字典组装（英文界面不再看到 host 中文）。
  const stuck = value && Array.isArray(value.derived?.stuck) ? value.derived.stuck : null
  if (typeof t === 'function' && stuck !== null && stuck.length > 0) {
    try {
      return derivedStuckNoticeFromStuck(stuck, t)
    } catch { /* t 抛错 ⇒ 落到旧字符串路径（含 CJK 时 generic） */ }
  }
  // 旧宿主只回字符串：无 t 时保持原样（既有调用方/测试）；带 t 且含 CJK ⇒ generic（不外泄中文）。
  const raw = value && typeof value.derivedNotice === 'string' ? value.derivedNotice.trim() : ''
  if (raw === '' || typeof t !== 'function') return raw
  let generic
  try { generic = t('error.generic') } catch { generic = null }
  return isCjkText(raw) ? (typeof generic === 'string' && generic !== '' && generic !== 'error.generic' ? generic : 'Operation failed; please try again') : raw
}

/** 按结构化 `derived.stuck` + 字典组装（t 抛错由调用方兜底）。 */
function derivedStuckNoticeFromStuck(stuck, t) {
  const parts = stuck.map((task) => {
      const id = String(task?.id ?? '')
      const status = typeof task?.status === 'string' && task.status !== '' && task.status !== 'unknown'
        ? task.status
        : t('derived.status.unknown')
      const terminateError = task?.terminateError ? String(task.terminateError) : ''
      // host 的 terminateError 自带中文（「终止能力未装配（…）」「终止调用超时（…ms）」「终止调用被拒」）
      // ⇒ 含 CJK 时改用本地化通用原因（原文只进日志/宿主），英文界面不出现中文。
      let why = ''
      if (terminateError !== '') {
        if (isCjkText(terminateError)) {
          tryLogDerivedTerminateError(id, terminateError)
          why = t('derived.notice.why.generic')
        } else {
          why = t('derived.notice.why', { error: terminateError })
        }
      }
      return task?.kind === 'subagent'
        ? t('derived.notice.subagent', { id, status, why })
        : t('derived.notice.job', { id, status, why })
    })
  return t('derived.notice.head') + parts.join(' ')
}

/** 丢弃的 host 中文 terminateError 原文：可见日志（不抛，不进界面）。 */
function tryLogDerivedTerminateError(id, raw) {
  try { console.warn(`[dsh-retrace] derived terminate error dropped for display (id=${String(id)}): ${String(raw).slice(0, 160)}`) } catch { /* 控制台不可用 */ }
}

/** timeline 读失败信封 → 本地化文案（保留 code：`session-not-found` 等映射码在 zh 界面显示中文）。 */
export function timelineFailureText(result, t) {
  return opFailureText(result?.error?.code, result?.error?.message ?? null, t)
}

/**
 * 派生任务没停 / 撤回写 marker 之后仍有新事件 —— 一律**可见**：
 * 渲染器 console.warn + `clientReport`（客户端进宿主日志的唯一通道），一律留痕；
 * 与 reportRecallPause 同一双出口（诊断不抛回点击路径）。
 */
function reportDerivedTasks(sessionId, line) {
  const text = String(line).slice(0, 300)
  console.warn(`[dsh-retrace] ${text}`)
  try {
    const sent = callOp('clientReport', { id: name, source: text.slice(0, 200) })
    if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
  } catch { /* diagnostics must never break the click path */ }
}

// ---------------------------------------------------------------------------
// Plugin preferences (storage-backed, reactive)
// ---------------------------------------------------------------------------
// The store itself (bounds, migration, write-then-refresh, cross-tab sync) lives
// in ./client-config.js so it can be unit-tested with a fake storage. These
// thin wrappers keep the module-private names other code and tests already use.
const RETENTION_BOUNDS = { min: RETENTION_MIN, max: RETENTION_MAX, step: RETENTION_STEP }

function getConfig() {
  return configStore.get()
}
function setConfig(patch) {
  return configStore.set(patch)
}
function subscribeConfig(listener) {
  return configStore.subscribe(listener)
}
function useConfig() {
  const [, force] = useState(0)
  useEffect(() => subscribeConfig(() => force((x) => x + 1)), [])
  return getConfig()
}

/** resendMessageId -> the exact text that edit replaced (most recent, host-authoritative). */
const editReferences = new Map()

// ---------------------------------------------------------------------------
// Conversation node definitions
// ---------------------------------------------------------------------------
function chatNodeLike(context, kind, anchorSeq, data) {
  return {
    key: context.key,
    kind,
    id: context.id,
    target: 'chat',
    anchorSeq,
    // 【官方源码实证】: `location` 落在 turn/step ⇒ 被 TurnGroups 折进 ProcessGroup（压缩时 hidden）
    //   ⇒ 统一改用**非 turn/step** 定位（官方 contextLocation() 的等价回落 `{kind:'unresolved'}`）:
    //   `rootEntries` 对 `readPosition(...).turn === undefined` 的节点**永远是顶层 flow 条目** ⇒ 不进组、不被隐藏
    location: { kind: 'unresolved' },   // 2026-09-28 回退: matches[0] 优先导致节点消失 ⇒ 恢复原优先级(诊断仍在)
    visibility: 'visible',
    data,
  }
}

/**
 * 「会话可操作性」规则(0.4.131 起):这个会话视图是不是**子代理/子会话**。
 *
 * 实测取证(两条规则都取自官方数据面,不猜 DOM、不读内部身份表):
 *  ① **官方自己就是这么判的**(ui-subagent 里唯一的"这是子代理会话"规则):
 *     `@deepseek-ai/dsh-client-ui-subagent` `lib/client.js`
 *       `if (useSessions((state) => state.byId[sessionId]?.origin === "subagent")) return null;`
 *     —— 用于隐藏「打开子代理目录」动作。数据面 = 客户端会话列表快照,由
 *     `dsh-api-session-controller/lib/types/client/sessions/service.js`
 *     (`origin: 'subagent'`;另一条写入点 `:555-556` 同时给 `parentId`/`origin`)
 *     写入;而该行在会话被 retain 时**必定存在**:
 *     `.../sessions/service.js`
 *     (`if (this.list.getSnapshot().byId[id] === undefined && this.manager.subagentAddress(id) !== undefined) this.projectList()`),
 *     且 `resolveTarget` 在 retain 之前已 `this.addresses.set(id, address)`
 *     (`.../sessions/manager.js`)。
 *  ② 客户端会话快照的 `subagent` 字段(官方 `buildSnapshot` 产出:
 *     `.../sessions/session.js`,`subagent: this.address === undefined ? null : {...}`),
 *     官方读法:`dsh-client-ui-subagent` `lib/client.js`
 *     (`useSession((session) => session.subagent?.address)`)与 `:930`
 *     (`const subagent = owner.session?.subagent`)。
 *
 * 反例(不得误判):普通会话 `origin` 缺省、`session.subagent === null`
 * (无 address 时官方恒给 null)⇒ 返回 false。**只看 `origin`/`subagent` 两个官方字段**,
 * 刻意**不看** `parentId`/`parentSession` —— fork 出来的普通会话也带父会话血缘,
 * 拿它当子代理规则会误藏主会话的编辑入口。
 * 标准 prop 缺失(旧宿主/单测直调)⇒ 返回 false(保持既有行为,不误藏)。
 *
 * @param {{sessionId?:string, useSessions?:Function, useSession?:Function}} view
 * @returns {boolean} true = 子代理会话(general不出现)
 */
export function isSubagentSessionView({ sessionId, useSessions, useSession } = {}) {
  const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
  if (id === '') return false
  try {
    if (typeof useSessions === 'function') {
      const row = useSessions((state) => state?.byId?.[id])
      if (row?.origin === 'subagent') return true
    }
  } catch { /* 服务/快照形状不认识:不判(保持既有行为) */ }
  try {
    if (typeof useSession === 'function') {
      const subagent = useSession((session) => session?.subagent)
      if (subagent !== undefined && subagent !== null) return true
    }
  } catch { /* 同上 */ }
  return false
}

/** One small action row per user-sent message (edit / recall). */
const userActionsDefinition = {
  kind: 'retrace-actions',
  target: 'chat',
  match: (event) => (
    event.type === 'user/message'
    // rc.2 下普通追加可能**不再显式**携带 surfaceOp:'append' ⇒ 缺省也按 append 处理
    && (event.surfaceOp === 'append' || event.surfaceOp === undefined)
    // 一并接受 **goal 注入轮**(source.kind='goal'，实测 177 例，同样带 id/content)
    && (event.data.source?.kind === 'user' || event.data.source?.kind === 'goal')

      ? { id: String(event.data.id), role: 'start' }
      : null
  ),
  start: (_context, match) => {
    const event = match.event
    return {
      seq: event.seq,
      time: event.time,
      messageId: String(event.data.id),
      content: event.data.content,
    }
  },
  update: (context) => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null
    // 回退(第二次): 实测 anchorSeq=…5 **仍不可见** ⇒ 小数锚点在 rc.2 被渲染器丢弃(或落到不可见处) ⇒ 恢复整 seq(至少"命令组内可见")
    // 回退(第3次): 锚点是"位置猜测"，改为**先分析后改** ⇒ 先回到已知可见的整 seq
    // 【依据官方源码】: 折组规则 `anchorSeq >= processStartSeq(=该轮首条用户消息 seq)`
    //   ⇒ 自建 kind 会被折进 turn-process 组(命令块)。官方 ship 的解法是 **anchorSeq = seq - .1**
    //   （dsh-client-ui-goal/lib/client.js，编目 key:'command-input'）⇒ 逃出折组、落在消息上方/紧邻。
    // 真因:
    //   官方 `processMember = !准入清单.has(kind) && **anchorSeq >= processSpec.processStartSeq**(=该轮首条用户消息 seq) && …`
    //   官方 `processHidden = foldable && processMember && !processOpen` ⇒ **已完成压缩的轮里，字段行整行 hidden**
    //   ⇒ 我方 kind 不在准入清单、且锚点 = 该用户消息 seq(**恰好等于** processStartSeq) ⇒ 每一轮都算字段行
    //   ⇒ 只有"还在进行中、未压缩"的最新一轮看得见按钮 —— 与现场现象**逐字吻合**。
    //   官方 ship 的逃生配方（dsh-client-ui-goal 的 command-input）: **anchorSeq = seq - .1**（严格小于 processStartSeq）
    //   ⇒ processMember=false ⇒ 压缩轮里也可见；配合 location={kind:'unresolved'}（顶层条目）⇒ 落在气泡上方。
    // 正解（依据官方规则 + 现场反例）:
    //   ★ 关键更正: `processStartSeq = **turn/start.seq**`（早于 user/message 的 seq！现场 turn/start=0、user=2）
    //     ⇒ 我用 `userSeq - 0.1` **仍然是 processMember** ⇒ 压缩轮里照样被藏（这就是"有些消息没有按钮"的主因）。
    //   ★ 正确组合: ① `location = {kind:'unresolved'}`（非 turn/step）⇒ `nodeTurn()` 无 ⇒ `processWindowReady=false`
    //        ⇒ **processMember 恒 false** ⇒ 永不被折组隐藏（与锚点无关）
    //     ② 锚点取 `seq + 0.1`（**排在气泡之后**）⇒ 满足"贴消息、在下方"的展示诉求
    const node = chatNodeLike(context, 'user-actions', context.state.seq, context.state)
    // 【正解·依据官方源码】:
    //   · 折组/隐藏的**唯一触发条件**是 `readPosition(...).turn !== undefined`（即 location 落在 turn/step）
    //     ⇒ `TurnGroups.rebuild` 把非 INDEPENDENT 的 turn/step 节点塞进 pending ⇒ 合成 ProcessGroup ⇒ 压缩时 processHidden
    //   · **`location = {kind:'session'}` ⇒ 永远是独立 root 条目**（chat:10857-10868 rootEntries），**不进组、不被隐藏**
    //   · 排序 = (anchorSeq, rank, originalAnchor, key.localeCompare)（chat:8205-8213）
    //     ⇒ 取 `anchorSeq = 该用户消息 seq`（= 用户节点自身锚点）⇒ 与用户节点并列，靠 key 比对定序:
    //       我们 = `15:retrace-actions…`，用户 = `13:input-message…` ⇒ `'5' > '3'` ⇒ **紧随用户气泡之后、work 披露行之前** ✅
    //   （这就是"紧贴消息"；且**不碰官方 user 渲染**，无顶替风险）
    return node
    // 一次性诊断(同一现场后续): rc.2 把我们这行归进了"命令组"(展开才见) ⇒
    // 先看清 location/anchorSeq 的**实际值**再改归组(先证据后改)。
    try {
      const g = globalThis
      if (g.__dshRetraceLocDiag !== true) {
        g.__dshRetraceLocDiag = true
        const brief = (x) => { try { return JSON.stringify(x ?? null).slice(0, 60) } catch { return '?' } }
        callOp('clientReport', { id: 'loc-diag', source: `retrace-actions 归组诊断: anchorSeq=${String(node.anchorSeq)}｜node.location=${brief(node.location)}｜start.location=${brief(context.start?.location)}｜match[0].location=${brief(context.matches?.[0]?.location)}｜turn=${brief(context.start?.turn ?? context.turn)}｜step=${brief(context.start?.step ?? context.step)}`.slice(0, 180) })
      }
    } catch { /* 诊断失败不影响渲染 */ }
    return node
  },
}

/**
 * The "original input" reference block for an edit re-send. Anchored just
 * before the message (`seq - 0.5`) so it renders directly ABOVE the new
 * input; the action buttons stay below the bubble in `user-actions`.
 */
const userReferenceDefinition = {
  kind: 'retrace-reference',
  target: 'chat',
  match: (event) => (
    event.type === 'user/message'
    // rc.2 下普通追加可能**不再显式**携带 surfaceOp:'append' ⇒ 缺省也按 append 处理
    && (event.surfaceOp === 'append' || event.surfaceOp === undefined)
    && event.data.source?.kind === 'user'

      ? { id: `ref:${String(event.data.id)}`, role: 'start' }
      : null
  ),
  start: (_context, match) => {
    const event = match.event
    return {
      seq: event.seq,
      time: event.time,
      messageId: String(event.data.id),
      content: event.data.content,
    }
  },
  update: (context) => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null
    return chatNodeLike(context, 'retrace-reference', context.state.seq - 0.1, context.state)
  },
}

function markerOpFromId(id) {
  for (const p of MARKER_PREFIXES) {
    // 取消标记(0.4.124 撤销撤回)必须**先于**其它 op 判:它挂在同一个 `retrace-`
    // 前缀上,前缀规则是 `startsWith(`${p}-unhide-`)` ⇒ 不与 recall/edit/… 相撞。
    // 与该规则成对的宿主侧同口径:lib/host-core.js 的 markerOpOfMarkerId
    // (两处各自持有,test/unhide.test.js 钉住相等)。
    if (id.startsWith(`${p}-unhide-`)) return 'unhide'
    if (id.startsWith(`${p}-recall-`)) return 'recall'
    if (id.startsWith(`${p}-edit-`)) return 'edit'
    if (id.startsWith(`${p}-regenerate-`)) return 'regenerate'
    // 回档 marker(rollback execute 写 `retrace-restore-*`)。此前不认 ⇒ 落到兜底
    // 'edit',界面把回档显示成「已编辑此消息并重新发送」。
    if (id.startsWith(`${p}-restore-`)) return 'restore'

  }
  return 'edit'
}

/**
 * The recall/edit/regenerate marker node. Renders a notice row and injects CSS
 * that hides every shadowed message row (they stay in the durable log as an
 * audit trail but disappear from the flow, so view and model context agree).
 * Legacy-prefix markers (written under a renamed-away plugin name) render as
 * annotations only: their shadowed ranges are never hidden, so a rename can
 * never make previously visible content disappear.
 */
const recallMarkerDefinition = {
  kind: 'recall-marker',
  target: 'chat',
  match: (event) => {
    // 取消标记(撤销撤回,0.4.124)**先判**:它是单段 `surfaceOp:'append'`
    // (不是 replace)⇒ 不能落在下面的 `isReplacementSurfaceEvent` 门后面,否则
    // 取消标记永远没有节点、恢复显示不会持久(见 isUnhideMarkerEvent 的注释)。
    if (isUnhideMarkerEvent(event)) {
      return { id: `marker:${String(event.data.id)}`, role: 'start' }
    }
    if (!isReplacementSurfaceEvent(event)) return null
    if (event.type === 'assistant/message') {
      const id = event.data?.message?.id
      if (!isMarkerId(id)) return null
      return { id: `marker:${id}`, role: 'start' }
    }
    // 两段结构的第 2 段:user/message + replace + 我方 marker id
    // (规则来自 lib/marker-carrier.js,不在客户端另写一份)。
    if (isCarrierMarkerEvent(event)) {
      return { id: `marker:${String(event.data.id)}`, role: 'start' }
    }
    // Compaction checkpoints are user/message replaces with the official
    // `plugin: compact` source. They are NOT our markers, but their shadow
    // range tells us which messages were compacted away — used ONLY to hide
    // the edit/recall entries for those messages (compacted rows are handled
    // by the engine itself, so the checkpoint marker renders nothing and
    // never injects hide rules).
    if (event.type === 'user/message' && isCompactCheckpoint(event.data?.source)) {
      return { id: `marker:compact:${event.seq}`, role: 'start' }
    }
    return null
  },
  start: (_context, match, reader) => {
    const event = match.event
    const compact = event.type === 'user/message' && isCompactCheckpoint(event.data?.source)
    // 载体两形态:旧形态 id 在 data.message.id,两段结构在 data.id。
    const id = compact ? '' : String(event.data?.message?.id ?? event.data?.id ?? '')
    const legacy = !compact && isLegacyMarkerId(id)
    const unhide = !compact && event.data?.op === 'unhide'
    // 被遮蔽 seq 的取值口径收敛到 marker-carrier（两段结构的顶层数组首项是审计
    // seq，须截掉）。顶层 provenance 被事件管道剥掉/截断时，客户端**只能**按 kind 取
    // 相邻上下文（reader 没有"按 seq 取任意事件"的接口）⇒ 回落到第 1 段审计上下文，
    // 再走同一个规则（区间与载体逐值相等才采用，否则视为他人写的审计段）。
    const fromProvenance = carrierShadowedSeqs(event)
    const audit = typeof reader?.previous === 'function' ? reader.previous(AUDIT_CONTEXT_KIND) : undefined
    const fromAudit = shadowedSeqsOfAudit(audit?.state, event)
    // 取消标记**不遮蔽任何节点**(它没有区间;即使顶层被剥,也绝不回落到审计上下文
    // —— 那是别的 marker 的审计段,拿它当"被遮蔽集合"会凭空隐藏内容)。
    const shadowed = (legacy || unhide) ? [] : (fromProvenance.length > 0 ? fromProvenance : fromAudit)
    return {
      seq: event.seq,
      time: event.time,
      // marker id:取消标记的取消目标可能以 id 形式写入(读端宽进)⇒ 节点上要能取到 id。
      // ⚠️ 字段名用 `markerId` 而不是 `id`:state 会成为 node.data,`id` 是框架
      // 匹配/去重可能读的通用字段(marker 节点的身份由 `match.id` 承载),不占用它。
      markerId: id,
      op: compact ? 'compaction' : markerOpFromId(id),
      legacy,
      compact,
      // 取消标记的取消目标(seq 或 id;见 cancelsOf)。
      cancels: unhide ? cancelsOf(event) : null,
      // Legacy/compact markers never hide: their shadowed range is kept for
      // the action-row suppression check (useShadowed) but empty for legacy
      // so no row is hidden and no action row is suppressed for legacy
      // markers (rename must never make visible content disappear).
      shadowedSeqs: shadowed,
      // ── 遮蔽序列的**来源账本**(0.4.124-fix)────────────────────────────────
      // 隐藏键与 notice 的 count 都由 hide-plan 侧按同一份账本解析(见 client.js
      // `shadowedSeqsFor`),所以把「解析用得到的一切」记在节点上,而不是让 plan 再猜一次:
      //  · `auditSeq`          —— 配对审计段(`compaction/prune`)的 seq;拿不到 = null。
      //    客户端**没有**「按 seq 取任意事件」的接口(uiConversation.events 只有 register;
      //    审计段是 log-only、不产出 view node)⇒ 这个 seq 只能在此处从
      //    `AUDIT_CONTEXT_KIND` 上下文读出,plan 侧据此如实上报"配对审计是否可达"。
      //  · `auditShadowedSeqs` —— 审计段自己的 `data.shadowedSeqs`(官方合法字段)。
      //    与 `shadowedSeqs` 分开存:后者是"用的那档"(provenance 优先),前者是
      //    "配对审计的原始口径" —— 顶层 provenance 被剥时它是唯一非 `slice(1)` 的来源。
      //  · `shadowedRange`     —— `surfaceOp` 的严格区间(spanRangeOf:v0/v3 双形状、
      //    键数精确 3);仅作**最后兜底**(①②都拿不到集合时按区间展开连续整数)。
      auditSeq: Number.isSafeInteger(audit?.startSeq)
        ? audit.startSeq
        : (Number.isSafeInteger(audit?.matches?.[0]?.event?.seq) ? audit.matches[0].event.seq : null),
      auditShadowedSeqs: fromAudit,
      shadowedRange: spanRangeOf(event.surfaceOp),
      // 业务溯源改由区间起点派生（editor.targetSeq 已不再落盘）；旧形态仍读 editor。
      // 与 host 侧同一实现：lib/marker-carrier.js 的 carrierTargetSeq（v0/v3 双形状 +
      // 键数/op 校验都在那里，客户端不再另写一份取值）。
      targetSeq: carrierTargetSeq(event),
      // 原文不再随载体存储（读端按需派生）⇒ 新形态此处为空：编辑「原输入」行改由
      // 本次会话内的 editReferences 映射提供，跨会话回看走恢复视图（展开逐字回填）。
      text: event.data?.editor?.text,
    }
  },
  update: (context) => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null
    return chatNodeLike(context, 'recall-marker', context.state.seq, context.state)
  },
}

/**
 * 测试入口：客户端 marker 定义本体（`start` 的第三参 = conversation reader，
 * 用例据此复现「顶层 provenance 被剥 ⇒ 回落审计上下文」的读端路径）。
 */
export const __recallMarkerDefinition = recallMarkerDefinition


// ---------------------------------------------------------------------------
// Shared selector helpers
// ---------------------------------------------------------------------------
function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** The durable seq of the finalized assistant message with `messageId`. */
function useMessageSeq(useChat, messageId) {
  return useChat((snapshot) => {
    for (const node of snapshot.nodes.values()) {
      if (node.kind === 'assistant-step' && node.data?.finalNode?.messageId === messageId) {
        return node.data.finalNode.seq
      }
    }
    return undefined
  })
}

/**
 * Safety guard: a SINGLE marker that would hide more than this share of the
 * conversation's rows is refused (the marker renders as a notice only, and an
 * explicit hint explains why). Ordinary recalls/edits shadow a few rows and
 * always hide — the guard only ever trips on whole-surface operations such as
 * "edit, start a fresh conversation". History must never silently vanish.
 *
 * Note (0.4.3 regression, fixed): the previous UNION-wide guard degraded EVERY
 * marker (including fresh recalls) once the session's markers collectively
 * covered >40% of the rows — recall/edit silently stopped hiding. The guard is
 * per-marker again; a stacked-edit session still hides each replaced round,
 * and a visible hint reports how much history is hidden in total.
 */
const SHADOW_SAFETY_RATIO = 0.4

/**
 * 短会话豁免阈值（问题 B 的 client 侧另一半；
 * 09-01 
 * 小会话撤回/编辑 2-4 条消息就 >40%，被误判为「大范围操作」降级为不隐藏
 * 。
 * 与 host 侧 ROLLBACK_MIN_SURFACE=20（surface 节点）同源：短会话豁免只在
 * 大会话按比例判定。20 行 ≈ 10 轮 ≈ 20 条消息，正常撤回/编辑远小于此。
 */
const SHADOW_MIN_ROWS_FOR_RATIO = 20

/** 40% 降级判定（短会话豁免版）：行数足够大才按比例判定。 */
function shadowDegraded(keys, rowCount) {
  return keys !== null && rowCount > SHADOW_MIN_ROWS_FOR_RATIO && keys.length / rowCount > SHADOW_SAFETY_RATIO
}

/**
 * 整数 seq 过滤(遮蔽列表的唯一入口口径:坏值一律丢弃,NaN/字符串不进 Set)。
 * @returns {number[]}
 */
function intSeqsOf(value) {
  return Array.isArray(value) ? value.filter((seq) => Number.isSafeInteger(seq)) : []
}

/** 快照里是否有节点锚在 `seq`(诊断用:"拿到集合却没有行"到底是窗口问题还是形状问题)。 */
function nodeAtSeqIn(nodes, seq) {
  for (const node of nodes.values()) {
    if (node.kind === 'recall-marker') continue
    if (node.anchorSeq === seq) return node
    if (node.data?.seq === seq) return node
  }
  return undefined
}

/**
 * 一条 marker 的**被遮蔽序列 + 来源**(0.4.124-fix)。隐藏键与 notice 的 count 都吃这个
 * 返回值 ⇒ 两者**同源**;`hidePlanOf` 只调它一次。
 *
 * 优先级(全部逐条落在下面的分支里):
 *  ① `marker.data.shadowedSeqs` —— 读端已归一化的结果(marker `start()` 里
 *     `carrierShadowedSeqs`(顶层 provenance,截掉审计引导项)/`shadowedSeqsOfAudit`
 *     (相邻审计上下文)二选一)。非空即用,旧 carrier 形状行为逐字节不变。
 *  ② **配对审计事件** —— 审计段 seq 与它的 `data.shadowedSeqs` 由 marker `start()`
 *     记在节点上(`auditSeq`/`auditShadowedSeqs`,见那里的注释:客户端没有按 seq 取
 *     任意事件的接口,审计段也不产出 view node)。这里**先按 seq 在 nodes 里找**该审计
 *     事件(万一宿主/其他插件给它建了 view node),找不到就用节点上记的那份上下文副本
 *     ——两者是**同一个事件**,不是"猜"。
 *     ⛔ 不用 `sourceEventSeqs.slice(1)`:顶层数组被截断(缺区间起点)时那是不完整的
 *     (test/carrier-reader.test.js 情形 4 钉住这条)。
 *  ③ `shadowedRange`(`surfaceOp` 严格区间)展开连续整数 —— 最后兜底。语义上与官方面
 *     一致:区间内的面节点都被这次 replace 换出去了(重叠区间内的行由更早的 marker 负
 *     责,键进同一个 Set(重复无害))。此时 `labelCount` 用**实际命中行数**,不拿区间
 *     长度冒充"消息条数"。
 *
 * ⛔ legacy 老前缀标记一律不隐藏(重命名不改变已可见内容)⇒ 直接返回空集。
 *
 * @returns {{seqs:number[], source:'marker-data'|'paired-audit'|'surface-op'|'legacy'|'none',
 *   auditSeq:number|null, auditSeqsAvailable:boolean, auditNodeAvailable:boolean,
 *   range:boolean, labelCount:number|null}}
 */
function shadowedSeqsFor(marker, nodes) {
  const data = marker?.data ?? {}
  // ⛔ legacy 豁免:与组件层 `legacy ? null` 同一规则(这里先短路,免得 ③ 把老 marker
  //    的区间也展开成隐藏键 —— 那正是"重命名后内容凭空消失"的故障形态)。
  if (data.legacy === true) {
    return { seqs: [], source: 'legacy', auditSeq: null, auditSeqsAvailable: false, auditNodeAvailable: false, range: false, labelCount: 0 }
  }
  const auditSeq = Number.isSafeInteger(data.auditSeq) ? data.auditSeq : null
  // ① 归一化后的遮蔽列表(两段载体 / 旧形态 data.shadowedSeqs)
  const normalized = intSeqsOf(data.shadowedSeqs)
  if (normalized.length > 0) {
    return { seqs: normalized, source: 'marker-data', auditSeq, auditSeqsAvailable: false, auditNodeAvailable: false, range: false, labelCount: normalized.length }
  }
  // 配对审计事件是否在 nodes 里按 seq 找得到(诊断;当前基座里审计段是 log-only、不产出
  // view node ⇒ 一般为 false;**那不是错误**,见 start() 里的注释)。只在 ① 拿不到时才扫,
  // 正常路径(① 命中)不做这次 O(nodes) 扫描。
  const auditNode = auditSeq === null ? undefined : nodeAtSeqIn(nodes, auditSeq)
  const auditNodeAvailable = auditNode !== undefined
  // ② 配对审计事件:先按 seq 找它的 view node,再回落到节点上记的审计上下文副本
  //    (`auditShadowedSeqs`)—— 同一个事件的两种可达形态,都不是猜。
  const fromNode = intSeqsOf(auditNode?.data?.shadowedSeqs)
  if (fromNode.length > 0) {
    return { seqs: fromNode, source: 'paired-audit', auditSeq, auditSeqsAvailable: true, auditNodeAvailable, range: false, labelCount: fromNode.length }
  }
  const fromContext = intSeqsOf(data.auditShadowedSeqs)
  if (fromContext.length > 0) {
    return { seqs: fromContext, source: 'paired-audit', auditSeq, auditSeqsAvailable: true, auditNodeAvailable, range: false, labelCount: fromContext.length }
  }
  // ③ surfaceOp 区间展开(最后兜底;此时配对审计没给出任何列表 ⇒ auditSeqsAvailable=false)
  const range = data.shadowedRange
  if (range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) && range.end >= range.start) {
    const seqs = []
    for (let seq = range.start; seq <= range.end; seq += 1) seqs.push(seq)
    return { seqs, source: 'surface-op', auditSeq, auditSeqsAvailable: false, auditNodeAvailable, range: true, labelCount: null }
  }
  // 三档都拿不到集合(例如顶层被剥 + 审计上下文不可达 + 无区间)⇒ 空集,如实上报。
  return { seqs: [], source: 'none', auditSeq, auditSeqsAvailable: false, auditNodeAvailable, range: false, labelCount: 0 }
}

/**
 * The Turn a chat node belongs to — read from the host's OWN location index
 * (`location.turn.turn`; `@deepseek-ai/dsh-client-ui-chat/lib/client.js`
 * `locationCoordinates`) — the very object whose `.end.data.reason` the official
 * turn-process row renders from. `data.turn` carries the same number on the
 * turn-scoped states (turn-process / assistant-step / turn-tail) and is the
 * fallback when `location` is absent.
 * @returns {number|null} null = the node has no Turn affinity (session rows).
 */
function turnOfChatNode(node) {
  const located = node?.location?.turn?.turn
  if (Number.isSafeInteger(located)) return located
  const declared = node?.data?.turn
  return Number.isSafeInteger(declared) ? declared : null
}

/**
 * Chat-node kinds that are NOT a Turn's content: the official `lastContent()`
 * skips exactly these two when it answers "what is this Turn's last content
 * row" (`@deepseek-ai/dsh-client-ui-chat/lib/client.js`) — keep this rule
 * on the same definition of "content" instead of inventing a second one.
 */
const TURN_NON_CONTENT_KINDS = new Set(['turn-process', 'turn-tail'])

/**
 * Chat-node kinds contributed by THIS plugin — the three definitions registered
 * at the bottom of this file (`retrace-actions` / `retrace-reference` /
 * `recall-marker`). None of them is content of a Turn, whatever `location` the
 * host hands them (today: `{kind:'unresolved'}`).
 *
 * ⚠️ 与 `PLUGIN_PSEUDO_KINDS` **分开**声明:后者进的是 40% 遮蔽比例判定的**分母**,
 * 动它会改该判定(超出本缺陷范围)。
 */
const PLUGIN_OWNED_KINDS = new Set(['retrace-actions', 'retrace-reference', 'recall-marker'])

/**
 * Every chat-node key that should disappear when `shadowedSeqs` are recalled:
 * the shadowed message rows themselves, plus the per-turn action row (copy /
 * feedback / branch) when its finalized assistant reply is among them.
 *
 * 0.4.127 — 轮级行(turn-process)也在这里产出键。用户报的现场(展示层残留):
 * 撤回一个**被中止的轮**之后,聊天里仍留着「已停止」+ 它下面那条细线。原因是
 * 那行不是按面节点锚定的:
 *   · 官方 `turnProcessDefinition.buildViewNode` 用
 *     `anchorSeq = data.controlAnchorSeq + CHAT_SYNTHETIC_SEQ_OFFSETS.processControl`
 *     (`dsh-client-ui-chat/lib/client.js`;offset = **-0.1**,同文件 :7119-7125),
 *     而 `controlAnchorSeq` 取自 `processEvidence()`(9918-9931)——assistant/attempt /
 *     tool/call / llm/retry 这些**不产生面节点**的事件,拿不到证据时回落到
 *     `turn.start.seq`(`processSpec`,:9959)⇒ 合成锚点**永远不在** `shadowedSeqs`
 *     (面节点列表)里 ⇒ 整轮内容都被遮蔽时,这行留成残留,并由
 *     `turn.end.data.reason.kind === 'aborted'` 渲染成「已停止」(6169)加底边
 *     (6130 的 `IfZI0W_root{border-bottom:.5px solid …}`)。
 * 规则(最小误伤):该轮**有内容行**,且这些内容行**全部**被遮蔽 ⇒ 连头一并藏。
 * 未遮蔽的轮、只遮了一部分的轮,一律不动(见 test/client-turn-process-hide.test.js
 * 的负向用例)。键进的是同一个集合 ⇒ CSS 注入 /「恢复显示」取消 / 40% 遮蔽比例判定全部沿用
 * 既有链路(撤销撤回后该行随内容一起回来),不新增机制。
 *
 * @returns {{keys:string[], rowKeys:string[]}|null} null = 一个键都产不出。
 *   `keys` 全量(含轮级表头,进 CSS);`rowKeys` 只含被遮蔽 seq 命中的行
 *   (进 40% 遮蔽比例判定与「已撤回 N 条消息」的 count,见 hidePlanOf)。
 */
function hiddenKeysFor(shadowedSeqs, nodes) {
  if (!Array.isArray(shadowedSeqs) || shadowedSeqs.length === 0) return null
  const hidden = new Set(shadowedSeqs)
  const keys = []
  const rowKeys = []
  const processKeys = new Set()
  // 轮级行与其轮内内容行的账本(判定「整轮被遮蔽」只需这两个计数)。
  const processNodes = []
  const turnRows = new Map()
  for (const node of nodes.values()) {
    if (node.kind === 'recall-marker') continue
    let covered = false
    if (node.kind === 'turn-tail') {
      // `closing` is the finalized assistant-step *data*; the message seq
      // lives on its `finalNode` (matching how the app reads `closing.finalNode.seq`).
      const closingSeq = node.data?.closing?.finalNode?.seq
      covered = typeof closingSeq === 'number' && hidden.has(closingSeq)
    } else if (node.kind === 'tool-call') {
      // Tool rows anchor at the tool/call event seq, which is a log-only
      // event and never a surface node, so it cannot appear in shadowedSeqs.
      // Match the settled result's surface seq (root.seq) instead.
      const resultSeq = node.data?.root?.seq
      covered = typeof resultSeq === 'number' && hidden.has(resultSeq)
    } else if (typeof node.anchorSeq === 'number') {
      // Pseudo rows anchor at HALF seqs to order before their message
      // (retrace-reference uses `seq - 0.5`); the shadow set holds whole
      // seqs, so map the anchor back to its integer seq before matching —
      // otherwise the original-input reference survives the message it
      // belongs to (visible residue after an edit).
      const anchored = node.anchorSeq % 1 === 0 ? node.anchorSeq : Math.ceil(node.anchorSeq)
      covered = hidden.has(anchored)
    }
    if (covered) {
      keys.push(node.key)
      // 轮级表头的键**不**进 rowKeys(它不是被某个 seq 命中的行;见 hidePlanOf 的注释)。
      if (node.kind === 'turn-process') processKeys.add(node.key)
      else rowKeys.push(node.key)
    }
    // ── 轮内内容行账本(只统计「真会渲染出来的内容行」)──────────────────────
    if (TURN_NON_CONTENT_KINDS.has(node.kind)) {
      if (node.kind === 'turn-process') processNodes.push(node)
      continue
    }
    if (PLUGIN_OWNED_KINDS.has(node.kind)) continue
    // 官方可见性规则(`isVisibleChatNode`,:7650 要求 `visibility === 'visible'`)。
    // 这里只在**显式**标 `hidden` 时排除:缺该字段的手写/第三方节点按「会渲染」计,
    // 判定方向取安全侧 —— 宁可少藏一个表头,也不能把仍有可见内容的轮的表头藏掉。
    if (node.visibility === 'hidden') continue
    if (typeof node.anchorSeq !== 'number') continue
    const turn = turnOfChatNode(node)
    if (turn === null) continue
    const entry = turnRows.get(turn) ?? { rows: 0, hiddenRows: 0 }
    entry.rows += 1
    if (covered) entry.hiddenRows += 1
    turnRows.set(turn, entry)
  }
  for (const node of processNodes) {
    const turn = turnOfChatNode(node)
    if (turn === null) continue
    const entry = turnRows.get(turn)
    if (entry === undefined || entry.rows === 0) continue
    if (entry.hiddenRows !== entry.rows) continue
    if (processKeys.has(node.key) || rowKeys.includes(node.key)) continue
    keys.push(node.key)
    processKeys.add(node.key)
  }
  if (keys.length === 0) return null
  return { keys, rowKeys }
}

/**
 * Hide plan (0.4.3 → per-marker): one snapshot pass computes every marker's
 * hidden keys and applies the safety guard to each marker INDEPENDENTLY. A
 * single normal recall/edit hides its replaced round (a few rows ≪ the
 * threshold); only a marker that would hide most of the history by itself
 * (e.g. "start a fresh conversation") degrades to notice-only. The plan also
 * reports the collective ratio so the UI can hint when stacked edits hide a
 * large share of the conversation.
 */
const EMPTY_HIDE_PLAN = Object.freeze({
  hiddenFor: () => null,
  planFor: () => null,
  unionRatio: 0,
  rowCount: 0,
  firstMarkerKey: null,
  // 诊断字段 —— 用于区分"snapshot 里
  //   没有 marker"(markerCount=0) 与"marker.key 对不上"(markerCount>0 但 planKeys 不含该 key)。
  markerCount: 0,
  planKeys: [],
  // 「该隐藏却没隐藏」的判定结果(消费侧读它上报,见
  //   judgeAndReportHideMiss)。空计划恒空数组 —— 消费侧不用再判 `markers.length===0`。
  missDetails: [],
  // 被取消的 marker 数(诊断用;取消标记把隐藏效果撤掉,不计入 union/hiddenRowKeys)。
  cancelledCount: 0,
  // No live marker ⇒ nothing is hidden, whatever the nodes are.
  isSeqHidden: () => false,
})

/**
 * Plugin pseudo-node kinds never represent a real conversation row; they must
 * not count toward the safety-ratio denominator (0.4.x review: counting them
 * diluted the 40% guard to ~55-68% of real rows).
 */
const PLUGIN_PSEUDO_KINDS = new Set(['user-actions', 'retrace-reference', 'recall-marker'])

/** Count only REAL conversation rows (excludes the plugin's pseudo nodes). */
function realRowCount(nodes) {
  let count = 0
  for (const node of nodes.values()) {
    if (typeof node.anchorSeq === 'number' && !PLUGIN_PSEUDO_KINDS.has(node.kind)) count += 1
  }
  return count
}

// Module-level memo: the conversation snapshot reference is stable between
// events, so the hide plan (O(nodes) per pass) is computed once per snapshot
// and shared by every marker row AND every `useSeqHidden` row — same object
// reference → no re-render storm (0.4.x review: each marker row recomputed the
// whole table every snapshot).
let hidePlanCacheSnapshot = null
let hidePlanCacheValue = null

/**
 * Build (or reuse) the per-snapshot hide plan.
 *
 * `isSeqHidden(seq)` answers the SAME question the old per-row `rowHiddenByKey`
 * scan did — "the first non-marker node anchored at `seq` is hidden by some
 * non-degraded marker" (degraded markers hide nothing; compact markers never
 * enter `markers`) — but from this ONE plan. Routing `useSeqHidden` through the
 * plan removes the O(rows × markers × nodes) rescan that ran for every row on
 * every snapshot (measured before this: 500 rows/5 markers ≈ 6 ms,
 * 2000/20 ≈ 346 ms, 3000/30 ≈ 1.6 s per pass; the hook path only became live
 * once the action rows actually rendered).
 */
function hidePlanOf(snapshot) {
  if (hidePlanCacheSnapshot === snapshot) return hidePlanCacheValue
  const nodes = snapshot.nodes
  const rowCount = realRowCount(nodes)
  const markers = []
  // 取消标记(撤销撤回,0.4.124)先收集:它的 `cancels` 指向的 marker 的**全部隐藏键**
  // 都要从本计划里减掉(hiddenRowKeys / union / 该 marker 的 keys)。
  const cancelledSeqs = new Set()
  const cancelledIds = new Set()
  for (const node of nodes.values()) {
    if (node.kind !== 'recall-marker' || node.data?.op !== 'unhide') continue
    const targets = cancelsOf({ data: node.data })
    for (const seq of targets.seqs) cancelledSeqs.add(seq)
    for (const id of targets.ids) cancelledIds.add(id)
  }
  for (const node of nodes.values()) {
    if (node.kind !== 'recall-marker' || node.data?.compact) continue
    // 取消标记自己**不隐藏任何东西**(它是 append 的单段留痕)⇒ 不进 markers:
    // 否则它会污染 firstMarkerKey / planKeys(诊断),并让"无键"看起来像 hide-miss。
    if (node.data?.op === 'unhide') continue
    markers.push(node)
  }
  if (markers.length === 0) {
    hidePlanCacheSnapshot = snapshot
    hidePlanCacheValue = EMPTY_HIDE_PLAN
    return hidePlanCacheValue
  }
  const plans = new Map()
  const union = new Set()
  const hiddenRowKeys = new Set()
  // 「该隐藏却没隐藏」的证据(消费侧上报用;判定从 RecallMarkerRow 搬到这里)。
  const missDetails = []
  let cancelledCount = 0
  for (const marker of markers) {
    const cancelled = cancelledSeqs.has(marker.data?.seq)
      || (typeof marker.data?.markerId === 'string' && cancelledIds.has(marker.data.markerId))
    if (cancelled) {
      // 被取消:keys 恒 null ⇒ 组件层不注入任何隐藏规则、union/hiddenRowKeys 也不含它。
      // 只记 `cancelled: true` 让 notice 行显示「已恢复显示」(组件读 planFor().cancelled)。
      cancelledCount += 1
      plans.set(marker.key, { keys: null, degraded: false, cancelled: true, seqCount: 0, seqSource: 'cancelled', labelCount: null })
      continue
    }
    // 0.4.124-fix: 遮蔽序列按优先级解析(①②③,见 `shadowedSeqsFor`),不再直读
    // `marker.data.shadowedSeqs` 一个字段 —— 隐藏键与 notice 的 count 都出自这一份结果。
    const resolved = shadowedSeqsFor(marker, nodes)
    // `keys`   = 全部要藏的键(含轮级表头)⇒ 进 CSS 注入与 hiddenRowKeys;
    // `rowKeys`= 只由**被遮蔽 seq** 命中的行键 ⇒ 只有它进 40% 遮蔽比例判定与 ③ 的 count,
    //   这样"新增轮级表头键"**逐字节不改**该判定与「已撤回 N 条消息」的读数
    //   (压缩闸的现行口径是"不动",见 PLUGIN_OWNED_KINDS 旁的注释)。
    const resolvedKeys = hiddenKeysFor(resolved.seqs, nodes)
    const keys = resolvedKeys === null ? null : resolvedKeys.keys
    const rowKeys = resolvedKeys === null ? null : resolvedKeys.rowKeys
    // count(「已撤回 N 条消息」)与隐藏键**同源**:① 官方遮蔽列表长度;③ 区间兜底时用
    // 实际命中的行数(不拿区间长度冒充条数)⇒ null = 用不带数字的通用文案。
    const labelCount = resolved.source === 'surface-op'
      ? (rowKeys === null ? 0 : rowKeys.length)
      : resolved.labelCount
    const degraded = shadowDegraded(rowKeys, rowCount)
    plans.set(marker.key, {
      keys,
      degraded,
      // 诊断/文案同源字段(组件层读它算 label;test 断言也读它)。
      seqCount: resolved.seqs.length,
      seqSource: resolved.source,
      labelCount,
    })   // 2026-09-29(实测结论): **保留 keys**，
      //   只记录 degraded 标记 —— 由组件按 op 决定是否降级（此前这里直接置 null ⇒ 组件层无论如何都拿不到 keys ⇒ 修复落空）
    if (keys !== null) {
      // union/hiddenRowKeys 只用**被遮蔽 seq 命中的行**(rowKeys):轮级表头是这些行的
      // 函数,算进并集比只会挪动「大范围对话」提示的阈值读数,不带来真实信息。
      for (const key of rowKeys) union.add(key)
      // Degraded markers hide nothing, so only live keys enter the row lookup.
      // **降级标记的 key 也要进 hiddenRowKeys** ——
  //   否则 `isSeqHidden` 仍为假 ⇒ 连动作行都不抑制（与 :982 那半配套，缺一不可）。
  for (const key of rowKeys) hiddenRowKeys.add(key)
    }
    // ── 该隐藏却没隐藏────────────────────────────────
    // 原规则住在 RecallMarkerRow 组件里 ⇒ `markers.length === 0` 时组件根本不渲染,
    // 那条失败路径**永远没有日志**。判定搬到这里:只要有人消费隐藏计划(hidePlanOf
    // 的 memo 保证一次快照只算一次),这条就必然被看到。
    // 规则与组件原规则逐字一致:非 legacy、非 fold(压缩允许 40% 降级)、却没有任何键。
    try {
      const op = marker.data?.op
      const miss = marker.data?.legacy !== true && op !== 'fold'
        && (keys === null || keys.length === 0)
      if (miss) {
        // `why` = 如实判因(0.4.124-fix):三档解析各自失败的样子要说清,不许只留一句
        // "no-hidden-keys" —— 线上那次正是"集合拿到了、行却在窗口外"(见节点账本注释),
        // 与"集合压根没拿到"是两种完全不同的故障。
        const why = resolved.source === 'none'
          ? (resolved.auditSeq !== null && !resolved.auditSeqsAvailable ? 'audit-unreachable' : 'no-shadowed-set')
          : (resolved.seqs.length === 0 ? 'no-shadowed-set' : 'shadowed-seqs-not-in-window')
        missDetails.push({
          key: String(marker.key),
          reason: 'no-hidden-keys',
          why,
          op: String(op ?? ''),
          seq: Number.isFinite(marker.data?.seq) ? marker.data.seq : null,
          seqCount: resolved.seqs.length,
          seqSource: resolved.source,
          auditSeq: resolved.auditSeq,
          // 配对审计事件是否在 snapshot 的 nodes 里按 seq 找得到;拿不到不是错误
          // (审计段是 log-only、不产出 view node),但仍要**如实上报**,不许静默。
          auditNodeAvailable: resolved.auditNodeAvailable,
          auditSeqsAvailable: resolved.auditSeqsAvailable,
          range: resolved.range,
          degraded,
          markerCount: markers.length,
          rowCount,
        })
      }
    } catch { /* 诊断绝不打断计划计算 */ }
  }
  // `useSeqHidden` resolves the row key as the FIRST non-marker node at the seq.
  const seqToKey = new Map()
  for (const node of nodes.values()) {
    if (node.kind === 'recall-marker') continue
    if (typeof node.anchorSeq === 'number' && !seqToKey.has(node.anchorSeq)) seqToKey.set(node.anchorSeq, node.key)
  }
  hidePlanCacheSnapshot = snapshot
  hidePlanCacheValue = {
    planFor: (key) => plans.get(key) ?? null,
    hiddenFor: (key) => plans.get(key)?.keys ?? null,
    unionRatio: rowCount > 0 ? union.size / rowCount : 0,
    rowCount,
    firstMarkerKey: markers[0].key,
    // 诊断用（同 EMPTY_HIDE_PLAN 的注释）—— markers 实际看到几个、表里有哪些 key。
    markerCount: markers.length,
    planKeys: [...plans.keys()],
    missDetails,
    cancelledCount,
    isSeqHidden: (seq) => {
      if (seq === undefined || seq === null) return false
      const key = seqToKey.get(seq)
      return key !== undefined && hiddenRowKeys.has(key)
    },
  }
  return hidePlanCacheValue
}

function useMarkerHidePlan(useChat) {
  return useChat((snapshot) => hidePlanOf(snapshot))
}

/**
 * True when the chat row for surface `seq` is hidden right now. Reads the
 * per-snapshot plan (see `hidePlanOf`) instead of rescanning the node map per
 * row × marker, so it is O(1) per row once the plan exists for the snapshot.
 */
function useSeqHidden(useChat, seq) {
  return useChat((snapshot) => hidePlanOf(snapshot).isSeqHidden(seq))
}

/**
 * True when `seq` was shadowed by ANY recall/edit/regenerate/compaction
 * marker — the OPERATION-FEASIBILITY dimension, distinct from visual hiding:
 * a shadowed message can never be edited/recalled again (the host rejects it
 * with target-shadowed), so its action entries must be hidden even when the
 * row itself stays visible (guard-degraded or compacted).
 */
function useShadowed(useChat, seq) {
  return useChat((snapshot) => {
    if (seq === undefined || seq === null) return false
    for (const node of snapshot.nodes.values()) {
      // Include compact markers: compacted messages are also un-editable.
      if (node.kind === 'recall-marker' && Array.isArray(node.data?.shadowedSeqs)
        && node.data.shadowedSeqs.includes(seq)) {
        return true
      }
    }
    return false
  })
}

/**
 * 「该隐藏却没隐藏」的**消费侧**判定 + 上报(0.4.124,结构性修补)。
 *
 * 为什么搬家(独立审计的定位):原规则住在 `RecallMarkerRow` 组件体内,而
 * `hidePlanOf` 在 `markers.length === 0` 时走 `EMPTY_HIDE_PLAN`、该组件**根本不渲染**
 * ⇒ 最可能的那条失败路径(标记没进客户端 snapshot:事件被管道剥掉 / 未进窗口)
 * **永远没有日志**;而且只有 `console.warn`,宿主日志里 0 命中 ⇒ 事后无法定位。
 *
 * 现在两条出口都走:
 *   ① 渲染器 `console.warn`(人当场可见);
 *   ② `callOp('clientReport', …)` ← 客户端半进入宿主日志的**唯一**通道
 *      (lib/http.js 的 clientReport 分支原样打印 `source`)。
 *
 * 两类规则(正常路径零噪音:都没有命中就不打任何日志):
 *   ① `plan.missDetails` —— 计划里**有** marker 却没产出任何隐藏键(非 legacy/非 fold),
 *      判定已在 hidePlanOf 里算好(消费侧只读)。
 *   ② **期望账本** —— `markers.length === 0` 那条盲区:撤回/编辑/重新生成**成功后**
 *      登记一条"本该隐藏 targetSeq"的期望;消费侧若在宽限期后仍看不到该行被隐藏,
 *      说明标记没进 snapshot ⇒ 上报 `marker-not-in-snapshot`。
 *      宽限期 + 只报一次(去重)= 事件推回来的正常路径不出噪音。
 */

/** 期望账本的宽限期:宿主 append → 客户端 snapshot 的推送通常在毫秒级;5s 仍没到 = 异常。 */
const HIDE_MISS_GRACE_MS = 5000

/** sessionId → Map(targetSeq, {op, at})。撤回/编辑/重新生成成功后登记(见 expectHiddenRows)。 */
const hideExpectations = new Map()
/** 已上报过的规则键(去重:`plan.missDetails` 按 marker key,期望按 session|op|seq)。 */
const hideMissReported = new Set()

/**
 * 登记一条「本该隐藏 N 行」的期望(op 成功、且返回值确实报了遮蔽节点数时)。
 * @param {string} sessionId
 * @param {string} op
 * @param {number} targetSeq - 目标消息的 seq(撤回/编辑 = 目标消息;重新生成 = 被重发的回复)
 * @param {number} shadowed - host 返回的遮蔽节点数(`> 0` 才算"本该隐藏")
 */
function expectHiddenRows(sessionId, op, targetSeq, shadowed) {
  try {
    if (!(Number(shadowed) > 0)) return
    if (!Number.isSafeInteger(targetSeq) || targetSeq < 0) return
    const sid = String(sessionId ?? '')
    if (sid === '') return
    let bySeq = hideExpectations.get(sid)
    if (!bySeq) { bySeq = new Map(); hideExpectations.set(sid, bySeq) }
    bySeq.set(targetSeq, { op: String(op ?? ''), at: Date.now() })
  } catch { /* 诊断账本绝不打断调用方 */ }
}

/** 两条出口(warn + clientReport);`key` 去重 ⇒ 同一规则只报一次。 */
function reportHideMiss(key, detail) {
  if (hideMissReported.has(key)) return
  hideMissReported.add(key)
  const line = `hide-miss:${detail?.reason ?? 'unknown'} ${JSON.stringify(detail ?? {})}`.slice(0, 480)
  try { console.warn(`[dsh-retrace] ${line}`) } catch { /* 告警绝不打断渲染 */ }
  try {
    const sent = callOp('clientReport', { id: name, source: line.slice(0, 200) })
    if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
  } catch { /* 上报失败不影响业务路径 */ }
}

/**
 * 消费隐藏计划并上报「该隐藏却没隐藏」。**由消费侧组件调用**(useChat 之前不得有
 * 提前 return;UserActionsRow / AssistantActions 都在早退之前调它)。
 *
 * 判定只读快照;两条出口都**幂等**(上报按 key 去重、账本条目只清一次)⇒ 同一份
 * 快照被多行/多次消费也只留一行日志,正常路径零副作用。
 * @param {Function} useChat - 宿主注入的 chat 快照选择器
 * @param {string} sessionId
 */
function useHideMissReport(useChat, sessionId) {
  // ① 计划里已算好的 miss(有 marker 却没键)。
  useChat((snapshot) => {
    try {
      const plan = hidePlanOf(snapshot)
      for (const detail of plan.missDetails ?? []) {
        reportHideMiss(`plan:${detail.key}`, { reason: 'no-hidden-keys', ...detail })
      }
    } catch { /* 诊断绝不打断渲染 */ }
    return null
  })
  // ② 期望账本(覆盖 `markers.length === 0` 的盲区:标记没进 snapshot)。
  useChat((snapshot) => {
    try {
      const bySeq = hideExpectations.get(String(sessionId ?? ''))
      if (!bySeq || bySeq.size === 0) return null
      const plan = hidePlanOf(snapshot)
      const now = Date.now()
      for (const [targetSeq, expectation] of [...bySeq.entries()]) {
        // 被隐藏了 ⇒ 期望兑现,账本清掉(正常路径:完全无日志)。
        if (plan.isSeqHidden(targetSeq)) { bySeq.delete(targetSeq); continue }
        // 目标行不在本快照里(未加载/被窗口化)⇒ 判不了,不误报,也不清账(等它进来)。
        if (!snapshotHasSeq(snapshot, targetSeq)) continue
        if (now - expectation.at < HIDE_MISS_GRACE_MS) continue
        bySeq.delete(targetSeq)
        reportHideMiss(`expect:${sessionId}|${expectation.op}|${targetSeq}`, {
          reason: 'marker-not-in-snapshot',
          sessionId: String(sessionId ?? ''),
          op: expectation.op,
          targetSeq,
          waitedMs: now - expectation.at,
          markerCount: plan.markerCount,
          rowCount: plan.rowCount,
        })
      }
    } catch { /* 诊断绝不打断渲染(期望账本出口:盲区上报失败也只是没上报) */ }
    return null
  })
}

/** 快照里是否存在锚在该 seq 的真实对话行(判不了 vs 没隐藏的分界)。 */
function snapshotHasSeq(snapshot, seq) {
  for (const node of snapshot?.nodes?.values?.() ?? []) {
    if (node.kind === 'recall-marker') continue
    if (node.anchorSeq === seq) return true
  }
  return false
}

/**
 * The marker notice disappears once the user keeps typing after the rewind. */
function useMarkerDismissed(useChat, markerSeq, op) {
  return useChat((snapshot) => {
    if (typeof markerSeq !== 'number') return false
    let after = 0
    for (const node of snapshot.nodes.values()) {
      if (node.kind === 'user-actions' && typeof node.data?.seq === 'number' && node.data.seq > markerSeq) {
        after += 1
      }
    }
    // The edit marker's own re-send message follows it automatically; the notice
    // stays until the user sends ANOTHER message after the edit.
    return op === 'edit' ? after >= 2 : after >= 1
  })
}

/**
 * For one user message, the original text of the edit that produced it: the
 * nearest preceding edit marker with no other user message in between (i.e.
 * this message is the automatic re-send after an edit).
 */
function useEditReference(useChat, mySeq) {
  return useChat((snapshot) => {
    if (typeof mySeq !== 'number') return null
    let latestMarkerSeq = -1
    let referenceText = null
    let prevUserSeq = -1
    for (const node of snapshot.nodes.values()) {
      if (node.kind === 'recall-marker' && node.data?.op === 'edit' && typeof node.data.seq === 'number'
        && node.data.seq < mySeq && node.data.seq > latestMarkerSeq) {
        latestMarkerSeq = node.data.seq
        referenceText = typeof node.data.text === 'string' && node.data.text.length > 0 ? node.data.text : null
      }
      if (node.kind === 'user-actions' && typeof node.data?.seq === 'number'
        && node.data.seq < mySeq && node.data.seq > prevUserSeq) {
        prevUserSeq = node.data.seq
      }
    }
    if (latestMarkerSeq === -1 || referenceText === null) return null
    if (prevUserSeq > latestMarkerSeq) return null
    return referenceText
  })
}

/**
 * The chat-node map for a `conversation.view` entry, read through the host's
 * `useChat` standard prop.
 *
 * The view components call this UNCONDITIONALLY — the `useChat` call is never
 * written inside a ternary in a component body, so the component's own hook
 * sequence does not depend on whether the prop is present. `useChat` is part of
 * the `conversation.view` standard kit on both measured host generations; a
 * host that does not supply it yields `undefined` (jumps then report
 * `no-node-source`) instead of crashing the view.
 */
const NO_CHAT_SELECTOR = () => undefined
function useChatNodes(useChat) {
  const read = typeof useChat === 'function' ? useChat : NO_CHAT_SELECTOR
  return read((snapshot) => snapshot?.nodes)
}
/** The display order of the live chat surface (for the "current path" block). */
function useChatOrder(useChat) {
  const read = typeof useChat === 'function' ? useChat : NO_CHAT_SELECTOR
  return read((snapshot) => snapshot?.order)
}

/** Collapse whitespace and cap one excerpt at `max` chars (display hint). */
function clipText(text, max = 60) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** Host chat-node text extraction (mirrors dsh-client-ui-chat: user `data.content`
 * blocks with `type:'text'`, assistant `data.blocks` with `kind:'text'`). */
function nodeTextOf(node) {
  const data = node?.data
  if (data === null || typeof data !== 'object') return ''
  const blocks = node.kind === 'user-message' ? data.content : data.blocks
  if (!Array.isArray(blocks)) return ''
  let out = ''
  for (const block of blocks) {
    if (block && (block.type === 'text' || block.kind === 'text') && typeof block.text === 'string') {
      out += (out ? ' ' : '') + block.text
    }
  }
  return out.replace(/\s+/g, ' ').trim()
}

/**
 * R22 — the anchor seq of the LAST live node (the newest message on the current
 * path). The quiet rows' action is PURE naviation to this seq: no rollback call,
 * no scope selector, nothing destructive. `null` when the surface is empty (the
 * button is then a no-op instead of a broken jump).
 */
function latestSeqOf(nodes, order) {
  if (!(nodes instanceof Map)) return null
  const keys = Array.isArray(order) ? order : [...nodes.keys()]
  for (let i = keys.length - 1; i >= 0; i -= 1) {
    const node = nodes.get(keys[i])
    if (node && typeof node.anchorSeq === 'number') return node.anchorSeq
  }
  return null
}

/**
 * The live current path as rounds: each `user-message` opens a round, the next
 * `assistant-step` closes it. ONLY current-surface nodes appear here (discarded
 * nodes are not in the derived surface), which is exactly why these rows are the
 * only jumpable ones. Returns [{ n, seq, question, answer }].
 */
function roundsOf(nodes, order) {
  if (!(nodes instanceof Map)) return []
  const keys = Array.isArray(order) ? order : [...nodes.keys()]
  const rounds = []
  let open = null
  for (const key of keys) {
    const node = nodes.get(key)
    if (node === undefined || node === null) continue
    if (node.kind === 'user-message') {
      if (open !== null) rounds.push(open)
      open = { n: rounds.length + 1, seq: node.anchorSeq, question: clipText(nodeTextOf(node)), answer: '' }
    } else if (node.kind === 'assistant-step' && open !== null) {
      open.answer = clipText(nodeTextOf(node))
    }
  }
  if (open !== null) rounds.push(open)
  return rounds
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

/**
 * 官方 product icon 的 16px 线性字形（与宿主 `dsh-client-ui-primitives` 的
 * `ICON_ARTWORK` 同源：viewBox 16、stroke 1、`vector-effect:non-scaling-stroke`、
 * `currentColor`）。
 *
 * 为什么不直接 require 官方 primitives 包：本插件 bundle 只把 `react` 声明为外部
 * 依赖（见 `package.json` 的 `dsh.client` 与 `lib/client.bundle.js` 的
 * `require("react")`），运行时 require 一个未声明/未注入的包会抛错并让**整个**
 * 客户端模块加载失败。字形是纯静态 path 数据，内联没有这个风险，视觉仍与官方一致。
 */
const PRODUCT_ICON_PATHS = {
  /** 编辑（官方 `edit-outline`）。 */
  edit: [
    'M8.85596 2.19971H4.19971C3.09514 2.19971 2.19971 3.09514 2.19971 4.19971V11.8003C2.19971 12.9049 2.19971 13.8003 4.19971 13.8003H11.8003C12.9049 13.8003 13.8003 12.9049 13.8003 11.8003V7.89893',
    'M7.7849 8.23878L13.888 2.13574',
  ],
  /**
   * 撤回：宿主官方 `refresh-outline` 的原始几何（环形箭头 + 右上角箭头），
   * 镜像在下面 `PRODUCT_ICON_TRANSFORMS.recall` 里做。不用垃圾桶（撤回不是删除，
   * 内容之后还能在恢复视图里找回）。
   */
  recall: [
    'M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.7001 2.3 13.0001 3.6L14.5001 5.1',
    'M14.4999 1.5V5.1H10.8999',
  ],
}

/**
 * 字形变换：撤回用宿主 `refresh-outline` 做**水平镜像**（左右翻转，横行镜像）。
 *
 * 为什么不直接写 `scaleX(-1)`：SVG 的 transform 以原点 (0,0) 为轴，裸翻会让图形
 * 翻到画布外（16px 网格里 x 变成 -16..0）。这里以画布中心 8 为轴：
 * `translate(16 0) scale(-1 1)` ⇒ 等价于 x' = 16 - x，图形留在原画布内、描边宽度不变
 * （`vector-effect:non-scaling-stroke` 让描边不受缩放影响）。
 * 变换挂在 `<g>` 上而不是每个 path 上，语义更清楚。
 */
const PRODUCT_ICON_TRANSFORMS = {
  recall: 'translate(16 0) scale(-1 1)',
}

/** 一个官方字形的内联 SVG（尺寸交给 CSS，颜色走 `currentColor`）。 */
function ProductIcon({ glyph }) {
  const paths = PRODUCT_ICON_PATHS[glyph] ?? []
  const transform = PRODUCT_ICON_TRANSFORMS[glyph]
  const strokes = paths.map((d, index) => createElement('path', {
    key: index,
    d,
    stroke: 'currentColor',
    vectorEffect: 'non-scaling-stroke',
  }))
  return createElement('svg', {
    viewBox: '0 0 16 16',
    fill: 'none',
    strokeWidth: 1,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  }, transform === undefined
    ? strokes
    : createElement('g', { transform }, strokes)
  )
}

/**
 * 图标按钮 + 悬停文字提示（与官方消息操作行的 `[复制]` 同款：28×28 幽灵按钮、
 * 图标 15px、默认只有 tertiary 前景色，hover 才出现背景；文字提示 = 气泡）。
 * 气泡是插件自绘（官方 Tooltip 组件在 primitives 包里，原因见 `PRODUCT_ICON_PATHS`），
 * 但配色走官方 tooltip token，观感一致。
 */
function IconActionButton({ glyph, label, ...rest }) {
  return createElement('span', { className: 'dsh-rt-icon-btn' }, [
    createElement('button', {
      key: 'button',
      type: 'button',
      className: 'dsh-rt-user-action',
      'aria-label': label,
      ...rest,
    }, createElement(ProductIcon, { glyph })),
    createElement('span', { key: 'tip', className: 'dsh-rt-icon-tip', 'aria-hidden': 'true' }, label),
  ])
}

/** 撤回 / 重新生成 strip inside a finalized assistant reply's IconActions row. */
function AssistantActions({ messageId, sessionId, useChat, t, useSessions, useSession }) {
  const seq = useMessageSeq(useChat, messageId)
  const hidden = useSeqHidden(useChat, seq)
  const shadowed = useShadowed(useChat, seq)
  // 「该隐藏却没隐藏」的消费侧判定(0.4.124):必须在任何早退之前 —— 被隐藏的行
  // 恰恰是最需要它跑的那批(hide-miss 的现场就是"行还看得见"或"行被藏了但标记丢了")。
  useHideMissReport(useChat, sessionId)
  // 会话可操作性(0.4.131 起):子代理/子会话里不露出「重新生成」(规则与取证见
  // isSubagentSessionView 的注释)。在主会话里该规则恒 false ⇒ 行为逐字不变。
  const subagentView = isSubagentSessionView({ sessionId, useSessions, useSession })
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  // Hidden (visually) or shadowed (un-editable: recalled/edited/compacted
  // away) messages must not offer recall/regenerate — the host would reject
  // with target-shadowed.
  if (hidden || shadowed || seq === undefined || subagentView) return null

  const run = (op) => {
    setBusy(true)
    setFailure(null)
    callOp(op, { sessionId, messageId }).then(
      (result) => {
        setBusy(false)
        if (!result || result.ok !== true) {
          const message = result?.error?.message || 'Operation failed; please try again'
          const code = result?.error?.code
          setFailure(opFailureText(code, message, t))
          return
        }
        // 期望账本:host 说遮蔽了 N 个节点 ⇒ 客户端**本该**在随后的快照里看到这些行
        // 被隐藏。没看到(标记没进 snapshot)由 useHideMissReport 在宽限期后上报。
        expectHiddenRows(sessionId, op, result.value?.seq, result.value?.shadowed)
      },
      (error) => {
        setBusy(false)
        setFailure(opFailureText(error?.code, error?.message ?? null, t))
      },
    )
  }

  return createElement('span', { className: 'dsh-rt-strip' }, [
    // **移除助手侧的「撤回这条回复」** ——
    //   该入口无意义（撤回的对象应由"用户消息"承载；助手回复的重做走"重新生成"）。
    //   助手动作条只保留「重新生成」。
    createElement('button', {
      key: 'regenerate',
      type: 'button',
      className: 'dsh-rt-icon',
      title: t('action.regenerate'),
      'aria-label': t('action.regenerate'),
      disabled: busy,
      onClick: () => run('regenerate'),
    }, '↻'),
    failure !== null && createElement('span', { key: 'error', className: 'dsh-rt-error', role: 'status' }, failure),
  ])
}

/** 原输入 reference block, rendered just above the re-sent message. */
function ReferenceRow({ node, useChat, t }) {
  const { seq, messageId } = node.data
  // The reference node anchors at seq-0.5 (above the message) and never
  // appears in any hide rule — judge by the REAL message seq so a shadowed
  // re-send's reference disappears with it (0.4.4 regression: judging by the
  // node key left stale "original input" blocks after a second edit).
  const hidden = useSeqHidden(useChat, seq)
  const markerRef = useEditReference(useChat, seq)
  const referenceText = editReferences.get(messageId) ?? markerRef
  const config = useConfig()
  if (hidden) return null
  if (referenceText === null || !config.showOriginalInput) return null
  return createElement('div', { className: 'dsh-rt-user-row' }, [
    createElement('details', { className: 'dsh-rt-reference' }, [
      createElement('summary', { title: t('marker.referenceHint') },
        `${t('marker.originalLabel')}：${referenceText.length > 60 ? `${referenceText.slice(0, 60)}…` : referenceText}`),
      createElement('div', { className: 'dsh-rt-reference-text' }, referenceText),
    ]),
  ])
}

/**
 * 用户消息操作行的**同行对齐参数**（只读测量；不写 DOM、不碰官方布局）。
 *
 * 官方用户消息操作行（`[时间戳][复制]`）在**上一个** flow 节点内部；本行是紧随其后的
 * 独立 flow 节点。要视觉并成一行需要两组量：
 *   · `deltaY` —— 本行纵向平移到官方行同一基线的位移（官方行 top − 本行 top）；
 *   · `officialMarginRight` —— 官方行左移让位的宽度（本行宽度 + 8px 间距），
 *     让出右侧位置 ⇒ 视觉顺序 `[时间戳][复制][重发][撤回]`。
 * 找不到官方行 / 量不到（旧宿主、非浏览器环境）⇒ 降级
 * `{ deltaY: 0, officialMarginRight: '', official: null }`（调用方保持自然文档流：
 * 紧贴官方行下方一行、右对齐，不加 transform、不动官方样式）。
 *
 * @param {object|null} ourRow 本行根元素
 * @returns {{deltaY:number, officialMarginRight:string, official:object|null}}
 */
export function inlineActionsPlacement(ourRow) {
  const FALLBACK = { deltaY: 0, officialMarginRight: '', official: null }
  try {
    if (!ourRow || typeof ourRow.getBoundingClientRect !== 'function') return FALLBACK
    const flow = typeof ourRow.closest === 'function' ? ourRow.closest('[data-chat-flow-kind]') : null
    const prev = flow === null || flow === undefined ? null : flow.previousElementSibling
    const official = prev && typeof prev.querySelector === 'function' ? prev.querySelector('[data-clock]') : null
    if (!official || typeof official.getBoundingClientRect !== 'function') return FALLBACK
    const ourRect = ourRow.getBoundingClientRect()
    const officialRect = official.getBoundingClientRect()
    const deltaY = officialRect.top - ourRect.top
    const width = ourRect.width
    if (!Number.isFinite(deltaY) || !Number.isFinite(width)) return FALLBACK
    return {
      deltaY: Math.round(deltaY),
      officialMarginRight: `${Math.max(0, Math.round(width + 8))}px`,
      official,
    }
  } catch {
    return FALLBACK
  }
}

// ---------------------------------------------------------------------------
// 撤回回填（文本 + 图片）—— 客户端侧：把被撤回消息里的图片重新放进输入框
// ---------------------------------------------------------------------------
/**
 * 依赖注入面（真实运行时由 apply 接线；测试可注入 mock ⇒ 单测不依赖真宿主）：
 *   · `sessionOf(sessionId)` → 会话对象（`readAttachment(attachmentId)`，读图字节）；
 *   · `conversation()` → `createDrafts(sessionId, files)` 的持有者（包内部方法）；
 *   · `imageUrl(sessionId, attachment)` → 旧宿主的 `uiConversation.imageUrl` 兜底（blob/data URL）。
 */
let recallRefillDeps = null
/** 测试/装配挂载点（`apply` 接线；不注入 ⇒ 图片回填降级为"只回填文本 + 提示"）。 */
export function __setRecallRefillDeps(deps) { recallRefillDeps = deps ?? null }

/** 宿主接受的图片 MIME（与客户端图片草稿路径同一准入清单）。 */
const RECALL_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** 消息 content 里的全部图片块（**不过滤**；缺 attachmentId 的由调用方计入降级原因）。 */
function recallImageBlocks(content) {
  const blocks = Array.isArray(content) ? content : []
  return blocks.filter((block) => block?.type === 'image')
}

/** 图片块是否带持久 attachmentId（没有就读不到字节）。 */
function hasAttachmentId(block) {
  return typeof block?.attachment?.attachmentId === 'string' && block.attachment.attachmentId !== ''
}

// 每个会话的回填代号：后发的撤回/回填把代号 +1 ⇒ 先发的晚到结果直接丢弃
// （防旧回填覆盖新回填；文本回填在进入异步前同步完成 ⇒ 后到回填不覆盖用户新输入）。
const recallRefillTokens = new Map()
function beginRecallRefillToken(sessionId) {
  const key = String(sessionId ?? '')
  const next = (recallRefillTokens.get(key) ?? 0) + 1
  recallRefillTokens.set(key, next)
  return next
}
function isCurrentRecallRefillToken(sessionId, token) {
  return recallRefillTokens.get(String(sessionId ?? '')) === token
}

/**
 * 读一张图片的字节（首选会话 `readAttachment`；旧宿主回退 `uiConversation.imageUrl` → fetch → blob）。
 * @param {{preferImageUrl?: boolean}} [options] `offloaded` 块优先走 URL 兜底
 */
async function recallImageBytes(sessionId, attachment, { preferImageUrl = false } = {}) {
  const deps = recallRefillDeps
  if (deps === null || deps === undefined) return null
  const readFromSession = async () => {
    try {
      const session = typeof deps.sessionOf === 'function' ? deps.sessionOf(sessionId) : null
      if (!session || typeof session.readAttachment !== 'function') return null
      const result = await session.readAttachment(attachment.attachmentId)
      if (result?.ok === true && result.value?.data) {
        return { data: result.value.data, meta: result.value.attachment ?? attachment }
      }
      reportBadgeFailure('recallRefill', `readAttachment 失败: ${result?.error?.message ?? result?.error?.code ?? 'unknown'}`)
    } catch (error) {
      reportBadgeFailure('recallRefill', `readAttachment 异常: ${error?.message ?? error}`)
    }
    return null
  }
  const readFromUrl = async () => {
    try {
      if (typeof deps.imageUrl !== 'function') return null
      const url = await deps.imageUrl(sessionId, attachment)
      if (typeof url !== 'string' || url === '') return null
      const response = await fetch(url)
      if (!response || response.ok === false) {
        reportBadgeFailure('recallRefill', `imageUrl 取字节失败: HTTP ${response?.status ?? 'unknown'}`)
        return null
      }
      const blob = await response.blob()
      return { data: new Uint8Array(await blob.arrayBuffer()), meta: { ...attachment, mediaType: attachment.mediaType ?? blob.type } }
    } catch (error) {
      reportBadgeFailure('recallRefill', `imageUrl 兜底异常: ${error?.message ?? error}`)
      return null
    }
  }
  return preferImageUrl
    ? (await readFromUrl()) ?? (await readFromSession())
    : (await readFromSession()) ?? (await readFromUrl())
}

/** 释放失败路径创建的草稿附件（官方同路径也会释放；不释放会残留附件与预览 URL）。 */
function releaseRecallDrafts(conversation, drafts) {
  if (!Array.isArray(drafts) || drafts.length === 0) return false
  try {
    if (typeof conversation?.releaseDraftAttachments !== 'function') {
      reportBadgeFailure('recallRefill', 'releaseDraftAttachments 不可用 ⇒ 草稿附件未清理')
      return false
    }
    conversation.releaseDraftAttachments(drafts)
    return true
  } catch (error) {
    reportBadgeFailure('recallRefill', `释放草稿附件失败: ${error?.message ?? error}`)
    return false
  }
}

/**
 * 撤回成功后回填输入框：文本 + 图片。
 *
 * 顺序与降级（不阻断撤回、不静默）：
 *   1. **文本先同步写**（消掉"晚到 setDraft 覆盖用户新输入"的窗口）；缺 `setDraft` ⇒ 降级提示 + 宿主日志；
 *   2. 图片：读字节 → `new File` → `conversation.createDrafts` → `inputActions.addAttachments(ids) === true`；
 *      `addAttachments` 拒绝/抛错 ⇒ `releaseDraftAttachments` 释放这次创建的草稿；
 *   3. 缺 `attachmentId` / 类型不支持 / 读取失败 / 缺 API ⇒ 各自计入降级原因（页面提示取最高优先级 + 宿主日志）；
 *   4. 每步 await 后校验 per-session token：被更新的一次撤回取代 ⇒ 丢弃旧回填（不再加附件）。
 *
 * @returns {Promise<{status:string, images:number, attached:number, notices:string[]}>}
 */
async function refillRecallInput({ sessionId, content, text, inputActions, token }) {
  const notices = []
  const canWriteText = Boolean(inputActions && typeof inputActions.setDraft === 'function')
  const wantsText = typeof text === 'string' && text !== ''
  // ① 文本先写（同步）：异步阶段不再写 draft ⇒ 后到的回填不覆盖用户新输入。
  if (wantsText) {
    if (canWriteText) inputActions.setDraft(text)
    else {
      reportBadgeFailure('recallRefill', 'inputActions.setDraft 不可用 ⇒ 文本未回填（降级）')
      notices.push('action.recallTextUnavailable')
    }
  }
  const blocks = recallImageBlocks(content)
  const withId = blocks.filter(hasAttachmentId)
  const missing = blocks.length - withId.length
  if (missing > 0) {
    reportBadgeFailure('recallRefill', `${missing} 张图片缺 attachmentId ⇒ 未能回填（降级）`)
    notices.push('action.recallImagesMissing')
  }
  if (withId.length === 0) {
    return { status: notices.length > 0 ? 'degraded' : 'no-images', images: 0, attached: 0, notices }
  }
  const deps = recallRefillDeps
  let conversation = null
  try { conversation = deps !== null && deps !== undefined && typeof deps.conversation === 'function' ? deps.conversation() : null } catch (error) {
    reportBadgeFailure('recallRefill', `conversation 服务不可用: ${error?.message ?? error}`)
  }
  const canAdd = Boolean(inputActions && typeof inputActions.addAttachments === 'function')
  if (!conversation || typeof conversation.createDrafts !== 'function' || !canAdd) {
    reportBadgeFailure('recallRefill', 'conversation/createDrafts/addAttachments 不可用 ⇒ 图片未回填（降级）')
    if (!notices.includes('action.recallImagesUnsupported')) notices.push('action.recallImagesUnsupported')
    return { status: 'degraded', images: withId.length, attached: 0, notices }
  }
  const files = []
  let unsupported = 0
  let unreadable = 0
  for (const block of withId) {
    const attachment = block.attachment
    const declared = String(attachment.mediaType ?? '').toLowerCase()
    const read = await recallImageBytes(sessionId, attachment, { preferImageUrl: block.offloaded === true })
    if (read === null) { unreadable += 1; continue }
    const readType = String(read.meta?.mediaType ?? '').toLowerCase()
    const mediaType = RECALL_IMAGE_TYPES.has(readType) ? readType : (RECALL_IMAGE_TYPES.has(declared) ? declared : '')
    if (mediaType === '') {
      unsupported += 1
      reportBadgeFailure('recallRefill', `不支持的图片类型: ${readType || declared || 'unknown'} ⇒ 未能回填（降级）`)
      continue
    }
    const name = typeof attachment.name === 'string' && attachment.name !== ''
      ? attachment.name
      : `image.${mediaType.slice('image/'.length)}`
    try {
      files.push(new File([read.data], name, { type: mediaType }))
    } catch (error) {
      reportBadgeFailure('recallRefill', `构造 File 失败: ${error?.message ?? error}`)
      unreadable += 1
    }
  }
  // 被更新的一次撤回取代 ⇒ 旧回填不再加附件（避免覆盖新草稿栏）。
  if (!isCurrentRecallRefillToken(sessionId, token)) {
    reportBadgeFailure('recallRefill', '回填已被更新的撤回取代 ⇒ 丢弃旧结果')
    return { status: 'stale', images: withId.length, attached: 0, notices }
  }
  let attached = 0
  if (files.length > 0) {
    let drafts = []
    try { drafts = conversation.createDrafts(sessionId, files) || [] } catch (error) {
      reportBadgeFailure('recallRefill', `注册草稿附件失败: ${error?.message ?? error}`)
      drafts = []
    }
    const draftsList = Array.isArray(drafts) ? drafts : []
    let ids = draftsList.map((draft) => draft?.id).filter((id) => typeof id === 'string' && id !== '')
    // Dangling attachment ids (live report): `inputActions.addAttachments(ids)` appends whatever ids it is
    // given without consulting the draft registry (official impl: phase gate ⇒
    // `attachmentIds = [...attachmentIds, ...ids]` ⇒ true). An id that
    // createDrafts never registered would therefore be SENT with the message and
    // fail later as a dangling attachment. Verify resolvability here, before the
    // ids reach the composer; anything unresolvable stays out of the send and is
    // reported (host log + visible notice) instead of passing silently.
    let dangling = 0
    let danglingDrafts = []
    if (ids.length > 0) {
      const resolve = conversation.resolveDraftAttachments
      if (typeof resolve === 'function') {
        let live = null
        try { live = resolve.call(conversation, ids) } catch (error) {
          reportBadgeFailure('recallRefill', `草稿附件可解析性校验失败: ${error?.message ?? error}`)
        }
        if (Array.isArray(live)) {
          const liveIds = new Set(live.map((item) => item?.id).filter((id) => typeof id === 'string' && id !== ''))
          const kept = ids.filter((id) => liveIds.has(id))
          dangling = ids.length - kept.length
          if (dangling > 0) {
            reportBadgeFailure('recallRefill', `${dangling}/${ids.length} 个草稿附件不可解析（注册表无此 id）⇒ 未随消息发出（降级）`)
            if (!notices.includes('action.recallImagesUnresolved')) notices.push('action.recallImagesUnresolved')
            // Released AFTER the accept decision: the kept drafts belong to the
            // composer then, and a full rejection releases everything anyway.
            danglingDrafts = draftsList.filter((draft) => typeof draft?.id === 'string' && !liveIds.has(draft.id))
          }
          ids = kept
        } else {
          // Registry view unavailable (throwing host): keep the legacy path, but
          // leave a host-log line so "unverified" never looks like "verified".
          reportBadgeFailure('recallRefill', '宿主未返回草稿注册表视图 ⇒ 附件 id 可解析性未校验（按旧路径继续）')
        }
      } else {
        reportBadgeFailure('recallRefill', '宿主未提供 resolveDraftAttachments ⇒ 附件 id 可解析性未校验（按旧路径继续）')
      }
    }
    let accepted = false
    if (ids.length > 0) {
      try { accepted = inputActions.addAttachments(ids) === true } catch (error) {
        reportBadgeFailure('recallRefill', `加入草稿附件失败: ${error?.message ?? error}`)
      }
    }
    if (accepted && ids.length > 0) attached = ids.length
    else releaseRecallDrafts(conversation, draftsList)
    if (attached > 0 && danglingDrafts.length > 0) releaseRecallDrafts(conversation, danglingDrafts)
  }
  if (unsupported > 0 && !notices.includes('action.recallImagesUnsupportedType')) notices.push('action.recallImagesUnsupportedType')
  if (unreadable > 0 || attached < files.length) {
    if (!notices.includes('action.recallImagesFailed')) notices.push('action.recallImagesFailed')
  }
  const status = notices.length === 0 && attached === withId.length ? 'ok' : 'degraded'
  return { status, images: withId.length, attached, notices }
}

/** 编辑 / 撤回 action row under one user message; recall echoes into the composer. */
function UserActionsRow({ node, sessionId, useChat, inputActions, t, useSessions, useSession }) {
  const { seq, messageId, content } = node.data
  // Two independent dimensions: visual hiding (guard-protected, row stays
  // visible when degraded) vs operation feasibility (a shadowed message can
  // never be edited again — the host rejects with target-shadowed). Hide the
  // edit/recall entries when EITHER applies, so compacted or recalled rows
  // that remain visible don't offer operations that would just fail.
  const hidden = useSeqHidden(useChat, seq)
  const shadowed = useShadowed(useChat, seq)
  // 「该隐藏却没隐藏」的消费侧判定(0.4.124):必须在 `if (hidden || shadowed) return null`
  // **之前** —— 被隐藏的行正是最需要它跑的那批(marker 没进 snapshot 时,这里就是唯一
  // 还能消费到隐藏计划的地方)。
  useHideMissReport(useChat, sessionId)
  // 会话可操作性(0.4.131 起):子代理/子会话里不露出「编辑 / 撤回」
  // (规则与逐字取证见 isSubagentSessionView 的注释)。主会话里该规则恒 false ⇒ 行为逐字不变。
  const subagentView = isSubagentSessionView({ sessionId, useSessions, useSession })
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  // 兜底动作是否露出：主按钮恒为「从这条重开」；只有**重开本身**
  // 被守卫/写路径拒绝（见 `isReopenBlocked`）时，才在错误提示里给出「仅改文本（保留后续）」。
  // 与主按钮不同排（不同时呈现）—— 正常路径下这个 state 一直是 false。
  const [reopenBlocked, setReopenBlocked] = useState(false)
  // 撤回前的前置暂停：`pausing` = 暂停请求在飞（显示提示并禁用
  // chip）；`pauseNotice` = 暂停失败/超时的可见留痕（**不阻塞**随后的 recall）。
  const [pausing, setPausing] = useState(false)
  const [pauseNotice, setPauseNotice] = useState(null)
  // 回填降级提示用**独立槽位**（与暂停提示并列显示，互不覆盖）：撤回/编辑的图片回填失败
  // 不该把"未能暂停当前运行"之类的暂停提示顶掉。
  const [refillNotice, setRefillNotice] = useState(null)
  // A recall is destructive (this message and everything after it leave the
  // conversation), so the chip only OPENS a confirmation; `run('recall')` fires on
  // confirm. Never `window.confirm`, and cancel sends no request at all.
  const [confirming, setConfirming] = useState(false)
  // 同步 in-flight 闸（state `busy` 要等下一次渲染才生效 ⇒ 同步双击会漏过）：
  //   · busyRef      —— `run()` 进入即置位，settle/reject 复位；同一时刻只允许一次写操作；
  //   · submittingRef —— 撤回确认弹层「确认」进入即置位（双击只停一次、只 recall 一次）。
  const busyRef = useRef(false)
  const submittingRef = useRef(false)
  // Esc closes the confirmation (same escape hatch as the DOM close-guard modal).
  // `addEventListener('keydown')` — NOT a React key prop — so that no keyboard
  // path can ever *submit* the destructive op (see the R35 guard in the tests).
  useEffect(() => {
    if (!confirming || typeof document === 'undefined') return undefined
    const onKeydown = (event) => { if (event?.key === 'Escape') setConfirming(false) }
    document.addEventListener('keydown', onKeydown)
    return () => { document.removeEventListener?.('keydown', onKeydown) }
  }, [confirming])
  // 图标态 = 常规浏览态（未展开编辑器、无确认弹层、无状态/错误行）：
  // 只有这一态才把本行与官方操作行做视觉合并；其余态（编辑器/确认/状态/错误）
  // 维持原有文档流布局，交互与结构不变。
  //
  // ⚠️ 临时对齐方案（上游未提供用户消息侧 actions 插槽）：本行是紧邻用户消息节点的
  // 下一个 flow 节点，官方操作行在**上一个** flow 节点内部；`.dsh-rt-user-row-inline`
  // 仅把本行视觉上移、右对齐到官方操作行同一基线（见 client-css.js 同名块）。
  // 同行对齐由 `inlineActionsPlacement` 运行时只读量取（官方行 top / 本行宽度）；
  // 上游若提供用户消息侧 actions 插槽，应改用官方插槽，
  // 不再保留该样式补位。
  const inlineActions = !editing && !confirming && failure === null && pauseNotice === null && refillNotice === null && !pausing
  const inlineRef = useRef(null)
  // 水平让位用 **state 驱动的 style**（不在 DOM 上裸写 style）：非图标态直接不传 style，
  // React 侧移除内联样式 ⇒ 编辑器/确认层/状态行不会残留上移态的 margin-right。
  // 同行对齐（只读量官方行；**不改官方 DOM 结构**，仅在挂载期临时设置官方行 margin-right
  // 让出右侧位置，cleanup/失焦/隐藏态即还原 —— 这是插槽缺失下的临时对齐手段）：
  //   · 官方行 = 上一 flow 节点内的 `[data-clock]` 行（`[时间戳][复制]` 右对齐）；
  //   · 本行高度 28px ⇒ 先用 `margin-top:-28px` 把本 flow 节点的占位归零（避免消息间多出空档），
  //     再量 top 差写成 `translateY(deltaY)`，落在官方行同一基线；
  //   · 同时把官方行 `margin-right` 设为本行宽度 + 8px（让出右侧位置）⇒
  //     视觉 `[时间戳][复制][重发][撤回]`，本行贴容器右边；
  //   · 量不到官方行 ⇒ 降级：不加 margin/transform、不动官方样式，自然文档流紧贴下方一行。
  // 每次（含 resize）量之前先还原上一轮写入，否则会叠加上一次的量。
  useEffect(() => {
    // ⚠️ 依赖需含可见性三态：`hidden/shadowed/subagentView` 的早退发生在
    // `return null` 之后，若只依赖 `inlineActions`，撤回→恢复显示时会**重新挂载**本行
    // 却不再量取（official 行残留 margin-right ⇒ 又变第二排/错位）。
    if (!inlineActions || hidden || shadowed || subagentView || typeof document === 'undefined') return undefined
    let official = null
    const reset = (el) => {
      if (official !== null) { try { official.style.marginRight = '' } catch { /* fail-soft */ } }
      official = null
      if (el) { try { el.style.transform = ''; el.style.marginTop = '' } catch { /* fail-soft */ } }
    }
    const apply = () => {
      const el = inlineRef.current
      if (!el) return
      reset(el)
      // 先自然位探一次：找不到官方行就别动布局（降级 = 自然文档流）。
      if (inlineActionsPlacement(el).official === null) return
      // 本行高度 28px：负 margin 仅抵消自己的占位（自定值，不猜官方行高/间距），
      // 归零后再量一次 —— 否则 transform 会与占位补偿叠加。
      try { el.style.marginTop = '-28px' } catch { /* fail-soft */ }
      const placement = inlineActionsPlacement(el)
      official = placement.official || null
      if (official === null) { try { el.style.marginTop = '' } catch { /* fail-soft */ } return }
      try { official.style.marginRight = placement.officialMarginRight } catch { /* fail-soft */ }
      if (placement.deltaY !== 0) { try { el.style.transform = `translateY(${placement.deltaY}px)` } catch { /* fail-soft */ } }
    }
    apply()
    try { window.addEventListener('resize', apply) } catch { /* 无 window ⇒ 只量一次 */ }
    return () => {
      try { window.removeEventListener('resize', apply) } catch { /* fail-soft */ }
      reset(inlineRef.current)
    }
  }, [inlineActions, hidden, shadowed, subagentView])
  if (hidden || shadowed || subagentView) return null

  const openEditor = () => {
    setDraft(textOf(content))
    setFailure(null)
    setReopenBlocked(false)
    setEditing(true)
  }
  const closeEditor = () => {
    setEditing(false)
    setFailure(null)
    setReopenBlocked(false)
  }
  const settle = (result, op, extra = {}) => {
    setBusy(false)
    if (!result || result.ok !== true) {
      const code = result?.error?.code
      setFailure(opFailureText(code, result?.error?.message ?? null, t))
      // 兜底动作只在「重开（fromScratch）本身被守卫/写路径拒绝」时露出：
      // 判定要同时看**这次尝试是重开**（否则「仅改文本」失败后会再弹一次同样的按钮）
      // 与 code（`isReopenBlocked`）。不与主按钮并列呈现。
      setReopenBlocked(op === 'editAndResend' && extra.fromScratch === true && isReopenBlocked(code))
      return
    }
    setReopenBlocked(false)
    // 防御分支（两段结构改造后 host 不再返回该标注：载体是 user/message，token-meter
    // 对它没有 step 配对要求）——旧版 host 仍可能返回，故保留展示路径。
    if (result.value?.markerT1Broken === true) {
      setFailure(t('marker.t1Broken'))
    }
    // 期望账本(0.4.124):host 说遮蔽了 N 个节点 ⇒ 客户端**本该**在随后的快照里看到
    // 这些行被隐藏;没看到 = 「该隐藏却没隐藏」,由 useHideMissReport 在宽限期后
    // 上报到宿主日志(warn + clientReport)。注意登记在**分支之前** —— recall 的
    // return 在下面,漏登记会让最常见的撤回路径没有盲区日志。
    expectHiddenRows(sessionId, op, result.value?.seq, result.value?.shadowed)
    if (op === 'recall') {
      // 方案 A 兜底提示（B）：只有 host 明说"有派生任务停不下来"时才出现
      // （正常路径出现次数 = 0，见 derivedStuckNoticeOf 的注释与断言）。
      const derivedStuck = derivedStuckNoticeOf(result.value, t)
      if (derivedStuck !== '') {
        setPauseNotice(derivedStuck)
        reportDerivedTasks(sessionId, `recall-derived-stuck session=${sessionId} ${derivedStuck}`)
      } else {
        // 写后核对发现撤回之后仍有新事件 ⇒ 可见留痕（不静默，也不改撤回结果）。
        const activity = Array.isArray(result.value?.derived?.afterMarkerActivity) ? result.value.derived.afterMarkerActivity : []
        if (activity.length > 0) {
          reportDerivedTasks(sessionId, `recall-after-marker-activity session=${sessionId} ${JSON.stringify(activity).slice(0, 200)}`)
        }
      }
      let echoed = typeof result.value?.text === 'string' && result.value.text.length > 0
        ? result.value.text
        : textOf(content)
      let refillContent = content

      // 回填（文本 + 图片）：文本同步先写；图片异步读字节/注册草稿。失败只降级为
      // "已回填的部分 + 可见提示 + 宿主日志"，不改变撤回结果；token 防旧回填覆盖新草稿。
      const refillToken = beginRecallRefillToken(sessionId)
      setRefillNotice(null)
      refillRecallInput({ sessionId, content: refillContent, text: echoed, inputActions, token: refillToken }).then((outcome) => {
        if (!isCurrentRecallRefillToken(sessionId, refillToken)) return
        const noticeKey = Array.isArray(outcome?.notices) && outcome.notices.length > 0 ? outcome.notices[0] : null
        if (noticeKey) setRefillNotice(t(noticeKey))
      }).catch((error) => {
        if (!isCurrentRecallRefillToken(sessionId, refillToken)) return
        reportBadgeFailure('recallRefill', `回填异常: ${error?.message ?? error}`)
        if (echoed !== '' && inputActions && typeof inputActions.setDraft === 'function') inputActions.setDraft(echoed)
        setRefillNotice(t('action.recallImagesFailed'))
      })
      return
    }
    if (op === 'editAndResend') {
      if (result.value?.resendMessageId && typeof result.value?.originalText === 'string') {
        editReferences.set(result.value.resendMessageId, result.value.originalText)
      }
      setEditing(false)
      // 编辑重发只发文本：原消息里的图片不随新 prompt 带回 ⇒ 走与撤回一致的
      // 回填链路把图放回草稿栏（并给可见提示），不再静默丢图。
      if (recallImageBlocks(content).length > 0) {
        const editRefillToken = beginRecallRefillToken(sessionId)
        setRefillNotice(null)
        refillRecallInput({ sessionId, content, text: '', inputActions, token: editRefillToken }).then((outcome) => {
          if (!isCurrentRecallRefillToken(sessionId, editRefillToken)) return
          const noticeKey = Array.isArray(outcome?.notices) && outcome.notices.length > 0 ? outcome.notices[0] : null
          setRefillNotice(t(noticeKey ?? 'action.editImagesToDraft'))
        }).catch((error) => {
          if (!isCurrentRecallRefillToken(sessionId, editRefillToken)) return
          reportBadgeFailure('recallRefill', `编辑回填图片异常: ${error?.message ?? error}`)
          setRefillNotice(t('action.recallImagesFailed'))
        })
      }
    }
  }
  const run = (op, extra = {}) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setFailure(null)
    setReopenBlocked(false)
    callOp(op, { sessionId, messageId, ...extra }).then(
      (result) => { busyRef.current = false; submittingRef.current = false; settle(result, op, extra) },
      (error) => {
        busyRef.current = false
        submittingRef.current = false
        setBusy(false)
        setFailure(opFailureText(error?.code, error?.message ?? null, t))
      },
    )
  }
  /**
   * 确认撤回后的**唯一**入口：先暂停在飞轮次（有限超时、fail-soft）→ 再 `run('recall')`。
   * 暂停失败/不可用/超时**不阻塞**撤回（host-core 的 recall 自己还会 ensureIdle），
   * 但会留下可见文案 + 宿主日志（reportRecallPause），绝不静默吞掉。
   */
  const pauseThenRecall = () => {
    setPausing(true)
    setPauseNotice(null)
    setRefillNotice(null)
    pauseRunningTurn(sessionId).then(
      (outcome) => {
        setPausing(false)
        const noticeKey = RECALL_PAUSE_NOTICE[outcome.status]
        if (noticeKey) setPauseNotice(t(noticeKey))
        if (outcome.status !== 'idle' && outcome.status !== 'paused') reportRecallPause(sessionId, outcome)
        run('recall')
      },
      // 双保险（pauseRunningTurn 自身永不 reject）：任何意外都只是"没停成"，照常撤回。
      (error) => {
        setPausing(false)
        reportRecallPause(sessionId, { status: 'failed', detail: pauseErrorText(error) })
        run('recall')
      },
    )
  }

  return createElement('div', {
    ref: inlineRef,
    className: inlineActions ? 'dsh-rt-user-row dsh-rt-user-row-inline' : 'dsh-rt-user-row',
  }, [
    editing
      ? createElement('div', { key: 'editor', className: 'dsh-rt-editor' }, [
        createElement('textarea', {
          key: 'input',
          className: 'dsh-rt-textarea',
          'aria-label': t('action.editAria'),
          value: draft,
          rows: 3,
          onChange: (event) => setDraft(event.target.value),
        }),
        createElement('div', { key: 'buttons', className: 'dsh-rt-editor-buttons' }, [
          // 「编辑的主语义 = 从这条重开」：编辑器里**只有一个**发送
          // 按钮，恒发 `fromScratch: true`（本条及其后被替换/隐藏，后续进入新的时间线
          // 分支）。旧版并列的「只改这一条」按钮已撤——它只作为重开被拒后的兜底动作，
          // 出现在下方错误提示里（见 `reopenBlocked`），不与主按钮并列呈现。
          // 重开被拒后：主按钮隐藏（兜底动作在错误行里，二者不同屏 —— 与下方注释一致）。
          !reopenBlocked && createElement('button', {
            key: 'send',
            type: 'button',
            className: 'dsh-rt-editor-send',
            title: t('action.sendFromHereHint'),   // 后果预览（含"大会话可能被守卫拒绝"）
            disabled: busy || draft.trim().length === 0,   // 空判定用 trim
            onClick: () => run('editAndResend', {
              text: draft,          // 发送值保留原文（不 trim：首尾空白是用户内容）
              fromScratch: true,    // 主按钮=从这条重开（此条及其后一并隐藏/替换）
            }),
          }, t('action.sendFromHere')),
          createElement('button', {
            key: 'cancel',
            type: 'button',
            className: 'dsh-rt-editor-cancel',
            disabled: busy,
            onClick: closeEditor,
          }, t('action.cancel')),
        ]),
      ])
      : createElement('span', { key: 'row', className: 'dsh-rt-user-actions' }, [
        // 与官方 `[时间戳][复制]` 里的复制按钮同款：纯图标 + 悬停文字提示。
        // 可见文字不再占位（官方那一行是图标行，文字按钮会把行高撑歪），
        // 语义由气泡提示 + `aria-label` 承担（可访问名称不缩水）。
        createElement(IconActionButton, {
          key: 'edit',
          glyph: 'edit',
          label: t('action.edit'),
          'data-op': 'edit',
          disabled: busy,
          onClick: openEditor,
        }),
        createElement(IconActionButton, {
          key: 'recall',
          glyph: 'recall',
          // 气泡提示用更完整的 `action.recallUser`（可访问名称不缩水）。
          label: t('action.recallUser'),
          'data-op': 'recall',
          disabled: busy || pausing,
          // Opens the confirmation ONLY — nothing is sent by this click.
          onClick: () => { setFailure(null); setConfirming(true) },
        }),
      ]),
    pausing && createElement('div', { key: 'pausing', className: 'dsh-rt-pause-note', role: 'status' }, t('action.recallPausing')),
    pauseNotice !== null && createElement('div', { key: 'pause-note', className: 'dsh-rt-pause-note', role: 'status' }, pauseNotice),
    refillNotice !== null && createElement('div', { key: 'refill-note', className: 'dsh-rt-refill-note', role: 'status' }, refillNotice),
    // 错误行：`reopenBlocked` 时**在错误提示里**追加兜底动作「仅改文本（保留后续）」。
    // 它挂在错误行内（**不在** `dsh-rt-editor-buttons` 那一排里），也不在任何正常路径
    // 出现 —— 只有重开被守卫/写路径拒绝（`isReopenBlocked`）才渲染。
    failure !== null && createElement('div', { key: 'error', className: 'dsh-rt-error', role: 'status' }, [
      createElement('span', { key: 'text', className: 'dsh-rt-error-text' }, failure),
      reopenBlocked && createElement('div', { key: 'fallback', className: 'dsh-rt-error-fallback' }, [
        createElement('span', { key: 'why', className: 'dsh-rt-error-why' }, t('action.reopenBlocked')),
        createElement('button', {
          key: 'sendOnlyThis',
          type: 'button',
          className: 'dsh-rt-editor-send dsh-rt-fallback-send',
          title: t('action.sendOnlyThisHint'),
          disabled: busy || draft.trim().length === 0,
          onClick: () => run('editAndResend', {
            text: draft,          // 发送值保留原文（不 trim）
            fromScratch: false,   // 兜底=仅改文本（保留后续），不进新分支
          }),
        }, t('action.sendOnlyThis')),
      ]),
    ]),
    // Second confirmation for the destructive recall. The scrim follows the
    // close-guard overlay's rule: a click on the backdrop (never on the card)
    // cancels; Esc is handled by the listener above.
    confirming && createElement('div', {
      key: 'recall-confirm',
      className: 'dsh-rt-confirm-scrim',
      onClick: (event) => { if (event?.target === event?.currentTarget) setConfirming(false) },
    }, [
      createElement('div', { key: 'card', className: 'dsh-rt-modal dsh-rt-confirm-card', role: 'dialog' }, [
        createElement('div', { key: 'title', className: 'dsh-rt-modal-title' }, t('action.recallConfirm')),
        createElement('div', { key: 'desc', className: 'dsh-rt-modal-line' }, t('action.recallConfirmDesc')),
        createElement('div', { key: 'buttons', className: 'dsh-rt-modal-buttons' }, [
          createElement('button', {
            key: 'cancel',
            type: 'button',
            className: 'dsh-rt-editor-cancel',
            disabled: busy,
            onClick: () => setConfirming(false),
          }, t('action.recallConfirmCancel')),
          createElement('button', {
            key: 'yes',
            type: 'button',
            className: 'dsh-rt-editor-send dsh-rt-confirm',
            disabled: busy,
            onClick: () => {
              // 同步闸：双击「确认」只发起一次（暂停+撤回各一次）。
              if (submittingRef.current) return
              submittingRef.current = true
              setConfirming(false)
              pauseThenRecall()
            },
          }, t('action.recallConfirmYes')),
        ]),
      ]),
    ]),
  ])
}

/**
 * Can this marker's hidden rows be brought back with 「恢复显示」?
 *
 * `recall` / `edit` / `regenerate` / `restore`(回档)的隐藏语义 = **撤回/回退**,
 * 正是本能力的目标。两条**不提供**按钮的:
 *  · `fold` —— 归档语义,有既有展开链路(unfold / 压缩边界),且允许 40% 降级;
 *  · `unhide` —— 取消标记自己(再取消一层没有意义)。
 * legacy 老前缀标记永不隐藏 ⇒ 也无从"恢复显示"。
 * ⚠️ 与 lib/host-core.js 的 `MARKER_OP_SEGMENTS` 同词表(两端各自持有,不许分叉)。
 */
const UNHIDE_CANCELLABLE_OPS = new Set(['recall', 'edit', 'regenerate', 'restore'])

/**
 * 「真正恢复」露出的 op 集(0.4.126)—— **比「恢复显示」少一个 `fold`**。
 *
 * 为什么排除 fold:`fold` 的语义是"归档可回填"(它的 marker 遮蔽的是**完成块**),
 * 真正恢复一枚 fold marker = 把整个完成块(实测一例 **52 个** surface 节点,
 * 见 test/true-restore-real.test.js 的 v4 干跑读数)一次性放回**模型上下文**,
 * 上下文会暴涨;压缩本来就有自己的展开链路(unfold / 压缩边界)。
 * ⛔ host 侧 `unshadow` 仍是通用能力(fold marker 同样可恢复,harness/HTTP 可显式调),
 * 这里只是**界面**不主动提供这条易踩的路。
 */
const TRUE_RESTORE_OPS = new Set(['recall', 'edit', 'regenerate', 'restore'])

/** The transient notice row: hides shadowed content, dismissed after the user keeps typing. */
function RecallMarkerRow({ node, sessionId, useChat, t }) {
  const { seq, op, shadowedSeqs, legacy, compact } = node.data
  // Rules of Hooks: every hook runs UNCONDITIONALLY, before any early return.
  // `compact` only decides the render below; compaction checkpoints still render
  // nothing and never enter the hide table (useMarkerHidePlan skips compact
  // markers itself), so moving the calls changes no outward behaviour.
  const dismissed = useMarkerDismissed(useChat, seq, op)
  const hidePlan = useMarkerHidePlan(useChat)
  // 撤销撤回(0.4.124)的点击态:
  //  · `restored` = 本组件实例的即时态 —— 点成功后**立刻**不再注入隐藏 CSS
  //    (React 移除那个 <style> 子节点 ⇒ DOM 里的行当帧恢复,不等宿主推回事件);
  //  · `busy`/`failure` = 在飞/失败可见文案(失败绝不静默)。
  const [restored, setRestored] = useState(false)
  const [unhideBusy, setUnhideBusy] = useState(false)
  const [unhideFailure, setUnhideFailure] = useState(null)
  // 真正恢复(0.4.126)的点击态:'written'(日志已改,待重开) / 'already'(本来就是恢复态)
  const [trueRestoreBusy, setTrueRestoreBusy] = useState(false)
  const [trueRestoreFailure, setTrueRestoreFailure] = useState(null)
  const [trueRestored, setTrueRestored] = useState(null)
  // 本地「已真正恢复」账本(0.4.131,「当场可见」的主路径):宿主写成功后客户端把该 marker
  // 记进账本 ⇒ 当帧不再注入隐藏 CSS、动作行也不再被 useShadowed 抑制。这个 hook 同样
  // **无条件**运行(在任何早退之前),见上面的 Rules of Hooks 注释。
  const locallyTrueRestored = useLocallyTrueRestored(sessionId, node)
  // Compaction checkpoints render nothing here: their only role is feeding
  // useShadowed so compacted messages lose their edit/recall entries.
  if (compact) return null
  const plan = hidePlan.planFor(node.key)
  // 40% **遮蔽比例判定只对自动收起生效** ——
  //   用户显式撤回/编辑/重新生成时，遮蔽即意图 ⇒ 不再降级为"什么都不隐藏"。
  const degradeAllowed = op === 'fold'
  // **撤回/编辑/重新生成就该隐藏，不设开关** ——
  //   `hideShadowed` 由"用户偏好"降级为**恒定隐藏**: 规则里不再读配置，存量配置
  //   中的该字段被忽略，设置面板也不再提供入口。保留两条豁免: ①legacy 老前缀标记
  //   永不隐藏(安全侧, 避免重命名后突然遮掉用户正看着的内容) ②自动收起的 40% 降级
  //   (待新历史整理方案, 不动)。
  const hiddenKeys = legacy ? null
    : ((plan?.degraded === true && degradeAllowed) ? null : (plan?.keys ?? null))
  // 被取消(marker 自己的 notice 行要显示「已恢复显示」,并且**不再注入隐藏规则**)
  // / 点击成功的即时态 —— 两者都让隐藏规则消失。`hiddenKeys` 那一行**逐字不动**
  // (hide-always-on 的生成物守卫按字面钉住它),撤销只在这里叠加。
  const cancelled = plan?.cancelled === true
  // 本地账本命中 = 日志层已中和(宿主已如实回报)⇒ 与"已取消/已恢复显示"同样让隐藏规则消失。
  const displayRestored = cancelled || restored || locallyTrueRestored
  const liveHiddenKeys = displayRestored ? null : hiddenKeys

  // The hide rules must stay mounted even after the notice is dismissed,
  // otherwise the recalled message would reappear. Legacy markers never inject
  // hide rules.
  const css = liveHiddenKeys === null
    ? null
    : (liveHiddenKeys.map((key) => {
        // 修掉此前**嵌错**的选择器（分组头部子句被塞进 JSON.stringify 里 ⇒ 复合键/分组匹配实际失效），
        //   并补一条**静态属性规则**（配合下面的 DOM 标记：命中行加 data-dsh-rt-hidden）。
        const k = JSON.stringify(key)
        return `[data-chat-anchor-key=${k}],[data-chat-flow-key=${k}],[data-chat-node-key=${k}],[data-chat-anchor-key^=${JSON.stringify('[' + k)}],[data-chat-group-key*=${k}]{display:none!important}`
      }).join('') + '[data-dsh-rt-hidden]{display:none!important}')
  // 「已撤回 N 条消息」的 N 与隐藏键**同源**(0.4.124-fix):计划的 `labelCount` 就是
  // 解析那份遮蔽列表时算出来的(① 官方列表长度 / ② 配对审计列表长度 / ③ 区间兜底时 =
  // 实际命中的行数)。回落仅在计划还没算出来时发生(同一渲染帧内不发生)。
  const count = Number.isSafeInteger(plan?.labelCount)
    ? plan.labelCount
    : (Array.isArray(shadowedSeqs) ? shadowedSeqs.length : 0)
  // 禁止静默降级 → 结构性修补:
  //   「该隐藏却没隐藏」的判定**已搬到 hidePlan 的消费侧**(hidePlanOf 的
  //   `missDetails` + `useHideMissReport`:warn + clientReport 两条出口)。
  //   组件内**不再重复判定** —— 规则离不开计划,而计划在 `markers.length === 0` 时
  //   恒为空(组件根本不渲染 ⇒ 原来的判定在这条路径上永远没有日志)。
  const label = op === 'unhide'
    ? t('marker.unhide')
    : op === 'recall'
      ? (count > 1 ? t('marker.recallMany', { count }) : t('marker.recallOne'))
      // 回档 marker 独立文案(公共/私有两版都要有 ⇒ 放在 neutral 块之外)。
      : op === 'restore' ? t('marker.restore')

      : op === 'regenerate' ? t('marker.regenerate') : t('marker.edit')
      
  // A per-marker safety-guard trip (e.g. "start a fresh conversation") and a
  // collective-hide hint appear once, on the first marker row.
  const degradedHint = !legacy && plan?.degraded === true
    ? createElement('div', { key: 'degraded', className: 'dsh-rt-marker-hint' }, t('marker.degradedHint'))
    : null
  const unionHint = !legacy && hidePlan.firstMarkerKey === node.key && hidePlan.rowCount > SHADOW_MIN_ROWS_FOR_RATIO && hidePlan.unionRatio > SHADOW_SAFETY_RATIO
    ? createElement('div', { key: 'union', className: 'dsh-rt-marker-hint' },
        t('marker.unionHint', { count: Math.round(hidePlan.unionRatio * 100) }))
    : null
  // 「恢复显示」按钮(0.4.124 撤销撤回):只在**这条 marker 确实藏着东西**时露出
  // (没有隐藏行 = 没有可恢复的内容)。点成功后按钮消失、notice 行显示「已恢复显示」。
  const canUnhide = !legacy && !displayRestored
    && UNHIDE_CANCELLABLE_OPS.has(op)
    && hiddenKeys !== null && hiddenKeys.length > 0
  const runUnhide = () => {
    setUnhideBusy(true)
    setUnhideFailure(null)
    callOp('unhide', { sessionId, markerSeq: seq }).then(
      (result) => {
        setUnhideBusy(false)
        if (!result || result.ok !== true) {
          setUnhideFailure(opFailureText(result?.error?.code, result?.error?.message ?? null, t))
          return
        }
        // 界面立刻恢复:本组件重渲染 ⇒ 不再注入隐藏 CSS(React 移除 <style>)。
        // 宿主同时把这条取消标记推回 ⇒ 之后的快照走 hidePlanOf 的 durable 路径。
        setRestored(true)
      },
      (error) => {
        setUnhideBusy(false)
        setUnhideFailure(opFailureText(error?.code, error?.message ?? null, t))
      },
    )
  }

  // ── 真正恢复(0.4.126)────────────────────────────────────────────────────
  // 与「恢复显示」并列的第二条替代操作:日志层面中和两段 ⇒ 区间回到**模型面** ⇒ 该区间
  // 重新可编辑/可撤回/可重发(恢复显示做不到这一点:模型面仍被 replace 遮蔽)。
  // 只在**本插件写的、确实藏着东西的**标记上露出(与 canUnhide 同一门槛,外加不含
  // unhide 自己——它没有遮蔽区间)。
  const canTrueRestore = !legacy && !compact && !displayRestored
    && TRUE_RESTORE_OPS.has(op)
    && hiddenKeys !== null && hiddenKeys.length > 0
  const runTrueRestore = () => {
    setTrueRestoreBusy(true)
    setTrueRestoreFailure(null)
    // 0.4.131 起:**不再**传 currentSessionId —— "正在看这个会话"已不是闸,
    // 按钮就该在当前会话里可用。唯一的会话态闸 = 该会话有在途轮次(宿主判 running/stopping/排队),
    // 理由回给客户端可操作文案("先停止当前回复再恢复")。
    callOp('unshadow', { sessionId, markerSeq: seq }).then(
      (result) => {
        setTrueRestoreBusy(false)
        if (!result || result.ok !== true) {
          setTrueRestoreFailure(opFailureText(result?.error?.code, result?.error?.message ?? null, t))
          return
        }
        // ── 「当场可见」:消费宿主的 reread 信号 ──────────────────────────────
        // ⚠️ 载荷形状两层都认:HTTP 通道 = `res.json()` 的信封 `{ok,value}`;
        //    harness/dynamic 通道 = `host.call` 的返回(同样是信封)。旧代码直读
        //    `result.alreadyRestored` 读的是信封层 ⇒ 恒 undefined(与 runningFlagOf 同因)。
        const value = result && typeof result === 'object' && 'value' in result ? result.value : result
        // ① 本地视图账本(恒可用):该 marker 当帧不再注入隐藏 CSS ⇒ 恢复后的内容重新可见。
        //    规则取宿主回的 neutralizedSeqs(载体 seq 必在;auditSeq 也在,一并记入)+ markerId。
        const reread = value?.reread && typeof value.reread === 'object' ? value.reread : null
        const markerId = String(value?.markerId ?? '')
        const seqs = Array.isArray(reread?.neutralizedSeqs) ? reread.neutralizedSeqs : [value?.markerSeq]
        markTrueRestored(sessionId, {
          seq: Number.isSafeInteger(seqs?.[0]) ? seqs[0] : value?.markerSeq,
          auditSeq: Number.isSafeInteger(seqs?.[1]) ? seqs[1] : null,
          markerId,
        })
        // ② 官方会话面重读(尽力):冷会话能从磁盘拿到中和后的日志;热会话(宿主 live-preferred)
        //    拿回旧事件也不影响 —— ① 已经让界面当场正确。
        void rereadSessionView(sessionId).then(
          (outcome) => reportTrueRestoreReread(sessionId, outcome),
          (error) => reportTrueRestoreReread(sessionId, { status: 'failed', detail: pauseErrorText(error) }),
        )
        setTrueRestored(value?.alreadyRestored === true ? 'already' : 'written')
      },
      (error) => {
        setTrueRestoreBusy(false)
        setTrueRestoreFailure(opFailureText(error?.code, error?.message ?? null, t))
      },
    )
  }

  return createElement('div', { className: 'dsh-rt-marker-block', 'data-dismissed': dismissed || undefined }, [
    css !== null && createElement('style', { key: 'hide', dangerouslySetInnerHTML: { __html: css } }),
    !dismissed && createElement('div', { key: 'label', className: 'dsh-rt-marker', role: 'status' }, label),
    !dismissed && canUnhide && createElement('button', {
      key: 'unhide',
      type: 'button',
      className: 'dsh-rt-chip dsh-rt-marker-unhide',
      disabled: unhideBusy,
      title: t('marker.unhideHint'),
      onClick: runUnhide,
    }, unhideBusy ? t('marker.unhiding') : t('marker.unhideAction')),
    // 真正恢复:紧邻「恢复显示」,两者区别(只改界面 vs 改模型面)由 title/hint 说明。
    !dismissed && canTrueRestore && createElement('button', {
      key: 'trueRestore',
      type: 'button',
      className: 'dsh-rt-chip dsh-rt-marker-true-restore',
      disabled: trueRestoreBusy,
      title: t('marker.trueRestoreHint'),
      onClick: runTrueRestore,
    }, trueRestoreBusy ? t('marker.trueRestoring') : t('marker.trueRestoreAction')),
    !dismissed && trueRestored !== null && createElement('div', { key: 'trueRestored', className: 'dsh-rt-marker-restored', role: 'status' },
      trueRestored === 'already' ? t('marker.trueRestore') : `${t('marker.trueRestore')} ${t('marker.trueRestoreReload')}`),
    !dismissed && trueRestoreFailure !== null && createElement('div', { key: 'trueRestoreError', className: 'dsh-rt-marker-hint', role: 'status' }, trueRestoreFailure),
    // `displayRestored` 命中本地账本时不再重复显示「已恢复显示」——
    // 该行由上面的 trueRestored 行(真正恢复)承担,文案更准。
    !dismissed && displayRestored && !locallyTrueRestored && createElement('div', { key: 'restored', className: 'dsh-rt-marker-restored', role: 'status' }, t('marker.restored')),
    !dismissed && unhideFailure !== null && createElement('div', { key: 'unhideError', className: 'dsh-rt-marker-hint', role: 'status' }, unhideFailure),
    !dismissed && degradedHint,
    !dismissed && unionHint,
  ])
}

/** Settings → General: the plugin's two preference toggles. */
function OptionsRow({ t }) {
  const config = useConfig()
  const toggle = (key) => (event) => setConfig({ [key]: event.target.checked })
  const optionRow = (key, labelKey, descKey) => createElement('label', { key, className: 'dsh-rt-option' }, [
    createElement('input', { type: 'checkbox', checked: config[key], onChange: toggle(key) }),
    createElement('span', { className: 'dsh-rt-option-text' }, [
      createElement('span', { className: 'dsh-rt-option-label' }, t(labelKey)),
      createElement('span', { className: 'dsh-rt-option-desc' }, t(descKey)),
    ]),
  ])
  return createElement('div', { className: 'dsh-rt-options' }, [
    createElement('div', { key: 'title', className: 'dsh-rt-options-title' }, t('options.title')),
    createElement('label', { key: 'original', className: 'dsh-rt-option' }, [
      createElement('input', {
        type: 'checkbox',
        checked: config.showOriginalInput,
        onChange: toggle('showOriginalInput'),
      }),
      createElement('span', null, t('options.showOriginalInput')),
    ]),
    // `editFromScratch` 开关已撤除 —— 编辑的主语义恒为「从这条
    //   重开」，「仅改文本（保留后续）」是重开被守卫拒绝后才出现的兜底动作，不是偏好设置。
    //   照 `hideShadowed` 的既有处理方式：CONFIG_DEFAULTS 字段保留、pre-v3 迁移逻辑不动、
    //   判定不读该字段（编辑器主按钮恒发 `fromScratch: true`，见 `isReopenBlocked`）。
    // `hideShadowed` 开关已撤除 —— 撤回/编辑/重新生成恒隐藏，
  //   不再是可配置项，故不在此渲染 optionRow。
    optionRow('versioning', 'options.versioning', 'options.versioningDesc'),
    optionRow('summary', 'options.summary', 'options.summaryDesc'),
    optionRow('git', 'options.git', 'options.gitDesc'),
    optionRow('closeGuard', 'options.closeGuard', 'options.closeGuardDesc'),
    createElement('div', { key: 'retention', className: 'dsh-rt-option dsh-rt-option-number' }, [
      createElement('span', { className: 'dsh-rt-option-text' }, [
        createElement('span', { className: 'dsh-rt-option-label' }, t('options.retention')),
        createElement('span', { className: 'dsh-rt-option-desc' }, t('options.retentionDesc')),
      ]),
      // The input attributes and the handler clamp come from the SAME constants
      // (client-config.js): a range the user can read is a range the store accepts.
      createElement('input', {
        type: 'number',
        min: RETENTION_BOUNDS.min,
        max: RETENTION_BOUNDS.max,
        step: RETENTION_BOUNDS.step,
        className: 'dsh-rt-retention-input',
        value: config.retentionLimit,
        onChange: (event) => {
          setConfig({ retentionLimit: clampRetention(event.target.value) })
        },
      }),
      createElement('span', { className: 'dsh-rt-option-range' }, t('options.retentionRange', RETENTION_BOUNDS)),
    ]),
  ])
}

// Styles (STYLE_ID/CSS): ./client-css.js (split out for the published per-file
// byte limit; imported at the top).

const JUMP_PAGE_BUDGET = 24

/**
 * Switch to a conversation view tab programmatically.
 *
 * The official API offers no setView to third-party views: `actions` is only
 * injected to entries that declare a `store`, and the chat store is private to
 * ui-conversation — so `actions?.setView?.(...)` silently no-ops for plugins
 * (0.4.2 relied on it; verified against the renderer source). The
 * only programmatic path is clicking the tab-bar button — the same path a user
 * click takes. Tab buttons render in registration order (priority, then
 * order): chat=0, trajectory=10, retrace=20. A view with an
 * earlier order would shift the indices; verified on the real harness before
 * relying on the positions.
 */
function switchToViewTab(viewId) {
  const ORDER = { chat: 0, trajectory: 1, retrace: 2 }
  const index = ORDER[viewId]
  if (index === undefined) {
    console.warn(`[dsh-retrace] no tab order registered for "${viewId}"`)
    return
  }
  // Only VISIBLE tablists count — hidden tabbars (settings etc.) must not
  // shift the index (0.4.x review: a document-wide query could click the
  // wrong control). The conversation view's tab bar is the visible one.
  const buttons = [...document.querySelectorAll('[role="tablist"]')]
    .filter((tablist) => tablist.getBoundingClientRect().width > 0)
    .flatMap((tablist) => [...tablist.querySelectorAll('[role="tab"]')])
  const button = buttons[index]
  if (!button) {
    console.warn(`[dsh-retrace] tab "${viewId}" (index ${index}) not found in the conversation tab bar`)
    return
  }
  button.click()
}

/** Count chat nodes regardless of store shape (Map or iterator-only). */
function nodeCountOf(nodes) {
  if (!nodes) return 0
  if (typeof nodes.size === 'number') return nodes.size
  return [...nodes.values()].length
}

/** rAF poll for an element that appears after a view switch + render pass. */
function waitForElement(selector, frames) {
  return new Promise((resolve) => {
    let remaining = frames
    const probe = () => {
      const el = document.querySelector(selector)
      if (el !== null) return resolve(el)
      if (remaining-- <= 0) return resolve(null)
      requestAnimationFrame(probe)
    }
    requestAnimationFrame(probe)
  })
}

/** One-shot highlight for the jumped-to row (removes itself). */
function flashKey(key) {
  const id = `dsh-rt-jump-${key.replace(/[^a-z0-9]/gi, '-')}`
  if (document.querySelector(`style[data-plugin-css="${id}"]`)) return
  const tag = document.createElement('style')
  tag.dataset.pluginCss = id
  tag.textContent = `[data-chat-anchor-key=${JSON.stringify(key)}],[data-chat-flow-key=${JSON.stringify(key)}],[data-chat-node-key=${JSON.stringify(key)}],[data-chat-anchor-key^=${JSON.stringify('[' + JSON.stringify(key))}]{animation:dsh-rt-flash 1.6s ease-out 2}@keyframes dsh-rt-flash{0%,100%{background:transparent}30%,70%{background:var(--dsw-alias-state-business-primary)}55%{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,transparent)}}`
  document.head.appendChild(tag)
  setTimeout(() => tag.remove(), 3400)
}

/**
 * The chat-node key whose anchor is `seq` (or null). `nodes` is the host chat
 * snapshot's node Map (`useChat((s) => s.nodes)`) — the only sanctioned source
 * for the `data-chat-anchor-key` mapping.
 */
function keyOfSeqIn(nodes, seq) {
  if (!nodes || typeof nodes.values !== 'function') return null
  for (const node of nodes.values()) {
    if (node && typeof node.anchorSeq === 'number' && node.anchorSeq === seq) return node.key
  }
  return null
}

/**
 * Resolve the chat anchor key for `seq`, paging the session window as needed.
 *
 * Node access is INJECTED (`readNodes`) because the node list lives in the
 * host's `useChat` snapshot and `useChat` is a React hook: it cannot be called
 * from this plain async function, and the client Session controller's
 * `getSnapshot()` carries no chat nodes at all (verified against
 * `@deepseek-ai/dsh-api-session-controller`: `lib/types/client/sessions/
 * session.js` returns `{sessionId, queue, running, hasMore, …}` with no
 * `chat`/`nodes`). The previous code walked `getSnapshot()` -> `.chat` ->
 * `.nodes` on that snapshot (neither member exists), so every jump silently
 * no-opped.
 *
 * Paging uses the host's official jump loader `store.loadThrough(seq)`
 * ("Jump loader: page backwards until the window covers seq", session.js)
 * when present, falling back to one-page `store.loadOlder()`.
 *
 * Deliberately free of React/DOM so the resolution logic is unit-testable.
 *
 * @returns {Promise<{key: string|null, reason: string, pages: number}>}
 */
async function resolveAnchorKey({ anchorSeq, store, readNodes, budget = 24, settle }) {
  if (typeof anchorSeq !== 'number') return { key: null, reason: 'bad-seq', pages: 0 }
  if (typeof readNodes !== 'function') return { key: null, reason: 'no-node-source', pages: 0 }
  const nodesOf = () => {
    try {
      return readNodes() ?? null
    } catch {
      return null
    }
  }
  let key = keyOfSeqIn(nodesOf(), anchorSeq)
  if (key !== null) return { key, reason: 'already-loaded', pages: 0 }
  const canThrough = typeof store?.loadThrough === 'function'
  const canOlder = typeof store?.loadOlder === 'function'
  if (!canThrough && !canOlder) return { key: null, reason: 'no-load-api', pages: 0 }
  let pages = 0
  if (canThrough) {
    // A loader that throws must still reach the diagnosable path, never an
    // unhandled rejection out of jumpToAnchor.
    try {
      await store.loadThrough(anchorSeq)
    } catch {
      return { key: null, reason: 'load-failed', pages }
    }
    pages += 1
    if (typeof settle === 'function') await settle()
    key = keyOfSeqIn(nodesOf(), anchorSeq)
    if (key !== null) return { key, reason: 'load-through', pages }
  }
  // One-page fallback for hosts without the jump loader; bounded by `budget`.
  while (key === null && canOlder && pages < budget && store.hasMore !== false) {
    const before = nodeCountOf(nodesOf())
    try {
      await store.loadOlder()
    } catch {
      return { key: null, reason: 'load-failed', pages }
    }
    pages += 1
    if (typeof settle === 'function') await settle()
    if (nodeCountOf(nodesOf()) === before) break // empty page: stop, do not spin
    key = keyOfSeqIn(nodesOf(), anchorSeq)
  }
  return key === null
    ? { key: null, reason: 'seq-not-in-window', pages }
    : { key, reason: 'paged', pages }
}

/**
 * A jump that cannot complete must NOT be silent: emit one structured renderer
 * warning plus one host-log line through the existing `clientReport` channel
 * (the client half's only route into the host log — `lib/http.js` prints
 * `source` verbatim). Diagnostics never throw into the click path.
 */
function reportJumpUnavailable(reason, detail = {}) {
  const context = `reason=${reason} seq=${String(detail.anchorSeq)} pages=${Number(detail.pages) || 0}`
    + ` nodeSource=${detail.hasNodeSource === false ? 'missing' : 'present'}`
    + (detail.key ? ` key=${detail.key}` : '')
  console.warn(`[dsh-retrace] jump to anchor unavailable (${context})`)
  try {
    const sent = callOp('clientReport', { id: name, source: `jump-unavailable:${reason}` })
    if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
  } catch { /* diagnostics must never break the click path */ }
}

/**
 * 会话标识写入 / 批量 pin 的失败要**显式报出来**（发布前审计 §B）。
 *
 * 静默吞错是这一族问题（"冷列表里既没会话标识也没名字"）的共同形态：用户看到的是
 * "什么都没发生"，宿主日志里也是 0 命中，无法定位。
 *
 * 两条出口都走：① 渲染器 `console.warn`（人当场可见）；② `clientReport`
 * （客户端侧进入宿主日志的唯一通道，`lib/http.js` 原样打印 `source`）。
 * 诊断只记录，不抛回调用路径。
 */
function reportBadgeFailure(op, detail) {
  const message = detail instanceof Error ? detail.message : String(detail ?? 'unknown')
  console.warn(`[dsh-retrace] ${op} failed: ${message}`)
  try {
    const sent = callOp('clientReport', { id: name, source: `${op}-failed: ${message}`.slice(0, 200) })
    if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
  } catch { /* diagnostics must never break the caller */ }
}

/**
 * 会话标识诊断（**成功路径**也要留痕,按组合去重）:只有失败才报的话,"发了没到"
 * 与"到了没写"在宿主日志里长得一模一样(都是 0 行)。
 */
const badgeInfoSent = new Set()
function reportBadgeInfo(op, detail) {
  const key = `${op}:${detail}`
  if (badgeInfoSent.has(key)) return
  badgeInfoSent.add(key)
  console.warn(`[dsh-retrace] ${op}: ${detail}`)
  try {
    const sent = callOp('clientReport', { id: name, source: `${op}: ${String(detail).slice(0, 180)}` })
    if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
  } catch { /* diagnostics must never break the caller */ }
}

/**
 * 定时器的**安全创建**。
 *
 * ⚠️ 动态客户端 realm 把裸 `setTimeout/setInterval` 换成了会抛错的"教学陷阱"
 * （`dsh-cordis-client-runner` 的 closureTraps，见本文件 scheduleClientReport 的注释）。
 * 裸用会让**整个 apply 抛错** ⇒ 插件 UI 完全不注册（inject=[] definitions=0 slots=0 seats=0）。
 * 真回归就是这条：一个**可选**的会话标识数据拉取把整段初始化带崩。
 * ⇒ 一律走 `window.*`；无 window（单测/无 DOM）退到微任务。
 * @returns {() => void} 取消（安全，不抛）
 */
function safeSchedule(fn, delayMs) {
  try {
    const schedule = typeof window === 'undefined' ? undefined : window.setTimeout
    if (typeof schedule === 'function') {
      const handle = schedule(fn, delayMs)
      return () => { try { window.clearTimeout(handle) } catch { /* ignore */ } }
    }
    if (typeof queueMicrotask === 'function') { queueMicrotask(fn); return () => {} }
  } catch { /* 任何调度失败都不许影响调用方 */ }
  return () => {}
}

/**
 * 冷启动批量 pin 会话标识标题（发布前审计 §B ①）。
 *
 * 为何由客户端发起：宿主启动时的 `bootPin(0)` 只覆盖"启动那一刻已驻留"的会话
 * （20×30s 窗口）；窗口过后才驻留 / 当时未驻留的会话再没有机会 —— 用户看到的
 * 是"列表里没有会话标识、名字也没有"。客户端在插件装载时补一次请求（幂等：宿主对
 * 已含会话标识的会话直接跳过）。
 *
 * 失败处理：不静默 —— 每次失败都 reportBadgeFailure，并退避重试（宿主路由可能
 * 还没就绪）；重试耗尽后留最后一条报告，不再继续。
 *
 * @returns {() => void} 取消挂起的重试（插件卸载时调用）
 */
// public build: batch title-write bootstrap removed
/**
 * Shared jump (checkpoint view): resolve the anchor key FIRST, then
 * switch to the chat tab and scroll the rendered row into view.
 *
 * ORDER IS LOAD-BEARING: `readNodes` is the CALLING view's `useChat` ref, and
 * the host renders one conversation view at a time
 * (`renderSlot('conversation.view', …, { only: active.id })`), so a tab switch
 * UNMOUNTS this view and freezes that ref. Resolving first keeps the `useChat`
 * subscription alive while the store pages the window; paging itself is
 * session-level (`store`) and does not need the chat view mounted. Resolving
 * after the switch only ever worked when the target was already loaded — the
 * paging path (`loadThrough`) always saw the frozen map.
 *
 * Failure semantics — TWO different cases, NOT one rule:
 *  - key UNRESOLVED (`no-node-source` / `no-load-api` / `load-failed` /
 *    `seq-not-in-window`): we never switched tabs, so the user STAYS on the
 *    current view. Switching would unmount it without being able to show the
 *    target — the only effect would be losing context.
 *  - key RESOLVED but the row did not render within the frame budget
 *    (`row-not-rendered`): the tab HAS been switched, so the user is ALREADY on
 *    the chat view; only the scroll/highlight is missing. We report it and stay
 *    there: the target is in the loaded window, and the plugin has no reliable
 *    programmatic way back (see `switchToViewTab`), so switching back would
 *    just hide the loaded target.
 *
 * `readNodes` is supplied by the calling view component from its `useChat`
 * standard prop — a React hook cannot be called here.
 */
async function jumpToAnchor(store, anchorSeq, readNodes) {
  const { key, reason, pages } = await resolveAnchorKey({
    anchorSeq,
    store,
    readNodes,
    budget: JUMP_PAGE_BUDGET,
    // Let the node source re-render (React commit) before reading it again.
    settle: () => new Promise((resolve) => { setTimeout(resolve, 60) }),
  })
  if (key === null) {
    reportJumpUnavailable(reason, {
      anchorSeq,
      pages,
      hasNodeSource: typeof readNodes === 'function',
    })
    return
  }
  // Key known: switch to the chat view (this unmounts the calling view), then
  // poll for its rendered row.
  switchToViewTab('chat')
  const el = await waitForElement(`[data-chat-anchor-key=${JSON.stringify(key)}],[data-chat-flow-key=${JSON.stringify(key)}],[data-chat-node-key=${JSON.stringify(key)}],[data-chat-anchor-key^=${JSON.stringify('[' + JSON.stringify(key))}]`, 90)
  if (el === null) {
    // The tab was already switched (above): the user is on the chat view, only
    // the scroll/highlight is missing. Report it — do not pretend the jump
    // stayed on the original view.
    reportJumpUnavailable('row-not-rendered', { anchorSeq, pages, key })
    return
  }
  el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  flashKey(key)
}

/**
 * Bound a windowed list to the available height.
 *
 * The conversation view area is a flex chain whose middle (`viewArea`,
 * `flex:1 0 auto; min-height:auto`) grows to CONTENT — a virtualized list's
 * tall spacer (N × rowHeight) inflates the whole view to the full list height,
 * so the list never scrolls and the window slice never moves (verified on the
 * real harness the official trajectory view avoids this because
 * its virtualized content contributes no tall spacer). Measuring the list
 * height against the viewport and setting it explicitly caps the spacer's
 * contribution — the view then collapses back to the bounded height.
 */
function bindListHeight(listEl) {
  if (!listEl) return () => {}
  const measure = () => {
    const top = listEl.getBoundingClientRect().top
    const height = Math.max(120, window.innerHeight - top - 16)
    if (Math.abs(listEl.clientHeight - height) > 4) {
      // The list is a flex item (flex:1 → flex-basis:0%); a plain height is
      // ignored by the flex layout, so pin it with flex:none.
      listEl.style.flex = 'none'
      listEl.style.height = `${height}px`
    }
  }
  measure()
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
  ro?.observe(document.body)
  window.addEventListener('resize', measure)
  return () => {
    ro?.disconnect()
    window.removeEventListener('resize', measure)
  }
}

function ensureStyle() {
  if (typeof document === 'undefined') return () => {}
  if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`)) return () => {}
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-retrace'
  tag.dataset.pluginCss = STYLE_ID
  tag.textContent = CSS
  document.head.appendChild(tag)
  return () => {
    tag.remove()
  }
}

// ---------------------------------------------------------------------------
// P1 — Version timeline (header action + floating panel)
// ---------------------------------------------------------------------------
// Data sources, per : the live `session/projection` push frames
// arrive through the `useProjection` standard kit when present (zero polling);
// the HTTP `/versions` route is the fallback (opened on demand + manual
// refresh). Detail reads are lazy `GET /event`; rollback runs
// `POST /rollback/preview` → confirm → `POST /rollback`; the git banner uses
// `GET /git/status` and `POST /git/init`. The list window is a zero-dependency
// fixed-row virtualizer (uniform rows) — @tanstack/react-virtual was evaluated
// but bundling it (~15 KiB) for a list this size is not worth it.

const KIND_ICONS = {
  preimage: '\u29C9', recall: '↩', edit: '✎', regenerate: '↻', restore: '⟲', compaction: '▤', replace: '⇄' }
/** Every kind `classifyBoundaryKind` can emit (lib/version-index.js). */
const BOUNDARY_KINDS = new Set(['recall', 'edit', 'regenerate', 'restore', 'compaction', 'replace'])

function kindLabel(kind, t) {
  return t(`timeline.kind.${kind}`) || kind
}

/**
 * One plain-language line explaining why a boundary happened and what it did —
 * the row's self-description when the record carries no marker text. Falls back
 * to `replace` for any unexpected kind so the row never shows a bare i18n key.
 */
function whyLabel(kind, t) {
  return t(`timeline.why.${BOUNDARY_KINDS.has(kind) ? kind : 'replace'}`)
}

function timeLabel(ms) {
  const date = new Date(ms)
  return `${date.getMonth() + 1}-${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function timelineGet(path) {
  return fetch(`${ROUTE_BASE}${path}`, { headers: retraceConfigHeaders() }).then((res) => {
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`)
    return res.json()
  })
}

/** Format the artifact-count badge. Returns null when `what.artifacts` is absent
 * (the line must then NOT render at all — never `0/0/0`). */
/** Whether a digest carries an artifact line at all (missing ⇒ never 0/0/0). */
function hasArtifacts(artifacts) {
  return artifacts !== undefined && artifacts !== null && typeof artifacts === 'object'
}

function artifactsLabel(artifacts, t) {
  if (!hasArtifacts(artifacts)) return null
  return t('timeline.files', {
    created: artifacts.created ?? 0,
    modified: artifacts.modified ?? 0,
    deleted: artifacts.deleted ?? 0,
  })
}

/** Human role phrase for one `what.replaced[]` entry. */
const ROLE_LABEL_KEYS = { user: 'what.role.user', assistant: 'what.role.assistant', tool: 'what.role.tool' }
/** 用户视角的角色措辞（行里用；旧的 `what.role.*` 保留给别处与既有用例）。 */
/** 轮次（人读）：只认 ≥1 的整数；0/缺失都返回 null。 */
function roundOf(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

const ROLE2_LABEL_KEYS = { user: 'what.role2.user', assistant: 'what.role2.assistant', tool: 'what.role2.tool' }
function roleLabel2(role, t) {
  return t(ROLE2_LABEL_KEYS[role] ?? 'what.role2.unknown')
}

function roleLabel(role, t) {
  return t(ROLE_LABEL_KEYS[role] ?? 'what.role.unknown')
}

/**
 * The boundary digests ("what did this boundary change") + optional LLM
 * summaries. They are NOT in the projection wire: `what` lives in the plugin's
 * OWN artifact, so the client fetches it once per view open and merges by
 * boundarySeq (`GET /summaries` — a pure read, no LLM call ever happens here).
 * A missing/failed read degrades to `null` (rows fall back to the plain counts).
 */
function fetchBoundaryDigests(sessionId) {
  return timelineGet(`/summaries?sessionId=${encodeURIComponent(sessionId)}`)
    .then((body) => (body && body.ok === true && body.value ? body.value : null))
    .catch(() => null)
}

/** boundarySeq → digest record Map (empty Map when the read returned nothing). */
function indexDigests(value) {
  const records = Array.isArray(value?.records) ? value.records : []
  return new Map(records.map((record) => [record.boundarySeq, record]))
}

/**
 * Normalize the server outline forest (`value.tree`, lib/boundary-tree.js) into a
 * Map. The server already decided nesting with EXACT set membership; the client
 * only follows `parent`/`children` links and never infers from numeric ranges.
 * `null` when the field is absent (old artifacts) ⇒ the caller renders flat.
 */
function indexTree(value) {
  const raw = value?.tree
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const map = new Map()
  for (const [key, node] of Object.entries(raw)) {
    const seq = Number(key)
    if (!Number.isSafeInteger(seq) || node === null || typeof node !== 'object') continue
    map.set(seq, {
      parent: Number.isSafeInteger(node.parent) ? node.parent : null,
      children: Array.isArray(node.children) ? node.children.filter((child) => Number.isSafeInteger(child)) : [],
      discardedCount: Number.isSafeInteger(node.discardedCount) ? node.discardedCount : null,
    })
  }
  return map.size > 0 ? map : null
}

/** Nesting levels that get their own colour (L1..L3); deeper folds to a hint. */
const TREE_MAX_LEVEL = 3

/**
 * How many levels a node has been granted (deep-level fix).
 *
 * The tree stops at `TREE_MAX_LEVEL` levels; a node below the cap shows a
 * clickable 「还有 N 层」 entry instead of a dead end. `true` is the legacy
 * "opened one level" value (rows already used a boolean Map).
 */
function budgetOf(value, fallback = 0) {
  if (value === true) return 1
  if (value === false) return 0
  if (Number.isInteger(value)) return value > 0 ? value : 0
  return fallback
}

/**
 * Compact row height: exactly TWO text lines (动作·时间·计数 + 一条内容行).
 * Must stay in sync with the three row heights in the stylesheet
 * (`.dsh-rt-version` / `.dsh-rt-tree-toggle` / `.dsh-rt-fallback`).
 */
const ROW_H = 60
/** One extra detail line revealed by the row-level › entry. */
const DETAIL_H = 18
/**
 * Content lines shown WITHOUT expanding (reading order): ② 现在这条
 * and ③ 原来的内容. Both must be readable in the compact row — an entry whose
 * anchor is hidden behind a click is exactly what the reader complained about.
 * Everything past these goes into the expandable detail block.
 */
const SHOWN_CONTENT_LINES = 2

/** One indent step per granted depth level (user decision the step
 * follows how deep the user has opened, it does NOT stop at the 3rd level —
 * a deep chain must not look flat again). */
const INDENT_PX = 14
/** Sanity cap only (a 9-level chain = 126px); effectively "no cap" in practice. */
const INDENT_MAX_LEVEL = 12
/**
 * 给悬浮收起条用的视口高度估计（与虚拟窗口里那处 `scrollTop + 640` 同值：那个
 * 640 被渲染卡死的回归用例钉在源码里，这里不重复引用它，只保持同一个量级）。
 * 只影响"展开层是否横跨视口"的判定，不参与任何行高/offsets。
 */
const LIST_VIEWPORT_H = 640

/**
 * Left padding of one row: `已放开深度 × 14px`.
 * NOTE: indentation is DEPTH, colour is CLASS — they are deliberately separate
 * (`levelClassOf` keeps three colours so a deep chain does not turn into a
 * rainbow).
 */
/** 纯文本层级引导符：每级一个 `│ `（可复制、可读屏）。 */
/** The plain-text guide of one level: `│ ` (copy-paste keeps the hierarchy). */
function indentGuide(level) {
  const depth = Number.isFinite(level) && level > 0 ? Math.floor(level) : 0
  return '\u2502 '.repeat(Math.min(depth, INDENT_MAX_LEVEL))
}

/**
 * One guide per OPENED level: `│ ` glyphs, each with its own level colour class.
 * CSS draws each of them as a thin coloured bar, so "who is under whom" no longer
 * depends on measuring 14px (user feedback 14px 被图标和文字淹没).
 * Colours still stop at three levels (`TREE_MAX_LEVEL`); the bars do not.
 */
function guideSpans(level) {
  const depth = Number.isFinite(level) && level > 0 ? Math.floor(level) : 0
  const spans = []
  for (let step = 1; step <= Math.min(depth, INDENT_MAX_LEVEL); step += 1) {
    spans.push(createElement('span', {
      key: `guide-${step}`,
      className: `dsh-rt-indent-guide dsh-rt-indent-guide-${Math.min(step, TREE_MAX_LEVEL)}`,
    }, indentGuide(1)))
  }
  return spans
}

function indentOf(level) {
  const depth = Number.isFinite(level) && level > 0 ? Math.floor(level) : 0
  return `${Math.min(depth, INDENT_MAX_LEVEL) * INDENT_PX}px`
}

/**
 * The colour class of one row: L1/L2/L3 keep their own colour and everything
 * deeper REUSES L3 (`TREE_MAX_LEVEL` is a colour cap, not an indent cap).
 */
function levelClassOf(level) {
  const depth = Number.isFinite(level) && level >= 1 ? Math.floor(level) : 0
  return depth === 0 ? '' : ` dsh-rt-level-${Math.min(depth, TREE_MAX_LEVEL)}`
}

/**
 * THE height of one display row — the ONLY place a row height is decided.
 *
 * Every `kind` has an explicit finite budget and an unknown kind falls back to
 * `ROW_H`, so no future row kind can ever produce `undefined`/`NaN` here.
 * white-screen regression: a non-finite height made the prefix-sum
 * offsets NaN and the window search inconsistent; the row model and the row
 * renderer now BOTH call this function, so they cannot drift apart either.
 *
 * The compact row reserves one line per shown content line (② / ③) and one more
 * per detail line while the row is open, so nothing is ever clipped.
 *
 * @param {{kind?:string, detailOpen?:boolean, detailCount?:number, contentCount?:number}} row
 * @returns {number} a finite pixel height
 */
function rowHeightOf(row) {
  if (row?.kind === 'row') {
    const content = Number.isFinite(row.contentCount) && row.contentCount > 0 ? Math.floor(row.contentCount) : 1
    const shown = Math.min(SHOWN_CONTENT_LINES, content)
    const detail = row.detailOpen === true && Number.isFinite(row.detailCount) && row.detailCount > 0
      ? Math.floor(row.detailCount)
      : 0
    return ROW_H + Math.max(0, shown - 1) * DETAIL_H + detail * DETAIL_H
  }
  // collapsed / expanded / depth / fallback / unknown → exactly one compact row.
  return ROW_H
}

/**
 * Build the outline display list from the ordered boundary records plus the
 * server forest. Rows are `{kind: 'row'|'fallback'|'collapsed'|'depth', …}`.
 *
 * - `tree === null` ⇒ every row is a level-0 current-path row (flat).
 * - A node with children collapses to `还有 N 次改动`; expanding shows ONE level.
 *   Level > 3 folds to a `还有 N 层` hint.
 * - Nested rows never render 「延续」 (those paths have no continuation).
 * - R20: a QUIET change (`digest.quiet === true`, the server's explicit marker)
 *   takes NO main-timeline row at all. It still keeps the outline skeleton
 *   (children stay reachable through the collapsed hint) because dropping the
 *   node would break the tree (server tree is byte-identical to the baseline
 *   only when the quiet scaffolding row exists). The quiet changes themselves
 *   are listed in the bottom collapsed 「简单改动」 block.
 * - A boundary with no digest content renders as a plain-text `fallback` row
 *   (never blank): `quiet === true` is not the same as "no what".
 * Nesting is NEVER inferred by the client (no numeric ranges) — only the
 * server's `parent`/`children` links are followed.
 */
function buildDisplayRows({ versions, digests, tree, expanded, detailOpen = null, t = null, collapseQuiet = true }) {
  const list = Array.isArray(versions) ? versions : []
  // `t` is only used to detect the artifact line; a key-echo fallback keeps the
  // row model callable from tests (the LINE COUNT is translation-independent).
  const tr = typeof t === 'function' ? t : (key) => key
  const digestOf = (seq) => (digests instanceof Map ? digests.get(seq) : undefined)
  // R20: quiet = the server's EXPLICIT structural marker (`quiet:true`): the four
  // summary gates all failed AND the artifact counts are a definite 0/0/0. A
  // missing digest is NOT quiet (it is an unreadable/old boundary and must stay
  // visible as a plain-text row).
  const isQuiet = (seq) => digestOf(seq)?.quiet === true
  const nodeOf = (seq) => (tree instanceof Map ? tree.get(seq) : undefined)
  const childrenOf = (seq) => nodeOf(seq)?.children ?? []
  const isNested = (seq) => { const node = nodeOf(seq); return node !== undefined && node.parent !== null }
  const depthBelow = (seq, seen = new Set()) => {
    if (seen.has(seq)) return 0
    seen.add(seq)
    const kids = childrenOf(seq)
    return kids.length === 0 ? 0 : 1 + Math.max(...kids.map((kid) => depthBelow(kid, seen)))
  }
  const descendants = (seq, seen = new Set()) => {
    if (seen.has(seq)) return 0
    seen.add(seq)
    return childrenOf(seq).reduce((sum, kid) => sum + 1 + descendants(kid, seen), 0)
  }
  // 防御(与上面 flatten 同因):只有当**父边界已加载**时才挂到父下;父链缺环(分页/
  // 过滤/宿主替换)⇒ 该节点自己当根:不让"祖先不在本页"把整棵子树吞掉。
  const anchoredToLoadedParent = (seq, seen = new Set()) => {
    const node = nodeOf(seq)
    if (node === undefined || node.parent === null) return false
    if (seen.has(seq) || seen.size > 4096) return true // 环/超深:按挂靠处理,由上层兜底
    seen.add(seq)
    if (!bySeq.has(node.parent)) return false // 父边界没加载 ⇒ 不能挂靠
    return true
  }
  // `expanded` values are the per-node DEPTH BUDGET (levels opened below that
  // node; `true` is the legacy one-level form). DEFAULT: COLLAPSED for every node
  // — nothing auto-expands, the user clicks whichever row/chip they want to open
  // (user decision "我们应该是默认收起——使用者点击才展开").
  // An explicit `false` (user collapsed it) and any positive number behave the
  // same way as before; per-node budgets still drive the 「还有 N 层」 entries.
  const grantedOf = (seq) => budgetOf(expanded instanceof Map ? expanded.get(seq) : undefined)
  const isExpanded = (seq) => grantedOf(seq) >= 1
  // A node may show its children when either the base allowance covers this
  // level, or the user has granted this node enough levels (one per click).
  const canOpen = (seq, level) => level < TREE_MAX_LEVEL + grantedOf(seq)
  const bySeq = new Map(list.map((record) => [record.boundarySeq, record]))
  const rows = []
  // EVERY row goes through here ⇒ every row carries a finite `height`.
  const push = (row) => { row.height = rowHeightOf(row); rows.push(row) }
  const emitNode = (seq, level) => {
    const record = bySeq.get(seq)
    if (record === undefined) return
    const kids = childrenOf(seq)
    // P1(2026-11-12 真机反馈「只渲染 4 条」的第二根因):R20 的"简单改动"压缩把
    // **静默档**从主列表里摘掉(真机 66 个读档点里 57 个是 quiet ⇒ 只剩 4 行,而顶部
    // 仍写「已显示 40」)。读档点列表的用途是"逐条挑一个回档",静默档也是**可回的读档点**
    // ⇒ 该列表关闭压缩(collapseQuiet=false),静默档照常成行、可预览/可回;时间线(全量
    // 大纲)仍保留 R20 压缩。
    if (isQuiet(seq) && collapseQuiet) {
      // R20: no main-timeline row. Keep the skeleton so nested content stays
      // reachable (the quiet node is a real node in the server forest).
      if (kids.length > 0) {
        if (!canOpen(seq, level)) {
          push({
            kind: 'depth', seq, level, granted: grantedOf(seq),
            remaining: depthBelow(seq), count: descendants(seq),
            // one click = exactly one more level, even for a node far below the cap
            next: Math.max(grantedOf(seq) + 1, level - TREE_MAX_LEVEL + 1),
          })
        } else if (isExpanded(seq)) {
          // 重复/无意义的输入（安静档）挂在谁下面就要缩进一级，彼此同级也没关系：
          // 子行落在 level + 1（此前是 level ⇒ 与父档对齐、看不出层级）。
          emitCollapseChips(seq, level + 1, kids)
        }
        else push({ kind: 'collapsed', seq, level: level + 1, granted: grantedOf(seq), remaining: depthBelow(seq), count: descendants(seq) })
      }
      return
    }
    const digest = digestOf(seq)
    const fallback = digest === undefined || digest === null || digest.what === undefined || digest.what === null
    // Compact two-line row. The detail block is one click away; its height is
    // reserved from the SAME line list the renderer walks (`whatLineList`), so
    // `overflow:hidden` can never eat content.
    const compactionBoundary = record.kind === 'compaction' || digest?.what?.op === 'compaction'
    const contentCount = fallback
      ? 1
      : Math.max(1, whatLineList(digest.what, summaryTextOf(digest), {
          suppressContinue: level > 0,
          artifacts: artifactsLabel(digest.what?.artifacts, tr),
          compaction: compactionBoundary,
          now: digest.now ?? record.now ?? null,
          kind: record.kind,
        }).lines.length)
    const detailCount = fallback ? 0 : Math.max(0, contentCount - SHOWN_CONTENT_LINES)
    const open = detailCount > 0 && detailOpen instanceof Map && detailOpen.get(seq) === true
    push({
      kind: fallback ? 'fallback' : 'row',
      record,
      digest,
      level,
      current: !isNested(seq),
      discardedCount: nodeOf(seq)?.discardedCount ?? null,
      // 轮次（人读）：来自摘要/派生记录；取不到就是 null ⇒ 行首整段省略
      turn: roundOf(digest?.turn) ?? roundOf(record.turn),
      // 「现在这条」来自读端（存储/派生记录都补过），没有就是 null
      now: digest?.now ?? record.now ?? null,
      granted: grantedOf(seq),
      contentCount,
      detailCount,
      detailOpen: open,
    })
    if (kids.length === 0) return
    if (!canOpen(seq, level)) {
      push({
        kind: 'depth', seq, level, granted: grantedOf(seq),
        remaining: depthBelow(seq), count: descendants(seq),
        next: Math.max(grantedOf(seq) + 1, level - TREE_MAX_LEVEL + 1),
      })
      return
    }
    if (!isExpanded(seq)) {
      push({ kind: 'collapsed', seq, level: level + 1, granted: grantedOf(seq), remaining: depthBelow(seq), count: descendants(seq) })
      return
    }
    // 真机反馈：展开后原入口被 children 取代 ⇒ "有展开没收起"。
    // 第三版反馈：收起入口要三处都有 —— **开头 + 末尾**各一枚（悬浮
    // 那枚在视图里，见 `collapseHintOf` / `CollapseHint`），否则用户得滚到底部才收得掉。
    emitCollapseChips(seq, level + 1, kids)
  }
  const emitGroup = (seqs, level) => { for (const seq of seqs) emitNode(seq, level) }
  /**
   * 展开层的两枚收起入口：**开头**（父行之下、子行之上）+ **末尾**（子行之后）。
   * 用户口径：「收起这个按钮应该在开头、展开层内悬浮、尾部都有，
   * 要不必须到底部才能收起」。两枚是同一个动作（`onToggle(seq)`），只是位置不同；
   * 第三处（展开层内悬浮）在视图层，见 `collapseHintOf` / `CollapseHint`。
   */
  const emitCollapseChips = (seq, chipLevel, kids) => {
    const label = hintLabelOf(seq)
    const chip = (position) => push({
      kind: 'expanded', seq, level: chipLevel, granted: grantedOf(seq),
      count: descendants(seq), position, hintLabel: label,
    })
    chip('head')
    emitGroup(kids, chipLevel)
    chip('tail')
  }
  /** 悬浮收起条上写哪一档：优先"第 N 轮"（日志里取得到才有），否则动作名。 */
  const hintLabelOf = (seq) => {
    const turn = roundOf(digestOf(seq)?.turn) ?? roundOf(bySeq.get(seq)?.turn)
    return turn === null ? kindLabel(bySeq.get(seq)?.kind, tr) : tr('timeline.round', { n: turn })
  }
  emitGroup(list.map((record) => record.boundarySeq).filter((seq) => !anchoredToLoadedParent(seq)), 0)
  return rows
}

/**
 * First row index still visible at `scrollTop` (two rows of slack above).
 * Row heights are no longer uniform (an expanded row is taller), so the window
 * is found from the prefix-sum offsets instead of `scrollTop / ROW_H`.
 */
/**
 * 展开层内悬浮收起条的判定（纯函数，不参与行高/offsets）。
 *
 * 用户口径：收起入口三处都要有（开头 / 展开层内悬浮 / 末尾），
 * 否则用户得滚到底部才收得掉。开头/末尾两枚是**行**（见 `emitCollapseChips`）；
 * 第三枚是浮层：当某一档的展开层**横跨整个视口**（开头那枚已在视口上方、末尾那枚
 * 还在视口下方）时，用户在视口里能看到子行却够不到任何收起入口 ⇒ 给一个浮层入口。
 *
 * 返回最深的那一档（用户在看的通常是最内层），没有就返回 null，也不返回
 * `#seq` 之类的原始坐标。
 *
 * @param {{rows:object[], offsets:number[], scrollTop:number, viewportHeight:number}} input
 * @returns {{seq:number, level:number, label:string}|null}
 */
function collapseHintOf({ rows, offsets, scrollTop, viewportHeight }) {
  if (!Array.isArray(rows) || !Array.isArray(offsets)) return null
  if (!Number.isFinite(scrollTop) || !Number.isFinite(viewportHeight)) return null
  const bottom = scrollTop + Math.max(0, viewportHeight)
  let best = null
  for (let head = 0; head < rows.length; head += 1) {
    const row = rows[head]
    if (row?.kind !== 'expanded' || row.position !== 'head') continue
    let tail = -1
    for (let i = head + 1; i < rows.length; i += 1) {
      if (rows[i]?.kind === 'expanded' && rows[i].seq === row.seq && rows[i].position === 'tail') { tail = i; break }
    }
    if (tail < 0) continue
    const headBottom = (Number.isFinite(offsets[head]) ? offsets[head] : 0) + (row.height ?? ROW_H)
    const tailTop = Number.isFinite(offsets[tail]) ? offsets[tail] : 0
    if (headBottom > scrollTop) continue      // 开头那枚还在视口里 ⇒ 够得着
    if (tailTop < bottom) continue            // 末尾那枚已经进视口 ⇒ 够得着
    if (best === null || row.level > best.level) {
      best = { seq: row.seq, level: row.level, label: String(row.hintLabel ?? '') }
    }
  }
  return best
}

function visibleFrom(rows, offsets, scrollTop) {
  // Binary search (offsets are sorted): first row whose bottom edge is below
  // `scrollTop`. Keeps the regression fixed — never a per-row scan.
  let lo = 0
  let hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (offsets[mid] + (rows[mid].height ?? ROW_H) <= scrollTop) lo = mid + 1
    else hi = mid
  }
  return Math.max(0, lo - 2)
}

/**
 * Clamp a computed row index into `[0, length]`.
 * Second line of defence: the window search is exact, but any future
 * change that lets a non-finite height in must not be able to render a
 * non-existent row. `NaN`/negative → 0, beyond the end → `length`.
 */
function clampIndex(value, length) {
  // NaN / undefined / non-numbers → 0; +Infinity → length (the end of the list).
  if (typeof value !== 'number' || Number.isNaN(value)) return 0
  return Math.min(Math.max(value, 0), length)
}

/** One past the last row whose top edge is above `bottom` (two rows of slack). */
function visibleTo(rows, offsets, bottom) {
  let lo = 0
  let hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (offsets[mid] < bottom) lo = mid + 1
    else hi = mid
  }
  return Math.min(rows.length, lo + 2)
}

/**
 * Scroll anchoring (real-machine feedback: "收起后滚动位置跳动").
 *
 * A toggle changes the total row height by `delta` (negative when collapsing).
 * Rows BELOW the toggle shift by `delta`; when the toggle sits ABOVE the
 * viewport that shift would move the content under the viewport (a jump), so
 * `scrollTop` is moved by the same delta. A change entirely BELOW the viewport
 * needs no compensation — the browser only clamps the bottom edge.
 */
function anchoredScrollTop({ scrollTop, anchorOffset, delta }) {
  if (!Number.isFinite(delta) || delta === 0) return scrollTop
  if (!(anchorOffset < scrollTop)) return scrollTop
  return Math.max(0, scrollTop + delta)
}

/** R20 — the quiet/simple changes, in timeline order, for the bottom block. */
function quietRecordsOf(versions, digests) {
  const list = Array.isArray(versions) ? versions : []
  const digestOf = (seq) => (digests instanceof Map ? digests.get(seq) : undefined)
  return list.filter((record) => digestOf(record.boundarySeq)?.quiet === true)
}

/**
 * R24 \u2014 split the quiet changes into CONSECUTIVE runs. "Consecutive" means
 * adjacent in the timeline: a non-quiet boundary between two quiet ones starts a
 * new run (the measured data has 30 runs / 18 of length 1, so merging by
 * adjacency is the real shape — merging every quiet record regardless of
 * position would claim a continuity that is not there).
 * Only runs of \u22652 are merged into one expandable line; a run of 1 stays a
 * single visible row (never merged away).
 */
function quietRunsOf(versions, digests) {
  const list = Array.isArray(versions) ? versions : []
  const digestOf = (seq) => (digests instanceof Map ? digests.get(seq) : undefined)
  const runs = []
  let run = []
  for (const record of list) {
    // 0.4.148: 前像行（负占位 seq）不参与 quiet 分组（它不是读档点）。
    if (!record || record.preimage === true) continue
    if (!Number.isSafeInteger(record.boundarySeq) || record.boundarySeq < 0) continue
    if (digestOf(record.boundarySeq)?.quiet === true) {
      run.push(record)
    } else if (run.length > 0) {
      runs.push(run)
      run = []
    }
  }
  if (run.length > 0) runs.push(run)
  return runs
}
/**
 * R31 — the 「现在的路」 start line. The "start" of the live path is the
 * EARLIEST boundary (smallest boundarySeq — the list order is not trusted here):
 * its AI summary when there is one, else its verbatim continuation excerpt, else
 * the honest message count. Never a placeholder, never blank.
 */
function pathStartOf(versions, digests) {
  const list = Array.isArray(versions) ? versions : []
  // 0.4.148: 起点只认**全量读档点**。统一列表里 checkpoint 条目的
  // `boundarySeq = -(index+1)` 是渲染用占位，不是会话位置 ⇒ 显式跳过
  // （负值/非安全整数/`preimage` 行一律不参与"起点"）。
  const rows = list.filter((record) => record && record.preimage !== true
    && Number.isSafeInteger(record.boundarySeq) && record.boundarySeq >= 0)
  if (rows.length === 0) return null
  let first = rows[0]
  for (const record of rows) {
    if (record.boundarySeq < first.boundarySeq) first = record
  }
  const digest = digests instanceof Map ? digests.get(first.boundarySeq) : undefined
  return {
    summary: digest?.called === true && typeof digest.summary === 'string' ? digest.summary : null,
    text: typeof digest?.what?.new?.excerpt === 'string' ? digest.what.new.excerpt : '',
    count: first.messageCount,
  }
}

/**
 * P1 — Version timeline as an official conversation view tab (,
 * 0.4.2 trajectory-leverage): rendered in the `conversation.view` slot (a tab
 * next to 对话/轨迹). The versions data channel stays plugin-owned — the live
 * `session/projection` push frames arrive through
 * `useProjection('retrace/versions')` when present (zero polling), with the
 * HTTP `/versions` route as fallback — because versions are DERIVED data the
 * official event stream does not carry. The view shell, view switching,
 * paging and the trajectory handoff reuse the official mechanisms.
 */
/**
 * Export ONE restore entry as a STORE-method zip (pure, testable):
 *   manifest.json (always) + original.md (conversation text, when known)
 *   + every affected file at its relative path (bytes preserved; deleted
 *     entries only appear in the manifest, no file is fabricated).
 * Read-only: building the archive never calls a rollback op.
 */
const base64ToBytes = (value) => {
  if (typeof atob === 'function') {
    const binary = atob(String(value))
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  }
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(String(value), 'base64'))
  throw new Error('base64 decoder unavailable')
}

export function buildRestoreArchive(payload) {
  const manifest = payload?.manifest ?? {}
  const files = Array.isArray(payload?.files) ? payload.files : []
  const entries = [{ path: 'manifest.json', bytes: new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`) }]
  const original = typeof payload?.originalText === 'string' ? payload.originalText : ''
  if (original !== '') entries.push({ path: 'original.md', bytes: new TextEncoder().encode(original) })
  for (const file of files) {
    if (!file || file.deleted === true || typeof file.path !== 'string' || typeof file.base64 !== 'string') continue
    entries.push({ path: file.path, bytes: base64ToBytes(file.base64) })
  }
  return {
    filename: typeof payload?.filename === 'string' && payload.filename !== '' ? payload.filename : 'retrace-export.zip',
    bytes: buildZip(entries),
    entries: entries.map((entry) => entry.path),
  }
}

/** Browser-only download helper for binary archives; absent DOM ⇒ explicit no-op. */
/**
 * 读档点搜索/类型过滤（纯函数）：按轮次（数字）或关键词（类型名/原文/版本号）过滤；
 * `kind === 'all'` 不过滤类型。返回保持原顺序的新数组。
 */
export function filterRestoreEntries(entries, { query = '', kind = 'all', t = null } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const text = String(query ?? '').trim()
  const kindFilter = String(kind ?? 'all')
  const tr = typeof t === 'function' ? t : (key) => key
  return list.filter((entry) => {
    const entryKind = entry?.kind ?? ''
    if (kindFilter !== 'all' && entryKind !== kindFilter) return false
    if (text === '') return true
    const turn = Number.isSafeInteger(entry?.turn) ? String(entry.turn) : ''
    if (/^\d+$/.test(text)) return turn !== '' && turn === text
    const haystack = `${turn}\n${entry?.markerText ?? ''}\n${entry?.versionId ?? ''}\n${kindLabel(entryKind, tr)}\n${entry?.preimage === true ? 'preimage' : ''}`.toLowerCase()
    return haystack.includes(text.toLowerCase())
  })
}

/**
 * 读档点「骨架」：把扁平行按**轮次**分组（同轮编辑/撤回/恢复等嵌套在一条轮次行下），
 * 默认展开一层（`closed` 只记显式收起的轮次）；轮次缺失的行保持原位。
 * 行的 `level` 统一 +1（分支缩进由调用方传入的 `row.branchLevel` 决定配色）。
 */
export function groupRestoreRowsByTurn(rows, { closed = new Set(), t = null } = {}) {
  const list = Array.isArray(rows) ? rows : []
  const groups = new Map()
  const order = []
  for (const row of list) {
    const turn = roundOf(row?.record?.turn) ?? roundOf(row?.turn)
    if (turn === null) continue
    if (!groups.has(turn)) { groups.set(turn, []); order.push(turn) }
    groups.get(turn).push(row)
  }
  const out = []
  const emitted = new Set()
  for (const row of list) {
    const turn = roundOf(row?.record?.turn) ?? roundOf(row?.turn)
    if (turn === null) { out.push(row); continue }
    if (emitted.has(turn)) continue
    emitted.add(turn)
    const members = groups.get(turn) ?? []
    const open = !(closed instanceof Set) || !closed.has(turn)
    out.push({
      kind: 'turn-group',
      turn,
      count: members.length,
      open,
      level: 0,
      height: 28,
      jumpSeq: members[0]?.record?.boundarySeq ?? members[0]?.seq ?? null,
      group: true,
    })
    if (!open) continue
    for (const member of members) out.push({ ...member, level: (Number.isInteger(member.level) ? member.level : 0) + 1 })
  }
  return out
}

/**
 * 多选导出（纯函数，只读）：把多条 `restoreExport` 载荷打成一个 zip。
 * - `manifest.json`：format/mode/exportFormat/count/entries（不含内部生成机制）；
 * - 每条：`entries/<n>-<versionId>/original.md` 或 `data.json`（按 format），
 *   以及该条的文件字节（base64 解码后原样放入同目录）。
 * 不做任何回档调用。格式 json ⇒ data.json（结构化原文+文件清单）；md ⇒ original.md。
 */
export function buildRestoreArchiveMulti(items, { format = 'json', filename = '' } = {}) {
  const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : []
  const exportFormat = format === 'md' ? 'md' : 'json'
  const zipEntries = []
  const manifestEntries = []
  const encoder = new TextEncoder()
  list.forEach((item, index) => {
    const payload = item.payload ?? item
    const manifest = payload?.manifest ?? {}
    const versionId = String(item.versionId ?? manifest.versionId ?? `entry-${index + 1}`)
    const dir = `entries/${String(index + 1).padStart(3, '0')}-${versionId}`
    const originalText = typeof payload?.originalText === 'string' ? payload.originalText : ''
    const filePaths = []
    const files = Array.isArray(payload?.files) ? payload.files : []
    for (const file of files) {
      if (!file || file.deleted === true || typeof file.path !== 'string' || typeof file.base64 !== 'string') continue
      const rel = file.path.replace(/^\/+/, '')
      if (rel === '') continue
      zipEntries.push({ path: `${dir}/files/${rel}`, bytes: base64ToBytes(file.base64) })
      filePaths.push(rel)
    }
    if (exportFormat === 'md') {
      if (originalText !== '') zipEntries.push({ path: `${dir}/original.md`, bytes: encoder.encode(originalText) })
    } else {
      const data = {
        format: 'dsh-retrace/restore-export-entry@1',
        versionId,
        kind: manifest.kind ?? item.kind ?? null,
        turn: Number.isSafeInteger(manifest.turn) ? manifest.turn : null,
        createdAt: manifest.createdAt ?? null,
        originalText,
        files: filePaths,
      }
      zipEntries.push({ path: `${dir}/data.json`, bytes: encoder.encode(`${JSON.stringify(data, null, 2)}\n`) })
    }
    manifestEntries.push({ versionId, files: filePaths, dir })
  })
  const manifest = {
    format: 'dsh-retrace/restore-export@2',
    mode: 'multi',
    exportFormat,
    count: manifestEntries.length,
    entries: manifestEntries,
  }
  const entries = [
    { path: 'manifest.json', bytes: encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`) },
    ...zipEntries,
  ]
  return {
    filename: typeof filename === 'string' && filename !== '' ? filename : `retrace-export-${manifestEntries.length}-${exportFormat}.zip`,
    bytes: buildZip(entries),
    entries: entries.map((entry) => entry.path),
    manifest,
  }
}

function downloadBytesFile(filename, bytes) {
  try {
    if (typeof Blob === 'undefined' || typeof document === 'undefined' || typeof URL === 'undefined'
      || typeof URL.createObjectURL !== 'function' || typeof document.createElement !== 'function') return false
    const blob = new Blob([bytes], { type: 'application/zip' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.rel = 'noopener'
    document.body?.appendChild?.(anchor)
    anchor.click?.()
    anchor.remove?.()
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
    return true
  } catch { return false }
}


/** One preview modal for BOTH sources (risk note + per-file actions + stale). */
function RetraceView({ sessionId, useChat, useProjection, t, actions, store }) {
  const [versions, setVersions] = useState(null)
  // Host-side surface replacements filtered out of the list (count only).
  const [hostReplacements, setHostReplacements] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  // git 状态三态（0.4.135 特性②「一键 git init」判空放行）：
  //   undefined = 还没拿到 /git/status 的答复（config.git=false / 请求失败）⇒ git 行不渲染；
  //   null      = 拿到答复且 `value:null`（非仓）⇒ **渲染 init 按钮**（此前被 `git !== null`
  //               的渲染门吃掉 —— 恰好在要修的非仓场景里不给入口，特性②的真缺陷）；
  //   {…}       = 仓库状态；有 headHash ⇒ 仓库行，无 headHash ⇒ init 按钮。
  const [git, setGit] = useState(undefined)
  const [gitBusy, setGitBusy] = useState(false)
  const [preview, setPreview] = useState(null)
  const [previewScope, setPreviewScope] = useState('both')
  // 语义会话标识：默认空,异步从 host 会话标识表拿（工作区+序号语义）。
  // 不用 FNV 兜底显示——该规则产出的是语义码,不是随机 hash。
  const [badge, setBadge] = useState('')
  const [rollbackBusy, setRollbackBusy] = useState(false)
  const [scrollTop, setScrollTop] = useState(0)
  const [doctor, setDoctor] = useState(null)
  // issue #7:历史版本往标题写过「[会话标识]」前缀 ⇒ 这里给一个**手动清理**入口(只重命名标题,
  // 不动会话内容)。状态机:null | {busy} | {done:{scanned,restored,skipped,failed}} | {error}
  const [titleClean, setTitleClean] = useState(null)
  // boundarySeq → boundary digest record (`what` + optional `summary`). Not in
  // the projection wire; fetched once per open and refreshed with the list.
  const [digests, setDigests] = useState(null)
  // Server outline forest (`value.tree`) — null when absent (flat fallback).
  const [tree, setTree] = useState(null)
  // Explicit expand toggles: seq → bool (outline nesting).
  const [expanded, setExpanded] = useState(null)
  // 「现在的路」与「简单改动」块默认压缩（不持久化）。
  const [pathOpen, setPathOpen] = useState(false)
  const [quietOpen, setQuietOpen] = useState(false)
  // R24: expanded ≥2-runs inside the quiet block (`quiet:<seq>` → bool).
  const [openRuns, setOpenRuns] = useState(null)
  // Row-level detail (`boundarySeq` → bool): reveals the extra content lines.
  const [detailOpen, setDetailOpen] = useState(null)
  // 统一恢复列表（读档点 + 检查点前像）：server 合并排序（轮次/时间）+ 分页。
  const [restorePage, setRestorePage] = useState({ loading: true, error: null, entries: null, total: 0, hasMore: false, limit: 20, unavailable: false })
  // 读档点骨架/搜索/多选导出：轮次分组默认展开一层；搜索只影响已加载页。
  const [restoreQuery, setRestoreQuery] = useState('')
  const [restoreKind, setRestoreKind] = useState('all')
  const [closedTurns, setClosedTurns] = useState(() => new Set())
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const [exportFormat, setExportFormat] = useState('json')

  // Live push-frame path (projection standard kit) — falls back to HTTP.
  const projected = typeof useProjection === 'function' ? useProjection('retrace/versions') : undefined

  // Chat node source for jumps: `useChat` is a `conversation.view` standard prop
  // (host contract; the host's own chat view reads `useChat((s) => s.nodes)`).
  // The ref keeps the LATEST nodes readable from the click handler; because it
  // only updates on render, jumpToAnchor must resolve the key BEFORE the tab
  // switch unmounts this view.
  const chatNodes = useChatNodes(useChat)
  const chatNodesRef = useRef(chatNodes)
  chatNodesRef.current = chatNodes
  const chatOrder = useChatOrder(useChat)

  useEffect(() => {
    if (projected && Array.isArray(projected.versions)) setVersions(projected.versions)
    if (Number.isSafeInteger(projected?.hostReplacementCount)) setHostReplacements(projected.hostReplacementCount)
  }, [projected])

  const refresh = () => {
    setLoading(true)
    setError(null)
    refreshDigests()
    timelineGet(`/versions?sessionId=${encodeURIComponent(sessionId)}`)
      .then((result) => {
        if (!result || result.ok !== true) { setError(timelineFailureText(result, t)); return }
        setVersions(result.value?.versions ?? [])
        if (Number.isSafeInteger(result.value?.hostReplacementCount)) setHostReplacements(result.value.hostReplacementCount)
      })
      .catch((cause) => setError(opFailureText(cause?.code, cause?.message ?? null, t)))
      .finally(() => setLoading(false))
  }

  /** Fetch the boundary digests (`what`) + any stored summaries for this session. */
  const refreshDigests = () => {
    fetchBoundaryDigests(sessionId).then((value) => {
      setDigests(indexDigests(value))
      setTree(indexTree(value))
      if (Number.isSafeInteger(value?.hostReplacementCount)) setHostReplacements(value.hostReplacementCount)
    })
  }

  const refreshGit = () => {
    if (getConfig().git !== true) return
    timelineGet(`/git/status?sessionId=${encodeURIComponent(sessionId)}`)
      // `value:null`（非仓）与"没拿到答复"必须区分：前者给 init 入口，后者不猜状态
      // （避免在仓里误引导 init；服务端护栏①也会拒，但界面不该先误导）。
      .then((result) => setGit(result?.ok === true ? (result.value ?? null) : undefined))
      .catch(() => setGit(undefined))
  }

  // Mount-time load: projection push frames arrive live when the host mounts
  // the registry; HTTP is the on-demand fallback for minimal compositions.
  //
  // ⚠️ 真机空列表故障：兜底规则此前是 `projected === undefined` —— 只覆盖
  // "**完全没有**投影"。宿主注册了投影单元、但这一帧的 view 不含 `versions`（冷启动/
  // 首帧未就绪/注册表存在而数据还没折出来）时，`projected` 是**有值的**、`versions`
  // 却读不到 ⇒ 既不用它、也**不走 HTTP 兜底** ⇒ 读档点永远显示"还没有读档点"，
  // 而且不报错（静默降级）。规则改为"**读不到 versions 数组就兜底**"。
  useEffect(() => {
    if (!projected || !Array.isArray(projected.versions)) refresh()
    refreshGit()
    // The digest/summary read is independent of the versions source (projection
    // or HTTP) and must run even when push frames are live.
    refreshDigests()
    // Compression pre-check: flag turn-null markers that would break /compact.
    timelineGet(`/doctor?sessionId=${encodeURIComponent(sessionId)}`)
      .then((result) => setDoctor(result?.ok === true ? result.value : null))
      .catch(() => setDoctor(null))
    // 会话绑定标识（session binding id）—— **只读读取**：不重命名、不写标题、
    // 不改会话内容（issue #7 对外口径）。读取失败不静默（宿主日志）。
    // 语义会话标识：host 会话标识表优先（工作区+序号）；表里没有的会话
    // 由 host 的解析器按"钉住 + 追加"给出，不再回退 FNV。
    callOp('sessionBadge', { sessionId }).then((result) => {
      if (result && result.ok === true && typeof result.value?.badge === 'string') {
        setBadge(result.value.badge)
        rememberBadge(sessionId, result.value.badge)
        // 码刚到手 ⇒ 重扫一次侧栏（冷启动时 badgeMap 可能还没到，行上没有徽标）。
        refreshSidebarBadges()
      } else {
        reportBadgeFailure('sessionBadge', result?.error?.message ?? 'response has no badge')
      }
    }).catch((cause) => reportBadgeFailure('sessionBadge', cause))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ---- 统一恢复列表（读档点 + 检查点前像）----
  // restoreList 不可用（旧宿主 / 测试桩）⇒ entries=null，回退到原 versions 列表。
  // 0.4.148（P2 修复，取"真 offset 分页"路线）：
  //   旧实现恒 `offset:0` + `limit+20`，服务端钳 limit≤100 ⇒ 超过 100 条后
  //   「加载更多」永远请求同一页、hasMore 恒 true（按钮不灭）。现在按真实
  //   offset 追加：每次 offset = 已显示条数、limit = 20，直到 hasMore=false。
  //   选它而不是"把上限抬到 500"：上限分页只是把不可达点后移，无法覆盖任意
  //   规模；offset 分页对任意条数都可达，且服务端 mergeRestoreEntries 已支持。
  const loadRestore = ({ offset = 0, limit = 20, append = false } = {}) => {
    setRestorePage((prev) => ({ ...prev, loading: true, error: null, limit, offset }))
    callOp('restoreList', { sessionId, offset, limit }).then((envelope) => {
      const value = envelope?.value
      if (!envelope || envelope.ok !== true || !Array.isArray(value?.entries)) {
        // 旧宿主（无 restoreList）⇒ explicit "too old" notice; never a silent
        // partial list. Other failures keep their readable error.
        const missing = envelope?.ok === false && envelope?.error?.code === 'unknown-op'
        setRestorePage({
          loading: false,
          error: missing ? null : opFailureText(envelope?.error?.code, envelope?.error?.message ?? null, t),
          entries: null, total: 0, hasMore: false, limit, offset, unavailable: missing,
        })
        return
      }
      setRestorePage((prev) => {
        const entries = append ? [...(Array.isArray(prev.entries) ? prev.entries : []), ...value.entries] : value.entries
        return {
          loading: false,
          error: null,
          entries,
          total: Number.isSafeInteger(value.total) ? value.total : entries.length,
          hasMore: value.hasMore === true,
          limit,
          offset,
          unavailable: false,
        }
      })
    }).catch((cause) => {
      const text = String(cause?.message ?? cause)
      const missing = /\b404\b/.test(text)
      setRestorePage((prev) => ({ ...prev, loading: false, entries: null, error: missing ? null : opFailureText(cause?.code, cause?.message ?? (typeof cause === 'string' ? cause : null), t), unavailable: missing }))
    })
  }
  useEffect(() => {
    loadRestore({ offset: 0, limit: 20 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  const staleOf = (envelope) => {
    const code = envelope?.error?.code ?? 'internal'
    const staleCodes = ['preview-expired', 'file-conflict', 'version-invalid']
    return { code, error: opFailureText(code, envelope?.error?.message ?? null, t), stale: staleCodes.includes(code) }
  }
  // 回档/预览失败一律走 code 映射（未映射 ⇒ 非 CJK message 或 generic；原文只进日志）。
  const previewErrorText = (mode, cause) => (
    mode === 'readpoint'
      ? rollbackFailureText('error.rollbackPreview', cause, t)
      : opFailureText(cause?.code ?? 'internal', typeof cause === 'string' ? cause : cause?.message ?? null, t))

  /**
   * 导出另存为：只打包该条目内容（zip：manifest.json + 文件前像 / original.md），
   * 导出只读：不调用回档、不改工作区。检查点前像由 host 读取（只读 op），失败则退化为
   * 仅 manifest 的归档并显式提示。
   */
  const exportRestoreEntry = (record) => {
    const fallback = {
      filename: `retrace-${record.preimage === true ? 'checkpoint' : 'readpoint'}-${record.turn ?? 'x'}-${record.versionId}.zip`,
      manifest: {
        format: 'dsh-retrace/restore-export@1',
        source: record.preimage === true ? 'checkpoint' : 'readpoint',
        versionId: record.versionId,
        kind: record.kind,
        turn: Number.isSafeInteger(record.turn) ? record.turn : null,
        createdAt: record.createdAt ?? null,
        files: [],
        note: 'host export unavailable; manifest only',
      },
      files: [],
      originalText: record.markerText ?? '',
    }
    const download = (payload) => {
      const archive = buildRestoreArchive(payload)
      downloadBytesFile(archive.filename, archive.bytes)
    }
    callOp('restoreExport', { sessionId, versionId: record.versionId }).then((envelope) => {
      download(envelope?.ok === true && envelope.value ? envelope.value : fallback)
    }).catch(() => download(fallback))
  }

  /** 多选导出（只读）：逐条取 export 载荷 → 合并成一个 zip（manifest+原文/文件字节）。 */
  const exportSelected = () => {
    if (selectedEntries.length === 0) return
    const fallbackFor = (record) => ({
      manifest: {
        format: 'dsh-retrace/restore-export@1',
        source: record.preimage === true ? 'checkpoint' : 'readpoint',
        versionId: record.versionId,
        kind: record.kind,
        turn: Number.isSafeInteger(record.turn) ? record.turn : null,
        createdAt: record.createdAt ?? null,
        files: [],
        note: 'host export unavailable; manifest only',
      },
      files: [],
      originalText: record.markerText ?? '',
    })
    Promise.all(selectedEntries.map((record) => callOp('restoreExport', { sessionId, versionId: record.versionId })
      .then((envelope) => (envelope?.ok === true && envelope.value ? envelope.value : fallbackFor(record)))
      .catch(() => fallbackFor(record)))).then((payloads) => {
      const archive = buildRestoreArchiveMulti(payloads.map((payload, index) => ({ payload, versionId: selectedEntries[index]?.versionId })), { format: exportFormat })
      downloadBytesFile(archive.filename, archive.bytes)
    }).catch((cause) => {
      reportBadgeFailure('restoreExport', `多选导出失败: ${cause?.message ?? cause}`)
    })
  }

  // Jump: switch to the chat tab (tab-bar click — `actions?.setView?.()` is a
  // silent no-op for store-less third-party views), page up via the session
  // store's official `loadThrough(seq)` until the anchor seq is loaded, then
  // scroll the chat row into view. Node lookup rides the `useChat` standard
  // prop (the client Session controller's snapshot has no chat nodes).
  // The whole flow runs here because the view switch unmounts this view.
  const jump = (boundarySeq) => jumpToAnchor(store, boundarySeq, () => chatNodesRef.current)
  // 「跳转」跳到这一档**现在对应的那条消息**（② 现在这条）；读端没给出对应物时
  // 退回原来的边界 seq（纯导航，不改语义、不新增入口）。
  const jumpRow = (row) => jump(jumpTargetOf(row))

  const requestPreview = (record, options = {}) => {
    // Quiet changes touched no artifacts: their rollback is CONTEXT ONLY.
    const contextOnly = options.contextOnly === true
    const scope = contextOnly ? 'context' : 'both'
    setPreviewScope(scope)
    setPreview({ record, versionId: record.versionId, kind: record.kind, boundarySeq: record.boundarySeq, contextOnly, data: null, error: null, stale: false })
    callOp('rollback/preview', { sessionId, versionId: record.versionId, scope }).then((result) => {
      setPreview((prev) => {
        if (!prev || prev.versionId !== record.versionId) return prev
        if (result?.ok !== true) {
          const code = result?.error?.code ?? 'internal'
          const stale = ['preview-expired', 'file-conflict', 'version-invalid'].includes(code)
          return { ...prev, data: null, error: stale ? null : rollbackFailureText('error.rollbackPreview', result?.error ?? null, t), stale }
        }
        const hasFiles = result.value?.hasFilePreimage !== false
        const pending = result.value?.pending === true
        if (!hasFiles || pending) setPreviewScope('context')
        return { ...prev, data: result.value, error: null, stale: false, hasFilePreimage: hasFiles, pending }
      })
    }).catch((cause) => {
      // rejected callOp（非 2xx / 传输失败）此前**完全被吞**——预览
      // 永久停在「加载中…」、确认键永久 disabled，宿主也没有一行日志。现在写进
      // 同一个错误槽（保留原始 cause），UI 才显示得出可读原因。
      setPreview((prev) => prev && prev.versionId === record.versionId
        ? { ...prev, data: null, error: rollbackFailureText('error.rollbackPreview', cause, t) }
        : prev)
    })
  }

  const confirmRollback = () => {
    if (!preview) return
    setRollbackBusy(true)
    const payload = {
      sessionId,
      versionId: preview.versionId,
      scope: previewScope,
      ...(typeof preview.data?.previewToken === 'string' ? { previewToken: preview.data.previewToken } : {}),
    }
    callOp('rollback', payload).then((result) => {
      setRollbackBusy(false)
      if (!result || result.ok !== true) {
        const code = result?.error?.code ?? 'internal'
        const stale = ['preview-expired', 'file-conflict', 'version-invalid'].includes(code)
        setPreview((prev) => (prev
          ? { ...prev, data: stale ? prev.data : prev.data, error: stale ? null : rollbackFailureText('error.rollback', result?.error ?? null, t), stale }
          : prev))
        return
      }
      setPreview(null)
      // 同上：读不到 versions 就兜底，而不是只在"完全没有投影"时兜底。
      if (!projected || !Array.isArray(projected.versions)) refresh()
      if (Array.isArray(restorePage.entries)) loadRestore({ offset: 0, limit: Math.max(20, restorePage.entries.length) })
      refreshGit()
    }).catch((cause) => {
      // 失败要**复位 busy**：否则确认键一直 disabled、预览停在「回退中…」。
      setRollbackBusy(false)
      setPreview((prev) => prev && { ...prev, error: rollbackFailureText('error.rollback', cause, t) })
    })
  }

  /**
   * issue #7:把历史版本写进会话标题的插件前缀清掉(ASCII `[id]` 与全角 `【id】` 都支持;
   * 服务端只走官方 `sessionTitle.rename`,**不写会话日志/消息**;无前缀的标题原样跳过 ⇒
   * 幂等:再点一次 restored=0)。
   * 失败要**可见**(ok:false 与网络异常都落到 error 状态),不做静默兜底。
   */
  const cleanTitles = () => {
    if (!window.confirm(t('title.cleanConfirm'))) return
    setTitleClean({ busy: true })
    callOp('restoreSessionTitles', {}).then((result) => {
      if (!result || result.ok !== true) {
        const code = result?.error?.code ?? 'internal'
        setTitleClean({ error: opFailureText(code, result?.error?.message ?? null, t) })
        return
      }
      const value = result.value ?? {}
      const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0)
      setTitleClean({ done: {
        scanned: count(value.scanned),
        restored: count(value.restored),
        skipped: count(value.skipped),
        failed: count(value.failed),
        // 未驻留会话:官方 rename 需要会话对象 ⇒ 打开该会话后再点一次即可清理
        pending: count(value.pending),
      } })
    }).catch((cause) => {
      // 网络/HTTP 失败同样可见(状态整体替换 ⇒ 按钮照旧可点,不留下永久禁用)
      setTitleClean({ error: opFailureText(undefined, String(cause?.message ?? cause), t) })
    })
  }

  const initGit = () => {
    if (!window.confirm(t('timeline.gitInitConfirm'))) return
    setGitBusy(true)
    callOp('git/init', { sessionId }).then((result) => {
      setGitBusy(false)
      refreshGit()
    }).catch(() => {
      // 失败必须复位 busy（否则按钮永久 disabled）；状态重取（服务端护栏①可能拒了 init）。
      setGitBusy(false)
      refreshGit()
    })
  }

  // ---- windowed list (zero-dep) ----
  // Belt-and-braces: the server already filters host-side surface replacements
  // out of `/versions` (viewVersionIndex). An older cached wire could still
  // carry them, and they are NOT the user's changes, so never render them.
  // Unified list: restoreList entries (host-merged/sorted/paged) when available;
  // otherwise the old versions list — the page keeps working on hosts without
  // the op (and on the old test stubs).
  const unifiedList = Array.isArray(restorePage.entries)
    ? restorePage.entries.map((entry, index) => (entry?.source === 'checkpoint'
      ? {
          versionId: entry.versionId,
          boundarySeq: -(index + 1),
          createdAt: entry.createdAt,
          kind: 'preimage',
          markerText: '',
          messageCount: entry.messageCount ?? 0,
          turn: Number.isSafeInteger(entry.turn) ? entry.turn : null,
          fileCount: entry.fileCount ?? 0,
          hasFilePreimage: entry.hasFilePreimage === true,
          filesUnavailable: entry.filesUnavailable === true,
          pending: entry.pending === true,
          warnings: Array.isArray(entry.warnings) ? entry.warnings : [],
          preimage: true,
          jumpSeq: entry.boundarySeq,
        }
      : { ...entry, preimage: false }))
    : null
  const list = unifiedList ?? (versions ?? []).filter((record) => record?.kind !== 'replace')
  // Outline display list (flat when `tree` is absent; nested per the server forest).
  // Rows are COMPACT (ROW_H = two lines); an open detail block adds DETAIL_H per line.
  // ── P1 根因(2026-11-12 真机反馈「只渲染 4 条」)─────────────────────────────
  // `tree`(outline forest,lib/boundary-tree.js)是**整会话**算的:parent(C)= 覆盖 C 的
  // 那个边界。而读档点是**分页**列表(20/页),页内只带一部分边界 ⇒ 绝大多数行的 parent
  // 落在**未加载的页外**,`buildDisplayRows` 只从 `!isNested` 的根开始 emit
  //(`lib/client.js:3448`)⇒ 这些行既不渲染、也没有任何 chip 能到达 ⇒ 静默丢失
  // (真机:total 64、已加载 40、实际只渲染 4)。
  // 读档点是要"逐条看/逐条回"的清单,不是层级大纲 ⇒ 分页时**不套 forest**(扁平化),
  // 行数 = 已加载条数 = 顶部「已显示」;层级只在完整历史的大纲(versions 全量)上保留。
  const restoreMode = Array.isArray(restorePage.entries)
  const outlineTree = restoreMode ? null : tree
  // 搜索/类型过滤：只作用于读档点列表（已加载页），时间线大纲保持全量。
  const displayList = restoreMode
    ? filterRestoreEntries(list, { query: restoreQuery, kind: restoreKind, t })
    : list
  // 读档点列表:不套森林 + 不压缩静默档 ⇒ 每一条已加载的读档点都占一行(可回),
  // 与顶部「已显示」严格一致;时间线(全量大纲)保持原行为。
  const flatRows = buildDisplayRows({
    versions: displayList, digests, tree: outlineTree, expanded, detailOpen, t, collapseQuiet: !restoreMode,
  })
  // 骨架：读档点按轮次分组（默认展开一层，`closedTurns` 记显式收起的轮次）。
  const rows = restoreMode ? groupRestoreRowsByTurn(flatRows, { closed: closedTurns, t }) : flatRows
  // 0.4.148: 顶部总数用 host 的 total（不是当前页长度）；「已显示」才是本页行数。
  const totalCount = Array.isArray(restorePage.entries)
    ? (Number.isSafeInteger(restorePage.total) ? restorePage.total : list.length)
    : list.length
  const shownCount = displayList.length
  // 分支缩进配色：父边界已加载时取它在树上的层深（读档点扁平模式树为空 ⇒ 全部为 0）。
  const branchLevelOf = (record) => {
    if (!(tree instanceof Map) || !record) return 0
    let level = 0
    let cursor = Number.isSafeInteger(record.boundarySeq) ? tree.get(record.boundarySeq) : null
    while (cursor && cursor.parent !== null && level < 3) { level += 1; cursor = tree.get(cursor.parent) ?? null }
    return level
  }
  const toggleTurnGroup = (turn) => setClosedTurns((prev) => {
    const next = new Set(prev)
    if (next.has(turn)) next.delete(turn); else next.add(turn)
    return next
  })
  const toggleSelect = (versionId) => setSelectedIds((prev) => {
    const next = new Set(prev)
    if (typeof versionId !== 'string' || versionId === '') return next
    if (next.has(versionId)) next.delete(versionId); else next.add(versionId)
    return next
  })
  const selectedEntries = Array.isArray(restorePage.entries)
    ? restorePage.entries.filter((entry) => selectedIds instanceof Set && selectedIds.has(entry?.versionId))
    : []
  // 渲染卡死修复：带起始索引切片，渲染用索引算 top（原 `list.indexOf`
  // 是 O(N²)）。行高不再恒定（展开明细的行更高）⇒ top 与前缀和挂钩，
  // 仍然只渲染可见行。
  const offsets = new Array(rows.length)
  let totalHeight = 0
  for (let i = 0; i < rows.length; i += 1) {
    offsets[i] = totalHeight
    totalHeight += rows[i].height ?? ROW_H
  }
  // 白屏故障的第二道防线。**根治**在
  // `rowHeightOf` + 行模型唯一的 `push`（每个 kind 都有确定的有限高度，见
  // 那次故障的复现报告：真根因其实是 state updater 里的未绑定变量），所以这里
  // 理论上不可能命中；保留净化 + 夹紧只为防将来有人绕过 `push` 直接塞行。
  for (let i = 0; i < offsets.length; i++) {
    if (!Number.isFinite(offsets[i])) offsets[i] = i * ROW_H
  }
  const visibleStart = clampIndex(visibleFrom(rows, offsets, scrollTop), rows.length)
  const visibleEnd = Math.max(visibleStart, clampIndex(visibleTo(rows, offsets, scrollTop + 640), rows.length))
  const visible = rows.slice(visibleStart, visibleEnd)
  const collapseHint = collapseHintOf({ rows, offsets, scrollTop, viewportHeight: LIST_VIEWPORT_H })
  const rowKey = (row) => row.record?.versionId ?? (row.kind === 'turn-group' ? `turn:${row.turn}` : `${row.kind}:${row.seq}`)
  // Scroll anchoring: capture where the toggled row sits BEFORE the height change
  // and compensate afterwards (only when that row is above the viewport).
  const listRef = useRef(null)
  const anchorRef = useRef(null)
  const toggleWithAnchor = (row, apply) => {
    const index = row === null || row === undefined ? -1 : rows.findIndex((candidate) => rowKey(candidate) === rowKey(row))
    anchorRef.current = { offset: index >= 0 ? offsets[index] : 0, scrollTop, totalBefore: totalHeight }
    apply()
  }
  const toggle = (key) => {
    // BIND the row: the updater below runs during the NEXT RENDER (React invokes
    // state updaters in the render phase), so referencing an unbound name here
    // threw a ReferenceError inside render and took the whole host GUI down
    // (white-screen regression).
    const target = rows.find((row) => row.seq === key || row.record?.boundarySeq === key) ?? null
    toggleWithAnchor(target, () => setExpanded((prev) => {
      const next = new Map(prev instanceof Map ? prev : [])
      // Default is COLLAPSED, so "open" ⇒ 1 and "close" ⇒ `false` (an explicit
      // collapse, kept distinct from the default in the state).
      const open = target !== null && budgetOf(target.granted, 0) > 0
      next.set(key, open ? false : 1)
      return next
    }))
  }
  // 深层档：点一次「还有 N 层」把这一档的深度预算提到行模型算好的
  // 下一档（一次恰好放开一级；不是"一次全展开"）。收起走同一个 toggle（→ 0）。
  const deepen = (seq, next) => toggleWithAnchor(
    rows.find((row) => row.seq === seq) ?? null,
    () => setExpanded((prev) => {
      const map = new Map(prev instanceof Map ? prev : [])
      map.set(seq, Number.isInteger(next) && next > 0 ? next : budgetOf(map.get(seq)) + 1)
      return map
    }),
  )
  const toggleDetail = (seq) => toggleWithAnchor(
    rows.find((row) => row.record?.boundarySeq === seq) ?? null,
    () => setDetailOpen((prev) => {
      const next = new Map(prev instanceof Map ? prev : [])
      next.set(seq, next.get(seq) !== true)
      return next
    }),
  )
  useEffect(() => {
    const anchor = anchorRef.current
    anchorRef.current = null
    if (anchor === null) return
    const next = anchoredScrollTop({ scrollTop: anchor.scrollTop, anchorOffset: anchor.offset, delta: totalHeight - anchor.totalBefore })
    if (next === anchor.scrollTop) return
    setScrollTop(next)
    if (listRef.current) listRef.current.scrollTop = next
  }, [totalHeight])
  // Always drop the anchor after the render settles: a toggle that changes NO
  // height (e.g. expanding a node whose children emit no row) must not leave a
  // stale anchor behind for the next toggle.
  useEffect(() => { anchorRef.current = null })
  const rounds = roundsOf(chatNodesRef.current, chatOrder)
  // R20/R24: the quiet changes, grouped into consecutive runs (≥2 folds into one
  // expandable line inside the bottom block).
  // 0.4.148: 底部两块的统计一律用**全量**数据，不拿分页页充当全量。
  // 全量 = projection/HTTP 的 versions；拿不到时才退回当前页。
  const fullVersions = Array.isArray(versions) && versions.length > 0 ? versions : list
  // 读档点模式下静默档已在列表里成行 ⇒ 底部「简单改动」块不再重复列一遍(否则同一条改动
  // 出现两处,而且那块只列不可回)。时间线模式保持原样。
  const quietRuns = restoreMode ? [] : quietRunsOf(fullVersions, digests)
  const toggleRun = (key) => setOpenRuns((prev) => {
    const next = new Map(prev instanceof Map ? prev : [])
    next.set(key, next.get(key) !== true)
    return next
  })
  // R22: the quiet rows' action is pure navigation to the newest live message.
  const jumpLatest = () => {
    const seq = latestSeqOf(chatNodesRef.current, chatOrder)
    if (typeof seq === 'number') jump(seq)
  }
  // R31: the 「现在的路」 start line (summary if any, else the verbatim text).
  const pathStart = pathStartOf(fullVersions, digests)

  // Same view-area height trap as the fork list (see bindListHeight).
  useEffect(() => {
    if (list.length === 0) return undefined
    return bindListHeight(document.querySelector('.dsh-rt-view .dsh-rt-timeline-list'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.length])

  return createElement('div', { className: 'dsh-rt-view' }, [
    createElement('div', { key: 'head', className: 'dsh-rt-timeline-head' }, [
      createElement('span', { key: 'title', className: 'dsh-rt-timeline-title' }, t('timeline.title')),
      // 会话铭牌：所有界面统一展示会话标识，沟通任务用
      sessionId && createElement('code', { key: 'badge', className: 'dsh-rt-fork-badge-code', title: t('badge.hint') }, `[${badge}]`),
      createElement('button', {
        key: 'refresh',
        type: 'button',
        className: 'dsh-rt-chip',
        onClick: refresh,
      }, t('timeline.refresh')),
    ]),

    // 概念解释：常驻一句，说清「版本是什么 + 能拿它做什么」（空态也有）。
    // 页首说明（固定，不随虚拟滚动消失）：这是什么 + 共几次 + 顺序提示
    createElement('div', { key: 'intro', className: 'dsh-rt-view-intro' }, [
      createElement('span', { key: 'what', className: 'dsh-rt-intro-what' }, t('timeline.intro', { total: totalCount, shown: shownCount })),
      createElement('span', { key: 'order', className: 'dsh-rt-intro-order' },
        t(Array.isArray(restorePage.entries) ? 'restore.orderHint' : 'timeline.orderHint')),
    ]),

    // 读档点工具条：搜索（轮次/关键词）+ 类型过滤 + 多选导出（只读）。
    restoreMode && createElement('div', { key: 'restore-tools', className: 'dsh-rt-restore-tools' }, [
      createElement('input', {
        key: 'search',
        type: 'search',
        className: 'dsh-rt-search',
        value: restoreQuery,
        placeholder: t('restore.searchPlaceholder'),
        'aria-label': t('restore.searchPlaceholder'),
        onChange: (event) => setRestoreQuery(event.target.value),
      }),
      createElement('select', {
        key: 'kind',
        className: 'dsh-rt-filter',
        value: restoreKind,
        'aria-label': t('restore.kindAll'),
        onChange: (event) => setRestoreKind(event.target.value),
      }, [
        createElement('option', { key: 'all', value: 'all' }, t('restore.kindAll')),
        ...['edit', 'recall', 'regenerate', 'restore', 'compaction'].map((kind) => createElement('option', { key: kind, value: kind }, kindLabel(kind, t))),

      ].filter(Boolean)),
      createElement('span', { key: 'count', className: 'dsh-rt-filter-count' }, `${displayList.length}/${list.length}`),
      createElement('button', {
        key: 'select-all',
        type: 'button',
        className: 'dsh-rt-chip',
        onClick: () => setSelectedIds((prev) => {
          const next = new Set(prev)
          const visibleIds = displayList.map((entry) => entry?.versionId).filter((id) => typeof id === 'string')
          const allSelected = visibleIds.length > 0 && visibleIds.every((id) => next.has(id))
          for (const id of visibleIds) { if (allSelected) next.delete(id); else next.add(id) }
          return next
        }),
      }, t('restore.selectAll')),
      createElement('select', {
        key: 'format',
        className: 'dsh-rt-filter',
        value: exportFormat,
        'aria-label': t('restore.export'),
        onChange: (event) => setExportFormat(event.target.value === 'md' ? 'md' : 'json'),
      }, [
        createElement('option', { key: 'json', value: 'json' }, 'JSON'),
        createElement('option', { key: 'md', value: 'md' }, 'Markdown'),
      ]),
      createElement('button', {
        key: 'export-selected',
        type: 'button',
        className: 'dsh-rt-chip dsh-rt-chip-danger',
        disabled: selectedEntries.length === 0,
        onClick: exportSelected,
      }, t('restore.exportSelected', { count: selectedEntries.length })),
    ]),

    // issue #7:标题旧前缀清理(一次性维护动作)。入口放读档点页顶部,结果/失败都在原地可见。
    createElement('div', { key: 'title-clean', className: 'dsh-rt-title-clean' }, [
      createElement('button', {
        key: 'clean',
        type: 'button',
        className: 'dsh-rt-chip dsh-rt-title-clean-btn',
        disabled: titleClean?.busy === true,
        onClick: cleanTitles,
        title: t('title.cleanHint'),
      }, titleClean?.busy === true ? t('title.cleaning') : t('title.clean')),
      titleClean?.done !== undefined && createElement('span', { key: 'result', className: 'dsh-rt-title-clean-result' },
        t('title.cleanDone', {
          scanned: titleClean.done.scanned,
          restored: titleClean.done.restored,
          skipped: titleClean.done.skipped,
        })
        + (titleClean.done.failed > 0 ? t('title.cleanFailedCount', { failed: titleClean.done.failed }) : '')
        + (titleClean.done.pending > 0 ? t('title.cleanPending', { pending: titleClean.done.pending }) : '')),
      titleClean?.error !== undefined && createElement('span', { key: 'error', className: 'dsh-rt-error dsh-rt-title-clean-error' },
        t('title.cleanError', { message: titleClean.error })),
    ]),

    restorePage.unavailable === true && createElement('div', { key: 'host-old', className: 'dsh-rt-error dsh-rt-host-old' }, t('restore.hostTooOld')),

    doctor && doctor.enabled && doctor.markerCount > 0 && createElement('div', { key: 'doctor', className: 'dsh-rt-timeline-git dsh-rt-doctor' }, [
      createElement('span', { key: 'text', className: 'dsh-rt-timeline-git-text' }, t('timeline.doctorWarn', { count: doctor.markerCount })),
    ]),

    // 渲染门（0.4.135 特性② 判空放行）：拿到 /git/status 的答复就渲染这一行
    // （含 `value:null` = 非仓）；无 headHash ⇒ 一键 init 按钮；没拿到答复
    // （config.git=false / 请求失败）⇒ 整行不渲染。
    git !== undefined && createElement('div', { key: 'git', className: 'dsh-rt-timeline-git' }, [
      git && git.headHash
        ? [
            createElement('span', { key: 'r', className: 'dsh-rt-timeline-git-text' }, `${t('timeline.gitRepo')} · ${t('timeline.gitHead', { hash: git.headHash.slice(0, 8) })}${git.dirty ? ` · ${t('timeline.gitDirty')}` : ''}`),
          ]
        : createElement('button', {
            key: 'init',
            type: 'button',
            className: 'dsh-rt-chip',
            disabled: gitBusy,
            onClick: initGit,
            title: t('timeline.gitInitDesc'),
          }, t('timeline.gitInit')),
    ]),

    // Host-side surface replacements are filtered out of the list; say how many
    // instead of hiding them silently (and never mix them with user changes).
    hostReplacements > 0 && createElement('div', { key: 'hostnote', className: 'dsh-rt-host-note' }, t('host.replacements', { count: hostReplacements })),

    error !== null && createElement('div', { key: 'error', className: 'dsh-rt-error' }, error),
    loading && createElement('div', { key: 'loading', className: 'dsh-rt-timeline-empty' }, t('timeline.loading')),
    !loading && list.length === 0 && createElement('div', { key: 'empty', className: 'dsh-rt-timeline-empty' }, t('timeline.empty')),
    // 搜索空态（读档点模式且已加载但过滤后为空）。
    !loading && restoreMode && list.length > 0 && displayList.length === 0 && createElement('div', { key: 'empty-filtered', className: 'dsh-rt-timeline-empty dsh-rt-empty-filtered' }, t('restore.emptyFiltered')),

    rows.length > 0 && createElement('div', {
      key: 'list',
      ref: listRef,
      className: 'dsh-rt-timeline-list',
      onScroll: (event) => setScrollTop(event.target.scrollTop),
    }, [
      // 悬浮收起条：sticky + height:0 ⇒ 不进流、不改 scrollHeight（不用滚到底部）
      createElement(CollapseHint, {
        key: 'collapse-hint',
        hint: collapseHint,
        t,
        onToggle: (seq) => toggle(seq),
      }),
      createElement('div', { key: 'spacer', style: { height: `${totalHeight}px`, position: 'relative' } }, [
        visible.map((row, i) => createElement(CheckpointRow, {
          key: rowKey(row),
          row,
          t,
          top: offsets[visibleStart + i],
          onToggle: toggle,
          onToggleDepth: deepen,
          onToggleDetail: toggleDetail,
          onPreview: row.record === undefined
            ? () => {}
            : () => requestPreview(row.record),
          onJump: row.record === undefined
            ? () => {}
            : () => (row.record.preimage === true ? jump(row.record.jumpSeq) : jumpRow(row)),
          onExport: row.record === undefined ? () => {} : () => exportRestoreEntry(row.record),
          onToggleGroup: toggleTurnGroup,
          selectable: restoreMode && row.record !== undefined,
          selected: row.record !== undefined && selectedIds instanceof Set && selectedIds.has(row.record.versionId),
          onSelect: toggleSelect,
          branchLevel: branchLevelOf(row.record),
        })),
      ]),
    ]),

    // 分页：首屏 20 条；「加载更多」向 host 再要一页（limit 递增，服务端按轮次/时间合并）。
    restorePage.hasMore === true && createElement('div', { key: 'more', className: 'dsh-rt-ck-more' }, [
      createElement('button', {
        key: 'load',
        type: 'button',
        className: 'dsh-rt-chip',
        disabled: restorePage.loading === true,
        onClick: () => loadRestore({ offset: Array.isArray(restorePage.entries) ? restorePage.entries.length : 0, limit: 20, append: true }),
      }, restorePage.loading === true ? t('timeline.loading') : t('restore.loadMore')),
    ]),

    // 最下方「现在的路」：默认压缩，展开后按轮次列对话文字（仅活路可跳）。
    // 最下方两块：简单改动（R20 默认压缩）+ 现在的路（我们自己的轮次列表，R30）。
    createElement(QuietBlock, {
      key: 'quiet',
      t,
      runs: quietRuns,
      open: quietOpen,
      onToggle: () => setQuietOpen((open) => !open),
      openRuns,
      onToggleRun: toggleRun,
      onJumpLatest: jumpLatest,
    }),
    createElement(CurrentPathBlock, {
      key: 'path',
      t,
      rounds,
      start: pathStart,
      open: pathOpen,
      // 0.4.148: 快照未加载 ⇒ null（界面显示"对话尚未加载"），不再静默印 0。
      messages: chatNodesRef.current instanceof Map ? chatNodesRef.current.size : null,
      onToggle: () => setPathOpen((open) => !open),
      onJump: (seq) => jump(seq),
    }),

    preview && createElement(PreviewBox, {
      key: 'preview',
      preview,
      scope: previewScope,
      setScope: setPreviewScope,
      busy: rollbackBusy,
      hasFilePreimage: preview.hasFilePreimage !== false,
      pending: preview.pending === true,
      stale: preview.stale === true,
      t,
      onRepreview: () => requestPreview(preview.record),
      onConfirm: confirmRollback,
      onCancel: () => setPreview(null),
    }),
  ])
}

/**
 * Dispatch one display row to the right renderer.
 *
 * Level colours (host alias tokens → both themes give their own values):
 *   L1 `--dsw-alias-label-secondary` (slate grey-blue) · L2
 *   `--dsw-alias-state-warning-primary` (amber) · L3
 *   `--dsw-alias-state-info-primary` (teal) · current path
 *   `--dsw-alias-state-success-primary` (green).
 *
 * Quiet changes never reach this dispatcher (R20: they have no main-timeline
 * row); its `fallback` branch covers boundaries with no digest content.
 */
/**
 * The target of ONE row's 「跳转」: the message the entry corresponds to TODAY
 * (② 现在这条, from the read side) when known, else the boundary seq itself.
 * Pure so the model can be asserted without mounting the view.
 */
function jumpTargetOf(row) {
  const nowSeq = row?.now?.seq
  return Number.isSafeInteger(nowSeq) ? nowSeq : row?.record?.boundarySeq
}

function CheckpointRow({ row, t, top, onToggle, onToggleDepth, onToggleDetail, onPreview, onJump, onExport, onToggleGroup = () => {}, selectable = false, selected = false, onSelect = () => {} }) {
  const level = Number.isInteger(row.level) ? row.level : 0
  const levelClass = levelClassOf(level)
  const currentClass = row.current ? ' dsh-rt-current' : ''
  const branchDepth = Number.isInteger(row.branchLevel) && row.branchLevel > 0 ? Math.min(row.branchLevel, 3) : 0
  const branchClass = branchDepth > 0 ? ` dsh-rt-branch dsh-rt-branch-${branchDepth}` : ''
  const style = { top: `${top}px`, paddingLeft: indentOf(level + branchDepth) }
  const guide = guideSpans(level)
  if (row.kind === 'turn-group') {
    // 轮次骨架：同轮的多条改动嵌套在一条轮次行下（默认展开一层，点标题收起）。
    return createElement('div', { className: 'dsh-rt-turn-group', style: { top: `${top}px` } }, [
      createElement('button', {
        key: 'toggle',
        type: 'button',
        className: 'dsh-rt-turn-head',
        'aria-expanded': row.open === true,
        onClick: () => onToggleGroup(row.turn),
      }, `${row.open === true ? '\u25be' : '\u25b8'} ${t('restore.groupTurn', { turn: row.turn, count: row.count })}`),
      row.jumpSeq !== null && row.jumpSeq !== undefined && createElement('button', {
        key: 'jump',
        type: 'button',
        className: 'dsh-rt-chip dsh-rt-turn-jump',
        onClick: () => onJump(row.jumpSeq),
      }, t('restore.jump')),
    ])
  }
  if (row.kind === 'collapsed') {
    return createElement('div', { className: `dsh-rt-tree-toggle${levelClass}${currentClass}`, style }, [
      ...guide,
      createElement('button', { type: 'button', className: 'dsh-rt-chip dsh-rt-tree-btn', onClick: () => onToggle(row.seq) },
        `\u2514\u2500 \u25b8 ${t('tree.changes', { count: Math.max(1, row.count) })}`),
    ])
  }
  if (row.kind === 'expanded') {
    return createElement('div', { className: `dsh-rt-tree-toggle${levelClass}${currentClass}`, style }, [
      ...guide,
      createElement('button', { type: 'button', className: 'dsh-rt-chip dsh-rt-tree-btn', onClick: () => onToggle(row.seq) },
        `\u2514\u2500 \u25be ${t('tree.collapse')}`),
    ])
  }
  if (row.kind === 'depth') {
    // NOT a dead end any more: clicking grants this node one more level.
    return createElement('div', { className: `dsh-rt-tree-toggle dsh-rt-tree-depth${levelClass}${currentClass}`, style }, [
      ...guide,
      createElement('button', {
        type: 'button',
        className: 'dsh-rt-chip dsh-rt-tree-btn',
        title: t('tree.deepen'),
        onClick: () => onToggleDepth(row.seq, row.next),
      }, `\u2514\u2500 \u25b8 ${t('tree.moreLevels', { count: Math.max(1, row.remaining) })}`),
    ])
  }
  if (row.kind === 'fallback') {
    // No digest content for this boundary (old artifact, or the artifact read
    // failed): plain text, NEVER a blank/placeholder row. Quiet changes never
    // reach here — they have no main-timeline row at all (R20).
    const plainTurn = roundOf(row.record?.turn)
    const plainFiles = row.record?.hasFilePreimage === true || (row.record?.preimage === true && (row.record?.fileCount ?? 0) > 0)
    return createElement('div', { className: `dsh-rt-version dsh-rt-plain${levelClass}${currentClass}${branchClass}`, style }, [
      ...guide,
      createElement('span', { className: `dsh-rt-version-kind dsh-rt-version-kind-${row.record.kind}`, title: kindLabel(row.record.kind, t) }, KIND_ICONS[row.record.kind] ?? '\u2022'),
      createElement('div', { key: 'body', className: 'dsh-rt-version-body' }, [
        createElement('div', { key: 'line1', className: 'dsh-rt-version-line' }, [
          createElement('span', { key: 'kind', className: 'dsh-rt-version-kind-label' }, kindLabel(row.record.kind, t)),
          plainTurn === null
            ? null
            : [line1Separator('sep-round'), createElement('span', { key: 'round', className: 'dsh-rt-version-round' }, t('timeline.round', { n: plainTurn }))],
          createElement('span', { key: 'time', className: 'dsh-rt-version-time' }, timeLabel(row.record.createdAt)),
          createElement('span', { key: 'note', className: 'dsh-rt-plain-note' },
            row.record.preimage === true
              ? t('restore.preimageLine', { count: row.record.fileCount ?? 0 })
              : t('timeline.messages', { count: row.record.messageCount })),
          row.record.pending === true
            ? createElement('span', { key: 'pending', className: 'dsh-rt-pending', title: t('restore.pendingHint') }, t('checkpoint.pending'))
            : null,
          plainFiles
            ? createElement('span', { key: 'files', className: 'dsh-rt-file-mark', title: t('restore.fileMarkHint') }, t('restore.fileMark'))
            : null,
        ]),
      ]),
      createElement('span', { key: 'actions', className: 'dsh-rt-version-actions' }, [
        selectable ? createElement('input', {
          key: 'select',
          type: 'checkbox',
          className: 'dsh-rt-select-box',
          title: t('restore.export'),
          'aria-label': t('restore.export'),
          checked: selected === true,
          onChange: () => onSelect(row.record?.versionId),
        }) : null,
        // 0.4.146：兜底/压缩行同样是固定三动作（回到会话 → 回档 → 导出），回档入口不隐藏。
        createElement('button', { key: 'jump', type: 'button', className: 'dsh-rt-chip', onClick: onJump }, t('restore.jump')),
        createElement('button', { key: 'restore', type: 'button', className: 'dsh-rt-chip dsh-rt-chip-danger', onClick: onPreview }, t('restore.rollback')),
        createElement('button', { key: 'export', type: 'button', className: 'dsh-rt-chip', onClick: onExport }, t('restore.export')),
      ]),
    ])
  }
  return createElement(VersionRow, {
    record: row.record,
    t,
    top,
    level,
    current: row.current === true,
    nested: level > 0,
    branchLevel: row.branchLevel ?? 0,
    selectable,
    selected,
    onSelect,
    what: row.digest?.what ?? null,
    summary: row.digest?.summary,
    summaryCalled: row.digest?.called === true,
    discardedCount: row.discardedCount,
    turn: row.turn,
    now: row.now ?? null,
    detailOpen: row.detailOpen === true,
    onToggleDetail,
    onPreview,
    onJump,
    onExport,
  })
}
/**
 * R21/R22 \u2014 ONE quiet/simple change inside the bottom block.
 *
 * PLAIN TEXT ONLY: no discarded-quote block, no \u3010\u6458\u8981\u3011 element, no artifact
 * line, and NO "artifacts only" rollback. Its single action is PURE NAVIGATION
 * to the newest live message (R22) \u2014 it never calls `callOp('rollback')`.
 */
/**
 * 展开层内的悬浮收起入口（视图层的第三处，见 `collapseHintOf`）。
 *
 * 它是一个**浮层**：绝对定位、不参与行高/前缀和（虚拟化靠 offsets，任何进流的
 * 元素都会重蹈白屏的覆辙）。`hint === null` 时渲染 null。
 */
function CollapseHint({ hint, t, onToggle }) {
  if (hint === null || hint === undefined) return null
  return createElement('div', { className: 'dsh-rt-collapse-hint' }, [
    createElement('button', {
      key: 'collapse',
      type: 'button',
      className: 'dsh-rt-chip dsh-rt-collapse-hint-btn',
      title: t('timeline.collapseHintTitle'),
      'aria-label': t('timeline.collapseHintTitle'),
      onClick: () => onToggle(hint.seq),
    }, t('timeline.collapseHint', { label: hint.label })),
  ])
}

function QuietRow({ record, t, onJumpLatest }) {
  return createElement('div', { className: 'dsh-rt-quiet-row' }, [
    createElement('span', { key: 'text', className: 'dsh-rt-plain-text' },
      `${kindLabel(record.kind, t)} \u00b7 ${timeLabel(record.createdAt)}${t('quiet.note')}`),
    createElement('button', { key: 'jump-latest', type: 'button', className: 'dsh-rt-chip', onClick: onJumpLatest }, t('quiet.jumpLatest')),
  ])
}

/**
 * R24 \u2014 a run of \u22652 CONSECUTIVE quiet changes collapsed into ONE plain-text
 * line. It is expandable (`\u25b8 \u5c55\u5f00`): the individual changes are still reachable,
 * they are only folded. Runs of length 1 never use this component.
 */
function QuietRunRow({ t, run, open, onToggleRun, onJumpLatest }) {
  return createElement('div', { className: 'dsh-rt-quiet-run' }, [
    createElement('div', { key: 'head', className: 'dsh-rt-quiet-run-head' }, [
      createElement('span', { key: 'text', className: 'dsh-rt-plain-text' },
        `${t('quiet.merged', { count: run.length })}${t('quiet.note')}`),
      createElement('button', { key: 'toggle', type: 'button', className: 'dsh-rt-chip dsh-rt-quiet-btn', 'aria-expanded': open === true, onClick: onToggleRun }, t('quiet.expand')),
    ]),
    open === true && createElement('div', { key: 'items', className: 'dsh-rt-quiet-run-list' }, run.map((record) => createElement(QuietRow, {
      key: record.versionId,
      record,
      t,
      onJumpLatest,
    }))),
  ])
}

/**
 * R20 \u2014 the bottom block collecting the quiet/simple changes so they never take
 * a main-timeline row. COLLAPSED by default (not persisted). Expanding the block
 * shows the changes one by one (R24: consecutive runs of \u22652 fold into one
 * expandable line; a lone change is listed directly).
 */
function QuietBlock({ t, runs, open, onToggle, openRuns, onToggleRun, onJumpLatest }) {
  const items = Array.isArray(runs) ? runs : []
  const total = items.reduce((sum, run) => sum + run.length, 0)
  if (total === 0) return null
  const expanded = openRuns instanceof Map ? openRuns : new Map()
  return createElement('div', { className: 'dsh-rt-quiet-block' }, [
    createElement('button', { key: 'head', type: 'button', className: 'dsh-rt-quiet-head', 'aria-expanded': open === true, onClick: onToggle },
      `${open === true ? '\u25be' : '\u25b8'} ${t('quiet.blockTitle', { count: total })}${t('quiet.note')}`),
    open === true && createElement('div', { key: 'list', className: 'dsh-rt-quiet-list' }, items.map((run) => (run.length >= 2
      ? createElement(QuietRunRow, {
          key: `quiet:${run[0].boundarySeq}`,
          t,
          run,
          open: expanded.get(`quiet:${run[0].boundarySeq}`) === true,
          onToggleRun: () => onToggleRun(`quiet:${run[0].boundarySeq}`),
          onJumpLatest,
        })
      : createElement(QuietRow, { key: run[0].versionId, record: run[0], t, onJumpLatest })))),
  ])
}

/**
 * \u300c\u73b0\u5728\u7684\u8def\u300d\u2014 a fixed text block at the bottom: one line per round of the LIVE
 * derived surface (`第 N 轮 ·「你问的…」→「助手答的…」`). Only these rows are
 * jumpable (discarded nodes are not in the derived surface, so they cannot be
 * located in the conversation — they stay reachable through the outline rows).
 */
function CurrentPathBlock({ t, rounds, open, onToggle, onJump, messages, start }) {
  const items = Array.isArray(rounds) ? rounds : []
  // R31 — the start line is ALWAYS visible (it is the block's default reading):
  // the AI summary when there is one, else the verbatim continuation text, else
  // the honest message count. Never a placeholder, never blank.
  const startSummary = typeof start?.summary === 'string' && start.summary.trim() !== '' ? start.summary : null
  const startText = typeof start?.text === 'string' && start.text.trim() !== '' ? start.text : null
  const startLine = start === null || start === undefined
    ? null
    : createElement('div', { key: 'start', className: 'dsh-rt-path-start' }, [
        createElement('span', { key: 'tag', className: 'dsh-rt-path-start-tag' }, t('path.start')),
        startSummary !== null
          ? createElement('span', { key: 'summary', className: 'dsh-rt-path-start-summary' }, [
              createElement('span', { key: 'tag', className: 'dsh-rt-what-summary-tag' }, t('what.summaryTag')),
              createElement('span', { key: 'text', className: 'dsh-rt-path-start-summary-text' }, startSummary),
            ])
          : (startText !== null
              ? createElement('span', { key: 'text', className: 'dsh-rt-path-start-text' }, startText)
              : createElement('span', { key: 'counts', className: 'dsh-rt-path-start-counts' }, t('timeline.messages', { count: Number(start.count) || 0 }))),
      ])
  return createElement('div', { className: 'dsh-rt-path' }, [
    startLine,
    // Default COLLAPSED (never persisted): one clickable header line only.
    createElement('button', {
      key: 'head',
      type: 'button',
      className: 'dsh-rt-path-head',
      'aria-expanded': open === true,
      onClick: onToggle,
    }, `${open === true ? '▾' : '▸'} ${messages === null || messages === undefined
      ? t('path.headerLoading', { title: t('path.title') })
      : t('path.header', { title: t('path.title'), messages, rounds: items.length })}`),
    open === true && items.length > 0 && createElement('div', { key: 'list', className: 'dsh-rt-path-list' }, items.map((round) => createElement('button', {
      key: round.seq ?? round.n,
      type: 'button',
      className: 'dsh-rt-path-row',
      onClick: () => onJump(round.seq),
    }, [
      createElement('span', { key: 'n', className: 'dsh-rt-path-n' }, t('path.round', { n: round.n })),
      createElement('span', { key: 'q', className: 'dsh-rt-path-q' }, `「${round.question}」`),
      createElement('span', { key: 'arrow', className: 'dsh-rt-path-arrow' }, '→'),
      createElement('span', { key: 'a', className: 'dsh-rt-path-a' }, `「${round.answer}」`),
    ]))),
    open === true && items.length === 0 && createElement('div', { key: 'empty', className: 'dsh-rt-path-empty' }, t('path.empty')),
  ])
}

/**
 * One checkpoint row (uniform height for the windowed list).
 *
 * Readability contract: the row must say WHAT CHANGED, not just when/counts.
 * `what` (the boundary digest, fetched from the plugin artifact) supplies the
 * verbatim old excerpt; `summary` is the OPTIONAL LLM paraphrase and is a
 * SEPARATE element (never merged with the verbatim quote). `what.artifacts`
 * absent ⇒ the artifact line does not render at all (never 0/0/0).
 * Nested rows (level > 0, dead heads) suppress 「延续」 — those paths have none.
 */
/**
 * One checkpoint row — COMPACT TWO LINES by default, details on demand.
 *
 * Default (60px, the user's "默认别太高"):
 *   line 1  动作(人话) · 时间 · 丢弃 N 条
 *   line 2  ONE content line: the first readable quote, else the compacted
 *           notice / 「另有 M 条」 / the artifact line, else the plain why line
 *
 * The remaining quotes, the 【摘要】 summary, the continuation and the artifact
 * detail are NOT dropped — they are one click away behind the ▸明细 chip, which
 * grows THIS row by `detailLines × DETAIL_H`. `buildDisplayRows` reserves the
 * same height from the same line list, so `overflow:hidden` never eats content
 * (that was the 60px regression).
 *
 * `what` may be absent (old boundary): the row still shows two lines, never blank.
 */
function VersionRow({ record, top, t, level = 0, current = false, nested = false, branchLevel = 0, selectable = false, selected = false, onSelect = () => {}, what, summary, summaryCalled, discardedCount, turn = null, now = null, detailOpen = false, onToggleDetail, onPreview, onJump, onExport = () => {} }) {
  const summaryText = summaryCalled === true && typeof summary === 'string' && summary.trim() !== '' ? summary : null
  const artifacts = artifactsLabel(what?.artifacts, t)
  const hasWhat = what !== null && what !== undefined
  const compaction = record.kind === 'compaction' || what?.op === 'compaction'
  const filePreimage = record.hasFilePreimage === true || (Array.isArray(record.touchedFiles) && record.touchedFiles.length > 0)
  const { lines, replacedTotal } = hasWhat
    ? whatLineList(what, summaryText, { suppressContinue: nested, artifacts, compaction, now, kind: record.kind })
    : { lines: [], replacedTotal: 0 }
  // No digest at all ⇒ the verbatim marker text (or the plain "why") IS this
  // row's content line; a boundary never renders as a blank row.
  const contentLines = lines.length > 0
    ? lines
    : [{
        kind: 'text',
        key: 'text',
        text: record.markerText
          ? (record.markerText.length > 120 ? `${record.markerText.slice(0, 120)}…` : record.markerText)
          : whyLabel(record.kind, t),
      }]
  // 0.4.145 定稿：默认压缩 = 摘要截断（行内只读摘要）；点「›」展开才显示完整
  // 「原来输入 / 新输入」对照（被截断的行以 full:<key> 追加进明细）。
  const CLIP = 120
  const clippedLine = (line) => {
    if (!line) return line
    let changed = false
    const out = { ...line }
    if (typeof out.text === 'string' && out.text.length > CLIP) {
      out.text = `${out.text.slice(0, CLIP)}\u2026`
      changed = true
    }
    if (out.entry && typeof out.entry.excerpt === 'string' && out.entry.excerpt.length > CLIP) {
      out.entry = { ...out.entry, excerpt: `${out.entry.excerpt.slice(0, CLIP)}\u2026` }
      changed = true
    }
    return changed ? out : line
  }
  const compactSource = contentLines.slice(0, SHOWN_CONTENT_LINES)
  const compactLines = compactSource.map(clippedLine)
  const detailLines = [
    ...contentLines.slice(SHOWN_CONTENT_LINES),
    ...compactSource
      .filter((line) => clippedLine(line) !== line)
      .map((line) => ({ ...line, key: `full:${line.key ?? 'line'}` })),
  ]
  const impactCount = Number.isInteger(discardedCount) ? discardedCount : replacedTotal
  const levelClass = levelClassOf(level)
  const currentClass = current ? ' dsh-rt-current' : ''
  // Same function as the row model (single source): both sides derive the height
  // from the same line list, and neither can produce a non-finite value.
  const rowHeight = rowHeightOf({
    kind: 'row',
    detailOpen: detailOpen === true,
    detailCount: detailLines.length,
    contentCount: contentLines.length,
  })
  const branchDepth = Number.isInteger(branchLevel) && branchLevel > 0 ? Math.min(branchLevel, 3) : 0
  const branchClass = branchDepth > 0 ? ` dsh-rt-branch dsh-rt-branch-${branchDepth}` : ''
  return createElement('div', { className: `dsh-rt-version${levelClass}${currentClass}${branchClass}`, style: { top: `${top}px`, height: `${rowHeight}px`, paddingLeft: indentOf(level + branchDepth) } }, [
    // 逐级引导线：每一级一枚 `│ `（CSS 画成该级配色的细色条）——层级不靠量像素，
    // 复制成纯文本也仍然是 `│ │ │ …`。
    ...guideSpans(level),
    createElement('span', { key: 'kind', className: `dsh-rt-version-kind dsh-rt-version-kind-${record.kind}`, title: kindLabel(record.kind, t) }, KIND_ICONS[record.kind] ?? '•'),
    createElement('div', { key: 'body', className: 'dsh-rt-version-body' }, [
      // 行首：动作 · 第 N 轮 · 时间 ·（换掉了 N 条 | 无摘要时的原始消息数）
      // 轮次从日志推（边界事件所在 turn，取不到就**整段省略**，不显示"第 ? 轮"）；
      // 分隔符用可见的 `·`，这样复制出来的纯文本也读得通。
      createElement('div', { key: 'line1', className: 'dsh-rt-version-line' }, [
        createElement('span', { key: 'kind', className: 'dsh-rt-version-kind-label' }, kindLabel(record.kind, t)),
        // 轮次拿不到时**连分隔符一起省**（不留一个孤零零的 ·）
        roundOf(turn) === null
          ? null
          : [
              line1Separator('sep-round'),
              createElement('span', { key: 'round', className: 'dsh-rt-version-round' }, t('timeline.round', { n: roundOf(turn) })),
            ],
        line1Separator('sep-time'),
        createElement('span', { key: 'time', className: 'dsh-rt-version-time' }, timeLabel(typeof what?.at === 'number' ? what.at : record.createdAt)),
        impactCount > 0
          ? [
              line1Separator('sep-count'),
              createElement('span', { key: 'count', className: 'dsh-rt-version-count' }, t('what.countShort', { count: impactCount })),
            ]
          : (hasWhat ? null : [
              line1Separator('sep-msgs'),
              createElement('span', { key: 'msgs', className: 'dsh-rt-version-msgs' }, t('timeline.messages', { count: record.messageCount })),
            ]),
        record.pending === true
          ? createElement('span', { key: 'pending', className: 'dsh-rt-pending', title: t('restore.pendingHint') }, t('checkpoint.pending'))
          : null,
        filePreimage
          ? createElement('span', { key: 'files', className: 'dsh-rt-file-mark', title: t('restore.fileMarkHint') }, t('restore.fileMark'))
          : null,
      ]),
      // 第 2..3 行：② 现在这条 → ③ 原来的内容（压缩行仍只有一条归属说明）
      compactLines.map((line) => whatLineElement(line, t, { onJump })),
      // 展开态：其余明细行（引文 2..3 / 另有 M 条 / 【摘要】 / 延续 / 产物明细）
      detailOpen === true && detailLines.length > 0 ? detailLines.map((line) => whatLineElement(line, t, { onJump })) : null,
    ]),
    // 明细的唯一入口：行尾的「›」（原来的「▸ 明细」chip 已并入它 —— 一行里
    // 不再挤两个同义入口）。detailLines > 0 才出现，避免死入口。
    detailLines.length > 0
      ? createElement('button', {
          key: 'open',
          type: 'button',
          className: 'dsh-rt-row-open',
          title: t('timeline.openEntry'),
          'aria-label': t('timeline.openEntry'),
          'aria-expanded': detailOpen === true,
          onClick: () => onToggleDetail(record.boundarySeq),
        }, '\u203a')
      : null,
    // 行尾固定三动作（0.4.146 定稿，顺序固定）：回到会话（纯导航）→ 回档（预览→确认）
    // → 导出（只读）。⛔ 任何行都不隐藏「回档」；缺文件快照只让弹窗里的
    // 「仅产物/两者」置灰并说明，入口始终存在。
    createElement('span', { key: 'actions', className: 'dsh-rt-version-actions' }, [
      selectable ? createElement('input', {
        key: 'select',
        type: 'checkbox',
        className: 'dsh-rt-select-box',
        title: t('restore.export'),
        'aria-label': t('restore.export'),
        checked: selected === true,
        onChange: () => onSelect(record.versionId),
      }) : null,
      createElement('button', { key: 'jump', type: 'button', className: 'dsh-rt-chip', onClick: onJump }, t('restore.jump')),
      createElement('button', { key: 'restore', type: 'button', className: 'dsh-rt-chip dsh-rt-chip-danger', onClick: onPreview }, t('restore.rollback')),
      createElement('button', { key: 'export', type: 'button', className: 'dsh-rt-chip', onClick: onExport }, t('restore.export')),
    ]),
  ])
}

/**
 * PANEL-LEVEL ERROR BOUNDARY (white-screen regression).
 *
 * The view renders inside the HOST's React tree. A render error with no boundary
 * propagates to the host root, and React unmounts the ENTIRE tree — the user's
 * whole GUI goes blank. This boundary
 * turns any render error of this panel into a small Chinese notice + a Retry
 * button, so the worst case is "this panel is broken", never "the app is gone".
 *
 * It MUST be a class component: React only implements error boundaries through
 * `getDerivedStateFromError` / `componentDidCatch`.
 */
class RetraceErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidCatch(error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[dsh-retrace] view render failed: ${message}`)
    try {
      const sent = callOp('clientReport', { id: 'view-render-error', source: `view-render-error: ${message}`.slice(0, 200) })
      if (sent && typeof sent.catch === 'function') sent.catch(() => { /* log only */ })
    } catch { /* diagnostics must never break the panel */ }
  }

  render() {
    const error = this.state.error
    if (error === null) return this.props.children
    const t = typeof this.props.t === 'function' ? this.props.t : (key) => key
    const title = typeof this.props.title === 'string' && this.props.title !== '' ? this.props.title : t('view.errorTitle')
    return createElement('div', { className: 'dsh-rt-view dsh-rt-view-error' }, [
      createElement('div', { key: 'title', className: 'dsh-rt-error-title' }, title),
      createElement('div', { key: 'hint', className: 'dsh-rt-view-intro' }, t('view.errorHint')),
      createElement('pre', { key: 'detail', className: 'dsh-rt-error-detail' }, String(error.message ?? error)),
      createElement('button', {
        key: 'retry',
        type: 'button',
        className: 'dsh-rt-chip dsh-rt-error-retry',
        onClick: () => this.setState({ error: null }),
      }, t('view.errorRetry')),
    ])
  }
}

/**
 * Wrap ONE registration surface in the shared `RetraceErrorBoundary`.
 *
 * EVERY React surface this plugin registers goes through here (the chat node rows,
 * the assistant action strip, the settings row, the read-point view), so a render
 * error can only break that one surface — never the host's whole tree. One
 * implementation, no copies.
 *
 * @param {Function} Component - the surface component
 * @param {string} titleKey - i18n key of that surface's failure title
 * @returns {Function} the wrapped slot component
 */
const withPanelBoundary = (Component, titleKey) => (props) => createElement(
  RetraceErrorBoundary,
  {
    t: props?.t,
    title: typeof props?.t === 'function' ? props.t(titleKey) : undefined,
  },
  createElement(Component, props),
)

/** Rollback preview + confirm box (scope selector + artifact actions). */
function PreviewBox({ preview, scope, setScope, busy, hasFilePreimage = true, pending = false, stale = false, t, onConfirm, onCancel, onRepreview = () => {} }) {
  const data = preview.data
  const round = roundOf(preview.record?.turn)
  // A quiet change touched no artifacts, so only the CONTEXT rollback is offered
  // (an artifacts-only rollback would be a no-op).
  const contextOnly = preview.contextOnly === true
  const scopes = contextOnly
    ? [['context', 'timeline.contextOnly', 'timeline.contextOnlyDesc']]
    : [
        ['context', 'timeline.contextOnly', 'timeline.contextOnlyDesc'],
        ['artifacts', 'timeline.artifactsOnly', 'timeline.artifactsOnlyDesc'],
        ['both', 'timeline.both', 'timeline.bothDesc'],
      ]
  return createElement('div', { className: 'dsh-rt-modal' }, [
    createElement('div', { key: 'title', className: 'dsh-rt-modal-title' }, [
      t('timeline.preview'),
      createElement('span', { key: 'ver', className: 'dsh-rt-modal-sub' }, round === null
        ? t('timeline.previewDesc', { version: preview.versionId, kind: kindLabel(preview.kind, t) })
        : `${t('restore.previewDesc', { round, kind: kindLabel(preview.kind, t) })} · ${preview.versionId}`),
    ]),
    stale && createElement('div', { key: 'stale', className: 'dsh-rt-error' }, t('checkpoint.expired')),
    preview.error && !stale && createElement('div', { key: 'err', className: 'dsh-rt-error' }, preview.error),
    data === null && !preview.error && !stale && createElement('div', { key: 'wait', className: 'dsh-rt-timeline-empty' }, t('timeline.loading')),
    data && createElement('div', { key: 'body', className: 'dsh-rt-modal-body' }, [
      createElement('div', { key: 'ctx', className: 'dsh-rt-modal-line' },
        data.context?.messages > 0
          ? t('timeline.messagesRemoved', { count: data.context.messages })
          : t('timeline.noChanges')),
      // R34: the second confirmation must state WHAT it touches — the message
      // count above, plus the artifact count and the file detail below.
      scope !== 'context' && createElement('div', { key: 'art', className: 'dsh-rt-modal-line' },
        (data.artifacts?.rows?.length ?? 0) > 0
          ? t('timeline.artifactsImpact', { count: data.artifacts.rows.length })
          : t('timeline.filesNone')),
      scope !== 'context' && (data.artifacts?.rows?.length ?? 0) > 0 && createElement('ul', { key: 'files', className: 'dsh-rt-modal-files' }, (data.artifacts?.rows ?? []).slice(0, 12).map((row) =>
        createElement('li', { key: row.path }, [
          createElement('span', { key: 'a', className: `dsh-rt-art-${row.action}` },
            row.action === 'skip' ? `${t('timeline.artifact.skip')} (${row.reason ?? ''})` : (row.action === 'delete' ? t('timeline.artifact.delete') : t('timeline.artifact.restore'))),
          createElement('span', { key: 'p', className: 'dsh-rt-art-path' }, row.path),
        ]))),
      createElement('div', { key: 'scope', className: 'dsh-rt-modal-scope' }, scopes.map(([value, labelKey, descKey]) => {
        // 无文件前像 ⇒ 仅产物/两者不可用（置灰 + 说明「该档无文件快照」）。
        const disabled = !contextOnly && hasFilePreimage === false && value !== 'context'
        return createElement('label', { key: value, className: `dsh-rt-option${disabled ? ' dsh-rt-option-disabled' : ''}` }, [
          createElement('input', { type: 'radio', name: 'rt-scope', checked: scope === value, disabled, onChange: () => setScope(value) }),
          createElement('span', { className: 'dsh-rt-option-text' }, [
            createElement('span', { className: 'dsh-rt-option-label' }, t(labelKey)),
            createElement('span', { className: 'dsh-rt-option-desc' }, disabled ? t('restore.noFileSnapshot') : t(descKey)),
          ]),
        ])
      })),
      hasFilePreimage === false && createElement('div', { key: 'no-files', className: 'dsh-rt-modal-line dsh-rt-modal-risk' }, t('restore.noFileSnapshot')),
      pending && createElement('div', { key: 'pending', className: 'dsh-rt-modal-line dsh-rt-modal-risk' }, t('restore.pendingNotice')),
      createElement('div', { key: 'risk', className: 'dsh-rt-modal-line dsh-rt-modal-risk' }, t('restore.risk')),
    ]),
    createElement('div', { key: 'buttons', className: 'dsh-rt-modal-buttons' }, [
      createElement('button', { key: 'cancel', type: 'button', className: 'dsh-rt-editor-cancel', disabled: busy, onClick: onCancel }, t('timeline.cancel')),
      stale && createElement('button', { key: 'again', type: 'button', className: 'dsh-rt-chip', onClick: onRepreview }, t('checkpoint.repreview')),
      createElement('button', { key: 'confirm', type: 'button', className: 'dsh-rt-editor-send dsh-rt-confirm', disabled: busy || preview.error !== null || stale, onClick: onConfirm },
        busy ? t('timeline.busy') : t('timeline.confirm')),
    ]),
  ])
}

/**
 * Checkpoint restore panel (Batch3): list → preview → confirm → per-file result.
 *
 * Rendered inside the Checkpoints page. Restores land through the Batch2 ops:
 *   checkpointList → checkpointPreview (ticket pinned to the log + per-file
 *   {key,version,action}) → checkpointExecute (CAS write-back + append-only
 *   replay). A stale preview or a drifted file is ALWAYS visible as
 *   "快照已过期，请重新预览" plus a re-preview button — never a silent no-op.
 */
/**
 * The content of one checkpoint row as an ORDERED LINE LIST.
 *
 * Single source of truth: the compact row (line 1 = 动作·时间·计数, line 2 = ONE
 * content line), the expandable detail block, and the row-height math all read
 * this list, so the reserved height can never disagree with what is rendered
 * (the "60px 裁掉内容" regression was exactly such a desync).
 *
 * Line kinds: `now` (现在这条 = the message the action left behind) · `now-same`
 * (its excerpt and the original are the same text ⇒ ONE merged sentence) ·
 * `now-none` (honest notice: recall, or the counterpart is gone) · `old` (verbatim
 * discarded quote) · `compacted` (originals are gone) · `more` ("另有 M 条") ·
 * `summary` (optional AI summary) · `new` (continuation) · `files` (artifact
 * churn, only when the field exists).
 *
 * READ ORDER (user-specified): ② 现在这条 → ③ 原来的内容. ② is never
 * invented: no counterpart ⇒ a notice, never a guess at the round's input (that
 * text is still in the conversation and readable on its own).
 *
 * @param {object} what - lib/boundary-what.js payload
 * @param {string|null} summaryText - usable summary (called + non-empty)
 * @param {{suppressContinue?: boolean, artifacts?: string|null, compaction?: boolean,
 *   now?: {seq:number, role:string, excerpt:string}|null, kind?: string|null}} [options]
 * @returns {{lines: object[], replacedTotal: number}}
 */
function whatLineList(what, summaryText, { suppressContinue = false, artifacts = null, compaction = false, now = null, kind = null } = {}) {
  const rawReplaced = Array.isArray(what?.replaced) ? what.replaced : []
  const replaced = rawReplaced.filter((entry) => typeof entry?.excerpt === 'string' && entry.excerpt !== '')
  const newExcerpt = typeof what?.new?.excerpt === 'string' ? what.new.excerpt : ''
  const replacedTotal = rawReplaced.length + (Number.isInteger(what?.replacedMore) ? what.replacedMore : 0)
  const lines = []
  if (compaction === true) {
    // 宿主压缩：被压缩掉的内容**不在日志里**，而 what.replaced 里那段文本其实是
    // 压缩摘要本身 —— 把它标成"原来的内容"是错的。压缩行固定只给归属说明，
    // **不给任何摘录**。
    lines.push({ kind: 'compacted', key: 'old-compacted', count: replacedTotal })
  } else {
    // ② 现在这条（读者先看到"现在是什么"，再看到被换掉的那一份）
    const nowExcerpt = typeof now?.excerpt === 'string' ? now.excerpt : ''
    const firstOld = replaced.length > 0 ? replaced[0].excerpt : ''
    // ② 与 ③ 的可见文本相同 ⇒ 合并成一句。显示两段一样的引文会让人以为我们
    // 显示错了。
    const mergedSame = kind !== 'recall' && nowExcerpt !== '' && nowExcerpt === firstOld
    if (kind === 'recall') {
      // 撤回**有**内容(被撤回的原文),只是没有"新内容"(后续输入是另一件事)。
      // 旧实现无条件写「这条没有新的对应内容」当**首行** ⇒ 真机上 47/64 行都顶着
      // 这句话(读起来像数据缺失/误判)。有原文时改成如实说"撤回了 N 条(原文见下)";
      // 连原文都拿不到时,才保留那句诚实的「没有对应内容」。
      if (replacedTotal > 0) lines.push({ kind: 'recall-removed', key: 'recall-removed', count: replacedTotal })
      else lines.push({ kind: 'now-none', key: 'now-none', reason: 'recall' })
    } else if (mergedSame) {
      lines.push({ kind: 'now-same', key: 'now-same', text: nowExcerpt })
    } else if (nowExcerpt !== '') {
      lines.push({ kind: 'now', key: 'now', text: nowExcerpt })
    } else if (kind === 'edit' || kind === 'regenerate') {
      lines.push({ kind: 'now-none', key: 'now-none', reason: 'missing' })
    }
    // ③ 原来的内容（合并句已经说过第一段文本 ⇒ 不再重复它）
    const oldShown = mergedSame ? replaced.slice(1) : replaced
    for (const entry of oldShown) lines.push({ kind: 'old', key: `old-${entry.seq}`, entry })
    const listedCount = mergedSame ? 1 + oldShown.length : replaced.length
    if (replacedTotal > 0 && replaced.length === 0) {
      // Every original was already compacted away ⇒ do NOT print a bare count:
      // say WHY there is no content (host finding).
      lines.push({ kind: 'compacted', key: 'old-compacted', count: replacedTotal })
    } else if (replacedTotal > listedCount) {
      lines.push({ kind: 'more', key: 'old-more', count: replacedTotal - listedCount })
    }
  }
  if (summaryText !== null && summaryText !== undefined) lines.push({ kind: 'summary', key: 'summary', text: summaryText })
  if (!suppressContinue && newExcerpt !== '') lines.push({ kind: 'new', key: 'new', text: newExcerpt })
  if (typeof artifacts === 'string' && artifacts !== '') lines.push({ kind: 'files', key: 'files', text: artifacts })
  return { lines, replacedTotal }
}

/** 行首各段之间的可见分隔符（复制成纯文本也要读得通）。 */
function line1Separator(key) {
  return createElement('span', { key, className: 'dsh-rt-line-sep' }, '\u00b7')
}

/** The usable summary of one digest (`called` + non-empty), else null. */
function summaryTextOf(digest) {
  return digest?.called === true && typeof digest.summary === 'string' && digest.summary.trim() !== '' ? digest.summary : null
}

/**
 * Render ONE line of `whatLineList`.
 *
 * `onJump` (optional) makes the ② line itself the jump target — the SAME action
 * as the row-end 「跳转」 chip, not a second entry: clicking "现在这条" takes you
 * to that message.
 */
function whatLineElement(line, t, { onJump = null } = {}) {
  if (line === null || line === undefined) return null
  if (line.kind === 'now') {
    return createElement('div', { key: line.key, className: 'dsh-rt-what-quote dsh-rt-what-now' }, [
      createElement('span', { key: 'label', className: 'dsh-rt-what-label' }, t('what.nowLabel')),
      typeof onJump === 'function'
        ? createElement('button', {
            key: 'jump',
            type: 'button',
            className: 'dsh-rt-what-text dsh-rt-what-jump',
            title: t('timeline.jump'),
            'aria-label': t('timeline.jump'),
            onClick: onJump,
          }, `「${line.text}」`)
        : createElement('span', { key: 'text', className: 'dsh-rt-what-text' }, `「${line.text}」`),
    ])
  }
  if (line.kind === 'now-same') {
    // 合并句：只说一次文本，仍然可跳转（② 的动作没有因为合并而消失）。
    return createElement('div', { key: line.key, className: 'dsh-rt-what-quote dsh-rt-what-now dsh-rt-what-same' }, [
      createElement('span', { key: 'label', className: 'dsh-rt-what-label' }, t('what.resentSame')),
      typeof onJump === 'function'
        ? createElement('button', {
            key: 'jump',
            type: 'button',
            className: 'dsh-rt-what-text dsh-rt-what-jump',
            title: t('timeline.jump'),
            'aria-label': t('timeline.jump'),
            onClick: onJump,
          }, `「${line.text}」`)
        : createElement('span', { key: 'text', className: 'dsh-rt-what-text' }, `「${line.text}」`),
    ])
  }
  if (line.kind === 'now-none') {
    // 取不到就如实说（区分"本来就没有"与"已经不在日志里"），不编造。
    return createElement('div', { key: line.key, className: 'dsh-rt-what-more dsh-rt-what-none' },
      line.reason === 'recall' ? t('what.noNewRecall') : t('what.noNewMissing'))
  }
  if (line.kind === 'old') {
    // 第二行：「原来的内容：{角色}「原文」」——不露原始 seq，也不说"丢弃"。
    return createElement('div', { key: line.key, className: 'dsh-rt-what-quote dsh-rt-what-old' }, [
      createElement('span', { key: 'label', className: 'dsh-rt-what-label' }, t('what.oldLabel')),
      createElement('span', { key: 'role', className: 'dsh-rt-what-role' }, roleLabel2(line.entry.role, t)),
      createElement('span', { key: 'text', className: 'dsh-rt-what-text' }, `「${line.entry.excerpt}」`),
    ])
  }
  if (line.kind === 'recall-removed') {
    // 撤回行:先说清"撤回了多少条",原文紧跟在下面(不再用"没有新内容"当标题)
    return createElement('div', { key: line.key, className: 'dsh-rt-what-more dsh-rt-what-recall' }, t('what.recallRemoved', { count: line.count }))
  }
  if (line.kind === 'compacted') {
    return createElement('div', { key: line.key, className: 'dsh-rt-what-more' }, t('what.compacted', { count: line.count }))
  }
  if (line.kind === 'more') {
    return createElement('div', { key: line.key, className: 'dsh-rt-what-more' }, t('what.more', { count: line.count }))
  }
  if (line.kind === 'summary') {
    return createElement('div', { key: line.key, className: 'dsh-rt-what-summary' }, [
      createElement('span', { key: 'tag', className: 'dsh-rt-what-summary-tag' }, t('what.summaryTag')),
      createElement('span', { key: 'text', className: 'dsh-rt-what-summary-text' }, line.text),
    ])
  }
  if (line.kind === 'new') {
    return createElement('div', { key: line.key, className: 'dsh-rt-what-quote dsh-rt-what-new' }, [
      createElement('span', { key: 'tag', className: 'dsh-rt-what-new-tag' }, t('what.currentLabel')),
      createElement('span', { key: 'text', className: 'dsh-rt-what-text' }, `「${line.text}」`),
    ])
  }
  if (line.kind === 'files') {
    return createElement('div', { key: line.key, className: 'dsh-rt-version-files' }, line.text)
  }
  if (line.kind === 'text') {
    return createElement('div', { key: line.key, className: 'dsh-rt-version-text' }, line.text)
  }
  return null
}

/**
 * The digest body of one checkpoint row, in reading order:
 *   被丢弃（每条逐字旧原文，弱化灰 + 标记已丢弃）→ 压缩提示/另有 M 条 → 可选
 *   【摘要】（独立元素）→ 延续（新原文，强调色）→ 产物变更。
 * Verbatim quotes and the AI summary are ALWAYS separate elements.
 * `maxLines` truncates for the compact row (see `whatLineList`).
 */
function whatBody(what, summaryText, t, { suppressContinue = false, maxLines = null, artifacts = null, now = null, kind = null, onJump = null } = {}) {
  const { lines } = whatLineList(what, summaryText, { suppressContinue, artifacts, now, kind })
  const shown = Number.isInteger(maxLines) && maxLines >= 0 ? lines.slice(0, maxLines) : lines
  return shown.map((line) => whatLineElement(line, t, { onJump }))
}

// ---------------------------------------------------------------------------
// 关闭守卫 V2 — 装配层(纯逻辑/文案在
// lib/close-guard-client.js,可单测;这里只做 DOM 与事件接线)
//
// 事实与选型(外部 issue #1 复核后重写;详见 lib/close-guard-client.js
// 头注释与 lib/close-guard.js 头注释):
//  - 退出入口随 Desktop 版本/平台而变:外部报告的 0.9.0 / Windows 那一类入口会触发页面
//    beforeunload,而 DSH Desktop 的 Electron 壳没有处理 will-prevent-unload
//    (桌面宿主行为依据:2.0.9 桌面宿主不处理它)⇒ 否决被静默吞掉,那里表现为"退出卡住、
//    只能强退";2.0.9 的托盘项走 requestQuit(0) → window.destroy() → app.exit(code),
//    不经过 beforeunload,那类版本上退出本来就正常;
//  - ⇒ 原生门的武装条件 = **宿主明确回报本页承载 quit-veto**(普通浏览器页面)
//    **且本页自己看不出桌面痕迹**(UA 无 Electron、URL 无 dsh-desktop-;
//    第二轮补的客户端一票否决)。承载面由宿主随 runningState 载荷下发
//    (quitVeto === true 且客户端不否决才武装;false/未知都不武装,未知取安全侧);
//  - 桌面端不武装的只是**宿主原生确认框**那条路(壳没处理 will-prevent-unload),
//    改用**页面自绘确认框**:先画框并确认看得见,才拦下关闭;框画不出来、不可见或
//    页面不可见 ⇒ 当场放行(Web Worker 计时器只看门,不受后台节流);2.0.9 托盘/⌘Q
//    不经过 beforeunload 的路径仍由运行中横幅 + dispose 提示覆盖;
//  - 浏览器 beforeunload 确认框文案/按钮不可自定义(Chromium 统一原生框),
//    故浏览器 A 强拦 = 原生门 + 「取消后」的中文明细模态;B 轻确认 = 原生一次确认。
// ---------------------------------------------------------------------------
const GUARD_MODAL_ID = 'dsh-rt-guard-modal'
const GUARD_BANNER_ID = 'dsh-rt-guard-banner'
const GUARD_TOAST_ID = 'dsh-rt-guard-toast'

/** 装配一次守卫;返回清理函数。t 来自 apply(经 ctx.effect 注册清理)。 */
function installCloseGuard(t) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  const locale = () => (t('action.cancel') === '取消' ? 'zh' : 'en')
  const store = createGuardStore()
  const ui = { banner: null, modal: null, toast: null, toastTimer: 0, dismissed: null, expanded: false, lastSig: '' }
  let supported = true
  let failures = 0

  /**
   * 会话 id → 显示名。码一律取**规范会话标识缓存**（宿主 badgeMap 下发）;
   * 未知时退回原始 id 占位（用户明确"原始 id 显示与否不作要求"）——
   * **绝不**回落本地 FNV:那正是"横幅与读档点视图两个码"的来源。
   */
  const labelOf = (sessionId) => canonicalBadgeOf(sessionId) || String(sessionId)
  /** 当前运行中集合签名(集合/原因变化 → 重置「已忽略」,横幅值得再看一眼)。 */
  const runningSig = (snapshot) => {
    const running = snapshot?.running
    if (!Array.isArray(running)) return ''
    return running.map((r) => `${r.sessionId}:${(r.reasons ?? []).join(',')}`).join('|')
  }

  // -- 状态同步(host → client):beforeunload 内无法 await,轮询缓存快照 ----
  function queryRunningState() {
    if (typeof wire === 'function') return wire('runningState', {})
    return fetch(`${ROUTE_BASE}/runningState`, {
      method: 'GET',
      headers: retraceConfigHeaders(),
      cache: 'no-store',
    }).then((res) => {
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`)
      return res.json()
    })
  }
  function refresh() {
    if (!supported) return
    queryRunningState().then((payload) => {
      failures = 0
      const value = payload && payload.ok ? payload.value : null
      if (!value || !Array.isArray(value.running)) return
      const prev = store.get()
      // quitVeto = 宿主回报的"本页是否承载 quit-veto"(见 close-guard-client.js
      // shouldArmNativeGate:宿主值 + 客户端一票否决两道)。**原样缓存宿主的值**:
      // 缺字段 = 旧宿主 = 未知 ⇒ 不武装。
      store.set({ running: value.running, quitVeto: value.quitVeto, surface: value.surface })
      if (runningSig(store.get()) !== runningSig(prev)) ui.dismissed = null
      renderBanner()
    }).catch(() => {
      // host 侧无 /runningState(旧版/极简动态宿主)→ 3 次失败后停用本页守卫
      failures += 1
      if (failures >= 3) {
        supported = false
        removeBanner()
        console.warn('[dsh-retrace] close-guard: running-state 通道不可用(3 次失败),本页关闭守卫停用')
      }
    })
  }

  // -- 运行中横幅(有运行中任务即常驻;Desktop 退出前用户也能看到) ----------
  function removeBanner() {
    if (ui.banner) { ui.banner.remove(); ui.banner = null }
  }
  function bannerNote(lang) {
    return lang === 'zh'
      ? '关闭页面/退出前请先确认——任务中断可能丢失进度(桌面端用页面自绘确认框;若未弹出,以此横幅为准)'
      : 'Confirm before closing/exiting — interrupting work may lose progress (Desktop uses a page-drawn confirm dialog; if it does not appear, rely on this banner)'
  }
  function renderBanner() {
    const cfg = getConfig()
    if (!cfg.closeGuard || !supported) return removeBanner()
    const snap = store.get()
    if (classifySnapshot(snap) !== 'running') return removeBanner()
    const lang = locale()
    const lines = runningLines(snap.running, { locale: lang, labelOf })
    const sig = lines.join('\n')
    if (ui.dismissed === sig) return
    if (ui.banner && ui.banner.isConnected && ui.lastSig === sig) return // 内容未变不重建
    if (!ui.banner) {
      ui.banner = document.createElement('div')
      ui.banner.id = GUARD_BANNER_ID
      ui.banner.className = 'dsh-rt-guard-banner'
      const head = document.createElement('div')
      head.className = 'dsh-rt-guard-banner-head'
      ui.banner.appendChild(head)
      const note = document.createElement('div')
      note.className = 'dsh-rt-guard-banner-note'
      ui.banner.appendChild(note)
      const list = document.createElement('div')
      list.className = 'dsh-rt-guard-banner-list'
      list.style.display = 'none'
      ui.banner.appendChild(list)
      document.body.appendChild(ui.banner)
    }
    const n = snap.running.length
    const head = ui.banner.firstChild
    head.textContent = ''
    head.appendChild(document.createTextNode(lang === 'zh' ? `⚠️ ${n} 个会话运行中` : `⚠️ ${n} session${n === 1 ? '' : 's'} running`))
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'dsh-rt-guard-link'
    toggle.textContent = ui.expanded ? (lang === 'zh' ? '收起' : 'Hide') : (lang === 'zh' ? '明细' : 'Details')
    toggle.onclick = () => {
      ui.expanded = !ui.expanded
      const list = ui.banner.querySelector('.dsh-rt-guard-banner-list')
      if (list) list.style.display = ui.expanded ? 'block' : 'none'
      toggle.textContent = ui.expanded ? (lang === 'zh' ? '收起' : 'Hide') : (lang === 'zh' ? '明细' : 'Details')
    }
    const dismiss = document.createElement('button')
    dismiss.type = 'button'
    dismiss.className = 'dsh-rt-guard-link'
    dismiss.textContent = '×'
    dismiss.title = lang === 'zh' ? '忽略(任务结束或变化后再提示)' : 'Dismiss (re-shows when the running set changes)'
    dismiss.onclick = () => {
      ui.dismissed = sig
      removeBanner()
    }
    head.appendChild(toggle)
    head.appendChild(dismiss)
    ui.banner.querySelector('.dsh-rt-guard-banner-note').textContent = bannerNote(lang)
    const listEl = ui.banner.querySelector('.dsh-rt-guard-banner-list')
    listEl.textContent = lines.join('\n')
    listEl.style.display = ui.expanded ? 'block' : 'none'
    ui.lastSig = sig
  }

  // -- A 明细模态(原生门取消后出现)与放行提示 ---------------------------------
  function hideModal() {
    if (ui.modal) { ui.modal.remove(); ui.modal = null }
  }
  function showModal() {
    const snap = store.get()
    if (classifySnapshot(snap) !== 'running') return
    const lang = locale()
    const copy = buildRunningCopy(snap, { locale: lang, labelOf })
    hideModal()
    const overlay = document.createElement('div')
    overlay.className = 'dsh-rt-guard-overlay'
    overlay.id = GUARD_MODAL_ID
    overlay.onclick = (event) => { if (event.target === overlay) hideModal() }
    const modal = document.createElement('div')
    modal.className = 'dsh-rt-guard-modal'
    modal.onclick = (event) => event.stopPropagation()
    const title = document.createElement('div')
    title.className = 'dsh-rt-guard-modal-title'
    title.textContent = copy.head
    modal.appendChild(title)
    const lines = document.createElement('div')
    lines.className = 'dsh-rt-guard-modal-lines'
    lines.textContent = copy.lines.join('\n')
    modal.appendChild(lines)
    if (copy.hint) {
      const hint = document.createElement('div')
      hint.className = 'dsh-rt-guard-modal-hint'
      hint.textContent = copy.hint
      modal.appendChild(hint)
    }
    const actions = document.createElement('div')
    actions.className = 'dsh-rt-guard-modal-actions'
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'dsh-rt-guard-btn'
    cancel.textContent = lang === 'zh' ? '取消' : 'Cancel'
    cancel.onclick = () => hideModal()
    const proceed = document.createElement('button')
    proceed.type = 'button'
    proceed.className = 'dsh-rt-guard-btn dsh-rt-guard-btn-primary'
    proceed.textContent = lang === 'zh' ? '仍关闭' : 'Close anyway'
    proceed.onclick = () => {
      store.arm() // 放行:下一次关闭手势(beforeunload 二次触发)直接通过
      hideModal()
      try { window.close() } catch { /* 普通浏览器 tab 拒绝脚本关闭,走二次手势 */ }
      showToast(lang === 'zh'
        ? '已放行——若未自动退出,请再次点击关闭窗口/标签页(30 秒内有效,过期需重新确认)'
        : 'Armed — if the window did not close, click close again (valid 30s, then re-confirm)')
    }
    actions.appendChild(cancel)
    actions.appendChild(proceed)
    modal.appendChild(actions)
    overlay.appendChild(modal)
    document.body.appendChild(overlay)
    ui.modal = overlay
  }
  function showToast(text) {
    if (!ui.toast) {
      ui.toast = document.createElement('div')
      ui.toast.id = GUARD_TOAST_ID
      ui.toast.className = 'dsh-rt-guard-toast'
      document.body.appendChild(ui.toast)
    }
    ui.toast.textContent = text
    clearTimeout(ui.toastTimer)
    ui.toastTimer = setTimeout(() => { if (ui.toast) { ui.toast.remove(); ui.toast = null } }, 8000)
  }

  // -- 页面关闭阻止(beforeunload;只在宿主确认承载 quit-veto 的页面上武装) ----
  function onBeforeUnload(event) {
    if (!getConfig().closeGuard || !supported) return
    if (store.isArmed()) return // 已放行(用户已选 [仍关闭])→ 二次触发直接过
    const kind = classifySnapshot(store.get())
    if (kind === 'unknown') return // 状态未同步(host 不可达/刚启动)→ 不打扰
    // 宿主承载面闸门:桌面 Electron 页面上原生
    // beforeunload 门没有意义(2.0.9 那类入口不经过它;0.9.0 那类入口经过时否决被
    // 壳静默吞掉、退出卡住)。**两道规则都为真才武装**:
    //   ① 宿主明确回报 quitVeto === true(它认为这是会弹原生确认框的普通浏览器页);
    //   ② 页面自己**没有**桌面证据(navigator.userAgent 无 Electron 段、URL 无
    //      `dsh-desktop-` 标记)—— 第二轮补的**客户端一票否决**:
    //      报告人那台壳三条宿主规则全不成立 ⇒ 宿主错回 browser/true,只靠 ① 会照旧
    //      卡死。false 与未知一律不武装(未知取安全侧)。
    if (!shouldArmNativeGate(store.get())) return
    // A/B 共用浏览器原生门:returnValue 触发原生确认(Chromium 文案不可自定义,
    // 见 close-guard-client.js 头注释;用户控制可在设置关闭)。
    try { event.preventDefault?.() } catch { /* ignore */ }
    try { event.returnValue = '' } catch { /* ignore */ }
    if (kind === 'running') {
      // A 强拦明细:用户取消原生门(留在页面)后弹中文明细模态;若用户直接选
      // 离开,运行中横幅已在全程提示——浏览器对自定义文案的硬限制即此。
      setTimeout(() => {
        if (classifySnapshot(store.get()) === 'running' && !store.isArmed()) showModal()
      }, 0)
    }
  }
  function onVisibility() {
    if (document.visibilityState === 'visible') refresh()
  }

  window.addEventListener('beforeunload', onBeforeUnload)
  document.addEventListener('visibilitychange', onVisibility)
  const timer = window.setInterval(refresh, GUARD_POLL_MS)
  refresh()
  const unsubscribe = subscribeConfig(() => {
    renderBanner()
    if (getConfig().closeGuard) refresh()
  })
  return () => {
    window.removeEventListener('beforeunload', onBeforeUnload)
    document.removeEventListener('visibilitychange', onVisibility)
    window.clearInterval(timer)
    unsubscribe()
    removeBanner()
    hideModal()
    if (ui.toast) { ui.toast.remove(); ui.toast = null }
    clearTimeout(ui.toastTimer)
  }
}

// ---------------------------------------------------------------------------
// Conversation Definition registration (new host / old host)
// ---------------------------------------------------------------------------
/**
 * Resolve the registration entry point of a conversation service.
 *
 * 当前基座把注册表挂在服务**内部**:`uiConversation`(UiConversation 类,公开方法只有
 * binding/imageUrl/peekImageUrl/seedImageUrl/inspectSystemPrompt/inspectRequestPrompt/drop
 * —— **没有 register**;类体里连 "register" 这个词都不出现),官方入口是
 * `ctx.uiConversation.events.register(definition)`(asar 内 29 处官方调用点全是这一形态,
 * 类型侧 `ConversationEventRegistry.register` 还会用 `assertDefinitionTarget` 校验
 * target/buildViewNode 成对)。旧基座的 `conversationEvents` 则把 `register` 直接放在服务上。
 *
 * 两个形状都支持。返回 `null` = 服务实例上没有可用入口 —— 调用方要留一行日志,
 * 不能像 0.4.26 那样静默跳过(那正是 「装上插件后没有编辑和撤回」的直接成因)。
 *
 * @param {unknown} service - `ctx.get('uiConversation')` / `ctx.get('conversationEvents')`
 * @returns {{ register: (definition: object) => () => void, via: 'events'|'self' }|null}
 */
function conversationRegistrar(service) {
  if (service === null || typeof service !== 'object') return null
  const events = service.events
  if (events !== null && typeof events === 'object' && typeof events.register === 'function') {
    return { register: (definition) => events.register(definition), via: 'events' }
  }
  if (typeof service.register === 'function') {
    return { register: (definition) => service.register(definition), via: 'self' }
  }
  return null
}

// ---------------------------------------------------------------------------
// 「恢复显示」痕迹文本的显示层翻译（公开路径：不依赖任何私有能力）
// ---------------------------------------------------------------------------
/**
 * host 写入会话的「恢复显示」痕迹文本：新 = 中性标记 `[retrace:unhide]`（语言中立）；
 * 旧 = 中文长句（老日志）。**只在显示层**按当前 locale 翻成 `t('marker.unhide')`，
 * 不改事件/日志/模型面；判不出 / 抛异常 ⇒ 原样（fail-safe）。
 * @param {object|null|undefined} node 官方 `input-message` buildViewNode 的返回节点
 * @param {(key:string)=>string} [t]
 */
export function translateUnhideTraceTextFromNode(node, t) {
  if (node === null || typeof node !== 'object' || typeof t !== 'function') return node
  const data = node.data
  if (data === null || typeof data !== 'object' || !Array.isArray(data.content)) return node
  let changed = false
  const content = data.content.map((block) => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string' || !UNHIDE_TRACE_DISPLAY_TEXTS.has(block.text)) return block
    const key = 'marker.unhide'
    let text
    try { text = t(key) } catch { return block }
    if (typeof text !== 'string' || text === '' || text === key) return block
    changed = true
    return { ...block, text }
  })
  if (!changed) return node
  return { ...node, data: { ...data, content } }
}

/** 已知的「恢复显示」痕迹文本（新中性标记 + 旧中文句）。 */
const UNHIDE_TRACE_DISPLAY_TEXTS = new Set([
  '[retrace:unhide]',
  '（已恢复显示被撤回的内容：这些内容重新可见；模型上下文与撤回痕迹不变，日志只增不减）',
])

const UNHIDE_TEXT_DEFINITION_KIND = 'input-message'

/**
 * 包官方 `input-message` 定义的 `buildViewNode`：把「恢复显示」痕迹文本按 locale 显示。
 * 定义可能晚于本插件注册 ⇒ 直取 + 订阅注册表补包（重注册换对象也会认出新对象）；
 * 卸载逐个还原；与其它包装器可叠加（各自记自己的原函数）；判不出 ⇒ 原样。
 * @param {object} ui `uiConversation` 服务实例
 * @param {(key:string)=>string} t
 * @returns {(() => void)|null}
 */
export function installUnhideTraceTextTranslation(ui, t) {
  const registry = ui?.events
  if (registry === null || typeof registry !== 'object') return null
  if (typeof registry.register !== 'function' || typeof t !== 'function') return null
  const lookup = () => {
    try {
      const map = registry.definitions
      if (map !== null && typeof map?.get === 'function') {
        const found = map.get(UNHIDE_TEXT_DEFINITION_KIND)
        if (found !== undefined && found !== null) return found
      }
    } catch { /* 读不到私有字段 ⇒ 退 entries() */ }
    try {
      const entries = typeof registry.entries === 'function' ? registry.entries() : []
      return Array.isArray(entries) ? (entries.find((d) => d?.kind === UNHIDE_TEXT_DEFINITION_KIND) ?? null) : null
    } catch { return null }
  }
  let disposed = false
  const targets = new Set()
  const tryWrap = () => {
    if (disposed) return false
    const definition = lookup()
    if (definition === null || typeof definition.buildViewNode !== 'function') return false
    if (definition.buildViewNode.__unhideTraceText === true) { targets.add(definition); return true }
    const original = definition.buildViewNode
    const wrapped = function unhideTraceTextBuildViewNode(context) {
      const node = original(context)
      try { return translateUnhideTraceTextFromNode(node, t) } catch { return node }
    }
    wrapped.__unhideTraceText = true
    wrapped.__unhideTraceOriginal = original
    definition.buildViewNode = wrapped
    targets.add(definition)
    return true
  }
  tryWrap()
  let unsubscribe = null
  try {
    if (typeof registry.subscribe === 'function') unsubscribe = registry.subscribe(() => { tryWrap() })
  } catch { /* 订阅失败 ⇒ 直取那次已尽力 */ }
  return () => {
    disposed = true
    try { if (typeof unsubscribe === 'function') unsubscribe() } catch { /* 卸载失败不影响渲染 */ }
    for (const definition of [...targets]) {
      try {
        const current = definition?.buildViewNode
        if (typeof current === 'function' && current.__unhideTraceText === true) definition.buildViewNode = current.__unhideTraceOriginal
      } catch { /* 单个还原失败不影响其它 */ }
    }
    targets.clear()
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------
export function apply(ctx) {
  const disposeStyle = ensureStyle()
  ctx.effect(() => () => disposeStyle(), 'dsh-retrace: styles')
  // Settings changed in ANOTHER tab must land here too (the storage event is the
  // only signal a same-origin page gets); without this, two settings tabs drift.
  ctx.effect(() => configStore.sync(), 'dsh-retrace: cross-tab config sync')
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-retrace: dictionaries')
  // 撤回前暂停：接线**官方停止入口**——客户端会话面 `session.cancel()`（与官方停止
  // 按钮同源，勘察见文件上半段 pauseRunningTurn 的注释）。服务**惰性**现取：本 apply
  // 可能早于 'sessions' 的 provide（rootCtx.reflect.provide("sessions", …)，
  // dsh-api-session-controller/lib/client.js）⇒ 每次点击时再取；取不到就返回
  // {ok:false}（= 不可用，客户端留痕后照常撤回，绝不阻塞）。
  ctx.effect(() => {
    __setRecallPauseDeps({
      interrupt: (sessionId) => {
        try {
          const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
          const session = typeof sessions?.binding === 'function' ? sessions.binding(sessionId)?.session : undefined
          if (session && typeof session.cancel === 'function') return session.cancel()
          const remote = typeof ctx.get === 'function' ? ctx.get('remote') : undefined
          const cancel = remote?.session?.cancel
          if (typeof cancel === 'function') return cancel.call(remote.session, { sessionId })
        } catch (error) {
          return { ok: false, error: { code: 'interrupt-failed', message: String(error) } }
        }
        return { ok: false, error: { code: 'interrupt-unavailable', message: 'no client session.cancel surface' } }
      },
    })
    return () => __setRecallPauseDeps(null)
  }, 'dsh-retrace: recall pause (official session.cancel)')
  // 真正恢复的「当场可见」:接线官方客户端会话面(`sessions.binding(id).session`),
  // 写成功后尽力调用 `resync()` 重读该会话的事件窗口。同样**惰性现取**(本 apply
  // 可能早于 'sessions' 的 provide)⇒ 取不到就 unavailable(本地视图账本仍生效,
  // 界面照样当场恢复)。调研与边界见文件上半段「真正恢复:需重读信号」块。
  ctx.effect(() => {
    __setTrueRestoreRereadDeps({
      sessions: () => (typeof ctx.get === 'function' ? ctx.get('sessions') : undefined),
    })
    return () => __setTrueRestoreRereadDeps(null)
  }, 'dsh-retrace: true-restore session reread (official session.resync)')
  // 撤回回填（文本 + 图片）的依赖接线：会话读字节（首选）/ 草稿附件注册 / 旧宿主 URL 兜底。
  // 三个面都**惰性现取**且 try/catch 上报（apply 可能早于服务 provide；缺服务 = 降级不崩）。
  ctx.effect(() => {
    __setRecallRefillDeps({
      sessionOf: (sessionId) => {
        try {
          const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
          return typeof sessions?.binding === 'function' ? (sessions.binding(sessionId)?.session ?? null) : null
        } catch (error) { reportBadgeFailure('recallRefill', `sessions.binding 异常: ${error?.message ?? error}`); return null }
      },
      conversation: () => {
        try { return typeof ctx.get === 'function' ? (ctx.get('conversation') ?? null) : null } catch (error) {
          reportBadgeFailure('recallRefill', `conversation 服务异常: ${error?.message ?? error}`); return null
        }
      },
      imageUrl: (sessionId, attachment) => {
        try {
          const ui = typeof ctx.get === 'function' ? ctx.get('uiConversation') : undefined
          return ui && typeof ui.imageUrl === 'function' ? ui.imageUrl(sessionId, attachment) : null
        } catch (error) { reportBadgeFailure('recallRefill', `imageUrl 异常: ${error?.message ?? error}`); return null }
      },
    })
    return () => __setRecallRefillDeps(null)
  }, 'dsh-retrace: recall attachment refill')
  // 不再自动批量重命名会话标题（issue #7）：客户端启动路径零标题写入。
  // （`bootstrapBadgeTitles` 仅保留为显式内部工具；不再有启动触发点。）
  // 侧栏会话标识注入层：**增强不替换** + MutationObserver 保活。
  // 数据源 = **既有客户端会话标识缓存**（canonicalBadgeOf，由宿主路由 badgeMap 填充）⇒ **表不进发布面**。
  // 缓存为空时**只在本 effect 内**发一次 badgeMap（不碰默认关着的启动路径 __DSH_RETRACE_BADGE_BOOTSTRAP）。
  ctx.effect(() => () => {}, 'dsh-retrace: sidebar badge')
  const t = ctx.locale.bind(NS)

  // 关闭守卫 V2:页面关闭 beforeunload 阻止(A 强拦/B 轻
  // 确认,运行中状态经 /runningState 轮询缓存)+ 运行中横幅。**宿主原生确认框**那条
  // 路只在宿主回报本页承载 quit-veto 且客户端不否决时武装;桌面端不武装它,改用
  // **页面自绘确认门**(见 close-guard-client.js:先画框并验证可见才拦,失败或不可见
  // 时当场放行;worker 计时器只看门),2.0.9 托盘/⌘Q 路径由运行中横幅 + dispose 提示覆盖。
  // The close guard is DOM-only (no React), so the panel error boundary does not
  // apply to it: fail CLOSED instead — the guard degrades to "not installed"
  // rather than breaking the plugin's activation (and with it the client half).
  let disposeCloseGuard = () => {}
  try {
    disposeCloseGuard = installCloseGuard(t)
  } catch (error) {
    console.warn(`[dsh-retrace] close guard unavailable: ${String(error?.message ?? error)}`)
  }
  ctx.effect(() => () => disposeCloseGuard(), 'dsh-retrace: close guard')

  // ★ 故障 2：用户报「插件装好后客户端没有编辑和撤回了」。第一手定因：
  //   宿主侧一切正常（route + watchdog 心跳都在），boot manifest 里本插件行也在
  //   （application 批，inject=[slots,locale]）⇒ 客户端半**装载了**；缺的是会话
  //   Definition 的注册。旧代码 `ctx.get('uiConversation').register(...)` 把注册入口
  //   当在**服务自身**上，而 2.0.9 的 uiConversation 把注册表放在 `.events` 上
  //   （见 conversationRegistrar 的注释）⇒ 守卫
  //   `typeof conversationEvents.register === 'function'` **恒 false** ⇒ 四个
  //   Definition 静默不注册 ⇒ user-actions 行 / marker 节点 / 编辑参考行全都不出现
  //   （用户看到的就是"没有编辑和撤回了"），而 boot 全绿、无任何报错。
  //   修法三条：
  //   1) 取值分两层：新形态 `.events.register`，旧宿主保留服务自身的 `register`；
  //   2) 等待用 `ctx.inject([...])` 子 fiber —— **静态 `export const inject` 里不加
  //      服务名**：旧宿主没有该服务时本插件行会永久 pending ⇒ `assertEntriesActive()`
  //      抛 `web boot: … did not activate` ⇒ **整个 renderer 起不来**；
  //      子 fiber 不是 loader entry（`assertEntriesActive` 只遍历 `ctx.loader.entries()`），
  //      等不到也不影响 boot；
  //   3) 结果一律留一行宿主日志（见 sendClientReport）——"静默降级"本身就是第二层原因。
  //
  //   槽位计数口径：`slots` = 真正落进注册表的座位数（0..7）；`seats` = 本半发起的
  //   挂载点数（恒 7）。分开报是因为那些座位由**同批**其它插件行声明，并发 boot 下
  //   apply 时刻可能还没声明（`slots.inject` 会延后到声明时再回调）。
  let slotMounted = 0
  let slotSeats = 0
  let definitionsCount = 0
  let definitionsSource = 'none'
  let reportLines = 0
  let lastReportKey = ''
  const sendClientReport = () => {
    // 只打日志（宿主 handler 只走 logger.info），不落盘、不写会话。
    // 每次 apply 最多两行：一行现状 + 一行"状态真的变了"的更正（例如兜底先报了
    // definitions=0，随后服务就绪注册成功）。同一状态重复上报被抑制。
    const key = `${definitionsCount}|${definitionsSource}`
    if (reportLines > 0 && (key === lastReportKey || reportLines >= 2)) return
    reportLines += 1
    lastReportKey = key
    try {
      const sent = callOp('clientReport', {
        id: name,
        inject: [...inject],
        definitions: definitionsCount,
        slots: slotMounted,
        seats: slotSeats,
        source: definitionsSource,
      })
      if (sent && typeof sent.catch === 'function') sent.catch(() => { /* 上报失败不影响业务路径 */ })
    } catch {
      /* 上报失败不影响业务路径 */
    }
  }
  const scheduleClientReport = (delayMs) => {
    // 动态客户端 realm 把裸 setTimeout/setInterval 换成了会抛错的"教学陷阱"
    // （dsh-cordis-client-runner 的 closureTraps），所以定时器只走 window.*；
    // 没有 window（单测/无 DOM 环境）时退到微任务——语义一样：等本次 apply 的同步段
    // 跑完再报，这样槽位计数才是终值。
    const schedule = typeof window === 'undefined' ? undefined : window.setTimeout
    if (typeof schedule === 'function') {
      schedule(sendClientReport, delayMs)
      return
    }
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(sendClientReport)
      return
    }
    sendClientReport()
  }
  // 兜底：两边服务都没等到时也要留下一行 definitions=0 的痕迹（窗口取 3s：同批服务
  // 就绪通常在毫秒级，正常路径在注册成功时就已报过，这里只是失败可见性）。
  scheduleClientReport(3000)
  const registerConversationDefinitions = (serviceName, service) => {
    if (definitionsCount > 0) return true
    const registrar = conversationRegistrar(service)
    if (registrar === null) {
      if (service !== undefined && service !== null) definitionsSource = `${serviceName}.no-register-entry`
      return false
    }
    // register() 返回的 disposer 要挂 ctx.effect：否则 Definition 会活过插件卸载/
    // 热重载，下一次 apply 直接 "already registered"（0.4.x review：设置里切一次就崩）。
    const disposeDefinitions = [
      registrar.register(userActionsDefinition),
      registrar.register(userReferenceDefinition),
      registrar.register(recallMarkerDefinition),
      // 第 1 段审计 `compaction/prune` 的读端上下文：不建视图（无 target），只为
      // 「顶层 provenance 被剥掉时取出被遮蔽集合」提供一个可按 kind 取到的相邻上下文
      // （0.4.12 的 data.shadowedSeqs 冗余已随官方词表收紧取消）。
      registrar.register(auditContextDefinition()),
    ]
    definitionsCount = disposeDefinitions.length
    definitionsSource = `${serviceName}.${registrar.via}`
    ctx.effect(
      () => () => disposeDefinitions.forEach((dispose) => { try { dispose() } catch { /* 幂等 disposer */ } }),
      `dsh-retrace: conversation definitions (${definitionsSource})`,
    )
    scheduleClientReport(0)
    return true
  }
  if (!registerConversationDefinitions('uiConversation', ctx.get('uiConversation'))) {
    // 客户端 shell 的 plugin boot 是 Promise.all（同批并发、无先后次序）⇒ 同批的
    // ui-conversation 行可能还没 apply。子 fiber 等它就绪（不阻塞、不影响 boot）。
    ctx.inject(['uiConversation'], (child) => {
      if (!registerConversationDefinitions('uiConversation', child.get('uiConversation'))) scheduleClientReport(0)
    })
  }
  if (definitionsCount === 0 && !registerConversationDefinitions('conversationEvents', ctx.get('conversationEvents'))) {
    // 旧宿主回退（2.0.9 上这个服务已不存在 ⇒ 子 fiber 永久等待，无害）。
    ctx.inject(['conversationEvents'], (child) => {
      if (!registerConversationDefinitions('conversationEvents', child.get('conversationEvents'))) scheduleClientReport(0)
    })
  }

  // 「恢复显示」痕迹文本的显示层翻译（公开路径）：host 写入的 `[retrace:unhide]`（或老日志中文句）
  // 在官方 input-message 节点里按当前 locale 显示为 t('marker.unhide')；不改事件/日志。
  ctx.effect(() => {
    let dispose = () => {}
    const install = (ui) => {
      try {
        const next = installUnhideTraceTextTranslation(ui, t)
        if (typeof next !== 'function') return
        const previous = dispose
        dispose = next
        previous()
      } catch (error) {
        console.warn(`[dsh-retrace] unhide trace text install failed: ${String(error?.message ?? error).slice(0, 160)}`)
      }
    }
    const direct = typeof ctx.get === 'function' ? ctx.get('uiConversation') : undefined
    if (direct !== undefined && direct !== null) install(direct)
    else if (typeof ctx.inject === 'function') {
      ctx.inject(['uiConversation'], (child) => {
        install(typeof child.get === 'function' ? child.get('uiConversation') : undefined)
      })
    }
    return () => { try { dispose() } catch { /* 卸载失败不影响渲染 */ } }
  }, 'dsh-retrace: unhide trace text translation')

  // 槽位挂载：计数只用于自报（slots/seats），不改原有 slot.inject 语义。
  const mountSlot = (seat, mount) => {
    slotSeats += 1
    return ctx.slots.inject(seat, () => {
      const dispose = mount()
      slotMounted += 1
      return dispose
    })
  }

  mountSlot('conversation.chat.assistant-actions', () => ctx.slots.register({
    name: 'conversation.chat.assistant-actions',
    id: 'retrace',
    order: 20,
    locale: NS,
  }, withPanelBoundary(AssistantActions, 'panel.error.actions')))

  mountSlot('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'user-actions',
    locale: NS,
  }, withPanelBoundary(UserActionsRow, 'panel.error.userActions')))

  mountSlot('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'retrace-reference',
    locale: NS,
  }, withPanelBoundary(ReferenceRow, 'panel.error.reference')))

  mountSlot('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'recall-marker',
    locale: NS,
  }, withPanelBoundary(RecallMarkerRow, 'panel.error.marker')))

  // P0 (0.4.2, trajectory-leverage) — the version timeline as an official
  // conversation view tab (next to 对话/轨迹). The view shell + switching are
  // the official mechanisms; the versions data channel stays plugin-owned
  // (projection push frames → HTTP /versions fallback).
  mountSlot('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'retrace',
    order: 20,
    locale: NS,
    label: () => t('view.retrace'),
    inject: (sessionId, actions) => ({
      actions,
      store: ctx.get?.('sessions')?.binding?.(sessionId)?.session,
    }),
    // The boundary wraps the view INSIDE the host's React tree, so a render error
    // can only break this panel (never the whole GUI).
  }, withPanelBoundary(RetraceView, 'view.errorTitle')))

  mountSlot('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'retrace',
    order: 30,
    locale: NS,
  }, withPanelBoundary(OptionsRow, 'panel.error.options')))
}
