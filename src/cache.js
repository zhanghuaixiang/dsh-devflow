import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { homedir, platform } from 'node:os'

/** Bump when fact extraction or the cache layout changes. */
export const CACHE_FORMAT = 4
export const ENGINE_VERSION = '0.5.0'

export function defaultCacheDir() {
  if (process.env.IMPACT_SCOPE_CACHE) return process.env.IMPACT_SCOPE_CACHE
  const base = platform() === 'win32'
    ? (process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'))
    : (process.env.XDG_CACHE_HOME || join(homedir(), '.cache'))
  return join(base, 'devflow')
}

export function cacheFileFor(dir, root) {
  const key = createHash('sha1').update(String(root)).digest('hex').slice(0, 16)
  return join(dir, `${key}.json`)
}

export async function readCache(file) {
  if (!file) return null
  try {
    const data = JSON.parse(await readFile(file, 'utf8'))
    if (data?.format !== CACHE_FORMAT || data?.engine !== ENGINE_VERSION) return null
    if (!data?.root || typeof data.entries !== 'object') return null
    return data
  } catch {
    return null
  }
}

export async function writeCache(file, root, entries, meta = {}) {
  if (!file) return
  const payload = {
    format: CACHE_FORMAT,
    engine: ENGINE_VERSION,
    root,
    savedAt: Date.now(),
    ...meta,
    entries,
  }
  const tmp = `${file}.${process.pid}.tmp`
  await mkdir(dirname(file), { recursive: true })
  await writeFile(tmp, JSON.stringify(payload), 'utf8')
  await rename(tmp, file)
}
