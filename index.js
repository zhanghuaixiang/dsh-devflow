import { createImpactTool } from './src/tool.js'
import { createReviewCommandHandler, createTeamCommandHandler } from './src/commands.js'
import { createTeamEntryTool } from './src/team.js'
import { createCommandAuth } from './src/command-auth.js'
import { resolveConfig } from './src/config.js'
import { registerUnknownToolGuard } from './src/unknown-tool-guard.js'
import { createSessionExecutionGuard, sessionOutcomeGuard } from './src/team-session.js'
import { createCheckpointDelegationGuard, createStructuredOutcomeGuard, createTeamResultTool } from './src/team-result.js'

export const name = 'devflow'
export const inject = ['tools']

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
  '多 agent 协作（devflow_team 建卡）只在用户显式发送 /devflow-team 指令时触发；不要因为用户给了需求就自动建卡。',
  '用户直接给需求而没发 /devflow-team 时，你在本会话直接完成；单文件小改更是如此。发现改动量很大需要协作时，可以问一句「要不要用 /devflow-team 走多 agent 协作」，由用户决定。',
  '用户发送 /devflow-team 时：先按 devflow-team skill 判档（指令可带 P0-P4 显式指定，省略时默认 P2 改+验），再调 devflow_team；P0 直做不建子卡。',
  'devflow_team 返回 executionMode: current-session 后，由你在当前会话担任主控：加载 devflow-team-dispatch skill，按 dispatchPrompt 用 devflow_subagent 派发，不调用看板 run，不另开根任务主控会话。阶段结果回填子卡，收尾时也要 record-external-outcome 回填根卡。返回 not-started 时仅建卡，不派发。',
  'devflow_team 返回 P0 直做（reason: direct）时，不建子卡也不要派发 subagent，直接在本会话完成需求。',
  'devflow_team 返回 ok: false 时，把 message 如实转述给用户；不得绕过授权手工分派。',
  '工具调用纪律：tools 清单里的 name 字段是唯一的工具名，逐字照抄，不要从目录文案或说明里拼词（没有名为 skillskill 或 skilltool 的工具）；加载 skill 用 skill 工具，name 参数传 skill 的名字（如 devflow-team）。',
].join('\n')

