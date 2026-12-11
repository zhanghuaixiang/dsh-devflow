import { randomUUID } from 'node:crypto'
import { PLUGIN_VERSION } from './version.js'
import { RESULT_INTEGRATION } from './team-result.js'
import { CHECKPOINT_INTEGRATION, checkpointOf, newCheckpoint } from './team-checkpoint.js'
import { resumeTeam } from './team-resume.js'
import {
  bindSessionTeam,
  currentSessionTeam,
  findSessionTeam,
  isSessionTeamActive,
  sessionIdOf,
  sessionTeamIntegration,
  SESSION_DELEGATION_TOOL,
} from './team-session.js'

/**
 * The four DevFlow roles, in dependency order.
 *
 * `preset` is the agent preset id this stage must be dispatched with, and it is
 * also written onto the subtask card's `mode`, so the orchestrator reads the
 * mapping off the board instead of having to remember it.
 *
 * The card carries no `permission`: a subtask card is never launched by the
 * board (a run opens one session for the root card and the root dispatches the
 * subtasks itself), so a pinned permission would be display-only — and it would
 * have to lie, because the tester really does run a shell while a read-only pin
 * would suggest otherwise. The real boundary is which tool rows each preset
 * mounts; since batch 3 the expected outputs and the boundary wording live in
 * each role's persona (a subcard prompt carries only mission + budget), so the
 * persona text and the mounted rows must stay in sync — presets.test.js guards
 * that pairing.
 */
export const TEAM_ROLES = [
  {
    preset: 'devflow-analyst',
    label: '需求分析',
    mission: '把需求拆成可验收的条目，按六层列全落地范围（含全局配置这类易漏的周边层），并给出可直接照做的实现方案。',
    // Measured: this role spent 34 steps / 1.27M cache-read on a small
    // requirement. The budget caps exploration that buys no extra conclusion,
    // and anchoring on impact_analyze (when candidate files are already known)
    // replaces 3-5 grep rounds with one engine call.
    budget: '工具调用预算 12 步以内，按四段分配并随时可停：①范围勘察 ≤4 步——按「落地范围全景」的六层逐层找回相关位置，这阶段宁宽勿窄，漏掉一层比多读三个文件贵得多；②符号召回 ≤3 步——候选文件已知时用 impact_analyze({ targets: [...] }) 一次拿反向依赖与测试召回，抽读 2-3 个 inferred 边核实，引擎不可用或结果为空时回退 grep/glob；③方案核实 ≤2 步——只读「实现方案要点」要引用的那几处签名/调用顺序，不要为了写方案去通读实现；④收尾 ≤1 步。读到能对每一层下结论就停（不是读到对需求本身下结论就停），不要通读整个文件树。',
    // 产出（六段 + ≤800 字交接块，第 4 段「落地范围全景」、第 5 段「实现方案要点」、
    // 第 6 段「测试要点」并引用引擎 testPoints）与只读边界住在 devflow-analyst persona
    // —— 这里不再复制一份。角色总数仍是四个：「方案设计」不单设角色，由 analyst 的
    // 第 4/5 段承担（范围全景回答"一共要动几处"，方案要点回答"怎么动"）。
  },
  {
    preset: 'devflow-developer',
    label: '代码开发',
    mission: '按需求分析的结论实现改动，并自己先验证一遍。',
    budget: '工具调用预算 20 步以内，按阶段推进：读 ≤5 步（可并行打包）、改 ≤8 步、冒烟验证 ≤3 步（构建/类型检查或直接相关的单测，完整测试套件由测试角色跑）；任一阶段用超即停并向主控说明。不要顺手重构。',
  },
  {
    preset: 'devflow-reviewer',
    label: '代码审核',
    mission: '审这次改动是否符合需求、是否引入风险。',
    budget: '工具调用预算 12 步以内，按检查目标分两种读法：①范围完整性核对（优先，≤5 步）——按上游「落地范围全景」里标 [本次必做] 的层逐层确认开发是否真的改了，允许跳出本次改动去读那几层的落点（配置表、注册表、i18n 词条等），但只读该层与本次需求相关的部分，不要整文件通读；②常规审核（≤7 步）——只读本次改动的文件与直接调用方，不要扩散到无关模块。没有落地范围全景时全部按 ② 用。',
  },
  {
    preset: 'devflow-tester',
    label: '代码测试',
    mission: '真实执行测试，报告实际发生的通过/失败，而不是"应该没问题"。',
    budget: '工具调用预算 15 步以内：先 impact_analyze 读 Git 工作区变更，拿 impact.mustRun 与 testPoints 作为选测试与设计用例的候选（引擎是静态召回，断言是否真能失败以你实际执行为准）；只跑与该改动直接相关的测试，不要跑整个仓库。若上游给了「落地范围全景」，允许为验证「标 [本次必做] 的层是否真的改了」额外读那几层的落点或补 1-2 条针对性用例，这部分不超过 4 步。若子卡另带一段独立的审核说明，那段预算按该说明单独计算，不要从这 15 步里重复扣。',
    // P2/P3 没有独立审核角色，测试角色顺带做轻量 diff 审核（批次 4 降级：≤3 步、
    // 读 diff 与选测试并行一次两用）。P4 有独立 reviewer，这段不进子卡——两份
    // 会话读同一个 diff 只会花两份钱。是否拼接由 subtaskPrompt 按档位决定。
    lightReview: '轻量审核 ≤3 步：读一次 diff（与选测试并行，一次两用）+ 对直接调用方 grep 各 1-2 次，发现 1 条 [阻断] 即停，不要扩散探索；审核只看不改。产出并入测试报告：每条一行 `文件路径:行号 — [严重度] 问题 — 建议`，严重度只用 [阻断] / [重要] / [建议]，最后一行给「通过」或「需修改」。',
  },
]

const ROOT_TAG = 'DevFlow'
const NOTES_SEPARATOR = '--- DevFlow notes ---'

export function teamCardInput(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const at = lines.findIndex(line => line.trim() === NOTES_SEPARATOR)
  return at < 0
    ? { requirement: lines.join('\n').trim(), notes: '' }
    : { requirement: lines.slice(0, at).join('\n').trim(), notes: lines.slice(at + 1).join('\n').trim() }
}

