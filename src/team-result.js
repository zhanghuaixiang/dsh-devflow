import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, readlink } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { currentSessionTeam, findSessionTeam, isSessionTeamActive } from './team-session.js'
import { bindSessionTeam } from './team-session.js'
import { checkpointOf, continueCheckpointDeveloper, updateCheckpointResult, writeCheckpoint } from './team-checkpoint.js'

export const RESULT_INTEGRATION = 'devflow-results'
const runFile = promisify(execFile)
const ROLES = ['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester']
const stringList = { type: 'array', items: { type: 'string' } }
export const STAGE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    round: { type: 'integer', enum: [1, 2, 3] },
    codeVersion: { type: 'string' },
    verdict: { type: 'string', enum: ['passed', 'failed', 'blocked'] },
    review: { type: 'string', enum: ['passed', 'changes_requested', 'not_applicable'] },
    decision: { type: 'string', enum: ['change_required', 'no_changes', 'not_applicable'] },
    summary: { type: 'string' },
    files: stringList,
    pending: stringList,
    tests: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          command: { type: 'string' },
          exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          summary: { type: 'string' },
        },
        required: ['command', 'exitCode', 'summary'],
      },
    },
    issues: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string' }, line: { type: 'integer' },
          severity: { type: 'string', enum: ['blocking', 'important', 'suggestion'] },
          message: { type: 'string' },
        },
        required: ['path', 'line', 'severity', 'message'],
      },
    },
  },
  required: ['round', 'codeVersion', 'verdict', 'review', 'decision', 'summary', 'files', 'pending', 'tests', 'issues'],
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function text(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 8000
}

function pathValid(path) {
  return text(path) && !isAbsolute(path) && !/^[a-z]:/i.test(path)
    && !path.includes('\\') && !path.split('/').some(part => part === '..' || part === '.' || part === '')
    && !path.includes('\0')
}

function keys(value, expected) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key))
}

export function validateStageResult(value, role, pipeline) {
  assert(ROLES.includes(role), '未知阶段角色。')
  assert(keys(value, STAGE_RESULT_SCHEMA.required), '阶段结果字段不完整或包含未知字段。')
  assert([1, 2, 3].includes(value.round), 'round 只能是 1、2 或 3，最多返工两次。')
  assert(/^sha256:[a-f0-9]{64}$/.test(value.codeVersion), 'codeVersion 必须来自 devflow_result(snapshot)，不能自行编造。')
  assert(['passed', 'failed', 'blocked'].includes(value.verdict), 'verdict 不合法。')
  assert(['passed', 'changes_requested', 'not_applicable'].includes(value.review), 'review 不合法。')
  assert(['change_required', 'no_changes', 'not_applicable'].includes(value.decision), 'decision 不合法。')
  assert(text(value.summary), 'summary 不能为空或过长。')
  for (const field of ['files', 'pending', 'tests', 'issues']) {
    assert(Array.isArray(value[field]) && value[field].length <= 200, `${field} 必须是数组，最多 200 项。`)
  }
  assert(value.files.every(pathValid) && new Set(value.files).size === value.files.length, 'files 必须是无重复的工作区相对路径。')
  assert(value.pending.every(text), 'pending 必须包含有效说明。')
  for (const test of value.tests) {
    assert(keys(test, ['command', 'exitCode', 'summary']) && text(test.command) && text(test.summary)
      && (test.exitCode === null || Number.isSafeInteger(test.exitCode)), '测试必须包含命令、实际退出码（无法取得时 null）和结果说明。')
  }
  for (const issue of value.issues) {
    assert(keys(issue, ['path', 'line', 'severity', 'message']) && pathValid(issue.path)
      && Number.isSafeInteger(issue.line) && issue.line >= 1
      && ['blocking', 'important', 'suggestion'].includes(issue.severity) && text(issue.message), '问题必须包含路径、行号、严重度和说明。')
  }
  const analyst = role === 'devflow-analyst'
  assert(analyst ? value.decision !== 'not_applicable' : value.decision === 'not_applicable', '仅分析角色填写是否需要改代码的 decision。')
  const reviews = role === 'devflow-reviewer' || (role === 'devflow-tester' && ['P2', 'P3'].includes(pipeline))
  assert(reviews ? value.review !== 'not_applicable' : value.review === 'not_applicable', 'review 必须与本档位的审核职责一致。')
  if (value.verdict === 'passed') {
    assert(value.pending.length === 0 && !value.issues.some(issue => issue.severity === 'blocking'), '存在未完成项或阻断问题，不能记通过。')
    assert(value.review !== 'changes_requested', '审核要求修改，不能记通过。')
    assert(value.tests.every(test => test.exitCode === 0), '测试非零退出或退出码未知，不能记通过。')
    if (role === 'devflow-tester') assert(value.tests.length > 0, '测试角色没有实际测试命令，不能记通过。')
  }
  return structuredClone(value)
}

