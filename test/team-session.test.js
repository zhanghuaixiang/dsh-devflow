import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createTeamEntryTool } from '../src/team.js'
import {
  bindSessionTeam,
  createSessionExecutionGuard,
  currentSessionTeam,
  isSessionTeamActive,
  sessionOutcomeGuard,
  sessionTeamIntegration,
} from '../src/team-session.js'
import { delegationContext } from '../src/team-delegation.js'

function fixture() {
  const agent = { session: { id: 'current-session' } }
  const calls = []
  const tasks = []
  const board = {
    calls,
    snapshot: () => ({ tasks }),
    apply(_id, action) {
      calls.push(action)
      if (action.kind === 'create') tasks.push({ ...action.input, id: action.id, status: 'todo', executions: [] })
      if (action.kind === 'update') Object.assign(tasks.find(task => task.id === action.taskId), action.patch)
      if (action.kind === 'record-external-outcome') {
        const task = tasks.find(item => item.id === action.taskId)
        task.executions.push({ result: action.result, endedAt: 1, external: true })
        task.status = action.result === 'succeeded' ? 'done' : 'failed'
      }
      return { tasks }
    },
  }
  const tool = createTeamEntryTool({ getBoard: () => board })
  return { agent, board, tool, tasks }
}

test('当前会话无需 liangshen 预设，仍校验角色预设', async () => {
  const { agent, board } = fixture()
  const tool = createTeamEntryTool({
    getBoard: () => board,
    getPresets: () => ({ resolve: id => id === 'liangshen' ? undefined : { id } }),
  })
  const result = await tool.execute({ pipeline: 'P2', requirement: '改分页' }, { agent })
  assert.equal(result.ok, true)
  assert.equal(result.executionMode, 'current-session')
  assert.equal(result.started, false)
  assert.equal(board.calls.some(action => action.kind === 'run'), false)
  const missing = createTeamEntryTool({
    getBoard: () => board,
    getPresets: () => ({ resolve: () => undefined }),
  })
  assert.equal((await missing.execute({ pipeline: 'P2', requirement: '改分页' }, { agent })).reason, 'role-preset-missing')
})

test('缺少当前会话 ID 时拒绝接管且不建卡', async () => {
  const { tool, board } = fixture()
  const result = await tool.execute({ pipeline: 'P2', requirement: '改分页' }, { agent: {} })
  assert.equal(result.reason, 'session-unavailable')
  assert.equal(board.calls.length, 0)
})

test('派发插件未启用或查询失败时不建卡，不留下假运行状态', async () => {
  for (const getDelegation of [() => undefined, () => { throw new Error('unavailable') }]) {
    const { agent, board } = fixture()
    const tool = createTeamEntryTool({ getBoard: () => board, getDelegation })
    const result = await tool.execute({ pipeline: 'P2', requirement: '改分页' }, { agent })
    assert.equal(result.reason, 'delegation-unavailable')
    assert.equal(board.calls.length, 0)
  }
})

test('同一会话不能重复创建协作，根卡回填后可以再次发起', async () => {
  const { tool, agent, board } = fixture()
  const args = { pipeline: 'P2', requirement: '改分页' }
  const first = await tool.execute(args, { agent })
  const count = board.calls.length
  assert.equal((await tool.execute(args, { agent })).reason, 'session-busy')
  assert.equal(board.calls.length, count)
  board.apply('finish', { kind: 'record-external-outcome', taskId: first.rootTaskId, result: 'failed' })
  assert.equal(currentSessionTeam(agent), undefined)
  assert.equal((await tool.execute(args, { agent })).ok, true)
})

test('当前会话执行标记不能通过修改列状态绕过', async () => {
  const { tool, agent, tasks } = fixture()
  const first = await tool.execute({ pipeline: 'P2', requirement: '改分页' }, { agent })
  const root = tasks.find(task => task.id === first.rootTaskId)
  root.status = 'todo'
  assert.equal(isSessionTeamActive(root), true)
  assert.equal((await tool.execute({ rootTaskId: root.id, pipeline: 'P4' }, { agent: { session: { id: 'other' } } })).reason, 'root-already-executed')
})

