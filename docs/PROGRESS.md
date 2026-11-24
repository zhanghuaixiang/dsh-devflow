# DevFlow 开发进度存档

- **存档日期**：2026-11-18
- **当前设计**：[DESIGN-v1.0.md](DESIGN-v1.0.md)（2026-11-17，用户提供，后续以它为准）
- **旧设计**：[../impact-scope-plugin-design.md](../impact-scope-plugin-design.md)（v0.3，已归档）
- **运行环境**：Windows / Node v24.21.0（DSH 内置运行时）/ DSH `D:\Soft\DeepseekHarness\resources\app.asar\dsh`
- **验证命令**：`node --test test/analyze.test.js test/vue2.test.js test/git.test.js test/report.test.js test/commit.test.js test/commit-tool.test.js test/commit-command.test.js` → **71 pass / 0 fail**（2026-11-20）
- **安装状态**：**未安装到 DSH profile**；真实 `ctx.tools.register`、`ctx.get('workingDirectory')` 行为尚未在运行时验证

---

## 1. 一句话状态

M1 静态证据层可用；M2 手动闭环已落地为 **`impact_analyze`（影响范围 + 测试点）** 与 **`devflow_commit`（规范提交 + 拉取/冲突现场）**。Vue 3 / Vue 2 / Vuex / webpack 均已覆盖。插件未安装（按最新要求只打包、不在本机验证），待目标机器安装验证。

---

## 2. 已实现（可验证）

### 2.1 引擎

| 能力 | 文件 | 说明 |
|------|------|------|
| 文件遍历 / 忽略 / 上限 | [src/util.js](../src/util.js) | `walkFiles`、默认忽略 `node_modules/.git/dist/...` |
| 抽取：JS/TS | [src/extract.js](../src/extract.js) | import/export（含混合导入、`export { a as b }`）、动态 import、require、store、路由跳转、i18n、env、注释剥离 |
| 抽取：Vue SFC | 同上 | script/script setup/template/style 分块；props（对象/类型/命名 interface）、emits、Options API、模板组件/属性/事件/类名、模板内 `$t` |
| 抽取：SCSS | 同上 | `@use/@forward/@import`、`$变量`/`@mixin`/`%占位符`、类选择器、`var(--x)`、注释剥离 |
| 抽取：JSON / HTML | 同上 | i18n key 树、`index.html` 的 script/link 入口 |
| 模块与样式解析 | [src/resolve.js](../src/resolve.js) | `./`、`@/` `~/`（读 vite alias）、扩展名补全、`index.*`、SCSS partial |
| 依赖图 | [src/graph.js](../src/graph.js) | import/reexport/dynamic/component/style 边 + 反向邻接表；组件解析优先级 import → 局部注册 → 文件名猜测 |
| 影响分析 | [src/impact.js](../src/impact.js) | 文件级反向闭包、before/after 差分（props 必填化、导出签名、emits、SCSS 变量/mixin、i18n key）、测试召回、缺口、规则分级、问题清单 |
| 事实缓存 | [src/cache.js](../src/cache.js) | `mtime+size` 失效、`format/engine/root` 校验、原子写、用户缓存目录 |
| 报告 | [src/report.js](../src/report.js) | Markdown 摘要 + 完整报告；缓存统计与变更指纹 |
| 编排 / CLI | [src/analyze.js](../src/analyze.js)、[src/cli.js](../src/cli.js) | 快照读写、`--changed/--depth/--snapshot/--cache-dir/--no-cache/--json` |

### 2.2 工具

| 项 | 文件 | 说明 |
|----|------|------|
| `impact_analyze` | [src/tool.js](../src/tool.js) | 参数 `paths/base/targets/depth`；一次返回影响范围 + 自适应数量测试点（最多 8 条） |
| `devflow_commit` | [src/tool.js](../src/tool.js)、[src/changes/commit.js](../src/changes/commit.js) | `type#id 摘要`；fetch → commit → pull --rebase →（可选）push；冲突保留现场并返回 `commit.message` |
| DSH 入口 | [index.js](../index.js) | `inject=['tools']`；注册两个工具、常驻规则、`devflow-review` skill |
| Bundle | [cordis.patch.yml](../cordis.patch.yml) / [package.json](../package.json) | `dsh.bundle.patch`、locale 标题/描述 |

