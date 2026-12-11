import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createCommitCommandHandler, collectGitChanges, createReviewCommandHandler, createTeamCommandHandler, formatChangeListHint, parseCommitInvocation, parseTeamInvocation } from '../src/commands.js'
import { formatCommitMessage } from '../src/changes/commit.js'
import { apply as applyMain } from '../index.js'
import { apply as applyCommit } from '../commit-plugin.js'
import { apply as applyTeam } from '../team-plugin.js'
import { createCommandAuth } from '../src/command-auth.js'

// Mirror the three independent capability rows declared by the bundle:
// 影响分析 (devflow) / 代码提交 (devflow-commit) / 多 agent 协作 (devflow-team).
function apply(ctx, config = {}) {
  applyMain(ctx, config)
  applyCommit(ctx, config)
  applyTeam(ctx, config)
}

test('解析中文粘连形式：需求开发BASE3.2.1', () => {
  assert.deepEqual(parseCommitInvocation('需求开发BASE3.2.1'), {
    type: 'feature',
    id: 'BASE3.2.1',
    summaryHint: '',
  })
  assert.deepEqual(parseCommitInvocation('需求修改 BASE3.2.1 调整分页默认值'), {
    type: 'change',
    id: 'BASE3.2.1',
    summaryHint: '调整分页默认值',
  })
  assert.deepEqual(parseCommitInvocation('缺陷修复BASE3.2.1'), {
    type: 'bugfix',
    id: 'BASE3.2.1',
    summaryHint: '',
  })
})

test('解析需求变更与 devflow-commit 前缀', () => {
  assert.deepEqual(parseCommitInvocation('需求变更 BASE3.1.1'), {
    type: 'change',
    id: 'BASE3.1.1',
    summaryHint: '',
  })
  assert.deepEqual(parseCommitInvocation('需求变更BASE3.1.1 调整按钮文案'), {
    type: 'change',
    id: 'BASE3.1.1',
    summaryHint: '调整按钮文案',
  })
  assert.deepEqual(parseCommitInvocation('/devflow-commit 需求变更 BASE3.1.1'), {
    type: 'change',
    id: 'BASE3.1.1',
    summaryHint: '',
  })
})

test('解析英文形式、# 前缀与命令前缀', () => {
  assert.deepEqual(parseCommitInvocation('feature BASE3.2.1 新增分页'), {
    type: 'feature',
    id: 'BASE3.2.1',
    summaryHint: '新增分页',
  })
  assert.deepEqual(parseCommitInvocation('/devflow_commit change#BASE3.2.1 调整样式'), {
    type: 'change',
    id: 'BASE3.2.1',
    summaryHint: '调整样式',
  })
})

test('非法类型、编号与空输入', () => {
  assert.match(parseCommitInvocation('hotfix BASE3.2.1').error, /无法识别/)
  assert.match(parseCommitInvocation('feature').error, /缺少需求编号/)
  assert.match(parseCommitInvocation('feature ../hack').error, /需求编号不合法/)
  assert.match(parseCommitInvocation('').error, /用法/)
})

test('提交信息支持点号编号与中文类型', () => {
  assert.equal(
    formatCommitMessage({ type: '需求开发', id: 'BASE3.2.1', summary: '新增分页' }),
    'feature#BASE3.2.1 新增分页',
  )
})

test('命令 handler 注入 Agent 提示并保留确认要求', async () => {
  const messages = []
  const handler = createCommitCommandHandler()
  const result = await handler({
    rawInput: 'feature BASE3.2.1 修复白屏',
    agent: { steer: message => messages.push(message) },
  })
  assert.equal(result.kind, 'success')
  assert.equal(messages.length, 1)
  const text = messages[0].content[0].text
  assert.match(text, /feature（需求开发）/)
  assert.match(text, /BASE3.2.1/)
  assert.match(text, /修复白屏/)
  assert.match(text, /不要传 confirmed:true/)
})

test('handler 解析失败时不启动 Agent', async () => {
  let called = false
  const result = await createCommitCommandHandler()({
    rawInput: 'feature',
    agent: { steer: () => { called = true } },
  })
  assert.equal(result.kind, 'error')
  assert.equal(called, false)
})

