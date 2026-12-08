/**
 * Last line of defence for tool return values.
 *
 * The Host snapshots every `execute()` return value as lossless JSON the
 * instant the tool body settles — `createSuccessResult` → `snapshotToolValue`
 * → `snapshotJsonValue` — and rejects the whole call when that fails:
 *
 *   tool "<name>" returned invalid output: value is not lossless JSON
 *
 * That rejection happens *inside* `dispatchToolBody`, before any
 * `tools/post-execute` or `tools/execute` listener can see the value, so no
 * Cordis seam can repair it. The only place that can is the tool definition
 * itself, immediately before it is handed to `ctx.tools.register`. That is what
 * {@link withLosslessResult} does.
 *
 * Scope is deliberately narrow. The Host's walker also rejects `NaN`,
 * `Infinity`, `-0`, `Date`, `Map`, `Set`, class instances, cycle and exotic
 * prototype, but those are real defects in a tool result: silently coercing
 * them would hand the model plausible-looking garbage. This module only repairs
 * the one class that is invisible in review because `JSON.stringify` swallows
 * it — an `undefined` that exists as a value. Everything else is passed
 * through untouched so the Host keeps reporting it exactly as it does today.
 *
 * @see sanitizeToolResult
 */

/**
 * Own property names the Host's walker accepts: every own key must be an
 * enumerable string, else the value is rejected. Transcribed from the Host so
 * this module agrees with it instead of guessing with `Object.keys`, which
 * would silently skip symbols and non-enumerable keys.
 *
 * @param {object} value
 * @returns {string[] | undefined} `undefined` when the Host would reject.
 */
function enumerableStringKeys(value) {
  const keys = Reflect.ownKeys(value)
  if (keys.some(key => typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(value, key))) return undefined
  return keys
}

/**
 * Whether `prototype` is a genuine realm `Array.prototype` / `Object.prototype`.
 * Comparison is by source text, so it also accepts a prototype from another
 * realm — matching the Host, which is what makes the checks below agree with it.
 */
function hasIntrinsicConstructor(prototype, name) {
  const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value
  if (typeof constructor !== 'function') return false
  try {
    return constructor.name === name
      && constructor.prototype === prototype
      && Function.prototype.toString.call(constructor) === Function.prototype.toString.call(name === 'Array' ? Array : Object)
  } catch {
    return false
  }
}

function isIntrinsicObjectPrototype(value) {
  return Object.getPrototypeOf(value) === null && hasIntrinsicConstructor(value, 'Object')
}

/** Whether the Host's walker accepts this object's prototype. */
function hasPlainObjectPrototype(value) {
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || (typeof prototype === 'object' && isIntrinsicObjectPrototype(prototype))
}

/** Whether the Host's walker accepts this array's prototype. */
function hasPlainArrayPrototype(value) {
  const prototype = Object.getPrototypeOf(value)
  if (!Array.isArray(prototype) || !hasIntrinsicConstructor(prototype, 'Array')) return false
  const objectPrototype = Object.getPrototypeOf(prototype)
  return typeof objectPrototype === 'object' && objectPrototype !== null && isIntrinsicObjectPrototype(objectPrototype)
}

/**
 * Return a lossless-JSON-safe copy of a tool result value.
 *
 * Repairs exactly two shapes:
 * - an object key whose value is `undefined` is dropped (the observed defect:
 *   `push: undefined` written for a push that never ran);
 * - an explicit `undefined` inside an array becomes `null`.
 *
 * Everything else is returned unchanged **by identity** when nothing needed
 * repair, which is what keeps this a no-op for every already-valid result.
 * Values the Host rejects for a reason this module does not repair — non-finite
 * numbers, `-0`, `Date`, `Map`, cycles, exotic prototypes, holes, symbol or
 * non-enumerable keys — are passed through untouched so the Host still reports
 * them. Fails open: any internal error returns the input unchanged.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function sanitizeToolResult(value) {
  try {
    return walk(value, new Set())
  } catch {
    return value
  }
}

function walk(value, ancestors) {
  // Primitives — and a top-level `undefined` — pass through: a tool that
  // returns nothing at all is a defect this module must keep visible.
  if (value === null || typeof value !== 'object') return value
  if (ancestors.has(value)) return value

  if (Array.isArray(value)) {
    if (!hasPlainArrayPrototype(value)) return value
    ancestors.add(value)
    try {
      // `slice` preserves holes, so a sparse array keeps being reported.
      const items = value.slice()
      let changed = false
      for (let index = 0; index < items.length; index++) {
        if (!Object.prototype.hasOwnProperty.call(items, index)) continue
        const item = items[index]
        const next = item === undefined ? null : walk(item, ancestors)
        // `Object.is`, not `!==`: `NaN !== NaN` is true, which would mark an
        // untouched `NaN` as "changed" and rebuild the array — breaking the
        // pass-through that keeps it rejected.
        if (!Object.is(next, item)) {
          items[index] = next
          changed = true
        }
      }
      return changed ? items : value
    } finally {
      ancestors.delete(value)
    }
  }

  if (!hasPlainObjectPrototype(value)) return value
  const keys = enumerableStringKeys(value)
  if (keys === undefined) return value
  ancestors.add(value)
  try {
    const out = {}
    let changed = false
    for (const key of keys) {
      const item = value[key]
      if (item === undefined) {
        changed = true
        continue
      }
      const next = walk(item, ancestors)
      // `Object.is` for the same reason as the array branch above.
      if (!Object.is(next, item)) changed = true
      out[key] = next
    }
    return changed ? out : value
  } finally {
    ancestors.delete(value)
  }
}

/**
 * Wrap a tool definition so its `execute()` result is lossless before the Host
 * snapshots it.
 *
 * A pass-through for anything that is not a tool with an `execute` function, so
 * it is safe to apply at every registration site unconditionally. The wrapper
 * is non-mutating and preserves `name`, `parameters`, `output`, and every other
 * field by spreading them; thrown errors, result shape and `this` are all
 * passed through unchanged.
 *
 * @template {object} T
 * @param {T} tool
 * @returns {T}
 */
export function withLosslessResult(tool) {
  if (tool === null || typeof tool !== 'object' || typeof tool.execute !== 'function') return tool
  const execute = tool.execute
  return {
    ...tool,
    async execute(...args) {
      return sanitizeToolResult(await execute.apply(this, args))
    },
  }
}
