/** EL-08F2：固定快照路径（searchPinned / searchPinnedForRun）岗位维度收窄。
 *  纯内存：KnowledgeService 原型真实方法调用 + 最小 store/协作桩，不接 PG、不 mock roleVerdict/roleFilterMeta 判断函数
 *  （判断函数由 service.ts 真实导入，结果元数据与排除原因均来自真实实现）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgeService } from '../src/service.js';
import { withOutcome } from '../src/retrieval/outcome-codes.ts';
import { createFileBindingDecision } from '../src/cordis.ts';
import { TrustedRoleError, TRUSTED_ROLE_MISMATCH } from '../src/retrieval/trusted-role.ts';

const PLUGIN = 'test-plugin';
const CTX = { pluginId: PLUGIN, orgId: 'org-1', region: 'CN' };
type AnyRecord = Record<string, any>;

function makeRecord(knowledgeId: string, roles?: string[]): AnyRecord {
  return {
    knowledgeId,
    revision: 1,
    orgId: 'org-1',
    region: 'CN',
    pluginId: PLUGIN,
    scope: 'plugin',
    state: 'ACTIVE',
    contentDigest: `digest-${knowledgeId}`,
    topics: [],
    scenarios: [],
    edc: [],
    ...(roles !== undefined ? { roles } : {}),
  };
}

function makeSnapshot(records: AnyRecord[]): AnyRecord {
  return {
    snapshotDigest: 'snap-digest',
    context: { ...CTX },
    records: records.map((r) => ({ knowledgeId: r.knowledgeId, revision: r.revision, contentDigest: r.contentDigest })),
  };
}

function makeService(records: AnyRecord[]) {
  const store = {
    get: (id: string, revision?: number) =>
      revision === undefined
        ? [...records].reverse().find((r) => r.knowledgeId === id)
        : records.find((r) => r.knowledgeId === id && r.revision === revision),
    releaseWithdrawal: () => null,
  };
  const fake: AnyRecord = Object.create(KnowledgeService.prototype);
  Object.assign(fake, {
    store,
    contributions: new Map(),
    visible: () => true,
    assertRegionWatermarkOpen: () => undefined,
    boundSnapshot: () => undefined,
    withSourceRedaction: (items: AnyRecord[]) => items,
    withApplicabilityUnknownFlags: (items: AnyRecord[]) => items,
    withCurrencyUnknownFlags: (items: AnyRecord[]) => items,
    recordRetrievalUsageFacts: () => undefined,
    recordRetrievalCall: () => undefined,
  });
  return fake;
}

function run(records: AnyRecord[], options: AnyRecord) {
  const service = makeService(records);
  return service.searchPinned(CTX, makeSnapshot(records), { viewerKind: 'service', ...options }, { frozenProfile: null });
}

test('roleId 命中：跨岗排除并记 ROLE_NOT_APPLICABLE，未标岗共享保留', () => {
  const records = [makeRecord('r1', ['clinician']), makeRecord('r2', ['nurse']), makeRecord('r3')];
  const result = run(records, { roleId: 'clinician' });
  assert.deepEqual(result.items.map((item: AnyRecord) => item.knowledgeId).sort(), ['r1', 'r3']);
  assert.equal(result.total, 2);
  assert.equal(result.matched, 2);
  assert.deepEqual(result.roleFilter, { requested: 'clinician', applied: true, taggedScanned: 2, untaggedScanned: 1, excluded: 1 });
  assert.equal('degraded' in result.roleFilter, false);
  assert.ok(
    result.excludedReasons.some((e: AnyRecord) => e.knowledgeId === 'r2' && e.reason === 'ROLE_NOT_APPLICABLE'),
    `excludedReasons 应含 r2/ROLE_NOT_APPLICABLE: ${JSON.stringify(result.excludedReasons)}`,
  );
  assert.deepEqual(result.evidence.excluded, []);
  assert.equal(result.evidence.status, 'BOUND');
});

test('候选池无 roles 声明：显式降级 ROLE_DIMENSION_NOT_COVERED，不排除共享条目', () => {
  const result = run([makeRecord('s1')], { roleId: 'clinician' });
  assert.equal(result.total, 1);
  assert.deepEqual(result.roleFilter, {
    requested: 'clinician',
    applied: false,
    taggedScanned: 0,
    untaggedScanned: 1,
    excluded: 0,
    degraded: 'ROLE_DIMENSION_NOT_COVERED',
  });
});

test('未传 roleId：旧语义不变，不产出 roleFilter', () => {
  const records = [makeRecord('r1', ['clinician']), makeRecord('r2', ['nurse']), makeRecord('r3')];
  const result = run(records, {});
  assert.equal(result.total, 3);
  assert.equal('roleFilter' in result, false);
  assert.equal(result.excludedReasons.length, 0);
});

test('非法 roleId 在固定快照入口即拒绝（与活库检索同口径）', () => {
  assert.throws(() => run([makeRecord('r1', ['clinician'])], { roleId: 'bad role!' }));
});

test('过滤后计数与分页：total 为岗位收窄后集合，逐页不重不漏', () => {
  const records = [
    makeRecord('p1', ['clinician']),
    makeRecord('p2', ['nurse']),
    makeRecord('p3', ['clinician']),
    makeRecord('p4'),
    makeRecord('p5', ['nurse']),
  ];
  const seen: string[] = [];
  for (const offset of [0, 1, 2]) {
    const page = run(records, { roleId: 'clinician', offset, limit: 1 });
    assert.equal(page.total, 3);
    assert.equal(page.matched, 3);
    assert.equal(page.items.length, 1);
    assert.equal(page.nextOffset, offset < 2 ? offset + 1 : null);
    assert.equal(page.roleFilter.excluded, 2);
    seen.push(page.items[0].knowledgeId);
  }
  assert.deepEqual(seen.sort(), ['p1', 'p3', 'p4']);
});

test('searchPinnedForRun：随单受信岗位 resolved.role 透传收窄', () => {
  const records = [makeRecord('r1', ['clinician']), makeRecord('r2', ['nurse']), makeRecord('r3')];
  const snapshot = makeSnapshot(records);
  const service = makeService(records);
  service.runBindingResolver = (runId: string) => (runId === 'run-1' ? { context: { ...CTX }, snapshot, role: { roleId: 'clinician' } } : undefined);
  const result = service.searchPinnedForRun(CTX, 'run-1', { viewerKind: 'service' });
  assert.equal(result.total, 2);
  assert.deepEqual(result.items.map((item: AnyRecord) => item.knowledgeId).sort(), ['r1', 'r3']);
  assert.equal(result.roleFilter.requested, 'clinician');
  assert.equal(result.roleFilter.applied, true);
  assert.equal(result.roleFilter.excluded, 1);
});

test('FR3-CR01 内嵌路径无岗：调用方自报 roleId 被剔除，不产出 roleFilter、不排除', () => {
  const records = [makeRecord('r1', ['clinician']), makeRecord('r2', ['nurse'])];
  const snapshot = makeSnapshot(records);
  const service = makeService(records);
  service.runBindingResolver = (runId: string) => (runId === 'run-2' ? { context: { ...CTX }, snapshot } : undefined);
  const result = service.searchPinnedForRun(CTX, 'run-2', { viewerKind: 'service', roleId: 'nurse' });
  assert.equal(result.total, 2);
  assert.equal('roleFilter' in result, false);
  assert.deepEqual(result.items.map((item: AnyRecord) => item.knowledgeId).sort(), ['r1', 'r2']);
  assert.deepEqual(result.excludedReasons, []);
});

test('FR3-CR02 引用路径无岗：调用方自报 roleId 不生效，不产出 roleFilter', () => {
  const records = [makeRecord('r1', ['clinician']), makeRecord('r2', ['nurse'])];
  const bind = {
    bindId: 'bind-1',
    bindingEpoch: 1,
    bindDigest: 'bind-digest',
    issuedAt: '2026-12-23T00:00:00.000Z',
    validUntil: '2099-01-01T00:00:00.000Z',
    scope: { ...CTX },
    snapshot: makeSnapshot(records),
  };
  const service = makeService(records);
  service.runBindingResolver = () => ({ bindId: 'bind-1', context: { ...CTX } });
  service.resolveBinding = (bindId: string) => (bindId === 'bind-1' ? bind : undefined);
  service.assertContextMatches = () => undefined;
  service.boundProfile = () => null;
  service.applyConsumptionGuard = (_context: unknown, _input: unknown, result: unknown) => result;
  const result = service.readPinned(CTX, { runId: 'run-3' }, { viewerKind: 'service', roleId: 'nurse' });
  assert.equal(result.total, 2);
  assert.equal('roleFilter' in result, false);
  assert.deepEqual(result.items.map((item: AnyRecord) => item.knowledgeId).sort(), ['r1', 'r2']);
});

function makeFtsService(records: AnyRecord[]) {
  const service = makeService(records);
  Object.assign(service.store, {
    ftsEnabled: true,
    ftsPage: (_match: string, _states: unknown, _pluginId: string, _projectId: unknown, _facets: unknown, pageOffset: number, pageLimit: number) => {
      const slice = records.slice(pageOffset, pageOffset + pageLimit);
      return {
        items: slice,
        total: records.length,
        refs: slice.map((r) => ({ id: r.knowledgeId, revision: r.revision, digest: r.contentDigest, state: r.state })),
      };
    },
  });
  service.recordRightsExpiredImpact = () => undefined;
  service.withRevalidationFlags = (items: AnyRecord[]) => items;
  return service;
}

test('FTS 路径纯桩：匹配/共享按岗位收窄，total 保原始 3、narrowedTotal 2、排除 1', () => {
  const records = [makeRecord('f1', ['clinician']), makeRecord('f2', ['nurse']), makeRecord('f3')];
  const service = makeFtsService(records);
  const result = service.search(CTX, { query: 'abcd', roleId: 'clinician', viewerKind: 'service' });
  assert.equal(result.searchMode, 'FTS5_TRIGRAM');
  assert.equal(result.total, 3);
  assert.equal(result.narrowedTotal, 2);
  assert.equal(result.narrowedOut, 1);
  assert.deepEqual(result.items.map((item: AnyRecord) => item.knowledgeId).sort(), ['f1', 'f3']);
  assert.equal(result.roleFilter.requested, 'clinician');
  assert.equal(result.roleFilter.applied, true);
  assert.equal(result.roleFilter.excluded, 1);
  const outcome = withOutcome(result);
  assert.equal(outcome.outcomeCode, null);
  assert.equal(outcome.countedAsNoHit, false);
  assert.equal(outcome.hitCount, 2);
  // 未收窄：narrowedTotal 用原始 total（与 total 一致）
  const plain = service.search(CTX, { query: 'abcd', viewerKind: 'service' });
  assert.equal(plain.total, 3);
  assert.equal(plain.narrowedTotal, plain.total);
});

test('FTS 纯桩全排除：narrowedTotal 真 0、原始 total 保留、不计 KNOWLEDGE_NO_HIT', () => {
  const records = [makeRecord('n1', ['nurse']), makeRecord('n2', ['nurse'])];
  const result = makeFtsService(records).search(CTX, { query: 'abcd', roleId: 'clinician', viewerKind: 'service' });
  assert.equal(result.total, 2);
  assert.equal(result.narrowedTotal, 0);
  assert.deepEqual(result.items, []);
  const outcome = withOutcome(result);
  assert.equal(outcome.outcomeCode, null);
  assert.equal(outcome.countedAsNoHit, false);
  assert.equal(outcome.hitCount, 0);
});

test('FTS 纯桩后页/截断/未扫尽：narrowedTotal 未知为 null，hitCount null 不伪命中不计零', () => {
  const records = [makeRecord('f1', ['clinician']), makeRecord('f2', ['nurse']), makeRecord('f3')];
  const later = makeFtsService(records).search(CTX, { query: 'abcd', roleId: 'clinician', offset: 1, viewerKind: 'service' });
  assert.equal(later.total, 3);
  assert.equal(later.narrowedTotal, null);
  const laterOutcome = withOutcome(later);
  assert.equal(laterOutcome.outcomeCode, null);
  assert.equal(laterOutcome.countedAsNoHit, false);
  assert.equal(laterOutcome.hitCount, null);

  const many = Array.from({ length: 30 }, (_, i) => makeRecord(`m${i}`, ['nurse']));
  const truncated = makeFtsService(many).search(CTX, { query: 'abcd', roleId: 'clinician', limit: 2, viewerKind: 'service' });
  assert.equal(truncated.total, 30);
  assert.equal(truncated.narrowedTotal, null);
  assert.equal(truncated.truncated, true);
  const truncatedOutcome = withOutcome(truncated);
  assert.equal(truncatedOutcome.outcomeCode, null);
  assert.equal(truncatedOutcome.countedAsNoHit, false);
  assert.equal(truncatedOutcome.hitCount, null);
});

/** EL-08F6：直接驱动生产共用工厂 createFileBindingDecision（live/混合、search_pinned、searchBound 三入口共用），
 *  不启动 apply、不接 PG、不写临时文件；仅注入读 runId / 严格解析绑定 / 授岗源 / 绑定租户。 */
