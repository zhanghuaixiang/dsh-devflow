import { test } from 'node:test'
import assert from 'node:assert/strict'

import { sanitizeToolResult, withLosslessResult } from '../src/lossless.js'

// ---------------------------------------------------------------------------
// The Host's own lossless-JSON judgement, transcribed verbatim from the running
// runtime (app.asar: `hasIntrinsicConstructor`, `isIntrinsicObjectPrototype`,
// `hasPlainArrayPrototype`, `hasPlainObjectPrototype`, `enumerableStringKeys`,
// `walkJsonValue`, `snapshotJsonValue`).
//
// Asserting against a local re-implementation is only sound because these are
// byte-for-byte copies of the Host's logic — the same discipline the guard
// regression test uses. `JSON.stringify` is NOT a substitute: it silently drops
// `undefined` keys, so every bug in this area passes a stringify-based check
// while the Host rejects the value.
// ---------------------------------------------------------------------------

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

function hasPlainArrayPrototype(value) {
  const prototype = Object.getPrototypeOf(value)
  if (!Array.isArray(prototype) || !hasIntrinsicConstructor(prototype, 'Array')) return false
  const objectPrototype = Object.getPrototypeOf(prototype)
  return typeof objectPrototype === 'object' && objectPrototype !== null && isIntrinsicObjectPrototype(objectPrototype)
}

function hasPlainObjectPrototype(value) {
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || (typeof prototype === 'object' && isIntrinsicObjectPrototype(prototype))
}

function enumerableStringKeys(value) {
  const keys = Reflect.ownKeys(value)
  if (keys.some(key => typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(value, key))) return undefined
  return keys
}

function walkJsonValue(value, detach) {
  const ancestors = new Set()
  let root
  let parent
  const assign = item => {
    if (parent === undefined) { if (detach) root = item }
    else if (parent.kind === 'array') { if (parent.target !== undefined) parent.target[parent.key] = item }
    else if (parent.target !== undefined) Object.defineProperty(parent.target, parent.key, { value: item, enumerable: true, configurable: true, writable: true })
  }
  const frames = []
  let current = value
  for (;;) {
    if (current === null) assign(null)
    else if (typeof current === 'boolean' || typeof current === 'string') assign(current)
    else if (typeof current === 'number') {
      if (!Number.isFinite(current) || Object.is(current, -0)) return undefined
      assign(current)
    } else {
      if (typeof current !== 'object') return undefined
      if (ancestors.has(current)) return undefined
      if (Array.isArray(current)) {
        if (!hasPlainArrayPrototype(current)) return undefined
        const length = current.length
        if (Reflect.ownKeys(current).length !== length + 1) return undefined
        const target = detach ? [] : undefined
        if (target !== undefined) assign(target)
        let indices
        if (!Number.isInteger(length)) {
          indices = []
          for (let index = length - 1; index >= 0; index--) indices.push(index)
        }
        frames.push({ kind: 'array', source: current, length: indices?.length ?? length, index: 0, key: 0, indices, target })
      } else {
        if (!hasPlainObjectPrototype(current)) return undefined
        const keys = enumerableStringKeys(current)
        if (keys === undefined) return undefined
        const target = detach ? {} : undefined
        if (target !== undefined) assign(target)
        frames.push({ kind: 'object', source: current, keys, index: 0, key: '', target })
      }
      ancestors.add(current)
    }
    for (;;) {
      const frame = frames.at(-1)
      if (frame === undefined) return detach ? root : true
      const length = frame.kind === 'array' ? frame.length : frame.keys.length
      if (frame.index >= length) { ancestors.delete(frame.source); frames.pop(); continue }
      const index = frame.index++
      parent = frame
      if (frame.kind === 'array') {
        const key = frame.indices === undefined ? index : frame.indices[frame.indices.length - index - 1]
        if (key === undefined) return undefined
        if (!Object.prototype.hasOwnProperty.call(frame.source, key)) return undefined
        frame.key = key
        current = frame.source[key]
      } else {
        const key = frame.keys[index]
        if (key === undefined) return undefined
        frame.key = key
        current = frame.source[key]
      }
      break
    }
  }
}

function snapshotJsonValue(value) {
  return walkJsonValue(value, true)
}

const isLossless = value => snapshotJsonValue(value) !== undefined

/** Assert the value survives the Host's snapshot exactly as the guard promises. */
function assertLossless(value, label) {
  assert.ok(isLossless(value), `${label} 仍不是无损 JSON：${String(snapshotJsonValue(value))}`)
}

// ---------------------------------------------------------------------------

test('修复实测缺陷：未执行 push 时写出的 push: undefined 不再被宿主拒收', () => {
  // The exact payload src/changes/commit.js used to return before the fix.
  const broken = { ok: true, committed: true, shortSha: 'abc123', message: 'x', branch: 'dev', pull: null, push: undefined }
  assert.equal(isLossless(broken), false, '前提：该返回值必须真的不是无损 JSON')
  const fixed = sanitizeToolResult(broken)
  assertLossless(fixed, 'push: undefined')
  assert.equal(Object.hasOwn(fixed, 'push'), false, '未推送时不得留下 push 键')
  assert.equal(fixed.ok, true)
})

test('修复嵌套与原地的 undefined，数组内的 undefined 变 null', () => {
  assertLossless(sanitizeToolResult({ ok: true, a: { b: undefined, c: 1 } }), '嵌套对象')
  assertLossless(sanitizeToolResult({ ok: true, a: { b: { c: { d: undefined } } } }), '深层嵌套')
  const arr = sanitizeToolResult({ ok: true, list: [1, undefined, 3] })
  assertLossless(arr, '数组')
  assert.deepEqual(arr.list, [1, null, 3])
})

