// EL-10 T4/T5 边界（非 PG、内存伪连接）：物理 pattern_id 稳定域编码（不含 shared 位）/旧行兼容/缺域拒、
// 列表 SQL 前置受信域过滤与同一业务身份一次、同域与共享域冲突判定、跨域无事件、摘要稳定可公开复算。
// 直接跑 TypeScript 源码（tsx + tests/src-loader.mjs 的 lib→src 映射）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyConflictCheck,
  parseExperiencePatternV1,
  samePatternDomain,
} from '../lib/experience/pattern-v1.js';
import {
  encodePhysicalPatternId,
  decodePhysicalPatternId,
  conflictCheck,
  insertPattern,
  listPatterns,
  PATTERN_PHYSICAL_NAMESPACE,
  PATTERN_SCOPE_REQUIRED,
} from '../lib/pg/store/experience-pattern.js';
import { canonicalEvidenceContent, candidateEvidenceDigest } from '../lib/experience/candidate-pattern.js';
import * as patternPublic from '../lib/experience/pattern-public.js';

const SCOPE_A = { orgId: 'acme', regionId: 'eu', projectId: 'proj-1', shared: false, sceneId: 'dvp.produce', roleScope: ['clinical.dm'] };
const SCOPE_B = { ...SCOPE_A, projectId: 'proj-2' };
const DOMAIN_A = { orgId: 'acme', regionId: 'eu', projectId: 'proj-1' };

const pattern = (over = {}) => parseExperiencePatternV1({
  schemaVersion: 'experience-pattern/v1', patternId: 'pat-same', revision: 1,
  sourceCaseIds: ['case-1'], scope: SCOPE_A, riskLevel: 'LOW', condition: { edc: 'rave' },
  why: 'synthetic: required for this visit', how: 'check required field',
  counterexamples: ['synthetic counterexample'], invalidWhen: ['protocol changes'],
  validFrom: '2026-12-01T00:00:00.000Z', expiresAt: '2027-12-01T00:00:00.000Z',
  evidenceRefs: [{ evidenceId: 'ev-1', digest: 'a'.repeat(64) }], conflictsWith: [],
  correctionMapping: { field: 'AGE', from: 'OPTIONAL', to: 'REQUIRED', reasonCode: 'APPLICABLE', evidenceRef: 'ev-1' },
  validationStrategy: 'synthetic replay', limitations: ['synthetic only'],
  syntheticCases: [{ input: 'visit=V1', expected: 'REQUIRED' }], status: 'CANDIDATE', ...over,
});

const COLUMNS = ['schema_version', 'pattern_id', 'revision', 'source_case_ids', 'scope_org_id', 'scope_region_id',
  'scope_project_id', 'scope_shared', 'scope_scene_id', 'role_scope', 'risk_level', 'condition', 'why', 'how',
  'counterexamples', 'invalid_when', 'valid_from', 'expires_at', 'evidence_refs', 'conflicts_with',
  'correction_mapping', 'validation_strategy', 'limitations', 'synthetic_cases', 'status', 'legacy'];

function rowFromParams(params) {
  const row = {};
  COLUMNS.forEach((column, index) => { row[column] = params[index]; });
  return row;
}

function rowOf(pat, physicalId = encodePhysicalPatternId(pat.scope, pat.patternId)) {
  const scope = pat.scope;
  return {
    schema_version: pat.schemaVersion, pattern_id: physicalId, revision: pat.revision,
    source_case_ids: JSON.stringify(pat.sourceCaseIds), scope_org_id: scope.orgId, scope_region_id: scope.regionId,
    scope_project_id: scope.projectId, scope_shared: scope.shared, scope_scene_id: scope.sceneId,
    role_scope: JSON.stringify(scope.roleScope), risk_level: pat.riskLevel, condition: JSON.stringify(pat.condition),
    why: pat.why, how: pat.how, counterexamples: JSON.stringify(pat.counterexamples),
    invalid_when: JSON.stringify(pat.invalidWhen), valid_from: pat.validFrom, expires_at: pat.expiresAt,
    evidence_refs: JSON.stringify(pat.evidenceRefs), conflicts_with: JSON.stringify(pat.conflictsWith),
    correction_mapping: JSON.stringify(pat.correctionMapping), validation_strategy: pat.validationStrategy,
    limitations: JSON.stringify(pat.limitations), synthetic_cases: JSON.stringify(pat.syntheticCases),
    status: pat.status, legacy: false,
  };
}

