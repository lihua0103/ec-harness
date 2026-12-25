/** DEC1C3D3 普通显式决策 HTTP 分派（撤回半部真实桥）无库测试：registerHooks 把唯一底层
 *  pg-connection 换成纯内存桩，真 PgPlatformStore + 真受信重验 + 真生产桥 + 真路由，经
 *  createWorkbenchServer 的 request 监听器直接分派（不 listen 端口、不连 PG）。覆盖：撤回正例
 *  （原件+outbox+最小审计同事务、无知识仍可撤回、精确幂等重放不重复写）、record 缺独立知识源
 *  显式拒绝且零写、异人/模型主体拒绝、缺原件/未知路径 404、缺库或策略不挂载、审计失败整体回滚。
 *  夹具全部为合成标识，不含患者个人信息或真实业务数据。 */
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PlatformStorePort, RunRecord } from '../src/store.js';
import type { AuthorizationPrincipal, RunAuthorizerDeps } from '../src/identity/run-authorization.js';
import type { ExplicitDecisionPrincipal } from '../src/delivery/explicit-decision-routes.js';
import type { ExplicitDecisionScope, ServerExplicitDecisionAppendInput } from '../src/delivery/explicit-decision-store.js';
import type { Principal } from '../src/policy.js';

/** 加载生产模块前把 pg-connection 导入换成纯内存桩（仿 explicit-decision-production 测试范式）。 */
const MOCK_PG_CONNECTION_SOURCE = `
export let backendFactory = null;
export function __setMockBackendFactory(factory) { backendFactory = factory; }
export class PgConnection {
  constructor(connectionString, options) {
    if (typeof backendFactory !== 'function') throw new Error('DEC1C3D3 mock backend not configured');
    this.__backend = backendFactory(connectionString, options);
    this.transactionDepth = 0;
  }
  get migratedControlSchema() { return false; }
  prepare(sql) { return this.__backend.prepare(sql); }
  exec(sql) { if (typeof this.__backend.exec === 'function') this.__backend.exec(sql); }
  transaction(action) {
    this.transactionDepth += 1;
    try { return this.__backend.transaction(action); }
    finally { this.transactionDepth -= 1; }
  }
  close() {}
}
`;
const MOCK_PG_CONNECTION_URL = `data:text/javascript,${encodeURIComponent(MOCK_PG_CONNECTION_SOURCE)}`;
const registerHooks = (nodeModule as unknown as {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (specifier: string, context: unknown) => unknown,
    ) => unknown;
    load: (url: string, context: unknown, nextLoad: (url: string, context: unknown) => unknown) => unknown;
  }) => { deregister?: () => void };
}).registerHooks;
let mockHits = 0;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './pg-connection.js' || specifier.endsWith('/pg-connection.js')
      || specifier === './pg-connection.ts' || specifier.endsWith('/pg-connection.ts')) {
      mockHits += 1;
      return { url: MOCK_PG_CONNECTION_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MOCK_PG_CONNECTION_URL) {
      return { format: 'module', source: MOCK_PG_CONNECTION_SOURCE, shortCircuit: true };
    }
    if (/pg-connection-worker\.mjs$/.test(url)) {
      throw new Error(`DEC1C3D3 blocked real pg worker load: ${url}`);
    }
    return nextLoad(url, context);
  },
});
const { createWorkbenchServer } = await import('../src/http.js');
const { LocalOperatorPolicy } = await import('../src/policy.js');
const { PlatformControlService } = await import('../src/service.js');
const { createExplicitDecisionStore } = await import('../src/delivery/explicit-decision-store.js');
const { pgRunAuthorizationInsertBinding, PgPlatformStore } = await import('../src/pg/pg-platform-store.js');
const { bindPgRunAuthorizationWriter } = await import('../src/identity/run-authorization-store.js');
assert.equal(mockHits >= 1, true, 'pg-connection 桩解析必须已命中');
const NOW = '2026-01-15T00:00:00.000Z';
const EARLIER = '2020-01-01T00:00:00.000Z';
const SCOPE: ExplicitDecisionScope = {
  tenantId: 'org-a', projectId: 'proj-1', orgId: 'org-a', regionId: 'cn-north',
};
type Row = Record<string, unknown>;
/** 通用 SELECT：支持 col=? / col='lit' 的 AND 合取、FOR UPDATE 后缀、ORDER BY、LIMIT。 */
const selectRows = (rows: Row[], compact: string, params: unknown[]): Row[] => {
  const whereIndex = compact.indexOf(' WHERE ');
  let rest = whereIndex >= 0 ? compact.slice(whereIndex + 7) : '';
  rest = rest.replace(/ FOR UPDATE$/, '');
  const orderIndex = rest.indexOf(' ORDER BY ');
  if (orderIndex >= 0) rest = rest.slice(0, orderIndex);
  let limit: number | undefined;
  const limitMatch = / LIMIT (\d+)$/.exec(rest);
  if (limitMatch !== null) {
    limit = Number(limitMatch[1]);
    rest = rest.slice(0, limitMatch.index);
  }
  let paramIndex = 0;
  const predicates = rest === '' ? [] : rest.split(' AND ').map((part) => {
    const condition = part.trim();
    if (condition.endsWith('=?')) {
      const column = condition.slice(0, -2).trim();
      const value = params[paramIndex];
      paramIndex += 1;
      return (row: Row) => row[column] === value;
    }
    const literal = /^(\w+)='([^']*)'$/.exec(condition);
    if (literal !== null) {
      const column = literal[1] as string;
      const value = literal[2] as string;
      return (row: Row) => row[column] === value;
    }
    throw new Error(`unsupported where: ${condition}`);
  });
  const matched = rows.filter((row) => predicates.every((predicate) => predicate(row)));
  return limit === undefined ? matched : matched.slice(0, limit);
};
/** 可编程内存 backend：runs/works/队形/授权/决策与 outbox/审计 + 失败注入 + 事务快照回滚。 */
class MockBackend {
  runs = new Map<string, Row>();
  works = new Map<string, Row>();
  auths = new Map<string, Row>();
  revocations = new Map<string, Row>();
  formations = new Map<string, Row>();
  stepAttempts: Row[] = [];
  decisions: Row[] = [];
  outbox: Row[] = [];
  auditInserts: Array<{ sql: string; params: ReadonlyArray<unknown> }> = [];
  orgId: string | null = null;
  failAudit = false;
  rolledBack = 0;
  prepare(sql: string) {
    const compact = sql.replace(/\s+/g, ' ').trim();
    const self = this;
    return {
      get(...params: unknown[]): unknown { return self.getRow(compact, params); },
      all(...params: unknown[]): unknown { return self.allRows(compact, params); },
      run(...params: unknown[]): unknown { return self.runRow(compact, params); },
    };
  }
  exec(): void { /* schema/seed DDL：内存桩吞掉 */ }
  transaction<T>(action: () => T): T {
    const snapshot = {
      runs: new Map(this.runs), works: new Map(this.works), auths: new Map(this.auths),
      revocations: new Map(this.revocations),
      decisions: this.decisions.map((row) => ({ ...row })),
      outbox: this.outbox.map((row) => ({ ...row })),
      auditLen: this.auditInserts.length,
      orgId: this.orgId,
    };
    try {
      const result = action();
      return result;
    } catch (error) {
      this.rolledBack += 1;
      this.runs = snapshot.runs;
      this.works = snapshot.works;
      this.auths = snapshot.auths;
      this.revocations = snapshot.revocations;
      this.decisions = snapshot.decisions;
      this.outbox = snapshot.outbox;
      this.auditInserts.length = snapshot.auditLen;
      this.orgId = snapshot.orgId;
      throw error;
    }
  }

