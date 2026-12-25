/** EL-13 工作台协作视图文案与可见性（纯 TS，无 JSX，便于单测）。
 *
 *  文案表按 zh-CN / en-US 双语维护；缺键时返回显式中文占位，绝不把键名或空串画到界面上。
 *  投影数据只读自服务端协作视图（collab-view.ts 的输出结构），本模块不拼接推断业务事实，
 *  只把字段翻译成界面文案，并按权限与服务端操作清单隐藏按钮。
 */

export type CollabLocale = 'zh-CN' | 'en-US'

export type CollabActionId = 'correct' | 'takeover' | 'release'
export type CollabChainStageId = 'opinions' | 'revision' | 'integration' | 'qc' | 'finalReceipt' | 'learning'
export type CollabDisposition = 'accept' | 'reject' | 'defer'
export type CollabFinalStatus = 'PASSED' | 'NOT_PASSED' | 'REVOKED' | 'SUPERSEDED' | 'DIAGNOSTIC' | 'NO_RECEIPT'
export type CollabQcOutcome = 'APPROVED' | 'REJECTED' | 'REVISE' | 'PENDING' | 'MISSING' | 'MISMATCH'
export type CollabLearningStatus = 'CANDIDATE' | 'VALIDATING' | 'ACTIVE' | 'REVOKED' | 'REJECTED' | 'NOT_PASSED' | 'NONE'
export type CollabRevisionState = 'ACTIVE' | 'REVOKED' | 'SUPERSEDED' | 'MISSING'
export type CollabReceiptStatus = 'ACTIVE' | 'REVOKED' | 'SUPERSEDED' | 'NO_FINAL_RECEIPT' | 'MISMATCH'

/** 专家意见投影（字段口径与世界模型一致）。 */
export interface CollabOpinionLike {
  opinionId?: string
  roleId?: string
  trustedSource?: string
  citedRevision?: number
  citedSha256?: string
  citedRevisionExists?: boolean
  citationMatches?: boolean
  at?: string
  disposition?: CollabDisposition
  dispositionReason?: string | null
  dispositionBy?: string | null
}

export interface CollabFinalReceiptLike {
  receiptId?: string
  state?: string
  terminalState?: string
  revision?: number
  artifactId?: string
  sha256?: string
  createdAt?: string
  roleId?: string | null
  trustedSource?: string
  revokedReason?: string | null
  matchesRevision?: boolean
}

export interface CollabFinalLike {
  artifactId?: string | null
  revision?: number | null
  sha256?: string | null
  revisionState?: CollabRevisionState
  revoked?: boolean
  revokedReason?: string | null
  finalReceipt?: CollabFinalReceiptLike | null
  receiptStatus?: CollabReceiptStatus
  receiptMatchesRevision?: boolean
  status?: CollabFinalStatus
  passed?: boolean
  releasable?: boolean
  diagnosticOnly?: boolean
  reasons?: readonly string[]
}

export interface CollabQcLike {
  qcId?: string | null
  revision?: number | null
  sha256?: string | null
  outcome?: CollabQcOutcome
  approved?: boolean
  at?: string | null
  reviewerRoleId?: string | null
  trustedSource?: string | null
}

export interface CollabLearningLike {
  status?: CollabLearningStatus
  entryId?: string | null
  revision?: number | null
  sha256?: string | null
  receiptId?: string | null
  at?: string | null
  rawState?: string | null
  withheld?: boolean
  reason?: string | null
}

export interface CollabPartialDraftLike {
  state?: 'PARTIAL_DRAFT'
  derived?: boolean
  readonly?: boolean
  releasable?: boolean
  nonQc?: boolean
  missingItems?: readonly string[]
}

export interface CollabChainStageLike {
  stage?: CollabChainStageId
  present?: boolean
  status?: string
}

export interface CollabViewLike {
  allowed?: boolean
  runId?: string | null
  projectedAt?: string | null
  versionTag?: string
  opinions?: readonly CollabOpinionLike[]
  integration?: { total?: number; accepted?: number; rejected?: number; deferred?: number }
  chain?: readonly CollabChainStageLike[]
  final?: CollabFinalLike | null
  qc?: CollabQcLike | null
  learning?: CollabLearningLike | null
  partialDraft?: CollabPartialDraftLike | null
  actions?: readonly CollabActionId[]
}

