import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBoardEntryExtension, BOARD_EXTENSION_ID } from '../src/board-entry.js'
import { DEFAULT_PIPELINE, rolesForPipeline, teamRootTag } from '../src/team.js'

/**
 * A board double shaped like the real service: `apply` records actions and
 * answers the wire snapshot; `tasks.list` is what the extension reads back.
 */
function fakeBoard() {
  const calls = []
  const tasks = []
  const board = {
    calls,
    tasks,
    apply(requestId, action) {
      calls.push({ requestId, action })
      if (action.kind === 'create') {
        tasks.push({
          id: action.id,
          title: action.input.title,
          parentId: action.input.parentId,
          tags: action.input.tags,
          status: 'todo',
          executions: [],
        })
      }
      if (action.kind === 'run') {
        const task = tasks.find(item => item.id === action.taskId)
        if (task) task.status = 'running'
      }
      return { schemaVersion: 7, revision: calls.length, tasks }
    },
  }
  return board
}

/** A card as the board hands it to a launch handler. */
function rootCard(overrides = {}) {
  return {
    id: 'root-1',
    title: '给设置页加导出按钮',
    description: '把当前配置导出为 JSON',
    prompt: '按需求实现',
    tags: [{ name: teamRootTag }],
    status: 'todo',
    executions: [],
    ...overrides,
  }
}

/** Capture the handler the extension registers and expose the host face. */
function mount(board, { payloads = new Map(), listOverride } = {}) {
  let handler
  const written = []
  const host = {
    launch: {
      intercept(fn) {
        handler = fn
        return () => {}
      },
    },
    integration: {
      read: taskId => payloads.get(taskId),
      write: (taskId, payload) => {
        written.push({ taskId, payload })
        payloads.set(taskId, { ...(payloads.get(taskId) ?? {}), ...payload })
      },
    },
    tasks: {
      list: () => listOverride?.() ?? board.tasks,
      setStatus: (taskId, status) => {
        const task = board.tasks.find(item => item.id === taskId)
        if (task) task.status = status
      },
    },
  }
  const extension = createBoardEntryExtension({
    getBoard: () => board,
    log: () => {},
  })
  extension.start(host)
  return { handler, host, extension, written }
}

test('扩展 id 与 apiVersion 固定，重复注册同 id 由看板幂等', () => {
  const extension = createBoardEntryExtension({ getBoard: () => fakeBoard() })
  assert.equal(extension.id, BOARD_EXTENSION_ID)
  assert.equal(extension.apiVersion, 1)
})

test('普通卡（无 DevFlow 标签）完全不受影响', () => {
  const board = fakeBoard()
  const { handler } = mount(board)
  assert.equal(handler(rootCard({ tags: [{ name: '其他' }] }), { trigger: 'manual' }), undefined)
  assert.equal(handler(rootCard({ tags: undefined }), { trigger: 'manual' }), undefined)
})

test('带 DevFlow 标签且无子卡时，第一次拦下并接管本次启动', async () => {
  const board = fakeBoard()
  const { handler } = mount(board)
  const task = rootCard()
  board.tasks.push(task)

  const decision = handler(task, { trigger: 'manual' })
  assert.deepEqual(decision, { kind: 'external' })
  // the tree is raised off the gate call, so nothing is written synchronously
  assert.equal(board.calls.length, 0)
})

test('接管后按默认档建出子卡并把根卡交回看板启动', async () => {
  const board = fakeBoard()
  const { handler, written } = mount(board)
  const task = rootCard()
  board.tasks.push(task)

  handler(task, { trigger: 'manual' })
  await new Promise(resolve => setTimeout(resolve, 0))

  const creates = board.calls.filter(call => call.action.kind === 'create')
  // `DevFlow` 标签不带档位时走默认档（P3 标准：分析 → 开发 → 测试）
  assert.equal(creates.length, rolesForPipeline(DEFAULT_PIPELINE).length)
  assert.equal(creates.length, 3)
  assert.deepEqual(
    creates.map(call => call.action.input.mode),
    rolesForPipeline(DEFAULT_PIPELINE).map(role => role.preset),
  )
  assert.ok(creates.every(call => call.action.input.parentId === 'root-1'))
  // 审核卡在默认档里不该出现：那正是要砍掉的成本
  assert.ok(!creates.some(call => call.action.input.mode === 'devflow-reviewer'))

  // the restart is the whole point: it is what makes the board force liangshen
  const runs = board.calls.filter(call => call.action.kind === 'run')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].action.taskId, 'root-1')

  // and the marker lands before the restart, so a failed restart never re-expands
  assert.equal(written.length, 1)
  assert.equal(written[0].taskId, 'root-1')
  assert.equal(written[0].payload.started, true)
  assert.equal(written[0].payload.pipeline, DEFAULT_PIPELINE)
  assert.equal(written[0].payload.subtasks.length, creates.length)

  // create-then-run ordering is load-bearing
  const lastCreate = board.calls.map(call => call.action.kind).lastIndexOf('create')
  const runAt = board.calls.map(call => call.action.kind).indexOf('run')
  assert.ok(lastCreate < runAt)
})