  private getRow(compact: string, params: unknown[]): unknown {
    if (compact.startsWith('INSERT INTO ') || compact.startsWith('UPDATE ')) return this.runRow(compact, params);
    if (compact.includes("current_setting('app.org_id'")) return { org_id: this.orgId };
    if (compact.includes("set_config('app.org_id'")) {
      this.orgId = String(params[0]);
      return { set_config: params[0] };
    }
    if (compact.includes('FROM runs WHERE')) {
      const row = this.runs.get(String(params[0]));
      return row === undefined ? undefined : { ...row };
    }
    if (compact.includes('FROM works WHERE')) {
      const row = this.works.get(String(params[0]));
      return row === undefined ? undefined : { ...row };
    }
    if (compact.includes('FROM formations WHERE')) {
      const row = this.formations.get(String(params[0]));
      return row === undefined ? undefined : { ...row };
    }
    if (compact.includes('FROM run_authorizations WHERE')) {
      const row = this.auths.get(String(params[0]));
      return row === undefined ? undefined : { ...row };
    }
    if (compact.includes('FROM run_authorization_revocations WHERE')) {
      return this.revocations.has(String(params[4])) ? { one: 1 } : undefined;
    }
    if (compact.includes('FROM explicit_decisions')) return selectRows(this.decisions, compact, params)[0];
    if (compact.includes('FROM explicit_decision_outbox')) return selectRows(this.outbox, compact, params)[0];
    return new Proxy({}, {
      get: (_target, prop) => (typeof prop === 'string' ? '{}' : undefined),
    }) as Row;
  }

