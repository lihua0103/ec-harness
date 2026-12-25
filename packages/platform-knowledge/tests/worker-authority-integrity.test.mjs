import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkerKnowledgeReader, apply } from '../src/cordis.ts';
import { KnowledgeService } from '../src/service.ts';
import { digest } from '../src/schema.ts';

const tenant = { orgId: 'synthetic-org', region: 'test' };
const pluginId = 'dm-dvp';
const runId = 'synthetic-job';
const context = { pluginId, ...tenant, projectId: 'synthetic-project', scenario: 'dvp.produce' };
const records = [{ knowledgeId: 'synthetic-method', revision: 1, contentDigest: digest('method') }];
const identity = { bindId: 'source-bound', bindDigest: digest('bound'), bindingEpoch: 3 };
const snapshotDigest = digest({ context, records });
const scope = { ...tenant, pluginId, projectIds: [context.projectId] };
const expiresAt = '2099-01-01T00:00:00.000Z';
function folder(t) {
  const home = mkdtempSync(join(tmpdir(), 'worker-authority-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { path: join(home, 'binding.json'), storePath: join(home, 'knowledge.sqlite') };
}

test('Worker reads compare the authoritative identity and snapshot, with no partial or legacy fallback in production', t => {
  const { path } = folder(t);
  const previous = process.env.NODE_ENV;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  process.env.NODE_ENV = 'production';
  let response = { ...identity, snapshotDigest };
  let reads = 0;
  const service = { readPinned() {
    reads++;
    return {
      bind: response, missingSlots: [], conflicts: [],
      items: [{ ...records[0], state: 'ACTIVE', scope: 'plugin', pluginId, method: 'synthetic' }],
    };
  } };
  const reader = projection => {
    writeFileSync(path, JSON.stringify({ runId, context, records, snapshotDigest, expiresAt, ...projection }));
    return createWorkerKnowledgeReader(path, service, [scope]);
  };
  for (const incomplete of [{}, { bindId: identity.bindId }, { ...identity, bindingEpoch: null }])
    assert.equal(reader(incomplete).read(pluginId, []), undefined);
  assert.equal(reads, 0);
  const worker = reader({ ...identity, bindingMode: 'service' });
  assert.equal(worker.read(pluginId, []).length, 1);
  assert.equal(worker.searchPinnedForRun(context, runId).items.length, 1);
  for (const changed of [{ bindId: 'other' }, { bindDigest: digest('other') }, { bindingEpoch: 4 }, { snapshotDigest: digest('other') }]) {
    response = { ...identity, snapshotDigest, ...changed };
    assert.equal(worker.read(pluginId, []), undefined);
    assert.throws(() => worker.searchPinnedForRun(context, runId), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  }
});

test('A delivered central snapshot is not evidence of a Run registration and a removed registration is effective on the next call', t => {
  const { path, storePath } = folder(t);
  const source = new KnowledgeService(storePath);
  const binding = source.bindKnowledge({ ...tenant, actorId: 'dispatcher' }, {
    pluginId, projectId: context.projectId, scenario: context.scenario, appId: pluginId,
    appVersion: '1', releaseDigest: digest('app'),
  });
  source.close();
  const projected = {
    context, bindId: binding.bindId, bindDigest: binding.bindDigest, bindingEpoch: binding.bindingEpoch,
    snapshotDigest: binding.snapshot.snapshotDigest, snapshot: binding.snapshot,
  };
  writeFileSync(path, JSON.stringify({ ...projected, snapshot: undefined, bindingMode: 'service', records: binding.snapshot.records,
    runId, expiresAt: binding.validUntil }));
  const provided = new Map();
  apply({
    get: key => provided.get(key), provide: (key, value) => provided.set(key, value),
    effect: fn => t.after(fn()), tools: { register() {} },
  }, { runBindingFile: path, storePath, scopes: [scope] });
  const service = provided.get('clinicalKnowledge');
  const read = () => service.readPinned(context, { runId, pluginId });
  assert.throws(read, /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/);
  let active = projected;
  provided.set('clinicalKnowledgeRunResolver', id => id === runId ? active : undefined);
  assert.equal(read().bind.bindId, binding.bindId);
  for (const patch of [{ bindDigest: digest('other') }, { bindingEpoch: 20 }, { bindId: 'other' },
    { snapshot: { ...binding.snapshot, records } }, { context: { ...context, scenario: 'dvp.revise' } }]) {
    active = { ...projected, ...patch };
    assert.throws(read, /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/);
  }
  active = undefined;
  assert.throws(read, /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/);
});

const facadeContext = { pluginId, ...tenant, projectId: context.projectId, scenario: context.scenario };
function facadeFixture(t, role) {
  const home = mkdtempSync(join(tmpdir(), 'facade-role-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'binding.json');
  const records = [];
  writeFileSync(path, JSON.stringify({
    runId: 'facade-run', context: facadeContext, records,
    snapshotDigest: digest({ context: facadeContext, records }), expiresAt,
    ...(role !== undefined ? { role } : {}),
  }));
  return { path, storePath: join(home, 'knowledge.sqlite') };
}
function applyFacade(t, { path, storePath }) {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  const provided = new Map();
  apply({
    get: key => provided.get(key), provide: (key, value) => provided.set(key, value),
    effect: fn => t.after(fn()), tools: { register() {} },
  }, { runBindingFile: path, storePath, scopes: [scope] });
  return provided.get('clinicalKnowledge');
}
const clinicalSignal = (eventId, roleId, roleVersion) => ({
  sourceEvent: {
    eventId, contributor: pluginId, projectionVersion: 'l01-case/1', kind: 'run.succeeded', runId: 'facade-run',
    semantics: {
      clinical: {
        roleId, scenario: context.scenario,
        ...(roleVersion !== undefined ? { roleVersion } : {}),
        artifactRef: digest(['artifact-ref', eventId]), artifactDigest: digest(['artifact-digest', eventId]),
        clinical: { kind: 'run.succeeded', runId: 'facade-run' },
      },
    },
  },
  hypothesisKey: 'PENDING_ANALYSIS',
});

test('插件面 learningCaseOpen 按绑定补齐租户/项目/岗位并拒绝不符请求', (t) => {
  const facade = applyFacade(t, facadeFixture(t, { roleId: 'clinical.dbd', roleVersion: 'v1' }));
  const { case: opened } = facade.learningCaseOpen({ pluginId }, clinicalSignal('learning-facade-1', 'clinical.stats'));
  const db = facade.store.getConnection();
  const row = db.query('SELECT org_id, region, project_id, role_id, role_version FROM learning_cases WHERE case_id=?', [opened.caseId])[0];
  assert.equal(row.org_id, tenant.orgId);
  assert.equal(row.region, tenant.region);
  assert.equal(row.project_id, context.projectId);
  assert.equal(row.role_id, 'clinical.dbd');
  assert.equal(row.role_version, 'v1');
  assert.throws(
    () => facade.learningCaseOpen({ pluginId, roleId: 'clinical.stats' }, clinicalSignal('learning-facade-2', 'clinical.dbd')),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  assert.throws(
    () => facade.learningCaseOpen({ pluginId, projectId: 'other-project' }, clinicalSignal('learning-facade-3', 'clinical.dbd')),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  assert.throws(
    () => facade.learningCaseOpen({ pluginId, orgId: 'other-org' }, clinicalSignal('learning-facade-4', 'clinical.dbd')),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  assert.throws(
    () => facade.learningCaseOpen({ pluginId, roleVersion: 'v2' }, clinicalSignal('learning-facade-5', 'clinical.dbd')),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
});

test('绑定岗位无 roleVersion 时去除输入与请求中的旧版本', (t) => {
  const facade = applyFacade(t, facadeFixture(t, { roleId: 'clinical.dbd' }));
  const { case: opened } = facade.learningCaseOpen(
    { pluginId, roleVersion: 'protocol-v7' },
    clinicalSignal('learning-facade-noversion', 'clinical.stats', 'protocol-v9'),
  );
  assert.equal('roleVersion' in opened.sourceEvent.semantics.clinical, false);
  const row = facade.store.getConnection().query(
    'SELECT role_id, role_version FROM learning_cases WHERE case_id=?', [opened.caseId],
  )[0];
  assert.equal(row.role_id, 'clinical.dbd');
  assert.equal(row.role_version, null);
});

test('插件面 captureSafeAbstract 转发绑定租户与岗位上下文', (t) => {
  const facade = applyFacade(t, facadeFixture(t, { roleId: 'clinical.dbd', roleVersion: 'v1' }));
  const seen = [];
  const original = KnowledgeService.prototype.captureSafeAbstract;
  KnowledgeService.prototype.captureSafeAbstract = function (ctx, input, proposedBy, expectedSourceRunId) {
    seen.push({ context: ctx, input, proposedBy, expectedSourceRunId });
    return { status: 'DELIVERED' };
  };
  t.after(() => { KnowledgeService.prototype.captureSafeAbstract = original; });
  const input = { schemaVersion: 1, sourceCaseId: 'case-1', idempotencyKey: 'key-1', abstraction: {} };
  const result = facade.captureSafeAbstract({ pluginId }, input, 'proposer', 'facade-run');
  assert.equal(result.status, 'DELIVERED');
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].context, {
    pluginId, ...tenant, projectId: context.projectId, scenario: context.scenario,
    roleId: 'clinical.dbd', roleVersion: 'v1',
  });
  assert.equal(seen[0].input, input);
  assert.equal(seen[0].proposedBy, 'proposer');
  assert.equal(seen[0].expectedSourceRunId, 'facade-run');
});

test('绑定文件不带 role 时插件面岗位行为保持原样', (t) => {
  const facade = applyFacade(t, facadeFixture(t, undefined));
  const { case: opened } = facade.learningCaseOpen({ pluginId }, clinicalSignal('learning-facade-plain', 'clinical.stats'));
  const row = facade.store.getConnection().query(
    'SELECT role_id, role_version FROM learning_cases WHERE case_id=?', [opened.caseId],
  )[0];
  assert.equal(row.role_id, 'clinical.stats');
  assert.equal(row.role_version, null);
});

test('读取器暴露绑定岗位并在 learningCaseOpen 补齐、拒绝不符角色', async (t) => {
  const { path } = folder(t);
  const readerContext = { pluginId, ...tenant, projectId: context.projectId };
  writeFileSync(path, JSON.stringify({
    runId, context: readerContext, records: [], snapshotDigest: digest({ context: readerContext, records: [] }),
    expiresAt, role: { roleId: 'clinical.dbd', roleVersion: 'v1' },
  }));
  const seen = [];
  const service = {
    readPinned() { throw new Error('not used'); },
    learningCaseOpen(ctx, input) {
      seen.push({ context: ctx, input });
      return { case: { caseId: 'case-role' }, duplicate: false };
    },
  };
  const reader = createWorkerKnowledgeReader(path, service, [scope]);
  assert.equal(reader.roleId, 'clinical.dbd');
  assert.equal(reader.roleVersion, 'v1');
  const input = clinicalSignal('learning-reader-1', 'clinical.stats');
  await reader.learningCaseOpen({ pluginId, projectId: context.projectId }, input);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].context.pluginId, pluginId);
  assert.equal(seen[0].context.orgId, tenant.orgId);
  assert.equal(seen[0].context.region, tenant.region);
  assert.equal(seen[0].context.roleId, 'clinical.dbd');
  assert.equal(seen[0].context.roleVersion, 'v1');
  assert.equal(seen[0].input.sourceEvent.semantics.clinical.roleId, 'clinical.dbd');
  assert.equal(seen[0].input.sourceEvent.semantics.clinical.roleVersion, 'v1');
  await assert.rejects(
    () => reader.learningCaseOpen(
      { pluginId, projectId: context.projectId, roleId: 'clinical.stats' },
      clinicalSignal('learning-reader-2', 'clinical.dbd'),
    ),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  await assert.rejects(
    () => reader.learningCaseOpen(
      { pluginId, projectId: context.projectId, roleVersion: 'v2' },
      clinicalSignal('learning-reader-3', 'clinical.dbd'),
    ),
    /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/,
  );
  const noVersion = folder(t);
  writeFileSync(noVersion.path, JSON.stringify({
    runId, context: readerContext, records: [], snapshotDigest: digest({ context: readerContext, records: [] }),
    expiresAt, role: { roleId: 'clinical.dbd' },
  }));
  const plainReader = createWorkerKnowledgeReader(noVersion.path, service, [scope]);
  await plainReader.learningCaseOpen(
    { pluginId, projectId: context.projectId },
    clinicalSignal('learning-reader-nv', 'clinical.stats', 'protocol-v9'),
  );
  assert.equal(seen.length, 2);
  assert.equal(seen[1].context.roleVersion, undefined);
  assert.equal(seen[1].input.sourceEvent.semantics.clinical.roleVersion, undefined);
});

test('读取器绑定不带 role 时无岗位且 learningCaseOpen 不改输入', async (t) => {
  const { path } = folder(t);
  const readerContext = { pluginId, ...tenant, projectId: context.projectId };
  writeFileSync(path, JSON.stringify({
    runId, context: readerContext, records: [], snapshotDigest: digest({ context: readerContext, records: [] }),
    expiresAt,
  }));
  const seen = [];
  const service = {
    readPinned() { throw new Error('not used'); },
    learningCaseOpen(ctx, input) {
      seen.push({ context: ctx, input });
      return { case: { caseId: 'case-plain' }, duplicate: false };
    },
  };
  const reader = createWorkerKnowledgeReader(path, service, [scope]);
  assert.equal(reader.roleId, undefined);
  assert.equal(reader.roleVersion, undefined);
  const input = clinicalSignal('learning-reader-plain', 'clinical.stats');
  await reader.learningCaseOpen({ pluginId, projectId: context.projectId }, input);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].context.roleId, undefined);
  assert.equal(seen[0].context.roleVersion, undefined);
  assert.deepEqual(seen[0].input, input);
});