function fakeConn(seedRows = [], { raceRow = undefined } = {}) {
  const rows = [...seedRows];
  const calls = [];
  let selects = 0;
  return {
    rows,
    calls,
    transaction: (action) => action(),
    query: (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes('pattern_id IN')) {
        selects += 1;
        if (raceRow !== undefined && selects === 1) return [];
        const [revision] = [params[4]];
        return rows.filter((row) => Number(row.revision) === revision && params.slice(0, 4).includes(row.pattern_id));
      }
      return rows.slice();
    },
    execute: (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('ON CONFLICT')) {
        if (rows.some((row) => row.pattern_id === params[1] && Number(row.revision) === Number(params[2]))) return 0;
      }
      rows.push(rowFromParams(params));
      return 1;
    },
  };
}

test('物理 pattern_id 稳定域编码（不含 shared 位）：同名跨域不碰撞、旧编码兼容、缺域/篡改拒', () => {
  const a = pattern({ scope: SCOPE_A });
  const b = pattern({ scope: SCOPE_B });
  const idA = encodePhysicalPatternId(a.scope, a.patternId);
  const idB = encodePhysicalPatternId(b.scope, b.patternId);
  assert.equal(idA, `${PATTERN_PHYSICAL_NAMESPACE}acme#eu#proj-1#pat-same`);
  assert.ok(!idA.includes('#S#') && !idA.includes('#P#'), '物理键不由可变 shared 位决定');
  assert.notEqual(idA, idB, '同名跨域物理键必须不同');
  assert.equal(decodePhysicalPatternId(idA, { ...DOMAIN_A, shared: false }), 'pat-same');
  assert.equal(decodePhysicalPatternId(idA, { ...DOMAIN_A, shared: true }), 'pat-same', '同一业务身份不随 shared 切换换键');
  // 旧 T4 共享位编码兼容：域逐字一致且旧共享位与行列相符才放行。
  assert.equal(decodePhysicalPatternId('#epv1#P#acme#eu#proj-1#pat-same', { ...DOMAIN_A, shared: false }), 'pat-same');
  assert.equal(decodePhysicalPatternId('#epv1#S#acme#eu#proj-1#pat-same', { ...DOMAIN_A, shared: true }), 'pat-same');
  assert.throws(() => decodePhysicalPatternId('#epv1#P#acme#eu#proj-1#pat-same', { ...DOMAIN_A, shared: true }), /PATTERN_SCHEMA_INVALID/);
  assert.equal(decodePhysicalPatternId('pat-legacy-1', { ...DOMAIN_A, shared: false }), 'pat-legacy-1', '旧行业务 ID 原样兼容');
  assert.throws(() => decodePhysicalPatternId(idA, { ...DOMAIN_A, projectId: 'proj-2', shared: false }), /PATTERN_SCHEMA_INVALID/, '编码域与真实列不符拒');
  assert.throws(() => decodePhysicalPatternId('#epv1#X#acme#eu#proj-1#pat', { ...DOMAIN_A, shared: false }), /PATTERN_SCHEMA_INVALID/);

  const conn = fakeConn();
  assert.equal(insertPattern(conn, a).duplicate, false);
  assert.equal(insertPattern(conn, b).duplicate, false);
  assert.equal(conn.rows.length, 2, '同名跨域各落一行');
  assert.deepEqual(conn.rows.map((row) => row.pattern_id).sort(), [idA, idB].sort());
  const listedProjectA = listPatterns(conn, { orgId: 'acme', regionId: 'eu', projectId: 'proj-1', patternId: 'pat-same' });
  const listedProjectB = listPatterns(conn, { orgId: 'acme', regionId: 'eu', projectId: 'proj-2', patternId: 'pat-same' });
  assert.equal(listedProjectA.length, 1, 'T6：按项目限定只返回本项目条目');
  assert.equal(listedProjectB.length, 1, '同名跨项目各自独立返回');
  assert.ok([...listedProjectA, ...listedProjectB].every((item) => item.patternId === 'pat-same'), '对外业务 ID 不变');
  assert.equal(listPatterns(conn, { orgId: 'acme', regionId: 'eu', projectId: 'proj-9', patternId: 'pat-same' }).length, 0);
  assert.equal(listPatterns(conn, { orgId: 'acme', regionId: 'eu', projectId: 'proj-1', patternId: 'pat-legacy' }).length, 0, '不存在的业务 ID 列表为空');
});

