/** H03-02：可执行断言与重验（P1 整改）。
 *
 *  合同（计划 H03-02）：
 *  1. claim→结构化断言映射（claimChecks）声明后必须全覆盖：漏/重复/未知断言一律拒绝注册或不予晋级；
 *  2. 改正文不改 checks（candidateDigest 绑定）→ 不新晋级；
 *  3. 每条 check 的 caseIds 必须属于本套件且实际通过，空集不算证据；
 *  4. 目录升级/漂移使受影响修订待重验（OPEN）→ 受管快照与消费排除该项；
 *  5. 合格回执/重验关闭后恢复可消费。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { KnowledgeStore } from '../src/store.ts';
import { readSnapshot } from '../lib/snapshot-readonly.js';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-h03-02-'));
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path, { safetyChecker: receiptChecker });
  return { root, path, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (over = {}) => ({ pluginId: 'demo', orgId: 'acme', region: 'eu', ...over });
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const operator = { actorId: 'ops:release', kind: 'operator', orgId: 'acme', region: 'eu' };

const cases = [
  { id: 'pos', group: 'positive', input: 1, expected: 1 },
  { id: 'neg', group: 'negative', input: 2, expected: 2 },
  { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
];

const suite = (knowledgeId, candidateDigest, overrides = {}) => ({
  id: 'h0302-suite',
  version: '1.0.0',
  knowledgeIds: [knowledgeId],
  cases,
  execute: async (_record, testCase) => testCase.input,
  coverage: [{
    knowledgeId,
    candidateDigest,
    claims: ['claim-a'],
    claimChecks: [{
      claimId: 'claim-a.v1',
      claim: 'claim-a',
      checkType: 'case-eq',
      checkArgs: { caseId: 'pos' },
      caseIds: ['pos'],
    }],
  }],
  ...overrides,
});

const setup = (service, id, overrides) => {
  const record = service.capture(ctx(), receiptSeed(id));
  service.registerValidator('demo', suite(id, record.contentDigest, overrides));
  return record;
};

/** 历史多 claim 候选：capture 路径只产生单一 validationStrategy claim，
 *  这里用 store 直接构造边界前的形态（多 claims 正文），用于测试"漏断言"场景。 */
const seedMultiClaim = (service, id, claims) => {
  const template = service.capture(ctx(), receiptSeed(`${id}.template`));
  const { revision, contentDigest, state, createdAt, ...body } = template;
  const store = new KnowledgeStore(service.storePath);
  try {
    return store.insert({ ...body, knowledgeId: id, claims }, 0);
  } finally {
    store.close();
  }
};

test('H03-02：claimChecks 全覆盖才允许内容激活，且激活留有结构化断言证据', async () => {
  const s = makeService();
  try {
    const record = setup(s.service, 'h0302.ok');
    const out = await s.service.validate(ctx(), 'h0302.ok', record.revision, 'h0302-suite', validator);
    assert.equal(out.state, 'ACTIVE');
    assert.equal(out.validationScope, 'CONTENT_CLAIMS');
    const events = s.service.events(ctx(), 'h0302.ok').items;
    assert.ok(
      events.some((e) => typeof e.operation === 'string'
        && (e.operation === 'ACTIVE' || e.operation.startsWith('VALIDATION'))),
      `激活须留验证事件，实际：${events.map((e) => e.operation).join(',')}`,
    );
  } finally {
    s.close();
  }
});

test('H03-02：漏断言（claim 无 check）不晋级，候选保持 CANDIDATE', async () => {
  const s = makeService();
  try {
    const record = seedMultiClaim(s.service, 'h0302.missing', ['claim-a', 'claim-b']);
    // 两个 claims，但只为第一个提供 check。
    s.service.registerValidator('demo', {
      id: 'h0302-missing-suite', version: '1.0.0', knowledgeIds: ['h0302.missing'], cases,
      execute: async (_r, c) => c.input,
      coverage: [{
        knowledgeId: 'h0302.missing', candidateDigest: record.contentDigest,
        claims: ['claim-a', 'claim-b'],
        claimChecks: [{ claimId: 'a', claim: 'claim-a', checkType: 'case-eq', caseIds: ['pos'] }],
      }],
    });
    const out = await s.service.validate(ctx(), 'h0302.missing', record.revision, 'h0302-missing-suite', validator);
    assert.equal(out.state, 'CANDIDATE', 'claim 漏断言不得内容激活');
    assert.equal(s.service.get(ctx(), 'h0302.missing').state, 'CANDIDATE');
  } finally {
    s.close();
  }
});

