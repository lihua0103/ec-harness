// 临床业务标准目录：CDISC（SDTMIG / CDASH / ADaM / 受控术语 / UCUM / ISO 8601 / SAS V5）
// 与公司规范（Rave ALS 约定、DVP 模板结构）。只收录已核实内容；实务注解单列为 draft，
// 由角色卡与 manifest guidance 引用，确保 Run 中的角色带着对应标准工作。
export type ClinicalStandardRuleStatus = 'verified' | 'draft';

export interface ClinicalStandardRule {
  readonly id: string;
  readonly text: string;
  readonly status: ClinicalStandardRuleStatus;
  readonly source?: string;
}

export interface ClinicalStandard {
  readonly id: string;
  readonly name: { readonly zh: string; readonly en: string };
  readonly body: 'CDISC' | 'company';
  readonly version: string;
  readonly source: string;
  readonly appliesTo: readonly string[];
  readonly rules: readonly ClinicalStandardRule[];
}

const ROLE_STANDARD_IDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'clinical.dbd': [
    'cdisc.sdtmig-v3-3-variable-naming',
    'cdisc.iso-8601-datetime',
    'cdisc.sdtm-controlled-terminology',
    'cdisc.ucum-unit',
    'cdisc.sdtmig-v3-3-visits',
    'cdisc.sdtmig-v3-3-coding',
    'cdisc.adam-bds',
    'cdisc.sas-transport-naming',
    'cdisc.cdash',
    'company.als-rave-conventions',
  ],
  'clinical.edc-builder': [
    'cdisc.sdtmig-v3-3-variable-naming',
    'cdisc.iso-8601-datetime',
    'cdisc.sdtm-controlled-terminology',
    'cdisc.ucum-unit',
    'cdisc.sdtmig-v3-3-visits',
    'cdisc.sdtmig-v3-3-coding',
    'cdisc.adam-bds',
    'cdisc.sas-transport-naming',
    'cdisc.cdash',
    'company.als-rave-conventions',
  ],
  'clinical.dm-programmer': [
    'cdisc.sdtmig-v3-3-variable-naming',
    'cdisc.iso-8601-datetime',
    'cdisc.sdtm-controlled-terminology',
    'cdisc.sdtmig-v3-3-visits',
    'cdisc.sdtmig-v3-3-coding',
    'cdisc.sas-transport-naming',
    'company.dvp-template-schema',
  ],
  'clinical.dm-lead': [
    'cdisc.sdtmig-v3-3-variable-naming',
    'cdisc.iso-8601-datetime',
    'cdisc.sdtm-controlled-terminology',
    'cdisc.sdtmig-v3-3-visits',
    'cdisc.sdtmig-v3-3-coding',
    'cdisc.sas-transport-naming',
    'company.dvp-template-schema',
  ],
  'clinical.dm': [
    'cdisc.sdtmig-v3-3-variable-naming',
    'cdisc.iso-8601-datetime',
    'cdisc.sdtm-controlled-terminology',
    'cdisc.sdtmig-v3-3-visits',
    'cdisc.sdtmig-v3-3-coding',
    'cdisc.adam-bds',
    'cdisc.cdash',
  ],
  'clinical.medical': [
    'cdisc.sdtm-controlled-terminology',
    'cdisc.sdtmig-v3-3-coding',
  ],
  'clinical.stats': [
    'cdisc.sdtmig-v3-3-variable-naming',
    'cdisc.iso-8601-datetime',
    'cdisc.sdtmig-v3-3-visits',
    'cdisc.adam-bds',
    'cdisc.sas-transport-naming',
  ],
  'clinical.qc': [
    'cdisc.sdtmig-v3-3-variable-naming',
    'cdisc.iso-8601-datetime',
    'cdisc.sdtm-controlled-terminology',
    'cdisc.sas-transport-naming',
    'company.als-rave-conventions',
    'company.dvp-template-schema',
    'practice.consistency-check',
  ],
  'clinical.pm': [
    'practice.delivery-acceptance',
    'company.dvp-template-schema',
  ],
  'clinical.stat-programmer': [
    'cdisc.sdtmig-v3-3-variable-naming',
    'cdisc.iso-8601-datetime',
    'cdisc.sdtm-controlled-terminology',
    'cdisc.adam-bds',
    'cdisc.sas-transport-naming',
  ],
});