test('对已无损的数据严格 no-op：逐项深比较并保持原引用', () => {
  const cases = [
    { ok: true, n: 1, s: 'x', arr: [1, 2] },
    { ok: true, n: null },
    { ok: true, a: { b: [1, { c: 2 }] } },
    { ok: true, o: {}, a: [] },
    { ok: true, f: false, z: 0 },
    { ok: true, t: '提交成功 ✅ 中文与 emoji' },
  ]
  for (const value of cases) {
    assertLossless(value, JSON.stringify(value))
    const out = sanitizeToolResult(value)
    assert.deepEqual(out, value, '内容必须与输入完全一致')
    assert.equal(out, value, '无需修复时必须返回原引用，不能重建对象')
  }
})

test('不吞掉真正的缺陷：非本模块负责的非法值原样透传', () => {
  // Each of these is a real defect in a tool result. Coercing them would hand
  // the model plausible-looking garbage, so they must stay rejected.
  const cases = [
    ['NaN', { ok: true, n: Number.NaN }],
    ['Infinity', { ok: true, n: Number.POSITIVE_INFINITY }],
    ['-0', { ok: true, n: -0 }],
    ['Date', { ok: true, d: new Date() }],
    ['Map', { ok: true, m: new Map() }],
    ['class 实例', { ok: true, c: new (class Foo { constructor() { this.x = 1 } })() }],
  ]
  for (const [label, value] of cases) {
    assert.equal(isLossless(value), false, `前提：${label} 必须不是无损 JSON`)
    const out = sanitizeToolResult(value)
    assert.equal(isLossless(out), false, `${label} 不应被兜底层修好`)
    assert.equal(out, value, `${label} 应原样透传`)
  }
})

test('循环引用：不挂起、不抛错、原样透传', () => {
  const cyc = { ok: true }
  cyc.self = cyc
  assert.equal(isLossless(cyc), false)
  const out = sanitizeToolResult(cyc)
  assert.equal(out, cyc)
  assert.equal(isLossless(out), false)
})

test('稀疏数组与符号键保持被宿主拒绝的状态', () => {
  const sparse = { ok: true, arr: new Array(3) } // 3 个洞
  assert.equal(isLossless(sparse), false, '前提：稀疏数组不是无损 JSON')
  assert.equal(isLossless(sanitizeToolResult(sparse)), false, '不得把洞补成 null')

  const withSymbol = { ok: true }
  withSymbol[Symbol('s')] = 1
  assert.equal(isLossless(withSymbol), false, '前提：符号键不是无损 JSON')
  assert.equal(isLossless(sanitizeToolResult(withSymbol)), false, '不得丢掉符号键后冒充合法')
})

test('顶层 undefined 与非对象值原样返回', () => {
  // A tool returning nothing at all is a defect; it must stay visible.
  assert.equal(sanitizeToolResult(undefined), undefined)
  assert.equal(sanitizeToolResult(null), null)
  assert.equal(sanitizeToolResult('text'), 'text')
  assert.equal(sanitizeToolResult(0), 0)
  assert.equal(sanitizeToolResult(false), false)
})

test('withLosslessResult 包装 execute 并保留其余字段', async () => {
  const tool = {
    name: 'devflow_x',
    description: 'd',
    parameters: { type: 'object', properties: {} },
    output: { schema: {}, render: () => [] },
    async execute(args, exec) { return { ok: true, got: args?.n, push: undefined } },
  }
  const wrapped = withLosslessResult(tool)
  assert.equal(wrapped.name, 'devflow_x')
  assert.equal(wrapped.description, 'd')
  assert.deepEqual(wrapped.parameters, tool.parameters)
  assert.equal(wrapped.output, tool.output, 'output 必须原样保留，不能被替换')

  const result = await wrapped.execute({ n: 7 }, {})
  assertLossless(result, '包装后的返回值')
  assert.equal(Object.hasOwn(result, 'push'), false)
  assert.equal(result.got, 7)
})

test('withLosslessResult 把调用方 receiver 原样传给原 execute', async () => {
  const tool = {
    name: 'devflow_y',
    async execute() { return { ok: true, receiver: this } },
  }
  const wrapped = withLosslessResult(tool)
  const result = await wrapped.execute.call(tool, {}, {})
  assert.equal(result.receiver, tool, 'this 必须仍指向原工具对象')
})

test('withLosslessResult 透传异常与同步返回值', async () => {
  const failing = withLosslessResult({ name: 'a', execute: async () => { throw new Error('boom') } })
  await assert.rejects(() => failing.execute({}, {}), /boom/)

  const synchronous = withLosslessResult({ name: 'b', execute: () => ({ ok: true, v: undefined }) })
  const result = await synchronous.execute({}, {})
  assertLossless(result, '同步返回值')
  assert.equal(Object.hasOwn(result, 'v'), false)
})

test('withLosslessResult 对非工具参数是安全的空操作', () => {
  for (const value of [undefined, null, 1, 'x', {}, { name: 'no-execute' }, []]) {
    assert.equal(withLosslessResult(value), value, '非工具必须原样返回，便于无条件调用')
  }
})

test('兜底不影响需要保留空值语义的字段', async () => {
  // `pull: null` and `ok: false` are meaningful and must survive.
  const wrapped = withLosslessResult({
    name: 'c',
    async execute() { return { ok: false, error: 'x', pull: null, changed: [], count: 0 } },
  })
  const result = await wrapped.execute({}, {})
  assertLossless(result, '契约字段')
  assert.equal(result.ok, false)
  assert.equal(result.pull, null)
  assert.deepEqual(result.changed, [])
  assert.equal(result.count, 0)
})
