import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createInitCommandHandler, parseInitInvocation } from '../src/commands.js'

/** A PluginManager stub over a scripted sequence of ChangeResults. */
function fakeManager({ bundles = [], install } = {}) {
  const calls = { listBundles: 0, installBundle: 0 }
  const installedSpecs = []
  return {
    calls,
    installedSpecs,
    listBundles: async () => { calls.listBundles++; return bundles },
    installBundle: install ?? (async spec => { calls.installBundle++; installedSpecs.push(spec); return { changed: true, application: 'applied', stage: 'install', target: spec, version: '0.91.0' } }),
  }
}

/** A UserQuestionService stub that records the request and answers `confirm-init`. */
function fakeAsk(answer = '是') {
  const requests = []
  return {
    requests,
    ask: async request => {
      requests.push(request)
      return { answers: [{ id: 'confirm-init', selected: [answer] }] }
    },
  }
}

function invocation(overrides = {}) {
  return { rawInput: '', agent: { id: 'lead' }, signal: { aborted: false }, ...overrides }
}

test('parseInitInvocation：无参可用，杂散输入记为备注', () => {
  assert.deepEqual(parseInitInvocation(''), { note: '' })
  assert.deepEqual(parseInitInvocation('  /devflow-init  '), { note: '' })
  assert.deepEqual(parseInitInvocation('devflow-init 顺便看看版本'), { note: '顺便看看版本' })
  assert.deepEqual(parseInitInvocation('/devflow_init'), { note: '' })
})

test('signal 已取消时直接返回错误，不触任何服务', async () => {
  const manager = fakeManager()
  const ask = fakeAsk()
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: ask })
  const result = await handler(invocation({ signal: { aborted: true } }))
  assert.equal(result.kind, 'error')
  assert.match(result.text, /命令已取消/)
  assert.equal(manager.calls.listBundles, 0)
  assert.equal(ask.requests.length, 0)
})

test('pluginManager 不可用时给出手动安装指引，不弹确认', async () => {
  const ask = fakeAsk()
  for (const broken of [undefined, {}, { installBundle: () => {} }, { listBundles: () => {} }]) {
    const handler = createInitCommandHandler({ pluginManager: broken, userQuestions: ask })
    const result = await handler(invocation())
    assert.equal(result.kind, 'error')
    assert.match(result.text, /手动安装|插件管理服务/)
    assert.equal(ask.requests.length, 0)
  }
})

test('services 必须在 handler 执行时读取，注册时的 undefined 不能被固化', async () => {
  // 复现真实事故：index.js 传 getter 惰性解析 ctx.get(...)，签名解构会在注册
  // 时读一次并把 undefined 固化，之后永远走「没有插件管理服务」分支。
  const manager = fakeManager({ bundles: [
    { name: 'dsh-context', installed: true, enabled: true },
    { name: '@linxin666/dsh-client-ui-task-board', installed: true, enabled: true },
  ] })
  const ask = fakeAsk()
  let reads = 0
  const handler = createInitCommandHandler({
    get pluginManager() { reads++; return manager },
    get userQuestions() { return ask },
  })
  // 注册时刻服务未就绪：构造 handler 后、执行前，getter 不得被读取。
  assert.equal(reads, 0, 'createInitCommandHandler 不得在注册时读取 getter')
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  assert.match(result.text, /均已就绪/)
  assert.ok(reads > 0, '执行时应通过 getter 读取服务')
})

test('已安装并启用：直接返回成功，不弹确认不重装', async () => {
  const manager = fakeManager({ bundles: [
    { name: 'dsh-context', installed: true, enabled: true },
    { name: '@linxin666/dsh-client-ui-task-board', installed: true, enabled: true },
  ] })
  const ask = fakeAsk()
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: ask })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  assert.match(result.text, /均已就绪/)
  assert.equal(manager.calls.installBundle, 0)
  assert.equal(ask.requests.length, 0)
})

test('已安装但未启用：提示去设置启用，不重装', async () => {
  const manager = fakeManager({ bundles: [
    { name: 'dsh-context', installed: true, enabled: false },
    { name: '@linxin666/dsh-client-ui-task-board', installed: true, enabled: true },
  ] })
  const ask = fakeAsk()
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: ask })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  assert.match(result.text, /已安装但未启用/)
  assert.match(result.text, /dsh-context/)
  assert.equal(manager.calls.installBundle, 0)
  assert.equal(ask.requests.length, 0)
})

test('部分已装：只装缺的那个，确认卡列出安装清单', async () => {
  const manager = fakeManager({ bundles: [
    { name: 'dsh-context', installed: true, enabled: true },
  ] })
  const ask = fakeAsk('是')
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: ask, profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  assert.equal(manager.calls.installBundle, 1)
  assert.equal(manager.installedSpecs[0], '@linxin666/dsh-client-ui-task-board')
  assert.match(ask.requests[0].questions[0].question, /任务看板/)
})