function bindingDecision(overrides: Record<string, unknown> = {}, requireService = false) {
  const calls: Array<[string, ...unknown[]]> = [];
  const resolved = { context: { ...CTX, projectId: 'proj-1' }, role: { roleId: 'clinician' } };
  const deps = {
    readRunId: (p: string) => { calls.push(['readRunId', p]); return 'run-9'; },
    resolveBinding: (p: string, runId: string, req: boolean) => {
      calls.push(['resolveBinding', p, runId, req]);
      return resolved;
    },
    grantedRole: (runId: string) => { calls.push(['grantedRole', runId]); return 'clinician'; },
    bindingTenant: (p: string | undefined) => { calls.push(['bindingTenant', p]); return undefined; },
    ...overrides,
  };
  return { decide: createFileBindingDecision(deps as never, requireService), calls };
}

test('EL-08F6 绑定/live/混合/pinned 共用决策：缺 runId 拒 KNOWLEDGE_RUN_BINDING_UNAVAILABLE，不调用解析', () => {
  const { decide, calls } = bindingDecision({ readRunId: () => undefined });
  assert.throws(() => decide('b.json'), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  assert.equal(calls.length, 0);
});

test('EL-08F6 三入口共用决策：解析失败拒，不回读裸 role、不调用授岗源', () => {
  const { decide, calls } = bindingDecision({ resolveBinding: () => undefined });
  assert.throws(() => decide('b.json'), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  assert.equal(calls.some(([k]) => k === 'grantedRole'), false);
});

test('EL-08F6 三入口共用决策：严格解析对象无岗不派生 roleId，不回读裸 role', () => {
  const { decide, calls } = bindingDecision({ resolveBinding: () => ({ context: { ...CTX, projectId: 'proj-1' } }) });
  assert.equal(decide('b.json').roleId, undefined);
  assert.equal(calls.some(([k]) => k === 'grantedRole'), false);
});

test('EL-08F6 三入口共用决策：授予岗位与绑定岗位一致通过并返回 roleId', () => {
  const { decide } = bindingDecision();
  assert.equal(decide('b.json').roleId, 'clinician');
});

test('EL-08F6 三入口共用决策：授予岗位与绑定岗位冲突拒 TRUSTED_ROLE_MISMATCH', () => {
  const { decide } = bindingDecision({ grantedRole: () => 'nurse' });
  assert.throws(
    () => decide('b.json'),
    (e: unknown) => e instanceof TrustedRoleError && (e as { code?: string }).code === TRUSTED_ROLE_MISMATCH,
  );
});

test('EL-08F6 三入口共用决策：无授予源沿用原判，绑定岗位照常收窄', () => {
  const { decide } = bindingDecision({ grantedRole: () => undefined });
  assert.equal(decide('b.json').roleId, 'clinician');
});

test('EL-08F6 三入口共用决策：production 参数透传到严格解析器', () => {
  const prod = bindingDecision({}, true);
  prod.decide('b.json');
  assert.deepEqual(prod.calls.find(([k]) => k === 'resolveBinding'), ['resolveBinding', 'b.json', 'run-9', true]);
  const nonProd = bindingDecision({}, false);
  nonProd.decide('b.json');
  assert.deepEqual(nonProd.calls.find(([k]) => k === 'resolveBinding'), ['resolveBinding', 'b.json', 'run-9', false]);
});

test('EL-08F7 共用决策：空串/纯空格 runId 拒 KNOWLEDGE_RUN_BINDING_UNAVAILABLE 且不调用解析器', () => {
  for (const bad of ['', '   ', '\t\n']) {
    const { decide, calls } = bindingDecision({ readRunId: () => bad });
    assert.throws(() => decide('b.json'), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
    assert.equal(calls.some(([k]) => k === 'resolveBinding'), false, `runId=${JSON.stringify(bad)}`);
  }
});