test('看板拦截当前会话根卡和子卡，不展开新卡；回填根卡后恢复手动运行', async () => {
  const { tool, agent, board, tasks } = fixture()
  const result = await tool.execute({ pipeline: 'P2', requirement: '改分页' }, { agent })
  let intercept
  createSessionExecutionGuard().start({
    launch: { intercept: handler => { intercept = handler } },
    tasks: { list: () => tasks },
  })
  const root = tasks.find(task => task.id === result.rootTaskId)
  const child = tasks.find(task => task.parentId === root.id)
  for (const task of [root, child]) {
    assert.deepEqual(intercept(task), { kind: 'external' })
    assert.deepEqual(intercept(task), { kind: 'external' })
  }
  assert.equal(intercept({ id: 'ordinary', tags: [{ name: 'DevFlow' }] }), undefined)
  assert.equal(tasks.length, 3)
  board.apply('finish', { kind: 'record-external-outcome', taskId: root.id, result: 'succeeded' })
  assert.equal(intercept(root), undefined)
  assert.equal(intercept(child), undefined)
})

test('防重复执行只依赖持久化卡片标记，重新挂载仍生效', () => {
  const root = { id: 'root', integrations: sessionTeamIntegration('original'), executions: [] }
  let intercept
  createSessionExecutionGuard().start({
    launch: { intercept: handler => { intercept = handler } },
    tasks: { list: () => [root] },
  })
  assert.deepEqual(intercept(root), { kind: 'external' })
})

test('只建卡模式不绑定当前会话，不影响看板手动运行', async () => {
  const { tool, agent, tasks } = fixture()
  const result = await tool.execute({ pipeline: 'P2', requirement: '改分页', start: false }, { agent })
  assert.equal(result.executionMode, 'board')
  assert.equal(currentSessionTeam(agent), undefined)
  assert.equal(isSessionTeamActive(tasks[0]), false)
  assert.equal(tasks[0].status, 'todo')
})

test('P4 新检查点团队两种入口都用 devflow_subagent，保留看板独立主控', async () => {
  const { tool, agent, tasks } = fixture()
  const result = await tool.execute({ pipeline: 'P4', requirement: '改权限契约' }, { agent })
  assert.match(result.dispatchPrompt, /并行两个 devflow_subagent 调用/)
  assert.doesNotMatch(result.dispatchPrompt, /并行两个 subagent 调用/)
  const root = tasks.find(task => task.id === result.rootTaskId)
  assert.match(root.prompt, /并行两个 devflow_subagent 调用/)
  assert.doesNotMatch(root.prompt, /并行两个 subagent 调用/)
})

test('看板丢弃接管标记时报告失败，不允许当前会话派发', async () => {
  const { tool, agent, board, tasks } = fixture()
  const apply = board.apply
  board.apply = (id, action) => {
    if (action.patch?.integrations?.['devflow-session']) return { tasks }
    return apply(id, action)
  }
  const result = await tool.execute({ pipeline: 'P2', requirement: '改分页' }, { agent })
  assert.equal(result.reason, 'session-claim-refused')
  assert.equal(currentSessionTeam(agent), undefined)
  assert.equal(tasks[0].status, 'failed')
})

test('派发入口只对已绑定主控可见并在执行层再次核验授权与角色', async () => {
  const { agent, board, tasks } = fixture()
  tasks.push({ id: 'root', integrations: sessionTeamIntegration(agent.session.id), executions: [] })
  const registrations = []
  let executions = 0
  const tools = {
    register(definition, options) {
      assert.equal(this, tools)
      registrations.push({ definition, options })
    },
  }
  const ctx = delegationContext({ tools })
  ctx.tools.register({
    name: 'devflow_subagent',
    parameters: { type: 'object', properties: { agent_preset: { type: 'string' } }, required: ['prompt'] },
    execute: () => { executions++; return { child: 'native-child' } },
  })
  const { definition, options } = registrations[0]
  assert.equal(await options.when({ agent }), false)
  await assert.rejects(definition.execute({ agent_preset: 'devflow-developer' }, { agent }), /已授权/)
  bindSessionTeam(agent, board, 'root', ['devflow-developer', 'devflow-tester'])
  assert.equal(await options.when({ agent }), true)
  assert.equal(await options.when({ agent: {} }), false)
  assert.ok(definition.parameters.required.includes('agent_preset'))
  for (const agent_preset of [undefined, 'liangshen', 'devflow-reviewer']) {
    await assert.rejects(definition.execute({ agent_preset }, { agent }), /角色预设/)
  }
  assert.deepEqual(await definition.execute({ agent_preset: 'devflow-developer' }, { agent }), { child: 'native-child' })
  assert.equal(executions, 1)
  board.apply('finish', { kind: 'record-external-outcome', taskId: 'root', result: 'succeeded' })
  assert.equal(await options.when({ agent }), false)
  await assert.rejects(definition.execute({ agent_preset: 'devflow-developer' }, { agent }), /已授权/)
})

