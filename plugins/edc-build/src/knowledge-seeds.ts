/** edc-build 方法知识种子：平台知识服务只接受 SafeSeed
 *  （{knowledgeId, topics, cardMeta, abstraction:{applicability,method,validationStrategy,limitations,syntheticCases,version}}）。
 *
 *  独立编写纪律：abstraction 六字段是自包含判据与合成案例，不含项目号、真实业务值、运行 ID 或路径；
 *  knowledgeId/topics 与 knowledge/manifest.json 逐条一致；cardMeta.appliesTo.edcFamilies 原样映射
 *  manifest 的族标签（rave 专属 5 条、any 通用 6 条），检索侧 filterDeclaredEdc 才能按族收窄。
 *  导入是否成功只取决于部署安装的 checker：插件不自造 checker、不自报批准；无 checker 时
 *  importSeeds 失败关闭，由 index.ts 记入 seedState 降级，不阻断装配。
 */
import type { SafeAbstraction, SafeSeed } from '@ec-clinical/platform-knowledge/safety';

export const EDC_BUILD_PLUGIN_ID = 'edc-build';
export const EDC_BUILD_SEED_VERSION = '2026.12.16.1';

/** knowledgeId → 主题（与 knowledge/manifest.json seeds[].topics 同一口径）。 */
export const EDC_BUILD_SEED_TOPICS: Readonly<Record<string, readonly string[]>> = {
  'edc-build.rave.structure-draft-first': ['edc-build', 'database-design', 'convention'],
  'edc-build.rave.pretext-only': ['edc-build', 'convention'],
  'edc-build.convention.conventional-controls': ['edc-build', 'convention'],
  'edc-build.rave.other-paired-specify': ['edc-build', 'database-design'],
  'edc-build.rave.two-matrices': ['edc-build', 'database-design'],
  'edc-build.convention.draft-naming': ['edc-build', 'convention'],
  'edc-build.convention.oid-and-structure': ['edc-build', 'database-design', 'convention'],
  'edc-build.rave.spreadsheetml-index-shift': ['edc-build', 'parsing', 'als'],
  'edc-build.standards.cdash-sdtm-naming': ['edc-build', 'standards', 'database-design'],
  'edc-build.standards.iso8601-ct': ['edc-build', 'standards', 'convention'],
  'edc-build.standards.visit-structure': ['edc-build', 'standards', 'database-design'],
};

/** knowledgeId → manifest appliesTo.edcFamilies（原样映射，不新增不删减）。 */
export const EDC_BUILD_SEED_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  'edc-build.rave.structure-draft-first': ['rave'],
  'edc-build.rave.pretext-only': ['rave'],
  'edc-build.convention.conventional-controls': ['any'],
  'edc-build.rave.other-paired-specify': ['rave'],
  'edc-build.rave.two-matrices': ['rave'],
  'edc-build.convention.draft-naming': ['any'],
  'edc-build.convention.oid-and-structure': ['any'],
  'edc-build.rave.spreadsheetml-index-shift': ['rave'],
  'edc-build.standards.cdash-sdtm-naming': ['any'],
  'edc-build.standards.iso8601-ct': ['any'],
  'edc-build.standards.visit-structure': ['any'],
};

/** 判定卡元数据：场景族是封闭枚举（form/field/rule-design），证据槽位与分流是稳定小写标识。 */
function seed(knowledgeId: string, scenarioFamily: 'visit-design' | 'form-design' | 'field-design' | 'rule-design', pageSet: readonly ('EC' | 'FEC' | 'MR' | 'Dynamic' | 'FORMAT')[], abstraction: SafeAbstraction): SafeSeed {
  return {
    knowledgeId,
    topics: [...(EDC_BUILD_SEED_TOPICS[knowledgeId] ?? [])],
    cardMeta: {
      scenarioFamily,
      appliesTo: { pageSet, edcFamilies: [...(EDC_BUILD_SEED_FAMILIES[knowledgeId] ?? [])] },
      evidenceSlots: [
        { slot: 'crf-matrix', sourcePriority: ['matrix-workbook', 'reference-als'], requiredWhen: 'compile-form-from-matrix-row' },
      ],
      triage: [{ page: pageSet[0]!, rule: knowledgeId.split('.').pop() ?? 'convention' }],
      conflictsWith: [],
    },
    abstraction,
  };
}

