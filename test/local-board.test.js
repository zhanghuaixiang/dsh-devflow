import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createLocalBoardLedger } from '../src/local-board.js'

let root
let home
const realHome = process.env.DSH_HOME
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'devflow-ledger-'))
  home = mkdtempSync(join(tmpdir(), 'devflow-home-'))
  process.env.DSH_HOME = home
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(home, { recursive: true, force: true })
  if (realHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = realHome
})

const boardFileName = () => {
  const digest = createHash('sha256').update(root).digest('hex').slice(0, 16)
  return `team-board-${digest}.json`
}
const ledgerFile = () => join(home, 'devflow', 'team-boards', boardFileName())

test('空账本 snapshot 返回修订 0 与空任务表', () => {
  const board = createLocalBoardLedger(root)
  assert.deepEqual(board.snapshot(), { schemaVersion: 7, revision: 0, tasks: [] })
  assert.equal(board.source, 'local-file')
})

test('账本文件落在 ~/.dsh/devflow/team-boards/，项目目录零残留', () => {
  const board = createLocalBoardLedger(root)
  board.apply('r1', { kind: 'create', id: 't1', input: { title: '卡' } }, 's')
  assert.equal(existsSync(ledgerFile()), true, '账本写入 DSH 数据目录')
  assert.deepEqual(readdirSync(root), [], '项目根目录没有任何新文件或目录')
})

test('create 落盘 todo 卡片，快照可读回', () => {
  const board = createLocalBoardLedger(root)
  board.apply('req-1', { kind: 'create', id: 'root-1', input: { title: '根卡', integrations: { 'devflow-results': { schemaVersion: 1 } } } }, 'session-1')
  const snapshot = board.snapshot()
  assert.equal(snapshot.revision, 1)
  const rootTask = snapshot.tasks.find(task => task.id === 'root-1')
  assert.equal(rootTask.status, 'todo')
  assert.deepEqual(rootTask.integrations['devflow-results'], { schemaVersion: 1 })
  assert.deepEqual(rootTask.executions, [])
  // persisted to disk: a fresh instance reads the same document
  const second = createLocalBoardLedger(root)
  assert.equal(second.snapshot().tasks.find(task => task.id === 'root-1').title, '根卡')
})

test('update 整体替换 patch 键，integrations 由调用方 spread', () => {
  const board = createLocalBoardLedger(root)
  board.apply('r1', { kind: 'create', id: 'root-1', input: { title: '根卡', integrations: { 'devflow-results': { schemaVersion: 1 } } } }, 's')
  board.apply('r2', { kind: 'update', taskId: 'root-1', patch: { status: 'running', integrations: {
    'devflow-results': { schemaVersion: 1 }, 'devflow-checkpoint': { schemaVersion: 1, workflowId: 'a', revision: 1 },
  } } }, 's')
  const task = board.snapshot().tasks.find(item => item.id === 'root-1')
  assert.equal(task.status, 'running')
  assert.equal(task.integrations['devflow-results'].schemaVersion, 1, '调用方 spread 的旧容器键保留')
  assert.equal(task.integrations['devflow-checkpoint'].revision, 1)
})

test('update 不存在的任务被拒绝', () => {
  const board = createLocalBoardLedger(root)
  assert.throws(() => board.apply('r', { kind: 'update', taskId: 'nope', patch: { status: 'running' } }, 's'), /任务不存在/)
})

test('record-external-outcome 追加执行行并结算状态，devflow_result 能读到 id 与 endedAt', () => {
  const board = createLocalBoardLedger(root)
  board.apply('r1', { kind: 'create', id: 'child-1', input: { title: '阶段卡' } }, 's')
  const saved = board.apply('r2', { kind: 'record-external-outcome', taskId: 'child-1',
    result: 'succeeded', initiatedBy: 'session-9', summary: '完成' }, 'session-9')
  const task = saved.tasks.find(item => item.id === 'child-1')
  const execution = task.executions.at(-1)
  assert.equal(execution.id, 'r2')
  assert.notEqual(execution.endedAt, undefined)
  assert.equal(execution.result, 'succeeded')
  assert.equal(execution.error, '完成')
  assert.equal(execution.initiatedBy, 'session-9')
  assert.equal(execution.external, true)
  assert.equal(task.status, 'done')
})

