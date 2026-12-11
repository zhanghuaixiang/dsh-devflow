import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRESET_DEFINITIONS } from '../src/presets.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const patchPath = join(root, 'cordis.patch.yml')
const patchText = readFileSync(patchPath, 'utf8')
const presetsText = readFileSync(join(root, 'src', 'presets.js'), 'utf8')
const teamPluginText = readFileSync(join(root, 'team-plugin.js'), 'utf8')

/**
 * `cordis.patch.yml` is loaded by the DSH Loader, which registers a `!!js` tag.
 * Plain js-yaml rejects it, so mirror just that one scalar tag and treat the
 * expression as inert data: these tests assert declaration structure, never
 * evaluate a guard.
 */
async function loadYaml() {
  const require = createRequire(import.meta.url)
  const candidates = [
    'js-yaml',
    // The plugin workspace has no node_modules; the running profile does.
    process.env.DSH_PROFILE_DIR && join(process.env.DSH_PROFILE_DIR, 'node_modules', 'js-yaml'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      return require(candidate)
    } catch {
      continue
    }
  }
  return undefined
}

const yaml = await loadYaml()
const skip = yaml === undefined ? 'js-yaml is not resolvable from this workspace' : false

function parsePatch() {
  const jsTag = new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar',
    construct: value => ({ js: value }),
  })
  const schema = yaml.DEFAULT_SCHEMA.extend([jsTag])
  return yaml.load(patchText, { schema })
}

const patches = skip ? [] : parsePatch()
const topRows = patches.flatMap(patch => patch.insert)

/**
 * The five role presets are no longer Loader rows: they live in `src/presets.js`
 * and are registered from team-plugin.js through `ctx.agentPresets.register()`.
 * The patch therefore only carries the three user-facing capability rows, and
 * every preset assertion below reads the module, not the YAML.
 */
const ROLES = ['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester']
/**
 * The orchestrator's preset id is the task board's hard-coded `liangshen`: the
 * board force-launches every card that still has unfinished subtasks under that
 * literal id, so the definition must carry it exactly.
 */
const ORCHESTRATOR = 'liangshen'

const presetIds = PRESET_DEFINITIONS.map(preset => preset.id)
const byId = id => PRESET_DEFINITIONS.find(preset => preset.id === id)
/** Presets may nest entry lists inside a `cordis:group`; these tests want them flat. */
const flatten = entries => entries.flatMap(entry => (
  Array.isArray(entry.config) ? [entry, ...flatten(entry.config)] : [entry]
))
const pluginsOf = id => flatten(byId(id).plugins)
const pluginNamed = (id, name) => pluginsOf(id).find(plugin => plugin.name === name)

test('patch 保留原有 devflow Host 行', { skip }, () => {
  const host = topRows.find(row => row.id === 'devflow')
  assert.ok(host, 'missing the `id: devflow` insert row')
  assert.equal(host.name, 'dsh-ics-devflow')
  assert.equal(host.config.maxDepth, 3)
  assert.equal(patches.length, 1, 'the bundle patch is a single insert')
})

test('顶层只有三条能力开关：影响分析 / 代码提交 / 多 agent 协作', { skip }, () => {
  assert.deepEqual(topRows.map(row => row.id), ['devflow', 'devflow-commit', 'devflow-team'])
  // Every Loader row is a Settings switch, so a non-group row here is exactly
  // one toggle. No `cordis:group` wrapper may reappear: a group does not
  // collapse its children in the inventory, it only adds rows.
  assert.ok(topRows.every(row => row.group !== true), 'capability rows must be plain, not grouped')
})

test('提交是可单独禁用的 Host 行，入口在包导出与发布清单中', { skip }, () => {
  const commit = topRows.find(row => row.id === 'devflow-commit')
  assert.ok(commit)
  assert.equal(commit.name, 'dsh-ics-devflow/commit')
  assert.equal(commit.disabled, false)
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./commit'], './commit-plugin.js')
  assert.ok(pkg.files.includes('commit-plugin.js'))
})

