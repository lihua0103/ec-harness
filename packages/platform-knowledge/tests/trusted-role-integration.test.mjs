// EL-08 集成自检：受信岗位检索收窄（活库 + 绑定快照）、模型自报拒绝、ARCH03 roleVersion
// 可缺不当匹配、零命中与错误可区分。全部用临时目录合成库；不读真实库、不发外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { digest } from '../src/schema.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';
import { authorizeAndNarrow, resolveTrustedRole, TrustedRoleError, TRUSTED_ROLE_MISMATCH } from '../src/retrieval/trusted-role.ts';
import { classifyRetrievalOutcome, RETRIEVAL_NO_HIT, RETRIEVAL_ERROR } from '../src/retrieval/outcome-codes.ts';

const CTX = { pluginId: 'p', orgId: 'acme', region: 'eu', projectId: 'prj-1' };

const setup = (roleOfCapture) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-trusted-role-'));
  const path = join(root, 'knowledge.sqlite');
  const refs = [];
  const writer = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    for (const [id, roleId] of roleOfCapture) {
      const ctx = roleId === undefined ? { ...CTX } : { ...CTX, roleId };
      const record = writer.capture(ctx, safeSeed(id));
      // 默认读取面排除 CANDIDATE（校验/激活前），固定快照消费按 ACTIVE 口径验收岗位收窄。
      writer['store'].setState(record.knowledgeId, record.revision, 'ACTIVE', { reason: 'test-seed-active' },
        { orgId: 'acme', region: 'eu' });
      refs.push({ knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest });
    }
  } finally {
    writer.close();
  }
  const service = new KnowledgeService(path);
  return { root, service, refs };
};

