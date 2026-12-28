/** 只用合成输入和内存端口。覆盖生产模式的新事件、历史自由文本投递与审核审计。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewDirectory } from './clinical-review-fixture.js';
import {
  createKnowledgeCapture, type KnowledgeCaptureDeps,
} from '../src/learning/knowledge-capture.js';
import { PlatformControlService, type KnowledgeCaptureEvent } from '../src/service.js';
import { LocalOperatorPolicy, type Principal, type KnowledgeDeploymentScope } from '../src/policy.js';
import { ClinicalReviewGate } from '../src/review/clinical-review.js';
import { InMemoryMembershipChannel } from '../src/identity/tenant-channel.js';
import type { RunRecord, ReviewRecord } from '../src/store.js';

const note = 'Synthetic-private-review-memo';
const annotation = {
  scenario: 'dvp.produce', edc: 'rave', baseline: 'V2', visit: 'W6', form: 'LAB', field: 'RESULT',
  condition: 'SCHEDULED', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'PROTOCOL',
};
const principal: Principal = { actorId: 'user:operator', kind: 'operator', role: 'admin', orgId: 'Org', region: 'CN' };

function fixture() {
  const { policy, reviewer } = reviewDirectory(principal, 'study');
  const octets = Buffer.from('synthetic-QC');
  const digest = createHash('sha256').update(octets).digest('hex');
  const at = new Date(Date.now() - 1000).toISOString();
  const work = { workId: 'w', projectId: 'study', state: 'ACTIVE', appId: 'ec.dvp', appVersion: '1', createdBy: principal.actorId };
  const run = {
    runId: 'r', workId: 'w', appId: work.appId, appVersion: work.appVersion, releaseDigest: digest, planDigest: digest,
    snapshot: { state: 'SUCCEEDED', revision: 1 }, inputDigest: '1'.repeat(64),
    knowledge: { pluginId: 'dm-dvp', orgId: 'Org', region: 'CN', projectId: 'study' },
    clinicalRoleSelection: { roles: [{ id: 'clinical.dm', version: '2' }] },
  } as unknown as RunRecord;
  const queue: KnowledgeCaptureEvent[] = [];
  const delivered: Array<Record<string, unknown>> = [];
  const audit: unknown[][] = [];
  const stored: unknown[][] = [];
  const dead: unknown[][] = [];
  const retries: unknown[][] = [];
  const channel = new InMemoryMembershipChannel();
  const grant = { eventId: 'g1', subjectId: principal.actorId, projectId: 'study', kind: 'granted' as const, effectiveAt: 1, source: 'synthetic' };
  channel.publish(grant);
  const scope: KnowledgeDeploymentScope = { mode: 'enterprise', orgId: 'Org', region: 'CN' };
  const state = { scope: scope as KnowledgeDeploymentScope | undefined, channel: channel as InMemoryMembershipChannel | undefined,
    missingSource: false, claimTenants: [] as string[], sinkTenants: [] as string[], outcome: 'PENDING_ANALYSIS', stale: false, fail: false, attempts: 1, org: '', runReads: [] as string[] };
  const reviews = new Map<string, ReviewRecord>();
  const store = {
    workGet: () => work,
    runGet: () => { state.runReads.push(state.org); return state.missingSource ? undefined : run; },
    transaction: (fn: () => unknown) => {
      const previous = state.org;
      try { return fn(); } finally { state.org = previous; }
    },
    db: { prepare: (sql: string) => ({
      run: (...args: unknown[]) => stored.push(args),
      all: () => {
        assert.match(sql, /FROM run_corrections/);
        return stored.map(([correction_id, , , actor, created_at]) => ({ correction_id, actor, created_at }));
      },
      get: (org: string) => {
        if (sql.includes('FOR UPDATE')) return { run_id: org };
        if (sql.includes('SELECT actor FROM audit_events')) return { actor: principal.actorId };
        if (sql.includes('current_setting')) return { org_id: state.org };
        assert.match(sql, /set_config.*app.org_id.*true/);
        state.org = org;
        return { set_config: org };
      },
    }) },
    artifacts: () => [{ name: 'rules.xlsx', digest, bytes: octets.length,
      sealedAt: at, createdAt: at, sealedPath: join('r', 'rules.xlsx') }],
    openReviewForRun: () => Array.from(reviews.values()).find(row => row.state === 'REQUESTED'),
    reviewGet: (id: string) => reviews.get(id),
    reviewsForRun: () => Array.from(reviews.values()),
    reviewInsert: (row: ReviewRecord) => reviews.set(row.reviewId, row),
    reviewUpdate: (row: ReviewRecord, revision: number) => {
      if (reviews.get(row.reviewId)?.revision !== revision) return false;
      reviews.set(row.reviewId, row);
      return true;
    },
    audit: (...args: unknown[]) => audit.push(args),
    knowledgeOutboxEnqueue: (_kind: string, _id: string, payload: KnowledgeCaptureEvent) => queue.push(payload),
    knowledgeOutboxClaim: () => { state.claimTenants.push(state.org); return queue.map((payload, index) => ({
      payload, eventId: payload.eventId, kind: payload.kind, attempts: state.attempts,
      messageId: 'msg-' + index, claimToken: 'claim-' + index,
    })); },
    knowledgeOutboxComplete: () => true,
    knowledgeOutboxDeadLetter: (...args: unknown[]) => { dead.push(args); return !state.stale; },
    knowledgeOutboxRetry: (...args: unknown[]) => { retries.push(args); return true; },
  };
  const access = {
    unifiedClosure: async () => ({ runId: 'r', releaseVersion: 1, decisions: [] }),
    unifiedReportGap: async (input: Record<string, unknown>) => {
      state.sinkTenants.push(state.org);
      if (state.fail) throw Error(note);
      delivered.push(input);
      return { gapId: 'gap-' + String(delivered.length), duplicate: false };
    },
  };
  const runs = { get: () => run };
  const capture = createKnowledgeCapture({
    policy: () => policy, knowledgeScope: () => state.scope, membershipChannel: () => state.channel,
    store, runs, isClosed: () => false, runProjectId: () => 'study',
    auditWithRedaction: store.audit, authorizeCorrection: () => undefined, knowledgeAccess: () => access,
  } as unknown as KnowledgeCaptureDeps);
  const service = Object.assign(Object.create(PlatformControlService.prototype), {
    runs, store, policy, knowledgeScope: scope, knowledgeCapture: capture, works: { get: () => work },
  }) as PlatformControlService;
  return { capture, service, policy, reviewer, octets, run, work, reviews, audit, stored, queue, delivered, state, dead, retries, grant, channel };
}

function sealedFixture(t: { after(cb: () => void): void }) {
  setProduction(t);
  const setup = fixture();
  const { service, octets, policy, state } = setup;
  const sealRoot = mkdtempSync(join(tmpdir(), 'review-privacy-'));
  t.after(() => rmSync(sealRoot, { recursive: true, force: true }));
  mkdirSync(join(sealRoot, 'r'));
  writeFileSync(join(sealRoot, 'r', 'rules.xlsx'), octets);
  Object.assign(service, { sealRoot });
  const gate = new ClinicalReviewGate(service.getStorePort(), policy, state.scope, sealRoot);
  return { ...setup, gate, sealRoot };
}

test('生产模式保留业务纠正与审核意见，事件和审计均不携带自由文本', async t => {
  const { service, stored, queue, audit, delivered, capture, reviewer } = sealedFixture(t);
  const row = service.recordHumanCorrection('r', note, principal);
  assert.equal(row.note, note);
  assert.equal(stored[0][2], note);
  const review = service.requestReview('r', principal, note);
  const saved = service.recordReviewDecision(review.reviewId, 'REJECTED', note, review.revision,
    review.deliverable?.manifestDigest, reviewer);
  assert.equal(saved.note, note);
  assert.deepEqual(queue.map(e => e.kind), ['revision.manual_edited', 'qc.completed', 'review.commented']);
  assert.ok(queue.every(e => e.semantics === undefined && e.payloadVersion === undefined));
  assert.deepEqual(await capture.drainKnowledgeCaptureOutbox(), { claimed: 3, done: 3, dead: 0, retried: 0 });
  assert.equal(delivered.length, 3);
  assert.equal(audit.length, 3);
  assert.ok(!JSON.stringify([audit, queue, delivered]).includes(note));
});

test('生产模式仍可投递受控临床标注，伪装为临床的备注不能入队', async t => {
  setProduction(t);
  const { capture, audit, queue, delivered } = fixture();
  capture.recordHumanCorrection('r', note, principal, annotation);
  assert.equal(queue[0].semantics?.note, 'PROTOCOL');
  await capture.drainKnowledgeCaptureOutbox();
  assert.equal(delivered[0].trigger, 'USER_CORRECTION');
  assert.deepEqual(delivered[0].categories, ['CLINICAL_REASON:PROTOCOL']);
  assert.equal('semantics' in delivered[0], false, '统一投递不带临床语义字段');
  assert.ok(!JSON.stringify([audit, queue, delivered]).includes(note));
  queue[0].semantics!.note = note;
  assert.equal((await capture.drainKnowledgeCaptureOutbox()).dead, 1);
  assert.equal(delivered.length, 1);
});

test('历史自由文本只能死信，重放与租约失效均不能计为投递成功', async t => {
  setProduction(t);
  const { capture, audit, queue, state, delivered, dead } = fixture();
  for (const kind of ['revision.manual_edited', 'review.commented'] as const) {
    queue.push({
      eventId: 'legacy-' + kind, contributor: 'platform-control', projectionVersion: 'l01-case/1',
      kind, runId: 'r', pluginId: 'dm-dvp', projectId: 'study', payloadVersion: 2,
      semantics: { note, evidence: { runId: 'r' } },
    });
  }
  assert.deepEqual(await capture.drainKnowledgeCaptureOutbox(), { claimed: 2, done: 0, dead: 2, retried: 0 });
  assert.deepEqual(dead[0], ['msg-0', 'claim-0', 'KNOWLEDGE_FREE_TEXT_BLOCKED']);
  state.stale = true;
  assert.deepEqual(await capture.drainKnowledgeCaptureOutbox(), { claimed: 2, done: 0, dead: 0, retried: 0 });
  assert.equal(audit.filter(x => x[1] === 'KNOWLEDGE_CAPTURE_STALE_CLAIM').length, 2);
  assert.equal(delivered.length, 0);
  assert.ok(!JSON.stringify([audit, dead]).includes(note));
});

test('生产投递异常重试及死信不写下游错误正文', async t => {
  setProduction(t);
  const { capture, state, retries, dead, audit } = fixture();
  state.fail = true;
  capture.recordHumanCorrection('r', note, principal, annotation);
  assert.equal((await capture.drainKnowledgeCaptureOutbox()).retried, 1);
  state.attempts = 5;
  assert.equal((await capture.drainKnowledgeCaptureOutbox()).dead, 1);
  assert.equal(retries[0][2], 'KNOWLEDGE_DELIVERY_FAILED');
  assert.equal(dead[0][2], 'KNOWLEDGE_DELIVERY_FAILED');
  assert.ok(!JSON.stringify([retries, dead, audit]).includes(note));
});

function setProduction(t: { after(cb: () => void): void }): void {
  const oldOrg = process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID;
  delete process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID;
  t.after(() => { if (oldOrg !== undefined) process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID = oldOrg; else delete process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID; });
  const old = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; });
}

test('具名生产纠正和预览先绑定可信租户，拒绝缺租户、内外租户冲突和匿名字符串', t => {
  setProduction(t);
  const { capture, state, stored, audit, queue } = fixture();
  const { before, after, reasonCode, ...scope } = annotation;
  const row = (action: string) => ({ key: 'one', scope, action });
  const preview = { beforeRows: [row(before)], afterRows: [row(after)], reasonCode };
  const denied = /CORRECTION_SCOPE_ACCESS_DENIED/;
  const unnamed = { ...principal, orgId: undefined };
  assert.throws(() => capture.previewHumanCorrections('r', unnamed, preview), denied);
  assert.throws(() => capture.recordHumanCorrection('r', note, unnamed), denied);
  assert.throws(() => capture.recordHumanCorrection('r', note, 'actor'), denied);
  state.org = 'Other';
  assert.throws(() => capture.recordHumanCorrection('r', note, principal), denied);
  assert.throws(() => capture.previewHumanCorrections('r', principal, preview), denied);
  assert.deepEqual([state.runReads, stored, audit, queue], [[], [], [], []]);
  state.org = '';
  assert.equal(capture.previewHumanCorrections('r', principal, preview).deltas[0].state, 'REVIEW');
  capture.recordHumanCorrection('r', note, principal, annotation);
  assert.deepEqual(state.runReads, ['Org', 'Org']);
  assert.equal(state.org, '');
  assert.equal(stored.length, 1);
});

test('生产模式统一投递异常按重试处理，不伪造成功', async t => {
  setProduction(t);
  const { capture, state, retries } = fixture();
  capture.recordHumanCorrection('r', note, principal, annotation);
  state.fail = true;
  assert.deepEqual(await capture.drainKnowledgeCaptureOutbox(), { claimed: 1, done: 0, dead: 0, retried: 1 });
  state.fail = false;
  assert.deepEqual(await capture.drainKnowledgeCaptureOutbox(), { claimed: 1, done: 1, dead: 0, retried: 0 });
  assert.equal(retries.length, 1);
});

test('纠正要求当前项目有效授权，错误项目、无目录、未来授权、同刻撤权均无法读取预览或写入', t => {
  setProduction(t);
  const { capture, state, grant, channel, stored, queue, audit } = fixture();
  const denied = /CORRECTION_SCOPE_ACCESS_DENIED/;
  const other = { ...principal, actorId: 'user:other' };
  const reject = (user: Principal) => {
    assert.throws(() => capture.recordHumanCorrection('r', note, user), denied);
    assert.throws(() => capture.recordHumanCorrection('r', note, user, annotation), denied);
    assert.throws(() => capture.previewHumanCorrections('r', user, {}), denied);
  };
  state.channel = undefined;
  reject(principal);
  state.channel = channel;
  reject({ ...principal, kind: 'service' });
  reject({ ...principal, actorId: 'operator' });
  reject(other);
  channel.publish({ ...grant, eventId: 'g2', subjectId: other.actorId, projectId: 'study-other' });
  channel.publish({ ...grant, eventId: 'g3', subjectId: other.actorId, effectiveAt: Date.now() + 60_000 });
  reject(other);
  channel.publish({ ...grant, eventId: 'r1', kind: 'revoked' });
  reject(principal);
  assert.deepEqual([stored, queue, audit], [[], [], []]);
  channel.publish({ ...grant, eventId: 'g4', effectiveAt: 2 });
  capture.recordHumanCorrection('r', note, principal, annotation);
  assert.equal(stored.length, 1);
});

test('生产投递在可信范围内认领和读取，远程等待前释放事务，缺范围或绑定冲突时不触碰队列', async t => {
  setProduction(t);
  const { capture, state, delivered } = fixture();
  capture.recordHumanCorrection('r', note, principal, annotation);
  const good = state.scope;
  for (const scope of [undefined, { mode: 'local' as const }, { mode: 'enterprise' as const, orgId: 'Org' }]) {
    state.scope = scope;
    await assert.rejects(capture.drainKnowledgeCaptureOutbox(), /KNOWLEDGE_SCOPE_UNAVAILABLE/);
  }
  state.scope = good;
  process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID = 'another';
  await assert.rejects(capture.drainKnowledgeCaptureOutbox(), /KNOWLEDGE_SCOPE_UNAVAILABLE/);
  assert.deepEqual(state.claimTenants, []);
  delete process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID;
  assert.equal((await capture.drainKnowledgeCaptureOutbox()).done, 1);
  assert.deepEqual(state.claimTenants, ['Org']);
  assert.deepEqual(state.runReads, ['Org', 'Org']);
  assert.deepEqual(state.sinkTenants, ['']);
  state.missingSource = true;
  assert.equal((await capture.drainKnowledgeCaptureOutbox()).retried, 1);
  assert.equal(delivered.length, 1);
});


test('企业审批拒绝自签、代办、旧版本和替换后的封存文件，拒绝审计只带错误码', t => {
  const { service, reviewer, sealRoot, audit, queue, octets, reviews, run } = sealedFixture(t);
  const request = service.requestReview('r', principal, note);
  const decide = (user: Principal) => service.recordReviewDecision(
    request.reviewId, 'APPROVED', note, request.revision, request.deliverable!.manifestDigest, user,
  );
  assert.throws(() => decide({ ...principal, role: 'qc' }), { code: 'REVIEWER_NOT_INDEPENDENT' });
  assert.throws(() => decide({ ...reviewer, role: 'admin' }), { code: 'PLATFORM_AUTHORIZATION_DENIED' });
  assert.throws(() => decide({ ...reviewer, kind: 'service' }), { code: 'RUN_REVIEW_ACCESS_DENIED' });
  const path = join(sealRoot, 'r', 'rules.xlsx');
  writeFileSync(path, Buffer.alloc(octets.length));
  assert.throws(() => decide(reviewer), { code: 'RUN_REVIEW_TARGET_MISMATCH' });
  writeFileSync(path, octets);
  const old = run.snapshot;
  run.snapshot = { ...old, revision: old.revision + 1 };
  assert.throws(() => decide(reviewer), { code: 'RUN_REVIEW_TARGET_MISMATCH' });
  run.snapshot = old;
  assert.equal(queue.length, 0);
  assert.equal(reviews.get(request.reviewId)?.state, 'REQUESTED');
  const refusals = audit.filter(row => row[1] === 'RUN_REVIEW_DECISION_DENIED');
  assert.equal(refusals.length, 4);
  assert.ok(refusals.every(row => Object.keys(row[3] as object).join() === 'code'));
  assert.ok(!JSON.stringify(audit).includes(note));
  assert.equal(decide(reviewer).reviewer, reviewer.actorId);
});

test('申请与批准分别绑定纠正集合，拒绝旧批准、过期名册和无受信目录的生产请求', t => {
  const { service, reviewer, reviews, policy, gate, run } = sealedFixture(t);
  const first = service.requestReview('r', principal);
  const decide = (row: ReviewRecord) => service.recordReviewDecision(
    row.reviewId, 'APPROVED', undefined, row.revision, row.deliverable!.manifestDigest, reviewer,
  );
  service.recordHumanCorrection('r', note, principal);
  assert.throws(() => decide(first), { code: 'RUN_REVIEW_TARGET_MISMATCH' });
  const second = service.requestReview('r', principal);
  assert.equal(reviews.get(first.reviewId)?.state, 'SUPERSEDED');
  assert.notEqual(first.clinical?.targetDigest, second.clinical?.targetDigest);
  assert.equal(decide(second).state, 'APPROVED');
  service.recordHumanCorrection('r', note, principal);
  assert.deepEqual(gate.approval(run), { corrected: true });
  policy.invalidate();
  assert.throws(() => service.requestReview('r', principal), { code: 'PLATFORM_PROJECT_ACCESS_DENIED' });
  service.setPolicy(new LocalOperatorPolicy());
  assert.throws(() => service.requestReview('r', principal), { code: 'RUN_REVIEW_ACCESS_DENIED' });
  assert.equal(reviews.size, 2);
});

test('已批准的当前版本只有在独立角色和实物证据同时有效时才能计入战绩', t => {
  const { service, reviewer, policy, gate, run, sealRoot, octets } = sealedFixture(t);
  const request = service.requestReview('r', principal);
  service.recordReviewDecision(request.reviewId, 'APPROVED', undefined, 1, request.deliverable!.manifestDigest, reviewer);
  assert.ok(gate.approval(run).receipt);
  const path = join(sealRoot, 'r', 'rules.xlsx');
  writeFileSync(path, Buffer.alloc(octets.length));
  assert.deepEqual(gate.approval(run), { corrected: false });
  writeFileSync(path, octets);
  assert.ok(gate.approval(run).receipt);
  policy.invalidate();
  assert.deepEqual(gate.approval(run), { corrected: false });
});
