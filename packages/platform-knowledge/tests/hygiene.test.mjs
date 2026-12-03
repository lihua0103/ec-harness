// ADR-0005 D4：学习候选必须经平台卫生检查器（独立于种子精确目录）。
// 六类敏感内容（本地路径/UNC/邮箱/电话/身份证号/项目代号）在 plugin scope 一律拒绝且只回类别计数；
// PROJECT_CODE 只在跨项目可见的 plugin scope 拦截，project scope 不拦；干净抽象正常入库（CANDIDATE）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { abstractionText, createSensitiveContentHygieneChecker } from '../lib/index.js';
import { safeChecker } from './fixtures/safe-catalogue.mjs';

const checker = createSensitiveContentHygieneChecker();
/** 六类负例：值为原文，类别为对应 HygieneCategory。全部合成，不含真实数据。 */
const negatives = [
  ['C:\\Users\\x\\y', 'LOCAL_PATH'],
  ['\\\\server\\share', 'UNC_PATH'],
  ['a@b.co', 'EMAIL'],
  ['13812345678', 'PHONE'],
  ['110101199001011234', 'ID_NUMBER'],
  ['ABC-1234', 'PROJECT_CODE'],
];

const cleanAbstraction = () => ({
  applicability: ['Synthetic duplicate-row marking'],
  method: 'Mark each synthetic duplicate member by an explicit key without filtering other rows.',
  validationStrategy: 'narrow claim',
  limitations: ['Synthetic only; not a clinical claim.'],
  syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }],
  version: '1.0.0',
});

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-hygiene-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return {
    root,
    service,
    close: () => {
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const openCase = (service, projectId = 'PROJ-A') =>
  service.learningCaseOpen(
    { pluginId: 'p', projectId },
    { sourceEvent: { eventId: 'run-1', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-1' }, hypothesisKey: 'PENDING_ANALYSIS' },
  ).case.caseId;

test('checker unit: six categories reject in plugin scope with counts; clean text allows', () => {
  for (const [raw, category] of negatives) {
    const decision = checker({ knowledgeId: 'p.hygiene', text: `Synthetic fixture with ${raw} inside`, scope: 'plugin' });
    assert.equal(decision.decision, 'REJECT', `${category} 在 plugin scope 拦截`);
    assert.ok((decision.hits[category] ?? 0) >= 1, `${category} 计数 ≥ 1`);
  }
  const clean = checker({ knowledgeId: 'p.hygiene', text: abstractionText(cleanAbstraction()), scope: 'plugin' });
  assert.deepEqual(clean, { decision: 'ALLOW', hits: {} }, '干净抽象放行且无计数');
  // ICD-10 编码与 sha256 十六进制不是 PROJECT_CODE/ID_NUMBER（与 dm-dvp 扫描器同一负例口径）。
  const medical = checker({ knowledgeId: 'p.hygiene', text: 'ICD-10 E11.9 and sha256 3a7f2b91c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f3', scope: 'plugin' });
  assert.equal(medical.decision, 'ALLOW', 'ICD-10/摘要十六进制不命中');
});

test('checker unit: PROJECT_CODE only fatal in plugin scope, other five fatal in any scope', () => {
  const projectCode = 'ABC-1234';
  assert.equal(checker({ knowledgeId: 'p.x', text: projectCode, scope: 'project' }).decision, 'ALLOW', 'project scope 不拦 PROJECT_CODE');
  assert.equal(checker({ knowledgeId: 'p.x', text: projectCode, scope: 'plugin' }).decision, 'REJECT', 'plugin scope 拦 PROJECT_CODE');
  for (const [raw, category] of negatives.filter(([, c]) => c !== 'PROJECT_CODE')) {
    assert.equal(checker({ knowledgeId: 'p.x', text: raw, scope: 'project' }).decision, 'REJECT', `${category} 任何 scope 都拦`);
  }
});

test('captureSafeAbstract: each sensitive category yields NO_OUTPUT + HYGIENE_REJECTED with counts and no raw echo', () => {
  const { service, close } = makeService();
  try {
    const ctx = { pluginId: 'p', projectId: 'PROJ-A' };
    const caseId = openCase(service);
    let serial = 0;
    for (const [raw, category] of negatives) {
      const payload = {
        schemaVersion: 1,
        idempotencyKey: `12345678-1234-4abc-8${String(serial++).padStart(3, '0')}-abcabcabcabc`,
        sourceCaseId: caseId,
        abstraction: { ...cleanAbstraction(), method: `Mark duplicates using ${raw} as the synthetic key.` },
      };
      const result = service.captureSafeAbstract(ctx, payload);
      assert.equal(result.status, 'NO_OUTPUT', `${category} 不产出候选`);
      assert.equal(result.code, 'HYGIENE_REJECTED', `${category} 的拒绝码`);
      assert.ok(((result.hits ?? {})[category] ?? 0) >= 1, `${category} 计数 ≥ 1`);
      assert.equal(JSON.stringify(result).includes(raw), false, `${category} 响应不含命中原文`);
    }
    // 被拒的候选没有落库，个案仍 PENDING（失败关闭、无半个候选）。
    assert.equal(service.search(ctx, { states: ['CANDIDATE'] }).total, 0);
    assert.equal(service.learningCaseVisible(ctx, caseId).status, 'PENDING');
    // 干净抽象经同一入口正常入库：CANDIDATE，个案推进 PROPOSED 并回写提案回执。
    const accepted = service.captureSafeAbstract(ctx, { schemaVersion: 1, idempotencyKey: '12345678-1234-4abc-8999-abcabcabcabc', sourceCaseId: caseId, abstraction: cleanAbstraction() });
    assert.equal(accepted.status, 'DELIVERED');
    assert.equal(service.get(ctx, accepted.knowledgeId).state, 'CANDIDATE');
    const proposed = service.learningCaseVisible(ctx, caseId);
    assert.equal(proposed.status, 'PROPOSED');
    assert.equal(proposed.proposal.knowledgeId, accepted.knowledgeId);
    assert.equal(proposed.proposal.revision, accepted.revision);
    assert.ok(proposed.proposal.proposedAt);
    assert.ok(proposed.proposal.proposedBy);
  } finally {
    close();
  }
});
