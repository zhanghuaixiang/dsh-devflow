# DevFlow

DSH 插件：调用一次 `impact_analyze`，直接返回**改动影响范围 + 可执行测试点**。
只读分析，不执行测试、不改代码、不生成完整报告。

- **支持**：Vue 3（Vite + Vue Router + Pinia）与 Vue 2（webpack + Vue Router 3 + Vuex），JS/TS、SCSS；
- **触发**：`impact_analyze` 是「改动后复核」动作，只有本次会话确实改过代码、且用户要看影响面时才执行（说“看影响面”或发送 `/devflow-review`）。纯分析、统计、解释代码、答疑这类没有落盘改动的诉求直接回答，不会附带测试点与影响范围；工作区干净时返回 `noChanges` 并明确说明没有可分析对象；
- **输出**：一句话结论、主要影响、建议先跑的测试、按需生成的测试点（最多 8 条）、不确定项；
- **提交**：`devflow_commit` 自动总结 + 规范提交信息 + fetch/rebase（可选 push），冲突现场交给 Agent；
- **团队**：发送 `/devflow-team [P0-P4] <需求原文>` 后，DevFlow 才会在看板建卡并启动协作。普通聊天和看板标签不会自动建队。

## 使用方式

用户可以直接发送：

```text
/devflow-review
/devflow-team 加登录页
/devflow-team P2 加登录页
/devflow-commit 需求开发BASE3.2.1
/devflow-commit 需求变更 BASE3.1.1
/devflow-commit feature BASE3.2.1
/devflow-commit feature BASE3.2.1 新增分页
/devflow-init
```

`/devflow-review` 让 Agent 分析当前 Git 变更的影响范围与测试点；`/devflow-team` 显式发起多 agent 协作（可带 P0–P4 档位，省略时 Agent 先判档），把「判档 → 调用 `devflow_team`」的提示注入当前会话；`/devflow-commit` 解析提交类型与需求编号，把“总结变更 → 调用 `devflow_commit`”的提示注入当前会话。Agent 先总结改动要点，再调用工具；**仍然会弹出【是】【否】确认**，选【是】才提交。

`/devflow-init` 通过宿主 PluginManager 安装 DevFlow 配套插件：`dsh-context`（上下文仪表盘）与 `@linxin666/dsh-client-ui-task-board`（任务看板，`/devflow-team` 的看板记录依赖它——它发布 `taskBoard` cordis 服务（`snapshot/apply/registerExtension`），`dsh-taskboard` 只注册 `taskboard_*` 工具、不提供该服务，不能替代）。命令处理器会先逐个预检查已装/已启用状态——已装且已启用的跳过（幂等，可重复执行）；由 DSH 内置目录（profile `pnpm-workspace.yaml` 固定目录，include 行）挂载的包也会跳过——它们随 DSH 版本走，registry latest 可能要求更高的 DSH 版本，装了只会以 `incompatible-version` 失败；只把真正缺的目标放进清单。再弹出【是】【否】确认卡——**选【是】才安装**，确认窗口不可用时视为拒绝，绝不静默安装。多个目标逐个安装、逐条汇报结果，一个失败不影响其余目标的报告。裸名安装被宿主以 `incompatible-version` 拒绝时（registry latest 无兼容性预过滤，先下载后校验），自动降级到内置的已知兼容版本重试（`dsh-context@0.90.1`、`@linxin666/dsh-client-ui-task-board@0.4.20`/`@0.4.14`，写死在 `INIT_FALLBACK_PINS`，随各目标实际 registry 的 `engines.dsh` 变化维护），降级成功会在结果里注明；所有候选都不兼容才报失败。安装失败时按 `ManagementError.code` 与 `packageResult.kind` 给出中文说明（如 `pnpm-missing` → 未找到 pnpm、`incompatible-version` → 与当前 DSH 版本不兼容），失败或取消的安装会回退 profile 的 `package.json` 与 `pnpm-lock.yaml`。

不发送 `/devflow-team` 时，直接给需求 Agent 会在**本会话直接完成**，不会自动建卡——多 agent 协作每多一段就多一次冷启动会话，耗时与开销都会翻倍，所以只在显式要求时才走。

