import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTeamEntryTool } from '../src/team.js'
import { createCheckpointDelegationGuard, createTeamResultTool, resultRunId } from '../src/team-result.js'
import { CHECKPOINT_INTEGRATION, checkpointOf, writeCheckpoint } from '../src/team-checkpoint.js'
import { currentSessionTeam, createSessionExecutionGuard } from '../src/team-session.js'
import { delegationContext } from '../src/team-delegation.js'
import { parseTeamInvocation } from '../src/commands.js'

const v1 = `sha256:${'1'.repeat(64)}`
const v2 = `sha256:${'2'.repeat(64)}`

async function fixture(pipeline = 'P2', start = true) {
  let tasks = []
  const calls = []
  const board = {
    snapshot: () => ({ tasks }),
    apply(id, action) {
      calls.push(action)
      if (action.kind === 'create') tasks.push({ ...action.input, id: action.id, status: 'todo', executions: [] })
      if (action.kind === 'update') Object.assign(tasks.find(task => task.id === action.taskId), action.patch)
      if (action.kind === 'record-external-outcome') {
        const task = tasks.find(task => task.id === action.taskId)
        task.executions.push({ id, endedAt: Date.now(), result: action.result, error: action.summary })
        task.status = action.result === 'succeeded' ? 'done' : 'failed'
      }
      return { tasks }
    },
  }
  let version = v1
  let children = []
  let activity = 'inactive'
  const agent = { session: { id: 'owner' } }
  const deps = {
    getBoard: () => board, getRoot: () => '/workspace',
    getVersion: async () => ({ codeVersion: version, files: ['src/a.js'] }),
    getDelegation: () => ({}), getActivity: async () => activity,
    listSubagents: async () => children,
  }
  const entry = createTeamEntryTool(deps)
  const created = await entry.execute({ requirement: 'Change feature', pipeline, start }, { agent })
  assert.equal(created.ok, true, created.message)
  const rootId = created.rootTaskId
  if (!start) tasks[0].executions.push({ id: 'board-run', sessionId: 'owner', startedAt: Date.now() })
  const resultTool = createTeamResultTool(deps)
  const snapshot = () => resultTool.execute({ action: 'snapshot', rootTaskId: rootId }, { agent })
  assert.equal((await snapshot()).ok, true)
  const cp = () => checkpointOf(tasks[0])
  let nativeCalls = 0
  let native = async args => ({ kind: 'activation', name: args.name })
  let definition
  delegationContext({
    tools: { register: value => { definition = value } },
  }).tools.register({
    parameters: { required: [], properties: {} },
    execute: args => { nativeCalls++; return native(args) },
  })
  const delegate = role => definition.execute({ agent_preset: `devflow-${role}`, prompt: 'Do work', description: role }, { agent })
  const record = (role, patch = {}) => {
    const state = Object.values(cp().stages).find(stage => stage.role === `devflow-${role}`)
    return resultTool.execute({
      action: 'record', rootTaskId: rootId,
      taskId: tasks.find(task => task.mode === `devflow-${role}`).id,
      result: {
        round: state.round, codeVersion: version, verdict: 'passed', summary: 'Evidence',
        decision: role === 'analyst' ? 'change_required' : 'not_applicable',
        review: role === 'reviewer' || (role === 'tester' && pipeline !== 'P4') ? 'passed' : 'not_applicable',
        files: ['src/a.js'], pending: [], issues: [],
        tests: role === 'tester' ? [{ command: 'npm test', exitCode: 0, summary: 'Passed' }] : [],
        ...patch,
      },
    }, { agent })
  }
  const resume = (restored = { session: { id: 'owner' } }, patch = {}) =>
    createTeamEntryTool(deps).execute({ resume: true, rootTaskId: rootId, ...patch }, { agent: restored })
  return {
    board, agent, deps, created, cp, snapshot, delegate, record, resume, resultTool,
    rootId, tasks: () => tasks, nativeCalls: () => nativeCalls,
    setVersion: next => { version = next }, setChildren: next => { children = next },
    setActivity: next => { activity = next }, setNative: next => { native = next },
    reload: () => { tasks = JSON.parse(JSON.stringify(tasks)) },
  }
}