test('卡片上的档位标签决定建几张子卡', async () => {
  const expectations = {
    P1: ['devflow-analyst'],
    P2: ['devflow-developer', 'devflow-tester'],
    P3: ['devflow-analyst', 'devflow-developer', 'devflow-tester'],
    P4: ['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester'],
  }
  for (const [pipeline, presets] of Object.entries(expectations)) {
    const board = fakeBoard()
    const { handler, written } = mount(board)
    const task = rootCard({ tags: [{ name: teamRootTag }, { name: pipeline.toLowerCase() }] })
    board.tasks.push(task)

    handler(task, { trigger: 'manual' })
    await new Promise(resolve => setTimeout(resolve, 0))

    const creates = board.calls.filter(call => call.action.kind === 'create')
    assert.deepEqual(creates.map(call => call.action.input.mode), presets, pipeline)
    assert.equal(written[0].payload.pipeline, pipeline)

    // 根卡 prompt 要跟实际建卡一致，不能还写着四阶段
    const update = board.calls.find(call => call.action.kind === 'update')
    assert.ok(update, `${pipeline} 应重写根卡 prompt`)
    assert.match(update.action.patch.prompt, new RegExp(`共 ${presets.length} 个阶段`))
    for (const absent of ['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester']) {
      if (presets.includes(absent)) continue
      assert.ok(!update.action.patch.prompt.includes(absent), `${pipeline} 的根卡不应提到 ${absent}`)
    }
  }
})

test('P0 标签不拦截，按普通卡交给看板跑', async () => {
  const board = fakeBoard()
  const { handler, written } = mount(board)
  const task = rootCard({ tags: [{ name: teamRootTag }, { name: 'P0' }] })
  board.tasks.push(task)

  assert.equal(handler(task, { trigger: 'manual' }), undefined)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(board.calls.length, 0)
  assert.equal(written.length, 0)
})

test('已有角色子卡时不再展开，交给看板自己跑（由看板强制 liangshen）', () => {
  const board = fakeBoard()
  const { handler } = mount(board)
  const task = rootCard()
  board.tasks.push(task, {
    id: 'child-1',
    parentId: 'root-1',
    title: '需求分析 · x',
    tags: [{ name: '需求分析' }],
    executions: [],
  })

  assert.equal(handler(task, { trigger: 'manual' }), undefined)
})

test('已记录 started 标记时不再展开（Host 重启后依然幂等）', () => {
  const board = fakeBoard()
  const payloads = new Map([['root-1', { started: true }]])
  const { handler } = mount(board, { payloads })
  const task = rootCard()
  board.tasks.push(task)

  assert.equal(handler(task, { trigger: 'manual' }), undefined)
})

test('聊天建出的树也能被识别，避免重复展开', () => {
  const board = fakeBoard()
  const { handler } = mount(board)
  const task = rootCard()
  // a tree devflow_team built in chat: role tags, no marker payload
  board.tasks.push(task, {
    id: 'child-chat',
    parentId: 'root-1',
    title: '代码开发 · x',
    tags: [{ name: '代码开发' }],
    executions: [],
  })

  assert.equal(handler(task, { trigger: 'manual' }), undefined)
})

test('建卡失败时把卡标成 failed，而不是停在 running', async () => {
  const board = fakeBoard()
  const exploded = {
    ...board,
    apply(requestId, action) {
      if (action.kind === 'create') throw new Error('subtask depth limit (1) exceeded')
      return board.apply(requestId, action)
    },
  }
  const task = rootCard()
  board.tasks.push(task)

  let handler
  const extension = createBoardEntryExtension({ getBoard: () => exploded, log: () => {} })
  extension.start({
    launch: { intercept: fn => { handler = fn } },
    integration: { read: () => undefined, write: () => {} },
    tasks: {
      list: () => board.tasks,
      setStatus: (taskId, status) => {
        const target = board.tasks.find(item => item.id === taskId)
        if (target) target.status = status
      },
    },
  })

  handler(task, { trigger: 'manual' })
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(board.tasks.find(item => item.id === 'root-1').status, 'failed')
  assert.equal(board.calls.filter(call => call.action.kind === 'run').length, 0)
})

test('看板没有 launch 面时安全降级，不抛错', () => {
  const extension = createBoardEntryExtension({ getBoard: () => fakeBoard(), log: () => {} })
  assert.doesNotThrow(() => extension.start({}))
  assert.doesNotThrow(() => extension.start({ launch: {} }))
})
