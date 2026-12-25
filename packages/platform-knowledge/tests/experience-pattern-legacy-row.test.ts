// EL10M2/r4：旧件判据统一（列表/冲突/幂等读取）离线回归。
// 纯内存伪连接：不触 PG、不加载驱动、无网络、无写路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import type { PgKnowledgeConn } from '../src/pg/store/connection.js';
import {
  PATTERN_REVISION_CONFLICT,
  conflictCheck,
  encodePhysicalPatternId,
  insertPattern,
  listPatterns,
} from '../src/pg/store/experience-pattern.js';
import {
  KNOWLEDGE_CONFLICT_SUSPECTED,
  PATTERN_SCHEMA_INVALID,
  PATTERN_SCHEMA_UNSUPPORTED,
  parseExperiencePatternV1,
  type ExperiencePatternV1,
  type LegacyPatternView,
} from '../src/experience/pattern-v1.js';

const ORG = 'org-1';
const REGION = 'r-a';
const PROJECT = 'proj-1';

function patternInput(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'experience-pattern/v1',
    patternId: 'pat-1',
    revision: 1,
    sourceCaseIds: ['case-1'],
    scope: { orgId: ORG, regionId: REGION, projectId: PROJECT, shared: false, sceneId: 'sc-1', roleScope: ['dm'] },
    riskLevel: 'LOW',
    condition: { edc: 'rave' },
    why: 'why synthetic',
    how: 'how synthetic',
    counterexamples: ['counter synthetic'],
    invalidWhen: ['invalid synthetic'],
    validFrom: '2026-01-01T00:00:00.000Z',
    expiresAt: '2027-01-01T00:00:00.000Z',
    evidenceRefs: [{ evidenceId: 'ev-1', digest: 'a'.repeat(64) }],
    conflictsWith: [],
    correctionMapping: { field: 'field-1', from: 'old', to: 'new', reasonCode: 'APPLICABLE', evidenceRef: 'ev-1' },
    validationStrategy: 'validate synthetic',
    limitations: ['limit synthetic'],
    syntheticCases: [{ input: 'in synthetic', expected: 'out synthetic' }],
    status: 'CANDIDATE',
    ...patch,
  };
}

function rowFromPattern(input: Record<string, unknown>, patch: Record<string, unknown> = {}): Record<string, unknown> {
  const p = parseExperiencePatternV1(input) as ExperiencePatternV1;
  return {
    schema_version: p.schemaVersion,
    pattern_id: encodePhysicalPatternId(p.scope, p.patternId),
    revision: p.revision,
    source_case_ids: JSON.stringify(p.sourceCaseIds),
    scope_org_id: p.scope.orgId,
    scope_region_id: p.scope.regionId,
    scope_project_id: p.scope.projectId,
    scope_shared: p.scope.shared,
    scope_scene_id: p.scope.sceneId,
    role_scope: JSON.stringify(p.scope.roleScope),
    risk_level: p.riskLevel,
    condition: JSON.stringify(p.condition),
    why: p.why,
    how: p.how,
    counterexamples: JSON.stringify(p.counterexamples),
    invalid_when: JSON.stringify(p.invalidWhen),
    valid_from: p.validFrom,
    expires_at: p.expiresAt,
    evidence_refs: JSON.stringify(p.evidenceRefs),
    conflicts_with: JSON.stringify(p.conflictsWith),
    correction_mapping: JSON.stringify(p.correctionMapping),
    validation_strategy: p.validationStrategy,
    limitations: JSON.stringify(p.limitations),
    synthetic_cases: JSON.stringify(p.syntheticCases),
    status: p.status,
    legacy: false,
    ...patch,
  };
}

interface QueryCall { sql: string; params: unknown[] }
interface ConnOptions {
  onExecute?: (table: Record<string, unknown>[], sql: string, params: unknown[]) => number;
}

