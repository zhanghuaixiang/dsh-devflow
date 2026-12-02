# DevFlow 开发进度存档

- **存档日期**：2026-11-18
- **当前设计**：[DESIGN-v1.0.md](DESIGN-v1.0.md)（2026-11-17，用户提供，后续以它为准）
- **旧设计**：[../impact-scope-plugin-design.md](../impact-scope-plugin-design.md)（v0.3，已归档）
- **运行环境**：Windows / Node v24.21.0（DSH 内置运行时）/ DSH `D:\Soft\DeepseekHarness\resources\app.asar\dsh`
- **验证命令**：`node --test test/*.test.js` → **162 pass / 0 fail**（2026-12-01，批次 4 后）
- **安装状态**：**未安装到 DSH profile**；真实 `ctx.tools.register`、`ctx.get('workingDirectory')` 行为尚未在运行时验证
- **优化进行中**：多 agent 协作优化总览见 [OPTIMIZATION-REPORT.md](OPTIMIZATION-REPORT.md)，批次进度见文末「优化实施记录」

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

---

## 11. 优化实施记录（多 agent 协作优化，见 OPTIMIZATION-REPORT.md）

> 来源：2026-11-27 四个只读 subagent 分角色分析（主控 / analyst / developer / tester+reviewer）的汇总结论。
> 实施原则：各角色优化项之间不冲突；每项优化都服务于「交互高效、响应快」。

### 批次 0 · 零风险微修 ✅（2026-12-01 完成，150 pass / 0 fail）

| # | 改动 | 位置 | 状态 |
|---|------|------|------|
| 1 | 修 `,,` 双逗号数组空洞（系统提示多余空行） | [index.js](../index.js):39 | ✅ |
| 2 | rootPrompt 第 7 步补 **settle 兜底**（回填被拒/子卡 running 时先 settle 再回填，防父卡判定覆盖子卡结论） | [src/team.js](../src/team.js) rootPrompt | ✅ |
| 3 | rootPrompt 第 7 步措辞改为「收尾时确认每张子卡都有结论，漏的补上」，消除与第 5 步「边推进边回填」的矛盾 | 同上 | ✅ |
| 4 | P4 并行文案补「两个完成通知先后到达时，先到的先回填并播报，不等另一段」 | [src/team.js](../src/team.js) rootPrompt 并行段 | ✅ |
| 5 | 删 reviewer 的 readImage 挂载（无 shell 截不了图，审代码读图无场景；analyst/tester 的有据保留） | [cordis.patch.yml](../cordis.patch.yml) preset-devflow-reviewer | ✅ |
| 6 | tester bounds 措辞对齐事实：「不直接改源码与仓库文件（fixture 等临时文件走 shell 临时目录）」，替代与 shell 能力矛盾的「不写文件」 | [src/team.js](../src/team.js):71 | ✅ |
| 7 | `teamRootPrompt` 的 roles 缺省改为从 pipeline 推导（防「P2 标签 + 四角色清单」错配 prompt） | [src/team.js](../src/team.js) rootPrompt | ✅ |
| 8 | 补 `buildValidatedTestPoints` 三分支直接测试（空集直返 / 有效归一化 / 无效清空带错误） | [test/report.test.js](../test/report.test.js) | ✅ |
| 9 | 同步旧文案断言：P4 并行回填测试改锁新措辞 | [test/team.test.js](../test/team.test.js):380 | ✅ |

**验证**：`node --test test/*.test.js` → 150 pass / 0 fail（含 report 17 / team 40 / board-entry 9 / presets 全组）。

### 批次 1 · 引擎接线 ✅（2026-12-01 完成，151 pass / 0 fail）

analyst 与 tester 的能力缺口同一模式：impact_analyze 对所有 preset 可见（host 级注册，index.js:435 无 `when` 门禁；index.js:322-323 注释明说这两个角色合法需要它），但两角色的 persona/卡 prompt 均未提及引擎，都在手工做引擎已算好的事（反向依赖 / mustRun / testPoints）。本批把「能力就位、提示未接线」补齐。

