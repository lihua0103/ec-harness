/** dm-participants 方法知识种子：平台知识服务只接受 SafeSeed
 *  （{knowledgeId, abstraction:{applicability,method,validationStrategy,limitations,syntheticCases,version}}）。
 *
 *  独立编写纪律：abstraction 为自包含判据与合成案例，不含项目名、真实数据、运行 ID、路径或可识别信息；
 *  外部登记系统、表名与账号一律以通用概念表述。knowledgeId 稳定，主题映射由本文件与
 *  knowledge/manifest.json 共同声明（SafeSeed 无 topics 字段，平台 safeDraft 生成记录时不分面，
 *  主题词面写入正文以便关键词检索）。导入是否成功只取决于部署安装的 checker：插件不自造 checker、
 *  不自报批准；无 checker 时导入失败关闭，由 index.ts 如实记入 seedState 降级，不阻断装配。
 */
import type { SafeAbstraction, SafeSeed } from '@ec-clinical/platform-knowledge/safety';

export const PT_PLUGIN_ID = 'ec-clinical-dm-participants';
export const PT_SEED_VERSION = '2026.11.27.1';

export const PT_TOPICS = ['channel', 'page', 'pairing', 'rbqm-ops'] as const;
export type PtTopic = (typeof PT_TOPICS)[number];
export const PT_TOPIC_MAP: Record<PtTopic, string[]> = {
  channel: ['channel'],
  page: ['page'],
  pairing: ['pairing'],
  'rbqm-ops': ['rbqm-ops'],
};

/** knowledgeId → 主题（manifest seeds 的索引口径；主题词面同时写入正文，便于关键词检索）。
 *  这里的 topics 是插件侧独立编写并随包发布的目录元数据，不是请求/模型产物：
 *  平台 SafeSeed 要求 {knowledgeId, topics, abstraction}，topics 参与 checker 允许键。 */
export const PT_SEED_TOPICS: Readonly<Record<string, readonly string[]>> = {
  'dm-participants.channel.pipeline': ['channel'],
  'dm-participants.page.assembly': ['page'],
  'dm-participants.pairing.acceptance': ['pairing'],
  'dm-participants.rbqm-ops.sql-endpoints': ['rbqm-ops'],
  'dm-participants.rbqm-ops.temp-table-write': ['rbqm-ops'],
  'dm-participants.rbqm-ops.registry-replace': ['rbqm-ops'],
  'dm-participants.rbqm-ops.shared-scope': ['rbqm-ops'],
  'dm-participants.rbqm-ops.import-queue': ['rbqm-ops'],
  'dm-participants.rbqm-ops.dataset-schema-reuse': ['rbqm-ops'],
  'dm-participants.rbqm-ops.source-rows-complete': ['rbqm-ops'],
};

function seed(knowledgeId: string, abstraction: SafeAbstraction): SafeSeed {
  // KT-1 平台合同：cardMeta 必须显式声明；本插件暂无场景判定卡，一律 null（迁移为卡另行立票）。
  return { knowledgeId, topics: [...(PT_SEED_TOPICS[knowledgeId] ?? [])], cardMeta: null, abstraction };
}

