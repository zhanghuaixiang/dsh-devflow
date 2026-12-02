# DevFlow 多 agent 协作 — 优化总览报告

> 分析方式：4 个只读 subagent 分角色深入分析（主控 / analyst / developer / tester+reviewer），
> 全部发现带 `文件:行号` 依据，未确认项单独标注。
> 统一原则：**各角色优化项之间不冲突；每项优化都服务于「交互高效、响应快」**——
> 即减少冷启动会话数、减少每次会话的固定输入、让每次 tool 往返买到更多信息、给失控路径可止损手段。

---

## 1. 跨角色共性问题（G 系列）

这些不是单个角色的问题，而是链路级模式，修一处惠及全链：

| # | 共性问题 | 涉及角色 | 本质 |
|---|---|---|---|
| G1 | **impact_analyze 引擎接线缺失**：工具对所有 preset 可见（index.js:435 无 `when` 门禁；index.js:322-323 注释明说 analyst/tester 合法需要它），但 analyst 与 tester 的 persona/卡 prompt **零提及引擎**，都靠 grep+读文件手工做引擎已算好的事（反向依赖 / mustRun / testPoints） | analyst、tester | 能力就位、提示未接线 |
| G2 | **同一份指令三处全文维护**：persona（cordis.patch.yml）/ rootPrompt（team.js）/ skill（index.js）各存一份，无引用关系。已出现轻微漂移（persona:184「带路径」vs team.js:28「带仓库相对路径」） | 全部 | 改一处漏两处 = 行为漂移 |
| G3 | **预算全是软约束且无止损**：步数预算只是文案；analyst 实测 12 步预算花了 34 步 / 126 万缓存读（team.js:23-25）；主控挂了 tool-subagent-control 但 `interrupt: false`（cordis.patch.yml:135），失控时掐不断 | 全部 | 只能等它自己跑完 |
| G4 | **需求原文全文写进每张子卡**（team.js:719），主控 `task_board_get` 逐张读回再付一遍——P4 = 需求原文 ×4 张卡 ×2 份（读卡 + 派发），长需求场景 ~8k token/次纯重复 | 主控 + 全部子角色 | 读卡即重复付费 |
| G5 | **文案与事实/彼此不一致**：rootPrompt 第 5 步「边推进边回填」vs 第 7 步「全部结束后回填」（team.js:282/288）；developer persona「跑构建、lint 或单测」vs budget「跑一次」（cordis.patch.yml:245 vs team.js:38）；tester bounds「不写文件」与它有 shell 的事实不符（team.js:71，README:247 自认设计取舍）；「结论原样拼进」与回填 summary ≤1000 字冲突 | 主控、developer、tester | 模型读到矛盾指令时行为不可预测 |
| G6 | **全局注入与共享笔误**：PROMPT_TEXT 作为全局 systemPrompt section 注入**所有** preset（index.js:472-476），只读角色为不相关的主控规则付 ~1-2k token；index.js:39 双逗号数组空洞（三个 subagent 独立发现） | 全部 | 每个冷启动都重复付费 |
| G7 | **测试防线缺口**：cordis.patch.yml 的 preset 工具挂载**零测试覆盖**；presets.test.js:35 在 js-yaml 不可解析时整组静默 skip（只读边界守护消失）；无「persona 与卡 prompt 契约一致」的结构断言 | 全部 | 回归只能靠人眼看 diff |

---

## 2. 统一实施路线图

> **实施状态**：批次 0 ✅、批次 1 ✅、批次 2 ✅、批次 3 ✅、批次 4 ✅、批次 5 ✅（2026-12-01，164 pass / 0 fail）、批次 6 ✅（2026-12-02，172 pass / 0 fail，unknown tool 纠错护栏）、批次 7 ✅（2026-12-02，173 pass / 0 fail，双写名改写根治 skillskill 循环）、批次 8 ✅（2026-12-02，173 pass / 0 fail，developer tool-todo required 配置修复）已完成，明细见 [PROGRESS.md](PROGRESS.md) 第 11 节。

