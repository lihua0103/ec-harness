// A01-G r7 AC1 无库回归：runApplyKnowledgeBinding 的 UPDATE 修订竞争（CAS 落空）
// 不得按 CONFLICT 固化为已完成——必须抛 RUN_KNOWLEDGE_BINDING_CAS_MISS 使调用方事务
// 回滚（零写入），交 processor 有限退避重试；异绑定 CONFLICT、SAME 补派、终态拒绝语义不变。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runApplyKnowledgeBinding } from '../src/pg/store/release-receipt.js';

type ApplyFn = typeof runApplyKnowledgeBinding;
type ConnStub = Parameters<ApplyFn>[0];
type Binding = Parameters<ApplyFn>[2];

const NOW = '2026-01-01T00:00:00.000Z';
const RUN_ID = 'run-a01-0001';
const DISPATCH_ID = 'dispatch-' + RUN_ID;

// 完整合成绑定结果：必填字段 bindId/bindDigest/bindingEpoch/snapshotDigest/total/issuedAt/validUntil/pluginId 全给合成值。
const BINDING = {
  bindId: 'bind-a01-0001',
  bindDigest: 'bind-digest-a01-0001',
  bindingEpoch: 1,
  snapshotDigest: 'snapshot-digest-a01-0001',
  total: 3,
  issuedAt: NOW,
  validUntil: '2026-12-31T00:00:00.000Z',
  pluginId: 'plugin-a01-0001',
} as unknown as Binding;

function storedKnowledge(bindId: string, bindDigest: string): Record<string, unknown> {
  return {
    bindId,
    bindDigest,
    bindingEpoch: 1,
    snapshotDigest: 'snapshot-digest-a01-0001',
    total: 3,
    issuedAt: NOW,
    validUntil: '2026-12-31T00:00:00.000Z',
    pluginId: 'plugin-a01-0001',
  };
}

interface CallRow { sql: string; args: unknown[] }
interface Ctx {
  calls: CallRow[];
  state: string;
  revision: number;
  knowledge: Record<string, unknown> | undefined;
  outboxExists: boolean;
  updateChanges: number;
}

function makeCtx(overrides?: Partial<Ctx>): Ctx {
  return {
    calls: [],
    state: 'QUEUED',
    revision: 7,
    knowledge: undefined,
    outboxExists: false,
    updateChanges: 1,
    ...overrides,
  };
}

function makeConn(ctx: Ctx): ConnStub {
  return {
    prepare(sql: string) {
      return {
        get(...args: unknown[]) {
          ctx.calls.push({ sql, args });
          if (sql === 'SELECT state, revision, body FROM runs WHERE run_id=?') {
            assert.equal(args[0], RUN_ID);
            return {
              state: ctx.state,
              revision: ctx.revision,
              body: JSON.stringify({ runId: RUN_ID, snapshot: { revision: ctx.revision }, knowledge: ctx.knowledge }),
            };
          }
          if (sql === 'SELECT 1 FROM outbox_messages WHERE message_id=?') {
            assert.equal(args[0], DISPATCH_ID);
            return ctx.outboxExists ? { 1: 1 } : undefined;
          }
          throw new Error('UNEXPECTED_SELECT: ' + sql);
        },
        run(...args: unknown[]) {
          ctx.calls.push({ sql, args });
          if (sql === 'UPDATE runs SET body=?, revision=?, updated_at=? WHERE run_id=? AND revision=?') {
            assert.equal(args[2], NOW);
            assert.equal(args[3], RUN_ID);
            assert.equal(args[4], ctx.revision, 'UPDATE 必须以读取到的原修订号为条件');
            return { changes: ctx.updateChanges };
          }
          throw new Error('UNEXPECTED_UPDATE: ' + sql);
        },
      };
    },
  } as unknown as ConnStub;
}

function ranUpdate(ctx: Ctx): CallRow | undefined {
  return ctx.calls.find((c) => c.sql.startsWith('UPDATE runs'));
}

test('CAS 落空：抛 RUN_KNOWLEDGE_BINDING_CAS_MISS 且零入队', () => {
  const ctx = makeCtx({ updateChanges: 0 });
  let enqueued = 0;
  assert.throws(
    () => runApplyKnowledgeBinding(makeConn(ctx), RUN_ID, BINDING, NOW, () => { enqueued += 1; }),
    /RUN_KNOWLEDGE_BINDING_CAS_MISS/,
  );
  assert.equal(enqueued, 0);
  const upd = ranUpdate(ctx);
  assert.ok(upd, 'UPDATE 必须已尝试');
  assert.equal(upd.args[1], 8, '写入 nextRevision = 原修订号 7 + 1');
});

test('下一次重新读取新修订号成功，派发消息仅一条', () => {
  const ctx = makeCtx({ updateChanges: 0 });
  let enqueued = 0;
  const enqueue = () => { enqueued += 1; };
  assert.throws(
    () => runApplyKnowledgeBinding(makeConn(ctx), RUN_ID, BINDING, NOW, enqueue),
    /RUN_KNOWLEDGE_BINDING_CAS_MISS/,
  );
  assert.equal(enqueued, 0);
  ctx.revision = 8;
  ctx.updateChanges = 1;
  const result = runApplyKnowledgeBinding(makeConn(ctx), RUN_ID, BINDING, NOW, enqueue);
  assert.equal(result, 'APPLIED');
  assert.equal(enqueued, 1);
});

test('异绑定拒绝：返回 CONFLICT，不抛错、不重试、零入队', () => {
  const ctx = makeCtx({ knowledge: storedKnowledge('bind-other', 'digest-other') });
  let enqueued = 0;
  const result = runApplyKnowledgeBinding(makeConn(ctx), RUN_ID, BINDING, NOW, () => { enqueued += 1; });
  assert.equal(result, 'CONFLICT');
  assert.equal(enqueued, 0);
  assert.equal(ranUpdate(ctx), undefined);
});

test('同绑定且派发消息已在：SAME 不补入', () => {
  const ctx = makeCtx({ knowledge: storedKnowledge(BINDING.bindId, BINDING.bindDigest), outboxExists: true });
  let enqueued = 0;
  const result = runApplyKnowledgeBinding(makeConn(ctx), RUN_ID, BINDING, NOW, () => { enqueued += 1; });
  assert.equal(result, 'SAME');
  assert.equal(enqueued, 0);
  assert.equal(ranUpdate(ctx), undefined);
});

test('同绑定但缺派发消息：SAME 补入一次', () => {
  const ctx = makeCtx({ knowledge: storedKnowledge(BINDING.bindId, BINDING.bindDigest), outboxExists: false });
  let enqueued = 0;
  const result = runApplyKnowledgeBinding(makeConn(ctx), RUN_ID, BINDING, NOW, () => { enqueued += 1; });
  assert.equal(result, 'SAME');
  assert.equal(enqueued, 1);
  assert.equal(ranUpdate(ctx), undefined);
});

test('已终态 Run：RUN_NOT_QUEUED，零写入零入队', () => {
  const ctx = makeCtx({ state: 'SUCCEEDED' });
  let enqueued = 0;
  const result = runApplyKnowledgeBinding(makeConn(ctx), RUN_ID, BINDING, NOW, () => { enqueued += 1; });
  assert.equal(result, 'RUN_NOT_QUEUED');
  assert.equal(enqueued, 0);
  assert.equal(ranUpdate(ctx), undefined);
});

