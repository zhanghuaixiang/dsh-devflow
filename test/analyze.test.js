import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyzeProject, makeSnapshot } from '../src/analyze.js'
import { diffFacts } from '../src/impact.js'
import { extractFile } from '../src/extract.js'
import { makeResolver } from '../src/resolve.js'
import { createImpactTool } from '../src/tool.js'
import { buildTestPoints, scenarioFor } from '../src/testpoints.js'

const testCacheDir = await mkdtemp(join(tmpdir(), 'impact-test-cache-'))
process.env.IMPACT_SCOPE_CACHE = testCacheDir

const root = fileURLToPath(new URL('./fixture/', import.meta.url))

test('组件变更：直接使用方与组件测试被召回', async () => {
  const { report } = await analyzeProject({ root, changed: ['src/components/Button.vue'] })
  const direct = report.impact.direct.map(item => item.path)
  assert.ok(direct.includes('src/components/Card.vue'), `direct: ${direct.join(', ')}`)
  const mustRun = report.impact.tests.mustRun.map(item => item.path)
  assert.ok(mustRun.includes('tests/unit/Button.test.js'), `mustRun: ${mustRun.join(', ')}`)
  const transitive = report.impact.transitive.map(item => item.path)
  assert.ok(transitive.includes('src/pages/Home.vue'), `transitive: ${transitive.join(', ')}`)
})

test('SCSS 变量变更：消费者被列出且风险为高', async () => {
  const { report } = await analyzeProject({ root, changed: ['src/styles/_vars.scss'] })
  const consumers = report.impact.styleConsumers.map(item => item.path).sort()
  assert.deepEqual(consumers, [
    'src/components/Button.vue',
    'src/components/Card.vue',
    'src/styles/index.scss',
  ])
  assert.equal(report.risk.level, 'high')
})

test('路由变更：高风险且入口模块受影响', async () => {
  const { report } = await analyzeProject({ root, changed: ['src/router/index.js'] })
  assert.equal(report.risk.level, 'high')
  assert.ok(report.impact.direct.some(item => item.path === 'src/main.js'))
})

test('快照差分：新增必填 prop 触发契约与问题', async () => {
  const first = await analyzeProject({ root, changed: ['src/components/Card.vue'] })
  const snapshot = makeSnapshot(first.graph)
  snapshot.files['src/components/Card.vue'].props = []
  const { report } = await analyzeProject({ root, changed: ['src/components/Card.vue'], snapshot })
  assert.ok(report.contracts.some(item => item.kind === 'prop-added-required'), JSON.stringify(report.contracts))
  assert.equal(report.risk.level, 'high')
  assert.ok(report.questions.some(item => item.q.includes('title')), JSON.stringify(report.questions))
})

test('diffFacts：props / emits / i18n / scss', () => {
  const before = extractFile('x.vue', `<script setup>defineProps({ type: { type: String } })\ndefineEmits(['click'])</script>`)
  const after = extractFile('x.vue', `<script setup>defineProps({ type: { type: String, required: true }, size: { type: String, required: true } })\ndefineEmits([])</script>`)
  const diff = diffFacts(before, after)
  assert.deepEqual(diff.props.requiredChanged.map(item => item.name), ['type'])
  assert.deepEqual(diff.props.added.map(item => item.name), ['size'])
  assert.deepEqual(diff.emits.removed.map(item => item.name), ['click'])

  const prevJson = extractFile('locales/zh.json', '{"a":{"b":"x","c":"y"}}')
  const curJson = extractFile('locales/zh.json', '{"a":{"b":"x"}}')
  assert.deepEqual(diffFacts(prevJson, curJson).i18n.removed.map(item => item.key), ['a.c'])

  const prevScss = extractFile('a.scss', '$brand: red;\n.btn { color: $brand; }')
  const curScss = extractFile('a.scss', '$brand: blue;\n.btn { color: $brand; }')
  assert.equal(diffFacts(prevScss, curScss).scss.varsChanged[0].name, 'brand')
})