export interface CollabPermissionLike {
  canView: boolean
  canViewPartialDraft?: boolean
  canCorrect?: boolean
  canTakeOver?: boolean
  canRelease?: boolean
}

const COPY = {
  'zh-CN': {
    'title': '协作信息',
    'denied': '当前账号无权查看该任务的协作信息。',
    'section.opinions': '专家意见',
    'section.revision': '确切版本',
    'section.integration': '整合处置',
    'section.qc': 'QC 结果',
    'section.finalReceipt': '终稿回执',
    'section.learning': '学习状态',
    'section.partial': '部分草稿',
    'opinion.empty': '暂无专家意见',
    'opinion.source.server': '服务端受信来源',
    'opinion.source.untrusted': '来源未受信',
    'opinion.disposition.accept': '采纳',
    'opinion.disposition.reject': '驳回',
    'opinion.disposition.defer': '暂缓',
    'opinion.citation.invalid': '引用版本不匹配',
    'opinion.time': '时间',
    'revision.missing': '尚无确切版本',
    'revision.line': '修订 {revision} · 摘要 {digest}',
    'revision.state.ACTIVE': '当前有效',
    'revision.state.REVOKED': '已撤回',
    'revision.state.SUPERSEDED': '已被替代',
    'revision.revokedNotice': '该版本已撤回，不可作为终稿。',
    'revision.supersededNotice': '该版本已被替代，不可作为终稿。',
    'integration.summary': '采纳 {accepted} · 驳回 {rejected} · 暂缓 {deferred}',
    'integration.empty': '暂无整合处置记录',
    'qc.line': '{outcome} · 回执号 {qcId}',
    'qc.noOutcome': '未记录 QC 结果',
    'qc.outcome.APPROVED': 'QC 已通过',
    'qc.outcome.REJECTED': 'QC 未通过',
    'qc.outcome.REVISE': 'QC 要求修订',
    'qc.outcome.PENDING': 'QC 待定',
    'qc.outcome.MISSING': '尚无 QC 结果',
    'qc.outcome.MISMATCH': 'QC 摘要不匹配',
    'final.status.PASSED': '已通过',
    'final.status.NOT_PASSED': '未通过',
    'final.status.REVOKED': '已撤回',
    'final.status.SUPERSEDED': '已被替代',
    'final.status.DIAGNOSTIC': '诊断态，未通过',
    'final.status.NO_RECEIPT': '无回执，未通过',
    'final.receipt.line': '{status} · 回执号 {receiptId} · 回执状态 {receiptState} · 修订 {revision}',
    'final.receipt.state.ACTIVE': '有效',
    'final.receipt.state.REVOKED': '已撤回',
    'final.receipt.state.SUPERSEDED': '已被替代',
    'final.receipt.NO_FINAL_RECEIPT': '尚无终稿回执',
    'final.receipt.MISMATCH': '回执与版本摘要不匹配',
    'final.noReceipt': '尚无终稿回执，未通过',
    'learning.status.CANDIDATE': '候选',
    'learning.status.VALIDATING': '验证中',
    'learning.status.ACTIVE': '已激活',
    'learning.status.REVOKED': '已撤回',
    'learning.status.REJECTED': '未通过',
    'learning.status.NOT_PASSED': '未通过（回执未齐备，已扣留）',
    'learning.status.NONE': '尚无学习记录',
    'learning.withheld': '未具备有效终稿回执，不显示为已激活。',
    'partial.label': '部分草稿（只读显示）',
    'partial.nonQc': '非 QC 标识',
    'partial.missingTitle': '缺项：{items}',
    'partial.missingEmpty': '缺项未记录',
    'partial.notReleasable': '不可放行，不自动外发；仅供授权只读查看与受控接管。',
    'action.correct': '纠错',
    'action.takeover': '受控接管',
    'action.release': '放行',
    'notice.partial': '部分草稿仅为只读显示，未通过 QC，不可放行。',
    'notice.noReceipt': '尚无终稿回执，未通过。',
    'notice.diagnostic': '运行未完成或已终止，仅供诊断，未通过。',
    'notice.notPassed': '终稿校验未通过。',
    'notice.revoked': '当前版本已撤回，不可作为终稿。',
    'notice.superseded': '当前版本已被替代，不可作为终稿。',
    'correction.title': '临床纠错（授权）',
    'correction.field.planVersion': '方案版本',
    'correction.field.edcVersion': 'EDC 版本',
    'correction.field.visitId': '访视',
    'correction.field.formId': '表单',
    'correction.field.fieldName': '字段',
    'correction.field.condition': '适用条件',
    'correction.field.before': '修改前',
    'correction.field.after': '修改后',
    'correction.field.reasonCode': '原因码',
    'correction.field.evidenceDigest': '证据摘要 (sha256)',
    'correction.artifact': '目标工件',
    'correction.artifactRequired': '请选择唯一目标工件；多工件待核实时不按顺序猜测。',
    'correction.reason.PROTOCOL': '方案',
    'correction.reason.METADATA': '元数据',
    'correction.reason.MEDICAL_REVIEW': '医学审核',
    'correction.reason.QC': '质量控制（QC）',
    'correction.reason.EXCEPTION': '例外',
    'correction.preview': '预览纠错',
    'correction.previewing': '预览中…',
    'correction.previewRequired': '请先预览纠错。',
    'correction.invalidInput': '纠错信息不完整：{reason}',
    'correction.revisionUnknown': '工作修订未知，无法锁定目标版本。',
    'correction.pending': '多工件无法唯一对应，保持待核实，不按顺序猜测。',
    'correction.lockedRevision': '已锁定目标版本：修订 {revision} · 摘要 {digest}',
    'correction.redacted': '前后值已脱敏，只记录类型。',
    'correction.confirm': '确认落纠错',
    'correction.confirming': '确认中…',
    'correction.recorded': '已记录：correctionId {correctionId} · 回执 {receiptId}',
    'correction.effectLabel': '已记录，未证明改善',
    'correction.replayed': '同幂等键重放，返回原回执，未新增记录。',
    'correction.conflict': '目标版本已变化，已清除本次预览，请重新预览后再确认。',
    'correction.failed': '纠错操作失败：{message}',
    'receipt.disabled': '协作信息区未开启（WORKBENCH_COLLAB_VIEW 关闭），仅保留原生会话。',
    'chain.missing': '缺项',
    'role.clinical.dm-programmer': '数据管理程序员',
    'role.clinical.dm': '数据管理员',
    'role.clinical.dm-lead': '数据管理负责人',
    'role.clinical.dbd': '数据库设计师',
    'role.clinical.stats': '生物统计师',
    'role.clinical.medical': '医学审核员',
    'role.clinical.qc': '独立 QC',
    'role.clinical.pm': '项目负责人',
    'role.edc-builder': 'EDC 构建师',
    'role.clinical.edc-builder': 'EDC 构建师',
    'role.unknown': '其他岗位',
    'digest.unknown': '摘要未记录',
    'time.unknown': '时间未记录',
  },
  'en-US': {
    'title': 'Collaboration',
    'denied': 'This account may not view collaboration details for this task.',
    'section.opinions': 'Expert opinions',
    'section.revision': 'Exact revision',
    'section.integration': 'Integration disposition',
    'section.qc': 'QC result',
    'section.finalReceipt': 'Final receipt',
    'section.learning': 'Learning status',
    'section.partial': 'Partial draft',
    'opinion.empty': 'No expert opinions',
    'opinion.source.server': 'Server-trusted source',
    'opinion.source.untrusted': 'Untrusted source',
    'opinion.disposition.accept': 'Accepted',
    'opinion.disposition.reject': 'Rejected',
    'opinion.disposition.defer': 'Deferred',
    'opinion.citation.invalid': 'Citation version mismatch',
    'opinion.time': 'Time',
    'revision.missing': 'No exact revision yet',
    'revision.line': 'Revision {revision} · digest {digest}',
    'revision.state.ACTIVE': 'Active',
    'revision.state.REVOKED': 'Revoked',
    'revision.state.SUPERSEDED': 'Superseded',
    'revision.revokedNotice': 'This revision was revoked and cannot be the final draft.',
    'revision.supersededNotice': 'This revision was superseded and cannot be the final draft.',
    'integration.summary': 'Accepted {accepted} · Rejected {rejected} · Deferred {deferred}',
    'integration.empty': 'No integration disposition recorded',
    'qc.line': '{outcome} · receipt {qcId}',
    'qc.noOutcome': 'No QC result recorded',
    'qc.outcome.APPROVED': 'QC approved',
    'qc.outcome.REJECTED': 'QC rejected',
    'qc.outcome.REVISE': 'QC requires revision',
    'qc.outcome.PENDING': 'QC pending',
    'qc.outcome.MISSING': 'No QC result',
    'qc.outcome.MISMATCH': 'QC digest mismatch',
    'final.status.PASSED': 'Passed',
    'final.status.NOT_PASSED': 'Not passed',
    'final.status.REVOKED': 'Revoked',
    'final.status.SUPERSEDED': 'Superseded',
    'final.status.DIAGNOSTIC': 'Diagnostic only, not passed',
    'final.status.NO_RECEIPT': 'No receipt, not passed',
    'final.receipt.line': '{status} · receipt {receiptId} · receipt state {receiptState} · revision {revision}',
    'final.receipt.state.ACTIVE': 'Active',
    'final.receipt.state.REVOKED': 'Revoked',
    'final.receipt.state.SUPERSEDED': 'Superseded',
    'final.receipt.NO_FINAL_RECEIPT': 'No final receipt yet',
    'final.receipt.MISMATCH': 'Receipt digest does not match revision',
    'final.noReceipt': 'No final receipt yet, not passed',
    'learning.status.CANDIDATE': 'Candidate',
    'learning.status.VALIDATING': 'Validating',
    'learning.status.ACTIVE': 'Active',
    'learning.status.REVOKED': 'Revoked',
    'learning.status.REJECTED': 'Rejected',
    'learning.status.NOT_PASSED': 'Not passed (withheld: receipt incomplete)',
    'learning.status.NONE': 'No learning record',
    'learning.withheld': 'No valid final receipt; not shown as active.',
    'partial.label': 'Partial draft (read-only)',
    'partial.nonQc': 'Not QC-marked',
    'partial.missingTitle': 'Missing items: {items}',
    'partial.missingEmpty': 'Missing items not recorded',
    'partial.notReleasable': 'Not releasable and never auto-sent; read-only view and controlled takeover only.',
    'action.correct': 'Correct',
    'action.takeover': 'Controlled takeover',
    'action.release': 'Release',
    'notice.partial': 'Partial draft is read-only, not QC-marked and not releasable.',
    'notice.noReceipt': 'No final receipt yet, not passed.',
    'notice.diagnostic': 'Run did not complete or terminated; diagnostic only, not passed.',
    'notice.notPassed': 'Final validation not passed.',
    'notice.revoked': 'Current revision is revoked and cannot be the final draft.',
    'notice.superseded': 'Current revision is superseded and cannot be the final draft.',
    'correction.title': 'Clinical correction (authorized)',
    'correction.field.planVersion': 'Plan version',
    'correction.field.edcVersion': 'EDC version',
    'correction.field.visitId': 'Visit',
    'correction.field.formId': 'Form',
    'correction.field.fieldName': 'Field',
    'correction.field.condition': 'Condition',
    'correction.field.before': 'Before',
    'correction.field.after': 'After',
    'correction.field.reasonCode': 'Reason code',
    'correction.field.evidenceDigest': 'Evidence digest (sha256)',
    'correction.artifact': 'Target artifact',
    'correction.artifactRequired': 'Select exactly one target artifact; multiple artifacts stay unverified, never guessed by order.',
    'correction.reason.PROTOCOL': 'Protocol',
    'correction.reason.METADATA': 'Metadata',
    'correction.reason.MEDICAL_REVIEW': 'Medical review',
    'correction.reason.QC': 'QC',
    'correction.reason.EXCEPTION': 'Exception',
    'correction.preview': 'Preview correction',
    'correction.previewing': 'Previewing…',
    'correction.previewRequired': 'Preview the correction first.',
    'correction.invalidInput': 'Correction input incomplete: {reason}',
    'correction.revisionUnknown': 'Work revision unknown; cannot lock the target revision.',
    'correction.pending': 'Multiple artifacts cannot be resolved uniquely; kept unverified, never guessed by order.',
    'correction.lockedRevision': 'Target revision locked: r{revision} · digest {digest}',
    'correction.redacted': 'Before/after values are redacted (type only).',
    'correction.confirm': 'Confirm correction',
    'correction.confirming': 'Confirming…',
    'correction.recorded': 'Recorded: correctionId {correctionId} · receipt {receiptId}',
    'correction.effectLabel': 'Recorded; improvement not proven',
    'correction.replayed': 'Same idempotency key replayed; original receipt returned, no new record.',
    'correction.conflict': 'Target version changed; preview cleared — preview again before confirming.',
    'correction.failed': 'Correction failed: {message}',
    'receipt.disabled': 'Collaboration view is off (WORKBENCH_COLLAB_VIEW disabled); native chat is kept as-is.',
    'chain.missing': 'missing',
    'role.clinical.dm-programmer': 'Data management programmer',
    'role.clinical.dm': 'Data manager',
    'role.clinical.dm-lead': 'Data management lead',
    'role.clinical.dbd': 'Database designer',
    'role.clinical.stats': 'Biostatistician',
    'role.clinical.medical': 'Medical reviewer',
    'role.clinical.qc': 'Independent QC',
    'role.clinical.pm': 'Project manager',
    'role.edc-builder': 'EDC builder',
    'role.clinical.edc-builder': 'EDC builder',
    'role.unknown': 'Other role',
    'digest.unknown': 'Digest not recorded',
    'time.unknown': 'Time not recorded',
  },
} as const

