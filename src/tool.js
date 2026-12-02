import { analyzeProject } from './analyze.js'
import { resolveConfig } from './config.js'
import { collectGitChanges } from './changes/git.js'
import { commitChanges, formatCommitMessage, summarizeReport } from './changes/commit.js'
import { filterWorkspaceFiles } from './paths.js'
import { buildValidatedTestPoints } from './testpoints.js'
import { PLUGIN_VERSION } from './version.js'

const LEVEL_TEXT = { low: '低', medium: '中', high: '高' }

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    version: { type: 'string' },
    summary: { type: 'string' },
    changed: { type: 'array', items: { type: 'string' } },
    risk: { type: 'object', additionalProperties: true },
    impact: { type: 'object', additionalProperties: true },
    testPoints: { type: 'array', items: { type: 'object', additionalProperties: true } },
    uncertaintyCount: { type: 'integer' },
  },
  required: ['version', 'summary', 'changed', 'risk', 'impact', 'testPoints'],
}

function relationOf(item) {
  if (item.kind === 'component' || item.kind === 'component-guess') return item.tag ? `使用 <${item.tag}>` : '组件使用'
  if (item.kind === 'style') return '样式消费者'
  if (item.kind === 'dynamic') return '动态导入'
  if (item.kind === 'reexport') return 're-export'
  return '依赖'
}

function buildValue(report, testPoints) {
  const level = LEVEL_TEXT[report.risk.level] ?? report.risk.level
  const files = report.impact.direct.slice(0, 6).map(item => ({
    path: item.path,
    relation: relationOf(item),
    confidence: item.confidence,
  }))
  const mustRun = report.impact.tests.mustRun.slice(0, 4).map(item => item.path)
  return {
    version: PLUGIN_VERSION,
    summary: `风险 ${level}｜变更 ${report.changed.length} 个文件｜影响 ${report.impact.direct.length} 处｜测试点 ${testPoints.length} 条`,
    changed: report.changed,
    risk: { level: report.risk.level, rules: report.risk.rules },
    impact: {
      files,
      barrels: report.impact.barrels.map(item => item.path),
      mustRun,
      gapCount: report.impact.tests.gaps.length,
      styleConsumerCount: report.impact.styleConsumers.length,
    },
    testPoints,
    uncertaintyCount: report.uncertainty.length,
    uncertainties: report.uncertainty.slice(0, 2).map(item => item.detail),
  }
}

function asMarkdownLines(lines) {
  // Markdown collapses single newlines; two trailing spaces force a hard line break.
  return lines.map(line => (line ? `${line}  ` : '')).join('\n')
}

export function renderCompact(value) {
  if (value.sandboxBlocked) {
    return asMarkdownLines([
      `DevFlow v${value.version}：Git 被沙箱拦截，无法自动检测变更。`,
      '',
      '请改用以下任一方式：',
      '1. 手动指定文件：impact_analyze({ paths: ["src/xxx.vue"] })',
      '2. 切换到完全权限后重试 /devflow-review',
      '',
      value.uncertainties?.[0] ?? '',
    ].filter(Boolean))
  }
  if (value.noChanges) {
    return asMarkdownLines([
      `DevFlow v${value.version}：工作区没有未提交改动，没有可分析对象。`,
      '',
      '不需要汇报影响范围或测试点。若用户问的是结论/统计/解释，直接回答即可。',
      '若改动已提交，可显式指定文件：impact_analyze({ paths: ["src/xxx.vue"] })',
    ])
  }
  const lines = [`DevFlow v${value.version}：${value.summary}`]
  if (value.impact.files.length) {
    lines.push('主要影响：')
    for (const item of value.impact.files) {
      const note = item.confidence === 'inferred' ? '（推断）' : ''
      lines.push(`- ${item.path}：${item.relation}${note}`)
    }
  }
  if (value.impact.barrels.length) lines.push(`barrel 转发：${value.impact.barrels.slice(0, 2).join('、')}`)
  if (value.impact.mustRun.length) {
    lines.push('建议先跑：')
    for (const path of value.impact.mustRun) lines.push(`- ${path}`)
  }
  if (value.impact.gapCount) lines.push(`测试缺口：${value.impact.gapCount} 个文件没有覆盖测试`)
  if (value.testPoints.length) {
    lines.push('测试点：')
    for (const [pointIndex, point] of value.testPoints.entries()) {
      lines.push(`${point.id.replace('tp-', '')}. [${point.priority}] ${point.title}`)
      if (point.preconditions?.length) {
        lines.push('')
        lines.push(`    前置：${point.preconditions.join('；')}`)
      }
      lines.push('')
      lines.push('    步骤：')
      point.steps.forEach((step, index) => lines.push(`      ${index + 1}) ${step}`))
      lines.push('')
      lines.push('    预期：')
      for (const expected of point.expectedResult) lines.push(`      - ${expected}`)
      const evidence = point.evidence?.[0]
      if (evidence) {
        lines.push('')
        lines.push(`    依据：${evidence.file}${evidence.line ? `:${evidence.line}` : ''}`)
      }
      if (pointIndex < value.testPoints.length - 1) {
        lines.push('')
        lines.push('---')
        lines.push('')
      }
    }
  }
  if (value.uncertaintyCount) {
    lines.push(`不确定项：${value.uncertaintyCount} 条${value.uncertainties?.length ? `（${value.uncertainties.join('；')}）` : ''}`)
  }
  return asMarkdownLines(lines)
}

