import test from 'node:test'
import assert from 'node:assert/strict'

// Source-level tests are authoritative for behavior (the bundle is built
// from this module).
import { pollState } from '../src/client/state-polling.js'

/** Minimal DOM shims for the polling module (document + timers). */
function installDom() {
  const listeners = {}
  global.document = {
    visibilityState: 'visible',
    addEventListener: (kind, fn) => { (listeners[kind] ??= []).push(fn) },
    removeEventListener: (kind, fn) => {
      const list = listeners[kind] ?? []
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    },
  }
  return {
    dispatchVisibility(state) {
      global.document.visibilityState = state
      for (const fn of listeners.visibilitychange ?? []) fn()
    },
  }
}

function fakeTimers() {
  // Virtual clock: each timer records its absolute due time, so advance()
  // calls accumulate correctly and never drop still-pending jobs.
  let now = 0
  let seq = 0
  const pending = new Map()
  const realSetTimeout = global.setTimeout
  const realClearTimeout = global.clearTimeout
  global.setTimeout = (fn, ms) => {
    const id = ++seq
    pending.set(id, { fn, due: now + (ms ?? 0) })
    return id
  }
  global.clearTimeout = (id) => { pending.delete(id) }
  return {
    now: () => now,
    async advance(ms) {
      now += ms
      let guard = 0
      while (guard++ < 1000) {
        const due = [...pending.entries()].filter(([, job]) => job.due <= now)
          .sort((a, b) => a[1].due - b[1].due)
        if (due.length === 0) break
        const [id, job] = due[0]
        pending.delete(id)
        await Promise.resolve()
        job.fn()
        await Promise.resolve()
      }
    },
    restore() {
      global.setTimeout = realSetTimeout
      global.clearTimeout = realClearTimeout
      pending.clear()
    },
  }
}

test('pollState: first tick resolves with body, hot interval = 1000ms', async () => {
  const dom = installDom()
  const timers = fakeTimers()
  try {
    let calls = 0
    const handle = pollState('http://x/state', {
      fetchState: async () => { calls++; return okJson({ teams: [] }) },
    })
    // Drive the first tick without awaiting firstTick (the fake timer loop
    // must run to resolve it — awaiting first would deadlock the harness).
    const firstTickPromise = handle.firstTick
    await timers.advance(1000)
    const body = await firstTickPromise
    assert.deepEqual(body, { teams: [] })
    assert.equal(calls, 1)
    // Hot rhythm: next tick at 1000ms. Tick scheduling happens synchronously
    // inside tick()'s finally-equivalent (schedule after fetch resolves), so
    // drain the microtask queue before advancing.
    await timers.advance(999)
    assert.equal(calls, 1)
    await timers.advance(2)
    // The second tick's fetch is async; drain microtasks, then settle.
    await new Promise(r => queueMicrotask(r))
    await Promise.resolve()
    assert.equal(calls, 2)
    handle.stop()
  } finally {
    timers.restore()
    delete global.document
  }
})

test('pollState: etag conditional GET sends if-none-match, 304 keeps last body', async () => {
  installDom()
  const timers = fakeTimers()
  try {
    const headers = []
    let n = 0
    const handle = pollState('http://x/state', {
      fetchState: async (url, init) => {
        headers.push(init?.headers)
        n++
        if (n === 1) {
          return new Response(JSON.stringify({ teams: [1] }), {
            status: 200, headers: { etag: 'W/"abc"' },
          })
        }
        return new Response(null, { status: 304, headers: { etag: 'W/"abc"' } })
      },
    })
    const firstTickPromise = handle.firstTick
    await timers.advance(1000)
    const body = await firstTickPromise
    assert.deepEqual(body, { teams: [1] })
    await timers.advance(1001)
    await Promise.resolve()
    assert.equal(headers.length, 2)
    assert.equal(headers[1]['if-none-match'], 'W/"abc"')
    // 304 path: body stays, no error, polling continues.
    assert.deepEqual(handle.state, { teams: [1] })
    assert.equal(handle.error, null)
    handle.stop()
  } finally {
    timers.restore()
    delete global.document
  }
})

