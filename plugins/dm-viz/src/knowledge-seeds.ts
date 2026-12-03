/** dm-viz 方法知识种子：平台知识服务只接受 SafeSeed
 *  （{knowledgeId, abstraction:{applicability,method,validationStrategy,limitations,syntheticCases,version}}）。
 *
 *  独立编写纪律：abstraction 为自包含判据与合成案例，不含项目名、真实数据、运行 ID、路径或可识别信息；
 *  外部系统只以通用概念出现。knowledgeId 稳定，主题映射由本文件与 knowledge/manifest.json 共同声明
 *  （SafeSeed 无 topics 字段，平台 safeDraft 生成记录时不分面，主题词面写入正文以便关键词检索）。
 *  导入是否成功只取决于部署安装的 checker：插件不自造 checker、不自报批准；无 checker 时导入失败关闭，
 *  由 index.ts 如实记入 seedState 降级，不阻断装配。
 */
import type { SafeAbstraction, SafeSeed } from '@ec-clinical/platform-knowledge/safety';

export const VIZ_PLUGIN_ID = 'ec-clinical-dm-viz';
export const VIZ_SEED_VERSION = '2026.11.27.1';

export const VIZ_TOPICS = ['selection', 'style', 'acceptance', 'pipeline'] as const;
export type VizTopic = (typeof VIZ_TOPICS)[number];
export const VIZ_TOPIC_MAP: Record<VizTopic, string[]> = {
  selection: ['selection'],
  style: ['style'],
  acceptance: ['acceptance'],
  pipeline: ['pipeline'],
};

/** knowledgeId → 主题（manifest seeds 的索引口径；主题词面同时写入正文，便于关键词检索）。
 *  这里的 topics 是插件侧独立编写并随包发布的目录元数据，不是请求/模型产物：
 *  平台 SafeSeed 要求 {knowledgeId, topics, abstraction}，topics 参与 checker 允许键。 */
export const VIZ_SEED_TOPICS: Readonly<Record<string, readonly string[]>> = {
  'dm-viz.chart.selection': ['selection'],
  'dm-viz.chart.style': ['style'],
  'dm-viz.chart.acceptance': ['acceptance'],
  'dm-viz.design.pipeline': ['pipeline'],
  'dm-viz.rbqm.render-forensics': ['acceptance'],
  'dm-viz.rbqm.config-residue': ['style'],
  'dm-viz.rbqm.ingest-coordination': ['pipeline'],
};

function seed(knowledgeId: string, abstraction: SafeAbstraction): SafeSeed {
  // KT-1 平台合同：cardMeta 必须显式声明；本插件暂无场景判定卡，一律 null（迁移为卡另行立票）。
  return { knowledgeId, topics: [...(VIZ_SEED_TOPICS[knowledgeId] ?? [])], cardMeta: null, abstraction };
}