/** 只读/写分支内存桩：按 SQL 特征返回对应行，execute 默认记 1 或由 onExecute 模拟并发落库。 */
function makeConn(table: Record<string, unknown>[], options: ConnOptions = {}) {
  const calls: QueryCall[] = [];
  const conn = {
    query(sql: string, params: unknown[] = []): Record<string, unknown>[] {
      calls.push({ sql, params });
      if (sql.includes('pattern_id IN')) {
        const keys = params.slice(0, -2);
        const revision = params[params.length - 2];
        return table.filter((row) => keys.includes(row.pattern_id) && row.revision === revision);
      }
      if (sql.includes("status = 'ACTIVE'")) {
        return table.filter((row) => row.status === 'ACTIVE' && row.scope_org_id === params[0]
          && row.scope_region_id === params[1]
          && (row.scope_project_id === params[2] || (row.scope_shared === true && params[3] === true)));
      }
      let rows = table.filter((row) => row.scope_org_id === params[0]
        && row.scope_region_id === params[1] && row.scope_project_id === params[2]);
      let index = 3;
      if (sql.includes('scope_scene_id = ?')) { const value = params[index++]; rows = rows.filter((row) => row.scope_scene_id === value); }
      if (sql.includes('status = ?')) { const value = params[index++]; rows = rows.filter((row) => row.status === value); }
      if (sql.includes('scope_shared = ?')) { const value = params[index++]; rows = rows.filter((row) => row.scope_shared === value); }
      return rows;
    },
    execute(sql: string, params: unknown[] = []): number {
      calls.push({ sql, params });
      return options.onExecute ? options.onExecute(table, sql, params) : 1;
    },
    transaction<T>(action: () => T): T { return action(); },
  };
  return { conn: conn as unknown as PgKnowledgeConn, calls, table };
}

function assertErrorCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof Error && error.message === code);
}

test('EL10M2/r4 列表：v1+legacy=true 仅 toLegacyView 只读；普通 v1 与域隔离不变', () => {
  const normal = rowFromPattern(patternInput({ patternId: 'pat-1' }));
  const legacy = rowFromPattern(patternInput({ patternId: 'pat-old' }), { legacy: true });
  const other = rowFromPattern(patternInput({
    patternId: 'pat-1',
    scope: { orgId: ORG, regionId: REGION, projectId: 'proj-2', shared: false, sceneId: 'sc-1', roleScope: ['dm'] },
  }));
  const { conn } = makeConn([normal, legacy, other]);
  const out = listPatterns(conn, { orgId: ORG, regionId: REGION, projectId: PROJECT });
  assert.equal(out.length, 2);
  const normalOut = out.find((item) => !('legacy' in item)) as ExperiencePatternV1;
  const legacyOut = out.find((item) => 'legacy' in item) as LegacyPatternView;
  assert.equal(normalOut.patternId, 'pat-1');
  assert.equal(normalOut.status, 'CANDIDATE');
  assert.equal(legacyOut.legacy, true);
  assert.equal(legacyOut.readOnly, true);
  assert.equal(legacyOut.status, 'LEGACY');
  assert.equal(legacyOut.schemaVersion, null);
  assert.equal(legacyOut.activatable, false);
  assert.equal(legacyOut.eligibleForValidation, false);
  assert.deepEqual(legacyOut.record.source_case_ids, ['case-1']);
  assert.equal(Object.isFrozen(legacyOut.record), true);
});

test('EL10M2/r4 列表：同一业务身份去重优先规范新编码不变', () => {
  const canonical = rowFromPattern(patternInput({ patternId: 'pat-dup' }));
  const oldKey = rowFromPattern(patternInput({ patternId: 'pat-dup', why: 'why old encoding' }), {
    pattern_id: `#epv1#P#${ORG}#${REGION}#${PROJECT}#pat-dup`,
  });
  const { conn } = makeConn([oldKey, canonical]);
  const out = listPatterns(conn, { orgId: ORG, regionId: REGION, projectId: PROJECT });
  assert.equal(out.length, 1);
  assert.equal((out[0] as ExperiencePatternV1).why, 'why synthetic');
});

test('EL10M2/r4 冲突：ACTIVE 旧件不参与；普通 ACTIVE 仍触发且 against 不带旧件', () => {
  const activeInput = patternInput({ patternId: 'pat-act', status: 'ACTIVE' });
  const candidate = patternInput({ patternId: 'pat-cand' });
  const legacyActive = rowFromPattern(activeInput, { legacy: true });
  const none = conflictCheck(makeConn([legacyActive]).conn, candidate);
  assert.equal(none.conflict, false);
  assert.equal(none.event, null);

  const normalActive = rowFromPattern(activeInput);
  const hit = conflictCheck(makeConn([normalActive]).conn, candidate);
  assert.equal(hit.conflict, true);
  assert.equal(hit.event?.code, KNOWLEDGE_CONFLICT_SUSPECTED);
  assert.equal(hit.event?.reason, 'SAME_TOPIC');

  const mixed = conflictCheck(makeConn([legacyActive, normalActive]).conn, candidate);
  assert.equal(mixed.conflict, true);
  assert.deepEqual(mixed.event?.against, [{ patternId: 'pat-act', revision: 1 }]);
});

