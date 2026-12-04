const SESSION_EXTENSION_ID = 'devflow-session'
const teams = new WeakMap()

export function isSessionTeamActive(task) {
  return task?.integrations?.[SESSION_EXTENSION_ID]?.active === true
    && !task.executions?.some(execution => execution.endedAt !== undefined)
}

export function currentSessionTeam(agent) {
  const team = agent && teams.get(agent)
  if (!team) return undefined
  const root = team.board.snapshot().tasks?.find(task => task.id === team.rootTaskId)
  if (!isSessionTeamActive(root)) {
    teams.delete(agent)
    return undefined
  }
  return team
}

export function bindSessionTeam(agent, board, rootTaskId, presets) {
  teams.set(agent, { board, rootTaskId, presets })
}

export function sessionTeamIntegration(sessionId) {
  return { [SESSION_EXTENSION_ID]: { active: true, sessionId } }
}

export function sessionOutcomeGuard(exec) {
  if (exec.name !== 'task_board_manage') return undefined
  const args = exec.arguments
  if (args?.action !== 'record-external-outcome' || args.result !== 'succeeded') return undefined
  try {
    const team = currentSessionTeam(exec.agent)
    if (!team || args.taskId !== team.rootTaskId) return undefined
    const children = team.board.snapshot().tasks.filter(task => task.parentId === team.rootTaskId && !task.archivedAt)
    for (const preset of team.presets) {
      const task = children.find(child => child.mode === preset)
      const skipped = task?.status === 'done' && task.tags?.some(tag => tag.name.startsWith('跳过：'))
      const latest = task?.executions?.at(-1)
      if (!skipped && (latest?.result !== 'succeeded' || latest.endedAt === undefined)) {
        return '不能将根卡记为成功：所有阶段必须有通过记录或明确的跳过标记。'
      }
    }
    return undefined
  } catch {
    return '无法核对阶段结论，不能将根卡记为成功。'
  }
}

export function createSessionExecutionGuard() {
  return {
    id: SESSION_EXTENSION_ID,
    apiVersion: 1,
    start(host) {
      if (typeof host.launch?.intercept !== 'function') throw new Error('任务看板缺少防重复启动接口')
      host.launch.intercept(task => {
        const tasks = host.tasks.list()
        let root = task
        const visited = new Set()
        while (root?.parentId && !visited.has(root.id)) {
          visited.add(root.id)
          root = tasks.find(item => item.id === root.parentId)
        }
        // A board click must not open a second coordinator or run a stage twice.
        if (isSessionTeamActive(root)) return { kind: 'external' }
        return undefined
      })
    },
  }
}

export const SESSION_DELEGATION_TOOL = 'devflow_subagent'
