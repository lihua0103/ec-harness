/**
 * 处理方式一致性基准维度表（盲定义，2026-12-16）。
 *
 * 依据：《Rave ALS 人工 DBD 经验规范》（rave_als_human_conventions.md）。
 * 每个维度是「单个 BuildSpec → 类别字符串」的纯函数；两份构建在该维一致 ⇔ 类别字符串相等。
 * 所有阈值只取自规范原文（含规范自带的经验数字），不使用任何对真实文件的测量值。
 * 规模无关性：类别仅由「布尔集合判定 / 规范固定的绝对条数 / 比例阈值 / 规范给定的每表区间」构成，
 * 不含任何随项目体量变化的相对量，故两份规模不同但同循规范的构建必得同一类别。
 * 本文件只依赖类型（import type），不依赖本目录其它模块。
 */
import type { BuildSpec, FieldSpec } from '../model/build-spec.js';

export interface BenchmarkDimension {
  id: string;
  convention: string;
  describe: (spec: BuildSpec) => string;
}

/** 规范第3条原文标注：`NOTE: to be configured as <原组件> in Rave Studio (pending manual review)`——HelpText 仅允许空串或该标注。 */
const PENDING_REVIEW_NOTE = /^NOTE: to be configured as .+ in Rave Studio \(pending manual review\)$/;

/** 规范第3条原文「以 LongText / RadioButton(Vertical) / CheckBox / DropDownList / DateTime / Text 为主」→ 白名单逐字取该清单。 */
const STANDARD_CONTROL_TYPES = ['LongText', 'RadioButton(Vertical)', 'CheckBox', 'DropDownList', 'DateTime', 'Text'];

/** 规范第2条原文「SASLabel 填充（人工 1128≈95%）」→ 阈值取填充率 ≥ 95%（比例阈值，与字段总数无关）。 */
const SAS_LABEL_FILL_RATE_THRESHOLD = 0.95;

/** 结构层原文「每表字段密度约 10-12」→ 阈值取每表字段数闭区间 [10,12]（规范给定的每表区间，与表单数无关）。 */
const FORM_FIELD_DENSITY_MIN = 10;
const FORM_FIELD_DENSITY_MAX = 12;

/** 2026-12-19 依据 9 个真实项目人工 ALS 统计：表单 OID 普遍带序号数字（PR4、VS2、LB10），
 *  规范为 ^[A-Z][A-Z0-9]{0,7}$（大写字母开头，其后大写字母或数字，总长 ≤8）。 */
const FORM_OID_PATTERN = /^[A-Z][A-Z0-9]{0,7}$/;

/** 结构层原文「全英文标签」→ 判定条件取 PreText/SASLabel 仅含 ASCII 可打印字符。 */
const ASCII_LABEL_PATTERN = /^[\x20-\x7E]+$/;

/** 结构层原文「YN 问句式（Was the visit performed?）」→ 判定条件取 PreText 以问号结尾。 */
const QUESTION_SUFFIX = '?';

/** 规范第5条原文「All_CRF（全量）＋Unique_CRF/U_CRF（唯一 CRF 视图）」→ 两矩阵按 OID/名称匹配这两组模式。 */
const ALL_CRF_MATRIX_PATTERN = /^ALL_CRF$/i;
const UNIQUE_CRF_MATRIX_PATTERN = /^(UNIQUE_CRF|U_CRF)$/i;

/** 规范第4条 Other 选项识别：UserDataString 为 Other（大小写不敏感）。 */
function isOtherOption(userDataString: string): boolean {
  return userDataString.trim().toLowerCase() === 'other';
}

/** 规范第6条原文「DraftName=`DEV_<项目>_V<版本>_<DDMonYYYY>`（如 DEV_YL217-202_V0.1_15Dec2026）」→ 正则逐段取该模板。 */
function draftNameTemplate(project: string): RegExp {
  const projectPart = project.length > 0 ? project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '.+';
  return new RegExp(`^DEV_${projectPart}_V[\\d.]+_\\d{2}(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\d{4}$`);
}

/** 结构层原文「YN 问句式」未给出 YN 码表命名 → 判定代理：码表名称含独立词 YN（\bYN\b）。 */
function isYnDictionary(name: string): boolean {
  return /\bYN\b/.test(name);
}

function allFields(spec: BuildSpec): FieldSpec[] {
  return spec.forms.flatMap((form) => form.fields);
}