test('缺编号时回复附带 Git 变更清单辅助选编号', async () => {
  const messages = []
  const collectChanges = async () => ({
    changes: [
      { path: 'src/commands.js', changeType: 'modified' },
      { path: 'test/commit-command.test.js', changeType: 'modified' },
      { path: 'src/new-file.js', changeType: 'added' },
      { path: 'src/old-file.js', changeType: 'deleted' },
    ],
    note: null,
  })
  const result = await createCommitCommandHandler(undefined, { collectChanges })({
    rawInput: 'feature',
    agent: { steer: message => messages.push(message) },
  })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /缺少需求编号/)
  assert.match(result.text, /当前 Git 变更（4 个文件）/)
  assert.match(result.text, /- src\/commands\.js（修改）/)
  assert.match(result.text, /- src\/new-file\.js（新增）/)
  assert.match(result.text, /- src\/old-file\.js（删除）/)
  // 清单只是回复辅助，不注入 Agent 提示
  assert.equal(messages.length, 0)
})

test('无参数发送命令时同样附上变更清单', async () => {
  const collectChanges = async () => ({ changes: [{ path: 'README.md', changeType: 'modified' }], note: null })
  const result = await createCommitCommandHandler(undefined, { collectChanges })({
    rawInput: '/devflow-commit',
    agent: { steer: () => {} },
  })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /用法/)
  assert.match(result.text, /- README\.md（修改）/)
})

test('工作区没有变更时提示无可提交变更', async () => {
  const collectChanges = async () => ({ changes: [], note: null })
  for (const rawInput of ['feature', '/devflow-commit']) {
    const result = await createCommitCommandHandler(undefined, { collectChanges })({
      rawInput,
      agent: { steer: () => {} },
    })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /当前工作区无可提交变更/)
    assert.doesNotMatch(result.text, /当前 Git 变更（\d+ 个文件）/)
  }
})

test('变更清单读取失败时不阻断命令，也不编造清单', async () => {
  const collectChanges = async () => ({ changes: null, note: 'not a git repository' })
  const result = await createCommitCommandHandler(undefined, { collectChanges })({
    rawInput: 'feature',
    agent: { steer: () => {} },
  })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /缺少需求编号/)
  assert.match(result.text, /not a git repository/)
})

test('提供了编号时不再附变更清单', async () => {
  const collectChanges = async () => ({ changes: [{ path: 'src/a.js', changeType: 'modified' }], note: null })
  const result = await createCommitCommandHandler(undefined, { collectChanges })({
    rawInput: 'feature BASE3.2.1',
    agent: { steer: () => {} },
  })
  assert.equal(result.kind, 'success')
  assert.doesNotMatch(result.text ?? '', /当前 Git 变更/)
})

test('formatChangeListHint 超过上限时截断并注明剩余数量', () => {
  const changes = Array.from({ length: 25 }, (_, i) => ({ path: `f${i}.js`, changeType: 'modified' }))
  const hint = formatChangeListHint({ changes })
  assert.match(hint, /当前 Git 变更（25 个文件）/)
  assert.match(hint, /（另 5 个未列出）/)
  assert.equal((hint.match(/^- /gm) ?? []).length, 20)
})

test('formatChangeListHint 无法读取变更时只给说明不给清单', () => {
  assert.equal(formatChangeListHint({ changes: null }), null)
  assert.equal(formatChangeListHint({ changes: null, note: 'git 不可用' }), '（变更清单：git 不可用）')
})

test('collectGitChanges 解析 git status --porcelain -z 输出', async () => {
  const statusZ = [
    ' M src/commands.js',
    '?? new-file.js',
    'D  gone.js',
    'R  new.js\0old.js',
  ].join('\0')
  const { changes, note } = await collectGitChanges({
    runner: async () => ({ code: 0, stdout: statusZ, stderr: '' }),
  })
  assert.equal(note, null)
  assert.deepEqual(changes, [
    { path: 'src/commands.js', changeType: 'modified' },
    { path: 'new-file.js', changeType: 'added' },
    { path: 'gone.js', changeType: 'deleted' },
    { path: 'new.js', oldPath: 'old.js', changeType: 'renamed' },
  ])
})

test('collectGitChanges 在 git 失败时返回可读说明', async () => {
  const { changes, note } = await collectGitChanges({
    runner: async () => ({ code: 128, stdout: '', stderr: 'fatal: not a git repository' }),
  })
  assert.equal(changes, null)
  assert.match(note, /fatal: not a git repository/)
})

