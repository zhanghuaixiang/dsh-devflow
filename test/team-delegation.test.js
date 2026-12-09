import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyDelegation } from '../src/team-delegation.js'
import { SESSION_DELEGATION_TOOL, bindSessionTeam, sessionTeamIntegration } from '../src/team-session.js'

/**
 * Fixture context for the self-implemented delegation mount. Only the faces
 * `apply` touches: injectable services, provider registry, lifecycle events,
 * a logger. The tool registry is the same minimal double the wrapper tests in
 * team-session.test.js use, so the definitions land where the wrapper puts
 * them and execution goes through the checkpoint reservation unchanged.
 */
function fixture({ providers = ['spawn'], withPresets = true } = {}) {
  const events = []
  const logs = []
  const listeners = { 'subagent/provider-added': [], 'subagent/provider-removed': [] }
  const spawnProvider = {
    name: 'spawn',
    capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
    inheritsParentContext: false,
    prepareContinuable: () => Promise.resolve({}),
  }
  const ctx = {
    get(service) {
      if (service === 'agentPresets') return withPresets ? { registered: true } : undefined
      return undefined
    },
    subagents: {
      getProvider(name) {
        return providers.includes(name) ? spawnProvider : undefined
      },
      // Host SubagentRuntime face: numeric policy (default setting 1) resolves
      // directly; "provider-managed" or missing config would yield undefined.
      resolveMaxDepth(configured) {
        return configured === 'provider-managed' ? undefined : configured ?? 1
      },
    },
    logger: { warn: (...args) => logs.push(['warn', ...args]), error: (...args) => logs.push(['error', ...args]) },
    on(name, listener) {
      if (listeners[name]) listeners[name].push(listener)
    },
    emitProviderAdded(provider) {
      for (const listener of listeners['subagent/provider-added']) listener(provider)
    },
    emitProviderRemoved(name) {
      for (const listener of listeners['subagent/provider-removed']) listener(name)
    },
    events,
  }
  const registered = []
  ctx.tools = {
    register(definition, options) {
      assert.equal(this, ctx.tools)
      registered.push({ definition, options })
      return () => {
        const index = registered.findIndex(entry => entry.definition.name === definition.name)
        if (index >= 0) registered.splice(index, 1)
      }
    },
  }
  ctx.systemPrompt = { section() {}, context() {} }
  return { ctx, registered, logs, events, spawnProvider }
}

test('自实现派发：提示段必须带有限 order，否则宿主 section() 会抛 TypeError', async () => {
  // Fixture like the standard one, but recording what section() received.
  const { ctx, registered } = fixture()
  const sections = []
  ctx.systemPrompt.getSectionOrder = () => 800
  ctx.systemPrompt.section = s => sections.push(s)
  await applyDelegation(ctx)
  assert.equal(registered.length, 1)
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, `tool:${SESSION_DELEGATION_TOOL}`)
  assert.equal(Number.isFinite(sections[0].order), true, 'order 必须是有限数字')
  assert.equal(typeof sections[0].text, 'function')
  // Missing getSectionOrder -> no section, warn only, tool still mounts.
  const { ctx: ctx2, registered: registered2, logs: logs2 } = fixture()
  await applyDelegation(ctx2)
  assert.equal(registered2.length, 1)
  assert.ok(logs2.some(([, m]) => m.includes('getSectionOrder')))
})

test('自实现派发：spawn 提供者已注册时立即挂载，工具名与参数形状符合契约', async () => {
  const { ctx, registered } = fixture()
  await applyDelegation(ctx)
  assert.equal(registered.length, 1)
  const { definition, options } = registered[0]
  assert.equal(definition.name, SESSION_DELEGATION_TOOL)
  assert.equal(definition.isConcurrencySafe(), true)
  // The delegationContext wrapper appends agent_preset to the declared required.
  assert.deepEqual(definition.parameters.required, ['prompt', 'description', 'agent_preset'])
  assert.deepEqual(definition.parameters.properties.agent_preset.enum,
    ['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester'])
  assert.ok(options.when, '门控由 delegationContext 包装添加，只对已绑定主控可见')
})

