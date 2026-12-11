// M2-01：智能体注册合同。定义必须完整可验收；版本并存、显式激活、重复/冲突/停用行为可追踪。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseKnowledgeManifest,
  manifestDigest,
  KnowledgeAgentRegistry,
  KnowledgeService,
  createClinicalRoleSnapshot,
  extractClinicalRoleJudgments,
  parseClinicalRoleJudgments,
  parseClinicalRoleSnapshot,
  selectClinicalRoles,
} from '../lib/index.js';

const base = (overrides = {}) => ({
  schemaVersion: 2,
  pluginId: 'p',
  owner: 'P 维护者',
  source: 'src/knowledge-seeds.ts',
  taxonomy: { topics: ['t1', 't2'] },
  seeds: [{ knowledgeId: 'p.one', topics: ['t1'], claims: 1, validator: 'p-suite' }],
  validators: [{ id: 'p-suite', version: '1.0.0', covers: ['p.one'] }],
  capabilities: [{ tool: 'p_status', topics: ['t2'] }],
  noMethodKnowledge: [{ tool: 'p_ping', reason: '健康检查无方法语义' }],
  agent: {
    id: 'p.agent',
    version: '1.0.0',
    owner: 'P 维护者',
    topics: ['t1', 't2'],
    tools: [{ tool: 'p_status', topics: ['t2'] }],
    noMethodTools: [{ tool: 'p_ping', reason: '健康检查无方法语义' }],
  },
  feedback: { events: ['run.failed', 'qc.completed'], projectionVersion: '1' },
  goldenSet: { id: 'p.golden', version: '1', cases: [{ query: 't1 方法', expect: ['p.one'] }] },
  scope: { orgId: 'org-a', projects: ['proj-a'] },
  ...overrides,
});

test('clinical roles are strictly declared and remain compatible with historical manifests', () => {
  const role = {
    id: 'clinical.dm',
    version: '1.0.0',
    topics: ['review'],
    capabilities: ['clinical.review'],
    priority: 10,
    guidance: 'Review synthetic clinical specifications.',
  };
  const parsed = parseKnowledgeManifest(base({
    clinicalRoles: [role],
    clinicalRoleRequirements: [{ id: 'clinical.stats', version: '2.0.0' }],
  }));
  assert.deepEqual(parsed.clinicalRoles, [role]);
  assert.deepEqual(parsed.clinicalRoleRequirements, [{ id: 'clinical.stats', version: '2.0.0' }]);
  assert.equal(Object.isFrozen(parsed.clinicalRoles[0]), true);
  assert.equal(manifestDigest(parsed), manifestDigest(parseKnowledgeManifest(base({
    clinicalRoles: [role],
    clinicalRoleRequirements: [{ id: 'clinical.stats', version: '2.0.0' }],
  }))));
  assert.equal(parseKnowledgeManifest(base()).clinicalRoles, undefined);
  assert.throws(() => parseKnowledgeManifest(base({ clinicalRoles: [{ ...role, unknown: true }] })), /KNOWLEDGE_MANIFEST_UNKNOWN_FIELD/);
  assert.throws(() => parseKnowledgeManifest(base({ clinicalRoles: [role, role] })), /KNOWLEDGE_MANIFEST_CLINICAL_ROLE_DUPLICATE/);
});

test('role snapshot is stable across input order and resolves explicit multisource versions', () => {
  const provide = (pluginId, pluginVersion, agentVersion, priority, guidance) => parseKnowledgeManifest(base({
    pluginId,
    clinicalRoles: [{
      id: 'clinical.dm', version: '1.0.0', topics: ['review'],
      capabilities: ['clinical.review'], priority, guidance,
    }],
    agent: { ...base().agent, version: agentVersion },
  }));
  const manifests = [
    { manifest: provide('plugin-z', '1.0.0', '3.0.0', 5, 'From z.'), pluginVersion: '1.0.0' },
    { manifest: provide('plugin-a', '2.0.0', '4.0.0', 10, 'From a.'), pluginVersion: '2.0.0' },
  ];
  const snapshot = createClinicalRoleSnapshot(manifests);
  assert.equal(snapshot.version, '1');
  assert.deepEqual(snapshot.roles.map((candidate) => candidate.provider.pluginId), ['plugin-a', 'plugin-z']);
  assert.equal(snapshot.digest, createClinicalRoleSnapshot([...manifests].reverse()).digest);

  const selected = selectClinicalRoles(snapshot, {
    topics: ['review'], capabilities: ['clinical.review'],
    roles: [{ id: 'clinical.dm', version: '1.0.0' }],
  });
  assert.equal(selected.matches[0].id, 'clinical.dm');
  assert.equal(selected.matches[0].guidance, 'From a.');
  assert.deepEqual(selected.matches[0].provider, snapshot.roles[0].provider);
  assert.equal(selected.diagnostics.length, 0);
  assert.deepEqual(selectClinicalRoles(snapshot, { topics: ['unmapped'] }).diagnostics.map((item) => item.code), ['ROLE_NO_MATCH']);
});

