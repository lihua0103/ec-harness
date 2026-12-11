> 计划版本：1.0（定稿）· 2026-12-10　编制角色：AI 测试经理　被测对象：DeepSeek Harness 临床 AI 智能体平台（DSH 2.2）
> 依据：docs/clinical-doc 三份 2.2 开发定稿（01 系统架构设计 / 02 详细需求说明书 208 项 / 03 详细开发计划 WP-01~WP-21）及其附件合同
> 执行状态：本文件全部用例为 NOT_RUN（计划已定稿，尚未执行）

# 02 接口 API 验收

## 1 目的与范围

本分册的验收对象是 DSH 2.2 的三个接口面：知识权威服务（K 面）、控制面（C 面）、工作台服务端（W 面）。验收在真实进程上发起真实 HTTP 请求，逐条核对路由存在性、鉴权、授权、参数校验、错误映射与跨服务降级。

- K 面：`packages/platform-knowledge/src/http.ts` 暴露的健康检查与 51 条 POST 路由，逐条验收。
- C 面：`packages/platform-control/src/http.ts` 的 `/api/` 前缀下 34 个资源分组的全部路由，逐条验收。
- W 面：`packages/platform-workbench/src/index.ts` 的代理规则与自有模型路由，按代理行为验收。

范围外事项：

1. 上游内核（`upstream/`）内部接口不在本分册验收范围内，本分册只验收其对外的 HTTP 契约。
2. 只跑进程内测试不算接口验收。需求书 :325 规定，合成报文中的身份、租约和通过标志不能作为真实进程证据；本分册全部用例必须打真实进程，进程内测试只作底线。
3. 正式实例（控制面 3096）不在本分册触碰范围内，全部用例只在环境 E2 上执行。

公共约定（全分册适用）：

- 结果取值：PASS / FAIL / NOT_RUN / BLOCKED（环境或前置不满足）/ N/A（必须写明理由）。
- 优先级：P0 阻断（未认证可写、越权可见、依赖不可用时静默成功）/ P1 严重 / P2 一般 / P3 轻微。
- 判据类型：确定性 / 统计 / 量表。
- 证据目录：`evidence/acceptance-20261210/<用例号>/`。每个请求必须留存方法、路径、请求体摘要、响应状态码、响应体摘要五项。
- 环境：E2 隔离真实环境，根目录 `$TEMP/dsh-acceptance/full`，全部使用合成数据；知识权威 `127.0.0.1:4310`、控制面 `3197`、Web `3082`。

## 2 接口清单快照

快照口径：2026-12-10 源码快照。表一为 K 面 51 条路由的业务分组，表二为 C 面资源分组，表三为 C 面已取证的具体路由。

### 2.1 表一 K 面路由分组（51 条，全部 POST，健康检查另计）

| 组名 | 路由 | 条数 |
| --- | --- | --- |
| 审计 | `/audit/anchor`、`/audit/anchor/rebaseline`、`/audit/export`、`/audit/verify` | 4 |
| 绑定 | `/binding/bind`、`/binding/get`、`/binding/read`、`/binding/revalidate` | 4 |
| 业务裁定 | `/business-decision` | 1 |
| 引用与事实 | `/citations`、`/coverage-facts`、`/project-profile` | 3 |
| 草稿 | `/drafts/create`、`/drafts/delete`、`/drafts/list`、`/drafts/update` | 4 |
| 学习个案与安全捕获 | `/learning/capture-safe`、`/learning/cases/dispose`、`/learning/cases/list`、`/learning/cases/open`、`/learning/cases/projects`、`/learning/cases/propose` | 6 |
| 镜头 | `/lens/read` | 1 |
| 偏好 | `/preferences/delete`、`/preferences/for-run`、`/preferences/get`、`/preferences/pause`、`/preferences/set` | 5 |
| 回执 | `/receipt/apply`、`/receipt/issue`、`/receipt/outcome` | 3 |
| 发布 | `/releases/list`、`/releases/pointer`、`/releases/publish`、`/releases/rollback`、`/releases/withdraw` | 5 |
| 重验 | `/revalidation/list`、`/revalidation/request`、`/revalidation/resolve` | 3 |
| 评审 | `/review/candidates`、`/review/candidates/accept` | 2 |
| 作用域晋升 | `/scope/promote` | 1 |
| 快照 | `/snapshot/resolve` | 1 |
| 模板 | `/templates/latest`、`/templates/list`、`/templates/pin`、`/templates/register` | 4 |
| 用量 | `/usage/rules`、`/usage/run` | 2 |
| 验证任务 | `/validation/tasks`、`/validation/tasks/drain` | 2 |
| 合计 | 17 组 | 51 |

