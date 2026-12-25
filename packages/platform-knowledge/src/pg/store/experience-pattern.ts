/** EL-10：knowledge_experience_patterns 的 PG 存储层（表由 pg/migrations/el-10-experience-pattern.sql 建出）。
 *
 *  与契约 src/experience/pattern-v1.ts 同语义：
 *  - 写入前过封闭校验 parseExperiencePatternV1：未知键/未知版本/超长文本拒绝，不补默认共享字段；
 *  - 主键 (pattern_id, revision)：同代表业务身份（同域+业务 ID+修订）同内容幂等返回原行，异内容
 *    PATTERN_REVISION_CONFLICT；物理 pattern_id 由稳定域命名空间编码，不含可变 shared 位；
 *  - 冲突检查只与同域 ACTIVE 行比对（SQL 与 applyConflictCheck 双校）：命中保留 CANDIDATE 并返回
 *    KNOWLEDGE_CONFLICT_SUSPECTED 事件，不覆盖旧条目、不自动合并；事件落账由 service/http 侧
 *    经既有审计事件通道写（本层只返回结果与事件）。
 *  - 列表查询必须给出受信域 orgId+regionId+projectId（SQL 前置过滤，T6 项目必填），拒绝缺域；
 *    返回行逐项复核完整域与状态；同一业务身份只返回一次（兼容旧编码/旧行，优先规范新编码行）。
 *  - 旧版记录不进本表（check 约束只收 experience-pattern/v1）；表内 v1+legacy=true 合法旧件经统一判据
 *    仅走契约 toLegacyView，只读不升级；非支持 schema/畸形 legacy 标志受控拒；旧件不参与 ACTIVE 冲突，
 *    同键重写按既有修订冲突拒。 */
import {
  PATTERN_SCHEMA_INVALID,
  PATTERN_SCHEMA_UNSUPPORTED,
  applyConflictCheck,
  parseExperiencePatternV1,
  toLegacyView,
  type ConflictCheckResult,
  type ExperiencePatternV1,
  type LegacyPatternView,
} from '../../experience/pattern-v1.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

export const PATTERN_REVISION_CONFLICT = 'PATTERN_REVISION_CONFLICT';
/** CR-T4-01：列表/查询缺受信域（orgId/regionId 或项目/共享/状态缺值/非法）拒绝。 */
export const PATTERN_SCOPE_REQUIRED = 'PATTERN_SCOPE_REQUIRED';

const EXPERIENCE_PATTERN_VERSION = 'experience-pattern/v1' as const;

function patternInvalid(): never {
  throw new Error(PATTERN_SCHEMA_INVALID);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : String(value);
}

function asNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) patternInvalid();
  return parsed;
}

function jsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value) as unknown; } catch { return patternInvalid(); }
}

/** CR-T3-01/CR-T4-02：物理 pattern_id 编码命名空间。'#' 不在业务 ID 字符集（token）内，旧业务 ID 绝不碰撞；
 *  物理键只由稳定域（org/region/project）+业务 ID 决定，不含可变 shared 位（同一业务身份只有一个物理键）。 */
export const PATTERN_PHYSICAL_NAMESPACE = '#epv1#';
type PatternScopeColumns = { orgId: string; regionId: string; projectId: string; shared: boolean };

export function encodePhysicalPatternId(scope: PatternScopeColumns, patternId: string): string {
  return `${PATTERN_PHYSICAL_NAMESPACE}${scope.orgId}#${scope.regionId}#${scope.projectId}#${patternId}`;
}

/** 旧 T4 编码（带 S/P 共享位）仅用于查询兼容旧行，不作为新写物理键。 */
function legacyEncodedPatternId(scope: PatternScopeColumns, patternId: string, shared: boolean): string {
  return `${PATTERN_PHYSICAL_NAMESPACE}${shared ? 'S' : 'P'}#${scope.orgId}#${scope.regionId}#${scope.projectId}#${patternId}`;
}

