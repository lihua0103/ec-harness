# Harness 自主学习、架构审查与优化设计（2026-12-13）

| 项 | 内容 |
|---|---|
| 基线 | dev 分支 fabb292 初始快照，另有工作区五个未提交脚本 |
| 证据方式 | 静态目录计数与重点调用链抽查，未逐行审完，未运行测试、未连接数据库、未做 UI 真测，研究文献核验口径见第一部分第 2 节 |
| 结论口径 | 前半为 Harness 自主学习目标设计，后半为九项工程审查，全部验收为计划验收，不含已通过声明，不评需求完成率 |

## 路径前缀表

| 前缀 | 完整路径 |
|---|---|
| C | packages/platform-control/src/ |
| K | packages/platform-knowledge/src/ |
| T | packages/platform-runtime/src/ |
| W | packages/platform-workbench/src/client/ |
| E | apps/enterprise-workbench/src/ |

正文其余路径按仓库相对路径书写，行号引用形如路径:行号。

## 第一部分 Harness 自主学习目标设计

本部分回答一个问题，Harness 能否从纠错中自我记忆并进化升级。第 1 节用合成例直接回答，第 2 节给研究参照，第 3 节逐环节实查现状，第 4 节给目标设计，第 5 节给实测判据。学习链为整体第一优先，安全回归 D1、D2、R1、R2 可并行推进。

### 1 开篇合成例与直接回答

合成例（设计示例，非运行结果） 一条 DVP 访视级任务中，模型把两次编号相邻的访视合并为一行，复核用合成输入独立重算后发现行数不符，人工确认根因是重复访视键缺少区分位。纠错完成后提出问题，下一次遇到同类任务，Harness 能否自动带着这次教训做得更好。

直接回答 以当前证据回答，还不能宣称已能。本仓已有学习材料采集、候选、验证、激活、快照检索等基础环节，静态证据未证明纠错自动归纳、独立验证、升级行为、下一次更好这一整条已连续生效，因此不宣称自动进化已实现，更不宣称顶尖。第一优先目标是以跨会话、同代码同模型的纠错迁移打通这条链，先在一条 DVP 任务上跑通，再复制到四个插件。迁移载体为记忆与策略文本，业务判断不固化进代码，代码与模型权重保持不变。选择记忆作载体的理由是业务判断随组织与任务型变化，改代码需要发版周期，而记忆条目自带适用范围、失效条件与版本，可按任务型演进并可撤回。

关键源码依据 K/cordis.ts:314 与 :956 为复盘开关，:404 与 :417 当前复盘技能说明明确复盘由操作者触发，:411 止于 CANDIDATE，:716-733 经 captureSafeAbstract 关联 sourceCaseId。此结论限这一路径，不泛化到全部渠道。据此提出拟议做法，在已授权范围由纠错事件自动投递独立复盘任务，任务内自主归纳或判无可复用经验，保持验证器独立。

打通顺序（拟议） 先证明单条链路在同一任务型内复用，再证明跨任务型迁移，最后才谈跨插件推广。

### 2 近期研究参照

下表为方向性参照。核验截至 2026-12-13 本轮，前两项读过正文，后三项仅摘要或概要，近期原文覆盖到 2026-11-06，非全市场综述。不引用任何未经证实的版本信息、效益数据或评测成绩。

