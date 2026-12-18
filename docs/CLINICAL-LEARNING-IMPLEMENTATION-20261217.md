# 五插件临床经验学习｜架构、需求与开发接入

2026-12-17 · 本次代码增补 · 适用于受控测试与集成验证

## 1. 业务目标和边界

以 DVP 为例。基于已生效的方案，数据管理员把第 6 周的某项检查由选填改为必填。系统需要知道哪一个岗位在什么业务场景、方案版本、访视、表单、字段和条件下做了调整。另一个项目遇到相似字段时，应先核对其本地方案和例外条款。仅凭出现次数，不能把前一个研究的必填结论复制过去。

本次开发把这类规则级修改接入现有控制面、知识服务和 PostgreSQL 台账。模型可在后续受管任务中查阅已验证、发布且仍被许可的知识。训练数据集的配对和重复计分检查也有相应补强。本次不训练模型权重，不自动改写 EDC，不执行生产发布。工作台界面没有新增自动采集控件。接入方仍需把业务操作转换成受控元数据，或由有权限的人员通过现有纠正接口提供标注。

|阶段|负责模块|关键行为|
|---|---|---|
|识别变化|[临床规则投影](../packages/platform-knowledge/src/learning/clinical-correction.ts)|按稳定行键比较两个投影。新增、删除、位置变化及同位置多行交人工澄清。|
|核实身份|[控制面绑定](../packages/platform-control/src/learning/clinical-correction.ts)|由 Run 解析项目、知识插件和处理岗位。提交人授权与执行岗位分别检查。|
|保存与投递|[纠正与发件箱](../packages/platform-control/src/learning/knowledge-capture.ts)|在业务事务记录原始备注及受控事件，异步重新核对来源。|
|开案与复盘|[个案台账](../packages/platform-knowledge/src/learning-cases.ts)、[复盘与归纳](../packages/platform-knowledge/src/learning/clinical-patterns.ts)|同一事件重投去重。复盘时标明本页位置冲突，待核实意见不可直接视为有效经验。|
|提案与复用|[知识服务](../packages/platform-knowledge/src/service.ts)|去项目化方法经过候选、独立验证和发布后，供新 Run 按固定版本检索。|
|临床采纳|项目业务负责人、医学或独立 QC|核对目标项目依据、可适用前提及例外。业务结论沿用项目裁决流程。|

## 2. 五插件场景和动作

表中岗位均省略统一前缀 `clinical.`。岗位表示来源 Run 的处理视角，提交者及审核者权限另行确定。前后动作必须不同，且都属于同一个插件的词表。

|知识插件 ID|场景 ID|来源岗位|动作|
|---|---|---|---|
|dm-dvp|dvp.produce|dm-programmer、dm、dm-lead、dbd、stats、medical、qc|OPTIONAL、REQUIRED、CONDITIONAL|
|dm-dvp|dvp.revise|dm、dbd、stats、qc|同上|
|dm-listing|listing.produce|dm、dbd、medical、stats、qc|SOURCE_ONLY、DUAL_FLAG、REVIEW_DISCORDANCE|
|dm-listing|listing.rerun-batch|dm、dbd、medical、stats|同上|
|ec-clinical-dm-participants|participants.produce|pm、dm、stats、qc|VISIT_ORDER、EVENT_ORDER、REVIEW_TIMELINE|
|ec-clinical-dm-viz|viz.denominator|dm、stats|OBSERVATIONS、UNIQUE_SUBJECTS、UNIQUE_VISITS|
|edc-build|build.field|edc-builder|ALWAYS_VISIBLE、CONDITIONAL_DISPLAY、READ_ONLY|

前五行对应现有场景目录。后两行是本次定义的经验分类，不会自动创建编排场景。已有 Run 声明场景时需完全一致。未登记编排场景的应用仍需具备可核实的项目、租户、插件与岗位绑定才能提交。实际注册 ID 见 [装配清单](../knowledge-assembly.json)。

