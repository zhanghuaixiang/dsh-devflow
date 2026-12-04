import { randomUUID } from 'node:crypto'

const AUTH_TTL_MS = 5 * 60 * 1000

export function createCommandAuth(command, bind) {
  const pending = new WeakMap()
  return {
    issue(agent, args) {
      const token = randomUUID()
      pending.set(agent, { token, args, expiresAt: Date.now() + AUTH_TTL_MS })
      return token
    },
    revoke(agent, token) {
      if (pending.get(agent)?.token === token) pending.delete(agent)
    },
    protect(tool) {
      const { confirmed, ...properties } = tool.parameters.properties
      return {
        ...tool,
        parameters: {
          ...tool.parameters,
          properties: {
            ...properties,
            commandToken: { type: 'string', description: '斜杠命令签发的一次性授权。' },
          },
          required: [...tool.parameters.required, 'commandToken'],
        },
        async execute(args = {}, exec) {
          const agent = exec?.agent
          const grant = pending.get(agent)
          if (!grant || grant.token !== args.commandToken || grant.expiresAt <= Date.now()) {
            throw new Error(`未授权：请先发送 ${command}。`)
          }
          pending.delete(agent)
          const { commandToken, confirmed, ...input } = args
          return tool.execute(bind(input, grant.args), exec)
        },
      }
    },
  }
}
