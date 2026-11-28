/**
 * dsh-session-cleaner —— 历史会话彻底清理、幽灵行修复与孤立目录回收
 *
 * 设计：
 * - 支持清理已归档会话与工作区未运行的历史会话（含未分组会话）
 * - 正在运行的会话（agent.status === 'running'）默认拒绝删除，单条删除支持经二次确认后 force 强制中止并清理
 * - 完整链路：预检注册表可写 → 卸载常驻 agent/session → 全盘去重删磁盘目录与投影缓存 → 双形态摘除注册表与 workspace.json
 * - 磁盘文件位置：$DSH_HOME/sessions/<编码cwd>/<sessionId>/ 整个目录
 * - 不碰其它会话的任何记录（逐 id 精确修剪，不整体重写别人的数据）
 */

import * as fs from 'node:fs/promises'
import { lstatSync, realpathSync } from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

export const name = 'dsh-session-cleaner'
export const inject = ['commands', 'workspaceRegistry', 'agents', 'webServer', 'sessions']

/** 严格校验 sessionId，阻断 `..` / 路径分隔符 / 控制字符导致的路径穿越。 */
export function isValidSessionId(sessionId) {
  if (typeof sessionId !== 'string') return false
  const s = sessionId.trim()
  if (s === '' || s !== sessionId) return false
  if (s.length > 128) return false
  if (s === '.' || s === '..' || s === 'session-') return false
  if (/[\\/\0\r\n:<>|?*\x00-\x1f]|\.\./.test(s)) return false
  return true
}

function assertSafeSessionId(sessionId) {
  if (!isValidSessionId(sessionId)) {
    throw new TypeError(`非法 sessionId: ${String(sessionId)}`)
  }
  return sessionId
}

/** 断言目标路径严格落在基目录内部，并拦截符号链接逃逸，作为物理删除前最后一道防线。 */
function assertInsideDir(baseDir, targetPath) {
  const base = path.resolve(baseDir)
  const target = path.resolve(targetPath)
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const baseNorm = norm(base)
  const targetNorm = norm(target)
  const basePrefix = baseNorm.endsWith(path.sep) ? baseNorm : baseNorm + path.sep
  if (!targetNorm.startsWith(basePrefix)) {
    throw new Error(`拒绝访问目录之外的路径: ${target}`)
  }

  // 若基目录存在，继续做符号链接与 realpath 防逃逸校验
  let realBase
  try {
    realBase = realpathSync(base)
  } catch {
    return target
  }
  const realBaseNorm = norm(realBase)
  const realBasePrefix = realBaseNorm.endsWith(path.sep) ? realBaseNorm : realBaseNorm + path.sep

  let cur = target
  let checkedReal = false
  while (norm(cur) !== baseNorm) {
    try {
      const lst = lstatSync(cur)
      if (lst.isSymbolicLink()) {
        throw new Error(`拒绝访问符号链接路径: ${target}`)
      }
      if (!checkedReal) {
        const rp = realpathSync(cur)
        const rpNorm = norm(rp)
        if (rpNorm !== realBaseNorm && !rpNorm.startsWith(realBasePrefix)) {
          throw new Error(`拒绝访问目录之外的真实路径: ${target}`)
        }
        checkedReal = true
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return target
}

/** 去掉历史 `session-` 前缀得到裸会话 ID。 */
export function bareSessionId(sessionId) {
  const s = String(sessionId ?? '')
  return s.startsWith('session-') ? s.slice('session-'.length) : s
}

/** 生成某会话 ID 在磁盘目录与投影缓存中的所有合法形态（原样 / 裸 UUID / session- 前缀）。 */
export function sessionIdVariants(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return []
  const bare = bareSessionId(sessionId)
  return [...new Set([sessionId, bare, `session-${bare}`].filter(Boolean))]
}

/**
 * 把 cwd 编码成官方会话目录名（严格对齐 DSH 0.2.2-rc.5 源码）：
 * - 分隔符 `\` / `/` / `:` 合并为单个 `-`
 * - `~` 与非 `[A-Za-z0-9._-]` 字符转成 `~XXXX`（4 位大写十六进制 Unicode）
 * - 去掉前导 `-`，截断 251 字符并包 `--...--`
 * 示例：`C:\Users\alice\Desktop\demo(1)` → `--C-Users-alice-Desktop-demo~00281~0029--`
 */
export function encodeCwd(cwd) {
  let readable = ''
  let separatorRun = false
  const raw = String(cwd ?? '')
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '\\' || ch === '/' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/**
 * 按 sessionId 在 sessions/ 下全盘查找它的目录（兼容 session- 前缀与裸 UUID 双形态）。
 *
 * @returns {Promise<string[]>} 匹配到的绝对路径（去重）
 */
export async function findSessionDirsById(home, sessionId) {
  const out = []
  const seenPaths = new Set()
  if (!isValidSessionId(sessionId)) return out
  const variants = sessionIdVariants(sessionId).filter(isValidSessionId)
  const root = path.join(home, 'sessions')
  let encodings
  try {
    encodings = await fs.readdir(root)
  } catch {
    return out
  }
  for (const enc of encodings) {
    if (!enc.startsWith('--')) continue
    const encDir = path.join(root, enc)
    for (const candidateId of variants) {
      const candidate = path.join(encDir, candidateId)
      if (seenPaths.has(candidate)) continue
      try {
        assertInsideDir(root, candidate)
        const st = await fs.lstat(candidate)
        if (!st.isSymbolicLink() && st.isDirectory()) {
          seenPaths.add(candidate)
          out.push(candidate)
        }
      } catch { /* 这个 cwd 下没有 */ }
    }
  }
  return out
}

/** 会话文件目录：$DSH_HOME/sessions/<编码cwd>/<sessionId>/ */
export function sessionDir(dshHome, cwd, sessionId) {
  assertSafeSessionId(sessionId)
  const base = path.join(dshHome, 'sessions', encodeCwd(cwd))
  return assertInsideDir(base, path.join(base, sessionId))
}
/**
 * DSH home：默认 ~/.dsh；显式设置 DSH_HOME 时以它为准。
 *
 * 支持 DSH_HOME 不只是为了测试：用户完全可能把 DSH 装到非默认位置，
 * 硬编码 os.homedir() 会导致「路由返回 200、却写到了别处」这种零字节假成功。
 */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

/**
 * 从官方会话投影缓存读取展示信息（只读，不修改缓存）。
 * 路径：~/.dsh/storages/session_projcache/sessions/<sessionId>.json
 * 兼容旧版 `session-<uuid>.json` 与新版 `<uuid>.json` 双命名（修复 13 份会话错显「无标题」）。
 */
export async function readSessionMetadata(home, sessionId) {
  if (!isValidSessionId(sessionId)) return { title: null, cwd: undefined }
  const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  for (const variant of sessionIdVariants(sessionId)) {
    try {
      const file = path.join(cacheDir, `${variant}.json`)
      const data = JSON.parse(await fs.readFile(file, 'utf8'))
      const title = data?.record?.rows?.title?.val
      const cwd = data?.record?.identity?.cwd
      return {
        title: typeof title === 'string' && title.trim() ? title.trim() : null,
        cwd: typeof cwd === 'string' && cwd ? cwd : undefined,
      }
    } catch { /* 继续尝试另一种命名形态 */ }
  }
  return { title: null, cwd: undefined }
}

/**
 * 列出**全部**会话（不只是已归档），并标注归属、文件存在性、是否可删。
 *
 * 为什么必须列全部：侧栏「未分组」里的会话不在任何 workspace.sessionIds 里，
 * 也不会进 archivedSessionIds。只列归档 = 面板永远是空的 = 用户想删的一条都看不到。
 * 这就是「删了又出现」查了五轮的真正原因：入口本身列不出目标。
 *
 * 数据源用注册表 + 磁盘双向合并：
 *  - 注册表给出归属（哪个工作区、是否归档/置顶、是否 live）
 *  - 磁盘扫盘给出注册表已丢掉的会话（幽灵、孤儿），这才是用户最想删的
 *
 * @returns {Promise<Array<object>>}
 */
export async function listAll(ctx) {
  const registry = ctx.get('workspaceRegistry')
  if (!registry) throw new Error('workspaceRegistry 不可用')
  const home = dshHome()
  const workspaces = typeof registry.list === 'function' ? registry.list() : []
  const archivedIds = new Set(Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : [])
  const pinnedIds = new Set(Array.isArray(registry.pinnedSessionIds) ? registry.pinnedSessionIds : [])

  const owner = new Map()
  const order = []
  const seenBare = new Set()
  const pushOrder = (id) => {
    const bare = bareSessionId(id)
    if (seenBare.has(bare)) return
    seenBare.add(bare)
    order.push(id)
  }
  for (const w of workspaces) {
    for (const id of Array.isArray(w.sessionIds) ? w.sessionIds : []) {
      for (const v of sessionIdVariants(id)) if (!owner.has(v)) owner.set(v, w)
      pushOrder(id)
    }
  }
  // 并入已脱离工作区但仍留在 archivedSessionIds 的归档项，避免面板漏显。
  for (const id of archivedIds) pushOrder(id)

  // 磁盘上真实存在的会话目录：注册表丢了的也要收进来，否则删不掉。
  const onDisk = await scanSessionDirs(home)
  for (const entry of onDisk) pushOrder(entry.id)

  const byBare = new Map()
  for (const entry of onDisk) {
    const bare = bareSessionId(entry.id)
    const list = byBare.get(bare)
    if (list) list.push(entry)
    else byBare.set(bare, [entry])
  }

  const archivedBare = new Set([...archivedIds].map(bareSessionId))
  const pinnedBare = new Set([...pinnedIds].map(bareSessionId))

  // 并发读投影缓存（限制并发数防止大目录打开过多句柄）并带回 mtimeMs 供面板展示时间
  const metaList = new Array(order.length)
  let nextIdx = 0
  const CONCURRENCY = 16
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, Math.max(1, order.length)) }, async () => {
      while (nextIdx < order.length) {
        const i = nextIdx++
        metaList[i] = await readSessionMetadata(home, order[i])
      }
    }),
  )

  const knownPaths = workspaces.map(w => w?.path).filter(p => typeof p === 'string' && p)
  const result = []
  for (let i = 0; i < order.length; i++) {
    const id = order[i]
    const bare = bareSessionId(id)
    const workspace = owner.get(id) ?? owner.get(bare)
    const dirs = byBare.get(bare) ?? []
    const metadata = metaList[i] || { title: null, cwd: undefined }
    // 真实路径优先级：工作区登记 path → 官方投影缓存 identity.cwd（不破坏含 `-`/括号目录名）→ decodeCwd（结合已知工作区无损反查 + POSIX/Win 兜底）。
    const cwd = workspace?.path || metadata.cwd || (dirs[0] ? decodeCwd(dirs[0].workspaceKey, { knownPaths }) : undefined)
    const title = metadata.title
    const workspaceTitle = typeof workspace?.title === 'string' && workspace.title.trim()
      ? workspace.title.trim()
      : cwd ? path.basename(cwd) : null
    const live = isSessionLive(ctx, id) || (bare !== id && isSessionLive(ctx, bare))
    const mtimeMs = dirs.reduce((m, d) => Math.max(m, d.mtimeMs || 0), 0)
    result.push({
      id,
      title,
      cwd,
      workspaceTitle,
      fileExists: dirs.length > 0,
      dirs: dirs.map(d => d.path),
      ...(mtimeMs > 0 ? { mtimeMs } : {}),
      inWorkspace: Boolean(workspace),
      // 不在任何工作区 = 侧栏「未分组」里那一堆。
      ungrouped: !workspace,
      archived: archivedIds.has(id) || archivedBare.has(bare),
      pinned: pinnedIds.has(id) || pinnedBare.has(bare),
      live,
      // 与官方 displayTitleOf 同序：标题 → 工作区目录名 → id。
      displayTitle: (typeof title === 'string' && title.trim()) || workspaceTitle || id,
      // 只有真的在跑才拦；空会话、孤儿、未分组都可以删。
      deletable: !live,
    })
  }
  // 未分组排前面：它们正是用户反复抱怨、当前面板看不到的那批。
  result.sort((a, b) => (Number(b.ungrouped) - Number(a.ungrouped))
    || String(a.displayTitle).localeCompare(String(b.displayTitle)))
  return result
}

