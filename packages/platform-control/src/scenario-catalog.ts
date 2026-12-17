/** 场景目录（SCN-02/03/04）：首批五个场景的声明、七种队形的声明格式、场景匹配与默认队形标注。
 *  场景取值照 docs/clinical-doc/01-系统架构设计.md §4.6 与 src/scenarios/scenarios.v1.ts 的既有声明，
 *  本文件只做目录层（可落库、可校验、可匹配），不改场景注册表的登记边界。
 *  合著结构决定队形：供稿岗位数大于零即合著队形；必备角色是下限、允许角色是上限。 */
import type { PgConnection } from './pg/pg-connection.js';
import { PlatformError } from './registry.js';
import { FORMATION_IDS, type FormationId } from './scenarios/formations.js';
import { SCENARIOS_V1 } from './scenarios/scenarios.v1.js';

/** 目录条目：场景 ID、名称、默认队形、匹配依据（应用 × 输入工件类型）与状态。 */
export interface ScenarioCatalogEntry {
  scenarioId: string;
  name: string;
  version: number;
  defaultFormation: FormationId;
  /** 匹配依据：应用与输入工件类型，对应架构 §4.6 的「适用应用 / 输入工件类型」。 */
  matchCriteria: { apps: string[]; inputArtifacts: string[] };
  status: 'active' | 'retired';
}

/** 场景名称：架构 §4.6 首批场景的中文名（SCN-02 只要求场景 ID，名称是目录展示字段）。 */
const SCENARIO_NAMES: Readonly<Record<string, string>> = {
  'dvp.produce': 'DVP 生成',
  'dvp.revise': 'DVP 修订',
  'listing.produce': 'Listing 生成',
  'listing.rerun-batch': 'Listing 换批复跑',
  'participants.produce': '参与者档案图表生成',
};

/** 首批五个场景（SCN-02）：从既有声明派生，避免两处取值漂移；名称取自架构 §4.6 的场景清单。 */
export const SCENARIO_CATALOG_V1: readonly ScenarioCatalogEntry[] = SCENARIOS_V1.map((scenario) => ({
  scenarioId: scenario.id,
  name: SCENARIO_NAMES[scenario.id] ?? scenario.id,
  version: 1,
  defaultFormation: scenario.defaultFormation,
  matchCriteria: { apps: [...scenario.apps], inputArtifacts: [...scenario.inputArtifacts] },
  status: 'active' as const,
}));

/** 合著结构的最小形状：只读声明里决定队形的供稿行。 */
export interface CoauthorDeclaration {
  leadAuthor: { roleId: string; section: string };
  contributions: Array<{ section: string; contributorRoles: string[]; arbitrationRole?: string; degradable: boolean }>;
  independentReview?: { roleId: string };
}

/** 七种队形各自的声明格式：每种队形一组必备键与可选键，合著型另带 coauthorStructure。 */
export interface FormationFormat {
  formationId: FormationId;
  requiredKeys: readonly string[];
  optionalKeys: readonly string[];
  /** 合著型队形的声明里必须带供稿行（供稿岗位数大于零）。 */
  requiresContributors: boolean;
}

/** 七种队形的声明格式（SCN-03）：键名封闭，声明方不得自造字段。 */
export const FORMATION_DECLARATION_FORMATS: readonly FormationFormat[] = [
  { formationId: 'coauthor', requiredKeys: ['leadAuthor', 'contributions'], optionalKeys: ['independentReview'], requiresContributors: true },
  { formationId: 'single-direct', requiredKeys: ['roleId', 'selfChecks'], optionalKeys: [], requiresContributors: false },
  { formationId: 'production-qc', requiredKeys: ['producerRoleId', 'reviewerRoleId'], optionalKeys: ['arbiterRoleId'], requiresContributors: false },
  { formationId: 'review-board', requiredKeys: ['panelRoles', 'subject'], optionalKeys: [], requiresContributors: false },
  { formationId: 'relay', requiredKeys: ['steps'], optionalKeys: [], requiresContributors: false },
  { formationId: 'consult', requiredKeys: ['consultantRoleId', 'question'], optionalKeys: ['requesterRoleId'], requiresContributors: false },
  { formationId: 'sparring', requiredKeys: ['expertRoleId', 'traineeRoleId', 'rounds'], optionalKeys: [], requiresContributors: false },
];

/** 按队形 ID 取声明格式；未知队形返回 undefined。 */
export const formationFormatOf = (formationId: string): FormationFormat | undefined =>
  FORMATION_DECLARATION_FORMATS.find((format) => format.formationId === formationId);

