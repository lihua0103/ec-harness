import React, { useEffect, useRef, useState } from 'react'
import { errorText, type WorkbenchApi } from '../api.js'
import { readEventHistory, type EventHistory } from './run-event-history.js'
import { formatDateTime, t, usePreferences } from './i18n.js'

export function RunEvents(props: { api: WorkbenchApi; runId: string; token: number }) {
  // A new run must never paint rows, errors or counts belonging to the old run.
  return <RunEventPage key={props.runId} {...props} />
}

function RunEventPage({ api, runId, token }: { api: WorkbenchApi; runId: string; token: number }) {
  const preferences = usePreferences()
  const [history, setHistory] = useState<EventHistory>({ items: [], total: null, more: true })
  const [count, setCount] = useState(50)
  const [retry, setRetry] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const busy = useRef(true)
  useEffect(() => {
    const controller = new AbortController()
    busy.current = true
    setLoading(true)
    setError('')
    void readEventHistory(api, runId, count, controller.signal).then((next) => {
      if (!controller.signal.aborted) setHistory(next)
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(errorText(reason))
    }).finally(() => {
      if (!controller.signal.aborted) { busy.current = false; setLoading(false) }
    })
    return () => controller.abort()
  }, [api, runId, token, count, retry])
  const act = (more: boolean) => {
    if (busy.current) return
    busy.current = true
    setLoading(true)
    if (more) setCount((value) => value + 50)
    else setRetry((value) => value + 1)
  }
  return <section className="ec-wb-card ec-wb-run-events" aria-label={t('events.title')}>
    <div className="ec-wb-card-head"><h3>{t('events.title')}</h3><span className="ec-wb-badge">{history.items.length} / {history.total ?? '?'}</span></div>
    <p className="ec-wb-muted">{t('events.description')}</p>
    <p role="status">{loading ? t('home.loading') : error ? t('events.incomplete') : history.more ? t('events.partial') : t('events.complete')}</p>
    {error && <p role="alert">{t('brief.eventsError')}: {error}</p>}
    {!loading && !error && history.items.length === 0 && <p>{t('brief.noEvents')}</p>}
    {history.items.map((item) => <div className="ec-wb-row" key={item.sequence}>
      <span className="ec-wb-row-main"><strong>{item.event.type}</strong>
        <small>{formatDateTime(item.createdAt, preferences, '—')} · {item.actor}{typeof item.event.reason === 'string' ? ` · ${item.event.reason}` : ''}</small>
      </span><span className="ec-wb-badge">#{item.sequence}</span>
    </div>)}
    {error ? <button disabled={loading} onClick={() => act(false)}>{t('action.retry')}</button>
      : history.more && <button disabled={loading} onClick={() => act(true)}>{t('home.more')}</button>}
  </section>
}
