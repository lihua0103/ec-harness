/** WB-05 / U-01 ALS 豁免口径：项目登记落库、缺省 PENDING、项目级裁定 op、R1 闸原因文案与非法状态 400
 *  （需求书 U-01/H-12：SHC ALS 豁免口径未定夺前 R1 起不起跑并显示原因）。全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrainingLedger } from '../src/training.js';
import { createTrainingService } from '../src/training/training-http-service.js';
import { handleTrainingRequest, matchTrainingRoute } from '../src/training/training-routes.js';
import { typedErrorCodeStatus } from '../src/http-error-status.js';
import type { Principal } from '../src/policy.js';

const sha = (c: string) => c.repeat(64);
const principal: Principal = { actorId: 'op-1', kind: 'operator' };
const inputs = () => [{ logicalName: 'protocol', sha256: sha('a'), type: 'protocol.docx', desensStatus: 'CLEAN' }];
const baseline = () => Object.fromEntries(['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'].map((k) => [k, { hash: sha('b'), value: k }]));

/** 一套真实台账 + 服务：项目已冻结基线并激活，另建一轮 R1（R1 闸含 H-12）。 */
const setup = (t: import('node:test').TestContext, alsExemption?: { status: 'PENDING' | 'EXEMPT' | 'REQUIRED'; reason?: string }) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-wb05-als-'));
  const file = join(dir, 'training-ledger.json');
  const ledger = new TrainingLedger(file, () => '2026-12-11T00:00:00Z');
  const project = ledger.projectRegister({
    codeName: 'SYNTH-WB05-ALS',
    controlledDir: 'D:/synthetic/controlled',
    inputs: inputs(),
    ...(alsExemption === undefined ? {} : { alsExemption }),
  });
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  const round = ledger.roundCreate(project.projectId, 'R1');
  const service = createTrainingService({ ledger, authorize: () => undefined, now: () => '2026-12-11T00:00:00Z' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { file, ledger, project, round, service };
};

/** 服务层错误码 → HTTP 状态码（与路由挂接方同一映射表）。 */
const statusOf = (error: unknown): number => typedErrorCodeStatus((error as { code?: string }).code ?? '');

test('① 登记时带 alsExemption 即落库并回读（含理由与裁定时刻）', (t) => {
  const { file } = setup(t, { status: 'EXEMPT', reason: 'SHC 裁定豁免' });
  const reloaded = new TrainingLedger(file, () => '2026-12-11T00:00:00Z');
  const project = reloaded.projectList()[0];
  assert.equal(project?.alsExemption?.status, 'EXEMPT');
  assert.equal(project?.alsExemption?.reason, 'SHC 裁定豁免');
  assert.equal(project?.alsExemption?.decidedAt, '2026-12-11T00:00:00Z');
});

test('② 登记未给 alsExemption 时缺省 PENDING，且不记裁定时刻', (t) => {
  const { ledger, project } = setup(t);
  const stored = ledger.projectGet(project.projectId);
  assert.equal(stored.alsExemption?.status, 'PENDING');
  assert.equal('decidedAt' in (stored.alsExemption ?? {}), false);
});

test('③ 项目级 op project.alsExemption 改 EXEMPT 后落库，裁定人记为当前操作者', async (t) => {
  const { file, service, project } = setup(t);
  assert.deepEqual(
    matchTrainingRoute('POST', ['api', 'training', 'projects', project.projectId, 'als-exemption']),
    { op: 'project.alsExemption', params: { projectId: project.projectId } },
  );
  const result = await handleTrainingRequest(service, {
    method: 'POST',
    segments: ['api', 'training', 'projects', project.projectId, 'als-exemption'],
    query: new URLSearchParams(),
    readJsonBody: async () => ({ status: 'EXEMPT', reason: 'SHC 裁定豁免' }),
    principal,
  });
  assert.equal(result?.status, 200);
  assert.equal((result?.body as { alsExemption?: { status?: string } }).alsExemption?.status, 'EXEMPT');

  const reloaded = new TrainingLedger(file, () => '2026-12-11T00:00:00Z');
  const stored = reloaded.projectGet(project.projectId).alsExemption;
  assert.equal(stored?.status, 'EXEMPT');
  assert.equal(stored?.reason, 'SHC 裁定豁免');
  assert.equal(stored?.decidedBy, 'op-1');
  assert.equal(stored?.decidedAt, '2026-12-11T00:00:00Z');
});

test('③b 项目级 op 改档 REQUIRED 后回读，R1 不再给 H-12 原因', async (t) => {
  const { file, service, project, round } = setup(t);
  const result = await handleTrainingRequest(service, {
    method: 'POST',
    segments: ['api', 'training', 'projects', project.projectId, 'als-exemption'],
    query: new URLSearchParams(),
    readJsonBody: async () => ({ status: 'REQUIRED', reason: '必须执行 ALS 检查' }),
    principal,
  });
  assert.equal(result?.status, 200);

  const reloaded = new TrainingLedger(file, () => '2026-12-11T00:00:00Z');
  const stored = reloaded.projectGet(project.projectId).alsExemption;
  assert.equal(stored?.status, 'REQUIRED');
  assert.equal(stored?.reason, '必须执行 ALS 检查');
  assert.equal(service.getRound(round.roundId, principal).gateReasons?.['H-12'], undefined);
});

test('④ PENDING 时 R1 闸原因文案出现，裁定 EXEMPT 后消失', (t) => {
  const { service, project, round } = setup(t);
  const pending = service.getRound(round.roundId, principal);
  assert.equal(pending.gateReasons?.['H-12'], 'ALS 豁免口径未定夺（H-12）');
  assert.ok(pending.missingGates.includes('H-12'), 'H-12 仍在缺失闸内');

  service.setAlsExemption(project.projectId, { status: 'EXEMPT', reason: 'SHC 裁定豁免' }, principal);
  const exempt = service.getRound(round.roundId, principal);
  assert.equal(exempt.gateReasons?.['H-12'], undefined, '裁定后不再给原因');
  assert.equal(service.listRounds(project.projectId, principal)[0]?.gateReasons?.['H-12'], undefined);
});

test('⑤ 非法 status 按 TRAINING_INPUT_INVALID → 400 拒绝且口径不变', async (t) => {
  const { ledger, service, project } = setup(t);
  const run = () => handleTrainingRequest(service, {
    method: 'POST',
    segments: ['api', 'training', 'projects', project.projectId, 'als-exemption'],
    query: new URLSearchParams(),
    readJsonBody: async () => ({ status: 'NOT-A-STATUS' }),
    principal,
  });
  await assert.rejects(run, (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'TRAINING_INPUT_INVALID');
    assert.equal(statusOf(error), 400);
    return true;
  });
  assert.equal(ledger.projectGet(project.projectId).alsExemption?.status, 'PENDING', '非法状态不落盘');
});
