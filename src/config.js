export const DEFAULT_IGNORE = [
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.cache', '.output', '.turbo', '.vite', '.idea', '.vscode',
]

export const SENSITIVE_PATTERNS = [
  /^\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx|crt)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/i,
  /^\.npmrc$/i,
  /^\.yarnrc/i,
]

export const DEFAULT_CONFIG = {
  enabled: true,
  maxDepth: 3,
  ignore: DEFAULT_IGNORE,
  base: 'HEAD',
  report: {
    defaultWrite: false,
    maxListed: 8,
    writeRoot: '.dsh/impact',
  },
  limits: {
    maxFiles: 20000,
    maxFileBytes: 1048576,
    maxNodes: 500,
    analysisTimeoutMs: 8000,
  },
  cache: {
    enabled: true,
    cacheDir: '',
  },
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function mergeDeep(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base }
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? mergeDeep(out[key], value) : value
  }
  return out
}

function assert(cond, message) {
  if (!cond) throw new Error(`DevFlow config: ${message}`)
}

export function resolveConfig(raw = {}) {
  const config = mergeDeep(structuredClone(DEFAULT_CONFIG), raw)
  assert(typeof config.enabled === 'boolean', 'enabled must be boolean')
  assert(Number.isInteger(config.maxDepth) && config.maxDepth >= 1 && config.maxDepth <= 4, 'maxDepth must be 1..4')
  assert(Array.isArray(config.ignore) && config.ignore.every(item => typeof item === 'string'), 'ignore must be string[]')
  assert(typeof config.base === 'string' && config.base.length > 0, 'base must be a non-empty string')
  assert(typeof config.report?.defaultWrite === 'boolean', 'report.defaultWrite must be boolean')
  assert(Number.isInteger(config.report?.maxListed) && config.report.maxListed >= 1, 'report.maxListed must be >= 1')
  assert(typeof config.report?.writeRoot === 'string' && config.report.writeRoot.length > 0, 'report.writeRoot must be non-empty')
  assert(Number.isInteger(config.limits?.maxFiles) && config.limits.maxFiles >= 1, 'limits.maxFiles must be >= 1')
  assert(Number.isInteger(config.limits?.maxFileBytes) && config.limits.maxFileBytes >= 1, 'limits.maxFileBytes must be >= 1')
  assert(Number.isInteger(config.limits?.maxNodes) && config.limits.maxNodes >= 1, 'limits.maxNodes must be >= 1')
  assert(Number.isInteger(config.limits?.analysisTimeoutMs) && config.limits.analysisTimeoutMs >= 100, 'limits.analysisTimeoutMs must be >= 100')
  assert(typeof config.cache?.enabled === 'boolean', 'cache.enabled must be boolean')
  assert(typeof config.cache?.cacheDir === 'string', 'cache.cacheDir must be string')
  return config
}
