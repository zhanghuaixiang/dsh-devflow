import { currentSessionTeam, SESSION_DELEGATION_TOOL } from './team-session.js'
import { finishCheckpointDispatch, reserveCheckpointStage } from './team-checkpoint.js'

export const name = 'devflow-delegation'
export const inject = ['tools', 'subagents', 'systemPrompt']

/**
 * Why this file no longer imports `@deepseek-ai/dsh-tool-subagent`.
 *
 * That package is a host-internal plugin: npm publishes it, but its peer
 * closure is pinned to exact host-internal versions (`dsh-agent`, `dsh-llm`,
 * `dsh-session`, … at the host's own version), and profiles ship with
 * `autoInstallPeers: false`, so pnpm never installs it into `node_modules`.
 * A dynamic `import()` from the installed plugin then dies with
 * ERR_MODULE_NOT_FOUND — silently, because the old `mountDelegation` wrapped
 * the whole mount in a bare try/catch. The result was the
 * 「当前会话派发入口不可用」 failure on every machine whose profile did not
 * happen to have the peer hoisted.
 *
 * The fix: build the delegation tool from the *injected services only*. The
 * native package's entire job at modelSelection:false is (1) shape one tool
 * definition and (2) forward to `ctx.subagents.startActivation`. Both halves
 * are host-public contracts this plugin already depends on (`ctx.tools.register`,
 * `ctx.subagents.*`), so the copy below is a thin, version-tolerant shim.
 * Verified against the host runtime the semantics it must preserve:
 * - `startActivation(spec)` spec fields: provider, prompt [{type:'text',text}],
 *   parent (exec.agent), agentPreset?, maxDepth?, signal, delivery:'parent',
 *   label, name?; returns `{ name }` — assertCapabilities requires the spawn
 *   provider to declare `capabilities.agentPreset` and `!inheritsParentContext`
 *   (spawn-in-process declares both, plus depthLimit, so maxDepth:1 holds).
 * - the registry accepts raw object definitions: `register()` validates only
 *   `output` ({ schema, render }) and `timeoutMs`; `parameters` is forwarded
 *   verbatim to the model via projectToolSchema (same raw JSON shape the
 *   plugin's other tools — devflow_team, devflow_result — already use).
 * - provider lifecycle: the native mount registers lazily via
 *   `subagent/provider-added`; this shim mirrors that (the spawn provider is
 *   registered by the host in parallel, order is not guaranteed).
 */

