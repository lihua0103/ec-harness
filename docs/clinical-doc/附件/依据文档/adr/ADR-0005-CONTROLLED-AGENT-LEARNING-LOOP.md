# ADR-0005：受控智能体学习闭环（L01-C 实施决策）

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../../01-系统架构设计.md)）。

日期：2026-12-01 · 状态：**设计决策（用户裁定"学习闭环按智能体学习决定"后由平台设计定稿）**；实施分批进行，各批以本文 §6 的验收事实为准。依据：[L01-A/B/C 任务定义](../DSH-AUDIT-REMEDIATION-DEVELOPMENT-PLAN-2026-11-27.md)、[企业智能体持续学习平台开发设计](../DSH-AGENT-LEARNING-DEVELOPMENT.md)、[ADR-0004](ADR-0004-KNOWLEDGE-LEARNING-DATA-PLANE.md)、[知识库架构](../ENTERPRISE-KNOWLEDGE-ARCHITECTURE.md)、[知识智能体合同](../KNOWLEDGE-AGENT-CONTRACT.md)。
修订：2026-12-08（[ADR-0006](ADR-0006-LEARNING-LOOP-AMENDMENT.md)）：D2 增加成功轮个案与预算上限；D5 增加已安装套件候选的自动激活触发，只到 TOOL_REGRESSION_ONLY。其余条款不变。

## 1. 背景

L01-A 为堵住"运行事实经经验队列回灌知识库"的漏洞，把知识写入收口为精确允许列表，并退役了 outbox 捕获、个案开案、投影、草稿与文档摄入（`packages/platform-control/src/service.ts:5118-5129`；`packages/platform-knowledge/src/service.ts:342, 1606`；`learning-cases.ts:42`；`personal.ts:109, 143`）。结果是：固定绑定、发布/验证账本、检索可用，但**平台不再能从运行中学到任何新方法**——唯一活写入只能通过 20 条预评审摘要，新抽象永远无法进入。这与平台目标"甲在项目 A 的纠错，经验证后能帮乙在项目 B 少犯同类错"相悖。

本决策不回退 L01-A 的边界，只把"能进什么"从"预评审摘要的精确匹配"改为"受限形状 + 独立卫生检查"，并把提炼工作交给插件知识智能体。

## 2. 决策

### D1 学习对象是方法抽象，不是数据

知识库只接受 `SafeAbstraction`：适用条件、方法、验证策略、局限、独立合成用例、版本（`platform-knowledge/src/safety.ts:3-20`）。原始数据行、真实案例片段、对话、截图、工具输出、项目成果及可识别组合一律不得进入任何经验侧持久化介质（L01-A #3）。任务路径与经验路径分离不变。

### D2 运行结局先成"学习个案"，个案只是运行台账的延伸

控制面在 Run 终态为 `failed` / `unknown`、QC 复核作出决定、或操作者记录 `CORRECTED` 反馈时，写一条学习个案：`runId`、`pluginId`、`projectId`、`inputDigest`、`artifactDigest`、结局种类、本次 Run 使用的知识引用、投影版本——**只有标识与摘要，没有正文、路径或工具输出**。个案经持久 outbox 投递（幂等键 `(eventId, contributor, projectionVersion)`，有限重试 + 死信 + 人工重放，沿用 ADR-0004 D6 的机制），落到知识服务的 `learning_cases`（已有表），结局 `PENDING_ANALYSIS`。个案永远不是知识：不进修订表、不进索引、不进快照。

这满足 L01-A #4–#6：入持久化队列前已经是安全形状；拦截记录只留状态与原因码。L01 原则"运行事实留在运行存储"得到保留——进入知识服务的只是个案台账，不是运行事实本身。

### D3 提炼由插件知识智能体完成，执行 agent 不能自提自批

个案 → 候选的提炼是一个**由操作者触发（或按批准计划）的智能体任务**，不是运行结束时的自动副作用，也不是产生该运行的 agent 自己做：

1. 知识智能体按插件读取 `PENDING_ANALYSIS` 个案（`platform_knowledge_projections` 已有）。
2. 在项目授权内查看该 Run 的产物与事件（走控制面既有授权读取；不复制正文）。
3. 得出"可复用的抽象"或"不可复用 / 无结论"（后两者是有效结局，`NO_REUSABLE_CONCLUSION` / `PENDING`）。
4. 可复用时提交 `SafeAbstraction` 候选（`captureSafeAbstract`），并指明来源个案。

候选只能到 `CANDIDATE`。激活另有两道门（D5）。

### D4 入库检查：种子走精确目录，学习候选走独立卫生检查

| 路径 | 检查器 | 通过条件 | 止于 |
|---|---|---|---|
| 随包种子（`importSeeds`） | `clinicalKnowledgeSafetyChecker`（部署批准目录，精确匹配摘要与主题） | 评审登记过的内容 | CANDIDATE |
| 学习候选（`captureSafeAbstract`） | `clinicalKnowledgeHygieneChecker`（平台提供、不记录原文、不可用即拒） | 受限形状 + 敏感内容负例全部未命中 | CANDIDATE |

卫生检查器把 dm-dvp 的 `knowledge-hygiene.ts` 上移为 `platform-knowledge` 的通用实现：本机路径、UNC、邮箱、手机号、证件号、项目代号（plugin scope）、可识别组合的负例集；输出只有类别计数与允许/拒绝。L01-A 的"一次脱敏检测通过不能证明绝不泄露"由以下组合回应：受限写入结构（SafeAbstraction）、独立检查（卫生检查器与调用方分离）、访问隔离（候选不进默认检索与快照）、负例测试（每个类别至少一条合成负例进 verify）。

### D5 激活仍只有两条路，模型面不能自激活