  private allRows(compact: string, params: unknown[]): unknown[] {
    if (compact.includes('FROM formation_step_attempts')) {
      return this.stepAttempts
        .filter((row) => row.run_id === params[0])
        .map((row) => ({ formation_id: row.formation_id, step_id: row.step_id }));
    }
    if (compact.includes('FROM explicit_decisions')) {
      return selectRows(this.decisions, compact, params).map((row) => ({ ...row }));
    }
    if (compact.includes('FROM explicit_decision_outbox')) {
      return selectRows(this.outbox, compact, params).map((row) => ({ ...row }));
    }
    return [];
  }

  private runRow(compact: string, params: unknown[]): unknown {
    if (compact.startsWith('INSERT INTO runs(')) {
      if (this.runs.has(String(params[0]))) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      }
      this.runs.set(String(params[0]), {
        run_id: params[0], work_id: params[1], idempotency_key: params[2],
        state: params[9], revision: params[10], body: params[13],
      });
      return { changes: 1 };
    }
    if (compact.startsWith('INSERT INTO run_authorizations(')) {
      if (this.auths.has(String(params[0]))) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      }
      this.auths.set(String(params[0]), {
        run_id: params[0], actor_id: params[1], project_id: params[2], org_id: params[3], region_id: params[4],
        kind: params[5], role: params[6], role_version: params[7], evidence_ref: params[8], issued_at: params[9],
        source: params[10], valid_until: params[11], tenant_id: params[12], recorded_at: params[13], recorded_by: params[14],
      });
      return { changes: 1 };
    }
    if (compact.startsWith('INSERT INTO explicit_decisions(')) return this.insertDecision(compact, params);
    if (compact.startsWith('INSERT INTO explicit_decision_outbox(')) return this.insertOutbox(compact, params);
    if (compact.includes('audit')) {
      if (this.failAudit) throw new Error('simulated audit failure');
      this.auditInserts.push({ sql: compact, params });
      return { changes: 1 };
    }
    return { changes: 1 };
  }

  private insertDecision(compact: string, params: unknown[]): unknown {
    const match = /^INSERT INTO explicit_decisions\(([^)]+)\) VALUES\(/.exec(compact);
    if (match === null) throw new Error(`unsupported insert: ${compact}`);
    const columns = (match[1] as string).split(',').map((column) => column.trim());
    const row: Row = {};
    columns.forEach((column, index) => { row[column] = params[index]; });
    const sameDomain = (item: Row): boolean => item.tenant_id === row.tenant_id && item.project_id === row.project_id
      && item.org_id === row.org_id && item.region_id === row.region_id;
    const conflict = this.decisions.some((item) => item.evidence_id === row.evidence_id)
      || this.decisions.some((item) => sameDomain(item) && item.idempotency_key === row.idempotency_key)
      || (row.retracts_evidence_id !== null && row.retracts_evidence_id !== undefined
        && this.decisions.some((item) => sameDomain(item) && item.retracts_evidence_id === row.retracts_evidence_id));
    if (conflict) {
      if (compact.includes('ON CONFLICT DO NOTHING RETURNING')) return undefined;
      throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
    }
    this.decisions.push(row);
    const returning = / RETURNING (\w+)$/.exec(compact);
    if (returning === null) return { changes: 1 };
    return { [returning[1] as string]: row[returning[1] as string] };
  }

  private insertOutbox(compact: string, params: unknown[]): unknown {
    const match = /^INSERT INTO explicit_decision_outbox\(([^)]+)\) VALUES\(/.exec(compact);
    if (match === null) throw new Error(`unsupported insert: ${compact}`);
    const columns = (match[1] as string).split(',').map((column) => column.trim());
    const row: Row = {};
    columns.forEach((column, index) => { row[column] = params[index]; });
    const sameDomain = (item: Row): boolean => item.tenant_id === row.tenant_id && item.project_id === row.project_id
      && item.org_id === row.org_id && item.region_id === row.region_id;
    if (!this.decisions.some((item) => sameDomain(item) && item.evidence_id === row.evidence_id)) {
      throw Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' });
    }
    const conflict = this.outbox.some((item) => sameDomain(item) && item.outbox_event_id === row.outbox_event_id)
      || this.outbox.some((item) => sameDomain(item) && item.evidence_id === row.evidence_id && item.event_type === row.event_type)
      || this.outbox.some((item) => sameDomain(item) && item.idempotency_key === row.idempotency_key && item.event_type === row.event_type);
    if (conflict) {
      if (compact.includes('ON CONFLICT DO NOTHING RETURNING')) return undefined;
      throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
    }
    this.outbox.push(row);
    const returning = / RETURNING (\w+)$/.exec(compact);
    if (returning === null) return { changes: 1 };
    return { [returning[1] as string]: row[returning[1] as string] };
  }
}

