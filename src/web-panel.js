import { createHash, randomUUID } from 'node:crypto'
import { collectDevflowTeams, RESULT_INTEGRATION } from './team-board-state.js'

/**
 * Read-only DevFlow activity route for the web panel (Part 1, host side).
 *
 * Pattern copied from dsh-agent-teams' activity route, adapted to DevFlow's
 * realities:
 * - The board may be the real task board service or the local ledger; the
 *   caller hands us `getBoardWithFallback`, so the panel works identically in
 *   board-less workspaces (`source` in the payload says which one answered).
 * - Almost strictly read-only: one exact GET route for the projection, plus a
 *   single archive action (POST `/archive`, same auth gate) that the floating
 *   badge exposes so the user can clear historical teams from the panel. It
 *   never deletes ledger data — it stamps `archivedAt` on the root card,
 *   which `collectDevflowTeams` already filters out.
 * - Headless / webless profiles must keep booting: the route binds lazily and
 *   silently stays absent when no web server or connection gate appears.
 */

const WEB_SERVER_KEYS = ['webServer', 'httpServer']
const ROUTE_PATH = '/plugins/dsh-ics-devflow/state'
const ARCHIVE_PATH = '/plugins/dsh-ics-devflow/archive'

/** Read one bounded JSON body; any oddity fails the request. */
function readJsonBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch (error) { reject(error) }
    })
    req.on('error', reject)
  })
}

/** Weak ETag on the exact bytes; conditional GET answers 304. HEAD sends headers only. */
function writeJsonWithEtag(req, res, body) {
  const tag = `"${createHash('sha256').update(body).digest('base64url')}"`
  const headers = { 'cache-control': 'no-store', etag: `W/${tag}` }
  const matches = list => typeof list === 'string' && list.split(',').map(item => item.trim()).includes(`W/${tag}`)
  if ((req.method === 'GET' || req.method === 'HEAD') && matches(req.headers['if-none-match'])) {
    res.writeHead(304, headers)
    res.end()
    return
  }
  res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8' })
  res.end(req.method === 'HEAD' ? undefined : body)
}

/**
 * Fail-closed auth across both harness route-auth models (mirrors
 * dsh-agent-teams' `authenticatedWebRoutes`): Harness 0.2.3+ enforces
 * `auth: 'required'` in the web server and passes the admitted peer; older
 * harnesses deliver raw requests and we consult the connection gate.
 */
function rejectAdmittedPeer(peer) {
  if (peer?.signal?.aborted === true) return 401
  if (peer?.principal?.kind !== undefined && peer.principal.kind !== 'owner') return 403
  return undefined
}

function resolveRequestRejection(gate, req, peer) {
  if (peer !== undefined) return rejectAdmittedPeer(peer)
  if (gate === undefined) return 503
  if (typeof gate.requestRejection === 'function') return gate.requestRejection(req)
  if (typeof gate.admit === 'function') {
    try {
      const admission = gate.admit(req)
      if ('rejection' in admission && admission.rejection !== undefined) return admission.rejection
      return rejectAdmittedPeer(admission.peer)
    } catch {
      return 503
    }
  }
  return 503
}

function authenticatedWebRoutes(server, gate) {
  return {
    register(route) {
      return server.register({
        ...route,
        auth: route.auth ?? 'required',
        async handler(req, res, peer) {
          const rejection = resolveRequestRejection(gate(), req, peer)
          if (rejection !== undefined) {
            res.writeHead(rejection, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ error: rejection === 503 ? 'authentication unavailable'
              : rejection === 401 ? 'unauthorized' : 'forbidden' }))
            return
          }
          await route.handler(req, res, peer)
        },
      })
    },
  }
}

/**
 * cordis throws when a service is queried before its dependency resolves; the
 * panel's service lookups must all be fail-soft so a half-assembled host
 * degrades to "webless" instead of breaking plugin activation.
 */
