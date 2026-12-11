import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalBoardLedger } from '../src/local-board.js'
import {
  createTeamEntryTool,
  createTeamSubtasks,
  TEAM_ROLES,
  TEAM_PIPELINES,
  resolvePipeline,
  rolesForPipeline,
  teamRootPrompt,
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
  const board = {
    calls,
    tasks,
    failCreateFor,
    snapshot: () => ({ tasks }),
    apply(requestId, action, initiator) {
      calls.push({ requestId, action, initiator })
      if (action.kind === 'create') {
        const label = action.input.title
        if (board.failCreateFor && label.includes(board.failCreateFor)) throw new Error('subtask depth limit (1) exceeded')
        tasks.push({ id: action.id, ...action.input, status: 'todo', executions: [] })
      }
      if (action.kind === 'run') {
        const task = tasks.find(item => item.id === action.taskId)
        if (task) task.status = 'running'
      }
      if (action.kind === 'update') {
        // the real ledger applies patches to the card; the double must too, or
        // a `status: 'failed'` write would silently vanish from the double
        const task = tasks.find(item => item.id === action.taskId)
        if (task) Object.assign(task, action.patch)
      }
      return { schemaVersion: 7, revision: calls.length, tasks }
    },
  }
  return board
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

let exec
const tmpRoot = mkdtempSync(join(tmpdir(), 'devflow-team-degraded-'))
beforeEach(() => {
  exec = { agent: { session: { id: 'session-1' } } }
})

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
    ['当前会话协作', () => toolFor(fakeBoard()).execute(args({ requirement: '加导出' }), { agent: { session: { id: 'session-1' } } })],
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

test('流水线名大小写解析，空值/未知值都报错（没有默认档）', () => {
  assert.equal(resolvePipeline('p2').name, 'P2')
  assert.ok(resolvePipeline('').error, '空档位不再兜底成 P2')
  assert.ok(resolvePipeline('P9').error)
  assert.match(resolvePipeline('P9').error, /P0/)
  // 未知值不能悄悄降级成某一档，否则打错字就会付费
  assert.deepEqual(rolesForPipeline('P9'), [])
})

test('一条需求建出根卡与四张子卡，由当前会话接管而不启动根卡会话', async () => {
  const board = fakeBoard()
  const result = await toolFor(board).execute(args({ requirement: '把登录改成短信验证码登录' }), exec)

  assert.equal(result.ok, true)
  assert.equal(result.started, false)
  assert.equal(result.executionMode, 'current-session')
  assert.equal(result.reason, 'current-session')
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
    // 需求原文不再写进子卡（批次 3）：主控派发时才带，否则同一份原文每张卡复制一遍
    assert.ok(!subtask.input.prompt.includes('把登录改成短信验证码登录'), '子卡不应携带需求原文')
    // tag names are capped at 32 characters by the ledger
    assert.ok(subtask.input.tags[0].name.length <= 32)
  }

  const runs = board.calls.filter(call => call.action.kind === 'run')
  assert.equal(runs.length, 0)
  assert.equal(board.tasks[0].status, 'running')
  assert.equal(board.tasks[0].executions.length, 0)
  assert.match(result.dispatchPrompt, /devflow_subagent/)
  assert.match(result.dispatchPrompt, /回填根卡/)
})

test('低档流水线只建对应数量的子卡，不多花会话', async () => {
  const expectations = {
    P1: ['需求分析'],
    P2: ['代码开发', '代码测试'],
    P3: ['需求分析', '代码开发', '代码测试'],
  }
  for (const [pipeline, labels] of Object.entries(expectations)) {
    const board = fakeBoard()
    const result = await toolFor(board).execute({ requirement: '改结算', pipeline, start: false }, exec)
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

test('角色卡 prompt 带工具预算（产出与边界住在 persona，不复制进子卡）', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '加导出' }), exec)
  const subtasks = board.calls.filter(call => call.action.kind === 'create' && call.action.input.parentId)
  assert.equal(subtasks.length, 4)
  for (const call of subtasks) {
    assert.match(call.action.input.prompt, /工具调用预算 \d+ 步以内/)
    // 批次 3：产出清单与边界移交 persona，子卡不再带「必须产出/边界」块
    assert.ok(!call.action.input.prompt.includes('必须产出'), '子卡不应再带产出清单')
    assert.ok(!call.action.input.prompt.includes('边界：'), '子卡不应再带边界声明')
  }
})

