/** WB-05 / U-04 差异复盘：六分类录入、处置去向与覆盖率（需求书 FR-009）。
 *  钉死：无逐条记录时覆盖率回退旧数字；录两条即 2/2=1；非法分类 400；缺轮 404；
 *  同一 itemId 覆盖写；台账重载后条目仍在；R4 闸按逐条覆盖率判定。全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrainingLedger, classificationCoverageOf } from '../src/training.js';
import { createTrainingService } from '../src/training/training-http-service.js';
import { handleTrainingRequest } from '../src/training/training-routes.js';
import { typedErrorCodeStatus } from '../src/http-error-status.js';
import type { Principal } from '../src/policy.js';

const sha = (c: string) => c.repeat(64);
const principal: Principal = { actorId: 'op-1', kind: 'operator' };
const baseline = () => Object.fromEntries(['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'].map((k) => [k, { hash: sha('b'), value: k }]));

/** 一套真实台账 + 服务：项目已冻结基线并激活，另建一轮 R3。 */
const setup = (t: import('node:test').TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-wb05-'));
  const file = join(dir, 'training-ledger.json');
  const ledger = new TrainingLedger(file, () => '2026-12-11T00:00:00Z');
  const project = ledger.projectRegister({
    codeName: 'SYNTH-WB05',
    controlledDir: 'D:/synthetic/controlled',
    inputs: [{ logicalName: 'protocol', sha256: sha('a'), type: 'protocol.docx' }],
  });
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  const round = ledger.roundCreate(project.projectId, 'R3');
  const service = createTrainingService({ ledger, authorize: () => undefined, now: () => '2026-12-11T00:00:00Z' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { file, ledger, project, round, service };
};

/** 服务层错误码 → HTTP 状态码（与路由挂接方同一映射表）。 */
const statusOf = (error: unknown): number => typedErrorCodeStatus((error as { code?: string }).code ?? '');

test('① 无逐条记录时覆盖率回退既有数字字段', (t) => {
  const { ledger, round } = setup(t);
  assert.equal(classificationCoverageOf(ledger.roundGet(round.roundId)), 0, '未设数字且无条目 → 0');
  ledger.classificationCoverageSet(round.roundId, 0.4);
  assert.equal(classificationCoverageOf(ledger.roundGet(round.roundId)), 0.4, '无条目时回退数字字段');
});

test('② 录入两条不同分类后覆盖率 = 2/2 = 1，清单可按轮次读取', (t) => {
  const { service, round } = setup(t);
  const first = service.recordClassificationItem(round.roundId, {
    itemId: 'diff-1', category: 'tool-bug', disposition: 'ticket', evidenceRef: 'T-01',
  }, principal);
  assert.equal(first.classificationItems?.length, 1);
  const second = service.recordClassificationItem(round.roundId, {
    itemId: 'diff-2', category: 'transferable-method', disposition: 'candidate', evidenceRef: 'knw-1',
  }, principal);
  assert.equal(second.classificationItems?.length, 2);
  assert.equal(classificationCoverageOf(second), 1, '两条均已录处置 → 2/2');

  const items = service.listClassificationItems(round.roundId, principal);
  assert.deepEqual(items.map((item) => item.itemId), ['diff-1', 'diff-2']);
  assert.equal(items[0]?.category, 'tool-bug');
  assert.equal(items[0]?.recordedBy, 'op-1');
  assert.equal(items[0]?.recordedAt, '2026-12-11T00:00:00Z');
});

test('③ 非法 category 按 TRAINING_INPUT_INVALID → 400 拒绝且零写入', async (t) => {
  const { service, round } = setup(t);
  const run = () => handleTrainingRequest(service, {
    method: 'POST',
    segments: ['api', 'training', 'rounds', round.roundId, 'classification-items'],
    query: new URLSearchParams(),
    readJsonBody: async () => ({ itemId: 'diff-1', category: 'not-a-category', disposition: 'ticket' }),
    principal,
  });
  await assert.rejects(run, (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'TRAINING_INPUT_INVALID');
    assert.equal(statusOf(error), 400);
    return true;
  });
  assert.equal(service.listClassificationItems(round.roundId, principal).length, 0, '非法分类不落盘');
});

test('④ 不存在的轮次按 TRAINING_NOT_FOUND → 404 拒绝', async (t) => {
  const { service } = setup(t);
  const run = () => handleTrainingRequest(service, {
    method: 'GET',
    segments: ['api', 'training', 'rounds', 'tr-missing', 'classification-items'],
    query: new URLSearchParams(),
    readJsonBody: async () => undefined,
    principal,
  });
  await assert.rejects(run, (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'TRAINING_NOT_FOUND');
    assert.equal(statusOf(error), 404);
    return true;
  });
});

test('⑤ 录入后重读台账文件，条目仍在（原子落盘可重载）', (t) => {
  const { service, file, round } = setup(t);
  service.recordClassificationItem(round.roundId, {
    itemId: 'diff-1', category: 'template-issue', disposition: 'ticket',
  }, principal);
  const reloaded = new TrainingLedger(file, () => '2026-12-11T00:00:00Z');
  const items = reloaded.roundGet(round.roundId).classificationItems ?? [];
  assert.equal(items.length, 1);
  assert.equal(items[0]?.itemId, 'diff-1');
  assert.equal(items[0]?.category, 'template-issue');
  assert.equal(items[0]?.recordedAt, '2026-12-11T00:00:00Z');
});

test('⑥ 同一 itemId 覆盖写不重复；R4 闸按逐条覆盖率放行', (t) => {
  const { ledger, service, project, round } = setup(t);
  service.recordClassificationItem(round.roundId, {
    itemId: 'diff-1', category: 'tool-bug', disposition: 'ticket',
  }, principal);
  const updated = service.recordClassificationItem(round.roundId, {
    itemId: 'diff-1', category: 'scoring-bug', disposition: 'scorer-revision',
  }, principal);
  assert.equal(updated.classificationItems?.length, 1, '重复 itemId 覆盖而非追加');
  assert.equal(updated.classificationItems?.[0]?.category, 'scoring-bug');

  const r4 = ledger.roundCreate(project.projectId, 'R4');
  ledger.acceptanceSet(r4.roundId, 'H-09', 'PASS');
  assert.equal(ledger.roundMissingGates(r4.roundId).includes('GATE_R3_CLASSIFIED_100'), false, '条目覆盖率 1 → 闸放行');
  assert.equal(ledger.roundReadinessSet(r4.roundId).state, 'READY');
});
