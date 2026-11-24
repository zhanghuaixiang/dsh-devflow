import { isTestFile, isStyleFile, basename, stripExt, unique } from './util.js'

function byName(list, name) {
  return list.find(item => item.name === name)
}

export function diffFacts(prev, cur) {
  const out = {
    exports: { added: [], removed: [], changed: [] },
    props: { added: [], removed: [], requiredChanged: [] },
    emits: { removed: [] },
    scss: { varsChanged: [], varsRemoved: [], mixinsChanged: [], placeholdersChanged: [] },
    i18n: { removed: [] },
    store: { membersRemoved: [], modulesRemoved: [], storesRemoved: [] },
  }
  if (!prev || !cur) return out

  const prevExports = new Map(prev.exports.map(item => [item.name, item]))
  const curExports = new Map(cur.exports.map(item => [item.name, item]))
  for (const [name, item] of prevExports) {
    const now = curExports.get(name)
    if (!now) out.exports.removed.push({ name, signature: item.signature })
    else if (now.signature !== item.signature) out.exports.changed.push({ name, before: item.signature, after: now.signature })
  }
  for (const [name] of curExports) if (!prevExports.has(name)) out.exports.added.push({ name })

  for (const item of cur.props) {
    const before = byName(prev.props, item.name)
    if (!before) out.props.added.push({ name: item.name, required: item.required })
    else if (!before.required && item.required) out.props.requiredChanged.push({ name: item.name })
  }
  for (const item of prev.props) if (!byName(cur.props, item.name)) out.props.removed.push({ name: item.name })

  for (const item of prev.emits) if (!byName(cur.emits, item.name)) out.emits.removed.push({ name: item.name })

  const prevVars = new Map(prev.scssDefs.vars.map(item => [item.name, item]))
  const curVars = new Map(cur.scssDefs.vars.map(item => [item.name, item]))
  for (const [name, item] of prevVars) {
    const now = curVars.get(name)
    if (!now) out.scss.varsRemoved.push({ name, value: item.value })
    else if (now.value !== item.value) out.scss.varsChanged.push({ name, before: item.value, after: now.value })
  }
  const prevMixins = new Set(prev.scssDefs.mixins.map(item => item.name))
  const curMixins = new Set(cur.scssDefs.mixins.map(item => item.name))
  for (const name of prevMixins) if (!curMixins.has(name)) out.scss.mixinsChanged.push({ name })
  const prevPlaceholders = new Set(prev.scssDefs.placeholders.map(item => item.name))
  const curPlaceholders = new Set(cur.scssDefs.placeholders.map(item => item.name))
  for (const name of prevPlaceholders) if (!curPlaceholders.has(name)) out.scss.placeholdersChanged.push({ name })

  if (prev.i18nKeys && cur.i18nKeys) {
    const now = new Set(cur.i18nKeys)
    for (const key of prev.i18nKeys) if (!now.has(key)) out.i18n.removed.push({ key })
  }

  const prevMembers = new Map((prev.storeMembers ?? []).map(item => [`${item.kind}:${item.name}`, item]))
  const curMembers = new Map((cur.storeMembers ?? []).map(item => [`${item.kind}:${item.name}`, item]))
  for (const [key, item] of prevMembers) if (!curMembers.has(key)) out.store.membersRemoved.push({ ...item })

  const prevModules = new Set((prev.storeModules ?? []).map(item => item.name))
  const curModules = new Set((cur.storeModules ?? []).map(item => item.name))
  for (const name of prevModules) if (!curModules.has(name)) out.store.modulesRemoved.push({ name })

  const prevStores = new Set((prev.stores ?? []).map(item => item.id))
  const curStores = new Set((cur.stores ?? []).map(item => item.id))
  for (const id of prevStores) if (!curStores.has(id)) out.store.storesRemoved.push({ id })

  return out
}

function edgeConfidence(edge) {
  return edge.kind === 'component-guess' || edge.kind === 'dynamic' ? 'inferred' : 'confirmed'
}

