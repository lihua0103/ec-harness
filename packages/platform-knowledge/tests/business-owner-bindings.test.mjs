// KNW-11 回归：具名业务负责人绑定通道——登记/按用途查询/撤销、裁定通道按绑定放行、
// 无负责人或用途不匹配即待裁定、非 operator 不可登记。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';

const operator = { actorId: 'owner-1', kind: 'operator' };
const agent = { actorId: 'agent-1', kind: 'agent' };
const ctx = { pluginId: 'demo', orgId: 'acme', region: 'eu', projectId: 'project-a' };
const decision = (over = {}) => ({
  knowledgeId: 'knw-bd',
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

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-business-owners-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'));
  return { service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const seedDecision = (service) => {
  const store = new KnowledgeStore(service.storePath);
  try {
    store.insert(
      {
        knowledgeId: 'knw-bd', scope: 'project', pluginId: 'demo', projectId: 'project-a',
        kind: 'project_decision', title: '裁定', problemSignal: '信号', cause: '原因', method: '方法',
        scenarios: [], edc: [], topics: ['decision'], preconditions: ['前置'], notApplicable: [],
        counterexamples: ['反例'], sources: ['manual'], claims: ['claim-a'],
      },
      0,
    );
  } finally {
    store.close();
  }
};

test('登记后可查：按项目+用途命中，其他用途/项目无负责人', () => {
  const { service, close } = makeService();
  try {
    const binding = service.bindBusinessOwner(operator, {
      projectId: 'project-a', owner: 'owner-1', purpose: 'audit-review', region: 'eu',
    });
    assert.equal(binding.boundBy, 'owner-1');
    assert.equal(binding.owner, 'owner-1');
    const probe = new KnowledgeStore(service.storePath);
    try {
      assert.deepEqual(probe.businessOwners.ownersFor('project-a', 'audit-review'), ['owner-1']);
      assert.equal(probe.businessOwners.ownersFor('project-a', 'other-purpose'), undefined);
      assert.equal(probe.businessOwners.ownersFor('project-b', 'audit-review'), undefined);
    } finally {
      probe.close();
    }
    assert.deepEqual(
      service.businessOwnerBindings(operator, { projectId: 'project-a', purpose: 'audit-review' }).map((row) => row.owner),
      ['owner-1'],
    );
  } finally {
    close();
  }
});

test('有绑定即可走 A1 业务裁定；项目级绑定（无用途）对所有用途生效', () => {
  const { service, close } = makeService();
  try {
    seedDecision(service);
    service.bindBusinessOwner(operator, { projectId: 'project-a', owner: 'owner-1' });
    const result = service.decideBusinessActivation(operator, decision());
    assert.equal(result.lifecycle, 'ACTIVE');
    assert.equal(result.decidedBy, 'owner-1');
  } finally {
    close();
  }
});

test('无负责人即待裁定：抛 OWNER_MISSING 并留待裁定痕迹，不写裁定/许可', () => {
  const { service, close } = makeService();
  try {
    seedDecision(service);
    assert.throws(
      () => service.decideBusinessActivation(operator, decision()),
      (error) => error.message === 'KNOWLEDGE_BUSINESS_OWNER_MISSING',
    );
    assert.equal(service.get(ctx, 'knw-bd').state, 'CANDIDATE');
    const pending = service.events(ctx, 'knw-bd').items.find((item) => item.operation === 'BUSINESS_DECISION_PENDING');
    assert.ok(pending, '必须留待裁定痕迹');
    const probe = new KnowledgeStore(service.storePath);
    try {
      assert.equal(probe.consumption.licenseList('knw-bd', 1).length, 0, '待裁定不得登记许可');
    } finally {
      probe.close();
    }
  } finally {
    close();
  }
});

test('绑定用途不匹配仍待裁定；撤销后不再放行', () => {
  const { service, close } = makeService();
  try {
    seedDecision(service);
    service.bindBusinessOwner(operator, { projectId: 'project-a', owner: 'owner-1', purpose: 'clinical-review' });
    assert.throws(
      () => service.decideBusinessActivation(operator, decision()),
      (error) => error.message === 'KNOWLEDGE_BUSINESS_OWNER_MISSING',
    );
    const store = new KnowledgeStore(service.storePath);
    try {
      assert.equal(store.businessOwners.revoke('project-a', 'owner-1', 'clinical-review', new Date().toISOString()), true);
      assert.equal(store.businessOwners.ownersFor('project-a', 'clinical-review'), undefined);
    } finally {
      store.close();
    }
  } finally {
    close();
  }
});

test('非 operator 不能登记；agent 不能查询', () => {
  const { service, close } = makeService();
  try {
    assert.throws(
      () => service.bindBusinessOwner(agent, { projectId: 'project-a', owner: 'agent-1' }),
      (error) => error.message === 'KNOWLEDGE_BUSINESS_OWNER_FORBIDDEN',
    );
    assert.throws(
      () => service.businessOwnerBindings(agent),
      (error) => error.message === 'KNOWLEDGE_BUSINESS_OWNER_FORBIDDEN',
    );
  } finally {
    close();
  }
});
