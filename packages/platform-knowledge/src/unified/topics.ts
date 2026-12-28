/** 统一主题表（设计 4.4.1 / 表 8）：平台统一维护的主题分类，插件清单中的现有主题名作为别名映射。
 *  同名主题按语义拆分（如 listing 的 als=定位 ALS 文件，edc-build 的 als=ALS 对齐），
 *  不把某个 EDC 专有机制名当作通用主题名。主题是内部检索路由键，用户不可见。 */

export interface UnifiedTopicDefinition {
  readonly id: string;
  readonly businessName: string;
  readonly domain: string;
  readonly definition: string;
  readonly status: 'ACTIVE' | 'ARCHIVED';
  readonly aliases: ReadonlyArray<{ readonly pluginId: string; readonly topic: string }>;
}

export const UNIFIED_TOPIC_TABLE_VERSION = '2026-12-25.1' as const;

export const UNIFIED_TOPICS: readonly UnifiedTopicDefinition[] = Object.freeze([
  {
    id: 'protocol-rule-extraction',
    businessName: '方案规则抽取',
    domain: '方案与标准',
    definition: '从方案与原始资料中抽取检查规则及方案的业务语义。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'dm-dvp', topic: 'protocol' },
      { pluginId: 'dm-dvp', topic: 'extraction' },
    ],
  },
  {
    id: 'data-standards',
    businessName: '数据标准',
    domain: '方案与标准',
    definition: 'CDISC/SDTM/CDASH、命名与数据标准相关的方法知识。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'dm-dvp', topic: 'standards' },
      { pluginId: 'edc-build', topic: 'standards' },
    ],
  },
  {
    id: 'check-trigger-conditions',
    businessName: '检查触发条件',
    domain: '检查逻辑设计',
    definition: '检查逻辑的触发条件、表达式与设计模式。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'dm-dvp', topic: 'firewhen' },
      { pluginId: 'dm-dvp', topic: 'design' },
    ],
  },
  {
    id: 'check-cases-and-boundaries',
    businessName: '检查用例与边界',
    domain: '检查逻辑设计',
    definition: '检查用例、边界条件与人工复核判定。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'dm-dvp', topic: 'cases' },
      { pluginId: 'dm-dvp', topic: 'boundary' },
    ],
  },
  {
    id: 'check-sheet-authoring',
    businessName: '检查单编写与呈现',
    domain: '检查单编写',
    definition: '检查单（DVP）编写、渲染、模板与变更标记的呈现方法。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'dm-dvp', topic: 'writer' },
      { pluginId: 'dm-dvp', topic: 'render' },
      { pluginId: 'dm-dvp', topic: 'template' },
      { pluginId: 'dm-dvp', topic: 'change-mark' },
    ],
  },
  {
    id: 'user-acceptance',
    businessName: '用户验收',
    domain: '检查单验收',
    definition: '用户验收与人工确认的边界与做法。',
    status: 'ACTIVE',
    aliases: [{ pluginId: 'dm-dvp', topic: 'uat' }],
  },
  {
    id: 'manual-listing-methods',
    businessName: '手工清单方法',
    domain: '清单方法',
    definition: '手工/医学类 Listing 的编制、行逻辑与呈现方法。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'dm-listing', topic: 'manual' },
      { pluginId: 'dm-listing', topic: 'medical' },
      { pluginId: 'dm-listing', topic: 'row-logic' },
    ],
  },
  {
    id: 'pk-listing-methods',
    businessName: '药代清单方法',
    domain: '清单方法',
    definition: '药代（PK/PK-BE/PK-SAD-MAD）类清单的方法与适用边界。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'dm-listing', topic: 'pk' },
      { pluginId: 'dm-listing', topic: 'pk-be' },
      { pluginId: 'dm-listing', topic: 'pk-sad-mad' },
    ],
  },
  {
    id: 'pre-delivery-check',
    businessName: '交付前检查',
    domain: '清单方法',
    definition: '清单交付前的检查、批比对与质量把关。',
    status: 'ACTIVE',
    aliases: [{ pluginId: 'dm-listing', topic: 'output-qc' }],
  },
  {
    id: 'source-data-pipeline',
    businessName: '源数据定位与处理管线',
    domain: '数据定位与运行',
    definition: '源数据、ALS 文件定位、处理管线、数据通道与导入队列。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'dm-listing', topic: 'intake' },
      { pluginId: 'dm-listing', topic: 'als' },
      { pluginId: 'ec-clinical-dm-participants', topic: 'channel' },
      { pluginId: 'ec-clinical-dm-participants', topic: 'rbqm-ops' },
      { pluginId: 'ec-clinical-dm-viz', topic: 'pipeline' },
    ],
  },
  {
    id: 'program-execution',
    businessName: '程序运行',
    domain: '数据定位与运行',
    definition: 'SAS 等程序生成、运行环境与运行产物处理。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'dm-listing', topic: 'sas' },
      { pluginId: 'dm-listing', topic: 'runtime' },
    ],
  },
  {
    id: 'chart-pairing-selection',
    businessName: '图表配对与选择',
    domain: '图表与页面',
    definition: '页面构建、参与者配对、图表选择与样式。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'ec-clinical-dm-participants', topic: 'page' },
      { pluginId: 'ec-clinical-dm-participants', topic: 'pairing' },
      { pluginId: 'ec-clinical-dm-viz', topic: 'selection' },
      { pluginId: 'ec-clinical-dm-viz', topic: 'style' },
    ],
  },
  {
    id: 'chart-acceptance',
    businessName: '图表验收',
    domain: '图表与页面',
    definition: '图表页验收证据与验收方法。',
    status: 'ACTIVE',
    aliases: [{ pluginId: 'ec-clinical-dm-viz', topic: 'acceptance' }],
  },
  {
    id: 'edc-build-spec',
    businessName: '建库规格与数据库设计',
    domain: 'EDC 建库',
    definition: 'EDC 建库规格、数据库设计与 ALS 对齐差异。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'edc-build', topic: 'edc-build' },
      { pluginId: 'edc-build', topic: 'database-design' },
      { pluginId: 'edc-build', topic: 'als' },
    ],
  },
  {
    id: 'edc-convention-check',
    businessName: '建库约定核对',
    domain: 'EDC 建库',
    definition: '建库约定核对、解析与证据。',
    status: 'ACTIVE',
    aliases: [
      { pluginId: 'edc-build', topic: 'convention' },
      { pluginId: 'edc-build', topic: 'parsing' },
    ],
  },
]);

