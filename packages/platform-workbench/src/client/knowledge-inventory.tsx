/** KG5 r1 审核页独立盘点摘要（§9 独立组件）：只读统计，不代表审核授权。
 *
 *  语义合同：
 *  - 盘点是显式按钮触发的只读查询（GET /api/knowledge/review/inventory），数据全部来自服务端
 *    计算（签发器不可用不影响独立统计）；本组件不读库、不推断、不自动刷新。
 *  - 授权拒绝与数据异常显式呈现（role=alert），不伪装为 0、不伪装为空。
 *  - 三类修订计数（非卡 / 适用信息不完整卡 / 不可解析）各自独立列出、均不代表无效，不合并。
 *  - 只读盘点不代表审核授权：本地（local-operator）形态不能替企业审核签发，处置须使用受信
 *    企业审核入口（api-cli 仅 hosted + enterprise 装配审核签发）。
 *  - KG5 r3：统计范围仅为当前登录身份所属租户（组织）与区域，不是全库；范围由服务端按已认证
 *    主体判定（http.ts /inventory-facts 拒绝 body 携带租户字段），客户端不自报租户。
 *  - KG5 r4：错误码仅回显封闭形状受控码（大写/数字/下划线、长度 1–64），其余一律受控兜底，不直出。
 *  - 沿用审核面轻布局与 i18n 双语词典；无 api 时仅渲染说明，不渲染查询按钮。
 */
import { useState } from 'react'
import { PlatformApiError, type KnowledgeReviewInventorySummary, type WorkbenchApi } from '../api.js'
import { t, usePreferences } from './i18n.js'

/** byState 的五个状态键（缺任一 = 数据异常，不显示为 0）。 */
export const KNOWLEDGE_INVENTORY_STATE_KEYS = ['ACTIVE', 'CANDIDATE', 'REVOKED', 'SUPERSEDED', 'CONFLICT'] as const

/** 受控错误码形状（封闭，r4）：大写字母开头、仅大写字母/数字/下划线、长度 1–64。错误码在界面
 *  回显前必须命中该封闭形状；其余形状（任意字符串/超长/含其它字符）一律按受控兜底码呈现，
 *  不直出、不回显未脱敏原始正文。 */
export const CONTROLLED_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/

/** 结构化错误码读取（纯函数，跨 bundle）：独立编译的 bundle 各有一份 PlatformApiError 类，
 *  instanceof 跨 bundle 恒 false；按结构（code:string + status:number）识别，不依赖类身份。
 *  非对象 / 缺码 / 缺有限 status 都返回 null（调用方按无码错误显式呈现，不猜、不静默）。 */
export function structuredApiErrorCode(reason: unknown): { code: string; status: number } | null {
  if (typeof reason !== 'object' || reason === null) return null
  const candidate = reason as { code?: unknown; status?: unknown }
  if (typeof candidate.code !== 'string' || candidate.code === '') return null
  if (typeof candidate.status !== 'number' || !Number.isFinite(candidate.status)) return null
  return { code: candidate.code, status: candidate.status }
}

/** 盘点摘要形状校验（纯函数）：所有统计字段必须是有限非负整数，byState 五态齐全；
 *  缺字段 / 非数字 / 负数 / 非整数 / 非对象都判为数据异常——调用方显式呈现异常，不显示为 0。
 *  0 本身是合法统计值（如零暂隔候选），不被判异常。 */
export function isValidInventorySummary(value: unknown): value is KnowledgeReviewInventorySummary {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<KnowledgeReviewInventorySummary>
  const scalarKeys = [
    'totalRevisions', 'distinctItems', 'latestRevisions', 'historyRevisions',
    'nonCardRevisions', 'incompleteCardRevisions', 'unparseableRevisions', 'heldCandidates',
  ] as const
  for (const key of scalarKeys) {
    const n = candidate[key]
    if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n) || n < 0) return false
  }
  const byState = candidate.byState
  if (typeof byState !== 'object' || byState === null) return false
  for (const key of KNOWLEDGE_INVENTORY_STATE_KEYS) {
    const n = (byState as Record<string, unknown>)[key]
    if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n) || n < 0) return false
  }
  return true
}

/** 盘点读取失败的呈现态（与审核面同一模式）：仅存封闭形状受控错误码；message 仅内部留存、
 *  不再渲染（KG5 r3/r4：错误展示只用受控提示/码，不回显未脱敏原始正文）。 */
type InventoryLoadError = { code?: string; message: string }

/** 盘点授权拒绝判定：与审核面同一错误码语义（部署形态缺口，不是账号权限问题）。 */
function isInventoryPresentationDenied(code: string | undefined): boolean {
  return code === 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED'
}

/** KG5 r3 盘点范围声明（内联双语，与 READONLY_BADGE 同一模式）：统计范围仅当前身份租户与
 *  区域，不是全库；客户端不自报租户，范围由服务端按已认证身份判定。 */
const INVENTORY_SCOPE_NOTE = {
  'zh-CN': '统计范围仅为当前登录身份所属租户（组织）与区域，不是全库汇总；范围由服务端按已认证身份判定，客户端不自报租户。',
  'en-US': 'Counts cover only the tenant (organization) and region of the current signed-in identity, not the whole library; scope is decided server-side from the authenticated identity and the client never self-reports a tenant.',
} as const

