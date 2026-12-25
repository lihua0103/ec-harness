/** W5E 生产组合根综合联测夹具：只模拟 PgConnection 底层（独立内存 SQL 适配），
 *  真实 PgPlatformStore.runInsert/runGet、run-artifacts runUpdate（写 run_events）、
 *  platform-runtime transition 状态机、真实 cluster-bootstrap 算法与 LocalOperatorPolicy.authorize；
 *  经真实生产装配、运行时注册与公开鉴权路由完成先写后读；不 mock 五口、不绕过装配。 */
import * as nodeModule from 'node:module';
import type { PlatformAction, PlatformRole, Principal, ResourceScope } from '../src/policy.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import type { RunRecord } from '../src/store.js';
import type { RoleEvaluationRunRecord } from '../src/training/role-evaluation-store.js';
import type { ProductionEvaluationStore } from '../src/training/role-evaluation-execution-runtime.js';
import type { RoleEvaluationPreregistrations } from '../src/training/role-evaluation-preregistration.js';
import type { RoleEvaluationGateWiring } from '../src/training/role-evaluation-wiring.js';
import type { PairedClusterBootstrapPort } from '../src/training/role-evaluation-gate.js';
import type { RoleEvaluationRouteDeps, RoleEvaluationRouteResult } from '../src/training/role-evaluation-routes.js';
import type { EvaluationExecution } from '../src/training/role-evaluation-execution.js';
import type { RunEvent, RunSnapshot } from '@ec-clinical/platform-runtime';

/** 仅拦截 PgPlatformStore 对 pg-connection 的模块解析为内存连接桩：不加载真实 pg-connection / worker。
 *  与 final-receipt-fence.test.ts 同法：先 registerHooks，再动态导入生产模块。 */
const MOCK_PG_CONNECTION_SOURCE = `
export let backendFactory = null;
export function __setMockBackendFactory(factory) { backendFactory = factory; }
export class PgConnection {
  constructor(connectionString, options) {
    if (typeof backendFactory !== 'function') throw new Error('W5E2 mock backend not configured');
    this.__w5eBackend = backendFactory(connectionString, options);
  }
  get migratedControlSchema() { return true; }
  prepare(sql) { return this.__w5eBackend.prepare(sql); }
  exec(sql) { if (typeof this.__w5eBackend.exec === 'function') return this.__w5eBackend.exec(sql); }
  transaction(action) { return this.__w5eBackend.transaction(action); }
  close() { if (typeof this.__w5eBackend.close === 'function') return this.__w5eBackend.close(); }
}
`;
const MOCK_PG_CONNECTION_URL = `data:text/javascript,${encodeURIComponent(MOCK_PG_CONNECTION_SOURCE)}`;
type RegisterHooks = (hooks: {
  resolve: (
    specifier: string,
    context: { parentURL?: string },
    nextResolve: (specifier: string, context: unknown) => unknown,
  ) => unknown;
  load: (url: string, context: unknown, nextLoad: (url: string, context: unknown) => unknown) => unknown;
}) => { deregister?: () => void };
const registerHooks = (nodeModule as unknown as { registerHooks?: RegisterHooks }).registerHooks;
if (typeof registerHooks !== 'function') throw new Error('W5E2 registerHooks unavailable');
let mockConnectionResolutionHits = 0;
let blockedRealConnectionLoads = 0;
const pgConnectionHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const parentFile = String(context.parentURL ?? '').split('?')[0];
    const isPgConnection = specifier === './pg-connection.js' || specifier === './pg-connection.ts'
      || specifier.endsWith('/pg-connection.js') || specifier.endsWith('/pg-connection.ts');
    if (isPgConnection) {
      mockConnectionResolutionHits += 1;
      return { url: MOCK_PG_CONNECTION_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MOCK_PG_CONNECTION_URL) {
      return { format: 'module', source: MOCK_PG_CONNECTION_SOURCE, shortCircuit: true };
    }
    if (/\/src\/pg\/pg-connection\.(?:ts|js)$/.test(url) || /pg-connection-worker\.mjs$/.test(url)) {
      blockedRealConnectionLoads += 1;
      throw new Error(`W5E2 blocked real pg-connection load: ${url}`);
    }
    return nextLoad(url, context);
  },
});
const mockConnectionModule = await import(MOCK_PG_CONNECTION_URL) as {
  __setMockBackendFactory(factory: (connectionString: string, options: unknown) => unknown): void;
};
const { PgPlatformStore } = await import('../src/pg/pg-platform-store.js');
const { runUpdate } = await import('../src/pg/store/run-artifacts.js');
const { LocalOperatorPolicy } = await import('../src/policy.js');
const {
  roleEvaluationRunListFor,
  roleEvaluationSetGetById,
  roleEvaluationSetList,
} = await import('../src/training/role-evaluation-store.js');
const { createProductionEvaluationExecution } = await import('../src/training/role-evaluation-execution-runtime.js');
const {
  createRoleEvaluationPreregistrations,
  roleEvaluationPreregistrationGetById,
} = await import('../src/training/role-evaluation-preregistration.js');
const { wireRoleEvaluationGateService } = await import('../src/training/role-evaluation-wiring.js');
const { registerRoleEvaluationGateRuntime } = await import('../src/training/role-evaluation-gate.js');
const { handleRoleEvaluationRequest } = await import('../src/training/role-evaluation-routes.js');
const { DEFAULT_PAIRING_KEY_SPEC } = await import('../src/training/preregistration.js');
const { PlatformError } = await import('../src/registry.js');
const { runInputDigest } = await import('../src/runs.js');
const { transition } = await import('@ec-clinical/platform-runtime');
// @ts-expect-error 非包依赖的纯函数 JS 统计模块，按仓库约定只经组合根注入。
const pairedClusterBootstrap = (await import('../../../scripts/lib/statistics/cluster-bootstrap.mjs')).default;
if (typeof pgConnectionHook?.deregister !== 'function') {
  throw new Error('W5E2 registerHooks deregister unavailable');
}
pgConnectionHook.deregister();
if (mockConnectionResolutionHits < 1) throw new Error('W5E2 pg-connection 桩解析必须已命中');
if (blockedRealConnectionLoads !== 0) throw new Error('W5E2 不得加载真实 pg-connection 模块或 worker');

