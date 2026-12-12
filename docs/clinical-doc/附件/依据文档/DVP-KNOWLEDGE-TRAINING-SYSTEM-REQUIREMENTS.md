# DVP 知识训练系统完善需求说明书

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../01-系统架构设计.md)）。

版本：v1.0（需求基线）
日期：2026-12-03
读者：开发整改团队（平台工程 / dm-dvp 插件 / 工作台 / 评测脚本票写入者）
上位文档：`docs/DVP-KNOWLEDGE-TRANSFER-ARCHITECTURE.md`（设计）、`docs/DVP-KNOWLEDGE-TRANSFER-DEVELOPMENT.md`（工单 KT-*）、`docs/DVP-PROJECT-TRAINING-PLAN.md`（拟执行训练规则）、`docs/DVP-TRAINING-LOOP-STANDARD.md`（执行纪律）、`docs/adr/ADR-0005-CONTROLLED-AGENT-LEARNING-LOOP.md`（学习闭环决策）
配套工单体系：本文按 P0–P3 分批引用 KT 票编号；新增训练系统票以 T-xx 编号。

## 0. 目录

1. 文档定位、范围与术语（§1）
2. 现状审计结论（§2）
3. 总体用户流程与状态机（§3）
4. 功能需求 FR-001 起（§4）
5. 非功能需求 NFR（§5）
6. 数据模型与接口契约（§6）
7. UI 页面、组件与交互验收（§7）
8. 分批实施 P0–P3（§8）
9. 验收测试矩阵（§9）
10. 风险、反模式与不采用方案（§10）
11. 开发交付清单与最终报告模板（§11）
12. 声明与数据边界（§12）

---

## 1. 文档定位、范围与术语

### 1.1 文档定位

本文是给开发整改团队的**系统完善需求说明书**，目标形态：在 DSH + platform-control + platform-knowledge + dm-dvp 现有系统上，交付"UI 上启动 DVP 项目训练"的完整闭环——AI 读取方案/ALS/访视/表单/字段，检索公司 DVP 场景知识池，按当前项目证据重绑定，生成 DVP，核查人工交付 DVP，沉淀可迁移方法，清理生成物，建立全新 Run 循环，多轮验证。

本文可拆工单：每条需求带编号、涉及文件/包、验收事实与错误码。本文**不声称 100%**：阶段目标为同类已见场景 70%+（阶段门 P2），最终目标为**同类未见项目** precision/recall ≥90%（泛化门 P3）；未达标一律只报"候选/参考"。

### 1.2 范围

| 在范围内 | 不在范围内 |
|---|---|
| 训练项目/轮次/双臂的实体与状态机；训练控制器 UI；知识检索与证据重绑定合同；规则 IR 对账；写簿保真终局化；人工差异分类回流；知识池生命周期；评分与阶段门；审计/权限/幂等/重试；清理与全新 Run 循环 | 真实业务验收签署（DEV-D07/QA）；其他插件（dm-listing/dm-viz/dm-participants）的领域指标（另行立票）；上游 DSH Harness 行为（如流超时重试，按"不改上游源码"约束记为限制）；数据授权本身（IT/部署源头承担） |

### 1.3 术语表

| 术语 | 定义 |
|---|---|
| 判定卡（ScenarioCard） | dm-dvp 命名空间内一条版本化方法知识（`dm-dvp.<family>.<slug>`），主体为 SafeAbstraction 六字段，附 cardMeta 封闭元数据；卡内零项目原文/OID/专属阈值 |
| 场景族 scenarioFamily | 卡的检索主键（封闭枚举，现为 `visit-applicability` / `date-window`，随软件变更注册） |
| 证据槽位 evidenceSlots | 卡内声明的"需要项目数据填充的槽位"，含取数来源优先级 sourcePriority 与缺证行为 onMissing |
| 证据重绑定 | 同一张卡在不同项目 Run 中按本项目工件填充槽位；卡正文零改动（§4 FR-005） |
| 规则 IR | dm_dvp 规则中间表示（crossField/fieldLevel/manualReview/dynamic 等区）；拟议扩展追溯四元组（FR-006） |
| 对账四元组 | rule.id + knowledgeRefs[] + evidenceRefs[] + artifactRef（KT-3，拟议） |
| 双臂（RunArm） | 同一输入同一基线下 knowledge OFF 与 knowledge ON 两条 Run 的对照（FR-004） |
| 母本（STD） | 项目受控目录内的真实人工交付 DVP，评分标准答案；只在评分端可读（B-4/B-5） |
| 台账 | 训练台账/评分报告/判定报告，落工作区外 `.runtime/shc-ledger/Comparison/`（H-03） |
| 语义裁定 | 逐字 diff 仅初筛；不一致格由评分端按三类等价裁定（结构化值列逐字/描述文本等价/受控词表归一） |
| 六分类 | 差异复盘分类：项目特例/业务误判/工具Bug/评分Bug/模板问题/可迁移方法 |
| CANDIDATE / ACTIVE / 撤回 | 知识修订状态机（§6.2）；候选永不进 Run 快照；撤回走台账不复活 |
| retrieved / considered / used / validated | 知识采用四标签，只认事实（FR-011）；模型自报一律不算 |
| HOLDOUT / 盲测 | 项目内留出场景（内部验证列）/ 未见同类项目首次生成（泛化列）；两者不可混算 |
| 受控文件清单 | `controlledFileManifest`：按内容 sha256 声明 Run 可读面（KT-0h 已实现）；清单缺失 → `BOUNDARY_NOT_ENFORCED` |

### 1.4 标注约定

- **【现状】**：2026-12-03 checkout 的源码/文档事实；行号基于该 checkout，实施前应重核（大文件行号会漂移）。
- **【拟议】**：本文新提出的实体/接口/流程，未实现、未验证；实现前不得报告为"已支持"。
- **【执行规则】**：对训练运行有约束力的操作规则（转训练配置与任务书，不进代码）。
- 本会话只读源码、docs 与 `.runtime/shc-ledger/Comparison/` 脱敏汇总/报告；未运行任何测试或宿主（§12）。

### 1.5 目标态一句话

一条权威知识链上：UI 建训练项目 → 冻结基线 → 双臂对照生成 → 终局对账评分 → 六分类复盘 → 可迁移方法经两道门变 ACTIVE 并发布 → 新 Run 绑定新版快照留出验证 → 清理生成物、保留台账与知识 → 全新项目循环，直到未见同类项目双指标 ≥90%。

---

## 2. 现状审计结论

以下 7 条为需求输入的审计结论，已逐条对照 2026-12-03 checkout 源码核实。**其中 4 条在当前工作树已有修复（KT-0a/0b/0c/0d），残留缺口单列**；每条标注验证状态：源码静态 / 合成复现（有测试）/ 运行未验证。

| # | 结论 | 现状判定 | 残留缺口 |
|---|---|---|---|
| AF-1 | Run 固定知识快照 / ACTIVE-only | 源码静态确认，**设计事实非缺陷** | 训练轮 R5 需激活+发布流程才能让新知识进新 Run（P1 依赖） |
| AF-2 | dm_dvp_methods 固定主题标签与候选承诺不一致 | **候选承诺已修**（KT-0d）；**元数据错配仍在** | 学习候选沉淀后无可检索元数据（P0-P5） |
| AF-3 | captureSafeAbstract 未接学习停用开关 | **权威侧已接**（KT-0a）；**控制面包装层残留** | LEARNING_DISABLED 被折成 RETRY（P0-P1） |
| AF-4 | knowledge usage outbox 缺 claim 过期回收 | **已修**（KT-0b） | 动态验证未做 |
| AF-5 | 远程 knowledgeServiceUrl 缺同步 binder | 源码静态确认**仍在** | KT-0e 合成段已过、实际宿主段未做（P0-P0） |
| AF-6 | write.ts 移植前算 columnFidelity | **部分修复**（KT-0c）；**保真仍非终局** | 保真按生成页算、语义列映射丢列时不重算（P0-P2） |
| AF-7 | template-xlsx 移植失败保留母本旧规则 | **部分修复**（D6 剔除）；**三处残留** | 映射清单外母本页 / clearSheetData 静默 / issues 统计口径（P0-P3） |

