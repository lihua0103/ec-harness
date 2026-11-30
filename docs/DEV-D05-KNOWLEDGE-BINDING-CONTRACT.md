# DEV-D05 · 知识固定绑定与独立验证接口设计

**文档性质声明（先读此段）**

本文件是**接口设计草案**，不是已批准的合同、不是实现、也不是迁移授权。文中的接口名、字段、错误码和阶段划分是对 D11/D14/D17/D23 的**建议基线**，需经 K（知识/验证）与 P（平台/发布）两泳道评审后，才可作为实现依据。本文件不改变任何运行行为，也不声称任何设计已通过验证。

**本文件只做了只读代码核对与文档对照。** 没有读取任何真实临床正文、凭据或运行缓存；未执行测试、构建、`verify-all` 或跨机联调；未修改任何既有文件、未提交、未推送、未切分支。文中"现状"列的代码事实引用的是**观察时工作树**（HEAD `5e69596` 加在途未提交改动），不等于发布制品。

| 项目 | 值 |
|---|---|
| 文件编号 | DEV-D05（开发文档编号，非受控质量文件编号） |
| 版本 | v0.1 · 2026-11-26（首版草案） |
| 工单 | D05 · DP09/10 · S1 · K 泳道 · 5 人日 · 依赖：无 |
| 状态 | `DRAFT-DESIGN` — 未评审、未实现、未验证、未用于任何真实用途 |
| 上游依据 | [开发任务书 D05/D11/D17/D23](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#s1--冻结范围与合同)、[跨进程知识验证合同](PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md)、[ADR-0004](adr/ADR-0004-KNOWLEDGE-LEARNING-DATA-PLANE.md)、[架构评审稿 §5.2](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#52-从项目经验到正式消费) |
| 下游使用 | D11（绑定的服务实现）、D14（控制面关联 Run）、D17（跨 home 消费与迁移）、D23（独立回执落地）、D26（outbox 接胶）、D29（发布/撤回验证） |
| 不适用范围 | 不定义 UI 交互、不定义模型路由、不定义临床阈值；不替代 [运行合同](PLATFORM-RUN-LIFECYCLE-CONTRACT.md) 与 [身份数据合同](ENTERPRISE-IDENTITY-AND-DATA-CONTRACT.md)；不涉及真实项目数据的读取授权 |

---

## 0. 使用说明

### 0.1 编号规则

| 前缀 | 含义 | 归属泳道 |
|---|---|---|
| `B-xx` | 绑定接口（`bind` 族）：中心服务生成固定绑定 | K（D11） |
| `R-xx` | 受管 Run 读取接口（`readPinned`/`cite`）：Worker 按可信 Run 引用取修订 | K（D17）+ P（D14 接线） |
| `I-xx` | 交互路径接口（草稿/候选/发布）：员工与知识智能体经认证访问 | K（既有）+ P（路由） |
| `V-xx` | 独立验证接口（请求签发/回执应用/结局查询） | K（D23） |
| `P-xx` | 控制面内部关联契约（非知识服务 HTTP 面） | P（D14） |
| `M-x` | 迁移阶段 | K + P（D17） |
| `X-xx` | 错误码登记项（见 §2.5/§3.5/§5.2） | — |

规则：接口编号一经评审确认只追加，不重用；每接口必须写全**输入 / 返回 / 错误码 / 幂等与过期语义 / scope 字段**五项，缺一不得进入实现。

### 0.2 术语（避免三种"版本"混淆）

| 术语 | 本文件定义 | 现状代码对应 |
|---|---|---|
| `releasePointer.version` | 发布指针的 CAS 版本号（每次发布/回滚 +1） | `store.releasePointerSwitch` [store.ts:1205](../packages/platform-knowledge/src/store.ts#L1205) |
| `bindingEpoch` | 一次绑定计算所依据的发布指针版本（无指针时 `0`）+ 中心绑定序号；绑定自身的版本 | 尚无（本文件新增） |
| `executionEpoch` | 控制面派发租约/尝试的 epoch，用于回执一次性核验 | `ValidationRequest.executionEpoch` [validation-protocol.ts:18](../packages/platform-knowledge/src/validation-protocol.ts#L18)（当前未被核验） |
| `missing knowledge` | 应用声明消费知识、但无有效绑定的状态 | 现状静默缺省（[service.ts:2166](../packages/platform-control/src/service.ts#L2166)） |

---

## 1. 现状与断点

### 1.1 代码事实（现状栏）

| # | 现状事实 | 代码位置 |
|---|---|---|
| F1 | 知识访问分两条互不相通的路径：**Run 绑定向**走只读文件口，**交互/写入**走 `KnowledgeAccess` seam。注释明确写"Run 创建时的绑定……走 snapshot-readonly 只读文件口，保持同步事务语义"。 | [access.ts:1-5](../packages/platform-knowledge/src/access.ts#L1) |
| F2 | 控制面默认绑定源是**本地文件读取**：`readSnapshot` / `readReleasePointer` / `readActivePreferenceRefs` 直接 `node:sqlite` 只读打开 `knowledge.sqlite`；库缺失→`undefined`。 | [bootstrap.ts:27-57](../packages/platform-control/src/bootstrap.ts#L27)、[snapshot-readonly.ts:120-123](../packages/platform-knowledge/src/snapshot-readonly.ts#L120) |
| F3 | 控制面知识库路径缺省为 `resolve(resolveControlHome(), 'platform', 'knowledge.sqlite')`（配置的 `knowledgeStorePath` 也相对控制面 home 解析）；它与知识 bundle 的 `DSH_HOME` 只是**默认约定相同**，**分进程部署时这个文件对控制面不一定可达**。 | [bootstrap.ts:82-88](../packages/platform-control/src/bootstrap.ts#L82)、[config.ts:392-393](../packages/platform-control/src/config.ts#L392) |
| F4 | 交互面在分进程部署时走 `HttpKnowledgeAccess` → `createKnowledgeServiceServer`；主体放转发头（`x-dsh-subject/org/region`），**token 可不配置**，主体断言强度全部依赖上游通道。 | [access.ts:187-213](../packages/platform-knowledge/src/access.ts#L187)、[http.ts:14-36](../packages/platform-knowledge/src/http.ts#L14) |
| F5 | HTTP 面的身份适配器只校验 Bearer（若配置）和转发头是否存在/长度，**不校验 issuer/audience/有效期/撤权**；注释自述"不能直接作为员工入口"。 | [http.ts:16-36](../packages/platform-knowledge/src/http.ts#L16)、[架构稿 §2.2 DP05](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#22-较旧扫描应如何解读) |
| F6 | Run 创建时绑定发生在**本地 SQLite 写事务内部**：`store.transaction(...)` 开始后调用 `knowledgeSource`，随后 `runs.create`。 | [service.ts:2146](../packages/platform-control/src/service.ts#L2146)、[service.ts:2166-2168](../packages/platform-control/src/service.ts#L2166) |
| F7 | 应用声明 `knowledgePluginId` 但绑定源未装配/库缺失时，Run **静默无绑定**继续创建；测试把这一行为固化为"未声明知识域/未配置源时缺省，不伪造绑定"。D14 要求的"缺固定绑定拒绝"**当前未实现**。 | [service.ts:2166](../packages/platform-control/src/service.ts#L2166)、[run-knowledge.test.ts:99-110](../packages/platform-control/tests/run-knowledge.test.ts#L99) |
| F8 | 按 Run 解析快照的接缝 `setRunSnapshotResolver` 只在**同进程**装配时注入（cordis 内 `clinicalKnowledge` 与被控制服务同宿主）；HTTP 模式下无 resolver，`searchPinnedForRun` 直接失败。 | [service.ts:537-561](../packages/platform-knowledge/src/service.ts#L537)、[cordis.ts:74-104](../packages/platform-control/src/cordis.ts#L74) |
| F9 | Worker profile 的基线 bundle **包含平台知识 bundle**，其 `storePath` 相对 `DSH_HOME` 解析——每个 Run home 得到一个**自己的**知识库；该进程没有 Run 绑定 resolver，也没有中心服务地址。 | [setup-worker-profile.cjs:32-36](../scripts/setup-worker-profile.cjs#L32)、[cordis.ts:71](../packages/platform-knowledge/src/cordis.ts#L71) |
| F10 | 由此 Worker 端有两条错误出口：`platform_knowledge_search_run` 因无 resolver 抛 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`；`platform_knowledge_search` 读本 home 的**空活库**，返回"EMPTY"而非"未绑定"——**第二种会在界面上伪装成"知识里没有"**。 | [service.ts:551](../packages/platform-knowledge/src/service.ts#L551)、[cordis.ts:174](../packages/platform-knowledge/src/cordis.ts#L174)、[service.ts:521-535](../packages/platform-knowledge/src/service.ts#L521) |
| F11 | `/snapshot/resolve` HTTP 路由已存在且测试覆盖，但**控制面没有任何调用方**（只在测试里被调用）。 | [http.ts:164-175](../packages/platform-knowledge/src/http.ts#L164)、[http.test.mjs:129](../packages/platform-knowledge/tests/http.test.mjs#L129) |
| F12 | 发布感知快照本身已实现：指针存在时取清单条目，剔除撤回台账/非 ACTIVE/digest 不符/不可见条目，并并入当前项目域 ACTIVE 条目。 | [snapshot-readonly.ts:55-118](../packages/platform-knowledge/src/snapshot-readonly.ts#L55) |
| F13 | `RunRecord.knowledge` 只存引用（`snapshotDigest/total/pluginId/projectId/orgId/region/boundAt/records/release/preferences`），可重放固定修订集合。 | [store.ts:150-168](../packages/platform-control/src/store.ts#L150) |
| F14 | 绑定时**没有校验 release.audience**：指针查询键只有 `(plugin_id, org_id, region)`；`audience` 只是清单里的字符串。 | [snapshot-readonly.ts:200-229](../packages/platform-knowledge/src/snapshot-readonly.ts#L200)、[service.ts:909-911](../packages/platform-knowledge/src/service.ts#L909) |
| F15 | 独立验证请求/回执的数据结构已存在（`requestId/idempotencyKey/actor/candidateDigest/validatorDigest/caseSetDigest/executionEpoch`），且 `verifyValidationReceipt` 只校验执行器白名单、请求摘要、结果非空、结果形状——**不校验 epoch、不校验一次性权限、白名单由调用方传入**。 | [validation-protocol.ts:6-34](../packages/platform-knowledge/src/validation-protocol.ts#L6)、[validation-protocol.ts:81-95](../packages/platform-knowledge/src/validation-protocol.ts#L81) |
| F16 | `validateWithReceipt` 接收调用方给的 `request` 对象；`executionEpoch` 参数只做形状校验（≥1），**从未与任何租约/请求记录比对**；HTTP 路由表**没有回执路由**，回执只能同进程调用。 | [service.ts:1184-1191](../packages/platform-knowledge/src/service.ts#L1184)、[service.ts:1143/1161](../packages/platform-knowledge/src/service.ts#L1143)、[http.ts:87-176](../packages/platform-knowledge/src/http.ts#L87) |
| F17 | 回执一次性与 CAS 已有部分实现：回执摘要重复投递幂等返回原结局；同请求第二份不同回执抛 `KNOWLEDGE_RECEIPT_ALREADY_APPLIED`；事务内重读候选，修订/digest/状态不符只记 `VALIDATION_RECEIPT_STALE` 事件、不激活；激活按"声明的全部 claims 被已安装套件覆盖"判定。 | [service.ts:1235-1246](../packages/platform-knowledge/src/service.ts#L1235)、[service.ts:1259-1293](../packages/platform-knowledge/src/service.ts#L1259)、[service.ts:1219-1232](../packages/platform-knowledge/src/service.ts#L1219) |
| F18 | 回执结局只落 `knowledge_receipts` + 事件行，没有"已分析/不产出/候选/重试"的**持久投影**；捕获 outbox 只投递投影事件，不承载回执通道。 | [service.ts:1305-1316](../packages/platform-knowledge/src/service.ts#L1305)、[service.ts:3323-3368](../packages/platform-control/src/service.ts#L3323) |
| F19 | 控制面备份范围**明确不含知识库**（`knowledgeStore: false`）。迁移的备份/对账要求必须另行登记，不能引用现有备份声明。 | [service.ts:3087-3102](../packages/platform-control/src/service.ts#L3087) |
| F20 | 应用描述校验按字段逐个检查、**不拒绝未知字段**；发布清单重建用显式字段白名单——新增描述字段若不同步加入清单，会被**静默丢弃**（代码注释已记录同类事故）。 | [registry.ts:121-146](../packages/platform-control/src/registry.ts#L121)、[release-manifest.ts:126-141](../packages/platform-control/src/release-manifest.ts#L126) |
| F21 | 发布/撤回/回滚的写入面语义完整：发布要求条目为当前 ACTIVE 且同插件同租户；指针 CAS 按 `expectedVersion`；撤回按 (knowledgeId, revision) 入台账，回滚不复活撤回条目。 | [service.ts:897-963](../packages/platform-knowledge/src/service.ts#L897)、[service.ts:965-1012](../packages/platform-knowledge/src/service.ts#L965)、[store.ts:1205-1230](../packages/platform-knowledge/src/store.ts#L1205) |
| F22 | 控制面写权限走 `PlatformAction`（`knowledge.release.read/publish/withdraw/rollback`），知识 HTTP 面本身**不做角色鉴权**，只做主体/租户派生。 | [policy.ts:62-65](../packages/platform-control/src/policy.ts#L62)、[service.ts:585-607](../packages/platform-control/src/service.ts#L585) |

### 1.2 断点清单与目标（目标栏）

| 断点 | 现状 → 问题 | 目标（本文件定义） | 负责工单 |
|---|---|---|---|
| **G1 绑定源分裂** | 本地文件口为 Run 绑定唯一来源（F1/F2/F3）；跨机/跨 home 无法绑定 | 中心服务 `B-01 bindKnowledge` 生成带版本/时效/摘要的绑定引用；控制面只做原子关联（`P-01`） | D11, D14 |
| **G2 静默无绑定** | 声明知识域但无绑定照样建 Run（F7） | 无有效绑定且未显式声明不消费 → 拒绝（`KNOWLEDGE_BIND_DECLARATION_REQUIRED`）；显式声明不消费 → 记录 `declared-none`，**不回落活库** | D14, D17 |
| **G3 网络不在事务内** | 绑定调用当前发生在写事务里（F6）；改服务口后若照搬即把网络调用塞进 SQLite 事务 | 绑定在事务**之前**取得；事务内只校验并与 Run 原子落引用（`P-01`）；失败走幂等补偿/待处理（`P-02`） | D14 |
| **G4 Worker 无固定消费** | Worker 要么报无绑定、要么读自己的空活库并报 EMPTY（F9/F10） | `R-01 readPinned` 只认可信 Run 引用；本地快照路径降级为受控开发开关；服务不可用即失败关闭 | D17 |
| **G5 交互与信任边界** | HTTP 面 token 可空、身份只靠转发头（F4/F5） | `I-xx` 只接受受信通道转发的已认证主体；企业模式必须配置服务凭据与 audience；**回执与绑定路由不走员工入口** | D11, D03/D09 |
| **G6 回执无一次性权限/epoch** | `request` 由调用方自造，epoch 不核验，白名单由调用方传（F15/F16） | `V-01` 中心签发请求 + 一次性回执权限（绑定 requestId/epoch/执行实例）；`V-02` 核验权限、epoch、摘要与 CAS | D23 |
| **G7 结局无持久化** | 回执结局只有回执表与事件（F18） | `V-03` 持久投影：ANALYSED / NO_OUTPUT / CANDIDATE / RETRY（含失败与替代回执留档） | D23 |
| **G8 受众未参与绑定** | 发布 audience 只是字符串（F14） | 绑定时把 `audience`（或场景/项目范围）作为可见性条件之一；不匹配即 `excluded`（需外部裁决，见 §6） | D11 |
| **G9 备份未覆盖知识库** | 控制面备份声明不含知识库（F19） | §4 迁移前置：单独登记知识库备份/对账窗口与责任人 | D17 |

**结论（现状）：** 固定绑定所需的**数据语义**（发布感知快照、撤回排除、只读重放、CAS 指针、claims/coverage 激活）已具备；缺的是**服务化边界、一次性权限与 epoch、Worker 消费路径、失败语义与迁移操作**。本文件不重建知识库，只把这些已存在的语义搬到可授权的接口上。

---

## 2. 三角色接口草案

三角色分工（与[验证合同 §2](PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md#2-职责与可信来源)一致）：

| 角色 | 唯一职责 | 不得做 |
|---|---|---|
| **中心知识服务（K 边）** | 唯一写者：知识/发布/撤回/验证回执/绑定生成/绑定审计 | 不执行 Worker 业务、不代业务裁定 |
| **控制面（P/I 边）** | 唯一写 Run/Work/outbox：取得绑定、原子关联、派发前复核、捕获投影 | 不写知识库、不自行判定"已验证"、不在 SQLite 事务内发网络请求 |
| **受管 Worker（执行域）** | 按可信 Run 引用读取固定修订；提交候选（不激活）；提交引用（cite） | 不读本机临时/活库冒充绑定、不提供客户端快照、不携带自报身份 |

### 2.0 接口清单（16 条）

| 族 | 编号 | 接口 | 形态 | 新增/沿用 |
|---|---|---|---|---|
| B（绑定，K） | B-01 | `bindKnowledge` | 服务 HTTP（服务身份） | 新增 |
| | B-02 | `getBinding` | 服务 HTTP | 新增 |
| | B-03 | `revalidateBinding` | 服务 HTTP | 新增 |
| R（Run 读取，K+P） | R-01 | `readPinned` | 服务 HTTP（经控制面代理） | 新增（草稿，复用 `searchPinned` 返回形状） |
| | R-02 | `cite`（按 runRef） | 服务 HTTP | 改形（现 `cite` 需客户端快照） |
| I（交互，K） | I-01 | 草稿 create/list/update/delete | 既有端点 | 沿用 + 分权/凭据要求 |
| | I-02 | 候选 propose | 既有端点 | 沿用 |
| | I-03 | 发布 | 既有端点 | 沿用 |
| | I-04 | 撤回 | 既有端点 | 沿用 |
| | I-05 | 回滚 | 既有端点 | 沿用 |
| | I-06 | 指针查询 | 既有端点 | 沿用 |
| V（独立验证，K） | V-01 | `issueValidationRequest` | 服务 HTTP（签发权限） | 新增（扩展既有结构） |
| | V-02 | `applyValidationReceipt` | 服务间通道（不进员工入口） | 新增（既有 `validateWithReceipt` 为同进程胚形） |
| | V-03 | `queryValidationOutcome` | 服务 HTTP | 新增（需新投影表） |
| P（控制面关联，P） | P-01 | `attachKnowledgeBind` | 控制面内部契约 | 新增（改造 `createWorkRun` 时序） |
| | P-02 | `knowledge_binding_pending` | 控制面表 + 泵 | 新增 |

合计 **16 条**：B 3、R 2、I 6、V 3、P 2；其中**新增 10 条**、**沿用既有端点 6 条**（I 族）。I 族不新增错误码；B/R/V/P 族共新增 19 个 `KNOWLEDGE_*` 码（§5.2.1）。

### 2.1 `bind` 族（K，服务化）

#### B-01 `bindKnowledge` — 生成固定绑定

| 项 | 内容 |
|---|---|
| **调用方** | 仅控制面（服务身份，非员工）；`X-xx` 见 §2.5 |
| **输入（主体）** | 无 actor 参数；主体由 authenticator 从连接派生（`KnowledgePrincipal`）。请求体**不得**携带 `actorId/orgId/region`（携带即 `KNOWLEDGE_SCOPE_ESCALATION`，沿用现状规则 [http.ts:81-82](../packages/platform-knowledge/src/http.ts#L81)） |
| **输入（作用域）** | `pluginId`（= 应用描述 `knowledgePluginId`）、`projectId`、`scenario?`、`edc?`、`locale?`、`appId`、`appVersion`、`releaseDigest` |
| **输入（请求控制）** | `idempotencyKey`（控制面生成，建议 `bind:<runId|workId>:<attemptSeq>`）、`requestedTtlSeconds`（可选，1–86400，缺省 900）、`expectedReleaseVersion?`（可选 CAS 前置条件） |
| **返回** | `KnowledgeBind`（见下） |
| **前提校验** | 插件已登记知识域；项目在可信范围内；租户来自主体；发布指针存在时按清单解析，不存在时按活库 ACTIVE 解析（沿用 [snapshot-readonly.ts:130-191](../packages/platform-knowledge/src/snapshot-readonly.ts#L130)） |
| **幂等** | 键 = `idempotencyKey`；同键**同内容**→返回同一 `bindId/bindingEpoch`（`duplicate: true`）；同键**异内容**→`KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT`（409）。内容摘要 = `digest({scope, projectId, pluginId, scenario, appId, appVersion, releaseDigest, expectedReleaseVersion})` |
| **过期语义** | `validUntil = issuedAt + requestedTtlSeconds`。**过期绑定不得被关联**（`P-01` 拒绝）也不得被读取（`R-01` 拒绝）；过期不自动续期，续期=新请求新绑定 |
| **不变性** | 绑定一经发出不可变：`bindDigest` 内容寻址；修订集合/排除项/发布指针的快照事实全部入摘要，服务端按 `bindId` 只读返回 |
| **scope 字段** | 返回必须显式带 `orgId/region/projectId/pluginId/scenario/audience?`；缺失即视为未绑定 |

```ts
interface KnowledgeBind {
  bindId: string;                 // uuid；审计与引用键
  bindingEpoch: number;           // releasePointer.version（无指针=0）· 100000 + 绑定序号
  bindDigest: string;             // digest({bindId, bindingEpoch, scope, snapshot, release?, excluded, policy})
  issuedAt: string; validUntil: string;
  scope: { orgId: string; region: string; projectId: string; pluginId: string; scenario?: string };
  app: { appId: string; appVersion: string; releaseDigest: string };
  snapshot: { context: KnowledgeContext; records: Array<{knowledgeId: string; revision: number; contentDigest: string}>;
              snapshotDigest: string; total: number };
  release?: { releaseId: string; version: number; manifestDigest: string; audience: string };
  excluded: Array<{ knowledgeId: string; revision: number;
                    reason: 'WITHDRAWN'|'NOT_VISIBLE'|'UNAVAILABLE'|'TAMPERED'|'NON_ACTIVE'|'AUDIENCE_MISMATCH' }>;
  policy: { declaration: 'consumes'|'declared-none'; mode: 'PINNED'|'EMPTY_PINNED' };  // EMPTY_PINNED=0 条也是有效绑定
}
```

**错误码（B-01）**

| 码 | HTTP | 语义 | 是否新增 |
|---|---|---:|---|
| `KNOWLEDGE_AUTH_REQUIRED` / `KNOWLEDGE_AUTH_SUBJECT_REQUIRED` | 401 | 通道凭据缺失/主体缺失 | 沿用 |
| `KNOWLEDGE_SCOPE_ESCALATION` | 400 | 请求体携带越权 org/region | 沿用 |
| `KNOWLEDGE_SCOPE_UNAVAILABLE` | 400 | 部署与身份都无 org/region，企业模式拒绝跨租户绑定 | 沿用（[service.ts:423-441](../packages/platform-control/src/service.ts#L423)） |
| `KNOWLEDGE_BIND_REQUEST_INVALID` | 400 | 字段缺失/超长/类型错/ttl 越界 | **新增** |
| `KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT` | 409 | 同键异内容 | **新增** |
| `KNOWLEDGE_BIND_NOT_FOUND` | 404 | bindId 不存在或跨租户（掩蔽） | **新增** |
| `KNOWLEDGE_BIND_EXPIRED` | 410 | 已过 `validUntil` | **新增** |
| `KNOWLEDGE_BIND_STALE` | 409 | `expectedReleaseVersion` 与当前指针不符 | **新增** |
| `KNOWLEDGE_BIND_SCOPE_MISMATCH` | 403 | 绑定 scope 与请求 scope 不一致 | **新增** |

#### B-02 `getBinding` — 只读复核

输入 `{ bindId, bindDigest? }`；返回同结构 `KnowledgeBind`（或 404）。幂等只读；**不延长有效期**。用途：控制面补写引用、审计对账、D26 发布对账。错误码：`KNOWLEDGE_BIND_NOT_FOUND`、`KNOWLEDGE_BIND_SCOPE_MISMATCH`（跨租户掩蔽为 404）。

#### B-03 `revalidateBinding` — 派发前复核

输入 `{ bindId, bindDigest, need: 'records'|'digest-only' }`；返回 `{ valid: true, bindingEpoch, currentReleaseVersion } | { valid:false, reason: 'EXPIRED'|'RELEASE_MOVED'|'WITHDRAWN_ENTRIES'|'AUTH_REVOKED' }`。

- **语义**：只回答"这个绑定现在还能不能按原引用消费"，**不改写**已绑定 Run 的引用。发布已前进但 Run 未过期 → `valid:true` 且 `currentReleaseVersion` 不同（历史 Run 不漂移是既有保证，[snapshot-readonly.ts:4-5](../packages/platform-knowledge/src/snapshot-readonly.ts#L4)）；条目被撤回 → `WITHDRAWN_ENTRIES`，附受影响 `knowledgeId/revision`。
- **幂等**：只读。**过期**：绑定过期即 `EXPIRED`；`AUTH_REVOKED` 由调用方（控制面）按身份系统结论输入，知识服务不推断。
- **落地要求（D14）**：派发前必须调用并拒绝失败；**不得**以"上次创建时成功"代替。

### 2.2 `readPinned` 族（受管 Run 关联 → 已授权固定修订集合 + excluded）

#### R-01 `readPinned` — 按 Run 读取固定修订

| 项 | 内容 |
|---|---|
| **调用方** | Worker（经控制面/中心授权）与工作台只读观察（窄权限）；**不接受客户端快照参数** |
| **输入（runRef）** | `runId` + `launchRef: { launchId, fencingToken }`（受管派发时必填，[store.ts:258-260](../packages/platform-control/src/store.ts#L258)）；无 launchRef 的调用按"工作台观察"处理，仅返回元数据与摘要，**不返回正文** |
| **输入（收窄）** | `pluginId/projectId`（必须与绑定一致，只准收窄）、`scenario?/edc?/locale?`、`query?`、`states?`、`topics?`、`offset/limit` |
| **服务端解析** | 从控制面 Run 记录还原 `RunRecord.knowledge`（[store.ts:150-168](../packages/platform-control/src/store.ts#L150)），**不信任请求体携带的 snapshot/records**；HTTP 模式下由控制面代理本接口（控制面持有 Run 存储） |
| **返回** | `{ bind: {bindId, bindingEpoch, bindDigest, snapshotDigest, total}, items, total, offset, nextOffset, resultDigest, evidence: { status: 'BOUND'|'DEGRADED'|'EMPTY'|'UNBOUND', snapshot, returned, excluded } }` —— 与既有 `searchPinned` 返回形状一致（[service.ts:515-535](../packages/platform-knowledge/src/service.ts#L515)） |
| **排除语义** | 逐条给理由：`UNAVAILABLE`、`TAMPERED`、`NOT_VISIBLE`、`REVOKED`/`CONFLICT`、`WITHDRAWN`（沿用 [service.ts:476-500](../packages/platform-knowledge/src/service.ts#L476)）；撤回"新旧 Run 都失效"（[service.ts:495-500](../packages/platform-knowledge/src/service.ts#L495)） |
| **幂等** | 只读幂等；同输入同 `resultDigest`。**过期语义**：无自身有效期；但每次调用都**重新校验当前授权与撤回台账**，撤权/撤回立即生效 |
| **scope 字段** | 返回 `bind.scope`（org/region/project/plugin/scenario）；请求 scope 与绑定不一致即拒绝 |

**错误码（R-01）**

| 码 | HTTP | 语义 | 新增 |
|---|---|---:|---|
| `KNOWLEDGE_BIND_RUN_NOT_FOUND` | 404 | Run 不存在或不属于调用方（掩蔽） | **新增** |
| `KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED` | 409 | Run 存在但无知识绑定 | **新增**（替代在 Worker 端观测到的 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`，该码保留给同进程工具） |
| `KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH` | 403 | Run 属于其他项目/租户，或 launchId/fencingToken 与在途尝试不符 | **新增** |
| `KNOWLEDGE_BIND_PLUGIN_MISMATCH` | 409 | 调用上下文插件 ≠ 绑定插件 | **新增** |
| `KNOWLEDGE_BIND_SERVICE_UNAVAILABLE` | 503 | 中心不可达（调用方必须失败关闭，**不得回落本地库**） | **新增** |

#### R-02 `cite` — 记录最终引用

输入 `{ runRef, refs: [{knowledgeId, revision, contentDigest?}], citedBy? }`；返回 `{ recorded, existing, rejected: [{knowledgeId, revision, reason: 'NOT_IN_SNAPSHOT'|'DIGEST_MISMATCH'}] }`。

- **与现状差异**：现状 `cite` 需要调用方提供 `snapshot` 并校验其摘要（[service.ts:563-606](../packages/platform-knowledge/src/service.ts#L563)）；本接口**从 runRef 解析绑定**，不再接受 snapshot。
- **幂等**：同 (runId, knowledgeId, revision) 重复提交 → `existing`；引用上限 256（沿用）。**过期**：无；撤回后引用事实保留（审计），但正文不可再取。
- **错误码**：`KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED`、`KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH`、`KNOWLEDGE_CITATION_INVALID`（沿用）、`KNOWLEDGE_BIND_SERVICE_UNAVAILABLE`。

### 2.3 交互路径（草稿 / 候选 / 发布）

交互路径是**人/知识智能体**经认证通道访问的写入面，与 Worker 执行面分权（[验证合同 §2](PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md#2-职责与可信来源)）。以下 `I-xx` **均可复用既有端点**（[http.ts:87-176](../packages/platform-knowledge/src/http.ts#L87)），本设计只补三件事：服务凭据必配、路由分权、绑定/回执路由不得出现在员工入口。

| 编号 | 操作 | 输入要点 | 返回 | 幂等 / 过期 | 现状端点 |
|---|---|---|---|---|---|
| **I-01** | 草稿创建/列出/更新/删除 | 主体派生 owner；`pluginId?`、`title`、`body`、`expectedRevision` | `PersonalDraftRecord` | 版本比较更新（过期修订拒绝 `PERSONAL_DRAFT_REVISION_STALE`）；删除=墓碑 | `/drafts/{create,list,update,delete}` 沿用 |
| **I-02** | 候选提出（学习个案 → 候选） | `caseId`、`contributionConfirmed`、`idempotencyKey`、`draft` | `{knowledgeId, revision, contentDigest, duplicate}` | 同键同内容→原回执；异内容→`LEARNING_PROPOSAL_CONFLICT`；**永不直接 ACTIVE** | `/learning/cases/propose` 沿用 |
| **I-03** | 发布 | `pluginId/audience/entries/expectedVersion/evalReportRef?` | `{release, pointer}` | 指针 CAS `expectedVersion`；entries 必须同插件同租户当前 ACTIVE | `/releases/publish` 沿用 |
| **I-04** | 撤回 | `releaseId/reason` | `{entries, affectedReleases}` | 二次撤回→`RELEASE_ALREADY_WITHDRAWN`；台账永久生效，回滚不复活 | `/releases/withdraw` 沿用 |
| **I-05** | 回滚 | `pluginId/expectedVersion/toReleaseId?/reason` | `{pointer, release}` | 目标必须 CURRENT；指针 CAS | `/releases/rollback` 沿用 |
| **I-06** | 指针查询 | `pluginId` | `KnowledgeReleasePointer` | 只读 | `/releases/pointer` 沿用 |

**分权要求（新增，D11）**

1. **员工/模型入口不挂** `/binding/*`、`/receipt/*`、`/snapshot/resolve`：这些是服务间路由。控制面按路径前缀拒绝转发（现由平台 Host 前缀代理统一转发，需新增白名单，[架构稿 §2.1 原生入口](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#21-插件包及运行面的盘点)）。
2. **企业模式必须显式配置 `knowledgeServiceToken`**；未配置时（现状 token 可空，[http.ts:16-19](../packages/platform-knowledge/src/http.ts#L16)）服务启动应在企业模式下拒绝或降级为不可用，而不是接受无凭据连接。
3. **发布/撤回/回滚的角色鉴权在控制面**（`knowledge.release.*`，[policy.ts:62-65](../packages/platform-control/src/policy.ts#L62)）；知识 HTTP 面只保证"主体不可自报、租户不可越界"，**不得**再长出一套角色系统。
4. **普通 Agent 可提交候选（I-02），不得调用 I-03/I-04/I-05**；这三项只能由持有 operator 策略的控制面会话发起。

**交互路径错误码**：沿用现有集合（`PREFERENCE_*`/`PERSONAL_DRAFT_*`/`LEARNING_*`/`RELEASE_*`/`KNOWLEDGE_SCOPE_ESCALATION`/`KNOWLEDGE_AUTH_REQUIRED`）；**不新增**。`knowledgeErrorStatus` 对未登记码一律 400（[http.ts:58-63](../packages/platform-knowledge/src/http.ts#L58)），所以新增码必须同时登记到状态映射，否则会被静默降级为 400——登记清单见 §5.2。

### 2.4 独立验证接口（V 族，D23）

#### V-01 `issueValidationRequest` — 中心签发请求 + 一次性回执权限

输入 `{ pluginId, projectId?, knowledgeId, revision, validatorId, executionEpoch, executorId }`；服务端**从 store 读取候选与已安装套件**（不接受模型自报摘要），产出：

```ts
interface ValidationRequestV2 extends ValidationRequest {   // 兼容既有字段
  executionPlanDigest: string;      // 控制面派发计划摘要
  runtimeBundleDigest: string;      // 执行制品闭包摘要
  receiptPermission: { permissionId: string; issuedTo: string;   // executorId
                       requestId: string; executionEpoch: number;
                       issuedAt: string; expiresAt: string; nonce: string };
}
```

- 前提：候选是 CANDIDATE、非 `project_decision`、证据齐（preconditions/counterexamples/sources）、套件注册且含正/反/边界三组（沿用 [service.ts:1148-1161](../packages/platform-knowledge/src/service.ts#L1148)）。
- 幂等：同 `(knowledgeId, revision, candidateDigest, validatorDigest, caseSetDigest, executionEpoch)` → 返回同一 request（`duplicate: true`），**权限不重新签发**；epoch 变化才签发新请求/新权限。
- 过期：`receiptPermission.expiresAt` 到期即不可用；请求本身不因过期删除（审计保留），但过期回执按 `KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED` 拒绝。
- scope：`pluginId/projectId/orgId/region` 全量写入请求与权限，回执必须逐项一致。

#### V-02 `applyValidationReceipt` — 回执核验 + CAS 激活

输入 `{ requestId, executionEpoch, receipt, permissionId }`；中心依次校验（顺序即拒绝优先级）：

1. 权限存在、未过期、`issuedTo`/`requestId`/`executionEpoch` 与请求一致（`KNOWLEDGE_RECEIPT_PERMISSION_ABSENT` / `_EXPIRED` / `_EPOCH_MISMATCH` / `_EXECUTOR_MISMATCH`）。
2. 执行器在**服务端批准的目录**内（不采用调用方传入的白名单；现状为调用参数，[service.ts:1190](../packages/platform-knowledge/src/service.ts#L1190)）。
3. 请求/回执摘要、候选 digest、validator version+artifact digest、caseSet digest、plan/bundle digest 全一致（沿用 `KNOWLEDGE_REQUEST_DIGEST_MISMATCH`、`KNOWLEDGE_VALIDATOR_CHANGED`、`KNOWLEDGE_CASE_SET_CHANGED`）。
4. **非空覆盖**：results 非空且与套件用例一一对应、无重复、组别正确、期望摘要一致；声明的 claims 必须全部被覆盖（沿用 `KNOWLEDGE_RECEIPT_CASE_COUNT_MISMATCH`/`_CASE_MISMATCH`/`_GROUP_MISMATCH`/`_EXPECTATION_MISMATCH`；新增 `KNOWLEDGE_RECEIPT_COVERAGE_EMPTY`）。
5. **一次性回执**：同回执摘要重复 → 幂等返回原结局；同 requestId 第二份不同回执 → `KNOWLEDGE_RECEIPT_ALREADY_APPLIED`（沿用）。
6. **CAS 激活**（事务内）：`expectedRevision`、`expectedContentDigest`、`expectedValidatorDigest`、`expectedExecutionEpoch`、状态仍为 CANDIDATE、无撤回台账命中；任一不符 → 只记 stale 回执并拒绝（沿用 `VALIDATION_RECEIPT_STALE` 事件语义，新增错误码 `KNOWLEDGE_RECEIPT_REVISION_DRIFT`）。

返回 `{ receiptDigest, state, reason?, validationScope: 'CONTENT_CLAIMS'|'TOOL_REGRESSION_ONLY', duplicate, supersededReceipts[] }`。

#### V-03 `queryValidationOutcome` — 结局持久投影（D23）

返回 `{ knowledgeId, revision, candidateDigest, outcomes: Array<{ kind: 'ANALYSED'|'NO_OUTPUT'|'CANDIDATE'|'RETRY', at, reason?, receiptDigest?, supersededBy? }>, lastActivation?: {receiptDigest, at, executionEpoch} }`。

- **只增不改**：失败/被替代回执保留（[验证合同 §4](PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md#4-validationreceipt-与状态提交)）；"已分析但不产出"是有效结局。
- 幂等只读；scope 强制；`project_decision` 永不由技术验证提升为跨项目方法（沿用 [验证合同 §4](PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md#4-validationreceipt-与状态提交)）。
- 现状缺口：只有回执表与事件行（F18），`ANALYSED/NO_OUTPUT` 无存储位置；本接口要求新增投影表与幂等键 `(knowledgeId, revision, outcomeKind, receiptDigest?)`。

### 2.5 控制面内部关联契约（P 族，D14）

#### P-01 `attachKnowledgeBind` — 原子关联 Run 与引用

**时序（强制）**

```text
1. 事务外：解析 Run 的可信 scope（effectiveKnowledgeScope）→ 调 B-01 取得 KnowledgeBind（网络）
2. 事务外：校验 bind.scope == run scope、projectId、pluginId、appId/appVersion/releaseDigest、validUntil 未过、bindDigest 可重算
3. 事务内（store.transaction）：仅做本地校验 + 写入 RunRecord.knowledge（引用）+ inputBaseline + audit
4. 事务内失败 → 抛 PlatformError；网络已完成，不需要回滚远端
5. 事务提交后：失败补偿不存在于成功路径；若 2 步失败 → 见 P-02
```

对应现状改造点：把 [service.ts:2166](../packages/platform-control/src/service.ts#L2166) 的绑定调用移到 [service.ts:2146](../packages/platform-control/src/service.ts#L2146) 事务之前；事务内只保留 [service.ts:2181](../packages/platform-control/src/service.ts#L2181) 的引用写入。

**RunRecord.knowledge 扩展（只增字段）**

```ts
knowledge?: {
  ...现状字段,
  bindId: string; bindDigest: string; bindingEpoch: number;
  declaration: 'consumes'|'declared-none';
  excluded?: Array<{knowledgeId: string; revision: number; reason: string}>;  // 不回传正文
  audience?: string;
};
```

**拒绝条件**：声明 `consumes` 但无 bind → `KNOWLEDGE_BIND_DECLARATION_REQUIRED`；bind 过期 → `KNOWLEDGE_BIND_EXPIRED`；scope/项目/发布不符 → `KNOWLEDGE_BIND_SCOPE_MISMATCH` / `KNOWLEDGE_BIND_STALE`；中心不可达 → `KNOWLEDGE_BIND_SERVICE_UNAVAILABLE`（**不得**回落文件口，除非部署显式处于 `M1` 迁移态，见 §4）。

#### P-02 `knowledge_binding_pending` — 待处理队列

- 触发：仅在**允许延迟绑定**的场景（如已创建但未派发的 Run）——中心短暂不可用时，Run 以 `knowledge.state='PENDING'` 落库并**不得派发**；派发前必须完成绑定，否则拒绝派发。
- 表形态：`run_id PRIMARY KEY, idempotency_key, state(PENDING|BOUND|DEAD), attempts, next_attempt_at, last_error, created_at, updated_at`；泵与知识捕获 outbox 同拍（[service.ts:3323-3368](../packages/platform-control/src/service.ts#L3323)），退避+死信+人工重放。
- 幂等：键 `(run_id, idempotency_key)`；写者唯一=控制面 pump。
- 语义要求：**创建 Run 默认不进入 PENDING**（拒绝比排队诚实）；PENDING 只用于人明确选择"排等待处理"的场景，且界面必须显示"知识未绑定，不会执行"。

---

## 3. 独立验证回执合同（字段、权限、CAS、拒绝语义）

### 3.1 回执字段（必须齐全）

| 字段 | 含义 | 现状 | 要求 |
|---|---|---|---|
| `requestId` | 中心签发的请求 ID | 有 | 不得由执行器自造；必须能在中心按 ID 查到签发记录 |
| `executionEpoch` | 派发租约 epoch | 有字段、**未核验** | 必须与请求签发时的 epoch 及一次性权限一致 |
| `candidateDigest` | 候选内容摘要 | 有（`bindRequestCandidate`） | 必须与当前修订实时一致 |
| `validatorVersion` / `validatorArtifactDigest` | 验证器版本与实现制品摘要 | version 有；artifact digest 字段名现为 `validatorDigest`（套件内容摘要） | 补"实现制品摘要"，与目录声明一致 |
| `caseSetDigest` | 固定测试集摘要 | 有 | 用例集合变更即拒绝旧证据 |
| `executionPlanDigest` / `runtimeBundleDigest` | 执行计划与制品闭包 | **无** | 新增；把"谁在什么环境下跑"绑进回执 |
| `permissionId` / `nonce` | 一次性回执权限 | **无** | 新增；服务端签发、一次性、绑定请求与执行实例 |
| `results[]` | 逐项结果（id/group/passed/actualDigest/expectedDigest） | 有 | 非空、无重复、逐项有实际执行事实 |
| `coverage` | 声明 claims 与覆盖 claims | 有（服务端计算） | 由中心计算，执行器不得自报覆盖 |
| `recordedAt` / 运行起止 / 退出事实 / 日志引用 | 审计字段 | 部分 | 新增起止与退出事实；日志引用不得含正文 |

### 3.2 CAS 激活条件（全部满足才 ACTIVE）

1. 请求与权限有效（未过期、未使用、执行器匹配、epoch 匹配）。
2. 候选当前修订 == `expectedRevision`，当前 `contentDigest` == `expectedContentDigest`。
3. 候选状态仍为 `CANDIDATE`，且 `kind !== 'project_decision'`。
4. 已安装套件摘要 == 请求里的 `validatorDigest`，且 coverage 条目的 `candidateDigest` 与当前内容一致。
5. 声明 claims 非空且**全部**被覆盖；用例三组齐全、逐项通过；证据条目（若有）指向本次实际通过的用例。
6. 无撤回台账命中该 (knowledgeId, revision)；同请求无第二份有效回执。
7. 上述判断与写状态在**同一事务**内完成（沿用 [service.ts:1250-1304](../packages/platform-knowledge/src/service.ts#L1250) 的模式）。

### 3.3 拒绝语义（不得静默转通过）

| 情况 | 结果 | 留痕 | 错误/事件 |
|---|---|---|---|
| 空覆盖（0 用例/0 results/0 claims） | 不激活 | 回执入库为证据；投影 `NO_OUTPUT` 或 `RETRY` | `KNOWLEDGE_RECEIPT_COVERAGE_EMPTY`；`VALIDATION_SCOPE_INSUFFICIENT` |
| 回执重放（同回执摘要） | 幂等返回原结局 | 不新增行 | `duplicate: true`（非错误） |
| 同 requestId 第二份不同回执 | 拒绝 | 保留为 `supersededReceipts` | `KNOWLEDGE_RECEIPT_ALREADY_APPLIED` |
| 修订漂移（候选被修改/替代） | 不激活 | `VALIDATION_RECEIPT_STALE` + 投影 `RETRY` | `KNOWLEDGE_RECEIPT_REVISION_DRIFT` |
| 候选已撤回/冲突 | 不激活 | stale 回执保留 | 同上 |
| epoch 不符 | 拒绝，不入库为有效证据 | 审计事件 | `KNOWLEDGE_RECEIPT_EPOCH_MISMATCH` |
| 权限缺失/过期/执行器不符 | 拒绝 | 审计事件 | `KNOWLEDGE_RECEIPT_PERMISSION_ABSENT` / `_EXPIRED` / `_EXECUTOR_MISMATCH` |
| 验证器被替换 | 拒绝 | 事件 | `KNOWLEDGE_VALIDATOR_CHANGED`（沿用） |
| 用例集变化 | 拒绝 | 事件 | `KNOWLEDGE_CASE_SET_CHANGED`（沿用） |
| 固定 helper 通过但未覆盖 claims | 只记 `TOOL_REGRESSION_ONLY` | 回执入库 | `VALIDATION_SCOPE_INSUFFICIENT` |

**身份强度**：JSON 里的 `executorId/passed` 不构成认证（[验证合同 §2](PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md#2-职责与可信来源)）。回执通道必须与模型工具结果通道分离（现状回执无 HTTP 路由，这是优点，须在新增时保留——只允许服务身份）。

### 3.4 结局投影（D23 持久记录）

| 结局 | 何时写 | 幂等键 | 是否可再变 |
|---|---|---|---|
| `ANALYSED` | 分析任务完成（无论是否产出） | `(projection, eventId)` | 否（只追加新结局） |
| `NO_OUTPUT` | 有理由不产出（必须带 `reason`） | `(projection, eventId, NO_OUTPUT)` | 否；后续可追加新候选 |
| `CANDIDATE` | 候选落库 | `(knowledgeId, revision)` | 后续可追加 VALIDATED/激活结局 |
| `RETRY` | 失败/被替代可重试 | `(requestId, attempt)` | 可被后续结局覆盖显示，但历史保留 |

现状基线：outbox 已投递 `run.failed/run.unknown/qc.completed` 投影（[service.ts:3272-3320](../packages/platform-control/src/service.ts#L3272)），**不承载回执**；本设计要求回执由独立通道进中心，结局投影由中心写，不经过控制面 outbox。

### 3.5 回执错误码登记

沿用：`KNOWLEDGE_RECEIPT_ALREADY_APPLIED`、`KNOWLEDGE_RECEIPT_CASE_COUNT_MISMATCH`、`KNOWLEDGE_RECEIPT_CASE_MISMATCH`、`KNOWLEDGE_RECEIPT_GROUP_MISMATCH`、`KNOWLEDGE_RECEIPT_EXPECTATION_MISMATCH`、`KNOWLEDGE_REQUEST_DIGEST_MISMATCH`、`KNOWLEDGE_REQUEST_TARGET_MISMATCH`、`KNOWLEDGE_VALIDATOR_CHANGED`、`KNOWLEDGE_CASE_SET_CHANGED`、`KNOWLEDGE_EPOCH_INVALID`、`KNOWLEDGE_NOT_TECHNICAL_CANDIDATE`、`KNOWLEDGE_EVIDENCE_INCOMPLETE`、`KNOWLEDGE_CASE_GROUPS_INCOMPLETE`。

新增（详见 §5.2 核对）：`KNOWLEDGE_RECEIPT_PERMISSION_ABSENT`、`KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED`、`KNOWLEDGE_RECEIPT_EPOCH_MISMATCH`、`KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH`、`KNOWLEDGE_RECEIPT_COVERAGE_EMPTY`、`KNOWLEDGE_RECEIPT_REVISION_DRIFT`、`KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED`。

---

## 4. 迁移设计

### 4.1 阶段与出口

| 阶段 | 内容 | 出口事实（可核对） | 回退点 |
|---|---|---|---|
| **M0 基线冻结** | 不改代码：固定当前知识库路径、`user_version`、发布指针/撤回台账/回执行数与摘要；登记知识库备份窗口（控制面备份**不含**知识库，[service.ts:3087-3102](../packages/platform-control/src/service.ts#L3087)） | 对账清单（计数+digest）存档；备份可恢复演练一次 | 无（只读） |
| **M1 服务口就绪** | 中心实现 B-01/B-02/B-03 + 路由；控制面加 `knowledgeBindingMode: 'file'\|'service'`（默认 `file`） | 两模式对同一库计算出的 `bindDigest` 与 `snapshotDigest` 逐字节一致（同现状 `snapshot-readonly` 与 `service.snapshot` 的一致性测试模式） | 配置回 `file` |
| **M2 控制面原子关联** | P-01：绑定移到事务外；事务内只落引用；新增拒绝码；app 描述加 `knowledgePolicy: 'required'\|'declared-none'`（同步加入发布清单白名单，否则被静默丢弃，[release-manifest.ts:126-141](../packages/platform-control/src/release-manifest.ts#L126)） | 负测：无绑定声明 consumes → 拒绝；declared-none → Run 无绑定且可派发；事务内无网络调用（代码检查） | 开关回 `file` |
| **M3 失败与待处理** | P-02 待处理表 + 泵；派发前 `B-03` 复核 | 中心停机时：创建被拒或进入 PENDING 且不可派发；恢复后幂等绑定；无重复 Run | 关泵，拒绝创建 |
| **M4 Worker 固定消费** | Worker 通过 R-01 读取；本地快照路径改为显式 `--allow-local-knowledge-snapshot` 开发开关；worker profile 不再默认给出可用的活库语义 | 执行端删除本机 `knowledge.sqlite` 后仍能消费固定修订；服务不可用 → 失败关闭并如实显示 | 开关恢复本地（仅开发） |
| **M5 切换与回退** | 唯一写者切换：停写 → 备份 → 摘要对账 → 切 READ 源 → 切 WRITE 目标；回退按"回到经过验证的原写入者"，**不合并两库** | 无静默丢失/重复激活；撤回条目在回退后仍失效；审计记录切换/回退人与时间 | 按 M0 备份恢复 + 原写入者 |

### 4.2 硬约束

| 约束 | 具体化 | 现状依据 |
|---|---|---|
| **网络不进本地 SQLite 事务** | 绑定取得与校验一律在 `store.transaction` 之前；事务内只做本地校验与引用写入；禁止在事务回调内 `await fetch`/IPC | 现状绑定在事务内（[service.ts:2146/2166](../packages/platform-control/src/service.ts#L2146)），改造点明确 |
| **失败走幂等补偿或待处理** | 创建路径默认**拒绝**；仅"排等待处理"场景进 P-02；绝不自动重发副作用不明的请求 | 架构稿 §5.2"失败走幂等补偿或待处理" |
| **全程唯一写者** | 知识库写者始终是中心 KnowledgeService；控制面只读引用；Worker 永不写中心库；不允许两个可写权威库并存 | ADR-0004 D1、[验证合同 §6](PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md#6-迁移与失败处理) |
| **切换/回退有备份对账** | 停写窗口、备份、摘要对账、版本映射、回退演练缺一不可；录制切换/回退审计 | 同上；备份覆盖缺口见 F19 |
| **不复活撤回内容** | 台账随库迁移，切换/回退后继续生效；迁移不得以"重建 ACTIVE 列表"绕过台账 | [snapshot-readonly.ts:4-5/86](../packages/platform-knowledge/src/snapshot-readonly.ts#L4)、F21 |
| **获准无知识应用显式声明** | 描述字段 `knowledgePolicy: 'declared-none'` + Run 记录 `declaration`；无绑定且未声明 → 拒绝。**declared-none 的 Run 不得读活库**，也不得以空绑定冒充"查过了" | 现状静默缺省（F7） |
| **历史 Run 不漂移** | 绑定是引用快照；发布前进不改旧绑定；撤回/撤权立即影响后续取用 | [snapshot-readonly.ts:4-5](../packages/platform-knowledge/src/snapshot-readonly.ts#L4)、[service.ts:458-460](../packages/platform-knowledge/src/service.ts#L458) |

### 4.3 回退与切换步骤（基线，需运维负责人签署）

1. 公告停写窗口（发布/撤回/候选写入），记录开始时间与操作人。
2. 知识库在线备份 + 校验 `PRAGMA integrity_check`；记录计数与摘要。
3. 切换 READ 源（控制面 `knowledgeBindingMode=service`），只读观察一个窗口。
4. 摘要对账：同一（plugin, org, region, project）经文件口与服务口各自计算 `snapshotDigest`，必须逐字节一致；不一致即停止并回退。
5. 切换 WRITE 目标（如有）后，取消旧写者的写权限，保留其只读审计入口。
6. 回退：恢复备份、切回原写者、重放已确认的合法写入（按幂等键），**不合并**两个库的状态；撤回台账优先于任何重建。

---

## 5. 验收自检

### 5.1 现状与目标分栏

| 位置 | 分栏 |
|---|---|
| §1.1 | 单列"现状事实"，每条带 `path:line`；不含目标描述 |
| §1.2 | 三列并排：`断点`（现状问题）→ `目标`（本文件定义）→ `负责工单`；表头明写"现状 → 问题""目标" |
| §2 | 每接口在"现状/沿用/新增"列标注现状端点与新增码；§2.3 单独列"现状端点" |
| §3.1/§3.3 | "现状"列标注已有字段与缺口；拒绝语义表区分"留痕"与"错误/事件" |
| §4.1 | 每阶段列"出口事实"（可核对）与"回退点" |
| 本文开头 | 明确本文为草案，不改变运行行为 |

### 5.2 错误码冲突核对

**方法**（可复跑）：

```bash
cd D:/project/company/ec-clinical-dsh
grep -rhoE "'KNOWLEDGE_[A-Z0-9_]+'" packages/ scripts/ plugins/ --include=*.ts --include=*.mjs --include=*.cjs --include=*.tsx | sort -u
grep -oE 'KNOWLEDGE_[A-Z0-9_]+' docs/DEV-D05-KNOWLEDGE-BINDING-CONTRACT.md | sort -u
```

第二式输出与第一式取交集，交集只能包含**本文明确标记"沿用"**的码；新增码交集必须为空。

**核对结果（2026-11-26 本次核对，逐项）**

- 仓库现存 `KNOWLEDGE_*` 码 **123 个**（`sort -u` 计数，`packages/ scripts/ plugins/`，含 `.ts/.mjs/.cjs/.tsx`）。
- 本文去重后出现 **41 个** `KNOWLEDGE_*` 标识符：**22 个沿用 + 19 个新增**。
- **新增 19 个与现存 123 个的交集 = 0**（机械核对，命令与原始输出见 §5.2.2）。
- 特别注意两条近似码：**`KNOWLEDGE_RUN_BINDING_UNAVAILABLE`**（现存，[service.ts:551](../packages/platform-knowledge/src/service.ts#L551)）与 **`KNOWLEDGE_SCOPE_UNAVAILABLE`**（现存）——本文新增码刻意不与之同形，避免 `knowledgeErrorStatus` 映射歧义与排障混淆。
- 非 `KNOWLEDGE_` 前缀的沿用码（`RELEASE_*`、`PREFERENCE_*`、`PERSONAL_DRAFT_*`、`LEARNING_*`）不新增，不纳入本次冲突范围。
- **登记要求**：所有新增码必须同时加入 [http.ts:38-57](../packages/platform-knowledge/src/http.ts#L38) 的状态集合（404/409）或显式默认 400；未登记的新码会被 `knowledgeErrorStatus` 归为 400（[http.ts:58-63](../packages/platform-knowledge/src/http.ts#L58)）——这是"静默降级"，实现时必须一并修改映射。

#### 5.2.1 新增码全表（19 个）

| # | 码 | 归属 | HTTP | 对应接口 |
|---|---|---|---:|---|
| 1 | `KNOWLEDGE_BIND_REQUEST_INVALID` | B-01 | 400 | B-01 |
| 2 | `KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT` | B-01 | 409 | B-01 |
| 3 | `KNOWLEDGE_BIND_NOT_FOUND` | B-01/B-02 | 404 | B-01, B-02 |
| 4 | `KNOWLEDGE_BIND_EXPIRED` | B-01/P-01/R-01 | 410 | B-01, P-01 |
| 5 | `KNOWLEDGE_BIND_STALE` | B-03/P-01 | 409 | B-03, P-01 |
| 6 | `KNOWLEDGE_BIND_SCOPE_MISMATCH` | B-01/B-02/P-01 | 403 | B-01, B-02, P-01, R-01 |
| 7 | `KNOWLEDGE_BIND_SERVICE_UNAVAILABLE` | R-01/P-01 | 503 | R-01, P-01 |
| 8 | `KNOWLEDGE_BIND_RUN_NOT_FOUND` | R-01/R-02 | 404 | R-01, R-02 |
| 9 | `KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED` | R-01/R-02 | 409 | R-01, R-02 |
| 10 | `KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH` | R-01/R-02 | 403 | R-01, R-02 |
| 11 | `KNOWLEDGE_BIND_PLUGIN_MISMATCH` | R-01 | 409 | R-01 |
| 12 | `KNOWLEDGE_BIND_DECLARATION_REQUIRED` | P-01 | 409 | P-01 |
| 13 | `KNOWLEDGE_RECEIPT_PERMISSION_ABSENT` | V-02 | 403 | V-02 |
| 14 | `KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED` | V-02 | 410 | V-02 |
| 15 | `KNOWLEDGE_RECEIPT_EPOCH_MISMATCH` | V-02 | 409 | V-02 |
| 16 | `KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH` | V-02 | 403 | V-02 |
| 17 | `KNOWLEDGE_RECEIPT_COVERAGE_EMPTY` | V-02 | 409 | V-02 |
| 18 | `KNOWLEDGE_RECEIPT_REVISION_DRIFT` | V-02 | 409 | V-02 |
| 19 | `KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED` | V-01 | 403 | V-01 |

#### 5.2.2 本次核对输出（摘要）

- 现存的 22 个沿用码（机械交集）：`KNOWLEDGE_AUTH_REQUIRED`、`KNOWLEDGE_AUTH_SUBJECT_REQUIRED`、`KNOWLEDGE_CASE_GROUPS_INCOMPLETE`、`KNOWLEDGE_CASE_SET_CHANGED`、`KNOWLEDGE_CITATION_INVALID`、`KNOWLEDGE_EPOCH_INVALID`、`KNOWLEDGE_EVIDENCE_INCOMPLETE`、`KNOWLEDGE_NOT_TECHNICAL_CANDIDATE`、`KNOWLEDGE_RECEIPT_ALREADY_APPLIED`、`KNOWLEDGE_RECEIPT_CASE_COUNT_MISMATCH`、`KNOWLEDGE_RECEIPT_CASE_MISMATCH`、`KNOWLEDGE_RECEIPT_EXPECTATION_MISMATCH`、`KNOWLEDGE_RECEIPT_GROUP_MISMATCH`、`KNOWLEDGE_REQUEST_DIGEST_MISMATCH`、`KNOWLEDGE_REQUEST_TARGET_MISMATCH`、`KNOWLEDGE_RUN_BINDING_UNAVAILABLE`、`KNOWLEDGE_SCOPE_DECLARATION_INVALID`、`KNOWLEDGE_SCOPE_ESCALATION`、`KNOWLEDGE_SCOPE_INVALID`、`KNOWLEDGE_SCOPE_UNAVAILABLE`、`KNOWLEDGE_SERVICE_UNAVAILABLE`、`KNOWLEDGE_VALIDATOR_CHANGED`。
- 新增 19 个与现存集合的交集：**空**（`comm -13 现存 本文新增` 输出 19 行，`comm -12` 不含任一新增码）。
- 结论：本文错误码与现行 `KNOWLEDGE_*` **无冲突**；实现时按 §5.2 登记要求一并更新状态映射。原始输出见交付笔记 `D05-handover.md`。

### 5.3 读取边界声明

- 本轮只读：仓库内设计文档、源码与测试（`packages/`、`scripts/`、`docs/`）；**未**读取任何真实临床正文、方案原文、员工会话、凭据或运行缓存。
- 文中出现的 ID/摘要均为设计方案字段名，不是实际数据值。

### 5.4 未验证与阻断项

| 项 | 状态 | 说明 |
|---|---|---|
| 本文接口的代码实现 | **未实现** | 仅供 D11/D14/D17/D23 作为基线；实现前须评审 |
| 跨机/跨 home 实测（D17 出口） | **BLOCKED** | 需目标执行域与 IT 隔离资源（S2-D5 外部门闩），本机无法替代 |
| 服务身份/凭据（B/R/V 路由） | **BLOCKED** | 依赖 D03 的 OIDC/受信网关决策与 D09 接线；本文件只规定"必须配置、失败关闭" |
| release `audience` 参与绑定的语义（G8） | **BLOCKED（需业务/K 裁决）** | 受众是"部门/角色/项目集合"中的哪一种、是否叠加场景，属产品/授权口径，不由本文件补造 |
| 知识库备份/恢复窗口（F19） | **BLOCKED** | 需运维按区域政策登记 RTO/RPO；控制面备份声明当前不含知识库 |
| 回执执行器目录与签名字段来源 | **BLOCKED** | 依赖独立验证执行域部署（D23 前置）与 IT 通道 |
| 现状 `verify-all`/测试基线 | **未在本轮执行** | 本轮只做设计，不把任何历史本地结果当作本设计的验证 |

---

## 6. 与现有代码的兼容风险（交付报告用）

| # | 风险 | 影响 | 缓解（设计要求） |
|---|---|---|---|
| C1 | 描述字段 `knowledgePolicy` 会被发布清单**静默丢弃** | 绑定声明失效而不报错 | 同步改 [registry.ts:121-146](../packages/platform-control/src/registry.ts#L121) 与 [release-manifest.ts:126-141](../packages/platform-control/src/release-manifest.ts#L126)；否则 `declared-none` 不可靠 |
| C2 | 加描述字段会改变 `releaseDigest` | 已登记发布不失效（存的是旧 draft），但重新登记的同一应用版本摘要变化 | 发布登记按"版本递增/内容不同即冲突"处理；不追认旧摘要 |
| C3 | `RunRecord.knowledge` 加字段改变 Run 记录字节 | 历史 Run 记录读取需容忍缺字段（全部只增、可缺省） | 新字段一律 optional；重放/校验按现状公式 |
| C4 | 绑定调用移出事务 | `createWorkRun` 的失败面从"本地异常"扩展到"网络失败" | 默认拒绝 + P-02 仅显式场景；界面区分"未绑定/不会执行" |
| C5 | Worker 默认 bundle 含知识 bundle（F9） | 新旧混合期可能读本机空库并显示 EMPTY | M4 前 Worker 知识工具加"仅开发"标识；M4 关闭默认活库语义 |
| C6 | 回执路由新增 | 若误挂员工入口即绕过执行器身份 | 路由白名单 + 服务凭据 + 只允许服务端签发的权限 |
| C7 | `verifyValidationReceipt` 白名单由调用方传 | 现有实现可被"自选白名单"绕过 | V-02 改为服务端目录；现有同进程路径保留但标注仅开发/测试 |
| C8 | 发布 `audience` 未参与绑定（F14） | 绑定的修订可能超出受众 | G8 裁决前：绑定时把 `audience` 记录进 `KnowledgeBind` 并在 `RunRecord.knowledge` 留引用，不做放行判断 |
| C9 | 知识库不在控制面备份范围（F19） | 切换/回退可能无可用备份 | M0 单独登记备份与演练；不引用控制面备份声明 |

---

## 7. 待评审问题（不代答）

1. `KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED` 与现存的 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE` 是否合并（避免两个近义码长期并存）？
2. 绑定 TTL 默认 900 秒是否合适（Run 排队时间可能更长）？若延长，过期判定应放在"关联时"还是"派发前"？
3. `P-02` 的"允许延迟绑定"是否只在 Workbench 人工确认时开启？默认关闭需要产品确认。
4. 验证请求的 `executorId` 目录由谁登记（IT/QA/K）？本文件只要求"服务端目录，不由调用方传入"。
5. 撤回影响面（`affectedReleases`/受影响 Run 列表）应走控制面查询（[store.ts:2274](../packages/platform-control/src/store.ts#L2274) 已按 releaseId 查 Run）还是知识服务主动推送？D26 对账接口归属需与 P 泳道对齐。