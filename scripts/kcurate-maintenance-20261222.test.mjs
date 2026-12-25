// kcurate-maintenance-20261222 的纯函数与 dry-run/apply 行为测试（node --test + mock fetch）。
// 覆盖：参数解析、标题分组保最早、归档计划（保护/锚点/幂等跳过/显式点名）、处置分诊（三选一）、
// CAS 请求体构造、operator 头构造、URL 编码、导出脱敏、dry-run 不触写、401 中止、CAS 陈旧重试。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACTIVE_RUN_STATES,
  buildCaseFetchBody,
  buildDisposeBody,
  buildOperatorHeaders,
  caseIdFromTitle,
  createClient,
  decideDispositionPlan,
  exitCodeForSummary,
  groupWorksByTitle,
  listKcurateWorks,
  listPendingCases,
  main,
  parseArgs,
  planArchives,
  redactCaseForExport,
  resolveDefaultScope,
  runArchiveDuplicates,
  runDisposeCases,
  runExportBackup,
  runVerify,
  workArchivePath,
  workExportProjection,
} from './kcurate-maintenance-20261222.mjs';

const KNOWLEDGE = 'http://k.test';
const CONTROL = 'http://c.test';

const work = (workId, title, state, createdAt, extra = {}) => ({
  workId, title, state, createdAt, updatedAt: createdAt,
  projectId: 'p1', appId: 'ec.platform.knowledge-curation', appVersion: '1.0.0',
  createdBy: 'service:kcurate', ...extra,
});
const pendingCase = (caseId, { createdAt, updatedAt, projectId = 'p1', pluginId = 'dm-dvp' } = {}) => ({
  caseId, pluginId, projectId, status: 'PENDING',
  createdAt: createdAt ?? '2026-12-20T10:00:00.000Z', updatedAt: updatedAt ?? createdAt ?? '2026-12-20T10:00:00.000Z',
  hypothesisKey: `h:${caseId}`, sourceEvent: { eventId: `learning-fresh:r1:${caseId}`, semantics: { evidence: { artifactRef: 'x' } } },
});

/** mock fetch：路由按正则+方法匹配；body 直接返回或 handler(call) 动态生成；calls 记录全部请求。 */
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, method, body });
    const match = routes.find((route) => route.test.test(path) && (route.method ?? 'GET') === method);
    if (!match) return { status: 404, json: async () => ({ ok: false, error: 'ROUTE_NOT_MOCKED' }) };
    if (match.handler) {
      const resolved = match.handler({ path, method, body });
      return { status: resolved.status ?? 200, json: async () => resolved.body };
    }
    return { status: match.status ?? 200, json: async () => match.body };
  };
  return { calls, fetchImpl };
}

/** 个案清单 mock：项目桶返回 rows，无项目桶（context 无 projectId）返回 []。 */
const listRoute = (rows) => ({
  test: /^\/learning\/cases\/list$/,
  method: 'POST',
  handler: ({ body }) => ({
    status: 200,
    body: { ok: true, result: body?.context?.projectId ? rows : [] },
  }),
});

test('parseArgs：子命令、取值旗标、布尔旗标、可重复旗标与未知旗标', () => {
  const parsed = parseArgs([
    'dispose-cases', '--disposition', 'NO_REUSABLE', '--reason', 'r', '--keep-newest', '3',
    '--apply', '--limit', '50', '--archive-work-id', 'w1', '--archive-work-id', 'w2',
  ]);
  assert.equal(parsed.subcommand, 'dispose-cases');
  assert.equal(parsed.options['--disposition'], 'NO_REUSABLE');
  assert.equal(parsed.options['--keep-newest'], '3');
  assert.equal(parsed.options['--limit'], '50');
  assert.deepEqual(parsed.options['--archive-work-id'], ['w1', 'w2']);
  assert.deepEqual([...parsed.options.flags], ['--apply']);
  assert.equal(parsed.errors.length, 0);

  const bad = parseArgs(['verify', '--nope', 'x', '--reason']);
  assert.equal(bad.errors.length, 3);
  assert.ok(bad.errors[0].includes('--nope'));
  assert.ok(bad.errors[1].includes('x'));
  assert.ok(bad.errors[2].includes('--reason'));
});

test('parseArgs 数字旗标：非整数/越界进 errors，不静默回退', () => {
  for (const [flag, value] of [['--limit', 'abc'], ['--interval-ms', '0'], ['--keep-newest', 'x'], ['--max-retries', '1.5'], ['--timeout-ms', '-1']]) {
    const parsed = parseArgs(['dispose-cases', flag, value]);
    assert.equal(parsed.errors.length, 1, `${flag} ${value} 应报错`);
    assert.ok(parsed.errors[0].includes(flag));
    assert.equal(parsed.options[flag], undefined, `${flag} 非法取值不得写入 options`);
  }
  const ok = parseArgs(['dispose-cases', '--limit', '0', '--max-retries', '0', '--interval-ms', '300']);
  assert.equal(ok.errors.length, 0);
});

