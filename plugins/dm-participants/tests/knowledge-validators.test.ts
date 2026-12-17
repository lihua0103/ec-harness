// participants 验收套件回归：固定正/反/边界用例复现配对验收判据；pending 不得默认通过；
// 形状不符的套件被平台注册校验拒绝；按种子摘要内容绑定后才能内容激活。纯函数断言 + 临时 SQLite 服务。
// 批准只来自测试注入的固定合成目录 checker（公开 createApprovedAbstractionChecker），不用旧 KnowledgeDraft。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import type { ValidationSuite } from '@ec-clinical/platform-knowledge/schema';
import { participantsAcceptanceSuite } from '../src/knowledge-validators.js';
import { ptSeeds, PT_PLUGIN_ID, PT_SEED_VERSION } from '../src/knowledge-seeds.js';

const ctx = { pluginId: PT_PLUGIN_ID };
const validator = { actorId: 'exec-1', kind: 'validator' as const };
const pairingSeed = ptSeeds.find((seed) => seed.knowledgeId === 'dm-participants.pairing.acceptance');
if (!pairingSeed) throw new Error('PARTICIPANTS_PAIRING_SEED_MISSING');
/** 测试内可变套件克隆：平台类型把用例集声明为只读，改动形状的用例需要可写副本（execute 是函数，不克隆）。 */
type MutableSuite = { -readonly [K in keyof ValidationSuite]: ValidationSuite[K] };
const cloneSuite = (): MutableSuite => ({
  ...participantsAcceptanceSuite,
  knowledgeIds: [...participantsAcceptanceSuite.knowledgeIds],
  cases: structuredClone(participantsAcceptanceSuite.cases),
  coverage: structuredClone(participantsAcceptanceSuite.coverage),
  execute: participantsAcceptanceSuite.execute,
});

const installedCatalogueChecker = () => createApprovedAbstractionChecker(
  ptSeeds.map((seed) => ({ abstraction: seed.abstraction, topics: seed.topics })),
);
const withService = (prefix: string, run: (service: KnowledgeService) => void | Promise<void>) => async () => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: installedCatalogueChecker() });
  try { await run(service); } finally { service.close(); rmSync(root, { recursive: true, force: true }); }
};

test('suite cases reproduce installed helpers: positive, negative, boundary', async () => {
  const groups = new Set(participantsAcceptanceSuite.cases.map((c) => c.group));
  assert.deepEqual([...groups].sort(), ['boundary', 'negative', 'positive']);
  for (const testCase of participantsAcceptanceSuite.cases) {
    const actual = await participantsAcceptanceSuite.execute({} as never, testCase);
    assert.deepEqual(actual, testCase.expected, `case ${testCase.id} 不匹配`);
  }
});

test('unconfirmed pairs must fail and never default to pass; diffs stay recorded without blocking', () => {
  const pending = participantsAcceptanceSuite.cases.find((c) => c.id === 'accept-pending-blocks-pass');
  assert.equal(pending?.group, 'negative');
  assert.equal((pending!.expected as { result: string }).result, 'fail');
  assert.equal((pending!.expected as { pending: number }).pending, 1);
  const diff = participantsAcceptanceSuite.cases.find((c) => c.id === 'accept-diff-keeps-verify-pass');
  assert.equal(diff?.group, 'boundary');
  assert.equal((diff!.expected as { result: string }).result, 'pass');
  assert.equal((diff!.expected as { diff: number }).diff, 1);
});

test('pairing seed claims are covered by the suite and activate as CONTENT_CLAIMS', withService('pt-kv-', async (service) => {
  service.registerValidator(PT_PLUGIN_ID, participantsAcceptanceSuite);
  const imported = service.importSeeds(PT_PLUGIN_ID, PT_SEED_VERSION, ptSeeds);
  assert.equal(imported.imported, ptSeeds.length);
  const record = service.get(ctx, pairingSeed.knowledgeId);
  // 内容绑定：登记摘要必须与落盘候选一致，否则只能工具回归、不得激活。
  assert.equal(participantsAcceptanceSuite.coverage?.[0]?.candidateDigest, record.contentDigest);
  const receipt = await service.validate(ctx, pairingSeed.knowledgeId, record.revision, participantsAcceptanceSuite.id, validator);
  assert.equal(receipt.passed, true);
  assert.equal(receipt.validationScope, 'CONTENT_CLAIMS');
  assert.equal(receipt.state, 'ACTIVE');
  assert.deepEqual(receipt.claims.uncovered, []);
}));

