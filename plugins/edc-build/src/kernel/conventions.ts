/** 经验规则引擎：七条 ConventionRule 按 EDC 族收窄后依次应用（appliesTo 含 'any' 或命中族 id 才生效）。
 *  规则全部是纯变换；id 稳定，与知识种子一一对应（K1–K7 的规则面）。 */
import type { BuildSpec, DraftLogicSpec, FormSpec } from '../model/build-spec.js';
import { EdcBuildError } from '../errors.js';

export interface ConventionRule {
  id: string;
  appliesTo: { edcFamilies: readonly string[] };
  apply(spec: BuildSpec): BuildSpec;
}

/** K6：draftName = DEV_<项目>_V<版本>_<DDMonYYYY>；项目/版本必须落在 [A-Za-z0-9._-] 白名单内
 *  （进入 OID/文件名语义，不留注入面；版本号允许点分如 0.1），违例抛 DRAFT_META_INVALID；
 *  日期非法时保持原值不动（不猜日期）。 */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DRAFT_NAME_TOKEN = /^[A-Za-z0-9._-]+$/;
export function draftNameOf(project: string, draftVersion: string, draftDate: string): string {
  if (!DRAFT_NAME_TOKEN.test(project) || !DRAFT_NAME_TOKEN.test(draftVersion)) {
    throw new EdcBuildError('DRAFT_META_INVALID', `project/draftVersion 含白名单 [A-Za-z0-9._-] 之外的字符：${project}/${draftVersion}`);
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(draftDate.trim());
  if (!match) return '';
  // DDMonYYYY 的 DD 是两位（benchmark-dimensions 也按 \d{2} 判定）：保留前导零，不去掉。
  const day = match[3];
  const month = MONTHS[Number(match[2]) - 1];
  if (!month) return '';
  const year = Number(match[1]);
  const dayNumber = Number(day);
  if (dayNumber < 1 || dayNumber > 31) return '';
  // 真实日期校验（按月天数含闰年）：UTC 构造回读一致才算有效，02-30 之类伪日期不造名。
  const probe = new Date(Date.UTC(year, Number(match[2]) - 1, dayNumber));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== Number(match[2]) - 1 || probe.getUTCDate() !== dayNumber) return '';
  return `DEV_${project}_V${draftVersion}_${day}${month}${match[1]}`;
}

