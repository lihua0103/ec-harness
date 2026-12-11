// 自治端口缺陷回归：真实端口 + 内存库，覆盖并发裁决的比对写入、审计要素补齐后过 runtime 校验、
// 审计事件重放幂等、租户条件下推 SQL、全局停止解除确认人落库与同事务回滚、三条错误码映射。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateAutonomyAuditEvent,
  type BuildDecisionPackageInput,
  type PostHolderDirectory,
  type RoutingInput,
} from '@ec-clinical/platform-runtime';
import { PlatformStore } from '../src/store.js';
import type { DecisionPackageRecord } from '../src/decision-package-store.js';
import type { AutonomyAuditRecord } from '../src/autonomy-audit-store.js';
import {
  createAutonomyAuditPorts,
  createDecisionPackagePorts,
  createGlobalStopPorts,
} from '../src/autonomy/control-ports.js';
import { recordAutonomyAudit } from '../src/autonomy/audit-recorder.js';
import {
  releaseStop,
  triggerStop,
  type GlobalStopPorts,
} from '../src/autonomy/global-stop-guard.js';
import {
  advanceDueDecisionPackages,
  decideDecisionPackage,
  openDecisionPackage,
  type DecisionPackageFlowPorts,
} from '../src/autonomy/decision-package-flow.js';
import { typedErrorCodeStatus } from '../src/http-error-status.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

/** 取错误码，用于断言内核与存储层的错误原样透传。 */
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

/** 岗位现任目录：第 0 级 post-x 有 u1，升级链条两级各有负责人。 */
const directory = (): PostHolderDirectory[] => [
  { postId: 'post-x', holders: ['u1'], transitional: false },
  { postId: 'project-owner', holders: ['po1'], transitional: false },
  { postId: 'platform-owner', holders: ['plat1'], transitional: false },
];

/** 路由环境：目录固定，now 由用例推动（内核按它判到期与升档）。 */
const routingAt = (): { routingOf(): RoutingInput; setNow(now: string): void } => {
  let now = T0;
  return {
    routingOf: () => ({ directory: directory(), projectMembers: ['u1', 'po1', 'plat1'], now }),
    setNow: (next) => { now = next; },
  };
};

/** 建包入参：证据、选项与等待策略都取不会因超时升档的取值。 */
const packageInput = (
  packageId: string,
  validUntil = at(7200),
): BuildDecisionPackageInput & { runId: string | null; workId: string | null } => ({
  packageId,
  subject: '是否按对齐口径放量',
  scenarioId: 'triage',
  evidence: [{ ref: 'knowledge:kb-1@2', label: '口径说明' }, { ref: 'artifact:deadbeef01' }],
  options: [{ id: 'opt-a', summary: '维持现状' }, { id: 'opt-b', summary: '放量一档' }],
  recommendation: 'opt-b',
  counterEvidence: [{ ref: 'run:run-9/steps/1.json' }],
  rejectedOptions: [],
  validUntil,
  waitPolicy: { levelTimeoutSeconds: [3600, 7200, 10800], onExpiry: 'hold' },
  routing: { postId: 'post-x', assignees: ['u1'] },
  createdAt: T0,
  runId: 'run-1',
  workId: null,
});

/** 一条合法的自治审计事件，用作重放与筛选用例的输入。 */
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

/** 直接落库的审计事实行，document 可换成解不出事件的内容。 */
const auditRecord = (eventId: string, patch: Partial<AutonomyAuditRecord> = {}): AutonomyAuditRecord => ({
  eventId,
  traceId: 'trace-1',
  eventType: 'AUTO_RELEASE',
  tenantId: 'tenant-a',
  actor: 'runtime-agent-1',
  action: 'RELEASE',
  autonomyLevel: 'A1',
  outcome: 'RELEASED',
  at: T0,
  document: JSON.stringify(auditEvent()),
  ...patch,
});

test('two decisions on one package let the first win and report the loser as CLOSED', () => {
  withStore((store) => {
    const real = createDecisionPackagePorts({ store, routingOf: routingAt().routingOf });
    // 读口可替换：第二次裁决读到的是第一次裁决前的快照，模拟并发读到同一份 PENDING。
    let snapshot: DecisionPackageRecord | undefined;
    const ports: DecisionPackageFlowPorts = { ...real, get: (packageId) => snapshot ?? real.get(packageId) };

    openDecisionPackage(ports, packageInput('pkg-1'));
    snapshot = real.get('pkg-1');
    decideDecisionPackage(ports, 'pkg-1', { outcome: 'approve', actor: 'u1', note: '同意', at: at(30) });
    assert.throws(
      () => decideDecisionPackage(ports, 'pkg-1', { outcome: 'reject', actor: 'u1', note: '再议', at: at(60) }),
      (error: unknown) => codeOf(error) === 'DECISION_PACKAGE_CLOSED',
    );
    assert.equal(real.get('pkg-1')?.status, 'DECIDED');
  });
});

