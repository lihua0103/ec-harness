// 全局停止服务：用真实停止内核 + 内存假端口，覆盖鉴权、查看、触发判重、解除与解除后的派发重启。
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Principal } from '../src/policy.js';
import type { GlobalStopRecord } from '../src/global-stop-store.js';
import type { GlobalStopPorts } from '../src/autonomy/global-stop-guard.js';
import {
  createGlobalStopService,
  type GlobalStopServiceDeps,
} from '../src/autonomy/global-stop-service.js';

const T0 = '2026-01-01T00:00:00.000Z';
const principal: Principal = { actorId: 'ops-1', kind: 'operator' };

const emptyRecord = (): GlobalStopRecord => ({
  active: false,
  epoch: 0,
  triggeredBy: null,
  triggeredAt: null,
  releasedBy: null,
  releasedAt: null,
});

/** 内存假端口 + 假鉴权与假重启入口：单行记录、事件清单与重启调用参数。 */
interface FakeService {
  deps: GlobalStopServiceDeps;
  record(): GlobalStopRecord;
  audits(): unknown[];
  authorized: string[];
  rearmed: { lastError: string; limit: number }[];
}

const fakeService = (
  initial: GlobalStopRecord = emptyRecord(),
  options: { deny?: string; rearmCount?: number } = {},
): FakeService => {
  let current = initial;
  const events: unknown[] = [];
  const authorized: string[] = [];
  const rearmed: { lastError: string; limit: number }[] = [];
  const ports: GlobalStopPorts = {
    get: () => current,
    set: (record) => { current = record; },
    audit: (event) => { events.push(event); },
  };
  const deps: GlobalStopServiceDeps = {
    ports: () => ports,
    authorize(_principal, action) {
      if (options.deny === action) throw new Error(`denied:${action}`);
      authorized.push(action);
    },
    rearm(lastError, limit) {
      rearmed.push({ lastError, limit });
      return options.rearmCount ?? 0;
    },
    now: () => T0,
  };
  return {
    deps,
    record: () => current,
    audits: () => events,
    authorized,
    rearmed,
  };
};

const codeOf = (error: unknown): string =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';

test('view authorizes global-stop.read and returns the stored state', () => {
  const fake = fakeService();
  const view = createGlobalStopService(fake.deps).view(principal);
  assert.deepEqual(view, { active: false, epoch: 0 });
  assert.deepEqual(fake.authorized, ['global-stop.read']);
  assert.deepEqual(fake.audits(), []);
});

test('trigger authorizes global-stop.trigger, activates the stop and audits once', () => {
  const fake = fakeService();
  const result = createGlobalStopService(fake.deps).trigger({ reason: '异常观察' }, principal);
  assert.equal(result.state.active, true);
  assert.equal(result.state.epoch, 1);
  assert.deepEqual(fake.authorized, ['global-stop.trigger']);
  assert.equal(fake.record().triggeredBy, 'ops-1');
  assert.equal(fake.audits().length, 1);
});

test('triggering an already active stop passes the kernel code through and writes nothing', () => {
  const fake = fakeService({ ...emptyRecord(), active: true, epoch: 1, triggeredBy: 'ops-1', triggeredAt: T0 });
  const before = fake.record();
  assert.throws(
    () => createGlobalStopService(fake.deps).trigger({}, principal),
    (error: unknown) => codeOf(error) === 'GLOBAL_STOP_ALREADY_ACTIVE',
  );
  assert.deepEqual(fake.record(), before);
  assert.deepEqual(fake.audits(), []);
});

test('release authorizes, asks for a second confirmer and re-arms dispatch after success', () => {
  const fake = fakeService(emptyRecord(), { rearmCount: 3 });
  const service = createGlobalStopService(fake.deps);
  service.trigger({}, principal);
  const result = service.release({ confirmationBy: 'ops-2', note: '故障排除' }, principal);
  assert.equal(result.state.active, false);
  assert.equal(result.rearmed, 3);
  assert.equal(fake.record().releasedBy, 'ops-1');
  assert.deepEqual(fake.rearmed, [{ lastError: 'GLOBAL_STOP_DISPATCH_BLOCKED', limit: 200 }]);
  assert.deepEqual(fake.authorized, ['global-stop.trigger', 'global-stop.release']);
});

test('an unconfirmed release keeps the kernel code and never re-arms', () => {
  const fake = fakeService();
  const service = createGlobalStopService(fake.deps);
  service.trigger({}, principal);
  assert.throws(
    () => service.release({ confirmationBy: 'ops-1' }, principal),
    (error: unknown) => codeOf(error) === 'GLOBAL_STOP_RELEASE_UNCONFIRMED',
  );
  assert.equal(fake.record().active, true);
  assert.deepEqual(fake.rearmed, []);
});

test('a denied authorization stops each method before the store or the re-arm entry is touched', () => {
  const deniedView = fakeService(emptyRecord(), { deny: 'global-stop.read' });
  assert.throws(() => createGlobalStopService(deniedView.deps).view(principal), /denied:global-stop\.read/);
  assert.deepEqual(deniedView.record(), emptyRecord());

  const deniedRelease = fakeService({ ...emptyRecord(), active: true, epoch: 1, triggeredBy: 'ops-1', triggeredAt: T0 },
    { deny: 'global-stop.release' });
  assert.throws(() => createGlobalStopService(deniedRelease.deps).release({ confirmationBy: 'ops-2' }, principal));
  assert.equal(deniedRelease.record().active, true);
  assert.deepEqual(deniedRelease.rearmed, []);
});
