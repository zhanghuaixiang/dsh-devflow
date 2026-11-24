const LEVEL_TEXT = { low: '低', medium: '中', high: '高' }

export function summaryLine(report) {
  const level = LEVEL_TEXT[report.risk.level] ?? report.risk.level
  const tests = report.impact.tests.mustRun.length
  const gaps = report.impact.tests.gaps.length
  const points = report.candidateTestPoints?.length ?? 0
  return `风险 ${level}｜变更 ${report.changed.length} 个文件｜直接依赖 ${report.impact.direct.length}｜必须跑测试 ${tests}｜缺口 ${gaps}｜测试点候选 ${points}`
}

export function renderSummary(report, maxLines = 40) {
  const lines = []
  lines.push(`DevFlow：${summaryLine(report)}`)
  if (report.risk.rules.length) lines.push(`规则：${report.risk.rules.join('、')}`)
  lines.push('')
  lines.push('主要影响：')
  for (const item of report.impact.direct.slice(0, 6)) {
    const relation = item.kind ? `${item.kind}` : 'depends'
    lines.push(`- ${item.path}（${relation}${item.confidence === 'inferred' ? '，推断' : ''}）`)
  }
  if (report.impact.barrels?.length) {
    lines.push(`- barrel 转发：${report.impact.barrels.slice(0, 3).map(item => item.path).join('、')}`)
  }
  if (report.contracts.length) {
    lines.push('')
    lines.push('契约变化：')
    for (const item of report.contracts.slice(0, 5)) lines.push(`- ${item.kind}：${item.file}${item.symbol ? ` · ${item.symbol}` : ''}`)
  }
  lines.push('')
  lines.push('必须跑测试：')
  if (!report.impact.tests.mustRun.length) lines.push('- 无')
  for (const item of report.impact.tests.mustRun.slice(0, 5)) lines.push(`- ${item.path}`)
  if (report.impact.tests.gaps.length) {
    lines.push('缺口：')
    for (const item of report.impact.tests.gaps.slice(0, 4)) lines.push(`- ${item.target}（${item.reason}）`)
  }
  if (report.impact.styleConsumers?.length) {
    lines.push(`样式消费者：${report.impact.styleConsumers.length} 个（${report.impact.styleConsumers.slice(0, 3).map(item => item.path).join('、')}）`)
  }
  if (report.uncertainty.length) lines.push(`不确定项：${report.uncertainty.length} 条`)
  lines.push(`报告：${report.reportPath ?? '未落盘（writeReport=true 可保存）'}`)
  return lines.slice(0, maxLines).join('\n')
}

