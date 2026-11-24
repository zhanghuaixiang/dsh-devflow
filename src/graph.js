import { basename, normalizeRel, posixJoin, stripExt } from './util.js'
import { makeResolver } from './resolve.js'

function toPascal(tag) {
  if (!tag.includes('-')) return tag
  return tag.split('-').map(part => part ? part[0].toUpperCase() + part.slice(1) : part).join('')
}

export async function buildGraph({ root, files, facts, aliases = {}, packages = {}, skipped = [] }) {
  const resolver = makeResolver({ files, aliases, packages })
  const edges = []
  const seen = new Set()
  const unresolved = []
  const basenameIndex = new Map()

  function addEdge(from, to, extra) {
    if (!to || to === from) return
    const key = `${from}>${to}>${extra.kind}>${extra.tag ?? extra.specifier ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    edges.push({ from, to, ...extra })
  }

  for (const [rel, fact] of facts) {
    if (fact.kind !== 'vue' && fact.kind !== 'script') continue
    const base = stripExt(rel)
    if (!basenameIndex.has(base)) basenameIndex.set(base, [])
    basenameIndex.get(base).push(rel)
  }

  function resolveComponent(fromRel, fact, usage) {
    const pascal = toPascal(usage.tag)
    const binding = fact.importBindings[pascal] ?? fact.importBindings[usage.tag]
    if (binding) {
      const r = resolver.resolve(binding.specifier, fromRel)
      if (r.kind === 'file') {
        addEdge(fromRel, r.rel, {
          kind: 'component', tag: usage.tag, line: usage.line,
          props: usage.props, events: usage.events,
        })
        return
      }
    }
    const registration = fact.components.find(c =>
      c.name === usage.tag || c.name === pascal || toPascal(c.local) === pascal)
    if (registration) {
      const localBinding = fact.importBindings[registration.local]
      if (localBinding) {
        const r = resolver.resolve(localBinding.specifier, fromRel)
        if (r.kind === 'file') {
          addEdge(fromRel, r.rel, {
            kind: 'component', tag: usage.tag, line: usage.line,
            props: usage.props, events: usage.events,
          })
          return
        }
      }
    }
    const hits = basenameIndex.get(pascal) ?? []
    if (hits.length === 1) {
      addEdge(fromRel, hits[0], {
        kind: 'component-guess', tag: usage.tag, line: usage.line,
        props: usage.props, events: usage.events, guessed: true,
      })
      return
    }
    unresolved.push({ from: fromRel, tag: usage.tag, line: usage.line, reason: hits.length > 1 ? 'ambiguous' : 'no-match' })
  }

  for (const [rel, fact] of facts) {
    for (const imp of fact.imports) {
      const r = resolver.resolve(imp.specifier, rel)
      if (r.kind === 'file') {
        addEdge(rel, r.rel, {
          kind: imp.kind === 'dynamic' ? 'dynamic' : 'import',
          names: imp.names, line: imp.line, specifier: imp.specifier,
        })
      }
    }
    for (const re of fact.reexports) {
      const r = resolver.resolve(re.specifier, rel)
      if (r.kind === 'file') {
        addEdge(rel, r.rel, { kind: 'reexport', names: re.names, line: re.line, specifier: re.specifier })
      }
    }
    for (const st of fact.styleImports) {
      const r = resolver.resolveStyle(st.specifier, rel)
      if (r.kind === 'file') {
        addEdge(rel, r.rel, { kind: 'style', line: st.line, specifier: st.specifier, styleKind: st.kind })
      }
    }
    for (const usage of fact.componentUsages) resolveComponent(rel, fact, usage)
  }

  const rev = new Map()
  for (const edge of edges) {
    if (!rev.has(edge.to)) rev.set(edge.to, [])
    rev.get(edge.to).push(edge)
  }

  return { root, facts, edges, rev, resolver, unresolved, skipped, basenameIndex, files, aliases }
}

export { toPascal }
