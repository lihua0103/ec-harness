/** H02-03：知识捕获 outbox 的 claim token/epoch fencing（fencing token + CAS）。
 *
 *  合同（计划 §3/§7 H02-03）：A 租约过期 B 领取并提交后，A 晚到 ACK/NACK/重试/死信不覆盖 B；
 *  claim token/epoch + CAS，重复事件最多一次入账（INSERT OR IGNORE 幂等键）。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformStore } from '../src/store.js';

const operator = { actorId: 'session:h02-03', kind: 'operator' as const };

async function rig(t: { after: (fn: () => void | Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'outbox-fence-'));
  const store = new PlatformStore(join(root, 'control.sqlite'));
  t.after(async () => {
    try { store.close(); } catch {}
    // Windows WAL -shm 可能短暂占用；清理失败不判测试失败（断言已在主体完成）。
    try { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  });
  return { store };
}

const event = (runId: string, kind = 'run.failed') => ({
  eventId: `evt-${runId}`,
  contributor: 'platform-control',
  projectionVersion: 'l01-case/1',
  kind,
  runId,
  pluginId: 'dm-dvp',
  projectId: 'SYN-P',
});

test('H02-03：重复事件（同 kind+eventId）只占一条（幂等键），DONE 不复活', async (t) => {
  const { store } = await rig(t);
  const e = event('run-1');
  assert.equal(store.knowledgeOutboxEnqueue(e.kind, e.eventId, e, new Date().toISOString()), 'new');
  assert.equal(store.knowledgeOutboxEnqueue(e.kind, e.eventId, e, new Date().toISOString()), 'existing');
  const counts = store.knowledgeOutboxCounts();
  assert.equal(counts.PENDING ?? 0, 1, '重复投递只占一条');
});

test('H02-03：claim 分配 claim_token + 递增 claim_epoch；Complete 携带正确 token 才 DONE', async (t) => {
  const { store } = await rig(t);
  const e = event('run-2');
  store.knowledgeOutboxEnqueue(e.kind, e.eventId, e, new Date().toISOString());
  const now = new Date().toISOString();
  const claimed = store.knowledgeOutboxClaim(now, 10, 60_000);
  assert.equal(claimed.length, 1);
  const msg = claimed[0];
  assert.ok(msg.claimToken, 'claim 必须分配 claim_token');
  assert.equal(msg.claimEpoch, 1, '首次领取 claim_epoch=1');
  // 正确 token → DONE。
  assert.equal(store.knowledgeOutboxComplete(msg.messageId, msg.claimToken), true);
  assert.equal(store.knowledgeOutboxCounts().DONE, 1);
});

test('H02-03：A 租约过期 B 领取后，A 晚到 Complete/Retry/DeadLetter 不覆盖 B（CAS 拒绝）', async (t) => {
  const { store } = await rig(t);
  const e = event('run-3');
  store.knowledgeOutboxEnqueue(e.kind, e.eventId, e, new Date().toISOString());
  const t0 = new Date().toISOString();
  // A 领取。
  const a = store.knowledgeOutboxClaim(t0, 10, 60_000)[0];
  assert.ok(a.claimToken);
  // A 租约过期 → 回收为 PENDING（claim_token 清空）。
  const later = new Date(Date.parse(t0) + 120_000).toISOString();
  store.knowledgeOutboxReclaimStale(later);
  // B 领取（新 token，epoch 递增）。
  const b = store.knowledgeOutboxClaim(later, 10, 60_000)[0];
  assert.ok(b.claimToken);
  assert.notEqual(a.claimToken, b.claimToken, 'B 的 token 必须与 A 不同');
  assert.ok((b.claimEpoch ?? 0) > (a.claimEpoch ?? 0), 'B 的 epoch 必须大于 A');
  // B 提交 DONE。
  assert.equal(store.knowledgeOutboxComplete(b.messageId, b.claimToken), true);
  // A 晚到 Complete（旧 token）→ 拒绝，不改写 B 的 DONE。
  assert.equal(store.knowledgeOutboxComplete(a.messageId, a.claimToken), false, 'A 晚到 Complete 必须被 CAS 拒绝');
  assert.equal(store.knowledgeOutboxCounts().DONE, 1, 'B 的 DONE 不被 A 覆盖');
  // A 晚到 Retry / DeadLetter 同样被拒。
  assert.equal(store.knowledgeOutboxRetry(a.messageId, a.claimToken, 'late', later), false);
  assert.equal(store.knowledgeOutboxDeadLetter(a.messageId, a.claimToken, 'late'), false);
  assert.equal(store.knowledgeOutboxCounts().DONE, 1);
});

test('H02-03：错误 token（伪造/空）→ Complete/Retry/DeadLetter 全拒绝', async (t) => {
  const { store } = await rig(t);
  const e = event('run-4');
  store.knowledgeOutboxEnqueue(e.kind, e.eventId, e, new Date().toISOString());
  const now = new Date().toISOString();
  const msg = store.knowledgeOutboxClaim(now, 10, 60_000)[0];
  assert.equal(store.knowledgeOutboxComplete(msg.messageId, 'forged-token'), false);
  assert.equal(store.knowledgeOutboxComplete(msg.messageId, undefined), false);
  assert.equal(store.knowledgeOutboxRetry(msg.messageId, 'forged', 'x', now), false);
  assert.equal(store.knowledgeOutboxDeadLetter(msg.messageId, 'forged', 'x'), false);
  // 原条目仍在 CLAIMED（未被误改）。
  assert.equal(store.knowledgeOutboxCounts().CLAIMED, 1);
});