/**
 * 扫盘列出所有会话目录。
 * @returns {Promise<Array<{id:string, path:string, workspaceKey:string}>>}
 */
export async function scanSessionDirs(home) {
  const out = []
  const root = path.join(home, 'sessions')
  let encodings
  try {
    encodings = await fs.readdir(root)
  } catch {
    return out
  }
  for (const enc of encodings) {
    let ids
    try {
      ids = await fs.readdir(path.join(root, enc))
    } catch { continue }
    for (const id of ids) {
      const p = path.join(root, enc, id)
      try {
        const st = await fs.stat(p)
        if (st.isDirectory()) out.push({ id, path: p, workspaceKey: enc, mtimeMs: st.mtimeMs })
      } catch { /* 目录消失，忽略 */ }
    }
  }
  return out
}

/**
 * 把编码后的工作区目录名还原成可读路径（兼容 Windows 盘符与 macOS/Linux POSIX 路径）。
 * 若提供 `options.knownPaths`，优先通过 `encodeCwd(p) === encoded` 精确反查原路径，
 * 从而 100% 保留带短横线（如 `my-project`）的真实目录名；否则按盘符 / POSIX 规则兜底显示。
 */
export function decodeCwd(encoded, options = {}) {
  if (typeof encoded !== 'string' || !encoded.startsWith('--') || !encoded.endsWith('--')) return encoded
  if (Array.isArray(options?.knownPaths)) {
    for (const candidate of options.knownPaths) {
      if (typeof candidate === 'string' && candidate && encodeCwd(candidate) === encoded) {
        return candidate
      }
    }
  }
  const rawBody = encoded.slice(2, -2)
  if (!rawBody) return encoded
  if (rawBody === 'root') return '/'
  const body = rawBody.replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
  if (body.length === 1 && /^[A-Za-z]$/.test(body)) {
    return body + ':' + String.fromCharCode(92)
  }
  const dash = body.indexOf('-')
  if (dash === 1 && /^[A-Za-z]$/.test(body[0])) {
    return body[0] + ':' + String.fromCharCode(92) + body.slice(2).split('-').join(String.fromCharCode(92))
  }
  // POSIX 路径兜底（macOS / Linux）：--Users-alice-project-- → /Users/alice/project
  return '/' + body.split('-').join('/')
}

/**
 * 会话是否「真的正在运行中」（AI 正在流式输出或执行工具）。
 *
 * ⚠️ 重要根因修正：
 *   `ctx.sessions.get(id) !== undefined` 只说明会话加载在内存里（只要点开/分支/归档过就一直常驻），
 *   绝不代表 AI 正在运行！把 `sessions.get(id)` 当 live 会导致刚看过或刚归档的静止会话全部显示「正在运行」
 *   且无法删除。
 *
 * 官方真实判据见 dsh-api-session-controller (`summaryFor`) 与 dsh-agent-loop (`ReactLoopAgent.status`)：
 *   `ctx.agents.get(id)?.status === 'running'`。
 */
export function isSessionLive(ctx, id) {
  const variants = sessionIdVariants(id)
  if (variants.length === 0) return false
  try {
    const agents = ctx?.get?.('agents')
    if (agents && typeof agents.get === 'function') {
      for (const v of variants) {
        const agent = agents.get(v)
        if (agent && agent.status === 'running') return true
      }
    }
  } catch { /* 拿不到就继续往下看注册表 */ }
  const registry = ctx?.get?.('workspaceRegistry')
  if (!registry) return false
  for (const key of ['liveSessionIds', 'activeSessionIds', 'runningSessionIds']) {
    const val = registry[key]
    for (const v of variants) {
      if (Array.isArray(val) && val.includes(v)) return true
      if (val && typeof val === 'object' && !Array.isArray(val) && val[v]) return true
    }
  }
  return false
}

/**
 * 优雅停止并彻底卸载常驻内存的 Agent 与 Session（关闭 Windows 文件句柄 + 从 ctx.agents/ctx.sessions 摘除）。
 *
 * 为什么必须做：
 *   1. 若会话曾被打开或刚被分支，其 Session 与持久化写入句柄仍驻留内存；不卸载直接删磁盘，
 *      Windows 上可能因句柄占用删失败，且 `session/list` 会继续从 `ctx.sessions.list()` 把它推回侧栏。
 *   2. 优先触发官方 Cordis 生命周期 disposer（`agentLoop.lifecycle(<id>)` / `agentLoop.scope(<id>)`），
 *      原汁原味执行官方 teardown：cancel → whenIdle → scope.dispose → stored.handle.close → detachAgent → detachSession。
 */
export async function teardownResidentSession(ctx, sessionId) {
  const variants = sessionIdVariants(sessionId)
  const agents = ctx?.get?.('agents')
  const sessions = ctx?.get?.('sessions')
  let disposedLifecycle = false

  // 1. 若有活 agent，先取消正在运行的任务并限时等空闲（最多 5s，防死锁）。
  const matchedAgents = []
  if (agents && typeof agents.get === 'function') {
    for (const v of variants) {
      const a = agents.get(v)
      if (a && !matchedAgents.includes(a)) matchedAgents.push(a)
    }
  }
  for (const agent of matchedAgents) {
    try {
      agent.cancel?.({ kind: 'user' })
      if (typeof agent.whenIdle === 'function') {
        await Promise.race([
          Promise.resolve(agent.whenIdle()).catch(() => undefined),
          new Promise((resolve) => {
            const t = setTimeout(resolve, 5000)
            t?.unref?.()
          }),
        ])
      }
    } catch { /* 已经在停了 */ }
  }

  // 2. 查找并触发官方 Cordis effect disposer（走完整官方 teardown，关文件句柄 + 摘 agent & session）。
  const effectSym = Symbol.for('cordis.effect')
  const wantLabels = new Set()
  for (const v of variants) {
    wantLabels.add(`agentLoop.lifecycle(${v})`)
    wantLabels.add(`agentLoop.scope(${v})`)
  }
  const fibers = new Set()
  if (agents?.ctx?.fiber) fibers.add(agents.ctx.fiber)
  if (sessions?.ctx?.fiber) fibers.add(sessions.ctx.fiber)
  for (const agent of matchedAgents) {
    if (agent?.loopCtx?.fiber) fibers.add(agent.loopCtx.fiber)
  }
  for (const fiber of fibers) {
    const list = fiber?._disposables
    if (!list || typeof list[Symbol.iterator] !== 'function') continue
    const snapshot = [...list]
    for (const disposer of snapshot) {
      const label = disposer?.[effectSym]?.label
      if (typeof label === 'string' && wantLabels.has(label) && typeof disposer === 'function') {
        try {
          await disposer()
          disposedLifecycle = true
        } catch { /* 单个释放异常不阻断兜底卸载 */ }
      }
    }
  }

  // 3. 兜底清理：若 agent.scope 仍在或 session 仍在内存 store，安全卸载确保不残留。
  for (const agent of matchedAgents) {
    try {
      if (typeof agent.scope?.dispose === 'function') await agent.scope.dispose()
    } catch { /* 忽略 */ }
  }
  if (sessions) {
    for (const v of variants) {
      try {
        const entry = sessions.store?.get?.(v)
        if (entry && typeof entry.detach === 'function') {
          entry.detach()
          disposedLifecycle = true
        }
      } catch { /* 忽略 */ }
    }
  }
  return { disposedLifecycle, hadAgent: matchedAgents.length > 0 }
}

/**
 * 纯函数：从一份 workspace domain state 里把所有「要删的会话 id」完全剪掉。
 *
 * state 有两种实际存在的形状，两种都要处理：
 *  - 扁平形状：`state.archivedSessionIds` / `state.pinnedSessionIds`
 *    官方代码读的就是这个（`ctx.workspaceRegistry.archivedSessionIds.includes(...)`）。
 *  - 嵌套形状：`state.global.archivedSessionIds` / `state.global.pinnedSessionIds`
 *    落地文件 workspace.json 里写的是这个。
 * 两种都剪才能同时兼容内存态与磁盘态，少一个就会留下幽灵行或脏标记。
 * `tables.workspaces[*].sessionIds` 是侧栏的渲染源，两种形状下都要剪。
 *
 * 不修改传入对象（返回新对象）；没有任何变化时原样返回同一引用，便于判断「无需写入」。
 *
 * @param {object} state - workspace domain state（requireState() 的形状）
 * @param {Iterable<string>} ids - 要删除的会话 id
 * @returns {object} 修剪后的新 state（无变化时 === 入参）
 */