export const vizSeeds: SafeSeed[] = [
  seed('dm-viz.chart.selection', {
    applicability: [
      'selection 主题：按数据形状与表达意图从图型目录确定性选型',
      '列类型已确认（数值 / 文本 / 日期）',
    ],
    method:
      'selection 主题方法：按意图映射图型——分布用直方或箱线，构成用堆叠条或饼（占比维度不超过 6 类），'
      + '趋势用折线（连续时点），比较用分组条，关联用散点；多系列时间数据优先数据驱动而非固定渲染。'
      + '选型前提是列类型已知，把类别列当数值轴是首要错因；只有当目录组合无法表达目标形态时才用烘焙选项，'
      + '并在交付物中标注烘焙原因。',
    validationStrategy: '合成三类别列加一数值列时选堆叠条，且不把类别列当作数值轴',
    limitations: [
      '不适用于只有视觉稿、没有数据语义的输入',
      '不携带任何项目的图型清单、配色或维度常量',
    ],
    syntheticCases: [
      { input: '合成数据 3 个类别列 + 1 个数值列', expected: '选堆叠条；不把类别列当数值轴' },
    ],
    version: '1.0.0',
  }),
  seed('dm-viz.chart.style', {
    applicability: [
      'style 主题：样式通过公开旋钮表达，不绕过白名单',
      '渲染器差异只留在适配器内部',
    ],
    method:
      'style 主题方法：样式只经公开旋钮（配色、堆叠、虚线、数值标签、图例、最小高度、轴反转、调色板等）表达；'
      + '折线配色必须同时写 lineStyle.color 与点色，只染点色是已知陷阱；堆叠需显式声明；'
      + '渲染器与适配器的差异只在适配器内部消化，不写成通用规则，也不逐图手改渲染输出替代配置。',
    validationStrategy: '合成折线配置只写了点色时判定为陷阱并补写 lineStyle.color',
    limitations: [
      '需要像素级还原视觉稿时不适用旋钮方法',
      '不携带任何项目的配色、尺寸或渲染器版本',
    ],
    syntheticCases: [
      { input: '合成折线配置只写了点色', expected: '判定为陷阱并补写线色 lineStyle.color' },
    ],
    version: '1.0.0',
  }),
  seed('dm-viz.chart.acceptance', {
    applicability: [
      'acceptance 主题：每张图交付前需要结构验收与并排证据',
      '验收记录绑定页面摘要与设计稿摘要',
    ],
    method:
      'acceptance 主题方法：交付前过结构验收（配置可解析、数据槽位闭合、布局无重叠与孤儿），'
      + '并在存在设计稿时生成并排证据；验收记录绑定页面摘要与设计稿摘要，复跑时摘要不变即视为结构等价。'
      + '执行成功、结构正确与独立业务验收是三件不同的事，不用截图冒充结构验收；'
      + '验收后再改配置必须重新出证据。',
    validationStrategy: '合成页面摘要与设计稿摘要一致时结构等价成立；摘要不同则重出并排证据',
    limitations: [
      '无设计稿时不编造并排证据',
      '不携带任何项目的设计稿标识、摘要或页面编号',
    ],
    syntheticCases: [
      { input: '合成页面摘要 D1 与设计稿摘要 D1', expected: '结构等价成立；摘要不同则重出证据' },
    ],
    version: '1.0.0',
  }),
  seed('dm-viz.design.pipeline', {
    applicability: [
      'pipeline 主题：输入为可提取图表块的自包含设计稿',
      '数据集已登记且列类型已确认',
    ],
    method:
      'pipeline 主题方法：管线固定五步——设计稿提取（自包含 HTML 提取图表块与语义）、与已登记数据集配对、'
      + '生成图表规格与布局配置、系统图表页渲染、结构验收与并排证据、封存交付。数据驱动优先：'
      + '配置不内嵌数据值，数据更新即图表更新；确定性排序与摘要保证同输入必得同配置，'
      + '形成确定性管线，复跑不依赖人工记忆步骤。',
    validationStrategy: '同一自包含设计稿重复提取时图表块数量与摘要一致',
    limitations: [
      '纯位图设计稿无法走提取，需人工先结构化',
      '不携带任何项目的设计稿路径、页面编号或数据集标识',
    ],
    syntheticCases: [
      { input: '合成自包含设计稿含 1 个图表块', expected: '提取 1 块并进入配对步骤；同输入复跑摘要一致' },
    ],
    version: '1.0.0',
  }),
  seed('dm-viz.rbqm.render-forensics', {
    applicability: [
      'acceptance 主题：配置正确不等于画面正确',
      '可取到运行实例或图元摘要时适用',
    ],
    method:
      'acceptance 主题方法：渲染验收取三层证据——目视核对几何与轴向（水平或竖直、类目在哪根轴、行数齐全；'
      + '颜色像素普查只能查色不能查轴向）、读取图元摘要判定实际绘制形态（填充、忽略、宽高比）、'
      + '把活体配置原样喂同一版本的渲染引擎做服务端复渲染对照设计稿，以区分“配置错”与“渲染管线错”。'
      + '截图需等画面稳定并加画布非空门禁；页面抖动时轮询重试，不凭单帧下结论；'
      + '下结论前先确认服务端口实际提供的代码版本。',
    validationStrategy: '合成配置轴类型与实际图元轴向不一致时判定为渲染管线与配置分离取证',
    limitations: [
      '只有静态截图时不得断言渲染管线无错',
      '不携带任何项目的页面地址、端口、模块名或设计稿标识',
    ],
    syntheticCases: [
      { input: '合成配置轴类型与实际图元轴向不一致', expected: '不以配置正确结案；要求复渲染对照' },
    ],
    version: '1.0.0',
  }),
  seed('dm-viz.rbqm.config-residue', {
    applicability: [
      'style 主题：设计稿整体转配置后可能残留组件',
      '运行时管线不可改时在配置面处理',
    ],
    method:
      'style 主题方法：把设计稿配置转为动态配置前先普查残留组件——色带组件的维度指向动态化后不存在的维时，'
      + '全部数据落到范围外而不可见，分段控件还会画出冒充 legend 的控件；中和方式是让控件只当 legend，'
      + '并把分段配色改为设计色，系列名与数据映射键不动。配置面补丁必须同时通过同版本复渲染与原版兼容核对，'
      + '并固化进重建函数，否则复跑复发；配置表达力缺口要如实标注，不伪造表达式。',
    validationStrategy: '合成色带维度指向已删除的维时判定数据落到范围外不可见并给出只当 legend 的中和方案',
    limitations: [
      '可改运行时管线时优先修管线而不是堆配置补丁',
      '不携带任何项目的组件名、维度名或配色常量',
    ],
    syntheticCases: [
      { input: '合成色带维度指向已删除的维', expected: '数据落到范围外不可见；给出只当 legend 的中和方案' },
    ],
    version: '1.0.0',
  }),
  seed('dm-viz.rbqm.ingest-coordination', {
    applicability: [
      'pipeline 主题：上传失败需分层定位后再行动',
      '可读导入队列状态与失败文件清单时适用',
    ],
    method:
      'pipeline 主题方法：摄取异常分层判断——解析失败批按失败文件清单逐个核对；长时间停在待处理说明解析进程停摆，'
      + '客户端重传无益，两者不可归为同一原因。单一假说必须用同内容对照证伪或证实后再写进结论。'
      + '查表顺序为按表标识直查、再按树搜索重试、最后按内容指纹兜底；外部系统按账号保持单一会话，'
      + '新会话会踢旧会话，跨会话操作需先协调占用并在重登后重新申明目标环境。',
    validationStrategy: '合成队列行停在待处理且长时间不变时判定为解析进程停摆而非上传格式错误',
    limitations: [
      '解析进程停摆期间不以重传代替上报',
      '不携带任何项目的账号、环境标识、队列行或文件名',
    ],
    syntheticCases: [
      { input: '合成队列行停在待处理且长时间不变', expected: '判为解析进程停摆，不判为上传格式错误' },
    ],
    version: '1.0.0',
  }),
];

export const vizKnowledgeContribution = {
  pluginId: VIZ_PLUGIN_ID,
  scenarioAliases: {} as Record<string, string[]>,
};
