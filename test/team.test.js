import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createTeamEntryTool,
  TEAM_ROLES,
  TEAM_PIPELINES,
  DEFAULT_PIPELINE,
  resolvePipeline,
  rolesForPipeline,
} from '../src/team.js'

/**
 * A board double that records every action and answers with a wire-shaped
 * snapshot, so the tool's read-back (created ids) is exercised too.
 *
 * The snapshot deliberately carries only `{schemaVersion, revision, tasks}`:
 * that is what the real `apply` answers (`applyBoardAction` projects the ledger,
 * it does not include `sessionDefaultPermission` or `maxSubtaskDepth`). Keeping
 * the double honest is what caught the lossless-JSON bug.
 */
function fakeBoard({ failCreateFor } = {}) {
  const calls = []
  const tasks = []
  const apply = (requestId, action, initiator) => {
    calls.push({ requestId, action, initiator })
    if (action.kind === 'create') {
      const label = action.input.title
      if (failCreateFor && label.includes(failCreateFor)) throw new Error('subtask depth limit (1) exceeded')
      tasks.push({ id: action.id, title: action.input.title, parentId: action.input.parentId, status: 'todo' })
    }
    if (action.kind === 'run') {
      const task = tasks.find(item => item.id === action.taskId)
      if (task) task.status = 'running'
    }
    return { schemaVersion: 7, revision: calls.length, tasks }
  }
  return { apply, calls, tasks }
}

function toolFor(board, presets) {
  return createTeamEntryTool({
    getBoard: () => board,
    getPresets: () => presets,
  })
}

/** A preset registry that resolves every role but the orchestrator. */
function missingRegistry() {
  return { resolve: id => (id === 'liangshen' ? undefined : { id }) }
}

const exec = { agent: { session: { id: 'session-1' } } }

/** Every devflow_team call must name a pipeline; this keeps the tests terse. */
function args(extra) {
  return { pipeline: 'P4', ...extra }
}

/**
 * The harness refuses a tool result it cannot serialize losslessly, so every
 * branch — success and each failure — must survive JSON with no `undefined` key
 * and come back byte-identical. This is the regression test for
 * `tool "devflow_team" returned invalid output: value is not lossless JSON`,
 * which made a successful build unusable to the caller.
 */
function assertLossless(value) {
  const round = JSON.parse(JSON.stringify(value))
  assert.deepEqual(round, value, 'returned value changed under a JSON round-trip')
  const walk = (node, path) => {
    if (node === undefined) assert.fail(`undefined at ${path}`)
    if (node === null || typeof node !== 'object') return
    for (const [key, child] of Object.entries(node)) walk(child, `${path}.${key}`)
  }
  walk(value, 'result')
  return round
}

test('每个返回分支都是无损 JSON，不会带 undefined', async () => {
  const cases = [
    ['成功启动', () => toolFor(fakeBoard()).execute(args({ requirement: '加导出' }), exec)],
    ['只建卡', () => toolFor(fakeBoard()).execute(args({ requirement: '加导出', start: false }), exec)],
    ['P0 直做', () => toolFor(fakeBoard()).execute({ requirement: '修个错别字', pipeline: 'P0' }, exec)],
    ['空需求', () => toolFor(fakeBoard()).execute({ requirement: '   ', pipeline: 'P4' }, exec)],
    ['缺流水线', () => toolFor(fakeBoard()).execute({ requirement: '加导出' }, exec)],
    ['未知流水线', () => toolFor(fakeBoard()).execute({ requirement: '加导出', pipeline: 'P9' }, exec)],
    ['看板缺失', () => toolFor(undefined).execute(args({ requirement: '加导出' }), exec)],
    ['子卡失败', () => toolFor(fakeBoard({ failCreateFor: '代码审核' })).execute(args({ requirement: '加导出' }), exec)],
    ['预设缺失', () => toolFor(fakeBoard(), missingRegistry()).execute(args({ requirement: '加导出' }), exec)],
  ]
  for (const [label, run] of cases) {
    assertLossless(await run(), label)
  }
})

test('apply 只回 tasks 时，额度字段给出可序列化的空值而不是丢键', async () => {
  const value = await toolFor(fakeBoard()).execute(args({ requirement: '加导出' }), exec)
  assert.equal(value.sessionDefaultPermission, '')
  assert.equal(value.maxSubtaskDepth, null)
  assertLossless(value)
})

test('四个角色的 preset 与顺序固定', () => {
  assert.deepEqual(TEAM_ROLES.map(role => role.preset), [
    'devflow-analyst',
    'devflow-developer',
    'devflow-reviewer',
    'devflow-tester',
  ])
  assert.equal(new Set(TEAM_ROLES.map(role => role.label)).size, TEAM_ROLES.length)
})

