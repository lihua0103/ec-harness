import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { applyIssueLedgerSchema } from '../src/review/issue-ledger-schema.js';
import { issueLedgerGet, issueLedgerSave } from '../src/review/issue-ledger-store.js';
import { createIssueLedgerService, parseIssueBusinessKeys } from '../src/review/issue-ledger-service.js';
import type { RunFinding } from '../src/service.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 内存库 + 台账表；返回库与服务两端共用的夹具。 */
function fixture(t: TestContext, options: {
  findings?: Record<string, RunFinding[]>;
  policy?: Record<string, Record<string, readonly string[]>>;
} = {}) {
  const db = openFixtureDb(t);
  applyIssueLedgerSchema(db);
  const findings = options.findings ?? {};
  const policy = options.policy ?? {};
  const service = createIssueLedgerService({
    load: (appId) => issueLedgerGet(db, appId),
    save: (appId, ledger, expectedRevision, now) => issueLedgerSave(db, appId, ledger, expectedRevision, now),
    findingsOf: (runId) => findings[runId] ?? [],
    businessKeyPolicyOf: (appId) => policy[appId] ?? {},
  });
  return { db, service };
}

const finding = (key: string, patch: Partial<RunFinding> = {}): RunFinding => ({
  key,
  kind: 'AE_DISCREPANCY',
  summary: '受试者 01 的 AE 记录与源数据不一致',
  fields: { subject: '01', visit: 'V3' },
  ...patch,
});