### 2.3 测试

44 条，覆盖 `analyze` / `vue2` / `git` / `report` / `commit`：

- 组件反向闭包、SCSS 消费者、路由高风险、测试召回与缺口；
- 快照差分（props/emits/i18n/SCSS/Vuex）、别名与 partial 解析；
- TypeScript 类型 props、命名 interface、Options API；
- 注释/字符串伪 import、混合导入、`export { a as b }`；
- 缓存命中/失效、单工具输出与测试点生成；
- Vue 2 / Vuex / webpack alias、barrel；
- 提交信息格式、自动总结、fetch/commit/rebase/push、冲突现场、dryRun。

---

## 3. 与 v1.0 的差距

### 3.1 P0：继续 M2 前必须改（2026-11-18 晚已全部落地，保留作对照）

| # | v1.0 要求 | 现状 | 需要改什么 | 规模 |
|---|-----------|------|------------|------|
| P0-1 | Git 变更采集：staged/unstaged/deleted/renamed/untracked，默认 `base=HEAD`（§5.1、§12.1） | 工具只接受 `paths`；省略时传空数组，返回"0 变更"；CLI 只有 `--changed`；无 `base` | 新增 `changes/git.js`：`git status --porcelain -z` + `git ls-files --others --exclude-standard` + `git diff --name-status <base>`；解析 rename/delete/untracked；非 Git 回退显式 paths；通过 `ctx.subprocess` 或注入 runner（便于测试）；参数数组、不拼 shell | 中 |
| P0-2 | 符号级反向闭包 + barrel 折叠（§8.3） | 文件级 BFS；边已带 `names` 但未用于过滤；barrel 未折叠；无 `isBarrel` 标记 | 变更符号 → 首跳按 `names`/`*` 过滤 → barrel 透传并折叠统计 → 无符号时退文件级并标置信度；新增 barrel fixture | 中 |
| P0-3 | `TestPoint` 结构化输出（§9.2、§9.3、§14.3） | 只有 `questions`（question/evidence/kind），没有 title/category/priority/preconditions/steps/expectedResult/confidence | 新增 `schemas/test-point`；静态候选（契约/路由/样式/缺口）+ 生成方式按决策 B；validator 校验字段、证据、重复、上限 8 | 小（静态）/ 中（含 LLM） |
| P0-4 | 报告落盘与 `writeReport`（§12.1、§14.4） | 可输出 Markdown/JSON，但不落盘；工具无 `writeReport` | `reports/report-store`：`.dsh/impact/<analysisId>/{change-set,impact-report}.json + report.md`；路径白名单；默认 off | 小 |
| P0-5 | `base` / `mode` / 超时取消（§12.1、§16.1） | 无 `base`、`mode`、`writeReport`；无 AbortSignal / 超时；`maxNodes` 硬编码 | 参数透传；`exec.signal` 贯穿 walk/read/git；`limits.analysisTimeoutMs`；`quick` 跳过契约/测试点重活 | 小-中 |
| P0-6 | 配置 schema（§15） | 只读 `maxDepth/cache/cacheDir`；无 `Config` 导出与校验 | 按 §15 定义 `enabled/maxDepth/ignore/report/limits/cache/gate`，默认 `gate.mode=off`；schemastery 或手写校验 | 小 |
| P0-7 | 安全边界（§16.1） | `paths` 未限制在工作区内（可 `../` 逃逸）；未忽略 `.env`/密钥/证书；未接 Git | 解析后必须 `startsWith(root)`；拒绝绝对路径与 `..` 逃逸；敏感文件不索引、不进报告；Git 参数数组 | 小 |
| P0-8 | 每次分析保存基线快照（§6.2） | 契约差分依赖显式 `--snapshot`；缓存里已有上次 facts 却没用于 diff | 用缓存中的旧 facts 构造 before（含已删除/重命名文件），分析后更新；显式 snapshot 仍可覆盖 | 小 |
| P0-9 | **Vue 2 + webpack + Vuex**（2026-11-18 追加） | 只按 Vue 3 + Vite + Pinia 实现：无 Options API 数组 props、无 `$emit`/`$store`/`$router`、无 Vuex 与 webpack alias | 抽取：Vue 2 数组 props、`this.$emit`、`this.$store`、`Vue.component`；Vuex 模块键与 `dispatch/commit/map*` 使用点；工程：`vue.config.js`/`webpack.config.js` 的 alias、`tsconfig/jsconfig` paths；fixture 增加 Vue 2 工程 | 中 |

