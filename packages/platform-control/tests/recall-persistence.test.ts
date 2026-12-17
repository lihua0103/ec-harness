/** W4 召回持久化用例：真实 PG 库配真实 PlatformStore（recall_requests 走权威 DDL）。
 *  覆盖四条验收：①越权包跳过且 excluded=1（接线层逐包按 principal 过滤，不暴露包 id）；
 *  ②同键幂等（DUPLICATE）与同键异影响结论拒绝（CONFLICT）；③重启后新实例（同持久路径命中
 *  同一库）仍能领取并消费到 DONE；④attempts 超 3 落 DEAD，且 DEAD 不再进待派。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeliveryPackageRecord, DeliveryPackageState } from '../src/store.js';
import { PlatformStore } from '../src/store.js';
import { createRecallWiring } from '../src/wiring/recall-wiring.js';
import type { RecallRequestRecord } from '../src/pg/store/recall-requests.js';
import { PlatformControlService } from '../src/service.js';
import type { Principal } from '../src/policy.js';

const AT = '2026-12-16T00:00:00.000Z';

/** 一条合成交付包：只给接线层需要的列，其余按最小合法值补齐（与 recall-wiring 同口径）。 */
const packageOf = (packageId: string, references?: Record<string, string>): DeliveryPackageRecord => ({
  packageId,
  workId: `work-${packageId}`,
  runId: `run-${packageId}`,
  appId: 'app.clinical',
  state: 'DELIVERED' as DeliveryPackageState,
  manifest: {
    runId: `run-${packageId}`,
    appId: 'app.clinical',
    appVersion: '1.2.0',
    artifacts: [],
    review: null,
    ...(references !== undefined ? { references } : {}),
  },
  packageDigest: `sha256:${packageId}`,
  recipients: [`team-${packageId}`],
  sealedBy: 'qc-lead',
  revision: 1,
  createdAt: AT,
  updatedAt: AT,
});

test('越权包跳过且 excluded=1：逐包过滤不抛、不暴露被过滤包的 id', () => {
  const packages = [
    packageOf('pkg-visible', { programRef: 'prog-1' }),
    packageOf('pkg-hidden', { programRef: 'prog-1' }),
    packageOf('pkg-other', { programRef: 'prog-2' }),
  ];
  const wiring = createRecallWiring({
    packagesByStates: (states, offset = 0, limit = 200) =>
      packages.filter((record) => states.includes(record.state)).slice(offset, offset + limit),
  });
  const result = wiring.recallImpact({ programRef: 'prog-1' }, {
    authorizePackage: (record) => record.packageId !== 'pkg-hidden',
  });

  assert.deepEqual(result.impacted.map((entry) => entry.deliveryId), ['pkg-visible']);
  assert.equal(result.excluded, 1);
  // 不暴露包 id：被过滤的 pkg-hidden 不出现在任何结论集合里。
  assert.deepEqual(result.unaddressed, []);
  assert.deepEqual(result.unknown, []);
  assert.ok(!JSON.stringify(result).includes('pkg-hidden'));
});

test('没有 scope 时全部包照常算影响，excluded 为 0', () => {
  const packages = [
    packageOf('pkg-a', { programRef: 'prog-1' }),
    packageOf('pkg-b', { programRef: 'prog-1' }),
  ];
  const wiring = createRecallWiring({
    packagesByStates: (states) => packages.filter((record) => states.includes(record.state)),
  });
  const result = wiring.recallImpact({ programRef: 'prog-1' });
  assert.equal(result.impacted.length, 2);
  assert.equal(result.excluded, 0);
});

/** 入队一条召回请求的最小记录；impactJson 由调用方给，便于幂等与异结论两测各造一份。 */
const requestOf = (impactJson: string): RecallRequestRecord => ({
  orgId: 'org-1',
  region: 'cn-east',
  defectDigest: 'd'.repeat(64),
  impactJson,
  excludedCount: 1,
  createdAt: AT,
});

const IMPACT_JSON = JSON.stringify({
  defectKey: 'program:prog-1',
  impacted: [{ deliveryId: 'pkg-visible' }],
  impactedRuns: ['run-pkg-visible'],
  recipients: ['team-pkg-visible'],
  unknown: [],
  unaddressed: [],
});