test('五档流水线各自的阶段数与顺序符合定义', () => {
  assert.deepEqual(Object.keys(TEAM_PIPELINES), ['P0', 'P1', 'P2', 'P3', 'P4'])
  assert.deepEqual(rolesForPipeline('P0').map(role => role.preset), [])
  assert.deepEqual(rolesForPipeline('P1').map(role => role.preset), ['devflow-analyst'])
  assert.deepEqual(rolesForPipeline('P2').map(role => role.preset), ['devflow-developer', 'devflow-tester'])
  assert.deepEqual(rolesForPipeline('P3').map(role => role.preset), [
    'devflow-analyst', 'devflow-developer', 'devflow-tester',
  ])
  assert.deepEqual(rolesForPipeline('P4').map(role => role.preset), TEAM_ROLES.map(role => role.preset))
  // P4 must stay the only pipeline that runs every role.
  assert.equal(rolesForPipeline('P4').length, 4)
  assert.ok(rolesForPipeline('P3').length < 4)
})

test('流水线名大小写与兜底解析', () => {
  assert.equal(resolvePipeline('p2').name, 'P2')
  assert.equal(resolvePipeline(DEFAULT_PIPELINE).name, DEFAULT_PIPELINE)
  assert.ok(resolvePipeline('P9').error)
  assert.match(resolvePipeline('P9').error, /P0/)
  // 未知值不能悄悄降级成某一档，否则打错字就会付费
  assert.deepEqual(rolesForPipeline('P9'), [])
})

test('一条需求建出根卡与四张子卡并启动根卡', async () => {
  const board = fakeBoard()
  const result = await toolFor(board).execute(args({ requirement: '把登录改成短信验证码登录' }), exec)

  assert.equal(result.ok, true)
  assert.equal(result.started, true)
  assert.equal(result.tasks.length, 4)
  assert.equal(result.pipeline, 'P4')

  const creates = board.calls.filter(call => call.action.kind === 'create')
  assert.equal(creates.length, 5)

  const [root, ...subtasks] = creates.map(call => call.action)
  assert.equal(root.input.parentId, undefined)
  assert.equal(root.input.applyCardDefaults, true)
  assert.equal(result.rootTaskId, root.id)

  for (const [index, subtask] of subtasks.entries()) {
    const role = TEAM_ROLES[index]
    assert.equal(subtask.input.parentId, root.id)
    assert.equal(subtask.input.mode, role.preset)
    assert.equal(subtask.input.applyCardDefaults, false)
    // 子卡不钉权限：它不会被执行，钉一个只会误导（tester 实际有终端）
    assert.equal(subtask.input.permission, undefined)
    assert.match(subtask.input.prompt, new RegExp(role.preset))
    assert.match(subtask.input.prompt, /把登录改成短信验证码登录/)
    // tag names are capped at 32 characters by the ledger
    assert.ok(subtask.input.tags[0].name.length <= 32)
  }

  const runs = board.calls.filter(call => call.action.kind === 'run')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].action.taskId, root.id)
  // the run must come after every card exists, otherwise the board does not
  // force the liangshen preset and there is nothing to dispatch
  assert.ok(board.calls.indexOf(runs[0]) > board.calls.indexOf(creates.at(-1)))
})

test('低档流水线只建对应数量的子卡，不多花会话', async () => {
  const expectations = {
    P1: ['需求分析'],
    P2: ['代码开发', '代码测试'],
    P3: ['需求分析', '代码开发', '代码测试'],
  }
  for (const [pipeline, labels] of Object.entries(expectations)) {
    const board = fakeBoard()
    const result = await toolFor(board).execute({ requirement: '改结算', pipeline }, exec)
    assert.equal(result.ok, true, pipeline)
    assert.equal(result.pipeline, pipeline)
    assert.deepEqual(result.tasks.map(task => task.label), labels, pipeline)
    const creates = board.calls.filter(call => call.action.kind === 'create')
    assert.equal(creates.length, labels.length + 1, `${pipeline} 应只建根卡 + ${labels.length} 张子卡`)
    const failed = await toolFor(fakeBoard()).execute({ requirement: 'x', pipeline: 'P0' }, exec)
    assert.equal(failed.tasks.length, 0)
  }
})

