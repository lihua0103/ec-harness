// Real PlatformControlService + private Linux PG only. Never emits a Windows
// qualification result and never mutates the official isolated test identity.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { requireLinuxDrillPg, ROOT } from './linux-drill-pg.mjs';

if (process.argv.length !== 2 || process.cwd() !== ROOT) throw new Error('FIXED_ENTRY_REQUIRED');
const lease = requireLinuxDrillPg();
if (lease.operation !== 'scenarios') throw new Error('LINUX_DRILL_SCENARIOS_REQUIRED');
const control = join(ROOT, 'packages/platform-control');
const load = createRequire(join(control, 'package.json'));
const { register } = await import(load.resolve('tsx/esm/api'));
register();
const { PlatformStore } = await import('../../packages/platform-control/src/store.ts');
const { PlatformControlService, runKnowledgeOf } = await import('../../packages/platform-control/src/service.ts');
const { createBuiltinScenarioRegistry } = await import('../../packages/platform-control/src/scenarios/scenario-registry.ts');
const { knowledgeServiceBinder } = await import('../../packages/platform-control/src/bootstrap.ts');
const { digest } = await import(load.resolve('@ec-clinical/platform-knowledge/schema'));
const runBindKey = (runId, key) => 'bind:run:' + digest({ runId, key });
const { KnowledgeService } = await import(load.resolve('@ec-clinical/platform-knowledge'));
const { runScenarioOf } = await import('../../packages/platform-control/src/scenarios/scenario-match.ts');
const { decodeBindCommand } = await import('../../packages/platform-control/src/run-command/bind-knowledge-handler.ts');
const { draft, withDescriptor } = await import('../../packages/platform-control/tests/helpers.ts');

const operator = { actorId: 'session:scenario-engineering', kind: 'operator' };
const supervisor = { actorId: 'service:scenario-engineering', kind: 'service' };
const path = join(ROOT, process.env.CLINICAL_DRILL_OUT, 'scenario-control');
assert.equal(requireLinuxDrillPg().runId, lease.runId);
const store = new PlatformStore(path, { baseUrl: lease.adminUrl });
const scenarios = createBuiltinScenarioRegistry();
const service = new PlatformControlService(path, null, undefined, { store, scenarios });
const version = '1.0.0';
const add = app => {
  service.registerApp(app, operator);
  service.setDefaultRelease(app.descriptor.appId, version, { expectedRevision: null }, operator);
};
const work = appId => service.createWork({
  projectId: 'SYN-001', appId, appVersion: version, title: 'synthetic',
}, operator).workId;
const get = run => service.getRun(run.runId, operator);
const fact = run => runScenarioOf(get(run));
const fail = run => service.fail(run.runId, get(run).snapshot.revision, 'MANUAL', supervisor);
const total = () => service.listRuns(undefined, 0, 100, operator).total;
const refuse = (operation, code) => {
  const count = total();
  assert.throws(operation, { code });
  assert.equal(total(), count);
};
const ambiguous = 'SCENARIO_CLARIFICATION_REQUIRED';
const shared = { inputArtifacts: ['listing_output'] };
const unique = { inputArtifacts: ['protocol_schedule_table'] };
const invalid = 'SCENARIO_INVALID';
const declared = { scenario: 'listing.rerun-batch' };
const key = { idempotencyKey: 'scenario-engineering-key' };
const cases = [];
function verify(name, operation) {
  operation();
  cases.push(name);
  console.log('PASS ' + name);
}

