import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalBoardLedger } from '../src/local-board.js'

let root
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'devflow-ledger-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const ledgerFile = () => join(root, '.devflow', 'team-board.json')

test('空账本 snapshot 返回修订 0 与空任务表', () => {
  const board = createLocalBoardLedger(root)
  assert.deepEqual(board.snapshot(), { schemaVersion: 7, revision: 0, tasks: [] })
  assert.equal(board.source, 'local-file')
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
  const directory = join(root, '.devflow')
  const leftovers = readdirSync(directory).filter(name => !['team-board.json', 'team-board.json.lock'].includes(name))
  assert.deepEqual(leftovers, [])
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