按「先零风险微修 → 再接线 → 再瘦身 → 再结构重构 → 最后可靠性加固」排序。
**每批内部与批间均无依赖冲突**（冲突协调点见第 3 节）。

### 批次 0 · 零风险微修（一行级文案/配置，立即收益）✅ 已完成

| 改动 | 位置 | 收益 |
|---|---|---|
| 修 `,,` 双逗号数组空洞 | index.js:39 | 消除系统提示多余空行 |
| rootPrompt 第 7 步补 **settle 兜底**：「回填被拒或子卡停在 running 时，先 `task_board_manage({action:'settle'})` 再回填」 | team.js:288 | 堵住最贵的静默失败：根卡一结束、父卡判定覆盖子卡 |
| rootPrompt 第 7 步措辞改为「收尾时确认每张子卡都有结论，漏的补上」，消除与第 5 步的矛盾 | team.js:288 | 主控不再读出两种相反的回填节奏 |
| P4 并行文案补「两个完成通知先后到达时，**先到的先回填并播报**，不等另一段」 | team.js:280 | 主控不再攒齐两份再回填 |
| 删 reviewer 的 readImage 挂载（无 shell 截不了图，审代码读图无场景） | cordis.patch.yml:335 | 每个 reviewer 冷启动省一份 schema |
| tester bounds 措辞对齐事实：「不直接改源码与仓库文件（临时文件走 shell 临时目录）」 | team.js:71 | 消除表演性防线造成的认知误导 |
| `teamRootPrompt` 导出的 roles 缺省从 pipeline 推导（防 P2+四角色错配 prompt） | team.js:241/678 | 消除未来调用方的误用面 |
| testpoints 的 `buildValidatedTestPoints` 裁剪/清空分支补直接测试 | testpoints.js:431-437 | 回归防线 |

### 批次 1 · 引擎接线（G1，analyst 与 tester 同一修复模式，两行文案 ×2）✅ 已完成

| 改动 | 位置 | 收益 |
|---|---|---|
| analyst 预算行改为：候选文件已知时先 `impact_analyze({targets:[...]})` 拿反向依赖与测试召回，再抽读 2-3 个 inferred 边核实；引擎不可用/结果为空时回退 grep/glob | team.js:25 | analyst 12 步 → 5-6 步；直击 34 步事故根因（探索无锚点） |
| analyst persona 补同义指令 | cordis.patch.yml:183 | 同上，系统提示与卡 prompt 权重一致 |
| tester persona 加：「先调 impact_analyze（读 Git 工作区变更）拿 impact.mustRun 与 testPoints 作候选；引擎是静态召回，断言是否真能失败以实际执行为准」 | cordis.patch.yml:378 附近 | tester 省 2-4 步「选测试」；引擎管选测试与用例初稿，tester 管执行与判定 |
| tester budget 同步补半句 | team.js:63 | 同上 |
| tool 描述补 targets 例外：「以 `targets` 做开工前前瞻影响面分析不受此限」 | src/tool.js:139 | 现有描述会吓退想用 targets 前瞻的 analyst（自相矛盾） |
| 补断言测试：analyst/tester 卡 prompt 提及 impact_analyze | test\team.test.js | 防退化 |

### 批次 2 · 角色瘦身与预算形态（每个冷启动稳定省钱）✅ 已完成

| 改动 | 位置 | 收益 |
|---|---|---|
| developer 删 tool-web（查文档由主控 fetch 后拼进 prompt，结论传递机制现成） | cordis.patch.yml:273-277 | 每会话省 ~0.5-1k schema token + 消除注意力岔路 |
| developer 删 present（产出是文本汇报给主控；删掉越权出口） | cordis.patch.yml:278-279 | 同上 |
| developer todo 去 `allowParallelInProgress`（与「跑一次检查就收尾」冲突） | cordis.patch.yml:269-272 | 行为一致性 |
| developer 验证分工统一：「developer 冒烟（≤2 条命令）/ tester 完整」——persona 与 budget 两处同步 | cordis.patch.yml:245 + team.js:38 | 消除矛盾文案；tester 阶段恢复增量价值 |
| developer 预算阶段化：「读 ≤5（可并行）、改 ≤8、冒烟 ≤3；任一阶段用超即停并说明」 | team.js:38 | 计划型约束遵守率高于裸数字（analyst 34 步教训） |
| analyst/tester 预算同步改计划型（批次 1 改写预算行时一并做） | team.js:25/63 | 同上 |
| reviewer 挂载 YAML 断言测试（不挂 web/present/readImage、compaction 存在、pruner threshold 正确） | 新增 test | preset 挂载从零覆盖到有防线 |
| presets 测试补不依赖 js-yaml 的文本断言（对 patchText 正则），消除静默 skip | test\presets.test.js:35 | 只读边界守护不再随依赖缺失消失 |