export type CollabCopyKey = keyof (typeof COPY)['zh-CN']

/** 缺键占位：显式中文提示，绝不返回键名或空串。 */
export const COLLAB_COPY_MISSING_PLACEHOLDER = '文案缺失，待补充'

/** 全部文案键（以 zh-CN 源文为准；en-US 必须逐键齐全）。 */
export function collabCopyKeys(): CollabCopyKey[] {
  return Object.keys(COPY['zh-CN']) as CollabCopyKey[]
}

/** 取一条界面文案：缺失键返回显式中文占位，不回退显示键名。 */
export function collabCopy(key: string, locale: CollabLocale = 'zh-CN'): string {
  const table = locale === 'en-US' ? COPY['en-US'] : COPY['zh-CN']
  const value = (table as Record<string, string | undefined>)[key]
    ?? (locale === 'en-US' ? (COPY['zh-CN'] as Record<string, string | undefined>)[key] : undefined)
  if (typeof value === 'string' && value.trim() !== '') return value
  return COLLAB_COPY_MISSING_PLACEHOLDER
}

const fill = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? String(values[name]) : match))

const shortDigest = (digest: string | null | undefined, locale: CollabLocale): string => {
  if (typeof digest !== 'string' || digest.trim() === '') return collabCopy('digest.unknown', locale)
  return digest.length > 12 ? `${digest.slice(0, 12)}…` : digest
}