### AF-1 Run 固定知识快照 / ACTIVE-only【现状，设计事实】

- 快照生成 `readSnapshot`（`packages/platform-knowledge/src/snapshot-readonly.ts:121`）与发布指针共用实现；发布指针存在时取清单条目并剔除撤回/非 ACTIVE/不可见/篡改条目（`snapshot-readonly.ts:89`），并入 project 域 ACTIVE 条目（`snapshot-readonly.ts:95-116`）；无指针时按活库 ACTIVE 语义（`snapshot-readonly.ts:166`）。
- Run 创建时绑定实际修订集合（`packages/platform-control/src/bootstrap.ts:38,50-55`）；同一旧 Run 不漂移。
- 验证状态：源码静态；合成测试覆盖（snapshot-readonly.test.mjs 与 service.snapshot 逐字节比对）；真实宿主运行未验证。
- 训练含义【执行规则】：R4 候选止于 CANDIDATE，R5 前必须经操作者通道激活并发布指针 CAS，新 Run 才绑定新版。

### AF-2 固定主题标签与候选承诺不一致【候选承诺已修，元数据错配仍在】

- 已修（KT-0d）：`dm_dvp_methods` 请求 `states:['ACTIVE']`（`plugins/dm-dvp/src/index.ts:325-331`），描述明示"CANDIDATE 不进入 Run 检索"（`index.ts:299`）。
- 残留（错配）：①主题面封闭 5 主题（`plugins/dm-dvp/src/knowledge-seeds.ts:14` `METHOD_TOPICS`）；②学习候选经 `captureSafeAbstract` 落库时 topics 硬编码为空（`packages/platform-knowledge/src/service.ts:199` `safeDraft(context, knowledgeId, a, [], parsed.cardMeta)`）；③dm-dvp 捕获工具不接受 topics/cardMeta 入参（`plugins/dm-dvp/src/index.ts:37-41` SAFE_CAPTURE_KEYS、`index.ts:393-427` 参数表）。
- 后果：经学习循环沉淀的候选（R2 差异经验等）激活后主题命中恒 0、`isCard:false` 恒真，`dm_dvp_methods` 场景/主题排序永远排最后——"沉淀可迁移方法"的承诺与检索现实不一致。
- 验证状态：源码静态；错配无合成复现测试；运行未验证。

### AF-3 captureSafeAbstract 与学习停用开关【权威侧已接，控制面残留】

- 已修（KT-0a）：权威服务 `captureSafeAbstract` 开头调 `ensureLearningEnabled`（`packages/platform-knowledge/src/service.ts:151-153`；开关定义 `service.ts:1447` 起，租户键优先、回落全局 `service.ts:1507,1511`）；合成测试 `packages/platform-knowledge/tests/capture-disable-switch.test.mjs:52,64`。
- 残留：控制面包装层 `captureSafeAbstract`（`packages/platform-control/src/service.ts:1061-1073`）catch-all 把权威侧抛出的 `LEARNING_DISABLED` 一律折成 `{status:'RETRY', code:'KNOWLEDGE_CAPTURE_RETRY'}`（`service.ts:1069-1072`）——停用信号变无限重试指令，不是诚实的 NO_OUTPUT 停用回执。
- 验证状态：权威侧合成复现有测试；控制面折 RETRY 无专门测试；运行未验证。

### AF-4 knowledge usage outbox 缺 claim 过期回收【已修】

- 已修（KT-0b）：`knowledgeUsageReclaimStale`（`packages/platform-control/src/store.ts:2493-2503`）在 `knowledgeUsageClaim` 内先执行（`store.ts:2508`）；泵 `replayKnowledgeUsage`（`packages/platform-control/src/service.ts:2704-2747`）由调度器周期调用（`packages/platform-control/src/scheduler.ts:72-77`）。
- 验证状态：源码静态；合成测试在 platform-control 测试套件；崩溃时序的动态验证未做。

### AF-5 远程 knowledgeServiceUrl 缺同步 binder【仍在，KT-0e 宿主段未做】

- 源码静态：配置远程 URL 时只装异步 `HttpKnowledgeAccess` + `service` 绑定政策（`packages/platform-control/src/bootstrap.ts:176-191`）；`attachInProcessKnowledgeBinder` 显式拒绝远程场景（`bootstrap.ts:129-144`，`remoteServiceConfigured=true` 时不装配 `:139`）；同进程路径只在无远程 URL 时装配（`packages/platform-control/src/cordis.ts:74-80`）。
- 后果：分进程/远程部署下 Run 创建必然 `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE`（失败关闭语义正确，但该模式功能不可用）；部署实测（问题清单 A1）当前 `deployment.json` 未配 `knowledgeServiceUrl`，知识服务全 503。
- 验证状态：合成段已完成（`packages/platform-control/tests/run-knowledge-binding.test.ts:249` 起 3 例）；**实际宿主段未做**（开发手册 KT-0e 落地状态）；运行未验证。

### AF-6 write.ts 移植前算 columnFidelity，最终 XLSX 访视列可静默空【部分修复】

- 源码静态：保真在 `buildSheets` 生成页上计算（`plugins/dm-dvp/src/write.ts:279`，调用点 `write.ts:432`）；移植后仅按**页名**过滤未落位页（`write.ts:463`），**不对最终落盘 buffer 逐列重算**。母本移植列映射按表头语义自动对齐（`plugins/dm-dvp/src/template-xlsx.ts:333-348`），语义不匹配时生成列不落位，回执记录 `unmappedGeneratedColumns`/`unfilledTemplateColumns`（`template-xlsx.ts:400-402`）——但这两个字段**未并入 columnFidelity/`FILL_COLUMN_*` 通知**。
- 后果：母本移植模式下，若访视列语义映射失败，最终 XLSX 该列整列空，而保真报告（按生成页算）仍报 FILLED——门禁失真。
- 历史实证（合成/半实物）：EC「Visit(s) Applied To」整列 197 行静默空（问题清单 A3）；columnFidelity 门已加（`write.ts:288-337`）但按生成页计算。KT-0c 已实现回执=最终文件页行数（`write.ts:479-486` `WRITE_RECEIPT_MISMATCH`）与失败页旧行剔除，列级终局化未做。
- 验证状态：源码静态；合成测试覆盖现状行为（`tests/column-fidelity.test.ts`）；"移植丢列 + 保真仍绿"的组合失真无合成复现；运行未验证。

### AF-7 template-xlsx 移植失败保留母本旧规则【部分修复，三处残留】

- 已修（D6）：映射失败页旧数据行剔除（`template-xlsx.ts:411-429`；`dataRowsCleared` 进回执与 `TEMPLATE_DATA_ROWS_CLEARED` 通知，`write.ts:459-470`）。
- 残留：①**映射清单外的母本数据页**不清理也不报告——D6 循环只遍历 receipts（`template-xlsx.ts:413`），母本自带的映射外数据页原样保留，write 侧未映射报告只看生成侧页名（`write.ts:456-473`）；②`clearSheetData` 定位不到 sheetData 时返回 null、行保留且无任何通知（`template-xlsx.ts:177-192`，调用点 `:424-428`）；③`issues` 统计按生成输入规则计数（`write.ts:339-353,502`），与最终文件实际内容脱节（移植失败页已清空但 issues 仍计该页规则数）。
- 历史实证：KT-0g R5 独立复算中 Field Edit Checks 页 D6 结论"无法判定"（文件整行=母本行，两种实现均可解释）。
- 验证状态：源码静态；D6 主路径有合成测试；三处残留无合成复现；运行未验证。

---

## 3. 总体用户流程与状态机

### 3.1 端到端流程（目标态）