test('review handler 注入 impact_analyze 提示', async () => {
  const messages = []
  const result = await createReviewCommandHandler()({
    rawInput: 'src/components/Button.vue',
    agent: { steer: message => messages.push(message) },
  })
  assert.equal(result.kind, 'success')
  assert.equal(messages.length, 1)
  const text = messages[0].content[0].text
  assert.match(text, /impact_analyze/)
  assert.match(text, /src\/components\/Button\.vue/)
})

test('review handler 要求先确认工作区确有改动，没有就不硬跑', async () => {
  const messages = []
  await createReviewCommandHandler()({
    rawInput: '',
    agent: { steer: message => messages.push(message) },
  })
  const text = messages[0].content[0].text
  assert.match(text, /先确认工作区确实有未提交改动/)
  assert.match(text, /没有可分析的变更/)
  assert.match(text, /noChanges/)
})

test('review skill 的 whenToUse 限定为「确实改过代码」，纯分析不加载', () => {
  const skills = []
  apply({ tools: { register: () => {} }, get: name => (name === 'skills' ? { register: skill => skills.push(skill) } : undefined) }, {})
  const review = skills.find(skill => skill.name === 'devflow-review')
  assert.ok(review)
  assert.match(review.whenToUse, /确实改动过代码/)
  assert.match(review.whenToUse, /纯分析/)
  assert.match(review.content, /有没有落盘的文件修改/)
})

test('注册唯一的 /devflow-commit 指令并注册四个工具', () => {
  const tools = []
  const commands = []
  const skills = []
  apply({
    tools: { register: (tool, options) => tools.push({ tool, options }) },
    get: name => {
      if (name === 'commands') return { register: definition => commands.push(definition) }
      if (name === 'skills') return { register: skill => skills.push(skill) }
      return undefined
    },
  }, {})
  assert.ok(tools.some(entry => entry.tool.name === 'impact_analyze'))
  assert.ok(tools.some(entry => entry.tool.name === 'devflow_commit'))
  assert.ok(tools.some(entry => entry.tool.name === 'devflow_team'))
  assert.ok(tools.some(entry => entry.tool.name === 'devflow_result'))
  assert.equal(commands.length, 4)
  assert.deepEqual(
    commands.map(command => command.name).sort(),
    ['devflow-commit', 'devflow-init', 'devflow-review', 'devflow-team'],
  )
  assert.ok(commands.some(command => command.name === 'devflow-review'))
  assert.ok(commands.some(command => command.name === 'devflow-team'))
  assert.ok(commands.some(command => command.name === 'devflow-init'))
  const commit = commands.find(command => command.name === 'devflow-commit')
  assert.ok(commit)
  assert.match(commit.input.hint, /需求开发/)
  // commands 服务校验 input.hint 非空：空字符串会让整行加载失败
  // （diagnostic: command "…" input hint must not be empty），连带同行的
  // 其他命令一起消失。所有命令的 hint 必须是非空字符串。
  for (const command of commands) {
    assert.equal(typeof command.input?.hint, 'string', `${command.name} 缺少 input.hint`)
    assert.ok(command.input.hint.length > 0, `${command.name} 的 input.hint 不能为空`)
  }
  // 批次 3（B9）：团队手册拆成判档（devflow-team）与派发（devflow-team-dispatch）两个 skill
  assert.deepEqual(skills.map(skill => skill.name).sort(), ['devflow-commit', 'devflow-review', 'devflow-team', 'devflow-team-dispatch'])
  assert.ok(skills.every(skill => skill.source === 'runtime'))
  const dispatch = skills.find(skill => skill.name === 'devflow-team-dispatch')
  assert.ok(dispatch, '应注册 devflow-team-dispatch skill')
  assert.match(dispatch.content, /record-external-outcome/, '派发手册应含回填动作')
  assert.match(dispatch.content, /send_message 续聊/, '派发手册应含暖会话返工')
  // 批次 4：派发手册带回填两条固定约定与失控止损
  assert.match(dispatch.content, /轮次：/, '派发手册应写明回填 summary 固定带轮次字段')
  assert.match(dispatch.content, /git status/, '派发手册应写明回填前核对工作区变更')
  assert.match(dispatch.content, /1\.5 倍/, '派发手册应写明超预算 1.5 倍才可 interrupt')
})