test('部分已装但另一个未启用：不安装，结果里带启用提示', async () => {
  const manager = fakeManager({ bundles: [
    { name: 'dsh-context', installed: true, enabled: true },
    { name: '@linxin666/dsh-client-ui-task-board', installed: true, enabled: false },
  ] })
  const ask = fakeAsk('是')
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: ask, profileDir: null })
  const result = await handler(invocation())
  // Both targets are installed — one enabled, one disabled — so nothing goes to
  // the install list; the disabled one is named with the settings hint instead.
  assert.equal(result.kind, 'success')
  assert.equal(manager.calls.installBundle, 0)
  assert.equal(ask.requests.length, 0)
  assert.match(result.text, /已就绪/)
  assert.match(result.text, /已安装但未启用/)
  assert.match(result.text, /任务看板/)
})

test('workspace 已固定的目标：视为 include 挂载，跳过安装并说明', async () => {
  // 复现真实事故的机制：目标由 pnpm-workspace.yaml 目录（include 行）挂载时，
  // listBundles 看不见它；裸名安装会解析 registry latest（可能要求更高的
  // DSH 版本），整次安装以 incompatible-version 失败。固定行即视为已就绪。
  const workspaceYaml = [
    'catalog:',
    "  - '@linxin666/dsh-client-ui-task-board@0.4.20'",
    "  - '@linxin666/dsh-agents@0.4.20'",
  ].join('\n')
  const manager = fakeManager({ bundles: [{ name: 'dsh-context', installed: true, enabled: true }] })
  const ask = fakeAsk('是')
  const handler = createInitCommandHandler({
    pluginManager: manager,
    userQuestions: ask,
    readProfileFile: path => (path.endsWith('pnpm-workspace.yaml') ? workspaceYaml : null),
    profileDir: 'C:/fake/profile',
  })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  assert.equal(manager.calls.installBundle, 0)
  assert.equal(ask.requests.length, 0)
  assert.match(result.text, /已就绪/)
  assert.match(result.text, /任务看板/)
  assert.match(result.text, /内置目录挂载/)
})

test('workspace 固定但另一个目标缺失：只装缺的，确认卡说明挂载项', async () => {
  const workspaceYaml = "  - '@linxin666/dsh-client-ui-task-board@0.4.20'\n"
  const manager = fakeManager({ bundles: [] })
  const ask = fakeAsk('是')
  const handler = createInitCommandHandler({
    pluginManager: manager,
    userQuestions: ask,
    readProfileFile: path => (path.endsWith('pnpm-workspace.yaml') ? workspaceYaml : null),
    profileDir: 'C:/fake/profile',
  })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  assert.equal(manager.calls.installBundle, 1)
  assert.deepEqual(manager.installedSpecs, ['dsh-context'])
  assert.match(ask.requests[0].questions[0].detail, /任务看板.*内置目录挂载/)
})

test('无 profileDir 或读不到 workspace 文件：全部照常进安装清单', async () => {
  // profileDir: null 显式禁用 workspace 探测（单测可能跑在带真实
  // DSH_PROFILE_DIR 的机器上，不显式禁用会读到真实 profile 的目录行）。
  for (const env of [{ profileDir: null }, { profileDir: 'C:/fake/profile', readProfileFile: () => null }]) {
    const manager = fakeManager({ bundles: [] })
    const ask = fakeAsk('是')
    const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: ask, ...env })
    const result = await handler(invocation())
    assert.equal(result.kind, 'success')
    assert.equal(manager.calls.installBundle, 2)
  }
})

test('listBundles 预检失败不阻塞安装流程', async () => {
  const calls = { installBundle: 0 }
  const specs = []
  const manager = {
    listBundles: async () => { throw new Error('pre-check blew up') },
    installBundle: async spec => { calls.installBundle++; specs.push(spec); return { changed: true, application: 'applied', stage: 'install', target: spec } },
  }
  const ask = fakeAsk()
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: ask, profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  assert.match(result.text, /安装完成/)
  assert.equal(calls.installBundle, 2)
  assert.deepEqual(specs, ['dsh-context', '@linxin666/dsh-client-ui-task-board'])
})

test('未安装：弹确认，选【否】则不安装', async () => {
  const manager = fakeManager({ bundles: [] })
  const ask = fakeAsk('否')
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: ask, profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  assert.match(result.text, /已取消/)
  assert.equal(ask.requests.length, 1)
  assert.equal(ask.requests[0].questions[0].id, 'confirm-init')
  assert.equal(manager.calls.installBundle, 0)
})

