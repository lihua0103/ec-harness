import test from 'node:test'
import assert from 'node:assert/strict'
import { readEventHistory } from '../src/client/run-event-history.js'
import type { RunEventItem, WorkbenchApi } from '../src/api.js'

const rows = (n: number): RunEventItem[] => Array.from({ length: n }, (_, i) => ({
  sequence: n - i, revision: n - i, event: { type: 'synthetic' }, actor: 'test', createdAt: '2026-01-01T00:00:00Z',
}))
const signal = () => new AbortController().signal
const apiFor = (items: RunEventItem[], known = true): Pick<WorkbenchApi, 'runEvents'> => ({
  async runEvents(_run, { offset, limit }) { return { total: known ? items.length : NaN, items: items.slice(offset, offset + limit) } },
})
for (const n of [0, 50, 127]) test(`history ${n}: count and completeness are honest`, async () => {
  const api = apiFor(rows(n))
  const first = await readEventHistory(api, 'synthetic', 50, signal())
  assert.equal(first.items.length, Math.min(50, n))
  assert.equal(first.total, n)
  assert.equal(first.more, n > 50)
  const all = await readEventHistory(api, 'synthetic', 150, signal())
  assert.deepEqual(all.items, rows(n))
  assert.equal(all.more, false)
})
test('unknown totals remain unknown; full pages are not declared complete', async () => {
  const api = apiFor(rows(50), false)
  assert.deepEqual(await readEventHistory(api, 'r', 50, signal()), { items: rows(50), total: null, more: true })
  assert.equal((await readEventHistory(api, 'r', 100, signal())).more, false)
})
test('an append between descending offset pages triggers a fresh prefix, without missing or duplicate rows', async () => {
  let items = rows(120)
  let appended = false
  const offsets: number[] = []
  const api: Pick<WorkbenchApi, 'runEvents'> = { async runEvents(_run, page) {
    offsets.push(page.offset)
    if (page.offset === 50 && !appended) { items = rows(121); appended = true }
    return { total: items.length, items: items.slice(page.offset, page.offset + page.limit) }
  } }
  const result = await readEventHistory(api, 'r', 150, signal())
  assert.deepEqual(result.items, rows(121))
  assert.equal(result.more, false)
  assert.ok(offsets.filter((v) => v === 0).length >= 4)
})
test('continuous appends fail in bounded attempts rather than claiming completeness', async () => {
  let n = 100
  let calls = 0
  const api: Pick<WorkbenchApi, 'runEvents'> = { async runEvents(_r, page) {
    calls += 1
    const items = rows(++n)
    return { total: n, items: items.slice(page.offset, page.offset + page.limit) }
  } }
  await assert.rejects(readEventHistory(api, 'r', 50, signal()), /CHANGED_DURING_READ/)
  assert.equal(calls, 6)
})
test('duplicate rows in a stable-looking prefix cannot establish completeness', async () => {
  const api = apiFor([rows(1)[0]!, rows(1)[0]!])
  await assert.rejects(readEventHistory(api, 'r', 50, signal()), /CHANGED_DURING_READ/)
})
test('page failures are surfaced for explicit retry', async () => {
  const api: Pick<WorkbenchApi, 'runEvents'> = { async runEvents() { throw new Error('offline') } }
  await assert.rejects(readEventHistory(api, 'r', 50, signal()), /offline/)
})
test('an aborted old run cannot publish even when transport ignores abort', async () => {
  const controller = new AbortController()
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  const old: Pick<WorkbenchApi, 'runEvents'> = { async runEvents() { await wait; return { total: 1, items: rows(1) } } }
  const pending = readEventHistory(old, 'old', 50, controller.signal)
  controller.abort()
  const next = await readEventHistory(apiFor(rows(2)), 'new', 50, signal())
  release()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(next.items, rows(2))
})
