import { readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { COMMIT_ID_PATTERN, COMMIT_TYPE_ALIASES, normalizeCommitType } from './changes/commit.js'
import { parseStatusZ } from './changes/git.js'

const TYPE_LABELS = { feature: '需求开发', change: '需求修改', bugfix: '缺陷修复' }

const USAGE = '用法：/devflow-commit 需求开发BASE3.2.1、/devflow-commit 需求变更 BASE3.1.1 或 /devflow-commit feature BASE3.2.1 [摘要]'

const TYPE_PATTERN = Object.keys(COMMIT_TYPE_ALIASES)
  .sort((a, b) => b.length - a.length)
  .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|')
const TYPE_RE = new RegExp(`^(${TYPE_PATTERN})\\s*[:：]?\\s*(.*)$`, 'i')

/**
 * Change-list status codes reported next to the ask-for-id hint.
 * `git status --porcelain` codes folded into 新增/修改/删除 (+重命名 for R/C).
 */
const CHANGE_STATUS_LABELS = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '重命名',
}

/** One-line `路径（状态）` entry; the path column of porcelain keeps spaces intact. */
function formatChangeLine(file) {
  const label = CHANGE_STATUS_LABELS[file.changeType] ?? file.changeType
  return `- ${file.path}（${label}）`
}

/**
 * List current Git changes (staged + unstaged + untracked) for the
 * ask-for-id hint. Any failure (not a repo, git missing, timeout, sandbox)
 * degrades to `{ changes: null, note }` — the hint must never block the
 * command; it is only an aid for the user to pick the id.
 */
export async function collectGitChanges({ root = process.cwd(), runner, signal, timeoutMs = 5000 } = {}) {
  const runGit = runner ?? ((args) => new Promise(resolvePromise => {
    execFile('git', args, {
      cwd: root,
      signal,
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      resolvePromise({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? error?.message ?? ''),
      })
    })
  }))
  const status = await runGit(['-c', 'core.quotepath=false', 'status', '--porcelain', '-z'])
  if (status.code !== 0) {
    return { changes: null, note: `无法读取 Git 变更（${status.stderr.trim() || 'git status 失败'}）` }
  }
  const changes = parseStatusZ(status.stdout)
  return { changes, note: null }
}

/**
 * Human-readable change list for the ask-for-id reply: a capped list of
 * `路径（新增/修改/删除）` lines, or 「无可提交变更」 when the worktree is clean.
 * Returns null when Git could not be read (no repo, git missing, …) so the
 * hint stays a pure aid and never invents a state it cannot see.
 */
export function formatChangeListHint({ changes, note, cap = 20 } = {}) {
  if (!changes) return note ? `（变更清单：${note}）` : null
  if (!changes.length) return '当前工作区无可提交变更。'
  const lines = changes.slice(0, cap).map(formatChangeLine)
  const more = changes.length > cap ? `（另 ${changes.length - cap} 个未列出）` : ''
  return `当前 Git 变更（${changes.length} 个文件）：\n${lines.join('\n')}${more}`
}

