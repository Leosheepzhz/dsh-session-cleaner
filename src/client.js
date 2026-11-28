/**
 * dsh-session-cleaner client —— 管理并彻底删除已归档与工作区历史会话。
 * 所有删除操作都走 host 的 HTTP 路由（/session-cleaner/*），client 不直接碰文件。
 *
 * 模块格式对照 dsh-update-checker / dsh-gitbash-shell：
 *  - IIFE 包裹的经典脚本，直接 window.__ModuleLoader__.load({ id, factory })
 *  - factory(require) 用 require('react') 拿 React
 *  - exports.inject / exports.apply，return module.exports
 *
 * 注入点：
 *  1. settings.section —— 设置页「会话清理」（分「已归档会话（默认展开）」与「工作区现有会话（默认收起）」两块）
 *  2. contextMenus (target='session', order=700, afterContent=true, danger=true) —— 侧栏会话右键 / `...` 菜单「彻底删除会话」
 *  3. contextMenu.icon (key='dsh-session-cleaner.delete') —— 垃圾桶菜单图标
 *  4. sessions —— 删除成功后立刻调官方 sessions.handleSessionRemoved + sessions.refresh()，让侧栏 0 延迟即时消失
 */
;(() => {
  // 客户端调试输出：默认静默，排查时在控制台执行
  //   localStorage.setItem('dsh-session-cleaner:debug', '1')
  // 再刷新即可看到。放入 IIFE 内部，彻底避免顶层 const debug 与其他插件冲突白屏。
  const debug = (...args) => {
    try {
      if (window.localStorage?.getItem('dsh-session-cleaner:debug') === '1') console.log('[dsh-session-cleaner]', ...args)
    } catch { /* 隐私模式下 localStorage 可能抛错，忽略 */ }
  }
  debug('client.js 文件已加载')
  window.__ModuleLoader__.load({
    id: 'dsh-session-cleaner',
    factory: function (require) {
      var module = { exports: {} };
      var exports = module.exports;
      var React = require('react');

      let uiPrimitives = null
      try { uiPrimitives = require('@deepseek-ai/dsh-client-ui-primitives') } catch { uiPrimitives = null }

      const ROUTE = '/session-cleaner'
      const CHANGED_EVENT = 'dsh-session-cleaner:changed'
      // 持有官方客户端 sessions 服务（由 ctx.inject(['sessions']) 异步填入），删后即时刷新侧栏。
      let sessionsSvc = null
      let activeModalCleanup = null

      function formatShortTime(ts) {
        if (!ts) return ''
        const ms = typeof ts === 'number' ? ts : Date.parse(String(ts))
        if (!Number.isFinite(ms) || ms <= 0) return ''
        try {
          const d = new Date(ms)
          const now = new Date()
          const mm = String(d.getMonth() + 1).padStart(2, '0')
          const dd = String(d.getDate()).padStart(2, '0')
          const hh = String(d.getHours()).padStart(2, '0')
          const mi = String(d.getMinutes()).padStart(2, '0')
          if (d.getFullYear() === now.getFullYear()) return `${mm}-${dd} ${hh}:${mi}`
          return `${d.getFullYear()}-${mm}-${dd}`
        } catch {
          return ''
        }
      }

      const READONLY_GET_PATHS = new Set(['/list', '/orphans', '/orphan-dirs'])

      async function api(path, body) {
        const isGet = body === undefined && READONLY_GET_PATHS.has(path)
        const res = await fetch(ROUTE + path, isGet
          ? { method: 'GET' }
          : {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-dsh-plugin-request': '1',
              },
              body: JSON.stringify(body ?? {}),
            })
        const json = await res.json().catch(() => ({ ok: false, error: 'bad response' }))
        if (!res.ok || !json.ok) {
          const err = new Error(json.error || json.reason || `HTTP ${res.status}`)
          if (typeof json.code === 'string') err.code = json.code
          if (json.live === true) err.live = true
          throw err
        }
        return json
      }

      /**
       * 删除成功后立刻同步官方客户端侧栏：
       *  1. 先对每个已删 ID 调 sessions.handleSessionRemoved（0ms 从侧栏列表摘除，不跳去「未分组」）；
       *  2. 再调 sessions.refresh() 拉取服务端最新真实列表彻底对齐；
       *  3. 派发内存事件通知可能正打开着的设置页自动刷新列表。
       */
      async function syncSidebarAfterDelete(deletedIds) {
        const svc = sessionsSvc
        if (svc) {
          try {
            if (Array.isArray(deletedIds) && typeof svc.handleSessionRemoved === 'function') {
              const seen = new Set()
              for (const rawId of deletedIds) {
                if (typeof rawId !== 'string' || !rawId) continue
                const bare = rawId.startsWith('session-') ? rawId.slice('session-'.length) : rawId
                for (const variant of [rawId, bare, `session-${bare}`]) {
                  if (!variant || seen.has(variant)) continue
                  seen.add(variant)
                  svc.handleSessionRemoved(variant)
                }
              }
            }
          } catch { /* 忽略单个移除通知异常 */ }
          try {
            if (typeof svc.refresh === 'function') await svc.refresh()
            else if (typeof svc.refreshList === 'function') await svc.refreshList()
          } catch { /* 忽略列表刷新异常 */ }
        }
        try {
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            const ev = typeof window.CustomEvent === 'function'
              ? new window.CustomEvent(CHANGED_EVENT)
              : { type: CHANGED_EVENT }
            window.dispatchEvent(ev)
          }
        } catch { /* 忽略事件派发异常 */ }
      }

      /** 右上角清爽 Toast（去重限条防刷屏，样式复用官方语义 Token）。 */
      function showToast(kind, message) {
        const text = String(message ?? '').trim()
        if (!text || typeof document === 'undefined' || !document.body) return null
        try {
          let root = document.getElementById('dsh-sc-toast-root')
          if (!root) {
            root = document.createElement('div')
            root.id = 'dsh-sc-toast-root'
            root.className = 'dsh-sc-toast-root'
            root.setAttribute?.('aria-live', 'polite')
            document.body.appendChild(root)
          }
          // 相同文案不重复堆叠，最多保留 2 条，避免连点刷满右上角。
          const existing = Array.from(root.children || [])
          for (const node of existing) {
            if (node?.textContent === text) node.remove?.()
          }
          while ((root.children?.length ?? 0) >= 2 && root.firstChild) {
            root.firstChild.remove?.()
          }
          const level = kind === 'error' ? 'error' : 'success'
          const toast = document.createElement('div')
          toast.className = `dsh-sc-toast is-${level}`
          toast.setAttribute?.('role', level === 'error' ? 'alert' : 'status')
          toast.textContent = text
          root.appendChild(toast)
          const timer = setTimeout(() => {
            try { toast.remove?.() } catch { /* 忽略 */ }
          }, level === 'error' ? 5200 : 3200)
          timer?.unref?.()
          return toast
        } catch { return null }
      }

      /**
       * 执行侧栏单条彻底删除：调后端 /delete（可选 force:true 强停运行中 AI）→ 校验 deleted !== false → 立刻同步侧栏。
       */
      async function deleteSingleSessionAndSync(sessionId, options) {
        const force = options?.force === true
        const payload = force ? { sessionId, force: true } : { sessionId }
        const json = await api('/delete', payload)
        if (json.deleted === false) {
          const err = new Error(json.reason || '删除未完成（会话文件可能仍留在磁盘上）')
          if (typeof json.code === 'string') err.code = json.code
          if (json.live === true) err.live = true
          throw err
        }
        await syncSidebarAfterDelete([sessionId])
        return json
      }

      /**
       * 侧栏右键 / `...` 菜单触发的磨砂二次确认弹窗（挂在 document.body，不受菜单卸载影响）。
       * 若检测到会话真的正在运行中（SESSION_RUNNING），自动切换出「强制结束对话并删除」按钮。
       */
      function openSidebarDeleteDialog({ sessionId, displayTitle }) {
        if (typeof document === 'undefined' || !document.body) return null
        // 先销毁上一轮弹窗及其 window keydown 监听器，防止连点重复打开导致事件泄漏
        if (typeof activeModalCleanup === 'function') {
          try { activeModalCleanup() } catch { /* ignore */ }
          activeModalCleanup = null
        }
        const existing = document.getElementById('dsh-sc-delete-modal-mask')
        if (existing) existing.remove?.()

        const titleText = String(displayTitle || sessionId || '该会话').trim()
        const mask = document.createElement('div')
        mask.id = 'dsh-sc-delete-modal-mask'
        mask.className = 'dsh-sc-modal-mask'
        mask.setAttribute?.('role', 'dialog')
        mask.setAttribute?.('aria-modal', 'true')

        const card = document.createElement('div')
        card.className = 'dsh-sc-modal-card'

        const heading = document.createElement('div')
        heading.className = 'dsh-sc-modal-title'
        heading.textContent = '彻底删除会话？'

        const nameBox = document.createElement('div')
        nameBox.className = 'dsh-sc-modal-target'
        nameBox.textContent = titleText
        nameBox.title = sessionId

        const desc = document.createElement('div')
        desc.className = 'dsh-sc-modal-desc'
        desc.textContent = '将永久删除该会话的磁盘记录与侧栏条目，不可恢复。如果会话正在运行，可选择强制结束对话并删除。'

        const errEl = document.createElement('div')
        errEl.className = 'dsh-sc-modal-error'
        errEl.style.display = 'none'

        const actions = document.createElement('div')
        actions.className = 'dsh-sc-modal-actions'

        const cancelBtn = document.createElement('button')
        cancelBtn.type = 'button'
        cancelBtn.className = 'dsh-session-cleaner-btn'
        cancelBtn.textContent = '取消'

        const confirmBtn = document.createElement('button')
        confirmBtn.type = 'button'
        confirmBtn.className = 'dsh-session-cleaner-btn danger dsh-sc-modal-confirm'
        confirmBtn.textContent = '确认彻底删除'

        const forceBtn = document.createElement('button')
        forceBtn.type = 'button'
        forceBtn.className = 'dsh-session-cleaner-btn danger dsh-sc-modal-force'
        forceBtn.textContent = '强制结束对话并删除'
        forceBtn.style.display = 'none'

        let busy = false
        let myCleanup = null
        const close = () => {
          if (busy) return
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('keydown', onKeyDown)
          }
          if (activeModalCleanup === myCleanup) activeModalCleanup = null
          mask.remove?.()
        }
        const onKeyDown = (ev) => {
          if (ev?.key === 'Escape') close()
        }
        myCleanup = () => {
          busy = false
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('keydown', onKeyDown)
          }
          if (activeModalCleanup === myCleanup) activeModalCleanup = null
          mask.remove?.()
        }
        activeModalCleanup = myCleanup

        cancelBtn.addEventListener?.('click', close)
        mask.addEventListener?.('click', (ev) => {
          if (ev?.target === mask) close()
        })
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('keydown', onKeyDown)
        }

        const runDelete = async (force) => {
          if (busy) return
          busy = true
          cancelBtn.disabled = true
          confirmBtn.disabled = true
          forceBtn.disabled = true
          const activeBtn = force ? forceBtn : confirmBtn
          const idleLabel = force ? '强制结束对话并删除' : '确认彻底删除'
          activeBtn.textContent = force ? '正在强制结束并删除…' : '删除中…'
          errEl.style.display = 'none'
          try {
            await deleteSingleSessionAndSync(sessionId, { force })
            busy = false
            close()
            showToast('success', force ? `已强制结束并彻底删除会话「${titleText}」` : `已彻底删除会话「${titleText}」`)
          } catch (err) {
            busy = false
            cancelBtn.disabled = false
            confirmBtn.disabled = false
            forceBtn.disabled = false
            activeBtn.textContent = idleLabel
            const isRunning = err?.code === 'SESSION_RUNNING' || err?.live === true
            if (isRunning && !force) {
              errEl.textContent = '该会话当前正在运行中。如需立刻清理，请点击下方「强制结束对话并删除」。'
              errEl.style.display = 'block'
              confirmBtn.style.display = 'none'
              forceBtn.style.display = 'inline-block'
              return
            }
            const msg = err instanceof Error ? err.message : String(err)
            errEl.textContent = msg
            errEl.style.display = 'block'
            showToast('error', `删除失败：${msg}`)
          }
        }

        confirmBtn.addEventListener?.('click', () => runDelete(false))
        forceBtn.addEventListener?.('click', () => runDelete(true))

        actions.appendChild(cancelBtn)
        actions.appendChild(confirmBtn)
        actions.appendChild(forceBtn)
        card.appendChild(heading)
        card.appendChild(nameBox)
        card.appendChild(desc)
        card.appendChild(errEl)
        card.appendChild(actions)
        mask.appendChild(card)
        document.body.appendChild(mask)
        try { cancelBtn.focus?.() } catch { /* ignore */ }
        return mask
      }

      /** 侧栏右键 / `...` 菜单垃圾桶图标（优先复用官方原生图标，测试环境优雅降级）。 */
      function DeleteTrashIcon() {
        const NativeTrash = uiPrimitives?.IconTrashOutlineRegular
        if (typeof NativeTrash === 'function') {
          return React.createElement(NativeTrash, { size: 16 })
        }
        return React.createElement(
          'svg',
          {
            width: 15, height: 15, viewBox: '0 0 24 24',
            fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
            strokeLinecap: 'round', strokeLinejoin: 'round',
            'aria-hidden': 'true',
          },
          React.createElement('path', { d: 'M3 6h18' }),
          React.createElement('path', { d: 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2' }),
          React.createElement('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }),
          React.createElement('path', { d: 'M10 11v6' }),
          React.createElement('path', { d: 'M14 11v6' }),
        )
      }

      /** 把一批会话按工作区分组，真实工作区在前，未分组在后。 */
      function groupSessionItems(list) {
        const groups = new Map()
        for (const item of list) {
          const key = `${item.ungrouped ? 'u:' : 'w:'}${item.cwd || ''}`
          if (!groups.has(key)) groups.set(key, [])
          groups.get(key).push(item)
        }
        return [...groups.entries()].sort((a, b) => {
          const au = a[1][0]?.ungrouped ? 1 : 0
          const bu = b[1][0]?.ungrouped ? 1 : 0
          const acwd = a[1][0]?.cwd || ''
          const bcwd = b[1][0]?.cwd || ''
          return (au - bu) || (Number(!acwd) - Number(!bcwd))
        })
      }

      // ---------- 共享组件：分「已归档」与「工作区现有会话（默认收起）」双区块 ----------
      function CleanerPanel() {
        const [items, setItems] = React.useState(null)
        const [error, setError] = React.useState(null)
        const [busy, setBusy] = React.useState(false)
        const [confirmAllArchived, setConfirmAllArchived] = React.useState(false)
        const [confirmAllWorkspace, setConfirmAllWorkspace] = React.useState(false)
        const [confirmSelected, setConfirmSelected] = React.useState(false)
        const [confirmDeleteId, setConfirmDeleteId] = React.useState(null)
        const [confirmForceId, setConfirmForceId] = React.useState(null)
        const [selected, setSelected] = React.useState(() => new Set())
        const [workspaceOpen, setWorkspaceOpen] = React.useState(false)
        const [orphans, setOrphans] = React.useState(null)
        const [notice, setNotice] = React.useState(null)
        const [orphanDirs, setOrphanDirs] = React.useState(null)
        const [confirmDirs, setConfirmDirs] = React.useState(false)

        const refresh = React.useCallback(async () => {
          setError(null)
          try {
            const json = await api('/list')
            const list = Array.isArray(json.items) ? json.items : []
            setItems(list)
            setSelected(prev => {
              if (prev.size === 0) return prev
              const alive = new Set(list.filter(i => i.live !== true).map(i => i.id))
              const next = new Set([...prev].filter(id => alive.has(id)))
              return next.size === prev.size ? prev : next
            })
          } catch (e) { setError(e.message) }
        }, [])

        const refreshOrphans = React.useCallback(async () => {
          try {
            const json = await api('/orphans')
            setOrphans(json.items || [])
          } catch { setOrphans([]) }
        }, [])

        const refreshOrphanDirs = React.useCallback(async () => {
          try {
            const json = await api('/orphan-dirs')
            setOrphanDirs(json.items || [])
          } catch { setOrphanDirs([]) }
        }, [])

        const inflightRefreshRef = React.useRef(null)
        const suppressNextExternalRef = React.useRef(false)

        const refreshAll = React.useCallback((options = {}) => {
          if (inflightRefreshRef.current && !options.force) return inflightRefreshRef.current
          const task = Promise.all([refresh(), refreshOrphans(), refreshOrphanDirs()])
            .finally(() => {
              if (inflightRefreshRef.current === task) inflightRefreshRef.current = null
            })
          inflightRefreshRef.current = task
          return task
        }, [refresh, refreshOrphans, refreshOrphanDirs])

        React.useEffect(() => {
          void refreshAll()
          const onExternalChanged = () => {
            if (suppressNextExternalRef.current) {
              suppressNextExternalRef.current = false
              return
            }
            void refreshAll()
          }
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener(CHANGED_EVENT, onExternalChanged)
            return () => window.removeEventListener(CHANGED_EVENT, onExternalChanged)
          }
        }, [refreshAll])

        const toggleOne = (id) => {
          setConfirmSelected(false)
          setSelected(prev => {
            const next = new Set(prev)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
          })
        }

        const setGroup = (ids, on) => {
          setConfirmSelected(false)
          setSelected(prev => {
            const next = new Set(prev)
            for (const id of ids) {
              if (on) next.add(id)
              else next.delete(id)
            }
            return next
          })
        }

        const clearConfirms = () => {
          setConfirmAllArchived(false)
          setConfirmAllWorkspace(false)
          setConfirmSelected(false)
          setConfirmDeleteId(null)
          setConfirmForceId(null)
          setConfirmDirs(false)
        }

        const formatFailedSummary = (failedList) => {
          if (!Array.isArray(failedList) || failedList.length === 0) return null
          const sample = failedList.slice(0, 3).map(f => `${f.id || '未知'}: ${f.reason || '删除失败'}`).join('；')
          const more = failedList.length > 3 ? ` 等共 ${failedList.length} 项` : ''
          return `部分会话未删除（${sample}${more}）`
        }

        const removeOne = async (id, options) => {
          const force = options?.force === true
          setBusy(true); setError(null); setNotice(null)
          try {
            const payload = force ? { sessionId: id, force: true } : { sessionId: id }
            const json = await api('/delete', payload)
            if (json.deleted === false) {
              throw new Error(json.reason || '删除未完成（会话文件可能仍留在磁盘上）')
            }
            clearConfirms()
            suppressNextExternalRef.current = true
            await syncSidebarAfterDelete([id])
            suppressNextExternalRef.current = false
            setNotice(`${force ? '已强制结束并删除' : '已删除'} 1 个会话${json.fileRemoved ? '' : '（文件本就已不存在）'}${json.warning ? `；注意：${json.warning}` : ''}`)
            await refreshAll({ force: true })
          } catch (e) {
            if (e?.code === 'SESSION_RUNNING' || e?.live === true) {
              clearConfirms()
              void refreshAll({ force: true })
            }
            setError(e.message)
          }
          finally { setBusy(false) }
        }

        const removeByScope = async (scope, candidateIds, scopeLabel) => {
          setBusy(true); setError(null); setNotice(null)
          try {
            const json = await api('/delete-all', { scope })
            clearConfirms()
            const failedList = Array.isArray(json.failed) ? json.failed : []
            const failedSet = new Set(failedList.map(f => f.id))
            const deletedIds = Array.isArray(json.deletedIds)
              ? json.deletedIds
              : candidateIds.filter(id => !failedSet.has(id))
            setSelected(prev => {
              const next = new Set(prev)
              for (const id of deletedIds) next.delete(id)
              return next
            })
            suppressNextExternalRef.current = true
            await syncSidebarAfterDelete(deletedIds)
            suppressNextExternalRef.current = false
            setNotice(`已删除 ${json.deleted} 个${scopeLabel}${failedList.length ? `，${failedList.length} 个未删除` : ''}`)
            const failDetail = formatFailedSummary(failedList)
            if (failDetail) setError(failDetail)
            await refreshAll({ force: true })
          } catch (e) { setError(e.message) }
          finally { setBusy(false) }
        }

        const removeSelected = async () => {
          const ids = [...selected]
          if (ids.length === 0) return
          setBusy(true); setError(null); setNotice(null)
          try {
            const json = await api('/delete-selected', { sessionIds: ids })
            clearConfirms()
            setSelected(new Set())
            const failedList = Array.isArray(json.failed) ? json.failed : []
            const failedSet = new Set(failedList.map(f => f.id))
            const deletedIds = Array.isArray(json.deletedIds)
              ? json.deletedIds
              : ids.filter(id => !failedSet.has(id))
            suppressNextExternalRef.current = true
            await syncSidebarAfterDelete(deletedIds)
            suppressNextExternalRef.current = false
            setNotice(`已删除 ${json.deleted} 个会话${failedList.length ? `，${failedList.length} 个未删除` : ''}`)
            const failDetail = formatFailedSummary(failedList)
            if (failDetail) setError(failDetail)
            await refreshAll({ force: true })
          } catch (e) { setError(e.message) }
          finally { setBusy(false) }
        }

        const cleanOrphans = async () => {
          setBusy(true); setError(null); setNotice(null)
          try {
            const json = await api('/orphans/clean')
            suppressNextExternalRef.current = true
            await syncSidebarAfterDelete(Array.isArray(json.ids) ? json.ids : [])
            suppressNextExternalRef.current = false
            setNotice(`已从侧栏清理 ${json.pruned} 处幽灵行引用`)
            await refreshAll({ force: true })
          } catch (e) { setError(e.message) }
          finally { setBusy(false) }
        }

        const cleanOrphanDirs = async () => {
          const ids = (orphanDirs || []).map(x => x.id)
          if (ids.length === 0) return
          setBusy(true); setError(null); setNotice(null)
          try {
            const json = await api('/orphan-dirs/clean', { sessionIds: ids })
            const mb = ((json.freedBytes || 0) / 1024 / 1024).toFixed(1)
            clearConfirms()
            setNotice(`已删除 ${json.removed} 个孤立会话目录，释放 ${mb} MB`)
            await refreshAll({ force: true })
          } catch (err) { setError(err.message) }
          finally { setBusy(false) }
        }

        const e = React.createElement

        const renderGroupedList = (list) => {
          const sortedGroups = groupSessionItems(list)
          return e('div', { className: 'dsh-session-cleaner-groups' },
            sortedGroups.map(([groupKey, groupItems]) => {
              const cwd = groupItems[0]?.cwd || ''
              const groupIds = groupItems.filter(i => i.live !== true).map(i => i.id)
              const groupSelected = groupIds.filter(id => selected.has(id)).length
              const groupAll = groupSelected === groupIds.length && groupIds.length > 0
              return e('section', { key: groupKey || 'unknown', className: 'dsh-session-cleaner-group' },
                e('div', { className: 'dsh-session-cleaner-workspace', title: cwd || undefined },
                  e('input', {
                    type: 'checkbox',
                    className: 'dsh-session-cleaner-group-check',
                    checked: groupAll,
                    disabled: busy || groupIds.length === 0,
                    title: groupIds.length === 0 ? '此分组全部会话都在运行中' : '选择此分组下的全部未运行会话',
                    onChange: () => setGroup(groupIds, !groupAll),
                  }),
                  e('span', { className: 'dsh-session-cleaner-workspace-name' }, groupItems[0].ungrouped ? '未分组会话' : (groupItems[0].workspaceTitle || '原工作区未知')),
                  e('span', { className: 'dsh-session-cleaner-count' }, `${groupItems.length} 个`),
                  groupSelected > 0
                    ? e('span', { className: 'dsh-session-cleaner-count' }, `已选 ${groupSelected}`)
                    : null,
                ),
                cwd ? e('div', { className: 'dsh-session-cleaner-path', title: cwd }, cwd) : null,
                e('ul', { className: 'dsh-session-cleaner-list' },
                  groupItems.map(item => e('li', { key: item.id, className: 'dsh-session-cleaner-item' },
                    e('input', {
                      type: 'checkbox',
                      className: 'dsh-session-cleaner-item-check',
                      checked: item.live !== true && selected.has(item.id),
                      disabled: busy || item.live === true,
                      title: item.live === true ? '该会话正在运行，批量勾选已保护跳过；如需清理请点右侧「强制结束对话并删除」' : '选择这个会话',
                      onChange: () => { if (item.live !== true) toggleOne(item.id) },
                    }),
                    e('div', { className: 'dsh-session-cleaner-info' },
                      e('div', { className: 'dsh-session-cleaner-title', title: item.title || item.id },
                        item.title || '（无标题会话）'),
                      e('div', { className: 'dsh-session-cleaner-meta', title: item.id },
                        formatShortTime(item.updatedAt || item.mtimeMs) ? `${formatShortTime(item.updatedAt || item.mtimeMs)} · ` : '',
                        item.ungrouped ? '未分组' : '',
                        item.archived ? ' · 已归档' : '',
                        !item.fileExists ? ' · 文件已不存在' : '',
                        item.live ? ' · 正在运行' : '',
                        ' · ' + item.id),
                    ),
                    item.live === true
                      ? (confirmForceId === item.id
                          ? e('span', { className: 'dsh-session-cleaner-force-confirm' },
                              e('button', {
                                className: 'dsh-session-cleaner-btn danger dsh-sc-modal-force',
                                disabled: busy,
                                'data-cleaner-force-confirm': item.id,
                                onClick: () => removeOne(item.id, { force: true }),
                              }, busy ? '结束中…' : '确认强制结束并删除'),
                              ' ',
                              e('button', {
                                className: 'dsh-session-cleaner-btn',
                                disabled: busy,
                                onClick: () => clearConfirms(),
                              }, '取消'),
                            )
                          : e('button', {
                              className: 'dsh-session-cleaner-btn danger',
                              disabled: busy,
                              'data-cleaner-force-btn': item.id,
                              title: '该对话正在运行，点击可先强制结束它再彻底删除',
                              onClick: () => { clearConfirms(); setConfirmForceId(item.id) },
                            }, '强制结束对话并删除'))
                      : (confirmDeleteId === item.id
                          ? e('span', { className: 'dsh-session-cleaner-force-confirm' },
                              e('button', {
                                className: 'dsh-session-cleaner-btn danger',
                                disabled: busy,
                                'data-cleaner-delete-confirm': item.id,
                                onClick: () => removeOne(item.id),
                              }, busy ? '删除中…' : '确认删除'),
                              ' ',
                              e('button', {
                                className: 'dsh-session-cleaner-btn',
                                disabled: busy,
                                'data-cleaner-delete-cancel': item.id,
                                onClick: () => clearConfirms(),
                              }, '取消'),
                            )
                          : e('button', {
                              className: 'dsh-session-cleaner-btn',
                              disabled: busy,
                              'data-cleaner-delete-btn': item.id,
                              title: '彻底删除（点击后需再次确认，连同磁盘文件一起删）',
                              onClick: () => { clearConfirms(); setConfirmDeleteId(item.id) },
                            }, '删除')),
                  )),
                ),
              )
            }),
          )
        }

        const orphanBlock = (orphans && orphans.length > 0)
          ? e('div', { className: 'dsh-session-cleaner-orphans' },
              e('div', { className: 'dsh-session-cleaner-orphan-head' },
                e('span', null, `侧栏幽灵行 ${orphans.length} 个`),
                e('button', { className: 'dsh-session-cleaner-btn', disabled: busy, onClick: cleanOrphans }, '清理幽灵行'),
              ),
              e('div', { className: 'dsh-session-cleaner-orphan-desc' },
                '这些会话的文件已经被删掉了，但侧栏的缓存还在（DSH 重启会照缓存把它们重建出来）。'),
              e('ul', { className: 'dsh-session-cleaner-list' },
                orphans.map(o => e('li', { key: o.id, className: 'dsh-session-cleaner-item' },
                  e('div', { className: 'dsh-session-cleaner-info' },
                    e('div', { className: 'dsh-session-cleaner-title', title: o.id }, o.id),
                    e('div', { className: 'dsh-session-cleaner-meta' }, o.workspaceTitle || o.workspacePath || (o.source === 'projcache' ? '仅剩侧栏缓存' : '未知工作区')),
                  ),
                )),
              ),
            )
          : null

        const dirsBlock = (orphanDirs && orphanDirs.length > 0)
          ? e('div', { className: 'dsh-session-cleaner-orphans' },
              e('div', { className: 'dsh-session-cleaner-orphan-head' },
                e('span', null, `孤立会话目录 ${orphanDirs.length} 个（共 ${(orphanDirs.reduce((a, x) => a + (x.bytes || 0), 0) / 1024 / 1024).toFixed(1)} MB）`),
                !confirmDirs
                  ? e('button', { className: 'dsh-session-cleaner-btn danger', disabled: busy, onClick: () => { clearConfirms(); setConfirmDirs(true) } }, '清理')
                  : e('span', null,
                      e('button', { className: 'dsh-session-cleaner-btn danger', disabled: busy, onClick: cleanOrphanDirs },
                        busy ? '删除中…' : '确认删除'),
                      ' ',
                      e('button', { className: 'dsh-session-cleaner-btn', disabled: busy, onClick: () => clearConfirms() }, '取消'),
                    ),
              ),
              e('div', { className: 'dsh-session-cleaner-orphan-desc' },
                '这些会话的文件还在磁盘上，但侧栏和归档都不再引用它们——界面上看不见，却一直占着空间。'),
              e('ul', { className: 'dsh-session-cleaner-list' },
                orphanDirs.map(o => e('li', { key: `${o.cwdEncoded || ''}:${o.id}`, className: 'dsh-session-cleaner-item' },
                  e('div', { className: 'dsh-session-cleaner-info' },
                    e('div', { className: 'dsh-session-cleaner-title', title: o.id }, o.id),
                    e('div', { className: 'dsh-session-cleaner-meta' }, `${(o.bytes / 1024).toFixed(1)} KB · ${o.files} 个文件`),
                  ),
                )),
              ),
            )
          : null

        if (items === null) {
          return e('div', { className: 'dsh-session-cleaner' },
            error
              ? e('div', { className: 'dsh-session-cleaner-error' },
                  `加载失败：${error} `,
                  e('button', { className: 'dsh-session-cleaner-btn', disabled: busy, onClick: () => void refreshAll({ force: true }) }, '重试'),
                )
              : '加载中…',
          )
        }
        if (items.length === 0) {
          return e('div', { className: 'dsh-session-cleaner' },
            e('div', null, '这台机器上没有任何会话记录。'),
            error ? e('div', { className: 'dsh-session-cleaner-error' }, error) : null,
            notice ? e('div', { className: 'dsh-session-cleaner-notice' }, notice) : null,
            orphanBlock,
            dirsBlock,
          )
        }

        const archivedItems = items.filter(i => i.archived === true)
        const workspaceItems = items.filter(i => i.archived !== true)
        const archivedDeletableIds = archivedItems.filter(i => i.live !== true).map(i => i.id)
        const workspaceDeletableIds = workspaceItems.filter(i => i.live !== true).map(i => i.id)
        const archivedAllSelected = archivedDeletableIds.length > 0 && archivedDeletableIds.every(id => selected.has(id))
        const workspaceAllSelected = workspaceDeletableIds.length > 0 && workspaceDeletableIds.every(id => selected.has(id))
        const workspaceUngroupedCount = workspaceItems.filter(i => i.ungrouped).length
        const selectedCount = selected.size

        return e('div', { className: 'dsh-session-cleaner' },
          // 勾选后的全局操作条（只要在任一分区勾选了会话即出现）
          selectedCount > 0
            ? e('div', { className: 'dsh-session-cleaner-selection' },
                e('span', null, `已选 ${selectedCount} 个`),
                !confirmSelected
                  ? e('span', { className: 'dsh-session-cleaner-selection-actions' },
                      e('button', { className: 'dsh-session-cleaner-btn danger', disabled: busy, onClick: () => { clearConfirms(); setConfirmSelected(true) } },
                        `彻底删除选中的 ${selectedCount} 个`),
                      e('button', { className: 'dsh-session-cleaner-btn', disabled: busy, onClick: () => { setSelected(new Set()); clearConfirms() } }, '清空选择'),
                    )
                  : e('span', { className: 'dsh-session-cleaner-selection-actions' },
                      e('span', { className: 'dsh-session-cleaner-warn' }, `确认删除这 ${selectedCount} 个？不可恢复。`),
                      e('button', { className: 'dsh-session-cleaner-btn danger', disabled: busy, onClick: removeSelected },
                        busy ? '删除中…' : '确认删除'),
                      e('button', { className: 'dsh-session-cleaner-btn', disabled: busy, onClick: () => clearConfirms() }, '取消'),
                    ),
              )
            : null,

          error ? e('div', { className: 'dsh-session-cleaner-error' }, error) : null,
          notice ? e('div', { className: 'dsh-session-cleaner-notice' }, notice) : null,
          orphanBlock,
          dirsBlock,

          // ── 功能区 1：清理已归档会话（默认展开） ──
          e('section', { className: 'dsh-session-cleaner-card', 'data-cleaner-section': 'archived' },
            e('div', { className: 'dsh-session-cleaner-head' },
              e('label', { className: 'dsh-session-cleaner-checkall' },
                e('input', {
                  type: 'checkbox',
                  checked: archivedAllSelected,
                  disabled: busy || archivedDeletableIds.length === 0,
                  onChange: () => setGroup(archivedDeletableIds, !archivedAllSelected),
                }),
                e('span', { className: 'dsh-session-cleaner-section-title' }, `清理已归档会话（${archivedItems.length} 个）`),
              ),
              !confirmAllArchived
                ? e('button', {
                    className: 'dsh-session-cleaner-btn danger',
                    disabled: busy || archivedDeletableIds.length === 0,
                    onClick: () => { clearConfirms(); setConfirmAllArchived(true) },
                  }, '彻底删除全部已归档')
                : e('span', { className: 'dsh-session-cleaner-selection-actions' },
                    e('span', { className: 'dsh-session-cleaner-warn' }, `将彻底删除全部 ${archivedDeletableIds.length} 个已归档会话，不可恢复。`),
                    e('button', {
                      className: 'dsh-session-cleaner-btn danger',
                      disabled: busy,
                      onClick: () => removeByScope('archived', archivedDeletableIds, '已归档会话'),
                    }, busy ? '删除中…' : '确认清空已归档'),
                    ' ',
                    e('button', { className: 'dsh-session-cleaner-btn', disabled: busy, onClick: () => clearConfirms() }, '取消'),
                  ),
            ),
            archivedItems.length === 0
              ? e('div', { className: 'dsh-session-cleaner-empty' }, '暂无已归档会话。')
              : renderGroupedList(archivedItems),
          ),

          // ── 功能区 2：清理工作区现有会话（默认收起） ──
          e('section', { className: 'dsh-session-cleaner-card', 'data-cleaner-section': 'workspace' },
            e('button', {
              type: 'button',
              className: 'dsh-session-cleaner-collapse-head',
              'data-cleaner-toggle': 'workspace',
              'aria-expanded': workspaceOpen,
              onClick: () => setWorkspaceOpen(v => !v),
            },
              e('span', { className: 'dsh-session-cleaner-chevron', 'aria-hidden': 'true' }, workspaceOpen ? '▾' : '▸'),
              e('span', { className: 'dsh-session-cleaner-section-title' },
                `清理工作区现有会话（${workspaceItems.length} 个` + (workspaceUngroupedCount > 0 ? `，含未分组 ${workspaceUngroupedCount} 个` : '') + '）'),
              e('span', { className: 'dsh-session-cleaner-collapse-hint' }, workspaceOpen ? '点击收起' : '默认收起 · 点击展开'),
            ),
            workspaceOpen
              ? e('div', { className: 'dsh-session-cleaner-collapse-body' },
                  e('div', { className: 'dsh-session-cleaner-head' },
                    e('label', { className: 'dsh-session-cleaner-checkall' },
                      e('input', {
                        type: 'checkbox',
                        checked: workspaceAllSelected,
                        disabled: busy || workspaceDeletableIds.length === 0,
                        onChange: () => setGroup(workspaceDeletableIds, !workspaceAllSelected),
                      }),
                      e('span', null, `全选工作区未运行会话（可删 ${workspaceDeletableIds.length} 个）`),
                    ),
                    !confirmAllWorkspace
                      ? e('button', {
                          className: 'dsh-session-cleaner-btn danger',
                          disabled: busy || workspaceDeletableIds.length === 0,
                          onClick: () => { clearConfirms(); setConfirmAllWorkspace(true) },
                        }, '彻底删除全部工作区未运行会话')
                      : e('span', { className: 'dsh-session-cleaner-selection-actions' },
                          e('span', { className: 'dsh-session-cleaner-warn' }, `将彻底删除工作区中所有未运行的现有会话（含未归档，共 ${workspaceDeletableIds.length} 个），不可恢复。`),
                          e('button', {
                            className: 'dsh-session-cleaner-btn danger',
                            disabled: busy,
                            onClick: () => removeByScope('workspace', workspaceDeletableIds, '工作区未运行会话'),
                          }, busy ? '删除中…' : '确认删除全部'),
                          ' ',
                          e('button', { className: 'dsh-session-cleaner-btn', disabled: busy, onClick: () => clearConfirms() }, '取消'),
                        ),
                  ),
                  workspaceItems.length === 0
                    ? e('div', { className: 'dsh-session-cleaner-empty' }, '当前工作区暂无可清理会话。')
                    : renderGroupedList(workspaceItems),
                )
              : null,
          ),
        )
      }

      // ---------- 设置页 ----------
      function SessionCleanerSettings() {
        const e = React.createElement
        return e('section', { className: 'dsh-session-cleaner-settings' },
          e('p', { className: 'dsh-session-cleaner-desc' },
            '分为「清理已归档会话」与「清理工作区现有会话（含未归档对话）」两块：工作区区域初始收起防误删，可随时点开查看。正在运行的会话在批量清理中默认受保护跳过，如需立刻清理可点该行右侧「强制结束对话并删除」。已删除的内容不可恢复。'),
          e(CleanerPanel),
        )
      }

      // ---------- 样式（优先复用官方 --dsw-* 语义 Token，兼顾深/浅色对比度与窄屏自适应） ----------
      const CSS = `
        .dsh-session-cleaner { font-size: 12px; display: flex; flex-direction: column; gap: 12px; }
        .dsh-session-cleaner-card {
          padding: 11px 13px; border-radius: 9px;
          border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.28));
          background: rgba(127,127,127,0.04);
        }
        .dsh-session-cleaner-section-title { font-size: 13px; font-weight: 600; }
        .dsh-session-cleaner-empty { color: var(--dsw-alias-label-secondary, inherit); opacity: 0.78; font-size: 12px; padding: 6px 2px 2px; }
        .dsh-session-cleaner-collapse-head {
          width: 100%; display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 2px 0;
          border: none; background: transparent; color: inherit; cursor: pointer; text-align: left;
        }
        .dsh-session-cleaner-collapse-head:hover { opacity: 0.9; }
        .dsh-session-cleaner-chevron { font-size: 12px; opacity: 0.78; width: 12px; text-align: center; }
        .dsh-session-cleaner-collapse-hint { margin-left: auto; font-size: 11px; color: var(--dsw-alias-label-secondary, inherit); opacity: 0.78; }
        .dsh-session-cleaner-collapse-body { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.20)); }
        .dsh-session-cleaner-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; }
        .dsh-session-cleaner-groups { padding-right: 4px; }
        .dsh-session-cleaner-group { margin: 12px 0 16px; }
        .dsh-session-cleaner-workspace { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; font-size: 13px; font-weight: 600; }
        .dsh-session-cleaner-count { color: var(--dsw-alias-label-secondary, inherit); opacity: 0.78; font-size: 11px; font-weight: 500; }
        .dsh-session-cleaner-path { margin-top: 3px; color: var(--dsw-alias-label-secondary, inherit); opacity: 0.74; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
        .dsh-session-cleaner-list { list-style: none; margin: 4px 0 0; padding: 0; }
        .dsh-session-cleaner-item { display: flex; align-items: center; flex-wrap: wrap; column-gap: 12px; row-gap: 6px; padding: 7px 0 7px 12px; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.16)); }
        .dsh-session-cleaner-info { min-width: 160px; flex: 1 1 180px; overflow: hidden; }
        .dsh-session-cleaner-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
        .dsh-session-cleaner-meta { margin-top: 3px; color: var(--dsw-alias-label-secondary, inherit); opacity: 0.80; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
        .dsh-session-cleaner-btn {
          border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.36)); background: transparent; color: inherit;
          border-radius: 5px; padding: 3px 9px; font-size: 12px; cursor: pointer; flex: none;
        }
        .dsh-session-cleaner-btn:hover:not(:disabled) { background: rgba(127,127,127,0.15); }
        .dsh-session-cleaner-btn:disabled { opacity: 0.45; cursor: not-allowed; }
        .dsh-session-cleaner-btn.danger { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 55%, transparent); color: var(--dsw-alias-state-error-primary, #dc2626); }
        .dsh-session-cleaner-btn.danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger, rgba(220,38,38,0.14)); }
        .dsh-session-cleaner-error { color: var(--dsw-alias-state-error-primary, #dc2626); margin: 2px 0; line-height: 1.45; word-break: break-word; }
        .dsh-session-cleaner-desc { color: var(--dsw-alias-label-secondary, inherit); opacity: 0.84; font-size: 12px; margin: 4px 0 12px; line-height: 1.55; }
        .dsh-session-cleaner-settings { padding: 4px 0; }
        .dsh-session-cleaner-selection {
          position: sticky; top: 0; z-index: 4;
          display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
          padding: 7px 10px; border-radius: 6px;
          background: var(--dsw-alias-bg-layer-2, var(--dsw-specific-menu, #1f2228));
          color: var(--dsw-alias-label-primary, inherit);
          border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.34));
          box-shadow: 0 4px 12px rgba(0,0,0,0.16);
        }
        .dsh-session-cleaner-selection-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-left: auto; }
        .dsh-session-cleaner-warn { font-size: 11px; color: var(--dsw-alias-state-error-primary, #dc2626); }
        .dsh-session-cleaner-notice { font-size: 11.5px; color: var(--dsw-alias-label-primary, inherit); opacity: 0.88; margin: 2px 0; }
        .dsh-session-cleaner-checkall { display: flex; align-items: center; gap: 7px; cursor: pointer; }
        .dsh-session-cleaner-group-check, .dsh-session-cleaner-item-check { margin: 0; cursor: pointer; flex: none; }
        .dsh-session-cleaner-group-check:disabled, .dsh-session-cleaner-item-check:disabled { opacity: 0.40; cursor: not-allowed; }
        .dsh-session-cleaner-orphans {
          padding: 9px 11px; border-radius: 7px;
          border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 45%, transparent); background: var(--dsw-alias-interactive-bg-hover-danger, rgba(220,38,38,0.08));
        }
        .dsh-session-cleaner-orphan-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; font-weight: 600; }
        .dsh-session-cleaner-orphan-desc { font-size: 11px; color: var(--dsw-alias-label-secondary, inherit); opacity: 0.82; margin: 5px 0 2px; }
        /* 侧栏删除磨砂确认弹窗与 Toast */
        .dsh-sc-modal-mask {
          position: fixed; inset: 0; z-index: 99990;
          display: flex; align-items: center; justify-content: center; padding: 16px;
          background: var(--dsw-alias-bg-mask-1, rgba(0,0,0,0.48)); backdrop-filter: blur(3px);
        }
        .dsh-sc-modal-card {
          width: min(410px, calc(100vw - 32px)); max-height: 90vh; overflow-y: auto; box-sizing: border-box;
          padding: 18px 20px 16px; border-radius: 14px;
          background: var(--dsw-alias-bg-layer-2, var(--dsw-specific-menu, #1f2228));
          color: var(--dsw-alias-label-primary, inherit);
          border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.32));
          box-shadow: 0 20px 54px rgba(0,0,0,0.38);
          display: flex; flex-direction: column; gap: 11px;
        }
        .dsh-sc-modal-title { font-size: 15px; font-weight: 600; }
        .dsh-sc-modal-target {
          font-size: 13px; font-weight: 500; padding: 7px 10px; border-radius: 8px;
          background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .dsh-sc-modal-desc { font-size: 12.5px; line-height: 1.55; color: var(--dsw-alias-label-secondary, inherit); opacity: 0.85; }
        .dsh-sc-modal-error { font-size: 12px; color: var(--dsw-alias-state-error-primary, #dc2626); line-height: 1.45; }
        .dsh-sc-modal-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 4px; }
        .dsh-sc-modal-confirm { background: var(--dsw-alias-interactive-bg-hover-danger, rgba(220,38,38,0.14)); font-weight: 500; }
        .dsh-sc-modal-force { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 20%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 75%, transparent); color: var(--dsw-alias-state-error-primary, #dc2626); font-weight: 600; }
        .dsh-sc-modal-force:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 30%, transparent); }
        .dsh-session-cleaner-force-confirm { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; flex: none; }
        .dsh-sc-toast-root {
          position: fixed; top: 44px; right: 16px; z-index: 99995;
          display: flex; flex-direction: column; gap: 8px; pointer-events: none;
        }
        .dsh-sc-toast {
          pointer-events: auto; max-width: 360px; padding: 9px 13px; border-radius: 10px;
          font-size: 12.5px; line-height: 1.45;
          background: var(--dsw-alias-bg-layer-2, var(--dsw-specific-menu, rgba(28,30,36,0.96)));
          color: var(--dsw-alias-label-primary, inherit);
          border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.32));
          box-shadow: 0 10px 28px rgba(0,0,0,0.30);
        }
        .dsh-sc-toast.is-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 55%, transparent); color: var(--dsw-alias-state-error-primary, #dc2626); }
      `

      function insertStyle(css) {
        if (typeof document === 'undefined') return function () {}
        const prev = document.querySelector('style[data-plugin="dsh-session-cleaner"]')
        if (prev) { prev.textContent = css; return function () { prev.remove() } }
        const tag = document.createElement('style')
        tag.setAttribute('data-plugin', 'dsh-session-cleaner')
        tag.textContent = css
        document.head.appendChild(tag)
        return function () { tag.remove() }
      }

      exports.inject = ['slots']

      exports.__test = {
        syncSidebarAfterDelete,
        deleteSingleSessionAndSync,
        openSidebarDeleteDialog,
        setSessionsSvc: (svc) => { sessionsSvc = svc },
      }

      exports.apply = function (ctx) {
        debug('client apply 已执行')

        // 先尝试同步获取 sessions，同时通过 ctx.inject 订阅异步就绪的官方 sessions 服务。
        const immediateSessions = ctx.get?.('sessions') ?? ctx.sessions ?? null
        if (immediateSessions) sessionsSvc = immediateSessions
        ctx.inject?.(['sessions'], function (sScope) {
          if (sScope?.sessions) sessionsSvc = sScope.sessions
        })

        ctx.effect(function () {
          const disposeStyle = insertStyle(CSS)
          return function () {
            disposeStyle()
            try { activeModalCleanup?.() } catch { /* ignore */ }
          }
        })

        ctx.inject(['slots'], function (scope) {
          const slots = scope.slots
          if (!slots) {
            console.warn('[dsh-session-cleaner] slots 服务不可用')
            return
          }

          // A. 设置页：settings.section（拆分为「已归档会话（默认展开）」与「工作区现有会话（默认收起）」）
          slots.inject('settings.section', function () {
            return slots.register(
              { name: 'settings.section', id: 'session-cleaner', order: 220, label: function () { return '会话清理' } },
              SessionCleanerSettings,
            )
          })

          // B. 侧栏会话右键 / `...` 菜单垃圾桶图标
          slots.inject('contextMenu.icon', function () {
            return slots.register(
              { name: 'contextMenu.icon', key: 'dsh-session-cleaner.delete' },
              DeleteTrashIcon,
            )
          })
        })

        // C. 侧栏会话右键 / `...` 菜单项：跟在官方「归档会话」(order 600) 正下方，原生红色危险样式
        ctx.inject?.(['contextMenus'], function (menuScope) {
          const contextMenus = menuScope?.contextMenus
          if (!contextMenus || typeof contextMenus.register !== 'function') return
          const regEffect = typeof menuScope.effect === 'function' ? menuScope.effect.bind(menuScope) : ctx.effect.bind(ctx)
          regEffect(function () {
            return contextMenus.register({
              id: 'dsh-session-cleaner.delete-session',
              target: 'session',
              order: 700,
              resolve: function (target) {
                if (!target || typeof target.sessionId !== 'string' || !target.sessionId) return []
                return [{
                  id: 'dsh-session-cleaner-delete',
                  label: '彻底删除会话',
                  icon: { key: 'dsh-session-cleaner.delete' },
                  danger: true,
                  afterContent: true,
                  run: function () {
                    openSidebarDeleteDialog({
                      sessionId: target.sessionId,
                      displayTitle: target.displayTitle || target.sessionId,
                    })
                  },
                }]
              },
            })
          }, 'dsh-session-cleaner: session context menu delete')
        })
      }

      return module.exports
    },
  })
})();