export function teamPipelineOf(task) {
  const tag = task?.tags?.map(tag => String(tag?.name ?? '').trim().toUpperCase())
    .find(name => Object.hasOwn(TEAM_PIPELINES, name))
  const legacy = task?.prompt?.startsWith('需求原文：\n')
    ? task.prompt.match(/^流水线：(P[0-4]) /m)?.[1]
    : undefined
  // No silent fallback: an untagged DevFlow card must be refused, not quietly
  // expanded into a P2 tree the person never chose.
  return tag ?? legacy ?? ''
}

export function findTeamRoleCard(children, role) {
  return children.find(task => !task.archivedAt && (
    task.mode === role.preset || (!task.mode && task.tags?.some(tag => tag?.name === role.label))
  ))
}

/**
 * The pipelines a requirement can be routed through.
 *
 * The reason this exists: building all four role cards unconditionally was
 * measured at ~3.7M weighted tokens for one requirement, and 51.5% of that sat
 * in develop+review alone. Most requirements do not need four cold sessions —
 * a single-file fix needs none, an analysis needs one — and every session added
 * pays fresh system prompt, tool schema and requirement text. So the pipeline is
 * chosen first and only its stages become cards.
 *
 * `stages` lists the role presets in dependency order. `P0` is deliberately
 * empty: "do it in your own session" is a real answer, not an omission.
 *
 * Picking rules live in the orchestrator persona and the `devflow-team` skill;
 * this table only defines what each choice builds.
 */
export const TEAM_PIPELINES = {
  // No cards at all: the orchestrator does the work in its own session.
  P0: { label: '直做', stages: [], when: '单文件小修、明确的 bug 修复、目标文件已确定' },
  // Analysis only. Used when the requirement asks for a conclusion, not a change.
  P1: { label: '只分析', stages: ['devflow-analyst'], when: '只要求结论/影响面/评估，不要求改代码' },
  // The cheap end-to-end loop: implement, then verify in one pass.
  // NOT a default: the orchestrator must pick a tier and pass it explicitly.
  // The analyst stage mostly repeats the orchestrator's own pre-dispatch
  // exploration, so plain edits to known files fit here; anything that adds a
  // feature should go to P3 so the landing-scope sweep actually happens.
  P2: { label: '改+验', stages: ['devflow-developer', 'devflow-tester'], when: '≤3 个文件、改动明确、有可跑的测试' },
  // For ordinary multi-file work that needs a dedicated analysis stage.
  P3: { label: '标准', stages: ['devflow-analyst', 'devflow-developer', 'devflow-tester'], when: '多文件、需要专门的分析阶段、不动架构与契约' },
  // Everything, for work that can break other people's code. This is the only
  // pipeline with a dedicated reviewer: the tester's merged light review covers
  // ordinary work, but contract-level changes deserve an independent read-only
  // pass that does not share a session with the test run.
  P4: { label: '全量', stages: ['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester'], when: '跨模块、改接口/契约、高风险' },
}

/**
 * Resolve a pipeline name, tolerating lower case only.
 *
 * No implicit default: callers only reach here with a value the user or the
 * orchestrator actually chose. An empty/unknown value is reported as an error
 * rather than quietly expanded into a fixed stage tree.
 *
 * @returns `{ name, pipeline }` or `{ error }`.
 */
export function resolvePipeline(name) {
  const raw = String(name ?? '').trim()
  const upper = raw.toUpperCase()
  const pipeline = TEAM_PIPELINES[upper]
  if (!pipeline) {
    return { error: `未知的流水线「${raw}」：可用值是 ${Object.keys(TEAM_PIPELINES).join(' / ')}（P0 直做 / P1 只分析 / P2 改+验 / P3 标准 / P4 全量）。` }
  }
  return { name: upper, pipeline }
}

/** The role definitions selected by a pipeline, in dependency order. */
export function rolesForPipeline(name) {
  const resolved = resolvePipeline(name)
  if (resolved.error) return []
  return resolved.pipeline.stages.map(preset => TEAM_ROLES.find(role => role.preset === preset)).filter(Boolean)
}

const TEAM_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    version: { type: 'string' },
    ok: { type: 'boolean' },
    reason: { type: 'string' },
    message: { type: 'string' },
    rootTaskId: { type: 'string' },
    rootTitle: { type: 'string' },
    pipeline: { type: 'string' },
    started: { type: 'boolean' },
    executionMode: { type: 'string' },
    dispatchPrompt: { type: 'string' },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          preset: { type: 'string' },
          label: { type: 'string' },
          taskId: { type: 'string' },
          title: { type: 'string' },
        },
      },
    },
    warnings: { type: 'array', items: { type: 'string' } },
    sessionDefaultPermission: { type: 'string' },
    // `null` when the deployment did not report a limit: a missing key would
    // make the result lossy. DSH accepts a restricted schema subset — oneOf is
    // supported, `type` arrays and `anyOf` are not.
    maxSubtaskDepth: { oneOf: [{ type: 'number' }, { type: 'null' }] },
  },
  required: [
    'version', 'ok', 'reason', 'message', 'rootTaskId', 'rootTitle', 'pipeline',
    'started', 'executionMode', 'dispatchPrompt', 'tasks', 'warnings', 'sessionDefaultPermission', 'maxSubtaskDepth',
  ],
}