async function git(root, args) {
  const { stdout } = await runFile('git', args, { cwd: root, timeout: 15000, maxBuffer: 20 * 1024 * 1024, windowsHide: true, encoding: 'buffer' })
  return stdout
}

export async function workspaceVersion(root) {
  const repo = String(await git(root, ['rev-parse', '--show-toplevel'])).trim()
  const head = await git(repo, ['rev-parse', 'HEAD'])
  const diff = await git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--binary', 'HEAD', '--'])
  assert(!/^\+Subproject commit [a-f0-9]{40,64}-dirty$/m.test(String(diff)),
    '子模块有未提交改动，父仓库指纹不足以校验内容；请在子模块工作区执行协作。')
  const tracked = String(await git(repo, ['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--'])).split('\0').filter(Boolean)
  const untracked = String(await git(repo, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean).sort()
  const paths = [...new Set([...tracked, ...untracked])].sort()
  assert(paths.length <= 2000, '变更文件过多，无法可靠计算代码版本；请先整理工作区。')
  const hash = createHash('sha256').update(head)
  let bytes = 0
  // Hash working tree content in one representation, independent of staging.
  for (const path of paths) {
    const file = resolve(repo, path)
    assert(!relative(repo, file).startsWith('..') && !isAbsolute(relative(repo, file)), '版本指纹文件越界。')
    const stat = await lstat(file).catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!stat) {
      hash.update(JSON.stringify([path, 'deleted']))
      continue
    }
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([path, 'submodule', String(await git(file, ['rev-parse', 'HEAD'])).trim()]))
      continue
    }
    bytes += stat.size
    assert(bytes <= 20 * 1024 * 1024, '变更内容过大，无法可靠计算代码版本；请先整理工作区。')
    const content = stat.isSymbolicLink() ? await readlink(file) : await readFile(file)
    hash.update(JSON.stringify([path, stat.isSymbolicLink() ? 'symlink' : 'file', stat.mode & 0o111, stat.size])).update(content)
  }
  const files = paths.map(path => relative(root, resolve(repo, path)).replace(/\\/g, '/')).filter(pathValid)
  return { codeVersion: `sha256:${hash.digest('hex')}`, files }
}

export function resultRunId(root) {
  const checkpoint = checkpointOf(root)
  if (checkpoint) return checkpoint.runId
  if (isSessionTeamActive(root)) return `session:${root.integrations['devflow-session'].sessionId}`
  const latest = root.executions?.at(-1)
  return latest && latest.endedAt === undefined ? `board:${latest.id}` : undefined
}

export function stageRecord(task, runId) {
  const saved = task?.integrations?.[RESULT_INTEGRATION]
  const latest = task?.executions?.at(-1)
  if (!saved || saved.runId !== runId || !latest?.id || saved.executionId !== latest.id
    || latest.endedAt === undefined || latest.result !== (saved.value?.verdict === 'passed' ? 'succeeded' : 'failed')) return undefined
  return saved.value
}