test('EL10M2/r4 幂等写：同键旧件（规范/旧编码/裸键）拒绝为冲突，不伪造 duplicate:false', () => {
  const keys = [
    encodePhysicalPatternId({ orgId: ORG, regionId: REGION, projectId: PROJECT, shared: false }, 'pat-1'),
    `#epv1#P#${ORG}#${REGION}#${PROJECT}#pat-1`,
    `#epv1#S#${ORG}#${REGION}#${PROJECT}#pat-1`,
    'pat-1',
  ];
  for (const key of keys) {
    const legacyRow = rowFromPattern(patternInput(), { pattern_id: key, legacy: true });
    const { conn, calls } = makeConn([legacyRow]);
    assertErrorCode(() => insertPattern(conn, patternInput()), PATTERN_REVISION_CONFLICT);
    assert.equal(calls.some((call) => call.sql.startsWith('INSERT')), false);
  }
});

test('EL10M2/r4 幂等写：普通 v1 同内容重复/异内容冲突/新写成功不变', () => {
  const existing = rowFromPattern(patternInput());
  const dup = makeConn([existing]);
  const same = insertPattern(dup.conn, patternInput());
  assert.equal(same.duplicate, true);
  assert.equal(same.record.patternId, 'pat-1');
  assert.equal(dup.calls.some((call) => call.sql.startsWith('INSERT')), false);

  const conflictConn = makeConn([existing]);
  assertErrorCode(() => insertPattern(conflictConn.conn, patternInput({ why: 'why changed' })), PATTERN_REVISION_CONFLICT);

  const fresh = makeConn([]);
  const inserted = insertPattern(fresh.conn, patternInput());
  assert.equal(inserted.duplicate, false);
  const insertCall = fresh.calls.find((call) => call.sql.startsWith('INSERT'));
  assert.ok(insertCall);
  assert.equal(insertCall?.params[insertCall.params.length - 1], false);
});

test('EL10M2/r4 幂等写：并发回读分支沿用旧件判据', () => {
  const sameConn = makeConn([], {
    onExecute: (table) => { table.push(rowFromPattern(patternInput())); return 0; },
  });
  assert.equal(insertPattern(sameConn.conn, patternInput()).duplicate, true);

  const legacyConn = makeConn([], {
    onExecute: (table) => { table.push(rowFromPattern(patternInput(), { legacy: true })); return 0; },
  });
  assertErrorCode(() => insertPattern(legacyConn.conn, patternInput()), PATTERN_REVISION_CONFLICT);

  const diffConn = makeConn([], {
    onExecute: (table) => { table.push(rowFromPattern(patternInput({ why: 'why raced' }))); return 0; },
  });
  assertErrorCode(() => insertPattern(diffConn.conn, patternInput()), PATTERN_REVISION_CONFLICT);
});

test('EL10M2/r4 受控拒：畸形 legacy 标志与非支持 schema 不转 v1、不误判旧件', () => {
  const base = rowFromPattern(patternInput());
  const malformed: Record<string, unknown>[] = [
    { ...base, legacy: 'true' },
    { ...base, legacy: 1 },
    { ...base, legacy: undefined },
  ];
  for (const row of malformed) {
    assertErrorCode(() => listPatterns(makeConn([row]).conn, { orgId: ORG, regionId: REGION, projectId: PROJECT }),
      PATTERN_SCHEMA_INVALID);
    assertErrorCode(() => conflictCheck(makeConn([{ ...row, status: 'ACTIVE' }]).conn, patternInput({ patternId: 'pat-cand' })),
      PATTERN_SCHEMA_INVALID);
    assertErrorCode(() => insertPattern(makeConn([row]).conn, patternInput()), PATTERN_SCHEMA_INVALID);
  }
  assertErrorCode(() => listPatterns(makeConn([{ ...base, schema_version: undefined }]).conn,
    { orgId: ORG, regionId: REGION, projectId: PROJECT }), PATTERN_SCHEMA_INVALID);

  for (const schema of ['experience-pattern/v0', 'experience-pattern/v2']) {
    for (const legacy of [false, true]) {
      const row = { ...base, schema_version: schema, legacy };
      assertErrorCode(() => listPatterns(makeConn([row]).conn, { orgId: ORG, regionId: REGION, projectId: PROJECT }),
        PATTERN_SCHEMA_UNSUPPORTED);
      assertErrorCode(() => conflictCheck(makeConn([{ ...row, status: 'ACTIVE' }]).conn, patternInput({ patternId: 'pat-cand' })),
        PATTERN_SCHEMA_UNSUPPORTED);
      assertErrorCode(() => insertPattern(makeConn([row]).conn, patternInput()), PATTERN_SCHEMA_UNSUPPORTED);
    }
  }
});