test('列表 SQL 按受信域前置查询：缺 org/region/project、未知键/非法 shared 拒绝', () => {
  const conn = fakeConn([rowOf(pattern())]);
  const listed = listPatterns(conn, { orgId: 'acme', regionId: 'eu', projectId: 'proj-1' });
  assert.equal(listed.length, 1);
  const sqlCall = conn.calls.find((call) => call.sql.startsWith('SELECT') && call.sql.includes('WHERE'));
  assert.match(sqlCall.sql, /WHERE scope_org_id = \? AND scope_region_id = \? AND scope_project_id = \?/);
  assert.deepEqual(sqlCall.params.slice(0, 3), ['acme', 'eu', 'proj-1']);
  assert.throws(() => listPatterns(conn, { patternId: 'pat-same' }), new RegExp(PATTERN_SCOPE_REQUIRED));
  assert.throws(() => listPatterns(conn, { orgId: 'acme', patternId: 'pat-same' }), new RegExp(PATTERN_SCOPE_REQUIRED));
  assert.throws(() => listPatterns(conn, { regionId: 'eu', patternId: 'pat-same' }), new RegExp(PATTERN_SCOPE_REQUIRED));
  assert.throws(() => listPatterns(conn, { orgId: 'acme', regionId: 'eu' }), new RegExp(PATTERN_SCOPE_REQUIRED), 'T6：缺项目必填拒绝');
  assert.throws(() => listPatterns(conn, { orgId: 'acme', regionId: 'eu', projectId: '' }), new RegExp(PATTERN_SCOPE_REQUIRED));
  assert.throws(() => listPatterns(conn, { orgId: '', regionId: 'eu', projectId: 'proj-1' }), new RegExp(PATTERN_SCOPE_REQUIRED));
  assert.throws(() => listPatterns(conn, { orgId: 'acme', regionId: 'eu', projectId: 'proj-1', shared: 'yes' }), new RegExp(PATTERN_SCOPE_REQUIRED));
  assert.throws(() => listPatterns(conn, { orgId: 'acme', regionId: 'eu', projectId: 'proj-1', unknownKey: 'x' }), /PATTERN_SCHEMA_INVALID/);
  // 行域列与请求域不符（桩忽略 SQL WHERE）后置双校后不返回。
  const foreign = fakeConn([rowOf(pattern({ scope: { ...SCOPE_A, orgId: 'other' } }))]);
  assert.equal(listPatterns(foreign, { orgId: 'acme', regionId: 'eu', projectId: 'proj-1' }).length, 0, '跨租户行不得经列表泄露');
  const foreignProject = fakeConn([rowOf(pattern({ scope: { ...SCOPE_A, projectId: 'proj-2' } }))]);
  assert.equal(listPatterns(foreignProject, { orgId: 'acme', regionId: 'eu', projectId: 'proj-1' }).length, 0, 'T6：跨项目行不得返回');
  const foreignRegion = fakeConn([rowOf(pattern({ scope: { ...SCOPE_A, regionId: 'us' } }))]);
  assert.equal(listPatterns(foreignRegion, { orgId: 'acme', regionId: 'eu', projectId: 'proj-1' }).length, 0, '跨区域行不得返回');
  // 可选 status 过滤经 SQL 后置复核：桩忽略 WHERE 时非 ACTIVE 行不返回。
  const nonActive = fakeConn([rowOf(pattern({ status: 'CANDIDATE' }))]);
  assert.equal(listPatterns(nonActive, { orgId: 'acme', regionId: 'eu', projectId: 'proj-1', status: 'ACTIVE' }).length, 0, 'T6：非 ACTIVE 行不得经 status 过滤返回');
});

