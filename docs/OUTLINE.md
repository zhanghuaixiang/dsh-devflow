# DevFlow 插件大纲（打包前确认稿）

- **版本**：v1.2（DevFlow 更名 · 单分析工具 + 提交工具）
- **日期**：2026-11-18
- **包名**：`@local/dsh-devflow`；插件 id `devflow`；分析工具 `impact_analyze`，提交工具 `devflow_commit`；命令 `/devflow-review`、`/devflow-commit`
- **依据**：[DESIGN-v1.0.md](DESIGN-v1.0.md)；已定路线 **A1（保留 JS + 正则，局部增强）**、**C（保留 JS，按职责重组目录）**
- **技术范围**：Vue 3（Vite + Vue Router + Pinia）**与 Vue 2（webpack + Vue Router 3 + Vuex）**，JS/TS、SCSS；Java 仅预留接口
- **提交能力**：`devflow_commit` 自动总结 + 规范提交信息 + fetch/rebase（可选 push）；冲突保留 rebase 现场并列出文件，由 Agent 解决
- **本包定位**：v1.0 的手动分析闭环，收敛为**一个分析工具直接给影响范围与测试点**，外加一个显式提交工具
- **验证方式**：不在本机安装/运行 DSH 验证；打包前只做引擎单测与静态检查

---

## 1. 一句话定位

在 DSH 里调用一次，直接拿到**改动的波及范围**和**可执行的测试点**——不生成报告、不跑测试、不改代码、不拦回合。

---

## 2. 适用 / 不适用

### 适用

- **Vue 3 + Vite + Vue Router + Pinia + SCSS**；
- **Vue 2 + webpack（Vue CLI）+ Vue Router 3 + Vuex + SCSS**；
- Agent 改完代码后的自查、提交前确认回归范围；
- 计划阶段先看"改这里会波及什么"（`targets` 前瞻）。

### 不适用

- 非 Git 且不提供 `paths` / `targets` 的工作区（会明确报错，不猜）；
- React/Svelte/Python/Go/Java（Java 仅预留接口）；
- 需要完整审计报告、历史报告、自动闸门的场景（后续阶段）。

---

## 3. 能力清单

### 3.1 变更发现

| 能力 | 说明 | 状态 |
|------|------|------|
| Git 工作区变更（默认） | `git status` + `git diff <base>` + untracked；覆盖 staged / unstaged / deleted / renamed / untracked | 本包补 |
| `base` 基线 | 默认 `HEAD`；可传 `main` / commit / 分支 | 本包补 |
| 显式 `paths` | 跨会话、非 Git、只看指定文件 | 已有 |
| `targets` 前瞻 | 尚未修改、准备修改的文件 | 已有 |
| 工作区限定 | 路径必须落在会话工作区内；拒绝 `..` / 绝对路径逃逸 | 本包补 |
| 敏感文件忽略 | `.env*`、密钥、证书、凭据不索引、不输出 | 本包补 |

### 3.2 影响分析

| 能力 | 说明 | 状态 |
|------|------|------|
| 符号级首跳 + 文件级兜底 | 变更导出 → 只追引用该符号的边；无符号信息时退文件级 | 本包补 |
| barrel 折叠 | `export * from` 透传，报告只给一行统计 | 本包补 |
| 组件使用点 | 模板标签、props 传入、events 监听；import → 局部注册 → 文件名猜测 | 已有 |
| Vue 2 组件 | Options API 数组 props、`this.$emit`、`this.$store`、`this.$router`、`Vue.component` | 本包补 |
| Store（Pinia） | `defineStore('id')`、`useXxxStore()` | 已有 / 使用点本包补 |
| Store（Vuex） | `Vuex.Store`、modules、state/mutations/actions/getters 键；`dispatch/commit/map*` 使用点 | 本包补 |
| 路由 | `router.push/replace`、`<router-link :to>`；路由文件整体升级风险 | 已有 |
| i18n | `t('key')` / `$t('key')`（含模板）；key 增删差分 | 已有 |
| SCSS | `@use/@forward/@import` 消费者、`$变量`/`@mixin`/`%占位符` 差分 | 已有 |
| 工程别名 | Vite alias；Vue CLI / webpack `vue.config.js`/`webpack.config.js`；`tsconfig/jsconfig` paths | 本包补 |
| 置信度 | `confirmed / inferred / uncertain` | 本包补 |

### 3.3 契约差分（before / after）

