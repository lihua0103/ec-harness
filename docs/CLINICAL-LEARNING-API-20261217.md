# 临床经验学习接口试用与验收

2026-12-17 · 面向控制面、知识服务及测试环境维护者

先在隔离环境完成一次只读预览，再由复核人决定是否提交单条纠正。以下样本全为合成元数据。试用只验证接口行为，临床适用性仍由项目团队依据当前方案确认。参见[架构、需求与开发接入](CLINICAL-LEARNING-IMPLEMENTATION-20261217.md)。

## 1. 用现成样本做只读预览

准备一个可编辑的测试 Run，登录主体须有 `work.edit` 及该 Run 的项目权限，组织、区域与知识绑定一致。Run 需要已绑定项目和知识插件，并能从执行镜头、队形或唯一选角确定岗位。已冻结场景时，请求场景须与其一致。表中岗位为示例，**请求体不得填写岗位、身份、租户或项目**。

| 可直接 POST 的 JSON | Run 的知识插件 | 样本岗位 | 预期结果 |
|---|---|---|---|
| [01-dvp.json](../evidence/clinical-learning-20261217/preview/01-dvp.json) | `dm-dvp` | `clinical.dm` | REVIEW，W6 检查从选填改为必填 |
| [02-listing.json](../evidence/clinical-learning-20261217/preview/02-listing.json) | `dm-listing` | `clinical.medical` | REVIEW，分列来源与派生标记 |
| [03-participants.json](../evidence/clinical-learning-20261217/preview/03-participants.json) | `ec-clinical-dm-participants` | `clinical.pm` | REVIEW，改按事件时间排序 |
| [04-viz.json](../evidence/clinical-learning-20261217/preview/04-viz.json) | `ec-clinical-dm-viz` | `clinical.stats` | REVIEW，改按受试者去重计数 |
| [05-build.json](../evidence/clinical-learning-20261217/preview/05-build.json) | `edc-build` | `clinical.edc-builder` | REVIEW，改为条件显示 |
| [06-visit-hold.json](../evidence/clinical-learning-20261217/preview/06-visit-hold.json) | `dm-dvp` | `clinical.dm` | HOLD，W6 改到 W9，`reason=REMAPPED`、`changed=["visit"]` |

向控制面发送 `POST /api/runs/{runId}/corrections/preview`，使用 `Content-Type: application/json`。从仓库根目录运行下例。PowerShell 变量 `$ControlBase`、`$RunId`、`$Session` 分别来自测试宿主地址、DVP 测试 Run 和已认证的 WebRequestSession。采用其他认证方式时，沿用宿主已有认证客户端。

```powershell
$uri = $ControlBase.TrimEnd('/') + '/api/runs/' + [uri]::EscapeDataString($RunId) + '/corrections'
$sample = 'evidence/clinical-learning-20261217/preview/01-dvp.json'
$preview = Invoke-RestMethod -Method Post -Uri "$uri/preview" -WebSession $Session -ContentType 'application/json' -InFile $sample
$preview | ConvertTo-Json -Depth 8
```

HTTP 200 返回 `readOnly: true` 和 `deltas`，逐项对照 [expected.json](../evidence/clinical-learning-20261217/preview/expected.json) 中同文件的 `expected`。预览不会写入纠正、审计或投递队列。换用第六份样本时可沿用同一个 DVP Run。

- 顶层仅允许 `beforeRows`、`afterRows`、`reasonCode`。两侧不能同时为空，每侧最多 500 行，请求总量上限 1 MiB。理由码为 `PROTOCOL`、`METADATA`、`MEDICAL_REVIEW`、`QC`、`EXCEPTION` 之一。
- 每行使用稳定的 `key`、`scope`、`action`。同侧重复键会被拒绝。范围包含场景、EDC、方案版本、访视、表单、字段和生效条件。Viz 的访视与表单都填 `NA`。只填受控代码，禁止填写受试者编号、原始取值或自由文本。格式校验无法识别所有敏感标识。
- 位置和动作均未变化时无差异。新增、删除、位置改变或同位置多行会进入 `HOLD`，须先人工澄清。只有 `REVIEW` 项带可提交的 `clinical`。无权操作返回 403，Run 不存在返回 404，非法形状或岗位歧义返回 400，单侧超过 500 行返回 413。

## 2. 人工复核后提交一条纠正

核对方案版本、适用访视、例外和修改依据后，单独执行下例。控制面 `POST /api/runs/{runId}/corrections` 接收 `note` 和单个 `clinical` 对象。不要提交整条差异、整批结果或 HOLD 项。服务端重新检查权限和岗位。预览结果不会锁定基线，也不充当审批凭据。

```powershell
if ($preview.readOnly -ne $true -or @($preview.deltas).Count -ne 1 -or
    $preview.deltas[0].state -ne 'REVIEW' -or $null -eq $preview.deltas[0].clinical) {
    throw '需要人工复核一条有效的 REVIEW 差异'
}
$body = @{ note = 'Synthetic review of W6 metadata'; clinical = $preview.deltas[0].clinical } | ConvertTo-Json -Depth 8
$receipt = Invoke-RestMethod -Method Post -Uri $uri -WebSession $Session -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($body))
$receipt.correction.correctionId
```

`note` 去除首尾空白后须有 1 至 2000 个字符。HTTP 200 的 `correction` 含 `correctionId`、`runId`、`note`、`actor`、`createdAt`。结构化纠正的备注保留在控制面业务记录及响应中，学习事件以理由码代替备注。旧版仅提交备注的路径仍可传递文本，请单独治理。超时后先核对业务记录，每次重新 POST 都会生成新编号。