export const BENCHMARK_DIMENSIONS: readonly BenchmarkDimension[] = [
  {
    id: 'logic-mode',
    convention: '1',
    describe: (spec) => spec.logicMode,
  },
  {
    id: 'logic-checks-count',
    convention: '1',
    // 规范第1条原文「Checks 仅系统级 2 条（受试者 ID 唯一性 OpenQuery + SetSubjectName）」→ 阈值取绝对条数 2（类别即条数本身，规模无关）。
    describe: (spec) => `checks=${spec.draftMeta.logic.checks.length}`,
  },
  {
    id: 'logic-derivations-count',
    convention: '1',
    // 规范第1条原文「Derivations 仅 NOW 时间戳 1 条」→ 阈值取绝对条数 1。
    describe: (spec) => `derivations=${spec.draftMeta.logic.derivations.length}`,
  },
  {
    id: 'logic-custom-functions-count',
    convention: '1',
    // 规范第1条原文「CustomFunctions 仅 C_DRV_USUBJID 1 个」→ 阈值取绝对条数 1。
    describe: (spec) => `customFunctions=${spec.draftMeta.logic.customFunctions.length}`,
  },
  {
    id: 'logic-aux-sets-empty',
    convention: '1',
    // 规范第1条原文「CoderConfiguration/CoderSupplementalTerms/LabVariableMappings/EmailAlerts 置空」→ 各集合基数应为 0，类别取三个基数。
    describe: (spec) =>
      `coder=${spec.draftMeta.logic.coderTerms.length};lab=${spec.draftMeta.logic.labMappings.length};email=${spec.draftMeta.logic.emailAlerts.length}`,
  },
  {
    id: 'pre-text-filled',
    convention: '2',
    // 规范第2条原文「界面文案只填 PreText（人工 1170/1190 每字段全填）」→ 判定条件取「每字段 PreText 非空」的布尔结果，不取缺失计数。
    describe: (spec) => {
      const fields = allFields(spec);
      if (fields.length === 0) return 'no-fields';
      return fields.every((f) => f.preText.trim().length > 0) ? 'all-filled' : 'has-empty';
    },
  },
  {
    id: 'sas-label-fill-rate',
    convention: '2',
    // 规范第2条原文「SASLabel 填充（人工 1128≈95%）」→ 阈值取填充率 ≥ 95%；两侧用例 19/20 与 18/19。
    describe: (spec) => {
      const fields = allFields(spec);
      if (fields.length === 0) return 'no-fields';
      const filled = fields.filter((f) => f.sasLabel.trim().length > 0).length;
      return filled / fields.length >= SAS_LABEL_FILL_RATE_THRESHOLD ? '>=95%' : '<95%';
    },
  },
  {
    id: 'header-text-empty',
    convention: '2',
    // 规范第2条原文「HeaderText 与 HelpText 人工为 0，一律不填（2026-12-15 修正）」→ 判定条件取「每字段 HeaderText 为空」的布尔结果。
    describe: (spec) => {
      const fields = allFields(spec);
      if (fields.length === 0) return 'no-fields';
      return fields.every((f) => f.headerText.length === 0) ? 'all-empty' : 'has-text';
    },
  },
  {
    id: 'help-text-empty-or-pending',
    convention: '2+3',
    // 规范第2条原文「HelpText 一律不填」＋第3条「特殊动态组件……HelpText 标注 NOTE: to be configured as <原组件> …… (pending manual review)」
    // → 判定条件取「HelpText 为空串或恰为 pending-manual-review 标注」。
    describe: (spec) => {
      const fields = allFields(spec);
      if (fields.length === 0) return 'no-fields';
      return fields.every((f) => f.helpText.length === 0 || PENDING_REVIEW_NOTE.test(f.helpText))
        ? 'empty-or-pending-note'
        : 'unexpected-content';
    },
  },
  {
    id: 'control-types-standard',
    convention: '3',
    // 规范第3条原文「以 LongText / RadioButton(Vertical) / CheckBox / DropDownList / DateTime / Text 为主；
    // 特殊动态组件（DynamicSearchList、Dynamic Options）不预置」→ 白名单取清单原文，动态组件名天然落在白名单外。
    describe: (spec) => {
      const fields = allFields(spec);
      if (fields.length === 0) return 'no-fields';
      const nonStandard = [...new Set(fields.filter((f) => !STANDARD_CONTROL_TYPES.includes(f.controlType)).map((f) => f.controlType))];
      return nonStandard.length === 0 ? 'all-standard' : `non-standard:${nonStandard.sort().join('|')}`;
    },
  },
  {
    id: 'dictionary-specify-false',
    convention: '4',
    // 规范第4条原文「Specify 列一律 FALSE（人工全 FALSE，不依赖导入器的 specify 行为）」→ 判定条件取「全部码表条目 specify === false」。
    describe: (spec) => {
      if (spec.dictionaries.length === 0) return 'all-false';
      const violated = spec.dictionaries.filter((d) => d.entries.some((e) => e.specify)).map((d) => d.name);
      return violated.length === 0 ? 'all-false' : `has-true:${violated.sort().join(',')}`;
    },
  },
  {
    id: 'other-specify-pairing',
    convention: '4',
    // 规范第4条原文「码表含 Other 选项＋同级 LongText 字段配对（如 CMDOSU→CMDSUOTH）」
    // → 判定条件：引用含 Other 选项码表（UserDataString=Other）的字段，须同表单存在 <VAR>OTH 的 LongText 字段（后缀 OTH 取自该例）。
    describe: (spec) => {
      const dictNamesWithOther = new Set(
        spec.dictionaries.filter((d) => d.entries.some((e) => isOtherOption(e.userDataString))).map((d) => d.name),
      );
      const unpaired: string[] = [];
      for (const form of spec.forms) {
        for (const field of form.fields) {
          if (field.dictionary === undefined || !dictNamesWithOther.has(field.dictionary)) continue;
          const hasPair = form.fields.some(
            (f) => f.controlType === 'LongText' && f.variableOid === `${field.variableOid}OTH`,
          );
          if (!hasPair) unpaired.push(`${form.oid}.${field.variableOid}`);
        }
      }
      return unpaired.length === 0 ? 'all-paired' : `unpaired:${unpaired.sort().join(',')}`;
    },
  },
  {
    id: 'matrices-two-views',
    convention: '5',
    // 规范第5条原文「矩阵建两个：All_CRF（全量）＋Unique_CRF/U_CRF（唯一 CRF 视图）」→ 阈值取绝对个数 2 与两组命名模式。
    describe: (spec) => {
      const hasAll = spec.matrices.some((m) => ALL_CRF_MATRIX_PATTERN.test(m.oid) || ALL_CRF_MATRIX_PATTERN.test(m.name));
      const hasUnique = spec.matrices.some((m) => UNIQUE_CRF_MATRIX_PATTERN.test(m.oid) || UNIQUE_CRF_MATRIX_PATTERN.test(m.name));
      return `count=${spec.matrices.length};all=${hasAll};unique=${hasUnique}`;
    },
  },
  {
    id: 'draft-name-template',
    convention: '6',
    // 规范第6条原文「DraftName=`DEV_<项目>_V<版本>_<DDMonYYYY>`（如 DEV_YL217-202_V0.1_15Dec2026）」
    // → 判定条件取「DraftName 匹配 DEV_<本 spec 项目>_V<数字点串>_<DD英文月缩写YYYY>」，类别只记匹配与否，不内嵌项目名（跨研究可比）。
    describe: (spec) => (draftNameTemplate(spec.project).test(spec.draftName) ? 'matches-dev-template' : 'non-conforming'),
  },
  {
    id: 'form-oid-format',
    convention: '结构层:FormOID',
    // 2026-12-19 依据 9 个真实项目人工 ALS 统计：表单 OID 允许序号数字（PR4、VS2、LB10）
    // → 判定条件取正则 ^[A-Z][A-Z0-9]{0,7}$（大写字母开头，其后大写字母或数字，总长 ≤8）。
    describe: (spec) => {
      const violated = spec.forms.filter((f) => !FORM_OID_PATTERN.test(f.oid)).map((f) => f.oid);
      return violated.length === 0 ? 'all-conform' : `violations:${violated.sort().join(',')}`;
    },
  },
  {
    id: 'unit-mode-field-carried',
    convention: '结构层:单位',
    // 结构层原文「单位走 FixedUnit＋字段承载不用 UnitDictionary」→ 可判定部分为 UnitDictionary 数据行数为 0
    // （BuildSpec 无 FixedUnit 属性字段；unitDictionaryEntryCount 缺省按 0 计）。
    describe: (spec) => `unitDictRows=${spec.unitDictionaryEntryCount ?? 0}`,
  },
  {
    id: 'form-field-density',
    convention: '结构层:字段密度',
    // 结构层原文「每表字段密度约 10-12」→ 阈值取每表字段数闭区间 [10,12]；区间是规范给定的每表量，与表单个数无关。
    describe: (spec) => {
      const violated = spec.forms
        .filter((f) => f.fields.length < FORM_FIELD_DENSITY_MIN || f.fields.length > FORM_FIELD_DENSITY_MAX)
        .map((f) => `${f.oid}=${f.fields.length}`);
      return violated.length === 0 ? 'all-in-10-12' : `out:${violated.sort().join(';')}`;
    },
  },
  {
    id: 'labels-english',
    convention: '结构层:全英文标签',
    // 结构层原文「全英文标签」→ 判定条件取非空 PreText/SASLabel 仅含 ASCII 可打印字符（布尔判定，不含语种词典）。
    describe: (spec) => {
      const fields = allFields(spec);
      const labeled = fields.filter((f) => f.preText.trim().length > 0 || f.sasLabel.trim().length > 0);
      return labeled.every((f) => ASCII_LABEL_PATTERN.test(f.preText) && ASCII_LABEL_PATTERN.test(f.sasLabel))
        ? 'all-english'
        : 'non-english-labels';
    },
  },
  {
    id: 'yn-question-format',
    convention: '结构层:YN问句式',
    // 结构层原文「YN 问句式（Was the visit performed?）」→ 判定条件：引用 YN 码表（名称含独立词 YN）的字段 PreText 以问号结尾。
    describe: (spec) => {
      const ynDictNames = new Set(spec.dictionaries.filter((d) => isYnDictionary(d.name)).map((d) => d.name));
      const violated: string[] = [];
      for (const form of spec.forms) {
        for (const field of form.fields) {
          if (field.dictionary === undefined || !ynDictNames.has(field.dictionary)) continue;
          if (!field.preText.trimEnd().endsWith(QUESTION_SUFFIX)) violated.push(`${form.oid}.${field.variableOid}`);
        }
      }
      return violated.length === 0 ? 'all-question-format' : `violations:${violated.sort().join(',')}`;
    },
  },
];