test('caseIdFromTitle：kcurate 前缀解析，非 kcurate 标题不猜', () => {
  assert.equal(caseIdFromTitle('kcurate:abc-123'), 'abc-123');
  assert.equal(caseIdFromTitle('别的标题'), null);
  assert.equal(caseIdFromTitle('kcurate:'), null);
  assert.equal(caseIdFromTitle(undefined), null);
});

test('groupWorksByTitle：组内 createdAt 最早者为锚点，同秒按 workId 稳定排序', () => {
  const groups = groupWorksByTitle([
    work('w3', 'kcurate:c1', 'ACTIVE', '2026-12-03T00:00:00.000Z'),
    work('w2', 'kcurate:c1', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
    work('w1b', 'kcurate:c1', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
    work('w9', 'kcurate:c2', 'ACTIVE', '2026-12-05T00:00:00.000Z'),
    work('wx', 'not-kcurate', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
  ]);
  assert.equal(groups.length, 3);
  const c1 = groups.find((group) => group.caseId === 'c1');
  assert.equal(c1.anchor.workId, 'w1b');
  assert.deepEqual(c1.works.map((entry) => entry.workId), ['w1b', 'w2', 'w3']);
});

test('planArchives：保护 PENDING 案件全部 Work；非保护组归档重复、保锚点；已归档幂等跳过', () => {
  const works = [
    work('anchor-1', 'kcurate:c-settled', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
    work('dup-1', 'kcurate:c-settled', 'ACTIVE', '2026-12-02T00:00:00.000Z'),
    work('dup-2', 'kcurate:c-settled', 'ARCHIVED', '2026-12-03T00:00:00.000Z'),
    work('p-anchor', 'kcurate:c-pending', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
    work('p-dup', 'kcurate:c-pending', 'ACTIVE', '2026-12-02T00:00:00.000Z'),
  ];
  const plan = planArchives(works, { protectedCaseIds: new Set(['c-pending']) });
  assert.deepEqual(plan.archive.map((entry) => entry.workId), ['dup-1']);
  assert.equal(plan.archive[0].reason, 'DUPLICATE');
  const skipByWork = Object.fromEntries(plan.skip.map((entry) => [entry.workId, entry.reason]));
  assert.equal(skipByWork['anchor-1'], 'ANCHOR_KEEP');
  assert.equal(skipByWork['dup-2'], 'ALREADY_ARCHIVED');
  assert.equal(skipByWork['p-anchor'], 'PROTECTED_ANCHOR_PENDING');
  assert.equal(skipByWork['p-dup'], 'PROTECTED_DUPLICATE_PENDING');
});

test('planArchives：--include-settled-anchors 才归档已结算组锚点；显式 workId 覆盖锚点/保护跳过', () => {
  const works = [
    work('anchor-1', 'kcurate:c-settled', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
    work('dup-1', 'kcurate:c-settled', 'ACTIVE', '2026-12-02T00:00:00.000Z'),
    work('p-anchor', 'kcurate:c-pending', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
    work('gone', 'kcurate:c-gone', 'ARCHIVED', '2026-12-01T00:00:00.000Z'),
  ];
  const withAnchors = planArchives(works, { protectedCaseIds: new Set(['c-pending']), includeSettledAnchors: true });
  assert.deepEqual(withAnchors.archive.map((entry) => [entry.workId, entry.reason]),
    [['anchor-1', 'SETTLED_ANCHOR'], ['dup-1', 'DUPLICATE']]);
  assert.ok(withAnchors.skip.every((entry) => entry.reason !== 'ANCHOR_KEEP'));

  const explicit = planArchives(works, {
    protectedCaseIds: new Set(['c-pending']),
    extraWorkIds: ['zz-explicit', 'anchor-1', 'p-anchor', 'gone'],
  });
  const explicitById = Object.fromEntries(explicit.archive.map((entry) => [entry.workId, entry.reason]));
  assert.equal(explicitById['zz-explicit'], 'EXPLICIT');
  assert.equal(explicitById['anchor-1'], 'EXPLICIT');
  assert.equal(explicitById['p-anchor'], 'EXPLICIT');
  assert.equal(explicitById.gone, undefined);
  assert.ok(explicit.skip.some((entry) => entry.workId === 'gone' && entry.reason === 'ALREADY_ARCHIVED'));
  assert.equal(explicit.archive.find((entry) => entry.workId === 'dup-1')?.reason, 'DUPLICATE');
});

test('decideDispositionPlan：--keep-newest 取最新 n；--keep-cases 保留指定；--case-ids 点名处置；口径必须三选一', () => {
  const cases = [
    pendingCase('old', { createdAt: '2026-12-01T00:00:00.000Z' }),
    pendingCase('mid', { createdAt: '2026-12-02T00:00:00.000Z' }),
    pendingCase('new', { createdAt: '2026-12-03T00:00:00.000Z' }),
  ];
  const keepNewest = decideDispositionPlan(cases, { keepNewest: 1 });
  assert.deepEqual(keepNewest.keep.map((record) => record.caseId), ['new']);
  assert.equal(keepNewest.dispose.length, 2);

  const keepCases = decideDispositionPlan(cases, { keepCases: ['old', 'ghost'] });
  assert.deepEqual(keepCases.keep.map((record) => record.caseId), ['old']);
  assert.deepEqual(keepCases.notFound, ['ghost']);
  assert.equal(keepCases.dispose.length, 2);

  const byIds = decideDispositionPlan(cases, { caseIds: ['mid', 'ghost'] });
  assert.deepEqual(byIds.dispose.map((record) => record.caseId), ['mid']);
  assert.deepEqual(byIds.notFound, ['ghost']);

  assert.equal(decideDispositionPlan(cases, {}).errors.length, 1);
  assert.equal(decideDispositionPlan(cases, { keepNewest: 1, keepCases: ['old'] }).errors.length, 1);
  assert.equal(decideDispositionPlan(cases, { keepNewest: 0 }).errors.length, 1);
  assert.equal(decideDispositionPlan(cases, { keepNewest: 'x' }).errors.length, 1);
});

test('buildDisposeBody：CAS 带 expectedUpdatedAt，scope 精确匹配，主体不入请求体；reason 必填', () => {
  const record = pendingCase('c9');
  const body = buildDisposeBody({ record, disposition: 'NO_REUSABLE', reason: '清理' });
  assert.deepEqual(body, {
    context: { pluginId: 'dm-dvp', projectId: 'p1' },
    caseId: 'c9',
    disposition: 'NO_REUSABLE',
    reason: '清理',
    expectedUpdatedAt: '2026-12-20T10:00:00.000Z',
  });
  const projectless = buildDisposeBody({
    record: { ...record, projectId: undefined }, disposition: 'CONFLICT', reason: 'r',
  });
  assert.deepEqual(projectless.context, { pluginId: 'dm-dvp' });
  assert.throws(() => buildDisposeBody({ record, disposition: 'NO_REUSABLE', reason: ' ' }), /REASON_REQUIRED/);
  assert.throws(() => buildDisposeBody({ record, disposition: 'OTHER', reason: 'r' }), /DISPOSITION_INVALID/);
  assert.throws(() => buildDisposeBody({ record: null, disposition: 'PENDING', reason: 'r' }), /CASE_INVALID/);
  assert.deepEqual(buildCaseFetchBody(record), { context: { pluginId: 'dm-dvp', projectId: 'p1' }, caseId: 'c9' });
});

test('buildOperatorHeaders：Bearer 头与转发头齐全；缺 token/subject 失败关闭', () => {
  const headers = buildOperatorHeaders({ token: 't0k', subject: 'operator:local-workbench', org: 'default', region: 'default' });
  assert.equal(headers.authorization, 'Bearer t0k');
  assert.equal(headers['x-dsh-kind'], 'operator');
  assert.equal(headers['x-dsh-subject'], 'operator:local-workbench');
  assert.equal(headers['x-dsh-org'], 'default');
  assert.equal(headers['x-dsh-region'], 'default');
  assert.throws(() => buildOperatorHeaders({ token: ' ', subject: 's', org: 'o', region: 'r' }), /TOKEN_MISSING/);
  assert.throws(() => buildOperatorHeaders({ token: 't', subject: '', org: 'o', region: 'r' }), /SUBJECT_MISSING/);
});

test('workArchivePath：workId URL 编码进 /api/works/:id/archive', () => {
  assert.equal(workArchivePath('8d789d5d'), '/api/works/8d789d5d/archive');
  assert.equal(workArchivePath('a/b c'), '/api/works/a%2Fb%20c/archive');
  assert.throws(() => workArchivePath(' '), /WORK_ID_INVALID/);
});

test('redactCaseForExport / workExportProjection：只留标识与摘要，不含事件正文', () => {
  const redacted = redactCaseForExport(pendingCase('c1'));
  assert.equal(redacted.caseId, 'c1');
  assert.equal(redacted.sourceEventId, 'learning-fresh:r1:c1');
  assert.deepEqual(redacted.semanticsKeys, ['evidence']);
  assert.equal(redacted.sourceEvent, undefined);
  assert.equal(JSON.stringify(redacted).includes('artifactRef'), false);
  const projected = workExportProjection(work('w1', 'kcurate:c1', 'ACTIVE', '2026-12-01T00:00:00.000Z', { goal: 'goal-text' }));
  assert.equal(projected.caseId, 'c1');
  assert.equal(projected.goal, undefined);
});

test('runDisposeCases 参数校验：disposition/reason 非法直接失败，不触网', async () => {
  const { fetchImpl } = mockFetch([]);
  const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl });
  const summary = await runDisposeCases(client, { pluginId: 'dm-dvp', disposition: 'OTHER', reason: '', flags: new Set() });
  assert.equal(summary.aborted, 'ARGS_INVALID');
  assert.equal(summary.errors.length, 2);
});

test('dry-run 不触写：dispose-cases / archive-duplicate-works 只发只读请求', async () => {
  const disposeMock = mockFetch([
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [{ projectId: 'p1', total: 2, pending: 2 }] } },
    listRoute([pendingCase('c1'), pendingCase('c2')]),
  ]);
  const disposeClient = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: disposeMock.fetchImpl });
  const disposeSummary = await runDisposeCases(disposeClient, {
    pluginId: 'dm-dvp', disposition: 'NO_REUSABLE', reason: '清理', '--keep-newest': '1', flags: new Set(),
  });
  assert.equal(disposeSummary.mode, 'dry-run');
  assert.equal(disposeSummary.planned, 1);
  assert.equal(disposeSummary.keep, 1);
  assert.ok(disposeMock.calls.every((call) => !call.path.startsWith('/learning/cases/dispose')));

  const archiveMock = mockFetch([
    { test: /^\/api\/works\?/, body: { items: [work('a1', 'kcurate:c1', 'ACTIVE', '2026-12-01T00:00:00.000Z'), work('a2', 'kcurate:c1', 'ACTIVE', '2026-12-02T00:00:00.000Z')], total: 2 } },
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [] } },
    listRoute([]),
  ]);
  const archiveClient = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: archiveMock.fetchImpl });
  const archiveSummary = await runArchiveDuplicates(archiveClient, { appId: 'ec.platform.knowledge-curation', pluginId: 'dm-dvp', flags: new Set() });
  assert.equal(archiveSummary.mode, 'dry-run');
  assert.equal(archiveSummary.plannedArchive, 1);
  assert.equal(archiveSummary.planSample[0], 'a2');
  assert.ok(archiveMock.calls.every((call) => !call.path.includes('/archive')));
});