test('open, decide and expire audits all pass the runtime validator', () => {
  withStore((store) => {
    const clock = routingAt();
    const ports = createDecisionPackagePorts({ store, routingOf: clock.routingOf });
    openDecisionPackage(ports, packageInput('pkg-decide'));
    decideDecisionPackage(ports, 'pkg-decide', { outcome: 'approve', actor: 'u1', note: '同意', at: at(30) });
    openDecisionPackage(ports, packageInput('pkg-expire', at(120)));
    clock.setNow(at(180));
    assert.deepEqual(advanceDueDecisionPackages(ports, at(180), 10), { advanced: 0, expired: 1, unchanged: 0 });

    const rows = store.autonomyAuditList({ limit: 50 });
    assert.deepEqual(
      rows.map((row) => row.eventType).sort(),
      ['DECISION_PACKAGE_DECIDED', 'DECISION_PACKAGE_EXPIRED', 'DECISION_PACKAGE_OPENED', 'DECISION_PACKAGE_OPENED'],
    );
    for (const row of rows) {
      const validated = validateAutonomyAuditEvent(JSON.parse(row.document));
      assert.equal(validated.ok, true, row.document);
      // 缺省要素确实补上了：租户、主体、角色、代数都非空。
      assert.equal(row.tenantId, 'default');
      assert.equal(row.actor === null || row.actor === '', false);
      assert.equal(row.autonomyLevel, 'A1');
    }
  });
});

test('replaying the same audit event writes one row and returns the same sequence', () => {
  withStore((store) => {
    const ports = createAutonomyAuditPorts(store);
    const first = recordAutonomyAudit(ports, auditEvent());
    const second = recordAutonomyAudit(ports, auditEvent());
    assert.equal(second, first);
    assert.equal(store.autonomyAuditList({ limit: 10 }).length, 1);
  });
});

test('the tenant filter narrows rows inside the SQL query, not in memory', () => {
  withStore((store) => {
    // evt-a 的 document 解不出事件：只有把条件下推到列上才可能命中它。
    store.autonomyAuditAppend(auditRecord('evt-a', { tenantId: 'tenant-a', document: '{}' }));
    store.autonomyAuditAppend(auditRecord('evt-b', { tenantId: 'tenant-b' }));
    assert.deepEqual(
      store.autonomyAuditList({ tenantId: 'tenant-a', limit: 10 }).map((row) => row.eventId),
      ['evt-a'],
    );
    assert.deepEqual(
      store.autonomyAuditList({ tenantId: 'tenant-b', limit: 10 }).map((row) => row.eventId),
      ['evt-b'],
    );
    assert.deepEqual(store.autonomyAuditList({ tenantId: 'tenant-c', limit: 10 }), []);
    // actor / action 同样是 SQL 层等值条件。
    assert.deepEqual(
      store.autonomyAuditList({ actor: 'runtime-agent-1', action: 'RELEASE', limit: 10 }).map((row) => row.eventId),
      ['evt-b', 'evt-a'],
    );
  });
});

test('releasing the stop stores the trimmed confirming second person and audits it', () => {
  withStore((store) => {
    const ports = createGlobalStopPorts(store);
    triggerStop(ports, { actor: 'ops-1', at: T0 });
    const released = releaseStop(ports, { actor: 'ops-1', at: at(60), confirmationBy: '  ops-2  ' });

    assert.equal(released.state.confirmationBy, 'ops-2');
    assert.equal(ports.get().confirmationBy, 'ops-2');
    assert.equal(ports.get().active, false);

    const rows = store.autonomyAuditList({ limit: 10 });
    assert.deepEqual(rows.map((row) => row.eventType).sort(), ['GLOBAL_STOP_RELEASED', 'GLOBAL_STOP_TRIGGERED']);
    const releasedRow = rows.find((row) => row.eventType === 'GLOBAL_STOP_RELEASED');
    assert.equal((JSON.parse(releasedRow?.document ?? '{}') as { confirmationBy?: string }).confirmationBy, 'ops-2');
    for (const row of rows) {
      assert.equal(validateAutonomyAuditEvent(JSON.parse(row.document)).ok, true, row.document);
    }
  });
});

test('a failing audit write rolls the stop state back', () => {
  withStore((store) => {
    const ports: GlobalStopPorts = {
      get: () => store.globalStopGet(),
      set: (record) => store.globalStopSet(record),
      transaction: (action) => store.transaction(action),
      audit: () => { throw new Error('audit down'); },
    };
    assert.throws(() => triggerStop(ports, { actor: 'ops-1', at: T0 }), /audit down/);
    assert.equal(store.globalStopGet().active, false);
  });
});

test('the three new codes map to 403, 500 and 503', () => {
  assert.equal(typedErrorCodeStatus('GLOBAL_STOP_RELEASE_UNCONFIRMED'), 403);
  assert.equal(typedErrorCodeStatus('DECISION_PACKAGE_DOCUMENT_INVALID'), 500);
  assert.equal(typedErrorCodeStatus('ISSUE_LEDGER_CORRUPT'), 503);
});