export function validateRootResults(root, tasks, version) {
  const checkpoint = checkpointOf(root)
  if (checkpoint) assert(!Object.values(checkpoint.stages).some(stage => ['starting', 'running', 'uncertain'].includes(stage.status)),
    '仍有在途或状态未知的阶段，不能使用旧结果结束根卡。')
  const pipeline = root.tags?.find(tag => /^P[1-4]$/.test(tag.name))?.name
  assert(pipeline, '根卡没有有效协作档位。')
  const roles = {
    P1: ['devflow-analyst'], P2: ['devflow-developer', 'devflow-tester'],
    P3: ['devflow-analyst', 'devflow-developer', 'devflow-tester'], P4: ROLES,
  }[pipeline]
  const runId = resultRunId(root)
  const children = tasks.filter(task => task.parentId === root.id && !task.archivedAt)
  const card = role => {
    const matches = children.filter(task => task.mode === role)
    assert(matches.length === 1, `阶段 ${role} 缺失或重复。`)
    return matches[0]
  }
  const analyst = stageRecord(children.find(task => task.mode === 'devflow-analyst'), runId)
  const noChanges = analyst?.verdict === 'passed' && analyst.decision === 'no_changes'
  const developer = stageRecord(children.find(task => task.mode === 'devflow-developer'), runId)
  for (const role of roles) {
    const task = card(role)
    if (noChanges && role !== 'devflow-analyst' && task.status === 'done'
      && !task.executions?.length && task.tags?.some(tag => tag.name === '跳过：无需改动')) continue
    const value = stageRecord(task, runId)
    assert(value, `阶段 ${role} 没有本次执行的结构化结果。`)
    validateStageResult(value, role, pipeline)
    assert(value.verdict === 'passed' && task.status === 'done', `阶段 ${role} 未通过。`)
    if (role !== 'devflow-analyst' || noChanges || pipeline === 'P1') {
      assert(value.codeVersion === version.codeVersion, `阶段 ${role} 的代码版本已过期，必须重新验证。`)
    }
    if (checkpoint && role !== 'devflow-analyst') assert(value.round === checkpoint.round, '阶段结果不属于检查点的最新轮次。')
    if (role === 'devflow-reviewer' || role === 'devflow-tester') {
      assert(developer?.verdict === 'passed' && value.round === developer.round && value.codeVersion === developer.codeVersion,
        '审核或测试不属于最新开发轮次，不能沿用返工前结果。')
    }
  }
}

function coordinator(board, rootTaskId, exec) {
  const tasks = board.snapshot().tasks ?? []
  const root = tasks.find(task => task.id === rootTaskId)
  assert(root && !root.parentId && !root.archivedAt && root.integrations?.[RESULT_INTEGRATION]?.schemaVersion === 1, '不是启用结构化协议的团队根卡。')
  const session = exec?.agent?.session
  const id = session?.id ?? session?.header?.id
  const team = currentSessionTeam(exec?.agent)
  const active = root.executions?.at(-1)
  const checkpoint = checkpointOf(root)
  assert(!findSessionTeam(board, id, root.id), '当前会话已有其他协作，不能覆盖主控绑定。')
  if (checkpoint && checkpoint.phase !== 'ready') assert(checkpoint.ownerSessionId === id, '检查点属于另一主控会话，请先显式恢复。')
  const ownsSession = team?.rootTaskId === root.id && root.integrations?.['devflow-session']?.sessionId === id
  const ownsBoard = !isSessionTeamActive(root) && active?.sessionId === id && active?.endedAt === undefined
  assert(id && (ownsSession || ownsBoard), '仅当前协作主控可以读取或回填结果，不能操作其他团队。')
  return { tasks, root, runId: resultRunId(root), sessionId: id }
}

