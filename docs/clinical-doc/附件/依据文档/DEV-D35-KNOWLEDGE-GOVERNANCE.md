# DEV-D35 · 知识链复验与治理手册

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../01-系统架构设计.md)）。

2026-11-26 · 工单 D35（S6 · 泳道 K）· 状态：**复验已执行（合成套件），真实评测与跨机消费 NOT_RUN**。

上游依据：D35 工单定义（仓库原位 `DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md`）、D05 绑定/验证接口设计（仓库原位 `DEV-D05-KNOWLEDGE-BINDING-CONTRACT.md`）、D29 发布/撤回与 B/K 消费验证设计（仓库原位 `DEV-D29-BK-EVAL-DESIGN.md`）、S1 决策记录（仓库原位 `DEV-S1-DECISIONS.md`）、[平台跨进程知识验证合同](PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md)、知识库数据审计（仓库原位 `DATA-KB-AUDIT-2026-11-26.md`）。

本文件是**治理手册 + 复验记录**，不是实现变更：本票不改任何源码，不打开任何真实知识库 sqlite，未提交/未推送/未切分支。

---

## 0. 一页结论

| 项 | 结论 |
|---|---|
| 经验/数据边界 | 知识库只沉淀**经验**（方法、规则、适用条件、反例、来源引用）；项目固定数据只留项目 scope。见第一章，**本章是铁律，优先于本文件其余内容**。 |
| 治理链完整性 | 候选提出 → 独立验证签发 → 一次性回执 CAS 激活 → 受众发布 → 撤回，五个环节都有可执行的入口、明确主体和失败码（第二章）；普通 Agent/模型工具面在所有环节都无激活权。 |
| 复验结果 | `packages/platform-knowledge` 整包 **31 个测试文件 / 113 tests / 113 pass / 0 fail / 0 skipped**（Node v24.9.0，约 8.8s）。见第三章。 |
| 未验证 | 真实模型 B/K 评测、跨机/跨 home 真实固定消费、目标环境撤回演练、HTTP service 模式的同步绑定——均 NOT_RUN，清单见 §3.4。 |
| 复验发现的接线缺口（不改实现，交 P 泳道） | ① 进程内 cordis 未设绑定策略/绑定器（默认 `development-double`）；② HTTP `service` 模式无同步绑定器（知识应用创建被拒）；③ 未配 `serviceAuthenticator` 时服务间路由回落员工认证器。见 §2.7。 |
| 数据审计 | 已暂停：服务模型未确认；4 个真实知识库的备份与提取件封存于 `.runtime/data-audit/`；恢复前置条件见第四章。 |
| 数据边界 | 本票未读取任何真实项目数据/真实知识库正文；只读源码、`docs/`、合成夹具。见第五章。 |

---

## 第一章 经验与数据的边界（铁律）

> **知识库只沉淀经验，不记录项目固定数据。项目数据只留项目 scope；跨项目只走去项目化新建 + 重新验证 + 授权发布。**

这一条是用户定调的平台铁律，适用于所有插件、所有写入路径（模型工具、候选人审、脚本、种子导入、迁移工具），没有"待验证候选"或"CANDIDATE 状态"豁免。

### 1.1 可沉淀 vs 禁止

| 允许沉淀（经验） | 禁止入库（项目固定数据） |
|---|---|
| 可迁移的方法、步骤与判定律（如"变更标记如何区分方言""bulk 写入是扩量路径"） | 具体数值：实物计数、阈值、专家票数、剂量/日期、包装数量 |
| 规则及其适用条件、前提、边界（"在什么输入、什么 EDC、什么版本下成立"） | 某一方案的正文、页表内容、访视矩阵实物值、固定 OID/列形/词表内容 |
| 反例与失败模式（"这样会错、为何错"） | 批次内容：某批数据行、比对结果行数、差异清单原文 |
| 来源引用（标准条款、公开文档、审计记录的可核验指针） | 患者/受试者数据（任何一行）、真实筛选号示例、项目名称+实物统计的组合 |
| 去项目化后的对照结论（"某类结构差异会导致 X"），不含项目标识 | 带项目号的"经验+固定计数"混合物（名称是方法、正文里塞实物数值） |

判定尺（五问，任一命中即不得入库，除非已去项目化）：