条数核对：4+4+1+3+4+6+1+5+3+5+3+2+1+1+4+2+2 = 51，与 K 面 51 条路由逐条一一对应，无重复、无遗漏。

### 2.2 表二 C 面资源分组（34 个分组、39 处分支判断）

| 分组 | 分支数 | 是否已取证具体路由 |
| --- | --- | --- |
| learning | 3 | 否 |
| knowledge | 3 | 否 |
| apps | 2 | 是 |
| works | 1 | 是 |
| workbench | 1 | 否 |
| todos | 1 | 否 |
| templates | 1 | 是 |
| submissions | 1 | 否 |
| sessions | 1 | 否 |
| search | 1 | 否 |
| runs | 1 | 是 |
| reviews | 1 | 否 |
| quotas | 1 | 是 |
| projects | 1 | 是 |
| preferences | 1 | 否 |
| personal-drafts | 1 | 否 |
| outbox | 1 | 否 |
| ops | 1 | 是 |
| models | 1 | 是 |
| metrics | 1 | 否 |
| issues | 1 | 是 |
| interactions | 1 | 否 |
| health | 1 | 是 |
| fs | 1 | 否 |
| evaluations | 1 | 否 |
| evaluation-runs | 1 | 否 |
| domains | 1 | 否 |
| deployment | 1 | 否 |
| delivery-packages | 1 | 否 |
| decision-policies | 1 | 是 |
| coverage-matrix | 1 | 是 |
| catalog | 1 | 是 |
| audit | 1 | 是 |
| approvals | 1 | 否 |

表二注：C 面为 34 个资源分组、39 处分支判断，分组名称与分支数逐条枚举如上，以第 2.4 节清单导出步骤的 grep 结果对账。

### 2.3 表三 C 面已取证具体路由

元信息（7 条）：

| 方法 | 路径 | 行号 | 归属分组 |
| --- | --- | --- | --- |
| GET | `/health` | :488 | health |
| GET | `/ops/panel` | :511 | ops |
| GET | `/catalog` | :898 | catalog |
| GET、PUT | `/decision-policies` | :970、:975 | decision-policies |
| GET | `/quotas` | :992 | quotas |
| GET | `/audit/export` | :1111 | audit |
| GET | `/issues` | :1145 | issues |

应用（7 条）：

| 方法 | 路径 | 行号 | 归属分组 |
| --- | --- | --- | --- |
| GET | `/apps/:app/models?version=:ver` | :913 | models |
| GET | `/apps/:app/:ver/approval` | :918 | apps |
| POST | `/apps/:app/:ver/approval` | :922 | apps |
| POST | `/apps/:app/:ver/approval/revoke` | :935 | apps |
| POST | `/apps/:app/:ver/rollback` | :940 | apps |
| GET | `/apps` | :955 | apps |
| GET | `/apps/:app/:ver` | :959 | apps |

项目（5 条）：

| 方法 | 路径 | 行号 | 归属分组 |
| --- | --- | --- | --- |
| GET | `/projects` | :1162 | projects |
| POST | `/projects` | :1166 | projects |
| GET | `/projects/:id/profile` | :1172 | projects |
| GET | `/projects/:id/workspaces` | :1177 | projects |
| POST | `/projects/:id/workspaces` | :1181 | projects |

工作（8 条）：

| 方法 | 路径 | 行号 | 归属分组 |
| --- | --- | --- | --- |
| GET | `/works/query` | :1192 | works |
| GET | `/works` | :1216 | works |
| POST | `/works` | :1229 | works |
| GET | `/works/:id` | :1249 | works |
| PUT | `/works/:id/workspace` | :1269 | works |
| GET | `/works/:id/conversation` | :1275 | works |
| GET、PUT | `/works/:id/draft` | :1280、:1284 | works |
| POST | `/works/:id/archive` | :1290 | works |

