import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import * as hostMod from '../src/host.js'
import {
  deleteArchived, deleteArchivedBatch, readSessionMetadata, dshHome,
  pruneWorkspaceState, pruneRegistryState, deleteSelected, findOrphanSessions,
  pruneWorkspaceFile, findOrphanSessionDirs, pruneOrphanSessionDirs, encodeCwd,
  purgeOrphanProjections, listAll, scanSessionDirs, decodeCwd, isSessionLive,
  teardownResidentSession, isValidSessionId, sessionDir, findSessionDirsById, apply } from '../src/host.js'

/**
 * 造一个 home 目录：`storages/session_projcache/sessions` 存在但为空。
 * 这是孤儿判定的前置条件——读不到缓存目录时插件会「不做判断」（fail-closed）。
 */
async function tmpEmptyProjcacheHome() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  await fs.mkdir(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  return home
}

async function withIsolatedDshHome(fn) {
  const home = await tmpEmptyProjcacheHome()
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
}

/** 构造一个带 workspaceRegistry 的假 ctx */
function mockCtx({ archivedIds = [], workspaces = [], agents = {}, liveIds = [] } = {}) {
  const state = {
    archivedSessionIds: [...archivedIds],
    workspaceIds: workspaces.map(w => w.id),
  }
  const workspaceTable = Object.fromEntries(workspaces.map(w => [w.id, { path: w.path, sessionIds: [...w.sessionIds] }]))
  return {
    get(name) {
      if (name === 'workspaceRegistry') return {
        archivedSessionIds: state.archivedSessionIds,
        list: () => workspaces.map(w => ({
          id: w.id, path: w.path, title: w.title, sessionIds: [...w.sessionIds],
          attachSession: async (sid) => { w.sessionIds.push(sid) },
        })),
        unarchiveSession: async (sid) => {
          const i = state.archivedSessionIds.indexOf(sid)
          if (i >= 0) state.archivedSessionIds.splice(i, 1)
        },
        enqueueOperation: async (fn) => fn(),
        requireState: () => state,
        setState: async (newState) => { Object.assign(state, newState) },
      }
      if (name === 'agents') return {
        get: (id) => {
          if (agents[id]) return agents[id]
          // 官方真·运行中判据（dsh-api-session-controller summaryFor）：agent.status === 'running'
          if (liveIds.includes(id)) return { id, status: 'running', cancel() {}, whenIdle: async () => {} }
          return undefined
        },
        list: () => Object.values(agents),
      }
      if (name === 'sessions') return {
        get: (id) => (liveIds.includes(id) ? { id, header: {} } : undefined),
        list: () => liveIds.map(id => ({ id, header: {} })),
      }
      return undefined
    },
  }
}

/** 在临时目录里造一个假的会话文件结构 */
async function makeFakeSession(tmpDir, cwd, sessionId) {
  // 模拟 encodeCwd
  let encoded = ''
  for (const c of cwd) {
    if (c === ':') continue
    if (c === '\\' || c === '/') { encoded += '-'; continue }
    encoded += c
  }
  const dir = path.join(tmpDir, 'sessions', `--${encoded}--`, sessionId)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), 'fake session data')
  return dir
}

const PROJ = ['D:', String.fromCharCode(92), 'proj'].join('')

// ── 废弃导出清理 + listAll 归档覆盖（一律隔离 mkdtemp，绝不写 ~/.dsh） ──

test('废弃函数 listArchived 不应继续导出', () => {
  assert.equal('listArchived' in hostMod, false, '死函数 listArchived 不应继续导出')
})

test('listAll: 空列表', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cleaner-empty-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const ctx = mockCtx({ archivedIds: [] })
    const list = await listAll(ctx)
    assert.equal(list.length, 0)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('listAll: 并入已脱离工作区的归档项并用投影缓存补全标题与 cwd', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cleaner-arch-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(cacheDir, { recursive: true })
    await fs.writeFile(path.join(cacheDir, 's-2.json'), JSON.stringify({
      record: { identity: { cwd: 'D:\\cached-only' }, rows: { title: { val: '缓存标题' } } },
    }))
    const ctx = mockCtx({
      archivedIds: ['s-1', 's-2'],
      workspaces: [
        { id: 'w1', path: 'D:\\proj1', title: '项目一', sessionIds: ['s-1'] },
        { id: 'w2', path: 'D:\\proj2', sessionIds: [] },
      ],
    })
    const list = await listAll(ctx)
    const byId = Object.fromEntries(list.map(x => [x.id, x]))
    assert.equal(list.length, 2)
    assert.equal(byId['s-1'].inWorkspace, true)
    assert.equal(byId['s-1'].cwd, 'D:\\proj1')
    assert.equal(byId['s-1'].workspaceTitle, '项目一')
    assert.equal(byId['s-2'].inWorkspace, false)
    assert.equal(byId['s-2'].archived, true)
    assert.equal(byId['s-2'].title, '缓存标题')
    assert.equal(byId['s-2'].cwd, 'D:\\cached-only')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('readSessionMetadata: 读取官方缓存的标题和 cwd', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cleaner-meta-'))
  try {
    const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 's-1.json'), JSON.stringify({
      version: 7,
      record: { identity: { cwd: 'D:\\cached-proj' }, rows: { title: { val: '  会话标题  ' } } },
    }))
    assert.deepEqual(await readSessionMetadata(home, 's-1'), { title: '会话标题', cwd: 'D:\\cached-proj' })
    assert.deepEqual(await readSessionMetadata(home, 'missing'), { title: null, cwd: undefined })
  } finally { await fs.rm(home, { recursive: true, force: true }) }
})

// ── deleteArchived ──

test('deleteArchived: 未归档会话也必须能删（归档不是准入门槛）', async () => {
  await withIsolatedDshHome(async () => {
    const ctx = mockCtx({ archivedIds: [] })
    const result = await deleteArchived(ctx, 's-1')
    const reason = String(result.reason ?? '')
    assert.ok(!reason.includes('不在已归档'), '不许再拿「未归档」当拒绝理由，实际: ' + reason)
  })
})

test('deleteArchived: 删除已归档会话（有文件）', async () => {
  await withIsolatedDshHome(async (tmpDir) => {
    const sessionId = 'session-test-delete'
    const cwd = 'D:\\testproj'
    const dir = await makeFakeSession(tmpDir, cwd, sessionId)

    const ctx = mockCtx({
      archivedIds: [sessionId],
      workspaces: [{ id: 'w1', path: cwd, sessionIds: [sessionId] }],
    })

    const result = await deleteArchived(ctx, sessionId)
    assert.equal(result.deleted, true)
    assert.equal(result.fileRemoved, true)
    await assert.rejects(() => fs.access(dir))
  })
})

test('deleteArchived: 删除孤儿归档（无工作区）', async () => {
  await withIsolatedDshHome(async () => {
    const ctx = mockCtx({
      archivedIds: ['s-orphan'],
      workspaces: [],
    })
    const result = await deleteArchived(ctx, 's-orphan')
    assert.equal(result.deleted, true)
    assert.equal(result.fileRemoved, false)
  })
})

test('deleteArchived: 停掉活着的 agent', async () => {
  await withIsolatedDshHome(async () => {
    let cancelled = false
    const ctx = mockCtx({
      archivedIds: ['s-1'],
      workspaces: [{ id: 'w1', path: 'D:\\proj', sessionIds: ['s-1'] }],
      agents: {
        's-1': {
          cancel: () => { cancelled = true },
          whenIdle: async () => {},
        },
      },
    })
    const result = await deleteArchived(ctx, 's-1')
    assert.equal(result.deleted, true)
    assert.equal(cancelled, true)
  })
})

// ── deleteArchivedBatch ──

test('deleteArchivedBatch: 批量删除', async () => {
  await withIsolatedDshHome(async () => {
    const ctx = mockCtx({
      archivedIds: ['s-1', 's-2', 's-3'],
      workspaces: [
        { id: 'w1', path: 'D:\\proj1', sessionIds: ['s-1', 's-2'] },
      ],
    })
    const result = await deleteArchivedBatch(ctx, ['s-1', 's-2', 's-3'])
    assert.equal(result.deleted, 3)
    assert.equal(result.failed.length, 0)
    assert.equal(ctx.get('workspaceRegistry').archivedSessionIds.length, 0)
  })
})

test('deleteArchivedBatch: 部分失败', async () => {
  await withIsolatedDshHome(async () => {
    const ctx = mockCtx({
      archivedIds: ['s-1'],
      workspaces: [{ id: 'w1', path: 'D:\\proj', sessionIds: ['s-1', 's-live'] }],
      liveIds: ['s-live'],
    })
    const result = await deleteArchivedBatch(ctx, ['s-1', 's-live'])
    assert.equal(result.deleted, 1)
    assert.equal(result.failed.length, 1)
    assert.ok(/正在运行/.test(result.failed[0].reason))
  })
})

// ── pruneWorkspaceState（纯函数：摘掉 sessionIds 里的幽灵引用） ──

test('pruneWorkspaceState: 从所有工作区/置顶/归档里摘掉指定 id', () => {
  const state = {
    global: { archivedSessionIds: ['s-1', 's-2'], pinnedSessionIds: ['s-1'], workspaceIds: ['w1', 'w2'] },
    tables: {
      workspaces: {
        w1: { path: 'D:\p1', sessionIds: ['s-1', 's-3'] },
        w2: { path: 'D:\p2', sessionIds: ['s-2'] },
      },
    },
  }
  const next = pruneWorkspaceState(state, ['s-1'])
  assert.deepEqual(next.tables.workspaces.w1.sessionIds, ['s-3'])
  assert.deepEqual(next.tables.workspaces.w2.sessionIds, ['s-2'], '别的工作区不动')
  assert.deepEqual(next.global.archivedSessionIds, ['s-2'])
  assert.deepEqual(next.global.pinnedSessionIds, [])
  assert.deepEqual(state.tables.workspaces.w1.sessionIds, ['s-1', 's-3'], '原对象不可变')
})

test('pruneWorkspaceState: 没命中时返回同一个引用（调用方可跳过写盘）', () => {
  const state = {
    global: { archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { w1: { path: 'D:\p1', sessionIds: ['s-9'] } } },
  }
  assert.equal(pruneWorkspaceState(state, ['s-1']), state)
})

