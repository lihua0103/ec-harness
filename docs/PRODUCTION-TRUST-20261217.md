# 生产身份、模型与学习准入手册

适用于 2026-12-17 版本的控制面、知识服务和受信宿主。示例全为合成值。本文说明工程侧拒绝条件和交接步骤。真实机构身份、目录、临床评分台账、发布批准及恢复演练的签字证据须由部署环境产生。

## 1. 启动与职责边界

所有正式服务进程都要设置 `NODE_ENV=production`，由部署系统锁定。控制面从 `--deployment` 或 `PLATFORM_WORKBENCH_DEPLOYMENT` 读取受控清单。下面仅展示清单中 `config` 的相关字段，仍需另行提供完整的 `worker`、应用清单和模型目录。连接串和令牌由受控环境注入。

```json
{
  "identity": {
    "mode": "enterprise",
    "audience": "control-example",
    "issuerAllowlist": ["issuer-example"],
    "idpUrl": "https://identity.example.invalid",
    "revocationUrl": "https://revocations.example.invalid"
  },
  "knowledgeScope": {
    "mode": "enterprise",
    "orgId": "org-example",
    "region": "region-example"
  },
  "requireReleaseApproval": true,
  "requireModelApproval": true,
  "requireModelHealth": true
}
```

- 正式 HTTP 缺省走 hosted。显式 local、缺企业身份、`--seed` 或未显式开启 `requireReleaseApproval` 均拒绝启动。配置只接受 HTTPS 发现与撤销端点、显式签发方名单和受众。先验证配置和身份发现，再创建训练台账、业务存储和调度。部署登记使用独立内部标识 `deployment:registration`，只登记应用和模型目录，不为 HTTP 请求签发身份或批准发布。
- 验签使用签发方密钥、受众、有效期、吊销快照和防重放。按签名断言的 `subject` 生成 `user:<subject>`，机构取签名断言的 `orgId`。只接受一个已知的平台角色，缺角色、未知角色或多个角色拒绝。部署声明了机构时，签名机构必须吻合。仅在两者一致时补入部署地区。外部请求头和请求体没有分配角色、机构或地区的权限。
- 企业身份端口启动后定期刷新密钥和吊销快照，分别为 60 秒和 5 秒。密钥轮换到不受信签发方会拒绝访问。部署应监控刷新结果。单进程防重放存储无法证明跨副本、跨重启的防重放效果，多副本上线前需提供共享校验或可信前置网关的独立验证记录。
- 当前控制面 Cordis 工具只提供会话标识，正式模式拒绝使用开发主体装配或执行工具。受信宿主须独立验证调用者，保留授权与审计。不能通过取消正式环境标志恢复工具访问。

## 2. 机构、项目成员与经验边界

`EC_CLINICAL_MEMBERSHIP_DIRECTORY` 指向受控目录快照文件或 HTTPS 地址。文件权限应禁止普通用户、模型和执行器改写。正式同步使用部署机构绑定事务。远端读取完成后才同步执行历史核对和事件追加。首次配置了目录但同步失败时拒绝启动，后续同步失败时拒绝继续使用旧授权，成功刷新后恢复。正式目录须固定来源、同步时钟并在每个周期刷新 capturedAt。新鲜上限为实际同步间隔加 5000 毫秒。到期、未来时间、时间回退、换源或同步失败均拒绝使用，收到同源有效快照后恢复。同步间隔由 `EC_CLINICAL_MEMBERSHIP_SYNC_MS` 指定，允许 1000 至 600000 毫秒，缺省 5000 毫秒。

```json
{
  "source": "directory-test",
  "capturedAt": "2026-12-17T00:00:00Z",
  "projects": [{
    "projectId": "study-example",
    "members": [{"subjectId": "user:test-reviewer", "state": "active"}]
  }]
}
```