test('H03-02：重复断言/未知用例/用例未通过都不得晋级', async () => {
  const s = makeService();
  try {
    const record = s.service.capture(ctx(), receiptSeed('h0302.bad'));
    // 重复 claimId 在注册时即拒绝。
    assert.throws(
      () => s.service.registerValidator('demo', {
        id: 'h0302-dup-suite', version: '1.0.0', knowledgeIds: ['h0302.bad'], cases,
        execute: async (_r, c) => c.input,
        coverage: [{
          knowledgeId: 'h0302.bad', candidateDigest: record.contentDigest, claims: ['claim-a'],
          claimChecks: [
            { claimId: 'same', claim: 'claim-a', checkType: 'case-eq', caseIds: ['pos'] },
            { claimId: 'same', claim: 'claim-a', checkType: 'case-eq', caseIds: ['neg'] },
          ],
        }],
      }),
      /KNOWLEDGE_CLAIM_CHECK_DUPLICATE/,
    );
    // 未知用例在注册时拒绝。
    assert.throws(
      () => s.service.registerValidator('demo', {
        id: 'h0302-unknown-suite', version: '1.0.0', knowledgeIds: ['h0302.bad'], cases,
        execute: async (_r, c) => c.input,
        coverage: [{
          knowledgeId: 'h0302.bad', candidateDigest: record.contentDigest, claims: ['claim-a'],
          claimChecks: [{ claimId: 'a', claim: 'claim-a', checkType: 'case-eq', caseIds: ['never-exists'] }],
        }],
      }),
      /KNOWLEDGE_CLAIM_CHECK_CASE_INVALID/,
    );
    // 用例实际未通过（execute 返回错值）→ 不晋级。
    s.service.registerValidator('demo', {
      id: 'h0302-fail-suite', version: '1.0.0', knowledgeIds: ['h0302.bad'], cases,
      execute: async (_r, c) => (c.id === 'pos' ? 'wrong' : c.input),
      coverage: [{
        knowledgeId: 'h0302.bad', candidateDigest: record.contentDigest, claims: ['claim-a'],
        claimChecks: [{ claimId: 'a', claim: 'claim-a', checkType: 'case-eq', caseIds: ['pos'] }],
      }],
    });
    const out = await s.service.validate(ctx(), 'h0302.bad', record.revision, 'h0302-fail-suite', validator);
    assert.equal(out.state, 'CANDIDATE', '用例未通过不得内容激活');
  } finally {
    s.close();
  }
});

test('H03-02：改正文不改 checks（candidateDigest 绑定不符）→ 不晋级新修订', async () => {
  const s = makeService();
  try {
    const record = setup(s.service, 'h0302.drift');
    await s.service.validate(ctx(), 'h0302.drift', record.revision, 'h0302-suite', validator);
    assert.equal(s.service.get(ctx(), 'h0302.drift').state, 'ACTIVE');
    // 新修订（正文改了）：旧套件的 candidateDigest 已不匹配新正文。
    const revised = s.service.capture(ctx(), receiptSeed('h0302.drift', 2), record.revision);
    const out = await s.service.validate(ctx(), 'h0302.drift', revised.revision, 'h0302-suite', validator);
    assert.equal(out.state, 'CANDIDATE', '正文改了而 checks 未改不得晋级');
  } finally {
    s.close();
  }
});

test('H03-02：待重验（OPEN）修订不可消费——受管快照排除，关闭后恢复', async () => {
  const s = makeService();
  try {
    const record = setup(s.service, 'h0302.reval');
    await s.service.validate(ctx(), 'h0302.reval', record.revision, 'h0302-suite', validator);
    assert.equal(s.service.get(ctx(), 'h0302.reval').state, 'ACTIVE');
    const before = readSnapshot(s.path, ctx());
    assert.equal(before.records.length, 1, '正常快照含该项');

    const requested = s.service.requestRevalidation(ctx(), operator, {
      knowledgeId: 'h0302.reval', reasonCode: 'OUTDATED', note: '目录升级待重验',
    });
    assert.ok(requested.request.requestId);
    const during = readSnapshot(s.path, ctx());
    assert.equal(during.records.length, 0, '待重验项不可消费——受管快照排除');
    // 检索如实标注待重验。
    const hit = s.service.search(ctx(), { query: 'synthetic' }).items.find((item) => item.knowledgeId === 'h0302.reval');
    assert.ok(hit === undefined || hit.revalidationPending === true);

    // QA P0-7：重验清除必须凭「合格验证证据」。
    // 该修订已通过 CONTENT_CLAIMS 验证（本用例上文已激活）→ 允许关闭。
    // 「无证据则拒绝」由 governance-close.test.mjs 的 REVALIDATION_REQUIRED 负例覆盖。
    s.service.resolveRevalidation(ctx(), requested.request.requestId, operator);
    const after = readSnapshot(s.path, ctx());
    assert.equal(after.records.length, 1, '重验关闭后恢复可消费');
  } finally {
    s.close();
  }
});
test('H03-02：无合格验证证据时，operator 也不能清除待重验（QA P0-7 负例）', () => {
  const s = makeService();
  try {
    // 只捕获候选，不做任何验证（既无 in-process 验证也无 cross-process 回执）。
    const record = s.service.capture(ctx(), receiptSeed('h0302.noevidence'));
    const requested = s.service.requestRevalidation(ctx(), operator, {
      knowledgeId: 'h0302.noevidence', reasonCode: 'OUTDATED', note: '无证据',
    });
    assert.throws(
      () => s.service.resolveRevalidation(ctx(), requested.request.requestId, operator),
      /REVALIDATION_REQUIRED/,
      '没有合格验证证据时不得清除待重验',
    );
    // 仍为 OPEN，未被清除。
    assert.equal(s.service.revalidationRequests(ctx(), { state: 'OPEN' }).length, 1);
  } finally {
    s.close();
  }
});
