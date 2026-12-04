import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const patchPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'cordis.patch.yml')
const patchText = readFileSync(patchPath, 'utf8')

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
const rows = patches.flatMap(patch => patch.insert)
const presetModulePrefix = '@local/dsh-devflow/preset/'
const presetRows = rows.filter(row => row.name?.startsWith(presetModulePrefix))
const presetIds = presetRows.map(row => row.config.id)
const ROLES = ['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester']
/**
 * The orchestrator's preset id is the task board's hard-coded `liangshen`: the
 * board force-launches every card that still has unfinished subtasks under that
 * literal id, so this row must carry it exactly.
 */
const ORCHESTRATOR = 'liangshen'

test('设置中的 5 个预设入口分别提供中英文角色名', () => {
  const entries = Array.from(patchText.matchAll(/^    - id: preset-(\S+)\r?\n      name: '([^']+)'/gm))
  assert.deepEqual(entries.map(([, id]) => id), [ORCHESTRATOR, ...ROLES])
  const titles = ['主控', '需求分析', '代码开发', '代码审核', '代码测试']
  const english = new Set()
  for (const [i, [, id, specifier]] of entries.entries()) {
    assert.equal(specifier, `${presetModulePrefix}${id}`)
    assert.equal(import.meta.resolve(specifier), new URL('../src/preset.js', import.meta.url).href)
    assert.throws(() => import.meta.resolve(`${specifier}/icon`), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })
    const title = locale => JSON.parse(readFileSync(new URL(import.meta.resolve(`${specifier}/locale/${locale}.json`)), 'utf8')).meta.title
    assert.equal(title('zh'), `DevFlow ${titles[i]}`)
    assert.match(title('en'), /^DevFlow \S/)
    english.add(title('en'))
  }
  assert.equal(english.size, entries.length)
})

/**
 * js-yaml-free guard rails: when js-yaml is not resolvable from this workspace,
 * the structured assertions above are skipped entirely — including the
 * "read-only roles must not mount a shell" guard. These regex checks on the raw
 * patch text keep the critical tool boundaries protected in every environment.
 * They assert only stable, single-line shapes; anything structural stays in the
 * YAML-parsed tests.
 */
test('patch 文本守护：只读角色无 shell 行（不依赖 js-yaml）', { skip: skip ? false : undefined }, () => {
  const blockOf = (presetId) => {
    const start = patchText.indexOf(`id: ${presetId}`)
    assert.ok(start > 0, `preset ${presetId} not found in patch text`)
    const next = patchText.indexOf('- id: preset-', start + 1)
    return patchText.slice(start, next === -1 ? patchText.length : next)
  }
  for (const role of ['devflow-analyst', 'devflow-reviewer']) {
    const block = blockOf(role)
    assert.ok(!/name: '@deepseek-ai\/dsh-tool-pwsh'/.test(block), `${role} must not mount pwsh`)
    assert.ok(!/name: '@deepseek-ai\/dsh-tool-bash'/.test(block), `${role} must not mount bash`)
    assert.ok(!/name: '@deepseek-ai\/dsh-tool-subagent'/.test(block), `${role} must not mount subagent`)
  }
  const developer = blockOf('devflow-developer')
  assert.ok(!/name: '@deepseek-ai\/dsh-tool-web'/.test(developer), 'developer must not mount tool-web')
  assert.ok(!/name: '@deepseek-ai\/dsh-tool-present'/.test(developer), 'developer must not mount present')
})

const byId = id => presetRows.find(row => row.config.id === id)
/** Preset rows may nest entry lists inside a `cordis:group`; these tests want them flat. */
const flatten = entries => entries.flatMap(entry => (
  Array.isArray(entry.config) ? [entry, ...flatten(entry.config)] : [entry]
))
const pluginsOf = id => flatten(byId(id).config.plugins)
const pluginNamed = (id, name) => pluginsOf(id).find(plugin => plugin.name === name)

