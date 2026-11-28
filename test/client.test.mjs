import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = path.join(HERE, '..', 'src', 'client.js')

/** 假 React：支持 hooks + createElement 记录 */
function makeFakeReact() {
  return {
    useState: (init) => { let v = init; return [v, (x) => { v = x }] },
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
    useMemo: (fn) => fn(),
    Fragment: 'Fragment',
    createElement: (tag, props, ...children) => ({ tag, props: props ?? {}, children: children.flat() }),
  }
}

/** 加载 client.js：模块格式是 window.__ModuleLoader__.load({ id, factory })，factory 返回 module.exports */
function loadClient() {
  let moduleDesc = null
  const fakeWindow = {
    __ModuleLoader__: { load: (desc) => { moduleDesc = desc } },
  }
  const code = fs.readFileSync(CLIENT_PATH, 'utf8')
  const react = makeFakeReact()
  const modules = { react }
  const fakeRequire = (name) => {
    if (!(name in modules)) throw new Error(`unknown module: ${name}`)
    return modules[name]
  }
  new Function('window', 'document', code)(fakeWindow, { querySelector: () => null, createElement: () => ({ setAttribute() {}, textContent: '' }), head: { appendChild() {} } })
  assert.ok(moduleDesc, '模块应通过 ModuleLoader.load 注册')
  // 执行 factory 得到 module.exports（含 inject 和 apply）
  const mod = moduleDesc.factory(fakeRequire)
  return { moduleDesc, mod, react }
}

/** 假 slots + 假 ctx（cordis 风格：ctx.inject(['slots'], scope => ...)） */
function makeFakeCtx() {
  const calls = { inject: [], register: [], effects: 0 }
  const slots = {
    inject(name, fn) { calls.inject.push(name); return fn() },
    register(descriptor, component) { calls.register.push(descriptor); return component },
  }
  const scope = { slots }
  const ctx = {
    get: (name) => name === 'slots' ? slots : undefined,
    inject: (names, callback) => { callback(scope) },
    effect: (fn) => { calls.effects++; return fn() },
  }
  return { ctx, slots, calls }
}

// ── 静态防白屏契约 ──

