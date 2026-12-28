/** dm-dvp 方法知识种子：平台知识服务只接受 SafeSeed
 *  （{knowledgeId, abstraction:{applicability,method,validationStrategy,limitations,syntheticCases,version}}）。
 *
 *  独立编写纪律：abstraction 为自包含判据与合成案例，不含项目名、真实数据、运行 ID、路径或可识别信息。
 *  method 正文只保留 EDC 无关的判据；EDC 方言仅作为通用概念出现，不复制任何实例。稳定 knowledgeId
 *  与主题映射保留在本文件与 knowledge/manifest.json。导入是否成功只取决于部署安装的 checker：
 *  插件不自造 checker、不自报批准；无 checker 时导入失败关闭并如实降级 seedState。
 */
import type { SafeAbstraction, SafeSeed, CardMeta } from '@ec-clinical/platform-knowledge/safety';
import { readFileSync } from 'node:fs';

export const DVP_PLUGIN_ID = 'dm-dvp';
export const DVP_SEED_VERSION = '2026.12.22.1';

/** 插件知识清单（knowledge/manifest.json）：主题全集、决策点等合同以这份声明为准，代码里不另抄一份。 */
export interface DvpKnowledgeManifest {
  taxonomy?: { topics?: unknown; topicGroups?: unknown };
  decisionPoints?: unknown;
}
export function loadDvpManifest(): DvpKnowledgeManifest {
  return JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')) as DvpKnowledgeManifest;
}
const declaredStrings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.trim() !== '')
    ? [...value]
    : undefined;

/** 知识主题全集 = manifest taxonomy.topics（2026-12-27 用户裁定：不在代码里写死主题清单）。此前代码里
 *  写死的 5 组并集只有 10 个主题，漏掉清单里声明过的 standards 与 change-mark——"检索全部主题"时
 *  临床业务标准类种子（SDTM 命名、ISO8601 CT、编码与访视）检索不到，是真实检索缺口。 */
export const DVP_KNOWLEDGE_TOPICS: readonly string[] = (() => {
  const topics = declaredStrings(loadDvpManifest().taxonomy?.topics);
  if (!topics) throw new Error('DVP_MANIFEST_TAXONOMY_INVALID');
  return [...new Set(topics)];
})();

/** 必查决策点（retrievalRequirement=REQUIRED）声明的主题：从清单读取，供门禁提示与自检使用。 */
export const DVP_REQUIRED_RETRIEVAL_TOPICS: readonly string[] = (() => {
  const points = loadDvpManifest().decisionPoints;
  if (!Array.isArray(points)) return [];
  return [...new Set(points.flatMap((point) => {
    const entry = point as { retrievalRequirement?: unknown; topics?: unknown } | null;
    return entry?.retrievalRequirement === 'REQUIRED' ? (declaredStrings(entry.topics) ?? []) : [];
  }))];
})();

/** 方法主题组 = manifest taxonomy.topicGroups（数据驱动；代码里不另抄常量）。
 *  每组的值必须是 taxonomy.topics 已声明的知识主题；缺失或形状非法即失败关闭。 */
function loadMethodTopicGroups(): { names: string[]; map: Record<string, string[]> } {
  const groups = loadDvpManifest().taxonomy?.topicGroups;
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) throw new Error('DVP_MANIFEST_TAXONOMY_INVALID');
  const declared = new Set(DVP_KNOWLEDGE_TOPICS);
  const names: string[] = [];
  const map: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(groups as Record<string, unknown>)) {
    if (!name.trim() || !Array.isArray(value) || value.length === 0) throw new Error('DVP_MANIFEST_TAXONOMY_INVALID');
    const topics: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string' || !item.trim() || !declared.has(item.trim())) {
        throw new Error('DVP_MANIFEST_TAXONOMY_INVALID');
      }
      topics.push(item.trim());
    }
    names.push(name.trim());
    map[name.trim()] = [...new Set(topics)];
  }
  if (names.length === 0) throw new Error('DVP_MANIFEST_TAXONOMY_INVALID');
  return { names, map };
}
const METHOD_TOPIC_GROUPS = loadMethodTopicGroups();
export const METHOD_TOPICS: readonly string[] = Object.freeze([...METHOD_TOPIC_GROUPS.names]);
export type MethodTopic = string;
export const METHOD_TOPIC_MAP: Readonly<Record<string, readonly string[]>> = Object.freeze(METHOD_TOPIC_GROUPS.map);

/** 全部知识主题（manifest 声明的全集）。 */
export const ALL_METHOD_TOPICS: string[] = [...DVP_KNOWLEDGE_TOPICS];

/** knowledgeId → 主题（manifest seeds 的索引口径；主题词面同时写入正文，便于关键词检索）。
 *  这里的 topics 是插件侧独立编写并随包发布的目录元数据，不是请求/模型产物：
 *  平台 SafeSeed 要求 {knowledgeId, topics, abstraction}，topics 参与 checker 允许键。 */
export const DVP_SEED_TOPICS: Readonly<Record<string, readonly string[]>> = {
  'dm-dvp.template.discipline': ['template', 'writer'],
  'dm-dvp.firewhen.dialect': ['firewhen', 'render'],
  'dm-dvp.protocol.extraction': ['protocol', 'extraction'],
  'dm-dvp.uat.boundaries': ['uat', 'boundary'],
  'dm-dvp.cases.design': ['cases', 'design'],
  'dm-dvp.changemark.format': ['template', 'change-mark'],
  'dm-dvp.bulkwrite.scale': ['template', 'writer'],
  'dm-dvp.conventions.evidence': ['template'],
  'dm-dvp.visits.evidence': ['template', 'writer', 'design'],
  'dm-dvp.classification.visit-matrix': ['template', 'design'],
  'dm-dvp.id.matrix-suffix': ['template'],
  'dm-dvp.text.density': ['template'],
  'dm-dvp.template.knobs': ['template', 'writer'],
  'dm-dvp.conventions.querytype-vocab': ['template', 'writer'],
  'dm-dvp.dynamic.type-map': ['template', 'writer'],
  'dm-dvp.conventions.form-name-language': ['template', 'writer'],
  'dm-dvp.fieldlevel.boolean-source': ['writer', 'template'],
  'dm-dvp.id.merged-cell-tokens': ['template', 'design'],
  'dm-dvp.compare.derivations-page': ['template', 'design'],
  'dm-dvp.manualreview.atom-structure': ['uat', 'design'],
  'dm-dvp.template.material-contract': ['template', 'writer'],
  // KT-1 两张场景判定卡：主题面沿用既有登记词表（不新增主题）。
  'dm-dvp.visits.conditional-required-matrix': ['template', 'writer', 'design'],
  'dm-dvp.datewindow.anchor-unit-boundary': ['template', 'firewhen'],
  // 临床业务标准种子：统一归入 standards 主题，并保留各自最相关的既有主题。
  'dm-dvp.standards.sdtm-naming': ['standards', 'template'],
  'dm-dvp.standards.iso8601-ct': ['standards', 'writer', 'template'],
  'dm-dvp.standards.coding-and-visits': ['standards', 'protocol', 'template'],
};

/** 主题名的常见别名（小写、可包含匹配）：模型常用自然语言或连字符写法。 */
const METHOD_TOPIC_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['fire-when', 'firewhen'], ['fire when', 'firewhen'], ['fire_when', 'firewhen'], ['firewhen', 'firewhen'],
  ['模板', 'template'], ['列语义', 'template'], ['工作簿结构', 'template'], ['sheet', 'template'], ['template', 'template'],
  ['方案', 'protocol'], ['pdf', 'protocol'], ['抽取', 'protocol'], ['提取', 'protocol'], ['protocol', 'protocol'],
  ['用例设计', 'cases'], ['用例集', 'cases'], ['测试用例设计', 'cases'],
  ['案例', 'cases'], ['case', 'cases'], ['设计', 'cases'], ['候选', 'cases'],
  ['用例', 'uat'], ['边界', 'uat'], ['测试', 'uat'], ['核查', 'uat'], ['uat', 'uat'],
];