// Deliberately a skill, not a static global prompt section: the section above IS
// registered globally but its text resolves per assembly and returns '' inside
// the four role presets (see the registration site). What must stay a skill is
// delegation handbook itself — its per-stage handoff contracts are long enough that
// loading them on demand beats paying them in every cold start.
const TEAM_SKILL_CONTENT = `# DevFlow 团队编排手册

## 触发条件：只有用户显式要求才走多 agent 协作

**用户直接给需求 ≠ 要建卡。** 多 agent 协作（\`devflow_team\` 建卡 + 多个冷启动会话）只在以下情况触发：

- 用户发送了 \`/devflow-team\` 指令（可带 P0-P4 档位），且本次工具调用持有命令签发的一次性授权。

其余情况一律本会话直接做：单文件小修直接改；多文件需求也先自己做完，改完可以问一句
「要不要用 /devflow-team 走多 agent 协作」，由用户决定。**不要因为需求大就自动建卡**——
实测一次完整四角色流程约 202 万未命中输入 + 790 万缓存读 + 23 万输出（154 步、5 个会话），
折算约 374 万加权 token；单会话做同一件事约 110–150 万。

用户确实通过 /devflow-team 发起协作后，才进入下面的判档与建卡流程。

## 先判断：这条需求需要几个阶段

**不要无条件开四段。** 成本几乎全在「多开几个冷启动会话」——每多一段就重付一次系统提示、工具清单和需求原文。

所以建卡前先判档，把档位传给 \`devflow_team({ pipeline })\`：

| 档位 | 何时用 | 建几张卡 | 会话数 |
|---|---|---|---|
| \`P0\` 直做 | 单文件小修、明确的 bug、目标文件已确定 | 0 | 1（你自己） |
| \`P1\` 只分析 | 只要结论/影响面/评估，不要求改代码 | 1（分析） | 2 |
| \`P2\` 改+验（默认） | ≤3 个文件、改动明确、有可跑的测试 | 2（开发、测试） | 3 |
| \`P3\` 标准 | 多文件、需要专门的分析阶段、不动架构与契约 | 3（分析、开发、测试） | 4 |
| \`P4\` 全量 | 跨模块、改接口/契约、高风险 | 4（全上） | 5 |

\`P2\` 是默认档的理由：analyst 的产出（受影响文件定位）与你判档时 grep/glob 摸过的内容高度重叠，
把那几步的结论用 \`notes\` 传下去就能省掉整个 analyst 冷启动会话；普通多文件需求从 P2 起步，
推进中发现确实需要专门分析时再用 P3/P4 补卡。

判定三步，都在你自己的会话里做，几乎不额外花钱：

1. **轻量定位**：\`grep\`/\`glob\` 3-5 次，摸清涉及几个文件、几个模块。这一步别外包给 analyst，
   它为此要多开一个冷启动会话。
2. **必要时前瞻**：只有判据已落地、且档位取决于影响面时才用 \`impact_analyze({ targets: [...] })\`。
   它读的是**已变更**文件，开工前通常没有变更可算，别把它当成判档的必经步骤。
3. **选档并说明**：把「选了什么、为什么」一句话讲给用户，例如「按 P2 改+验走：只开开发与测试」。
   用户能立刻纠正，比事后删卡便宜。

三条硬规则：

- **拿不准时往下选。** 之后还能加卡，选高了已经付过钱。
- **P0 不建卡。** \`devflow_team\` 传 \`pipeline: 'P0'\` 只登记一张根卡作记录，不建子卡、不启动，
  你在本会话直接做完；此时不要派发 \`subagent\`。
- **P1 拿到结论就停。** 不要自行加开发或测试阶段；确需动手时先问用户。

根卡尚未执行时，可以传 \`rootTaskId\` 和更高的 \`pipeline\`，在原卡补齐阶段。已经执行的根卡不能原地升档；不要再开一套卡并行做同一需求。

## 协作入口

**A. /devflow-team 指令（用户显式发起，推荐，全程在看板上可见）**

用户发送 \`/devflow-team <需求原文>\`（或 \`/devflow-team P2 <需求原文>\` 显式指定档位）时，
先判档（指令带了档位就跳过判档），再调用 \`devflow_team({ requirement: '<需求原文>', pipeline: 'P2' })\`。它做四件事：

1. 在看板建一张根卡（标题取需求第一行，可用 \`title\` 覆盖）；
2. 按档位建对应数量的子卡（P1 = 1 张、P2 = 2 张、P3 = 3 张、P4 = 4 张），\`parentId\` 指向根卡，
   每张卡的 \`mode\` 就是该阶段的 agent preset；
3. 根卡标记为当前会话执行，不调用看板 run，不启动新的根任务主控会话；
4. 当前会话由你担任主控，加载 devflow-team-dispatch，读子卡并用 \`devflow_subagent\` 派发，按 dispatchPrompt 回填子卡和根卡。

\`pipeline\` 是必填的：漏传会直接报 \`missing-pipeline\`，不会替你默认成四段。
不发指令就在本会话直接做，不得用手工派发绕过。start:false 仅建卡，之后从看板手动运行仍由独立 liangshen 主控会话执行。当前会话协作期间，看板不能重复启动根卡或子卡；标签不会自动建队。
未执行的根卡需要续建或升档时，由用户发送 \`/devflow-team P4 --root <根卡 ID>\`（同档续建则传原档位）。
已执行任务中断后，由用户显式发送 \`/devflow-team --resume <根卡 ID>\`，带一次性授权调用 \`devflow_team({ resume:true, rootTaskId })\`。恢复沿用原档位，不新建卡、不从首段重跑。

单文件小修不要建卡，你自己直接做。

## 角色与工具边界

| preset id | 角色 | 能做什么 | 不能做什么 |
|---|---|---|---|
| 当前会话 / \`liangshen\` | 会话入口由当前 Agent 主控；看板入口使用 liangshen | 读写、执行命令、分派、impact_analyze、devflow_team、devflow_commit | —— |
| \`devflow-analyst\` | 需求分析 | 读文件、搜索（不向用户提问：待决策项写进交接块，由主控汇总后统一问） | 写文件、执行命令 |
| \`devflow-developer\` | 代码开发 | 读写、执行命令、跑构建 | 分派子 agent、提交 git |
| \`devflow-reviewer\` | 代码审核（仅 P4） | 读文件、搜索 | 写文件、执行命令 |
| \`devflow-tester\` | 代码测试（P2/P3 子卡带轻量审核段） | 读文件、执行命令跑测试 | 写文件、改源码 |

边界由 preset 挂载的工具决定，不是沙箱。不要指望子 agent 有别的能力。
\`devflow_team\` 与 \`devflow_commit\` 在四个角色里都被隐藏，防止子 agent 再起一套卡树或绕过确认提交。

## 之后：派发与回填见 devflow-team-dispatch skill

判档完成后调用 \`devflow_team\`，它建卡并返回当前会话派发计划。当前会话或看板根卡会话里的派发顺序、结论传递、
record-external-outcome 回填、返工模板与收尾口径见 \`devflow-team-dispatch\` skill（需要时加载）；
各角色期望的产出格式写在角色自己的 persona 里，派发时不要抹掉子卡上的预算。

若分析结论是「无需改代码」，按派发手册标记未执行阶段后收尾，不派发开发或验证。
`