| # | 改动 | 位置 | 状态 |
|---|------|------|------|
| 1 | analyst 预算行接线引擎：候选文件已知时先 `impact_analyze({ targets: [...] })` 一次拿反向依赖与测试召回，再抽读 2-3 个 inferred 边核实；引擎不可用/结果为空时回退 grep/glob | [src/team.js](../src/team.js) TEAM_ROLES analyst.budget | ✅ |
| 2 | analyst persona 补同义指令（系统提示与卡 prompt 权重一致） | [cordis.patch.yml](../cordis.patch.yml) preset-devflow-analyst persona | ✅ |
| 3 | tester persona 补「先调 impact_analyze（省略 paths，读 Git 工作区变更）拿 impact.mustRun 与 testPoints 作候选；引擎是静态召回，断言是否真能失败以实际执行为准」 | [cordis.patch.yml](../cordis.patch.yml) preset-devflow-tester persona | ✅ |
| 4 | tester budget 同步补半句 | [src/team.js](../src/team.js) TEAM_ROLES tester.budget | ✅ |
| 5 | tool 描述补 targets 例外：「以 targets 做开工前前瞻影响面分析不受此限」——原描述会吓退想用 targets 前瞻的 analyst | [src/tool.js](../src/tool.js):139 | ✅ |
| 6 | 补断言测试：analyst 卡 prompt 含 targets 前瞻与回退路径、tester 卡 prompt 含 mustRun 与静态召回兜底 | [test/team.test.js](../test/team.test.js) | ✅ |

**验证**：`node --test test/*.test.js` → 151 pass / 0 fail。

### 批次 2 · 角色瘦身与预算形态 ✅（2026-12-01 完成，154 pass / 0 fail）

developer 是唯一写权限+shell 角色，但挂载里混进了小改动场景用不上的工具（每个挂载都给冷启动会话加一份工具 schema），且验证深度文案与 budget 口径不一、预算是无形态的裸数字（analyst 34 步事故证明计划型约束遵守率更高）。

| # | 改动 | 位置 | 状态 |
|---|------|------|------|
| 1 | developer 删 tool-web（查文档由主控 fetch 后拼进 prompt，persona 补「不要自己上网」指引） | [cordis.patch.yml](../cordis.patch.yml) preset-devflow-developer | ✅ |
| 2 | developer 删 present（产出是文本汇报给主控；消除绕过主控直接向用户发半成品的出口） | 同上 | ✅ |
| 3 | developer todo 去 `allowParallelInProgress: true`（20 步预算角色线性推进，与「跑一次检查就收尾」冲突） | 同上 | ✅ |
| 4 | 验证分工统一：persona 改「跑一次冒烟级验证（≤2 条命令）……完整测试套件由测试角色跑」，与 budget 的「冒烟验证 ≤3 步」同向；tester 的完整验证定位不变 | [cordis.patch.yml](../cordis.patch.yml) developer persona | ✅ |
| 5 | developer 预算阶段化：「读 ≤5 步（可并行打包）、改 ≤8 步、冒烟验证 ≤3 步；任一阶段用超即停并向主控说明」 | [src/team.js](../src/team.js) TEAM_ROLES developer.budget | ✅ |
| 6 | 新增 YAML 断言测试：developer 不挂 tool-web/present、todo 不允许并行挂起；persona 与 TEAM_ROLES 契约一致性断言（引擎接线、验证分工同向） | [test/presets.test.js](../test/presets.test.js) | ✅ |
| 7 | 补不依赖 js-yaml 的文本守护：analyst/reviewer 无 shell/subagent、developer 无 web/present——消除 presets 测试整组静默 skip 时关键边界失去保护的问题 | 同上 | ✅ |

**验证**：`node --test test/*.test.js` → 154 pass / 0 fail。

### 批次 3 · 流程结构重构 ✅（2026-12-01 完成，152 pass / 0 fail）

本批把「同一份指令三处全文维护」（G2）与「需求原文全文写进每张子卡」（G4）从结构上拆掉：通用规则收敛到 liangshen persona 单一来源，角色产出契约住各角色 persona，子卡与根卡只留档位差异点；返工改为暖会话续聊。

