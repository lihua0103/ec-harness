// KNW-22 回归（服务级）：readPinned 对已登记消费许可的修订要求消费身份，
// 拒绝明细随 consumptionDenials 返回；无许可记录的普通绑定修订照常返回且明细为空数组。
// 夹具：store 直写合成候选 + 业务裁定通道登记许可 + 发布清单/指针制造受众发布态 + 内嵌快照绑定。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, KnowledgeService, KnowledgeStore } from '../lib/index.js';

const bound = { pluginId: 'demo', orgId: 'acme', region: 'eu', projectId: 'project-a' };
const operator = { actorId: 'owner-1', kind: 'operator' };
const decisionSeed = {
  knowledgeId: 'k-bd-1', scope: 'project', pluginId: 'demo', projectId: 'project-a', orgId: 'acme', region: 'eu',
  kind: 'project_decision', title: '裁定', problemSignal: '信号', cause: '原因', method: '方法',
  scenarios: [], edc: [], topics: ['decision'], preconditions: ['前置'], notApplicable: [],
  counterexamples: ['反例'], sources: ['manual'], claims: ['claim-a'],
};
const plainSeed = {
  knowledgeId: 'k-plain', scope: 'project', pluginId: 'demo', projectId: 'project-a', orgId: 'acme', region: 'eu',
  kind: 'technical_method', title: '普通', problemSignal: '信号', cause: '原因', method: '方法',
  scenarios: [], edc: [], topics: ['method'], preconditions: ['前置'], notApplicable: [],
  counterexamples: ['反例'], sources: ['manual'],
};
const businessInput = (over = {}) => ({
  knowledgeId: 'k-bd-1',
  revision: 1,
  decisionRef: 'ticket-bd-1',
  purpose: 'audit-review',
  objectScope: ['project-a'],
  basis: ['ticket-basis-1'],
  reevaluateWhen: '2026-06-01',
  audience: ['user:a'],
  consumerRole: 'reviewer',
  region: 'eu',
  validUntil: '2026-12-31',
  ...over,
});

/** 合成库：业务裁定候选 + 普通 ACTIVE 修订 + 裁定修订的现行发布（受众发布态）；decide=false 时不登记许可。 */
const makeService = ({ decide = true } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-read-pinned-consumption-'));
  const path = join(root, 'knowledge.sqlite');
  const seeder = new KnowledgeStore(path);
  let decisionDigest;
  let plainDigest;
  try {
    decisionDigest = seeder.insert({ ...decisionSeed }, 0).contentDigest;
    plainDigest = seeder.insert({ ...plainSeed }, 0).contentDigest;
    seeder.setState('k-plain', 1, 'ACTIVE', { seeded: true });
    seeder.releaseInsert({
      releaseId: 'rel-1', pluginId: 'demo', orgId: 'acme', region: 'eu', audience: 'org:acme',
      entries: [{ knowledgeId: 'k-bd-1', revision: 1, contentDigest: decisionDigest }],
      manifestDigest: 'd'.repeat(64), approver: 'approver-1', state: 'CURRENT', createdAt: '2026-01-10T00:00:00.000Z',
    });
    seeder.releasePointerSwitch('demo', { orgId: 'acme', region: 'eu' }, 'rel-1', 'd'.repeat(64), 0);
  } finally {
    seeder.close();
  }
  const service = new KnowledgeService(path);
  service.setBusinessOwnerResolver((projectId) => (projectId === 'project-a' ? ['owner-1'] : undefined));
  if (decide) service.decideBusinessActivation(operator, businessInput());
  service.setRunBindingResolver(() => ({
    snapshot: {
      context: bound,
      records: [
        { knowledgeId: 'k-bd-1', revision: 1, contentDigest: decisionDigest },
        { knowledgeId: 'k-plain', revision: 1, contentDigest: plainDigest },
      ],
      snapshotDigest: digest({ context: bound, records: [
        { knowledgeId: 'k-bd-1', revision: 1, contentDigest: decisionDigest },
        { knowledgeId: 'k-plain', revision: 1, contentDigest: plainDigest },
      ] }),
    },
    context: bound,
  }));
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};
const read = (service, consumer) =>
  service.readPinned(bound, { runId: 'run-1', pluginId: 'demo', ...(consumer !== undefined ? { consumer } : {}) });

test('不带 consumer：已登记许可的修订不返回正文，denials 有一条 KNOWLEDGE_CONSUMER_REQUIRED', () => {
  const { service, close } = makeService();
  try {
    const result = read(service, undefined);
    assert.equal(result.items.some((row) => row.knowledgeId === 'k-bd-1'), false);
    assert.deepEqual(result.consumptionDenials, [{ knowledgeId: 'k-bd-1', revision: 1, code: 'KNOWLEDGE_CONSUMER_REQUIRED' }]);
    assert.equal(result.items.some((row) => row.knowledgeId === 'k-plain'), true, '无许可的普通修订不受影响');
  } finally {
    close();
  }
});

test('带匹配 consumer：裁定修订返回正文，consumptionDenials 为空数组', () => {
  const { service, close } = makeService();
  try {
    const result = read(service, { subject: 'user:a', role: 'reviewer', purpose: 'audit-review' });
    assert.equal(result.items.some((row) => row.knowledgeId === 'k-bd-1'), true);
    assert.deepEqual(result.consumptionDenials, []);
  } finally {
    close();
  }
});

test('用途不符：不返回且拒绝码为 PURPOSE_NOT_LICENSED', () => {
  const { service, close } = makeService();
  try {
    const result = read(service, { subject: 'user:a', role: 'reviewer', purpose: 'other-purpose' });
    assert.equal(result.items.some((row) => row.knowledgeId === 'k-bd-1'), false);
    assert.deepEqual(result.consumptionDenials, [{ knowledgeId: 'k-bd-1', revision: 1, code: 'KNOWLEDGE_PURPOSE_NOT_LICENSED' }]);
    assert.equal(result.items.some((row) => row.knowledgeId === 'k-plain'), true);
  } finally {
    close();
  }
});

test('没有许可记录的普通绑定修订照常返回且 consumptionDenials 为空数组', () => {
  const { service, close } = makeService({ decide: false });
  try {
    const result = service.readPinned(bound, { runId: 'run-1', pluginId: 'demo' });
    const plain = result.items.find((row) => row.knowledgeId === 'k-plain');
    assert.ok(plain, '普通修订照常返回');
    assert.deepEqual(result.consumptionDenials, []);
  } finally {
    close();
  }
});