const backend = new MockBackend();
const stubModule = (await import(MOCK_PG_CONNECTION_URL)) as unknown as {
  __setMockBackendFactory: (factory: () => MockBackend) => void;
};
stubModule.__setMockBackendFactory(() => backend);
const store = new PgPlatformStore('postgres://stub.invalid:5432/dec-http') as unknown as PlatformStorePort;
const connection = pgRunAuthorizationInsertBinding(store)!.connection;
const decisionStore = createExplicitDecisionStore(connection);

let currentRoleVersion: string | undefined = 'v2';
const deps: RunAuthorizerDeps = {
  now: () => NOW,
  grantOf: () => ({
    subjectId: 'op-1',
    orgId: 'org-a',
    region: 'cn-north',
    projectId: 'proj-1',
    clinicalRoles: ['admin'],
    source: 'directory://test/grant',
    capturedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
  }),
  roleVersionOf: (role: string) => (role === 'admin' ? currentRoleVersion : undefined),
};
const trusted = {
  tenantIdOf: (p: AuthorizationPrincipal) => (typeof p.orgId === 'string' ? p.orgId : ''),
  deps,
  projectIdOf: (run: RunRecord) => {
    const workId = (run as { workId?: unknown }).workId;
    if (typeof workId !== 'string' || workId === '') return '';
    const work = backend.works.get(workId);
    return work === undefined ? '' : String(work.project_id);
  },
} as unknown as Parameters<typeof bindPgRunAuthorizationWriter>[1];
assert.equal(bindPgRunAuthorizationWriter(store as unknown as object, trusted) !== undefined, true);

const resetBackend = (): void => {
  backend.runs.clear();
  backend.works.clear();
  backend.auths.clear();
  backend.revocations.clear();
  backend.formations.clear();
  backend.stepAttempts.length = 0;
  backend.decisions.length = 0;
  backend.outbox.length = 0;
  backend.auditInserts.length = 0;
  backend.orgId = null;
  backend.failAudit = false;
  backend.rolledBack = 0;
  currentRoleVersion = 'v2';
};

const serverAppend = (runId: string, idempotencyKey: string): ServerExplicitDecisionAppendInput => ({
  schemaVersion: 'decision-evidence/v1',
  idempotencyKey,
  runId,
  projectId: 'proj-1',
  scenarioId: 'scene-1',
  target: { objectType: 'artifact', businessObjectId: 'art-1', version: 'v1', revision: 1, sha256: 'a'.repeat(64) },
  knowledgeRef: { entryId: 'kn-1', revision: 1, contentDigest: 'b'.repeat(64), scope: 'project' },
  decision: 'ADOPTED',
  reasonCode: 'APPLICABLE',
  rationale: '依据当前项目知识采纳该制品',
  nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
  usageEvents: [{ kind: 'RETRIEVED', eventId: 'usage-1', runId }],
});