test('apply：dispose 逐案 CAS 读回并带 expectedUpdatedAt 处置；archive 活动 Run 跳过且不触归档', async () => {
  const disposeMock = mockFetch([
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [{ projectId: 'p1', total: 2, pending: 2 }] } },
    listRoute([
      pendingCase('c1', { createdAt: '2026-12-19T10:00:00.000Z', updatedAt: '2026-12-19T11:00:00.000Z' }),
      pendingCase('c2', { createdAt: '2026-12-20T10:00:00.000Z' }),
    ]),
    { test: /^\/learning\/cases\/dispose$/, method: 'POST', body: { ok: true, result: { caseId: 'c1', status: 'NO_REUSABLE' } } },
  ]);
  const disposeClient = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: disposeMock.fetchImpl });
  const summary = await runDisposeCases(disposeClient, {
    pluginId: 'dm-dvp', disposition: 'NO_REUSABLE', reason: '清理', '--keep-newest': '1',
    apply: true, flags: new Set(['--apply']),
  });
  assert.equal(summary.success, 1);
  assert.equal(summary.failed, 0);
  const disposeCall = disposeMock.calls.find((call) => call.path === '/learning/cases/dispose');
  assert.equal(disposeCall.body.expectedUpdatedAt, '2026-12-19T11:00:00.000Z');
  assert.equal(disposeCall.body.caseId, 'c1');

  const archiveMock = mockFetch([
    { test: /^\/api\/works\?/, body: { items: [work('run-w', 'kcurate:c9', 'ACTIVE', '2026-12-01T00:00:00.000Z')], total: 1 } },
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [] } },
    { test: /^\/learning\/cases\/list$/, method: 'POST', body: { ok: true, result: [] } },
    { test: /^\/api\/works\/run-w\/runs/, body: { items: [{ state: ACTIVE_RUN_STATES[0], runId: 'r1' }], total: 1 } },
  ]);
  const archiveClient = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: archiveMock.fetchImpl });
  const archiveSummary = await runArchiveDuplicates(archiveClient, {
    appId: 'ec.platform.knowledge-curation', pluginId: 'dm-dvp', apply: true,
    '--archive-work-id': ['run-w'], flags: new Set(['--apply']),
  });
  assert.equal(archiveSummary.activeRunSkipped, 1);
  assert.equal(archiveSummary.archived, 0);
  assert.ok(archiveMock.calls.every((call) => !call.path.endsWith('/archive')));
});

