import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoutingInput } from '@ec-clinical/platform-runtime';
import type { DecisionPackageRecord } from '../src/decision-package-store.js';
import type { AutonomyAuditRecord } from '../src/autonomy-audit-store.js';
import { PlatformStore } from '../src/store.js';
import {
  createAutonomyAuditPorts,
  createDecisionPackagePorts,
  createGlobalStopPorts,
  createReconcileAuditPorts,
} from '../src/autonomy/control-ports.js';
import { recordAutonomyAudit } from '../src/autonomy/audit-recorder.js';

const packageRecord = (packageId: string, patch: Partial<DecisionPackageRecord> = {}): DecisionPackageRecord => ({
  packageId,
  runId: 'run-1',
  workId: 'work-1',
  scenarioId: 'scenario.a',
  subject: 'runtime.upgrade',
  status: 'PENDING',
  level: 2,
  validUntil: '2026-01-02T00:00:00.000Z',
  document: '{"kind":"runtime.upgrade"}',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...patch,
});

const auditRecord = (eventId: string): AutonomyAuditRecord => ({
  eventId,
  traceId: 'trace-1',
  eventType: 'AUTONOMY_DECISION',
  tenantId: null,
  actor: 'clinical.dm',
  action: 'RUN_STARTED',
  autonomyLevel: 'confirm-first',
  outcome: 'allowed',
  at: '2026-01-01T00:00:00.000Z',
  document: '{"reason":"policy"}',
});

test('决定包：insert 后 get 能取回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-control-ports-dp-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const ports = createDecisionPackagePorts({
        store,
        routingOf: () => ({ directory: [], projectMembers: [], now: '2026-01-01T00:00:00.000Z' }) as RoutingInput,
      });
      const record = packageRecord('pkg-1');
      ports.insert(record);
      assert.deepEqual(ports.get('pkg-1'), record);
      assert.equal(ports.get('pkg-missing'), undefined);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('决定包：save 返回值与 store 一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-control-ports-dp-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const ports = createDecisionPackagePorts({
        store,
        routingOf: () => ({ directory: [], projectMembers: [], now: '2026-01-01T00:00:00.000Z' }) as RoutingInput,
      });
      ports.insert(packageRecord('pkg-1'));
      const updated = packageRecord('pkg-1', { status: 'DECIDED' });
      assert.equal(ports.save(updated), true);
      assert.equal(store.decisionPackageSave(packageRecord('pkg-nope')), false);
      assert.equal(ports.save(packageRecord('pkg-nope')), false);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('决定包：due 取得到期的包', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-control-ports-dp-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const ports = createDecisionPackagePorts({
        store,
        routingOf: () => ({ directory: [], projectMembers: [], now: '2026-01-01T00:00:00.000Z' }) as RoutingInput,
      });
      ports.insert(packageRecord('pkg-due', { validUntil: '2025-12-31T00:00:00.000Z' }));
      ports.insert(packageRecord('pkg-later', { validUntil: '2026-12-31T00:00:00.000Z' }));
      const due = ports.due('2026-01-01T00:00:00.000Z', 10);
      assert.deepEqual(due.map((r) => r.packageId), ['pkg-due']);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('决定包：routing 调的是注入的 routingOf', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-control-ports-dp-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      let called = 0;
      let lastContext: { scenarioId: string; runId: string | null; workId: string | null } | undefined;
      const expected: RoutingInput = { directory: [], projectMembers: ['u1'], now: 'now' } as RoutingInput;
      const ports = createDecisionPackagePorts({
        store,
        routingOf: (context) => {
          called += 1;
          lastContext = context;
          return expected;
        },
      });
      const result = ports.routing({ scenarioId: 'scn', runId: 'r1', workId: 'w1' });
      assert.equal(called, 1);
      assert.deepEqual(lastContext, { scenarioId: 'scn', runId: 'r1', workId: 'w1' });
      assert.equal(result, expected);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('全局停止：set 后 get 一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-control-ports-gs-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const ports = createGlobalStopPorts(store);
      const record = { active: true, epoch: 3, triggeredBy: 'u1', triggeredAt: '2026-01-01T00:00:00.000Z', releasedBy: null, releasedAt: null };
      ports.set(record);
      assert.deepEqual(ports.get(), record);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计：append 返回递增序号', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-control-ports-audit-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const ports = createAutonomyAuditPorts(store);
      const first = ports.append(auditRecord('evt-1'));
      const second = ports.append(auditRecord('evt-2'));
      assert.equal(first, 1);
      assert.equal(second, 2);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计：自主审计端口的 append 路径拒绝对账事件', () => {
  const store = new PlatformStore(':memory:');
  try {
    const ports = createAutonomyAuditPorts(store);
    for (const type of ['RUN_RECONCILED', 'RUN_RECONCILE_UNKNOWN'] as const) {
      assert.throws(
        () => recordAutonomyAudit(ports, { type, runId: 'run-1', launchId: 'launch-1' }),
        (error: unknown) => (error as { code?: string }).code === 'AUTONOMY_AUDIT_EVENT_INVALID',
        `type=${type}`,
      );
    }
    assert.equal(store.autonomyAuditList({ limit: 10 }).length, 0);
  } finally {
    store.close();
  }
});

test('对账审计：结清与转未知事件写到操作员对账同一落点', () => {
  const store = new PlatformStore(':memory:');
  try {
    const ports = createReconcileAuditPorts(store, 'operator.dm');
    ports.audit({
      type: 'RUN_RECONCILED',
      runId: 'run-1',
      launchId: 'launch-1',
      settle: 'FAILED',
      automatic: true,
      auditCode: 'RUN_EXPIRED_LAUNCH_RECONCILED',
      missing: [],
      redispatch: 'none',
      since: '2026-01-01T00:00:00.000Z',
    });
    ports.audit({
      type: 'RUN_RECONCILE_UNKNOWN',
      runId: 'run-2',
      launchId: 'launch-2',
      settle: 'UNKNOWN',
      automatic: false,
      missing: ['INPUTS_NOT_CONSUMED'],
      redispatch: 'none',
      since: '2026-01-01T00:00:00.000Z',
      refusal: 'SETTLE_REFUSED',
    });

    const rows = store.auditList(0, 10).items;
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => [row.actor, row.action, row.target]), [
      ['operator.dm', 'RUN_RECONCILE_UNKNOWN', 'run-2'],
      ['operator.dm', 'RUN_RECONCILED', 'run-1'],
    ]);
    assert.deepEqual(rows[1].details, {
      launchId: 'launch-1',
      settle: 'FAILED',
      automatic: true,
      auditCode: 'RUN_EXPIRED_LAUNCH_RECONCILED',
      missing: [],
      redispatch: 'none',
      since: '2026-01-01T00:00:00.000Z',
    });
    assert.deepEqual((rows[0].details as { refusal?: string }).refusal, 'SETTLE_REFUSED');
  } finally {
    store.close();
  }
});
