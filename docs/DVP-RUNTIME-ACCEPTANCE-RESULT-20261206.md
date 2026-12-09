# DVP 运行时验收执行记录（2026-12-06）

> 依据：[DVP-RUNTIME-VERIFICATION-CHECKLIST.md](./DVP-RUNTIME-VERIFICATION-CHECKLIST.md)
> 执行原则：隔离环境、真实 HTTP 入口、独立读回；命令测试仅作预检。未读取真实知识库、未复制凭据、未改现有活服务与生产配置。

## 1. 结论速览

| 验收项 | 结论 | 关键证据 |
| --- | --- | --- |
| P0 失败复现（Workbench 正式 Run） | **PASS** | Run `d7ea1d90…` FAILED `WORKER_FINISH_ERROR`；5×“模型请求重试中…”；直连探针 429 `1310` |
| P0 结构化诊断修复 | **PASS** | Run `d3525c34…` FAILED `WORKER_FINISH_ERROR:kind=error;code=RATE_LIMIT`（同一失败机制可区分） |
| P0 真实 DVP 生成 + 独立读回 | **PASS** | Run `3d646a4e…` SUCCEEDED；1 个 XLSX；SHA-256 与登记/封存一致；8 页、63/93/51/1 行 |
| P0 语义抽查 | **PASS（含观察项）** | 63 条核查全部含表单/字段/逻辑/文案；0 占位符；4 条重复键；Query Type 全为 Open |
| P1 知识服务绑定 / 两合成项目采用 / 负例 | **PASS** | 独立权威知识服务 + 合成 ACTIVE 卡；`bindingMode=service`、租户范围、5 个负例、修订不漂移均实测 |
| P1 四类经验自动学习 / 候选隔离 | **PASS** | 四类个案 PENDING→PROPOSED；CANDIDATE 不进入新 Run 绑定；幂等与缺 sourceCase 拒绝 |
| 端口/库/Worker home/工作区隔离 | **PASS** | 独立端口 `3199`/`3201`、独立 DSH_HOME、独立 Worker home、新库、独立工作区 |
| 备份与回滚 | **PASS（未触发回滚）** | 全程使用新目录与新库，旧服务与旧库未改动 |

**总体：P0 与 P1 均已在隔离环境真实跑通（P1 30/30）。剩余限制与开放观察见 §5.3、§7。**

## 2. 环境与构建摘要

- 隔离根：`.runtime/acc-verify-20261206`（独立 DSH_HOME、`worker-home`、`runs`、`knowledge`、新 `workbench.sqlite`）。
- 控制面：`packages/platform-control/lib/api-cli.js --port 3199`（未占用旧实例 3196/3197）。
- 部署构建：`scripts/workbench-deployment.cjs` 重新生成；`ec.dvp@0.3.23`；`runtimeBundleDigest=b25b1101d4c9b10965cfe515942b09e5d1968dfdc215493cbb0a7501fe0556eb`。
- 模型路由（显式选择，未静默换供应商）：
  - 生成：`coding / glm-5.4`（`http://qiyovo.com:3000/v1`，openai-completions，reasoningEffort=high），`catalogDigest=515beee0…`。
  - 复现：`zai-coding-cn / glm-5.3-flash`（配额耗尽）。
- 构建/预检：`platform-control` 与 `dm-dvp` 重建；`tsc --noEmit` 通过；`dm-dvp` 全量 `203` 测试通过、`0` 失败。

## 3. P0：失败复现与根因

### 3.1 正式入口复现（修复前）
- Run `d7ea1d90-f095-42d5-bc9d-1be0a2ca0d68` → `FAILED`，reason `WORKER_FINISH_ERROR`。
- 活动序列：2 条“思考中/开始” + **5 条“模型请求重试中…”**，`finalResponse` 为空，artifacts `0`。
- 与旧验收 Run `ae015ac3…` 的现象、条目数、终态完全一致。

### 3.2 直连探针（外部条件实证）
- `glm-5.3-flash` → HTTP **429** `rate_limit_error`，`code=1310`，限额重置 `2026-12-08 09:18:14`，`request_id=2026120619074385c25a16862349da`。
- `glm-5.4` → HTTP **200**（正常返回）。

**根因**：模型侧配额/限流（外部授权条件），不是宿主加载、模型加载、工具执行或终态处理缺陷。旧日志只有裸错误，无法区分阶段，因此追加最小结构化诊断。