test('别名与扩展名解析', () => {
  const resolver = makeResolver({
    files: [{ rel: 'src/App.vue' }, { rel: 'src/components/Button.vue' }, { rel: 'src/styles/_vars.scss' }],
    aliases: { '@': 'src' },
  })
  assert.equal(resolver.resolve('@/components/Button.vue', 'src/App.vue').rel, 'src/components/Button.vue')
  assert.equal(resolver.resolve('./components/Button.vue', 'src/App.vue').rel, 'src/components/Button.vue')
  assert.equal(resolver.resolveStyle('@/styles/vars', 'src/components/Button.vue').rel, 'src/styles/_vars.scss')
})

test('没有测试覆盖时报告缺口', async () => {
  const { report } = await analyzeProject({ root, changed: ['src/pages/Home.vue'] })
  assert.ok(report.impact.tests.gaps.some(item => item.target === 'src/pages/Home.vue'))
})

test('TypeScript 类型形式 props 与 emits 解析', () => {
  const facts = extractFile('X.vue', `<script setup lang="ts">
defineProps<{ name?: string; age: number }>()
defineEmits<{ (e: 'save', value: number): void }>()
</script>`)
  const props = facts.props.map(item => [item.name, item.required]).sort()
  assert.deepEqual(props, [['age', true], ['name', false]])
  assert.deepEqual(facts.emits.map(item => item.name), ['save'])
})

test('defineEmits 不吞掉后面的无关字符串', () => {
  const facts = extractFile('X.vue', `<script setup>
defineEmits(['click'])
const label = 'noise'
</script>`)
  assert.deepEqual(facts.emits.map(item => item.name), ['click'])
})

test('export default 签名不受函数体影响', () => {
  const a = extractFile('a.js', 'export default function boot() {\n  return 1\n}\n')
  const b = extractFile('a.js', 'export default function boot() {\n  return 2\n}\n')
  assert.equal(a.exports[0].signature, b.exports[0].signature)
})

test('模板里的 $t 文案使用会被记录', () => {
  const facts = extractFile('src/pages/Home.vue', '<template><h2>{{ $t("home.title") }}</h2></template>')
  assert.ok(facts.i18nUses.some(item => item.key === 'home.title'))
})

test('index.html 对 main.js 的引用进入依赖图', async () => {
  const { report } = await analyzeProject({ root, changed: ['src/main.js'] })
  assert.ok(report.impact.direct.some(item => item.path === 'index.html'))
})

test('注释里的 import 不产生依赖边', () => {
  const facts = extractFile('a.js', [
    "// import Fake from './src/App.vue'",
    "/* import X from './y.js' */",
    "import Real from './real.js'",
  ].join('\n'))
  assert.deepEqual(facts.imports.map(item => item.specifier), ['./real.js'])
})

test('混合默认导入与命名导入', () => {
  const facts = extractFile('a.js', "import Foo, { Bar as Baz } from './mix.js'")
  assert.deepEqual([...facts.imports[0].names].sort(), ['Bar', 'default'])
  assert.equal(facts.importBindings.Foo.imported, 'default')
  assert.equal(facts.importBindings.Baz.imported, 'Bar')
})

test('export { a as b } 记录导出名为 b', () => {
  const facts = extractFile('a.js', 'const internal = 1\nexport { internal as publicName }')
  assert.ok(facts.exports.some(item => item.name === 'publicName'))
})

test('快照来自其他工作区时降级为不确定项', async () => {
  const first = await analyzeProject({ root, changed: ['src/components/Button.vue'] })
  const snapshot = makeSnapshot(first.graph)
  snapshot.root = '/somewhere/else'
  const { report } = await analyzeProject({ root, changed: ['src/components/Button.vue'], snapshot })
  assert.ok(report.uncertainty.some(item => item.kind === 'snapshot-mismatch'))
})

test('defineProps<Props>() 读取同文件 interface', () => {
  const facts = extractFile('X.vue', `<script setup lang="ts">
interface Props { name?: string; age: number }
defineProps<Props>()
</script>`)
  assert.deepEqual(facts.props.map(item => [item.name, item.required]).sort(), [['age', true], ['name', false]])
})

test('模板注释里的 $t 不算文案使用', () => {
  const facts = extractFile('X.vue', '<template><!-- $t("ghost.key") --><p>hi</p></template>')
  assert.equal(facts.i18nUses.length, 0)
})

test('SCSS 注释里的 @use 不产生样式依赖', () => {
  const facts = extractFile('a.scss', "// @use 'vars' as *;\n/* @use 'other' */\n.a { color: red; }")
  assert.equal(facts.styleImports.length, 0)
})