export type MemoryRow = Record<string, unknown>;

interface MemoryStatement {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number };
  all(...params: unknown[]): unknown;
}

const stripTable = (value: string): string => (value.includes('.') ? value.split('.').pop()! : value);

const duplicateKey = (): never => {
  throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
};

interface Predicate { readonly col: string; readonly expected: unknown }

function resolvePredicates(expr: string, params: readonly unknown[]): Predicate[] {
  let cursor = 0;
  return expr.split(/\s+AND\s+/i).map((part) => {
    const param = /^\s*([A-Za-z0-9_.]+)\s*=\s*\?\s*$/.exec(part);
    if (param !== null) {
      if (cursor >= params.length) throw new Error(`WHERE 参数不足: ${expr}`);
      const value = params[cursor];
      cursor += 1;
      return { col: stripTable(param[1]!), expected: value };
    }
    const literal = /^\s*([A-Za-z0-9_.]+)\s*=\s*'([^']*)'\s*$/.exec(part);
    if (literal !== null) return { col: stripTable(literal[1]!), expected: literal[2] };
    const isNull = /^\s*([A-Za-z0-9_.]+)\s+IS\s+(NOT\s+)?NULL\s*$/i.exec(part);
    if (isNull !== null) {
      return { col: stripTable(isNull[1]!), expected: isNull[2] === undefined ? null : Symbol.for('NOT_NULL') };
    }
    throw new Error(`不支持的 WHERE 条件: ${part}`);
  });
}

const matches = (row: MemoryRow, predicates: readonly Predicate[]): boolean => predicates.every((predicate) => {
  if (typeof predicate.expected === 'symbol') return row[predicate.col] !== null && row[predicate.col] !== undefined;
  if (predicate.expected === null) return row[predicate.col] === null || row[predicate.col] === undefined;
  return row[predicate.col] === predicate.expected;
});

const compareValues = (left: unknown, right: unknown): number => {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  return String(left ?? '').localeCompare(String(right ?? ''));
};

/** 非评测域种子/配置表精确白名单：只列组合根构造期真实会发的固定语句；未列出的 SQL 一律抛错。 */
const NON_EVAL_GET_SQL: ReadonlySet<string> = new Set([
  'SELECT * FROM scenario_catalog WHERE scenario_id=? ORDER BY version DESC LIMIT 1',
  'SELECT * FROM formation_declaration WHERE formation_id=? AND scenario_id=? ORDER BY version DESC LIMIT 1',
]);
const NON_EVAL_SELECT_ALL_SQL: ReadonlySet<string> = new Set([]);
const NON_EVAL_DELETE_SQL: ReadonlySet<string> = new Set([]);

/** 独立内存连接：按真实 SQL 的表名、列名、WHERE/ORDER BY/LIMIT、主键与 run 唯一约束模拟。 */
export class MemoryProductionDb {
  readonly preregistrations = new Map<string, MemoryRow>();
  readonly works = new Map<string, MemoryRow>();
  readonly runs = new Map<string, MemoryRow>();
  runEvents: MemoryRow[] = [];
  private runEventSequence = new Map<string, number>();
  facts: MemoryRow[] = [];
  sets: MemoryRow[] = [];
  evalRuns: MemoryRow[] = [];
  readonly queries: Array<{ sql: string; inTransaction: boolean }> = [];
  transactionDepth = 0;

  prepare(sql: string): MemoryStatement {
    const flat = sql.replace(/\s+/g, ' ').trim();
    return {
      get: (...params: unknown[]) => this.selectGet(flat, params),
      run: (...params: unknown[]) => this.mutateRun(flat, params),
      all: (...params: unknown[]) => this.selectAll(flat, params),
    };
  }