| 类型 | 判定 |
|------|------|
| 导出删除 / 签名变化 | 符号差分（参数、可选性、返回类型文本） |
| props 必填化 / 新增必填 / 删除 | 对象、类型、命名 interface、数组形式、Options API |
| emits 删除 | `defineEmits` / `emits:` / Vue 2 `$emit` 调用 |
| Vuex 成员/模块删除 | state / mutations / actions / getters / modules 键差分 |
| SCSS 变量 / mixin 变化 | 定义值与名称差分 |
| i18n key 删除 | 文案树差分 + 使用点 |
| 自动基线 | 用上次分析缓存作为 before，无需手动快照 |

### 3.4 测试召回（只推荐，不执行）

- 闭包内测试：`mustRun`，按图距离排序；
- 引用方测试 / 同名匹配（含 `*.stories.*`）：`shouldRun`；
- 缺口：`no-test` / `only-e2e`；
- 只给文件清单，不给执行命令、不执行。

### 3.5 测试点（本包核心输出）

工具**直接生成** 3~5 条测试点，按测试用例结构输出：

步骤优先取**引用方代码里的真实交互**：按钮/链接文本、`@click` handler、弹窗 `title`、字段 `placeholder`/`label`；没有交互证据时退化为页面级回归步骤。

| 字段 | 说明 |
|------|------|
| `title` | 具体场景，如"Card 新增必填 prop title" |
| `priority` | `P0`（契约破坏）/ `P1`（回归）/ `P2`（视觉） |
| `preconditions` | 前置条件（环境、入口、状态） |
| `steps` | 3~4 步编号操作，可直接照做 |
| `expectedResult` | 2~3 条可观察的预期 |
| `evidence` | `file`（+ 可选 `line`、`symbol`） |
| `confidence` | `high / medium / low` |

生成来源：契约变化 → 具体测试点；无契约时覆盖路由、样式消费者、测试缺口。测试点在返回前会做一次内部校验（字段、证据文件存在、数量上限），不合格的条目直接丢弃，不报错打扰用户。

### 3.6 输出（精简，不落盘）

一次调用只返回：

- **一句话结论**：风险、变更文件数、影响处数、测试点条数；
- **主要影响**：最多 6 个文件 + 关系 + 是否推断；
- **建议先跑**：最多 4 个测试文件；
- **测试点**：按实际变更自适应生成（最多 8 条，有契约/样式/路由变更时不补泛化回归点）；
- **不确定项**：数量 + 最多 2 条原因。

不提供：完整 Markdown 报告、`writeReport`、报告目录、第二个校验工具。

### 3.7 工程能力

| 能力 | 说明 | 状态 |
|------|------|------|
| 事实缓存 | `mtime+size` 失效、原子写、版本校验、用户缓存目录 | 已有 |
| 配置 | `maxDepth/ignore/limits/cache/base`（本包不含 gate） | 本包补 |
| 超时 / 取消 | `analysisTimeoutMs` + `exec.signal` | 本包补 |
| 失败开放 | 解析失败/超时返回部分结果 + 不确定项 | 本包补 |
| CLI | 不装 DSH 也能调试：`node src/cli.js ...` | 已有 |

### 3.8 提交（devflow_commit，独立工具）

| 能力 | 说明 |
|------|------|
| 提交信息 | `<type>#<id> <summary>`；`type ∈ feature / change / bugfix`，`id` 为 1~64 位字母/数字/点/下划线/短横线（如 `BASE3.2.1`） |
| 用户确认 | 提交前弹出【是】【否】；选【是】才执行 git；无法弹窗时返回 `needsConfirmation`，由 Agent 用 ask_user_question 询问后带 `confirmed:true` 重试 |
| 自动总结 | 省略 `summary` 时，根据变更文件与契约生成 ≤72 字摘要 |
| 拉取 | 先 `fetch`；`stash` 本地改动 → `rebase` 远端 → `stash pop` → 再 `commit` |
| 冲突 | **保留 rebase 现场**并返回冲突文件；由 Agent 解决（编辑 → `git add` → `git rebase --continue` → `git stash pop`），放弃则 `git rebase --abort && git stash pop`；不会产生 merge commit |
| 返回信息 | 成功/冲突/预演都会带 `commit.message`、sha、分支、变更文件数 |
| 推送 | `push=true` 时，rebase 成功后 `git push` |
| 预演 | `dryRun=true` 只返回提交信息，不执行 add/commit |
| 范围 | 默认提交全部变更；`paths` 可限定文件 |

