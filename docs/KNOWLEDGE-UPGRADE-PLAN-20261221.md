# 知识库升级方案与改动面（评审稿）

- 版本：v0.3 裁定稿 · 2026-12-21 · 评审意见已合入（详见第 ⑪ 节）+ 5 项待决已裁定（见第 ⑧ 节 D1-D5）
- 评审状态：v0.3 已裁定，待实施
- 日期：2026-12-21
- 范围：仅方案与改动面，未改代码
- 事实口径：全部现状事实与 `文件:行号` 均取自仓库取证与既有文档（见第 ⑩ 节证据索引），本稿不复测、不新增指标数字；外部前沿仅作方向对标，来源见第 ④ 节。

## ① 评审摘要与结论

**总判定：不是推倒重来级的架构错误。** 治理内核——PG 单一权威存储（30 张表，`packages/platform-knowledge/pg/knowledge-schema.sql:7-396`）、知识状态机、证据/审计链、多租户 scope——设计是成立的，应当保留并在此基础上做加法式演进。

现状归纳为**三处架构级短板**：

1. **词面检索、无语义通道。** 检索完全建立在 pg_trgm 词面匹配上（`packages/platform-knowledge/pg/search-indexes.sql:16,64-65`），同义改述、临床口语化提问无法命中；排序仅按 `char_length(body)` 长度优先（`packages/platform-knowledge/src/pg/store/search.ts:4-5`），与相关性无关。
2. **K-01/K-02 学习闭环断裂 + 冻结摘要绑定。** 自动验证/激活链路存在但未贯通（详见第 ② 节），候选知识无法依靠自身质量走完 CANDIDATE → ACTIVE，绑定依赖冻结摘要。
3. **候选可见性与绑定面过窄。** 检索默认只读 ACTIVE（`packages/platform-knowledge/src/service.ts:1579`），候选对消费方不可见；绑定失败直接抛 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`，缺降级路径。

另有**三个非架构缺口**（属工程执行问题，不动架构也能补）：

- 评测未跑、无基线：真实模型 B/K 评测 NOT_RUN（`docs/DEV-D35-KNOWLEDGE-GOVERNANCE.md:248`、`docs/DEV-D29-KNOWLEDGE-TRAINING-ACCEPTANCE-20261203.md:84`），历史 R1 71.38 / R2 74.80 / R3 53.54 口径失真、R3 回退根因未定；
- 闭环未自动化：ACCEPT 流程人工阻塞（2026-12-16 复测仍阻塞，`docs/DSH-PLATFORM-NEW-ARCHITECTURE-20261216.md:458`）；
- 检索无强制门禁、反馈账无生产写入方。

**外加一条必须先修的 P0 安全缺陷：PG 全文检索跨租户泄漏（`docs/CODE-REVIEW-20261221.md:306`）。** 任何检索能力升级（尤其引入向量通道）之前必须先堵住租户边界，否则语义检索会放大泄漏面。

**结论：按第 ⑥ 节三期推进。** Phase 0 止血与建基线，Phase 1 混合检索（pgvector + embedding/rerank），Phase 2 深化（轻量时序图、受控 agentic 检索、工作台知识库页）。全程仅加法式迁移 + feature flag 灰度，不动 `upstream/`、不动权限。

## ② 现状基线

### 2.1 存储与版本

- 主包：`packages/platform-knowledge`。
- PG 单一权威存储，30 张表：`packages/platform-knowledge/pg/knowledge-schema.sql:7-396`。
- SCHEMA_VERSION = 23：`packages/platform-knowledge/src/store.ts:122`。

关键表坐标（均在 `packages/platform-knowledge/pg/knowledge-schema.sql`）：

| 表 | 行号 | 用途归属 |
| --- | --- | --- |
| knowledge_revisions | :7 | 版本/修订 |
| knowledge_events | :15 | 事件审计 |
| knowledge_validations | :31 | 验证记录 |
| knowledge_receipts | :53 | 回执 |
| knowledge_chunks | :167 | 分块正文 |
| learning_cases | :236 | 学习案例 |
| learning_case_decisions | :257 | 案例裁决 |
| learning_proposals | :282 | 学习提案 |
| knowledge_releases | :301 | 发布 |
| knowledge_runtime_flag_events | :386 | 运行时开关事件 |

### 2.2 检索现状（词面 FTS）

- 索引：pg_trgm 词面 FTS（`packages/platform-knowledge/pg/search-indexes.sql:16,64-65`），唯一启用扩展为 pg_trgm（`search-indexes.sql:17`）。
- 匹配实现：单字走 `body_chars @>`、双字走 `body_bigrams @>`、三字及以上走 `body ILIKE`（`packages/platform-knowledge/src/pg/store/corpus.ts:17-19`）。
- 排序：按 `char_length(body)` 长度优先（`packages/platform-knowledge/src/pg/store/search.ts:4-5`）。
- 能力名声明：`'FTS5_TRIGRAM' | 'SCOPED_UNICODE_SUBSTRING'`（`packages/platform-knowledge/src/service.ts:1521`），其中 FTS5 为 SQLite 遗留命名。
- 入口与接线：`search()` 在 `packages/platform-knowledge/src/service.ts:1564`；接线于 `packages/platform-control/src/cordis.ts:988/1023` 与 `packages/platform-knowledge/src/service.ts:1598-1600`。

### 2.3 向量能力：缺失

- 全仓无 pgvector、无 vector 列、无 embedding 代码、无 embedding provider。
- 模型配置唯一源 `.runtime/model-routes.json`，providers 目前只有对话模型（openai-completions @ qiyovo.com:3000）；`knowledge` 键是 ADR-0005 知识管线配置，不是 embedding 配置。

### 2.4 学习/验证/激活现状

- 泵与链路：`validation-task.ts:1-8` 泵、`auto-validation.ts:17,155`、`triage/learning-triage.ts`。
- v0.2 补充坐标：`service.ts:940` 定义 `registerValidatorFactory`、`:948` 重名抛 `KNOWLEDGE_VALIDATOR_ALREADY_REGISTERED`、`:990` `autoValidatorIds`、`:670-676` 候选同事务 `approvedValidators`+`enqueueValidationTask`；泵 `validation-task.ts:123-193`（`:138` suiteFor、`:139` `KNOWLEDGE_VALIDATOR_NOT_REGISTERED`）；装配层 `cordis.ts`/`bootstrap.ts`/`index.ts` 均无 `registerValidatorFactory` 调用（grep 0 命中，未接线）；调度 `scheduler.ts:206` `drainKnowledgeValidation` 实现于 `learning/knowledge-capture.ts:311`。
- 缺陷 K-01/K-02/K-05 仍开：`docs/KNOWLEDGE-ARCHITECTURE-DEFECTS-20261204.md:11-21`。
- 2026-12-16 复测 ACCEPT 仍阻塞：`docs/DSH-PLATFORM-NEW-ARCHITECTURE-20261216.md:458`。
- 知识 `kind` 恒为 `technical_method`：`packages/platform-knowledge/src/service.ts:695-700`。

### 2.5 角色维度

- 学习表角色列已存在 `role_id/scenario/role_version`（`ensure-learning-role-columns.ts:20,28`）；schema 坐标（均在 `knowledge-schema.sql`）：learning_cases role_id:246、role_version:248、索引 lc_role:279，learning_proposals role_id:291、索引 lp_role:298；knowledge_events:15、knowledge_revisions:7、knowledge_chunks:167 无 role 列。
- 学习 INSERT：`src/pg/store/learning.ts:39`（learning_cases 16 列含 role_id/scenario/role_version）、`:238`（learning_proposals 12 列含 role_id）；`profile-correction.ts:65` 也 INSERT learning_cases（role 三元填 NULL）。
- capture 上下文白名单：`packages/platform-knowledge/src/service.ts:534-535`（pluginId/orgId/region/projectId/roleId/scenario/roleVersion 七键），键校验 `:543-544`；捕获指纹 `:568-588`（v3 已含 roleId/scenario/roleVersion）；`http.ts:244-257` 与 `http.ts:401-406` raw 键白名单同七键（orgId/region 越权抛 KNOWLEDGE_SCOPE_ESCALATION）。
- 但检索 applicability 仅按 edc/project 过滤、无 role 维度（2026-12-18 取证）——角色列与检索过滤断链。

### 2.6 可见性与消费

- 检索默认只读 ACTIVE（`packages/platform-knowledge/src/service.ts:1579`），候选不可见。
- 绑定失败抛 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`。
- dm-dvp 知识引用为可选：`plugins/dm-dvp/src/index.ts:741`。
- 反馈账无生产写入方（检索质量闭环缺数据来源）。