/** 解码物理 pattern_id：无命名空间前缀的旧行按业务 ID 原样兼容；带前缀必须与行真实 scope 列逐字一致。
 *  新编码 4 段（org/region/project/business，不核 shared）；旧 T4 编码 5 段（首段 S/P，须与旧行 shared 列相符）。 */
export function decodePhysicalPatternId(storedId: string, scope: PatternScopeColumns): string {
  if (!storedId.startsWith(PATTERN_PHYSICAL_NAMESPACE)) return storedId;
  const parts = storedId.slice(PATTERN_PHYSICAL_NAMESPACE.length).split('#');
  let orgId: string | undefined;
  let regionId: string | undefined;
  let projectId: string | undefined;
  let businessId: string | undefined;
  if (parts.length === 5 && (parts[0] === 'S' || parts[0] === 'P')) {
    const [mode, org, region, project, business] = parts;
    if ((mode === 'S') !== (scope.shared === true)) patternInvalid();
    [orgId, regionId, projectId, businessId] = [org, region, project, business];
  } else if (parts.length === 4) {
    [orgId, regionId, projectId, businessId] = parts;
  } else {
    patternInvalid();
  }
  if (!orgId || !regionId || !projectId || !businessId
    || orgId !== scope.orgId || regionId !== scope.regionId || projectId !== scope.projectId) {
    patternInvalid();
  }
  return businessId;
}

function scopeColumnsOf(row: PgRow): PatternScopeColumns {
  return {
    orgId: asString(row.scope_org_id),
    regionId: asString(row.scope_region_id),
    projectId: asString(row.scope_project_id),
    shared: row.scope_shared === true,
  };
}

/** 同一业务身份的域列比较：org/region/project 一致；shared 是内容字段，不参与身份判定。 */
function sameIdentityDomain(rowScope: PatternScopeColumns, pattern: ExperiencePatternV1): boolean {
  return rowScope.orgId === pattern.scope.orgId
    && rowScope.regionId === pattern.scope.regionId
    && rowScope.projectId === pattern.scope.projectId;
}

/** 行 → v1 记录：键序与 parseExperiencePatternV1 输出一致；patternId 由物理键按真实列核域解码。 */
function rowToPattern(row: PgRow): ExperiencePatternV1 {
  const columns = scopeColumnsOf(row);
  const scope = {
    orgId: columns.orgId,
    regionId: columns.regionId,
    projectId: columns.projectId,
    shared: columns.shared,
    sceneId: asString(row.scope_scene_id),
    roleScope: jsonValue(row.role_scope) as readonly string[],
  };
  const correctionMapping = jsonValue(row.correction_mapping) as ExperiencePatternV1['correctionMapping'];
  return {
    schemaVersion: asString(row.schema_version) as typeof EXPERIENCE_PATTERN_VERSION,
    patternId: decodePhysicalPatternId(asString(row.pattern_id), columns),
    revision: asNumber(row.revision),
    sourceCaseIds: jsonValue(row.source_case_ids) as readonly string[],
    scope,
    riskLevel: asString(row.risk_level) as ExperiencePatternV1['riskLevel'],
    condition: jsonValue(row.condition) as ExperiencePatternV1['condition'],
    why: asString(row.why),
    how: asString(row.how),
    counterexamples: jsonValue(row.counterexamples) as readonly string[],
    invalidWhen: jsonValue(row.invalid_when) as readonly string[],
    validFrom: asString(row.valid_from),
    expiresAt: asString(row.expires_at),
    evidenceRefs: jsonValue(row.evidence_refs) as ExperiencePatternV1['evidenceRefs'],
    conflictsWith: jsonValue(row.conflicts_with) as ExperiencePatternV1['conflictsWith'],
    correctionMapping,
    validationStrategy: asString(row.validation_strategy),
    limitations: jsonValue(row.limitations) as readonly string[],
    syntheticCases: jsonValue(row.synthetic_cases) as ExperiencePatternV1['syntheticCases'],
    status: asString(row.status) as ExperiencePatternV1['status'],
  };
}