/** 访视名 → 扁平夹 OID：去非字母数字、大写、截到 8 字符；冲突时尾缀序号（仍 ≤8）。 */
export function folderOidOf(visit: string, taken: Set<string>): string {
  let base = visit.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (!base) base = 'FOLDER';
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  for (let n = 1; ; n += 1) {
    const candidate = `${base.slice(0, 8 - String(n).length)}${n}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/** K1（rave）：draft 模式下逻辑层只保留系统级最小集（受试者标识派生＋受试者名唯一性＋当前时间戳），
 *  编码/Lab/Email 配置清零；full 模式保留为开关，规则不动逻辑层。 */
export const DRAFT_LOGIC: DraftLogicSpec = {
  checks: [
    { oid: 'CF_DRV_USUBJID', description: 'Derive subject identifier' },
    { oid: 'Set_Subject_Name', description: 'Set subject name uniqueness' },
  ],
  derivations: [{ oid: 'DRV_NOW', expression: '@NOW()' }],
  customFunctions: [{ oid: 'C_DRV_USUBJID' }],
  coderTerms: [],
  labMappings: [],
  emailAlerts: [],
};

function ruleLogicDraft(spec: BuildSpec): BuildSpec {
  if (spec.logicMode !== 'draft') return spec;
  return { ...spec, draftMeta: { ...spec.draftMeta, logic: structuredClone(DRAFT_LOGIC) } };
}

/** K2（rave）：界面文案只填 PreText，HeaderText 与 HelpText 恒空；helpNote 是审核备注，保留。
 *  文案迁移：PreText（trim 后）为空且 HeaderText 非空 → HeaderText 文案迁入 PreText 再清空（实测 Draft_03
 *  有字段文案写在 HeaderText，直接清空会丢文案）；两者都空 → 不造标签，OID 记入 spec.notes；
 *  PreText 已有而被清掉的 HeaderText/HelpText 非空 → 计数入 notes（P2）。 */
function rulePretextOnly(spec: BuildSpec): BuildSpec {
  const noLabel: string[] = [];
  let droppedTexts = 0;
  const forms = spec.forms.map((form) => ({
    ...form,
    fields: form.fields.map((field) => {
      const preEmpty = !(field.preText ?? '').trim();
      const header = (field.headerText ?? '').trim();
      const help = (field.helpText ?? '').trim();
      const next = { ...field, headerText: '', helpText: '' };
      if (preEmpty && header) next.preText = field.headerText.trim();
      if (preEmpty && !header) noLabel.push(`${form.oid}.${field.oid}`);
      if (!preEmpty && (header || help)) droppedTexts += 1;
      return next;
    }),
  }));
  const notes = [...(spec.notes ?? [])];
  if (noLabel.length) {
    const shown = noLabel.slice(0, 40).join(', ');
    notes.push(`K2: ${noLabel.length} 个字段 PreText/HeaderText 均为空，未造标签: ${shown}${noLabel.length > 40 ? ', …' : ''}`);
  }
  if (droppedTexts > 0) notes.push(`K2: ${droppedTexts} 个字段因 PreText 已有值而丢弃非空 HeaderText/HelpText`);
  return { ...spec, forms, notes };
}

/** K3 待审标注前缀（benchmark 与规则共用同一常量，禁止另写一份字符串）。 */
export const K3_NOTE_PREFIX = 'NOTE: to be configured as ';

/** K3（通用，限初始 DEV 草稿阶段）：动态搜索列表/动态选项不预置，降级 LongText 并以待人工审核标注保留原组件名。
 *  真实导出的控件名带空格/变体（`Dynamic SearchList`、`DynamicSearchList`、`Dynamic Options`），
 *  按 /dynamic/i 前缀匹配，不做精确枚举。成熟设计规范可使用动态组件（见知识种子 K3）。
 *  标注落在 helpNote（emit 写入 HelpText 列）；helpText 原本非空被标注覆盖时计数入 notes（P2）。 */
function ruleConventionalControls(spec: BuildSpec): BuildSpec {
  let overridden = 0;
  const forms = spec.forms.map((form: FormSpec): FormSpec => ({
    ...form,
    fields: form.fields.map((field) => {
      if (!/^dynamic/i.test(field.controlType.trim())) return field;
      if ((field.helpText ?? '').trim()) overridden += 1;
      return {
        ...field,
        controlType: 'LongText',
        helpNote: `${K3_NOTE_PREFIX}${field.controlType} in Rave Studio (pending manual review)`,
      };
    }),
  }));
  const notes = [...(spec.notes ?? [])];
  if (overridden > 0) notes.push(`K3: ${overridden} 个字段的非空 HelpText 被待审标注覆盖`);
  return { ...spec, forms, notes };
}

/** K4（rave）：码表 Specify 一律 false；Other 配对文本字段保留（本规则不删任何字段）。 */
function ruleOtherPaired(spec: BuildSpec): BuildSpec {
  return {
    ...spec,
    dictionaries: spec.dictionaries.map((dictionary) => ({
      ...dictionary,
      entries: dictionary.entries.map((entry) => ({ ...entry, specify: false })),
    })),
  };
}

/** K5（rave）：确保「全量＋唯一」两矩阵结构（人工语义，2026-12-16 人工版实测）。
 *  命名按规范：All_CRF（OID=ALL_CRF）＋Unique_CRF（OID=U_CRF）；网格 sheet 名由 emit 按真实
 *  Rave 导出写法归一（Matrix1#ALLCRF / Matrix2#UCRF）。
 *  U_CRF 网格与 ALL_CRF 网格表头完全相同，每张表单恰好一个 X、落在 ALL 表头的首个夹列
 *  （用真实表头单元格，不写死 'Subject'）。
 *  识别已有矩阵用归一后的精确 OID/名称（ALL_CRF/U_CRF/All_CRF/Unique_CRF → ALLCRF/UCRF），
 *  不用前缀正则。no-op 条件：U 矩阵已有网格且有表单行——仅声明而无网格（draft04_conv 实况）
 *  视为缺失，照常构建 U_CRF 网格（参考库无 ALL 网格表头时以文件夹清单合成表头）。 */
function normalizedOid(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}
export function isAllMatrix(matrix: { oid: string; name: string }): boolean {
  return normalizedOid(matrix.oid) === 'ALLCRF' || normalizedOid(matrix.name) === 'ALLCRF';
}
export function isUniqueMatrix(matrix: { oid: string; name: string }): boolean {
  return normalizedOid(matrix.oid) === 'UCRF' || normalizedOid(matrix.name) === 'UCRF';
}
function ruleTwoMatrices(spec: BuildSpec): BuildSpec {
  // 合规条件：U 矩阵已有网格且有表单行，且网格内每张表单恰有一个 X（X 数≠1 不合规，重建）。
  const compliantUnique = (matrix: { oid: string; name: string; gridMissing?: boolean; grid?: { rows: string[][] } }): boolean =>
    isUniqueMatrix(matrix) && !matrix.gridMissing && !!matrix.grid && matrix.grid.rows.length > 0
    && matrix.grid.rows.every((row) => row.slice(1).filter((cell) => (cell ?? '').trim()).length === 1);
  const uniqueWithGrid = spec.matrices.some(compliantUnique);
  if (uniqueWithGrid) return spec;
  const allFormOids = spec.forms.map((form) => form.oid);
  const kept = spec.matrices.filter((matrix) => !isUniqueMatrix(matrix));
  const built = [...kept];
  if (!built.some(isAllMatrix)) {
    built.push({ oid: 'ALL_CRF', name: 'All_CRF', formOids: allFormOids });
  }
  const allEntry = built.find(isAllMatrix)!;
  const header = allEntry.grid ? [...allEntry.grid.header] : ['Matrix: Unique_CRF', ...spec.folders.map((folder) => folder.oid)];
  const firstFolder = header[1];
  const rows = allFormOids.map((oid) => {
    const row = [oid];
    if (firstFolder) row.push('X');
    return row;
  });
  built.push({ oid: 'U_CRF', name: 'Unique_CRF', formOids: allFormOids, placement: 'single-first-folder', grid: { header, rows } });
  return { ...spec, matrices: built };
}

/** K6（通用）：草稿命名；日期/项目缺失时保持原 draftName（编译侧已给占位），不造数。 */
function ruleDraftNaming(spec: BuildSpec): BuildSpec {
  const name = draftNameOf(spec.project, spec.draftMeta.draftVersion, spec.draftMeta.draftDate);
  return name ? { ...spec, draftName: name } : spec;
}

/** 表单 OID 归一：2026-12-19 依据 9 个真实项目人工 ALS 统计，表单 OID 普遍带序号数字（PR4、VS2、LB10），
 *  规范 ^[A-Z][A-Z0-9]{0,7}$：大写字母开头，其后大写字母或数字，总长 ≤8；去非字母数字与前导数字。 */
function normalizedFormOid(oid: string): string {
  return oid.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^[0-9]+/, '');
}

/** K7（通用）：表单 OID 全大写域式缩写（规范 ^[A-Z][A-Z0-9]{0,7}$）、文件夹扁平 OID=访视码（≤8）；
 *  单位走字段不走 UnitDictionary——BuildSpec 不建模单位码表，凡 dictionary 引用
 *  以 UNIT 开头的字段一律摘除引用（unit 值保留在字段上）。
 *  文件夹 OID 已是访视码形状（大写字母数字 ≤8）时保持不变（幂等；真实导出的 OID 如 AE/C1D1 即达标），
 *  仅在形状不达标时按名字重新归一。
 *  归一化会改 OID，必须同步重写所有引用结构（矩阵 formOids＋网格首列/夹列、folderRows 首列、
 *  formVisitCounts 键），否则编译产物仍指旧 OID（P-19）；归一化后空 OID 或跨表单撞 OID 直接抛错
 *  fail-closed，不静默合并/串数据。 */
function ruleConventionalStructure(spec: BuildSpec): BuildSpec {
  const taken = new Set<string>();
  const folderOidByOld = new Map<string, string>();
  const folders = spec.folders.map((folder) => {
    if (/^[A-Z0-9_]{1,8}$/.test(folder.oid)) {
      taken.add(folder.oid);
      folderOidByOld.set(folder.oid, folder.oid);
      return folder;
    }
    const others = new Set(spec.folders.filter((entry) => entry !== folder).map((entry) => entry.oid));
    for (const oid of taken) others.add(oid);
    const oid = folderOidOf(folder.name || folder.oid, others);
    taken.add(oid);
    folderOidByOld.set(folder.oid, oid);
    return { ...folder, oid };
  });
  const formOidByOld = new Map<string, string>();
  const originalByNew = new Map<string, string>();
  const forms = spec.forms.map((form) => {
    const oid = normalizedFormOid(form.oid);
    if (!oid) {
      throw new EdcBuildError('OID_EMPTY', `K7 归一化后表单 OID 为空（原 OID「${form.oid}」不含字母或去前导数字后为空）`);
    }
    const previous = originalByNew.get(oid);
    if (previous !== undefined && previous !== form.oid) {
      throw new EdcBuildError('FORM_OID_NOT_UNIQUE', `K7 归一化后表单 OID 撞名：「${form.oid}」与「${previous}」都归一为「${oid}」，拒绝静默合并`);
    }
    originalByNew.set(oid, form.oid);
    formOidByOld.set(form.oid, oid);
    return {
      ...form,
      oid,
      fields: form.fields.map((field) => {
        const next = { ...field };
        if (next.dictionary !== undefined && /^UNIT/i.test(next.dictionary)) {
          delete next.dictionary;
          if (!next.unit) next.unit = '';
        }
        return next;
      }),
    };
  });
  // 引用同步：网格数据行首列是表单 OID、夹列（含表头）是文件夹 OID；稀疏空洞（undefined/''）原样保留。
  const remapFormCell = (cell: string) => (cell === '' ? cell : formOidByOld.get(cell) ?? cell);
  const remapFolderCell = (cell: string) => (cell === '' ? cell : folderOidByOld.get(cell) ?? cell);
  const matrices = spec.matrices.map((matrix) => ({
    ...matrix,
    formOids: matrix.formOids.map((oid) => formOidByOld.get(oid) ?? oid),
    ...(matrix.grid ? {
      grid: {
        header: matrix.grid.header.map((cell, index) => (index === 0 ? cell : remapFolderCell(cell))),
        rows: matrix.grid.rows.map((row) => row.map((cell, index) => (index === 0 ? remapFormCell(cell) : remapFolderCell(cell)))),
      },
    } : {}),
  }));
  const folderRows = spec.folderRows?.map((row) => row.map((cell, index) => (index === 0 ? remapFolderCell(cell) : cell)));
  const formVisitCounts = Object.fromEntries(
    Object.entries(spec.draftMeta.formVisitCounts).map(([oid, count]) => [formOidByOld.get(oid) ?? oid, count]),
  );
  return {
    ...spec,
    forms,
    folders,
    matrices,
    ...(folderRows ? { folderRows } : {}),
    draftMeta: { ...spec.draftMeta, formVisitCounts },
  };
}

export const CONVENTION_RULES: readonly ConventionRule[] = [
  { id: 'logic-draft', appliesTo: { edcFamilies: ['rave'] }, apply: ruleLogicDraft },
  { id: 'pretext-only', appliesTo: { edcFamilies: ['rave'] }, apply: rulePretextOnly },
  { id: 'conventional-controls', appliesTo: { edcFamilies: ['any'] }, apply: ruleConventionalControls },
  { id: 'other-paired', appliesTo: { edcFamilies: ['rave'] }, apply: ruleOtherPaired },
  { id: 'two-matrices', appliesTo: { edcFamilies: ['rave'] }, apply: ruleTwoMatrices },
  { id: 'draft-naming', appliesTo: { edcFamilies: ['any'] }, apply: ruleDraftNaming },
  { id: 'conventional-structure', appliesTo: { edcFamilies: ['any'] }, apply: ruleConventionalStructure },
];

export function ruleById(id: string): ConventionRule {
  const rule = CONVENTION_RULES.find((entry) => entry.id === id);
  if (!rule) throw new Error(`CONVENTION_RULE_NOT_FOUND: ${id}`);
  return rule;
}

/** 按族收窄后依次应用：规则声明含 'any' 或包含该族 id 才生效。only 给定时只应用表中这些 id
 *  （对账 expected 用：只应用结构类规范 K2/K3/K4/K5/K7，不含逻辑层与草稿元数据）。 */
export function applyConventions(spec: BuildSpec, edcFamily: string, only?: readonly string[]): BuildSpec {
  let working = spec;
  for (const rule of CONVENTION_RULES) {
    if (only && !only.includes(rule.id)) continue;
    const families = rule.appliesTo.edcFamilies;
    if (families.includes('any') || families.includes(edcFamily)) working = rule.apply(working);
  }
  return working;
}