### 2.7 数据快照（2026-12-19）

- ACTIVE 8 条（其中 5 条为脚本注入）。
- CANDIDATE 23 条，全部为种子数据。
- 81 个案中 73 条 PENDING。

### 2.8 评测现状

- 真实模型 B/K 评测 NOT_RUN：`docs/DEV-D35-KNOWLEDGE-GOVERNANCE.md:248`、`docs/DEV-D29-KNOWLEDGE-TRAINING-ACCEPTANCE-20261203.md:84`。
- 历史 R1 71.38 / R2 74.80 / R3 53.54，口径失真；R3 回退根因未定。
- 既有脚本：`scripts/knowledge-retrieval-benchmark.mjs`、`scripts/retrieval-benchmark-core.test.mjs`、`scripts/verify-knowledge-golden.mjs`、`scripts/verify-knowledge-coverage.mjs`、`scripts/knowledge-loop-acceptance.mjs`、`scripts/knowledge-accept.mjs`。
- 脚本实况（v0.2 补）：`scripts/knowledge-retrieval-benchmark.mjs` 语料为脚本内合成（`:100` buildCorpus、`:135` topics 'synthetic-retrieval'、`:262` loadCorpusIntoPg 临时 PG），无独立 golden 数据集输入、为端到端延迟基准；`scripts/verify-knowledge-golden.mjs:9-10` 跑 `packages/platform-knowledge/tests/golden.test.mjs`，种子内联 `:57-62`（golden-a/golden-b），`:6-7` 注释称各插件 goldenSet 在 `plugins/*/knowledge/manifest.json`（未核实存在）。

### 2.9 安全

- P0：PG 全文检索跨租户泄漏（`docs/CODE-REVIEW-20261221.md:306`）。

### 2.10 HTTP 与 UI 面

- HTTP 路由表 ROUTES：`packages/platform-knowledge/src/http.ts:385`；已挂 `/review/`:1315、`/learning/`:1405/:1666、`/acceptance/operator`:679、`/lens/read`:854。
- 工作台：`apps/enterprise-workbench/src` 无知识页面（仅 api/app/picker/refresh-scheduler/state 等 .mjs 文件；全目录 grep knowledge 0 命中）。
- 挂载点（platform-workbench）：`WorkbenchPage.tsx:152` import KnowledgeReviewPanel、`:4927` 渲染、`:4068-4069` KnowledgeBasisCard/KnowledgeCitationsCard。
- 现有组件：`packages/platform-workbench/src/client` 5 个 knowledge 文件（knowledge-citations-card.tsx、knowledge-evidence.ts、knowledge-lens-result.tsx、knowledge-review.tsx、knowledge-states.ts）；`knowledge-review.tsx:1-13` 只读评审面 + 操作者验收命令；另有 view-models/knowledge-citation.ts。

## ③ 根因判定：架构级 vs 非架构

| 编号 | 问题 | 判定 | 说明 |
| --- | --- | --- | --- |
| A1 | 词面检索无语义通道（2.2、2.3） | **架构级** | 只有 pg_trgm 一条召回通道，检索层缺向量/语义召回位；需扩层，不是改参数 |
| A2 | K-01/K-02 闭环断裂 + 冻结摘要绑定（2.4） | **架构级** | 状态机各环节数据通路在，但激活判定与绑定契约设计上依赖冻结摘要，链路结构性断裂 |
| A3 | 候选可见性/绑定面过窄（2.6） | **架构级** | 只读 ACTIVE + 绑定硬失败，检索与消费层的可见性模型需重定义 |
| N1 | 评测未跑、无基线、口径失真（2.8） | 非架构 | 脚本齐备（六个既有脚本），缺执行与 golden 基线，属工程执行 |
| N2 | 闭环未自动化（2.4） | 非架构 | 泵与 triage 已在，ACCEPT 阻塞属流程/开关问题，用户已裁定落库自动触发验证并自动 ACTIVE（2026-12-21） |
| N3 | 检索无强制门禁、反馈账无写入方（2.6） | 非架构 | 需补写入方与门禁策略，不动存储/检索架构 |
| S0 | P0 跨租户泄漏（2.9） | 安全缺陷 | **必须最先修**，且是 Phase 1 向量检索的前置条件 |

治理内核（PG 单一权威、状态机、证据/审计、多租户）**保留不换**。

## ④ 外部前沿对标（2025-2026）

来源：GitHub 仓库页、Anthropic 官网、ima.qq.com（腾讯 ima 官网）。仅作方向对标；除 Anthropic Contextual Retrieval 外不逐一引用具体数字。