- DVP 需区分选填、必填和条件触发。方案版本或访视变更后重新确认。
- Listing 需保留来源标记，将派生标记单独展示，医学意见与术语表版本不一致时先复核。
- Participants 需区分计划访视顺序与实际事件时间。未知时间不补造。
- Viz 汇总指标的 visit、form 固定为 `NA`，field 指向指标，condition 标识获准分析人群与时间窗。按受试者或访视实例去重需核对统计口径。
- Build 标记字段显示条件或只读状态。动作描述本次复核焦点，不能完整表达组合属性。涉及两个独立条件时使用不同的条件标识，并分别核对生效、失效、重复表单和历史值。

## 3. 规则投影与业务请求

### 3.1 生成变化清单

**推荐业务接入**。对授权 Run 调用 `POST /api/runs/{runId}/corrections/preview`。使用 [六份请求样本及 PowerShell 试用步骤](CLINICAL-LEARNING-API-20261217.md)。HTTP 从 Run 取得岗位，行内不得传 roleId。每份投影上限为 500 行。预览只读，REVIEW 的 clinical 已可直接供单条复核使用。下文是进程内纯函数合同，受信调用方需先填入岗位。

调用 `compareClinicalRows(beforeRows, afterRows, pluginId, reasonCode)`。从 `@ec-clinical/platform-knowledge/learning` 导入。调用方必须在同一授权项目内提取两版投影。行键来自该插件的稳定业务标识，禁止用行号、中文标签或相似度猜测身份。

```ts
import { compareClinicalRows } from '@ec-clinical/platform-knowledge/learning'

const scope = {
  roleId: 'clinical.dm', scenario: 'dvp.produce', edc: 'rave',
  baseline: 'V2', visit: 'W6', form: 'LAB', field: 'RESULT', condition: 'SCHEDULED'
}
const beforeRows = [{ key: 'rule1', scope, action: 'OPTIONAL' }]
const afterRows = [{ key: 'rule1', scope, action: 'REQUIRED' }]
const changes = compareClinicalRows(beforeRows, afterRows, 'dm-dvp', 'PROTOCOL')
```

以上示例返回一项 REVIEW。未变化行不输出。新增、删除、重新映射或范围歧义返回 HOLD，重复行键、未知动作、额外属性等拒绝整批。比较函数是供插件或受控后端调用的纯函数，不自行读取工作簿，不自动开案。若一批修改原因不同，按经确认的原因分开处理。

### 3.2 提交具名纠正

使用已有受权会话向控制面发送 `POST /api/runs/{runId}/corrections`。以下字段为合成示例，runId 必须换成对应任务的真实绑定值。JSON 只供执行接口使用，不包含凭据。

```json
{
  "note": "按已确认的方案条款核对第六周检查要求，例外情况另行审核。",
  "clinical": {
    "scenario": "dvp.produce",
    "edc": "rave",
    "baseline": "V2",
    "visit": "W6",
    "form": "LAB",
    "field": "RESULT",
    "condition": "SCHEDULED",
    "before": "OPTIONAL",
    "after": "REQUIRED",
    "reasonCode": "PROTOCOL"
  }
}
```

1. 从进程内比较结果提取 clinical 时**移除 roleId**。HTTP 预览已完成移除。不要附带项目、插件、租户、签批、角色或任意业务字段。接口要求 `work.edit` 及 Run 范围授权，主体与知识绑定的组织、区域必须明确且一致。处理岗位来自冻结角色镜头、队形或唯一选角。岗位不唯一或相互矛盾时，先修复任务绑定。
2. 受控标识长度 1–96，首位为 ASCII 字母或数字，后续可用字母、数字、下划线、点、冒号和短横线。不接受通配及未知值。原因码为 PROTOCOL、METADATA、MEDICAL_REVIEW、QC、EXCEPTION。方案及字段定位是待核验标注，格式合法不能证明临床正确。禁止把病历值、联系方式、路径或原文填入标识。
3. note 去除首尾空白后须有 1–2000 个字符。结构化模式将原备注留在业务表，并在成功响应中返回给当前提交者。知识事件只带原因码和受控标注。纯 note 的历史路径仍可能传递备注，不能借此绕过数据最小化要求。
4. 成功响应为 HTTP 200，含 correction 对象。保存 correctionId 以核对投递结果。该响应只证明业务纠正已保存。客户端重复 POST 会产生新的纠正 ID，超时先核实已有记录。消息重投应沿用原事件，不另建业务纠正。