test('devflow_commit 与 devflow_team 带 when 门控，impact_analyze 不门控', () => {
  const tools = new Map()
  apply({
    tools: { register: (tool, options) => tools.set(tool.name, options) },
    get: () => undefined,
  }, {})
  assert.equal(typeof tools.get('devflow_commit')?.when, 'function')
  assert.equal(typeof tools.get('devflow_team')?.when, 'function')
  assert.equal(tools.get('impact_analyze')?.when, undefined)
})

test('门控在没有 agentPresets 服务时放行（fail-open）', () => {
  const tools = new Map()
  apply({
    tools: { register: (tool, options) => tools.set(tool.name, options) },
    get: () => undefined,
  }, {})
  const gate = tools.get('devflow_commit').when
  assert.equal(gate({ agent: { session: { id: 's1' } } }), true)
  assert.equal(gate({ agent: undefined }), true)
})

test('门控按会话预设隐藏 devflow_commit', () => {
  const tools = new Map()
  const selected = new Map([
    ['orchestrator', 'liangshen'],
    ['developer', 'devflow-developer'],
    ['reviewer', 'devflow-reviewer'],
    ['plain', 'standard'],
    ['legacy', null],
  ])
  apply({
    tools: { register: (tool, options) => tools.set(tool.name, options) },
    get: name => name === 'agentPresets'
      ? { presetForSession: session => selected.get(session.id) }
      : undefined,
  }, {})
  const gate = tools.get('devflow_commit').when
  assert.equal(gate({ agent: { session: { id: 'orchestrator' } } }), true)
  assert.equal(gate({ agent: { session: { id: 'developer' } } }), false)
  assert.equal(gate({ agent: { session: { id: 'reviewer' } } }), false)
  assert.equal(gate({ agent: { session: { id: 'plain' } } }), true)
  assert.equal(gate({ agent: { session: { id: 'legacy' } } }), true)
  // 角色子 agent 不能再起一套卡树
  const teamGate = tools.get('devflow_team').when
  assert.equal(teamGate({ agent: { session: { id: 'orchestrator' } } }), true)
  assert.equal(teamGate({ agent: { session: { id: 'developer' } } }), false)
  assert.equal(teamGate({ agent: { session: { id: 'reviewer' } } }), false)
  assert.equal(teamGate({ agent: { session: { id: 'plain' } } }), true)
})

test('门控在查预设抛错时放行（fail-open）', () => {
  const tools = new Map()
  apply({
    tools: { register: (tool, options) => tools.set(tool.name, options) },
    get: name => name === 'agentPresets'
      ? { presetForSession: () => { throw new Error('boom') } }
      : undefined,
  }, {})
  const gate = tools.get('devflow_commit').when
  assert.equal(gate({ agent: { session: { id: 's1' } } }), true)
})

test('解析 /devflow-team：裸需求、显式档位与错误输入', () => {
  assert.deepEqual(parseTeamInvocation('加登录页'), { requirement: '加登录页' })
  assert.deepEqual(parseTeamInvocation('P2 加登录页'), { pipeline: 'P2', requirement: '加登录页' })
  assert.deepEqual(parseTeamInvocation('/devflow-team p2 加登录页'), { pipeline: 'P2', requirement: '加登录页' })
  assert.match(parseTeamInvocation('').error, /用法/)
  assert.match(parseTeamInvocation('P2').error, /缺少需求原文/)
})

test('team handler 注入判档与建卡提示', async () => {
  const messages = []
  const result = await createTeamCommandHandler()({
    rawInput: 'P2 加登录页',
    agent: { steer: message => messages.push(message) },
  })
  assert.equal(result.kind, 'success')
  const text = messages[0].content[0].text
  assert.match(text, /加登录页/)
  assert.match(text, /P2/)
})

test('team handler 未带档位时要求先判档', async () => {
  const messages = []
  await createTeamCommandHandler()({
    rawInput: '加登录页',
    agent: { steer: message => messages.push(message) },
  })
  const text = messages[0].content[0].text
  assert.match(text, /判档/)
})

test('team handler 空输入时不启动 Agent', async () => {
  let called = false
  const result = await createTeamCommandHandler()({
    rawInput: '',
    agent: { steer: () => { called = true } },
  })
  assert.equal(result.kind, 'error')
  assert.equal(called, false)
})

