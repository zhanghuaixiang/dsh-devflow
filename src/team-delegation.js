import { currentSessionTeam, SESSION_DELEGATION_TOOL } from './team-session.js'

export const name = 'devflow-delegation'
export const inject = ['tools', 'subagents', 'systemPrompt', 'sessionProjections']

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
              return definition.execute(args, exec)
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

export async function apply(ctx) {
  const native = await import('@deepseek-ai/dsh-tool-subagent')
  await native.apply(delegationContext(ctx), {
    provider: 'spawn',
    toolName: SESSION_DELEGATION_TOOL,
    modelSelection: false,
    modelDiscovery: false,
    maxDepth: 1,
    allowedAgentPresets: [
      'devflow-analyst', 'devflow-developer', 'devflow-reviewer', 'devflow-tester',
    ],
  })
}