export const ptSeeds: SafeSeed[] = [
  seed('dm-participants.channel.pipeline', {
    applicability: [
      'channel 主题：原始数据清洗为留档表格，再导入数据集并渲染图表',
      '已获准读取的输入且列语义明确',
    ],
    method:
      'channel 主题方法：数据通道固定为原始数据读取、统一清洗、表格留档、数据集导入、图表渲染五步。'
      + '原始数据保留是硬约束：清洗产物写新文件，不写回原始数据；同一批次重复导入按源文件摘要判定是否变化。'
      + '导入以列类型为准，把清洗后的展示列当数值列是首要错因；未获准数据不进入通道。',
    validationStrategy: '合成原始文件清洗后原始内容不变，清洗产物为新文件；同输入重复导入按摘要判定未变化',
    limitations: [
      '未获准数据不入通道',
      '不携带任何项目的文件名、目录结构或列名',
    ],
    syntheticCases: [
      { input: '合成原始文件 F1 清洗后得到 F2', expected: 'F1 内容不变；F2 为新产物；重复导入按摘要判定未变化' },
    ],
    version: '1.0.0',
  }),
  seed('dm-participants.page.assembly', {
    applicability: [
      'page 主题：按参与者档案合同装配 18 张固定图与临床角色分区',
      '逐受试者数据由统一注入通道提供，而非逐人复制配置',
    ],
    method:
      'page 主题方法：参与者档案页按合同装配 18 张固定图，并按临床角色分区组织；图配置参数化（策展参数），'
      + '逐受试者数据由统一注入通道提供，不逐人硬编码配置。夹具图集在同输入下的摘要稳定，重渲染不漂移；'
      + '图集与分区以档案合同为准，不按项目增删图。',
    validationStrategy: '同一输入两次装配得到相同页面摘要，且逐受试者数据来自注入通道而非硬编码',
    limitations: [
      '项目要求自定义图集时不沿用固定清单',
      '不携带任何项目的图号、角色名或数据值',
    ],
    syntheticCases: [
      { input: '合成同一输入两次装配', expected: '两次页面摘要一致；逐受试者数据来自注入通道' },
    ],
    version: '1.0.0',
  }),
  seed('dm-participants.pairing.acceptance', {
    applicability: [
      'pairing 主题：设计稿为可提取图表块的自包含文档',
      '已登记数据集的列语义明确',
    ],
    method:
      'pairing 主题方法：设计稿经提取与逐图配对后渲染图表页，并做并排对比验收；配对以图表语义（标题与角色分区）'
      + '为单位，不以文档位置。验收证据绑定页面摘要与设计稿摘要；未配对成功的图明确列出并人工处置，不静默丢弃。'
      + '导入数据先做零泄漏核对，确认不含个体级标识后才可参与渲染。',
    validationStrategy: '合成两个图表块其中一个无同名数据集列时，配对成功一个并列出一个未配对项',
    limitations: [
      '纯位图稿不自动配对',
      '不携带任何项目的设计稿路径、图号或个体级数据',
    ],
    syntheticCases: [
      {
        input: '合成 2 个图表块，其中 1 个无同名数据集列',
        expected: '配对成功 1 个、未配对 1 个并列出；零泄漏核对通过后进入渲染',
      },
    ],
    version: '1.0.0',
  }),
  seed('dm-participants.rbqm-ops.sql-endpoints', {
    applicability: [
      'rbqm-ops 主题：需要把结果持久化到目标表时',
      '只做数据核对时用预览端点即可',
    ],
    method:
      'rbqm-ops 主题方法：外部登记系统的 SQL 能力有两个端点，行为不同——预览端点物化临时表、执行查询并返回结果集，'
      + '但不写目标表；保存端点才把临时表按目标列序映射并写回目标表。只用预览端点时接口会返回成功与数据行，'
      + '而目标表行数前后不变，这是“写不进去”最常见的假象。判定方法是落库前后比较总行数与标识统计，未变即未落库。',
    validationStrategy: '合成预览端点返回 2 行时目标表行数不变，判定为未落库',
    limitations: [
      '只做核对时不必落库',
      '不携带任何项目的端点名、表名或账号',
    ],
    syntheticCases: [
      { input: '合成预览端点返回 2 行', expected: '目标表行数不变；判定为未落库' },
    ],
    version: '1.0.0',
  }),
  seed('dm-participants.rbqm-ops.temp-table-write', {
    applicability: [
      'rbqm-ops 主题：需要清理或改写既有行',
      '执行账号对目标表只有受限权限',
    ],
    method:
      'rbqm-ops 主题方法：保存链路的执行顺序是先把目标表复制到临时表、执行用户 SQL、再由批量拷贝把临时表写回目标表。'
      + '因此对临时表的删除或更新会真正写回目标表；直接删除目标表会被受限执行账号拒绝，即使应用层账号是管理员'
      + '也不改变，因为 SQL 一律落在受限账号上。去重类操作应先在临时表上按业务键标记保留行再删除多余行，'
      + '让批量拷贝把干净结果写回。',
    validationStrategy: '合成临时表 3 行含 1 个重复业务键时去重后写回 2 行；直接删除目标表会被拒绝',
    limitations: [
      '新建数据不需要先删除目标表',
      '不携带任何项目的表名、账号名或键名',
    ],
    syntheticCases: [
      { input: '合成临时表 3 行含 1 个重复业务键', expected: '临时表去重后写回 2 行；直接删除目标表会被拒' },
    ],
    version: '1.0.0',
  }),
  seed('dm-participants.rbqm-ops.registry-replace', {
    applicability: [
      'rbqm-ops 主题：目标环境已存在该业务的登记行',
      '首次写入空表时不涉及去重',
    ],
    method:
      'rbqm-ops 主题方法：保存链路的替换语义依赖服务端尾部对旧行的删除，而该删除同样走受限账号，'
      + '可能被权限拒绝并静默失效；结果是重复保存会累积重复登记行。重复行会让前端按标签唯一的校验判定整页异常，'
      + '表现为参与者图表加载失败。正确处置是在临时表上按业务键去重后保存一次，或由管理员为受限账号补齐删除权限。'
      + '长期看每次落位前核对总行数与去重键计数是否相等。',
    validationStrategy: '合成登记行重复 2 次时去重后保存 1 行，且总行数与去重键计数相等',
    limitations: [
      '首次写入不涉及替换语义',
      '不携带任何项目的表名、行数或研究标识',
    ],
    syntheticCases: [
      { input: '合成登记行重复 2 次', expected: '去重后保存 1 行；总行数与去重键计数相等' },
    ],
    version: '1.0.0',
  }),
  seed('dm-participants.rbqm-ops.shared-scope', {
    applicability: [
      'rbqm-ops 主题：多个会话或程序共用同一账号',
      '单会话独占账号时风险较低',
    ],
    method:
      'rbqm-ops 主题方法：外部系统的当前研究与当前环境保存在服务端账号状态，且同账号单会话——新登录会踢掉旧会话。'
      + '并行使用同一账号会发生两件事：互相踢线导致请求失败，以及上传与写入落到别的研究里。'
      + '因此登录后必须显式申明目标环境，被踢重登后要重新申明；上传后按导入队列核验本研究是否出现新行，'
      + '没有新行即落错研究，而不是摄取故障。',
    validationStrategy: '合成新会话登录后未申明环境时，上传无新行应判为落错范围而非摄取故障',
    limitations: [
      '单会话独占账号时仍应申明目标环境',
      '不携带任何项目的账号、环境标识或队列行',
    ],
    syntheticCases: [
      { input: '合成新会话登录后未申明环境', expected: '上传前必须申明；未申明时新行不出现属落错范围' },
    ],
    version: '1.0.0',
  }),
  seed('dm-participants.rbqm-ops.import-queue', {
    applicability: [
      'rbqm-ops 主题：通过上传接口建表',
      '向已有表追加数据不经队列时不适用',
    ],
    method:
      'rbqm-ops 主题方法：上传接口只负责写文件并插入队列行，真正建表由独立轮询进程完成。队列状态语义要分开判断：'
      + '没有本研究的新行是落错范围；有新行但长时间停在待处理是解析进程未运行；新行变为处理失败才是解析真失败，'
      + '应查 failureFileList 中的失败原因，备注常是泛化文本、分辨度低。同名文件在队列处理中时重复上传会被拒绝，'
      + '进程未运行时该状态不会自解。',
    validationStrategy: '合成队列新行长时间停在待处理时判定为解析进程未运行，不判定为上传失败',
    limitations: [
      '直接向已有表追加数据不适用队列语义',
      '不携带任何项目的文件名、队列标识或失败原因文本',
    ],
    syntheticCases: [
      { input: '合成队列新行状态为待处理且长时间不变', expected: '判定为解析进程未运行，不判定为上传失败' },
    ],
    version: '1.0.0',
  }),
  seed('dm-participants.rbqm-ops.dataset-schema-reuse', {
    applicability: [
      'rbqm-ops 主题：数据集按表名复用',
      '改列结构或内容时适用',
    ],
    method:
      'rbqm-ops 主题方法：数据集语义是按表名查找并复用，不会因为上传内容或表头变化而重建表。'
      + '因此修改图表数据集结构后若沿用旧表名，服务端返回的仍是旧表元数据，新列一律缺失，配置校验报数值列缺失。'
      + '正确做法是上传前按表头加全部数据行的摘要派生版本化表名重传；同输入幂等复用，表头或内容一变'
      + '就自然落到新表，旧表不删除以保留历史快照。',
    validationStrategy: '合成表头新增一列但沿用旧表名时判定新列缺失，改用版本化表名重传',
    limitations: [
      '只改数值不改表头时可直接复用旧表',
      '不携带任何项目的表名、列名或摘要实例',
    ],
    syntheticCases: [
      { input: '合成表头新增一列但沿用旧表名', expected: '判定为复用旧元数据导致新列缺失；改用版本化表名' },
    ],
    version: '1.0.0',
  }),
  seed('dm-participants.rbqm-ops.source-rows-complete', {
    applicability: [
      'rbqm-ops 主题：图表数据源行由模型派生',
      '各图构建器按字段过滤源行',
    ],
    method:
      'rbqm-ops 主题方法：从模型生成图表源行时，每个域只推必要列，但各图构建器会按字段过滤（按等级过滤、'
      + '按状态过滤），缺字段的行会被静默滤掉，表现为整表 0 行并在落位时报无可用行。新增或修改图表时'
      + '先核对源行字段与该图过滤条件一一对应，补齐字段后仍要回归过滤条件，避免只补字段不回归。',
    validationStrategy: '合成源行缺少被过滤的等级字段时该行被滤空，补齐后行保留',
    limitations: [
      '直接读取模型对象而非源行时不适用',
      '不携带任何项目的字段名、过滤值或行数',
    ],
    syntheticCases: [
      { input: '合成源行缺少被过滤的等级字段', expected: '该行被滤空；补齐字段后行保留' },
    ],
    version: '1.0.0',
  }),
];

export const ptKnowledgeContribution = {
  pluginId: PT_PLUGIN_ID,
  scenarioAliases: {} as Record<string, string[]>,
};