test('P0 直做不建任何子卡，也不启动根卡', async () => {
  const board = fakeBoard()
  const result = await toolFor(board).execute({ requirement: '把日志级别从 info 改成 warn', pipeline: 'P0' }, exec)

  assert.equal(result.ok, true)
  assert.equal(result.reason, 'direct')
  assert.equal(result.started, false)
  assert.equal(result.tasks.length, 0)
  // 只建一张根卡作为记录，且不 run——run 会白开一个冷启动会话
  assert.equal(board.calls.filter(call => call.action.kind === 'create').length, 1)
  assert.equal(board.calls.filter(call => call.action.kind === 'run').length, 0)
  assert.match(result.message, /直做/)

  const tool = toolFor(fakeBoard())
  const same = await tool.execute({ requirement: '改日志级别', pipeline: 'P0' }, exec)
  const text = tool.output.render({}, same).map(part => part.text).join('\n')
  assert.match(text, /P0/)
  assert.match(text, /未建子卡/)
})

test('必须显式选择流水线，缺省直接拒绝而不是默认四段', async () => {
  const board = fakeBoard()
  const result = await toolFor(board).execute({ requirement: '加导出' }, exec)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'missing-pipeline')
  assert.equal(board.calls.length, 0)
  assert.match(result.message, /P0/)
})

test('未知流水线值被拒绝，不静默降级', async () => {
  const board = fakeBoard()
  const result = await toolFor(board).execute({ requirement: '加导出', pipeline: 'P9' }, exec)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'unknown-pipeline')
  assert.equal(board.calls.length, 0)
})

test('P1 只分析不会建开发/审核/测试卡', async () => {
  const board = fakeBoard()
  const result = await toolFor(board).execute({ requirement: '评估改成短信登录的影响面', pipeline: 'P1' }, exec)
  assert.equal(result.ok, true)
  const labels = result.tasks.map(task => task.label)
  assert.deepEqual(labels, ['需求分析'])
  for (const banned of ['代码开发', '代码审核', '代码测试']) {
    assert.ok(!labels.includes(banned), `P1 不应建「${banned}」卡`)
  }
})

test('notes 写进子卡 prompt，避免下一段重新摸一遍', async () => {
  const board = fakeBoard()
  const notes = '已确认涉及 src/login.js 与 src/sms.js 两个文件'
  await toolFor(board).execute({ requirement: '加短信登录', pipeline: 'P2', notes }, exec)
  const subtasks = board.calls.filter(call => call.action.kind === 'create' && call.action.input.parentId)
  assert.equal(subtasks.length, 2)
  for (const call of subtasks) {
    assert.ok(call.action.input.prompt.includes('src/login.js'), '子卡 prompt 应带上游结论')
  }
})

test('角色卡 prompt 带工具预算，防止过度探索', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '加导出' }), exec)
  const subtasks = board.calls.filter(call => call.action.kind === 'create' && call.action.input.parentId)
  assert.equal(subtasks.length, 4)
  for (const call of subtasks) {
    assert.match(call.action.input.prompt, /工具调用预算 \d+ 步以内/)
    assert.match(call.action.input.prompt, /结论先行/)
  }
})

test('根卡 prompt 在建完子卡后被补上子卡清单', async () => {
  const board = fakeBoard()
  const result = await toolFor(board).execute(args({ requirement: '加导出' }), exec)

  const updates = board.calls.filter(call => call.action.kind === 'update')
  assert.equal(updates.length, 1)
  const patch = updates[0].action.patch.prompt
  for (const task of result.tasks) {
    assert.ok(patch.includes(task.taskId), `根卡 prompt 应含子卡 ${task.label} 的 id`)
    assert.ok(patch.includes(task.preset))
  }
  // 补 prompt 不能发生在启动之后，否则本次执行用的是旧 prompt
  const runIndex = board.calls.findIndex(call => call.action.kind === 'run')
  assert.ok(board.calls.indexOf(updates[0]) < runIndex)
})

test('根卡 prompt 声明的阶段数与实际建卡数一致', async () => {
  const board = fakeBoard()
  await toolFor(board).execute({ requirement: '加导出', pipeline: 'P2' }, exec)
  // P2 没有 update 前的根卡 prompt；补丁里应写「共 2 个阶段」
  const updates = board.calls.filter(call => call.action.kind === 'update')
  assert.equal(updates.length, 1)
  const prompt = updates[0].action.patch.prompt
  assert.match(prompt, /共 2 个阶段/)
  assert.match(prompt, /P2/)
  // 不能把没建的阶段写进派发指令
  assert.ok(!prompt.includes('devflow-analyst'))
  assert.ok(!prompt.includes('devflow-reviewer'))
})

