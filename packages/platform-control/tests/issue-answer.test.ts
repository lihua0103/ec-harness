/** 发现项回答的存储、映射与路由：回答只追加不覆盖，修订号即该发现项的最大 sequence；
 *  映射按分类/归属/档位给出条目，回答过期抛 ISSUE_REVISION_STALE 且零写入；
 *  路由用 node:http 最小适配层验证匹配、鉴权、写口透传与错误码到状态码的映射。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import type { RunRecord } from '../src/store.js';
import type { RunFinding } from '../src/service.js';
import { createReleaseAndRunTables, createReportingTables } from '../src/schema-tables.js';
import { applyIssueAnswerSchema } from '../src/api-data/issue-answer-schema.js';
import { answersForRun, appendAnswer } from '../src/api-data/issue-answer-store.js';
import { issuesOfRun } from '../src/api-data/issues.js';
import {
  handleIssueRequest,
  matchIssueRoute,
  type IssueRequest,
  type IssueRouteDeps,
} from '../src/api-data/issue-answer-routes.js';
import { typedErrorCode, typedErrorCodeStatus } from '../src/http-error-status.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const operator: Principal = { actorId: 'user:jia', kind: 'operator' };
const AT = '2026-12-10T00:00:00.000Z';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 内存库 + run_findings + finding_answers 两张表；runs 表只用来满足报表表建索引的前置。 */
function fixture(t: TestContext): PgConnection {
  const db = openFixtureDb(t);
  createReleaseAndRunTables(db);
  createReportingTables(db);
  applyIssueAnswerSchema(db);
  return db;
}

/** 往 run_findings 里放一条发现项（生产里由 findingsReplace 整批写，这里只放单条）。 */
function seedFinding(db: PgConnection, runId: string, finding: RunFinding): void {
  db.prepare(
    'INSERT INTO run_findings(run_id,finding_key,kind,severity,summary,fields,created_at) VALUES(?,?,?,?,?,?,?)',
  ).run(runId, finding.key, finding.kind, finding.severity ?? null, finding.summary ?? null, null, AT);
}

const runRecord = (overrides: Partial<RunRecord> = {}): RunRecord => ({
  runId: 'run-1',
  workId: 'work-1',
  appId: 'app-1',
  appVersion: '1',
  snapshot: { state: 'SUCCEEDED', revision: 1 },
  ...overrides,
} as unknown as RunRecord);

test('四类各一例：kind 命中类别名时分类与归属逐类正确', (t) => {
  const findings: RunFinding[] = [
    { key: 'k-clar', kind: 'clarification' },
    { key: 'k-native', kind: 'native-authorization' },
    { key: 'k-env', kind: 'environment-failure' },
    { key: 'k-biz', kind: 'business-review' },
  ];
  const items = issuesOfRun({ runId: 'run-1', workId: 'work-1', revision: 1, findings, owner: { workCreatedBy: 'user:jia' } });
  assert.deepEqual(items.map((item) => item.category), [
    'clarification', 'native-authorization', 'environment-failure', 'business-review',
  ]);
  assert.deepEqual(items.map((item) => item.declared), [true, true, true, true]);
  assert.deepEqual(items.map((item) => item.owningSide), [
    'asking-operator', 'platform-administrator', 'environment-operator', 'business-reviewer',
  ]);
  assert.deepEqual(items.map((item) => item.assignee), [
    'user:jia', 'platform-administrator', 'environment-operator', 'user:jia',
  ]);
});

test('未声明归 clarification 且 declared 为 false；声明映射命中则按声明分类', (t) => {
  const items = issuesOfRun({
    runId: 'run-1',
    workId: 'work-1',
    revision: 1,
    findings: [{ key: 'k-ae', kind: 'AE_DISCREPANCY' }, { key: 'k-pd', kind: 'PROTOCOL_DEVIATION' }],
    declaredCategories: { AE_DISCREPANCY: 'business-review' },
  });
  assert.equal(items[0].category, 'business-review');
  assert.equal(items[0].declared, true);
  assert.equal(items[1].category, 'clarification');
  assert.equal(items[1].declared, false);
});

