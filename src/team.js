import { randomUUID } from 'node:crypto'
import { PLUGIN_VERSION } from './version.js'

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
 * mounts, which is what `bounds` documents.
 */
export const TEAM_ROLES = [
  {
    preset: 'devflow-analyst',
    label: '需求分析',
    mission: '把需求拆成可验收的条目，并找出真正要改的地方。',
    // Measured: this role spent 34 steps / 1.27M cache-read on a small
    // requirement. The budget caps exploration that buys no extra conclusion.
    budget: '工具调用预算 12 步以内：先用 grep/glob 定位 3-5 个关键符号，读到能下结论就停，不要通读整个文件树。',
    outputs: [
      '需求拆解：可验收的条目，每条一句话、能判断做完没有',
      '受影响文件与模块：带仓库相对路径，说明为什么受影响的依据',
      '风险与未知项：不确定的地方明确标成未知，不要猜成事实',
      '验收标准：后续审核与测试要检查什么',
    ],
    bounds: '只读。不写文件、不执行命令、不提交 git。',
  },
  {
    preset: 'devflow-developer',
    label: '代码开发',
    mission: '按需求分析的结论实现改动，并自己先验证一遍。',
    budget: '工具调用预算 20 步以内：只读达成目标必需的代码，改完跑一次相关检查就收尾，不要顺手重构、不要全量跑测试套件。',
    outputs: [
      '改动文件清单：每个文件的仓库相对路径',
      '每个文件改了什么，为什么这么改',
      '验证命令与实际结果（贴关键输出，不要只说"通过"）',
      '没做的部分及原因',
    ],
    bounds: '可以读写文件、执行命令；不要分派子 agent，不要提交 git。',
  },
  {
    preset: 'devflow-reviewer',
    label: '代码审核',
    mission: '审这次改动是否符合需求、是否引入风险。',
    budget: '工具调用预算 12 步以内：只读本次改动的文件与直接调用方，不要扩散到无关模块。',
    outputs: [
      '每条问题一行：文件路径:行号 — [严重度] 问题 — 建议',
      '严重度只用 [阻断] / [重要] / [建议] 三档',
      '最后一行给出结论：「通过」或「需修改」，二者只能选一个',
    ],
    bounds: '只读。不写文件、不执行命令。结论为「需修改」时把必须修的条目列全。',
  },
  {
    preset: 'devflow-tester',
    label: '代码测试',
    mission: '真实执行测试，报告实际发生的通过/失败，而不是"应该没问题"；测试通过时顺带做一次轻量 diff 审核（契约变更、调用方遗漏、与仓库模式不一致），产出合并为「测试结果 + 审核问题清单」两段。',
    budget: '工具调用预算 15 步以内：只跑与该改动直接相关的测试，不要跑整个仓库；轻量审核只读本次改动的文件与直接调用方，不另开探索。',
    outputs: [
      '执行的命令与实际结果：通过数量、失败数量、失败原因',
      '覆盖面：正向路径 + 边界条件各覆盖了什么',
      '无法自动化的项：手工复现步骤',
      '失败时说明是断言不符还是环境问题',
      '轻量审核问题清单（有才写）：每条一行 `文件路径:行号 — [严重度] 问题 — 建议`，严重度只用 [阻断] / [重要] / [建议]；最后一行给「通过」或「需修改」',
    ],
    bounds: '可以执行命令跑测试；不写文件、不改源码、不提交 git。审核只看不改：发现必须修的问题就列出来，不要自己动手修。',
  },
]

const ROOT_TAG = 'DevFlow'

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
  // The cheap end-to-end loop: implement, then verify in one pass. This is the
  // default: the analyst stage mostly repeats the orchestrator's own
  // pre-dispatch exploration, so ordinary work starts here and upgrades only
  // when the requirement turns out to need a dedicated analysis stage.
  P2: { label: '改+验', stages: ['devflow-developer', 'devflow-tester'], when: '≤3 个文件、改动明确、有可跑的测试（默认档）' },
  // The default for ordinary multi-file work.
  P3: { label: '标准', stages: ['devflow-analyst', 'devflow-developer', 'devflow-tester'], when: '多文件、需要专门的分析阶段、不动架构与契约' },
  // Everything, for work that can break other people's code. This is the only
  // pipeline with a dedicated reviewer: the tester's merged light review covers
  // ordinary work, but contract-level changes deserve an independent read-only
  // pass that does not share a session with the test run.
  P4: { label: '全量', stages: ['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester'], when: '跨模块、改接口/契约、高风险' },
}