export function createTeamResultTool({ getBoard, getRoot, getVersion = workspaceVersion }) {
  return {
    name: 'devflow_result',
    description: '团队主控的结构化交接：snapshot 返回代码版本指纹与本次阶段结果；record 校验并回填阶段；check 检查整体成功条件。不能代替 /devflow-team 建队，不能伪造测试证据。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['snapshot', 'record', 'check', 'continue'] },
        rootTaskId: { type: 'string' }, taskId: { type: 'string' }, result: STAGE_RESULT_SCHEMA,
      },
      required: ['action', 'rootTaskId'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, message: { type: 'string' } }, required: ['ok', 'message'] },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      try {
        const board = await getBoard(exec)
        assert(board, '任务看板不可用。')
        let context = coordinator(board, args.rootTaskId, exec)
        const needsVersion = args.action !== 'record' || args.result?.verdict === 'passed'
        const version = needsVersion ? await getVersion(getRoot(exec)) : undefined
        context = coordinator(board, args.rootTaskId, exec)
        if (args.action === 'continue') {
          const continuation = continueCheckpointDeveloper(board, context.root.id, args.taskId, context.sessionId, version.codeVersion)
          return { ok: true, message: '已先保存下一轮检查点，再用 send_message 向原开发 Agent 发送返工指令。', ...continuation }
        }
        if (args.action === 'snapshot') {
          const checkpoint = checkpointOf(context.root)
          if (checkpoint) {
            if (checkpoint.phase === 'ready') {
              checkpoint.ownerSessionId = context.sessionId
              checkpoint.executionMode = 'board'
              checkpoint.phase = 'active'
            }
            checkpoint.codeVersion = version.codeVersion
            writeCheckpoint(board, context.root.id, checkpoint, context.sessionId)
            bindSessionTeam(exec.agent, board, context.root.id, Object.values(checkpoint.stages).map(stage => stage.role))
          }
          const stages = context.tasks.filter(task => task.parentId === context.root.id && !task.archivedAt)
            .map(task => ({ taskId: task.id, role: task.mode ?? '', result: stageRecord(task, context.runId) ?? null }))
          return { ok: true, message: '派发时原样传入版本和上游结果；测试结束不能换成新版本冒充已验证。', ...version, stages,
            checkpoint: checkpointOf(board.snapshot().tasks.find(task => task.id === context.root.id)) ?? null }
        }
        if (args.action === 'check') {
          validateRootResults(context.root, context.tasks, version)
          const checkpoint = checkpointOf(context.root)
          if (checkpoint) {
            checkpoint.phase = 'ready-to-finish'
            writeCheckpoint(board, context.root.id, checkpoint, context.sessionId)
          }
          return { ok: true, message: '所有阶段通过，轮次与代码版本一致。', codeVersion: version.codeVersion }
        }
        assert(args.action === 'record', '未知结果动作。')
        const task = context.tasks.find(task => task.id === args.taskId && task.parentId === context.root.id && !task.archivedAt)
        assert(task, '阶段卡不属于当前根卡。')
        const pipeline = context.root.tags?.find(tag => /^P[1-4]$/.test(tag.name))?.name
        const value = validateStageResult(args.result, task.mode, pipeline)
        const checkpoint = checkpointOf(context.root)
        if (checkpoint) {
          assert(checkpoint.phase !== 'ready', '看板派发前必须先 snapshot 初始化检查点。')
          const state = checkpoint.stages[task.id]
          assert(state && state.role === task.mode, '阶段卡与检查点不一致。')
          assert(['starting', 'running', 'uncertain'].includes(state.status), '阶段尚未登记派发或已经结束，不能回填；返工请先 continue 或 devflow_subagent。')
          assert(state.round === value.round, '结果轮次不属于在途阶段。')
          if (task.mode === 'devflow-reviewer' || task.mode === 'devflow-tester') {
            assert(state.codeVersion === value.codeVersion, '验证结果必须使用派发时的代码版本，不能事后换指纹。')
          }
        }
        const previous = stageRecord(task, context.runId)
        if (task.mode === 'devflow-analyst') assert(value.round === 1, '分析阶段只记录首轮。')
        if (task.mode === 'devflow-developer') {
          assert(value.round === (previous ? previous.round + 1 : 1), '开发轮次必须递增；返工后不能覆盖首轮。')
          if (value.verdict === 'passed') assert(value.files.every(path => version.files.includes(path)), '开发报告的文件未出现在工作区变更中。')
        }
        if (task.mode === 'devflow-reviewer' || task.mode === 'devflow-tester') {
          const developer = stageRecord(context.tasks.find(item => item.parentId === context.root.id && item.mode === 'devflow-developer' && !item.archivedAt), context.runId)
          assert(developer?.verdict === 'passed' && value.round === developer.round && value.codeVersion === developer.codeVersion,
            '验证结果必须对应最新通过的开发轮次与代码版本。')
        }
        if (value.verdict === 'passed') assert(value.codeVersion === version.codeVersion, '工作区代码版本已变化，不能记通过。')
        // Recheck ownership after asynchronous filesystem reads.
        coordinator(board, args.rootTaskId, exec)
        // Keep the board's human summary short; the complete payload lives in integrations.
        const summary = `${value.summary.slice(0, 800)}\n轮次：${value.round}\nDevFlow result v1: ${value.verdict}\n版本：${value.codeVersion}`
        const saved = board.apply(randomUUID(), { kind: 'record-external-outcome', taskId: task.id,
          result: value.verdict === 'passed' ? 'succeeded' : 'failed', initiatedBy: context.sessionId, summary }, context.sessionId)
        const current = saved.tasks?.find(item => item.id === task.id)
        const execution = current?.executions?.at(-1)
        assert(execution?.id && execution.endedAt !== undefined, '看板未确认阶段执行记录。')
        // The ledger appends the execution row at back-fill time, so its own
        // startedAt ≈ endedAt (duration 0s). The checkpoint recorded the real
        // wall-clock dispatch time — adopt it as the execution start.
        const dispatchedAt = checkpoint?.stages?.[task.id]?.dispatchedAt
        if (Number.isFinite(dispatchedAt) && dispatchedAt < execution.endedAt) {
          board.apply(randomUUID(), { kind: 'update', taskId: task.id, patch: { executions: current.executions.map((row, index) =>
            index === current.executions.length - 1 ? { ...row, startedAt: dispatchedAt } : row) } }, context.sessionId)
        }
        // The real ledger replaces the integrations container wholesale, so the
        // previous container is spread in explicitly; the local-file fallback
        // applies the same patch merge.
        const snapshot = board.apply(randomUUID(), { kind: 'update', taskId: task.id, patch: { integrations: {
          ...current.integrations,
          [RESULT_INTEGRATION]: { schemaVersion: 1, runId: context.runId, executionId: execution.id, value },
        } } }, context.sessionId)
        assert(stageRecord(snapshot.tasks?.find(item => item.id === task.id), context.runId), '看板未保留结构化结果，不能作为通过依据。')
        updateCheckpointResult(board, context.root.id, task.id, context.sessionId, value)
        return { ok: true, message: '结构化阶段结果已回填。', taskId: task.id, result: value }
      } catch (error) {
        return { ok: false, message: error?.message ?? String(error) }
      }
    },
  }
}