export function pruneWorkspaceState(state, ids) {
  const drop = new Set()
  for (const id of ids || []) {
    for (const v of sessionIdVariants(id)) drop.add(v)
  }
  if (drop.size === 0 || !state || typeof state !== 'object') return state
  let changed = false

  const workspaces = state.tables?.workspaces
  let nextWorkspaces = workspaces
  if (workspaces && typeof workspaces === 'object') {
    nextWorkspaces = {}
    for (const [wsId, ws] of Object.entries(workspaces)) {
      const list = Array.isArray(ws?.sessionIds) ? ws.sessionIds : null
      if (!list) { nextWorkspaces[wsId] = ws; continue }
      const kept = list.filter(id => !drop.has(id))
      if (kept.length === list.length) { nextWorkspaces[wsId] = ws; continue }
      nextWorkspaces[wsId] = { ...ws, sessionIds: kept }
      changed = true
    }
  }

  // 归档/置顶标记：扁平（官方内存态）与 global 嵌套（workspace.json 磁盘态）两处都剪。
  const pruneIds = (value) => {
    if (!Array.isArray(value)) return value
    const kept = value.filter(id => !drop.has(id))
    if (kept.length === value.length) return value
    changed = true
    return kept
  }
  const nextArchived = pruneIds(state.archivedSessionIds)
  const nextPinned = pruneIds(state.pinnedSessionIds)

  const global = (state.global && typeof state.global === 'object') ? state.global : null
  const nextGlobalArchived = global ? pruneIds(global.archivedSessionIds) : undefined
  const nextGlobalPinned = global ? pruneIds(global.pinnedSessionIds) : undefined
  const globalChanged = Boolean(global)
    && (nextGlobalArchived !== global.archivedSessionIds || nextGlobalPinned !== global.pinnedSessionIds)

  if (!changed) return state
  return {
    ...state,
    ...(nextArchived === state.archivedSessionIds ? {} : { archivedSessionIds: nextArchived }),
    ...(nextPinned === state.pinnedSessionIds ? {} : { pinnedSessionIds: nextPinned }),
    ...(nextWorkspaces === workspaces ? {} : {
      tables: { ...state.tables, workspaces: nextWorkspaces },
    }),
    ...(globalChanged ? {
      global: {
        ...global,
        ...(nextGlobalArchived === global.archivedSessionIds ? {} : { archivedSessionIds: nextGlobalArchived }),
        ...(nextGlobalPinned === global.pinnedSessionIds ? {} : { pinnedSessionIds: nextGlobalPinned }),
      },
    } : {}),
  }
}

/**
 * 取「侧栏可能渲染的全部 workspace」，磁盘 state 与活 registry 取并集。
 *
 * 为什么不只用 registry.list()：
 *   DSH 启动加载 workspace.json 时会把没投影缓存的 sessionIds 直接过滤掉
 *   （真机实测 10→5、3→2），于是 registry 里根本没有幽灵行可清。
 *   磁盘文件才是唯一还完整记得它们的地方。
 *
 * registry 优先（字段更全：id/title/path），磁盘只补 registry 没有的 id。
 * 读不到磁盘就只退回 registry 的结果，不让盘读失败拖垮整个功能。
 */
async function collectWorkspacesForOrphans(registry, home) {
  const fromRegistry = typeof registry.list === 'function' ? registry.list() : []
  const merged = []
  const byPath = new Map()
  for (const ws of fromRegistry) {
    const key = typeof ws?.path === 'string' ? ws.path : `#${ws?.id ?? merged.length}`
    if (byPath.has(key)) continue
    byPath.set(key, ws)
    merged.push(ws)
  }
  try {
    const raw = await fs.readFile(path.join(home, 'storages', 'workspace.json'), 'utf8')
    const state = JSON.parse(raw)
    const table = state?.tables?.workspaces ?? {}
    for (const disk of Object.values(table)) {
      if (!disk || typeof disk !== 'object') continue
      const key = typeof disk.path === 'string' ? disk.path : null
      const existing = key === null ? null : byPath.get(key)
      if (existing) {
        // registry 版本少了被过滤的行：把磁盘上剩下的 id 补回去，
        // 这样 findOrphanSessions 才能看到它们。
        //
        // ⚠️ 绝不能直接往 registry 对象上写（`existing.sessionIds = ...`）：
        // 真机 19:2x 实测，registry 交出来的 workspace 对象是冻结的，
        // ESM 严格模式下赋值抛 TypeError，而外层 catch 把它吞了 ——
        // 结果不是报错，而是静默退回「只查 registry」的旧行为，
        // 幽灵行数从 11 变 0，功能看着好好的却什么也没干。
        // 所以用新的浅拷贝对象替换，绝不触碰 registry 内部的引用。
        const have = new Set(Array.isArray(existing.sessionIds) ? existing.sessionIds : [])
        const extra = (Array.isArray(disk.sessionIds) ? disk.sessionIds : []).filter(id => !have.has(id))
        // 真机 registry 的 workspace 对象不一定带 title（只有 id/path），
        // 而磁盘那份有。不把 title 补上的话，UI 上所有幽灵行都显示「未知工作区」，
        // 用户根本分不清是哪张。以磁盘为准（它是持久的、字段更全）。
        const patch = {}
        if (extra.length > 0) patch.sessionIds = [...(existing.sessionIds ?? []), ...extra]
        if (typeof existing.title !== 'string' || existing.title.trim() === '') {
          if (typeof disk.title === 'string' && disk.title.trim() !== '') patch.title = disk.title
        }
        if (typeof existing.path !== 'string' || existing.path === '') {
          if (typeof disk.path === 'string' && disk.path !== '') patch.path = disk.path
        }
        if (Object.keys(patch).length > 0) {
          const i = merged.indexOf(existing)
          if (i >= 0) {
            const replaced = { ...existing, ...patch }
            merged[i] = replaced
            // byPath 也要指向新对象，否则同一 path 再来一次会把刚补的 id 丢了
            if (key !== null) byPath.set(key, replaced)
          }
        }
        continue
      }
      merged.push(disk)
      if (key !== null) byPath.set(key, disk)
    }
  } catch (e) {
    // 盘上没有 / 空了 / 坏了（JSON 解析失败）：都不算异常，退回 registry 的结果。
    // 但真机上那个「冻结对象不可写」的 TypeError 属于代码 bug，不能静默吞 ——
    // 上面的实现已经不靠写 registry 对象了，所以这里只会捕到「盘不可用」这一类。
    const diskUnusable = e instanceof SyntaxError
      || ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR'].includes(e?.code)
    if (!diskUnusable) throw e
  }
  return merged
}

/**
 * 找出所有「孤儿会话 id」：在某个 workspace.sessionIds 里，但磁盘上既无会话目录也无投影缓存。
 *
 * 这类 id 是幽灵行的来源——侧栏照 sessionIds 渲染，点开却 `session/not-found`。
 * 判定标准保守：**只有两处都不存在才算孤儿**，避免把「缓存还没生成的新会话」误判成幽灵。
 *
 * @returns {Promise<Array<{id:string, workspacePath:string|null, workspaceTitle:string|null}>>}
 */
export async function findOrphanSessions(ctx, options = {}) {
  const registry = ctx.get('workspaceRegistry')
  if (!registry) throw new Error('workspaceRegistry 不可用')
  const home = options.home || dshHome()
  // ⚠️ 不能用 registry.list() 当唯一来源。
  // 实测现象：磁盘 workspace.json 里工作区 A 有 10 条、
  // 工作区 B 有 3 条，但活着的 registry 里只有 5、2 —— 恰好等于「有投影缓存」
  // 的条数。即 DSH 启动加载时就把没缓存的行过滤掉了（registry 上有
  // reportFilteredCandidates 方法可佐证）。这意味着只遍历 registry.list()
  // 永远看不到幽灵行，/session-cleaner/orphans 会恒返回 []，
  // 用户点「清理幽灵行」毫无作用 —— 又一个「表面功夫」。
  // 所以：磁盘 state 与 registry 取并集。
  const workspaces = await collectWorkspacesForOrphans(registry, home)
  const archivedIds = new Set()
  for (const aid of (Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : [])) {
    for (const v of sessionIdVariants(aid)) archivedIds.add(v)
  }
  const sessionsSvc = ctx.get('sessions')
  const isLiveOrOpen = (id) => sessionIdVariants(id).some(v => isSessionLive(ctx, v) || Boolean(sessionsSvc?.get?.(v)))

  const projCacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')

  const result = []
  const seen = new Set()
  for (const workspace of workspaces) {
    const list = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
    for (const id of list) {
      if (seen.has(id)) continue
      seen.add(id)
      // 已归档或正在内存/运行中的会话（含新建尚未落盘的新对话），绝不算幽灵。
      if (archivedIds.has(id) || isLiveOrOpen(id)) continue
      //
      // ⚠️ 判据改过一次，这里是我自己的错，记清楚：
      //
      // 旧判据是「有投影缓存 → 官方还认得 → 不是孤儿」，然后 continue。
      // 这是**反的**。真机 2026-11-22 14:0x 实测：
      //   这两个被删掉的会话，磁盘会话目录确实不存在（41 个 .zstd 里没有），
      //   但 storages/session_projcache/sessions/ 下的缓存**还在**，
      //   而且 DSH 重启时又按缓存把内容重写了一遍（mtime 14:00，6.7KB）。
      // 也就是说缓存不是「活着的证明」，而是「复活的种子」。
      // 有缓存但目录没了 = 最典型的幽灵，恰恰是该清理的那一类。
      //
      // 新判据：只有**磁盘会话目录真的在**才算活着。缓存一律不作为活着的依据。
      let dirExists = false
      if (typeof workspace.path === 'string' && workspace.path) {
        try {
          await fs.access(sessionDir(home, workspace.path, id))
          dirExists = true
        } catch { /* 不存在 */ }
      }
      // 工作区 cwd 推导失败（路径不对/跨 cwd）时，按 id 全盘再确认一次，
      // 宁可多扫一遍也不能把活会话误判成幽灵。
      if (!dirExists) {
        const dirs = await findSessionDirsById(home, id)
        dirExists = dirs.length > 0
      }
      if (dirExists) continue
      // 到这里：既没有目录，也没有活着的会话 —— 是幽灵。
      // 缓存是否存在都不影响判断（有缓存更要清，否则重启就复活）。
      result.push({
        id,
        workspacePath: typeof workspace.path === 'string' ? workspace.path : null,
        workspaceTitle: typeof workspace.title === 'string' && workspace.title.trim()
          ? workspace.title.trim()
          : (typeof workspace.path === 'string' ? path.basename(workspace.path) : null),
      })
    }
  }
  // ── 反向扫描：侧栏有缓存、磁盘没目录 ──
  //
  // 上面那个循环只遍历 workspace.sessionIds。但真机上出现的情况是：
  // 会话已经从**所有**工作区列表里摘干净了（实测 9/9 都不在
  // archivedSessionIds、也不在任何 workspace.sessionIds），
  // 只剩 storages/session_projcache/sessions/<id>.json 还在。
  // 于是上面扫不到任何东西，orphans 恒为空 —— 设置页那个「清理幽灵行」
  // 按钮的渲染条件是 orphans.length > 0，**按钮从来不会出现**。
  // 用户根本点不到它，而我们却拿“备份目录是空的”去推断“用户没点”。
  // 那是错的：不是没点，是压根没显示。
  //
  // 所以这里直接以缓存目录为出发点反查：缓存有、磁盘目录无 = 幽灵。
  // 判据比上面更保守：必须**两种 id 形态都没有目录**才算，宁可漏报。
  try {
    const names = await fs.readdir(projCacheDir)
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const cacheId = name.slice(0, -'.json'.length)
      const bareId = cacheId.startsWith('session-')
        ? cacheId.slice('session-'.length)
        : cacheId
      if (seen.has(cacheId) || seen.has(bareId)) continue
      if (archivedIds.has(cacheId) || archivedIds.has(bareId) || isLiveOrOpen(cacheId)) continue
      // 两种形态都必须确认没目录，才判幽灵
      const dirsA = await findSessionDirsById(home, cacheId)
      if (dirsA.length > 0) continue
      if (bareId !== cacheId) {
        const dirsB = await findSessionDirsById(home, bareId)
        if (dirsB.length > 0) continue
      }
      seen.add(cacheId)
      result.push({
        id: cacheId,
        workspacePath: null,
        workspaceTitle: null,
        // 标记来源，便于界面区分与后续排查
        source: 'projcache',
      })
    }
  } catch { /* 缓存目录读不到就不做反向扫描 */ }

  return result
}