| # | 改动 | 位置 | 状态 |
|---|------|------|------|
| B7 | rootPrompt 单一来源化：只留需求原文+notes+子卡清单+档位差异点；播报/拼结论/回填/settle 兜底/收尾 impact_analyze/返工上限**迁移**进 liangshen persona（迁移而非删除） | [src/team.js](../src/team.js) rootPrompt + [cordis.patch.yml](../cordis.patch.yml) liangshen persona | ✅ |
| B8 | 子卡 prompt 精简：需求原文不入子卡；outputs/bounds 移交 persona；subtaskPrompt 新签名 `(role, index, { notes, pipeline })` 只带使命+预算；rootPrompt 显式写「需求原文与上游结论由你在 dispatch prompt 里带入」 | [src/team.js](../src/team.js) TEAM_ROLES/subtaskPrompt/createTeamSubtasks | ✅ |
| B1 | 暖会话返工：返工优先 send_message 续聊原 developer 子 agent，仅原会话不可续才新开 subagent | [cordis.patch.yml](../cordis.patch.yml) 分派规则 + 派发手册 | ✅ |
| B2 | 返工 prompt 四段模板：①需求原文 ②首轮改动清单与验证结果 ③退回问题清单原文 ④只改清单内文件 | 同上 | ✅ |
| B3 | P4 tester 去轻量审核：subtaskPrompt 感知 pipeline，`rolesForPipeline(pipeline)` 含 reviewer 时才不追加 lightReview 段 | [src/team.js](../src/team.js) subtaskPrompt | ✅ |
| B4 | P2/P3 审核降级：`lightReview` 字段「轻量审核 ≤3 步：读一次 diff（与选测试并行，一次两用）+ 直接调用方 grep 各 1-2 次，1 条 [阻断] 即停」 | [src/team.js](../src/team.js) TEAM_ROLES tester + tester persona | ✅ |
| B5 | analyst 四段产出：「验收标准」→「测试要点」（引用引擎 testPoints），外加 ≤800 字交接块（结论+全部路径+待决策项） | [cordis.patch.yml](../cordis.patch.yml) analyst persona + [index.js](../index.js) 角色表/交接契约 | ✅ |
| B6 | tester 产出消费项：上游测试要点与引擎 testPoints 有出入时以实际执行为准，说明覆盖了哪些、放弃了哪些及原因 | tester persona + 派发手册 §4 | ✅ |
| B9 | skill 拆分：`devflow-team` 只留判档手册（触发条件/判档表/判定三步/三种入口/角色边界），新增 `devflow-team-dispatch` 派发手册（派发顺序/结论传递/回填/返工四段/收尾）；命令入口判档引用不变 | [index.js](../index.js) TEAM_SKILL_CONTENT + TEAM_DISPATCH_CONTENT | ✅ |
| B10 | 看板 notes 通道：卡片描述里 `--- DevFlow notes ---` 标记后为上游结论，board-entry `splitNotes` 解析后传 createTeamSubtasks 的 notes；无标记时整段算需求（向后兼容） | [src/board-entry.js](../src/board-entry.js) | ✅ |
| B11 | 删 analyst 的 tool-ask-user 挂载；persona 改「待决策问题写进交接块标『待用户决策』，主控汇总后统一问」；判档手册角色表同步 | [cordis.patch.yml](../cordis.patch.yml) analyst + [index.js](../index.js):153 | ✅ |
| 测试 | 子卡不带需求原文/产出清单断言、lightReview 按档位断言（P2/P3 有 P4 无）、P2/P4 退回门禁分档断言、notes 通道两条、persona 批次 3 契约（交接块/不提问/≤3 步/四段模板/settle）、skill 注册清单含 devflow-team-dispatch | [test/team.test.js](../test/team.test.js) / [test/board-entry.test.js](../test/board-entry.test.js) / [test/presets.test.js](../test/presets.test.js) / [test/commit-command.test.js](../test/commit-command.test.js) | ✅ |

**验证**：`node --test test/*.test.js` → 152 pass / 0 fail。

### 批次 4 · 可靠性加固 ✅（2026-12-01 完成，162 pass / 0 fail）

本批给多 agent 流水线补上失败与重入路径的可靠性：建卡幂等（重入复用不重复建）、失败落 failed（不留假 running）、Run 双击竞态防护、启动探针（宿主丢卡时自动降级）、主控止损手段（interrupt 1.5×）、developer git 白名单、回填轮次字段与工作区核对。