function trimTo(value, limit) {
  const text = String(value ?? '').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/** First meaningful line of the requirement, used when the caller gives no title. */
function deriveTitle(requirement) {
  const line = String(requirement)
    .split(/\r?\n/)
    .map(item => item.trim())
    .find(item => item.length > 0) ?? 'DevFlow 需求'
  const cleaned = line.replace(/^(新需求|需求|需求描述|任务)\s*[:：]\s*/, '')
  return trimTo(cleaned || 'DevFlow 需求', 60)
}

/**
 * Build one role card's prompt.
 *
 * Since batch 3 the card prompt carries only what the card cannot get elsewhere:
 * the role identity, its mission, the budget, the upstream conclusions, and — on
 * pipelines without a dedicated reviewer — the tester's merged light-review
 * terms. The requirement text itself and the expected-output checklist live in
 * the persona presets; the orchestrator's dispatch prompt supplies the
 * requirement and the upstream notes, so writing them onto the card duplicated
 * the same text once per stage at creation time for text the cold session reads
 * anyway at dispatch.
 *
 * `notes` carries what earlier stages concluded. Passing it here instead of
 * making each stage re-read the requirement is the cheapest fixed cost in the
 * whole pipeline — a stage that has to rediscover context pays a cold session
 * for it.
 *
 * @param options.pipeline - resolved pipeline name; the tester's light-review
 *   block is appended only when that pipeline has no `devflow-reviewer` stage
 *   (P2/P3), never on P4 where an independent reviewer reads the same diff.
 */
function subtaskPrompt(role, index, { notes = '', pipeline = '' } = {}) {
  const lines = [
    `你是 DevFlow 团队的「${role.label}」角色（agent preset：${role.preset}）。`,
    '',
    notes ? `上一阶段的结论：\n${notes}` : '',
    `本阶段（第 ${index} 阶段）：${role.mission}`,
    '',
    role.budget,
    '结构化交接：主控会传入 round 与 codeVersion。最终回复附 result JSON（round/codeVersion/verdict/review/decision/summary/files/pending/tests/issues），不能只给文字“通过”。tests 每项含 command、exitCode（无法取得时 null）、summary；issues 每项含 path、line、severity（blocking/important/suggestion）、message。保留全部路径、问题与未完成项，不编造退出码。分析 decision 为 change_required/no_changes，其余 not_applicable；仅审核角色及 P2/P3 测试填写 review: passed/changes_requested，其余 not_applicable。你只返回结果，由主控回填。',
  ]
  // Guard on a resolved pipeline: with no pipeline (''), `rolesForPipeline`
  // returns [] and the `!some(...)` test would wrongly append the light-review
  // section to a tester that no stage actually asked for.
  if (role.preset === 'devflow-tester' && pipeline && !rolesForPipeline(pipeline).some(item => item.preset === 'devflow-reviewer')) {
    lines.push('', role.lightReview)
  }
  return lines.filter(line => line !== '').join('\n')
}

/**
 * Build the root card's prompt for a given pipeline.
 *
 * Since batch 3 the root prompt is the *card-specific* part of the orchestration
 * only: the requirement, the subcard roster (each with its mission), the notes
 * channel, and the per-pipeline differences. The rules identical for every
 * pipeline — progress updates, splicing upstream conclusions into each dispatch,
 * back-filling after each stage, the one-rework cap, the settle fallback, the
 * closing impact_analyze rule — live once in the `liangshen` persona
 * (cordis.patch.yml); duplicating them here restated the same dozen lines on
 * every card tree the plugin ever built.
 *
 * `P0` is special-cased: it builds no cards, so the root prompt must say "do it
 * yourself" rather than describe a dispatch that has nothing to dispatch.
 */
function rootPrompt(requirement, subtitle, { pipeline = '', roles, notes = '', delegationTool = SESSION_DELEGATION_TOOL, structured = true } = {}) {
  const chosen = resolvePipeline(pipeline)
  // Every caller validates the pipeline before building a prompt; reaching here
  // with an unresolvable one used to fall back to P0's label and render
  // 「流水线：undefined 直做」 — a prompt that names no stage at all. Fail with
  // the resolver's own message instead of emitting a prompt nobody can follow.
  if (chosen.error) throw new Error(chosen.error)
  const name = chosen.name
  const pipelineLabel = chosen.pipeline.label
  // Roles must match the pipeline: a caller that passes `pipeline` but omits
  // `roles` must not silently get the four-role default — that produced a
  // prompt naming "P2 改+验" alongside a four-stage list the tree does not
  // have. Deriving from the resolved pipeline keeps the two consistent.
  roles = roles ?? rolesForPipeline(name)

  if (roles.length === 0) {
    return [
      '需求原文：',
      requirement,
      '',
      `流水线：${name} ${pipelineLabel}（不建子卡）。`,
      '这条需求不需要团队协作，你直接在自己的会话里做完：',
      '1. 先读相关实现再动手，沿用仓库已有模式。',
      '2. 改完自己跑一次相关检查，拿到真实结果。',
      '3. 只有当你**确实改动了代码**时，才用 impact_analyze 汇报影响范围与测试点（精简格式）。纯分析、查数据、答问题这类没有落盘的诉求，直接回答，不要跑影响分析。',
      '不要为了"走完流程"而建卡或派发 subagent。',
    ].filter(line => line !== '').join('\n')
  }

  const list = roles.map(role => `- ${role.label}（${role.preset}）：${role.mission}`)
  // The rework-gate wording only makes sense when there is a developer stage to
  // send work back to — a P1 analysis has nothing to redo, and naming a stage
  // that does not exist invites the orchestrator to dispatch it anyway.
  const hasDeveloper = roles.some(role => role.preset === 'devflow-developer')
  const hasVerifier = roles.some(role => role.preset === 'devflow-reviewer' || role.preset === 'devflow-tester')
  // Reviewer and tester are both read-only toward the source (tester runs
  // tests but does not modify it) and do not depend on each other, so on
  // pipelines that carry both they dispatch concurrently instead of adding a
  // fourth serial stage to the wall clock.
  const parallelPair = roles.some(role => role.preset === 'devflow-reviewer') && roles.some(role => role.preset === 'devflow-tester')
  // Pipelines without a dedicated reviewer (P2/P3) rely on the tester's merged
  // light review; the rework gate then reads the tester's review verdict, so the
  // instruction must not name a reviewer stage that does not exist.
  const mergedReview = hasDeveloper && hasVerifier && !parallelPair
  // 档位差异点 only — the generic dispatch/back-fill/rework/settle rules moved
  // to the persona, so what remains is how *this* pipeline differs from it.
  const steps = [
    `用 task_board_get 读取这 ${roles.length} 张子卡，拿到每张卡的 mode 与 prompt；用 ${delegationTool} 派发，agent_preset 取子卡的 mode，需求原文与上游结论由你在 dispatch prompt 里带入（子卡上没有需求原文）。`,
    structured ? '本任务使用结构化结果协议：派发前 devflow_result(snapshot) 获取 codeVersion 与上游结果；阶段结束用 devflow_result(record) 回填 result JSON，不用裸 succeeded 摘要。收尾先 devflow_result(check)，失败不能宣称完成。开发改动后重新 snapshot 获取实际版本；审核与测试必须使用派发时版本和最新开发 round。' : '',
    parallelPair
      ? `档位差异点：代码审核与代码测试互不依赖，拿到开发结论后**同时派发**这两个子 agent（并行两个 ${delegationTool} 调用）。并行只约束派发：两个完成通知先后到达时，先到的先回填并播报，不等另一段。`
      : '',
    hasDeveloper && hasVerifier
      ? (mergedReview
        ? '档位差异点：测试阶段的产出含「测试结果 + 轻量审核问题清单」两段，测试失败**或**审核结论为「需修改」时都退回开发阶段。'
        : '档位差异点：审核结论「需修改」或测试失败时退回开发阶段。')
      : '',
  ]
  if (roles.length === 1) {
    steps.push('本流水线只有「' + roles[0].label + '」一个阶段：拿到结论就收尾，不要自行加开发或测试阶段——需要动手时先向用户确认。')
  }

  return [
    '需求原文：',
    requirement,
    '',
    `流水线：${name} ${pipelineLabel}（共 ${roles.length} 个阶段）。`,
    '下面这些子卡已经建好，每张卡的 mode 就是该阶段要用的 agent preset：',
    ...list,
    subtitle,
    notes ? `\n上一阶段的结论：\n${notes}` : '',
    '',
    '执行要求：',
    ...steps.filter(line => line !== '').map((line, index) => `${index + 1}. ${line}`),
  ].filter(line => line !== '').join('\n')
}

function renderTeam(value) {
  const pipelineLine = value.pipeline
    ? `流水线：${value.pipeline} ${TEAM_PIPELINES[value.pipeline]?.label ?? ''}`.trim()
    : ''

  if (!value.ok) {
    const lines = [`DevFlow v${value.version}：${value.message || '建卡失败'}`]
    if (pipelineLine) lines.push(pipelineLine)
    if (value.rootTaskId) lines.push(`已建根卡：${value.rootTaskId}（${value.rootTitle}）`)
    if (value.tasks?.length) {
      lines.push('已建子卡：')
      for (const task of value.tasks) lines.push(`- ${task.label}（${task.preset}）：${task.taskId}`)
    }
    for (const warning of value.warnings ?? []) lines.push(`注意：${warning}`)
    return lines.join('\n')
  }

  // P0 builds no stage cards, so the usual "已建卡并启动" wording would be a lie.
  const headline = value.tasks?.length
    ? (value.executionMode === 'current-session'
      ? `DevFlow v${value.version}：已建卡，在当前会话协作「${value.rootTitle}」`
      : value.started
      ? `DevFlow v${value.version}：已建卡并启动「${value.rootTitle}」`
      : `DevFlow v${value.version}：已建卡未启动「${value.rootTitle}」`)
    : `DevFlow v${value.version}：已登记「${value.rootTitle}」（P0 直做，未建子卡）`

  const lines = [headline]
  if (pipelineLine) lines.push(pipelineLine)
  lines.push(`根卡：${value.rootTaskId}`)
  for (const task of value.tasks ?? []) lines.push(`- ${task.label}（${task.preset}）：${task.taskId}`)
  lines.push('')
  if (!value.tasks?.length) {
    lines.push(value.message || 'P0 直做：请在本会话直接完成这条需求，不要派发 subagent。')
  } else {
    lines.push(value.executionMode === 'current-session' || value.reason === 'resumed'
      ? value.dispatchPrompt
      : value.started
      ? `根卡已在运行，看板上会看到 ${value.tasks.length} 张子卡；本会话不需要再派发。`
      : `根卡已建好但未启动：${value.message || '可在看板上手动运行根卡。'}`)
  }
  for (const warning of value.warnings ?? []) lines.push(`注意：${warning}`)
  return lines.join('\n')
}

/**
 * A failed result with every schema key present.
 *
 * The harness refuses a tool result it cannot serialize losslessly, and a plain
 * object literal that simply omits a key is not the same shape as one that
 * carries it — so every branch answers the full key set, and absent values are
 * `null` / `''` / `[]` rather than `undefined`.
 */
function failed(reason, message) {
  return {
    version: PLUGIN_VERSION,
    ok: false,
    reason,
    message,
    rootTaskId: '',
    rootTitle: '',
    pipeline: '',
    started: false,
    executionMode: '',
    dispatchPrompt: '',
    tasks: [],
    warnings: [],
    sessionDefaultPermission: '',
    maxSubtaskDepth: null,
  }
}

/**
 * Create board records, then let the invoking session coordinate the work.
 * A prepared card may still be run manually through the board.
 */
export function createTeamEntryTool({ getBoard, getPresets, getDelegation, getRoot, getVersion, getActivity, listSubagents } = {}) {
  return {
    name: 'devflow_team',
    description:
      '发布一条新需求到多 agent 协作流程：按流水线在看板建根卡与角色子卡作记录，不启动新的主控会话；由当前会话用 devflow_subagent 派发。'
      + 'pipeline 决定建几张卡：P0 直做（0 张，自己在会话里做完）/ P1 只分析（1 张）/ P2 改+验（2 张）/ P3 标准（3 张）/ P4 全量（4 张）。'
      + '先判断需求属于哪一档再调用，不要一律用 P4。'
      + '只在用户显式发起（发送 /devflow-team 指令）时调用；'
      + '同一需求在协作进行期间需要追问、定方案或重建/升档卡树时，可凭活跃协作直接续用，无需用户重发指令；'
      + '用户只是给了需求而没有显式发起时，不要调用，在本会话直接完成。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        requirement: {
          type: 'string',
          description: '新建时必填，传入需求原文。传 rootTaskId 续建或升档时读取原卡需求，不需要再次传入。',
        },
        rootTaskId: {
          type: 'string',
          description: '续建或升档时指定尚未执行的 DevFlow 根卡 ID；不传则新建。',
        },
        resume: {
          type: 'boolean',
          description: '/devflow-team --resume <根卡 ID> 授权时为 true；当前会话持有活跃协作续用为 true。读取持久化检查点，不新建或升档。',
        },
        title: {
          type: 'string',
          description: '可选，根卡标题；省略时取需求第一行。',
        },
        pipeline: {
          type: 'string',
          enum: ['P0', 'P1', 'P2', 'P3', 'P4'],
          description:
            '必填，流水线档位——由你先判断这条需求需要几个阶段，不要一律选 P4。'
            + 'P0 直做（单文件小修、明确 bug、目标已定，不建子卡，你在本会话做完）/ '
            + 'P1 只分析（只要结论或影响面、不改代码）/ '
            + 'P2 改+验（≤3 文件、改动明确、有测试）/ '
            + 'P3 标准（多文件、需要专门的分析阶段、不动架构与契约）/ '
            + 'P4 全量（跨模块、改接口契约、高风险）。'
            + '拿不准时选低一档：根卡启动前可以传 rootTaskId 补卡。',
        },
        notes: {
          type: 'string',
          description: '可选，已有结论（例如你刚做过的影响面分析），会写进各子卡 prompt，省掉子 agent 重新摸一遍的成本。',
        },
        start: {
          type: 'boolean',
          description: '默认 true，建卡后在当前会话协作，不调用看板 run。false 仅建卡，留待看板手动运行。P0 忽略此项。',
        },
      },
      required: [],
    },
    output: {
      schema: TEAM_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: renderTeam(value) }]
      },
    },
    async execute(args = {}, exec) {
      if (args.resume === true) {
        try {
          const board = await resolveBoard(getBoard, exec)
          if (!board) throw new Error('任务看板不可用，且无法使用工作区本地账本。')
          const root = board.snapshot().tasks?.find(task => task.id === args.rootTaskId)
          const pipeline = teamPipelineOf(root)
          const roles = rolesForPipeline(pipeline)
          // resume 只能续跑一个档位可识别的树；否则往下会给 rootPrompt 传空档位。
          if (!TEAM_PIPELINES[pipeline]) {
            return failed('unknown-root-pipeline', '原根卡没有可识别的流水线档位，无法按原阶段续跑；请重新发起需求。')
          }
          const presetFailure = teamPresetFailure(getPresets, roles, { requireOrchestrator: false })
          if (presetFailure) return failed(presetFailure.reason, presetFailure.message)
          if (getDelegation && !getDelegation(exec)) throw new Error('当前会话派发入口不可用，请重载插件。')
          const resumed = await resumeTeam(args, exec, {
            board, getRoot, getVersion, getActivity, listSubagents, roles, pipeline,
            formatPrompt: (task, stages) => {
              const input = teamCardInput(task.description)
              return rootPrompt(input.requirement, subtaskList(stages.map(stage => ({ taskId: stage.id, preset: stage.mode,
                label: roles.find(role => role.preset === stage.mode).label }))),
                { pipeline, roles, notes: input.notes })
            },
          })
          return {
            ...failed('', ''), ok: true, reason: 'resumed', message: '已读取检查点，按原阶段继续协作。',
            pipeline, rootTaskId: resumed.root.id, rootTitle: resumed.root.title,
            executionMode: resumed.executionMode, dispatchPrompt: resumed.dispatchPrompt,
            tasks: resumed.stages.map(task => ({ taskId: task.id, preset: task.mode,
              label: roles.find(role => role.preset === task.mode).label })),
          }
        } catch (error) {
          return { ...failed('resume-refused', `无法恢复：${error?.message ?? error}`), rootTaskId: String(args.rootTaskId ?? '') }
        }
      }
      let requirement = String(args.requirement ?? '').trim()
      const targetId = String(args.rootTaskId ?? '').trim()
      if (!requirement && !targetId) {
        return failed('empty-requirement', '缺少需求内容：请把用户的需求原文传进 requirement。')
      }

      const rawPipeline = String(args.pipeline ?? '').trim()
      if (!rawPipeline) {
        // No default. The orchestrator chooses the stage after judging scope;
        // this guard only catches the case where it failed to pass that choice.
        return failed(
          'missing-pipeline',
          '缺少流水线档位：用户未指定时由主控判档后显式传入 pipeline（P0 直做 / P1 只分析 / P2 改+验 / P3 标准 / P4 全量）。'
          + '不再有默认档，工具不会替主控选 P2。',
        )
      }
      const chosen = resolvePipeline(rawPipeline)
      if (chosen.error) return failed('unknown-pipeline', chosen.error)
      const pipeline = chosen.name
      const roles = rolesForPipeline(pipeline)
      let notes = String(args.notes ?? '').trim()

      const board = await resolveBoard(getBoard, exec)
      const degraded = board?.source === 'local-file'
      const warnings = degraded
        ? ['任务看板未启用：已降级为本地账本（~/.dsh/devflow/team-boards/，不在项目目录内），协作照常进行，但没有看板界面；装上任务看板插件后恢复界面。']
        : []
      const effectiveBoard = board
      if (!effectiveBoard) {
        // The plugin-level resolver already tried the local ledger; reaching
        // here means even the workspace root was unavailable.
        return failed('board-unavailable', '任务看板未启用，且无法定位工作区来使用本地账本：无法建卡。请先在设置里打开任务看板。')
      }

      const presetFailure = teamPresetFailure(getPresets, roles, { requireOrchestrator: args.start === false })
      if (presetFailure) return { ...failed(presetFailure.reason, presetFailure.message), pipeline }

      const initiator = sessionIdOf(exec)
      if (roles.length && args.start !== false && !initiator) {
        return failed('session-unavailable', '无法识别当前会话，不能在当前会话发起协作。')
      }
      if (roles.length && args.start !== false && getDelegation) {
        try {
          if (!getDelegation(exec)) return failed('delegation-unavailable', '当前会话派发入口不可用：devflow_subagent 工具未注册（多半是 devflow-team 行挂载失败，启动日志里应有 devflow-delegation 挂载失败的具体原因）。请重载插件。')
        } catch (error) {
          return failed('delegation-unavailable', `无法确认当前会话派发能力：${error?.message ?? error}。请重载插件后重试。`)
        }
      }
      try {
        const active = currentSessionTeam(exec?.agent)
          ?? findSessionTeam(effectiveBoard, initiator)
        // A fresh card (no targetId) in a session that already owns a
        // different active collaboration is a real conflict. Rebuilding or
        // upgrading the same root (targetId set) is the sanctioned steering
        // path, so it passes through and the checks below apply. The WeakMap
        // binding carries `rootTaskId`; a board task carries `id`.
        const activeRootId = active?.rootTaskId ?? active?.id
        if (active && (!targetId || activeRootId !== targetId)) {
          return failed('session-busy', `当前会话正在执行根卡 ${activeRootId}，请先回填并结束原协作。`)
        }
      } catch (error) {
        return failed('board-refused', `无法核对当前协作：${error?.message ?? error}`)
      }
      const apply = action => effectiveBoard.apply(randomUUID(), action, initiator)

      let snapshot
      let rootTaskId
      let originalRoot
      let title = trimTo(String(args.title ?? '').trim() || deriveTitle(requirement), 60)
      const tagList = [{ name: ROOT_TAG }, { name: pipeline }]
      if (targetId) {
        try {
          snapshot = effectiveBoard.snapshot()
        } catch (error) {
          return failed('board-refused', `无法读取原根卡：${error?.message ?? error}`)
        }
        const root = findTask(snapshot, targetId)
        if (!root || root.parentId || root.archivedAt || !root.tags?.some(tag => tag.name === ROOT_TAG)) {
          return failed('invalid-root', '指定的卡不是可续建的 DevFlow 根卡。')
        }
        const children = (snapshot.tasks ?? []).filter(task => task.parentId === targetId)
        const ownsRoot = Boolean(
          initiator
          && (isSessionTeamActive(root) && root.integrations?.['devflow-session']?.sessionId === initiator
            || (root.integrations?.['devflow-checkpoint'] || root.tags?.some(tag => tag.name === 'DevFlow'))
              && root.executions?.at(-1)?.sessionId === initiator
              && root.executions?.at(-1)?.endedAt === undefined),
        )
        if (!ownsRoot && (isSessionTeamActive(root) || root.executions?.length || root.status === 'running' || children.some(task => task.executions?.length))) {
          return failed('root-already-executed', '根卡或子卡已启动，不能原地升档或续建。')
        }
        const original = teamPipelineOf(root)
        // An untagged/legacy root resolves to '' — `Number('')[1]` is NaN, so the
        // old comparison silently let any downgrade through. Treat a root with no
        // resolvable tier as "unknown": refuse the upgrade rather than guess.
        if (!TEAM_PIPELINES[original]) {
          return failed('unknown-root-pipeline', `原根卡没有可识别的流水线档位，无法判断升降档；请重新发起需求。`)
        }
        if (Number(pipeline[1]) < Number(original[1])) {
          return failed('pipeline-downgrade', '不能在原根卡上降档。')
        }
        const input = teamCardInput(root.description)
        requirement = input.requirement
        notes = args.notes === undefined ? input.notes : notes
        title = root.title
        if (!requirement) return failed('empty-requirement', '原根卡没有可用的需求描述。')
        rootTaskId = targetId
        originalRoot = root
      }
      const description = notes ? `${requirement}\n\n${NOTES_SEPARATOR}\n${notes}` : requirement
      const tags = originalRoot
        ? [...originalRoot.tags.filter(tag => !/^P[0-4]$/i.test(tag.name.trim())), tagList[1]]
        : tagList

      try {
        if (!rootTaskId) {
          const rootId = randomUUID()
          snapshot = apply({
            kind: 'create',
            id: rootId,
            input: {
              title,
              description,
              prompt: rootPrompt(requirement, '', { pipeline, roles, notes }),
              tags,
              integrations: roles.length ? { [RESULT_INTEGRATION]: { schemaVersion: 1 } } : {},
              applyCardDefaults: true,
            },
          })
          if (!findTask(snapshot, rootId)) {
            return failed('create-refused', '看板没有确认根卡创建（可能已禁用或拒绝）。')
          }
          rootTaskId = rootId
        }
      } catch (error) {
        return failed('board-refused', `建根卡失败：${error?.message ?? error}`)
      }

      const tasks = []
      if (roles.length > 0 || targetId) {
        const existingChildren = (snapshot?.tasks ?? []).filter(task => task?.parentId === rootTaskId)
        try {
          // Persist the intended pipeline before changing any child cards.
          if (targetId) apply({
            kind: 'update',
            taskId: rootTaskId,
            patch: {
              description, tags, prompt: rootPrompt(requirement, '', { pipeline, roles, notes }),
              integrations: { ...originalRoot.integrations, [RESULT_INTEGRATION]: { schemaVersion: 1 } },
            },
          })
          createTeamSubtasks(effectiveBoard, { rootId: rootTaskId, title, initiator, roles, notes, pipeline, tasks, existingTasks: existingChildren, refreshExisting: Boolean(targetId) })
          snapshot = apply({
            kind: 'update',
            taskId: rootTaskId,
            patch: {
              prompt: rootPrompt(requirement, subtaskList(tasks), { pipeline, roles, notes }),
              ...roles.length ? { integrations: {
                ...findTask(snapshot, rootTaskId)?.integrations,
                [CHECKPOINT_INTEGRATION]: newCheckpoint({ stages: tasks.map(task => ({ id: task.taskId, mode: task.preset })) }),
              } } : {},
            },
          })
        } catch (error) {
          markRootFailed(effectiveBoard, rootTaskId, initiator)
          return {
            ...failed('board-refused', `${error?.message ?? String(error)}。已建成的子卡保留在看板上；请发送 /devflow-team ${pipeline} --root ${rootTaskId}（rootTaskId）续建。`),
            pipeline,
            rootTaskId,
            rootTitle: title,
            tasks,
            sessionDefaultPermission: permissionOf(snapshot),
            maxSubtaskDepth: limitOf(snapshot, 'maxSubtaskDepth'),
          }
        }
      }

      if (roles.length && findTask(snapshot, rootTaskId)?.integrations?.[RESULT_INTEGRATION]?.schemaVersion !== 1) {
        markRootFailed(effectiveBoard, rootTaskId, initiator)
        return {
          ...failed('result-protocol-unavailable', '看板未保留结构化协议标记，不能派发；请检查看板兼容性。'),
          pipeline, rootTaskId, rootTitle: title, tasks,
        }
      }

      try {
        if (roles.length) {
          const checkpoint = checkpointOf(findTask(snapshot, rootTaskId))
          if (!checkpoint || Object.keys(checkpoint.stages).length !== roles.length
            || tasks.some(task => checkpoint.stages[task.taskId]?.role !== task.preset)) {
            throw new Error('看板未保留完整阶段检查点')
          }
        }
      } catch (error) {
        markRootFailed(effectiveBoard, rootTaskId, initiator)
        return { ...failed('checkpoint-unavailable', `无法保存检查点：${error?.message ?? error}`), pipeline, rootTaskId, rootTitle: title, tasks }
      }

      const base = {
        version: PLUGIN_VERSION,
        ok: true,
        reason: '',
        message: '',
        pipeline,
        rootTaskId,
        rootTitle: title,
        started: false,
        executionMode: '',
        dispatchPrompt: '',
        tasks,
        warnings,
        sessionDefaultPermission: permissionOf(snapshot),
        maxSubtaskDepth: limitOf(snapshot, 'maxSubtaskDepth'),
      }

      // P0: nothing to dispatch, and launching the root would only spend a
      // second cold session to reach the same conclusion. Report the plan and
      // let the caller work in the session it already has.
      if (roles.length === 0) {
        return {
          ...base,
          reason: 'direct',
          message: 'P0 直做：未建子卡，请在本会话直接完成这条需求，不要派发 subagent。根卡留在看板上作为记录。',
        }
      }

      if (args.start === false) {
        return { ...base, executionMode: 'board', reason: 'not-started', message: '按请求仅建卡，可在看板上手动运行根卡。' }
      }

      try {
        snapshot = apply({
          kind: 'update',
          taskId: rootTaskId,
          patch: {
            status: 'running',
            integrations: {
              ...findTask(snapshot, rootTaskId)?.integrations,
              ...sessionTeamIntegration(initiator),
              [CHECKPOINT_INTEGRATION]: {
                ...findTask(snapshot, rootTaskId)?.integrations?.[CHECKPOINT_INTEGRATION],
                ownerSessionId: initiator, executionMode: 'current-session', phase: 'active',
              },
            },
          },
        })
        if (!isSessionTeamActive(findTask(snapshot, rootTaskId))) {
          throw new Error('看板未保留当前会话的执行标记')
        }
        if (checkpointOf(findTask(snapshot, rootTaskId))?.ownerSessionId !== initiator) {
          throw new Error('看板未保留检查点主控归属')
        }
        bindSessionTeam(exec.agent, effectiveBoard, rootTaskId, roles.map(role => role.preset))
      } catch (error) {
        markRootFailed(effectiveBoard, rootTaskId, initiator)
        return {
          ...base,
          ok: false,
          reason: 'session-claim-refused',
          message: `建卡成功但当前会话接管失败：${error?.message ?? error}。不得派发，请检查看板后重试。`,
        }
      }
      const dispatchPrompt = [
        '由你在当前会话担任主控，不要调用看板 run，不要另开根任务主控会话。',
        '先加载 devflow-team-dispatch skill，再读取子卡的 mode 与 prompt，按当前档位派发。',
        `当前会话派发工具是 ${SESSION_DELEGATION_TOOL}，agent_preset 取子卡 mode；不要使用继承当前预设的普通 subagent 或 subagent_fork 代替。`,
        rootPrompt(requirement, subtaskList(tasks), { pipeline, roles, notes, delegationTool: SESSION_DELEGATION_TOOL }),
        `根卡 ID：${rootTaskId}。每阶段派发前用 task_board_manage(move-running) 标记该子卡，结束后 devflow_result(record) 校验并回填；不能用普通摘要代替结构化结果。`,
        `完成所有阶段（含明确跳过项）后，用 task_board_manage(record-external-outcome) 回填根卡 ${rootTaskId} 的最终结果与汇总，initiatedBy 填当前会话 ${initiator}；这会释放看板防重复执行拦截。`,
        '任何测试失败或审核需修改均不能记根卡成功；最多返工两次。取消或无法继续时，停止子 agent 后将根卡记录为 failed 并写明原因，不留运行中的卡。',
      ].join('\n')
      return {
        ...base,
        reason: 'current-session',
        executionMode: 'current-session',
        dispatchPrompt,
        message: '记录卡已建好，由当前会话派发角色；未启动新的根任务主控会话。',
      }
    },
  }
}

