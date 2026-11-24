import test from 'node:test'
import assert from 'node:assert/strict'
import { collectGitChanges, parseNameStatusZ, parseStatusZ } from '../src/changes/git.js'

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