/**
 * 把「要删的会话 id」从 workspace domain state 里真正抹掉。
 *
 * 官方 workspaceRegistry 没有 detachSession/removeSession 这类接口，唯一可写的路径是
 * `enqueueOperation` + `requireState` + `setState` 三个方法组合（与 unarchiveSession 的回退分支同源）。
 * 写入前重新读一次 state，避免覆盖并发改动。
 *
 * @returns {Promise<{pruned:number, reason?:string}>} pruned = 实际被移出 sessionIds 的 id 数
 */
/**
 * 用官方 detachSession 把会话从工作区里摘掉。
 *
 * 为什么必须单独做这件事（真机 2026-11-22 13:5x 实测）：
 * 活着的 registry 交出来的 state 是**扁平结构** ——
 *   topKeys = [initialized, defaultWorkspaceId, workspaceIds, archivedSessionIds, pinnedSessionIds]
 *   tables 是空的（tableKeys: []）
 * 但 registry.list() 却能给出 5 个工作区、每个都带 sessionIds。
 * 也就是说工作区数据不在 state.tables 里，而在实体/索引层。
 * 于是 pruneWorkspaceState 修剪 state.tables.workspaces[].sessionIds 时
 * 一条都改不到 —— /orphans/clean 返回 pruned: 0，幽灵行原样还在。
 * 这正是「点了清理却说清理了、其实什么都没干」的又一个表面功夫。
 * 官方的 detachSession 才是真正能动到 list() 的接口。
 */
/**
 * 删掉「已经没有会话目录、却还留着投影缓存」的缓存文件。
 *
 * 为什么必须做（真机 2026-11-22 14:0x 实测）：
 *   删掉会话目录后，storages/session_projcache/sessions/ 下的缓存还在，
 *   而 DSH 启动时会按缓存把会话**重建**出来 —— 用户删掉的对话就回到侧栏。
 *   这些缓存是「复活的种子」，不清掉，幽灵行永远清不完。
 *
 * 安全约束：只删「确认没有对应会话目录」的缓存；
 * 缓存名有两种历史形态（<uuid>.json / session-<uuid>.json），都要认。
 * 删之前先备份到 storages/paste-cache-backup/orphan-projcache-<ts>/，
 * 万一误判还能捞回来。
 */
export async function purgeOrphanProjections(home, ids) {
  const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
  const want = new Set(Array.isArray(ids) ? ids : [])
  const removed = []
  let backedUpTo = null
  for (const id of want) {
    if (!isValidSessionId(id)) continue
    const bare = id.startsWith('session-') ? id.slice('session-'.length) : id
    if (!isValidSessionId(bare)) continue
    const names = new Set([`${id}.json`, `session-${bare}.json`, `${bare}.json`])
    for (const name of names) {
      const full = path.join(dir, name)
      try { assertInsideDir(dir, full) } catch { continue }
      let exists = false
      try { await fs.access(full); exists = true } catch { continue }
      // 只有确认没有会话目录时才删。
      //
      // ⚠️ 这里必须**两种形态都查**，否则会误删活会话的缓存。
      // 真机 2026-11-22 实测：33 份缓存里有 13 份文件名带 `session-` 前缀，
      // 而磁盘目录名一律是**裸 uuid**（不带前缀）。原来只拿 `id`（带前缀）
      // 去 findSessionDirsById，永远找不到目录 → 判成孤儿 → 删掉活会话的缓存。
      // 这个坑是“启动自动清理”那次改动才暴露的：手工清理时传的是裸 uuid，
      // 恰好蒙对；启动时传的是缓存文件名（带前缀），就踩上了。
      // 缓存没了不代表会话没了，但用户会看到标题/排序错乱，且无从恢复。
      const dirs = await findSessionDirsById(home, id)
      if (dirs.length > 0) continue
      if (bare !== id) {
        const bareDirs = await findSessionDirsById(home, bare)
        if (bareDirs.length > 0) continue
      }
      if (!backedUpTo) {
        const candidateBackup = path.join(home, 'storages', 'projcache-orphan-backup', String(Date.now()))
        try {
          await fs.mkdir(candidateBackup, { recursive: true })
          backedUpTo = candidateBackup
        } catch { continue }
      }
      // 备份和删除必须**分开** try。原来两行挤在一个 try 里：
      // copyFile 成功、rm 失败时异常被吞掉，文件名照样 push 进 removed——
      // 调用方拿到「已清理 N 个」的报告，磁盘上的幽灵文件一个没少。
      // 这是假成功，比直接报错更坏。
      try {
        await fs.copyFile(full, path.join(backedUpTo, name))
      } catch {
        continue // 备份不了就不删：留着证据比“看似清理干净”重要
      }
      try {
        await fs.rm(full, { force: true })
        removed.push(name)
      } catch {
        // 删不掉就不计入 removed：宁可少报，不能多报
      }
    }
  }
  return { purged: removed.length, removed, backedUpTo }
}

async function detachSessionsFromRegistry(registry, ids) {
  const targets = new Set()
  for (const id of ids || []) {
    for (const v of sessionIdVariants(id)) targets.add(v)
  }
  let detached = 0
  let list = []
  try { list = typeof registry.list === 'function' ? registry.list() : [] } catch { return 0 }
  for (const ws of Array.isArray(list) ? list : []) {
    const sess = Array.isArray(ws?.sessionIds) ? ws.sessionIds : []
    const hit = sess.filter(id => targets.has(id))
    if (hit.length === 0) continue
    for (const id of hit) {
      try {
        if (typeof ws.detachSession === 'function') {
          await ws.detachSession(id)
          detached++
        } else if (typeof registry.detachSession === 'function') {
          await registry.detachSession(ws.id, id)
          detached++
        }
      } catch { /* 单个失败不影响其它 */ }
    }
  }
  return detached
}

export async function pruneRegistryState(ctx, ids, options = {}) {
  const registry = ctx.get('workspaceRegistry')
  if (!registry) return { pruned: 0, reason: 'workspaceRegistry 不可用' }
  const list = [...new Set(ids)].filter(id => typeof id === 'string' && id)
  if (list.length === 0) return { pruned: 0 }
  const dropSet = new Set(list.flatMap(sessionIdVariants))

  const canWrite = typeof registry.enqueueOperation === 'function'
    && typeof registry.requireState === 'function'
    && typeof registry.setState === 'function'
  let wsList = []
  try { wsList = typeof registry.list === 'function' ? registry.list() : [] } catch { wsList = [] }
  const canDetach = typeof registry.detachSession === 'function'
    || (Array.isArray(wsList) && wsList.some(ws => typeof ws?.detachSession === 'function'))
  if (!canWrite && !canDetach) {
    return { pruned: 0, reason: 'workspaceRegistry 不支持写入（缺 enqueueOperation/requireState/setState/detachSession）' }
  }

  // 先走官方 detachSession 从工作区摘掉，避免后续官方落盘覆盖手动修剪后的 workspace.json
  let detached = 0
  try { detached = await detachSessionsFromRegistry(registry, list) } catch { detached = 0 }

  let removedIds = new Set()
  let wrote = false
  let diskPruned = 0
  if (canWrite) {
    await registry.enqueueOperation(async () => {
      const state = registry.requireState()
      const next = pruneWorkspaceState(state, list)
      if (next !== state) {
        const collect = (before, after) => {
          const kept = new Set(Array.isArray(after) ? after : [])
          for (const id of Array.isArray(before) ? before : []) {
            if (!kept.has(id) && dropSet.has(id)) removedIds.add(id)
          }
        }
        for (const [wsId, ws] of Object.entries(state.tables?.workspaces ?? {})) {
          collect(ws?.sessionIds, next.tables?.workspaces?.[wsId]?.sessionIds)
        }
        collect(state.archivedSessionIds, next.archivedSessionIds)
        collect(state.pinnedSessionIds, next.pinnedSessionIds)
        collect(state.global?.archivedSessionIds, next.global?.archivedSessionIds)
        collect(state.global?.pinnedSessionIds, next.global?.pinnedSessionIds)
        await registry.setState(next)
        wrote = true
      }
      try {
        // 在 registry.enqueueOperation 临界区内统一落盘 workspace.json，避免并发交错
        diskPruned = await pruneWorkspaceFile(options.home || dshHome(), list)
      } catch { /* 盘写不了不影响内存已生效的部分 */ }
    })
  } else {
    try {
      diskPruned = await pruneWorkspaceFile(options.home || dshHome(), list)
    } catch { /* 盘写不了不影响 detach 已生效的部分 */ }
  }
  const total = removedIds.size + diskPruned + detached
  return { pruned: total, diskPruned, detached, wrote }
}

/** workspace.json 文件级串行锁，防止并发清理互相踩坏临时文件或覆盖更新。 */
const workspaceWriteChains = new Map()

function serializeWorkspaceWrite(filePath, task) {
  const key = path.resolve(filePath)
  const prev = workspaceWriteChains.get(key) ?? Promise.resolve()
  const run = prev.then(task, task)
  const settled = run.then(() => undefined, () => undefined)
  workspaceWriteChains.set(key, settled)
  settled.finally(() => {
    if (workspaceWriteChains.get(key) === settled) workspaceWriteChains.delete(key)
  })
  return run
}

/**
 * 直接修剪磁盘上的 storages/workspace.json（只动 id 数组，其它字段原样写回）。
 *
 * 串行加锁 + 每次唯一临时文件 + Windows rename 退避重试，避免并发清理撞坏索引。
 * 读不到/解析不了就返回 0 不动它。
 * @returns {Promise<number>} 磁盘上实际被摘掉的 id 数（去重）
 */
export async function pruneWorkspaceFile(home, ids) {
  const list = [...new Set(ids)].filter(id => typeof id === 'string' && id)
  if (list.length === 0) return 0
  const file = path.join(home, 'storages', 'workspace.json')
  return serializeWorkspaceWrite(file, async () => {
    let raw
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch { return 0 }
    let state
    try {
      state = JSON.parse(raw)
    } catch { return 0 }
    const next = pruneWorkspaceState(state, list)
    if (next === state) return 0
    const dropSet = new Set(list.flatMap(sessionIdVariants))
    const removed = new Set()
    const collect = (before, after) => {
      const kept = new Set(Array.isArray(after) ? after : [])
      for (const id of Array.isArray(before) ? before : []) {
        if (!kept.has(id) && dropSet.has(id)) removed.add(id)
      }
    }
    for (const [wsId, ws] of Object.entries(state.tables?.workspaces ?? {})) {
      collect(ws?.sessionIds, next.tables?.workspaces?.[wsId]?.sessionIds)
    }
    collect(state.archivedSessionIds, next.archivedSessionIds)
    collect(state.pinnedSessionIds, next.pinnedSessionIds)
    collect(state.global?.archivedSessionIds, next.global?.archivedSessionIds)
    collect(state.global?.pinnedSessionIds, next.global?.pinnedSessionIds)
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    await fs.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
    const retryable = new Set(['EPERM', 'EACCES', 'EBUSY'])
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.rename(tmp, file)
        break
      } catch (error) {
        if (process.platform === 'win32' && retryable.has(error?.code) && attempt < 5) {
          await new Promise(resolve => setTimeout(resolve, 5 * (attempt + 1)))
          continue
        }
        await fs.rm(tmp, { force: true }).catch(() => {})
        throw error
      }
    }
    return removed.size
  })
}