export type MethodTopicMatch = 'exact' | 'alias' | 'all';

/** 把模型给的 topic（枚举值、清单声明的知识主题、别名或自然语言）归入检索主题。
 *  规则：方法主题组精确值 → manifest 声明的知识主题精确值（如 standards、change-mark、design）→
 *  主题名作为子串出现 → 别名 → 归不进去或没给 = null（检索清单声明的全部主题）。
 *  这是归类不是校验：不抛错，结果里如实报告 matched，让模型下一轮自己收窄。 */
export function resolveMethodTopic(raw: unknown): { topic: string | null; matched: MethodTopicMatch; topics: string[] } {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return { topic: null, matched: 'all', topics: ALL_METHOD_TOPICS };
  const exact = METHOD_TOPICS.find((topic) => topic === text);
  if (exact && METHOD_TOPIC_MAP[exact]) return { topic: exact, matched: 'exact', topics: [...METHOD_TOPIC_MAP[exact]] };
  // 清单里声明、但不属于方法主题组的知识主题：声明了多少就认多少（2026-12-27）。
  const declared = DVP_KNOWLEDGE_TOPICS.find((topic) => topic === text);
  if (declared) return { topic: declared, matched: 'exact', topics: [declared] };
  const nested = METHOD_TOPICS.find((topic) => text.includes(topic));
  if (nested && METHOD_TOPIC_MAP[nested]) return { topic: nested, matched: 'alias', topics: [...METHOD_TOPIC_MAP[nested]] };
  // 多个别名同时出现时取最长的（"用例设计" → cases，不被较短的"用例" → uat 抢先）
  const alias = METHOD_TOPIC_ALIASES
    .filter(([key]) => text.includes(key))
    .sort((a, b) => b[0].length - a[0].length)[0];
  if (alias && METHOD_TOPIC_MAP[alias[1]]) return { topic: alias[1], matched: 'alias', topics: [...METHOD_TOPIC_MAP[alias[1]]] };
  return { topic: null, matched: 'all', topics: ALL_METHOD_TOPICS };
}

/** 种子合同：cardMeta 必须显式给出（对象=场景判定卡，null=普通方法种子）。
 *  平台对非卡条目在检索体标 isCard:false；不设静默豁免，也不允许"缺省即卡"。 */
function seed(
  knowledgeId: string,
  abstraction: SafeAbstraction,
  cardMeta: CardMeta | null = null,
): SafeSeed {
  return { knowledgeId, topics: [...(DVP_SEED_TOPICS[knowledgeId] ?? [])], cardMeta, abstraction };
}

/** KT-1 合成卡 A 的元数据（架构文档 §4.4）：访视适用填列。 */
export const CARD_VISIT_APPLICABILITY: CardMeta = {
  scenarioFamily: 'visit-applicability',
  appliesTo: { pageSet: ['EC'], edcFamilies: ['any'] },
  evidenceSlots: [
    {
      slot: 'visit_list_per_form',
      sourcePriority: ['visit_activation_config', 'als_form_visit_matrix', 'event_window_correction'],
      requiredWhen: 'always',
      onMissing: 'leave_blank_and_flag',
    },
    {
      slot: 'conditional_required_definition',
      sourcePriority: ['als_display_and_required_columns'],
      requiredWhen: 'field_is_conditional',
      onMissing: 'exclude_rule_from_this_card_scope',
    },
  ],
  triage: [{ page: 'EC', rule: 'one_row_per_check_with_visit_column_filled_per_slot_result' }],
  // 与既有方法种子 dm-dvp.visits.evidence 同域：卡是它的结构化收口（refines），不是冲突；目标须先入库。
  conflictsWith: [{ knowledgeId: 'dm-dvp.visits.evidence', relation: 'refines' }],
};

/** KT-1 合成卡 B 的元数据（架构文档 §4.5）：日期窗锚点/单位/边界。
 *  conflictsWith 指向卡 A：refines 表示复用其访视判定结论、不推翻；写入时由服务层核对目标可达性。 */
export const CARD_DATE_WINDOW: CardMeta = {
  scenarioFamily: 'date-window',
  appliesTo: { pageSet: ['EC'], edcFamilies: ['any'] },
  evidenceSlots: [
    {
      slot: 'window_definition',
      sourcePriority: ['protocol_schedule_table', 'protocol_visit_windows_text'],
      requiredWhen: 'always',
      onMissing: 'exclude_rule_from_this_card_scope',
    },
    {
      slot: 'anchor_visit',
      sourcePriority: ['protocol_schedule_table', 'event_window_correction'],
      requiredWhen: 'window_is_relative',
      onMissing: 'leave_blank_and_flag',
    },
  ],
  triage: [{ page: 'EC', rule: 'one_row_per_window_check_with_boundary_rows_emitted' }],
  conflictsWith: [{ knowledgeId: 'dm-dvp.visits.conditional-required-matrix', relation: 'refines' }],
};