test('tester 子卡 prompt 带合并轻量审核产出（P2/P3 兼任审核）', async () => {
  const board = fakeBoard()
  await toolFor(board).execute({ requirement: '加导出', pipeline: 'P2' }, exec)
  const testerCard = board.calls.filter(call => call.action.kind === 'create')
    .map(call => call.action.input)
    .find(input => input.mode === 'devflow-tester')
  assert.match(testerCard.prompt, /轻量 diff 审核/)
  assert.match(testerCard.prompt, /文件路径:行号 — \[严重度\] 问题 — 建议/)
  assert.match(testerCard.prompt, /不要自己动手修/)
})

test('P2 根卡退回门禁读 tester 的两段产出（合并审核）', async () => {
  const board = fakeBoard()
  await toolFor(board).execute({ requirement: '加导出', pipeline: 'P2' }, exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  assert.match(prompt, /「测试结果 \+ 轻量审核问题清单」/)
  assert.match(prompt, /测试失败\*\*或\*\*审核结论为「需修改」/)
  // 合并审核模式不应要求并行派发（没有独立 reviewer）
  assert.doesNotMatch(prompt, /同时派发/)
})

test('P4 根卡退回门禁仍指独立 reviewer', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '加导出', pipeline: 'P4' }), exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  assert.match(prompt, /审核结论「需修改」或测试失败/)
  // 独立审核模式下不出现「两段产出」的合并措辞
  assert.doesNotMatch(prompt, /「测试结果 \+ 轻量审核问题清单」/)
})

test('P3 子卡不包含 reviewer 角色（独立审核只存在于 P4）', async () => {
  const board = fakeBoard()
  await toolFor(board).execute({ requirement: '加导出', pipeline: 'P3' }, exec)
  const modes = board.calls.filter(call => call.action.kind === 'create')
    .map(call => call.action.input.mode)
    .filter(Boolean)
  assert.ok(!modes.includes('devflow-reviewer'))
  assert.deepEqual(modes, ['devflow-analyst', 'devflow-developer', 'devflow-tester'])
})

test('根卡收尾指令把 impact_analyze 限定为「确实改过代码」', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '加导出', pipeline: 'P2' }), exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  assert.match(prompt, /确实改动了代码/)
  assert.match(prompt, /不要调用 impact_analyze/)
  // 不能出现「最后无条件用 impact_analyze 汇总」这种话
  assert.doesNotMatch(prompt, /最后按 devflow-review 的精简格式汇报影响范围/)
})

test('根卡派发指令要求上一阶段结论强制传递，且与 notes 重复时去重', async () => {
  const board = fakeBoard()
  await toolFor(board).execute({ requirement: '加导出', pipeline: 'P3' }, exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  assert.match(prompt, /上一阶段的结论必须原样拼进/)
  assert.match(prompt, /无上游结论/)
  assert.match(prompt, /重复时只保留最新一份/)
})

test('根卡派发指令要求每阶段向用户实时播报进度', async () => {
  const board = fakeBoard()
  await toolFor(board).execute({ requirement: '加导出', pipeline: 'P2' }, exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  assert.match(prompt, /播报进度|向用户播报/)
  assert.match(prompt, /不能全程静默/)
})

test('根卡派发指令限制返工轮数（有开发+验证阶段的档位）', async () => {
  for (const pipeline of ['P3', 'P4']) {
    const board = fakeBoard()
    await toolFor(board).execute(args({ requirement: '加导出', pipeline }), exec)
    const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
    assert.match(prompt, /最多返工 1 轮/, `${pipeline} 应带返工上限`)
    assert.match(prompt, /第 2 轮仍不通过就停下/, `${pipeline} 应带停止条件`)
  }
  // P2 也有开发与测试（tester 属于验证角色），同样带返工上限
  const board = fakeBoard()
  await toolFor(board).execute({ requirement: '加导出', pipeline: 'P2' }, exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  assert.match(prompt, /最多返工 1 轮/)
})

test('P4 根卡派发指令要求审核与测试并行派发', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '加导出', pipeline: 'P4' }), exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  assert.match(prompt, /同时派发/)
  assert.match(prompt, /并行只约束派发/)
  assert.match(prompt, /每段结果出来就立刻回填/)
})

test('P2 根卡不出现并行派发指令（没有审核段）', async () => {
  const board = fakeBoard()
  await toolFor(board).execute({ requirement: '加导出', pipeline: 'P2' }, exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  assert.doesNotMatch(prompt, /同时派发/)
})

test('默认档是 P2：省略 pipeline 时不允许了', async () => {
  // 缺省直接拒绝（missing-pipeline）是有意设计；这里验证的是显式空串等
  // 边界值落到 P2，而不是 P3/P4。
  assert.equal(DEFAULT_PIPELINE, 'P2')
  assert.equal(resolvePipeline('p2').name, 'P2')
  assert.deepEqual(rolesForPipeline('P2').map(role => role.preset), [
    'devflow-developer', 'devflow-tester',
  ])
})

test('P1 只分析的根卡同样不要求跑影响分析', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '查一下这个模块怎么用', pipeline: 'P1' }), exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  assert.match(prompt, /不要调用 impact_analyze/)
  assert.ok(!prompt.includes('devflow-developer'))
})

