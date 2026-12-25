/** DEC1C3D2B2A 生产事务桥（撤回半部）无库测试：registerHooks 把 pg-connection 换成纯内存桩，
 *  构造真实 PgPlatformStore + 真实受信重验（bindPgRunAuthorizationWriter）+ 真实 explicit-decision
 *  存储（appendServerDecision / retractServerDecision），只替换底层 SQL 连接。覆盖：正常同事务
 *  原件+outbox+审计、缺知识仍可撤回、精确幂等重放不重复写、异人同岗拒、错域拒、授权撤销/版本替换拒、
 *  审计失败整体回滚、伪对象与未装配 store fail-closed。夹具全部为合成标识，不含患者个人信息。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import type { PlatformStorePort, RunRecord } from '../src/store.js';
import type { AuthorizationPrincipal, RunAuthorizerDeps } from '../src/identity/run-authorization.js';
import type { ExplicitDecisionScope, ServerExplicitDecisionAppendInput } from '../src/delivery/explicit-decision-store.js';
import type { ExplicitDecisionPrincipal, ExplicitDecisionRetractCommand } from '../src/delivery/explicit-decision-routes.js';

const NOW = '2026-01-15T00:00:00.000Z';
const EARLIER = '2026-01-14T00:00:00.000Z';
const SCOPE: ExplicitDecisionScope = {
  tenantId: 'org-a', projectId: 'proj-1', orgId: 'org-a', regionId: 'cn-north',
};
type Row = Record<string, unknown>;

/** A 段桩：加载生产模块前把唯一底层连接导入换成纯内存桩（仿 run-authorization-context 测试范式）。 */
const MOCK_PG_CONNECTION_SOURCE = `
export let backendFactory = null;
export function __setMockBackendFactory(factory) { backendFactory = factory; }
export class PgConnection {
  constructor(connectionString, options) {
    if (typeof backendFactory !== 'function') throw new Error('D2B2A mock backend not configured');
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
const pgConnectionHook = registerHooks({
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
      throw new Error(`D2B2A blocked real pg worker load: ${url}`);
    }
    return nextLoad(url, context);
  },
});
const { createExplicitDecisionProductionBridge } = await import('../src/delivery/explicit-decision-production.js');
const { createExplicitDecisionStore } = await import('../src/delivery/explicit-decision-store.js');
const { pgRunAuthorizationInsertBinding, PgPlatformStore } = await import('../src/pg/pg-platform-store.js');
const { bindPgRunAuthorizationWriter } = await import('../src/identity/run-authorization-store.js');
const { RunAuthorizationError } = await import('../src/identity/run-authorization.js');
const { AuthorizationError } = await import('../src/policy.js');
assert.equal(mockHits >= 1, true, 'pg-connection 桩解析必须已命中');
if (typeof pgConnectionHook?.deregister !== 'function') {
  throw new Error('D2B2A registerHooks deregister unavailable');
}
pgConnectionHook.deregister();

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

/** 可编程内存 backend：runs/works/授权/撤回 + explicit_decisions/outbox + 审计 + 失败注入 + 嵌套事务快照回滚。 */
class MockBackend {
  runs = new Map<string, Row>();
  works = new Map<string, Row>();
  auths = new Map<string, Row>();
  revocations = new Map<string, Row>();
  decisions: Row[] = [];
  outbox: Row[] = [];
  auditInserts: Array<{ sql: string; params: ReadonlyArray<unknown> }> = [];
  orgId: string | null = null;
  failAudit = false;
  committed = 0;
  rolledBack = 0;
  depth = 0;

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
    this.depth += 1;
    try {
      const result = action();
      this.depth -= 1;
      this.committed += 1;
      return result;
    } catch (error) {
      this.depth -= 1;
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
    // 业务存储用 firstRow(...) 经 prepare().get() 执行 INSERT/UPDATE（见 explicit-decision-store 测试同口径）。
    if (compact.startsWith('INSERT INTO ') || compact.startsWith('UPDATE ')) return this.runRow(compact, params);
    if (compact.includes("current_setting('app.org_id'")) return { org_id: this.orgId };
    if (compact.includes("set_config('app.org_id'")) {
      this.orgId = String(params[0]);
      return { set_config: params[0] };
    }
    if (compact.includes('FROM runs WHERE')) {
      const row = this.runs.get(String(params[0]));
      if (row === undefined) return undefined;
      return compact.includes('SELECT * FROM runs') ? { ...row } : { one: 1 };
    }
    if (compact.includes('FROM works WHERE')) {
      const row = this.works.get(String(params[0]));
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
    if (compact.startsWith('INSERT INTO run_authorization_revocations(')) {
      if (this.revocations.has(String(params[1]))) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      }
      this.revocations.set(String(params[1]), {
        revocation_id: params[0], run_id: params[1], tenant_id: params[2], project_id: params[3],
        org_id: params[4], region_id: params[5], reason: params[6], revoked_by: params[7], revoked_at: params[8],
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
const store = new PgPlatformStore('postgres://stub.invalid:5432/d2b2a') as unknown as PlatformStorePort;

let currentRoleVersion: string | undefined = 'v2';
const deps: RunAuthorizerDeps = {
  now: () => NOW,
  grantOf: () => ({
    subjectId: 'op-1',
    orgId: 'org-a',
    region: 'cn-north',
    projectId: 'proj-1',
    clinicalRoles: ['crc-lead'],
    source: 'directory://test/grant',
    capturedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
  }),
  roleVersionOf: (role: string) => (role === 'crc-lead' ? currentRoleVersion : undefined),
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
const bridge = createExplicitDecisionProductionBridge(store) as {
  retract: (command: ExplicitDecisionRetractCommand) => Promise<{ evidenceId: string; state: string }>;
};
const connection = pgRunAuthorizationInsertBinding(store)!.connection;
const decisionStore = createExplicitDecisionStore(connection);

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

/** 种一个真实原件：真实 run + works + 授权原件 + appendServerDecision（真实服务端写入路径）。 */
const seedOriginal = (
  tag: string,
  over: { withKnowledge?: boolean; observedAt?: string } = {},
): { runId: string; evidenceId: string } => {
  const runId = `run-${tag}`;
  const workId = `work-${tag}`;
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
  backend.auths.set(runId, {
    run_id: runId, actor_id: 'op-1', project_id: 'proj-1', org_id: 'org-a', region_id: 'cn-north',
    kind: 'operator', role: 'crc-lead', role_version: 'v2', evidence_ref: 'runauth:test', issued_at: NOW,
    source: 'directory://test/grant', valid_until: '2099-01-01T00:00:00.000Z', tenant_id: 'org-a',
    recorded_at: NOW, recorded_by: 'op-1',
  });
  const appended = connection.transaction(() => decisionStore.appendServerDecision(
    SCOPE,
    serverAppend(runId, `seed-${tag}`),
    { actorId: 'op-1', roleId: 'crc-lead', now: over.observedAt ?? EARLIER },
  ));
  return { runId, evidenceId: appended.record.evidenceId };
};

const principalOf = (over: Partial<ExplicitDecisionPrincipal> = {}): ExplicitDecisionPrincipal => Object.freeze({
  kind: 'operator' as const,
  actorId: 'op-1',
  orgId: 'org-a',
  region: 'cn-north',
  role: 'crc-lead',
  ...over,
});

const retractCommand = (
  evidenceId: string,
  idempotencyKey: string,
  over: {
    actorId?: string;
    principal?: ExplicitDecisionPrincipal;
    scope?: { orgId: string; projectId: string };
  } = {},
): ExplicitDecisionRetractCommand => ({
  actorId: over.actorId ?? 'op-1',
  principal: over.principal ?? principalOf(),
  scope: over.scope ?? { orgId: 'org-a', projectId: 'proj-1' },
  retractsEvidenceId: evidenceId,
  body: { idempotencyKey, rationale: '原件角色版本已变更，撤回该决策' },
});

const counts = (): { decisions: number; outbox: number; audit: number } => ({
  decisions: backend.decisions.length,
  outbox: backend.outbox.length,
  audit: backend.auditInserts.length,
});

test('正常：同事务写撤回原件+outbox+最小审计，返回 RETRACTED', async () => {
  currentRoleVersion = 'v2';
  const { evidenceId } = seedOriginal('ok');
  const before = counts();
  const result = await bridge.retract(retractCommand(evidenceId, 'idem-retract-ok'));
  assert.equal(result.state, 'RETRACTED');
  const rows = backend.decisions.filter((row) => row.retracts_evidence_id === evidenceId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.state, 'RETRACTED');
  assert.equal(rows[0]?.actor_id, 'op-1');
  assert.equal(rows[0]?.role_id, 'crc-lead');
  assert.equal(result.evidenceId, rows[0]?.evidence_id);
  const outboxRows = backend.outbox.filter((row) => row.event_type === 'explicit-decision.retracted.v1'
    && row.evidence_id === result.evidenceId);
  assert.equal(outboxRows.length, 1);
  assert.equal(outboxRows[0]?.state, 'PENDING');
  assert.equal(backend.decisions.length, before.decisions + 1);
  assert.equal(backend.outbox.length, before.outbox + 1);
  assert.equal(backend.auditInserts.length, before.audit + 1);
  const audit = backend.auditInserts[backend.auditInserts.length - 1];
  assert.equal(JSON.stringify(audit?.params).includes('delivery.explicit-decision.retract'), true);
  assert.equal(JSON.stringify(audit?.params).includes(evidenceId), true);
});

test('缺知识：原 run 无知识快照与目录仍可撤回，不依赖当前知识', async () => {
  currentRoleVersion = 'v2';
  const { evidenceId } = seedOriginal('noknowledge', { withKnowledge: false });
  const result = await bridge.retract(retractCommand(evidenceId, 'idem-retract-nk'));
  assert.equal(result.state, 'RETRACTED');
  assert.equal(backend.decisions.filter((row) => row.retracts_evidence_id === evidenceId).length, 1);
});

test('重放：精确幂等重放同号同态，不重复写决策/outbox/成功审计', async () => {
  currentRoleVersion = 'v2';
  const { evidenceId } = seedOriginal('replay');
  const first = await bridge.retract(retractCommand(evidenceId, 'idem-retract-replay'));
  const mid = counts();
  const second = await bridge.retract(retractCommand(evidenceId, 'idem-retract-replay'));
  assert.equal(second.evidenceId, first.evidenceId);
  assert.equal(second.state, 'RETRACTED');
  assert.deepEqual(counts(), mid);
});

test('异人同岗：异人即使同角色同域也拒，零写；命令与主体分叉亦拒', async () => {
  currentRoleVersion = 'v2';
  const { evidenceId } = seedOriginal('other');
  const before = counts();
  await assert.rejects(
    bridge.retract(retractCommand(evidenceId, 'idem-retract-other', {
      actorId: 'op-2', principal: principalOf({ actorId: 'op-2' }),
    })),
    AuthorizationError,
  );
  await assert.rejects(
    bridge.retract(retractCommand(evidenceId, 'idem-retract-role', { principal: principalOf({ role: 'reviewer-1' }) })),
    AuthorizationError,
  );
  await assert.rejects(
    bridge.retract(retractCommand(evidenceId, 'idem-retract-split', { actorId: 'op-2' })),
    AuthorizationError,
  );
  assert.deepEqual(counts(), before);
});

test('错域：scope 或主体域与原件不符即拒，零写', async () => {
  currentRoleVersion = 'v2';
  const { evidenceId } = seedOriginal('domain');
  const before = counts();
  await assert.rejects(
    bridge.retract(retractCommand(evidenceId, 'idem-retract-dom1', { scope: { orgId: 'org-a', projectId: 'proj-other' } })),
    /作用域不符/,
  );
  await assert.rejects(
    bridge.retract(retractCommand(evidenceId, 'idem-retract-dom2', { scope: { orgId: 'org-b', projectId: 'proj-1' } })),
    /作用域不符/,
  );
  await assert.rejects(
    bridge.retract(retractCommand(evidenceId, 'idem-retract-dom3', { principal: principalOf({ region: 'cn-south' }) })),
    /作用域不符/,
  );
  assert.deepEqual(counts(), before);
});

test('撤销：run 授权被撤回或受信角色版本替换即拒，零写', async () => {
  currentRoleVersion = 'v2';
  const { runId, evidenceId } = seedOriginal('revoked');
  backend.revocations.set(runId, {
    revocation_id: 'rev-1', run_id: runId, tenant_id: 'org-a', project_id: 'proj-1', org_id: 'org-a',
    region_id: 'cn-north', reason: null, revoked_by: 'op-1', revoked_at: NOW,
  });
  const before = counts();
  await assert.rejects(bridge.retract(retractCommand(evidenceId, 'idem-retract-rev')), (error: unknown) => {
    assert.ok(error instanceof RunAuthorizationError);
    assert.equal(error.code, 'NO_QUALIFICATION');
    return true;
  });
  assert.deepEqual(counts(), before);
  backend.revocations.delete(runId);
  currentRoleVersion = 'v3';
  await assert.rejects(bridge.retract(retractCommand(evidenceId, 'idem-retract-ver')), (error: unknown) => {
    assert.ok(error instanceof RunAuthorizationError);
    assert.equal((error as { denial?: string }).denial, 'version-conflict');
    return true;
  });
  assert.deepEqual(counts(), before);
  currentRoleVersion = 'v2';
});

test('审计失败：整体回滚，撤回原件/outbox/审计都不留', async () => {
  currentRoleVersion = 'v2';
  const { evidenceId } = seedOriginal('auditfail');
  const before = counts();
  backend.failAudit = true;
  try {
    await assert.rejects(bridge.retract(retractCommand(evidenceId, 'idem-retract-af')), /simulated audit failure/);
  } finally {
    backend.failAudit = false;
  }
  assert.deepEqual(counts(), before);
  assert.equal(backend.decisions.filter((row) => row.retracts_evidence_id === evidenceId).length, 0);
});

test('时钟：撤回时刻只取服务端当前时点，早于原件时点即拒', async () => {
  currentRoleVersion = 'v2';
  const { evidenceId } = seedOriginal('clock', { observedAt: '2099-01-01T00:00:00.000Z' });
  const before = counts();
  await assert.rejects(bridge.retract(retractCommand(evidenceId, 'idem-retract-clock')), /observedAt\.before/);
  assert.deepEqual(counts(), before);
});

test('构造绑定：伪对象与未装配受信重验的 store 均显式拒绝', async () => {
  assert.throws(
    () => createExplicitDecisionProductionBridge({}),
    /requires a real PgPlatformStore instance bound at construction/,
  );
  assert.throws(
    () => createExplicitDecisionProductionBridge(null),
    /requires a real PgPlatformStore instance bound at construction/,
  );
  currentRoleVersion = 'v2';
  const bare = new PgPlatformStore('postgres://stub.invalid:5432/d2b2a-bare') as unknown as PlatformStorePort;
  const bareBridge = createExplicitDecisionProductionBridge(bare) as {
    retract: (command: ExplicitDecisionRetractCommand) => Promise<unknown>;
  };
  const { evidenceId } = seedOriginal('unbound');
  const before = counts();
  await assert.rejects(
    bareBridge.retract(retractCommand(evidenceId, 'idem-retract-unbound')),
    /trusted RA1 readers bound once at initialization/,
  );
  assert.deepEqual(counts(), before);
});
