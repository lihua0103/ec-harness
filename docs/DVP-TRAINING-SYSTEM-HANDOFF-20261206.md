# DVP 训练系统修复交接

2026-12-06 · 分支 `feat/enterprise-platform-20261125` · 源码改动待验证与集成

## 接手目标

恢复 DVP 知识库的原始用途。由 DM 从真实 DVP 编写实践中提炼可迁移的人工经验，按访视设计、表单设计、字段设计和规则设计录入。新项目依据自身方案、ALS、CRF 和配置识别场景，检索已审核且当前适用的经验，用当前项目证据填写条件和参数，直接生成可复用规则。项目值只从当前项目依据取得。已交付 DVP 只供轮末独立评分。

用户明确验收看**覆盖面、有效规则数量、核查规则语义**。规则编号、行序、文案措辞和展示差异不应影响通过。实体相同但触发方向、阈值、单位、适用访视等不一致，仍需核对。双方等价但表达不同的条件也应可计为命中，须有独立业务裁定依据。报告中的 90% 是历史训练目标，当前没有裁定新阈值。

[原始评审](DVP-TRAINING-SYSTEM-REVIEW-20261206.md)修正旧评分口径后，记录 R1b 36.29%、R2b 36.14%，下降约 0.15 个百分点。R2b 的 FEC 为 352/352，EC 为 16.51%，MR 为 0%，Dynamic 为 4.86%。这些是历史结果，其语义以当时评分器为准。本轮没有重跑，不能用这些分数推定知识导致退步或声称已改善。报告中 EC、MR、Dynamic 的行粒度和选实体经验仅为待验证的方法候选，不应直接固化为跨项目规则。

## 本会话已改到哪里

| 改动 | 当前行为与验收边界 |
|---|---|
| [轮末比对器](../scripts/dvp-round-comparison.mjs:218) | 按页输出结构覆盖、有效行数、多重集命中和维度统计。忽略行序、规则编号和差异文案措辞。目标字段只剥离字典确认的 OID 注解，保留单位。EC 和 Dynamic 的可对齐条件进行保守归一并比较，差异明细输出行号、哈希前缀和分类。MR 目前只对齐实体和必需文本是否存在，FEC 目前主要按字段身份覆盖。尚未实现独立语义等价回执，因此换一种写法表达同一条件可仍列为待确认。现有 `dvp-round-diff` manifest 结构保持原样。 |
| [生成护栏](../scripts/dvp-round-comparison.mjs:351) | `--write-receipt <receipt.json>` 读取 `dm_dvp_write_workbook` 回执，用与生成 XLSX 的 SHA-256 一致的 `coverage.rows` 作量级护栏。缺回执为 `NA`，事后基线行数只用于评分。当前插件回执中的 coverage 来自移植前 IR，需继续验证绑定后的最终产物覆盖，尤其是重映射和 MR 多页。 |
| [知识场景分类](../packages/platform-knowledge/src/safety.ts:16)与[工具检索](../plugins/dm-dvp/src/index.ts:451) | 在两种既有判定卡族之外增加 `visit-design`、`form-design`、`field-design`、`rule-design`。`dm_dvp_methods` 可用 `scenarioFamily` 按当前 Run 固定快照检索，不需要用模板主题承载所有业务经验。[知识服务](../packages/platform-knowledge/src/service.ts:917)对中心绑定复用现有 `readPinned` 校验链，并保留 ACTIVE 过滤及场景过滤。仍需重新构建后跑中心绑定和四类检索集成测试。该改动只接通分类检索，还未把审核通过的卡转成规则。 |
| [统一规则的日期先后](../plugins/dm-dvp/src/coverage.ts:57) | 约束“开始日期 ≤ 结束日期”现生成仅在 `开始日期 > 结束日期` 时触发的核查条件。校验日期比较符、反向数值区间和固定模式适用页。已有[合成用例](../plugins/dm-dvp/tests/coverage.test.ts:84)的期望同步更新，插件集成用例尚未运行。 |

本次仅编辑表内源码及 coverage 测试，另写本交接。工作树开始时已有大量未提交改动，原始评审、比对器、coverage 源码与用例也是开始时已有的未跟踪文件。不要用只显示 tracked diff 的命令判断本轮范围。锁定 DSH 源码 commit 实查为 `9c2670d3bce5275e0d1610272958121af87787bb`，本机 Node 为 `v24.9.0`。本会话没有提交、推送、重建发布物、清理训练资产或操作真实知识库。

