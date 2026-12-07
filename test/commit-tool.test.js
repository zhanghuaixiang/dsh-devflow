import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createCommitTool } from '../src/tool.js'

const root = fileURLToPath(new URL('./fixture/', import.meta.url))

const ok = stdout => ({ code: 0, stdout, stderr: '' })

function fakeGit() {
  const calls = []
  const run = async args => {
    calls.push(args)
    const [command] = args
    if (command === 'rev-parse' && args[1] === '--is-inside-work-tree') return ok('true')
    if (command === 'rev-parse' && args.includes('--short')) return ok('abc1234')
    if (command === 'rev-parse') return ok('origin/main')
    if (command === 'symbolic-ref') return ok('main')
    if (command === 'status') return ok(' M src/components/Button.vue\n')
    if (command === 'diff') return ok('src/components/Button.vue\n')
    if (command === 'commit') return ok('commit ok')
    if (['fetch', 'add', 'pull', 'push'].includes(command)) return ok('')
    return ok('')
  }
  return { run, calls }
}

const config = { cache: { enabled: false } }

test('提交确认：选【是】后才执行 git 提交，并回显提交信息', async () => {
  const git = fakeGit()
  const asked = []
  const tool = createCommitTool({
    getRoot: () => root,
    config,
    gitRunner: git.run,
    askUser: async request => {
      asked.push(request)
      return { answers: [{ id: 'confirm-commit', selected: ['是'] }] }
    },
  })
  const value = await tool.execute({ type: 'feature', id: '10086', paths: ['src/components/Button.vue'] }, {})
  assert.equal(value.ok, true)
  assert.match(value.message, /^feature#10086 /)
  assert.equal(value.commit.message, value.message)
  assert.equal(asked.length, 1)
  const question = asked[0].questions[0]
  assert.deepEqual(question.options.map(option => option.label), ['是', '否'])
  assert.match(question.question, /feature#10086/)
  assert.ok(git.calls.some(args => args[0] === 'commit'))
})

test('提交确认：选【否】时不执行任何 git 操作', async () => {
  const git = fakeGit()
  const tool = createCommitTool({
    getRoot: () => root,
    config,
    gitRunner: git.run,
    askUser: async () => ({ answers: [{ id: 'confirm-commit', selected: ['否'] }] }),
  })
  const value = await tool.execute({ type: 'bugfix', id: '7', paths: ['src/components/Button.vue'] }, {})
  assert.equal(value.cancelled, true)
  assert.equal(value.ok, false)
  assert.match(value.message, /^bugfix#7 /)
  assert.ok(!git.calls.some(args => args[0] === 'commit' || args[0] === 'add'))
})

test('无法弹确认时返回 needsConfirmation，不提交', async () => {
  const git = fakeGit()
  const tool = createCommitTool({ getRoot: () => root, config, gitRunner: git.run })
  const value = await tool.execute({ type: 'change', id: '3', paths: ['src/components/Button.vue'] }, {})
  assert.equal(value.needsConfirmation, true)
  assert.match(value.message, /^change#3 /)
  assert.deepEqual(value.options, ['是', '否'])
  assert.ok(!git.calls.some(args => args[0] === 'commit'))
})

test('指令发起后无法弹确认：确认前不提交，用户确认后可重试', async () => {
  const git = fakeGit()
  const tool = createCommitTool({ getRoot: () => root, config, gitRunner: git.run })
  const args = { type: 'feature', id: '9', paths: ['src/components/Button.vue'] }
  const pending = await tool.execute(args, {})
  assert.equal(pending.needsConfirmation, true)
  assert.ok(!git.calls.some(args => args[0] === 'add' || args[0] === 'commit'))
  const confirmed = await tool.execute({ ...args, confirmed: true }, {})
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.message, pending.message)
  assert.equal(git.calls.filter(args => args[0] === 'commit').length, 1)
})

test('confirmed:true 跳过询问并直接提交', async () => {
  const git = fakeGit()
  let asked = false
  const tool = createCommitTool({
    getRoot: () => root,
    config,
    gitRunner: git.run,
    askUser: async () => { asked = true; throw new Error('should not ask') },
  })
  const value = await tool.execute({ type: 'feature', id: '9', confirmed: true, paths: ['src/components/Button.vue'] }, {})
  assert.equal(value.ok, true)
  assert.equal(asked, false)
  assert.match(value.message, /^feature#9 /)
})

test('没有可提交变更时先报错，不弹确认', async () => {
  const git = fakeGit()
  git.run = async args => {
    if (args[0] === 'status') return ok('')
    if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return ok('true')
    if (args[0] === 'symbolic-ref') return ok('main')
    return ok('')
  }
  let asked = false
  const tool = createCommitTool({
    getRoot: () => root,
    config,
    gitRunner: git.run,
    askUser: async () => { asked = true; return { answers: [{ id: 'confirm-commit', selected: ['是'] }] } },
  })
  await assert.rejects(
    () => tool.execute({ type: 'feature', id: '1', paths: ['src/components/Button.vue'] }, {}),
    /没有可提交的变更/,
  )
  assert.equal(asked, false)
})

/**
 * Walk a tool result the way the Host's `snapshotJsonValue` does and report the
 * first path that makes it non-lossless.
 *
 * The Host snapshots every tool result as lossless JSON before the model sees
 * it. A single `undefined` value — even inside an otherwise valid object —
 * rejects the ENTIRE result with
 * `tool "<name>" returned invalid output: value is not lossless JSON`.
 * `JSON.stringify` is not sufficient to detect this: it silently drops
 * `undefined` keys, so the payload looks fine while the real snapshot fails.
 */
function findLossyPath(value, path = 'value') {
  if (value === undefined) return path
  if (value === null) return null
  const type = typeof value
  if (type === 'boolean' || type === 'string') return null
  if (type === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? null : path
  if (type !== 'object') return path
  const proto = Object.getPrototypeOf(value)
  if (Array.isArray(value)) {
    if (proto !== Array.prototype) return path
    for (let i = 0; i < value.length; i++) {
      const bad = findLossyPath(value[i], `${path}[${i}]`)
      if (bad) return bad
    }
    return null
  }
  if (proto !== Object.prototype && proto !== null) return path
  for (const key of Object.keys(value)) {
    const bad = findLossyPath(value[key], `${path}.${key}`)
    if (bad) return bad
  }
  return null
}

function assertLosslessResult(value, label) {
  const bad = findLossyPath(value)
  assert.equal(bad, null, `${label}: 工具返回值在 ${bad} 处不可无损序列化，宿主会整体拒收该结果`)
  // Round-trip as a second, independent check.
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${label}: JSON 往返不一致`)
}

/**
 * Regression guard for `tool "devflow_commit" returned invalid output: value is
 * not lossless JSON`.
 *
 * `commitChanges()` declared `let pushResult` and always wrote the `push` key
 * into its success return. With the default `push: false` the key held
 * `undefined`, so the Host rejected the result as non-lossless JSON — the commit
 * itself succeeded on disk, which made it look like a cosmetic reporting bug
 * rather than a broken tool contract.
 */
test('返回值无损：成功后未推送时不得出现 push: undefined', async () => {
  const git = fakeGit()
  const tool = createCommitTool({
    getRoot: () => root,
    config,
    gitRunner: git.run,
    askUser: async () => ({ answers: [{ id: 'confirm-commit', selected: ['是'] }] }),
  })
  const value = await tool.execute({ type: 'feature', id: '10086', paths: ['src/components/Button.vue'] }, {})
  assert.equal(value.ok, true)
  assert.ok(Object.prototype.hasOwnProperty.call(value, 'version'))
  // The exact shape that used to leak: a present key holding `undefined`.
  assert.equal(
    Object.prototype.hasOwnProperty.call(value, 'push'),
    false,
    '未执行 push 时不能写出 push 键（其值为 undefined，宿主会整体拒收结果）',
  )
  assertLosslessResult(value, '提交成功（未推送）')
})

test('返回值无损：push 开启并成功时保留 push 对象', async () => {
  const git = fakeGit()
  const tool = createCommitTool({
    getRoot: () => root,
    config,
    gitRunner: git.run,
    askUser: async () => ({ answers: [{ id: 'confirm-commit', selected: ['是'] }] }),
  })
  const value = await tool.execute({ type: 'feature', id: '10087', push: true, paths: ['src/components/Button.vue'] }, {})
  assert.deepEqual(value.push, { ok: true })
  assertLosslessResult(value, '提交成功并推送')
})

test('返回值无损：dryRun、needsConfirmation、cancelled 三种分支', async () => {
  const dryGit = fakeGit()
  const dryTool = createCommitTool({ getRoot: () => root, config, gitRunner: dryGit.run })
  const dry = await dryTool.execute({ type: 'change', id: '2', dryRun: true, paths: ['src/components/Button.vue'] }, {})
  assertLosslessResult(dry, 'dryRun')

  const noAskTool = createCommitTool({ getRoot: () => root, config, gitRunner: fakeGit().run })
  const needsConfirm = await noAskTool.execute({ type: 'bugfix', id: '3', paths: ['src/components/Button.vue'] }, {})
  assert.equal(needsConfirm.needsConfirmation, true)
  assertLosslessResult(needsConfirm, 'needsConfirmation')

  const cancelTool = createCommitTool({
    getRoot: () => root,
    config,
    gitRunner: fakeGit().run,
    askUser: async () => ({ answers: [{ id: 'confirm-commit', selected: ['否'] }] }),
  })
  const cancelled = await cancelTool.execute({ type: 'bugfix', id: '4', paths: ['src/components/Button.vue'] }, {})
  assert.equal(cancelled.cancelled, true)
  assertLosslessResult(cancelled, 'cancelled')
})
