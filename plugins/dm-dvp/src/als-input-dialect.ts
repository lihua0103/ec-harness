/** A01-02 r9/r10-L：ALS 独立方言适配（迁移型导出，无 Fields sheet）。
 *
 *  主控裁定（2026-12-25 r9）：按完整表头特征显式分支，不加泛别名；识别或读取失败必须结构拒绝
 *  （抛 AlsDialectError），不静默返回 null，防异常被 catch 吞掉。
 *  主控裁决（2026-12-25 r10-L，产品/架构/QA/DM 复核）——
 *  CheckVariables = 6 必需列 + 9 具名可选列（recordno/pageno/eventno/getvaluetype/logicalrecordposition/
 *  scope/sortby/modifywithoutactive/isinactivedcalculate），6 或 15 列均过；未知列/缺必需列/重复列拒，
 *  回执报列名；其余 sheet 不放宽。表头列名重复一律结构拒。
 *  迁移方言非空主记录（Checks/Derivations）状态不明、缺 OID、同表重复主 OID → 整簿结构拒；
 *  80 Enable + 20 Disable 合法仅计 80；空行/全 Disable 合法真零（不拒不编造）。
 *  CheckVariables/CheckActions 一对多子行不算重复。
 *  方言必需列（r9 DM/QA 实证）——
 *  Checks：OID/Name/EnableStatus/ExecuteWhenMigrating/Description/AnchorDataPoint/PreCondition；
 *  CheckVariables：CheckOID/VariableName/EventOID/FormOID/ItemGroupOID/ItemOID（+上列具名可选）；
 *  Derivations：OID/Name/Type/EnableStatus/ExecuteWhenMigrating/Description/AnchorDataPoint/ComputationalFormula。
 *  EnableStatus 只认 Enable/Disable 明确状态（大小写不敏感；与 als-date-window 的窗口抽取口径
 *  'enable' 严格一致，不引入 'enabled' 等变体）；非空主记录其余值整簿结构拒，不猜默认值。
 *  日期窗由另岗 als-date-window 的 deriveAlsDateWindows 从 Checks/CheckVariables 原始矩阵独立抽取；
 *  OpenQuery 独立计数来自 CheckActions 的 CheckOID+ActionType（其完整表头未给定，只按已知明确列
 *  识别——缺列拒绝、多列不拒绝，不虚构未知列名），并验证窗口 ref 均属 OpenQuery 动作
 *  （不混同其余非窗口动作；OpenQuery 计数不按窗口折算）。
 *  FEC（字段级 EC）无 Fields/同源字段口径：明示 ALS_FEC_NA notice，分母 NA，不编造、不拿 MR 补 EC。
 *  本模块纯函数无 IO：sheet 发现与行矩阵加载由 inputs 岗完成后传入。 */
import { deriveAlsDateWindows, type AlsDateWindow } from './als-date-window.js';

/** 方言识别/读取失败的结构化拒绝：调用方不得 catch 后转 null 或静默降级为 notice。 */
export class AlsDialectError extends Error {
  readonly code: string;
  constructor(code: string, message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'AlsDialectError';
    this.code = code;
  }
}

/** 含表头行的原始值矩阵（行=数组，列下标从 0 起；表头恒为第 0 行）。 */
export type AlsDialectMatrix = readonly (readonly unknown[])[];

export interface AlsDialectSheet {
  /** 规范化（trim+小写）sheet 名。 */
  name: string;
  rows: AlsDialectMatrix;
}

/** 方言特征 sheet 名（规范化后）：inputs 按名称先路由，再按表头特征严格校验。 */
export const ALS_DIALECT_SHEET_NAMES = ['checks', 'checkvariables', 'derivations', 'checkactions'] as const;

type AlsDialectSheetName = (typeof ALS_DIALECT_SHEET_NAMES)[number];

