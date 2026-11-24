import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { toWorkspaceRel } from '../paths.js'

export function makeAnalysisId(fingerprint, date = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}`
  const suffix = String(fingerprint ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'local'
  return `${stamp}-${suffix}`
}

/** Persist one analysis under `<workspace>/<writeRoot>/<analysisId>/`. */
export async function saveReport({ root, writeRoot = '.dsh/impact', analysisId, changeSet, report, markdown }) {
  const relDir = toWorkspaceRel(root, join(writeRoot, analysisId))
  if (!relDir) throw new Error('DevFlow: 报告目录不在工作区内')
  const dir = join(root, relDir)
  await mkdir(dir, { recursive: true })
  await Promise.all([
    writeFile(join(dir, 'change-set.json'), JSON.stringify(changeSet, null, 2), 'utf8'),
    writeFile(join(dir, 'impact-report.json'), JSON.stringify(report, null, 2), 'utf8'),
    writeFile(join(dir, 'report.md'), markdown, 'utf8'),
  ])
  return { dir, relDir }
}

export async function saveTestPoints(dir, testPoints) {
  if (!dir) return null
  const file = join(dir, 'test-points.json')
  await writeFile(file, JSON.stringify({ savedAt: Date.now(), testPoints }, null, 2), 'utf8')
  return file
}
