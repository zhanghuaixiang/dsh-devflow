import { bindSessionTeam, currentSessionTeam, findSessionTeam, sessionTeamIntegration } from './team-session.js'
import { checkpointOf, checkpointStages, writeCheckpoint } from './team-checkpoint.js'
import { stageRecord, validateStageResult, workspaceVersion } from './team-result.js'

function requireValue(condition, message) {
  if (!condition) throw new Error(message)
}

export async function resumeTeam(args, exec, {
  board, getRoot, getVersion = workspaceVersion, getActivity, listSubagents, roles, pipeline, formatPrompt,
}) {
  const sessionId = exec?.agent?.session?.id ?? exec?.agent?.session?.header?.id
  requireValue(sessionId, '无法识别恢复会话。')
  const root = board.snapshot().tasks?.find(task => task.id === args.rootTaskId)
  requireValue(root && !root.parentId && !root.archivedAt && root.tags?.some(tag => tag.name === 'DevFlow'), '不是可恢复的 DevFlow 根卡。')
  requireValue(root.executions?.at(-1)?.result !== 'succeeded' || root.executions.at(-1).endedAt === undefined, '根卡已成功结束，不再续跑。')
  const checkpoint = checkpointOf(root)
  requireValue(checkpoint && checkpoint.phase !== 'ready', '该根卡没有运行中的检查点；未执行卡请使用原 --root 入口。')
  requireValue(!args.pipeline || args.pipeline === pipeline, '恢复不能改变档位；请沿用原流水线。')
  const active = currentSessionTeam(exec.agent)
  requireValue((!active || active.rootTaskId === root.id) && !findSessionTeam(board, sessionId, root.id),
    '当前会话已有其他协作，不能同时接管。')
  const stages = checkpointStages(board.snapshot().tasks ?? [], root.id)
  requireValue(stages.length === roles.length && Object.keys(checkpoint.stages).length === stages.length
    && stages.every(task => checkpoint.stages[task.id]?.role === task.mode)
    && roles.every(role => stages.filter(task => task.mode === role.preset).length === 1), '阶段卡与检查点不一致，不能自动恢复或补卡。')
  const previousOwner = checkpoint.ownerSessionId
  const isSameSession = previousOwner === sessionId
  if (!isSameSession) {
    requireValue(typeof getActivity === 'function' && await getActivity(previousOwner) === 'inactive',
      '原主控仍在线或状态未知，不能抢占；请回原会话恢复。')
  }
  const busy = Object.entries(checkpoint.stages).filter(([, stage]) => ['starting', 'running', 'uncertain'].includes(stage.status))
  const named = Object.values(checkpoint.stages).filter(stage => stage.subagentName)
  const childOwners = [...new Set((isSameSession ? busy.map(([, stage]) => stage) : named)
    .map(stage => stage.subagentOwnerSessionId))]
  let children = []
  if (busy.length || (!isSameSession && named.length)) {
    requireValue(typeof listSubagents === 'function', '无法核对在途子 Agent，不能自动重派。')
    for (const owner of childOwners) {
      if (!isSameSession && owner !== previousOwner) requireValue(await getActivity(owner) === 'inactive',
        '原子 Agent 所属主控仍在线或状态未知，不能接管。')
      const rows = await listSubagents(owner, exec?.signal)
      requireValue(Array.isArray(rows), '子 Agent 目录不可用，不能恢复派发。')
      children.push(...rows)
    }
    if (!isSameSession) requireValue(named.every(stage => children.some(row => row.kind === 'child'
      && row.parentId === stage.subagentOwnerSessionId && row.activity === 'inactive' && stage.subagentName === (row.name ?? row.path))),
    '原子 Agent 仍在运行或目录状态不明，不能跨会话接管。')
  }
  const version = await getVersion(getRoot(exec))
  const plans = []
  let hasBusy = false
  for (const task of stages) {
    const state = checkpoint.stages[task.id]
    let result = stageRecord(task, checkpoint.runId)
    if (result) validateStageResult(result, task.mode, pipeline)
    if (['starting', 'running', 'uncertain'].includes(state.status) && result?.round !== state.round) result = undefined
    if (result && ['starting', 'running', 'uncertain'].includes(state.status)) {
      // A stage result can survive a crash between the child-card and root-checkpoint writes.
      checkpoint.stages[task.id] = { ...state, status: result.verdict, round: result.round, codeVersion: result.codeVersion, decision: result.decision }
    }
    let action = 'pending'
    const lookup = children.find(row => row.kind === 'child' && row.parentId === state.subagentOwnerSessionId
      && (row.name ?? row.path) === state.subagentName)
    if (result?.verdict === 'passed') action = 'reuse'
    else if (result) action = 'blocked'
    else if (['starting', 'running', 'uncertain'].includes(state.status)) {
      hasBusy = true
      action = lookup?.activity === 'running' ? 'wait' : lookup?.activity === 'inactive' ? 'recover-result' : 'unknown'
    } else if (task.executions?.length || state.status !== 'pending') action = 'unknown'
    const developer = stages.find(item => item.mode === 'devflow-developer')
    const development = stageRecord(developer, checkpoint.runId)
    if (action === 'reuse' && (task.mode !== 'devflow-analyst' || pipeline === 'P1' || result.decision === 'no_changes')
      && (result.codeVersion !== version.codeVersion || (['devflow-reviewer', 'devflow-tester'].includes(task.mode)
        && (result.round !== development?.round || result.round !== checkpoint.round)))) action = 'stale'
    plans.push({ taskId: task.id, role: task.mode, action, round: result?.round ?? state.round,
      subagentName: state.subagentName, childSessionId: lookup?.id ?? '', result: result ?? null })
  }
  if (!isSameSession) requireValue(!hasBusy, '存在未回填的在途或未知结果，请回原会话取回结果后再接管。')
  const latest = root.executions?.at(-1)
  const keepBoard = isSameSession && checkpoint.executionMode === 'board' && latest?.sessionId === sessionId && latest.endedAt === undefined
  if (!isSameSession) {
    for (const owner of new Set([previousOwner, ...childOwners])) requireValue(await getActivity(owner) === 'inactive',
      '原主控已重新上线，不能接管。')
  }
  const fresh = board.snapshot().tasks?.find(task => task.id === root.id)
  requireValue(checkpointOf(fresh)?.revision === checkpoint.revision, '核对期间检查点发生变化，请重新恢复。')
  requireValue(fresh && !fresh.archivedAt
    && !(fresh.executions?.at(-1)?.result === 'succeeded' && fresh.executions.at(-1).endedAt !== undefined),
  '核对期间根卡已结束或归档，不能接管。')
  const current = currentSessionTeam(exec.agent)
  requireValue((!current || current.rootTaskId === root.id) && !findSessionTeam(board, sessionId, root.id),
    '核对期间当前会话已接管其他协作，不能覆盖绑定。')
  checkpoint.ownerSessionId = sessionId
  checkpoint.executionMode = keepBoard ? 'board' : 'current-session'
  checkpoint.phase = 'active'
  checkpoint.codeVersion = version.codeVersion
  writeCheckpoint(board, root.id, checkpoint, sessionId, {
    status: 'running',
    ...keepBoard ? {} : { integrations: sessionTeamIntegration(sessionId, fresh.executions?.length ?? 0) },
  })
  bindSessionTeam(exec.agent, board, root.id, roles.map(role => role.preset))
  requireValue(currentSessionTeam(exec.agent)?.rootTaskId === root.id, '恢复后的执行标记已失效，不能继续派发。')
  const prompt = [
    `已恢复原根卡 ${root.id}，不建新卡、不启动新的主控会话。`,
    '先加载 devflow-team-dispatch，按下列检查点计划继续，不从分析阶段重跑。',
    formatPrompt(root, stages),
    `当前代码版本：${version.codeVersion}`,
    `恢复计划：${JSON.stringify(plans)}`,
    'reuse 直接带入已保存 result；pending 按依赖派发；wait 等已有 Agent，不重派；recover-result 回原子会话取最终结果并记录，不能直接重做；unknown 阻塞并核对原会话，不猜测已停止；blocked/stale 如实汇报，按原有最多一次返工规则处理，不能自动覆盖过期结果。',
    '每次派发统一用 devflow_subagent，它在原生派发前写检查点，并保存原生返回的子 Agent 名称。新协议看板入口也先 snapshot，再使用该工具。',
    keepBoard ? '仍为看板主控，完成 check 后由宿主结算根卡。' : `完成 check 后回填根卡最终结果，initiatedBy 填 ${sessionId}。`,
  ].join('\n')
  return { root, stages, dispatchPrompt: prompt, executionMode: checkpoint.executionMode }
}