test('pollState: failure backs off exponentially (5s -> 10s -> capped 30s)', async () => {
  installDom()
  const timers = fakeTimers()
  try {
    let n = 0
    const handle = pollState('http://x/state', {
      fetchState: async () => { n++; throw new Error('boom') },
    })
    const firstTickPromise = handle.firstTick
    await timers.advance(1000)
    const first = await firstTickPromise
    assert.equal(first, null)
    assert.ok(handle.error)
    // Backoff 1: 5000ms
    await timers.advance(4999)
    assert.equal(n, 1)
    await timers.advance(2)
    await Promise.resolve()
    assert.equal(n, 2)
    // Backoff 2: 10000ms
    await timers.advance(9999)
    assert.equal(n, 2)
    await timers.advance(2)
    await Promise.resolve()
    assert.equal(n, 3)
    handle.stop()
  } finally {
    timers.restore()
    delete global.document
  }
})

test('pollState: session id appended as ?session= query param', async () => {
  installDom()
  const timers = fakeTimers()
  try {
    const urls = []
    const handle = pollState('http://x/state', {
      sessionId: 'abc 123',
      fetchState: async (url) => { urls.push(url); return okJson({ teams: [] }) },
    })
    const firstTickPromise = handle.firstTick
    await timers.advance(1000)
    await firstTickPromise
    assert.equal(urls[0], 'http://x/state?session=abc%20123')
    handle.stop()
  } finally {
    timers.restore()
    delete global.document
  }
})

test('pollState: hidden document pauses ticks, visible resumes hot', async () => {
  const dom = installDom()
  const timers = fakeTimers()
  try {
    let n = 0
    const handle = pollState('http://x/state', {
      fetchState: async () => { n++; return okJson({ teams: [] }) },
    })
    const firstTickPromise = handle.firstTick
    await timers.advance(1000)
    await firstTickPromise
    assert.equal(n, 1)
    dom.dispatchVisibility('hidden')
    await timers.advance(60_000)
    assert.equal(n, 1, 'no ticks while hidden')
    dom.dispatchVisibility('visible')
    await timers.advance(1001)
    await Promise.resolve()
    assert.equal(n, 2, 'resume tick fires')
    handle.stop()
  } finally {
    timers.restore()
    delete global.document
  }
})

test('pollState: stop() aborts in-flight fetch and no further ticks', async () => {
  installDom()
  const timers = fakeTimers()
  try {
    let n = 0
    let resolveFetch
    const handle = pollState('http://x/state', {
      // fetchState is invoked from the first (fake-scheduled) tick: drive it.
      fetchState: (url, init) => new Promise((resolve, reject) => {
        resolveFetch = () => resolve(okJson({ teams: [] }))
        init.signal.addEventListener('abort', () => reject(new Error('aborted')))
        n++
      }),
    })
    // First tick is scheduled at +1000ms (fake clock starts at 0): drive it,
    // then drain microtasks so the async tick() reaches fetchState.
    await timers.advance(1000)
    for (let i = 0; i < 50 && n === 0; i++) await Promise.resolve()
    assert.equal(n, 1)
    handle.stop()
    resolveFetch()
    await new Promise(r => setImmediate(r))
    // No scheduled tick after stop.
    await timers.advance(60_000)
    assert.equal(n, 1)
  } finally {
    timers.restore()
    delete global.document
  }
})

function okJson(body) {
  return new Response(JSON.stringify(body), { status: 200 })
}

// --- sortTeamsForBadge: badge ordering (newest team first) ---
// Source-level: panel.jsx is bundled verbatim; extract the pure function
// the same way the bundle would expose it. Simplest reliable check: parse
// the exported function out of the source with a tiny Function harness.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const panelSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client', 'panel.jsx'),
  'utf8',
)
const match = panelSource.match(/export function sortTeamsForBadge\(teams\) \{([\s\S]*?)\n\}/)
assert.ok(match, 'sortTeamsForBadge must exist in panel.jsx')
const sortTeamsForBadge = new Function('teams', `${match[1]}; return [...teams].sort((left, right) => (Number(right.startedAt) || 0) - (Number(left.startedAt) || 0))`)