/** 完整表头特征：列集合须完全一致（顺序无关、大小写不敏感；缺列或多列都拒绝，不加泛别名）。 */
const DIALECT_FEATURES: Record<AlsDialectSheetName, readonly string[] | undefined> = {
  checks: ['oid', 'name', 'enablestatus', 'executewhenmigrating', 'description', 'anchordatapoint', 'precondition'],
  checkvariables: ['checkoid', 'variablename', 'eventoid', 'formoid', 'itemgroupoid', 'itemoid'],
  derivations: ['oid', 'name', 'type', 'enablestatus', 'executewhenmigrating', 'description', 'anchordatapoint', 'computationalformula'],
  // CheckActions 完整表头未给定：只认已知明确列（缺列拒绝、多列不拒绝），不虚构未知列名。
  checkactions: undefined,
};

/** r10-L（产品/架构/QA/DM 裁决）：CheckVariables 保留 6 必需列 + 9 具名可选列（真实迁移导出的扩展列），
 *  未知列/缺必需列/重复列仍拒；其余 sheet 不放宽。 */
const DIALECT_OPTIONAL_FEATURES: Partial<Record<AlsDialectSheetName, readonly string[]>> = {
  checkvariables: ['recordno', 'pageno', 'eventno', 'getvaluetype', 'logicalrecordposition', 'scope', 'sortby', 'modifywithoutactive', 'isinactivedcalculate'],
};
const ACTIONS_REQUIRED_COLUMNS = ['checkoid', 'actiontype'] as const;

const ENABLE_STATUSES = new Set(['enable']);
const DISABLE_STATUSES = new Set(['disable']);
const normKey = (value: unknown): string => String(value ?? '').trim().toLowerCase();

export interface AlsDialectOutcome {
  dialect: 'migration-checks-v1';
  /** EnableStatus=Enable 且 OID 非重的 Checks 行数（总规则量级=Checks+Derivations，非业务 P/R）。 */
  activeChecks: number;
  activeDerivations: number;
  checkIds: string[];
  derivationIds: string[];
  /** CheckActions 中 ActionType=OpenQuery 的行数（独立计数，不按窗口折算）。 */
  openQueryActions: number;
  /** 有 OpenQuery 动作的 CheckOID 去重集（保首现大小写）。 */
  openQueryCheckOids: string[];
  /** dateWindows 中 ref 不属 OpenQuery 动作的窗口 OID 去重集（非空即结构异常，随 notices 上报）。 */
  windowsOutsideOpenQuery: string[];
  notices: string[];
  dateWindows: AlsDateWindow[];
  /** r10-I4L（主控裁决）：CheckActions sheet 是否存在。false=缺表（notices 带固定
   *  ALS_DIALECT_ACTIONS_SHEET_ABSENT；时间窗逐条 ACTION_MISSING 未核，不放行、不造伪窗）。 */
  actionsSheetPresent: boolean;
}

/** readAllWorksheetRows 的 Map 行 → 稠密数组矩阵（含表头行；缺列补空串，保持列下标对齐）。 */
export function toDenseMatrix(rows: Array<Map<number, string>>): unknown[][] {
  let maxCol = -1;
  for (const row of rows) for (const col of row.keys()) if (col > maxCol) maxCol = col;
  return rows.map((row) => Array.from({ length: maxCol + 1 }, (_, col) => row.get(col) ?? ''));
}

/** 表头行 → 规范化列名到列下标的映射（不区分大小写，取首个下标；重复列名结构拒绝并报列名）。 */
function headerIndex(rows: AlsDialectMatrix, sheet: string): Map<string, number> {
  if (rows.length === 0) throw new AlsDialectError('ALS_DIALECT_SHEET_EMPTY', `${sheet}: sheet 无任何行（含表头）`);
  const map = new Map<string, number>();
  const duplicates = new Set<string>();
  const header = rows[0]!;
  for (let i = 0; i < header.length; i++) {
    const key = normKey(header[i]);
    if (key === '') continue;
    if (map.has(key)) { duplicates.add(key); continue; }
    map.set(key, i);
  }
  if (duplicates.size > 0) {
    throw new AlsDialectError('ALS_DIALECT_DUPLICATE_COLUMN', `${sheet}: 表头列名重复：${[...duplicates].join(',')}`);
  }
  return map;
}

/** 完整特征校验：缺列或多列都结构拒绝（主控裁定：按明确特征分支，不加泛别名）。
 *  r10-L：具名可选列（optional）显式放行；未知列/缺必需列仍拒，错误回执报列名。 */