## 三条能力开关

设置里只出现三个开关，分别对应三项能力，可各自独立启停：

| 开关（id） | 能力 | 关掉后 |
| --- | --- | --- |
| 影响分析（`devflow`） | `impact_analyze` 工具、`/devflow-review` 命令、系统提示与 `devflow-review` skill | 不再分析影响面与测试点 |
| 代码提交（`devflow-commit`） | `devflow_commit` 工具、`/devflow-commit` 命令、提示与 skill | 不能提交；影响分析与多 agent 协作不受影响 |
| 多 agent 协作（`devflow-team`） | `devflow_team` / `devflow_result` 工具、`/devflow-team` 命令、派发工具（`devflow_subagent`）与 5 个角色预设 | `/devflow-team` 不可用；影响分析与提交不受影响 |

多 agent 协作是一个**单行插件开关**（`dsh-ics-devflow/team`）：这一行同时挂载团队工具、当前会话派发工具（`devflow_subagent`）与 5 个角色预设（定义在 `src/presets.js`，由 `team-plugin.js` 经 `ctx.agentPresets.register()` 程序化注册）。这些角色是同一条流水线的内部组成，任缺一个都会在建队前被 fail-closed 拒绝（`role-preset-missing`），所以不单独提供开关——关错一个只会把整条 `/devflow-team` 打死。

## 工具参数

安装：**Plugins** → 添加本地目录，或 `plugin_manager install_bundle`。

在会话里直接说"帮我看这次改动的影响面并给测试点"，Agent 会调用：

```text
impact_analyze({ paths?, base?, targets?, depth? })
```

- 省略 `paths`：读取 Git 工作区变更（staged / unstaged / untracked / rename / delete）；工作区干净时返回 `noChanges: true` 与「没有可分析对象」，不生成测试点；
- `base`：比较基线，默认 `HEAD`；
- `targets`：还没改、准备改的文件（前瞻）；
- `depth`：反向闭包深度，默认 3。

### 什么时候不该调用它

| 诉求 | 要不要 `impact_analyze` |
| --- | --- |
| 改完了代码，要看影响面 / 测试点 | 要 |
| 发送 `/devflow-review` 且工作区有未提交改动 | 要 |
| 纯分析、统计、解释代码、答疑 | 不要，直接回答 |
| 只读排查、给结论，没有改文件 | 不要 |
| 刚做完 P1 只分析流水线 | 不要，分析结论本身就是产出 |
| 准备开工、还没改任何文件 | 不要（判档靠 grep/glob） |

判断口径就一句：**有没有落盘的文件修改。** 没有就不要附带测试点与影响范围。

输出示意：

```text
DevFlow：风险 中｜变更 3 个文件｜影响 7 处｜测试点 4 条

主要影响：
- src/components/Card.vue：使用 <Card>（推断）
- src/router/index.js：依赖
- src/styles/_vars.scss：样式消费者

建议先跑：
- tests/unit/Button.test.js

测试点：
1. [P0] Card 新增必填 prop title

    前置：Card.vue 已新增必填 prop title；项目可启动

    步骤：

      1) 打开使用 Card.vue 的页面（参考影响文件：src/pages/Home.vue）
      2) 在调用处不传 title 渲染组件
      3) 观察控制台警告与页面表现
      4) 按新契约补传 title 后再次渲染

    预期：

      - 未传时出现 Vue prop 缺省警告或项目约定的兜底提示
      - 页面不白屏，默认值/兜底表现符合预期
      - 补传后渲染与交互恢复正常

    依据：src/components/Card.vue

---

2. [P1] Home.vue 回归验证

    前置：Home.vue 在本次变更链路上

    步骤：

      1) 打开 Home.vue 页面
      2) 执行与本次改动相关的主要交互
      3) 检查控制台报错、网络请求与页面状态
      4) 刷新页面后重复一次

    预期：

      - 功能行为与改动前一致
      - 无新增控制台错误或失败请求
      - 刷新后状态正常

    依据：src/pages/Home.vue

不确定项：1 条（动态组件未解析）
```

