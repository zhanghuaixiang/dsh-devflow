# ImpactScope —— DSH 代码变更影响分析与测试点生成插件

> **设计版本：** v1.0  
> **整理日期：** 2026-11-17  
> **产品定位：** DeepSeek Harness（DSH）原生插件  
> **首期目标：** 对 AI Agent 或开发者造成的代码变更进行影响面分析，生成有代码证据支撑的测试点  
> **首期技术范围：** Vue 3、JavaScript / TypeScript、SCSS；架构预留 Java 分析器  
> **首期交互：** 手动触发  
> **分析策略：** 静态分析 + LLM 语义分析（Hybrid）  
> **首期输出：** 影响分析报告 + 测试点；不生成测试代码、不自动执行测试

---

## 1. 设计结论

ImpactScope 不应只是一个 Prompt Skill，也不应一开始就做成一个复杂的自动化质量闸门。它应当是一个**拥有本地静态分析引擎、证据图谱、DSH 工具接口和可选生命周期增强能力的原生插件**。

综合原有 ImpactScope v0.3 文档和前序讨论，采用以下决策：

| 设计维度 | 最终决策 | 原因 |
|---|---|---|
| 产品形态 | DSH 原生插件 + 独立分析引擎 | 插件可接入 DSH 工具与生命周期；引擎可独立测试、CLI 调试 |
| 首期触发 | 手动触发 | 先验证分析质量，避免自动机制干扰开发 |
| 首期语言 | Vue 3 + JS/TS + SCSS | 与当前前端工程匹配，先做深 |
| Java 支持 | 架构预留，后续增加 Java Parser | 避免首期同时解决两套语言生态与跨端映射 |
| 分析方式 | 静态分析为事实基础，LLM 做语义推断 | 可追溯、可复现，减少模型臆测 |
| 影响粒度 | 文件 + 符号 + 契约 + Artifact | 比单纯文件级依赖更准确 |
| 变更来源 | 手动分析时以工作区快照为准；后续增加会话台账 | 手动模式不依赖 DSH 事件时序 |
| 测试产物 | 结构化测试点，附步骤、预期结果、证据 | 满足“改完代码知道该测什么”的核心目标 |
| 测试执行 | 不执行 | 测试命令仍由 Agent/开发者执行，保留现有审批与沙箱 |
| 报告保存 | 默认不写入仓库；用户显式要求时落盘 | 避免污染业务代码提交 |
| 自动闸门 | 后续阶段，先 advise 后 enforce | 先积累准确率、误报率和使用数据 |
| Client UI | 后续增强 | 首期先确保工具结果清晰、结构化、可复现 |

### 1.1 产品目标

每次代码变更后，帮助开发者回答：

1. **改了什么？** 哪些文件、符号、接口或配置发生变化？
2. **影响谁？** 哪些组件、模块、调用方、路由、Store、样式消费者可能受到影响？
3. **风险在哪？** 是否有契约破坏、入口变更、测试缺口或静态分析无法确认的动态关系？
4. **该测什么？** 应验证哪些正常、异常、边界、回归、权限和兼容性场景？
5. **依据是什么？** 每条影响和测试点能否追溯到文件、行号、符号或依赖链？

### 1.2 非目标

首期明确不做：

- 不证明代码语义正确，不承诺静态分析能发现所有运行时影响。
- 不自动修改业务代码，不修复问题。
- 不生成 Vitest/Jest/JUnit 等测试代码。
- 不自动执行测试、构建或任意 Shell 命令。
- 不把 LLM 推断当成静态事实。
- 不一开始实现强制收尾闸门。
- 不首期支持 React、Svelte、Python、Go 等其他语言。
- 不把完整依赖图塞进模型上下文。
- 不依赖特定 Agent 模型厂商的 API Key；优先复用 DSH 当前模型调用链。

---

## 2. 核心设计原则

### 2.1 证据优先

静态引擎负责提取可验证事实：文件变化、符号定义、引用关系、契约差异、路由、组件使用、测试文件和配置项。

LLM 负责解释证据、补充业务语义、组织测试场景。LLM 不得凭名称相似就断言存在调用关系。

每条影响关系应尽可能包含：

- 来源文件和行号；
- 目标文件和符号；
- 关系类型；
- 推导路径；
- 置信度；
- 是否为静态确认或语义推断。

### 2.2 符号级优先，文件级兜底

依赖传播以 `(file, symbol)` 为基本节点。无法解析符号时才退化到文件级，并在报告中标注原因和置信度。

### 2.3 双快照

对比变更前、变更后的文件事实：

- 影响面 = 改后引用方 ∪ 改前引用方；
- 删除、重命名和签名变化不能只看当前代码；
- 契约变化由符号/Artifact 差分判定，不依赖 diff hunk 是否重叠。

### 2.4 静态结果与语义结果分层

报告明确区分：

- `confirmed`：静态证据直接确认；
- `inferred`：基于证据的语义推断；
- `uncertain`：动态机制或解析限制导致无法确认。

### 2.5 失败开放

解析失败、超时、缓存损坏或不支持的语法不应卡住 Agent 回合。应返回部分结果、明确的不确定项和降级原因。

### 2.6 有界上下文

工具默认返回摘要、Top-N 影响项、关键测试点和不确定项。完整报告按需落盘，不把整个图谱交给模型。

### 2.7 不干扰开发者现有流程

首期只读分析，不改文件、不暂存、不提交、不执行测试。后续闸门也应默认建议模式，且有明确豁免机制。

---

## 3. 总体架构

采用**独立 Core + DSH Plugin Adapter + 可选生命周期模块**。