test('字符串里的 import/export 不被当作模块语句', () => {
  const facts = extractFile('a.js', "const doc = \"import x from './y.js'\"\nconst s = \"export const z = 1\"")
  assert.equal(facts.imports.length, 0)
  assert.equal(facts.exports.length, 0)
})

test('仅改文案 JSON 不因"入口"或缺口升级风险', async () => {
  const { report } = await analyzeProject({ root, changed: ['locales/zh.json'] })
  assert.equal(report.risk.level, 'low')
})

test('Options API 的 props / emits 也能识别', () => {
  const facts = extractFile('X.vue', `<script>
export default {
  props: {
    msg: { type: String, required: true },
  },
  emits: ['save'],
}
</script>`)
  assert.deepEqual(facts.props.map(item => [item.name, item.required]), [['msg', true]])
  assert.deepEqual(facts.emits.map(item => item.name), ['save'])
})

test('增量缓存：第二次全命中，改动文件只重算一次', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'impact-fixture-'))
  const project = join(tmp, 'project')
  await cp(root, project, { recursive: true })
  const cacheDir = join(tmp, 'cache')
  const first = await analyzeProject({ root: project, changed: ['src/components/Button.vue'], cacheDir })
  assert.ok(first.cache.misses > 0)
  assert.equal(first.cache.hits, 0)
  const second = await analyzeProject({ root: project, changed: ['src/components/Button.vue'], cacheDir })
  assert.equal(second.cache.misses, 0)
  assert.equal(second.cache.hits, first.cache.misses)
  const button = join(project, 'src/components/Button.vue')
  await writeFile(button, `${await readFile(button, 'utf8')}\n<!-- touched -->\n`, 'utf8')
  const third = await analyzeProject({ root: project, changed: ['src/components/Button.vue'], cacheDir })
  assert.equal(third.cache.misses, 1)
  await rm(tmp, { recursive: true, force: true })
})

test('工具壳：一次调用直接返回影响范围与测试点', async () => {
  const tool = createImpactTool({ getRoot: () => root })
  const value = await tool.execute({ paths: ['src/components/Button.vue'] }, {})
  assert.match(value.summary, /风险/)
  assert.equal(value.risk.level, 'low')
  assert.ok(Array.isArray(value.testPoints))
  assert.ok(Array.isArray(value.impact.mustRun))
  const blocks = tool.output.render({}, value)
  assert.match(blocks[0].text, /DevFlow v[\d.]+：/)
  assert.match(blocks[0].text, /测试点|不确定项/)
  assert.match(blocks[0].text, /\n {4}前置：/)
  assert.match(blocks[0].text, /\n {4}步骤：/)
  assert.match(blocks[0].text, /\n {6}1\)/)
  assert.match(blocks[0].text, /\n---\s*\n/)
  assert.doesNotMatch(blocks[0].text, /步骤：.*预期：/)
})

test('工具描述声明它只用于改动后复核，不用于纯分析', () => {
  const tool = createImpactTool({ getRoot: () => root })
  assert.match(tool.description, /仅用于「刚改过代码、要复核影响面」/)
  assert.match(tool.description, /纯分析、统计、解释代码、答疑/)
})

test('工作区干净时返回 noChanges 空结果，而不是抛错', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'impact-clean-'))
  const run = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  let gitReady = true
  try {
    run(['init'])
    run(['config', 'user.email', 'test@example.com'])
    run(['config', 'user.name', 'Test'])
    await writeFile(join(repo, 'package.json'), '{"name":"clean"}', 'utf8')
    run(['add', '-A'])
    run(['commit', '-m', 'init'])
  } catch {
    gitReady = false
  }
  if (!gitReady) {
    await rm(repo, { recursive: true, force: true })
    return
  }
  const tool = createImpactTool({ getRoot: () => repo })
  const value = await tool.execute({}, {})
  assert.equal(value.noChanges, true)
  assert.equal(value.changed.length, 0)
  assert.equal(value.testPoints.length, 0)
  assert.match(String(value.note), /没有可分析对象/)
  await rm(repo, { recursive: true, force: true })
})