## 提交

提交功能由独立的 **devflow-commit** 插件行提供（`dsh-ics-devflow/commit`），默认开启。
在 **Plugins / 插件设置** 中可单独启用或禁用该行；关闭后不注册提交工具、命令、系统提示与 skill，影响分析与多 agent 协作不受影响。
主插件关闭时，提交插件仍可独立运行。也可在 profile patch 中按行覆盖（不要禁用整个 bundle）：

```yaml
- id: devflow-commit
  disabled: true # false 为开启
```

独立提交插件也接受 `config.enabled: false`；分析参数（ignore、limits、cache 等）需在该行单独配置，不再继承主插件配置。更新已安装的 bundle 后重新加载 Host，使新增插件行生效。

只有用户显式发送 `/devflow-commit` 斜杠指令取得一次性授权后，Agent 才能调用 `devflow_commit`。普通聊天提及“提交”、自然语言要求提交但没有指令、引用或讨论指令，都不会触发工具、预演或确认：

```text
devflow_commit({ commandToken, type: 'feature' | 'change' | 'bugfix', id: '10086', summary?, paths?, pull?, push?, dryRun? })
```

- 提交信息固定为 `<type>#<id> <summary>`，`id` 允许点号（如 `BASE3.2.1`）；省略 `summary` 时按改动自动总结；
- **提交前弹出【是】【否】**：选【是】才执行；选【否】或无法弹出确认窗口时不提交；
- 顺序：`fetch` → `stash` → `rebase` → `stash pop` → 本地 `commit` →（可选）`push`；
- 冲突时**保留 rebase 现场**并返回冲突文件，由 Agent 解决（`git add` → `git rebase --continue` → `git stash pop`），工具不自动改代码；放弃则 `git rebase --abort && git stash pop`；
- 敏感文件（`.env`、密钥、证书）不会进入提交；rename 会同时暂存旧路径；
- 返回包含提交信息、sha、分支、变更文件数。

```text
提交成功：a1b2c3d feature#10086 更新 3 个文件（Button.vue、Home.vue 等）（props 变更）
提交信息：feature#10086 更新 3 个文件（Button.vue、Home.vue 等）（props 变更）
分支：feature/login｜文件：3 个
已 rebase 到 origin/feature/login
```

## 分档团队（P0–P4）

「多 agent 协作」开关额外注册 5 个 Agent 预设，把「需求分析 → 代码开发 → 代码审核 → 代码测试」拆成独立角色；这些预设与该能力的团队工具行、派发行同属一个分组开关（见「三条能力开关」）。

**不是每条需求都要四个角色。** 实测一次完整四段流程约 202 万未命中输入 + 790 万缓存读 + 23 万输出（154 步、5 个会话），折算约 374 万加权 token；单会话做同一件事约 110–150 万。钱几乎都花在「多开几个冷启动会话」上——每多一段就重付一次系统提示、工具清单和需求原文。

所以先按需求**判档**，只建这一档需要的卡：

| 档位 | 何时用 | 建几张卡 | 会话数 |
| --- | --- | --- | --- |
| `P0` 直做 | 单文件小修、明确的 bug、目标文件已确定 | 0（主控在本会话做完） | 1 |
| `P1` 只分析 | 只要结论、影响面或评估，不改代码 | 1（分析） | 2 |
| `P2` 改+验（默认） | ≤3 个文件、改动明确、有可跑的测试 | 2（开发、测试） | 3 |
| `P3` 标准 | 多文件、需要专门的分析阶段、不动架构与契约 | 3（分析、开发、测试） | 4 |
| `P4` 全量 | 跨模块、改接口契约、高风险 | 4（全上，唯一带独立审核） | 5 |

判档由主控在**建卡前**做：先花 3–5 步 `grep`/`glob` 摸清涉及几个文件，判据已落地时用 `impact_analyze` 的 `targets` 做前瞻核验，然后选最低够用的一档，并用一句话告诉你「按 P2 改+验走：只开开发与测试两个阶段」，方便你纠正。**拿不准时往下选**——之后还能补卡，选高了已经付过钱。