function findTask(snapshot, taskId) {
  return (snapshot?.tasks ?? []).find(task => task?.id === taskId)
}

/**
 * Resolve the board service, tolerating a resolver that throws.
 *
 * The board may mount later than DevFlow; when the task-board plugin is absent
 * the plugin-level resolver answers a local-file ledger (marked `source:
 * 'local-file'`) instead of undefined, so coordination degrades instead of
 * stopping. An absent or throwing resolver is still an ordinary "not
 * available" answer for the caller to report in Chinese, never a tool crash.
 */
async function resolveBoard(getBoard, exec) {
  if (typeof getBoard !== 'function') return undefined
  let board
  try {
    board = await getBoard(exec)
  } catch {
    return undefined
  }
  return board && typeof board.apply === 'function' ? board : undefined
}

export function teamPresetFailure(getPresets, roles, { requireOrchestrator = true } = {}) {
  if (roles.length === 0) return undefined
  try {
    const registry = getPresets?.()
    if (typeof registry?.resolve !== 'function') return undefined
    const missing = []
    for (const id of [...(requireOrchestrator ? ['liangshen'] : []), ...roles.map(role => role.preset)]) {
      const record = registry.resolve(id)
      if (!record || record.broken) missing.push({ id, label: record?.broken ? `${id}（${record.broken}）` : id })
    }
    if (!missing.length) return undefined
    return {
      reason: missing.some(item => item.id === 'liangshen') ? 'orchestrator-preset-missing' : 'role-preset-missing',
      message: `无法启动：缺少或损坏的 agent 预设：${missing.map(item => item.label).join('、')}。`,
    }
  } catch {
    return undefined
  }
}

