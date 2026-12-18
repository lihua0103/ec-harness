import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformControlService } from '../src/service.js';

const principal = { kind: 'operator' as const, actorId: 'qa', orgId: 'org1', region: 'eu' };
const at = '2026-12-17T00:00:00.000Z';
const options = { plugins: ['demo'] };
type Cursor = { releaseId: string; createdAt: string };

// 纯编排用例。真实 PG 的租户、重启和撤回事务边界另见 consistency 与 recall-requests-rls。
function fixture(mode: 'normal' | 'stalled' | 'interrupted' | 'foreign') {
  const watermarks = new Set<string>();
  const page = Array.from({ length: 301 }, (_, index) => ({
    orgId: mode === 'foreign' ? 'org2' : principal.orgId, region: principal.region,
    releaseId: `r${String(index).padStart(4, '0')}`, createdAt: at, state: 'WITHDRAWN', pluginId: 'demo',
  }));
  let interrupted = false;
  const service = Object.assign(Object.create(PlatformControlService.prototype) as object, {
    store: {
      db: { prepare: () => ({ all: () => [], get: () => ({ n: 0 }) }) },
      transaction: (fn: () => unknown) => fn(),
      releaseWithdrawalGet: (_org: string, _region: string, id: string) => watermarks.has(id) ? {} : undefined,
      releaseWithdrawalUpsert: (_org: string, _region: string, id: string) => watermarks.add(id),
    },
    auditWithRedaction() {},
    knowledgeAccess: {
      async releasesList(_caller: unknown, { limit, after }: { limit: number; after?: Cursor }) {
        if (after) assert.equal(after.createdAt, at);
        if (mode === 'interrupted' && after && !interrupted) {
          interrupted = true;
          throw new Error('INTERRUPTED');
        }
        return page.filter(row => mode === 'stalled' || !after || row.releaseId > after.releaseId).slice(0, limit);
      },
    },
  }) as unknown as PlatformControlService;
  return { service, watermarks };
}

test('F03 301 个同时间撤回跨四页，重放不重复补记', async () => {
  const { service, watermarks } = fixture('normal');
  assert.deepEqual(await service.reconcileReleaseWithdrawals(principal, options), { reconciled: 0, backfilled: 301, pending: 0 });
  assert.equal(watermarks.size, 301);
  assert.equal((await service.reconcileReleaseWithdrawals(principal, options)).backfilled, 0);
});
test('F03 翻页中断可幂等恢复，旧服务重复首页时明确失败', async () => {
  const { service, watermarks } = fixture('interrupted');
  await assert.rejects(service.reconcileReleaseWithdrawals(principal, options), /INTERRUPTED/);
  assert.equal(watermarks.size, 100);
  assert.equal((await service.reconcileReleaseWithdrawals(principal, options)).backfilled, 201);
  assert.equal(watermarks.size, 301);
  await assert.rejects(fixture('stalled').service.reconcileReleaseWithdrawals(principal, options), /RELEASE_CURSOR_STALLED/);
});
test('F03 混入其他机构撤回时不写入本地水位', async () => {
  const { service, watermarks } = fixture('foreign');
  await assert.rejects(service.reconcileReleaseWithdrawals(principal, options), /RELEASE_RECONCILIATION_SCOPE_INVALID/);
  assert.equal(watermarks.size, 0);
});