| 方向 | 代表 | 核心机制 | 对本平台的取舍 |
| --- | --- | --- | --- |
| Contextual Retrieval | Anthropic | 上下文增强分块 + BM25 + 向量 + rerank；top-20 检索失败率 5.7% → 3.7%（上下文嵌入）→ 2.9%（+上下文 BM25）→ 1.9%（+rerank），累计降 67% | Phase 1 直接采纳其分层：词法保留（对位 BM25）+ 向量 + rerank + contextual chunking |
| GraphRAG | microsoft/graphrag | LLM 从非结构化文本抽取图，用图形成定向上下文；索引成本高、宜从小规模开始 | 图层成本高，Phase 2 再议，且只对高价值子域 |
| LightRAG | HKUDS/LightRAG | 知识图谱 + 向量双层、local/global/hybrid/mix 查询、增量更新与按文档删除、不依赖社区报告、成本低于 GraphRAG | Phase 2 轻量时序图的首选思路 |
| Graphiti | getzep/graphiti | AI agent 的时序上下文图，episode 增量写入、事实带有效期与来源、混合检索（语义嵌入 + BM25 + 图遍历） | 时序与有效期模型对临床经验沉淀有参考价值，Phase 2 |
| Mem0 | mem0ai/mem0 | 智能体记忆层：单次 ADD-only 抽取、记忆累积不被覆盖、多信号检索（语义 + BM25 + 实体匹配）、时间感知 | 学习闭环的抽取/累积策略参考，不整层引入 |
| Agentic RAG | Self-RAG / CRAG / ReAct 式迭代检索、Deep Research 类多轮规划 | 迭代检索与多轮规划（生态参考，不逐一给数字） | Phase 2 受控多轮检索的方向参考，需门禁约束 |
| ima（腾讯，ima.qq.com） | 腾讯 AI 知识管家 | 页面自称「腾讯AI知识管家」，有知识库/发现广场/问答历史入口 | **仅作产品形态参考**：封闭 SaaS，公开页面无 API/私有化/审计信息，不能作平台底座 |
| 其他生态 | RAPTOR（层次摘要）、RAGAS（评测）、Agent Skills/MCP（程序性知识打包） | 摘要分层 / 检索评测 / 技能化封装 | RAGAS 思路进评测层；Skills/MCP 进 Phase 2 技能化封装 |

## ⑤ 目标架构

五层分层，治理内核不动，检索与学习两条线扩展：

**① 检索层（Phase 1 主体）**

```
scope/租户预过滤（先于一切召回，堵 P0）
  → 词法召回（保留现有 bigram GIN）
  → 向量召回（pgvector 新通道）
  → RRF / 加权融合
  → rerank
  → 证据/引用输出
```

- embedding/rerank 不可用时降级为纯词法并标记 DEGRADED；未命中如实返回零，不回退到模糊放行。
- 租户/scope 预过滤是硬前置，两条召回通道都必须在过滤后的集合内计算。

**② 学习/激活层（Phase 0 主体）**

- 候选自带 claims / syntheticCases + 动态绑定验收套件 + 落库自动触发验证（用户 2026-12-21 已裁定自动 ACTIVE）。
- 角色维度贯通 capture → validate → accept → 检索过滤，补齐 2.5 节断链。
- 取代冻结摘要绑定（A2）。

**③ 评测层（Phase 0 建立）**

- golden set + 语义召回指标 + 任务收益指标 + 检索门禁：评测不过门禁不得启用新检索通道。

**④ 知识加工层（Phase 2 可选）**

- 轻量时序图（LightRAG/Graphiti 思路），只对高价值临床方法/角色经验建图，不全量建图，控制索引成本。

**⑤ 消费层（Phase 2 主体）**

- 工作台知识库页面 + 完整管理/评审/引用能力，替代当前仅只读评审面的现状（2.10）。

## ⑥ 分期路线与验收口径

### Phase 0：止血与基线

| 事项 | 内容 | 验收口径 | 命令/退出码/证据（文件:行号） | 独立验收 |
| --- | --- | --- | --- | --- |
| P0 修复 | 检索 SQL 前置租户/scope 过滤 + 回归测试（对应 `docs/CODE-REVIEW-20261221.md:306`） | 跨租户回归测试通过；构造跨租户查询零命中 | 回归用例随修复提交；记录命令 + 退出码 0 + 用例文件:行号 | 非实现者复核 |
| B/K 评测与 golden set | 先定义 B/K 指标口径与 golden set 构建方式（脱敏/合成来源、标注规则、规模、租户/角色覆盖、入库格式，登记来源版本，QA-1/医统-5）；专用召回评测脚本与端到端延迟基准（`scripts/knowledge-retrieval-benchmark.mjs`）分开，不混用口径；评测层补 groundedness/引用可追溯/安全性用例：冲突知识、过时知识、诱导性提问、跨租户用例、降级/拒答（医统-3） | B/K 评测从 NOT_RUN 变为有产出；golden 基线数值入库；门禁阈值入库 | 专用召回评测脚本命令 + 退出码 0 + 基线/阈值入库记录文件:行号 | 非实现者复核 |
| K-01/02/05 自动激活 | 补装配层 `registerValidatorFactory` 接线；自动激活仅限低风险技术类，高风险医学/统计知识走人工复核边界（医统-1）；内置新旧知识冲突检测、一键撤回、有效期与版本标记；自动 ACTIVE/DEGRADED/flag 切换全部落 `knowledge_events`/`knowledge_runtime_flag_events` 且可查询（QA-3）；补并发写、自动 ACTIVE 并发冲突、回填中断一致性、重复落库幂等用例（QA-2） | 落库自动触发验证、自动 ACTIVE（用户 2026-12-21 裁定）；检索过滤含 role 维度；正反例：同查询不同 role_id 结果可区分，未覆盖角色显式降级为不过滤并标记（产品-3）；并发/幂等/中断恢复用例通过 | 用例命令 + 退出码 0 + 审计事件查询记录文件:行号 | 非实现者复核 |
| 激活审计/撤回视图 | 最小激活审计/撤回视图，复用 `/review/` 路由（`http.ts:1315`）与 `knowledge-review.tsx`（产品-1） | 误激活可标撤回/替代；引用方可见；历史保留 | 视图操作 + 审计事件查询记录文件:行号 | 非实现者复核 |
| 反馈账 | 补生产写入方，明确写入路径与断言（产品-5） | dm-dvp 业务检索产生含 runId 的反馈记录；抽样计数>0 | 抽样查询命令 + 输出计数 + 记录文件:行号 | 非实现者复核 |
| dm-dvp 引用 | 按场景强制（现为可选，`plugins/dm-dvp/src/index.ts:741`） | 强制引用按场景生效 | 验收命令 + 退出码 0 + 证据文件:行号 | 非实现者复核 |

