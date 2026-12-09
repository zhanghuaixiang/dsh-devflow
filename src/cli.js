#!/usr/bin/env node
import { resolve } from 'node:path'
import { analyzeProject, loadSnapshot, saveSnapshot } from './analyze.js'
import { resolveConfig } from './config.js'
import { collectGitChanges, collectRangeChanges } from './changes/git.js'

function parseArgs(argv) {
  const args = { changed: [], json: false, cache: true, writeReport: false, mode: 'full' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => argv[++i]
    if (arg === '--root') args.root = next()
    else if (arg === '--changed') args.changed.push(...String(next()).split(',').map(s => s.trim()).filter(Boolean))
    else if (arg === '--base') args.base = next()
    else if (arg === '--range') args.range = next()
    else if (arg === '--depth') args.depth = Number(next())
    else if (arg === '--mode') args.mode = next()
    else if (arg === '--snapshot') args.snapshot = resolve(next())
    else if (arg === '--cache-dir') args.cacheDir = resolve(next())
    else if (arg === '--no-cache') args.cache = false
    else if (arg === '--write-report') args.writeReport = true
    else if (arg === '--json') args.json = true
    else if (arg === '--help' || arg === '-h') args.help = true
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(`DevFlow CLI

  node src/cli.js --root <dir> [--changed <a,b>] [--base HEAD] [--range A..B] [--depth 3]
                   [--mode quick|full] [--snapshot <file>] [--write-report]
                   [--cache-dir <dir>] [--no-cache] [--json]

  --changed     comma-separated workspace-relative files; omitted -> Git working tree
  --base        Git base (default: HEAD)
  --range       Git commit range (e.g. HEAD~3..HEAD); conflicts with --changed/--base
  --snapshot    JSON fact snapshot; read for diff, written after analysis
  --write-report  save change-set/impact-report/report.md under .dsh/impact/<id>/
  --no-cache    disable the incremental fact cache`)
    return
  }
  const root = resolve(args.root ?? process.cwd())
  const config = resolveConfig({})
  const snapshot = args.snapshot ? await loadSnapshot(args.snapshot) : null

  // Range-mode conflict checks before any collection: ambiguous input must
  // fail loudly rather than silently prefer one source over the other.
  if (args.range != null) {
    if (args.changed.length) {
      console.error('DevFlow: --range 与 --changed 不能同时使用。')
      process.exitCode = 2
      return
    }
    if (args.base != null) {
      console.error('DevFlow: --range 与 --base 不能同时使用（区间自带两端）。')
      process.exitCode = 2
      return
    }
    const sep = String(args.range).indexOf('..')
    if (sep <= 0 || sep + 2 >= String(args.range).length || String(args.range).includes('...')) {
      console.error('DevFlow: --range 需要两点式 A..B（如 HEAD~3..HEAD）。')
      process.exitCode = 2
      return
    }
  }

  let changed = args.changed
  let changedTypes = {}
  let base = args.base ?? config.base
  let source = 'explicit'
  if (args.range != null) {
    const sep = args.range.indexOf('..')
    const from = args.range.slice(0, sep)
    const to = args.range.slice(sep + 2)
    const git = await collectRangeChanges({ root, range: { from, to } })
    if (git.kind === 'not-git') {
      console.error('DevFlow: 未检测到 Git 工作区；请用 --changed 指定文件。')
      process.exitCode = 2
      return
    }
    changed = git.files.map(file => file.path)
    changedTypes = Object.fromEntries(git.files.map(file => [file.path, { changeType: file.changeType, oldPath: file.oldPath }]))
    base = git.base
    source = 'git-range'
  } else if (!changed.length) {
    const git = await collectGitChanges({ root, base })
    if (git.kind === 'not-git') {
      console.error('DevFlow: 未检测到 Git 工作区；请用 --changed 指定文件。')
      process.exitCode = 2
      return
    }
    changed = git.files.map(file => file.path)
    changedTypes = Object.fromEntries(git.files.map(file => [file.path, { changeType: file.changeType, oldPath: file.oldPath }]))
    base = git.base
    source = 'git'
  }
  const { graph, report, markdown } = await analyzeProject({
    root,
    changed,
    changedTypes,
    base,
    source,
    depth: args.depth,
    mode: args.mode,
    writeReport: args.writeReport,
    config,
    snapshot,
    cache: args.cache,
    ...(args.cacheDir ? { cacheDir: args.cacheDir } : {}),
  })
  if (args.snapshot) await saveSnapshot(args.snapshot, graph)
  console.log(args.json ? JSON.stringify(report, null, 2) : markdown)
}

main().catch(error => {
  console.error(error?.stack ?? String(error))
  process.exitCode = 1
})