### 3.2 P1：首期可用版本前

| # | v1.0 要求 | 现状 | 需要改什么 |
|---|-----------|------|------------|
| P1-1 | 置信度分层 `confirmed/inferred/uncertain` + `evidence.source`（§2.4、§8.2） | 只有全局 `uncertainty`；影响项无置信度 | 每条影响/测试点带 `confidence`；guess 边 `inferred`、symbolRefs `uncertain`、静态 import `confirmed` |
| P1-2 | 测试缺口区分 `no-test` / `only-e2e`（§9.1） | 只有 `no-test` | 命中同名 e2e 但无闭包内测试时记 `only-e2e` |
| P1-3 | EvidenceContext 有界（§11.2，≈40 行） | 工具返回完整 Markdown，可能很长 | 默认渲染摘要（结论 + Top-N + 测试点 + 不确定项），完整报告走落盘 |
| P1-4 | 报告结构对齐 `ImpactReport`（§14.3） | 字段名不同：`changed/impact/tests/questions/stats.files`；缺 `changeSet/barrels/testPoints/elapsedMs/truncated` | 重命名/补字段，保持向后兼容的 CLI JSON |
| P1-5 | fixture 集（§17、§19.1） | 只有 `test/fixture` | 新增 `vue-contract`、`scss-impact`、`route-impact`、`barrel-exports` |
| P1-6 | `devflow-review` Skill（§12.4） | 无 | `ctx.skills.register` 注册轻量方法论（读报告、落实测试点、解释不确定项） |
| P1-7 | 离线金标准评估（§19.2） | 无 | 选 10–20 个真实 commit 人工标注，测召回/精确/证据关联率 |

### 3.3 P2：后置（M4 / M5）

- 会话台账 `ChangeLedger` / `sessionProjections`、工作区对账；
- `post-execute` 写后即时提示；
- `turn-stopping` 收尾闸门（v1.0 明确首期关闭；先 advise）；
- 测试命令观察与覆盖记录；
- Client 影响卡片 / 设置页；
- 斜杠命令（`/impact-analyze` 等，API 需按当前 DSH 版本确认）；
- Java Parser 与前后端 API 映射；
- 插件内直接调用 LLM（取决于决策 B）。

---

## 4. 与 v1.0 的"结构 / 选型"差距

| 维度 | v1.0 期望 | 当前 | 处理建议 |
|------|-----------|------|----------|
| 语言 | TypeScript（§4.3、§17） | 纯 JS（ESM，无构建） | 见决策 D：先保持 JS、按职责重组目录；TS 迁移单独排期 |
| 目录 | `adapter/core/changes/snapshot/parsers/extractors/llm/reports/lifecycle/schemas/utils` | 平铺 `src/*.js` + 单一 fixture | 新增 Git / 报告存储时顺带重组为 `changes/`、`reports/`、`schemas/`，逐步靠拢 |
| Vue SFC | `@vue/compiler-sfc` | 自研块切分（正则 + 深度扫描） | 见决策 A；先补拦不住的用例，再决定是否引入 |
| JS/TS | TypeScript Compiler API | 正则 + 轻量配对扫描 | 同上 |
| SCSS | `postcss` + SCSS parser | 正则 | 同上 |
| 测试 | 5 类 fixture + 单元/集成 | 1 个 fixture + 25 条单元/集成 | P1-5 |
| 里程碑命名 | M0–M5（§18） | README 里的 M1/M2（旧口径） | 从本文件起统一用 v1.0 的 M0–M5 |

---

## 5. 里程碑对照

