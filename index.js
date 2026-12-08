import { createImpactTool } from './src/tool.js'
import { createInitCommandHandler, createReviewCommandHandler } from './src/commands.js'
import { resolveConfig } from './src/config.js'
import { registerUnknownToolGuard } from './src/unknown-tool-guard.js'
import { createRootResolver, presetOfAgent, ROLE_PRESETS } from './src/shared.js'
import { withLosslessResult } from './src/lossless.js'

export const name = 'devflow'
export const inject = ['tools']

// Impact-analysis half of the old single prompt. The team rules live in
// team-plugin.js so the two capabilities can be toggled independently.
const PROMPT_TEXT = [
  'impact_analyze 是「改动后复核」动作，不是每轮收尾的固定格式。调用它的前提是：本次会话确实改动过代码（有落盘的文件修改），且用户要影响面——例如发送 /devflow-review 或说“看影响面”。',
  '纯分析、查数据、统计、解释代码、答疑这类没有落盘改动的诉求，直接回答，不要调用 impact_analyze，也不要附带测试点与影响范围——那是多余动作。宁可少给一次，也不要给一张没有变更的测试点表。',
  '转述给用户时只保留关键信息：影响范围（文件/模块）、必须跑的测试、测试点；不要输出完整报告，也不要粘贴整段 JSON。',
  '测试点必须逐条按固定模板输出，标签各占一行，且每个标签前留一个空行；不要压成一行，也不要改写成表格：',
  '1. [P0/P1] 标题',
  '',
  '    前置：...',
  '',
  '    步骤：',
  '      1) ...',
  '',
  '    预期：',
  '      - ...',
  '',
  '    依据：文件路径',
  '',
  '多条之间用 --- 分隔。',
  '不确定项用一两句话说明，不要当作事实。',
  '用户发送 /devflow-review 时，先确认工作区确有未提交代码改动，再调用 impact_analyze 并按精简格式汇报；若无改动，直接说明没有可分析对象，不要硬跑。',
].join('\n')