```text
┌────────────────────────────── DSH Host ──────────────────────────────┐
│                                                                      │
│  用户手动调用                                                       │
│      │                                                               │
│      ▼                                                               │
│  impact_analyze 工具                                                 │
│      │                                                               │
│      ▼                                                               │
│  ┌──────────────────── ImpactScope Plugin Adapter ───────────────┐  │
│  │ 参数校验 / 工作区识别 / 取消信号 / 输出适配 / 报告保存          │  │
│  └───────────────────────────┬───────────────────────────────────┘  │
│                              │                                      │
│  ┌───────────────────────────▼───────────────────────────────────┐  │
│  │                    ImpactScope Core                            │  │
│  │                                                                │  │
│  │ Change Collector → Snapshot Store → Parser / Extractors       │  │
│  │                                      │                         │  │
│  │                                      ▼                         │  │
│  │                              Symbol / Artifact Graph           │  │
│  │                                      │                         │  │
│  │                                      ▼                         │  │
│  │                              Impact Engine                     │  │
│  │                                      │                         │  │
│  │                       Contract Diff / Test Recall              │  │
│  │                                      │                         │  │
│  │                                      ▼                         │  │
│  │                              Evidence Context                  │  │
│  │                                      │                         │  │
│  │                       DSH Agent LLM Semantic Pass              │  │
│  │                                      │                         │  │
│  │                                      ▼                         │  │
│  │                         Test Point Validator                   │  │
│  │                                      │                         │  │
│  │                                      ▼                         │  │
│  │                         Reporter / JSON / Markdown             │  │
│  └────────────────────────────────────────────────────────────────┘  │
│                                                                      │
│  后续可选：session projection / post-execute hint / turn-stopping    │
└──────────────────────────────────────────────────────────────────────┘
```

### 3.1 模块职责

| 模块 | 职责 | 主要输出 |
|---|---|---|
| Plugin Adapter | DSH 工具注册、参数校验、取消、结果渲染 | ToolResult |
| Change Collector | 收集 Git/工作区变更、处理未跟踪文件 | ChangeSet |
| SnapshotStore | 维护当前事实和分析基线快照 | FileFacts、FactsDiff |
| Parser / Extractors | 解析 Vue、JS/TS、SCSS、JSON 等 | 符号、引用、Artifact |
| Graph Builder | 构建依赖图和契约关系 | ImpactGraph |
| Impact Engine | 符号级反向闭包、契约差分、规则推导 | ImpactResult |
| Test Recall | 找到受影响测试和测试缺口 | TestTargets、TestGaps |
| Evidence Builder | 精简并组织模型可用证据 | EvidenceContext |
| LLM Semantic Pass | 推断业务影响、补齐测试场景 | CandidateTestPoints |
| Validator | 校验测试点字段、证据、重复项和数量 | ValidatedTestPoints |
| Risk Rules | 按规则分级，不使用伪精确加权公式 | RiskResult |
| Reporter | 工具摘要、JSON、Markdown 报告 | ImpactReport |
| Lifecycle Extension | 后续会话台账、提示、闸门 | GateDecision |

### 3.2 为什么不把所有逻辑写在插件入口里

- Core 可以用 CLI 独立运行，方便 fixture 测试和调试。
- DSH API 变化只影响 Adapter，不影响分析算法。
- 可先验证分析结果，再接入复杂生命周期。
- 将来可以复用为 CI 工具、命令行工具或其他 Agent 插件。

---

## 4. 首期范围与技术路线

### 4.1 首期支持矩阵

| 文件类型 | 抽取内容 | 影响分析 | 首期 |
|---|---|---|---|
| `.vue` | script、template、style、props/emits、组件使用点 | 组件依赖、契约、页面使用方 | 必须 |
| `.js/.ts/.mjs/.cjs/.jsx/.tsx` | import/export、声明、调用、路由、Store、i18n | 模块依赖、符号引用、路由/Store/i18n | 必须 |
| `.scss/.sass/.css` | use/forward/import、变量、mixin、placeholder、选择器 | 样式消费者 | 必须 |
| `.json` | i18n 文案树、package、tsconfig paths | 缺键、依赖和别名变化 | 基础支持 |
| `.html` / `vite.config.*` | 入口、alias、构建配置 | 入口和构建影响 | 基础支持 |
| `.svg/.png` 等资源 | 文件引用 | 只追踪引用，不解析内容 | 基础支持 |
| Java | Controller、Service、Mapper、DTO、路由/API | 后续前后端映射 | 后续阶段 |
| React/Svelte/Python/Go | — | — | 暂不支持 |

### 4.2 首期不做的复杂语义

- auto-import / unplugin 的完整隐式组件注册：无法确认时标记 `uncertain`。
- `import.meta.glob` 的运行时展开。
- CSS-in-JS。
- SSR 专用分支。
- TypeScript 完整类型求值；首期只抽取可稳定获取的文本签名。
- 运行时反射、复杂动态注册和 DI 的完整求解。

### 4.3 技术选型建议

| 能力 | 建议 | 说明 |
|---|---|---|
| 插件语言 | TypeScript | 与 DSH 插件生态和前端解析工具匹配 |
| Git | Git CLI 子进程 | 兼容性好；参数数组执行，禁止拼接 Shell 字符串 |
| Vue SFC | `@vue/compiler-sfc` | 正确切分 SFC 块 |
| JS/TS | TypeScript Compiler API | import/export、AST、符号和位置抽取 |
| SCSS | `postcss` + SCSS parser | 变量、mixin、use/forward 等结构 |
| JSON | 原生 JSON parser | i18n、package、tsconfig |
| Java（后续） | JavaParser 或 Tree-sitter | 不用正则作为主要 Java 解析器 |
| 图结构 | 自研轻量邻接表 | 首期无需图数据库 |
| Schema 校验 | DSH 当前可用 Schema 库或独立校验器 | 以实际安装版本为准 |
| 缓存 | JSON 文件 + 内存 LRU | 原子写入、版本化 |
| 报告 | Markdown + JSON | 可审计、可复现 |

> DSH 插件 API、包名、工具定义和生命周期签名必须以用户本机安装版本的类型声明和示例为准。本文的架构是产品设计，不将未经当前环境编译验证的 API 代码当作可直接运行实现。

---

## 5. 变更采集与基线

### 5.1 首期变更口径

首期手动调用时，默认分析当前工作区相对 `HEAD` 的变更：

- staged；
- unstaged；
- deleted；
- renamed；
- untracked（必须单独采集）；
- 可选显式 `base` 或 `paths`。

建议采集步骤：

