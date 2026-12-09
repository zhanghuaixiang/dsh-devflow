import { execFile } from 'node:child_process'
import { isAbsolute, join, relative } from 'node:path'

function toWorkspacePath(root, repoRoot, gitPath) {
  const abs = isAbsolute(gitPath) ? gitPath : join(repoRoot, gitPath)
  const rel = relative(root, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.replace(/\\/g, '/')
}

/** Parse `git diff --name-status -z` output. */
export function parseNameStatusZ(text) {
  const tokens = String(text).split('\0')
  const files = []
  let i = 0
  while (i < tokens.length) {
    const status = tokens[i]
    if (!status) { i += 1; continue }
    const code = status[0]
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i + 1]
      const newPath = tokens[i + 2]
      i += 3
      if (!newPath) continue
      files.push({ path: newPath, oldPath, changeType: code === 'R' ? 'renamed' : 'added' })
      continue
    }
    const path = tokens[i + 1]
    i += 2
    if (!path) continue
    const changeType = code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified'
    files.push({ path, changeType })
  }
  return files
}

/** Fallback parser for `git status --porcelain -z` (used when the base has no commits yet). */
export function parseStatusZ(text) {
  const tokens = String(text).split('\0')
  const files = []
  let i = 0
  while (i < tokens.length) {
    const entry = tokens[i]
    if (!entry || entry.length < 4) { i += 1; continue }
    const code = entry.slice(0, 2)
    const path = entry.slice(3)
    i += 1
    if (code.includes('R') || code.includes('C')) {
      const other = tokens[i]
      i += 1
      const oldPath = other ?? path
      files.push({ path, oldPath, changeType: code.includes('R') ? 'renamed' : 'added' })
      continue
    }
    const changeType = code === '??' ? 'added' : code.includes('D') ? 'deleted' : 'modified'
    if (path) files.push({ path, changeType })
  }
  return files
}

function defaultRunGit(args, { root, signal, timeoutMs }) {
  return new Promise((resolvePromise, reject) => {
    execFile('git', args, {
      cwd: root,
      signal,
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        const message = String(stderr || '').trim() || error.message
        reject(Object.assign(new Error(message), { code: error.code, gitArgs: args }))
        return
      }
      resolvePromise(stdout)
    })
  })
}

/**
 * Collect committed changes inside a commit range `from..to` via
 * `git diff --name-status`. Unlike the working-tree mode there is no
 * untracked/status fallback: the range is explicit user input, so a bad
 * revision must fail loudly instead of silently degrading.
 * Returns `{ kind: 'not-git' }` outside a repository; `runGit` is injectable for tests.
 */
export async function collectRangeChanges({
  root,
  range,
  signal,
  timeoutMs = 15000,
  runGit = defaultRunGit,
}) {
  const { from, to } = range ?? {}
  if (!from || !to) throw new Error('DevFlow: 区间解析失败：--range 需要 A..B 两个端点')
  const opts = { root, signal, timeoutMs }
  let inside
  try {
    inside = String(await runGit(['rev-parse', '--is-inside-work-tree'], opts)).trim()
  } catch (error) {
    // Sandbox or permission errors should not be treated as "not a git repo".
    if (/sandbox|access denied|eperm|permission/i.test(String(error?.message ?? error))) {
      throw new Error(`DevFlow: Git 命令被沙箱或权限拦截（${error.message}）。请在完全权限下运行，或手动传 paths。`)
    }
    return { kind: 'not-git' }
  }
  if (inside !== 'true') return { kind: 'not-git' }

  let repoRoot = root
  try {
    const top = String(await runGit(['rev-parse', '--show-toplevel'], opts)).trim()
    if (top && isAbsolute(top)) repoRoot = top
  } catch (error) {
    if (/sandbox|access denied|eperm|permission/i.test(String(error?.message ?? error))) {
      throw new Error(`DevFlow: Git 命令被沙箱或权限拦截（${error.message}）。请在完全权限下运行，或手动传 paths。`)
    }
    // keep the session directory as the repository root
  }
  const repoOpts = { root: repoRoot, signal, timeoutMs }

  let rawFiles
  try {
    const out = await runGit(['-c', 'core.quotepath=false', 'diff', '--name-status', '-M', '--no-ext-diff', '-z', from, to], repoOpts)
    rawFiles = parseNameStatusZ(out)
  } catch (error) {
    if (/sandbox|access denied|eperm|permission/i.test(String(error?.message ?? error))) {
      throw new Error(`DevFlow: Git diff 被沙箱或权限拦截（${error.message}）。请在完全权限下运行，或手动传 paths。`)
    }
    // No status fallback here: a bad revision/unborn branch in an explicit
    // range is user input error and must be reported, not papered over.
    throw new Error(`DevFlow: 区间解析失败：${error.message}`)
  }

  const skippedOutside = []
  const files = []
  for (const file of rawFiles) {
    const path = toWorkspacePath(root, repoRoot, file.path)
    if (!path) {
      skippedOutside.push(file.path)
      continue
    }
    const oldPath = file.oldPath ? toWorkspacePath(root, repoRoot, file.oldPath) : undefined
    files.push({ ...file, path, ...(oldPath ? { oldPath } : {}) })
  }

  return { kind: 'git-range', range: { from, to }, base: from, repoRoot, files, skippedOutside, sessionRoot: root }
}