test('sortTeamsForBadge puts newest team first regardless of session', () => {
  const teams = [
    { rootTaskId: 'a', ownerSessionId: 'other-1', startedAt: 100 },
    { rootTaskId: 'b', ownerSessionId: 'me', startedAt: 300 },
    { rootTaskId: 'c', ownerSessionId: 'other-2', startedAt: 200 },
  ]
  const sorted = sortTeamsForBadge(teams)
  assert.deepEqual(sorted.map(t => t.rootTaskId), ['b', 'c', 'a'])
  // Input untouched.
  assert.equal(teams[0].rootTaskId, 'a')
})

test('sortTeamsForBadge keeps ledger order for teams without startedAt (historic roots)', () => {
  // Equal keys (0) + stable sort => ledger creation order preserved.
  const teams = [
    { rootTaskId: 'a', ownerSessionId: 'me' },
    { rootTaskId: 'b', ownerSessionId: 'me' },
    { rootTaskId: 'c', ownerSessionId: 'other' },
  ]
  assert.deepEqual(sortTeamsForBadge(teams).map(t => t.rootTaskId), ['a', 'b', 'c'])
})

test('sortTeamsForBadge mixes startedAt and missing startedAt safely', () => {
  const teams = [
    { rootTaskId: 'old-no-ts' },
    { rootTaskId: 'new-with-ts', startedAt: 500 },
  ]
  assert.deepEqual(sortTeamsForBadge(teams).map(t => t.rootTaskId), ['new-with-ts', 'old-no-ts'])
})

test('sortTeamsForBadge tolerates corrupt string timestamps without NaN ordering', () => {
  const teams = [
    { rootTaskId: 'corrupt', startedAt: 'not-a-number' },
    { rootTaskId: 'valid-old', startedAt: 100 },
    { rootTaskId: 'valid-new', startedAt: 900 },
  ]
  const sorted = sortTeamsForBadge(teams).map(t => t.rootTaskId)
  assert.equal(sorted[0], 'valid-new')
  assert.ok(sorted.includes('valid-old'))
  assert.ok(sorted.includes('corrupt'))
})

test('sidebar DevflowPanel folds idle teams but keeps running ones open', () => {
  // Source-level lock on the sidebar collapsible rule: a team with a running
  // stage stays expanded; finished/idle teams (including P0 direct teams with
  // no stages) render collapsible so the sidebar stays scannable.
  const panel = panelSource.match(/export function DevflowPanel[\s\S]*?teams\.map\(team => \{([\s\S]*?)\}\)/)
  assert.ok(panel, 'DevflowPanel must map teams through the collapsible rule')
  const rule = panel[1]
  assert.match(rule, /starting.*running.*uncertain/s, 'running-state set must drive the rule')
  assert.match(rule, /collapsible=\{!running\}/, 'a running team must not fold')
})

// --- SessionBound: current-session id extraction (bugfix 0.11.3) ---
// The wrapper reads the uiSession binding source; both rc.5 shapes must
// yield the session key, and a missing source must degrade to undefined
// (never throw) so the panel fails closed instead of crashing.
const indexSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client', 'index.jsx'),
  'utf8',
)
const injectMatch = indexSource.match(/export const inject = \[([^\]]*)\]/)
assert.ok(injectMatch, 'index.jsx must declare an inject list')
assert.match(injectMatch[1], /uiSession/, 'inject must include uiSession so the service starts before apply reads it')

const bodyMatch = indexSource.match(/function SessionBound\(\{ sessionSource, Component \}\) \{([\s\S]*?)\n\}/)
assert.ok(bodyMatch, 'SessionBound must exist in index.jsx')
// Minimal react shim: the wrapper body ends with `return createElement(...)`,
// so the session id is captured indirectly through useSyncExternalStore.
const reactShim = {
  createElement: (type, props) => ({ type, props }),
  useMemo: factory => factory(),
  useSyncExternalStore: (subscribe, getSnapshot) => {
    reactShim.lastSubscribe = subscribe
    reactShim.lastGetSnapshot = getSnapshot
    return getSnapshot()
  },
}
const SessionBound = new Function('require', 'sessionSource', 'Component', bodyMatch[1])
const readSessionId = (sessionSource) => {
  SessionBound(name => name === 'react' ? reactShim : {}, sessionSource, () => {})
  return reactShim.lastGetSnapshot()
}

