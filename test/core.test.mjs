import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeCwd, decodeCwd, sessionDir, dshHome } from '../src/host.js'

// ── encodeCwd / decodeCwd：路径编码与跨平台还原 ──

test('encodeCwd: Windows 路径（严格对齐官方 ~XXXX 转义规则）', () => {
  assert.equal(encodeCwd('D:\\workspace'), '--D-workspace--')
  assert.equal(encodeCwd('C:\\Users\\alice\\Desktop\\test'), '--C-Users-alice-Desktop-test--')
  assert.equal(encodeCwd('C:\\Users\\alice\\Desktop\\demo(1)'), '--C-Users-alice-Desktop-demo~00281~0029--')
})

test('encodeCwd / decodeCwd: macOS/Linux POSIX 路径与带短横线目录名', () => {
  assert.equal(encodeCwd('/home/user/project'), '--home-user-project--')
  assert.equal(encodeCwd('/Users/alice/my-app'), '--Users-alice-my-app--')
  assert.equal(encodeCwd('/'), '--root--')
  assert.equal(decodeCwd('--home-user-project--'), '/home/user/project')
  assert.equal(decodeCwd('--root--'), '/')
  // 提供 knownPaths 时带短横线目录名 100% 无损还原
  assert.equal(
    decodeCwd('--Users-alice-my-app--', { knownPaths: ['/Users/alice/my-app', '/Users/bob/other'] }),
    '/Users/alice/my-app',
  )
  assert.equal(
    decodeCwd('--D-my-work-app--', { knownPaths: ['D:\\my-work-app'] }),
    'D:\\my-work-app',
  )
})

test('encodeCwd: 混合分隔符', () => {
  assert.equal(encodeCwd('D:\\foo/bar\\baz'), '--D-foo-bar-baz--')
})

// ── sessionDir：会话文件路径 ──

test('sessionDir: 拼接正确路径', () => {
  const dir = sessionDir('C:\\Users\\alice\\.dsh', 'D:\\workspace', 'session-abc')
  assert.ok(dir.includes('sessions'))
  assert.ok(dir.includes('--D-workspace--'))
  assert.ok(dir.includes('session-abc'))
})

// ── dshHome：DSH 家目录 ──

test('dshHome: 返回 .dsh 路径', () => {
  const prev = process.env.DSH_HOME
  delete process.env.DSH_HOME
  try {
    const home = dshHome()
    assert.ok(home.endsWith('.dsh'))
    assert.ok(home.length > 5)
  } finally {
    if (prev !== undefined) process.env.DSH_HOME = prev
  }
})

// ── listAll / deleteArchived / deleteArchivedBatch：需要 mock ctx，另开 host.test.mjs 测 ──