1. 换一个项目/一套数据，这句话还成立吗？不成立 → 是数据，不是经验。
2. 这句话里的数字能否被外部复核还原到某个具体项目？能 → 是项目数据。
3. 是否出现项目名/项目号/方案号/批号？出现 → 至少要去项目化改写，且实物数值必须删除。
4. 是"该怎么做"还是"这次是多少"？"这次是多少" → 项目数据。
5. 该内容是为了让 Agent 在**同项目**复用，还是**跨项目**复用？同项目复用 → 放项目 scope 的项目交付材料，不进共享知识。

### 1.2 项目数据去哪里

- **项目 scope（`scope='project'`）**：项目内的业务裁定、项目专属约定，与 `projectId` 绑定，只能被该项目上下文读到。`kind='project_decision'` 强制 `scope='project'`（schema 校验），并且**永不**因技术验证通过而自动升级为跨项目方法。
- **项目交付材料**：项目固定数据（批次内容、实物统计、方案正文）应留在受控项目交付物/工件里，不换 scope 放进共享知识库继续存——审计报告的结论是"降 scope 不是清除违规固定数据的替代方案"。
- **平台 `shared`**：对所有插件可见，保留给平台可信代码直接写入；模型/员工工具写入 `shared` 一律 `KNOWLEDGE_SCOPE_ESCALATION`。当前四个真实库的记录原始 scope 均为 `plugin`（共享层），这正是审计命中集中在共享层的原因。

### 1.3 跨项目的唯一合法路径

```text
项目内经验（含项目标识/实物数值）
  → 去项目化改写（删项目名/号、删实物数值、删固定 OID/阈值；保留方法+适用条件+反例+来源）
  → 以新 id 新建 plugin scope 候选（不得原地改可见性：LEARNING_PROPOSAL_PROJECT_LEAK / KNOWLEDGE_PROMOTION_REQUIRES_NEW_ID）
  → 独立验证（V-01 签发 → V-02 一次性回执 → CAS 激活为 ACTIVE）
  → 按受众发布（/releases/publish，expectedVersion CAS）
  → 新 Run 固定消费；旧引用不漂移
```

三个动作缺一不可：**新建**（不原地升级）、**重新验证**（不继承旧证据）、**授权发布**（不由模型评分放行）。"全局替换项目名"不算去项目化，必须逐条重写并重新验证。

### 1.4 边界在机制上的落点

| 机制 | 落点 | 失败语义 |
|---|---|---|
| `shared` 写入限制 | `normalizeDraft` / 写入面 | 工具写 `shared` → `KNOWLEDGE_SCOPE_ESCALATION` |
| 个案→候选强制去项目化 | `proposeFromCase`：新建记录、强制 `scope='plugin'` | 草案带 `projectId` → `LEARNING_PROPOSAL_PROJECT_LEAK`；带非 plugin scope → `LEARNING_SCOPE_ESCALATION_NOT_ALLOWED`；草案带 `state` → `LEARNING_STATE_OVERRIDE_NOT_ALLOWED` |
| `project_decision` 不外溢 | schema：`project_decision` 必须 `scope='project'`；V-03 不因技术验证升级 | `KNOWLEDGE_NOT_TECHNICAL_CANDIDATE` |
| 正文进不了员工入口 | `/binding/*`、`/snapshot/resolve`、`/receipt/*`、`/releases/{publish,withdraw,rollback}` 列入 `SERVICE_ROUTES`，优先使用 `serviceAuthenticator`；D05 要求 Host 前缀代理加白名单 | 未配 `serviceAuthenticator` 时回落员工认证器（**已知缺口**，见 §2.7-4） |
| 候选不能自激活 | 模型工具 `platform_knowledge_validate` 固定以 agent 主体调用 | `KNOWLEDGE_ACTIVATION_NOT_ALLOWED` |

### 1.5 现状证据（引用审计，不复述正文）

审计（DATA-KB-AUDIT-2026-11-26.md（仓库原位 `DATA-KB-AUDIT-2026-11-26.md`））在 4 个真实知识库、145 条历史 revision 中命中 58 条：45 条"经验可迁移但含项目号/实物对照计数"（需去项目化改写），13 条"项目固定数据共享库违规"（建议备份后删除，尚未批准）。该结果**未验收**（服务模型未确认后暂停），但它足以证明：边界若不靠机制与人工审读双管，写入面会自然漂移向"项目数据 + 共享 scope"。治理执行见第二章，审计处置见第四章。

---

## 第二章 治理操作手册

### 2.0 角色与职责

