import { createCommitTool, createImpactTool } from './src/tool.js'
import { createCommitCommandHandler, createReviewCommandHandler, createTeamCommandHandler } from './src/commands.js'
import { createTeamEntryTool } from './src/team.js'
import { createBoardEntryExtension } from './src/board-entry.js'
import { resolveConfig } from './src/config.js'
import { registerUnknownToolGuard } from './src/unknown-tool-guard.js'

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
  '只有用户明确要求"提交"时才调用 devflow_commit；缺少提交类型（feature/change/bugfix）或需求编号时先询问。',
  '提交前工具会弹出【是】【否】确认；若返回 needsConfirmation，用 ask_user_question 提供【是】【否】，用户选【是】后才带 confirmed:true 重新调用。',
  '用户发送 /devflow-review 时，先确认工作区确有未提交代码改动，再调用 impact_analyze 并按精简格式汇报；若无改动，直接说明没有可分析对象，不要硬跑。',
  '用户发送 /devflow_commit ... 时，按命令注入的提示先总结变更，再调用 devflow_commit；仍需用户确认【是】【否】。',
  'devflow_commit 返回冲突时，rebase 现场会保留；由你解决冲突（编辑 → git add → git rebase --continue），并把提交信息与处理状态如实告诉用户。',
  '多 agent 协作（devflow_team 建卡）只在用户显式发送 /devflow-team 指令时触发；不要因为用户给了需求就自动建卡。',
  '用户直接给需求而没发 /devflow-team 时，你在本会话直接完成；单文件小改更是如此。发现改动量很大需要协作时，可以问一句「要不要用 /devflow-team 走多 agent 协作」，由用户决定。',
  '用户发送 /devflow-team 时：先按 devflow-team skill 判档（指令可带 P0-P4 显式指定，省略时默认 P2 改+验），再调 devflow_team；P0 直做不建子卡。',
  'devflow_team 返回 started: true 后，本会话不要自己再派发子卡里的角色——根卡会话里会派发；只在用户追问时用 task_board_get 查看进度。',
  'devflow_team 返回 P0 直做（reason: direct）时，不建子卡也不要派发 subagent，直接在本会话完成需求。',
  'devflow_team 返回 ok: false 时，把 message 如实转述给用户，并给出手工替代方案（切换预设到 DevFlow 主控后由主控用 subagent 分派）。',
  '工具调用纪律：tools 清单里的 name 字段是唯一的工具名，逐字照抄，不要从目录文案或说明里拼词（没有名为 skillskill 或 skilltool 的工具）；加载 skill 用 skill 工具，name 参数传 skill 的名字（如 devflow-team）。',
].join('\n')

