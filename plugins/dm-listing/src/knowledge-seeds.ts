/** dm-listing 方法知识种子：平台知识服务只接受 SafeSeed
 *  （{knowledgeId, abstraction:{applicability,method,validationStrategy,limitations,syntheticCases,version}}）。
 *
 *  独立编写纪律：每个 abstraction 都是自包含的判据与合成案例，不含项目名、真实数据、运行 ID、
 *  路径或可识别信息；案例只用合成字面量。knowledgeId 稳定，主题映射由本文件与
 *  knowledge/manifest.json 共同声明（SafeSeed 无 topics 字段，平台 safeDraft 生成记录时不分面）。
 *  导入是否成功只取决于部署安装的 checker：插件不自造 checker、不自报批准；无 checker 时
 *  importSeeds 失败关闭，由 index.ts 如实记入 seedState 降级，不阻断装配。
 */
import type { SafeAbstraction, SafeSeed } from '@ec-clinical/platform-knowledge/safety';

export const LISTING_PLUGIN_ID = 'dm-listing';
export const LISTING_SEED_VERSION = '2026.11.27.1';

/** knowledgeId → 主题（manifest seeds 的索引口径；主题词面同时写入正文，便于关键词检索）。
 *  这里的 topics 是插件侧独立编写并随包发布的目录元数据，不是请求/模型产物：
 *  平台 SafeSeed 要求 {knowledgeId, topics, abstraction}，topics 参与 checker 允许键。 */
export const LISTING_SEED_TOPICS: Readonly<Record<string, readonly string[]>> = {
  'dm-listing.review.methods': ['manual', 'medical', 'row-logic', 'output-qc'],
  'dm-listing.intake.methods': ['intake', 'als', 'sas', 'runtime'],
  'dm-listing.pk.common': ['pk', 'output-qc'],
  'dm-listing.pk.be': ['pk-be'],
  'dm-listing.pk.sad-mad': ['pk-sad-mad'],
  'dm-listing.batch-comparison.methods': ['manual', 'medical', 'row-logic', 'output-qc'],
};

function seed(knowledgeId: string, abstraction: SafeAbstraction): SafeSeed {
  // KT-1 平台合同：cardMeta 必须显式声明；本插件暂无场景判定卡，一律 null（迁移为卡另行立票）。
  return { knowledgeId, topics: [...(LISTING_SEED_TOPICS[knowledgeId] ?? [])], cardMeta: null, abstraction };
}

