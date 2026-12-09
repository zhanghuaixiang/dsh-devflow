/**
 * DevFlow visualization panel — read-only agent-teams formation view.
 *
 * Mirrors dsh-agent-teams' ActivityPanel composition (TeamSection +
 * DependencyMap + ProgressOverview), projected onto DevFlow's pipeline
 * reality: the root card is the team, each pipeline stage is a member
 * station, and the stage chain (analysis → develop → test → …) renders
 * as the reference panel's compact left-to-right DAG.
 *
 * Read-only: no actions, no `apply` affordances, no navigation — the
 * only interaction is the collapse toggles. All colors use host theme
 * variables; the host allocates the space (no fixed positioning).
 */
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { pollState } from './state-polling.js'

const PIPELINE_LABELS = {
  P0: 'P0 直做',
  P1: 'P1 只分析',
  P2: 'P2 改+验',
  P3: 'P3 标准',
  P4: 'P4 全量',
}

const SOURCE_HINTS = {
  'task-board': null,
  'local-file': '（本地账本）',
  unavailable: '（看板服务不可用）',
}

/* ------------------------------------------------------------------ */
/* Agent-teams DAG layout (compactDagLayout / taskStages, verbatim     */
/* shape from dsh-agent-teams client.js, adapted to already-projected  */
/* depth fields our server sends).                                     */
/* ------------------------------------------------------------------ */

const NODE_WIDTH = 168
const NODE_HEIGHT = 44
const COLUMN_GAP = 34
const ROW_GAP = 10

function compactDagLayout(tasks) {
  const byDepth = new Map()
  for (const task of tasks) {
    const depth = Number.isFinite(task.depth) ? Math.max(0, Math.floor(task.depth)) : 0
    const stage = byDepth.get(depth) ?? []
    stage.push(task)
    byDepth.set(depth, stage)
  }
  const stages = [...byDepth.entries()]
    .sort(([left], [right]) => left - right)
    .map(([depth, stageTasks]) => ({ depth, tasks: stageTasks.slice() }))

  const positions = new Map()
  const nodes = []
  for (const [, stage] of stages.entries()) {
    for (const [row, task] of stage.tasks.entries()) {
      const x = stage.depth * (NODE_WIDTH + COLUMN_GAP)
      const y = row * (NODE_HEIGHT + ROW_GAP)
      positions.set(task.id, { x, y })
      nodes.push({ task, x, y })
    }
  }
  const edges = []
  for (const task of tasks) {
    const target = positions.get(task.id)
    if (target === undefined) continue
    for (const dependency of task.dependencies ?? []) {
      const source = positions.get(dependency)
      if (source === undefined) continue
      const x1 = source.x + NODE_WIDTH
      const y1 = source.y + NODE_HEIGHT / 2
      const x2 = target.x
      const y2 = target.y + NODE_HEIGHT / 2
      edges.push({
        from: dependency,
        to: task.id,
        path: `M${x1} ${y1}C${x1 + 14} ${y1},${x2 - 14} ${y2},${x2} ${y2}`,
      })
    }
  }
  const rows = Math.max(1, ...stages.map(stage => stage.tasks.length))
  return {
    width: stages.length === 0 ? 0 : stages.length * NODE_WIDTH + (stages.length - 1) * COLUMN_GAP,
    height: stages.length === 0 ? 0 : rows * NODE_HEIGHT + (rows - 1) * ROW_GAP,
    nodes,
    edges,
  }
}

/* ------------------------------------------------------------------ */
/* Shared palette helpers (agent-teams ACCENTS / taskTone).            */
/* ------------------------------------------------------------------ */

const ACCENTS = [
  'var(--dsw-alias-state-business-primary, #1f6feb)',
  'var(--dsw-alias-state-success, #1a7f37)',
  'var(--dsw-alias-state-error, #cf222e)',
  'var(--dsw-alias-state-warning, #9e6a03)',
  'var(--dsw-alias-label-tertiary, #8b8b94)',
]

