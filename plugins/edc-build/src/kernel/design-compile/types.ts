/** 库设计草稿编译的类型合同：设计 JSON（与 AlsDesign 对齐，去掉 format/source/warnings/checkCount）、
 *  编译结果信封与 BuildSpec 附加元数据（BuildSpec 未建模的 Rave 列：Ordinal / IsLog / 码表 OID / 游离字段）。 */
import type { AlsDictionary, AlsField, AlsFolder, AlsForm } from '../../model/als-design.js';
import type { BuildSpec, FieldSpec } from '../../model/build-spec.js';

export interface DesignInput {
  project: string;
  edcFamily: 'rave';
  draftVersion?: string;
  date?: string;
  folders: AlsFolder[];
  forms: AlsForm[];
  fields: AlsField[];
  dictionaries: AlsDictionary[];
}

export interface DesignSpecSummary {
  forms: number;
  fields: number;
  folders: number;
  dictionaries: number;
}

export interface DesignCompileResult {
  alsBase64: string;
  sha256: string;
  draftName: string;
  specSummary: DesignSpecSummary;
  warnings: string[];
}

export interface ValidatedDesign {
  project: string;
  edcFamily: 'rave';
  draftVersion: string;
  date: string;
  draftName: string;
  folders: AlsFolder[];
  forms: AlsForm[];
  fields: AlsField[];
  dictionaries: AlsDictionary[];
  warnings: string[];
}

export interface DesignFolderMeta {
  oid: string;
  ordinal: number | null;
}

export interface DesignFormMeta {
  oid: string;
  ordinal: number | null;
  isLog: boolean | null;
}

export interface DesignFieldMeta {
  formOid: string;
  oid: string;
  ordinal: number | null;
}

export interface DesignDictionaryMeta {
  name: string;
  oid: string;
}

/** 游离字段：lenient 模式下 formOid 非空但指向未定义表单，仍保留并写入 Fields sheet。 */
export interface DesignExtraField {
  formOid: string;
  field: FieldSpec;
  ordinal: number | null;
}

export interface DesignMeta {
  folders: DesignFolderMeta[];
  forms: DesignFormMeta[];
  fields: DesignFieldMeta[];
  dictionaries: DesignDictionaryMeta[];
  extraFields?: DesignExtraField[];
}

export interface DraftBuildSpec extends BuildSpec {
  designMeta?: DesignMeta;
}

export interface NormalizeOptions {
  fileName?: string;
  project?: string;
  draftVersion?: string;
  date?: string;
}
