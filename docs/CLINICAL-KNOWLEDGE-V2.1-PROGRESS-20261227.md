# 临床 AI 知识库 V2.1 实施进度与交付证据（2026-12-27）

依据：

- 架构：[ARCH-REDESIGN-AI-KNOWLEDGE-AND-HARNESS-20261227.md](ARCH-REDESIGN-AI-KNOWLEDGE-AND-HARNESS-20261227.md)（v2.1，§3–5）
- 实施计划：[2026-12-27-clinical-knowledge-v2.1.md](file:///D:/TRAE/temp_20261227_02/docs/superpowers/plans/2026-12-27-clinical-knowledge-v2.1.md)（M0–M6、D01–D08、A01–A10）
- 缺陷背景：[SYSTEM-DEFECTS-20261227.md](SYSTEM-DEFECTS-20261227.md)（历史记录，不作为当前结论）
- M4 合成演练证据：[CLINICAL-KNOWLEDGE-V2.1-M4-DRILL-EVIDENCE-20261227.md](CLINICAL-KNOWLEDGE-V2.1-M4-DRILL-EVIDENCE-20261227.md)

> 状态说明：本文件只记录**实际执行过的命令与落盘改动**。里程碑关闭以独立验收签收为准；本文件不代替 QA / 临床 / 医学统计 / 业务负责人的签收。所有验证仅使用合成数据与隔离 PostgreSQL。

## 1. 里程碑进度总表

| 里程碑 | 状态 | 本次已完成 | 仍未完成（不得宣称通过） |
|---|---|---|---|
| M0 基线冻结 | 部分 | 统一知识库三套件基线失败修复（2 处测试夹具）；`platform-knowledge`、`platform-control`、`dm-dvp`、`dm-listing` 类型检查 0 错误；`check-development-standard` 通过；工作树变更范围核对 | 全量 `verify-all` 未完成；控制面/知识库全量测试未逐项复测；凭据轮换由授权运维确认；Worker/Web home 未统一；风险矩阵与盲测集未由 DM/QA 冻结 |
| M1 经验治理 | 代码与合成验收完成，待独立签收 | 按主张保存作用域/风险/有效期；冲突结论暂停为参考；高风险未确认不得注入；候选修订 `CANDIDATE` 不取代有效版本，验证/专家确认后原子切换；反馈按原因分流；A01–A04、A08 合成验收 | 授权中途撤权实时生效（部分由 A08/统一运行时覆盖，未独立签收）；独立业务复核者对照表签认 |
| M2 写入统一 | 核心代码与合成验收完成，待独立签收 | 幂等重投、迁移归并分类、迁移范围守卫；D01 旧行为删除；D02 按原因反馈与阈值删除；D03 旧投递/旧复盘沉淀调度删除；统一库零命中/缺口/学习信号接收；统一验证回执与幂等 | 旧学习个案 API 面（`learningCaseOpen`/`captureFromProjection` 等）尚未删除；学习链“差异定位→原因分类→参数化→反例验证→按用途发布”尚未接统一库（`unifiedIngest`/`unifiedCorrection` 已提供服务通道但无生产调用方）；`sharedUnifiedRuntime` 未在装配层默认注入 validator；关键依据未决隔离项的业务阻断审批流未接 |
| M3 统一消费 | 核心代码与合成验收完成，待独立签收 | **D04**：`legacy-mirror.ts` 与 store/runtime 镜像调用删除；`pg/snapshot-readonly.ts` 无指针回退旧库活库 ACTIVE 删除（无合格清单即无快照）；统一写入不镜像旧库；**统一插件适配** `unified/plugin-adapter.ts` + `service.unifiedPluginSearch` + `/unified/plugin-search` + 消费面/worker/facade 接线：`dm_dvp_methods`、`dm_dvp_materialize_card`、`dm_dvp_reconcile`、`dm_listing_*_methods` 等旧快照消费改读统一库适配层（同发布、同授权、同快照引用，无旧库/活库回退）；**D05** 钩子只绑定；**D06** 零命中/次数门禁退场 + 控制面 `knowledgeRetrievalGate`/`knowledgeCaptureGate`/`knowledgeDecisionClosure` 配置开关、setter、enforce 路径、场景 `retrievalGate`/`captureGate` 开关及两门禁模块删除；**D07** Worker 固定 `clinical-role-judgment/1` 提示契约与 16/64/16 截断删除；DVP `METHOD_TOPICS`/Listing `METHOD_TOPICS` 改由 manifest `taxonomy.topicGroups` 数据驱动（代码无重复常量）；**artifactSpec + validatorRefs** 数据面（`unified/artifact-spec.ts`、manifest 解析与 DVP/Listing 声明），关键要求缺失/校验器未通过/业务证据不完整只出 `DRAFT_ONLY`；**A05–A10 合成回归**；统一知识工具与五类检索事实（既有） | 独立配对盲测与 QA/DM 签收；插件 `dm-participants`/`dm-viz` 仅完成测试桩适配，未做业务 E2E；`clinicalRoleJudgment` 仍保留可选解析器（应用声明结构化交付时用），Worker 不再强制注入 |
| M4 首次切换验收 | 演练完成，独立验收未完成 | 切换/回退合成演练脚本 `packages/platform-knowledge/scripts/unified-switch-drill.mjs` 与证据文档（暂停接单/排空/冻结来源/迁移核对/发布清单/旧入口禁用/合成冒烟/检索增强故障降级/撤回与回退不复活/无合格快照停止正式交付转人工/恢复接单），16 项断言全部通过 | 独立配对盲测（经验关闭 vs 统一词法 vs 混合组）；故障注入扩展到真实进程/网络；QA 与临床负责人独立签收；正式变更授权 |
| M5 跨项目复用 | 代码与合成验收完成（部分），待独立签收 | `applicability.businessRoles` 岗位镜头维度（只加权/简报，不硬过滤），`knowledgeType` 外语义类型 `entryKind`；`unified/practice-brief.ts` 实践简报（VERIFIED/EXPERT_CONFIRMED 适用条目、知识点修订引用、反例、失效条件、开放冲突、缓存随发布/撤回水位失效）；`validity.revalidateWhen` + `revalidationQueue`/`renewValidity`（到期/即将到期/负反馈阈值/标准或工具版本）；`priorityGapQueue`/`resolveGap`（按后果与重复次数排序、责任人、`RESOLVED` 须关联已确认经验、`DISMISSED` 须依据）；`deprojectizeEntry` 去项目化泛化 Job（新建共享条目、保留 `lineage.deprojectizedFrom`、原项目条目不原地提级、卫生闸复检）；迁移 `uk-05-unified-reuse.sql`；A10/RoleLens/再验证/补盲/去项目化合成回归 | 实践简报尚未接入 Worker 角色提示词段（模块与缓存已交付）；再验证/补盲/去项目化尚未接自动调度任务；冲突工作台与通知未做；未见方案跨项目盲测与独立专业复核者签认未做 |
| M6 扩展验收 | 部分 | D08 零残留静态反向回归（`tests/d08-legacy-removed.test.mjs`）：旧镜像模块/调用、在线回退、控制面旧门禁模块/开关/审计标记、DVP 写前门禁、固定角色契约/截断、重复主题常量、审批数据面核对；构建产物与类型检查复跑 | EDC/可视化等跨插件扩展验收未做；容量与恢复目标测量未做；全量回归与 `verify-all` 未跑完；向量/重排仅在配对评估有收益后引入（未引入、未评估） |

## 2. 本次改动清单

### 2.1 M0 基线

| 文件 | 改动 |
|---|---|
| `packages/platform-knowledge/tests/unified-migration.test.mjs` | 检索夹具补 `targetEdc: 'rave'`（与其余用例一致） |
| `packages/platform-knowledge/tests/unified-scope-risk.test.mjs` | AC-31 夹具补必填 `revision: 1`；D-06 高风险断言改为“不得作为可注入结论”；D04 镜像反向回归 |

### 2.2 M1 经验治理

| 文件 | 改动 |
|---|---|
| `packages/platform-knowledge/src/unified/retrieval.ts` | 冲突条目转 `referenceOnly`（`CONFLICT_PENDING_RESOLUTION`）；高风险未确认转 `referenceOnly`（`HIGH_RISK_UNCONFIRMED`）；岗位镜头加权（`businessRoleMatches`，不硬过滤） |
| `packages/platform-knowledge/src/unified/types.ts` | `EntryStatus` 增加 `CANDIDATE`；新增 `businessRoles` 维度、`ValidityWindow.revalidateWhen`、`KnowledgeLineage`、`EntryKind` |
| `packages/platform-knowledge/pg/migrations/uk-03-unified-candidate.sql` | 新增迁移：状态约束允许 `CANDIDATE` |
| `packages/platform-knowledge/src/unified/store.ts`、`runtime.ts` | 候选不立即生效、验证/专家确认后原子切换；A01–A04/A08 行为 |

### 2.3 M2 部分

| 文件 | 改动 |
|---|---|
| `packages/platform-knowledge/src/unified/runtime.ts`、`migration.ts`、`store.ts`、`http.ts`、`access.ts` | 幂等重投、迁移归并与分类计数/范围守卫、缺口与学习信号幂等接收、验证回执 claims/coverage 绑定 |
| `packages/platform-control/src/learning/knowledge-capture.ts` | 捕获泵唯一投递统一库（D03 删除旧 sink/旧生产调度） |

### 2.4 M3 旧路径删除（D04/D06/D07 剩余）

| 文件 | 改动 |
|---|---|
| `packages/platform-knowledge/src/unified/legacy-mirror.ts`（已删除） | D04：删除统一库 → 旧库单向镜像 |
| `packages/platform-knowledge/src/unified/store.ts`、`runtime.ts` | 删除 mirror import/`mirrorBestEffort`/`mirrorFailureCount` 与调用（候选晋升、插入、终态）；统一写入不镜像旧库 |
| `packages/platform-knowledge/src/pg/snapshot-readonly.ts` | D04：删除无发布指针时回退旧库活库 ACTIVE 的在线回退与列探测；无指针/坏指针/表缺失一律返回 `undefined`（失败关闭）；保留发布清单读取、撤回/待重验剔除、偏好引用 |
| `packages/platform-knowledge/tests/unified-knowledge.test.mjs`、`unified-scope-risk.test.mjs`、`pg-snapshot-readonly.test.ts`、`pinned-snapshot.test.mjs`、`binding-service.test.mjs`、`binding-http.test.mjs`、`cordis-run-resolver.test.mjs` | 旧镜像/活库快照断言改反向回归；需绑定的用例改为先发布清单（合成） |
| `packages/platform-control/src/knowledge-retrieval-gate.ts`、`knowledge-capture-gate.ts`（已删除） | D06：删除控制面检索次数门禁与沉淀回执门禁模块 |
| `packages/platform-control/src/config.ts`、`bootstrap.ts`、`service.ts` | 删除 `knowledgeRetrievalGate`/`knowledgeCaptureGate`/`knowledgeDecisionClosure` 配置键、校验、setter、私有字段、构造赋值、三个 `enforce*Gate` 方法与完成路径调用、旧审计事件；`captureReceiptsOf` 保留（供队形供稿证据） |
| `packages/platform-control/src/scenarios/scenario-schema.ts`、`scenarios.v1.ts`、`templates.v1.ts` | 删除知识策略 `retrievalGate`/`captureGate` 开关与策略常量 |
| `packages/platform-control/tests/d06-legacy-removed.test.ts`（新增）、`clinical-learning-signal-control.test.ts`、`knowledge-decision-closure.test.ts`、`control-plane-hardening.test.ts`、`learning-outbox.test.ts`、`run-knowledge.test.ts`、`bootstrap-knowledge-pg.test.ts` | 新增 D06 零残留反向回归；门禁测试改为反向回归 + “无检索记录 Run 可完成且无旧审计”；绑定/快照测试改为发布清单；删除 obsolete 门禁测试 2 文件 |
| `packages/platform-control/src/worker.ts` | D07：清理固定岗位 JSON 契约注释表述（D07 契约与截断删除既有） |
| `plugins/dm-dvp/src/knowledge-seeds.ts`、`plugins/dm-dvp/knowledge/manifest.json`、`plugins/dm-dvp/src/index.ts`、`plugins/dm-dvp/tests/method-topic.test.ts` | D07：删除硬编码 5 组 `METHOD_TOPICS`/`METHOD_TOPIC_MAP` 常量，改读 manifest `taxonomy.topicGroups`（严格校验组内主题已声明）；测试断言与清单一致且源码无硬编码常量 |
| `plugins/dm-listing/src/scenario-methods.ts`、`plugins/dm-listing/knowledge/manifest.json` | Listing `METHOD_TOPICS` 同样改由 manifest `taxonomy.topicGroups` 数据驱动 |
| `packages/platform-knowledge/src/manifest.ts` | 解析 `taxonomy.topicGroups`（校验组内主题为声明主题）；解析 v3 `artifactSpec`；`APPLICABILITY_DIMENSION_NAMES` 增加 `businessRoles` |

### 2.5 M3 统一消费适配与交付规格

| 文件 | 改动 |
|---|---|
| `packages/platform-knowledge/src/unified/plugin-adapter.ts`（新增） | 统一插件适配层：按任务绑定冻结索引检索、主题别名归一、场景族收窄、授权项目只可收窄、过期/撤回排除、输出与插件消费面兼容页面（`source:'unified'`, `adapter:'unified'`, `searchMode:'UNIFIED_SNAPSHOT'`, `releaseVersion`, `snapshotDigest`）；同发布同授权下 DVP/Listing 快照摘要一致 |
| `packages/platform-knowledge/src/unified/artifact-spec.ts`（新增） | `artifactSpec + validatorRefs` 数据面：`parseArtifactSpec`（封闭形状校验）、`evaluateArtifactDelivery`（关键要求缺失/校验器未通过或未执行/业务证据不完整 → `DRAFT_ONLY` 不可放行；零命中不阻断业务校验） |
| `packages/platform-knowledge/src/unified/index.ts`、`index.ts`、`service.ts` | 导出新模块；`KnowledgeService.unifiedPluginSearch`（租户取 Run 绑定/上下文，失败关闭） |
| `packages/platform-knowledge/src/cordis.ts` | `searchPluginPinned` 统一走 `unifiedPluginSearch`（service/facade/worker reader/consumer），适配层缺席失败关闭；worker reader 新增统一适配方法（绑定文件摘要/作用域/上下文校验）；`PluginKnowledge` 生产裁剪面暴露 `unifiedPluginSearch`；导出 `PluginPinnedPage`/`PluginPinnedItem` 类型 |
| `packages/platform-knowledge/src/access.ts`、`http.ts`、`consume-plugin.ts` | 新增 `/unified/plugin-search`（SERVICE_ROUTES）、`InProcessKnowledgeAccess`/`HttpKnowledgeAccess` 统一适配方法、消费面 reader 统一适配（绑定校验后经服务端统一库检索，不回落旧库/活库） |
| `packages/platform-knowledge/src/http.ts`、`packages/platform-knowledge/src/access.ts` | 既有 `/unified/gap`、统一闭合/缺口/摄入/纠正方法保留 |
| `plugins/dm-dvp/knowledge/manifest.json`、`plugins/dm-listing/knowledge/manifest.json` | 声明 `artifactSpec`（`dm-dvp.delivery` / `dm-listing.delivery`，含关键要求与校验器引用） |
| `plugins/dm-dvp/tests/unified-adapter-e2e.test.ts`（新增） | 合成 E2E：`dm_dvp_methods` 走统一适配、DVP 与 Listing 同发布/同授权快照摘要一致、关键要求缺失只出草稿 |
| `plugins/dm-dvp/tests/knowledge-tools.test.ts`、`knowledge-feedback.test.ts`、`lib-mount.test.ts`、`reconciliation.test.ts`、`tool-contract.test.ts`、`plugins/dm-participants/tests/*`、`plugins/dm-viz/tests/*` | 桩与真实服务绑定迁移到 `unifiedPluginSearch` / 统一运行时任务绑定；全部桩改用统一适配入口 |
| `plugins/dm-listing/tests/platform-knowledge.test.ts` | 旧快照测试改为 D04 反向回归（无指针不回落活库；重启/撤回语义保持） |

### 2.6 M3/M5/M6 复用、治理与零残留

| 文件 | 改动 |
|---|---|
| `packages/platform-knowledge/src/unified/practice-brief.ts`（新增） | Practice Brief：按租户/岗位/适用条件/确认态/有效期合成，带 `knowledgeId@revision` 引用、反例、失效条件、开放冲突与 withheld 清单；缓存键含发布版本与撤回水位 |
| `packages/platform-knowledge/src/unified/runtime.ts`、`store.ts` | `taskBinding` 增加索引/授权项目；`tenantScope`；`listActiveEntries`/`currentReleaseVersion`/`revocationWatermark`；`revalidationQueue`/`renewValidity`；`priorityGapQueue`/`resolveGap`；`deprojectizeEntry`；`ingestExperience` 支持 `entryKind`/`lineage`/`revalidateWhen`；`reportGap` 支持 `consequence`/`owner`；store 新增 `updateValidity`/`countNegativeFeedback`/`updateGap` 与缺口状态列 |
| `packages/platform-knowledge/pg/migrations/uk-05-unified-reuse.sql`（新增）、`src/pg/bootstrap.ts`、`tests/decision-scope-registration.test.mjs` | 新增 `revalidate_when`/`lineage`/`entry_kind` 与缺口队列列（`status`/`consequence`/`owner`/`resolved_at`/`resolution`）及索引；登记进 schema 摘要与重放 |
| `packages/platform-knowledge/tests/unified-m3-acceptance.test.mjs`（新增） | A05/A06/A07/A09/A10、D04 插件统一适配、RoleLens/Practice Brief、有效期/再验证/续期、补盲队列、去项目化 Job 合成回归 |
| `packages/platform-knowledge/tests/d08-legacy-removed.test.mjs`（新增） | D08 零残留静态反向回归 |
| `packages/platform-knowledge/scripts/unified-switch-drill.mjs`（新增）、`docs/CLINICAL-KNOWLEDGE-V2.1-M4-DRILL-EVIDENCE-20261227.md`（新增） | M4 切换/回退合成演练脚本与证据文档（不伪造独立签收） |

## 3. 合成验收对照表（M1/M3 出口证据）

| 样例 | 场景 | 观察结果 | 用例 |
|---|---|---|---|
| A01 | 三个旧方案锚点不同，第四个方案明确适用 | 方法条目与第四方案分支命中；旧方案条目不命中；反例分支保留；参数取自第四方案 | `unified-m1-acceptance.test.mjs` |
| A02 | 一次确证边界日算法错误 | `DISPROVEN` 单次撤回算法条目并写台账；锚点选择方法仍命中；停用算法不再命中也不作参考 | 同上 |
| A03 | 候选验证失败 / 验证器异常 | 旧版保持 `ACTIVE` 且新任务只看到旧快照；候选保持 `CANDIDATE`；发布版本不漂移；验证器异常保持 `UNVERIFIED` 且无验证记录 | 同上 |
| A04 | 跨授权读取、缓存、直接引用；合成禁入标记 | 未授权任务零返回（缓存不泄漏）、直接引用被拒；含项目编号经验被拒，条目/拒绝/缺口/纠正表均无标记 | 同上 |
| A05 | 别名/非计划访视/锚点缺失/窗口边界 | 别名主题（`boundary`/`cases` → 规范主题）下仍找回例外**与反例**；缺依据条目仅 `referenceOnly`（`APPLICABILITY_UNDECLARED`，待核实不自动质疑） | `unified-m3-acceptance.test.mjs` |
| A06 | 无经验但业务证据完整；反向为已检索但必要依据缺失 | 零命中是合法事实，业务证据完整+校验器通过 → `QUALIFIED`；检索命中但关键要求缺失/业务证据不完整/校验器失败 → `DRAFT_ONLY` 不可放行 | 同上 |
| A07 | 候选超过截断上限 | 明示截断（`truncated=true`、五类事实 `facts.truncated=true`、可读标注），不记零命中 | 同上 / `unified-scope-risk.test.mjs` |
| A08 | 中途发布、撤回、到期、重新发布 | 在途任务范围不变；撤回后引用被拒且 `checkChanges` 报 `REVOKED`；到期不注入不作参考；重新发布不复活已撤回 | `unified-m1-acceptance.test.mjs` |
| A09 | 断开旧库/检索增强故障 | 清空旧库并禁用旧检索入口后统一词法检索仍可用；可用性故障显式 `degraded`/“知识不可用”，不伪装零命中、无旧调用 | `unified-m3-acceptance.test.mjs` |
| A10 | 给药调整与安全性/实验室/随访，盲测不同术语 | 术语改变仍召回关键分支与少见反例；其他岗位条目仍可见（岗位只加权）；岗位匹配条目排序靠前并带镜头标注 | 同上 |
| 冲突/高风险 | 同条件矛盾结论；高风险未确认结论 | 均不进入 `hits`，只作为 `referenceOnly` 并带原因 | `unified-knowledge.test.mjs`、`unified-scope-risk.test.mjs` |
| D04 适配 | DVP/Listing 统一适配 | 同一发布与授权下 `releaseVersion` 与 `snapshotDigest` 一致；未授权项目条目不可见；请求只能收窄；撤回即时生效；无绑定/插件不符/候选请求失败关闭；旧检索入口被调用即抛错（证明无旧调用） | `unified-m3-acceptance.test.mjs`、`d08-legacy-removed.test.mjs`、`plugins/dm-dvp/tests/unified-adapter-e2e.test.ts` |
| D06/D07/D08 | 旧门禁/固定契约/重复常量/零残留 | 旧门禁模块与配置键删除并拒绝；Run 完成不写旧门禁审计；`METHOD_TOPICS` 与 Listing 主题组由 manifest 数据驱动；manifest `artifactSpec` 数据就位 | `d06-legacy-removed.test.ts`、`d08-legacy-removed.test.mjs`、`method-topic.test.ts` |

拒用/参考原因：`CONFLICT_PENDING_RESOLUTION`、`HIGH_RISK_UNCONFIRMED`、`VALIDATION_FAILED`、`APPLICABILITY_UNDECLARED`；到期条目直接否决（不入 hits 也不入 referenceOnly）。

## 4. 验证命令与实际结果

| 命令 | 结果 |
|---|---|
| `node scripts/lib/isolated-pg.cjs node packages/platform-knowledge/scripts/run-tests.mjs tests/unified-tools.test.mjs tests/unified-m1-acceptance.test.mjs tests/unified-m3-acceptance.test.mjs tests/unified-knowledge.test.mjs tests/unified-migration.test.mjs tests/unified-scope-risk.test.mjs tests/unified-m2-idempotency.test.mjs tests/decision-scope-registration.test.mjs tests/d08-legacy-removed.test.mjs tests/pg-snapshot-readonly.test.ts tests/pinned-snapshot.test.mjs tests/binding-service.test.mjs tests/binding-http.test.mjs tests/cordis-run-resolver.test.mjs tests/cordis-bound-search.test.mjs` | **92/92 通过**（2026-12-27，含 A01–A10、统一工具/五类事实、D04 镜像/在线回退反向回归、D08 零残留、绑定/快照/解析器回归） |
| `node scripts/lib/isolated-pg.cjs node packages/platform-control/scripts/run-tests.mjs tests/d06-legacy-removed.test.ts tests/knowledge-decision-closure.test.ts tests/control-plane-hardening.test.ts tests/clinical-learning-signal-control.test.ts tests/d03-legacy-removed.test.ts tests/learning-unified-gap.test.ts tests/clinical-role-output.test.ts tests/child-worker.test.ts tests/worker-guidance.test.ts tests/learning-outbox.test.ts` | **60/60 通过**（2026-12-27；D06/D03 反向回归、闭合账本纯事实、完成路径不再触发旧门禁、统一投递/缺口/重试死信重放） |
| `node scripts/lib/isolated-pg.cjs node packages/platform-control/scripts/run-tests.mjs tests/run-knowledge.test.ts tests/scenario-binding-roundtrip.test.ts tests/bootstrap-knowledge-pg.test.ts` | **8/8 通过**（2026-12-27；绑定/快照源改为发布清单快照，D04 反向断言） |
| `node scripts/lib/isolated-pg.cjs node plugins/dm-dvp/scripts/run-tests.mjs tests/unified-adapter-e2e.test.ts` | **543/543 通过**（2026-12-27，dm-dvp 全量套件，含新增统一适配合成 E2E 与 `unifiedPluginSearch` 桩迁移） |
| `cd plugins/dm-listing && node ../../scripts/lib/isolated-pg.cjs node ../../scripts/lib/run-tests-with-d-tmp.mjs tsx --test tests/platform-knowledge.test.ts tests/tool-contract.test.ts tests/knowledge-learning-chain.test.ts tests/knowledge-loop.test.ts` | **30/30 通过**（2026-12-27，Listing 主题组数据驱动与 D04 反向回归） |
| `node scripts/lib/isolated-pg.cjs node packages/platform-knowledge/scripts/unified-switch-drill.mjs` | **退出码 0，`allChecksPassed: true`**（16 项检查全部为 true；证据见 M4 演练证据文档） |
| `tsc --noEmit -p tsconfig.json`（`packages/platform-knowledge`、`packages/platform-control`、`plugins/dm-dvp`、`plugins/dm-listing`） | **退出码 0，0 错误**（2026-12-27） |
| `node build.mjs`（`packages/platform-knowledge`、`packages/platform-control`、`plugins/dm-dvp`、`plugins/dm-listing`） | **全部构建通过**（2026-12-27） |
| `node scripts/check-development-standard.mjs` | **`DEVELOPMENT STANDARD CHECK PASSED`**（2026-12-27） |
| `platform-knowledge` 全量测试 | **未完成**（本轮未重跑全部 272 文件；已对受 D04 影响的绑定/快照/cordis/统一套件做定向回归。此前一轮全量跑至 824 通过 / 3 失败由人工停止，失败项已修） |
| `scripts/verify-all.cjs` | **未完成**（本轮未跑完整门禁，不宣称通过） |

## 5. 未解决风险与下一步

1. **M3 尚未独立签收**：核心代码、旧路径删除、插件统一适配、交付规格数据面与 A05–A10 合成回归已完成；独立配对盲测/QA 签收未完成，不得宣称 M3 关闭或生产就绪。
2. **旧学习个案 API 面与学习链**：`learningCaseOpen`/`captureFromProjection` 等旧接口与控制面代理路由仍在；学习链“差异定位→原因分类→参数化→反例验证→按用途发布”尚未接统一库生产调用；`sharedUnifiedRuntime` 仍未在装配层默认注入 validator（见 M2 未完成项）。
3. **D04 迁移边界**：旧库 `knowledge_releases`/`knowledge_revisions` 的发布清单与快照读取仍保留用于既有绑定/历史测试；统一适配层已不再读取旧库检索；其他插件（`dm-participants`、`dm-viz`）仅完成测试桩适配，业务 E2E 未做；`clinicalRoleJudgment` 可选解析器保留供声明结构化交付的应用使用。
4. **M4 未完成**：独立配对盲测（固定模型/工具/预算/任务集，比较经验关闭/统一词法/混合组）、真实进程/网络故障注入、QA 与临床负责人签署、正式切换授权均未做；演练仅证明隔离环境步骤可执行。
5. **M5 未接线部分**：Practice Brief 模块与缓存已交付并通过合成验收，但尚未接入 `worker.ts` 角色提示词段；再验证队列、补盲队列、去项目化 Job 尚未接自动调度任务；冲突工作台/通知未做；跨项目未见方案盲测与独立专业复核未做。
6. **M6 未完成**：EDC/可视化等跨插件扩展验收、容量与恢复目标测量、全量回归与 `verify-all`、向量/重排评估（仅在配对评估证明收益后引入）均未完成。
7. **M0 残留**：Worker/Web home 统一、凭据轮换（授权运维确认）、风险矩阵与封存盲测集冻结未完成。
8. **新增迁移 `uk-05`**：部署前需在目标库执行一次迁移并复核 schema 摘要（`bootstrap.ts` 摘要与重放已登记）。

## 6. 签收记录（待独立验收）

| 里程碑 | 候选版本 | 清单/测试集版本 | 通过/失败 | 未评估项 | 删除清单编号 | 未解决风险 | 责任角色 | 结论 |
|---|---|---|---|---|---|---|---|---|
| M1 | 工作树（未提交） | A01–A04、A08 合成集 | 92/92 专项通过（含 M3 合并批次） | 跨插件 E2E、独立盲测 | D01 旧行为已删 | 见 §5 | 知识服务 / DM、医学及统计责任人 | 待签收 |
| M2 | 工作树（未提交） | 幂等、迁移分类归并、缺口/学习信号投递、验证回执、D03 反向回归 | 60/60 专项通过 | 关键依据未决隔离的业务阻断流、学习链接统一库、旧学习个案 API 退役 | D01/D02/D03 已完成 | 见 §5 | 控制面 / QA、数据治理 | 待签收（学习链与旧 API 退役待续） |
| M3 | 工作树（未提交） | D04/D05/D06/D07 + 统一工具/五类事实/统一适配/A05–A10 专项回归 | 92/92 + 60/60 + 8/8 + 543/543 + 30/30 通过 | 独立盲测、跨插件业务 E2E、独立签收 | D04/D05/D06/D07 已完成（D07 可选解析器保留） | 见 §5 | Harness 与插件 / 独立 DM、QA | 待签收（独立验收未做） |
| M4 | 工作树（未提交） | 切换/回退合成演练（隔离 PG） | 演练退出码 0；16/16 检查通过 | 独立配对盲测、真实故障注入、QA/临床签署 | — | 见 §5 | 发布负责人 / 质量与临床业务负责人 | 未通过（仅演练证据；未签收） |
| M5 | 工作树（未提交） | RoleLens/Practice Brief、有效期/再验证、补盲队列、去项目化 Job 合成回归 | `unified-m3-acceptance.test.mjs` 9/9 通过（含 A05–A10 等） | 简报接入 Worker 提示、自动调度、冲突工作台、未见方案盲测 | — | 见 §5 | 知识运营与岗位负责人 / 独立专业复核者 | 待签收（部分完成） |
| M6 | 工作树（未提交） | D08 零残留静态反向回归 | `d08-legacy-removed.test.mjs` 7/7 通过 | 跨插件扩展、容量/恢复、全量回归/verify-all、向量评估 | D08 已执行（静态与定向核对） | 见 §5 | 平台与插件负责人 / QA、业务负责人 | 未通过（部分完成） |

未签收不得标记完成。


## 7. 2026-12-28 续作交付

本轮（R8 真实系统训练达标 0.80795、部署/迁移/清理、统一学习链与剩余开发项接线）的实测记录见 [CLINICAL-KNOWLEDGE-V2.1-DELIVERY-20261228.md](CLINICAL-KNOWLEDGE-V2.1-DELIVERY-20261228.md)。

## 8. 2026-12-28 第 3 棒续作交付（R12 真实闭环统一学习链终验）

依据 `docs/CLINICAL-KNOWLEDGE-V2.1-DELIVERY-20261228.md` §5 剩余项继续推进；实际命令输出与证据如下（不跑全量测试/verify-all，遵守用户开发阶段指示）。

### 8.1 真实系统新统一学习链端到端验证（R12）
- 经真实服务（3096/3098/3095、开发库、真实 Worker+模型路由）以自主闭环 `dvp-2021-cp101-r12`（roundNumberOffset=11、maxRounds=1、appVersion 0.3.49）运行完整一轮：生成→评分→学习→激活。
- 终态：`phase=COMPLETED`、`stopReason=TARGET_REACHED`、revision 7、updatedAt `2026-12-27T20:14:29.530Z`；生成工作 `8103d02a-4945-4aa5-8e76-794b95fe14ff`（S1–S6 完成，S3 生成贡献 DEGRADED）；学习工作 `6bae9943-2a9e-4e9e-b204-0b50cded3235`（6 步完成：对照归因→dm-programmer/dm-lead/dbd 捕获→整合→独立复核）。
- 分数（真实，系统评分器）：overallRatio **0.8079466668177007（≥0.80）**；分项 pagePlanCoverage 1 / ruleScaleRatio 0.97334 / typeDistSimilarity 0.95036 / designCoverage 0.77902 / ruleValidRate 0.59221 / codingConsistency 0.92269；对照产物 `4-DVP/comparison/R12/round-R12-full-diff.xlsx`。
- 统一学习链证据：`round-R12-candidates.json` 13 条，全部 `uk-…@1`（统一库 id）；统一库 `knowledge_unified_entries` 161 条（LEGACY_MIGRATION 120 + MANUAL/AUTO_INGEST 41：R9 15 + R10 13 + R12 13，全部 verification 为 VERIFIED；failed 0）；`knowledge_unified_validations` 41/41 PASSED；R12 13 条均带 `source.taskRef.runId`。
- 激活器结果（`learning/R12/round-R12-activation.json`）：candidates 13、activated 7、withheld 6、failed 0、failureCode null；7 条 ENDORSE 候选 outcome=`ALREADY_CONFIRMED`（state ACTIVE、confirmationState VERIFIED——默认确定性验证器已在录入时标 VERIFIED，激活器读回确认后计入激活；未再调用 `/unified/validate`），6 条 CONCERN 候选 `WITHHELD_NOT_ENDORSED`；激活后 `/unified/publish` 成功生成统一发布 **v2**（161 条，created_at `2026-12-27T20:14:29.524Z`）。
- 供稿回执反查（新通道）：`POST /unified/captures/by-run {runId:'fs-56926b0884275648215a8c9d288297ab',pluginId:'dm-dvp'}` → 200、数组长度 13（R12 学习 lead 差异 run）；控制面 `captureReceiptsOf` 已改用该通道。
- 其他统一面实测：`/unified/practice-brief {roleId:'clinical.dm'}` → 200 entries=20、releaseVersion 2、引用均为 `knowledgeId@revision`；`/unified/maintenance` → 200（revalidation 0、priorityGaps 33、conflicts 0）；`/unified/conflicts` → 200 []；audit `KNOWLEDGE_MAINTENANCE` 正常拍（重启后 18:43Z 起）。

### 8.2 真实闭环暴露并修复的系统缺陷（开发→小验证→重建/重启→真实再验）
1. **模板登记（DVP 母本）被旧表清理误删**：旧表清理把 `knowledge_assets`/`knowledge_asset_versions`（部署资产）当旧知识清空 → R9 学习 s2 dbd 捕获 `DIFF_BASELINE_NOT_DELIVERED`、`dm_dvp_status.templateRegistry.state=EMPTY`。修复：从 `.runtime/kb-cleanup-backup-20261228/` 精确恢复 1+1 行（sha 8b483bbb…，sourceProject 2021-CP101）；`/templates/by-sha`(service) 可解析；恢复后 R9 s3/s4/s5 捕获全部成功。
2. **统一捕获 taskRef 丢失**：`unifiedCaptureSafeAbstract` 把 taskRef 放在 ingest `source` 内而 ingest 只读顶层 `taskRef` → 统一条目无来源 Run。修复：移至顶层；新增 `entriesBySourceRun`/`capturesByRun`/HTTP `/unified/captures/by-run`/access `unifiedCapturesByRun`，控制面 `captureReceiptsOf` 迁移到统一库反查，`contribution-evidence` 接受 `DELIVERED` 供稿回执；R10/R12 条目实测带 taskRef、captures-by-run 命中。
3. **学习复核 JSON 契约缺失**：D07 删固定契约后学习模板未给 schema，R9 s7 输出扁平结构 → `CLINICAL_ROLE_JUDGMENT_INVALID:roles`。修复：R10 起 learningGoalTemplate 追加【复核输出格式（clinical-role-judgment/1）】完整结构（roles 数组 + claims[].claim + [ENDORSE] 前缀）；R10 s7 结构通过但验收 `evidence` 逐条 160 字上限过紧（真实输出 74–278 字）→ `clinicalRoleJudgment.ts` evidence/conflicts/openQuestions/suggestedActions 上限由 160/500 放宽到 2000（与 claim 同口径，仍封闭有界）；同步更新 `platform-knowledge/tests/manifest.test.mjs`（删除过期 64 条 claims 上限断言、加 278 字证据接受与 2001 字拒绝断言）。
4. **受试者数据守卫误杀 UAT 编号**：R11 生成 S6 QC 输出含 `UAT-xx` 编号，命中 `SUBJECT_ID_2`（`[A-Z]{2,5}-\d{2,6}`）→ `SUBJECT_DATA_BLOCKED:subject-data-guard`、R11 环 FAILED。修复：`platform-runtime` `KNOWN_METADATA_PREFIXES` 增 `UAT`（与既往 FEC/DY/REV/QC/SS/OPT 误杀收敛同口径，受试者语境仍拦截），补单测；`subject-data-guard.test.ts` 23/23 通过。
- 环历史：R8 COMPLETED(0.80795，旧链切前)；R9 FAILED（s7，见缺陷 3，15 条统一库条目保留）；R10 FAILED（s7，见缺陷 3 上限）；R11 FAILED（生成 S6，见缺陷 4）；**R12 COMPLETED TARGET_REACHED（完整新链）**。

### 8.3 旧代码/旧配置/旧测试收口（第 3 棒）
- activator 死代码与旧配置键清理：删除旧复核驱动（Ed25519 reviewDriverPath 路径）/postRaw/未用 token 变量等；`autonomousLearningLoops[*].activator` 仅保留 `candidatesPathTemplate/activationPathTemplate/knowledgeBaseUrl/serviceTokenEnv`；deployment.json 两环配置同步清理（备份 `.bak-before-v21-r10` / `.bak-before-v21-r12`）；`OPERATOR_CREDENTIAL_MISSING`→`SERVICE_CREDENTIAL_MISSING`；`tests/autonomous-loop-activator.test.ts` 全文重写为统一链用例。
- 插件旧工具删除/统一 schema：dm-dvp 删除 `dm_dvp_knowledge_validate`/`dm_dvp_knowledge_events`；dm-listing 删除 `dm_listing_knowledge_validate`/`dm_listing_knowledge_events`；dm-participants、dm-viz 同（删除 events/validate 工具及对应测试文件）；edc-build 删除 `kernel/learning-case-open.ts`、pickOpener、CaptureRuntime.learningCaseOpen、sourceCaseId。四插件 capture 工具统一：去 sourceCaseId，新增必填 title/topics（manifest taxonomy 主题别名列表），描述改为统一库语义（shared/AUTO_INGEST/DELIVERED/幂等/未知主题拒绝）。
- 旧链测试按统一链改写/删除（定向全过）：dm-dvp 9 文件（3/8/5/1/2/8/1/3/6，删旧学习个案/validate 用例）；dm-participants 14/14 与 dm-viz 12/12（knowledge-learning-chain 重写为统一链业务 E2E，删 knowledge-validate 测试）；dm-listing 3+3+4+8+1+10+3 全过（integration 更新 skill 数 4/0 与统一检索工具断言）；edc-build 7/15/4/5/8/8/4/4 全过。
- 定向测试（最终构建后）：platform-knowledge unified 10 文件 **61/61**；manifest 12/12；platform-control 10 文件 **89/89** + clinical-role-output 8/8；platform-runtime subject-data-guard 23/23；dm-listing integration 3/3。`tsc --noEmit`：platform-knowledge / platform-control / 五插件 全部 0 错误。`check-development-standard` PASSED。

### 8.4 构建/部署/重启/真实浏览器复核
- 构建：platform-knowledge、platform-control、platform-runtime、dm-dvp、dm-listing、dm-participants、dm-viz、edc-build `node build.mjs` 完成（platform-runtime 的 d.ts 步骤因本机 execSync 找不到 `node` 报 PATH 错误，已直接以 `tsc -p tsconfig.build.json`（退出 0）与 esbuild 产物核对补齐）。
- 部署代：`releases/2026-12-27T19-23-12-794Z-c8fc9e05`（dm-dvp 0.3.49 / dm-listing 0.2.19 / dm-participants 0.1.16 / dm-viz 0.1.16 / edc-build 0.1.8；bundleDigest 81361c26d44e；envelope effective e6b0b39807a1）；默认发布指针已切（ec.dvp→0.3.49、ec.listing→0.2.19、ec.participants→0.1.16、ec.viz→0.1.16、ec.build→0.1.8）；worker.patches 含 session-root.patch.yml；catalog 与 worker runtimeBundleDigest 一致。上一代（18-39-41-709Z-c6a41e9b：0.3.48/0.2.18/0.1.15/0.1.15/0.1.7）为本次中间代。
- 服务：Stop→（等待 writer lease 过期）→Start 后 3096=200、3098=200、3095=401；开发库 uk-03/04/05 列已存在（前任已核）。
- 真实浏览器（msedge headless，`.runtime/v21-ui-verify-after-restart.mjs`）：打开工作 f391b9b2 → 主区 242 行、41 行长文本、markers clinical.qc/QC/复核/工具调用 true、console/page error 0；截图 `.runtime/v21-ui-work-after-restart.png`（与运行同源非空白）。
- 数据清理现状（沿用前任并复核）：旧表 learning_cases/learning_proposals/knowledge_revisions/knowledge_feedback 等为 0；仅保留 knowledge_receipts 126、knowledge_receipt_permissions 126、knowledge_audit_anchors 12、knowledge_audit_meta 1667 与本次恢复的 knowledge_assets 1、knowledge_asset_versions 1（部署母本登记，必须保留）。

### 8.5 仍未完成（如实，不得宣称）
- KnowledgeService 内部旧学习个案实现未删除（legacy `learningCaseOpen/learningCases/learningCasesByRun/captureSafeAbstract/capture/captureFromRunEvent/captureFromProjection/proposeFromCase/clinicalPatterns`、`learning-cases.ts`、`pg/store/learning.ts` 仍在；platform-knowledge 约 65 个旧测试文件直接依赖；产品 HTTP/工具面旧入口已删，旧表数据已清 0）。工作台“知识审核”面板仍依赖控制面 `/api/knowledge/review/*` 旧候选通道及 `/acceptance/operator`、`/knowledge/read` 旧通道（未迁移到统一审核面）。`trusted-case-binding.ts`（无生产者仅读路径残留）、`/learning/clinical/open`、`clinical/patterns` 等旧路由仍在。
- `/unified/validate` 在 R12 真实环未被调用（默认验证器录入即 VERIFIED→ALREADY_CONFIRMED）；该端点/激活器 validate 分支由 `autonomous-loop-activator.test.ts`（fake fetch）与 platform-knowledge 统一测试覆盖；未对 120 条 legacy UNVERIFIED 做任何伪造验证。
- M1–M6 独立签收/配对盲测/QA/临床签收、verify-all 全量门禁未跑；未 commit/push。


## 9. 2026-12-28 第 4 棒续作交付：旧学习个案/旧审核链收口与旧表清理

依据 `HANDOFF-CURRENT.md` §4-3 执行用户硬性要求 1 收口；仅做定向验证，不跑全量测试/verify-all。详细文件级记录见 `CLINICAL-KNOWLEDGE-V2.1-DELIVERY-20261228.md` §7。

### 9.1 实测命令与结果
| 执行 | 结果 |
|---|---|
| `node build.mjs`（platform-knowledge/control/workbench、dm-dvp/dm-listing/dm-participants/dm-viz/edc-build） | 8/8 exit 0 |
| `tsc --noEmit`（同 8 包 + platform-runtime/viz/workbook/identity/plugin-client-common） | 全部 exit 0 |
| `node scripts/check-development-standard.mjs` | PASSED（存量 ratchet 提示） |
| isolated-pg `platform-knowledge run-tests tests/unified-learning-capture.test.mjs tests/unified-knowledge.test.mjs` | **21/21** |
| isolated-pg `platform-control run-tests tests/d03-legacy-removed.test.ts tests/progress-recovery-handoff.test.ts tests/knowledge-command-route.test.ts` | **12/12** |
| isolated-pg `platform-control run-tests tests/learning-outbox.test.ts tests/release-withdrawal-consistency.test.ts tests/bootstrap-knowledge-default.test.ts` | **15/16**（1 个既有 D04 陈旧断言，见 delivery §7.5） |
| PG schema 临时库自测（identity→knowledge-schema→schema-ladder→rls-policies→search-indexes→asset-bytes） | 全 OK；旧表=[]；rls ledger tenant=25 |
| `node scripts/workbench-deployment.cjs --out .runtime/deploy-regen-20261228c` + `merge-v21-deploy-20261227b.mjs` | 新代 `2026-12-28T01-00-55-321Z-fc713b89`；bundleDigest `7ecabd5a4eb7`；默认指针切 5 应用 |
| Stop→Start（租约过期后重试） | control3096 up / web3095 up；3096=200、3098=200、3095=401 |
| `.runtime/v21-probe-unified-http.mjs` | captures/by-run 13；practice-brief 20/releaseVersion2；maintenance gaps33/conflicts0；conflicts 0 |
| 旧路由探测（3098 9 条、3096 review/lens 3 条） | 全部 404 / API_ROUTE_NOT_FOUND |
| DB 检查 `ecpknw_40cc06d9f4eddca689af9b3a` | entries 161、validations 41、release max 2；7 张旧表已 DROP 且重启后不存在；余表 72 |
| `.runtime/v21-ui-verify-r13.mjs`（msedge） | 设置页 203 行、知识冲突 true、知识审核 false、旧通道请求 []、/api/knowledge 错误 []；工作 f391b9b2 主区 242 行/41 长文，markers 全 true；截图 `.runtime/v21-ui-settings-r13.png`、`.runtime/v21-ui-work-r13.png`；唯一 console error=既有 `/api/regions/current` 404 |

### 9.2 落盘改动摘要
- platform-knowledge 删除 26 个旧模块 + 86 个旧测试；service/access/http/cordis/scope/authority-cli/pg store/store/profile-correction/core-crud/search/validation/validation-task 清理旧个案/旧候选/旧审核/旧投影/旧隔离/旧分诊实现；pg SQL 三文件 + instance-org ledger 30→25。
- platform-control 删除旧审核路由/服务方法、clinical-review-authority、trusted-case-binding、reviewDelegation 装配与 6 个旧测试；8 个集成测试改用 `tests/synthetic-seed.ts` 夹具。
- platform-workbench 移除设置页旧审核面板与 4 个旧组件文件、API 方法及 5 个旧测试；保留统一知识冲突面板。
- 五插件+edc-build 更新统一捕获提示、dm-dvp 重命名捕获运行上下文 helper、版本升 0.3.50/0.2.20/0.1.17/0.1.17/0.1.9 并重建。
- 旧表清理：备份 `.runtime/kb-cleanup-backup-20261228/v21-drop-old-tables-20261228.json`；DROP 7 张 0 行表（learning_case_decisions/learning_cases/learning_proposals/knowledge_projections/knowledge_revision_holds/knowledge_triage_decisions/learning_budget）；模板资产/审计锚点等保留。
- 运行配置移除 reviewSecurity；deployment.json 备份 `.bak-before-v21-r13`；model-routes/profile patch 备份 `.bak-before-v21-r13`。

### 9.3 仍未完成/未验证（如实）
- 独立签收/盲测/QA/临床签收（M1–M6）、配对评估与向量/重排评估未做；verify-all 未跑；未 commit/push。
- `bootstrap-knowledge-default.test.ts:104` 既有陈旧断言失败（D04 后无发布指针不回退活库快照；与本棒无关）；设置页既有 `/api/regions/current` 404 console 资源错误。
- 根 `scripts/` 仍含旧学习轮次/验收辅助脚本（引用已删旧路由，非产品入口，范围外未清理）；历史模板库不 drop。


## 10. 2026-12-28 第 4 棒追加：逐 sheet ≥80% 口径与验收门

- 依据总控转达用户新强制要求（共享笔记 `user-guidance-20261228-dvp-all-sheets-80-and-no-hardcode.md`）：先落定逐 sheet 口径与门禁（a/b），再进入真实训练达标迭代（c）；全程禁硬编码限制 Harness（不强制工具顺序/不固定答案模板/不人为截断封顶/不写死岗位契约/不改口径伪造）。
- (a) 完成：引擎 others 统计改为覆盖全部非标准 sheet（含治理页）；R12 逐 sheet 实测保存 `.runtime/v21-r12-persheet-metrics.json`：FieldEditChecks 0.9010(PASS)、EditChecks 0.0000、ManualReview 0.0500、Dynamic 0.0000、DVP Approval Form 1.0、Cover 1.0、Version History 0.0000、Sheet2 1.0；overallRatio 参考 0.80743498；未达标 4 sheet。
- (b) 完成：`dvp-scorer.mjs` 返回 `metrics.sheets[] / allSheetsPass / sheetsBelowTarget / perSheetTargetRatio`；控制面闭环 `TARGET_REACHED` 要求 overallRatio 与全部 sheet ≥ targetPerSheetRatio（缺 sheets 不达标）；`config.ts` 允许 `targetPerSheetRatio`；deployment.json 两个 DVP 环设 0.8（备份 `.bak-before-persheet`）；dm-dvp/control build+tsc 通过并重启服务。
- (c) 未开始：待新会话按真实训练迭代修复 EditChecks/ManualReview/Dynamic/Version History 低一致率；详见 delivery §8 与交接 checkpoint。