**不需要切换预设。只有发送 `/devflow-team` 才能建队。**

### /devflow-team 指令

发送 `/devflow-team <需求原文>`，或带档位 `/devflow-team P2 <需求原文>`。Agent 判档（指令带了档位就跳过判档）后调用 `devflow_team`：

```text
devflow_team({ commandToken, requirement: '<需求原文>', pipeline: 'P2', title?, notes?, start? })
```

看板可运行已经建好的根卡，但添加 `DevFlow` 标签不会自动展开角色。

### 建卡与派发

这两种方式都一次做完四件事：

1. 在看板建一张**根卡**（标题取需求第一行，可用 `title` 覆盖）；
2. 建**该档位的子卡**，`parentId` 指向根卡，每张卡的 `mode` 就是该阶段要用的 agent preset；
3. **当前会话接管根卡**，卡片只作记录，不调用看板 `run`，不启动新的根任务主控会话；
4. 当前会话加载 `devflow-team-dispatch`，读子卡并用 `devflow_subagent` 按角色派发，新任务每阶段用 `devflow_result(record)` 校验并回填；收尾先检查整体结果，再用 `record-external-outcome` 回填根卡。

需求讨论、Agent 进度与结果留在当前会话，子 Agent 仍使用独立角色上下文。看板保留根卡与阶段子卡的状态和结论。当前会话协作期间，根卡及子卡的运行请求会被拦截，避免另开主控或重复执行阶段。

`start: false` 只建卡、不派发，方便你先改 prompt 再手动运行根卡。看板手动运行仍会启动独立的 `liangshen` 主控会话。新检查点任务先 snapshot，再用 `devflow_subagent` 记录原生派发状态；历史卡保留原来的 `subagent` 流程。

`devflow_subagent` 是 DevFlow 自实现的派发工具（不依赖 `@deepseek-ai/dsh-tool-subagent` 包，只通过注入的 `subagents` 服务调用宿主 `startActivation`，与原生 `subagent` 工具同一运行时），仅对已授权接管的当前 Agent 或执行该根卡的看板主控开放，必须指定本档位的 `agent_preset`。它不覆盖标准预设的工具配置。不要用继承当前预设的普通 `subagent` 或 `subagent_fork` 代替检查点角色派发。

### 结构化交接与判定

新团队根卡带 `integrations.devflow-results.schemaVersion: 1`。当前会话及看板手动入口使用同一套结果协议：

```text
devflow_result({ action: 'snapshot', rootTaskId })
devflow_result({ action: 'record', rootTaskId, taskId, result })
devflow_result({ action: 'check', rootTaskId })
```

`snapshot` 返回宿主计算的 `codeVersion`、工作区变更文件及本次执行的阶段结果。主控把上游结果原样传给下游，不再只靠“通过 / 需修改”的文字摘要猜测。开发完成改动后获取实际版本；审核和测试在派发时固定使用该版本，不能事后换指纹冒充验证。

`result` 必须包含 `round / codeVersion / verdict / review / decision / summary / files / pending / tests / issues`。`round` 仅为 1 或 2；`verdict` 为 passed/failed/blocked；`review` 为 passed/changes_requested/not_applicable；分析 `decision` 为 change_required/no_changes，其余 not_applicable。`tests` 每项记录真实 `command / exitCode / summary`，未知退出码填 null；`issues` 每项记录 `path / line / severity / message`，严重度为 blocking/important/suggestion。所有路径为工作区相对路径，待决策和未完成项保留在 pending。

`record` 校验字段与角色职责，通过后写真实阶段执行记录，并把完整数据存入阶段卡 `integrations.devflow-results`，绑定执行记录 ID。存在阻断问题、审核要求修改、未完成项或非零/未知退出码时不能记 passed；测试角色必须有实际测试命令。工具不执行这些命令，也不把模型自报的退出码当作宿主采集证据，主控仍须核对原始测试输出。