### 批次 3 · 流程结构重构（收益最大，需配测试）✅ 已完成

| 改动 | 位置 | 收益 |
|---|---|---|
| **rootPrompt 规则单一来源化**（G2，先落地）：rootPrompt 只留需求原文 + notes + 子卡清单（附每卡 mission）+ 档位差异点；播报/拼结论/回填/settle 兜底/收尾 impact_analyze/返工上限全部迁入 liangshen persona（迁移而非删除， settle 兜底完整保留） | team.js rootPrompt + cordis.patch.yml:73-90 | 每根卡省 ~0.8-1.2k prompt token；消除三处漂移面 |
| **子卡 prompt 精简**（G4）：需求原文不入子卡（rootPrompt 显式写「需求原文与上游结论由你在 dispatch prompt 里带入」）；outputs/bounds 移交 persona，subtaskPrompt 只带使命+预算 | team.js subtaskPrompt/createTeamSubtasks | 主控读卡不再重复付需求原文（长需求省 ~4-5k/次）；派发 prompt 更短 |
| **暖会话返工**：persona/派发手册改为「优先 send_message 续聊原 developer 发返工指令；仅当原会话不可续才新开 subagent」 | cordis.patch.yml 分派规则 + index.js 派发手册 | **全链路最大单项节省**：返工省一个完整冷启动会话（估百万级缓存读） |
| 返工 prompt 四段模板：①需求原文 ②首轮改动清单与验证结果 ③退回问题清单原文 ④「只改清单内文件，除非问题指向别处」 | cordis.patch.yml 分派规则 + index.js 派发手册 | 第二 developer 不必从零摸，不会把改对的地方再改一遍 |
| P4 下 tester 跳过轻量审核（subtaskPrompt 感知 pipeline：`rolesForPipeline(pipeline)` 有 reviewer 时才不追加 lightReview 段） | team.js lightReview + subtaskPrompt | P4 的 15 步全给测试；消除门禁不读、可能与并行 reviewer 打架的冗余产出 |
| P2/P3 tester 审核段降级：「轻量审核 ≤3 步：diff 一次两用 + 直接调用方 grep 各 1-2 次；1 条 [阻断] 即停」 | team.js lightReview + tester persona | 不加总预算堵住「审核形同虚设」（对比：拆预算到 17 步=变相加回 reviewer 成本，否决） |
| analyst 产出契约收口：四段中「验收标准」改名「测试要点」并引用引擎 testPoints；产出自带 **≤800 字交接块**（结论+全部路径+待决策项） | cordis.patch.yml analyst persona + index.js 判档手册角色表/派发手册交接契约 | 交接块与 summary 1000 字对齐；中断恢复不再拿到截断版；下游两次冷启动少付长文本 |
| tester 产出消费项：「上游测试要点与引擎 testPoints 有出入时以实际执行为准，并说明覆盖了哪些、放弃了哪些及原因」 | tester persona + 派发手册 §4 | 让上游产出真正被消费而非悬空 |
| skill 拆分（B9）：`devflow-team` 只留判档手册（触发条件/判档表/判定三步/三种入口/角色边界），新增 `devflow-team-dispatch` 派发手册（派发顺序/结论传递/回填/返工四段/收尾）；角色契约住 persona，根卡不再强制加载 skill | index.js TEAM_SKILL_CONTENT + TEAM_DISPATCH_CONTENT | 单次根卡执行省 ~3-4k token（主控最大可选读取）；chat 入口不再为用不到的派发规则付费 |
| 看板入口补 notes 通道（B10）：卡片描述里 `--- DevFlow notes ---` 标记后为上游结论，board-entry 解析后传 createTeamSubtasks 的 notes | board-entry.js splitNotes | 看板建卡也能享受「notes 省一个 analyst 冷启动」 |
| 删 analyst 的 tool-ask-user 挂载（B11）；persona 改为「待决策问题写进交接块标『待用户决策』，主控汇总后统一问」；判档手册角色表同步 | cordis.patch.yml analyst 插件行 + persona + index.js:153 | 消除 subagent 提问无回流保证的潜在死锁；省一份 schema |
| 测试同步：子卡不带需求原文/产出清单断言、lightReview 按档位断言（P2/P3 有 P4 无）、notes 通道两条、persona 批次 3 契约（交接块/不提问/≤3 步/四段模板/settle）、skill 注册清单含 devflow-team-dispatch | team/board-entry/presets/commit-command.test.js | 批次 3 全部改动有回归防线 |

