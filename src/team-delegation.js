import { currentSessionTeam, SESSION_DELEGATION_TOOL } from './team-session.js'
import { finishCheckpointDispatch, reserveCheckpointStage } from './team-checkpoint.js'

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
              const sessionId = exec.agent.session.id ?? exec.agent.session.header?.id
              const reservation = reserveCheckpointStage(team.board, team.rootTaskId, sessionId, args.agent_preset)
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
                finishCheckpointDispatch(team.board, team.rootTaskId, sessionId, reservation, false)
                throw new Error('原生派发返回的子 Agent 标识不匹配，需核对已有子 Agent，不能重派。')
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
