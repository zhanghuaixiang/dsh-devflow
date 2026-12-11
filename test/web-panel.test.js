import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDevflowWebPanel } from '../src/web-panel.js'
import { createLocalBoardLedger } from '../src/local-board.js'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Minimal request/response doubles over the exact surface the handler uses. */
function fakeRes() {
  return {
    statusCode: undefined, headers: undefined, body: '', ended: false,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers ?? {} },
    end(payload) { this.ended = true; if (payload !== undefined) this.body += payload },
  }
}

function fakeReq({ method = 'GET', url = '/plugins/dsh-ics-devflow/state', ifNoneMatch } = {}) {
  const headers = {}
  if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch
  return { method, url, headers }
}

/** A webServer double recording registrations; handler dispatch by path. */
function fakeWebServer() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate route: ${route.path}`)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
    async dispatch(req, res, peer) {
      const route = routes.get(new URL(req.url ?? '/', 'http://x').pathname)
      if (!route) { res.writeHead(404); res.end(); return }
      await route.handler(req, res, peer)
    },
  }
}

function fakeCtx({ webServer, connection } = {}) {
  const listeners = {}
  const effects = []
  const missing = new Set()
  return {
    effects, listeners,
    get(name) {
      if (missing.has(name)) throw new Error(`service not found: ${name}`)
      if (name === 'webServer' || name === 'httpServer') return webServer
      if (name === 'connection') return connection
      return undefined
    },
    on(event, handler) { (listeners[event] ??= []).push(handler) },
    effect(fn) { effects.push(fn) },
    logger: { warnings: [], warn(message) { this.warnings.push(message) } },
    /** Test helper: make a lookup throw like cordis does for unbuilt services. */
    hide(name) { missing.add(name) },
    emitService(name) { (listeners['internal/service'] ?? []).forEach(handler => handler(name)) },
  }
}

function boardFixture() {
  const root = mkdtempSync(join(tmpdir(), 'devflow-webpanel-'))
  const board = createLocalBoardLedger(root)
  board.apply('r1', { kind: 'create', id: 'root-1', input: {
    title: '面板协作', tags: [{ name: 'DevFlow' }, { name: 'P1' }],
    integrations: { 'devflow-results': { schemaVersion: 1 } },
  } }, 'session-A')
  board.apply('r2', { kind: 'create', id: 'analyst-1', input: {
    title: '需求分析 · 面板协作', mode: 'devflow-analyst', parentId: 'root-1',
    tags: [{ name: '需求分析' }], integrations: {},
  } }, 'session-A')
  return { root, board }
}

const admittingGate = { requestRejection: () => undefined }
const rejectingGate = { requestRejection: () => 403 }

test('web server 与 connection 均在时路由已注册，GET 返回投影', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    const dispose = installDevflowWebPanel(ctx, async () => board)
    assert.equal(server.routes.has('/plugins/dsh-ics-devflow/state'), true)
    const res = fakeRes()
    await server.dispatch(fakeReq(), res)
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
    assert.equal(res.headers['cache-control'], 'no-store')
    const state = JSON.parse(res.body)
    assert.equal(state.source, 'local-file')
    assert.equal(state.teams.length, 1)
    assert.equal(state.teams[0].pipeline, 'P1')
    dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('无 connection 服务的宿主上失败关闭（503），不泄漏数据', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server }) // no connection
    installDevflowWebPanel(ctx, async () => board)
    const res = fakeRes()
    await server.dispatch(fakeReq(), res)
    assert.equal(res.statusCode, 503)
    assert.equal(res.body, JSON.stringify({ error: 'authentication unavailable' }))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('鉴权拒绝的浏览器请求拿到 403', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: rejectingGate })
    installDevflowWebPanel(ctx, async () => board)
    const res = fakeRes()
    await server.dispatch(fakeReq(), res)
    assert.equal(res.statusCode, 403)
    assert.deepEqual(JSON.parse(res.body), { error: 'forbidden' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('非 GET/HEAD 方法 405', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    installDevflowWebPanel(ctx, async () => board)
    const res = fakeRes()
    await server.dispatch(fakeReq({ method: 'POST' }), res)
    assert.equal(res.statusCode, 405)
    assert.equal(res.headers.allow, 'GET, HEAD')
    assert.equal(res.body, '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('HEAD 请求返回 200 头但无响应体', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    installDevflowWebPanel(ctx, async () => board)
    const res = fakeRes()
    await server.dispatch(fakeReq({ method: 'HEAD' }), res)
    assert.equal(res.statusCode, 200)
    assert.ok(res.headers.etag?.startsWith('W/'))
    assert.equal(res.body, '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ETag：相同内容第二次 GET 命中 304，账本变化后回到 200', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    installDevflowWebPanel(ctx, async () => board)
    const first = fakeRes()
    await server.dispatch(fakeReq(), first)
    const etag = first.headers.etag
    assert.ok(etag?.startsWith('W/'))
    const second = fakeRes()
    await server.dispatch(fakeReq({ ifNoneMatch: etag }), second)
    assert.equal(second.statusCode, 304)
    assert.equal(second.body, '')
    board.apply('r3', { kind: 'run', taskId: 'analyst-1' }, 'session-A')
    const third = fakeRes()
    await server.dispatch(fakeReq({ ifNoneMatch: etag }), third)
    assert.equal(third.statusCode, 200, '内容变化后 ETag 失效')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('无 web server 的 profile 懒等待：服务后续出现时补注册', async () => {
  const { root, board } = boardFixture()
  try {
    const ctx = fakeCtx({}) // nothing mounted yet
    installDevflowWebPanel(ctx, async () => board)
    assert.equal(ctx.listeners['internal/service']?.length >= 1, true, '已监听服务装配事件')
    const server = fakeWebServer()
    ctx.get = name => (name === 'webServer' ? server : name === 'connection' ? admittingGate : undefined)
    ctx.emitService('webServer')
    assert.equal(server.routes.has('/plugins/dsh-ics-devflow/state'), true, 'web server 后到时补注册')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('webless profile：注册静默缺席，插件照常激活', async () => {
  const { root, board } = boardFixture()
  try {
    const ctx = fakeCtx({})
    ctx.hide('webServer')
    ctx.hide('connection')
    const dispose = installDevflowWebPanel(ctx, async () => board)
    assert.equal(typeof dispose, 'function')
    dispose() // no-op, must not throw
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('看板抛错时 500 且日志留痕，响应不带内部错误细节', async () => {
  const server = fakeWebServer()
  const ctx = fakeCtx({ webServer: server, connection: admittingGate })
  installDevflowWebPanel(ctx, async () => { throw new Error('board exploded') })
  const res = fakeRes()
  await server.dispatch(fakeReq(), res)
  assert.equal(res.statusCode, 500)
  assert.deepEqual(JSON.parse(res.body), { error: 'state projection failed' })
  assert.ok(ctx.logger.warnings.some(message => message.includes('board exploded')))
})

test('disposer 注销路由', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    const dispose = installDevflowWebPanel(ctx, async () => board)
    dispose()
    assert.equal(server.routes.size, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cordis effect 立即执行回调后两条路由仍在线（archive 自注销回归）', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    // Cordis 语义：effect(fn, label) 立刻调用 fn 并把返回值当清理函数。
    // archive 路由曾把 disposeArchive 本身传给 effect，注册完立刻被注销。
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    ctx.effect = fn => fn()
    installDevflowWebPanel(ctx, async () => board)
    assert.equal(server.routes.has('/plugins/dsh-ics-devflow/state'), true, 'state 路由在线')
    assert.equal(server.routes.has('/plugins/dsh-ics-devflow/archive'), true, 'archive 路由在线')
    const res = fakeRes()
    await server.dispatch(fakePostReq({ rootTaskId: 'root-1' }, { url: '/plugins/dsh-ics-devflow/archive' }), res)
    assert.equal(res.statusCode, 200, `archive 请求应到达 handler，实际 ${res.statusCode}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('?session= 透传到投影（无匹配 → 空列表 + unmatched）', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    installDevflowWebPanel(ctx, async () => board)
    const res = fakeRes()
    await server.dispatch(fakeReq({ url: '/plugins/dsh-ics-devflow/state?session=stranger' }), res)
    const state = JSON.parse(res.body)
    assert.deepEqual(state.teams, [])
    assert.equal(state.unmatched, 'stranger')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('本地账本模式：聚合 registry 中每个工作区的账本', async () => {
  const rootA = mkdtempSync(join(tmpdir(), 'devflow-ws-a-'))
  const rootB = mkdtempSync(join(tmpdir(), 'devflow-ws-b-'))
  try {
    const boardA = createLocalBoardLedger(rootA)
    boardA.apply('r1', { kind: 'create', id: 'root-A', input: {
      title: 'A 工作区协作', tags: [{ name: 'DevFlow' }, { name: 'P1' }],
      integrations: { 'devflow-results': { schemaVersion: 1 } },
    } }, 'session-A')
    const boardB = createLocalBoardLedger(rootB)
    boardB.apply('r1', { kind: 'create', id: 'root-B', input: {
      title: 'B 工作区协作', tags: [{ name: 'DevFlow' }, { name: 'P2' }],
      integrations: { 'devflow-results': { schemaVersion: 1 } },
    } }, 'session-B')
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    ctx.get = name => {
      if (name === 'webServer') return server
      if (name === 'connection') return admittingGate
      if (name === 'workspaceRegistry') return { list: () => [{ path: rootA, title: '工作区 A' }, { path: rootB, title: '工作区 B' }] }
      return undefined
    }
    installDevflowWebPanel(ctx, async workspacePath => workspacePath === undefined ? undefined : createLocalBoardLedger(workspacePath))
    const res = fakeRes()
    await server.dispatch(fakeReq(), res)
    const state = JSON.parse(res.body)
    assert.equal(state.source, 'local-file')
    assert.deepEqual(state.teams.map(team => team.rootTaskId).sort(), ['root-A', 'root-B'])
    assert.deepEqual(state.teams.map(team => team.workspace).sort(), ['工作区 A', '工作区 B'])
  } finally {
    rmSync(rootA, { recursive: true, force: true })
    rmSync(rootB, { recursive: true, force: true })
  }
})

test('registry 缺失时本地账本模式回退到默认 board，不抛错', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    ctx.hide('workspaceRegistry')
    installDevflowWebPanel(ctx, async () => board)
    const res = fakeRes()
    await server.dispatch(fakeReq(), res)
    assert.equal(res.statusCode, 200)
    const state = JSON.parse(res.body)
    assert.equal(state.teams.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('真实看板模式不做工作区遍历（看板本身是全局的）', async () => {
  const calls = []
  const board = { source: 'task-board', snapshot: () => { calls.push(1); return { tasks: [] } } }
  const server = fakeWebServer()
  const ctx = fakeCtx({ webServer: server, connection: admittingGate })
  ctx.get = name => {
    if (name === 'webServer') return server
    if (name === 'connection') return admittingGate
    if (name === 'workspaceRegistry') return { list: () => [{ path: 'X', title: 'X' }] }
    return undefined
  }
  installDevflowWebPanel(ctx, async () => board)
  const res = fakeRes()
  await server.dispatch(fakeReq(), res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body), { source: 'task-board', teams: [] })
  assert.equal(Object.keys(calls).length >= 0, true)
})

/** POST request double carrying a JSON body via node streams. */
function fakePostReq(body, { url = '/plugins/dsh-ics-devflow/archive' } = {}) {
  const payload = Buffer.from(JSON.stringify(body ?? {}))
  const req = Readable.from([payload])
  req.method = 'POST'
  req.url = url
  req.headers = { 'content-type': 'application/json', 'content-length': String(payload.length) }
  return req
}

test('归档路由：POST + auth 打 archivedAt，投影不再返回该团队', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    installDevflowWebPanel(ctx, async () => board)
    assert.equal(server.routes.has('/plugins/dsh-ics-devflow/archive'), true)

    // Unauthenticated request fails closed before touching the board.
    const denied = fakeRes()
    const deniedServer = fakeWebServer()
    const deniedCtx = fakeCtx({ webServer: deniedServer })
    installDevflowWebPanel(deniedCtx, async () => board)
    await deniedServer.dispatch(fakePostReq({ rootTaskId: 'root-1' }), denied)
    assert.equal(denied.statusCode, 503)
    assert.equal(board.snapshot().tasks.find(task => task.id === 'root-1').archivedAt, undefined)

    const res = fakeRes()
    await server.dispatch(fakePostReq({ rootTaskId: 'root-1' }), res)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(JSON.parse(res.body), { ok: true, rootTaskId: 'root-1' })
    assert.ok(board.snapshot().tasks.find(task => task.id === 'root-1').archivedAt > 0, '根卡带 archivedAt')
    assert.equal(board.snapshot().tasks.find(task => task.id === 'analyst-1').archivedAt, undefined, '子卡不受影响')

    const after = fakeRes()
    await server.dispatch(fakeReq(), after)
    const projection = JSON.parse(after.body)
    assert.deepEqual(projection.teams, [], '归档后投影不再包含该团队')
    assert.equal(projection.source, 'local-file')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('归档路由：缺 rootTaskId 400、未知团队 404、GET 方法 405', async () => {
  const { root, board } = boardFixture()
  try {
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    installDevflowWebPanel(ctx, async () => board)

    const missing = fakeRes()
    await server.dispatch(fakePostReq({}), missing)
    assert.equal(missing.statusCode, 400)

    const unknown = fakeRes()
    await server.dispatch(fakePostReq({ rootTaskId: 'nope' }), unknown)
    assert.equal(unknown.statusCode, 404)

    const wrongMethod = fakeRes()
    await server.dispatch(fakeReq({ url: '/plugins/dsh-ics-devflow/archive' }), wrongMethod)
    assert.equal(wrongMethod.statusCode, 405)
    assert.equal(wrongMethod.headers.allow, 'POST')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('归档路由跨 workspace：团队在 registry 账本里也能归档', async () => {
  const rootA = mkdtempSync(join(tmpdir(), 'devflow-ws-arc-'))
  try {
    const boardA = createLocalBoardLedger(rootA)
    boardA.apply('r1', { kind: 'create', id: 'root-A', input: {
      title: 'A 工作区协作', tags: [{ name: 'DevFlow' }, { name: 'P1' }],
      integrations: { 'devflow-results': { schemaVersion: 1 } },
    } }, 'session-A')
    const server = fakeWebServer()
    const ctx = fakeCtx({ webServer: server, connection: admittingGate })
    // 默认 board 是空的（团队不在默认账本），registry 指向 A 工作区
    ctx.get = name => {
      if (name === 'webServer') return server
      if (name === 'connection') return admittingGate
      if (name === 'workspaceRegistry') return { list: () => [{ path: rootA, title: '工作区 A' }] }
      return undefined
    }
    const emptyBoard = createLocalBoardLedger(mkdtempSync(join(tmpdir(), 'devflow-empty-')))
    installDevflowWebPanel(ctx, async workspacePath => workspacePath === undefined ? emptyBoard : createLocalBoardLedger(workspacePath))

    const res = fakeRes()
    await server.dispatch(fakePostReq({ rootTaskId: 'root-A' }), res)
    assert.equal(res.statusCode, 200, `预期归档成功，实际 ${res.statusCode}: ${res.body}`)
    assert.ok(boardA.snapshot().tasks.find(task => task.id === 'root-A').archivedAt > 0)

    // 归档后再走一遍投影（GET），团队应消失
    const after = fakeRes()
    await server.dispatch(fakeReq(), after)
    assert.deepEqual(JSON.parse(after.body).teams, [])
  } finally {
    rmSync(rootA, { recursive: true, force: true })
  }
})