/**
 * The pipeline used when the caller names none.
 *
 * P2 rather than P3: the analyst stage re-explores what the orchestrator's own
 * pre-dispatch `grep`/`glob` pass already found (3-5 steps that can be passed
 * down as `notes`), and the measured cost of one extra cold session outweighs
 * the marginal analysis quality on ordinary multi-file work. P3/P4 remain one
 * explicit call away.
 */
export const DEFAULT_PIPELINE = 'P2'

/**
 * Resolve a pipeline name, tolerating lower case and an omitted value.
 *
 * An unknown value is reported rather than silently downgraded: a typo that
 * quietly built the expensive four-stage tree would be the worst outcome here.
 *
 * @returns `{ name, pipeline }` or `{ error }`.
 */
export function resolvePipeline(name) {
  const raw = String(name ?? '').trim()
  if (raw === '') return { name: DEFAULT_PIPELINE, pipeline: TEAM_PIPELINES[DEFAULT_PIPELINE] }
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
    'started', 'tasks', 'warnings', 'sessionDefaultPermission', 'maxSubtaskDepth',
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

/** The session id the board records as `initiator`, so a root card inherits its workspace. */
function sessionIdOf(exec) {
  const session = exec?.agent?.session
  const id = session?.id ?? session?.header?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * Build one role card's prompt.
 *
 * `notes` carries what earlier stages concluded. Passing it here instead of
 * making each stage re-read the requirement is the cheapest fixed cost in the
 * whole pipeline — a stage that has to rediscover context pays a cold session
 * for it.
 */
function subtaskPrompt(role, index, requirement, notes = '') {
  return [
    `你是 DevFlow 团队的「${role.label}」角色（agent preset：${role.preset}）。`,
    '',
    '需求原文：',
    requirement,
    notes ? `\n上一阶段的结论：\n${notes}` : '',
    `本阶段（第 ${index} 阶段）：${role.mission}`,
    '',
    role.budget,
    '',
    '必须产出（结论先行：先给结论，再给依据；不要贴大段原文）：',
    ...role.outputs.map((line, position) => `${position + 1}) ${line}`),
    '',
    `边界：${role.bounds}`,
  ].filter(line => line !== '').join('\n')
}

/**
 * Build the root card's prompt for a given pipeline.
 *
 * `P0` is special-cased: it builds no cards, so the root prompt must say "do it
 * yourself" rather than describe a dispatch that has nothing to dispatch.
 */
function rootPrompt(requirement, subtitle, { pipeline = DEFAULT_PIPELINE, roles = TEAM_ROLES, notes = '' } = {}) {
  const chosen = resolvePipeline(pipeline)
  const name = chosen.name ?? DEFAULT_PIPELINE
  const pipelineLabel = chosen.pipeline?.label ?? TEAM_PIPELINES[DEFAULT_PIPELINE].label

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
  // The rework instruction only makes sense when there is a developer stage to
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
  const steps = [
    `1. 分派前先加载 devflow-team skill；再用 task_board_get 读取这 ${roles.length} 张子卡，拿到它的 mode 与 prompt。`,
    '2. **每个阶段派发前，用一句话向用户播报进度**（例如「正在派发开发阶段 →」）；子 agent 完成后立刻播报该阶段结论要点。用户要随时知道推进到哪一步，不能全程静默直到收尾。',
    '3. 用 subagent 按依赖顺序派发：agent_preset 取子卡的 mode。**上一阶段的结论必须原样拼进子 agent 的 prompt**；确实无上游结论时才允许省略，并写明「无上游结论」。子卡 prompt 已带建卡时的 notes，拼接的结论与它重复时只保留最新一份。',
    parallelPair
      ? '4. 代码审核与代码测试互不依赖：拿到开发结论后**同时派发**这两个子 agent（并行两个 subagent 调用）。并行只约束派发：每段结果出来就立刻回填，不必等另一段。'
      : '',
    '5. 每段结束先回填该段结论再派发下一段，不要攒到最后。',
    hasDeveloper && hasVerifier
      ? (mergedReview
        ? '6. 测试阶段的产出含「测试结果 + 轻量审核问题清单」两段：测试失败**或**审核结论为「需修改」时都退回 devflow-developer，**同一阶段最多返工 1 轮**，第 2 轮仍不通过就停下向用户汇报，不要继续循环。'
        : '6. 审核结论「需修改」或测试失败时退回 devflow-developer：**同一阶段最多返工 1 轮**，第 2 轮仍不通过就停下向用户汇报，不要继续循环。')
      : '',
    '7. 全部结束后用 task_board_manage({ action: \'record-external-outcome\', taskId, result, initiatedBy, summary }) 逐张回填子卡结论，回填要在本次执行结束前做完。',
  ]
  if (roles.length === 1) {
    steps.push('本流水线只有「' + roles[0].label + '」一个阶段：拿到结论就收尾，不要自行加开发或测试阶段——需要动手时先向用户确认。')
  }
  steps.push('收尾汇报：只有本次**确实改动了代码**（子卡回填的 summary 里有改过的文件路径）时，才用 impact_analyze 汇报影响范围与测试点（精简格式）；没有落盘改动就直接汇总各阶段结论，不要调用 impact_analyze。')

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
    ...steps.filter(line => line !== '').map((line, index) => line.replace(/^\d+\./, `${index + 1}.`)),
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
    ? (value.started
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
    lines.push(value.started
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
    tasks: [],
    warnings: [],
    sessionDefaultPermission: '',
    maxSubtaskDepth: null,
  }
}

/**
 * Build the single-entry tool that turns one requirement into a visible card
 * tree and starts it.
 *
 * Why a card tree instead of a plain `subagent` call: a board run opens ONE
 * session for the card and never one per subtask, so the only way each stage is
 * visible on the board is a real subtask card that the run writes back into.
 * Creating the four cards up front is also what makes the board force the
 * `liangshen` orchestrator preset on the root (`hasOutstandingDescendants`), so
 * the caller does not have to pick a preset at all.
 *
 * Everything goes through the board's public `apply` door: `create` for the
 * cards (a raw create action may carry `tags`, `permission` and
 * `applyCardDefaults`, which the extension `createTask` face drops) and `run`
 * for the start. `apply` answers with the wire snapshot, so the created ids and
 * the deployment limits are read back without a second call.
 */
export function createTeamEntryTool({ getBoard, getPresets } = {}) {
  return {
    name: 'devflow_team',
    description:
      '发布一条新需求到多 agent 协作流程：按流水线在看板建根卡与对应数量的角色子卡并启动，由 liangshen 主控用 subagent 按序派发。'
      + 'pipeline 决定建几张卡：P0 直做（0 张，自己在会话里做完）/ P1 只分析（1 张）/ P2 改+验（2 张）/ P3 标准（3 张）/ P4 全量（4 张）。'
      + '先判断需求属于哪一档再调用，不要一律用 P4。'
      + '只在用户显式发起（发送 /devflow-team 指令，或明确说要用多 agent 协作/建卡）时调用；'
      + '用户只是给了需求而没有显式发起时，不要调用，在本会话直接完成。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        requirement: {
          type: 'string',
          description: '需求原文：用户要达成什么、涉及哪些页面或接口、有没有验收口径。原样传入，不要自己压缩。',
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
            + 'P2 改+验（≤3 文件、改动明确、有测试；省略 pipeline 时的默认档）/ '
            + 'P3 标准（多文件、需要专门的分析阶段、不动架构与契约）/ '
            + 'P4 全量（跨模块、改接口契约、高风险）。'
            + '拿不准时选低一档：之后还能加卡，选高了已经付过钱。',
        },
        notes: {
          type: 'string',
          description: '可选，已有结论（例如你刚做过的影响面分析），会写进各子卡 prompt，省掉子 agent 重新摸一遍的成本。',
        },
        start: {
          type: 'boolean',
          description: '建卡后是否立即启动根卡，默认 true。P0 不建子卡，忽略此项。',
        },
      },
      required: ['requirement', 'pipeline'],
    },
    output: {
      schema: TEAM_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: renderTeam(value) }]
      },
    },
    async execute(args = {}, exec) {
      const requirement = String(args.requirement ?? '').trim()
      if (!requirement) {
        return failed('empty-requirement', '缺少需求内容：请把用户的需求原文传进 requirement。')
      }

      const rawPipeline = String(args.pipeline ?? '').trim()
      if (!rawPipeline) {
        // Refusing here rather than defaulting is deliberate: the whole point is
        // that the orchestrator judges scope before spending four cold sessions.
        // A silent default would recreate the unconditional four-stage flow.
        return failed(
          'missing-pipeline',
          '必须显式选择流水线：P0 直做 / P1 只分析 / P2 改+验 / P3 标准 / P4 全量。'
          + '先判断这条需求涉及几个文件、要不要改代码、有没有契约变更，再选最低够用的那一档。',
        )
      }
      const chosen = resolvePipeline(rawPipeline)
      if (chosen.error) return failed('unknown-pipeline', chosen.error)
      const pipeline = chosen.name
      const roles = rolesForPipeline(pipeline)
      const notes = String(args.notes ?? '').trim()

      const board = await resolveBoard(getBoard)
      if (!board) {
        return failed('board-unavailable', '任务看板未启用，无法建卡。请先在设置里打开任务看板，或改用 subagent 手动分派。')
      }

      const warnings = []
      const missing = missingPresets(getPresets?.())
      // A stage that cannot resolve would fail only after the root launched, so
      // the check is limited to the roles this pipeline actually uses. With no
      // stages (P0) nothing needs to resolve — the caller does the work.
      const needed = new Set(['liangshen', ...roles.map(role => role.preset)])
      const missingNeeded = missing.filter(preset => needed.has(preset))
      const orchestratorMissing = missingNeeded.includes('liangshen')
      if (missingNeeded.length) {
        warnings.push(`缺少 agent 预设：${missingNeeded.join('、')}。请确认 cordis.patch.yml 里有对应的 DevFlow 预设行。`)
      }

      const title = trimTo(String(args.title ?? '').trim() || deriveTitle(requirement), 60)
      const initiator = sessionIdOf(exec)
      const apply = action => board.apply(randomUUID(), action, initiator)

      let snapshot
      let rootTaskId
      try {
        const rootId = randomUUID()
        snapshot = apply({
          kind: 'create',
          id: rootId,
          input: {
            title,
            description: requirement,
            prompt: rootPrompt(requirement, '', { pipeline, roles, notes }),
            tags: [{ name: ROOT_TAG }],
            applyCardDefaults: true,
          },
        })
        if (!findTask(snapshot, rootId)) {
          return { ...failed('create-refused', '看板没有确认根卡创建（可能已禁用或拒绝）。'), warnings }
        }
        rootTaskId = rootId
      } catch (error) {
        return { ...failed('board-refused', `建根卡失败：${error?.message ?? error}`), warnings }
      }

      const tasks = []
      if (roles.length > 0) {
        try {
          createTeamSubtasks(board, { rootId: rootTaskId, title, requirement, initiator, roles, notes, tasks })
        } catch (error) {
          return {
            ...failed('board-refused', error?.message ?? String(error)),
            rootTaskId,
            rootTitle: title,
            tasks,
            warnings,
            sessionDefaultPermission: permissionOf(snapshot),
            maxSubtaskDepth: limitOf(snapshot, 'maxSubtaskDepth'),
          }
        }

        // Root prompt is written before the cards exist, so patch the pointer in
        // once the tree is complete. A failed patch is not fatal: the board's own
        // dispatch preamble already lists the subtasks.
        try {
          snapshot = apply({
            kind: 'update',
            taskId: rootTaskId,
            patch: { prompt: rootPrompt(requirement, subtaskList(tasks), { pipeline, roles, notes }) },
          })
        } catch {
          /* the root prompt still carries the ordering rules without it */
        }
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

      if (orchestratorMissing) {
        return {
          ...base,
          ok: false,
          reason: 'orchestrator-preset-missing',
          message: '缺少 liangshen 预设，无法启动根卡。已建好的卡保留在看板上。',
        }
      }
      if (args.start === false) {
        return { ...base, reason: 'not-started', message: '按请求未启动，可在看板上手动运行根卡。' }
      }

      try {
        apply({ kind: 'run', taskId: rootTaskId })
      } catch (error) {
        return {
          ...base,
          ok: false,
          reason: 'run-refused',
          message: `建卡成功但启动失败：${error?.message ?? error}`,
        }
      }
      return { ...base, started: true, reason: 'started', message: '' }
    },
  }
}

