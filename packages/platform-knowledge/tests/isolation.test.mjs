/** L1 权威服务隔离（L1 完成定义）：组织/区域/项目隔离覆盖列表、直接 ID、计数、分页、快照与事件日志。
 *  L01 之后经验写入只允许受限合成抽象（plugin 域）；项目域/shared 行以“存量”直接写入临时库，
 *  验证读侧仍按租户/项目/插件隔离，且已关闭的写入入口无副作用。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';
import { withLegacyStore, legacyDraft, seedLegacyRecord } from './fixtures/legacy-store.mjs';

const makeService = (path) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-iso-'));
  const storePath = path ?? join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(storePath, { safetyChecker: safeChecker });
  return { root, path: storePath, service };
};

const context = (overrides = {}) => ({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu', ...overrides });
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const writeContext = (overrides = {}) => {
  const { projectId: _projectId, ...rest } = { pluginId: 'demo', orgId: 'acme', region: 'eu', ...overrides };
  return rest;
};

/** 激活一条受限合成抽象（claims/coverage 套件绑定当次候选摘要）。tenant 缺省 = acme/eu；
 *  显式 { orgId: undefined, region: undefined } 表示无租户（本部署语义下对同插件各租户可见）。 */
const activate = async (service, id, tenant = {}) => {
  const captured = service.capture(writeContext(tenant), safeSeed(id));
  service.registerValidator('demo', {
    id: `suite-${id}`, version: '1', knowledgeIds: [id],
    coverage: [{ knowledgeId: id, candidateDigest: captured.contentDigest, claims: [...captured.claims] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  return service.validate(context(tenant), id, captured.revision, `suite-${id}`, validator);
};

test('列表/计数/分页：跨租户条目不泄漏；K-14 后无租户旧行对租户上下文不可见（精确归属）', async () => {
  const { root, service } = makeService();
  try {
    await activate(service, 'acme.a');
    await activate(service, 'acme.b');
    await activate(service, 'other.a', { orgId: 'other' });
    await activate(service, 'shared.z', { orgId: undefined, region: undefined });

    // K-14：带租户上下文时 (org_id,region) 精确匹配，无租户旧行（'' 命名空间）不再对租户可见；
    // 旧行归属需显式迁移，不得 fail-open 对所有租户可见。
    const acme = service.search(context(), { limit: 1 });
    assert.equal(acme.total, 2, 'acme 只看到 2 条本组织，无租户旧行不再可见');
    assert.equal(acme.items.length, 1, '分页只返回当前页');
    const page2 = service.search(context(), { limit: 1, offset: 1 });
    assert.equal(page2.total, 2, '分页 total 不因页大小泄漏或截断');
    const page3 = service.search(context(), { limit: 1, offset: 2 });
    assert.deepEqual(
      [...acme.items, ...page2.items, ...page3.items].map((r) => r.knowledgeId),
      ['acme.a', 'acme.b'],
      '跨组织记录与无租户旧行都不在任何一页出现',
    );
    const other = service.search(context({ orgId: 'other' }), {});
    assert.equal(other.total, 1);
    assert.deepEqual(other.items.map((r) => r.knowledgeId).sort(), ['other.a']);
    // 无租户上下文（系统/操作者全局视图）仍可见全部归属行与 '' 命名空间旧行。
    const unscoped = service.search(context({ orgId: undefined, region: undefined }), {});
    assert.deepEqual(
      unscoped.items.map((r) => r.knowledgeId).sort(),
      ['acme.a', 'acme.b', 'other.a', 'shared.z'],
    );
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('直接 ID 与事件日志：越权读取 404 掩蔽，日志不可跨租户读取，项目/共享存量按范围隔离', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-iso-'));
  const path = join(root, 'knowledge.sqlite');
  // 存量行：项目域 P-2 与平台 shared 域（边界前写入的形态），只验证读取隔离。
  withLegacyStore(path, (store) => {
    seedLegacyRecord(store, legacyDraft({
      knowledgeId: 'acme.p2', scope: 'project', pluginId: 'demo', projectId: 'P-2', orgId: 'acme', region: 'eu',
    }));
    seedLegacyRecord(store, legacyDraft({
      knowledgeId: 'shared.legacy', scope: 'shared', pluginId: undefined, orgId: 'acme', region: 'eu',
    }), 'ACTIVE');
  });
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    await activate(service, 'acme.a');
    // 直接 ID：另一组织读不到（KNOWLEDGE_NOT_FOUND，与不存在不可区分）
    assert.throws(() => service.get(context({ orgId: 'other' }), 'acme.a'), /KNOWLEDGE_NOT_FOUND/);
    assert.throws(() => service.get(context({ region: 'cn' }), 'acme.a'), /KNOWLEDGE_NOT_FOUND/, '区域也参与隔离');
    // 事件日志：可见性先于任何行加载（events 内部先 get 校验）
    assert.throws(() => service.events(context({ orgId: 'other' }), 'acme.a'), /KNOWLEDGE_NOT_FOUND/);
    const events = service.events(context(), 'acme.a');
    assert.ok(events.total >= 1);
    // 项目隔离：P-2 的存量记录不出现在 P-1
    assert.equal(
      service.search(context(), {}).items.filter((r) => r.knowledgeId === 'acme.p2').length,
      0,
      'P-1 上下文看不到 P-2 的项目记录',
    );
    assert.ok(service.search(context({ projectId: 'P-2' }), { states: ['CANDIDATE'] }).items.some((r) => r.knowledgeId === 'acme.p2'));
    // shared 域：同租户的任意插件可读，跨租户仍掩蔽。
    assert.equal(service.get(context({ pluginId: 'another' }), 'shared.legacy').knowledgeId, 'shared.legacy');
    assert.throws(() => service.get(context({ orgId: 'other' }), 'shared.legacy'), /KNOWLEDGE_NOT_FOUND/);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('快照与学习个案按租户隔离；投影投递幂等、开案按租户各自打开', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-iso-'));
  const path = join(root, 'knowledge.sqlite');
  const legacyCases = withLegacyStore(path, (store) => ({
    acme: seedLegacyOpenCase(store, 'acme', 'eu', 'h-acme'),
    other: seedLegacyOpenCase(store, 'other', 'eu', 'h-other'),
  }));
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    await activate(service, 'acme.a');
    await activate(service, 'other.a', { orgId: 'other' });
    const acmeSnapshot = service.snapshot(context(), 'run-iso');
    assert.deepEqual(acmeSnapshot.records.map((ref) => ref.knowledgeId), ['acme.a']);
    const otherSnapshot = service.snapshot(context({ orgId: 'other' }), 'run-iso');
    assert.deepEqual(otherSnapshot.records.map((ref) => ref.knowledgeId), ['other.a']);
    // 事件来源（控制面投影）通道恢复：投递按 (eventId, contributor, projectionVersion) 幂等，
    // PENDING_ANALYSIS 同拍打开本租户的学习个案；重复投递不重复记台账/开案。
    const projectionEvent = {
      eventId: 'e-1', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-iso',
    };
    const first = service.captureFromProjection(context(), { event: projectionEvent, disposition: 'PENDING_ANALYSIS' });
    assert.equal(first.outcome, 'PENDING_ANALYSIS');
    assert.equal(first.duplicate, false);
    const replay = service.captureFromProjection(context(), { event: projectionEvent, disposition: 'PENDING_ANALYSIS' });
    assert.equal(replay.duplicate, true);
    // 旧事件仍用全局三元键，但跨机构重放不能读取其他机构的原回执或重复开案。
    assert.throws(() => service.captureFromProjection(context({ orgId: 'other' }), {
      event: projectionEvent, disposition: 'PENDING_ANALYSIS',
    }), /LEARNING_CASE_EVENT_CONFLICT/);
    assert.deepEqual(service.listProjections(context({ orgId: 'other' })), []);
    assert.equal(service.listProjections(context()).length, 1, '同一事件只有一条台账行');
    assert.equal(service.projectionMetrics(context()).delivered, 1);
    assert.equal(service.learningCases(context({ orgId: 'other' })).filter((c) => c.hypothesisKey === 'PENDING_ANALYSIS').length, 0,
      '重复投递不再开案，其他组织没有 PENDING_ANALYSIS 个案');
    // 显式打开：开案幂等（同键重开返回原个案），且按租户隔离。
    const opened = service.learningCaseOpen(context(), {
      sourceEvent: { eventId: 'e-2', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-iso' },
      hypothesisKey: 'h1',
    });
    assert.equal(opened.duplicate, false);
    assert.equal(service.learningCaseOpen(context(), {
      sourceEvent: { eventId: 'e-2', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-iso' },
      hypothesisKey: 'h1',
    }).duplicate, true);
    // 个案读取仍按租户隔离：另一组织只看到自己的存量个案，处置跨租户掩蔽为 NOT_FOUND。
    const otherCases = service.learningCases(context({ orgId: 'other' }));
    assert.equal(otherCases.length, 1, '其他组织只有存量个案');
    assert.ok(otherCases.some((c) => c.caseId === legacyCases.other.caseId), '存量个案可见');
    assert.ok(!otherCases.some((c) => c.caseId === legacyCases.acme.caseId), 'acme 个案不可见');
    assert.throws(
      () => service.learningCaseDispose(context({ orgId: 'other' }), legacyCases.acme.caseId, 'NO_REUSABLE', 'x'),
      /LEARNING_CASE_NOT_FOUND/,
    );
    assert.equal(service.learningCaseDispose(context(), legacyCases.acme.caseId, 'NO_REUSABLE', 'x').status, 'NO_REUSABLE');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('知识检索与反馈不授予跨项目权限：读集由上下文决定，反馈目标必须可见', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-iso-'));
  const path = join(root, 'knowledge.sqlite');
  withLegacyStore(path, (store) => {
    seedLegacyRecord(store, legacyDraft({
      knowledgeId: 'acme.p2', scope: 'project', pluginId: 'demo', projectId: 'P-2', orgId: 'acme', region: 'eu',
    }), 'ACTIVE');
  });
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    await activate(service, 'acme.p1');
    const p1 = context();
    const p2 = context({ projectId: 'P-2' });
    // 检索读集：P-1 上下文看不到 P-2 的项目知识；P-2 能看到。
    assert.equal(service.search(p1).items.some((r) => r.knowledgeId === 'acme.p2'), false);
    assert.ok(service.search(p2).items.some((r) => r.knowledgeId === 'acme.p2'));
    // 反馈不能成为越权读取通道：跨项目目标与不存在不可区分。
    assert.throws(
      () => service.recordFeedback(
        p1,
        { actorId: 'synthetic-operator', kind: 'operator', orgId: 'acme', region: 'eu' },
        { knowledgeId: 'acme.p2', revision: 1, kind: 'USED', runId: 'run-cross-project' },
      ),
      /KNOWLEDGE_NOT_FOUND/,
    );
    // 快照读集同样只包含该上下文可见的记录。
    assert.deepEqual(service.snapshot(p1, 'run-iso-read-set').records.map((ref) => ref.knowledgeId), ['acme.p1']);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/** 存量个案：与投影台账同一事件键，仅用于读取/处置的隔离回归。 */
function seedLegacyOpenCase(store, orgId, region, hypothesisKey) {
  const now = new Date().toISOString();
  const record = {
    caseId: `${orgId}-${hypothesisKey}`,
    orgId,
    region,
    pluginId: 'demo',
    projectId: 'P-1',
    sourceEvent: { eventId: 'e-1', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-iso' },
    hypothesisKey,
    status: 'PENDING',
    createdAt: now,
    updatedAt: now,
  };
  store.learningCaseInsert(record);
  return store.learningCaseGet(record.caseId);
}