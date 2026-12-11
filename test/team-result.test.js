import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bindSessionTeam, sessionTeamIntegration } from '../src/team-session.js'
import {
  createStructuredOutcomeGuard, createTeamResultTool, RESULT_INTEGRATION,
  stageRecord, validateStageResult, workspaceVersion,
} from '../src/team-result.js'

const v1 = `sha256:${'1'.repeat(64)}`
const v2 = `sha256:${'2'.repeat(64)}`
function value(role, { pipeline = 'P4', ...patch } = {}) {
  return {
    round: 1, codeVersion: v1, verdict: 'passed', summary: 'Evidence',
    review: role === 'devflow-reviewer' || (role === 'devflow-tester' && pipeline !== 'P4') ? 'passed' : 'not_applicable',
    decision: role === 'devflow-analyst' ? 'change_required' : 'not_applicable',
    files: ['src/app.js'], pending: [], issues: [],
    tests: role === 'devflow-tester' ? [{ command: 'npm test', exitCode: 0, summary: '1 passed' }] : [],
    ...patch,
  }
}

function fixture(pipeline = 'P4', mode = 'current-session') {
  const agent = { session: { id: 'coordinator' } }
  const root = { id: 'root', status: 'running', tags: [{ name: 'DevFlow' }, { name: pipeline }],
    integrations: { [RESULT_INTEGRATION]: { schemaVersion: 1 }, ...(mode === 'current-session' ? sessionTeamIntegration('coordinator') : {}) },
    executions: mode === 'board' ? [{ id: 'run-1', sessionId: 'coordinator', startedAt: 1 }] : [],
  }
  const roles = { P1: ['analyst'], P2: ['developer', 'tester'], P3: ['analyst', 'developer', 'tester'], P4: ['analyst', 'developer', 'reviewer', 'tester'] }[pipeline]
  const tasks = [root, ...roles.map(role => ({ id: role, parentId: 'root', mode: `devflow-${role}`, status: 'todo', tags: [], executions: [] }))]
  const calls = []
  const board = {
    snapshot: () => ({ tasks }),
    apply(id, action) {
      calls.push(action)
      const task = tasks.find(item => item.id === action.taskId)
      if (action.kind === 'update') Object.assign(task, action.patch)
      if (action.kind === 'record-external-outcome') {
        task.executions.push({ id, result: action.result, endedAt: 2, error: action.summary, external: true })
        task.status = action.result === 'succeeded' ? 'done' : 'failed'
      }
      return { tasks }
    },
  }
  if (mode === 'current-session') bindSessionTeam(agent, board, root.id, tasks.slice(1).map(task => task.mode))
  let version = v1
  const dependencies = { getBoard: () => board, getRoot: () => '/workspace', getVersion: async () => ({ codeVersion: version, files: ['src/app.js'] }) }
  const tool = createTeamResultTool(dependencies)
  const exec = { agent }
  const record = (role, patch) => tool.execute({ action: 'record', rootTaskId: root.id, taskId: role, result: value(`devflow-${role}`, { pipeline, ...patch }) }, exec)
  const check = () => tool.execute({ action: 'check', rootTaskId: root.id }, exec)
  return { tool, tasks, root, board, agent, calls, dependencies, exec, record, check, setVersion: next => { version = next } }
}

test('结果字段严格校验：缺字段、未知字段、无效路径和非法轮次均拒绝', () => {
  for (const patch of [{ round: 0 }, { round: 4 }, { codeVersion: 'HEAD' }, { files: ['../secret'] }, { files: ['C:/secret'] },
    { files: ['src/app.js', 'src/app.js'] }, { unknown: true }, { pending: undefined }, { summary: '' }]) {
    assert.throws(() => validateStageResult(value('devflow-developer', patch), 'devflow-developer', 'P4'))
  }
  const missing = value('devflow-developer')
  delete missing.tests
  assert.throws(() => validateStageResult(missing, 'devflow-developer', 'P4'))
  assert.deepEqual(validateStageResult(value('devflow-developer'), 'devflow-developer', 'P4'), value('devflow-developer'))
})

