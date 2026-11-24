import { randomUUID } from 'node:crypto'
import {
  DEFAULT_PIPELINE,
  TEAM_PIPELINES,
  TEAM_ROLES,
  createTeamSubtasks,
  rolesForPipeline,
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

/** Payload key recording that a card was already expanded. */
const STARTED_MARK = 'started'

/**
 * Pipeline tags a person can put on the root card, e.g. `P1`.
 *
 * The board entry cannot judge scope: it fires on the Run press, before any
 * model has read the requirement. So the person declares the depth with a tag,
 * and the tree matches it. The `DevFlow` tag alone means `DEFAULT_PIPELINE` —
 * the standard three-stage loop, not the four-stage one.
 */
function pipelineOf(task) {
  const tags = Array.isArray(task?.tags) ? task.tags : []
  for (const tag of tags) {
    const name = String(tag?.name ?? '').trim().toUpperCase()
    if (TEAM_PIPELINES[name]) return name
  }
  return DEFAULT_PIPELINE
}

/**
 * Whether a card is a DevFlow root this entry should expand.
 *
 * The tag is the whole trigger: a person who wants the team labels the card
 * `DevFlow`, and a card without the tag runs exactly as it always did.
 */
function isTeamRoot(task) {
  return Array.isArray(task?.tags) && task.tags.some(tag => tag?.name === teamRootTag)
}

/** Whether a card is one of the role subtasks this entry creates. */
function isTeamRoleCard(task) {
  return Array.isArray(task?.tags)
    && task.tags.some(tag => TEAM_ROLES.some(role => role.label === tag?.name))
}

/**
 * Build the board extension.
 *
 * @param options - `getBoard` re-reads the board service at call time (the
 *   asynchronous half runs after the gate returned); `log` takes one-line
 *   diagnostics and must never affect a run.
 * @returns a `TaskBoardExtension` for `taskBoard.registerExtension`.
 */
export function createBoardEntryExtension({ getBoard, log } = {}) {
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

      host.launch.intercept((task, context) => {
        // A root the person actually ran, that still needs a team. A card which
        // already has DevFlow subtasks is a tree that exists: let the board run
        // it, which is what forces `liangshen` onto the root.
        if (!isTeamRoot(task)) return undefined
        if (alreadyRaised(host, task.id)) return undefined

        // P0 means "no stage cards". Intercepting would park the card in
        // `running` with nothing to dispatch and no session, so the card is left
        // to the board and runs as an ordinary card.
        const pipeline = pipelineOf(task)
        if (rolesForPipeline(pipeline).length === 0) {
          say(`看板卡「${task.title}」标记为 ${pipeline} 直做，按普通卡运行，不展开团队`)
          return undefined
        }

        // First pass: take the run over, then raise the tree outside the
        // ledger's stale snapshot and hand the card back.
        queueMicrotask(() => {
          void raiseAndRestart({ host, task, context, say, getBoard, pipeline })
        })
        return { kind: 'external' }
      })
    },
  }
}

/**
 * Whether this card already went through the entry.
 *
 * Two independent signals, so neither a restart nor a second entry point can
 * double-expand: this extension's own payload marker (survives a Host restart,
 * written when the tree was raised), and the existence of a role subtask (which
 * also recognises a tree built by `devflow_team` in chat).
 */
function alreadyRaised(host, taskId) {
  try {
    const payload = host.integration?.read?.(taskId)
    if (payload?.[STARTED_MARK] === true) return true
  } catch {
    // an unreadable payload falls through to the structural check
  }
  try {
    const tasks = host.tasks?.list?.() ?? []
    return tasks.some(task => task.parentId === taskId && isTeamRoleCard(task))
  } catch {
    return false
  }
}

/**
 * Raise the four cards, then hand the root back to the board.
 *
 * Running the root again is deliberate: the second pass is the one the board
 * launches with `liangshen`, and the board's own dispatch preamble then names
 * the four subtasks. This extension opens no session and writes no execution
 * record — it only creates cards and re-asks the board to run the root.
 */
async function raiseAndRestart({ host, task, say, getBoard, pipeline = DEFAULT_PIPELINE }) {
  const requirement = [task.description, task.prompt]
    .filter(part => typeof part === 'string' && part.trim() !== '')
    .join('\n\n')
  const roles = rolesForPipeline(pipeline)
  try {
    const board = await resolveBoard(getBoard)
    if (!board) throw new Error('任务看板服务不可用，无法建子卡')

    const tasks = []
    createTeamSubtasks(board, {
      rootId: task.id,
      title: task.title,
      requirement,
      roles,
      tasks,
    })
    // The root prompt must describe the tree that actually exists. A card
    // created by hand carries no prompt at all, and one that did would still
    // name four stages — so it is rewritten here, before the restart, from the
    // same pipeline the cards came from.
    try {
      board.apply(randomUUID(), {
        kind: 'update',
        taskId: task.id,
        patch: {
          prompt: teamRootPrompt(requirement, teamSubtaskList(tasks), { pipeline, roles }),
        },
      })
    } catch (error) {
      // Not fatal: the board's dispatch preamble lists the subtasks anyway.
      say(`根卡 prompt 未更新（不影响派发）：${error?.message ?? error}`)
    }
    // Record the marker before the restart: a restart that fails still leaves a
    // tree behind, and the next press must not expand it a second time.
    host.integration?.write?.(task.id, {
      [STARTED_MARK]: true,
      pipeline,
      subtasks: tasks.map(item => item.taskId),
    })
    say(`看板卡「${task.title}」按 ${pipeline} ${TEAM_PIPELINES[pipeline].label} 展开为 ${tasks.length} 张子卡，重新交给看板启动根卡`)

    board.apply(randomUUID(), { kind: 'run', taskId: task.id })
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
