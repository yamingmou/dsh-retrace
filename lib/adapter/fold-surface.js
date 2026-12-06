/**
 * dsh-retrace — lib/adapter/fold-surface.js
 *
 * `foldSurface` 的**宿主代际感知**解析：官方入口在新宿主代际里从
 * `@deepseek-ai/dsh-session` 迁到 `@deepseek-ai/dsh-session-store`（带补丁）。
 * 解析顺序：① 旧入口；② 旧入口不可用/无导出 ⇒ 新包入口；③ 都不可用 ⇒ 显式抛错（可见，不静默降级）。
 * 解析结果缓存（同一进程只解析一次）。解析器可注入，便于正/反例单测。
 */
let cached = null

const defaultTryOld = () => import('@deepseek-ai/dsh-session').then((m) => m?.foldSurface)
const defaultTryNew = () => import('@deepseek-ai/dsh-session-store').then((m) => m?.foldSurface ?? m?.default?.foldSurface)

/**
 * @param {{tryOld?:Function, tryNew?:Function, reset?:boolean}} [opts]
 * @returns {Promise<Function>} foldSurface 实现
 * @throws 两个代际都拿不到 ⇒ Error（消息含两处入口）
 */
export async function resolveFoldSurface({ tryOld = defaultTryOld, tryNew = defaultTryNew, reset = false } = {}) {
  if (reset) cached = null
  if (cached !== null) return cached
  let oldError = null
  try {
    const fn = await tryOld()
    if (typeof fn === 'function') { cached = fn; return fn }
    oldError = new Error('old-entry: foldSurface is not a function')
  } catch (error) { oldError = error }
  try {
    const fn = await tryNew()
    if (typeof fn === 'function') { cached = fn; return fn }
    throw new Error('new-entry: foldSurface is not a function')
  } catch (newError) {
    throw new Error(`foldSurface unavailable: neither @deepseek-ai/dsh-session nor @deepseek-ai/dsh-session-store supplied it (old: ${String(oldError?.message ?? oldError)}; new: ${String(newError?.message ?? newError)})`)
  }
}

/** 仅测试用：清缓存。 */
export function __resetFoldSurfaceCache() { cached = null }
