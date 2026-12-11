// 自治审计口径回归：确定性幂等键、决定包与全局停止的 traceId 形状、extras 校验与幂等、
// 兜底留痕与齐全率、审计查询的空串与分页校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import type { BuildDecisionPackageInput, PostHolderDirectory, RoutingInput } from '@ec-clinical/platform-runtime';
import { PlatformStore } from '../src/store.js';
import type { GlobalStopRecord } from '../src/global-stop-store.js';
import {
  createAutonomyAuditPorts,
  createDecisionPackagePorts,
  createGlobalStopPorts,
} from '../src/autonomy/control-ports.js';
import { autonomyAuditCompletenessOf, recordAutonomyAudit } from '../src/autonomy/audit-recorder.js';
import { triggerStop, type GlobalStopPorts } from '../src/autonomy/global-stop-guard.js';
import { openDecisionPackage } from '../src/autonomy/decision-package-flow.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

/** 取错误码，用于断言错误原样透传。 */
const codeOf = (error: unknown): string =>
  error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? String((error as { code?: unknown }).code)
    : '';

/** 在内存库上跑一个用例；退出时关库。 */
const withStore = (body: (store: PlatformStore) => void): void => {
  const store = new PlatformStore(':memory:');
  try {
    body(store);
  } finally {
    store.close();
  }
};

/** 一条合法的自治审计事件（带 traceId），按补丁覆盖个别字段。 */
const auditEvent = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'AUTO_RELEASE',
  tenantId: 'tenant-a',
  actor: 'runtime-agent-1',
  assertionDigest: 'digest-1',
  role: 'runtime',
  basis: ['POLICY_RULE_MATCHED'],
  level: 'A1',
  action: 'RELEASE',
  object: { kind: 'run', id: 'run-1', version: '1' },
  epoch: 1,
  outcome: 'RELEASED',
  evidenceRefs: ['artifact:deadbeef01'],
  traceId: 'trace-1',
  at: T0,
  ...patch,
});

/** 去掉 traceId 的事件：端口层须按 type + object + at 确定性派生。 */
const eventWithoutTrace = (): Record<string, unknown> => {
  const event = auditEvent();
  delete event.traceId;
  return event;
};

/** 决定包流转所需的端口：路由环境固定为 post-x 有 u1 的目录。 */
const packagePorts = (store: PlatformStore): ReturnType<typeof createDecisionPackagePorts> => {
  const directory: PostHolderDirectory[] = [
    { postId: 'post-x', holders: ['u1'], transitional: false },
    { postId: 'project-owner', holders: ['po1'], transitional: false },
    { postId: 'platform-owner', holders: ['plat1'], transitional: false },
  ];
  const routing: RoutingInput = { directory, projectMembers: ['u1', 'po1', 'plat1'], now: T0 };
  return createDecisionPackagePorts({ store, routingOf: () => routing });
};

/** 建包入参：证据、选项与等待策略取不会因超时升档的取值。 */
const packageInput = (packageId: string): BuildDecisionPackageInput & { runId: string | null; workId: string | null } => ({
  packageId,
  subject: '是否按对齐口径放量',
  scenarioId: 'triage',
  evidence: [{ ref: 'knowledge:kb-1@2', label: '口径说明' }],
  options: [{ id: 'opt-a', summary: '维持现状' }, { id: 'opt-b', summary: '放量一档' }],
  recommendation: 'opt-b',
  counterEvidence: [{ ref: 'run:run-1/steps/1.json' }],
  rejectedOptions: [],
  validUntil: at(7200),
  waitPolicy: { levelTimeoutSeconds: [3600, 7200, 10800], onExpiry: 'hold' },
  routing: { postId: 'post-x', assignees: ['u1'] },
  createdAt: T0,
  runId: 'run-1',
  workId: null,
});

/** 全局停止的空状态行。 */
const emptyStop = (): GlobalStopRecord => ({
  active: false,
  epoch: 0,
  triggeredBy: null,
  triggeredAt: null,
  releasedBy: null,
  releasedAt: null,
});

test('replaying the same fact without traceId writes one row', () => {
  withStore((store) => {
    const ports = packagePorts(store);
    ports.audit(eventWithoutTrace());
    ports.audit(eventWithoutTrace());
    const rows = store.autonomyAuditList({ limit: 10 });
    assert.equal(rows.length, 1);
    assert.match(rows[0]!.traceId ?? '', /^[a-f0-9]{64}$/);
  });
});