test('恢复命令明确区分已执行检查点与旧续建，拒绝混入需求或档位', () => {
  assert.deepEqual(parseTeamInvocation('/devflow-team --resume root-1'), { resume: true, rootTaskId: 'root-1' })
  assert.deepEqual(parseTeamInvocation('P4 --root root-1'), { pipeline: 'P4', rootTaskId: 'root-1' })
  for (const input of ['--resume', '--resume root-1 extra', 'P4 --resume root-1']) assert.match(parseTeamInvocation(input).error, /用法/)
})

test('检查点持久化阶段状态、原生名称和版本，重载后复用开发结果', async () => {
  const f = await fixture()
  await f.delegate('developer')
  assert.equal(Object.values(f.cp().stages)[0].status, 'running')
  assert.match(Object.values(f.cp().stages)[0].subagentName, /^df-/)
  assert.equal((await f.record('developer')).ok, true)
  const runId = resultRunId(f.tasks()[0])
  f.reload()
  const agent = { session: { id: 'owner' } }
  assert.equal(currentSessionTeam(agent), undefined)
  const resumed = await f.resume(agent)
  assert.equal(resumed.ok, true, resumed.message)
  assert.match(resumed.dispatchPrompt, /"action":"reuse"/)
  assert.match(resumed.dispatchPrompt, /"action":"pending"/)
  assert.equal(currentSessionTeam(agent).rootTaskId, f.rootId)
  assert.equal(resultRunId(f.tasks()[0]), runId)
  assert.equal(f.tasks().length, 3)
  assert.equal(f.nativeCalls(), 1)
  assert.deepEqual(JSON.parse(JSON.stringify(resumed)), resumed)
})

test('恢复等待已有运行 Agent，不再次派发；目录不可用时拒绝猜测', async () => {
  const f = await fixture()
  const activation = await f.delegate('developer')
  f.setChildren([{ kind: 'child', name: activation.name, parentId: 'owner', id: 'child-id', activity: 'running' }])
  const restored = await f.resume()
  assert.equal(restored.ok, true, restored.message)
  assert.match(restored.dispatchPrompt, /"action":"wait"/)
  await assert.rejects(f.delegate('developer'), /不能重复派发/)
  f.deps.listSubagents = async () => { throw new Error('Catalog unavailable') }
  assert.equal((await f.resume()).ok, false)
  assert.equal(f.nativeCalls(), 1)
})

test('已停子 Agent 的结果未回填时先取回结果，未知状态绝不重派', async () => {
  const f = await fixture()
  const activation = await f.delegate('developer')
  f.setChildren([{ kind: 'child', name: activation.name, parentId: 'owner', id: 'child-id', activity: 'inactive' }])
  assert.match((await f.resume()).dispatchPrompt, /"action":"recover-result"/)
  f.setChildren([])
  assert.match((await f.resume()).dispatchPrompt, /"action":"unknown"/)
  await assert.rejects(f.delegate('developer'), /不能重复派发/)
})

test('自实现派发抛错时宿主已回滚，阶段回到 pending 可安全重试', async () => {
  // Host startActivation contract: every failure disposes the handle and rolls
  // the activation back, so a synchronous throw means no child exists.
  const f = await fixture()
  f.setNative(async () => { throw new Error('Delivery failed after start') })
  await assert.rejects(f.delegate('developer'), /Delivery failed/)
  assert.equal(Object.values(f.cp().stages)[0].status, 'pending')
  await assert.rejects(f.delegate('developer'), /Delivery failed/)
  assert.equal(f.nativeCalls(), 2)
})

test('派发前写入失败则原生调用次数为零', async () => {
  const f = await fixture()
  const apply = f.board.apply
  f.board.apply = (id, action) => action.patch?.integrations?.[CHECKPOINT_INTEGRATION] ? f.board.snapshot() : apply(id, action)
  await assert.rejects(f.delegate('developer'), /未完整保留/)
  assert.equal(f.nativeCalls(), 0)
})