| 步 | 动作 | 执行者 | 依赖能力 |
|---|---|---|---|
| 1 | UI 创建训练项目：登记项目代号、受控目录、输入工件（方案/ALS/访视激活配置/CRF）、母本摘要（仅评分端）、预算 | 操作者+训练控制器 | FR-001/002 |
| 2 | R0 基线轮：冻结 C-1..C-9 基线（checkout/包 digest/模型/任务书/知识快照/评分器/母本/输入/预算），dump 母本结构，编场景矩阵（USE/HOLDOUT） | 控制器+评分端 | FR-001 |
| 3 | R1 结构轮：按受控模板骨架生成结构层并机械验收 | 桥接模型 Run | FR-007 |
| 4 | R2 判定轮：USE 场景分链生成规则 → 写簿 → 回执与统计 diff；先过程审计后 diff | 桥接模型 Run+评分端 | FR-006/007/008 |
| 5 | R3 复盘轮：差异六分类 100% 覆盖；工具/评分/模板问题转工单；可迁移方法送 R4 | 知识智能体+操作者 | FR-009 |
| 6 | R4 候选轮：可迁移方法合并/变体 → `captureSafeAbstract` 止于 CANDIDATE；操作者通道独立验收激活、发布指针 CAS | 知识智能体+操作者 | FR-010 |
| 7 | R5 留出轮：新 Run 绑定新版快照；HOLDOUT 场景双臂对照（OFF/ON）；落 retrieved→used→validated 闭环；USE 同期回归不回退 | 桥接模型 Run+评分端 | FR-004/011/012 |
| 8 | 清理：当轮生成物归档出工作区；台账与知识保留；全新 Run 循环（下一项目或下一轮基线另起列） | 控制器 | FR-013 |
| 9 | 评分出数：分层 precision/recall；70% 阶段门 / 90% 泛化门判定（未过只报候选/参考） | 评分端 | FR-012 |

### 3.2 状态机【拟议】

TrainingProject：`DRAFT → REGISTERED → BASELINE_FROZEN → ACTIVE → (SUSPENDED ⇄ ACTIVE) → CLOSED | ABORTED`
TrainingRound（R0–R5 各一）：`PENDING → READY(前置闸全过) → RUNNING → REVIEW → ACCEPTED | INVALID(判无效，台账记作废列) | ABORTED`
RunArm（每轮 0..2 条）：`PLANNED → BOUND(绑定快照 digest 冻结) → DISPATCHED → TERMINATED → SCORED`

约束：

- 轮次前置闸：R1 需 R0 ACCEPTED；R2 需 R1 结构验收 PASS；R3 需 R2 过程审计已出；R4 需 R3 分类 100% 且部署知识门（H-09）满足；R5 需候选已激活发布、H-06/H-07 满足。
- 基线冻结：任一基线项变化 → 全轮停止、重算基线、已产轮次另起新列不混算。
- Run 现状状态机不变（QUEUED → RUNNING → SUCCEEDED/FAILED/CANCELLED/UNKNOWN，`packages/platform-control/src/runs.ts`）；RunArm 是训练层的编排实体，不改动 Run 合同。

### 3.3 失败 / 暂停 / 回滚

| 层 | 行为 |
|---|---|
| 链级 | 行数对账幂等 → 断点续跑；静默原样重试一次；PASS_CAP=3 后停转复盘 |
| Run 级 | 取消带 `{expectedRevision}`；重试 = 新 Run（`platform_run_retry`），不复用旧 Run/会话/输出 |
| 轮级 | 整轮作废：产物按轮归档不删除，台账追加"作废"标记；INVALID 轮不进收敛曲线 |
| 知识级 | 发布指针 CAS 回切上一版本；撤回走台账、回滚不复活撤回条目；学习开关 `knowledge_runtime_flags` 停用候选写入 |
| 项目级 | SUSPENDED 冻结派发与轮次推进；ABORTED 保留台账与知识，仅清理工作区生成物 |

### 3.4 硬门编号对照（训练计划 H-01..H-13 ↔ 本文）

§3.2 前置闸与 §9.2 引用的 `H-xx` 编号出自 `docs/DVP-PROJECT-TRAINING-PLAN.md` 硬门清单（拟执行训练规则，**未实施**；完整定义与适用轮次以训练计划为准，冲突时以训练计划为准并回改本文）。开发承接映射：

| 训练计划硬门 | 教训摘要 | 本文承接 |
|---|---|---|
| H-01 | 结构只从受控模板移植，禁止自造骨架（R1 教训） | FR-007 / §9.1 合成工作簿层 |
| H-02 | 收敛判定用语义口径，逐字只作初筛（R3 教训） | FR-012 |
| H-03 | 台账/diff/评分报告一律写工作区外目录（R3 报告污染教训） | HG-5 / FR-013 |
| H-04 | 生成 Run 受控清单不含母本，越界轮只标候选/参考（R4 抄袭轮判无效教训） | HG-1 / FR-002 |
| H-05 | 先过程审计后 diff：宣布收敛/0% 差异前必查读取帧（R4 差点误报教训） | HG-1 |
| H-06 | 知识启用轮必须落 retrieved→used→validated 闭环，缺失判轮次无效（R5 教训） | HG-2 / FR-011 / §3.2 R5 前置 |
| H-07 | 每轮产物必须带自身写簿回执且回执与最终文件读回一致（R5 无回执教训） | HG-6 / FR-008 |
| H-08 | 义务列逐列指定取数源，整列空=FAIL，缺源降级待确认清单（EC 孤儿列教训） | HG-3 / P0-P2 |
| H-09 | 知识部署门：绑定装配 + 快照 ACTIVE 计数核验后方可 R4/R5 起跑（部署 503 / CANDIDATE 检索永空教训） | HG-7 / U-03 前置闸 |
| H-10 | 派发送达以会话日志为唯一权威，丢失立即重发合并段（composer 消息丢失教训） | NFR-001 / §3.3 链级 |
| H-11 | 模型流静默挂起判定（工作区级会话日志 mtime）与"继续"恢复（流挂起教训） | NFR-001 |
| H-12 | 起跑前残留自查门；SHC ALS 豁免口径未定夺前 R1 起不起跑（DXP 硬残留教训） | HG-8 / U-01 |
| H-13 | 守护脚本运行、`Invoke-WebRequest` 探活、pwsh7 标准路径重启（控制面静默崩教训） | NFR-001 |

---

## 4. 功能需求

验收事实一律只认命令实际输出、落盘文件、diff；模型/工单自报"完成"不作数。

### FR-001 训练项目、Run 与版本冻结【拟议实体，复用现状 Run】

- 需求：TrainingProject/TrainingRound/RunArm 实体（§6.2）；项目登记冻结输入工件 sha256 与基线九项（C-1..C-9）；Run 创建冻结应用版本、输入摘要、模型路由、知识快照（【现状】已有：`createWorkRun`/`createRun` + `RunRecord.knowledge` + `inputManifest`）。
- 约束：同一 Run 生命周期内知识集合冻结（AF-1）；工作区独占（同工作同时最多一个非终态 Run，【现状】`WORK_ACTIVE_RUN_EXISTS`）。
- 验收：R0 产出 `R0_Baseline.json` 全项非空可复算；重试路径冻结同一份输入清单（【现状】KT-2 重试继承）。

### FR-002 输入清单与数据边界【现状机制 + 执行规则】

- 需求：每个训练 Run 登记输入清单（受控文件清单 `controlledFileManifest`【现状 KT-0h】+ 输入工件类型清单 `inputManifest`【现状 KT-2】）；清单缺失/损坏 → `BOUNDARY_NOT_ENFORCED` 显式标注，该轮产物只标候选/参考，不得计入达标列。
- 边界（【执行规则】，ADR-0001 §2 与架构文档 §15 裁定）：插件工具零判定——不按名称/类别/sheet 拒读；母本不可达由部署清单实现；读取事实经 `readReceipt` 留证不拦截（【现状】dm-dvp 四读取工具已接线 runId 上报）。
- 验收：同一工作簿在清单内/外工具输出逐字节一致；改名/移动后按摘要命中；生成 Run 清单不含母本摘要。

