import { readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

export const DEFAULT_IGNORE = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.cache', '.output', '.turbo', '.vite', '.idea', '.vscode',
])

export const DEFAULT_EXTS = new Set([
  '.vue', '.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx',
  '.scss', '.sass', '.css', '.json', '.html',
])

export const DEFAULT_TEST_PATTERNS = [
  /(^|\/)[^/]+\.(test|spec)\.(js|ts|jsx|tsx)$/,
  /(^|\/)[^/]+\.(test|spec)\.vue$/,
  /(^|\/)__tests__\//,
  /(^|\/)tests\//,
  /(^|\/)e2e\//,
  /(^|\/)cypress\/e2e\//,
  /\.stories\.(js|ts|jsx|tsx)$/,
]

export function normalizeRel(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

export function dirname(rel) {
  const i = rel.lastIndexOf('/')
  return i < 0 ? '' : rel.slice(0, i)
}

export function basename(rel) {
  const i = rel.lastIndexOf('/')
  return i < 0 ? rel : rel.slice(i + 1)
}

export function stripExt(rel) {
  const base = basename(rel)
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? base : base.slice(0, dot)
}

export function posixJoin(...parts) {
  const out = []
  for (const part of parts) {
    if (!part) continue
    for (const seg of String(part).split('/')) {
      if (!seg || seg === '.') continue
      if (seg === '..') {
        if (out.length) out.pop()
        continue
      }
      out.push(seg)
    }
  }
  return out.join('/')
}

export function lineAt(text, index) {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

export function sha1(text) {
  return createHash('sha1').update(text).digest('hex').slice(0, 20)
}

/** Blank out // and block comments while keeping strings and line numbers intact. */
export function stripComments(text) {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' '
        i += 1
      }
      continue
    }
    if (ch === '/' && next === '*') {
      out += '  '
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out += text[i] === '\n' ? '\n' : ' '
        i += 1
      }
      if (i < text.length) {
        out += '  '
        i += 2
      }
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      out += ch
      i += 1
      while (i < text.length) {
        const c = text[i]
        if (c === '\\') {
          out += c + (text[i + 1] ?? '')
          i += 2
          continue
        }
        out += c
        i += 1
        if (c === quote) break
      }
      continue
    }
    out += ch
    i += 1
  }
  return out
}

export function unique(values) {
  return [...new Set(values.filter(Boolean))]
}

export function flattenKeys(value, prefix = '', out = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (child && typeof child === 'object' && !Array.isArray(child)) flattenKeys(child, path, out)
    else out.push(path)
  }
  return out
}

export function isTestFile(rel, patterns = DEFAULT_TEST_PATTERNS) {
  return patterns.some(re => re.test(rel))
}

export function isStyleFile(rel) {
  return /\.(scss|sass|css)$/i.test(rel)
}

export function isVueFile(rel) {
  return /\.vue$/i.test(rel)
}

export function isJsonFile(rel) {
  return /\.json$/i.test(rel)
}

export async function walkFiles(root, { ignore = DEFAULT_IGNORE, exts = DEFAULT_EXTS, maxFiles = 20000, signal } = {}) {
  const files = []
  const stack = ['']
  while (stack.length) {
    if (signal?.aborted) break
    const dir = stack.pop()
    const abs = dir ? join(root, dir) : root
    let entries
    try {
      entries = await readdir(abs, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name
      if (ignore.has(entry.name)) continue
      if (entry.isDirectory()) {
        stack.push(rel)
        continue
      }
      if (!entry.isFile()) continue
      const dot = entry.name.lastIndexOf('.')
      const ext = dot < 0 ? '' : entry.name.slice(dot).toLowerCase()
      if (!exts.has(ext)) continue
      let info
      try {
        info = await stat(join(root, rel))
      } catch {
        continue
      }
      files.push({ rel, size: info.size, mtimeMs: info.mtimeMs })
      if (files.length >= maxFiles) return files
    }
  }
  return files
}

/** Read the matched text of a balanced pair starting at `start` (which must be the opener). */
export function readBalanced(text, start, open = '{', close = '}') {
  if (text[start] !== open) return null
  let depth = 0
  let quote = null
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === open) depth += 1
    else if (ch === close) {
      depth -= 1
      if (depth === 0) return { text: text.slice(start + 1, i), end: i }
    }
  }
  return null
}

/** Split an object body on top-level commas, keeping `key: value` pairs. */
export function topLevelEntries(body) {
  const entries = []
  let depth = 0
  let quote = null
  let start = 0
  for (let i = 0; i <= body.length; i++) {
    const ch = body[i] ?? ','
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '{' || ch === '[' || ch === '(') depth += 1
    else if (ch === '}' || ch === ']' || ch === ')') depth -= 1
    else if ((ch === ',' || i === body.length) && depth === 0) {
      const part = body.slice(start, i).trim()
      start = i + 1
      if (!part) continue
      const colon = part.indexOf(':')
      const key = (colon < 0 ? part : part.slice(0, colon)).trim().replace(/^['"]|['"]$/g, '')
      if (/^[A-Za-z_$][\w$]*$/.test(key)) entries.push({ key, value: colon < 0 ? '' : part.slice(colon + 1) })
    }
  }
  return entries
}