test('analyst 与 tester 卡 prompt 接线 impact_analyze 引擎', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '加导出' }), exec)
  const subtasks = board.calls.filter(call => call.action.kind === 'create' && call.action.input.parentId)
  const byPreset = preset => subtasks.find(call => call.action.input.mode === preset)?.action.input.prompt
  const analyst = byPreset('devflow-analyst')
  const tester = byPreset('devflow-tester')
  assert.ok(analyst, 'P4 应建 analyst 卡')
  assert.ok(tester, 'P4 应建 tester 卡')
  // analyst：先逐层勘察再收敛，targets 前瞻 + 引擎不可用时的回退路径
  assert.match(analyst, /impact_analyze\(\{ targets/ )
  assert.match(analyst, /引擎不可用或结果为空时回退/)
  // 预算分阶段，且「下结论」的对象是每一层而不是需求本身
  assert.match(analyst, /范围勘察/, 'analyst 预算应含范围勘察阶段')
  assert.match(analyst, /符号召回/, 'analyst 预算应含符号召回阶段')
  assert.match(analyst, /方案核实/, 'analyst 预算应含写出实现方案所需的核实阶段')
  assert.match(analyst, /能对每一层下结论就停/, '收工条件应是每层都有结论，不是需求有结论')
  assert.match(analyst, /宁宽勿窄/, '勘察阶段应明确允许放宽')
  // 分阶段预算之和不得超过总预算，否则文案自相矛盾
  const caps = [...analyst.matchAll(/≤(\d+) 步/g)].map(m => Number(m[1]))
  const total = Number(analyst.match(/预算 (\d+) 步以内/)?.[1])
  assert.ok(caps.length >= 4, '分阶段预算应有具体上限')
  assert.ok(caps.reduce((a, b) => a + b, 0) <= total, `分阶段上限之和 ${caps.reduce((a, b) => a + b, 0)} 不应超过总预算 ${total}`)
  // tester：读工作区变更拿 mustRun/testPoints，并保留「静态召回以实际执行为准」的兜底
  assert.match(tester, /impact\.mustRun/)
  assert.match(tester, /静态召回/)
})

test('根卡 prompt 在建完子卡后被补上子卡清单', async () => {
  const board = fakeBoard()
  const result = await toolFor(board).execute(args({ requirement: '加导出' }), exec)

  const updates = board.calls.filter(call => call.action.kind === 'update')
  assert.equal(updates.length, 2)
  const patch = updates[0].action.patch.prompt
  for (const task of result.tasks) {
    assert.ok(patch.includes(task.taskId), `根卡 prompt 应含子卡 ${task.label} 的 id`)
    assert.ok(patch.includes(task.preset))
  }
  assert.equal(board.calls.some(call => call.action.kind === 'run'), false)
  assert.ok(updates[1].action.patch.integrations['devflow-session'].active)
})

test('根卡 prompt 声明的阶段数与实际建卡数一致', async () => {
  const board = fakeBoard()
  await toolFor(board).execute({ requirement: '加导出', pipeline: 'P2' }, exec)
  // P2 没有 update 前的根卡 prompt；补丁里应写「共 2 个阶段」
  const updates = board.calls.filter(call => call.action.kind === 'update')
  assert.equal(updates.length, 2)
  const prompt = updates[0].action.patch.prompt
  assert.match(prompt, /共 2 个阶段/)
  assert.match(prompt, /P2/)
  // 不能把没建的阶段写进派发指令
  assert.ok(!prompt.includes('devflow-analyst'))
  assert.ok(!prompt.includes('devflow-reviewer'))
})

