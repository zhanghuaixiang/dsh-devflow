import { execFile } from 'node:child_process'
import { basename } from '../util.js'

export const COMMIT_TYPES = ['feature', 'change', 'bugfix']

const TYPE_LABEL = { feature: '需求开发', change: '需求修改', bugfix: '缺陷修复' }

function defaultRunGit(args, { root, signal, timeoutMs }) {
  return new Promise(resolvePromise => {
    execFile('git', args, {
      cwd: root,
      signal,
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      resolvePromise({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? error?.message ?? ''),
      })
    })
  })
}

export const COMMIT_TYPE_ALIASES = {
  feature: 'feature',
  需求开发: 'feature',
  需求新增: 'feature',
  新功能: 'feature',
  功能开发: 'feature',
  change: 'change',
  需求修改: 'change',
  需求变更: 'change',
  需求改动: 'change',
  变更: 'change',
  修改: 'change',
  bugfix: 'bugfix',
  缺陷修复: 'bugfix',
  bug修复: 'bugfix',
  fix: 'bugfix',
  修复: 'bugfix',
  缺陷: 'bugfix',
}

const TYPE_ALIASES = COMMIT_TYPE_ALIASES

/** Accept English types or Chinese labels; return the canonical type or null. */
export function normalizeCommitType(value) {
  const key = String(value ?? '').trim()
  return TYPE_ALIASES[key] ?? TYPE_ALIASES[key.toLowerCase()] ?? null
}

export const COMMIT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export function formatCommitMessage({ type, id, summary }) {
  const normalized = normalizeCommitType(type)
  if (!normalized) {
    throw new Error(`DevFlow: type 必须是 ${COMMIT_TYPES.join(' / ')}（或 需求开发/需求修改/缺陷修复）`)
  }
  const cleanId = String(id ?? '').trim()
  if (!COMMIT_ID_PATTERN.test(cleanId)) {
    throw new Error('DevFlow: 需求编号必须是 1~64 位字母/数字/点/下划线/短横线（如 BASE3.2.1）')
  }
  let text = String(summary ?? '').replace(/\s+/g, ' ').trim()
  if (!text) throw new Error('DevFlow: 提交摘要不能为空')
  if (text.length > 72) text = text.slice(0, 72)
  return `${normalized}#${cleanId} ${text}`
}

/** Concise Chinese summary from the impact report. */
export function summarizeReport(report) {
  const files = report.changed ?? []
  if (!files.length) return '更新代码'
  const names = files.slice(0, 2).map(file => basename(file))
  const more = files.length > 2 ? ' 等' : ''
  const kinds = new Set((report.contracts ?? []).map(item => {
    if (item.kind.startsWith('prop')) return 'props'
    if (item.kind.startsWith('emit')) return 'emits'
    if (item.kind.startsWith('scss')) return '样式'
    if (item.kind.startsWith('store')) return 'store'
    if (item.kind.startsWith('i18n')) return '文案'
    if (item.kind === 'signature-changed' || item.kind === 'export-removed') return '接口'
    return ''
  }).filter(Boolean))
  const detail = kinds.size ? `（${[...kinds].slice(0, 3).join('、')}变更）` : ''
  return `更新 ${files.length} 个文件（${names.join('、')}${more}）${detail}`
}

/**
 * Commit local changes, then rebase onto upstream and optionally push.
 * Conflicts keep the rebase in place and are reported; the local commit is kept.
 */
