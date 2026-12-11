/** KNW-16 回归：shared 与 project 范围的受控写入口（作用域提升）。
 *  另建新 ID 落候选（绝不直接 ACTIVE），原记录一字不改；非 operator 一律
 *  KNOWLEDGE_SCOPE_WRITE_FORBIDDEN；project 换项目=原地扩大拒绝；受众受限的现行发布
 *  不可借换范围跨域；去项目化正文残留项目 id 拒绝；同幂等键重放只留一条记录一条事件；
 *  proposeFromCase 的 scope 归一保持（调用方传 shared/project 越级被拒）。全部用临时目录合成库。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, KnowledgeStore } from '../lib/index.js';

const make = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-scope-promotion-'));
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path);
  return {
    root,
    path,
    service,
    close: () => {
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const draft = (over = {}) => ({
  knowledgeId: 'k.promote.src',
  scope: 'plugin',
  pluginId: 'demo',
  kind: 'technical_method',
  title: '标题',
  problemSignal: '信号',
  cause: '原因',
  method: '方法',
  scenarios: ['review'],
  edc: [],
  topics: ['topic-a'],
  preconditions: ['前置'],
  notApplicable: ['不适用'],
  counterexamples: ['反例'],
  sources: ['manual'],
  claims: ['claim-a'],
  ...over,
});

const withStore = (path, fn) => {
  const store = new KnowledgeStore(path);
  try {
    return fn(store);
  } finally {
    store.close();
  }
};

const operator = (over = {}) => ({ actorId: 'user:jia', kind: 'operator', orgId: 'acme', region: 'eu', ...over });

const promoteInput = (over = {}) => ({
  knowledgeId: 'k.promote.src',
  revision: 1,
  target: { scope: 'shared' },
  idempotencyKey: 'idem-1',
  authorization: { approvedBy: 'user:boss', note: '评审通过，去项目化后升 shared' },
  ...over,
});

const promotionEvents = (service, id) =>
  service.auditExport().filter((row) => row.operation === 'SCOPE_PROMOTED' && row.id === id);

test('KNW-16：project → shared 另建候选并留据，源记录一字不改', () => {
  const ctx = make();
  try {
    const src = withStore(ctx.path, (store) =>
      store.insert(draft({ knowledgeId: 'k.proj.a', scope: 'project', projectId: 'PROJ-A', orgId: 'acme', region: 'eu' }), 0),
    );
    const before = withStore(ctx.path, (store) => store.get('k.proj.a'));
    const result = ctx.service.promoteScope(operator(), promoteInput({ knowledgeId: 'k.proj.a', idempotencyKey: 'idem-proj-shared' }));
    assert.ok(result.created.knowledgeId.startsWith('shared-'));
    assert.equal(result.created.scope, 'shared');
    assert.equal(result.created.projectId, undefined);
    assert.equal(result.created.pluginId, undefined);
    assert.equal(result.created.state, 'CANDIDATE');
    assert.equal(result.created.orgId, 'acme');
    assert.equal(result.created.region, 'eu');
    // derivedFrom 分隔符用 ':'：schema 的 identifier() 不放行 '@'。
    assert.equal(result.created.derivedFrom, `k.proj.a:${src.revision}`);
    assert.deepStrictEqual(result.source, before);
    assert.deepStrictEqual(withStore(ctx.path, (store) => store.get('k.proj.a')), before, '源记录一字不改');
    const events = promotionEvents(ctx.service, result.created.knowledgeId);
    assert.equal(events.length, 1);
    assert.deepStrictEqual(events[0].details.source, { knowledgeId: 'k.proj.a', revision: src.revision, scope: 'project' });
    assert.equal(events[0].details.target.knowledgeId, result.created.knowledgeId);
    assert.equal(events[0].details.target.scope, 'shared');
    assert.equal(events[0].details.approvedBy, 'user:boss');
    assert.equal(events[0].details.note, '评审通过，去项目化后升 shared');
    assert.equal(events[0].details.idempotencyKey, 'idem-proj-shared');
  } finally {
    ctx.close();
  }
});

test('KNW-16：plugin → shared 另建候选；plugin → project 带目标项目', () => {
  const ctx = make();
  try {
    const src = withStore(ctx.path, (store) => store.insert(draft(), 0));
    const toShared = ctx.service.promoteScope(operator(), promoteInput({ idempotencyKey: 'idem-plugin-shared' }));
    assert.ok(toShared.created.knowledgeId.startsWith('shared-'));
    assert.equal(toShared.created.scope, 'shared');
    assert.equal(toShared.created.projectId, undefined);
    assert.equal(toShared.created.pluginId, undefined);
    assert.equal(toShared.created.state, 'CANDIDATE');
    assert.deepStrictEqual(toShared.source, src);
    const toProject = ctx.service.promoteScope(
      operator(),
      promoteInput({ target: { scope: 'project', projectId: 'PROJ-B' }, idempotencyKey: 'idem-plugin-project' }),
    );
    assert.ok(toProject.created.knowledgeId.startsWith('project-'));
    assert.equal(toProject.created.scope, 'project');
    assert.equal(toProject.created.projectId, 'PROJ-B');
    assert.equal(toProject.created.pluginId, 'demo');
    assert.equal(toProject.created.state, 'CANDIDATE');
  } finally {
    ctx.close();
  }
});

test('KNW-16：非 operator 拒绝；授权与幂等字段去空白后为空拒绝', () => {
  const ctx = make();
  try {
    withStore(ctx.path, (store) => store.insert(draft(), 0));
    assert.throws(() => ctx.service.promoteScope(operator({ kind: 'agent' }), promoteInput()), /KNOWLEDGE_SCOPE_WRITE_FORBIDDEN/);
    assert.throws(
      () => ctx.service.promoteScope(operator(), promoteInput({ authorization: { approvedBy: '  ', note: '说明' } })),
      /KNOWLEDGE_PROMOTION_REQUEST_INVALID/,
    );
    assert.throws(
      () => ctx.service.promoteScope(operator(), promoteInput({ authorization: { approvedBy: 'user:boss', note: ' ' } })),
      /KNOWLEDGE_PROMOTION_REQUEST_INVALID/,
    );
    assert.throws(() => ctx.service.promoteScope(operator(), promoteInput({ idempotencyKey: ' ' })), /KNOWLEDGE_PROMOTION_REQUEST_INVALID/);
  } finally {
    ctx.close();
  }
});

test('KNW-16：project 换项目=原地扩大拒绝；源不存在与越权一律掩蔽为不存在', () => {
  const ctx = make();
  try {
    withStore(ctx.path, (store) =>
      store.insert(draft({ knowledgeId: 'k.proj.p', scope: 'project', projectId: 'PROJ-A', orgId: 'acme', region: 'eu' }), 0),
    );
    assert.throws(
      () => ctx.service.promoteScope(operator(), promoteInput({ knowledgeId: 'k.proj.p', target: { scope: 'project', projectId: 'PROJ-B' } })),
      /KNOWLEDGE_SCOPE_IN_PLACE_CHANGE_REFUSED/,
    );
    assert.throws(
      () => ctx.service.promoteScope(operator({ orgId: 'other' }), promoteInput({ knowledgeId: 'k.proj.p' })),
      /KNOWLEDGE_NOT_FOUND/,
    );
    assert.throws(() => ctx.service.promoteScope(operator(), promoteInput({ knowledgeId: 'k.missing' })), /KNOWLEDGE_NOT_FOUND/);
    assert.throws(() => ctx.service.promoteScope(operator(), promoteInput({ revision: 9 })), /KNOWLEDGE_NOT_FOUND/);
  } finally {
    ctx.close();
  }
});

test('KNW-16：受众受限的现行发布不能提升，default 受众不受影响', () => {
  const ctx = make();
  try {
    const seedAudience = (knowledgeId, audience) =>
      withStore(ctx.path, (store) => {
        const record = store.insert(draft({ knowledgeId }), 0);
        store.setState(record.knowledgeId, record.revision, 'ACTIVE', { reason: 'seed' });
        const releaseId = `rel-${knowledgeId}`;
        store.releaseInsert({
          releaseId,
          pluginId: 'demo',
          orgId: '',
          region: '',
          audience,
          entries: [{ knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest }],
          manifestDigest: 'd'.repeat(64),
          approver: 'user:jia',
          state: 'CURRENT',
          stage: 'STAGED',
          createdAt: new Date().toISOString(),
        });
        const pointer = store.releasePointer('demo', {});
        store.releasePointerSwitch('demo', {}, releaseId, 'd'.repeat(64), pointer?.version ?? 0);
        return record;
      });
    seedAudience('k.aud.team', 'team-x');
    assert.throws(
      () => ctx.service.promoteScope(operator({ orgId: undefined, region: undefined }), promoteInput({ knowledgeId: 'k.aud.team' })),
      /KNOWLEDGE_PROMOTION_AUDIENCE_RESTRICTED/,
    );
    seedAudience('k.aud.default', 'default');
    const ok = ctx.service.promoteScope(
      operator({ orgId: undefined, region: undefined }),
      promoteInput({ knowledgeId: 'k.aud.default', idempotencyKey: 'idem-aud-default' }),
    );
    assert.equal(ok.created.scope, 'shared');
  } finally {
    ctx.close();
  }
});

test('KNW-16：去项目化正文残留源项目 id 拒绝', () => {
  const ctx = make();
  try {
    withStore(ctx.path, (store) =>
      store.insert(draft({ knowledgeId: 'k.leak.a', scope: 'project', projectId: 'PROJ-A', method: '参见 PROJ-A 的复盘结论' }), 0),
    );
    assert.throws(
      () => ctx.service.promoteScope(operator(), promoteInput({ knowledgeId: 'k.leak.a' })),
      /KNOWLEDGE_PROMOTION_PROJECT_REFERENCE/,
    );
  } finally {
    ctx.close();
  }
});

test('KNW-16：同幂等键重放返回同一结果，不产生第二条记录或事件', () => {
  const ctx = make();
  try {
    withStore(ctx.path, (store) => store.insert(draft(), 0));
    const first = ctx.service.promoteScope(operator(), promoteInput({ idempotencyKey: 'idem-replay' }));
    const second = ctx.service.promoteScope(operator(), promoteInput({ idempotencyKey: 'idem-replay' }));
    assert.deepStrictEqual(second, first);
    assert.equal(promotionEvents(ctx.service, first.created.knowledgeId).length, 1);
    assert.equal(withStore(ctx.path, (store) => store.get(first.created.knowledgeId)?.revision), 1);
    // 同键异请求显式冲突，不用最后写入覆盖。
    assert.throws(
      () => ctx.service.promoteScope(operator(), promoteInput({ idempotencyKey: 'idem-replay', target: { scope: 'project', projectId: 'PROJ-B' } })),
      /KNOWLEDGE_PROMOTION_IDEMPOTENCY_CONFLICT/,
    );
  } finally {
    ctx.close();
  }
});

test('KNW-16：proposeFromCase 的 scope 归一保持——调用方传 shared/project 越级被拒', () => {
  const ctx = make();
  try {
    const context = { pluginId: 'dm-dvp', projectId: 'PROJ-A', orgId: 'acme', region: 'eu' };
    const sourceEvent = {
      eventId: 'run-9',
      contributor: 'platform-control',
      projectionVersion: '1',
      kind: 'run.failed',
      runId: 'run-9',
      inputDigest: 'a'.repeat(64),
    };
    const opened = ctx.service.learningCaseOpen(context, { sourceEvent, hypothesisKey: 'hypo-1' });
    const principal = { actorId: 'user:jia', orgId: 'acme', region: 'eu' };
    const attempt = (scopeOverride) =>
      ctx.service.proposeFromCase(context, principal, {
        caseId: opened.case.caseId,
        contributionConfirmed: true,
        idempotencyKey: 'idem-esc-1',
        draft: {
          knowledgeId: 'k.esc.a',
          kind: 'technical_method',
          title: '标题',
          problemSignal: '信号',
          cause: '原因',
          method: '方法',
          scenarios: [],
          edc: [],
          topics: ['topic-a'],
          preconditions: [],
          notApplicable: [],
          counterexamples: [],
          sources: ['manual'],
          ...scopeOverride,
        },
      });
    assert.throws(() => attempt({ scope: 'shared' }), /LEARNING_SCOPE_ESCALATION_NOT_ALLOWED/);
    assert.throws(() => attempt({ scope: 'project' }), /LEARNING_SCOPE_ESCALATION_NOT_ALLOWED/);
    assert.throws(() => attempt({ projectId: 'PROJ-A' }), /LEARNING_PROPOSAL_PROJECT_LEAK/);
  } finally {
    ctx.close();
  }
});