## 4. 服务投递与数据隔离

控制面发件箱负责把已核实事件投递给知识服务。出队时再次检查原 Run、插件、项目、输入摘要和角色。投递器缺席时应监控积压，出现范围漂移时核对源记录和死信原因。控制面 [bootstrap](../packages/platform-control/src/bootstrap.ts) 和 [Cordis](../packages/platform-control/src/cordis.ts) 共用事件投影逻辑。以下是知识服务内部 HTTP 合同的合成示例，业务前端禁止直调。

`POST /learning/cases/open-clinical` 的请求体如下。实际投递应由 [事件投影器](../packages/platform-control/src/learning/case-source-event.ts) 生成。例中省略可选输入与工件摘要。有摘要时事件和 evidence 的对应值必须一致。

```json
{
  "context": { "orgId": "ORG1", "region": "CN", "projectId": "P1", "pluginId": "dm-dvp" },
  "hypothesisKey": "PENDING_ANALYSIS",
  "sourceEvent": {
    "eventId": "revision:run1:correction:corr-1",
    "contributor": "platform-control",
    "projectionVersion": "l01-case/1",
    "kind": "revision.manual_edited",
    "runId": "run1",
    "payloadVersion": 2,
    "semantics": {
      "note": "PROTOCOL",
      "evidence": { "runId": "run1", "correctionId": "corr-1" },
      "clinical": {
        "roleId": "clinical.dm", "scenario": "dvp.produce", "edc": "rave",
        "baseline": "V2", "visit": "W6", "form": "LAB", "field": "RESULT",
        "condition": "SCHEDULED", "before": "OPTIONAL", "after": "REQUIRED", "reasonCode": "PROTOCOL"
      }
    }
  }
}
```

|接入点|部署要求|
|---|---|
|控制面 HTTP 客户端|配置 knowledgeServiceRouteToken 对应的 serviceToken，引用独立密钥。普通用户令牌和验证者令牌不能替代它。|
|知识服务端|在 http.serviceCredentials 中配置 kind 为 service 的身份，指定 actorId、orgId、region 和非空 pluginIds。按最小范围列出允许的真实插件 ID。不得把密钥写入代码、文档、测试日志。|
|额外服务信任校验|如启用 serviceTrust，网关还需提供可验证的服务声明和委托，purpose 为 knowledge.learning.correction，委托项目与 context.projectId 一致。应在实际环境独立验证网关装配。|
|进程内投递|使用受信服务主体，携带组织、区域和允许的插件。普通调用不能借控制面通用代理提权。|
|兼容路径|普通 /learning/cases/open 拒收结构化 clinical。历史 v1 及非结构化 v2 仍走既有入口。|

同一租户、插件、事件和假设键的相同投递复用个案。内容不符须调查冲突，不允许后一次覆盖前一次。普通个案列表和处置结果去掉结构化事件的 semantics 及 payloadVersion。原始字段位置仅在授权域内核验。详细判定见 [知识访问层](../packages/platform-knowledge/src/access.ts) 和 [HTTP 服务](../packages/platform-knowledge/src/http.ts)。

## 5. 复盘、归纳和下一次任务

### 5.1 项目内复盘

