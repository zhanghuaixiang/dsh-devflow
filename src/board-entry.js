import { randomUUID } from 'node:crypto'
import {
  TEAM_PIPELINES,
  createTeamSubtasks,
  findTeamRoleCard,
  rolesForPipeline,
  teamCardInput,
  teamPipelineOf,
  teamPresetFailure,
  teamRootPrompt,
  teamRootTag,
  teamSubtaskList,
} from './team.js'

/**
 * The board one-click entry: a `taskBoard` extension that turns a plain card
 * into a DevFlow team tree the moment a person runs it.
 *
 * Why this exists: `devflow_team` covers the "say it in chat" path, and that is
 * the only path a model can take. A person staring at the board needs an entry
 * that does not begin with a prompt, so the same tree is raised from the board's
 * own run gate instead — one press of the board's own Run button.
 *
 * The mechanism is `launch.intercept`, and its shape is dictated by one detail
 * of the board's `startRun`: the ledger snapshots `before = tasks`, consults the
 * gate, and then rebuilds the task list from that SAME stale array. A gate that
 * synchronously creates four subtasks gets them thrown away a few lines later.
 * What survives is a `{kind:'external'}` answer: the board parks the card in
 * `running` and writes no execution record, and the "already running" gate only
 * looks at unfinished executions (not the column), so the card stays runnable.
 * This extension then creates the tree and runs the root again. On that second
 * pass the root has outstanding subtasks, which is exactly what makes the board
 * force the `liangshen` orchestrator onto it.
 *
 * Everything here is Host-side. No browser half is needed: the button the person
 * presses is the board's own Run.
 */

/** Extension id: also the key this extension's payload lives under on a card. */
export const BOARD_EXTENSION_ID = 'devflow-team'

/**
 * Whether a card is a DevFlow root this entry should expand.
 *
 * The tag is the whole trigger: a person who wants the team labels the card
 * `DevFlow`, and a card without the tag runs exactly as it always did.
 */
function isTeamRoot(task) {
  return Array.isArray(task?.tags) && task.tags.some(tag => tag?.name === teamRootTag)
}

function childrenOf(host, taskId) {
  return (host.tasks?.list?.() ?? []).filter(task => task.parentId === taskId)
}

/**
 * Build the board extension.
 *
 * @param options - `getBoard` re-reads the board service at call time (the
 *   asynchronous half runs after the gate returned); `log` takes one-line
 *   diagnostics and must never affect a run.
 * @returns a `TaskBoardExtension` for `taskBoard.registerExtension`.
 */
export function createBoardEntryExtension({ getBoard, getPresets, log } = {}) {
  const say = message => {
    try {
      log?.(`[DevFlow] ${message}`)
    } catch {
      // diagnostics must never break a run
    }
  }

  return {
    id: BOARD_EXTENSION_ID,
    apiVersion: 1,

    start(host) {
      if (typeof host?.launch?.intercept !== 'function') {
        say('任务看板没有提供 launch 拦截面；看板一键入口不可用，卡片可按普通卡运行，或改用 devflow_team')
        return
      }

      // The ledger commits its pre-gate snapshot, so the lock must stay outside it.
      const pending = new Set()
      const handingBack = new Set()
      host.launch.intercept(task => {
        if (!isTeamRoot(task) || task.parentId) return undefined
        if (handingBack.has(task.id)) return undefined
        if (pending.has(task.id)) return { kind: 'external' }
        const pipeline = teamPipelineOf(task)
        const roles = rolesForPipeline(pipeline)
        if (!roles.length) {
          if (!pipeline) {
            say(`看板卡「${task.title}」带 DevFlow 标签但没有 P0-P4 档位标签，未展开子卡；请主控显式加一个档位标签（P0 直做 / P1 分析 / P2 改验 / P3 标准 / P4 全量）。`)
          }
          return undefined
        }

        const presetFailure = teamPresetFailure(getPresets, roles)
        try {
          const children = childrenOf(host, task.id)
          const cards = roles.map(role => findTeamRoleCard(children, role))
          const complete = cards.every((card, i) => card?.mode === roles[i].preset)
          const prepared = task.prompt?.startsWith('需求原文：\n') && cards.every(card => card && task.prompt.includes(card.id))
          if (!presetFailure && complete && (prepared || task.executions?.length)) return undefined
        } catch {
          // The async path can report a listing failure without starting an incomplete tree.
        }
        pending.add(task.id)
        queueMicrotask(() => {
          void raiseAndRestart({ host, task, say, getBoard, pipeline, roles, presetFailure, handingBack })
            .finally(() => pending.delete(task.id))
        })
        return { kind: 'external' }
      })
    },
  }
}

/**
 * Raise the role cards, then hand the root back to the board.
 *
 * Running the root again is deliberate: the second pass is the one the board
 * launches with `liangshen`, and the board's own dispatch preamble then names
 * the subtasks. This extension opens no session and writes no execution
 * record — it only creates cards and re-asks the board to run the root.
 */
async function raiseAndRestart({ host, task, say, getBoard, pipeline, roles, presetFailure, handingBack }) {
  try {
    if (presetFailure) throw new Error(presetFailure.message)
    const board = await resolveBoard(getBoard)
    if (!board) throw new Error('任务看板服务不可用，无法建子卡')

    const existingChildren = childrenOf(host, task.id)
    const stored = task.prompt?.startsWith('需求原文：\n')
    const text = [task.description, stored ? '' : task.prompt].filter(part => part?.trim()).join('\n\n')
    const { requirement, notes } = teamCardInput(text)
    const tasks = createTeamSubtasks(board, {
      rootId: task.id,
      title: task.title,
      roles,
      notes,
      pipeline,
      existingTasks: existingChildren,
      refreshExisting: !task.executions?.length,
    })
    const liveChildren = childrenOf(host, task.id)
    if (!tasks.every(item => liveChildren.some(child => child.id === item.taskId && child.mode === item.preset))) {
      throw new Error('看板未保留全部角色子卡，可在恢复后重试原卡')
    }
    if (!task.executions?.length) {
      board.apply(randomUUID(), {
        kind: 'update',
        taskId: task.id,
        patch: {
          description: text,
          prompt: teamRootPrompt(requirement, teamSubtaskList(tasks), { pipeline, roles, notes }),
        },
      })
    }
    say(`看板卡「${task.title}」按 ${pipeline} ${TEAM_PIPELINES[pipeline].label} 展开为 ${tasks.length} 张子卡，重新交给看板启动根卡`)

    handingBack.add(task.id)
    try {
      board.apply(randomUUID(), { kind: 'run', taskId: task.id })
    } finally {
      handingBack.delete(task.id)
    }
  } catch (error) {
    // The card was parked in `running` with no execution. Mark it failed so it
    // does not sit there looking like work in progress.
    say(`看板卡「${task.title}」展开失败：${error?.message ?? error}`)
    try {
      host.tasks?.setStatus?.(task.id, 'failed')
    } catch {
      // a refused status must not mask the real error
    }
  }
}

async function resolveBoard(getBoard) {
  if (typeof getBoard !== 'function') return undefined
  try {
    const board = await getBoard()
    return board && typeof board.apply === 'function' ? board : undefined
  } catch {
    return undefined
  }
}