try {
  for (const id of ['ec.listing', 'ec.viz', 'listing']) add(draft(id));
  const misconfigured = withDescriptor(draft('ec.synthetic'), { defaultScenario: 'listing.produce' });
  assert.throws(() => add(misconfigured), { code: 'APP_SCENARIO_UNKNOWN' });
  const listing = work('ec.listing');
  const input = { scenario: 'listing.produce', goal: 'synthetic', inputArtifacts: ['protocol_schedule_table'] };
  verify('work-ambiguity-and-invalid-declarations-no-baseline', () => {
    refuse(() => service.createWorkRun(listing, input, operator, { ...shared, ...key }), ambiguous);
    for (const scenario of ['dvp.revise', 'missing']) {
      refuse(() => service.createWorkRun(listing, input, operator, { scenario, ...unique }), invalid);
    }
    assert.equal(service.inputBaselinesForWork(listing, 0, 10, operator).total, 0);
    const row = service.audit(0, 100, operator).items.find(item =>
      item.target === listing && item.action === 'RUN_SCENARIO_ADMISSION_INVALID' && item.details.reason === ambiguous);
    assert.ok(row);
    assert.ok(!('goal' in row.details));
  });
  verify('trusted-declaration-wins-and-key-remains-available', () => {
    const run = service.createWorkRun(listing, input, operator, { ...declared, ...shared, ...key });
    assert.equal(fact(run).id, declared.scenario);
    assert.equal(fact(run).match, 'declared');
    fail(run);
  });
  verify('body-cannot-authorize-and-cross-app-default-rejected', () => {
    const run = service.createWorkRun(listing, input, operator);
    assert.equal(fact(run).id, null);
    assert.equal(fact(run).annotation, 'SCENARIO_FALLBACK_APP_DEFAULT');
    fail(run);
    for (const inputArtifacts of ['listing_output', null, [43], { claim: 'listing_output' }]) {
      refuse(() => service.createWorkRun(listing, input, operator, { inputArtifacts }), 'RUN_INPUT_MANIFEST_INVALID');
    }
  });
  verify('direct-entry-freezes-confirmed-scene', () => {
    const direct = options => service.createRun('ec.listing', version, input, operator, options);
    refuse(() => direct(shared), ambiguous);
    refuse(() => direct({ scenario: 'dvp.produce' }), invalid);
    const run = direct({ ...declared, ...shared });
    assert.equal(fact(run).id, declared.scenario);
    assert.equal(fact(run).match, 'declared');
    fail(run);
  });
  verify('retry-rechecks-evidence-before-freeze-and-binding', () => {
    const run = service.createWorkRun(listing, input, operator, unique);
    assert.equal(fact(run).id, 'listing.produce');
    assert.equal(fact(run).match, 'matched');
    fail(run);
    refuse(() => service.retryRun(run.runId, operator, shared), ambiguous);
    refuse(() => service.retryRunWithModel(run.runId, operator, { scenario: 'dvp.produce' }), invalid);
    const retry = service.retryRun(run.runId, operator, { ...shared, ...declared });
    assert.equal(fact(retry).id, declared.scenario);
    assert.equal(fact(retry).match, 'declared');
    assert.equal(fact(run).match, 'matched');
    fail(retry);
  });
  verify('historical-match-becomes-ambiguous-after-registry-change', () => {
    const app = 'ec.history';
    const register = (id, source) => scenarios.register({
      ...scenarios.get(source), apps: [app], id, inputArtifacts: ['listing_output'],
    }, { purpose: 'evaluation' });
    register('history.prepare', 'listing.produce');
    add(draft(app));
    const target = work(app);
    const before = service.createWorkRun(target, {}, operator, shared);
    assert.equal(fact(before).match, 'matched');
    fail(before);
    register('history.rerun', 'listing.rerun-batch');
    refuse(() => service.retryRun(before.runId, operator), ambiguous);
    assert.equal(fact(before).id, 'history.prepare');
    const confirmed = service.retryRun(before.runId, operator, { scenario: 'history.rerun' });
    assert.equal(fact(confirmed).id, 'history.rerun');
    fail(confirmed);
  });
  verify('policy-label-is-not-a-clinical-scene-or-authorization', () => {
    const target = work('listing');
    const labels = [];
    service.setScenarioAdmissionPolicy(request => {
      labels.push(request.scenario);
      return request.scenario === 'listing.manual' ? { allowed: true } : { allowed: false, reason: 'MISSING' };
    });
    refuse(() => service.createWorkRun(target, input, operator, { scenario: 'listing.produce' }), invalid);
    refuse(() => service.createWorkRun(target, input, operator), 'RUN_SCENARIO_ADMISSION_DENIED');
    const run = service.createWorkRun(target, input, operator, { scenario: 'listing.manual' });
    assert.equal(fact(run).id, null);
    assert.deepEqual(labels, ['default', 'listing.manual']);
    service.setScenarioAdmissionPolicy(null);
    fail(run);
  });
  verify('knowledge-command-uses-only-applicable-confirmed-scene', () => {
    service.setKnowledgeScope({ mode: 'local' });
    service.setKnowledgeBindingPolicy('service');
    service.setServiceIdentity({ subjectService: 'control-plane', audience: 'knowledge-service',
      keyId: 'synthetic', delegation: { subject: 'operator-1', kind: 'operator' } });
    for (const id of ['kn-app', 'ec.dvp']) {
      const app = draft(id);
      app.descriptor.knowledgePluginId = 'kn-p';
      add(id === 'ec.dvp' ? withDescriptor(app, { defaultScenario: 'dvp.revise' }) : app);
    }
    const kn = work('kn-app');
    const dvp = work('ec.dvp');
    const request = run => decodeBindCommand(store.runCommandList(run.runId)[0]).request;
    refuse(() => service.createWorkRun(kn, {}, operator, { scenario: 'dvp.produce' }), invalid);
    const valid = service.createWorkRun(kn, {}, operator);
    assert.ok(!('scenario' in request(valid)));
    refuse(() => service.createWorkRun(dvp, {}, operator, { inputArtifacts: ['dvp_check_sheet'] }), ambiguous);
    const run = service.createWorkRun(dvp, {}, operator, { scenario: 'dvp.produce' });
    assert.equal(request(run).scenario, 'dvp.produce');
    assert.equal(request(run).idempotencyKey, runBindKey(run.runId, 'bind:work:' + dvp + ':dvp.produce'));
    fail(run);
    const admitted = [];
    service.setScenarioAdmissionPolicy(request => { admitted.push(request.scenario); return { allowed: true }; });
    const retry = service.retryRun(run.runId, operator);
    assert.deepEqual(admitted, ['dvp.produce']);
    assert.equal(request(retry).scenario, 'dvp.produce');
    assert.equal(request(retry).idempotencyKey, runBindKey(retry.runId, 'bind:retry:' + run.runId + ':dvp.produce'));
    assert.notEqual(request(retry).idempotencyKey, request(run).idempotencyKey);
    fail(retry);
    const changed = service.retryRun(run.runId, operator, { scenario: 'dvp.revise' });
    assert.equal(request(changed).scenario, 'dvp.revise');
    assert.equal(request(changed).idempotencyKey, runBindKey(changed.runId, 'bind:retry:' + run.runId + ':dvp.revise'));
    assert.notEqual(request(changed).idempotencyKey, request(retry).idempotencyKey);
    assert.equal(fact(changed).id, request(changed).scenario);
  });
  service.setScenarioAdmissionPolicy(null);
  verify('formation-rejects-wrong-work-and-freezes-authoritative-plan', () => {
    service.setFormationEnabled(true);
    const target = work('ec.dvp');
    assert.throws(() => service.startWorkFormation(target, { scenarioId: 'listing.produce' }, operator),
      { code: invalid });
    assert.equal(store.formationLatestByWork(target), undefined);
    assert.throws(() => service.startWorkFormation(target, {}, operator), { code: 'SCENARIO_PLAN_REVIEWER_MISSING' });
    const view = service.startWorkFormation(target, { scenarioId: 'dvp.produce' }, operator);
    const snapshot = store.formationLatestByWork(target);
    const first = view.steps.find(step => step.dependsOn.length === 0);
    const request = { formationId: snapshot.formation.formationId, workId: target,
      planId: view.planId, stepId: first.stepId, roleId: first.roleId, attempt: 1 };
    const step = props => service.createFormationStepRun({ ...request, ...props }, { initiator: operator, goal: 'synthetic' });
    refuse(() => step({ workId: listing }), 'FORMATION_STEP_RUN_REQUEST_INVALID');
    refuse(() => step({ planId: 'other-plan' }), 'FORMATION_STEP_RUN_REQUEST_INVALID');
    // Inject only the two inconsistent synthetic read results. The original PG
    // record, launch identity and the control service itself remain unchanged.
    const read = store.orchestrationPlanGet;
    try {
      for (const mismatch of [{ workId: listing }, { scenarioId: 'dvp.revise' }]) {
        store.orchestrationPlanGet = (...args) => ({ ...read.apply(store, args), ...mismatch });
        refuse(() => step({}), 'FORMATION_STEP_RUN_REQUEST_INVALID');
      }
    } finally {
      store.orchestrationPlanGet = read;
    }
    const runId = step({});
    assert.equal(fact({ runId }).id, 'dvp.produce');
    assert.equal(decodeBindCommand(store.runCommandList(runId)[0]).request.scenario, 'dvp.produce');
  });
  assert.equal(requireLinuxDrillPg().runId, lease.runId);
  const knowledge = new KnowledgeService(path + '-knowledge');
  try {
    service.setKnowledgeScope({ mode: 'enterprise', orgId: 'synthetic', region: 'test' });
    service.setKnowledgeBinder(knowledgeServiceBinder(knowledge));
    const principal = { ...operator, actorId: 'user:scenario', orgId: 'synthetic', region: 'test' };
    const target = work('ec.dvp');
    const byScenario = async scenario => {
      const run = service.createWorkRun(target, {}, principal, { scenario });
      await service.processRunCommands(supervisor);
      const bound = runKnowledgeOf(get(run));
      assert.ok(bound?.bindId);
      const ref = knowledge.getBinding(principal, { bindId: bound.bindId });
      assert.equal(ref.scope.scenario, scenario);
      assert.equal(ref.scope.scenario, fact(run).id);
      fail(run);
      return bound.bindId;
    };
    const first = await byScenario('dvp.produce');
    const again = await byScenario('dvp.produce');
    verify('authority-distinguishes-two-runs-for-the-same-scene', () => assert.notEqual(first, again));
    const second = await byScenario('dvp.revise');
    verify('authority-bindings-distinct-for-two-confirmed-scenes', () => assert.notEqual(first, second));
  } finally {
    knowledge.close();
  }
  assert.equal(requireLinuxDrillPg().runId, lease.runId);
  console.log(JSON.stringify({ engineeringOnly: true, officialApproval: false, scenarios: cases.length }));
} finally {
  service.close();
}