test('suites missing a case group are refused registration or activation', withService('pt-kv-g-', async (service) => {
  const stripped = cloneSuite();
  stripped.cases = stripped.cases.filter((c) => c.group !== 'boundary');
  // 三组不齐时 evidence 仍引用被删用例：注册面先拒绝（用例集与证据不一致）。
  assert.throws(() => service.registerValidator(PT_PLUGIN_ID, { ...stripped, coverage: structuredClone(participantsAcceptanceSuite.coverage) }), /KNOWLEDGE_CLAIM_EVIDENCE_CASE_INVALID/);
  // 证据同步删除后可注册，但 validate 硬校验三组齐全：缺 boundary 直接拒绝激活，候选保持 pending。
  stripped.coverage = [];
  service.registerValidator(PT_PLUGIN_ID, stripped);
  service.importSeeds(PT_PLUGIN_ID, PT_SEED_VERSION, ptSeeds);
  const record = service.get(ctx, pairingSeed.knowledgeId);
  await assert.rejects(
    () => service.validate(ctx, pairingSeed.knowledgeId, record.revision, stripped.id, validator),
    /KNOWLEDGE_CASE_GROUPS_INCOMPLETE/,
  );
  assert.equal(service.get(ctx, pairingSeed.knowledgeId).state, 'CANDIDATE');
}));

test('digest mismatch keeps the candidate pending (TOOL_REGRESSION_ONLY, no silent activation)', withService('pt-kv-d-', async (service) => {
  const drifted = cloneSuite();
  const coverage = drifted.coverage?.[0];
  if (!coverage) throw new Error('COVERAGE_MISSING');
  (coverage as { candidateDigest: string }).candidateDigest = 'a'.repeat(64);
  service.registerValidator(PT_PLUGIN_ID, drifted);
  service.importSeeds(PT_PLUGIN_ID, PT_SEED_VERSION, ptSeeds);
  const record = service.get(ctx, pairingSeed.knowledgeId);
  const receipt = await service.validate(ctx, pairingSeed.knowledgeId, record.revision, drifted.id, validator);
  assert.equal(receipt.passed, true);
  assert.equal(receipt.validationScope, 'TOOL_REGRESSION_ONLY');
  assert.equal(receipt.state, 'CANDIDATE');
}));

test('malformed registration shapes are rejected by the platform', () => {
  const root = mkdtempSync(join(tmpdir(), 'pt-kv-bad-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: installedCatalogueChecker() });
  try {
    const duplicate = cloneSuite();
    duplicate.cases = [duplicate.cases[0]!, { ...duplicate.cases[0]! }];
    assert.throws(() => service.registerValidator(PT_PLUGIN_ID, duplicate), /KNOWLEDGE_CASES_INVALID/);
    const strayTarget = cloneSuite();
    (strayTarget.coverage?.[0] as { knowledgeId: string }).knowledgeId = 'dm-participants.page.assembly';
    assert.throws(() => service.registerValidator(PT_PLUGIN_ID, strayTarget), /KNOWLEDGE_COVERAGE_TARGET_MISMATCH/);
    const badDigest = cloneSuite();
    (badDigest.coverage?.[0] as { candidateDigest: string }).candidateDigest = 'nothex';
    assert.throws(() => service.registerValidator(PT_PLUGIN_ID, badDigest), /KNOWLEDGE_COVERAGE_DIGEST_INVALID/);
  } finally { service.close(); rmSync(root, { recursive: true, force: true }); }
});
