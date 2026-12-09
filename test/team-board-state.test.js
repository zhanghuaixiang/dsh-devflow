import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectDevflowTeams } from '../src/team-board-state.js'
import { createLocalBoardLedger } from '../src/local-board.js'

let root
test.beforeEach?.call?.({}, () => {})
// node:test top-level hook alternatives: just build a temp root per test.
const tempRoot = () => mkdtempSync(join(tmpdir(), 'devflow-state-'))

const PIPELINE_TAG = { name: 'P2' }
const DEVFLOW_TAG = { name: 'DevFlow' }

function checkpointIntegration({ sessionId = 'session-A', phase = 'active', round = 1 } = {}) {
  return {
    schemaVersion: 1, workflowId: 'a1b2c3d4-e5f6-4789-a012-3456789abcde',
    runId: `workflow:a1b2c3d4-e5f6-4789-a012-3456789abcde`,
    revision: 3, ownerSessionId: sessionId, executionMode: 'current-session',
    phase, round, codeVersion: 'sha256:' + 'ab'.repeat(32), startedAt: 1, updatedAt: 2,
    stages: {},
  }
}

function resultsIntegration() {
  return { schemaVersion: 1 }
}

function devflowRoot(overrides = {}) {
  return {
    id: 'root-1', parentId: undefined, title: '实现看板面板', status: 'running',
    tags: [DEVFLOW_TAG, PIPELINE_TAG], archivedAt: undefined,
    integrations: { 'devflow-results': resultsIntegration(), 'devflow-checkpoint': checkpointIntegration() },
    executions: [], ...overrides,
  }
}

function stageTask(overrides = {}) {
  return {
    id: 'dev-1', parentId: 'root-1', title: '代码开发 · 实现看板面板', mode: 'devflow-developer',
    status: 'running', tags: [{ name: '代码开发' }], archivedAt: undefined, integrations: {},
    executions: [], ...overrides,
  }
}

test('非 DevFlow 根卡、带父卡与已归档卡都不进投影', () => {
  const tasks = [
    { id: 'plain', title: '普通卡', tags: [{ name: '别的' }] },
    { id: 'child', parentId: 'root-1', title: '子卡', tags: [DEVFLOW_TAG] },
    { id: 'archived', title: '已归档', tags: [DEVFLOW_TAG], archivedAt: 1 },
  ]
  const state = collectDevflowTeams({ snapshot: () => ({ tasks }) })
  assert.deepEqual(state.teams, [])
})

test('根卡被投影：档位、阶段、检查点与执行行齐全', () => {
  const tasks = [
    devflowRoot(),
    stageTask({
      executions: [{ id: 'exec-1', startedAt: 10, endedAt: 20, result: 'succeeded', initiatedBy: 'session-A' }],
    }),
  ]
  const state = collectDevflowTeams({ snapshot: () => ({ tasks }) })
  assert.equal(state.teams.length, 1)
  const team = state.teams[0]
  assert.equal(team.rootTaskId, 'root-1')
  assert.equal(team.pipeline, 'P2')
  assert.equal(team.phase, 'active')
  assert.equal(team.executionMode, 'current-session')
  assert.equal(team.round, 1)
  assert.equal(team.ownerSessionId, 'session-A')
  assert.equal(team.progress.stages, 1)
  const stage = team.stages[0]
  assert.equal(stage.taskId, 'dev-1')
  assert.equal(stage.label, '代码开发')
  assert.equal(stage.status, 'running', '无检查点记录、无结果、有执行行 → 在途 running')
  assert.equal(stage.executions.length, 1)
  assert.equal(stage.executions[0].result, 'succeeded')
})

test('检查点阶段状态优先于卡片列状态（在途 running）', () => {
  const checkpoint = checkpointIntegration()
  checkpoint.stages['dev-1'] = { role: 'devflow-developer', status: 'running', round: 1,
    codeVersion: 'sha256:' + 'cd'.repeat(32), subagentName: 'df-a1b2c3-dev-1-1-abcdef', subagentOwnerSessionId: 'sub-1' }
  const tasks = [devflowRoot({ integrations: { 'devflow-results': resultsIntegration(), 'devflow-checkpoint': checkpoint } }),
    stageTask({ status: 'todo' })]
  const team = collectDevflowTeams({ snapshot: () => ({ tasks }) }).teams[0]
  assert.equal(team.stages[0].status, 'running')
  assert.equal(team.stages[0].subagentName, 'df-a1b2c3-dev-1-1-abcdef')
  assert.equal(team.phase, 'active')
})