function requireExactFeature(header: Map<string, number>, feature: readonly string[], sheet: string, optional: readonly string[] = []): void {
  const present = [...header.keys()];
  const missing = feature.filter((name) => !header.has(name));
  const extra = present.filter((name) => !feature.includes(name) && !optional.includes(name));
  if (missing.length > 0 || extra.length > 0) {
    throw new AlsDialectError('ALS_DIALECT_UNRECOGNIZED', `${sheet}: 表头与方言完整特征不符（缺列: ${missing.join(',') || '无'}；多列: ${extra.join(',') || '无'}）`);
  }
}

/** EnableStatus 明确状态计数（r10-L/L2 主控裁决）：先对全体非空主记录检状态不明、OID 缺失、
 *  同表主 OID 重复（跨状态必检，Disable 行同样不豁免）→ 任一命中整簿结构拒；然后仅 Enable 计入
 *  （80 开 20 关仅计 80；空行跳过、全 Disable 且 OID 合法 = 真零合法）。不静默跳过、不编造计数。
 *  CheckVariables/CheckActions 一对多子行不在此校验，不按重复处理。 */
function collectActiveOids(
  header: Map<string, number>,
  rows: AlsDialectMatrix,
  sheet: string,
  label: 'checks' | 'derivations',
): string[] {
  const oidCol = header.get('oid')!;
  const statusCol = header.get('enablestatus')!;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.every((cell) => normKey(cell) === '')) continue;
    const status = normKey(row[statusCol]);
    if (!ENABLE_STATUSES.has(status) && !DISABLE_STATUSES.has(status)) {
      const raw = String(row[statusCol] ?? '').trim();
      throw new AlsDialectError('ALS_DIALECT_STATUS_INVALID', `${sheet}:row=${i + 1}: ${label} 非空主记录 EnableStatus 无法识别（${raw === '' ? '空' : raw}），整簿结构拒`);
    }
    const oid = String(row[oidCol] ?? '').trim();
    if (oid === '') {
      throw new AlsDialectError('ALS_DIALECT_OID_MISSING', `${sheet}:row=${i + 1}: ${label} 非空主记录 OID 为空（Disable 行同样必检），整簿结构拒`);
    }
    const key = normKey(oid);
    if (seen.has(key)) {
      throw new AlsDialectError('ALS_DIALECT_OID_DUPLICATE', `${sheet}:row=${i + 1}: ${label} 主 OID 同表重复（${oid}，跨状态同样必检），整簿结构拒`);
    }
    seen.add(key);
    if (ENABLE_STATUSES.has(status)) ids.push(oid);
  }
  return ids;
}

/** CheckActions → OpenQuery 独立计数（按行数，不按窗口折算）与归属 CheckOID 去重集。 */
function collectOpenQuery(
  header: Map<string, number>,
  rows: AlsDialectMatrix,
  notices: string[],
): { count: number; oids: string[] } {
  const checkOidCol = header.get('checkoid')!;
  const actionCol = header.get('actiontype')!;
  const seen = new Set<string>();
  const oids: string[] = [];
  let count = 0;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.every((cell) => normKey(cell) === '')) continue;
    if (normKey(row[actionCol]) !== 'openquery') continue;
    count++;
    const oid = String(row[checkOidCol] ?? '').trim();
    if (oid === '') {
      notices.push(`ALS_DIALECT_ACTION_OID_MISSING:checkactions:row=${i + 1}`);
      continue;
    }
    const key = normKey(oid);
    if (!seen.has(key)) { seen.add(key); oids.push(oid); }
  }
  return { count, oids };
}

/** 方言适配入口：按完整表头特征严格校验（CheckVariables 含 9 具名可选列）后取 OID、计 OpenQuery、
 *  抽日期窗并验证窗口归属。识别失败（表头/sheet 结构不符）、歧义与非空主记录状态不明/缺 OID/
 *  主 OID 重复一律抛 AlsDialectError 整簿结构拒绝，不返回 null。 */