test('审核要求修改、阻断问题和待决策项不能通过，即使摘要声称通过', () => {
  for (const patch of [{ review: 'changes_requested' }, { pending: ['User decision'] },
    { issues: [{ path: 'src/app.js', line: 3, severity: 'blocking', message: 'Broken' }] }]) {
    assert.throws(() => validateStageResult(value('devflow-reviewer', { summary: 'Passed', ...patch }), 'devflow-reviewer', 'P4'))
  }
  assert.equal(validateStageResult(value('devflow-reviewer', { verdict: 'failed', review: 'changes_requested' }), 'devflow-reviewer', 'P4').verdict, 'failed')
})

test('测试必须真实执行并取得零退出码；P2/P3 轻量审核也必须通过', () => {
  for (const patch of [{ tests: [] }, { tests: [{ command: 'npm test', exitCode: null, summary: 'Timed out' }] },
    { tests: [{ command: 'npm test', exitCode: 1, summary: 'Failed' }] }]) {
    assert.throws(() => validateStageResult(value('devflow-tester', patch), 'devflow-tester', 'P4'))
  }
  assert.throws(() => validateStageResult(value('devflow-tester', { pipeline: 'P2', review: 'changes_requested' }), 'devflow-tester', 'P2'))
  assert.throws(() => validateStageResult(value('devflow-tester', { pipeline: 'P2', review: 'not_applicable' }), 'devflow-tester', 'P2'))
  assert.throws(() => validateStageResult(value('devflow-analyst', { decision: 'not_applicable' }), 'devflow-analyst', 'P1'))
})

test('当前会话和看板主控都能获取结构化交接、记录并检查完整 P4', async () => {
  for (const mode of ['current-session', 'board']) {
    const f = fixture('P4', mode)
    assert.equal((await f.check()).ok, false)
    for (const role of ['analyst', 'developer', 'reviewer', 'tester']) {
      const result = await f.record(role)
      assert.equal(result.ok, true, result.message)
    }
    const snapshot = await f.tool.execute({ action: 'snapshot', rootTaskId: 'root' }, f.exec)
    assert.equal(snapshot.codeVersion, v1)
    assert.deepEqual(snapshot.stages.find(stage => stage.role === 'devflow-developer').result.files, ['src/app.js'])
    assert.equal((await f.check()).ok, true)
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot)
    assert.match(f.tasks[2].executions[0].error, /DevFlow result v1:/)
  }
})

test('角色子会话、普通会话和其他根卡不能越权读写结果', async () => {
  const f = fixture()
  for (const action of ['snapshot', 'record', 'check']) {
    assert.equal((await f.tool.execute({ action, rootTaskId: 'root', taskId: 'developer', result: value('devflow-developer') },
      { agent: { session: { id: 'outsider' } } })).ok, false)
  }
  assert.equal(f.calls.length, 0)
  assert.equal((await f.tool.execute({ action: 'record', rootTaskId: 'root', taskId: 'other', result: value('devflow-developer') }, f.exec)).ok, false)
})

test('返工后不能沿用上一轮审核或测试，即使文件内容没有变化；最多 3 轮', async () => {
  const f = fixture()
  for (const role of ['analyst', 'developer', 'reviewer', 'tester']) assert.equal((await f.record(role)).ok, true)
  assert.equal((await f.check()).ok, true)
  assert.equal((await f.record('developer')).ok, false)
  assert.equal((await f.record('developer', { round: 2 })).ok, true)
  assert.equal((await f.check()).ok, false)
  assert.equal((await f.record('tester')).ok, false)
  for (const role of ['reviewer', 'tester']) assert.equal((await f.record(role, { round: 2 })).ok, true)
  assert.equal((await f.check()).ok, true)
  // 第 2 轮通过后再返工：第 3 轮合法，验证必须跟随 round 3。
  assert.equal((await f.record('developer', { round: 3 })).ok, true)
  assert.equal((await f.check()).ok, false)
  assert.equal((await f.record('tester')).ok, false)
  for (const role of ['reviewer', 'tester']) assert.equal((await f.record(role, { round: 3 })).ok, true)
  assert.equal((await f.check()).ok, true)
  // 第 3 轮之后没有第 4 轮：schema 直接拒绝。
  assert.equal((await f.record('developer', { round: 4 })).ok, false)
})