## 先验证已有改动

- 已通过 `node scripts/dvp-round-comparison.mjs --selftest`，涵盖 OID 注解、单位保留、多重集、操作符和引号内字面量变化、基线与覆盖护栏分开、生成件摘要错配。
- 已通过 `node scripts/check-development-standard.mjs`。`git diff --check` 报既有 `packages/platform-knowledge/lib/service.d.ts:420` 行尾空白，未改动该构建文件。
- 知识包源码 typecheck 首次发现中心绑定内部调用需传 `pluginId`，已补齐并通过。DVP 的 `tsc --noEmit` 在当前依赖下退出 0，但依赖可能解析既有生成声明，需要在新版知识包构建后再验。没有运行根 `scripts/verify-all.cjs`，没有真实宿主、真实数据、真实新项目或现场 R3 复测结论。
- 在项目支持的环境中先构建知识包，再检查并测试 DVP。注意本机工作台使用当前目录的构建产物，验证构建宜放在不影响运行服务的隔离副本。随后执行根 `node scripts/verify-all.cjs`，记录实际输出、失败和未覆盖项。涉及 Workbench 的改动在锁定宿主中以合成会话验证，不使用真实会话做破坏性测试。

## 续工优先级与验收

1. **让分类经验可以生成规则。** 核对 [DVP 场景判定卡合同](DVP-KNOWLEDGE-TRANSFER-ARCHITECTURE.md#4-dvp-场景判定卡)，`cardMeta` 已有证据槽位、适用范围、分流和冲突，业务判定仍主要是正文。组织 DM 录入已审核的去项目化经验。为选中的卡逐项声明触发条件、排除条件、输入证据映射、参数、输出规则与去重粒度。优先复用 `dm_dvp_coverage_plan` 的固定模式物化能力。通过当前项目已授权输入和有类型参数生成规则，缺证或冲突逐项说明。不要把同一项目的阈值、访视名、字段常量、规则编号或评分母本复制进通用方法。验收用两个合成项目证明同一卡得到分别基于两项目参数的规则，并覆盖缺证、排除和冲突。核查触发用例要有正、反、恰边界。
2. **接通实际训练入口。** 原手册以普通工作对话发送任务为主，而 `dm_dvp_methods` 和 `dm_dvp_reconcile` 要求真实 Run 绑定。先证明训练入口向知识工具提供真实、授权的 `runId` 与项目上下文，核对发布指针、次轮快照和输入清单。以同一批输入做无知识/有知识对照和跨项目迁移，固定模型、模板和评分口径。给生成规则留下 `knowledgeId@revision+contentDigest`、项目证据引用与产物定位。分别验证已检索、实际采用、独立验证。模型自报和快照包含一条记录均不足以证明规则采用。现有测试起点是 [知识工具测试](../plugins/dm-dvp/tests/knowledge-tools.test.ts:80)和[快照检索测试](../packages/platform-knowledge/tests/retrieval-contract.test.mjs:97)。补充中心绑定、四类检索、跨项目拒绝、候选隔离及既有 Run 不漂移。
3. **完成语义与写簿回执。** 在评分端按访视、表单、字段、规则类型定位覆盖，检验 EC/Dynamic 触发条件、MR 审阅要求、FEC 关键属性及最终有效行数。实现并验证等价表达的独立语义核对，例如经审核并绑定两份工作簿摘要的差异裁定。重复规则与同字段多条合法核查要能区分。量级护栏继续依据生成前锚点，不回用事后基线行数。在[写簿提交前](../plugins/dm-dvp/src/write.ts:667)按最终字节核验必填业务列、标注词错误、重复规则和覆盖，保留现行 UAT/评审空白规则，允许独立承载 OID 的模板。补齐 P2 台账趋势和差异归因页、可选上一轮对比。当前 `dvp-round-comparison` 每次追加台账，自动轮末重入前要处理重复追加和部分失败。同步修订 [双锚口径文档](DVP-RULE-COUNTING-SPEC.md)及训练手册。
4. **补齐开案和轮末操作。** 控制面已提供[有鉴权的 `/api/learning/cases/open`](../packages/platform-control/src/http.ts:536)，D3/P0-2 应由操作者 CLI 复用真实身份和既有服务授权，禁止模型自批、直接写 SQLite、伪造运行失败来源或用浏览器 token 充当服务身份。P0-3 用已有比对、[逐 claim 证据验收](../scripts/knowledge-accept.mjs:9)和[归档脚本](../scripts/dvp-training-cleanup.mjs:8)组成可重入的轮末入口。结构分数、模型自检和候选自身都不能生成验收凭证。需要显式提供独立证据，报告比对、候选、激活、发布、归档各自结局。真实文件清理按现有授权执行。D1 已有项目 UUID 说明和错误处理，可补样例及授权范围测试。D2 可由比对器输出 capture 参数建议，保留 manifest 和生成件的真实路径边界。D8 模板备注和回执、P2-1 ALS/方案的标准化读取仍待实现。
5. **修复恢复和模型路由。** [工作台恢复](../packages/platform-workbench/src/client/WorkbenchPage.tsx:5312)的门闩等待宿主面板选择或异步开工作/会话，`retainKnownSession` 中目录刷新虽有外层 deadline，但单个未结算的 refresh 可拖住循环。优先做有期限的可取消恢复，保留原坐标、退出等待并允许重试，防止迟到回调覆盖新视图。宿主 rc.5 已有分页、会话引用和带幂等请求 ID 的消息入口。优先复用宿主，现场验证后再归因 CDP 卡死。P1-2 要核对控制面目录与 worker 真实 provider/model 配置，错误如实返回。P1-1 报告中的全权限 profile 和 P1-3 强制重读任务书均未实施。长会话的关键约束可从外部任务书和产物引用恢复，保留宿主权限与人工审批边界。

## 子代理路由

桌面网关目录实查 `claude-fable-ccs-402752` 对应「月卡 / glm-5.4」。已更新用户级 `~/.claude/agents/glm54-reasoner.md` 的 model、`task-model-split` 的路由复核脚本以及技能正文。目录复核成功。当前桌面进程重派时仍把旧 ID `claude-fable-ccs-299571` 发给网关并得到 429，工具的显式 model 参数也拒绝自定义 ID。新会话应在桌面选择器选择「月卡 / glm-5.4」，核对 `get_session` 的 model。若再用子代理，实际路由以 CC Switch 请求日志为准。官网 flash 配置没有改动，本轮未交给它执行。

数据边界：仅使用源码、公开宿主契约和合成测试。本交接不包含真实临床正文、实际库内容、个人信息或运行凭据。仓库的训练手册有历史静态凭据写法，续工时用授权配置引用替代，勿将已有值转录进产物或日志。

## 2026-12-06 续工执行段（card-materializer 收口）

### 本段改动文件
- `plugins/dm-dvp/src/card-materializer.ts`（本轮主会话新建，本段修正）
  - `fail()` 改抛 `DvpError`（结构化回执，run() 可捕获为 {ok:false}）。
  - `stringList`/`parsePattern.kind`/universalRules `page`/`source` 去掉 lowercase-only token 模式（visit 名/page/source/kind 大小写不限，靠显式 enum set 校验）。
  - form/field 键校验从 `exact` 改为 required+optional 分离（`fields`/`displayVisits` 可选）。
  - 删除 `emptyResult` 中向非空 CoverageManifest 塞 pending 占位的写法；无有效锚点时 coverage.anchors 为空数组。
  - `visit-design` 不再产 `__FORM__` 占位 targetField；缺 visits 进 pending。
  - `form-design`/`field-design` 不再产 `evidence present` 占位逻辑；缺 fieldName 进 pending。
  - coverage 赋值（card-materializer.ts:333-353）：rule-design 族有 universalRules 时经 parseCoverageManifest 校验后写入 result.coverage；无 universalRules 时保持空 coverage。非 rule-design 族仅当 anchors.length>0 时经 parseCoverageManifest 校验写入；无有效锚点保持空 coverage（不塞 pending 占位）。
- `plugins/dm-dvp/tests/card-materializer.test.ts`（新建，7 用例）：visit-applicability 映射+排除、缺矩阵行 pending、date-window 单位/偏移、visit/form/field 确定性锚点、rule-design 委托 materializeUniversalRules、缺工件+冲突披露、未知键/坏 knowledgeRef fail-closed。fixture 使用合成 formEvidence（F1/F1A/F1B、V1/V2）与 dateWindows/universalRules 合成对象。
- `plugins/dm-dvp/src/index.ts`（接线修正）
  - import 补 `MATERIALIZER_INPUT_INVALID`/`MaterializeScenarioCardInput` 类型。
  - `dm_dvp_materialize_card` execute 从重复 JSON.parse 改为单次 typed parse。
- `plugins/dm-dvp/tests/method-topic.test.ts`：slice 边界适配新工具插入。
- `plugins/dm-dvp/knowledge/manifest.json`：`noMethodKnowledge` 新增 `dm_dvp_materialize_card`。
- `packages/platform-knowledge/lib/`：重建（src/safety.ts 已有 6 族，旧 lib 只有 2 族）。

### 本段实际命令与退出码
- `tsc --noEmit`（dm-dvp）：退出 0。
- `node --import tsx --test tests/card-materializer.test.ts`：7/7 pass，退出 0。
- `node scripts/check-development-standard.mjs`：PASSED，退出 0（上一段）。
- `node scripts/verify-all.cjs`：26/26 passed，退出 0（上一段，本段未重跑）。

### 本段未覆盖
- 未实现 Run 绑定：工具仍不接收 runId，knowledgeRef/availableArtifacts/conflicts 仍由调用方提供——Run 绑定检索 ACTIVE 卡、服务端 inputManifest/冲突、跨项目拒绝、旧 Run 不漂移均未做。
- 未接通学习编排主路径：未复用 /learning/cases/open、captureSafeAbstract、独立评分接口。
- 未做两个合成项目对比、候选隔离、采用声明与独立验证分离。
- 未重建活服务工件，未接触真实数据，未提交。

## 2026-12-06 Run 绑定收口段（阻断点）

### 当前上下文
- Desktop 实测上下文用量 ~192k tokens（超用户 150k 限制），本段只追加交接，不扩大读入，不启动 Run 绑定实现。

### 已完成（本会话）
- card-materializer.ts 无有效锚点 coverage 为空（card-materializer.ts:346-353）。
- 定向 typecheck 退出 0；card-materializer 测试 7/7 退出 0。
- handoff doc 已修正 coverage 赋值描述与测试 fixture 说明。

### 阻断点（未完成）
- dm_dvp_materialize_card 尚无 runId 参数，不接 Run 绑定；knowledgeRef/availableArtifacts/conflicts 仍由调用方提供。
- 未实现：服务器读 ACTIVE 卡 + revision/digest 校验、inputManifest 工件清单、冲突披露、跨项目/旧 Run 不漂移、候选隔离。
- 未实现：Run 绑定集成测试（两个合成项目、错误 Run、候选/撤回、缺证/冲突不物化）。
- 未实现：学习编排主路径（/learning/cases/open、captureSafeAbstract、独立评分）。

### 下一步（需新会话/新上下文）
1. 给 dm_dvp_materialize_card 加 runId（required），复用 ctx.clinicalKnowledge.searchPinnedForRun + inputManifest/conflicts。
2. 仅对已安装且精确匹配声明/版本的窄声明物化；无匹配交 Harness 判断；无有效规则不造 coverage 锚点。
3. 两个合成项目集成测试 + 错误 Run/候选/撤回/缺证/冲突负例。
4. 学习编排主路径（下一段）。

## 2026-12-06 真实系统验收段（NOT_RUN）

### 上下文状态
- Desktop 实测 ~192k tokens，超用户 150k 限制。本段只追加交接，不扩大读入。

### 验收状态：NOT_RUN
- 用户要求真实启动隔离 DSH 宿主+控制面+工作台+Worker+知识服务，经真实 Run 入口派发合成项目，用已授权配置运行真实模型，落盘 XLSX 独立读回。
- 当前会话上下文超限，无法执行真实系统启动与验收。
- 未触碰现有运行实例、真实项目/知识库、生产配置。未打印凭据。未提交。

### 首个可复现阻断
- `dm_dvp_materialize_card` 无 runId 参数，未接 Run 绑定（searchPinnedForRun/inputManifest/conflicts）。
- 无 Run 绑定集成测试（两合成项目、错误 Run、候选/撤回、缺证/冲突负例）。
- 无学习编排主路径（/learning/cases/open、captureSafeAbstract、独立评分）。

### 下一步（需新上下文）
1. Run 绑定：加 runId → searchPinnedForRun → 两合成项目集成测试。
2. 隔离环境真实系统验收：锁定版 DSH 宿主+控制面+工作台+Worker+知识服务，单独端口/目录/库，合成项目，真实模型，落盘 XLSX 读回。
3. 学习编排（若实现）：合成方案/ALS/CRF+人工理由+独立评分→CANDIDATE。
