import { readFile, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  walkFiles, normalizeRel, sha1, isTestFile, isStyleFile,
  DEFAULT_EXTS, DEFAULT_TEST_PATTERNS,
} from './util.js'
import { DEFAULT_IGNORE, resolveConfig } from './config.js'
import { extractFile } from './extract.js'
import { buildGraph } from './graph.js'
import { analyzeImpact } from './impact.js'
import { renderMarkdown, summaryLine } from './report.js'
import { cacheFileFor, defaultCacheDir, readCache, writeCache } from './cache.js'
import { detectProject } from './project.js'
import { isSensitivePath } from './paths.js'
import { buildCandidateTestPoints } from './testpoints.js'
import { makeAnalysisId, saveReport } from './reports/store.js'

async function readText(root, rel) {
  return readFile(join(root, rel), 'utf8')
}

function categoryOf(rel) {
  if (isTestFile(rel, DEFAULT_TEST_PATTERNS)) return 'test'
  if (isStyleFile(rel)) return 'style'
  if (/(^|\/)(locales?|i18n|lang)\//i.test(rel)) return 'i18n'
  if (/\.(vue)$/i.test(rel)) return 'source'
  if (/\.(js|mjs|cjs|ts|jsx|tsx)$/i.test(rel)) return 'source'
  if (/\.(json|ya?ml)$/i.test(rel)) return /(^|\/)(package|tsconfig|jsconfig|vite\.config|vue\.config|webpack\.config)/.test(rel) ? 'build' : 'config'
  if (/\.html$/i.test(rel)) return 'build'
  return 'asset'
}

function languageOf(rel) {
  const ext = rel.slice(rel.lastIndexOf('.')).toLowerCase()
  if (ext === '.vue') return 'vue'
  if (['.js', '.mjs', '.cjs', '.jsx'].includes(ext)) return 'javascript'
  if (['.ts', '.tsx'].includes(ext)) return 'typescript'
  if (['.scss', '.sass'].includes(ext)) return 'scss'
  if (ext === '.css') return 'css'
  if (ext === '.json') return 'json'
  if (ext === '.html') return 'html'
  return 'unknown'
}

export async function detectAliases(root, files) {
  const project = await detectProject({ root, files, readText: rel => readText(root, rel) })
  return project.aliases
}

export async function analyzeProject({
  root,
  changed = [],
  changedTypes = {},
  base = 'HEAD',
  source = 'explicit',
  depth,
  mode = 'full',
  writeReport = false,
  config = {},
  snapshot = null,
  cache,
  cacheDir,
  signal,
  testPatterns = DEFAULT_TEST_PATTERNS,
} = {}) {
  if (!root) throw new Error('analyzeProject: root is required')
  const cfg = resolveConfig(config)
  const maxDepth = depth ?? cfg.maxDepth
  const limit = cfg.limits
  const startedAt = Date.now()

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), limit.analysisTimeoutMs)
  const effectiveSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let truncated = false

  try {
    const files = (await walkFiles(root, {
      ignore: new Set([...DEFAULT_IGNORE, ...cfg.ignore]),
      exts: DEFAULT_EXTS,
      maxFiles: limit.maxFiles,
      signal: effectiveSignal,
    })).filter(file => !isSensitivePath(file.rel))

    const project = await detectProject({ root, files, readText: rel => readText(root, rel) })

    const cacheEnabled = cache ?? cfg.cache.enabled
    const cacheDirValue = cacheDir || cfg.cache.cacheDir || defaultCacheDir()
    const cacheFile = cacheEnabled ? cacheFileFor(cacheDirValue, root) : null
    const cached = cacheFile ? await readCache(cacheFile) : null

    const facts = new Map()
    const entries = {}
    const skipped = []
    let hits = 0
    let misses = 0

    for (const file of files) {
      if (effectiveSignal.aborted) { truncated = true; break }
      if (file.size > limit.maxFileBytes) { skipped.push(file.rel); continue }
      const entry = cached?.entries?.[file.rel]
      if (entry && entry.mtimeMs === file.mtimeMs && entry.size === file.size) {
        facts.set(file.rel, entry.facts)
        entries[file.rel] = entry
        hits += 1
        continue
      }
      try {
        const text = await readText(root, file.rel)
        const current = extractFile(file.rel, text)
        facts.set(file.rel, current)
        entries[file.rel] = { mtimeMs: file.mtimeMs, size: file.size, facts: current }
        misses += 1
      } catch {
        skipped.push(file.rel)
      }
    }

    const graph = await buildGraph({
      root,
      files,
      facts,
      aliases: project.aliases,
      packages: {},
      skipped,
    })

    const cachedBaseline = cached?.root === root
      ? { root, files: Object.fromEntries(Object.entries(cached.entries).map(([rel, entry]) => [rel, entry.facts])) }
      : null
    const baseline = snapshot ?? cachedBaseline
    const usableSnapshot = baseline && (!baseline.root || baseline.root === root) ? baseline : null

    const changedRel = changed.map(normalizeRel)
    const deletedRel = changedRel.filter(rel =>
      !graph.facts.has(rel)
      && (usableSnapshot?.files?.[rel] || changedTypes[rel]?.changeType === 'deleted'))
    const impactReport = analyzeImpact({
      graph,
      changed: changedRel,
      deleted: deletedRel,
      changedTypes,
      snapshot: usableSnapshot,
      maxDepth,
      testPatterns,
      maxNodes: limit.maxNodes,
    })

    if (baseline && !usableSnapshot) {
      impactReport.uncertainty.push({ kind: 'snapshot-mismatch', detail: `快照来自其他工作区：${baseline.root}`, confidence: 'uncertain' })
    }

    const interactionFiles = new Set([...changedRel, ...impactReport.impact.direct.map(item => item.path)])
    const interactions = []
    for (const rel of interactionFiles) {
      const fact = graph.facts.get(rel)
      if (!fact?.interactions?.length) continue
      for (const item of fact.interactions) interactions.push({ file: rel, ...item })
    }
    impactReport.interactions = interactions.slice(0, 120)

    const changedSet = new Set(changedRel)
    const fingerprint = sha1(
      files
        .filter(file => changedSet.has(file.rel))
        .map(file => `${file.rel}:${file.mtimeMs}:${file.size}`)
        .sort()
        .join('\n') || changedRel.sort().join('\n'),
    )
    const analysisId = makeAnalysisId(fingerprint)
    const changeSet = {
      id: analysisId,
      workspaceRoot: root,
      base,
      source,
      fingerprint,
      files: changedRel.map(rel => ({
        path: rel,
        oldPath: changedTypes[rel]?.oldPath,
        changeType: changedTypes[rel]?.changeType ?? 'modified',
        category: categoryOf(rel),
        language: languageOf(rel),
      })),
    }

    const report = {
      schemaVersion: 1,
      analysisId,
      changeSet,
      changed: [...impactReport.changed, ...deletedRel],
      deleted: deletedRel,
      fingerprint,
      impact: impactReport.impact,
      interactions: impactReport.interactions,
      tests: impactReport.impact.tests,
      contracts: impactReport.contracts,
      questions: impactReport.questions,
      candidateTestPoints: [],
      risk: impactReport.risk,
      uncertainty: impactReport.uncertainty,
      stats: {
        ...impactReport.stats,
        cacheHits: hits,
        cacheMisses: misses,
        cacheHit: hits > 0,
        elapsedMs: Date.now() - startedAt,
        truncated,
        mode,
        project: { flavor: project.flavor, store: project.store, bundler: project.bundler },
      },
    }
    if (mode !== 'quick') report.candidateTestPoints = buildCandidateTestPoints(report, { max: 8 })
    else report.candidateTestPoints = []
    report.summary = summaryLine(report)
    const markdown = renderMarkdown(report)

    if (writeReport || cfg.report.defaultWrite) {
      const saved = await saveReport({
        root,
        writeRoot: cfg.report.writeRoot,
        analysisId,
        changeSet,
        report,
        markdown,
      })
      report.reportPath = saved.relDir
    }

    if (cacheFile && !truncated) await writeCache(cacheFile, root, entries, { aliases: project.aliases })

    return {
      graph,
      report,
      markdown,
      summary: report.summary,
      cache: { hits, misses },
      project,
    }
  } finally {
    clearTimeout(timer)
  }
}

export function makeSnapshot(graph) {
  return {
    version: 1,
    createdAt: Date.now(),
    root: graph.root,
    files: Object.fromEntries(graph.facts),
  }
}

export async function saveSnapshot(file, graph) {
  const snapshot = makeSnapshot(graph)
  await writeFile(file, JSON.stringify(snapshot, null, 2), 'utf8')
  return snapshot
}

export async function loadSnapshot(file) {
  try {
    const info = await stat(file)
    if (!info.isFile()) return null
    const text = await readFile(file, 'utf8')
    const data = JSON.parse(text)
    if (data?.version !== 1 || typeof data.files !== 'object') return null
    return data
  } catch {
    return null
  }
}

export { renderMarkdown, summaryLine }