const BY_ID = new Map(UNIFIED_TOPICS.map((topic) => [topic.id, topic]));
/** plugin|topic → unified id（显式插件映射优先，解决 als 等同名主题拆分）。 */
const BY_PLUGIN_ALIAS = new Map<string, string>();
/** 无插件上下文的别名索引：唯一命中可解析，多义必须显式给 pluginId。 */
const BY_GLOBAL_ALIAS = new Map<string, Set<string>>();
for (const topic of UNIFIED_TOPICS) {
  for (const alias of topic.aliases) {
    BY_PLUGIN_ALIAS.set(`${alias.pluginId}|${alias.topic}`, topic.id);
    const set = BY_GLOBAL_ALIAS.get(alias.topic) ?? new Set<string>();
    set.add(topic.id);
    BY_GLOBAL_ALIAS.set(alias.topic, set);
  }
}

function normalizeTopicToken(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

export class UnifiedTopicError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'UnifiedTopicError';
  }
}

/** 解析主题：统一主题 ID 原样返回；否则按插件别名映射，其次按全局唯一别名。
 *  零命中或别名多义（必须给 pluginId）拒绝，不做猜测。 */
export function resolveUnifiedTopic(topic: string, pluginId?: string): string {
  if (typeof topic !== 'string' || !topic.trim()) {
    throw new UnifiedTopicError('UNIFIED_TOPIC_INVALID', '主题不能为空');
  }
  const token = normalizeTopicToken(topic);
  if (BY_ID.has(token)) return token;
  if (pluginId !== undefined) {
    const mapped = BY_PLUGIN_ALIAS.get(`${pluginId}|${token}`);
    if (mapped !== undefined) return mapped;
  }
  const candidates = BY_GLOBAL_ALIAS.get(token);
  if (candidates !== undefined) {
    if (candidates.size === 1) return [...candidates][0];
    throw new UnifiedTopicError(
      'UNIFIED_TOPIC_AMBIGUOUS',
      `主题别名 ${topic} 在多个插件下语义不同，必须提供插件身份`,
    );
  }
  throw new UnifiedTopicError('UNIFIED_TOPIC_UNKNOWN', `未知主题：${topic}`);
}

/** 插件清单中的主题名是否已在统一主题表登记。 */
export function isKnownTopic(topic: string, pluginId?: string): boolean {
  try {
    resolveUnifiedTopic(topic, pluginId);
    return true;
  } catch {
    return false;
  }
}

export function unifiedTopicIds(): readonly string[] {
  return UNIFIED_TOPICS.filter((topic) => topic.status === 'ACTIVE').map((topic) => topic.id);
}

export function unifiedTopicEntry(topicId: string): UnifiedTopicDefinition | undefined {
  return BY_ID.get(topicId);
}

export function topicAliasesOf(topicId: string): readonly { pluginId: string; topic: string }[] {
  return BY_ID.get(topicId)?.aliases ?? [];
}

/** 把清单声明的主题列表解析为统一主题集合；可带清单级 topicMap 覆盖（别名→统一主题）。 */
export function resolveManifestTopics(
  pluginId: string,
  topics: readonly string[],
  topicMap: Readonly<Record<string, string>> = {},
): string[] {
  const out: string[] = [];
  for (const topic of topics) {
    const mapped = topicMap[topic];
    if (mapped !== undefined) {
      if (!BY_ID.has(mapped)) {
        throw new UnifiedTopicError('UNIFIED_TOPIC_UNKNOWN', `topicMap 指向未登记的统一主题：${mapped}`);
      }
      out.push(mapped);
      continue;
    }
    out.push(resolveUnifiedTopic(topic, pluginId));
  }
  return [...new Set(out)];
}

/** 清单校验：声明的主题必须存在、同名主题语义已按统一映射拆分/合并；返回解析后的统一主题。 */
export function validateManifestTopicList(
  pluginId: string,
  topics: readonly string[],
  topicMap: Readonly<Record<string, string>> = {},
): string[] {
  if (!Array.isArray(topics) || topics.length === 0) {
    throw new UnifiedTopicError('UNIFIED_TOPIC_INVALID', '主题列表不能为空');
  }
  return resolveManifestTopics(pluginId, topics, topicMap);
}

/** 检索请求中模型补充的主题同样必须落在统一主题表，用户不感知主题名。 */
export function normalizeRequestTopics(pluginId: string, topics: readonly string[]): string[] {
  return [...new Set(topics.map((topic) => resolveUnifiedTopic(topic, pluginId)))];
}