const seedOriginal = (
  tag: string,
  over: { withKnowledge?: boolean; observedAt?: string } = {},
): { runId: string; evidenceId: string } => {
  const runId = `run-${tag}`;
  const workId = `work-${tag}`;
  const formationId = `formation-${tag}`;
  const knowledge = over.withKnowledge === false
    ? undefined
    : { orgId: 'org-a', projectId: 'proj-1', region: 'cn-north', snapshotDigest: 'c'.repeat(64) };
  backend.runs.set(runId, {
    run_id: runId,
    work_id: workId,
    idempotency_key: null,
    state: 'pending',
    revision: 1,
    result_body: null,
    body: JSON.stringify({
      runId, workId, snapshot: { state: 'pending', revision: 1 },
      ...(knowledge !== undefined ? { knowledge } : {}),
    }),
  });
  backend.works.set(workId, {
    work_id: workId,
    project_id: 'proj-1',
    body: JSON.stringify({ workId, projectId: 'proj-1' }),
  });
  backend.formations.set(formationId, { work_id: workId });
  backend.stepAttempts.push({ run_id: runId, formation_id: formationId, step_id: 's-1' });
  backend.auths.set(runId, {
    run_id: runId, actor_id: 'op-1', project_id: 'proj-1', org_id: 'org-a', region_id: 'cn-north',
    kind: 'operator', role: 'admin', role_version: 'v2', evidence_ref: 'runauth:test', issued_at: NOW,
    source: 'directory://test/grant', valid_until: '2099-01-01T00:00:00.000Z', tenant_id: 'org-a',
    recorded_at: NOW, recorded_by: 'op-1',
  });
  const appended = connection.transaction(() => decisionStore.appendServerDecision(
    SCOPE,
    serverAppend(runId, `seed-${tag}`),
    { actorId: 'op-1', roleId: 'admin', now: over.observedAt ?? EARLIER },
  ));
  return { runId, evidenceId: appended.record.evidenceId };
};

const counts = (): { decisions: number; outbox: number; audit: number } => ({
  decisions: backend.decisions.length,
  outbox: backend.outbox.length,
  audit: backend.auditInserts.length,
});

const principalOf = (over: Partial<Principal> = {}): Principal => ({
  actorId: 'op-1', kind: 'operator', orgId: 'org-a', region: 'cn-north', role: 'admin', ...over,
} as Principal);
const modelPrincipal = { actorId: 'model-agent', kind: 'model' } as unknown as Principal;
const policy = new LocalOperatorPolicy({ allowedProjects: ['proj-1'] });
const serviceOf = (): unknown => Object.assign(Object.create(PlatformControlService.prototype), {
  policy,
  store,
}) as unknown;

/** 直接调用 server 的 request 监听器（不 listen 端口），返回解析后的 JSON。 */
const callHttp = async (
  service: unknown,
  authenticate: () => Principal,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any; text: string }> => {
  const server = createWorkbenchServer({ service: service as never, authenticate });
  const listeners = server.listeners('request') as Array<(req: IncomingMessage, res: ServerResponse) => unknown>;
  assert.equal(listeners.length, 1);
  const req = new PassThrough() as unknown as IncomingMessage & { headers: Record<string, string> };
  req.method = method;
  req.url = path;
  req.headers = { 'content-type': 'application/json' };
  let status = 0;
  let text = '';
  const res = {
    headersSent: false,
    statusCode: 0,
    setHeader() {},
    writeHead(code: number) {
      status = code;
      res.statusCode = code;
      res.headersSent = true;
      return res;
    },
    end(chunk?: unknown) { if (chunk !== undefined) text = String(chunk); return res; },
  } as unknown as ServerResponse & { statusCode: number; headersSent: boolean };
  (req as unknown as PassThrough).end(body === undefined ? undefined : JSON.stringify(body));
  await (listeners[0] as (r: IncomingMessage, s: ServerResponse) => Promise<void>)(req, res);
  let json: unknown = null;
  try { json = text === '' ? null : JSON.parse(text); } catch { /* 非 JSON 正文 */ }
  return { status, json, text };
};

const RETRACT = '/api/delivery/explicit-decisions';
const RECORD_BODY = (runId: string) => ({
  runId,
  target: { artifactId: 'art-1', revision: 1 },
  knowledgeRef: { entryId: 'kn-1', revision: 1 },
  decision: 'ADOPTED',
  reasonCode: 'APPLICABLE',
  rationale: '采用理由',
  nextRoundCheck: { plannedRoundId: 'round-1', criterionId: 'crit-1' },
  idempotencyKey: 'idem-record-http',
});