const appliesToOf = (standardId: string): readonly string[] =>
  Object.freeze(Object.entries(ROLE_STANDARD_IDS)
    .filter(([, ids]) => ids.includes(standardId))
    .map(([roleId]) => roleId));

const SDTMIG_SOURCE = 'https://www.cdisc.org/standards/foundational/sdtmig/sdtmig-v3-3/html';
const SDTM_CT_SOURCE = 'https://evs.nci.nih.gov/ftp1/CDISC/SDTM/SDTM%20Terminology.txt';

const STANDARD_LIST: readonly ClinicalStandard[] = [
  {
    id: 'cdisc.sdtmig-v3-3-variable-naming',
    name: { zh: 'SDTMIG 3.3 变量命名与主题变量', en: 'SDTMIG v3.3 Variable Naming and Topic Variables' },
    body: 'CDISC',
    version: '3.3',
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf('cdisc.sdtmig-v3-3-variable-naming'),
    rules: [
      {
        id: 'sdtm-variable-naming',
        text: '变量名=2位域代码前缀+后缀(--)；主题：Events--TERM、Interventions--TRT、Findings--TESTCD。',
        status: 'verified',
        source: SDTMIG_SOURCE,
      },
    ],
  },
  {
    id: 'cdisc.iso-8601-datetime',
    name: { zh: 'ISO 8601 日期时间', en: 'ISO 8601 Date and Time' },
    body: 'CDISC',
    version: 'ISO 8601',
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf('cdisc.iso-8601-datetime'),
    rules: [
      {
        id: 'iso-8601-datetime',
        text: 'ISO 8601存日期时间；可完整/部分/不完整。',
        status: 'verified',
        source: SDTMIG_SOURCE,
      },
    ],
  },
  {
    id: 'cdisc.sdtm-controlled-terminology',
    name: { zh: 'SDTM 受控术语', en: 'SDTM Controlled Terminology' },
    body: 'CDISC',
    version: 'NCIt 26.11e',
    source: `${SDTMIG_SOURCE}; ${SDTM_CT_SOURCE}`,
    appliesTo: appliesToOf('cdisc.sdtm-controlled-terminology'),
    rules: [
      {
        id: 'sdtm-ct-stat-sex',
        text: '--STAT=NOT DONE未做；SEX=F/M/INTERSEX/U（U未知）。',
        status: 'verified',
        source: `${SDTMIG_SOURCE}; ${SDTM_CT_SOURCE}`,
      },
    ],
  },
  {
    id: 'cdisc.ucum-unit',
    name: { zh: 'UCUM 单位码表', en: 'UCUM Unit Codelist' },
    body: 'CDISC',
    version: 'CDISC UNIT codelist',
    source: 'https://www.cdisc.org/kb/articles/ucum-and-cdisc-codelists',
    appliesTo: appliesToOf('cdisc.ucum-unit'),
    rules: [
      {
        id: 'ucum-unit-subset',
        text: 'UNIT为UCUM规范化子集；合法表达未必在码表。',
        status: 'verified',
        source: 'https://www.cdisc.org/kb/articles/ucum-and-cdisc-codelists',
      },
    ],
  },
  {
    id: 'cdisc.sdtmig-v3-3-visits',
    name: { zh: 'SDTMIG 3.3 访视（SV/TV）', en: 'SDTMIG v3.3 Visits (SV/TV)' },
    body: 'CDISC',
    version: '3.3',
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf('cdisc.sdtmig-v3-3-visits'),
    rules: [
      {
        id: 'sv-visits',
        text: 'SV域集中访视（VISITNUM/VISIT）；访视名申办方自定义。',
        status: 'verified',
        source: SDTMIG_SOURCE,
      },
      {
        id: 'visit-short-names',
        text: '访视短码全名对照单列、全库一致。',
        status: 'draft',
        source: '实务注解（待临床专家确认）',
      },
    ],
  },
  {
    id: 'cdisc.sdtmig-v3-3-coding',
    name: { zh: 'SDTMIG 3.3 医学编码与字典派生变量', en: 'SDTMIG v3.3 Medical Coding and Dictionary-Derived Variables' },
    body: 'CDISC',
    version: '3.3',
    source: SDTMIG_SOURCE,
    appliesTo: appliesToOf('cdisc.sdtmig-v3-3-coding'),
    rules: [
      {
        id: 'coding-derived',
        text: 'AETERM原始术语主题，修改放AEMODIFY；AEDECOD=MedDRA PT、AEBODSYS=SOC；CMDECOD=WHO Drug通用名、CMCLAS=药物分类、ATC等额外用补充限定变量；MedDRA/WHODrug授权字典不内嵌。',
        status: 'verified',
        source: SDTMIG_SOURCE,
      },
      {
        id: 'atc-naming',
        text: 'ATC命名按项目与现行IG。',
        status: 'draft',
        source: '实务注解（待临床专家确认）',
      },
    ],
  },
  {
    id: 'cdisc.adam-bds',
    name: { zh: 'ADaM 基本数据结构（BDS）派生变量', en: 'ADaM BDS Derived Variables' },
    body: 'CDISC',
    version: 'ADaM BDS',
    source: 'https://www.cdisc.org/kb/examples/adam-basic-data-structure-bds-using-paramcd-80288192',
    appliesTo: appliesToOf('cdisc.adam-bds'),
    rules: [
      {
        id: 'adam-bds-vars',
        text: '派生变量PARAMCD/PARAM/AVISIT/AVISITN=AVISIT数值/ADY=分析相对天。',
        status: 'verified',
        source: 'https://www.cdisc.org/kb/examples/adam-basic-data-structure-bds-using-paramcd-80288192',
      },
    ],
  },
  {
    id: 'cdisc.sas-transport-naming',
    name: { zh: 'SAS V5 传输文件命名限制', en: 'SAS V5 Transport File Naming' },
    body: 'CDISC',
    version: 'SAS V5 Transport',
    source: 'https://www.cdisc.org/kb/articles/short-history-cdisc-and-sas-transport-files',
    appliesTo: appliesToOf('cdisc.sas-transport-naming'),
    rules: [
      {
        id: 'sas-v5-names',
        text: '变量名≤8字符源自SAS V5传输；域数据集名2位域代码。',
        status: 'verified',
        source: 'https://www.cdisc.org/kb/articles/short-history-cdisc-and-sas-transport-files',
      },
    ],
  },
  {
    id: 'cdisc.cdash',
    name: { zh: 'CDASH 采集标准', en: 'CDASH Collection Standard' },
    body: 'CDISC',
    version: 'CDASH',
    source: 'https://www.cdisc.org/standards/foundational/cdash',
    appliesTo: appliesToOf('cdisc.cdash'),
    rules: [
      {
        id: 'cdash-mapping',
        text: '待确认：CDASH面向CRF、标准变量名映射SDTM；一CRF多域变量；映射复杂不可假定等同。',
        status: 'draft',
        source: 'https://www.cdisc.org/standards/foundational/cdash',
      },
    ],
  },
  {
    id: 'company.als-rave-conventions',
    name: { zh: 'Rave ALS 构建约定', en: 'Rave ALS Conventions' },
    body: 'company',
    version: 'edc-build knowledge manifest',
    source: 'plugins/edc-build/knowledge/manifest.json',
    appliesTo: appliesToOf('company.als-rave-conventions'),
    rules: [
      {
        id: 'als-conventions',
        text: 'OID全大写域式缩写、新建≤8字符；草稿DEV_<项目>_V<版本>_<DDMonYYYY>；界面仅PreText，HeaderText/HelpText留空。',
        status: 'draft',
        source: 'plugins/edc-build/knowledge/manifest.json',
      },
    ],
  },
  {
    id: 'company.dvp-template-schema',
    name: { zh: 'DVP 模板结构规范', en: 'DVP Template Schema' },
    body: 'company',
    version: 'DVP-TEMPLATE-SCHEMA',
    source: 'docs/DVP-TEMPLATE-SCHEMA.md',
    appliesTo: appliesToOf('company.dvp-template-schema'),
    rules: [
      {
        id: 'dvp-oid-sdtm',
        text: 'OID命名遵循SDTM变量名。',
        status: 'verified',
        source: 'docs/DVP-TEMPLATE-SCHEMA.md',
      },
    ],
  },
  {
    id: 'practice.consistency-check',
    name: { zh: '一致性检查实务注解', en: 'Consistency Check Practice Notes' },
    body: 'company',
    version: '2026-12-19',
    source: '实务注解（待临床专家确认）',
    appliesTo: appliesToOf('practice.consistency-check'),
    rules: [
      {
        id: 'qc-consistency-rule-categories',
        text: '一致性检查的官方规则类别清单待确认。',
        status: 'draft',
        source: '实务注解（待临床专家确认）',
      },
    ],
  },
  {
    id: 'practice.delivery-acceptance',
    name: { zh: '交付验收实务注解', en: 'Delivery Acceptance Practice Notes' },
    body: 'company',
    version: '2026-12-19',
    source: '实务注解（待临床专家确认）',
    appliesTo: appliesToOf('practice.delivery-acceptance'),
    rules: [
      {
        id: 'pm-delivery-acceptance',
        text: '交付验收须含标准符合性检查结论。',
        status: 'draft',
        source: '实务注解（待临床专家确认）',
      },
    ],
  },
];