/**
 * 彻底删除一个历史会话（支持已归档与工作区未归档会话）。
 * 步骤：
 * 1. 校验 sessionId 合法性并预检注册表可写性（杜绝半删留幽灵行）
 * 2. 若正在运行且未传 force，返回 SESSION_RUNNING 拦截
 * 3. 查找所属工作区 cwd，优雅卸载常驻内存的 agent/session
 * 4. 全盘去重删除全部同会话目录（双形态）+ 投影缓存，并复核无残留
 * 5. 双形态摘除 archivedSessionIds / workspace.sessionIds / pinnedSessionIds 与磁盘 workspace.json
 * @returns {Promise<{deleted:boolean, reason?:string, fileRemoved?:boolean, pruned?:number}>}
 */
/**
 * 统一清一次侧栏幽灵行 + 对应的复活投影缓存（供单删、批量删尾声复用，避免 N 次全盘扫描）。
 */
async function sweepGhostsOnce(ctx, home, { excludeIds = new Set(), veto } = {}) {
  let ghostsCleared = 0
  try {
    const ghosts = await findOrphanSessions(ctx, { home })
    const candidates = Array.isArray(ghosts) ? ghosts.map(g => g.id).filter(Boolean) : []
    const ghostIds = []
    for (const id of candidates) {
      if (excludeIds.has(id) || excludeIds.has(bareSessionId(id))) continue
      if (typeof veto === 'function' && (veto(id) || veto(bareSessionId(id)))) continue
      if (isSessionLive(ctx, id) || isSessionLive(ctx, bareSessionId(id))) continue
      if (ctx.get('agents')?.get?.(id) || ctx.get('agents')?.get?.(bareSessionId(id))) continue
      const dirs = await findSessionDirsById(home, id)
      if (dirs.length === 0) ghostIds.push(id)
    }
    if (ghostIds.length > 0) {
      const cleaned = await pruneRegistryState(ctx, ghostIds, { home })
      ghostsCleared = cleaned.pruned ?? 0
      // 同步清掉投影缓存复活种子，否则重启后幽灵行又会复活。
      await purgeOrphanProjections(home, ghostIds).catch(() => {})
    }
  } catch { /* 清幽灵行失败不影响已完成的删除 */ }
  return ghostsCleared
}

const sessionDeleteLocks = new Map()
function withSessionDeleteLock(sessionId, task) {
  const key = bareSessionId(sessionId) || String(sessionId || '_empty')
  const prev = sessionDeleteLocks.get(key) ?? Promise.resolve()
  const run = prev.then(task, task)
  const settled = run.then(() => undefined, () => undefined)
  sessionDeleteLocks.set(key, settled)
  settled.finally(() => {
    if (sessionDeleteLocks.get(key) === settled) sessionDeleteLocks.delete(key)
  })
  return run
}

export async function deleteArchived(ctx, sessionId, options = {}) {
  return withSessionDeleteLock(sessionId, async () => {
    const { veto, skipGhostSweep = false, skipPrune = false, force = false } = options
    const registry = ctx.get('workspaceRegistry')
    if (!registry) throw new Error('workspaceRegistry 不可用')

    // 0. 路径穿越防线：非法 sessionId 一律拦截，绝不拼路径删除。
    if (!isValidSessionId(sessionId)) {
      return { deleted: false, reason: `非法 sessionId "${String(sessionId)}"，拒绝删除` }
    }

    // 0.5 预检注册表可写性：删磁盘前必须确认既能取消归档又能摘除侧栏引用，杜绝「删了文件但注册表改不了」留下幽灵行。
    const canWriteRegistry = typeof registry.enqueueOperation === 'function'
      && typeof registry.requireState === 'function'
      && typeof registry.setState === 'function'
    const workspaces = typeof registry.list === 'function' ? registry.list() : []
    const canDetach = typeof registry.detachSession === 'function'
      || (Array.isArray(workspaces) && workspaces.some(w => typeof w?.detachSession === 'function'))
    const canUnarchive = typeof registry.unarchiveSession === 'function' || canWriteRegistry
    const canPrune = canWriteRegistry || canDetach
    if (!canUnarchive || !canPrune) {
      return { deleted: false, reason: 'workspaceRegistry 不支持完整清理操作（未动磁盘文件）' }
    }

    // 1. 准入门槛：只有「真的正在运行 (agent.status === 'running')」且未指定 force 时才拦截，
    //    并明确返回 code: 'SESSION_RUNNING' + live: true，供界面弹出「强制结束对话并删除」按钮。
    if (!force && isSessionLive(ctx, sessionId)) {
      return {
        deleted: false,
        live: true,
        code: 'SESSION_RUNNING',
        reason: `会话 "${sessionId}" 正在运行，先停止它再删，或点击「强制结束对话并删除」`,
      }
    }

    // 2. 先找它属于哪个工作区（改 state 之前，否则 cwd 丢了就没法删目录）
    const home = dshHome()
    const idVariants = new Set(sessionIdVariants(sessionId))
    let cwd
    for (const w of workspaces) {
      if (Array.isArray(w.sessionIds) && w.sessionIds.some(sid => idVariants.has(sid))) {
        cwd = w.path
        break
      }
    }

    // 3. 优雅停止（若在跑）并彻底卸载常驻内存的 agent/session（关闭磁盘文件句柄、从内存 store 移除）
    await teardownResidentSession(ctx, sessionId)

    // 4. 收集全部同会话目录（含工作区推导变体 + 全盘扫描多目录）去重全删，杜绝只删一个目录留下半删幽灵行
    let fileRemoved = false
    if (!cwd) {
      const meta = await readSessionMetadata(home, sessionId)
      if (meta.cwd) cwd = meta.cwd
    }

    const sessionsRoot = path.join(home, 'sessions')
    const candidateDirs = new Set()
    if (cwd) {
      for (const variant of sessionIdVariants(sessionId)) {
        if (!isValidSessionId(variant)) continue
        try {
          candidateDirs.add(path.resolve(sessionDir(home, cwd, variant)))
        } catch { /* 非法变体跳过 */ }
      }
    }
    for (const dir of await findSessionDirsById(home, sessionId)) {
      candidateDirs.add(path.resolve(dir))
    }

    for (const dir of candidateDirs) {
      try {
        assertInsideDir(sessionsRoot, dir)
        await fs.access(dir)
        await fs.rm(dir, { recursive: true })
        fileRemoved = true
      } catch { /* 目录不存在或删除失败，由后续 residual 复核 */ }
    }

    const residual = await findSessionDirsById(home, sessionId)
    if (residual.length > 0) {
      return {
        deleted: false,
        reason: `会话目录仍在磁盘上（${residual.join(', ')}），删除未完成（侧栏与工作区记录保持原样）`,
        fileRemoved,
        pruned: 0,
        ghostsCleared: 0,
        residual,
      }
    }

    const bareId = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
    const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    for (const name of new Set([`${sessionId}.json`, `session-${bareId}.json`, `${bareId}.json`])) {
      try {
        const cacheFile = path.join(cacheDir, name)
        assertInsideDir(cacheDir, cacheFile)
        await fs.rm(cacheFile, { force: true })
      } catch { /* 单个失败不影响其它 */ }
    }

    // 5. 磁盘已确认干净，再双形态从 archivedSessionIds 移除
    if (typeof registry.unarchiveSession === 'function') {
      const archivedNow = Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : null
      const matched = archivedNow ? archivedNow.filter(id => idVariants.has(id)) : []
      if (matched.length > 0) {
        for (const id of new Set(matched)) await registry.unarchiveSession(id)
      } else {
        await registry.unarchiveSession(sessionId)
      }
    } else if (!skipPrune && canWriteRegistry) {
      await registry.enqueueOperation(async () => {
        const state = registry.requireState()
        const strip = (value) => (Array.isArray(value) ? value.filter(id => !idVariants.has(id)) : value)
        const nextArchived = strip(state.archivedSessionIds)
        const nextGlobalArchived = strip(state.global?.archivedSessionIds)
        const archivedChanged = nextArchived !== state.archivedSessionIds
        const globalChanged = state.global && nextGlobalArchived !== state.global.archivedSessionIds
        if (!archivedChanged && !globalChanged) return
        await registry.setState({
          ...state,
          ...(archivedChanged ? { archivedSessionIds: nextArchived } : {}),
          ...(globalChanged ? { global: { ...state.global, archivedSessionIds: nextGlobalArchived } } : {}),
        })
      })
    }

    // 6. 从 workspace.sessionIds / pinnedSessionIds 摘除并按需清幽灵行（批量模式跳过单条落盘，收尾统一单次写入）
    const pruneResult = skipPrune ? { pruned: 0 } : await pruneRegistryState(ctx, [sessionId])
    const pruned = pruneResult.pruned
    const ghostsCleared = skipGhostSweep
      ? 0
      : await sweepGhostsOnce(ctx, home, { excludeIds: new Set(sessionIdVariants(sessionId)), veto })

    const residualCache = []
    for (const name of new Set([`${sessionId}.json`, `session-${bareId}.json`, `${bareId}.json`])) {
      try {
        await fs.access(path.join(cacheDir, name))
        residualCache.push(name)
      } catch { /* 不存在 = 干净 */ }
    }
    if (residualCache.length > 0) {
      return {
        deleted: true,
        fileRemoved,
        pruned,
        ghostsCleared,
        residualCache,
        warning: `投影缓存仍有残留：${residualCache.join(', ')}`,
      }
    }
    return { deleted: true, fileRemoved, pruned, ghostsCleared, ...(pruneResult.reason ? { pruneReason: pruneResult.reason } : {}) }
  })
}

/**
 * 批量删除未运行的历史会话（含未归档）。
 * 批量收敛为单次 registry.enqueueOperation + 单次 workspace.json 落盘。
 * @returns {Promise<{deleted:number, failed:Array<{id:string, reason:string}>, pruned:number}>}
 */
