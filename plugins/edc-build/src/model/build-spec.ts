/** EDC 无关的规范化构建模型：内核与各族适配器之间唯一的中间表示。 */
import { EdcBuildError } from '../errors.js';

export type LogicMode = 'draft' | 'full';

/** 单个字段：文案（PreText/HeaderText/HelpText）、标签、控件与格式、码表/单位引用。 */
export interface FieldSpec {
  oid: string;
  variableOid: string;
  preText: string;
  sasLabel: string;
  headerText: string;
  helpText: string;
  controlType: string;
  dataFormat: string;
  dictionary?: string;
  unit?: string;
  required?: boolean;
  /** 参考库原值。空白与显式 FALSE 有别。新建字段未指定 active 时沿用适配器默认值。 */
  requiredSource?: string;
  fieldActive?: string;
  isLog?: string;
  viewRestrictions?: string;
  entryRestrictions?: string;
  /** 审核备注（K3 待审标注等）；emit 时写入 HelpText 列（优先于 helpText），保证「NOTE: …
   *  (pending manual review)」随产物保存并在 parse→emit→parse 往返中不丢。 */
  helpNote?: string;
}

export interface FormSpec {
  oid: string;
  name: string;
  active: boolean;
  viewRestrictions?: string;
  entryRestrictions?: string;
  fields: FieldSpec[];
}

/** 文件夹（Rave 语境即访视夹）：扁平，OID=访视码。 */
export interface FolderSpec {
  oid: string;
  name: string;
}

export interface MatrixSpec {
  oid: string;
  name: string;
  formOids: string[];
  /** U_CRF 类矩阵的单点落位：每表单仅在首个夹列写一个 X（人工语义，2026-12-16 实测）。 */
  placement?: 'single-first-folder';
  /** 该矩阵只有 Matrices 声明而没有网格 sheet（解析宽容读入的标记；产出侧禁止，emit 抛 MATRIX_GRID_MISMATCH）。 */
  gridMissing?: boolean;
  /** 无声明或声明重复时仍可供诊断，不得据此生成产物。 */
  declarationConflict?: boolean;
  /** 网格原样表示（参考库权威，禁止只存计数）：header=首格（「Matrix: <名>」）＋各夹列标签；
   *  rows=数据行（首列 FormOID，其后各夹列 X/空）。parse→emit→parse 逐格恒等。 */
  grid?: { header: string[]; rows: string[][] };
}

/** 原生网格至少要能定位一个夹列和一个属于表单集合的行。
 *  允许真实空白标记，不能仅凭工作表存在或标题格非空判定已提供网格。 */
export function matrixGridPresent(matrix: MatrixSpec, forms: ReadonlySet<string>): boolean {
  const grid = matrix.grid;
  return !matrix.gridMissing && !!grid && grid.header.slice(1).some(cell => !!cell?.trim())
    && grid.rows.some(row => forms.has(row[0]?.trim() ?? ''));
}

/** 参考库的矩阵按产出时的规范 OID 检查，防止大小写/下划线差异导致多对一。 */
export function assertMatrixIdentity(matrices: readonly MatrixSpec[]): void {
  const seen = new Set<string>();
  for (const matrix of matrices) {
    const key = matrix.oid.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!key || seen.has(key) || matrix.declarationConflict) {
      throw new EdcBuildError('MATRIX_GRID_MISMATCH', `矩阵声明与网格无法唯一对应：${matrix.oid}`);
    }
    seen.add(key);
  }
}

export interface DictionaryEntry {
  codedData: string;
  ordinal: number;
  userDataString: string;
  specify: boolean;
}

export interface DictionarySpec {
  name: string;
  entries: DictionaryEntry[];
}

/** 逻辑层（Checks/Derivations/CustomFunctions）与编码/Lab/Email 的 OID 集合：draft 模式收敛为系统级最小集。 */
export interface DraftLogicSpec {
  checks: { oid: string; description?: string }[];
  derivations: { oid: string; expression?: string }[];
  customFunctions: { oid: string; body?: string }[];
  coderTerms: string[];
  labMappings: string[];
  emailAlerts: string[];
}

export interface DraftMeta {
  draftVersion: string;
  /** yyyy-mm-dd；空串=未知（适配器解析所得的 ALS 不携带日期）。 */
  draftDate: string;
  logic: DraftLogicSpec;
  /** 每个表单被指派到的不同访视数（two-matrices 经验用它拆 All/Unique 矩阵）。 */
  formVisitCounts: Record<string, number>;
}

export interface BuildSpec {
  project: string;
  draftName: string;
  logicMode: LogicMode;
  edcFamily: string;
  forms: FormSpec[];
  folders: FolderSpec[];
  matrices: MatrixSpec[];
  dictionaries: DictionarySpec[];
  draftMeta: DraftMeta;
  /** UnitDictionaryEntries 数据行数（D10 单位模式判定的输入；缺省 0=单位走字段）。 */
  unitDictionaryEntryCount?: number;
  /** 解析提示（非语义）：宽容读入时被忽略的空声明行/无主网格行、声明无网格等，不静默丢弃。 */
  parseNotes?: string[];
  /** 编译提示（非语义）：K2 未造标签的字段清单、K6 未提供 date、逻辑层计数等，不静默丢弃。 */
  notes?: string[];
  /** 参考库 Folders 数据行原样保留（参考库是 Folders 的唯一权威）；emit 时原样写回。 */
  folderRows?: string[][];
}

/** 新建 OID 硬约束：≤8 字符（迁移自参考 ALS 的 OID 豁免，已是既存事实）。 */
export const EDC_OID_MAX_LENGTH = 8;

/** 校验一个新建 OID；违例抛 OID_TOO_LONG（fail-closed，不静默截断）。 */
export function assertNewOid(oid: string, context: string): void {
  if (oid.length === 0) throw new EdcBuildError('OID_EMPTY', `新建 OID 为空（${context}）`);
  if (oid.length > EDC_OID_MAX_LENGTH) {
    throw new EdcBuildError('OID_TOO_LONG', `新建 OID「${oid}」超过 ${EDC_OID_MAX_LENGTH} 字符（${context}）`);
  }
}

/** 空逻辑层（编译起点/非 rave draft 之外不虚构规则）。 */
export function emptyLogic(): DraftLogicSpec {
  return { checks: [], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] };
}

export function emptyDraftMeta(draftVersion: string, draftDate: string): DraftMeta {
  return { draftVersion, draftDate, logic: emptyLogic(), formVisitCounts: {} };
}
