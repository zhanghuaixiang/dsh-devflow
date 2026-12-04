# DevFlow

DSH 插件：调用一次 `impact_analyze`，直接返回**改动影响范围 + 可执行测试点**。
只读分析，不执行测试、不改代码、不生成完整报告。

- **支持**：Vue 3（Vite + Vue Router + Pinia）与 Vue 2（webpack + Vue Router 3 + Vuex），JS/TS、SCSS；
- **触发**：`impact_analyze` 是「改动后复核」动作，只有本次会话确实改过代码、且用户要看影响面时才执行（说“看影响面”或发送 `/devflow-review`）。纯分析、统计、解释代码、答疑这类没有落盘改动的诉求直接回答，不会附带测试点与影响范围；工作区干净时返回 `noChanges` 并明确说明没有可分析对象；
- **输出**：一句话结论、主要影响、建议先跑的测试、按需生成的测试点（最多 8 条）、不确定项；
- **提交**：`devflow_commit` 自动总结 + 规范提交信息 + fetch/rebase（可选 push），冲突现场交给 Agent；
- **团队**：`devflow_team` 把一条需求变成看板上的根卡 + 该档位的角色子卡并启动，不需要先切预设。**只在用户显式发起时触发**——发送 `/devflow-team [P0-P4] <需求原文>` 指令；平时给需求 Agent 在本会话直接完成，不会自动建卡。也可以给看板卡打 `DevFlow`（可再打 `P1`–`P4`）标签后点运行，一键展开。**先判档再开卡**：P0 直做 / P1 只分析 / P2 改+验 / P3 标准 / P4 全量，不再无条件跑四个角色（四段全开实测约 374 万加权 token，单会话约 110–150 万）。

## 使用方式

用户可以直接发送：

```text
/devflow-review
/devflow-team 加登录页
/devflow-team P2 加登录页
/devflow_commit 需求开发BASE3.2.1
/devflow_commit 需求变更 BASE3.1.1
/devflow_commit feature BASE3.2.1
/devflow_commit feature BASE3.2.1 新增分页
```

`/devflow-review` 让 Agent 分析当前 Git 变更的影响范围与测试点；`/devflow-team` 显式发起多 agent 协作（可带 P0–P4 档位，省略时 Agent 先判档），把「判档 → 调用 `devflow_team`」的提示注入当前会话；`/devflow_commit` 解析提交类型与需求编号，把“总结变更 → 调用 `devflow_commit`”的提示注入当前会话。Agent 先总结改动要点，再调用工具；**仍然会弹出【是】【否】确认**，选【是】才提交。

不发送 `/devflow-team` 时，直接给需求 Agent 会在**本会话直接完成**，不会自动建卡——多 agent 协作每多一段就多一次冷启动会话，耗时与开销都会翻倍，所以只在显式要求时才走。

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

提交功能由独立的 **devflow-commit** 插件行提供（`@local/dsh-devflow/commit`），默认开启。
在 **Plugins / 插件设置** 中可单独启用或禁用该行；关闭后不注册提交工具、命令、系统提示与 skill，`devflow` 的影响分析和团队协作不受影响。
主插件关闭时，提交插件仍可独立运行。也可在 profile patch 中按行覆盖（不要禁用整个 bundle）：

```yaml
- id: devflow-commit
  disabled: true # false 为开启
```

独立提交插件也接受 `config.enabled: false`；分析参数（ignore、limits、cache 等）需在该行单独配置，不再继承主插件配置。更新已安装的 bundle 后重新加载 Host，使新增插件行生效。

只有用户显式发送 `/devflow_commit` 或 `/devflow-commit` 斜杠指令发起提交后，Agent 才调用 `devflow_commit`。普通聊天提及“提交”、自然语言要求提交但没有指令、引用或讨论指令，都不会自动触发工具、预演或确认；已有指令发起的流程中的确认重试可继续：

```text
devflow_commit({ type: 'feature' | 'change' | 'bugfix', id: '10086', summary?, paths?, pull?, push?, dryRun?, confirmed? })
```

- 提交信息固定为 `<type>#<id> <summary>`，`id` 允许点号（如 `BASE3.2.1`）；省略 `summary` 时按改动自动总结；
- **提交前弹出【是】【否】**：选【是】才执行；选【否】不碰 git；无法弹窗时返回 `needsConfirmation`，用 `ask_user_question` 询问后带 `confirmed:true` 重试；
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

插件额外注册 5 个 Agent 预设，把「需求分析 → 代码开发 → 代码审核 → 代码测试」拆成独立角色。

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

