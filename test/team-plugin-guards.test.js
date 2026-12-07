import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, asPreExecuteGuard } from '../team-plugin.js'

/**
 * Regression tests for the tool-guard wiring in `team-plugin.js`.
 *
 * ## What broke
 *
 * `createStructuredOutcomeGuard` and `createCheckpointDelegationGuard` are
 * `async` (they await the task board and the git fingerprint), but they were
 * registered through `ctx.tools.guard()`, whose contract is synchronous:
 *
 *     export type ToolGuard = (execution) => string | ToolGuardDenial | undefined
 *
 * The Host's `checkGuards()` never awaits. It does:
 *
 *     const denial = guard(exec)
 *     if (denial !== undefined) return typeof denial === 'string' ? { reason: denial } : denial
 *
 * An async function always returns a Promise, and `Promise !== undefined` is
 * always true — so EVERY tool call, in every session, resolved to a denial
 * object that was really a Promise. Destructuring it gave `reason === undefined`,
 * the denial payload became `error: { message: undefined }`, and the Host's
 * lossless-JSON snapshot (`snapshotJsonValue`) rejects `undefined`, so
 * `materializePresentation` threw:
 *
 *     TypeError: tool result must be losslessly JSON-serializable
 *
 * The symptom was every tool failing at once — `read`, `glob`, `pwsh`, `skill`,
 * `working_directory`, even `devflow_team` itself — which looked like a harness
 * bug rather than a plugin one. Disabling the `devflow-team` row fixed it,
 * because all three registrations live in that row's `apply()`.
 *
 * ## Why the existing suite missed it
 *
 * Every other test calls the guard directly: `await guard(exec)`, which works
 * fine for an async function. Nothing imported `team-plugin.js`, so `apply()`
 * — the only place where the guard is registered *as a guard* — never ran.
 * These tests therefore exercise `apply()` itself and check the synchronous
 * contract the Host relies on, not just the guard's return values.
 */

/**
 * The Host's `checkGuards()`, transcribed from the running app.asar.
 * Kept verbatim — including the missing `await` — because that omission *is*
 * the bug this file guards against. If this ever "looks async", the plugin
 * contract has changed and the tests below should be revisited.
 */
function checkGuards(guards, exec) {
  for (const guard of guards) {
    const denial = guard(exec)
    if (denial !== undefined) return typeof denial === 'string' ? { reason: denial } : denial
  }
  return undefined
}

/**
 * The Host's `materializePresentation()`, reduced to its observable contract:
 * `snapshotJsonValue` returns `undefined` for anything carrying an `undefined`,
 * a non-plain prototype, a non-finite number, etc.; the caller then throws.
 * A JSON round-trip is a faithful stand-in for the cases that matter here and
 * needs no access to the asar internals.
 */
function materializePresentation(candidate) {
  const detached = snapshotLike(candidate)
  if (detached === undefined) throw new TypeError('tool result must be losslessly JSON-serializable')
  return detached
}

function snapshotLike(value) {
  if (value === undefined) return undefined
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? value : undefined
  if (typeof value !== 'object') return undefined
  const proto = Object.getPrototypeOf(value)
  if (Array.isArray(value)) {
    if (proto !== Array.prototype) return undefined
    const out = []
    for (const item of value) {
      const next = snapshotLike(item)
      if (next === undefined) return undefined
      out.push(next)
    }
    return out
  }
  if (proto !== Object.prototype && proto !== null) return undefined
  const out = {}
  for (const key of Object.keys(value)) {
    const next = snapshotLike(value[key])
    if (next === undefined) return undefined
    out[key] = next
  }
  return out
}

/** The Host's denial branch from `prepare()`: build the payload, then validate it. */
function denialResult(decision) {
  const { reason: denialReason, info: denialInfo } = decision
  return materializePresentation({
    content: [{ type: 'text', text: `Error: ${denialReason}` }],
    isError: true,
    error: { message: denialReason, ...(denialInfo === undefined ? {} : { info: denialInfo }) },
  })
}

