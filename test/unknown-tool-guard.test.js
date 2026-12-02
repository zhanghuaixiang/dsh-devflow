import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeName,
  boundedEditDistance,
  similaritySuggestions,
  unknownToolMessage,
  registerUnknownToolGuard,
} from '../src/unknown-tool-guard.js'

test('normalizeName 只保留字母数字并转小写', () => {
  assert.equal(normalizeName('SkillSkill'), 'skillskill')
  assert.equal(normalizeName('dev_flow-team'), 'devflowteam')
  assert.equal(normalizeName(''), '')
})

test('boundedEditDistance 有界且正确', () => {
  assert.equal(boundedEditDistance('skillskill', 'skill', 2), 2 + 1)
  assert.equal(boundedEditDistance('skill', 'skills', 2), 1)
  assert.equal(boundedEditDistance('grep', 'grep', 2), 0)
  assert.equal(boundedEditDistance('cat', 'glob', 2), 2 + 1)
  // 下划线不是这个函数的职责——调用方先过 normalizeName
  assert.equal(boundedEditDistance(normalizeName('task_board_get'), 'taskboardget', 2), 0)
})

test('similaritySuggestions：拼接词命中子串，排序后最多 3 个', () => {
  const known = ['skill', 'glob', 'grep', 'read', 'skills', 'skilltool']
  // `skillskill` contains `skill`/`skills` → containment rank 0, ties break alphabetically;
  // `skilltool` is a containment miss the other way (target does not include it) and distance > 2
  assert.deepEqual(similaritySuggestions('skillskill', known), ['skill', 'skills'])
  // 编辑距离 2 以内才进候选
  assert.deepEqual(similaritySuggestions('grpe', known), ['grep'])
  assert.deepEqual(similaritySuggestions('zzzzzzz', known), [])
  // 相等（normalize 后）不算建议——那个名字本来就能解析
  assert.deepEqual(similaritySuggestions('skill', ['skill', 'grep']), [])
})

test('unknownToolMessage：skill 类拼接给出精确调用语法与候选', () => {
  const message = unknownToolMessage('skillskill', ['skill'])
  assert.match(message, /"skillskill" 不存在/)
  assert.match(message, /逐字一致/)
  assert.match(message, /若想加载某个 skill/)
  assert.match(message, /skill 名放进 name 参数/)
  assert.match(message, /skill 工具并传 name: "devflow-team"/)
  assert.match(message, /你可能想调用的是：skill/)
  // 非 skill 类报错不教 skill 语法
  const plain = unknownToolMessage('grpe', ['grep'])
  assert.ok(!plain.includes('skill'), 'plain unknown-tool feedback must not teach skill syntax')
})

/** A tools double mirroring the real service's public query surface. */
function fakeTools({ known = [], hidden = [] } = {}) {
  return {
    schemas(agent) {
      if (agent === 'hidden-agent') return hidden.map(name => ({ name }))
      return known.map(name => ({ name }))
    },
    executable(name, agent) {
      return (agent === 'hidden-agent' ? hidden : known).includes(name) ? { name } : undefined
    },
    get(name, agent) {
      return this.executable(name, agent)
    },
  }
}

/** A cordis ctx double that captures the one `tools/pre-execute` listener. */
function fakeCtx(tools) {
  const listeners = {}
  return {
    listeners,
    get(service) {
      return service === 'tools' ? tools : undefined
    },
    tools,
    on(event, handler) {
      listeners[event] = handler
    },
  }
}

const next = () => ({ kind: 'allow' })

test('护栏放行已知工具，拦截未知名字并给纠正反馈', async () => {
  const ctx = fakeCtx(fakeTools({ known: ['skill', 'grep', 'read', 'glob', 'devflow_team'] }))
  registerUnknownToolGuard(ctx)
  const guard = ctx.listeners['tools/pre-execute']
  assert.ok(guard, 'guard listener must be registered on tools/pre-execute')

  // known tool passes through untouched
  const allowed = await guard({ name: 'skill', agent: undefined, toolSet: undefined }, next)
  assert.deepEqual(allowed, { kind: 'allow' })

  // unknown concatenated name is denied with corrective feedback
  const denied = await guard({ name: 'skillskill', agent: undefined, toolSet: undefined }, next)
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /"skillskill" 不存在/)
  assert.match(denied.reason, /skill 工具并传 name: "devflow-team"/)
})

test('护栏按调用方可见清单计算建议，不越权', async () => {
  const ctx = fakeCtx(fakeTools({ known: ['read', 'skill'], hidden: ['read'] }))
  registerUnknownToolGuard(ctx)
  const guard = ctx.listeners['tools/pre-execute']

  // the subagent cannot see `skill`, so no skill suggestion from an invisible list
  const denied = await guard({ name: 'skillskill', agent: 'hidden-agent', toolSet: undefined }, next)
  assert.equal(denied.kind, 'deny')
  assert.ok(!denied.reason.includes('你可能想调用的是'), 'no suggestions from an invisible list')

  // the same name from an agent that CAN see `skill` gets the suggestion
  const visible = await guard({ name: 'skillskill', agent: undefined, toolSet: undefined }, next)
  assert.match(visible.reason, /skill/)
})

test('护栏 fail-open：服务缺失、查询抛错、exec 变形都不拦截', async () => {
  // no tools service at all
  const emptyCtx = fakeCtx(undefined)
  registerUnknownToolGuard(emptyCtx)
  assert.deepEqual(
    await emptyCtx.listeners['tools/pre-execute']({ name: 'skillskill' }, next),
    { kind: 'allow' },
  )

  // service whose query surface throws
  const throwingCtx = fakeCtx({
    schemas: () => { throw new Error('boom') },
    executable: () => { throw new Error('boom') },
  })
  registerUnknownToolGuard(throwingCtx)
  assert.deepEqual(
    await throwingCtx.listeners['tools/pre-execute']({ name: 'skillskill' }, next),
    { kind: 'allow' },
  )

  // malformed exec shapes
  const ctx = fakeCtx(fakeTools({ known: ['skill'] }))
  registerUnknownToolGuard(ctx)
  const guard = ctx.listeners['tools/pre-execute']
  assert.deepEqual(await guard(undefined, next), { kind: 'allow' })
  assert.deepEqual(await guard({ name: '' }, next), { kind: 'allow' })
  assert.deepEqual(await guard({ name: 42 }, next), { kind: 'allow' })
})

test('registerUnknownToolGuard 对无 ctx.on 的上下文静默跳过', () => {
  assert.doesNotThrow(() => registerUnknownToolGuard({}))
  assert.doesNotThrow(() => registerUnknownToolGuard(undefined))
})