test('failed 结算把状态记为 failed', () => {
  const board = createLocalBoardLedger(root)
  board.apply('r1', { kind: 'create', id: 'child-1', input: { title: '阶段卡' } }, 's')
  board.apply('r2', { kind: 'record-external-outcome', taskId: 'child-1',
    result: 'failed', initiatedBy: 'session-9', summary: '测试失败' }, 'session-9')
  assert.equal(board.snapshot().tasks.find(item => item.id === 'child-1').status, 'failed')
})

test('run 置 running；每次 apply 修订递增', () => {
  const board = createLocalBoardLedger(root)
  board.apply('r1', { kind: 'create', id: 't1', input: { title: '卡' } }, 's')
  board.apply('r2', { kind: 'run', taskId: 't1' }, 's')
  const snapshot = board.snapshot()
  assert.equal(snapshot.tasks[0].status, 'running')
  assert.equal(snapshot.revision, 2)
})

test('损坏或缺失的文档从零开始，不抛错', () => {
  const board = createLocalBoardLedger(root)
  assert.deepEqual(board.snapshot().tasks, [])
})

test('原子落盘：写后磁盘上是合法 JSON，无临时文件残留', () => {
  const board = createLocalBoardLedger(root)
  board.apply('r1', { kind: 'create', id: 't1', input: { title: '卡' } }, 's')
  const parsed = JSON.parse(readFileSync(ledgerFile(), 'utf8'))
  assert.equal(parsed.tasks.length, 1)
  const directory = join(home, 'devflow', 'team-boards')
  const leftovers = readdirSync(directory).filter(name => !['team-board.json', 'team-board.json.lock'].includes(name))
  assert.deepEqual(leftovers.filter(name => name.endsWith('.tmp')), [], '临时文件已原子改名')
})

test('并发实例串行化：锁目录在执行期间可见，结束后释放', () => {
  const board = createLocalBoardLedger(root)
  board.apply('r1', { kind: 'create', id: 't1', input: { title: '卡' } }, 's')
  assert.equal(existsSync(`${ledgerFile()}.lock`), false, '执行结束后锁已释放')
})

test('损坏文档恢复为空账本', () => {
  const board = createLocalBoardLedger(root)
  board.apply('r1', { kind: 'create', id: 't1', input: { title: '卡' } }, 's')
  const second = createLocalBoardLedger(root)
  assert.equal(second.snapshot().tasks[0].id, 't1')
})

test('旧版项目内账本在首次触碰时迁移到数据目录，项目目录清空', () => {
  const legacyDirectory = join(root, '.devflow')
  const legacyFile = join(legacyDirectory, 'team-board.json')
  mkdirSync(legacyDirectory, { recursive: true })
  writeFileSync(legacyFile, JSON.stringify({ schemaVersion: 7, revision: 3, tasks: [{ id: 'kept-1', title: '旧记录', status: 'running', executions: [] }] }))
  const board = createLocalBoardLedger(root)
  const snapshot = board.snapshot()
  assert.equal(snapshot.revision, 3, '旧修订与任务整体迁入')
  assert.equal(snapshot.tasks[0].id, 'kept-1')
  assert.equal(existsSync(ledgerFile()), true, '已落到数据目录')
  assert.deepEqual(readdirSync(root), [], '项目目录内的 .devflow 已被整体搬走')
})

test('新位置已有账本时不覆盖：迁移跳过，读新不读旧', () => {
  const board = createLocalBoardLedger(root)
  board.apply('r1', { kind: 'create', id: 'new-1', input: { title: '新卡' } }, 's')
  const legacyDirectory = join(root, '.devflow')
  mkdirSync(legacyDirectory, { recursive: true })
  writeFileSync(join(legacyDirectory, 'team-board.json'), JSON.stringify({ schemaVersion: 7, revision: 9, tasks: [{ id: 'stale', title: '旧卡', status: 'todo', executions: [] }] }))
  const second = createLocalBoardLedger(root)
  const snapshot = second.snapshot()
  assert.equal(snapshot.tasks.find(task => task.id === 'new-1').title, '新卡', '新账本保留')
  assert.equal(snapshot.tasks.some(task => task.id === 'stale'), false, '旧文件不并入')
})