```bash
git rev-parse --show-toplevel
git status --short
git diff HEAD --no-ext-diff
git ls-files --others --exclude-standard
```

重命名、删除、未跟踪文件应通过 status 与差分组合处理，不可仅依赖 `git diff HEAD`。

### 5.2 后续会话台账

在首期手动分析稳定后，再加入 DSH 会话台账：

- 从写工具的 `tool/call` 推导变更路径；
- 通过工作区摘要/快照对账，补充 bash、子代理和外部编辑造成的变化；
- 跨回合累积未验证条目；
- 记录 `open / tested / waived` 状态。

会话台账用于自动化闭环，不是首期手动分析的前置依赖。

### 5.3 ChangeSet 数据结构

```ts
type ChangeSet = {
  id: string
  workspaceRoot: string
  base: string
  source: 'git-worktree' | 'session' | 'workspace' | 'mixed' | 'explicit'
  fingerprint: string
  weakFingerprint?: boolean
  createdAt: string
  files: Array<{
    path: string
    oldPath?: string
    changeType: 'added' | 'modified' | 'deleted' | 'renamed'
    category: 'source' | 'test' | 'style' | 'config' | 'i18n' |
              'asset' | 'build' | 'doc' | 'generated' | 'artifact'
    addedLines?: number
    deletedLines?: number
    language?: string
  }>
}
```

### 5.4 指纹

优先使用排序后的路径、变更内容哈希构造 SHA-256 指纹。没有 diff 时可使用文件内容哈希；再不行才使用 mtime + size，并标记弱指纹。

指纹只用于去重、留痕和报告复现，不作为安全闸门的唯一依据。

---

## 6. 文件事实、符号与双快照

### 6.1 FileFacts

```ts
type FileFacts = {
  path: string
  mtime: number
  size: number
  hash: string
  language: string
  isBarrel: boolean
  imports: Array<{
    specifier: string
    line: number
    kind: 'static' | 'dynamic' | 'require' | 'import-type'
    names: string[]
  }>
  reexports: Array<{
    specifier: string
    line: number
    names: string[] | '*'
  }>
  exports: Array<{
    name: string
    kind: 'function' | 'class' | 'const' | 'type' | 'default'
    startLine: number
    endLine: number
    signature: string
  }>
  declarations: Array<{
    name: string
    kind: string
    startLine: number
    endLine: number
  }>
  references: Array<{
    name: string
    kind: string
    line: number
    target?: string
    confidence: 'high' | 'medium' | 'low'
  }>
  artifactKeys: Array<{
    kind: 'route' | 'event' | 'tool' | 'command' | 'i18n' | 'store' | 'env'
    key: string
    line?: number
  }>
  testMarkers: Array<{ title: string; line: number }>
}
```

### 6.2 双快照

每次成功分析后，保存参与分析的文件事实快照。下次分析时对比：

- `changedFiles`；
- `addedSymbols / removedSymbols / changedSignatures`；
- `addedEdges / removedEdges`；
- `artifactKeyDiff`；
- 文件重命名映射。

影响面应同时检查新旧引用方。删除文件或符号后，旧引用方不能因为当前图中已不存在定义节点而消失。

### 6.3 符号签名归一化

首期采用可控的文本归一化：

- 去除注释和无意义空白；
- 保留参数数量、可选性、默认值、返回类型文本；
- 保留导出名、声明类型；
- 不声称完成 TypeScript 类型系统求值。

---

## 7. 前端静态抽取规则

### 7.1 Vue SFC

按顶层块切分：

- `<script>`；
- `<script setup>`；
- `<template>`；
- 一个或多个 `<style>`。

抽取：

- `defineProps`（对象形式和类型形式）；
- `defineEmits`；
- `defineExpose`；
- `defineOptions({ name })`；
- Options API 的 `components`；
- `app.component(...)`；
- 模板组件标签（PascalCase 与 kebab-case）；
- `:is` 动态组件；
- `v-slot`；
- `@event` 监听；
- `class` 类名；
- script 中的 import、调用和 API 使用。

组件解析优先级：

1. script import 绑定；
2. 局部 `components` 注册；
3. 文件名同名匹配；
4. 否则记为 unresolved（可能为全局组件或 auto-import）。

### 7.2 JS/TS

抽取：

- import/export、`export *`；
- 动态 `import()`、require；
- 函数、类、变量、类型声明；
- 可识别的调用关系；
- Vue Router 路由表：path、name、component、children；
- `router.push/replace`、`<router-link :to>`；
- Pinia `defineStore('id', ...)`、state/actions；
- `useXxxStore()` 使用点；
- i18n `t('a.b')`、`$t('a.b')`；
- `import.meta.env.VITE_*`；
- API 调用的 URL、HTTP method（静态可识别时）。

### 7.3 SCSS/CSS

抽取：

- `@use`、`@forward`、`@import`；
- `$variable`；
- `@mixin`；
- `%placeholder`；
- `@function`；
- `$var`、`@include`、`@extend` 使用点；
- class selector；
- `var(--custom-property)`。

解析约定：

- SCSS partial：`_name.scss`；
- 目录 `index.scss`；
- `@` 默认映射 `src/`，以静态可解析的 Vite alias 覆盖；
- `~` 只记录，不深入 node_modules。

### 7.4 JSON、入口与配置

基础识别：

- i18n JSON key；
- `package.json` dependencies、scripts；
- `tsconfig` paths；
- Vite alias、define；
- HTML 挂载入口；
- 环境变量键。

---

## 8. 影响关系图与推导

### 8.1 节点类型

```ts
type NodeKind =
  | 'file' | 'component' | 'function' | 'class' | 'method'
  | 'route' | 'store' | 'i18n-key' | 'style-token'
  | 'api' | 'test' | 'artifact'
```

### 8.2 关系类型

```ts
type EdgeKind =
  | 'imports' | 'reexports' | 'calls' | 'renders'
  | 'passes-prop' | 'listens-event'
  | 'navigates-to' | 'uses-store' | 'uses-i18n'
  | 'uses-style-token' | 'requests-api'
  | 'defines' | 'tests'
```

每条边带 `sourceLocation`、`confidence`、`evidence`。

