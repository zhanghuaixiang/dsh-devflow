/**
 * State polling for the DevFlow panel — mirrors dsh-agent-teams' activity
 * monitor rhythm: hot 1000ms / probe 5000ms, weak-ETag conditional GET,
 * per-tick AbortController, exponential backoff capped at 30s, paused while
 * the document is hidden, optional `?session=` filter, injectable fetch.
 *
 * @param {string} url endpoint to poll (GET, JSON)
 * @param {object} [options]
 * @param {(url: string, init?: RequestInit) => Promise<Response>} [options.fetchState]
 *   fetch override for tests.
 * @param {string} [options.sessionId] appended as `?session=` when set.
 * @returns {{ firstTick: Promise<object|null>, stop: () => void }}
 */
export function pollState(url, options = {}) {
  const fetchImpl = options.fetchState ?? fetch
  const HOT_MS = 1000
  const PROBE_MS = 5000
  const MAX_BACKOFF_MS = 30_000

  let stopped = false
  let timer = null
  let controller = null
  let hotUntil = Date.now() + 60_000
  let lastBody = null
  let lastError = null
  let backoffMs = 0
  let lastFingerprint = ''
  let resolveFirst
  const firstTick = new Promise((resolve) => { resolveFirst = resolve })

  const withSession = () => {
    if (!options.sessionId) return url
    const sep = url.includes('?') ? '&' : '?'
    return `${url}${sep}session=${encodeURIComponent(options.sessionId)}`
  }

  async function tick() {
    if (stopped) return
    controller = new AbortController()
    const headers = lastFingerprint ? { 'if-none-match': lastFingerprint } : undefined
    try {
      const response = await fetchImpl(withSession(), {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal: controller.signal,
      })
      if (response.status === 304) {
        // Unchanged since the last successful body — keep showing lastBody.
        lastError = null
        backoffMs = 0
        schedule(nextDelay())
        return
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      const body = await response.json()
      lastBody = body
      lastError = null
      backoffMs = 0
      const etag = response.headers.get('etag')
      if (etag) lastFingerprint = etag
      resolveFirst(body)
      schedule(nextDelay())
    } catch (error) {
      if (controller.signal.aborted) return // stopped or superseded tick
      lastError = error
      backoffMs = backoffMs === 0 ? PROBE_MS : Math.min(backoffMs * 2, MAX_BACKOFF_MS)
      resolveFirst(null)
      schedule(backoffMs)
    }
  }

  function nextDelay() {
    return Date.now() < hotUntil ? HOT_MS : PROBE_MS
  }

  function schedule(delay) {
    if (stopped) return
    timer = setTimeout(tick, delay)
  }

  const onVisibility = () => {
    if (stopped) return
    if (document.visibilityState === 'hidden') {
      if (timer) { clearTimeout(timer); timer = null }
    } else {
      hotUntil = Date.now() + 60_000 // resume hot
      if (!timer) schedule(HOT_MS)
    }
  }
  document.addEventListener('visibilitychange', onVisibility)

  schedule(HOT_MS)

  return {
    firstTick,
    /** Latest snapshot without waiting for a tick. */
    get state() { return lastBody },
    /** Last polling error, if any (null when healthy). */
    get error() { return lastError },
    stop() {
      stopped = true
      document.removeEventListener('visibilitychange', onVisibility)
      if (timer) { clearTimeout(timer); timer = null }
      if (controller) controller.abort()
    },
  }
}