**出口条件**：golden 基线数值入库 + 门禁阈值入库 + 每项验收记录「命令/退出码/证据 文件:行号」并经独立验收确认，方可进入 Phase 1（QA-6/产品-4）。Phase 1 语义召回指标与门禁阈值以本阶段入库数值为准，本稿不预设数字。

### Phase 1：混合检索

**Phase 1 前置（v0.3 已裁定，见第 ⑧ 节 D1/D2）**：

1. pgvector 三步（D2）：本机 PG18 安装 pgvector Windows 构建（vector.dll 放入 `C:/Program Files/PostgreSQL/18/lib`）→ SQL 加 `create extension if not exists vector`（改 `search-indexes.sql` 或新增 ladder 版本，走 schema_migrations）→ 部署镜像换含 pgvector 的 postgres 基础镜像并重放 ladder；目标 PG 装不上扩展时走应用层向量退路（D2），不阻塞 Phase 0。
2. 本地 embedding/rerank 服务（D1）：bge-m3 或同级中文模型（本地 HTTP/ONNX）+ 本地 cross-encoder（bge-reranker 级）；Ollama 本机已装未运行（11434 拒连）为现状，不作为依赖前提，仅可作可选承载。
3. 脱敏门禁：deid-service（本地 http://localhost:8088）与数据分级审批完成后，方可评估任何外部通道；外部通道仅在审批后作为可选，不得成为默认（D1）。

| 事项 | 内容 | 验收口径 | 命令/退出码/证据（文件:行号） | 独立验收 |
| --- | --- | --- | --- | --- |
| pgvector | 前置三步（D2）+ 新 embedding 表 + 向量索引 | 迁移 ladder 完整、版本递增 | 迁移命令 + 退出码 0 + ladder 文件:行号 | 非实现者复核 |
| embedding/rerank | 本地模型服务（D1：bge-m3 级 embedding + bge-reranker 级 rerank，不写死供应商）+ 新增适配层 + 配置进 `.runtime/model-routes.json`；模型以 `model_id + dim + version` 记录 | 适配可替换供应商；无 rerank 时降级并在快照标 DEGRADED | 适配层测试命令 + 退出码 0 + 证据文件:行号 | 非实现者复核 |
| 隐私硬门禁 | embedding/rerank 外呼前置硬门禁：数据分级、入向量前脱敏/最小化、禁真实患者/项目敏感数据出域；已裁定默认本地/私有部署、不调用外部云 API 传知识正文，外部通道仅脱敏 + 数据分级审批后作可选（D1，产品-2/医统-2） | 隐私评审通过为通道联调前置条件，未过不接外呼 | 评审记录 + 脱敏规则文件:行号 | 非实现者复核 |
| contextual chunking | 上下文增强分块 + 存量回填 | 回填任务可重跑；回填中断恢复与重复落库幂等用例通过（QA-2） | 回填重跑命令 + 退出码 0 + 证据文件:行号 | 非实现者复核 |
| 降级与灰度 | 词法降级 + DEGRADED 标记 + feature flag；embedding 超时阈值、部分失败、重试策略；无 pgvector 环境降级矩阵（QA-4） | flag 关闭时行为与现状一致；环境矩阵逐格验收通过 | 矩阵逐格记录 + 命令退出码 | 非实现者复核 |
| 评测门禁接线 | 回归门禁纳入 verify-all，评测不过即禁 flag（QA-5） | verify-all 含知识检索门禁，失败即禁 flag | verify-all 命令 + 退出码 + flag 状态记录 | 非实现者复核 |
| 指标 | 语义召回指标、任务收益指标 | **指标定义在 Phase 0 基线建立后确定，目标值待基线数据定，本稿不预设数字** | 门禁评测命令 + 退出码 0 + 基线对照记录 | 非实现者复核 |

### Phase 2：深化（可选，按 Phase 1 结果决策）

- 轻量时序图（D3）：LightRAG/Graphiti 思路，仅对高价值临床方法/角色经验（valid_from/valid_to + 来源），不做全量抽取；默认关闭（flag），评测收益为正向才开启。
- 受控 agentic 多轮检索（D3）：带门禁的迭代检索，限轮数、必须产出证据快照、不得改变「未命中如实为零」与 scope 规则；默认关闭（flag），评测收益为正向才开启。
- 工作台知识库页：升级 `knowledge-review.tsx` 并挂载到 `apps/enterprise-workbench`。
- 技能化封装：Agent Skills/MCP 思路打包程序性知识。
- kind/applicability 分类学：以 ADR 定义 kind 与 applicability 分类学，并与角色标准映射对齐（医统-4）。
- 各项验收沿用第 ⑥ 节 Phase 0 表的证据格式（命令/退出码/证据 文件:行号 + 独立验收）。

## ⑦ 改动面清单

