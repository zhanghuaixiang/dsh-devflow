import test from 'node:test'
import assert from 'node:assert/strict'
import { collectGitChanges, collectRangeChanges, parseNameStatusZ, parseStatusZ } from '../src/changes/git.js'

test('parseNameStatusZ 解析修改/重命名/新增/删除', () => {
  const text = 'M\0a.js\0R100\0old.js\0new.js\0A\0b.js\0D\0c.js\0'
  assert.deepEqual(parseNameStatusZ(text), [
    { path: 'a.js', changeType: 'modified' },
    { path: 'new.js', oldPath: 'old.js', changeType: 'renamed' },
    { path: 'b.js', changeType: 'added' },
    { path: 'c.js', changeType: 'deleted' },
  ])
})

test('parseStatusZ 兜底解析未跟踪与删除', () => {
  const text = '?? new.js\0 M changed.js\0 D deleted.js\0'
  assert.deepEqual(parseStatusZ(text), [
    { path: 'new.js', changeType: 'added' },
    { path: 'changed.js', changeType: 'modified' },
    { path: 'deleted.js', changeType: 'deleted' },
  ])
})

test('collectGitChanges 使用注入 runner 合并 staged/unstaged/untracked', async () => {
  const calls = []
  const runGit = async args => {
    calls.push(args)
    if (args[0] === 'rev-parse') return 'true\n'
    if (args.includes('--cached')) return 'M\0staged.js\0'
    if (args.includes('diff') && !args.includes('--cached')) return 'M\0unstaged.js\0'
    if (args.includes('ls-files')) return 'untracked.js\0'
    return ''
  }
  const result = await collectGitChanges({ root: '/tmp/workspace', runGit })
  assert.equal(result.kind, 'git')
  const paths = result.files.map(f => f.path).sort()
  assert.deepEqual(paths, ['staged.js', 'unstaged.js', 'untracked.js'])
  assert.ok(!calls.some(args => args.includes('status')))
})

test('collectGitChanges diff 失败时回退到 status', async () => {
  const runGit = async args => {
    if (args[0] === 'rev-parse') return 'true\n'
    if (args.includes('--cached')) throw new Error('fatal: bad revision')
    if (args.includes('diff') && !args.includes('--cached')) throw new Error('fatal: bad revision')
    if (args.includes('status')) return ' M fallback.js\0'
    if (args.includes('ls-files')) return ''
    return ''
  }
  const result = await collectGitChanges({ root: '/tmp/workspace', runGit })
  assert.deepEqual(result.files.map(f => f.path), ['fallback.js'])
})

test('collectGitChanges 在非 Git 目录返回 not-git', async () => {
  const runGit = async () => {
    throw new Error('fatal: not a git repository')
  }
  const result = await collectGitChanges({ root: '/tmp/workspace', runGit })
  assert.equal(result.kind, 'not-git')
})

