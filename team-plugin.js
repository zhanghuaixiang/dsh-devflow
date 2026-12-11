import { createTeamEntryTool } from './src/team.js'
import { createTeamCommandHandler } from './src/commands.js'
import { createCommandAuth } from './src/command-auth.js'
import { resolveConfig } from './src/config.js'
import { createSessionExecutionGuard, sessionOutcomeGuard, currentSessionTeam, findSessionTeam, sessionIdOf } from './src/team-session.js'
import { createCheckpointDelegationGuard, createStructuredOutcomeGuard, createTeamResultTool } from './src/team-result.js'
import { createRootResolver, defaultWorkspaceRoot, hideInRolePresets, presetOfAgent, ROLE_PRESETS } from './src/shared.js'
import { createLocalBoardLedger } from './src/local-board.js'
import { installDevflowWebPanel } from './src/web-panel.js'
import { PRESET_DEFINITIONS } from './src/presets.js'
import { apply as applyDelegation, inject as delegationInject } from './src/team-delegation.js'
import { withLosslessResult } from './src/lossless.js'

export const name = 'devflow-team'
export const inject = ['tools']

// Team half of the old single prompt. Impact-analysis rules live in index.js so
// the two capabilities can be toggled independently.
const PROMPT_TEXT = [
  '多 agent 协作（devflow_team 建卡）只在用户显式发送 /devflow-team 指令时触发；不要因为用户给了需求就自动建卡。',
  '用户直接给需求而没发 /devflow-team 时，你在本会话直接完成；单文件小改更是如此。发现改动量很大需要协作时，可以问一句「要不要用 /devflow-team 走多 agent 协作」，由用户决定。',
  '用户发送 /devflow-team 时：若用户已指定 P0-P4 档位就照用；未指定时由你（主控）按 devflow-team skill 自行判档，选定后调 devflow_team 并传 pipeline。没有默认档，工具不会替你兜底成 P2。P0 直做不建子卡。',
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

- 用户发送了 \`/devflow-team\` 指令（可带 P0-P4 档位），且本次工具调用持有命令签发的授权（协作进行期间本会话可凭活跃协作续用）。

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
| \`P2\` 改+验 | ≤3 个文件、改动明确、有可跑的测试 | 2（开发、测试） | 3 |
| \`P3\` 标准 | 多文件、需要专门的分析阶段、不动架构与契约 | 3（分析、开发、测试） | 4 |
| \`P4\` 全量 | 跨模块、改接口/契约、高风险 | 4（全上） | 5 |

**没有默认档。** 哪一档都由你（主控）根据下面三步自行判定并显式传 \`pipeline\`；
\`devflow_team\` 对空档位直接报 \`missing-pipeline\`，不会再替你兜底成任何一档。
P2 只是可选档之一（analyst 的产出与你判档时 grep/glob 摸过的内容高度重叠，
把那几步的结论用 \`notes\` 传下去能省掉 analyst 冷启动会话），不是起点或默认值。

**新增功能类需求慎用 P2。** 「新增一个功能/新增一种能力」的典型失败模式是漏改周边层
（全局配置、feature flag、初始化注册、路由表、i18n 词条、迁移脚本），而 P2 没有分析阶段，
没人负责把落地范围按层过一遍。判断依据看难点落在哪：难点在「改哪里」→ P2 够用；
难点在「一共要动哪几处」（尤其牵扯全局配置）→ 至少 P3，跨模块或改契约走 P4。
拿不准时用一句话问用户是否要开 P3 让分析角色把落地范围列全，不要替用户省这一步。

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

根卡尚未执行时，可以传 \`rootTaskId\` 和更高的 \`pipeline\`，在原卡补齐阶段。已经执行（或正在活跃协作中）的根卡只有当前主控会话自己能续用或升档，其他会话不能原地升档；不要再开一套卡并行做同一需求。

## 协作入口

**A. /devflow-team 指令（用户显式发起，推荐，全程在看板上可见）**

用户发送 \`/devflow-team <需求原文>\`（或 \`/devflow-team P2 <需求原文>\` 显式指定档位）时，
用户带了档位就照用；未带则由你按判档三步选定一档，再调用 \`devflow_team({ requirement: '<需求原文>', pipeline: '<你选的档位>' })\`。它做四件事：

1. 在看板建一张根卡（标题取需求第一行，可用 \`title\` 覆盖）；
2. 按档位建对应数量的子卡（P1 = 1 张、P2 = 2 张、P3 = 3 张、P4 = 4 张），\`parentId\` 指向根卡，
   每张卡的 \`mode\` 就是该阶段的 agent preset；
3. 根卡标记为当前会话执行，不调用看板 run，不启动新的根任务主控会话；
4. 当前会话由你担任主控，加载 devflow-team-dispatch，读子卡并用 \`devflow_subagent\` 派发，按 dispatchPrompt 回填子卡和根卡。

\`pipeline\` 必须显式传入（由用户指定或由你判档后选定）：漏传会直接报 \`missing-pipeline\`，不会替你默认成 P2 或四段。
不发指令就在本会话直接做，不得用手工派发绕过。start:false 仅建卡，之后从看板手动运行仍由独立 liangshen 主控会话执行。当前会话协作期间，看板不能重复启动根卡或子卡；标签不会自动建队。
未执行的根卡需要续建或升档时，由用户发送 \`/devflow-team P4 --root <根卡 ID>\`（同档续建则传原档位）；当前会话已持有活跃协作时，可直接传原 \`rootTaskId\` 续用，无需用户重发指令。
已执行任务中断后，由用户显式发送 \`/devflow-team --resume <根卡 ID>\`，调用 \`devflow_team({ resume:true, rootTaskId })\`（原会话活跃协作内可直接续用）。恢复沿用原档位，不新建卡、不从首段重跑。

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

用户显式发送 \`/devflow-team --resume <根卡 ID>\` 后，调用 \`devflow_team({ resume:true, rootTaskId })\`（原会话持有活跃协作时可直接续用）。沿用原档位，不传新需求、不升档、不新建卡。优先回原会话恢复；跨会话必须由宿主确认旧主控不在线，且没有未回填的在途 Agent，不能由模型代填“已停止”。

按返回计划操作：reuse 原样带入持久化 result；pending 按依赖派发；wait 等原 Agent；recover-result 用原名称回原子会话取最终结果并回填，不重新做代码；unknown 拒绝猜测，先核对原会话；blocked/stale 如实说明，按原有最多两次返工规则处理。目录不明或派发后出错时保留 uncertain，不自动清除锁或重复启动。

阶段结果已存而根检查点写入中断时，恢复会核对执行 ID 与轮次并重建状态；首轮结果不能覆盖已启动的更高轮次。续跑仍需 check 校验当前版本和工作流，不能只看卡片列状态。

开发返工优先续聊同一个子会话：先 \`devflow_result({ action:'continue', rootTaskId, taskId:'<开发卡>' })\` 保存下一轮在途状态，ok:true 后再 \`send_message\` 给返回的 subagentName。没有先保存检查点，不得直接给已结束阶段发新工作；需要新开发 Agent 时用 devflow_subagent，它同样按轮次递增登记。原子会话属于旧主控时不能按新主控的相对名称续聊。续聊失败或状态未知不得自动重派。

按依赖顺序推进：需求分析 → 代码开发 → 验证。P4 的验证段是审核 ∥ 测试（并行派发）；P2/P3 的验证段只有测试。

- **进度实时播报**：每个阶段派发前用一句话告知用户（例如「正在派发开发阶段 →」），子 agent 完成后立刻播报该阶段结论要点。用户要随时知道推进到哪一步，不能全程静默直到收尾。
- **prompt 必须自包含**：子卡上只有角色使命与预算，**需求原文不在子卡上**——派发时把三样一起拼进子 agent 的 prompt：需求原文 + 上一阶段的结论 + 子卡上的契约。缺结论的派发等于让下一段从零重摸，冷启动重读文件是这套流程里最贵的固定开销。确实没有上游结论时才允许省略，并写明「无上游结论」。子卡 prompt 已带建卡时的 \`notes\`，拼接的结论与它重复时只保留最新一份。
- **独立审核只存在于 P4**：P2/P3 没有审核卡——tester 顺带做轻量 diff 审核（≤3 步：读一次 diff 与选测试并行、对直接调用方 grep 各 1-2 次、1 条 [阻断] 即停），产出含「测试结果 + 审核问题清单」。不要在 P2/P3 里额外派发 reviewer。
- **审核与测试并行**（仅 P4）：reviewer 与 tester 都不改源码、互不依赖，拿到开发结论后**同时派发**。并行只约束**派发**：先到的先回填并播报，不等另一段。
- **边推进边回填**：每段结束先回填该段结论再派发下一段，不要攒到最后。
- **返工最多 2 轮（共 3 轮开发），且优先续聊原会话**：P2/P3 看 tester 的两段产出；P4 等审核和测试都结束再决定。测试失败**或**审核「需修改」都退回 developer，合并同轮问题；返工后按原档位重新验证，不沿用上一轮通过结论。退回时优先用 send_message 续聊原 developer，仅当原会话不可续才新开 subagent。返工 prompt 按四段写：
  1. 需求原文（原样）；
  2. 上一轮改动的文件清单与验证结果；
  3. 退回问题清单原文（一条不删）；
  4. 只改清单内文件，除非问题明确指向别处。
  第 3 轮仍不通过就停下向用户汇报，不要继续循环。
- **失控止损**：每个阶段步数超预算 1.5 倍且仍无结论产出时，才允许用 tool-subagent-control 的 interrupt 中断该子 agent（开发 20 步预算 → 30 步仍无改动清单才可打断）；提前打断会把正常推进的会话白付掉。中断后按四段模板续聊或新开会话补位。

每张子卡都要回填结论，否则看板上它会一直停在运行中：

**新团队使用结构化协议，以下规则优先于旧摘要流程。** 根卡 integrations 中 devflow-results.schemaVersion 为 1 时：

1. 派发前调用 \`devflow_result({ action: 'snapshot', rootTaskId })\`。返回宿主计算的 codeVersion、工作区变更 files，以及各阶段本次执行的 result。将上游 result JSON 原样带入下游 prompt，保留路径、issues 和 pending，不靠摘要猜结论。
2. 分析 round 固定 1；开发首轮 1，每次返工加 1（上限 3）。开发完成改动后重新 snapshot，把实际版本带入开发 result；审核与测试使用最新开发结果的 round/codeVersion，在派发时固定，结束后不得换成新版本冒充已验证。两者必须使用同一份代码，期间主控不修改源码。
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

- **summary 用 markdown 分段写**：第一行一句话结论，随后用「-」列表列关键项（改动/决策/发现），不要写成一句逗到底的长段——面板弹窗按 markdown 渲染。**末尾固定带一行「轮次：N」**（N = 该阶段经历的开发轮次，首轮 1、每返工一次加 1、上限 3），供排查与统计。
- **开发卡回填前先 git status 核对**：summary 里列的改动文件必须真的出现在工作区变更里；
  对不上的按 failed 回填并写明差异，不要凭子 agent 的自述直接记成功。

回填要求子卡上没有未结束的执行记录；如果它被手动跑过而卡在 running，先用
\`task_board_manage({ action: 'settle', taskId })\` 收尾再回填。

## 各阶段交接契约

每张卡的 prompt 里都带一条**工具调用预算**（分析 12 步 / 开发 20 步 / 审核 12 步 / 测试 15 步），
且已按检查目标分段（分析：范围勘察/符号召回/方案核实/收尾；审核：范围核对+常规审核；
测试：常规+完整性验证+轻量审核）。派发时原样保留分好段的那版，不要用一句总数覆盖它：
实测 analyst 曾在很小的需求上花掉 34 步、126 万缓存读，超出预算的探索基本不产生额外结论。
产出格式的完整定义在各角色 persona 里，这里只列交接要点：

### 1. devflow-analyst
六段产出：需求拆解（可验收条目）、受影响文件与模块（带路径）、风险与未知项、**落地范围全景**、**实现方案要点**、测试要点（引用引擎 testPoints）。

**第 4 段「落地范围全景」是本角色最关键的一项**，必须逐层回答并标 [本次必做] / [本次不做+原因] / [不涉及+依据]：
① 数据/存储 ② 接口/契约 ③ 全局配置（默认配置、常量表、feature flag、环境变量、白名单）
④ 初始化/装配（依赖注入、启动注册、路由表、插件清单）⑤ 界面/交互（入口、状态、文案、i18n、样式变量）⑥ 周边（迁移、文档、示例、监控字段）。
不适用的层也要写「不涉及」并给依据，不许整层跳过；新增功能时凡「功能真正可用所必需」的层一律 [本次必做]，不能因为需求原文没提到就排除。

**第 5 段「实现方案要点」回答「怎么改」**：关键数据结构/接口签名、状态流向、改动顺序、关键取舍与被放弃的替代方案、可复用的现有模式（指明参照哪个文件/函数）。要让开发不用再自己做设计决策；确实无法静态确定的写「留待开发决定」并说明原因。

外加一段 ≤800 字的交接块：结论一句话 + 全部受影响路径 + 本次必做的层清单 + 待决策项。把交接块原样带进下一阶段的 prompt，不要概括掉路径与必做项。待用户决策的问题在交接块里标「待用户决策」，由主控汇总后统一问，不要让角色直接问用户。
**若结论是「无需改代码」，就地停下**：回填分析卡；其余未派发的阶段先用 \`task_board_update\` 保留已有标签并追加「跳过：无需改动」，再用 \`task_board_manage({ action: 'move-done', taskId })\` 关闭，不写执行结果。先完成这些操作再结束根卡，避免宿主给未执行的卡补写成功记录；最终汇报明确列出跳过项。

### 2. devflow-developer 产出
改动的文件路径、改了什么、验证命令与结果、未做的部分及原因。
审核与返工都依赖这些路径，务必保留。

### 3. devflow-reviewer 产出（仅 P4）
**先做范围完整性核对**：对照上游「落地范围全景」逐层检查标 [本次必做] 的层是否都真的改了，缺哪层写成 [阻断]；[本次不做] 的项若排除理由不成立记为 [重要]。
然后每条问题一行 \`文件路径:行号 — [严重度] 问题 — 建议\`，最后给出"通过 / 需修改"。
"需修改"时，按上面的四段模板退回 developer。

### 4. devflow-tester 产出
测试结果：真实执行结果——通过/失败数量、失败原因、**对照上游测试要点说明覆盖了哪些、放弃了哪些及原因**、无法自动化项的手工复现步骤。
同时对照上游「落地范围全景」验收完整性：标 [本次必做] 的层若开发没改，测量该行为是否真的缺位并如实报失败；涉及全局配置/默认值/feature flag 时必测「该配置项缺失或取默认值时的行为」，涉及契约变更时补向后兼容用例。
P2/P3（子卡 prompt 带「轻量审核」段）时另含审核问题清单：每条一行 \`文件路径:行号 — [严重度] 问题 — 建议\`，最后给「通过 / 需修改」；P4 有独立 reviewer，不需要 tester 审核。
测试失败**或**审核「需修改」时都退回 developer，并说明是断言不符还是环境问题。

## 收尾

新协议阶段回填一律使用 devflow_result(record)，整体成功先 devflow_result(check)。结构化 verdict/review/decision 是判定依据，summary 只供人阅读。开发返工后所有验证都必须重新执行并记录最新开发轮次，不得拿旧的“通过”文字顶替。

**当前会话入口还必须回填根卡**：先确认所有实际阶段已回填，未执行阶段明确标记跳过并关闭，再用 task_board_manage({ action: 'record-external-outcome', taskId: '<rootTaskId>', result, initiatedBy: '<当前会话 ID>', summary }) 记录整体结论，释放防重复执行拦截。P4 必须审核与测试均通过；P2/P3 必须测试与轻量审核均通过；纯分析或无需改动按实际结论收尾。取消或无法继续时先停止子 agent，实际失败阶段及根卡记 failed 并说明原因，未派发阶段标记跳过并关闭。不要给执行中的其他 Agent 调用 settle，也不要把取消伪装为成功。看板入口的根卡由宿主结算，不额外回填根卡。

先看这次到底有没有改过代码：

- **改过代码**（子卡回填的 summary 里有具体文件路径）：调用 \`impact_analyze\` 汇总影响范围与测试点，按 devflow-review skill 的精简格式汇报，不要粘贴完整报告。
- **没改过代码**（纯分析、只读排查、只给结论）：直接汇总各阶段结论收尾即可，**不要**调用 \`impact_analyze\`。它只会把已经知道的文件清单再列一遍，并给出一张没有变更的测试点表。

P1 只分析流水线默认就属于第二种，它的产出是结论本身，不是影响面报告。
每一段都会真实计费，不要为了「走完流程」而补跑没建的阶段。
只有独立 devflow-commit 插件已启用且用户显式发送斜杠指令 \`/devflow-commit\` 发起提交后，才调用 \`devflow_commit\`。需要一次性授权及工具弹窗确认；不得代传确认。普通聊天提及“提交”、自然语言要求提交但没有该指令、引用或讨论指令，都不得自动调用、预演或弹出确认。`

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

/**
 * Register the five DevFlow role presets programmatically.
 *
 * They used to be five `dsh-ics-devflow/preset/*` Loader rows, but every
 * Loader row shows up as its own switch in the Settings plugin inventory, so
 * the bundle advertised nine switches for three user-facing capabilities. The
 * rows' only job was `ctx.agentPresets.register(config)` in their Service.init;
 * doing the same call here keeps the roster intact while the Settings page
 * only sees the three capability rows.
 *
 * `agentPresets` may not exist yet when this row loads, so the registration
 * rides on `ctx.inject` (same pattern as the board below) and stays out of the
 * way entirely when the scope cannot inject. `register()` rejects only on an
 * empty or duplicate id — a preset that fails to mount is reported as broken by
 * the registry itself — and each definition is caught individually so one bad
 * preset cannot tear down the other four.
 */
function registerPresets(ctx) {
  if (typeof ctx.inject !== 'function') return
  try {
    ctx.inject(['agentPresets'], scope => {
      scope.effect(async () => {
        const registry = scope.agentPresets
        const disposers = []
        for (const definition of PRESET_DEFINITIONS) {
          try {
            const dispose = await registry.register(definition)
            if (typeof dispose === 'function') disposers.push(dispose)
          } catch (error) {
            scope.logger?.warn?.(`[devflow] 预设 ${definition.id} 注册失败：${error?.message ?? error}`)
          }
        }
        return async () => {
          for (const dispose of disposers.reverse()) {
            try {
              await dispose()
            } catch {
              // unregister() is best-effort during teardown
            }
          }
        }
      }, 'devflow.presets')
    })
  } catch {
    // no injectable scope: presets stay unregistered rather than crashing the row
  }
}

/**
 * Mount the session-scoped delegation tool as part of this row.
 *
 * `devflow-delegation` was its own Loader row for the same reason the presets
 * were: one switch per row. Its `apply` is imported directly and injected with
 * the services it declares, which is exactly what its former row did — so the
 * dispatch tool still only becomes available once those services exist.
 *
 * Failure policy (lesson from the silent-dispatch outage): `applyDelegation`
 * is async, so a bare try/catch around `ctx.inject` never sees its rejection —
 * the mount "succeeded" while the tool never registered, and /devflow-team
 * degraded to `delegation-unavailable` with no trace. Any rejection is now
 * logged verbatim (the reason travels with the failure) and re-thrown inside
 * the injected scope so cordis records the row as errored instead of healthy.
 */
function mountDelegation(ctx) {
  if (typeof ctx.inject !== 'function') return
  try {
    ctx.inject(delegationInject, scope => applyDelegation(scope).catch(error => {
      scope.logger?.error?.(`devflow-delegation 挂载失败：${error?.stack ?? error}`)
      throw error
    }))
  } catch (error) {
    // no injectable scope / synchronous wiring failure: same visibility
    ctx.logger?.error?.(`devflow-delegation 注入失败：${error?.stack ?? error}`)
  }
}

/**
 * Adapt an asynchronous guard to the `tools/pre-execute` waterfall.
 *
 * `ctx.tools.guard()` is synchronous by contract: `ToolGuard` is declared as
 * `(execution) => string | ToolGuardDenial | undefined`, and `checkGuards()`
 * tests `denial !== undefined` then destructures `{ reason, info }` from it.
 * An `async` guard therefore never "returns undefined" — it returns a Promise,
 * which is always `!== undefined`, so EVERY tool call resolves to a denial whose
 * `reason` is `undefined`. That surfaced as
 * `Error: tool result must be losslessly JSON-serializable`, because the denial
 * payload carried `error: { message: undefined }` and `snapshotJsonValue`
 * rejects `undefined`. It broke every tool in the process, not just this
 * plugin's, which is why it has to be routed here instead.
 *
 * A decision that must await something belongs in this waterfall: return
 * `next()` to pass, or `{ kind: 'deny', reason }` with a plain string reason.
 * Fail-open on anything else (throw, non-string reason, malformed denial) so a
 * diagnostic guard can never take down tool dispatch again.
 *
 * @param guard - async or sync guard returning `string | { reason } | undefined`.
 * @returns waterfall listener for `tools/pre-execute`.
 */
export function asPreExecuteGuard(guard) {
  return async (exec, next) => {
    if (!exec || typeof exec !== 'object') return next()
    let denial
    try {
      denial = await guard(exec)
    } catch {
      return next()
    }
    if (denial === undefined || denial === null || denial === false) return next()
    const reason = typeof denial === 'string' ? denial : denial?.reason
    if (typeof reason !== 'string' || reason.length === 0) return next()
    // `info` ends up verbatim in the denial payload, which is snapshot-validated
    // as lossless JSON before it reaches the model. Only forward a plain object.
    const info = typeof denial === 'object' ? denial.info : undefined
    const plain = info !== null && typeof info === 'object'
      && (Object.getPrototypeOf(info) === Object.prototype || Object.getPrototypeOf(info) === null)
    return plain ? { kind: 'deny', reason, info } : { kind: 'deny', reason }
  }
}

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  if (!cfg.enabled) return

  // The three parts of the multi-agent capability — the team tools, the role
  // presets and the delegation tool — all mount from this one row so the
  // Settings page shows a single switch for them.
  registerPresets(ctx)
  mountDelegation(ctx)

  // Only the synchronous guard may use `ctx.tools.guard()`. The other two await
  // the board and the git fingerprint, so they belong in the waterfall — see
  // `asPreExecuteGuard` for what registering them as guards did to every tool.
  // `on` is optional-chained for symmetry with `tools.guard`: a real plugin
  // scope always has it, but minimal contexts (tests) may expose only `tools`.
  ctx.tools.guard?.(sessionOutcomeGuard)

  const getRoot = createRootResolver(ctx)
  const getBoard = boardResolver(ctx)
  // Board absence is a degraded mode, not a stop: coordination falls back to a
  // workspace-local ledger behind the same snapshot/apply face, so the entry
  // tool, the result tool and the pre-execute guards all see a service.
  const getBoardWithFallback = async exec => (await getBoard()) ?? createLocalBoardLedger(getRoot(exec))
  // Read-only web panel route (Part 1). The panel shares the exact board
  // resolver above — real board or local ledger — and never applies anything.
  // It binds lazily: webless profiles never mount a web server, so this stays
  // absent there instead of pending the plugin on a service it will not get.
  // A real task board is process-global; the local-ledger fallback is per
  // workspace root, so the panel asks per workspace path to union them all.
  installDevflowWebPanel(ctx, async workspacePath =>
    (await getBoard()) ?? createLocalBoardLedger(workspacePath ?? defaultWorkspaceRoot(ctx)))
  ctx.on?.('tools/pre-execute', asPreExecuteGuard(createStructuredOutcomeGuard({ getBoard: getBoardWithFallback, getRoot })))
  ctx.on?.('tools/pre-execute', asPreExecuteGuard(createCheckpointDelegationGuard(getBoardWithFallback)))
  const teamAuth = createCommandAuth('/devflow-team', (args, parsed) => ({
    ...args,
    requirement: parsed.requirement,
    rootTaskId: parsed.rootTaskId,
    pipeline: parsed.resume ? undefined : parsed.pipeline ?? args.pipeline,
    resume: parsed.resume === true,
  }), {
    // Slash tokens are one-shot, but a session that already owns an active
    // DevFlow collaboration may keep steering it (follow-up questions, plan
    // changes, rebuilds) without re-sending /devflow-team. The grant only
    // opens the gate: the tool itself still validates root/pipeline against
    // the board, so a passed-through call can never escalate or forge a root.
    sessionGrant: async (args, exec) => {
      const agent = exec?.agent
      if (currentSessionTeam(agent)) return true
      const sessionId = sessionIdOf(agent)
      if (!sessionId) return false
      const board = await getBoardWithFallback(exec)
      return Boolean(findSessionTeam(board, sessionId))
    },
  })

  // Both tool results go through `withLosslessResult` here rather than at every
  // `return` inside the factories: the Host snapshots the value the instant
  // `execute()` settles (before any post-execute seam), so this pre-register
  // wrapper is the only single point that covers every return path.
  ctx.tools.register(withLosslessResult(createTeamResultTool({ getBoard: getBoardWithFallback, getRoot })), { when: hideInRolePresets(ctx) })
  ctx.tools.register(withLosslessResult(teamAuth.protect(createTeamEntryTool({
    getBoard: getBoardWithFallback,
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
  }))), { when: hideInRolePresets(ctx) })

  const commands = ctx.get('commands')
  commands?.register?.({
    name: 'devflow-team',
    description: '显式发起或恢复多 Agent 协作：/devflow-team [P0-P4] <需求原文>；--resume <根卡 ID> 从检查点续跑。',
    input: { hint: '[P0-P4] <需求原文> | --resume <根卡 ID>' },
    handler: createTeamCommandHandler(teamAuth),
  })

  // PROMPT_TEXT as a per-assembly callback: AssembleContext carries the
  // assembling `agent` on every model step, so the section can hide itself from
  // the four role presets exactly like the tool gate does. Fail-open: an
  // undeterminable preset keeps the text.
  ctx.get('systemPrompt')?.section?.({
    name: 'devflow-team',
    order: 54,
    text: ({ agent } = {}) => (ROLE_PRESETS.has(presetOfAgent(ctx, agent) ?? '') ? '' : PROMPT_TEXT),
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