export async function deleteArchivedBatch(ctx, sessionIds) {
  const list = [...new Set(Array.isArray(sessionIds) ? sessionIds : [])]
    .filter(id => typeof id === 'string' && id)
  const failed = []
  const rejected = new Set()
  for (const id of list) {
    if (!isValidSessionId(id) || isSessionLive(ctx, id)) rejected.add(id)
  }
  let deleted = 0
  const deletedIds = []
  for (const id of list) {
    try {
      const result = await deleteArchived(ctx, id, { veto: (x) => rejected.has(x), skipGhostSweep: true, skipPrune: true })
      if (result.deleted) {
        deleted++
        deletedIds.push(id)
      } else {
        rejected.add(id)
        failed.push({ id, reason: result.reason || '未知原因' })
      }
    } catch (error) {
      rejected.add(id)
      failed.push({ id, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  let pruned = 0
  if (deletedIds.length > 0) {
    pruned = (await pruneRegistryState(ctx, deletedIds)).pruned
    await sweepGhostsOnce(ctx, dshHome(), { excludeIds: new Set(deletedIds.flatMap(sessionIdVariants)), veto: (x) => rejected.has(x) })
  }
  return { deleted, failed, pruned }
}

/**
 * 批量删除用户选定的多个历史会话（任意子集）。
 * 收敛为单次 registry.enqueueOperation + 单次 workspace.json 落盘。
 *
 * @param {string[]} sessionIds - 用户勾选的会话 id
 * @returns {Promise<{deleted:number, failed:Array<{id:string, reason:string}>, pruned:number}>}
 */
export async function deleteSelected(ctx, sessionIds) {
  const registry = ctx.get('workspaceRegistry')
  if (!registry) throw new Error('workspaceRegistry 不可用')
  const list = [...new Set(Array.isArray(sessionIds) ? sessionIds : [])]
    .filter(id => typeof id === 'string' && id)
  if (list.length === 0) return { deleted: 0, failed: [], pruned: 0 }

  const failed = []
  const deletedIds = []
  const rejected = new Set()

  for (const id of list) {
    if (!isValidSessionId(id) || isSessionLive(ctx, id)) rejected.add(id)
  }
  let deleted = 0
  for (const id of list) {
    if (!isValidSessionId(id)) {
      failed.push({ id, reason: `非法 sessionId "${id}"，拒绝删除` })
      rejected.add(id)
      continue
    }
    if (isSessionLive(ctx, id)) {
      failed.push({ id, reason: `会话 "${id}" 正在运行，先停止它再删` })
      rejected.add(id)
      continue
    }
    try {
      const result = await deleteArchived(ctx, id, { veto: (x) => rejected.has(x), skipGhostSweep: true, skipPrune: true })
      if (result.deleted) {
        deleted++
        deletedIds.push(id)
      } else {
        rejected.add(id)
        failed.push({ id, reason: result.reason || '未知原因' })
      }
    } catch (error) {
      rejected.add(id)
      failed.push({ id, reason: error instanceof Error ? error.message : String(error) })
    }
  }

  // 收尾统一修剪一次注册表与 workspace.json，并清一次幽灵行 + 投影缓存
  let pruned = 0
  if (deletedIds.length > 0) {
    pruned = (await pruneRegistryState(ctx, deletedIds)).pruned
    await sweepGhostsOnce(ctx, dshHome(), { excludeIds: new Set(deletedIds.flatMap(sessionIdVariants)), veto: (x) => rejected.has(x) })
  }
  return { deleted, failed, pruned }
}

/**
 * 扫盘找出「孤立会话目录」：文件还在，但没人引用它。
 *
 * 这是幽灵行的反向：
 * - 幽灵行 = 引用在、文件没了（由 findOrphanSessions 处理）
 * - 孤立目录 = 文件在、引用没了（本函数处理）
 *
 * 判定为孤立要同时满足三个条件，宁可漏删也不误删：
 * 1. 不在任何工作区的 sessionIds 里
 * 2. 不在 archivedSessionIds / pinnedSessionIds 里（归档的不算孤立）
 * 3. 没有投影缓存（有缓存说明官方还认得，可能只是暂时不在侧栏）
 *
 * @returns {Promise<Array<{id, cwdEncoded, path, bytes, files}>>}
 */
export async function findOrphanSessionDirs(ctx, options = {}) {
  const home = options.home || dshHome()
  const registry = ctx.get('workspaceRegistry')
  if (!registry) return []

  const referenced = new Set()
  const addVariants = (set, id) => {
    for (const v of sessionIdVariants(id)) set.add(v)
  }
  const workspaces = await collectWorkspacesForOrphans(registry, home)
  for (const ws of workspaces) {
    const list = Array.isArray(ws?.sessionIds) ? ws.sessionIds : []
    for (const id of list) addVariants(referenced, id)
  }
  for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
    const list = Array.isArray(registry[key]) ? registry[key] : []
    for (const id of list) addVariants(referenced, id)
  }
  try {
    const rawWs = await fs.readFile(path.join(home, 'storages', 'workspace.json'), 'utf8')
    const diskState = JSON.parse(rawWs)
    for (const list of [
      diskState?.archivedSessionIds,
      diskState?.pinnedSessionIds,
      diskState?.global?.archivedSessionIds,
      diskState?.global?.pinnedSessionIds,
    ]) {
      if (Array.isArray(list)) {
        for (const id of list) addVariants(referenced, id)
      }
    }
  } catch { /* 磁盘状态不可读时已由内存兜底 */ }

  const sessionsSvc = ctx.get('sessions')
  const isLiveOrOpen = (id) => sessionIdVariants(id).some(v => isSessionLive(ctx, v) || Boolean(sessionsSvc?.get?.(v)))

  const projCacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  let cached = null
  try {
    cached = new Set()
    for (const name of await fs.readdir(projCacheDir)) {
      if (!name.endsWith('.json')) continue
      addVariants(cached, name.slice(0, -5))
    }
  } catch { cached = null }
  if (cached === null) return []

  const sessionsRoot = path.join(home, 'sessions')
  let cwdDirs = []
  try {
    cwdDirs = await fs.readdir(sessionsRoot)
  } catch { return [] }

  const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const result = []
  for (const cwdEncoded of cwdDirs) {
    const cwdPath = path.join(sessionsRoot, cwdEncoded)
    let entries = []
    try {
      assertInsideDir(sessionsRoot, cwdPath)
      const st = await fs.lstat(cwdPath)
      if (st.isSymbolicLink() || !st.isDirectory()) continue
      entries = await fs.readdir(cwdPath)
    } catch { continue }

    for (const id of entries) {
      if (!isValidSessionId(id)) continue
      if (referenced.has(id) || referenced.has(bareSessionId(id))) continue
      if (cached.has(id) || cached.has(bareSessionId(id))) continue
      if (isLiveOrOpen(id)) continue

      const dirPath = path.join(cwdPath, id)
      let files = []
      let bytes = 0
      try {
        assertInsideDir(sessionsRoot, dirPath)
        const st = await fs.lstat(dirPath)
        if (st.isSymbolicLink() || !st.isDirectory()) continue
        files = await fs.readdir(dirPath)
        // 识别全部真实会话目录形态（session-* 前缀、裸 UUID、或内含 .jsonl/.zstd 会话日志），不漏裸 UUID！
        const looksLikeSession = id.startsWith('session-')
          || uuidLike.test(id)
          || files.some(f => /\.(jsonl|zstd)$/i.test(f))
        if (!looksLikeSession) continue
        for (const f of files) {
          try { bytes += (await fs.lstat(path.join(dirPath, f))).size } catch { /* 跳过 */ }
        }
      } catch { continue }

      result.push({ id, cwdEncoded, path: dirPath, bytes, files })
    }
  }
  return result
}

/**
 * 删除扫描到的孤立会话目录。
 *
 * 安全网：删之前重新扫一遍，只删这次仍然被判为孤立的 id（同 id 分布在多个工作区编码目录时一并删净）。
 * 这样即便调用方传了过期列表（扫完之后用户又恢复了会话），也不会误删。
 *
 * @returns {Promise<{removed:number, freedBytes:number, skipped:Array<{id,reason}>}>}
 */
export async function pruneOrphanSessionDirs(ctx, ids, options = {}) {
  const home = options.home || dshHome()
  const want = new Set((Array.isArray(ids) ? ids : []).filter(x => typeof x === 'string' && x))
  const skipped = []
  let removed = 0
  let freedBytes = 0

  const current = await findOrphanSessionDirs(ctx, { home })
  const byId = new Map()
  for (const item of current) {
    if (!byId.has(item.id)) byId.set(item.id, [])
    byId.get(item.id).push(item)
  }

  const sessionsRoot = path.join(home, 'sessions')
  for (const id of want) {
    if (!isValidSessionId(id)) {
      skipped.push({ id, reason: `非法 sessionId "${id}"，拒绝删除` })
      continue
    }
    const targets = byId.get(id)
    if (!targets || targets.length === 0) {
      skipped.push({ id, reason: '重新扫描后已不再是孤立会话（可能已被恢复或归档）' })
      continue
    }
    for (const target of targets) {
      try {
        assertInsideDir(sessionsRoot, target.path)
        await fs.rm(target.path, { recursive: true })
        removed++
        freedBytes += target.bytes
      } catch (e) {
        skipped.push({ id, reason: e instanceof Error ? e.message : String(e) })
      }
    }
  }
  return { removed, freedBytes, skipped }
}


/** ---------- HTTP 路由：client 端（设置页/侧栏）通过它调删除逻辑 ---------- */

export const ROUTE_PREFIX = '/session-cleaner'

function respondJson(response, status, body) {
  response.statusCode = status
  response.setHeader?.('content-type', 'application/json; charset=utf-8')
  response.setHeader?.('cache-control', 'no-store')
  response.setHeader?.('x-content-type-options', 'nosniff')
  if (status === 413) response.setHeader?.('connection', 'close')
  response.end(JSON.stringify(body))
}

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i
const LOOPBACK_ORIGIN_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const PLUGIN_REQUEST_HEADER = 'x-dsh-plugin-request'

function getHeader(req, name) {
  const headers = req?.headers
  if (!headers) return undefined
  if (typeof headers.get === 'function') {
    const v = headers.get(name)
    return v === null ? undefined : v
  }
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v.join(', ') : (v === undefined ? undefined : String(v))
    }
  }
  return undefined
}

function sanitizeClientError(err, fallback = '请求处理失败') {
  const status = routeErrorStatus(err)
  if (status >= 500) return fallback
  const text = err instanceof Error ? err.message : String(err || '')
  if (!text.trim()) return fallback
  if (/[a-zA-Z]:[\\/]|\\\\[^\s\\]+\\|\/(?:Users|home|var|etc|tmp|private|opt|root)\//.test(text)) {
    return fallback
  }
  return text
}

export function isLoopbackRequest(req) {
  const addr = req?.socket?.remoteAddress ?? req?.connection?.remoteAddress
  if (typeof addr !== 'string' || !LOOPBACK_ADDRS.has(addr)) {
    return false
  }
  const host = getHeader(req, 'host')
  if (host === undefined) return false
  const cleanHost = String(host).trim()
  if (!cleanHost || !LOOPBACK_HOST_RE.test(cleanHost)) return false
  const secFetchSite = getHeader(req, 'sec-fetch-site')
  if (secFetchSite !== undefined) {
    const site = String(secFetchSite).trim().toLowerCase()
    if (site !== 'same-origin' && site !== 'none') return false
  }
  const origin = getHeader(req, 'origin')
  if (origin !== undefined) {
    const cleanOrigin = String(origin).trim()
    if (!cleanOrigin) return false
    let parsed
    try {
      parsed = new URL(cleanOrigin)
    } catch {
      return false
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (!LOOPBACK_ORIGIN_HOSTS.has(parsed.hostname.toLowerCase())) return false
    if (host !== undefined && parsed.host.toLowerCase() !== String(host).trim().toLowerCase()) {
      return false
    }
  }
  return true
}

function requireLoopback(req, res) {
  if (isLoopbackRequest(req)) return true
  respondJson(res, 403, { ok: false, error: '仅允许本机回环访问' })
  return false
}

const MAX_JSON_BODY_BYTES = 1024 * 1024

function normalizeJsonObject(parsed) {
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
}

async function readJsonBody(request, maxBytes = MAX_JSON_BODY_BYTES) {
  const clRaw = getHeader(request, 'content-length')
  if (clRaw !== undefined) {
    const cl = Number.parseInt(String(clRaw).trim(), 10)
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw Object.assign(new Error('请求体过大'), { statusCode: 413 })
    }
  }
  if (request && typeof request.text === 'function') {
    const raw = await request.text()
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
      throw Object.assign(new Error('请求体过大'), { statusCode: 413 })
    }
    if (!raw.trim()) return {}
    try {
      return normalizeJsonObject(JSON.parse(raw))
    } catch {
      throw Object.assign(new Error('非法 JSON 请求体'), { statusCode: 400 })
    }
  }
  if (request && typeof request.json === 'function') {
    let parsed
    try {
      parsed = await request.json()
    } catch {
      throw Object.assign(new Error('非法 JSON 请求体'), { statusCode: 400 })
    }
    if (parsed !== null && parsed !== undefined && Buffer.byteLength(JSON.stringify(parsed), 'utf8') > maxBytes) {
      throw Object.assign(new Error('请求体过大'), { statusCode: 413 })
    }
    return normalizeJsonObject(parsed)
  }
  if (request && request.body && typeof request.body === 'object') {
    if (Buffer.byteLength(JSON.stringify(request.body), 'utf8') > maxBytes) {
      throw Object.assign(new Error('请求体过大'), { statusCode: 413 })
    }
    return normalizeJsonObject(request.body)
  }
  if (request && typeof request.on === 'function') {
    const raw = await new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      let oversized = false
      request.on('data', (chunk) => {
        if (oversized) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.length
        if (total > maxBytes) {
          oversized = true
          request.pause?.()
          reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }))
          return
        }
        chunks.push(buf)
      })
      request.on('end', () => {
        if (!oversized) resolve(Buffer.concat(chunks).toString('utf8'))
      })
      request.on('error', (err) => {
        if (!oversized) reject(err)
      })
    })
    if (!raw.trim()) return {}
    try {
      return normalizeJsonObject(JSON.parse(raw))
    } catch {
      throw Object.assign(new Error('非法 JSON 请求体'), { statusCode: 400 })
    }
  }
  if (!request || typeof request[Symbol.asyncIterator] !== 'function') return {}
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw Object.assign(new Error('请求体过大'), { statusCode: 413 })
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw.trim()) return {}
  try {
    return normalizeJsonObject(JSON.parse(raw))
  } catch {
    throw Object.assign(new Error('非法 JSON 请求体'), { statusCode: 400 })
  }
}

