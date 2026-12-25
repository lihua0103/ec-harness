# ADR-0015：知识混合检索架构与自动激活裁定

日期：2026-12-21 · 状态：**已实现（Phase 0/1 开发口径），feature flag 默认 off；pgvector 安装、本地模型服务部署与真实基线回填未完成**。依据：[知识库升级计划 v0.3](../KNOWLEDGE-UPGRADE-PLAN-20261221.md) 第 ⑧ 节 D1–D5、[G0 决策登记册决策 8](../ARCH-G0-DECISION-REGISTER-20261204.md)、[架构草案](../AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md)向量红线。

## 1. 背景

知识库升级计划（v0.3）第 ⑧ 节把原 5 条待决项裁定为 D1–D5：embedding/rerank 默认本地/私有部署、pgvector 为主路径带应用层退路、图/时序放 Phase 2 默认关闭、评测只用合成+脱敏数据、回填在线可重入。原 G0 决策登记册决策 8 登记「向量路径待签」；本 ADR 落实该裁定并记录混合检索与自动激活两条主线的实现证据。

## 2. 决定

1. **向量红线（决策 8 取代「待签」口径）**：向量（embedding/ANN）仅作检索增强信号，绝不作为验证或授权依据；检索增强不改变验证/授权权威。授权/版本/撤回仍在中心判定（`AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md:737` 红线原文）。
2. **混合检索**：词法（FTS5 trigram）+ 向量双通道 RRF 融合（k=60 可配置），检索接口与证据快照不变；flag `hybridSearch.enabled` / 环境变量 `KNOWLEDGE_HYBRID_SEARCH_ENABLED` 默认 off，off 时行为与现状完全等价。embedding/rerank 默认本地/私有部署，隐私硬门禁（`allowExternal` + `privacyApprovalRef`）；embedding/rerank 不可用降级词法并标 DEGRADED；目标 PG 无 pgvector 时降级为 PG 表存 embedding + 应用层余弦，能力名降级、同一接口。
3. **自动激活**：候选落库自动触发已安装套件验证，判定仍由套件用例决定（模型不判定）；新增显式风险分级 LOW/MEDIUM/HIGH，仅 LOW 入队自动验证，非 LOW 留 `AUTO_VALIDATION_WITHHELD_RISK` 事件走人工复核；同题名/显式 conflictsWith 命中活跃条目视为冲突嫌疑，留 `KNOWLEDGE_CONFLICT_SUSPECTED` 事件并保持 CANDIDATE。激活审计/撤回：ACTIVE 可经评审操作转 REVOKED/SUPERSEDED/CONFLICT（CAS + previousState 审计），工作台提供撤回/替代/冲突入口。
4. **模型身份与回填**：embedding 以 `model_id + dim + version` 记录，换模型走全量离线重建新版本列再切换；回填为幂等可断点续跑批任务，含进度表与覆盖率校验；评测门禁（golden 召回）通过前不允许打开 hybrid flag。

## 3. 实现证据（2026-12-21 核对）

| 决定 | 证据坐标 |
| --- | --- |
| 向量红线落册 | `docs/ARCH-G0-DECISION-REGISTER-20261204.md:18`（决策 8 状态改「已裁定」） |
| 隐私硬门禁/适配层 | `packages/platform-knowledge/src/embedding/`（config.ts、privacy.ts、http-provider.ts、gate.ts、types.ts） |
| flag 默认 off | `packages/platform-knowledge/src/embedding/config.ts:140`（`KNOWLEDGE_HYBRID_SEARCH_ENABLED` 仅显式为 true 时开启） |
| RRF 融合与能力名 | `packages/platform-knowledge/src/service.ts:255`（`HYBRID_DEFAULT_RRF_K=60`）、`:2117-2118`（1/(k+rank) 计分）、`:242`（`HYBRID_RRF_PGVECTOR`/`HYBRID_RRF_APP_COSINE`）、`:1984`（`retrievalCapability`） |
| 评测门禁 | `packages/platform-knowledge/src/embedding/gate.ts:70`（`hybridSearchGate`） |
| schema v24 | `packages/platform-knowledge/src/store.ts:127`（SCHEMA_VERSION=24）；`pg/knowledge-schema.sql:775`（context_text）、`:783`（knowledge_chunk_embeddings）、`:808`（knowledge_backfill_progress）；pgvector DO 块无扩展跳过 |
| 应用层退路租户隔离 | `packages/platform-knowledge/src/pg/store/corpus.ts:142/192-204`（候选按 (org_id,region) 等值过滤，K-01/K-14 口径） |
| 回填脚本 | `scripts/knowledge-embedding-backfill.mjs` + `scripts/lib/knowledge-backfill/`（backfill-core.cjs、contextual-text.cjs、embedding-client.cjs、pg-chunk-store.cjs） |
| 风险分级 | `packages/platform-knowledge/src/applicability/risk.ts:19-26`（LOW/MEDIUM/HIGH） |
| 非 LOW 暂扣 | `packages/platform-knowledge/src/service.ts:834-837`（`AUTO_VALIDATION_WITHHELD_RISK`） |
| 冲突嫌疑 | `packages/platform-knowledge/src/validation-task.ts:41/189-191`（`findActiveConflicts` → `KNOWLEDGE_CONFLICT_SUSPECTED`，保持 CANDIDATE） |
| 角色化检索 | `packages/platform-knowledge/src/applicability/role-narrowing.ts:5-7`（未覆盖显式降级，不静默失配） |
| 撤回/审计 | `packages/platform-control/src/service.ts:3317`（`setKnowledgeReviewCandidateState`）、`packages/platform-control/src/http.ts:1325`（`POST /api/knowledge/review/candidates/state` 代理） |
| 反馈账 | `packages/platform-knowledge/src/http.ts:551-565`（`POST /knowledge/feedback` → `recordFeedback`） |
| dm-dvp 引用强制 | `plugins/dm-dvp/src/index.ts:811-817`（`KNOWLEDGE_REF_REQUIRED`，`DVP_KNOWLEDGE_REF_ENFORCEMENT=off` 显式关闭） |
| ACTIVE 增量双写 | `packages/platform-knowledge/src/service.ts:2305/2341-2355/3731`（`embedKnowledgeRevision`/`scheduleRecordEmbedding`，失败 `EMBEDDING_DUAL_WRITE_DEGRADED`） |

## 4. 后果

- 正面：检索质量有可评测的升级通道（golden 召回门禁 + 基线文档 `docs/KNOWLEDGE-EVAL-BASELINE-20261221.md`）；候选不再永久滞留，误激活可撤回且历史保留；词法通路全程保留，flag off 等价现状，风险可回退。
- 约束：向量永远不进验证/授权判定链；任何外部 embedding 通道须脱敏 + 数据分级审批，且不得成为默认；换模型须全量离线重建，不回写旧索引。
- 未完成（不阻塞 flag off 现状）：pgvector Windows 构建安装、本地 embedding/rerank 模型服务部署、真实基线数值回填（待隔离 PG runner）、`verify-all` 最终门禁未跑、Phase 2（图/时序、agentic 检索、enterprise-workbench 知识页面）未开始。

## 5. 验收对应

- 决策 8 状态由「待签」改为「已裁定（2026-12-21）：仅检索增强、不改变验证/授权权威；岗位签署仍待」，落点即本 ADR。
- 实施状态逐项清单见 [知识库升级实施状态](../KNOWLEDGE-UPGRADE-IMPLEMENTATION-STATUS-20261221.md)。
