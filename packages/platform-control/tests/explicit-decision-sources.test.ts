/** DEC1C3D1 只读生产域解析无库测试：假 PgConnection（仅 prepare.get/all，写即抛）驱动
 *  真实 createExplicitDecisionScopeSources 与真实 createExplicitDecisionRoutes 粗细鉴权：
 *  - runId 权威链四域一致、region 回查目录；evidenceId 全局唯一行自取四域；
 *  - 缺失/错配/歧义统一 undefined（不泄域存在性）；未知故障原样抛出不静默；
 *  - 路由 resolveScope 仅回 org/project；无权/未解析一律零写入。不连任何真实数据库。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExplicitDecisionScopeSources } from '../src/delivery/explicit-decision-sources.js';
import {
  createExplicitDecisionRoutes,
  type ExplicitDecisionRecordCommand,
  type ExplicitDecisionRetractCommand,
} from '../src/delivery/explicit-decision-routes.js';
import { AuthorizationError, type PlatformAction, type Principal } from '../src/policy.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

type Row = Record<string, unknown>;

const HEX64 = 'a'.repeat(64);

interface FakeDbSpec {
  runs: Map<string, Row>;
  works: Map<string, Row>;
  stepAttempts: Row[];
  formations: Map<string, Row>;
  tenants: Map<string, string | undefined>;
  decisions: Row[];
}

/** 无库假连接：runs/works 返回 JSON body 行；写路径 run() 一律抛错（本模块必须只读）。 */
const createFakeDb = (spec: FakeDbSpec): PgConnection => ({
  prepare: (sql: string) => {
    const table = /FROM\s+([a-z_]+)/i.exec(sql)?.[1] ?? '';
    return {
      get: (...params: unknown[]) => {
        const key = String(params[0]);
        if (table === 'runs') {
          const run = spec.runs.get(key);
          return run === undefined ? undefined : { body: JSON.stringify(run) };
        }
        if (table === 'works') {
          const work = spec.works.get(key);
          return work === undefined ? undefined : { body: JSON.stringify(work) };
        }
        if (table === 'formations') {
          const formation = spec.formations.get(key);
          return formation === undefined ? undefined : { ...formation };
        }
        if (table === 'tenant_directory') {
          const region = spec.tenants.get(key);
          return region === undefined ? undefined : { region };
        }
        return undefined;
      },
      all: (...params: unknown[]) => {
        const key = String(params[0]);
        if (table === 'formation_step_attempts') {
          return spec.stepAttempts
            .filter((row) => row.run_id === key)
            .map((row) => ({ formation_id: row.formation_id, step_id: row.step_id }));
        }
        if (table === 'explicit_decisions') {
          return spec.decisions.filter((row) => row.evidence_id === key).map((row) => ({ ...row }));
        }
        return [];
      },
      run: () => {
        throw new Error('explicit-decision-sources:write-forbidden');
      },
    };
  },
} as unknown as PgConnection);

const baseSpec = (): FakeDbSpec => ({
  runs: new Map([['run-1', {
    runId: 'run-1',
    workId: 'work-1',
    knowledge: { orgId: 't1', projectId: 'p1', region: 'r1', snapshotDigest: HEX64 },
  }]]),
  works: new Map([['work-1', { workId: 'work-1', projectId: 'p1' }]]),
  stepAttempts: [{ run_id: 'run-1', formation_id: 'f-1', step_id: 's-1' }],
  formations: new Map([['f-1', { work_id: 'work-1' }]]),
  tenants: new Map([['t1', 'r1']]),
  decisions: [
    { evidence_id: 'ev-1', tenant_id: 't1', project_id: 'p1', org_id: 't1', region_id: 'r1' },
    { evidence_id: 'ev-other', tenant_id: 't1', project_id: 'p1', org_id: 'other-org', region_id: 'r1' },
  ],
});

const principalOf = (actorId: string, kind = 'operator'): Principal =>
  ({ kind, actorId, orgId: 't1', region: 'r1', role: 'operator' }) as unknown as Principal;