test('新会话接管必须证明旧主控不在线，未知或仍在线均拒绝', async () => {
  const f = await fixture()
  const other = { session: { id: 'other' } }
  for (const activity of ['running', 'unknown']) {
    f.setActivity(activity)
    assert.equal((await f.resume(other)).ok, false)
    assert.equal(f.cp().ownerSessionId, 'owner')
  }
  f.setActivity('inactive')
  const resumed = await f.resume(other)
  assert.equal(resumed.ok, true, resumed.message)
  assert.equal(f.cp().ownerSessionId, 'other')
  assert.equal(currentSessionTeam(f.agent), undefined)
  await assert.rejects(f.delegate('developer'), /已授权/)
})

test('旧主控不在线但仍有未回填 Agent 时不能跨会话接管', async () => {
  const f = await fixture()
  const activation = await f.delegate('developer')
  for (const activity of ['running', 'inactive']) {
    f.setChildren([{ kind: 'child', name: activation.name, parentId: 'owner', id: 'child', activity }])
    assert.equal((await f.resume({ session: { id: 'other' } })).ok, false)
  }
})

test('多次跨会话接管按子 Agent 原所属会话核对，已回填也不能忽略在线 Agent', async () => {
  const f = await fixture()
  const activation = await f.delegate('developer')
  await f.record('developer')
  f.setChildren([{ kind: 'child', name: activation.name, parentId: 'owner', id: 'child', activity: 'running' }])
  assert.equal((await f.resume({ session: { id: 'second' } })).ok, false)
  f.setChildren([{ kind: 'child', name: activation.name, parentId: 'owner', id: 'child', activity: 'inactive' }])
  const queried = []
  f.deps.listSubagents = async owner => {
    queried.push(owner)
    return owner === 'owner' ? [{ kind: 'child', name: activation.name, parentId: owner, id: 'child', activity: 'inactive' }] : []
  }
  assert.equal((await f.resume({ session: { id: 'second' } })).ok, true)
  assert.equal((await f.resume({ session: { id: 'third' } })).ok, true)
  assert.deepEqual(queried, ['owner', 'owner'])
  assert.equal(f.cp().ownerSessionId, 'third')
  f.deps.getActivity = async owner => owner === 'owner' ? 'running' : 'inactive'
  assert.equal((await f.resume({ session: { id: 'fourth' } })).ok, false)
  assert.equal(f.cp().ownerSessionId, 'third')
})

test('损坏的检查点字段和额外阶段不能静默恢复', async () => {
  for (const patch of [{ executionMode: 'invalid' }, { codeVersion: 'invalid' }, { runId: 'other' }]) {
    const f = await fixture()
    Object.assign(f.tasks()[0].integrations[CHECKPOINT_INTEGRATION], patch)
    assert.equal((await f.resume()).ok, false)
    assert.equal(f.nativeCalls(), 0)
  }
  const f = await fixture()
  f.tasks()[0].integrations[CHECKPOINT_INTEGRATION].stages.extra = { ...Object.values(f.cp().stages)[0] }
  assert.equal((await f.resume()).ok, false)
})

test('失败根卡可显式续跑，成功根卡不可恢复，既有结果保留原工作流 ID', async () => {
  const f = await fixture()
  await f.delegate('developer')
  await f.record('developer')
  f.board.apply('root-failure', { kind: 'record-external-outcome', taskId: f.rootId, result: 'failed' })
  const runId = resultRunId(f.tasks()[0])
  const restored = { session: { id: 'owner' } }
  assert.equal((await f.resume(restored)).ok, true)
  assert.equal(resultRunId(f.tasks()[0]), runId)
  assert.equal(currentSessionTeam(restored).rootTaskId, f.rootId)
  f.board.apply('root-success', { kind: 'record-external-outcome', taskId: f.rootId, result: 'succeeded' })
  assert.equal((await f.resume()).ok, false)
})

test('恢复后继续防止看板重复启动，包括已经有历史失败记录的根卡', async () => {
  const f = await fixture()
  f.board.apply('root-failure', { kind: 'record-external-outcome', taskId: f.rootId, result: 'failed' })
  await f.resume()
  let intercept
  createSessionExecutionGuard().start({ launch: { intercept: fn => { intercept = fn } }, tasks: { list: f.tasks } })
  assert.deepEqual(intercept(f.tasks()[0]), { kind: 'external' })
  assert.deepEqual(intercept(f.tasks()[1]), { kind: 'external' })
})