| # | 改动 | 位置 | 状态 |
|---|------|------|------|
| C1 | 建卡幂等：`createTeamSubtasks` 新增 `existingTasks` 参数，按角色标签（`trimTo(role.label, 32)`）匹配已有子卡，命中即复用（tasks 项带 `reused: true`）不重复建卡；board-entry 展开前用 `host.tasks.list()` 按根卡 id 过滤出已有子卡传入 | [src/team.js](../src/team.js) createTeamSubtasks + [src/board-entry.js](../src/board-entry.js) raiseAndRestart | ✅ |
| C2 | 失败落 failed：`markRootFailed`（best-effort `kind:'update'` patch `status:'failed'`）在 board-refused 与 run-refused 两条失败路径调用；失败消息引导幂等续建（同一根卡重入复用已建卡，不产生重复卡）。devflow_team 每次调用建新根卡，跨调用复用不成立，幂等只作用于同一根卡的续建 | [src/team.js](../src/team.js) execute + markRootFailed | ✅ |
| C3 | Run 双击竞态防护：board-entry gate 内同步读写 `raising` 中间标记——第二次 Run 按下时读到 raising:true 直接放行不展开；每条退出路径 `clearRaising()`，失败后可重按 | [src/board-entry.js](../src/board-entry.js) RAISING_MARK + 拦截器 | ✅ |
| C4 | 部分失败清理：展开半途抛错时，清理本次**新建**的卡（`reused !== true` 才删，复用卡保留），根卡标 failed；`board` 提升到 try 外使 catch 可达清理 | [src/board-entry.js](../src/board-entry.js) raiseAndRestart catch | ✅ |
| C5 | 启动探针：建卡后对比 `tasks` 列表与 `host.tasks.list()`，新建卡全部不在存活列表 → 判定宿主不保留 gate 内建的卡，说明显式原因、禁用拦截器（probeFailed 旗标，进程生命周期内后续 Run 不再拦截）、根卡标 failed、清理新建卡 | [src/board-entry.js](../src/board-entry.js) probe + onProbeFailure | ✅ |
| C6 | 主控止损：subagent-control 挂 `interrupt: true`；liangshen persona 写明只在**该阶段步数超出预算 1.5 倍仍无结论产出**时才可中断（提前打断是白付）；派发手册失控止损同步 | [cordis.patch.yml](../cordis.patch.yml) subagent-control + liangshen persona + [index.js](../index.js) 派发手册 | ✅ |
| C7 | developer git 白名单：persona 写明允许 git status/diff/log、git add <文件>、构建/测试/lint；禁止 commit/push/checkout/restore/reset/clean 与改 .git，版本回退类上报主控由用户决定 | [cordis.patch.yml](../cordis.patch.yml) developer persona | ✅ |
| C8 | 回填轮次字段：liangshen persona 收尾兜底扩展「回填 summary 末尾固定带『轮次：N』（N=该阶段开发轮次，返工一次为 2）」+「回填开发卡前先跑 git status 核对，summary 列的文件必须真在工作区变更里，对不上按 failed 回填并写明差异」；派发手册两条固定约定同步 | [cordis.patch.yml](../cordis.patch.yml) liangshen persona + [index.js](../index.js) 派发手册 | ✅ |
| 测试 | 建卡幂等两条（重入复用/同标签不双建）、失败消息幂等指引 + 同角色单卡断言、启动被拒根卡落 failed（fakeBoard 支持 update patch）、raising 竞态两条（gate 同步写标记/第二次 Run 不双建/完成清除）、部分失败清理、启动探针禁用拦截（fakeBoard 支持 delete）、persona 批次 4 契约（1.5×/轮次/git status/白名单禁令清单）、派发手册两条约定与止损 | [test/team.test.js](../test/team.test.js) / [test/board-entry.test.js](../test/board-entry.test.js) / [test/presets.test.js](../test/presets.test.js) / [test/commit-command.test.js](../test/commit-command.test.js) | ✅ |