### 3.3 诊断修复
- [worker.ts](../packages/platform-control/src/worker.ts#L785) 新增 `finishFailureDetail`：从终态 `turn/end` 的 reason 提取**白名单字段**（`kind/code/status/retryAfterMs/requestId`），做字符集与长度约束；绝不回显 message/正文/凭据。
- [worker.ts](../packages/platform-control/src/worker.ts#L893) 失败终态携带该明细。
- 修复后同一复现：Run `d3525c34-f545-4963-962a-1b01735c5210` → `WORKER_FINISH_ERROR:kind=error;code=RATE_LIMIT`，活动仍为 5×“模型请求重试中…”。
- 边界：外部配额未修复，也未在未授权下强行换供应商；生成改由用户已授权的 `glm-5.4` 完成。

## 4. P0：真实生成与独立读回

- Run `3d646a4e-5219-4868-ad32-16bb4206dcab` → **SUCCEEDED**，`barrier.artifactsRegistered=true`。
- 产物：`SHC-DVP-DSH-R1-20261206_DVP_V1.0_20261206.xlsx`，`15942` bytes。
- 摘要一致性：
  - 源文件 SHA-256 `7f2b54b31f119fb2110e222981bd5e64c16a79040f32ae0aa2e6152f5bcc3a57`
  - 封存件 SHA-256 同上；与运行登记 `digest` 完全一致。
- 独立读回（`packages/platform-workbook`）：
  - 8 页：Cover / DVP Approval Form / Version History / Edit Checks / Edit Checks(Field Level) / Manual Review / Manual Review for Programming / Dynamic。
  - 有效行：Edit Checks **63**、Field Level **93**、Dynamic **51**、Version History **1**；与模型自报一致。
- 语义聚合抽查（只统计，不回显内容）：
  - Edit Checks：63/63 含表单+字段+逻辑+文案；63 行含访视；13 个表单；逻辑含比较符 30、AND/OR 57、空逻辑 0；**重复键 4**；Query Type 分布 `Open:63`。
  - Field Level：93 行、93 个字段、**2 个表单**；ControlType `CodeList:66 / Text:18 / DateTime:9`；IsRequired/QueryFutureDate/QueryNonConformance 的 Yes 均为 0（源 ALS 未置位，未臆造）。
  - Dynamic：51 行、14 个 CRF 页、51 行含 Condition；类型 `Dynamic Field:35 / Dynamic Page:15 / Dynamic Visit:1`。
  - 全簿占位符（TODO/TBD/N/A 等）**0**。
- 输入限制（如实记录）：
  - ALS `.xlsx` 成功读取；方案 `.docx` 不被插件读取器支持（自报 `PROTOCOL_NOT_PDF`），因此本次规则以 **ALS 为主依据**，未含方案派生内容。
  - 隔离库无注册母本（`TEMPLATE_REGISTRY_EMPTY`），按显式 `useRegistry=false` 使用插件内置骨架生成，非静默降级。
  - 与清单建议的 `2021-CP101-DVP-DSH` 不同：该项目 ALS 为旧版 `.xls` 二进制，本次未做另存派生，故改用含 `.xlsx` ALS 的 `SHC-DVP-DSH-R1-20261206`；2021 对照未执行。

## 5. P1：知识绑定与自动学习（PASS，30/30）

### 5.1 已完成的代码核对与修复
- 核对发现 `dm_dvp_materialize_card` 仍接受调用方自报 `knowledgeRef/knowledgeId` 作为授权，未依赖可信 Run 上下文。
- 已修复：[index.ts](../plugins/dm-dvp/src/index.ts#L577) 起为该工具增加 `runId`（必填）与 `projectId`（可选）；服务端按 `runId` 还原 Run 固定快照并分页校验：
  - 引用不在快照 → `KNOWLEDGE_REF_NOT_IN_SNAPSHOT`
  - 同 id 但修订/摘要不符 → `KNOWLEDGE_REF_DIGEST_MISMATCH`
  - 省略 `availableArtifactsJson` 时取 Run 绑定的 `inputManifest.artifacts`（服务端），不信任客户端自报。
- 预检：`tsc --noEmit` 通过；`dm-dvp` 203 测试全通过。**这是代码级修复，不等同于运行时两项目采用验证。**

### 5.2 测试环境修复与实跑结果（30/30 PASS）

修复内容（测试环境，不改现有活服务/生产配置）：

- 新增 `packages/platform-control/scripts/p1-acceptance.ts`：在同进程装配**权威知识服务**（独立 SQLite）+ `InProcessKnowledgeAccess` + `attachInProcessKnowledgeBinder`，以真实 HTTP 入口（端口 3201）创建 Run。
- 合成知识卡：`synthetic.dvp.date-window` rev1→rev2（ACTIVE），另有未 validate 的 `synthetic.dvp.unapproved`；全部为封闭合成文本，不来自真实项目。
- 企业范围绑定：部署范围 `acme/acceptance`，绑定回执含 `orgId/region`；Run 创建显式传 `inputArtifacts`。
- 租户解析修复（产品侧）：`searchPinnedForRun` 以服务端按 runId 还原的绑定租户为准；调用方省略 `orgId/region` 时仍使用绑定快照（集合不扩大），显式给出则必须一致，`projectId` 保持严格一致。插件工具无需注入租户即可工作（脚本末项实测 `items=1`）。

实测结果（证据：`.runtime/acc-verify-20261206/p1/p1-result.json`）：

| 检查 | 结果 |
| --- | --- |
| 服务模式装配 / 绑定回执 | `policy=service`；A/B 两次 Run 均 `bindingMode=service`，携带 `acme/acceptance` |
| 固定快照 | 两个项目绑定同一卡 `revision=1` + 同一 `contentDigest`；快照摘要按项目作用域不同且为 64 位十六进制 |
| 未批准卡不绑定 | `synthetic.dvp.unapproved` 不在任何 Run 绑定 |
| 同卡两项目参数采用 | A `-7..3 day inclusive`（target V1），B `-14..7 hour exclusive`（target V2）；规则不同、均带 knowledgeRef 与 2 个 evidenceRefs |
| 负例 | `KNOWLEDGE_REF_NOT_IN_SNAPSHOT`、`KNOWLEDGE_REF_DIGEST_MISMATCH`、`KNOWLEDGE_RUN_ID_REQUIRED`、`KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH`（跨项目）、`KNOWLEDGE_RUN_BINDING_UNAVAILABLE`（未知 Run） |
| 修订不漂移 | 发布 rev2 后新 Run 绑定 rev2；在途 Run A 仍固定 rev1 |
| 四类经验学习 | 信息获取/报告解读/复述环境/业务解析 四个个案 PENDING→PROPOSED；经 `captureSafeAbstract + sourceCaseId` 生成 4 个 CANDIDATE |
| 学习幂等与拒绝 | 同幂等键重放 `duplicate=true`；未知 sourceCase → `LEARNING_CASE_NOT_FOUND`；缺 sourceCase → `KNOWLEDGE_SOURCE_CASE_REQUIRED` |
| 候选隔离 | 新 Run 绑定仅含 ACTIVE 卡（rev2），不含任何 CANDIDATE |

### 5.3 开放观察与未执行项

- **已修复（宿主租户注入）**：原始 `KnowledgeService`（worker bundle 的 `provide` 形态）此前在调用方不带租户时会被 `KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH` 拒绝。现由服务端按 runId 还原绑定租户，调用方只给 `pluginId/projectId` 即可；跨项目/显式跨租户仍拒绝（负例保持 PASS）。
- **未执行（撤回）**：release 级“撤回后旧快照失效”未实测；本轮覆盖了“未批准/未 validate 不绑定”和“在途 Run 不漂移”。
- **未执行（真实模型 Run 组合）**：未验证模型在 Run 内主动调用 `dm_dvp_materialize_card` 的行为；工具层已用真实 Run 绑定实测。
- 未读取真实知识库、未复制凭据；全部为合成知识与合成项目参数。

## 6. 优先级问题清单

| 优先级 | 问题 | 状态 |
| --- | --- | --- |
| P0 | 模型侧配额耗尽（glm-5.3-flash，429/1310） | 外部未解；已记录重置时间，未静默换供应商 |
| P0 | Worker 失败只有裸 `WORKER_FINISH_ERROR`，无法区分阶段 | 已修复（结构化白名单诊断） |
| P0 | 旧部署发布清单与当前插件库摘要不一致、15 分钟超时不足 | 已修复（重新生成发布清单；隔离部署超时 60 分钟） |
| P1 | `materialize_card` 接受调用方自报知识引用 | 已修复（runId+快照校验+服务端工件清单） |
| P1 | 知识服务绑定/两项目采用/负例/四类学习 | 已实测通过（30/30，隔离环境） |
| P1 | worker 宿主未注入租户 scope 时企业绑定会 CONTEXT_MISMATCH | 已修复（服务端按 runId 还原绑定租户；跨项目/跨租户仍拒绝） |
| P2 | 方案 `.docx` 不支持，生成仅基于 ALS | 限制记录；不影响本次读回结论 |
| P3 | Edit Checks 4 条重复键；Query Type 全为 Open；Field Level 仅覆盖 2 个表单 | 观察项，建议业务复核 |

## 7. 未测项与限制

- P1 未测“真实模型 Run 内在 Run 内主动调用 `dm_dvp_materialize_card`”组合；工具层已用真实 Run 绑定实测。
- 未测 release 级撤回后旧快照失效；仅覆盖未批准不绑定与在途不漂移。
- 仅生成 1 个项目、1 次成功 Run；未做与人工基线的逐行差异对比。
- 未验证 `.xls` 旧版 ALS 的读取路径；未验证母本注册表非空时的模板保真。
- 未对真实知识库、生产配置、现有活服务做任何改动。
- 本轮不代替用户做最终发布决定；就证据而言，**P0 与 P1 的隔离验收均已通过，仍保留 §5.3 的开放观察**。

## 8. 复现命令（隔离环境）

```powershell
# P0 控制面（隔离，端口 3199）
.\.runtime\acc-verify-20261206\start-control.ps1
# P0 失败复现（glm-5.3 配额）
node .runtime\acc-verify-20261206\repro-53.mjs
# P0 正式生成（glm-5.4）
node .runtime\acc-verify-20261206\gen-54.mjs
# P0 独立读回
node .runtime\acc-verify-20261206\readback.mjs
node .runtime\acc-verify-20261206\semantic.mjs
# P1 知识绑定/两项目/负例/四类学习（端口 3201，进程内权威知识服务）
cd packages\platform-control
node --import tsx scripts\p1-acceptance.ts
```
