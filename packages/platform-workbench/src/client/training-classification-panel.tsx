/** U-04 差异复盘页（WB-05）：差异条目清单 + 六分类录入 + 处置去向 + 覆盖率进度。
 *
 *  分类与处置取值与训练台账白名单同值（packages/platform-control/src/training.ts 的
 *  CLASSIFICATION_CATEGORIES / CLASSIFICATION_DISPOSITIONS，出处需求书 FR-009）；本组件只做展示与
 *  录入，覆盖率口径以服务端为准：有逐条记录时按「已录/总数」现算，无记录时回退轮次的旧数字字段。
 *  文案全部走 i18n 词表（键前缀 panel.training.classification / category / disposition）。 */
import { useCallback, useEffect, useState } from 'react'
import {
  errorText,
  type TrainingClassificationCategory,
  type TrainingClassificationDisposition,
  type TrainingClassificationItemView,
  type TrainingProjectView,
  type TrainingRoundView,
  type WorkbenchApi,
} from '../api.js'
import { t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 六分类下拉：值与台账白名单一致。 */
const CATEGORY_OPTIONS: readonly { value: TrainingClassificationCategory; key: CopyKey }[] = [
  { value: 'project-exception', key: 'panel.training.category.projectException' },
  { value: 'business-misjudgment', key: 'panel.training.category.businessMisjudgment' },
  { value: 'tool-bug', key: 'panel.training.category.toolBug' },
  { value: 'scoring-bug', key: 'panel.training.category.scoringBug' },
  { value: 'template-issue', key: 'panel.training.category.templateIssue' },
  { value: 'transferable-method', key: 'panel.training.category.transferableMethod' },
]

/** 处置四类下拉：值与台账白名单一致（转工单 / 评分器改版 / 项目范围记录 / 候选知识）。 */
const DISPOSITION_OPTIONS: readonly { value: TrainingClassificationDisposition; key: CopyKey }[] = [
  { value: 'ticket', key: 'panel.training.disposition.ticket' },
  { value: 'scorer-revision', key: 'panel.training.disposition.scorerRevision' },
  { value: 'project-scope', key: 'panel.training.disposition.projectScope' },
  { value: 'candidate', key: 'panel.training.disposition.candidate' },
]

const categoryLabelOf = (value: TrainingClassificationCategory, locale: Locale): string => {
  const option = CATEGORY_OPTIONS.find((entry) => entry.value === value)
  return option ? t(option.key, locale) : value
}

const dispositionLabelOf = (value: TrainingClassificationDisposition, locale: Locale): string => {
  const option = DISPOSITION_OPTIONS.find((entry) => entry.value === value)
  return option ? t(option.key, locale) : value
}

/** 录入草稿：分类/处置有默认项，itemId 与依据由操作者填。 */
interface ClassificationDraft {
  itemId: string
  category: TrainingClassificationCategory
  disposition: TrainingClassificationDisposition
  evidenceRef: string
}

const EMPTY_DRAFT: ClassificationDraft = {
  itemId: '',
  category: 'project-exception',
  disposition: 'ticket',
  evidenceRef: '',
}

/** 覆盖率进度：有逐条记录按已录/总数现算，无记录回退轮次旧数字。 */
function coverageOf(
  items: readonly TrainingClassificationItemView[],
  round: TrainingRoundView | null,
): { recorded: number; total: number; ratio: number; fallback: boolean } {
  if (items.length > 0) {
    const recorded = items.filter((item) => item.disposition.trim() !== '').length
    return { recorded, total: items.length, ratio: recorded / items.length, fallback: false }
  }
  return { recorded: 0, total: 0, ratio: round?.classificationCoverage ?? 0, fallback: true }
}

/** 一条差异行：条目编号、分类、处置、依据与人时。 */
function ClassificationRow({ item, locale }: { item: TrainingClassificationItemView; locale: Locale }) {
  return (
    <div className="ec-wb-row" data-testid="training-classification-row">
      <span className="ec-wb-row-main">
        <strong>{item.itemId}</strong>
        <small className="ec-wb-muted">
          {`${categoryLabelOf(item.category, locale)} · ${dispositionLabelOf(item.disposition, locale)} · ${item.evidenceRef ?? '—'}`}
        </small>
        <small className="ec-wb-muted">{`${item.recordedAt} · ${item.recordedBy}`}</small>
      </span>
      <span className="ec-wb-row-actions">
        <span className="ec-wb-badge">{item.category}</span>
      </span>
    </div>
  )
}

/** 录入表单：差异编号、六分类、四处置、依据/去向。 */
function ClassificationForm({ locale, busy, draft, onChange, onSubmit }: {
  locale: Locale
  busy: boolean
  draft: ClassificationDraft
  onChange(field: keyof ClassificationDraft, value: string): void
  onSubmit(): void
}) {
  return (
    <>
      <p className="ec-wb-field-label">{t('panel.training.classification.formTitle', locale)}</p>
      <div className="ec-wb-row">
        <span className="ec-wb-row-main">
          <input className="ec-wb-input" value={draft.itemId} disabled={busy}
            aria-label={t('panel.training.classification.itemId', locale)}
            placeholder={t('panel.training.classification.itemId', locale)}
            data-testid="training-classification-item"
            onChange={(event) => onChange('itemId', event.target.value)} />
          <select className="ec-wb-select" value={draft.category} disabled={busy}
            aria-label={t('panel.training.classification.category', locale)}
            data-testid="training-classification-category"
            onChange={(event) => onChange('category', event.target.value)}>
            {CATEGORY_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{`${t(option.key, locale)}（${option.value}）`}</option>
            ))}
          </select>
          <select className="ec-wb-select" value={draft.disposition} disabled={busy}
            aria-label={t('panel.training.classification.disposition', locale)}
            data-testid="training-classification-disposition"
            onChange={(event) => onChange('disposition', event.target.value)}>
            {DISPOSITION_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{`${t(option.key, locale)}（${option.value}）`}</option>
            ))}
          </select>
          <input className="ec-wb-input" value={draft.evidenceRef} disabled={busy}
            aria-label={t('panel.training.classification.evidence', locale)}
            placeholder={t('panel.training.classification.evidenceHint', locale)}
            data-testid="training-classification-evidence"
            onChange={(event) => onChange('evidenceRef', event.target.value)} />
        </span>
        <span className="ec-wb-row-actions">
          <button type="button" className="ec-wb-button" disabled={busy || draft.itemId.trim() === ''}
            data-testid="training-classification-record" onClick={onSubmit}>
            {t('panel.training.classification.record', locale)}
          </button>
        </span>
      </div>
    </>
  )
}

