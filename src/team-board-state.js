import { checkpointOf } from './team-checkpoint.js'
import { RESULT_INTEGRATION, stageRecord } from './team-result.js'
import { TEAM_ROLES } from './team.js'

/**
 * Read-only projection of DevFlow coordination state for the web panel.
 *
 * The panel must show exactly what the coordination protocol wrote — root
 * cards tagged `DevFlow` + `P[1-4]`, their stage sub-cards, the checkpoint
 * state machine and the structured result records — and never mutate the
 * board. Everything here is derived from one `board.snapshot()` call, so a
 * panel poll costs the same as a `devflow_result snapshot` and cannot
 * interleave an `apply`.
 *
 * Corrupt or foreign integrations are skipped per-root (`checkpointOf`
 * throws on malformed checkpoints): one broken team must not blank the whole
 * panel, and the panel is a viewer, not a validator — root cards that fail
 * projection are reported with `broken` so the operator knows to look.
 */

const ROOT_TAG = 'DevFlow'
const PIPELINE_PATTERN = /^P[1-4]$/
/** Keep panel payloads bounded: only the latest executions per card matter. */
const EXECUTION_TAIL = 10

const hasTag = (task, name) => Array.isArray(task?.tags) && task.tags.some(tag => tag?.name === name)

function pipelineOf(root) {
  return root.tags?.find(tag => PIPELINE_PATTERN.test(tag?.name ?? ''))?.name
}

/** Never let one malformed checkpoint break the whole projection. */
function safeCheckpoint(root) {
  try {
    return { checkpoint: checkpointOf(root) }
  } catch (error) {
    return { broken: error?.message ?? '检查点损坏' }
  }
}

function roleLabel(task) {
  const tagged = Array.isArray(task?.tags) ? task.tags.map(tag => tag?.name).find(Boolean) : undefined
  if (tagged) return tagged
  return TEAM_ROLES.find(role => role.preset === task?.mode)?.label ?? task?.mode ?? ''
}

function latestExecution(task) {
  const list = Array.isArray(task?.executions) ? task.executions : []
  return list.at(-1)
}

/**
 * Stage status precedence mirrors what the coordinator trusts:
 * checkpoint stage state (the protocol's own truth) > a consistent structured
 * result record > an open execution (in-flight) > the card column. A settled
 * execution and a contradicting column surface as `mismatch` rather than being
 * silently reconciled.
 */
function stageStatus(task, checkpointStage, record) {
  if (checkpointStage) return checkpointStage.status
  const latest = latestExecution(task)
  if (latest && latest.endedAt === undefined) return 'running'
  if (record && ['passed', 'failed', 'blocked'].includes(record.verdict)) return record.verdict
  if (task?.status === 'done' && latest && latest.result !== 'succeeded') return 'mismatch'
  return task?.status ?? 'pending'
}

function projectExecution(execution) {
  return {
    id: execution.id,
    startedAt: execution.startedAt,
    endedAt: execution.endedAt,
    result: execution.result,
    error: execution.error,
    initiatedBy: execution.initiatedBy,
    external: execution.external === true,
  }
}

function projectStage(task, checkpoint, runId) {
  const checkpointStage = checkpoint?.stages?.[task.id]
  const record = stageRecord(task, runId)
  return {
    taskId: task.id,
    title: task.title,
    role: task.mode,
    label: roleLabel(task),
    status: stageStatus(task, checkpointStage, record),
    cardStatus: task.status,
    round: checkpointStage?.round ?? record?.round,
    subagentName: checkpointStage?.subagentName ?? '',
    codeVersion: checkpointStage?.codeVersion ?? record?.codeVersion ?? '',
    result: record ?? undefined,
    executions: (Array.isArray(task.executions) ? task.executions : []).slice(-EXECUTION_TAIL).map(projectExecution),
  }
}

function projectTeam(root, tasks) {
  const { checkpoint, broken } = safeCheckpoint(root)
  const runId = checkpoint?.runId
  const children = tasks.filter(task => task.parentId === root.id && !task.archivedAt)
  const stages = children.map(task => projectStage(task, checkpoint, runId))
  const done = stages.filter(stage => stage.status === 'passed' || stage.cardStatus === 'done').length
  const active = stages.some(stage => ['starting', 'running', 'uncertain'].includes(stage.status))
  const base = {
    rootTaskId: root.id,
    title: root.title,
    pipeline: pipelineOf(root),
    cardStatus: root.status,
    phase: checkpoint?.phase ?? (active ? 'active' : root.status === 'done' ? 'ready-to-finish' : 'ready'),
    executionMode: checkpoint?.executionMode,
    round: checkpoint?.round,
    revision: checkpoint?.revision,
    ownerSessionId: checkpoint?.ownerSessionId ?? root.integrations?.['devflow-session']?.sessionId ?? '',
    startedAt: root.createdAt ?? root.startedAt,
    updatedAt: checkpoint ? undefined : root.updatedAt,
    checkpointUpdatedAt: checkpoint?.updatedAt,
    brokenCheckpoint: broken,
    progress: { stages: stages.length, done },
    stages,
  }
  return { ...base, ...formationOf(base, stages) }
}