| 角色（`KnowledgePrincipal.kind`） | 唯一职责 | 不得做 |
|---|---|---|
| `operator`（运维/控制面会话） | 签发独立验证请求（V-01）；发布/撤回/回滚（授权在 `platform-control` 的 `knowledge.release.*`） | 不代验证执行域提交回执；不在工具面激活知识 |
| `validator`（独立验证执行域） | 经一次性权限提交回执（V-02） | 不能签发请求（`KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED`）；不能发布 |
| `service`（控制面/服务身份） | 生成固定绑定（B-01）、派发前复核（B-03） | 不自报租户；不在 SQLite 事务内发网络请求（D05 P-01 时序） |
| `agent`（普通 Agent / 模型工具面） | 调用知识工具检索、`cite`、提交候选（I-02）、写个人草稿 | **无激活权**（`KNOWLEDGE_ACTIVATION_NOT_ALLOWED`；指模型主体不得自报激活。激活由独立验证域 `validator` 在批准范围内凭机器验证回执自动执行，不设人工确认）〔2026-12-11 修订〕；不能发布/撤回；不能写 `shared` |

主体一律由认证连接派生，**请求体不得携带 `orgId/region/actorId/kind`**（携带即 `KNOWLEDGE_SCOPE_ESCALATION`）。

### 2.1 五环节总览

| 环节 | 入口（实际路由/工具/脚本） | 主体 | 关键前置 | 失败语义（主要） |
|---|---|---|---|---|
| ① 候选提出 | HTTP `POST /learning/cases/propose`；工具 `platform_knowledge_capture`；个人草稿 `POST /drafts/*` | `agent`（人经认证通道） | 私人贡献需显式确认；候选永不直接 ACTIVE | `LEARNING_CONTRIBUTION_NOT_CONFIRMED`、`LEARNING_PROPOSAL_CONFLICT`、`LEARNING_PROPOSAL_PROJECT_LEAK`、`KNOWLEDGE_SCOPE_ESCALATION` |
| ② 独立验证签发 | HTTP `POST /receipt/issue`（V-01） | `operator` / `service` | 候选为 CANDIDATE、非 `project_decision`、证据齐、套件已注册且含正/反/边界 | `KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED`（403）、`KNOWLEDGE_EVIDENCE_INCOMPLETE`、`KNOWLEDGE_CASE_GROUPS_INCOMPLETE`、`KNOWLEDGE_NOT_TECHNICAL_CANDIDATE` |
| ③ 回执 + CAS 激活 | HTTP `POST /receipt/apply`（V-02） | `validator` | 一次性权限未过期、epoch/执行器/摘要/覆盖全一致 | 见 §2.4 表（`KNOWLEDGE_RECEIPT_*` 7 码 + 沿用 13 码） |
| ④ 受众发布 | HTTP `POST /releases/publish`（I-03） | 持 `knowledge.release.publish` 的控制面会话 | entries 同插件同租户且当前 ACTIVE；指针 `expectedVersion` CAS | `RELEASE_ENTRY_NOT_ACTIVE`、`RELEASE_VERSION_STALE`、`RELEASE_AUDIENCE_INVALID`、`RELEASE_EVAL_REF_INVALID` |
| ⑤ 撤回 | HTTP `POST /releases/withdraw`（I-04） | 持 `knowledge.release.withdraw` 的控制面会话 | 发布存在；撤回台账永久生效 | `RELEASE_ALREADY_WITHDRAWN`、`RELEASE_NOT_FOUND`、`RELEASE_REASON_INVALID` |
| ⑥ 消费（Run 绑定） | HTTP `POST /binding/bind`（B-01）、`/binding/revalidate`（B-03）、`/binding/read`（R-01）；工具 `platform_knowledge_search_run` / `platform_knowledge_cite` | `service`（绑定）、Worker（读取） | 绑定未过期；派发前复核通过；读取只准收窄 | `KNOWLEDGE_BIND_*`（见 §2.9）、`RUN_KNOWLEDGE_BINDING_*` |

### 2.2 ① 候选提出

- 入口：`/learning/cases/propose`（个案转候选）或工具 `platform_knowledge_capture`（直接候选）。
- 硬性语义：候选一律落 `CANDIDATE`，**不接受** `testPassed`、`state` 等自报字段；无 claims 的候选不会被激活（"函数跑通不等于知识已证实"）。
- 幂等：同 `idempotencyKey` 同内容 → 原回执（`duplicate:true`）；同键异内容 → `LEARNING_PROPOSAL_CONFLICT`。不用最后写入覆盖。
- 去项目化：个案路径由服务端强制 `scope='plugin'` 新建记录，不原地改可见性（§1.3）。
- 留痕：候选落库即写 `CANDIDATE` 结局（V-03 可查）。

### 2.3 ② 独立验证签发（V-01）