运行（6 条）：

| 方法 | 路径 | 行号 | 归属分组 |
| --- | --- | --- | --- |
| GET | `/runs/query` | :1570 | runs |
| GET | `/runs` | :1587 | runs |
| POST | `/runs/:id/reconcile` | :1593 | runs |
| GET | `/runs/:id` | :1597 | runs |
| GET | `/runs/:id/activities/stream` | :1601 | runs |
| GET | `/runs/:id/events/stream` | :1650 | runs |

知识代理（14 条）：

| 方法 | 路径 | 行号 | 归属分组 |
| --- | --- | --- | --- |
| GET | `/knowledge/releases` | :744 | knowledge |
| POST | `/knowledge/releases` | :757 | knowledge |
| GET | `/knowledge/releases/:id/impact` | :768 | knowledge |
| POST | `/knowledge/releases/:id/withdraw` | :772、:774 | knowledge |
| POST | `/knowledge/releases/:id/rollback` | :772、:778 | knowledge |
| POST | `/templates/register` | :789 | templates |
| GET | `/templates/latest` | :800 | templates |
| GET | `/templates/list` | :807 | templates |
| POST | `/templates/pin` | :813 | templates |
| GET | `/knowledge/review/candidates` | :824 | knowledge |
| POST | `/knowledge/review/candidates/accept` | :828 | knowledge |
| POST | `/knowledge/lens/read` | :839 | knowledge |
| POST、GET | `/learning/capture-outbox` | :849、:854 | learning |
| GET | `/runs/:id/knowledge-citations` | :1757 | runs |

表三注：本表按方法逐条计 47 行（元信息 7、应用 7、项目 5、工作 8、运行 6、知识代理 14），以第 2.4 节清单导出步骤的 grep 结果对账。

表三补充注（2026-12-11 复核）：

- 行号基准：2026-12-11 复核 `packages/platform-control/src/http.ts`。2026-12-10 版表三基于更早的 `http.ts` 快照，行号整体偏移约 162-163 行，本轮已逐条重核。实测各组偏移并不一致：元信息与应用组约 +163，知识代理组约 +164，项目与工作组约 +276，运行组约 +331，故旧值不可按固定差值换算，须逐条以本轮值为准。
- `/decision-policies` 只有 `GET`（读现行 active 清单）与 `PUT`（写版本化策略，返回 201），没有 `POST`。
- `/apps/:app/models` 的版本号走查询参数 `?version=:ver`，路径中没有 `:ver` 段。
- `POST /knowledge/review/candidates/accept` 的 `candidateId` 与 `expectedRevision` 放在请求体，路径中没有 `:id` 段。

### 2.4 清单导出步骤

1. 在 `packages/platform-knowledge/src/http.ts` 执行路由 grep：定位路由表 `ROUTES`（:214），导出全部路由键与总数。
2. 在 `packages/platform-control/src/http.ts` 执行路由 grep：以 `/api/` 前缀剥离处（:1502）为起点，导出全部分支路径与资源分组名称。
3. 把两处 grep 结果与本快照表一、表二、表三逐条对账，输出「快照缺失」「快照多出」两张差异清单。
4. 新增或删除的路由必须登记后再测，不得沿用旧清单执行用例；差异清单与裁定结论一并存入 `evidence/acceptance-20261210/TC-API-R-01/`。

## 3 场景模板

| 模板 | 定义 | 通过标准 | 适用范围 |
| --- | --- | --- | --- |
| T1 正常 | 合法主体加合法请求 | 必须返回 2xx，响应字段与合同一致，副作用按预期落库 | 全部路由 |
| T2 参数 | 必填缺失、类型错误、超长、格式错误、未知字段 | 必须返回 400 或合同约定的错误码，且零副作用 | 全部写接口 |
| T3 鉴权 | 无凭据、错误凭据、过期凭据 | 必须返回 401，不得返回任何业务数据 | 全部路由 |
| T4 越权 | 低权主体、跨租户、跨项目、伪造身份头 | 必须返回 403 或不泄露存在性的 404 | 全部路由 |
| T5 幂等与并发 | 重复提交、并发提交、过期版本号 | 必须幂等或返回 409，不得产生重复数据 | 全部写接口 |
| T6 错误映射 | 每类错误码到 HTTP 状态码的映射逐类核对 | 映射必须与合同一致，未知错误不得静默返回 500 | 全部路由 |
| T7 依赖不可用 | 知识权威不可达、控制面不可达、未配置 | 必须返回确定的 503 或 502 及稳定错误码，不得静默成功 | 跨服务路由 |

