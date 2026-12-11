/** 全局停止守卫的编排行为：真实内核状态机 + 内存假端口。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AutonomyLevel } from '@ec-clinical/platform-runtime';
import type { GlobalStopRecord } from '../src/global-stop-store.js';
import {
  assertDispatchAllowed,
  globalStopView,
  releaseStop,
  stopAdjustedRecord,
  toGlobalStopRecord,
  toGlobalStopState,
  triggerStop,
  type GlobalStopPorts,
} from '../src/autonomy/global-stop-guard.js';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T00:01:00.000Z';

const emptyRecord = (): GlobalStopRecord => ({
  active: false,
  epoch: 0,
  triggeredBy: null,
  triggeredAt: null,
  releasedBy: null,
  releasedAt: null,
});

/** 内存假端口：单行记录 + 审计事件清单，全部同步。 */
const fakePorts = (initial: GlobalStopRecord = emptyRecord()): GlobalStopPorts & {
  record(): GlobalStopRecord;
  audits(): unknown[];
} => {
  let current = initial;
  const events: unknown[] = [];
  return {
    get: () => current,
    set: (record) => { current = record; },
    audit: (event) => { events.push(event); },
    record: () => current,
    audits: () => events,
  };
};

/** 取错误码，用于断言内核错误被原样抛出。 */
const codeOf = (error: unknown): string =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';

test('triggering an idle stop activates it, bumps the epoch and records the kernel event', () => {
  const ports = fakePorts();
  const result = triggerStop(ports, { actor: 'ops-1', at: T0 });

  assert.equal(result.state.active, true);
  assert.equal(result.state.epoch, 1);
  assert.deepEqual(globalStopView(ports), { active: true, epoch: 1, triggeredBy: 'ops-1', triggeredAt: T0 });
  assert.deepEqual(ports.record(), {
    active: true, epoch: 1, triggeredBy: 'ops-1', triggeredAt: T0, releasedBy: null, releasedAt: null,
  });
  assert.deepEqual(ports.audits(), [{ type: 'GLOBAL_STOP_TRIGGERED', actor: 'ops-1', at: T0, epoch: 1 }]);
});

test('triggering an already active stop is rejected by the kernel with GLOBAL_STOP_ALREADY_ACTIVE and writes nothing', () => {
  const ports = fakePorts({ ...emptyRecord(), active: true, epoch: 1, triggeredBy: 'ops-1', triggeredAt: T0 });
  const before = ports.record();

  assert.throws(() => triggerStop(ports, { actor: 'ops-2', at: T1 }), (error: unknown) => codeOf(error) === 'GLOBAL_STOP_ALREADY_ACTIVE');
  assert.deepEqual(ports.record(), before);
  assert.deepEqual(ports.audits(), []);
});

test('releasing an idle stop is rejected by the kernel with GLOBAL_STOP_NOT_ACTIVE and writes nothing', () => {
  const ports = fakePorts();

  assert.throws(
    () => releaseStop(ports, { actor: 'ops-1', at: T0, confirmationBy: 'ops-2' }),
    (error: unknown) => codeOf(error) === 'GLOBAL_STOP_NOT_ACTIVE',
  );
  assert.deepEqual(ports.record(), emptyRecord());
  assert.deepEqual(ports.audits(), []);
});

test('releasing with the same person as confirmation keeps the kernel code and leaves the stop active', () => {
  const ports = fakePorts();
  triggerStop(ports, { actor: 'ops-1', at: T0 });

  assert.throws(
    () => releaseStop(ports, { actor: 'ops-1', at: T1, confirmationBy: 'ops-1' }),
    (error: unknown) => codeOf(error) === 'GLOBAL_STOP_RELEASE_UNCONFIRMED',
  );
  assert.equal(ports.record().active, true);
  assert.equal(ports.audits().length, 1);
});

test('dispatch assertion blocks while active and stop adjustment pins the level to A1', () => {
  const ports = fakePorts();
  assert.doesNotThrow(() => assertDispatchAllowed(ports));

  const record: { level: AutonomyLevel; basis: string[] } = { level: 'A3', basis: ['POLICY_RULE_MATCHED'] };
  assert.equal(stopAdjustedRecord(ports, record), record);

  triggerStop(ports, { actor: 'ops-1', at: T0 });
  assert.throws(() => assertDispatchAllowed(ports), (error: unknown) => codeOf(error) === 'GLOBAL_STOP_DISPATCH_BLOCKED');
  assert.deepEqual(stopAdjustedRecord(ports, record), { level: 'A1', basis: ['POLICY_RULE_MATCHED', 'GLOBAL_STOP'] });
});

test('record and state conversion round-trips null and undefined fields', () => {
  assert.deepEqual(toGlobalStopRecord(toGlobalStopState(emptyRecord())), emptyRecord());
  const released = { active: false, epoch: 2, triggeredBy: 'ops-1', triggeredAt: T0, releasedBy: 'ops-2', releasedAt: T1 };
  assert.deepEqual(toGlobalStopState(toGlobalStopRecord(released)), released);
});