- 入口：`POST /receipt/issue`，body `{ pluginId, projectId?, knowledgeId, revision, validatorId, executionEpoch, executorId }`。
- 服务端**从 store 读取候选与已安装套件**，不接受模型自报摘要；产出 `ValidationRequestV2`：`executionPlanDigest`、`runtimeBundleDigest`、`receiptPermission{permissionId, issuedTo, requestId, executionEpoch, issuedAt, expiresAt, nonce}`。
- 幂等：同 `(knowledgeId, revision, candidateDigest, validatorDigest, caseSetDigest, executionEpoch, executorId)` → 同一请求（`duplicate:true`），**权限不重签**；换执行实例 = 新请求新权限（D23 取舍 1）。
- 权限到期后请求仍保留（审计），但回执按 `KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED` 拒绝。
- 签发主体：`operator`/`service`；`validator` 自签 → `KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED`（403）。

### 2.4 ③ 回执与 CAS 激活（V-02）

`POST /receipt/apply`，body `{ requestId, executionEpoch, permissionId, receipt }`。核验顺序即拒绝优先级：

| 顺序 | 检查 | 失败码 |
|---|---|---|
| 1 | 权限存在/未过期/issuedTo/requestId/epoch 匹配 | `KNOWLEDGE_RECEIPT_PERMISSION_ABSENT`(403)、`_PERMISSION_EXPIRED`(410)、`_EPOCH_MISMATCH`(409)、`_EXECUTOR_MISMATCH`(403) |
| 2 | 执行器在服务端批准目录内 | `KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH` |
| 3 | 摘要全一致（请求/候选/验证器制品/用例集/计划/闭包） | `KNOWLEDGE_REQUEST_DIGEST_MISMATCH`、`KNOWLEDGE_VALIDATOR_CHANGED`、`KNOWLEDGE_CASE_SET_CHANGED` |
| 4 | 非空覆盖：results 非空、逐用例对应、无重复、组别正确、claims 全被覆盖 | `KNOWLEDGE_RECEIPT_COVERAGE_EMPTY`(409)、`_CASE_COUNT_MISMATCH`、`_CASE_MISMATCH`、`_GROUP_MISMATCH`、`_EXPECTATION_MISMATCH` |
| 5 | 一次性：同回执摘要幂等返回；同请求第二份不同回执拒绝 | `duplicate:true`（非错误）/ `KNOWLEDGE_RECEIPT_ALREADY_APPLIED` |
| 6 | **事务内 CAS**：当前最新修订==请求修订、contentDigest/validatorDigest/epoch 一致、仍为 CANDIDATE、非 project_decision、无撤回台账命中 | `KNOWLEDGE_RECEIPT_REVISION_DRIFT`(409)、`VALIDATION_RECEIPT_STALE` 事件 |

- 成功返回 `{ receiptDigest, state: 'ACTIVE', reason?, validationScope: 'CONTENT_CLAIMS'|'TOOL_REGRESSION_ONLY', duplicate }`。
- **拒绝不静默转通过**：空覆盖、重放、漂移都留回执/事件，候选保持 CANDIDATE；固定 helper 通过但未覆盖 claims 只记 `TOOL_REGRESSION_ONLY`。
- 身份强度：JSON 里的 `executorId/passed` 不构成认证；回执通道只接受 `validator` 主体 + 一次性权限（无员工 HTTP 入口）。
- 结局查询：`POST /receipt/outcome`（V-03），返回 `ANALYSED/NO_OUTPUT/CANDIDATE/RETRY` 增量投影，只增不改；失败与被替代回执保留。

### 2.5 ④ 受众发布（I-03）

`POST /releases/publish`，body `{ pluginId, audience, entries[], evalReportRef?, expectedVersion }`。

- `entries` 必须是**本插件、本租户、当前 ACTIVE** 的修订（`RELEASE_ENTRY_NOT_ACTIVE`/`RELEASE_ENTRY_PLUGIN_MISMATCH`/`RELEASE_ENTRY_TENANT_MISMATCH`），上限 256，不可重复。
- `audience` 是发布角色决定的目标受众（≤160，标识符校验），不是模型评分；`evalReportRef` 只作证据指针。
- 指针按 `expectedVersion` **原子切换**：不符 → `RELEASE_VERSION_STALE`(409)。清单内容寻址不可变。
- 发布角色鉴权在 `platform-control`（`knowledge.release.publish`），知识 HTTP 面只保证主体不可自报、租户不可越界。
- **发布前必须满足**：D29 报告模板（B/K）不得为空口承诺；无收益如实报告，不自动发全公司（D29 §5 判定规则）。