const formatTime = (value: string | null | undefined, locale: CollabLocale): string => {
  if (typeof value !== 'string' || value.trim() === '') return collabCopy('time.unknown', locale)
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) return collabCopy('time.unknown', locale)
  return value.replace('T', ' ').replace(/\.\d+Z$/, '').replace(/Z$/, '')
}

const roleLabel = (roleId: string | undefined, locale: CollabLocale): string => {
  if (typeof roleId === 'string' && roleId !== '') {
    const key = `role.${roleId}`
    if (key in COPY['zh-CN']) return collabCopy(key, locale)
  }
  return collabCopy('role.unknown', locale)
}

const sourceLabel = (source: string | undefined, locale: CollabLocale): string =>
  collabCopy(source === 'server' ? 'opinion.source.server' : 'opinion.source.untrusted', locale)

const dispositionLabel = (disposition: CollabDisposition | undefined, locale: CollabLocale): string => {
  if (disposition === 'accept' || disposition === 'reject' || disposition === 'defer') {
    return collabCopy(`opinion.disposition.${disposition}`, locale)
  }
  return collabCopy('integration.empty', locale)
}

const revisionStateLabel = (state: CollabRevisionState | undefined, locale: CollabLocale): string => {
  if (state === 'ACTIVE' || state === 'REVOKED' || state === 'SUPERSEDED') {
    return collabCopy(`revision.state.${state}`, locale)
  }
  return collabCopy('revision.missing', locale)
}