// Deliberately a skill, not a static global prompt section: the section above IS
// registered globally but its text resolves per assembly and returns '' inside
// the four role presets (see the registration site). What must stay a skill is
// the delegation handbook itself — only the `liangshen` orchestrator mounts the
// delegation tool, and its per-stage handoff contracts are long enough that
// loading them on demand beats paying them in every cold start.
const TEAM_SKILL_CONTENT = `# DevFlow 团队编排手册

## 触发条件：只有用户显式要求才走多 agent 协作

**用户直接给需求 ≠ 要建卡。** 多 agent 协作（\`devflow_team\` 建卡 + 多个冷启动会话）只在以下情况触发：

- 用户发送了 \`/devflow-team\` 指令（可以带 P0-P4 显式档位）；
- 用户明确说「用多 agent / 走团队协作 / 建卡」这类字眼。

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

如果已经判过低档、推进中发现要升级，直接再调一次 \`devflow_team\` 用更高档位补卡即可
（同一需求可以连续建卡，看板按 \`parentId\` 追加）。

## 三种入口

**A. /devflow-team 指令（用户显式发起，推荐，全程在看板上可见）**

用户发送 \`/devflow-team <需求原文>\`（或 \`/devflow-team P2 <需求原文>\` 显式指定档位）时，
先判档（指令带了档位就跳过判档），再调用 \`devflow_team({ requirement: '<需求原文>', pipeline: 'P2' })\`。它做四件事：

1. 在看板建一张根卡（标题取需求第一行，可用 \`title\` 覆盖）；
2. 按档位建对应数量的子卡（P1 = 1 张、P2 = 2 张、P3 = 3 张、P4 = 4 张），\`parentId\` 指向根卡，
   每张卡的 \`mode\` 就是该阶段的 agent preset；
3. 启动根卡——看板会强制用 \`liangshen\` 预设跑根卡，并把子卡列表写进本次执行的提示；
4. 根卡会话里由你（主控）读子卡、用 \`subagent\` 逐个派发。

\`pipeline\` 是必填的：漏传会直接报 \`missing-pipeline\`，不会替你默认成四段。
用户不需要先切换预设，也不需要自己建卡。除了 A 入口（用户显式指令）与 A2 入口（用户自己点 Run），
你没有第三个建卡理由：用户只给需求、没发指令时，本会话直接做完。

**A2. 看板一键展开（用户自己点 Run）**

用户也可以不看你的会话，直接在任务看板上建一张卡、打上 \`DevFlow\` 标签、点运行。
插件会拦下这次启动，按标签上的档位建出对应数量的角色子卡，再把根卡交回看板启动（看板因此强制 \`liangshen\`），
于是你作为主控被唤起时，子卡已经在等着你派发了。

档位用标签声明：只打 \`DevFlow\` 走默认的 \`P2\`（开发+测试，2 张）；再加 \`P1\`/\`P2\`/\`P3\`/\`P4\` 标签即选对应档；
打 \`P0\` 则不拦截，按普通卡直接跑。看板入口是在点 Run 那一刻触发的，**那时还没有任何模型思考**，
所以它无法替你判断档位——判断只能由用户用标签做，或由你在会话里用 \`devflow_team\` 做。

这条路径不需要你做什么，也不该由你触发：它是给用户自己的入口。
你被唤起后发现根卡已有子卡，就按下面的「派发顺序与回填」正常推进。
若你看到根卡带着 \`DevFlow\` 标签但**没有**子卡，说明展开没生效——直接用 \`devflow_team\` 补齐，不要手动一张张建。

**B. 手工分派（临时的、单次的）**

已经有上下文、只想跑一个角色时，直接 \`subagent\`：

\`\`\`
subagent(
  agent_preset: 'devflow-analyst',
  description: '分析登录改造影响面',
  prompt: '<自包含的任务说明>'
)
\`\`\`

一次调用立即返回 \`started subagent <name>\`，子 agent 在后台跑，完成时通知你。不要重复提交同一任务。
这条路径不上看板，用户看不到阶段进度。

单文件小修不要建卡，你自己直接做。

## 角色与工具边界

| preset id | 角色 | 能做什么 | 不能做什么 |
|---|---|---|---|
| \`liangshen\` | 主控（你自己，看板强制使用的预设 id） | 读写、执行命令、分派、impact_analyze、devflow_team、devflow_commit | —— |
| \`devflow-analyst\` | 需求分析 | 读文件、搜索（不向用户提问：待决策项写进交接块，由主控汇总后统一问） | 写文件、执行命令 |
| \`devflow-developer\` | 代码开发 | 读写、执行命令、跑构建 | 分派子 agent、提交 git |
| \`devflow-reviewer\` | 代码审核（仅 P4） | 读文件、搜索 | 写文件、执行命令 |
| \`devflow-tester\` | 代码测试（P2/P3 子卡带轻量审核段） | 读文件、执行命令跑测试 | 写文件、改源码 |

边界由 preset 挂载的工具决定，不是沙箱。不要指望子 agent 有别的能力。
\`devflow_team\` 与 \`devflow_commit\` 在四个角色里都被隐藏，防止子 agent 再起一套卡树或绕过确认提交。

## 之后：派发与回填见 devflow-team-dispatch skill

判档完成后调用 \`devflow_team\`，它建卡并启动根卡。根卡会话里的派发顺序、结论传递、
record-external-outcome 回填、返工模板与收尾口径见 \`devflow-team-dispatch\` skill（需要时加载）；
各角色期望的产出格式写在角色自己的 persona 里，派发时不要抹掉子卡上的预算。

若分析结论是「无需改代码」，就地停下：回填分析卡后收尾，不要继续建或派发开发/测试阶段。
`

