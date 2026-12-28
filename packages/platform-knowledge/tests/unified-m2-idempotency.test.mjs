// 统一知识库 M2 幂等（V2.1 实施计划 M2）：重复投递同标识同内容摘要不产生重复修订、不覆盖新修订；
// 乱序/重试不会重复发布；不同内容必须显式 supersedes。全部为合成数据，经隔离 PostgreSQL 运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { KnowledgeService, createKnowledgeServiceServer, headerIdentityAuthenticator } from '../lib/index.js';

const tenant = { orgId: 'org-uk-m2', region: 'cn' };
const openService = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'uk-m2-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  t.after(() => { try { service.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true }); });
  return service;
};
const experience = (overrides = {}) => ({
  trigger: 'ZERO_HIT',
  originPluginId: 'dm-dvp',
  knowledgeType: 'METHOD',
  scopeCategory: 'GENERAL',
  topics: ['check-trigger-conditions'],
  applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
  fiveElements: {
    conclusion: '必填字段在确认值为空时应触发质疑并交由人工复核',
    reason: '保证关键字段完整可追溯',
    method: '按字段定义动态生成质疑逻辑并在交付前核对覆盖',
    applicability: ['字段可空性由方案参数配置时'],
    counterexample: ['不适用于派生字段的计算校验'],
  },
  source: { type: 'AUTO_INGEST', pointer: 'task:run-m2#dp-1', registeredBy: 'harness' },
  ...overrides,
});

test('M2 重复投递幂等：同内容不产生重复修订、不重复发布；不同内容必须 supersedes', (t) => {
  const service = openService(t);
  const runtime = service.unifiedRuntime({ tenant });
  const first = runtime.ingestExperience(experience({ knowledgeId: 'uk.m2.idem' }));
  assert.equal(first.status, 'INGESTED');
  assert.equal(first.duplicate, undefined);
  assert.equal(first.entry.revision, 1);
  const releaseAfterFirst = runtime.store.currentReleaseVersion(tenant);

  // 投递超时后重试：返回既有条目，不新增修订、不追加发布。
  const retry = runtime.ingestExperience(experience({ knowledgeId: 'uk.m2.idem' }));
  assert.equal(retry.status, 'INGESTED');
  assert.equal(retry.duplicate, true);
  assert.equal(retry.entry.revision, 1);
  assert.equal(runtime.store.latestRevisionNumber('uk.m2.idem', tenant), 1);
  assert.equal(runtime.store.currentReleaseVersion(tenant), releaseAfterFirst, '重试不得重复发布');
  assert.equal(runtime.activeEntryCount(), 1);

  // 不同内容沿用同标识：必须显式 supersedes，不得静默覆盖。
  assert.throws(
    () => runtime.ingestExperience(experience({
      knowledgeId: 'uk.m2.idem',
      fiveElements: { ...experience().fiveElements, conclusion: '不同结论不得静默覆盖既有修订' },
    })),
    /UNIFIED_REVISION_REQUIRES_SUPERSEDES/,
  );
  assert.equal(runtime.getEntry('uk.m2.idem', 1).content.conclusion, experience().fiveElements.conclusion, '既有修订未被覆盖');
});

test('M2 候选修订重投幂等：重复投递同一取代内容不产生重复候选；乱序重试不覆盖新修订', (t) => {
  const service = openService(t);
  const runtime = service.unifiedRuntime({ tenant });
  const v1 = runtime.ingestExperience(experience({ knowledgeId: 'uk.m2.cand' })).entry;
  const payload = experience({
    knowledgeId: 'uk.m2.cand',
    trigger: 'USER_CORRECTION',
    supersedes: { knowledgeId: v1.knowledgeId, revision: v1.revision },
    fiveElements: { ...experience().fiveElements, conclusion: '更正后的结论：必填字段为空时生成质疑并标记待人工确认' },
  });
  const first = runtime.ingestExperience(payload);
  assert.equal(first.status, 'INGESTED');
  assert.equal(first.entry.revision, 2);
  assert.equal(first.entry.status, 'CANDIDATE');
  // 重试同一取代请求：返回既有候选，不产生 revision 3。
  const retry = runtime.ingestExperience(payload);
  assert.equal(retry.status, 'INGESTED');
  assert.equal(retry.duplicate, true);
  assert.equal(retry.entry.revision, 2);
  assert.equal(runtime.store.latestRevisionNumber('uk.m2.cand', tenant), 2, '重试不得产生重复候选');
  // 旧版仍有效；乱序重试（再以 v1 为 supersedes 但不同内容）不得覆盖新候选。
  assert.equal(runtime.getEntry('uk.m2.cand', 1).status, 'ACTIVE');
  assert.throws(
    () => runtime.ingestExperience({
      ...payload,
      fiveElements: { ...payload.fiveElements, conclusion: '乱序到达的另一份不同结论' },
    }),
    /UNIFIED_SUPERSEDES_NOT_LATEST/,
  );
  assert.equal(runtime.getEntry('uk.m2.cand', 2).content.conclusion, payload.fiveElements.conclusion, '新候选未被乱序重试覆盖');
});

