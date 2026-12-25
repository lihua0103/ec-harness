/** EL14ALS2 独立 ALS 证据 DTO：外部独立期望、真实 SpreadsheetML 字节映射结果与逐表核对报告。
 *  - 与 platform-control 场景语义对齐但不依赖该包；字段以 `${FormOID}/${FieldOID}` 键、网格以
 *    `${visitId}/${formId}` 键；字典条目以（字典名、CodedData）结构化键对齐（普通显示键仍为
 *    `字典名/条目编码`），不按行序或纯排序比较。
 *  - 每张 Matrix 网格按 OID 隔离归属（label 不作身份），报告保留原 sheetName 并附 matrixOid
 *    （含缺失/多余表），同 label 异 OID 可辨；单表旧 grid 期望仅在恰一张网格时可兼容。
 *  - 各 sheet/每张 Matrix 单独给出一致率（matched / total，额外/遗漏/未核项均计入分母），无整体均值。 */

export type AlsEvidenceMode = 'draft' | 'full';

export interface AlsEvidenceSource {
  bytes: number;
  sha256: string;
}

export interface AlsEvidenceDraftExpectation {
  /** CRFDraft.DraftName 原值。 */
  name: string;
  /** 期望的 CRFDraft.DraftMode（显式列，不按草稿命名惯例猜）。 */
  mode: AlsEvidenceMode;
  declaredMode?: AlsEvidenceMode;
  logicMode?: AlsEvidenceMode;
  draftClaimsFull?: boolean;
}

export interface AlsEvidenceDraftActual {
  name: string;
  mode: AlsEvidenceMode;
}

export interface AlsEvidenceFormExpectation {
  oid: string;
  draftFormActive: boolean;
}

export interface AlsEvidenceFormActual {
  oid: string;
  draftFormActive: boolean;
}

export interface AlsEvidenceFieldExpectation {
  /** `${FormOID}/${FieldOID}`。 */
  fieldId: string;
  draftFieldActive: boolean;
  isLog: boolean;
  /** 字段限制规范串：`ViewRestrictions=<原值>`、`EntryRestrictions=<原值>`。 */
  restrictions: readonly string[];
  dictionaryName: string | null;
  /** 可选条目级期望 `<DataDictionaryName>#<CodedData>`；单条目字典可证，多条目字典下指向不可证 → unverified。 */
  dictionaryEntryId?: string | null;
}

export interface AlsEvidenceFieldActual {
  fieldId: string;
  formOid: string;
  fieldOid: string;
  draftFieldActive: boolean;
  isLog: boolean;
  restrictions: readonly string[];
  dictionaryName: string | null;
}

export interface AlsEvidenceDictionaryEntryExpectation {
  codedData: string;
  ordinal: number;
  userDataString: string;
  specify: boolean;
}

export interface AlsEvidenceDictionaryEntryActual {
  dictionaryName: string;
  codedData: string;
  ordinal: number;
  userDataString: string;
  specify: boolean;
}

export interface AlsEvidenceDictionaryExpectation {
  name: string;
  oid: string;
  entries: readonly AlsEvidenceDictionaryEntryExpectation[];
}

export interface AlsEvidenceDictionaryActual {
  name: string;
  oid: string;
  entries: readonly AlsEvidenceDictionaryEntryActual[];
  /** 引用该字典的字段数（由 Fields.DataDictionaryName 统计）。 */
  referenceCount: number;
}

export interface AlsEvidenceGridExpectation {
  visits: readonly string[];
  forms: readonly string[];
  /** 期望有标记的网格对 `${visitId}/${formId}`。 */
  present: readonly string[];
}

export interface AlsEvidenceMatrixExpectation {
  /** Matrix sheet 名 `Matrix<N>#<OID>` 的 OID 段；按 OID 匹配，不用 label/实际表反推。 */
  oid: string;
  /** 可选期望 sheet 名，仅用于缺失表报告展示，不参与匹配。 */
  sheetName?: string;
  visits: readonly string[];
  forms: readonly string[];
  present: readonly string[];
}

export interface AlsEvidenceMatrixActual {
  oid: string;
  sheetName: string;
  label: string;
  visits: readonly string[];
  forms: readonly string[];
  cells: readonly string[];
}

export interface AlsEvidenceGridActual {
  visits: readonly string[];
  forms: readonly string[];
  cells: readonly string[];
}

/** 外部独立期望（不得由同一份 ALS 字节自证）；每个分区都必须非空，空期望直接拒绝以防假绿。
 *  grid 与 matrices 二选一：matrices 按 OID 逐表归属；grid 仅兼容恰一张 Matrix 网格。 */
export interface AlsEvidenceExpectation {
  sheetId?: string;
  draft: AlsEvidenceDraftExpectation;
  forms: readonly AlsEvidenceFormExpectation[];
  folders: readonly string[];
  grid?: AlsEvidenceGridExpectation;
  matrices?: readonly AlsEvidenceMatrixExpectation[];
  fields: readonly AlsEvidenceFieldExpectation[];
  dictionaries: readonly AlsEvidenceDictionaryExpectation[];
}

export interface AlsEvidenceActual {
  source: AlsEvidenceSource;
  sheets: readonly string[];
  draft: AlsEvidenceDraftActual;
  forms: readonly AlsEvidenceFormActual[];
  folders: readonly string[];
  fields: readonly AlsEvidenceFieldActual[];
  dictionaries: readonly AlsEvidenceDictionaryActual[];
  matrices: readonly AlsEvidenceMatrixActual[];
  grid: AlsEvidenceGridActual;
}

export interface AlsEvidenceDifference {
  sheet: string;
  key: string;
  code: string;
  expected?: unknown;
  actual?: unknown;
}

export interface AlsEvidenceSheetReport {
  sheet: string;
  /** 仅 Matrix 网格报告：原 sheet 名 `Matrix<N>#<OID>` 的 OID 段；不改原 sheetName，用于区分同 label 异 OID。 */
  matrixOid?: string;
  total: number;
  matched: number;
  mismatched: number;
  missing: number;
  extra: number;
  unverified: number;
  /** matched / total；额外、遗漏与未核项计入分母；不做跨表整体平均。 */
  consistencyRate: number | null;
  differences: readonly AlsEvidenceDifference[];
  unverifiedItems: readonly string[];
}

export interface AlsEvidenceReport {
  ok: boolean;
  sheetId?: string;
  source: AlsEvidenceSource;
  sheets: readonly AlsEvidenceSheetReport[];
  differences: readonly AlsEvidenceDifference[];
  unverified: readonly string[];
}
