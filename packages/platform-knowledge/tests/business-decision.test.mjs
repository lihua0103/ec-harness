// KNW-11 回归：业务裁定通道——operator/负责人双闸、project_decision 适用性、请求字段闸、
// 负责人缺失待裁定、A1 决定包、激活留痕（三摘要 + decisionRef）、按受众登记消费许可与幂等重裁。
// 端口判定用内存假端口，落库行为用合成 KnowledgeService 临时库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyBusinessDecision } from '../lib/consumption/business-decision.js';
import { KnowledgeService } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';

const operator = { actorId: 'owner-1', kind: 'operator' };
const record = {
  knowledgeId: 'knw-bd', revision: 1, state: 'CANDIDATE', kind: 'project_decision', projectId: 'project-a',
  claims: ['claim-a'], title: '裁定', problemSignal: '信号', cause: '原因', method: '方法',
};
const input = (over = {}) => ({
  knowledgeId: 'knw-bd',
  revision: 1,
  decisionRef: 'ticket-bd-1',
  purpose: 'audit-review',
  objectScope: ['project-a'],
  basis: ['ticket-basis-1'],
  reevaluateWhen: '2026-06-01',
  audience: ['user:a', 'user:b'],
  consumerRole: 'reviewer',
  region: 'eu',
  validUntil: '2026-12-31',
  ...over,
});

/** 内存假端口：记录只读、裁定/许可/激活/待裁定留痕都可断言「无写入」。 */
const fakePorts = ({ owners } = {}) => {
  const state = { lifecycles: new Map(), licenses: [], activated: [], pending: [] };
  return {
    state,
    ports: {
      recordOf: () => record,
      projectOwnersOf: () => owners,
      lifecycleOf: (id, rev) => state.lifecycles.get(`${id}@${rev}`),
      lifecyclePut: (r) => state.lifecycles.set(`${r.knowledgeId}@${r.revision}`, r),
      licenseInsert: (id, license) => {
        state.licenses.push(license);
        return { licenseId: `lic:${license.subject}`, inserted: true };
      },
      activate: (id, rev, details) => state.activated.push({ id, rev, details }),
      notePending: (id, rev, details) => state.pending.push({ id, rev, details }),
      now: () => '2026-01-15T08:00:00.000Z',
    },
  };
};

const writesOf = (state) => state.lifecycles.size + state.licenses.length + state.activated.length + state.pending.length;

test('非 operator 主体 → KNOWLEDGE_BUSINESS_DECISION_FORBIDDEN，无任何写入', () => {
  for (const kind of [undefined, 'agent', 'validator', 'service']) {
    const { state, ports } = fakePorts({ owners: ['owner-1'] });
    assert.throws(() => applyBusinessDecision(ports, { actorId: 'owner-1', kind }, input()), /KNOWLEDGE_BUSINESS_DECISION_FORBIDDEN/);
    assert.equal(writesOf(state), 0);
  }
});

test('记录缺失 → KNOWLEDGE_NOT_FOUND；kind 不是 project_decision 或无项目 → NOT_APPLICABLE', () => {
  const missing = fakePorts({ owners: ['owner-1'] });
  missing.ports.recordOf = () => undefined;
  assert.throws(() => applyBusinessDecision(missing.ports, operator, input()), /KNOWLEDGE_NOT_FOUND/);
  for (const over of [{ kind: 'technical_method' }, { projectId: undefined }]) {
    const { state, ports } = fakePorts({ owners: ['owner-1'] });
    ports.recordOf = () => ({ ...record, ...over });
    assert.throws(() => applyBusinessDecision(ports, operator, input()), /KNOWLEDGE_BUSINESS_DECISION_NOT_APPLICABLE/);
    assert.equal(writesOf(state), 0);
  }
});

test('负责人未配置或空名单 → KNOWLEDGE_BUSINESS_OWNER_MISSING；装配痕迹端口时先留待裁定痕迹', () => {
  for (const owners of [undefined, []]) {
    const withNote = fakePorts({ owners });
    assert.throws(() => applyBusinessDecision(withNote.ports, operator, input()), /KNOWLEDGE_BUSINESS_OWNER_MISSING/);
    assert.equal(withNote.state.pending.length, 1, '待裁定痕迹恰一条');
    assert.equal(withNote.state.pending[0].details.pending, 'KNOWLEDGE_BUSINESS_OWNER_MISSING');
    assert.equal(writesOf(withNote.state) - withNote.state.pending.length, 0, '除痕迹外无写入');
    const withoutNote = fakePorts({ owners });
    delete withoutNote.ports.notePending;
    assert.throws(() => applyBusinessDecision(withoutNote.ports, operator, input()), /KNOWLEDGE_BUSINESS_OWNER_MISSING/);
    assert.equal(withoutNote.state.pending.length, 0);
  }
});

test('主体不在负责人名单 → KNOWLEDGE_BUSINESS_DECISION_FORBIDDEN，无任何写入', () => {
  const { state, ports } = fakePorts({ owners: ['owner-2', 'owner-3'] });
  assert.throws(() => applyBusinessDecision(ports, operator, input()), /KNOWLEDGE_BUSINESS_DECISION_FORBIDDEN/);
  assert.equal(writesOf(state), 0);
});