test('同一业务身份一次：shared 切换不产生第二行、旧 T4 行/旧行兼容、并发双写幂等收口、列表去重', () => {
  const a = pattern();
  const shared = pattern({ scope: { ...SCOPE_A, shared: true } });
  const conn = fakeConn();
  assert.equal(insertPattern(conn, a).duplicate, false);
  assert.equal(insertPattern(conn, a).duplicate, true);
  assert.throws(() => insertPattern(conn, shared), /PATTERN_REVISION_CONFLICT/, '同业务身份切 shared 不得出现两行');
  assert.equal(conn.rows.length, 1);
  assert.throws(() => insertPattern(conn, pattern({ why: 'changed candidate body' })), /PATTERN_REVISION_CONFLICT/);

  // 旧 T4 共享位行（同域同内容）幂等返回原行，不重复插入新编码行。
  const oldP = rowOf(a, '#epv1#P#acme#eu#proj-1#pat-same');
  const connOld = fakeConn([oldP]);
  assert.equal(insertPattern(connOld, a).duplicate, true);
  assert.equal(connOld.rows.length, 1);
  const oldS = rowOf(shared, '#epv1#S#acme#eu#proj-1#pat-same');
  const connOldS = fakeConn([oldS]);
  assert.equal(insertPattern(connOldS, shared).duplicate, true);
  assert.equal(connOldS.rows.length, 1);
  // 旧行他域不参与本域比较。
  const oldOther = { ...oldP, scope_project_id: 'proj-2' };
  const connOther = fakeConn([oldOther]);
  assert.equal(insertPattern(connOther, a).duplicate, false, '他域旧行不影响本域写入');
  assert.equal(connOther.rows.length, 2);

  // 旧 T4 S 行与规范新行同业务身份并存时，列表只返回一次且优先规范新编码行。
  const dupConn = fakeConn([oldS, rowOf(shared)]);
  const deduped = listPatterns(dupConn, { orgId: 'acme', regionId: 'eu', projectId: 'proj-1' });
  assert.equal(deduped.length, 1, '同一业务身份只返回一次');
  assert.equal(deduped[0].patternId, 'pat-same');

  // 并发双写：首查未命中 → ON CONFLICT 未插入 → 回读发现同内容行 → 幂等返回 duplicate，不产生第二行。
  const canonical = rowOf(a);
  const race = fakeConn([canonical], { raceRow: canonical });
  const raced = insertPattern(race, a);
  assert.equal(raced.duplicate, true);
  assert.equal(race.rows.length, 1);
  const conflictRow = rowOf(pattern({ why: 'other writer body' }));
  const raceConflict = fakeConn([conflictRow], { raceRow: conflictRow });
  assert.throws(() => insertPattern(raceConflict, a), /PATTERN_REVISION_CONFLICT/);

  // 编码与真实列不符的存储行读取拒绝（同域列内物理键域段与列不一致）。
  const tampered = { ...rowOf(a), pattern_id: '#epv1#acme#eu#proj-2#pat-same' };
  assert.throws(() => listPatterns(fakeConn([tampered]), { orgId: 'acme', regionId: 'eu', projectId: 'proj-1' }), /PATTERN_SCHEMA_INVALID/);
});