function stableHash(value) {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) hash = (hash << 5) - hash + value.charCodeAt(index) | 0
  return Math.abs(hash)
}

function accentOf(id) {
  return ACCENTS[stableHash(String(id)) % ACCENTS.length] ?? ACCENTS[0]
}

function memberInitial(name) {
  return String(name ?? '').trim().slice(0, 1).toUpperCase() || '?'
}

/** agent-teams taskTone: failed/cancelled keep their tone, else the visual state. */
function taskTone(state, status) {
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return state
}

const STATE_COLORS = {
  completed: 'var(--dsw-alias-state-success, #1a7f37)',
  running: 'var(--dsw-alias-state-business-primary, #1f6feb)',
  claimed: 'var(--dsw-alias-state-warning, #9e6a03)',
  blocked: 'var(--dsw-alias-state-error, #cf222e)',
  failed: 'var(--dsw-alias-state-error, #cf222e)',
  cancelled: 'var(--dsw-alias-label-tertiary, #8b8b94)',
  open: 'var(--dsw-alias-label-tertiary, #8b8b94)',
  pending: 'var(--dsw-alias-label-tertiary, #8b8b94)',
}

const STATE_LABELS = {
  completed: '已完成',
  running: '运行中',
  claimed: '已认领',
  blocked: '受阻',
  failed: '失败',
  cancelled: '已取消',
  open: '待开始',
  pending: '待开始',
  passed: '已完成',
  uncertain: '待确认',
  starting: '启动中',
}

const stateColor = state => STATE_COLORS[state] ?? STATE_COLORS.pending
const stateLabel = state => STATE_LABELS[state] ?? state

/* ------------------------------------------------------------------ */
/* CSS (single injected stylesheet, agent-teams module-css pattern).   */
/* ------------------------------------------------------------------ */