function matchEdge(edge, symbols) {
  if (edge.kind === 'component' || edge.kind === 'component-guess' || edge.kind === 'style') {
    return { matched: true, symbols: new Set(['*']) }
  }
  if (symbols.has('*')) return { matched: true, symbols: new Set(['*']) }
  const names = edge.names ?? []
  if (symbols.size === 0 || names.length === 0 || names.includes('*')) {
    return { matched: true, symbols: symbols.size ? new Set(symbols) : new Set(['*']) }
  }
  const hit = [...symbols].filter(symbol => names.includes(symbol))
  return hit.length ? { matched: true, symbols: new Set(hit) } : { matched: false }
}

export function reverseClosure(graph, seeds, { maxDepth = 3, maxNodes = 500 } = {}) {
  const visited = new Map()
  const queue = []
  for (const seed of seeds) {
    const symbols = seed.symbols ?? new Set()
    visited.set(seed.file, { depth: 0, via: null, symbols, confidence: 'confirmed' })
    queue.push(seed.file)
  }
  let nodes = 0
  while (queue.length) {
    const rel = queue.shift()
    const info = visited.get(rel)
    if (!info || info.depth >= maxDepth) continue
    for (const edge of graph.rev.get(rel) ?? []) {
      const match = matchEdge(edge, info.symbols)
      if (!match.matched) continue
      const existing = visited.get(edge.from)
      if (existing) {
        for (const symbol of match.symbols) existing.symbols.add(symbol)
        continue
      }
      nodes += 1
      if (nodes > maxNodes) return visited
      visited.set(edge.from, {
        depth: info.depth + 1,
        via: {
          from: rel,
          kind: edge.kind,
          line: edge.line,
          tag: edge.tag,
          relation: edge.kind,
        },
        symbols: match.symbols,
        confidence: edgeConfidence(edge),
      })
      queue.push(edge.from)
    }
  }
  return visited
}

function chainOf(visited, rel) {
  const chain = []
  let cur = rel
  let guard = 0
  while (cur && guard < 20) {
    chain.push(cur)
    const info = visited.get(cur)
    if (!info?.via) break
    cur = info.via.from
    guard += 1
  }
  return chain.reverse()
}

function isRouterFile(rel) {
  return /(^|\/)(router|routes)(\/|\.|$)/i.test(rel) || /(^|\/)router\.(js|ts)$/i.test(rel)
}

function looksLikeLocale(rel) {
  return /(^|\/)(locales?|i18n|lang)\//i.test(rel) || /(^|\/)[a-z]{2}(-[A-Z]{2})?\.json$/.test(rel)
}

function isE2EFile(rel) {
  return /(^|\/)(e2e|cypress\/e2e)\//i.test(rel) || /\.e2e\.(js|ts)$/i.test(rel)
}

function seedSymbols(diff) {
  if (!diff) return new Set()
  const symbols = new Set()
  for (const item of diff.exports.removed) symbols.add(item.name)
  for (const item of diff.exports.changed) symbols.add(item.name)
  for (const item of diff.props.requiredChanged) symbols.add(item.name)
  for (const item of diff.props.removed) symbols.add(item.name)
  for (const item of diff.emits.removed) symbols.add(item.name)
  for (const item of diff.store.membersRemoved) symbols.add(item.name)
  return symbols
}

