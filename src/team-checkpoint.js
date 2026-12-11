import { randomUUID } from 'node:crypto'

export const CHECKPOINT_INTEGRATION = 'devflow-checkpoint'

export function newCheckpoint({ sessionId = '', mode = 'board', stages = [] } = {}) {
  const workflowId = randomUUID()
  return {
    schemaVersion: 1, workflowId, runId: `workflow:${workflowId}`, revision: 1,
    ownerSessionId: sessionId, executionMode: mode, phase: sessionId ? 'active' : 'ready',
    round: 1, codeVersion: '', startedAt: Date.now(), updatedAt: Date.now(),
    stages: Object.fromEntries(stages.map(task => [task.id, {
      role: task.mode, status: 'pending', round: 1, codeVersion: '', subagentName: '',
    }])),
  }
}

export function checkpointOf(root) {
  const value = root?.integrations?.[CHECKPOINT_INTEGRATION]
  if (value === undefined) return undefined
  const validVersion = version => typeof version === 'string' && (version === '' || /^sha256:[a-f0-9]{64}$/.test(version))
  if (!value || value.schemaVersion !== 1 || typeof value.workflowId !== 'string' || !/^[a-f0-9-]{36}$/.test(value.workflowId)
    || !Number.isSafeInteger(value.revision) || value.revision < 1
    || !['ready', 'active', 'ready-to-finish'].includes(value.phase)
    || !['board', 'current-session'].includes(value.executionMode) || !validVersion(value.codeVersion)
    || ![1, 2, 3].includes(value.round) || typeof value.ownerSessionId !== 'string'
    || value.runId !== `workflow:${value.workflowId}`
    || !value.stages || typeof value.stages !== 'object' || Array.isArray(value.stages)) {
    throw new Error('协作检查点损坏或版本不支持，不能自动恢复。')
  }
  for (const stage of Object.values(value.stages)) {
    if (!stage || !['pending', 'starting', 'running', 'uncertain', 'passed', 'failed', 'blocked'].includes(stage.status)
      || ![1, 2, 3].includes(stage.round) || stage.round > value.round
      || !['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester'].includes(stage.role)
      || typeof stage.subagentName !== 'string' || !validVersion(stage.codeVersion)
      || (stage.subagentName && (typeof stage.subagentOwnerSessionId !== 'string' || !stage.subagentOwnerSessionId))
      || (['starting', 'running', 'uncertain'].includes(stage.status) && (!stage.subagentName || !stage.codeVersion))) {
      throw new Error('阶段检查点损坏，不能自动恢复。')
    }
  }
  return structuredClone(value)
}

export function writeCheckpoint(board, rootTaskId, value, sessionId, patch = {}) {
  const root = board.snapshot().tasks?.find(task => task.id === rootTaskId)
  if (!root) throw new Error('协作根卡不存在。')
  const previous = checkpointOf(root)
  if (previous && value.revision !== previous.revision) throw new Error('检查点已变化，请重新读取后操作。')
  const next = { ...value, revision: (previous?.revision ?? 0) + 1, updatedAt: Date.now() }
  const snapshot = board.apply(randomUUID(), {
    kind: 'update', taskId: rootTaskId,
    patch: { ...patch, integrations: {
      ...root.integrations, ...patch.integrations, [CHECKPOINT_INTEGRATION]: next,
    } },
  }, sessionId)
  const actual = checkpointOf(snapshot.tasks?.find(task => task.id === rootTaskId))
  if (JSON.stringify(actual) !== JSON.stringify(next)) throw new Error('看板未完整保留协作检查点，禁止继续派发。')
  return actual
}

export function checkpointStages(tasks, rootTaskId) {
  return tasks.filter(task => task.parentId === rootTaskId && !task.archivedAt)
}