const CSS_TEXT = `
[data-plugin-devflow-panel] {
  font-size: 13px;
  color: var(--dsw-alias-label-primary, #1f2328);
  font-variant-numeric: tabular-nums;
  /* agent-teams TeamConsole root pattern: fill the tab pane and own the
     scroll — the host's tab body clips without providing a scrollbar. */
  height: 100%;
  max-height: 100%;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
}
[data-plugin-devflow-panel] * { box-sizing: border-box; }

.dfp-team { border: 1px solid var(--dsw-alias-border-l2, #eaeef2); border-radius: 10px; margin-bottom: 10px; overflow: hidden; background: var(--dsw-alias-bg-layer-1, transparent); }
.dfp-team-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--dsw-alias-border-l2, #eaeef2); }
.dfp-team-name { font-weight: 650; font-size: 13px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.dfp-chip { flex: none; display: inline-block; padding: 0 6px; border-radius: 4px; font-size: 11px; line-height: 18px; white-space: nowrap; }
.dfp-chip[data-tone="pipeline"] { color: var(--dsw-alias-state-business-primary, #1f6feb); background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 12%, transparent); }
.dfp-chip[data-tone="neutral"] { color: var(--dsw-alias-label-secondary, #57606a); background: var(--dsw-alias-bg-layer-2, #eaeef2); }
.dfp-chip[data-tone="active"] { color: var(--dsw-alias-state-success, #1a7f37); background: color-mix(in srgb, var(--dsw-alias-state-success, #1a7f37) 12%, transparent); }
.dfp-chip[data-tone="warning"] { color: var(--dsw-alias-state-error, #cf222e); background: color-mix(in srgb, var(--dsw-alias-state-error, #cf222e) 10%, transparent); }

.dfp-progress { display: flex; align-items: center; gap: 6px; padding: 8px 12px 0; }
.dfp-segments { display: flex; gap: 3px; flex: 1; }
.dfp-segment { flex: 1; height: 4px; border-radius: 2px; background: var(--dsw-alias-bg-layer-2, #eaeef2); }
.dfp-segment[data-state] { background: var(--seg, var(--dsw-alias-bg-layer-2, #eaeef2)); }
.dfp-legend { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8b8b94); flex: none; }

.dfp-section-toggle { display: flex; width: 100%; align-items: center; gap: 6px; border: 0; background: none; color: inherit; font: inherit; font-size: 11px; font-weight: 650; letter-spacing: .4px; text-transform: uppercase; color: var(--dsw-alias-label-secondary, #57606a); padding: 10px 12px 6px; cursor: pointer; text-align: left; }
.dfp-section-toggle:hover { color: var(--dsw-alias-state-business-primary, #1f6feb); }
.dfp-chevron { transition: transform .12s; flex: none; }
.dfp-chevron[data-open="true"] { transform: rotate(90deg); }

/* --- Formation (member rows): agent-teams delegationTree pattern --- */
.dfp-members { display: flex; flex-direction: column; padding: 0 12px 8px; }
.dfp-member-block { display: flex; flex-direction: column; position: relative; padding: 3px 0 7px; }
.dfp-member-branch { position: absolute; right: 100%; top: 27px; width: 20px; height: 1px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 48%, var(--dsw-alias-border-l2, #eaeef2)); }
.dfp-member-branch:before { content: ""; position: absolute; right: -1px; top: -2px; width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-state-business-primary, #1f6feb); }
.dfp-member-row { display: grid; grid-template-columns: 40px minmax(0,1fr) auto; align-items: center; gap: 8px; width: 100%; min-height: 46px; border: 0; background: none; color: inherit; font: inherit; text-align: left; padding: 4px 6px; border-radius: 8px; cursor: default; }
.dfp-member-row[data-activity="working"] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 6%, transparent); }
.dfp-avatar { position: relative; width: 34px; height: 34px; }
.dfp-initial { width: 34px; height: 34px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; color: #fff; font-size: 14px; font-weight: 600; }
.dfp-state-dot { position: absolute; right: -4px; bottom: -3px; width: 11px; height: 11px; border-radius: 50%; border: 2px solid var(--dsw-alias-bg-layer-1, #fff); }
.dfp-state-dot[data-activity="working"] { animation: dfp-pulse 1.8s ease-in-out infinite; }
@keyframes dfp-pulse { 0%, 100% { transform: scale(.9); opacity: .85; } 50% { transform: scale(1.12); opacity: 1; } }
.dfp-member-line { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.dfp-member-name { font-weight: 600; font-size: 13px; }
.dfp-member-role { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8b8b94); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dfp-member-state { flex: none; font-size: 11px; color: var(--dsw-alias-label-secondary, #57606a); display: inline-flex; align-items: center; gap: 4px; }
.dfp-member-count { font-size: 12px; color: var(--dsw-alias-label-tertiary, #8b8b94); font-variant-numeric: tabular-nums; flex: none; }

/* --- DAG (DependencyMap pattern) --- */
.dfp-dag-viewport { overflow: auto; padding: 2px 12px 10px; }
.dfp-dag-canvas { position: relative; }
.dfp-dag-edges { position: absolute; inset: 0; }
.dfp-dag-edge { fill: none; stroke: var(--dsw-alias-border-l2, #d0d7de); stroke-width: 1.5; }
.dfp-dag-edge[data-active="true"] { stroke: var(--dsw-alias-state-business-primary, #1f6feb); }
.dfp-dag-node { position: absolute; display: flex; flex-direction: column; justify-content: center; gap: 2px; padding: 4px 8px; border: 1px solid var(--dsw-alias-border-l2, #eaeef2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #fff); color: inherit; font: inherit; text-align: left; cursor: pointer; overflow: hidden; }
.dfp-dag-node:hover { border-color: var(--dsw-alias-state-business-primary, #1f6feb); }
.dfp-dag-node[data-state="running"] { border-color: var(--dsw-alias-state-business-primary, #1f6feb); }
.dfp-dag-node[data-state="completed"] { border-color: color-mix(in srgb, var(--dsw-alias-state-success, #1a7f37) 55%, var(--dsw-alias-border-l2, #eaeef2)); }
.dfp-dag-node[data-state="failed"], .dfp-dag-node[data-state="blocked"] { border-color: var(--dsw-alias-state-error, #cf222e); }
.dfp-dag-head { display: flex; align-items: center; gap: 5px; font-size: 11px; color: var(--dsw-alias-label-tertiary, #8b8b94); min-width: 0; }
.dfp-dag-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.dfp-dag-label { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dfp-dag-running { position: absolute; right: 6px; top: 6px; width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-state-business-primary, #1f6feb); animation: dfp-pulse 1.4s ease-in-out infinite; }
`

