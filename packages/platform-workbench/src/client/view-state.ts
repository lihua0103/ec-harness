/** Refresh survival of the workbench's own view coordinate (2026-11-17).
 *
 *  The native WebUI keeps you in your conversation across F5 because its main-view election is
 *  durable. This page's view was component state only, so a reload threw the employee back to the
 *  works list — an open chat "flashed away". The view coordinate is therefore mirrored to
 *  sessionStorage — per browser tab, ids and one display title only, never business content — and
 *  re-applied at boot. A coordinate that no longer resolves (work deleted, session gone) falls
 *  back to the works page instead of erroring.
 */

/** One persisted view coordinate. Absent fields stay absent; extra unknown fields are dropped. */
export interface PersistedView {
  /** Keyed page shown when no deeper view is open. */
  page?: string
  /** Work whose detail page was open. */
  detailWorkId?: string
  /** Work whose session console was open. */
  sessionWorkId?: string
  /** Session opened straight from 历史会话, with its display title (no server round trip needed). */
  historySessionId?: string
  historySessionTitle?: string
  /** Run the console or detail page had focused. */
  focusRunId?: string
}

/** The workbench's keyed pages. Defined here (the view-coordinate module) so the sidebar and
 *  the route store can share it without importing the page component. */
export type WorkbenchView = 'works' | 'sessions' | 'projects' | 'apps' | 'pending' | 'coverage' | 'training' | 'decisions' | 'audit' | 'facts' | 'spot-checks' | 'settings'

/** CR-01（2026-12-22）：从恢复坐标推导首帧页面——键控页坐标（无 session/detail/history）直接
 *  返回该页，避免先用 'works' 渲染让 mirror 抢在 setPage 之前写 #/works/清坐标；带异步目标
 *  或非法页名一律回落 'works'。纯函数，便于单测。 */
export function initialPageFromView(view: PersistedView | null | undefined): WorkbenchView {
  if (!view || view.sessionWorkId || view.detailWorkId || view.historySessionId) return 'works'
  if (view.page && (LINKABLE_PAGES as readonly string[]).includes(view.page)) return view.page as WorkbenchView
  return 'works'
}

const VIEW_KEY = 'ec-wb-view'

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== ''

const pick = (source: Record<string, unknown>, key: string): string | undefined =>
  isNonEmptyString(source[key]) ? source[key] : undefined

/** Read the coordinate back; malformed or empty storage reads as "nothing saved". */
export function readPersistedView(): PersistedView | null {
  try {
    const raw = globalThis.sessionStorage?.getItem(VIEW_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const source = parsed as Record<string, unknown>
    const view: PersistedView = {}
    const fields = ['page', 'detailWorkId', 'sessionWorkId', 'historySessionId', 'historySessionTitle', 'focusRunId'] as const
    for (const field of fields) {
      const value = pick(source, field)
      if (value !== undefined) (view as Record<string, string>)[field] = value
    }
    return Object.keys(view).length > 0 ? view : null
  } catch {
    return null
  }
}

/** Mirror the coordinate; a storage-restricted shell keeps the in-memory view only. */
export function writePersistedView(view: PersistedView): void {
  try {
    globalThis.sessionStorage?.setItem(VIEW_KEY, JSON.stringify(view))
  } catch {
    // Nothing durable is written where storage is unavailable.
  }
}

/** Forget the coordinate — used when it no longer resolves or the employee is back at the root. */
export function clearPersistedView(): void {
  try {
    globalThis.sessionStorage?.removeItem(VIEW_KEY)
  } catch {
    // Nothing to clean up where storage is unavailable.
  }
}

/** Closed set of keyed pages a deep link may name; an unknown page is refused, not coerced. */
const LINKABLE_PAGES = ['works', 'sessions', 'projects', 'apps', 'pending', 'coverage', 'training', 'decisions', 'audit', 'facts', 'spot-checks', 'settings'] as const

/**
 * Encode a view coordinate as a shareable URL hash. Ids only — a deep link is a navigation
 * coordinate, never an authorization: opening it still resolves through the platform's own checks.
 * Format: `#/work/<id>[?run=<id>]`, `#/detail/<id>[?run=<id>]`, `#/session/<id>`, `#/<page>`.
 */
export function viewToHash(view: PersistedView): string {
  const run = view.focusRunId ? `?run=${encodeURIComponent(view.focusRunId)}` : ''
  if (view.sessionWorkId) return `#/work/${encodeURIComponent(view.sessionWorkId)}${run}`
  if (view.detailWorkId) return `#/detail/${encodeURIComponent(view.detailWorkId)}${run}`
  if (view.historySessionId) return `#/session/${encodeURIComponent(view.historySessionId)}`
  if (view.page && view.page !== 'works' && (LINKABLE_PAGES as readonly string[]).includes(view.page)) return `#/${view.page}`
  return '#/works'
}

/** Decode one hash segment; a malformed escape (e.g. `%E0%A4%A`) reads as invalid, not a crash.
 *  W-05：decodeURIComponent 抛 URIError 会发生在渲染期，必须逐段兜底而不是炸整页。 */
function safeDecodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment)
  } catch {
    return null
  }
}

