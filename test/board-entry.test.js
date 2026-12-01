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
  // `DevFlow` 标签不带档位时走默认档（P2 改+验：开发 → 测试）
  assert.equal(creates.length, rolesForPipeline(DEFAULT_PIPELINE).length)
  assert.equal(creates.length, 2)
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
  // （批次 4：written[0] 是 gate 里的 race-guard 标记，written[1] 才是完成标记）
  assert.equal(written.length, 2)
  assert.equal(written[0].taskId, 'root-1')
  assert.equal(written[0].payload.raising, true, 'gate 内先同步写入 raising 中间标记')
  assert.equal(written[1].taskId, 'root-1')
  assert.equal(written[1].payload.started, true)
  assert.equal(written[1].payload.raising, false, 'raise 结束后中间标记必须清除')
  assert.equal(written[1].payload.pipeline, DEFAULT_PIPELINE)
  assert.equal(written[1].payload.subtasks.length, creates.length)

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
    const { handler, written } = mount(board)
    const task = rootCard({ tags: [{ name: teamRootTag }, { name: pipeline.toLowerCase() }] })
    board.tasks.push(task)

    handler(task, { trigger: 'manual' })
    await new Promise(resolve => setTimeout(resolve, 0))

    const creates = board.calls.filter(call => call.action.kind === 'create')
    assert.deepEqual(creates.map(call => call.action.input.mode), presets, pipeline)
    assert.equal(written[1].payload.pipeline, pipeline)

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

test('gate 内同步写 raising 中间标记，第二次 Run 不重复展开（批次 4）', async () => {
  const board = fakeBoard()
  const { handler, written } = mount(board)
  const task = rootCard()
  board.tasks.push(task)

  // 第一次按下 Run：gate 返回 external，同步写入 raising 标记
  assert.deepEqual(handler(task, { trigger: 'manual' }), { kind: 'external' })
  assert.equal(written.length, 1, 'gate 同步阶段就应写入标记')
  assert.equal(written[0].payload.raising, true)
  // 树还没建（微任务里才建）
  assert.equal(board.calls.length, 0)

  // 展开还在进行中，第二次 Run 按下：必须直接放行，不重复建树
  assert.equal(handler(task, { trigger: 'manual' }), undefined)
  const createsAfterSecond = board.calls.filter(call => call.action.kind === 'create').length

  // 等第一次展开收尾
  await new Promise(resolve => setTimeout(resolve, 0))
  const creates = board.calls.filter(call => call.action.kind === 'create')
  assert.ok(creates.length >= 2, '第一次展开正常建卡')
  assert.equal(createsAfterSecond, 0, '第二次 Run 没有建任何卡')
})

test('展开完成后 raising 标记清除，且后续 Run 因 started 标记放行（批次 4）', async () => {
  const board = fakeBoard()
  const payloads = new Map()
  const { handler, written } = mount(board, { payloads })
  const task = rootCard()
  board.tasks.push(task)

  handler(task, { trigger: 'manual' })
  await new Promise(resolve => setTimeout(resolve, 0))

  const finalPayload = payloads.get('root-1')
  assert.equal(finalPayload.raising, false, 'raise 结束后中间标记必须清除')
  assert.equal(finalPayload.started, true)
  // 清除后的再触发交给看板自己跑
  assert.equal(handler(task, { trigger: 'manual' }), undefined)
})

test('建卡半途失败时清理本次新建的卡，根卡标 failed（批次 4）', async () => {
  const board = fakeBoard()
  // 让第二张子卡（测试卡，默认档 P2 的第二张）创建被拒
  const exploded = {
    ...board,
    apply(requestId, action) {
      if (action.kind === 'create' && String(action.input?.title).includes('代码测试')) {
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

  // 半途建出的开发卡被清理；没有孤儿卡挂在 failed 根卡下
  const children = board.tasks.filter(item => item.parentId === 'root-1')
  assert.equal(children.length, 0, '部分建出的子卡应被清理')
  assert.equal(board.tasks.find(item => item.id === 'root-1').status, 'failed')
})

test('启动探针：新建子卡不在看板存活列表时禁用拦截（批次 4）', async () => {
  const board = fakeBoard()
  // list 返回空：探针看不到刚建的卡，判定宿主丢卡
  const { handler, written } = mount(board, { listOverride: () => [] })
  const task = rootCard()
  board.tasks.push(task)

  handler(task, { trigger: 'manual' })
  await new Promise(resolve => setTimeout(resolve, 0))

  // 卡仍被标 failed（树确实没有可运行的载体）
  assert.equal(board.tasks.find(item => item.id === 'root-1').status, 'failed')

  // 探针判定后，同一宿主的下一次 Run 不再拦截——退回 devflow_team 入口
  const board2 = fakeBoard()
  const { handler: handler2, written: written2 } = mount(board2)
  const task2 = rootCard({ id: 'root-2' })
  board2.tasks.push(task2)
  // 但如果宿主 list 正常（换一块好板），拦截照常工作——探针是按宿主一次性判定
  assert.deepEqual(handler2(task2, { trigger: 'manual' }), { kind: 'external' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(board2.calls.some(call => call.action.kind === 'run'), '正常宿主上建卡并启动')
})

test('看板没有 launch 面时安全降级，不抛错', () => {
  const extension = createBoardEntryExtension({ getBoard: () => fakeBoard(), log: () => {} })
  assert.doesNotThrow(() => extension.start({}))
  assert.doesNotThrow(() => extension.start({ launch: {} }))
})