仅在已授权复盘环境打开 reviewTools。以 `platform_knowledge_learning_cases` 查看指定插件和项目。复盘提示含处理岗位、前后动作、原因码与位置摘要。摘要纳入组织、区域、插件、项目、场景、EDC、基线、访视、表单、字段和条件，刻意不包含角色，以便发现不同岗位在同一位置的相反结论。

冲突检查仅覆盖当前返回页，返回的 conflictScope 为 RETURNED_CASES_ONLY。未标冲突不能证明其他页无冲突。审核人员要回到受控原始证据核对，尤其关注相同字段在计划访视和非计划访视下是否适用不同要求。维持待审用 PENDING，分歧未决用 CONFLICT，无复用价值用 NO_REUSABLE。已提案个案不允许被处置覆盖。并发收到 LEARNING_CASE_STALE 后需重新读取当前状态。

### 5.2 从个案到候选

项目特例走具名业务裁决。可迁移方法从 PENDING 来源个案提交 `captureSafeAbstract`，附可复现的声明、适用前提、限制、合成正反例及幂等键。不得把原项目 OID、方案号、真实事件参数或受试者信息混入方法正文。DVP 另需核对真实差异归因与母本依据。个案不可见时，只提示核对项目 UUID 和 PENDING 引用，不展示其他项目清单或输入错值。

个案变为 PROPOSED 时，候选仍须独立验证。按既有套件、摘要、验证回执和业务签批流程检查。ACTIVE 后还要通过适用发布流程。对新 Run 创建固定绑定，按有效授权读取。早先的固定快照不得自动追加新知识。撤回后必须复查在途任务、缓存及受影响交付物，另行登记人工处置。检索命中、采用和临床验证分别留证。

#### 按插件主题接入下一次任务

审核人在提交候选前核对插件的 `knowledge/manifest.json` 与实际工具检索条件。走授权的 `/learning/capture-safe` 时，在 `input` 内与 `abstraction` 同层填写 `topics` 和适用的 `cardMeta`。仅保存纠正事件不会自动推断主题、场景族或 EDC 家族。主题过滤取交集，候选缺少主题时即使发布也无法通过按主题检索的入口找到。下表列出合成回放的一组配置，其他方法按实际适用性选词。

|插件|复核目标|候选 topics|工具查找条件|
|---|---|---|---|
|dm-dvp|访视必填与豁免用例|`["cases","design"]`|cases 展开为 cases、design。如额外指定场景族，还须提供匹配的判定卡。|
|dm-listing|医学复核中的标记来源|`["medical"]`|medical|
|ec-clinical-dm-participants|页面事件排序|`["page"]`|page|
|ec-clinical-dm-viz|统计口径核验|`["acceptance"]`|acceptance|
|edc-build|条件显示的字段设计|`["edc-build","database-design"]`|编译查 edc-build、database-design、als。对账查 edc-build、database-design、convention。基准比对查 edc-build、convention。|

Build 还须声明与当前工具适配器一致的 `cardMeta.appliesTo.edcFamilies`。通用方法须经审核才可标 `any`。以下为 Rave 例，配套 Run 的可信输入清单须包含 matrix-workbook 或 reference-als。缺证或存在冲突时不展示该建议。

```json
{
  "topics": ["edc-build", "database-design"],
  "cardMeta": {
    "scenarioFamily": "field-design",
    "appliesTo": { "pageSet": ["EC"], "edcFamilies": ["rave"] },
    "evidenceSlots": [
      { "slot": "crf-matrix", "sourcePriority": ["matrix-workbook", "reference-als"], "requiredWhen": "compile-form-from-matrix-row" }
    ],
    "triage": [{ "page": "EC", "rule": "convention" }],
    "conflictsWith": []
  }
}
```