通过 [控制面投递逻辑](../packages/platform-control/src/learning/knowledge-capture.ts) 核验发件箱，再在授权项目核对来源事件 `revision:{runId}:correction:{correctionId}` 和待分析个案。HTTP 200 仅确认控制面已记录。投递、提炼安全候选、独立验证、发布及新 Run 的固定快照读取要分别留证。普通个案列表隐藏结构化定位，复盘工具提示的冲突只覆盖当前返回页。

## 3. 受控知识服务接入

在 [createKnowledgeServiceServer](../packages/platform-knowledge/src/http.ts) 的可信宿主中接线。普通认证与 `serviceAuthenticator` 必须分离。独立服务凭据映射实际主体、组织、区域及允许的 `pluginIds`。以下接口使用知识服务地址和 JSON POST，不能交由模型或浏览器自行签发授权。

| 接口 | 所需身份和授权 | 设置 `serviceTrust` 后的额外条件 |
|---|---|---|
| `/learning/cases/open-clinical` | 控制面投递，主体种类 `service`。仅传 `context`、`sourceEvent`、`hypothesisKey="PENDING_ANALYSIS"` | 用途 `knowledge.learning.correction`，委托项目与上下文项目相同 |
| `/learning/clinical-patterns` | 独立服务凭据映射的 `operator`，逐个案授权。缺少 `resolveClinicalGrant` 时返回 403 | 用途 `knowledge.learning.patterns`，委托种类为 `operator` 且主体与凭据相同。若委托限制了项目，整批须属于该项目 |

网关应验证签名、覆盖外部转发头并限制直连。启用 `serviceTrust` 时需由可信上游提供 `x-dsh-service-presentation`、`x-dsh-purpose`、`x-dsh-service-signature`。内置检查核对上游、受众、用途、时效、委托和签名头非空，不能替代网关的密码学验签。默认 HTTP 客户端只配置服务令牌不足以完成这一步。

**宿主回调均须同步返回。** 仅配置 Cordis 的服务令牌不会自动装配下列授权源。

- `authorizeLearningProject` 接收 `actorId, kind, orgId, region, pluginId, projectId, path`。接入后仅显式返回 `true` 才放行，缺项目或拒绝返回 403。作用于个案路由、受控捕获以及归纳中的每个引用。此回调默认可选，共享部署应接入项目权限台账。
- [resolveClinicalGrant](../packages/platform-knowledge/src/learning/clinical-patterns.ts) 接收 `actorId, orgId, region, pluginId, projectId, caseId`。从同一授权快照核实用途、完整项目族血缘及独立复核记录。任一引用无权或查询失败，整批拒绝。授权结果含 `authorized: true`、`familyId`、`use`、`original`。可计入的原始学习证据还须提供 `review`，包含个案、知识 ID、修订号、`digest(sourceEvent)` 得出的 `sourceDigest`、内容摘要、独立复核人及独立性标记。复核人与提案人须不同。宿主应排除整族留出样本，包括请求之外的同源修订。

归纳请求只允许一个插件及 1 至 200 个引用。下列示例中的标识须换成同一授权环境中已存在的项目与知识个案 ID，不能用控制面的 `correctionId` 代替 `caseId`。

```json
{
  "pluginId": "dm-dvp",
  "cases": [
    { "projectId": "synthetic-study", "caseId": "synthetic-case" }
  ]
}
```

知识服务自行核对提案、当前 ACTIVE 修订、摘要和撤回记录。返回 `{"ok":true,"result":[]}` 代表本批无可计入条目。有效分组始终为 `PENDING`，分别标注同组结论冲突 `CONFLICT`、仅一个独立来源族 `SINGLE_FAMILY` 或多族一致待审 `REVIEW`。归纳不创建发布记录。不要在请求中夹带身份、授权、族标识或复核证据。

## 4. 暂停、回退与验收

- 知识服务的 `setTenantLearningEnabled` 优先于全局 `setLearningEnabled`，由操作员控制。暂停时临床开案、投影、受控候选写入和归纳均受阻，保留历史个案。控制面仍可能记录并排队。恢复时检查重试和死信，按原事件重投并核对重复回执。
- 复盘投影按组织、区域、插件、项目过滤。旧投影缺少服务端写入的 `detail.projectionScopeV1` 时默认隐藏，同键重放可能报 `LEARNING_CASE_EVENT_CONFLICT`。保留原始台账，按权威来源核查并单独审批迁移，禁止按备注或同名个案推断。回退旧读端前先关闭共享库的投影复盘入口。
- 在 [createWorkbenchServer](../packages/platform-control/src/http.ts) 注入 `seenCaseIds(roleId, scenarioId)`，同步从训练和开发记录返回已见用例 ID 数组。默认未注入时按空清单处理，无法证明留出集独立。已接入后查询失败或返回非法数据会阻止判定，泄漏时报 `EVALUATION_SET_HOLDOUT_LEAK`。不要在请求体中提供此清单。

验收可按顺序复核[预览与写入](../packages/platform-control/tests/clinical-correction.test.ts)、[服务投递](../packages/platform-knowledge/tests/clinical-delivery.test.ts)、[项目隔离与暂停恢复](../packages/platform-knowledge/tests/projection-scope.test.mjs)、[归纳授权及拒绝](../packages/platform-knowledge/tests/clinical-pattern-http.test.ts)、[五插件合成知识发布与撤回](../packages/platform-knowledge/tests/clinical-roundtrip.test.mjs)和[岗位评测](../packages/platform-control/tests/role-evaluation-service.test.ts)。这些用例不能替代部署现场的真实网关、项目权限、独立复核和临床业务验收。