test('userQuestions.ask 不可用或抛错：不安装', async () => {
  for (const userQuestions of [undefined, {}, { ask: 'not-a-function' }]) {
    const manager = fakeManager({ bundles: [] })
    const handler = createInitCommandHandler({ pluginManager: manager, userQuestions, profileDir: null })
    const result = await handler(invocation())
    assert.equal(result.kind, 'error')
    assert.match(result.text, /确认窗口|不安装/)
    assert.equal(manager.calls.installBundle, 0)
  }
  const manager = fakeManager({ bundles: [] })
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: { ask: async () => { throw new Error('no answerer') } }, profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'error')
  assert.match(result.text, /无法弹出确认窗口/)
  assert.equal(manager.calls.installBundle, 0)
})

test('确认后安装成功：逐个安装并返回版本与 pendingBuilds 提示', async () => {
  const manager = fakeManager({ bundles: [] })
  const ask = fakeAsk('是')
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: ask, profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  assert.match(result.text, /安装完成/)
  assert.match(result.text, /0\.91\.0/)
  assert.match(ask.requests[0].questions[0].question, /dsh-context/)
  assert.match(ask.requests[0].questions[0].question, /任务看板/)
  assert.equal(ask.requests[0].agent.id, 'lead')
  assert.equal(manager.calls.installBundle, 2)
  assert.deepEqual(manager.installedSpecs, ['dsh-context', '@linxin666/dsh-client-ui-task-board'])

  const manager2 = fakeManager({ install: async () => ({ changed: true, application: 'applied', stage: 'install', target: 'dsh-context', pendingBuilds: ['esbuild'] }) })
  const handler2 = createInitCommandHandler({ pluginManager: manager2, userQuestions: fakeAsk('是'), profileDir: null })
  const result2 = await handler2(invocation())
  assert.equal(result2.kind, 'success')
  assert.match(result2.text, /构建脚本待批准/)
  assert.match(result2.text, /esbuild/)
})

test('restart-required：明确告知重启后生效', async () => {
  const manager = fakeManager({ install: async () => ({ changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'install', target: 'dsh-context' }) })
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: fakeAsk('是'), profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  assert.match(result.text, /重启后生效/)
  assert.match(result.text, /不支持热更新/)
})

test('cancelled：报告已回退；overridden：报告未应用且整体为 error', async () => {
  const cancelled = fakeManager({ install: async () => ({ changed: false, application: 'cancelled', stage: 'install', target: 'dsh-context' }) })
  const handler = createInitCommandHandler({ pluginManager: cancelled, userQuestions: fakeAsk('是'), profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  assert.match(result.text, /已取消，变更已回退/)

  const overridden = fakeManager({ install: async () => ({ changed: true, application: 'overridden', stage: 'install', target: 'dsh-context' }) })
  const handler2 = createInitCommandHandler({ pluginManager: overridden, userQuestions: fakeAsk('是'), profileDir: null })
  const result2 = await handler2(invocation())
  assert.equal(result2.kind, 'error')
  assert.match(result2.text, /未应用/)
})

test('failed：按 ManagementError.code 与 packageResult.kind 给出中文说明', async () => {
  const cases = [
    [{ error: { code: 'incompatible-version' } }, /不兼容/],
    [{ error: { code: 'not-bundle' } }, /不是 DSH 插件包/],
    [{ error: { code: 'invalid-spec' } }, /安装规格无效/],
    [{ error: { code: 'already-installed' } }, /已安装/],
    [{ error: { code: 'operation-error', diagnostic: 'pnpm exploded' }, packageResult: { exitCode: 1, output: '', truncated: false, logPath: 'C:/log/pnpm.log', kind: 'pnpm-missing' } }, /未找到 pnpm/],
    [{ error: { code: 'operation-error', diagnostic: 'boom' }, packageResult: { exitCode: 1, output: '', truncated: false, logPath: 'C:/log/pnpm.log', kind: 'network' } }, /网络不可达/],
    [{}, /安装失败/],
  ]
  for (const [patch, pattern] of cases) {
    const manager = fakeManager({ install: async () => ({ changed: false, application: 'failed', stage: 'install', target: 'dsh-context', ...patch }) })
    const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: fakeAsk('是'), profileDir: null })
    const result = await handler(invocation())
    // Both targets install; a failure on the first makes the whole reply an error
    // while the per-target Chinese explanation still appears in the text.
    assert.equal(result.kind, 'error')
    assert.match(result.text, pattern)
    if (patch.packageResult?.logPath) assert.match(result.text, /pnpm\.log/)
  }
})