### 批次 4 · 可靠性加固（防脏数据与竞态，是批次 3 精简的安全前提）✅ 已完成（2026-12-01，162 pass / 0 fail）

| 改动 | 实际落地 | 状态 |
|---|---|---|
| 建卡幂等：createTeamSubtasks 新增 existingTasks 参数，按角色标签（trimTo(role.label, 32)）匹配已有子卡，命中复用（tasks 项带 reused: true）；board-entry 展开前按根卡 id 过滤 host.tasks.list() 传入；失败 message 加幂等续建指引 | team.js createTeamSubtasks + board-entry.js raiseAndRestart | ✅ |
| 失败时根卡 setStatus('failed')：markRootFailed（best-effort update patch）接入 board-refused 与 run-refused 两条路径 | team.js execute | ✅ |
| board-entry `raising: true` 中间标记：gate 内同步读写，第二次 Run 见标记直接放行；每条退出路径 clearRaising；部分失败清理本次新建卡（reused 卡保留）、根卡标 failed | board-entry.js RAISING_MARK | ✅ |
| 启动探针：建卡后对比新建卡与 host.tasks.list()，全部消失 → 显式 say 原因、禁用拦截器（probeFailed 旗标）、根卡标 failed、清理新建卡；探针失败时 board 未定义的 bug 一并修复（提升到 try 外） | board-entry.js probe + onProbeFailure | ✅ |
| 主控 `interrupt: false → true` + liangshen persona「超预算 1.5 倍仍无结论产出才可中断」+ 派发手册失控止损同步 | cordis.patch.yml subagent-control + persona + index.js 派发手册 | ✅ |
| developer persona git 白名单：允许 status/diff/log/add <文件>/构建测试 lint；禁止 commit/push/checkout/restore/reset/clean 与改 .git，版本回退上报主控 | cordis.patch.yml developer persona | ✅ |
| 「轮次：N」写进回填 summary 约定字段（N=该阶段开发轮次）+ 回填开发卡前 git status 核对（对不上按 failed 回填并写明差异）——按 B7 单一来源住 persona 与派发手册，rootPrompt 不重复 | cordis.patch.yml liangshen persona + index.js 派发手册 | ✅ |
| 补测试：建卡幂等两条、失败消息幂等指引、根卡落 failed（fakeBoard 支持 update patch）、raising 竞态两条、部分失败清理、启动探针禁用（fakeBoard 支持 delete）、persona 批次 4 契约（1.5×/轮次/git status/白名单禁令清单）、派发手册约定 | test\team.test.js / board-entry.test.js / presets.test.js / commit-command.test.js | ✅ |

**设计确认**：devflow_team 每次调用建新根卡，无跨调用根卡查找——幂等复用只作用于同一根卡的续建（board-entry 路径重入按根卡 id 过滤传入）；跨调用重试的语义是「新根卡 + 幂等建卡」，测试已按此重构而非假设跨调用复用。