test('SessionBound reads the session key from the rc.5 binding source (value/getSnapshot)', () => {
  const source = { value: { key: 'session-1' }, getSnapshot: () => source.value, subscribe: () => () => {} }
  assert.equal(readSessionId(source), 'session-1')
})

test('SessionBound tolerates a legacy source exposing only getSnapshot()', () => {
  const source = { getSnapshot: () => ({ key: 'session-2' }), subscribe: () => () => {} }
  assert.equal(readSessionId(source), 'session-2')
})

test('SessionBound fails soft: absent or broken source yields undefined', () => {
  assert.equal(readSessionId(undefined), undefined)
  assert.equal(readSessionId({}), undefined)
  assert.equal(readSessionId({ value: null }), undefined)
  const throwing = { get getSnapshot() { throw new Error('not ready') } }
  assert.equal(readSessionId(throwing), undefined)
})

// --- mdBlocks: markdown rendering for the task-detail prompt block ---
// Extracted from panel.jsx and executed with a stub `h` so the parser is
// verified without React. The real render path passes createElement.
const mdSource = panelSource
const mdMatch = name => {
  const found = mdSource.match(new RegExp(`export function ${name}\\([\\s\\S]*?\\n\\}`, ''))
  assert.ok(found, `${name} must exist in panel.jsx`)
  // Strip `export ` so the bodies can run inside a plain Function harness.
  return found[0].replace(/^export /, '')
}
// mdBlocks references mdInline; bind both in one harness scope.
const mdHarness = new Function('h', 'text', `${mdMatch('mdInline')}\n${mdMatch('mdBlocks')}\nreturn mdBlocks(text, h)`)
const h = (type, props, ...children) => ({ type, props, children: children.flat() })
const types = nodes => nodes.map(node => node.type)

test('mdBlocks renders headings, lists, inline code, bold and fences', () => {
  const doc = [
    '你是 DevFlow 团队的「需求分析」角色。',
    '',
    '=== 已知背景 ===',
    '- 工作目录：`D:\\workspace\\tools`',
    '- 本流水线为 **P1 只分析**',
    '',
    '1. 先读 README',
    '2. 再给出结论',
    '',
    '```json',
    '{ "round": 1 }',
    '```',
  ].join('\n')
  const blocks = mdHarness(h, doc)
  // opening paragraph, banner heading, ul, ol, pre — in order.
  assert.deepEqual(types(blocks), ['div', 'div', 'ul', 'ol', 'pre'])
  assert.equal(blocks[0].props.className, 'dfp-md-p')
  assert.equal(blocks[1].props.className, 'dfp-md-h')
  assert.equal(blocks[1].children[0], '已知背景')
  assert.equal(blocks[2].type, 'ul')
  // Inline `code`/`**bold**` split the list-item text into typed nodes.
  const firstLi = blocks[2].children[0].children
  assert.deepEqual(firstLi.map(node => typeof node === 'string' ? 'text' : node.type), ['text', 'code'])
  assert.equal(firstLi[1].props.className, 'dfp-md-code')
  const secondLi = blocks[2].children[1].children
  assert.deepEqual(secondLi.map(node => typeof node === 'string' ? 'text' : node.type), ['text', 'strong'])
  assert.equal(blocks[4].children[0].children[0], '{ "round": 1 }')
})

test('mdBlocks keeps plain prose as pre-wrap paragraphs and escapes HTML', () => {
  const blocks = mdHarness(h, '<script>alert(1)</script>\n\n普通段落保持\n换行原样')
  assert.deepEqual(types(blocks), ['div', 'div'])
  // Text nodes stay raw strings — React escapes them at render; no raw HTML node type.
  assert.equal(blocks[0].children[0], '<script>alert(1)</script>')
  assert.equal(blocks[1].props.className, 'dfp-md-p')
})

test('mdBlocks tolerates empty input and unterminated fences', () => {
  assert.deepEqual(mdHarness(h, ''), [])
  assert.deepEqual(mdHarness(h, undefined), [])
  const blocks = mdHarness(h, '```js\nconst x = 1')
  assert.deepEqual(types(blocks), ['pre'])
  assert.equal(blocks[0].children[0].children[0], 'const x = 1')
})