## 4 知识权威接口用例（TC-API-K）

| 用例号 | 名称 | 优先级 | 前置 | 步骤与期望 | 判据 | 证据 | 依据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| TC-API-K-01 | 健康检查 | P0 | 知识权威已启动于 127.0.0.1:4310 | ①不带任何凭据请求 `GET /health`。②记录状态码与响应体。期望：必须返回 200 且响应含 `ok: true`；不得要求鉴权头 | 确定性 | `evidence/acceptance-20261210/TC-API-K-01/` | http.ts:641 |
| TC-API-K-02 | 51 条路由正常路径全覆盖 | P0 | 合成数据就绪，绑定与发布链路可用 | ①按《03-知识沉淀专项验收》的链路顺序逐条调用 51 条路由。②每条留存请求与响应摘要。期望：每条必须返回 200（仅 `/scope/promote` 为 201）且 `ok` 为真；不得有跳过项。覆盖率必须 100% | 确定性 | `evidence/acceptance-20261210/TC-API-K-02/` | http.ts:214、:694 |
| TC-API-K-03 | 参数校验 | P1 | 同上 | ①对 51 条路由分别发空请求体。②发缺必填字段请求。③发超长字段请求。期望：必须返回 400 或合同错误码，零副作用；不得写入任何记录 | 确定性 | `evidence/acceptance-20261210/TC-API-K-03/` | http.ts:166 |
| TC-API-K-04 | 未认证拒绝 | P0 | 同上 | ①对 51 条路由分别不带凭据请求。②带错误凭据请求。期望：必须全部返回 401 `KNOWLEDGE_AUTH_REQUIRED`；不得返回任何业务数据 | 确定性 | `evidence/acceptance-20261210/TC-API-K-04/` | http.ts:657 |
| TC-API-K-05 | 两通道不得混用 | P0 | 两套凭据就绪 | ①对服务路由清单内路径用员工令牌请求，必须被拒。②对清单外路径用服务凭据请求，必须被拒。③各自用正确通道请求，必须成功。判定为混用即 FAIL | 确定性 | `evidence/acceptance-20261210/TC-API-K-05/` | http.ts:588-614、:656 |
| TC-API-K-06 | 越权与伪造身份头 | P0 | 至少两个租户的合成数据 | ①伪造 `x-dsh-org`、`x-dsh-region`、`x-dsh-kind` 访问他人租户数据。期望：必须被拒或返回 `KNOWLEDGE_NOT_FOUND`，不得泄露存在性。②镜头读取的五种拒绝码各验证一例 | 确定性 | `evidence/acceptance-20261210/TC-API-K-06/` | http.ts:18-36、:171 |
| TC-API-K-07 | 方法与未知路由 | P2 | 无 | ①对已知路由改用 GET 请求。期望：必须返回 405 `KNOWLEDGE_HTTP_METHOD_NOT_ALLOWED`。②请求不存在的路径。期望：必须返回 404 `KNOWLEDGE_HTTP_ROUTE_NOT_FOUND` | 确定性 | `evidence/acceptance-20261210/TC-API-K-07/` | http.ts:645、:649 |
| TC-API-K-08 | 幂等与乐观并发 | P1 | 绑定、个案、回执、发布链路可用 | ①重复提交绑定、个案提案、安全捕获，结果必须不变。②带过期修订号应用回执，必须返回 409 `KNOWLEDGE_REVISION_STALE`。③带过期版本号发布，必须返回 409 `RELEASE_VERSION_STALE` | 确定性 | `evidence/acceptance-20261210/TC-API-K-08/` | http.ts:156 |
| TC-API-K-09 | 错误码到状态码映射 | P1 | 无 | ①对 400、401、403、404、409、410、413、503 每类至少构造一例。②逐例核对状态码与错误码。期望：映射必须与合同一致；不得出现 500 | 确定性 | `evidence/acceptance-20261210/TC-API-K-09/` | http.ts:156-174 |
| TC-API-K-10 | 请求体上限 | P2 | 无 | ①发送超过 1,000,000 字节的请求体。期望：必须返回 413 `KNOWLEDGE_HTTP_BODY_TOO_LARGE`。②`/templates/register` 的放宽上限单独构造边界值与超限值各一例 | 确定性 | `evidence/acceptance-20261210/TC-API-K-10/` | http.ts:619、:675-683 |
| TC-API-K-11 | 响应信封一致 | P2 | 无 | ①逐条抽查成功响应，必须为 `{ok:true, result}`。②抽查失败响应，必须为 `{ok:false, error}`。③201 只允许出现在 `/scope/promote`，其余路由出现 201 判定为 FAIL | 确定性 | `evidence/acceptance-20261210/TC-API-K-11/` | http.ts:177、:694-698 |