test('tester 子卡 prompt 按档位携带轻量审核段（P2/P3 有，P4 无）', async () => {
  // P2：没有独立 reviewer，tester 子卡带轻量审核条款（预算 ≤3 步、1 条 [阻断] 即停）
  const p2 = fakeBoard()
  await toolFor(p2).execute({ requirement: '加导出', pipeline: 'P2', start: false }, exec)
  const p2Tester = p2.calls.filter(call => call.action.kind === 'create')
    .map(call => call.action.input)
    .find(input => input.mode === 'devflow-tester')
  assert.match(p2Tester.prompt, /轻量审核 ≤3 步/)
  assert.match(p2Tester.prompt, /文件路径:行号 — \[严重度\] 问题 — 建议/)
  assert.match(p2Tester.prompt, /审核只看不改/)

  // P3 同样没有 reviewer，也要带
  const p3 = fakeBoard()
  await toolFor(p3).execute({ requirement: '加导出', pipeline: 'P3', start: false }, exec)
  const p3Tester = p3.calls.filter(call => call.action.kind === 'create')
    .map(call => call.action.input)
    .find(input => input.mode === 'devflow-tester')
  assert.match(p3Tester.prompt, /轻量审核/)

  // P4 有独立 reviewer：同一份 diff 读两遍只花两份钱，tester 子卡不带审核段
  const p4 = fakeBoard()
  await toolFor(p4).execute(args({ requirement: '加导出', start: false }), exec)
  const p4Tester = p4.calls.filter(call => call.action.kind === 'create')
    .map(call => call.action.input)
    .find(input => input.mode === 'devflow-tester')
  assert.ok(!p4Tester.prompt.includes('轻量审核'), 'P4 tester 卡不应带轻量审核段')
  assert.ok(!p4Tester.prompt.includes('文件路径:行号'))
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

test('P4 根卡派发指令要求审核与测试并行派发', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '加导出', pipeline: 'P4' }), exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  assert.match(prompt, /同时派发/)
  assert.match(prompt, /并行只约束派发/)
  assert.match(prompt, /先到的先回填并播报，不等另一段/)
})

test('P2 根卡不出现并行派发指令（没有审核段）', async () => {
  const board = fakeBoard()
  await toolFor(board).execute({ requirement: '加导出', pipeline: 'P2' }, exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  assert.doesNotMatch(prompt, /同时派发/)
})

test('没有默认档：P2 只在主控显式选中时才生效', async () => {
  const board = fakeBoard()
  // 空 pipeline 到工具这一层是被拦下的，由主控判档后必须显式传入
  const missing = await toolFor(board).execute({ requirement: '加导出' }, exec)
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'missing-pipeline')
  assert.match(missing.message, /不再有默认档/)

  const board2 = fakeBoard()
  const chosen = await toolFor(board2).execute({ requirement: '加导出', pipeline: 'p2' }, exec)
  assert.equal(chosen.ok, true)
  assert.equal(chosen.pipeline, 'P2')
  assert.deepEqual(rolesForPipeline('P2').map(role => role.preset), [
    'devflow-developer', 'devflow-tester',
  ])
})

test('空/未知档位不会被渲染成「undefined 直做」的根卡 prompt', () => {
  // 回归：移除默认档后 resolvePipeline('') 返回 {error}，旧代码取 chosen.name
  // 得 undefined，再兜底成 P0 的 label，最终写出「流水线：undefined 直做」。
  for (const bad of ['', 'P9', undefined, null]) {
    assert.throws(() => teamRootPrompt('需求', '', { pipeline: bad }), /未知的流水线/, String(bad))
  }
  const ok = teamRootPrompt('需求', '', { pipeline: 'P2' })
  assert.match(ok, /流水线：P2 改\+验/)
  assert.ok(!ok.includes('undefined'))
})