test('档位由 severity 映射：error→A1、warning→A2、info 与缺省→A3', (t) => {
  const findings: RunFinding[] = [
    { key: 'k-e', kind: 'business-review', severity: 'error' },
    { key: 'k-w', kind: 'business-review', severity: 'warning' },
    { key: 'k-i', kind: 'business-review', severity: 'info' },
    { key: 'k-none', kind: 'business-review' },
  ];
  const items = issuesOfRun({ runId: 'run-1', workId: 'work-1', revision: 1, findings });
  assert.deepEqual(items.map((item) => item.tier), ['A1', 'A2', 'A3', 'A3']);
  assert.deepEqual(items.map((item) => item.eligibleForTodo), [true, false, false, false]);
  assert.deepEqual(items.map((item) => item.eligibleForHumanDecision), [true, true, true, true]);
});

test('回答后修订号 +1、answers 列表带作答人与时刻', (t) => {
  const db = fixture(t);
  seedFinding(db, 'run-1', { key: 'k-1', kind: 'business-review', severity: 'error' });
  assert.equal(appendAnswer(db, {
    runId: 'run-1', findingKey: 'k-1', expectedRevision: 0, answer: '  同意入组  ', answeredBy: 'user:jia', answeredAt: AT,
  }), 1);
  const grouped = answersForRun(db, 'run-1');
  assert.deepEqual(grouped['k-1'], [{ sequence: 1, answer: '同意入组', answeredBy: 'user:jia', answeredAt: AT }]);
  const items = issuesOfRun({
    runId: 'run-1', workId: 'work-1', revision: 1,
    findings: [{ key: 'k-1', kind: 'business-review', severity: 'error' }],
    answers: grouped,
  });
  assert.equal(items[0].revision, 1);
  assert.deepEqual(items[0].answers, [{ sequence: 1, answer: '同意入组', answeredBy: 'user:jia', answeredAt: AT }]);
});

test('expectedRevision 过期抛 ISSUE_REVISION_STALE 且不写入', (t) => {
  const db = fixture(t);
  seedFinding(db, 'run-1', { key: 'k-1', kind: 'clarification' });
  appendAnswer(db, { runId: 'run-1', findingKey: 'k-1', expectedRevision: 0, answer: '第一答', answeredBy: 'user:jia', answeredAt: AT });
  assert.throws(
    () => appendAnswer(db, { runId: 'run-1', findingKey: 'k-1', expectedRevision: 0, answer: '过期答', answeredBy: 'user:jia', answeredAt: AT }),
    isPlatformError('ISSUE_REVISION_STALE'),
  );
  const grouped = answersForRun(db, 'run-1');
  assert.equal(grouped['k-1']?.length, 1);
  assert.equal(grouped['k-1']?.[0].answer, '第一答');
});

test('finding 不存在抛 ISSUE_NOT_FOUND', (t) => {
  const db = fixture(t);
  assert.throws(
    () => appendAnswer(db, { runId: 'run-1', findingKey: 'missing', expectedRevision: 0, answer: 'x', answeredBy: 'user:jia', answeredAt: AT }),
    isPlatformError('ISSUE_NOT_FOUND'),
  );
});

test('空白回答抛 ISSUE_ANSWER_INVALID 且不写入', (t) => {
  const db = fixture(t);
  seedFinding(db, 'run-1', { key: 'k-1', kind: 'clarification' });
  assert.throws(
    () => appendAnswer(db, { runId: 'run-1', findingKey: 'k-1', expectedRevision: 0, answer: '   ', answeredBy: 'user:jia', answeredAt: AT }),
    isPlatformError('ISSUE_ANSWER_INVALID'),
  );
  assert.deepEqual(answersForRun(db, 'run-1'), {});
});