export function delegationContext(ctx) {
  const originals = new WeakMap()
  const tools = new Proxy(ctx.tools, {
    get(target, key) {
      if (key === 'register') {
        return (definition, options = {}) => {
          const wrapped = {
            ...definition,
            parameters: {
              ...definition.parameters,
              required: [...new Set([...(definition.parameters.required ?? []), 'agent_preset'])],
            },
            async execute(args, exec) {
              const team = currentSessionTeam(exec?.agent)
              if (!team) throw new Error('当前会话没有已授权的 DevFlow 协作，请先发送 /devflow-team。')
              if (!team.presets.includes(args.agent_preset)) throw new Error('必须选择当前流水线的角色预设，不能继承主控预设或增加阶段。')
              const sessionId = exec.agent.session.id ?? exec.agent.session.header?.id
              const reservation = reserveCheckpointStage(team.board, team.rootTaskId, sessionId, args.agent_preset, args.prompt)
              if (!reservation) return definition.execute(args, exec)
              let value
              try {
                value = await definition.execute({
                  ...args, name: reservation.name,
                  prompt: `${args.prompt}\n\n本次检查点：round=${reservation.round}，codeVersion=${reservation.codeVersion}。测试/审核不得事后换版本；开发改动后的版本由主控 snapshot 获取。`,
                }, exec)
              } catch (error) {
                finishCheckpointDispatch(team.board, team.rootTaskId, sessionId, reservation, false)
                throw error
              }
              if (value?.name !== reservation.name) {
                // startActivation resolved, so a child may exist under an
                // unexpected identity — genuinely unobservable from here.
                finishCheckpointDispatch(team.board, team.rootTaskId, sessionId, reservation, 'uncertain')
                throw new Error('派发返回的子 Agent 标识不匹配，需核对已有子 Agent，不能重派。')
              }
              finishCheckpointDispatch(team.board, team.rootTaskId, sessionId, reservation, true)
              return value
            },
          }
          originals.set(wrapped, definition)
          return target.register(wrapped, {
            ...options,
            when: async context => {
              if (!currentSessionTeam(context.agent)) return false
              return options.when ? options.when(context) : true
            },
          })
        }
      }
      if (key === 'get') {
        return (...args) => {
          const definition = target.get(...args)
          return definition && (originals.get(definition) ?? definition)
        }
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const systemPrompt = new Proxy(ctx.systemPrompt ?? {}, {
    get(target, key) {
      if (key === 'section' || key === 'context') {
        return definition => target[key]({
          ...definition,
          text: context => currentSessionTeam(context.agent) ? definition.text(context) : '',
        })
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return new Proxy(ctx, {
    get(target, key) {
      if (key === 'tools') return tools
      if (key === 'systemPrompt') return systemPrompt
      return Reflect.get(target, key, target)
    },
  })
}

const AGENT_PRESET_DESCRIPTION = '角色预设，必填。按流水线阶段选择：分析用 devflow-analyst，'
  + '开发用 devflow-developer，审核用 devflow-reviewer，测试用 devflow-tester；'
  + '禁止继承主控预设（liangshen）或增加流水线之外的角色。'

/**
 * The delegation tool definition — the raw-shape equivalent of what the native
 * package's `mount()` builds through defineTool at modelSelection:false with a
 * fresh-context (spawn) provider. Kept as a factory so the preset enum stays a
 * single source of truth with `apply`.
 */
function delegationDefinition(ctx, toolName, allowedPresets) {
  return {
    name: toolName,
    description: '把一个自包含的子任务派发给子 agent（独立上下文的另一个 agent）执行，'
      + '用于研究、限定范围的实现、分析等可独立完成的工作，不占用本会话的上下文。'
      + '子 agent 只返回最终结果，不含中间过程。如果派发时它还在运行，运行时会自动送达完成通知；'
      + '结果未齐前不要给用户最终答复。可用 send_message 在运行中追加指令或在结束后继续其对话。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          description: '完整、自包含的任务描述。子 agent 不共享本会话上下文，需要把背景、约束与期望产物全部写清。',
        },
        description: {
          type: 'string',
          description: '3-5 个词的任务简述，用于展示；使用用户当前请求的语言。',
        },
        name: {
          type: 'string',
          description: '可选，子 agent 的短名称，在你创建的子 agent 间唯一：小写字母、数字、连字符，'
            + '字母开头，最长 32 字符；lead 为主控保留。省略时默认 agent-1、agent-2 依次编号。',
        },
        cwd: {
          type: 'string',
          description: '可选，子 agent 的初始工作目录；相对路径按当前目录解析。省略时继承本会话目录。',
        },
        agent_preset: {
          type: 'string',
          enum: [...allowedPresets],
          description: AGENT_PRESET_DESCRIPTION,
        },
      },
      required: ['prompt', 'description'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: 'activation' },
          name: { type: 'string' },
        },
        required: ['kind', 'name'],
      },
      render(_args, value) {
        return [{ type: 'text', text: `started subagent ${value.name}` }]
      },
      presentationMeta(_args, value) {
        return { kind: value.kind, name: value.name }
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec?.agent
      if (!parent) throw new Error('subagent tool requires a calling agent (exec.agent was undefined)')
      // Native parity: provider capabilities were asserted at mount time; the
      // only per-call composition here is the depth cap. The native package
      // resolves depth against the host policy and omits the field entirely
      // when it comes back undefined (fresh-context providers then own depth
      // enforcement); a numeric cap is forwarded as-is. Mirroring that shape
      // matters because request.maxDepth presence switches host-side branches.
      //
      // resolveMaxDepth is host-internal surface: some releases read their own
      // config service unguarded and throw (rc.3 crashed every dispatch with
      // "Cannot read properties of undefined (reading 'maxDepth')"). A throw
      // must degrade to "provider owns depth enforcement" — the same shape the
      // native tool produces for `provider-managed` — never break dispatch.
      const resolvedDepth = safeResolveMaxDepth(ctx, exec)
      const request = {
        ...args.cwd === undefined ? {} : { cwd: args.cwd },
        prompt: [{ type: 'text', text: args.prompt }],
        parent,
        agentPreset: args.agent_preset,
        ...(Number.isFinite(resolvedDepth) ? { maxDepth: resolvedDepth } : {}),
      }
      return {
        kind: 'activation',
        name: (await ctx.subagents.startActivation({
          provider: PROVIDER,
          label: args.description,
          ...args.name === undefined ? {} : { name: args.name },
          ...request,
          signal: exec.signal,
          delivery: 'parent',
        })).name,
      }
    },
  }
}

const PROVIDER = 'spawn'
const ALLOWED_PRESETS = ['devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester']

/**
 * Resolve the delegation depth cap without letting host-internal drift break
 * dispatch. The numeric contract is `1` (the spawn provider enforces depth),
 * but `resolveMaxDepth` itself is a host service method: releases where its
 * config dependency is not initialized throw on any call. Treat every failure
 * shape — missing service, missing method, thrown error — as "provider-managed"
 * and return undefined, which omits `maxDepth` from the activation request.
 */
function safeResolveMaxDepth(ctx, exec) {
  try {
    const resolved = ctx.subagents?.resolveMaxDepth?.(1)
    return Number.isFinite(resolved) ? resolved : undefined
  } catch (error) {
    exec?.log?.warn?.(`resolveMaxDepth 不可用（${error?.message ?? error}），本次派发由宿主自行管理委派深度。`)
    ctx.logger?.warn?.(`devflow-delegation: resolveMaxDepth failed (${error?.message ?? error}); dispatching without maxDepth`)
    return undefined
  }
}

/**
 * Mount the self-implemented delegation tool. Mirrors the native package's
 * provider lifecycle: mount immediately when the spawn provider is already
 * registered, otherwise lazily on `subagent/provider-added`.
 */
export async function apply(ctx) {
  if (ctx.get('agentPresets') === undefined) {
    throw new Error('devflow-delegation: agent preset selection requires the agent-presets service')
  }
  const assertProvider = (provider) => {
    if (!provider?.capabilities?.agentPreset || provider.inheritsParentContext) {
      throw new Error(`devflow-delegation: provider "${provider?.name}" does not support independent agent preset selection`)
    }
    if (!provider.capabilities.depthLimit) {
      throw new Error(`devflow-delegation: provider "${provider?.name}" cannot enforce maxDepth (no depthLimit capability)`)
    }
  }
  let disposeTool
  const mount = (provider) => {
    assertProvider(provider)
    const definition = delegationDefinition(ctx, SESSION_DELEGATION_TOOL, ALLOWED_PRESETS)
    // Registered through the delegationContext wrapper so execute gets the
    // checkpoint reservation and the tool is hidden outside an active team.
    const unregister = delegationContext(ctx).tools.register(definition)
    disposeTool = () => unregister()
  }
  ctx.on?.('subagent/provider-added', (provider) => {
    if (provider.name === PROVIDER && disposeTool === undefined) mount(provider)
  })
  ctx.on?.('subagent/provider-removed', (name) => {
    if (name !== PROVIDER || disposeTool === undefined) return
    disposeTool()
    disposeTool = undefined
  })
  const present = ctx.subagents.getProvider?.(PROVIDER)
  if (present !== undefined) mount(present)
  else ctx.logger?.warn(`subagent provider "${PROVIDER}" not registered yet; the "${SESSION_DELEGATION_TOOL}" tool will register when it appears`)
  // Native parity: the host package registers a `tool:<name>` prompt section
  // guiding parallel dispatch and result collection. Same contract here — the
  // wrapper gates the text to the bound orchestrator session. The host rejects
  // sections without a finite `order` (TypeError at registration), so resolve
  // the centrally allocated TOOL_SUBAGENT position like the native package does.
  if (typeof ctx.systemPrompt?.section === 'function') {
    const order = typeof ctx.systemPrompt.getSectionOrder === 'function'
      ? ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT')
      : undefined
    if (Number.isFinite(order)) {
      ctx.systemPrompt.section({
        name: `tool:${SESSION_DELEGATION_TOOL}`,
        order,
        text: context => {
          if (!currentSessionTeam(context.agent)) return ''
          return `独立派发用 ${SESSION_DELEGATION_TOOL}：多条派发写在同一条助手消息里并行进行，继续做有价值的工作等结果；只剩等待时结束回合，下一个结果会开启新回合。答复用户前收齐完成任务所需的全部子 agent 结果。\n\nBash、格式化工具、代码生成器与脚本并发执行时可能互相覆盖且不检测冲突；集成改动的主控必须复核最终 diff 并运行相关测试。`
        },
      })
    } else {
      ctx.logger?.warn('systemPrompt.getSectionOrder("TOOL_SUBAGENT") unavailable; delegation guidance section skipped')
    }
  }
}
