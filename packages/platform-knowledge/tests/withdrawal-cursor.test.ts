import test from 'node:test';
import assert from 'node:assert/strict';
import { withdrawRelease, releasesList } from '../src/release.ts';
import type { KnowledgeStore } from '../src/store.ts';

const caller = { kind: 'operator' as const, actorId: 'qa', orgId: 'org1', region: 'eu' };
const at = '2026-12-17T00:00:00.000Z';
const entry = { knowledgeId: 'clause', revision: 1 };

for (const count of [50, 51, 200, 201, 401]) {
  test(`KNW-26 同时刻 ${count} 个发布，末页命中且同知识不同修订不计`, () => {
    const records = Array.from({ length: count }, (_, index) => ({
      releaseId: `r${String(index).padStart(4, '0')}`, createdAt: at,
      entries: index === count - 1 ? [entry, entry] : [{ ...entry, revision: 2 }],
    }));
    const indexed: string[][] = [];
    const store = {
      transaction: (fn: () => unknown) => fn(),
      releaseGet: () => ({ ...caller, releaseId: 'withdraw', state: 'CURRENT', pluginId: 'demo', entries: [entry] }),
      releaseWithdraw() {},
      releasesList: (_scope: unknown, _plugin: string, opts: { limit?: number; after?: { releaseId: string; createdAt: string } }) => {
        if (opts.after) assert.equal(opts.after.createdAt, at);
        return records.filter(row => !opts.after || row.releaseId > opts.after.releaseId).slice(0, opts.limit ?? 50);
      },
      get: () => entry, event() {},
      impactIndexInsert: (row: { affectedReleaseIds: string[] }) => indexed.push(row.affectedReleaseIds),
      revalidationInsert: (record: unknown) => ({ record, duplicate: false }),
    } as unknown as KnowledgeStore;
    const out = withdrawRelease(store, caller, 'withdraw', 'synthetic');
    assert.deepEqual(out.affectedReleases, [records.at(-1)!.releaseId]);
    assert.deepEqual(indexed, [out.affectedReleases]);
  });
}

test('发布清单拒绝空游标，不能静默重扫首页', () => {
  assert.throws(() => releasesList({} as KnowledgeStore, caller, {
    pluginId: 'demo', state: 'WITHDRAWN', after: { releaseId: '', createdAt: at },
  }), /RELEASE_CURSOR_INVALID/);
});