/** 与真实 policy 同契约的同步 authorize：越权抛 AuthorizationError，通过返回 undefined。 */
const authorizeOf = (principal: Principal, _action: PlatformAction, resource?: { projectId?: string; orgId?: string }): void => {
  const actor = principal as { kind?: string; actorId?: string };
  if (actor.kind !== 'operator' || actor.actorId !== 'op-1') {
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'test:principal');
  }
  if (resource !== undefined) {
    const scopeMismatch = (resource.orgId !== undefined && resource.orgId !== 't1')
      || (resource.projectId !== undefined && resource.projectId !== 'p1');
    if (scopeMismatch) throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'test:scope');
  }
};

const recordBody = {
  runId: 'run-1',
  target: { artifactId: 'art-1', revision: 1 },
  knowledgeRef: { entryId: 'k-1', revision: 1 },
  decision: 'ADOPTED',
  reasonCode: 'APPLICABLE',
  rationale: 'ok',
  nextRoundCheck: { plannedRoundId: 'pr-1', criterionId: 'c-1' },
  idempotencyKey: 'idem-1',
};

test('runId 权威链解析四域，路由窄口仅回 org/project', () => {
  const sources = createExplicitDecisionScopeSources(createFakeDb(baseSpec()));
  assert.deepEqual(sources.resolveTrustedScope({ runId: 'run-1' }), {
    tenantId: 't1', projectId: 'p1', orgId: 't1', regionId: 'r1',
  });
  const routeScope = sources.resolveScope({ runId: 'run-1' });
  assert.deepEqual(routeScope, { orgId: 't1', projectId: 'p1' });
  assert.deepEqual(Object.keys(routeScope ?? {}).sort(), ['orgId', 'projectId']);
});

test('region 缺省回查 ACTIVE 租户目录', () => {
  const spec = baseSpec();
  const run = spec.runs.get('run-1') as Row;
  spec.runs.set('run-1', { ...run, knowledge: { orgId: 't1', projectId: 'p1', snapshotDigest: HEX64 } });
  const sources = createExplicitDecisionScopeSources(createFakeDb(spec));
  assert.deepEqual(sources.resolveTrustedScope({ runId: 'run-1' }), {
    tenantId: 't1', projectId: 'p1', orgId: 't1', regionId: 'r1',
  });
});

test('runId 链缺失/错配/歧义统一 undefined，不泄存在性', () => {
  const sources = createExplicitDecisionScopeSources(createFakeDb(baseSpec()));
  const run = baseSpec().runs.get('run-1') as Row;
  const cases: Array<[string, FakeDbSpec]> = [
    ['run-missing', baseSpec()],
    ['run-id-mismatch', (() => { const s = baseSpec(); s.runs.set('run-1', { ...run, runId: 'other' }); return s; })()],
    ['work-missing', (() => { const s = baseSpec(); s.works.clear(); return s; })()],
    ['project-mismatch', (() => {
      const s = baseSpec(); s.works.set('work-1', { workId: 'work-1', projectId: 'p2' }); return s;
    })()],
    ['digest-missing', (() => {
      const s = baseSpec(); s.runs.set('run-1', { ...run, knowledge: { orgId: 't1', projectId: 'p1' } }); return s;
    })()],
    ['bindings-empty', (() => { const s = baseSpec(); s.stepAttempts = []; return s; })()],
    ['bindings-ambiguous', (() => {
      const s = baseSpec();
      s.stepAttempts.push({ run_id: 'run-1', formation_id: 'f-2', step_id: 's-2' });
      return s;
    })()],
    ['formation-cross-work', (() => {
      const s = baseSpec(); s.formations.set('f-1', { work_id: 'work-9' }); return s;
    })()],
    ['region-unresolvable', (() => {
      const s = baseSpec();
      s.runs.set('run-1', { ...run, knowledge: { orgId: 't9', projectId: 'p1', snapshotDigest: HEX64 } });
      s.tenants.set('t9', undefined);
      return s;
    })()],
    ['sentinel-scoring', baseSpec()],
  ];
  for (const [name, spec] of cases) {
    const instance = createExplicitDecisionScopeSources(createFakeDb(spec));
    const query = name === 'run-missing' ? { runId: 'run-x' }
      : name === 'sentinel-scoring' ? { runId: 'scoring' }
      : { runId: 'run-1' };
    assert.equal(instance.resolveTrustedScope(query), undefined, name);
    assert.equal(instance.resolveScope(query), undefined, name);
  }
});

