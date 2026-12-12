// WP-03 七个决策开关：配置解析（键封闭、缺省 off、声明项覆盖）与决策门执行
// （每个开关开/关各至少一例，断言行为差异）。开关清单与缺省值以
// evidence/wp-03/decision-switches.json 为准。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_DECISION_SWITCHES, validateConfig, type DecisionSwitches } from '../src/config.js';
import { PlatformError } from '../src/registry.js';
import {
  runDecisionGate,
  type DecisionGatePorts,
  type DecisionGateRequest,
} from '../src/decision-gate.js';
import type { DecisionAuditRecord } from '../src/decision-store.js';
import type { Principal } from '../src/policy.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'user:wp03', kind: 'operator' };

/** 内存假端口：审计行收进数组；策略恒未命中，按保守默认 A1 走。 */
const memoryPorts = () => {
  const audits: DecisionAuditRecord[] = [];
  const ports: DecisionGatePorts = {
    policyFor: () => undefined,
    appendAudit: (record: DecisionAuditRecord) => {
      audits.push(record);
      return audits.length;
    },
  };
  return { audits, ports };
};

const baseRequest = (overrides: Partial<DecisionGateRequest> = {}): DecisionGateRequest => ({
  action: 'run.create',
  appId: 'listing',
  scenarioId: 'default',
  principal: operator,
  humanApproved: true,
  independentEvidence: true,
  now: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

/** 只打开一个开关，其余保持缺省 off。 */
const only = (name: keyof DecisionSwitches): DecisionSwitches =>
  ({ ...DEFAULT_DECISION_SWITCHES, [name]: true });

const rejectedWith = (reason: string) => (error: unknown) =>
  error instanceof PlatformError
  && error.code === 'AUTONOMY_DECISION_REJECTED'
  && error.message.startsWith(reason);

test('config: 未声明 decisionSwitches 时保持缺省（不注入字段），声明时补全七个 off', () => {
  assert.equal(validateConfig({}).decisionSwitches, undefined);
  const config = validateConfig({ decisionSwitches: { 'run.multi-step-mode': true } });
  assert.deepEqual(config.decisionSwitches, { ...DEFAULT_DECISION_SWITCHES, 'run.multi-step-mode': true });
  for (const name of Object.keys(DEFAULT_DECISION_SWITCHES) as Array<keyof DecisionSwitches>) {
    if (name !== 'run.multi-step-mode') assert.equal(config.decisionSwitches?.[name], false, name);
  }
});

test('config: 未知开关键与非布尔值按 PLATFORM_CONFIG_INVALID 拒绝', () => {
  assert.throws(
    () => validateConfig({ decisionSwitches: { 'unknown.switch': true } }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'PLATFORM_CONFIG_INVALID'
      && error.message.includes('decisionSwitches.unknown.switch'),
  );
  assert.throws(
    () => validateConfig({ decisionSwitches: { 'run.multi-step-mode': 'on' } }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'PLATFORM_CONFIG_INVALID'
      && error.message.includes('decisionSwitches.run.multi-step-mode'),
  );
});

test('P-K knowledge.auto-adoption: 关闭时自动采纳拒绝，打开后需独立授权', () => {
  const off = memoryPorts();
  assert.throws(
    () => runDecisionGate(baseRequest({ switchFacts: { knowledgeAutoAdoption: true } }), off.ports),
    rejectedWith('KNOWLEDGE_AUTO_ADOPTION_DISABLED'),
  );
  assert.equal(off.audits[0]?.rejected, true);
  assert.equal(off.audits[0]?.autonomyLevel, 'A0');

  const onUnapproved = memoryPorts();
  assert.throws(
    () => runDecisionGate(baseRequest({
      switches: only('knowledge.auto-adoption'),
      humanApproved: false,
      switchFacts: { knowledgeAutoAdoption: true },
    }), onUnapproved.ports),
    rejectedWith('KNOWLEDGE_ADOPTION_AUTHORIZATION_REQUIRED'),
  );

  const onApproved = memoryPorts();
  const outcome = runDecisionGate(baseRequest({
    switches: only('knowledge.auto-adoption'),
    switchFacts: { knowledgeAutoAdoption: true },
  }), onApproved.ports);
  assert.equal(outcome.level, 'A1');
  assert.equal(onApproved.audits[0]?.rejected, false);
});

test('P-B knowledge.binding-service-mode: 关闭保留旧通道，打开要求服务绑定', () => {
  const off = memoryPorts();
  const legacy = runDecisionGate(baseRequest({ switchFacts: { knowledgeBindingViaService: false } }), off.ports);
  assert.equal(legacy.level, 'A1');

  const on = memoryPorts();
  assert.throws(
    () => runDecisionGate(baseRequest({
      switches: only('knowledge.binding-service-mode'),
      switchFacts: { knowledgeBindingViaService: false },
    }), on.ports),
    rejectedWith('KNOWLEDGE_BINDING_SERVICE_REQUIRED'),
  );
  const viaService = memoryPorts();
  const outcome = runDecisionGate(baseRequest({
    switches: only('knowledge.binding-service-mode'),
    switchFacts: { knowledgeBindingViaService: true },
  }), viaService.ports);
  assert.equal(outcome.level, 'A1');
});

test('P-O run.multi-step-mode: 关闭只准单步，打开允许多步', () => {
  const off = memoryPorts();
  assert.throws(
    () => runDecisionGate(baseRequest({ switchFacts: { stepCount: 2 } }), off.ports),
    rejectedWith('MULTI_STEP_MODE_DISABLED'),
  );
  const singleStep = memoryPorts();
  assert.equal(runDecisionGate(baseRequest({ switchFacts: { stepCount: 1 } }), singleStep.ports).level, 'A1');

  const on = memoryPorts();
  const outcome = runDecisionGate(baseRequest({
    switches: only('run.multi-step-mode'),
    switchFacts: { stepCount: 3 },
  }), on.ports);
  assert.equal(outcome.level, 'A1');
});

test('P-T tenant.region-keys: 关闭不校验，打开要求租户与区域', () => {
  const off = memoryPorts();
  assert.equal(runDecisionGate(baseRequest({ switchFacts: {} }), off.ports).level, 'A1');

  const onMissing = memoryPorts();
  assert.throws(
    () => runDecisionGate(baseRequest({ switches: only('tenant.region-keys') }), onMissing.ports),
    rejectedWith('TENANT_REGION_REQUIRED'),
  );
  const onTenant = memoryPorts();
  const outcome = runDecisionGate(baseRequest({
    switches: only('tenant.region-keys'),
    switchFacts: { tenant: { orgId: 'org-a', region: 'cn-east' } },
  }), onTenant.ports);
  assert.equal(outcome.level, 'A1');
});

test('P-X domain.namespace-dictionary: 关闭不校验，打开要求命名空间版本', () => {
  const off = memoryPorts();
  assert.equal(runDecisionGate(baseRequest({ switchFacts: {} }), off.ports).level, 'A1');

  const onMissing = memoryPorts();
  assert.throws(
    () => runDecisionGate(baseRequest({ switches: only('domain.namespace-dictionary') }), onMissing.ports),
    rejectedWith('DOMAIN_NAMESPACE_REQUIRED'),
  );
  const onNamespaced = memoryPorts();
  const outcome = runDecisionGate(baseRequest({
    switches: only('domain.namespace-dictionary'),
    switchFacts: { domainNamespace: 'clinical/1' },
  }), onNamespaced.ports);
  assert.equal(outcome.level, 'A1');
});

test('P-R release.stop-propagation: 关闭时普通更新放行，打开时停止意图立即拒绝新增访问', () => {
  const releaseRequest = (switches?: DecisionSwitches) => baseRequest({
    action: 'release.approve',
    ...(switches !== undefined ? { switches } : {}),
    switchFacts: { pendingStopIntent: true },
  });
  const off = memoryPorts();
  assert.equal(runDecisionGate(releaseRequest(), off.ports).level, 'A1');

  const on = memoryPorts();
  assert.throws(
    () => runDecisionGate(releaseRequest(only('release.stop-propagation')), on.ports),
    rejectedWith('STOP_PROPAGATION_ACTIVE'),
  );
  assert.equal(on.audits[0]?.rejected, true);
});

test('P-G plugin.shared-controlled-channel: 关闭拒绝 shared 请求，打开要求显式受众', () => {
  const off = memoryPorts();
  assert.throws(
    () => runDecisionGate(baseRequest({ switchFacts: { pluginAudience: ['aud:sponsor'] } }), off.ports),
    rejectedWith('PLUGIN_SHARED_CHANNEL_DISABLED'),
  );

  const onEmpty = memoryPorts();
  assert.throws(
    () => runDecisionGate(baseRequest({
      switches: only('plugin.shared-controlled-channel'),
      switchFacts: { pluginAudience: [] },
    }), onEmpty.ports),
    rejectedWith('PLUGIN_AUDIENCE_REQUIRED'),
  );
  const onAudience = memoryPorts();
  const outcome = runDecisionGate(baseRequest({
    switches: only('plugin.shared-controlled-channel'),
    switchFacts: { pluginAudience: ['aud:sponsor'] },
  }), onAudience.ports);
  assert.equal(outcome.level, 'A1');
});

test('service: setDecisionSwitches 装配后 run.create 命中开关按 A0 拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-wp03-switches-on-'));
  const service = new PlatformControlService(join(dir, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  try {
    service.registerApp(draft('switch-app'), operator);
    service.setDefaultRelease('switch-app', '1.0.0', { expectedRevision: null }, operator);
    service.setDecisionSwitches(only('tenant.region-keys'));
    assert.throws(
      () => service.createRun('switch-app', '1.0.0', { goal: '开关命中' }, operator),
      rejectedWith('TENANT_REGION_REQUIRED'),
    );
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service: 未装配开关时缺省 off 放行 run.create', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-wp03-switches-off-'));
  const service = new PlatformControlService(join(dir, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  try {
    service.registerApp(draft('switch-app'), operator);
    service.setDefaultRelease('switch-app', '1.0.0', { expectedRevision: null }, operator);
    const run = service.createRun('switch-app', '1.0.0', { goal: '缺省放行' }, operator);
    assert.ok(run.runId);
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