### 批次 5 · 开放项验证与 PROMPT_TEXT 收敛 ✅ 已完成（2026-12-01，164 pass / 0 fail）

不新增功能，对 §5 开放项逐条对安装介质源码查证并落地：两项实施、两项确认无需动作、两项到查证边界按契约+防御性记录、两项此前批次已消解。逐条状态见 §5 清单标注，完整结论见 [PROGRESS.md](PROGRESS.md) §11 批次 5。

| 改动 | 实际落地 | 状态 |
|---|---|---|
| PROMPT_TEXT 收敛：`AssembleContext.agent`（dsh-agent declare-module 注入，assemble 必带）→ section.text 改按 preset 回调，四个角色预设返回空文本；判别抽 `presetOfAgent` 单一来源（与工具门控共用，fail-open：查不到预设保留全文） | index.js section 注册处 | ✅ |
| `applyPatch:false` 动机注释：whole-patch admission 但 commit 后不回滚（官方 README），write+edit 已覆盖写场景；四处补齐 | cordis.patch.yml 主控/analyst/developer/tester 四处 | ✅ |
| 新增 2 条测试：section 收敛合同（角色空文本/liangshen 与 standard 与 null 保留全文/text 必为函数）+ fail-open（agentPresets 缺失、agent undefined） | test\commit-command.test.js | ✅ |
| §5-1（无硬步数上限，保持 prompt 预算）、§5-5（tester 缺 tool-jobs 的超时收输出风险确认，暂不扩工具面） | 结论记录 | ✅ 记录 |
| §5-3（record-external-outcome Host 侧不可查证→防御性短 summary）、§5-6（board-entry 不传 initiator 的不对称，Host 侧不可查证→记录不改） | 结论记录 | ✅ 记录 |

### 批次 6 · unknown tool 纠错护栏 ✅ 已完成（2026-12-02，172 pass / 0 fail）

修复用户报告的 `Error: unknown tool "skillskill"`：模型把 skill 目录文案里的专名拼进了 tool_call 名字，Host 管线对未注册名字直到 dispatch 才抛裸错误（无纠正线索）。根因链路与修复明细见 [PROGRESS.md](PROGRESS.md) §11 批次 6。

| 改动 | 位置 | 状态 |
|---|---|---|
| pre-execute 纠错护栏：unknown 名字（`executable`+`get` 双查均空）deny 并返回纠正反馈（名字纪律 + skill 专属语法 + ≤3 个可见清单内的 did-you-mean）；fail-open 全覆盖 | src\unknown-tool-guard.js（新）+ index.js apply() 接线 | ✅ |
| PROMPT_TEXT 工具调用纪律一行（name 逐字照抄、无 skillskill/skilltool、skill 工具正确语法） | index.js PROMPT_TEXT | ✅ |
| 新增 8 条测试：normalize/editDistance/建议排序与截断/skill 文案/放行拦截/可见清单不越权/四路 fail-open/无 ctx.on 跳过 | test\unknown-tool-guard.test.js（新） | ✅ |

### 批次 7 · 双写名改写修复（skillskill 循环根治）✅ 已完成（2026-12-02，173 pass / 0 fail）

批次 6 部署后验证发现纠正反馈**送达但无效**：失败会话日志逐帧解码证实 4 行纠正文案每次都完整送达，模型（gpt-6.1-sol via trae，双写来自上游输出、本地桥已排除）仍机械双写所有工具名——模型自认为调的就是正确名字，反馈永远无效。方案演进：别名注册（step toolSet 步首快照拦截中途注册，且污染工具清单）→ **就地改写**：pre-execute 里把匹配 `^(x)\1$` 且基础名可解析的双写名 `exec.name` 改回基础名（dispatch 期重新解析 pipeline.ts:277、exec 冻结前可变），拼错的调用直接成功；基础名不可见则维持批次 6 deny 反馈。明细见 [PROGRESS.md](PROGRESS.md) §11 批次 7。