test('patch 保留原有 devflow Host 行', { skip }, () => {
  const host = rows.find(row => row.id === 'devflow')
  assert.ok(host, 'missing the `id: devflow` insert row')
  assert.equal(host.name, '@local/dsh-devflow')
  assert.equal(host.config.maxDepth, 3)
  assert.equal(patches.length, 1, 'the bundle patch is a single insert')
})

test('声明 5 个预设，id 与顺序符合预期', { skip }, () => {
  assert.deepEqual(presetIds, [
    ORCHESTRATOR,
    ...ROLES,
  ])
  const orders = presetRows.map(row => row.config.order)
  assert.deepEqual(orders, [...orders].sort((a, b) => a - b), 'preset order must be ascending')
  for (const row of presetRows) {
    assert.match(row.id, /^preset-/, `Loader row id for ${row.config.id} should be preset-<id>`)
    assert.equal(row.id, `preset-${row.config.id}`)
    assert.ok(row.config.name, `${row.config.id} needs a display name`)
    assert.ok(row.config.description, `${row.config.id} needs a description`)
  }
})

test('每个预设至少挂载 persona 与 compaction', { skip }, () => {
  for (const id of presetIds) {
    const names = pluginsOf(id).map(plugin => plugin.name)
    assert.ok(names.includes('@deepseek-ai/dsh-persona'), `${id} is missing persona`)
    assert.ok(names.includes('cordis:group'), `${id} is missing the compaction group`)
    assert.ok(pluginsOf(id).length > 2, `${id} mounts too few rows`)
  }
})

