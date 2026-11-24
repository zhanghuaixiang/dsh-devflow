import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { toWorkspaceRel } from './paths.js'

export const CATEGORIES = ['normal', 'exception', 'boundary', 'regression', 'permission', 'compatibility', 'ui']
export const PRIORITIES = ['P0', 'P1', 'P2', 'P3']
export const CONFIDENCES = ['high', 'medium', 'low']

const HIGH_PRIORITY_KINDS = new Set([
  'export-removed', 'signature-changed', 'prop-added-required', 'prop-required',
  'store-member-removed', 'store-module-removed', 'i18n-removed', 'file-deleted',
])

/** Turn static evidence into candidate test points the Agent can refine. */
export function buildCandidateTestPoints(report, { max = 8 } = {}) {
  const out = []
  const push = (item) => {
    if (out.length >= max) return
    out.push({ id: `cand-${out.length + 1}`, ...item })
  }

  for (const contract of report.contracts) {
    const ui = contract.kind.startsWith('scss-') || contract.kind === 'i18n-removed'
    push({
      title: `${contract.kind}：${contract.symbol}`,
      category: ui ? 'ui' : 'compatibility',
      priority: HIGH_PRIORITY_KINDS.has(contract.kind) ? 'P0' : 'P1',
      preconditions: [`${contract.file} 的 ${contract.symbol} 契约发生变化`],
      steps: ['用现有调用方式触达该契约', '同时覆盖旧行为与新行为'],
      expectedResult: ['旧调用方仍按预期工作，或明确记录 breaking change'],
      reason: contract.detail,
      relatedFiles: [contract.file],
      relatedSymbols: [contract.symbol],
      evidence: [{ file: contract.file, symbol: contract.symbol, relation: contract.kind, source: 'diff' }],
      confidence: 'high',
    })
  }

  for (const gap of report.impact.tests.gaps) {
    push({
      title: gap.reason === 'only-e2e' ? `${gap.target} 缺少组件/单元测试` : `${gap.target} 缺少测试覆盖`,
      category: 'regression',
      priority: 'P1',
      preconditions: [`${gap.target} 被本次变更影响`],
      steps: [
        `定位覆盖 ${gap.target} 的现有测试（没有则新建）`,
        '运行现有测试，确认基线通过',
        '补充针对本次改动的断言（正常/异常/边界）',
        '重新运行，并人为回退改动验证测试能失败',
      ],
      expectedResult: ['测试通过', '回退改动时测试能失败（证明测试有效）'],
      reason: gap.reason,
      relatedFiles: [gap.target],
      relatedSymbols: [],
      evidence: [{ file: gap.target, relation: gap.reason, source: 'static' }],
      confidence: 'medium',
    })
  }

  for (const consumer of report.impact.styleConsumers.slice(0, 2)) {
    push({
      title: `视觉核对：${consumer.path}`,
      category: 'ui',
      priority: 'P2',
      preconditions: ['共享样式变量/mixin 发生变化'],
      steps: ['打开受影响页面', '核对间距、颜色、圆角、深色主题与溢出'],
      expectedResult: ['样式与设计预期一致，无布局回归'],
      reason: '共享样式消费者',
      relatedFiles: [consumer.path],
      relatedSymbols: [],
      evidence: [{ file: consumer.path, line: consumer.line, relation: 'style-consumer', source: 'static' }],
      confidence: 'medium',
    })
  }

  return out
}

const BREAKING_KINDS = new Set([
  'export-removed', 'signature-changed', 'prop-added-required', 'prop-required',
  'emit-removed', 'store-member-removed', 'store-module-removed', 'i18n-removed', 'file-deleted',
])

function shortName(file) {
  return file.slice(file.lastIndexOf('/') + 1)
}

const OPEN_TRIGGER = /新增|编辑|打开|查看|详情|配置|创建|添加|设置|选择/
const SUBMIT_TRIGGER = /确定|保存|提交|确认|删除|完成|下一步/