test('EL-08：绑定快照按随单受信岗位收窄（resolved.role），撤自报不存在', () => {
  const dmId = 'k-trusted-dm';
  const qcId = 'k-trusted-qc';
  const { root, service, refs } = setup([[dmId, 'clinical.dm'], [qcId, 'clinical.qc']]);
  const snapshot = {
    context: CTX,
    records: refs,
    snapshotDigest: digest({ context: CTX, records: refs }),
  };
  service.setRunBindingResolver(() => ({ snapshot, context: CTX, role: { roleId: 'clinical.dm' } }));
  try {
    const page = service.readPinned(CTX, { runId: 'run-role', pluginId: 'p' });
    assert.deepEqual(page.items.map((item) => item.knowledgeId), [dmId], '只返回受信岗位命中条目');
    assert.ok(page.roleFilter !== undefined, '岗位过滤元数据在场（可审计）');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('EL-08：searchPinnedForRun 内嵌快照分支同样按随单受信岗位收窄（与 readResolvedPinned 同口径）', () => {
  const dmId = 'k-runrole-dm';
  const qcId = 'k-runrole-qc';
  const { root, service, refs } = setup([[dmId, 'clinical.dm'], [qcId, 'clinical.qc']]);
  const snapshot = {
    context: CTX,
    records: refs,
    snapshotDigest: digest({ context: CTX, records: refs }),
  };
  service.setRunBindingResolver(() => ({ snapshot, context: CTX, role: { roleId: 'clinical.dm' } }));
  try {
    const page = service.searchPinnedForRun(CTX, 'run-runrole');
    assert.deepEqual(page.items.map((item) => item.knowledgeId), [dmId], '内嵌快照分支也按绑定 role 收窄');
    assert.ok(page.roleFilter !== undefined, '岗位过滤元数据在场（与 readResolvedPinned 同口径）');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('EL-08：绑定未声明岗位时不收窄（如实降级，不伪造共享）', () => {
  const aId = 'k-norole-a';
  const bId = 'k-norole-b';
  const { root, service, refs } = setup([[aId, 'clinical.dm'], [bId, 'clinical.qc']]);
  const snapshot = {
    context: CTX,
    records: refs,
    snapshotDigest: digest({ context: CTX, records: refs }),
  };
  service.setRunBindingResolver(() => ({ snapshot, context: CTX }));
  try {
    const page = service.readPinned(CTX, { runId: 'run-norole', pluginId: 'p' });
    assert.equal(page.items.length, 2, '无受信岗位声明 → 不按岗位收窄');
    assert.equal(page.roleFilter, undefined, '无岗位过滤元数据（不冒充已收窄）');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('EL-08：活库检索按受信 roleId 收窄并带元数据', () => {
  const dmId = 'k-live-dm';
  const qcId = 'k-live-qc';
  const { root, service } = setup([[dmId, 'clinical.dm'], [qcId, 'clinical.qc']]);
  try {
    const page = service.search(CTX, { roleId: 'clinical.dm' });
    assert.deepEqual(page.items.map((item) => item.knowledgeId), [dmId]);
    assert.ok(page.roleFilter !== undefined);
    const zero = service.search({ ...CTX, projectId: undefined }, { roleId: 'clinical.qc', query: 'absent-topic-xyz' });
    assert.ok(Array.isArray(zero.items) && zero.items.length === 0, '合法零命中是正常空数组结果');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('EL-08：请求自报岗位与受信值冲突即拒绝（TRUSTED_ROLE_MISMATCH，不采信自报）', () => {
  const trusted = {
    principal: { actorId: 'u1', orgId: 'acme', roleIds: ['clinical.dm'] },
    binding: { orgId: 'acme', projectId: 'prj-1', roleId: 'clinical.dm' },
    request: { roleId: 'clinical.admin', projectId: 'prj-1' },
  };
  assert.throws(() => resolveTrustedRole(trusted), (error) => {
    assert.ok(error instanceof TrustedRoleError);
    assert.equal(error.message, TRUSTED_ROLE_MISMATCH);
    assert.ok(error.audit.conflicts.some((c) => c.field === 'roleId'), '冲突字段被审计记录');
    return true;
  });
  const ok = resolveTrustedRole({
    principal: { actorId: 'u1', orgId: 'acme', roleIds: ['clinical.dm'] },
    binding: { orgId: 'acme', projectId: 'prj-1', roleId: 'clinical.dm' },
    request: { roleId: 'clinical.dm' },
  });
  assert.equal(ok.audit.decision, 'ACCEPTED');
  assert.ok(ok.audit.ignoredSelfReportedFields.includes('roleId'), '自报字段被记录并忽略，不作为授权依据');
});

test('ARCH03：roleVersion 可缺不当匹配——任一侧缺省不排除，两侧声明且不同才 VERSION_MISMATCH', () => {
  const baseContext = { orgId: 'acme', projectId: 'prj-1', roleId: 'clinical.dm', edcRevisions: [], authorized: true };
  const entry = { knowledgeId: 'k-arch03', roles: ['clinical.dm'], shared: true, orgId: 'acme', roleVersion: 'v2' };
  const missingCtx = authorizeAndNarrow({ context: baseContext, candidateEntries: [entry], env: {} });
  assert.equal(missingCtx.entries.length, 1, '受信上下文缺 roleVersion：不因缺字段排除');
  assert.ok(!missingCtx.excluded.some((e) => e.reason === 'VERSION_MISMATCH'));
  const mismatch = authorizeAndNarrow({
    context: { ...baseContext, roleVersion: 'v1' },
    candidateEntries: [entry],
    env: {},
  });
  assert.equal(mismatch.entries.length, 0);
  assert.ok(mismatch.excluded.some((e) => e.reason === 'VERSION_MISMATCH'), '两侧声明且不同才排除');
});

test('EL-08：零命中（KNOWLEDGE_NO_HIT）与错误（KNOWLEDGE_RETRIEVAL_ERROR）严格可区分', () => {
  const noHit = classifyRetrievalOutcome({ hits: [] });
  assert.equal(noHit.code, RETRIEVAL_NO_HIT);
  assert.equal(noHit.countedAsNoHit, true);
  assert.equal(noHit.alert, false);
  const error = classifyRetrievalOutcome({ hits: [], error: new Error('SERVICE_DOWN') });
  assert.equal(error.code, RETRIEVAL_ERROR);
  assert.equal(error.countedAsNoHit, false, '错误不得伪装成零命中');
  assert.equal(error.alert, true);
  const denied = classifyRetrievalOutcome({ hits: [{}], authorized: false });
  assert.equal(denied.hitCount, null, '无权限拒绝不泄露命中数');
  const malformed = classifyRetrievalOutcome({ hits: null });
  assert.equal(malformed.code, RETRIEVAL_ERROR, '响应畸形按错误处理而非零命中');
});