test('role selection diagnoses unavailable explicit versions and unmet requirements', () => {
  const manifest = parseKnowledgeManifest(base({
    clinicalRoleRequirements: [{ id: 'clinical.stats', version: '2.0.0' }],
  }));
  const snapshot = createClinicalRoleSnapshot([{ manifest, pluginVersion: '1.0.0' }]);
  const selected = selectClinicalRoles(snapshot, {
    roles: [{ id: 'clinical.dm', version: '9.0.0' }],
  });
  assert.equal(selected.matches.length, 0);
  assert.ok(selected.diagnostics.some((item) => item.code === 'ROLE_VERSION_NOT_FOUND'));
  assert.ok(snapshot.requirements.some((item) => item.pluginId === 'p' && item.id === 'clinical.stats'));
});

test('clinical role snapshots are strictly parsed and digest-verified, never accepted on faith', () => {
  const role = {
    id: 'clinical.dm', version: '1.0.0', topics: ['review'], capabilities: ['clinical.review'],
    priority: 10, guidance: 'Synthetic guidance.',
    provider: { pluginId: 'p', pluginVersion: '1', agentVersion: '1', manifestDigest: 'a'.repeat(64) },
  };
  const genuine = createClinicalRoleSnapshot([{
    pluginVersion: '1',
    manifest: { pluginId: 'p', agent: { version: '1' }, clinicalRoles: [role] },
  }]);
  const parsed = parseClinicalRoleSnapshot(genuine);
  assert.equal(parsed.digest, genuine.digest);
  assert.deepEqual(parsed.requirements, []);
  // A hand-edited digest or body never survives: the content digest is recomputed here.
  assert.throws(() => parseClinicalRoleSnapshot({ ...genuine, digest: 'c'.repeat(64) }), /CLINICAL_ROLE_SNAPSHOT_DIGEST_MISMATCH/);
  assert.throws(() => parseClinicalRoleSnapshot({ ...genuine, extra: true }), /CLINICAL_ROLE_SNAPSHOT_UNKNOWN_FIELD/);
  // 快照版本 '2' 现已合法（分派给 v2 解析器），故不支持的版本以 '3' 为反例。
  assert.throws(() => parseClinicalRoleSnapshot({ ...genuine, version: '3' }), /CLINICAL_ROLE_SNAPSHOT_VERSION_INVALID/);
  assert.throws(() => parseClinicalRoleSnapshot({ ...genuine, roles: 'x' }), /CLINICAL_ROLE_SNAPSHOT_ROLES_INVALID/);
  assert.throws(() => parseClinicalRoleSnapshot({ ...genuine, requirements: 'x' }), /CLINICAL_ROLE_SNAPSHOT_REQUIREMENTS_INVALID/);
  assert.throws(
    () => parseClinicalRoleSnapshot({ ...genuine, roles: [{ ...role, provider: { ...role.provider, manifestDigest: 'nope' } }] }),
    /CLINICAL_ROLE_SNAPSHOT_ROLE_INVALID/,
  );
  assert.throws(
    () => parseClinicalRoleSnapshot({ ...genuine, requirements: [{ pluginId: 'p', id: 'r' }] }),
    /CLINICAL_ROLE_SNAPSHOT_REQUIREMENT_INVALID/,
  );
});