test('缺 decisionRef / audience / validUntil → 对应拒绝码，无任何写入', () => {
  const cases = [
    { over: { decisionRef: '  ' }, code: 'KNOWLEDGE_DECISION_REF_REQUIRED' },
    { over: { audience: [] }, code: 'KNOWLEDGE_BUSINESS_AUDIENCE_REQUIRED' },
    { over: { validUntil: '' }, code: 'KNOWLEDGE_BUSINESS_DECISION_INVALID' },
    { over: { purpose: ' ' }, code: 'KNOWLEDGE_BUSINESS_DECISION_INVALID' },
    { over: { region: '' }, code: 'KNOWLEDGE_BUSINESS_DECISION_INVALID' },
    { over: { consumerRole: '' }, code: 'KNOWLEDGE_BUSINESS_DECISION_INVALID' },
  ];
  for (const { over, code } of cases) {
    const { state, ports } = fakePorts({ owners: ['owner-1'] });
    assert.throws(() => applyBusinessDecision(ports, operator, input(over)), new RegExp(code));
    assert.equal(writesOf(state), 0);
  }
});

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-business-decision-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'));
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};
const ctx = { pluginId: 'demo', orgId: 'acme', region: 'eu', projectId: 'project-a' };
const seedDecision = (service, knowledgeId) => {
  const store = new KnowledgeStore(service.storePath);
  try {
    store.insert(
      {
        knowledgeId, scope: 'project', pluginId: 'demo', projectId: 'project-a',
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

test('负责人匹配：记录置 ACTIVE，事件含三摘要与 decisionRef，每个受众一份许可', () => {
  const { service, close } = makeService();
  try {
    seedDecision(service, 'knw-bd');
    service.setBusinessOwnerResolver((projectId) => (projectId === 'project-a' ? ['owner-1'] : undefined));
    const result = service.decideBusinessActivation(operator, input());
    assert.deepEqual(
      { knowledgeId: result.knowledgeId, revision: result.revision, lifecycle: result.lifecycle, decidedBy: result.decidedBy, decisionRef: result.decisionRef },
      { knowledgeId: 'knw-bd', revision: 1, lifecycle: 'ACTIVE', decidedBy: 'owner-1', decisionRef: 'ticket-bd-1' },
    );
    assert.equal(result.licenseIds.length, 2);
    assert.equal(service.get(ctx, 'knw-bd').state, 'ACTIVE', '记录被裁为 ACTIVE');
    const event = service.events(ctx, 'knw-bd').items.find((item) => item.operation === 'ACTIVE' && item.revision === 1);
    assert.ok(event, '必须存在 ACTIVE 事件');
    for (const key of ['contentDigest', 'claimSetDigest', 'coverageDigest']) {
      assert.match(event.details.activationEvidence[key], /^[a-f0-9]{64}$/);
    }
    assert.deepEqual(event.details.businessDecision, {
      decidedBy: 'owner-1', decisionRef: 'ticket-bd-1', purpose: 'audit-review', audience: ['user:a', 'user:b'], licenseIds: result.licenseIds,
    });
    const probe = new KnowledgeStore(service.storePath);
    try {
      const licenses = probe.consumption.licenseList('knw-bd', 1);
      assert.equal(licenses.length, 2, '每个受众一份许可');
      // 列表按 created_at、license_id 排序；同时刻创建的两份许可先后由 license_id 决定，按集合比较。
      assert.deepEqual(licenses.map((row) => row.license.subject).sort(), ['user:a', 'user:b']);
      const userA = licenses.find((row) => row.license.subject === 'user:a');
      assert.ok(userA, 'user:a 的许可已登记');
      assert.deepEqual(
        {
          subject: userA.license.subject, role: userA.license.role, purpose: userA.license.purpose, revision: userA.license.revision,
          notAfter: userA.license.notAfter, region: userA.license.region, projectId: userA.license.projectId,
        },
        { subject: 'user:a', role: 'reviewer', purpose: 'audit-review', revision: 1, notAfter: '2026-12-31', region: 'eu', projectId: 'project-a' },
      );
      const lifecycle = probe.consumption.lifecycleGet('knw-bd', 1);
      assert.equal(lifecycle.lifecycle, 'ACTIVE');
      assert.equal(lifecycle.decisionRef, 'ticket-bd-1');
    } finally {
      probe.close();
    }
  } finally {
    close();
  }
});

test('重复裁定：记录保持 ACTIVE、ACTIVE 事件不重复、许可条数不变', () => {
  const { service, close } = makeService();
  try {
    seedDecision(service, 'knw-bd');
    service.setBusinessOwnerResolver(() => ['owner-1']);
    service.decideBusinessActivation(operator, input());
    const again = service.decideBusinessActivation(operator, input());
    assert.equal(again.lifecycle, 'ACTIVE');
    assert.equal(service.get(ctx, 'knw-bd').state, 'ACTIVE');
    const activeEvents = service.events(ctx, 'knw-bd').items.filter((item) => item.operation === 'ACTIVE');
    assert.equal(activeEvents.length, 1, '已 ACTIVE 不重复置态');
    const probe = new KnowledgeStore(service.storePath);
    try {
      assert.equal(probe.consumption.licenseList('knw-bd', 1).length, 2, '同一份许可幂等不重复登记');
    } finally {
      probe.close();
    }
  } finally {
    close();
  }
});

test('已 REVOKED 的修订 → KNOWLEDGE_BUSINESS_DECISION_NOT_APPLICABLE，不复活', () => {
  const { service, close } = makeService();
  try {
    seedDecision(service, 'knw-bd');
    const store = new KnowledgeStore(service.storePath);
    try {
      store.setState('knw-bd', 1, 'REVOKED', { revokedBy: 'operator-9' });
    } finally {
      store.close();
    }
    service.setBusinessOwnerResolver(() => ['owner-1']);
    assert.throws(() => service.decideBusinessActivation(operator, input()), /KNOWLEDGE_BUSINESS_DECISION_NOT_APPLICABLE/);
    assert.equal(service.get(ctx, 'knw-bd').state, 'REVOKED');
  } finally {
    close();
  }
});