export const listingSeeds: SafeSeed[] = [
  seed('dm-listing.review.methods', {
    applicability: [
      'manual 与 medical 主题：逐列解释 Listing 规格的取值来源、缺失含义与是否允许为空',
      'row-logic 与 output-qc 主题：区分行级标记与列级职责，并在输出前复核列集合',
    ],
    method:
      'manual/medical 主题方法：先按当前规格把每一列写成一句可核对的话（取值来源、缺失含义、是否允许为空），'
      + '再把行级标记与列级职责分开表述。重复标记只标出满足重复条件的行，不得据此删除其余行；'
      + '“仅输出重复行”属于筛选需求，不适用本方法。output-qc 复核三件事：输出列集合与规格一致、'
      + '每个标记都能回溯到具体行、没有把历史阈值当作默认值。方法只给判据，不携带业务常量。',
    validationStrategy: '合成字母列表中的重复标记保留全部行，并只标记满足重复条件的行',
    limitations: [
      '只覆盖列解释与标记语义，不能替代当前规格的权威解释',
      '不携带任何项目的列名、阈值、编号规则或业务常量',
    ],
    syntheticCases: [
      { input: '合成列表 A,A,B', expected: '保留 3 行；第 1、2 行标记重复，第 3 行不标记' },
    ],
    version: '1.0.0',
  }),
  seed('dm-listing.intake.methods', {
    applicability: [
      'intake 主题：先核对交付文件版本、真实格式与容器结构，再开始执行',
      'als 与 sas 主题：按可机读结构件确认列与表结构，不按文件名猜测',
      'runtime 主题：执行失败先定位失败环节，再改脚本，不改交付事实',
    ],
    method:
      'intake/als/sas/runtime 主题方法：先确认当前文件版本与真实格式（扩展名不等于格式），'
      + '再按结构件（als 类元数据、sas 类清单）逐项核对列与表结构；缺失列按“结构件未声明”报告，'
      + '不按“规格没有该列”报告。runtime 阶段先分类失败发生在解析、映射还是执行，再只改对应环节。'
      + '派生候选保持交付顺序；显式口令优先于派生候选；派生候选列表以空项结尾，避免空口令被跳过。'
      + '容器口令候选与文件名派生使用同一顺序判据，便于合成用例逐条复现。',
    validationStrategy:
      'token candidates preserve delivered order; explicit password precedes derived candidates; '
      + 'password candidate list ends with empty fallback',
    limitations: [
      '只覆盖摄入与运行纠错的判据，不替代当前结构件的权威解释',
      '不携带任何项目的文件名、口令或目录结构',
    ],
    syntheticCases: [
      { input: '合成名 SYN-A.zip', expected: '候选依次为 SYN-A.zip、SYN-A，保持交付顺序' },
      { input: '合成目录名 SYN-B', expected: '显式口令排第一，其后为派生候选，末位为空项' },
    ],
    version: '1.0.0',
  }),
  seed('dm-listing.pk.common', {
    applicability: [
      'pk 主题：编号、时点与精度口径以当前规格声明的映射关系为准',
      'output-qc 主题：输出前核对时间列来源与数值精度是否保留',
    ],
    method:
      'pk/output-qc 主题方法：编号与映射关系以当前规格声明的来源关系为准，录入时间不得代替采样时间；'
      + '数值保留原精度，低于定量限的取值按“不可定量”表达，不折算为 0，也不丢尾随零。'
      + '共同规则不包含给药或访视周期规则；周期类判定另按对应主题，不把共同方法当固定周期规则。',
    validationStrategy: '合成数值 0.50 保留两位精度；不可定量标记不折算为 0',
    limitations: [
      '共同口径不适用于任何具体给药方案的周期规则',
      '不携带任何项目的编号、时间点或阈值常量',
    ],
    syntheticCases: [
      { input: '合成数值 0.50 与不可定量标记', expected: '保留 0.50 的精度；标记表达为不可定量而非 0' },
    ],
    version: '1.0.0',
  }),
  seed('dm-listing.pk.be', {
    applicability: [
      'pk-be 主题：当前任务已确认为生物等效（BE）投递形态',
      '周期与序列口径以当前规格声明为准',
    ],
    method:
      'pk-be 主题方法：只对已确认为 BE 的形态应用周期与序列口径；每个受试者只取自身首次给药所属周期，'
      + '不套用全体受试者的首个周期，也不按周期奇偶推断治疗臂。周期归属必须能从给药记录推导，'
      + '推导不出时留待人工标注。',
    validationStrategy: '合成受试者 S01 的周期 2 给药记录归入周期 2，不被 S02 的周期 1 覆盖',
    limitations: [
      '不适用于单次给药或递增多次给药（SAD/MAD）形态',
      '不携带任何项目的周期长度、序列或采血时点常量',
    ],
    syntheticCases: [
      { input: '合成受试者 S01 的周期 2 给药记录', expected: '归入周期 2；不套用受试者 S02 的周期 1' },
    ],
    version: '1.0.0',
  }),
  seed('dm-listing.pk.sad-mad', {
    applicability: [
      'pk-sad-mad 主题：当前任务已确认为单次或多次递增给药（SAD/MAD）形态',
      '队列、名义日与基质口径以当前规格声明为准',
    ],
    method:
      'pk-sad-mad 主题方法：队列与名义日小时按受试者自身给药记录换算；不同基质的时点不可混用同一条给药参照；'
      + '未映射的时点按“未映射”留空并报告，不默认截断为 0。多剂形态要区分首剂与末剂参照，'
      + '但仍以当前规格声明的映射为准。',
    validationStrategy: '合成受试者 S01 名义日 2、相对时点 3 可换算；无映射时点输出未映射而非 0',
    limitations: [
      '不套用 BE 周期规则',
      '不携带任何项目的队列划分、名义日或基质常量',
    ],
    syntheticCases: [
      { input: '合成受试者 S01 名义日 2 时点 3', expected: '名义日 2、相对时点 3；无映射时点输出未映射而非 0' },
    ],
    version: '1.0.0',
  }),
  seed('dm-listing.batch-comparison.methods', {
    applicability: [
      'manual 与 medical 主题：批次交付需要新旧两版逐键比对',
      'row-logic 与 output-qc 主题：比对结果按行定位并单独标注',
    ],
    method:
      'manual/medical/row-logic/output-qc 主题方法：比对键取两版列集合的最大公共候选子集；'
      + '比对序列按键分组并从 1 重新编号；同一完整比对键重复出现时中止该次比对并报告；'
      + '空表产出空序列而不是崩溃；基线或比对引擎缺失时跳过比对并报告，不影响主 Listing。'
      + '比对结论只描述差异事实，不改写主 Listing 的业务结论；静态键配置不得跨批沿用，'
      + '跨环境基线不得当作同库基线，内部命名不直接喂给比对引擎。',
    validationStrategy:
      'common candidate keys form the max subset of both sides columns; the comparison sequence is '
      + 'grouped per key starting at 1; duplicate full comparison keys abort the comparison; '
      + 'an empty table yields an empty sequence; a missing baseline or engine skips the comparison '
      + 'without affecting the main listing',
    limitations: [
      '只覆盖批次比对方法，不替代当前项目的比对键定义',
      '不携带任何项目的基线位置、键名或历史批次标识',
    ],
    syntheticCases: [
      { input: '合成两版列集合 {A,B} 与 {A,C}', expected: '公共键为 A；两版各自独有列不进入基键' },
      { input: '合成同一完整比对键出现两次', expected: '中止比对并报告重复键，不产出合并结果' },
    ],
    version: '1.0.0',
  }),
];

export const listingKnowledgeContribution = {
  pluginId: LISTING_PLUGIN_ID,
  scenarioAliases: {
    manual: ['review'], medical: ['review'], pk: ['pk-common'], be: ['pk-common'], 'sad-mad': ['pk-common'],
  } as Record<string, string[]>,
};