`check` 检查本次执行的完整结果、最新开发轮次与当前代码指纹。返工后即使代码内容未变，也必须重新记录最新轮次的审核/测试。只有分析明确 no_changes 且其他阶段标记跳过时，才允许无需开发验证而成功收尾。

指纹覆盖 Git HEAD 与全部变更文件的工作区内容（含未跟踪文件，不含 Git 忽略文件），新增文件仅暂存不会改变指纹。目前要求工作区有 Git HEAD；超出读取限额或 Git 不可用时拒绝成功判定，不静默降级。失败/阻塞记录可保留此前的派发版本与证据，不要求 Git 此时仍可读取。父仓库出现脏子模块时拒绝计算，请在子模块工作区执行协作。它是结果一致性检查，不是工作区沙箱或完整的测试证据采集。

当前会话根卡的显式成功回填有执行层护栏；看板根卡的自动结算仍由宿主负责，因此看板主控必须在结束前调用 check 并如实报告失败，不能把这个版本描述成已接管宿主所有自动结算路径。未启用协议的历史卡保留旧摘要流程；尚未执行的卡续建或升档时启用新协议。

### 持久化检查点与续跑

新任务把检查点存入根卡 `integrations.devflow-checkpoint`：工作流 ID、主控会话、阶段状态、开发轮次、代码版本、原生子 Agent 名称和检查点修订号均持久化。派发前先保存 `starting`，原生返回名称后转 `running`；启动中抛错保留 `uncertain`，不假定没有启动。阶段回填后同步检查点。`record` 只接受已登记的在途阶段；未派发或已结束的阶段不能直接回填，也不能直接写第二轮绕过返工登记。

宿主重载或对话中断后，优先在原会话发送：

```text
/devflow-team --resume <根卡 ID>
```

这会签发一次性授权并恢复原卡，区别于只针对未执行任务的 `P4 --root` 续建/升档。恢复沿用原档位，不建新卡、不重新判档、不从分析阶段整套重跑。已成功结束的根卡不再恢复；失败或中断的根卡可显式读取检查点继续，原结果仍绑定同一工作流。

恢复计划中的 `reuse` 复用已有结果，`pending` 等依赖满足后派发，`wait` 等现有 Agent，`recover-result` 先从原子会话取回结果，`unknown` 阻塞核对，`blocked/stale` 如实报告失败或过期。若阶段结果已存但根检查点写入中断，恢复会核对执行记录 ID 和轮次后重建状态；已启动的更高轮次不能被旧轮次通过结果覆盖。

跨会话接管仅在宿主确认旧主控及子 Agent 原所属主控不在线、所有已命名子 Agent 均明确 `inactive`，且没有未回填的在途 Agent 时允许；多次接管仍按原所属会话核对目录。查询缺失或状态未知均拒绝接管。宿主目录的 `inactive` 不等于已成功完成，不能据此伪造通过或自动重派。无检查点的历史任务不推测子 Agent 标识。

开发返工优先续聊原子会话：主控先 `devflow_result({ action:'continue', rootTaskId, taskId })` 保存下一轮在途状态，成功后才向返回的 `subagentName` 发 `send_message`。无法续聊且原阶段确实已回填时，才通过 `devflow_subagent` 新派发开发，开发最多 3 轮（两次返工）。处于 `starting/running/uncertain` 的阶段不能新派发；检查点不自动取消 Agent、清除未知锁或自动重启宿主。

检查点依赖看板自身的持久化，不另建文件数据库，也不接管看板根卡的自动结算。恢复后依然需要真实测试与整体 `check` 校验。

### 省 token 的约束

除了少开档位，还有七处内置约束：

