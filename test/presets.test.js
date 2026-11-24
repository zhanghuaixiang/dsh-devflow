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
const presetRows = rows.filter(row => row.name === '@deepseek-ai/dsh-agent-preset')
const presetIds = presetRows.map(row => row.config.id)
const ROLES = ['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester']
/**
 * The orchestrator's preset id is the task board's hard-coded `liangshen`: the
 * board force-launches every card that still has unfinished subtasks under that
 * literal id, so this row must carry it exactly.
 */
const ORCHESTRATOR = 'liangshen'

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
