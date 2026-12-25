// DEV-01 回归：capture_safe 在默认 hygiene 装配 + topicVocabulary 下也必须拦截真实项目信息/数据
// （中文项目名/代号、方案编号、日期、凭据、中心、受试者/患者信息、真实计数），拒绝时不落候选、
// 不回显敏感原文；自动验收共用同一套规则（hygiene.ts 单一事实源）。
// 同时验证通用 EDC 类型/分期/抽象方法表述不被误拒。全部使用合成字符串与临时库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { createSensitiveContentHygieneChecker, hasRealDataMarkers } from '../src/hygiene.ts';
import { createAutoKnowledgeValidatorFactory } from '../src/auto-validation.ts';

const context = { pluginId: 'synthetic', orgId: 'org-synthetic', region: 'region-synthetic', projectId: 'project-synthetic' };
const operator = { ...context, actorId: 'operator-synthetic', kind: 'operator' };

/** 默认装配：不传 hygieneChecker（即默认 createSensitiveContentHygieneChecker），仅配置受控词表，
 *  复现生产默认 topicVocabulary 装配下 capture_safe 放行中文真实项目信息的问题。 */
function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pk-realdata-hygiene-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {
    topicVocabulary: new Set(['visit-design', 'retrieval']),
    ...options,
  });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  return service;
}

const openCase = (service, eventId) => service.learningCaseOpen(context, {
  sourceEvent: { eventId, contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: eventId },
  hypothesisKey: 'PENDING_ANALYSIS',
}).case.caseId;

const payload = (caseId, method, overrides = {}) => ({
  schemaVersion: 1,
  idempotencyKey: randomUUID(),
  sourceCaseId: caseId,
  topics: ['visit-design'],
  abstraction: {
    applicability: ['Synthetic visit mapping'],
    method,
    validationStrategy: 'Synthetic visit mapping claim',
    limitations: ['Synthetic only'],
    syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
    version: '1.0.0',
  },
  ...overrides,
});

const candidateCount = (service) => service.reviewCandidates(operator, context).length;

test('capture_safe 默认装配+topicVocabulary：中文真实项目名/日期/凭据/中心/受试者/计数全部拒绝且不落库', (t) => {
  const service = fixture(t);
  const leaks = [
    ['中文项目名称', '项目名称：星辰计划 访视映射规则', 'LABELED_ID_ZH', ['星辰计划']],
    ['中文项目代号', '项目代号：星辰计划 访视映射规则', 'LABELED_ID_ZH', ['星辰计划']],
    ['方案编号', '方案编号：S-2024-001 访视映射规则', 'LABELED_ID_ZH', ['S-2024-001']],
    ['中文日期', '访视窗口按 2024年3月15日 计算', 'DATE', ['2024年3月15日']],
    ['斜杠日期', '访视窗口按 2024/3/5 计算', 'DATE', ['2024/3/5']],
    ['短横日期与英文凭据', 'Review 2024-03-15 export with password=syntheticpw1', 'DATE', ['2024-03-15', 'syntheticpw1']],
    ['中文凭据-密码', '使用密码：synthpass123 访问接口', 'CREDENTIAL', ['synthpass123']],
    ['中文凭据-密钥', '调用接口时使用密钥：synthkey456', 'CREDENTIAL', ['synthkey456']],
    ['中心编号', '中心编号：BJ-01 的访视映射规则', 'LABELED_ID_ZH', ['BJ-01']],
    ['中心名称', '研究中心：北京样例医院 的访视映射规则', 'SITE_ZH', ['北京样例医院']],
    ['受试者编号', '受试者编号：SUBJ-001 的访视映射规则', 'SUBJECT_ID', ['SUBJ-001']],
    ['患者姓名', '患者姓名：样例姓名 的记录核对规则', 'LABELED_ID_ZH', ['样例姓名']],
    ['真实计数', '汇总 120 例患者 与 3 个中心 的访视映射', 'REAL_COUNT_ZH', ['120 例患者', '3 个中心']],
    ['英文计数', 'Summarize 120 patients from 3 centers for the check', 'REAL_COUNT', ['120 patients']],
    ['英文受试者与中心', 'Reconcile subject SUBJ-001 lab result at site 07', 'SUBJECT_ID', ['SUBJ-001']],
    ['英文方案号', 'Protocol XYZ-2024-001 visit window mapping', 'PROJECT_CODE', ['XYZ-2024-001']],
  ];
  leaks.forEach(([label, method, expectedCategory, secrets], index) => {
    const caseId = openCase(service, `run-leak-${index}`);
    const result = service.captureSafeAbstract(context, payload(caseId, method));
    assert.equal(result.status, 'NO_OUTPUT', `${label}: 不产出候选`);
    assert.equal(result.code, 'HYGIENE_REJECTED', `${label}: 拒绝码`);
    assert.ok(((result.hits ?? {})[expectedCategory] ?? 0) >= 1, `${label}: ${expectedCategory} 计数 ≥ 1`);
    const serialized = JSON.stringify(result);
    for (const secret of secrets) assert.equal(serialized.includes(secret), false, `${label}: 响应不得回显 ${secret}`);
    assert.equal(service.learningCaseVisible(context, caseId).status, 'PENDING', `${label}: 个案保持 PENDING`);
  });
  assert.equal(candidateCount(service), 0, 'candidates 计数为 0');
  assert.equal(service.search(context, { states: ['CANDIDATE'] }).total, 0, '检索面无候选');
});