export const dvpSeeds: SafeSeed[] = [
  seed('dm-dvp.template.discipline', {
    applicability: [
      'template 主题：交付工作簿的页结构与列定义以当前规格为准',
      'writer 主题：写出前区分治理页、规则页与人工留档页',
    ],
    method:
      'template/writer 主题方法：先按当前规格确认页清单与每页列集合，再分层写出——治理页只出脚手架，'
      + '规则页写可机读规则，人工页保留执行留档列。人工执行结果列（TEST CASE 编号、评审意见、签署信息）'
      + '在写出端永远留空，由项目团队在留档流程内填写；辅助页不生成。未识别的枚举取值按“未识别”报告，'
      + '不猜测；候选工作簿不等于已验证交付。',
    validationStrategy: '合成页结构写出后，人工页的 TEST CASE 与评审意见列保持为空',
    limitations: [
      '不适用于未声明页结构的外部模板',
      '不携带任何项目的页名、列名、签署人或日期',
    ],
    syntheticCases: [
      { input: '合成页结构：治理页 2、规则页 1、人工页 1', expected: '写出 4 页；人工页的结果列留空' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.firewhen.dialect', {
    applicability: [
      '规则页书写方言按页区分：编程实现页逻辑列用 EDC 编程方言（fire when 域.字段 谓词），人工审阅页 Logic 列用字段中文名的人可读逻辑',
      'firewhen/render 主题：中间表示的解析与渲染纪律不随页变化；渲染目标是中间表示，不直接写入外部系统配置',
    ],
    method:
      '经验陈述：规则页逻辑列的书写方言按页选用——面向编程实现的页写 EDC 编程方言，面向人工审阅的页写字段中文名的人可读逻辑与临床含义取值，跨页套用同一方言属缺陷。'
      + '触发信号：写出前先确认目标页；同一工作簿内不同规则页的逻辑列写法不同。'
      + '为什么：两页读者不同——编程方言（fire when 域.字段 谓词）供系统解析与实现核对；'
      + '字段中文名加人可读逻辑供 DM/临床人工按业务含义审阅，编程记法与裸码值都会让人工审阅失真。'
      + '决策规则：编程页按 firewhen 纪律写——谓词伪代码先判结构化或叙述性，叙述性降级为自由文本并给诊断码，不硬拒；'
      + '缺失类算子映射 IsMissing，其否定映射 IsPopulated；'
      + '单比较否定在确认目标方言空值语义下翻转不改变触发行为时可翻转并留痕；空值语义不明时不翻转，留人工；'
      + 'AND 与 OR 混合嵌套输出 NEEDS_MANUAL_GROUPING，复合否定留人工改写标记，不自动改写以免语义漂移。'
      + '人读页 Logic 列写字段中文名的人可读逻辑：保留窗口边界、容差与行内注释；'
      + '取值写临床含义（剂量数值、措施名、等级文字），码值只作括注或不出现在人读页；'
      + '例外是规格明确要求写码值的列，按当前规格执行；无码值→含义对照证据时保留码值并进待确认清单，不意译。'
      + '常见误判：把 fire when 方言写进人读页（人工无法按含义核对）；把中文叙述逻辑写进编程页（不可解析，被误判叙述性而漏实现）；'
      + '把叙述性逻辑不分页一律降级；为对齐统计删改业务语义。'
      + '怎样验证：按页抽样互检——编程页逻辑可被 fire-when 解析判 structured；人读页 Logic 列含字段中文名且无 fire when 前缀、无裸码值；'
      + '两页方言互串按缺陷报告。渲染结果只是参考表示，不直接写入外部系统配置。',
    validationStrategy:
      'fire-when structured vs freeform detection; narrative logic degrades to freeform; '
      + 'is missing renders IsMissing operator; is not missing renders IsPopulated operator; '
      + 'mixed and/or grouping flagged NEEDS_MANUAL_GROUPING; page-scoped dialect: programming page '
      + 'parses as fire-when, human-review page keeps Chinese field-name readable logic',
    limitations: [
      '只覆盖逻辑列书写与中间表示的解析渲染纪律，不产出外部系统可直接执行的配置',
      '分页方言口径以当前交付规格的页定义为准；规格未声明页名时先确认再写，不臆测',
      '不携带任何项目的规则文本、字段名或目标系统名',
    ],
    syntheticCases: [
      { input: '合成逻辑 A > 1（编程页）', expected: '判定为结构化；比较算子与阈值保留' },
      { input: '合成逻辑 A is not missing', expected: '渲染为 IsPopulated' },
      { input: '合成人读页行：Logic 列写“给药日期早于入组日期 28 天以上”（字段中文名）', expected: '判为该页合法人可读形态，不改写为 fire when 方言' },
      { input: '合成编程页行：逻辑列为中文叙述句', expected: '降级 freeform 并给诊断码，不硬拒、不代改语义' },
    ],
    version: '1.1.0',
  }),
  seed('dm-dvp.protocol.extraction', {
    applicability: [
      'protocol 主题：输入为带文本层的文档，页区间由调用方给定',
      'extraction 主题：抽取结果只用于定位条款，不等于结构化数据',
    ],
    method:
      'protocol/extraction 主题方法：只读取文档文本层，按页区间返回文本并给出内容摘要用于版本追溯；'
      + '表格、图示与版式信息不在返回范围内，涉及版式判断时交人工复核。无文本层的输入返回 NEEDS_OCR，'
      + '不凭页面图像猜内容；加密文档直接拒绝（ENCRYPTED_PDF_UNSUPPORTED），不尝试绕过；'
      + '字符映射缺失时以占位符标注并计数，提示人工核对关键段落。',
    validationStrategy: '合成无文本层输入返回 NEEDS_OCR，不返回猜测内容',
    limitations: [
      '不做 OCR，不解析版式，也不产出结构化入排标准',
      '不携带任何项目的文档名、章节号或条款内容',
    ],
    syntheticCases: [
      { input: '合成无文本层文档', expected: '返回 NEEDS_OCR 诊断码，不返回猜测内容' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.uat.boundaries', {
    applicability: [
      'uat 主题：人工执行留档由项目团队在既定流程内完成',
      'boundary 主题：插件只统计、不代填、不代归档',
    ],
    method:
      'uat/boundary 主题方法：人工执行相关列只做计数与结构校验，写出端留空；插件不代执行、不代归档、'
      + '不回传受试者级标识或评审意见原文。解析端不读取治理页正文。所有生成物为候选，'
      + '结构正确不等于业务已验收，测试用例计数固定为 0 是写出端的结构约束。',
    validationStrategy: 'test case subject count forced to zero',
    limitations: [
      '不替代项目团队的留档流程与审核',
      '不回传受试者级标识、评审原文或签署信息',
    ],
    syntheticCases: [
      { input: '合成人工页含 2 条 TEST CASE 行', expected: '写出端 TEST CASE 列为空；解析端计数为 0' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.cases.design', {
    applicability: [
      'cases 主题：规则已具备可机读的查询类型与逻辑列',
      'design 主题：无法结构化的规则交人工设计',
    ],
    method:
      'cases/design 主题方法：为每条规则生成三类候选用例——应触发的正例、不应触发的反例、'
      + '从比较算子与空值语义推导的恰边界例（等号侧包含边界值）；无法结构化的规则（自由文本、混合分组）'
      + '标记为未决并交人工设计，不强行造用例。候选用例从未在任何系统执行，不构成验证证据；'
      + '执行成功、结构正确与独立业务核查是三件不同的事。',
    validationStrategy: '合成比较算子 >= 且边界值 10 时，恰边界用例包含等于 10 的输入',
    limitations: [
      '只产出候选用例，不产出执行报告或通过结论',
      '不携带任何项目的规则文本、表单名或字段名',
    ],
    syntheticCases: [
      { input: '合成规则比较算子 >= 边界值 10', expected: '恰边界用例包含等于 10 的输入' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.changemark.format', {
    applicability: [
      'change-mark 主题：变更标记动作列写作“动作/版本”',
      'template 主题：动作取值集合以当前规格声明为准',
    ],
    method:
      '变更标记动作方法：变更列按“动作/版本”解析，动作只接受已声明的集合（新增、删除、更新）；'
      + '未知动作按“未知动作”报告，不猜测为变更；只有版本号没有动作时只记录版本，动作留空。'
      + '非公司模板的变更列格式未确认时不套用本口径。',
    validationStrategy: 'change-mark action/version; unknown action is not a change mark',
    limitations: [
      '不适用于未声明动作集合的外部模板',
      '不携带任何项目的版本号、发布标识或签署信息',
    ],
    syntheticCases: [
      { input: '合成变更列 Add/V2.0 与 Bogus/V1', expected: '前者解析为动作 Add、版本 V2.0；后者报告未知动作' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.bulkwrite.scale', {
    applicability: [
      'template 与 writer 主题：规则清单条数大，单轮内联不现实',
      '清单来自当前输入的结构件或模板结构',
    ],
    method:
      'template/writer 主题方法：大清单以文件引用方式传入（每行一条的 NDJSON 或数组 JSON），'
      + '工具机械展开并在通知中回报每个内容区的展开条数；空行跳过；越界、缺文件与坏行按错误码拒绝，'
      + '不静默跳过。清单必须机械全量物化，不以抽样精选冒充全量；无输入证据的日期、版本与签署人留空。'
      + '规则内容的语义归类与文案仍由模型侧判断，插件只供展开与计数能力。',
    validationStrategy: '合成 NDJSON 含 2 条有效行与 1 个空行时展开 2 条并回报条数',
    limitations: [
      '只做展开与计数，不做规则内容的业务判断',
      '不携带任何项目的清单内容、文件路径或历史批次标识',
    ],
    syntheticCases: [
      { input: '合成 NDJSON：2 条有效行 + 1 个空行', expected: '展开 2 条并回报每个内容区条数；空行跳过' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.conventions.evidence', {
    applicability: [
      'template 主题：文案与结构惯例需有可复核的依据',
      '仅在依据可复核时引用惯例',
    ],
    method:
      'template 主题方法：差异提示文案按三型模板表达——缺失型、一致性型、时序型，句尾统一使用同一提示词；'
      + '核查标识的主体由表单缩写加序号组成；变更列在基线版留空，不做占位；访视列用真实访视名而不是概括词。'
      + '引用惯例必须附可复核依据与对标范围；单实例数值是基线不是通用规则，差异允许存在但需说明。',
    validationStrategy: '合成字段对 F1 与 F2 数值不一致时输出一致性型差异提示并以统一提示词收束',
    limitations: [
      '惯例只作为参考，不替代当前规格的措辞要求',
      '不携带任何项目的实例计数、表单缩写或对标产物标识',
    ],
    syntheticCases: [
      { input: '合成字段对 F1 与 F2 数值不一致', expected: '输出一致性型差异提示并以句尾提示词收束' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.visits.evidence', {
    applicability: [
      'template/writer/design 主题：条目清单带访视适用列且该列要求逐条交代',
      '访视适用证据来自访视×表单矩阵、访视激活配置与事件窗口定义',
      '访视适用列取值沿用当前规格的受控词表：跨访视恒成立填词表「全部访视」取值词（如 ALL），仅筛选期写 SCR，周期特异逐访视枚举真实访视名',
    ],
    method:
      '经验陈述：跨访视恒成立的检查，访视适用列填项目受控词表中表示「适用全部访视」的取值词（如 ALL）——这是受控词，不是含糊概括词；'
      + '周期特异的检查逐访视枚举真实访视名；二者不混用。'
      + '触发信号：条目清单带访视适用列，每条都要交代，与核查文本同级，不是可选装饰。'
      + '为什么：「全部访视」取值词是受控词，表达确定语义、覆盖可核对；周期特异检查若不逐访视枚举，遗漏即语义改变；'
      + '词表外或臆造的访视名无法与矩阵/激活配置对账。'
      + '决策规则：检查跨访视恒成立时填词表的「全部访视」取值词（如 ALL），不逐访视枚举；周期特异的检查逐访视枚举真实访视名；二者不混用；'
      + '仅筛选期写 SCR（语义=检查触发或数据来源仅限筛选期，按当前规格词表定义；规格未定义语义时不套用）；'
      + '项目词表没有「全部访视」取值词时才逐访视枚举；不使用词表外或臆造的访视名；'
      + '判定证据按可得性取用——条目自身访视激活配置（若有）优先，其次表单×访视矩阵推导，再由事件/窗口定义校正，跨表单条目取交集；'
      + '个别行证据不足就留空并进待确认清单——既不猜名，也不因个别行缺证据放弃整列，更不整列静默留空。'
      + '常见误判：把恒成立检查枚举成一串具体访视（遗漏即漏覆盖）；把周期特异检查写成「全部访视」取值词；取值词与具体访视清单混填；'
      + '用词表外概括词或臆造访视名代替证据；为对齐统计改动业务语义。'
      + '怎样验证：逐行核对检查逻辑有无访视限定——恒成立行取词表的「全部访视」取值词、筛选期行按规格语义取 SCR、周期特异行逐访视枚举且可追溯到矩阵或激活配置证据；'
      + '写簿结果按列回报空值率与空值行标识，整列空或部分空都要在交付汇报中处置（回填/待确认/说明依据）。',
    validationStrategy:
      '合成条目在矩阵中归属两个访视时填两个真实访视名；矩阵无该表单行时留空并列入待确认清单；'
      + '检查无访视限定条件时填词表的「全部访视」取值词（如 ALL）不逐访视枚举，周期特异检查逐访视枚举真实访视名，二者不混用',
    limitations: [
      '矩阵与事件定义都缺失时不推导，逐条留空并给待确认清单',
      '与「访视取舍」类经验分工：那条管何时全覆盖、何时逐访视的判断，本条管落列的取值词；判断冲突以项目规格与证据为准',
      'SCR 等取值词语义以当前规格词表定义为准，规格未定义语义时不套用；词表无「全部访视」取值词时逐访视枚举',
      '不携带任何项目的访视名、表单名或矩阵实例',
    ],
    syntheticCases: [
      { input: '合成条目在访视矩阵中归属 V1 与 V3', expected: '访视适用列填 V1、V3 真实访视名' },
      { input: '合成条目的表单在矩阵中无行', expected: '留空并进待确认清单，不猜访视名' },
      { input: '合成检查不含访视限定条件（任何激活访视都触发）', expected: '访视适用列填词表的「全部访视」取值词（如 ALL），不逐访视枚举' },
      { input: '合成检查仅比较筛选期与基线字段，规格词表已定义 SCR', expected: '访视适用列写 SCR；规格未定义 SCR 语义时不套用' },
      { input: '合成项目词表无「全部访视」取值词', expected: '跨访视恒成立检查也逐访视枚举真实访视名，不臆造词表外取值' },
    ],
    version: '1.1.0',
  }),
  seed('dm-dvp.classification.visit-matrix', {
    applicability: [
      'template 与 design 主题：条目归类依赖当前访视设计与表单定义',
      '归类是模型侧逐条识别，插件不代劳',
    ],
    method:
      'template/design 主题方法：跨页归类分三问——逐访视对逐表单的显示控制归访视矩阵区；'
      + '少数条件表单在特定人群或时点的显示归动态区；跨周期访视触发的核查归规则区并在标识上带周期坐标后缀。'
      + '矩阵区的追加表单放条件数据表单，而不是逐访视表单。读当前访视设计与结构件逐条判断，'
      + '插件内不写死归类规则。',
    validationStrategy: '合成条目为逐访视显示控制时归访视矩阵区，不归动态区',
    limitations: [
      '没有访视矩阵定义时不套用此口径',
      '不携带任何项目的访视名、表单名或条目计数',
    ],
    syntheticCases: [
      { input: '合成条目：逐访视对逐表单的显示控制', expected: '归访视矩阵区，不归动态区' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.id.matrix-suffix', {
    applicability: [
      'template 主题：标识主体由表单缩写加序号构成',
      '仅当周期坐标可从输入推导时追加矩阵后缀',
    ],
    method:
      'template 主题方法：当核查只在某访视与某周期的矩阵单元触发时，在标识主体后追加周期坐标后缀（矩阵后缀）；'
      + '全体周期共用的规则不加后缀。周期坐标必须能从访视矩阵定义或规则条件推导；推导不出就留待人工标注，'
      + '不猜坐标，也不给所有规则统一加后缀。',
    validationStrategy: '合成规则仅在某周期触发时标识带矩阵后缀；跨周期共用规则不带后缀',
    limitations: [
      '无访视矩阵定义时不加后缀',
      '不携带任何项目的访视名、周期坐标或标识实例',
    ],
    syntheticCases: [
      { input: '合成规则仅在某周期触发', expected: '标识带周期坐标的矩阵后缀；跨周期共用规则不带' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.text.density', {
    applicability: [
      'template 主题：跨表引用记法随实际跨表比例变化',
      '注释与句尾变体按当前规格要求保留',
    ],
    method:
      'template 主题方法：跨表引用才用带括号的“表单.字段”记法，同表内字段裸写，不做全局包裹；'
      + '逻辑列允许行内注释补充业务口径，注释不是噪音；句尾提示词的主形态与合法变体都保留，不强行归一。'
      + '为对齐统计而删改业务语义属缺陷，记法密度应随真实跨表比例变化。',
    validationStrategy: '合成逻辑文本含同表字段引用与一条行内注释时，字段裸写且注释原样保留',
    limitations: [
      '只约束记法与保留策略，不改正文含义',
      '不携带任何项目的表单名、字段名或计数',
    ],
    syntheticCases: [
      { input: '合成逻辑文本含同表字段引用与一条行内注释', expected: '同表字段裸写；注释原样保留' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.template.knobs', {
    applicability: [
      'template 与 writer 主题：模板形态以当前输入证据为准',
      '旋钮默认值保持通用模板形态',
    ],
    method:
      'template/writer 主题方法：先识别当前输入的模板形态（页清单、列集合、页序），再逐项决定形态旋钮；'
      + '识别不出的旋钮用通用默认值，并在交付汇报中标注“未识别，用默认”。交付汇报必须逐旋钮写明最终取值'
      + '与依据，静默套用默认视为缺陷；插件不预设任何项目惯例，也不把默认值当项目证据。',
    validationStrategy: '合成形态证据缺少查询类型列时对应旋钮取关闭，并在汇报中写明取值与依据',
    limitations: [
      '未提供形态证据时只能用通用默认值并标注',
      '不携带任何项目的页名、列名或旋钮取值实例',
    ],
    syntheticCases: [
      { input: '合成形态证据：无查询类型列', expected: '对应旋钮取关闭；汇报写明取值与依据' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.conventions.querytype-vocab', {
    applicability: [
      'template 主题：EditChecks 页查询类型列只能取已登记枚举，且每行必填、严禁留空',
      '写出前对整列取值做词表体检；选词按检查的本质类型决定，不按措辞或实现通道',
      'Logic 列必须保留完整结构化比较，禁止把多条件逻辑退化成单字段 is [not] missing',
    ],
    method:
      '经验陈述：查询类型列整列不得留空——每行必填，留空行在写出前必须按本质类型补齐，空缺属缺陷而不是“无要求”。'
      + '查询类型按检查的本质类型确定性选词——日期/日期时间比较（含跨字段时序与日期窗）选日期，'
      + '非空核查选缺失，跨字段计算派生按词表派生项；连续数值区间→范围，离散取值或 AND/OR 组合→自定义，'
      + '区间与离散并存→报待确认；本质类型无法落到已登记枚举时报未识别交人工，不硬套最近词；'
      + '词表合规与选词正确是两件事，分别验证。'
      + 'template 主题方法：查询类型列的合法取值只来自已登记枚举（日期/自定义/缺失/范围，必要时派生）。'
      + '把集成通道名、系统路由名或“发送至某角色”一类实现细节写进该列，属词表越界——即使语义上确实如此，'
      + '也不改变该列要求。词表越界按“未识别”报告并在写出前整列归一，不得静默保留。'
      + '逻辑退化纪律：Logic 列必须保留完整结构化比较——比较符、阈值、上下界、时间窗、AND/OR 分支原样保留；'
      + '禁止把多条件逻辑退化成单字段 is [not] missing，退化会丢失触发条件、漏报越界与时序违规，'
      + '属逻辑退化缺陷，不是等价改写。'
      + '常见误判：日期窗/时序检查误标自定义或缺失；单字段阈值集合误标日期；区间与离散并存硬套其一；'
      + '归一后词表合规但本质类型选错（合规不等于正确）；Query Type 留空不补；'
      + '生成时把 `A 比 B 早超过 28 天或 B 缺失` 一类多条件逻辑写成 `A is not missing`。'
      + '怎样验证：逐行按“检查本质类型→应选词”自检表核对，抽验日期比较行为日期、连续数值区间为范围、'
      + '离散取值或组合为自定义、非空核查为缺失、并存与无法落枚举行已报待确认/未识别；'
      + '逐行检查 Query Type 非空且落在枚举内；逐行核对 Logic 保留比较符/阈值/边界/时间窗/OR 分支，'
      + '发现单字段 is [not] missing 顶替多条件逻辑的行按逻辑退化缺陷回改；'
      + '推断正确率需单独度量，不能以词表合规率代替。',
    validationStrategy:
      '合成规则集含一个集成通道名作为查询类型时，体检报词表越界且归一后取值落在枚举内；'
      + 'Query Type 空行记缺失缺陷，补齐后每行取值落在登记枚举内；'
      + '日期比较行按本质类型归一为日期，连续数值区间行归一为范围，离散取值或 AND/OR 组合行归一为自定义，'
      + '区间与离散并存报待确认，无法落到枚举报未识别交人工，不硬套最近词；'
      + '含比较符与阈值的多条件逻辑被简化为单字段 is [not] missing 时判逻辑退化缺陷',
    limitations: [
      '只约束词表合规、必填与本质类型选词规则；词表本身以当前规格登记为准，不在此扩充',
      '不携带任何项目的列值实例或计数',
    ],
    syntheticCases: [
      { input: '合成查询类型列含集成通道名', expected: '报词表越界；归一后取值落在登记枚举内' },
      { input: '合成查询类型列有一行留空', expected: '记 Query Type 空缺缺陷；补齐后取值落在登记枚举内' },
      { input: '合成检查：两个日期字段的先后与时序窗比较', expected: '查询类型取日期，不取自定义或缺失' },
      { input: '合成检查：单字段连续数值区间断言', expected: '查询类型取范围，不取日期' },
      { input: '合成检查：单字段离散取值或 AND/OR 组合', expected: '查询类型取自定义，不取日期或范围' },
      { input: '合成检查：区间与离散并存', expected: '报待确认，不硬套最近词' },
      { input: '合成多条件逻辑：A 比 B 早超过 28 天或 B 缺失，被写成 A is not missing', expected: '判逻辑退化缺陷：比较符、阈值、时间窗与 OR 分支丢失，须回改保留完整结构化比较' },
    ],
    version: '1.2.0',
  }),
  seed('dm-dvp.dynamic.type-map', {
    applicability: [
      'template 主题：动态页的类型列使用目标 EDC/模板适配器的登记词表形态',
      '系统动作名与登记词表不是同一层，生成前先做动作语义映射',
      '多 EDC 词形差异走适配器维度：Rave 公司模板实物 Type 列受试者状态动作用 Subject Status（基线实物枚举，不判混淆）',
    ],
    method:
      'template 主题方法：Rave 公司模板动态页类型列只能取实物登记词表 8 枚举（拼写逐字一致、区分大小写）：'
      + 'Dynamic Field / Dynamic Search list / Dynamic Page / Derivation / Dynamic Visit / Subject Status / Dynamic Option / Add Event。'
      + '基线实物 Type 列使用 Subject Status（不是 Participant Status）：Subject Status 是 Rave 模板的合法登记值，'
      + '与工作簿 Subject Status 状态定义页同源词，不得判为术语混淆或改写成其他词。'
      + '多 EDC 词形差异由适配器维度表达：其他 EDC 适配器的本地词表（如 Participant Status）写进 Rave 模板 Type 列属越枚举，'
      + '按阻断级诊断退回适配器映射，不擅自替换词表。'
      + '源数据常给出实现层动作名，必须先按动作语义映射到 8 枚举再写出：'
      + '设置字段可见/设置字段可编辑→Dynamic Field；动态检索/搜索列表→Dynamic Search list；'
      + '设置表单可见/页可见→Dynamic Page；计算/派生→Derivation；设置访视可见/事件可见→Dynamic Visit；'
      + '设置受试者状态→Subject Status；设置字段选项/联动选项→Dynamic Option；新增访视/新增事件→Add Event。'
      + '全类别覆盖纪律：动态页必须逐类覆盖目标适配器词表全部 Type 对应的动态规则——'
      + 'Derivation 承载自动填充/默认值/计算派生类，Dynamic Visit 承载访视排程/事件排程类，'
      + 'Dynamic Field 承载字段显示/联动显隐类，Subject Status 承载受试者状态类，'
      + 'Add Event（含更新事件动作按词表映射）承载新增/更新访视事件类；'
      + '从 ALS/方案/CRF 全量推导动态规则后按类别归类写出，任何类别缺失、或把全部动态规则都写成 Dynamic Field 单一类，'
      + '属覆盖缩量缺陷，不是“本项目无该类规则”（无该类规则须在交付汇报中逐类写明依据）。'
      + '映射关系应显式留痕（动作名→词表值→支撑条数）；无支撑的动作名不猜，报“未识别”交人工，不得用相近词表值凑数。'
      + '未映射到 8 枚举的取值按阻断级诊断处理（DYNAMIC_TYPE_UNRECOGNIZED），生成侧不做静默改写。',
    validationStrategy: '合成动作名集合经映射后全部落在 Rave 8 枚举内，映射台账逐条给出支撑条数；Subject Status 合法，Participant Status 等其他 EDC 本地词按越枚举阻断；合成动态规则集含自动填充/访视排程/显示联动/状态/事件五类时逐类产出，只写 Dynamic Field 单一类判覆盖缩量缺陷',
    limitations: [
      '映射以目标模板/EDC 适配器的登记词表为前提，跨系统不假定同构',
      '不携带任何项目的动作名分布实例或计数',
      '动作名→枚举映射是通用语义参考，目标系统实际配置优先',
    ],
    syntheticCases: [
      { input: '合成动作名：设置字段可见 / 设置表单可见 / 设置事件可见 / 设置受试者状态 / 新增事件', expected: '分别映射到 Dynamic Field / Dynamic Page / Dynamic Visit / Subject Status / Add Event，全落 Rave 8 枚举' },
      { input: '合成合法值：Subject Status 写进 Dynamic 页 Type 列', expected: '判为 Rave 模板合法枚举，不阻断、不判混淆' },
      { input: '合成越界类型：Participant Status 写进 Rave 模板 Dynamic 页 Type 列', expected: '报 DYNAMIC_TYPE_UNRECOGNIZED（其他 EDC 适配器本地词，不是 Rave 模板词表值），交人工按适配器映射' },
      { input: '合成无支撑动作名：自定义路由动作', expected: '报未识别交人工，不强行映射' },
      { input: '合成动态规则集只产出 Dynamic Field，缺自动填充/访视排程/状态/事件类', expected: '判覆盖缩量缺陷：动态页须逐类覆盖词表全部 Type 或逐类写明无该类规则的依据' },
    ],
    version: '1.3.0',
  }),
  seed('dm-dvp.conventions.form-name-language', {
    applicability: [
      'template 与 writer 主题：规则页与人工页的表单列使用目标 EDC 的表单显示名',
      '域缩写只用于系统标识，不作为交付列值',
    ],
    method:
      'template/writer 主题方法：规则页与人工页的表单列写目标 EDC 的表单显示名（通常是中文名），'
      + '域缩写/OID 只作系统标识键。需要人读的列写缩写会让差异对比与人工复核同时失真：'
      + '同一表单被写成不同语言就变成两个键。缩写到显示名的映射来自当前 EDC 的表单与字段清单，不臆造翻译。',
    validationStrategy: '合成规则行的表单列为域缩写时，归一后该列取表单显示名且键集合与人工侧可比',
    limitations: [
      '显示名以当前 EDC 清单为准，无清单时保持原值并声明',
      '不携带任何项目的表单名实例',
    ],
    syntheticCases: [
      { input: '合成规则行表单列取域缩写', expected: '归一为表单显示名，键集合可比' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.fieldlevel.boolean-source', {
    applicability: [
      'writer 主题：字段级规格的布尔列必须有事实源',
      '整列空值与“全部未填”是同一告警',
    ],
    method:
      'writer 主题方法：字段级的必填/允许未来日期/非依从核查等布尔列，事实源是当前 EDC 字段清单的对应属性；'
      + '生成器把整列写成空，是丢列缺陷而不是“无要求”。无事实源的列（如日志标记在某些清单中不存在）'
      + '保持空并在写出回执里声明原因，不伪造默认值。整列空值应被体检拦下，不能用默认值掩盖。',
    validationStrategy: '合成字段清单含必填属性时，写出后必填列无空值；无事实源的列保持空并在回执声明',
    limitations: [
      '只覆盖字段级布尔列，不推断业务含义',
      '不携带任何项目的字段名或属性分布',
    ],
    syntheticCases: [
      { input: '合成字段清单：必填属性齐全、无日志标记列', expected: '必填列全填；日志标记列留空并声明原因' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.id.merged-cell-tokens', {
    applicability: [
      'template 主题：规则编号列可能把多条编号写在同一单元格',
      '编号层对比前必须按编号词法切分',
    ],
    method:
      'template 主题方法：同一条逻辑适用于多个访视/多条检查时，编号列会把多个编号粘接在同一单元格，'
      + '这是合法形态而不是脏数据。对比或去重前必须按编号词法把单元格切成编号集合，否则人工侧多编号行'
      + '会被误判成“缺失规则”，差异率虚高；切分后仍无法切出编号的行（如整表唯一性检查只写“不适用”）'
      + '单独归类为无编号行，不参与编号差集。',
    validationStrategy: '合成编号单元格含三条粘连编号时，切分得三条编号且不重复计数',
    limitations: [
      '只做词法切分，不推断编号语义层级',
      '不携带任何项目的编号实例',
    ],
    syntheticCases: [
      { input: '合成编号单元格：A_01_01A_01_02A_01_03', expected: '切分为三条编号，不重复计数' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.compare.derivations-page', {
    applicability: [
      'template 主题：派生规则可能单列一页，也可能写在动态页',
      '跨页对比前先做页级并表',
    ],
    method:
      'template 主题方法：派生/计算类规则在不同的工作簿里可能放在独立页，也可能写在动态页里用派生类型标注。'
      + '两侧对比前必须先按“规则语义+目标字段”把两页并成同一比较域，再按编号对齐；只读解析器认识的页'
      + '会把独立页整页漏掉，让差异率虚高。并表后仍需报告两页各自的条数，避免并表掩盖结构差异。',
    validationStrategy: '合成工作簿把派生写在独立页时，并表后同编号派生可对齐且两页条数分别上报',
    limitations: [
      '并表只影响比较口径，不改变交付结构',
      '不携带任何项目的页名或派生内容',
    ],
    syntheticCases: [
      { input: '合成工作簿：派生规则单独占一页', expected: '并表后与动态页派生同域可比，两页条数分别上报' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.manualreview.atom-structure', {
    applicability: [
      'uat 主题：人工复核页的行粒度是“表单主题行 + 编号原子项”，不是独立审阅事项行或原子检查行',
      'listing 级审阅与字段级审阅不混写；覆盖率与行数不能互推',
      '人工复核页只承载 listing 级审阅（Raw data / Data listing 输出审阅），字段级/方案条款型核对不得混入',
    ],
    method:
      'uat 主题方法：人工复核页一行对应一个表单主题，正文（报告描述/差异描述）用编号列出若干原子核查项并用同编号逐条对应；'
      + '页义以基线实物为准：不把同一表单的多个审阅事项拆成多行独立审阅事项，也不把多个表单主题合并成分组行。'
      + 'listing 级审阅（Raw data / Data listing 输出审阅）与字段级审阅（表单字段配置核查）不混：'
      + '字段级核查归字段级规格，listing 级审阅才写人工复核页。'
      + '可执行清单（生成每行前逐项核对）：① 来源是 listing 级审阅（基于数据列表/Raw data/Data listing 输出的人工核查），不是方案条款或单字段配置核对；'
      + '② 行编号采用 listing 标识形式 LISTING_<表单或主题缩写>_<序号>（如 LISTING_XX_01），不用字段级/事项级编号（如 MR-001）；'
      + '③ Query Targeted Field（relatedFields）写“表单名 + All field”（或 listing 覆盖的字段清单），明确是 listing 级范围；'
      + '④ Logic 列标明 Raw data（或 Rawdata）及所需计算/审查口径；'
      + '⑤ 报告描述/差异描述聚焦 listing 输出中要人工判断的记录问题，不写方案章节条款复述或单字段（如 XX.XX）字段级配置核查。'
      + '无 listing/Raw data/All field 语义特征的字段级方案条款型行由写簿层按 MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING 阻断，不得写盘。'
      + '把多行主题合并成主题化分组会同时改变行数与原子覆盖，二者不可互推。对比时先按表单覆盖度量主题覆盖率，'
      + '再单独数原子细项数；行数减少不等于遗漏，行数相等也不等于原子覆盖完整。原子化重建应以本项目的复核页为事实源，不照搬其他项目行数或答案。'
      + '全量覆盖与范围保真纪律：listing 级行必须覆盖 ALS/方案全部 ManualReview 主题与条目，不得缩量或漏主题；'
      + '每行逐条列出原子核查项编号、Discrepancy Text 与 Test Case Output/Not Output 标注；'
      + 'Visits Applied To 保持 All 或完整适用访视集合，不得无证据收窄到个别访视；'
      + '不得把 listing 级条目改写成泛化主题（丢掉原 listing 的核查范围）、混入多余条件或降级为字段级行——'
      + '改写主题、收窄访视或混入条件都会与人工 listing 条目错配，属范围失真缺陷。',
    validationStrategy: '合成复核页一行含三条编号细项时，原子数为三且主题覆盖按表单计一；拆成三行独立事项仍归同一表单主题；字段级方案条款行（MR-001 + 单字段点号 + 方案§）写簿阻断，listing 级行（LISTING_* + All field + Raw data）放行；listing 级行收窄访视、改写成泛化主题或混入多余条件时判范围失真缺陷',
    limitations: [
      '只定义粒度与度量口径，不判断细项业务正确性',
      '不携带任何项目的复核页文本、编号实例或行数',
    ],
    syntheticCases: [
      { input: '合成复核页：一行三编号细项', expected: '原子数 3；主题覆盖按表单计 1' },
      { input: '合成复核页：同一表单拆成三行独立审阅事项', expected: '主题覆盖仍按表单计 1；口径偏离基线主题行+编号原子项' },
      { input: '合成 listing 级行：LISTING_XX_01 + 表单名 All field + Logic Raw data', expected: '通过 listing 级口径，放行写盘' },
      { input: '合成字段级方案条款行：MR-001 + 单字段 XX.XX + 方案§章节描述', expected: '无 listing 语义特征，记 MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING 阻断' },
      { input: '合成 listing 级行把适用访视从 All 收窄到单一访视、并把核查主题改写成泛化描述', expected: '判范围失真缺陷：访视范围与主题不得无证据改写，须保留 All/完整访视集合与原 listing 核查范围' },
    ],
    version: '1.3.0',
  }),
  seed('dm-dvp.template.material-contract', {
    applicability: [
      'template 主题：交付工作簿的版式以公司实物模板为母本，先学成契约再复用',
      'writer 主题：版式是与结构同等的事实，不是装饰',
    ],
    method:
      'template/writer 主题方法：页序、页名、可见性、列宽、表头行高与表头样式、正文单元格样式、合并区、打印设置与'
      + '样式池规模都必须从实物模板学成契约后再复用；生成端只替换规则页的数据行，不重绘版式。用生成器默认样式'
      + '顶替实物版式属结构性缺陷，即使数据全对也不算交付一致。契约须落成可核验的元数据，交付前逐项比对页序、'
      + '列宽、表头样式与样式池规模，任一项不一致即失败。母本中的治理页（Cover/Approval Form）保持原样，不由生成器改写；Version History 是运行时记录页，母本不预置历史行，生成端按本次运行写入（不继承母本历史）。',
    validationStrategy: '合成模板与产物各出一份版式契约，逐项比对页序/列宽/表头样式/样式池规模全部一致才通过',
    limitations: [
      '只约束版式复用，不判断内容业务正确性',
      '不携带任何项目的页名、列宽数值或样式 id',
    ],
    syntheticCases: [
      { input: '合成产物用生成器默认样式', expected: '版式契约比对报不一致并拒绝交付' },
      { input: '合成产物替换数据行但沿用母本版式', expected: '版式契约逐项一致' },
    ],
    version: '1.0.0',
  }),
  // ── KT-1 场景判定卡（两张，合成内容，不含任何项目原文/OID/专属阈值） ──
  seed('dm-dvp.visits.conditional-required-matrix', {
    applicability: [
      '输入含字段设计工件，且字段带“显示条件”与“必填”两个独立属性',
      '存在表单×访视映射工件（矩阵页或访视激活配置），可回答某表单在哪些访视采集',
      '目标产物规则页含访视适用列，列形与母本骨架一致',
    ],
    method:
      '判定：某字段对某访视需要填“适用”，当且仅当该访视采集该表单、字段显示条件在该访视为真（或无显示条件）、'
      + '且字段必填属性为必填。取数按证据槽位优先级：先访视激活配置，缺失则用表单×访视矩阵推导，'
      + '再用事件/窗口定义校正；跨表单条目取各表单结果的交集。分流：结果写入规则页（EC）的访视适用列，'
      + '一条规则一行、访视列填清单；矩阵缺该表单行时逐条留空并进入待确认清单，不猜访视名，'
      + '也不因个别行缺证据放弃整列。必填属性为否时该字段不产生本卡范围的规则行。',
    validationStrategy:
      '合成矩阵中表单在某访视采集且字段在该访视显示并必填时访视适用列填该访视；矩阵缺该表单行时留空并列入待确认清单',
    limitations: [
      '仅适用于“访视适用”为静态填列的产物形态；运行期动态显隐不适用',
      '不适用于没有表单×访视映射工件的单访视简化设计',
      '不判定必填属性本身的对错（那是字段设计审查，不是访视适用判定）',
    ],
    syntheticCases: [
      { input: '合成矩阵：表单 F1 在访视 V1、V2 采集；字段 F1.a 显示条件为 V2、必填=是', expected: '该行访视适用列=V2；待确认清单为空' },
      { input: '合成矩阵缺表单 F1 行；字段 F1.a 必填=是', expected: '访视适用列留空；待确认清单新增一条（表单 F1、原因=矩阵缺失）' },
    ],
    version: '1.0.0',
  }, CARD_VISIT_APPLICABILITY),
  seed('dm-dvp.datewindow.anchor-unit-boundary', {
    applicability: [
      '方案含访视日程表或访视窗定义（相对锚点的线性天/小时窗）',
      '目标产物规则页支持日期范围核查行形态，且能承载边界值断言',
    ],
    method:
      '判定：日期窗核查以锚点访视日期为基准，按方案窗定义计算允许区间，再对采集日期做越界判定。'
      + '单位纪律：窗宽单位以方案原文为准（天/小时），换算只允许发生在卡内声明的固定系数处，'
      + '规则文本不内联换算后的数字——数字由消费时项目证据填充。边界：每个窗产出上、下两条边界断言，'
      + '端点是否包含按方案原文；锚点日期缺失时不判越界、产出待确认条目，不虚构区间。'
      + '分流：越界判定落规则页（EC）；缺锚点、单位不明等情况写入边界断言行，动态页（Dynamic）不承载本判定。'
      + '改写保真：把人可读窗口逻辑改写成机器方言或对比口径时，基准字段+方向+上下界/容差 三要素必须全部保留；'
      + '退化成单纯先后比较（只留单边）属窗口边界丢失缺陷。'
      + '常见误判反例：合成窗为锚点前 28 至前 1 天，只保留“早于锚点”单边，则锚点之后的窗外记录不再触发（越界漏报）；'
      + '只保留“晚于锚点前 28 天”单边，则窗内合法记录全部误触发。',
    validationStrategy:
      '合成锚点与窗定义下，含端点窗按原单位产出上下边界断言且边界值本身判为窗内；缺锚点时不产出越界结论并列出待确认条目；'
      + '窗口逻辑改写后仍含基准字段、方向与上下界，单边退化判为窗口边界丢失缺陷',
    limitations: [
      '仅适用于以单一锚点访视为基准的线性天/小时窗；多锚点联合窗不适用（另卡）',
      '方案未给单位时不得默认“天”，留空进待确认清单',
      '不判定锚点访视本身的日程合理性',
      '不携带任何项目的锚点/窗定义数值、访视名或方案条款',
    ],
    syntheticCases: [
      { input: '合成锚点 V1=D0；窗=锚点后 7 至 14 天（含端点）；采集日期=D0+14', expected: '上边界断言命中（含端点），不产生越界结论' },
      { input: '合成锚点日期缺失；窗定义完整', expected: '不产出越界结论；待确认清单新增一条（原因=缺锚点）' },
      { input: '合成窗定义=±48 小时，方案单位=小时', expected: '断言按小时单位生成；规则文本不含换算成天后的数字' },
      { input: '合成窗=锚点前 28 至前 1 天；改写仅保留“早于锚点”单边比较', expected: '判为窗口边界丢失缺陷：上下界与方向未全部保留，窗外记录越界漏报' },
    ],
    version: '1.1.0',
  }, CARD_DATE_WINDOW),
  // ── 临床业务标准种子（合成内容；来源为公开标准与公司规范，不含项目数据） ──
  seed('dm-dvp.standards.sdtm-naming', {
    applicability: [
      '通用：SDTM 变量命名、域变量主题后缀与 DVP 字段 OID 命名场景',
      '涉及 Events / Interventions / Findings 主题变量与变量名长度约束',
    ],
    method:
      'SDTM 变量名由 2 位域代码前缀加主题后缀组成：Events 主题变量为 --TERM，Interventions 主题变量为 --TRT，'
      + 'Findings 主题变量为 --TESTCD。变量名最长 8 字符，来自 SAS V5 传输文件规则。'
      + '公司规范：DVP 字段 OID 命名遵循 SDTM 变量名（docs/DVP-TEMPLATE-SCHEMA.md:41）。'
      + '来源：https://www.cdisc.org/standards/foundational/sdtmig/sdtm-v3-3/html；'
      + 'https://evs.nci.nih.gov/ftp1/CDISC/SDTM/SDTM%20Terminology.txt；'
      + 'https://www.cdisc.org/kb/articles/cdisc-published/short-history-cdisc-and-sas-transport-files',
    validationStrategy:
      '合成变量名按 2 位域代码前缀加主题后缀校验：Events 用 --TERM、Interventions 用 --TRT、Findings 用 --TESTCD，长度不超过 8 字符；DVP 字段 OID 采用对应 SDTM 变量名',
    limitations: [
      '只覆盖已核实的 SDTM 命名规则与公司 OID 口径，不替代项目变量映射规范（待临床专家确认）',
      '未列出的域主题后缀与例外不在此推断，遇到时留待人工核实（待临床专家确认）',
    ],
    syntheticCases: [
      { input: '合成字段：Events 域原始术语、Interventions 域治疗名、Findings 域检验代码', expected: '主题变量分别以 --TERM、--TRT、--TESTCD 结尾，变量名长度不超过 8 字符' },
      { input: '合成 DVP 字段级 OID 与对应 SDTM 变量', expected: 'OID 命名遵循对应 SDTM 变量名，不另造缩写' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.standards.iso8601-ct', {
    applicability: [
      '通用：日期时间存储格式、日期核查精度与受控术语取值场景',
      '涉及 ISO 8601 日期时间、--STAT、SEX 性别码表与 UNIT 单位码表',
    ],
    method:
      '日期时间按 ISO 8601 存储，允许完整、部分或不完整的日期时间；日期核查按可缺精度处理，'
      + '不得假定采集日期必为完整年月日。受控术语：--STAT 取 NOT DONE 表示未做；'
      + '性别码表 SEX 现行取值为 F、M、INTERSEX、U；单位码表 UNIT 源自 UCUM 的规范化子集。'
      + '来源：https://www.cdisc.org/standards/foundational/sdtmig/sdtm-v3-3/html；'
      + 'https://evs.nci.nih.gov/ftp1/CDISC/SDTM/SDTM%20Terminology.txt',
    validationStrategy:
      '合成日期时间含完整日期与仅年月两种形式时按 ISO 8601 存储并允许部分日期；--STAT 取 NOT DONE，SEX 取 F/M/INTERSEX/U，UNIT 取 UCUM 规范化子集内值',
    limitations: [
      '日期核查按可缺精度处理的口径待临床专家确认',
      '只覆盖已核实的受控术语取值，不扩充其他码表或单位取值（待临床专家确认）',
    ],
    syntheticCases: [
      { input: '合成日期字段只知年月：2026-12', expected: '按 ISO 8601 存储为部分日期；日期核查不假定必为完整日期' },
      { input: '合成未做项与性别、单位字段', expected: '--STAT 取 NOT DONE；SEX 取值在 F/M/INTERSEX/U 内；UNIT 取值来自 UCUM 规范化子集' },
    ],
    version: '1.0.0',
  }),
  seed('dm-dvp.standards.coding-and-visits', {
    applicability: [
      '通用：访视域结构与访视名口径、AE/CM 编码字段链场景',
      '涉及 SV 域 VISITNUM / VISIT、访视名自定义口径与 MedDRA 编码派生字段',
    ],
    method:
      '访视信息集中在 SV 域，核心变量为 VISITNUM、VISIT；'
      + '访视名由申办方自定义，没有 CDISC 受控术语。编码字段链：AETERM 为原始术语、'
      + 'AEMODIFY 放为编码修改的文本、AEDECOD 为字典派生文本（MedDRA 首选术语）、AEBODSYS 为系统器官分类；'
      + 'CMDECOD 为字典派生通用名、CMCLAS 为药物分类。'
      + '来源：https://www.cdisc.org/standards/foundational/sdtmig/sdtm-v3-3/html；'
      + 'https://evs.nci.nih.gov/ftp1/CDISC/SDTM/SDTM%20Terminology.txt',
    validationStrategy:
      '合成访视的 SV 字段含 VISITNUM、VISIT 且访视名由申办方自定义；AE 编码链按 AETERM→AEMODIFY→AEDECOD（MedDRA 首选术语）→AEBODSYS 分层，CM 编码取 CMDECOD/CMCLAS',
    limitations: [
      '访视名由项目自定义、无 CDISC 受控术语，项目口径待临床专家确认',
      '编码链以已核实字段分工为准，字典版本与派生规则不在此展开（待临床专家确认）',
    ],
    syntheticCases: [
      { input: '合成访视：SV 中 VISITNUM=3、VISIT 为申办方自定义访视名', expected: '保留 SV 的 VISITNUM 与 VISIT，不假定访视名属于 CDISC 受控术语' },
      { input: '合成 AE 原始术语与编码结果字段、CM 编码字段', expected: 'AETERM 保留原始术语，AEMODIFY 放修改文本，AEDECOD 放 MedDRA 首选术语，AEBODSYS 放系统器官分类；CMDECOD 放通用名、CMCLAS 放药物分类' },
    ],
    version: '1.0.0',
  }),
];

export const dvpKnowledgeContribution = { pluginId: DVP_PLUGIN_ID, scenarioAliases: {} as Record<string, string[]> };