test('evidenceId 全局唯一行自取四域；缺行/域残缺返回 undefined', () => {
  const sources = createExplicitDecisionScopeSources(createFakeDb(baseSpec()));
  assert.deepEqual(sources.resolveTrustedScope({ evidenceId: 'ev-1' }), {
    tenantId: 't1', projectId: 'p1', orgId: 't1', regionId: 'r1',
  });
  assert.equal(sources.resolveTrustedScope({ evidenceId: 'ev-none' }), undefined);
  assert.equal(sources.resolveTrustedScope({ evidenceId: '   ' }), undefined);
  const broken = baseSpec();
  broken.decisions = [{ evidence_id: 'ev-1', tenant_id: 't1', project_id: 'p1', org_id: 't1', region_id: ' ' }];
  const brokenSources = createExplicitDecisionScopeSources(createFakeDb(broken));
  assert.equal(brokenSources.resolveTrustedScope({ evidenceId: 'ev-1' }), undefined);
});

test('runId 与 evidenceId 同时给出或均缺省一律拒绝', () => {
  const sources = createExplicitDecisionScopeSources(createFakeDb(baseSpec()));
  assert.equal(sources.resolveTrustedScope({ runId: 'run-1', evidenceId: 'ev-1' }), undefined);
  assert.equal(sources.resolveTrustedScope({}), undefined);
});

test('未知故障显式抛出，不静默、不降级；写路径禁用', () => {
  const brokenDb = {
    prepare: () => {
      throw new Error('conn-lost');
    },
  } as unknown as PgConnection;
  const sources = createExplicitDecisionScopeSources(brokenDb);
  assert.throws(() => sources.resolveScope({ runId: 'run-1' }), /conn-lost/);
  const db = createFakeDb(baseSpec()) as unknown as { prepare: (sql: string) => { run: () => unknown } };
  assert.throws(() => db.prepare('SELECT 1 FROM runs').run(), /write-forbidden/);
});

test('真实路由：粗细鉴权通过才进端口，scope 来自解析非请求', async () => {
  const sources = createExplicitDecisionScopeSources(createFakeDb(baseSpec()));
  const seen: { record: ExplicitDecisionRecordCommand[]; retract: ExplicitDecisionRetractCommand[] } = {
    record: [], retract: [],
  };
  const routes = createExplicitDecisionRoutes({
    authorize: authorizeOf,
    resolveScope: sources.resolveScope,
    record: async (command) => {
      seen.record.push(command);
      return { evidenceId: 'ev-new', state: 'ACTIVE' as const };
    },
    retract: async (command) => {
      seen.retract.push(command);
      return { evidenceId: command.retractsEvidenceId, state: 'RETRACTED' as const };
    },
  });
  const reply = await routes.handle(
    'POST', ['api', 'delivery', 'explicit-decisions'], new URLSearchParams(),
    async () => recordBody, principalOf('op-1'),
  );
  assert.equal(reply?.status, 201);
  assert.equal(seen.record.length, 1);
  assert.deepEqual(seen.record[0]?.scope, { orgId: 't1', projectId: 'p1' });
  assert.equal(seen.record[0]?.actorId, 'op-1');
  assert.equal(seen.record[0]?.body.runId, 'run-1');

  const retractReply = await routes.handle(
    'POST', ['api', 'delivery', 'explicit-decisions', 'ev-1', 'retract'], new URLSearchParams(),
    async () => ({ idempotencyKey: 'idem-r' }), principalOf('op-1'),
  );
  assert.equal(retractReply?.status, 200);
  assert.equal(seen.retract.length, 1);
  assert.deepEqual(seen.retract[0]?.scope, { orgId: 't1', projectId: 'p1' });
  assert.equal(seen.retract[0]?.retractsEvidenceId, 'ev-1');
});

