import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clearInvalidView, clearPersistedView, coordinateFor, hashToView, initialPageFromView, isCoordinateCanonicalisation, readPersistedView, viewKey, viewToHash, writePersistedView, type PersistedView } from '../src/client/view-state.js'

/** A minimal sessionStorage stand-in matching the surface view-state.ts touches. */
function stubStorage(): Storage {
  const backing = new Map<string, string>()
  return {
    get length() { return backing.size },
    clear: () => backing.clear(),
    getItem: (key: string) => backing.get(key) ?? null,
    key: () => null,
    removeItem: (key: string) => { backing.delete(key) },
    setItem: (key: string, value: string) => { backing.set(key, value) },
  }
}

const withStorage = (storage: Storage | undefined, run: () => void): void => {
  const previous = globalThis.sessionStorage
  Object.defineProperty(globalThis, 'sessionStorage', { value: storage, configurable: true })
  try { run() } finally {
    Object.defineProperty(globalThis, 'sessionStorage', { value: previous, configurable: true })
  }
}

test('a written coordinate reads back field for field', () => {
  withStorage(stubStorage(), () => {
    const view: PersistedView = {
      page: 'works',
      sessionWorkId: 'work-1',
      focusRunId: 'run-9',
      historySessionId: 'session-3',
      historySessionTitle: '三句概括EMPA-KIDNEY干预与终点',
    }
    writePersistedView(view)
    assert.deepEqual(readPersistedView(), view)
  })
})

test('a partial coordinate keeps absent fields absent', () => {
  withStorage(stubStorage(), () => {
    writePersistedView({ page: 'sessions' })
    assert.deepEqual(readPersistedView(), { page: 'sessions' })
  })
})

test('unknown fields, empty strings and malformed JSON read as nothing saved', () => {
  withStorage(stubStorage(), () => {
    globalThis.sessionStorage.setItem('ec-wb-view', JSON.stringify({ page: 'works', hacker: 'x', focusRunId: '' }))
    assert.deepEqual(readPersistedView(), { page: 'works' })
    globalThis.sessionStorage.setItem('ec-wb-view', '{broken')
    assert.equal(readPersistedView(), null)
    globalThis.sessionStorage.setItem('ec-wb-view', JSON.stringify({ focusRunId: 42 }))
    assert.equal(readPersistedView(), null)
    globalThis.sessionStorage.setItem('ec-wb-view', JSON.stringify({}))
    assert.equal(readPersistedView(), null)
  })
})

test('clear removes the coordinate and missing storage reads as nothing saved', () => {
  withStorage(stubStorage(), () => {
    writePersistedView({ sessionWorkId: 'work-1' })
    clearPersistedView()
    assert.equal(readPersistedView(), null)
  })
})