/**
 * Agent-teams style formation payload, projected from the same stages.
 *
 * `tasks` re-uses the agent-teams card shape (`state`, `assignee`,
 * `dependencies`, `depth`) so the client can lay the pipeline out as the
 * reference panel's left-to-right DAG: DevFlow stages run in pipeline
 * order, so the chain is stage i → stage i+1 and depth == column index.
 * `members` lists the captain plus one row per role station with an
 * agent-teams `activity` reading (working / idle) — pure projection, no
 * live session probing: the checkpoint and card columns are the truth.
 */
function stageVisualState(stage) {
  if (stage.status === 'passed') return 'completed'
  if (stage.status === 'failed' || stage.status === 'blocked') return stage.status
  if (['starting', 'running', 'uncertain'].includes(stage.status)) return 'running'
  if (stage.status === 'starting') return 'claimed'
  return 'open'
}

function stageActivity(stage) {
  return ['starting', 'running', 'uncertain'].includes(stage.status) ? 'working' : 'idle'
}

function formationOf(team, stages) {
  const chainTasks = stages.map((stage, index) => ({
    id: stage.taskId,
    subject: stage.title,
    status: stage.status,
    state: stageVisualState(stage),
    assignee: stage.label,
    dependencies: index > 0 ? [stages[index - 1].taskId] : [],
    depth: index,
    round: stage.round,
  }))
  const members = [
    {
      id: team.rootTaskId,
      name: '主控',
      role: 'captain',
      activity: team.phase === 'active' ? 'working' : 'idle',
      state: 'idle',
      currentTask: chainTasks.find(task => task.state === 'running')?.id ?? '',
      done: team.progress.done,
      total: team.progress.stages,
    },
    ...stages.map(stage => {
      const owned = stage.taskId
      return {
        id: stage.taskId,
        name: stage.label,
        role: stage.subagentName || stage.role,
        activity: stageActivity(stage),
        state: stageVisualState(stage),
        currentTask: stageActivity(stage) === 'working' ? owned : '',
        done: stage.status === 'passed' || stage.cardStatus === 'done' ? 1 : 0,
        total: 1,
      }
    }),
  ]
  return { members, tasks: chainTasks }
}

/**
 * `?session=<id>` keeps a panel anchored to the team its session owns, using
 * the same ownership senses the coordinator asserts: checkpoint ownership,
 * the session binding, or the latest still-open board execution.
 */
function ownedBySession(team, session) {
  if (team.ownerSessionId && team.ownerSessionId === session) return true
  const open = team.stages.flatMap(stage => stage.executions).find(execution => execution.endedAt === undefined)
  return open?.initiatedBy === session
}

/**
 * @param {object} board anything exposing `snapshot()` (task board or local ledger)
 * @param {{ session?: string, rootTaskId?: string }} [query]
 * @returns {{ source: string, teams: object[], unmatched?: string }}
 */
export function collectDevflowTeams(board, { session, rootTaskId } = {}) {
  const snapshot = board.snapshot()
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  const roots = tasks.filter(task =>
    !task.parentId && !task.archivedAt && hasTag(task, ROOT_TAG)
    && (task.integrations?.[RESULT_INTEGRATION]?.schemaVersion === 1
      || task.integrations?.['devflow-checkpoint'] !== undefined))
  const teams = roots.map(root => projectTeam(root, tasks))
  let unmatched
  let selected = teams
  if (rootTaskId) {
    selected = teams.filter(team => team.rootTaskId === rootTaskId)
    if (selected.length === 0) unmatched = rootTaskId
  } else if (session) {
    // A session filter that matches nothing returns an empty list (plus
    // `unmatched`): the panel must never leak other sessions' teams.
    selected = teams.filter(team => ownedBySession(team, session))
    if (selected.length === 0) unmatched = session
  }
  // No wall-clock field here on purpose: the route's ETag must be stable for
  // identical board content, or every poll would bust conditional GET.
  return { source: board.source ?? 'task-board', teams: selected, unmatched }
}