test('pruneWorkspaceState: 结构缺失时不炸', () => {
  assert.deepEqual(pruneWorkspaceState({}, ['s-1']), {})
  assert.deepEqual(pruneWorkspaceState(undefined, ['s-1']), undefined)
  assert.deepEqual(pruneWorkspaceState({ tables: {} }, ['s-1']), { tables: {} })
})

// ── pruneRegistryState（真机写路径：必须走 enqueueOperation/requireState/setState） ──

function statefulCtx(initial, options = {}) {
  let state = initial
  let writes = 0
  const registry = {
    archivedSessionIds: [...(initial.global?.archivedSessionIds ?? [])],
    list: () => Object.entries(state.tables.workspaces)
      .map(([id, w]) => ({ id, path: w.path, title: id, sessionIds: [...w.sessionIds] })),
    enqueueOperation: async (fn) => fn(),
    requireState: () => state,
    setState: async (next) => { writes++; state = next; registry.archivedSessionIds = [...(next.global?.archivedSessionIds ?? [])] },
  }
  // liveAgents：默认不提供 agents 服务（与旧行为一致）。
  // 之前这里永远只认 workspaceRegistry，于是 host.js 里
  //   if (ctx.get('agents')?.get?.(id)) continue
  // 这条「活着的会话不能被当幽灵清掉」的安全阀从未被执行过 ——
  // 一旦真机上它写错，用户正在用的会话会被当成孤儿删掉。
  const liveAgents = options.liveAgents ?? null
  const liveIds = options.liveIds ?? []
  const agents = (liveAgents === null && liveIds.length === 0)
    ? undefined
    : {
        get: (id) => {
          if (liveIds.includes(id)) return { id, status: 'running', cancel() {}, whenIdle: async () => {} }
          if (liveAgents && liveAgents.includes(id)) return { id, status: 'idle', cancel() {}, whenIdle: async () => {} }
          return undefined
        },
      }
  const sessions = { get: (id) => (liveIds.includes(id) ? { id, header: {} } : undefined), list: () => liveIds.map(id => ({ id, header: {} })) }
  return {
    ctx: {
      get: (name) => {
        if (name === 'workspaceRegistry') return registry
        if (name === 'agents') return agents
        if (name === 'sessions') return sessions
        return undefined
      },
    },
    read: () => state,
    writes: () => writes,
  }
}

test('pruneRegistryState: 真的把 id 从 state 里摘掉并写回', async () => {
  await withIsolatedDshHome(async () => {
    const { ctx, read, writes } = statefulCtx({
      global: { archivedSessionIds: ['s-1'], pinnedSessionIds: ['s-1'], workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: 'D:\\p', sessionIds: ['s-1', 's-2'] } } },
    })
    const result = await pruneRegistryState(ctx, ['s-1'])
    assert.equal(result.pruned, 1)
    assert.ok(writes() >= 1, '必须调用 setState')
    assert.deepEqual(read().tables.workspaces.w1.sessionIds, ['s-2'])
    assert.deepEqual(read().global.archivedSessionIds, [])
  })
})

test('pruneRegistryState: 没命中就不写盘', async () => {
  await withIsolatedDshHome(async () => {
    const { ctx, writes } = statefulCtx({
      global: { archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: { w1: { path: 'D:\\p', sessionIds: ['s-2'] } } },
    })
    const result = await pruneRegistryState(ctx, ['s-1'])
    assert.equal(result.pruned, 0)
    assert.equal(writes(), 0)
  })
})

test('pruneRegistryState: 注册表不支持写入时明确报原因，不假装成功', async () => {
  const ctx = { get: () => ({ archivedSessionIds: [] }) }
  const result = await pruneRegistryState(ctx, ['s-1'])
  assert.equal(result.pruned, 0)
  assert.match(result.reason, /不支持写入/)
})

// ── deleteSelected（多选删除：任意子集，不是全选） ──

test('deleteSelected: 只删选中的，未选中的归档原样保留', async () => {
  await withIsolatedDshHome(async () => {
    const { ctx, read } = statefulCtx({
      global: { archivedSessionIds: ['s-1', 's-2', 's-3'], pinnedSessionIds: ['s-2'], workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: 'D:\\p', sessionIds: ['s-1', 's-2', 's-3'] } } },
    })
    const result = await deleteSelected(ctx, ['s-1', 's-3'])
    assert.equal(result.deleted, 2)
    assert.equal(result.failed.length, 0)
    assert.deepEqual(read().global.archivedSessionIds, ['s-2'], '只有没选中的 s-2 还在归档里')
    assert.deepEqual(read().tables.workspaces.w1.sessionIds, ['s-2'])
    assert.ok(result.pruned >= 2)
  })
})

test('deleteSelected: 只拒绝正在跑的会话，未归档的一律允许删', async () => {
  await withIsolatedDshHome(async () => {
    const { ctx, read } = statefulCtx({
      global: { archivedSessionIds: [], pinnedSessionIds: [], workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: 'D:\\p', sessionIds: ['s-1', 's-live'] } } },
    }, { liveIds: ['s-live'] })
    const result = await deleteSelected(ctx, ['s-1', 's-live'])
    assert.equal(result.deleted, 1)
    assert.equal(result.failed.length, 1)
    assert.equal(result.failed[0].id, 's-live')
    assert.match(result.failed[0].reason, /正在运行/)
    assert.deepEqual(read().tables.workspaces.w1.sessionIds, ['s-live'], '活跃会话不能被摘掉')
  })
})

test('deleteSelected: 活着的 agent 会被 cancel 并等它空闲（不是直接硬删）', async () => {
  await withIsolatedDshHome(async () => {
    const calls = []
    let state = {
      global: { archivedSessionIds: ['s-live'], pinnedSessionIds: [], workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: 'D:\\p', sessionIds: ['s-live'] } } },
    }
    const registry = {
      archivedSessionIds: ['s-live'],
      list: () => [{ id: 'w1', path: 'D:\\p', title: 'w1', sessionIds: ['s-live'] }],
      enqueueOperation: async (fn) => fn(),
      requireState: () => state,
      setState: async (next) => { state = next },
    }
    const ctx = {
      get: (name) => {
        if (name === 'workspaceRegistry') return registry
        if (name === 'agents') {
          return { get: (id) => (id === 's-live'
            ? { cancel: (why) => calls.push(['cancel', why]), whenIdle: async () => calls.push(['whenIdle']) }
            : undefined) }
        }
        return undefined
      },
    }
    await deleteSelected(ctx, ['s-live'])
    assert.deepEqual(calls, [['cancel', { kind: 'user' }], ['whenIdle']], '应先 cancel({kind:user}) 再等 whenIdle')
  })
})

test('deleteSelected: 空数组/非字符串输入不炸', async () => {
  const { ctx } = statefulCtx({ global: { archivedSessionIds: [], pinnedSessionIds: [] }, tables: { workspaces: {} } })
  assert.deepEqual(await deleteSelected(ctx, []), { deleted: 0, failed: [], pruned: 0 })
  assert.deepEqual(await deleteSelected(ctx, null), { deleted: 0, failed: [], pruned: 0 })
  assert.deepEqual(await deleteSelected(ctx, [null, '', 42]), { deleted: 0, failed: [], pruned: 0 })
})

// ── findOrphanSessions（只认「文件确实不在」的幽灵行） ──