test('同一问题两批两次观察都可查，观察分开记录', (t) => {
  const { db, service } = fixture(t, {
    findings: {
      'run-1': [finding('AE.S01')],
      'run-2': [finding('AE.S01')],
    },
    policy: { 'app-1': { AE_DISCREPANCY: ['subject', 'visit'] } },
  });
  try {
    const first = service.recordRunBatch({ appId: 'app-1', runId: 'run-1', observedAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(first.created.length, 1);
    assert.equal(first.duplicate, false);
    const issueId = first.created[0];

    const second = service.recordRunBatch({ appId: 'app-1', runId: 'run-2', observedAt: '2026-01-02T00:00:00.000Z' });
    assert.equal(second.created.length, 0);
    assert.deepEqual([...second.linkedCertain], [issueId]);

    const issue = service.issue('app-1', issueId);
    assert.equal(issue?.state, 'OPEN');
    assert.equal(issue?.lastObservedBatchId, 'run-2');

    const observations = service.observations('app-1', issueId);
    assert.equal(observations.length, 2);
    assert.deepEqual(observations.map((observation) => observation.batchId), ['run-1', 'run-2']);
    assert.deepEqual(observations.map((observation) => observation.runId), ['run-1', 'run-2']);
    assert.deepEqual(observations.map((observation) => observation.match), ['NEW', 'CERTAIN']);
    assert.notEqual(observations[0].observationId, observations[1].observationId);

    const stored = issueLedgerGet(db, 'app-1');
    assert.equal(stored?.revision, 2);
    assert.equal(stored?.ledger.observations.length, 2);
  } finally {
    closeFixtureDb(db);
  }
});

test('本批未观察到的问题不自动关闭，只累计未观察批数', (t) => {
  const { db, service } = fixture(t, {
    findings: {
      'run-1': [
        finding('AE.S01'),
        finding('AE.S02', { summary: '受试者 02 的 AE 记录缺失', fields: { subject: '02', visit: 'V3' } }),
      ],
      'run-2': [finding('AE.S01')],
    },
    policy: { 'app-1': { AE_DISCREPANCY: ['subject', 'visit'] } },
  });
  try {
    const first = service.recordRunBatch({ appId: 'app-1', runId: 'run-1', observedAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(first.created.length, 2);
    const [observedId, unobservedId] = first.created;

    service.recordRunBatch({ appId: 'app-1', runId: 'run-2', observedAt: '2026-01-02T00:00:00.000Z' });
    service.closeNotObserved({ appId: 'app-1', batchId: 'run-2', observedIssueIds: [observedId] });

    const observed = service.issue('app-1', observedId);
    assert.equal(observed?.state, 'OPEN');
    assert.equal(observed?.unobservedBatchCount, 0);

    const unobserved = service.issue('app-1', unobservedId);
    assert.equal(unobserved?.state, 'OPEN');
    assert.equal(unobserved?.closedAt, undefined);
    assert.equal(unobserved?.unobservedBatchCount, 1);
    assert.equal(unobserved?.lastUnobservedBatchId, 'run-2');

    service.closeNotObserved({ appId: 'app-1', batchId: 'run-3', observedIssueIds: [observedId] });
    assert.equal(service.issue('app-1', unobservedId)?.unobservedBatchCount, 2);
    assert.equal(service.issue('app-1', unobservedId)?.state, 'OPEN');

    const closed = service.closeIssue({
      appId: 'app-1', issueId: unobservedId, by: 'qc-lead', at: '2026-01-04T00:00:00.000Z', reason: '源数据已更正',
    });
    assert.equal(closed.issues.find((issue) => issue.issueId === unobservedId)?.state, 'CLOSED');
    assert.equal(service.issue('app-1', unobservedId)?.closedBy, 'qc-lead');
  } finally {
    closeFixtureDb(db);
  }
});

test('修订号不符时拒绝写入且台账不变', (t) => {
  const { db } = fixture(t);
  try {
    const first = issueLedgerSave(db, 'app-1', { issues: [], observations: [] }, null, '2026-01-01T00:00:00.000Z');
    assert.equal(first, 1);

    const second = issueLedgerSave(db, 'app-1', { issues: [], observations: [] }, 1, '2026-01-02T00:00:00.000Z');
    assert.equal(second, 2);

    assert.throws(
      () => issueLedgerSave(db, 'app-1', { issues: [], observations: [] }, 1, '2026-01-03T00:00:00.000Z'),
      isPlatformError('ISSUE_LEDGER_REVISION_STALE'),
    );
    assert.throws(
      () => issueLedgerSave(db, 'app-2', { issues: [], observations: [] }, 3, '2026-01-03T00:00:00.000Z'),
      isPlatformError('ISSUE_LEDGER_REVISION_STALE'),
    );

    const stored = issueLedgerGet(db, 'app-1');
    assert.equal(stored?.revision, 2);
    assert.equal(stored?.updatedAt, '2026-01-02T00:00:00.000Z');
    assert.equal(issueLedgerGet(db, 'app-2'), undefined);
  } finally {
    closeFixtureDb(db);
  }
});

test('同一批投递两次：第二次不落库，修订号不变', (t) => {
  const db = openFixtureDb(t);
  applyIssueLedgerSchema(db);
  const saves: Array<{ expectedRevision: number | null }> = [];
  const service = createIssueLedgerService({
    load: (appId) => issueLedgerGet(db, appId),
    save: (appId, ledger, expectedRevision, now) => {
      saves.push({ expectedRevision });
      return issueLedgerSave(db, appId, ledger, expectedRevision, now);
    },
    findingsOf: () => [finding('AE.S01')],
    businessKeyPolicyOf: () => ({ AE_DISCREPANCY: ['subject', 'visit'] }),
  });
  try {
    const first = service.recordRunBatch({ appId: 'app-1', runId: 'run-1', observedAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(first.duplicate, false);
    assert.equal(first.revision, 1);
    assert.equal(saves.length, 1);

    const second = service.recordRunBatch({ appId: 'app-1', runId: 'run-1', observedAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(second.duplicate, true);
    assert.equal(second.revision, 1);
    assert.equal(saves.length, 1);
    assert.equal(issueLedgerGet(db, 'app-1')?.revision, 1);
    assert.deepEqual(second.created, []);
  } finally {
    closeFixtureDb(db);
  }
});

test('台账行内容损坏时按 ISSUE_LEDGER_CORRUPT 拒绝，不抛裸 SyntaxError', (t) => {
  const { db } = fixture(t);
  try {
    db.prepare('INSERT INTO issue_ledgers(app_id,ledger,revision,updated_at) VALUES(?,?,?,?)')
      .run('app-broken', '{ not json', 1, '2026-01-01T00:00:00.000Z');
    assert.throws(() => issueLedgerGet(db, 'app-broken'), isPlatformError('ISSUE_LEDGER_CORRUPT'));
  } finally {
    closeFixtureDb(db);
  }
});

test('业务键声明不合法即拒绝', (t) => {
  assert.deepEqual(parseIssueBusinessKeys(['subject', 'visit']), ['subject', 'visit']);
  assert.deepEqual(parseIssueBusinessKeys([]), []);
  assert.deepEqual(parseIssueBusinessKeys(undefined), []);
  assert.throws(() => parseIssueBusinessKeys('subject'), isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'));
  assert.throws(() => parseIssueBusinessKeys([1]), isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'));
  assert.throws(() => parseIssueBusinessKeys(['']), isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'));
  assert.throws(() => parseIssueBusinessKeys([null]), isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'));

  const { db, service } = fixture(t, {
    findings: { 'run-1': [finding('AE.S01')] },
    policy: { 'app-1': { AE_DISCREPANCY: 'subject' as unknown as readonly string[] } },
  });
  try {
    assert.throws(
      () => service.recordRunBatch({ appId: 'app-1', runId: 'run-1', observedAt: '2026-01-01T00:00:00.000Z' }),
      isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'),
    );
    assert.equal(issueLedgerGet(db, 'app-1'), undefined);
  } finally {
    closeFixtureDb(db);
  }
});