以上为候选输入片段，须与来源、幂等键、完整安全抽象一起校验。三项旧工具 Listing、Participants 和 Viz 的安全抽象参数未开放主题，Build 工具仅读取建议。需按主题复用的经验应在复盘阶段由授权后端提交完整候选。上线前逐插件核对批准词表、项目范围和绑定文件，分别验证旧快照、错误主题、撤回修订均无命中。服务层[合成回放](../packages/platform-knowledge/tests/clinical-roundtrip.test.mjs)使用有完整授权范围的调用方和临时 Worker 文件，不代表真实模型或临床流程已验收。

### 5.3 跨项目只读归纳

受控 HTTP 服务可使用 `POST /learning/clinical-patterns`，缺少独立认证和复核授权来源时拒绝。该端点不向模型开放。参数、项目授权回调及 serviceTrust 见 [受控接口手册](CLINICAL-LEARNING-API-20261217.md)。

`KnowledgeService.clinicalPatterns(principal, {pluginId, cases}, resolveGrant)` 是受控后端方法，没有面向模型或浏览器的开放端点。cases 为 1–200 个 {projectId, caseId}。主体必须为获授权 operator，提供组织、区域及插件白名单。宿主从可信授权台账、独立审核记录及血缘索引提供 resolveGrant。不得由请求体自报独立性或生效状态。

- 全批先查授权。授权缺失、来源不一致或复核摘要不符时中止。实际审核人不能与提案人相同。
- 仅当前生效、未撤回且非派生的插件级原始修订可成为支持证据。受评测留出的方案族应完整隔离。项目修订、翻译与衍生材料必须由宿主标明共同 familyId，代码不能自行识别全部同源文件。
- 生产归纳要求独立复核台账提供有效的概念映射。按组织、区域、插件、岗位、场景、EDC、原动作和已核验的标准概念分组，不同岗位保留各自的证据。多条假设或重放不能重复抬高同一纠正的支持数。输出为摘要分组键、计数和待复核原因，隐藏原访视、字段标识、标准术语及审核人。
- 只有一个方案族时标记 SINGLE_FAMILY。存在不同结论时标记 CONFLICT。多个独立来源一致时标记 REVIEW。三者均保持 PENDING。不得以多数票发布、按名称强行对齐跨项目 OID，或将已迁移的经验再次计作独立来源。

#### 受信术语映射

平台从服务端 `resolveGrant` 返回的 `review.mapping` 读取 [ClinicalMappingApproval](../packages/platform-knowledge/src/learning/clinical-patterns.ts)。HTTP 请求仍只传个案引用和插件 ID。宿主须在复核快照内查验独立复核签名、清单版本、术语有效性、完整项目血缘和撤销记录。下表是合成示例。

| 属性 | 取值示例和判断 |
|---|---|
| `state` | 只有 `APPROVED` 生效，撤销后返回 `REVOKED`。 |
| `notBeforeMs`、`expiresAtMs` | Unix 毫秒，含起点、不含终点。缺失、未生效或到期均不计入。 |
| `concepts.dictionaryId`、`concepts.dictionaryVersion` | 如 `SYN-DICT` 和 `2026.12`。跨版本不合并。 |
| `concepts.baselineClass` | 如 `LAB-CORE-2`。只有经独立确认适用条件等价的方案修订才能进入同一类。 |
| `concepts.visit`、`form`、`field`、`condition` | 由复核人逐一确认标准概念。例如两个不同源字段可映射至同一检测项，但计划与非计划访视需区分。Viz 汇总语义使用独立的汇总概念，禁止以未知值代替。 |
| `bindingDigest` | 由受信台账固化下列摘要，服务用当前个案、有效知识、复核信息及同一份概念重算，发现错配则整批拒绝。 |

```ts
digest(['clinical-mapping-v1', orgId, region, pluginId, projectId, caseId,
  familyId, knowledgeId, revision, digest(sourceEvent), contentDigest,
  reviewerId, notBeforeMs, expiresAtMs, concepts])
```