test('同键幂等：同键同影响结论返回 DUPLICATE，不写第二行；异影响结论拒绝返回 CONFLICT', () => {
  const root = mkdtempSync(join(tmpdir(), 'recall-persist-dup-'));
  const store = new PlatformStore(root);
  try {
    assert.equal(store.recallRequestInsert(requestOf(IMPACT_JSON)), 'ENQUEUED');
    // 同键同结论：幂等，不插第二行。
    assert.equal(store.recallRequestInsert(requestOf(IMPACT_JSON)), 'DUPLICATE');
    // 同键异影响结论：拒绝。
    assert.equal(store.recallRequestInsert(requestOf(IMPACT_JSON.replace('pkg-visible', 'pkg-other'))), 'CONFLICT');
    const due = store.recallRequestDue(10);
    assert.equal(due.length, 1);
    assert.equal(due[0]?.impactJson, IMPACT_JSON);
    assert.equal(due[0]?.excludedCount, 1);
    assert.equal(due[0]?.state, 'PENDING');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('重启后新实例仍能 claim 消费：同持久路径命中同一库，领取带围栏并确认到 DONE', () => {
  const root = mkdtempSync(join(tmpdir(), 'recall-persist-reopen-'));
  const first = new PlatformStore(root);
  try {
    assert.equal(first.recallRequestInsert(requestOf(IMPACT_JSON)), 'ENQUEUED');
  } finally {
    first.close();
  }
  // 新实例（进程重启语义）打开同一持久路径：待派与领取照常。
  const reopened = new PlatformStore(root);
  try {
    const due = reopened.recallRequestDue(10);
    assert.equal(due.length, 1);
    const claimed = reopened.recallRequestClaim(due[0]!, AT);
    assert.ok(claimed !== undefined);
    assert.equal(claimed.attempts, 1);
    assert.equal(claimed.claimEpoch, 1);
    assert.equal(claimed.state, 'CLAIMED');
    // 围栏：同一 claim_epoch 只能确认一次。
    assert.equal(reopened.recallRequestAck(claimed, claimed.claimEpoch, AT), true);
    assert.equal(reopened.recallRequestAck(claimed, claimed.claimEpoch, AT), false);
    assert.equal(reopened.recallRequestDue(10).length, 0);
  } finally {
    reopened.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('attempts 超 3 落 DEAD：第 4 次认领后重试置 DEAD，且 DEAD 不再进待派', () => {
  const root = mkdtempSync(join(tmpdir(), 'recall-persist-dead-'));
  const store = new PlatformStore(root);
  try {
    assert.equal(store.recallRequestInsert(requestOf(IMPACT_JSON)), 'ENQUEUED');
    for (let round = 1; round <= 3; round += 1) {
      const claimed = store.recallRequestClaim({ orgId: 'org-1', region: 'cn-east', defectDigest: 'd'.repeat(64) }, AT);
      assert.ok(claimed !== undefined);
      assert.equal(claimed.attempts, round);
      assert.equal(store.recallRequestRetry(claimed, claimed.claimEpoch, AT), 'PENDING');
    }
    const last = store.recallRequestClaim({ orgId: 'org-1', region: 'cn-east', defectDigest: 'd'.repeat(64) }, AT);
    assert.ok(last !== undefined);
    assert.equal(last.attempts, 4);
    assert.equal(store.recallRequestRetry(last, last.claimEpoch, AT), 'DEAD');
    // DEAD 不再进待派，也不能再被认领。
    assert.deepEqual(store.recallRequestDue(10), []);
    assert.equal(store.recallRequestClaim({ orgId: 'org-1', region: 'cn-east', defectDigest: 'd'.repeat(64) }, AT), undefined);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/** W4 消费拍授权口径：消费拍是系统内部重放（recallRequest 入队时已按用户 principal 完成
 *  work.delivery 授权并落审计），调度器的 service:scheduler 主体不再过用户级授权也能消费；
 *  无待处理行时空拍静默（零计数、不抛、不记 error）。 */
const IMPACT_JSON_NO_RUNS = JSON.stringify({
  defectKey: 'program:prog-1',
  impacted: [{ deliveryId: 'pkg-visible' }],
  impactedRuns: [],
  recipients: ['team-pkg-visible'],
  unknown: [],
  unaddressed: [],
});

test('service:scheduler 消费拍不抛：PENDING 发布置 DONE 并落 RECALL_IMPACT_PUBLISHED，空拍静默', () => {
  const root = mkdtempSync(join(tmpdir(), 'recall-persist-scheduler-'));
  const store = new PlatformStore(root);
  const service = new PlatformControlService(join(root, 'service'), null, undefined, { store });
  try {
    assert.equal(store.recallRequestInsert(requestOf(IMPACT_JSON_NO_RUNS)), 'ENQUEUED');
    const scheduler: Principal = { actorId: 'service:scheduler', kind: 'service' };
    assert.deepEqual(
      service.publishRecallRequests(scheduler, { limit: 10 }),
      { claimed: 1, published: 1, dead: 0 },
    );
    // DONE 后不再进待派、也不再可认领。
    assert.deepEqual(store.recallRequestDue(10), []);
    assert.equal(
      store.recallRequestClaim({ orgId: 'org-1', region: 'cn-east', defectDigest: 'd'.repeat(64) }, AT),
      undefined,
    );
    // 发布审计保留：RECALL_IMPACT_PUBLISHED 以调度器服务主体落行。
    const audit = store.auditList(0, 50).items.find((entry) => entry.action === 'RECALL_IMPACT_PUBLISHED');
    assert.ok(audit !== undefined);
    assert.equal(audit.actor, 'service:scheduler');
    // 空拍静默：无待处理行时返回零计数且不抛。
    assert.deepEqual(
      service.publishRecallRequests(scheduler, { limit: 10 }),
      { claimed: 0, published: 0, dead: 0 },
    );
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
