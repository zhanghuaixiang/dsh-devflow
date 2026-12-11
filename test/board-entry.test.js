import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBoardEntryExtension, BOARD_EXTENSION_ID } from '../src/board-entry.js'
import { createTeamEntryTool, rolesForPipeline, teamRootTag } from '../src/team.js'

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
          ...action.input,
          status: 'todo',
          executions: [],
        })
      }
      if (action.kind === 'run') {
        const task = tasks.find(item => item.id === action.taskId)
        if (task) task.status = 'running'
      }
      if (action.kind === 'update') {
        Object.assign(tasks.find(item => item.id === action.taskId), action.patch)
      }
      if (action.kind === 'delete') {
        // 部分失败清理会退卡；替身必须同样处理，否则孤儿卡会留下
        const index = tasks.findIndex(item => item.id === action.taskId)
        if (index >= 0) tasks.splice(index, 1)
      }
      return { schemaVersion: 7, revision: calls.length, tasks }
    },
  }
  return board
}

/** A card as the board hands it to a launch handler. Board cards carry an
 * explicit pipeline tag: there is no default scope, so an untagged DevFlow card
 * is refused rather than expanded into P2. */
function rootCard(overrides = {}) {
  return {
    id: 'root-1',
    title: '给设置页加导出按钮',
    description: '把当前配置导出为 JSON',
    prompt: '按需求实现',
    tags: [{ name: teamRootTag }, { name: 'P2' }],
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

test('DevFlow 卡没有档位标签时拒绝展开，不再默认 P2', async () => {
  const board = fakeBoard()
  const logs = []
  const extension = createBoardEntryExtension({ getBoard: () => board, log: msg => logs.push(msg) })
  let handler
  extension.start({
    launch: { intercept: fn => { handler = fn } },
    integration: { read: () => undefined, write: () => {} },
    tasks: { list: () => board.tasks, setStatus: () => {} },
  })
  const task = rootCard({ tags: [{ name: teamRootTag }] })
  board.tasks.push(task)

  assert.equal(handler(task, { trigger: 'manual' }), undefined)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(board.calls.length, 0, '未选档不应建任何卡')
  assert.ok(logs.some(msg => /没有 P0-P4 档位标签/.test(msg)), '应提示主控显式选档')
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

test('带显式档位标签的卡按该档建子卡并把根卡交回看板启动', async () => {
  const board = fakeBoard()
  const { handler, written } = mount(board)
  const task = rootCard()
  board.tasks.push(task)

  handler(task, { trigger: 'manual' })
  await new Promise(resolve => setTimeout(resolve, 0))

  const creates = board.calls.filter(call => call.action.kind === 'create')
  // P2 标签显式选择改+验：开发 → 测试
  assert.equal(creates.length, rolesForPipeline('P2').length)
  assert.equal(creates.length, 2)
  assert.deepEqual(
    creates.map(call => call.action.input.mode),
    rolesForPipeline('P2').map(role => role.preset),
  )
  assert.ok(creates.every(call => call.action.input.parentId === 'root-1'))
  assert.ok(!creates.some(call => call.action.input.mode === 'devflow-reviewer'))

  // the restart is the whole point: it is what makes the board force liangshen
  const runs = board.calls.filter(call => call.action.kind === 'run')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].action.taskId, 'root-1')

  assert.equal(written.length, 0, '锁不写入宿主快照')

  // create-then-run ordering is load-bearing
  const lastCreate = board.calls.map(call => call.action.kind).lastIndexOf('create')
  const runAt = board.calls.map(call => call.action.kind).indexOf('run')
  assert.ok(lastCreate < runAt)
})

test('卡片描述里的 notes 标记把上游结论带进每张子卡（B10）', async () => {
  const board = fakeBoard()
  const { handler } = mount(board)
  const task = rootCard({
    description: '把当前配置导出为 JSON\n\n--- DevFlow notes ---\n已确认涉及 src/config.js 与 src/report.js，格式沿用现有导出函数',
  })
  board.tasks.push(task)

  handler(task, { trigger: 'manual' })
  await new Promise(resolve => setTimeout(resolve, 0))

  const creates = board.calls.filter(call => call.action.kind === 'create')
  assert.equal(creates.length, 2)
  for (const call of creates) {
    // 子卡 prompt 的「上一阶段的结论」段带上了标记后的 notes
    assert.ok(call.action.input.prompt.includes('src/config.js'), '子卡应带 notes 结论')
    // 需求原文仍在根卡，但不进子卡（批次 3）
    assert.ok(!call.action.input.prompt.includes('把当前配置导出为 JSON'), '子卡不应带需求原文')
  }

  // 根卡 prompt 保留需求原文与 notes
  const update = board.calls.find(call => call.action.kind === 'update')
  assert.ok(update)
  assert.ok(update.action.patch.prompt.includes('把当前配置导出为 JSON'))
  assert.ok(update.action.patch.prompt.includes('src/config.js'))
})

test('没有 notes 标记时整段文本都算需求，行为与旧版一致', async () => {
  const board = fakeBoard()
  const { handler } = mount(board)
  const task = rootCard()
  board.tasks.push(task)

  handler(task, { trigger: 'manual' })
  await new Promise(resolve => setTimeout(resolve, 0))

  const creates = board.calls.filter(call => call.action.kind === 'create')
  assert.equal(creates.length, 2)
  for (const call of creates) {
    assert.ok(!call.action.input.prompt.includes('上一阶段的结论'), '无 notes 时子卡不带结论段')
  }
  const update = board.calls.find(call => call.action.kind === 'update')
  assert.ok(update)
  assert.ok(update.action.patch.prompt.includes('把当前配置导出为 JSON'))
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
    const { handler } = mount(board)
    const task = rootCard({ tags: [{ name: teamRootTag }, { name: pipeline.toLowerCase() }] })
    board.tasks.push(task)

    handler(task, { trigger: 'manual' })
    await new Promise(resolve => setTimeout(resolve, 0))

    const creates = board.calls.filter(call => call.action.kind === 'create')
    assert.deepEqual(creates.map(call => call.action.input.mode), presets, pipeline)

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

test('已有开发卡时只补缺失的测试卡', async () => {
  const board = fakeBoard()
  const { handler } = mount(board)
  const task = rootCard()
  board.tasks.push(task, {
    id: 'child-1',
    parentId: 'root-1',
    title: '代码开发 · x',
    mode: 'devflow-developer',
    tags: [{ name: '代码开发' }],
    executions: [],
  })

  assert.deepEqual(handler(task, { trigger: 'manual' }), { kind: 'external' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(board.tasks.filter(item => item.parentId === task.id).map(item => item.mode), [
    'devflow-developer', 'devflow-tester',
  ])
  assert.equal(board.calls.filter(call => call.action.kind === 'run').length, 1)
})

test('旧 started 标记不能阻止缺卡恢复', async () => {
  const board = fakeBoard()
  const payloads = new Map([['root-1', { started: true }]])
  const { handler } = mount(board, { payloads })
  const task = rootCard()
  board.tasks.push(task)

  assert.deepEqual(handler(task, { trigger: 'manual' }), { kind: 'external' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(board.tasks.filter(item => item.parentId === task.id).length, 2)
})

test('聊天建出的完整树直接运行，P0 记录不展开', async () => {
  const board = fakeBoard()
  const { handler } = mount(board)
  const tool = createTeamEntryTool({ getBoard: () => board })
  for (const pipeline of ['P0', 'P1', 'P2', 'P3', 'P4']) {
    const result = await tool.execute({ requirement: 'x', pipeline, start: false })
    const task = board.tasks.find(item => item.id === result.rootTaskId)
    assert.equal(handler(task, { trigger: 'manual' }), undefined, pipeline)
  }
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

test('根卡被旧快照覆盖时，两次 Run 只启动一次', async () => {
  const board = fakeBoard()
  const { handler, written } = mount(board)
  const task = rootCard()
  board.tasks.push(task)

  assert.deepEqual(handler(task, { trigger: 'manual' }), { kind: 'external' })
  const stale = { ...task, status: 'running' }
  board.tasks[0] = stale
  assert.equal(board.calls.length, 0)
  assert.deepEqual(handler(stale, { trigger: 'manual' }), { kind: 'external' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(written.length, 0)
  assert.equal(board.calls.filter(call => call.action.kind === 'create').length, 2)
  assert.equal(board.calls.filter(call => call.action.kind === 'run').length, 1)
})

test('启动失败后保留子卡，后续 Run 可直接启动原树', async () => {
  const board = fakeBoard()
  const apply = board.apply
  board.apply = (requestId, action) => {
    if (action.kind === 'run') throw new Error('refused')
    return apply(requestId, action)
  }
  const { handler } = mount(board)
  const task = rootCard()
  board.tasks.push(task)

  handler(task, { trigger: 'manual' })
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(task.status, 'failed')
  assert.equal(board.tasks.filter(item => item.parentId === task.id).length, 2)
  assert.equal(handler(task, { trigger: 'manual' }), undefined)
})

test('建卡半途失败时保留已有阶段，重新运行可以续建', async () => {
  const board = fakeBoard()
  // 让第二张子卡（P2 的测试卡）创建被拒
  let refused = true
  const exploded = {
    ...board,
    apply(requestId, action) {
      if (refused && action.kind === 'create' && action.input.mode === 'devflow-tester') {
        throw new Error('refused stage 2')
      }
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

  const children = board.tasks.filter(item => item.parentId === 'root-1')
  assert.equal(children.length, 1)
  assert.equal(board.tasks.find(item => item.id === 'root-1').status, 'failed')
  refused = false
  assert.deepEqual(handler(task, { trigger: 'manual' }), { kind: 'external' })
  await new Promise(resolve => setTimeout(resolve, 0))
  const completed = board.tasks.filter(item => item.parentId === task.id)
  assert.deepEqual(completed.map(item => item.mode), ['devflow-developer', 'devflow-tester'])
  assert.equal(completed[0].id, children[0].id)
})

test('看板只保留部分子卡时不启动，恢复后可重试', async () => {
  const board = fakeBoard()
  // list 返回空：探针看不到刚建的卡，判定宿主丢卡
  let lost = true
  const { handler } = mount(board, { listOverride: () => board.tasks.filter(task => !lost || task.mode !== 'devflow-tester') })
  const task = rootCard()
  board.tasks.push(task)

  handler(task, { trigger: 'manual' })
  await new Promise(resolve => setTimeout(resolve, 0))

  // 卡仍被标 failed（树确实没有可运行的载体）
  assert.equal(board.tasks.find(item => item.id === 'root-1').status, 'failed')

  assert.equal(board.calls.filter(call => call.action.kind === 'run').length, 0)
  lost = false
  assert.deepEqual(handler(task, { trigger: 'manual' }), { kind: 'external' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(board.calls.filter(call => call.action.kind === 'run').length, 1)
  assert.equal(board.calls.filter(call => call.action.kind === 'create').length, 2)
})

test('看板没有 launch 面时安全降级，不抛错', () => {
  const extension = createBoardEntryExtension({ getBoard: () => fakeBoard(), log: () => {} })
  assert.doesNotThrow(() => extension.start({}))
  assert.doesNotThrow(() => extension.start({ launch: {} }))
})