test('M2 零命中/无适用缺口登记幂等且不凭空生成规则', (t) => {
  const service = openService(t);
  const runtime = service.unifiedRuntime({ tenant });
  const first = runtime.reportGap({ runId: 'run-gap', decisionPointId: 'dp-1', trigger: 'ZERO_HIT' });
  assert.equal(first.duplicate, false);
  const again = runtime.reportGap({ runId: 'run-gap', decisionPointId: 'dp-1', trigger: 'ZERO_HIT' });
  assert.equal(again.duplicate, true);
  assert.equal(again.gapId, first.gapId);
  const noApplicable = runtime.reportGap({ runId: 'run-gap', decisionPointId: 'dp-1', trigger: 'NO_APPLICABLE_KNOWLEDGE' });
  assert.equal(noApplicable.duplicate, false);
  assert.equal(runtime.listGaps().length, 2);
  assert.equal(runtime.activeEntryCount(), 0, '缺口登记不凭空生成规则');
  assert.throws(() => runtime.reportGap({ runId: 'run-gap', trigger: 'OTHER' }), /UNIFIED_GAP_TRIGGER_INVALID/);
  assert.throws(() => runtime.reportGap({ trigger: 'ZERO_HIT' }), /UNIFIED_GAP_TARGET_REQUIRED/);
});

test('M2 验证回执：claims/coverage 覆盖校验、重复投递幂等、模型不得自报确认', (t) => {
  const service = openService(t);
  const runtime = service.unifiedRuntime({ tenant });
  const entry = runtime.ingestExperience(experience({ knowledgeId: 'uk.m2.receipt' })).entry;
  const receipt = {
    receiptDigest: 'b'.repeat(64), claims: ['claim-1'],
    coverage: [{ claim: 'claim-1', caseIds: ['p'] }], executorId: 'exec-1',
  };
  const base = {
    knowledgeId: entry.knowledgeId, revision: entry.revision, suiteId: 'suite-r', suiteVersion: '1',
    cases: [
      { id: 'p', group: 'positive', passed: true },
      { id: 'n', group: 'negative', passed: true },
      { id: 'b', group: 'boundary', passed: true },
    ],
    exitCode: 0, exitEvidence: 'exit:0', actor: { actorId: 'svc', kind: 'service' }, receipt,
  };
  assert.throws(
    () => runtime.applyValidationResult({ ...base, receipt: { ...receipt, coverage: [{ claim: 'claim-1', caseIds: ['missing'] }] } }),
    /UNIFIED_VALIDATION_RECEIPT_INCOMPLETE/,
  );
  assert.throws(
    () => runtime.applyValidationResult({ ...base, receipt: { ...receipt, receiptDigest: 'not-a-digest' } }),
    /UNIFIED_VALIDATION_RECEIPT_INVALID/,
  );
  assert.throws(
    () => runtime.applyValidationResult({ ...base, actor: { actorId: 'model', kind: 'agent' } }),
    /KNOWLEDGE_VALIDATION_ACTOR_FORBIDDEN/,
  );
  const passed = runtime.applyValidationResult(base);
  assert.equal(passed.outcome, 'PASSED');
  assert.equal(runtime.getEntry(entry.knowledgeId, entry.revision).confirmationState, 'VERIFIED');
  const records = runtime.store.listValidations(entry.knowledgeId, entry.revision, tenant);
  assert.equal(records.length, 1);
  assert.equal(records[0].validationScope.receiptDigest, 'b'.repeat(64));
  assert.deepEqual(records[0].validationScope.claims, ['claim-1']);
  // 重复投递同一回执：不重复记录、不重复晋升。
  const dup = runtime.applyValidationResult(base);
  assert.equal(dup.outcome, 'PASSED');
  assert.equal(runtime.store.listValidations(entry.knowledgeId, entry.revision, tenant).length, 1, '重复投递不产生重复验证记录');
});

test('M2 统一缺口 HTTP 路由：仅服务身份可登记，重复登记幂等，普通主体被拒', async (t) => {
  const service = openService(t);
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'svc-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;
  const call = async (kind, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/unified/gap`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', authorization: 'Bearer svc-token',
        'x-dsh-subject': 'service:control', 'x-dsh-kind': kind,
        'x-dsh-org': tenant.orgId, 'x-dsh-region': tenant.region,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, payload: await response.json() };
  };
  const denied = await call('operator', { runId: 'run-gap-http', decisionPointId: 'dp-1', trigger: 'ZERO_HIT' });
  assert.notEqual(denied.status, 200, '非服务身份不得登记统一缺口');
  const ok = await call('service', { runId: 'run-gap-http', decisionPointId: 'dp-1', trigger: 'ZERO_HIT' });
  assert.equal(ok.status, 200, JSON.stringify(ok.payload));
  assert.equal(ok.payload.result.duplicate, false);
  const dup = await call('service', { runId: 'run-gap-http', decisionPointId: 'dp-1', trigger: 'ZERO_HIT' });
  assert.equal(dup.status, 200, JSON.stringify(dup.payload));
  assert.equal(dup.payload.result.duplicate, true);
  assert.equal(dup.payload.result.gapId, ok.payload.result.gapId);
  assert.equal(service.sharedUnifiedRuntime(tenant).listGaps().length, 1);
});