function findTask(snapshot, taskId) {
  return (snapshot?.tasks ?? []).find(task => task?.id === taskId)
}

/**
 * Resolve the board service, tolerating a resolver that throws.
 *
 * The board may mount later than DevFlow, so an absent or throwing resolver is
 * an ordinary "not available yet" answer for the caller to report in Chinese,
 * never a tool crash.
 */
async function resolveBoard(getBoard) {
  if (typeof getBoard !== 'function') return undefined
  let board
  try {
    board = await getBoard()
  } catch {
    return undefined
  }
  return board && typeof board.apply === 'function' ? board : undefined
}

/** Card-platform presets this deployment must serve for the team to run at all. */
function missingPresets(registry) {
  if (!registry || typeof registry.resolve !== 'function') return []
  const wanted = ['liangshen', ...TEAM_ROLES.map(role => role.preset)]
  const missing = []
  for (const id of wanted) {
    try {
      const record = registry.resolve(id)
      if (!record) missing.push(id)
      else if (record.broken) missing.push(`${id}（${record.broken}）`)
    } catch {
      return []
    }
  }
  return missing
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
export function teamSubtaskPrompt(role, index, requirement, notes) {
  return subtaskPrompt(role, index, requirement, notes)
}

/** Build the root card's prompt. Shared with the board entry. */
export function teamRootPrompt(requirement, subtitle, options) {
  return rootPrompt(requirement, subtitle, options)
}

/** Render the created-card pointer the root prompt carries. Shared with the board entry. */
export function teamSubtaskList(tasks) {
  return subtaskList(tasks)
}

/**
 * Create the four role subtasks under one root card.
 *
 * Shared by `devflow_team` (chat entry) and the board entry, so both paths build
 * an identical tree: same presets, same order, same prompts, same labels. A card
 * built by either path dispatches identically, and the board entry recognises a
 * chat-built tree by those labels instead of raising a second one.
 *
 * Goes through the raw `apply` door rather than the extension `tasks.create`
 * face, because that face drops `tags` (which the role cards are recognised by)
 * and `applyCardDefaults`.
 *
 * @param board - the task board service.
 * @param target - object holding `rootId`, `title`, `requirement`, `initiator`
 *   (the DSH session recorded on each card, so the tree inherits its workspace),
 *   and the `tasks` array the created cards are appended to. Appending as it goes
 *   is deliberate: when a later stage is refused the caller still knows exactly
 *   which cards exist, instead of reporting an empty tree over a partial one.
 * @returns the same `tasks` array, filled in dependency order.
 */
export function createTeamSubtasks(board, { rootId, title, requirement, initiator, roles = TEAM_ROLES, notes = '', tasks = [] }) {
  for (const [index, role] of roles.entries()) {
    const cardTitle = trimTo(`${role.label} · ${title}`, 80)
    const taskId = randomUUID()
    let snapshot
    try {
      snapshot = board.apply(randomUUID(), {
        kind: 'create',
        id: taskId,
        input: {
          title: cardTitle,
          description: role.mission,
          prompt: subtaskPrompt(role, index + 1, requirement, notes),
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