### 8.3 符号级反向闭包

从变更符号开始，沿反向引用关系查找使用方：

1. 初始化 seeds：变更符号；无法识别符号时退化到变更文件导出项。
2. 查找直接引用方。
3. 遇到 barrel 时折叠转发，避免全仓误报。
4. 将别名引用映射回真实符号。
5. 继续 BFS，默认最大深度 3。
6. 达到节点上限时截断并记录 `uncertainty`。

输出分层：

- `direct`：直接使用变更符号的文件/符号；
- `transitive`：多跳影响路径；
- `entrypoints`：路由、应用入口、工具、命令、监听器等入口；
- `barrels`：折叠统计；
- `symbolRefs`：文本搜索补偿命中，必须标注为不确定证据。

### 8.4 前端专属影响规则

| 变更 | 影响推导 | 验证建议 |
|---|---|---|
| Vue 组件修改 | 模板使用点、import 方 | 组件测试、使用页面测试 |
| props 增删改名/必填变化 | 所有传参使用点 | 缺失必填、默认值、兼容性 |
| emits 改名/删除 | 所有监听方 | 父组件交互、事件参数 |
| 路由 path/name 变化 | push/replace、router-link、name 比较 | 路由跳转、刷新、回退 |
| Store id/state/action 变化 | store 使用点和解构处 | Store 与页面状态 |
| i18n key 删除/改名 | 所有翻译调用和语言文件 | 缺键、回退语言 |
| SCSS 变量/mixin 变化 | 直接消费者及 forward 链 | 受影响页面视觉核对 |
| 全局样式入口变化 | 入口链上的页面 | 视觉回归 |
| env/build 配置变化 | 构建入口和使用点 | 构建、环境配置 |

### 8.5 契约差分

| 类型 | 判定 | 风险倾向 |
|---|---|---|
| export-removed | 导出删除或改名 | 高 |
| signature-changed | 参数数量/可选性/返回类型文本变化 | 高 |
| default-changed | 默认参数/默认常量变化 | 中 |
| type-changed | type/interface/schema 变化 | 中 |
| artifact-removed | 路由名、事件名、命令名、工具名、i18n key 删除 | 高 |
| data-schema | migration/SQL/ORM schema 变化 | 高 |
| build | package/tsconfig/Vite 配置变化 | 单独评估 |
| refactor-only | 仅重构且引用均可解析 | 低 |

---

## 9. 测试召回与测试点生成

### 9.1 测试文件召回

首期识别常见约定：

- `*.test.{js,ts,jsx,tsx}`；
- `*.spec.*`；
- `__tests__/**`；
- `tests/unit/**`；
- `tests/e2e/**`；
- `cypress/e2e/**`；
- `*.stories.*`。

召回策略：

- 闭包内直接关联的测试：`mustRun`；
- 直接引用方相关测试：`shouldRun`；
- 测试标题命中变更符号、路由或 i18n key：`shouldRun`；
- 没有测试文件：记录 `no-test` 缺口；
- 只有 E2E 覆盖：记录 `only-e2e`。

首期只推荐测试文件，不自动运行命令。测试命令识别与执行覆盖观察属于后续闭环阶段。

### 9.2 测试点设计

测试点不是泛泛的“建议回归一下”，而是能够交给开发者执行的场景。

```ts
type TestPoint = {
  id: string
  title: string
  category:
    | 'normal' | 'exception' | 'boundary' | 'regression'
    | 'permission' | 'compatibility' | 'ui'
  priority: 'P0' | 'P1' | 'P2' | 'P3'
  preconditions: string[]
  steps: string[]
  expectedResult: string[]
  reason: string
  relatedFiles: string[]
  relatedSymbols: string[]
  evidence: Array<{
    file: string
    line?: number
    symbol?: string
    relation?: string
    source: 'static' | 'diff' | 'inference'
  }>
  confidence: 'high' | 'medium' | 'low'
}
```

### 9.3 生成流程

1. 静态引擎输出变更、影响链、契约差异、测试召回和不确定项。
2. Evidence Builder 按风险和相关性筛选证据。
3. DSH Agent 基于证据推断业务场景。
4. LLM 生成测试点：前置条件、步骤、预期结果、原因。
5. Validator 校验结构、证据引用、重复项、优先级和数量。
6. 无法绑定证据的推断应标为低置信度，或放入“待人工确认”，不能伪装成静态事实。

### 9.4 测试点覆盖维度

按变更类型选择，不要求每次机械地产生全部类别：

- 正常路径；
- 异常路径；
- 空值、边界值和极端输入；
- 回归场景；
- 权限与角色；
- 兼容性（旧调用方、旧数据、不同环境）；
- UI 状态（加载、空态、错误态、禁用态、交互状态）；
- 样式视觉核对。

### 9.5 数量与排序

- 默认最多输出 8 条测试点，避免噪声。
- 高风险契约变化优先。
- 同一根因的相似场景合并。
- 对没有自动化测试的样式变化，生成有限数量的人工视觉核对点。
- 报告必须列出未覆盖风险，不得为了凑数量编造测试点。

---

## 10. 风险分级

采用规则分级，不使用看似精确但缺少训练依据的加权公式。

| 等级 | 触发规则示例 |
|---|---|
| High | 导出删除、签名破坏、关键 Artifact 删除、数据结构变更；关键入口受影响且缺少对应验证；路由 path/name 删除或改名；i18n key 删除；全局 SCSS token 变化；组件 props/emits 契约变化且存在使用方 |
| Medium | 默认值变化、类型契约变化、传递影响面较大、存在无测试缺口、组件模板/样式变化、新增依赖、env 变量变化 |
| Low | 仅文档/测试/资源变化；可确认的纯重构；局部 scoped 样式微调且不涉及共享 token |

风险结果应包含命中的规则原文、证据和解释。特殊高危规则可升级等级，但不得仅凭 LLM 主观判断直接判定为 High。

---

## 11. LLM 协作与上下文控制

### 11.1 职责边界