| v1.0 阶段 | 状态 | 说明 |
|-----------|------|------|
| M0 API 探针与骨架 | **代码完成，待目标机器验证** | 入口/工具/命令/补丁就绪；按你的要求不在本机安装验证 |
| M1 静态证据层 | **完成** | Git 变更源、符号首跳 + barrel、Vue 2/Vuex/webpack、置信度、缓存、CLI、fixtures 已落地；深层符号/金标准评估归入 M3 |
| M2 手动分析闭环 | **完成** | `impact_analyze`（影响 + 测试点）、`devflow_commit`、`/devflow_commit`、确认、冲突现场、61 条测试 |
| M3 质量增强 | **部分** | 已做：only-e2e、规则测试点、删除契约、敏感/越界防护；未做：路由/Store 结构化差分、JS i18n 模块、真实样本评估、Java Parser 接口、报告历史 |
| M4 会话感知与建议闭环 | 未开始 | 台账/对账/写后提示/测试命令观察/advise 提示 |
| M5 体验与自动闸门 | 未开始 | 卡片/设置页/enforce/子代理/Java 映射 |

---

## 6. 已定决策（2026-11-18）

**A. 解析器路线：A1（已定）**

- 保持 JS + 正则，只对拦不住的场景局部增强；无构建、已有回归；类型级/复杂语法精度有限，作为后续升级项。
- A2（`@vue/compiler-sfc` + postcss）与 A3（TS Compiler API 全量）暂不启动。

**B. TestPoint：B4 单工具直接生成（已定，2026-11-18 晚修订）**

- 合并 `impact_analyze` 与校验工具：一次调用直接返回影响范围 + 自适应数量测试点（最多 8 条）。
- 测试点由证据驱动静态生成，返回前内部校验（字段/证据/数量），不合格条目直接丢弃，不再让用户跑第二个工具。
- 输出精简：只给结论、主要影响、建议先跑的测试、测试点、不确定项；不生成完整报告、不落盘。
- 不引入插件内 `ctx.llm` 调用。

**C. 首期节奏：手动闭环（已定）**

- 闸门 / 台账 / 写后提示整体移到 M4；本包只交付手动 `impact_analyze`（内含测试点生成）。

**D. 工程形态：保留 JS + 按职责重组（已定）**

- 不迁 TypeScript、不引入构建步骤；新增 Git / 报告存储 / schemas 时按 `changes/`、`reports/`、`schemas/` 重组目录。
- TS 迁移单独立项，不在本包。

**E. 报告目录：`.dsh/impact/<analysisId>/`（已定）**

- 默认 `report.defaultWrite=false`；只提示目录，不自动改 `.gitignore`。

**F. 验证与交付：只打包（已定，2026-11-18）**

- 不在本机安装 / 运行 DSH 验证；
- 打包前只做引擎单测、`node --check`、JSON/YAML 校验、tar 内容检查；
- 交付目录 + `.tgz`，安装与运行时验证由目标机器完成。

**G. 提交能力：独立 `devflow_commit`（2026-11-18 新增）**

- 提交信息固定为 `<type>#<id> <summary>`，type ∈ feature / change / bugfix；id 允许点号（如 `BASE3.2.1`）；summary 可自动总结。
- **提交前必须让用户选【是】【否】**：工具通过 `userQuestions` 弹出两项；选【是】才提交，选【否】不碰 git。
- 无法弹窗时返回 `needsConfirmation`，Agent 用 `ask_user_question` 询问，选【是】后带 `confirmed:true` 重试。
- 安全顺序：`fetch` → 本地 `commit` → `pull --rebase --autostash` →（可选）`push`。
- 冲突时**不自动解决、不中止**：保留 rebase 现场，返回冲突文件 + `commit.message`，由 Agent 解决。
- 返回信息必须包含提交信息、sha、分支、变更文件数；提交失败也回显拟提交信息。

**H. 斜杠命令（2026-11-18 新增）**

- `/devflow-review`：注入“调用 `impact_analyze` 分析当前变更并汇报”的提示；
- `/devflow_commit`：支持 `/devflow_commit 需求开发BASE3.2.1` 与 `/devflow_commit feature BASE3.2.1 [摘要]`；
- 提交命令把“总结变更 → 调用 devflow_commit”的提示注入会话，由 Agent 先总结；
- 编号允许点号（`BASE3.2.1`），长度 1~64；
- 仍需用户【是】【否】确认，命令本身不等于确认。

---