test('真实路由：model 主体、粗鉴权拒、跨域细鉴权拒一律零写入', async () => {
  const sources = createExplicitDecisionScopeSources(createFakeDb(baseSpec()));
  let writes = 0;
  const routes = createExplicitDecisionRoutes({
    authorize: authorizeOf,
    resolveScope: sources.resolveScope,
    record: async () => {
      writes += 1;
      return { evidenceId: 'ev-new', state: 'ACTIVE' as const };
    },
    retract: async () => {
      writes += 1;
      return { evidenceId: 'x', state: 'RETRACTED' as const };
    },
  });
  const readBody = async () => recordBody;
  await assert.rejects(
    routes.handle('POST', ['api', 'delivery', 'explicit-decisions'], new URLSearchParams(), readBody, principalOf('m-1', 'model')),
    (error: unknown) => error instanceof AuthorizationError && /delivery\.explicit-decisions/.test(error.message),
  );
  await assert.rejects(
    routes.handle('POST', ['api', 'delivery', 'explicit-decisions'], new URLSearchParams(), readBody, principalOf('op-2')),
    (error: unknown) => error instanceof AuthorizationError && /test:principal/.test(error.message),
  );
  await assert.rejects(
    routes.handle('POST', ['api', 'delivery', 'explicit-decisions', 'ev-other', 'retract'], new URLSearchParams(),
      async () => ({ idempotencyKey: 'idem-r' }), principalOf('op-1')),
    (error: unknown) => error instanceof AuthorizationError && /test:scope/.test(error.message),
  );
  assert.equal(writes, 0);
});

test('真实路由：缺 orgId/region/role 授权前拒绝，零授权零读体零写入', async () => {
  const sources = createExplicitDecisionScopeSources(createFakeDb(baseSpec()));
  let authorizeCalls = 0;
  let readBodyCalls = 0;
  let writes = 0;
  const routes = createExplicitDecisionRoutes({
    authorize: (principal, action, resource) => {
      authorizeCalls += 1;
      authorizeOf(principal, action, resource);
    },
    resolveScope: sources.resolveScope,
    record: async () => {
      writes += 1;
      return { evidenceId: 'ev-new', state: 'ACTIVE' as const };
    },
    retract: async () => {
      writes += 1;
      return { evidenceId: 'x', state: 'RETRACTED' as const };
    },
  });
  const readBody = async () => {
    readBodyCalls += 1;
    return recordBody;
  };
  const fields = ['orgId', 'region', 'role'] as const;
  for (const field of fields) {
    const raw = {
      kind: 'operator', actorId: 'op-1', orgId: 't1', region: 'r1', role: 'operator',
    } as Record<string, unknown>;
    delete raw[field];
    const principal = raw as unknown as Principal;
    await assert.rejects(
      routes.handle('POST', ['api', 'delivery', 'explicit-decisions'], new URLSearchParams(), readBody, principal),
      AuthorizationError,
      field,
    );
    await assert.rejects(
      routes.handle('POST', ['api', 'delivery', 'explicit-decisions', 'ev-1', 'retract'], new URLSearchParams(),
        async () => ({ idempotencyKey: 'idem-r' }), principal),
      AuthorizationError,
      field,
    );
  }
  assert.equal(authorizeCalls, 0);
  assert.equal(readBodyCalls, 0);
  assert.equal(writes, 0);
});

test('真实路由：锚点未解析统一拒绝，撤回不依赖知识可用', async () => {
  const spec = baseSpec();
  spec.runs.clear();
  spec.works.clear();
  const sources = createExplicitDecisionScopeSources(createFakeDb(spec));
  let writes = 0;
  const routes = createExplicitDecisionRoutes({
    authorize: authorizeOf,
    resolveScope: sources.resolveScope,
    record: async () => {
      writes += 1;
      return { evidenceId: 'x', state: 'ACTIVE' as const };
    },
    retract: async () => {
      writes += 1;
      return { evidenceId: 'x', state: 'RETRACTED' as const };
    },
  });
  await assert.rejects(
    routes.handle('POST', ['api', 'delivery', 'explicit-decisions'], new URLSearchParams(),
      async () => recordBody, principalOf('op-1')),
    /anchor:unresolved/,
  );
  await assert.rejects(
    routes.handle('POST', ['api', 'delivery', 'explicit-decisions', 'ev-none', 'retract'], new URLSearchParams(),
      async () => ({ idempotencyKey: 'idem-r' }), principalOf('op-1')),
    /anchor:unresolved/,
  );
  assert.equal(writes, 0);
});