export function createImpactTool({ getRoot, config = {} } = {}) {
  if (typeof getRoot !== 'function') throw new Error('createImpactTool: getRoot is required')
  const cfg = resolveConfig(config)
  return {
    name: 'impact_analyze',
    description:
      '一次调用给出「改动影响范围 + 可执行测试点」：符号级反向依赖、barrel 转发、契约差分、受影响测试与覆盖缺口。'
      + '默认分析 Git 工作区变更；只读扫描，不修改文件、不执行测试。输出精简，不生成完整报告文件。'
      + '仅用于「刚改过代码、要复核影响面」的场景；纯分析、统计、解释代码、答疑等没有落盘改动的诉求不要调用。'
      + '例外：以 targets 做「将要修改什么」的开工前前瞻影响面分析不受此限（需求分析/判档场景）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: '已变更文件（工作区相对路径）；省略则读取 Git 工作区变更。' },
        base: { type: 'string', description: 'Git 比较基线，默认 HEAD。' },
        targets: { type: 'array', items: { type: 'string' }, description: '将要修改的文件（前瞻分析）；与 paths 二选一。' },
        depth: { type: 'integer', minimum: 1, maximum: 4, description: '反向闭包深度，默认 3。' },
      },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: renderCompact(value) }]
      },
    },
    async execute(args = {}, exec) {
      const root = await getRoot(exec)
      if (!root) throw new Error('DevFlow: 无法确定会话工作区目录')

      let changed = []
      let changedTypes = {}
      let base = args.base ?? cfg.base
      let source = 'explicit'

      const explicitPaths = filterWorkspaceFiles(root, args.paths ?? [])
      const targets = filterWorkspaceFiles(root, args.targets ?? [])

      if (explicitPaths.paths.length || targets.paths.length) {
        const useTargets = !explicitPaths.paths.length && targets.paths.length
        if (explicitPaths.rejected.length || targets.rejected.length) {
          throw new Error(`DevFlow: 路径不在工作区内或属于敏感文件：${[...explicitPaths.rejected, ...targets.rejected].slice(0, 5).join(', ')}`)
        }
        changed = useTargets ? targets.paths : explicitPaths.paths
        source = useTargets ? 'targets' : 'explicit'
        changedTypes = Object.fromEntries(changed.map(path => [path, { changeType: useTargets ? 'targeted' : 'modified' }]))
      } else {
        let git
        try {
          git = await collectGitChanges({
            root,
            base,
            signal: exec?.signal,
            timeoutMs: cfg.limits.analysisTimeoutMs,
          })
        } catch (error) {
          // Git blocked by sandbox → fall back to explicit paths instead of failing silently.
          const msg = String(error?.message ?? error)
          if (/sandbox|access denied|eperm|permission/i.test(msg)) {
            return {
              version: PLUGIN_VERSION,
              summary: '风险 未知｜变更 0 个文件（Git 被沙箱拦截）｜影响 0 处｜测试点 0 条',
              changed: [],
              risk: { level: 'unknown', rules: [] },
              impact: { files: [], barrels: [], mustRun: [], gapCount: 0, styleConsumerCount: 0 },
              testPoints: [],
              uncertaintyCount: 1,
              uncertainties: [`Git 命令被沙箱拦截：${msg}。请手动传 paths=[...] 指定要分析的文件，或切换到完全权限。`],
              sandboxBlocked: true,
            }
          }
          throw error
        }
        if (git.kind === 'not-git') {
          throw new Error('DevFlow: 未检测到 Git 工作区。请提供 paths/targets，或在 Git 仓库内调用。')
        }
        base = git.base
        source = 'git'
        const filtered = filterWorkspaceFiles(root, git.files.map(file => file.path))
        const rejected = new Set(filtered.rejected)
        changed = filtered.paths
        for (const file of git.files) {
          if (rejected.has(file.path)) continue
          changedTypes[file.path] = { changeType: file.changeType, oldPath: file.oldPath }
        }
        if (!changed.length && git.files.length) {
          throw new Error(
            `DevFlow: Git 检测到 ${git.files.length} 个变更，但全部不在当前会话工作区内。`
            + `会话目录：${root}；仓库根：${git.repoRoot}。`
            + '请在仓库根目录打开会话，或手动传 paths=[...] 指定文件。',
          )
        }
        if (!changed.length && git.skippedOutside?.length) {
          throw new Error(
            `DevFlow: Git 变更被过滤（敏感文件或越界）：${git.skippedOutside.slice(0, 5).join(', ')}。`
            + '请检查 .env/密钥等文件是否误入变更，或手动传 paths 指定安全文件。',
          )
        }
      }

      const { report } = await analyzeProject({
        root,
        changed,
        changedTypes,
        base,
        source,
        depth: args.depth,
        writeReport: false,
        config: cfg,
        signal: exec?.signal,
      })

      if (!changed.length && source === 'git') {
        // Not an error: the honest answer to "分析影响面" on a clean tree is
        // "there is nothing to analyze". Returning a shaped empty result keeps
        // the model from retrying or inventing test points for changes that
        // do not exist.
        return {
          version: PLUGIN_VERSION,
          summary: '风险 无｜变更 0 个文件｜影响 0 处｜测试点 0 条',
          changed: [],
          risk: { level: 'none', rules: [] },
          impact: { files: [], barrels: [], mustRun: [], gapCount: 0, styleConsumerCount: 0 },
          testPoints: [],
          uncertaintyCount: 0,
          noChanges: true,
          note: 'Git 工作区没有未提交变更，没有可分析对象。若改动已提交，请用 paths=[...] 显式指定文件；若用户只是要结论而非影响面，本就不需要调用 impact_analyze。',
        }
      }
      if (!changed.length && source === 'explicit') {
        throw new Error('DevFlow: 指定的 paths/targets 为空或全部被过滤（敏感/越界）。请检查路径是否正确。')
      }

      const { testPoints } = await buildValidatedTestPoints(report, root, { max: 8 })
      return buildValue(report, testPoints)
    },
  }
}