### 2.6 ⑤ 撤回（I-04）与回滚（I-05/I-06）

- `POST /releases/withdraw` `{ releaseId, reason }` → `{ entries, affectedReleases }`。二次撤回 → `RELEASE_ALREADY_WITHDRAWN`(409)；**撤回台账永久生效，回滚/重新发布同一 (id, revision) 不复活**。
- 撤回后：新绑定不含该条目；旧 Run 的绑定与引用**只留痕不改写**，正文不可再取（`excluded=WITHDRAWN`）。
- `POST /releases/rollback` `{ pluginId, expectedVersion, toReleaseId?, reason }`：目标必须 CURRENT 且未被撤回，指针 CAS；回滚只改新 Work 的默认，不覆盖已封存成果。
- `POST /releases/pointer`：只读指针查询。
- 撤回不等于删除知识条目；条目作为历史证据保留，正文不再被消费。

### 2.7 消费：固定绑定与读取

| 入口 | 说明 |
|---|---|
| `POST /binding/bind`（B-01） | 仅控制面服务身份；生成不可变 `KnowledgeBind`（`bindId/bindDigest/bindingEpoch/snapshot/excluded/release`）。`declared-none` 是显式空绑定（`EMPTY_PINNED` 合法）；`consumes` 无绑定即拒绝 |
| `POST /binding/get`（B-02） | 只读复核，不延长有效期 |
| `POST /binding/revalidate`（B-03） | 派发前必须调用；返回 `EXPIRED`/`RELEASE_MOVED`/`WITHDRAWN_ENTRIES`/`AUTH_REVOKED`；不得以"上次创建成功"代替 |
| `POST /binding/read`（R-01） | 按 `runId` 读固定集合；`launchRef{launchId,fencingToken}` 缺省按工作台观察只返回元数据；`excluded` 逐条给理由；每次调用重校验授权与撤回台账 |
| 工具 `platform_knowledge_search_run` / `platform_knowledge_cite` / `platform_knowledge_status` | Worker 侧固定消费面（consume 模式）；工具面不提供活库检索，`liveSearchRefused()`/`localSnapshotRefused()` 显式拒绝 |
| 控制面 `RUN_KNOWLEDGE_BINDING_*` | 创建/派发面拒绝码：`MISSING`、`SERVICE_UNAVAILABLE`、`EXPIRED`、`INVALID`；审计事实 `RUN_KNOWLEDGE_BOUND`/`_BINDING_REVALIDATED`/`_NOT_APPLICABLE` |

**接线现状（实测，非缺陷但必须知会）**：

1. 进程内绑定器 `knowledgeServiceBinder`（`bootstrap.ts`）已提供；`packages/platform-control/src/cordis.ts` 只设了 `setKnowledgeAccess(InProcessKnowledgeAccess)`，**未**调用 `setKnowledgeBindingPolicy('service')` + `setKnowledgeBinder(...)`（D14 交接"未接线 2"仍未做）。因此进程内默认策略是 `development-double`（显式开发双口，审计记 `RUN_KNOWLEDGE_BINDING_FILE_MODE`/`_SKIPPED_DEVELOPMENT`）。
2. **HTTP/service 模式同步绑定未接线**：Run 创建是同步 API，而 D11 的 HTTP 访问面是异步的。`service` 策略下知识应用创建会被明确拒绝 `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE`（**不回落文件口**）。要接上需二选一：提供同步 `bind`，或把 `createRun` 异步化 + PENDING 绑定泵。
3. 在生产部署启用知识绑定前，必须先用一条真实创建/派发证明策略不是 `development-double`，否则"开发双口"会被误读成生产绑定。
4. **服务凭据回落缺口（复验代码阅读所得）**：`http.ts` 对 `SERVICE_ROUTES` 的认证器取 `serviceAuthenticator ?? authenticator`——未配置 `serviceAuthenticator` 时，`/binding/*`、`/receipt/*`、`/releases/{publish,withdraw,rollback}` 会回落员工认证器，而不是按 D05 §2.3 要求"企业模式拒绝启动"。部署验收必须证明 `serviceAuthenticator` 已配置；否则服务间路由与员工面没有真正分权。`/snapshot/resolve` 在未配 `serviceAuthenticator` 时默认开启（`allowLocalSnapshot` 缺省值），企业态必须显式关闭或配凭据。

### 2.8 过渡工具与禁用路径