test('apply：无活动 Run 的显式与重复 Work 归档成功计数', async () => {
  const archiveMock = mockFetch([
    {
      test: /^\/api\/works\?/,
      body: {
        items: [
          work('anchor-x', 'kcurate:c-set', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
          work('dup-x', 'kcurate:c-set', 'ACTIVE', '2026-12-02T00:00:00.000Z'),
        ],
        total: 2,
      },
    },
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [] } },
    { test: /^\/learning\/cases\/list$/, method: 'POST', body: { ok: true, result: [] } },
    { test: /^\/api\/works\/dup-x\/runs/, body: { items: [{ state: 'SUCCEEDED', runId: 'r-done', reconciledAt: '2026-12-03T00:00:00.000Z' }], total: 1 } },
    { test: /^\/api\/works\/dup-x\/archive$/, method: 'POST', body: { workId: 'dup-x', state: 'ARCHIVED' } },
  ]);
  const archiveClient = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: archiveMock.fetchImpl });
  const summary = await runArchiveDuplicates(archiveClient, {
    appId: 'ec.platform.knowledge-curation', pluginId: 'dm-dvp', apply: true, flags: new Set(['--apply']),
  });
  assert.equal(summary.archived, 1);
  assert.equal(summary.plannedArchive, 1);
  assert.ok(archiveMock.calls.some((call) => call.path === '/api/works/dup-x/archive' && call.method === 'POST'));
});