test('structured role judgment contract (target §6) is closed-validated and rejects silent trimming', () => {
  const claim = {
    claim: 'Synthetic check marks duplicates by declared key.',
    evidence: ['input:artifact:dvp-check', 'knowledge:rev:41'],
    conflicts: ['Spec wording vs sample column case.'],
    openQuestions: ['Confirm locale for numeric format.'],
    suggestedActions: ['Proceed with declared-key check.'],
  };
  const valid = parseClinicalRoleJudgments({
    protocol: 'clinical-role-judgment/1',
    roles: [{ id: 'clinical.dm', version: '1.0.0', verdict: 'endorse', claims: [claim] }],
  });
  assert.equal(valid.roles.length, 1);
  assert.deepEqual(valid.roles[0].claims[0].evidence, claim.evidence);
  assert.deepEqual(parseClinicalRoleJudgments({ protocol: 'clinical-role-judgment/1', roles: [] }).roles, []);
  // 畸形声明一律拒绝：未知字段 / 坏 verdict / 空 claim / 重复角色 / 超量。
  const base = { protocol: 'clinical-role-judgment/1', roles: [{ id: 'clinical.dm', version: '1.0.0', verdict: 'endorse', claims: [claim] }] };
  assert.throws(() => parseClinicalRoleJudgments({ ...base, extra: true }), /CLINICAL_ROLE_JUDGMENT_INVALID:extra/);
  assert.throws(() => parseClinicalRoleJudgments({ protocol: 'other/1', roles: [] }), /CLINICAL_ROLE_JUDGMENT_INVALID:protocol/);
  assert.throws(() => parseClinicalRoleJudgments({ protocol: 'clinical-role-judgment/1', roles: [{ id: 'r', version: '1', verdict: 'unsure', claims: [] }] }), /CLINICAL_ROLE_JUDGMENT_INVALID:verdict/);
  assert.throws(() => parseClinicalRoleJudgments({
    protocol: 'clinical-role-judgment/1',
    roles: [{ id: 'r', version: '1', verdict: 'endorse', claims: [{ claim: '', evidence: [], conflicts: [], openQuestions: [], suggestedActions: [] }] }],
  }), /CLINICAL_ROLE_JUDGMENT_INVALID:claim/);
  assert.throws(() => parseClinicalRoleJudgments({
    protocol: 'clinical-role-judgment/1',
    roles: [
      { id: 'r', version: '1', verdict: 'endorse', claims: [] },
      { id: 'r', version: '1', verdict: 'concern', claims: [] },
    ],
  }), /CLINICAL_ROLE_JUDGMENT_INVALID:duplicate role/);
  assert.throws(() => parseClinicalRoleJudgments({
    protocol: 'clinical-role-judgment/1',
    roles: [{ id: 'r', version: '1', verdict: 'endorse', claims: [{ ...claim, evidence: [42] }] }],
  }), /CLINICAL_ROLE_JUDGMENT_INVALID:evidence/);
});

test('fenced judgment blocks are extracted from the final reply; absent stays absent, broken blocks stay broken', () => {
  const block = '```json\n' + JSON.stringify({
    protocol: 'clinical-role-judgment/1',
    roles: [{ id: 'clinical.dm', version: '1.0.0', verdict: 'endorse', claims: [] }],
  }) + '\n```';
  const reply = `结论如下。\n\n${block}\n\n其余说明。`;
  const extracted = extractClinicalRoleJudgments(reply);
  assert.equal(extracted?.protocol, 'clinical-role-judgment/1');
  assert.equal(extracted.roles[0].id, 'clinical.dm');
  // 无块 → 如实缺省（不伪造、不失败）。
  assert.equal(extractClinicalRoleJudgments('没有结构化块的回复。'), undefined);
  assert.equal(extractClinicalRoleJudgments('```json\n{"unrelated": true}\n```'), undefined);
  // 有块但坏 JSON → 原样上交，收口封闭校验将拒绝（不静默裁剪）。
  const broken = extractClinicalRoleJudgments('```json\n{"protocol":"clinical-role-judgment/1", "roles": [');
  assert.equal(typeof broken, 'string');
  assert.throws(() => parseClinicalRoleJudgments(broken), /CLINICAL_ROLE_JUDGMENT_INVALID/);
});

test('the platform provides five shared roles and satisfies all installed business manifests', () => {
  const load = (root) => {
    const manifest = parseKnowledgeManifest(JSON.parse(readFileSync(new URL(`${root}/knowledge/manifest.json`, import.meta.url), 'utf8')));
    const { version: pluginVersion } = JSON.parse(readFileSync(new URL(`${root}/package.json`, import.meta.url), 'utf8'));
    return { manifest, pluginVersion };
  };
  const plugins = ['dm-dvp', 'dm-listing', 'dm-participants', 'dm-viz'];
  const snapshot = createClinicalRoleSnapshot([
    load('..'),
    ...plugins.map((plugin) => load(`../../../plugins/${plugin}`)),
  ]);
  assert.deepEqual(snapshot.roles.map((role) => role.id), [
    'clinical.dbd', 'clinical.dm', 'clinical.medical', 'clinical.pm', 'clinical.stats',
  ]);
  assert.ok(snapshot.roles.every((role) => role.provider.pluginId === 'ec-platform-knowledge'));
  assert.deepEqual(snapshot.requirements.filter((role) => role.id === 'clinical.dm').map((role) => role.pluginId), [
    'dm-dvp', 'dm-listing', 'ec-clinical-dm-participants', 'ec-clinical-dm-viz',
  ]);
  assert.deepEqual(selectClinicalRoles(snapshot, {}).diagnostics, []);
});

