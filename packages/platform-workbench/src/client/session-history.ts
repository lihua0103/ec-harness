/** 历史会话页的行模型与派生规则（纯函数，供单测）。
 *
 *  宿主会话目录（`ctx.sessions.list`）在每次会话活动时都会重新投影整份快照对象：`ids` 与
 *  `byId` 都是全新引用。页面若在每次渲染里重建行、重排、重排整表，滚动就跟着实时会话活动抖动
 *  ——看起来像"列表滚动卡顿"，实际是 O(n log n) 的排序 + 整表 React 重渲染重复发生。
 *
 *  这里把两件事拆成纯函数：行身份（`reconcileHistoryRows`）与筛选排序（`filterHistoryRows`）。
 *  字段未变的行复用上一份对象引用，配合 `memo` 的行组件，滚动期间的重渲染才能真正降为 0。
 */

/** 一行可继续的会话（子代理会话与空白会话不是对话，不在此列）。 */
export interface SessionHistoryRow {
  sessionId: string
  title: string
  cwd?: string
  running: boolean
  updatedAt: number
}

/** 宿主会话目录摘要里本页实际读取的字段（结构性类型，不依赖上游具体类型）。 */
export interface SessionHistorySummaryLike {
  id: string
  displayTitle: string
  cwd?: string
  running: boolean
  updatedAt: number
  origin?: string
  blank?: boolean
}

/** 宿主会话目录快照里本页实际读取的字段。 */
export interface SessionHistorySnapshotLike {
  ids: readonly string[]
  byId: Readonly<Record<string, SessionHistorySummaryLike | undefined>>
}

export type SessionHistoryStatus = 'all' | 'running' | 'idle'
export type SessionHistorySort = 'recent' | 'title'

function sameRow(left: SessionHistoryRow, right: SessionHistoryRow): boolean {
  return left.sessionId === right.sessionId
    && left.title === right.title
    && left.cwd === right.cwd
    && left.running === right.running
    && left.updatedAt === right.updatedAt
}

/**
 * 把一份会话目录快照投影成行，并复用上一份里字段完全相同的行对象。
 * @param previous - 上一次投影（按 sessionId 索引）；首次渲染传空 Map。
 * @param snapshot - 当前快照。
 * @returns 顺序与快照 `ids` 一致的行；未变的行与 `previous` 中是同一个对象。
 */
export function reconcileHistoryRows(
  previous: ReadonlyMap<string, SessionHistoryRow>,
  snapshot: SessionHistorySnapshotLike,
): SessionHistoryRow[] {
  const next: SessionHistoryRow[] = []
  for (const sessionId of snapshot.ids) {
    const summary = snapshot.byId[sessionId]
    // 子代理会话与空白会话不是可继续的对话；缺失的摘要同样跳过（不能画一行空会话）。
    if (summary === undefined || summary.origin === 'subagent' || summary.blank) continue
    const candidate: SessionHistoryRow = {
      sessionId: summary.id,
      title: summary.displayTitle,
      ...(summary.cwd !== undefined ? { cwd: summary.cwd } : {}),
      running: summary.running,
      updatedAt: summary.updatedAt,
    }
    const kept = previous.get(summary.id)
    next.push(kept !== undefined && sameRow(kept, candidate) ? kept : candidate)
  }
  return next
}

/**
 * 按状态、关键字筛选并排序。输入不被修改（`filter` 已产生新数组后才排序）。
 * @param rows - 已投影的行。
 * @param options - 关键字、状态筛选与排序方式。
 * @returns 展示顺序的行。
 */
export function filterHistoryRows(
  rows: readonly SessionHistoryRow[],
  options: { query: string; status: SessionHistoryStatus; sort: SessionHistorySort },
): SessionHistoryRow[] {
  const needle = options.query.trim().toLocaleLowerCase()
  const matched = rows.filter((row) => {
    if (options.status !== 'all' && (options.status === 'running' ? !row.running : row.running)) return false
    if (needle.length === 0) return true
    return row.title.toLocaleLowerCase().includes(needle)
      || (row.cwd ?? '').toLocaleLowerCase().includes(needle)
  })
  return matched.sort(options.sort === 'title'
    ? (left, right) => left.title.localeCompare(right.title)
    : (left, right) => right.updatedAt - left.updatedAt)
}