test('401 中止：dispose 遇认证错误上抛，不吞不续', async () => {
  const authMock = mockFetch([
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [{ projectId: 'p1', total: 2, pending: 2 }] } },
    listRoute([pendingCase('c1'), pendingCase('c2')]),
    { test: /^\/learning\/cases\/dispose$/, method: 'POST', status: 401, body: { ok: false, error: 'KNOWLEDGE_AUTH_REQUIRED' } },
  ]);
  const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: authMock.fetchImpl });
  await assert.rejects(
    () => runDisposeCases(client, {
      pluginId: 'dm-dvp', disposition: 'NO_REUSABLE', reason: '清理', '--keep-newest': '1',
      apply: true, flags: new Set(['--apply']),
    }),
    (error) => error instanceof Error && String(error.message).includes('AUTH_FAILED:401'),
  );
});

test('CAS 陈旧：LEARNING_CASE_STALE 重取后按最新版本重试成功', async () => {
  let staleSeen = false;
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (method === 'POST' && /^\/learning\/cases\/dispose$/.test(path) && !staleSeen) {
      staleSeen = true;
      return { status: 409, json: async () => ({ ok: false, error: 'LEARNING_CASE_STALE' }) };
    }
    if (method === 'POST' && /^\/learning\/cases\/dispose$/.test(path)) {
      return { status: 200, json: async () => ({ ok: true, result: { caseId: 'c1', status: 'NO_REUSABLE' } }) };
    }
    if (method === 'POST' && /^\/learning\/cases\/projects$/.test(path)) {
      return { status: 200, json: async () => ({ ok: true, result: [{ projectId: 'p1', total: 2, pending: 2 }] }) };
    }
    if (method === 'POST' && /^\/learning\/cases\/list$/.test(path)) {
      const body = init.body ? JSON.parse(init.body) : {};
      if (!body?.context?.projectId) return { status: 200, json: async () => ({ ok: true, result: [] }) };
      const rows = [
        staleSeen
          ? pendingCase('c1', { createdAt: '2026-12-19T10:00:00.000Z', updatedAt: '2026-12-21T08:00:00.000Z' })
          : pendingCase('c1', { createdAt: '2026-12-19T10:00:00.000Z' }),
        pendingCase('c2', { createdAt: '2026-12-20T10:00:00.000Z' }),
      ];
      return { status: 200, json: async () => ({ ok: true, result: rows }) };
    }
    return { status: 404, json: async () => ({ ok: false, error: 'ROUTE_NOT_MOCKED' }) };
  };
  const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl });
  const summary = await runDisposeCases(client, {
    pluginId: 'dm-dvp', disposition: 'NO_REUSABLE', reason: '清理', '--keep-newest': '1',
    apply: true, flags: new Set(['--apply']),
  });
  assert.equal(staleSeen, true);
  assert.equal(summary.failed, 0);
  assert.equal(summary.success, 1);
});

test('planArchives：非 kcurate 前缀标题组一律不进计划（含 includeSettledAnchors 与显式点名）', () => {
  const works = [
    work('k-a', 'kcurate:c1', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
    work('nk1', '别的标题甲', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
    work('nk2', '别的标题甲', 'ACTIVE', '2026-12-02T00:00:00.000Z'),
  ];
  const plan = planArchives(works, { includeSettledAnchors: true, extraWorkIds: ['nk2'] });
  assert.deepEqual(plan.archive.map((entry) => entry.workId), ['k-a']);
  const nkSkips = plan.skip.filter((entry) => entry.caseId === null);
  assert.deepEqual(nkSkips.map((entry) => [entry.workId, entry.reason]),
    [['nk1', 'NON_KCURATE_TITLE'], ['nk2', 'NON_KCURATE_TITLE']]);
});

test('exitCodeForSummary：aborted→1、failed>0→2、正常→0', () => {
  assert.equal(exitCodeForSummary({ aborted: 'ARGS_INVALID', failed: 0 }), 1);
  assert.equal(exitCodeForSummary({ aborted: 'PLAN_INVALID', failed: 0 }), 1);
  assert.equal(exitCodeForSummary({ aborted: 'EXPLICIT_INVALID', failed: 0 }), 1);
  assert.equal(exitCodeForSummary({ failed: 2 }), 2);
  assert.equal(exitCodeForSummary({ failed: 0 }), 0);
  assert.equal(exitCodeForSummary(null), 1);
});

test('main 退出码：非法参数（ARGS_INVALID）与非法数字旗标均 exit 1，不触网', async () => {
  const previous = process.env.DSH_KNOWLEDGE_OPERATOR_TOKEN;
  process.env.DSH_KNOWLEDGE_OPERATOR_TOKEN = 'test-only-token';
  try {
    assert.equal(await main(['dispose-cases', '--disposition', 'OTHER', '--reason', 'r', '--keep-newest', '1']), 1);
    assert.equal(await main(['dispose-cases', '--disposition', 'NO_REUSABLE', '--reason', 'r', '--limit', 'abc']), 1);
  } finally {
    if (previous === undefined) delete process.env.DSH_KNOWLEDGE_OPERATOR_TOKEN;
    else process.env.DSH_KNOWLEDGE_OPERATOR_TOKEN = previous;
  }
});

test('apply：处置条目全部失败 → summary.failed=2（对应退出码 2）', async () => {
  const failMock = mockFetch([
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [{ projectId: 'p1', total: 3, pending: 3 }] } },
    listRoute([
      pendingCase('c1', { createdAt: '2026-12-18T10:00:00.000Z' }),
      pendingCase('c2', { createdAt: '2026-12-19T10:00:00.000Z' }),
      pendingCase('c3', { createdAt: '2026-12-20T10:00:00.000Z' }),
    ]),
    { test: /^\/learning\/cases\/dispose$/, method: 'POST', status: 400, body: { ok: false, error: 'LEARNING_DISPOSITION_INVALID' } },
  ]);
  const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: failMock.fetchImpl });
  const summary = await runDisposeCases(client, {
    pluginId: 'dm-dvp', disposition: 'NO_REUSABLE', reason: '清理', '--keep-newest': '1',
    apply: true, flags: new Set(['--apply']),
  });
  assert.equal(summary.failed, 2);
  assert.equal(exitCodeForSummary(summary), 2);
  assert.equal(failMock.calls.filter((call) => call.path === '/learning/cases/dispose').length, 2);
});