const SKILL_CONTENT = `# DevFlow 汇报手册

## 什么时候才需要 impact_analyze

**前提：本会话确实改动过代码。** 它是「改动后复核」动作——读 Git 工作区变更、算反向依赖、推导测试点。没有落盘改动时它没有分析对象，跑出来的内容（文件清单、测试点表）都是空的或与本次问题无关。

| 诉求 | 要不要 impact_analyze |
|---|---|
| 改完了代码，要看影响面 / 测试点 | 要 |
| 用户发送 \`/devflow-review\` 且工作区有未提交改动 | 要 |
| 纯分析、统计、解释代码、答疑 | 不要，直接回答 |
| 只读排查、给结论，没有改文件 | 不要 |
| 刚做完 P1 只分析流水线 | 不要，分析结论本身就是产出 |
| 准备开工、还没改任何文件 | 不要（判档靠 grep/glob；确需前瞻时用 targets） |

判断口径就一句：**有没有落盘的文件修改。** 有 → 可以复核；没有 → 直接给结论，不要附带测试点与影响范围。宁可少给一次，也不要给一张没有变更的测试点表。

## 影响分析

impact_analyze 一次调用返回：

- \`summary\`：风险、变更文件数、影响处数、测试点条数；
- \`impact.files\`：主要影响文件与关系（confidence 为 inferred 表示按文件名推断）；
- \`impact.mustRun\`：建议先跑的测试；
- \`impact.gapCount\`：没有测试覆盖的文件数；
- \`testPoints\`：可直接使用的测试点（priority / steps / expectedResult / evidence）；
- \`uncertaintyCount\`：无法静态确认的关系数量。

汇报规则：

1. 先给一句结论（风险 + 影响范围），再列测试点（数量按实际变更自适应，最多 8 条）。
2. 测试点按 P0 → P1 → P2 排序；每条严格按以下模板输出（内容相对标题缩进 4 空格，子项缩进 6 空格；标签前留空行；多条之间用 --- 分隔）：
   1. [P0] 标题

       前置：...

       步骤：

         1) ...

       预期：

         - ...

       依据：文件路径
3. 直接复用 impact_analyze 返回的 testPoints 结构，不要自行压缩步骤。
4. 不生成完整报告文件。
5. 若用户要求补充测试场景，基于已有证据扩写，不要编造文件或行号。
6. 明确说明：这是静态召回，不是"已证明安全"；不确定项要如实保留。

提交功能由独立的 devflow-commit 插件提供；只有该插件已启用且用户显式发送斜杠指令 \`/devflow-commit\` 发起提交后，才使用 devflow_commit。需要一次性授权及工具弹窗确认；不得代传确认。普通聊天提及“提交”、自然语言要求提交但没有该指令、引用或讨论指令，都不得自动调用、预演或弹出确认。`

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  if (!cfg.enabled) return

  // Unknown-tool guard (batch 6): deny an unresolvable tool_call name in
  // `tools/pre-execute` with corrective feedback instead of letting it die at
  // dispatch as a bare `Error: unknown tool "..."`. Fail-open by construction.
  // Registered here (the base `@local/dsh-devflow` row) only, so the guard runs
  // once per call instead of once per enabled capability row.
  registerUnknownToolGuard(ctx)

  const getRoot = createRootResolver(ctx)
  // See src/lossless.js: applied here because the Host snapshots `execute()`'s
  // return value before any post-execute seam can observe it.
  ctx.tools.register(withLosslessResult(createImpactTool({ config: cfg, getRoot })))

  const commands = ctx.get('commands')
  commands?.register?.({
    name: 'devflow-review',
    description: '分析当前变更的影响范围与测试点：/devflow-review',
    input: { hint: '[文件或说明]' },
    handler: createReviewCommandHandler(),
  })

  // /devflow-init installs the `dsh-context` bundle through the Host's
  // PluginManager service. Services are resolved lazily inside the handler so a
  // manager loaded after this plugin still resolves; both reads fail soft, and
  // the handler answers with a manual-install hint when either is absent.
  commands?.register?.({
    name: 'devflow-init',
    description: '安装 DevFlow 配套插件（dsh-context 上下文仪表盘 + dsh-taskboard 任务看板；会先征求确认）：/devflow-init',
    // The commands service validates `input.hint` as non-empty — an empty
    // string fails the whole row at load ("input hint must not be empty"),
    // which would also take down devflow-review registered on the same row.
    input: { hint: '[安装 DevFlow 配套插件]' },
    handler: createInitCommandHandler({
      get pluginManager() { return ctx.get('pluginManager') },
      get userQuestions() { return ctx.get('userQuestions') },
    }),
  })

  // PROMPT_TEXT as a per-assembly callback (验证批次结论，§5-2): AssembleContext
  // carries the assembling `agent` on every model step (dsh-agent injects
  // `{ agent, scope: agent }` via assembleContextFor), so the section can hide
  // itself from the four role presets. Without this, the read-only
  // analyst/tester/reviewer cold-start prompts each carry the orchestrator's
  // impact rules they can never act on. Fail-open: an undeterminable preset
  // (diagnostics, or a session with no recorded preset) keeps the text.
  ctx.get('systemPrompt')?.section?.({
    name: 'devflow',
    order: 52,
    text: ({ agent } = {}) => (ROLE_PRESETS.has(presetOfAgent(ctx, agent) ?? '') ? '' : PROMPT_TEXT),
  })

  ctx.get('skills')?.register?.({
    name: 'devflow-review',
    description: '改完代码后如何把 DevFlow 的影响范围与测试点精简地汇报给用户；也说明什么时候不该调用 impact_analyze。',
    whenToUse: '只在本会话确实改动过代码、准备调用 impact_analyze 或向用户汇报影响面与测试点时。纯分析、统计、答疑这类没有改动的情况不要加载，也不要调用 impact_analyze。',
    content: SKILL_CONTENT,
    source: 'runtime',
    invocation: { modelInvocable: true, userInvocable: true },
  })
}