test('验证后代码变化会阻止整体成功，旧版本验证不能冒充新版本', async () => {
  const f = fixture()
  for (const role of ['analyst', 'developer', 'reviewer', 'tester']) await f.record(role)
  f.setVersion(v2)
  assert.equal((await f.check()).ok, false)
  assert.equal((await f.record('tester')).ok, false)
  assert.equal((await f.record('tester', { codeVersion: v2 })).ok, false)
  assert.equal((await f.record('developer', { round: 2, codeVersion: v2 })).ok, true)
  for (const role of ['reviewer', 'tester']) assert.equal((await f.record(role, { round: 2, codeVersion: v2 })).ok, true)
  assert.equal((await f.check()).ok, true)
})

test('开发文件必须确有改动；失败结果保留证据而非假成功', async () => {
  const f = fixture('P2')
  assert.equal((await f.record('developer', { files: ['src/missing.js'] })).ok, false)
  assert.equal(f.calls.length, 0)
  assert.equal((await f.record('developer')).ok, true)
  const failed = await f.record('tester', { verdict: 'blocked', pending: ['Missing dependency'], tests: [{ command: 'npm test', exitCode: null, summary: 'No dependency' }] })
  assert.equal(failed.ok, true)
  assert.deepEqual(failed.result.pending, ['Missing dependency'])
  assert.equal((await f.check()).ok, false)
})

test('无需改动必须有结构化分析依据和明确跳过，裸 move-done 不足以成功', async () => {
  const f = fixture('P3')
  assert.equal((await f.record('analyst', { decision: 'no_changes' })).ok, true)
  for (const task of f.tasks.slice(2)) task.status = 'done'
  assert.equal((await f.check()).ok, false)
  for (const task of f.tasks.slice(2)) task.tags.push({ name: '跳过：无需改动' })
  assert.equal((await f.check()).ok, true)
})

test('取消等跳过原因或实际执行过的阶段不能绕过成功门禁', async () => {
  for (const reason of ['跳过：取消', '跳过：无需改动']) {
    const f = fixture('P3')
    await f.record('analyst', { decision: 'no_changes' })
    for (const task of f.tasks.slice(2)) {
      task.status = 'done'
      task.tags.push({ name: reason })
    }
    if (reason === '跳过：无需改动') f.tasks[2].executions.push({ id: 'bare-failure', endedAt: 3, result: 'failed' })
    assert.equal((await f.check()).ok, false)
  }
})

test('Git 故障时仍可保存已派发阶段的失败证据，但不能记录通过', async () => {
  const f = fixture('P2')
  await f.record('developer')
  const tool = createTeamResultTool({ ...f.dependencies, getVersion: async () => { throw new Error('Git unavailable') } })
  const args = { action: 'record', rootTaskId: 'root', taskId: 'tester',
    result: value('devflow-tester', { pipeline: 'P2', verdict: 'blocked', pending: ['Git unavailable'], tests: [{ command: 'git status', exitCode: null, summary: 'Git unavailable' }] }) }
  const saved = await tool.execute(args, f.exec)
  assert.equal(saved.ok, true)
  assert.deepEqual(saved.result.pending, ['Git unavailable'])
  args.result = value('devflow-tester', { pipeline: 'P2' })
  assert.equal((await tool.execute(args, f.exec)).ok, false)
})

test('结构化数据必须对应最新真实执行记录，裸结果覆盖或跨运行记录均失效', async () => {
  const f = fixture('P2', 'board')
  await f.record('developer')
  await f.record('tester')
  assert.equal((await f.check()).ok, true)
  f.tasks[2].executions.push({ id: 'bare', endedAt: 3, result: 'succeeded' })
  assert.equal((await f.check()).ok, false)
  f.root.executions = [{ id: 'run-2', sessionId: 'coordinator' }]
  assert.equal(stageRecord(f.tasks[1], 'board:run-2'), undefined)
  assert.equal((await f.check()).ok, false)
})

test('看板不保留结构化字段时报告失败，不把裸执行记录当作成功依据', async () => {
  const f = fixture('P2')
  const apply = f.board.apply
  f.board.apply = (id, action) => action.kind === 'update' ? f.board.snapshot() : apply(id, action)
  const result = await f.record('developer')
  assert.equal(result.ok, false)
  assert.match(result.message, /未保留/)
  assert.equal((await f.check()).ok, false)
})