test('decideDispositionPlan：同秒 createdAt 的 keep-newest 按 caseId 稳定 tie-break（保留较大 caseId）', () => {
  const cases = [pendingCase('c1'), pendingCase('c2')];
  const plan = decideDispositionPlan(cases, { keepNewest: 1 });
  assert.deepEqual(plan.keep.map((record) => record.caseId), ['c2']);
  assert.deepEqual(plan.dispose.map((record) => record.caseId), ['c1']);
});

test('listPendingCases：单桶 200 触顶置 cappedBuckets，total>200 记 overCap', async () => {
  const bigMock = mockFetch([
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [{ projectId: 'p1', total: 250, pending: 250 }] } },
    {
      test: /^\/learning\/cases\/list$/, method: 'POST',
      handler: ({ body }) => ({
        status: 200,
        body: { ok: true, result: body?.context?.projectId
          ? Array.from({ length: 200 }, (_, i) => pendingCase(`big-${String(i).padStart(3, '0')}`))
          : [] },
      }),
    },
  ]);
  const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: bigMock.fetchImpl });
  const bucket = await listPendingCases(client, { pluginId: 'dm-dvp', status: 'PENDING' });
  assert.deepEqual(bucket.cappedBuckets, ['p1']);
  assert.deepEqual(bucket.overCap, [{ projectId: 'p1', total: 250 }]);
  assert.equal(bucket.items.length, 200);
});

test('listKcurateWorks：>100 翻页（offset 0/100），聚合 total', async () => {
  const pageMock = mockFetch([
    {
      test: /^\/api\/works\?/,
      handler: ({ path }) => {
        const offset = Number(new URLSearchParams(path.split('?')[1] ?? '').get('offset') ?? '0');
        const size = offset === 0 ? 100 : 60;
        return {
          status: 200,
          body: {
            items: Array.from({ length: size }, (_, i) => work(`w${offset + i}`, `kcurate:c${offset + i}`, 'ACTIVE', `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`)),
            total: 160,
          },
        };
      },
    },
  ]);
  const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: pageMock.fetchImpl });
  const works = await listKcurateWorks(client, 'ec.platform.knowledge-curation');
  assert.equal(works.total, 160);
  assert.equal(works.items.length, 160);
  assert.ok(pageMock.calls.some((call) => call.path.includes('offset=0')));
  assert.ok(pageMock.calls.some((call) => call.path.includes('offset=100')));
});

test('archive-duplicate-works 显式点名：非 kcurate 标题 dry-run 标注 EXPLICIT_NOT_KCURATE；清单外不存在 apply 前拒绝（写零条）', async () => {
  const annotateMock = mockFetch([
    { test: /^\/api\/works\?/, body: { items: [work('nk1', '别的标题甲', 'ACTIVE', '2026-12-01T00:00:00.000Z')], total: 1 } },
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [] } },
    listRoute([]),
  ]);
  const annotateClient = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: annotateMock.fetchImpl });
  const annotated = await runArchiveDuplicates(annotateClient, {
    appId: 'ec.platform.knowledge-curation', pluginId: 'dm-dvp',
    '--archive-work-id': ['nk1'], flags: new Set(),
  });
  assert.equal(annotated.mode, 'dry-run');
  assert.deepEqual(annotated.explicitFailures, [{ workId: 'nk1', code: 'EXPLICIT_NOT_KCURATE' }]);
  assert.equal(exitCodeForSummary(annotated), 0);

  const rejectMock = mockFetch([
    { test: /^\/api\/works\?/, body: { items: [], total: 0 } },
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [] } },
    listRoute([]),
  ]);
  const rejectClient = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: rejectMock.fetchImpl });
  const rejected = await runArchiveDuplicates(rejectClient, {
    appId: 'ec.platform.knowledge-curation', pluginId: 'dm-dvp', apply: true,
    '--archive-work-id': ['ghost'], flags: new Set(['--apply']),
  });
  assert.equal(rejected.aborted, 'EXPLICIT_INVALID');
  assert.deepEqual(rejected.explicitFailures, [{ workId: 'ghost', code: 'EXPLICIT_NOT_FOUND' }]);
  assert.equal(exitCodeForSummary(rejected), 1);
  assert.ok(rejectMock.calls.every((call) => !call.path.endsWith('/archive')));
});

