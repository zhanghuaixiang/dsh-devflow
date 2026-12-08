import { createCommitTool } from './src/tool.js'
import { createCommitCommandHandler } from './src/commands.js'
import { resolveConfig } from './src/config.js'
import { createRootResolver, hideInRolePresets } from './src/shared.js'
import { createCommandAuth } from './src/command-auth.js'
import { withLosslessResult } from './src/lossless.js'

export const name = 'devflow-commit'
export const inject = ['tools']

const PROMPT_TEXT = [
  '只有用户显式发送斜杠指令 /devflow-commit 发起提交后，才调用 devflow_commit；缺少提交类型（feature/change/bugfix）或需求编号时先询问。',
  '普通聊天提及“提交”，或明确用自然语言要求提交但没有该指令，都不得调用 devflow_commit，也不要自动预演或弹出确认；可告知用户使用上述斜杠指令。引用、讨论该指令不等于主动发起提交。',
  '工具只接受斜杠命令签发的一次性授权；提交前由工具弹出【是】【否】。如果不能弹窗或用户选【否】，结束本次提交；模型不得代传确认。',
  '用户发送 /devflow-commit ... 时，按命令注入的提示先总结变更，再调用 devflow_commit；仍需用户确认【是】【否】。',
  'devflow_commit 返回冲突时，rebase 现场会保留；由你解决冲突（编辑 → git add → git rebase --continue），并把提交信息与处理状态如实告诉用户。',
].join('\n')

const SKILL_CONTENT = `# DevFlow 提交手册

## 斜杠命令

用户可能发送：

- \`/devflow-commit 需求开发BASE3.2.1\`
- \`/devflow-commit 需求变更 BASE3.1.1\`
- \`/devflow-commit feature BASE3.2.1\`
- \`/devflow-commit feature BASE3.2.1 摘要\`
- \`/devflow-review\`：分析当前变更的影响范围与测试点。

插件会把"总结变更 + 调用 devflow_commit"的提示注入当前会话。按提示执行：先读当前变更总结要点，再调用工具；仍然必须让用户确认【是】【否】。

## 提交

只有用户显式发送 \`/devflow-commit\` 斜杠指令并取得一次性授权后，才调用 devflow_commit。普通聊天提及“提交”，或明确用自然语言要求提交但没有该指令，都不得调用，也不要自动预演或弹出确认。引用、讨论该指令不等于主动发起提交：

- 必须提供 type：feature（需求开发）/ change（需求修改）/ bugfix（缺陷修复）与需求编号 id；
- 省略 summary 时工具会自动总结改动；
- 提交信息格式：\`<type>#<id> <summary>\`；
- 工具会先弹出【是】【否】确认，只有选【是】才提交；
- 若返回 needsConfirmation，本次不提交；不能用模型参数代替工具弹窗；
- 默认先 fetch，本地提交后 pull --rebase；可选 push；
- 发生冲突时工具保留 rebase 现场并返回冲突文件；由你解决冲突（编辑 → git add → git rebase --continue），不要直接 abort，除非用户要求；
- 提交信息会在返回的 \`commit.message\` 与文本中给出，汇报时要原样告诉用户；
- 不确定时先用 dryRun=true 预览提交信息。`

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  if (!cfg.enabled) return

  const askUser = request => {
    const userQuestions = ctx.get('userQuestions')
    if (typeof userQuestions?.ask !== 'function') throw new Error('提交确认窗口不可用')
    return userQuestions.ask(request)
  }
  const auth = createCommandAuth('/devflow-commit', (args, parsed) => ({ ...args, ...parsed }))
  // See src/lossless.js: the Host snapshots `execute()`'s value before any
  // post-execute seam runs, so the guard has to sit on the definition itself.
  ctx.tools.register(withLosslessResult(auth.protect(createCommitTool({ config: cfg, getRoot: createRootResolver(ctx), askUser }))), { when: hideInRolePresets(ctx) })
  const commands = ctx.get('commands')
  const command = {
    name: 'devflow_commit',
    description: '总结当前变更并提交：/devflow-commit feature|change|bugfix <编号> [摘要]',
    input: { hint: '需求开发BASE3.2.1 | 需求变更 BASE3.1.1 | feature BASE3.2.1 [摘要]' },
    handler: createCommitCommandHandler(auth),
  }
  commands?.register?.({ ...command, name: 'devflow-commit' })
  ctx.get('systemPrompt')?.section?.({
    name: 'devflow-commit',
    order: 53,
    text: ({ agent } = {}) => (hideInRolePresets(ctx)({ agent }) ? PROMPT_TEXT : ''),
  })
  ctx.get('skills')?.register?.({
    name: 'devflow-commit',
    description: 'DevFlow 规范提交：总结变更、提交类型与编号、用户确认及冲突处理。',
    whenToUse: '仅在用户显式发送斜杠指令 /devflow-commit 发起提交后加载；普通聊天提及“提交”或自然语言要求提交但没有指令、引用或讨论指令，都不加载；提交前必须让用户确认。',
    content: SKILL_CONTENT,
    source: 'runtime',
    invocation: { modelInvocable: true, userInvocable: false },
  })
}