## 7. 当前状态与下一步

- 2026-11-18 晚：P0/P1 已落地（Git 变更源、符号级 + barrel、Vue 2 / Vuex / webpack、单工具测试点、配置、超时、安全、only-e2e、置信度）。
- **新增 `devflow_commit`**：自动总结 + `type#id` 规范消息 + fetch/rebase + 可选 push；冲突保留 rebase 现场并返回 `commit.message`，交由 Agent 解决。
- `impact_analyze` 已合并测试点生成与内部校验，输出精简；**不再提供**第二个校验工具、`writeReport` 或完整报告。
- 测试：71 条单测全绿（`analyze` / `vue2` / `git` / `report` / `commit` / `commit-tool` / `commit-command`）。
- 剩余：静态检查 + `pnpm pack` 打包交付；**不做本机 DSH 安装/运行验证**。
- 安装与运行时验证由目标机器完成；若 `ctx.tools.register` / `workingDirectory` 行为有差异，反馈后再修。

---

## 8. 开发变更记录

| 日期 | 变更 | 验证 |
|------|------|------|
| 2026-11-16 | v0.3 设计（前端优先）并入评审结论 | 设计文档 |
| 2026-11-16 | M1 引擎：抽取/解析/图/闭包/测试召回/CLI | 7 tests |
| 2026-11-16 | 自检修 12 类缺陷（TS props、注释伪 import、混合导入、导出别名、`export default` 签名、`defineEmits` 窗口、入口误判、快照 root 等） | 21 tests |
| 2026-11-16 | 增量事实缓存 + `impact_analyze` 工具壳 + bundle 元数据 | 25 tests，缓存 0/15 → 15/0 |
| 2026-11-17 | 用户提供 v1.0 设计（手动触发 + Hybrid 测试点，M0–M5） | 设计存档 |
| 2026-11-18 | 差距分析 + 本进度存档 | 25 tests 复跑通过 |
| 2026-11-18 | 实现 P0/P1：Git 变更源、符号级 + barrel、Vue 2 / Vuex / webpack、配置/超时/安全、自动基线、测试点生成 | 38 tests |
| 2026-11-18 | **单工具合并**：`impact_analyze` 直接输出影响范围 + 测试点，精简输出；删除校验工具与报告落盘 | 38 tests / 打包完成 |
| 2026-11-18 | 新增 `devflow_commit`：规范提交信息、自动总结、fetch/rebase/push、冲突现场交给 Agent | 44 tests |
| 2026-11-18 | 提交前增加用户确认【是】【否】；选【是】才提交，无法弹窗时走 `needsConfirmation` + `confirmed:true` | 48 tests |
| 2026-11-18 | 缺陷修复：敏感文件不进提交、rename 同时暂存旧路径、无改动不弹确认、删除文件生成 file-deleted 契约/测试点、推送/拉取失败回显正确 | 54 tests |
| 2026-11-18 | 版本 0.2.2 重新打包：`local-dsh-impact-scope-0.2.2.tgz`（约 68 KB） | tar 列表已核对 |
| 2026-11-18 | 包名更名：`@local/dsh-devflow`，插件 id `devflow`，展示名 DevFlow；工具名保持不变 | 54 tests |
| 2026-11-18 | 新增斜杠命令 `/devflow_commit`，支持 `需求开发BASE3.2.1` / `feature BASE3.2.1`，编号允许点号；命令注入总结提示后仍走确认 | 61 tests |
| 2026-11-18 | 工具/命令更名：`impact_commit` → `devflow_commit`；新增 `/devflow-review` 分析命令 | 62 tests |
| 2026-11-19 | 修复：skill 注册缺 `source` 导致加载报错；Git 子目录调用路径映射错误；工作目录优先取 `workingDirectory.get` | 63 tests |
| 2026-11-19 | 测试点改为测试用例结构：前置条件 + 3~4 步编号操作 + 2~3 条预期；最多 5 条 | 64 tests |
| 2026-11-19 | 取消改码后自动 review（仅手动/命令触发）；步骤结合引用方按钮文本、@click、弹窗 title、字段 label | 66 tests |
| 2026-11-19 | 提交流程改为先 fetch/rebase/stash 再 commit，避免远端 merge commit；冲突时保留 rebase 现场并提示 stash pop | 68 tests |
| 2026-11-19 | 诊断增强：0 变更时抛出具体原因（无变更/路径过滤/会话目录不匹配）；DEVFLOW_DEBUG 环境变量打印 getRoot 解析结果 | 68 tests |
| 2026-11-19 | Git 权限拦截改为明确报错而非静默返回空；测试点上限放宽到 8，有契约/样式/路由变更时不再生成泛化回归点 | 69 tests |
| 2026-11-19 | Git 变更采集改为 staged + unstaged + untracked（对齐 git status），不再依赖 base diff；0 变更提示更准确 | 70 tests |
| 2026-11-19 | 工具返回结果与渲染文本均携带插件版本号（`version` 字段 + `DevFlow vX.Y.Z` 前缀） | 70 tests |
| 2026-11-19 | 清理所有"3~6 条测试点"硬编码文案，统一改为"按需生成、最多 8 条"；涉及 prompt/skill/命令/文档 | 70 tests |
| 2026-11-19 | Git 被沙箱拦截时不再静默返回空结果，改为明确提示并引导手动传 paths；`/devflow-review` 命令也同步感知 sandboxBlocked | 70 tests |
| 2026-11-19 | 插件摘要页/详情页展示使用方式：`meta.description` 写入命令用法与权限提示，README 增加“使用方式”标题便于 fallback | 70 tests |
| 2026-11-20 | 测试点输出固定为四段式（标题 / 前置 / 步骤 / 预期），标签各占一行、条目间空行；prompt/skill/命令同步约束格式 | 70 tests |
| 2026-11-20 | 修复 Markdown 把单换行合并：标签前增加空行并保留硬换行，确保“前置/步骤/预期/依据”独立成段 | 70 tests |
| 2026-11-20 | 测试点内容相对标题缩进 4 空格、子项缩进 6 空格，多条之间加 `---` 分隔，提升层次与区分度 | 70 tests |
| 2026-11-20 | 提交命令支持“需求变更/需求修改/变更”等别名，兼容 `devflow-commit` 前缀与 `需求变更 BASE3.1.1` 空格写法 | 71 tests |
| 2026-11-20 | 版本 0.6.3 重新打包：`local-dsh-devflow-0.6.3.tgz`（约 78 KB） | tar 列表已核对 |
| 2026-11-18 | `pnpm pack` 产物：`local-dsh-impact-scope-0.1.0.tgz`（约 60 KB） | tar 列表已核对 |