/**
 * A task board double that satisfies `boardResolver`'s duck-typing check.
 *
 * `boardResolver` only accepts a service that exposes BOTH `apply` and
 * `registerExtension`; anything else is treated as "board not mounted" and the
 * guards then answer `undefined` (pass) instead of exercising their rules.
 */
function fakeBoard(tasks) {
  return {
    snapshot: () => ({ tasks }),
    apply: () => {},
    registerExtension: () => () => {},
  }
}

/**
 * A cordis-ish context that records what `apply()` registers.
 *
 * `guards` collects `ctx.tools.guard()` callbacks, `waterfall` collects
 * `tools/pre-execute` listeners — the two seams the fix had to distinguish.
 */
function fakeCtx({ board, workingDirectory } = {}) {
  const guards = []
  const waterfall = new Map()
  const tools = new Map()
  const ctx = {
    guards,
    waterfall,
    tools: {
      guard: guard => {
        guards.push(guard)
        return () => {}
      },
      register(tool) {
        tools.set(tool.name, tool)
        return () => {}
      },
      get: name => tools.get(name),
      // `devflow_team`'s delegation lookup must not throw during apply().
      executable: () => undefined,
    },
    effect: () => {},
    on(event, listener) {
      if (!waterfall.has(event)) waterfall.set(event, [])
      waterfall.get(event).push(listener)
      return () => {}
    },
    get(name) {
      if (name === 'taskBoard') return board
      if (name === 'workingDirectory') return workingDirectory
      return undefined
    },
    inject() {
      // Registration of presets/delegation is out of scope here.
    },
  }
  return ctx
}

/** Run the registered `tools/pre-execute` listeners the way the Host waterfall does. */
async function runWaterfall(ctx, exec) {
  const listeners = ctx.waterfall.get('tools/pre-execute') ?? []
  let index = 0
  const next = async () => {
    if (index >= listeners.length) return { kind: 'allow' }
    return listeners[index++](exec, next)
  }
  return next()
}

/** The Host's `prepare()`: waterfall first, then (for `allow`) the sync guards. */
async function prepare(ctx, exec) {
  const decision = await runWaterfall(ctx, exec)
  if (decision.kind !== 'allow') return decision
  return checkGuards(ctx.guards, exec) ?? { kind: 'allow' }
}

const EXEC = { name: 'read', arguments: { file_path: 'a.txt' }, agent: undefined }

test('apply 不把 async 护栏注册进同步的 ctx.tools.guard()', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  for (const [index, guard] of ctx.guards.entries()) {
    const denial = guard(EXEC)
    // A Promise here is the bug: checkGuards() treats it as a denial and then
    // destructures `reason` off it, yielding `undefined` in the payload.
    assert.ok(
      !(denial instanceof Promise),
      `guard #${index} registered via ctx.tools.guard() returned a Promise; `
      + 'an async guard must go through tools/pre-execute instead',
    )
  }
})

test('apply 之后，与护栏无关的普通工具不会被拒绝', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  for (const name of ['read', 'glob', 'grep', 'pwsh', 'working_directory', 'skill', 'schedule_list']) {
    const decision = await prepare(ctx, { ...EXEC, name })
    assert.equal(
      decision.kind,
      'allow',
      `${name} 被拒绝了：${JSON.stringify(decision.reason ?? decision)}`,
    )
  }
})

test('apply 之后，任何工具的拒绝载荷都是无损 JSON', async () => {
  // The denial path must be observable at all, otherwise this test is vacuous.
  // A structured root card owned by nobody makes the structured-outcome guard
  // deny, which is exactly the branch that used to produce a non-lossless
  // payload (`error: { message: undefined }`).
  const root = {
    id: 'root', parentId: undefined, archivedAt: undefined, status: 'running',
    tags: [{ name: 'P2' }], executions: [],
    integrations: { 'devflow-results': { schemaVersion: 1 } },
  }
  const ctx = fakeCtx({ board: fakeBoard([root]) })
  apply(ctx, {})

  const exec = {
    name: 'task_board_manage',
    arguments: { action: 'record-external-outcome', taskId: 'root', result: 'succeeded' },
    agent: { session: { id: 'session-1' } },
  }
  const decision = await prepare(ctx, exec)
  assert.equal(decision.kind, 'deny', '护栏应当拦住未回填结构化结果的根卡成功')
  assert.equal(typeof decision.reason, 'string')
  assert.ok(decision.reason.length > 0)
  // The payload the Host builds from this decision must survive validation.
  assert.doesNotThrow(() => denialResult(decision))
})