test('archive-duplicate-works 显式点名：清单外但 appId/标题合规的 Work 经 GET 核验后归档', async () => {
  const validMock = mockFetch([
    { test: /^\/api\/works\?/, body: { items: [], total: 0 } },
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [] } },
    listRoute([]),
    { test: /^\/api\/works\/8d789d5d$/, body: { workId: '8d789d5d', title: 'kcurate:cX', state: 'ACTIVE', appId: 'ec.platform.knowledge-curation' } },
    { test: /^\/api\/works\/8d789d5d\/runs/, body: { items: [], total: 0 } },
    { test: /^\/api\/works\/8d789d5d\/archive$/, method: 'POST', body: { workId: '8d789d5d', state: 'ARCHIVED' } },
  ]);
  const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: validMock.fetchImpl });
  const summary = await runArchiveDuplicates(client, {
    appId: 'ec.platform.knowledge-curation', pluginId: 'dm-dvp', apply: true,
    '--archive-work-id': ['8d789d5d'], flags: new Set(['--apply']),
  });
  assert.equal(summary.aborted, undefined);
  assert.equal(summary.archived, 1);
  assert.deepEqual(summary.explicitChecks, [{ workId: '8d789d5d', appId: 'ec.platform.knowledge-curation', kcurate: true }]);
  assert.ok(validMock.calls.some((call) => call.path === '/api/works/8d789d5d/archive' && call.method === 'POST'));
});

test('export-backup：works/pending-cases/outbox 三文件落盘且计数正确', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'kcurate-export-test-'));
  try {
    const backupMock = mockFetch([
      { test: /^\/api\/works\?/, body: { items: [work('w1', 'kcurate:c1', 'ACTIVE', '2026-12-01T00:00:00.000Z')], total: 1 } },
      { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [{ projectId: 'p1', total: 1, pending: 1 }] } },
      listRoute([pendingCase('c1')]),
      { test: /^\/api\/learning\/capture-outbox$/, body: { counts: { PENDING: 5, SENT: 9, DEAD: 2 } } },
    ]);
    const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: backupMock.fetchImpl });
    const summary = await runExportBackup(client, { appId: 'ec.platform.knowledge-curation', pluginId: 'dm-dvp', out: outDir, apply: false });
    assert.equal(summary.worksTotal, 1);
    assert.equal(summary.pendingCases, 1);
    assert.equal(summary.outboxCounts.DEAD, 2);
    assert.ok(existsSync(join(outDir, 'works.json')));
    assert.ok(existsSync(join(outDir, 'pending-cases.json')));
    assert.ok(existsSync(join(outDir, 'outbox.json')));
    const worksFile = JSON.parse(readFileSync(join(outDir, 'works.json'), 'utf8'));
    assert.equal(worksFile.total, 1);
    assert.equal(worksFile.items[0].caseId, 'c1');
    const casesFile = JSON.parse(readFileSync(join(outDir, 'pending-cases.json'), 'utf8'));
    assert.equal(casesFile.items[0].caseId, 'c1');
    assert.equal(JSON.stringify(casesFile).includes('artifactRef'), false);
    const outboxFile = JSON.parse(readFileSync(join(outDir, 'outbox.json'), 'utf8'));
    assert.equal(outboxFile.deadCount, 2);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('verify：只读输出 works/state、重复组、cases/status、outbox dead 计数', async () => {
  const verifyMock = mockFetch([
    {
      test: /^\/api\/works\?/,
      body: {
        items: [
          work('w1', 'kcurate:c1', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
          work('w2', 'kcurate:c1', 'ARCHIVED', '2026-12-02T00:00:00.000Z'),
          work('w3', 'kcurate:c2', 'ACTIVE', '2026-12-03T00:00:00.000Z'),
        ],
        total: 3,
      },
    },
    { test: /^\/learning\/cases\/projects$/, method: 'POST', body: { ok: true, result: [{ projectId: 'p1', total: 1, pending: 1 }] } },
    listRoute([pendingCase('c1')]),
    { test: /^\/api\/learning\/capture-outbox$/, body: { counts: { PENDING: 3, DEAD: 4 } } },
  ]);
  const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: verifyMock.fetchImpl });
  const summary = await runVerify(client, { appId: 'ec.platform.knowledge-curation', pluginId: 'dm-dvp' });
  assert.equal(summary.worksTotal, 3);
  assert.deepEqual(summary.worksByState, { ACTIVE: 2, ARCHIVED: 1 });
  assert.equal(summary.titles, 2);
  assert.equal(summary.titlesWithDuplicates, 1);
  assert.equal(summary.learningCasesByStatus.PENDING, 1);
  assert.equal(summary.outboxDead, 4);
  assert.ok(verifyMock.calls.every((call) => !call.path.includes('/archive') && !call.path.includes('/dispose')));
});