- 纠正和预览先绑定已认证机构，再读取 Run 并核对 `work.edit`、实际项目、机构、地区及有效的显式加入事件。无成员证据、异项目、未生效授权、同刻或更新的撤销事件均拒绝。目录应显式发送 `revoked`，仅从快照删掉成员不会产生撤销事件。真实目录导出需保持 `user:` 前缀。
- 临床标注只处理冻结任务支持的角色和场景。事件只携带受控角色、访视、表单、字段、条件、前后动作、原因码与必要绑定。业务备注仍由业务记录持有。正式审计及新学习事件不带自由文本。历史自由文本进入死信，须经授权人工复核并以结构化标注重新提交。升级不会自动删除历史敏感记录，存量审计、待投递队列和备份另按保留制度处理。
- 生产投递以 `knowledgeScope` 绑定可见来源 Run。跨租户或无法确认来源的消息留在队列核对。缺有效回执不得记为成功。恢复时核验来源、幂等键、授权、确认状态及死信原因，禁止换租户重放和清空队列。

## 3. 模型实际使用

控制面对实际解析到的模型、重试和派发检查当前模型目录。正式模式中配置 false 不能绕过检查。未配置模型且没有解析到模型的任务不要求模型审批。模型登记和偏好配置不构成批准。

| 核对项 | 通过条件 | 拒绝后的处理 |
|---|---|---|
| 健康探测 | 同一 selectionId 和目录摘要，状态 healthy，探测时间合法且没有超前，记录年龄严格小于有效窗口 | 对当前目录重做部署探测，检查控制机时钟和探测调度 |
| 模型审批 | 当前目录摘要匹配，批准者明确，状态 ACTIVE，批准时间不超前，未撤销，未过有效期 | 由授权人重新审阅，历史缺摘要的批准不能在生产沿用 |
| 冻结路由 | 派发时当前目录和冻结模型摘要一致 | 重新评估目录变更，不替换排队任务的模型 |

`EC_CLINICAL_MODEL_HEALTH_MAX_AGE_MS` 接受 1 至 86400000 的十进制整数，缺省 300000 毫秒。默认五分钟和一天上限属于工程假设，业务与运维须结合探测周期、风险和时钟同步审批。记录刚好到期、未来时间、无有效记录以及 degraded、unknown、unavailable 状态均拒绝。系统只核对登记的探测事实，不能证明第三方下一次调用一定成功。

## 4. 职责隔离与学习升档

评测服务的 `seenCaseIds` 与 `scoreWitness` 都由可信宿主同步注入。HTTP 入口为 `createWorkbenchServer` 参数，宿主直查门为 `createPromotionWiring` 的对应依赖。两者必须按同一租户和环境读取受控台账。HTTP 路由使用认证机构开启短事务，直接调用者也须在受信机构事务中执行。裸 CLI 不生成虚拟清单或评分证据。

| 宿主端口 | 必需行为 | 失败处理 |
|---|---|---|
| `seenCaseIds(roleId, scenarioId)` | 返回可信训练和开发暴露用例 ID 数组。空数组需代表已核实零暴露 | 缺失、格式错误、异步或异常返回 503。冻结后发现留出污染也拒绝升档 |
| `scoreWitness(target)` | 仅按 `setId, revision, roleId, scenarioId, masterDigest` 查询独立评分记录。返回同一组字段、`reviewerId, recordId, runs`。每条结果含 `setId, caseId, arm, passed, score` | 缺证、与提交人相同、错版、逐臂结果不符、替换、撤销或台账异常均阻断通过 |
| 晋级复核 | 当前集必须已冻结，记录身份、阈值、评分引用、盲测配对和逐臂结果必须能复算。再读暴露清单与见证 | 仅旧通过汇总不能放行。判定 HTTP 200 仍要检查 `allowed` 和 `verdict.ok` |

批准的评分台账必须由独立主体写入，宿主应按核验过的身份规范化评分人 ID，禁止映射为请求方自报的数据。记录摘要用于发现错配，真实性取决于独立台账和访问控制。新证据不传出逐臂结果与母本引用。评测通过只表示满足对应角色和场景的升档条件，知识发布、应用发布和模型批准仍须分别核对。

## 5. 知识网关

受信启动程序调用 `startKnowledgeAuthority(config, installed)`。Cordis 宿主应在知识插件应用前调用 `ctx.provide('clinicalKnowledgeHttpSecurity', installed)`。两者均须设置 `NODE_ENV=production`，显式启用 `enforceReleasePolicy: true` 并提供已批准的 `releasePolicy`。保留策略版本、批准者、受众发布和默认提升开关。机构绑定与数据库身份要求见下节。命令行 JSON 无法提供受信代码回调。