/** U-04 差异复盘区：选轮次、看清单与覆盖率进度、录新条目。 */
export function TrainingClassificationSection({ api, project }: {
  api: WorkbenchApi
  project: TrainingProjectView | null
}) {
  const { locale } = usePreferences()
  const [rounds, setRounds] = useState<TrainingRoundView[] | null>(null)
  const [roundId, setRoundId] = useState('')
  const [items, setItems] = useState<TrainingClassificationItemView[] | null>(null)
  const [draft, setDraft] = useState<ClassificationDraft>({ ...EMPTY_DRAFT })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  // 项目变化即重读轮次；优先选 R3（复盘轮），没有就选第一条。
  const loadRounds = useCallback(async () => {
    setError('')
    if (project === null) { setRounds([]); setRoundId(''); return }
    try {
      const page = await api.listTrainingRounds(project.projectId)
      setRounds(page.items)
      setRoundId((previous) => (
        page.items.some((round) => round.roundId === previous)
          ? previous
          : (page.items.find((round) => round.kind === 'R3')?.roundId ?? page.items[0]?.roundId ?? '')
      ))
    } catch (reason) {
      setError(errorText(reason))
      setRounds([])
    }
  }, [api, project])

  useEffect(() => { void loadRounds() }, [loadRounds])

  // 选中轮次变化即重读清单；换轮先清空，避免把上一轮条目画成本轮的。
  const loadItems = useCallback(async () => {
    if (roundId === '') { setItems([]); return }
    try {
      const page = await api.listTrainingClassificationItems(roundId)
      setItems(page.items)
    } catch (reason) {
      setError(errorText(reason))
      setItems([])
    }
  }, [api, roundId])

  useEffect(() => { void loadItems() }, [loadItems])

  const selected = rounds?.find((round) => round.roundId === roundId) ?? null
  const coverage = coverageOf(items ?? [], selected)

  const record = () => {
    const itemId = draft.itemId.trim()
    if (itemId === '' || roundId === '' || busy) return
    setError('')
    setBusy(true)
    const evidenceRef = draft.evidenceRef.trim()
    void api.recordTrainingClassificationItem(roundId, {
      itemId,
      category: draft.category,
      disposition: draft.disposition,
      ...(evidenceRef === '' ? {} : { evidenceRef }),
    })
      .then(async (round) => {
        setRounds((previous) => (previous ?? []).map((entry) => (entry.roundId === round.roundId ? round : entry)))
        const page = await api.listTrainingClassificationItems(roundId)
        setItems(page.items)
        setDraft((previous) => ({ ...previous, itemId: '', evidenceRef: '' }))
      })
      .catch((reason: unknown) => setError(errorText(reason)))
      .finally(() => setBusy(false))
  }

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-training-classification" data-testid="training-classification">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-training-classification">{t('panel.training.classification.title', locale)}</h2>
      </div>
      {project === null
        ? <p className="ec-wb-muted">{t('panel.training.classification.selectProject', locale)}</p>
        : (
          <>
            <div className="ec-wb-row">
              <span className="ec-wb-row-main">
                <small className="ec-wb-muted">{t('panel.training.classification.round', locale)}</small>
                <select className="ec-wb-select" value={roundId}
                  aria-label={t('panel.training.classification.round', locale)}
                  data-testid="training-classification-round"
                  onChange={(event) => setRoundId(event.target.value)}>
                  {(rounds ?? []).map((round) => (
                    <option key={round.roundId} value={round.roundId}>{`${round.kind} · ${round.state}`}</option>
                  ))}
                </select>
              </span>
              <span className="ec-wb-row-actions">
                <span className="ec-wb-badge" data-testid="training-classification-progress">
                  {coverage.fallback
                    ? t('panel.training.classification.progressFallback', locale)
                      .replace('{ratio}', String(coverage.ratio))
                    : t('panel.training.classification.progressRecorded', locale)
                      .replace('{recorded}', String(coverage.recorded))
                      .replace('{total}', String(coverage.total))
                      .replace('{percent}', String(Math.round(coverage.ratio * 100)))}
                </span>
              </span>
            </div>
            {roundId === ''
              ? <p className="ec-wb-muted" data-testid="training-classification-no-round">{t('panel.training.classification.noRound', locale)}</p>
              : (
                <>
                  <ClassificationForm locale={locale} busy={busy} draft={draft}
                    onChange={(field, value) => setDraft((previous) => ({ ...previous, [field]: value }))}
                    onSubmit={record} />
                  {error
                    ? <p className="ec-wb-error-text" role="alert">{error}</p>
                    : null}
                  {items === null
                    ? <p className="ec-wb-muted">…</p>
                    : items.length === 0
                      ? <p className="ec-wb-empty" data-testid="training-classification-empty">{t('panel.training.classification.empty', locale)}</p>
                      : items.map((item) => <ClassificationRow key={item.itemId} item={item} locale={locale} />)}
                </>
              )}
          </>
        )}
    </section>
  )
}