test('自实现派发：execute 将预设/深度/信号原样转发 startActivation，返回 activation', async () => {
  const { ctx, registered } = fixture()
  await applyDelegation(ctx)
  const calls = []
  ctx.subagents.startActivation = async spec => {
    calls.push(spec)
    return { name: 'df-test-1' }
  }
  const { definition } = registered[0]
  const agent = { session: { id: 'parent' } }
  const signal = { throwIfAborted() {} }
  const board = { snapshot: () => ({ tasks: [{ id: 'root', integrations: sessionTeamIntegration('parent'), executions: [] }] }) }
  bindSessionTeam(agent, board, 'root', ['devflow-developer'])
  const value = await definition.execute(
    { prompt: 'do it', description: '测试派发', agent_preset: 'devflow-developer' },
    { agent, signal })
  assert.deepEqual(value, { kind: 'activation', name: 'df-test-1' })
  assert.equal(calls.length, 1)
  const spec = calls[0]
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.label, '测试派发')
  assert.deepEqual(spec.prompt, [{ type: 'text', text: 'do it' }])
  assert.equal(spec.parent, agent)
  assert.equal(spec.agentPreset, 'devflow-developer')
  // Native parity: the numeric cap from resolveMaxDepth(1) is forwarded as-is.
  assert.equal(spec.maxDepth, 1)
  assert.equal(spec.signal, signal)
  assert.equal(spec.delivery, 'parent')
})

test('自实现派发：缺 exec.agent 或未授权协作时如实报错', async () => {
  const { ctx, registered } = fixture()
  await applyDelegation(ctx)
  const { definition } = registered[0]
  ctx.subagents.startActivation = async () => ({ name: 'x' })
  await assert.rejects(definition.execute({}, {}), /calling agent|已授权的 DevFlow 协作/)
})

test('自实现派发：resolveMaxDepth 抛错时降级为省略 maxDepth，派发不中断（rc.3 崩溃回归）', async () => {
  const { ctx, registered, logs } = fixture()
  await applyDelegation(ctx)
  const calls = []
  ctx.subagents.startActivation = async spec => {
    calls.push(spec)
    return { name: 'df-rc3' }
  }
  // Host release whose resolveMaxDepth reads an uninitialized config service.
  ctx.subagents.resolveMaxDepth = () => { throw new TypeError("Cannot read properties of undefined (reading 'maxDepth')") }
  const { definition } = registered[0]
  const agent = { session: { id: 'parent' } }
  const board = { snapshot: () => ({ tasks: [{ id: 'root', integrations: sessionTeamIntegration('parent'), executions: [] }] }) }
  bindSessionTeam(agent, board, 'root', ['devflow-developer'])
  const value = await definition.execute(
    { prompt: 'do it', description: '测试派发', agent_preset: 'devflow-developer' },
    { agent, signal: { throwIfAborted() {} } })
  assert.deepEqual(value, { kind: 'activation', name: 'df-rc3' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].maxDepth, undefined, '深度上限降级为 provider-managed，请求里省略该字段')
  assert.equal(calls[0].agentPreset, 'devflow-developer', '预设转发不受降级影响')
  assert.ok(logs.some(([level, message]) => level === 'warn' && message.includes('resolveMaxDepth')), '降级原因有 warn 留痕')
})