test('invalid restoration clears storage and replaces the URL without adding history', () => {
  const descriptors = ['location', 'history'].map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  let replaced = '';
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { pathname: '/desk', search: '?tab=1', hash: '#/work/missing' } });
  Object.defineProperty(globalThis, 'history', { configurable: true, value: { replaceState(_a: unknown, _b: string, url: string) { replaced = url } } });
  try {
    withStorage(stubStorage(), () => {
      writePersistedView({ sessionWorkId: 'missing', focusRunId: 'old' });
      clearInvalidView();
      assert.equal(readPersistedView(), null);
      assert.equal(replaced, '/desk?tab=1#/works');
    });
  } finally {
    ['location', 'history'].forEach((key, i) => {
      if (descriptors[i]) Object.defineProperty(globalThis, key, descriptors[i]!);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
});

test('a storage-restricted shell degrades to in-memory only instead of throwing', () => {
  withStorage(undefined, () => {
    assert.equal(readPersistedView(), null)
    assert.doesNotThrow(() => writePersistedView({ page: 'works' }))
    assert.doesNotThrow(() => clearPersistedView())
  })
})

test('deep-link hashes round-trip the view coordinate (ids only, never a grant)', () => {
  assert.deepEqual(hashToView(viewToHash({ sessionWorkId: 'work-1', focusRunId: 'run-9' })), { sessionWorkId: 'work-1', focusRunId: 'run-9' })
  assert.deepEqual(hashToView(viewToHash({ detailWorkId: 'work-2' })), { detailWorkId: 'work-2' })
  assert.deepEqual(hashToView(viewToHash({ historySessionId: 'session-3' })), { historySessionId: 'session-3' })
  assert.deepEqual(hashToView(viewToHash({ page: 'projects' })), { page: 'projects' })
  assert.deepEqual(hashToView(viewToHash({ page: 'works' })), { page: 'works' })
})

test('deep-link hashes encode ids and refuse unknown or malformed links', () => {
  const view: PersistedView = { sessionWorkId: 'work/with space&chars' }
  assert.deepEqual(hashToView(viewToHash(view)), view)
  assert.equal(hashToView(''), null)
  assert.equal(hashToView('#/'), null)
  assert.equal(hashToView('#/unknown-page'), null)
  assert.equal(hashToView('#/work/'), null)
  assert.equal(hashToView('not-a-hash'), null)
})

test('malformed percent-escapes read as no deep link instead of crashing the page (W-05)', () => {
  // `decodeURIComponent('%E0%A4%A')` 抛 URIError；hashToView 必须兜底为 null。
  assert.equal(hashToView('#/work/%E0%A4%A'), null)
  assert.equal(hashToView('#/detail/%E0%A4%A'), null)
  assert.equal(hashToView('#/session/%zz'), null)
  assert.equal(hashToView('#/work/%E0%A4%A?run=run-1'), null)
  assert.deepEqual(hashToView('#/work/w%201'), { sessionWorkId: 'w 1' })
  assert.deepEqual(hashToView('#/detail/w%201?run=r1'), { detailWorkId: 'w 1', focusRunId: 'r1' })
})

test('the primary view key ignores the focused run so focus changes replace history', () => {
  assert.equal(viewKey({ sessionWorkId: 'work-1', focusRunId: 'run-9' }), viewKey({ sessionWorkId: 'work-1' }))
  assert.notEqual(viewKey({ sessionWorkId: 'work-1' }), viewKey({ sessionWorkId: 'work-2' }))
})

test('coordinateFor names exactly one open target, in the same shape the mirror persists', () => {
  // A transient restore keeps this coordinate: the URL and sessionStorage then name the same
  // target, so a refresh retries exactly that target instead of a stale previous view.
  assert.deepEqual(coordinateFor({ sessionWorkId: 'work-1' }), { page: 'works', sessionWorkId: 'work-1' })
  assert.deepEqual(coordinateFor({ sessionWorkId: 'work-1', focusRunId: 'run-9' }), {
    page: 'works', sessionWorkId: 'work-1', focusRunId: 'run-9',
  })
  assert.deepEqual(coordinateFor({ detailWorkId: 'work-2' }), { page: 'works', detailWorkId: 'work-2' })
  assert.deepEqual(coordinateFor({ detailWorkId: 'work-2', focusRunId: 'run-9' }), {
    page: 'works', detailWorkId: 'work-2', focusRunId: 'run-9',
  })
  assert.deepEqual(coordinateFor({ historySessionId: 'session-3', historySessionTitle: '标题' }), {
    page: 'works', historySessionId: 'session-3', historySessionTitle: '标题',
  })
  // Exactly one primary coordinate: the session target wins over a detail target, and a title never
  // rides along with a Work id.
  assert.deepEqual(coordinateFor({ sessionWorkId: 'work-1', detailWorkId: 'work-2', historySessionTitle: 'x' }), {
    page: 'works', sessionWorkId: 'work-1',
  })
  assert.deepEqual(coordinateFor({}), { page: 'works' })
  // The retained coordinate encodes back to the matching deep link.
  assert.equal(viewToHash(coordinateFor({ sessionWorkId: 'work-1', focusRunId: 'run-9' })), '#/work/work-1?run=run-9')
  assert.equal(viewToHash(coordinateFor({ detailWorkId: 'work-2' })), '#/detail/work-2')
  assert.equal(viewToHash(coordinateFor({ historySessionId: 'session-3' })), '#/session/session-3')
  assert.deepEqual(hashToView(viewToHash(coordinateFor({ sessionWorkId: 'w/1' }))), { sessionWorkId: 'w/1' })
})

test('an archived #/work deep link is a canonicalisation of its #/detail coordinate, not a navigation', () => {
  const readonly = { targetIsReadOnly: true }
  const writable = { targetIsReadOnly: false }
  // The archived restore: #/work/<id> becomes #/detail/<id>; the same history entry must be kept.
  assert.equal(isCoordinateCanonicalisation('#/work/w-1', coordinateFor({ detailWorkId: 'w-1' }), readonly), true)
  assert.equal(isCoordinateCanonicalisation('#/work/w-1?run=r-1', coordinateFor({ detailWorkId: 'w-1', focusRunId: 'r-1' }), readonly), true)
  // A writable (active) Work's console → detail is a real navigation: Back must return to the chat.
  assert.equal(isCoordinateCanonicalisation('#/work/w-1', coordinateFor({ detailWorkId: 'w-1' }), writable), false)
  // Another Work, another page, the same kind, or no current coordinate are ordinary navigations.
  assert.equal(isCoordinateCanonicalisation('#/work/w-1', coordinateFor({ detailWorkId: 'w-2' }), readonly), false)
  assert.equal(isCoordinateCanonicalisation('#/works', coordinateFor({ detailWorkId: 'w-1' }), readonly), false)
  assert.equal(isCoordinateCanonicalisation('#/detail/w-1', coordinateFor({ detailWorkId: 'w-1' }), readonly), false)
  assert.equal(isCoordinateCanonicalisation('#/work/w-1', coordinateFor({ sessionWorkId: 'w-1' }), readonly), false)
  assert.equal(isCoordinateCanonicalisation('', coordinateFor({ detailWorkId: 'w-1' }), readonly), false)
  assert.equal(isCoordinateCanonicalisation('#/session/s-1', coordinateFor({ detailWorkId: 'w-1' }), readonly), false)
})

test('CR-01: initialPageFromView restores a keyed page synchronously and keeps async targets on works', () => {
  // 键控页坐标（#/audit 等 F5）首帧就是该页，mirror 不再先写 #/works。
  assert.equal(initialPageFromView({ page: 'audit' }), 'audit')
  assert.equal(initialPageFromView({ page: 'settings' }), 'settings')
  assert.equal(initialPageFromView({ page: 'works' }), 'works')
  // 带异步目标的坐标不预置页面，走 restoring 壳。
  assert.equal(initialPageFromView({ page: 'audit', sessionWorkId: 'w1' }), 'works')
  assert.equal(initialPageFromView({ detailWorkId: 'w1' }), 'works')
  assert.equal(initialPageFromView({ historySessionId: 's1' }), 'works')
  // 非法页名/空坐标回落 works。
  assert.equal(initialPageFromView({ page: 'bogus' }), 'works')
  assert.equal(initialPageFromView(null), 'works')
  assert.equal(initialPageFromView(undefined), 'works')
})