test('多 agent 协作是单行插件开关，中英文名与导出齐备', { skip }, () => {
  const team = topRows.find(row => row.id === 'devflow-team')
  assert.ok(team, 'missing the devflow-team capability row')
  assert.equal(team.name, 'dsh-ics-devflow/team')
  assert.notEqual(team.group, true, 'the capability must be a single switch, not a group')
  assert.ok(!Array.isArray(team.config), 'a plain plugin row has no nested row list')

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./team'], './team-plugin.js')
  assert.equal(pkg.exports['./team/locale/*.json'], './locale/team/*.json')
  assert.ok(pkg.files.includes('team-plugin.js'))
  assert.ok(pkg.files.includes('locale/team'))
  const teamTitle = locale => JSON.parse(readFileSync(new URL(import.meta.resolve(`dsh-ics-devflow/team/locale/${locale}.json`)), 'utf8')).meta.title
  assert.equal(teamTitle('zh'), 'DevFlow 多 Agent 协作')
  assert.match(teamTitle('en'), /^DevFlow \S/)
})

test('派发与预设注册收进团队插件行，patch 不再有它们的行', { skip }, () => {
  assert.match(teamPluginText, /PRESET_DEFINITIONS/, 'team-plugin 应引用预设定义')
  assert.match(teamPluginText, /agentPresets/, 'team-plugin 应通过 agentPresets 注册')
  assert.match(teamPluginText, /team-delegation\.js/, 'team-plugin 应承载派发能力')
  const rowNames = topRows.map(row => row.name)
  assert.ok(!rowNames.some(name => name?.includes('/preset/')), 'patch 不再有预设行')
  assert.ok(!rowNames.includes('dsh-ics-devflow/delegation'), 'patch 不再有派发行')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(
    !Object.keys(pkg.exports).some(key => key.startsWith('./preset/')),
    'preset 子路径导出应随 Loader 行一并移除',
  )
  assert.ok(!pkg.files.includes('locale/preset'), 'locale/preset 已不再随包发布')
})

test('声明 5 个预设，id 与顺序符合预期', () => {
  assert.deepEqual(presetIds, [
    ORCHESTRATOR,
    ...ROLES,
  ])
  const orders = PRESET_DEFINITIONS.map(preset => preset.order)
  assert.deepEqual(orders, [...orders].sort((a, b) => a - b), 'preset order must be ascending')
  for (const preset of PRESET_DEFINITIONS) {
    assert.ok(preset.name, `${preset.id} needs a display name`)
    assert.ok(preset.description, `${preset.id} needs a description`)
  }
})

test('每个预设至少挂载 persona 与 compaction', () => {
  for (const id of presetIds) {
    const names = pluginsOf(id).map(plugin => plugin.name)
    assert.ok(names.includes('@deepseek-ai/dsh-persona'), `${id} is missing persona`)
    assert.ok(names.includes('cordis:group'), `${id} is missing the compaction group`)
    assert.ok(pluginsOf(id).length > 2, `${id} mounts too few rows`)
  }
})

test('预设内 plugin id 唯一，name 均可解析', () => {
  for (const id of presetIds) {
    const ids = pluginsOf(id).map(plugin => plugin.id)
    assert.equal(new Set(ids).size, ids.length, `${id} has duplicate plugin ids`)
    for (const plugin of pluginsOf(id)) {
      assert.ok(plugin.id, `${id} has a plugin row without id`)
      assert.ok(
        plugin.name === 'cordis:group' || plugin.name.startsWith('@'),
        `${id}: plugin ${plugin.id} has an unexpected name ${plugin.name}`,
      )
    }
  }
})

test('patch 不再需要 !!js，平台差异改由运行期布尔承担', () => {
  assert.ok(!/!!js/.test(patchText), 'patch 已无 !!js')
  const walk = entries => {
    for (const entry of entries) {
      if ('disabled' in entry) {
        assert.equal(typeof entry.disabled, 'boolean', `${entry.id}: disabled 必须是运行期布尔`)
      }
      if (Array.isArray(entry.config)) walk(entry.config)
    }
  }
  for (const preset of PRESET_DEFINITIONS) walk(preset.plugins)
})

test('只有主控声明 allowedAgentPresets，且取值恰好是四个角色', () => {
  const delegating = presetIds.filter(id => pluginNamed(id, '@deepseek-ai/dsh-tool-subagent'))
  assert.deepEqual(delegating, [ORCHESTRATOR], 'only the orchestrator may delegate')

  const tool = pluginNamed(ORCHESTRATOR, '@deepseek-ai/dsh-tool-subagent')
  assert.deepEqual(tool.config.allowedAgentPresets, ROLES)
  assert.equal(tool.config.provider, 'spawn')
  assert.equal(tool.config.toolName, 'subagent')
})

