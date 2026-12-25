# 知识库升级实施状态（2026-12-21）

依据：[知识库升级计划 v0.3](KNOWLEDGE-UPGRADE-PLAN-20261221.md) 第 ⑧ 节 D1–D5 与第 ⑦ 节改动面。本文记录 Phase 0/1 当日开发完成口径，所有坐标为 2026-12-21 源码核对；不改代码。

状态图例：**已完成**（实现+测试取证齐）· **部分完成**（实现取证齐、外部前置未落）· **未开始**。

## Phase 0 实施状态

| 事项 | 实现文件 | 测试 | 口径 | 未完成项 |
| --- | --- | --- | --- | --- |
| P0 跨租户检索修复（K-01/K-14） | `packages/platform-knowledge/src/pg/store/search.ts:121-139`（正文查询 org_id/region + 终表 JOIN 按 (org_id,region) 身份钉住）；`src/pg/store/corpus.ts:142/192-204`（应用层余弦候选租户等值过滤） | 既有 pg-store 测试 | 租户过滤前置、NULL 遗留行同语义钉住 | 无（向量通道上线前须重跑跨租户回归） |
| golden set 外置 | `fixtures/knowledge/golden-set-20261221.json`（14 条合成记录 + 14 条用例；租户 alpha/beta、项目 kb-golden-project-1/2、角色 3、场景 4；类别 recall/no-match/cross-tenant/misleading/outdated/conflict） | `scripts/lib/knowledge-recall-eval/golden-file.test.mjs` | 合成+脱敏（D4），登记来源版本 | 无（基线数值已回填，见下） |
| 专用召回评测 | `scripts/knowledge-recall-eval.mjs` + `scripts/lib/knowledge-recall-eval/core.mjs`（`core.test.mjs`）；口径/基线/门禁 `docs/KNOWLEDGE-EVAL-BASELINE-20261221.md` | 同左 | 评测不过禁开 hybrid flag（`embedding/gate.ts:70` `hybridSearchGate`） | 无（**基线数值已回填**：2026-12-22 00:18 隔离 PG 实测，Recall@5/MRR/nDCG@5/safetyPassRate/groundednessRate=1、conflictExposureRate=0，gate pass=true、provisional=true；报告 `docs/KNOWLEDGE-EVAL-BASELINE-20261221.report.json`、基线 `fixtures/knowledge/knowledge-recall-baseline-20261221.json`） |
| 自动验证/激活 | 风险分级 `src/applicability/risk.ts:19-26`（LOW/MEDIUM/HIGH，仅 LOW 入队，非 LOW 留 `AUTO_VALIDATION_WITHHELD_RISK`，`service.ts:834-837`）；冲突嫌疑 `src/validation-task.ts:41/189-191`（`findActiveConflicts` → `KNOWLEDGE_CONFLICT_SUSPECTED` 保持 CANDIDATE）；角色化检索 `SearchOptions.roleId` + `src/applicability/role-narrowing.ts`（未覆盖显式降级标记）；kind 不再恒 technical_method（edc_method 等由 edcTags）；cordis 已注册 auto validator | validation-task 既有套件 | 判定仍由套件用例决定，模型不判定 | 无 |
| 激活审计/撤回视图 | 工作台 `packages/platform-workbench/src/client/knowledge-review.tsx`（撤回/替代/冲突按钮+审计区）；知识 api `setKnowledgeReviewCandidateState`；控制面代理 `POST /api/knowledge/review/candidates/state`（`platform-control/src/http.ts:1325`、`service.ts:3317`）；知识后端 ACTIVE→REVOKED/SUPERSEDED/CONFLICT（CAS+previousState 审计） | 既有评审面测试 | 激活/撤回全落审计事件，误激活可标撤回且历史保留 | 无 |
| 反馈账 | `POST /knowledge/feedback` 路由（`platform-knowledge/src/http.ts:551-565` → `recordFeedback`）；dm-dvp `dm_dvp_methods` 写 RETRIEVED（带 runId）、`dm_dvp_materialize_card` 写 USED；cordis/consume 三拓扑 recordFeedback 透传盖章租户 | 既有消费面测试 | 引用与使用事实可对账 | 无 |
| dm-dvp 引用强制 | `plugins/dm-dvp/src/index.ts:811-817`（6 个场景族默认强制 `KNOWLEDGE_REF_REQUIRED`；`DVP_KNOWLEDGE_REF_ENFORCEMENT=off` 显式关闭，模型不可自行绕过） | 插件既有测试 | 默认失败关闭 | 场景枚举遗漏需回归关注 |