| 静态引擎 | DSH Agent LLM |
|---|---|
| 文件和符号解析 | 业务语义解释 |
| import/export 和引用关系 | 判断可能受影响的用户流程 |
| 契约差分 | 推断兼容性测试场景 |
| 路由/Store/i18n/样式关系 | 补充边界和异常场景 |
| 测试文件召回 | 将证据转成可执行测试点 |
| 风险规则命中 | 对风险进行自然语言解释 |

### 11.2 EvidenceContext

不要把完整 AST 或整个依赖图交给模型。上下文建议包括：

- 变更摘要；
- 变更符号及签名差异；
- 直接影响项；
- 关键传递链；
- 入口与契约变化；
- 相关测试文件；
- 不确定项；
- 关键 diff 片段（严格限长）。

默认工具摘要控制在约 40 行以内；完整报告独立保存。Token 预算应配置化，并根据真实模型上下文调整。

### 11.3 LLM 输出约束

- 只根据提供的证据推断。
- 区分事实与推断。
- 不得声称静态分析未确认的调用关系为确定关系。
- 每条测试点必须引用至少一条证据；纯业务推断需标低置信度并说明依据。
- 不确定时提出待确认问题，不得补造业务规则。
- 输出必须通过 Schema 校验。

---

## 12. DSH 插件接口设计

### 12.1 首期工具

首期优先实现一个核心工具，避免过早拆分工具造成 Agent 调用复杂度。

#### `impact_analyze`

建议参数：

```ts
type ImpactAnalyzeArgs = {
  paths?: string[]
  base?: string
  targets?: string[]
  depth?: number
  mode?: 'quick' | 'full'
  writeReport?: boolean
}
```

语义：

- `paths`：显式指定分析文件；省略时分析当前工作区变更。
- `base`：指定比较基线，默认 HEAD。
- `targets`：前瞻分析目标文件/符号；与真实变更分析区分标识。
- `depth`：反向闭包深度，默认 3。
- `mode`：quick 做影响闭包和测试召回；full 增加契约差分、语义问题和完整测试点。
- `writeReport`：是否落盘，默认 false。

工具只读，不修改业务代码，不执行测试。

### 12.2 可选报告工具

当 DSH 工具输出机制不适合保存较大报告时，可增加：

- `impact_get_report`：读取最近报告；
- `impact_export_report`：将报告导出到指定安全目录。

首期也可以由 `impact_analyze` 在用户明确 `writeReport=true` 时直接保存，不必一开始就拆分。

### 12.3 斜杠命令

后续可以提供：

- `/impact-analyze`：分析当前工作区；
- `/impact-analyze staged`：只分析暂存区；
- `/impact-analyze --base main`：指定基线；
- `/impact-report`：查看最近报告。

注意：工具注册不等于自动注册斜杠命令。是否支持自定义命令及其 API，必须按当前 DSH 版本确认。

### 12.4 Skill 的位置

可以配套一个轻量 Skill（例如 `impact-review`），只负责教 Agent：

- 如何理解报告；
- 如何将测试点落实为验证步骤；
- 如何解释不确定项；
- 如何向用户汇报验证状态。

Skill 不承担文件解析、依赖计算或闸门功能。核心能力必须由插件工具和本地引擎实现。

### 12.5 DSH API 适配原则

原有 v0.3 文档基于本机 Inspect 结果记录了若干 API 事实。正式开发时仍需针对当前安装版本编译验证：

- `ctx.tools.register` 与工具定义；
- `ctx.sessionProjections.register`；
- `ctx.systemPrompt.section`；
- `agent/turn-stopping`；
- `tools/post-execute`；
- `ctx.skills.register`；
- `toolview`、`settings.section`。

不得把文档中的示意代码直接视为跨版本稳定 API。先做最小插件探针，确认类型、事件顺序和运行行为。

---

## 13. 后续自动化闭环设计

自动化是第二阶段能力，不作为首期交付前提。

### 13.1 阶段一：手动分析（首期）

用户显式调用 `impact_analyze`。插件读取工作区快照，输出影响范围和测试点。开发者自行决定是否执行测试。

### 13.2 阶段二：会话变更台账

增加 `ChangeLedger`，从 DSH 工具调用事件推导 Agent 写入记录，并通过工作区快照对账。

```ts
type LedgerEntry = {
  path: string
  firstSeq: number
  lastSeq: number
  turn: number
  state: 'open' | 'tested' | 'waived'
  waivedReason?: string
}
```

- `open`：已变更，尚未验证；
- `tested`：观察到相关测试命令执行；
- `waived`：显式豁免，记录理由。

台账只保存路径和状态，不保存源码内容。设置条目上限，超限时明确标记截断。

### 13.3 阶段三：写后即时提示

在写工具执行后，如果已缓存图谱显示该文件有较多直接消费者，则向 Agent 附加一条轻提示：

> 该文件被多个模块引用；收尾前建议运行 ImpactScope 分析影响面。

缓存冷、路径不明确或分析失败时直接跳过，不阻塞写操作。

### 13.4 阶段四：收尾闸门

建议先 `advise`，积累数据后再评估 `enforce`。

闸门触发条件必须同时满足：

1. 存在未验证的 `open` 变更；
2. 影响风险达到配置阈值；
3. 存在 `mustRun` 测试未被观察到执行；
4. 本回合尚未达到最大提示次数。

建议默认配置：

```ts
type GateConfig = {
  mode: 'off' | 'advise' | 'enforce'
  minRisk: 'medium' | 'high'
  maxSteersPerTurn: number
  analysisBudgetMs: number
}
```

**最终推荐默认值：** 首期关闭 Gate；后续上线时先 `advise`、`minRisk=high`、每回合最多提示 1～2 次。只有误报率、豁免率和补齐率达到团队可接受水平后才启用 enforce。

闸门不是拦截已经生成的最终答案，而是通过 DSH 支持的机制延长 Agent 回合、要求补充验证。具体行为必须在当前 DSH 版本实测。

### 13.5 测试执行观察的边界

插件不执行测试。后续可以观察 Agent 的 bash/pwsh 工具调用，识别 Vitest/Jest/Playwright/Cypress 等命令，并记录“是否观察到相关测试命令”。