// The dispatch half of the old team manual (batch 3, B9): the root-card session
// needs the ordering/back-fill/rework rules, while the chat entry only needs
// scope judging. Two smaller skills load faster than one 7k monolith, and the
// chat entry no longer pays for rules it never uses.
const TEAM_DISPATCH_CONTENT = `# DevFlow 派发手册（根卡主控用）

按依赖顺序推进：需求分析 → 代码开发 → 验证。P4 的验证段是审核 ∥ 测试（并行派发）；P2/P3 的验证段只有测试。

- **进度实时播报**：每个阶段派发前用一句话告知用户（例如「正在派发开发阶段 →」），子 agent 完成后立刻播报该阶段结论要点。用户要随时知道推进到哪一步，不能全程静默直到收尾。
- **prompt 必须自包含**：子卡上只有角色使命与预算，**需求原文不在子卡上**——派发时把三样一起拼进子 agent 的 prompt：需求原文 + 上一阶段的结论 + 子卡上的契约。缺结论的派发等于让下一段从零重摸，冷启动重读文件是这套流程里最贵的固定开销。确实没有上游结论时才允许省略，并写明「无上游结论」。子卡 prompt 已带建卡时的 \`notes\`，拼接的结论与它重复时只保留最新一份。
- **独立审核只存在于 P4**：P2/P3 没有审核卡——tester 顺带做轻量 diff 审核（≤3 步：读一次 diff 与选测试并行、对直接调用方 grep 各 1-2 次、1 条 [阻断] 即停），产出含「测试结果 + 审核问题清单」。不要在 P2/P3 里额外派发 reviewer。
- **审核与测试并行**（仅 P4）：reviewer 与 tester 都不改源码、互不依赖，拿到开发结论后**同时派发**。并行只约束**派发**：先到的先回填并播报，不等另一段。
- **边推进边回填**：每段结束先回填该段结论再派发下一段，不要攒到最后。
- **返工最多 1 轮，且优先续聊原会话**：退回门禁按档位取——P2/P3 看 tester 的两段产出（测试失败**或**审核「需修改」都退回 developer），P4 看独立 reviewer 的结论。退回时**优先用 send_message 续聊原来那个 developer 子 agent**——它带着首轮的完整上下文，省一次冷启动；仅当原会话不可续（超长、已结束且无法投递）才新开 subagent。返工 prompt 按四段写：
  1. 需求原文（原样）；
  2. 首轮改动的文件清单与验证结果；
  3. 退回问题清单原文（一条不删）；
  4. 只改清单内文件，除非问题明确指向别处。
  第 2 轮仍不通过就停下向用户汇报，不要继续循环——每轮返工都是两个全新的冷启动会话。
- **失控止损**：每个阶段步数超预算 1.5 倍且仍无结论产出时，才允许用 tool-subagent-control 的 interrupt 中断该子 agent（开发 20 步预算 → 30 步仍无改动清单才可打断）；提前打断会把正常推进的会话白付掉。中断后按四段模板续聊或新开会话补位。

每张子卡都要回填结论，否则看板上它会一直停在运行中：

\`\`\`
task_board_manage({
  action: 'record-external-outcome',
  taskId: '<子卡 id>',
  result: 'succeeded' | 'failed',
  initiatedBy: 'liangshen',
  summary: '<该阶段的结论要点，1000 字以内>'
})
\`\`\`

**回填要在根卡这次执行结束之前做完。** 根卡一结束，看板会把根卡的判定自动写进还没结论的子卡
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
**若结论是「无需改代码」，就地停下**：把分析卡回填成功后就收尾，不要继续建或派发开发/测试阶段。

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

先看这次到底有没有改过代码：

- **改过代码**（子卡回填的 summary 里有具体文件路径）：调用 \`impact_analyze\` 汇总影响范围与测试点，按 devflow-review skill 的精简格式汇报，不要粘贴完整报告。
- **没改过代码**（纯分析、只读排查、只给结论）：直接汇总各阶段结论收尾即可，**不要**调用 \`impact_analyze\`。它只会把已经知道的文件清单再列一遍，并给出一张没有变更的测试点表。

P1 只分析流水线默认就属于第二种，它的产出是结论本身，不是影响面报告。
每一段都会真实计费，不要为了「走完流程」而补跑没建的阶段。
用户明确要求提交时，才调用 \`devflow_commit\`（需要 type 与需求编号，并让用户确认【是】【否】）。`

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

## 斜杠命令

用户可能发送：

- \`/devflow_commit 需求开发BASE3.2.1\`
- \`/devflow_commit 需求变更 BASE3.1.1\`
- \`/devflow_commit feature BASE3.2.1\`
- \`/devflow_commit feature BASE3.2.1 摘要\`
- \`/devflow-review\`：分析当前变更的影响范围与测试点。

插件会把"总结变更 + 调用 devflow_commit"的提示注入当前会话。按提示执行：先读当前变更总结要点，再调用工具；仍然必须让用户确认【是】【否】。

## 提交

用户明确要求提交时，调用 devflow_commit：

- 必须提供 type：feature（需求开发）/ change（需求修改）/ bugfix（缺陷修复）与需求编号 id；
- 省略 summary 时工具会自动总结改动；
- 提交信息格式：\`<type>#<id> <summary>\`；
- 工具会先弹出【是】【否】确认，只有选【是】才提交；
- 若返回 needsConfirmation，用 ask_user_question 提供【是】【否】，选【是】后带 confirmed:true 重试；
- 默认先 fetch，本地提交后 pull --rebase；可选 push；
- 发生冲突时工具保留 rebase 现场并返回冲突文件；由你解决冲突（编辑 → git add → git rebase --continue），不要直接 abort，除非用户要求；
- 提交信息会在返回的 \`commit.message\` 与文本中给出，汇报时要原样告诉用户；
- 不确定时先用 dryRun=true 预览提交信息。`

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
function hideInRolePresets(ctx) {
  return ({ agent }) => {
    const preset = presetOfAgent(ctx, agent)
    return preset === undefined || !ROLE_PRESETS.has(preset)
  }
}

