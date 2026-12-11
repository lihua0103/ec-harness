import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformStore, type DeliveryPackageRecord } from '../src/store.js';
import { ApplicationRegistry, PlatformError } from '../src/registry.js';
import {
  collectLivePackages,
  createRecallService,
  recallFactsFromPackages,
  type RecallPackageFact,
} from '../src/delivery/recall-service.js';
import { issueBusinessKeyPolicyOf } from '../src/review/issue-business-key-policy.js';
import { draft } from './helpers.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 在临时库里登记一份草稿：用于验证登记边界的两个新错误码。 */
async function registerWith(patch: Record<string, unknown>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'seventh-batch-'));
  const store = new PlatformStore(join(root, 'control.sqlite'));
  try {
    const registry = new ApplicationRegistry(store);
    const base = draft();
    registry.register({ ...base, descriptor: { ...base.descriptor, ...patch } }, 'operator:test');
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('应用登记接受合法的业务键与类别声明', async () => {
  await registerWith({
    issueBusinessKeys: ['subject', 'visit'],
    issueCategories: { AE_DISCREPANCY: 'business-review', MISSING_SOURCE: 'clarification' },
  });
  await registerWith({ issueBusinessKeys: [], issueCategories: {} });
});

test('应用登记拒绝非法的业务键声明', async () => {
  await assert.rejects(registerWith({ issueBusinessKeys: 'subject' }), isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'));
  await assert.rejects(registerWith({ issueBusinessKeys: ['  '] }), isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'));
  await assert.rejects(registerWith({ issueBusinessKeys: ['sub ject'] }), isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'));
  await assert.rejects(registerWith({ issueBusinessKeys: [1] }), isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'));
});

test('应用登记拒绝非法的问题类别声明', async () => {
  await assert.rejects(
    registerWith({ issueCategories: { AE_DISCREPANCY: 'not-a-category' } }),
    isPlatformError('APP_ISSUE_CATEGORIES_INVALID'),
  );
  await assert.rejects(registerWith({ issueCategories: ['clarification'] }), isPlatformError('APP_ISSUE_CATEGORIES_INVALID'));
  await assert.rejects(registerWith({ issueCategories: { ' ': 'clarification' } }), isPlatformError('APP_ISSUE_CATEGORIES_INVALID'));
  await assert.rejects(registerWith({ issueCategories: { AE_DISCREPANCY: 42 } }), isPlatformError('APP_ISSUE_CATEGORIES_INVALID'));
});

/** 召回事实夹具：接收对象在事实里给，清单只带 references。 */
const fact = (
  packageId: string,
  references: Record<string, unknown> | undefined,
  patch: Partial<RecallPackageFact> = {},
): RecallPackageFact => ({
  packageId,
  state: 'DELIVERED',
  runId: `run-${packageId}`,
  manifest: {
    runId: `run-${packageId}`,
    appId: 'app-1',
    appVersion: '1.0.0',
    artifacts: [],
    review: null,
    ...(references === undefined ? {} : { references }),
  },
  recipients: [`team-${packageId}`],
  referencesMissing: references === undefined,
  ...patch,
});

const openService = (packages: readonly RecallPackageFact[]) =>
  createRecallService({ packagesByState: (asked) => packages.filter((entry) => asked.includes(entry.state)) });

test('召回按受影响、缺引用、无接收对象三类分桶，不受影响的活包不进 unknown', () => {
  const service = openService([
    fact('pkg-hit', { programRef: 'program:p1' }),
    fact('pkg-hit-unaddressed', { programRef: 'program:p1' }, { recipients: [] }),
    fact('pkg-bare', undefined),
    fact('pkg-elsewhere', { programRef: 'program:p2' }),
    fact('pkg-withdrawn', { programRef: 'program:p1' }, { state: 'WITHDRAWN' }),
  ]);
  const impact = service.recallImpact({ programRef: 'program:p1' });

  assert.deepEqual(impact.impacted.map((entry) => entry.deliveryId), ['pkg-hit', 'pkg-hit-unaddressed']);
  assert.deepEqual(impact.recipients, ['team-pkg-hit']);
  assert.deepEqual(impact.unaddressed, ['pkg-hit-unaddressed']);
  // unknown 只收受影响但没有接收对象的与缺引用的：pkg-elsewhere 引用完整且不受影响，
  // 不再像旧规则那样把全部存活包算成 unknown。
  assert.deepEqual(impact.unknown, ['pkg-bare', 'pkg-hit-unaddressed']);
});

test('召回把清单里声明了引用但不完整的包记进 unknown', () => {
  const service = openService([fact('pkg-hit', { programRef: 'program:p1' })]);
  const impact = service.recallImpact({ ruleRefs: ['rule:r9'] });

  assert.deepEqual(impact.impacted, []);
  assert.deepEqual(impact.unaddressed, []);
  assert.deepEqual(impact.unknown, ['pkg-hit']);
});

/** 交付包记录夹具：只填召回会读的字段，其余给确定值。 */
const packageRecord = (
  packageId: string,
  manifest: DeliveryPackageRecord['manifest'],
  patch: Partial<DeliveryPackageRecord> = {},
): DeliveryPackageRecord => ({
  packageId,
  workId: `work-${packageId}`,
  runId: `run-${packageId}`,
  appId: 'app-1',
  state: 'DELIVERED',
  manifest,
  packageDigest: 'd'.repeat(64),
  sealedBy: 'operator:test',
  revision: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...patch,
});

const manifestOf = (references?: Record<string, unknown>): DeliveryPackageRecord['manifest'] => ({
  runId: 'run-1',
  appId: 'app-1',
  appVersion: '1.0.0',
  artifacts: [],
  review: null,
  ...(references === undefined ? {} : { references }),
});

test('交付包记录变召回事实：接收对象优先记录级，缺引用如实标记', () => {
  const facts = recallFactsFromPackages([
    packageRecord('pkg-record', manifestOf({ programRef: 'program:p1' }), { recipients: ['team-a'] }),
    packageRecord('pkg-counterpart', { ...manifestOf({ programRef: 'program:p1' }), deliveredTo: 'team-b' } as unknown as DeliveryPackageRecord['manifest']),
    packageRecord('pkg-bare', manifestOf(undefined)),
  ]);

  assert.deepEqual(facts.map((entry) => entry.packageId), ['pkg-record', 'pkg-counterpart', 'pkg-bare']);
  assert.deepEqual(facts[0].recipients, ['team-a']);
  assert.deepEqual(facts[1].recipients, ['team-b']);
  assert.deepEqual(facts[2].recipients, []);
  assert.deepEqual(facts.map((entry) => entry.referencesMissing), [false, false, true]);
});

test('按状态分页取全交付包，读不满一页即停', () => {
  const all = Array.from({ length: 5 }, (_, index) =>
    packageRecord(`pkg-${index}`, manifestOf({ programRef: 'program:p1' })));
  const calls: number[] = [];
  const collected = collectLivePackages(
    (states, offset = 0, limit = 200) => {
      calls.push(offset);
      assert.deepEqual(states, ['SEALED', 'DELIVERED']);
      return all.slice(offset, offset + limit);
    },
    ['SEALED', 'DELIVERED'],
    2,
  );

  assert.deepEqual(calls, [0, 2, 4]);
  assert.deepEqual(collected.map((entry) => entry.packageId), all.map((entry) => entry.packageId));
  assert.deepEqual(collectLivePackages(() => [], []), []);
});

test('业务键策略取草稿声明的类别键，每个种类给同一份业务键', () => {
  const base = draft();
  const declared = {
    ...base,
    descriptor: {
      ...base.descriptor,
      issueBusinessKeys: ['subject', 'visit'],
      issueCategories: { AE_DISCREPANCY: 'business-review', MISSING_SOURCE: 'clarification' },
    },
  };
  assert.deepEqual(issueBusinessKeyPolicyOf(declared), {
    AE_DISCREPANCY: ['subject', 'visit'],
    MISSING_SOURCE: ['subject', 'visit'],
  });
});

test('业务键策略在未声明或声明非法时给出空对象或错误', () => {
  const base = draft();
  assert.deepEqual(issueBusinessKeyPolicyOf(base), {});
  assert.deepEqual(
    issueBusinessKeyPolicyOf({
      ...base,
      descriptor: { ...base.descriptor, issueCategories: { AE_DISCREPANCY: 'business-review' } },
    }),
    {},
  );
  assert.throws(
    () => issueBusinessKeyPolicyOf({
      ...base,
      descriptor: { ...base.descriptor, issueBusinessKeys: ['sub ject'] },
    }),
    isPlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID'),
  );
  assert.throws(
    () => issueBusinessKeyPolicyOf({
      ...base,
      descriptor: { ...base.descriptor, issueBusinessKeys: ['subject'], issueCategories: { ' ': 'clarification' } },
    }),
    isPlatformError('APP_ISSUE_CATEGORIES_INVALID'),
  );
});