function usePanelStyle() {
  useEffect(() => {
    const style = document.createElement('style')
    style.setAttribute('data-plugin', 'dsh-ics-devflow')
    style.textContent = CSS_TEXT
    document.head.appendChild(style)
    return () => style.remove()
  }, [])
}

function Chevron({ open }) {
  return (
    <svg
      className="dfp-chevron"
      data-open={open}
      width="9"
      height="9"
      viewBox="0 0 10 10"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M3.5 2l3 3-3 3" />
    </svg>
  )
}

function Chip({ tone = 'neutral', children, title }) {
  return (
    <span className="dfp-chip" data-tone={tone} title={title}>{children}</span>
  )
}

/* ------------------------------------------------------------------ */
/* DependencyMap (agent-teams DAG): columns are depth stages, edges    */
/* are cubic curves, nodes are stage cards with state dots.            */
/* ------------------------------------------------------------------ */

function DependencyMap({ tasks }) {
  const [open, setOpen] = useState(true)
  const [hoverTaskId, setHoverTaskId] = useState(null)
  const hoverTimer = useRef(null)
  const layout = useMemo(() => compactDagLayout(tasks), [tasks])
  const related = useMemo(() => {
    if (hoverTaskId === null) return null
    const ids = new Set([hoverTaskId])
    const task = tasks.find(item => item.id === hoverTaskId)
    for (const dependency of task?.dependencies ?? []) ids.add(dependency)
    for (const item of tasks) {
      if ((item.dependencies ?? []).includes(hoverTaskId)) ids.add(item.id)
    }
    return ids
  }, [hoverTaskId, tasks])

  const scheduleHover = id => {
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current)
    hoverTimer.current = id === null ? null : setTimeout(() => { hoverTimer.current = null; setHoverTaskId(id) }, 180)
  }
  useEffect(() => () => { if (hoverTimer.current !== null) clearTimeout(hoverTimer.current) }, [])

  if (tasks.length === 0) return null
  return (
    <section>
      <button
        type="button"
        className="dfp-section-toggle"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
      >
        <Chevron open={open} />
        <span>阶段流水线</span>
        <span style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0, marginLeft: 'auto' }}>
          {hoverTaskId === null ? '悬停查看上下游' : `已选 ${hoverTaskId.slice(0, 8)}`}
        </span>
      </button>
      {!open ? null : (
        <div className="dfp-dag-viewport">
          <div className="dfp-dag-canvas" style={{ width: layout.width, height: layout.height }}>
            <svg className="dfp-dag-edges" width={layout.width} height={layout.height} aria-hidden>
              {layout.edges.map(edge => {
                const active = related !== null && related.has(edge.from) && related.has(edge.to)
                return <path key={`${edge.from}:${edge.to}`} className="dfp-dag-edge" d={edge.path} data-active={active} />
              })}
            </svg>
            {layout.nodes.map(({ task, x, y }) => (
              <button
                key={task.id}
                type="button"
                className="dfp-dag-node"
                style={{ left: x, top: y, width: NODE_WIDTH, height: NODE_HEIGHT }}
                data-task-id={task.id}
                data-state={taskTone(task.state, task.status)}
                onMouseEnter={() => scheduleHover(task.id)}
                onMouseLeave={() => scheduleHover(null)}
              >
                {task.state === 'running' ? <span className="dfp-dag-running" aria-hidden /> : null}
                <span className="dfp-dag-head">
                  <span className="dfp-dag-dot" style={{ background: stateColor(taskTone(task.state, task.status)) }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{task.assignee || '未认领'}</span>
                </span>
                <span className="dfp-dag-label" title={task.subject}>{task.subject}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* ProgressOverview: one segment per task, agent-teams legend.         */
/* ------------------------------------------------------------------ */

function ProgressOverview({ tasks }) {
  if (tasks.length === 0) return null
  const running = tasks.filter(task => task.state === 'running').length
  const blocked = tasks.filter(task => task.state === 'blocked' || task.status === 'failed').length
  const completed = tasks.filter(task => task.status === 'completed' || task.state === 'completed').length
  return (
    <div className="dfp-progress" data-progress-summary>
      <span className="dfp-segments" aria-hidden>
        {tasks.map(task => (
          <span
            key={task.id}
            className="dfp-segment"
            data-state={taskTone(task.state, task.status)}
            style={{ '--seg': stateColor(taskTone(task.state, task.status)) }}
          />
        ))}
      </span>
      <span className="dfp-legend">
        {completed}/{tasks.length}{running > 0 ? ` · 运行 ${running}` : ''}{blocked > 0 ? ` · 受阻 ${blocked}` : ''}
      </span>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* TeamSection: formation (member rows) — avatar + name/role + state + */
/* done/total, agent-teams TeamSection pattern.                        */
/* ------------------------------------------------------------------ */

function MemberRow({ member }) {
  const working = member.activity === 'working'
  return (
    <div className="dfp-member-block" data-activity={member.activity}>
      <span className="dfp-member-branch" aria-hidden />
      <div className="dfp-member-row" data-activity={member.activity}>
        <span className="dfp-avatar">
          <span className="dfp-initial" style={{ background: accentOf(member.id) }}>{memberInitial(member.name)}</span>
          <span
            className="dfp-state-dot"
            data-activity={member.activity}
            style={{ background: working ? 'var(--dsw-alias-state-success, #3fb950)' : 'var(--dsw-alias-label-tertiary, #8b8b94)' }}
          />
        </span>
        <span style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
          <span className="dfp-member-line">
            <span className="dfp-member-name">{member.name}</span>
            {member.role ? <span className="dfp-member-role">{member.role}</span> : null}
          </span>
          <span className="dfp-member-state" data-activity={member.activity}>
            {working ? '● 执行任务中' : '○ 空闲'}
          </span>
        </span>
        <span className="dfp-member-count">{member.done}/{member.total}</span>
      </div>
    </div>
  )
}

function FormationSection({ members }) {
  const [open, setOpen] = useState(true)
  const workingCount = members.filter(member => member.activity === 'working').length
  return (
    <section>
      <button
        type="button"
        className="dfp-section-toggle"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
      >
        <Chevron open={open} />
        <span>成员编队</span>
        <span style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0, marginLeft: 'auto' }}>
          {members.length} 名{workingCount > 0 ? ` · ${workingCount} 个在工作` : ''}
        </span>
      </button>
      {!open ? null : (
        <div className="dfp-members">
          {members.map(member => <MemberRow key={member.id} member={member} />)}
        </div>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* Team card: header + progress + DAG + formation (TeamSection order). */
/* ------------------------------------------------------------------ */

function TeamCard({ team }) {
  const tasks = Array.isArray(team.tasks) ? team.tasks : []
  const members = Array.isArray(team.members) ? team.members : []
  const active = team.phase === 'active'
  return (
    <section className="dfp-team" data-team-id={team.rootTaskId}>
      <header className="dfp-team-head">
        <span className="dfp-team-name" title={team.title}>{team.title}</span>
        {team.pipeline ? <Chip tone="pipeline">{PIPELINE_LABELS[team.pipeline] ?? team.pipeline}</Chip> : null}
        <Chip tone={active ? 'active' : team.brokenCheckpoint ? 'warning' : 'neutral'}>
          {team.brokenCheckpoint ? '检查点异常' : active ? '进行中' : '已就绪'}
        </Chip>
      </header>
      {team.brokenCheckpoint ? (
        <div style={{ padding: '6px 12px', fontSize: 12, color: 'var(--dsw-alias-state-error, #cf222e)' }}>
          ⚠ {team.brokenCheckpoint}
        </div>
      ) : null}
      <ProgressOverview tasks={tasks} />
      <DependencyMap tasks={tasks} />
      <FormationSection members={members} />
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* Polling hook (unchanged contract: hot/probe, ?session= filter).     */
/* ------------------------------------------------------------------ */

function useDevflowState(sessionId) {
  usePanelStyle()

  const [state, setState] = useState(null)
  const [error, setError] = useState(null)
  const pollRef = useRef(null)

  useEffect(() => {
    const handle = pollState('/plugins/dsh-ics-devflow/state', { sessionId })
    pollRef.current = handle
    handle.firstTick.then(body => {
      setState(body)
      setError(handle.error)
    })
    return () => {
      pollRef.current = null
      handle.stop()
    }
  }, [sessionId])

  useEffect(() => {
    const id = setInterval(() => {
      const handle = pollRef.current
      if (!handle) return
      if (handle.state && handle.state !== state) setState(handle.state)
      setError(handle.error)
    }, 1500)
    return () => clearInterval(id)
  }, [state])

  return {
    teams: state?.teams ?? [],
    source: state?.source ?? 'unavailable',
    error,
  }
}

function HeaderRow({ source, error }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
      <span style={{ fontWeight: 700, fontSize: 13 }}>DevFlow 面板</span>
      {SOURCE_HINTS[source] ? (
        <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #8b8b94)' }}>{SOURCE_HINTS[source]}</span>
      ) : null}
      {error ? (
        <span style={{ fontSize: 11, color: 'var(--dsw-alias-state-error, #f85149)' }}>连接异常，自动重试中</span>
      ) : null}
    </div>
  )
}

function EmptyRow({ source }) {
  return (
    <div style={{ color: 'var(--dsw-alias-label-tertiary, #8b8b94)', fontSize: 12, padding: '8px 0' }}>
      {source === 'unavailable' ? 'DevFlow 看板服务不可用' : '当前会话没有进行中的 DevFlow 需求'}
    </div>
  )
}

export function DevflowPanel({ sessionId }) {
  const { teams, source, error } = useDevflowState(sessionId)
  return (
    <div
      data-plugin-devflow-panel
      style={{
        padding: '4px 2px',
        width: '100%',
        minHeight: 0,
        height: '100%',
        maxHeight: '100%',
        overflowY: 'auto',
        overflowX: 'hidden',
        scrollbarWidth: 'thin',
      }}
    >
      <HeaderRow source={source} error={error} />
      {teams.length === 0 ? (
        <EmptyRow source={source} />
      ) : (
        teams.map(team => <TeamCard key={team.rootTaskId} team={team} />)
      )}
    </div>
  )
}

/**
 * Drag-to-move support for the collapsed badge (agent-teams
 * ActivityPanel drag pattern, minimized): pointer events on the pill
 * update a viewport-anchored {top,right} position; a click that never
 * moves still toggles the panel. Position persists per browser via
 * localStorage so the badge stays where the operator parked it.
 */
const BADGE_POS_KEY = 'dsh-ics-devflow/badge-pos'

function readStoredBadgePos() {
  try {
    const raw = window.localStorage.getItem(BADGE_POS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (typeof parsed?.top === 'number' && typeof parsed?.right === 'number') return parsed
  } catch { /* absent or corrupt falls back to the default corner */ }
  return null
}

function clampBadgePos(pos, bounds) {
  const height = 34
  const width = 120
  return {
    top: Math.min(Math.max(8, pos.top), Math.max(8, bounds.height - height - 8)),
    right: Math.min(Math.max(8, pos.right), Math.max(8, bounds.width - width - 8)),
  }
}

function useBadgePosition(toggleOpen) {
  const [pos, setPos] = useState(() => readStoredBadgePos() ?? { top: 64, right: 18 })
  const dragRef = useRef(null)

  const onPointerDown = event => {
    // Left button only; ignore clicks on the expanded panel body.
    if (event.button !== 0) return
    const start = {
      pointerX: event.clientX,
      pointerY: event.clientY,
      top: pos.top,
      right: pos.right,
      bounds: { width: window.innerWidth, height: window.innerHeight },
      moved: false,
    }
    dragRef.current = start
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onPointerMove = event => {
    const drag = dragRef.current
    if (!drag) return
    const dx = event.clientX - drag.pointerX
    const dy = event.clientY - drag.pointerY
    if (!drag.moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return
    drag.moved = true
    // Pointer-down delta maps 1:1 to the viewport anchor: down/right
    // increases `top`, right decreases the `right` inset.
    setPos(clampBadgePos({ top: drag.top + dy, right: drag.right - dx }, drag.bounds))
  }

  const onPointerUp = event => {
    const drag = dragRef.current
    dragRef.current = null
    if (!drag) return
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
    if (!drag.moved) {
      toggleOpen()
      return
    }
    try {
      window.localStorage.setItem(BADGE_POS_KEY, JSON.stringify(pos))
    } catch { /* persistence is best-effort */ }
  }

  return { pos, onPointerDown, onPointerMove, onPointerUp }
}

/**
 * `shell.overlay` collapsed badge: a self-positioned, drag-to-move
 * floater like agent-teams' badge. Shows team count; expands into the
 * full panel. Position persists across reloads.
 */
export function DevflowBadge({ sessionId }) {
  const { teams, source, error } = useDevflowState(sessionId)
  const [open, setOpen] = useState(false)
  const openRef = useRef(null)
  openRef.current = setOpen
  const toggle = useCallback(() => setOpen(v => !v), [])
  const { pos, onPointerDown, onPointerMove, onPointerUp } = useBadgePosition(toggle)

  return (
    <div
      data-plugin-devflow-panel
      style={{
        position: 'absolute',
        top: pos.top,
        right: pos.right,
        zIndex: 20,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-end',
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        title="拖拽移动位置，点击展开"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 7,
          height: 34,
          padding: '0 12px',
          borderRadius: 999,
          border: '1px solid var(--dsw-alias-border-l2, #eaeef2)',
          background: 'var(--dsw-alias-bg-module-platform, rgba(255,255,255,0.92))',
          color: 'var(--dsw-alias-label-secondary, #57606a)',
          font: 'inherit',
          fontSize: 12,
          fontWeight: 600,
          cursor: 'grab',
          touchAction: 'none',
          userSelect: 'none',
          boxShadow: '0 8px 28px rgba(0,0,0,0.18)',
        }}
      >
        <span aria-hidden>🧭</span>
        <span>DevFlow{teams.length > 0 ? ` · ${teams.length}` : ''}</span>
      </button>
      {!open ? null : (
        <div
          style={{
            marginTop: 8,
            width: 380,
            maxWidth: 'min(460px, 80vw)',
            maxHeight: 'min(70vh, 560px)',
            overflowY: 'auto',
            overflowX: 'hidden',
            scrollbarWidth: 'thin',
            padding: '10px 12px',
            borderRadius: 10,
            border: '1px solid var(--dsw-alias-border-l2, #eaeef2)',
            background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
            boxShadow: '0 12px 40px rgba(0,0,0,0.22)',
          }}
        >
          <HeaderRow source={source} error={error} />
          {teams.length === 0 ? (
            <EmptyRow source={source} />
          ) : (
            teams.map(team => <TeamCard key={team.rootTaskId} team={team} />)
          )}
        </div>
      )}
    </div>
  )
}