function requirePost(req, res) {
  const method = String(req?.method || 'GET').toUpperCase()
  if (method !== 'POST') {
    respondJson(res, 405, { ok: false, error: '只接受 POST 请求' })
    return false
  }
  const ct = getHeader(req, 'content-type')
  if (typeof ct !== 'string' || !/^application\/json(?:\s*;|$)/i.test(ct.trim())) {
    respondJson(res, 403, { ok: false, error: '写操作必须携带 application/json 内容类型' })
    return false
  }
  const marker = getHeader(req, PLUGIN_REQUEST_HEADER)
  if (String(marker || '').trim() !== '1') {
    respondJson(res, 403, { ok: false, error: '缺少插件请求校验头' })
    return false
  }
  return true
}

function routeErrorStatus(err) {
  return Number.isInteger(err?.statusCode) ? err.statusCode : 500
}

function registerRoutes(ctx) {
  ctx.inject?.(['webServer'], (webCtx) => {
    webCtx.effect(
      () => {
        const un = [
          webCtx.webServer.register({
            kind: 'exact', path: `${ROUTE_PREFIX}/list`,
            handler: async (req, res) => {
              if (!requireLoopback(req, res)) return
              try { respondJson(res, 200, { ok: true, items: await listAll(ctx) }) }
              catch (e) { respondJson(res, routeErrorStatus(e), { ok: false, error: sanitizeClientError(e, '读取会话列表失败') }) }
            },
          }),
          webCtx.webServer.register({
            kind: 'exact', path: `${ROUTE_PREFIX}/delete`,
            handler: async (req, res) => {
              if (!requireLoopback(req, res)) return
              if (!requirePost(req, res)) return
              try {
                const body = await readJsonBody(req)
                if (typeof body.sessionId !== 'string' || !body.sessionId) {
                  respondJson(res, 400, { ok: false, error: 'missing sessionId' }); return
                }
                if (!isValidSessionId(body.sessionId)) {
                  respondJson(res, 400, { ok: false, deleted: false, error: `非法 sessionId: ${body.sessionId}` }); return
                }
                const force = body.force === true
                const result = await deleteArchived(ctx, body.sessionId, { force })
                if (!result.deleted) {
                  respondJson(res, 409, { ok: false, error: result.reason || '删除失败', ...result }); return
                }
                respondJson(res, 200, { ok: true, ...result })
              } catch (e) { respondJson(res, routeErrorStatus(e), { ok: false, error: sanitizeClientError(e, '删除会话失败') }) }
            },
          }),
          webCtx.webServer.register({
            kind: 'exact', path: `${ROUTE_PREFIX}/delete-all`,
            handler: async (req, res) => {
              if (!requireLoopback(req, res)) return
              if (!requirePost(req, res)) return
              try {
                const body = await readJsonBody(req)
                const scope = body?.scope ?? 'all'
                if (scope !== 'all' && scope !== 'archived' && scope !== 'workspace') {
                  respondJson(res, 400, { ok: false, error: `非法 scope: ${String(scope)}` }); return
                }
                const allItems = await listAll(ctx)
                const targets = (scope === 'archived'
                  ? allItems.filter(i => i.archived === true)
                  : scope === 'workspace'
                    ? allItems.filter(i => i.archived !== true)
                    : allItems
                ).filter(i => i.live !== true)
                const targetIds = targets.map(i => i.id)
                const result = await deleteArchivedBatch(ctx, targetIds)
                const failedSet = new Set((result.failed || []).map(f => f.id))
                const deletedIds = targetIds.filter(id => !failedSet.has(id))
                respondJson(res, 200, { ok: true, scope, deletedIds, ...result })
              } catch (e) { respondJson(res, routeErrorStatus(e), { ok: false, error: sanitizeClientError(e, '批量清空失败') }) }
            },
          }),
          webCtx.webServer.register({
            kind: 'exact', path: `${ROUTE_PREFIX}/delete-selected`,
            handler: async (req, res) => {
              if (!requireLoopback(req, res)) return
              if (!requirePost(req, res)) return
              try {
                const body = await readJsonBody(req)
                const ids = Array.isArray(body.sessionIds) ? body.sessionIds : null
                if (!ids || ids.length === 0) {
                  respondJson(res, 400, { ok: false, error: 'missing sessionIds' }); return
                }
                if (ids.some(id => !isValidSessionId(id))) {
                  respondJson(res, 400, { ok: false, error: '包含非法 sessionId，已拒绝请求' }); return
                }
                const result = await deleteSelected(ctx, ids)
                const failedSet = new Set((result.failed || []).map(f => f.id))
                const deletedIds = ids.filter(id => !failedSet.has(id))
                respondJson(res, 200, { ok: true, deletedIds, ...result })
              } catch (e) { respondJson(res, routeErrorStatus(e), { ok: false, error: sanitizeClientError(e, '批量删除选中项失败') }) }
            },
          }),
          // 只读自省：默认关闭，仅在显式开启调试环境变量 DSH_SESSION_CLEANER_DEBUG=1 时开放。
          webCtx.webServer.register({
            kind: 'exact', path: `${ROUTE_PREFIX}/introspect`,
            handler: async (req, res) => {
              if (!requireLoopback(req, res)) return
              if (process.env.DSH_SESSION_CLEANER_DEBUG !== '1') {
                respondJson(res, 404, { ok: false, error: 'introspect 调试接口默认关闭' })
                return
              }
              try {
                const registry = ctx.get('workspaceRegistry')
                if (!registry) { respondJson(res, 200, { ok: false, reason: 'workspaceRegistry 不可用' }); return }
                const methodNames = new Set()
                for (let proto = registry; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
                  for (const name of Object.getOwnPropertyNames(proto)) {
                    if (typeof registry[name] === 'function') methodNames.add(name)
                  }
                }
                let stateShape = null
                if (typeof registry.requireState === 'function') {
                  try {
                    const state = registry.requireState()
                    stateShape = state && typeof state === 'object'
                      ? {
                        topKeys: Object.keys(state),
                        hasFlatArchived: Array.isArray(state.archivedSessionIds),
                        hasGlobal: Boolean(state.global && typeof state.global === 'object'),
                        globalKeys: state.global && typeof state.global === 'object' ? Object.keys(state.global) : [],
                        tableKeys: state.tables && typeof state.tables === 'object' ? Object.keys(state.tables) : [],
                      }
                      : null
                  } catch { stateShape = { error: '读取状态结构失败' } }
                }
                const workspaces = typeof registry.list === 'function' ? registry.list() : []
                respondJson(res, 200, {
                  ok: true,
                  methods: [...methodNames].sort(),
                  canWrite: typeof registry.enqueueOperation === 'function'
                    && typeof registry.requireState === 'function'
                    && typeof registry.setState === 'function',
                  archivedCount: Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds.length : null,
                  pinnedCount: Array.isArray(registry.pinnedSessionIds) ? registry.pinnedSessionIds.length : null,
                  stateShape,
                  workspaceCount: workspaces.length,
                  workspaceSample: workspaces.slice(0, 3).map(w => ({
                    id: w.id,
                    hasPath: typeof w.path === 'string',
                    sessionCount: Array.isArray(w.sessionIds) ? w.sessionIds.length : null,
                    methods: ['attachSession', 'detachSession', 'archiveSession'].filter(m => typeof w[m] === 'function'),
                  })),
                })
              } catch (e) { respondJson(res, routeErrorStatus(e), { ok: false, error: sanitizeClientError(e, '自省查询失败') }) }
            },
          }),
          webCtx.webServer.register({
            kind: 'exact', path: `${ROUTE_PREFIX}/orphans`,
            handler: async (req, res) => {
              if (!requireLoopback(req, res)) return
              try {
                respondJson(res, 200, { ok: true, items: await findOrphanSessions(ctx) })
              } catch (e) { respondJson(res, routeErrorStatus(e), { ok: false, error: sanitizeClientError(e, '扫描孤儿引用失败') }) }
            },
          }),
          webCtx.webServer.register({
            kind: 'exact', path: `${ROUTE_PREFIX}/orphans/clean`,
            handler: async (req, res) => {
              if (!requireLoopback(req, res)) return
              if (!requirePost(req, res)) return
              try {
                const items = await findOrphanSessions(ctx)
                const ids = items.map(item => item.id)
                if (ids.length === 0) {
                  respondJson(res, 200, { ok: true, pruned: 0, removed: 0 }); return
                }
                const result = await pruneRegistryState(ctx, ids)
                // 关键一步：清掉投影缓存，否则 DSH 重启会按缓存把会话重建出来。
                // 只清 registry 摘除后的 id，且函数内部会再确认一次「真的没有会话目录」。
                let purge = { purged: 0, removed: [] }
                try { purge = await purgeOrphanProjections(dshHome(), ids) } catch { /* 不影响摘除已生效 */ }
                respondJson(res, 200, { ok: true, ...result, ...purge, removed: ids.length, ids })
              } catch (e) { respondJson(res, routeErrorStatus(e), { ok: false, error: sanitizeClientError(e, '清理孤儿引用失败') }) }
            },
          }),
          webCtx.webServer.register({
            kind: 'exact', path: `${ROUTE_PREFIX}/orphan-dirs`,
            handler: async (req, res) => {
              if (!requireLoopback(req, res)) return
              try {
                const items = await findOrphanSessionDirs(ctx)
                const totalBytes = items.reduce((a, x) => a + x.bytes, 0)
                respondJson(res, 200, {
                  ok: true,
                  count: items.length,
                  totalBytes,
                  items: items.map(x => ({
                    id: x.id, cwdEncoded: x.cwdEncoded, bytes: x.bytes, files: x.files.length,
                  })),
                })
              } catch (e) { respondJson(res, routeErrorStatus(e), { ok: false, error: sanitizeClientError(e, '扫描孤儿目录失败') }) }
            },
          }),
          webCtx.webServer.register({
            kind: 'exact', path: `${ROUTE_PREFIX}/orphan-dirs/clean`,
            handler: async (req, res) => {
              if (!requireLoopback(req, res)) return
              if (!requirePost(req, res)) return
              try {
                const body = await readJsonBody(req)
                const ids = Array.isArray(body?.sessionIds) ? body.sessionIds : null
                if (!ids || ids.length === 0) {
                  respondJson(res, 400, { ok: false, error: 'missing sessionIds' }); return
                }
                if (ids.some(id => !isValidSessionId(id))) {
                  respondJson(res, 400, { ok: false, error: '包含非法 sessionId，已拒绝请求' }); return
                }
                const result = await pruneOrphanSessionDirs(ctx, ids)
                respondJson(res, 200, { ok: true, ...result })
              } catch (e) { respondJson(res, routeErrorStatus(e), { ok: false, error: sanitizeClientError(e, '清理孤儿目录失败') }) }
            },
          }),
        ]
        return () => un.forEach(u => u?.())
      },
      'session-cleaner: HTTP routes',
    )
  })
}