export function createCheckpointDelegationGuard(getBoard) {
  return async exec => {
    if (!['subagent', 'subagent_fork', 'send_message'].includes(exec?.name)) return undefined
    const id = exec?.agent?.session?.id ?? exec?.agent?.session?.header?.id
    if (!id) return undefined
    const board = await getBoard(exec)
    const root = board?.snapshot().tasks?.find(task => {
      return !task.parentId && Object.hasOwn(task.integrations ?? {}, 'devflow-checkpoint') && (
        (isSessionTeamActive(task) && task.integrations['devflow-session'].sessionId === id)
        || (task.executions?.at(-1)?.sessionId === id && task.executions.at(-1).endedAt === undefined)
      )
    })
    if (!root) return undefined
    let checkpoint
    try {
      checkpoint = checkpointOf(root)
    } catch (error) {
      return `不能继续派发：${error?.message ?? error}`
    }
    if (exec.name === 'send_message') {
      const stage = Object.values(checkpoint.stages).find(item => item.subagentName === exec.arguments?.agent)
      return stage && ['passed', 'failed', 'blocked'].includes(stage.status)
        ? '已结束的阶段不能直接续聊修改代码；开发返工先 devflow_result(continue) 保存下一轮检查点。' : undefined
    }
    return '检查点团队统一使用 devflow_subagent 派发，以保存子 Agent 标识；不要绕过持久化派发。'
  }
}

export function createStructuredOutcomeGuard({ getBoard, getRoot, getVersion = workspaceVersion }) {
  return async exec => {
    if (exec?.name !== 'task_board_manage' || exec.arguments?.action !== 'record-external-outcome'
      || exec.arguments.result !== 'succeeded') return undefined
    try {
      const board = await getBoard(exec)
      if (!board) return undefined
      const tasks = board.snapshot().tasks ?? []
      const task = tasks.find(item => item.id === exec.arguments.taskId)
      const root = task?.parentId ? tasks.find(item => item.id === task.parentId) : task
      if (root?.integrations?.[RESULT_INTEGRATION]?.schemaVersion !== 1) return undefined
      if (task.parentId) return '结构化团队阶段必须使用 devflow_result(record) 回填，不能只写 succeeded 摘要。'
      coordinator(board, root.id, exec)
      const version = await getVersion(getRoot(exec))
      const fresh = coordinator(board, root.id, exec)
      validateRootResults(fresh.root, fresh.tasks, version)
      return undefined
    } catch (error) {
      return `不能将根卡记为成功：${error?.message ?? error}`
    }
  }
}