采用知识服务 `schema.digest` 的规范化 JSON 与 SHA-256。摘要用于检查绑定一致性，签名验证和术语批准仍由可信宿主负责。七个概念属性必须齐全且不能添加其他属性，取值使用 1–96 位受控代码。通配符、空值及 `UNKNOWN` 等占位符会导致证据不匹配。生产进程须显式配置 `NODE_ENV=production`。缺少有效映射的个案不增加支持度，也不能据空结果推断两个项目相同或不存在冲突。返回 `basis=MAPPED_CONCEPTS` 的组仍需在目标项目复核。非生产环境允许旧版缺映射样本单独按动作复盘，标记 `basis=ACTION_ONLY`，不与精确分组混用。

验收包含[独立项目不同字段标识、错配、留出和重复授权](../packages/platform-knowledge/tests/clinical-pattern-service.test.ts)及[五插件 PG 合成回放](../packages/platform-knowledge/tests/clinical-roundtrip.test.mjs)。当前仓库未提供经机构批准的真实术语字典和签署台账。上线前需用同一候选版本接入这两项依赖，复测批准、撤销和冲突。

### 5.4 单 Run Worker 的授权与主题检索

服务绑定若冻结了显式场景，控制面和 Worker 必须按原值参与摘要重建。缺省场景保留缺省，不从主题或模型输入补推。Listing 的检索主题单独过滤。见 [带场景及历史绑定回放](../packages/platform-control/tests/scenario-binding-roundtrip.test.ts)。

DVP 的方法、物化和采用核对，Listing 的手工和场景方法，Participants 与 Viz 的方法查询，均通过 [Worker 读取入口](../packages/platform-knowledge/src/cordis.ts) 检索固定快照。工具仍需传入当前 runId。项目、组织、区域由单任务交付文件和部署的 scopes 校验补齐。带租户的部署须显式声明同一 orgId 和 region，同时授权插件及项目。只配置 allProjects 不能代替租户声明。

- 传入的 Run、插件、项目或租户与绑定不符，文件缺失、被改写、过期、摘要不符，或者读取出错时，Worker 拒绝本次查询，不转向普通服务或活库。旧交付未带 expiresAt 时仍按兼容逻辑读取，生产应核实有效期注入。
- 流程场景取自固定快照。Listing 的 medical 等检索词只筛选主题，不改写已绑定场景。无 Worker 端口时沿用原有服务校验，调用方缺少必要上下文会被拒绝。
- [绑定测试](../packages/platform-knowledge/tests/run-binding-file.test.mjs)覆盖拒绝条件。[合成回放](../packages/platform-knowledge/tests/clinical-roundtrip.test.mjs)校验有项目范围的下一次任务按主题取回，并验证撤回后无法重读。

### 5.5 EDC Build 的建议读取

编译、对账和基准比对返回 `knowledge.review`。只读建议来自获授权的单 Run 交付文件和 readPinned，禁止模型自报 Run 或项目来指定快照。PINNED 表示可展示匹配方法，NO_MATCH 表示无适用项，UNAVAILABLE 表示未能确认范围或绑定。未配置 edc-build 授权时原计算仍可进行。复核结果不得改变 ALS 字节或基准分数。此处仍使用现有 Worker 交付文件，不能视为已完成全部绑定服务化。Rave 以外的适配、逻辑层迁移等限制见 [Build 说明](../plugins/edc-build/README.md)。

## 6. 构建、迁移和回退

