# 平台 API、事务与审计合同

DSH 2.2。内容对应[系统架构的同版附录](../../01-系统架构设计.md#platform)。

**评审包日期 2026-12-08，本合同适用对象为控制面、知识服务、Worker、工作台、部署和独立 QA。** 当前可进入开发的范围是隔离环境中的合成或获准公开资料。本文中的“验收”均指开发后需取得的证据。历史数字单列于末节。本文按已有需求号分派工作，沿用原有 HTTP 路由和错误码。扩展合同用于开发；合入仓库前须与实际路由表、类型和旧客户端合同比对。已有包内设计与后续 ADR 的差异在对应段落给出。

### 1. 边界与写入权

| 组件与责任人 | 接收、决定与写入 | 调用边界 |
|---|---|---|
| IT 身份网关、目录和凭据服务 | OIDC 会话、稳定人员 ID、组织、项目成员关系、数据位置、授权到期、撤权序号、授权岗位及密钥轮换 | 浏览器只进控制面。网关剥离入站主体头，从已验证会话签发服务专用断言。数据根由 IT 授权解析 |
| 控制面 · 平台 | 唯一判定人员的项目与动作权限，写 Work、Run、队形、许可、审计、交付复核及应用默认指针；执行前重验策略与版本 | 调知识服务取绑定，调监督器启动。ACL 和资源服务校验已授能力。主进程只做封闭数据校验，领域插件、代码和自定义 JS validator 在执行域运行 |
| 知识服务 · 知识维护者 | 唯一写知识库、绑定登记、验证回执、知识发布指针及撤回账。校验受众、时效、Run 与读取证明 | 企业模式只接受认证的上游服务与受限服务委托。知识发布指针和应用默认版本各自 CAS，二者独立 |
| 监督器、Worker · 部署/平台 | 监督器登记 launch intent、申请并消费启动许可、执行停止和对账。角色 Worker 在独占 home/root session 内运行锁定的 DSH profile/SDK，报告工件引用 | 模型无创建 Run、发凭据、签回执或发布的工具。生产者、复核者、验证器、发布者分别使用独立作用域。普通 R 开发、修错、受管工具不增加人工闸 |
| 工作台、工件库 · 平台 | 工作台展示事实与决定包。从服务端授权的目录、版本、引用及当前可用动作生成页面。工件库保存不可变修订 | 深链接、原生连接、问答、预览与下载逐次授权。员工原生 Web/受管 SDK 不得双 owner。原生会话治理 Q06 未定前，其执行结果不得计作受管 Run |

租户键取可信 `(orgId,region)`，项目、Work、Run、绑定、工件、队形及所有关联记录使用同租户外键或等价强约束。Supervisor 接受的资源引用必须从当前 Work/Run 关系解析。跨租户资源的拒绝响应不含其他租户的名称、绝对路径或确认其存在的信息。输入文档、工具输出、模型文本与 UI 布尔开关均不能增加权限。依据见安全与临床治理 §1–3及企业身份与数据合同 §1–4。

### 2. 身份、服务凭据与执行域

**入口校验（IDN-01 至 IDN-06、ISO-01、ISO-03）。** 复用 `Authenticator(req) → Principal` 和 `PlatformPolicy.authorize(principal, action, resource)`。个人断言采用 D03 的 Ed25519 v1 封闭信封。按字段白名单、寿命、时间窗、audience、issuer/keyId、签名、撤权、一次性 assertionId 的顺序校验。独立受信网关从登录身份生成 `user:<subject>`。控制面与知识服务使用不同 audience。目录按动作返回项目成员和 `DataAccessGrant {projectId,roots:[{kind,location}],grantsDigest,expiresAt}`。签名角色决定可申请的动作，项目成员关系和当前 grant 决定可访问的资源。过渡岗位映射带到期日，到期转人工分派。

| 情况 | 服务行为及审计证据 |
|---|---|
| 企业配置缺 audience、trustedKeys、replay、revocations 或绑定路由的 serviceAuthenticator | 启动失败，健康探针报告缺项。企业态禁止测试目录、固定 Principal、用户认证器兜底和本机快照入口。本地模式须显式选择 local-operator、开发开关和 loopback |
| 无效/过期/错 audience/重放 | 返回既有 `IDENTITY_ASSERTION_INVALID / IDENTITY_ASSERTION_EXPIRED / IDENTITY_AUDIENCE_MISMATCH / IDENTITY_REPLAYED`，不创建资源。共享存储原子消费 issuer+assertionId，TTL 覆盖 expiresAt 与时钟容差。故障返回 `IDENTITY_REPLAY_UNAVAILABLE / IDENTITY_REVOCATION_UNAVAILABLE` |
| 非成员、跨组织、目录不可用或授权失效 | 拒绝并记 `PLATFORM_PROJECT_ACCESS_DENIED / PLATFORM_ORG_ACCESS_DENIED` 等原有代码。UI、BFF 和知识代理均不放行。审计区分授权拒绝与基础设施故障 |
| 服务间调用 | **拟定部署协议**采用相互认证的传输和独立服务工作负载身份，附受信签发方签发的短时委托。校验 `issuer,audience,subjectService,orgId,region,projectId,actions,runId?,roleRef?,leaseEpoch?,expiresAt,grantRef` 和委托/会话绑定；每请求验当前权限。员工断言、共享静态 Bearer、单传 x-dsh-* 头都不能进入服务路由。绑定登记限控制面，正文阅读限获当前 Run 授权的执行域，回执提交限获独立许可的验证域 |
| 新入口或旧通道启动 | 先封住 `serviceAuthenticator ?? authenticator` 的回落；Host 员工代理使用路由白名单；企业模式关闭缺省 `allowLocalSnapshot`。合成环境可部署独立测试签发方，身份与权限检查和真实契约相同 |
| 在途撤权或凭据泄漏 | 持久记录撤权序号、接收时刻、受影响主体和 Run，立即禁止新增输入、答复、派发、正文、下载与放行。已进入的无外部副作用原子操作只可安全收尾，撤销能力并通知监督器停树。可验证工件隔离封存，结果不可放行。无法证实退出保留 UNKNOWN；高风险泄漏立即中断。次次消费验证最新撤权水位，拒绝后不得续期 |

服务短凭据权限取 **发起人当前 grant ∩ 角色卡动作/可见面 ∩ 发布与场景允许集 ∩ Run/epoch**；不得让工件或模型指定身份。长期 provider 密钥留在模型网关。Run 级令牌 TTL 不越过授权及本次 Run 时限，轮换与撤销有审计。D03 推荐值为员工断言 300 秒、企业参数寿命上限 900 秒、默认时钟容差 60 秒。轮换同时验证新旧 keyId，预发布和退役窗口按实际部署最大寿命计算。时延、预算、留存与驻留须在相应范围内批准并实测，禁止把拟值填成测量值。

**执行域证据。** Windows 目标环境使用低权账户、目标目录 NTFS ACL、禁止脱离的 Job Object、出站白名单与按 Run 换发的短凭据。独立进程和 junction 只提供视图及监督能力。部署先核对制品只读、临时区/工作区可写、其他 Run 和控制库不可读，再授 spawn permit。独立运行须具有可区分的授权主体/令牌或隔离容器，使同机两个并行 Run 不能借同一 OS 账号访问对方目录。每个目标 OS 分别取证，未测试的部署组合保持关闭。矩阵至少包括本 Run 的允许读写、相邻 Run/链接目标/安装配置的拒绝、批准与未批准网络目的地、令牌过期与跨 Run 复用、取消后的子孙进程数和诊断可用性。D03 的 B1–B8 由 IT/部署逐项提供 IdP 测试租户与两名员工、目录/撤权、目标账号与 ACL、防火墙、监督器、STS、时限/驻留/恢复政策、密钥托管责任人。D03 §1–4

### 3. 从应用版本到角色 Run

1. 发布时从 `ApplicationDescriptor, AppRegistration, AppExecutor, ViewContribution, RuntimeBundle` 解析 `ExecutionPlan`。记录输入 schema version+digest、输出 schema 版本、每个 capability 确切 provider/version/digest、依赖闭包、引擎/SDK/Adapter 字节、有效 profile/patch、配置顺序、资源和工具面。先重算不含自身摘要与发布回指的 `planDigest`，再由封套绑定 descriptor 和 plan 计算 `releaseDigest`。批准针对后者。拒绝重名未裁定、未批准 provider、缺依赖、循环、配置覆盖冲突和版本漂移。保持历史摘要算法可复算。
2. 创建 Work 时由控制面解析当前受众获准的默认发布，核对员工所见版本前置条件；创建 Run 时复核原 Work 的 release、plan、可用模型、目录、授权和场景。插件清单只声明能力。使用方不能指定 profile 路径、替换 provider 或指名 secretRef。普通切换默认指针只影响新 Work；旧锁缺件导致显式拒绝。**修订 REL-05 的冲突验收条文**：普通回滚保留已有 Run，制品紧急封禁则拒绝所有新的消费/派发/恢复/下载和放行，按当前 Run 状态撤销授权、停止和留证。在途 Work 的历史记录持续可读，访问仍须授权。
3. 知识绑定移到创建事务以后的派发前阶段。先在 SQLite 上完成服务绑定及权限否定测试（B1b，拟提前执行 [ADR-0008](../依据文档/adr/ADR-0008-KNOWLEDGE-BINDING-SERVICE-MODE.md) 的开发切片），再做 B2 企业认证、目标环境取证和 PG 切换。同区域每类库各有一个权威。开发过渡期显式选用的文件替身只能跑约定的旧夹具；任一生产路径服务失败均关闭。四个旧读取方（启动快照、HTTP 快照、知识服务、Cordis 类型）迁移到服务，包含受众指针与个人偏好引用；全局键 `plugin_key=''` 保持。认领与终止逻辑仅在控制面/监督器，模型不能派发子 Run。
4. **修订每 Work 一个活动 Run 的旧约束**（原架构 §6.4、运行合同 §1）。历史和单步 Work 仍按 Work 保持至多一个未结清 Run。多角色 Work 中只允许一个当前队形代际执行，每步一个独立、平级的 Run；用租户、workId、队形实例及计划版本、stepId 限定一个活动 attempt，保留唯一 Run 认领和当次 epoch 的单次消费许可。UNKNOWN 占用对应槽位。换计划时将旧未派发步骤封存，并令受影响的活动步骤结清或阻断其后继，避免跨版本执行相同步骤。迁移先将旧 Run 映射到旧式约束；在事务内替换旧全局索引，再启用合著派发。测试需同时证明四个不同供稿步可并行、相同步骤双提交最多一个 Worker、旧 Work 仍单活。
5. 一个角色 Run 有自己的 home、root session、角色凭据、输入冻结和知识绑定。新尝试生成新 Run、新 home、新 root，登记前序尝试、已发生副作用及交接件。**区分队形检查点续跑与同一 Run 恢复**：控制面重启可续派从未启动且依赖齐的步骤；旧 Run 存活未知只准对账，RUN-06 关闭前禁止自动恢复原生 session。关停原生 schedule/goal 自唤醒与模型侧安装/管理入口。待将来批准同 Run 恢复时，须有旧树退出证明、锁兼容、当前授权、新 epoch、原 home/session 及不重投已消费输入的证据。

来源与适用边界见应用发布合同 §2–5、Run 生命周期合同 §1–5、[ADR-0002](../依据文档/adr/ADR-0002-WORKER-EXECUTOR.md)及[ADR-0008](../依据文档/adr/ADR-0008-KNOWLEDGE-BINDING-SERVICE-MODE.md)。

### 4. 跨边界 API 与持久化合同

下表中，带 `/api` 的路径是原文给出的员工或运维入口；无此前缀的路径取服务路由相对名。部署挂载前缀由路由表提供。已有入口复用既有成功形状，新增字段版本化，旧适配器按历史版本读取。对文档未列出确切路由的内部命令使用方法语义，不新增公开 HTTP 面。

| 操作与权威 | 输入 → 输出最小语义 | 准入、失败与验收断言 |
|---|---|---|
| `GET /api/catalog?projectId=…`；`POST /api/apps/<appId>/default-release`，控制面 | 项目引用 → 可见应用及当前 release；指针写入指定受众、已批准的 release、预期版本及策略版本（写入前置字段为拟定）→ 生效指针版本 | 目录按项目过滤；范围内自动设置有 A2 政策和生效证据，范围外 A1。两并发写预期相同仅一次生效；旧 Work 保持原绑定 |
| `POST /works/:id/runs`；工具 `platform_work_run_create` | Work 路径解析项目。既有 `inputArtifacts?` → 关闭未知键的 `RunInputManifest {artifacts[],digest}`，使用权威类型 token 去重排序，缺省保持“未声明”。新增幂等键承载见下；返回可查询 runId、QUEUED 与 stateRevision | 创建者有项目执行权、Work 原发布有效、输入符合冻结 schema。错清单 `RUN_INPUT_MANIFEST_INVALID`，零写。创建事务中故意断开知识服务仍能提交 Run，派发阶段才可能失败 |
| `POST /binding/bind`，控制面→知识 | 服务签发的范围、runId、角色可见面、输入/发布引用、请求指纹、幂等键 → `bindId,bindDigest,bindingEpoch,snapshot,excluded,release,expiresAt`。持久登记 bindId→runId | 限绑定服务身份，对同一请求返回同一绑定。不同内容复用键报 `BIND_IDEMPOTENCY_CONFLICT`。显式 declared-none 可得 EMPTY_PINNED；consumes 绑定缺失拒绝 |
| `POST /binding/get`、`POST /binding/revalidate` | 按 Run 与绑定引用读固定元数据；派发前再核对绑定、范围、授权、发布与当前撤回账 → 原元数据或 EXPIRED / RELEASE_MOVED / WITHDRAWN_ENTRIES / AUTH_REVOKED | get 不续期。旧绑定失效时不在原 Run 静默换新版本。按绑定声明及必需条目设置阻断；scope 不符拒绝。每种复核结局各有负例 |
| `POST /binding/read`，Worker 经可信通道 | runId、收窄的查询条件及 `launchRef{launchId,fencingToken}` → 固定集合允许部分及逐项 excluded，未知/无来源如实标记 | 每次校验委托、最新撤权、Run/角色/epoch，观察请求仅返元数据。跨 Run、角色扩面、旧 token、撤回正文不得返回。缺服务身份拒绝。绑定层区分 400 形状、403 越界、404 未登记、409 冲突、410 过期、503 服务不可用；沿用 `knowledgeErrorStatus` 的既有细项映射 |
| `POST /releases/pointer`，知识服务 | 租户/区域/插件/受众取只读指针。发布/回滚/撤回沿用 `POST /releases/publish, /releases/rollback, /releases/withdraw`，带 expectedVersion 和版本/清单引用 → 指针事件 | 仅授权发布服务办理，业务主体与动作登记；冲突 `RELEASE_VERSION_STALE`，条目不合格 `RELEASE_ENTRY_NOT_ACTIVE`。回滚不得恢复已撤销的发布或许可，也不能解除内容修订封禁。个人偏好只返回当前主体的固定版本引用 |
| 监督器内部认领、停止、回答及结算 | CAS 条件为 runId、stateRevision、commandSeq、有效 leaseEpoch；回答另核对 session、launchEpoch、requestId。结果为实际处置、最新状态及证据引用 | 员工可请求取消，只有当前 supervisor 能消费许可和结清。取消意图返回时只承诺“已请求”。旧 epoch 的回执、重复/晚到答复无副作用 |
| 封存与交付复核（控制面已有交付域） | 工件 manifest → 新的不可变 artifact revision；复核绑定候选修订、期望 delivery revision、证据、决定主体及授权范围 → 版本化处置 | 服务端验大小、路径、摘要、同租户归属、未撤回、当前授权；旧批准或并发旧修订返回 `DELIVERY_PACKAGE_REVISION_STALE`。同名工件新修订重新复核。下载单独授权 |
| `POST /api/models/:selectionId/approval` 和 `…/approval/revoke`；`GET /api/quotas, /api/ops/panel, /api/audit/export?limit=200` | 员工选获准模型，管理员/审批者设置具体 selection；配额查口径/当前使用量；运维查延迟、积压、运行/探针；有审计权限者导出 NDJSON 和链证据 | 拒绝未知 selection 和越权配置。429 沿用 `RUN_QUOTA_CONCURRENCY_EXCEEDED / RUN_QUOTA_DAILY_EXCEEDED`；模型不可用无静默切换。限制审计查询范围、分页和导出内容，普通员工无法下载全量日志 |

**拟定控制面新写协议。** 非天然幂等的新建命令接收 `Idempotency-Key`，内部/工具调用传等价键；同一用户重试业务请求须持新的一次性身份断言。已有调用端按适配器原生提交 ID 映射，缺稳定 ID 的旧调用不能声称可安全重试。唯一键由租户、主体、动作、资源、幂等键组成，保存规范化请求摘要及已提交的资源/结果引用。相同键+相同请求先按当前授权重新校验，再返回原引用；相同键+异体返回 409，不触发副作用。新控制面码建议 `IDEMPOTENCY_KEY_CONFLICT`，先在 FAL-14 注册，已有子系统码继续原样返回。CAS 失败重读事实，不能自动覆盖。数据库瞬态冲突只重做完整本地事务，有远程副作用的请求按逻辑键查结果。服务不可达返回既有 `KNOWLEDGE_BIND_SERVICE_UNAVAILABLE`；派发截止仍不可用时由控制面将已持久化 Run 结为失败，原因 `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE`。修订原架构 X-23 的“创建失败不落库”和服务故障时临时改走无知识模式。显式声明不消费知识的场景可按其原声明启动。

#### 4.1 服务委托的版本化字段（新增，不替换员工断言）

[项目委托 JSON Schema](../机器合同/project-delegation.schema.json) 约束服务认证器**验签、核对通道身份之后**交给授权层的委托载荷。字段名为拟定的内部 v1 接口；映射到已有绑定 API 的请求时，授权字段始终从此受信上下文派生。证书/签名封装和密钥分发归部署配置，禁止允许客户端只传符合此 schema 的普通 JSON 即取得权限。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["version", "issuer", "audience", "subjectService", "orgId", "region", "projectId", "actions", "issuedAt", "expiresAt", "grantRef", "credentialId"],
  "$defs": {"id": {"type": "string", "minLength": 1, "maxLength": 160}},
  "properties": {
    "version": {"const": 1},
    "issuer": {"$ref": "#/$defs/id"},
    "audience": {"$ref": "#/$defs/id"},
    "subjectService": {"$ref": "#/$defs/id"},
    "orgId": {"$ref": "#/$defs/id"},
    "region": {"$ref": "#/$defs/id"},
    "projectId": {"$ref": "#/$defs/id"},
    "actions": {"type": "array", "minItems": 1, "uniqueItems": true, "items": {"$ref": "#/$defs/id"}},
    "runId": {"$ref": "#/$defs/id"},
    "roleRef": {"$ref": "#/$defs/id"},
    "leaseEpoch": {"type": "integer", "minimum": 1},
    "issuedAt": {"type": "string", "format": "date-time"},
    "expiresAt": {"type": "string", "format": "date-time"},
    "grantRef": {"$ref": "#/$defs/id"},
    "credentialId": {"$ref": "#/$defs/id"}
  },
  "dependentRequired": {
    "leaseEpoch": ["runId", "roleRef"],
    "roleRef": ["runId"]
  }
}
```

该 schema 只用于项目作用域的绑定与读取委托。组织发布、运维、验证签发使用各自动作与专用主体，不能借项目委托执行。授权器还须验证 issuer/key、单值 audience、本服务允许的动作集合、UTC 时间窗与受众区域、grantRef 的服务端权限与期限。绑定请求要求 runId 与当前角色相符；执行域读正文另要求三元组 runId/roleRef/leaseEpoch 全部存在且与活跃 launch 对应。请求中的 launchRef 必须匹配已登记的 launchId、fencingToken。观察模式只返回原授权范围内的元数据。对同一个合成 Run 的负测分别移除 leaseEpoch、改变 roleRef、切换受众或撤销 grant，四例均不得返回正文。控制面已知水位仅能用来提前拒绝。实际消费必须在撤回权威的同一排序域取得本次动作的决定序号，详情见[知识合同 §8](../../01-系统架构设计.md#knowledge)。记录权威撤销时刻、传播延迟与实际停止时刻。

#### 4.2 两库写入及重放顺序

| 本地事务/边界 | 必须一起落盘 | 故障或并发后的结论 |
|---|---|---|
| 控制库接纳 Run | 检查幂等、Work/步骤活动槽、预算/配额、固定发布/inputRevision、角色可见面；写 Run、输入快照、预算预留、服务绑定/派发的 outbox 意图、审计和命令结果 | 全部回滚或全部可见；禁止创建事务中远程绑定。并发预算预留不超上限。合成负测在每个落点注入失败 |
| 知识库授绑定 | 对固定请求验权，在一致快照选择固定修订；登记请求摘要、不可变成员集/排除、有效期、bind→run 和审计 | 远端提交后丢回包，重投同键读回原绑定。不得扩大作用域、读取最新库或创建第二个有效绑定 |
| 控制库接纳绑定并派发 | 单次 CAS 将原引用记回 Run 并记审计；发起前按新授权及撤回水位复核；获取唯一认领与 spawn permit，登记 launchId、epoch、OS 进程树边界 | 绑定晚于取消只留事实，不产生执行权。spawn 后、发初始业务输入前再查准入。PID 单独不能证明归属或退出 |
| 输入与回答 | 追加 RunInputCommit 及序号，记录入队尝试、engineMessageId、消费位置。一个 Run 一个有序派发器，原生交互走单独 CAS 回答通道 | PENDING/SENDING/ENQUEUED/CONSUMED/UNKNOWN/NOT_SENT/DEFERRED 分开。SDK 入队回执不足以证明消费。发送结局未知先对账，禁止盲目重投 |
| Run 结算 | 对截止序号关闸；核对输入消费、受管子任务和交互均有结局、事件及产物已持久化、不可变工件清单可复算、进程树已退出；在同一 revision 下提交终态及审计 | FINALIZING 并发取消以先提交者为准。未获许可的 QUEUED 可直接 CANCELLED；已启动则 CANCELLING 待退出。证据不足 UNKNOWN，保留槽位与对账责任人 |
| Work 结算、工件复核、交付 | 当前计划的必需步骤及降级原因、生产与复核修订、来源与适用范围齐全。决定、当前候选修订、实际授权/策略版本及派送意图同事务 | 失配则重审新修订。独立复核失败、UNKNOWN、候选含未处置召回项，均禁止放行。跨外部系统实际发送结局未知，保留外部回执/对账任务；不可重复外发 |

拟定关系约束均由对应 store 实现。Run 保存 `runId,workId,formationRef?,stepId?,attempt,appReleaseId,planDigest,runtimeLockDigest,modelSelection,inputRevision,knowledgeRef,state,stateRevision,commandSeq,leaseEpoch,cancelRequestedAt`；队形引用须同时确定实例与版本。幂等及认领按上述键建唯一索引，事件按来源+逻辑序号去重。一个认领 epoch 的启动许可只可由有效态转入一次已消费。工件/审计记录保留 `runId,launchId,epoch,sourceEventRef,consumedInputRefs,candidateRevision,artifactDigest`。只有连续消费前缀已证实时才能用高水位代替集合；来源未知仅能封为带标注草稿。Run 状态沿用 `QUEUED,STARTING,RUNNING,WAITING_FOR_USER,FINALIZING,CANCELLING,SUCCEEDED,FAILED,CANCELLED,UNKNOWN`。绑定待处理、队形降级、业务待批准分别归各自记录。

运行合同 §2–8 · 知识治理 §2.7、§2.9 · 故障手册 §1–7 · [ADR-0011](../依据文档/adr/ADR-0011-FIRST-PHASE-ORCHESTRATION.md)

#### Work 取消、权利裁决及外部副作用

同一 Work 的取消与最终动作必须共享唯一的动作提交记录。控制面负责接收用户意图；每个 Work 预先绑定一个允许驻留的动作决定域。外发代理以 operationId 向该域消费，提交时串行验证 workFence、recoveryEpoch、必需权利及业务签收。Work 的取消只有在该域推进 workFence 后才能报告已生效；控制面先存的请求仅能报告已请求。无法连通时停止派发及外发、保留待确认取消。跨域依赖或跨区域授权不能由同一决定域完成定序时，只能封存，不准自动外发。禁止跨库裸双写。已受理但效果不明的外部动作保留 UNKNOWN 直至对账。

恢复代次由恢复集之外的仲裁权威发放；接收端恢复连通后先读取当前代次再接受写入。去重登记期限按命令族与最长人工重放窗口比较，并审计超窗处置。

### 5. 故障处理与独立验收

| 注入时刻及输入 | 必须观察到的控制面结果 | 谁对账或取得证据 |
|---|---|---|
| 两员工两项目、跨组织、过期/重放断言、目录故障；从目录、深链接、问答和下载逐个访问 | 拒绝且不泄露资源；带租户作用域的审计。获准员工仍能完成本项目正常操作 | IT/平台，D03 正反例、身份合同 I01–I05；企业级必须用真实通道 |
| 员工凭据直访绑定、验证或发布；生产者尝试读取独立 QC 持有的基准或评分母本 | 禁止服务路由回落，验证器不能自发许可；独立性负例返回拒绝并可追踪。两角色的绑定和凭据不同 | 平台/知识/QA，D03 N-16、GOV-07/08 |
| 绑定服务在接纳前中断、提交后丢响应、派发前过期或撤回 | 创建无远程调用；幂等重放得同一绑定；到截止即失败关闭。撤回后新读取逐项排除，前一次已读的候选进影响清单，交付前复审 | 平台/知识，追踪同一 runId、bindId、attempt、outbox |
| 重复派发；spawn 成功而未登记 PID；旧租约/旧回答；取消与完成同时提交 | 一个 Worker、一个结局。失效令牌拒绝写；无退出证据时保留 UNKNOWN，禁止新业务执行。恢复前后事件不重，已发生副作用可查 | 监督器/运维，原 R01–R05、R09–R10 |
| SDK 回执丢失、parked 后代、关闸后追加、临时工件被改写、收尾落库失败 | 不误记消费；追加成下一修订草稿；旧结果不可覆盖。缺证记 UNKNOWN，交付扣留。真实 OS 取树退出与文件证据 | 平台/QA，原 R06–R08、R11–R12 |
| 模型空回/畸形、同工具同参连续三次、模型路由失灵、角色超限 | 保留可读交接与原因；循环先纠偏一次，再终止。已知可重试且前 Run 已安全结清时新 Run 再试一次；网关瞬态有界退避，不更换未授权路由 | 角色执行者/平台，FAL-02/03/05/12；实耗未知保留 unknown |
| 工件引用过期、输入含注入片段、合成受试者级资料误入 | 旧 QC 结论作废并新 Run 复核；隔离命中片段、拒绝越权动作并审计；受试者级资料命中立即停止该步，隔离引用并告警数据保护负责人 | 独立 QC/数据保护负责人，FAL-04/06/11，抽检输出和知识均无隔离内容 |
| 审批超时、预算耗尽、全局停止、召回已放行版本 | 等待升级现任岗位→项目负责人→平台负责人；超时保守收口。耗尽先停止会诊、再第二轮自修、最后可降级供稿。复核缺失扣留；停止开关禁止新派发；召回列出运行、版本及接收者 | 发布责任人/运维，FAL-07/09/10/13、AUT-08/09，保留处置和知会记录 |
| 磁盘满、链头并发、旧备份或时间点恢复 | 保护原库，恢复到新路径重算；未校验备份不覆盖目标。锚点不符拒绝继续信任该链；人工批准后重设，前后事实和恢复点关联 | 运维/QA，FAL-01、OPS-03、STG-03/07；记录 RPO/RTO 实测与差值 |
| 两发布竞争、A1 未签、模型审阅单独提交、已撤权审批者确认旧包 | 指针 CAS 唯一成功；后三种均拒放。旧包撤回/替代后不能自动迁移签核；工件封存与外部接收分别可查询 | 发布方/独立 QA，A01–A08、DLV-01 至 DLV-04 |

全量异常清单继续使用[本版架构 §12 的 X 系列](../../01-系统架构设计.md)和[本版需求 FAL-01 至 FAL-14](../../02-详细需求说明书.md)。实施者在故障注册表记录源 X 项、探测信号、错误码、处置/最大重试、超时/升级、结局、负责组件、测试及最近证据；对应数与适用源条目数相等方能关闭 FAL-01。每次演练保留 traceId、提交/夹具/配置摘要、命令、观测时间线、预期与实测、未验证项。任何指标无数据返回 unknown，禁止以零代替。

### 6. 审计、持久化迁移与恢复

- 授权/拒绝、绑定、输入投递/消费、派发/停止、进程退出、封存、复核、发布/回滚/召回、收发/签收各记独立事实。自动放行、激活、升档、降级四类设可检索事件，含租户、受信 actor、断言/授权摘要、角色、策略版本/依据、档位、动作、对象及版本、epoch、结果、证据引用与关联 traceId。索引按区域租户、Run/工件、类型/时段。原始诊断最小保留，受限查看；日志、prompt、工件和导出不含凭据、下载令牌、无授权正文。
- B0 先建立可重放的 schema 阶梯、SQLite 一类一库、旧库/升级夹具和引擎无关的事务/幂等/回滚/快照测试；新增 SQL 限于两个 store。B2 每区域独立 PostgreSQL 集群、控制/知识分库及独立写角色。租户主键和外键统一覆盖组织/区域；启用行级安全的每张表必须测跨租户读写、直连、角色切换和函数路径。修 REG-13 后两个租户可各自持同名知识修订，跨租户关联始终拒绝。
- PG 单次事务钉同一连接，嵌套用 SAVEPOINT。审计链先锁链头再追加，用严格递增序号与唯一约束检测重放，冲突重试整个事务。参与旧链 hash 的 details、created_at 保持原字节；导入承接序号高水位，逐表核对布尔/整型、空串/NULL、时区与编码。库外只增锚点与 DB 跨介质无单事务，拟用有顺序的锚点意图与幂等对账，链头、意图、水位、已 fsync 的锚点可相互验证。未确认的锚点标“待核对”并阻断依赖该证明的放行，不能把库内匹配宣称为抗整库回滚。
- M2 SQLite 保持唯一事实源，影子按提交序单线程回放，故障只记待对账。不可变数据连续 14 天零差异，outbox、认领、租约的时变行另列清单并以行为测试验证。M3 对照读，中文两字词、排序、编码/locale、选择查询与未命中分别测 30,000 条，p50 ≤30 ms、p95 ≤120 ms。M4 停新派发，排空及逐项记录 UNKNOWN/停树证据，暂停写，核对引用、计数、撤回与审计后再转唯一写者。未知旧 Worker 留隔离，不能在新库重新派。M4 后 30 天内回退先停写、将 PG 新增事实回补并对账；窗口无回退且恢复演练通过才做 M5 退役。任何失败保持上一个已验证的唯一写者。
- 恢复清单覆盖控制库、知识库、库外锚点、知识资产、工件、输入/代码及原生会话的各自策略与一致水位。故障手册 §4 对知识库的旧说明与架构 §6.7 对 backup.ts 的描述有差异，以这次备份的清单、摘要及实际恢复验证范围为准。保留原库、新路径恢复、验证 chain/head+外部锚点；PITR 造成历史分叉时由有权操作者 A1 记录旧链头/恢复点、新锚及原因，再复核未结 Run、授权/撤回和最新外部副作用。禁止重置序号、清空日志或以旧备份覆盖新事实。

运维观察沿用 doctor、运营面板和审计导出；运维面板展示的是实测分布。REG-08 门禁挂死需保留并发/压力条件、最后事件、进程树及定点与全量复现，单次重跑绿不足以关票。备份、链头、水位及恢复演练依据见[ADR-0007](../依据文档/adr/ADR-0007-POSTGRESQL-STORAGE.md)、故障手册和独立审计台账。

### 7. 临床放行、交付与工程证据

**先确定动作和用途。** R0 为合成/参考，R1 为可逆内部草稿，R2 为交付候选，R3 为高影响或不可逆；由组织确认适用风险规则。每份候选记录固定输入、模型/知识/规则/环境版本、来源清单、生产与独立复核角色、适用性、异常、复核覆盖及签署范围。发布应用版本、知识 ACTIVE、批准受众、QC/UAT、临床批准各自保存。SEALED 是不可变封存，DELIVERED 是完成交付动作，RECEIVED 需接收方证据。撤回 WITHDRAWN 或替代 SUPERSEDED 后保留审计，重新计算受影响的 Run、交付与接收者。

| 动作与环境 | 决定方及可自动化的条件 | 边界验收 |
|---|---|---|
| 开发、隔离、合成数据 | A2，数字 QC 有可复算的确定性回执且覆盖当前修订，在批准范围内放行，记录知会及可撤回关系 | 纯模型审阅不可计独立 QC；不能靠换模型族突破复核门 |
| 获准真实项目交付 | 默认 A1，当前具名责任人完成适用性/独立 QC 后批准。允许 A2 的租户策略必须已生效，场景族连续 N 次独立复核零阻断且抽检无误判；首次放宽出待确认决定包，N 由具名管理员维护 | 缺真实数据授权、试点批准或独立证据继续阻断。变更验证器或模型路由退回初始档。保守默认和超时均不能放行 |
| 受监管、对外或不可逆动作 | 受监管交付恒 A1；R3 首期关闭，另有批准策略、职责分离、真正的具名放行后方可按其范围执行 | 数据所有者与 QA 须确定正文边界及具体签署形式。电子签名、临床安全、合规认证均须独立证据。控制面再次核对当前修订与撤权 |
| 开发票与试点票 | [ADR-0009](../依据文档/adr/ADR-0009-SIGNOFF-SPLIT-MACHINE-RECEIPT.md) 先覆盖全部在册票的分类表。机器类由可信脚本按同提交/同夹具复算；须人担责或判断的票保留具名签署。任一级 FAIL 整票 FAIL，部分取得 PARTIAL，均未取得 NOT_RUN，全部取得 PASS | 拒绝生成者代签、旧提交/过期回执。dev:* 只可用于 development+synthetic 验证流程，不改变 T、Qᴮ、Pᴬ 或对应票状态 |

R2 的独立技术验证回执只能证明其覆盖的技术项，业务 QC/真实环境/试点分别由对应人员承担。G0 第 2、4、5、6 项已有开发期范围批准，只在隔离合成范围内启用；试点前仍须分别由原登记岗位确认。其余八项依原登记册。H04-03 需独立 QA 复验，H05-01/02 需预算和受众发布方签核，H06-02/03 需真实第二 Runtime、安全/法务及供应链证据，H07-01 需独立业务 QC，H07-02 的具名试点批准须晚于 H07-01 且范围/版本一致。拟议 TH-01–TH-05 的数值不构成生产政策。[ADR-0009](../依据文档/adr/ADR-0009-SIGNOFF-SPLIT-MACHINE-RECEIPT.md) · [ADR-0010](../依据文档/adr/ADR-0010-G0-SCOPE-APPROVAL.md) · [ADR-0012](../依据文档/adr/ADR-0012-DELIVERY-RELEASE-TIERS.md) · 签核登记表

**版本和制品。** ENG-05/06/08 按 DSH 0.2.2-rc.5、commit `9c2670d3bce5275e0d1610272958121af87787bb`，有效 checkout 为 `upstream/deepseek-harness-git`。rc.1 仅为历史取得记录，坏检出不得参与构建。采用逐包构建路径 B、独立锁、显式依赖，宿主单例用 peer，纯库按实际分发的闭包记录精确版本/摘要/许可。D02 历史扫描 12 包、82 处相对导入（23 处越过 exports、59 处不稳定入口）；插件间源码互引为零。先给库构建稳定 exports 和类型，再改消费者，最后收紧对生产与测试的扫描。内联与外部依赖的选择按包记录，对 Cordis/DSH 单例做身份测试。独立干净目录 pack→安装→逐项 import→锁定宿主装/卸/重挂，两种支持 OS 分别取证。核对 SDK/会话、工具、配置、Client、安装五面，上游升级须评测集、合同回归和实操回退。REG-14 生产直连脚本、REG-15 dataSecurity 声明、REG-16 许可证及传递闭包分别核对，不以标注或本机 link 证明部署安全。上游基线复核 · 包边界路径 B · 插件开发规范 §5–11

**当前证据上限。** H 交付报告 12-05 的快照记录全仓 26/26、控制面 517 例中 516 通过/1 跳过、企业 Harness 27 个信封 20 PASS/7 NOT_RUN。D36 的试点 P0 十项、P1 三项均为 NOT_RUN；真实项目数据、员工真实试点均未放行，生产未在该次决定范围。独立审计与后续交付数字有各自时间点，禁止相加或套用到本次设计。实施验收须重跑当前提交的证据链，将工程、目标环境、独立业务 QC、组织批准列为 E/T/Qᴮ/Pᴬ 四栏。H 交付报告 §九 · D36 §2–3