- `scripts/knowledge-accept.mjs`：**操作者侧过渡验收工具（R6）**，用 `KnowledgeService.validate()` 标准事务激活，回执与事件照常落库；不是 V-01/V-02 通道。它拿不到模型工具面，但**迁移到可信回执后不得保留绕过独立验证的激活路径**。使用要求：显式 `--store` 指向现行部署在读的库；带租户的记录需 `--org/--region` 或部署适配器注入可信主体；退出码 0=ACTIVE、2=未通过（仍 CANDIDATE）、1=输入错误。
- `scripts/accept-knowledge-roles.mjs`：按角色场景跑 A01–A16 合成验收编排，BLOCKED/NOT_RUN 显式列出，不伪造 PASS。
- **禁用**：模型工具 `platform_knowledge_validate`（固定 agent 主体 → `KNOWLEDGE_ACTIVATION_NOT_ALLOWED`）；任何"工具自报通过即激活"；`/snapshot/resolve` 在员工入口（企业态默认关闭）；`shared` 经工具写入。
- `scripts/ingest-knowledge-docs.mjs`、`verify-knowledge-coverage.mjs`、`verify-knowledge-golden.mjs`：文档导入与覆盖/黄金检查，属知识面运维脚本，不改变激活语义。

### 2.9 失败语义总表（HTTP 映射见 `knowledgeErrorStatus`）

| 类别 | 码 | HTTP | 调用方动作 |
|---|---|---:|---|
| 认证/越权 | `KNOWLEDGE_AUTH_REQUIRED`/`_SUBJECT_REQUIRED`、`KNOWLEDGE_SCOPE_ESCALATION`、`KNOWLEDGE_SCOPE_UNAVAILABLE` | 401/400 | 修身份或请求体；不自造租户 |
| 绑定 | `BIND_REQUEST_INVALID`、`BIND_IDEMPOTENCY_CONFLICT`、`BIND_STALE`、`BIND_NOT_FOUND`、`BIND_EXPIRED`、`BIND_SCOPE_MISMATCH`、`BIND_RUN_NOT_FOUND`、`BIND_RUN_NOT_ASSOCIATED`、`BIND_RUN_SCOPE_MISMATCH`、`BIND_PLUGIN_MISMATCH`、`BIND_DECLARATION_REQUIRED` | 400/409/404/410/403 | 除 `SERVICE_UNAVAILABLE` 外**不可重试**，不改绑定内容重发 |
| 中心不可达 | `KNOWLEDGE_BIND_SERVICE_UNAVAILABLE` | 503 | 可重试；**失败关闭，不回落本地库** |
| 回执 | 13 沿用 + 7 新增（见 §2.4） | 400/403/409/410 | 不重试错回执；修证据或重新签发 |
| 发布/撤回 | `RELEASE_*`（16 码；状态映射另含 `RELEASE_WITHDRAW_CONFLICT`） | 400/404/409 | 版本漂移需重读指针；撤回不可复活 |
| 学习/候选 | `LEARNING_*`（10 码） | 400/404/409 | 去项目化后重新提交，不覆盖写 |
| 工具面消费 | `KNOWLEDGE_CONSUME_*`（`LIVE_LIBRARY_DISABLED`/`LOCAL_SNAPSHOT_DISABLED`/`RUN_REF_INVALID`/`RESPONSE_INVALID`/`CONFLICT_LOCAL_SERVICE`/`FAILED`） | 仅工具返回 | 按提示改用固定消费；不猜项目 |

`knowledgeErrorStatus` 对未登记码一律 400——新增码必须同时登记状态映射，否则会被静默降级。

### 2.10 留痕与对账

- 每次候选/签发/回执/激活/发布/撤回/绑定都落事件与（或）回执行；V-03 结局只增不改，失败与被替代回执保留。
- 发布清单不可变、指针 CAS、撤回台账永久——三件事共同保证"旧 Run 不漂移、撤回可证、回滚不复活"。
- 对账口径：`bindId/bindDigest/bindingEpoch` ↔ Run 记录 `knowledge` 字段；`releaseId/manifestDigest` ↔ 发布清单；`receiptDigest` ↔ 激活记录。

---

## 第三章 实测复验（本票实际执行）

### 3.1 环境与命令

```text
Node: v24.9.0 (Windows, Git Bash)
包: packages/platform-knowledge (package.json version 0.1.0, store schema user_version 8)
命令: cd packages/platform-knowledge && node --test tests/*.test.mjs
```

### 3.2 结果计数（实际输出）