## 5 控制面接口用例（TC-API-C）

| 用例号 | 名称 | 优先级 | 前置 | 步骤与期望 | 判据 | 证据 | 依据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| TC-API-C-01 | 健康检查 | P0 | 控制面已启动于 3197 | ①请求 `GET /api/health`。期望：必须返回 200 | 确定性 | `evidence/acceptance-20261210/TC-API-C-01/` | http.ts:325 |
| TC-API-C-02 | 三十四个资源分组全覆盖 | P0 | 合成数据就绪 | ①每个资源分组至少一条路由走通正常路径。②按表三逐条调用已取证的具体路由（表三共 47 行）。期望：必须全部返回 2xx 且响应与合同一致；覆盖率必须 100% | 统计 | `evidence/acceptance-20261210/TC-API-C-02/` | http.ts:1502 |
| TC-API-C-03 | 参数校验 | P1 | 同上 | ①对应用、项目、工作、运行四类已取证路由逐条发缺参请求。②发类型错误请求。③发超长请求。期望：必须返回 400 或合同错误码，零副作用 | 确定性 | `evidence/acceptance-20261210/TC-API-C-03/` | http.ts:1502 |
| TC-API-C-04 | 未认证拒绝 | P0 | 无 | ①不带凭据访问全部已取证路由。期望：必须返回 401 `UNAUTHENTICATED`；不得返回任何业务数据 | 确定性 | `evidence/acceptance-20261210/TC-API-C-04/` | http.ts:1507-1509 |
| TC-API-C-05 | 主体与角色权限矩阵 | P0 | 九种角色与服务主体凭据就绪 | ①建立「三类主体（无角色操作者、九种角色、服务主体）× 动作」矩阵。②逐格发起请求。期望：放行集合外的组合必须返回 403 `PLATFORM_AUTHORIZATION_DENIED`；服务主体不得执行只允许操作者的动作 | 确定性 | `evidence/acceptance-20261210/TC-API-C-05/` | policy.ts:262-267 |
| TC-API-C-06 | 身份头剥离 | P0 | 无 | ①请求中自带 `x-dsh-subject`、`x-dsh-org`、`x-dsh-roles` 等身份头冒充他人。②核对服务端实际主体。期望：客户端身份头必须被剥离，不得改变实际主体 | 确定性 | `evidence/acceptance-20261210/TC-API-C-06/` | http.ts:32-41、:1518 |
| TC-API-C-07 | 运行生命周期接口 | P0 | 工作与运行链路可用 | ①创建运行，必须返回 201。②查询、事件流、活动流各调用一次，必须可用。③取消运行后终态必须正确。④`POST /runs/:id/reconcile` 只对可对账的运行生效，对不可对账运行必须被拒。⑤带过期版本号的写操作必须返回 409 | 确定性 | `evidence/acceptance-20261210/TC-API-C-07/` | http.ts:1570-1650 |
| TC-API-C-08 | 工作草稿并发 | P2 | 两个主体访问同一工作 | ①保存草稿 `PUT /works/:id/draft` 时携带过期 `expectedRevision`。期望：必须返回冲突码，不得覆盖他人草稿 | 确定性 | `evidence/acceptance-20261210/TC-API-C-08/` | http.ts:1280、:1284 |
| TC-API-C-09 | 知识代理路由 | P0 | 知识权威可用 | ①12 条知识代理路由逐条调用，转发结果必须与知识权威直连结果一致。②构造知识侧错误，错误码必须原样透传。③缺必填参数（如缺 `pluginId`）必须返回 `REQUEST_JSON_INVALID` | 确定性 | `evidence/acceptance-20261210/TC-API-C-09/` | http.ts:580-692 |
| TC-API-C-10 | 学习捕获出站队列 | P1 | 学习捕获链路可用 | ①调用 `POST /learning/capture-outbox` 写入。②调用 `GET /learning/capture-outbox` 查询，必须返回计数。③制造死信后重放，重放结果不得重复入库 | 确定性 | `evidence/acceptance-20261210/TC-API-C-10/` | http.ts:686-692 |
| TC-API-C-11 | 决定策略读写 | P1 | 管理员主体就绪 | ①`GET /decision-policies` 读取现行 active 清单。②`PUT /decision-policies` 提交 `{scope, version, document}` 写入新版本后立即发起一次决策，新策略必须对后续决策生效；版本回退必须被拒。③无权主体读写 `GET`、`PUT` 必须被拒 | 确定性 | `evidence/acceptance-20261210/TC-API-C-11/` | http.ts:970、:975 |
| TC-API-C-12 | 配额、运维面板、审计导出 | P1 | 审计账本有记录 | ①调用 `GET /quotas`、`GET /ops/panel`、`GET /audit/export?limit=200`。②`limit` 必须生效，返回条数不得超过 limit。③无权主体调用必须被拒 | 确定性 | `evidence/acceptance-20261210/TC-API-C-12/` | http.ts:829、:348、:844 |
| TC-API-C-13 | 问题清单与覆盖矩阵 | P1 | 账本数据就绪 | ①调用 `GET /issues` 与覆盖矩阵接口。②把返回计数与账本逐项比对。期望：计数必须与账本一致（KNW-14）；不一致判定为 FAIL | 确定性 | `evidence/acceptance-20261210/TC-API-C-13/` | http.ts:878 |
| TC-API-C-14 | 幂等与并发创建 | P1 | 无 | ①并发发起同一工作的多次创建请求。②并发发起同一运行的多次创建请求。期望：只允许一个成功，其余必须返回冲突码，不得产生重复数据 | 确定性 | `evidence/acceptance-20261210/TC-API-C-14/` | http.ts:890、:937 |
| TC-API-C-15 | 错误码到状态码映射 | P0 | 无 | ①运行冲突类必须返回 409。②`AuthorizationError` 必须返回 403。③以 `_ACCESS_DENIED` 或 `_AUTHORIZATION_DENIED` 结尾的码必须返回 403。④运行时内核专用错误类逐个核对映射并登记对照表，对照表内容执行时回填。⑤未知错误不得静默返回 500 | 确定性 | `evidence/acceptance-20261210/TC-API-C-15/` | http.ts:169-174 |
| TC-API-C-16 | 知识权威不可达 | P0 | 允许停止知识权威进程 | ①停掉知识权威。②调用知识代理路由。期望：必须返回 503 `KNOWLEDGE_SERVICE_UNAVAILABLE`；不得静默返回空结果或成功。③旧捕获入口必须返回 410 `KNOWLEDGE_LEGACY_CAPTURE_DISABLED` | 确定性 | `evidence/acceptance-20261210/TC-API-C-16/` | http.ts:580-692 |