test('原根卡档位不可识别时拒绝续建，而不是让 NaN 比较放行', async () => {
  const board = fakeBoard()
  // 只有 DevFlow 标签、没有 P0-P4 标签，也没有历史 prompt 里的档位
  const root = { id: 'root-legacy', title: '旧卡', description: '需求', prompt: '需求',
    tags: [{ name: 'DevFlow' }], status: 'todo', executions: [] }
  board.tasks.push(root)

  const renewed = await toolFor(board).execute({ rootTaskId: 'root-legacy', requirement: '再改一次', pipeline: 'P2' }, exec)
  assert.equal(renewed.ok, false)
  assert.equal(renewed.reason, 'unknown-root-pipeline')

  const resumed = await toolFor(board).execute({ rootTaskId: 'root-legacy', resume: true, pipeline: 'P2' }, exec)
  assert.equal(resumed.ok, false)
  assert.equal(resumed.reason, 'unknown-root-pipeline')
})

test('P1 只分析的根卡只派分析阶段，动手前先问用户', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '查一下这个模块怎么用', pipeline: 'P1' }), exec)
  const prompt = board.calls.filter(call => call.action.kind === 'update')[0].action.patch.prompt
  // impact_analyze 的收尾限定（没改代码就不跑）已迁 liangshen persona；根卡只保留档位差异点
  assert.match(prompt, /拿到结论就收尾/)
  assert.match(prompt, /需要动手时先向用户确认/)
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
  await toolFor(board).execute(args({ requirement: '加一个导出按钮', start: false }), {})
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

test('看板丢弃结构化协议标记时停止派发，不留下假协作', async () => {
  const board = fakeBoard()
  const apply = board.apply
  board.apply = (id, action, initiator) => {
    const snapshot = apply(id, action, initiator)
    for (const task of board.tasks) delete task.integrations?.['devflow-results']
    return snapshot
  }
  const result = await toolFor(board).execute({ pipeline: 'P2', requirement: '改分页' }, exec)
  assert.equal(result.reason, 'result-protocol-unavailable')
  assert.equal(result.ok, false)
  assert.equal(board.tasks[0].status, 'failed')
  assert.equal(board.calls.some(call => call.action.patch?.integrations?.['devflow-session']), false)
})

test('getBoard 完全不可用时报中文错误而不是抛错', async () => {
  const result = await toolFor(undefined).execute(args({ requirement: 'x' }), exec)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'board-unavailable')
  assert.match(result.message, /任务看板/)
})

test('看板降级为本地账本时建卡成功并带提示', async () => {
  // 插件层的 getBoardWithFallback 在真实看板缺失时注入 createLocalBoardLedger；
  // 这里用它的输出模拟该注入，断言入口工具的降级路径端到端可用。
  const ledger = createLocalBoardLedger(tmpRoot)
  const result = await toolFor(ledger).execute(args({ requirement: '无看板协作' }), exec)
  assert.equal(result.ok, true)
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /任务看板未启用/)
  assert.match(result.warnings[0], /team-boards/)
  assert.ok(result.rootTaskId, '根卡已建')
  const snapshot = ledger.snapshot()
  const root = snapshot.tasks.find(task => task.id === result.rootTaskId)
  assert.equal(root.status, 'running', '当前会话接管成功')
  assert.equal(root.integrations?.['devflow-results']?.schemaVersion, 1)
  assert.ok(root.integrations?.['devflow-checkpoint'], '检查点已写入')
  assert.equal(snapshot.tasks.filter(task => task.parentId === result.rootTaskId).length, 4, 'P4 四张子卡齐全')
})

test('真实看板存在时不降级、不提示', async () => {
  const board = fakeBoard()
  const result = await toolFor(board).execute(args({ requirement: '正常看板' }), exec)
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [])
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

  // 批次 4：失败时根卡必须落到 failed，不能留在 todo 假装还能跑
  const root = board.tasks.find(item => item.parentId === undefined)
  assert.equal(root.status, 'failed')
})