test('capture_safe 默认装配：通用 EDC/分期/方法表述（Rave EDC、III期、第 2 次访视）仍可交付', (t) => {
  const service = fixture(t);
  const compliant = [
    payload(openCase(service, 'run-clean-edc'), '按访视映射规则处理第 2 次访视', {
      title: 'EDC 系统类型：Rave 的访视映射规则',
      abstraction: {
        applicability: ['EDC 系统类型：Rave', 'III期', 'Rave EDC'],
        method: '按访视映射规则处理第 2 次访视',
        validationStrategy: 'EDC 系统类型：Rave 的访视映射规则，III期适用',
        limitations: ['不适用于非 Rave EDC 的访视映射'],
        syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
        version: '1.0.0',
      },
    }),
    payload(openCase(service, 'run-clean-method'), '按访视映射规则处理', {
      abstraction: {
        applicability: ['通用 EDC 访视映射方法'],
        method: '按访视映射规则处理',
        validationStrategy: '通用方法在合成输入上输出一致',
        limitations: ['仅为抽象方法说明'],
        syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
        version: '1.0.0',
      },
    }),
  ];
  for (const input of compliant) {
    const delivered = service.captureSafeAbstract(context, input);
    assert.equal(delivered.status, 'DELIVERED', JSON.stringify(delivered));
    assert.equal(service.get(context, delivered.knowledgeId).state, 'CANDIDATE');
    assert.equal(service.learningCaseVisible(context, input.sourceCaseId).status, 'PROPOSED');
  }
  assert.equal(candidateCount(service), 2, '合规候选正常落库');
});

test('默认卫生检查器与自动验收共用同一套真实项目信息/数据规则（不误拒合规样例）', async () => {
  const checker = createSensitiveContentHygieneChecker();
  const rejects = [
    ['项目名称：星辰计划 访视映射规则', 'LABELED_ID_ZH'],
    ['中心编号：07', 'LABELED_ID_ZH'],
    ['研究中心：北京样例医院', 'SITE_ZH'],
    ['受试者编号：SUBJ-001', 'SUBJECT_ID'],
    ['2024/3/5', 'DATE'],
    ['2024年3月15日', 'DATE'],
    ['密码：synthpass123', 'CREDENTIAL'],
    ['120 例患者', 'REAL_COUNT_ZH'],
    ['120 patients', 'REAL_COUNT'],
  ];
  for (const [text, category] of rejects) {
    const verdict = checker({ knowledgeId: 'synthetic.fixture', text, scope: 'plugin' });
    assert.equal(verdict.decision, 'REJECT', `拦截 ${text}`);
    assert.ok((verdict.hits[category] ?? 0) >= 1, `${text} → ${category}`);
    assert.equal(hasRealDataMarkers(text), true, `${text} 命中共享真实数据规则`);
  }
  // 真实项目信息在 project scope 同样拦截（不属于任何项目）。
  assert.equal(checker({ knowledgeId: 'synthetic.fixture', text: '项目名称：星辰计划', scope: 'project' }).decision, 'REJECT');
  const allows = ['Rave EDC', 'III期', '多中心 3 期临床试验', '第 2 次访视', '按访视映射规则处理', 'EDC 系统类型：Rave'];
  for (const text of allows) {
    assert.deepEqual(checker({ knowledgeId: 'synthetic.fixture', text, scope: 'plugin' }), { decision: 'ALLOW', hits: {} }, `不误拒 ${text}`);
    assert.equal(hasRealDataMarkers(text), false, `${text} 不命中共享真实数据规则`);
  }
  // 自动验收 negative 用例与 capture_safe 同规则：泄漏候选失败、合规候选通过。
  const factory = createAutoKnowledgeValidatorFactory();
  const draft = (knowledgeId, method) => ({
    knowledgeId, scope: 'plugin', pluginId: 'synthetic', kind: 'technical_method',
    title: 'Synthetic candidate', problemSignal: 'Synthetic problem signal', cause: 'Synthetic cause',
    method, scenarios: [], edc: [], topics: ['visit-design'], preconditions: ['Synthetic precondition'],
    notApplicable: [], counterexamples: [JSON.stringify({ input: 'alpha', expected: 'alpha' })],
    sources: ['safe-abstraction/synthetic-cases'], claims: ['Synthetic visit mapping claim'],
  });
  const leakSuite = factory(draft('synthetic.auto-leak', '项目名称：星辰计划 访视映射规则'));
  const cleanSuite = factory(draft('synthetic.auto-clean', '按访视映射规则处理第 2 次访视'));
  if (!leakSuite || !cleanSuite) throw new Error('factory returned undefined suite');
  const negativeCase = { id: 'auto-hygiene', group: 'negative', input: { check: 'hygiene' }, expected: true };
  assert.equal(await leakSuite.execute(draft('synthetic.auto-leak', '项目名称：星辰计划 访视映射规则'), negativeCase), false);
  assert.equal(await cleanSuite.execute(draft('synthetic.auto-clean', '按访视映射规则处理第 2 次访视'), negativeCase), true);
});