const qcOutcomeLabel = (outcome: CollabQcOutcome | undefined, locale: CollabLocale): string => {
  if (outcome === 'APPROVED' || outcome === 'REJECTED' || outcome === 'REVISE'
    || outcome === 'PENDING' || outcome === 'MISSING' || outcome === 'MISMATCH') {
    return collabCopy(`qc.outcome.${outcome}`, locale)
  }
  return collabCopy('qc.noOutcome', locale)
}

const finalStatusLabel = (final: CollabFinalLike | null | undefined, locale: CollabLocale): string => {
  if (!final) return collabCopy('final.status.NO_RECEIPT', locale)
  // 服务端已判定未通过时，即使状态字段被异常改成通过也不显示「已通过」。
  const status = final.passed === true && final.status === 'PASSED' ? 'PASSED' : (final.status ?? 'NOT_PASSED')
  if (status === 'PASSED' || status === 'NOT_PASSED' || status === 'REVOKED'
    || status === 'SUPERSEDED' || status === 'DIAGNOSTIC' || status === 'NO_RECEIPT') {
    return collabCopy(`final.status.${status}`, locale)
  }
  return collabCopy('final.status.NOT_PASSED', locale)
}

const receiptStateLabel = (state: string | undefined, locale: CollabLocale): string => {
  if (state === 'ACTIVE' || state === 'REVOKED' || state === 'SUPERSEDED') {
    return collabCopy(`final.receipt.state.${state}`, locale)
  }
  return collabCopy('final.receipt.NO_FINAL_RECEIPT', locale)
}