**你不需要切换预设，有两种开工方式，用的是同一套卡树和同一套分派逻辑。两种方式都需要你显式发起：只在 /devflow-team 指令或看板标签触发，平时给需求不会自动建卡。**

### 方式一：/devflow-team 指令（显式发起，Agent 调工具）

发送 `/devflow-team <需求原文>`，或带档位 `/devflow-team P2 <需求原文>`。Agent 判档（指令带了档位就跳过判档）后调用 `devflow_team`：

```text
devflow_team({ requirement: '<需求原文>', pipeline: 'P2', title?, notes?, start? })
```

### 方式二：看板上点（一键展开）

在任务看板建一张卡，给它打上 **`DevFlow`** 标签，然后点**运行**。卡片会被自动展开成根卡 + 该档位的角色子卡，并重新交给看板启动。你只按了一次 Run，不需要先建子卡、也不需要选预设。

档位用标签声明：

- 只打 `DevFlow` → 默认 `P2`（开发 + 测试，2 张）；
- 再加 `P1` / `P2` / `P3` / `P4` 标签 → 走对应档位；
- 打 `P0` → **不拦截**，卡片按普通卡直接跑（P0 本来就不需要子卡）。

看板入口是在你点 Run 那一刻触发的，**那时还没有任何模型思考**，所以它无法替你判断档位——判断只能由你用标签做，或由主控在会话里用 `devflow_team` 做。

不带 `DevFlow` 标签的卡完全不受影响，仍按普通卡运行。

两条路建出来的树遵循同一套定义。看板会确认当前档位的角色齐全才启动；建卡或启动失败后可重试原卡，已有子卡会保留。

### 两种方式共用的行为

这两种方式都一次做完四件事：

1. 在看板建一张**根卡**（标题取需求第一行，可用 `title` 覆盖）；
2. 建**该档位的子卡**，`parentId` 指向根卡，每张卡的 `mode` 就是该阶段要用的 agent preset；
3. **启动根卡**——看板对「还有未完成子卡」的卡强制用 `liangshen` 预设执行，所以主控不需要人挑；
4. 根卡会话里主控读子卡、按顺序用 `subagent` 派发，每阶段结束用 `record-external-outcome` 回填结论。

于是看板上能看到根卡在跑、各张子卡各自的状态与结论，而不是只有一个黑盒会话。

`start: false` 只建卡不启动，方便你先改 prompt 再手动运行根卡。

### 省 token 的约束

除了少开档位，还有七处内置约束：

