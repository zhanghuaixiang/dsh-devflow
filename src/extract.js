import { lineAt, readBalanced, topLevelEntries, unique, flattenKeys, stripComments } from './util.js'

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx'])
const STYLE_EXTS = new Set(['.scss', '.sass', '.css'])

const BUILTIN_TAGS = new Set([
  'div', 'span', 'p', 'a', 'ul', 'ol', 'li', 'img', 'input', 'button', 'form', 'label',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'header', 'footer', 'nav', 'main', 'aside',
  'table', 'thead', 'tbody', 'tr', 'td', 'th', 'select', 'option', 'textarea', 'strong', 'em',
  'small', 'br', 'hr', 'svg', 'path', 'g', 'circle', 'rect', 'line', 'polyline', 'polygon',
  'template', 'slot', 'transition', 'transition-group', 'keep-alive', 'component', 'teleport',
  'suspense', 'fragment', 'router-view', 'router-link', 'routerview', 'routerlink',
])

function emptyFacts(path, kind) {
  return {
    path,
    kind,
    imports: [],
    reexports: [],
    exports: [],
    importBindings: {},
    components: [],
    componentUsages: [],
    routerLinks: [],
    dynamicComponents: [],
    props: [],
    emits: [],
    stores: [],
    storeModules: [],
    storeMembers: [],
    storeUses: [],
    routeUses: [],
    i18nUses: [],
    envs: [],
    styleImports: [],
    scssDefs: { vars: [], mixins: [], placeholders: [] },
    scssRefs: { vars: [], mixins: [], placeholders: [], classes: [], cssVars: [] },
    interactions: [],
    i18nKeys: null,
    optionsName: null,
    isBarrel: false,
  }
}

function mergeFacts(target, part) {
  for (const key of [
    'imports', 'reexports', 'exports', 'components', 'componentUsages', 'routerLinks',
    'dynamicComponents', 'props', 'emits', 'stores', 'storeModules', 'storeMembers', 'storeUses',
    'routeUses', 'i18nUses', 'envs', 'styleImports', 'interactions',
  ]) {
    if (part[key]?.length) target[key].push(...part[key])
  }
  if (part.importBindings) Object.assign(target.importBindings, part.importBindings)
  for (const bucket of ['vars', 'mixins', 'placeholders']) {
    if (part.scssDefs?.[bucket]?.length) target.scssDefs[bucket].push(...part.scssDefs[bucket])
  }
  for (const bucket of ['vars', 'mixins', 'placeholders', 'classes', 'cssVars']) {
    if (part.scssRefs?.[bucket]?.length) target.scssRefs[bucket].push(...part.scssRefs[bucket])
  }
  if (part.i18nKeys) target.i18nKeys = part.i18nKeys
  if (part.optionsName) target.optionsName = part.optionsName
  if (part.isBarrel) target.isBarrel = true
  return target
}

function collapse(text) {
  return String(text).replace(/\s+/g, ' ').trim()
}

function splitTopLevelCommas(text) {
  const parts = []
  let depth = 0
  let quote = null
  let start = 0
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i] ?? ','
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '{' || ch === '[' || ch === '(') depth += 1
    else if (ch === '}' || ch === ']' || ch === ')') depth -= 1
    else if (ch === ',' && depth === 0) {
      const part = text.slice(start, i)
      start = i + 1
      if (part.trim()) parts.push(part)
    }
  }
  return parts
}

function parseClause(clause) {
  const result = { names: [], bindings: {} }
  const c = clause.trim()
  if (!c) return result
  for (const raw of splitTopLevelCommas(c)) {
    const part = raw.trim().replace(/^type\s+/, '')
    if (!part) continue
    if (part.startsWith('{')) {
      const body = part.slice(1, part.lastIndexOf('}'))
      for (const entry of splitTopLevelCommas(body)) {
        const m = entry.trim().match(/^([\w$]+)(?:\s+as\s+([\w$]+))?$/)
        if (!m) continue
        const imported = m[1]
        const local = m[2] ?? m[1]
        result.names.push(imported)
        result.bindings[local] = imported
      }
      continue
    }
    if (/^\*\s+as\s+[\w$]+$/.test(part) || /^\*$/.test(part)) {
      result.names.push('*')
      continue
    }
    const m = part.match(/^([\w$]+)$/)
    if (m) {
      result.names.push('default')
      result.bindings[m[1]] = 'default'
    }
  }
  return result
}