**设计事实（批次 4 确认）**：devflow_team 无跨调用根卡查找——每次调用建新根卡，幂等复用只作用于同一根卡（board-entry 路径重入时按根卡 id 过滤已有子卡传入）。中断止损/轮次/git status 核对规则按 B7 单一来源住在 persona 与派发手册，rootPrompt 不重复。

**验证**：`node --test test/*.test.js` → 162 pass / 0 fail。

### 批次 5 · 开放项验证与 PROMPT_TEXT 收敛 ✅（2026-12-01 完成，164 pass / 0 fail）

本批不新增流水线功能，把优化报告 §5 的 1/2/3/5/6/7 六条开放项逐条对安装介质源码查证并落地结论：两条转为实施（§5-2 收敛、§5-7 注释），两条确认无需动作（§5-1/§5-5），两条到查证边界按「工具面契约+插件防御性行为」记录（§5-3/§5-6）。

| # | 结论 | 位置 | 状态 |
|---|------|------|------|
| V1（§5-1） | agent-loop `agents[]` 无硬步数上限（无 maxSteps/stepLimit/maxTurns/budget 字段）；persona 里的每段预算是纯 prompt 约束，唯一软上限钩子是 `agent/pre-step` reject（dsh-doc practices），本批不实施 | dsh-agent-loop 源码 + 报告 §5 | ✅ 记录 |
| V2（§5-2） | **已实施收敛**：`AssembleContext` 是 merge-extensible，dsh-agent 通过 `runtime-types.ts` declare-module 注入 `agent?: Agent`，且 `assembleContextFor` 保证每次模型步 assemble 都带 `{ agent, scope: agent }`；section.text 改为回调 `({ agent }) => 角色预设 ? '' : PROMPT_TEXT`，判别复用工具门控同一 `presetOfAgent` 单一来源（fail-open：查不到预设保留文本）。角色冷启动不再付编排规则 token | [index.js](../index.js) section 注册 + presetOfAgent | ✅ 实施 |
| V3（§5-3） | record-external-outcome 是 Host 的 task_board_manage 工具面动作，其 summary 处理（含传闻的 1000 字上限）实现不在安装介质内（全 dsh 树 grep 无此串），属查证边界；插件侧结论：回填 summary 是 prompt 约束的自由文本，建议防御性控制在 ≤1000 字内，派发手册已要求固定带「轮次：N」行 | Host 工具面契约 + 报告 §5 | ✅ 记录（不改代码） |
| V4（§5-5） | 确认风险：dsh-tool-pwsh `promoteOnTimeout` 默认 true，前台命令超时转后台 job 后必须 `job_output`（dsh-tool-jobs）才能收输出；tester 预设未挂 tool-jobs → 长测试套件超时后 tester 拿不到结果。persona 已写「如实报告环境问题」，会掩盖此场景。**本批不改**（给 tester 挂 tool-jobs 会扩大工具面，待与用户确认后单独批次处理） | dsh-tool-pwsh/tool-jobs README + tester 预设 | ✅ 记录 |
| V5（§5-6） | 插件侧不对称确认：chat 路径 `board.apply(randomUUID(), action, initiator=sessionIdOf(exec))`（team.js:487），board-entry 的 raiseAndRestart 与根卡 run 都不传 initiator；board.apply 缺省 initiator 时子卡 workspace 继承行为在 Host 侧（board 实现不在安装介质内），不可查证。现状可用（看板入口一直在跑），记录不对称，不改代码 | [src/team.js](../src/team.js) / [src/board-entry.js](../src/board-entry.js) | ✅ 记录（不改代码） |
| V6（§5-7） | **注释落盘**：四处 `applyPatch: false` 均补动机注释——apply_patch 是 whole-patch admission 但 commit 后不回滚（官方 README "Patch commits do not roll back"），partial 效果留盘且 unknown 结果需重读；write（整文件原子替换）+edit（唯一匹配字面替换）已覆盖写场景，写入口越少越可审计 | [cordis.patch.yml](../cordis.patch.yml) :104/:214/:281/:416 四处 | ✅ 实施 |
| 测试 | 新增 2 条：section 按 preset 收敛合同（角色 4 预设空文本、liangshen/standard/null 保留全文、text 必须是函数）+ 服务缺失 fail-open（agentPresets 缺失/agent undefined 保留全文） | [test/commit-command.test.js](../test/commit-command.test.js) | ✅ |