安全顺序：`fetch` → `stash` → `rebase` → `stash pop` → 本地 `commit`（不丢改动）→（可选）`push`。冲突时保留 rebase 现场，由 Agent 解决；工具不删除或改写文件内容，也不会产生 merge commit。

---

## 4. 使用方式

### 4.1 安装（本机不验证，只打包）

```text
Plugins 面板 → 本地目录安装
或 plugin_manager: install_bundle target = <impact-scope-plugin 绝对路径>
```

安装后行为需在目标机器验证：工具是否出现、结果是否渲染、cwd 是否正确。

### 4.2 唯一工具：`impact_analyze`

| 参数 | 类型 | 说明 |
|------|------|------|
| `paths` | string[] | 显式指定变更文件；省略则用 Git 工作区变更 |
| `base` | string | Git 基线，默认 `HEAD` |
| `targets` | string[] | 前瞻分析目标（与 `paths` 二选一） |
| `depth` | 1–4 | 反向闭包深度，默认 3 |

调用后**不需要再调用其他工具**；结果里已有测试点。

### 4.3 典型用法

1. **改完自查（默认）**
   "改完了，帮我看影响面并给测试点。"
   → 无参调用（Git 变更）→ 直接返回影响范围 + 测试点。

2. **只看指定文件**
   "只看 `src/styles/_vars.scss` 和 `src/components/Button.vue`。"
   → `paths: [...]`。

3. **改之前先看波及面**
   "我准备把 `fetchUser` 改成返回 `User | null`，先看会影响谁。"
   → `targets: ["src/stores/user.ts"]`。

### 4.4 配置示例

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

本包不含 `gate`（自动闸门后续阶段）。

### 4.5 CLI（引擎调试）

```bash
node src/cli.js --root . --changed src/components/Button.vue --json
node src/cli.js --root . --changed src/styles/_vars.scss --no-cache
node src/cli.js --root . --changed src/router/index.js
```

### 4.6 输出样例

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

---

3. [P2] Button.vue 视觉核对

    前置：共享样式变量发生变化

    步骤：

      1) 打开受影响页面
      2) 对比颜色、圆角、间距、阴影
      3) 切换深色主题并缩窄窗口

    预期：

      - 样式与设计预期一致
      - 深色/窄屏无布局回归

