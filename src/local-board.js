import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'

/**
 * A local-file ledger behind the same `snapshot`/`apply` face the task board
 * service exposes.
 *
 * When the task board plugin is absent, DevFlow coordination must still run:
 * the checkpoint state machine, the dispatch guards and the result write-backs
 * all speak through `board.snapshot()` / `board.apply(...)`, so a file-backed
 * double keeps every one of those code paths alive with zero changes — the
 * records simply land in the harness data directory instead of the board
 * ledger. Durability matches what the host itself does for subagent sessions
 * (plain files), so crash recovery and cross-session resume keep working.
 *
 * What this deliberately does NOT implement: the board's run scheduler, the
 * GUI, `registerExtension` interception and board-side column moves. Those are
 * presentation/execution conveniences of the board plugin, not requirements of
 * the DevFlow protocol; the current-session coordinator drives every stage via
 * `devflow_subagent` either way.
 *
 * Layout: one JSON document per workspace at
 * `~/.dsh/devflow/team-boards/<hash>.json`, where `<hash>` is a stable digest
 * of the workspace root path. Keeping the document out of the project root
 * means the workspace git tree never sees coordination bookkeeping — the user
 * asked for exactly that (a `.devflow/` directory at the project root reads as
 * uncommitted noise in every `git status`). The per-workspace hash preserves
 * the old one-document-per-workspace isolation, and the legacy in-project
 * `.devflow/team-board.json` is migrated (moved) on first touch so existing
 * in-flight coordination survives the upgrade.
 *
 * `apply` is synchronous (like the board service) and serialized through a
 * lock directory whose stale entries (killed process) expire after 15s.
 */

const SCHEMA_VERSION = 7
const STALE_LOCK_MS = 15000
const LEGACY_DIRECTORY_NAME = '.devflow'

/** Deterministic, collision-free-per-path filename for one workspace root. */
function boardFileName(rootDirectory) {
  const digest = createHash('sha256').update(resolve(rootDirectory)).digest('hex').slice(0, 16)
  return `team-board-${digest}.json`
}

/** The harness data home: `~/.dsh` unless `$DSH_HOME` redirects it. */
function harnessHome() {
  const override = process.env.DSH_HOME?.trim()
  return override ? resolve(override) : resolve(homedir(), '.dsh')
}

function ledgerPaths(rootDirectory) {
  const directory = resolve(harnessHome(), 'devflow', 'team-boards')
  const file = resolve(directory, boardFileName(rootDirectory))
  const legacyFile = resolve(rootDirectory, LEGACY_DIRECTORY_NAME, 'team-board.json')
  return { directory, file, legacyFile }
}

/** Move a pre-0.10.13 in-project ledger into the harness home (best effort). */
function migrateLegacyFile(legacyFile, file) {
  if (!existsSync(legacyFile) || existsSync(file)) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    renameSync(legacyFile, file)
    // Leave the project root spotless: drop the now-empty .devflow directory
    // (git never saw anything but untracked noise in it anyway).
    rmdirSync(dirname(legacyFile))
  } catch {
    // Unreadable or locked legacy state only costs the old records; the
    // coordination restarts fresh rather than blocking entry.
  }
}

function acquireLock(file) {
  const lock = `${file}.lock`
  for (;;) {
    try {
      mkdirSync(lock)
      return true
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // The state directory does not exist yet; create it and retry.
        try { mkdirSync(dirname(file), { recursive: true }) } catch { return false }
        continue
      }
      if (error?.code !== 'EEXIST') return false
      let mtime
      try {
        mtime = statSync(lock).mtimeMs
      } catch {
        continue // lost a race with a releasing owner; retry the mkdir
      }
      if (Date.now() - mtime > STALE_LOCK_MS) {
        try { rmdirSync(lock) } catch { return false }
        continue
      }
      return false
    }
  }
}

function releaseLock(file) {
  try { rmdirSync(`${file}.lock`) } catch { /* stale-lock expiry owns recovery */ }
}

function emptyDocument() {
  return { schemaVersion: SCHEMA_VERSION, revision: 0, tasks: [] }
}

export function createLocalBoardLedger(rootDirectory) {
  const { directory, file, legacyFile } = ledgerPaths(rootDirectory)
  migrateLegacyFile(legacyFile, file)

  const readDocument = () => {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tasks) && Number.isFinite(parsed.revision)) {
        return parsed
      }
    } catch {
      /* absent or corrupt document starts fresh */
    }
    return emptyDocument()
  }

  const writeDocument = document => {
    mkdirSync(directory, { recursive: true })
    const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`
    writeFileSync(temporary, JSON.stringify(document, null, 2))
    try {
      renameSync(temporary, file)
    } catch {
      // Rename can fail across odd filesystems; the plain write still lands.
      writeFileSync(file, JSON.stringify(document, null, 2))
    }
  }

  const board = {
    /** Marks this as the local fallback in diagnostics. */
    source: 'local-file',
    snapshot() {
      return { schemaVersion: SCHEMA_VERSION, revision: readDocument().revision, tasks: readDocument().tasks }
    },
    apply(requestId, action, initiator) {
      if (!acquireLock(file)) throw new Error('本地协作账本被占用，请稍后重试。')
      try {
        const document = readDocument()
        const tasks = document.tasks
        if (action.kind === 'create') {
          tasks.push({ id: action.id ?? requestId, ...action.input, status: 'todo', executions: [] })
        }
        if (action.kind === 'update') {
          const task = tasks.find(item => item.id === action.taskId)
          if (!task) throw new Error(`任务不存在：${action.taskId}`)
          // The real ledger replaces the patch's keys wholesale ({...task,
          // ...patch}); callers spread the previous integrations themselves
          // (team-result record), so a key-level merge here would diverge.
          Object.assign(task, action.patch ?? {})
        }
        if (action.kind === 'record-external-outcome') {
          const task = tasks.find(item => item.id === action.taskId)
          if (!task) throw new Error(`任务不存在：${action.taskId}`)
          // Same execution-row shape the real ledger appends (id, startedAt/
          // endedAt, result, error=summary, initiatedBy, external: true);
          // ownership scans key on initiatedBy/endedAt semantics.
          task.executions.push({ id: requestId, startedAt: Date.now(), endedAt: Date.now(),
            result: action.result, error: action.summary, initiatedBy: action.initiatedBy, external: true })
          task.status = action.result === 'succeeded' ? 'done' : 'failed'
        }
        if (action.kind === 'run') {
          const task = tasks.find(item => item.id === action.taskId)
          if (task) task.status = 'running'
        }
        document.revision += 1
        writeDocument(document)
        return { schemaVersion: SCHEMA_VERSION, revision: document.revision, tasks }
      } finally {
        releaseLock(file)
      }
    },
  }
  return board
}