/** 插件入口：注册 slash command 和 HTTP 路由 */
export function apply(ctx) {
  registerRoutes(ctx)

  // 启动时自动清一次孤儿投影缓存。
  //
  // 为什么必须是「自动」：
  //   投影缓存 storages/session_projcache/sessions/<id>.json 是侧栏的
  //   **复活种子** —— 官方启动时会照它把会话重建出来。删会话时若只删了
  //   sessions/ 下的实体、没删这份缓存，重启后对话就自己回到侧栏。
  //
  //   真机 2026-11-22 实测：42 份缓存 vs 33 个真实会话，多出 9 份孤儿，
  //   而这 9 条在 archivedSessionIds 和所有 workspace.sessionIds 里都
  //   **已经不存在**了 —— 只剩缓存文件这一处还在。用户看到的就是
  //   「我在设置里删了对话，它又出现在工作区侧栏」。
  //
  //   原实现只在 /orphans/clean 这条路由里清，必须用户手点「清理幽灵行」。
  //   备份目录 projcache-orphan-backup 一直是空的，证明它一次都没被执行过。
  //   「要用户记得点一下才干净」等于从来没干净过，所以改成启动即清。
  //
  // 安全性：只清「确认没有对应会话目录」的，且先备份到
  //   storages/projcache-orphan-backup/，误判也能捞回来。
  //   任何异常都吞掉 —— 清理失败不该拦住插件加载。
  ctx.effect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const home = dshHome()
        const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
        let names = []
        try { names = await fs.readdir(dir) } catch { return }
        const ids = []
        const registry = ctx.get?.('workspaceRegistry')
        const protectedIds = new Set()
        if (registry) {
          const workspaces = typeof registry.list === 'function' ? registry.list() : []
          for (const ws of workspaces) {
            for (const sid of Array.isArray(ws?.sessionIds) ? ws.sessionIds : []) {
              for (const v of sessionIdVariants(sid)) protectedIds.add(v)
            }
          }
          for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
            for (const sid of Array.isArray(registry[key]) ? registry[key] : []) {
              for (const v of sessionIdVariants(sid)) protectedIds.add(v)
            }
          }
        }
        for (const name of names) {
          if (!name.endsWith('.json')) continue
          const id = name.slice(0, -'.json'.length)
          // P1 安全阀：启动清理跳过正在运行/常驻内存的活会话与仍被工作区/归档引用的会话，避免误删。
          const sessionsSvc = ctx.get?.('sessions')
          if (isSessionLive(ctx, id) || isSessionLive(ctx, bareSessionId(id))) continue
          if (sessionsSvc?.get?.(id) !== undefined || sessionsSvc?.get?.(bareSessionId(id)) !== undefined) continue
          if (protectedIds.has(id) || protectedIds.has(bareSessionId(id))) continue
          ids.push(id)
        }
        if (ids.length === 0) return
        if (cancelled) return
        const result = await purgeOrphanProjections(home, ids)
        if (Array.isArray(result?.removed) && result.removed.length > 0) {
          ctx.logger?.info?.(
            'session-cleaner: 启动清理 ' + result.removed.length + ' 个孤儿投影缓存（侧栏幽灵行的复活种子）',
          )
        }
      } catch { /* 启动清理失败不影响插件可用 */ }
    })()
    return () => { cancelled = true }
  })
  // /session-cleaner 命令：列出/删除已归档会话
  // handler 签名对照 shell-watch：({ agent, rawInput })，返回 { kind, text }
  if (ctx.commands) {
    ctx.effect(() =>
      ctx.commands.register({
        name: 'session-cleaner',
        description: '管理已归档与历史会话：列出、删除、多选删除、清理侧栏幽灵行',
        input: { hint: '<list|delete <id>|delete-all|delete-these <id...>|orphans [clean]>' },
        async handler({ rawInput }) {
          const args = String(rawInput ?? '').trim().split(/\s+/)
          const [action, ...rest] = args
          if (!action || action === 'list') {
            const list = (await listAll(ctx)).filter(item => item.archived === true)
            if (list.length === 0) return { kind: 'success', text: '没有已归档的会话。' }
            const lines = [`已归档会话（共 ${list.length} 个）：`]
            for (const item of list) {
              const status = item.fileExists ? '文件存在' : '文件已删'
              const loc = item.cwd ? `工作区: ${item.workspaceTitle}（${item.cwd}）` : '原工作区未知'
              lines.push(`  ${item.title || '（无标题）'} — ${item.id} — ${status}，${loc}`)
            }
            return { kind: 'success', text: lines.join('\n') }
          }
          if (action === 'delete' && rest.length > 0) {
            const id = rest[0]
            const result = await deleteArchived(ctx, id)
            if (!result.deleted) return { kind: 'error', text: `删除失败：${result.reason}` }
            return {
              kind: 'success',
              text: `已删除会话 "${id}"（文件${result.fileRemoved ? '已删' : '未动'}，归档标记已清，侧栏归属已摘 ${result.pruned ?? 0} 处）`,
            }
          }
          if (action === 'delete-all') {
            const list = (await listAll(ctx)).filter(item => item.archived === true)
            const ids = list.map(item => item.id)
            if (ids.length === 0) return { kind: 'success', text: '没有已归档的会话。' }
            const result = await deleteArchivedBatch(ctx, ids)
            const lines = [`批量删除完成：${result.deleted} 个已删`]
            if (result.failed.length > 0) {
              lines.push(`失败 ${result.failed.length} 个：`)
              for (const f of result.failed) lines.push(`  ${f.id} — ${f.reason}`)
            }
            return { kind: 'success', text: lines.join('\n') }
          }
          if (action === 'delete-these' && rest.length > 0) {
            const result = await deleteSelected(ctx, rest)
            const lines = [`选定删除完成：${result.deleted} 个已删`]
            if (result.failed.length > 0) {
              lines.push(`失败 ${result.failed.length} 个：`)
              for (const f of result.failed) lines.push(`  ${f.id} — ${f.reason}`)
            }
            return { kind: 'success', text: lines.join('\n') }
          }
          if (action === 'orphans') {
            const items = await findOrphanSessions(ctx)
            if (items.length === 0) return { kind: 'success', text: '没有孤儿会话行（侧栏里没有指向已删文件的会话）。' }
            if (rest[0] === 'clean') {
              const ids = items.map(item => item.id)
              const result = await pruneRegistryState(ctx, ids)
              // P1 同步清理复活投影缓存，与设置页 /orphans/clean 保持一致。
              let purge = { purged: 0 }
              try { purge = await purgeOrphanProjections(dshHome(), ids) } catch { /* 忽略 */ }
              return {
                kind: 'success',
                // 必须把磁盘数量与缓存数也报出来：只报内存的 pruned，用户看不出重启后会不会再现。
                text: `已清理 ${result.pruned} 处内存引用、${result.diskPruned ?? 0} 处磁盘引用、${purge.purged ?? 0} 份复活缓存（共 ${items.length} 个 id）。\n${items.map(i => `  ${i.id}（${i.workspaceTitle ?? '未知工作区'}）`).join('\n')}`,
              }
            }
            return {
              kind: 'success',
              text: [`发现 ${items.length} 个孤儿会话行（文件已不在，但仍留在侧栏）：`]
                .concat(items.map(i => `  ${i.id} — 工作区: ${i.workspaceTitle ?? '未知'}（${i.workspacePath ?? '?'}）`))
                .concat(['要清理请执行：/session-cleaner orphans clean'])
                .join('\n'),
            }
          }
          return { kind: 'error', text: '用法：/session-cleaner <list|delete <id>|delete-these <id...>|delete-all|orphans [clean]>' }
        },
      }),
    )
  }
}

export default { name, inject, apply }
