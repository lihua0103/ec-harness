import type { RunEventItem, WorkbenchApi } from '../api.js'

export interface EventHistory {
  items: RunEventItem[]
  total: number | null
  more: boolean
}

/** Offset pages are newest-first and append-only, not snapshots. Re-read the
 * requested prefix and verify its head/total before publishing it. A moving head
 * retries at most three times; old visible evidence survives a failed refresh.
 * Offsets count received rows, never the deduplicated display count. */
export async function readEventHistory(
  api: Pick<WorkbenchApi, 'runEvents'>, runId: string, count: number, signal: AbortSignal,
): Promise<EventHistory> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let offset = 0
    let total: number | null = null
    let head: number | undefined
    let ended = false
    const rows = new Map<number, RunEventItem>()
    while (offset < count) {
      signal.throwIfAborted()
      const page = await api.runEvents(runId, { offset, limit: Math.min(50, count - offset) }, signal)
      signal.throwIfAborted()
      const knownTotal = Number.isSafeInteger(page.total) && page.total >= 0 ? page.total : null
      if (offset === 0) { head = page.items[0]?.sequence; total = knownTotal }
      for (const row of page.items) rows.set(row.sequence, row)
      offset += page.items.length
      if (page.items.length === 0 || (knownTotal !== null && offset >= knownTotal)) { ended = true; break }
    }
    const check = await api.runEvents(runId, { offset: 0, limit: 1 }, signal)
    signal.throwIfAborted()
    const checkTotal = Number.isSafeInteger(check.total) && check.total >= 0 ? check.total : null
    if (head !== check.items[0]?.sequence || total !== checkTotal) continue
    const items = [...rows.values()].sort((a, b) => b.sequence - a.sequence)
    // Duplicates in a supposedly stable prefix cannot prove completeness.
    if (items.length !== offset) continue
    return { items, total, more: total !== null ? items.length < total : !ended }
  }
  throw new Error('RUN_EVENTS_CHANGED_DURING_READ')
}