- **工具预算**：每张角色卡的 prompt 都带一条步数上限（分析 12 / 开发 20 / 审核 12 / 测试 15 步），并要求结论先行。实测 analyst 曾在很小的需求上花 34 步 / 126 万缓存读，超出预算的探索基本不产生额外结论。
- **结论强制前传 + notes 去重**：派发每一段时，上一阶段的结论必须原样拼进子 agent 的 prompt，避免下一段从零重摸——冷启动会话重读文件是这套流程里最贵的固定开销。没有上游结论时才允许省略，并要写明「无上游结论」。子卡 prompt 建卡时已烤入 `notes`，主控拼接的结论与它重复时只保留最新一份。
- **进度实时播报**：主控每个阶段派发前用一句话向用户播报（如「正在派发开发阶段 →」），子 agent 完成后立刻播报结论要点；不能全程静默直到收尾。
- **独立审核只存在于 P4**：P2/P3 没有审核卡——tester 的产出合并「测试结果 + 轻量审核问题清单」两段（契约变更、调用方遗漏、与仓库模式不一致），由它兼任轻量审核。省掉一整个冷启动会话（实测 develop+review 占全流程 51.5%，这一刀约省单次流程的 15-20%）；高风险需求仍走 P4 的独立 reviewer，不吃质量亏。
- **审核与测试并行**（仅 P4）：reviewer 与 tester 都不改源码、互不依赖，拿到开发结论后同时派发，不要串行——wall-clock 上唯一能省掉一整段的地方。
- **返工最多 1 轮**：测试失败或审核「需修改」都退回开发。P4 等两个并行结果都到齐再返工，返工后重新审核和测试。第 2 轮仍不通过就停下汇报。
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
devflow_team({ pipeline, requirement?, rootTaskId?, title?, notes?, start? })
```

- `requirement` 必填；根卡标题默认取它第一行（去掉「新需求」「需求：」之类前缀，截 60 字）；
- `pipeline` **必填**，取值 `P0` / `P1` / `P2` / `P3` / `P4`（大小写不敏感）。漏传直接返回 `reason: 'missing-pipeline'`，不会替你默认成四段；传错值返回 `unknown-pipeline` 并列出可用值，不会静默降级。
- `notes` 可选，写进每张子卡 prompt 的上游结论；
- `title` 覆盖根卡标题；子卡标题为「角色 · 标题」（截 80 字）；
- `start` 默认 `true`；传 `false` 只建卡不启动，适合先改子卡 prompt 再手动跑根卡；
- 返回 `ok / reason / message / pipeline / rootTaskId / tasks / warnings`：子卡建到一半失败时 `ok:false` 且 `tasks` 只含已建成的，不会留下"看起来成功"的半套卡；
- `P0` 返回 `reason: 'direct'`、`tasks: []`、`started: false`——主控应在本会话直接做完，不派发 subagent；
- 看板未启用时返回 `reason: 'board-unavailable'`，不抛错；缺本条档位用到的预设时会 `warnings` 提示，缺 `liangshen` 时返回 `orchestrator-preset-missing` 且**不启动**，避免起一个跑不起来的主控卡。

**续建和升档**：根卡与子卡均未执行时，可传 `devflow_team({ rootTaskId: '<原根卡 ID>', pipeline: 'P4', start: false })`，在同一根卡下补齐阶段。省略 `rootTaskId` 一律新建；已经执行的根卡不支持原地升档。建卡或启动失败时，也可直接在看板重试原卡。

手工路径仍然保留：切到 **DevFlow 主控** 后直接说需求，主控判档并分派；也可以单独切到某个角色只做一段（这条路不进看板，看不到阶段进度）。分派细节与每段的交接契约见 `devflow-team` skill（用户显式发起协作时由主控加载，也可手动触发）。

要求看板已启用；未启用时 `devflow_team` 会返回中文说明，不会抛错，看板一键入口也不会挂载（卡片按普通卡运行）。

`devflow_team` 是**显式触发**的工具：只在你发送 `/devflow-team` 指令、或明确要求多 agent 协作时由 Agent 调用。平时给需求 Agent 在本会话直接完成——它可以在改动量确实很大时问你要不要 `/devflow-team`，但不会自动建卡。

看板入口的技术细节（想知道为什么是「接管一次再启动」）：

- 看板的 `startRun` 会先快照任务列表、再问拦截器、然后**用旧快照重建**列表。所以在拦截器里同步建子卡会被覆盖掉。因此拦截器回 `{ kind: 'external' }` 接管本次启动（卡进入 `running` 但不写执行记录），然后在拦截器外建好子卡、重写根卡 prompt、再对根卡发起一次 `run`——这一趟根卡已有未完成子卡，看板自己就会强制 `liangshen`。
- `P0` 标签的卡直接在拦截器里返回 `undefined`，完全不接管。
- 这条路径不打开会话、不伪造执行记录，只建卡 + 重新请求启动。
- 建卡失败时会把卡标成 `failed`，不会让它停在 `running` 假装在跑。

注意事项：

- **预设不是沙箱**。角色隔离靠「挂哪些工具」实现：只读角色不挂终端、`tool-fs` 关掉 `write/edit/applyPatch`。预设里的插件仍在 Host 进程执行。
- 测试角色需要跑测试命令，所以挂了终端，客观上具备改文件能力——这是设计取舍，不是漏洞。
- 子 agent 是**独立会话**，不继承主控历史；所以下派时必须把上下文写全。
- 委派深度默认 1：主控 → 角色一跳。四个角色预设都不挂 `tool-subagent`，不会继续往下分派。
- 一次执行只为**一张卡**开一个会话，不会为每张子卡各开一个；子卡的可见性来自子卡本身 + 结论回填，不是会话数。
- 子卡建在根卡下正好是深度 1；看板默认 `maxSubtaskDepth` 为 1，再往下嵌套会被拒绝。
- 看板只有在你自己的会话里才有 `/permission` 之类的前置条件时才会用上「确认权限」；`devflow_team` 建的根卡沿用看板新卡默认权限，不会平白触发未确认拦截。
- 预设变更**只对新建会话生效**，已开的会话保持原组合。
- `devflow_commit` 与 `devflow_team` 在四个角色预设里被隐藏（主控保留），避免子 agent 自作主张提交、或再起一套卡树。`impact_analyze` 所有角色都可用。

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
      name: '@local/dsh-devflow'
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
- 不输出完整报告、不落盘。

## 文档

- [docs/OUTLINE.md](docs/OUTLINE.md)：能力与使用方式（打包大纲）
- [docs/PROGRESS.md](docs/PROGRESS.md)：开发进度、差距与决策
- [docs/DESIGN-v1.0.md](docs/DESIGN-v1.0.md)：设计基线