- **工具预算**：每张角色卡的 prompt 都带一条步数上限（分析 12 / 开发 20 / 审核 12 / 测试 15 步），并要求结论先行。实测 analyst 曾在很小的需求上花 34 步 / 126 万缓存读，超出预算的探索基本不产生额外结论。
- **结论强制前传 + notes 去重**：派发每一段时，上一阶段的结论必须原样拼进子 agent 的 prompt，避免下一段从零重摸——冷启动会话重读文件是这套流程里最贵的固定开销。没有上游结论时才允许省略，并要写明「无上游结论」。子卡 prompt 建卡时已烤入 `notes`，主控拼接的结论与它重复时只保留最新一份。
- **进度实时播报**：主控每个阶段派发前用一句话向用户播报（如「正在派发开发阶段 →」），子 agent 完成后立刻播报结论要点；不能全程静默直到收尾。
- **独立审核只存在于 P4**：P2/P3 没有审核卡——tester 的产出合并「测试结果 + 轻量审核问题清单」两段（契约变更、调用方遗漏、与仓库模式不一致），由它兼任轻量审核。省掉一整个冷启动会话（实测 develop+review 占全流程 51.5%，这一刀约省单次流程的 15-20%）；高风险需求仍走 P4 的独立 reviewer，不吃质量亏。
- **审核与测试并行**（仅 P4）：reviewer 与 tester 都不改源码、互不依赖，拿到开发结论后同时派发，不要串行——wall-clock 上唯一能省掉一整段的地方。
- **返工最多 2 轮（共 3 轮开发）**：测试失败或审核「需修改」都退回开发。P4 等两个并行结果都到齐再返工，返工后重新审核和测试。第 3 轮仍不通过就停下汇报。
- **分析后无需改动**：未派发阶段标记为「跳过：无需改动」并关闭，不生成通过记录。
- **无效阶段不建卡**：`P0` 只登记一张根卡作记录，不建子卡也不启动（启动会白开一个冷启动会话且无事可做）；`P1` 的根卡 prompt 明确写「只有一个阶段，拿到结论就收尾，需要动手时先确认」，且不会提到不存在的开发/审核阶段。

| 预设 id | 名称 | 读 | 写 | 终端 | 委派 |
| --- | --- | --- | --- | --- | --- |
| `liangshen` | DevFlow 主控 | ✅ | ✅ | ✅ | ✅ 可分派下面 4 个 |
| `devflow-analyst` | DevFlow 需求分析 | ✅ | ❌ | ❌ | ❌ |
| `devflow-developer` | DevFlow 代码开发 | ✅ | ✅ | ✅ | ❌ |
| `devflow-reviewer` | DevFlow 代码审核 | ✅ | ❌ | ❌ | ❌ |
| `devflow-tester` | DevFlow 代码测试 | ✅ | ❌ | ✅ | ❌ |

`devflow_team` 的参数：

```text
devflow_team({ commandToken, pipeline?, requirement?, rootTaskId?, resume?, title?, notes?, start? })
```

- 新建时 `requirement` 必填；续建或恢复时读取原卡需求。根卡标题默认取需求第一行（去掉「新需求」「需求：」之类前缀，截 60 字）；
- 新建或未执行卡续建时 `pipeline` **必填**，取值 `P0` / `P1` / `P2` / `P3` / `P4`（大小写不敏感）。漏传直接返回 `reason: 'missing-pipeline'`；`resume:true` 时从原卡读取档位，不允许改变。
- `notes` 可选，写进每张子卡 prompt 的上游结论；
- `title` 覆盖根卡标题；子卡标题为「角色 · 标题」（截 80 字）；
- `start` 默认 `true`，表示建卡后在当前会话协作，**不是启动看板根卡会话**；传 `false` 仅建卡，留待看板手动运行；
- 返回 `ok / reason / message / pipeline / rootTaskId / tasks / warnings`：子卡建到一半失败时 `ok:false` 且 `tasks` 只含已建成的，不会留下"看起来成功"的半套卡；
- `P0` 返回 `reason: 'direct'`、`tasks: []`、`started: false`——主控应在本会话直接做完，不派发 subagent；
- 默认协作返回 `reason: 'current-session'`、`executionMode: 'current-session'`、`started: false` 和 `dispatchPrompt`；`started` 仅表示是否启动了看板主控会话，不代表当前会话没有工作；
- 看板未启用或不支持防重复启动接口时返回 `reason: 'board-unavailable'`；缺少或损坏的阶段预设会阻止建卡。当前会话入口不依赖 `liangshen`，仅建卡留待看板运行时仍校验该主控预设；
- 同一会话有未结束的协作时返回 `session-busy`，不能重复建队；检查持久化归属，不因重载后 Agent 对象变化失效。恢复在异步核查后再次检查归属，不能覆盖其他团队的主控绑定。回填根卡的最终结果后释放协作；根卡成功需要所有阶段通过或明确跳过。取消或无法继续时停止子 Agent、记录失败原因并收尾，不能只修改列状态；
- 宿主重载后保留执行标记与检查点。用 `/devflow-team --resume <根卡 ID>` 显式恢复，不自动重启或重派 Agent；在途状态不明时先核对原会话，不能仅修改列状态后重复运行。