const learningStatusLabel = (learning: CollabLearningLike | null | undefined, locale: CollabLocale): string => {
  const status = learning?.status ?? 'NONE'
  if (status === 'CANDIDATE' || status === 'VALIDATING' || status === 'ACTIVE' || status === 'REVOKED'
    || status === 'REJECTED' || status === 'NOT_PASSED' || status === 'NONE') {
    // 未通过终稿校验时，即使服务端记录异常标为已激活也不显示「已激活」。
    const effective = status === 'ACTIVE' && learning?.withheld === true ? 'NOT_PASSED' : status
    return collabCopy(`learning.status.${effective}`, locale)
  }
  return collabCopy('learning.status.NONE', locale)
}

/** 按权限隐藏不可见的操作按钮：必须服务端视图允许且对应权限为真；放行还要求终稿通过且可放行。 */
export function visibleActions(view: CollabViewLike, permissions: CollabPermissionLike): CollabActionId[] {
  if (!view || view.allowed !== true || !permissions || permissions.canView !== true) return []
  const serverActions = new Set(view.actions ?? [])
  const result: CollabActionId[] = []
  if (permissions.canCorrect === true && serverActions.has('correct')) result.push('correct')
  if (permissions.canTakeOver === true && serverActions.has('takeover')) result.push('takeover')
  if (permissions.canRelease === true && serverActions.has('release')
    && view.final?.passed === true && view.final?.releasable === true) result.push('release')
  return result
}

export interface CollabSummaryField {
  key: string
  label: string
  value: string
}

export interface CollabSummaryChain {
  stage: CollabChainStageId
  label: string
  present: boolean
  status: string
}