### FR-003 UI 训练控制器【拟议，工作台扩展】

- 需求：工作台新增训练控制器入口（页面清单见 §7 U-01..U-06）：项目登记、基线冻结、轮次推进、双臂派发、验收状态、停止/回滚操作；所有推进动作落审计。
- 约束：控制器只编排（冻结/派发/验收/推进），不替模型生成、不替操作者激活；任务书写目标与验收事实，不编排工具顺序（项目规范 §6.3）。
- 验收：每步动作有审计事件与操作者主体；未过前置闸时推进按钮禁用并显示缺失项编号。

### FR-004 双臂对照（knowledge OFF/ON）【拟议】

- 需求：同一轮（R5 必做，R2 可选）可派双臂：OFF 臂 Run 绑定空快照或禁用检索目标（结构化禁用，非静默）；ON 臂正常绑定发布后快照。两臂同输入/同模型/同预算/同评分器，仅知识启用不同。
- 约束：OFF 臂必须如实标注 `knowledge: 'disabled-by-arm'`，不得伪装零命中；两臂指标分开出数，差值作为知识启用效果证据。
- 验收：两臂 Run 记录的快照 digest / inputManifest / 任务书 hash 均入台账；比较表落台账目录。

### FR-005 场景判定卡检索与证据重绑定【现状合同（KT-1/KT-2），训练面接线】

- 需求：检索五级过滤链（Run 可见 → ACTIVE → 场景/槽位排序 → 缺证/冲突披露 → 不回落活候选）——【现状】`rankPinnedRecords`（`packages/platform-knowledge/src/retrieval.ts:127` 起）已实现，返回 `ranking`/`missingSlots[]`/`conflicts[]`/零命中原因。训练面需求：①每个生成 Run 创建时按权威元数据声明 `inputArtifacts`（【现状】已支持，绝不从输入正文推断）；②卡槽位按本项目工件填充（`sourcePriority` 顺序），取不到按 `onMissing`（留空进待确认清单 / 退出卡范围），不猜名、不整列放弃；③冲突卡全部返回，模型显式择一并记录理由入 R3 输入。
- 验收：检索返回体 `ranking` 值与 `inputManifest` 有无不符即 FAIL；`missingSlots` 逐槽位披露；零命中结构化原因可区分。
- 残留依赖：AF-2 元数据错配修复（P0-P5）后，学习候选激活才可被场景/主题排序寻址。

### FR-006 规则 IR 与追溯四元组【现状 IR + 拟议四元组（KT-3）】

- 需求：规则 IR（crossField/fieldLevel/manualReview/dynamic）每条附四元组：`knowledgeRefs[]`（只能引用本 Run 快照内 `{knowledgeId,revision,contentDigest}`，越快照拒绝 `KNOWLEDGE_REF_NOT_IN_SNAPSHOT`）、`evidenceRefs[]`（输入工件 digest+定位段，不含原文）、`artifactRef`（最终文件 sha256 + page + rowKey）。
- 降级口径（KT-3 落地前）：对账降级为 Run 级（RunRecord.knowledge 引用 + usage outbox），所有报告如实标注"规则级对账未实现"，`used` 标签不得宣称。
- 验收：一条合成 Run 产出完整四元组对账矩阵（JSON 落盘）且 hash 与最终文件复核一致。

### FR-007 EC/FEC/Dynamic/MR 四页生成与分流【现状能力 + 执行规则】

- 需求：判定结果按产物页分流：EC（交叉字段）/ FEC（字段级，行键 FormOID+FieldOID）/ Dynamic（8 枚举，越枚举记 `DYNAMIC_TYPE_UNRECOGNIZED`）/ MR（设计型，内容从本项目 ALS 设计，禁拷贝母本）；写簿经 `dm_dvp_write_workbook`（【现状】，bulk 引用支持千级规则）。
- 填列义务（【执行规则】H-08）：义务列（Visit(s)/Visits Applied To）逐列指定取数源；接新列三件同步（任务书取数源+设计工件+columnFidelity 门）。
- 验收：IR 层每区行数对账；Dynamic 枚举越界有诊断码；MR 行 formName/relatedFields 只取 ALS 原值。

### FR-008 最终 XLSX 对账（回执 = 最终文件）【现状部分 + 拟议终局化】

- 需求：①回执页清单/行数/sha256 必须对最终落盘 buffer 读回核对，不一致拒写盘（【现状】`WRITE_RECEIPT_MISMATCH`，`write.ts:479-486`）；②**columnFidelity 终局化【拟议，修 AF-6】**：保真在移植后对最终 buffer 逐列计算；语义映射丢列时按 `unfilledTemplateColumns` 生成该列保真条目（ALL_EMPTY/PARTIAL + emptyKeys），`FILL_COLUMN_*` 通知不得与最终文件矛盾；③【拟议，修 AF-7】映射清单外母本数据页显式列出（新通知 `TEMPLATE_TEMPLATE_SIDE_DATA_SHEET`）或按页类清理；`clearSheetData` 失败必须进 `templateIssues`；`issues` 统计注明口径（生成输入规则数，非最终文件规则数）。
- 验收：合成用例"母本母本列名与生成侧形近但语义不同 → 访视列未落位"：最终文件该列空值率 100% 时保真必须报 ALL_EMPTY 且通知含 `FILL_COLUMN_ALL_EMPTY`；不允许"保真全绿 + 文件整列空"。

### FR-009 人工差异分类（六分类）【拟议流程，现状框架】

- 需求：R3 对每条差异必填六分类（项目特例/业务误判/工具Bug/评分Bug/模板问题/可迁移方法）+ 处置 + 去向（工单号 / 候选 knowledgeId / 不动理由）；覆盖率 100% 才可关轮。
- 处置路径：工具Bug/模板问题 → 工单（修工具不产卡）；评分Bug → 评分器改版+当轮指标作废重算；项目特例 → project scope 记录不产通用卡；可迁移 → 合并（新修订 supersedes）或变体（新卡 conflictsWith: variant-of）→ FR-010。
- 验收：`R3_Review_Classified.xlsx` 每行含分类/依据/去向；语义级描述不含受试者数据。

### FR-010 知识池候选 / ACTIVE / 撤回【现状机制 + 运营接线】

- 需求：候选只能经 `captureSafeAbstract`（必带 PENDING 来源个案 sourceCaseId + projectId；卫生闸放行；止于 CANDIDATE）【现状】；激活仅两条路（已安装套件 claims/coverage 或操作者 `scripts/knowledge-accept.mjs`）【现状】；发布走不可变清单 + 指针 CAS，撤回走台账、回滚不复活【现状】。
- 激活不得由模型面完成（`platform_knowledge_validate` 恒 `KNOWLEDGE_ACTIVATION_NOT_ALLOWED`；`dm_dvp_knowledge_validate` 只做技术自检返回 `activation:'NOT_ATTEMPTED'`）【现状】。
- 训练面需求【拟议】：知识卡审核页（U-05）展示候选→验收→发布→撤回全链状态与验收回执；操作者一键调 `knowledge-accept.mjs` 类通道，回执落台账。
- 验收：候选写入时 `learning` 开关停用 → 结构化停用回执（P0-P1 修复后）；发布后新 Run 绑定新版、旧 Run 不漂移。

### FR-011 retrieved / considered / used / validated 采用账【现状部分 + 拟议 considered】