test('恢复不修改档位、不补卡；检查点损坏、丢失阶段均明确拒绝', async () => {
  const f = await fixture()
  assert.equal((await f.resume(undefined, { pipeline: 'P4' })).ok, false)
  delete f.tasks()[0].integrations[CHECKPOINT_INTEGRATION].stages[f.tasks()[1].id]
  assert.equal((await f.resume()).ok, false)
  assert.equal(f.tasks().length, 3)
})

test('恢复检查期间主控归属变化时失败，不能覆盖更新后的检查点', async () => {
  const f = await fixture()
  const original = f.deps.getVersion
  f.deps.getVersion = async () => {
    const cp = f.cp()
    cp.ownerSessionId = 'third'
    writeCheckpoint(f.board, f.rootId, cp, 'third')
    return original()
  }
  assert.equal((await f.resume()).ok, false)
  assert.equal(f.cp().ownerSessionId, 'third')
})

test('代码变化使恢复计划标记旧结果过期，而不是沿用通过', async () => {
  const f = await fixture()
  await f.delegate('developer')
  await f.record('developer')
  f.setVersion(v2)
  const resumed = await f.resume()
  assert.match(resumed.dispatchPrompt, /"action":"stale"/)
  assert.equal((await f.resultTool.execute({ action: 'check', rootTaskId: f.rootId }, { agent: f.agent })).ok, false)
})

test('阶段结果已存但根检查点更新失败时，恢复可重建已完成状态，不重跑开发', async () => {
  const f = await fixture()
  await f.delegate('developer')
  const apply = f.board.apply
  f.board.apply = (id, action) => action.patch?.integrations?.[CHECKPOINT_INTEGRATION] ? f.board.snapshot() : apply(id, action)
  assert.equal((await f.record('developer')).ok, false)
  f.board.apply = apply
  const name = Object.values(f.cp().stages)[0].subagentName
  f.setChildren([{ kind: 'child', name, id: 'child', parentId: 'owner', activity: 'inactive' }])
  const resumed = await f.resume()
  assert.equal(resumed.ok, true, resumed.message)
  assert.match(resumed.dispatchPrompt, /"action":"reuse"/)
  assert.equal(Object.values(f.cp().stages)[0].status, 'passed')
  assert.equal(f.nativeCalls(), 1)
})

test('看板手动主控也绑定适配入口、保存检查点，并保留宿主结算模式', async () => {
  const f = await fixture('P2', false)
  assert.equal(currentSessionTeam(f.agent).rootTaskId, f.rootId)
  await f.delegate('developer')
  await f.record('developer')
  const restored = await f.resume()
  assert.equal(restored.ok, true, restored.message)
  assert.equal(restored.executionMode, 'board')
  assert.match(restored.dispatchPrompt, /由宿主结算根卡/)
})

test('两次并行开发派发只有一次进入原生；P4 审核和测试仍可并行', async () => {
  const f = await fixture()
  const results = await Promise.allSettled([f.delegate('developer'), f.delegate('developer')])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(f.nativeCalls(), 1)
  const p4 = await fixture('P4')
  await p4.delegate('analyst')
  await p4.record('analyst')
  await p4.delegate('developer')
  await p4.record('developer')
  const pair = await Promise.allSettled([p4.delegate('reviewer'), p4.delegate('tester')])
  assert.equal(pair.filter(result => result.status === 'fulfilled').length, 2)
  assert.equal(p4.nativeCalls(), 4)
})

test('检查点返工轮次严格递增，已通过阶段不重复派发且最多三轮开发', async () => {
  const f = await fixture()
  await f.delegate('developer')
  await f.record('developer')
  await f.delegate('tester')
  await f.record('tester')
  await assert.rejects(f.delegate('tester'), /已通过/)
  await f.delegate('developer')
  assert.equal(f.cp().round, 2)
  await f.record('developer')
  await f.delegate('tester')
  assert.equal((await f.record('tester')).ok, true)
  // 第 2 轮后仍可进入第 3 轮；第 3 轮之后才是终点。
  await f.delegate('developer')
  assert.equal(f.cp().round, 3)
  await f.record('developer')
  await f.delegate('tester')
  assert.equal((await f.record('tester')).ok, true)
  await assert.rejects(f.delegate('developer'), /已用完/)
})