test('HTTP 撤回正例：真实分派经路由→生产桥→同事务原件+outbox+审计；无知识仍可撤回；幂等重放不重复写', async () => {
  resetBackend();
  const { evidenceId } = seedOriginal('ok', { withKnowledge: false });
  const before = counts();
  const res = await callHttp(serviceOf(), () => principalOf(), 'POST', `${RETRACT}/${evidenceId}/retract`, {
    idempotencyKey: 'idem-http-1',
    rationale: '原件角色版本已变更，撤回该决策',
  });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, { evidenceId: (res.json as { evidenceId: string }).evidenceId, state: 'RETRACTED' });
  const retractId = (res.json as { evidenceId: string }).evidenceId;
  const rows = backend.decisions.filter((row) => row.retracts_evidence_id === evidenceId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.state, 'RETRACTED');
  assert.equal(rows[0]?.actor_id, 'op-1');
  assert.equal(rows[0]?.role_id, 'admin');
  assert.equal(retractId, rows[0]?.evidence_id);
  const outboxRows = backend.outbox.filter((row) => row.event_type === 'explicit-decision.retracted.v1'
    && row.evidence_id === retractId);
  assert.equal(outboxRows.length, 1);
  assert.equal(outboxRows[0]?.state, 'PENDING');
  assert.deepEqual(counts(), { decisions: before.decisions + 1, outbox: before.outbox + 1, audit: before.audit + 1 });
  const audit = backend.auditInserts[backend.auditInserts.length - 1];
  assert.equal(JSON.stringify(audit?.params).includes('delivery.explicit-decision.retract'), true);
  assert.equal(JSON.stringify(audit?.params).includes(evidenceId), true);

  const mid = counts();
  const replay = await callHttp(serviceOf(), () => principalOf(), 'POST', `${RETRACT}/${evidenceId}/retract`, {
    idempotencyKey: 'idem-http-1',
    rationale: '原件角色版本已变更，撤回该决策',
  });
  assert.equal(replay.status, 200, replay.text);
  assert.equal((replay.json as { evidenceId: string }).evidenceId, retractId);
  assert.deepEqual(counts(), mid);
});

test('HTTP record 缺独立知识源：显式拒绝且零写，不伪造成功', async () => {
  resetBackend();
  const { runId } = seedOriginal('record', { withKnowledge: true });
  const before = counts();
  const res = await callHttp(serviceOf(), () => principalOf(), 'POST', RETRACT, RECORD_BODY(runId));
  assert.ok(res.status >= 400, res.text);
  assert.equal((res.json as { code?: string }).code, 'EXPLICIT_DECISION_NOT_ELIGIBLE');
  assert.equal((res.json as { detail?: string }).detail, 'record:independent-knowledge-source-unavailable');
  assert.deepEqual(counts(), before);
  assert.equal(backend.auditInserts.length, before.audit);
});

test('HTTP 负例：异人同岗、model 主体、缺原件均拒且零写；缺库/策略与未知路径落 404', async () => {
  resetBackend();
  const { evidenceId } = seedOriginal('neg', { withKnowledge: false });
  const before = counts();
  const otherActor = await callHttp(serviceOf(), () => principalOf({ actorId: 'op-2' }), 'POST',
    `${RETRACT}/${evidenceId}/retract`, { idempotencyKey: 'idem-other' });
  assert.equal(otherActor.status, 403, otherActor.text);
  const model = await callHttp(serviceOf(), () => modelPrincipal, 'POST',
    `${RETRACT}/${evidenceId}/retract`, { idempotencyKey: 'idem-model' });
  assert.equal(model.status, 403, model.text);
  const missing = await callHttp(serviceOf(), () => principalOf(), 'POST',
    `${RETRACT}/ev-missing/retract`, { idempotencyKey: 'idem-missing' });
  assert.ok(missing.status >= 400, missing.text);
  assert.deepEqual(counts(), before);

  const unmounted = await callHttp({}, () => principalOf(), 'POST', `${RETRACT}/${evidenceId}/retract`, {
    idempotencyKey: 'idem-unmounted',
  });
  assert.equal(unmounted.status, 404, unmounted.text);
  const unknown = await callHttp(serviceOf(), () => principalOf(), 'GET', RETRACT);
  assert.equal(unknown.status, 404, unknown.text);
});

test('HTTP 审计失败：整体回滚，原件/outbox/审计零残留且显式失败不吞错', async () => {
  resetBackend();
  const { evidenceId } = seedOriginal('auditfail', { withKnowledge: false });
  const before = counts();
  backend.failAudit = true;
  const res = await callHttp(serviceOf(), () => principalOf(), 'POST', `${RETRACT}/${evidenceId}/retract`, {
    idempotencyKey: 'idem-audit-fail',
  });
  assert.equal(res.status, 500, res.text);
  assert.deepEqual(counts(), before);
  assert.equal(backend.decisions.filter((row) => row.retracts_evidence_id === evidenceId).length, 0);
  assert.equal(backend.rolledBack >= 1, true);
});