test('installBundle 抛出意外异常：兜底错误信息', async () => {
  const manager = fakeManager({ install: async () => { throw new Error('host exploded') } })
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: fakeAsk('是'), profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'error')
  assert.match(result.text, /安装失败/)
  assert.match(result.text, /host exploded/)
})

test('第二个目标失败：第一个仍逐条报告，整体为 error', async () => {
  let count = 0
  const manager = fakeManager({ install: async spec => {
    count++
    if (spec.startsWith('@linxin666/dsh-client-ui-task-board')) {
      return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'incompatible-version' } }
    }
    return { changed: true, application: 'applied', stage: 'install', target: spec, version: '0.91.0' }
  } })
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: fakeAsk('是'), profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'error')
  assert.match(result.text, /dsh-context.*安装完成/)
  assert.match(result.text, /任务看板.*不兼容/)
  // Bare name + both fallback pins fail for the task board.
  assert.equal(count, 4)
})

test('裸名 incompatible-version：自动降级到已知兼容 pinned 版本重试', async () => {
  // 复现宿主机制：裸名安装解析 registry latest（可能要求更高的 DSH 运行时），
  // 宿主先下载后校验，直接以 incompatible-version 拒绝。handler 应逐个尝试
  // INIT_FALLBACK_PINS 中该目标的已知兼容版本。
  const specs = []
  const manager = fakeManager({ install: async spec => {
    specs.push(spec)
    if (spec === 'dsh-context') {
      return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'incompatible-version' } }
    }
    return { changed: true, application: 'applied', stage: 'install', target: spec, version: spec.includes('@') ? spec.split('@')[1] : '0.91.1' }
  } })
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: fakeAsk('是'), profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  // dsh-context: bare name failed, then fell back to the pin; task board: bare name succeeded, no retry.
  assert.deepEqual(specs, ['dsh-context', 'dsh-context@0.90.1', '@linxin666/dsh-client-ui-task-board'])
  assert.match(result.text, /上下文仪表盘.*安装完成.*0\.90\.1/)
  assert.match(result.text, /已自动降级到兼容版本/)
  assert.match(result.text, /任务看板.*安装完成/)
})

test('看板第一个 pin 不兼容：继续尝试第二个 pin（老 DSH 降级链）', async () => {
  // 复现新机器场景：registry latest 要求 0.2.3-alpha.4，0.4.20 覆盖
  // 0.2.2-rc.3，但宿主是 0.2.1-rc.3 时只有 0.4.14 兼容，重试循环应走完两个 pin。
  const specs = []
  const manager = fakeManager({ install: async spec => {
    specs.push(spec)
    if (spec === '@linxin666/dsh-client-ui-task-board' || spec.endsWith('@0.4.20')) {
      return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'incompatible-version' } }
    }
    return { changed: true, application: 'applied', stage: 'install', target: spec, version: spec.includes('@') ? spec.split('@').pop() : '0.4.24' }
  } })
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: fakeAsk('是'), profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'success')
  // dsh-context installs first (bare name succeeds); the board then walks its pin chain.
  assert.deepEqual(specs, [
    'dsh-context',
    '@linxin666/dsh-client-ui-task-board',
    '@linxin666/dsh-client-ui-task-board@0.4.20',
    '@linxin666/dsh-client-ui-task-board@0.4.14',
  ])
  assert.match(result.text, /任务看板.*安装完成.*0\.4\.14/)
  assert.match(result.text, /已自动降级到兼容版本/)
})

test('全部候选版本都不兼容：如实报告失败，不无限重试', async () => {
  const specs = []
  const manager = fakeManager({ install: async spec => {
    specs.push(spec)
    return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'incompatible-version' } }
  } })
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: fakeAsk('是'), profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'error')
  // dsh-context: bare + one pin; task board: bare + two pins — then stop.
  assert.deepEqual(specs, [
    'dsh-context',
    'dsh-context@0.90.1',
    '@linxin666/dsh-client-ui-task-board',
    '@linxin666/dsh-client-ui-task-board@0.4.20',
    '@linxin666/dsh-client-ui-task-board@0.4.14',
  ])
  assert.match(result.text, /不兼容/)
  assert.equal(specs.length, 5)
})

test('其他失败码（如网络）不触发降级重试', async () => {
  const specs = []
  const manager = fakeManager({ install: async spec => {
    specs.push(spec)
    return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'operation-error' }, packageResult: { kind: 'network' } }
  } })
  const handler = createInitCommandHandler({ pluginManager: manager, userQuestions: fakeAsk('是'), profileDir: null })
  const result = await handler(invocation())
  assert.equal(result.kind, 'error')
  assert.deepEqual(specs, ['dsh-context', '@linxin666/dsh-client-ui-task-board'])
  assert.match(result.text, /网络不可达/)
})
