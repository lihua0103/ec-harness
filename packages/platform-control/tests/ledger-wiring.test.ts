/** 问题台账接线层用例：内存库 + 既有 schema 上验证业务键解析与台账读写两类入口。
 *  覆盖：本批发现项按业务键归并成问题、重复投递幂等；没有台账时 issue/observations
 *  返回空而不是编造；业务键声明非法抛既有 APP_ISSUE_BUSINESS_KEYS_INVALID；
 *  未登记的发现项不入账。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { RunFinding } from '../src/service.js';
import { applyIssueLedgerSchema } from '../src/review/issue-ledger-schema.js';
import { createLedgerWiring, type LedgerWiring } from '../src/wiring/ledger-wiring.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const finding = (key: string, patch: Partial<RunFinding> = {}): RunFinding => ({
  key,
  kind: 'AE_DISCREPANCY',
  summary: '受试者 01 的 AE 记录与源数据不一致',
  fields: { subject: '01', visit: 'V3' },
  ...patch,
});

/** 内存库 + 接线；findings 与 policy 由用例给出，调用方负责 close。 */
function fixture(t: TestContext, options: {
  findings?: Record<string, RunFinding[]>;
  policy?: Record<string, Record<string, readonly string[]>>;
} = {}): { db: PgConnection; wiring: LedgerWiring } {
  const db = openFixtureDb(t);
  applyIssueLedgerSchema(db);
  const findings = options.findings ?? {};
  const policy = options.policy ?? {};
  const wiring = createLedgerWiring({
    db,
    findingsOf: (runId) => findings[runId] ?? [],
    businessKeyPolicyOf: (appId) => policy[appId] ?? {},
  });
  return { db, wiring };
}

test('本批发现项按业务键归并成问题，重复投递幂等且不重复落库', (t) => {
  const { db, wiring } = fixture(t, {
    findings: {
      'run-1': [finding('AE.S01')],
      'run-2': [finding('AE.S01')],
    },
    policy: { 'app-1': { AE_DISCREPANCY: ['subject', 'visit'] } },
  });
  try {
    const first = wiring.recordRunBatch({
      appId: 'app-1', runId: 'run-1', observedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(first.created.length, 1);
    assert.equal(first.duplicate, false);
    const issueId = first.created[0];

    const second = wiring.recordRunBatch({
      appId: 'app-1', runId: 'run-2', observedAt: '2026-01-02T00:00:00.000Z',
    });
    assert.equal(second.created.length, 0);
    assert.deepEqual([...second.linkedCertain], [issueId]);

    const issue = wiring.issue('app-1', issueId);
    assert.equal(issue?.state, 'OPEN');
    assert.equal(wiring.observations('app-1', issueId).length, 2);

    const repeat = wiring.recordRunBatch({
      appId: 'app-1', runId: 'run-2', observedAt: '2026-01-02T00:00:00.000Z',
    });
    assert.equal(repeat.duplicate, true);
    assert.equal(wiring.observations('app-1', issueId).length, 2);
  } finally {
    closeFixtureDb(db);
  }
});

test('没有台账时 issue 与 observations 返回空，不编造记录', (t) => {
  const { db, wiring } = fixture(t);
  try {
    assert.equal(wiring.issue('app-none', 'issue-1'), undefined);
    assert.deepEqual(wiring.observations('app-none', 'issue-1'), []);
  } finally {
    closeFixtureDb(db);
  }
});

test('业务键声明非法抛既有 APP_ISSUE_BUSINESS_KEYS_INVALID，合法声明原样解析', (t) => {
  const { db, wiring } = fixture(t);
  try {
    assert.deepEqual(wiring.parseBusinessKeys(undefined), []);
    assert.deepEqual(wiring.parseBusinessKeys(['subject', 'visit']), ['subject', 'visit']);
    assert.throws(() => wiring.parseBusinessKeys('subject'), isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'));
    assert.throws(() => wiring.parseBusinessKeys(['']), isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'));
    assert.throws(() => wiring.parseBusinessKeys([1]), isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'));
  } finally {
    closeFixtureDb(db);
  }
});

test('本批没有发现项时不建问题，台账保持空', (t) => {
  const { db, wiring } = fixture(t, { policy: { 'app-1': { AE_DISCREPANCY: ['subject'] } } });
  try {
    const recorded = wiring.recordRunBatch({
      appId: 'app-1', runId: 'run-empty', observedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.deepEqual([...recorded.created], []);
    assert.equal(recorded.duplicate, false);
    assert.equal(wiring.issue('app-1', 'issue-1'), undefined);
  } finally {
    closeFixtureDb(db);
  }
});
