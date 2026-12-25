/** 训练控制面服务（U-01～U-04）用例：真实 TrainingLedger（台账落 $TEMP 临时目录）+ 假 authorize。
 *  覆盖：每个方法至少一条；视图不含 masterDigest；修订号过期零写入；未鉴权被拒；入参形状错误。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrainingLedger, TrainingError } from '../src/training.js';
import { AuthorizationError, type Principal, type ResourceScope } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import {
  createTrainingService,
  trainingRevisionOf,
  type ArmBinding,
  type TrainingServiceAction,
} from '../src/training/training-http-service.js';

/** 断言错误码：平台错误与台账错误都有 code 字段，按 code 断言比匹配消息文本稳。 */
const hasCode = (code: string) => (error: unknown) =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
/** 码带后缀（台账在失败码后追加 `:细节`）时按前缀断言。 */
const hasPrefix = (prefix: string) => (error: unknown) =>
  typeof error === 'object' && error !== null && String((error as { code?: unknown }).code ?? '').startsWith(prefix);

const sha = (c: string) => c.repeat(64);
const principal: Principal = { actorId: 'op-1', kind: 'operator' };
const inputs = () => [{ logicalName: 'protocol', sha256: sha('a'), type: 'protocol.docx' }];
const baseline = () => Object.fromEntries(['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'].map((k) => [k, { hash: sha('b'), value: k }]));
const bindingOf = (runId: string): ArmBinding => ({
  runId,
  inputManifestDigest: sha('c'),
  taskBookHash: sha('d'),
  modelSelectionId: 'sel-1',
  modelRuntimeBundleDigest: sha('e'),
  scorerVersion: sha('f'),
});

/** 假鉴权：记录动作，按允许集决定放行；断言用的主体不会被真实策略拦。 */
const fakeAuthorize = (allowed: readonly TrainingServiceAction[]) => {
  const calls: { action: TrainingServiceAction; scope?: ResourceScope }[] = [];
  const authorize = (_principal: Principal, action: TrainingServiceAction, scope?: ResourceScope): void => {
    calls.push({ action, ...(scope === undefined ? {} : { scope }) });
    if (!allowed.includes(action)) throw new PlatformError('POLICY_DENIED', `拒绝 ${action}`);
  };
  return { authorize, calls };
};