test('自实现派发：resolveMaxDepth 缺失或返回非数值时同样省略 maxDepth', async () => {
  const { ctx, registered } = fixture()
  await applyDelegation(ctx)
  const calls = []
  ctx.subagents.startActivation = async spec => {
    calls.push(spec)
    return { name: 'df-x' }
  }
  delete ctx.subagents.resolveMaxDepth
  const { definition } = registered[0]
  const agent = { session: { id: 'parent' } }
  const board = { snapshot: () => ({ tasks: [{ id: 'root', integrations: sessionTeamIntegration('parent'), executions: [] }] }) }
  bindSessionTeam(agent, board, 'root', ['devflow-developer'])
  await definition.execute({ prompt: 'p', description: 'd', agent_preset: 'devflow-developer' }, { agent, signal: { throwIfAborted() {} } })
  assert.equal(calls[0].maxDepth, undefined)
})

test('自实现派发：spawn 提供者缺席时延迟挂载并记录 warn，provider-added 到达后补挂', async () => {
  const { ctx, registered, logs } = fixture({ providers: [] })
  await applyDelegation(ctx)
  assert.equal(registered.length, 0)
  assert.ok(logs.some(([level, message]) => level === 'warn' && message.includes('not registered yet')))
  ctx.emitProviderAdded({ name: 'spawn', capabilities: { agentPreset: true, depthLimit: true }, inheritsParentContext: false })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].definition.name, SESSION_DELEGATION_TOOL)
})

test('自实现派发：provider-removed 注销工具，重复 added 不再重复挂载', async () => {
  const { ctx, registered, spawnProvider } = fixture()
  await applyDelegation(ctx)
  assert.equal(registered.length, 1)
  ctx.emitProviderRemoved('spawn')
  assert.equal(registered.length, 0)
  ctx.emitProviderAdded(spawnProvider)
  assert.equal(registered.length, 1)
  // Second add while mounted must not stack a duplicate registration.
  ctx.emitProviderAdded(spawnProvider)
  assert.equal(registered.length, 1)
})

test('自实现派发：provider 能力不足时挂载失败并抛出明确错误', async () => {
  const { ctx } = fixture()
  ctx.subagents.getProvider = () => ({ name: 'spawn', capabilities: {}, inheritsParentContext: false })
  await assert.rejects(applyDelegation(ctx), /agent preset/)
  const { ctx: ctx2 } = fixture()
  ctx2.subagents.getProvider = () => ({ name: 'spawn', capabilities: { agentPreset: true }, inheritsParentContext: true })
  await assert.rejects(applyDelegation(ctx2), /inheritsParentContext|agent preset/)
})

test('自实现派发：缺 agentPresets 服务时挂载失败（预设选择无从解析）', async () => {
  const { ctx } = fixture({ withPresets: false })
  await assert.rejects(applyDelegation(ctx), /agent-presets/)
})

test('自实现派发：绑定协作后 when 放行、角色校验拒绝错误预设、正确预设转发派发', async () => {
  const { ctx, registered } = fixture()
  await applyDelegation(ctx)
  const activations = []
  ctx.subagents.startActivation = async spec => {
    activations.push(spec)
    return { name: spec.name ?? 'df-x' }
  }
  const tasks = [{ id: 'root', integrations: sessionTeamIntegration('current-session'), executions: [] }]
  const board = { snapshot: () => ({ tasks }) }
  const agent = { session: { id: 'current-session' } }
  bindSessionTeam(agent, board, 'root', ['devflow-developer'])
  const { definition, options } = registered[0]
  assert.equal(await options.when({ agent }), true)
  assert.equal(await options.when({ agent: {} }), false)
  await assert.rejects(definition.execute({ agent_preset: 'devflow-reviewer' }, { agent }), /角色预设/)
  const value = await definition.execute(
    { prompt: 'p', description: 'd', agent_preset: 'devflow-developer' }, { agent })
  assert.deepEqual(value, { kind: 'activation', name: 'df-x' })
  assert.equal(activations.length, 1)
  assert.equal(activations[0].agentPreset, 'devflow-developer')
  // Ending the team (root backfilled) hides the tool again.
  tasks[0].executions.push({ result: 'succeeded', endedAt: 1, external: true })
  tasks[0].status = 'done'
  assert.equal(await options.when({ agent }), false)
})