test('结构化护栏阻止裸阶段成功和未验证根卡成功；旧任务及失败收尾保持兼容', async () => {
  const f = fixture('P2')
  const guard = createStructuredOutcomeGuard(f.dependencies)
  const exec = taskId => ({ ...f.exec, name: 'task_board_manage', arguments: { action: 'record-external-outcome', taskId, result: 'succeeded' } })
  assert.match(await guard(exec('developer')), /devflow_result/)
  assert.match(await guard(exec('root')), /不能/)
  await f.record('developer')
  await f.record('tester')
  assert.equal(await guard(exec('root')), undefined)
  f.setVersion(v2)
  assert.match(await guard(exec('root')), /过期/)
  const failed = exec('root')
  failed.arguments.result = 'failed'
  assert.equal(await guard(failed), undefined)
  delete f.root.integrations[RESULT_INTEGRATION]
  assert.equal(await guard(exec('root')), undefined)
})

test('P1 纯分析可独立收尾，但待决策项不能伪装为成功', async () => {
  const f = fixture('P1')
  assert.equal((await f.record('analyst', { verdict: 'blocked', pending: ['Choose API'] })).ok, true)
  assert.equal((await f.check()).ok, false)
  assert.equal((await f.record('analyst')).ok, true)
  assert.equal((await f.check()).ok, true)
  f.setVersion(v2)
  assert.equal((await f.check()).ok, false)
})

test('异步读取版本期间主控结束时重新核验授权，不再回填阶段', async () => {
  const f = fixture('P2')
  const tool = createTeamResultTool({
    ...f.dependencies,
    getVersion: async () => {
      f.root.executions.push({ id: 'finished', endedAt: 3, result: 'failed' })
      return { codeVersion: v1, files: ['src/app.js'] }
    },
  })
  const result = await tool.execute({ action: 'record', rootTaskId: 'root', taskId: 'developer', result: value('devflow-developer') }, f.exec)
  assert.equal(result.ok, false)
  assert.equal(f.calls.length, 0)
})

test('版本读取失败不写入结果、不放行根卡成功', async () => {
  const f = fixture('P2')
  const dependencies = { ...f.dependencies, getVersion: async () => { throw new Error('Git unavailable') } }
  const tool = createTeamResultTool(dependencies)
  assert.equal((await tool.execute({ action: 'record', rootTaskId: 'root', taskId: 'developer', result: value('devflow-developer') }, f.exec)).ok, false)
  assert.equal(f.calls.length, 0)
  const guard = createStructuredOutcomeGuard(dependencies)
  assert.match(await guard({ ...f.exec, name: 'task_board_manage', arguments: { action: 'record-external-outcome', taskId: 'root', result: 'succeeded' } }), /Git unavailable/)
})

test('Git 指纹覆盖已暂存、未暂存及未跟踪内容，整理暂存不改变代码版本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devflow-result-'))
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'pipe' })
  try {
    git('init')
    await writeFile(join(root, 'app.js'), 'export const value = 1\n')
    git('add', 'app.js')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture')
    const base = await workspaceVersion(root)
    await writeFile(join(root, 'app.js'), 'export const value = 2\n')
    const modified = await workspaceVersion(root)
    assert.notEqual(modified.codeVersion, base.codeVersion)
    git('add', 'app.js')
    assert.equal((await workspaceVersion(root)).codeVersion, modified.codeVersion)
    await writeFile(join(root, 'new.js'), 'first\n')
    const added = await workspaceVersion(root)
    assert.ok(added.files.includes('new.js'))
    git('add', 'new.js')
    assert.equal((await workspaceVersion(root)).codeVersion, added.codeVersion)
    await writeFile(join(root, 'new.js'), 'other\n')
    assert.notEqual((await workspaceVersion(root)).codeVersion, added.codeVersion)
    git('add', 'new.js')
    git('rm', '--cached', 'new.js')
    await rm(join(root, 'new.js'))
    assert.equal((await workspaceVersion(root)).codeVersion, modified.codeVersion)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