export interface CollabSummaryAction {
  id: CollabActionId
  label: string
}

export interface CollabSummaryPartial {
  visible: boolean
  label: string
  nonQc: string
  missingItems: readonly string[]
  notice: string
}

export interface CollabSummary {
  locale: CollabLocale
  title: string
  allowed: boolean
  notice: string | null
  fields: readonly CollabSummaryField[]
  chain: readonly CollabSummaryChain[]
  partial: CollabSummaryPartial | null
  actions: readonly CollabSummaryAction[]
  versionTag: string
}

const CHAIN_STAGES: readonly CollabChainStageId[] = [
  'opinions', 'revision', 'integration', 'qc', 'finalReceipt', 'learning',
]

/** 把协作视图投影格式化成界面字段；只做文案翻译与展示态映射，不新增业务推断。 */
export function formatCollabSummary(
  view: CollabViewLike | null | undefined,
  locale: CollabLocale = 'zh-CN',
): CollabSummary {
  const title = collabCopy('title', locale)
  if (!view || view.allowed !== true) {
    return {
      locale,
      title,
      allowed: false,
      notice: collabCopy('denied', locale),
      fields: [],
      chain: [],
      partial: null,
      actions: [],
      versionTag: '',
    }
  }

  const opinions = view.opinions ?? []
  const final = view.final ?? null
  const qc = view.qc ?? null
  const learning = view.learning ?? null
  const partialView = view.partialDraft ?? null

  const opinionValue = opinions.length === 0
    ? collabCopy('opinion.empty', locale)
    : opinions.map((opinion) => {
      const citedRevision = typeof opinion.citedRevision === 'number' ? `修订 ${opinion.citedRevision}` : collabCopy('revision.missing', locale)
      const digest = shortDigest(opinion.citedSha256, locale)
      const citation = opinion.citationMatches === false
        ? ` · ${collabCopy('opinion.citation.invalid', locale)}`
        : ''
      return [
        roleLabel(opinion.roleId, locale),
        sourceLabel(opinion.trustedSource, locale),
        `${citedRevision} · 摘要 ${digest}`,
        `${collabCopy('opinion.time', locale)} ${formatTime(opinion.at, locale)}`,
        dispositionLabel(opinion.disposition, locale),
      ].join(' · ') + citation
    }).join('\n')

  const revisionValue = !final || typeof final.revision !== 'number' || !final.sha256
    ? collabCopy('revision.missing', locale)
    : [
      fill(collabCopy('revision.line', locale), {
        revision: final.revision,
        digest: shortDigest(final.sha256, locale),
      }),
      revisionStateLabel(final.revisionState, locale),
      final.revisionState === 'REVOKED' ? collabCopy('revision.revokedNotice', locale) : '',
      final.revisionState === 'SUPERSEDED' ? collabCopy('revision.supersededNotice', locale) : '',
    ].filter((part) => part !== '').join(' · ')

  const integration = view.integration ?? {
    accepted: opinions.filter((item) => item.disposition === 'accept').length,
    rejected: opinions.filter((item) => item.disposition === 'reject').length,
    deferred: opinions.filter((item) => item.disposition === 'defer').length,
  }
  const integrationValue = opinions.length === 0
    ? collabCopy('integration.empty', locale)
    : fill(collabCopy('integration.summary', locale), {
      accepted: integration.accepted ?? 0,
      rejected: integration.rejected ?? 0,
      deferred: integration.deferred ?? 0,
    })

  const qcValue = !qc || qc.outcome === undefined
    ? collabCopy('qc.noOutcome', locale)
    : qc.qcId
      ? fill(collabCopy('qc.line', locale), {
        outcome: qcOutcomeLabel(qc.outcome, locale),
        qcId: qc.qcId,
      })
      : qcOutcomeLabel(qc.outcome, locale)

  const receipt = final?.finalReceipt ?? null
  const finalStatus = finalStatusLabel(final, locale)
  const finalValue = receipt
    ? fill(collabCopy('final.receipt.line', locale), {
      status: finalStatus,
      receiptId: receipt.receiptId ?? collabCopy('final.receipt.NO_FINAL_RECEIPT', locale),
      receiptState: receipt.matchesRevision === false
        ? collabCopy('final.receipt.MISMATCH', locale)
        : receiptStateLabel(receipt.state, locale),
      revision: typeof receipt.revision === 'number' ? receipt.revision : '—',
    })
    : `${finalStatus} · ${collabCopy('final.noReceipt', locale)}`

  const learningValue = learningStatusLabel(learning, locale)
    + (learning?.withheld === true ? ` · ${collabCopy('learning.withheld', locale)}` : '')
    + (learning?.entryId ? ` · 条目 ${learning.entryId}` : '')

  const partial: CollabSummaryPartial | null = partialView
    ? {
      visible: true,
      label: collabCopy('partial.label', locale),
      nonQc: collabCopy('partial.nonQc', locale),
      missingItems: partialView.missingItems ?? [],
      notice: `${collabCopy('partial.notReleasable', locale)} ${collabCopy('notice.partial', locale)}`,
    }
    : null

  const fields: CollabSummaryField[] = [
    { key: 'opinions', label: collabCopy('section.opinions', locale), value: opinionValue },
    { key: 'revision', label: collabCopy('section.revision', locale), value: revisionValue },
    { key: 'integration', label: collabCopy('section.integration', locale), value: integrationValue },
    { key: 'qc', label: collabCopy('section.qc', locale), value: qcValue },
    { key: 'finalReceipt', label: collabCopy('section.finalReceipt', locale), value: finalValue },
    { key: 'learning', label: collabCopy('section.learning', locale), value: learningValue },
  ]
  if (partial !== null) {
    const missingText = partial.missingItems.length > 0
      ? fill(collabCopy('partial.missingTitle', locale), { items: partial.missingItems.join('、') })
      : collabCopy('partial.missingEmpty', locale)
    fields.push({
      key: 'partialDraft',
      label: collabCopy('section.partial', locale),
      value: `${partial.label} · ${partial.nonQc} · ${missingText}`,
    })
  }

  const chainStatus: Record<CollabChainStageId, () => string> = {
    opinions: () => opinionValue,
    revision: () => revisionValue,
    integration: () => integrationValue,
    qc: () => qcValue,
    finalReceipt: () => finalValue,
    learning: () => learningValue,
  }
  const chain: CollabSummaryChain[] = CHAIN_STAGES.map((stage) => {
    const fromServer = view.chain?.find((item) => item.stage === stage)
    const present = fromServer !== undefined
      ? fromServer.present === true
      : `${stage}` === 'finalReceipt' ? receipt !== null : `${stage}` === 'qc' ? qc !== null : true
    return {
      stage,
      label: collabCopy(`section.${stage}`, locale),
      present,
      status: chainStatus[stage](),
    }
  })

  const serverActions = (view.actions ?? []).filter((id) => {
    if (id === 'correct' || id === 'takeover') return true
    return id === 'release' && final?.passed === true && final?.releasable === true
  })
  const actions: CollabSummaryAction[] = serverActions.map((id) => ({
    id,
    label: collabCopy(`action.${id}`, locale),
  }))

  let notice: string | null = null
  if (partial !== null) notice = collabCopy('notice.partial', locale)
  else if (final?.revisionState === 'REVOKED' || final?.status === 'REVOKED') notice = collabCopy('notice.revoked', locale)
  else if (final?.revisionState === 'SUPERSEDED' || final?.status === 'SUPERSEDED') notice = collabCopy('notice.superseded', locale)
  else if (final?.status === 'DIAGNOSTIC') notice = collabCopy('notice.diagnostic', locale)
  else if (!final || final.receiptStatus === 'NO_FINAL_RECEIPT' || final.finalReceipt == null) notice = collabCopy('notice.noReceipt', locale)
  else if (final.status !== 'PASSED' || final.passed !== true) notice = collabCopy('notice.notPassed', locale)

  return {
    locale,
    title,
    allowed: true,
    notice,
    fields,
    chain,
    partial,
    actions,
    versionTag: view.versionTag ?? '',
  }
}
