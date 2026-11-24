import test from 'node:test'
import assert from 'node:assert/strict'
import { commitChanges, formatCommitMessage, summarizeReport } from '../src/changes/commit.js'

const ok = stdout => ({ code: 0, stdout, stderr: '' })
const fail = stderr => ({ code: 1, stdout: '', stderr })

function fakeGit(overrides = {}) {
  const calls = []
  const run = async args => {
    calls.push(args)
    const [command] = args
    const key = overrides[`${command} ${args.slice(1).join(' ')}`] ?? overrides[command]
    if (key) return typeof key === 'function' ? key(args) : key
    if (command === 'rev-parse' && args[1] === '--is-inside-work-tree') return ok('true')
    if (command === 'rev-parse' && args.includes('--short')) return ok('abc1234')
    if (command === 'rev-parse') return ok('origin/main')
    if (command === 'symbolic-ref') return ok('main')
    if (command === 'status') return ok(' M src/a.js\n')
    if (command === 'diff') return ok('src/a.js\n')
    if (command === 'commit') return ok('[main abc1234] msg')
    if (command === 'fetch' || command === 'add' || command === 'pull' || command === 'push' || command === 'rebase' || command === 'stash') return ok('')
    return ok('')
  }
  return { run, calls }
}

test('提交信息格式：type#编号 摘要', () => {
  assert.equal(formatCommitMessage({ type: 'feature', id: '10086', summary: '新增登录页' }), 'feature#10086 新增登录页')
  assert.equal(formatCommitMessage({ type: 'bugfix', id: 'BUG-12', summary: '  修复  白屏 ' }), 'bugfix#BUG-12 修复 白屏')
  assert.throws(() => formatCommitMessage({ type: 'feat', id: '1', summary: 'x' }), /type/)
  assert.throws(() => formatCommitMessage({ type: 'feature', id: '需求 1', summary: 'x' }), /需求编号/)
  assert.throws(() => formatCommitMessage({ type: 'feature', id: '1', summary: '' }), /摘要/)
})

test('自动总结：来自影响报告', () => {
  const summary = summarizeReport({
    changed: ['src/components/Button.vue', 'src/pages/Home.vue'],
    contracts: [{ kind: 'prop-added-required' }],
  })
  assert.match(summary, /2 个文件/)
  assert.match(summary, /Button\.vue/)
  assert.match(summary, /props/)
})