test('decision package audits carry a decision-package traceId per package and type', () => {
  withStore((store) => {
    openDecisionPackage(packagePorts(store), packageInput('pkg-qa'));
    const rows = store.autonomyAuditList({ limit: 10 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.eventType, 'DECISION_PACKAGE_OPENED');
    assert.ok(
      (rows[0]!.traceId ?? '').startsWith('decision-package:pkg-qa:DECISION_PACKAGE_OPENED'),
      rows[0]!.traceId ?? '',
    );
  });
});

test('two triggers of the stop advance the epoch once and audit once', () => {
  withStore((store) => {
    const ports = createGlobalStopPorts(store);
    triggerStop(ports, { actor: 'ops-1', at: T0 });
    assert.throws(
      () => triggerStop(ports, { actor: 'ops-2', at: at(1) }),
      (error: unknown) => codeOf(error) === 'GLOBAL_STOP_ALREADY_ACTIVE',
    );
    assert.equal(store.globalStopGet().epoch, 1);
    const rows = store.autonomyAuditList({ eventType: 'GLOBAL_STOP_TRIGGERED', limit: 10 });
    assert.equal(rows.length, 1);
    assert.ok((rows[0]!.traceId ?? '').startsWith('global-stop:1:GLOBAL_STOP_TRIGGERED'), rows[0]!.traceId ?? '');
  });
});

test('trigger reads the stop state inside the write transaction', () => {
  let state = emptyStop();
  const events: unknown[] = [];
  const outsideReads: string[] = [];
  let depth = 0;
  const ports: GlobalStopPorts = {
    get() {
      // 事务外的读会在并发触发下读到旧快照，正是要排除的写法。
      if (depth === 0) outsideReads.push('get');
      return state;
    },
    set(record) { state = record; },
    audit(event) { events.push(event); },
    transaction<T>(action: () => T): T {
      depth += 1;
      try {
        return action();
      } finally {
        depth -= 1;
      }
    },
  };
  triggerStop(ports, { actor: 'ops-1', at: T0 });
  assert.throws(
    () => triggerStop(ports, { actor: 'ops-2', at: at(1) }),
    (error: unknown) => codeOf(error) === 'GLOBAL_STOP_ALREADY_ACTIVE',
  );
  assert.equal(state.epoch, 1);
  assert.equal(events.length, 1);
  assert.deepEqual(outsideReads, []);
});

test('extras colliding with a validated field are rejected and write nothing', () => {
  withStore((store) => {
    const ports = createAutonomyAuditPorts(store);
    assert.throws(
      () => recordAutonomyAudit(ports, auditEvent(), { actor: 'other' }),
      (error: unknown) => codeOf(error) === 'AUTONOMY_AUDIT_EXTRA_INVALID',
    );
    assert.throws(
      () => recordAutonomyAudit(ports, auditEvent(), { note: { nested: true } }),
      (error: unknown) => codeOf(error) === 'AUTONOMY_AUDIT_EXTRA_INVALID',
    );
    assert.equal(store.autonomyAuditList({ limit: 10 }).length, 0);
  });
});

test('the same event with and without extras keeps one row', () => {
  withStore((store) => {
    const ports = createAutonomyAuditPorts(store);
    const withExtras = recordAutonomyAudit(ports, auditEvent(), { confirmationBy: 'ops-2' });
    const plain = recordAutonomyAudit(ports, auditEvent());
    assert.equal(plain, withExtras);
    const rows = store.autonomyAuditList({ limit: 10 });
    assert.equal(rows.length, 1);
    assert.equal((JSON.parse(rows[0]!.document) as { confirmationBy?: string }).confirmationBy, 'ops-2');
  });
});

test('empty string filters are skipped and the paging numbers are validated', () => {
  withStore((store) => {
    const ports = createAutonomyAuditPorts(store);
    recordAutonomyAudit(ports, auditEvent());
    recordAutonomyAudit(ports, auditEvent({ traceId: 'trace-2', at: at(10) }));
    const skipped = store.autonomyAuditList({
      traceId: '', eventType: '', tenantId: '', actor: '', action: '', limit: 10,
    });
    assert.equal(skipped.length, 2);
    for (const limit of [0, -1, 1.5]) {
      assert.throws(
        () => store.autonomyAuditList({ limit }),
        (error: unknown) => codeOf(error) === 'AUTONOMY_AUDIT_QUERY_INVALID',
        `limit=${limit}`,
      );
    }
    assert.throws(
      () => store.autonomyAuditList({ limit: 10, offset: -1 }),
      (error: unknown) => codeOf(error) === 'AUTONOMY_AUDIT_QUERY_INVALID',
    );
    assert.deepEqual(store.autonomyAuditList({ limit: 1, offset: 1 }).map((row) => row.traceId), ['trace-1']);
  });
});

test('a defaulted actor leaves a trace and is not counted as complete', () => {
  withStore((store) => {
    const ports = packagePorts(store);
    const event = auditEvent({ type: 'AUTO_UPGRADE', action: 'UPGRADE' });
    delete event.actor;
    ports.audit(event);
    const rows = store.autonomyAuditList({ limit: 10 });
    assert.equal(rows.length, 1);
    assert.ok((rows[0]!.traceId ?? '').endsWith(':defaults=actor'), rows[0]!.traceId ?? '');
    const completeness = autonomyAuditCompletenessOf(rows);
    assert.equal(completeness.total, 1);
    assert.equal(completeness.complete, 0);
    assert.deepEqual(completeness.incomplete.map((item) => item.missing), [['actor']]);
  });
});