## Phase 1 实施状态

| 事项 | 实现文件 | 测试 | 口径 | 未完成项 |
| --- | --- | --- | --- | --- |
| embedding/rerank 适配层 | `packages/platform-knowledge/src/embedding/`（config/privacy/http-provider/gate/types/index）；隐私硬门禁 allowExternal+privacyApprovalRef；超时/重试/DEGRADED；model_id+dim+version | 适配层单测 | 本地/私有默认，不调外部云 API 传知识正文（D1）；外部通道仅脱敏+审批后可选 | 本地模型服务未部署 |
| schema v24 | `packages/platform-knowledge/pg/knowledge-schema.sql:775`（context_text）、`:783`（knowledge_chunk_embeddings）、`:808`（knowledge_backfill_progress）；`src/store.ts:127` SCHEMA_VERSION=24；pgvector DO 块无扩展跳过；RLS 登记新表 | pg-store-target 既有套件 | 纯加法迁移，ADD COLUMN IF NOT EXISTS 模式 | pgvector 扩展未装（DO 块静默跳过） |
| 历史回填 | `scripts/knowledge-embedding-backfill.mjs` + `scripts/lib/knowledge-backfill/`（backfill-core/contextual-text/embedding-client/pg-chunk-store；`backfill-core.test.mjs`）；幂等/断点/重试/覆盖率，支持 `--source revisions` | backfill-core.test.mjs | 在线、低峰、可重入，无需停机（D5） | 需 embedding 服务就绪后实跑 |
| 混合检索 | `src/service.ts` search()：flag `hybridSearch.enabled` / `KNOWLEDGE_HYBRID_SEARCH_ENABLED` 默认 off（`embedding/config.ts:140`；off 等价现状）；on 时词法+向量 RRF(k=60，`service.ts:255/2117`)、可选 rerank、租户/scope 预过滤、降级 DEGRADED、`retrievalCapability()`（`:1984`）、结果元数据 hybrid/degraded/searchMode（`:242`） | service 既有套件 | 检索接口与证据快照不变；无 pgvector 时应用层余弦退路（能力名降级） | 基线门禁通过前不开启 flag |
| 评测门禁 | `src/embedding/gate.ts:70` `hybridSearchGate`（`service.ts:282` 接线） | gate 单测 | golden/召回门禁不过即禁 flag，纳入 verify-all | 门禁已随基线回填生效（基线 gate pass=true，2026-12-22）；阈值定稿与 verify-all 接线待 Phase 1 |
| ACTIVE 修订 embedding 增量双写 | 验收激活钩子 `embedKnowledgeRevision`（`service.ts:2305`）/`scheduleRecordEmbedding`（`:2341-2355`），激活路径接线 `:3731`；失败落 `EMBEDDING_DUAL_WRITE_DEGRADED` 事件（可显式重试） | 既有激活套件 | 新 chunk 写入即算 embedding，失败入重试并标 DEGRADED | 依赖 embedding 服务就绪 |

## 未开始 / 待办

- **Phase 2 全部未开始**（可选）：轻量图/时序层、受控 agentic 多轮检索（默认关闭 flag，评测收益为正向才开启）、enterprise-workbench 知识库页面挂载。
- pgvector Windows 构建安装（D2 三步：vector.dll → `create extension if not exists vector` → 部署镜像重放 ladder）。
- 本地 embedding/rerank 模型服务部署（bge-m3 级 embedding + bge-reranker 级 cross-encoder，本地 HTTP/ONNX；Ollama 已装未运行，仅可选承载）。
- **基线数值回填：已完成**（2026-12-22 00:18 隔离 PG 实测：Recall@5/MRR/nDCG@5/safetyPassRate/groundednessRate=1、conflictExposureRate=0，gate pass=true、provisional=true，mrrMin=0.6 为 provisional 校准值；报告 `docs/KNOWLEDGE-EVAL-BASELINE-20261221.report.json`，基线 `fixtures/knowledge/knowledge-recall-baseline-20261221.json`，口径见 `docs/KNOWLEDGE-EVAL-BASELINE-20261221.md` §4）。
- **最终 `verify-all` 未跑**（重门禁串行约束，本次仅文档任务不触发）。