const COMMIT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    version: { type: 'string' },
    ok: { type: 'boolean' },
    dryRun: { type: 'boolean' },
    needsConfirmation: { type: 'boolean' },
    cancelled: { type: 'boolean' },
    message: { type: 'string' },
    shortSha: { type: 'string' },
    branch: { type: 'string' },
    conflicts: { type: 'array', items: { type: 'string' } },
    options: { type: 'array', items: { type: 'string' } },
    error: { type: 'string' },
    changed: { type: 'array', items: { type: 'string' } },
  },
  required: ['version', 'ok'],
}

function renderCommit(value) {
  if (value.dryRun) {
    return [
      `DevFlow v${value.version} · 提交预演：${value.message}`,
      `分支：${value.branch}`,
      `变更：${(value.changed ?? []).slice(0, 8).join('、')}`,
    ].join('\n')
  }
  if (value.needsConfirmation) {
    return [
      `DevFlow v${value.version} · 提交信息：${value.message}`,
      '需要用户确认后才能提交：请用 ask_user_question 提供【是】【否】两个选项。',
      value.error ? `确认请求失败：${value.error}` : '',
    ].filter(Boolean).join('\n')
  }
  if (value.cancelled) {
    return [`DevFlow v${value.version} · 已取消提交（未执行任何 git 操作）：${value.message}`].join('\n')
  }
  if (!value.ok && value.conflict && !value.committed) {
    const lines = [
      `DevFlow v${value.version} · 拉取远程时发生冲突，本地改动尚未提交。`,
      '冲突文件：',
    ]
    for (const file of value.conflicts ?? []) lines.push(`- ${file}`)
    lines.push('处理方式：')
    for (const step of value.resolution?.steps ?? []) lines.push(`- ${step}`)
    return lines.join('\n')
  }
  if (!value.ok && value.committed && !value.conflict) {
    const reason = value.push && value.push.ok === false
      ? `推送失败：${value.error ?? '未知错误'}`
      : `拉取失败：${value.error ?? '未知错误'}`
    return [
      `DevFlow v${value.version} · 本地提交成功：${value.shortSha} ${value.message}`,
      `提交信息：${value.message}`,
      reason,
      '本地提交已保留；可手动解决后重新 pull/rebase。',
    ].join('\n')
  }
  if (!value.ok) {
    if (value.conflict) {
      const lines = [
        `DevFlow v${value.version} · 本地提交已完成（${value.shortSha}）：${value.message}`,
        '拉取远程时发生冲突，rebase 现场已保留（未自动解决、未中止）。',
        '冲突文件：',
      ]
      for (const file of value.conflicts ?? []) lines.push(`- ${file}`)
      lines.push('处理方式：解决冲突文件 → git add <文件> → git rebase --continue；放弃则 git rebase --abort。')
      return lines.join('\n')
    }
    return [
      `DevFlow v${value.version} · 提交失败：${value.error ?? '未知错误'}`,
      value.message ? `提交信息：${value.message}` : '',
      value.commit?.changed?.length ? `暂存文件：${value.commit.changed.slice(0, 8).join('、')}` : '',
    ].filter(Boolean).join('\n')
  }
  const lines = [
    `DevFlow v${value.version} · 提交成功：${value.shortSha} ${value.message}`,
    `提交信息：${value.message}`,
    `分支：${value.branch}｜文件：${(value.commit?.changed ?? []).length} 个`,
  ]
  if (value.pull?.skipped) lines.push(`未拉取：${value.pull.reason}`)
  else if (value.pull?.attempted) {
    lines.push(value.pull.rebased ? `已 rebase 到 ${value.pull.upstream}` : `远端无新提交（${value.pull.upstream}）`)
  }
  if (value.push) lines.push(value.push.ok ? '已推送' : `推送失败：${value.push.error}`)
  return lines.join('\n')
}

