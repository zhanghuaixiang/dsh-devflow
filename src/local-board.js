import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

/**
 * A local-file ledger behind the same `snapshot`/`apply` face the task board
 * service exposes.
 *
 * When the task board plugin is absent, DevFlow coordination must still run:
 * the checkpoint state machine, the dispatch guards and the result write-backs
 * all speak through `board.snapshot()` / `board.apply(...)`, so a file-backed
 * double keeps every one of those code paths alive with zero changes — the
 * records simply land in the workspace instead of the board ledger. Durability
 * matches what the host itself does for subagent sessions (plain files), so
 * crash recovery and cross-session resume keep working.
 *
 * What this deliberately does NOT implement: the board's run scheduler, the
 * GUI, `registerExtension` interception and board-side column moves. Those are
 * presentation/execution conveniences of the board plugin, not requirements of
 * the DevFlow protocol; the current-session coordinator drives every stage via
 * `devflow_subagent` either way.
 *
 * Layout: one JSON document per workspace root at `.devflow/team-board.json`,
 * holding `tasks` with the same card shape the board projects. `apply` answers
 * a wire-shaped `{schemaVersion, revision, tasks}` and bumps `revision` on
 * every accepted action, mirroring the real ledger's optimistic fingerprint.
 *
 * `apply` is synchronous (like the board service) and serialized through a
 * lock directory whose stale entries (killed process) expire after 15s.
 */

const SCHEMA_VERSION = 7
const STALE_LOCK_MS = 15000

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
  const directory = resolve(rootDirectory, '.devflow')
  const file = resolve(directory, 'team-board.json')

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
      rmdirSyncSilent(temporary)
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

function rmdirSyncSilent(path) {
  try { rmdirSync(path) } catch { /* best effort */ }
}
