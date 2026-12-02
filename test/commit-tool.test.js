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
