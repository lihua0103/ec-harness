/** 企业成员个人授权不从客户端、全局岗位映射或无角色 operator 推断。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EnterpriseClinicalPolicy } from '../src/identity/enterprise-clinical-policy.js';
import { parseDirectorySnapshot } from '../src/identity/directory-membership.js';
import { AuthorizationError, LocalOperatorPolicy, type Principal } from '../src/policy.js';

const now = Date.parse('2026-12-01T12:00:00.000Z');
const at = (delta: number) => new Date(now + delta).toISOString();
const tenant = { orgId: 'org.test', region: 'CN' };
const user = (id: string, role: Principal['role']): Principal => ({
  ...tenant, actorId: 'user:' + id, kind: 'operator', role,
});
const reviewer = user('b', 'qc');
const writer = user('a', 'employee');
const member = (subjectId: string, role: string) => ({
  subjectId, state: 'active' as const, effectiveAt: at(-3000), expiresAt: at(8000), clinicalRoles: [role],
});
const snapshot = (delta = -1000) => ({
  ...tenant, source: 'corp', capturedAt: at(delta),
  projects: [
    { projectId: 'x', members: [member(writer.actorId, 'clinical.dm'), member(reviewer.actorId, 'clinical.qc')] },
    { projectId: 'y', members: [member(reviewer.actorId, 'clinical.dm')] },
  ],
});
const context = () => {
  let clock = now;
  const policy = new EnterpriseClinicalPolicy({ ...tenant, intervalMs: 5000, now: () => clock, allowedApps: ['listing'] });
  return { policy, advance: (ms: number) => { clock += ms; } };
};
const denied = (op: () => unknown) => assert.throws(op, AuthorizationError);

test('企业目录通过文件/HTTPS 共用的解析器保留岗位。读回结果与入参都无法改写授权', () => {
  const { policy } = context();
  const raw = snapshot();
  const parsed = parseDirectorySnapshot(JSON.stringify(raw));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, raw);
  denied(() => policy.authorize(reviewer, 'run.review', { projectId: 'x' }));
  policy.sync(parsed.value);
  raw.projects[0].members[0].clinicalRoles.push('clinical.qc');
  const grant = policy.clinicalGrant(reviewer, 'x');
  assert.deepEqual(grant, {
    ...tenant, subjectId: reviewer.actorId, projectId: 'x', clinicalRoles: ['clinical.qc'],
    source: 'corp', capturedAt: at(-1000), expiresAt: at(8000),
  });
  assert.ok(Object.isFrozen(grant) && Object.isFrozen(grant.clinicalRoles));
  assert.deepEqual(policy.visibleProjects(writer), ['x']);
  assert.deepEqual(policy.visibleProjects(reviewer), ['x', 'y']);
  assert.deepEqual(policy.visibleProjects(user('never', 'admin')), []);
  denied(() => policy.authorize(writer, 'work.read', { projectId: 'y' }));
  denied(() => policy.authorize(user('never', 'admin'), 'work.read', { projectId: 'x' }));
});

test('申请、决定和知识角色分离，拒绝隐式超级用户、代办和越过应用范围', () => {
  const { policy } = context();
  const raw = snapshot();
  policy.sync(raw);
  raw.projects[0].members[0].clinicalRoles.push('clinical.qc');
  for (const role of ['employee', 'pilot', 'admin'] as const) {
    policy.authorize(user('a', role), 'run.review.request', { projectId: 'x' });
    denied(() => policy.authorize(user('b', role), 'run.review', { projectId: 'x' }));
  }
  for (const role of ['qc', 'reviewer'] as const) {
    policy.authorize(user('b', role), 'run.review', { projectId: 'x', appId: 'listing' });
    denied(() => policy.authorize(user('a', role), 'run.review', { projectId: 'x' }));
    denied(() => policy.authorize(user('b', role), 'run.review', { projectId: 'y' }));
    denied(() => policy.authorize(user('b', role), 'run.review.request', { projectId: 'x' }));
  }
  denied(() => policy.authorize(reviewer, 'run.review', { projectId: 'x', appId: 'denied' }));
  denied(() => policy.authorize(reviewer, 'run.review'));
  denied(() => policy.authorize(writer, 'run.review.request'));
  denied(() => policy.authorize(reviewer, 'knowledge.review.accept'));
  for (const actor of [user('b', undefined), { ...reviewer, kind: 'service' as const },
    { ...reviewer, orgId: 'other' }, { ...reviewer, region: 'other' }, { ...reviewer, region: undefined }]) {
    denied(() => policy.clinicalGrant(actor, 'x'));
    denied(() => policy.authorize(actor, 'run.review', { projectId: 'x' }));
  }
  denied(() => policy.authorize(user('b', undefined), 'app.approve'));
  new LocalOperatorPolicy().authorize({ kind: 'operator', actorId: 'legacy' }, 'run.review.request');
  denied(() => new LocalOperatorPolicy().authorize(reviewer, 'run.review', { projectId: 'x' }));
});

test('快照过期、岗位到期、删除或撤权立即阻断，旧版、回滚及同版异内容不能恢复', () => {
  const { policy, advance } = context();
  policy.sync(snapshot());
  advance(8000);
  assert.deepEqual(policy.visibleProjects(reviewer), []);
  denied(() => policy.clinicalGrant(reviewer, 'x'));
  advance(1000);
  denied(() => policy.clinicalGrant(reviewer, 'x'));
  const next = context().policy;
  next.sync(snapshot());
  next.sync({ ...snapshot(-900), projects: [] });
  assert.deepEqual(next.visibleProjects(writer), []);
  for (const old of [snapshot(), snapshot(-900), snapshot(1), { ...snapshot(), source: 'replacement' }]) {
    assert.throws(() => next.sync(old));
    denied(() => next.clinicalGrant(writer, 'x'));
  }
  const revoked = snapshot(-500);
  next.sync({ ...revoked, projects: [{ projectId: 'x', members: [
    { subjectId: writer.actorId, state: 'revoked', effectiveAt: at(-500) },
  ] }] });
  denied(() => next.clinicalGrant(writer, 'x'));
  assert.throws(() => next.sync(snapshot(-400)));
  const fresh = snapshot(-100);
  fresh.projects[0].members[0].effectiveAt = at(-100);
  next.sync(fresh);
  next.sync(fresh);
  assert.deepEqual(next.visibleProjects(writer), ['x']);
  assert.throws(() => next.sync(snapshot(0), () => { throw new Error('transaction-failed'); }));
  denied(() => next.clinicalGrant(writer, 'x'));
});

test('企业目录拒绝区域、组织、时间、身份、岗位及项目歧义，失败不使用过去的快照', () => {
  const doc = snapshot(0);
  const first = doc.projects[0].members[0];
  const malformed = [
    { ...doc, orgId: 'different' }, { ...doc, region: 'US' },
    { ...doc, projects: [doc.projects[0], doc.projects[0]] },
    { ...doc, projects: [{ projectId: 'x', members: [first, first] }] },
    ...[
      { clinicalRoles: [] }, { clinicalRoles: ['clinical.dm', 'clinical.dm'] },
      { clinicalRoles: ['clinical.unknown'] }, { clinicalRoles: ['clinical.pv'] },
      { clinicalRoles: ['platform.validator'] }, { clinicalRoles: undefined },
      { subjectId: 'svc:writer' }, { effectiveAt: at(100) }, { expiresAt: undefined },
      { expiresAt: 'now' }, { effectiveAt: at(-2), expiresAt: at(-3) },
    ].map(change => ({ ...doc, projects: [{ projectId: 'x', members: [{ ...first, ...change }] }] })),
  ];
  for (const bad of malformed) {
    const { policy } = context();
    policy.sync(snapshot());
    assert.throws(() => policy.sync(bad));
    denied(() => policy.clinicalGrant(writer, 'x'));
  }
});

test('多个项目顺序加载期间撤销首项目岗位，清单不泄露先前取得的候选', async () => {
  const { ClinicalReviewBridge } = await import('../src/learning/clinical-review-authority.js');
  const { policy } = context();
  const before = snapshot();
  before.projects[1]!.members = [member('user:b', 'clinical.qc')];
  policy.sync(before);
  const asked: string[] = [];
  const access = {
    async reviewCandidates(_user: unknown, ctx: { projectId: string }) {
      asked.push(ctx.projectId);
      if (ctx.projectId === 'y') {
        const after = structuredClone(before);
        after.capturedAt = at(0);
        after.projects[0]!.members = [member('user:b', 'clinical.dm')];
        policy.sync(after);
      }
      return [{ candidateId: 'k', projectId: ctx.projectId, revision: 1 }];
    },
  } as unknown as import('@ec-clinical/platform-knowledge/access').KnowledgeAccess;
  const bridge = new ClinicalReviewBridge();
  await assert.rejects(bridge.candidates(policy, user('b', 'reviewer'), access), AuthorizationError);
  assert.deepEqual(asked, ['x', 'y']);
});