1. 在独立开发副本核对各包 package.json、pnpm-lock.yaml、上游只读依赖及编译环境。根目录无统一 package.json。Node 版本需符合目标包 engines，例如 24.24.0。生产构建按锁文件确定版本，不能只依赖根目录的旧版本提示。
2. 在已具备各包声明的本地链接和锁定依赖源时，按包执行 `pnpm install --frozen-lockfile`，再执行 `pnpm run build`。建议依次构建 packages 下的 platform-runtime、platform-identity、platform-workbook、platform-viz、plugin-client-common、platform-knowledge、platform-control，再构建需要交付的插件。先让新版知识服务的导出和声明生效，再构建依赖方。不得沿用旧 lib 作为新源码的构建证据。
3. 按现行环境配置独立测试数据库和服务身份，校验控制面与知识库连接隔离。此增补沿用既有 run_corrections、outbox、学习个案事件和提案结构，无需增加业务表。不要从历史自由文本推断已确认的结构化经验。先部署兼容读取的一侧，再启用新的投递与业务调用。
4. 在仓库根运行 `node scripts/check-development-standard.mjs`，按下表验证成功路径和负例。端到端验证需要与生产隔离的 PostgreSQL、受管身份、独立验证域、批准的知识清单与实际 Worker 绑定。模型和界面验收另行执行。
5. 回退时停用发送结构化请求的调用方，再暂停相关投递。盘点在途事件、死信和已发布方法。先撤回受影响修订并验证旧绑定不可继续使用。保留原始记录、摘要及复核意见，不把新事件强行改写为旧格式。确认旧版本可安全读取后再切换，否则保留兼容读取服务并隔离待处理队列。

## 7. 需求追溯与验收用例

增补测试还包括 [快照场景](../packages/platform-control/tests/scenario-binding-roundtrip.test.ts)、[投影项目隔离和暂停](../packages/platform-knowledge/tests/projection-scope.test.mjs)、[临床归纳与授权](../packages/platform-knowledge/tests/clinical-pattern-http.test.ts)、[已见样本清单](../packages/platform-control/tests/role-evaluation-seen-cases.test.ts) 及 [PG 工作线程通知](../packages/platform-knowledge/tests/pg-bridge-notification.test.mjs)。

下表补充既有需求的测试切入点，不改写历史验收结果。

|关联需求|验收动作与预期|对应代码或用例|
|---|---|---|
|ORC-08、KNW-06|同一位置动作变化待审；行序变化无增量；换访视或换版本待澄清；伪造岗位及跨项目拒绝。|[规则比对](../packages/platform-knowledge/tests/clinical-correction.test.ts)、[控制面纠正](../packages/platform-control/tests/clinical-correction.test.ts)|
|KNW-06、KNW-10|越权投递被拒，重放不重复计数，普通清单不含受限定位。|[投递授权](../packages/platform-knowledge/tests/clinical-delivery.test.ts)、[幂等](../packages/platform-knowledge/tests/clinical-idempotency.test.ts)|
|KNW-07、KNW-09、KNW-11|候选不可被旧任务读取，独立验证并发布后新任务可见。撤回应阻断后续读取。业务裁决需单独验收。|[五插件合成回放](../packages/platform-knowledge/tests/clinical-roundtrip.test.mjs)|
|KNW-13、KNW-15|同源修订只计一个独立方案族；不同结果标冲突；留出、失效、撤回和派生不计支持。|[归纳用例](../packages/platform-knowledge/tests/clinical-patterns.test.ts)、[授权用例](../packages/platform-knowledge/tests/clinical-pattern-service.test.ts)|
|KNW-01、KNW-17|Build 无绑定无建议，缺证或冲突不展示；加载建议前后生成物一致。DVP 错误不列出其他项目。|[Worker](../plugins/edc-build/tests/worker-review.test.ts)、[工具](../plugins/edc-build/tests/tools.test.ts)、[DVP](../plugins/dm-dvp/tests/knowledge-capture-shape.test.ts)|
|TRN-01|锁定集合，检查对照和试验配对、留出泄漏、重复计分及相反结果。整体成绩不能掩盖留出试验臂不达标。|[角色评测](../packages/platform-control/tests/evaluation-set.test.ts)、[实验归因](../packages/platform-control/tests/experiment-attribution.test.ts)|

合成回放用于验证工程控制。真实临床判断正确率、各插件场景覆盖、不同地区的数据权限、生产容量、实际用户操作及模型增量效果仍需独立取证。
