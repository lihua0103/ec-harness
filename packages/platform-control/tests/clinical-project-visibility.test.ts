import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TrackRecordLedger } from '../src/autonomy/track-record-ledger.js';
import { createAuditWiring } from '../src/wiring/audit-wiring.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { PlatformControlService } from '../src/service.js';

const roleId = 'clinical.dm-programmer';
const scenarioId = 'dvp.produce';
const fact = { roleId, scenarioId, kind: 'COMPLETED', source: 'CONTROL_PLANE' } as const;
const scope = { orgId: 'org-01', region: 'CN' };

test('同岗同场景的项目战绩在计数、纠正和凭证摘要之前隔离，缺来源样本不进入受管视图', async t => {
  const root = await mkdtemp(join(tmpdir(), 'project-tracks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledger = new TrackRecordLedger(join(root, 'ledger.json'));
  ledger.record(fact, 'completed:r1', scope);
  const assessed: string[] = [];
  const check = () => ledger.viewOf(roleId, scenarioId, scope, id => {
    assessed.push(id);
    return { corrected: id === 'r2', receipt: 'review-' + id };
  }, id => id === 'r1');
  const first = check();
  ledger.record(fact, 'completed:r2', scope);
  ledger.record(fact, undefined, scope);
  ledger.record({ ...fact, kind: 'CORRECTED', source: 'HUMAN_CORRECTION' }, undefined, scope);
  const second = check();
  assert.deepEqual(second, first);
  assert.equal(second?.sampleCount, 1);
  assert.equal(second?.record.completed, 1);
  assert.equal(second?.record.corrected, 0);
  assert.equal(second?.verifiedCompletions, 1);
  assert.deepEqual(assessed, ['r1', 'r1']);
  assert.equal(ledger.viewOf(roleId, scenarioId, scope, undefined, () => false), null);
});

test('项目战绩以 Work 归属为准，内容冲突、来源缺失或成员撤销不展示，局部样本不能放宽租户策略', async t => {
  const root = await mkdtemp(join(tmpdir(), 'project-quality-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledger = new TrackRecordLedger(join(root, 'ledger.json'));
  ledger.record(fact, 'completed:r1');
  ledger.record(fact, 'completed:r2');
  ledger.record(fact, 'completed:r3');
  ledger.record(fact, 'completed:missing');
  let projects = ['p1'];
  const service = Object.assign(Object.create(PlatformControlService.prototype), {
    trackRecords: ledger,
    policy: { authorize() {}, visibleProjects: () => projects },
    projects: { list: () => [{ projectId: 'p1' }, { projectId: 'p2' }] },
    store: {
      runGet: (id: string) => id === 'missing' ? undefined : { workId: id, workspace: { projectId: id === 'r2' ? 'p2' : 'p1' } },
      workGet: (id: string) => ({ projectId: id === 'r1' ? 'p1' : 'p2' }),
    },
    trackQuality: (id: string) => ({ corrected: false, receipt: 'review-' + id }),
  });
  assert.equal(service.trackRecord(roleId, scenarioId, {})?.record.completed, 1);
  assert.throws(() => service.trustedTrackView(roleId, scenarioId, {}, projects, true),
    { code: 'PLATFORM_PROJECT_ACCESS_DENIED' });
  projects = ['p1', 'p2'];
  assert.equal(service.trackRecord(roleId, scenarioId, {})?.record.completed, 2);
  projects = [];
  assert.equal(service.trackRecord(roleId, scenarioId, {}), null);
});

test('审计接线只在单次请求内绑定项目，过滤和总数保持一致，项目岗位不能取得全域审计结论', async () => {
  const wiring = createAuditWiring({
    db: {} as PgConnection, authorize() {}, now: () => '2026-12-16T00:00:00Z',
    projectReader: principal => query => {
      assert.deepEqual(query, { action: 'DECIDED', target: 'r1', limit: 10, offset: 0 });
      return { items: [], total: principal.actorId === 'user:alice' ? 30 : 0 };
    },
  });
  const call = (actorId: string, segments: string[]) => wiring.handle('GET', ['api', 'audit', ...segments],
    new URLSearchParams('target=r1&action=DECIDED&limit=10'), { ...scope, kind: 'operator', role: 'qa', actorId });
  const results = await Promise.all(['user:alice', 'user:bob', 'user:alice'].map(actor => call(actor, [])));
  assert.deepEqual(results.map(row => (row?.body as { total: number }).total), [30, 0, 30]);
  for (const route of ['integrity', 'autonomy', 'completeness']) {
    await assert.rejects(call('user:bob', [route]), { code: 'PLATFORM_PROJECT_ACCESS_DENIED' });
  }
  assert.equal(await call('user:bob', ['unmounted']), null);
});