test('client: IIFE 包裹且顶层无裸声明（杜绝与其他插件冲突白屏）', () => {
  const code = fs.readFileSync(CLIENT_PATH, 'utf8')
  const trimmed = code.replace(/^\s*\/\*[\s\S]*?\*\//, '').trimStart()
  assert.ok(trimmed.startsWith(';(() => {'), 'client.js 必须用 ;(() => { IIFE 包裹')
  const outside = trimmed.replace(/^;\(\(\) => \{[\s\S]*\}\)\(\);?\s*$/, '')
  assert.ok(!/\b(const|let|var|function|class|import|export)\b/.test(outside),
    `顶层出现裸声明：${outside.slice(0, 120)}`)
})

test('渲染：双分区（已归档默认展开 / 工作区默认收起）+ 运行中复选框禁用 + /delete 假成功拦截 + 删后即时刷新侧栏', async () => {
  const effects = []
  const states = []
  let idx = 0
  const React = {
    __reset() { idx = 0; effects.length = 0 },
    useState(init) {
      const i = idx++
      if (states[i] === undefined) states[i] = typeof init === 'function' ? init() : init
      return [states[i], (x) => { states[i] = typeof x === 'function' ? x(states[i]) : x }]
    },
    useEffect(fn) { effects.push(fn) },
    useCallback(fn) { return fn }, useRef(v) { return { current: v } }, useMemo(fn) { return fn() },
    Fragment: 'Fragment',
    createElement: (tag, props, ...children) => ({ tag, props: props ?? {}, children: children.flat(Infinity).filter(c => c != null && c !== false) }),
  }
  const items = [
    { id: 's-arch-1', title: '已归档对话', cwd: 'D:\\proj', workspaceTitle: 'proj', fileExists: true, live: false, ungrouped: false, archived: true },
    { id: 's-live', title: '正在跑', cwd: 'D:\\proj', workspaceTitle: 'proj', fileExists: true, live: true, ungrouped: false, archived: false },
    { id: 's-idle', title: '历史对话', cwd: 'D:\\proj', workspaceTitle: 'proj', fileExists: true, live: false, ungrouped: false, archived: false },
  ]
  const removedFromSidebar = []
  let refreshCount = 0
  let deleteCalls = 0
  const fakeSessions = {
    handleSessionRemoved: (id) => removedFromSidebar.push(id),
    refresh: async () => { refreshCount += 1 },
  }
  const saved = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/list')) return { ok: true, status: 200, json: async () => ({ ok: true, items }) }
    if (u.includes('/delete')) {
      deleteCalls += 1
      const body = init?.body ? JSON.parse(init.body) : {}
      if (body.sessionId === 's-idle') {
        return { ok: true, status: 200, json: async () => ({ ok: true, deleted: false, reason: '文件被占用未删除' }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, deleted: true, fileRemoved: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) }
  }
  try {
    let mod = null
    new Function('window', 'React', 'console', fs.readFileSync(CLIENT_PATH, 'utf8'))(
      { __ModuleLoader__: { load: (d) => { mod = d } } }, React, { log() {}, warn() {} },
    )
    const exported = mod.factory((n) => { if (n === 'react') return React; throw new Error(n) })
    const registered = []
    const slots = { inject: (n, fn) => fn(), register: (meta, comp) => { registered.push({ meta, comp }); return () => {} } }
    exported.apply({
      effect: (fn) => fn(),
      inject: (deps, fn) => {
        if (deps.includes('slots')) fn({ slots })
        if (deps.includes('sessions')) fn({ sessions: fakeSessions })
      },
      get: (k) => (k === 'sessions' ? fakeSessions : undefined),
    })
    const Settings = registered.find(r => r.meta.name === 'settings.section').comp

    const expand = (node, d = 0) => {
      if (d > 30) return node
      if (Array.isArray(node)) return node.map(n => expand(n, d + 1))
      if (!node || typeof node !== 'object') return node
      if (typeof node.tag === 'function') return expand(node.tag(node.props || {}), d + 1)
      return { ...node, children: (node.children || []).map(c => expand(c, d + 1)) }
    }
    const findAll = (node, pred, out = []) => {
      if (!node || typeof node !== 'object') return out
      if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out }
      if (pred(node)) out.push(node)
      for (const c of (node.children || [])) findAll(c, pred, out)
      return out
    }

    React.__reset()
    expand(Settings({}))
    for (const fn of effects.slice()) fn()
    await new Promise(r => setTimeout(r, 80))
    React.__reset()
    let tree = expand(Settings({}))
    const initialText = JSON.stringify(tree)
    assert.ok(initialText.includes('含未归档'), '顶部说明必须明确写明含未归档历史会话')
    assert.ok(initialText.includes('已归档对话'), '已归档分区必须默认展开可见')
    assert.ok(!initialText.includes('历史对话'), '工作区现有会话分区必须默认收起（未展开时不渲染条目）')

    const toggleBtn = findAll(tree, n => n.tag === 'button' && n.props?.['data-cleaner-toggle'] === 'workspace')[0]
    assert.ok(toggleBtn, '必须存在工作区折叠开关按钮')
    assert.equal(toggleBtn.props['aria-expanded'], false, '初始 aria-expanded 必须为 false')

    // 点一次已归档会话 s-arch-1 的「删除」绝不直接发 /delete（防误触）；展开「确认删除」后再点确认才执行并刷新侧栏
    const archDeleteBtns = findAll(tree, n => n.tag === 'button' && n.props?.['data-cleaner-delete-btn'] === 's-arch-1')
    assert.equal(archDeleteBtns.length, 1)
    archDeleteBtns[0].props.onClick()
    assert.equal(deleteCalls, 0, '仅点一次「删除」绝不可直接物理删除')
    React.__reset()
    tree = expand(Settings({}))
    const archConfirmBtn = findAll(tree, n => n.tag === 'button' && n.props?.['data-cleaner-delete-confirm'] === 's-arch-1')[0]
    assert.ok(archConfirmBtn, '点一次「删除」后必须展开就地「确认删除」按钮')
    await archConfirmBtn.props.onClick()
    assert.ok(removedFromSidebar.includes('s-arch-1'), '删除成功后必须立即调用 sessions.handleSessionRemoved')
    assert.ok(refreshCount >= 1, '删除成功后必须立即调用 sessions.refresh() 同步侧栏')

    // 点击展开「清理工作区现有会话」
    toggleBtn.props.onClick()
    React.__reset()
    tree = expand(Settings({}))
    const expandedText = JSON.stringify(tree)
    assert.ok(expandedText.includes('历史对话') && expandedText.includes('正在跑'), '展开后必须呈现工作区现有会话')

    const itemChecks = findAll(tree, n => n.tag === 'input' && n.props?.className === 'dsh-session-cleaner-item-check')
    assert.equal(itemChecks.length, 3)
    assert.equal(itemChecks[1].props.disabled, true, '运行中会话的复选框必须禁用')
    assert.equal(itemChecks[2].props.disabled, false, '未运行会话的复选框可勾选')

    // 点击删除 s-idle（先点删除展开确认 -> 点确认删除），后端返回 ok:true 但 deleted:false —— 前端绝不能报「已删除 1 个会话」
    const idleDeleteBtn = findAll(tree, n => n.tag === 'button' && n.props?.['data-cleaner-delete-btn'] === 's-idle')[0]
    assert.ok(idleDeleteBtn)
    idleDeleteBtn.props.onClick()
    React.__reset()
    tree = expand(Settings({}))
    const idleConfirmBtn = findAll(tree, n => n.tag === 'button' && n.props?.['data-cleaner-delete-confirm'] === 's-idle')[0]
    assert.ok(idleConfirmBtn)
    await idleConfirmBtn.props.onClick()
    React.__reset()
    tree = expand(Settings({}))
    const afterText = JSON.stringify(tree)
    assert.ok(afterText.includes('文件被占用未删除'), 'deleted:false 必须显示真实失败原因')
    assert.ok(!afterText.includes('已删除 1 个会话'), 'deleted:false 绝不许报已删除假成功')
    assert.equal(deleteCalls, 2)

    // 真正正在运行的行（s-live）右侧必须提供「强制结束对话并删除」按钮 → 点击展开确认 → 确认后发 force:true
    const forceEntryBtn = findAll(tree, n => n.tag === 'button' && n.props?.['data-cleaner-force-btn'] === 's-live')[0]
    assert.ok(forceEntryBtn, '正在运行的会话行必须提供「强制结束对话并删除」按钮')
    forceEntryBtn.props.onClick()
    React.__reset()
    tree = expand(Settings({}))
    const forceConfirmBtn = findAll(tree, n => n.tag === 'button' && n.props?.['data-cleaner-force-confirm'] === 's-live')[0]
    assert.ok(forceConfirmBtn, '点一次「强制结束对话并删除」后必须出现二次确认按钮')
    await forceConfirmBtn.props.onClick()
    assert.ok(removedFromSidebar.includes('s-live'), '确认强制结束并删除后必须同步摘除侧栏')
    assert.equal(deleteCalls, 3)
  } finally {
    globalThis.fetch = saved
  }
})

test('侧栏右键/菜单（图 2）：注册「彻底删除会话」红色菜单项 + 确认弹窗执行删除并即时刷新侧栏', async () => {
  const savedFetch = globalThis.fetch
  const savedDoc = globalThis.document
  const deletePayloads = []
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/delete')) {
      deletePayloads.push(JSON.parse(init.body))
      return { ok: true, status: 200, json: async () => ({ ok: true, deleted: true, fileRemoved: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  // 极简 DOM 桩：支持挂在 document.body 并点击确认按钮
  const bodyChildren = []
  function makeEl(tag) {
    const listeners = new Map()
    const el = {
      tag, id: '', className: '', textContent: '', title: '', type: '', disabled: false,
      style: {}, children: [],
      setAttribute() {},
      addEventListener(ev, fn) { listeners.set(ev, fn) },
      appendChild(child) { child.parentNode = el; el.children.push(child); return child },
      remove() {
        const idx = bodyChildren.indexOf(el)
        if (idx >= 0) bodyChildren.splice(idx, 1)
      },
      _click() { return listeners.get('click')?.({ target: el }) },
    }
    return el
  }
  const fakeDoc = {
    body: {
      appendChild(child) { bodyChildren.push(child); return child },
    },
    head: { appendChild() {} },
    querySelector: () => null,
    getElementById: (id) => bodyChildren.find(c => c.id === id) || null,
    createElement: (tag) => makeEl(tag),
  }
  try {
    let mod = null
    new Function('window', 'document', 'console', fs.readFileSync(CLIENT_PATH, 'utf8'))(
      { __ModuleLoader__: { load: (d) => { mod = d } }, addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
      fakeDoc,
      { log() {}, warn() {} },
    )
    const exported = mod.factory((n) => { if (n === 'react') return makeFakeReact(); throw new Error(n) })
    const slotRegs = []
    const menuRegs = []
    const removed = []
    let refreshed = 0
    const fakeSessions = {
      handleSessionRemoved: (id) => removed.push(id),
      refresh: async () => { refreshed += 1 },
    }
    const slots = {
      inject: (_n, fn) => fn(),
      register: (desc, comp) => { slotRegs.push({ desc, comp }); return () => {} },
    }
    const contextMenus = {
      register: (def) => { menuRegs.push(def); return () => {} },
    }
    exported.apply({
      effect: (fn) => fn(),
      get: (k) => (k === 'sessions' ? fakeSessions : undefined),
      inject: (deps, fn) => {
        if (deps.includes('slots')) fn({ slots })
        if (deps.includes('sessions')) fn({ sessions: fakeSessions })
        if (deps.includes('contextMenus')) fn({ contextMenus, effect: (f) => f() })
      },
    })

    // 1) 图标槽位 + 菜单项注册必须精准对齐官方规范
    const iconReg = slotRegs.find(r => r.desc.name === 'contextMenu.icon' && r.desc.key === 'dsh-session-cleaner.delete')
    assert.ok(iconReg, '必须注册 contextMenu.icon 垃圾桶图标')
    assert.equal(menuRegs.length, 1, '必须通过官方 contextMenus.register 注册侧栏菜单项')
    assert.equal(menuRegs[0].target, 'session')
    assert.equal(menuRegs[0].order, 700, '应排在官方归档(600)之后')

    const items = menuRegs[0].resolve({ sessionId: 'session-dead-999', displayTitle: '要删的会话' })
    assert.equal(items.length, 1)
    assert.equal(items[0].label, '彻底删除会话')
    assert.equal(items[0].danger, true, '必须标为原生 danger 红色样式')
    assert.equal(items[0].afterContent, true, '应与归档同区排在菜单底部')

    // 2) 点击菜单项 → 弹出确认弹窗 → 点「确认彻底删除」→ 调后端 + 立刻刷新侧栏
    items[0].run()
    const modal = bodyChildren.find(c => c.id === 'dsh-sc-delete-modal-mask')
    assert.ok(modal, '点击菜单项必须弹出二次确认弹窗')
    const walkBtns = (el, out = []) => {
      if (el.tag === 'button') out.push(el)
      for (const c of el.children || []) walkBtns(c, out)
      return out
    }
    const confirmBtn = walkBtns(modal).find(b => b.textContent === '确认彻底删除')
    assert.ok(confirmBtn, '弹窗必须有「确认彻底删除」按钮')
    await confirmBtn._click()

    assert.deepEqual(deletePayloads, [{ sessionId: 'session-dead-999' }])
    assert.ok(removed.includes('session-dead-999') && removed.includes('dead-999'), '确认删除后必须通知官方 sessions 摘除该会话')
    assert.equal(refreshed, 1, '确认删除后必须调用 sessions.refresh()')

    // 3) 若会话真的正在运行（后端返 409 SESSION_RUNNING）：弹窗自动露出「强制结束对话并删除」按钮，点击后发 force:true 成功删除
    let runningAttempt = 0
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/delete')) {
        const body = JSON.parse(init.body)
        deletePayloads.push(body)
        runningAttempt += 1
        if (body.force !== true) {
          return { ok: false, status: 409, json: async () => ({ ok: false, deleted: false, live: true, code: 'SESSION_RUNNING', error: '会话正在运行' }) }
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, deleted: true, fileRemoved: true }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    items[0].run()
    const modal2 = bodyChildren.find(c => c.id === 'dsh-sc-delete-modal-mask')
    const btns2 = walkBtns(modal2)
    const confirm2 = btns2.find(b => b.textContent === '确认彻底删除')
    const force2 = btns2.find(b => b.textContent === '强制结束对话并删除')
    assert.equal(force2.style.display, 'none', '初始状态「强制结束对话并删除」按钮应隐藏')

    await confirm2._click()
    assert.equal(runningAttempt, 1)
    assert.equal(force2.style.display, 'inline-block', '遇到 SESSION_RUNNING 后必须切换显示「强制结束对话并删除」按钮')
    assert.equal(confirm2.style.display, 'none', '切换后应隐藏普通确认按钮避免混淆')

    await force2._click()
    assert.deepEqual(deletePayloads.at(-1), { sessionId: 'session-dead-999', force: true }, '点击强制结束按钮必须发送 force:true')
    assert.equal(refreshed, 2, '强制删除成功后必须刷新侧栏')
  } finally {
    globalThis.fetch = savedFetch
    if (savedDoc !== undefined) globalThis.document = savedDoc
  }
})

// ── 模块注册 ──

test('client: ModuleLoader.load 声明 id + factory', () => {
  const { moduleDesc } = loadClient()
  assert.equal(moduleDesc.id, 'dsh-session-cleaner')
  assert.equal(typeof moduleDesc.factory, 'function')
})

test('client: factory 返回 inject=[slots] 和 apply', () => {
  const { mod } = loadClient()
  assert.deepEqual(mod.inject, ['slots'])
  assert.equal(typeof mod.apply, 'function')
})

test('client: React 通过 require 获取', () => {
  const code = fs.readFileSync(CLIENT_PATH, 'utf8')
  assert.ok(code.includes("require('react')"))
})

// ── apply 行为 ──

test('client: apply 注入 settings.section', () => {
  const { mod } = loadClient()
  const { ctx, calls } = makeFakeCtx()
  mod.apply(ctx)
  assert.ok(calls.inject.includes('settings.section'))
})

test('client: 设置页注册了 session-cleaner section（label=会话清理）', () => {
  const { mod } = loadClient()
  const { ctx, calls } = makeFakeCtx()
  mod.apply(ctx)
  const setting = calls.register.find(d => d.name === 'settings.section')
  assert.ok(setting)
  assert.equal(setting.id, 'session-cleaner')
  assert.equal(setting.label(), '会话清理')
  assert.equal(setting.order, 220)
})

test('client: apply 注册样式（ctx.effect 被调用）', () => {
  const { mod } = loadClient()
  const { ctx, calls } = makeFakeCtx()
  mod.apply(ctx)
  assert.ok(calls.effects >= 1)
})

// ── API 层 ──

test('client: 源码包含三个路由调用', () => {
  const code = fs.readFileSync(CLIENT_PATH, 'utf8')
  assert.ok(code.includes("'/session-cleaner'"))
  assert.ok(code.includes("api('/list')"))
  assert.ok(code.includes("api('/delete'"))
  assert.ok(code.includes("api('/delete-all'"))
})

test('client: 模块格式有 module.exports 和 exports.inject', () => {
  const code = fs.readFileSync(CLIENT_PATH, 'utf8')
  assert.ok(code.includes('var module = { exports: {} }'))
  assert.ok(code.includes("exports.inject = ['slots']"))
  assert.ok(code.includes('exports.apply = function'))
  assert.ok(code.includes('return module.exports'))
})

test('client: 通过 ctx.inject 获取 slots 服务', () => {
  const code = fs.readFileSync(CLIENT_PATH, 'utf8')
  assert.ok(code.includes("ctx.inject(['slots']"))
})

test('渲染：孤立目录区块必须真的出现在设置面板里（不是只写个变量）', async () => {
  const effects = []
  const states = []
  let idx = 0
  const React = {
    __reset() { idx = 0; effects.length = 0 },
    useState(init) { const i = idx++; if (states[i] === undefined) states[i] = init; return [states[i], (x) => { states[i] = typeof x === 'function' ? x(states[i]) : x }] },
    useEffect(fn) { effects.push(fn) },
    useCallback(fn) { return fn }, useRef(v) { return { current: v } }, useMemo(fn) { return fn() },
    Fragment: 'Fragment',
    createElement: (tag, props, ...children) => ({ tag, props: props ?? {}, children: children.flat(Infinity).filter(c => c != null && c !== false) }),
  }
  const dirs = [
    { id: 'session-aaa-111', cwdEncoded: '--D-x--', bytes: 2048, files: 1 },
    { id: 'session-bbb-222', cwdEncoded: '--D-y--', bytes: 4096, files: 2 },
  ]
  globalThis.fetch = async (url) => {
    const u = String(url)
    let body = { ok: true, items: [] }
    if (u.includes('/orphan-dirs')) body = { ok: true, count: 2, totalBytes: 6144, items: dirs }
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
  }
  const saved = globalThis.fetch
  try {
    let mod = null
    new Function('window', 'React', 'console', fs.readFileSync(CLIENT_PATH, 'utf8'))({ __ModuleLoader__: { load: (d) => { mod = d } } }, React, { log() {}, warn() {} })
    const exported = mod.factory((n) => { if (n === 'react') return React; throw new Error(n) })
    const registered = []
    const slots = { inject: (n, fn) => fn(), register: (meta, comp) => { registered.push(comp); return () => {} } }
    exported.apply({ effect: (fn) => fn(), inject: (n, fn) => fn({ slots }), get: () => undefined })
    const Settings = registered[0]

    const expand = (node, d = 0) => {
      if (d > 30) return node
      if (Array.isArray(node)) return node.map(n => expand(n, d + 1))
      if (!node || typeof node !== 'object') return node
      if (typeof node.tag === 'function') return expand(node.tag(node.props || {}), d + 1)
      return { ...node, children: (node.children || []).map(c => expand(c, d + 1)) }
    }
    const find = (node, hit = []) => {
      if (!node || typeof node !== 'object') return hit
      if (Array.isArray(node)) { for (const n of node) find(n, hit); return hit }
      if (node.props && typeof node.props.className === 'string' && node.props.className.includes('dsh-session-cleaner-orphans')) hit.push(node)
      for (const c of (node.children || [])) find(c, hit)
      return hit
    }

    React.__reset()
    expand(Settings({}))
    for (const fn of effects.slice()) fn()
    await new Promise(r => setTimeout(r, 150))
    React.__reset()
    const tree = expand(Settings({}))
    const txt = JSON.stringify(tree)

    assert.equal(find(tree).length, 1, '孤立目录区块必须渲染出来')
    assert.ok(txt.includes('孤立会话目录'), '要有标题文案')
    assert.ok(txt.includes('session-aaa-111'), '要列出具体会话 id')
  } finally {
    globalThis.fetch = saved
  }
})