## 6 工作台服务端用例（TC-API-W）

| 用例号 | 名称 | 优先级 | 前置 | 步骤与期望 | 判据 | 证据 | 依据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| TC-API-W-01 | 代理透传 | P0 | 控制面与工作台均可用 | ①经 `/platform-workbench` 前缀访问控制面接口。②同一请求直连控制面。期望：状态码与响应体必须与直连一致；转发头 `authorization`、`cookie`、`x-dsh-subject`、`x-dsh-org`、`x-dsh-region` 必须原样到达控制面 | 确定性 | `evidence/acceptance-20261210/TC-API-W-01/` | index.ts:26、:84 |
| TC-API-W-02 | 跨站写拒绝 | P0 | 工作台可用 | ①发跨站写请求。期望：必须返回 403 `CROSS_ORIGIN_REFUSED`。②构造预检不通过场景，必须返回 401 或 403 `CROSS_ORIGIN_REFUSED`；不得放行到控制面 | 确定性 | `evidence/acceptance-20261210/TC-API-W-02/` | index.ts:203、:222、:268 |
| TC-API-W-03 | 控制面不可达与未配置 | P0 | 允许停止控制面、允许改本地配置 | ①停掉控制面后发起代理请求，必须返回 502 `CONTROL_PLANE_UNREACHABLE`。②以未配置控制面地址的实例发起代理请求，必须返回 503 `CONTROL_PLANE_UNCONFIGURED`。两者均不得静默成功 | 确定性 | `evidence/acceptance-20261210/TC-API-W-03/` | index.ts:210、:343 |
| TC-API-W-04 | 模型路由接口 | P2 | 控制面可用 | ①请求 `/platform-workbench/api/model-routes`。期望：必须返回可用模型路由清单，字段与合同一致 | 确定性 | `evidence/acceptance-20261210/TC-API-W-04/` | index.ts:29 |
| TC-API-W-05 | 代理路径校验 | P0 | 工作台可用 | ①构造路径穿越请求（含 `..` 段）。②构造非前缀路径请求。期望：两者必须被 `safeProxiedPath` 拒绝，不得转发到控制面 | 确定性 | `evidence/acceptance-20261210/TC-API-W-05/` | index.ts:84 |