| 来源 | 日期与深度 | 具体启示 | 局限 |
|---|---|---|---|
| [Components of Agent Memory](https://www.anthropic.com/research/components-of-agent-memory) | 2026-11-06，正文 | dreaming 在任务后整理经历与纠错，支持把复盘设为固定环节 | 单篇研究，未给出与本仓同构的落地证据 |
| [Demystifying Evals for AI Agents](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) | 2026-01-09，正文 | 用可重复任务与明确评分逻辑发现行为变化，是第 5 节判据的方法来源 | 研究语境，移植到本仓需自建任务与评分 |
| [Agentic Context Engineering](https://arxiv.org/abs/2510.04618) | 2025-10-06，摘要 | 借助策略、指令与证据更新上下文即可改进表现，权重保持不变，与本文不改权重的路线一致 | 仅摘要，不引用其具体数字 |
| [LongMemEval](https://arxiv.org/abs/2410.10813) | 2024-10-14，摘要 | 持续交互下的长期记忆可以系统评测，支撑分层记忆与失效判据 | 仅摘要，其任务形态与本仓不同构 |
| [Contextual Retrieval](https://www.anthropic.com/engineering/contextual-retrieval) | 2024-09-19，概要 | 检索前为片段补上下文可改善召回，对应第 4 节检索链的回填复核（拟议） | 概要级，在本仓语料上的增益未验证 |

### 3 能力实查

实查口径 静态证据只证明代码路径存在与注释意图，运行效果一律列为待验证。程序限额只描述边界，不据此否定模型智能。上游宿主推理、模型权重更新、生产开关、全自动提炼均未证存在，本文不按已实现处理。

| 环节 | 现状与实际责任 | 缺证或待验证 |
|---|---|---|
| 复盘入口 | K/cordis.ts:314 与 :956 为复盘开关，:404 与 :417 复盘技能说明明确复盘由操作者触发，:411 止于 CANDIDATE，:716-733 经 captureSafeAbstract 关联 sourceCaseId | 自动触发复盘未证，结论限该路径，K/cordis.ts:297 尚有文件库默认路径按遗留待排除记录，未核实部署是否使用 |
| 提案写入 | C/service.ts:10993-11019 episodePropose 写 PROPOSED 或 NO_REUSABLE_CONCLUSION 与摘要 | 状态推进不等于已有可检索的知识版本 |
| 候选生成 | K/learning-cases.ts:105-122 的 proposeFromCase 接收调用方传入的 draft，需 contributionConfirmed，:114-122 为贡献确认与 draft 处理 | 自动归纳未证，候选依赖外部给稿 |
| 结论认领 | K/service.ts:1070-1072 注释要求认领后给出候选或 NO_REUSABLE_CONCLUSION | 认领后的归纳质量无评测 |
| 独立验证 | K/validation-task.ts:132-166 执行已安装独立套件并比对实际与预期，K/validation.ts:159-179 要求覆盖声明完整且证据有效，K/validation/suite-drafting.ts:57 与 :81-87 的 draftSuite 提供模板 not()、boundary() 与格式扰动 | 套件执行与模板起草是两件事，业务语义级验证仍缺 |
| 自动验证调度 | C/scheduler.ts:175 每拍 drainKnowledgeValidation limit 5，条件为有 worker 且调度未禁用（C/bootstrap.ts:691、:712），未配置 knowledgeAccess 时 C/service.ts:9852-9854 返回零 | 能自动验证并按条件激活，不能由此推断已自动发布 |
| 回执与激活 | K/service.ts:2497-2517 有回执校验和激活 | 激活后的行为增益未测 |
| 范围扩大 | K/scope-promotion/promote.ts:149-154 要求 operator 权限，激活、发布、扩大范围相互分离，控制面应用发布的 autoPromote 与知识发布无关 | 跨范围自动扩散未证，也不应默认开启 |
| 技能注册与提炼 | K/cordis.ts:956-958 仅 reviewTools 且有技能服务才注册 knowledge-review 供模型提炼，与 plugins/dm-dvp/src/index.ts:421-426 的 dm-dvp 均使用随包技能文本 | 注册、被触发、产生更优技能版本是三种状态，查阅范围未证实运行时自动改写 |
| 采集与投递 | C/service.ts:9765 定义 captureReviewDecision，:9780 入队调用，:9833 校验后入队，C/scheduler.ts:170 每拍 limit 10，:9856 起的 drainKnowledgeCaptureOutbox 无 sink 不投递 | 采集覆盖率与质量无口径 |
| 纠错事件线索 | C/http.ts:2217 人工纠正入口，C/service.ts:9816-9829 recordHumanCorrection 发 revision.manual_edited 信号，:9781-9786 复核意见正文不入事件 | 复核正文不进事件，归纳输入受限 |
| 检索 | K/pg/store/search.ts:41 PG 分字符、双字、trigram 为现役路径，K/retrieval.ts:166 规则排序，K/retrieval/retrieval-call-ledger.ts:58-59 已分 hits 与 loaded | 检索前范围限定与回填复核缺位 |
| 快照检索 | K/pg/snapshot-readonly.ts:160-162 与 :200 有指针用清单，无指针取符合条件 ACTIVE，坏指针关闭 | 无指针时验证候选须隔离，避免提前生效 |
| 存储入口并存 | K/authority-cli.ts:164 与 K/cordis.ts:440 用 new KnowledgeService(validated.storePath, ...)，K/service.ts:275 用 new KnowledgeStore(path)，K/store.ts:714 有 new DatabaseSync(path)，控制面 C/bootstrap.ts:424-431 仅接入 PG 只读快照源并构造 PgKnowledgeStore | PG 唯一目标下确有遗留构造路径，实际部署未核，不推断部署事故，文件库归遗留不作现役建议 |
| 上下文装配 | C/bootstrap.ts:106-119 bindKnowledgeSnapshotPg 到 readSnapshotPg 绑定，C/child-worker.ts:506-520 传标识、摘要与 patch，K/cordis.ts:632 快照工具 | 装配结果与任务增益的关联未证 |
| 计划调整 | C/formation-executor/formation-service.ts:541-557 已有 evaluatePlan 到非 PENDING 审计与 planRevisionDecision 的当前任务调整 | 仅限当前任务，跨任务学习未证需另验 |
| 采用与结果记账 | K/service.ts:1943-1979 引用校验与 CITED，K/usage/usage-facts.ts:11-25 定义 ARTIFACT_ADOPTED、HUMAN_CORRECTED、FINAL_OUTCOME 且未知须保留，K/service.ts:2800-2803 CORRECTED 映射 HUMAN_CORRECTED，:2955-2959 有 artifactSha256 才记 ARTIFACT_ADOPTED，C/service.ts:5207-5211 与 K/service.ts:2877-2880 有运行终态投递和记账，K/service.ts:2678 有使用账 | 不能从枚举存在断定都有线上回执，记账不代表实际增益 |
| 空结果校验 | C/child-worker.ts:421-427 有 declared-none 校验 | 只防虚报空结果，不证正向归纳 |
| 规则查询与修复 | T/decision/four-questions.ts:3 查规则，T/repair/targeted-repair.ts:7 轮数上限 2 | 限额为程序边界，不作能力判断 |
| 插件模型入口 | plugins/dm-dvp/src/index.ts:426 与 :467 允许模型调用和工具注册 | 任务内工具选择策略未成文 |
| 评测晋级 | C/training/role-evaluation-service.ts:384-387 有评测晋级判定 | 判据未与跨任务迁移目标对齐 |
| 上游部件 | upstream/deepseek-harness-git/package.json:3-4 版本 0.2.3-alpha.4，packages/compaction/compaction/src/index.ts:111-132 为上下文压缩机制，packages/skill/skill-filesystem/src/index.ts:924 从文件读取技能 | 仅凭这些不能证明跨任务学习 |

小结 责任划分清晰，缺口集中在三处，自动归纳的起点、语义级独立验证、与下一次任务增益的闭环度量。

### 4 目标设计

目标行为（拟议） Harness 在任务中辨识证据缺口，按上下文选择工具，验证失败后修改计划或停止，任务后由独立复盘提炼可复用策略或明确放弃。以下机制全部为拟议，通过本仓扩展点接入，不改上游，不要求更新模型权重。

```mermaid
stateDiagram-v2
  [*] --> 任务中
  任务中 --> 任务中: 辨识证据缺口，按上下文选工具
  任务中 --> 计划调整: 验证失败
  计划调整 --> 任务中
  任务中 --> 停止: 预算耗尽或不可确认
  任务中 --> 任务后复盘: 任务完成或停止
  任务后复盘 --> 策略候选: 证据充分且可复用
  任务后复盘 --> 放弃: 证据不足
  策略候选 --> 独立验证
  独立验证 --> 激活: 留出样本重放通过
  独立验证 --> 放弃: 验证失败
  激活 --> 下次任务: 检索命中并满足采用条件
  下次任务 --> [*]
```

图 1 拟议的学习环状态图，复盘与验证相互独立，激活与采用分离。

程序固定项（拟议） 授权沿用现有贡献确认与范围角色，隔离按训练与评测的项目加时间分离，证据与幂等按事件 id 与留出样本执行，预算含轮数、耗时与成本上限，版本按策略 version 字段管理，回退按 status 撤回。模型只在授权范围内产出候选与理由。

复用原则（拟议） 依托 learning-cases、validation 套件与调度、cordis 快照与技能、retrieval 账本、usage facts 等已有部件接线，不另建并行知识库。快照无指针时验证候选须隔离运行，避免提前生效（拟议）。复盘启动前验证同一权威库、同组织同知识版本的跨进程写入验证与绑定可读，失败禁止学习版本投用（拟议，针对 K/authority-cli.ts:164、K/cordis.ts:440、K/service.ts:275、K/store.ts:714 与 C/bootstrap.ts:424-431 所证的入口并存风险，实际部署未核，不推断部署事故）。

任务内与跨任务边界（拟议） 任务内计划调整复用 C/formation-executor/formation-service.ts:541-557 的现有部件，跨任务学习另行验证，两者不混同。

分层记忆（拟议） 短期上下文保存会话内状态，项目经历保存本仓任务与纠错记录，可迁移知识保存跨项目策略，版本化技能策略保存带版本的策略文本与配套验证套件。长期记忆条目不保存真实业务文本，也不保存隐式推理链，只记录结论、前提与证据引用，缩小泄密面并保持可审计。

字段级协议（拟议）

| 字段 | 含义 |
|---|---|
| id | 策略条目标识 |
| scope | 适用范围，含插件、任务型、组织维度 |
| precondition | 适用前提与例外 |
| evidence_refs | 证据引用与来源版本 |
| invalidation | 失效条件 |
| counter_examples | 反证与已知不适用场景 |
| version | 策略版本，增量合并的单元 |
| status | 候选、激活、降级、撤回之一 |

版本与回退（拟议） 新旧版本增量合并，冲突隔离保存，独立留出样本重放通过方可切换，出现负迁移即降级，撤回旧入口时清理缓存并保护在途任务。

自动判定边界（拟议） 已授权范围内且独立证据充分时可自动采用。保留现有贡献确认、跨范围授权与法定签署环节，模型不自批，不直接修改生产源码或权重。

审计与失效（拟议） 每条策略记录创建来源、验证留出集、最近命中与最近拒用，失效测试随门禁按改动触发，策略撤回后在评测组中应表现为与无知识组无显著差异。

拟议接口与包职责

| 拟议接口 | 所在包 | 职责 |
|---|---|---|
| capture-delta | 控制面 | 任务后提取候选事件，携带事件 id 供去重 |
| learning-case-intake | 知识面 | 候选登记与认领，复用 learning-cases 入口 |
| suite-validate | 知识面 validation | 独立验证与留出重放 |
| memory-store | 知识面 store | 分层记忆存取与版本管理 |
| retrieval-pipeline | 知识面 retrieval | 召回、重排与证据核验 |
| adoption-ledger | 知识面 | 采用与拒用理由记账 |

事件去重按事件 id 幂等，失败重放不重复计数。记忆链（拟议）为经验版本、检索命中、采用或拒用理由、动作与结果、回写五段。检索链（拟议）为词法加上下文候选、可选向量候选、重排、证据核验四段，检索前限定范围，命中后回填复核，未见增益不升级采用。模型路由（拟议）按难度证据与预算动态决定模型选择、单智能体执行或独立复核，预算耗尽即停。

贯穿合成例（设计示例，非运行结果） 重复访视误合并的纠错经独立复盘任务提炼为策略条目，前提写明键区分位缺失时先做去重检查，证据引用指向当次任务与复核脚本。变字段名的新任务命中同一策略，完成字段映射后复用并记采用账。缺少重复实例的反例任务命中后按反证拒用，记录拒用理由。源头规则变更后旧版策略满足失效条件，撤回并回退到无策略基线，在途任务不受影响。

### 5 顶尖水平的实测判据

是否达到顶尖水平只能实测判定。判据门槛为拟议示例，非既定事实。固定代码、模型、版本与预算，设三组隔离评测，无知识组、当前版组、候选版组，训练与评测按项目加时间隔离，三组同题，每题多次独立运行，报告置信区间，记忆组间隔离，加入反事实反例，关键错误零容忍，样本不足不升级。每题多次独立运行用于估计方差，组间差异需超出置信区间才计为行为变化，单次运行结果不作为升级依据。

量化指标（拟议，需交代分母） 首次通过率、同类错误复发率、负迁移率、正确拒用率、引用可支持率、耗时与成本。三处缺证各配一个判据，归纳起点看候选采纳前的独立验证通过数，语义验证看补证通过率，闭环度量看复发率变化。

四插件判据输入 dm-dvp 用输入结构变化测迁移，锚点覆盖（plugins/dm-dvp/src/coverage.ts:192-229）只能测匹配，语义差异需补证。dm-listing 用 checker（plugins/dm-listing/src/checker.ts:33-68）以合成输入独立重算列、行、值作自动判分。dm-participants（plugins/dm-participants/src/index.ts:609-631）与 dm-viz（plugins/dm-viz/src/index.ts:627-640）断言配对传递、渲染非空、重叠与孤儿处理，pending 不可当成功。纠错后的下一题以复发率与正确拒用率衡量。scripts/dvp-eval-90.mjs:138 与 :189 的 precision 与 recall 口径可复用，分数只作组间对照输入，不证明跨任务学习。

门禁扩展（拟议） scripts/check-development-standard.mjs:467-473 已查包边界与知识清单，scripts/verify-all.cjs:88 与 :97-133 为门禁清单。建议新增检查模型输出 schema、失败联合类型、模块依赖方向、可复跑轨迹与策略版本绑定、按改动检查与失效测试。

采用与回滚（写实口径） 候选策略的采用条件为留出重放通过并伴一个评测周期的负迁移监控，迁移按插件逐个切换，回滚按策略版本撤回并清缓存。

## 第二部分 工程审查（九项）

## 1 建议与优先级总览

| ID | 主题 | 判定类别 | 建议优先级 | 改造方向 |
|---|---|---|---|---|
| D1 | 企业台草稿保存版本错配 | 缺陷（已确认） | P1 | 基线四元组（拟议）与冲突双保留（拟议） |
| D2 | 工具错误返回携带输入片段 | 缺陷（已确认） | P1 | 安全解析（拟议）与成功失败联合类型（拟议） |
| R1 | PG 桥超时后恢复路径缺失 | 风险（部署恢复待测） | P1 | 单一恢复负责人（拟议）与单飞重建（拟议） |
| R2 | 跨服务撤回水位一致性 | 风险 | P1 | 撤回事件流水（拟议）与权威兜底查询（拟议） |
| D3 | 企业台静默失败与轮询体验 | 体验缺陷 | P2 | 分支级行为修正 |
| O1 | 巨型文件职责集中 | 结构 | P2 | 门面冻结（拟议）按用例拆分 |
| O2 | 知识沉淀可观测性缺口 | 可观测性缺口 | P2 | 沉淀漏斗计数（拟议） |
| O3 | 演练覆盖与门禁分层 | 工程保障缺口 | P2 | 分层门禁（拟议）与演练隔离（拟议） |
| O4 | 插件间重复逻辑 | 重复实现 | P3 | 共享纯函数（拟议）与合同测试（拟议） |

第一部分学习链为整体主线，工程审查内部建议执行顺序为 D2、D1、R1、R2、D3、O1、O3、O2、O4。D2 最小闭环，同时为 O4 确定共享层位置。

## 2 方法与边界

- 统计口径为 12 模块 src 下 ts、tsx、js、mjs、vue，排除声明、测试、生成与依赖文件，合计 715 个文件、163530 个换行符（wc -l）。
- 按换行计最大的三个文件为 C/service.ts 11108 行、W/WorkbenchPage.tsx 5927 行、C/store.ts 4204 行。
- 本文事实仅取文中给出的路径与行号，未读取范围不下结论，未验证的边界一律标注。
- 文中不含真实业务数据，不含线上事故证据，风险不写成已发生。
- 所有新增名词与指标均标注拟议，落地前需评审命名与口径。
- 抽查集中在运行、控制面、知识面、插件与企业台客户端的重点调用链，未覆盖的路径不写入结论。

## 3 各模块功能与现状图

- platform-runtime 运行生命周期底座，finish 需 exitProven（packages/platform-runtime/src/run.ts:102-105），retry 重置启动标识（同文件 :158-166）。
- platform-identity 断言转主体与访问策略（packages/platform-identity/src/index.ts:3-9），控制面 C/identity-access.ts:16 消费。
- platform-control 控制面，承载引导、恢复、调度、派发、知识采集出箱、撤回联动、交付检查与 PG 存储。
- platform-knowledge 知识面，承载交付语义、快照保护、检索排序、上下文预算裁剪与撤回权威。
- platform-workbook OOXML 读取共享库（packages/platform-workbook/src/index.ts:6-10）。
- platform-viz 可视化共享底座（packages/platform-viz/src/index.ts:11-27）。
- 插件 dm-dvp 工作簿处理对账（plugins/dm-dvp/src/index.ts:34）与学习案例工具路径（同文件 :765-768），dm-listing 列表任务（plugins/dm-listing/src/index.ts:31，workbook.ts:3 复用 workbook 库），dm-participants 受试者设计配对交付（plugins/dm-participants/src/index.ts:9-21），dm-viz 可视化建模渲染导出（plugins/dm-viz/src/index.ts:9-31）。
- platform-workbench 平台台 React 客户端，入口 W/WorkbenchPage.tsx，路由状态 W/route-store.ts:14，W/use-work-index.ts:148 已有中断检查。
- enterprise-workbench 企业台，E/app.mjs:6 与 :34 为 state 加 render 结构。
- 客户端内已有两处保护可作改造基底，E/app.mjs 的 generation 防乱序与 W/use-work-index.ts:148 的中断检查。

```mermaid
graph TD
  subgraph CL["客户端"]
    E1["企业台 E/app.mjs（state+render，:25 :27 :31 :33 草稿链）"]
    W1["平台台 W/WorkbenchPage.tsx（use-work-index.ts:148 中断检查）"]
  end
  subgraph CP["控制面 C"]
    B["bootstrap.ts :56-70 :620 :691-712 :66"]
    SCH["scheduler.ts :156 :169-170"]
    SVC["service.ts :4434 :2602-2611 :2606-2609 :9765 :9780 :9833 :9856 :5334"]
    DLV["delivery.ts :92-111 交付撤回检查"]
    ST["store.ts 规模分析对象 :1142 :1300 :1323-1334"]
    WCR["pg/store/work-crud.ts :348-353 草稿写点"]
    PPS["pg/pg-platform-store.ts :146-150 写者租约"]
    PGC["pg/pg-connection.ts :99-105 :207-213 :243-247"]
    PGB["pg/pg-sync-bridge.ts :19-24 :115-118"]
  end
  subgraph KP["知识面 K"]
    KS["service.ts :1070 :1400-1445 :2320"]
    KR["release.ts :339 :361"]
  end
  subgraph PL["插件与共享库"]
    DVP["dm-dvp index.ts :34"]
    LST["dm-listing index.ts :31"]
    PRT["dm-participants index.ts :9-21"]
    VIZ["dm-viz index.ts :9-31 :379-380"]
    WB["platform-workbook index.ts :6-10"]
    PV["platform-viz index.ts :11-27 errors.ts :6-10"]
  end
  ID["platform-identity index.ts :3-9"]
  E1 -->|"api.saveDraft expectedRevision（D1）"| SVC
  SCH -->|"每拍 dispatchOutbox"| SVC
  SVC -->|"撤回权威调用（R2）"| KS
  KR --- KS
  B -->|"PG 现役"| ST
  PGB ---|"同步桥"| PGC
  ID -.->|"主体与策略消费"| CP
  DVP --> WB
  LST --> WB
  VIZ --> PV
  PRT --> PV
```

图 2 现状模块关系。仅绘制上文证据支持的调用方向。DLV、WCR、PPS 为定位标注，不表达未验证的内部调用。知识采集的 sink 位置未在证据中定位，不画投递终点。

## 4 运行主链与知识主链

运行主链（链名拟议，描述现状）。

1. 引导。C/bootstrap.ts:56-70 控制面配置 PG 优先，生产或已配置部署缺 URL 报 CONTROL_STORE_PG_REQUIRED。
2. 恢复。C/bootstrap.ts:620 与 :691-712 完成恢复、孤儿协调与续跑，有 worker 且调度未禁用才启动调度。
3. 调度。C/scheduler.ts:156 每拍调用 [C/service.ts:4434](../packages/platform-control/src/service.ts#L4434) 的 dispatchOutbox。
4. 派发决策。C/service.ts:4450-4475 按容量与全停延后，终态与 UNKNOWN 跳过，执行器缺失释放，:4501 与 :3202-3204 决策等待退还尝试并 park，C/autonomy/decision-wait.ts:15 15000ms 后可重扫，并非永久搁置。
5. 失败出口。C/service.ts:4544 与 :4565 死信与退避。
6. 生命周期。packages/platform-runtime/src/run.ts:102-105 finish 需 exitProven，:158-166 retry 重置启动标识。
7. 鉴权。packages/platform-identity/src/index.ts:3-9 断言转主体与访问策略，C/identity-access.ts:16 消费。

知识主链（链名拟议，描述现状）。

1. 触发。C/service.ts:9765 定义 captureReviewDecision，:9780 入队调用，:9833 review 触发需运行关联知识插件，校验后入队。
2. 出箱。C/scheduler.ts:169-170 每拍 limit 10，[C/service.ts:9856](../packages/platform-control/src/service.ts#L9856) drainKnowledgeCaptureOutbox，无 sink 不投递，失败走退避与死信。
3. 另路。plugins/dm-dvp/src/index.ts:765-768 另有学习案例工具路径。
4. 接收。K/service.ts:1070 delivered 不代表学习完成，:1400-1445 快照检查覆盖摘要、可见、撤销、撤回、场景与 EDC，快照指针见 K/pg/snapshot-readonly.ts:160-162 与 :200。
5. 消费。K/retrieval.ts:166 排序，K/context-assembly.ts:86 预算裁剪。
6. 撤回联动。K/http.ts:388-389 与 C/service.ts:2602-2611 都调权威，K/service.ts:2320 转 [K/release.ts:339](../packages/platform-knowledge/src/release.ts#L339) 与 :361 重撤拒绝。

## 5 逐项优化设计

### D1 企业台草稿保存版本错配（P1）

- 判定类别 缺陷（已确认客户端版本错配，无线上事故证据，不推断影响面）。
- 条件 同一用户两个窗口分别持有 r7 与 r8 并交错保存。E/app.mjs:25 openWork 对 dirty 草稿执行 local.revision = draft.revision 以保留本地文字，:31 以 api.saveDraft(id, text, d.revision) 提交本地版本，409 时暂停编辑，:27 普通刷新不触发检查，:33 侧栏工作项点击 openWork(b.dataset.work, ...) 进入工作项，dirty 在切换中保留。
- 影响 服务端 [C/http.ts:1855](../packages/platform-control/src/http.ts#L1855) 的 expectedRevision 进入 [C/service.ts:5334](../packages/platform-control/src/service.ts#L5334) 后空返回 WORK_DRAFT_REVISION_STALE，PG 现役写点 [C/pg/store/work-crud.ts:348](../packages/platform-control/src/pg/store/work-crud.ts#L348) 起的 :348-353 事务中先读再比较 expectedRevision，先在 JS 中对版本再 INSERT ON CONFLICT DO UPDATE，写语句自身未带 revision 条件，依据含 [C/pg/pg-platform-store.ts:767](../packages/platform-control/src/pg/pg-platform-store.ts#L767)。同事务先读比较不能据以推断并发原子性，此为待验证并发风险，受写者约束与隔离级别影响。r7 与 r8 时序交错时现有暂停逻辑可能阻止不了覆盖。
- 证据 E/app.mjs:25、:27、:31、:33，C/http.ts:1855，C/service.ts:5334-5335，C/pg/store/work-crud.ts:348-353，C/pg/pg-platform-store.ts:767-769。
- 改动边界与失败处理 引入基线四元组（拟议）即 baseRevision、remoteRevision、编辑代次、本地文本。基线只随成功保存或显式合并变动。冲突时暂停并保留两份文本（拟议称冲突双保留）。迟到响应只更新 remoteRevision，不得清新编辑区（拟议称迟到写屏障）。服务端配合改用条件写与受影响行数判断（拟议），保证双连接同一基线至多一份成功。改动限定 E/app.mjs 保存与打开分支、配套 api 层与 PG 草稿写点，不改撤回与交付语义。灰度若出现误暂停，用行为开关（拟议）回退旧 openWork 行为。
- 可检验结果 计划验收为 PG 并发验收（拟议新增脚本）在隔离 PG 演练库上模拟双窗口 r7 与 r8 交错，断言后写者收到 WORK_DRAFT_REVISION_STALE 且本地两份文本不丢失，同基线竞写至多一份成功。PG 默认启用写者租约（[C/pg/pg-platform-store.ts:146](../packages/platform-control/src/pg/pg-platform-store.ts#L146) 与 [C/bootstrap.ts:66](../packages/platform-control/src/bootstrap.ts#L66)），并发验收按租约条件分别覆盖拒绝写者与同基线竞写两类，只在隔离测试环境验证。门禁 node scripts/check-development-standard.mjs 退出码 0。

### D2 工具错误返回携带输入片段（P1）

- 判定类别 缺陷（已确认，仅工具返回可证，不推断日志或其他外传渠道）。
- 条件 插件工具解析 args 中 Json 字段失败时，取 text.slice(0,40) 拼入错误消息。dm-viz 见 [plugins/dm-viz/src/index.ts:379](../plugins/dm-viz/src/index.ts#L379) 与 :75-79、:211，dm-participants 见 plugins/dm-participants/src/index.ts:587 与 :85-89、:202。
- 影响 packages/platform-viz/src/errors.ts:6-10 将 code 与 message 拼接，run 返回的 detail 即 message 且以 as T 直传调用方，原始输入片段随错误返回调用方。
- 证据 上列路径行号。
- 改动边界与失败处理 抽出共用安全解析（拟议）与成功失败联合类型（拟议），保留既有错误码与字段名枚举，返回内容不含原始值。改动范围限两插件解析点、platform-viz 错误构造与后续 O4 共享层。若联合类型放宽影响既有调用方，先在平台侧保留旧消息构造为弃用别名，插件逐个切换。
- 可检验结果 计划验收为合成哨兵（拟议）触发解析失败，断言完整序列化结果包含 detail 与 message 在内不含哨兵内容，错误码与字段名枚举不变。

### R1 PG 桥超时后恢复路径（P1）

- 判定类别 风险（连接级确认已证，部署恢复待测，检查路径未见生产自动重建，不排除外部重启）。
- 条件 C/pg/pg-sync-bridge.ts:19-24、:87-88、:115-118 用 Atomics.wait 50ms 分片等待，默认 60s 超时后终止 worker，原桥后续调用得到 PG_BRIDGE_DEAD。C/pg/pg-connection.ts:99-105 存在显式 reconnect，:207-213 与 :243-247 在回滚失败或提交结果未知时终止连接。
- 影响 桥死后依赖外部介入，运行中事务可能停在未知提交态。
- 证据 上列路径行号。
- 改动边界与失败处理 设单一恢复负责人（拟议，控制面内单点模块）。触发后先摘除就绪并暂停任务认领，再单飞重建（拟议，同一时刻仅一个重建尝试），成功后重验租约与会话，失败按有限退避重试，超限受控退出。未知提交先按业务键对账（拟议），禁止盲重放。改动限 C/pg 与引导装配处。恢复流程观测事件循环延迟（拟议指标），先测后决定是否异步化，恢复自身崩溃不得阻塞进程退出。
- 可检验结果 计划验收为故障注入（拟议新增）模拟 worker 超时与提交回包丢失两类用例，断言进入受控重建、认领暂停、对账记录落库，超限后进程非零码退出。

### R2 跨服务撤回一致性（P1）

- 判定类别 风险（直接入口与中间失败路径成立，快照保护仍在）。
- 条件 知识面 HTTP 入口 K/http.ts:388-389 与控制面 C/service.ts:2602-2611 都调用撤回权威。K/service.ts:2320 转 [K/release.ts:339](../packages/platform-knowledge/src/release.ts#L339) 与 :361 重撤拒绝。控制面写点已核为 C/service.ts:2606-2609 顺序写，失败向上传播，:2609 落 releaseWithdrawalUpsert，未见定期补偿，撤回水位存取见 C/pg/store/misc-crud.ts:275-295。
- 影响 权威成功而本地事务未达时水位滞后，直接入口绕过控制面时同样可能滞后，且无补偿兜底。关键后果链在 [C/delivery.ts:92](../packages/platform-control/src/delivery.ts#L92) 至 :111 整段，:92-99 assertReleaseNotWithdrawn 按本地 releaseWithdrawalGet 命中抛 DELIVERY_RELEASE_WITHDRAWN，:106 为 this.assertReleaseNotWithdrawn(packageId)，:110-111 在 SEALED 转 DELIVERED 前执行，未绑定发布不拦。仅能确认水位可能落后而影响这道交付检查。K/service.ts:1400-1445 快照保护仍在，不推断失效正文已可读。
- 证据 上列路径行号。
- 改动边界与失败处理 权威侧同事务记录撤回事件（拟议表撤回事件流水），控制面按组织、发布、事件三元组幂等消费（拟议），水位单调更新，另设定期的补账（拟议）。对绑定发布的交付，水位不可信时查权威，不可确认则暂缓（拟议称权威兜底查询），并明确撤回与交付并发的判定时点（拟议称判定时点约定）。事件最终一致不能独自保证零窗口，交付侧必须保留兜底查询与暂缓。历史回填后先影子对比（拟议）再切消费。改动限 K/release 写路径、C 撤回联动与消费端、C/delivery 检查处。补账失败记告警不阻断业务读，事件序倒退时拒绝并告警。
- 可检验结果 计划验收为在两入口分别于权威调用前后注入断点，重复与乱序事件重放，断言幂等消费与水位单调，跨组织事件互不影响，影子对比差异为零，并覆盖权威已撤而水位未到期间交付被暂缓的用例。

### D3 企业台静默失败与轮询体验（P2）

- 判定类别 体验缺陷（分支行为，不动协议与后端）。
- 条件 E/app.mjs:21 busy 时直接返回，:27 quiet 刷新失败不设 error，:29 轮询，:49 切换 catch 为空。已有 generation 防乱序。
- 影响 后台刷新失败用户无从感知，切换失败无提示，busy 期间操作无解释。
- 证据 上列路径行号。
- 改动边界与失败处理 按动作禁用并给出原因（拟议称动作禁用提示）。quiet 刷新失败标陈旧态并显示恢复入口与最后成功时间（拟议称陈旧标记）。写操作失败不自动重放，转人工确认。改动限 E/app.mjs 各分支与渲染层。新分支异常走现有渲染兜底，不新增全局错误边界。
- 可检验结果 计划验收为分支注入后界面出现陈旧标记且恢复后清除，busy 提示出现，切换失败提示出现，generation 乱序用例语义保持。

### O1 巨型文件职责集中（P2）

- 判定类别 结构。
- 条件 C/service.ts 11108 行，:1828 保留策略、:1891 封存、:2018 回执、:4434 派发、:9869 投递同文件。C/store.ts 4204 行，:1142、:1300、:1323、:1334 混布项目、草稿、审计。W/WorkbenchPage.tsx 5927 行，:236、:325、:495 宿主历史与运行记录，:4951 已用 useWorkIndex。
- 影响 用例改动集中在单文件，回归面与评审成本大。
- 证据 上列路径行号。
- 改动边界与失败处理 公开门面冻结（拟议）。控制面按用例拆出派发用例模块与知识采集用例模块（均拟议）。存储按窄接口单事务（拟议）拆项目、草稿、审计接口。平台台拆出历史面板与运行记录面板组件（拟议），保留单路由。拆分以 re-export 保兼容，任一批次出现行为差异即回退该批 re-export。
- 可检验结果 计划验收为门面导出集合 diff 为空，调用方 import 路径零改动，node scripts/check-development-standard.mjs 退出码 0。

### O2 知识沉淀可观测性（P2）

- 判定类别 可观测性缺口。
- 条件 现状可证的是触发、入队、出箱与 delivered 状态（证据见知识主链），缺统一口径的分段计数与延迟。
- 影响 K/service.ts:1070 delivered 不代表学习完成，凭投递算采纳会高估。
- 证据 K/service.ts:1070，C/service.ts:9765、:9780、:9833、:9856。
- 改动边界与失败处理 建沉淀漏斗计数（拟议）按采集、投递、学习结论、激活、发布、命中分别计数，附待决与拒绝计数、去重分母与分段延迟（均为拟议指标）。缺 sink 告警与补投（拟议）。重放不重复计数（拟议幂等口径）。不断言现有实现无幂等，只约定新口径下的判定。改动限控制面采集出箱与知识面接收侧的计数埋点。
- 可检验结果 计划验收为合成一次采集到发布全程，六段计数各加一，重放同批事件计数不变，sink 缺失出现告警且补投成功后清除。

### O3 演练覆盖与门禁分层（P2）

- 判定类别 工程保障缺口。
- 条件 scripts/verify-all.cjs:96 直接清单未列五个脚本，不断言无间接 CI 路径。scripts/ent-03-workload-queue.mjs:8、:61-78、:127 与 scripts/trn-04-edc-adapter-round.mjs:13、:41-44、:86 用 lib 加合成数据与独立预期，非零退出即失败。scripts/ent-01-tenant-lifecycle-drill.mjs:28 内存成员通道，scripts/ent-07-usage-reconciliation-drill.mjs:47 内存 SQLite，scripts/ent-08-upgrade-rollback-drill.mjs:52、:61-69、:224 实际 PG 演练库加默认指针内存 SQLite 混合，SQLite 属遗留替身待淘汰，ENT-07 与 ENT-08 的默认指针须改隔离 PG，不计入验收。
- 影响 门禁口径不完全可见，演练环境形态不一致，跳过无痕。
- 证据 上列路径行号。
- 改动边界与失败处理 构建绑定提交校验（拟议）、快测与隔离 PG 的分层门禁（拟议三层）、演练隔离与跳过显式记录（拟议，跳过须输出原因码）。改动限 scripts 目录与 CI 配置，不动演练断言口径。
- 可检验结果 计划验收为门禁清单与 verify-all 输出一致且五脚本状态显式列出，ent-08 在无 PG 时输出跳过原因码而非静默通过。

### O4 插件间重复逻辑（P3）

- 判定类别 重复实现。
- 条件 plugins/dm-dvp/src/client/entry-visibility.ts:10 与 plugins/dm-listing/src/client/entry-visibility.ts:10 的 entryApplies 逻辑重复。
- 影响 同一规则两处维护，改动易漂移。
- 证据 上列路径行号。
- 改动边界与失败处理 结合 D2 的共享层按职责下沉纯函数（拟议名 entryApplies 共享模块），配合合同测试（拟议）锁定两插件行为，保留各插件特有参数与错误码。后续逻辑分化时允许插件本地覆写并在合同测试标注差异用例。
- 可检验结果 计划验收为两插件对同一组合入参的可见性判定与拆分前一致，共享模块单一来源。

## 6 分批迁移与回退

批次划分（拟议）。

| 批次 | 内容 | 退出条件（拟议） | 回退方式 |
|---|---|---|---|
| 一 | D2、D1 | 哨兵断言与 PG 并发验收通过，门禁退出码 0 | 行为开关回退旧解析与旧 openWork 分支 |
| 二 | R1、R2 | 故障注入与断点注入验收通过，影子对比差异零，暂缓用例通过 | 恢复旁路（拟议）停用恢复负责人，消费端回退现状直写路径，事件流水保留不清除 |
| 三 | D3、O1、O3、O2 | 各项可检验结果通过且门面 diff 为空 | 整批回退 re-export 或开关 |
| 四 | O4 | 合同测试锁定与拆分前一致 | 恢复两份本地实现 |

顺序说明 批次一先行，D2 同时为 O4 确定共享层位置。批次二需演练库就绪，交付侧兜底查询（拟议）需 C/delivery 与撤回联动两侧同步回归，验收取 T-R2 判定列。批次三中 O1 拆分与 O3 门禁分层互不依赖，可并行推进。每批回退开关在上线前演练一次成功才算就绪（拟议退出条件）。

## 7 测试矩阵

| 编号 | 关联项 | 方法 | 环境与数据 | 判定 | 状态 |
|---|---|---|---|---|---|
| T-D1 | D1 | PG 并发脚本（拟议新增） | 隔离 PG 演练库，合成草稿 r7 r8 | 后写者收 WORK_DRAFT_REVISION_STALE，两份文本保留，同基线竞写至多一份成功，按租约条件覆盖拒绝写者与同基线竞写 | 计划 |
| T-D2 | D2、O4 | 哨兵序列化断言（拟议新增） | 合成输入，无真实数据 | 序列化结果不含哨兵，错误码不变 | 计划 |
| T-R1 | R1 | 故障注入（拟议新增） | 演练 PG，模拟超时与提交回包丢失 | 受控重建，认领暂停，超限非零退出 | 计划 |
| T-R2 | R2 | 断点注入与重放（拟议新增） | 演练库，两入口断点，重复乱序事件 | 幂等消费，水位单调，影子对比差异零，权威已撤而水位未到期间交付被暂缓 | 计划 |
| T-D3 | D3 | 分支注入 | 合成状态 | 陈旧标记出现与清除，busy 与切换提示出现 | 计划 |
| T-O1 | O1 | 门面 diff 与门禁 | 现有库 | 导出集合不变，check-development-standard 退出码 0 | 计划 |
| T-O2 | O2 | 全程合成链路 | 合成事件 | 六段计数正确，重放不增，缺 sink 告警并补投 | 计划 |
| T-O3 | O3 | 门禁清单核对 | CI 与本地 | 五脚本显式列出，ent-08 无 PG 时输出跳过原因码 | 计划 |
| T-O4 | O4 | 合同测试（拟议新增） | 组合入参 | 两插件判定与拆分前一致 | 计划 |

说明 上表全部为计划验收，本文不含任何已通过声明，执行结果以批次回报为准。