export function reserveCheckpointStage(board, rootTaskId, sessionId, role, dispatchPrompt) {
  const root = board.snapshot().tasks?.find(task => task.id === rootTaskId)
  const checkpoint = checkpointOf(root)
  if (!checkpoint) return undefined // Historical teams keep their original dispatch contract.
  if (checkpoint.ownerSessionId !== sessionId) throw new Error('当前会话不是检查点主控，请通过 /devflow-team --resume 恢复。')
  if (!checkpoint.codeVersion) throw new Error('派发前必须 devflow_result(snapshot) 获取代码版本。')
  const matches = Object.entries(checkpoint.stages).filter(([, stage]) => stage.role === role)
  if (matches.length !== 1) throw new Error('检查点阶段缺失或重复。')
  const [taskId, stage] = matches[0]
  const busy = new Set(['starting', 'running', 'uncertain'])
  if (busy.has(stage.status)) throw new Error('该阶段已有在途或状态不明的子 Agent，不能重复派发。')
  const activeOthers = Object.values(checkpoint.stages).filter(item => busy.has(item.status))
  if (activeOthers.some(item => !['devflow-reviewer', 'devflow-tester'].includes(item.role)
    || !['devflow-reviewer', 'devflow-tester'].includes(role))) throw new Error('前一阶段尚未结束，不能同时修改或验证代码。')
  const analyst = Object.values(checkpoint.stages).find(item => item.role === 'devflow-analyst')
  const developer = Object.values(checkpoint.stages).find(item => item.role === 'devflow-developer')
  if (role !== 'devflow-analyst' && analyst && analyst.status !== 'passed') throw new Error('分析阶段未通过，不能派发下游。')
  if (role !== 'devflow-analyst' && analyst?.decision === 'no_changes') throw new Error('分析确认无需改动，请明确跳过下游，不要派发。')
  let round = checkpoint.round
  if (role === 'devflow-analyst') {
    if (stage.status === 'passed') throw new Error('分析阶段已完成，请复用检查点结果。')
    round = 1
  } else if (role === 'devflow-developer' && stage.status !== 'pending') {
    round = stage.round + 1
    if (round > 3) throw new Error('已用完两次返工，不能重新启动开发。')
  } else if (role === 'devflow-reviewer' || role === 'devflow-tester') {
    if (developer?.status !== 'passed' || developer.codeVersion !== checkpoint.codeVersion) throw new Error('没有与当前代码一致的通过开发结果。')
    round = developer.round
    if (stage.status === 'passed' && stage.round === round && stage.codeVersion === checkpoint.codeVersion) {
      throw new Error('该验证阶段已通过，请复用结果，不能重复执行。')
    }
  }
  const name = `df-${checkpoint.workflowId.slice(0, 6)}-${role.replace('devflow-', '').slice(0, 5)}-${round}-${randomUUID().slice(0, 6)}`
  checkpoint.stages[taskId] = { ...stage, status: 'starting', round, codeVersion: checkpoint.codeVersion,
    subagentName: name, subagentOwnerSessionId: sessionId,
    // Wall-clock dispatch time: the ledger's execution row is appended at
    // back-fill (record) time, so without this the panel's stage duration
    // is always 0s. The back-fill adopts it as the execution start.
    dispatchedAt: Date.now(),
    // The prompt the orchestrator actually sent for this stage (needs text +
    // upstream conclusions + card contract), bounded for the panel popup.
    dispatchPrompt: typeof dispatchPrompt === 'string' && dispatchPrompt.trim()
      ? dispatchPrompt.trim().slice(0, 4000) : '' }
  checkpoint.round = Math.max(checkpoint.round, round)
  checkpoint.phase = 'active'
  writeCheckpoint(board, rootTaskId, checkpoint, sessionId)
  return { taskId, name, round, codeVersion: checkpoint.codeVersion }
}

/**
 * Close a dispatch attempt: `true` -> the child is live (`running`),
 * `false` -> the host rolled the activation back so nothing exists and the
 * stage returns to `pending` for a clean retry, `'uncertain'` -> the child may
 * exist under an unexpected identity and must not be auto-retried.
 */
export function finishCheckpointDispatch(board, rootTaskId, sessionId, reservation, succeeded) {
  const checkpoint = checkpointOf(board.snapshot().tasks?.find(task => task.id === rootTaskId))
  const stage = checkpoint?.stages[reservation.taskId]
  if (checkpoint?.ownerSessionId !== sessionId || stage?.subagentName !== reservation.name || stage.status !== 'starting') {
    throw new Error('派发期间检查点归属已变化，请核对现有子 Agent，禁止重派。')
  }
  const next = succeeded === true ? 'running' : succeeded === 'uncertain' ? 'uncertain' : 'pending'
  stage.status = next
  if (next === 'pending') { stage.subagentName = ''; stage.subagentOwnerSessionId = undefined }
  return writeCheckpoint(board, rootTaskId, checkpoint, sessionId)
}

export function updateCheckpointResult(board, rootTaskId, taskId, sessionId, value) {
  const checkpoint = checkpointOf(board.snapshot().tasks?.find(task => task.id === rootTaskId))
  if (!checkpoint) return
  if (checkpoint.ownerSessionId !== sessionId || !checkpoint.stages[taskId]) throw new Error('阶段检查点归属已变化，不能回填。')
  const stage = checkpoint.stages[taskId]
  if (['starting', 'running', 'uncertain'].includes(stage.status) && value.round !== stage.round) {
    throw new Error('结果轮次不属于当前在途阶段。')
  }
  checkpoint.stages[taskId] = { ...stage, status: value.verdict, round: value.round, codeVersion: value.codeVersion, decision: value.decision }
  checkpoint.round = Math.max(checkpoint.round, value.round)
  checkpoint.phase = 'active'
  writeCheckpoint(board, rootTaskId, checkpoint, sessionId)
}

export function continueCheckpointDeveloper(board, rootTaskId, taskId, sessionId, codeVersion) {
  const checkpoint = checkpointOf(board.snapshot().tasks?.find(task => task.id === rootTaskId))
  const stage = checkpoint?.stages[taskId]
  const MAX_ROUND = 3
  if (checkpoint?.ownerSessionId !== sessionId || stage?.role !== 'devflow-developer'
    || !['passed', 'failed', 'blocked'].includes(stage.status) || stage.round >= MAX_ROUND
    || !stage.subagentName || stage.subagentOwnerSessionId !== sessionId) {
    throw new Error('不能续聊返工：需本主控的原开发会话、已回填结果且未用完返工轮次。')
  }
  if (Object.values(checkpoint.stages).some(item => ['starting', 'running', 'uncertain'].includes(item.status))) {
    throw new Error('仍有在途 Agent，不能续聊开发修改代码。')
  }
  // Rework re-times the stage: the panel ticks from the new dispatch, not
  // from the original round-1 dispatch.
  const nextRound = stage.round + 1
  checkpoint.stages[taskId] = { ...stage, status: 'running', round: nextRound, codeVersion, dispatchedAt: Date.now() }
  checkpoint.round = nextRound
  checkpoint.codeVersion = codeVersion
  checkpoint.phase = 'active'
  writeCheckpoint(board, rootTaskId, checkpoint, sessionId)
  return { subagentName: stage.subagentName, round: nextRound, codeVersion }
}
