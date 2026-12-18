import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrackRecordLedger, trackScopeOf } from '../src/autonomy/track-record-ledger.js';
import { resolvePolicyAdjustment } from '../src/autonomy/decision-policy.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { PlatformControlService } from '../src/service.js';
import { LocalOperatorPolicy } from '../src/policy.js';
import { reviewDeliverableDigest } from '../src/store.js';

const scope = { orgId: 'orgA', region: 'eu' };
const roleId = 'clinical.dm';
const scenarioId = 'dvp.produce';
const fact = { roleId, scenarioId, kind: 'COMPLETED', source: 'CONTROL_PLANE' } as const;
const db = { prepare: () => ({ all: () => [{ action: 'other', role_id: roleId, scenario_id: scenarioId,
  policy_id: 'p', level: 'A2', version: 1 }] }) } as unknown as PgConnection;

test('同一 Run 编号按组织和区域独立判重，本机旧账保留且不参加受管判定', async t => {
  const root = await mkdtemp(join(tmpdir(), 'track-scopes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'ledger.json');
  const ledger = new TrackRecordLedger(file);
  ledger.record(fact, 'completed:r');
  ledger.record(fact, 'completed:r', scope);
  ledger.record(fact, 'completed:r', { ...scope, orgId: 'orgB' });
  ledger.record(fact, 'completed:r', { ...scope, region: 'us' });
  const reopened = new TrackRecordLedger(file);
  reopened.record(fact, 'completed:r', scope);
  assert.equal(reopened.entries().length, 1);
  assert.equal(reopened.list(scope)[0]?.record.completed, 1);
  assert.equal(reopened.entries({ ...scope, orgId: 'orgB' }).length, 1);
  assert.equal(reopened.entries({ ...scope, region: 'us' }).length, 1);
  assert.equal(reopened.viewOf(roleId, scenarioId, { ...scope, region: 'other' }), null);
  assert.throws(() => trackScopeOf(scope, { mode: 'enterprise', orgId: 'orgB', region: 'eu' }), /SCOPE_INVALID/);
  assert.throws(() => trackScopeOf({}, { mode: 'enterprise' }), /SCOPE_INVALID/);
});

test('只完成不提级，每个完成样本的独立证据齐全才提议，重用回执或迟到纠正立即阻断', async t => {
  const root = await mkdtemp(join(tmpdir(), 'track-quality-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledger = new TrackRecordLedger(join(root, 'ledger.json'));
  for (let i = 0; i < 20; i++) ledger.record(fact, 'completed:r' + i, scope);
  const adjust = (assess?: Parameters<typeof ledger.viewOf>[3]) => {
    const view = ledger.viewOf(roleId, scenarioId, scope, assess)!;
    return resolvePolicyAdjustment(db, scenarioId, roleId, 'other', undefined, {
      action: 'other', tenantCap: 'A3', environmentChanged: false, tier: 'expert', record: view.record,
      verifiedCompletions: view.verifiedCompletions,
      thresholds: { relaxCompleted: 15, relaxCorrectedRate: .1, tightenCorrectedRate: .25 },
    });
  };
  assert.equal(ledger.viewOf(roleId, scenarioId, scope)?.metrics.correctedRate, null);
  assert.equal(adjust()?.level, 'A2');
  assert.equal(adjust(() => ({ corrected: false, receipt: 'one' }))?.level, 'A2');
  assert.equal(adjust(id => ({ corrected: false, receipt: 'review-' + id }))?.level, 'A3');
  assert.equal(adjust(id => id === 'r1' ? { corrected: true } : { corrected: false, receipt: id })?.level, 'A2');
});

test('复核凭证绑定本人以外的复核人、同一运行与当前封存摘要，晚到纠正待复核', () => {
  const runId = 'r1';
  const at = '2026-01-01T00:00:00.000Z';
  const asset = { name: 'rules.xlsx', digest: 'a'.repeat(64), bytes: 1 };
  const manifest = { runId, artifacts: [asset] };
  const approval = {
    reviewId: 'review', runId, createdAt: at, updatedAt: at, revision: 2, state: 'APPROVED',
    requestedBy: 'user:author', reviewer: 'user:qa', deliverable: { manifestDigest: reviewDeliverableDigest(manifest), manifest },
  };
  let correction: object | undefined;
  const service = Object.assign(Object.create(PlatformControlService.prototype), {
    policy: new LocalOperatorPolicy(),
    store: {
      db: { prepare: () => ({ all: () => correction ? [correction] : [], get: () => ({ actor: 'user:author' }) }) },
      runGet: () => ({ runId, knowledge: scope, snapshot: { state: 'SUCCEEDED' },
        context: { formation: { roleId } }, scenario: { id: scenarioId, formation: 'coauthor', match: 'declared' } }),
      reviewsForRun: () => [approval],
      artifacts: () => [{ ...asset, sealedAt: at, sealedPath: 'sealed' }],
    },
  });
  const check = () => service.trackQuality(runId, roleId, scenarioId, scope);
  assert.ok(check().receipt);
  approval.reviewer = approval.requestedBy;
  assert.equal(check().receipt, undefined);
  approval.reviewer = 'user:qa';
  asset.digest = 'b'.repeat(64);
  assert.equal(check().receipt, undefined);
  asset.digest = 'a'.repeat(64);
  correction = { actor: 'user:editor', correction_id: 'corr1', created_at: '2026-01-02T00:00:00.000Z' };
  assert.deepEqual(check(), { corrected: true });
  approval.updatedAt = '2026-01-03T00:00:00.000Z';
  assert.ok(check().receipt);
  assert.equal(check().corrected, true);
});