/** 声明校验结果：ok 为 false 时 problems 列出全部问题（字段定位 + 原因），不抛错。 */
export interface FormationDeclarationCheck {
  ok: boolean;
  problems: string[];
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** 校验一份队形声明（SCN-03）：队形 ID 在封闭清单内、未知键拒绝、必备键齐全、
 *  合著型必须带非空供稿行。返回全部问题而不是首个，便于调用方一次给全。 */
export function validateFormationDeclaration(declaration: unknown): FormationDeclarationCheck {
  if (!isPlainObject(declaration)) return { ok: false, problems: ['declaration 不是对象'] };
  const kind = declaration['formationId'];
  if (typeof kind !== 'string' || !FORMATION_IDS.some((item) => item.id === kind)) {
    return { ok: false, problems: [`formationId 不在七种队形内: ${String(kind)}`] };
  }
  const format = formationFormatOf(kind)!;
  const problems: string[] = [];
  const allowed = new Set([...format.requiredKeys, ...format.optionalKeys, 'formationId']);
  for (const key of Object.keys(declaration)) {
    if (!allowed.has(key)) problems.push(`未知键: ${key}`);
  }
  for (const key of format.requiredKeys) {
    if (declaration[key] === undefined) problems.push(`缺必备字段: ${key}`);
  }
  if (format.requiresContributors) {
    const rows = declaration['contributions'];
    if (!Array.isArray(rows) || rows.length === 0) {
      problems.push('合著声明必须带非空 contributions（供稿岗位数大于零）');
    }
  }
  return { ok: problems.length === 0, problems };
}

/** 默认队形：合著结构供稿行大于零 → coauthor；否则取场景声明的默认队形（SCN-03 合著结构决定队形）。 */
export function defaultFormationFor(
  entry: Pick<ScenarioCatalogEntry, 'defaultFormation'>,
  coauthorStructure?: CoauthorDeclaration,
): FormationId {
  return coauthorStructure !== undefined && coauthorStructure.contributions.length > 0
    ? 'coauthor'
    : entry.defaultFormation;
}

/** 组队校验结果：与声明校验同形，problems 列出越界项。 */
export interface FormationRoleCheck extends FormationDeclarationCheck {}

/** 角色上下限校验（SCN-03）：允许角色是上限（超上限拒绝）、必备角色是下限（缺必备拒绝）、
 *  合著型场景必须至少有一名供稿岗位在场（不退化成贴帽队形）。 */
export function validateFormationRoles(
  entry: ScenarioCatalogEntry,
  roleIds: readonly string[],
  bounds: { requiredRoles: readonly string[]; allowedRoles?: readonly string[]; coauthorStructure?: CoauthorDeclaration },
): FormationRoleCheck {
  const problems: string[] = [];
  if (bounds.allowedRoles !== undefined && bounds.allowedRoles.length > 0) {
    for (const roleId of roleIds) {
      if (!bounds.allowedRoles.includes(roleId)) problems.push(`SCENARIO_ROLE_NOT_ALLOWED: ${roleId}`);
    }
  }
  for (const roleId of bounds.requiredRoles) {
    if (!roleIds.includes(roleId)) problems.push(`SCENARIO_REQUIRED_ROLE_MISSING: ${roleId}`);
  }
  if (defaultFormationFor(entry, bounds.coauthorStructure) === 'coauthor' && bounds.coauthorStructure) {
    const contributors = bounds.coauthorStructure.contributions.flatMap((row) => row.contributorRoles);
    if (!contributors.some((roleId) => roleIds.includes(roleId))) {
      problems.push(`SCENARIO_COAUTHOR_DEGRADED: ${entry.scenarioId}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/** 匹配结论：declared（元数据声明）/ matched（应用 × 工件）/ default（应用默认队形，带标注）。 */
export interface ScenarioCatalogMatch {
  scenario: ScenarioCatalogEntry | null;
  formation: FormationId;
  match: 'declared' | 'matched' | 'default';
  annotation?: string;
}

/** 场景匹配（SCN-04）：声明的场景优先；其次应用与输入工件类型有交集；都没有时用应用默认场景
 *  并标注 SCENARIO_FALLBACK_DEFAULT；连默认也没有 → 单人直达 + SCENARIO_FALLBACK_APP_DEFAULT。 */
export function matchScenarioInCatalog(
  entries: readonly ScenarioCatalogEntry[],
  criteria: { appId: string; inputArtifactTypes: readonly string[]; declaredScenarioId?: string; appDefaultScenarioId?: string },
): ScenarioCatalogMatch {
  const active = entries.filter((entry) => entry.status === 'active');
  if (criteria.declaredScenarioId !== undefined) {
    const declared = active.find((entry) => entry.scenarioId === criteria.declaredScenarioId);
    if (declared !== undefined) return { scenario: declared, formation: declared.defaultFormation, match: 'declared' };
  }
  const matched = active.find((entry) => entry.matchCriteria.apps.includes(criteria.appId)
    && entry.matchCriteria.inputArtifacts.some((artifact) => criteria.inputArtifactTypes.includes(artifact)));
  if (matched !== undefined) return { scenario: matched, formation: matched.defaultFormation, match: 'matched' };
  if (criteria.appDefaultScenarioId !== undefined) {
    const fallback = active.find((entry) => entry.scenarioId === criteria.appDefaultScenarioId);
    if (fallback !== undefined) {
      return { scenario: fallback, formation: fallback.defaultFormation, match: 'default', annotation: 'SCENARIO_FALLBACK_DEFAULT' };
    }
  }
  return { scenario: null, formation: 'single-direct', match: 'default', annotation: 'SCENARIO_FALLBACK_APP_DEFAULT' };
}

/** 目录一行的内存形态（scenario_catalog 读回）。 */
export interface ScenarioCatalogRow extends ScenarioCatalogEntry {
  createdAt: string;
}

const decodeCatalogRow = (row: Record<string, unknown>): ScenarioCatalogRow => {
  const criteria = JSON.parse(String(row.match_criteria)) as ScenarioCatalogEntry['matchCriteria'];
  return {
    scenarioId: String(row.scenario_id),
    name: String(row.name),
    version: Number(row.version),
    defaultFormation: String(row.default_formation) as FormationId,
    matchCriteria: criteria,
    status: String(row.status) === 'active' ? 'active' : 'retired',
    createdAt: String(row.created_at),
  };
};

/** 写入一条场景目录行；不自带事务。副作用：插入或覆盖同主键一行。 */
export function scenarioCatalogPut(db: PgConnection, entry: ScenarioCatalogEntry, createdAt: string): void {
  db.prepare(
    `INSERT INTO scenario_catalog(scenario_id,name,version,default_formation,match_criteria,status,created_at)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(scenario_id, version) DO UPDATE SET name=excluded.name,
       default_formation=excluded.default_formation, match_criteria=excluded.match_criteria,
       status=excluded.status, created_at=excluded.created_at`,
  ).run(
    entry.scenarioId, entry.name, entry.version, entry.defaultFormation,
    JSON.stringify(entry.matchCriteria), entry.status, createdAt,
  );
}

/** 按场景 ID 读最高版本的一行；不存在返回 undefined。只读。 */
export function scenarioCatalogGet(db: PgConnection, scenarioId: string): ScenarioCatalogRow | undefined {
  const row = db.prepare('SELECT * FROM scenario_catalog WHERE scenario_id=? ORDER BY version DESC LIMIT 1').get(scenarioId);
  return row ? decodeCatalogRow(row) : undefined;
}

/** 列出全部 active 场景（各取最高版本），按场景 ID 排序。只读。 */
export function scenarioCatalogListActive(db: PgConnection): ScenarioCatalogRow[] {
  const rows = db.prepare(
    `SELECT * FROM scenario_catalog c WHERE c.status='active'
       AND c.version=(SELECT MAX(version) FROM scenario_catalog x WHERE x.scenario_id=c.scenario_id)
     ORDER BY c.scenario_id`,
  ).all();
  return rows.map((row) => decodeCatalogRow(row));
}

/** 队形声明一行的内存形态（formation_declaration 读回）。 */
export interface FormationDeclarationRow {
  formationId: FormationId;
  scenarioId: string;
  version: number;
  declaration: unknown;
  coauthorStructure: CoauthorDeclaration | null;
  createdAt: string;
}

const decodeDeclarationRow = (row: Record<string, unknown>): FormationDeclarationRow => ({
  formationId: String(row.formation_id) as FormationId,
  scenarioId: String(row.scenario_id),
  version: Number(row.version),
  declaration: JSON.parse(String(row.declaration)),
  coauthorStructure: row.coauthor_structure === null || row.coauthor_structure === undefined
    ? null
    : JSON.parse(String(row.coauthor_structure)) as CoauthorDeclaration,
  createdAt: String(row.created_at),
});

/** 写入一份队形声明：先校验声明格式，不合法抛 FORMATION_DECLARATION_INVALID（零写入）。
 *  不自带事务。副作用：插入或覆盖同主键一行。 */
export function formationDeclarationPut(
  db: PgConnection,
  record: { formationId: FormationId; scenarioId: string; version: number; declaration: unknown; coauthorStructure?: CoauthorDeclaration; createdAt: string },
): void {
  const check = validateFormationDeclaration(record.declaration);
  if (!check.ok) throw new PlatformError('FORMATION_DECLARATION_INVALID', check.problems.join('; '));
  db.prepare(
    `INSERT INTO formation_declaration(formation_id,scenario_id,version,declaration,coauthor_structure,created_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(formation_id, scenario_id, version) DO UPDATE SET declaration=excluded.declaration,
       coauthor_structure=excluded.coauthor_structure, created_at=excluded.created_at`,
  ).run(
    record.formationId, record.scenarioId, record.version, JSON.stringify(record.declaration),
    record.coauthorStructure === undefined ? null : JSON.stringify(record.coauthorStructure), record.createdAt,
  );
}

/** 按队形 × 场景读最高版本的一份声明；不存在返回 undefined。只读。 */
export function formationDeclarationGet(
  db: PgConnection,
  formationId: FormationId,
  scenarioId: string,
): FormationDeclarationRow | undefined {
  const row = db.prepare(
    'SELECT * FROM formation_declaration WHERE formation_id=? AND scenario_id=? ORDER BY version DESC LIMIT 1',
  ).get(formationId, scenarioId);
  return row ? decodeDeclarationRow(row) : undefined;
}
