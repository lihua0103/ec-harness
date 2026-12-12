/** 原生会话治理（ADR-0014 §5）：平台侧主体撤权登记、撤权联动在途处置与治理拒绝专项审计。
 *  走公开 service 面与 HTTP 面观察事实；库落 $TEMP 临时目录，用例结束即删。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { AuditEntry } from '../src/store.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const admin: Principal = { actorId: 'op-admin', kind: 'operator' };
const subject: Principal = { actorId: 'emp-1', kind: 'operator' };
const digest = 'b'.repeat(64);

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const auditsFor = (service: PlatformControlService, target: string): AuditEntry[] =>
  service.auditExport(admin, { target }).lines.map((line) => JSON.parse(line) as AuditEntry);

const submissionStateOf = (service: PlatformControlService, workId: string, submissionId: string): string | undefined =>
  service.submissionsForWork(workId, admin).find((submission) => submission.submissionId === submissionId)?.state;

const actionsOf = (audits: AuditEntry[]): string[] => audits.map((entry) => entry.action);

/** 一套真实服务：注册应用 + 默认发布；域、工作、绑定按用例需要再建。 */
const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-session-governance-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  service.registerApp(draft(), admin);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, admin);
  return { root, service };
};

/** 给主体建「域 + 工作 + primary 绑定」的最小在途上下文，返回域名与工作。 */
const bindContext = (service: PlatformControlService, who: Principal) => {
  const domain = service.registerDomain({ owner: `owner:${admin.actorId}`, kind: 'local', capabilities: [] }, admin);
  const work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '治理工作' }, admin);
  service.bindWorkSession(
    { workId: work.workId, domainId: domain.domainId, sessionId: `session-${who.actorId}`, releaseDigest: digest },
    admin,
  );
  return { domain, work };
};