**续建和升档**：根卡与子卡均未执行时，发送 `/devflow-team P4 --root <原根卡 ID>`，在同一根卡下补齐阶段。同档续建则传原档位。已经执行的根卡不能原地升档。

注意事项：

- **预设不是沙箱**。角色隔离靠「挂哪些工具」实现：只读角色不挂终端、`tool-fs` 关掉 `write/edit/applyPatch`。预设里的插件仍在 Host 进程执行。
- 测试角色需要跑测试命令，所以挂了终端，客观上具备改文件能力——这是设计取舍，不是漏洞。
- 子 agent 是**独立会话**，不继承主控历史；所以下派时必须把上下文写全。
- 委派深度默认 1：主控 → 角色一跳。四个角色预设都不挂 `tool-subagent`，不会继续往下分派。
- 会话入口不会新开根任务主控会话；看板手动入口只启动根卡主控，不会逐张启动子卡。角色工作通过子 Agent 独立会话执行，阶段记录来自结论回填。
- 子卡建在根卡下正好是深度 1；看板默认 `maxSubtaskDepth` 为 1，再往下嵌套会被拒绝。
- 看板只有在你自己的会话里才有 `/permission` 之类的前置条件时才会用上「确认权限」；`devflow_team` 建的根卡沿用看板新卡默认权限，不会平白触发未确认拦截。
- 预设变更**只对新建会话生效**，已开的会话保持原组合。
- `devflow_commit` 与 `devflow_team` 在四个角色预设里被隐藏（主控保留），避免子 agent 自作主张提交、或再起一套卡树。`impact_analyze` 所有角色都可用。

## 可视化面板使用说明

DevFlow 自带一个**只读**可视化面板，用来实时查看进行中的协作需求与各阶段进度。它没有确认、按钮或任何可执行操作——唯一的交互是展开/收起。

### 入口：从开始面板打开

客户端入口在**开始面板（罗盘页）**：这里会渲染一张「DevFlow 面板」入口卡（罗盘图标，描述为「查看进行中的 DevFlow 需求与阶段进度」），**点击即自动打开**右侧边栏的 DevFlow 面板标签，无需手动接线。打开后就是右侧边栏的一个普通标签页，标题「DevFlow 面板」。

宿主较旧、没有右侧边栏能力时，退化为页面右上角的**胶囊徽标**兜底（见下文）。面板按会话过滤：只显示当前会话拥有的团队，不会泄漏其他会话的协作；数据来自看板快照（真实看板或本地账本，标题旁会注明「（本地账本）」），连接异常时显示「连接异常，自动重试中」并自动重试。

### 面板各区域含义

面板从上到下依次是标题行、空态提示与若干张**团队卡片**，一张卡片对应一条 `/devflow-team` 建立的根卡协作：

| 区域 | 含义 |
| --- | --- |
| 标题行 | 「DevFlow 面板」+ 数据来源提示（本地账本 / 看板服务不可用）+ 连接异常提示 |
| 团队卡片 | 一张卡 = 一次协作（根卡）。头部是需求标题（截断显示），右侧跟**流水线徽标**与工作区徽标，最右是展开箭头 |
| 流水线徽标 | 根卡上的档位标签，配色区分：`P0 直做`（蓝）/ `P1 只分析`（紫）/ `P2 改+验`（绿）/ `P3 标准`（黄）/ `P4 全量`（红） |
| 阶段状态点 | 展开后每个阶段一行：状态圆点 + 角色名（如「代码开发」）+ 阶段标题 + 状态文字。圆点颜色：灰 = 待开始/等待中/已取消，黄 = 进行中，绿 = 已完成，红 = 失败 |
| 进度条 | 卡片内的细进度条 + `已完成/总数` 计数（如 `2/3`），按已完成阶段占比填充蓝色 |
| 检查点告警 | 检查点损坏时卡片顶部出现红色「⚠ 检测到损坏的检查点，可能需要重建任务」提示条 |