// The dispatch half of the old team manual (batch 3, B9): the root-card session
// needs the ordering/back-fill/rework rules, while the chat entry only needs
// scope judging. Two smaller skills load faster than one 7k monolith, and the
// chat entry no longer pays for rules it never uses.
const TEAM_DISPATCH_CONTENT = `# DevFlow 派发手册（当前会话或看板主控用）

会话入口：devflow_team 返回 executionMode: current-session 时，当前会话用 \`devflow_subagent\` 派发，agent_preset 取子卡 mode。不要调用看板 run，也不要用继承当前预设的普通 subagent/subagent_fork 代替角色派发。此入口不要求切换到 liangshen。
看板入口：由看板手动启动根卡时，独立 liangshen 主控会话仍使用 \`subagent\` 派发，不调用 devflow_team 再建卡。
会话入口每阶段派发前用 task_board_manage(move-running) 标记对应子卡；看板只作记录，不启动子卡会话。

新任务根卡带 \`devflow-checkpoint\` 时覆盖上面的旧派发规则：两种入口先 \`devflow_result(snapshot)\`，再统一用 \`devflow_subagent\`。snapshot 为看板主控绑定适配器；它在原生启动前保存轮次、版本和唯一子 Agent 名称，不覆盖普通预设。只有没有检查点的历史看板卡继续用普通 subagent。

## 检查点恢复

用户显式发送 \`/devflow-team --resume <根卡 ID>\` 后，带一次性授权调用 \`devflow_team({ resume:true, rootTaskId })\`。沿用原档位，不传新需求、不升档、不新建卡。优先回原会话恢复；跨会话必须由宿主确认旧主控不在线，且没有未回填的在途 Agent，不能由模型代填“已停止”。

按返回计划操作：reuse 原样带入持久化 result；pending 按依赖派发；wait 等原 Agent；recover-result 用原名称回原子会话取最终结果并回填，不重新做代码；unknown 拒绝猜测，先核对原会话；blocked/stale 如实说明，按原有最多一次返工规则处理。目录不明或派发后出错时保留 uncertain，不自动清除锁或重复启动。

阶段结果已存而根检查点写入中断时，恢复会核对执行 ID 与轮次并重建状态；首轮结果不能覆盖已启动的第 2 轮。续跑仍需 check 校验当前版本和工作流，不能只看卡片列状态。

开发返工优先续聊同一个子会话：先 \`devflow_result({ action:'continue', rootTaskId, taskId:'<开发卡>' })\` 保存第 2 轮在途状态，ok:true 后再 \`send_message\` 给返回的 subagentName。没有先保存检查点，不得直接给已结束阶段发新工作；需要新开发 Agent 时用 devflow_subagent，它也会先登记第 2 轮。原子会话属于旧主控时不能按新主控的相对名称续聊。续聊失败或状态未知不得自动重派。

按依赖顺序推进：需求分析 → 代码开发 → 验证。P4 的验证段是审核 ∥ 测试（并行派发）；P2/P3 的验证段只有测试。

- **进度实时播报**：每个阶段派发前用一句话告知用户（例如「正在派发开发阶段 →」），子 agent 完成后立刻播报该阶段结论要点。用户要随时知道推进到哪一步，不能全程静默直到收尾。
- **prompt 必须自包含**：子卡上只有角色使命与预算，**需求原文不在子卡上**——派发时把三样一起拼进子 agent 的 prompt：需求原文 + 上一阶段的结论 + 子卡上的契约。缺结论的派发等于让下一段从零重摸，冷启动重读文件是这套流程里最贵的固定开销。确实没有上游结论时才允许省略，并写明「无上游结论」。子卡 prompt 已带建卡时的 \`notes\`，拼接的结论与它重复时只保留最新一份。
- **独立审核只存在于 P4**：P2/P3 没有审核卡——tester 顺带做轻量 diff 审核（≤3 步：读一次 diff 与选测试并行、对直接调用方 grep 各 1-2 次、1 条 [阻断] 即停），产出含「测试结果 + 审核问题清单」。不要在 P2/P3 里额外派发 reviewer。
- **审核与测试并行**（仅 P4）：reviewer 与 tester 都不改源码、互不依赖，拿到开发结论后**同时派发**。并行只约束**派发**：先到的先回填并播报，不等另一段。
- **边推进边回填**：每段结束先回填该段结论再派发下一段，不要攒到最后。
- **返工最多 1 轮，且优先续聊原会话**：P2/P3 看 tester 的两段产出；P4 等审核和测试都结束再决定。测试失败**或**审核「需修改」都退回 developer，合并同轮问题；返工后按原档位重新验证，不沿用上一轮通过结论。退回时优先用 send_message 续聊原 developer，仅当原会话不可续才新开 subagent。返工 prompt 按四段写：
  1. 需求原文（原样）；
  2. 首轮改动的文件清单与验证结果；
  3. 退回问题清单原文（一条不删）；
  4. 只改清单内文件，除非问题明确指向别处。
  第 2 轮仍不通过就停下向用户汇报，不要继续循环。
- **失控止损**：每个阶段步数超预算 1.5 倍且仍无结论产出时，才允许用 tool-subagent-control 的 interrupt 中断该子 agent（开发 20 步预算 → 30 步仍无改动清单才可打断）；提前打断会把正常推进的会话白付掉。中断后按四段模板续聊或新开会话补位。

每张子卡都要回填结论，否则看板上它会一直停在运行中：

**新团队使用结构化协议，以下规则优先于旧摘要流程。** 根卡 integrations 中 devflow-results.schemaVersion 为 1 时：

1. 派发前调用 \`devflow_result({ action: 'snapshot', rootTaskId })\`。返回宿主计算的 codeVersion、工作区变更 files，以及各阶段本次执行的 result。将上游 result JSON 原样带入下游 prompt，保留路径、issues 和 pending，不靠摘要猜结论。
2. 分析 round 固定 1；开发首轮 1，唯一一次返工为 2。开发完成改动后重新 snapshot，把实际版本带入开发 result；审核与测试使用最新开发结果的 round/codeVersion，在派发时固定，结束后不得换成新版本冒充已验证。两者必须使用同一份代码，期间主控不修改源码。
3. 每段结束调用 \`devflow_result({ action: 'record', rootTaskId, taskId, result })\`，而不是直接 record-external-outcome 写 succeeded。工具校验并写入执行记录及卡片 integrations；ok:false 时不得假定回填成功。
4. result 必须包含全部字段：

\`\`\`json
{
  "round": 1,
  "codeVersion": "<snapshot 返回的 sha256 指纹>",
  "verdict": "passed",
  "review": "not_applicable",
  "decision": "not_applicable",
  "summary": "结论与依据",
  "files": ["src/example.js"],
  "pending": [],
  "tests": [{"command": "实际执行的命令", "exitCode": 0, "summary": "实际输出摘要"}],
  "issues": []
}
\`\`\`

verdict 只用 passed/failed/blocked；review 只用 passed/changes_requested/not_applicable。分析 decision 用 change_required/no_changes，其余 not_applicable；仅 reviewer 及 P2/P3 tester 必须填写审核结论，其余 review 为 not_applicable。
issues 每项为 \`{ path, line, severity: 'blocking'|'important'|'suggestion', message }\`；pending 收集未完成项和待用户决策项。路径使用工作区相对路径，不省略。tests 每项记录命令、真实 exitCode 与输出摘要；没取得退出码填 null，不能猜 0。非执行角色 tests 可以为空，tester 通过必须至少有一条实际命令。
存在 blocking 问题、changes_requested、pending、非零或未知退出码均不能 passed。failed/blocked 仍保留全部证据，不丢失问题。

5. 无需改动时分析 result 必须 passed 且 decision:no_changes；未派发阶段按原规则追加「跳过：无需改动」并 move-done，不伪造测试结果。其他原因跳过不能作为整体成功依据。
6. 收尾先 \`devflow_result({ action: 'check', rootTaskId })\`，仅 ok:true 才报告整体通过。工具检查本次执行记录、最新开发轮次及当前代码指纹，不沿用首轮或其他运行的结果。当前会话随后回填根卡 record-external-outcome；看板入口仍由宿主结算根卡，主控必须在结束前完成 check，check 失败则明确报告失败或阻塞，不能宣称成功。

**旧卡未启用结构化协议时才使用下面的兼容回填：**

\`\`\`
task_board_manage({
  action: 'record-external-outcome',
  taskId: '<子卡 id>',
  result: 'succeeded' | 'failed',
  initiatedBy: 'liangshen',
  summary: '<该阶段的结论要点，1000 字以内>'
})
\`\`\`

**看板入口的回填要在根卡这次执行结束之前做完。** 根卡一结束，看板会把根卡的判定自动写进还没结论的子卡
（note 是「本次执行由父卡统一判定」），这时剩下的子卡会被打上同一个结果，即使某阶段其实没跑过。
想让每张子卡的结论是它自己的，就边推进边回填。

回填的两条固定约定（批次 4）：

- **summary 末尾固定带一行「轮次：N」**（N = 该阶段经历的开发轮次，首轮 1、返工一次 2），供排查与统计。
- **开发卡回填前先 git status 核对**：summary 里列的改动文件必须真的出现在工作区变更里；
  对不上的按 failed 回填并写明差异，不要凭子 agent 的自述直接记成功。

回填要求子卡上没有未结束的执行记录；如果它被手动跑过而卡在 running，先用
\`task_board_manage({ action: 'settle', taskId })\` 收尾再回填。

## 各阶段交接契约

每张卡的 prompt 里都带一条**工具调用预算**（分析 12 步 / 开发 20 步 / 审核 12 步 / 测试 15 步），
并要求结论先行。派发时不要把这个预算抹掉：实测 analyst 曾在很小的需求上花掉 34 步、126 万缓存读，
超出预算的探索基本不产生额外结论。产出格式的完整定义在各角色 persona 里，这里只列交接要点：

### 1. devflow-analyst
四段产出：需求拆解（可验收条目）、受影响文件与模块（带路径）、风险与未知项、测试要点（引用引擎 testPoints），
外加一段 ≤800 字的交接块：结论一句话 + 全部受影响路径 + 待决策项。把交接块原样带进下一阶段的 prompt，
不要概括掉路径。待用户决策的问题在交接块里标「待用户决策」，由主控汇总后统一问，不要让角色直接问用户。
**若结论是「无需改代码」，就地停下**：回填分析卡；其余未派发的阶段先用 \`task_board_update\` 保留已有标签并追加「跳过：无需改动」，再用 \`task_board_manage({ action: 'move-done', taskId })\` 关闭，不写执行结果。先完成这些操作再结束根卡，避免宿主给未执行的卡补写成功记录；最终汇报明确列出跳过项。

### 2. devflow-developer 产出
改动的文件路径、改了什么、验证命令与结果、未做的部分及原因。
审核与返工都依赖这些路径，务必保留。

### 3. devflow-reviewer 产出（仅 P4）
每条问题一行 \`文件路径:行号 — [严重度] 问题 — 建议\`，最后给出"通过 / 需修改"。
"需修改"时，按上面的四段模板退回 developer。

### 4. devflow-tester 产出
测试结果：真实执行结果——通过/失败数量、失败原因、**对照上游测试要点说明覆盖了哪些、放弃了哪些及原因**、无法自动化项的手工复现步骤。
P2/P3（子卡 prompt 带「轻量审核」段）时另含审核问题清单：每条一行 \`文件路径:行号 — [严重度] 问题 — 建议\`，最后给「通过 / 需修改」；P4 有独立 reviewer，不需要 tester 审核。
测试失败**或**审核「需修改」时都退回 developer，并说明是断言不符还是环境问题。

## 收尾

新协议阶段回填一律使用 devflow_result(record)，整体成功先 devflow_result(check)。结构化 verdict/review/decision 是判定依据，summary 只供人阅读。开发返工后所有验证都必须重新执行并记录 round:2，不得拿旧的“通过”文字顶替。

**当前会话入口还必须回填根卡**：先确认所有实际阶段已回填，未执行阶段明确标记跳过并关闭，再用 task_board_manage({ action: 'record-external-outcome', taskId: '<rootTaskId>', result, initiatedBy: '<当前会话 ID>', summary }) 记录整体结论，释放防重复执行拦截。P4 必须审核与测试均通过；P2/P3 必须测试与轻量审核均通过；纯分析或无需改动按实际结论收尾。取消或无法继续时先停止子 agent，实际失败阶段及根卡记 failed 并说明原因，未派发阶段标记跳过并关闭。不要给执行中的其他 Agent 调用 settle，也不要把取消伪装为成功。看板入口的根卡由宿主结算，不额外回填根卡。

先看这次到底有没有改过代码：

- **改过代码**（子卡回填的 summary 里有具体文件路径）：调用 \`impact_analyze\` 汇总影响范围与测试点，按 devflow-review skill 的精简格式汇报，不要粘贴完整报告。
- **没改过代码**（纯分析、只读排查、只给结论）：直接汇总各阶段结论收尾即可，**不要**调用 \`impact_analyze\`。它只会把已经知道的文件清单再列一遍，并给出一张没有变更的测试点表。

P1 只分析流水线默认就属于第二种，它的产出是结论本身，不是影响面报告。
每一段都会真实计费，不要为了「走完流程」而补跑没建的阶段。
只有独立 devflow-commit 插件已启用且用户显式发送斜杠指令 \`/devflow_commit\` 或 \`/devflow-commit\` 发起提交后，才调用 \`devflow_commit\`。需要一次性授权及工具弹窗确认；不得代传确认。普通聊天提及“提交”、自然语言要求提交但没有该指令、引用或讨论指令，都不得自动调用、预演或弹出确认。`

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