test('devflow-team skill 的 whenToUse 限定为「用户显式发起」', () => {
  const skills = []
  apply({ tools: { register: () => {} }, get: name => (name === 'skills' ? { register: skill => skills.push(skill) } : undefined) }, {})
  const team = skills.find(skill => skill.name === 'devflow-team')
  assert.ok(team)
  assert.match(team.whenToUse, /显式发起/)
  assert.match(team.content, /用户直接给需求 ≠ 要建卡/)
  assert.match(team.content, /\/devflow-team/)
})

test('系统提示写明多 agent 协作只由 /devflow-team 触发', () => {
  // PROMPT_TEXT is not exported; assert through the tool description, which
  // carries the same trigger rule.
  const tools = new Map()
  const skills = []
  apply({
    tools: { register: (tool, options) => tools.set(tool.name, { tool, options }) },
    get: name => (name === 'skills' ? { register: skill => skills.push(skill) } : undefined),
  }, {})
  assert.match(tools.get('devflow_team').tool.description, /只在用户显式发起/)
  assert.match(tools.get('devflow_team').tool.description, /\/devflow-team/)
})

test('devflow prompt section 按 preset 收敛：角色预设得到空文本（验证批次 §5-2）', () => {
  const sections = new Map()
  const selected = new Map([
    ['orchestrator', 'liangshen'],
    ['analyst', 'devflow-analyst'],
    ['developer', 'devflow-developer'],
    ['reviewer', 'devflow-reviewer'],
    ['tester', 'devflow-tester'],
    ['plain', 'standard'],
    ['legacy', null],
  ])
  apply({
    tools: { register: () => {} },
    get: name => {
      if (name === 'systemPrompt') return { section: section => sections.set(section.name, section) }
      if (name === 'agentPresets') return { presetForSession: session => selected.get(session.id) }
      return undefined
    },
  }, {})
  const section = sections.get('devflow')
  assert.ok(section, 'devflow prompt section should register')
  assert.equal(section.order, 52)
  assert.equal(typeof section.text, 'function', 'text must be a per-assembly callback')
  // 角色预设：空文本（不付编排规则的成本）
  for (const id of ['analyst', 'developer', 'reviewer', 'tester']) {
    assert.equal(section.text({ agent: { session: { id } } }), '', `${selected.get(id)} must not receive PROMPT_TEXT`)
  }
  // 主控与普通会话：完整文本
  assert.equal(section.text({ agent: { session: { id: 'orchestrator' } } }).length > 100, true, 'orchestrator keeps PROMPT_TEXT')
  assert.equal(section.text({ agent: { session: { id: 'plain' } } }).length > 100, true, 'standard sessions keep PROMPT_TEXT')
  assert.equal(section.text({ agent: { session: { id: 'legacy' } } }).length > 100, true, 'preset-free sessions keep PROMPT_TEXT (fail-open)')
})

test('devflow prompt section 查不到预设时保持文本（fail-open）', () => {
  const sections = new Map()
  apply({
    tools: { register: () => {} },
    get: name => {
      if (name === 'systemPrompt') return { section: section => sections.set(section.name, section) }
      // agentPresets 服务缺失 → presetOfAgent 返回 undefined → 保留文本
      return undefined
    },
  }, {})
  const section = sections.get('devflow')
  assert.equal(section.text({ agent: { session: { id: 's1' } } }).length > 100, true)
  assert.equal(section.text({ agent: undefined }).length > 100, true)
})

function registrationContext() {
  const tools = new Map()
  const commands = new Map()
  const skills = new Map()
  const sections = new Map()
  const context = {
    tools: { register: (tool, options) => tools.set(tool.name, { tool, options }) },
    get: name => {
      if (name === 'commands') return { register: row => commands.set(row.name, row) }
      if (name === 'skills') return { register: row => skills.set(row.name, row) }
      if (name === 'systemPrompt') return { section: row => sections.set(row.name, row) }
      return undefined
    },
  }
  return { context, tools, commands, skills, sections }
}