| 改动 | 位置 | 状态 |
|---|---|---|
| `rewriteDoubledName`：双写模式匹配 + 基础名 `executable()`/`get()`（含 scope/toolSet）可解析才就地改写并放行 | src\unknown-tool-guard.js | ✅ |
| 测试更新为 10 条：双写改写断言（exec.name 落地基础名）/基础名不可见维持 deny 且不改写/半双写名仍 did-you-mean | test\unknown-tool-guard.test.js | ✅ |

### 批次 8 · developer 预设 tool-todo required 配置修复 ✅ 已完成（2026-12-02，173 pass / 0 fail）

修复子 agent 启动即失败的运行时配置错误：`tool-todo` 缺少必填项 `allowParallelInProgress`。批次 3 的 developer 瘦身把该条目改成了裸挂载，但此配置在 dsh-tool-todo 里是 `z.boolean().required()`（无 default），省略即插件加载失败，P2 根卡的开发/测试子卡全部被阻断。修复为显式 `config: { allowParallelInProgress: false }`（批次 3 的本意即线性推进）；同时把「不是 true」的弱断言收紧为「必须显式 false」，防 required 键被删的回归。全量核对过 patch 里其他裸挂载工具（pwsh/bash/fs/jobs/skill/ask-user 均有 default，fs-search 的 required 字段全部挂载点都显式配置），tool-todo 是唯一踩雷点。明细见 [PROGRESS.md](PROGRESS.md) §11 批次 8。

| 改动 | 位置 | 状态 |
|---|---|---|
| developer 预设 tool-todo 补显式 `allowParallelInProgress: false` | cordis.patch.yml | ✅ |
| 断言收紧 notEqual(true) → equal(false) | test\presets.test.js | ✅ |

---

## 3. 冲突协调点（本次汇总专门校验过，逐条给出解法）

| 潜在冲突 | 解法 |
|---|---|
| **P4 tester 去审核项** vs **tester persona 补合并审核契约**（主控轮 A2 发现 tester persona 完全没提审核契约） | persona 用**条件措辞**：「P2/P3 时产出含测试结果+轻量审核两段；P4 有独立 reviewer 时不需要你审核」；卡 prompt 由 subtaskPrompt 感知 pipeline。两处同时落地即无矛盾 |
| **rootPrompt 单一来源化**（批次 3）会砍掉通用规则，而 **settle 兜底**（批次 0）刚写进 rootPrompt | 顺序保证：批次 0 先落文案堵住静默失败；批次 3 重构时把 settle 兜底**迁移进 persona**（单一来源），rootPrompt 不再复述。批次 3 的实施清单须包含迁移项，不可只删不加 |
| **子卡 prompt 精简**（批次 3）依赖「主控正确拼装派发 prompt」 | rootPrompt 精简后**必须保留**「派发 prompt 必含：需求原文+上游结论+子卡契约」这条档位无关规则（或迁入 persona）；并配断言测试。精简排在幂等化（批次 4 的建卡幂等）之后亦可反序——只要幂等先行，卡 prompt 可安全重建 |
| **tester 接线引擎**（批次 1）与**审核段与选测试并行**（批次 3）都改 budget 行 | 同一行两次改写，按批次顺序合并为一段最终文案：先 impact_analyze 拿 mustRun/testPoints，选测试同时读 diff 做审核，两用一次读取。实施时一次性写完，避免两次 diff |
| **tool.js:139 targets 例外**与主控「改动后复核」门禁 | 例外仅限 targets 前瞻场景，paths（改动后）场景维持原劝阻——描述文案明确区分两个参数，不冲突 |
| **interrupt:true**（批次 4）与**暖会话返工**（批次 3）同属 tool-subagent-control 工具面 | interrupt 只影响中断能力，send_message 续聊不受影响；开启 interrupt 后「超预算 1.5 倍才可中断」规则防误杀返工中的暖会话 |
| **删 ask-user 挂载**与 skill 里「需要用户决定时提问」类表述 | 同批同步改 skill 相应句，避免 persona 与 skill 矛盾 |

---

## 4. 收益汇总（按「交互高效、响应快」归因）