test('检查点任务不能用未追踪的普通 subagent 绕过防重派', async () => {
  const f = await fixture()
  const guard = createCheckpointDelegationGuard(f.deps.getBoard)
  assert.match(await guard({ name: 'subagent', agent: f.agent }), /devflow_subagent/)
  assert.equal(await guard({ name: 'subagent', agent: { session: { id: 'ordinary' } } }), undefined)
})

test('原会话续聊返工前先保存第 2 轮；返工在途时旧通过结果不能结束根卡', async () => {
  const f = await fixture()
  await f.delegate('developer')
  await f.record('developer')
  await f.delegate('tester')
  await f.record('tester')
  const developer = f.tasks().find(task => task.mode === 'devflow-developer')
  const previousName = f.cp().stages[developer.id].subagentName
  const guard = createCheckpointDelegationGuard(f.deps.getBoard)
  const message = { name: 'send_message', agent: f.agent, arguments: { agent: previousName } }
  assert.match(await guard(message), /continue/)
  const continuation = await f.resultTool.execute({ action: 'continue', rootTaskId: f.rootId, taskId: developer.id }, { agent: f.agent })
  assert.equal(continuation.ok, true, continuation.message)
  assert.equal(continuation.subagentName, previousName)
  assert.equal(continuation.round, 2)
  assert.equal(await guard(message), undefined)
  assert.equal((await f.resultTool.execute({ action: 'check', rootTaskId: f.rootId }, { agent: f.agent })).ok, false)
  f.setChildren([{ kind: 'child', name: previousName, id: 'same-child', parentId: 'owner', activity: 'running' }])
  const resumed = await f.resume()
  assert.match(resumed.dispatchPrompt, /"action":"wait"/)
  assert.equal(f.cp().stages[developer.id].status, 'running')
  assert.equal(f.cp().stages[developer.id].round, 2)
  assert.equal((await f.record('developer')).ok, true)
  await f.delegate('tester')
  await f.record('tester')
  assert.equal((await f.resultTool.execute({ action: 'check', rootTaskId: f.rootId }, { agent: f.agent })).ok, true)
})

test('新团队看板丢失检查点时失败，不静默退回未追踪派发', async () => {
  const tasks = []
  const board = {
    snapshot: () => ({ tasks }),
    apply(_id, action) {
      if (action.kind === 'create') tasks.push({ ...action.input, id: action.id, executions: [] })
      if (action.kind === 'update') Object.assign(tasks.find(task => task.id === action.taskId), action.patch)
      for (const task of tasks) delete task.integrations?.[CHECKPOINT_INTEGRATION]
      return { tasks }
    },
  }
  const result = await createTeamEntryTool({ getBoard: () => board }).execute({ pipeline: 'P2', requirement: 'Change', start: false })
  assert.equal(result.reason, 'checkpoint-unavailable')
  assert.equal(result.ok, false)
})

test('重载后的同会话不能绕过持久化归属新建第二个团队', async () => {
  const f = await fixture()
  f.reload()
  const restored = { session: { id: 'owner' } }
  const created = await createTeamEntryTool(f.deps).execute({ requirement: 'Second feature', pipeline: 'P2' }, { agent: restored })
  assert.equal(created.reason, 'session-busy')
  assert.equal(f.tasks().filter(task => !task.parentId).length, 1)
  assert.equal((await f.resume(restored)).ok, true)
})