这不等于测试通过证明：

- 命令成功返回不代表覆盖充分；
- 命令行路径匹配只是启发式；
- 报告应写“已观察到执行”，不要写“测试已证明安全”。

### 13.6 子代理

后续若支持会话台账，默认让子代理各自维护台账，或由主会话通过工作区对账补齐。具体策略需要验证 DSH 子代理的事件隔离和会话关系。首期不依赖子代理事件。

---

## 14. 报告格式

### 14.1 工具摘要

建议结构：

```text
ImpactScope：High | 变更 4 个文件 | 直接影响 7 项 | 测试点 6 条

主要影响：
- src/components/UserTable.vue：3 个使用方
- src/router/index.ts：2 个路由引用
- src/styles/_variables.scss：5 个样式消费者

契约变化：
- UserTable 的 `page-size` prop 默认值变化

建议验证：
- P0：用户列表分页与默认页大小
- P1：路由跳转和刷新
- P1：受影响页面视觉核对

不确定项：
- 1 处动态组件未能静态解析

完整报告：未落盘（可按需导出）
```

### 14.2 完整报告章节

1. 分析摘要；
2. 变更集和基线；
3. 风险等级与规则命中；
4. 变更符号和契约差分；
5. 直接影响项；
6. 传递影响链和入口；
7. 受影响测试与缺口；
8. 测试点（前置条件、步骤、预期结果、证据）；
9. 不确定项和扫描限制；
10. 指纹、耗时、缓存统计。

### 14.3 ImpactReport

```ts
type ImpactReport = {
  schemaVersion: 1
  changeSet: ChangeSet
  summary: string
  impact: {
    direct: ImpactItem[]
    transitive: ImpactItem[]
    entrypoints: ImpactItem[]
    barrels: Array<{ path: string; forwardedSymbols: number }>
  }
  contracts: ContractChange[]
  tests: {
    mustRun: TestTarget[]
    shouldRun: TestTarget[]
    gaps: TestGap[]
  }
  testPoints: TestPoint[]
  risk: {
    level: 'low' | 'medium' | 'high'
    rules: string[]
  }
  uncertainty: Uncertainty[]
  stats: {
    filesIndexed: number
    cacheHit: boolean
    elapsedMs: number
    truncated: boolean
  }
}
```

### 14.4 报告存储

默认不落盘。显式保存时建议：

```text
<workspace>/
└── .dsh/
    └── impact/
        └── <session-or-analysis-id>/
            ├── change-set.json
            ├── impact-graph.json
            ├── impact-report.json
            └── report.md
```

报告目录应加入 `.gitignore`，或由团队统一决定是否纳入版本管理。缓存默认放用户缓存目录，不写入仓库；`cacheDir` 可配置覆盖。

---

## 15. 配置设计

首期配置保持精简：

```ts
type ImpactScopeConfig = {
  enabled: boolean
  maxDepth: number
  ignore: string[]
  report: {
    defaultWrite: boolean
    maxListed: number
  }
  limits: {
    maxFiles: number
    maxFileBytes: number
    maxNodes: number
    analysisTimeoutMs: number
  }
  cache: {
    enabled: boolean
    cacheDir?: string
  }
  gate: {
    mode: 'off' | 'advise' | 'enforce'
    minRisk: 'medium' | 'high'
    maxSteersPerTurn: number
    analysisBudgetMs: number
  }
}
```

建议默认：

- `enabled = true`
- `maxDepth = 3`
- `report.defaultWrite = false`
- `gate.mode = off`
- `maxFiles = 20000`
- `maxFileBytes = 1 MiB`
- 忽略 `.git`、`node_modules`、`dist`、`build`、`coverage`、生成目录等。

高级选项后续再暴露，避免首期配置过多。

---

## 16. 安全、性能与失败处理

### 16.1 安全

- Git 子进程使用参数数组，不拼接用户输入到 Shell 命令。
- 所有路径规范化并限制在工作区根目录内。
- 忽略 `.env`、密钥、证书、私钥、凭据文件和敏感目录。
- LLM 上下文发送前执行敏感信息过滤。
- 不执行项目脚本、构建脚本或测试脚本。
- 不修改、暂存或提交任何文件。
- 大文件和超大 diff 按限制跳过并记录原因。
- 支持 AbortSignal 取消分析和子进程。
- 报告中不输出密钥内容。

### 16.2 性能

建议初始目标（需在真实仓库测量后调整）：

| 场景 | 初始目标 | 手段 |
|---|---:|---|
| 冷启动索引 | 2 万文件约数秒级 | 并发读、文件大小限制、分块处理 |
| 单文件增量更新 | 百毫秒级目标 | mtime + size + hash 缓存 |
| 热缓存分析 | 1 秒级目标 | BFS 深度/节点上限、邻接表 |
| 上下文 | 约 1.5k tokens 目标 | 摘要、Top-N、证据裁剪 |

不要为了追求指标牺牲准确性；性能数据应分别记录冷启动、热缓存和大仓库情况。

### 16.3 缓存

- 默认放用户缓存目录；
- 按 workspaceRoot 哈希隔离；
- 缓存包含 formatVersion、toolVersion；
- 临时文件写入后原子 rename；
- 损坏或版本不匹配时重建；
- 内存 LRU 控制工作区数量；
- 增量失效至少结合 mtime、size，关键场景使用内容 hash。

### 16.4 降级

| 情况 | 行为 |
|---|---|
| 不支持语言 | 文件级/字符串级有限分析，标记 language |
| 动态 import、反射、隐式注册 | 记录不确定项，不伪造边 |
| 解析失败 | 保留其他文件结果，列出解析错误 |
| 超时/超限 | 返回部分结果并标记 truncated |
| 非 Git 工作区 | 若显式 paths/targets 可用则继续，否则提示 |
| 缓存损坏 | 重建缓存 |
| LLM 不可用 | 返回静态影响结果，不生成语义测试点 |
| 报告写入失败 | 保留工具摘要并告知路径错误 |
| 用户取消 | 终止子进程，返回取消状态 |

---

## 17. 项目结构

