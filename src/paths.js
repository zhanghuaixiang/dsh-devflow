import { isAbsolute, relative, resolve } from 'node:path'
import { SENSITIVE_PATTERNS } from './config.js'

/** Resolve a user-supplied path to a workspace-relative POSIX path, or null when it escapes. */
export function toWorkspaceRel(root, input) {
  if (typeof input !== 'string' || !input.trim()) return null
  const value = input.trim()
  const abs = isAbsolute(value) ? resolve(value) : resolve(root, value)
  const rel = relative(root, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.replace(/\\/g, '/')
}

export function isSensitivePath(rel) {
  const base = rel.slice(rel.lastIndexOf('/') + 1)
  return SENSITIVE_PATTERNS.some(pattern => pattern.test(base))
}

export function filterWorkspaceFiles(root, paths) {
  const out = []
  const rejected = []
  for (const item of paths ?? []) {
    const rel = toWorkspaceRel(root, item)
    if (!rel) rejected.push(item)
    else if (isSensitivePath(rel)) rejected.push(item)
    else if (!out.includes(rel)) out.push(rel)
  }
  return { paths: out, rejected }
}