test('关闭独立提交插件不影响 impact/team，也不残留提交注册', () => {
  const { context, tools, commands, skills, sections } = registrationContext()
  applyMain(context)
  applyTeam(context)
  applyCommit(context, { enabled: false })
  assert.deepEqual([...tools.keys()].sort(), ['devflow_result', 'devflow_team', 'impact_analyze'])
  assert.deepEqual([...commands.keys()].sort(), ['devflow-init', 'devflow-review', 'devflow-team'])
  assert.equal(skills.has('devflow-commit'), false)
  assert.equal(sections.has('devflow-commit'), false)
  assert.doesNotMatch(sections.get('devflow').text(), /devflow_commit/)
})

test('主插件关闭时提交插件仍能独立注册且保留角色门控', () => {
  const { context, tools, commands, skills, sections } = registrationContext()
  applyMain(context, { enabled: false })
  applyCommit(context)
  assert.deepEqual([...tools.keys()], ['devflow_commit'])
  assert.deepEqual([...commands.keys()], ['devflow-commit'])
  assert.deepEqual([...skills.keys()], ['devflow-commit'])
  assert.deepEqual([...sections.keys()], ['devflow-commit'])
  assert.match(sections.get('devflow-commit').text(), /只有用户显式发送斜杠指令/)
  context.get = name => name === 'agentPresets'
    ? { presetForSession: session => session.id }
    : undefined
  for (const id of ['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester']) {
    const agent = { session: { id } }
    assert.equal(tools.get('devflow_commit').options.when({ agent }), false)
    assert.equal(sections.get('devflow-commit').text({ agent }), '')
  }
})

test('提交入口提示统一限定为显式斜杠指令，不接受自然语言提交', () => {
  const { context, tools, skills, sections } = registrationContext()
  apply(context)
  const commit = skills.get('devflow-commit')
  const texts = [
    tools.get('devflow_commit').tool.description,
    commit.whenToUse,
    commit.content,
    sections.get('devflow-commit').text(),
    skills.get('devflow-team-dispatch').content,
    skills.get('devflow-review').content,
    readFileSync(new URL('../src/presets.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../README.md', import.meta.url), 'utf8'),
  ]
  for (const text of texts) {
    assert.match(text, /显式发送.*斜杠指令|显式发送斜杠指令/)
    assert.match(text, /\/devflow-commit/)
    assert.doesNotMatch(text, /\/devflow_commit/)
    assert.match(text, /普通聊天提及“提交”/)
    assert.match(text, /自然语言要求提交但没有/)
    assert.doesNotMatch(text, /用户明确要求提交时|用户明确说“提交”|用户明确要求"提交"/)
  }
})

test('普通聊天提及提交或自然语言请求没有指令时不注入提交提示', async () => {
  for (const rawInput of ['提交', '这个提交按钮怎么改', '请提交当前改动', '请提交 feature BASE3.2.1', '这里讨论 /devflow-commit feature BASE3.2.1 的用法']) {
    const messages = []
    const result = await createCommitCommandHandler()({ rawInput, agent: { steer: message => messages.push(message) } })
    assert.equal(result.kind, 'error', rawInput)
    assert.equal(messages.length, 0, rawInput)
  }
})

test('唯一公开的 /devflow-commit 指令注入提示并保留确认及回退流程', async () => {
  const messages = []
  const result = await createCommitCommandHandler()({
    rawInput: '/devflow-commit feature BASE3.2.1 新增分页',
    agent: { steer: message => messages.push(message) },
  })
  assert.equal(result.kind, 'success')
  assert.equal(messages.length, 1)
  const text = messages[0].content[0].text
  assert.match(text, /显式斜杠指令/)
  assert.match(text, /不要传 confirmed:true/)
  assert.match(text, /needsConfirmation/)
  assert.match(text, /无法弹窗，本次不提交/)
  assert.match(text, /选择【否】则结束本次提交/)
})