## 7 跨面对账用例（TC-API-R）

| 用例号 | 名称 | 优先级 | 前置 | 步骤与期望 | 判据 | 证据 | 依据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| TC-API-R-01 | 清单导出与覆盖率对账 | P0 | 第 2.4 节清单导出步骤已执行 | ①按第 2.4 节重新导出三面路由清单。②生成「路由 × 模板」覆盖表。期望：T1、T3、T4 覆盖率必须 100%，T2、T5 对写接口覆盖率必须 100%；未覆盖格必须逐格写明原因，无原因的未覆盖格判定为 FAIL | 统计 | `evidence/acceptance-20261210/TC-API-R-01/` | 需求书 :325 |
| TC-API-R-02 | 前后端合同一致 | P0 | Web 端可运行 | ①枚举工作台客户端调用的每个接口。②逐个在控制面核对存在性与响应形状。期望：不存在接口数与字段错位数必须为 0 | 确定性 | `evidence/acceptance-20261210/TC-API-R-02/` | http.ts:1502 |

## 8 执行顺序与前置

前置条件：环境 E2 就绪，且《01-验收计划总纲》的全量门禁通过。前置不满足时，相关用例记 BLOCKED 并写明缺口。

执行顺序：

1. K 面（TC-API-K-01 至 TC-API-K-11）。
2. C 面（TC-API-C-01 至 TC-API-C-15）。
3. W 面（TC-API-W-01、TC-API-W-02、TC-API-W-04、TC-API-W-05）。
4. 跨面对账（TC-API-R-01、TC-API-R-02）。
5. 停服务的用例（TC-API-C-16、TC-API-W-03）单独排在最后，同一时间只跑一份。

K 面必须按《03-知识沉淀专项验收》的链路顺序驱动，以复用同一批合成数据，避免重复造数。进程内测试（`tests/http.test.ts` 等 4 个文件）只作底线，不替代真实进程调用。P0 用例失败时立即停止后续用例并转缺陷流程，缺陷修复后从失败用例起重跑。

## 9 结果记录模板

| 用例号 | 接口面 | 方法与路径 | 模板 | 结果（PASS/FAIL/NOT_RUN/BLOCKED/N/A） | 证据位置 | 缺陷编号 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| （待填） | K/C/W | — | T1-T7 | NOT_RUN | `evidence/acceptance-20261210/<用例号>/` | — | — |