test('建卡幂等（批次 4）：带已有子卡重入时复用旧卡，只补缺的角色', () => {
  const board = fakeBoard()
  const roles = rolesForPipeline('P3') // 分析、开发、测试
  const existingTasks = [
    { id: 'kept-analyst', title: '需求分析 · 旧卡', parentId: 'root-1', tags: [{ name: '需求分析' }] },
    { id: 'kept-developer', title: '代码开发 · 旧卡', parentId: 'root-1', tags: [{ name: '代码开发' }] },
  ]
  const tasks = createTeamSubtasks(board, {
    rootId: 'root-1',
    title: '续建半棵树',
    roles,
    existingTasks,
  })
  // 前两张复用，第三张新建：不产生重复的森林
  assert.deepEqual(tasks.map(task => task.taskId), ['kept-analyst', 'kept-developer', tasks[2].taskId])
  assert.equal(tasks[0].reused, true)
  assert.equal(tasks[1].reused, true)
  assert.equal(tasks[2].reused, undefined)
  const creates = board.calls.filter(call => call.action.kind === 'create')
  assert.equal(creates.length, 1, '只应新建缺失的测试卡')
  assert.equal(creates[0].action.input.mode, 'devflow-tester')
  assert.equal(creates[0].action.input.parentId, 'root-1')
})

test('建卡幂等（批次 4）：同一角色标签不会建出第二张卡', () => {
  const board = fakeBoard()
  const roles = rolesForPipeline('P2')
  const existingTasks = [
    { id: 'kept-developer', title: '代码开发 · 旧卡', parentId: 'root-1', tags: [{ name: '代码开发' }] },
    { id: 'kept-tester', title: '代码测试 · 旧卡', parentId: 'root-1', tags: [{ name: '代码测试' }] },
  ]
  const tasks = createTeamSubtasks(board, { rootId: 'root-1', title: '全齐', roles, existingTasks })
  assert.equal(tasks.length, 2)
  assert.ok(tasks.every(task => task.reused === true))
  assert.equal(board.calls.filter(call => call.action.kind === 'create').length, 0, '角色卡全齐时零新建')
})

test('devflow_team 失败消息引导幂等续建，且不会把已建卡重复建一遍（批次 4）', async () => {
  const board = fakeBoard({ failCreateFor: '代码测试' })
  const tool = toolFor(board)
  // 第一次调用：P2 建出开发卡后在测试卡处被拒
  const first = await tool.execute({ requirement: '加导出', pipeline: 'P2' }, exec)
  assert.equal(first.ok, false)
  assert.match(first.message, /rootTaskId/)
  assert.equal(first.tasks.length, 1, '报告已建到哪一步')
  assert.equal(first.tasks[0].reused, undefined, '首次建卡没有复用')

  board.failCreateFor = undefined
  const second = await tool.execute({ rootTaskId: first.rootTaskId, pipeline: 'P2' }, exec)
  assert.equal(second.started, false)
  assert.equal(second.executionMode, 'current-session')
  assert.equal(second.rootTaskId, first.rootTaskId)
  const secondTasks = second.tasks
  assert.equal(secondTasks.length, 2)
  assert.equal(secondTasks[0].reused, true, '旧开发卡被复用')
  assert.equal(secondTasks[0].taskId, first.tasks[0].taskId)
  assert.equal(secondTasks[1].reused, undefined, '缺失的测试卡被补建')
  // 幂等的最终形态：同一根卡下同一个角色只有一张卡
  const labelCounts = board.tasks
    .filter(item => item.parentId === first.rootTaskId)
    .flatMap(item => item.tags.map(tag => tag.name))
  assert.equal(labelCounts.filter(name => name === '代码开发').length, 1)
  assert.equal(labelCounts.filter(name => name === '代码测试').length, 1)
})

test('未执行的 P2 原地升 P4，复用开发及测试卡并更新测试契约', async () => {
  const board = fakeBoard()
  const tool = toolFor(board)
  const first = await tool.execute({ requirement: '加导出', notes: '已有结论', pipeline: 'P2', start: false }, exec)
  const second = await tool.execute({ rootTaskId: first.rootTaskId, pipeline: 'P4' }, exec)
  assert.equal(second.rootTaskId, first.rootTaskId)
  assert.deepEqual(second.tasks.map(task => task.preset), TEAM_PIPELINES.P4.stages)
  assert.equal(second.tasks[1].taskId, first.tasks[0].taskId)
  assert.equal(second.tasks[3].taskId, first.tasks[1].taskId)
  const tester = board.tasks.find(task => task.id === second.tasks[3].taskId)
  assert.doesNotMatch(tester.prompt, /轻量审核/)
  assert.match(tester.prompt, /已有结论/)
  assert.equal(board.tasks.filter(task => !task.parentId).length, 1)
  assert.equal(board.calls.filter(call => call.action.kind === 'run').length, 0)
})