test('宿主命令授权只对同一 Agent 生效，消费后拒绝重放', async () => {
  const { context, tools, commands } = registrationContext()
  const get = context.get
  let boardReads = 0
  context.get = name => {
    if (name !== 'taskBoard') return get(name)
    boardReads++
    return undefined
  }
  apply(context)
  const team = tools.get('devflow_team').tool
  const commit = tools.get('devflow_commit').tool
  const messages = []
  const agent = { steer: message => messages.push(message) }
  const exec = { agent }
  await assert.rejects(team.execute({ requirement: '加登录页', pipeline: 'P2' }, exec), /未授权/)
  await assert.rejects(commit.execute({ type: 'feature', id: 'BASE3.2.1', confirmed: true }, exec), /未授权/)
  assert.equal(boardReads, 0)
  const handler = commands.get('devflow-team').handler
  assert.equal((await handler({ rawInput: 'P2 加登录页', agent })).kind, 'error')
  assert.equal(messages.length, 0)
  assert.equal((await handler({ commandId: 'host-command', rawInput: ' P2 加登录页', agent })).kind, 'success')
  const commandToken = messages[0].content[0].text.match(/commandToken: '([^']+)'/)[1]
  await assert.rejects(team.execute({ commandToken }, { agent: {} }), /未授权/)
  const result = await team.execute({ commandToken, pipeline: 'P4' }, exec)
  // 看板缺失已降级为本地账本（boardReads 仍 > 0 证明解析器查过 taskBoard）；
  // 该 exec 没有会话，建卡在会话检查处停下。
  assert.equal(result.reason, 'session-unavailable')
  assert.ok(boardReads > 0)
  await assert.rejects(team.execute({ commandToken }, exec), /未授权/)
})

test('续建必须从斜杠命令指定原根卡和档位', () => {
  assert.deepEqual(parseTeamInvocation(' P4 --root root-123'), { pipeline: 'P4', rootTaskId: 'root-123' })
  assert.ok(parseTeamInvocation('--root root-123').error)
})

test('恢复授权绑定原根卡和恢复意图，不接受模型改档或普通授权升级', async () => {
  const { context, tools, commands } = registrationContext()
  const get = context.get
  let creates = 0
  const board = {
    snapshot: () => ({ tasks: [{ id: 'root-123', tags: [{ name: 'DevFlow' }, { name: 'P2' }], executions: [] }] }),
    registerExtension() {},
    apply() { creates++; throw new Error('Create denied') },
  }
  context.get = name => name === 'taskBoard' ? board : get(name)
  context.tools.get = () => ({})
  applyMain(context)
  applyTeam(context)
  const tool = tools.get('devflow_team').tool
  assert.equal(tool.parameters.required.includes('pipeline'), false)
  const messages = []
  const agent = { session: { id: 'owner' }, steer: message => messages.push(message) }
  const handler = commands.get('devflow-team').handler
  const token = () => messages.at(-1).content[0].text.match(/commandToken: '([^']+)'/)[1]
  assert.equal((await handler({ rawInput: '--resume root-123', agent })).kind, 'error')
  assert.equal((await handler({ commandId: 'host', rawInput: '--resume root-123', agent })).kind, 'success')
  assert.match(messages.at(-1).content[0].text, /不新建卡/)
  const resumed = await tool.execute({ commandToken: token(), rootTaskId: 'forged', pipeline: 'P4', resume: false }, { agent })
  assert.equal(resumed.reason, 'resume-refused')
  assert.match(resumed.message, /没有运行中的检查点/)
  assert.equal(creates, 0)
  await handler({ commandId: 'host', rawInput: 'P2 Change feature', agent })
  const created = await tool.execute({ commandToken: token(), resume: true, rootTaskId: 'root-123' }, { agent })
  assert.equal(created.reason, 'board-refused')
  assert.equal(creates, 1)
})

test('多 agent 协作单元只挂载会话防重复执行拦截，不挂载看板自动展开入口', () => {
  const { context } = registrationContext()
  let registered = 0
  context.inject = (services, callback) => {
    if (!services.includes('taskBoard')) return
    callback({ taskBoard: { apply() {}, registerExtension(extension) {
      assert.equal(extension.id, 'devflow-session')
      registered++
    } } })
  }
  applyTeam(context)
  assert.equal(registered, 1)
})