| 指标 | 实际值 |
|---|---:|
| 测试文件 | 31 |
| tests | 113 |
| pass | 113 |
| fail | 0 |
| cancelled / skipped / todo | 0 / 0 / 0 |
| duration | 8767 ms |
| 退出码 | 0 |

### 3.3 覆盖到的机制（测试文件 ↔ 断言）

| 机制 | 测试文件 |
|---|---|
| 绑定生成/幂等/过期/跨租户 | `binding-service.test.mjs`、`binding-http.test.mjs` |
| 跨 home 固定消费、迁移只搬引用不搬正文 | `binding-consume-pinned.test.mjs`、`binding-consume-migrate.test.mjs` |
| 发布 → 固定消费 → 不漂移、撤回不复活 | `publish-consume-release.test.mjs`、`pinned-snapshot.test.mjs`、`releases.test.mjs` |
| 工具面/legacy 不可自激活 | `publish-consume-activation.test.mjs` |
| V-01/V-02/V-03：权限/epoch/覆盖/CAS/漂移 | `validation-receipt.test.mjs`、`validation-receipt-identity.test.mjs`、`validation-receipt-cas.test.mjs` |
| 作用域/身份隔离/租户 i18n | `scope.test.mjs`、`scope-escalation.test.mjs`、`identity-scope.test.mjs`、`tenant-i18n.test.mjs`、`isolation.test.mjs` |
| 候选/草稿/偏好/学习个案 | `learning-cases.test.mjs`、`learning-protocol.test.mjs`、`preferences.test.mjs` |
| 快照只读/投影/证据/黄金/备份 | `snapshot-readonly.test.mjs`、`projection*.test.mjs`、`evidence.test.mjs`、`claim-evidence.test.mjs`、`golden.test.mjs`、`backup.test.mjs` |

测试只使用 `mkdtempSync` 自建合成库并在结束时删除；没有指向任何真实知识库路径。

### 3.4 NOT_RUN（如实声明，不替代为 PASS）

| 项 | 状态 | 原因/前置 |
|---|---|---|
| 真实模型 B/K 对照评测（召回、可证实采用、结果差异） | **NOT_RUN** | D29 §8：未启动模型、未消耗评测预算、无收益结论；需独立评阅与留出集通道 |
| 跨机/跨 home 真实固定消费（执行端删除本机库后由真实 Worker 消费） | **NOT_RUN** | D17：需目标执行域与 IT 隔离资源 |
| 目标环境撤回演练（试点账号/目标知识版本） | **NOT_RUN** | 本票不启动服务，不做部署验收 |
| HTTP/service 模式同步绑定（生产绑定策略实测） | **NOT_RUN**（且当前不可用） | Run 创建同步 vs D11 异步访问面；见 §2.7 接线现状 |
| `verify-all` 全量门禁 | **未运行**（按工单约束只跑本包） | 交付前由 D32/D36 统一执行 |

合成证据只证明机制在夹具上成立，不证明知识对真实任务有益，也不构成发布批准。

---

## 第四章 数据审计交接（暂停中）

### 4.1 事件与现状

1. 2026-11-26 执行了只读审计：枚举 21 个 sqlite，确认 4 个知识库；在线一致备份；逐条分类；生成 dry-run 清理计划。**未删除/修改源库，未提交推送**。
2. 随后主会话路由核验反馈：**无法证明当时会话由获准接触真实内容的公司内部模型提供服务**。审计**立即暂停**：不得继续读取源知识库、`review-private.txt`、`audit-private.json` 或备份正文。
3. 事实更正（已写入审计文件）：服务模型未确认，授权条件下的全文分类**未完成/未验收**；58 条命中与分类建议只是"此前生成的未验收结果"，不构成有效审计结论或清理依据；此前"已完成审计"的结束报告已撤回。

### 4.2 库清单与计数（引用审计，未重新读取）

| 库 | 历史 revision | 最新 id 数 | 命中 revision | 其中：去项目化 / 固定数据违规 |
|---|---:|---:|---:|---:|
| `.runtime/dsh-home/platform/knowledge.sqlite` | 21 | 18 | 0 | 0 / 0 |
| `.runtime/nw-employee-home/platform/knowledge.sqlite` | 22 | 18 | 6 | 6 / 0 |
| `.runtime/nw-platform-web/platform/knowledge.sqlite` | 35 | 28 | 10 | 8 / 2 |
| `.runtime/worker-home/platform/knowledge.sqlite` | 67 | 56 | 42 | 31 / 11 |
| 合计 | 145 | 120 | 58 | 45 / 13 |