test('冲突判定只认同域/明确共享域：跨域无冲突事件、事件不带他域标识；SQL 与纯函数双校', () => {
  const candidate = pattern();
  const sameDomain = pattern({ patternId: 'pat-active-1', status: 'ACTIVE' });
  const otherOrg = pattern({ patternId: 'pat-other-org', status: 'ACTIVE', scope: { ...SCOPE_A, orgId: 'other' } });
  const otherProject = pattern({ patternId: 'pat-other-proj', status: 'ACTIVE', scope: SCOPE_B });
  const sharedB = pattern({ patternId: 'pat-shared-b', status: 'ACTIVE', scope: { ...SCOPE_B, shared: true } });
  const sharedA = pattern({ patternId: 'pat-shared-a', status: 'ACTIVE', scope: { ...SCOPE_A, shared: true } });

  const crossOnly = applyConflictCheck(candidate, [otherOrg, otherProject]);
  assert.equal(crossOnly.conflict, false);
  assert.equal(crossOnly.event, null, '跨域不得产生冲突事件');
  assert.equal(samePatternDomain(candidate, otherOrg), false);
  assert.equal(samePatternDomain(candidate, otherProject), false);
  assert.equal(samePatternDomain(candidate, sharedB), false, '仅一方 shared 不算同域');
  assert.equal(samePatternDomain(sharedA, sharedB), true, '双方显式 shared 属共享域');

  const same = applyConflictCheck(candidate, [otherProject, sameDomain]);
  assert.equal(same.conflict, true);
  assert.equal(same.event.reason, 'SAME_TOPIC');
  assert.deepEqual(same.event.against, [{ patternId: 'pat-active-1', revision: 1 }]);
  assert.ok(!JSON.stringify(same.event).includes('other-proj'), '事件不带跨域条目');

  const sharedConflict = applyConflictCheck(sharedA, [sharedB]);
  assert.equal(sharedConflict.conflict, true);
  assert.deepEqual(sharedConflict.event.against, [{ patternId: 'pat-shared-b', revision: 1 }]);

  const explicitCross = pattern({ patternId: 'pat-cand-x', conflictsWith: [{ patternId: 'pat-other-proj', revision: 1 }] });
  const crossExplicit = applyConflictCheck(explicitCross, [otherProject]);
  assert.equal(crossExplicit.conflict, false, '显式跨域引用也不产生冲突事件');
  const explicitSame = pattern({ patternId: 'pat-cand-y', conflictsWith: [{ patternId: 'pat-active-1', revision: 1 }] });
  const sameExplicit = applyConflictCheck(explicitSame, [sameDomain]);
  assert.equal(sameExplicit.event.reason, 'EXPLICIT');

  const conn = fakeConn();
  const result = conflictCheck(conn, candidate);
  assert.equal(result.conflict, false);
  assert.match(conn.calls[0].sql, /status = 'ACTIVE' AND scope_org_id = \? AND scope_region_id = \?/);
  assert.match(conn.calls[0].sql, /scope_project_id = \? OR \(scope_shared = true AND \? = true\)/);
  assert.deepEqual(conn.calls[0].params, ['acme', 'eu', 'proj-1', false]);
});

test('证据摘要稳定可公开复算：键序重排不变、evidenceId 排除、数组顺序保留、公开入口同值', () => {
  const base = {
    schemaVersion: 'decision-evidence/v1', evidenceId: 'ev-1', runId: 'run-1', projectId: 'proj-1',
    decision: 'ADOPTED', target: { revision: 3, version: 'v1', objectType: 'rule', businessObjectId: 'rule-1', sha256: 'a'.repeat(64) },
    knowledgeRef: { scope: 'project', contentDigest: 'b'.repeat(64), revision: 1, entryId: 'kn-1' },
    usageEvents: [{ kind: 'RETRIEVED', eventId: 'e-1', runId: 'run-1' }, { kind: 'USED', eventId: 'e-2', runId: 'run-1' }],
  };
  const reordered = {
    usageEvents: [{ runId: 'run-1', eventId: 'e-1', kind: 'RETRIEVED' }, { runId: 'run-1', eventId: 'e-2', kind: 'USED' }],
    knowledgeRef: { entryId: 'kn-1', revision: 1, contentDigest: 'b'.repeat(64), scope: 'project' },
    target: { sha256: 'a'.repeat(64), businessObjectId: 'rule-1', objectType: 'rule', version: 'v1', revision: 3 },
    decision: 'ADOPTED', projectId: 'proj-1', runId: 'run-1', evidenceId: 'ev-other', schemaVersion: 'decision-evidence/v1',
  };
  assert.equal(candidateEvidenceDigest(base), candidateEvidenceDigest(reordered), '键序重排与 evidenceId 变化摘要不变');
  assert.ok(!canonicalEvidenceContent(base).includes('ev-1'), 'evidenceId 不参与摘要');
  assert.ok(canonicalEvidenceContent(base).includes('"projectId":"proj-1"'), '其余业务字段保留');
  const swapped = { ...base, usageEvents: [...base.usageEvents].reverse() };
  assert.notEqual(candidateEvidenceDigest(base), candidateEvidenceDigest(swapped), '数组顺序参与摘要');
  assert.equal(patternPublic.candidateEvidenceDigest, candidateEvidenceDigest);
  assert.equal(patternPublic.canonicalEvidenceContent, canonicalEvidenceContent);
  assert.equal(patternPublic.samePatternDomain, samePatternDomain);
  assert.match(candidateEvidenceDigest(base), /^[a-f0-9]{64}$/);
});