**身份和授权。** `installed` 应分开提供普通认证器 `authenticator` 和服务认证器 `serviceAuthenticator`。如 Cordis 已配置独立的服务凭据映射，避免同时注入第二个服务认证器。不得依赖转发头推导主体。普通通道配置了令牌时还需校验该令牌。认证结果须含 `actorId`、`kind`、`orgId`、`region` 与明确的 `pluginIds`。每次学习访问均由 `authorizeLearningProject` 按主体、机构、地区、插件、项目和请求路径核对权限，只有同步返回 `true` 才允许。数据库事务的机构取自已认证主体。

**控制面接入。** 生产控制面的 `HttpKnowledgeAccess` 发送 Bearer 凭据，未自行签发服务委托。将其 `knowledgeServiceUrl` 设为受信签名网关地址。网关核实调用方身份、目标项目和操作权限，移除外部自报的身份与签名头，使用独立下游凭据为实际转发的请求签名。控制面不得直连权威服务的生产服务路由。通过网络策略仅放行受信网关。网关缺失、不可达或签名校验失败时保持拒绝，禁止退回普通通道或本地活库。

**服务请求。** 配置 `serviceTrust` 的 `audience`、`trustedUpstreams` 和 `acceptedPurposes`。企业网关验证上游身份和授权后提交独立凭据及 `x-dsh-service-presentation`、`x-dsh-purpose`、`x-dsh-service-signature`。服务声明包含签发服务、密钥标识、受众、用途列表、起止时间和委托。委托的 `kind` 与 `subject` 须匹配已认证主体的类型和标识。网关和 `verifyServiceSignature` 必须使用相同签名规则，绑定原始声明文本、用途、请求方法、路径、正文原始字节的 SHA-256 小写十六进制摘要、主体和类型。验签须同步返回 `true`。不接收仅由工具或客户端自报的授权。密钥留在网关的受控密钥设施内。

| 服务请求 | 签名用途 | 附加要求 |
| --- | --- | --- |
| `POST /learning/cases/open-clinical` | `knowledge.learning.correction` | 服务身份，`delegation.projectId` 与项目一致 |
| `POST /learning/capture-safe` | `knowledge.learning.capture` | 服务通道的 operator 或 service，`delegation.projectId` 与项目一致，按来源案授权 |
| `POST /learning/clinical-patterns` | `knowledge.learning.patterns` | 服务通道的 operator，逐案取得项目许可与 `resolveClinicalGrant`，有委托项目时须全部匹配 |

**插件提案。** DVP、Listing、Participants 和 Viz 的原生工具无法从 DSH 调用标识取得企业登录主体和项目委托。生产时直接调用返回 `KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED`。通用 Cordis 提案也关闭。宿主保留安装与固定消费所需能力，禁止通过注入服务直接读写学习个案。提交走上表的捕获接口，正文含 `context.pluginId`、`context.projectId`、`input.sourceCaseId`、`input.schemaVersion`、`input.idempotencyKey` 与受限的 `input.abstraction`。模型不得持有服务令牌。

DVP 还须在签名正文根级提交 `sourceRunId`，在 `input` 中提供非空的 `title` 和 `topics`。独立宿主可通过 `installed.topicVocabulary` 注入机构批准的只读词表，服务启动时复制快照。Cordis 通过 `ctx.provide('clinicalKnowledgeTopicVocabulary', vocabulary)` 注入。词表外主题拒收，缺少目录时仍需原有独立抽象检查器核准。检查返回 `NO_OUTPUT` 或 `UNAVAILABLE` 均未写入，不能只看 HTTP 200。

受信宿主必须通过 `installed.verifyDvpCaptureEvidence` 查询独立登记的差异见证，先核实已交付母本、本轮输出、非空差异与归因。见证应同时绑定 `actorId`、`kind`、`orgId`、`region`、`pluginId`、`projectId`、`sourceCaseId`、`sourceRunId` 和 `bodySha256`。模型生成的清单、运行标识及其自报摘要不能作为授权。缺少见证、异常或异步结果均拒绝并返回 403。服务还会在已授权的来源个案中核对 `sourceEvent.runId`，不一致与不可见均返回 404。正常捕获只将个案推进至 `PROPOSED`，生成候选并进入验证队列。

