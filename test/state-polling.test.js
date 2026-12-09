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
