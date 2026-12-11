import { randomUUID } from 'node:crypto'

const AUTH_TTL_MS = 5 * 60 * 1000

export function createCommandAuth(command, bind, options = {}) {
  const pending = new WeakMap()
  // Optional escape hatch for collaborative flows: when the slash command
  // token is missing or already consumed, the tool may still proceed if this
  // predicate confirms the session legitimately holds an active collaboration.
  // The granted input is passed through as-is (no `bind`), so the model's
  // fresh arguments win over the original command-line parse.
  const sessionGrant = options.sessionGrant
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
            commandToken: { type: 'string', description: '斜杠命令签发的授权令牌；协作进行期间可凭活跃协作续用。' },
          },
          required: [...tool.parameters.required, 'commandToken'],
        },
        async execute(args = {}, exec) {
          const agent = exec?.agent
          const grant = pending.get(agent)
          const valid = grant && grant.token === args.commandToken && grant.expiresAt > Date.now()
          if (!valid) {
            let granted = false
            if (typeof sessionGrant === 'function') {
              try {
                granted = (await sessionGrant(args, exec)) === true
              } catch {
                granted = false
              }
            }
            if (!granted) throw new Error(`未授权：请先发送 ${command}。`)
            const { commandToken, confirmed, ...input } = args
            return tool.execute(input, exec)
          }
          pending.delete(agent)
          const { commandToken, confirmed, ...input } = args
          return tool.execute(bind(input, grant.args), exec)
        },
      }
    },
  }
}