type PatternRowKind = 'v1' | 'legacy';

/** 统一旧件判据（列表/冲突/幂等读取共用）：
 *  - schema_version 必须是受支持 v1（缺失/非字符串 PATTERN_SCHEMA_INVALID，其余版本 PATTERN_SCHEMA_UNSUPPORTED）；
 *  - legacy 必须是真实布尔（字符串/数字/缺省均 PATTERN_SCHEMA_INVALID，不接受 truthy）；
 *  - 仅 v1 + legacy=true 判为有据合法旧件（只读 toLegacyView），v1 + legacy=false 为普通 v1。 */
function patternRowKind(row: PgRow): PatternRowKind {
  const schema: unknown = row.schema_version;
  if (schema === undefined || schema === null || typeof schema !== 'string' || schema.trim() === '') patternInvalid();
  if (schema !== EXPERIENCE_PATTERN_VERSION) throw new Error(PATTERN_SCHEMA_UNSUPPORTED);
  const legacy: unknown = row.legacy;
  if (typeof legacy !== 'boolean') patternInvalid();
  return legacy ? 'legacy' : 'v1';
}

const PATTERN_COLUMNS = `schema_version, pattern_id, revision, source_case_ids, scope_org_id, scope_region_id,
  scope_project_id, scope_shared, scope_scene_id, role_scope, risk_level, condition, why, how,
  counterexamples, invalid_when, valid_from, expires_at, evidence_refs, conflicts_with,
  correction_mapping, validation_strategy, limitations, synthetic_cases, status, legacy`;

function patternParams(pattern: ExperiencePatternV1, legacy: boolean): unknown[] {
  return [
    pattern.schemaVersion, encodePhysicalPatternId(pattern.scope, pattern.patternId), pattern.revision, JSON.stringify(pattern.sourceCaseIds),
    pattern.scope.orgId, pattern.scope.regionId, pattern.scope.projectId, pattern.scope.shared,
    pattern.scope.sceneId, JSON.stringify(pattern.scope.roleScope), pattern.riskLevel,
    JSON.stringify(pattern.condition), pattern.why, pattern.how,
    JSON.stringify(pattern.counterexamples), JSON.stringify(pattern.invalidWhen),
    pattern.validFrom, pattern.expiresAt, JSON.stringify(pattern.evidenceRefs),
    JSON.stringify(pattern.conflictsWith), JSON.stringify(pattern.correctionMapping),
    pattern.validationStrategy, JSON.stringify(pattern.limitations),
    JSON.stringify(pattern.syntheticCases), pattern.status, legacy,
  ];
}

/** CR01：结构规范化比较——对象键排序、数组保序；jsonb 重建行不保键序，必须规范化后再比较，
 *  否则同内容重放会被 jsonb 键序差异误判为异内容（PATTERN_REVISION_CONFLICT）。 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
}

/** 一个业务身份可能的全部物理键：规范新键、旧 T4 共享位键（S/P）、旧无前缀业务 ID。 */
function physicalIdentityKeys(pattern: ExperiencePatternV1): string[] {
  return [
    encodePhysicalPatternId(pattern.scope, pattern.patternId),
    legacyEncodedPatternId(pattern.scope, pattern.patternId, false),
    legacyEncodedPatternId(pattern.scope, pattern.patternId, true),
    pattern.patternId,
  ];
}

/** 插入经验模式（幂等）：同域同业务身份 (pattern, revision) 同内容返回原行，异内容 PATTERN_REVISION_CONFLICT。
 *  CR-T4-02：物理键不含 shared 位；兼容旧 T4 共享位行与无前缀旧行；并发双写经 ON CONFLICT + 回读幂等收口。 */