| 模块 | 文件/坐标 | 改动 | 风险 |
| --- | --- | --- | --- |
| 检索/存储 | `packages/platform-knowledge/pg/knowledge-schema.sql`（新增 embedding 表） | 新表 + 迁移 | 版本迁移失败 |
| 检索/存储 | `packages/platform-knowledge/pg/search-indexes.sql` | 向量索引 | 索引重建窗口 |
| 检索/存储 | PG 环境：`C:/Program Files/PostgreSQL/18/lib`（现仅 `pg_trgm.dll`）、部署镜像 | pgvector 前置三步（D2）：vector.dll 安装、`create extension if not exists vector`、镜像换含 pgvector 基础镜像并重放 ladder | 扩展不可用→应用层向量退路（能力名降级、同一接口） |
| 检索/存储 | `pg/schema-ladder.sql:20`（schema_migrations 迁移记账）；`packages/platform-knowledge/tests/pg-store-target.test.mjs:258`（套用顺序 knowledge-schema.sql → search-indexes.sql → asset-bytes.sql） | 新 ladder 版本登记 schema_migrations；测试套用顺序保持 | 顺序错乱致套件失败 |
| 检索/存储 | `packages/platform-knowledge/src/store.ts:122`（SCHEMA_VERSION=23）；`schema-ladder.sql` 共 1226 行、ADD COLUMN IF NOT EXISTS 模式（:354/:356/:360/:362/:648/:760） | SCHEMA_VERSION 递增 + 迁移 ladder 沿用既有模式 | 版本跳步/回退不兼容 |
| 检索/存储 | `knowledge-schema.sql`：learning_cases :236（role_id:246、role_version:248、索引 lc_role:279）、learning_proposals :282（role_id:291、索引 lp_role:298）；knowledge_events :15、knowledge_revisions :7、knowledge_chunks :167 无 role 列 | role 列贯通复用，新表迁移沿用 ladder | 存量行 role 空值 |
| 检索/存储 | `packages/platform-knowledge/src/pg/store/search.ts` | 融合排序替换长度优先 | 排序回退 |
| 检索/存储 | `packages/platform-knowledge/src/pg/store/corpus.ts` | 词法召回保留 + 向量通道接入 | 双通道重复召回 |
| 检索/存储 | `packages/platform-knowledge/src/service.ts:1521/1564/1579/1598-1600` | 能力名更新、search() 扩展、候选可见性、接线 | 行为变更波及调用方 |
| 检索/存储 | `packages/platform-control/src/cordis.ts:988/1023` | 接线适配 | 接线遗漏 |
| embedding/rerank 适配 | 新增 `packages/platform-knowledge/src/embedding/*` | 供应商适配层 | 新增目录，无存量风险 |
| embedding/rerank 适配 | `.runtime/model-routes.json` | 增 embedding/rerank 配置，不写死供应商 | 配置缺失时降级路径 |
| embedding/rerank 适配 | 本地模型服务：bge-m3 级 embedding + bge-reranker 级 cross-encoder（本地 HTTP/ONNX；Ollama 已装未运行，仅可选承载） | 服务部署与适配层对接，模型以 `model_id + dim + version` 记录，换模型全量离线重建新版本列再切换（D1） | 服务不可用→词法降级标 DEGRADED |
| 安全/隐私 | `deid-service/`（本地 http://localhost:8088，首次启动下载 Qwen2.5-3B-Instruct ~6GB） | 接入点：真实派生样本入评测/向量前按需调用脱敏并登记（D4） | 服务未启动→不引入真实派生样本 |
| 自动验证激活 | `validation-task.ts`、`auto-validation.ts:17,155`、`triage/learning-triage.ts`；泵 `validation-task.ts:123-193`（`:138` suiteFor、`:139` `KNOWLEDGE_VALIDATOR_NOT_REGISTERED`）；调度 `scheduler.ts:206` `drainKnowledgeValidation`（实现 `learning/knowledge-capture.ts:311`） | 落库自动触发、自动 ACTIVE（复用现有泵与调度） | 误激活（用验收套件兜底） |
| 自动验证激活 | `packages/platform-knowledge/src/service.ts:695-700` | `kind` 去掉恒 `technical_method` | 存量数据 kind 兼容 |
| 自动验证激活 | `plugins/dm-dvp/src/index.ts:741` | 引用按场景强制 | 场景枚举遗漏 |
| 自动验证激活 | `service.ts:940`（`registerValidatorFactory`）、`:948`（重名抛 `KNOWLEDGE_VALIDATOR_ALREADY_REGISTERED`）、`:990`（`autoValidatorIds`）、`:670-676`（候选同事务 `approvedValidators`+`enqueueValidationTask`）；`cordis.ts`/`bootstrap.ts`/`index.ts` 无 `registerValidatorFactory` 调用（grep 0 命中） | 装配层补接线（现状未接线） | 接口面扩大 |
| 角色化 | `ensure-learning-role-columns.ts:20,28` | 角色列贯通使用 | 存量行空值 |
| 角色化 | `service.ts:534-535` 白名单七键（pluginId/orgId/region/projectId/roleId/scenario/roleVersion）、键校验 `:543-544`；指纹 `:568-588`（v3 已含 roleId/scenario/roleVersion）；`http.ts:244-257`、`http.ts:401-406` raw 键白名单（orgId/region 越权抛 KNOWLEDGE_SCOPE_ESCALATION） | capture 链路角色键已贯通，Phase 0 让检索侧消费 | 白名单放宽失控 |
| 角色化 | `packages/platform-knowledge/src/http.ts`（ROUTES :385 一带白名单） | 白名单扩展 | 面暴露 |
| 角色化 | `src/pg/store/learning.ts:39`（learning_cases 16 列含 role_id/scenario/role_version）、`:238`（learning_proposals 12 列含 role_id）；`profile-correction.ts:65` 同表 INSERT（role 三元填 NULL，需补齐）；`learning/clinical-review.ts:51/195/210`、`learning/clinical-correction.ts:3/7/131/162`（ClinicalScope roleId 维与 rolesByScenario 校验） | 角色 pass-through 复用 + profile-correction 补 role 三元 | 数据链路遗漏 |
| 角色化 | 检索 applicability | 增加 role 维度过滤 | 过滤过严致零召回 |
| 安全 | 检索 SQL（`corpus.ts:17-19`、`search.ts` 一带） | 前置租户/scope 过滤 + 回归测试 | **P0，最高优先级** |
| 评测 | 六个既有脚本（`knowledge-retrieval-benchmark.mjs` 等）实况：benchmark 语料脚本内合成（`:100` buildCorpus、`:135` topics 'synthetic-retrieval'、`:262` loadCorpusIntoPg 临时 PG），为端到端延迟基准、无独立 golden 输入；`verify-knowledge-golden.mjs:9-10` 跑 `packages/platform-knowledge/tests/golden.test.mjs`、种子内联 `:57-62`（golden-a/golden-b）、`:6-7` 注释称插件 goldenSet 在 `plugins/*/knowledge/manifest.json`（未核实存在） | golden set 外置入库（脱敏/合成 + 来源版本登记）+ 专用召回评测脚本 + 门禁 | 基线口径须先统一 |
| UI | `packages/platform-workbench/src/client` 5 个 knowledge 文件（knowledge-citations-card.tsx、knowledge-evidence.ts、knowledge-lens-result.tsx、knowledge-review.tsx、knowledge-states.ts）；挂载 `WorkbenchPage.tsx:152` import KnowledgeReviewPanel、`:4927` 渲染、`:4068-4069` KnowledgeBasisCard/KnowledgeCitationsCard | 评审面升级 + Phase 0 激活审计/撤回视图 | 组件改造 |
| UI | `apps/enterprise-workbench/src`（全目录 grep knowledge 0 命中，无知识库页） | Phase 2 挂载知识库页面 | 目前无知识页面，为新增 |
| 文档 | `docs/KNOWLEDGE-ARCHITECTURE-DEFECTS-20261204.md` | 更新 K-01/02/05 状态 | — |
| 文档 | KNOWLEDGE-AGENT-CONTRACT、ENTERPRISE-KNOWLEDGE-ARCHITECTURE | 更新契约与架构描述 | — |
| 文档 | 新增 ADR | 记录混合检索与自动激活裁定 | — |

## ⑧ 已定裁定（v0.3，原待决项）

v0.2 第 ⑧ 节「待决项」所列 5 条已于 2026-12-21 全部裁定，编号 D1-D5 与原待决项 1-5 一一对应；依据取证见第 ⑩ 节「v0.3 裁定取证」。