| 标签 | 事实含义 | 产生方式 | 状态 |
|---|---|---|---|
| retrieved | 条目出现在本 Run 固定快照检索结果 | 服务端检索记录 | 【现状】 |
| considered | 命中且被模型纳入判定考量（判定记录显式引用） | 随对账链的判定记录（KT-3） | 【拟议】 |
| used | 规则 IR 显式引用 knowledgeId@revision | 对账链 knowledgeRefs | 【拟议】（KT-3 落地前不得宣称） |
| validated | 通过独立验证回执或独立评分 | 验证回执 / 评分记录 | 【现状】口径，规则级未接 |

- 铁律：RETRIEVED/USED 自我陈述只进反馈账本带 runId 审计引用；模型自评、工具成功、状态 ACTIVE 都不等于 validated；欠证规则行不计准确率分子。
- 验收：R5 每轮产物必须带 retrieved→used→validated 闭环记录（或如实标注缺失并判轮次无效，见 HG-2）。

### FR-012 评分与 70% 阶段门 / 90% 泛化门【拟议脚本化（KT-6），口径【执行规则】】

- 分层主指标：EC / MR / Dynamic 三层，各层 precision 与 recall（行集口径，禁按位置对齐；行键按各卡行键体系）。
- 另报项（不并入主指标）：FEC 差异率、格式（样式/表头/页形）、关键遗漏单列、虚构单列、重复误报按模式计数。
- 阶段门（P2）：同类已见场景三层双指标 ≥70% 且关键遗漏/虚构清单处置完毕——未过不得进入泛化盲测阶段。
- 泛化门（P3）：**未见同类项目**（目标场景族未出现在任何已发布卡适用范围或训练记录中）三层双指标 ≥90%——90% 是签署后回填阈值（DEV-D07 TH 占位），脚本先出数、判定不预填。
- 判定纪律：语义裁定三类等价（结构化值列逐字/描述文本等价/受控词表归一）；逐字只作初筛；欠证不计正确；边界未生效（`BOUNDARY_NOT_ENFORCED`）轮不计达标列。
- 验收：评分脚本对合成母本/生成对输出全部分层指标；SHC 回归列与盲测列分开，任一基线变量变化另起新列。

### FR-013 清理生成物与全新 Run 循环【拟议流程】

- 需求：轮次 ACCEPTED/INVALID 后，工作区内当轮生成物（xlsx/ndjson/csv 链产物）移入按轮归档目录；工作区回到只含输入工件与受控模板的干净态；台账、判定报告、知识条目、基线文件全部保留（台账目录在生成工作区外）。
- 全新 Run 循环：清理后同项目可另起新列（基线变化时）；跨项目复用只经判定卡正文 + 槽位重绑定，禁止复制历史规则行（§10）。
- 验收：清理前后工作区文件清单 diff 落台账；知识库条目数与 ACTIVE 计数清理前后不变。

### FR-014 审计、权限、幂等、重试【现状机制 + 训练面覆盖】

- 审计：Run 创建/绑定/读取边界/输入清单/知识操作全部落审计事件【现状】；训练控制器推进动作落审计【拟议】。
- 权限：操作者主体派生，不信任客户端声明；知识服务 token 认证 + 主体转发（分进程）；激活/发布仅操作者通道。
- 幂等：候选写入幂等键（idempotencyKey 同键重放返回原回执）【现状】；outbox 投递幂等 `(eventId, contributor, projectionVersion)`【现状】；派发 dispatch claim 单 Run 单认领、过期回收【现状 KT-0b 同款机制】。
- 重试：usage outbox 指数退避 5 次死信【现状】；学习个案投递失败不吞事件、死信人工重放【现状】。

---

## 5. 非功能需求 NFR

| # | 类别 | 需求 | 现状依据 / 缺口 |
|---|---|---|---|
| NFR-001 | 可靠性 | 控制面/服务静默退出自愈（守护脚本 pwsh7 巡检 3095/3096/3098）；写簿原子提交（临时文件+rename）；模型流挂起判定与"继续"恢复 SOP | 守护脚本【现状】；流超时重试属上游 Harness，本仓库不修记为限制 |
| NFR-002 | 可追溯 | 任一规则行可回查"用了哪版知识、依据哪份证据、落在哪个文件哪个格子"（KT-3 后）；回执=最终文件；读取事实留证 | 读回校验【现状】；四元组【拟议】 |
| NFR-003 | 隔离 | 四存储分区（项目证据/候选池/发布知识/评分母本与回执）互不混入；候选不进快照；母本不进生成端可读面与知识库 | 分区与隔离【现状原则】；母本分区靠部署清单【现状 KT-0h】 |
| NFR-004 | 性能 | 千级规则全量物化走 bulk 文件引用（≤8MB，逐行 NDJSON）；工具返回 900k 字符上限强制分批；调度 tick 重叠跳过不排队 | 【现状】 |
| NFR-005 | 可观测 | outbox/死信/个案积压计数口径；调度器 tick 计数与日志；训练轮次推进指标（【拟议】每轮各状态计数） | 平台侧【现状】；训练侧【拟议】 |
| NFR-006 | 可回滚 | 每工单单 commit 可独立 revert；知识回滚走指针 CAS + 撤回台账（不复活）；训练轮次作废追加不覆写 | 【现状机制】+【执行规则】 |
| NFR-007 | 数据边界 | 知识库无条件不收项目原文/OID/项目代号/专属阈值/路径联系方式/自报验证（卫生闸无条件拦）；会话回显纪律（人名 `<NAME>` 等）与文件可读分离；执行环境不读凭据/生产 SQLite 原件 | 卫生闸【现状】；会话纪律【执行规则】 |

---

## 6. 数据模型与接口契约

### 6.1 实体总表（现状 / 拟议）

| 实体 | 状态 | 载体 |
|---|---|---|
| TrainingProject / TrainingRound / RunArm | 【拟议】 | platform-control store 新表或训练台账 JSON（实施时定，单写者=训练系统票） |
| Run / RunRecord | 【现状】 | platform-control `store.ts`；含 `knowledge`、`inputManifest`、读边界审计 |
| ScenarioCard | 【现状承载】 | KnowledgeRecord + cardMeta（KT-1）；无独立表 |
| EvidenceBinding | 【拟议】 | 规则 IR `evidenceRefs[]`（KT-3） |
| RuleIR | 【现状主体 + 拟议扩展】 | dm-dvp rules.ts；四元组 KT-3 |
| ArtifactReceipt | 【现状】 | `WriteResult` + `TransplantReceipt`；`runtimeBundleDigest`/`buildDigest` 字段已预留（KT-0f，只许部署/宿主通道填充） |
| KnowledgeUsage | 【现状 Run 级 / 拟议规则级】 | `knowledge_usage_outbox`（Run 级 usages / `kind:'rules'` 通道已预留【现状】；规则级四元组 KT-3） |
| ReviewDecision | 【现状 QC 投影 + 拟议六分类】 | 学习个案投影【现状】；六分类表 R3 产物【拟议】 |
| 判定卡元数据 CardMeta | 【现状】 | `{scenarioFamily, appliesTo{pageSet,edcFamilies}, evidenceSlots[], triage[], conflictsWith[]}` 封闭五键 |
| RunInputManifest | 【现状】 | `{artifacts[], digest}`，token 词表由卡片 sourcePriority 解释 |

### 6.2 关键实体字段与约束

**RunRecord.knowledge（【现状】，`bootstrap.ts:43-58`）**：`snapshotDigest, total, pluginId, projectId, orgId, region, boundAt, records[]{knowledgeId,revision,contentDigest}, release?{releaseId,version,manifestDigest}, preferences?[]`。约束：只含 ACTIVE；Run 内冻结；bindingMode = `service` | `file`（仅显式 development-double）| 无绑定失败关闭。

**KnowledgeRecord 状态机（【现状】，`schema.ts`）**：`CANDIDATE | ACTIVE | CONFLICT | SUPERSEDED | REVOKED`；scope `shared|plugin|project`；候选不进快照与默认检索；正文变更必须新修订/新 ID。