export function insertPattern(
  conn: PgKnowledgeConn,
  input: unknown,
): { record: ExperiencePatternV1; duplicate: boolean } {
  return conn.transaction(() => {
    const pattern = parseExperiencePatternV1(input);
    const keys = physicalIdentityKeys(pattern);
    const selectSql = `SELECT * FROM knowledge_experience_patterns WHERE pattern_id IN (${keys.map(() => '?').join(', ')}) AND revision = ? ORDER BY pattern_id = ? DESC FOR UPDATE`;
    const selectParams = [...keys, pattern.revision, keys[0]];
    const resolve = (rows: readonly PgRow[]): { record: ExperiencePatternV1; duplicate: boolean } | undefined => {
      let matched: ExperiencePatternV1 | undefined;
      for (const row of rows) {
        if (!sameIdentityDomain(scopeColumnsOf(row), pattern)) continue;
        // 同键旧件（含旧编码/裸键别名）不可覆盖也不可幂等伪成功：统一按既有修订冲突拒，不能以另一身份穿透。
        if (patternRowKind(row) === 'legacy') throw new Error(PATTERN_REVISION_CONFLICT);
        const held = rowToPattern(row);
        if (canonicalJson(held) !== canonicalJson(pattern)) throw new Error(PATTERN_REVISION_CONFLICT);
        matched ??= held;
      }
      return matched !== undefined ? { record: matched, duplicate: true } : undefined;
    };
    const existing = resolve(conn.query(selectSql, selectParams));
    if (existing) return existing;
    const inserted = conn.execute(
      `INSERT INTO knowledge_experience_patterns(${PATTERN_COLUMNS}) VALUES(${PATTERN_COLUMNS.split(',').map(() => '?').join(',')}) ON CONFLICT (pattern_id, revision) DO NOTHING`,
      patternParams(pattern, false),
    );
    if (inserted === 1) return { record: pattern, duplicate: false };
    // 并发双写：另一写者先落同物理键行；FOR UPDATE 回读后按同内容幂等/异内容冲突收口。
    const raced = resolve(conn.query(selectSql, selectParams));
    if (raced) return raced;
    throw new Error(PATTERN_REVISION_CONFLICT);
  });
}

export interface PatternFilter {
  /** 受信域（必填）：列表 SQL 恒以前置 scope_org_id/scope_region_id/scope_project_id 过滤，缺一拒绝。 */
  orgId: string;
  regionId: string;
  /** T6：项目必填（未明确跨项目授权时只查本项目）。 */
  projectId: string;
  patternId?: string;
  sceneId?: string;
  shared?: boolean;
  status?: ExperiencePatternV1['status'];
}

const PATTERN_FILTER_KEYS = new Set(['orgId', 'regionId', 'patternId', 'sceneId', 'projectId', 'shared', 'status']);

/** 查询经验模式（只读；统一判据：v1+legacy=true 合法旧件经 toLegacyView 只读展示，非支持 schema/畸形标志受控拒；
 *  旧行兼容、同一业务身份只返回一次）。
 *  CR-T4-01/T6：必须先给受信域 orgId+regionId+projectId（项目必填），SQL 前置域过滤；
 *  未知键/缺域/非法 shared 一律拒绝；返回行逐项复核完整域与 status。 */