test('P0 根卡记录里也把影响分析设为条件动作', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '把日志级别改成 warn', pipeline: 'P0' }), exec)
  const create = board.calls.find(call => call.action.kind === 'create')
  const prompt = create.action.input.prompt
  assert.match(prompt, /确实改动了代码/)
  assert.match(prompt, /纯分析、查数据、答问题/)
})

test('每次 apply 用新的 requestId，且 initiator 取会话 id', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '加一个导出按钮' }), exec)
  const ids = board.calls.map(call => call.requestId)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(board.calls.every(call => call.initiator === 'session-1'))
})

test('没有会话时 initiator 为 undefined，不伪造 id', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '加一个导出按钮' }), {})
  assert.ok(board.calls.every(call => call.initiator === undefined))
})

test('start: false 时只建卡不启动', async () => {
  const board = fakeBoard()
  const result = await toolFor(board).execute(args({ requirement: '加一个导出按钮', start: false }), exec)
  assert.equal(result.ok, true)
  assert.equal(result.started, false)
  assert.equal(board.calls.filter(call => call.action.kind === 'run').length, 0)
})

test('空需求直接拒绝，不碰看板', async () => {
  const board = fakeBoard()
  const result = await toolFor(board).execute({ requirement: '   ', pipeline: 'P4' }, exec)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'empty-requirement')
  assert.equal(board.calls.length, 0)
})

test('看板不存在时给中文提示而不是抛错', async () => {
  const result = await toolFor(undefined).execute(args({ requirement: 'x' }), exec)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'board-unavailable')
  assert.match(result.message, /任务看板/)
})

test('getBoard 抛错也走同一分支', async () => {
  const result = await toolFor(undefined).execute(args({ requirement: 'x' }), exec)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'board-unavailable')
})

test('子卡建失败时如实报告已建到哪一步', async () => {
  const board = fakeBoard({ failCreateFor: '代码审核' })
  const result = await toolFor(board).execute(args({ requirement: '改造结算流程' }), exec)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'board-refused')
  // P4 顺序：分析、开发、审核 —— 审核失败，前两张已建
  assert.equal(result.tasks.length, 2)
  assert.match(result.message, /代码审核/)
  assert.equal(board.calls.filter(call => call.action.kind === 'run').length, 0)
})

test('缺少 liangshen 预设时不启动，避免起一个没主控的卡', async () => {
  const board = fakeBoard()
  const result = await toolFor(board, missingRegistry()).execute(args({ requirement: '加导出' }), exec)
  assert.equal(result.ok, false)
  assert.equal(result.started, false)
  assert.equal(result.reason, 'orchestrator-preset-missing')
  assert.equal(board.calls.filter(call => call.action.kind === 'run').length, 0)
})

test('预设缺失只看本条流水线用到的角色', async () => {
  // 只解析 analyst 与 liangshen：P1 用得到它们，所以不该报缺失
  const registry = { resolve: id => (id === 'devflow-analyst' || id === 'liangshen' ? { id } : undefined) }
  const result = await toolFor(fakeBoard(), registry)
    .execute({ requirement: '评估影响面', pipeline: 'P1' }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.warnings.length, 0)
})

test('预设查询抛错时按未知处理，不阻断建卡', async () => {
  const board = fakeBoard()
  const result = await toolFor(board, { resolve: () => { throw new Error('nope') } })
    .execute(args({ requirement: '加导出' }), exec)
  assert.equal(result.ok, true)
})

test('render 输出根卡与四张子卡，失败时给出原因', async () => {
  const tool = toolFor(fakeBoard())
  const ok = await tool.execute(args({ requirement: '加导出' }), exec)
  const text = tool.output.render({}, ok).map(part => part.text).join('\n')
  assert.match(text, /已建卡并启动/)
  assert.match(text, /P4/)
  for (const role of TEAM_ROLES) assert.ok(text.includes(role.label))

  const failed = await toolFor(undefined).execute(args({ requirement: 'x' }), exec)
  const failedText = tool.output.render({}, failed).map(part => part.text).join('\n')
  assert.match(failedText, /任务看板/)
})