test('a complete agent manifest parses, freezes and digests deterministically', () => {
  const manifest = parseKnowledgeManifest(base());
  assert.equal(manifest.agent.id, 'p.agent');
  assert.equal(Object.isFrozen(manifest), true);
  assert.equal(manifestDigest(parseKnowledgeManifest(base())), manifestDigest(manifest));
});

test('incomplete or unknown manifest declarations are rejected, never silently completed', () => {
  assert.throws(() => parseKnowledgeManifest(base({ schemaVersion: 1 })), /KNOWLEDGE_MANIFEST_SCHEMA_UNSUPPORTED/);
  assert.throws(() => parseKnowledgeManifest(base({ unexpected: true })), /KNOWLEDGE_MANIFEST_UNKNOWN_FIELD/);
  assert.throws(
    () => parseKnowledgeManifest(base({ goldenSet: { id: 'g', version: '1', cases: [] } })),
    /KNOWLEDGE_MANIFEST_GOLDEN_INVALID/,
  );
  assert.throws(
    () => parseKnowledgeManifest(base({ validators: [{ id: 'other', version: '1', covers: ['p.one'] }] })),
    /KNOWLEDGE_MANIFEST_VALIDATOR_UNBOUND/,
  );
  assert.throws(
    () => parseKnowledgeManifest(base({ seeds: [], capabilities: [] })),
    /KNOWLEDGE_MANIFEST_EMPTY/,
  );
  assert.throws(
    () => parseKnowledgeManifest(base({ scope: {} })),
    /KNOWLEDGE_MANIFEST_SCOPE_INVALID/,
  );
});

test('registry keeps versions side by side, activates explicitly and rejects same-version conflicts', () => {
  const registry = new KnowledgeAgentRegistry();
  const first = registry.register(base());
  assert.equal(first.status, 'REGISTERED');
  assert.equal(registry.activeVersion('p'), '1.0.0');

  const second = registry.register(base({ agent: { ...base().agent, version: '2.0.0' } }));
  assert.equal(second.status, 'REGISTERED');
  // 新版本不会自动成为 Run 的默认解析目标。
  assert.equal(registry.resolve('p').agent.version, '1.0.0');
  registry.activate('p', '2.0.0');
  assert.equal(registry.resolve('p').agent.version, '2.0.0');
  assert.equal(registry.resolve('p', '1.0.0').agent.version, '1.0.0');

  const duplicate = registry.register(base());
  assert.equal(duplicate.status, 'EXISTING');
  assert.throws(
    () => registry.register(base({ owner: '另一个维护者' })),
    /KNOWLEDGE_AGENT_VERSION_CONFLICT/,
  );
  assert.throws(() => registry.activate('p', '9.9.9'), /KNOWLEDGE_AGENT_NOT_REGISTERED/);

  assert.equal(registry.unregister('p', '2.0.0'), 1);
  // 停用激活版本后不再残留默认解析目标。
  assert.equal(registry.resolve('p'), undefined);
  assert.equal(registry.resolve('p', '1.0.0').agent.version, '1.0.0');
  // 重装同一版本：重新注册而不是继承停用状态。
  const reinstalled = registry.register(base({ agent: { ...base().agent, version: '2.0.0' } }));
  assert.equal(reinstalled.status, 'REGISTERED');
  assert.equal(registry.resolve('p', '2.0.0').agent.version, '2.0.0');
  assert.equal(registry.list().length, 2);
  assert.ok(registry.history().some((event) => event.operation === 'UNREGISTERED'));
  assert.equal(registry.unregister('unknown'), 0);
});

test('a plugin bundle registration is discoverable and disposal only removes its own version', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-agent-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'));
  try {
    const dispose = service.registerAgentManifest(base());
    assert.equal(service.agents.list().length, 1);
    assert.equal(service.agents.list()[0].active, true);
    dispose();
    assert.equal(service.agents.list().length, 0);
    assert.equal(service.agents.resolve('p'), undefined);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});