/**
 * The card list the root prompt carries, so the orchestrator can see the tree it
 * is about to dispatch even before it calls `task_board_get`.
 */
function subtaskList(tasks) {
  if (!tasks.length) return ''
  return [
    '',
    '已建好的子卡：',
    ...tasks.map(task => `- ${task.label}（${task.preset}）：任务 ${task.taskId}`),
  ].join('\n')
}

/**
 * Read a deployment limit off the wire snapshot.
 *
 * `apply` answers `{schemaVersion, revision, tasks, scheduler, power}` — it does
 * NOT carry `sessionDefaultPermission` or `maxSubtaskDepth`; only `snapshot()`
 * does. Reading them optimistically is fine, but the value must never reach the
 * output as `undefined`: the harness rejects a tool result it cannot serialize
 * losslessly, and a dropped key is exactly that. So an absent limit becomes
 * `null` (and an absent permission an empty string) at this boundary.
 */
function limitOf(snapshot, key) {
  const value = snapshot?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function permissionOf(snapshot) {
  const value = snapshot?.sessionDefaultPermission
  return typeof value === 'string' ? value : ''
}export { TEAM_SCHEMA }

/** The root card's label; the board entry keys on it. */
export const teamRootTag = ROOT_TAG

/** Render a card title for a role stage. */
export function teamTitleOf(text) {
  return String(text ?? '').trim() || 'DevFlow 需求'
}

/** Build the prompt one role card carries. Shared with the board entry. */
export function teamSubtaskPrompt(role, index, options) {
  return subtaskPrompt(role, index, options)
}

/** Build the root card's prompt. Shared with the board entry. */
export function teamRootPrompt(requirement, subtitle, options) {
  return rootPrompt(requirement, subtitle, { delegationTool: 'subagent', structured: false, ...options })
}

/** Render the created-card pointer the root prompt carries. Shared with the board entry. */
export function teamSubtaskList(tasks) {
  return subtaskList(tasks)
}

/**
 * Mark a root card failed so the board does not show a half-raised tree as
 * healthy. Best-effort: a refused status write must never mask the real error
 * that got us here.
 */
function markRootFailed(board, rootTaskId, initiator) {
  try {
    board.apply(randomUUID(), { kind: 'update', taskId: rootTaskId, patch: { status: 'failed' } }, initiator)
  } catch {
    /* the board may refuse status patches; the failure is already reported */
  }
}

/**
 * Create the role subtasks under one root card, idempotently.
 *
 * Shared by `devflow_team` (chat entry) and the board entry, so both paths build
 * an identical tree: same presets, same order, same prompts, same labels. A card
 * built by either path dispatches identically, and the board entry recognises a
 * chat-built tree by those labels instead of raising a second one.
 *
 * Idempotent by role label (batch 4): before creating, the root's existing
 * children are matched against the pipeline's role labels. A card already
 * carrying a role's tag is reused, not rebuilt — so a retry after a partial
 * failure continues the half-built tree instead of raising a duplicate forest,
 * and the same role can never exist twice under one root. Roles whose card is
 * missing are still appended in dependency order, and the caller's `tasks`
 * array ends up holding the full roster either way.
 *
 * Goes through the raw `apply` door rather than the extension `tasks.create`
 * face, because that face drops `tags` (which the role cards are recognised by)
 * and `applyCardDefaults`.
 *
 * @param board - the task board service.
 * @param target - object holding `rootId`, `title`, `initiator`
 *   (the DSH session recorded on each card, so the tree inherits its workspace),
 *   `notes` (upstream conclusions written onto every card), `pipeline` (decides
 *   whether the tester card carries the merged light-review block), and the
 *   `tasks` array the created cards are appended to. Appending as it goes
 *   is deliberate: when a later stage is refused the caller still knows exactly
 *   which cards exist, instead of reporting an empty tree over a partial one.
 * @returns the same `tasks` array, filled in dependency order.
 */
export function createTeamSubtasks(board, { rootId, title, initiator, roles = TEAM_ROLES, notes = '', pipeline = '', tasks = [], existingTasks = [], refreshExisting = false }) {
  for (const [index, role] of roles.entries()) {
    const cardTitle = trimTo(`${role.label} · ${title}`, 80)
    const reused = findTeamRoleCard(existingTasks, role)
    const prompt = subtaskPrompt(role, index + 1, { notes, pipeline })
    if (reused?.id) {
      if (refreshExisting && (reused.prompt !== prompt || reused.mode !== role.preset)) {
        board.apply(randomUUID(), { kind: 'update', taskId: reused.id, patch: { prompt, mode: role.preset } }, initiator)
      }
      tasks.push({ preset: role.preset, label: role.label, taskId: reused.id, title: reused.title ?? cardTitle, reused: true })
      continue
    }
    const taskId = randomUUID()
    let snapshot
    try {
      snapshot = board.apply(randomUUID(), {
        kind: 'create',
        id: taskId,
        input: {
          title: cardTitle,
          description: role.mission,
          prompt,
          parentId: rootId,
          mode: role.preset,
          tags: [{ name: trimTo(role.label, 32) }],
          applyCardDefaults: false,
        },
      }, initiator)
    } catch (error) {
      // Name the stage: the board's own refusals ("subtask depth limit (1)
      // exceeded") say nothing about which of the cards failed.
      throw new Error(`建「${role.label}」子卡失败：${error?.message ?? error}`)
    }
    const created = (snapshot?.tasks ?? []).find(task => task?.id === taskId)
    if (!created) throw new Error(`建「${role.label}」子卡失败：看板没有确认创建`)
    tasks.push({ preset: role.preset, label: role.label, taskId, title: cardTitle })
  }
  return tasks
}