1. 随插件发布的验证套件：候选摘要与套件预先安装的覆盖绑定逐字一致 + claims 全覆盖 + 正/反/边界用例通过 + 回执核验（`validation.ts`）。
2. 操作者侧证据验收 `scripts/knowledge-accept.mjs`（知识智能体合同 §4）。

发布仍经不可变清单与指针 CAS（`release.ts`）；消费仍只经 Run 固定绑定。`CANDIDATE` 不进入默认检索（`service.ts:511` 默认 `states:['ACTIVE']`）与快照。

### D6 反馈账本是个案的另一个来源

L01-B 的 `CORRECTED`（操作者记录、封闭原因码）与 D2 的运行结局共同构成个案来源；`RETRIEVED` / `USED` 仍只是自我陈述，`VALIDATED` 只由回执产生。账本只收枚举与标识。

### D7 试点范围与评估

按 L01-C：先做"格式验证、布局检查、工具参数纠错"这类不含真实项目内容的通用方法；真实临床案例记忆不在本决策内。评估指标沿用 L01-C（同类失败复发率、独立验收通过率、错误/过期知识采用率、人工纠正率、启用后回归、敏感信息拦截结果），阈值按 Q13 另行冻结，未冻结前不宣称收益。

### D8 停用与回滚

沿用学习运行时开关（`knowledge_runtime_flags`）与发布撤回/回滚；停用学习不阻断普通任务路径。

## 3. 与现状的差异（实施清单）

| 批 | 改动 | 落点 |
|---|---|---|
| L-A | 解禁 outbox 投递与个案开案，事件体限定为 D2 的标识集合；`captureFromProjection` 只接受无 `draft` 的个案结局 | `packages/platform-control/src/service.ts`（`captureKnowledge`、outbox 泵与重放）、`packages/platform-knowledge/src/service.ts:326-408`、`learning-cases.ts:37-76` |
| L-B | 新增 `clinicalKnowledgeHygieneChecker` 与通用卫生实现；`captureSafeAbstract` 改用卫生检查器并要求来源个案；`importSeeds` 维持精确目录 | `packages/platform-knowledge/src/safety.ts`、新 `hygiene.ts`、`service.ts:123-154`、`cordis.ts` |
| L-C | 知识智能体的提炼任务：只读工具列出待分析个案与学习候选；按插件的提炼指引；工作台显示个案 / 候选 / 验证状态 | `platform-knowledge/src/cordis.ts`、`platform-workbench`、插件 skill 文本 |
| L-D | 修复 `dm_dvp_knowledge_validate` 无 principal 调用与 `dm_dvp_methods` 接受调用方快照：验证工具改为**只跑已安装套件用例的技术自检**（不调用 `validate`、不激活、不写回执，返回 `activation:'NOT_ATTEMPTED'`）；检索工具改为 `runId` 必填、经 `searchPinnedForRun` 由服务端解析固定集合 | `plugins/dm-dvp/src/index.ts`（`dm_dvp_methods`、`dm_dvp_knowledge_validate`）及测试 |
| L-E | 文档同步：知识库架构 §3.3/§10、ADR-0004 D6、知识智能体合同 §4 | `docs/` |

草稿与文档摄入（`personal.ts:109,143`、`service.ts:1606`）不在本决策内解禁。

## 4. 被否决的方案

- **回到 L01 之前的自动投影**：运行事件连同草稿正文直接写候选，模型可提供正文——违反 L01-A #3/#4。
- **把精确目录扩成"预批准新摘要"**：新方法必须先有摘要才能评审，学习永远滞后一个发布周期；且把评审变成对模型输出的逐条背书。
- **执行 agent 在运行结束时顺手沉淀**：自提自批，无法区分"发生了"与"学到了"（L01-B #4）。
- **向量库自动聚类个案**：索引不得越权，也不是第二个真源；Q13 阈值未冻结。

## 5. 后果

- 平台重新具备从运行结局学习的能力，但任何新方法仍需独立验证或操作者验收才能影响 Run。
- 控制面重新持有 outbox 泵与死信重放入口；运维面需能观察个案积压（`platform_control_status` 已有计数口径）。
- 知识服务多一个必须装配的检查器（卫生）；缺失时学习候选写入失败关闭，种子导入不受影响。
- 本文不改变发布、运行、身份合同；不授权真实临床内容进入知识库；不宣称学习收益。

## 6. 验收事实（每批交付时附实际输出）

| 批 | 必须成立 |
|---|---|
| L-A | 合成 Run 以 failed 终态后，`learning_cases` 出现一条 `PENDING_ANALYSIS`，字段只含标识与摘要；重复投递返回原结局；正文、路径、工具输出在经验侧任何表与索引中不存在（负例用合成标记全库检索为零）；业务 Run 状态不因投递失败改变 |
| L-B | 六类敏感内容各一条合成负例被拒且拦截记录不含原文；干净抽象进入 `CANDIDATE` 并带来源个案；卫生检查器缺失时候选写入 `KNOWLEDGE_SAFETY_UNAVAILABLE`；种子导入行为与之前逐字节一致 |
| L-C | 操作者触发复盘任务后，候选只能经 `captureSafeAbstract` 产生；任何模型侧工具都不能产生 `ACTIVE`；工作台能区分个案 / 候选 / 已验证 |
| L-D | `dm_dvp_knowledge_validate` 不再调用 `validate`：自检前后记录状态与 ACTIVE 计数不变，返回 `activation:'NOT_ATTEMPTED'`；`dm_dvp_methods` 必填 `runId`，不存在的 Run 返回结构化 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`，参数中不再有 `snapshotJson` |
| 全部 | `node scripts/check-development-standard.mjs` PASSED；`node scripts/verify-all.cjs` 按项目 Node 版本全绿；合成验证与业务验收分开记录 |
