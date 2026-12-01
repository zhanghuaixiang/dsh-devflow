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
 * Payload key marking a card as mid-expansion.
 *
 * The gate returns `{kind:'external'}` and the raise happens in a microtask;
 * between those two moments a second Run press re-enters this interceptor. The
 * `started` marker is only written after the tree exists, so the structural
 * check (role subtasks) also still sees nothing — both signals are blind in
 * exactly that window. This in-flight marker closes it: it is written
 * synchronously inside the gate, before the gate returns, and a second pass
 * that sees it bows out instead of raising a second forest. Cleared when the
 * raise settles, whichever way it went.
 */
const RAISING_MARK = 'raising'

/**
 * Pipeline tags a person can put on the root card, e.g. `P1`.
 *
 * The board entry cannot judge scope: it fires on the Run press, before any
 * model has read the requirement. So the person declares the depth with a tag,
 * and the tree matches it. The `DevFlow` tag alone means `DEFAULT_PIPELINE`
 * (P2: develop + test, the cheap end-to-end loop).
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

  // Startup probe (batch 4): the raise depends on cards created inside the gate
  // surviving the board's stale-snapshot rebuild. That is an implicit Host
  // contract; this flag turns a violated contract into a visible degradation —
  // after one failed probe the interceptor stands down for the process lifetime
  // and the board entry falls back to `devflow_team` in chat, instead of every
  // Run press building a tree that silently vanishes.
  let probeFailed = false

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
        // The probe already proved cards built inside the gate do not survive
        // this Host: stand down rather than repeat a doomed raise on every Run.
        if (probeFailed) {
          say(`看板卡「${task.title}」不展开团队：建卡探针已判定本宿主不保留 gate 内建的卡，请改用会话内 devflow_team`)
          return undefined
        }
        if (alreadyRaised(host, task.id)) return undefined

        // P0 means "no stage cards". Intercepting would park the card in
        // `running` with nothing to dispatch and no session, so the card is left
        // to the board and runs as an ordinary card.
        const pipeline = pipelineOf(task)
        if (rolesForPipeline(pipeline).length === 0) {
          say(`看板卡「${task.title}」标记为 ${pipeline} 直做，按普通卡运行，不展开团队`)
          return undefined
        }

        // Race guard (batch 4): a second Run press while the first raise is
        // still in flight would double-build. Mark synchronously, before the
        // gate returns, so the window between `{kind:'external'}` and the
        // microtask is covered.
        try {
          const payload = host.integration?.read?.(task.id)
          if (payload?.[RAISING_MARK] === true) {
            say(`看板卡「${task.title}」正在展开团队，忽略重复触发`)
            return undefined
          }
          host.integration?.write?.(task.id, { [RAISING_MARK]: true })
        } catch {
          // an unreadable payload must not block the raise; the started marker
          // and the structural check remain as backstops
        }

        // First pass: take the run over, then raise the tree outside the
        // ledger's stale snapshot and hand the card back.
        queueMicrotask(() => {
          void raiseAndRestart({ host, task, context, say, getBoard, pipeline, onProbeFailure: () => { probeFailed = true } })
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
 * Marker that splits a card's requirement from its upstream notes.
 *
 * The board entry has no `notes` parameter — its only inputs are the fields a
 * person typed onto the card — but a person (or a chat-built tree being
 * recreated) may still want to hand the team prior conclusions, e.g. a fresh
 * impact_analyze run. By convention the card's text may carry the notes after
 * this marker; everything before it is the requirement, everything after is
 * passed to every subcard as `notes`, and the root prompt carries the same
 * split. Without the marker the whole text is the requirement, so existing
 * cards keep working unchanged.
 */
const NOTES_SEPARATOR = '--- DevFlow notes ---'

/**
 * Split a card's requirement+notes text at the marker.
 *
 * Both parts are trimmed; a text without the marker yields the whole text as
 * the requirement and no notes.
 */
function splitNotes(text) {
  const raw = String(text ?? '')
  const at = raw.indexOf(NOTES_SEPARATOR)
  if (at < 0) return { requirement: raw.trim(), notes: '' }
  return { requirement: raw.slice(0, at).trim(), notes: raw.slice(at + NOTES_SEPARATOR.length).trim() }
}

/**
 * Raise the role cards, then hand the root back to the board.
 *
 * Running the root again is deliberate: the second pass is the one the board
 * launches with `liangshen`, and the board's own dispatch preamble then names
 * the subtasks. This extension opens no session and writes no execution
 * record — it only creates cards and re-asks the board to run the root.
 */
