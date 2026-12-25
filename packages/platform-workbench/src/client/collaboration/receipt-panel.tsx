/** EL-13-r2 任务内终稿回执与协作摘要侧栏：真实 GET `/api/runs/:id/collab-view`（api.ts runCollabView），
 *  只读渲染控制面 collab-view.ts 投影（formatCollabSummary），不本地拼接推断业务事实；
 *  原生会话中心流不替换、不叠加，本面板只挂在任务资料侧栏。
 *
 *  权限口径（两开关独立，同取自一份服务端响应，前端不联动推断）：
 *  - collabEnabled = WORKBENCH_COLLAB_VIEW：关闭时服务端 summary=null，界面只显示诊断提示；
 *  - canCorrect = 授权 + CLINICAL_CORRECTION_V1 + 有权威可纠错版本：仅 known && canCorrect 时
 *    才挂载授权纠错面板（WorkCorrectionPanel）；无权 / 请求失败 / 响应未知 / 切换 work+run
 *    一律不挂写操作，不得回退开放；
 *  - 403 撤权即时收起纠错入口并重读服务端开关事实；409 清预览由纠错面板内部处理
 *    （correction-panel.tsx CORRECTION_CONFLICT 分支）；
 *  - 响应 runId 与请求不一致、或形状不符契约时按未知处理（防乱序跨 work/run），
 *    seq 序号守卫丢弃切换后的旧响应，门控回到关闭态。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText, type WorkbenchApi } from '../../api.js'
import { usePreferences } from '../i18n.js'
import {
  collabCopy, formatCollabSummary, type CollabLocale, type CollabSummary, type CollabSummaryField, type CollabViewLike,
} from './collab-copy.js'
import { WorkCorrectionPanel } from './correction-panel.js'

/** 协作侧栏的门控事实：known=false 表示响应不可信（请求失败 / 形状不符 / 跨 run 串单），
 *  调用方必须 fail-closed：不渲染摘要、不挂写操作。 */
export interface CollabGate {
  known: boolean
  canCorrect: boolean
  collabEnabled: boolean
  summary: CollabViewLike | null
}

export const CLOSED_COLLAB_GATE: CollabGate = { known: false, canCorrect: false, collabEnabled: false, summary: null }

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

/** 服务端 collab-view 响应 → 门控事实；契约不符一律按未知关闭（fail-closed），不猜：
 *  - runId 必须与请求一致（防乱序跨 run）；workId 非空但与当前 work 不同按串单丢弃；
 *  - canCorrect / collabEnabled 必须是布尔——缺省视为未知而非 false，不默认放行；
 *  - collabEnabled=true 必须携带 summary 对象，collabEnabled=false 时 summary 必须为 null；
 *    两开关各自独立成立、互不推断：纠错权不依赖摘要，摘要可见不隐含纠错权。 */
export function collabGateOf(value: unknown, expectedRunId: string, expectedWorkId: string): CollabGate {
  const record = (value ?? {}) as Record<string, unknown>
  if (!isNonEmptyString(record.runId) || record.runId !== expectedRunId) return CLOSED_COLLAB_GATE
  const workId = record.workId
  if (workId !== null && !isNonEmptyString(workId)) return CLOSED_COLLAB_GATE
  if (typeof workId === 'string' && workId !== expectedWorkId) return CLOSED_COLLAB_GATE
  if (typeof record.canCorrect !== 'boolean' || typeof record.collabEnabled !== 'boolean') return CLOSED_COLLAB_GATE
  const summary = record.summary
  if (record.collabEnabled) {
    if (summary === null || typeof summary !== 'object') return CLOSED_COLLAB_GATE
    return { known: true, canCorrect: record.canCorrect, collabEnabled: true, summary: summary as CollabViewLike }
  }
  if (summary !== null) return CLOSED_COLLAB_GATE
  return { known: true, canCorrect: record.canCorrect, collabEnabled: false, summary: null }
}

/** 单行字段：值内的换行拆成多行渲染，不画原始换行符。 */
function SummaryField({ field }: { field: CollabSummaryField }) {
  const lines = field.value.split('\n').filter((line) => line !== '')
  return (
    <div className="ec-wb-fact-line" data-testid={`ec-wb-receipt-field-${field.key}`}>
      <span>{field.label}</span>
      <span data-testid={`ec-wb-receipt-value-${field.key}`}>
        {lines.map((line, index) => <span key={`${index}:${line}`} className="ec-wb-receipt-line">{line}</span>)}
      </span>
    </div>
  )
}