/**
 * Collect working-tree changes relative to `base`.
 * Returns `{ kind: 'not-git' }` outside a repository; `runGit` is injectable for tests.
 */
export async function collectGitChanges({
  root,
  base = 'HEAD',
  signal,
  timeoutMs = 15000,
  runGit = defaultRunGit,
}) {
  const opts = { root, signal, timeoutMs }
  let inside
  try {
    inside = String(await runGit(['rev-parse', '--is-inside-work-tree'], opts)).trim()
  } catch (error) {
    // Sandbox or permission errors should not be treated as "not a git repo".
    if (/sandbox|access denied|eperm|permission/i.test(String(error?.message ?? error))) {
      throw new Error(`DevFlow: Git 命令被沙箱或权限拦截（${error.message}）。请在完全权限下运行，或手动传 paths。`)
    }
    return { kind: 'not-git' }
  }
  if (inside !== 'true') return { kind: 'not-git' }

  let repoRoot = root
  try {
    const top = String(await runGit(['rev-parse', '--show-toplevel'], opts)).trim()
    if (top && isAbsolute(top)) repoRoot = top
  } catch (error) {
    if (/sandbox|access denied|eperm|permission/i.test(String(error?.message ?? error))) {
      throw new Error(`DevFlow: Git 命令被沙箱或权限拦截（${error.message}）。请在完全权限下运行，或手动传 paths。`)
    }
    // keep the session directory as the repository root
  }
  const repoOpts = { root: repoRoot, signal, timeoutMs }

  // Collect uncommitted changes (staged + unstaged + untracked), matching `git status`.
  let rawFiles = []
  try {
    const stagedOut = await runGit(['-c', 'core.quotepath=false', 'diff', '--cached', '--name-status', '-M', '--no-ext-diff', '-z'], repoOpts)
    rawFiles.push(...parseNameStatusZ(stagedOut))
  } catch (error) {
    if (/sandbox|access denied|eperm|permission/i.test(String(error?.message ?? error))) {
      throw new Error(`DevFlow: Git diff --cached 被沙箱或权限拦截（${error.message}）。请在完全权限下运行，或手动传 paths。`)
    }
    // ignore and continue; status will cover staged files too
  }

  try {
    const unstagedOut = await runGit(['-c', 'core.quotepath=false', 'diff', '--name-status', '-M', '--no-ext-diff', '-z'], repoOpts)
    for (const file of parseNameStatusZ(unstagedOut)) {
      if (!rawFiles.some(f => f.path === file.path)) rawFiles.push(file)
    }
  } catch (error) {
    if (/sandbox|access denied|eperm|permission/i.test(String(error?.message ?? error))) {
      throw new Error(`DevFlow: Git diff 被沙箱或权限拦截（${error.message}）。请在完全权限下运行，或手动传 paths。`)
    }
    // fall back to status below
  }

  // Fallback when diff commands fail entirely (e.g. unborn branch).
  if (!rawFiles.length) {
    try {
      const out = await runGit(['-c', 'core.quotepath=false', 'status', '--porcelain', '-z'], repoOpts)
      rawFiles = parseStatusZ(out)
    } catch (statusError) {
      if (/sandbox|access denied|eperm|permission/i.test(String(statusError?.message ?? statusError))) {
        throw new Error(`DevFlow: Git status 被沙箱或权限拦截（${statusError.message}）。请在完全权限下运行，或手动传 paths。`)
      }
      throw new Error(`DevFlow: Git 变更检测失败：${statusError.message}`)
    }
  }

  const skippedOutside = []
  const files = []
  for (const file of rawFiles) {
    const path = toWorkspacePath(root, repoRoot, file.path)
    if (!path) {
      skippedOutside.push(file.path)
      continue
    }
    const oldPath = file.oldPath ? toWorkspacePath(root, repoRoot, file.oldPath) : undefined
    files.push({ ...file, path, ...(oldPath ? { oldPath } : {}) })
  }

  const untrackedOut = await runGit(['ls-files', '--others', '--exclude-standard', '-z'], repoOpts)
  for (const rawPath of untrackedOut.split('\0')) {
    if (!rawPath) continue
    const path = toWorkspacePath(root, repoRoot, rawPath)
    if (!path) {
      skippedOutside.push(rawPath)
      continue
    }
    if (!files.some(file => file.path === path)) files.push({ path, changeType: 'added' })
  }

  return { kind: 'git', base, repoRoot, files, skippedOutside, sessionRoot: root }
}