| 编号（原待决项） | 裁定 | 依据（文件:行号） | 实施约束/退路 |
| --- | --- | --- | --- |
| D1（原1）embedding/rerank 选型与部署 | **默认本地/私有部署，不调用外部云 API 传知识正文**。embedding 用本地模型服务（bge-m3 或同级中文模型，经本地 HTTP/ONNX）；rerank 用本地 cross-encoder（bge-reranker 级）。任何外部通道仅在脱敏（deid-service 本地 localhost:8088）与数据分级审批后作为可选，不得成为默认 | `.runtime/model-routes.json`（providers 仅三对话模型、无 embedding/rerank）；`docs/DEV-D35-KNOWLEDGE-GOVERNANCE.md:283`（私有数据外部模型不得读取）；`docs/AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md:737` | Ollama 本机已装未运行，可作可选承载、不写死供应商；rerank 不可用时降级为无 rerank 并在快照标 DEGRADED；模型以 `model_id + dim + version` 记录，换模型走全量离线重建新版本列再切换；向量只作检索增强信号，绝不作验证/授权依据（`AI-AUTONOMOUS-...-20261204.md:737` 红线）；Phase 1 前补 ADR：把 `docs/ARCH-G0-DECISION-REGISTER-20261204.md:18` 决策8「向量路径待签」更新为「仅检索增强、无签路径不改变验证/授权权威」 |
| D2（原2）pgvector 可用性与退路 | **以 pgvector 为主路径**。Phase 1 前置三步：① 本机 PG18 安装 pgvector Windows 构建（vector.dll 放入 `C:/Program Files/PostgreSQL/18/lib`）；② SQL 加 `create extension if not exists vector`（改 `search-indexes.sql` 或新增 ladder 版本，走 schema_migrations）；③ 部署镜像换含 pgvector 的 postgres 基础镜像并重放 ladder | 本机 `C:/Program Files/PostgreSQL/18/lib` 仅 `pg_trgm.dll` 无 `vector.dll`、运行端口 5432、`PostgreSQL 18.3`、`pg_available_extensions` 无 `vector`；`packages/platform-knowledge/pg/search-indexes.sql:16`；迁移记账 `pg/schema-ladder.sql:20`；测试套用顺序 `packages/platform-knowledge/tests/pg-store-target.test.mjs:258` | 退路：目标 PG 无法装扩展时，用「PG 表存 embedding + 应用层检索（hnswlib/暴力余弦）」降级实现，标记能力名降级、保持同一检索接口与证据快照，不阻塞 Phase 0 |
| D3（原3）轻量图/时序层与 agentic 检索时机 | **不是 Phase 1 阻塞项，全部放 Phase 2 且默认关闭（flag），评测收益为正向才开启** | `docs/ARCH-G0-DECISION-REGISTER-20261204.md:18`（决策8）；`docs/DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md:8`、`docs/DSH-PLATFORM-DEVELOPMENT-PLAN.md:19`（首期不含向量集群） | 轻量时序图仅对高价值临床方法/角色经验（valid_from/valid_to + 来源），不做全量抽取；受控 agentic 多轮检索限轮数、必须产出证据快照、不得改变「未命中如实为零」与 scope 规则 |
| D4（原4）B/K 评测数据来源 | **只用合成 + 脱敏数据，不指向真实库路径**。golden set 由种子知识 + 合成 Q/A 对构成，覆盖租户/角色/场景与冲突/过时/诱导/跨租户用例；真实模型 B/K 评测在 Phase 0 用现有对话模型路由跑合成/脱敏集，补齐 NOT_RUN 状态 | `docs/DEV-D29-BK-EVAL-DESIGN.md:41`（不得指向真实库路径）、`:3`/`:145-147`（真实模型评测 NOT_RUN）；`scripts/verify-knowledge-golden.mjs:1`；`scripts/knowledge-retrieval-benchmark.mjs:1-3` | 登记来源版本与标注规则（⑪ QA-1/医统-5）；如引入真实项目派生样本必须先经本地 deid-service（localhost:8088）脱敏并登记 |
| D5（原5）历史数据回填与索引重建窗口 | **在线、低峰、可重入，无需停机**。embedding 表/列纯加法迁移；增量双写（新 chunk 写入即算 embedding，失败入重试队列并标 DEGRADED）；历史回填为幂等可断点续跑的批任务；模型升级走「新模型版本列离线重建 → 校验 → 切 flag」，不回写旧索引 | 存量 ACTIVE 8 条 + CANDIDATE 23 条（2.7 快照）；schema-ladder ADD COLUMN IF NOT EXISTS 模式（`schema-ladder.sql:354/:356/:360/:362/:648/:760`） | 批任务含进度表 + 批次大小 + 重试上限 + 覆盖率校验；flag 默认 off、词法路径不受影响；覆盖率 100% + golden/召回门禁通过后才打开 hybrid flag |

## ⑨ 风险与回退

- **仅加法式迁移**：新表、新通道、新配置均为增量，不删改既有词法通路；SCHEMA_VERSION 单步递增并维护迁移 ladder。
- **feature flag 灰度**：向量通道、自动激活、强制引用均有开关，flag 关闭时行为与现状一致。
- **词法降级**：embedding/rerank 不可用时降级词法并标 DEGRADED，检索不因新依赖而不可用；本地模型服务不可用同样走词法降级（D1）。
- **pgvector 不可用退路**：目标 PG 无法安装扩展时降级为「PG 表存 embedding + 应用层检索（hnswlib/暴力余弦）」，能力名降级、保持同一检索接口与证据快照，不阻塞 Phase 0（D2）。
- **评测门禁后再启用**：新检索通道须过评测门禁才允许启用，指标目标值在 Phase 0 基线确立后定义；门禁纳入 verify-all，评测不过即禁 flag。
- **误激活可回退**：自动激活仅限低风险技术类，高风险医学/统计知识人工复核；激活/撤回全落审计事件，误激活可标撤回/替代且历史保留。
- **跨租户回归测试**：P0 修复配套回归测试，向量通道上线前重跑。
- **边界**：不动 `upstream/`、不动权限、不自动提交/部署/外发。

## ⑩ 证据索引

仓库代码坐标（均照抄自 2026-12-21 简报取证）：

