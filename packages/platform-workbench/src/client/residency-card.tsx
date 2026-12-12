/** I18-02「区域驻留」只读区块：设置页展示当前区域、知识发布驻留与跨区消费状态。
 *
 *  数据来自 `GET /api/regions/current` 与 `GET /api/knowledge/releases?pluginId=`（后者只在
 *  有插件来源时读取）。两个端点都可能在控制面尚未提供时返回 404，此时按「未知」显示，
 *  不根据另一个字段推断驻留结论；本区块没有任何写入入口。
 */
import { Fragment, useEffect, useState } from 'react'
import type { WorkbenchApi } from '../api.js'
import type { RegionResidencyFieldKey, RegionResidencyInput } from '../view-models/residency.js'
import { regionResidencyView } from '../view-models/residency.js'
import { t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 三项字段的标题文案键。 */
const FIELD_TITLE: Record<RegionResidencyFieldKey, CopyKey> = {
  'residency.region': 'panel.residency.region',
  'residency.release': 'panel.residency.release',
  'residency.crossRegion': 'panel.residency.crossRegion',
}

/** 字段取值：跨区消费的两个已知状态翻译成文案，其余非空值原样显示；缺省为「未知」。 */
const valueText = (key: RegionResidencyFieldKey, value: string | null, locale: Locale): string => {
  if (value === null) return t('panel.residency.unknown', locale)
  if (key === 'residency.crossRegion') {
    if (value === 'ALLOWED') return t('panel.residency.allowed', locale)
    if (value === 'DENIED') return t('panel.residency.denied', locale)
  }
  return value
}

/** 区域驻留卡片：只读；插件发布端点缺省时发布驻留保持「未知」。 */
export function RegionResidencyCard({ api, pluginId }: { api: WorkbenchApi; pluginId?: string }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ input: RegionResidencyInput } | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    setError('')
    setLoaded(null)
    void (async () => {
      try {
        const [region, release] = await Promise.all([
          api.regionResidency(),
          pluginId === undefined ? Promise.resolve(null) : api.knowledgeReleases(pluginId),
        ])
        if (!live) return
        setLoaded({
          input: {
            region: region?.region,
            releaseResidency: release?.residency ?? release?.region,
            crossRegionConsumption: region?.crossRegionConsumption,
          },
        })
      } catch (reason) {
        if (live) setError(reason instanceof Error ? reason.message : String(reason))
      }
    })()
    return () => { live = false }
  }, [api, pluginId])

  const view = regionResidencyView(loaded?.input ?? null)
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-residency" data-testid="region-residency">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-residency">{t('panel.residency.title', locale)}</h2>
        {loaded === null && !error ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.residency.error', locale).replace('{message}', error)}</p>
        : (
          <dl className="ec-wb-facts">
            {view.map((field) => (
              <Fragment key={field.key}>
                <dt>{t(FIELD_TITLE[field.key], locale)}</dt>
                <dd>{valueText(field.key, field.value, locale)}</dd>
              </Fragment>
            ))}
          </dl>
        )}
    </section>
  )
}
