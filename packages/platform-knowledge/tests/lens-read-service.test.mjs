// KNW-10：验证镜头读取服务编排测试——三种镜头角色读到候选并留据（details 含 actorId/viewerRole/allowed），
// 返回值不含候选正文；角色/本案授权在内核被拒仍留据；他租户候选按不存在掩蔽且不留据；名册未配置一律拒绝；
// 非候选（ACTIVE）修订被拒之镜头外；同一服务的生产检索与固定检索仍不返回候选。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, digest } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const ctx = { pluginId: 'p', projectId: 'proj-a', orgId: 'org-a' };
const writeCtx = { pluginId: 'p', orgId: 'org-a' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const CANDIDATE_ID = 'k-lens-svc-candidate';
const ACTIVE_ID = 'k-lens-svc-active';
const OTHER_TENANT_ID = 'k-lens-svc-foreign';
const LENS_OPERATION = 'VALIDATION_LENS_READ';

const suiteFor = (knowledgeId, candidateDigest, claims) => ({
  id: 'lens-read-suite',
  version: '1.0.0',
  knowledgeIds: [knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_record, testCase) => testCase.input,
  coverage: [{ knowledgeId, candidateDigest, claims }],
});

const activate = async (service, id, name) => {
  const record = service.capture(writeCtx, safeSeed(id, name));
  const dispose = service.registerValidator('p', suiteFor(id, record.contentDigest, [...record.claims]));
  try {
    const receipt = await service.validate(ctx, id, record.revision, 'lens-read-suite', validator);
    assert.equal(receipt.state, 'ACTIVE');
  } finally {
    dispose();
  }
  return record;
};

/** 验证镜头审计事件（经独立只读连接读，避免占用服务的连接）。 */
const lensEvents = (storePath) => {
  const probe = new KnowledgeStore(storePath);
  try {
    return probe.auditExport().filter((row) => row.operation === LENS_OPERATION);
  } finally {
    probe.close();
  }
};

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-lens-read-service-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  const candidate = service.capture(writeCtx, safeSeed(CANDIDATE_ID));
  service.capture({ pluginId: 'p', orgId: 'org-b' }, safeSeed(OTHER_TENANT_ID));
  // 名册：三种镜头角色各一名；bad-1 角色未登记；noauth-1 角色合法但未获本案授权。
  const roles = { 'eng-1': 'knowledge-engineer', 'val-1': 'independent-validator', 'qc-1': 'qc', 'bad-1': 'auditor', 'noauth-1': 'qc' };
  service.setLensViewerResolver((principal) => {
    const role = roles[principal.actorId ?? ''];
    if (!role) return undefined;
    return { role, caseAuthorizations: principal.actorId === 'noauth-1' ? [] : [CANDIDATE_ID] };
  });
  return { root, service, candidate };
};

const teardown = ({ root, service }) => {
  service.close();
  rmSync(root, { recursive: true, force: true });
};

test('三种镜头角色读到候选并留据，返回值不含候选正文', () => {
  const env = setup();
  try {
    const principals = [
      { actorId: 'eng-1', kind: 'operator', orgId: 'org-a' },
      { actorId: 'val-1', kind: 'operator', orgId: 'org-a' },
      { actorId: 'qc-1', kind: 'operator', orgId: 'org-a' },
    ];
    const expectedRoles = ['knowledge-engineer', 'independent-validator', 'qc'];
    for (const [index, principal] of principals.entries()) {
      const result = env.service.readCandidate(principal, { knowledgeId: CANDIDATE_ID });
      assert.equal(result.evidence.allowed, true);
      assert.equal(result.evidence.viewerRole, expectedRoles[index]);
      assert.equal(result.evidence.viewerSubject, 'org-a');
      assert.equal(result.evidence.channel, 'validation-lens');
      assert.equal(result.finding.knowledgeId, CANDIDATE_ID);
      assert.equal(result.finding.locator, `knowledge:${CANDIDATE_ID}@${env.candidate.revision}`);
      assert.deepEqual(Object.keys(result.finding).sort(), ['description', 'knowledgeId', 'locator', 'revision']);
      assert.equal(JSON.stringify(result).includes(env.candidate.method), false);
    }
    const events = lensEvents(env.service.storePath);
    assert.equal(events.length, 3);
    assert.deepEqual(events.map((row) => row.details.actorId).sort(), ['eng-1', 'qc-1', 'val-1']);
    assert.equal(events[0].id, CANDIDATE_ID);
    assert.equal(events[0].revision, env.candidate.revision);
    assert.equal(events[0].details.allowed, true);
    assert.equal(events[0].details.knowledgeId, CANDIDATE_ID);
    assert.equal(typeof events[0].details.viewerRole, 'string');
    assert.equal(events[0].details.kind, 'operator');
  } finally {
    teardown(env);
  }
});