  transaction<T>(callback: () => T): T {
    const snapshot = {
      facts: this.facts.map((row) => ({ ...row })),
      sets: this.sets.map((row) => ({ ...row })),
      evalRuns: this.evalRuns.map((row) => ({ ...row })),
      preregistrations: new Map([...this.preregistrations].map(([key, row]) => [key, { ...row }])),
      runs: new Map([...this.runs].map(([key, row]) => [key, { ...row }])),
      works: new Map([...this.works].map(([key, row]) => [key, { ...row }])),
      runEvents: this.runEvents.map((row) => ({ ...row })),
    };
    this.transactionDepth += 1;
    try {
      return callback();
    } catch (error) {
      this.facts = snapshot.facts;
      this.sets = snapshot.sets;
      this.evalRuns = snapshot.evalRuns;
      this.preregistrations.clear();
      for (const [key, row] of snapshot.preregistrations) this.preregistrations.set(key, row);
      this.runs.clear();
      for (const [key, row] of snapshot.runs) this.runs.set(key, row);
      this.works.clear();
      for (const [key, row] of snapshot.works) this.works.set(key, row);
      this.runEvents = snapshot.runEvents;
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  private record(flat: string): void {
    this.queries.push({ sql: flat, inTransaction: this.transactionDepth > 0 });
  }

  private selectRows(flat: string, params: readonly unknown[], source: readonly MemoryRow[]): MemoryRow[] {
    let rest = flat;
    let limit: number | undefined;
    const limitMatch = /\s+LIMIT\s+(\d+)\s*$/i.exec(rest);
    if (limitMatch !== null) {
      limit = Number(limitMatch[1]);
      rest = rest.slice(0, limitMatch.index);
    }
    let orderExpr: string | undefined;
    const orderMatch = /\s+ORDER BY\s+(.+)$/i.exec(rest);
    if (orderMatch !== null) {
      orderExpr = orderMatch[1]!;
      rest = rest.slice(0, orderMatch.index);
    }
    let whereExpr: string | undefined;
    const whereMatch = /\s+WHERE\s+(.+)$/i.exec(rest);
    if (whereMatch !== null) {
      whereExpr = whereMatch[1]!;
      rest = rest.slice(0, whereMatch.index);
    }
    const head = /^SELECT\s+(.+?)\s+FROM\s+[A-Za-z0-9_]+$/i.exec(rest.trim());
    if (head === null) throw new Error(`UNSUPPORTED_SELECT: ${flat}`);
    let rows = [...source];
    if (whereExpr !== undefined) {
      const predicates = resolvePredicates(whereExpr, params);
      rows = rows.filter((row) => matches(row, predicates));
    }
    if (orderExpr !== undefined) {
      const terms = orderExpr.split(',').map((term) => {
        const match = /^\s*([A-Za-z0-9_]+)(?:\s+(ASC|DESC))?\s*$/i.exec(term);
        if (match === null) throw new Error(`UNSUPPORTED_ORDER_BY: ${term}`);
        return { col: match[1]!, desc: (match[2] ?? 'ASC').toUpperCase() === 'DESC' };
      });
      rows.sort((left, right) => {
        for (const term of terms) {
          const cmp = compareValues(left[term.col], right[term.col]);
          if (cmp !== 0) return term.desc ? -cmp : cmp;
        }
        return 0;
      });
    }
    if (limit !== undefined) rows = rows.slice(0, limit);
    const columns = head[1]!.trim();
    if (columns === '*') return rows.map((row) => ({ ...row }));
    const picked = columns.split(',').map((item) => {
      const match = /^\s*([A-Za-z0-9_]+)(?:\s+AS\s+([A-Za-z0-9_]+))?\s*$/i.exec(item);
      if (match === null) throw new Error(`UNSUPPORTED_SELECT_COLUMN: ${item}`);
      return { col: match[1]!, alias: match[2] ?? match[1]! };
    });
    return rows.map((row) => {
      const out: MemoryRow = {};
      for (const { col, alias } of picked) out[alias] = row[col];
      return out;
    });
  }

  private selectGet(flat: string, params: readonly unknown[]): unknown {
    this.record(flat);
    if (/FOR UPDATE/i.test(flat) && this.transactionDepth === 0) {
      throw new Error('FOR UPDATE cannot be used outside a transaction block');
    }
    if (flat.startsWith('SELECT preregistration_id, digest, set_id')) {
      const row = this.preregistrations.get(String(params[0]));
      return row === undefined ? undefined : { ...row };
    }
    if (flat.includes('FROM runs r JOIN works w')) {
      const run = this.runs.get(String(params[0]));
      if (run === undefined) return undefined;
      const work = this.works.get(String(run.work_id));
      if (work === undefined) return undefined;
      return {
        run_id: run.run_id,
        work_id: run.work_id,
        state: run.state,
        revision: run.revision,
        created_at: run.created_at,
        updated_at: run.updated_at,
        input_digest: run.input_digest,
        input_body: run.input_body,
        run_org_id: run.org_id,
        body: run.body,
        work_org_id: work.org_id,
        work_project_id: work.project_id,
      };
    }
    if (/FROM runs r LEFT JOIN works w/i.test(flat)) {
      const run = this.runs.get(String(params[0]));
      if (run === undefined) return undefined;
      const work = this.works.get(String(run.work_id));
      return {
        run_id: run.run_id,
        created_at: run.created_at,
        project_id: work?.project_id ?? null,
        run_org_id: run.org_id ?? null,
        work_org_id: work?.org_id ?? null,
      };
    }
    if (/^SELECT\s+.+\s+FROM runs\s+WHERE/i.test(flat)) {
      return this.selectRows(flat, params, [...this.runs.values()])[0];
    }
    if (/FROM role_evaluation_sets/i.test(flat)) {
      return this.selectRows(flat, params, this.sets)[0];
    }
    if (/FROM role_evaluation_runs/i.test(flat)) {
      return this.selectRows(flat, params, this.evalRuns)[0];
    }
    if (/FROM role_evaluation_preregistrations/i.test(flat)) {
      return this.selectRows(flat, params, [...this.preregistrations.values()])[0];
    }
    // 组合根构造 PgPlatformStore 时的非评测域种子/配置表查询：只认精确白名单，未知 SQL 一律抛错。
    if (NON_EVAL_GET_SQL.has(flat)) return undefined;
    throw new Error(`UNEXPECTED_GET: ${flat}`);
  }

  private selectAll(flat: string, params: readonly unknown[]): unknown {
    this.record(flat);
    if (/FROM role_evaluation_execution_facts/i.test(flat)) {
      return this.selectRows(flat, params, this.facts);
    }
    if (/FROM run_events/i.test(flat)) return this.selectRows(flat, params, this.runEvents);
    if (/FROM role_evaluation_sets/i.test(flat)) return this.selectRows(flat, params, this.sets);
    if (/FROM role_evaluation_runs/i.test(flat)) return this.selectRows(flat, params, this.evalRuns);
    if (/FROM role_evaluation_preregistrations/i.test(flat)) {
      return this.selectRows(flat, params, [...this.preregistrations.values()]);
    }
    if (NON_EVAL_SELECT_ALL_SQL.has(flat)) return [];
    throw new Error(`UNEXPECTED_ALL: ${flat}`);
  }

  private genericInsert(flat: string, params: readonly unknown[]): { changes: number } {
    const match = /^INSERT INTO\s+([A-Za-z0-9_]+)\s*\((.+?)\)\s*VALUES\s*\((.+?)\)\s*$/i.exec(flat);
    if (match === null) {
      // 非评测域表（组合根种子/目录）按无副作用写入处理；评测域表必须显式支持。
      if (!/^INSERT INTO\s+(runs|run_events|role_evaluation_)/i.test(flat)) return { changes: 1 };
      throw new Error(`UNSUPPORTED_INSERT: ${flat}`);
    }
    if (!/^(runs|run_events|role_evaluation_)/i.test(match[1]!)) return { changes: 1 };
    const table = match[1]!;
    const columns = match[2]!.split(',').map((col) => col.trim());
    if (columns.length !== params.length) throw new Error(`INSERT 参数数不符: ${flat}`);
    const row: MemoryRow = {};
    columns.forEach((col, index) => { row[col] = params[index]; });
    if (table === 'runs') {
      if (this.runs.has(String(row.run_id))) duplicateKey();
      this.runs.set(String(row.run_id), row);
      return { changes: 1 };
    }
    if (table === 'run_events') {
      const runId = String(row.run_id);
      const sequence = (this.runEventSequence.get(runId) ?? 0) + 1;
      this.runEventSequence.set(runId, sequence);
      this.runEvents.push({ ...row, sequence });
      return { changes: 1 };
    }
    if (table === 'role_evaluation_runs' && this.evalRuns.some((item) => item.run_id === row.run_id)) duplicateKey();
    if (table === 'role_evaluation_sets' && this.sets.some((item) =>
      item.set_id === row.set_id && item.revision === row.revision)) duplicateKey();
    if (table === 'role_evaluation_sets') this.sets.push(row);
    else if (table === 'role_evaluation_runs') this.evalRuns.push(row);
    else if (table === 'role_evaluation_preregistrations') this.preregistrations.set(String(row.preregistration_id), row);
    else throw new Error(`UNEXPECTED_INSERT_TABLE: ${table}`);
    return { changes: 1 };
  }

  private genericUpdate(flat: string, params: readonly unknown[]): { changes: number } {
    const match = /^UPDATE\s+([A-Za-z0-9_]+)\s+SET\s+(.+?)\s+WHERE\s+(.+)$/i.exec(flat);
    if (match === null) throw new Error(`UNSUPPORTED_UPDATE: ${flat}`);
    const table = match[1]!;
    if (!/^(runs|role_evaluation_)/i.test(table)) return { changes: 1 };
    const setCols = match[2]!.split(',').map((part) => {
      const item = /^\s*([A-Za-z0-9_]+)\s*=\s*\?\s*$/.exec(part);
      if (item === null) throw new Error(`UNSUPPORTED_SET: ${part}`);
      return item[1]!;
    });
    const predicates = resolvePredicates(match[3]!, params.slice(setCols.length));
    const source = table === 'runs' ? [...this.runs.values()]
      : table === 'role_evaluation_sets' ? this.sets
        : table === 'role_evaluation_runs' ? this.evalRuns
          : table === 'role_evaluation_preregistrations' ? [...this.preregistrations.values()] : undefined;
    if (source === undefined) throw new Error(`UNEXPECTED_UPDATE_TABLE: ${table}`);
    let changes = 0;
    for (const row of source) {
      if (!matches(row, predicates)) continue;
      setCols.forEach((col, index) => { row[col] = params[index]; });
      changes += 1;
    }
    return { changes };
  }

  private mutateRun(flat: string, params: readonly unknown[]): { changes: number } {
    this.record(flat);
    if (flat.startsWith('INSERT INTO role_evaluation_execution_facts')) {
      const row: MemoryRow = {
        tenant_id: params[0], project_id: params[1], preregistration_id: params[2],
        evaluation_set_id: params[3], kind: params[4], fact_key: params[5],
        run_id: params[6], actor_id: params[7], created_at: params[8], payload: params[9],
      };
      const sameScope = (existing: MemoryRow): boolean =>
        existing.tenant_id === row.tenant_id && existing.project_id === row.project_id
        && existing.preregistration_id === row.preregistration_id && existing.evaluation_set_id === row.evaluation_set_id;
      if (this.facts.some((existing) => sameScope(existing) && existing.kind === row.kind
          && existing.fact_key === row.fact_key)) duplicateKey();
      if (row.kind === 'BIND' && this.facts.some((existing) => existing.kind === 'BIND' && existing.run_id === row.run_id)) {
        duplicateKey();
      }
      if (row.run_id !== null && this.facts.some((existing) => sameScope(existing)
          && existing.kind === row.kind && existing.run_id === row.run_id)) duplicateKey();
      this.facts.push(row);
      return { changes: 1 };
    }
    if (flat.startsWith('INSERT INTO role_evaluation_preregistrations')) {
      const columns = [
        'preregistration_id', 'digest', 'set_id', 'role_id', 'scenario_id',
        'content', 'registered_at', 'created_by', 'tenant_id', 'project_id',
      ];
      if (params.length !== columns.length) throw new Error('预登记 INSERT 参数数不符');
      const row: MemoryRow = {};
      columns.forEach((col, index) => { row[col] = params[index]; });
      if (this.preregistrations.has(String(row.preregistration_id))) duplicateKey();
      this.preregistrations.set(String(row.preregistration_id), row);
      return { changes: 1 };
    }
    if (/^UPDATE\s+/i.test(flat)) return this.genericUpdate(flat, params);
    if (/^INSERT INTO\s+/i.test(flat)) return this.genericInsert(flat, params);
    if (NON_EVAL_DELETE_SQL.has(flat)) return { changes: 1 };
    if (/^CREATE\s+|^ALTER\s+|^PRAGMA/i.test(flat)) return { changes: 0 };
    throw new Error(`UNEXPECTED_RUN: ${flat}`);
  }
}

export const TENANT_ID = 'tenant-1';
export const PROJECT_ID = 'proj-1';
export const ROLE_ID = 'dm';
export const SCENARIO_ID = 'scenario-s1';

export const LOCKED = {
  lockedData: 'data-w5e-v1',
  lockedApp: 'app-w5e-v1',
  lockedBudget: 'budget-w5e-v1',
  lockedModelPolicy: 'model-w5e-v1',
  lockedKnowledgeVersion: 'knowledge-w5e-v1',
  lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
} as const;

export interface ArmSpec {
  readonly armId: string;
  readonly kind: string;
  /** 预登记臂角色的 trial 语义（treatment / control），与受控配置内的clinical role {id,version} 分属两口径。 */
  readonly trialRole: string;
  readonly config: Record<string, unknown>;
}

/** 受控四维配置：与真实 run 生产字段复原口径一致（model/role/release/knowledge）。 */
export function armConfigOf(tag: string, roleId: string): Record<string, unknown> {
  return {
    model: { id: `model-${tag}`, version: '1', route: 'default' },
    role: { id: roleId, version: '2' },
    release: { appId: `app-${tag}`, appVersion: '1.0.0', releaseDigest: 'a'.repeat(64) },
    knowledge: { snapshotDigest: `snapshot-${tag}-digest` },
  };
}

export const ARMS: readonly ArmSpec[] = [
  { armId: 'arm-collab', kind: 'collaboration', trialRole: 'treatment', config: armConfigOf('collab', 'treatment') },
  { armId: 'arm-single', kind: 'single-run', trialRole: 'support', config: armConfigOf('single', 'support') },
  { armId: 'arm-fixed', kind: 'fixed-script', trialRole: 'control', config: armConfigOf('fixed', 'control') },
];

export const DEFAULT_CASES: readonly string[] = [
  ...Array.from({ length: 10 }, (_, index) => `cx${String(index + 1).padStart(2, '0')}`),
  ...Array.from({ length: 10 }, (_, index) => `cy${String(index + 1).padStart(2, '0')}`),
];

export const DEFAULT_LAYERS: readonly { readonly layer: string; readonly caseIds: readonly string[] }[] = [
  { layer: 'sheet:alpha', caseIds: [...DEFAULT_CASES.slice(0, 5), ...DEFAULT_CASES.slice(10, 15)] },
  { layer: 'sheet:beta', caseIds: [...DEFAULT_CASES.slice(5, 10), ...DEFAULT_CASES.slice(15, 20)] },
];

export const clusterIdOf = (caseId: string): string => (caseId.startsWith('cx') ? 'cluster-x' : 'cluster-y');

/** 真实 run 输入：只放样本任务载荷，不塞 input.evaluation 自报绑定。 */
export function runInputOf(caseId: string): Record<string, unknown> {
  return {
    sample: {
      caseId,
      sourceFamilyId: 'family-w5e-1',
      template: 'dvp-template-v1',
      scenario: 'dvp.produce',
    },
    prompt: `W5E 样本 ${caseId}`,
  };
}

export function samplePairingOf(caseId: string): {
  sourceFamilyId: string;
  caseId: string;
  inputDigest: string;
  template: string;
  scenario: string;
} {
  return {
    sourceFamilyId: 'family-w5e-1',
    caseId,
    inputDigest: runInputDigest(runInputOf(caseId)),
    template: 'dvp-template-v1',
    scenario: 'dvp.produce',
  };
}

export interface FixtureOptions {
  readonly cases: readonly string[];
  readonly layers: readonly { readonly layer: string; readonly caseIds: readonly string[] }[];
  readonly contaminationDeclaration?: Record<string, unknown>;
  readonly clusterAttrs?: Readonly<Record<string, {
    readonly seenIds: readonly string[];
    readonly masterDigests: readonly string[];
    readonly authors: readonly string[];
  }>>;
}

export interface ProductionWorld {
  readonly db: MemoryProductionDb;
  readonly execution: EvaluationExecution;
  readonly wiring: RoleEvaluationGateWiring;
  readonly preregistrations: RoleEvaluationPreregistrations;
  readonly deps: RoleEvaluationRouteDeps;
  readonly setId: string;
  readonly preregistrationId: string;
  readonly declaration: Record<string, unknown>;
  readonly options: FixtureOptions;
  stageRun(caseId: string, armId: string, attempt: number, overrides?: {
    orgId?: string;
    projectId?: string;
    model?: Record<string, unknown>;
    releaseDigest?: string;
  }): string;
  transitionRun(runId: string, state: string): void;
  handle(method: string, segments: readonly string[], input?: {
    actorId?: string;
    orgId?: string;
    role?: PlatformRole;
    body?: unknown;
    query?: Record<string, string>;
  }): Promise<RoleEvaluationRouteResult | null>;
  command(actorId: string, command: unknown, options?: { role?: PlatformRole }): Promise<RoleEvaluationRouteResult | null>;
  /** 经已注册生产执行运行时直接执行域命令（与路由同一 execution 实例、同一事务与事实账本）。 */
  executeCommand(actorId: string, command: unknown): unknown;
  evidence(actorId?: string, query?: Record<string, string>): Promise<RoleEvaluationRouteResult | null>;
  evaluate(actorId: string, gate: unknown): Promise<RoleEvaluationRouteResult | null>;
  latestVerdict(roleId?: string, scenarioId?: string): {
    ok: boolean;
    code?: string;
    samples?: number;
    passRate?: number;
  } | undefined;
  runRecords(): readonly RoleEvaluationRunRecord[];
  receipts(): readonly {
    readonly receiptId: string;
    readonly sampleId: string;
    readonly armId: string;
    readonly runId: string;
    readonly score?: number;
  }[] | undefined;
  freezeCommand(): Record<string, unknown>;
}

export async function createWorld(options: FixtureOptions): Promise<ProductionWorld> {
  const db = new MemoryProductionDb();
  const pg = db as unknown as PgConnection;
  const now = (): string => new Date().toISOString();
  mockConnectionModule.__setMockBackendFactory(() => db);
  const platformStore = new PgPlatformStore({ connectionString: 'postgres://w5e-memory' });
  const store: ProductionEvaluationStore = {
    db: pg,
    runGet: (runId) => platformStore.runGet(runId),
  };
  const execution = createProductionEvaluationExecution({ store, db: pg, now });
  const bootstrap = pairedClusterBootstrap as unknown as PairedClusterBootstrapPort;
  const wiring = wireRoleEvaluationGateService({ db: pg, now, bootstrap, execution });
  const preregistrations = createRoleEvaluationPreregistrations({ db: pg, now });
  registerRoleEvaluationGateRuntime({
    gate: wiring.gate,
    preregistrationGet: (preregistrationId) => roleEvaluationPreregistrationGetById(pg, preregistrationId),
    preregistrations,
    execution,
  });
  const policy = new LocalOperatorPolicy({ allowedProjects: [PROJECT_ID] });
  const authorize = (principal: Principal, action: PlatformAction, resource?: ResourceScope): void =>
    policy.authorize(principal, action, resource);
  const deps: RoleEvaluationRouteDeps = {
    service: wiring.service,
    get: (setId) => roleEvaluationSetGetById(pg, setId),
    list: (filter) => roleEvaluationSetList(pg, filter),
    runListFor: (setId) => roleEvaluationRunListFor(pg, setId),
    authorize,
    preregistrations,
    transaction(principal, action) {
      // 与生产接线同口径：路由执行包在已认证租户事务内，异常即整体回滚（含领域事实账本）。
      if (store.db !== pg) throw new PlatformError('ROLE_EVALUATION_SCOPE_ACCESS_DENIED');
      return db.transaction(action);
    },
  };
  const declaration: Record<string, unknown> = options.contaminationDeclaration ?? {
    seenIds: [],
    knownMasterDigests: [],
    knownAuthors: [],
    noHistory: { seenIds: true, knownMasterDigests: true, knownAuthors: true },
  };
  const handle = async (
    method: string,
    segments: readonly string[],
    input?: {
      actorId?: string;
      orgId?: string;
      role?: PlatformRole;
      body?: unknown;
      query?: Record<string, string>;
    },
  ): Promise<RoleEvaluationRouteResult | null> => handleRoleEvaluationRequest(deps, {
    method,
    segments,
    query: new URLSearchParams(input?.query ?? {}),
    readJsonBody: async () => input?.body,
    principal: {
      actorId: input?.actorId ?? 'actor-registrant',
      orgId: input?.orgId ?? TENANT_ID,
      kind: 'operator',
      role: input?.role ?? 'admin',
    } as Principal,
  });

  const setCases = options.cases.map((caseId, index) => ({
    caseId,
    roleId: ROLE_ID,
    scenarioId: SCENARIO_ID,
    scoringKeyRef: 'master-1',
    blindPairWith: options.cases[index % 2 === 0 ? index + 1 : index - 1],
  }));
  const createdSet = await handle('POST', ['api', 'role-evaluation', 'sets'], {
    body: {
      roleId: ROLE_ID,
      scenarioId: SCENARIO_ID,
      cases: setCases,
      holdoutCaseIds: [options.cases[0], options.cases[1]],
      minPassRate: 0.8,
      minSamples: 1,
      masterDigest: 'a'.repeat(64),
    },
  });
  if (createdSet === null || createdSet.status !== 201) {
    throw new Error(`W5E set create failed: ${JSON.stringify(createdSet)}`);
  }
  const setBody = createdSet.body as MemoryRow;
  const setId = String(setBody.setId);
  const createdRevision = Number(setBody.revision ?? 1);
  const lockedSet = await handle('POST', ['api', 'role-evaluation', 'sets', setId, 'lock'], {
    body: { expectedRevision: createdRevision },
  });
  if (lockedSet === null || lockedSet.status !== 200) {
    throw new Error(`W5E set lock failed: ${JSON.stringify(lockedSet)}`);
  }

  const preregBody = {
    setId,
    roleId: ROLE_ID,
    scenarioId: SCENARIO_ID,
    projectId: PROJECT_ID,
    evaluationSet: { cases: options.cases.map(samplePairingOf) },
    pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
    arms: ARMS.map((arm) => ({
      armId: arm.armId,
      kind: arm.kind,
      role: arm.trialRole,
      config: arm.config,
    })),
    strata: { layers: options.layers.map((layer) => ({ layer: layer.layer, caseIds: [...layer.caseIds] })) },
    contaminationDeclaration: declaration,
    primaryMetric: 'first-attempt-pass',
    delta: 0.05,
    stoppingRule: 'single-shot-no-retry',
    power: { target: 0.8 },
    seed: 20261223,
    B: 2000,
    minClusters: 2,
    sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
    ...LOCKED,
  };
  const createdPrereg = await handle('POST', ['api', 'role-evaluation', 'preregistrations'], { body: preregBody });
  if (createdPrereg === null || createdPrereg.status !== 201) {
    throw new Error(`W5E prereg create failed: ${JSON.stringify(createdPrereg)}`);
  }
  const preregistrationId = String((createdPrereg.body as MemoryRow).preregistrationId);

  /** 经真实 PgPlatformStore.runInsert 写入 QUEUED run；受控四维配置取真实 run 生产字段。 */
  const stageRun = (caseId: string, armId: string, attempt: number, overrides?: {
    orgId?: string;
    projectId?: string;
    model?: Record<string, unknown>;
    releaseDigest?: string;
  }): string => {
    const arm = ARMS.find((item) => item.armId === armId);
    if (arm === undefined) throw new Error(`未知臂: ${armId}`);
    const config = arm.config as {
      model: Record<string, unknown>;
      role: { id: string; version: string };
      release: { appId: string; appVersion: string; releaseDigest: string };
      knowledge: { snapshotDigest: string };
    };
    const input = runInputOf(caseId);
    const inputDigest = runInputDigest(input);
    const runId = `run-${caseId}-${armId}-${attempt}`;
    const workId = `work-${caseId}-${armId}-${attempt}`;
    const createdAt = now();
    const orgId = overrides?.orgId ?? TENANT_ID;
    const projectId = overrides?.projectId ?? PROJECT_ID;
    db.works.set(workId, { work_id: workId, project_id: projectId, org_id: orgId });
    const record: RunRecord = {
      runId,
      workId,
      appId: config.release.appId,
      appVersion: config.release.appVersion,
      releaseDigest: overrides?.releaseDigest ?? config.release.releaseDigest,
      planDigest: 'b'.repeat(64),
      inputDigest,
      input,
      model: (overrides?.model ?? config.model) as unknown as RunRecord['model'],
      clinicalRoleSelection: { roles: [{ id: config.role.id, version: config.role.version }] },
      knowledge: {
        snapshotDigest: config.knowledge.snapshotDigest,
        total: 1,
        pluginId: 'kn-plugin',
        boundAt: createdAt,
      },
      dispatchedThrough: null,
      result: null,
      snapshot: {
        runId,
        state: 'QUEUED',
        revision: 1,
        cancelRequested: false,
        fencingToken: 0,
        barrier: { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false },
      },
      createdAt,
      updatedAt: createdAt,
    };
    platformStore.runInsert(record);
    // runs.org_id 属租户列，runInsert 的 16 列不含它，按真实行语义补列值。
    const row = db.runs.get(runId);
    if (row === undefined) throw new Error(`W5E runInsert 未落库: ${runId}`);
    row.org_id = orgId;
    return runId;
  };

  /** 经真实 transition 状态机 + run-artifacts.runUpdate（CAS + run_events）推进到真实终态。 */
  const transitionRun = (runId: string, state: string): void => {
    const current = platformStore.runGet(runId);
    if (current === undefined) throw new Error(`missing run ${runId}`);
    const events: RunEvent[] = state === 'SUCCEEDED'
      ? [
        { type: 'dispatch', launchId: `launch-${runId}`, fencingToken: current.snapshot.fencingToken + 1 },
        { type: 'started' },
        { type: 'barrier', barrier: { inputsSettled: true, descendantsDone: true, artifactsRegistered: true, cleanedUp: true } },
        { type: 'finish', exitProven: true },
      ]
      : state === 'FAILED'
        ? [
          { type: 'dispatch', launchId: `launch-${runId}`, fencingToken: current.snapshot.fencingToken + 1 },
          { type: 'started' },
          { type: 'fail', reason: 'w5e-technical-failure' },
        ]
        : (() => {
          throw new Error(`W5E 不支持的目标终态: ${state}`);
        })();
    let snapshot: RunSnapshot = current.snapshot;
    for (const event of events) {
      const next = transition(snapshot, event);
      runUpdate(pg, next, snapshot.revision, event, 'actor-runtime');
      snapshot = next;
    }
  };

  const command = (actorId: string, cmd: unknown, options?: { role?: PlatformRole }): Promise<RoleEvaluationRouteResult | null> => handle(
    'POST',
    ['api', 'role-evaluation', 'executions', preregistrationId, 'commands'],
    { actorId, ...(options?.role === undefined ? {} : { role: options.role }), body: { command: cmd } },
  );
  const evidence = (actorId = 'actor-reader', query?: Record<string, string>): Promise<RoleEvaluationRouteResult | null> => handle(
    'GET',
    ['api', 'role-evaluation', 'executions', preregistrationId, 'evidence'],
    { actorId, query: { evaluationSetId: setId, ...(query ?? {}) } },
  );
  const evaluate = (actorId: string, gate: unknown): Promise<RoleEvaluationRouteResult | null> => handle(
    'POST',
    ['api', 'role-evaluation', 'sets', setId, 'evaluate'],
    { actorId, body: { runs: [], gate } },
  );
  const freezeCommand = (): Record<string, unknown> => {
    const decl = declaration as {
      seenIds?: readonly string[];
      knownMasterDigests?: readonly string[];
      knownAuthors?: readonly string[];
    };
    const clusterIds = [...new Set(options.cases.map(clusterIdOf))];
    return {
      kind: 'freeze',
      sources: {
        seenIds: [...(decl.seenIds ?? [])],
        knownMasterDigests: [...(decl.knownMasterDigests ?? [])],
        knownAuthors: [...(decl.knownAuthors ?? [])],
      },
      strata: options.layers.map((layer) => ({ layer: layer.layer, caseIds: [...layer.caseIds] })),
      samples: options.cases.map(samplePairingOf),
      arms: ARMS.map((arm) => ({ armId: arm.armId, kind: arm.kind, config: arm.config })),
      clusters: clusterIds.map((clusterId) => {
        const attrs = options.clusterAttrs?.[clusterId] ?? { seenIds: [], masterDigests: [], authors: [] };
        return {
          clusterId,
          sampleIds: options.cases.filter((caseId) => clusterIdOf(caseId) === clusterId),
          seenIds: [...attrs.seenIds],
          masterDigests: [...attrs.masterDigests],
          authors: [...attrs.authors],
        };
      }),
    };
  };

  return {
    db,
    execution,
    wiring,
    preregistrations,
    deps,
    setId,
    preregistrationId,
    declaration,
    options,
    stageRun,
    transitionRun,
    handle,
    command,
    executeCommand: (actorId, cmd) => execution.execute({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      preregistrationId,
      evaluationSetId: setId,
    }, actorId, cmd),
    evidence,
    evaluate,
    latestVerdict: (roleId = ROLE_ID, scenarioId = SCENARIO_ID) =>
      wiring.service.latestVerdict(roleId, scenarioId) as {
        ok: boolean; code?: string; samples?: number; passRate?: number;
      } | undefined,
    runRecords: () => roleEvaluationRunListFor(pg, setId),
    receipts: () => execution.ports.actualScoringReceipts({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      preregistrationId,
      evaluationSetId: setId,
    }),
    freezeCommand,
  };
}

export interface EvidenceBody {
  readonly coordinates: {
    readonly arms: readonly string[];
    readonly runIds: readonly string[];
    readonly sampleIds: readonly string[];
  };
  readonly attempts: readonly Record<string, unknown>[];
  readonly armSnapshots: readonly Record<string, unknown>[];
  readonly scoringReceipts: readonly {
    readonly receiptId: string;
    readonly sampleId: string;
    readonly armId: string;
    readonly runId: string;
    readonly score?: number;
  }[];
}

/** 从公开取证结果独立组装评测申报（与受信读口来源分离，便于篡改反例）。 */
export function gateInputFrom(
  world: ProductionWorld,
  evidenceBody: unknown,
  options: {
    readonly safetyGate?: unknown;
    readonly mutate?: (input: Record<string, unknown>) => void;
  } = {},
): Record<string, unknown> {
  const body = evidenceBody as EvidenceBody;
  const trustedReceipts = world.receipts();
  if (trustedReceipts === undefined) throw new Error('W5E trusted scoring receipts missing');
  const clusters = new Map<string, Set<string>>();
  for (const attempt of body.attempts) {
    const clusterId = String(attempt.clusterId);
    const caseId = String(attempt.caseId);
    const set = clusters.get(clusterId) ?? new Set<string>();
    set.add(caseId);
    clusters.set(clusterId, set);
  }
  const decl = world.declaration as {
    seenIds?: readonly string[];
    knownMasterDigests?: readonly string[];
    knownAuthors?: readonly string[];
  };
  const input: Record<string, unknown> = {
    preregistrationId: world.preregistrationId,
    preregistrationBinding: { tenantId: TENANT_ID, projectId: PROJECT_ID },
    actual: {
      runIds: [...body.coordinates.runIds],
      sampleIds: [...body.coordinates.sampleIds],
      scoringReceipts: trustedReceipts.map((item) => ({
        receiptId: item.receiptId,
        sampleId: item.sampleId,
        armId: item.armId,
        runId: item.runId,
        ...(item.score === undefined ? {} : { score: item.score }),
      })),
      ...LOCKED,
    },
    armSnapshots: body.armSnapshots.map((item) => ({ ...item })),
    attempts: body.attempts.map((item) => ({ ...item })),
    contamination: {
      clusters: [...clusters.entries()].map(([clusterId, sampleIds]) => ({ clusterId, sampleIds: [...sampleIds] })),
      seenIds: [...(decl.seenIds ?? [])],
      knownMasterDigests: [...(decl.knownMasterDigests ?? [])],
      knownAuthors: [...(decl.knownAuthors ?? [])],
    },
    ...(options.safetyGate === undefined ? {} : { safetyGate: options.safetyGate }),
  };
  options.mutate?.(input);
  return input;
}

export function hasCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof PlatformError && error.code === code;
}