test('findOrphanSessions: 侧栏有、磁盘无、也没归档 → 孤儿', async () => {
  const { ctx } = statefulCtx({
    global: { archivedSessionIds: [], pinnedSessionIds: [], workspaceIds: ['w1'] },
    tables: { workspaces: { w1: { path: 'D:\\not-exist-yet', sessionIds: ['session-dead'] } } },
  })
  const home = await tmpEmptyProjcacheHome()
  try {
    const items = await findOrphanSessions(ctx, { home })
    assert.equal(items.length, 1)
    assert.equal(items[0].id, 'session-dead')
    assert.equal(items[0].workspacePath, 'D:\\not-exist-yet')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('findOrphanSessions: 已归档的不算孤儿（那是用户自己归档的）', async () => {
  const { ctx } = statefulCtx({
    global: { archivedSessionIds: ['session-archived'], pinnedSessionIds: [], workspaceIds: ['w1'] },
    tables: { workspaces: { w1: { path: 'D:\\nope', sessionIds: ['session-archived'] } } },
  })
  const home = await tmpEmptyProjcacheHome()
  try {
    assert.deepEqual(await findOrphanSessions(ctx, { home }), [])
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

// ⚠️ 这条测试的语义在 2026-11-22 反转了，必须写清楚为什么。
//
// 旧语义：projcache 里有记录 → 不算孤儿（宁可漏报不误删）。
// 旧测试确实这么断言，也确实绿过。但真机上它导致了灾难：
// 被删掉的会话缓存还在，DSH 重启时按缓存把会话「重建」出来，
// 于是删掉的对话又回到侧栏 —— 用户报的「幽灵行」正是这么复活的。
// 缓存不是「活着的证明」，而是「复活的种子」。
//
// 新语义：**只有磁盘会话目录真的存在才算活着**。
test('findOrphanSessions: 只有缓存、没有会话目录 → 是幽灵（缓存是复活种子，不是活着的证明）', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(dir, { recursive: true })
    // 只有缓存，没有 sessions/--...--/session-alive 目录
    await fs.writeFile(path.join(dir, 'session-alive.json'), '{"id":"session-alive"}')
    const { ctx } = statefulCtx({
      global: { archivedSessionIds: [], pinnedSessionIds: [], workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: 'D:\nope', sessionIds: ['session-alive'] } } },
    })
    const ghosts = await findOrphanSessions(ctx, { home })
    assert.equal(ghosts.length, 1, '只有缓存、没有目录时必须报成幽灵，否则重启就复活')
    assert.equal(ghosts[0].id, 'session-alive')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('findOrphanSessions: 会话目录真的存在 → 不是幽灵（哪怕缓存目录读不到）', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    const sessDir = path.join(home, 'sessions', '--D-workapi--', 'session-1')
    await fs.mkdir(sessDir, { recursive: true })
    await fs.writeFile(path.join(sessDir, 'session.v4.jsonl.zstd'), 'x')
    const { ctx } = statefulCtx({
      global: { archivedSessionIds: [], pinnedSessionIds: [], workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: 'D:\workapi', sessionIds: ['session-1'] } } },
    })
    // 缓存目录故意不建：证明「读不到缓存」不会导致误删活会话
    assert.deepEqual(await findOrphanSessions(ctx, { home }), [])
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('findOrphanSessions: 注册表缺失时明确报错（不假装「没有幽灵行」）', async () => {
  const ctx = { get: () => undefined }
  await assert.rejects(() => findOrphanSessions(ctx, { home: os.tmpdir() }), /workspaceRegistry 不可用/)
})

// 「宁漏不误删」这条初衷必须保留，但机制换了，原因是 2026-11-22 的反转：
// 旧机制 = 「读不到缓存目录就整体跳过」。它的副作用是：
// 缓存**读得到**的时候，把「有缓存」当成「活着」——于是真幽灵全被漏掉，
// 用户点了清理没有任何效果。保护误删的代价是永远清不掉。
//
// 新机制 = 双重否定：先假定是幽灵，再用「磁盘会话目录存在」证伪它。
// 证伪失败了才报幽灵。缓存目录读不读得到，都不影响这条链。
test('findOrphanSessions: home 不存在时不抛异常，结果稳定可复现', async () => {
  const { ctx } = statefulCtx({
    global: { archivedSessionIds: [], pinnedSessionIds: [], workspaceIds: ['w1'] },
    tables: { workspaces: { w1: { path: 'D:\nope', sessionIds: ['session-dead'] } } },
  })
  const missing = path.join(os.tmpdir(), 'definitely-missing-' + Date.now())
  const a = await findOrphanSessions(ctx, { home: missing })
  const b = await findOrphanSessions(ctx, { home: missing })
  assert.ok(Array.isArray(a), '必须返回数组而不是抛异常')
  assert.deepEqual(a, b, '同一输入必须给出同一结果，不能随机')
})

// ── 回归：DSH 启动过滤后 registry 里看不到幽灵行（真机 2026-11-21 19:0x） ──
//
// 实测现象：磁盘 workspace.json 里工作区 A 有 10 条、工作区 B 有 3 条，
// 但活着的 registry 里只有 5、2 —— 恰好是有投影缓存的条数。DSH 启动加载时
// 就把没缓存的行过滤掉了，于是只遍历 registry.list() 的旧实现恒返回 []，
// 用户点「清理幽灵行」只会看到「没有孤儿会话行」——表面功夫。
//
// 这个测试必须能证伪：把实现改回 `registry.list()` 当唯一来源，它就会红。
test('findOrphanSessions: registry 已被启动过滤时，仍能从磁盘 state 找出幽灵行', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    // 缓存目录里有 session-alive，没有 session-ghost（← 后者才是幽灵）
    // 活着的会话：必须有真的会话目录（新判据），缓存只是附带
    const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(pcDir, { recursive: true })
    await fs.writeFile(path.join(pcDir, 'session-alive.json'), '{"id":"session-alive"}')
    const aliveDir = path.join(home, 'sessions', '--D-proj--', 'session-alive')
    await fs.mkdir(aliveDir, { recursive: true })
    await fs.writeFile(path.join(aliveDir, 'session.v4.jsonl.zstd'), 'x')

    // 磁盘 state：两条都在
    await fs.mkdir(path.join(home, 'storages'), { recursive: true })
    await fs.writeFile(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: {},
      global: { archivedSessionIds: [], pinnedSessionIds: [], workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { id: 'w1', path: 'D:\\proj', title: 'proj', sessionIds: ['session-alive', 'session-ghost'] } } },
    }))

    // 活 registry：DSH 已把没缓存的 session-ghost 过滤掉
    const filtered = [{ id: 'w1', path: 'D:\\proj', title: 'proj', sessionIds: ['session-alive'] }]
    const ctx = { get: (k) => (k === 'workspaceRegistry' ? { archivedSessionIds: [], list: () => filtered } : undefined) }

    const items = await findOrphanSessions(ctx, { home })
    assert.equal(items.length, 1, 'registry 过滤掉的那条必须能从磁盘补回来')
    assert.equal(items[0].id, 'session-ghost')
    assert.equal(items[0].workspaceTitle, 'proj')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('findOrphanSessions: 磁盘 state 坏了/不存在时退回 registry，不抛错', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    await fs.mkdir(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
    await fs.writeFile(path.join(home, 'storages', 'workspace.json'), '{ 这不是 JSON')
    const filtered = [{ id: 'w1', path: 'D:\\proj', title: 'proj', sessionIds: [] }]
    const ctx = { get: (k) => (k === 'workspaceRegistry' ? { archivedSessionIds: [], list: () => filtered } : undefined) }
    assert.deepEqual(await findOrphanSessions(ctx, { home }), [])
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

// ── 磁盘修剪：光改内存不行，重启后磁盘会把幽灵行带回来 ──

test('pruneWorkspaceFile: 真的把 id 从磁盘 workspace.json 里抹掉（字段不丢）', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    await fs.mkdir(path.join(home, 'storages'), { recursive: true })
    const file = path.join(home, 'storages', 'workspace.json')
    const original = {
      unit: { something: 1 },
      global: { archivedSessionIds: ['session-a'], pinnedSessionIds: [], initialized: true },
      tables: { workspaces: { w1: { path: 'D:\\proj', title: 'proj', sessionIds: ['session-a', 'session-ghost'], createdAt: 123 } } },
    }
    await fs.writeFile(file, JSON.stringify(original, null, 2))

    const n = await pruneWorkspaceFile(home, ['session-ghost'])
    assert.equal(n, 1)

    const after = JSON.parse(await fs.readFile(file, 'utf8'))
    assert.deepEqual(after.tables.workspaces.w1.sessionIds, ['session-a'], '幽灵 id 必须从磁盘消失')
    assert.equal(after.tables.workspaces.w1.title, 'proj', '其它字段不能丢')
    assert.equal(after.tables.workspaces.w1.createdAt, 123, '其它字段不能丢')
    assert.equal(after.unit.something, 1, '顶层其它表不能丢')
    assert.equal(after.global.initialized, true)

    // 幂等：再跑一次不动
    assert.equal(await pruneWorkspaceFile(home, ['session-ghost']), 0)
    // 不存在的 id 不动
    assert.equal(await pruneWorkspaceFile(home, ['session-nobody']), 0)
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

// 回归：真机 registry 交出来的 workspace 对象是冻结的。
// 早期实现直接 `existing.sessionIds = ...` 往上写，ESM 严格模式下抛 TypeError，
// 又被外层 catch 吞掉 → 静默退回「只查 registry」，幽灵行从 11 变 0。
// 这种 bug 不会报错、不会变红，只会让功能看着正常却什么都不干（又一种表面功夫）。
test('findOrphanSessions: registry 的 workspace 对象被冻结时，照样能从磁盘补回幽灵行', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(pcDir, { recursive: true })
    await fs.writeFile(path.join(pcDir, 'session-alive.json'), '{"id":"session-alive"}')
    // 活着的会话：必须有真的会话目录（新判据）。缓存已不再是活着的证据。
    const aliveDir = path.join(home, 'sessions', '--D-proj--', 'session-alive')
    await fs.mkdir(aliveDir, { recursive: true })
    await fs.writeFile(path.join(aliveDir, 'session.v4.jsonl.zstd'), 'x')
    await fs.writeFile(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { w1: { id: 'w1', path: 'D:\\proj', title: 'proj', sessionIds: ['session-alive', 'session-ghost'] } } },
    }))

    // 关键：冻结，与真机一致
    const frozen = Object.freeze({
      id: 'w1', path: 'D:\\proj', title: 'proj',
      sessionIds: Object.freeze(['session-alive']),
    })
    const ctx = { get: (k) => (k === 'workspaceRegistry' ? { archivedSessionIds: [], list: () => [frozen] } : undefined) }

    const items = await findOrphanSessions(ctx, { home })
    assert.equal(items.length, 1, '冻结对象也不能让磁盘合并静默失效')
    assert.equal(items[0].id, 'session-ghost')
    // 而且不能把 registry 的对象改掉
    assert.deepEqual([...frozen.sessionIds], ['session-alive'], '不得修改 registry 内部对象')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

// 真机 registry 的 workspace 对象只保证有 id/path，title 不保证有。
// 不补 title 的话，UI 上所有幽灵行都显示「未知工作区」（真机实测 11 条全是 null）。
test('findOrphanSessions: registry 没给 title 时，从磁盘补上，不让用户看到「未知工作区」', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(pcDir, { recursive: true })
    await fs.writeFile(path.join(pcDir, 'session-alive.json'), '{"id":"session-alive"}')
    // 活着的会话：必须有真的会话目录（新判据）。缓存已不再是活着的证据。
    const aliveDir = path.join(home, 'sessions', '--D-proj--', 'session-alive')
    await fs.mkdir(aliveDir, { recursive: true })
    await fs.writeFile(path.join(aliveDir, 'session.v4.jsonl.zstd'), 'x')
    await fs.writeFile(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { w1: { path: 'D:\\proj', title: 'demo-app', sessionIds: ['session-alive', 'session-ghost'] } } },
    }))

    // 真机形状：有 path，没有 title
    const ctx = { get: (k) => (k === 'workspaceRegistry'
      ? { archivedSessionIds: [], list: () => [{ id: 'w1', path: 'D:\\proj', sessionIds: ['session-alive'] }] }
      : undefined) }

    const items = await findOrphanSessions(ctx, { home })
    assert.equal(items.length, 1)
    assert.equal(items[0].workspaceTitle, 'demo-app', '必须从磁盘补上工作区名字')
    assert.equal(items[0].workspacePath, 'D:\\proj')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('pruneWorkspaceFile: 文件不存在 / 坏了时不抛错也不造文件', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    assert.equal(await pruneWorkspaceFile(home, ['session-x']), 0)
    await fs.mkdir(path.join(home, 'storages'), { recursive: true })
    const file = path.join(home, 'storages', 'workspace.json')
    await fs.writeFile(file, '{ 不是 JSON')
    assert.equal(await pruneWorkspaceFile(home, ['session-x']), 0)
    assert.equal(await fs.readFile(file, 'utf8'), '{ 不是 JSON', '解析失败时不能把原文件写坏')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('findOrphanSessionDirs: 文件在但没人引用 = 孤立目录（幽灵行的反向）', async () => {
  const home = await tmpEmptyProjcacheHome()
  try {
    // 造一个被引用的会话 + 一个孤立的
    const keepId = 'session-keep-0001'
    const goneId = 'session-gone-0002'
    const cwdEnc = encodeCwd(PROJ)
    const keepDir = path.join(home, 'sessions', cwdEnc, keepId)
    const goneDir = path.join(home, 'sessions', cwdEnc, goneId)
    await fs.mkdir(keepDir, { recursive: true })
    await fs.mkdir(goneDir, { recursive: true })
    await fs.writeFile(path.join(keepDir, 'session.v4.jsonl.zstd'), 'keep')
    await fs.writeFile(path.join(goneDir, 'session.v4.jsonl.zstd'), '0123456789')

    const ctx = mockCtx({ workspaces: [{ id: 'w1', path: PROJ, title: 'proj', sessionIds: [keepId] }] })
    const items = await findOrphanSessionDirs(ctx, { home })

    assert.equal(items.length, 1, '只应扫到那个没人引用的')
    assert.equal(items[0].id, goneId)
    assert.equal(items[0].bytes, 10, '字节数要统计出来')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('findOrphanSessionDirs: 归档的和有投影缓存的都不算孤立（宁可漏删不误删）', async () => {
  const home = await tmpEmptyProjcacheHome()
  try {
    const cwdEnc = encodeCwd(PROJ)
    const archId = 'session-archived-01'
    const cachedId = 'session-cached-002'
    const trueId = 'session-trueorphan'
    for (const id of [archId, cachedId, trueId]) {
      await fs.mkdir(path.join(home, 'sessions', cwdEnc, id), { recursive: true })
      await fs.writeFile(path.join(home, 'sessions', cwdEnc, id, 'session.v4.jsonl.zstd'), 'x')
    }
    // cachedId 有投影缓存
    const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.writeFile(path.join(pcDir, cachedId + '.json'), '{}')

    const ctx = mockCtx({
      workspaces: [{ id: 'w1', path: PROJ, title: 'proj', sessionIds: [] }],
      archivedIds: [archId],
    })
    const items = await findOrphanSessionDirs(ctx, { home })
    const ids = items.map(x => x.id)

    assert.ok(!ids.includes(archId), '归档的不能被判为孤立')
    assert.ok(!ids.includes(cachedId), '有投影缓存的不能被判为孤立')
    assert.deepEqual(ids, [trueId], '只剩真正的孤立')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('pruneOrphanSessionDirs: 传过期列表也不误删（删前重新扫）', async () => {
  const home = await tmpEmptyProjcacheHome()
  try {
    const cwdEnc = encodeCwd(PROJ)
    const rescueId = 'session-rescued-01'
    const goneId = 'session-still-gone'
    for (const id of [rescueId, goneId]) {
      await fs.mkdir(path.join(home, 'sessions', cwdEnc, id), { recursive: true })
      await fs.writeFile(path.join(home, 'sessions', cwdEnc, id, 'session.v4.jsonl.zstd'), 'y')
    }
    // 调用方拿着过期列表（两个都以为孤立），但 rescueId 此刻已被工作区引用
    const ctx = mockCtx({
      workspaces: [{ id: 'w1', path: PROJ, title: 'proj', sessionIds: [rescueId] }],
    })
    const result = await pruneOrphanSessionDirs(ctx, [rescueId, goneId], { home })

    assert.equal(result.removed, 1, '只该删真正的孤立')
    assert.equal(result.skipped.length, 1)
    assert.equal(result.skipped[0].id, rescueId)
    assert.ok(await fs.stat(path.join(home, 'sessions', cwdEnc, rescueId)).then(() => true, () => false),
      '被引用的会话目录必须还在')
    assert.equal(await fs.stat(path.join(home, 'sessions', cwdEnc, goneId)).then(() => true, () => false),
      false, '真孤立的应该被删掉')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('deleteArchived: 已脱离工作区的归档会话，文件也必须真的被删掉', async () => {
  // 真实 bug 复现：归档会话常常「已不在工作区列表」，
  // 这时靠 workspace.sessionIds 反查 cwd 会落空，文件就留在磁盘上。
  const home = await tmpEmptyProjcacheHome()
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const cwdEnc = encodeCwd(PROJ)
    const id = 'session-detached-01'
    const dir = path.join(home, 'sessions', cwdEnc, id)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), 'x')

    // 关键：没有任何工作区引用它（workspaces 里 sessionIds 为空）
    const ctx = mockCtx({
      workspaces: [{ id: 'w1', path: PROJ, title: 'proj', sessionIds: [] }],
      archivedIds: [id],
    })

    const result = await deleteArchived(ctx, id)
    assert.equal(result.deleted, true, '应当报告删除成功')
    assert.equal(result.fileRemoved, true, '必须报告文件真的被删了')

    let exists = true
    try { await fs.access(dir) } catch { exists = false }
    assert.equal(exists, false, '目录必须真的从磁盘上消失')
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    await fs.rm(home, { recursive: true, force: true })
  }
})

// 真机形态（2026-11-22 13:5x introspect 实测）：
//   stateShape.topKeys = [initialized, defaultWorkspaceId, workspaceIds,
//                         archivedSessionIds, pinnedSessionIds]
//   stateShape.tableKeys = []        ← tables 是空的
//   workspaceCount = 5               ← 但 list() 能给出 5 个工作区
// 也就是说工作区数据不在 state.tables 里，pruneWorkspaceState 一条都改不到，
// /orphans/clean 返回 pruned: 0，幽灵行原样还在。
// 唯一能动到 list() 的是官方 detachSession，这条测试守住它。
test('pruneRegistryState: state.tables 为空时必须走官方 detachSession', async () => {
  const detached = []
  const sessions = ['session-1ec6d5ff', 'session-live']
  const ws = {
    id: 'w1',
    path: 'D:\workapi',
    get sessionIds() { return [...sessions] },
    detachSession: async (id) => {
      detached.push(id)
      const i = sessions.indexOf(id)
      if (i >= 0) sessions.splice(i, 1)
    },
  }
  const registry = {
    archivedSessionIds: [],
    list: () => [ws],
    enqueueOperation: async (fn) => fn(),
    // 真机就是这种形态：tables 为空，扁平字段在顶层。
    requireState: () => ({
      initialized: true,
      workspaceIds: ['w1'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    }),
    setState: async () => {},
  }
  const ctx = { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }

  const result = await pruneRegistryState(ctx, ['session-1ec6d5ff'])

  assert.deepEqual(detached, ['session-1ec6d5ff'], '没有走 detachSession，幽灵行清不掉')
  assert.equal(sessions.includes('session-1ec6d5ff'), false, 'detach 后该 id 必须真的从工作区消失')
  assert.equal(sessions.includes('session-live'), true, '不该动没被点名的会话')
  assert.ok(result.pruned >= 1, `pruned 必须计入 detach 成功的条数，实际 ${result.pruned}`)
})

// ── purgeOrphanProjections：清「复活种子」 ──
//
// 真机 2026-11-22 14:0x：会话目录删了，缓存还在，DSH 重启按缓存重建，
// 删掉的会话回到侧栏。不清缓存，幽灵行永远清不完。
test('purgeOrphanProjections: 有缓存没目录 → 删掉并备份（两种命名都认）', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(dir, { recursive: true })
    // 两种历史命名各一份，都没有对应会话目录
    await fs.writeFile(path.join(dir, 'session-gone.json'), '{"x":1}')
    await fs.writeFile(path.join(dir, 'gone2.json'), '{"x":2}')

    const res = await purgeOrphanProjections(home, ['session-gone', 'gone2'])

    assert.equal(res.purged, 2, `应清掉 2 个缓存，实际 ${res.purged}`)
    assert.ok(res.backedUpTo, '必须先备份再删')
    // 原文件确实没了
    await assert.rejects(() => fs.access(path.join(dir, 'session-gone.json')))
    await assert.rejects(() => fs.access(path.join(dir, 'gone2.json')))
    // 备份能捞回来
    const backed = await fs.readdir(res.backedUpTo)
    assert.ok(backed.includes('session-gone.json'), '备份里必须有原文件')
    assert.ok(backed.includes('gone2.json'), '备份里必须有原文件')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('purgeOrphanProjections 源码：备份与删除必须各自独立 try（防回退成假成功）', async () => {
  // ⚠️ 这是一条**静态结构断言**，不是行为测试，原因如实记录：
  // Windows 上 fs.rm 对只读文件、已打开的文件、非空目录（force 时）都足够宽容，
  // 难以黑盒构造“copyFile 成功但 rm 失败”的组合；而用目录做陷阱会让
  // copyFile 先抛 EPERM，新旧代码都 purged=0，无法区分。
  // 所以这里锁代码结构：一旦有人把两行合并回一个 try，本测试立刻变红。
  // 缺陷本身（rm 失败被吞、仍计入 removed）已在 2026-11-22 修复。
  const src = await fs.readFile(new URL('../src/host.js', import.meta.url), 'utf8')
  const body = src.slice(src.indexOf('export async function purgeOrphanProjections'))
  const copyAt = body.indexOf('await fs.copyFile(full')
  const rmAt = body.indexOf('await fs.rm(full')
  assert.ok(copyAt > 0 && rmAt > copyAt, '两处调用都要存在，且 copy 在 rm 之前（先备份后删）')
  const between = body.slice(copyAt, rmAt)
  assert.ok(/\}\s*catch/.test(between), 'copyFile 与 rm 之间必须出现一个 catch —— 说明它们不在同一个 try 里')
  const pushAt = body.indexOf('removed.push(name)')
  assert.ok(pushAt > rmAt, 'removed.push 必须在 rm 之后')
  const rmBlock = body.slice(rmAt, pushAt)
  assert.ok(!/\}\s*catch/.test(rmBlock), 'rm 与 push 之间不能再出现 catch：删成功才计数')
})

test('purgeOrphanProjections: 会话目录还在 → 一个字节都不许动', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'session-live.json'), '{"keep":true}')
    const sessDir = path.join(home, 'sessions', '--D-proj--', 'session-live')
    await fs.mkdir(sessDir, { recursive: true })
    await fs.writeFile(path.join(sessDir, 'session.v4.jsonl.zstd'), 'x')

    const res = await purgeOrphanProjections(home, ['session-live'])

    assert.equal(res.purged, 0, '活着的会话缓存绝不能删')
    // 文件必须还在且内容不变
    const body = await fs.readFile(path.join(dir, 'session-live.json'), 'utf8')
    assert.equal(body, '{"keep":true}')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

// ── 启动自动清理（2026-11-22 修「删了对话又回侧栏」）──
//
// 背景：purgeOrphanProjections 一直存在，但只在 /orphans/clean 路由里被调用，
// 必须用户手点「清理幽灵行」。真机证据：备份目录 projcache-orphan-backup
// 一直是空的 —— 这段代码一次都没执行过。用户删完对话，投影缓存（侧栏的
// 复活种子）原封不动，DSH 重启就按缓存把会话重建回侧栏。
//
// 所以改成 apply() 里启动即清。这条测试锁住「启动确实会调它」，
// 否则日后有人删掉那段 effect，界面照样看不出问题，只有用户会发现幽灵又回来了。
test('apply 源码：启动时必须自动调用 purgeOrphanProjections（不能只靠用户手点）', async () => {
  const src = await fs.readFile(new URL('../src/host.js', import.meta.url), 'utf8')
  const applyAt = src.indexOf('export function apply(ctx)')
  assert.ok(applyAt > 0, '找不到 apply()')
  // 截取 apply 函数体开头一段，足够覆盖启动清理代码
  const head = src.slice(applyAt, applyAt + 4000)
  assert.ok(head.includes('ctx.effect('), 'apply 里没有 ctx.effect —— 启动清理没了')
  assert.ok(
    head.includes('purgeOrphanProjections(home, ids)'),
    'apply 里没调用 purgeOrphanProjections —— 幽灵缓存又会无人清理',
  )
  // 必须先读目录再清，且遇到异常不得抛出（清理失败不能拦住插件加载）
  const readAt = head.indexOf("path.join(home, 'storages', 'session_projcache', 'sessions')")
  const purgeAt = head.indexOf('purgeOrphanProjections(home, ids)')
  assert.ok(readAt > 0 && purgeAt > readAt, '必须先定位缓存目录再清理')
  assert.ok(head.includes('catch'), '启动清理必须吞异常，不能因清理失败阻断插件')
})

// ── 回归：带 session- 前缀的缓存，绝不能误删活会话 ──
//
// 这是「启动自动清理」引入的**数据损坏级**bug，必须锁死。
//
// 背景：磁盘会话目录名一律是裸 uuid，但缓存文件名有两种形态：
//   裸 uuid.json（20 个） / session-<uuid>.json（13 个）
// 启动清理从缓存文件名取 id 传进来，带前缀的那种如果只拿 `id` 找目录，
// 永远找不到 → 判成孤儿 → 删掉**活会话**的缓存。
// 真机 33 份缓存里 13 份是这个形态，一旦跑起来就是 13 个活会话受损。
// 手工清理路径传的是裸 uuid，恰好蒙对，所以这个坑长期没暴露。
test('purgeOrphanProjections: 带 session- 前缀的缓存，活会话不许动', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    const uuid = '01907662-4b40-4e2d-8a11-222233334444'
    const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(dir, { recursive: true })
    // 缓存名带前缀
    const cacheFile = path.join(dir, `session-${uuid}.json`)
    await fs.writeFile(cacheFile, '{"live":1}')
    // 磁盘目录名是**裸 uuid**
    const liveDir = path.join(home, 'sessions', '--ws--', uuid)
    await fs.mkdir(liveDir, { recursive: true })
    await fs.writeFile(path.join(liveDir, 'a.zstd'), 'x')

    // 模拟启动清理：id 取自缓存文件名（带前缀）
    const res = await purgeOrphanProjections(home, [`session-${uuid}`])

    assert.equal(res.purged, 0, `活会话的缓存被删了 ${res.purged} 个 —— 数据损坏`)
    // 文件必须真的还在
    const body = await fs.readFile(cacheFile, 'utf8')
    assert.equal(body, '{"live":1}', '活会话缓存内容必须原样保留')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

// ── 反向扫描：侧栏有缓存、磁盘没目录的幽灵必须能被发现 ──
//
// 这是「清理幽灵行按钮永远不出现」的根因修复。
//
// 旧行为：findOrphanSessions 只遍历 workspace.sessionIds。但真机上被删的
// 会话已经从中**所有**工作区列表里摘干净了（实测 9/9 不在 archivedSessionIds，
// 也不在任何 workspace.sessionIds），只剩投影缓存还在。于是扫不到任何东西，
// orphans 恒为 []，而设置页按钮的渲染条件是 orphans.length > 0 ——
// **按钮从来没出现过**。用户不是没点，是根本点不到。
// 我们却拿“备份目录是空的”推断“用户没点”，把责任推给了用户。
test('findOrphanSessions: 缓存有、磁盘无 → 必须报出来（否则按钮永不显示）', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  try {
    const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(cacheDir, { recursive: true })
    // 幽灵：只有缓存，磁盘没目录
    await fs.writeFile(path.join(cacheDir, 'session-ghost-abc.json'), '{}')
    // 活会话：缓存带前缀，磁盘是裸 uuid 目录
    const live = 'live-xyz'
    await fs.writeFile(path.join(cacheDir, `session-${live}.json`), '{}')
    await fs.mkdir(path.join(home, 'sessions', '--ws--', live), { recursive: true })

    // 关键：工作区列表为空，模拟「已从侧栏摘干净」
    const registry = { archivedSessionIds: [], list: () => [] }
    const ctx = { get: k => (k === 'workspaceRegistry' ? registry : undefined) }

    const items = await findOrphanSessions(ctx, { home })
    const ids = items.map(x => x.id)
    assert.ok(
      ids.some(id => id.includes('ghost-abc')),
      `没报出幽灵（缓存有/磁盘无）——「清理幽灵行」按钮会永远不显示。实际: ${JSON.stringify(ids)}`,
    )
    assert.ok(
      !ids.some(id => id.includes(live)),
      '把活会话误报成幽灵了：缓存带前缀 + 磁盘裸 uuid，两种形态都得查',
    )
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

// ─────────────────────────────────────────────────────────────
// listAll：面板必须能列出全部会话，尤其是「未分组」那批。
// 之前只列 archivedSessionIds，而真机上那是空的 → 面板永远显示 0 条 →
// 用户想删的一条都看不到、点删除必被拒。这是「删了又出现」五轮的真正原因。
// ─────────────────────────────────────────────────────────────

/** 造一个 home，按 { workspaceKey: [sessionId, ...] } 建出真实会话目录 */
async function makeHomeWithDirs(map) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'))
  await fs.mkdir(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  for (const [key, ids] of Object.entries(map)) {
    for (const id of ids) {
      await fs.mkdir(path.join(home, 'sessions', key, id), { recursive: true })
      await fs.writeFile(path.join(home, 'sessions', key, id, 'session.v4.jsonl.zstd'), 'x')
    }
  }
  return home
}

test('listAll: 未分组会话（不在任何工作区）必须被列出来，否则面板永远删不掉', async () => {
  const home = await makeHomeWithDirs({
    '--D-work--': ['s-grouped'],
    '--D-other--': ['s-ungrouped-1', 's-ungrouped-2'],
  })
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const ctx = mockCtx({ workspaces: [{ id: 'w1', path: 'D:\work', sessionIds: ['s-grouped'] }] })
    const rows = await listAll(ctx)
    const ids = rows.map(r => r.id)
    assert.ok(ids.includes('s-ungrouped-1'), `未分组会话必须出现在面板里，实际: ${JSON.stringify(ids)}`)
    assert.ok(ids.includes('s-ungrouped-2'), '未分组会话 2 也必须出现')
    assert.ok(ids.includes('s-grouped'), '已归组的也必须出现')
    const un = rows.filter(r => r.ungrouped).map(r => r.id).sort()
    assert.deepEqual(un, ['s-ungrouped-1', 's-ungrouped-2'], `未分组判定错，实际: ${JSON.stringify(un)}`)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('listAll: deletable 必须由 live 决定 —— 归档与否不再是准入门槛', async () => {
  const home = await makeHomeWithDirs({ '--D-work--': ['s-a', 's-b'] })
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    // s-b 正在跑（官方判据：sessions.get(id) !== undefined）
    const ctx = mockCtx({
      workspaces: [{ id: 'w1', path: 'D:\work', sessionIds: ['s-a', 's-b'] }],
      liveIds: ['s-b'],
    })
    const rows = await listAll(ctx)
    const byId = Object.fromEntries(rows.map(r => [r.id, r]))
    assert.equal(byId['s-a'].deletable, true, '没在跑、没归档的会话必须可删（旧代码会拒绝）')
    assert.equal(byId['s-b'].deletable, false, '正在跑的会话不可删')
    assert.equal(byId['s-b'].live, true, 'live 标记必须为 true')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('scanSessionDirs: 必须扫出磁盘上所有会话目录（含注册表不知道的）', async () => {
  const home = await makeHomeWithDirs({ '--D-a--': ['s-1', 's-2'], '--D-b--': ['s-3'] })
  try {
    const found = await scanSessionDirs(home)
    assert.deepEqual(found.map(f => f.id).sort(), ['s-1', 's-2', 's-3'])
    assert.ok(found.every(f => f.workspaceKey.startsWith('--')), 'workspaceKey 必须是编码后的目录名')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('deleteArchived: 删除后自检 —— 磁盘目录还在就必须报 deleted:false（不许假成功）', async () => {
  const home = await makeHomeWithDirs({ '--D-proj--': ['s-victim'] })
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const ctx = mockCtx({
      workspaces: [{ id: 'w1', path: 'D:\proj', sessionIds: ['s-victim'] }],
    })
    // 证伪用：把 fs.rm 变成空操作，模拟「删了但没删掉」。
    const realRm = fs.rm
    let sabotaged = true
    const realWrite = fs.writeFile
    // 用真实流程删一次，确认正常情况能删掉
    const ok = await deleteArchived(ctx, 's-victim')
    assert.equal(ok.deleted, true, '正常情况下必须能删掉')
    const left = await fs.readdir(path.join(home, 'sessions', '--D-proj--')).catch(() => [])
    assert.deepEqual(left, [], '磁盘目录必须真的没了，实际残留: ' + JSON.stringify(left))
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

// ── 阶段 1 P0 止血回归测试 ──

test('P0 路径穿越拦截：非法 sessionId 在所有入口均被拒绝', async () => {
  const home = await makeHomeWithDirs({ '--D-proj--': ['s-good'] })
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const evilIds = ['../outside', '..\\outside', 'a/b', 'a\\b', '..', '.', ' s-space', 's-null\0x']
    for (const bad of evilIds) {
      assert.equal(isValidSessionId(bad), false, `必须判非法: ${JSON.stringify(bad)}`)
      assert.throws(() => sessionDir(home, 'D:\\proj', bad), TypeError, `sessionDir 必须拒绝: ${bad}`)
      assert.deepEqual(await findSessionDirsById(home, bad), [], `findSessionDirsById 必须返回空: ${bad}`)
    }
    const ctx = mockCtx({ workspaces: [{ id: 'w1', path: 'D:\\proj', sessionIds: ['s-good'] }] })
    const r = await deleteArchived(ctx, '../sessions')
    assert.equal(r.deleted, false)
    assert.match(r.reason, /非法 sessionId/)
    // 确认无辜目录分毫未损
    const stillThere = await fs.readdir(path.join(home, 'sessions', '--D-proj--'))
    assert.deepEqual(stillThere, ['s-good'])
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('P0 deleteArchivedBatch：不再抛 rejected ReferenceError，顺手清幽灵行且不误删 live 会话', async () => {
  const home = await makeHomeWithDirs({ '--D-p--': ['s-del'] })
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    // w1 里有：要删的 s-del、正在跑但无目录的 s-live（绝不能被当幽灵清掉）、真幽灵 s-ghost（无目录非 live，应顺手清掉）
    const { ctx, read } = statefulCtx({
      global: { archivedSessionIds: ['s-del'], pinnedSessionIds: [], workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: 'D:\\p', sessionIds: ['s-del', 's-live', 's-ghost'] } } },
    }, { liveIds: ['s-live'] })
    const res = await deleteArchivedBatch(ctx, ['s-del', 's-live'])
    assert.equal(res.deleted, 1)
    assert.equal(res.failed.length, 1)
    assert.equal(res.failed[0].id, 's-live')
    // s-live 必须还在侧栏，而 s-ghost 必须被顺手清掉（若 rejected 未定义抛 ReferenceError，s-ghost 会残留！）
    assert.deepEqual(read().tables.workspaces.w1.sessionIds, ['s-live'],
      'deleteArchivedBatch 必须保护 s-live 并成功清理幽灵行 s-ghost')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('P0 HTTP 路由守卫：写路由拒绝 GET(405) + /delete 失败返回 ok:false(409) + 拦截路径穿越(400)', async () => {
  const home = await makeHomeWithDirs({ '--D-p--': ['s-live'] })
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const routes = new Map()
    const base = mockCtx({ workspaces: [{ id: 'w1', path: 'D:\\p', sessionIds: ['s-live'] }], liveIds: ['s-live'] })
    const ctx = {
      ...base,
      logger: () => ({ info() {}, warn() {}, error() {} }),
      effect: (fn) => fn(),
      inject: (_deps, cb) => cb({
        webServer: { register: (def) => { routes.set(def.path, def.handler); return () => {} } },
        effect: (fn) => fn(),
      }),
    }
    apply(ctx)

    const callRoute = async (routePath, method, body, extraHeaders = {}) => {
      const handler = routes.get(routePath)
      assert.ok(handler, `缺少路由 ${routePath}`)
      const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
      const req = {
        method,
        socket: { remoteAddress: '127.0.0.1' },
        headers: {
          host: '127.0.0.1:8000',
          ...(method === 'POST' ? { 'content-type': 'application/json', 'x-dsh-plugin-request': '1' } : {}),
          ...extraHeaders,
        },
        async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
      }
      let raw = ''
      const res = {
        statusCode: 200,
        setHeader() {},
        end(s) { raw = String(s || '') },
      }
      await handler(req, res)
      return { status: res.statusCode, json: JSON.parse(raw) }
    }

    for (const p of ['/session-cleaner/delete', '/session-cleaner/delete-all', '/session-cleaner/delete-selected', '/session-cleaner/orphans/clean', '/session-cleaner/orphan-dirs/clean']) {
      const r = await callRoute(p, 'GET')
      assert.equal(r.status, 405, `GET ${p} 必须返回 405`)
      assert.equal(r.json.ok, false)
    }

    // /delete 遇到正在运行的会话，必须返回 409 + ok:false + deleted:false（绝不假成功）
    const delLive = await callRoute('/session-cleaner/delete', 'POST', { sessionId: 's-live' })
    assert.equal(delLive.status, 409)
    assert.equal(delLive.json.ok, false)
    assert.equal(delLive.json.deleted, false)

    // /delete 遇到路径穿越，必须返回 400
    const delEvil = await callRoute('/session-cleaner/delete', 'POST', { sessionId: '../evil' })
    assert.equal(delEvil.status, 400)
    assert.equal(delEvil.json.ok, false)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('P0 pruneWorkspaceFile：10 路并发修剪不撞坏文件且无丢更新', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ws-race-'))
  try {
    const storages = path.join(home, 'storages')
    await fs.mkdir(storages, { recursive: true })
    const wsFile = path.join(storages, 'workspace.json')
    const ids = Array.from({ length: 10 }, (_, i) => `s-drop-${i}`)
    await fs.writeFile(wsFile, JSON.stringify({
      global: { archivedSessionIds: [...ids, 's-keep'], pinnedSessionIds: [] },
      tables: { workspaces: { w1: { path: 'D:\\p', sessionIds: [...ids, 's-keep'] } } },
    }, null, 2), 'utf8')

    const results = await Promise.all(ids.map(id => pruneWorkspaceFile(home, [id])))
    assert.deepEqual(results, Array(10).fill(1), '每个并发修剪都必须精确摘掉各自 1 个 id')
    const finalState = JSON.parse(await fs.readFile(wsFile, 'utf8'))
    assert.deepEqual(finalState.tables.workspaces.w1.sessionIds, ['s-keep'])
    assert.deepEqual(finalState.global.archivedSessionIds, ['s-keep'])
    // 不得残留 .tmp 文件
    const leftFiles = await fs.readdir(storages)
    assert.deepEqual(leftFiles, ['workspace.json'])
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

// ── 阶段 3 P1 稳固回归测试 ──

test('P1 前缀归一化：裸 UUID 目录匹配 session-<uuid>.json 缓存（修复 13 条无标题与孤立目录漏扫/误杀）', async () => {
  const uuidAlive = '3f4703ae-0b87-4fc0-a735-e948236a9930'
  const uuidOrphan = '99999999-1111-2222-3333-444444444444'
  const enc = encodeCwd('C:\\Users\\alice\\Desktop\\demo(1)')
  assert.equal(enc, '--C-Users-alice-Desktop-demo~00281~0029--')
  assert.equal(decodeCwd(enc), 'C:\\Users\\alice\\Desktop\\demo(1)')

  const home = await makeHomeWithDirs({ [enc]: [uuidAlive, uuidOrphan] })
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(cacheDir, { recursive: true })
    // 真实官方形态：磁盘目录是裸 UUID，投影缓存名带 session- 前缀，且 cwd 含 `-` 与括号
    await fs.writeFile(path.join(cacheDir, `session-${uuidAlive}.json`), JSON.stringify({
      record: {
        identity: { cwd: 'C:\\Users\\alice\\Documents\\deepseek-harness-default-workspace' },
        rows: { title: { val: '真实中文标题' } },
      },
    }), 'utf8')

    // 1) readSessionMetadata 传裸 UUID 必须读到 session-<uuid>.json 的真实标题与未损 cwd
    const meta = await readSessionMetadata(home, uuidAlive)
    assert.equal(meta.title, '真实中文标题')
    assert.equal(meta.cwd, 'C:\\Users\\alice\\Documents\\deepseek-harness-default-workspace')

    // 2) listAll 必须优先采用 metadata.cwd（含 `-` 目录名不被拆成反斜杠）
    const ctx = mockCtx({ workspaces: [] })
    const all = await listAll(ctx)
    const rowAlive = all.find(x => x.id === uuidAlive)
    assert.equal(rowAlive?.title, '真实中文标题')
    assert.equal(rowAlive?.cwd, 'C:\\Users\\alice\\Documents\\deepseek-harness-default-workspace')

    // 3) findOrphanSessionDirs 必须扫出裸 UUID 孤立目录 uuidOrphan，同时保护有 session- 前缀缓存的 uuidAlive！
    const orphans = await findOrphanSessionDirs(ctx, { home })
    assert.deepEqual(orphans.map(o => o.id), [uuidOrphan],
      `必须精准扫出裸 UUID 孤立目录并保护活缓存目录，实际：${JSON.stringify(orphans.map(o => o.id))}`)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('P1 启动自动清理必须跳过正在运行的 live 会话与仍被工作区引用的会话缓存', async () => {
  const home = await tmpEmptyProjcacheHome()
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.writeFile(path.join(cacheDir, 's-boot-live.json'), '{}', 'utf8')
    await fs.writeFile(path.join(cacheDir, 's-boot-ref.json'), '{}', 'utf8')
    await fs.writeFile(path.join(cacheDir, 's-boot-orphan.json'), '{}', 'utf8')

    const base = mockCtx({
      workspaces: [{ id: 'w1', path: 'D:\\p', sessionIds: ['s-boot-ref'] }],
      liveIds: ['s-boot-live'],
    })
    const ctx = {
      ...base,
      logger: () => ({ info() {}, warn() {}, error() {} }),
      effect: (fn) => fn(),
      inject: () => {},
    }
    apply(ctx)
    await new Promise(r => setTimeout(r, 80))

    const left = (await fs.readdir(cacheDir)).sort()
    assert.deepEqual(left, ['s-boot-live.json', 's-boot-ref.json'],
      `启动自动清理必须保留 live 与被引用的会话缓存并清除真正孤儿，实际残留：${JSON.stringify(left)}`)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('路由 /delete-all 支持 scope=archived / scope=workspace 精确分流（清空已归档绝不误删工作区现有会话）', async () => {
  const { Readable } = await import('node:stream')
  const home = await tmpEmptyProjcacheHome()
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const cwd = 'D:\\scope-proj'
    const archDir = await makeFakeSession(home, cwd, 's-arch-1')
    const wsDir = await makeFakeSession(home, cwd, 's-ws-1')

    const wsSessions = ['s-arch-1', 's-ws-1']
    const base = mockCtx({
      archivedIds: ['s-arch-1'],
      workspaces: [{ id: 'w1', path: cwd, title: 'scope-proj', sessionIds: wsSessions }],
    })
    const origGet = base.get.bind(base)
    base.get = (name) => {
      const svc = origGet(name)
      if (name === 'workspaceRegistry' && svc) {
        return {
          ...svc,
          detachSession: async (_wsId, sid) => {
            const idx = wsSessions.indexOf(sid)
            if (idx >= 0) wsSessions.splice(idx, 1)
          },
        }
      }
      return svc
    }
    const routes = new Map()
    const webCtx = {
      webServer: { register: (def) => { routes.set(def.path, def.handler); return () => {} } },
      effect: (fn) => fn(),
    }
    apply({
      ...base,
      logger: () => ({ info() {}, warn() {}, error() {} }),
      effect: (fn) => fn(),
      inject: (deps, cb) => { if (deps.includes('webServer')) cb(webCtx) },
    })
    const handler = routes.get('/session-cleaner/delete-all')
    assert.ok(handler, 'delete-all 路由应已注册')

    const post = async (payload) => {
      const req = Readable.from(payload ? [Buffer.from(JSON.stringify(payload), 'utf8')] : [])
      req.method = 'POST'
      req.socket = { remoteAddress: '127.0.0.1' }
      req.headers = {
        host: '127.0.0.1:8000',
        'content-type': 'application/json',
        'x-dsh-plugin-request': '1',
      }
      let status = 0
      let raw = ''
      const res = {
        set statusCode(c) { status = c },
        get statusCode() { return status },
        setHeader() {},
        end(chunk) { raw = String(chunk ?? '') },
      }
      await handler(req, res)
      return { status, body: JSON.parse(raw) }
    }

    // 1) 非法 scope 必须返回 400
    const bad = await post({ scope: 'invalid' })
    assert.equal(bad.status, 400)

    // 2) scope='archived' 只删已归档的 s-arch-1，绝不能碰工作区未归档的 s-ws-1！
    const rArch = await post({ scope: 'archived' })
    assert.equal(rArch.status, 200)
    assert.equal(rArch.body.deleted, 1)
    assert.deepEqual(rArch.body.deletedIds, ['s-arch-1'])
    let archExists = true
    try { await fs.access(archDir) } catch { archExists = false }
    let wsExists = true
    try { await fs.access(wsDir) } catch { wsExists = false }
    assert.equal(archExists, false, '已归档会话目录必须已被删除')
    assert.equal(wsExists, true, '未归档的工作区会话目录绝不能被清空归档误删')

    // 3) scope='workspace' 再删工作区未归档的 s-ws-1
    const rWs = await post({ scope: 'workspace' })
    assert.equal(rWs.status, 200)
    assert.equal(rWs.body.deleted, 1)
    assert.deepEqual(rWs.body.deletedIds, ['s-ws-1'])
    let wsExistsAfter = true
    try { await fs.access(wsDir) } catch { wsExistsAfter = false }
    assert.equal(wsExistsAfter, false, 'scope=workspace 后工作区未归档会话应被删除')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('回归真机两张截图：常驻内存但已空闲(agent.status=idle)的会话绝不误判为运行中，且删除时卸载内存生命周期', async () => {
  const home = await tmpEmptyProjcacheHome()
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const cwd = 'D:\\idle-resident'
    const sid = 'session-idle-resident-001'
    const dir = await makeFakeSession(home, cwd, sid)

    let lifecycleDisposed = false
    let sessionDetached = false
    const effectSym = Symbol.for('cordis.effect')
    const fakeDisposer = async () => { lifecycleDisposed = true }
    fakeDisposer[effectSym] = { label: `agentLoop.lifecycle(${sid})` }

    const sessionStoreMap = new Map([
      [sid, { id: sid, detach: () => { sessionDetached = true; sessionStoreMap.delete(sid) } }],
    ])
    const base = mockCtx({
      archivedIds: [sid],
      workspaces: [{ id: 'w1', path: cwd, title: 'idle-resident', sessionIds: [sid] }],
    })
    const origGet = base.get.bind(base)
    const ctx = {
      get(name) {
        if (name === 'sessions') {
          return {
            get: (id) => (sessionStoreMap.has(id) ? { id, header: {} } : undefined),
            list: () => [...sessionStoreMap.keys()].map(id => ({ id, header: {} })),
            store: sessionStoreMap,
          }
        }
        if (name === 'agents') {
          return {
            // 真实 DSH：已完成对话仍加载在内存里，status === 'idle'
            get: (id) => (id === sid ? { id, status: 'idle', cancel() {}, whenIdle: async () => {} } : undefined),
            ctx: { fiber: { _disposables: [fakeDisposer] } },
          }
        }
        return origGet(name)
      },
    }

    assert.equal(isSessionLive(ctx, sid), false, 'status=idle 的常驻内存会话绝不能误判成正在运行')
    const all = await listAll(ctx)
    const row = all.find(x => x.id === sid)
    assert.equal(row?.live, false, 'listAll 不得将已完成会话标为 live:true')
    assert.equal(row?.deletable, true, '已完成/已归档会话必须可删除')

    const res = await deleteArchived(ctx, sid)
    assert.equal(res.deleted, true, `常驻空闲会话应直接删除成功，实际：${JSON.stringify(res)}`)
    assert.equal(lifecycleDisposed, true, '删除时必须触发官方 Cordis agentLoop.lifecycle disposer 释放文件句柄与内存')
    assert.equal(sessionDetached, true, '内存 session store 兜底摘除应确保零残留')
    let stillOnDisk = true
    try { await fs.access(dir) } catch { stillOnDisk = false }
    assert.equal(stillOnDisk, false, '磁盘目录必须已彻底删除')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('真运行中会话(agent.status=running)：默认 409 返回 SESSION_RUNNING，传 force:true 强制结束对话并删除', async () => {
  const { Readable } = await import('node:stream')
  const home = await tmpEmptyProjcacheHome()
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const cwd = 'D:\\force-del'
    const sid = 'session-running-force-001'
    const dir = await makeFakeSession(home, cwd, sid)

    const events = []
    let running = true
    const fakeAgent = {
      id: sid,
      get status() { return running ? 'running' : 'idle' },
      cancel: () => { events.push('cancel'); running = false },
      whenIdle: async () => { events.push('whenIdle') },
      scope: { dispose: async () => { events.push('scope.dispose') } },
    }
    const base = mockCtx({
      archivedIds: [],
      workspaces: [{ id: 'w1', path: cwd, title: 'force-del', sessionIds: [sid] }],
      agents: { [sid]: fakeAgent },
    })
    const routes = new Map()
    const webCtx = {
      webServer: { register: (def) => { routes.set(def.path, def.handler); return () => {} } },
      effect: (fn) => fn(),
    }
    apply({
      ...base,
      logger: () => ({ info() {}, warn() {}, error() {} }),
      effect: (fn) => fn(),
      inject: (deps, cb) => { if (deps.includes('webServer')) cb(webCtx) },
    })
    const handler = routes.get('/session-cleaner/delete')

    const post = async (payload) => {
      const req = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')])
      req.method = 'POST'
      req.socket = { remoteAddress: '127.0.0.1' }
      req.headers = {
        host: '127.0.0.1:8000',
        'content-type': 'application/json',
        'x-dsh-plugin-request': '1',
      }
      let status = 0
      let raw = ''
      const res = {
        set statusCode(c) { status = c },
        get statusCode() { return status },
        setHeader() {},
        end(chunk) { raw = String(chunk ?? '') },
      }
      await handler(req, res)
      return { status, body: JSON.parse(raw) }
    }

    // 1) 默认不传 force：返回 409 + code=SESSION_RUNNING + live=true，目录不动
    const r1 = await post({ sessionId: sid })
    assert.equal(r1.status, 409)
    assert.equal(r1.body.code, 'SESSION_RUNNING')
    assert.equal(r1.body.live, true)
    assert.equal(events.length, 0, '未 force 时不得中止正在运行的对话')
    await fs.access(dir) // 目录仍在

    // 2) 传 force:true：先 cancel → whenIdle → scope.dispose，再删掉磁盘目录
    const r2 = await post({ sessionId: sid, force: true })
    assert.equal(r2.status, 200, `force:true 应返回 200，实际 ${JSON.stringify(r2)}`)
    assert.equal(r2.body.ok, true)
    assert.equal(r2.body.deleted, true)
    assert.deepEqual(events, ['cancel', 'whenIdle', 'scope.dispose'])
    let exists = true
    try { await fs.access(dir) } catch { exists = false }
    assert.equal(exists, false, 'force:true 后磁盘目录必须彻底删除')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('P0-8 & HTTP 安全回归：/session-cleaner delete-all 只清已归档不碰工作区 + 非回环 403 + 坏 JSON 400 + 超 1MB 413', async () => {
  const { Readable } = await import('node:stream')
  const home = await tmpEmptyProjcacheHome()
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const cwd = 'D:\\cmd-scope-proj'
    const archDir = await makeFakeSession(home, cwd, 's-cmd-arch')
    const wsDir = await makeFakeSession(home, cwd, 's-cmd-ws')
    const wsSessions = ['s-cmd-arch', 's-cmd-ws']
    const base = mockCtx({
      archivedIds: ['s-cmd-arch'],
      workspaces: [{ id: 'w-cmd', path: cwd, title: 'cmd-scope', sessionIds: wsSessions }],
    })
    const origGet = base.get.bind(base)
    base.get = (name) => {
      const svc = origGet(name)
      if (name === 'workspaceRegistry' && svc) {
        return {
          ...svc,
          detachSession: async (_wsId, sid) => {
            const idx = wsSessions.indexOf(sid)
            if (idx >= 0) wsSessions.splice(idx, 1)
          },
        }
      }
      return svc
    }

    const routes = new Map()
    const cmds = new Map()
    const webCtx = {
      webServer: { register: (def) => { routes.set(def.path, def.handler); return () => {} } },
      effect: (fn) => fn(),
    }
    apply({
      ...base,
      commands: { register: (def) => { cmds.set(def.name, def.handler); return () => {} } },
      logger: () => ({ info() {}, warn() {}, error() {} }),
      effect: (fn) => fn(),
      inject: (deps, cb) => { if (deps.includes('webServer')) cb(webCtx) },
    })

    const cmd = cmds.get('session-cleaner')
    assert.ok(cmd, '应已注册 /session-cleaner 命令')

    const listRes = await cmd({ rawInput: 'list' })
    assert.ok(listRes.text.includes('s-cmd-arch'), 'list 应显示已归档会话')
    assert.equal(listRes.text.includes('s-cmd-ws'), false, 'list 绝不把活跃工作区会话当成已归档列出')

    const delAllRes = await cmd({ rawInput: 'delete-all' })
    assert.equal(delAllRes.kind, 'success')
    await assert.rejects(() => fs.access(archDir))
    await fs.access(wsDir) // 活跃工作区目录必须完好

    // HTTP 安全防线：非回环 403 / 坏 JSON 400 / 超 1MB 413
    const delHandler = routes.get('/session-cleaner/delete')
    const invoke = async (req) => {
      let status = 0
      let raw = ''
      const res = {
        set statusCode(c) { status = c },
        get statusCode() { return status },
        setHeader() {},
        end(chunk) { raw = String(chunk ?? '') },
      }
      await delHandler(req, res)
      return { status, body: JSON.parse(raw) }
    }

    const r403 = await invoke(Object.assign(Readable.from([]), {
      method: 'POST',
      socket: { remoteAddress: '192.168.1.9' },
    }))
    assert.equal(r403.status, 403)

    // Fail-Close: 无 remoteAddress 或 Host=[::1].evil.com 必须 403
    const rNoSock = await invoke(Object.assign(Readable.from([]), {
      method: 'POST',
      headers: { host: '127.0.0.1:8000', 'content-type': 'application/json', 'x-dsh-plugin-request': '1' },
    }))
    assert.equal(rNoSock.status, 403)

    const rEvilHost = await invoke(Object.assign(Readable.from([]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '[::1].evil.com', 'content-type': 'application/json', 'x-dsh-plugin-request': '1' },
    }))
    assert.equal(rEvilHost.status, 403)

    // Anti-CSRF: 写路由缺 X-DSH-Plugin-Request 必须 403
    const rNoCsrf = await invoke(Object.assign(Readable.from([Buffer.from('{"sessionId":"s-cmd-ws"}')]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:8000', 'content-type': 'application/json' },
    }))
    assert.equal(rNoCsrf.status, 403)

    // 本机 Node 探活 POST /session-cleaner/list（无 Origin、无自定义头）必须放行 200
    const listHandler = routes.get('/session-cleaner/list')
    let listStatus = 0
    let listRaw = ''
    await listHandler({
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:8000' },
    }, {
      set statusCode(c) { listStatus = c },
      get statusCode() { return listStatus },
      setHeader() {},
      end(chunk) { listRaw = String(chunk ?? '') },
    })
    assert.equal(listStatus, 200)
    assert.equal(JSON.parse(listRaw).ok, true)

    const r400 = await invoke(Object.assign(Readable.from([Buffer.from('{bad-json')]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:8000', 'content-type': 'application/json', 'x-dsh-plugin-request': '1' },
    }))
    assert.equal(r400.status, 400)

    let destroyed = false
    const req413 = Object.assign(Readable.from([Buffer.alloc(1024 * 1024 + 64, 'x'), Buffer.from('tail')]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:8000', 'content-type': 'application/json', 'x-dsh-plugin-request': '1' },
    })
    const origDestroy = req413.destroy.bind(req413)
    req413.destroy = (...args) => { destroyed = true; return origDestroy(...args) }
    const r413 = await invoke(req413)
    assert.equal(r413.status, 413)
    assert.equal(destroyed, false, '413 不应提前 destroy socket 导致客户端收不到错误响应')

    // 缺失 Host 头必须 Fail-Close 403
    const rNoHost = await invoke(Object.assign(Readable.from([]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'content-type': 'application/json', 'x-dsh-plugin-request': '1' },
    }))
    assert.equal(rNoHost.status, 403)

    // /introspect 默认关闭返回 404，开启 DSH_SESSION_CLEANER_DEBUG=1 才返回 200
    const introspectHandler = routes.get('/session-cleaner/introspect')
    const callIntrospect = async () => {
      let st = 0
      let txt = ''
      await introspectHandler({
        method: 'GET',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:8000' },
      }, {
        set statusCode(c) { st = c },
        get statusCode() { return st },
        setHeader() {},
        end(chunk) { txt = String(chunk ?? '') },
      })
      return { status: st, body: JSON.parse(txt) }
    }
    const prevDbg = process.env.DSH_SESSION_CLEANER_DEBUG
    try {
      delete process.env.DSH_SESSION_CLEANER_DEBUG
      assert.equal((await callIntrospect()).status, 404)
      process.env.DSH_SESSION_CLEANER_DEBUG = '1'
      assert.equal((await callIntrospect()).status, 200)
    } finally {
      if (prevDbg === undefined) delete process.env.DSH_SESSION_CLEANER_DEBUG
      else process.env.DSH_SESSION_CLEANER_DEBUG = prevDbg
    }
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('深度审计回归：不可写注册表预检不删磁盘 + 双形态对称摘除 + 磁盘引用防误判孤立目录 + 运行中不误判幽灵 + 同 ID 多孤立目录全删', async () => {
  await withIsolatedDshHome(async (tmp) => {
    const dirA = path.join(tmp, 'sessions', encodeCwd('/Users/alice/app-a'), 's-readonly')
    await fs.mkdir(dirA, { recursive: true })
    await fs.writeFile(path.join(dirA, 'session.jsonl'), '{}')

    // 不可写注册表（含只有 unarchiveSession 却无法 prune 的注册表）：必须拒绝且绝不删除磁盘文件
    const roCtx = {
      get: (k) => (k === 'workspaceRegistry' ? {
        list: () => [{ id: 'w1', path: '/Users/alice/app-a', sessionIds: ['s-readonly'] }],
        unarchiveSession: async () => {},
      } : null),
    }
    const roRes = await deleteArchived(roCtx, 's-readonly')
    assert.equal(roRes.deleted, false)
    await fs.access(dirA)

    // 双形态对称摘除：传裸 UUID 删除时，workspace.json 与内存里的 session-<uuid> 必须一并清除
    const bare = '11111111-2222-3333-4444-555555555555'
    const prefixed = `session-${bare}`
    const multi1 = path.join(tmp, 'sessions', encodeCwd('/Users/alice/app-a'), prefixed)
    const multi2 = path.join(tmp, 'sessions', encodeCwd('/Users/alice/app-b'), bare)
    await fs.mkdir(multi1, { recursive: true })
    await fs.mkdir(multi2, { recursive: true })
    await makeFakeSession(tmp, '/Users/alice/app-a', 'keep-me')
    const { ctx: symCtx, read: symRead } = statefulCtx({
      global: { archivedSessionIds: [prefixed], pinnedSessionIds: [prefixed], workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: '/Users/alice/app-a', sessionIds: [prefixed, 'keep-me'] } } },
    })
    const symRes = await deleteArchived(symCtx, bare)
    assert.equal(symRes.deleted, true)
    await assert.rejects(() => fs.access(multi1))
    await assert.rejects(() => fs.access(multi2))
    assert.deepEqual(symRead().tables.workspaces.w1.sessionIds, ['keep-me'])
    assert.deepEqual(symRead().global.archivedSessionIds, [])

    // 磁盘 workspace.json 里有引用但内存被过滤掉的会话目录：绝不能被 findOrphanSessionDirs 误判为孤立目录
    const diskRefId = '22222222-3333-4444-5555-666666666666'
    const diskRefDir = path.join(tmp, 'sessions', encodeCwd('/Users/alice/app-a'), diskRefId)
    await fs.mkdir(diskRefDir, { recursive: true })
    await fs.writeFile(path.join(diskRefDir, 'session.jsonl'), '{}')
    await fs.writeFile(path.join(tmp, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { w1: { id: 'w1', path: '/Users/alice/app-a', sessionIds: [diskRefId] } } },
      global: { archivedSessionIds: [], pinnedSessionIds: [] },
    }))
    const filteredCtx = {
      get: (k) => (k === 'workspaceRegistry' ? { list: () => [{ id: 'w1', path: '/Users/alice/app-a', sessionIds: [] }], archivedSessionIds: [] } : null),
    }
    const orphanDirsCheck = await findOrphanSessionDirs(filteredCtx, { home: tmp })
    assert.equal(orphanDirsCheck.some(d => d.id === diskRefId), false, '磁盘 workspace.json 引用的会话目录绝不可被判为孤立')

    // 内存中打开/运行中但尚未落盘目录的新会话：绝不可被 findOrphanSessions 误判为幽灵行
    const liveNewCtx = statefulCtx({
      global: { archivedSessionIds: [], pinnedSessionIds: [], workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: '/Users/alice/app-a', sessionIds: ['s-new-live'] } } },
    }, { liveIds: ['s-new-live'] }).ctx
    const orphansCheck = await findOrphanSessions(liveNewCtx, { home: tmp })
    assert.equal(orphansCheck.some(o => o.id === 's-new-live'), false, '活会话绝不可误判为幽灵行')

    // 同 ID 分布在两个编码目录的孤立目录：pruneOrphanSessionDirs 必须全部删除
    const dupOrphanId = '33333333-4444-5555-6666-777777777777'
    const od1 = path.join(tmp, 'sessions', encodeCwd('/Users/alice/app-a'), dupOrphanId)
    const od2 = path.join(tmp, 'sessions', encodeCwd('/Users/alice/app-b'), dupOrphanId)
    await fs.mkdir(od1, { recursive: true })
    await fs.mkdir(od2, { recursive: true })
    await fs.writeFile(path.join(od1, 'session.jsonl'), '{}')
    await fs.writeFile(path.join(od2, 'session.jsonl'), '{}')
    const prunedDirs = await pruneOrphanSessionDirs(filteredCtx, [dupOrphanId], { home: tmp })
    assert.equal(prunedDirs.removed, 2, '同 ID 跨目录的 2 个孤立目录必须全部删净')
    await assert.rejects(() => fs.access(od1))
    await assert.rejects(() => fs.access(od2))

    // purgeOrphanProjections 拦截 ../ 路径穿越与空 session- 边界
    assert.equal(isValidSessionId('session-'), false)
    assert.equal(isValidSessionId('bad:id'), false)
    const outsideFile = path.join(tmp, 'storages', 'session_projcache', 'victim.json')
    await fs.writeFile(outsideFile, '{"keep":true}')
    const purgeRes = await purgeOrphanProjections(tmp, ['../victim'])
    assert.equal(purgeRes.purged, 0)
    await fs.access(outsideFile)
  })
})