export function extractJs(text, baseLine = 0, path = '') {
  text = stripComments(text)
  const part = {
    imports: [],
    reexports: [],
    exports: [],
    importBindings: {},
    components: [],
    stores: [],
    storeModules: [],
    storeMembers: [],
    storeUses: [],
    emits: [],
    routeUses: [],
    i18nUses: [],
    envs: [],
    optionsName: null,
  }

  for (const m of text.matchAll(/^[ \t]*import\s+([^'"]*?)\s+from\s+['"]([^'"]+)['"]/gm)) {
    const clause = parseClause(m[1])
    const line = baseLine + lineAt(text, m.index)
    part.imports.push({ specifier: m[2], line, kind: 'static', names: clause.names })
    for (const [local, imported] of Object.entries(clause.bindings)) {
      part.importBindings[local] = { specifier: m[2], imported }
    }
  }
  for (const m of text.matchAll(/^[ \t]*import\s+['"]([^'"]+)['"]/gm)) {
    part.imports.push({
      specifier: m[1],
      line: baseLine + lineAt(text, m.index),
      kind: 'side-effect',
      names: [],
    })
  }
  for (const m of text.matchAll(/(^|[^\w$.])import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    part.imports.push({
      specifier: m[2],
      line: baseLine + lineAt(text, m.index + m[1].length),
      kind: 'dynamic',
      names: [],
    })
  }
  for (const m of text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    part.imports.push({ specifier: m[1], line: baseLine + lineAt(text, m.index), kind: 'require', names: [] })
  }
  for (const m of text.matchAll(/^[ \t]*export\s+([^'"]*?)\s+from\s+['"]([^'"]+)['"]/gm)) {
    part.reexports.push({
      specifier: m[2],
      line: baseLine + lineAt(text, m.index),
      names: parseClause(m[1]).names,
    })
  }

  for (const m of text.matchAll(/^[ \t]*export\s+(?:async\s+)?(function|class|const|let|var|type|interface)\s+([\w$]+)/gm)) {
    let signature = collapse(`${m[1]} ${m[2]}`)
    if (m[1] === 'function' || m[1] === 'class') {
      const after = text.slice(m.index + m[0].length)
      const params = after.match(/^\s*\(([^)]*)\)/)
      if (params) signature += `(${collapse(params[1])})`
    }
    part.exports.push({
      name: m[2],
      kind: m[1] === 'type' || m[1] === 'interface' ? 'type' : m[1],
      signature,
      line: baseLine + lineAt(text, m.index),
    })
  }
  const defaultExport = text.match(/^[ \t]*export\s+default\b([^\n;]*)/m)
  if (defaultExport) {
    part.exports.push({
      name: 'default',
      kind: 'default',
      signature: `default ${collapse(defaultExport[1]).slice(0, 80)}`.trim(),
      line: baseLine + lineAt(text, defaultExport.index),
    })
  }
  for (const m of text.matchAll(/^[ \t]*export\s*\{([^}]*)\}(?!\s*from)/gm)) {
    for (const raw of m[1].split(',')) {
      const parts = raw.trim().split(/\s+as\s+/)
      const name = parts[parts.length - 1].trim()
      if (name) part.exports.push({ name, kind: 'alias', signature: `alias ${name}`, line: baseLine + lineAt(text, m.index) })
    }
  }

  for (const m of text.matchAll(/\bcomponents\s*:\s*\{([^}]*)\}/g)) {
    const entries = topLevelEntries(m[1])
    const line = baseLine + lineAt(text, m.index)
    for (const entry of entries) {
      part.components.push({ name: entry.key, local: entry.value.trim() || entry.key, line })
    }
  }

  for (const m of text.matchAll(/\bdefineStore\s*\(\s*['"]([^'"]+)['"]/g)) {
    part.stores.push({ kind: 'pinia', id: m[1], line: baseLine + lineAt(text, m.index) })
  }

  if (/\bnew\s+Vuex\.Store\s*\(/.test(text) || /\bcreateStore\s*\(/.test(text)) {
    const match = text.match(/\bnew\s+Vuex\.Store\s*\(/) ?? text.match(/\bcreateStore\s*\(/)
    part.stores.push({ kind: 'vuex', id: 'root', line: baseLine + lineAt(text, match.index) })
  }

  const isStoreFile = /(^|\/)(store|stores|vuex)(\/|\.|$)/i.test(path) || /\bnew\s+Vuex\.Store\s*\(/.test(text)
  if (isStoreFile) {
    for (const m of text.matchAll(/\bmodules\s*:\s*\{/g)) {
      const start = text.indexOf('{', m.index)
      const body = readBalanced(text, start, '{', '}')
      if (!body) continue
      for (const entry of topLevelEntries(body.text)) {
        part.storeModules.push({ name: entry.key, line: baseLine + lineAt(text, m.index) })
      }
    }
    for (const kind of ['mutations', 'actions', 'getters']) {
      for (const m of text.matchAll(new RegExp(`\\b${kind}\\s*:\\s*\\{`, 'g'))) {
        const start = text.indexOf('{', m.index)
        const body = readBalanced(text, start, '{', '}')
        if (!body) continue
        for (const entry of splitTopLevelCommas(body.text)) {
          const hit = entry.trim().match(/^([A-Za-z_$][\w$]*)\s*(?:\(|:)/)
          if (hit) part.storeMembers.push({ kind, name: hit[1], line: baseLine + lineAt(text, m.index) })
        }
      }
    }
    for (const m of text.matchAll(/\bstate\s*:[^;]{0,80}?\{/g)) {
      const start = text.indexOf('{', m.index)
      const body = readBalanced(text, start, '{', '}')
      if (!body) continue
      for (const entry of splitTopLevelCommas(body.text)) {
        const hit = entry.trim().match(/^([A-Za-z_$][\w$]*)\s*(?:\(|:)/)
        if (hit) part.storeMembers.push({ kind: 'state', name: hit[1], line: baseLine + lineAt(text, m.index) })
      }
    }
  }

  for (const m of text.matchAll(/\$store\.(dispatch|commit)\s*\(\s*['"]([^'"]+)['"]/g)) {
    part.storeUses.push({ kind: m[1], key: m[2], line: baseLine + lineAt(text, m.index) })
  }
  for (const m of text.matchAll(/\$store\.state\.([\w$]+)/g)) {
    part.storeUses.push({ kind: 'state', key: m[1], line: baseLine + lineAt(text, m.index) })
  }
  for (const m of text.matchAll(/\bmap(State|Getters|Actions|Mutations)\s*\(\s*['"]([^'"]+)['"]/g)) {
    part.storeUses.push({ kind: `map${m[1]}`, key: m[2], line: baseLine + lineAt(text, m.index) })
  }
  for (const m of text.matchAll(/\b(use[A-Z][\w$]*Store)\s*\(/g)) {
    part.storeUses.push({ kind: 'use', key: m[1], line: baseLine + lineAt(text, m.index) })
  }
  for (const m of text.matchAll(/\bVue\.component\s*\(\s*['"]([^'"]+)['"]/g)) {
    part.components.push({ name: m[1], local: '', line: baseLine + lineAt(text, m.index) })
  }
  for (const m of text.matchAll(/\$emit\s*\(\s*['"]([^'"]+)['"]/g)) {
    part.emits.push({ name: m[1], line: baseLine + lineAt(text, m.index) })
  }

  for (const m of text.matchAll(/\brouter\.(?:push|replace)\s*\(\s*['"`]([^'"`]*)['"`]/g)) {
    part.routeUses.push({ path: m[1], line: baseLine + lineAt(text, m.index) })
  }
  for (const m of text.matchAll(/\brouter\.(?:push|replace)\s*\(\s*\{([^}]*)\}/g)) {
    const body = m[1]
    const path = body.match(/\bpath\s*:\s*['"]([^'"]+)['"]/)
    const name = body.match(/\bname\s*:\s*['"]([^'"]+)['"]/)
    if (path || name) {
      part.routeUses.push({
        path: path?.[1],
        name: name?.[1],
        line: baseLine + lineAt(text, m.index),
      })
    }
  }

  for (const m of text.matchAll(/\$?t\s*\(\s*['"]([^'"]+)['"]/g)) {
    const prev = text[m.index - 1]
    if (prev && /[\w$]/.test(prev)) continue
    part.i18nUses.push({ key: m[1], line: baseLine + lineAt(text, m.index) })
  }

  for (const m of text.matchAll(/import\.meta\.env\.([A-Z_][A-Z0-9_]*)/g)) {
    part.envs.push({ name: m[1], line: baseLine + lineAt(text, m.index) })
  }

  const defineOptions = text.match(/defineOptions\s*\(\s*\{[^}]*\bname\s*:\s*['"]([^'"]+)['"]/s)
  if (defineOptions) part.optionsName = defineOptions[1]
  if (!part.optionsName) {
    const named = text.match(/export\s+default\s*\{[^}]*\bname\s*:\s*['"]([^'"]+)['"]/s)
    if (named) part.optionsName = named[1]
  }

  return part
}

function splitSfc(text) {
  const blocks = []
  const openRe = /<(script|template|style)\b([^>]*)>/gi
  let m
  while ((m = openRe.exec(text))) {
    const tag = m[1].toLowerCase()
    const attrs = m[2] ?? ''
    const start = m.index + m[0].length
    let end = -1
    if (tag === 'template') {
      const closeRe = /<(\/?)template\b[^>]*>/gi
      closeRe.lastIndex = start
      let depth = 1
      let t
      while ((t = closeRe.exec(text))) {
        if (t[1] === '/') {
          depth -= 1
          if (depth === 0) { end = t.index; break }
        } else depth += 1
      }
    } else {
      const close = `</${tag}>`
      const idx = text.toLowerCase().indexOf(close, start)
      if (idx >= 0) end = idx
    }
    if (end < 0) continue
    blocks.push({ tag, attrs, start, end, content: text.slice(start, end) })
    openRe.lastIndex = end
  }
  return blocks
}

function splitTypeMembers(body) {
  const parts = []
  let depth = 0
  let quote = null
  let start = 0
  for (let i = 0; i <= body.length; i++) {
    const ch = body[i] ?? ';'
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '{' || ch === '[' || ch === '(') depth += 1
    else if (ch === '}' || ch === ']' || ch === ')') depth -= 1
    else if ((ch === ';' || ch === ',' || ch === '\n') && depth === 0) {
      const part = body.slice(start, i).trim()
      start = i + 1
      if (part) parts.push(part)
    }
  }
  return parts
}

function parseProps(content) {
  const props = []
  for (const m of content.matchAll(/defineProps\s*\(\s*\{/g)) {
    const start = content.indexOf('{', m.index)
    const body = readBalanced(content, start, '{', '}')
    if (!body) continue
    for (const entry of topLevelEntries(body.text)) {
      props.push({
        name: entry.key,
        required: /required\s*:\s*true/.test(entry.value),
        hasDefault: /default\s*:/.test(entry.value),
      })
    }
  }
  for (const m of content.matchAll(/defineProps\s*<\s*\{/g)) {
    const start = content.indexOf('{', m.index)
    const body = readBalanced(content, start, '{', '}')
    if (!body) continue
    for (const member of splitTypeMembers(body.text)) {
      const hit = member.match(/^([\w$]+)(\s*\?)?\s*:/)
      if (!hit) continue
      props.push({ name: hit[1], required: !hit[2], hasDefault: false })
    }
  }
  for (const m of content.matchAll(/defineProps\s*<\s*([A-Za-z_$][\w$]*)\s*>/g)) {
    const typeName = m[1]
    const def = new RegExp(`(?:interface|type)\\s+${typeName}\\b[^{]*\\{`).exec(content)
    if (!def) continue
    const start = content.indexOf('{', def.index)
    const body = readBalanced(content, start, '{', '}')
    if (!body) continue
    for (const member of splitTypeMembers(body.text)) {
      const hit = member.match(/^([\w$]+)(\s*\?)?\s*:/)
      if (hit) props.push({ name: hit[1], required: !hit[2], hasDefault: false })
    }
  }
  for (const m of content.matchAll(/defineProps\s*\(\s*\[([^\]]*)\]/g)) {
    for (const s of m[1].matchAll(/['"]([^'"]+)['"]/g)) {
      props.push({ name: s[1], required: false, hasDefault: false })
    }
  }
  for (const m of content.matchAll(/^[ \t]*props\s*:\s*\{/gm)) {
    const start = content.indexOf('{', m.index)
    const body = readBalanced(content, start, '{', '}')
    if (!body) continue
    for (const entry of topLevelEntries(body.text)) {
      props.push({
        name: entry.key,
        required: /required\s*:\s*true/.test(entry.value),
        hasDefault: /default\s*:/.test(entry.value),
      })
    }
  }
  for (const m of content.matchAll(/^[ \t]*props\s*:\s*\[([^\]]*)\]/gm)) {
    for (const s of m[1].matchAll(/['"]([^'"]+)['"]/g)) {
      props.push({ name: s[1], required: false, hasDefault: false })
    }
  }
  const byName = new Map()
  for (const p of props) byName.set(p.name, p)
  return [...byName.values()]
}

function parseEmits(content) {
  const names = []
  for (const m of content.matchAll(/defineEmits\s*([<(])/g)) {
    const open = m[1]
    const start = content.indexOf(open, m.index + m[0].length - 1)
    let scope = ''
    if (open === '(') {
      const body = readBalanced(content, start, '(', ')')
      scope = body ? body.text : content.slice(m.index, m.index + 300)
    } else {
      let depth = 0
      for (let i = start; i < content.length; i++) {
        const ch = content[i]
        if (ch === '=' && content[i + 1] === '>') { i += 1; continue }
        if (ch === '<') depth += 1
        else if (ch === '>') {
          depth -= 1
          if (depth === 0) { scope = content.slice(start + 1, i); break }
        }
      }
      if (!scope) scope = content.slice(m.index, m.index + 300)
    }
    for (const s of scope.matchAll(/['"]([^'"]+)['"]/g)) names.push(s[1])
  }
  for (const m of content.matchAll(/^[ \t]*emits\s*:\s*\[([^\]]*)\]/gm)) {
    for (const s of m[1].matchAll(/['"]([^'"]+)['"]/g)) names.push(s[1])
  }
  for (const m of content.matchAll(/^[ \t]*emits\s*:\s*\{/gm)) {
    const start = content.indexOf('{', m.index)
    const body = readBalanced(content, start, '{', '}')
    if (body) for (const entry of topLevelEntries(body.text)) names.push(entry.key)
  }
  return unique(names).map(name => ({ name }))
}

function extractClassNames(value) {
  if (!value) return []
  const out = []
  for (const token of value.split(/\s+/)) {
    if (!token || token.includes('{') || token.includes('(')) continue
    if (/^[A-Za-z_][\w-]*$/.test(token)) out.push(token)
  }
  for (const s of value.matchAll(/['"]([^'"]+)['"]\s*:/g)) {
    for (const token of s[1].split(/\s+/)) if (/^[A-Za-z_][\w-]*$/.test(token)) out.push(token)
  }
  return out
}

const DIALOG_TAGS = new Set(['el-dialog', 'a-modal', 'van-popup', 'el-drawer', 'a-drawer', 'van-action-sheet', 'dialog', 'el-message-box'])
const FIELD_TAGS = new Set([
  'input', 'textarea', 'select', 'el-input', 'a-input', 'van-field', 'el-select', 'a-select',
  'el-date-picker', 'a-date-picker', 'el-radio-group', 'el-checkbox-group', 'el-switch',
])

function extractTemplate(content, baseLine, facts) {
  content = content.replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ' '))
  for (const m of content.matchAll(/\$?t\s*\(\s*['"]([^'"]+)['"]/g)) {
    const prev = content[m.index - 1]
    if (prev && /[\w$]/.test(prev)) continue
    facts.i18nUses.push({ key: m[1], line: baseLine + lineAt(content, m.index) })
  }
  const tagRe = /<(\/?)([A-Za-z][\w.-]*)((?:"[^"]*"|'[^']*'|[^>])*)>/g
  for (const m of content.matchAll(tagRe)) {
    if (m[1] === '/') continue
    const tag = m[2]
    const attrsText = m[3] ?? ''
    const line = baseLine + lineAt(content, m.index)
    const props = []
    const events = []
    const slots = []
    const classes = []
    const attrMap = {}
    for (const a of attrsText.matchAll(/([:@#]?[A-Za-z_][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g)) {
      const name = a[1]
      const value = a[2] ?? a[3] ?? ''
      attrMap[name] = value
      if (name.startsWith('@') || name.startsWith('v-on:')) events.push(name.replace(/^@|^v-on:/, ''))
      else if (name.startsWith(':') || name.startsWith('v-bind:')) {
        const prop = name.replace(/^:|^v-bind:/, '')
        if (prop === 'class') classes.push(...extractClassNames(value))
        else if (prop === 'is') facts.dynamicComponents.push({ value, line })
        else if (prop !== 'style' && prop !== 'key') props.push(prop)
      } else if (name.startsWith('#') || name.startsWith('v-slot')) {
        slots.push(name.replace(/^#|^v-slot:?/, '') || 'default')
      } else if (name === 'class') classes.push(...extractClassNames(value))
      else if (name.startsWith('v-')) continue
      else if (!['style', 'key', 'ref', 'is'].includes(name)) props.push(name)
    }
    const lower = tag.toLowerCase()
    const clickHandler = attrMap['@click'] ?? attrMap['v-on:click'] ?? attrMap.click ?? ''
    if (DIALOG_TAGS.has(lower) || FIELD_TAGS.has(lower) || clickHandler) {
      const after = content.slice(m.index + m[0].length)
      const textMatch = after.match(/^([^<]{0,80})/)
      const text = textMatch
        ? textMatch[1].replace(/\{\{[\s\S]*?\}\}/g, '').replace(/\s+/g, ' ').trim()
        : ''
      facts.interactions.push({
        tag,
        line,
        kind: DIALOG_TAGS.has(lower) ? 'dialog' : FIELD_TAGS.has(lower) ? 'field' : 'action',
        text: text || attrMap.label || attrMap.title || attrMap['aria-label'] || '',
        title: attrMap.title || attrMap['aria-label'] || '',
        label: attrMap.placeholder || attrMap.label || attrMap.title || attrMap.name || '',
        handler: clickHandler,
      })
    }
    if (!BUILTIN_TAGS.has(lower)) {
      facts.componentUsages.push({
        tag,
        line,
        props: unique(props),
        events: unique(events),
        slots: unique(slots),
        classes: unique(classes),
      })
    } else if (lower === 'router-link') {
      const to = attrsText.match(/\bto\s*=\s*"([^"]*)"/)
      if (to) facts.routerLinks.push({ to: to[1], line })
    }
  }
}

export function extractVue(path, text) {
  const facts = emptyFacts(path, 'vue')
  for (const block of splitSfc(text)) {
    const baseLine = lineAt(text, block.start) - 1
    if (block.tag === 'script') {
      mergeFacts(facts, extractJs(block.content, baseLine, path))
      facts.props.push(...parseProps(block.content))
      facts.emits.push(...parseEmits(block.content))
    } else if (block.tag === 'style') {
      mergeFacts(facts, extractScss(block.content, baseLine))
    } else if (block.tag === 'template') {
      extractTemplate(block.content, baseLine, facts)
    }
  }
  facts.isBarrel = facts.reexports.length > 0 && facts.exports.length === 0
  return facts
}

export function extractScss(text, baseLine = 0) {
  text = stripComments(text)
  const part = {
    styleImports: [],
    scssDefs: { vars: [], mixins: [], placeholders: [] },
    scssRefs: { vars: [], mixins: [], placeholders: [], classes: [], cssVars: [] },
  }
  const defLines = new Set()

  for (const m of text.matchAll(/@(use|forward|import)\s+([^;]+);/g)) {
    const kind = m[1]
    const rest = m[2]
    const line = baseLine + lineAt(text, m.index)
    const specs = [...rest.matchAll(/['"]([^'"]+)['"]/g)]
    const list = specs.length ? specs : rest.trim() ? [{ 1: rest.trim().replace(/\s+as\s+.*$/, '') }] : []
    for (const s of list) part.styleImports.push({ specifier: s[1], line, kind })
  }

  for (const m of text.matchAll(/^\s*\$([\w-]+)\s*:\s*([^;]+);/gm)) {
    const line = baseLine + lineAt(text, m.index)
    defLines.add(line)
    part.scssDefs.vars.push({ name: m[1], value: collapse(m[2]), line })
  }
  for (const m of text.matchAll(/@mixin\s+([\w-]+)/g)) {
    part.scssDefs.mixins.push({ name: m[1], line: baseLine + lineAt(text, m.index) })
  }
  for (const m of text.matchAll(/^\s*(%[\w-]+)/gm)) {
    part.scssDefs.placeholders.push({ name: m[1].slice(1), line: baseLine + lineAt(text, m.index) })
  }

  for (const m of text.matchAll(/@include\s+([\w-]+)/g)) {
    part.scssRefs.mixins.push({ name: m[1], line: baseLine + lineAt(text, m.index) })
  }
  for (const m of text.matchAll(/@extend\s+%([\w-]+)/g)) {
    part.scssRefs.placeholders.push({ name: m[1], line: baseLine + lineAt(text, m.index) })
  }
  for (const m of text.matchAll(/\$([\w-]+)/g)) {
    const line = baseLine + lineAt(text, m.index)
    if (defLines.has(line)) continue
    part.scssRefs.vars.push({ name: m[1], line })
  }
  for (const m of text.matchAll(/(?<![\w.])\.([A-Za-z_][\w-]*)/g)) {
    part.scssRefs.classes.push({ name: m[1], line: baseLine + lineAt(text, m.index) })
  }
  for (const m of text.matchAll(/var\(\s*--([\w-]+)/g)) {
    part.scssRefs.cssVars.push({ name: m[1], line: baseLine + lineAt(text, m.index) })
  }

  return part
}

export function extractJson(path, text) {
  const part = { i18nKeys: null }
  try {
    const data = JSON.parse(text)
    if (data && typeof data === 'object') part.i18nKeys = flattenKeys(data).slice(0, 5000)
  } catch {
    // ignore malformed JSON
  }
  return part
}

export function extractHtml(text, baseLine = 0) {
  const part = { imports: [] }
  for (const m of text.matchAll(/<(script|link)\b[^>]*\b(?:src|href)\s*=\s*["']([^"']+)["']/g)) {
    part.imports.push({
      specifier: m[2],
      line: baseLine + lineAt(text, m.index),
      kind: 'static',
      names: [],
    })
  }
  return part
}

export function extractFile(path, text) {
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase()
  if (ext === '.vue') return extractVue(path, text)
  if (JS_EXTS.has(ext)) {
    const facts = mergeFacts(emptyFacts(path, 'script'), extractJs(text, 0, path))
    facts.isBarrel = facts.reexports.length > 0 && facts.exports.length === 0
    return facts
  }
  if (STYLE_EXTS.has(ext)) return mergeFacts(emptyFacts(path, 'style'), extractScss(text))
  if (ext === '.json') return mergeFacts(emptyFacts(path, 'json'), extractJson(path, text))
  if (ext === '.html') return mergeFacts(emptyFacts(path, 'html'), extractHtml(text))
  return emptyFacts(path, 'other')
}