**CardMeta（【现状 KT-1】）**：五键封闭，未知键整条拒绝 `KNOWLEDGE_CARD_META_INVALID`；`conflictsWith` 写入时核对目标存在且 scope 可达（shared→shared；plugin→shared/同插件；project→shared/同项目同插件），否则 `KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID`；检索时冲突目标不可见降级披露不悬挂。

**ArtifactReceipt / WriteResult（【现状】+【拟议终局化】）**：`outputPath, sha256, sheets[]{name,rows}, issues, notices[], columnFidelity[]{sheet,column,filled,total,status(ALL_EMPTY/PARTIAL/FILLED),emptyKeys[]}, template?{templatePath,sha256,receipts[]}, templateIssues?, runtimeBundleDigest?, buildDigest?`。TransplantReceipt 状态：`TRANSPLANTED | TEMPLATE_SHEET_MISSING | GENERATED_SHEET_MISSING | HEADER_ROW_UNRESOLVED` + `dataRows, mappedColumns, unmappedGeneratedColumns, unfilledTemplateColumns, dataRowsCleared`。拟议：columnFidelity 按最终 buffer 重算（FR-008）；新通知 `TEMPLATE_TEMPLATE_SIDE_DATA_SHEET`。

**KnowledgeUsage（【现状 outbox】）**：`message_id, run_id, payload(kind?/runId/usages[]|rules[]/matrixDigest), state(PENDING|CLAIMED|DONE|DEAD), attempts, claimed_by, claim_expires_at, next_attempt_at, last_error`。约束：claim TTL 60s、过期回收不增 attempts、5 次退避后死信。

**TrainingProject（【拟议】）**：`projectId, codeName, controlledDir, inputs[]{logicalName,sha256,type,desensStatus}, masterDigest(仅评分端), baseline{C-1..C-9 各项 hash/value}, state, createdAt, frozenAt`。约束：inputs 冻结后变更=新列。

**TrainingRound（【拟议】）**：`roundId, projectId, kind(R0..R5), state(PENDING|READY|RUNNING|REVIEW|ACCEPTED|INVALID|ABORTED), arms[RunArm], acceptance{逐项 PASS/FAIL/未跑}, stopEvents[], ledgerRef`。

**RunArm（【拟议】）**：`armId, roundId, knowledgeMode('OFF'|'ON'), runId, snapshotDigest, inputManifestDigest, taskBookHash, budget, score{...分层指标}`。约束：双臂除 knowledgeMode 外基线全等。

**EvidenceBinding / RuleIR 四元组（【拟议 KT-3】）**：`ruleId, knowledgeRefs[]{knowledgeId,revision,contentDigest}(须在 Run 快照内), evidenceRefs[]{artifactType,digest,locator}, artifactRef{sha256,page,rowKey}`。

**ReviewDecision（【拟议六分类】）**：`diffId, category(六枚举), rationale, disposition, target(工单号|knowledgeId|不动理由), runId, roundId`。

### 6.3 错误码总表（训练系统相关）

| 错误码 | 语义 | 状态 |
|---|---|---|
| `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE` | service 政策未装配同步绑定器，Run 创建拒绝（失败关闭，禁止文件口回落） | 【现状】 |
| `KNOWLEDGE_RUN_BINDING_UNAVAILABLE` | 检索 runId 无绑定/上下文不一致 | 【现状】 |
| `LEARNING_DISABLED` | 学习停用后的候选写入（应 NO_OUTPUT 终态，不重试） | 【现状权威侧；控制面折 RETRY 缺陷 P0-P1 修】 |
| `KNOWLEDGE_SAFE_SHAPE_INVALID` / `KNOWLEDGE_SOURCE_CASE_REQUIRED` / `HYGIENE_REJECTED` / `KNOWLEDGE_SAFETY_UNAVAILABLE` | 候选写入形状/个案/卫生/检查器缺失 | 【现状】 |
| `KNOWLEDGE_ACTIVATION_NOT_ALLOWED` | 模型面激活拒绝 | 【现状】 |
| `KNOWLEDGE_CARD_META_INVALID` / `KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID` | 卡元数据/冲突目标不合规 | 【现状 KT-1】 |
| `KNOWLEDGE_REF_NOT_IN_SNAPSHOT` | 对账引用越快照 | 【拟议 KT-3】 |
| `RUN_INPUT_MANIFEST_INVALID` | 输入工件清单不合规（写事务前零写入） | 【现状 KT-2】 |
| `WRITE_RECEIPT_MISMATCH` | 回执声明页不在最终文件，拒写盘 | 【现状 KT-0c】 |
| `FILL_COLUMN_ALL_EMPTY` / `FILL_COLUMN_PARTIAL` | 义务列空值率通知（emptyKeys=待确认清单底稿） | 【现状；终局化 P0-P2】 |
| `TEMPLATE_MAPPING_FAILED` / `TEMPLATE_DATA_ROWS_CLEARED` / `TEMPLATE_DATA_SHEET_NOT_MAPPED` / `TEMPLATE_GOVERNANCE_SHEET_PRESERVED` | 移植回执通知 | 【现状】 |
| `BOUNDARY_NOT_ENFORCED` | 受控清单缺失/损坏，边界未生效（产物只标候选/参考） | 【现状 KT-0h】 |
| `STALE_WORKER_WRITEBACK_REJECTED` | 旧制品摘要回执拒收计数 | 【拟议 KT-0f/KT-5】 |
| `OVERWRITE_NOT_ALLOWED` / `OUTPUT_OUTSIDE_DIRECTORY` / `BULK_FILE_BAD_LINE:<n>` / `RESPONSE_TOO_LARGE` / `DYNAMIC_TYPE_UNRECOGNIZED` / `NEEDS_OCR` / `ENCRYPTED_PDF_UNSUPPORTED` | 插件工具既有合同 | 【现状】 |

---

## 7. UI 页面、组件与交互验收

全部【拟议】（KT-4 扩展 + 训练控制器新票）；复用工作台既有卡片形态；界面不得暗示 CANDIDATE=已验证。

| 页 | 名称 | 核心内容 | 交互验收（逐条 PASS 判据） |
|---|---|---|---|
| U-01 | 项目登记页 | 项目代号/受控目录/输入工件 sha256/母本摘要（仅评分端显示存在性）/脱敏残留状态 | 缺任一必填项不能提交；提交后 inputs 冻结并显示各 sha256；ALS 豁免口径未定夺时 R1 起禁跑并显示原因 |
| U-02 | 基线页 | C-1..C-9 九项基线值与 hash、冻结时间、"另起新列"入口 | 任一基线项缺失不可冻结；冻结后修改入口只提供"重算基线另起新列"，不提供原地改值 |
| U-03 | 轮次控制台 | R0–R5 轮次状态机、前置闸缺失项、双臂派发、停止/取消（带 expectedRevision）、Run 链接与终态 | 前置闸未过时推进禁用并列出缺失编号（如 H-09）；轮次 INVALID 显示作废标记且产物只读归档；面板显示活动 Run 独占状态 |
| U-04 | 差异复盘页 | 差异清单、六分类录入、处置去向、覆盖率进度 | 覆盖率 <100% 关轮按钮禁用；每行必填分类/依据/去向；分类表不含受试者级数据（抽检字段白名单） |
| U-05 | 知识卡审核页 | 候选列表（含来源个案、syntheticCases、卫生类别计数）、验收回执、发布/撤回状态与指针版本 | 激活按钮仅操作者主体可见；候选恒显"候选（未验证）"标记；撤回后历史 Run 显示"引用已撤回"；验收回执落台账可导出 |
| U-06 | 评分报告页 | 分层 precision/recall 表、关键遗漏/虚构/重复误报单列、列对照（基线列/回归列/盲测列）、门判定结论 | 未过判定纪律时结论恒显"候选/参考"；70%/90% 门状态与差距明细可见；每列显示基线 hash 与评分器版本 |

---

## 8. 分批实施（P0–P3）