test('恢复等待期间新团队接管后，旧恢复不得覆盖绑定或抢占根卡', async () => {
  const f = await fixture()
  const restored = { session: { id: 'other' } }
  let release
  let entered
  const waiting = new Promise(resolve => { entered = resolve })
  f.deps.getVersion = async () => {
    entered()
    await new Promise(resolve => { release = resolve })
    return { codeVersion: v1, files: ['src/a.js'] }
  }
  const resuming = f.resume(restored)
  await waiting
  const created = await createTeamEntryTool(f.deps).execute({ requirement: 'Second feature', pipeline: 'P2' }, { agent: restored })
  assert.equal(created.ok, true)
  release()
  const resumed = await resuming
  assert.equal(resumed.ok, false)
  assert.equal(currentSessionTeam(restored).rootTaskId, created.rootTaskId)
  assert.equal(f.cp().ownerSessionId, 'owner')
})

test('同会话的不同 Agent 对象并行恢复不同根卡时只允许一次接管', async () => {
  const f = await fixture()
  const entry = createTeamEntryTool(f.deps)
  const second = await entry.execute({ requirement: 'Second feature', pipeline: 'P2' }, { agent: { session: { id: 'second-owner' } } })
  assert.equal(second.ok, true)
  const agents = [{ session: { id: 'restored' } }, { session: { id: 'restored' } }]
  const results = await Promise.all([
    f.resume(agents[0]),
    entry.execute({ resume: true, rootTaskId: second.rootTaskId }, { agent: agents[1] }),
  ])
  assert.equal(results.filter(result => result.ok).length, 1)
  assert.equal(f.tasks().filter(task => !task.parentId && checkpointOf(task).ownerSessionId === 'restored').length, 1)
})

test('看板 snapshot 不能覆盖当前会话已有主控，普通看板任务不误拦建队', async () => {
  const f = await fixture()
  const entry = createTeamEntryTool(f.deps)
  const prepared = await entry.execute({ requirement: 'Prepared feature', pipeline: 'P2', start: false }, { agent: { session: { id: 'preparer' } } })
  assert.equal(prepared.ok, true)
  const root = f.tasks().find(task => task.id === prepared.rootTaskId)
  root.executions.push({ id: 'board-run-other', sessionId: 'owner', startedAt: Date.now() })
  const restored = { session: { id: 'owner' } }
  const snapshot = await f.resultTool.execute({ action: 'snapshot', rootTaskId: root.id }, { agent: restored })
  assert.equal(snapshot.ok, false)
  assert.equal(checkpointOf(root).phase, 'ready')
  assert.equal(currentSessionTeam(restored), undefined)
  f.tasks().push({ id: 'ordinary-task', executions: [{ id: 'ordinary-run', sessionId: 'plain', startedAt: Date.now() }] })
  const created = await entry.execute({ requirement: 'Ordinary session feature', pipeline: 'P2' }, { agent: { session: { id: 'plain' } } })
  assert.equal(created.ok, true, created.message)
})

test('检查点结果必须属于已登记派发，不能跳过派发或直接覆盖已结束轮次', async () => {
  const f = await fixture()
  const before = f.tasks()[1].executions.length
  assert.equal((await f.record('developer')).ok, false)
  assert.equal(f.tasks()[1].executions.length, before)
  assert.equal(f.cp().stages[f.tasks()[1].id].status, 'pending')
  await f.delegate('developer')
  assert.equal((await f.record('developer')).ok, true)
  const count = f.tasks()[1].executions.length
  assert.equal((await f.record('developer', { round: 2 })).ok, false)
  assert.equal(f.tasks()[1].executions.length, count)
  assert.equal(f.cp().round, 1)
  assert.equal((await f.record('tester')).ok, false)
  assert.equal(f.nativeCalls(), 1)
})

test('无关损坏检查点不影响普通派发，本团队损坏则明确阻止派发', async () => {
  const f = await fixture()
  const guard = createCheckpointDelegationGuard(f.deps.getBoard)
  f.tasks().unshift({ id: 'broken-other', integrations: { [CHECKPOINT_INTEGRATION]: null }, executions: [] })
  for (const name of ['subagent', 'subagent_fork', 'send_message']) {
    assert.equal(await guard({ name, agent: { session: { id: 'ordinary' } } }), undefined)
    assert.equal(await guard({ name, agent: {} }), undefined)
  }
  f.tasks().find(task => task.id === f.rootId).integrations[CHECKPOINT_INTEGRATION] = null
  assert.match(await guard({ name: 'subagent', agent: f.agent }), /检查点/)
})