| 收益类型 | 主要来源 | 量级（估算） |
|---|---|---|
| **省冷启动会话**（最大头） | 暖会话返工（批次 3）、tester 审核降级避免加卡、看板 notes 通道 | 每次返工省一个完整会话；notes 通道等价省一个 analyst 会话的机会 |
| **省每次会话固定输入** | rootPrompt 单一来源化、子卡 prompt 精简、skill 拆分、developer 工具瘦身、PROMPT_TEXT 收敛（批次 5 已实施：section.text 按 preset 回调，角色预设空文本） | 每根卡 ~0.8-4k；每 developer/reviewer 会话 ~0.5-1k |
| **省步数（更快出结论）** | 引擎接线 ×2、计划型预算、阶段化预算 | analyst 12→5-6 步；tester -2-4 步；预算遵守率整体提升 |
| **可止损** | interrupt:true、settle 兜底、建卡幂等、raising 标记 | 失控/失败路径从「等死/脏数据」变为「掐断/可恢复」 |
| **更快的主控响应** | 并行先到先回填、读卡不再重复付需求原文、skill 减负 | 主控每阶段间等待与 token 开销下降 |

---

## 5. 未确认项清单（实施前需实测/查证）

> **批次 5（2026-12-01）已逐条查证，状态标注如下；查证方法与完整结论见 [PROGRESS.md](PROGRESS.md) §11 批次 5。**

1. ✅ **已验证（无需动作）**：agent-loop `agents[]` 无硬步数上限字段；persona 预算保持纯 prompt 约束，软上限替代钩子为 `agent/pre-step` reject（暂不实施）。
2. ✅ **已验证并实施**：`AssembleContext` 经 dsh-agent declare-module 注入 `agent?: Agent`，每次模型步 assemble 必带 `{ agent, scope: agent }` → PROMPT_TEXT section.text 已改为按 preset 回调（角色预设返回空文本，判别与工具门控共用 `presetOfAgent`，fail-open）。
3. ⚠️ **查证边界**：`record-external-outcome` 的 Host 实现（含 summary 超长行为）不在安装介质内，无法证实；按工具面契约（"optional summary"）+ 防御性建议处理——插件侧回填文案保持简短、固定带「轮次：N」，不依赖超长 summary。
4. ✅ **已消解（批次 3 B11）**：analyst 已删 tool-ask-user 挂载，待决策问题走交接块由主控汇总提问。
5. ✅ **已验证（确认风险，暂不处理）**：pwsh `promoteOnTimeout` 默认 true，超时转后台 job 后必须 `job_output` 才能收输出；tester 预设未挂 tool-jobs，长套件超时确实会变成「拿不到输出→报环境问题」。补挂 tool-jobs 会扩大 tester 工具面，待单独确认后处理。
6. ⚠️ **查证边界（记录不对称）**：chat 路径传 `initiator=sessionIdOf(exec)`，board-entry 路径不传；`board.apply` 缺省 initiator 的 workspace 继承在 Host 侧不可查证。现状可用，不改代码。
7. ✅ **已实施**：四处 `applyPatch: false` 均补动机注释（whole-patch admission 但 commit 后不回滚；write+edit 已覆盖写场景，写入口越少越可审计）。
8. ✅ **已消解（批次 4 C3/C5）**：raising 标记防双击竞态 + 启动探针，Run 重入不再依赖宿主按钮禁用行为。

---

## 6. 各轮报告原始结论索引

- 主控链路：agent-1（A1 指令重复 / A2 子卡 persona 重复+tester 契约缺口 / A3 需求原文重复 / C1 半棵树 / C2 竞态 / D1 notes 不对称 / E1 settle 兜底 / F2 roles 缺省错配）
- analyst 链路：agent-2（A1/A2 引擎接线 / B1 ask-user 死锁 / B2 PROMPT_TEXT 全局 / C1 预算软约束 / D1 验收标准悬空 / E1 交接块）
- developer 链路：agent-3（工具瘦身 / 验证分工矛盾 / 暖会话返工 / git 白名单 / 阶段化预算 / fail-open 边界）
- tester+reviewer 链路：agent-4（tester 接线引擎 / P4 冗余审核 / 审核微预算 / 先到先回填 / readImage / 表演性防线 / 测试缺口）