test('collectGitChanges 从子目录调用时映射回会话相对路径', async () => {
  const { join, resolve } = await import('node:path')
  const repoRoot = resolve('virtual-repo')
  const sessionRoot = join(repoRoot, 'packages', 'app')
  const runGit = async args => {
    if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return 'true\n'
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${repoRoot}\n`
    if (args.includes('diff')) return 'M\0packages/app/src/a.js\0'
    if (args.includes('ls-files')) return 'packages/app/src/new.js\0'
    return ''
  }
  const result = await collectGitChanges({ root: sessionRoot, runGit })
  assert.deepEqual(result.files.map(file => file.path), ['src/a.js', 'src/new.js'])
})

function rangeRunner(calls, { diff = '', failDiffWith = null } = {}) {
  return async args => {
    calls.push(args)
    if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return 'true\n'
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return '/tmp/workspace\n'
    if (args.includes('diff')) {
      if (failDiffWith) throw new Error(failDiffWith)
      return diff
    }
    return ''
  }
}

test('collectRangeChanges 解析区间内的 M/A/D/R 变更', async () => {
  const calls = []
  const runGit = rangeRunner(calls, {
    diff: 'M\0a.js\0A\0b.js\0D\0c.js\0R100\0old.js\0new.js\0',
  })
  const result = await collectRangeChanges({ root: '/tmp/workspace', range: { from: 'HEAD~3', to: 'HEAD' }, runGit })
  assert.equal(result.kind, 'git-range')
  assert.equal(result.base, 'HEAD~3')
  assert.deepEqual(result.range, { from: 'HEAD~3', to: 'HEAD' })
  assert.deepEqual(result.files, [
    { path: 'a.js', changeType: 'modified' },
    { path: 'b.js', changeType: 'added' },
    { path: 'c.js', changeType: 'deleted' },
    { path: 'new.js', oldPath: 'old.js', changeType: 'renamed' },
  ])
  // exactly one diff, carrying both range endpoints
  const diffCall = calls.find(args => args.includes('diff'))
  assert.ok(diffCall)
  assert.ok(diffCall.includes('HEAD~3'))
  assert.ok(diffCall.includes('HEAD'))
  assert.ok(!calls.some(args => args.includes('status')))
})

test('collectRangeChanges 在非 Git 目录返回 not-git', async () => {
  const runGit = async () => {
    throw new Error('fatal: not a git repository')
  }
  const result = await collectRangeChanges({ root: '/tmp/workspace', range: { from: 'HEAD~1', to: 'HEAD' }, runGit })
  assert.equal(result.kind, 'not-git')
})

test('collectRangeChanges diff 抛非沙箱错误时明确报错且不回退 status', async () => {
  const calls = []
  const runGit = rangeRunner(calls, { failDiffWith: 'fatal: ambiguous argument \'HEAD~3..HEAD\': unknown revision' })
  await assert.rejects(
    () => collectRangeChanges({ root: '/tmp/workspace', range: { from: 'HEAD~3', to: 'HEAD' }, runGit }),
    error => {
      assert.ok(/区间解析失败/.test(error.message))
      assert.ok(/ambiguous argument/.test(error.message))
      return true
    },
  )
  assert.ok(!calls.some(args => args.includes('status')))
})

test('collectRangeChanges diff 被沙箱拦截时抛沙箱文案', async () => {
  const runGit = rangeRunner([], { failDiffWith: 'spawn git EPERM: operation not permitted, access denied' })
  await assert.rejects(
    () => collectRangeChanges({ root: '/tmp/workspace', range: { from: 'HEAD~3', to: 'HEAD' }, runGit }),
    error => {
      assert.ok(/沙箱或权限拦截/.test(error.message))
      assert.ok(!/区间解析失败/.test(error.message))
      return true
    },
  )
})

test('collectRangeChanges 从子目录调用时映射回会话相对路径', async () => {
  const { join, resolve } = await import('node:path')
  const repoRoot = resolve('virtual-repo')
  const sessionRoot = join(repoRoot, 'packages', 'app')
  const calls = []
  const runGit = async args => {
    calls.push(args)
    if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return 'true\n'
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${repoRoot}\n`
    if (args.includes('diff')) return 'M\0packages/app/src/a.js\0R100\0packages/app/src/old.js\0packages/app/src/new.js\0'
    return ''
  }
  const result = await collectRangeChanges({ root: sessionRoot, range: { from: 'v1', to: 'v2' }, runGit })
  assert.deepEqual(result.files.map(file => file.path), ['src/a.js', 'src/new.js'])
  assert.equal(result.files[1].oldPath, 'src/old.js')
  const diffCall = calls.find(args => args.includes('diff'))
  assert.ok(diffCall.includes('v1') && diffCall.includes('v2'))
})

test('collectRangeChanges 空区间 diff 返回空 files', async () => {
  const runGit = rangeRunner([], { diff: '' })
  const result = await collectRangeChanges({ root: '/tmp/workspace', range: { from: 'HEAD', to: 'HEAD' }, runGit })
  assert.equal(result.kind, 'git-range')
  assert.deepEqual(result.files, [])
  assert.deepEqual(result.skippedOutside, [])
})