```text
impact-scope/
├── package.json
├── tsconfig.json
├── README.md
├── cordis.patch.yml
├── src/
│   ├── index.ts                    # DSH 插件入口
│   ├── adapter/
│   │   ├── tool-register.ts
│   │   ├── config.ts
│   │   └── result-renderer.ts
│   ├── core/
│   │   ├── analyzer.ts
│   │   ├── impact-engine.ts
│   │   ├── graph-builder.ts
│   │   ├── contract-diff.ts
│   │   ├── risk-rules.ts
│   │   └── test-recall.ts
│   ├── changes/
│   │   ├── git-collector.ts
│   │   ├── change-set.ts
│   │   └── fingerprint.ts
│   ├── snapshot/
│   │   ├── snapshot-store.ts
│   │   ├── facts-diff.ts
│   │   └── cache-store.ts
│   ├── parsers/
│   │   ├── parser-interface.ts
│   │   ├── vue-parser.ts
│   │   ├── typescript-parser.ts
│   │   ├── scss-parser.ts
│   │   ├── json-parser.ts
│   │   └── java-parser.ts           # 后续
│   ├── extractors/
│   │   ├── route-extractor.ts
│   │   ├── store-extractor.ts
│   │   ├── i18n-extractor.ts
│   │   ├── api-extractor.ts
│   │   └── artifact-extractor.ts
│   ├── llm/
│   │   ├── evidence-builder.ts
│   │   ├── test-point-prompt.ts
│   │   └── output-validator.ts
│   ├── reports/
│   │   ├── markdown-renderer.ts
│   │   └── report-store.ts
│   ├── lifecycle/                  # 后续阶段
│   │   ├── change-ledger.ts
│   │   ├── projection.ts
│   │   ├── post-execute-hint.ts
│   │   └── gate.ts
│   ├── schemas/
│   │   ├── change.ts
│   │   ├── facts.ts
│   │   ├── impact.ts
│   │   └── test-point.ts
│   └── utils/
│       ├── path-utils.ts
│       ├── file-filter.ts
│       └── process.ts
└── tests/
    ├── fixtures/
    │   ├── vue-basic/
    │   ├── vue-contract/
    │   ├── scss-impact/
    │   ├── route-impact/
    │   └── barrel-exports/
    ├── changes/
    ├── parsers/
    ├── graph/
    ├── impact/
    ├── reports/
    └── integration/
```

---

## 18. 开发里程碑

采用小步交付，每阶段可独立验证和回退。

### M0：DSH API 探针与 Core 骨架

**目标：** 先确认真实插件接入方式，不在 API 假设上堆业务代码。

任务：

1. 检查本机 DSH 插件示例、类型声明和版本。
2. 创建最小插件，注册一个无副作用工具。
3. 验证工具参数、返回结构、错误处理、取消信号。
4. 确定插件打包、安装、启用和日志方式。
5. 初始化 Core 与 CLI 测试入口。

验收：插件能在当前 DSH 版本中安装并成功调用探针工具。

### M1：静态证据层（首期核心）

任务：

1. Git 变更采集，覆盖 staged/unstaged/deleted/renamed/untracked。
2. Vue SFC、JS/TS、SCSS、JSON 抽取。
3. 文件事实与双快照。
4. 符号级依赖图、barrel 折叠。
5. Vue 组件、props/emits、路由、Store、i18n、SCSS 消费者影响分析。
6. 测试文件召回。
7. CLI + fixtures。

验收：修改组件 props、路由、SCSS token 后，能够列出真实使用点、影响链和相关测试目标；重命名/删除后仍能找出旧引用方。

### M2：DSH 手动分析闭环（首期可用版本）

任务：

1. 注册 `impact_analyze`。
2. 将静态证据传给 DSH Agent。
3. 生成结构化测试点。
4. 校验测试点证据和 Schema。
5. 输出有界摘要。
6. 支持显式落盘 Markdown/JSON。
7. 完成取消、超时、错误降级。

验收：用户手动调用一次工具，得到风险、影响范围、测试点和不确定项；不修改项目文件、不运行测试。

### M3：质量增强

任务：

1. i18n key、Store、Artifact 差分完善。
2. 测试点去重和优先级优化。
3. 报告历史与读取。
4. 真实项目样本评估和误报修正。
5. 支持 Java 分析器的接口设计验证，必要时实现 Java AST 抽取。

验收：在选定 Vue 工程的真实变更样本中，影响链和测试点质量达到团队可用水平。

### M4：会话感知与建议闭环

任务：

1. ChangeLedger / session projection。
2. 工作区对账。
3. 写后即时提示。
4. 测试命令观察与覆盖记录。
5. `advise` 模式收尾提示。
6. 显式豁免和留痕。

验收：Agent 修改代码后能够识别未验证变更，并在适当时机给出建议；分析失败不影响回合。

### M5：体验与自动闸门

任务：

1. Client 影响卡片；
2. 设置页和索引状态；
3. `enforce` 模式（可选启用）；
4. 子代理策略；
5. Java 前后端 API 映射；
6. 评估是否支持更多框架。

验收：闸门可配置、可关闭、限次、有豁免，且不会因分析失败永久阻塞工作流。

---

## 19. 测试与评估体系

### 19.1 单元与集成测试

重点覆盖：

- Git staged / unstaged / untracked / rename / delete；
- Vue script setup 与 Options API；
- PascalCase / kebab-case 组件映射；
- props/emits 契约差分；
- barrel 转发与别名；
- SCSS partial / `@use` / `@forward`；
- 路由、Store、i18n key；
- 动态 import 和 unresolved；
- 双快照删除、重命名、签名变化；
- 超时、取消、缓存损坏；
- LLM 输出 Schema 不合格、证据缺失、重复测试点。

### 19.2 离线金标准评估

选择 10～20 个真实 commit：

1. 固定变更前后版本；
2. 人工标注真实受影响模块和测试；
3. 对照 ImpactScope 的 direct/transitive 结果；
4. 评估影响召回率、准确率；
5. 人工审查测试点是否可执行、是否有证据、是否重复。