test('端口缺失时的退回形状：无回答、未声明、不编造负责人', (t) => {
  const items = issuesOfRun({
    runId: 'run-1',
    workId: 'work-1',
    revision: 1,
    findings: [{ key: 'k-1', kind: 'AE_DISCREPANCY', severity: 'error' }],
  });
  assert.equal(items[0].category, 'clarification');
  assert.equal(items[0].declared, false);
  assert.equal(items[0].revision, 0);
  assert.equal('answers' in items[0], false);
  assert.equal('assignee' in items[0], false);
  assert.equal(items[0].eligibleForTodo, false);
});

test('路由匹配：方法与路径形状逐段核对，key 解码', (t) => {
  assert.deepEqual(matchIssueRoute('POST', ['api', 'runs', 'run-1', 'findings', 'k%201', 'answer']), {
    runId: 'run-1', findingKey: 'k 1',
  });
  assert.equal(matchIssueRoute('GET', ['api', 'runs', 'run-1', 'findings', 'k-1', 'answer']), null);
  assert.equal(matchIssueRoute('POST', ['api', 'runs', 'run-1', 'findings', 'k-1']), null);
  assert.equal(matchIssueRoute('POST', ['api', 'works', 'run-1', 'findings', 'k-1', 'answer']), null);
});

test('路由透传：鉴权 run.review、写回答、返回同形条目；过期回答按 409 映射', async (t) => {
  const db = fixture(t);
  seedFinding(db, 'run-1', { key: 'k-1', kind: 'business-review', severity: 'error' });
  const calls: string[] = [];
  const deps: IssueRouteDeps = {
    authorize: (_principal, action) => { calls.push(action); },
    getRun: (runId) => runRecord({ runId }),
    findings: (runId) => (runId === 'run-1'
      ? [{ key: 'k-1', kind: 'business-review', severity: 'error' } satisfies RunFinding]
      : []),
    answersOf: (runId) => answersForRun(db, runId),
    appendAnswer: (input) => appendAnswer(db, input),
    workCreatedByOf: () => 'user:jia',
    now: () => AT,
  };
  const request = (body: unknown): IssueRequest => ({
    method: 'POST',
    segments: ['api', 'runs', 'run-1', 'findings', 'k-1', 'answer'],
    body,
    principal: operator,
  });

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      try {
        const result = handleIssueRequest(deps, {
          method: req.method ?? 'GET',
          segments: url.pathname.split('/').filter(Boolean),
          body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
          principal: operator,
        });
        res.writeHead(result?.status ?? 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result?.body ?? null));
      } catch (error) {
        const code = typedErrorCode(error);
        res.writeHead(code ? typedErrorCodeStatus(code) : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code }));
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const post = async (body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/runs/run-1/findings/k-1/answer`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  try {
    const first = await post({ answer: '同意', expectedRevision: 0 });
    assert.equal(first.status, 200);
    assert.equal(first.body.id, 'run-1:k-1');
    assert.equal(first.body.revision, 1);
    assert.equal(first.body.assignee, 'user:jia');
    assert.equal((first.body.answers as unknown[]).length, 1);
    assert.deepEqual(calls, ['run.review']);

    const stale = await post({ answer: '过期', expectedRevision: 0 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'ISSUE_REVISION_STALE');

    const blank = await post({ answer: '   ', expectedRevision: 1 });
    assert.equal(blank.status, 400);
    assert.equal(blank.body.code, 'ISSUE_ANSWER_INVALID');

    assert.throws(() => handleIssueRequest(deps, {
      method: 'POST',
      segments: ['api', 'runs', 'run-1', 'findings', 'nope', 'answer'],
      body: { answer: 'x', expectedRevision: 0 },
      principal: operator,
    }), isPlatformError('ISSUE_NOT_FOUND'));
    assert.equal(handleIssueRequest(deps, {
      method: 'GET',
      segments: ['api', 'issues'],
      body: undefined,
      principal: operator,
    }), null);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
});