test('allowedAgentPresets 只引用已声明的预设', () => {
  const declared = new Set(presetIds)
  for (const id of presetIds) {
    const tool = pluginNamed(id, '@deepseek-ai/dsh-tool-subagent')
    for (const referenced of tool?.config?.allowedAgentPresets ?? []) {
      assert.ok(declared.has(referenced), `${id} references undeclared preset ${referenced}`)
      assert.notEqual(referenced, id, `${id} must not allow delegating to itself`)
    }
  }
})

test('角色预设不挂 delegation，委托树只能有一层', () => {
  for (const role of ROLES) {
    const names = pluginsOf(role).map(plugin => plugin.name)
    for (const forbidden of [
      '@deepseek-ai/dsh-tool-subagent',
      '@deepseek-ai/dsh-tool-subagent-control',
      '@deepseek-ai/dsh-workflow-ptc',
      '@deepseek-ai/dsh-tool-workflow',
    ]) {
      assert.ok(!names.includes(forbidden), `${role} must not mount ${forbidden}`)
    }
  }
})

test('只读角色没有 shell 行，也没有写权限', () => {
  for (const role of ['devflow-analyst', 'devflow-reviewer']) {
    const names = pluginsOf(role).map(plugin => plugin.name)
    assert.ok(!names.includes('@deepseek-ai/dsh-tool-pwsh'), `${role} must not mount pwsh`)
    assert.ok(!names.includes('@deepseek-ai/dsh-tool-bash'), `${role} must not mount bash`)
    const fs = pluginNamed(role, '@deepseek-ai/dsh-tool-fs')
    assert.equal(fs.config.write, false, `${role} must not write`)
    assert.equal(fs.config.edit, false, `${role} must not edit`)
    assert.equal(fs.config.applyPatch, false, `${role} must not apply patches`)
    assert.equal(fs.config.read, true, `${role} must still read`)
  }
})

test('测试角色能执行命令但不能写文件', () => {
  const names = pluginsOf('devflow-tester').map(plugin => plugin.name)
  const hasShell = names.includes('@deepseek-ai/dsh-tool-pwsh') || names.includes('@deepseek-ai/dsh-tool-bash')
  assert.ok(hasShell, 'devflow-tester needs a shell to run tests')
  const fs = pluginNamed('devflow-tester', '@deepseek-ai/dsh-tool-fs')
  assert.equal(fs.config.write, false)
  assert.equal(fs.config.edit, false)
  assert.equal(fs.config.applyPatch, false)
})

test('可写角色只有主控与开发，且开发带 shell', () => {
  // tool-fs defaults `write`/`edit` to true, so an omitted key means "can write".
  const writers = presetIds.filter((id) => {
    const fs = pluginNamed(id, '@deepseek-ai/dsh-tool-fs')
    return fs !== undefined && fs.config?.write !== false
  })
  assert.deepEqual(writers, [ORCHESTRATOR, 'devflow-developer'])

  const names = pluginsOf('devflow-developer').map(plugin => plugin.name)
  assert.ok(names.includes('@deepseek-ai/dsh-tool-pwsh'))
  assert.ok(names.includes('@deepseek-ai/dsh-tool-bash'))
  assert.ok(names.includes('@deepseek-ai/dsh-tool-todo'))
})

test('persona 都使用 {{model}} 变量并被 interpolation 覆盖', () => {
  for (const id of presetIds) {
    const persona = pluginNamed(id, '@deepseek-ai/dsh-persona')
    assert.ok(persona.config.prefix.includes('{{model}}'), `${id} persona should mention {{model}}`)
    assert.ok(persona.config.prefix.trim().length > 80, `${id} persona is too thin`)
  }
})

test('developer 瘦身：不挂 tool-web 与 present，todo 不允许并行挂起', () => {
  const names = pluginsOf('devflow-developer').map(plugin => plugin.name)
  assert.ok(!names.includes('@deepseek-ai/dsh-tool-web'), 'developer must not mount tool-web（查文档由主控 fetch 后拼进 prompt）')
  assert.ok(!names.includes('@deepseek-ai/dsh-tool-present'), 'developer must not mount present（产出是文本汇报给主控）')
  const todo = pluginNamed('devflow-developer', '@deepseek-ai/dsh-tool-todo')
  assert.ok(todo, 'developer keeps the todo tool')
  // tool-todo 的 Config 是 required：省略 = 加载失败「缺少必填项」（批次 3 的教训）。
  // 必须显式 false（线性推进），不能只断言"不是 true"——那对 undefined 也放行。
  assert.equal(todo.config?.allowParallelInProgress, false, 'allowParallelInProgress 必须显式声明为 false（required 配置）')
})