| 证据 | 坐标 |
| --- | --- |
| 30 张表 schema | `packages/platform-knowledge/pg/knowledge-schema.sql:7-396` |
| 表：revisions/events/validations/receipts/chunks | 同文件 :7 / :15 / :31 / :53 / :167 |
| 表：learning_cases/case_decisions/proposals/releases/runtime_flag_events | 同文件 :236 / :257 / :282 / :301 / :386 |
| SCHEMA_VERSION=23 | `packages/platform-knowledge/src/store.ts:122` |
| pg_trgm FTS 索引 | `packages/platform-knowledge/pg/search-indexes.sql:16,64-65`，扩展 :17 |
| 单/双字与 ILIKE 匹配 | `packages/platform-knowledge/src/pg/store/corpus.ts:17-19` |
| 长度优先排序 | `packages/platform-knowledge/src/pg/store/search.ts:4-5` |
| 能力名 | `packages/platform-knowledge/src/service.ts:1521` |
| search() 与接线 | `packages/platform-knowledge/src/service.ts:1564`、`packages/platform-control/src/cordis.ts:988/1023`、`service.ts:1598-1600` |
| HTTP ROUTES 与各路由 | `packages/platform-knowledge/src/http.ts:385`；`/review/`:1315、`/learning/`:1405/:1666、`/acceptance/operator`:679、`/lens/read`:854 |
| 角色列 | `ensure-learning-role-columns.ts:20,28` |
| capture 白名单 | `packages/platform-knowledge/src/service.ts:534-535`（七键）、键校验 `:543-544`；指纹 `:568-588`（v3 含 roleId/scenario/roleVersion） |
| 验证泵/自动验证/triage | `validation-task.ts:1-8`、`auto-validation.ts:17,155`、`triage/learning-triage.ts` |
| kind 恒 technical_method | `packages/platform-knowledge/src/service.ts:695-700` |
| 只读 ACTIVE | `packages/platform-knowledge/src/service.ts:1579` |
| dm-dvp 引用可选 | `plugins/dm-dvp/src/index.ts:741` |
| 评审面 | `packages/platform-workbench/src/client/knowledge-review.tsx:1-13` |

v0.2 补充取证（2026-12-21 评审修订合入）：

| 证据 | 坐标 |
| --- | --- |
| registerValidatorFactory / 重名冲突 / autoValidatorIds | `packages/platform-knowledge/src/service.ts:940` / `:948`（KNOWLEDGE_VALIDATOR_ALREADY_REGISTERED）/ `:990` |
| 候选同事务激活与入队 | `packages/platform-knowledge/src/service.ts:670-676`（`approvedValidators`+`enqueueValidationTask`） |
| 装配层未接线 | `packages/platform-control/src/cordis.ts`、`bootstrap.ts`、`index.ts` 均无 `registerValidatorFactory` 调用（grep 0 命中） |
| 验证泵 | `packages/platform-knowledge/src/validation-task.ts:123-193`（`:138` suiteFor、`:139` KNOWLEDGE_VALIDATOR_NOT_REGISTERED） |
| 调度 | `packages/platform-control/src/scheduler.ts:206`（`drainKnowledgeValidation`，实现于 `packages/platform-control/src/learning/knowledge-capture.ts:311`） |
| HTTP raw 键白名单 | `packages/platform-knowledge/src/http.ts:244-257`、`http.ts:401-406`（orgId/region 越权抛 KNOWLEDGE_SCOPE_ESCALATION） |
| 学习表 role 列 | `knowledge-schema.sql`：learning_cases :236（role_id:246、role_version:248、索引 lc_role:279）、learning_proposals :282（role_id:291、索引 lp_role:298）；knowledge_events :15、knowledge_revisions :7、knowledge_chunks :167 无 role 列 |
| 迁移 ladder | `schema-ladder.sql` 共 1226 行、ADD COLUMN IF NOT EXISTS（:354/:356/:360/:362/:648/:760） |
| 学习 INSERT | `src/pg/store/learning.ts:39`（learning_cases 16 列）、`:238`（learning_proposals 12 列）；`profile-correction.ts:65`（role 三元填 NULL） |
| roleId 校验 | `learning/clinical-review.ts:51/195/210`；`learning/clinical-correction.ts:3/7/131/162`（ClinicalScope roleId 维与 rolesByScenario 校验） |
| UI 挂载点 | `WorkbenchPage.tsx` :152 / :4927 / :4068-4069 |
| enterprise-workbench 未挂载 | `apps/enterprise-workbench/src` 全目录 grep knowledge 0 命中 |
| benchmark 语料合成 | `scripts/knowledge-retrieval-benchmark.mjs:100`（buildCorpus）、`:135`（topics 'synthetic-retrieval'）、`:262`（loadCorpusIntoPg 临时 PG） |
| golden 种子内联 | `scripts/verify-knowledge-golden.mjs:9-10`（跑 `packages/platform-knowledge/tests/golden.test.mjs`）、`:57-62`（golden-a/golden-b）、`:6-7`（插件 goldenSet 路径注释，未核实存在） |

v0.3 裁定取证（2026-12-21，支撑第 ⑧ 节 D1-D5）：

| 证据 | 坐标 |
| --- | --- |
| 本机 PG 无 vector 扩展 | `C:/Program Files/PostgreSQL/18/lib` 仅 `pg_trgm.dll` 无 `vector.dll`；运行端口 5432（5434 未监听）；`PostgreSQL 18.3 on x86_64-windows`；`pg_available_extensions` 含 `pg_trgm|1.6|1.6`、无 `vector` |
| pg_trgm 扩展语句 | `packages/platform-knowledge/pg/search-indexes.sql:16`（`create extension if not exists pg_trgm;`） |
| 迁移记账与测试套用顺序 | `pg/schema-ladder.sql:20`（schema_migrations）；`packages/platform-knowledge/tests/pg-store-target.test.mjs:258`（套用顺序 knowledge-schema.sql → search-indexes.sql → asset-bytes.sql） |
| 模型网关现状 | `.runtime/model-routes.json`：providers 三对话模型均 `input:["text"]`——coding（openai-completions，http://qiyovo.com:3000/v1，glm-5.4）、zai-coding-cn（bigmodel.cn anthropic，glm-5.3-flash）、aliyun-token-plan（aliyuncs compatible-mode，deepseek-v4.1-flash-1214）；无 embedding/rerank 模型（带 key 探测未做，无环境变量） |
| 仓库依赖 | 仅 `packages/platform-control` `"pg":"8.23.1"`；无 embedding/vector/onnx/transformers 依赖 |
| Ollama 现状 | 已安装（`C:/Users/ding_jinghua/AppData/Local/Programs/Ollama/ollama`）但服务未运行（11434 拒连） |
| 私有数据禁外读 | `docs/DEV-D35-KNOWLEDGE-GOVERNANCE.md:283`（audit-private.json 约 64MB、review-private.txt 等，外部模型不得读取） |
| B/K 评测口径 | `docs/DEV-D29-BK-EVAL-DESIGN.md:3`（设计 + 合成链已验证，真实模型评测 NOT_RUN）、`:41`（只用测试内自建合成库，不得指向真实库路径）、`:145-147`（真实评测 NOT_RUN）；`scripts/verify-knowledge-golden.mjs:1`（synthetic，非 clinical gold-standard）；`scripts/knowledge-retrieval-benchmark.mjs:1-3`（延迟基准，数据全合成、不含真实项目信息） |
| 脱敏服务 | `deid-service/README.md:1`（本地文档脱敏服务，http://localhost:8088；首次启动下载本地模型 Qwen2.5-3B-Instruct ~6GB，torch CPU 可用） |
| 向量红线与首期范围 | `docs/ARCH-G0-DECISION-REGISTER-20261204.md:18`（决策8：ANN/vector 首轮不引入新权威、无签不加向量路径、待签）；`docs/AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md:737`（不把向量相似度当作验证或授权）、`:806`（「塞进向量库」列为反面做法）；`docs/DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md:8`、`docs/DSH-PLATFORM-DEVELOPMENT-PLAN.md:19`（首期不含向量集群） |