/** Find concrete UI actions (buttons/dialogs/fields) referenced by the change. */
export function scenarioFor(report, file) {
  const direct = report.impact?.direct ?? []
  const transitive = report.impact?.transitive ?? []
  const directUsage = direct.find(item => item.tag && item.path !== file)
  const pageCandidates = [directUsage?.path, ...transitive.map(item => item.path)].filter(Boolean)
  const page = pageCandidates.find(path => /(^|\/)(pages?|views?|screens?)\//i.test(path))
    ?? directUsage?.path
    ?? file
  const usage = direct.find(item => item.path === page && item.tag) ?? directUsage
  const poolFiles = new Set([
    page,
    file,
    directUsage?.path,
    ...direct.slice(0, 3).map(item => item.path),
    ...transitive.slice(0, 2).map(item => item.path),
  ].filter(Boolean))
  const pool = (report.interactions ?? []).filter(item => poolFiles.has(item.file))
  const dialog = pool.find(item => item.kind === 'dialog')
  const actions = pool.filter(item => item.kind === 'action')
  const trigger = actions.find(item => OPEN_TRIGGER.test(item.text || ''))
    ?? actions.find(item => item.text && !SUBMIT_TRIGGER.test(item.text))
    ?? actions[0]
  const submit = actions.find(item => SUBMIT_TRIGGER.test(item.text || ''))
  const fields = pool.filter(item => item.kind === 'field').slice(0, 3)

  const steps = []
  if (page) {
    const suffix = usage?.tag
      ? `（第 ${usage.line} 行引用 <${usage.tag}>${usage.events?.length ? `，监听 ${usage.events.join('/')}` : ''}）`
      : ''
    steps.push(`打开 \`${page}\`${suffix}`)
  }
  if (trigger) steps.push(`点击「${trigger.text || trigger.handler || trigger.tag}」${trigger.handler ? `（触发 ${trigger.handler}）` : ''}`)
  if (dialog) steps.push(`确认「${dialog.title || dialog.text || '目标弹窗'}」已打开`)
  if (fields.length) steps.push(`在弹窗/表单中填写或选择 ${fields.map(field => field.label || field.text || field.tag).join('、')}`)
  if (submit) steps.push(`点击「${submit.text || submit.handler || submit.tag}」${submit.handler ? `（触发 ${submit.handler}）` : ''}`)
  steps.push('观察控制台报错、网络请求与页面状态')
  return { steps, page, usage, dialog, trigger, submit, fields }
}

function mergeSteps(scenario, specific) {
  const base = scenario?.steps ?? []
  if (!base.length) return specific
  const steps = [base[0], ...specific, ...base.slice(1, 4)]
  if (!steps[steps.length - 1].includes('观察')) steps.push('观察控制台报错、网络请求与页面状态')
  return steps
}

function usageNote(report) {
  const refs = report.impact.direct.slice(0, 2).map(item => item.path)
  return refs.length ? `（参考影响文件：${refs.join('、')}）` : ''
}

function contractCopy(contract, report, scenario) {
  const file = shortName(contract.file)
  const symbol = contract.symbol ?? ''
  const note = usageNote(report)
  switch (contract.kind) {
    case 'prop-added-required':
      return {
        title: `${file} 新增必填 prop ${symbol}`,
        category: 'compatibility',
        preconditions: [`${file} 已新增必填 prop ${symbol}`, '项目可启动，使用该组件的页面可访问'],
        steps: mergeSteps(scenario, [`在调用处不传 ${symbol} 渲染组件`]),
        expected: [
          '未传时出现 Vue prop 缺省警告或项目约定的兜底提示',
          '页面不白屏，默认值/兜底表现符合预期',
          '补传后渲染与交互恢复正常',
        ],
      }
    case 'prop-required':
      return {
        title: `${file} 的 ${symbol} 变为必填`,
        category: 'compatibility',
        preconditions: [`${file} 的 ${symbol} 由可选改为必填`],
        steps: mergeSteps(scenario, [`找到旧调用点，不传 ${symbol} 渲染`]),
        expected: ['旧调用被识别并有明确提示或已补传', '补传后页面与交互正常'],
      }
    case 'prop-removed':
      return {
        title: `${file} 移除 prop ${symbol}`,
        category: 'compatibility',
        preconditions: [`${file} 不再声明 prop ${symbol}`],
        steps: mergeSteps(scenario, [`仍按旧方式传入 ${symbol}`]),
        expected: ['无报错或给出兼容提示', '页面渲染不受影响'],
      }
    case 'emit-removed':
      return {
        title: `${file} 移除事件 ${symbol}`,
        category: 'regression',
        preconditions: [`${file} 不再 emit ${symbol}`],
        steps: mergeSteps(scenario, [`触发原来会 emit ${symbol} 的交互，观察父组件监听逻辑`]),
        expected: ['旧监听逻辑符合预期（不再触发或已迁移）', '无未捕获错误或交互中断'],
      }
    case 'export-removed':
      return {
        title: `${file} 移除导出 ${symbol}`,
        category: 'compatibility',
        preconditions: [`${file} 不再导出 ${symbol}`],
        steps: [
          `在调用方按旧方式 import/调用 ${symbol}`,
          '运行构建或打开受影响页面',
          '全局搜索旧符号并迁移到替代实现',
          '迁移后再次构建/运行',
        ],
        expected: ['构建能暴露旧引用并完成迁移', '迁移后运行无异常'],
      }
    case 'signature-changed':
      return {
        title: `${file} 的 ${symbol} 签名变化`,
        category: 'compatibility',
        preconditions: [`${file} 的 ${symbol} 参数/返回值发生变化`],
        steps: [
          '按旧参数调用一次',
          '按新参数调用一次',
          '运行受影响页面或测试，检查返回值与副作用',
        ],
        expected: ['旧调用被识别或仍兼容', '新调用行为符合预期'],
      }
    case 'scss-var-changed':
    case 'scss-var-removed':
      return {
        title: `${file} 的 ${symbol} 样式变量变化`,
        category: 'ui',
        preconditions: ['共享样式变量/mixin 发生变化'],
        steps: [
          scenario.steps[0] ?? `打开受影响页面${note}`,
          '对比改动前后的颜色、圆角、间距、阴影',
          '切换深色主题',
          '缩窄窗口，检查溢出与错位',
        ],
        expected: ['样式与设计预期一致', '深色主题与不同宽度下无布局回归'],
      }
    case 'i18n-removed':
      return {
        title: `文案 key ${symbol} 被移除`,
        category: 'ui',
        preconditions: [`${symbol} 已从文案文件移除`],
        steps: [
          scenario.steps[0] ?? `打开使用 ${shortName(contract.file)} 的页面`,
          '切换到仍使用旧 key 的语言包',
          '检查是否出现裸 key 或回退文案',
          '补齐/替换 key 后复测',
        ],
        expected: ['缺键时显示可读的回退文案，不出现裸 key', '补齐后文案显示正常'],
      }
    case 'store-member-removed':
      return {
        title: `Store 移除 ${contract.detail} ${symbol}`,
        category: 'regression',
        preconditions: [`Store 的 ${symbol} 被移除`],
        steps: [
          `触发依赖 ${symbol} 的 dispatch/commit`,
          '检查 state/getter 与页面显示',
          '刷新页面后再次检查',
        ],
        expected: ['不再报未知 action', '状态与页面保持一致'],
      }
    case 'store-module-removed':
      return {
        title: `Vuex 模块 ${symbol} 被移除`,
        category: 'regression',
        preconditions: [`Vuex 模块 ${symbol} 被移除`],
        steps: [
          `触发 ${symbol} 模块内的 dispatch/commit`,
          '检查全局状态与页面显示',
          '刷新页面或切换路由后复测',
        ],
        expected: ['调用方已迁移，无运行时错误', '状态在刷新/切换后保持一致'],
      }
    case 'file-deleted':
      return {
        title: `${file} 被删除`,
        category: 'compatibility',
        preconditions: [`${file} 已从仓库删除`],
        steps: [
          `全局搜索 ${contract.file} 的 import 与引用`,
          '运行构建或打开引用页面',
          '确认无残留引用，或替换为新文件',
        ],
        expected: ['构建通过，无「模块不存在」错误', '相关页面/功能正常运行'],
      }
    default:
      return {
        title: `${file} 的 ${symbol} 发生变化`,
        category: 'regression',
        preconditions: [`${file} 的 ${symbol} 行为/结构发生变化`],
        steps: ['覆盖改动前的调用路径', '覆盖改动后的行为', '检查错误分支与返回值'],
        expected: ['行为符合预期，旧调用方不受影响'],
      }
  }
}

/** Build final, user-ready test points from static evidence. */
export function buildTestPoints(report, { max = 8 } = {}) {
  const out = []
  const seen = new Set()
  const push = (point) => {
    if (out.length >= max) return
    const key = `${point.title}|${point.category}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ id: `tp-${out.length + 1}`, ...point })
  }

  const related = report.impact.direct.slice(0, 2).map(item => item.path)

  for (const contract of report.contracts) {
    const copy = contractCopy(contract, report, scenarioFor(report, contract.file))
    push({
      title: copy.title,
      category: copy.category,
      priority: BREAKING_KINDS.has(contract.kind) ? 'P0' : 'P1',
      preconditions: copy.preconditions,
      steps: copy.steps,
      expectedResult: copy.expected,
      reason: contract.detail,
      relatedFiles: [...new Set([contract.file, ...related])],
      relatedSymbols: contract.symbol ? [contract.symbol] : [],
      evidence: [{
        file: contract.file,
        symbol: contract.symbol,
        relation: contract.kind,
        source: 'diff',
        ...(contract.kind === 'file-deleted' ? { deleted: true } : {}),
      }],
      confidence: 'high',
    })
  }

  if (!report.contracts.length) {
    if (report.risk.rules.includes('router-changed')) {
      push({
        title: '路由变更后的跳转与刷新',
        category: 'regression',
        priority: 'P0',
        preconditions: ['路由表 path/name 发生变化', '应用可启动，浏览器可访问'],
        steps: [
          '记录旧 path/name 与新 path/name',
          '直接访问旧路径，观察 404 或重定向',
          '用 router.push 或 <router-link> 跳转新路径，并刷新/后退',
          '检查页面与控制台是否有 404、空白或导航错误',
        ],
        expectedResult: ['旧路径按预期重定向或明确 404', '新路径跳转、刷新、后退均正常'],
        reason: '路由文件被修改',
        relatedFiles: report.changed,
        relatedSymbols: [],
        evidence: report.changed.slice(0, 1).map(file => ({ file, relation: 'router-changed', source: 'static' })),
        confidence: 'high',
      })
    }
    for (const consumer of report.impact.styleConsumers.slice(0, 2)) {
      const scenario = scenarioFor(report, consumer.path)
      push({
        title: `${shortName(consumer.path)} 视觉核对`,
        category: 'ui',
        priority: 'P2',
        preconditions: ['共享样式变量/mixin 发生变化'],
        steps: [
          scenario.steps[0] ?? `打开 ${consumer.path} 对应页面`,
          '对比改动前后的颜色、圆角、间距、阴影',
          '切换深色主题',
          '缩窄窗口，检查溢出与错位',
        ],
        expectedResult: ['关键样式与设计预期一致', '深色主题与不同宽度下无布局回归'],
        reason: '共享样式消费者',
        relatedFiles: [consumer.path],
        relatedSymbols: [],
        evidence: [{ file: consumer.path, line: consumer.line, relation: 'style-consumer', source: 'static' }],
        confidence: 'medium',
      })
    }
  }

  for (const gap of report.impact.tests.gaps) {
    push({
      title: gap.reason === 'only-e2e' ? `${shortName(gap.target)} 补组件测试` : `${shortName(gap.target)} 补测试覆盖`,
      category: 'regression',
      priority: 'P1',
      preconditions: [`${gap.target} 被本次变更影响`],
      steps: [
        `定位覆盖 ${gap.target} 的现有测试（没有则新建）`,
        '运行现有测试，确认基线通过',
        '补充针对本次改动的断言（正常/异常/边界）',
        '重新运行，并人为回退改动验证测试能失败',
      ],
      expectedResult: ['测试通过', '回退改动时测试能失败（证明测试有效）'],
      reason: gap.reason,
      relatedFiles: [gap.target],
      relatedSymbols: [],
      evidence: [{ file: gap.target, relation: gap.reason, source: 'static' }],
      confidence: 'medium',
    })
  }

  const isRouterPath = path => /(^|\/)(router|routes)(\/|\.|$)/i.test(path)
  const deletedSet = new Set(report.deleted ?? [])
  const codeFile = path => /\.(vue|js|ts)$/i.test(path) && !/\.(test|spec)\./i.test(path) && !isRouterPath(path)
  const hasContract = report.contracts?.length > 0
  const hasStyleChange = report.impact.styleConsumers?.length > 0
  const hasRouterChange = report.risk.rules?.includes('router-changed')
  // Only generate generic regression points when there's no higher-priority evidence;
  // otherwise they drown out the actionable contract/style/router cases.
  if (!hasContract && !hasStyleChange && !hasRouterChange) {
    const regressionTargets = []
    for (const rel of report.changed) if (codeFile(rel) && !deletedSet.has(rel)) regressionTargets.push(rel)
    for (const item of report.impact.direct) {
      if (codeFile(item.path) && !deletedSet.has(item.path) && !regressionTargets.includes(item.path)) regressionTargets.push(item.path)
    }
    const mustRun = report.impact.tests.mustRun[0]?.path
    for (const path of regressionTargets.slice(0, 2)) {
      const scenario = scenarioFor(report, path)
      push({
        title: `${shortName(path)} 回归验证`,
        category: 'regression',
        priority: 'P1',
        preconditions: [`${path} 在本次变更链路上`, '应用可启动，相关页面可访问'],
        steps: scenario.steps.length >= 3
          ? scenario.steps
          : [
            `打开使用 ${shortName(path)} 的页面或入口`,
            `执行与本次改动相关的主要交互${usageNote(report)}`,
            '检查控制台报错、网络请求与页面状态',
            '刷新页面后重复一次',
          ],
        expectedResult: ['功能行为与改动前一致', '无新增控制台错误或失败请求', '刷新后状态正常'],
        reason: '受变更影响',
        relatedFiles: mustRun ? [path, mustRun] : [path],
        relatedSymbols: [],
        evidence: [{ file: path, relation: 'impacted', source: 'static' }],
        confidence: 'medium',
      })
    }
  }

  return out
}

/** Build and self-validate; invalid evidence is dropped instead of failing the tool. */
export async function buildValidatedTestPoints(report, root, { max = 8 } = {}) {
  const points = buildTestPoints(report, { max })
  if (!points.length) return { testPoints: [], errors: [] }
  const result = await validateTestPoints({ testPoints: points, root, max })
  if (result.valid) return { testPoints: result.normalized, errors: [] }
  return { testPoints: [], errors: result.errors }
}

function isStringArray(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim())
}

/** Validate Agent-authored test points against schema, evidence and workspace boundaries. */
export async function validateTestPoints({ testPoints, root, max = 8 }) {
  const errors = []
  const warnings = []
  if (!Array.isArray(testPoints) || testPoints.length === 0) {
    return { valid: false, errors: ['testPoints 必须是非空数组'], warnings, normalized: [] }
  }
  if (testPoints.length > max) errors.push(`最多 ${max} 条测试点，当前 ${testPoints.length} 条`)

  const normalized = []
  const seen = new Set()
  for (let index = 0; index < testPoints.length; index += 1) {
    const point = testPoints[index]
    const at = `#${index + 1}`
    if (!point || typeof point !== 'object') {
      errors.push(`${at} 不是对象`)
      continue
    }
    for (const field of ['id', 'title', 'reason']) {
      if (typeof point[field] !== 'string' || !point[field].trim()) errors.push(`${at} 缺少字符串字段 ${field}`)
    }
    if (!CATEGORIES.includes(point.category)) errors.push(`${at} category 必须是 ${CATEGORIES.join('/')}`)
    if (!PRIORITIES.includes(point.priority)) errors.push(`${at} priority 必须是 ${PRIORITIES.join('/')}`)
    if (!CONFIDENCES.includes(point.confidence)) errors.push(`${at} confidence 必须是 ${CONFIDENCES.join('/')}`)
    for (const field of ['preconditions', 'steps', 'expectedResult', 'relatedFiles']) {
      if (!isStringArray(point[field])) errors.push(`${at} ${field} 必须是非空字符串数组`)
    }
    if (!Array.isArray(point.evidence) || point.evidence.length === 0) {
      errors.push(`${at} 至少需要一条 evidence`)
    } else {
      for (const [evidenceIndex, evidence] of point.evidence.entries()) {
        if (!evidence || typeof evidence.file !== 'string' || !evidence.file.trim()) {
          errors.push(`${at} evidence[${evidenceIndex}] 缺少 file`)
          continue
        }
        if (evidence.line !== undefined && (!Number.isInteger(evidence.line) || evidence.line < 1)) {
          errors.push(`${at} evidence[${evidenceIndex}].line 必须是正整数`)
        }
        if (evidence.source !== undefined && !['static', 'diff', 'inference'].includes(evidence.source)) {
          errors.push(`${at} evidence[${evidenceIndex}].source 必须是 static/diff/inference`)
        }
        const rel = toWorkspaceRel(root, evidence.file)
        if (!rel) {
          errors.push(`${at} evidence[${evidenceIndex}] 路径不在工作区内`)
          continue
        }
        if (evidence.deleted === true) continue
        try {
          await stat(join(root, rel))
        } catch {
          errors.push(`${at} evidence[${evidenceIndex}] 文件不存在：${rel}`)
        }
      }
    }

    const key = `${point.title}|${point.category}|${(point.relatedFiles ?? []).join(',')}`
    if (seen.has(key)) warnings.push(`${at} 与前面的测试点重复（title + category + relatedFiles）`)
    seen.add(key)
    normalized.push({ ...point })
  }

  return { valid: errors.length === 0, errors, warnings, normalized }
}

export async function readTestPointFile(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}