export function adaptAlsMigrationDialect(sheets: readonly AlsDialectSheet[]): AlsDialectOutcome {
  const byName = new Map<string, AlsDialectSheet>();
  for (const sheet of sheets) {
    const key = normKey(sheet.name);
    if (byName.has(key)) throw new AlsDialectError('ALS_DIALECT_AMBIGUOUS_SHEET', `方言 sheet 名重复：${key}`);
    byName.set(key, sheet);
  }
  const missing = (['checks', 'checkvariables'] as const).filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new AlsDialectError('ALS_DIALECT_SHEET_MISSING', `方言必需 sheet 缺失：${missing.join(',')}`);
  }
  const notices: string[] = [];
  const checksSheet = byName.get('checks')!;
  const variablesSheet = byName.get('checkvariables')!;
  const checksHeader = headerIndex(checksSheet.rows, 'checks');
  requireExactFeature(checksHeader, DIALECT_FEATURES.checks!, 'checks');
  const variablesHeader = headerIndex(variablesSheet.rows, 'checkvariables');
  requireExactFeature(variablesHeader, DIALECT_FEATURES.checkvariables!, 'checkvariables', DIALECT_OPTIONAL_FEATURES.checkvariables);
  const checkIds = collectActiveOids(checksHeader, checksSheet.rows, 'checks', 'checks');
  let derivationIds: string[] = [];
  const derivationsSheet = byName.get('derivations');
  if (derivationsSheet) {
    const header = headerIndex(derivationsSheet.rows, 'derivations');
    requireExactFeature(header, DIALECT_FEATURES.derivations!, 'derivations');
    derivationIds = collectActiveOids(header, derivationsSheet.rows, 'derivations', 'derivations');
  }
  const actionsSheet = byName.get('checkactions');
  let openQuery = { count: 0, oids: [] as string[] };
  if (actionsSheet) {
    const header = headerIndex(actionsSheet.rows, 'checkactions');
    const missingColumns = ACTIONS_REQUIRED_COLUMNS.filter((name) => !header.has(name));
    if (missingColumns.length > 0) {
      throw new AlsDialectError('ALS_DIALECT_UNRECOGNIZED', `checkactions: 已知明确列缺失：${missingColumns.join(',')}`);
    }
    openQuery = collectOpenQuery(header, actionsSheet.rows, notices);
  } else {
    notices.push('ALS_DIALECT_ACTIONS_SHEET_ABSENT');
  }
  // r10-I4L（主控裁决）：生产缺表不能传 undefined——undefined 会让另岗 als-date-window 跳过动作
  // 核对、时间窗被静默放过。缺表一律传空矩阵：解析器对 [] 返回空索引（不报错），每个相关窗口
  // 逐条 ACTION_MISSING 未核，不造 spec、不造伪行；空表（仅表头）同路径逐条未核，无表头空表
  // 仍走 headerIndex 的 ALS_DIALECT_SHEET_EMPTY 结构拒。
  const dateWindows = deriveAlsDateWindows(checksSheet.rows, variablesSheet.rows, actionsSheet?.rows ?? []);
  const openQueryKeys = new Set(openQuery.oids.map(normKey));
  const windowsOutsideOpenQuery = [
    ...new Set(dateWindows.filter((item) => item.ref !== '' && !openQueryKeys.has(normKey(item.ref))).map((item) => item.ref)),
  ];
  if (windowsOutsideOpenQuery.length > 0) {
    notices.push(`ALS_DIALECT_WINDOW_NOT_OPENQUERY:${windowsOutsideOpenQuery.join(',')}`);
  }
  notices.push(`ALS_DIALECT_OPENQUERY_ACTIONS:${openQuery.count}`);
  notices.push(`ALS_DIALECT_WINDOWS:items=${dateWindows.length};specs=${dateWindows.filter((item) => item.spec !== undefined || ('temporal' in item && (item as { temporal?: unknown }).temporal !== undefined)).length}`);
  notices.push('ALS_FEC_NA:NO_FIELDS_SAME_SOURCE:方言无 Fields/同源字段口径，字段级 EC 分母 NA，不编造、不拿 MR 补 EC');
  return {
    dialect: 'migration-checks-v1',
    activeChecks: checkIds.length,
    activeDerivations: derivationIds.length,
    checkIds,
    derivationIds,
    openQueryActions: openQuery.count,
    openQueryCheckOids: openQuery.oids,
    windowsOutsideOpenQuery,
    notices,
    dateWindows,
    actionsSheetPresent: actionsSheet !== undefined,
  };
}
