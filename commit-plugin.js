import { createCommitTool } from './src/tool.js'
import { createCommitCommandHandler } from './src/commands.js'
import { resolveConfig } from './src/config.js'
import { createRootResolver, hideInRolePresets } from './index.js'

export const name = 'devflow-commit'
export const inject = ['tools']

const PROMPT_TEXT = [
  '只有用户显式发送斜杠指令 /devflow_commit 或 /devflow-commit 发起提交后，才调用 devflow_commit；缺少提交类型（feature/change/bugfix）或需求编号时先询问。',
  '普通聊天提及“提交”，或明确用自然语言要求提交但没有该指令，都不得调用 devflow_commit，也不要自动预演或弹出确认；可告知用户使用上述斜杠指令。引用、讨论该指令不等于主动发起提交。',
  '仅上述指令发起的流程可继续确认重试：提交前工具会弹出【是】【否】确认；若返回 needsConfirmation，用 ask_user_question 提供【是】【否】，用户选【是】后才带 confirmed:true 重新调用；选【否】则结束本次提交。',
  '用户发送 /devflow_commit ... 时，按命令注入的提示先总结变更，再调用 devflow_commit；仍需用户确认【是】【否】。',
  'devflow_commit 返回冲突时，rebase 现场会保留；由你解决冲突（编辑 → git add → git rebase --continue），并把提交信息与处理状态如实告诉用户。',
].join('\n')

const SKILL_CONTENT = `# DevFlow 提交手册

## 斜杠命令

用户可能发送：

- \`/devflow_commit 需求开发BASE3.2.1\`
- \`/devflow_commit 需求变更 BASE3.1.1\`
- \`/devflow_commit feature BASE3.2.1\`
- \`/devflow_commit feature BASE3.2.1 摘要\`
- \`/devflow-review\`：分析当前变更的影响范围与测试点。

插件会把"总结变更 + 调用 devflow_commit"的提示注入当前会话。按提示执行：先读当前变更总结要点，再调用工具；仍然必须让用户确认【是】【否】。

## 提交

只有用户显式发送 \`/devflow_commit\` 或 \`/devflow-commit\` 斜杠指令发起提交后，才调用 devflow_commit（包括该流程中的确认重试）。普通聊天提及“提交”，或明确用自然语言要求提交但没有该指令，都不得调用，也不要自动预演或弹出确认。引用、讨论该指令不等于主动发起提交：

- 必须提供 type：feature（需求开发）/ change（需求修改）/ bugfix（缺陷修复）与需求编号 id；
- 省略 summary 时工具会自动总结改动；
- 提交信息格式：\`<type>#<id> <summary>\`；
- 工具会先弹出【是】【否】确认，只有选【是】才提交；
- 若返回 needsConfirmation，用 ask_user_question 提供【是】【否】，选【是】后带 confirmed:true 重试；
- 默认先 fetch，本地提交后 pull --rebase；可选 push；
- 发生冲突时工具保留 rebase 现场并返回冲突文件；由你解决冲突（编辑 → git add → git rebase --continue），不要直接 abort，除非用户要求；
- 提交信息会在返回的 \`commit.message\` 与文本中给出，汇报时要原样告诉用户；
- 不确定时先用 dryRun=true 预览提交信息。`

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  if (!cfg.enabled) return

  const userQuestions = ctx.get('userQuestions')
  const askUser = userQuestions?.ask ? request => userQuestions.ask(request) : undefined
  ctx.tools.register(createCommitTool({ config: cfg, getRoot: createRootResolver(ctx), askUser }), { when: hideInRolePresets(ctx) })
  ctx.get('commands')?.register?.({
    name: 'devflow_commit',
    description: '总结当前变更并提交：/devflow_commit feature|change|bugfix <编号> [摘要]',
    input: { hint: '需求开发BASE3.2.1 | 需求变更 BASE3.1.1 | feature BASE3.2.1 [摘要]' },
    handler: createCommitCommandHandler(),
  })
  ctx.get('systemPrompt')?.section?.({
    name: 'devflow-commit',
    order: 53,
    text: ({ agent } = {}) => (hideInRolePresets(ctx)({ agent }) ? PROMPT_TEXT : ''),
  })
  ctx.get('skills')?.register?.({
    name: 'devflow-commit',
    description: 'DevFlow 规范提交：总结变更、提交类型与编号、用户确认及冲突处理。',
    whenToUse: '仅在用户显式发送斜杠指令 /devflow_commit 或 /devflow-commit 发起提交后加载（包括该流程中的确认重试）；普通聊天提及“提交”或自然语言要求提交但没有指令、引用或讨论指令，都不加载；提交前必须让用户确认。',
    content: SKILL_CONTENT,
    source: 'runtime',
    invocation: { modelInvocable: true, userInvocable: true },
  })
}