test('noChanges 结果渲染成「没有可分析对象」，不输出空测试点表', () => {
  const tool = createImpactTool({ getRoot: () => root })
  const text = tool.output.render({}, {
    version: '0.0.0',
    summary: '风险 无｜变更 0 个文件｜影响 0 处｜测试点 0 条',
    changed: [],
    risk: { level: 'none', rules: [] },
    impact: { files: [], barrels: [], mustRun: [], gapCount: 0, styleConsumerCount: 0 },
    testPoints: [],
    uncertaintyCount: 0,
    noChanges: true,
  })[0].text
  assert.match(text, /没有可分析对象/)
  assert.match(text, /不需要汇报影响范围或测试点/)
  assert.doesNotMatch(text, /测试点：/)
  assert.doesNotMatch(text, /前置：/)
})

test('测试点生成：契约变化直接产出可执行测试点', async () => {
  const first = await analyzeProject({ root, changed: ['src/components/Card.vue'] })
  const snapshot = makeSnapshot(first.graph)
  snapshot.files['src/components/Card.vue'].props = []
  const { report } = await analyzeProject({ root, changed: ['src/components/Card.vue'], snapshot })
  const points = buildTestPoints(report)
  assert.ok(points.length > 0)
  assert.ok(points.some(point => point.title.includes('title')))
  assert.ok(points.some(point => point.priority === 'P0'))
  assert.ok(points.every(point => point.steps.length >= 3 && point.expectedResult.length >= 2 && point.evidence.length > 0))
})

test('测试点像测试案例：无契约时也有多步操作与预期', async () => {
  const { report } = await analyzeProject({ root, changed: ['src/components/Button.vue'] })
  const points = buildTestPoints(report)
  assert.ok(points.length > 0)
  for (const point of points) {
    assert.ok(point.steps.length >= 3, JSON.stringify(point.steps))
    assert.ok(point.expectedResult.length >= 2, JSON.stringify(point.expectedResult))
  }
})

test('有契约变更时不生成泛化回归测试点', async () => {
  const first = await analyzeProject({ root, changed: ['src/components/Card.vue'] })
  const snapshot = makeSnapshot(first.graph)
  snapshot.files['src/components/Card.vue'].props = []
  const { report } = await analyzeProject({ root, changed: ['src/components/Card.vue'], snapshot })
  const points = buildTestPoints(report)
  assert.ok(points.some(p => p.category === 'compatibility'))
  assert.ok(!points.some(p => p.title.endsWith('回归验证')), 'should not add generic regression when contract exists')
})

test('交互提取：按钮、弹窗、字段带文本与 handler', () => {
  const facts = extractFile('X.vue', `<template>
    <el-button @click="openDialog">新增</el-button>
    <el-dialog title="新增用户">
      <el-input placeholder="姓名" />
    </el-dialog>
  </template>`)
  assert.ok(facts.interactions.some(item => item.kind === 'action' && item.text === '新增' && item.handler === 'openDialog'))
  assert.ok(facts.interactions.some(item => item.kind === 'dialog' && item.title === '新增用户'))
  assert.ok(facts.interactions.some(item => item.kind === 'field' && item.label === '姓名'))
})

test('scenarioFor：结合引用方与弹窗生成具体操作步骤', () => {
  const report = {
    impact: {
      direct: [{ path: 'src/pages/Home.vue', tag: 'UserDialog', line: 12, events: ['saved'] }],
    },
    interactions: [
      { file: 'src/pages/Home.vue', tag: 'el-button', kind: 'action', text: '新增', handler: 'openDialog' },
      { file: 'src/components/UserDialog.vue', tag: 'el-dialog', kind: 'dialog', title: '新增用户' },
      { file: 'src/components/UserDialog.vue', tag: 'el-input', kind: 'field', label: '姓名' },
      { file: 'src/components/UserDialog.vue', tag: 'el-button', kind: 'action', text: '保存', handler: 'submit' },
    ],
  }
  const scenario = scenarioFor(report, 'src/components/UserDialog.vue')
  const text = scenario.steps.join('\n')
  assert.match(text, /打开 `src\/pages\/Home\.vue`（第 12 行引用 <UserDialog>，监听 saved）/)
  assert.match(text, /点击「新增」（触发 openDialog）/)
  assert.match(text, /确认「新增用户」已打开/)
  assert.match(text, /填写或选择 姓名/)
  assert.match(text, /点击「保存」（触发 submit）/)
})
