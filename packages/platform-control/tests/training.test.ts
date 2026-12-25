/** P1-P1/P1-P4：训练实体状态机、前置闸引擎、双臂等价校验（需求书 §3.2/FR-001/FR-004）。
 *  每条状态转移有测试；前置闸缺失项可枚举；INVALID 不进收敛曲线；基线重算另起新列；
 *  OFF 臂结构化禁用标注（不伪装零命中）；台账 JSON 原子落盘可重载。全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrainingLedger, TrainingError, roundGateIds, TRAINING_ROUND_ORDER } from '../src/training.js';

const sha = (c: string) => c.repeat(64);
const inputs = () => [{ logicalName: 'protocol', sha256: sha('a'), type: 'protocol.docx', desensStatus: 'clean' }];
const baseline = () => Object.fromEntries(['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'].map((k) => [k, { hash: sha('b'), value: k }]));

const rig = (t: import('node:test').TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-training-'));
  const ledger = new TrainingLedger(join(dir, 'training-ledger.json'), () => '2026-12-03T00:00:00Z');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return ledger;
};

const registered = (t: import('node:test').TestContext) => {
  const ledger = rig(t);
  const p = ledger.projectRegister({ codeName: 'SYNTH-2020', controlledDir: 'D:/synthetic/controlled', inputs: inputs() });
  return { ledger, project: p };
};

test('项目登记即 REGISTERED；输入缺 sha256/名称拒绝；九项基线齐备才可冻结；非法转移拒绝', (t) => {
  const { ledger, project } = registered(t);
  assert.equal(project.state, 'REGISTERED');
  assert.throws(() => ledger.projectRegister({ codeName: 'X', controlledDir: 'D:/x', inputs: [{ logicalName: '', sha256: 'zz', type: '' }] }), /TRAINING_PROJECT_INPUT_INVALID/);
  const partial = Object.fromEntries(Object.entries(baseline()).slice(0, 8));
  assert.throws(() => ledger.baselineFreeze(project.projectId, partial), /TRAINING_BASELINE_INCOMPLETE:C-9/);
  const frozen = ledger.baselineFreeze(project.projectId, baseline());
  assert.equal(frozen.state, 'BASELINE_FROZEN');
  assert.throws(() => ledger.baselineFreeze(project.projectId, baseline()), /TRAINING_BASELINE_FREEZE_NOT_ALLOWED/, '冻结后无原地改值入口');
  assert.throws(() => ledger.projectTransition(project.projectId, 'CLOSED'), /BASELINE_FROZEN->CLOSED/, '未激活不可关闭');
  const active = ledger.projectTransition(project.projectId, 'ACTIVE');
  assert.equal(active.state, 'ACTIVE');
  const suspended = ledger.projectTransition(project.projectId, 'SUSPENDED');
  assert.equal(suspended.state, 'SUSPENDED');
  assert.equal(ledger.projectTransition(project.projectId, 'ACTIVE').state, 'ACTIVE', 'SUSPENDED ⇄ ACTIVE');
});

test('基线重算 = 另起新列：baselineVersion 递增，旧轮次保留旧列归属', (t) => {
  const { ledger, project } = registered(t);
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  const r0 = ledger.roundCreate(project.projectId, 'R0');
  assert.equal(r0.baselineVersion, 1);
  const recomputed = ledger.baselineRecompute(project.projectId, Object.fromEntries(
    Object.entries(baseline()).map(([k, v]) => [k, { hash: sha('c'), value: v.value }]),
  ));
  assert.equal(recomputed.baselineVersion, 2, '版本递增（新列）');
  assert.equal(ledger.roundGet(r0.roundId).baselineVersion, 1, '旧轮保留旧列归属');
});

test('轮次每 kind 一轮；前置闸缺失可枚举；未过闸不得 READY；逐闸补齐后可推进', (t) => {
  const { ledger, project } = registered(t);
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  ledger.roundCreate(project.projectId, 'R0');
  assert.throws(() => ledger.roundCreate(project.projectId, 'R0'), /TRAINING_ROUND_EXISTS/);

  const r1 = ledger.roundCreate(project.projectId, 'R1');
  assert.deepEqual(roundGateIds('R1'), ['GATE_R0_ACCEPTED', 'H-12']);
  assert.throws(() => ledger.roundReadinessSet(r1.roundId), /TRAINING_GATE_UNMET:GATE_R0_ACCEPTED,H-12/, '缺失闸逐条枚举并拒绝');
  // R0 未 ACCEPTED：闸保持缺失。
  ledger.acceptanceSet(ledger.roundList(project.projectId).find((r) => r.kind === 'R0')!.roundId, 'PRE_R0_ENV', 'PASS');
  assert.throws(() => ledger.roundReadinessSet(r1.roundId), /TRAINING_GATE_UNMET:GATE_R0_ACCEPTED,H-12/);
  const r0 = ledger.roundList(project.projectId).find((r) => r.kind === 'R0')!;
  ledger.roundTransition(r0.roundId, 'READY');
  ledger.roundTransition(r0.roundId, 'RUNNING');
  ledger.roundTransition(r0.roundId, 'REVIEW');
  ledger.roundTransition(r0.roundId, 'ACCEPTED');
  assert.throws(() => ledger.roundReadinessSet(r1.roundId), /H-12/, 'R0 ACCEPTED 后仅剩 H-12');
  // C-41：H-12 只认项目 ALS 豁免裁定（EXEMPT/REQUIRED），自填 acceptance['H-12']='PASS' 不再放行。
  ledger.acceptanceSet(r1.roundId, 'H-12', 'PASS');
  assert.throws(() => ledger.roundReadinessSet(r1.roundId), /H-12/, '自填 H-12 验收不等于豁免裁定');
  ledger.projectAlsExemptionSet(project.projectId, { status: 'EXEMPT', reason: 'SHC 裁定豁免', decidedBy: 'shc' });
  assert.equal(ledger.roundReadinessSet(r1.roundId).state, 'READY', '豁免裁定后 H-12 过闸');
  assert.deepEqual(TRAINING_ROUND_ORDER, ['R0', 'R1', 'R2', 'R3', 'R4', 'R5']);
});

// C-41：ALS 豁免裁定状态在台账层做白名单校验，非法档显式拒绝。
test('projectAlsExemptionSet：状态必须是 PENDING/EXEMPT/REQUIRED 之一', (t) => {
  const { ledger, project } = registered(t);
  assert.throws(
    () => ledger.projectAlsExemptionSet(project.projectId, { status: 'GRANTED' as never }),
    (error: unknown) => error instanceof TrainingError && error.code.startsWith('TRAINING_EXEMPTION_STATUS_INVALID'),
  );
  assert.equal(ledger.projectGet(project.projectId).alsExemption?.status, 'PENDING', '非法裁定零写入');
  assert.equal(ledger.projectAlsExemptionSet(project.projectId, { status: 'REQUIRED' }).alsExemption?.status, 'REQUIRED');
});

test('R3→R4 闸要分类 100%；R4→R5 闸要发布验收；R5 需 H-06/H-07/H-09', (t) => {
  const { ledger, project } = registered(t);
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  const r3 = ledger.roundCreate(project.projectId, 'R3');
  const missing3 = ledger.roundMissingGates(r3.roundId);
  assert.ok(missing3.includes('GATE_R2_PROCESS_AUDIT') && missing3.includes('H-05') && missing3.includes('H-03'));
  const r2 = ledger.roundCreate(project.projectId, 'R2');
  ledger.processAuditMark(r2.roundId, true);
  ledger.acceptanceSet(r3.roundId, 'H-05', 'PASS');
  ledger.acceptanceSet(r3.roundId, 'H-03', 'PASS');
  assert.ok(ledger.roundMissingGates(r3.roundId).includes('GATE_R2_PROCESS_AUDIT') === false);
  ledger.classificationCoverageSet(r3.roundId, 0.9);
  const r4 = ledger.roundCreate(project.projectId, 'R4');
  assert.throws(() => ledger.roundReadinessSet(r4.roundId), /GATE_R3_CLASSIFIED_100/, '覆盖率 <100% 不得过 R4 闸');
  ledger.classificationCoverageSet(r3.roundId, 1);
  ledger.acceptanceSet(r4.roundId, 'H-09', 'PASS');
  assert.equal(ledger.roundReadinessSet(r4.roundId).state, 'READY');
  const r5 = ledger.roundCreate(project.projectId, 'R5');
  const missing5 = ledger.roundMissingGates(r5.roundId);
  for (const gate of ['GATE_R4_PUBLISHED', 'H-06', 'H-07', 'H-09']) assert.ok(missing5.includes(gate), gate);
});

test('REVIEW 只能落 ACCEPTED 或 INVALID；INVALID 标记 excludedFromCurve', (t) => {
  const { ledger, project } = registered(t);
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  const r0 = ledger.roundCreate(project.projectId, 'R0');
  // DEV-02 后台账层到 READY 也核前置闸：本用例只考 REVIEW 迁移，先过 R0 环境闸再推进。
  ledger.acceptanceSet(r0.roundId, 'PRE_R0_ENV', 'PASS');
  ledger.roundTransition(r0.roundId, 'READY');
  ledger.roundTransition(r0.roundId, 'RUNNING');
  ledger.roundTransition(r0.roundId, 'REVIEW');
  assert.throws(() => ledger.roundTransition(r0.roundId, 'RUNNING'), /REVIEW->RUNNING/, 'REVIEW 不可逆行');
  const invalid = ledger.roundTransition(r0.roundId, 'INVALID');
  assert.equal(invalid.excludedFromCurve, true, '判无效轮不进收敛曲线');
  assert.throws(() => ledger.roundTransition(invalid.roundId, 'ACCEPTED'), /INVALID->ACCEPTED/, 'INVALID 为终态');
});

test('暂停项目冻结派发：SUSPENDED 下已 READY 轮次不得 RUNNING', (t) => {
  const { ledger, project } = registered(t);
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  const r0 = ledger.roundCreate(project.projectId, 'R0');
  ledger.acceptanceSet(r0.roundId, 'PRE_R0_ENV', 'PASS');
  ledger.roundReadinessSet(r0.roundId);
  ledger.projectTransition(project.projectId, 'SUSPENDED');
  assert.throws(() => ledger.roundTransition(r0.roundId, 'RUNNING'), /TRAINING_PROJECT_SUSPENDED/, '暂停冻结派发');
  ledger.projectTransition(project.projectId, 'ACTIVE');
  assert.equal(ledger.roundTransition(r0.roundId, 'RUNNING').state, 'RUNNING');
  assert.throws(() => ledger.roundTransition(ledger.roundCreate(project.projectId, 'R1').roundId, 'RUNNING'), /TRAINING_ROUND_TRANSITION_INVALID:PENDING->RUNNING/, '未过闸 PENDING 直接 RUNNING 非法');
});

test('双臂：OFF 臂结构化禁用标注；重复臂/超两臂拒绝；基线不等价拒绝绑定', (t) => {
  const { ledger, project } = registered(t);
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  const r5 = ledger.roundCreate(project.projectId, 'R5');
  const off = ledger.armPlan(r5.roundId, 'OFF');
  const on = ledger.armPlan(r5.roundId, 'ON');
  assert.equal(off.knowledgeAnnotation, 'disabled-by-arm', 'OFF 臂如实标注 disabled-by-arm');
  assert.equal(on.knowledgeAnnotation, undefined);
  assert.throws(() => ledger.armPlan(r5.roundId, 'OFF'), /TRAINING_ARM_DUPLICATE/);
  assert.throws(() => ledger.armPlan(r5.roundId, 'ON'), /TRAINING_ARM_DUPLICATE/);

  ledger.armBind(on.armId, {
    runId: 'run-on-1', inputManifestDigest: sha('d'), taskBookHash: sha('e'), snapshotDigest: sha('x'),
    modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
  });
  ledger.armTransition(on.armId, 'DISPATCHED');
  assert.throws(
    () => ledger.armBind(off.armId, {
      runId: 'run-off-1', inputManifestDigest: sha('f'), taskBookHash: sha('e'),
      modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
    }),
    /TRAINING_ARM_BASELINE_MISMATCH:inputManifestDigest/,
    '双臂输入清单不同 = 基线不等价，拒绝',
  );
  const bound = ledger.armBind(off.armId, {
    runId: 'run-off-1', inputManifestDigest: sha('d'), taskBookHash: sha('e'),
    modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
  });
  assert.equal(bound.state, 'BOUND', '同输入同任务书 → 等价通过');
});

test('双臂 OFF 臂禁止携带非空知识快照摘要', (t) => {
  const { ledger, project } = registered(t);
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  const r5 = ledger.roundCreate(project.projectId, 'R5');
  const off = ledger.armPlan(r5.roundId, 'OFF');
  assert.throws(
    () => ledger.armBind(off.armId, {
      runId: 'run-off-1', snapshotDigest: sha('a'),
      inputManifestDigest: sha('d'), taskBookHash: sha('e'),
      modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
    }),
    /TRAINING_ARM_OFF_SNAPSHOT_FORBIDDEN/,
    'OFF 臂不得绑定任何已发布知识快照摘要',
  );
  const bound = ledger.armBind(off.armId, {
    runId: 'run-off-1', snapshotDigest: '',
    inputManifestDigest: sha('d'), taskBookHash: sha('e'),
    modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
  });
  assert.equal(bound.state, 'BOUND', 'OFF 臂绑定空快照 → 通过');
  assert.equal(bound.snapshotDigest, '', 'OFF 臂 snapshotDigest 为空串（禁用）');
});

test('双臂冻结项等价校验：模型路由与评分器版本双臂必须相同', (t) => {
  const { ledger, project } = registered(t);
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  const r5 = ledger.roundCreate(project.projectId, 'R5');
  const off = ledger.armPlan(r5.roundId, 'OFF', {
    modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
  });
  const on = ledger.armPlan(r5.roundId, 'ON', {
    modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
  });
  assert.equal(off.modelSelectionId, 'ms-1');
  assert.equal(off.modelRuntimeBundleDigest, sha('b'));
  assert.equal(off.scorerVersion, 'eval-v1');

  ledger.armBind(on.armId, {
    runId: 'run-on-1', inputManifestDigest: sha('d'), taskBookHash: sha('e'), snapshotDigest: sha('z'),
    modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
  });
  ledger.armTransition(on.armId, 'DISPATCHED');
  assert.throws(
    () => ledger.armBind(off.armId, {
      runId: 'run-off-1', inputManifestDigest: sha('d'), taskBookHash: sha('e'),
      modelSelectionId: 'ms-2', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
    }),
    /TRAINING_ARM_BASELINE_MISMATCH:modelSelectionId/,
    '模型路由不同 = 基线不等价，拒绝',
  );
  assert.throws(
    () => ledger.armBind(off.armId, {
      runId: 'run-off-1', inputManifestDigest: sha('d'), taskBookHash: sha('e'),
      modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v2',
    }),
    /TRAINING_ARM_BASELINE_MISMATCH:scorerVersion/,
    '评分器版本不同 = 基线不等价，拒绝',
  );
  const bound = ledger.armBind(off.armId, {
    runId: 'run-off-1', inputManifestDigest: sha('d'), taskBookHash: sha('e'),
    modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
  });
  assert.equal(bound.state, 'BOUND', '同模型同评分器 → 等价通过');
});

test('双臂差值：两臂 SCORED 后按指标出 OFF/ON/delta（知识启用效果证据）', (t) => {
  const { ledger, project } = registered(t);
  ledger.baselineFreeze(project.projectId, baseline());
  ledger.projectTransition(project.projectId, 'ACTIVE');
  const r5 = ledger.roundCreate(project.projectId, 'R5');
  const off = ledger.armPlan(r5.roundId, 'OFF');
  const on = ledger.armPlan(r5.roundId, 'ON');
  ledger.armBind(off.armId, {
    runId: 'run-off', inputManifestDigest: sha('d'), taskBookHash: sha('e'),
    modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
  });
  ledger.armBind(on.armId, {
    runId: 'run-on', inputManifestDigest: sha('d'), taskBookHash: sha('e'), snapshotDigest: sha('y'),
    modelSelectionId: 'ms-1', modelRuntimeBundleDigest: sha('b'), scorerVersion: 'eval-v1',
  });
  assert.equal(ledger.armDelta(r5.roundId, 'ecPrecision'), undefined, '未 SCORED 时无差值');
  for (const [arm, precision] of [[off, 0.55], [on, 0.78]] as const) {
    ledger.armTransition(arm.armId, 'DISPATCHED');
    ledger.armTransition(arm.armId, 'TERMINATED');
    ledger.armScore(arm.armId, { ecPrecision: precision });
  }
  const delta = ledger.armDelta(r5.roundId, 'ecPrecision');
  assert.equal(delta?.off, 0.55);
  assert.equal(delta?.on, 0.78);
  assert.ok(Math.abs((delta?.delta ?? 0) - 0.23) < 1e-9, 'delta = ON - OFF（浮点近似比较）');
});

test('台账 JSON 原子落盘可重载（进程重启后状态延续）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-training-reload-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'ledger.json');
  const first = new TrainingLedger(file, () => '2026-12-03T00:00:00Z');
  const p = first.projectRegister({ codeName: 'SYNTH', controlledDir: 'D:/synthetic', inputs: inputs() });
  const second = new TrainingLedger(file, () => '2026-12-03T00:00:00Z');
  assert.equal(second.projectGet(p.projectId).codeName, 'SYNTH', '重载后状态延续');
  assert.throws(() => second.projectGet('tp-missing'), (e: unknown) => e instanceof TrainingError && e.code === 'TRAINING_PROJECT_NOT_FOUND');
});