test('未登记角色被拒并留据（KNOWLEDGE_LENS_ROLE_DENIED）', () => {
  const env = setup();
  try {
    assert.throws(
      () => env.service.readCandidate({ actorId: 'bad-1', kind: 'operator', orgId: 'org-a' }, { knowledgeId: CANDIDATE_ID }),
      /KNOWLEDGE_LENS_ROLE_DENIED/,
    );
    const events = lensEvents(env.service.storePath);
    assert.equal(events.length, 1);
    assert.equal(events[0].details.allowed, false);
    assert.equal(events[0].details.code, 'KNOWLEDGE_LENS_ROLE_DENIED');
    assert.equal(events[0].details.actorId, 'bad-1');
  } finally {
    teardown(env);
  }
});

test('未获本案授权被拒并留据（KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED）', () => {
  const env = setup();
  try {
    assert.throws(
      () => env.service.readCandidate({ actorId: 'noauth-1', kind: 'operator', orgId: 'org-a' }, { knowledgeId: CANDIDATE_ID }),
      /KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED/,
    );
    const events = lensEvents(env.service.storePath);
    assert.equal(events.length, 1);
    assert.equal(events[0].details.code, 'KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED');
    assert.equal(events[0].details.allowed, false);
  } finally {
    teardown(env);
  }
});

test('他租户的候选按不存在掩蔽（KNOWLEDGE_NOT_FOUND）且不留据', () => {
  const env = setup();
  try {
    assert.throws(
      () => env.service.readCandidate({ actorId: 'qc-1', kind: 'operator', orgId: 'org-a' }, { knowledgeId: OTHER_TENANT_ID }),
      /KNOWLEDGE_NOT_FOUND/,
    );
    assert.throws(
      () => env.service.readCandidate({ actorId: 'qc-1', kind: 'operator', orgId: 'org-a' }, { knowledgeId: 'k-lens-svc-missing' }),
      /KNOWLEDGE_NOT_FOUND/,
    );
    assert.equal(lensEvents(env.service.storePath).length, 0);
  } finally {
    teardown(env);
  }
});

test('名册未配置一律 KNOWLEDGE_LENS_VIEWER_UNRESOLVED 且不留据', () => {
  const env = setup();
  try {
    env.service.setLensViewerResolver(undefined);
    assert.throws(
      () => env.service.readCandidate({ actorId: 'qc-1', kind: 'operator', orgId: 'org-a' }, { knowledgeId: CANDIDATE_ID }),
      /KNOWLEDGE_LENS_VIEWER_UNRESOLVED/,
    );
    assert.equal(lensEvents(env.service.storePath).length, 0);
  } finally {
    teardown(env);
  }
});

test('非候选（ACTIVE）修订被拒之镜头外并留据（KNOWLEDGE_LENS_NOT_CANDIDATE）', async () => {
  const env = setup();
  try {
    const active = await activate(env.service, ACTIVE_ID, 'generic');
    assert.throws(
      () => env.service.readCandidate({ actorId: 'qc-1', kind: 'operator', orgId: 'org-a' }, { knowledgeId: ACTIVE_ID }),
      /KNOWLEDGE_LENS_NOT_CANDIDATE/,
    );
    const events = lensEvents(env.service.storePath).filter((row) => row.id === ACTIVE_ID);
    assert.equal(events.length, 1);
    assert.equal(events[0].revision, active.revision);
    assert.equal(events[0].details.code, 'KNOWLEDGE_LENS_NOT_CANDIDATE');
  } finally {
    teardown(env);
  }
});

test('同一服务的生产检索与固定检索仍不返回候选', async () => {
  const env = setup();
  try {
    const active = await activate(env.service, ACTIVE_ID, 'generic');
    const searchPage = env.service.search(ctx, { limit: 100 });
    assert.deepEqual(searchPage.items.map((item) => item.knowledgeId), [ACTIVE_ID]);
    const body = {
      context: ctx,
      records: [active, env.candidate].map((record) => ({
        knowledgeId: record.knowledgeId,
        revision: record.revision,
        contentDigest: record.contentDigest,
      })),
    };
    const snapshot = { ...body, snapshotDigest: digest(body) };
    const page = env.service.searchPinned(ctx, snapshot, { limit: 100 });
    assert.deepEqual(page.items.map((item) => item.knowledgeId), [ACTIVE_ID]);
  } finally {
    teardown(env);
  }
});