export function renderMarkdown(report) {
  const lines = []
  lines.push('# 影响分析报告')
  lines.push('')
  lines.push(summaryLine(report))
  lines.push(`分析 ID：\`${report.analysisId}\``)
  if (report.risk.rules.length) lines.push(`触发规则：${report.risk.rules.map(rule => `\`${rule}\``).join('、')}`)
  lines.push('')
  lines.push(`## 变更文件（${report.changed.length}）`)
  lines.push('')
  for (const file of report.changeSet.files) {
    const oldPath = file.oldPath ? `（原 ${file.oldPath}）` : ''
    lines.push(`- \`${file.path}\`${oldPath} — ${file.changeType} · ${file.category}`)
  }

  lines.push('')
  lines.push(`## 直接影响（${report.impact.direct.length}）`)
  lines.push('')
  if (report.impact.direct.length) {
    lines.push('| 文件 | 关系 | 置信度 | 行 |')
    lines.push('|------|------|--------|----|')
    for (const item of report.impact.direct.slice(0, 20)) {
      lines.push(`| \`${item.path}\` | ${item.kind ?? ''}${item.tag ? ` <${item.tag}>` : ''} | ${item.confidence ?? ''} | ${item.line ?? ''} |`)
    }
  } else lines.push('（无）')

  lines.push('')
  lines.push(`## 传递影响（${report.impact.transitive.length}）`)
  lines.push('')
  if (report.impact.transitive.length) {
    lines.push('| 文件 | 深度 | 推导链 |')
    lines.push('|------|------|--------|')
    for (const item of report.impact.transitive.slice(0, 15)) {
      lines.push(`| \`${item.path}\` | ${item.depth} | ${item.chain.map(path => `\`${path}\``).join(' → ')} |`)
    }
  } else lines.push('（无）')

  if (report.impact.barrels?.length) {
    lines.push('')
    lines.push('## Barrel 转发')
    lines.push('')
    for (const item of report.impact.barrels.slice(0, 10)) lines.push(`- \`${item.path}\`（转发 ${item.forwardedSymbols} 个符号）`)
  }

  lines.push('')
  lines.push('## 受影响测试')
  lines.push('')
  lines.push(`**必须跑**：${report.impact.tests.mustRun.length ? '' : '（无）'}`)
  for (const item of report.impact.tests.mustRun) lines.push(`- \`${item.path}\`（距离 ${item.depth}）`)
  lines.push('')
  lines.push(`**建议跑**：${report.impact.tests.shouldRun.length ? '' : '（无）'}`)
  for (const item of report.impact.tests.shouldRun) lines.push(`- \`${item.path}\`（${item.reason}）`)
  lines.push('')
  lines.push(`**覆盖缺口**：${report.impact.tests.gaps.length ? '' : '（无）'}`)
  for (const item of report.impact.tests.gaps) lines.push(`- \`${item.target}\`（${item.reason}）`)

  if (report.impact.styleConsumers.length) {
    lines.push('')
    lines.push(`## 样式消费者（${report.impact.styleConsumers.length}）`)
    lines.push('')
    for (const item of report.impact.styleConsumers.slice(0, 20)) lines.push(`- \`${item.path}\`（${item.line ?? ''}）`)
  }
  if (report.contracts.length) {
    lines.push('')
    lines.push(`## 契约变更（${report.contracts.length}）`)
    lines.push('')
    lines.push('| 类型 | 位置 | 说明 |')
    lines.push('|------|------|------|')
    for (const item of report.contracts.slice(0, 20)) {
      lines.push(`| ${item.kind} | \`${item.file}\` ${item.symbol ? `· ${item.symbol}` : ''} | ${item.detail} |`)
    }
  }
  if (report.candidateTestPoints?.length) {
    lines.push('')
    lines.push(`## 测试点候选（${report.candidateTestPoints.length}）`)
    lines.push('')
    for (const item of report.candidateTestPoints) {
      lines.push(`- **${item.priority}** ${item.title}（${item.category}）`)
      lines.push(`  ${item.reason}`)
      if (item.evidence?.length) lines.push(`  证据：${item.evidence.map(ev => `\`${ev.file}${ev.line ? `:${ev.line}` : ''}\``).join('、')}`)
    }
  }
  if (report.questions.length && !report.candidateTestPoints?.length) {
    lines.push('')
    lines.push(`## 待确认问题（${report.questions.length}）`)
    lines.push('')
    for (const item of report.questions) {
      lines.push(`- **${item.kind}** ${item.q}`)
      if (item.evidence?.length) lines.push(`  证据：${item.evidence.map(ev => `\`${ev}\``).join('、')}`)
    }
  }
  if (report.uncertainty.length) {
    lines.push('')
    lines.push(`## 不确定项（${report.uncertainty.length}）`)
    lines.push('')
    for (const item of report.uncertainty.slice(0, 15)) lines.push(`- ${item.kind}：${item.detail}`)
  }
  lines.push('')
  lines.push('## 统计')
  lines.push('')
  lines.push(`- 索引文件：${report.stats.files}`)
  lines.push(`- 依赖边：${report.stats.edges}`)
  lines.push(`- 闭包深度：${report.stats.maxDepth}`)
  lines.push(`- 事实缓存：命中 ${report.stats.cacheHits ?? 0} / 未命中 ${report.stats.cacheMisses ?? 0}`)
  lines.push(`- 耗时：${report.stats.elapsedMs ?? 0} ms${report.stats.truncated ? '（已截断）' : ''}`)
  if (report.changeSet) lines.push(`- 变更指纹：\`${report.changeSet.fingerprint}\``)
  return lines.join('\n')
}