/** Decode a URL hash back to a coordinate; a malformed or unknown link reads as "no deep link". */
export function hashToView(hash: string): PersistedView | null {
  if (typeof hash !== 'string' || !hash.startsWith('#/')) return null
  const [path, query] = hash.slice(2).split('?')
  const segments = (path ?? '').split('/').filter((segment) => segment.length > 0)
  const [kind, id] = segments
  const view: PersistedView = {}
  const run = query ? new URLSearchParams(query).get('run') : null
  if (run) view.focusRunId = run
  const decodedId = id === undefined ? null : safeDecodeSegment(id)
  if (id !== undefined && decodedId === null) return null
  if (kind === 'work' && id) view.sessionWorkId = decodedId!
  else if (kind === 'detail' && id) view.detailWorkId = decodedId!
  else if (kind === 'session' && id) view.historySessionId = decodedId!
  else if (kind && (LINKABLE_PAGES as readonly string[]).includes(kind)) view.page = kind
  else return null
  return Object.keys(view).length > 0 ? view : null
}

/** The primary coordinate without the focused run — used to decide push vs replace history. */
export function viewKey(view: PersistedView): string {
  return viewToHash({ ...view, focusRunId: undefined })
}

/**
 * The canonical coordinate of one open target — the same shape the mirror persists. A restore that
 * fails transiently keeps THIS coordinate (the target it was restoring), so the URL and
 * sessionStorage name the same target and a refresh retries exactly that target.
 */
export function coordinateFor(input: {
  sessionWorkId?: string
  detailWorkId?: string
  historySessionId?: string
  historySessionTitle?: string
  focusRunId?: string
}): PersistedView {
  const view: PersistedView = { page: 'works' }
  if (input.sessionWorkId) view.sessionWorkId = input.sessionWorkId
  else if (input.detailWorkId) view.detailWorkId = input.detailWorkId
  else if (input.historySessionId) {
    view.historySessionId = input.historySessionId
    if (input.historySessionTitle) view.historySessionTitle = input.historySessionTitle
  }
  if (input.focusRunId) view.focusRunId = input.focusRunId
  return view
}

/**
 * Whether writing `next` over the current URL is a CANONICALISATION of the same target rather than
 * a new navigation. An archived deep link `#/work/<id>` restores as the read-only `#/detail/<id>`;
 * both name the same Work, so the existing history entry must be REPLACED. Pushing would leave a
 * dead `#/work` entry behind, and Back would bounce into it and canonicalise forward again — an
 * unescapable loop.
 *
 * Only a READ-ONLY target canonicalises: an archived Work has no conversation at all, so the
 * `#/work/<id>` URL never named a view that existed. An ordinary navigation (another Work, another
 * page, or the same kind) is not a canonicalisation and keeps the normal push/replace decision.
 */
export function isCoordinateCanonicalisation(
  currentHash: string,
  next: PersistedView,
  options: { targetIsReadOnly: boolean },
): boolean {
  if (!options.targetIsReadOnly) return false
  const current = hashToView(currentHash)
  if (!current) return false
  const currentWorkId = current.sessionWorkId ?? current.detailWorkId
  const nextWorkId = next.sessionWorkId ?? next.detailWorkId
  if (currentWorkId === undefined || currentWorkId !== nextWorkId) return false
  // Same Work, different kind: the work coordinate canonicalises into the detail coordinate (or
  // back). Same-kind writes are ordinary view changes (focus/replace) and never match here.
  return Boolean(current.sessionWorkId) !== Boolean(next.sessionWorkId)
}

/** Explicit invalidation clears both durable navigation sources, without adding history. */
export function clearInvalidView(): void {
  clearPersistedView()
  try {
    if (globalThis.location) globalThis.history?.replaceState(null, '', `${globalThis.location.pathname}${globalThis.location.search}#/works`)
  } catch { /* Restricted shells still clear storage. */ }
}