/** 终稿回执与协作摘要侧栏：collab-view 只读展示 + canCorrect 驱动的授权纠错入口。 */
export function WorkReceiptPanel({ api, workId, runId, token }: {
  api: WorkbenchApi
  workId: string
  runId: string
  token: number
}) {
  const preferences = usePreferences()
  const locale: CollabLocale = preferences.locale === 'en-US' ? 'en-US' : 'zh-CN'
  const [gate, setGate] = useState<CollabGate>(CLOSED_COLLAB_GATE)
  const [error, setError] = useState('')

  // W-04 同款序号守卫：work/run 切换后慢的旧响应一律丢弃；门控回到关闭态防串单。
  const seqRef = useRef(0)
  const loadGate = useCallback(async () => {
    const seq = ++seqRef.current
    setError('')
    try {
      const value = await api.runCollabView(runId)
      if (seqRef.current !== seq) return
      setGate(collabGateOf(value, runId, workId))
    } catch (reason) {
      if (seqRef.current !== seq) return
      setGate(CLOSED_COLLAB_GATE)
      setError(errorText(reason))
    }
  }, [api, runId, workId])

  useEffect(() => {
    // 换工作/换运行：门控回到关闭态（先不挂任何写操作），旧响应作废，key 随 run 重置。
    seqRef.current += 1
    setGate(CLOSED_COLLAB_GATE)
    setError('')
    void loadGate()
  }, [loadGate, token])

  // 403 撤权：立即收起纠错入口，并重读服务端开关事实，不保留本地授权判断。
  const onRevoked = useCallback(() => {
    setGate((previous) => ({ ...previous, canCorrect: false }))
    void loadGate()
  }, [loadGate])

  const summary: CollabSummary | null = gate.known && gate.collabEnabled && gate.summary !== null
    ? formatCollabSummary(gate.summary, locale)
    : null

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-receipt" data-testid="ec-wb-receipt-panel">
      <div className="ec-wb-card-head">
        <h3 id="ec-wb-receipt">{collabCopy('title', locale)}</h3>
      </div>
      {error !== '' ? <p className="ec-wb-error-text" role="alert" data-testid="ec-wb-receipt-error">{error}</p> : null}
      {gate.known && !gate.collabEnabled
        ? <p className="ec-wb-muted" data-testid="ec-wb-receipt-disabled">{collabCopy('receipt.disabled', locale)}</p>
        : null}
      {summary !== null
        ? (
          <>
            {summary.notice !== null
              ? <p className="ec-wb-muted" role="status" data-testid="ec-wb-receipt-notice">{summary.notice}</p>
              : null}
            {summary.fields.map((field) => <SummaryField key={field.key} field={field} />)}
            <ul data-testid="ec-wb-receipt-chain">
              {summary.chain.map((stage) => (
                <li key={stage.stage} data-testid={`ec-wb-receipt-chain-${stage.stage}`} className={stage.present ? 'ec-wb-chain-present' : 'ec-wb-muted'}>
                  {stage.present
                    ? `${stage.label} · ${stage.status}`
                    : `${stage.label} · ${collabCopy('chain.missing', locale)}`}
                </li>
              ))}
            </ul>
            {summary.partial !== null
              ? (
                <p className="ec-wb-muted" data-testid="ec-wb-receipt-partial">
                  {`${summary.partial.label} · ${summary.partial.nonQc} · ${summary.partial.notice}`}
                  {summary.partial.missingItems.length > 0 ? ` · ${summary.partial.missingItems.join('、')}` : ''}
                </p>
              )
              : null}
          </>
        )
        : null}
      {/* 纠错写入口只由 known && canCorrect 挂载；摘要可见、部分稿、notice 都放行不了写操作。
          key=runId：切运行整面板重挂，纠错面板内部预览/回执状态不跨 run 复用。 */}
      {gate.known && gate.canCorrect
        ? <WorkCorrectionPanel key={runId} api={api} workId={workId} runId={runId} token={token} onRevoked={onRevoked} />
        : null}
    </section>
  )
}