提交功能由独立的 devflow-commit 插件提供；只有该插件已启用且用户显式发送斜杠指令 \`/devflow_commit\` 或 \`/devflow-commit\` 发起提交后，才使用 devflow_commit。需要一次性授权及工具弹窗确认；不得代传确认。普通聊天提及“提交”、自然语言要求提交但没有该指令、引用或讨论指令，都不得自动调用、预演或弹出确认。`


// Role presets from cordis.patch.yml. They are coordination boundaries, not a
// sandbox: this gate only controls which tools are *visible*, and the real
// restriction is which tool rows each preset mounts.
const ROLE_PRESETS = new Set([
  'devflow-analyst',
  'devflow-developer',
  'devflow-reviewer',
  'devflow-tester',
])

/**
 * Resolve the agent preset id recorded for an agent's session, or undefined
 * when it cannot be determined. Fail-soft on purpose — an unresolved preset
 * service, a missing session, or a lookup error all collapse to undefined so
 * every caller decides its own fail-open behavior. This is the single source
 * the tool gate and the prompt-section gate both read, so they can never
 * disagree about which preset a session runs.
 */
function presetOfAgent(ctx, agent) {
  const session = agent?.session
  if (!session) return undefined
  let registry
  try {
    registry = ctx.get('agentPresets')
  } catch {
    return undefined
  }
  if (!registry?.presetForSession) return undefined
  try {
    return registry.presetForSession(session) ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Build a `when` condition that hides a tool from the four role presets. The
 * Host row registers tools process-wide, so without a gate a read-only reviewer
 * or the developer would still see `devflow_commit` and could commit without the
 * orchestrator's confirmation flow, and a role subagent could re-enter
 * `devflow_team` and build a second card tree.
 *
 * `impact_analyze` stays visible everywhere: the analyst and tester legitimately
 * want the impact surface.
 *
 * Fail-open on purpose — an undeterminable preset (undefined) keeps the tool
 * visible, so ordinary `standard` sessions never lose it.
 */
export function hideInRolePresets(ctx) {
  return ({ agent }) => {
    const preset = presetOfAgent(ctx, agent)
    return preset === undefined || !ROLE_PRESETS.has(preset)
  }
}

/**
 * Lazily resolve the task board service.
 *
 * DevFlow may load before the board row does, so the service is captured through
 * `ctx.inject` when the plugin scope supports it and re-read from `ctx.get` on
 * every call as a fallback. A board that never mounts simply answers `undefined`
 * and `devflow_team` reports it in Chinese instead of throwing.
 */
function boardResolver(ctx) {
  let captured
  const guarded = new WeakSet()
  const prepare = service => {
    if (!service || typeof service.apply !== 'function' || typeof service.registerExtension !== 'function') return undefined
    if (!guarded.has(service)) {
      const dispose = service.registerExtension(createSessionExecutionGuard())
      if (typeof dispose === 'function') ctx.effect?.(() => dispose)
      guarded.add(service)
    }
    return service
  }
  const read = () => {
    try {
      const service = ctx.get?.('taskBoard')
      return prepare(service)
    } catch {
      // treat an unresolved service as absent
    }
    return undefined
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['taskBoard'], scope => {
        const service = scope?.taskBoard ?? scope?.get?.('taskBoard')
        captured = prepare(service)
      })
    } catch {
      // no injectable scope: fall back to ctx.get at call time
    }
  }
  return () => captured ?? read()
}