文档证据：

| 证据 | 出处 |
| --- | --- |
| K-01/K-02/K-05 仍开 | `docs/KNOWLEDGE-ARCHITECTURE-DEFECTS-20261204.md:11-21` |
| 2026-12-16 ACCEPT 复测仍阻塞 | `docs/DSH-PLATFORM-NEW-ARCHITECTURE-20261216.md:458` |
| B/K 评测 NOT_RUN | `docs/DEV-D35-KNOWLEDGE-GOVERNANCE.md:248`、`docs/DEV-D29-KNOWLEDGE-TRAINING-ACCEPTANCE-20261203.md:84` |
| P0 跨租户泄漏 | `docs/CODE-REVIEW-20261221.md:306` |

外部前沿来源：GitHub 仓库页（microsoft/graphrag、HKUDS/LightRAG、getzep/graphiti、mem0ai/mem0）、Anthropic 官网（Contextual Retrieval）、ima.qq.com（腾讯 ima）。检索评测脚本：`scripts/knowledge-retrieval-benchmark.mjs`、`scripts/retrieval-benchmark-core.test.mjs`、`scripts/verify-knowledge-golden.mjs`、`scripts/verify-knowledge-coverage.mjs`、`scripts/knowledge-loop-acceptance.mjs`、`scripts/knowledge-accept.mjs`。

数据快照（2026-12-19）：ACTIVE 8 条（5 条脚本注入）、CANDIDATE 23 条全为种子、81 个案 73 条 PENDING。角色化检索取证日期：2026-12-18。自动 ACTIVE 裁定日期：2026-12-21（用户）。

## ⑪ 评审意见与处置（v0.2 新增）

本节逐条记录 v0.1 征求到的评审组意见与处置。意见按评审组匿名汇总（QA 组 6 条、产品组 5 条、医学统计组 5 条，共 16 条），全部纳入、无否决；处置落在第 ⑥ 节对应分期、第 ⑦ 节改动面与新增 ADR，状态均为「已纳入」。

| 编号 | 意见要点 | 处置（纳入位置） | 状态 |
| --- | --- | --- | --- |
| QA-1 | B/K 口径与 golden set 未定义，延迟基准易被误当召回基线（`scripts/knowledge-retrieval-benchmark.mjs:1` 自述延迟基准；`scripts/verify-knowledge-golden.mjs:1` 自述 synthetic 非 clinical gold-standard） | Phase 0「B/K 评测与 golden set」：补 B/K 指标定义、golden set 构建方式（脱敏/合成来源、标注规则、规模、租户/角色覆盖、入库格式）、专用召回评测脚本 | 已纳入 |
| QA-2 | 并发/幂等/中断恢复验收缺失 | Phase 0 自动激活行补并发写、自动 ACTIVE 并发冲突、回填中断一致性、重复落库幂等用例；Phase 1 contextual chunking 补回填中断/幂等 | 已纳入 |
| QA-3 | 状态机（撤回/冲突/过期）与审计留痕空白 | Phase 0 自动激活行：自动 ACTIVE/DEGRADED/flag 切换全部落 `knowledge_events`/`knowledge_runtime_flag_events` 且可查询 | 已纳入 |
| QA-4 | embedding 超时与 pgvector 缺失环境无验收 | Phase 1「降级与灰度」行：补超时阈值、部分失败、重试策略、无 pgvector 降级环境矩阵 | 已纳入 |
| QA-5 | 回归门禁未纳入 verify-all | Phase 1「评测门禁接线」行：纳入 verify-all，评测不过即禁 flag | 已纳入 |
| QA-6 | 无独立验收与证据格式 | ⑥ 各期验收表统一加「命令/退出码/证据 文件:行号/独立验收」列 | 已纳入 |
| 产品-1 | 自动 ACTIVE 缺撤回/替代与操作者可见审计面 | Phase 0 新增「激活审计/撤回视图」事项（复用 `/review/` 路由与 `knowledge-review.tsx`）：误激活可标撤回/替代、引用方可见、历史保留 | 已纳入 |
| 产品-2 | embedding/rerank 外呼隐私仅列待决 | 升级为 Phase 1 进入硬门禁：数据分级、入向量前脱敏/最小化、禁真实患者/项目敏感数据出域；v0.3 已裁定默认本地/私有部署、不调用外部云 API 传知识正文，外部通道仅脱敏 + 数据分级审批后可选（第 ⑧ 节 D1） | 已纳入 |
| 产品-3 | 角色/岗位枚举未定义 | Phase 0 检索过滤验收补正反例：同查询不同 role_id 结果可区分；未覆盖角色显式降级为不过滤并标记 | 已纳入 |
| 产品-4 | Phase 1 门禁阈值无定义时点 | 明确 Phase 0 出口条件 = golden 基线数值 + 门禁阈值已入库 | 已纳入 |
| 产品-5 | 反馈账验收不可机械核对 | Phase 0 反馈账行明确写入路径与断言：dm-dvp 业务检索产生含 runId 的反馈记录、抽样计数>0 | 已纳入 |
| 医统-1 | 自动 ACTIVE 无医学正确性闸与撤回 | Phase 0 自动激活行：高风险医学/统计知识设人工复核边界、自动激活仅限低风险技术类；内置新旧知识冲突检测、一键撤回、有效期与版本标记 | 已纳入 |
| 医统-2 | 隐私出域硬闸 | 同产品-2，纳入 Phase 1 隐私硬门禁 | 已纳入 |
| 医统-3 | 评测补 groundedness/引用可追溯/安全性 | Phase 0 评测层用例扩充：冲突知识、过时知识、诱导性提问、跨租户用例、降级/拒答 | 已纳入 |
| 医统-4 | kind/applicability 分类学未定义 | Phase 2 以 ADR 定义并与角色标准映射对齐 | 已纳入 |
| 医统-5 | B/K 评测数据用合成/脱敏并登记来源版本 | 并入 Phase 0 golden set 构建方式（来源版本登记） | 已纳入 |