export function createCommitTool({ getRoot, config = {}, askUser, gitRunner } = {}) {
  if (typeof getRoot !== 'function') throw new Error('createCommitTool: getRoot is required')
  const cfg = resolveConfig(config)

  return {
    name: 'devflow_commit',
    description:
      '整理并提交当前变更：自动总结改动，按 feature#编号 / change#编号 / bugfix#编号 生成提交信息。'
      + '提交前会请求用户确认（【是】/【否】），选择【是】才执行 git 提交；'
      + '随后 fetch + pull --rebase（可选 push），冲突时保留现场并列出文件。'
      + '仅在用户显式发送斜杠指令 /devflow_commit 或 /devflow-commit 发起提交后调用（包括该流程中的确认重试）；'
      + '普通聊天提及“提交”，或明确用自然语言要求提交但没有该指令，都不得调用，也不要自动预演或弹出确认；引用、讨论该指令不等于主动发起提交。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        type: { type: 'string', enum: ['feature', 'change', 'bugfix'], description: 'feature=需求开发，change=需求修改，bugfix=缺陷修复。' },
        id: { type: 'string', description: '需求编号，1~64 位字母/数字/点/下划线/短横线（如 BASE3.2.1）。' },
        summary: { type: 'string', description: '可选，提交摘要；省略时根据变更自动总结。' },
        paths: { type: 'array', items: { type: 'string' }, description: '可选，只提交这些文件；省略则提交全部变更。' },
        pull: { type: 'boolean', description: '提交后是否 pull --rebase，默认 true。' },
        push: { type: 'boolean', description: 'rebase 成功后是否 push，默认 false。' },
        dryRun: { type: 'boolean', description: '只预览提交信息，不询问、不提交，默认 false。' },
        confirmed: { type: 'boolean', description: '用户已确认提交；仅在无法弹出确认时由 Agent 在用户选择【是】后传入。' },
      },
      required: ['type', 'id'],
    },
    output: {
      schema: COMMIT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: renderCommit(value) }]
      },
    },
    async execute(args = {}, exec) {
      const root = await getRoot(exec)
      if (!root) throw new Error('DevFlow: 无法确定会话工作区目录')
      if (!args.type || !args.id) throw new Error('DevFlow: 需要 type（feature/change/bugfix）与需求编号 id')

      const filtered = filterWorkspaceFiles(root, args.paths ?? [])
      if (filtered.rejected.length) {
        throw new Error(`DevFlow: 路径不在工作区内或属于敏感文件：${filtered.rejected.slice(0, 5).join(', ')}`)
      }

      let changed = filtered.paths
      let base = args.base ?? cfg.base
      const changedTypes = {}
      if (!changed.length) {
        const git = await collectGitChanges({ root, base, signal: exec?.signal, timeoutMs: cfg.limits.analysisTimeoutMs })
        if (git.kind === 'not-git') throw new Error('DevFlow: 未检测到 Git 工作区')
        const paths = []
        for (const file of git.files) {
          paths.push(file.path)
          if (file.oldPath) paths.push(file.oldPath)
        }
        const all = filterWorkspaceFiles(root, paths)
        changed = all.paths
        base = git.base
        for (const file of git.files) {
          changedTypes[file.path] = { changeType: file.changeType, oldPath: file.oldPath }
          if (file.oldPath) changedTypes[file.oldPath] = { changeType: 'deleted' }
        }
      }

      const { report } = await analyzeProject({
        root,
        changed,
        changedTypes,
        base,
        source: 'git',
        writeReport: false,
        config: cfg,
        signal: exec?.signal,
      })
      const summary = args.summary?.trim() || summarizeReport(report.changed.length ? report : { ...report, changed })
      const message = formatCommitMessage({ type: args.type, id: args.id, summary })

      const preview = await commitChanges({
        root,
        type: args.type,
        id: args.id,
        summary,
        paths: filtered.paths,
        pull: false,
        push: false,
        dryRun: true,
        runner: gitRunner,
        signal: exec?.signal,
      })
      const commitPaths = changed
      if (args.dryRun) {
        return { ...preview, version: PLUGIN_VERSION, changed: commitPaths, type: args.type, id: args.id }
      }

      if (!commitPaths.length) {
        throw new Error('DevFlow: 没有可提交的变更（敏感文件不会被提交）')
      }

      if (!args.confirmed) {
        if (!askUser) {
          return {
            ok: false,
            version: PLUGIN_VERSION,
            needsConfirmation: true,
            message,
            commit: { message },
            options: ['是', '否'],
            changed: commitPaths,
          }
        }
        let answer
        try {
          answer = await askUser({
            questions: [{
              id: 'confirm-commit',
              header: '提交确认',
              question: `确认提交这条信息？\n\n${message}`,
              detail: `将执行：git add ${filtered.paths.length ? '指定文件' : '全部安全变更'}（${commitPaths.length} 个）→ commit → pull --rebase${args.push ? ' → push' : ''}`,
              options: [
                { label: '是', description: '执行提交' },
                { label: '否', description: '不提交，先修改' },
              ],
              multiSelect: false,
            }],
            agent: exec?.agent,
            signal: exec?.signal,
          })
        } catch (error) {
          return {
            ok: false,
            version: PLUGIN_VERSION,
            needsConfirmation: true,
            message,
            commit: { message },
            options: ['是', '否'],
            error: String(error?.message ?? error),
            changed: commitPaths,
          }
        }
        const selected = answer?.answers?.find(item => item.id === 'confirm-commit')?.selected?.[0]
        if (selected?.trim() !== '是') {
          return { ok: false, version: PLUGIN_VERSION, cancelled: true, message, commit: { message }, changed: commitPaths }
        }
      }

      const result = await commitChanges({
        root,
        type: args.type,
        id: args.id,
        summary,
        paths: commitPaths,
        pull: args.pull ?? true,
        push: args.push ?? false,
        dryRun: false,
        runner: gitRunner,
        signal: exec?.signal,
      })
      return { ...result, version: PLUGIN_VERSION, changed: commitPaths, type: args.type, id: args.id }
    },
  }
}