可使用“回退源码变更、保留测试变更后运行全量测试”的方法辅助识别真实受影响测试，但需注意测试本身不完备，不能把测试失败集合视为完整真值。

### 19.3 关键指标

| 指标 | 说明 |
|---|---|
| 变更文件识别率 | Git 变更是否完整采集 |
| 直接依赖准确率/召回率 | 静态直接引用识别质量 |
| 影响面召回率 | 是否漏掉真实受影响模块 |
| 影响面精确率 | 是否产生大量无关模块 |
| 测试召回率@K | Top-K 推荐测试是否覆盖真实受影响测试 |
| 测试点可执行率 | 人工判断是否能按步骤完成 |
| 证据关联率 | 测试点是否绑定有效证据 |
| 不确定项披露率 | 无法静态确认的关系是否被标注 |
| P50/P95 耗时 | 性能表现 |
| 缓存命中率 | 增量分析效率 |
| 闸门豁免率 | 后续判断规则是否过严 |

首期建议把“证据关联率”和“变更采集完整性”设为硬指标；准确率目标必须用人工标注样本测量，不先承诺未经验证的百分比。

---

## 20. 风险与待验证事项

### 20.1 技术风险

1. **动态关系无法完整静态解析**：auto-import、动态组件、运行时注册、反射和 DI 都可能漏边。
2. **Barrel 与 monorepo 路径解析复杂**：必须先做真实工程 fixture。
3. **双快照的生命周期**：快照保留范围、清理策略和分支切换需要明确。
4. **LLM 测试点质量不稳定**：必须通过 Schema、证据和人工评估控制。
5. **DSH API 版本差异**：生命周期钩子和 UI 插槽必须本机验证。
6. **自动闸门可能干扰工作流**：后置实现，默认关闭或 advise。

### 20.2 开发前必须确认

- 当前 DSH 版本中插件入口、工具注册和插件安装方式；
- 工具执行上下文是否提供 AbortSignal；
- 工具结果 Schema 和渲染机制；
- `workspaceChanges` 的 payload 与提交时序；
- `sessionProjections` 的状态重放和子代理隔离；
- `agent/turn-stopping` 的实际触发语义；
- `tools/post-execute` 对原始结果的保留行为；
- Client toolview/settings 插槽的 props 结构。

这些事项不影响先做独立 Core 和 CLI，但影响后续生命周期集成。

---

## 21. 最终实施建议

不要一次性开发整份设计中的所有模块。最优路径是：

**第一步：用 1～2 天完成垂直切片。**

只做一个真实 Vue 工程场景：

1. DSH 成功调用 `impact_analyze`；
2. 插件读取 Git 变更；
3. 解析变更的 `.vue` 和 `.ts`；
4. 找到组件/符号的直接引用方；
5. 返回带文件和行号的结构化证据；
6. DSH Agent 根据证据生成 3～5 条测试点；
7. 保存一份 Markdown 报告。

**第二步：验证它是否真的比“直接把 Git Diff 交给大模型”更好。**

用相同的变更样本做对照，检查：

- 是否发现了 diff 中看不到的反向引用；
- 是否找到了旧调用方；
- 测试点是否更具体；
- 是否减少无依据的测试建议；
- 是否能解释每条测试点从哪里来。

**第三步：验证通过后扩展 Vue 专属契约和样式分析。**

优先顺序：

1. props/emits；
2. 路由；
3. Pinia Store；
4. i18n；
5. SCSS 变量和 mixin；
6. 测试召回；
7. 报告体验。

**第四步：再增加 Java 和 DSH 自动化闭环。**

Java 分析应通过统一 Parser 接口加入，重点支持 Controller → Service → Mapper 与前端 API 调用映射。会话台账、写后提示和收尾闸门则作为独立阶段，不与首期分析引擎耦合。

最终产品的核心价值不是“拦住 Agent”，而是**让每一次代码变更的影响范围可见、推导依据可查、测试任务可执行**。

---

## 附录 A：与原 v0.3 方案的整合说明

| 原 v0.3 内容 | 本版处理 |
|---|---|
| 前端优先（Vue/JS/TS/SCSS） | 保留为首期技术范围 |
| 会话台账 + 工作区对账 | 保留设计，后置到自动化阶段；首期用手动工作区快照 |
| 双快照差分 | 保留，作为核心引擎能力 |
| 符号级反向闭包、barrel 折叠 | 保留 |
| 契约差分 | 保留并扩展到测试点生成 |
| Artifact extractor | 保留路由、Store、i18n 等首期/后续抽取 |
| 测试召回与覆盖检查 | 测试召回首期做；执行覆盖观察后置 |
| 问题清单 | 融合为结构化测试点，仍保留待确认问题 |
| 风险规则分级 | 保留，不采用加权分数 |
| 收尾闸门 | 后置，先 advise 再考虑 enforce |
| 写后即时提示 | 后置 |
| 前瞻 targets | 保留为工具可选参数 |
| Client 卡片与设置页 | 后置 |
| 用户缓存目录 | 保留 |
| Java 分析 | 结合前序讨论纳入整体路线，但不挤入首期 |
| DSH 工具调用 + LLM 生成报告 | 作为首期主流程 |
| 手动触发、只生成测试点、不执行测试 | 作为首期明确产品约束 |

## 附录 B：术语

- **ChangeSet**：一次分析所涉及的代码变更集合。
- **FileFacts**：从文件静态抽取的结构化事实。
- **Snapshot**：某一时点的文件事实快照。
- **ImpactGraph**：文件、符号、契约和 Artifact 之间的关系图。
- **Reverse Closure**：从变更节点反向寻找所有引用方的依赖闭包。
- **Contract Diff**：变更前后公开契约或关键 Artifact 的差异。
- **Artifact**：路由名、事件名、工具名、命令名、i18n key、Store ID 等字符串或配置契约。
- **Test Recall**：根据影响关系召回可能相关的已有测试。
- **TestPoint**：带有前置条件、步骤、预期结果和证据的测试场景。
- **Ledger**：跨 Agent 回合记录变更及验证状态的会话台账。
- **Gate**：在 Agent 收尾时检查高风险变更是否完成必要验证的可选机制。
