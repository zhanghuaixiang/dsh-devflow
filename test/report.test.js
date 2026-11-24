import test from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from '../src/config.js'
import { analyzeProject, makeSnapshot } from '../src/analyze.js'
import { buildTestPoints, validateTestPoints } from '../src/testpoints.js'
import { filterWorkspaceFiles } from '../src/paths.js'

const fixture = fileURLToPath(new URL('./fixture/', import.meta.url))

test('配置校验：非法值抛出可读错误', () => {
  assert.throws(() => resolveConfig({ maxDepth: 9 }), /maxDepth/)
  assert.throws(() => resolveConfig({ limits: { analysisTimeoutMs: 1 } }), /analysisTimeoutMs/)
  assert.throws(() => resolveConfig({ report: { defaultWrite: 'yes' } }), /defaultWrite/)
})

test('writeReport 落盘 change-set / impact-report / report.md', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'impact-report-'))
  const project = join(tmp, 'project')
  await cp(fixture, project, { recursive: true })
  const { report } = await analyzeProject({
    root: project,
    changed: ['src/components/Button.vue'],
    writeReport: true,
    cacheDir: join(tmp, 'cache'),
  })
  assert.ok(report.reportPath)
  for (const name of ['change-set.json', 'impact-report.json', 'report.md']) {
    const info = await stat(join(project, report.reportPath, name))
    assert.ok(info.isFile(), name)
  }
  await rm(tmp, { recursive: true, force: true })
})

test('删除文件：识别 file-deleted、风险高，并生成可校验测试点', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'impact-delete-'))
  const project = join(tmp, 'project')
  await cp(fixture, project, { recursive: true })
  const first = await analyzeProject({
    root: project,
    changed: ['src/components/Card.vue'],
    cacheDir: join(tmp, 'cache'),
  })
  const snapshot = makeSnapshot(first.graph)
  await rm(join(project, 'src/components/Card.vue'))
  const { report } = await analyzeProject({
    root: project,
    changed: ['src/components/Card.vue'],
    snapshot,
    cacheDir: join(tmp, 'cache'),
  })
  assert.ok(report.deleted.includes('src/components/Card.vue'))
  assert.ok(report.contracts.some(item => item.kind === 'file-deleted'))
  assert.equal(report.risk.level, 'high')
  const points = buildTestPoints(report)
  const deleted = points.find(point => point.title.includes('Card.vue 被删除'))
  assert.ok(deleted, JSON.stringify(points))
  assert.equal(deleted.evidence[0].deleted, true)
  const validation = await validateTestPoints({ testPoints: points, root: project })
  assert.equal(validation.valid, true, JSON.stringify(validation.errors))
  await rm(tmp, { recursive: true, force: true })
})

test('敏感文件与越界路径被拒绝进入分析/提交', () => {
  const result = filterWorkspaceFiles('/repo', ['src/a.js', '.env', 'config/app.pem', '../outside.js'])
  assert.deepEqual(result.paths, ['src/a.js'])
  assert.deepEqual(result.rejected, ['.env', 'config/app.pem', '../outside.js'])
})

test('测试点校验：重复项 warning，超过上限 error', async () => {
  const point = id => ({
    id,
    title: '同一场景',
    category: 'normal',
    priority: 'P0',
    preconditions: ['a'],
    steps: ['b'],
    expectedResult: ['c'],
    reason: 'r',
    relatedFiles: ['src/main.js'],
    relatedSymbols: [],
    evidence: [{ file: 'src/main.js', source: 'static' }],
    confidence: 'high',
  })
  const duplicated = await validateTestPoints({ testPoints: [point('1'), point('2')], root: fixture })
  assert.ok(duplicated.warnings.some(text => text.includes('重复')))
  const many = await validateTestPoints({
    testPoints: Array.from({ length: 9 }, (_, index) => point(String(index))),
    root: fixture,
  })
  assert.equal(many.valid, false)
})