test('async 护栏经 tools/pre-execute 适配后仍能拦住违反协议的调用', async () => {
  const root = {
    id: 'root', parentId: undefined, archivedAt: undefined, status: 'running',
    tags: [{ name: 'P2' }], executions: [],
    integrations: { 'devflow-results': { schemaVersion: 1 } },
  }
  const ctx = fakeCtx({ board: fakeBoard([root]) })
  apply(ctx, {})

  const decision = await prepare(ctx, {
    name: 'task_board_manage',
    arguments: { action: 'record-external-outcome', taskId: 'root', result: 'succeeded' },
    agent: { session: { id: 'session-1' } },
  })
  assert.equal(decision.kind, 'deny')
  // The reason comes from the real guard, so it is the DevFlow wording.
  assert.match(decision.reason, /不能/)
})

test('适配器把 async 护栏的返回值归一成合法的 deny 决定', async () => {
  const cases = [
    ['字符串原因', async () => '不能这样做'],
    ['对象原因', async () => ({ reason: '不能那样做' })],
  ]
  for (const [label, guard] of cases) {
    const listener = asPreExecuteGuard(guard)
    const decision = await listener(EXEC, async () => ({ kind: 'allow' }))
    assert.equal(decision.kind, 'deny', label)
    assert.equal(typeof decision.reason, 'string', label)
    assert.ok(decision.reason.length > 0, label)
    assert.doesNotThrow(() => denialResult(decision), label)
  }
})

test('适配器对放行、抛错、畸形返回一律 fail-open，绝不打断工具派发', async () => {
  const passThrough = async () => ({ kind: 'allow' })
  const cases = [
    ['放行', async () => undefined],
    ['null', async () => null],
    ['false', async () => false],
    ['空字符串原因', async () => ''],
    ['非字符串原因', async () => ({ reason: undefined })],
    ['Promise 里套 undefined', async () => ({})],
    ['护栏自身抛错', async () => { throw new Error('board gone') }],
    ['非 Promise 返回', () => undefined],
  ]
  for (const [label, guard] of cases) {
    const decision = await asPreExecuteGuard(guard)(EXEC, passThrough)
    assert.equal(decision.kind, 'allow', `${label} 应当放行`)
  }
})

test('适配器只转发可序列化的 info，避免再次污染拒绝载荷', async () => {
  const withInfo = asPreExecuteGuard(async () => ({ reason: '拒绝', info: { name: 'HarnessError', code: 'E_DENIED' } }))
  const decision = await withInfo(EXEC, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.deepEqual(decision.info, { name: 'HarnessError', code: 'E_DENIED' })
  assert.doesNotThrow(() => denialResult(decision))

  // A non-plain `info` (class instance, Map, ...) would be rejected by the
  // Host's lossless snapshot, so it must be dropped rather than forwarded.
  const badInfo = asPreExecuteGuard(async () => ({ reason: '拒绝', info: new Map([['a', 1]]) }))
  const sanitized = await badInfo(EXEC, async () => ({ kind: 'allow' }))
  assert.equal(sanitized.kind, 'deny')
  assert.equal(sanitized.info, undefined)
  assert.doesNotThrow(() => denialResult(sanitized))
})

test('checkGuards 的同步性：注册项返回非 undefined 时必须是合法的 denial', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  for (const guard of ctx.guards) {
    const denial = guard(EXEC)
    if (denial === undefined) continue
    const normalized = typeof denial === 'string' ? { reason: denial } : denial
    assert.equal(typeof normalized.reason, 'string', 'denial.reason 必须是字符串')
    assert.ok(normalized.reason.length > 0, 'denial.reason 不能是空字符串')
  }
})
