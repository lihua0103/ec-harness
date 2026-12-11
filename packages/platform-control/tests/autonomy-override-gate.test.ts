// 决策门接入角色×场景档位上限覆盖（autonomy_overrides）：覆盖更严格时压档、覆盖更宽松时不放宽、
// 无覆盖时判定与未接线完全一致。纯函数层用内存假端口，服务层用临时库验证端口确实接上了覆盖来源。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runDecisionGate,
  type DecisionGatePorts,
  type DecisionGateRequest,
} from '../src/decision-gate.js';
import type { DecisionAuditRecord } from '../src/decision-store.js';
import type { DecisionPolicy } from '@ec-clinical/platform-runtime';
import type { PlatformStore } from '../src/store.js';
import { PlatformControlService } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { autonomyOverridePut } from '../src/autonomy/spot-check-store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'dev:override-op', kind: 'operator' };
const employee: Principal = { actorId: 'dev:override-employee', kind: 'operator', role: 'employee' };

/** 内存假端口：审计行收进数组；override 传入时装配覆盖来源，缺省不装配（等价未接线）。 */
const memoryPorts = (options: { policy?: DecisionPolicy; maxLevel?: string } = {}) => {
  const audits: DecisionAuditRecord[] = [];
  const ports: DecisionGatePorts = {
    policyFor: () => options.policy,
    appendAudit: (record: DecisionAuditRecord) => {
      audits.push(record);
      return audits.length;
    },
    ...(options.maxLevel !== undefined
      ? { autonomyOverrideOf: () => ({ maxLevel: options.maxLevel as string }) }
      : {}),
  };
  return { audits, ports };
};

const policyOf = (level: DecisionPolicy['entries'][number]['level']): DecisionPolicy => ({
  schema: 'dsh.decision-policy/1',
  version: 1,
  entries: [{ scenarioId: '*', roleId: '*', action: 'run.create', level, rationale: '测试规则' }],
});

const baseRequest = (overrides: Partial<DecisionGateRequest> = {}): DecisionGateRequest => ({
  action: 'run.create',
  appId: 'override-app',
  scenarioId: 'default',
  principal: employee,
  humanApproved: true,
  independentEvidence: true,
  now: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

test('a stricter override caps an A2 decision down to A1 and requires human approval', () => {
  const { audits, ports } = memoryPorts({ policy: policyOf('A2'), maxLevel: 'A1' });
  assert.throws(
    () => runDecisionGate(baseRequest({ humanApproved: false }), ports),
    (error: unknown) => error instanceof PlatformError && error.code === 'AUTONOMY_HUMAN_APPROVAL_REQUIRED',
  );
  assert.equal(audits.length, 1);
  assert.equal(audits[0].rejected, true);
  assert.equal(audits[0].autonomyLevel, 'A1', '审计档位是压档后的 A1');
});

test('a stricter override caps the allowed level without changing an already approved path', () => {
  const { audits, ports } = memoryPorts({ policy: policyOf('A2'), maxLevel: 'A1' });
  const outcome = runDecisionGate(baseRequest(), ports);
  assert.equal(outcome.level, 'A1');
  assert.equal(audits[0].rejected, false);
  assert.equal(audits[0].autonomyLevel, 'A1');
});

test('a looser override never raises the policy level', () => {
  const { audits, ports } = memoryPorts({ policy: policyOf('A1'), maxLevel: 'A3' });
  const outcome = runDecisionGate(baseRequest(), ports);
  assert.equal(outcome.level, 'A1', '更宽松的覆盖不放宽档位');
  assert.equal(audits[0].autonomyLevel, 'A1');
});

test('without any override record the level matches the unwired gate', () => {
  const unwired = memoryPorts({ policy: policyOf('A2') });
  const empty = memoryPorts({ policy: policyOf('A2') });
  const first = runDecisionGate(baseRequest(), unwired.ports);
  const second = runDecisionGate(baseRequest(), empty.ports);
  assert.equal(first.level, 'A2');
  assert.equal(second.level, 'A2');
  assert.equal(second.level, first.level);
  assert.equal(second.basis.join('|'), first.basis.join('|'));
});

test('service: the gate reads autonomy_overrides for the creating role and caps the audited level', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autonomy-override-gate-'));
  const path = join(dir, 'control.sqlite');
  const service = new PlatformControlService(path, null, undefined, { requireArtifacts: false });
  try {
    service.setScenarioAdmissionPolicy(() => ({ allowed: true }));
    service.putDecisionPolicy({
      scope: 'global',
      version: 1,
      document: JSON.stringify({
        schema: 'dsh.decision-policy/1',
        version: 1,
        entries: [{ scenarioId: '*', roleId: '*', action: 'run.create', level: 'A2', rationale: '测试规则' }],
      }),
    }, operator);
    service.registerApp(draft('override-app'), operator);
    service.setDefaultRelease('override-app', '1.0.0', { expectedRevision: null }, operator);
    const store = (service as unknown as { store: PlatformStore }).store;

    const before = service.createRun('override-app', '1.0.0', { goal: '无覆盖' }, employee);
    const beforeAudit = store.decisionAuditLatestForRun(before.runId, 'run.create');
    assert.ok(beforeAudit, '无覆盖时仍有 run.create 决策审计');
    assert.equal(beforeAudit.autonomyLevel, 'A2', '无覆盖记录时不压档');

    autonomyOverridePut(store.db, {
      roleId: 'employee',
      scenarioId: 'default',
      maxLevel: 'A1',
      sampleId: 'sample-override-1',
      reason: '测试降档',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const after = service.createRun('override-app', '1.0.0', { goal: '有覆盖' }, employee);
    const afterAudit = store.decisionAuditLatestForRun(after.runId, 'run.create');
    assert.ok(afterAudit, '有覆盖时仍有 run.create 决策审计');
    assert.equal(afterAudit.autonomyLevel, 'A1', '创建门查角色×场景覆盖并压到 A1');
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