test('提交成功：fetch + commit + rebase + push', async () => {
  const git = fakeGit({ 'rev-list --count HEAD..@{u}': ok('1') })
  const result = await commitChanges({
    root: '/tmp/workspace',
    type: 'feature',
    id: '123',
    summary: '更新按钮',
    push: true,
    runner: git.run,
  })
  assert.equal(result.ok, true)
  assert.equal(result.shortSha, 'abc1234')
  assert.match(result.message, /^feature#123 /)
  assert.equal(result.commit.message, result.message)
  assert.equal(result.pull.rebased, true)
  assert.deepEqual(git.calls[0], ['rev-parse', '--is-inside-work-tree'])
  assert.ok(git.calls.some(args => args[0] === 'commit' && args[1] === '-m'))
  assert.ok(git.calls.some(args => args[0] === 'add' && args[1] === '-A'))
})

test('限定文件提交使用 git add -A -- 路径', async () => {
  const git = fakeGit()
  await commitChanges({
    root: '/tmp/workspace',
    type: 'feature',
    id: '1',
    summary: '更新',
    paths: ['src/a.js'],
    pull: false,
    runner: git.run,
  })
  assert.ok(git.calls.some(args => args[0] === 'add' && args[1] === '-A' && args[2] === '--' && args[3] === 'src/a.js'))
})

test('推送失败：本地提交保留并回传错误', async () => {
  const git = fakeGit({ push: fail('remote rejected: non-fast-forward') })
  const result = await commitChanges({
    root: '/tmp/workspace',
    type: 'feature',
    id: '2',
    summary: '更新',
    pull: false,
    push: true,
    runner: git.run,
  })
  assert.equal(result.ok, false)
  assert.equal(result.committed, true)
  assert.match(result.error, /non-fast-forward/)
  assert.equal(result.commit.message, result.message)
})

test('拉取失败但没有冲突：不标记 conflict，提交保留', async () => {
  const git = fakeGit({
    'rev-list --count HEAD..@{u}': ok('1'),
    stash: ok('Saved working directory'),
    rebase: fail('fatal: unable to access remote'),
    pop: ok('Applied stash'),
    'diff --name-only --diff-filter=U': ok(''),
  })
  const result = await commitChanges({
    root: '/tmp/workspace',
    type: 'change',
    id: '3',
    summary: '更新',
    runner: git.run,
  })
  assert.equal(result.ok, false)
  assert.equal(result.committed, true)
  assert.equal(result.conflict, undefined)
  assert.match(result.error, /unable to access/)
})

test('rebase 失败且无冲突时恢复 stash 并提交', async () => {
  const git = fakeGit({
    'rev-list --count HEAD..@{u}': ok('1'),
    stash: ok('Saved working directory'),
    rebase: fail('fatal: network error'),
    pop: ok('Applied stash'),
    'diff --name-only --diff-filter=U': ok(''),
  })
  const result = await commitChanges({
    root: '/tmp/workspace',
    type: 'feature',
    id: '6',
    summary: '更新',
    runner: git.run,
  })
  assert.equal(result.ok, false)
  assert.equal(result.committed, true)
  assert.ok(git.calls.some(args => args[0] === 'stash' && args[1] === 'pop'))
  assert.ok(git.calls.some(args => args[0] === 'commit'))
})

test('拉取冲突：保留 rebase 现场交给 Agent，并在返回中带提交信息', async () => {
  const git = fakeGit({
    'rev-list --count HEAD..@{u}': ok('2'),
    stash: ok('Saved working directory and index state WIP on main: abc1234 msg'),
    rebase: fail('CONFLICT (content): Merge conflict in src/a.js'),
    'diff --name-only --diff-filter=U': ok('src/a.js\nsrc/b.js\n'),
  })
  const result = await commitChanges({
    root: '/tmp/workspace',
    type: 'change',
    id: '9',
    summary: '调整样式',
    runner: git.run,
  })
  assert.equal(result.ok, false)
  assert.equal(result.committed, undefined)
  assert.equal(result.conflict, true)
  assert.equal(result.rebaseInProgress, true)
  assert.match(result.message, /^change#9 /)
  assert.deepEqual(result.conflicts, ['src/a.js', 'src/b.js'])
  assert.ok(Array.isArray(result.resolution.steps) && result.resolution.steps.length > 0)
  assert.ok(git.calls.some(args => args[0] === 'stash' && args[1] === 'push'))
  assert.ok(!git.calls.some(args => args[0] === 'commit'))
})

test('rebase 成功后恢复 stash 并提交', async () => {
  const git = fakeGit({
    'rev-list --count HEAD..@{u}': ok('1'),
    stash: ok('Saved working directory'),
    rebase: ok('Successfully rebased'),
    pop: ok('Applied stash'),
  })
  const result = await commitChanges({
    root: '/tmp/workspace',
    type: 'feature',
    id: '5',
    summary: '更新',
    pull: true,
    push: false,
    runner: git.run,
  })
  assert.equal(result.ok, true)
  assert.equal(result.pull.rebased, true)
  assert.ok(git.calls.some(args => args[0] === 'stash' && args[1] === 'pop'))
  assert.ok(git.calls.some(args => args[0] === 'commit'))
})

test('没有变更时拒绝提交', async () => {
  const git = fakeGit({ status: ok('') })
  await assert.rejects(
    () => commitChanges({ root: '/tmp/workspace', type: 'bugfix', id: '1', summary: 'x', runner: git.run }),
    /没有可提交的变更/,
  )
})

test('dryRun 只预览，不执行 add/commit', async () => {
  const git = fakeGit()
  const result = await commitChanges({
    root: '/tmp/workspace',
    type: 'bugfix',
    id: '7',
    summary: '修复白屏',
    dryRun: true,
    runner: git.run,
  })
  assert.equal(result.dryRun, true)
  assert.match(result.message, /^bugfix#7 /)
  assert.equal(result.commit.message, result.message)
  assert.ok(!git.calls.some(args => args[0] === 'add' || args[0] === 'commit'))
})
