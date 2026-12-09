/**
 * Helpers shared by more than one DevFlow registration unit.
 *
 * The bundle exposes three independently toggleable Host rows — impact analysis
 * (`index.js`), conventional commit (`commit-plugin.js`), and multi-agent
 * collaboration (`team-plugin.js`) — but they must all agree on two things: which
 * sessions are DevFlow role sub-agents (the preset gate) and what the workspace
 * root is. Keeping that logic here means a toggle can never make one unit
 * disagree with another.
 */

// Role presets from cordis.patch.yml. They are coordination boundaries, not a
// sandbox: this gate only controls which tools are *visible*, and the real
// restriction is which tool rows each preset mounts.
export const ROLE_PRESETS = new Set([
  'devflow-analyst',
  'devflow-developer',
  'devflow-reviewer',
  'devflow-tester',
])

/**
 * Resolve the agent preset id recorded for an agent's session, or undefined
 * when it cannot be determined. Fail-soft on purpose — an unresolved preset
 * service, a missing session, or a lookup error all collapse to undefined so
 * every caller decides its own fail-open behavior. This is the single source
 * the tool gate and the prompt-section gate both read, so they can never
 * disagree about which preset a session runs.
 */
export function presetOfAgent(ctx, agent) {
  const session = agent?.session
  if (!session) return undefined
  let registry
  try {
    registry = ctx.get('agentPresets')
  } catch {
    return undefined
  }
  if (!registry?.presetForSession) return undefined
  try {
    return registry.presetForSession(session) ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Build a `when` condition that hides a tool from the four role presets. The
 * Host row registers tools process-wide, so without a gate a read-only reviewer
 * or the developer would still see `devflow_commit` and could commit without the
 * orchestrator's confirmation flow, and a role subagent could re-enter
 * `devflow_team` and build a second card tree.
 *
 * `impact_analyze` stays visible everywhere: the analyst and tester legitimately
 * want the impact surface.
 *
 * Fail-open on purpose — an undeterminable preset (undefined) keeps the tool
 * visible, so ordinary `standard` sessions never lose it.
 */
export function hideInRolePresets(ctx) {
  return ({ agent }) => {
    const preset = presetOfAgent(ctx, agent)
    return preset === undefined || !ROLE_PRESETS.has(preset)
  }
}

export function createRootResolver(ctx) {
  return exec => {
    const session = exec?.agent?.session
    const workingDirectory = safeWorkingDirectory(ctx)
    if (session && workingDirectory?.get) {
      try {
        const effective = workingDirectory.get(session)
        if (effective) return effective
      } catch {
        // fall through to the session header
      }
    }
    const fallback = session?.header?.cwd ?? workingDirectory?.defaultDirectory ?? process.cwd()
    // Log resolved root for debugging when analysis returns 0 changes.
    if (process.env.DEVFLOW_DEBUG) {
      console.error(`[DevFlow] getRoot resolved: ${fallback} (session=${session?.id}, cwd=${session?.header?.cwd})`)
    }
    return fallback
  }
}

/**
 * The web panel has no session: it resolves the board for the whole plugin
 * workspace. A minimal context (tests, tool-only compositions) may not expose
 * `get`, so this collapses to `process.cwd()` instead of throwing.
 */
export function defaultWorkspaceRoot(ctx) {
  try {
    return ctx.get('workingDirectory')?.defaultDirectory ?? process.cwd()
  } catch {
    return process.cwd()
  }
}

function safeWorkingDirectory(ctx) {
  try {
    return ctx.get('workingDirectory')
  } catch {
    return undefined
  }
}