function tryGet(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/** The archive action must only stamp cards the projection would have shown:
    a DevFlow-tagged root carrying one of the DevFlow integrations. Mirrors
    the root filter in collectDevflowTeams. */
function hasDevflowMarker(task) {
  return task.integrations?.[RESULT_INTEGRATION]?.schemaVersion === 1
    || task.integrations?.['devflow-checkpoint'] !== undefined
}

/** Request id for the ledger apply; unique enough per archive click. */
function randomId() {
  return `panel-${randomUUID().slice(0, 12)}`
}

/**
 * Aggregate DevFlow teams across every registered workspace.
 *
 * A real task board is process-global — one snapshot covers all workspaces.
 * The local ledger is per-workspace-root (each coordinator session may run in
 * a different cwd), so the panel unions the ledgers of every workspace the
 * registry exposes, mirroring how the agent-teams panel walks
 * `workspaceRegistry.list()`. A registry without a `list()` (minimal
 * compositions) degrades to the one board the caller resolved; a board
 * resolver that cannot produce anything answers `unavailable`.
 */
const WORKSPACE_KEYS = ['workspaceRegistry', 'workspaces']
async function collectAcrossWorkspaces(ctx, board, getBoard, query) {
  if (board && board.source !== 'local-file') return collectDevflowTeams(board, query)
  const registry = WORKSPACE_KEYS.map(key => tryGet(ctx, key)).find(Boolean)
  const list = typeof registry?.list === 'function' ? registry.list() : undefined
  if (!Array.isArray(list) || list.length === 0) {
    if (!board) return { source: 'unavailable', teams: [] }
    return collectDevflowTeams(board, query)
  }
  const teams = []
  for (const workspace of list) {
    if (typeof workspace?.path !== 'string') continue
    try {
      const workspaceBoard = await getBoard(workspace.path)
      if (!workspaceBoard) continue
      const state = collectDevflowTeams(workspaceBoard, query)
      teams.push(...state.teams.map(team => ({ ...team, workspace: workspace.title ?? workspace.path })))
    } catch {
      // An unreadable workspace ledger costs only that workspace's rows.
    }
  }
  return { source: 'local-file', teams }
}

/**
 * Find the board that actually owns a DevFlow root, mirroring
 * collectAcrossWorkspaces: a real task board is process-global, but local
 * ledgers are per-workspace, so the team the badge shows may live in any
 * workspace's ledger rather than the caller's default board.
 */
async function findBoardForRoot(ctx, board, getBoard, rootTaskId) {
  if (board && board.source !== 'local-file') return board
  const check = candidate => {
    const root = candidate?.snapshot?.().tasks?.find(task => task.id === rootTaskId)
    return root && !root.parentId && !root.archivedAt && hasDevflowMarker(root) ? candidate : undefined
  }
  const direct = check(board)
  if (direct) return direct
  const registry = WORKSPACE_KEYS.map(key => tryGet(ctx, key)).find(Boolean)
  const list = typeof registry?.list === 'function' ? registry.list() : undefined
  for (const workspace of Array.isArray(list) ? list : []) {
    if (typeof workspace?.path !== 'string') continue
    try {
      const found = check(await getBoard(workspace.path))
      if (found) return found
    } catch {
      // An unreadable workspace ledger costs only that workspace's chance.
    }
  }
  return undefined
}

/**
 * Install the DevFlow state route.
 *
 * @param {object} ctx plugin context (cordis); needs `get` for service lookup
 *   and `on` for `internal/service` rebinding, `effect`/`logger` optional.
 * @param {(workspacePath?: string) => Promise<object>} getBoard async board
 *   resolver (task board or local ledger fallback), shared with the tool layer
 *   so the panel audits the same ledger the coordinator writes. With a path it
 *   must resolve that workspace's board; without, the caller's default.
 * @returns {() => void} disposer that unregisters the route if it was bound.
 */
export function installDevflowWebPanel(ctx, getBoard) {
  let disposeRoute
  let disposeArchive
  let webRegistered = false

  const registerWebSurface = () => {
    if (webRegistered) return
    const rawWebServer = WEB_SERVER_KEYS.map(key => tryGet(ctx, key)).find(Boolean)
    // Registration deliberately does NOT require the connection service: the
    // gate is re-read per request, and a request arriving while it is still
    // missing fails closed with 503 inside the handler.
    if (rawWebServer === undefined) return
    const webServer = authenticatedWebRoutes(rawWebServer, () => tryGet(ctx, 'connection'))
    let registered
    try {
      registered = webServer.register({
        kind: 'exact',
        path: ROUTE_PATH,
        handler: async (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' })
            res.end()
            return
          }
          const url = new URL(req.url ?? '/', 'http://x')
          const session = url.searchParams.get('session')?.trim() || undefined
          const rootTaskId = url.searchParams.get('root')?.trim() || undefined
          try {
            const board = await getBoard()
            const state = await collectAcrossWorkspaces(ctx, board, getBoard, { session, rootTaskId })
            writeJsonWithEtag(req, res, JSON.stringify(state))
          } catch (error) {
            ctx.logger?.warn?.(`devflow: state route failed: ${String(error?.message ?? error)}`)
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ error: 'state projection failed' }))
          }
        },
      })
    } catch (error) {
      // A duplicate registration (another plugin fiber won the race) must not
      // break plugin activation; the panel is optional by design.
      ctx.logger?.warn?.(`devflow: state route registration failed: ${String(error?.message ?? error)}`)
      return
    }
    webRegistered = true
    disposeRoute = () => {
      try { registered?.() } catch { /* already disposed by context teardown */ }
    }
    ctx.effect?.(() => disposeRoute, 'devflow: state route')

    // Archive action for the floating badge's history list. Same auth gate as
    // the state route; only stamps `archivedAt` on the DevFlow root card, so
    // the projection drops the team while the ledger history stays intact.
    let archiveRegistered
    try {
      archiveRegistered = webServer.register({
        kind: 'exact',
        path: ARCHIVE_PATH,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
            res.end()
            return
          }
          try {
            const body = await readJsonBody(req)
            const rootTaskId = typeof body?.rootTaskId === 'string' ? body.rootTaskId.trim() : ''
            if (!rootTaskId) {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end(JSON.stringify({ error: 'rootTaskId is required' }))
              return
            }
            const board = await findBoardForRoot(ctx, await getBoard(), getBoard, rootTaskId)
            if (!board) {
              res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end(JSON.stringify({ error: 'team not found' }))
              return
            }
            board.apply(randomId(), { kind: 'update', taskId: rootTaskId, patch: { archivedAt: Date.now() } }, 'devflow-panel')
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: true, rootTaskId }))
          } catch (error) {
            ctx.logger?.warn?.(`devflow: archive route failed: ${String(error?.message ?? error)}`)
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ error: 'archive failed' }))
          }
        },
      })
      disposeArchive = () => {
        try { archiveRegistered?.() } catch { /* already disposed by context teardown */ }
      }
      // effect(callback, label) runs the callback NOW and keeps its return
      // value as the disposer — passing disposeArchive itself would unregister
      // the route the instant activation finishes (the "delete brings the card
      // back" regression). The arrow defers it, mirroring the state route.
      ctx.effect?.(() => disposeArchive, 'devflow: archive route')
    } catch (error) {
      ctx.logger?.warn?.(`devflow: archive route registration failed: ${String(error?.message ?? error)}`)
    }
  }

  registerWebSurface()
  ctx.on?.('internal/service', name => {
    if (WEB_SERVER_KEYS.includes(name) || name === 'connection'
      || WORKSPACE_KEYS.includes(name)) registerWebSurface()
  })

  return () => {
    disposeRoute?.()
    disposeRoute = undefined
    disposeArchive?.()
    disposeArchive = undefined
    webRegistered = false
  }
}