/**
 * Mount the board one-click entry.
 *
 * The board may load after DevFlow, and a profile may not have the board at all,
 * so this waits for the service instead of failing the plugin: `ctx.inject`
 * fires once `taskBoard` appears, and its disposer releases the extension if the
 * plugin unloads. A deployment without a board simply never runs this.
 *
 * @param ctx - plugin context.
 */
function registerBoardEntry(ctx) {
  if (typeof ctx.inject !== 'function') return
  try {
    ctx.inject(['taskBoard'], scope => {
      const board = scope?.taskBoard ?? scope?.get?.('taskBoard')
      if (!board || typeof board.registerExtension !== 'function') return
      const extension = createBoardEntryExtension({
        getBoard: () => board,
        log: message => console.warn(message),
      })
      try {
        return board.registerExtension(extension)
      } catch (error) {
        console.warn(`[DevFlow] 看板一键入口未注册：${error?.message ?? error}`)
      }
    })
  } catch (error) {
    console.warn(`[DevFlow] 看板一键入口未注册：${error?.message ?? error}`)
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
  const read = () => {
    try {
      const service = ctx.get?.('taskBoard')
      if (service && typeof service.apply === 'function') return service
    } catch {
      // treat an unresolved service as absent
    }
    return undefined
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['taskBoard'], scope => {
        const service = scope?.taskBoard ?? scope?.get?.('taskBoard')
        if (service && typeof service.apply === 'function') captured = service
      })
    } catch {
      // no injectable scope: fall back to ctx.get at call time
    }
  }
  return () => captured ?? read()
}

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  if (!cfg.enabled) return

  // Unknown-tool guard (batch 6): deny an unresolvable tool_call name in
  // `tools/pre-execute` with corrective feedback instead of letting it die at
  // dispatch as a bare `Error: unknown tool "..."`. Fail-open by construction.
  registerUnknownToolGuard(ctx)

  const getRoot = exec => {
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

  ctx.tools.register(createImpactTool({ config: cfg, getRoot }))
  const userQuestions = ctx.get('userQuestions')
  const askUser = userQuestions?.ask ? request => userQuestions.ask(request) : undefined
  ctx.tools.register(createCommitTool({ config: cfg, getRoot, askUser }), { when: hideInRolePresets(ctx) })
  ctx.tools.register(createTeamEntryTool({
    getBoard: boardResolver(ctx),
    getPresets: () => {
      try {
        return ctx.get('agentPresets')
      } catch {
        return undefined
      }
    },
  }), { when: hideInRolePresets(ctx) })

  registerBoardEntry(ctx)

  const commands = ctx.get('commands')
  commands?.register?.({
    name: 'devflow-team',
    description: '显式发起多 agent 协作：判档、建卡、按流水线分派角色。/devflow-team [P0-P4] <需求原文>',
    input: { hint: '[P0-P4] <需求原文>' },
    handler: createTeamCommandHandler(),
  })
  commands?.register?.({
    name: 'devflow-review',
    description: '分析当前变更的影响范围与测试点：/devflow-review',
    input: { hint: '[文件或说明]' },
    handler: createReviewCommandHandler(),
  })
  commands?.register?.({
    name: 'devflow_commit',
    description: '总结当前变更并提交：/devflow_commit 需求开发BASE3.2.1、/devflow_commit 需求变更 BASE3.1.1 或 /devflow_commit feature BASE3.2.1',
    input: { hint: '需求开发BASE3.2.1 | 需求变更 BASE3.1.1 | feature BASE3.2.1 [摘要]' },
    handler: createCommitCommandHandler(),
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
    description: 'DevFlow 团队判档手册：判断一条需求该走哪一档（P0 直做/P1 只分析/P2 改+验/P3 标准/P4 全量），三种入口与各角色工具边界。',
    whenToUse: '只在用户显式发起多 agent 协作时（发送 /devflow-team 指令，或明确说要用多 agent/建卡）判档使用。判档建卡后的派发、回填与返工口径见 devflow-team-dispatch skill。用户只是给了需求而没显式发起时不要加载，直接在本会话完成需求。',
    content: TEAM_SKILL_CONTENT,
    source: 'runtime',
    invocation: { modelInvocable: true, userInvocable: true },
  })

  ctx.get('skills')?.register?.({
    name: 'devflow-team-dispatch',
    description: 'DevFlow 派发手册（根卡主控用）：派发顺序、结论传递、record-external-outcome 回填、settle 兜底、返工四段模板与收尾口径。',
    whenToUse: '在根卡会话里按流水线用 subagent 派发角色、回填子卡结论或处理返工时加载；判档与建卡见 devflow-team skill。',
    content: TEAM_DISPATCH_CONTENT,
    source: 'runtime',
    invocation: { modelInvocable: true, userInvocable: true },
  })
}
