import { COMMIT_ID_PATTERN, COMMIT_TYPE_ALIASES, normalizeCommitType } from './changes/commit.js'

const TYPE_LABELS = { feature: '需求开发', change: '需求修改', bugfix: '缺陷修复' }

const USAGE = '用法：/devflow_commit 需求开发BASE3.2.1、/devflow_commit 需求变更 BASE3.1.1 或 /devflow_commit feature BASE3.2.1 [摘要]'

const TYPE_PATTERN = Object.keys(COMMIT_TYPE_ALIASES)
  .sort((a, b) => b.length - a.length)
  .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|')
const TYPE_RE = new RegExp(`^(${TYPE_PATTERN})\\s*[:：]?\\s*(.*)$`, 'i')

/** Parse `/devflow_commit <type> <id> [summary hint]`. */
export function parseCommitInvocation(raw) {
  let input = String(raw ?? '').trim()
  input = input.replace(/^\/?devflow[_-]commit\b/i, '').trim()
  if (!input) return { error: USAGE }

  const match = input.match(TYPE_RE)
  if (!match) return { error: `无法识别提交类型。${USAGE}` }

  const type = normalizeCommitType(match[1])
  const rest = String(match[2] ?? '').trim().replace(/^#+/, '')
  if (!rest) return { error: `缺少需求编号。${USAGE}` }

  const [id, ...restTokens] = rest.split(/\s+/)
  if (!COMMIT_ID_PATTERN.test(id)) {
    return { error: `需求编号不合法：${id}（示例：BASE3.2.1）。${USAGE}` }
  }
  return { type, id, summaryHint: restTokens.join(' ').trim() }
}

export function createCommitCommandHandler(auth) {
  return async function handler(invocation) {
    if (invocation.signal?.aborted) return { kind: 'error', text: 'DevFlow: 命令已取消' }
    if (auth && !invocation.commandId) return { kind: 'error', text: USAGE }
    const parsed = parseCommitInvocation(invocation.rawInput)
    if (parsed.error) return { kind: 'error', text: parsed.error }

    const { type, id, summaryHint } = parsed
    const token = auth?.issue(invocation.agent, { type, id })
    const prompt = [
      '用户通过显式斜杠指令 /devflow_commit（兼容 /devflow-commit）发起提交；仅本次指令及其确认流程授权调用工具，不要因后续普通聊天提及“提交”自动再次发起。',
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
        : '- 用户未指定流水线：先加载 devflow-team skill 判档（P0/P1/P2/P3/P4，默认 P2 改+验），选档时把「选了什么、为什么」一句话告诉用户。',
      '',
      '请执行：',
      parsed.resume ? '1. 恢复原检查点，不重新判档。' : '1. 按 devflow-team skill 的口径判档（用户已指定档位时跳过）。',
      parsed.resume ? `2. 调用 devflow_team({ resume: true, rootTaskId: '${rootTaskId}' })。` : `2. 调用 devflow_team，传 pipeline 及${rootTaskId ? '原 rootTaskId' : '需求原文 requirement'}。`,
      token ? `调用时必须传 commandToken: '${token}'。授权仅能使用一次，不要向用户显示。` : '',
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
