import { normalizeRel, readBalanced, topLevelEntries } from './util.js'

const CONFIG_FILES = /^(vite|vue|webpack)\.config\.(js|ts|mjs|cjs)$/

function normalizeAliasTarget(value) {
  if (!value) return ''
  let out = String(value).replace(/\\/g, '/').replace(/^\.\//, '')
  out = out.replace(/\/\*$/, '')
  if (/^[A-Za-z]:\//.test(out)) return out
  out = out.replace(/^\/+/, '')
  return out.replace(/\/+$/, '')
}

function aliasObject(text) {
  const map = {}
  for (const m of text.matchAll(/\balias\s*:\s*\{/g)) {
    const start = text.indexOf('{', m.index)
    const body = readBalanced(text, start, '{', '}')
    if (!body) continue
    for (const entry of topLevelEntries(body.text)) {
      const key = entry.key.replace(/\$$/, '')
      if (!(key === '@' || key === '~' || key.startsWith('@/') || key.startsWith('~/') || key.startsWith('@@'))) continue
      const quoted = entry.value.match(/['"]([^'"]+)['"]/)
      if (quoted) map[key] = quoted[1]
    }
  }
  return map
}

function tsPaths(text) {
  const map = {}
  for (const m of text.matchAll(/"([^"]+)"\s*:\s*\[\s*"([^"]+)"/g)) {
    const key = m[1].replace(/\/\*$/, '')
    const target = m[2].replace(/\/\*$/, '')
    if (key === '@' || key === '~' || key.startsWith('@/')) map[key] = target
  }
  return map
}

/** Detect Vue major version, store library, bundler, and alias map. */
export async function detectProject({ root, files, readText }) {
  const aliases = { '@': 'src', '~': 'src' }
  let pkg = {}
  const pkgFile = files.find(file => file.rel === 'package.json')
  if (pkgFile) {
    try {
      pkg = JSON.parse(await readText(pkgFile.rel))
    } catch {
      pkg = {}
    }
  }
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
  const vueVersion = String(deps.vue ?? '')
  const vueMajor = (vueVersion.match(/(\d+)/) ?? [])[1]
  const flavor = vueMajor === '2' ? 'vue2' : vueMajor ? 'vue3' : 'unknown'
  const store = deps.vuex ? 'vuex' : deps.pinia ? 'pinia' : 'unknown'
  const bundler = (deps.webpack || files.some(file => /^vue\.config\./.test(file.rel))) ? 'webpack' : 'vite'

  const merge = source => {
    for (const [key, value] of Object.entries(source)) {
      const target = normalizeAliasTarget(value)
      if (target) aliases[key] = target
    }
  }

  for (const file of files) {
    if (CONFIG_FILES.test(file.rel) || /^build\/webpack\..*\.js$/.test(file.rel)) {
      let text = ''
      try {
        text = await readText(file.rel)
      } catch {
        continue
      }
      merge(aliasObject(text))
    }
    if (file.rel === 'tsconfig.json' || file.rel === 'jsconfig.json') {
      try {
        merge(tsPaths(await readText(file.rel)))
      } catch {
        // ignore malformed config
      }
    }
  }

  return { aliases, flavor, store, bundler, root: normalizeRel(root) }
}