test('提交授权绑定类型和编号，不能把模型的确认参数传给执行器', async () => {
  const { context, tools, commands } = registrationContext()
  applyCommit(context)
  const tool = tools.get('devflow_commit').tool
  assert.equal(Object.hasOwn(tool.parameters.properties, 'confirmed'), false)
  const handler = commands.get('devflow-commit').handler
  let message
  const agent = { steer: value => { message = value } }
  assert.equal((await handler({ rawInput: 'feature BASE3.2.1', agent })).kind, 'error')
  assert.equal(message, undefined)
  assert.equal((await handler({ commandId: 'host-command', rawInput: ' feature BASE3.2.1', agent })).kind, 'success')
  assert.match(message.content[0].text, /commandToken: '[a-f0-9-]+'/)

  const auth = createCommandAuth('/devflow-commit', (input, parsed) => ({ ...input, ...parsed }))
  const protectedTool = auth.protect({
    parameters: { properties: { confirmed: { type: 'boolean' } }, required: [] },
    execute: input => input,
  })
  const commandToken = auth.issue(agent, { type: 'feature', id: 'BASE3.2.1' })
  assert.deepEqual(await protectedTool.execute({
    commandToken, confirmed: true, type: 'bugfix', id: 'other',
  }, { agent }), { type: 'feature', id: 'BASE3.2.1' })
})

test('三个插件均关闭时不注册任何功能', () => {
  const { context, tools, commands, skills, sections } = registrationContext()
  applyMain(context, { enabled: false })
  applyCommit(context, { enabled: false })
  applyTeam(context, { enabled: false })
  for (const registry of [tools, commands, skills, sections]) assert.equal(registry.size, 0)
})

test('sessionGrant 放行时透传模型参数，不套用旧命令绑定', async () => {
  const auth = createCommandAuth('/devflow-team', (input, parsed) => ({ ...input, forced: parsed.x }), {
    sessionGrant: (args, exec) => exec?.agent?.session?.id === 'owner',
  })
  const tool = auth.protect({
    parameters: { properties: {}, required: [] },
    execute: async input => input,
  })
  const agent = { session: { id: 'owner' } }
  const commandToken = auth.issue(agent, { x: 1 })
  assert.deepEqual(await tool.execute({ commandToken, q: 'a' }, { agent }), { q: 'a', forced: 1 })
  // 令牌已消费：放行路径透传新参数，不套用旧命令解析结果。
  assert.deepEqual(await tool.execute({ commandToken: 'stale', q: 'b' }, { agent }), { q: 'b' })
  // 无活跃协作的会话仍然拒绝。
  await assert.rejects(tool.execute({ commandToken: 'stale', q: 'c' }, { agent: { session: { id: 'other' } } }), /未授权/)
})

test('活跃协作放行：同会话可续用与升档原根卡，跨会话与新建仍被拦', async () => {
  const { context, tools } = registrationContext()
  const rootCard = {
    id: 'root-1',
    title: '原始需求',
    description: '原始需求原文',
    tags: [{ name: 'DevFlow' }, { name: 'P2' }],
    status: 'running',
    executions: [],
    integrations: { 'devflow-session': { active: true, sessionId: 'owner', executionBaseline: 0 } },
  }
  const board = {
    snapshot: () => ({ tasks: [rootCard] }),
    registerExtension() {},
    apply(actionId, action) {
      if (action.kind === 'create') throw new Error('Create denied')
      return { tasks: [rootCard] }
    },
  }
  const get = context.get
  context.get = name => name === 'taskBoard' ? board : get(name)
  context.tools.get = () => ({})
  applyMain(context)
  applyTeam(context)
  const team = tools.get('devflow_team').tool
  const exec = { agent: { session: { id: 'owner' } } }

  // 同一根卡升档续建：授权闸放行（无命令令牌，凭活跃协作），一路走到建卡才被看板夹具拒绝。
  const upgraded = await team.execute({ requirement: '占位', pipeline: 'P4', rootTaskId: 'root-1' }, exec)
  assert.equal(upgraded.ok, false)
  assert.equal(upgraded.reason, 'board-refused')
  assert.match(upgraded.message, /Create denied/)

  // 不带 rootTaskId 的新建仍被 session-busy 拦截，指向活跃根卡。
  const busy = await team.execute({ requirement: '另一条需求', pipeline: 'P2' }, exec)
  assert.equal(busy.ok, false)
  assert.equal(busy.reason, 'session-busy')
  assert.match(busy.message, /root-1/)

  // 其他会话既不能新建，也不能续用同一根卡。
  const other = { agent: { session: { id: 'other' } } }
  await assert.rejects(team.execute({ requirement: '占位', pipeline: 'P2' }, other), /未授权/)
  await assert.rejects(team.execute({ rootTaskId: 'root-1', pipeline: 'P2' }, other), /未授权/)
})
