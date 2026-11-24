import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { analyzeProject, makeSnapshot } from '../src/analyze.js'
import { extractFile } from '../src/extract.js'
import { detectProject } from '../src/project.js'
import { walkFiles } from '../src/util.js'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const vue2Root = fileURLToPath(new URL('./fixture-vue2/', import.meta.url))
const barrelRoot = fileURLToPath(new URL('./fixture-barrel/', import.meta.url))

test('Vue 2：数组 props 与 $emit 事件被抽取', () => {
  const facts = extractFile('src/components/List.vue', `<script>
export default {
  props: ['items', 'active'],
  methods: { pick(item) { this.$emit('select', item) } },
}
</script>`)
  assert.deepEqual(facts.props.map(item => item.name), ['items', 'active'])
  assert.deepEqual(facts.emits.map(item => item.name), ['select'])
})

test('Vue 2 + Vuex：store 定义、成员与使用点被抽取', () => {
  const store = extractFile('src/store/modules/user.js', `
export default {
  namespaced: true,
  mutations: { LOGIN(state, name) { state.name = name } },
  actions: { login({ commit }, name) { commit('LOGIN', name) } },
  getters: { isLogin: state => Boolean(state.name) },
}
`)
  assert.ok(store.storeMembers.some(item => item.kind === 'actions' && item.name === 'login'))
  assert.ok(store.storeMembers.some(item => item.kind === 'mutations' && item.name === 'LOGIN'))
  assert.ok(store.storeMembers.some(item => item.kind === 'getters' && item.name === 'isLogin'))

  const rootStore = extractFile('src/store/index.js', `
import Vuex from 'vuex'
export default new Vuex.Store({ modules: { user } })
`)
  assert.ok(rootStore.stores.some(item => item.kind === 'vuex' && item.id === 'root'))
  assert.ok(rootStore.storeModules.some(item => item.name === 'user'))

  const app = extractFile('src/App.vue', `<script>
export default { methods: { go() { this.$store.dispatch('user/login', 1) } } }
</script>`)
  assert.ok(app.storeUses.some(item => item.kind === 'dispatch' && item.key === 'user/login'))
})

test('webpack alias 从 vue.config.js 解析', async () => {
  const files = await walkFiles(vue2Root, {})
  const project = await detectProject({
    root: vue2Root,
    files,
    readText: rel => readFile(join(vue2Root, rel), 'utf8'),
  })
  assert.equal(project.aliases['@'], 'src')
  assert.equal(project.flavor, 'vue2')
  assert.equal(project.store, 'vuex')
  assert.equal(project.bundler, 'webpack')
})

test('Vue 2 工程：组件变更能解析别名并召回使用方与测试', async () => {
  const { report } = await analyzeProject({ root: vue2Root, changed: ['src/components/List.vue'] })
  const direct = report.impact.direct.map(item => item.path)
  assert.ok(direct.includes('src/App.vue'), `direct=${direct.join(', ')}`)
  assert.ok(direct.includes('tests/unit/List.spec.js'), `direct=${direct.join(', ')}`)
})

test('Vuex 成员删除：契约高风险并找到 dispatch 使用点', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'impact-vue2-'))
  const project = join(tmp, 'project')
  await cp(vue2Root, project, { recursive: true })
  const first = await analyzeProject({ root: project, changed: ['src/store/modules/user.js'], cacheDir: join(tmp, 'cache') })
  const snapshot = makeSnapshot(first.graph)
  const storeFile = join(project, 'src/store/modules/user.js')
  const source = await readFile(storeFile, 'utf8')
  await writeFile(storeFile, source.replace("    login({ commit }, name) {\n      commit('LOGIN', name)\n    },\n", ''), 'utf8')
  const { report } = await analyzeProject({
    root: project,
    changed: ['src/store/modules/user.js'],
    snapshot,
    cacheDir: join(tmp, 'cache'),
  })
  assert.ok(report.contracts.some(item => item.kind === 'store-member-removed' && item.symbol === 'login'), JSON.stringify(report.contracts))
  assert.equal(report.risk.level, 'high')
  assert.ok(report.impact.storeUsages.some(item => item.path === 'src/App.vue'))
  await rm(tmp, { recursive: true, force: true })
})

test('barrel：转发链被折叠，使用方仍能被召回', async () => {
  const { report } = await analyzeProject({ root: barrelRoot, changed: ['src/components/Button.vue'] })
  const direct = report.impact.direct.map(item => item.path)
  assert.ok(direct.includes('src/components/index.js'), `direct=${direct.join(', ')}`)
  assert.ok(report.impact.barrels.some(item => item.path === 'src/components/index.js'))
  const transitive = report.impact.transitive.map(item => item.path)
  assert.ok(transitive.includes('src/pages/Page.vue'), `transitive=${transitive.join(', ')}`)
})
