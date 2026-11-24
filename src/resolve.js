import { dirname, normalizeRel, posixJoin } from './util.js'

const EXTS = ['.vue', '.ts', '.js', '.tsx', '.jsx', '.mjs', '.cjs', '.scss', '.sass', '.css', '.json']

export function makeResolver({ files, aliases = {}, packages = {} }) {
  const set = new Set(files.map(f => f.rel))

  function candidate(base) {
    if (!base) return null
    if (set.has(base)) return base
    for (const ext of EXTS) if (set.has(base + ext)) return base + ext
    for (const ext of EXTS) if (set.has(`${base}/index${ext}`)) return `${base}/index${ext}`
    const dir = dirname(base)
    const name = base.slice(dir ? dir.length + 1 : 0)
    if (name) {
      for (const ext of ['.scss', '.sass']) {
        const partial = posixJoin(dir, `_${name}${ext}`)
        if (set.has(partial)) return partial
      }
    }
    for (const ext of ['.scss', '.sass']) {
      const idx = posixJoin(base, `_index${ext}`)
      if (set.has(idx)) return idx
    }
    return null
  }

  function resolve(specifier, fromRel) {
    if (!specifier) return { kind: 'empty' }
    const clean = specifier.split('?')[0].split('#')[0].trim()
    if (!clean) return { kind: 'empty', specifier: clean }
    if (/^https?:/.test(clean)) return { kind: 'external', specifier: clean }

    if (clean.startsWith('.')) {
      const rel = normalizeRel(posixJoin(dirname(fromRel), clean))
      const hit = candidate(rel)
      return hit ? { kind: 'file', rel: hit } : { kind: 'unresolved', specifier: clean }
    }
    for (const [alias, target] of Object.entries(aliases)) {
      if (clean === alias || clean.startsWith(`${alias}/`)) {
        const rel = normalizeRel(posixJoin(target, clean.slice(alias.length)))
        const hit = candidate(rel)
        return hit ? { kind: 'file', rel: hit } : { kind: 'unresolved', specifier: clean }
      }
    }
    if (clean.startsWith('/')) {
      const hit = candidate(normalizeRel(clean))
      return hit ? { kind: 'file', rel: hit } : { kind: 'unresolved', specifier: clean }
    }
    if (packages[clean]) {
      const hit = candidate(packages[clean])
      if (hit) return { kind: 'file', rel: hit }
    }
    return { kind: 'external', specifier: clean }
  }

  /** Sass resolves bare specifiers against the importing file's directory first. */
  function resolveStyle(specifier, fromRel) {
    if (!specifier) return { kind: 'empty' }
    const clean = specifier.split('?')[0].trim()
    if (/^https?:/.test(clean) || clean.startsWith('~')) return { kind: 'external', specifier: clean }
    if (!clean.startsWith('.') && !clean.startsWith('/') && !Object.keys(aliases).some(a => clean === a || clean.startsWith(`${a}/`))) {
      const local = candidate(normalizeRel(posixJoin(dirname(fromRel), clean)))
      if (local) return { kind: 'file', rel: local }
    }
    return resolve(clean, fromRel)
  }

  return { resolve, resolveStyle, candidate }
}
