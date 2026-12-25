/** 人工 ALS（数据库设计导出）统一规范模型：供「AI 库设计对照人工 ALS」消费。
 *  三类来源（Rave SpreadsheetML、新导出变体 B、新导出变体 C）映射到同一形状；只有类型定义。 */

export type AlsFormat = 'spreadsheet-ml' | 'export-b' | 'export-c' | 'export-unknown';

export interface AlsSource { fileName?: string; bytes: number; sha256: string }

export interface AlsFolder { oid: string; name: string; ordinal: number | null; eventType: string | null }

export interface AlsForm { oid: string; name: string; folderOids: string[]; active: boolean | null; isLog: boolean | null; ordinal: number | null }

export interface AlsField {
  formOid: string;
  oid: string;
  ordinal: number | null;
  label: string | null;
  dataFormat: string | null;
  controlType: string | null;
  required: boolean | null;
  active: boolean | null;
  dictionary: string | null;
  unitDictionary: string | null;
  variable: string | null;
  sasLabel: string | null;
}

export interface AlsDictionaryEntry { codedValue: string | null; userValue: string | null }

export interface AlsDictionary { oid: string; name: string | null; entries: AlsDictionaryEntry[] }

export interface AlsMatrix { name: string; visits: string[]; formVisits: Array<{ formOid: string; visits: string[] }> }

export interface AlsDesign {
  format: AlsFormat;
  source: AlsSource;
  folders: AlsFolder[];
  forms: AlsForm[];
  fields: AlsField[];
  dictionaries: AlsDictionary[];
  matrices: AlsMatrix[];
  checkCount: number;
  warnings: string[];
}