test('损坏的检查点让根卡带 brokenCheckpoint，其余团队照常投影', () => {
  const tasks = [
    devflowRoot({ id: 'bad', integrations: { 'devflow-results': resultsIntegration(), 'devflow-checkpoint': { schemaVersion: 1, workflowId: 'bad' } } }),
    devflowRoot({ id: 'good' }),
  ]
  const state = collectDevflowTeams({ snapshot: () => ({ tasks }) })
  assert.equal(state.teams.length, 2)
  assert.equal(state.teams.find(team => team.rootTaskId === 'bad').brokenCheckpoint, '协作检查点损坏或版本不支持，不能自动恢复。')
  assert.equal(state.teams.find(team => team.rootTaskId === 'good').brokenCheckpoint, undefined)
})

test('?session= 只返回该会话拥有的团队；无匹配时带 unmatched', () => {
  const tasks = [
    devflowRoot({ id: 'mine', integrations: { 'devflow-results': resultsIntegration(), 'devflow-checkpoint': checkpointIntegration({ sessionId: 'session-A' }) } }),
    devflowRoot({ id: 'theirs', integrations: { 'devflow-results': resultsIntegration(), 'devflow-checkpoint': checkpointIntegration({ sessionId: 'session-B' }) } }),
  ]
  const board = { snapshot: () => ({ tasks }) }
  assert.deepEqual(collectDevflowTeams(board, { session: 'session-A' }).teams.map(team => team.rootTaskId), ['mine'])
  const none = collectDevflowTeams(board, { session: 'nobody' })
  assert.deepEqual(none.teams, [])
  assert.equal(none.unmatched, 'nobody')
})

test('?root= 按根卡过滤', () => {
  const tasks = [devflowRoot({ id: 'r1' }), devflowRoot({ id: 'r2' })]
  const state = collectDevflowTeams({ snapshot: () => ({ tasks }) }, { rootTaskId: 'r2' })
  assert.deepEqual(state.teams.map(team => team.rootTaskId), ['r2'])
})

test('本地账本作为数据源：建卡后投影能读到 DevFlow 团队', () => {
  root = tempRoot()
  try {
    const board = createLocalBoardLedger(root)
    board.apply('r1', { kind: 'create', id: 'root-1', input: {
      title: '迁移账本协作', tags: [DEVFLOW_TAG, { name: 'P1' }],
      integrations: { 'devflow-results': resultsIntegration() },
    } }, 'session-L')
    board.apply('r2', { kind: 'create', id: 'analyst-1', input: {
      title: '需求分析 · 迁移账本协作', mode: 'devflow-analyst', parentId: 'root-1',
      tags: [{ name: '需求分析' }], integrations: {},
    } }, 'session-L')
    const state = collectDevflowTeams(board)
    assert.equal(state.source, 'local-file')
    assert.equal(state.teams.length, 1)
    assert.equal(state.teams[0].pipeline, 'P1')
    assert.equal(state.teams[0].progress.stages, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('结构化结果通过 stageRecord 一致性检查时随阶段一起投影', () => {
  const runId = 'workflow:a1b2c3d4-e5f6-4789-a012-3456789abcde'
  const tasks = [
    devflowRoot(),
    stageTask({
      id: 'test-1', mode: 'devflow-tester', status: 'done', title: '代码测试 · x',
      integrations: { 'devflow-results': { schemaVersion: 1, runId, executionId: 'exec-9',
        value: { round: 1, codeVersion: 'sha256:' + 'ab'.repeat(32), verdict: 'passed', review: 'not_applicable',
          decision: 'no_changes', summary: '测试通过', files: [], pending: [], tests: [], issues: [] } } },
      executions: [{ id: 'exec-9', startedAt: 1, endedAt: 2, result: 'succeeded', initiatedBy: 'session-A' }],
    }),
  ]
  const team = collectDevflowTeams({ snapshot: () => ({ tasks }) }).teams[0]
  const stage = team.stages[0]
  assert.equal(stage.result?.verdict, 'passed', '结果记录与最近执行一致时投影出来')
  assert.equal(stage.status, 'passed', 'done 卡 + 成功执行 + 检查点缺失 → passed')
})