没有进行中的协作时显示「当前没有进行中的 DevFlow 需求」；看板服务不可用时显示「DevFlow 看板服务不可用」。

### 胶囊徽标的展开行为

胶囊徽标是 `shell.overlay` 兜底层的浮标（右上角，避开标题栏），形状是一个圆角胶囊：🧭 图标 + 「DevFlow」文字，有进行中的团队时追加计数（如 `DevFlow · 2`）。

- **点击胶囊**在收起/展开之间切换：收起时只有胶囊本体；展开后在胶囊下方弹出一块 340px 宽的面板（小屏自动收窄），内容与侧边栏标签完全一致（标题行 + 团队卡片）；
- **团队卡片同样可展开**：点击卡片头部切换阶段明细；默认规则是「进行中自动展开、已全部完成自动收起」，键盘 Enter/空格等效点击；
- 展开面板不遮挡输入：它浮在页面上层，再点一次胶囊即收起。

## 能分析什么

- 文件级 / 符号级反向闭包、barrel 转发折叠；
- Vue 组件使用点、props/emits 契约（含 Vue 2 数组 props / `$emit`）；
- 路由（`push` / `router-link` / 路由文件）、Pinia 与 Vuex（模块、mutations/actions/getters、`dispatch/commit/map*`）；
- i18n key、SCSS 变量/mixin 消费者；
- 受影响测试召回、`no-test` / `only-e2e` 缺口；
- 删除文件生成 `file-deleted` 风险与"清理旧引用"测试点；
- 逐条测试点：前置条件、结合引用方按钮/弹窗/字段的编号步骤、多条预期、证据文件（+ 行号）。

## 配置

```yaml
- insert:
    - id: devflow
      name: 'dsh-ics-devflow'
      config:
        maxDepth: 3
        base: HEAD
        ignore: [node_modules, dist, coverage]
        limits: { maxFiles: 20000, maxFileBytes: 1048576, maxNodes: 500, analysisTimeoutMs: 8000 }
        cache: { enabled: true }
```

不含 `gate`（自动闸门在后续阶段）。

## CLI（引擎调试，不依赖 DSH）

```bash
node src/cli.js --root . --changed src/components/Button.vue --json
node src/cli.js --root . --changed src/styles/_vars.scss --no-cache
node src/cli.js --root .                       # 读取 Git 变更
```

## 边界

- 正则抽取，不做 AST：复杂解构、跨行字符串、`import.meta.glob`、auto-import、CSS-in-JS 只记不确定项；
- 符号级只到首跳 + barrel 折叠，深层按文件级；
- Vue 2 的 mixins / filters / `registerModule`、webpack 函数式配置不求解；
- 测试点由规则 + 证据生成，不是 LLM 语义推断；不执行测试、不证明代码正确；
- 提交工具不自动解决冲突，保留现场由 Agent/开发者处理；
- `/devflow-init` 是 profile 级安装（改 profile 的 `package.json`），不是 workspace 依赖；需要 pnpm 在 PATH 中；失败或取消会回退 profile 清单，已下载的包文件可能残留；无热更新环境（`no-hmr`）安装后需重启生效；普通聊天提及“安装插件”不会触发，只有显式发送 `/devflow-init` 才会；
- 不输出完整报告、不落盘。

## 文档

- [docs/OUTLINE.md](docs/OUTLINE.md)：能力与使用方式（打包大纲）
- [docs/PROGRESS.md](docs/PROGRESS.md)：开发进度、差距与决策
- [docs/DESIGN-v1.0.md](docs/DESIGN-v1.0.md)：设计基线