// ---------- 作用域透传（403 LEARNING_PROJECT_FORBIDDEN 返工） ----------

test('resolveDefaultScope：读 deployment.json scopes[0]；缺文件/形状不符返回 {}（不抛错）', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'kcurate-scope-'));
  try {
    const fixture = join(fixtureDir, 'deployment.json');
    writeFileSync(fixture, JSON.stringify({
      config: { knowledgeCuration: { scopes: [{ pluginId: 'dm-dvp', orgId: 'default', region: 'default', projectId: '3efe9c30-bd26-4ca5-8642-4c94d042e277' }] } },
    }));
    const scope = resolveDefaultScope({ deploymentFile: fixture });
    assert.deepEqual(scope, {
      pluginId: 'dm-dvp', orgId: 'default', regionId: 'default',
      projectId: '3efe9c30-bd26-4ca5-8642-4c94d042e277',
    });
    assert.deepEqual(resolveDefaultScope({ deploymentFile: join(fixtureDir, 'missing.json') }), {});
    writeFileSync(fixture, JSON.stringify({ config: { knowledgeCuration: { scopes: [] } } }));
    assert.deepEqual(resolveDefaultScope({ deploymentFile: fixture }), {});
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('listPendingCases 带 projectId：context 携带 pluginId+projectId，且不再调 projects 聚合路由', async () => {
  const scopedMock = mockFetch([
    listRoute([pendingCase('c1')]),
  ]);
  const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: scopedMock.fetchImpl });
  const bucket = await listPendingCases(client, { pluginId: 'dm-dvp', status: 'PENDING', projectId: 'proj-9' });
  assert.equal(bucket.items.length, 1);
  assert.deepEqual(bucket.projects, []);
  const listCalls = scopedMock.calls.filter((call) => call.path === '/learning/cases/list');
  assert.equal(listCalls.length, 1);
  assert.deepEqual(listCalls[0].body.context, { pluginId: 'dm-dvp', projectId: 'proj-9' });
  assert.ok(scopedMock.calls.every((call) => call.path !== '/learning/cases/projects'));
});

test('runDisposeCases 透传 projectId：读回/处置 context 与记录 scope 一致', async () => {
  const scopedDisposeMock = mockFetch([
    listRoute([pendingCase('c1', { createdAt: '2026-12-19T10:00:00.000Z' }), pendingCase('c2', { createdAt: '2026-12-20T10:00:00.000Z' })]),
    { test: /^\/learning\/cases\/dispose$/, method: 'POST', body: { ok: true, result: { caseId: 'c1', status: 'NO_REUSABLE' } } },
  ]);
  const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: scopedDisposeMock.fetchImpl });
  const summary = await runDisposeCases(client, {
    pluginId: 'dm-dvp', projectId: 'proj-9', disposition: 'NO_REUSABLE', reason: '清理',
    '--keep-newest': '1', apply: true, flags: new Set(['--apply']),
  });
  assert.equal(summary.success, 1);
  assert.deepEqual(summary.scope, { pluginId: 'dm-dvp', projectId: 'proj-9', org: undefined, region: undefined, projectIdSource: 'explicit-or-default' });
  const disposeCall = scopedDisposeMock.calls.find((call) => call.path === '/learning/cases/dispose');
  assert.deepEqual(disposeCall.body.context, { pluginId: 'dm-dvp', projectId: 'p1' });
  assert.equal(disposeCall.body.expectedUpdatedAt, '2026-12-19T10:00:00.000Z');
});

test('runVerify/runArchiveDuplicates summary 回显 scope（projectId 透传 projects 不再调用）', async () => {
  const scopedMock = mockFetch([
    { test: /^\/api\/works\?/, body: { items: [work('w1', 'kcurate:c1', 'ACTIVE', '2026-12-01T00:00:00.000Z')], total: 1 } },
    listRoute([pendingCase('c1')]),
    { test: /^\/api\/learning\/capture-outbox$/, body: { counts: { DEAD: 4 } } },
    { test: /^\/api\/works\/w1\/runs/, body: { items: [], total: 0 } },
  ]);
  const client = createClient({ controlUrl: CONTROL, knowledgeUrl: KNOWLEDGE, headers: {}, fetchImpl: scopedMock.fetchImpl });
  const verified = await runVerify(client, { appId: 'ec.platform.knowledge-curation', pluginId: 'dm-dvp', projectId: 'proj-9', org: 'default', region: 'default' });
  assert.deepEqual(verified.scope, { pluginId: 'dm-dvp', projectId: 'proj-9', org: 'default', region: 'default', projectIdSource: 'explicit-or-default' });
  assert.ok(scopedMock.calls.filter((call) => call.path === '/learning/cases/list')
    .every((call) => call.body.context.projectId === 'proj-9'));
  const archived = await runArchiveDuplicates(client, {
    appId: 'ec.platform.knowledge-curation', pluginId: 'dm-dvp', projectId: 'proj-9', flags: new Set(),
  });
  assert.deepEqual(archived.scope.projectId, 'proj-9');
  assert.equal(archived.protectedPendingCases, 1);
});