依赖链：P0（缺陷清零）→ P1（核心闭环）→ P2（评测与 UI）→ P3（泛化与运营）。同一组文件只允许一个写入者（单写者矩阵沿用开发手册 §1）；每票单 commit 可独立 revert；验收命令按项目 Node 版本执行。

### P0 缺陷修复（G0 闸收口）

| 票 | 内容 | 涉及文件/包 | 验收 | 回滚 |
|---|---|---|---|---|
| P0-P0 | KT-0e 实际宿主段：真实锁定宿主上完成 Run 创建→固定检索→终态，留宿主版本与脱敏 Run ID | `packages/platform-control`（无代码改动则只补证据） | 合成段已过【现状】；宿主段留实际输出 | revert 装配代码回到失败关闭 |
| P0-P1 | 控制面 captureSafeAbstract 停用信号透传：`LEARNING_DISABLED` 映射为 NO_OUTPUT 停用回执，不再折 RETRY（修 AF-3 残留） | `packages/platform-control/src/service.ts:1061-1073` + 测试 | 停用标志置 DISABLED → 返回体含停用码且无重试提示；启用态行为逐字节不变 | 单 commit revert |
| P0-P2 | columnFidelity 终局化：保真对移植后最终 buffer 逐列计算，语义丢列并入保真（修 AF-6，FR-008） | `plugins/dm-dvp/src/write.ts`、`template-xlsx.ts` + 测试 | 合成用例"语义形近不同名访视列"→ 保真报 ALL_EMPTY 且通知一致；既有 4 条保真测试不回退 | revert 回生成页口径（如实标注非终局） |
| P0-P3 | 移植残留三处（修 AF-7）：映射清单外母本数据页显式列出或按页类清理；clearSheetData 失败进 templateIssues；issues 注明口径 | `plugins/dm-dvp/src/template-xlsx.ts:411-429`、`write.ts:456-473,502` + 测试 | 母本含映射外数据页的合成用例 → 最终文件无旧规则或显式通知；无静默保留路径 | 单 commit revert |
| P0-P4 | 学习候选元数据通道（修 AF-2 残留）：captureSafeAbstract/safeDraft 支持受控 topics 与 cardMeta 透传；dm-dvp 捕获工具参数扩展（封闭校验） | `packages/platform-knowledge/src/service.ts:199,282`、`plugins/dm-dvp/src/index.ts:37-41,393-427` | 合成：带 topics/cardMeta 候选激活后可被主题/场景排序寻址（检索返回 isCard:true 或主题命中>0） | revert 后候选回 topics=[]（如实标注不可寻址） |
| P0-P5 | 部署配置收口（非代码）：`deployment.json` 配 `knowledgeServiceUrl` + 服务间凭据，完成远程绑定闭环 | 部署资产（不改代码） | `platform_control_status`/doctor 显示绑定装配；一次真实 Run 绑定成功 | 配置回退=失败关闭语义 |

P0 出口判据（G0）：架构文档 §9 缺陷表逐条标"已修复（commit/输出）"；P0-P0..P0-P5 验收输出齐备。

### P1 核心闭环

| 票 | 内容 | 涉及 | 验收 |
|---|---|---|---|
| P1-P0 | KT-3 对账链：RuleIR 四元组 + 越快照拒绝 + 规则级 usage 通道 + 对账矩阵落盘 | `plugins/dm-dvp/src/{rules,index,write}.ts`、platform-knowledge 受控写入面、platform-control payload | 合成 Run 四元组矩阵落盘并 hash 复核；`KNOWLEDGE_REF_NOT_IN_SNAPSHOT` 负例 |
| P1-P1 | 训练实体：TrainingProject/TrainingRound/RunArm 落 store 或台账 schema；轮次前置闸引擎 | platform-control（单写者=训练系统票） | 状态机每条转移有测试；前置闸缺失项可枚举 |
| P1-P2 | 训练控制器最小 UI（U-01/U-02/U-03 骨架）：登记、冻结、推进、停止 | `packages/platform-workbench`（复用卡片形态） | U-01..U-03 交互验收逐条过 |
| P1-P3 | 清理与全新 Run 循环脚本化：工作区清理/归档/清单 diff 落台账 | `scripts/`（新票批准文件名） | 清理前后 diff 落台账；知识计数不变 |
| P1-P4 | 双臂机制（FR-004）：OFF 臂结构化禁用与标注 | 训练实体票内 | 双臂基线等价校验测试 |

### P2 评测与 UI

| 票 | 内容 | 涉及 | 验收 |
|---|---|---|---|
| P2-P0 | KT-5 列回归 harness：KT-0f 栅栏落地（旧摘要回执拒收计数） | `scripts/` | 合成回执流跑通；旧摘要负例拒收 |
| P2-P1 | KT-6 评分脚本：分层指标/语义裁定/关键遗漏/虚构/重复误报/欠证不计正确；70% 阶段门判定 | `scripts/`（评分端专用） | 合成母本/生成对全流程出数；判定不预填 |
| P2-P2 | UI 完整化：U-04 差异复盘页、U-06 评分报告页 | platform-workbench | §7 交互验收逐条过 |
| P2-P3 | SHC 回归列建立：固定轮配置复跑，已达标层不回退 | 评分端+台账 | 回归列落台账并与基线列对照 |
| P2-P4 | R4/R5 训练执行（按训练计划拟执行规则）：候选→激活→发布→HOLDOUT 双臂 | 训练方+操作者 | §9 矩阵训练行全 PASS 或如实 INVALID |

### P3 泛化与运营

| 票 | 内容 | 验收 |
|---|---|---|
| P3-P0 | 未见同类项目盲测（场景族未在已发布卡/训练记录出现） | 盲测列独立出数；70% 阶段门已过才开测 |
| P3-P1 | 知识卡审核运营化（U-05 完整版）+ 撤回/回滚演练 | 撤回→新 Run"引用已撤回"→指针回切演练记录 |
| P3-P2 | 多 EDC 适配迭代（卡 appliesTo.edcFamilies 扩展，随软件变更注册） | 每族回归不回退 |
| P3-P3 | 90% 泛化门判定与 DEV-D07 阈值签署衔接 | 判定只依脚本出数+签署阈值；未过只报候选/参考 |

---

## 9. 验收测试矩阵

### 9.1 分层测试与 PASS 标准

| 层 | 范围 | PASS 标准 |
|---|---|---|
| 单元 | 各包 `npm run verify`（typecheck+build+test） | 全绿；P0 各票新增断言名出现在输出（停用透传/终局保真/映射外页/元数据寻址） |
| 集成 | 跨包合同（绑定/检索/outbox/对账） | platform-control 与 platform-knowledge 联测：绑定→检索→终态→usage 回执全链合成绿；越快照引用拒绝 |
| 合成工作簿 | 写簿/移植/保真（全部合成母本与合成规则） | §7 页序/行列/表头字节/治理页一致；回执=最终文件读回一致；"语义丢列"用例保真报 ALL_EMPTY；失败页旧行剔除；映射外页显式列出 |
| 宿主 UI | 真实工作台（msedge 通道，真实宿主六步配方） | U-01..U-06 交互验收逐条过；KT-0e 宿主段 Run 创建→检索→终态留实际输出 |
| SHC 回归 | 固定轮配置复跑（固定模型/输入/预算/评分器） | 结构/样式层不回退；行级按语义口径对照基线列；任何已达标层无回退 |
| 未见同类盲测 | 目标场景族未出现在已发布卡适用范围/训练记录 | 三层 precision/recall 出数；≥90% 才判泛化达标（阈值签署后回填）；HOLDOUT 列不算盲测列 |

### 9.2 历史教训转硬门（任一不满足即 FAIL/轮次无效）

