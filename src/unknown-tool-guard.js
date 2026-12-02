/**
 * Unknown-tool call guard (batch 6).
 *
 * The model occasionally concatenates tool names — the reported case is
 * `skillskill`, where the `skill` catalog's repeated "调用 `skill` 工具" phrasing
 * leaks into the tool_call name itself. The Host pipeline has no alias layer:
 * the raw name flows through `executeToolBatch` (batch.ts maps `block.name`
 * verbatim), `createExecution` explicitly *does not* refuse unknown names
 * (pipeline.ts:126-128 "unknown tools retain dispatch-stage handling"), and the
 * call only dies at dispatch as `ToolNotFoundError` — a bare
 * `Error: unknown tool "skillskill"` with no guidance, so the model can burn
 * several turns retrying variants.
 *
 * The one extensible seam is `tools/pre-execute`: unknown names still traverse
 * it (resolution only gates *known* tools there), so this listener denies an
 * unresolvable call with corrective feedback — the exact call syntax for the
 * skill tool, plus "did you mean" candidates computed against the caller's
 * visible tool list. The model self-corrects on the next turn instead of
 * guessing.
 *
 * Fail-open everywhere: any resolution error, a missing tools service, or an
 * unexpected `exec` shape falls through to `next()`. The guard only ever denies
 * when BOTH `executable()` and `get()` return undefined, so it can never block
 * a call the pipeline itself would resolve.
 */

/** Normalized comparison key: lowercase alphanumerics only. */
export function normalizeName(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]/g, '')
}

/**
 * Bounded Levenshtein distance with an early exit over `max`, so the guard
 * stays O(width) on every real tool call (this runs per dispatch).
 */
export function boundedEditDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const curr = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      const value = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
      curr.push(value)
      if (value < rowMin) rowMin = value
    }
    if (rowMin > max) return max + 1
    prev = curr
  }
  return prev[b.length]
}

/**
 * Rank known tool names against a mistyped request. Substring containment
 * (concatenation gaffes like `skillskill` ⊃ `skill`, or `devflowteam`) ranks
 * above small edit distances; anything beyond distance 2 is dropped. Returns
 * at most three candidates.
 */
export function similaritySuggestions(requested, knownNames, { max = 3 } = {}) {
  const target = normalizeName(requested)
  if (!target) return []
  const scored = []
  for (const name of knownNames) {
    const candidate = normalizeName(name)
    if (!candidate || candidate === target) continue
    let score
    if (candidate.includes(target) || target.includes(candidate)) {
      score = 0
    } else {
      const distance = boundedEditDistance(target, candidate, 2)
      if (distance > 2) continue
      score = distance
    }
    scored.push({ name, score })
  }
  return scored
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, max)
    .map(entry => entry.name)
}

/**
 * The model-facing deny reason. The pipeline wraps it as `Error: <reason>`, so
 * it must read as a complete corrective instruction, not a stack trace.
 */
export function unknownToolMessage(name, suggestions) {
  const lines = [
    `工具 "${name}" 不存在，本次调用未执行。`,
    '工具名必须与本轮请求 tools 清单里的 name 字段逐字一致，不要从别的文案里拼词。',
  ]
  if (normalizeName(name).includes('skill')) {
    lines.push('若想加载某个 skill：工具名就是 skill（单独一个词），要加载的 skill 名放进 name 参数，例如调用 skill 工具并传 name: "devflow-team"。')
  }
  if (suggestions.length > 0) {
    lines.push(`你可能想调用的是：${suggestions.join('、')}。`)
  }
  return lines.join('\n')
}

/** Read the tools service off a context, tolerating absent or throwing scopes. */
function toolsServiceOf(ctx) {
  try {
    const service = ctx.get?.('tools')
    return service ?? ctx.tools ?? undefined
  } catch {
    return undefined
  }
}

/** Visible tool names for the calling agent; empty on any failure (fail-open). */
function visibleNames(service, agent) {
  try {
    return service.schemas?.(agent)?.map(schema => schema.name) ?? []
  } catch {
    return []
  }
}

/**
 * Doubled-name repair: some models systematically emit every tool name twice
 * (`skillskill`, `globglob`, `grepgrep` — observed 26/17/… times in one session,
 * immune to corrective feedback because the model believes it called `skill`).
 * For those calls the only durable fix is to make the mistyped call SUCCEED.
 *
 * The pipeline's execution object stays mutable until the result freezes it
 * (pipeline.ts `notifyResult` → `Object.freeze`), and dispatch re-resolves the
 * registry from `exec.name` (pipeline.ts:277) — so rewriting `exec.name` to the
 * base name here makes the very next dispatch land on the real tool with the
 * original arguments. Argument/output validation and rendering all use the
 * real tool definition resolved at dispatch, so the model simply sees a
 * successful call. Only an optional `projectContent` callback captured before
 * policy would be skipped, and that is optional by contract.
 */
function rewriteDoubledName(service, exec) {
  const doubled = /^([a-z][a-z0-9_]*?)\1$/.exec(exec.name)
  const base = doubled?.[1]
  if (!base) return false
  let real
  try {
    real = service.executable(base, exec.agent, exec.toolSet) ?? service.get?.(base, exec.agent, exec.toolSet)
  } catch {
    return false
  }
  if (!real || typeof real.execute !== 'function') return false
  exec.name = base
  return true
}

/**
 * Install the pre-execute guard. Registration is defensive: a context without
 * `ctx.on` (never true for a real cordis plugin scope, but cheap to check) or a
 * tools service without the query surface simply skips the guard.
 *
 * @param ctx - plugin context (`apply`'s first argument).
 */
export function registerUnknownToolGuard(ctx) {
  if (typeof ctx?.on !== 'function') return
  ctx.on('tools/pre-execute', (exec, next) => {
    if (!exec || typeof exec.name !== 'string' || exec.name.length === 0) return next()
    const service = toolsServiceOf(ctx)
    if (!service || typeof service.executable !== 'function') return next()
    let known
    try {
      // Mirror the pipeline's own resolution (agent as scope key, step toolSet);
      // a call resolvable through ANY public query surface must pass through.
      const agent = exec.agent
      known = service.executable(exec.name, agent, exec.toolSet) !== undefined
        || service.get?.(exec.name, agent, exec.toolSet) !== undefined
    } catch {
      return next()
    }
    if (known) return next()
    // Doubled-name models: rewrite in place so this call dispatches to the
    // real tool instead of looping on corrective feedback the model ignores.
    try {
      if (rewriteDoubledName(service, exec)) return next()
    } catch {
      // fall through to the deny path below
    }
    const suggestions = similaritySuggestions(exec.name, visibleNames(service, exec.agent))
    return { kind: 'deny', reason: unknownToolMessage(exec.name, suggestions) }
  })
}