test('未登记主体默认放行：bind、submit、ack、consume 照常', async () => {
  const { root, service } = await setup();
  try {
    const { domain, work } = bindContext(service, admin);
    const submission = service.recordSubmission(
      { workId: work.workId, domainId: domain.domainId, sessionId: `session-${admin.actorId}`, requestId: 'req-1', submittedBy: admin.actorId, input: { text: 'go' } },
      admin,
    );
    assert.equal(submission.state, 'RECORDED');
    const accepted = service.acknowledgeSubmission(submission.submissionId, 'native-receipt-1', admin);
    assert.equal(accepted.state, 'ACCEPTED');
    const consumed = service.consumeSubmission(submission.submissionId, admin);
    assert.equal(consumed.state, 'CONSUMED');
    // 治理清单为空：没有登记行不代表有 ACTIVE 行。
    assert.deepEqual(service.sessionGovernanceSubjects(admin), []);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('撤权后 bind/submit/ack/consume 全部被拒，且每次拒绝都留 SESSION_GOVERNANCE_DENIED 审计', async () => {
  const { root, service } = await setup();
  try {
    const { domain, work } = bindContext(service, subject);
    // 撤权前 op 侧留一条可推进的提交（供 ack/consume 的拒绝路径）。
    const opSubmission = service.recordSubmission(
      { workId: work.workId, domainId: domain.domainId, sessionId: `session-${subject.actorId}`, requestId: 'req-op-1', submittedBy: admin.actorId, input: { text: 'op' } },
      admin,
    );
    const revoked = service.revokeSessionSubject(subject.actorId, '身份源事后追认期间冻结', undefined, admin);
    assert.equal(revoked.state, 'REVOKED');
    assert.equal(revoked.revision, 1);

    assert.throws(
      () => service.bindWorkSession(
        { workId: work.workId, domainId: domain.domainId, sessionId: 'session-new', releaseDigest: digest },
        subject,
      ),
      isPlatformError('SESSION_SUBJECT_REVOKED'),
    );
    assert.throws(
      () => service.recordSubmission(
        { workId: work.workId, domainId: domain.domainId, sessionId: `session-${subject.actorId}`, requestId: 'req-2', submittedBy: subject.actorId, input: {} },
        subject,
      ),
      isPlatformError('SESSION_SUBJECT_REVOKED'),
    );
    assert.throws(
      () => service.acknowledgeSubmission(opSubmission.submissionId, 'receipt', subject),
      isPlatformError('SESSION_SUBJECT_REVOKED'),
    );
    assert.throws(
      () => service.consumeSubmission(opSubmission.submissionId, subject),
      isPlatformError('SESSION_SUBJECT_REVOKED'),
    );

    const actions = actionsOf(auditsFor(service, subject.actorId));
    assert.equal(actions.filter((action) => action === 'SESSION_GOVERNANCE_DENIED').length, 4);
    const denied = auditsFor(service, subject.actorId).find((entry) => entry.action === 'SESSION_GOVERNANCE_DENIED')!;
    assert.equal((denied.details as Record<string, unknown>).action, 'binding.bind');
    // 治理动作本身有审计：一条 SESSION_SUBJECT_REVOKED，target 即主体。
    assert.ok(actions.includes('SESSION_SUBJECT_REVOKED'));
    // 被拒的动作没有副作用：op 的提交未被 subject 推进。
    assert.equal(submissionStateOf(service, work.workId, opSubmission.submissionId), 'RECORDED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('撤权联动在途处置：RECORDED 当场落 REJECTED，ACCEPTED 不改写但影响计数入审计', async () => {
  const { root, service } = await setup();
  try {
    const { domain, work } = bindContext(service, subject);
    const recorded = service.recordSubmission(
      { workId: work.workId, domainId: domain.domainId, sessionId: `session-${subject.actorId}`, requestId: 'req-r', submittedBy: subject.actorId, input: { text: 'in flight' } },
      subject,
    );
    const accepted = service.recordSubmission(
      { workId: work.workId, domainId: domain.domainId, sessionId: `session-${subject.actorId}`, requestId: 'req-a', submittedBy: subject.actorId, input: { text: 'accepted' } },
      subject,
    );
    service.acknowledgeSubmission(accepted.submissionId, 'native-receipt-2', admin);

    service.revokeSessionSubject(subject.actorId, '撤权联动', undefined, admin);
    assert.equal(submissionStateOf(service, work.workId, recorded.submissionId), 'REJECTED');
    assert.equal(submissionStateOf(service, work.workId, accepted.submissionId), 'ACCEPTED');

    // 联动审计：RECORDED→REJECTED 有专项行；撤权审计带影响计数。
    const rejection = auditsFor(service, work.workId).find((entry) => entry.action === 'SESSION_SUBMISSION_REVOKED');
    assert.ok(rejection);
    assert.deepEqual(rejection.details, {
      submissionId: recorded.submissionId, subjectId: subject.actorId, from: 'RECORDED', to: 'REJECTED',
    });
    const revokeAudit = auditsFor(service, subject.actorId).find((entry) => entry.action === 'SESSION_SUBJECT_REVOKED')!;
    assert.deepEqual((revokeAudit.details as Record<string, unknown>).discardedSubmissions, 1);
    assert.deepEqual((revokeAudit.details as Record<string, unknown>).untouchedSubmissions, { ACCEPTED: 1 });
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('reinstate 恢复后动作放行；未登记主体恢复报 NOT_FOUND；已 ACTIVE 幂等返回', async () => {
  const { root, service } = await setup();
  try {
    const { domain, work } = bindContext(service, subject);
    const revoked = service.revokeSessionSubject(subject.actorId, '临时冻结', undefined, admin);
    assert.throws(
      () => service.bindWorkSession(
        { workId: work.workId, domainId: domain.domainId, sessionId: 'session-again', releaseDigest: digest },
        subject,
      ),
      isPlatformError('SESSION_SUBJECT_REVOKED'),
    );
    assert.throws(
      () => service.reinstateSessionSubject('nobody-1', 1, admin),
      isPlatformError('GOVERNED_SUBJECT_NOT_FOUND'),
    );
    const reinstated = service.reinstateSessionSubject(subject.actorId, revoked.revision, admin);
    assert.equal(reinstated.state, 'ACTIVE');
    assert.equal(reinstated.revision, revoked.revision + 1);
    const bound = service.bindWorkSession(
      { workId: work.workId, domainId: domain.domainId, sessionId: 'session-again', releaseDigest: digest },
      subject,
    );
    // 第二个 primary 绑定把旧 primary 降级为 reopened，新绑定本身是 primary。
    assert.equal(bound.relation, 'primary');
    // 已 ACTIVE 再恢复：幂等原样返回，不抬修订号。
    const again = service.reinstateSessionSubject(subject.actorId, reinstated.revision, admin);
    assert.equal(again.revision, reinstated.revision);
    assert.ok(actionsOf(auditsFor(service, subject.actorId)).includes('SESSION_SUBJECT_REINSTATED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('修订号过期：过期 expectedRevision 被拒且零写入', async () => {
  const { root, service } = await setup();
  try {
    service.revokeSessionSubject(subject.actorId, '第一次', undefined, admin);
    assert.throws(
      () => service.revokeSessionSubject(subject.actorId, '过期写', 99, admin),
      isPlatformError('GOVERNED_SUBJECT_REVISION_STALE'),
    );
    // CAS 失败后状态未变，正确的期望修订号仍可写。
    const record = service.sessionGovernanceSubject(subject.actorId, admin);
    assert.equal(record.revision, 1);
    assert.equal(record.state, 'REVOKED');
    const second = service.revokeSessionSubject(subject.actorId, '第二次', 1, admin);
    assert.equal(second.revision, 2);
    // 恢复同样按修订号 CAS。
    assert.throws(
      () => service.reinstateSessionSubject(subject.actorId, 1, admin),
      isPlatformError('GOVERNED_SUBJECT_REVISION_STALE'),
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP 面：撤销/恢复/清单路由可用，治理拒绝映射 403', async () => {
  const { root, service } = await setup();
  let current = admin;
  const api = await startWorkbenchServer({ service, authenticate: () => current });
  try {
    const { domain, work } = bindContext(service, subject);
    const revoked = await call(api, 'POST', '/api/session-governance/revocations', {
      subjectId: subject.actorId, reason: 'HTTP 撤权',
    });
    assert.equal(revoked.status, 201);
    assert.equal(revoked.body.state, 'REVOKED');

    const listed = await call(api, 'GET', '/api/session-governance/subjects');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.items.length, 1);
    assert.equal(listed.body.items[0].subjectId, subject.actorId);

    const single = await call(api, 'GET', `/api/session-governance/subjects/${subject.actorId}`);
    assert.equal(single.status, 200);
    assert.equal(single.body.subject.reason, 'HTTP 撤权');

    // 被撤权主体亲自绑定：403 + 稳定码。
    current = subject;
    const denied = await call(api, 'POST', `/api/works/${work.workId}/bindings`, {
      domainId: domain.domainId, sessionId: 'session-http-2', releaseDigest: digest,
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'SESSION_SUBJECT_REVOKED');
    current = admin;

    const reinstated = await call(api, 'POST', '/api/session-governance/reinstate', {
      subjectId: subject.actorId, expectedRevision: revoked.body.revision,
    });
    assert.equal(reinstated.status, 200);
    assert.equal(reinstated.body.state, 'ACTIVE');

    current = subject;
    const allowed = await call(api, 'POST', `/api/works/${work.workId}/bindings`, {
      domainId: domain.domainId, sessionId: 'session-http-3', releaseDigest: digest,
    });
    assert.equal(allowed.status, 201);
    assert.equal(allowed.body.relation, 'primary');
    assert.equal(allowed.body.domainId, domain.domainId);
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

const call = async (api: RunningWorkbenchApi, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};