export function analyzeImpact({
  graph,
  changed,
  deleted = [],
  changedTypes = {},
  snapshot = null,
  maxDepth = 3,
  testPatterns,
  maxNodes = 500,
}) {
  const changedRel = unique(changed.map(path => path.replace(/\\/g, '/').replace(/^\.\//, '')))
  const present = changedRel.filter(rel => graph.facts.has(rel))
  const missing = changedRel.filter(rel => !graph.facts.has(rel))

  const diffs = new Map()
  for (const rel of present) diffs.set(rel, diffFacts(snapshot?.files?.[rel], graph.facts.get(rel)))

  const seeds = present.map(rel => ({ file: rel, symbols: seedSymbols(diffs.get(rel)) }))
  const visited = reverseClosure(graph, seeds, { maxDepth, maxNodes })

  const direct = []
  const transitive = []
  for (const [rel, info] of visited) {
    if (info.depth === 0) continue
    const item = {
      path: rel,
      depth: info.depth,
      kind: info.via?.kind,
      line: info.via?.line,
      tag: info.via?.tag,
      symbols: [...info.symbols],
      confidence: info.confidence,
      evidence: [{ file: info.via?.from, line: info.via?.line, relation: info.via?.relation, source: 'static' }],
      chain: chainOf(visited, rel),
    }
    if (info.depth === 1) direct.push(item)
    else transitive.push(item)
  }
  direct.sort((a, b) => a.path.localeCompare(b.path))
  transitive.sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path))

  const barrels = []
  for (const [rel, info] of visited) {
    if (!graph.facts.get(rel)?.isBarrel) continue
    barrels.push({ path: rel, forwardedSymbols: info.symbols.has('*') ? 0 : info.symbols.size })
  }

  const entrypoints = []
  for (const rel of visited.keys()) {
    const fact = graph.facts.get(rel)
    if (!fact) continue
    if (!['vue', 'script', 'html'].includes(fact.kind)) continue
    if (isTestFile(rel, testPatterns)) continue
    if (!graph.rev.has(rel)) entrypoints.push({ path: rel, reason: 'no-importer', confidence: 'confirmed' })
  }

  const testsAll = [...visited.entries()]
    .filter(([rel]) => isTestFile(rel, testPatterns))
    .map(([rel, info]) => ({ path: rel, depth: info.depth, chain: chainOf(visited, rel) }))
    .sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path))

  const changedNames = present.map(rel => stripExt(basename(rel)).toLowerCase())
  const shouldRun = []
  for (const rel of graph.facts.keys()) {
    if (!isTestFile(rel, testPatterns)) continue
    if (testsAll.some(item => item.path === rel)) continue
    const lower = rel.toLowerCase()
    if (changedNames.some(name => name && lower.includes(name))) shouldRun.push({ path: rel, reason: 'name-match', confidence: 'inferred' })
  }

  const gaps = []
  for (const rel of present) {
    const fact = graph.facts.get(rel)
    if (!fact || (fact.kind !== 'vue' && fact.kind !== 'script')) continue
    if (isTestFile(rel, testPatterns)) continue
    if (testsAll.some(item => item.chain.includes(rel))) continue
    const name = stripExt(basename(rel)).toLowerCase()
    const e2eHit = shouldRun.some(item => isE2EFile(item.path) && item.path.toLowerCase().includes(name))
    gaps.push({ target: rel, reason: e2eHit ? 'only-e2e' : 'no-test', confidence: e2eHit ? 'inferred' : 'confirmed' })
  }

  const styleConsumers = []
  const styleSeen = new Set()
  const i18nUsages = []
  const storeUsages = []
  for (const rel of present) {
    if (isStyleFile(rel)) {
      for (const edge of graph.rev.get(rel) ?? []) {
        if (edge.kind === 'style' && !styleSeen.has(edge.from)) {
          styleSeen.add(edge.from)
          styleConsumers.push({ path: edge.from, line: edge.line, confidence: 'confirmed' })
        }
      }
    }
    if (looksLikeLocale(rel)) {
      for (const { key } of diffs.get(rel)?.i18n.removed ?? []) {
        for (const [file, fact] of graph.facts) {
          for (const use of fact.i18nUses) if (use.key === key) i18nUsages.push({ key, path: file, line: use.line })
        }
      }
    }
    for (const item of diffs.get(rel)?.store.membersRemoved ?? []) {
      for (const [file, fact] of graph.facts) {
        for (const use of fact.storeUses ?? []) {
          if (use.key === item.name || use.key.endsWith(`/${item.name}`)) {
            storeUsages.push({ kind: item.kind, name: item.name, key: use.key, path: file, line: use.line })
          }
        }
      }
    }
  }

  const contracts = []
  for (const rel of present) {
    const diff = diffs.get(rel)
    for (const item of diff.exports.removed) contracts.push({ kind: 'export-removed', file: rel, symbol: item.name, detail: `导出移除：${item.signature}`, confidence: 'confirmed' })
    for (const item of diff.exports.changed) contracts.push({ kind: 'signature-changed', file: rel, symbol: item.name, detail: `${item.before} → ${item.after}`, confidence: 'confirmed' })
    for (const item of diff.props.requiredChanged) contracts.push({ kind: 'prop-required', file: rel, symbol: item.name, detail: 'prop 由可选变必填', confidence: 'confirmed' })
    for (const item of diff.props.added) if (item.required) contracts.push({ kind: 'prop-added-required', file: rel, symbol: item.name, detail: '新增必填 prop', confidence: 'confirmed' })
    for (const item of diff.emits.removed) contracts.push({ kind: 'emit-removed', file: rel, symbol: item.name, detail: '事件移除', confidence: 'confirmed' })
    for (const item of diff.scss.varsChanged) contracts.push({ kind: 'scss-var-changed', file: rel, symbol: `$${item.name}`, detail: `${item.before} → ${item.after}`, confidence: 'confirmed' })
    for (const item of diff.scss.varsRemoved) contracts.push({ kind: 'scss-var-removed', file: rel, symbol: `$${item.name}`, detail: '变量移除', confidence: 'confirmed' })
    for (const item of diff.store.membersRemoved) contracts.push({ kind: 'store-member-removed', file: rel, symbol: item.name, detail: `${item.kind} 移除`, confidence: 'inferred' })
    for (const item of diff.store.modulesRemoved) contracts.push({ kind: 'store-module-removed', file: rel, symbol: item.name, detail: 'Vuex 模块移除', confidence: 'inferred' })
    if (looksLikeLocale(rel)) for (const item of diff.i18n.removed) contracts.push({ kind: 'i18n-removed', file: rel, symbol: item.key, detail: '文案 key 移除', confidence: 'confirmed' })
  }
  for (const rel of deleted) {
    contracts.push({ kind: 'file-deleted', file: rel, symbol: '', detail: '文件被删除', confidence: 'confirmed' })
  }

  const rules = []
  let level = 'low'
  const raise = (next, rule) => {
    if (next === 'high' || (next === 'medium' && level === 'low')) level = next
    if (!rules.includes(rule)) rules.push(rule)
  }
  const contractKinds = new Set(contracts.map(item => item.kind))
  if (['export-removed', 'signature-changed', 'i18n-removed', 'emit-removed', 'prop-added-required', 'prop-required'].some(kind => contractKinds.has(kind))) raise('high', 'contract-change')
  if (['store-member-removed', 'store-module-removed'].some(kind => contractKinds.has(kind))) raise('high', 'store-contract')
  if (deleted.length) raise('high', 'file-deleted')
  if (present.some(isRouterFile)) raise('high', 'router-changed')
  if (styleConsumers.length >= 3) raise('high', 'shared-style-change')
  else if (styleConsumers.length > 0) raise('medium', 'style-change')
  if (transitive.length >= 10) raise('medium', 'wide-fanout')
  if (gaps.length > 0) raise('medium', 'coverage-gap')
  if (present.some(rel => entrypoints.some(item => item.path === rel))) raise('medium', 'entry-affected')

  const questions = []
  const pushQ = (question) => { if (questions.length < 8) questions.push({ id: `q${questions.length + 1}`, ...question }) }

  for (const rel of present) {
    const fact = graph.facts.get(rel)
    const diff = diffs.get(rel)
    if (!fact || !diff) continue
    if (fact.kind === 'vue') {
      for (const item of diff.props.added) {
        if (!item.required) continue
        const usages = (graph.rev.get(rel) ?? []).filter(edge => edge.kind === 'component' || edge.kind === 'component-guess')
        const missing = usages.filter(edge => !(edge.props ?? []).includes(item.name))
        pushQ({
          q: `组件 \`${rel}\` 新增必填 prop \`${item.name}\`，${missing.length} 处使用未传`,
          evidence: missing.slice(0, 3).map(edge => `${edge.from}:${edge.line}`),
          kind: 'contract',
        })
      }
      for (const item of diff.emits.removed) {
        const listeners = (graph.rev.get(rel) ?? []).filter(edge => (edge.events ?? []).includes(item.name))
        pushQ({
          q: `组件 \`${rel}\` 移除事件 \`${item.name}\`，${listeners.length} 处监听受影响`,
          evidence: listeners.slice(0, 3).map(edge => `${edge.from}:${edge.line}`),
          kind: 'contract',
        })
      }
    }
  }
  for (const rel of present) {
    const diff = diffs.get(rel)
    if (!diff) continue
    const styleChanged = diff.scss.varsChanged.length + diff.scss.varsRemoved.length + diff.scss.mixinsChanged.length
    if (styleChanged > 0 && styleConsumers.length > 0) {
      pushQ({
        q: `样式契约变更（${[...diff.scss.varsChanged, ...diff.scss.varsRemoved].map(item => `$${item.name}`).slice(0, 3).join('、')}），影响 ${styleConsumers.length} 个文件`,
        evidence: styleConsumers.slice(0, 3).map(item => `${item.path}:${item.line ?? 1}`),
        kind: 'ui',
      })
    }
    if (diff.i18n.removed.length && i18nUsages.length) {
      const keys = diff.i18n.removed.map(item => item.key).slice(0, 3)
      pushQ({
        q: `文案 key 移除（${keys.join('、')}），${i18nUsages.length} 处仍在使用`,
        evidence: i18nUsages.slice(0, 3).map(item => `${item.path}:${item.line}`),
        kind: 'ui',
      })
    }
  }
  if (storeUsages.length) {
    pushQ({
      q: `Store 契约变更：${storeUsages.length} 处 dispatch/commit/map* 使用受影响`,
      evidence: storeUsages.slice(0, 3).map(item => `${item.path}:${item.line}`),
      kind: 'behavior',
    })
  }
  for (const gap of gaps.slice(0, 3)) {
    pushQ({
      q: gap.reason === 'only-e2e'
        ? `\`${gap.target}\` 只有 E2E 覆盖，建议补组件/单元测试或说明理由`
        : `\`${gap.target}\` 没有覆盖它的测试，需补充或说明理由`,
      evidence: [gap.target],
      kind: 'behavior',
    })
  }
  if (present.some(isRouterFile)) {
    const uses = []
    for (const [rel, fact] of graph.facts) for (const use of fact.routeUses) uses.push({ rel, line: use.line, path: use.path, name: use.name })
    if (uses.length) {
      pushQ({
        q: `路由文件变更：${uses.length} 处 push/replace 需要核对跳转目标`,
        evidence: uses.slice(0, 3).map(item => `${item.rel}:${item.line}`),
        kind: 'behavior',
      })
    } else {
      pushQ({
        q: '路由文件变更：核对路由表与所有 `<router-link>` / `route.name` 引用',
        evidence: present.filter(isRouterFile).slice(0, 3),
        kind: 'behavior',
      })
    }
  }

  const uncertainty = []
  for (const rel of present) {
    for (const edge of graph.rev.get(rel) ?? []) {
      if (edge.guessed) uncertainty.push({ kind: 'component-guessed', detail: `${edge.from}:${edge.line} <${edge.tag}> → ${rel}（按文件名推断）`, confidence: 'inferred' })
    }
  }
  for (const item of graph.unresolved.slice(0, 10)) uncertainty.push({ kind: 'component-unresolved', detail: `${item.from}:${item.line} <${item.tag}>（${item.reason}）`, confidence: 'uncertain' })
  for (const rel of graph.skipped.slice(0, 10)) uncertainty.push({ kind: 'skipped', detail: rel, confidence: 'uncertain' })
  for (const rel of present) {
    if (graph.facts.get(rel)?.kind === 'vue') {
      for (const usage of graph.facts.get(rel).dynamicComponents) {
        uncertainty.push({ kind: 'dynamic-component', detail: `${rel}:${usage.line} :is="${usage.value}"`, confidence: 'uncertain' })
      }
    }
  }
  for (const rel of missing) uncertainty.push({ kind: 'changed-missing', detail: rel, confidence: 'uncertain' })

  return {
    schema: 1,
    changed: present,
    deleted,
    changedTypes,
    impact: { direct, transitive, entrypoints, barrels, tests: { mustRun: testsAll, shouldRun, gaps }, styleConsumers, i18nUsages, storeUsages },
    contracts,
    questions,
    risk: { level, rules },
    uncertainty,
    diffs,
    stats: { files: graph.facts.size, edges: graph.edges.length, changed: present.length, maxDepth },
  }
}