test('派发适配保留原生工具的其他可见性条件', async () => {
  const { agent, board, tasks } = fixture()
  tasks.push({ id: 'root', integrations: sessionTeamIntegration('current-session'), executions: [] })
  bindSessionTeam(agent, board, 'root', ['devflow-developer'])
  let when
  delegationContext({
    tools: { register: (_definition, options) => { when = options.when } },
  }).tools.register({ parameters: {}, execute() {} }, { when: () => false })
  assert.equal(await when({ agent }), false)
})

test('适配保留原生定义身份供提示词判断，提示只对当前主控显示', () => {
  const { agent, board, tasks } = fixture()
  tasks.push({ id: 'root', integrations: sessionTeamIntegration('current-session'), executions: [] })
  bindSessionTeam(agent, board, 'root', ['devflow-developer'])
  let registered
  let section
  const ctx = delegationContext({
    tools: { register: value => { registered = value }, get: () => registered },
    systemPrompt: { section: value => { section = value } },
  })
  const original = { name: 'devflow_subagent', parameters: {}, execute() {} }
  ctx.tools.register(original)
  assert.notEqual(registered, original)
  assert.equal(ctx.tools.get('devflow_subagent', agent), original)
  ctx.systemPrompt.section({ text: context => ctx.tools.get('devflow_subagent', context.agent) === original ? 'native guidance' : '' })
  assert.equal(section.text({ agent }), 'native guidance')
  assert.equal(section.text({ agent: {} }), '')
})

test('P4 根卡成功门禁要求所有角色记录成功；失败或缺记录均不能通过', async () => {
  const { tool, agent, tasks } = fixture()
  const result = await tool.execute({ pipeline: 'P4', requirement: '改权限契约' }, { agent })
  const exec = { name: 'task_board_manage', agent, arguments: { action: 'record-external-outcome', taskId: result.rootTaskId, result: 'succeeded' } }
  assert.match(sessionOutcomeGuard(exec), /不能/)
  for (const task of tasks.filter(task => task.parentId)) task.executions.push({ result: 'succeeded', endedAt: 1 })
  assert.equal(sessionOutcomeGuard(exec), undefined)
  tasks.find(task => task.mode === 'devflow-reviewer').executions.push({ result: 'failed', endedAt: 2 })
  assert.match(sessionOutcomeGuard(exec), /不能/)
  exec.arguments.result = 'failed'
  assert.equal(sessionOutcomeGuard(exec), undefined)
})

test('无需改动时明确跳过的阶段可以收尾，但裸 move-done 不算通过', async () => {
  const { tool, agent, tasks } = fixture()
  const result = await tool.execute({ pipeline: 'P3', requirement: '确认是否需要修改' }, { agent })
  const exec = { name: 'task_board_manage', agent, arguments: { action: 'record-external-outcome', taskId: result.rootTaskId, result: 'succeeded' } }
  for (const task of tasks.filter(task => task.parentId)) task.status = 'done'
  assert.match(sessionOutcomeGuard(exec), /不能/)
  tasks.find(task => task.mode === 'devflow-analyst').executions.push({ result: 'succeeded', endedAt: 1 })
  for (const task of tasks.filter(task => task.parentId && task.mode !== 'devflow-analyst')) task.tags.push({ name: '跳过：无需改动' })
  assert.equal(sessionOutcomeGuard(exec), undefined)
})

test('原生派发适配挂载自团队插件行，且不覆盖普通会话工具配置', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const team = readFileSync(new URL('../team-plugin.js', import.meta.url), 'utf8')
  assert.equal(pkg.exports['./delegation'], './src/team-delegation.js')
  // 派发行不再是独立的 Loader 行（那会多出一个设置开关），改由团队插件行承载
  assert.match(team, /team-delegation\.js/, '团队插件行应承载派发适配')
  assert.doesNotMatch(patch, /name: '@local\/dsh-devflow\/delegation'/)
  assert.doesNotMatch(patch, /id: preset-standard/)
})