export async function commitChanges({
  root,
  type,
  id,
  summary,
  paths = [],
  pull = true,
  push = false,
  dryRun = false,
  runner = defaultRunGit,
  signal,
  timeoutMs = 30000,
}) {
  const message = formatCommitMessage({ type, id, summary })
  const runGit = args => runner(args, { root, signal, timeoutMs })

  const inside = await runGit(['rev-parse', '--is-inside-work-tree'])
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    throw new Error('DevFlow: 当前目录不是 Git 工作区')
  }
  const branchResult = await runGit(['symbolic-ref', '--short', 'HEAD'])
  if (branchResult.code !== 0) throw new Error('DevFlow: 当前处于 detached HEAD，无法提交')

  const status = await runGit(['status', '--porcelain'])
  if (status.code !== 0) throw new Error(`DevFlow: git status 失败：${status.stderr.trim()}`)
  if (!status.stdout.trim()) throw new Error('DevFlow: 没有可提交的变更')

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      message,
      label: TYPE_LABEL[type],
      branch: branchResult.stdout.trim(),
      changed: status.stdout.split('\n').map(line => line.slice(3).trim()).filter(Boolean),
      commit: {
        message,
        branch: branchResult.stdout.trim(),
        changed: status.stdout.split('\n').map(line => line.slice(3).trim()).filter(Boolean),
        dryRun: true,
      },
    }
  }

  const addArgs = paths.length ? ['add', '-A', '--', ...paths] : ['add', '-A']
  const add = await runGit(addArgs)
  if (add.code !== 0) throw new Error(`DevFlow: git add 失败：${add.stderr.trim()}`)

  const staged = await runGit(['diff', '--cached', '--name-only'])
  if (!staged.stdout.trim()) throw new Error('DevFlow: 暂存区为空，没有可提交的内容')
  const stagedFiles = staged.stdout.split('\n').map(line => line.trim()).filter(Boolean)

  let pullResult = { skipped: true, reason: 'pull disabled' }
  let preCommitConflict = null
  if (pull) {
    const fetch = await runGit(['fetch', '--prune'])
    if (fetch.code !== 0) {
      pullResult = { skipped: true, reason: fetch.stderr.trim() || 'fetch failed' }
    } else {
      const upstream = await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
      if (upstream.code !== 0) {
        pullResult = { skipped: true, reason: 'no upstream' }
      } else {
        const behind = Number.parseInt((await runGit(['rev-list', '--count', 'HEAD..@{u}'])).stdout.trim(), 10) || 0
        if (behind === 0) {
          pullResult = { attempted: true, rebased: false, behind, ahead: 0, upstream: upstream.stdout.trim() }
        } else {
          // Stash local changes before rebase to keep them uncommitted until conflicts are resolved.
          const stash = await runGit(['stash', 'push', '-u', '-m', `devflow-pre-commit-${Date.now()}`])
          if (stash.code !== 0) {
            return {
              ok: false,
              message,
              commit: { message, branch: branchResult.stdout.trim(), changed: stagedFiles },
              error: `git stash 失败：${stash.stderr.trim()}`,
            }
          }
          const rebase = await runGit(['rebase', upstream.stdout.trim()])
          if (rebase.code !== 0) {
            const unmerged = await runGit(['diff', '--name-only', '--diff-filter=U'])
            const conflicts = unmerged.stdout.split('\n').map(line => line.trim()).filter(Boolean)
            // Keep stash so user can recover work after resolving conflicts or aborting.
            preCommitConflict = {
              conflicts,
              upstream: upstream.stdout.trim(),
              behind,
              stashName: (stash.stdout.match(/Saved working directory[^:]*: (.+)/) ?? [])[1],
            }
            if (!conflicts.length) {
              // Rebase failed without conflicts (e.g. network error); restore stash and continue to commit locally.
              await runGit(['stash', 'pop'])
              const localCommit = await runGit(['commit', '-m', message])
              if (localCommit.code !== 0) {
                return {
                  ok: false,
                  message,
                  commit: { message, branch: branchResult.stdout.trim(), changed: stagedFiles },
                  pull: { attempted: true, behind, upstream: upstream.stdout.trim() },
                  error: `rebase 失败且本地提交也失败：${localCommit.stderr.trim()}`,
                }
              }
              const localSha = (await runGit(['rev-parse', '--short', 'HEAD'])).stdout.trim()
              return {
                ok: false,
                committed: true,
                shortSha: localSha,
                message,
                commit: { message, shortSha: localSha, branch: branchResult.stdout.trim(), changed: stagedFiles },
                pull: { attempted: true, behind, upstream: upstream.stdout.trim() },
                error: rebase.stderr.trim() || rebase.stdout.trim() || 'rebase 失败',
              }
            }
            return {
              ok: false,
              conflict: true,
              rebaseInProgress: true,
              message,
              commit: { message, branch: branchResult.stdout.trim(), changed: stagedFiles },
              conflicts,
              pull: { attempted: true, behind, upstream: upstream.stdout.trim() },
              resolution: {
                files: conflicts,
                steps: [
                  '由 Agent/开发者解决冲突文件内容',
                  'git add <冲突文件>',
                  'git rebase --continue',
                  'git stash pop（恢复本次改动）',
                  '若决定放弃：git rebase --abort && git stash pop',
                ],
              },
              error: rebase.stderr.trim() || rebase.stdout.trim() || 'rebase 失败',
            }
          }
          // Rebase succeeded; restore stashed changes and stage them for commit.
          const pop = await runGit(['stash', 'pop'])
          if (pop.code !== 0) {
            return {
              ok: false,
              message,
              commit: { message, branch: branchResult.stdout.trim(), changed: stagedFiles },
              pull: { attempted: true, rebased: true, behind, upstream: upstream.stdout.trim() },
              error: `rebase 成功但 stash pop 失败：${pop.stderr.trim()}`,
            }
          }
          const restage = await runGit(addArgs)
          if (restage.code !== 0) {
            return {
              ok: false,
              message,
              commit: { message, branch: branchResult.stdout.trim(), changed: stagedFiles },
              pull: { attempted: true, rebased: true, behind, upstream: upstream.stdout.trim() },
              error: `rebase 成功但重新暂存失败：${restage.stderr.trim()}`,
            }
          }
          pullResult = { attempted: true, rebased: true, behind, upstream: upstream.stdout.trim() }
        }
      }
    }
  }

  const commit = await runGit(['commit', '-m', message])
  if (commit.code !== 0) {
    return {
      ok: false,
      message,
      commit: { message, branch: branchResult.stdout.trim(), changed: stagedFiles },
      ...(preCommitConflict ? { conflict: true, rebaseInProgress: false, conflicts: preCommitConflict.conflicts } : {}),
      error: commit.stderr.trim() || commit.stdout.trim(),
    }
  }
  const shortSha = (await runGit(['rev-parse', '--short', 'HEAD'])).stdout.trim()
  const commitInfo = { message, shortSha, branch: branchResult.stdout.trim(), changed: stagedFiles }

  // `pushResult` stays `undefined` when no push was attempted. It must NOT be
  // written as a key in that case: the tool result is snapshot-validated as
  // lossless JSON by the Host before it reaches the model, and an `undefined`
  // value makes the whole result rejected with
  // `tool "devflow_commit" returned invalid output: value is not lossless JSON`.
  let pushResult
  if (push) {
    const pushed = await runGit(['push'])
    pushResult = pushed.code === 0
      ? { ok: true }
      : { ok: false, error: pushed.stderr.trim() || pushed.stdout.trim() }
  }

  return {
    ok: pushResult ? pushResult.ok : true,
    committed: true,
    shortSha,
    message,
    commit: commitInfo,
    branch: branchResult.stdout.trim(),
    pull: pullResult,
    ...(pushResult ? { push: pushResult } : {}),
    ...(pushResult && !pushResult.ok ? { error: pushResult.error } : {}),
  }
}