**验收。** [生产联测](../packages/platform-knowledge/tests/production-authority.test.mjs) 展示两种装配、临时 Ed25519 密钥和合成差异见证。部署现场仍需核验真实签名设施、凭据轮换与撤销、过期和未授权重放拦截、跨项目隔离及临床数据处置。合法的同键同内容重试可返回幂等回执。出现身份或见证故障时停用写入，恢复原受信配置后再验收。

## 6. 升级、验证与回退

### 审批历史迁移

在控制库完成 `rls-policies.sql` 后，保持停写，由 DBA 在目标控制库运行 `psql -X -v ON_ERROR_STOP=1 -f packages/platform-control/pg/approval-history.sql`。目标库使用已确认的客户端环境或受管连接配置。该步骤只在受控安装或升级阶段执行。

- 首次执行锁定两张旧审批表并将现有记录及其修订号导入 `app.approval_history`，保留旧表，写入独立安装标记。只迁移可见基线，无法补造旧系统已覆盖的历史。正式程序及已安装该组件的库只读历史表的最新修订，同一修订并发写入最多一次成功。撤销与重新批准各新增一版，禁止按旧表 ACTIVE 判断。正式派发在取得执行凭据前复核发布批准。
- `ec_control_writer` 对新增历史表只需 SELECT、INSERT，对安装标记只需 SELECT。重复安装不能覆盖新修订。缺失历史或安装标记时禁止重新导入旧批准，须停写并恢复完整备份。旧程序在切换后不得混跑。旧模型批准缺少目录摘要时需重新审批。
- 验收用合成应用和模型确认新建、撤回、同版本并发冲突、重新审批、重复安装和重新读取。受限账户修改或删除历史应被数据库拒绝。删除表、断电或恢复故障测试只在一次性隔离副本执行。

### 运维核对

- 停止业务写入、调度和投递。保存两库一致性备份、应用制品、配置版本、审计水位和消息游标。先在隔离恢复环境演练升级和回退。不要将密码、令牌、真实受试者数据及原始响应写入验收资料。
- 由 DBA 核对控制库 identity、schema ladder 和最新版 `packages/platform-control/pg/rls-policies.sql`。对知识库遵循 [bind-instance-org.md](../packages/platform-knowledge/pg/bind-instance-org.md) 的顺序与校验。单一知识实例只绑定一个组织。混租或空归属先停写处置。运行凭据与迁移凭据分离，运行角色不得为超级用户、数据库对象所有者或具备 BYPASSRLS。
- 受控注入 `EC_CLINICAL_PG_URL`、`KNOWLEDGE_PG_URL`、`EC_KNOWLEDGE_INSTANCE_ORG_ID`。机构必须与部署一致。生产运行分别使用控制和知识受限写入角色。禁止通过切换为迁移角色规避 42501。
- 在合成数据上复测相同机构正例、异机构不可见、同机构跨项目拒绝、撤销、过期、重复投递、死信、审批冲突与恢复。核对 SQL 受限身份、应用日志、审计记录和发布台账。验收记录单独保存，不将本手册当作已完成的签批。
- 回退时停止所有写入，恢复匹配的程序、数据库备份以及受信网关配置，再核对审计连续性、批准状态和幂等队列。禁止混用旧写入端、降低隔离级别、关闭生产标志或强行通过晋级。

## 7. 可复查测试入口

控制面测试位于 `packages/platform-control/tests/`。重点为 `production-api-entry.test.ts`、`production-model-admission.test.ts`、`production-learning-privacy.test.ts`、`clinical-correction.test.ts` 和 `role-evaluation-seen-cases.test.ts`。知识服务测试位于 `packages/platform-knowledge/tests/`，包含 `production-http-security.test.ts` 和 `production-authority.test.mjs`。涉及 PostgreSQL 的正式测试应通过仓库指定的隔离入口运行。对应测试使用合成数据，不能替代真实部署环境、受控临床验证、信息安全及质量部门的发布决定。