| 硬门 | 历史事实 | 硬门规则 |
|---|---|---|
| HG-1 | R4 母本对生成端可见 → 14 分钟 diff 0/0，差点当突破上报，判无效 | 宣布收敛/0% 差异前必查过程审计（会话日志"已交付 DVP 规则行读取帧=0"）；先审计后 diff；受控清单不含母本，`BOUNDARY_NOT_ENFORCED` 轮不计达标列 |
| HG-2 | R5 无知识采用证据（无 retrieved→used→validated 闭环） | 知识启用轮必须落闭环记录；缺失=轮次判无效，不进收敛曲线；KT-3 落地前按降级口径如实标注"规则级未验证" |
| HG-3 | EC「Visit(s) Applied To」整列 197 行静默空、写簿零告警 | 义务列逐列指定取数源；整列空=FAIL；P0-P2 后保真必须对最终文件报 ALL_EMPTY；缺源降级"逐条待确认清单"，不许静默放行 |
| HG-4 | MR 行键口径与母本版式不适配（R5 复算指标不可判） | 评分脚本必须先声明各页行键体系；键口径不适配时如实登记"不可判定"，不作质量判断、不摊进百分比 |
| HG-5 | 台账放工作区内被 agent 扫到（R3 报告污染） | 台账/diff/判定报告一律落生成工作区外目录 |
| HG-6 | R5 无自身回执；台账 sha256 与产物不符 | 每轮产物必须带自身写簿回执且回执与最终文件读回一致；无回执产物不得进台账 |
| HG-7 | 部署未配知识服务全 503；种子停留 CANDIDATE 检索永空 | R4/R5 起跑前核验绑定装配与快照 ACTIVE 计数与登记一致；不满足不起跑并如实标注 |
| HG-8 | DXP 方案硬残留（项目码 ×97）训练中止 | 起跑前残留自查门（只报模式命中计数）；硬残留项目不得起跑 |

---

## 10. 风险、反模式与不采用方案

| # | 反模式 / 风险 | 不采用理由 | 替代 |
|---|---|---|---|
| R-1 | 整本历史 DVP 直接入库（规则行、Cover/Approval 原文进知识库） | 违反数据边界无条件清单；项目原文/OID/专属阈值禁入；等于把答案泄漏进检索面 | SafeAbstraction 六字段抽象 + 判定卡槽位（项目值消费时填充） |
| R-2 | 项目相似度复制（向量/共现/项目名匹配检索） | 相似项目互相污染未验证假设；不可解释不可对账；训练轮次少无统计意义 | 场景族 + 槽位可满足性检索（按 Run 输入工件清单评估） |
| R-3 | CANDIDATE 回落活库（检索空结果退回候选或活库提高召回） | 破坏候选隔离与激活两道门；未验证内容直入受监管产物；R5 已证"有候选可见"不等于"有采用证据" | 结构化零命中原因 + 模型独立推断；候选只走授权评审面 |
| R-4 | 模型自激活 / 自报批准（工具参数带 approved 标志） | 激活两道门（已安装套件 claims/coverage 或操作者验收）是质量底线；模型面激活恒拒绝 | `KNOWLEDGE_ACTIVATION_NOT_ALLOWED` + 技术自检 `activation:'NOT_ATTEMPTED'` |
| R-5 | 自报 USED/RETRIEVED/VALIDATED 计入采用账 | 调用方陈述不是事实；无对账链时 used 无从成立 | 三标签只认事实：检索记录/对账链引用/验证回执或独立评分；自报进反馈账本仅留证 |
| R-6 | 仅按逐字差异评分（把方言不同语义等价判为差异，或放过归一后仍不同） | R2 逐字 68.5% 实际 EC Logic 语义符合 92%；逐字既误杀也漏判 | 逐字初筛 + 语义裁定三类等价；关键遗漏/虚构/重复误报单列 |
| R-7 | 只用 SHC（已见项目）证明泛化 | SHC 是回归列不是盲测列；见过同类再测只能算回归 | 泛化门只认未见同类项目盲测列；HOLDOUT 只作方向性证据 |
| R-8 | 母本对生成端可见"帮模型对齐" | R4 实测无效（diff 0/0 抄袭）；破坏两段式边界 | 母本仅评分端；部署受控清单按摘要排除 |
| R-9 | 每项目独立知识库 / 第二写者旁路 | 违反权威单实例与单写者纪律；双写必漂移 | 单 KnowledgeService + scope 可见性 + 发布指针 |
| R-10 | 把台账/评分报告放进生成工作区 | R3 曾被 agent 扫到造成报告污染 | 台账固定落工作区外目录 |
| R-11 | 插件按名称/类别拒读"已交付 DVP"实现边界 | 与 ADR-0001 §2 裁定冲突；无识别机制；伤及合法读取 | 零判定工具 + 部署受控清单 + 读取事实留证 |
| R-12 | 未过闸宣称达标/生产就绪 | 门禁结果只证明实际执行的检查；未通过不得报告为合规、已验证、可发布 | 判定纪律（§4 FR-012）+ 只报"候选/参考" |

---

## 11. 开发交付清单与最终报告模板

### 11.1 工单交付清单（每票交付必附）

1. 工单号（P0-Px / P1-Px / KT-* / T-xx）与单写者声明；
2. 变更文件清单（绝对路径）与 diff 摘要；
3. 验收命令实际输出（`npm run verify` 对应包、`node scripts/check-development-standard.mjs`、`node scripts/verify-all.cjs`）；只有合成段通过的票必须注明"宿主段未做"；
4. 合同变更：新增/变更错误码、返回体字段、状态机转移；
5. 回滚方式（单 commit revert 说明）；
6. 数据边界登记（只读面/合成面/禁读面，D26 纪律）；
7. 未验证项清单（诚实标注，不得留空）。

### 11.2 最终报告模板（系统收尾必填，落台账目录）

1. 元信息：批次覆盖（P0–P3 各票）、基线 hash 全表、宿主版本、模型 ID、预算实际消耗；
2. 缺陷清零证据：§2 AF-1..AF-7 逐条"已修复（commit/输出）"或"残留（原因）"；
3. 各票结果：验收表逐项 PASS/FAIL/未跑（如实，含停止事件与宿主段状态）；
4. 评测指标：分层表（EC/MR/Dynamic precision/recall）、FEC/格式另报、关键遗漏/虚构/重复误报单列、70% 阶段门与 90% 泛化门状态与差距明细；
5. 知识回流：候选/激活/发布/撤回记录 + 采用证据（retrieved→used→validated）现状与缺口；
6. UI 验收：U-01..U-06 逐条交互验收记录（宿主版本+截图/记录）；
7. 偏离登记：与本文每处偏离及原因、批准人；
8. 结论：按判定纪律给出（预期形态："候选/参考"或"达标前提未满足声明"，不写未经验证的达标宣称）；
9. 未验证项与数据边界登记。

---

## 12. 声明与数据边界

1. **本文是需求说明书**：§3–§9 所描述的目标态流程、实体、UI、门与脚本均为需求，**未表示任何需求已实施或已验证**。【现状】标注仅陈述 2026-12-03 checkout 的源码事实（且为静态阅读，未运行测试或宿主）；实施与验收以工单实际输出为准。
2. 行号基于 2026-12-03 checkout，实施前应重核（`service.ts`/`store.ts` 等大文件行号会漂移；以符号名检索为准）。
3. 工作树内已知"已修未提交"项（columnFidelity 门、knowledge-capture shape 修复、KT-0a/0b/0c/0d 修复）以 git status 与对应包测试实测为准，起跑前必须按基线 C-1 逐项确认。
4. 数据边界：本文编写会话只读当前仓库 docs、源码、测试与 `.runtime/shc-ledger/Comparison/` 脱敏汇总/报告；未读取真实临床正文、真实知识 SQLite 原件、项目原始数据目录、凭据；所有示例（判定卡、场景、错误形态）为合成，不指向任何真实项目。
5. 本文不替代业务验收（DEV-D07 范围占位与 QA 签署）、不回退 ADR-0001 §2 / ADR-0005 / 架构文档 §11/§15 的任何裁定；未通过验收的实现不得报告为合规、已验证或可正式发布。