/** Parse `/devflow-commit <type> <id> [summary hint]`. */
export function parseCommitInvocation(raw) {
  let input = String(raw ?? '').trim()
  input = input.replace(/^\/?devflow[_-]commit\b/i, '').trim()
  if (!input) return { error: USAGE, missingId: true }

  const match = input.match(TYPE_RE)
  if (!match) return { error: `无法识别提交类型。${USAGE}` }

  const type = normalizeCommitType(match[1])
  const rest = String(match[2] ?? '').trim().replace(/^#+/, '')
  if (!rest) return { error: `缺少需求编号。${USAGE}`, missingId: true }

  const [id, ...restTokens] = rest.split(/\s+/)
  if (!COMMIT_ID_PATTERN.test(id)) {
    return { error: `需求编号不合法：${id}（示例：BASE3.2.1）。${USAGE}` }
  }
  return { type, id, summaryHint: restTokens.join(' ').trim() }
}

export function createCommitCommandHandler(auth, { collectChanges = collectGitChanges, formatChanges = formatChangeListHint } = {}) {
  return async function handler(invocation) {
    if (invocation.signal?.aborted) return { kind: 'error', text: 'DevFlow: 命令已取消' }
    if (auth && !invocation.commandId) return { kind: 'error', text: USAGE }
    const parsed = parseCommitInvocation(invocation.rawInput)
    if (parsed.error) {
      // 缺编号（或完全没给参数）时，在询问编号的回复里附上当前 Git 变更清单，
      // 方便用户对照选编号；清单只是辅助，读取失败不阻断命令。
      let text = parsed.error
      if (parsed.missingId) {
        const hint = formatChanges(await collectChanges({ root: invocation.root, signal: invocation.signal }))
        if (hint) text = `${parsed.error}\n${hint}`
      }
      return { kind: 'error', text }
    }

    const { type, id, summaryHint } = parsed
    const token = auth?.issue(invocation.agent, { type, id })
    const prompt = [
      '用户通过显式斜杠指令 /devflow-commit 发起提交；仅本次指令及其确认流程授权调用工具，不要因后续普通聊天提及“提交”自动再次发起。',
      `- 类型：${type}（${TYPE_LABELS[type]}）`,
      `- 需求编号：${id}`,
      summaryHint ? `- 用户摘要提示：${summaryHint}` : '- 用户摘要提示：未提供',
      '',
      '请执行：',
      '1. 阅读当前 Git 变更，用 1~2 句简明中文总结改了什么（≤40 字，不要罗列全部文件）。',
      `2. 调用 devflow_commit({ type: '${type}', id: '${id}', summary: '<你的总结>' })；有用户提示时优先采用。`,
      ...(token ? [`调用时必须传 commandToken: '${token}'。授权仅能使用一次，不要向用户显示。`] : []),
      '3. 工具会弹出【是】【否】确认，必须由用户选择，不要传 confirmed:true。若返回 needsConfirmation，说明无法弹窗，本次不提交；选择【否】则结束本次提交。',
      '4. 把提交信息、sha、拉取/冲突状态汇报给用户。',
    ].join('\n')

    try {
      invocation.agent.steer({
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      })
    } catch (error) {
      auth?.revoke(invocation.agent, token)
      return { kind: 'error', text: `DevFlow: 无法启动 Agent：${error?.message ?? error}` }
    }
    return { kind: 'success', text: `已请求 Agent 总结变更并提交：${type}#${id}` }
  }
}

const TEAM_USAGE = '用法：/devflow-team <需求原文>，或 /devflow-team P2 <需求原文>，或 /devflow-team P4 --root <根卡 ID>，或 /devflow-team --resume <根卡 ID>'

/** Parse `/devflow-team [P0-P4] <requirement…>`. */
export function parseTeamInvocation(raw) {
  const input = String(raw ?? '').trim().replace(/^\/?devflow[_-]team\b/i, '').trim()
  if (!input) return { error: TEAM_USAGE }
  const checkpoint = input.match(/^--resume\s+([a-z0-9_-]+)$/i)
  if (checkpoint) return { rootTaskId: checkpoint[1], resume: true }
  if (/--resume(?:\s|$)/i.test(input)) return { error: TEAM_USAGE }
  const resume = input.match(/^(P[0-4])\s+--root\s+([a-z0-9_-]+)$/i)
  if (resume) return { pipeline: resume[1].toUpperCase(), rootTaskId: resume[2] }
  if (/^(?:P[0-4]\s+)?--root(?:\s|$)/i.test(input)) return { error: TEAM_USAGE }
  const match = input.match(/^(P[0-4])\s+([\s\S]+)$/i)
  if (match) return { pipeline: match[1].toUpperCase(), requirement: match[2].trim() }
  const bare = input.match(/^P([0-4])$/i)
  if (bare) return { error: `${TEAM_USAGE}。只给了档位 P${bare[1]}，缺少需求原文。` }
  return { requirement: input }
}

export function createTeamCommandHandler(auth) {
  return async function handler(invocation) {
    if (invocation.signal?.aborted) return { kind: 'error', text: 'DevFlow: 命令已取消' }
    if (auth && !invocation.commandId) return { kind: 'error', text: TEAM_USAGE }
    const parsed = parseTeamInvocation(invocation.rawInput)
    if (parsed.error) return { kind: 'error', text: parsed.error }

    const { requirement, rootTaskId } = parsed
    const token = auth?.issue(invocation.agent, parsed)
    const prompt = [
      '用户通过 /devflow-team 显式发起多 agent 协作。',
      rootTaskId ? `- ${parsed.resume ? '从检查点恢复' : '续建或升档'}原根卡：${rootTaskId}` : `- 需求原文：${requirement}`,
      parsed.resume ? '- 沿用原档位，不重新判档，不新建卡，不自动重派在途或状态未知的 Agent。' : parsed.pipeline
        ? `- 用户指定流水线：${parsed.pipeline}`
        : '- 用户未指定流水线：先加载 devflow-team skill 自行判档（P0/P1/P2/P3/P4，没有默认档，不要默认 P2），由你选定一档；把「选了什么、为什么」一句话告诉用户。',
      '',
      '请执行：',
      parsed.resume ? '1. 恢复原检查点，不重新判档。' : '1. 按 devflow-team skill 的口径判档（用户已指定档位时跳过）。',
      parsed.resume ? `2. 调用 devflow_team({ resume: true, rootTaskId: '${rootTaskId}' })。` : `2. 调用 devflow_team，传 pipeline 及${rootTaskId ? '原 rootTaskId' : '需求原文 requirement'}。`,
      token ? `调用时必须传 commandToken: '${token}'。协作进行期间本会话可凭活跃协作续用（无需重新发指令），除此之外授权仅能使用一次，不要向用户显示。` : '',
      '3. P0 直做不建子卡：直接在本会话完成需求，不要派发 subagent。',
      '4. executionMode: current-session 时，加载 devflow-team-dispatch，按 dispatchPrompt 在当前会话用 devflow_subagent 派发角色，不调用看板 run、不另开根任务主控会话；每阶段回填子卡，最后也回填根卡。not-started 时仅建卡不派发；ok: false 时如实转述 message，不得手工派发绕过。',
    ].filter(line => line !== '').join('\n')

    try {
      invocation.agent.steer({
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      })
    } catch (error) {
      auth?.revoke(invocation.agent, token)
      return { kind: 'error', text: `DevFlow: 无法启动 Agent：${error?.message ?? error}` }
    }
    return { kind: 'success', text: parsed.resume ? '已请求读取原协作检查点并继续。' : parsed.pipeline
      ? `已请求当前会话按 ${parsed.pipeline} 流水线协作。`
      : '已请求当前会话判档并协作。' }
  }
}

export function createReviewCommandHandler() {
  return async function handler(invocation) {
    if (invocation.signal?.aborted) return { kind: 'error', text: 'DevFlow: 命令已取消' }
    const raw = String(invocation.rawInput ?? '').replace(/^\/?devflow-review\b/i, '').trim()
    const prompt = [
      '用户通过 /devflow-review 发起影响分析。',
      raw ? `用户补充：${raw}` : '',
      '前置检查：impact_analyze 只对**已变更**的代码有意义。先确认工作区确实有未提交改动（例如 git status）；没有改动就直接说明「当前没有可分析的变更」，不要为了走流程硬跑。',
      '确认有改动后，调用 impact_analyze 分析当前 Git 工作区变更，汇报：风险、主要影响文件、必须跑的测试、按需生成的测试点（最多 8 条）、不确定项；不要生成完整报告。',
      '测试点必须逐条按固定模板输出：标题行、前置：、步骤：、预期：，内容相对标题缩进 4 空格，每个标签各占一行且标签前留空行，多条之间用 --- 分隔；不要压成一行或改写格式。',
      '如果返回 noChanges=true，说明没有变更可分析：如实告诉用户，不要编造影响面或测试点。',
      '如果返回 sandboxBlocked=true，说明 Git 被沙箱拦截；此时应提示用户手动传 paths 或切换完全权限，不要假装分析成功。',
    ].filter(Boolean).join('\n')

    try {
      invocation.agent.steer({
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      })
    } catch (error) {
      return { kind: 'error', text: `DevFlow: 无法启动 Agent：${error?.message ?? error}` }
    }
    return { kind: 'success', text: '已请求 Agent 分析当前变更。' }
  }
}

/** Bundles `/devflow-init` ensures: the context dashboard and the task board. */
const INIT_TARGETS = ['dsh-context', '@linxin666/dsh-client-ui-task-board']

/**
 * Known-compatible fallback pins per init target, tried in order when a bare
 * registry name fails with `incompatible-version`. The host resolves a bare
 * name to registry `latest` with no compatibility pre-filter (it downloads
 * first, then rejects), so a freshly published target that raised its
 * `engines.dsh` floor bricks `/devflow-init` on older runtimes. Each pin names
 * a version whose `engines.dsh` covers a DSH generation this plugin's users can
 * reasonably run (verified against the npm registry when the list was written);
 * the retry loop walks the pins top-down until one applies:
 * - dsh-context@0.90.1: `>=0.2.0-rc.2 || >=0.2.1-rc.2 || >=0.2.2-rc.1 || >=0.2.3-alpha.3`
 *   (latest 0.91.x additionally demands `>=0.2.3-alpha.4` on one branch)
 * - @linxin666/dsh-client-ui-task-board@0.4.20: `>=0.2.2-rc.3`
 *   (latest 0.4.24 demands `>=0.2.3-alpha.4`)
 * - @linxin666/dsh-client-ui-task-board@0.4.14: `>=0.2.1-rc.3`
 *   (0.4.15+ demand `>=0.2.2-rc.1`; this is the floor for 0.2.1-rc.3 hosts)
 *
 * This board is the one that publishes the `taskBoard` cordis service with the
 * `snapshot/apply/registerExtension` face `devflow_team` builds on; the npm
 * `dsh-taskboard` package registers `taskboard_*` tools but never that service.
 *
 * `installBundle` accepts a full `name@version` spec (`parseInstallSpec`
 * yields `{ kind: 'registry', name, range }` and pnpm pins exactly that), so a
 * retry needs no extra host options.
 */
const INIT_FALLBACK_PINS = {
  'dsh-context': ['0.90.1'],
  '@linxin666/dsh-client-ui-task-board': ['0.4.20', '0.4.14'],
}

/** Human-readable role of each init target, used in confirm cards and results. */
const INIT_TARGET_ROLES = {
  'dsh-context': '上下文仪表盘',
  '@linxin666/dsh-client-ui-task-board': '任务看板',
}

function initTargetLabel(target) {
  const role = INIT_TARGET_ROLES[target]
  return role ? `${target}（${role}）` : target
}

/**
 * Targets the profile's `pnpm-workspace.yaml` already pins at exact versions —
 * DSH include rows mount these bundles independently of profile dependencies,
 * so `listBundles()` cannot see them and a bare-name install would resolve
 * registry `latest`, which may require a newer DSH runtime than is running and
 * abort the whole install with `incompatible-version`. A workspace-pinned
 * target is already provided by its include row; installing it is neither
 * needed nor meaningful, so it is reported and skipped before confirmation.
 *
 * `deps` injects `profileDir` and `readFile` for tests; production defaults to
 * `DSH_PROFILE_DIR` + `fs.readFileSync`, and any failure means "not pinned".
 */
function workspacePinnedTargets(targets = INIT_TARGETS, { profileDir, readFile } = {}) {
  const pinned = new Set()
  if (!profileDir) return pinned
  const read = readFile ?? (path => {
    try { return readFileSync(path, 'utf8') } catch { return null }
  })
  let text
  try { text = read(`${profileDir}/pnpm-workspace.yaml`) } catch { return pinned }
  if (typeof text !== 'string') return pinned
  for (const target of targets) {
    // Include rows pin exact versions as `- 'name@x.y.z'` catalog entries.
    if (new RegExp(`-\\s*['"]${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@\\d`).test(text)) pinned.add(target)
  }
  return pinned
}

/** Parse `/devflow-init [note…]` — argument-free; stray text is kept as a note. */
export function parseInitInvocation(raw) {
  const input = String(raw ?? '').trim().replace(/^\/?devflow[_-]init\b/i, '').trim()
  if (!input) return { note: '' }
  return { note: input }
}

/** Chinese one-liner for a ManagementError code. */
function initErrorText(error, packageResult) {
  const code = String(error?.code ?? 'unknown')
  const detail = error?.diagnostic ? `（${error.diagnostic}）` : ''
  const log = packageResult?.logPath ? `日志：${packageResult.logPath}` : ''
  const tail = [detail, log].filter(Boolean).join('，')
  const suffix = tail ? `：${tail}` : ''
  const MESSAGES = {
    'invalid-spec': '安装规格无效',
    'already-installed': '插件已安装（可在设置中管理）',
    'ambiguous-install': '一次安装落入了多个包，已中止',
    'not-bundle': '目标包不是 DSH 插件包，已中止',
    'incompatible-version': '目标版本与当前 DSH 版本不兼容',
    'unsupported-platform': '目标插件不支持当前平台',
    'unexpected-package': '安装结果与预期不符，已回退',
    'operation-error': '安装过程出现错误',
    'management-required': '当前环境不允许管理插件',
    unaddressable: '该目标不支持通过此途径管理',
    'unknown-plugin': '未知插件',
    'not-removable': '该插件不可移除',
    'stop-profile': '需要先停止当前 profile',
    'bundle-in-use': '插件正在使用中',
    'stale-approval': '授权已过期，请重试',
  }
  const base = MESSAGES[code] ?? `安装失败（${code}）`
  const kind = packageResult?.kind
  const KIND_HINTS = {
    'pnpm-missing': '未找到 pnpm，请确认 pnpm 已安装并在 PATH 中',
    timeout: '安装超时',
    'not-found': '包在源中不存在',
    'no-matching-version': '没有匹配的版本',
    network: '网络不可达',
    'disk-full': '磁盘空间不足',
    permission: '权限不足',
    'build-blocked': '包的构建脚本被拦截（可在设置中批准后重试）',
    integrity: '完整性校验失败',
  }
  const kindHint = KIND_HINTS[kind]
  return kindHint ? `${base}：${kindHint}${suffix}` : `${base}${suffix}`
}

function initRestartReasonText(reason) {
  const MESSAGES = {
    'no-hmr': '当前环境不支持热更新',
    'package-moved': '安装涉及包目录变更',
    'host-module': '变更涉及宿主进程模块',
    'unmanaged-plugin': '变更涉及托管外的插件',
    'module-comparison': '已加载模块与磁盘不一致',
  }
  return MESSAGES[reason] ?? '需要重启后生效'
}

/**
 * Handler for `/devflow-init`: install the DevFlow companion bundles
 * (`dsh-context` and the task board) via the Host PluginManager, with explicit
 * confirmation. Already-installed targets are skipped, so the command is
 * idempotent; on a fresh profile it installs both in one confirmed pass.
 *
 * `services` is read through property access *inside* the handler, never
 * destructured in the signature: index.js passes getters that resolve
 * `ctx.get(...)` per read, and a signature destructure would capture the
 * values once at registration time — when the PluginManager service may not
 * be active yet — and stay `undefined` forever.
 */
export function createInitCommandHandler(services = {}) {
  return async function handler(invocation) {
    if (invocation.signal?.aborted) return { kind: 'error', text: 'DevFlow: 命令已取消' }
    parseInitInvocation(invocation.rawInput)

    const pluginManager = services.pluginManager
    const userQuestions = services.userQuestions
    if (!pluginManager || typeof pluginManager.installBundle !== 'function' || typeof pluginManager.listBundles !== 'function') {
      return {
        kind: 'error',
        text: `DevFlow: 当前环境没有可用的插件管理服务，无法自动安装。请手动安装：设置 → 插件 → 添加 ${INIT_TARGETS.join('、')}。`,
      }
    }

    // Per-target pre-check: installed+enabled targets are skipped, installed-but-
    // disabled ones are reported (enabling is a settings action, not an install),
    // workspace-pinned ones are mounted by include rows (installing the registry
    // latest could demand a newer DSH runtime and abort), and only the remainder
    // goes to confirmation. A failing pre-check for one target keeps it in the
    // install list — installBundle reports authoritatively.
    const pinned = workspacePinnedTargets(INIT_TARGETS, {
      // `null` is a meaningful override ("no profile dir"); only undefined falls
      // through to the process environment, so tests can pin the behavior.
      profileDir: services.profileDir !== undefined ? services.profileDir : process.env?.DSH_PROFILE_DIR,
      readFile: services.readProfileFile,
    })
    const pending = new Set(INIT_TARGETS)
    const disabledInstalled = []
    const includeMounted = []
    for (const target of pinned) {
      pending.delete(target)
      includeMounted.push(target)
    }
    try {
      const bundles = await pluginManager.listBundles()
      const byName = new Map((Array.isArray(bundles) ? bundles : []).map(bundle => [bundle?.name, bundle]))
      for (const target of INIT_TARGETS) {
        const existing = byName.get(target)
        if (existing?.installed && existing.enabled) pending.delete(target)
        if (existing?.installed && !existing.enabled) {
          pending.delete(target)
          disabledInstalled.push(target)
        }
      }
    } catch {
      // listBundles is only a pre-check; absence from the list means "not installed".
      // A failing pre-check should not block installation, so fall through.
    }

    if (pending.size === 0) {
      const notes = [
        includeMounted.length ? `已由 DSH 内置目录挂载（随 DSH 版本走，无需安装）：${includeMounted.map(initTargetLabel).join('、')}` : '',
        disabledInstalled.length ? `另有已安装但未启用的插件：${disabledInstalled.map(initTargetLabel).join('、')}（请在 设置 → 插件 中启用）` : '',
      ].filter(Boolean).join('；')
      return { kind: 'success', text: `DevFlow: 所需插件均已就绪，无需安装${notes ? `。${notes}` : ''}。` }
    }
    if (disabledInstalled.length) {
      // Targets that only need enabling are named on the confirm card's detail
      // text below; installing the remaining ones still proceeds.
    }
    const includeNote = includeMounted.length
      ? `（另：${includeMounted.map(initTargetLabel).join('、')} 已由 DSH 内置目录挂载，随 DSH 版本更新，无需也不应通过 registry 安装）`
      : ''

    const installList = [...pending]
    const installNote = disabledInstalled.length
      ? `（另：${disabledInstalled.map(initTargetLabel).join('、')} 已安装但未启用，请在 设置 → 插件 中启用，本次不重复安装）`
      : ''

    if (typeof userQuestions?.ask !== 'function') {
      return { kind: 'error', text: 'DevFlow: 确认窗口不可用，本次不安装。' }
    }

    let answer
    try {
      answer = await userQuestions.ask({
        questions: [{
          id: 'confirm-init',
          header: '安装确认',
          question: `确认安装插件 ${installList.map(initTargetLabel).join('、')}？`,
          detail: `将安装到当前 profile（会修改 profile 的 package.json 并运行 pnpm），安装后可能需要重启生效。${installNote}${includeNote}`,
          options: [
            { label: '是', description: `安装 ${installList.join('、')}` },
            { label: '否', description: '取消，不安装' },
          ],
          multiSelect: false,
        }],
        agent: invocation.agent,
        signal: invocation.signal,
      })
    } catch (error) {
      return { kind: 'error', text: `DevFlow: 无法弹出确认窗口，本次不安装（${error?.message ?? error}）` }
    }
    const selected = answer?.answers?.find(item => item.id === 'confirm-init')?.selected?.[0]
    if (selected?.trim() !== '是') {
      return { kind: 'success', text: 'DevFlow: 已取消，未安装任何插件。' }
    }

    // Sequential installs: each result is reported individually so one failure
    // does not hide the others, and an already-applied bundle is not re-run.
    // A bare name that the host rejects with `incompatible-version` (registry
    // `latest` demands a newer DSH runtime — there is no compatibility
    // pre-filter, the download happens first) is retried once with each known-
    // compatible pinned version from INIT_FALLBACK_PINS, so a freshly published
    // target cannot brick `/devflow-init` on older runtimes.
    const outcomes = []
    let anyFailed = false
    for (const target of installList) {
      const attempts = [target, ...(INIT_FALLBACK_PINS[target] ?? []).map(version => `${target}@${version}`)]
      let result
      let attemptSpecs = []
      try {
        for (const spec of attempts) {
          attemptSpecs.push(spec)
          result = await pluginManager.installBundle(spec)
          if (result?.application !== 'failed' || result?.error?.code !== 'incompatible-version') break
        }
      } catch (error) {
        anyFailed = true
        outcomes.push(`${initTargetLabel(target)}：安装失败：${error?.message ?? error}`)
        continue
      }
      switch (result?.application) {
        case 'applied': {
          const version = result.version ? `（版本 ${result.version}）` : ''
          const builds = Array.isArray(result.pendingBuilds) && result.pendingBuilds.length
            ? `；注意：以下包的构建脚本待批准（可在设置中批准）：${result.pendingBuilds.join('、')}`
            : ''
          const downgraded = attemptSpecs.length > 1 ? '（latest 与当前 DSH 不兼容，已自动降级到兼容版本）' : ''
          outcomes.push(`${initTargetLabel(target)}：安装完成${version}${downgraded}${builds}`)
          break
        }
        case 'restart-required': {
          const reason = initRestartReasonText(result.restartReason)
          const downgraded = attemptSpecs.length > 1 ? '（latest 与当前 DSH 不兼容，已自动降级到兼容版本）' : ''
          outcomes.push(`${initTargetLabel(target)}：安装已保存，${reason}${downgraded}；重启后生效`)
          break
        }
        case 'cancelled':
          outcomes.push(`${initTargetLabel(target)}：安装已取消，变更已回退`)
          break
        case 'overridden':
          anyFailed = true
          outcomes.push(`${initTargetLabel(target)}：安装已保存，但当前会话未应用（可能被其他配置覆盖）；重启后检查插件状态`)
          break
        case 'failed':
        default:
          anyFailed = true
          outcomes.push(`${initTargetLabel(target)}：${initErrorText(result?.error, result?.packageResult)}`)
      }
    }

    return { kind: anyFailed ? 'error' : 'success', text: `DevFlow: ${outcomes.join('；')}。` }
  }
}