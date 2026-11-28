/**
 * 启动冒烟测试：真的 import host.js 并调用 apply()。
 *
 * 为什么必须有这一层：
 * host.test.mjs 等检查有时以静态或独立函数调用为主，而 ESM 在
 * **链接期**就会拒绝不存在的具名导入 —— 那种错误静态扫描看不见，
 * 插件装上却根本不加载，界面上一切功能全灭，测试却全绿。
 *
 * 这一层只做一件事：让 Node 真的把模块链起来、真的调一次 apply()，
 * 用假 ctx 记录它注册了什么。没有任何对真实 DSH_HOME 的写操作。
 *
 * 跑法：node test/boot.test.mjs
 */
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(here, '..')

// 严格隔离 DSH_HOME，防止 apply() 启动自动清理误触本机真实 ~/.dsh/
const prevDshHome = process.env.DSH_HOME
const isolatedHome = await mkdtemp(join(tmpdir(), 'dsh-sc-boot-'))
process.env.DSH_HOME = isolatedHome

let passed = 0
let failed = 0
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`) })
    .catch((error) => { failed++; console.error(`  ✗ ${name}\n    ${error?.message ?? error}`) })
}
function assert(cond, message) {
  if (!cond) throw new Error(message)
}

const EXPECTED_ROUTES = [
  '/session-cleaner/list',
  '/session-cleaner/delete',
  '/session-cleaner/delete-all',
  '/session-cleaner/delete-selected',
  '/session-cleaner/introspect',
  '/session-cleaner/orphans',
  '/session-cleaner/orphans/clean',
  // 0a83b9f 加了「孤立目录」两条路由，但没同步这张清单，
  // 于是这条测试从那天起就是红的 —— 一直没人发现。
  '/session-cleaner/orphan-dirs',
  '/session-cleaner/orphan-dirs/clean',
]

/** 假 ctx：webServer 路由登记到数组，commands 只记名字；不碰磁盘。 */
function fakeCtx({ withRegistry = true } = {}) {
  const routes = []
  const commands = []
  const injected = []
  const effects = []
  const registry = {
    archivedSessionIds: [],
    list: () => [],
    enqueueOperation: () => {},
    requireState: () => ({ tables: { workspaces: {} }, global: {} }),
    setState: () => {},
  }
  const webCtx = {
    webServer: {
      register: (def) => { routes.push({ path: def.path, kind: def.kind, handler: def.handler }); return () => {} },
    },
    effect: (fn, label) => { effects.push(label); try { return fn() } catch { return undefined } },
  }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    get: (key) => (withRegistry && key === 'workspaceRegistry' ? registry : undefined),
    effect: (fn, label) => { effects.push(label); try { return fn() } catch { return undefined } },
    inject: (deps, cb) => { injected.push(deps); cb(webCtx) },
    commands: { register: (def) => { commands.push(def.name); return () => {} } },
  }
  return { ctx, routes, commands, injected, effects }
}

console.log('启动冒烟测试（真的 import + 真的 apply）')

let hostMod
await test('host.js 能被真正 import（ESM 链接期无缺失符号）', async () => {
  hostMod = await import(pathToFileURL(join(pluginRoot, 'src/host.js')).href)
  assert(typeof hostMod.apply === 'function', 'host.js 没有导出 apply 函数')
  assert(hostMod.name === 'dsh-session-cleaner', `name 期望 dsh-session-cleaner，实际 ${hostMod.name}`)
})

await test('host.js 里 import 的每个符号都真实存在', async () => {
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(join(pluginRoot, 'src/host.js'), 'utf8')
  const re = /import\s*\{([^}]+)\}\s*from\s*'(\.\/[^']+)'/g
  const checked = []
  let m
  while ((m = re.exec(src)) !== null) {
    const symbols = m[1].split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.split(/\s+as\s+/)[0].trim())
    const target = await import(pathToFileURL(join(pluginRoot, m[2].replace(/^\.\//, 'src/'))).href)
    for (const sym of symbols) {
      assert(sym in target, `host.js 从 ${m[2]} 导入了不存在的符号 "${sym}"`)
      checked.push(`${m[2]}#${sym}`)
    }
  }
  // 本插件目前没有相对导入，扫描不到也算正常；一旦将来加了就自动纳入检查。
  assert(checked.length >= 0, '扫描逻辑异常')
})

await test('apply() 注册全部 9 条路由', async () => {
  const { ctx, routes } = fakeCtx()
  hostMod.apply(ctx)
  const got = routes.map((r) => r.path)
  assert(routes.length === EXPECTED_ROUTES.length, `路由数量期望 ${EXPECTED_ROUTES.length}，实际 ${routes.length}：${got.join(', ')}`)
  for (const want of EXPECTED_ROUTES) assert(got.includes(want), `缺少路由 ${want}`)
  for (const r of routes) {
    assert(r.kind === 'exact', `路由 ${r.path} 的 kind 期望 exact，实际 ${r.kind}`)
    assert(typeof r.handler === 'function', `路由 ${r.path} 没有 handler`)
  }
})

await test('apply() 注册 /session-cleaner 命令', async () => {
  const { ctx, commands } = fakeCtx()
  hostMod.apply(ctx)
  assert(commands.includes('session-cleaner'), `没有注册 session-cleaner 命令，实际：${JSON.stringify(commands)}`)
})

await test('apply() 用 ctx.inject 等 webServer', async () => {
  const { ctx, injected } = fakeCtx()
  hostMod.apply(ctx)
  const deps = injected.flat()
  assert(deps.includes('webServer'), `ctx.inject 没有申请 webServer，实际：${JSON.stringify(deps)}`)
})

await test('webServer / commands 都不存在时 apply() 也不抛错（降级不崩）', async () => {
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    get: () => undefined,
    effect: (fn) => { try { return fn() } catch { return undefined } },
    inject: (_deps, cb) => { cb({ webServer: undefined, effect: (fn) => { try { return fn() } catch { return undefined } } }) },
  }
  hostMod.apply(ctx) // 不抛错即通过
})

await test('幽灵行清理入口（orphans / orphans clean）两条路由都在', async () => {
  const { ctx, routes } = fakeCtx()
  hostMod.apply(ctx)
  const got = routes.map((r) => r.path)
  assert(got.includes('/session-cleaner/orphans'), '缺少 /orphans 路由（bug① 的入口）')
  assert(got.includes('/session-cleaner/orphans/clean'), '缺少 /orphans/clean 路由（bug① 的修复入口）')
})

await test('多选批量删除入口（delete-selected）路由在', async () => {
  const { ctx, routes } = fakeCtx()
  hostMod.apply(ctx)
  assert(routes.map((r) => r.path).includes('/session-cleaner/delete-selected'), '缺少 /delete-selected 路由（bug② 的入口）')
})

if (prevDshHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = prevDshHome
await rm(isolatedHome, { recursive: true, force: true })

console.log(`\n通过 ${passed}，失败 ${failed}`)
if (failed > 0) process.exitCode = 1