---

## 9. 档案

- **设计**：[DESIGN-v1.0.md](DESIGN-v1.0.md)（从 `D:\下载\...v1.0.md` 原样复制，47,884 字节）
- **打包大纲**：[OUTLINE.md](OUTLINE.md)（2026-11-18，打包前确认稿）
- **打包产物**：[../local-dsh-devflow-0.6.3.tgz](../local-dsh-devflow-0.6.3.tgz)
- **旧设计**：[../impact-scope-plugin-design.md](../impact-scope-plugin-design.md)（v0.3，顶部已标注归档）
- **引擎与工具**：[../src/](../src/)、[../index.js](../index.js)、[../cordis.patch.yml](../cordis.patch.yml)
- **测试**：[../test/analyze.test.js](../test/analyze.test.js)、[../test/fixture/](../test/fixture/)
- **未安装**：profile 未被修改；安装命令（待确认）：
  `plugin_manager install_bundle target = D:\workspace\AI\dsh-plugins\impact-scope-plugin`

## 10. 已知限制（与 v1.0 一致或更保守）

- 正则抽取，不做 AST：复杂解构、跨行模板字符串伪 import、`import.meta.glob`、CSS-in-JS 不展开。
- 组件解析含"按文件名猜测"，已标 `component-guessed` 不确定项。
- 闭包文件级、barrel 未折叠（P0-2 修）。
- i18n 只识别 JSON 文案；`zh-CN.ts` 模块不算。
- 契约差分依赖快照；目前需显式 `--snapshot`（P0-8 修）。
- 样式无自动化测试是常态，只出人工核对问题。
- 不执行测试、不修改业务代码；插件未安装，以上均为本地引擎验证结果。