export const edcBuildSeeds: SafeSeed[] = [
  seed('edc-build.rave.structure-draft-first', 'rule-design', ['EC'], {
    applicability: [
      'Rave 初始 DEV 草稿（V0.x）阶段：ALS 只建结构与码表，逻辑层留 Studio 人工阶段',
      '初始 DEV 草稿：只保留系统级逻辑，业务级 Checks/Derivations 不预置',
    ],
    method:
      'Rave 初始 DEV 草稿（V0.x）阶段，逻辑层收敛为系统级最小集：Checks 仅受试者标识派生与受试者名'
      + '唯一性两条，Derivations 仅当前时间戳一条，CustomFunctions 仅受试者标识派生一个，编码/Lab/Email'
      + ' 配置清零。除此之外的业务逻辑不预置，等 Studio 人工阶段配置。成熟设计规范可含全量逻辑'
      + '（实测公司模板 demo_02 为人工所建、带 1417 条检查与 93 个自定义函数），不可据此判定初始草稿有误。',
    validationStrategy: '对账比表单/字段/码表层；逻辑层按 draft 规则静态校验，由验证器 V_CONV_DRAFT 承担',
    limitations: [
      '本方法只约束初始 DEV 草稿（V0.x）阶段；成熟设计规范含全量逻辑属正常形态',
      '系统级三条的具体表达式以目标 Rave 版本为准，本方法只约束集合',
    ],
    syntheticCases: [
      { input: '合成初始草稿：表单 DEMO 带 1 条业务 Check', expected: 'Checks 只剩 CF_DRV_USUBJID 与 Set_Subject_Name 两条系统级' },
      { input: '合成初始草稿：Coder 配置 3 条', expected: 'Coder 相关配置清零' },
    ],
    version: '1.0.0',
  }),
  seed('edc-build.rave.pretext-only', 'field-design', ['EC'], {
    applicability: [
      'Rave 语境：界面文案列有 PreText/SASLabel/HeaderText/HelpText 四处',
      '编译产出用于结构草稿评审，不直接进入生产',
    ],
    method:
      '界面文案只填 PreText；HeaderText 与 HelpText 恒空，不把提示语散落到多处。'
      + 'SASLabel 按既有交付统计约 95% 覆盖，缺省不补造。待审特殊控件的标注写审核备注，不写 HelpText。',
    validationStrategy: '合成字段 preText=提示、headerText=标题、helpText=帮助，经规则后仅 preText 保留',
    limitations: [
      '待审特殊控件可能临时在 HelpText 留标注，审核通过后必须清除',
      '不覆盖已有 ALS 已填 HeaderText 的迁移场景（迁移保留原值时另立规则）',
    ],
    syntheticCases: [
      { input: '合成字段 DE1：preText=症状、headerText=症状标题、helpText=填写帮助', expected: 'HeaderText 与 HelpText 置空，PreText 保持「症状」' },
    ],
    version: '1.0.0',
  }),
  seed('edc-build.convention.conventional-controls', 'field-design', ['EC', 'Dynamic'], {
    applicability: [
      '初始 DEV 草稿阶段：控件选常规类型；动态搜索列表/动态选项依赖环境配置，不在初始草稿预置',
      '目标是以可评审的占位先固定结构，再由人工配置动态组件',
    ],
    method:
      '初始 DEV 草稿阶段遇到动态搜索列表或动态选项类控件时，编译产物降级为长文本占位，并附带待配置标注'
      + '（NOTE: to be configured as <原组件> in Rave Studio (pending manual review)），保留原组件名。'
      + '不虚构下拉码表，不猜测数据源。成熟设计规范可使用动态组件（实测公司模板 demo_02 含 100 个动态'
      + '搜索字段且为人工所建），不可据此判定初始草稿有误。',
    validationStrategy: '合成字段 controlType=DynamicSearchList 经规则后变 LongText 且 helpNote 携带原组件名',
    limitations: [
      '只做占位降级；动态组件的真实配置仍需人工在 Studio 完成',
      '标注文本里的组件名来自输入本身，输入缺失时标注保留占位词',
    ],
    syntheticCases: [
      { input: '合成初始草稿字段 DM1：controlType=DynamicSearchList', expected: 'controlType=LongText，helpNote 标注 pending manual review' },
    ],
    version: '1.0.0',
  }),
  seed('edc-build.rave.other-paired-specify', 'field-design', ['EC'], {
    applicability: [
      'Rave 语境：码表条目的 Specify 标志决定“其他”是否要求补充说明',
      'Other 类选项以同级长文本字段配对承接，不靠 Specify 展开',
    ],
    method:
      '码表条目的 Specify 标志一律置 false；Other 类选项改由同级长文本字段配对承接。'
      + '迁移时保留 Other 配对文本字段，不因 Specify=false 而删除配对字段。',
    validationStrategy: '合成码表含 specify=true 条目经规则后全部 specify=false 且 Other 配对字段仍在',
    limitations: [
      '只约束编译产出；Studio 内既已启用 Specify 的存量不回改',
      '配对字段名按 Other/Oth 后缀识别，其他命名约定另立规则',
    ],
    syntheticCases: [
      { input: '合成码表 AEOUT：条目「其他」specify=true，另有 AEOUT_OTH 字段', expected: 'specify 全为 false，AEOUT_OTH 字段保留' },
    ],
    version: '1.0.0',
  }),
  seed('edc-build.rave.two-matrices', 'form-design', ['EC'], {
    applicability: [
      'Rave 语境：矩阵是表单到访视的批量指派容器',
      '构建产出需要全量与唯一两个视角',
    ],
    method:
      '构建两个矩阵：全量表单矩阵（All_CRF，全部表单按 Matrix 访视标记指派）与唯一表单矩阵'
      + '（U_CRF，表单集合与 All_CRF 完全相同，每张表单恰好一个 X、全部落在 ALL_CRF 表头的首个'
      + '夹列——即受试者夹列；人工版 2026-12-16 实测口径）。默认取全量矩阵。规格已带两矩阵时以文件为准。',
    validationStrategy: '合成三表单经规则后 All_CRF 与 U_CRF 表单集合一致，U_CRF 各表单仅受试者夹列一个 X',
    limitations: [
      'U_CRF 的单点落位固定为首夹列；若项目另有约定（如落在首个访视夹）另立规则',
      '规格已带两矩阵（如真实导出解析所得）时本方法不改动，以文件为准',
    ],
    syntheticCases: [
      { input: '合成表单 AE、VS、PE（无已带矩阵）', expected: 'All_CRF 与 U_CRF 均含 AE/VS/PE，U_CRF 各表单仅首夹列一个 X' },
    ],
    version: '1.0.0',
  }),
  seed('edc-build.convention.draft-naming', 'rule-design', ['EC'], {
    applicability: [
      '通用：构建草稿需要稳定可追溯的命名',
      '项目代号、版本号与日期由调用方提供',
    ],
    method:
      '草稿名格式 DEV_<项目>_V<版本>_<DDMonYYYY>（英文三字母月）。来源同步链与来源 URL 没有真实值时'
      + '留空，不造数。日期解析失败时保持原草稿名不动，不猜测日期。',
    validationStrategy: '合成 project=DEMO、version=1、date=2026-12-16 经规则得 DEV_DEMO_V1_16Dec2026',
    limitations: [
      '不覆盖项目内部另有草稿命名标准的场景（以项目标准优先）',
      '日期只接受 yyyy-mm-dd 输入',
    ],
    syntheticCases: [
      { input: '合成输入 project=DEMO、draftVersion=1、date=2026-12-16', expected: 'draftName=DEV_DEMO_V1_16Dec2026' },
      { input: '合成输入 date=16/12/2026', expected: '格式非法，草稿名保持编译占位值不变' },
    ],
    version: '1.0.0',
  }),
  seed('edc-build.convention.oid-and-structure', 'form-design', ['EC'], {
    applicability: [
      '通用：OID 是目标系统里的稳定主键，命名必须可读且可校验',
      '访视夹、单位与码表的结构归属在编译期决定',
    ],
    method:
      'OID 用全大写域式缩写，新建 OID 不超过 8 个字符，超限 fail-closed 不静默截断。'
      + '表单 OID 须符合 ^[A-Z][A-Z0-9]{0,7}$：大写字母开头，其后为大写字母或数字，允许序号数字'
      + '（2026-12-19 依据 9 个真实项目人工 ALS 统计，人工件普遍带序号数字如 PR4、VS2、LB10）；'
      + '不以下划线或数字开头。访视夹保持扁平、OID=访视码；单位随字段携带（unit），不建单位码表；码表条目用'
      + '编码值/序号/显示文本/Specify 四列表达。',
    validationStrategy: '合成 OID ABCDEFGH(8 字符)通过；ABCDEFGHI(9 字符)报 OID_TOO_LONG；表单 OID 规范为 ^[A-Z][A-Z0-9]{0,7}$（允许序号数字如 LB10）',
    limitations: [
      '迁移自参考 ALS 的既存 OID 豁免长度检查（属既存事实，不是新建）',
      '8 字符内的同义缩写选择属人工评审范围，编译不做语义缩写',
    ],
    syntheticCases: [
      { input: '合成新建表单 OID=DEMO1', expected: '通过（≤8 且全大写域式）' },
      { input: '合成新建表单 OID=DEMOFORM1', expected: '拒绝并报 OID_TOO_LONG' },
    ],
    version: '1.0.0',
  }),
  seed('edc-build.rave.spreadsheetml-index-shift', 'rule-design', ['FORMAT'], {
    applicability: [
      'Rave Architect 下载的 SpreadsheetML（Office 2003 XML）行内 Cell 携带 ss:Index 位移',
      '解析结果用于编译与对账，错列会直接造成结构错误',
    ],
    method:
      '解析 Cell 列位必须按 ss:Index 位移：缺 Index 时取「上一格 Index+1」（不是已见格数+1）；'
      + '空 Cell（无 Data 子元素）也占位推进列指针。解析出的列位再用已知列头交叉验证，'
      + '列头对不上时 fail-closed 报错，不按猜测列序继续。',
    validationStrategy: '合成稀疏行 Cell(Index=2)+Cell(无Index)+空Cell 解析后列位为 2、3、4',
    limitations: [
      '不按 ss:Index 位移解析会串列，得到假读数并污染下游编译',
      '只处理 SpreadsheetML；xlsx 二进制走平台工作簿读取器，两条路径不混用',
    ],
    syntheticCases: [
      { input: '合成行 <Cell ss:Index="2">B</Cell><Cell>C</Cell><Cell/>', expected: '解析列位 B=2、C=3、空 Cell 占位=4' },
    ],
    version: '1.0.0',
  }),
  seed('edc-build.standards.cdash-sdtm-naming', 'form-design', ['EC'], {
    applicability: [
      '通用：从 CRF 采集到 SDTM 变量命名与数据映射的设计场景',
      '涉及 SDTM 域变量命名、CDASH 映射与 SAS V5 变量名长度限制',
    ],
    method:
      'SDTM 变量名由 2 位域代码前缀加后缀组成：Events 主题变量用 --TERM，Interventions 主题变量用 --TRT，'
      + 'Findings 主题变量用 --TESTCD（--TEST 是其长名）；变量名最长 8 字符，沿用 SAS V5 传输文件规则。'
      + 'CDASH 面向 CRF 采集并采用标准变量名以便映射到 SDTM，一张 CRF 可容纳多个域的变量；'
      + 'CDASH 到 SDTM 的映射有时复杂，不能假定逐一等同，设计时逐字段核对映射关系（待临床专家确认）。'
      + '来源：https://www.cdisc.org/standards/foundational/sdtmig/sdtmig-v3-3/html；'
      + 'https://www.cdisc.org/standards/foundational/cdash；'
      + 'https://www.cdisc.org/kb/articles/cdisc-published/short-history-cdisc-and-sas-transport-files',
    validationStrategy: '合成 CRF 含事件与检验字段，按域代码前缀加后缀命名并核对变量名长度不超过 8 字符',
    limitations: [
      '只约束命名与映射关系，不替代项目 CRF 与 SDTM 映射规范的逐字段裁定',
      'CDASH 到 SDTM 映射复杂，不以命名相似推断逐一等同（待临床专家确认）',
    ],
    syntheticCases: [
      { input: '合成 CRF 字段：事件原始术语、Findings 检验代码', expected: '事件用 --TERM 后缀，Findings 检验代码用 --TESTCD（--TEST 为长名），变量名不超过 8 字符' },
      { input: '合成 CRF 一页同时采集 AE 与 CM 字段', expected: '按各字段所属域分别映射到 SDTM，不假定 CDASH 与 SDTM 一一等同' },
    ],
    version: '1.0.0',
  }),
  seed('edc-build.standards.iso8601-ct', 'field-design', ['EC'], {
    applicability: [
      '通用：日期时间格式、受控术语取值与编码字段链设计场景',
      '涉及 SDTM 日期时间存储、--STAT/SEX/UNIT 取值与 AE/CM 编码字段',
    ],
    method:
      '日期时间按 ISO 8601 存储，允许完整、部分或不完整的日期时间。受控术语：--STAT 取 NOT DONE 表示未做；'
      + '性别码表 SEX 现行取值为 F、M、INTERSEX、U；单位码表 UNIT 源自 UCUM 的规范化子集。'
      + '编码字段链：AE 的 AETERM 为原始术语、AEMODIFY 放为编码修改的文本、AEDECOD 为字典派生文本'
      + '（MedDRA 首选术语）、AEBODSYS 为系统器官分类；CM 的 CMDECOD 为字典派生通用名、CMCLAS 为药物分类；'
      + 'MedDRA 与 WHODrug 是授权字典，不内嵌字典内容。'
      + '来源：https://www.cdisc.org/standards/foundational/sdtmig/sdtmig-v3-3/html；'
      + 'https://evs.nci.nih.gov/ftp1/CDISC/SDTM/SDTM%20Terminology.txt',
    validationStrategy: '合成受控字段 --STAT 取 NOT DONE、SEX 取 F，日期时间样例按 ISO 8601 完整与部分形式存储',
    limitations: [
      '只覆盖已核实的取值与字段链，不扩充其他受控术语取值',
      'MedDRA 与 WHODrug 为授权字典，不内嵌其内容，编码由授权字典完成',
    ],
    syntheticCases: [
      { input: '合成日期字段只知年月：2026-12', expected: '按 ISO 8601 存储为部分日期时间' },
      { input: '合成 AE 原始术语字段与编码结果字段', expected: 'AETERM 保留原始术语，AEMODIFY 放编码修改文本，AEDECOD 放 MedDRA 首选术语，AEBODSYS 放系统器官分类' },
    ],
    version: '1.0.0',
  }),
  seed('edc-build.standards.visit-structure', 'visit-design', ['EC'], {
    applicability: [
      '通用：访视结构与访视名设计场景',
      '涉及计划/非计划访视、Subject Visits（SV）域与访视变量设计',
    ],
    method:
      '访视信息集中在 Subject Visits（SV）域，核心变量有 VISITNUM、VISIT；'
      + '访视名由申办方自定义、没有 CDISC 受控术语，'
      + '非计划访视可用通用名（如 Unscheduled）。项目内访视短码与全名对照要单列并全库一致（待临床专家确认）。'
      + '来源：https://www.cdisc.org/standards/foundational/sdtmig/sdtmig-v3-3/html',
    validationStrategy: '合成计划/非计划访视：单列访视短码与全名对照并核对全库一致',
    limitations: [
      '项目内访视短码与全名对照须单列并全库一致，目前标注待临床专家确认',
      '访视名无 CDISC 受控术语，不得套用统一标准词表',
    ],
    syntheticCases: [
      { input: '合成计划访视：SV 中 VISITNUM=3、VISIT=Cycle 1 Day 1', expected: 'SV 记录 VISITNUM 与申办方自定义的 VISIT 访视名' },
      { input: '合成额外访视未出现在计划访视中', expected: '按非计划访视处理，可用通用名如 Unscheduled' },
    ],
    version: '1.0.0',
  }),
];
