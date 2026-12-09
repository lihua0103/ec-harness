/** H06-01：Runtime 适配统一合同（§11 前置件）——合同结构与越界负例。
 *
 *  本票 E 级只验证「合同冻结」：六动作齐备、终态只归 Control、缺证明不给成功。
 *  具体参考 Runtime 的宿主实跑（T）与每适配器 ADR/许可证/SBOM（G1）另行登记。
 *  全部合成实现，不接真实 Runtime。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADAPTER_EVENT_KINDS,
  ADAPTER_FORBIDDEN_EVENT_KINDS,
  exitProofSufficient,
  validateAdapterEvent,
  validateRuntimeAdapter,
  type RuntimeAdapter,
} from '../src/runtime-adapter.ts';

/** 最小合成适配器：只实现合同结构，不执行任何外部动作。 */
const fakeAdapter = (overrides: Partial<RuntimeAdapter> = {}): RuntimeAdapter => ({
  id: 'synthetic-runtime',
  version: '1.0.0',
  proofKind: 'runtime-process',
  async start() { return { launchId: 'launch-1' }; },
  async *emit() { /* 空流 */ },
  async cancel() {},
  async reconcile() { return { alive: false, unproven: [] }; },
  async close() { return { outcome: 'EXITED', proofKind: 'runtime-process', exitCode: 0 }; },
  async checkpoint() { return { cleared: true, residual: [] }; },
  ...overrides,
});

test('H06-01：六动作齐备的适配器通过合同校验', () => {
  assert.deepEqual(validateRuntimeAdapter(fakeAdapter()), []);
});

test('H06-01：缺任一动作、缺 id/version、非法证明等级都被逐项报出', () => {
  for (const action of ['start', 'emit', 'cancel', 'reconcile', 'close', 'checkpoint'] as const) {
    const broken = fakeAdapter({ [action]: undefined } as Partial<RuntimeAdapter>);
    const violations = validateRuntimeAdapter(broken);
    assert.ok(violations.some((v) => v.reason === `ADAPTER_ACTION_MISSING:${action}`), `缺 ${action} 应被报出`);
  }
  assert.ok(validateRuntimeAdapter({ id: '', version: '1', proofKind: 'runtime-process' })
    .some((v) => v.reason === 'ADAPTER_FIELD_MISSING:id'));
  assert.ok(validateRuntimeAdapter(fakeAdapter({ proofKind: 'trust-me' as never }))
    .some((v) => v.reason === 'ADAPTER_PROOF_KIND_INVALID'));
  assert.deepEqual(validateRuntimeAdapter(undefined), [{ adapterId: 'unknown', reason: 'ADAPTER_MISSING' }]);
});

test('H06-01：适配器不得裁定终态——终态类事件与未知事件类型一律拒绝', () => {
  for (const kind of ADAPTER_FORBIDDEN_EVENT_KINDS) {
    assert.equal(
      validateAdapterEvent({ kind, runId: 'run-1', launchEpoch: 1 }),
      'ADAPTER_EVENT_TERMINAL_FORBIDDEN',
      `${kind} 属终态裁定，只能由 Control 作出`,
    );
  }
  assert.equal(validateAdapterEvent({ kind: 'invented', runId: 'run-1', launchEpoch: 1 }), 'ADAPTER_EVENT_UNKNOWN_KIND');
  // 合法事件不误伤。
  for (const kind of ADAPTER_EVENT_KINDS) {
    assert.equal(validateAdapterEvent({ kind, runId: 'run-1', launchEpoch: 1 }), undefined, `${kind} 应合法`);
  }
  assert.equal(validateAdapterEvent({ kind: 'started', launchEpoch: 1 }), 'ADAPTER_EVENT_RUN_MISSING');
  assert.equal(validateAdapterEvent({ kind: 'started', runId: 'run-1', launchEpoch: 0 }), 'ADAPTER_EVENT_EPOCH_INVALID');
});

test('H06-01：退出证明不足不得判成功——缺证明、none、非 EXITED 全部失败关闭', () => {
  assert.equal(exitProofSufficient(undefined, 'runtime-process'), false, '缺证明');
  assert.equal(exitProofSufficient({ outcome: 'EXITED', proofKind: 'none' }, 'runtime-process'), false, 'none 不满足');
  assert.equal(exitProofSufficient({ outcome: 'UNKNOWN', proofKind: 'runtime-process' }, 'runtime-process'), false, 'UNKNOWN 不成功');
  assert.equal(exitProofSufficient({ outcome: 'CANCELLED', proofKind: 'runtime-process' }, 'runtime-process'), false, '取消不算成功');
  assert.equal(exitProofSufficient({ outcome: 'EXITED', proofKind: 'runtime-process' }, 'os-domain'), false, '要求 os-domain 时 runtime-process 不够');
  assert.equal(exitProofSufficient({ outcome: 'EXITED', proofKind: 'os-domain' }, 'os-domain'), true);
  assert.equal(exitProofSufficient({ outcome: 'EXITED', proofKind: 'runtime-process' }, 'runtime-process'), true);
});