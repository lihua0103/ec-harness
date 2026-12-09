/** H01-04：训练 OFF 臂先验授权（部署级，员工请求体不参与）。
 *
 *  合同（计划 §1/§3/§4）：普通 Run POST 与直接服务层显式 knowledgeMode='OFF' 一律
 *  TRAINING_ARM_AUTH_REQUIRED（403 语义）、零 Run、零派发；只有 experimentPolicy.required +
 *  trainingArmIds 已批准清单 + 训练台账 arm 存在/为 OFF/状态 PLANNED 才放行，返回空
 *  declared-none 绑定。未配置 experimentPolicy 时按 required 语义拒绝任何显式 OFF。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, runKnowledgeOf } from '../src/service.js';
import { LocalOperatorPolicy } from '../src/policy.js';
import { TrainingLedger } from '../src/training.js';
import { draft } from './helpers.js';

const operator = { actorId: 'session:off', kind: 'operator' as const };

async function rig(t: { after: (fn: () => void | Promise<void>) => void }, options: {
  experimentPolicy?: { mode?: 'required'; trainingArmIds?: readonly string[] };
  trainingArmLookup?: (armId: string) => { knowledgeMode: 'OFF' | 'ON'; state: string } | undefined;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'off-arm-'));
  t.after(async () => { try { service.close(); } catch { } await rm(root, { recursive: true, force: true }); });
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, new LocalOperatorPolicy(), {
    requireArtifacts: false,
    experimentPolicy: options.experimentPolicy,
    trainingArmLookup: options.trainingArmLookup,
  });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  return { service, root };
}

test('H01-04：普通 Run 显式 OFF（无 experimentPolicy）→ TRAINING_ARM_AUTH_REQUIRED，零 Run', async (t) => {
  const { service } = await rig(t);
  const work = service.createWork({ projectId: 'SYN-A', appId: 'listing', appVersion: '1.0.0', title: 'synthetic-off' }, operator);
  assert.throws(
    () => service.createWorkRun(work.workId, {}, operator, { knowledgeMode: 'OFF' }),
    (error: any) => error.code === 'TRAINING_ARM_AUTH_REQUIRED',
  );
  assert.equal(service.runsForWork(work.workId, 0, 10, operator).items.length, 0);
});

test('H01-04：trainingArmId 不在已批准清单 → TRAINING_ARM_AUTH_REQUIRED；清单内但 arm 不存在 → TRAINING_ARM_AUTH_REQUIRED', async (t) => {
  const { service } = await rig(t, {
    experimentPolicy: { mode: 'required', trainingArmIds: ['arm-approved'] },
  });
  const work = service.createWork({ projectId: 'SYN-B', appId: 'listing', appVersion: '1.0.0', title: 'synthetic-off-b' }, operator);
  assert.throws(
    () => service.createWorkRun(work.workId, {}, operator, { knowledgeMode: 'OFF', trainingArmId: 'arm-other' }),
    (error: any) => error.code === 'TRAINING_ARM_AUTH_REQUIRED',
  );
  // 清单内但未装配查询时，服务层无法确认 arm 存在 → 保守拒绝（TRAINING_ARM_AUTH_REQUIRED）。
  assert.throws(
    () => service.createWorkRun(work.workId, {}, operator, { knowledgeMode: 'OFF', trainingArmId: 'arm-approved' }),
    (error: any) => error.code === 'TRAINING_ARM_AUTH_REQUIRED' || error.code === 'TRAINING_ARM_STATE_INVALID',
  );
  assert.equal(service.runsForWork(work.workId, 0, 10, operator).items.length, 0);
});

test('H01-04：已批准 arm 且训练台账 OFF/PLANNED → 放行，声明 declared-none 空绑定', async (t) => {
  const ledgerRoot = await mkdtemp(join(tmpdir(), 'off-ledger-'));
  const ledgerPath = join(ledgerRoot, 'training-ledger.json');
  const ledger = new TrainingLedger(ledgerPath, () => '2026-12-04T00:00:00Z');
  t.after(async () => await rm(ledgerRoot, { recursive: true, force: true }));
  const project = ledger.projectRegister({ codeName: 'SYN-OFF', controlledDir: 'D:/synthetic', inputs: [{ logicalName: 'p', sha256: 'a'.repeat(64), type: 'protocol.docx' }] });
  ledger.baselineFreeze(project.projectId, Object.fromEntries(['C-1','C-2','C-3','C-4','C-5','C-6','C-7','C-8','C-9'].map((k) => [k, { hash: 'b'.repeat(64), value: k }])));
  const round = ledger.roundCreate(project.projectId, 'R5');
  const arm = ledger.armPlan(round.roundId, 'OFF');

  const { service } = await rig(t, {
    experimentPolicy: { mode: 'required', trainingArmIds: [arm.armId] },
    trainingArmLookup: (armId) => {
      const found = ledger.armGet(armId);
      return found ? { knowledgeMode: found.knowledgeMode, state: found.state } : undefined;
    },
  });
  const work = service.createWork({ projectId: 'SYN-C', appId: 'listing', appVersion: '1.0.0', title: 'synthetic-off-c' }, operator);
  const run = service.createWorkRun(work.workId, {}, operator, { knowledgeMode: 'OFF', trainingArmId: arm.armId });
  const knowledge = runKnowledgeOf(run);
  assert.equal(knowledge?.declaration, 'declared-none', 'OFF 臂空声明');
  assert.equal(knowledge?.records?.length ?? 0, 0, 'OFF 臂不绑定任何知识');
  assert.equal(knowledge?.total, 0);
});

test('H01-04：arm 状态非 PLANNED / 非 OFF → TRAINING_ARM_STATE_INVALID，零 Run', async (t) => {
  const ledgerRoot = await mkdtemp(join(tmpdir(), 'off-ledger2-'));
  const ledgerPath = join(ledgerRoot, 'training-ledger.json');
  const ledger = new TrainingLedger(ledgerPath, () => '2026-12-04T00:00:00Z');
  t.after(async () => await rm(ledgerRoot, { recursive: true, force: true }));
  const project = ledger.projectRegister({ codeName: 'SYN-OFF2', controlledDir: 'D:/synthetic', inputs: [{ logicalName: 'p', sha256: 'a'.repeat(64), type: 'protocol.docx' }] });
  ledger.baselineFreeze(project.projectId, Object.fromEntries(['C-1','C-2','C-3','C-4','C-5','C-6','C-7','C-8','C-9'].map((k) => [k, { hash: 'b'.repeat(64), value: k }])));
  const round = ledger.roundCreate(project.projectId, 'R5');
  const arm = ledger.armPlan(round.roundId, 'ON'); // 非 OFF 臂

  const { service } = await rig(t, {
    experimentPolicy: { mode: 'required', trainingArmIds: [arm.armId] },
    trainingArmLookup: (armId) => {
      const found = ledger.armGet(armId);
      return found ? { knowledgeMode: found.knowledgeMode, state: found.state } : undefined;
    },
  });
  const work = service.createWork({ projectId: 'SYN-D', appId: 'listing', appVersion: '1.0.0', title: 'synthetic-off-d' }, operator);
  assert.throws(
    () => service.createWorkRun(work.workId, {}, operator, { knowledgeMode: 'OFF', trainingArmId: arm.armId }),
    (error: any) => error.code === 'TRAINING_ARM_STATE_INVALID',
  );
  assert.equal(service.runsForWork(work.workId, 0, 10, operator).items.length, 0);
});

test('H01-04：required 策略不因参数缺省而下降——普通 ON 缺省仍正常创建（不被 OFF 校验波及）', async (t) => {
  const { service } = await rig(t, { experimentPolicy: { mode: 'required', trainingArmIds: [] } });
  const work = service.createWork({ projectId: 'SYN-E', appId: 'listing', appVersion: '1.0.0', title: 'synthetic-on' }, operator);
  const run = service.createWorkRun(work.workId, {}, operator);
  assert.ok(run.runId, '缺省 ON 正常创建');
});