test('预设内 plugin id 唯一，name 均可解析', { skip }, () => {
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

test('!!js 只出现在 disabled 上', { skip }, () => {
  const walk = (entries, owner) => {
    for (const entry of entries) {
      for (const [key, value] of Object.entries(entry)) {
        if (value && typeof value === 'object' && 'js' in value) {
          assert.equal(key, 'disabled', `${owner}: !!js used on "${key}"`)
        }
      }
      if (Array.isArray(entry.config)) walk(entry.config, `${owner}/${entry.id}`)
    }
  }
  walk(rows, 'root')
})

test('只有主控声明 allowedAgentPresets，且取值恰好是四个角色', { skip }, () => {
  const delegating = presetIds.filter(id => pluginNamed(id, '@deepseek-ai/dsh-tool-subagent'))
  assert.deepEqual(delegating, [ORCHESTRATOR], 'only the orchestrator may delegate')

  const tool = pluginNamed(ORCHESTRATOR, '@deepseek-ai/dsh-tool-subagent')
  assert.deepEqual(tool.config.allowedAgentPresets, ROLES)
  assert.equal(tool.config.provider, 'spawn')
  assert.equal(tool.config.toolName, 'subagent')
})

test('allowedAgentPresets 只引用已声明的预设', { skip }, () => {
  const declared = new Set(presetIds)
  for (const id of presetIds) {
    const tool = pluginNamed(id, '@deepseek-ai/dsh-tool-subagent')
    for (const referenced of tool?.config?.allowedAgentPresets ?? []) {
      assert.ok(declared.has(referenced), `${id} references undeclared preset ${referenced}`)
      assert.notEqual(referenced, id, `${id} must not allow delegating to itself`)
    }
  }
})

test('角色预设不挂 delegation，委托树只能有一层', { skip }, () => {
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

test('只读角色没有 shell 行，也没有写权限', { skip }, () => {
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

test('测试角色能执行命令但不能写文件', { skip }, () => {
  const names = pluginsOf('devflow-tester').map(plugin => plugin.name)
  const hasShell = names.includes('@deepseek-ai/dsh-tool-pwsh') || names.includes('@deepseek-ai/dsh-tool-bash')
  assert.ok(hasShell, 'devflow-tester needs a shell to run tests')
  const fs = pluginNamed('devflow-tester', '@deepseek-ai/dsh-tool-fs')
  assert.equal(fs.config.write, false)
  assert.equal(fs.config.edit, false)
  assert.equal(fs.config.applyPatch, false)
})

test('可写角色只有主控与开发，且开发带 shell', { skip }, () => {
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

test('persona 都使用 {{model}} 变量并被 interpolation 覆盖', { skip }, () => {
  for (const id of presetIds) {
    const persona = pluginNamed(id, '@deepseek-ai/dsh-persona')
    assert.ok(persona.config.prefix.includes('{{model}}'), `${id} persona should mention {{model}}`)
    assert.ok(persona.config.prefix.trim().length > 80, `${id} persona is too thin`)
  }
})

test('developer 瘦身：不挂 tool-web 与 present，todo 不允许并行挂起', { skip }, () => {
  const names = pluginsOf('devflow-developer').map(plugin => plugin.name)
  assert.ok(!names.includes('@deepseek-ai/dsh-tool-web'), 'developer must not mount tool-web（查文档由主控 fetch 后拼进 prompt）')
  assert.ok(!names.includes('@deepseek-ai/dsh-tool-present'), 'developer must not mount present（产出是文本汇报给主控）')
  const todo = pluginNamed('devflow-developer', '@deepseek-ai/dsh-tool-todo')
  assert.ok(todo, 'developer keeps the todo tool')
  // tool-todo 的 Config 是 required：省略 = 加载失败「缺少必填项」（批次 3 的教训）。
  // 必须显式 false（线性推进），不能只断言"不是 true"——那对 undefined 也放行。
  assert.equal(todo.config?.allowParallelInProgress, false, 'allowParallelInProgress 必须显式声明为 false（required 配置）')
})

test('persona 与 TEAM_ROLES 契约一致：产出清单与引擎接线两边都提', { skip }, () => {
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

test('批次 3 persona 契约：交接块 / 不提问 / 审核档位 / 返工四段模板', { skip }, () => {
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
  assert.match(orchestrator, /首轮改动的文件清单与验证结果/, 'B2：四段模板第 2 段')
  assert.match(orchestrator, /退回问题清单原文/, 'B2：四段模板第 3 段')
  assert.match(orchestrator, /只改清单内文件/, 'B2：四段模板第 4 段')
  // B7：通用规则迁入 persona（根卡不再重复）
  assert.match(orchestrator, /record-external-outcome/, 'B7：回填动作在 persona')
  assert.match(orchestrator, /settle/, 'B7：settle 兜底在 persona')
  assert.match(orchestrator, /最多返工 1 轮/, '返工上限在 persona')
})

test('角色 persona 写明不可提交与自身工具边界', { skip }, () => {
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

test('批次 4 persona 契约：中断止损 / git 白名单 / 回填轮次与核对', { skip }, () => {
  // 主控：interrupt 只允许在超预算 1.5 倍时使用，提前打断是白付
  const orchestrator = pluginNamed(ORCHESTRATOR, '@deepseek-ai/dsh-persona').config.prefix
  assert.match(orchestrator, /1\.5 倍/, 'liangshen persona 应写明超预算 1.5 倍才可 interrupt')
  assert.match(orchestrator, /轮次：/, 'liangshen persona 回填 summary 应固定带轮次字段')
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
  assert.match(patchText, /P4 等审核和测试都结束再决定。测试失败或审核「需修改」/)
  assert.match(patchText, /跳过：无需改动.*move-done.*不写执行结果/)
})

test('提交是可单独禁用的 Host 行，入口在包导出与发布清单中', { skip }, () => {
  const commit = rows.find(row => row.id === 'devflow-commit')
  assert.ok(commit)
  assert.equal(commit.name, '@local/dsh-devflow/commit')
  assert.equal(commit.disabled, false)
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./commit'], './commit-plugin.js')
  assert.ok(pkg.files.includes('commit-plugin.js'))
})