export function listPatterns(conn: PgKnowledgeConn, filter: PatternFilter): readonly (ExperiencePatternV1 | LegacyPatternView)[] {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw new Error(PATTERN_SCOPE_REQUIRED);
  for (const key of Object.keys(filter)) {
    if (!PATTERN_FILTER_KEYS.has(key)) patternInvalid();
  }
  if (typeof filter.orgId !== 'string' || filter.orgId.trim() === ''
    || typeof filter.regionId !== 'string' || filter.regionId.trim() === ''
    || typeof filter.projectId !== 'string' || filter.projectId.trim() === '') {
    throw new Error(PATTERN_SCOPE_REQUIRED);
  }
  const clauses: string[] = ['scope_org_id = ?', 'scope_region_id = ?', 'scope_project_id = ?'];
  const params: unknown[] = [filter.orgId, filter.regionId, filter.projectId];
  const optionalColumns = [
    ['sceneId', 'scope_scene_id'], ['status', 'status'],
  ] as const;
  for (const [key, column] of optionalColumns) {
    const value = filter[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.trim() === '') throw new Error(PATTERN_SCOPE_REQUIRED);
    clauses.push(`${column} = ?`);
    params.push(value);
  }
  if (filter.shared !== undefined) {
    if (typeof filter.shared !== 'boolean') throw new Error(PATTERN_SCOPE_REQUIRED);
    clauses.push('scope_shared = ?');
    params.push(filter.shared);
  }
  const rows = conn.query(
    `SELECT ${PATTERN_COLUMNS} FROM knowledge_experience_patterns WHERE ${clauses.join(' AND ')} ORDER BY pattern_id, revision`,
    params,
  );
  const out: (ExperiencePatternV1 | LegacyPatternView)[] = [];
  const seen = new Map<string, number>();
  for (const row of rows) {
    const columnsOfRow = scopeColumnsOf(row);
    // SQL 后置双校：完整域（org/region/project）逐项复核（防端口/桩忽略 WHERE）；可选过滤同口径复核。
    if (columnsOfRow.orgId !== filter.orgId || columnsOfRow.regionId !== filter.regionId
      || columnsOfRow.projectId !== filter.projectId) continue;
    if (filter.sceneId !== undefined && asString(row.scope_scene_id) !== filter.sceneId) continue;
    if (filter.status !== undefined && asString(row.status) !== filter.status) continue;
    if (filter.shared !== undefined && columnsOfRow.shared !== filter.shared) continue;
    const stored = asString(row.pattern_id);
    const businessId = stored.startsWith(PATTERN_PHYSICAL_NAMESPACE)
      ? decodePhysicalPatternId(stored, columnsOfRow) : stored;
    if (filter.patternId !== undefined && businessId !== filter.patternId) continue;
    const identity = `${columnsOfRow.orgId}|${columnsOfRow.regionId}|${columnsOfRow.projectId}|${businessId}|${asString(row.revision)}`;
    const kind = patternRowKind(row);
    const value = (): ExperiencePatternV1 | LegacyPatternView => (kind === 'v1'
      ? rowToPattern(row)
      : toLegacyView({ ...row, source_case_ids: jsonValue(row.source_case_ids) }));
    if (seen.has(identity)) {
      // 同一业务身份只返回一次：若后续行是规范新编码（无 shared 位）则替换旧编码/旧行结果。
      const index = seen.get(identity) as number;
      if (stored === encodePhysicalPatternId(columnsOfRow, businessId)) out[index] = value();
      continue;
    }
    seen.set(identity, out.length);
    out.push(value());
  }
  return out;
}

/** 冲突检查：候选只与同域（同租户+区域+项目或双方显式 shared）ACTIVE 行比对（SQL 与纯函数双校）；
 *  命中保留 CANDIDATE 并返回冲突事件，不写库、不改旧条目；跨域不产生冲突事件、不带入他域标识。 */
export function conflictCheck(conn: PgKnowledgeConn, input: unknown): ConflictCheckResult {
  const pattern = parseExperiencePatternV1(input);
  const active: ExperiencePatternV1[] = [];
  for (const row of conn.query(
    `SELECT ${PATTERN_COLUMNS} FROM knowledge_experience_patterns WHERE status = 'ACTIVE' AND scope_org_id = ? AND scope_region_id = ? AND (scope_project_id = ? OR (scope_shared = true AND ? = true)) ORDER BY pattern_id, revision`,
    [pattern.scope.orgId, pattern.scope.regionId, pattern.scope.projectId, pattern.scope.shared === true],
  )) {
    // 合法旧件只读，不参与 ACTIVE 冲突；非支持版本/畸形标志经统一判据受控拒。
    if (patternRowKind(row) === 'legacy') continue;
    active.push(rowToPattern(row));
  }
  return applyConflictCheck(pattern, active);
}