**验证边界说明（本批确认的查证方法论）**：Web GUI task board 的 Host 实现（`record-external-outcome`/`board.apply` initiator 缺省行为）不在安装介质内，grep 全 dsh 树无命中——不可查证 ≠ 不存在，结论一律按「工具面契约（README/工具 schema 措辞）+ 插件侧防御性行为」书写，不在文档中断言 Host 内部行为。

**验证**：`node --test test/*.test.js` → 164 pass / 0 fail（新增 2 条）。

### 批次 6 · unknown tool 纠错护栏 ✅（2026-12-02 完成，172 pass / 0 fail）

用户报告：调用 devflow-team 工具时频繁出现 `Error: unknown tool "skillskill"`。全链路查证（dsh-tools 源码）定位根因后实施两层修复。

**根因链路**（全部经 asar 源码逐行确认）：

1. 模型在 tool_call 里发出字面名 `skillskill`（`skill` 目录文案反复出现「调用 \`skill\` 工具」，专名相邻导致 LLM 把工具名拼进名字本身）；
2. 原样进入 `executeToolBatch`（batch.ts:66 `name: block.name`，无任何规范化/别名层）；
3. `createExecution` 对未注册名字**不拒绝**——pipeline.ts:126-128 注释明确「unknown tools retain dispatch-stage handling」，调用照常走 `tools/pre-execute` waterfall；
4. 直到 dispatch 阶段（pipeline.ts:277-278）才抛 `ToolNotFoundError` → 模型只看到裸的 `Error: unknown tool "skillskill"`，无任何纠正线索，可能连续数轮重试变体名。
5. 宿主无重映射面：`tools/execute` waterfall 契约「call identity remains immutable」（events.ts:21），`tools/post-execute` 同样重解析原名。

**修复一：pre-execute 纠错护栏**（可用的唯一扩展缝——unknown 名字仍会走 pre-execute）：

| 项 | 内容 |
|---|---|
| 拦截点 | `tools/pre-execute` waterfall：`executable()` 与 `get()` 双查均 undefined 才 deny（绝不低于管线自身解析面） |
| 反馈内容 | 「工具 X 不存在，本次调用未执行」+ 名字纪律 + skill 专属语法纠正（工具名单独一个 `skill`，skill 名进 name 参数）+ did-you-mean 候选（≤3 个：子串包含优先，编辑距离 ≤2 次之） |
| 建议范围 | 只从**调用方可见**清单算（`schemas(agent)`），不向不可见 skill 越权泄露 |
| fail-open | 服务缺失 / 查询抛错 / exec 变形 / 名字可经任一公开面解析 → 一律放行 `next()`；ctx 无 `on` 则静默不注册 |

位置：[src/unknown-tool-guard.js](../src/unknown-tool-guard.js)（`normalizeName` / `boundedEditDistance` 有界 O(width) / `similaritySuggestions` / `unknownToolMessage` / `registerUnknownToolGuard`），接线 [index.js](../index.js) `apply()` 首行。

**修复二：预防文案**：PROMPT_TEXT 增加一行工具调用纪律（name 字段逐字照抄、没有 `skillskill`/`skilltool` 这类名字、加载 skill 的正确语法），随批次 5 的 per-preset 回调机制只对非角色预设注入。

**测试**：新增 [test/unknown-tool-guard.test.js](../test/unknown-tool-guard.test.js) 8 条——normalize/editDistance 数学性质、建议排序与截断、skill 专属文案、放行/拦截、按可见清单算建议（不越权）、四路 fail-open、无 ctx.on 静默跳过。

**验证**：`node --test test/*.test.js` → 172 pass / 0 fail（新增 8 条）。

### 批次 7 · 双写名改写修复（skillskill 循环根治）✅（2026-12-02 完成，173 pass / 0 fail）

批次 6 部署后用户反馈重启 DSH 问题依旧。逐帧解码失败会话（session-ccb48b97，92 帧 zstd）证实：护栏 4 行纠正文案**每次都完整送达**模型（`你可能想调用的是：skill` 出现 36 次），但 `skillskill` 仍被调用 26 次、`globglob` 17 次——纠正反馈对该模型完全无效。交叉排查 all-ai-to-dsh 桥（trae/protocol.ts `normalizeToolCalls` 名字原样透传）排除本地改写，确认双写来自 trae 上游模型输出（gpt-6.1-sol via trae）：模型自认为调的就是 `skill`，所以纠正永远无效，且机械性地把**每个**工具名都双写。

**方案演进**：否决了别名注册方案（为双写名注册转发工具）——step toolSet 是步开始时的 admitted 快照（index.ts:284-295 `view()` 只回放 admitted 名单），中途注册的别名本轮 dispatch 查不到，且会污染下一轮所有 agent 的工具清单。最终采用**就地改写**：

| 项 | 内容 |
|---|---|
| 依据 | exec 对象在 `notifyResult` 前完全可变（pipeline.ts:410 才 `Object.freeze`）；dispatch 从 `exec.name` 重新解析注册表（pipeline.ts:277） |
| 触发条件 | 名字匹配双写模式 `^(x)\1$`（`skillskill`→`skill`、`globglob`→`glob`）**且**基础名经 `executable()`/`get()` 可解析（含 agent scope + step toolSet，不越权修复不可见工具） |
| 动作 | pre-execute 里 `exec.name = 基础名` 后放行 `next()`；随后的 dispatch 直接命中真工具，参数/输出校验与 render 全走真定义，模型看到的就是一次成功调用 |
| 边界 | 基础名不可见或不可解析 → 维持批次 6 的 deny 纠错反馈（对正常拼写错误仍然有效）；改写仅在模式+可解析同时成立时发生 |
| 代价 | 创建期捕获的可选 `projectContent` 回调被跳过（契约可选，绝大多数工具未定义）；无其他副作用 |

位置：[src/unknown-tool-guard.js](../src/unknown-tool-guard.js) `rewriteDoubledName`，接线不变（批次 6 的 pre-execute 监听内）。

**测试**：[test/unknown-tool-guard.test.js](../test/unknown-tool-guard.test.js) 更新——双写名改写断言（exec.name 落地为基础名）、基础名不可见时维持 deny 且不改写、半双写名仍走 did-you-mean；共 10 条护栏测试。

**验证**：`node --test test/*.test.js` → 173 pass / 0 fail。

### 批次 8 · developer 预设 tool-todo required 配置修复 ✅（2026-12-02 完成，173 pass / 0 fail）

用户报告 P2 根卡派发时子 agent 启动即被运行时配置错误阻断：`tool-todo` 缺少必填项 `allowParallelInProgress`，开发与测试两个子卡全部阻塞。

**根因**：批次 3 给 developer 做「todo 线性推进」收敛时，把 cordis.patch.yml 里 developer 预设的 `tool-todo` 条目改成了**裸挂载**（删掉了整个 config 块）——但 `allowParallelInProgress` 在 dsh-tool-todo 的 Config schema 里是 `z.boolean().required()`（src/index.ts:41-43，无 default），省略即插件加载失败「缺少必填项」。批次 3 的本意是 false（线性推进），正确写法是显式 `config: { allowParallelInProgress: false }`。

**为何测试没拦住**：既有断言是 `assert.notEqual(todo.config?.allowParallelInProgress, true)`——对 `undefined` 也放行，恰好漏掉「required 键被整行删掉」这种回归。断言已收紧为 `assert.equal(..., false)`，显式要求存在且为 false。

**排查覆盖**：全量核对 patch 里所有裸挂载工具的 Config schema——pwsh/bash/fs/jobs/skill/ask-user 全部字段带 `.default()`，fs-search 的 required 字段 `sampleOverCapGlobResults` 在全部 5 个挂载点都有显式配置；tool-todo 是唯一踩雷点。

| 改动 | 位置 | 状态 |
|---|---|---|
| developer 预设 tool-todo 补显式 `config: { allowParallelInProgress: false }`（含 required 语义注释） | cordis.patch.yml | ✅ |
| 断言收紧：notEqual(true) → equal(false)，防 required 键被删的回归 | test/presets.test.js | ✅ |

**验证**：`node --test test/*.test.js` → 173 pass / 0 fail。