const freezeRule = (rule: ClinicalStandardRule): ClinicalStandardRule => Object.freeze({ ...rule });
const freezeStandard = (standard: ClinicalStandard): ClinicalStandard => Object.freeze({
  ...standard,
  name: Object.freeze({ ...standard.name }),
  appliesTo: Object.freeze([...standard.appliesTo]),
  rules: Object.freeze(standard.rules.map(freezeRule)),
});

/** 平台收录的全部临床标准（只读、深度冻结）。 */
export const CLINICAL_STANDARDS: readonly ClinicalStandard[] = Object.freeze(STANDARD_LIST.map(freezeStandard));

/** 提示词里的标准短标签：让每条规则一行、按标准分组且总长可控。 */
const STANDARD_TAGS: Readonly<Record<string, string>> = Object.freeze({
  'cdisc.sdtmig-v3-3-variable-naming': 'SDTM',
  'cdisc.iso-8601-datetime': 'ISO',
  'cdisc.sdtm-controlled-terminology': 'CT',
  'cdisc.ucum-unit': 'UCUM',
  'cdisc.sdtmig-v3-3-visits': 'SV',
  'cdisc.sdtmig-v3-3-coding': '编码',
  'cdisc.adam-bds': 'ADaM',
  'cdisc.sas-transport-naming': 'SAS',
  'cdisc.cdash': 'CDASH',
  'company.als-rave-conventions': 'ALS',
  'company.dvp-template-schema': 'DVP',
  'practice.consistency-check': '一致性',
  'practice.delivery-acceptance': '交付',
});