四个库记录 scope 原始值均为 `plugin`（共享层）；辅助表的传播副本（worker-home `knowledge_validations` 25 条、`knowledge_events` 7 条；nw-platform-web events/tags 各 2 条）不能只删 revision 了事。

### 4.3 封存产物（`.runtime/data-audit/`，不增不删）

| 文件/目录 | 性质 | 访问限制 |
|---|---|---|
| `backup-2026-11-26T06-42-03-851Z/`（`manifest.json` + 每库 snapshot 与 raw 族） | 四库一致快照 + SHA256 + integrity_check | **含真实正文，仅内部授权访问**；不提交、不交外部并行会话 |
| `audit-private.json`（约 64MB）、`review-private.txt` | 逐条正文证据 | 同上，**外部模型不得读取** |
| `cleanup-plan.json`、`cleanup-kb.mjs` | 分类建议与 dry-run 脚本（`approvedOperations` 为空） | 只读；默认 dry-run，不自动构造删除 SQL |
| `audit-kb.mjs`、`build-report.mjs`、`inventory.json`、`find-*.txt` | 审计/报告工具与枚举结果 | 可读 |

交接观察（本票只核对了文件名与 manifest 元数据，未打开任何库）：备份目录中 `dsh-home/platform/knowledge.sqlite-shm` 的 mtime（14:54）晚于 manifest（14:42），说明快照在备份之后被再次打开过；恢复前必须按 manifest 逐库复核 SHA256 与 `integrity_check=ok`，不能假定"备份目录还在 = 备份有效"。

### 4.4 恢复前置条件（全部满足才可继续）

1. **路由修复**：无锡桌面模型路由从 8787 改到 8788（现行桥接以 8788 为准），旧 8787 桥不再作为服务来源。
2. **服务模型核验**：用**成功请求日志**（CC Switch `proxy_request_logs` 或网关日志）证明会话由获准的公司内部模型提供服务；不以模型自报为准。
3. **重新授权**：用户在确认后的会话中明确批准"继续读取/分类"，范围写明（哪些库、哪些表、是否含辅助表）。
4. **能力确认**：先只读复核 4 个库仍在原路径、`user_version` 与计数未漂移；发现漂移即中止并重做备份。
5. **重新备份**：停写窗口内重做在线一致备份 + `integrity_check`，与旧 `manifest.json` 对账（旧备份只作参照，不当作恢复首选）。
6. **批准文件**：对 `cleanup-plan.json` 逐条标注 `approved=true`、`approvalId`、批准依据、`planSha256`、允许删除的逐表 rowid/rowHash；未批准项保持不删。
7. **逐库事务执行**：`cleanup-kb.mjs --commit --approval=<文件>`，每库一个事务，失败回滚；跨库无全局事务，逐库留日志与恢复点；重建索引并核对 FTS/chunk/validation 依赖。
8. **恢复后复核**：计数、最新 id、撤回台账、seed 重导入与搜索一致性；去项目化改写与降 scope 不走删除脚本，按领域流程单独批准。

在此之前：**不读取、不分类、不删除、不恢复**；任何"看起来只是清理"的动作都按新票批准。

---

## 第五章 数据边界声明

本票（D35）执行记录（2026-11-26）：

| 项 | 事实 |
|---|---|
| 读取范围 | `docs/`（D05/D29/S1/审计/验证合同/backlog）、`packages/platform-knowledge/src` 与 `tests` 文件清单与关键片段、`packages/platform-control/src` 接线片段、`scripts/` 清单与两个验收脚本头尾 |
| 真实项目数据 | **未读取**：没有打开 `.runtime` 下任何真实项目目录/数据库 |
| 真实知识库 sqlite | **未打开**：没有对任何 `platform/knowledge.sqlite`/备份 `knowledge.sqlite` 建立连接；只列了 `.runtime/data-audit/` 的文件名与 `manifest.json` 元数据 |
| 私有审计正文 | **未读取**：`audit-private.json`、`review-private.txt` 与备份正文均未打开 |
| 写入 | 只新增本文件；未向任何知识库写入；未改实现代码 |
| 提交/推送/切分支 | 未提交、未推送、未切分支 |
| 测试数据 | 只使用包内自建合成库（OS 临时目录，测试结束删除） |

如后续工作要读真实项目数据或恢复审计，须先满足 §4.4 前置条件并另行批准；本声明不覆盖那之后的工作。

---

## 附录 A · 验收命令

```bash
cd packages/platform-knowledge && node --test tests/*.test.mjs
```

```bash
node scripts/check-development-standard.mjs
```