test('已经执行过的根卡不能原地升档，也不另建卡', async () => {
  const board = fakeBoard()
  const tool = toolFor(board)
  const first = await tool.execute({ requirement: '加导出', pipeline: 'P2' }, exec)
  const root = board.tasks.find(task => task.id === first.rootTaskId)
  root.status = 'failed'
  root.executions.push({ endedAt: 1 })
  const second = await tool.execute({ rootTaskId: first.rootTaskId, pipeline: 'P4' }, exec)
  assert.equal(second.reason, 'root-already-executed')
  assert.equal(board.tasks.length, 3)
})

test('当前会话接管被拒时根卡标 failed', async () => {
  const board = fakeBoard()
  // run 被看板拒绝
  const originalApply = board.apply
  board.apply = (requestId, action, initiator) => {
    if (action.kind === 'update' && action.patch.integrations?.['devflow-session']) throw new Error('claim refused')
    return originalApply(requestId, action, initiator)
  }
  const result = await toolFor(board).execute(args({ requirement: '加导出' }), exec)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'session-claim-refused')
  const root = board.tasks.find(item => item.parentId === undefined)
  assert.equal(root.status, 'failed', '启动失败的根卡必须落到 failed')
})

test('中断止损与回填核对规则住在 liangshen persona，不重复进 rootPrompt（批次 4 / B7）', async () => {
  const board = fakeBoard()
  await toolFor(board).execute(args({ requirement: '加导出' }), exec)
  const rootCreate = board.calls.find(call => call.action.kind === 'create' && call.action.input.parentId === undefined)
  const prompt = rootCreate.action.input.prompt
  // 单一来源（批次 3 的 B7）：这些规则迁移进 persona，rootPrompt 不再全文复制
  assert.ok(!prompt.includes('1.5 倍'), 'rootPrompt 不应重复 persona 的止损规则')
  const presets = readFileSync(new URL('../src/presets.js', import.meta.url), 'utf8')
  const persona = presets.split('id: "liangshen"')[1]?.split('id: "devflow-analyst"')[0] ?? ''
  assert.ok(persona, 'src/presets.js 应含 liangshen 段')
  assert.match(persona, /1\.5 倍/, 'persona 应写明 interrupt 只允许超预算 1.5 倍使用')
  assert.match(persona, /轮次：/, 'persona 应写明回填 summary 带轮次字段')
  assert.match(persona, /git status/, 'persona 应写明开发卡回填前核对工作区变更')
})

test('缺少 liangshen 预设时不启动，避免起一个没主控的卡', async () => {
  const board = fakeBoard()
  const result = await toolFor(board, missingRegistry()).execute(args({ requirement: '加导出', start: false }), exec)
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

test('损坏的主控或角色预设都阻止启动并保留报错原因', async () => {
  for (const id of ['liangshen', 'devflow-tester']) {
    const board = fakeBoard()
    const registry = { resolve: key => key === id ? { broken: 'invalid config' } : { id: key } }
    const result = await toolFor(board, registry).execute({ requirement: '加导出', pipeline: 'P2', start: false }, exec)
    assert.equal(result.ok, false)
    assert.equal(result.started, false)
    assert.match(result.message, new RegExp(`${id}.*invalid config`))
    assert.equal(board.calls.length, 0)
  }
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
  assert.match(text, /在当前会话协作/)
  assert.match(text, /P4/)
  for (const role of TEAM_ROLES) assert.ok(text.includes(role.label))

  const failed = await toolFor(undefined).execute(args({ requirement: 'x' }), exec)
  const failedText = tool.output.render({}, failed).map(part => part.text).join('\n')
  assert.match(failedText, /任务看板/)
})