/** 一套真实台账 + 服务；台账文件在 $TEMP 下的独立目录，用例结束即删。 */
const rig = (t: import('node:test').TestContext, allowed: readonly TrainingServiceAction[] = ['training.read', 'training.manage']) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-training-http-'));
  const ledger = new TrainingLedger(join(dir, 'training-ledger.json'), () => '2026-12-10T00:00:00Z');
  const auth = fakeAuthorize(allowed);
  const service = createTrainingService({ ledger, authorize: auth.authorize, now: () => '2026-12-10T00:00:00Z' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { ledger, service, auth, dir };
};

/** 登记 + 冻结基线 + 建一轮，供后续用例复用。 */
const frozenProject = (t: import('node:test').TestContext) => {
  const base = rig(t);
  const project = base.service.registerProject({ codeName: 'SYNTH-2020', controlledDir: 'D:/synthetic/controlled', inputs: inputs(), masterDigest: sha('9') }, principal);
  base.service.freezeBaseline(project.projectId, baseline(), principal);
  return { ...base, project };
};

test('registerProject：登记即 REGISTERED，视图只有母本存在性、没有母本摘要', (t) => {
  const { service } = rig(t);
  const view = service.registerProject({ codeName: 'SYNTH-2020', controlledDir: 'D:/synthetic/controlled', inputs: inputs(), masterDigest: sha('9') }, principal);
  assert.equal(view.state, 'REGISTERED');
  assert.equal(view.masterDigestPresent, true);
  assert.equal('masterDigest' in view, false, '界面不得看到母本摘要本身');
  assert.equal(typeof view.revision, 'string');
  assert.equal(view.revision.length, 16);
  assert.deepEqual(service.listProjects(principal).map((p) => p.projectId), [view.projectId]);
});

test('registerProject：未给母本摘要即 masterDigestPresent=false；形状错误抛 TRAINING_INPUT_INVALID', (t) => {
  const { service } = rig(t);
  const view = service.registerProject({ codeName: 'SYNTH-2021', controlledDir: 'D:/synthetic/controlled', inputs: inputs() }, principal);
  assert.equal(view.masterDigestPresent, false);
  assert.throws(() => service.registerProject({ codeName: '', controlledDir: 'D:/x', inputs: inputs() }, principal), hasCode('TRAINING_INPUT_INVALID'));
  assert.throws(() => service.registerProject({ codeName: 'X', controlledDir: 'D:/x', inputs: [] }, principal), hasCode('TRAINING_INPUT_INVALID'));
  assert.throws(() => service.registerProject({ codeName: 'X', controlledDir: 'D:/x', inputs: [{ logicalName: 'p', sha256: 'zz', type: 't' }] }, principal), hasCode('TRAINING_INPUT_INVALID'));
});

test('getProject：存在即回视图，缺失抛 TRAINING_NOT_FOUND', (t) => {
  const { service, project } = frozenProject(t);
  assert.equal(service.getProject(project.projectId, principal).state, 'BASELINE_FROZEN');
  assert.throws(() => service.getProject('tp-missing', principal), hasCode('TRAINING_NOT_FOUND'));
});

test('freezeBaseline / recomputeBaseline：九项齐备可冻，重算另起新列并递增 baselineVersion', (t) => {
  const { service } = rig(t);
  const project = service.registerProject({ codeName: 'SYNTH-2020', controlledDir: 'D:/synthetic/controlled', inputs: inputs() }, principal);
  assert.throws(() => service.freezeBaseline(project.projectId, { 'C-1': { hash: sha('b'), value: 'x' } }, principal), hasCode('TRAINING_INPUT_INVALID'));
  const frozen = service.freezeBaseline(project.projectId, baseline(), principal);
  assert.equal(frozen.state, 'BASELINE_FROZEN');
  assert.equal(frozen.baselineVersion, 1);
  const recomputed = service.recomputeBaseline(project.projectId, baseline(), principal);
  assert.equal(recomputed.baselineVersion, 2);
});

test('transitionProject：修订号相符才推进，过期抛 TRAINING_REVISION_STALE 且零写入', (t) => {
  const { service, project } = frozenProject(t);
  assert.throws(() => service.transitionProject(project.projectId, 'ACTIVE', 'deadbeefdeadbeef', principal), hasCode('TRAINING_REVISION_STALE'));
  const frozen = service.getProject(project.projectId, principal);
  assert.equal(frozen.state, 'BASELINE_FROZEN', '过期不写');
  assert.notEqual(frozen.revision, project.revision, '冻结基线后修订号已变，登记时的修订号即过期');
  const moved = service.transitionProject(project.projectId, 'ACTIVE', frozen.revision, principal);
  assert.equal(moved.state, 'ACTIVE');
  assert.notEqual(moved.revision, frozen.revision, '推进后修订号变化');
  assert.throws(() => service.transitionProject(project.projectId, 'BACKWARDS' as never, moved.revision, principal), hasCode('TRAINING_INPUT_INVALID'));
});

test('createRound / listRounds / getRound：轮次视图带 revision 与 missingGates', (t) => {
  const { service, project } = frozenProject(t);
  const r0 = service.createRound(project.projectId, 'R0', principal);
  assert.equal(r0.kind, 'R0');
  assert.equal(r0.state, 'PENDING');
  assert.deepEqual(r0.missingGates, ['PRE_R0_ENV']);
  assert.equal(r0.revision.length, 16);
  const r1 = service.createRound(project.projectId, 'R1', principal);
  assert.deepEqual(r1.missingGates, ['GATE_R0_ACCEPTED', 'H-12']);
  assert.equal(service.listRounds(project.projectId, principal).length, 2);
  assert.equal(service.listRounds(undefined, principal).length, 2);
  assert.equal(service.getRound(r0.roundId, principal).roundId, r0.roundId);
  assert.throws(() => service.getRound('tr-missing', principal), hasCode('TRAINING_NOT_FOUND'));
  assert.throws(() => service.createRound(project.projectId, 'R9' as never, principal), hasCode('TRAINING_INPUT_INVALID'));
});

test('setAcceptance / markProcessAudit / setClassificationCoverage / stopRound：均带修订号保护', (t) => {
  const { service, project } = frozenProject(t);
  const r0 = service.createRound(project.projectId, 'R0', principal);
  assert.throws(() => service.setAcceptance(r0.roundId, 'PRE_R0_ENV', 'PASS', '0000000000000000', principal), hasCode('TRAINING_REVISION_STALE'));
  const accepted = service.setAcceptance(r0.roundId, 'PRE_R0_ENV', 'PASS', r0.revision, principal);
  assert.equal(accepted.acceptance['PRE_R0_ENV'], 'PASS');
  assert.deepEqual(accepted.missingGates, []);
  const audited = service.markProcessAudit(r0.roundId, true, accepted.revision, principal);
  assert.equal(audited.processAuditDone, true);
  const covered = service.setClassificationCoverage(r0.roundId, 1, audited.revision, principal);
  assert.equal(covered.classificationCoverage, 1);
  assert.throws(() => service.setClassificationCoverage(r0.roundId, 2, covered.revision, principal), hasCode('TRAINING_INPUT_INVALID'));
  assert.throws(() => service.markProcessAudit(r0.roundId, 'yes' as never, covered.revision, principal), hasCode('TRAINING_INPUT_INVALID'));
  const stopped = service.stopRound(r0.roundId, 'operator-stop', covered.revision, principal);
  assert.deepEqual(stopped.stopEvents, ['operator-stop']);
  assert.throws(() => service.stopRound(r0.roundId, '', stopped.revision, principal), hasCode('TRAINING_INPUT_INVALID'));
});

test('transitionRound：修订号相符才推进；非法转移由台账原样拒绝；到 READY 强制过前置闸（C-40）', (t) => {
  const { service, project } = frozenProject(t);
  const r0 = service.createRound(project.projectId, 'R0', principal);
  assert.throws(() => service.transitionRound(r0.roundId, 'READY', 'ffffffffffffffff', principal), hasCode('TRAINING_REVISION_STALE'));
  assert.throws(() => service.transitionRound(r0.roundId, 'REVIEW', r0.revision, principal), hasPrefix('TRAINING_ROUND_TRANSITION_INVALID'), 'PENDING 不能直接到 REVIEW');
  // C-40：前置闸未过（PRE_R0_ENV 缺失）时 READY 被显式拒绝，不再绕闸推进。
  assert.throws(() => service.transitionRound(r0.roundId, 'READY', r0.revision, principal), hasCode('TRAINING_GATE_UNMET'));
  const accepted = service.setAcceptance(r0.roundId, 'PRE_R0_ENV', 'PASS', r0.revision, principal);
  const ready = service.transitionRound(r0.roundId, 'READY', accepted.revision, principal);
  assert.equal(ready.state, 'READY');
  assert.deepEqual(ready.missingGates, [], '闸全过后 READY 放行');
});

test('planArms / bindArm / transitionArm / scoreArm / armDelta：双臂全链路与差值', (t) => {
  const { service, project } = frozenProject(t);
  const r5 = service.createRound(project.projectId, 'R5', principal);
  const off = service.planArms(r5.roundId, 'OFF', { budget: '1x' }, principal);
  assert.equal(off.knowledgeAnnotation, 'disabled-by-arm', 'OFF 臂结构化禁用标注');
  const on = service.planArms(r5.roundId, 'ON', { budget: '1x' }, principal);
  assert.throws(() => service.planArms(r5.roundId, 'ON', {}, principal), hasCode('TRAINING_ARM_DUPLICATE'));
  assert.throws(() => service.planArms(r5.roundId, 'X' as never, {}, principal), hasCode('TRAINING_INPUT_INVALID'));

  const missingFingerprint = { ...bindingOf('run-on'), snapshotDigest: sha('1') } as Record<string, unknown>;
  delete missingFingerprint.taskBookHash;
  assert.throws(() => service.bindArm(on.armId, missingFingerprint as never, principal), hasCode('TRAINING_INPUT_INVALID'));
  assert.throws(() => service.bindArm(on.armId, bindingOf('run-on'), principal), hasCode('TRAINING_ARM_ON_SNAPSHOT_REQUIRED'));
  assert.throws(
    () => service.bindArm(off.armId, { ...bindingOf('run-off'), snapshotDigest: sha('1') }, principal),
    hasCode('TRAINING_ARM_OFF_SNAPSHOT_FORBIDDEN'),
    'OFF 臂不得承载快照',
  );
  const offBound = service.bindArm(off.armId, bindingOf('run-off'), principal);
  assert.equal(offBound.state, 'BOUND');
  assert.equal(typeof offBound.revision, 'string', '臂视图带 revision');
  assert.equal(offBound.revision.length, 16);
  assert.equal(offBound.revision, trainingRevisionOf({ ...offBound, revision: undefined }), '臂修订号口径与 trainingRevisionOf 一致');
  const onBound = service.bindArm(on.armId, { ...bindingOf('run-on'), snapshotDigest: sha('1') }, principal);
  assert.equal(onBound.state, 'BOUND');

  assert.throws(() => service.transitionArm(offBound.armId, 'DISPATCHED', '0000000000000000', principal), hasCode('TRAINING_REVISION_STALE'));
  const offDispatched = service.transitionArm(offBound.armId, 'DISPATCHED', offBound.revision, principal);
  assert.equal(offDispatched.state, 'DISPATCHED');
  const offTerminated = service.transitionArm(offDispatched.armId, 'TERMINATED', offDispatched.revision, principal);
  assert.equal(offTerminated.state, 'TERMINATED');
  const onDispatched = service.transitionArm(onBound.armId, 'DISPATCHED', onBound.revision, principal);
  const onTerminated = service.transitionArm(onDispatched.armId, 'TERMINATED', onDispatched.revision, principal);
  assert.equal(onTerminated.state, 'TERMINATED');

  assert.throws(() => service.transitionArm('ta-missing', 'BOUND', '0000000000000000', principal), hasCode('TRAINING_NOT_FOUND'));
  assert.throws(() => service.scoreArm(offBound.armId, { hit: 'x' as never }, principal), hasCode('TRAINING_INPUT_INVALID'));
  service.scoreArm(offBound.armId, { hit: 0.4 }, principal);
  service.scoreArm(onBound.armId, { hit: 0.7, recall: null }, principal);
  const delta = service.armDelta(r5.roundId, 'hit', principal);
  assert.equal(delta?.off, 0.4);
  assert.equal(delta?.on, 0.7);
  assert.ok(Math.abs((delta?.delta ?? 0) - 0.3) < 1e-9, '差值 = on - off');
  assert.deepEqual(service.armDelta(r5.roundId, 'recall', principal), { off: null, on: null, delta: null });
  assert.throws(() => service.armDelta('tr-missing', 'hit', principal), hasCode('TRAINING_NOT_FOUND'));
});

test('未鉴权被拒：只读动作也先鉴权，写动作不落台账', (t) => {
  const { service, ledger } = rig(t, []);
  const project = ledger.projectRegister({ codeName: 'SYNTH-2020', controlledDir: 'D:/synthetic/controlled', inputs: inputs() });
  assert.throws(() => service.listProjects(principal), hasCode('POLICY_DENIED'));
  assert.throws(() => service.getProject(project.projectId, principal), hasCode('POLICY_DENIED'));
  assert.throws(() => service.registerProject({ codeName: 'X', controlledDir: 'D:/x', inputs: inputs() }, principal), hasCode('POLICY_DENIED'));
  assert.throws(() => service.transitionProject(project.projectId, 'ABORTED', 'x', principal), hasCode('POLICY_DENIED'));
  assert.throws(() => service.listRounds(undefined, principal), hasCode('POLICY_DENIED'));
  // C-05：armDelta 按 roundId 反查项目（不存在先 TRAINING_NOT_FOUND），存在即带范围鉴权被拒。
  assert.throws(() => service.armDelta('tr-x', 'hit', principal), hasCode('TRAINING_NOT_FOUND'));
  assert.equal(ledger.projectList().length, 1, '被拒的写动作零写入');
  assert.equal(ledger.projectGet(project.projectId).state, 'REGISTERED', '状态未被改动');
  ledger.baselineFreeze(project.projectId, baseline());
  const round = ledger.roundCreate(project.projectId, 'R0');
  assert.throws(() => service.armDelta(round.roundId, 'hit', principal), hasCode('POLICY_DENIED'));
});

test('只读主体：training.read 放行读取，写动作一律 POLICY_DENIED', (t) => {
  const { service, ledger } = rig(t, ['training.read']);
  const project = ledger.projectRegister({ codeName: 'SYNTH-2020', controlledDir: 'D:/synthetic/controlled', inputs: inputs() });
  assert.equal(service.listProjects(principal).length, 1, '读放行');
  assert.throws(() => service.registerProject({ codeName: 'X', controlledDir: 'D:/x', inputs: inputs() }, principal), hasCode('POLICY_DENIED'));
  assert.throws(() => service.transitionProject(project.projectId, 'ABORTED', 'x', principal), hasCode('POLICY_DENIED'));
  assert.equal(ledger.projectList().length, 1, '被拒后零写入');
});

test('project 域鉴权先于入参校验；round/arm 域需先反查记录取项目（C-05）再带范围鉴权', (t) => {
  const { service, auth } = rig(t);
  assert.throws(() => service.transitionProject('', 'ACTIVE', 'x', principal), hasCode('TRAINING_INPUT_INVALID'));
  // C-05：round/arm 方法的范围鉴权按记录反查项目，id 先归一（缺失/为空先抛 INPUT_INVALID），
  // 记录存在而主体越权时抛 POLICY_DENIED（见下方 C-05 范围用例）。
  assert.throws(() => service.getRound('', principal), hasCode('TRAINING_INPUT_INVALID'));
  assert.throws(() => service.getRound('tr-missing', principal), hasCode('TRAINING_NOT_FOUND'));
  assert.deepEqual(auth.calls.map((c) => c.action), ['training.manage']);
});

test('台账业务错误原样透传：冻结前建轮、重复建轮', (t) => {
  const { service } = rig(t);
  const project = service.registerProject({ codeName: 'SYNTH-2020', controlledDir: 'D:/synthetic/controlled', inputs: inputs() }, principal);
  assert.throws(() => service.createRound(project.projectId, 'R0', principal), (error: unknown) => error instanceof TrainingError && error.code === 'TRAINING_ROUND_NOT_ALLOWED');
  service.freezeBaseline(project.projectId, baseline(), principal);
  service.createRound(project.projectId, 'R0', principal);
  assert.throws(() => service.createRound(project.projectId, 'R0', principal), (error: unknown) => error instanceof TrainingError && error.code === 'TRAINING_ROUND_EXISTS');
});

// C-05：轮次/臂方法按 roundId/armId 反查所属项目后带 {projectId} 鉴权；策略拒绝的项目
// 读不到轮次与臂，写不进状态；清单只含可见项目。
test('C-05 范围鉴权：round/arm 方法带 {projectId} 鉴权，越权拒绝；listProjects 按可见项目过滤', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-training-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = new TrainingLedger(join(dir, 'training-ledger.json'), () => '2026-12-10T00:00:00Z');
  const calls: { action: TrainingServiceAction; scope?: ResourceScope }[] = [];
  // 策略按台账反查出的 scope.projectId 判定：deniedProjectId 登记后，指向它的 scope 一律拒绝
  // （scope 只能来自服务端反查，不由请求提交）。
  let deniedProjectId: string | undefined;
  const authorize = (_principal: Principal, action: TrainingServiceAction, scope?: ResourceScope): void => {
    calls.push({ action, ...(scope === undefined ? {} : { scope }) });
    if (deniedProjectId !== undefined && scope?.projectId === deniedProjectId) {
      // 真实策略的拒绝形态是 AuthorizationError：listProjects 只把这类拒绝当作「不可见」过滤。
      throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', scope.projectId);
    }
  };
  const service = createTrainingService({ ledger, authorize, now: () => '2026-12-10T00:00:00Z' });
  const other = service.registerProject({ codeName: 'SYNTH-OTHER', controlledDir: 'D:/synthetic/other', inputs: inputs() }, principal);
  const visible = service.registerProject({ codeName: 'SYNTH-VISIBLE', controlledDir: 'D:/synthetic/visible', inputs: inputs() }, principal);
  service.freezeBaseline(visible.projectId, baseline(), principal);
  const visibleRound = service.createRound(visible.projectId, 'R0', principal);
  const visibleArm = service.planArms(visibleRound.roundId, 'OFF', {}, principal);
  deniedProjectId = other.projectId;

  // 清单只含可见项目；其他项目的轮次/臂一律越权拒绝（先反查到所属项目再判）。
  assert.deepEqual(service.listProjects(principal).map((p) => p.projectId), [visible.projectId]);
  for (const attempt of [
    () => service.getRound(roundOfOtherProject(ledger, other.projectId), principal),
    () => service.listClassificationItems(roundOfOtherProject(ledger, other.projectId), principal),
    () => service.getScoreReport(roundOfOtherProject(ledger, other.projectId), principal),
    () => service.transitionRound(roundOfOtherProject(ledger, other.projectId), 'NOT_RUN', 'x', principal),
    () => service.stopRound(roundOfOtherProject(ledger, other.projectId), 'stop', 'x', principal),
    () => service.setAcceptance(roundOfOtherProject(ledger, other.projectId), 'k', 'PASS', 'x', principal),
    () => service.markProcessAudit(roundOfOtherProject(ledger, other.projectId), true, 'x', principal),
    () => service.setClassificationCoverage(roundOfOtherProject(ledger, other.projectId), 1, 'x', principal),
    () => service.recordClassificationItem(roundOfOtherProject(ledger, other.projectId), { itemId: 'i', category: 'PROJECT_SPECIAL', disposition: 'FIXED' }, principal),
    () => service.planArms(roundOfOtherProject(ledger, other.projectId), 'OFF', {}, principal),
    () => service.armDelta(roundOfOtherProject(ledger, other.projectId), 'precision.EC', principal),
  ]) {
    assert.throws(attempt, hasCode('PLATFORM_PROJECT_ACCESS_DENIED'), '其他项目的轮次方法必须被拒');
  }
  assert.throws(() => service.bindArm(armOfOtherProject(ledger, other.projectId), bindingOf('run-x'), principal), hasCode('PLATFORM_PROJECT_ACCESS_DENIED'));
  assert.throws(() => service.transitionArm(armOfOtherProject(ledger, other.projectId), 'BOUND', 'x', principal), hasCode('PLATFORM_PROJECT_ACCESS_DENIED'));
  assert.throws(() => service.scoreArm(armOfOtherProject(ledger, other.projectId), { 'precision.EC': 0.5 }, principal), hasCode('PLATFORM_PROJECT_ACCESS_DENIED'));

  // 可见项目的方法照常放行，且每次 round/arm 调用的 scope 都带正确的 projectId。
  assert.equal(service.getRound(visibleRound.roundId, principal).roundId, visibleRound.roundId);
  assert.equal(service.armDelta(visibleRound.roundId, 'precision.EC', principal), undefined);
  // 评分只认 TERMINATED：先把可见臂推到 TERMINATED 再打分（写动作经带范围鉴权放行）。
  ledger.armTransition(visibleArm.armId, 'BOUND');
  ledger.armTransition(visibleArm.armId, 'DISPATCHED');
  ledger.armTransition(visibleArm.armId, 'TERMINATED');
  assert.equal(service.scoreArm(visibleArm.armId, { 'precision.EC': 0.9 }, principal).armId, visibleArm.armId);
  for (const call of calls) {
    if (call.scope?.projectId !== undefined) {
      assert.ok([visible.projectId, other.projectId].includes(call.scope.projectId), 'scope 只能来自台账反查，不由请求提交');
    }
  }
});

/** 造一个挂在其他项目下的轮次与臂，供越权用例反查 id（幂等：已存在即复用）。 */
const roundOfOtherProject = (ledger: TrainingLedger, projectId: string): string => {
  const existing = ledger.roundList(projectId).find((r) => r.kind === 'R0');
  if (existing !== undefined) return existing.roundId;
  ledger.baselineFreeze(projectId, baseline());
  return ledger.roundCreate(projectId, 'R0').roundId;
};
const armOfOtherProject = (ledger: TrainingLedger, projectId: string): string => {
  const roundId = roundOfOtherProject(ledger, projectId);
  const existing = ledger.roundGet(roundId).arms.find((arm) => arm.knowledgeMode === 'OFF');
  return existing?.armId ?? ledger.armPlan(roundId, 'OFF', {}).armId;
};