/** 某角色适用的标准（按 CLINICAL_STANDARDS 声明顺序）；未知角色返回空数组。 */
export function standardsForRole(roleId: string): readonly ClinicalStandard[] {
  const ids = ROLE_STANDARD_IDS[roleId];
  if (!ids) return Object.freeze([]);
  return Object.freeze(CLINICAL_STANDARDS.filter((standard) => ids.includes(standard.id)));
}

/** 角色的标准提示词段：按标准分组、每条规则一行，draft 条目前加「（待临床专家确认）」。
 *  无适用标准的角色返回空串；有规则时以「【遵循标准】」开头。 */
export function standardsGuidanceForRole(roleId: string): string {
  const standards = standardsForRole(roleId);
  if (!standards.length) return '';
  const lines = ['【遵循标准】'];
  let currentStandard = '';
  for (const standard of standards) {
    const tag = STANDARD_TAGS[standard.id] ?? standard.id;
    for (const rule of standard.rules) {
      const prefix = standard.id === currentStandard ? '' : `${tag}：`;
      currentStandard = standard.id;
      const draft = rule.status === 'draft' ? '（待临床专家确认）' : '';
      const body = rule.text.endsWith('。') ? rule.text.slice(0, -1) : rule.text;
      lines.push(`${prefix}${draft}${body}`);
    }
  }
  return lines.join('\n');
}