async function raiseAndRestart({ host, task, say, getBoard, pipeline = DEFAULT_PIPELINE, onProbeFailure } = {}) {
  // The card's description+prompt is the requirement; a `--- DevFlow notes ---`
  // marker inside it splits off upstream conclusions that go onto every subcard.
  const { requirement, notes } = splitNotes([task.description, task.prompt]
    .filter(part => typeof part === 'string' && part.trim() !== '')
    .join('\n\n'))
  const roles = rolesForPipeline(pipeline)
  // Startup probe (batch 4): the whole mechanism rests on cards created inside
  // the gate surviving the board's stale-snapshot rebuild. Verify that once,
  // on the first raise: if the board's live list does not contain a card this
  // raise just confirmed, the Host drops them and every future raise would
  // silently vanish — disable the interceptor instead.
  const probe = () => {
    try {
      const live = host.tasks?.list?.() ?? []
      const fresh = tasks.filter(item => item.reused !== true).map(item => item.taskId)
      if (fresh.length > 0 && !fresh.some(id => live.some(item => item?.id === id))) {
        throw new Error('本次展开新建的子卡全部消失（宿主启动快照不含 gate 内建的卡）')
      }
    } catch (error) {
      say(`启动探针失败，禁用看板一键展开（不影响会话内 devflow_team）：${error?.message ?? error}`)
      try {
        onProbeFailure?.()
      } catch {
        // the callback must never break the failure path
      }
      return false
    }
    return true
  }
  // Every exit path clears the in-flight marker, so a failed raise can be
  // retried with a fresh Run press instead of being locked out forever.
  const clearRaising = () => {
    try {
      host.integration?.write?.(task.id, { [RAISING_MARK]: false })
    } catch {
      // payload trouble never changes the outcome
    }
  }
  // Created-or-reused cards, appended by createTeamSubtasks as it goes. Declared
  // outside the try so the partial-failure cleanup can see which cards were
  // freshly created before the refusing stage.
  const tasks = []
  let board
  try {
    board = await resolveBoard(getBoard)
    if (!board) throw new Error('任务看板服务不可用，无法建子卡')

    // Idempotent raise: cards from an earlier partial attempt are reused, so a
    // retry continues the tree instead of duplicating it.
    let existingChildren = []
    try {
      existingChildren = (host.tasks?.list?.() ?? []).filter(item => item?.parentId === task.id)
    } catch {
      // a listing failure falls through to the fresh-build path
    }
    createTeamSubtasks(board, {
      rootId: task.id,
      title: task.title,
      roles,
      notes,
      pipeline,
      tasks,
      existingTasks: existingChildren,
    })
    // Probe right after the raise, before anything depends on the tree: the
    // cards were confirmed by `apply`, so if they are not in the live list the
    // Host threw them away and the interceptor must stand down.
    if (!probe()) {
      clearRaising()
      // The tree is invisible to the Host's run gate — a root left `todo` would
      // look like pending work while nothing can ever dispatch it. Failed is
      // the honest column, and the freshly built cards are cleaned up: the
      // ledger may still hold them even though the gate cannot see them.
      try {
        host.tasks?.setStatus?.(task.id, 'failed')
      } catch {
        // a refused status must not mask the probe verdict
      }
      for (const item of tasks.filter(entry => entry.taskId && entry.reused !== true)) {
        try {
          board.apply(randomUUID(), { kind: 'delete', taskId: item.taskId })
        } catch {
          // best-effort: a refusal leaves one card behind
        }
      }
      return
    }
    // The root prompt must describe the tree that actually exists. A card
    // created by hand carries no prompt at all, and one that did would still
    // name four stages — so it is rewritten here, before the restart, from the
    // same pipeline the cards came from. The notes ride along so the root's
    // dispatch prompt can carry them too.
    try {
      board.apply(randomUUID(), {
        kind: 'update',
        taskId: task.id,
        patch: {
          prompt: teamRootPrompt(requirement, teamSubtaskList(tasks), { pipeline, roles, notes }),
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
      [RAISING_MARK]: false,
      pipeline,
      subtasks: tasks.map(item => item.taskId),
    })
    say(`看板卡「${task.title}」按 ${pipeline} ${TEAM_PIPELINES[pipeline].label} 展开为 ${tasks.length} 张子卡，重新交给看板启动根卡`)

    board.apply(randomUUID(), { kind: 'run', taskId: task.id })
  } catch (error) {
    clearRaising()
    // The card was parked in `running` with no execution. Mark it failed so it
    // does not sit there looking like work in progress.
    say(`看板卡「${task.title}」展开失败：${error?.message ?? error}`)
    try {
      host.tasks?.setStatus?.(task.id, 'failed')
    } catch {
      // a refused status must not mask the real error
    }
    // Partial-failure cleanup: cards created before the refusing stage would
    // otherwise dangle under a failed root. Only genuinely fresh cards are
    // removed — reused ones (idempotent raise) belong to an earlier attempt
    // the person may want to keep. The board's delete refuses while a card is
    // referenced or running, so each delete is best-effort.
    const created = tasks.filter(item => item?.taskId && item.reused !== true)
    for (const item of created) {
      try {
        board?.apply?.(randomUUID(), { kind: 'delete', taskId: item.taskId })
      } catch {
        // keep deleting the rest; a refusal leaves one card behind, which the
        // idempotent raise will reuse on the next attempt
      }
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
