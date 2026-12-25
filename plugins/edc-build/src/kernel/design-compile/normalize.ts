/** 任意格式 ALS 工作簿 → 设计 JSON：先经 readAlsWorkbook 统一读入，再原样转成设计形状
 *  （不按命名/引用/格式丢对象；空 OID 对象与空 formOid 字段由 lenient 校验丢弃并告警）。
 *  只补记 readAlsWorkbook 丢弃的元数据类信息（非 ALL_CRF 矩阵、checks、eventType）。 */
import { readAlsWorkbook } from '../../model/als-workbook.js';
import type { AlsDesign } from '../../model/als-design.js';
import type { DesignInput, NormalizeOptions } from './types.js';

function projectOf(options: NormalizeOptions): string {
  if (options.project?.trim()) return options.project.trim().replace(/[^A-Za-z0-9._-]+/g, '_') || 'ALS';
  if (options.fileName) {
    const base = options.fileName.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '');
    if (base) return base;
  }
  return 'ALS';
}

function addDroppedMetadataWarnings(als: AlsDesign, warnings: string[]): void {
  const matrices = als.matrices ?? [];
  const dropped = matrices.filter((matrix) => matrix.name.toUpperCase().replace(/[^A-Z0-9]/g, '') !== 'ALLCRF');
  if (dropped.length > 0) {
    const names = dropped.slice(0, 5).map((matrix) => matrix.name).join(', ');
    warnings.push(`matrices not migrated: ${dropped.length}（仅迁移 ALL_CRF；${names}${dropped.length > 5 ? ', …' : ''}）`);
  }
  if (als.checkCount > 0) warnings.push(`checks not migrated: ${als.checkCount}`);
  if (als.format === 'export-unknown') warnings.push('source format export-unknown: 仅迁移可识别部分');
}

export function alsDesignToInput(als: AlsDesign, options: NormalizeOptions = {}): { design: DesignInput; warnings: string[] } {
  const warnings = [...(als.warnings ?? [])];
  const folders = (als.folders ?? []).map((folder) => ({
    oid: (folder.oid ?? '').trim(),
    name: (folder.name ?? '').trim(),
    ordinal: folder.ordinal ?? null,
    eventType: folder.eventType?.trim() || null,
  }));
  const withEventType = folders.filter((folder) => folder.eventType !== null).length;
  if (withEventType > 0) warnings.push(`folders eventType not represented in Rave SpreadsheetML: ${withEventType}`);
  const dictionaries = (als.dictionaries ?? []).map((dictionary) => ({
    oid: (dictionary.oid ?? '').trim(),
    name: dictionary.name?.trim() || null,
    entries: (dictionary.entries ?? []).map((entry) => ({
      codedValue: entry.codedValue?.trim() || null,
      userValue: entry.userValue?.trim() || null,
    })),
  }));
  const forms = (als.forms ?? []).map((form) => {
    const folderList: string[] = [];
    for (const rawFolder of form.folderOids ?? []) {
      const folderOid = (rawFolder ?? '').trim();
      if (folderOid && !folderList.includes(folderOid)) folderList.push(folderOid);
    }
    return {
      oid: (form.oid ?? '').trim(),
      name: form.name?.trim() || (form.oid ?? '').trim(),
      folderOids: folderList,
      active: form.active ?? null,
      isLog: form.isLog ?? null,
      ordinal: form.ordinal ?? null,
    };
  });
  const fields = (als.fields ?? []).map((field) => ({
    formOid: (field.formOid ?? '').trim(),
    oid: (field.oid ?? '').trim(),
    ordinal: field.ordinal ?? null,
    label: field.label?.trim() || null,
    dataFormat: field.dataFormat?.trim() || null,
    controlType: field.controlType?.trim() || null,
    required: field.required ?? null,
    active: field.active ?? null,
    dictionary: field.dictionary?.trim() || null,
    unitDictionary: field.unitDictionary?.trim() || null,
    variable: field.variable?.trim() || null,
    sasLabel: field.sasLabel?.trim() || null,
  }));
  addDroppedMetadataWarnings(als, warnings);
  const design: DesignInput = {
    project: projectOf(options),
    edcFamily: 'rave',
    folders,
    forms,
    fields,
    dictionaries,
  };
  if (options.draftVersion !== undefined) design.draftVersion = options.draftVersion;
  if (options.date !== undefined) design.date = options.date;
  return { design, warnings };
}

export async function readAndNormalizeAlsWorkbook(input: Uint8Array, options: NormalizeOptions = {}): Promise<{ design: DesignInput; warnings: string[] }> {
  const als = await readAlsWorkbook(input, options.fileName ? { fileName: options.fileName } : {});
  return alsDesignToInput(als, options);
}
