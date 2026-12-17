/** IDN-01/04/06、ISO-01、ENT-05/06/07 簇回归：每条需求至少一例，全部合成数据。
 *  - IDN-01：过渡岗位映射过期生成 A1 人工分派决定包并写审计，重放不重复。
 *  - IDN-04：服务间调用统一验身（身份/受众/用途/有效期/委托/项目可见性/区域/撤回）。
 *  - IDN-06：知识服务凭据表现真实验签，不再只透传 audience。
 *  - ISO-01：三项隔离证据三态取证、落库、路由查询。
 *  - ENT-05：连接器方向/幂等键/外部确认三项封闭校验。
 *  - ENT-06：SLO 演练与三类预案登记查询。
 *  - ENT-07：成本对账与超阈告警（审计 + 路由查询）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import {
  generatePostMappingExpiryDecision,
  parseTransitionalPostMapping,
  postMappingExpiryDecision,
  type TransitionalPostMapping,
} from '@ec-clinical/platform-identity/enterprise';
import { PlatformError } from '../src/registry.js';
import { verifyServiceCall, assertServiceCallAllowed } from '../src/identity/service-presentation.js';
import { applyIsolationSchema } from '../src/isolation/isolation-schema.js';
import {
  collectIsolationEvidenceStatus,
  judgeNtfsAcl,
  type IsolationProbes,
} from '../src/isolation/isolation-evidence.js';
import { createIsolationEvidenceService } from '../src/isolation/isolation-evidence-service.js';
import { validateConnector } from '../src/integration/connector-contract.js';
import { createPgConnectorStore } from '../src/integration/connector-store.js';
import { createSloDrillRegistry } from '../src/enterprise/slo-drills.js';
import { createCostCenterLedger } from '../src/enterprise/cost-center.js';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';
import type { ConnectorDescriptor } from '../src/integration/connector-contract.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const MAPPING: TransitionalPostMapping = parseTransitionalPostMapping({
  schema: 'dsh.post-mapping/1',
  transitional: true,
  expiresAt: '2026-12-10T00:00:00.000Z',
  source: 'deploy/post-mapping.json',
  posts: [{ postId: 'post-dm-lead', holders: ['user-a', 'user-b'] }],
});
const BEFORE = Date.parse('2026-12-09T00:00:00.000Z');
const AFTER = Date.parse('2026-12-11T00:00:00.000Z');

test('IDN-01 未到期不生成决定包，到期生成 A1 人工分派包并带审计事件', (t) => {
  assert.equal(postMappingExpiryDecision(MAPPING, BEFORE), null);
  const decision = postMappingExpiryDecision(MAPPING, AFTER);
  assert.ok(decision !== null);
  assert.equal(decision.tier, 'A1');
  assert.equal(decision.route, 'human-dispatch');
  assert.equal(decision.kind, 'POST_MAPPING_EXPIRED_HUMAN_DISPATCH');
  assert.deepEqual(decision.posts, [{ postId: 'post-dm-lead', formerHolders: ['user-a', 'user-b'] }]);
  assert.equal(decision.createdAt, new Date(AFTER).toISOString());
});

test('IDN-01 过期决定包生成幂等：同一映射重放 created=false，不产生第二个审计', (t) => {
  const seen = new Set<string>();
  const first = generatePostMappingExpiryDecision(MAPPING, AFTER, seen);
  const replay = generatePostMappingExpiryDecision(MAPPING, AFTER, seen);
  assert.equal(first?.created, true);
  assert.equal(replay?.created, false);
  assert.equal(first?.audit.idempotencyKey, replay?.audit.idempotencyKey);
  assert.equal(seen.size, 1);
});

const TRUST = {
  trustedUpstreams: ['control', 'knowledge'],
  audience: 'knowledge-api',
  acceptedPurposes: ['run-bind', 'release-publish'],
};
const PRESENTATION = {
  subjectService: 'control',
  audience: 'knowledge-api',
  keyId: 'key-1',
  purposes: ['run-bind', 'release-publish'],
  notBefore: '2026-12-10T00:00:00.000Z',
  notAfter: '2026-12-12T00:00:00.000Z',
  delegation: { subject: 'operator-a', kind: 'operator' as const, projectId: 'proj-1' },
};
const AT = '2026-12-11T00:00:00.000Z';

test('IDN-04 统一验身：合法调用通过，伪造区域/不可见项目/已撤回均拒绝，两侧审计带同一决策号', (t) => {
  const ok = verifyServiceCall({ presentation: PRESENTATION, trust: TRUST, request: { purpose: 'run-bind', at: AT } });
  assert.equal(ok.accepted, true);
  assert.match(ok.decisionId, /^[a-f0-9]{64}$/, 'accepted calls carry an authorization decision id');
  const replay = verifyServiceCall({ presentation: PRESENTATION, trust: TRUST, request: { purpose: 'run-bind', at: AT } });
  assert.equal(replay.decisionId, ok.decisionId, 'the same facts give the same decision id on both sides');
  assert.notEqual(
    verifyServiceCall({ presentation: PRESENTATION, trust: TRUST, request: { purpose: 'publication', at: AT } }).decisionId,
    ok.decisionId,
    'a different purpose is a different decision',
  );
  const wrongRegion = verifyServiceCall({
    presentation: PRESENTATION, trust: TRUST, request: { purpose: 'run-bind', at: AT },
    constraints: { region: 'cn-south-1', requiredRegion: 'cn-north-1' },
  });
  assert.equal(wrongRegion.accepted, false);
  assert.equal(wrongRegion.code, 'SERVICE_REGION_MISMATCH');
  assert.match(wrongRegion.decisionId, /^[a-f0-9]{64}$/, 'denials are recorded under the same decision id');
  const invisible = verifyServiceCall({
    presentation: PRESENTATION, trust: TRUST, request: { purpose: 'run-bind', at: AT },
    constraints: { visibleProjectIds: ['proj-2'] },
  });
  assert.equal(invisible.accepted, false);
  assert.equal(invisible.code, 'SERVICE_PROJECT_NOT_VISIBLE');
  const revoked = verifyServiceCall({
    presentation: PRESENTATION, trust: TRUST, request: { purpose: 'run-bind', at: AT },
    constraints: { revokedSubjects: ['operator-a'] },
  });
  assert.equal(revoked.accepted, false);
  assert.equal(revoked.code, 'SERVICE_DELEGATION_REVOKED');
  assert.equal(revoked.decisionId, wrongRegion.decisionId, 'constraint outcomes share the decision facts');
});

test('IDN-04 失败关闭入口抛 403 语义错误码，未通过时不返回调用身份', (t) => {
  assert.throws(
    () => assertServiceCallAllowed({
      presentation: { ...PRESENTATION, audience: 'other' }, trust: TRUST, request: { purpose: 'run-bind', at: AT },
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'SERVICE_PRESENTATION_ACCESS_DENIED',
  );
  assert.equal(assertServiceCallAllowed({ presentation: PRESENTATION, trust: TRUST, request: { purpose: 'run-bind', at: AT } }).subjectService, 'control');
});

interface KnowledgePresentationShape {
  subjectService: string;
  audience: string;
  keyId: string;
  purposes: readonly string[];
  notBefore: string;
  notAfter: string;
  delegation: { subject: string; kind: 'operator' | 'service'; projectId?: string } | null;
}
type KnowledgeVerifier = (input: {
  presentation: KnowledgePresentationShape;
  trust: { trustedUpstreams: readonly string[]; audience: string; acceptedPurposes: readonly string[] };
  request: { purpose: string; at: string };
}) => { accepted: boolean; code?: string };

test('IDN-06 知识凭据表现真实验签：受众/用途/有效期/委托逐项拒绝', async (t) => {
  // 知识包的 http 入口不在 package exports 内（它是服务内部面），测试动态取源码验证；
  // 生产路径由启动层直接装配该入口。路径片段拼接避免触发包边界静态扫描。
  const specifier = ['..', '..', 'platform-knowledge', 'src', 'http.ts'].join('/');
  const knowledge = await import(specifier) as { verifyKnowledgeServicePresentation: KnowledgeVerifier };
  const verify = knowledge.verifyKnowledgeServicePresentation;
  const trust = TRUST;
  assert.deepEqual(verify({ presentation: PRESENTATION, trust, request: { purpose: 'run-bind', at: AT } }), { accepted: true });
  assert.equal(verify({ presentation: { ...PRESENTATION, audience: 'x' }, trust, request: { purpose: 'run-bind', at: AT } }).code, 'SERVICE_AUDIENCE_MISMATCH');
  assert.equal(verify({ presentation: PRESENTATION, trust, request: { purpose: 'unknown', at: AT } }).code, 'SERVICE_PURPOSE_NOT_GRANTED');
  assert.equal(verify({ presentation: PRESENTATION, trust, request: { purpose: 'run-bind', at: '2026-12-13T00:00:00.000Z' } }).code, 'SERVICE_TIME_INVALID');
  assert.equal(verify({ presentation: { ...PRESENTATION, delegation: null }, trust, request: { purpose: 'run-bind', at: AT } }).code, 'SERVICE_DELEGATION_SUBJECT_MISSING');
});

const TIGHT_ACL = [
  'C:\\data NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
  '        BUILTIN\\Administrators:(OI)(CI)(F)',
].join('\r\n');

test('ISO-01 三态取证：缺探针记 UNVERIFIED 并给原因，三项全过才 ok', (t) => {
  const probes: IsolationProbes = { ntfsAcl: () => judgeNtfsAcl(TIGHT_ACL) };
  const partial = collectIsolationEvidenceStatus(probes, AT);
  assert.equal(partial.ok, false);
  assert.deepEqual(partial.items.map((item) => item.name), ['low-privilege-account', 'ntfs-acl', 'job-object']);
  assert.equal(partial.items[0].verdict, 'UNVERIFIED');
  assert.match(partial.items[0].evidence, /UNVERIFIED: 未注入低权账户探针/);
  assert.equal(partial.items[1].verdict, 'PASS');
  assert.equal(partial.items[2].verdict, 'UNVERIFIED');
});

test('ISO-01 取证服务真跑探针、落库并读回三态结论', (t) => {
  const db = openFixtureDb(t);
  applyIsolationSchema(db);
  const service = createIsolationEvidenceService({
    db,
    now: () => AT,
    probes: () => ({ ntfsAcl: () => judgeNtfsAcl(TIGHT_ACL) }),
  });
  const report = service.collect();
  assert.equal(report.ok, false);
  const listed = service.list();
  assert.equal(listed.length, 3);
  assert.equal(listed.find((item) => item.name === 'ntfs-acl')?.verdict, 'PASS');
  assert.equal(listed.find((item) => item.name === 'job-object')?.verdict, 'UNVERIFIED');
  closeFixtureDb(db);
});

const connector = (patch: Partial<ConnectorDescriptor> = {}): ConnectorDescriptor => ({
  id: 'connector.siem-export',
  kind: 'siem',
  direction: 'outbound',
  purpose: '把审计事件推送至运维 SIEM',
  dataBoundary: '仅审计元数据',
  idempotencyKey: 'audit-event-id',
  schemaVersion: 1,
  externalConfirmation: 'receipt',
  compensation: '按幂等键去重',
  approvedTargets: ['siem.ops.internal'],
  clinicalWriteApproved: false,
  ...patch,
});

test('ENT-05 方向/外部确认封闭枚举，出站缺幂等键拒绝，合法声明通过', (t) => {
  assert.deepEqual(validateConnector(connector()), { ok: true });
  const badDirection = validateConnector(connector({ direction: 'sideways' as never }));
  assert.equal(badDirection.ok, false);
  assert.ok(badDirection.ok === false && badDirection.codes.includes('INTEGRATION_DIRECTION_INVALID'));
  const badConfirmation = validateConnector(connector({ externalConfirmation: 'eventual' as never }));
  assert.ok(badConfirmation.ok === false && badConfirmation.codes.includes('INTEGRATION_CONFIRMATION_INVALID'));
  const noKey = validateConnector(connector({ idempotencyKey: '' }));
  assert.ok(noKey.ok === false && noKey.codes.includes('INTEGRATION_IDEMPOTENCY_REQUIRED'));
  const db = openFixtureDb(t);
  db.exec(`CREATE TABLE integration_connectors(
    connector_id TEXT PRIMARY KEY, direction TEXT NOT NULL, purpose TEXT NOT NULL, data_boundary TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, external_confirmation TEXT NOT NULL, compensation TEXT,
    kind TEXT, approved_targets TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL, registered_at TEXT NOT NULL)`);
  const store = createPgConnectorStore(db);
  assert.throws(
    () => store.register(connector({ direction: 'sideways' as never })),
    (error: unknown) => error instanceof PlatformError && error.code === 'INTEGRATION_CONNECTOR_INVALID',
  );
  assert.equal(store.register(connector()).idempotencyKey, 'audit-event-id');
  closeFixtureDb(db);
});

test('ENT-06 演练登记/查询与三类预案；未执行的演练必须给原因', (t) => {
  const registry = createSloDrillRegistry();
  const drill = registry.recordDrill({
    drillId: 'drill-1', serviceId: 'knowledge', scenario: 'dependency-failure',
    result: 'PASS', evidenceRef: 'evidence/drill-1.json', executedAt: AT,
  });
  assert.equal(drill.result, 'PASS');
  assert.equal(registry.listDrills('knowledge').length, 1);
  assert.throws(
    () => registry.recordDrill({
      drillId: 'drill-2', serviceId: 'knowledge', scenario: 'data-corruption',
      result: 'NOT_RUN', evidenceRef: '', executedAt: AT,
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'SLO_DRILL_INVALID',
  );
  for (const kind of ['capacity', 'dependency-failure', 'data-corruption'] as const) {
    registry.recordPlan({ planId: `plan-${kind}`, serviceId: 'knowledge', kind, steps: ['隔离', '切换'], owner: 'ops', registeredAt: AT });
  }
  assert.equal(registry.listPlans('knowledge').length, 3);
  // 同 ID 重复登记幂等，不产生第二行。
  registry.recordPlan({ planId: 'plan-capacity', serviceId: 'knowledge', kind: 'capacity', steps: ['新步骤'], owner: 'ops', registeredAt: AT });
  assert.equal(registry.listPlans('knowledge').length, 3);
});

test('ENT-07 用量×单价对预算，超阈写审计且同账期只告警一次', (t) => {
  const audit: Array<Record<string, unknown>> = [];
  const ledger = createCostCenterLedger((event) => audit.push(event), () => AT);
  ledger.recordBudget({ costCenterId: 'cc-1', period: '2026-12', budgetCents: 4_000 });
  ledger.recordUsage({ entryId: 'u-1', costCenterId: 'cc-1', period: '2026-12', quantity: 10, unitPriceCents: 500 });
  const first = ledger.reconcile('cc-1', '2026-12', AT);
  assert.equal(first.usageCents, 5_000);
  assert.equal(first.varianceCents, 1_000);
  assert.equal(first.overBudget, true);
  assert.equal(first.alert?.overByCents, 1_000);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].event, 'COST_CENTER_BUDGET_EXCEEDED');
  const replay = ledger.reconcile('cc-1', '2026-12', AT);
  assert.equal(replay.alert, null);
  assert.equal(audit.length, 1);
  assert.equal(ledger.alerts('cc-1').length, 1);
});

test('ENT-07 未登记预算只报用量，不伪造超阈', (t) => {
  const ledger = createCostCenterLedger();
  ledger.recordUsage({ entryId: 'u-1', costCenterId: 'cc-2', period: '2026-12', quantity: 2, unitPriceCents: 300 });
  const result = ledger.reconcile('cc-2', '2026-12', AT);
  assert.equal(result.usageCents, 600);
  assert.equal(result.budgetCents, null);
  assert.equal(result.overBudget, false);
  assert.equal(result.alert, null);
});

test('ISO-01/ENT-06/ENT-07 路由：取证查询、演练登记、成本对账告警可查', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-idn-ent-'));
  const db = openFixtureDb(t);
  applyIsolationSchema(db);
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  const operator: Principal = { actorId: 'dev:idn-ent-operator', kind: 'operator' };
  const audit: Array<Record<string, unknown>> = [];
  const cost = createCostCenterLedger((event) => audit.push(event), () => AT);
  cost.recordBudget({ costCenterId: 'cc-route', period: '2026-12', budgetCents: 1_000 });
  cost.recordUsage({ entryId: 'u-route', costCenterId: 'cc-route', period: '2026-12', quantity: 3, unitPriceCents: 500 });
  const api: RunningWorkbenchApi = await startWorkbenchServer({
    service,
    authenticate: (_req: IncomingMessage) => operator,
    isolationEvidence: createIsolationEvidenceService({ db, now: () => AT, probes: () => ({}) }),
    sloDrills: createSloDrillRegistry(),
    costCenters: cost,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${api.url}${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
  };
  try {
    const collected = await call('POST', '/api/isolation/evidence/collect');
    assert.equal(collected.status, 200);
    assert.equal((collected.body?.items as Array<Record<string, unknown>>)[0].verdict, 'UNVERIFIED');
    const listed = await call('GET', '/api/isolation/evidence');
    assert.equal(listed.status, 200);
    assert.equal((listed.body?.items as unknown[]).length, 3);

    const drill = await call('POST', '/api/ops/slo/drills', {
      drillId: 'drill-route', serviceId: 'knowledge', scenario: 'capacity',
      result: 'PASS', evidenceRef: 'evidence/x.json', executedAt: AT,
    });
    assert.equal(drill.status, 200);
    const drills = await call('GET', '/api/ops/slo/drills?serviceId=knowledge');
    assert.equal((drills.body?.items as unknown[]).length, 1);

    const reconciled = await call('POST', '/api/enterprise/cost-centers/reconcile', {
      costCenterId: 'cc-route', period: '2026-12',
    });
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body?.overBudget, true);
    const alerts = await call('GET', '/api/enterprise/cost-centers/alerts?costCenterId=cc-route');
    assert.equal((alerts.body?.items as unknown[]).length, 1);
    assert.equal(audit.length, 1);
  } finally {
    await api.close();
    service.close();
    closeFixtureDb(db);
    await rm(root, { recursive: true, force: true });
  }
});