/** 审核页独立盘点摘要组件：显式按钮查询 + 只读统计展示。
 *  授权拒绝、读取失败、数据异常三类都显式呈现，不伪装为 0；统计区按字段独立分列。 */
export function KnowledgeInventoryPanel({ api }: { api?: WorkbenchApi }) {
  const { locale } = usePreferences()
  const [summary, setSummary] = useState<KnowledgeReviewInventorySummary | null>(null)
  const [error, setError] = useState<InventoryLoadError | null>(null)
  const [anomaly, setAnomaly] = useState(false)
  const [querying, setQuerying] = useState(false)
  const query = () => {
    if (!api || querying) return
    setQuerying(true)
    setError(null)
    setAnomaly(false)
    setSummary(null)
    void (async () => {
      try {
        const result = await api.knowledgeReviewInventory()
        if (!isValidInventorySummary(result)) {
          setAnomaly(true)
          return
        }
        setSummary(result)
      } catch (reason) {
        // KG5 r3/r4：结构化取码不依赖 instanceof（跨 bundle 成立）；仅封闭形状受控码回显，
        // 其余按兜底码呈现，不直出原始正文。
        const structured = structuredApiErrorCode(reason)
        const code = structured !== null && CONTROLLED_ERROR_CODE_PATTERN.test(structured.code)
          ? structured.code
          : undefined
        setError(code !== undefined
          ? { code, message: '' }
          : { message: reason instanceof Error ? reason.message : String(reason) })
      } finally {
        setQuerying(false)
      }
    })()
  }
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-knowledge-inventory" data-testid="knowledge-inventory">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-knowledge-inventory">{t('panel.knowledgeInventory.title', locale)}</h2>
        <button type="button" className="ec-wb-btn" data-testid="knowledge-inventory-query" disabled={!api || querying} onClick={query}>
          {querying ? t('panel.knowledgeInventory.querying', locale) : t('panel.knowledgeInventory.query', locale)}
        </button>
        <span className="ec-wb-badge" data-tone="warn">{t('panel.knowledgeInventory.readonly', locale)}</span>
      </div>
      <p className="ec-wb-muted">{t('panel.knowledgeInventory.intro', locale)}</p>
      <small className="ec-wb-muted" data-testid="knowledge-inventory-authority-note">
        {t('panel.knowledgeInventory.authorityNote', locale)}
      </small>
      <small className="ec-wb-muted" data-testid="knowledge-inventory-scope-note">
        {INVENTORY_SCOPE_NOTE[locale]}
      </small>
      {error ? (
        isInventoryPresentationDenied(error.code) ? (
          <p className="ec-wb-error-text" role="alert" data-testid="knowledge-inventory-denied">
            {t('panel.knowledgeInventory.denied', locale)}
          </p>
        ) : (
          <p className="ec-wb-error-text" role="alert" data-testid="knowledge-inventory-error">
            {t('panel.knowledgeInventory.loadFailed', locale)}{error.code ?? 'WORKBENCH_UNAVAILABLE'}
          </p>
        )
      ) : anomaly ? (
        <p className="ec-wb-error-text" role="alert" data-testid="knowledge-inventory-anomaly">
          {t('panel.knowledgeInventory.anomaly', locale)}
        </p>
      ) : summary ? (
        <div className="ec-wb-review-facts" data-testid="knowledge-inventory-summary">
          <small data-testid="knowledge-inventory-totalRevisions">{t('panel.knowledgeInventory.totalRevisions', locale)}{summary.totalRevisions}</small>
          <small data-testid="knowledge-inventory-distinctItems">{t('panel.knowledgeInventory.distinctItems', locale)}{summary.distinctItems}</small>
          <small data-testid="knowledge-inventory-latestRevisions">{t('panel.knowledgeInventory.latestRevisions', locale)}{summary.latestRevisions}</small>
          <small data-testid="knowledge-inventory-historyRevisions">{t('panel.knowledgeInventory.historyRevisions', locale)}{summary.historyRevisions}</small>
          {KNOWLEDGE_INVENTORY_STATE_KEYS.map((key) => (
            <small key={key} data-testid={`knowledge-inventory-state-${key}`}>
              {t(`panel.knowledgeInventory.state.${key}`, locale)}{summary.byState[key]}
            </small>
          ))}
          <small data-testid="knowledge-inventory-nonCardRevisions">{t('panel.knowledgeInventory.nonCardRevisions', locale)}{summary.nonCardRevisions}</small>
          <small data-testid="knowledge-inventory-incompleteCardRevisions">{t('panel.knowledgeInventory.incompleteCardRevisions', locale)}{summary.incompleteCardRevisions}</small>
          <small data-testid="knowledge-inventory-unparseableRevisions">{t('panel.knowledgeInventory.unparseableRevisions', locale)}{summary.unparseableRevisions}</small>
          <small data-testid="knowledge-inventory-heldCandidates">{t('panel.knowledgeInventory.heldCandidates', locale)}{summary.heldCandidates}</small>
        </div>
      ) : (
        <p className="ec-wb-muted">…</p>
      )}
    </section>
  )
}
