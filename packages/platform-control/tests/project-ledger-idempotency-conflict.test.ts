/** 幂等冲突（CTL-IDEM-02/03）：学习个案开案与项目经验账本立账在「同键同体」时返回原引用，
 *  「同键异体」时报 IDEMPOTENCY_KEY_CONFLICT（409），不静默沿用首案。全部合成夹具、临时目录 sqlite。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';

const withStore = (fn: (store: PlatformStore) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ledger-idem-'));
  const store = new PlatformStore(join(dir, 'control.sqlite'));
  try {
    fn(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
};

const expectCode = (code: string, fn: () => unknown): void => {
  try {
    fn();
    assert.fail(`expected PlatformError ${code}`);
  } catch (error) {
    assert.ok(error instanceof PlatformError, `expected PlatformError, got ${error}`);
    assert.equal((error as PlatformError).code, code);
  }
};

const episodeDraft = (overrides: Record<string, unknown> = {}) => ({
  episodeId: 'ep-a',
  sourceEventId: 'evt-1',
  contributor: 'platform-control',
  projectionVersion: 'l01-case/1',
  runId: 'run-a',
  pluginId: 'kn-p',
  budget: { max: 5, used: 0 },
  at: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const entry = (entryId: string, fingerprint: string) => ({
  entryId,
  kind: 'METHOD_APPLIED' as const,
  situationFingerprint: fingerprint,
  evidenceRefs: [{ source: 'syn', digest: 'e'.repeat(64) }],
  outcome: 'APPLIED' as const,
});

const ledgerDraft = (overrides: Record<string, unknown> = {}) => ({
  ledgerId: 'led-a',
  projectId: 'SYN-A',
  runId: 'run-led',
  inputRevision: 'rev-1',
  entries: [entry('en-a', 'a'.repeat(64))],
  createdBy: 'probe',
  at: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

test('学习个案：同键同体第二次返回原引用，不新建', () => withStore((store) => {
  const first = store.learningEpisodeOpenIdempotent(episodeDraft());
  assert.equal(first.created, true);
  const second = store.learningEpisodeOpenIdempotent(episodeDraft());
  assert.equal(second.created, false);
  assert.equal(second.record.episodeId, first.record.episodeId);
  assert.equal(second.record.createdAt, first.record.createdAt);
}));

test('学习个案：同键异体（runId/预算不同）报 IDEMPOTENCY_KEY_CONFLICT，且不建第二行', () => withStore((store) => {
  store.learningEpisodeOpenIdempotent(episodeDraft());
  expectCode('IDEMPOTENCY_KEY_CONFLICT', () => store.learningEpisodeOpenIdempotent(
    episodeDraft({ episodeId: 'ep-b', runId: 'run-b', budget: { max: 9, used: 0 } }),
  ));
  // 原案仍在，未新增行。
  const existing = store.learningEpisodeByEvent('evt-1', 'platform-control', 'l01-case/1');
  assert.equal(existing?.episodeId, 'ep-a');
  assert.equal(existing?.runId, 'run-a');
}));

test('学习个案：不同键正常新建', () => withStore((store) => {
  const first = store.learningEpisodeOpenIdempotent(episodeDraft());
  const other = store.learningEpisodeOpenIdempotent(episodeDraft({
    episodeId: 'ep-other', sourceEventId: 'evt-2', runId: 'run-2',
  }));
  assert.equal(first.created, true);
  assert.equal(other.created, true);
  assert.notEqual(other.record.episodeId, first.record.episodeId);
}));

test('项目经验账本：同键同体第二次返回原引用，不新建', () => withStore((store) => {
  const first = store.projectLedgerOpenIdempotent(ledgerDraft());
  assert.equal(first.created, true);
  const second = store.projectLedgerOpenIdempotent(ledgerDraft());
  assert.equal(second.created, false);
  assert.equal(second.record.ledgerId, first.record.ledgerId);
}));

test('项目经验账本：同键异体（projectId/entries 不同）报 IDEMPOTENCY_KEY_CONFLICT，且不建第二行', () => withStore((store) => {
  store.projectLedgerOpenIdempotent(ledgerDraft());
  expectCode('IDEMPOTENCY_KEY_CONFLICT', () => store.projectLedgerOpenIdempotent(ledgerDraft({
    ledgerId: 'led-b', projectId: 'SYN-B', entries: [entry('en-b', 'b'.repeat(64))],
  })));
  const existing = store.projectLedgerByRunRevision('run-led', 'rev-1');
  assert.equal(existing?.ledgerId, 'led-a');
  assert.equal(existing?.projectId, 'SYN-A');
}));

test('项目经验账本：不同键正常新建', () => withStore((store) => {
  const first = store.projectLedgerOpenIdempotent(ledgerDraft());
  const other = store.projectLedgerOpenIdempotent(ledgerDraft({
    ledgerId: 'led-other', runId: 'run-led-2', inputRevision: 'rev-2',
  }));
  assert.equal(first.created, true);
  assert.equal(other.created, true);
  assert.notEqual(other.record.ledgerId, first.record.ledgerId);
}));