test('persona 与 TEAM_ROLES 契约一致：产出清单与引擎接线两边都提', () => {
  // 引擎接线（批次 1）：persona 与卡 prompt 必须同向提示 impact_analyze，
  // 否则一边教用引擎、一边只教 grep，行为会取决于哪份指令后读到。
  const analyst = pluginNamed('devflow-analyst', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(analyst, /impact_analyze\(\{ targets/, 'analyst persona 应含 targets 前瞻')
  const tester = pluginNamed('devflow-tester', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(tester, /impact_analyze/, 'tester persona 应含引擎选测试')
  assert.match(tester, /mustRun/)
  // 验证分工（批次 2）：developer 冒烟、tester 完整，persona 与 budget 文案同向。
  const developer = pluginNamed('devflow-developer', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(developer, /冒烟级验证/, 'developer persona 应限定冒烟级验证')
  assert.match(developer, /完整测试套件由测试角色跑/)
})

test('analyst 承担方案设计：落地范围全景 + 实现方案要点', () => {
  const analyst = pluginNamed('devflow-analyst', '@deepseek-ai/dsh-persona').config.prefix
  // 六段产出，第四段范围全景、第五段方案要点
  assert.match(analyst, /输出固定包含六段/, 'analyst 应为六段产出')
  assert.match(analyst, /落地范围全景/, '第四段：落地范围全景')
  assert.match(analyst, /实现方案要点/, '第五段：实现方案要点（方案设计由 analyst 承担）')

  // 六层必须齐全——漏掉「全局配置」正是范围片面的主因
  for (const layer of ['数据/存储', '接口/契约', '全局配置', '初始化/装配', '界面/交互', '周边']) {
    assert.match(analyst, new RegExp(layer.replace('/', '\\/')), `范围全景缺层：${layer}`)
  }
  // 三层标注与「不许整层跳过」
  assert.match(analyst, /\[本次必做\]/)
  assert.match(analyst, /\[本次不做\+原因\]/)
  assert.match(analyst, /\[不涉及\+依据\]/)
  assert.match(analyst, /不能因为需求原文没提到就排除/, '必须写明：需求没提不代表不需要')
  assert.match(analyst, /逐层/, '必须要求逐层过一遍')

  // 方案要点要落到开发不必再决策
  assert.match(analyst, /接口签名|数据结构/, '方案要点应含数据结构/接口签名')
  assert.match(analyst, /留待开发决定/, '无法确定的部分要显式标注')

  // 交接块要带上必做项，否则下游拿不到范围基准
  assert.match(analyst, /本次必做的层清单/, '交接块应含本次必做的层清单')
})

test('范围完整性闭环：reviewer 对照核对、tester 验收缺位层', () => {
  const reviewer = pluginNamed('devflow-reviewer', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(reviewer, /范围完整性/, 'reviewer 先做范围完整性核对')
  assert.match(reviewer, /落地范围全景/, 'reviewer 对照上游范围全景')
  assert.match(reviewer, /\[本次必做\]/, 'reviewer 只核对必做层')
  assert.match(reviewer, /阻断/, '漏改应为阻断项')

  const tester = pluginNamed('devflow-tester', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(tester, /落地范围全景/, 'tester 对照范围全景')
  assert.match(tester, /配置项缺失或取默认值/, 'tester 须测全局配置缺失场景')
  assert.match(tester, /向后兼容/, '契约变更须测兼容')

  const developer = pluginNamed('devflow-developer', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(developer, /不要沉默跳过/, 'developer 发现范围遗漏不得沉默跳过')
  assert.match(developer, /未做的部分及原因/, '遗漏要写进未做部分')
})

test('判档交主控：新增功能慎用 P2，不硬禁', () => {
  const orchestrator = pluginNamed(ORCHESTRATOR, '@deepseek-ai/dsh-persona').config.prefix
  assert.match(orchestrator, /新增功能类需求慎用 P2/, 'liangshen 应写明新增功能慎用 P2')
  assert.match(orchestrator, /全局配置/, '判据要提到全局配置这类周边层')
  assert.match(orchestrator, /问用户/, '拿不准时应问用户而非硬禁')
  // 没有硬禁：仍允许主控在小改动上选 P2
  assert.ok(!/禁止.*P2/.test(orchestrator), '不应硬禁 P2')
})

test('跨段落一致性：预算分段、P1 无下游、P0/P2 边界', async () => {
  // reviewer 的范围核对需要跳出本次改动读「必做层」，不能与「只读本次改动的文件」并存。
  // 预算文案住在 team.js 的 TEAM_ROLES，不在 persona 里——两边都要查。
  const { TEAM_ROLES } = await import('../src/team.js')
  const budgetOf = preset => TEAM_ROLES.find(role => role.preset === preset).budget
  assert.match(budgetOf('devflow-reviewer'), /允许跳出本次改动/, 'reviewer 预算须授权读必做层的落点，否则与范围核对冲突')
  assert.match(budgetOf('devflow-reviewer'), /范围完整性核对/, 'reviewer 预算应含范围核对阶段')
  // tester 的完整性验证也要有预算出口，且不得因出现审核字样而污染 P4 契约
  assert.match(budgetOf('devflow-tester'), /落地范围全景/, 'tester 预算须给完整性验证留出口')
  assert.ok(!/轻量审核/.test(budgetOf('devflow-tester')), 'tester 通用预算不得含「轻量审核」，否则 P4 也会带上')

  const reviewer = pluginNamed('devflow-reviewer', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(reviewer, /范围完整性/, 'reviewer persona 应有范围核对')

  // analyst 在 P1（无开发）下仍要产方案，需显式说明不矛盾
  const analyst = pluginNamed('devflow-analyst', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(analyst, /P1/, 'analyst 应说明 P1 无下游时方案要点照写')
  assert.match(analyst, /交接块是唯一会被原样转发/, '必须点明只有交接块会转发，六段正文不会')
  // decision=no_changes 时仍要给六层依据，避免「不改就跳过全景」
  assert.match(analyst, /no_changes/, '应说明 no_changes 与范围全景的关系')

  // 编排器不能把「单文件小修直接做」写成另一套与 P0 冲突的说法
  const orchestrator = pluginNamed(ORCHESTRATOR, '@deepseek-ai/dsh-persona').config.prefix
  assert.match(orchestrator, /P0 直做/, '小修路径应映射到 P0 而不是另立规则')
  assert.match(orchestrator, /分好段/, '编排器须提示保留分好段的预算')
})

test('没有任何档位被写成默认档（源码注释与文案一致）', async () => {
  const { readFileSync } = await import('node:fs')
  const teamSrc = readFileSync(new URL('../src/team.js', import.meta.url), 'utf8')
  const pipelines = teamSrc.split('export const TEAM_PIPELINES')[1]?.split('export const')[0] ?? ''
  assert.ok(!/This is the\s*\n?\s*\/\/ default/.test(pipelines), 'P2 注释不应自称 default')
  assert.ok(!/The default for ordinary/.test(pipelines), 'P3 注释不应自称 default')
  assert.match(pipelines, /NOT a default/, 'P2 注释应显式声明不是默认档')
})

test('批次 3 persona 契约：交接块 / 不提问 / 审核档位 / 返工四段模板', () => {
  // B5：analyst 第四段从「验收标准」换成「测试要点」，并带 ≤800 字交接块
  const analyst = pluginNamed('devflow-analyst', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(analyst, /测试要点/, 'analyst persona 应产出测试要点')
  assert.match(analyst, /testPoints/, '测试要点应引用引擎 testPoints')
  assert.ok(!analyst.includes('验收标准'), 'B5：analyst 不再产出「验收标准」段')
  assert.match(analyst, /交接块/, 'analyst persona 应带交接块')
  assert.match(analyst, /800 字/, '交接块应有长度上限')
  // B11：analyst 不再向用户提问（也没有 ask-user 工具行）
  assert.ok(!/ask_user_question|向用户提问/.test(analyst.replace(/不要向用户提问[^。]*。/g, '').replace(/由主控汇总后统一问/g, '')), 'B11：analyst persona 除禁止句外不应教提问')
  assert.equal(pluginNamed('devflow-analyst', '@deepseek-ai/dsh-tool-ask-user'), undefined, 'B11：analyst 不应挂 ask-user 工具')
  assert.match(analyst, /待用户决策/, 'B11：待决策项应走交接块')

  // B3/B4：tester 的审核是档位条件化的，且轻量审核 ≤3 步
  const tester = pluginNamed('devflow-tester', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(tester, /P2\/P3/, 'B3：tester persona 应写明 P2/P3 兼审核')
  assert.match(tester, /P4 有独立 reviewer/, 'B3：P4 时 tester 不审核')
  assert.match(tester, /≤3 步/, 'B4：轻量审核预算 ≤3 步')
  assert.match(tester, /\[阻断\]/, 'B4：1 条 [阻断] 即停')
  // B6：tester 产出要对照上游测试要点写覆盖与放弃原因
  assert.match(tester, /放弃了哪些/, 'B6：tester 产出应含消费项（放弃项及原因）')

  // B1/B2：主控返工优先续聊原会话，且带四段模板
  const orchestrator = pluginNamed(ORCHESTRATOR, '@deepseek-ai/dsh-persona').config.prefix
  assert.match(orchestrator, /send_message 续聊/, 'B1：返工应优先续聊原会话')
  assert.match(orchestrator, /需求原文/, 'B2：四段模板第 1 段')
  assert.match(orchestrator, /上一轮改动的文件清单与验证结果/, 'B2：四段模板第 2 段')
  assert.match(orchestrator, /退回问题清单原文/, 'B2：四段模板第 3 段')
  assert.match(orchestrator, /只改清单内文件/, 'B2：四段模板第 4 段')
  // B7：通用规则迁入 persona（根卡不再重复）
  assert.match(orchestrator, /record-external-outcome/, 'B7：回填动作在 persona')
  assert.match(orchestrator, /settle/, 'B7：settle 兜底在 persona')
  assert.match(orchestrator, /最多返工 2 轮/, '返工上限在 persona')
})

test('角色 persona 写明不可提交与自身工具边界', () => {
  const developer = pluginNamed('devflow-developer', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(developer, /不要调用 devflow_commit/)
  assert.match(developer, /不要委派子 agent/)

  const reviewer = pluginNamed('devflow-reviewer', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(reviewer, /通过 \/ 需修改/)

  const tester = pluginNamed('devflow-tester', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(tester, /package\.json/)

  const orchestrator = pluginNamed(ORCHESTRATOR, '@deepseek-ai/dsh-persona').config.prefix
  assert.match(orchestrator, /devflow-team skill/)
  for (const role of ROLES) assert.ok(orchestrator.includes(role), `orchestrator persona omits ${role}`)
})

test('批次 4 persona 契约：中断止损 / git 白名单 / 回填轮次与核对', () => {
  // 主控：interrupt 只允许在超预算 1.5 倍时使用，提前打断是白付
  const orchestrator = pluginNamed(ORCHESTRATOR, '@deepseek-ai/dsh-persona').config.prefix
  assert.match(orchestrator, /1\.5 倍/, 'liangshen persona 应写明超预算 1.5 倍才可 interrupt')
  assert.match(orchestrator, /轮次：/, 'liangshen persona 回填 summary 应固定带轮次字段')
  assert.match(orchestrator, /markdown 分段/, '回填 summary 应要求 markdown 分段，避免一句逗到底')
  assert.match(orchestrator, /git status 核对/, 'liangshen persona 回填开发卡前应核对工作区变更')

  // developer：git 白名单——查改类放行，改历史与提交类全部禁止
  const developer = pluginNamed('devflow-developer', '@deepseek-ai/dsh-persona').config.prefix
  assert.match(developer, /git 白名单/, 'developer persona 应有 git 白名单')
  assert.match(developer, /git status \/ git diff \/ git log/, '白名单允许查改类动作')
  for (const banned of ['git commit', 'git push', 'git checkout', 'git restore', 'git reset', 'git clean']) {
    assert.match(developer, new RegExp(banned.replace(/ /g, ' ')), `白名单应明确禁止 ${banned}`)
  }
})

test('主控 P4 等待审核与测试，跳过子卡不生成通过记录', () => {
  assert.match(presetsText, /P4 等审核和测试都结束再决定。测试失败或审核「需修改」/)
  assert.match(presetsText, /跳过：无需改动.*move-done.*不写执行结果/)
})