export function createRootResolver(ctx) {
  return exec => {
    const session = exec?.agent?.session
    const workingDirectory = ctx.get('workingDirectory')
    if (session && workingDirectory?.get) {
      try {
        const effective = workingDirectory.get(session)
        if (effective) return effective
      } catch {
        // fall through to the session header
      }
    }
    const fallback = session?.header?.cwd ?? workingDirectory?.defaultDirectory ?? process.cwd()
    // Log resolved root for debugging when analysis returns 0 changes.
    if (process.env.DEVFLOW_DEBUG) {
      console.error(`[DevFlow] getRoot resolved: ${fallback} (session=${session?.id}, cwd=${session?.header?.cwd})`)
    }
    return fallback
  }
}

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  if (!cfg.enabled) return

  // Unknown-tool guard (batch 6): deny an unresolvable tool_call name in
  // `tools/pre-execute` with corrective feedback instead of letting it die at
  // dispatch as a bare `Error: unknown tool "..."`. Fail-open by construction.
  registerUnknownToolGuard(ctx)
  ctx.tools.guard?.(sessionOutcomeGuard)

  const getRoot = createRootResolver(ctx)
  const getBoard = boardResolver(ctx)
  ctx.tools.guard?.(createStructuredOutcomeGuard({ getBoard, getRoot }))
  ctx.tools.guard?.(createCheckpointDelegationGuard(getBoard))
  const teamAuth = createCommandAuth('/devflow-team', (args, parsed) => ({
    ...args,
    requirement: parsed.requirement,
    rootTaskId: parsed.rootTaskId,
    pipeline: parsed.resume ? undefined : parsed.pipeline ?? args.pipeline,
    resume: parsed.resume === true,
  }))

  ctx.tools.register(createImpactTool({ config: cfg, getRoot }))
  ctx.tools.register(createTeamResultTool({ getBoard, getRoot }), { when: hideInRolePresets(ctx) })
  ctx.tools.register(teamAuth.protect(createTeamEntryTool({
    getBoard,
    getRoot,
    getActivity: sessionId => {
      const sessions = ctx.get?.('sessions')
      return typeof sessions?.get === 'function' ? sessions.get(sessionId) ? 'running' : 'inactive' : 'unknown'
    },
    listSubagents: (sessionId, signal) => {
      const service = ctx.get?.('subagents') ?? ctx.subagents
      if (typeof service?.listDescendants !== 'function') throw new Error('宿主缺少子 Agent 持久化目录查询接口。')
      return service.listDescendants(sessionId, signal)
    },
    getDelegation: exec => ctx.tools.get?.('devflow_subagent', exec.agent),
    getPresets: () => {
      try {
        return ctx.get('agentPresets')
      } catch {
        return undefined
      }
    },
  })), { when: hideInRolePresets(ctx) })

  const commands = ctx.get('commands')
  commands?.register?.({
    name: 'devflow-team',
    description: '显式发起或恢复多 Agent 协作：/devflow-team [P0-P4] <需求原文>；--resume <根卡 ID> 从检查点续跑。',
    input: { hint: '[P0-P4] <需求原文> | --resume <根卡 ID>' },
    handler: createTeamCommandHandler(teamAuth),
  })
  commands?.register?.({
    name: 'devflow-review',
    description: '分析当前变更的影响范围与测试点：/devflow-review',
    input: { hint: '[文件或说明]' },
    handler: createReviewCommandHandler(),
  })

  // PROMPT_TEXT as a per-assembly callback (验证批次结论，§5-2): AssembleContext
  // carries the assembling `agent` on every model step (dsh-agent injects
  // `{ agent, scope: agent }` via assembleContextFor), so the section can hide
  // itself from the four role presets exactly like team:policy does. Without
  // this, the read-only analyst/tester/reviewer cold-start prompts each carry
  // the orchestrator's commit/team/delegation rules they can never act on.
  // Fail-open: an undeterminable preset (diagnostics, or a session with no
  // recorded preset) keeps the text, matching the tool gate's direction.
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

  ctx.get('skills')?.register?.({
    name: 'devflow-team',
    description: 'DevFlow 团队判档手册：P0 直做、P1 分析、P2 改验、P3 标准、P4 全量。',
    whenToUse: '只在用户显式发起多 agent 协作时（发送 /devflow-team 指令）判档使用。派发、回填与返工见 devflow-team-dispatch skill。没有指令时在本会话完成需求。',
    content: TEAM_SKILL_CONTENT,
    source: 'runtime',
    invocation: { modelInvocable: true, userInvocable: false },
  })

  ctx.get('skills')?.register?.({
    name: 'devflow-team-dispatch',
    description: 'DevFlow 派发手册：当前会话或看板主控的角色派发、结论传递、结果回填、返工与收尾。',
    whenToUse: '当前会话拿到 devflow_team 派发计划后，或看板根卡会话派发角色、回填结论与处理返工时加载；判档与建卡见 devflow-team skill。',
    content: TEAM_DISPATCH_CONTENT,
    source: 'runtime',
    invocation: { modelInvocable: true, userInvocable: true },
  })
}