不确定项：1 条（动态组件未解析）
```

### 4.7 提交：`devflow_commit`

| 参数 | 类型 | 说明 |
|------|------|------|
| `type` | `feature` / `change` / `bugfix` | 必填：需求开发 / 需求修改 / 缺陷修复 |
| `id` | string | 必填：需求编号（1~64 位字母/数字/点/下划线/短横线，如 `BASE3.2.1`） |
| `summary` | string | 可选；省略时自动总结改动 |
| `paths` | string[] | 可选；只提交这些文件，默认全部 |
| `pull` | boolean | 提交后是否 `pull --rebase`，默认 true |
| `push` | boolean | rebase 成功后是否 push，默认 false |
| `dryRun` | boolean | 只回显提交信息，不询问、不执行提交 |
| `confirmed` | boolean | 用户已选【是】；仅在无法弹确认时由 Agent 传入 |

流程：`fetch` → `stash` 本地改动 → `rebase` 远端 → `stash pop` → 本地 `commit` →（可选）`push`；**提交前先让用户选【是】【否】**。
发生冲突：保留 rebase 现场，返回 `conflicts` + 解决步骤；由 Agent 解决（编辑 → `git add` → `git rebase --continue` → `git stash pop`），放弃则 `git rebase --abort && git stash pop`。**不会在远端产生 merge commit**。

示例：

```text
提交成功：a1b2c3d feature#10086 更新 3 个文件（Button.vue、Home.vue 等）（props 变更）
提交信息：feature#10086 更新 3 个文件（Button.vue、Home.vue 等）（props 变更）
分支：feature/login｜文件：3 个
已 rebase 到 origin/feature/login
```

### 4.8 斜杠命令

**`/devflow-review`**

```text
/devflow-review
```

命令把“调用 `impact_analyze` 分析当前 Git 变更并汇报影响范围、测试点”的提示注入会话，不直接产出报告文件。

**`/devflow-commit`**

```text
/devflow-commit 需求开发BASE3.2.1
/devflow-commit 需求变更 BASE3.1.1
/devflow-commit feature BASE3.2.1
/devflow-commit feature BASE3.2.1 新增分页
```

解析规则：

- 中文类型可直接粘连编号：`需求开发BASE3.2.1`；也可用空格（如 `需求变更 BASE3.1.1`）；
- 支持 `需求变更` / `需求修改` / `变更` 等别名映射到 `change`；
- 英文类型：`feature BASE3.2.1`，大小写不敏感；
- 编号允许点号（`BASE3.2.1`）、下划线、短横线，最长 64；
- 编号后的剩余文本作为摘要提示；省略时由 Agent 总结。

流程：命令把“总结变更 → 调用 `devflow_commit`”的提示注入会话 → Agent 总结要点并调用工具 → 仍弹【是】【否】确认 → 选【是】提交 → 拉取/rebase（可选 push）。

---

## 5. 打包内容

```text
impact-scope-plugin/
├── package.json            # bundle 声明、files、无构建
├── index.js                # DSH 入口：两个工具、两个命令、常驻规则、skill
├── cordis.patch.yml
├── locale/{en,zh}.json
├── README.md
├── docs/{DESIGN-v1.0.md, PROGRESS.md, OUTLINE.md}
├── src/                    # 引擎 + 工具 + CLI（JS，无构建）
└── test/                   # fixture 与单测（不参与运行时）
```

产物：目录 + `pnpm pack` 的 `.tgz`；不含 `node_modules`、缓存、临时文件。

---

## 6. 本包边界（对照 v1.0）

| 阶段 | 本包 |
|------|------|
| M0 探针 | 代码就绪；**不本机验证**，安装后由你验证 |
| M1 静态证据 | 本包补齐 Vue 2 / Vuex / webpack、Git / 符号级 / barrel / 置信度 |
| M2 手动闭环 | 收敛为单分析工具（影响范围 + 测试点）+ 显式 `devflow_commit` |
| M3 质量增强 | 部分：only-e2e、测试点生成、fixtures；评估后置 |
| M4 会话感知 | 不含 |
| M5 UI / 闸门 / Java | 不含 |

---

## 7. 打包前实现清单

单工具改造：测试点内置生成 + 内部校验、精简输出、去掉校验工具与报告落盘。
提交能力：`devflow_commit`（自动总结、规范消息、fetch/rebase/push、冲突现场交给 Agent）。
静态能力：Git 变更源、符号级 + barrel、Vue 2 / Vuex / webpack alias、自动基线、置信度、only-e2e、安全边界、配置、超时取消。
fixtures：Vue 3、Vue 2、barrel。

---

## 8. 验收（不做 DSH 本机验证）

1. 引擎单测全绿（Git / Vue 2 / Vuex / barrel / 测试点 / 提交 / 确认 / 命令）——**71 pass / 0 fail**；
2. `node --check` 全部 JS；`package.json` / `cordis.patch.yml` / locale JSON 合法——**通过**；
3. `pnpm pack` 后检查 tar 列表，无多余文件——**通过**；
4. CLI 在 fixture 上跑通（引擎行为，不涉及 DSH）——**通过**；
5. 文档齐备：安装、参数、配置、限制、回退。

**打包产物**：`local-dsh-devflow-0.6.3.tgz`（含 `index.js` / `src` / `cordis.patch.yml` / `locale` / `docs` / `README`）。

---

## 9. 已知限制

- 正则抽取（A1）：复杂解构、跨行模板字符串、`import.meta.glob`、auto-import、CSS-in-JS 不展开，只记不确定项；
- 符号级只做首跳 + barrel 折叠，深层仍是文件级；
- Vue 2：`mixins`、`$refs`、filters、运行时 `Vue.component`、Vuex `registerModule` 不求解；`dispatch(变量)` 只标不确定项；
- Vuex 模块名与文件不做图边，靠字符串使用点 + 文件 import 边补偿；
- webpack alias 只解析静态可读的 `resolve.alias`；`chainWebpack`、函数式配置不执行；
- 测试点由规则 + 证据生成，不是 LLM 语义推断；Agent 可在对话里补充，但工具不再做二次校验；
- 提交工具不会自动解决冲突：保留 rebase 现场并返回冲突文件，由 Agent/开发者处理；
- 不执行测试、不生成测试代码、不证明代码正确；不输出完整报告；
- 本包不含自动闸门，不会拦截回合。

---

## 10. 后续路线

M3：路由/Store 结构差分细化、真实样本评估、Java Parser 接口。
M4：会话台账、写后提示、advise 提示。
M5：Client 卡片、enforce（可选）、子代理策略、Java 映射。
