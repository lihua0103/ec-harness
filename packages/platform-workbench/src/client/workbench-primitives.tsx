/** Shared display primitives extracted from WorkbenchPage: the inline icon set, state badges, pager, field wrapper, model select and the pure label helpers that enable them. Data fetching, page state, settings hooks, ErrorBox/DeliverableBadge/formatTime (pinned by source-contract tests) and the session host stay in the page. */
import { type ReactNode } from 'react'
import type { ModelCatalog, ModelPreference, RunActivity, WorkbenchBootstrap } from '../api.js'
import { chosenModel, modelChoices } from '../forms.js'
import { pageWindow, runTone } from '../reports.js'
import { runStateText, t } from './i18n.js'

/** Control-plane label for one activity kind; unknown kinds render as themselves, never dropped. */
export const activityKindLabel = (kind: RunActivity['kind']): string => {
  switch (kind) {
    case 'text': return '回复'
    case 'reasoning': return '思考'
    case 'tool-call': return '工具调用'
    case 'tool-result': return '工具结果'
    case 'status': return '状态'
    default: return kind
  }
}

/** Human label for a run-input commit state; an unknown value renders as itself, never dropped. */
const INPUT_STATE_LABELS: Record<string, string> = {
  PENDING: '待消费', CONSUMED: '已消费', UNKNOWN: '未知', NOT_SENT: '未发送', DEFERRED: '已推迟',
}
export const inputStateLabel = (state: string): string => INPUT_STATE_LABELS[state] ?? state

/** One inline stroke icon, drawn on the 24 grid with round joins — the shell's own pictogram set,
 *  kept in-tree so the page carries no icon-font or webfont dependency. */
export const Glyph = ({ children, size = 16 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {children}
  </svg>
)

export const GLYPH_REFRESH = <Glyph><path d="M21 12a9 9 0 1 1-2.64-6.36" /><polyline points="21 3 21 9 15 9" /></Glyph>
export const GLYPH_DENSITY = <Glyph><line x1="4" y1="7" x2="20" y2="7" /><line x1="4" y1="12" x2="20" y2="12" /><line x1="4" y1="17" x2="20" y2="17" /></Glyph>
export const SEARCH_PATHS = (
  <>
    <circle cx="11" cy="11" r="6.5" />
    <line x1="16" y1="16" x2="21" y2="21" />
  </>
)
export const GLYPH_CHECK = <Glyph size={11}><polyline points="4 12.5 9 17.5 20 6.5" /></Glyph>
export const GLYPH_SEARCH_TOP = <Glyph size={16}><circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.2" y2="16.2" /></Glyph>

/** Display name of the model a new run would use, or '' when the platform registered none. */
export function defaultModelLabel(models: WorkbenchBootstrap['models']): string {
  const selected = chosenModel(models?.catalog, models?.preference)
  return modelChoices(models?.catalog, models?.preference).find((choice) => choice.selectionId === selected)?.label ?? ''
}

export function Pager({ total, offset, limit, busy, onOffset }: {
  total: number
  offset: number
  limit: number
  busy: boolean
  onOffset(offset: number): void
}) {
  const range = pageWindow(total, offset, limit)
  if (range.total <= range.limit) return null
  return (
    <nav className="ec-wb-pager" aria-label="分页">
      <button type="button" className="ec-wb-button" disabled={!range.hasPrevious || busy}
        onClick={() => onOffset(Math.max(0, range.offset - range.limit))}>{t('pager.previous')}</button>
      <span>第 {range.first}–{range.last} 项，共 {range.total} 项（第 {range.page}/{range.pages} 页）</span>
      <button type="button" className="ec-wb-button" disabled={!range.hasNext || busy}
        onClick={() => onOffset(range.offset + range.limit)}>{t('pager.next')}</button>
    </nav>
  )
}

export function StateBadge({ state }: { state: unknown }) {
  return <span className="ec-wb-badge" data-tone={runTone(state)}>{runStateText(state)}</span>
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="ec-wb-field">
      <span className="ec-wb-field-label">{label}</span>
      {children}
      {hint ? <small className="ec-wb-muted">{hint}</small> : null}
    </label>
  )
}

export function ModelSelect({ catalog, preference, value, onChange, disabled }: {
  catalog: ModelCatalog | null | undefined
  preference: ModelPreference | null | undefined
  value: string
  onChange(value: string): void
  disabled?: boolean
}) {
  const choices = modelChoices(catalog, preference)
  if (choices.length === 0) {
    return <p className="ec-wb-empty">平台尚未登记模型目录；创建运行前需要部署登记模型，工作台不会编造模型。</p>
  }
  return (
    <select className="ec-wb-select" aria-label="模型" value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
      {!choices.some((choice) => choice.selectionId === value && choice.available)
        ? <option value="">请选择可用模型</option>
        : null}
      {choices.map((choice) => (
        <option key={choice.selectionId} value={choice.selectionId} disabled={!choice.available}>
          {choice.label}{choice.available ? '' : `（不可用${choice.unavailableReason ? `：${choice.unavailableReason}` : ''}）`}
        </option>
      ))}
    </select>
  )
}
