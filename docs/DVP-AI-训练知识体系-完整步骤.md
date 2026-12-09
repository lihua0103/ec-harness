# DVP AI 训练知识体系 · 完整步骤

> 版本：v1.0（2026-12-06）
> 适用：DSH 工作台 + `platform-control` + `platform-knowledge` + Worker + `dm-dvp`（应用 `ec.dvp`）的 DVP 训练闭环。
> 编写口径：只依据当前仓库源码、配置、`docs/` 记录与 `.runtime/shc-ledger/Comparison/` 台账摘要核对；未读取真实临床正文、受试者数据、真实知识库正文或凭据。
> 读法：本文是“可照做的操作手册”，不是达标声明。凡标 **待确认** 的条目，表示当前代码/配置/台账中没有找到唯一事实，执行前必须现场核实。

## 0. 先读：事实边界与待确认

### 0.1 本文核对过的事实来源

| 来源 | 用途 |
|---|---|
| [DVP-TRAINING-RUN-AUDIT-LOG.md](DVP-TRAINING-RUN-AUDIT-LOG.md) | R3–R6 轮次、H-05 审计、缺陷修复、0.3.22–0.3.28 发布记录 |
| [DVP-KNOWLEDGE-TRAINING-ACCEPTANCE-SCENARIOS-20261206.md](DVP-KNOWLEDGE-TRAINING-ACCEPTANCE-SCENARIOS-20261206.md) | 学习个案、候选、激活、发布、快照、采用证据的现场判据 |
| [DVP-RULE-COUNTING-SPEC.md](DVP-RULE-COUNTING-SPEC.md) | 双锚口径、三元组、差异集 manifest、台账与清理序列 |
| [DVP-RUNTIME-ACCEPTANCE-RESULT-20261206.md](DVP-RUNTIME-ACCEPTANCE-RESULT-20261206.md) | 隔离环境真实 Run、Worker 失败诊断、知识绑定 30/30 |
| [DVP-RUN-ISSUES-20261204.md](DVP-RUN-ISSUES-20261204.md) | token 截断、pwsh 路径、占位 runId、worker 关闭未证明等运行问题 |
| [DVP-TRAINING-LOOP-STANDARD.md](DVP-TRAINING-LOOP-STANDARD.md) | 训练循环通用纪律、环境适配、数据边界 |
| [DVP-PLUGIN-TRAINING-GUIDE.md](DVP-PLUGIN-TRAINING-GUIDE.md) | 插件训练角色分工、四层验收、R1/R2/GP1 历史参考 |
| [DVP-PROJECT-TRAINING-PLAN.md](DVP-PROJECT-TRAINING-PLAN.md) | R0–R5 轮次、硬门 H-01–H-13、停止条件 |
| [DVP-KNOWLEDGE-TRAINING-SYSTEM-REQUIREMENTS.md](DVP-KNOWLEDGE-TRAINING-SYSTEM-REQUIREMENTS.md) | 训练系统目标态、状态机、错误码、FR/NFR |
| [DVP-TRAINING-SYSTEM-HANDOFF-20261206.md](DVP-TRAINING-SYSTEM-HANDOFF-20261206.md) | 当前代码改动、未覆盖项、Run 绑定阻断点 |
| [DVP-RUNTIME-VERIFICATION-CHECKLIST.md](DVP-RUNTIME-VERIFICATION-CHECKLIST.md) | 真实系统验收清单与外部阻断记录 |
| `plugins/dm-dvp/src/`、`packages/platform-knowledge/src/`、`packages/platform-control/src/`、`packages/platform-workbench/src/client/` | 工具参数、状态机、端口、Worker、工作台行为 |
| `.runtime/platform-live/deployment.json`、`.runtime/platform-live/model-route.patch.yml`、`.runtime/worker-home/profiles/worker/cordis.patch.yml` | 当前部署、模型路由、Worker profile |
| `.runtime/shc-ledger/Comparison/training-record.log`、`round-R*.json` | 已发生的轮次与指标 |

### 0.2 数据边界（写进每次任务书）

1. 受试者级数据、`Project_Data`、`.sas7bdat`、`.xpt`、TEST CASE 受试者号不得进入会话、报告或台账。
2. Cover/Approval 的签署人姓名用 `<NAME>`，Approval col-B 值用 `<VAL>`；Cover 临床正文不外显。
3. 已交付 DVP 只用于轮末独立评分，**不得作为生成输入**；生成侧读取帧必须为 0（H-05）。
4. 知识库只走服务面：候选经 `captureSafeAbstract`，激活经操作者通道；不得直接改 SQLite 文件。
5. 凭据只从部署配置/环境变量读取，不写入文档、任务书、日志或报告。
6. `.runtime/data-boundary.json` 的 `dataSecurity` 开关只约束训练流程的人工/脚本行为；产品代码不读取它（`git grep dataSecurity -- packages plugins` 零命中），不得把它描述为产品级脱敏能力。

### 0.3 待确认清单（执行前逐条核实）

| # | 待确认项 | 当前事实 | 建议核实方式 |
|---|---|---|---|
| U-1 | “每项目暂定 5 轮”的口径与 R6 的效力 | 训练计划明确 **R0 基线 + R1–R5 五个训练轮**；“5 轮”指 R1–R5，不含 R0。代码/配置无硬上限；当前台账已有 R6，属于计划外扩轮 | 由业务/训练负责人确认 R6 是“扩展轮”还是“作废重跑”；未确认前，R6 及以后必须单独标注，不得混入 R1–R5 收敛曲线 |
| U-2 | Worker 报 provider `coding` 未注册的精确错误文本 | 源码/文档只给出同类 `no adapter registered for provider`；`model-route.patch.yml` 已声明 `coding`/`glm-5.4` | 以 Worker 日志与 Run 失败详情为准，不凭记忆写码 |
| U-3 | H-05 审计脚本 `audit-h05.py` / `r4-audit.py` 的仓库路径 | 仓库 `scripts/` 未找到；历史记录指向训练工作区 | 在训练工作区/台账目录查找；找不到时按 §5 的会话日志解码法自行审计 |
| U-4 | 9 页 Excel 报告构建脚本 `build-r6-report.mjs` 的仓库路径 | 审计日志引用该名，但仓库 `scripts/` 未找到 | 在训练工作区查找；找不到时用 `dvp-round-comparison.mjs` 的 manifest 重新生成 |
| U-5 | 工作台知识审核面板是否可直接激活 | 后端审核/验收路由存在；工作台面板当前不传 `onAccept`，操作者实际走 CLI | 以 `WorkbenchPage.tsx` 当前实现与现场按钮为准 |
| U-6 | 对话路径“run 记录”的精确查询接口 | 普通对话没有平台 Run；有 Session/Work 绑定记录 | 以工作台网络请求/控制面 `runs`、`works` 表为准；不要用 UI 文案代替 |
| U-7 | 当前部署插件版本 | `plugins/dm-dvp/package.json` 为 `0.3.29`；审计日志最后发布记录为 `0.3.28`（revision 21） | 查 `/api/apps/ec.dvp/default-release` 与安装目录 digest |
| U-8 | WebUI 静态 profile 与部署默认模型的统一方式 | Web profile 静态写 `zai-coding-cn/glm-5.3-flash`；部署 `catalog.defaultSelectionId=model.glm-5.4` | 查 `/api/workbench` bootstrap 的默认/偏好模型与 Run 快照 |

---

## 1. 系统组成与职责

### 1.1 拓扑

```text
浏览器
  │
  ├─ 3095  WebUI / DSH Web 宿主（工作台页面、会话、Work 详情）
  │         └─ 同进程内：3098 知识服务 HTTP 面（KnowledgeService）
  │
  └─ 3096  控制面 platform-control（works / runs / apps / releases / audit）
            └─ 子进程 Worker（无监听端口）
                  ├─ DSH SDK / profile=worker
                  ├─ 独立 run-home（isolateRunHome）
                  └─ 工作区 .runtime/platform-live/runs
```

### 1.2 组件职责与端口

| 组件 | 角色 | 端口 | 关键载体 | 说明 |
|---|---|---:|---|---|
| **WebUI / 工作台** | 员工入口：新建工作、进入对话、发任务书、看运行/历史/设置 | **3095** | DSH_HOME `.runtime/nw-platform-web`；`profiles/web` | 启动脚本 `.runtime/start-web-current.ps1`；页面路由 `/?detail=<workId>` |
| **知识库服务** | 权威知识面：学习个案、候选、验证、激活、发布、检索、快照 | **3098** | `platform/knowledge.sqlite`、`knowledge-catalogue.json` | HTTP 面驻留在 Web 进程内；Web 重启需同时释放 3095/3098 |
| **控制面 platform-control** | 工作/Run/应用发布/Worker 派发/审计/知识绑定 | **3096** | `.runtime/platform-live/workbench.sqlite`、`deployment.json` | 启动：`packages/platform-control/lib/api-cli.js --deployment .runtime/platform-live/deployment.json --port 3096` |
| **Worker** | 执行平台 Run：加载 DSH SDK/profile，读写 Run 工作区，回传终态与产物 | **无端口** | `.runtime/worker-home`、`.runtime/platform-live/runs`、`worker.profile=worker` | 控制面子进程；模型/provider 来自 `worker.patches` 的 `model-route.patch.yml` |
| **dm-dvp 插件** | 业务插件：读 ALS/方案/CRF、生成 DVP、写簿、知识 capture/validate/reconcile | **无端口** | `plugins/dm-dvp`；应用 `ec.dvp` | 工具在会话内由 DSH 宿主注册；当前 `package.json` 版本 `0.3.29` |
| **训练台账目录** | 跨轮台账、差异集、报告、基线副本 | 无 | `.runtime/shc-ledger/Comparison/` | 必须在生成工作区外（H-03），不得放进训练工作区 |

> 端口事实来自 `.runtime/start-web-current.ps1`、`.runtime/restart-web-3095.ps1`、`.runtime/start-control.ps1` 与 `scripts/supervise-services.ps1`。`3098` 与 `3095` 同属 Web 进程，Web 重启会同时影响两者。

### 1.3 当前部署事实（2026-12-06）

| 项 | 值/来源 |
|---|---|
| 控制面端口 | `3096`（`start-control.ps1`） |
| WebUI 端口 | `3095`（`start-web-current.ps1`） |
| 知识服务端口 | `3098`（Web 进程内，`restart-web-3095.ps1` 注释明确） |
| Worker profile | `worker`；`dshHome=.runtime/worker-home`；`workspace=.runtime/platform-live/runs` |
| Worker 模型补丁 | `deployment.json` 的 `worker.patches` 指向 `.runtime/platform-live/model-route.patch.yml` |
| 默认模型 | `.runtime/platform-live/deployment.json`：`catalog.defaultSelectionId=model.glm-5.4` |
| 模型路由 | `model-route.patch.yml`：`coding / glm-5.4`（`openai-completions`）与 `zai-coding-cn / glm-5.3-flash` |
| 知识目录 | 根目录 `knowledge-catalogue.json`（批准 topic 并集来源） |
| 训练台账 | `.runtime/shc-ledger/Comparison/DVP-训练比对台账.xlsx`、`training-record.log` |

**注意**：`worker-home/profiles/worker/cordis.patch.yml` 静态文件本身**不含** `llm-pi-ai` provider；provider 由 `deployment.json` 的 `worker.patches` 注入。诊断 provider 问题时，不能只看该静态 profile 就下结论。

---

## 2. 知识流转：learning case → candidate → validate → ACTIVE

### 2.1 总览

```text
PENDING 学习个案
  │  操作者/控制面通过 /learning/cases/open 开案
  ▼
生成回合（只读输入，生成 DVP）
  │
  ▼
评分端出差异集（dvp-round-comparison → round-<id>-diff.json）
  │
  ▼
第二回合 capture（dm_dvp_knowledge_capture）
  ├─ 必带 sourceCaseId、projectId、directory、diffManifestPath
  ├─ 六字段安全抽象 + title + topics
  └─ 写入 CANDIDATE；来源个案 → PROPOSED
  │
  ▼
技术自检 dm_dvp_knowledge_validate（只自检，不激活）
  │
  ▼
操作者独立验收 scripts/knowledge-accept.mjs（逐 claim 证据 + guards）
  │
  ▼
ACTIVE
  │
  ├─ 若部署有发布指针：发布新 release（指针 CAS）→ 新 Run 才绑定
  └─ 旧 Run 快照不漂移
```

### 2.2 学习个案（LearningCase）

| 项 | 事实 |
|---|---|
| 状态 | `PENDING` / `NO_REUSABLE` / `PROPOSED` / `CONFLICT` |
| 开案入口 | `POST /learning/cases/open`（知识服务 3098；控制面 3096 亦有对应路由） |
| 请求体（知识服务口径） | `{ context: { pluginId, projectId }, sourceEvent: { eventId, contributor, projectionVersion, kind, runId }, hypothesisKey }` |
| 关键坑 | `pluginId/projectId` 必须放在 `context{}` 内；放顶层会报 `KNOWLEDGE_ID_INVALID` |
| 幂等键 | `(tenant, pluginId, eventId, hypothesisKey)`；重复开案返回原个案 `duplicate=true` |
| 成功判据 | 返回 `case.status='PENDING'`，记下 `caseId` |
| 每轮纪律 | 每轮**新开** PENDING 个案；禁止复用已 `PROPOSED` 的个案 |

> 个案是运行台账的延伸，只有标识与摘要，不是知识。`sourceEvent.kind='run.failed'` + 工作 id 是供给用占位事件，不是真实失败 Run；报告里要如实标注。

### 2.3 候选（CANDIDATE）

`dm_dvp_knowledge_capture` 的必填/关键字段（以 [plugins/dm-dvp/src/index.ts](../plugins/dm-dvp/src/index.ts) 当前实现为准）：

| 字段 | 要求 |
|---|---|
| `sourceCaseId` | 必须是 PENDING 个案；capture 成功后个案推进 `PROPOSED` |
| `projectId` | 平台项目 UUID，不是项目名/代号；传错会得到 `LEARNING_CASE_NOT_FOUND` 并列出可用值域 |
| `directory` | 工作目录绝对路径；差异集 manifest 必须落在此目录内 |
| `diffManifestPath` | 相对 `directory` 的 `dvp-round-diff` JSON；缺失/形状不符/零差异/归因合计不符均拒绝 |
| `schemaVersion` | 固定 `1` |
| `idempotencyKey` | UUIDv4；同键同内容幂等返回，同键不同内容冲突 |
| `applicability` | 1–16 条，每条 ≤512 字符，只写通用判据 |
| `method` | 去项目化方法正文，≤4096 字符 |
| `validationStrategy` | 可由已安装验证器复现的窄声明，≤512 字符 |
| `limitations` | 1–16 条，每条 ≤512 字符 |
| `syntheticCases` | 至少 1 个 `{input,expected}`，≤16 个，只用合成字面量 |
| `version` | 语义化 `x.y.z` |
| `title` | **必填**，1–200 字符内容化标题；不得留空或复用模板标题 `Safe abstraction <version>` |
| `topics` | **必填非空** facet 数组；受控词表校验；空数组按形状错拒绝 |
| `cardMeta` | 可选，封闭五键：`scenarioFamily` / `appliesTo` / `evidenceSlots` / `triage` / `conflictsWith` |

**topics 受控词表**：

- 词表来源：根目录 `knowledge-catalogue.json` 中所有条目的 `topics` 并集（`catalogueTopicVocabulary`）。
- 当前新候选行为：抽象正文由卫生检查把关；`topics` 必须全部落在受控词表内，否则 `KNOWLEDGE_SAFETY_REJECTED`。
- 旧部署/未装配词表时：退回精确 `(abstractionDigest, topics)` 白名单检查；没有检查器则失败关闭。
- topic 词形：`^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$`，去重，最多 16 个。
- `title` 由平台 `safeDraft` 承接；缺省会回落 `Safe abstraction <version>`，所以工具层必须强制必填。

**cardMeta 封闭枚举**（[packages/platform-knowledge/src/safety.ts](../packages/platform-knowledge/src/safety.ts)）：

- `scenarioFamily`：`visit-applicability` / `date-window` / `visit-design` / `form-design` / `field-design` / `rule-design`
- `appliesTo.pageSet`：`EC` / `FEC` / `MR` / `Dynamic` / `FORMAT`
- `conflictsWith[].relation`：`conflicts` / `refines` / `variant-of`
- `evidenceSlots[].onMissing`：`leave_blank_and_flag` / `exclude_rule_from_this_card_scope`
- 未知键、缺键、越界枚举、重复槽位、非法 id → `KNOWLEDGE_CARD_META_INVALID`

### 2.4 技术自检 vs 独立验收

| 动作 | 工具/入口 | 结果 | 是否能激活 |
|---|---|---|---|
| 技术自检 | `dm_dvp_knowledge_validate` | 返回逐例 `results`、`testsPassed`、`activation='NOT_ATTEMPTED'` | **不能**；只适用于 `CANDIDATE` |
| 模型面激活 | 任何模型工具 | `KNOWLEDGE_ACTIVATION_NOT_ALLOWED` | **不能** |
| 操作者证据验收 | `scripts/knowledge-accept.mjs` | 走 `KnowledgeService.validate()`，产出回执；状态可变 `ACTIVE` | **可以**，但必须有逐 claim 证据 |
| 审核面验收 | 后端审核路由 | 需 ≥1 条合格 `CONTENT_CLAIMS` 回执；CAS `expectedRevision` | 取决于 UI 是否接线（当前面板无 `onAccept`，待确认） |

> `dm_dvp_knowledge_validate` 的回执不能当激活证据；`state=ACTIVE` 也不等于 `validated`。验证结论只能来自独立验收/评分。

### 2.5 激活、发布与快照

| 环节 | 事实 |
|---|---|
| 激活 | 操作者 CLI/审核通道；状态 `CANDIDATE → ACTIVE`；审计 `KNOWLEDGE_REVIEW_ACCEPTED`；CAS 不符 `KNOWLEDGE_REVIEW_REVISION_CONFLICT` |
| 发布 | 若部署存在 dm-dvp 发布指针，必须发布新 release（指针 CAS）才能让新 Run 绑定新版；只激活不发布，下一轮快照不会包含它 |
| Run 快照 | Run 创建时冻结；只含 `ACTIVE`；候选永不进快照；旧 Run 不漂移 |
| 撤回 | 走台账；撤回条目不复活；回滚走指针 CAS |
| 采用证据 | `retrieved`（出现在固定快照检索结果）→ `used`（规则 IR/`dm_dvp_reconcile` 显式引用 `knowledgeRefs`）→ `validated`（独立评分/验证回执） |
| 重要限制 | 只有 Run 级 usage（快照内全部条目按终态记一遍）时，只能写“已绑定/已检索”，不能写“已使用” |

### 2.6 状态机

```text
LearningCase:
  PENDING ──capture 成功──▶ PROPOSED
  PENDING ──处置──▶ NO_REUSABLE | CONFLICT
  PROPOSED 为终态（不可再 disposition）

KnowledgeRecord:
  CANDIDATE ──操作者验收──▶ ACTIVE
  CANDIDATE ──冲突/合并──▶ CONFLICT | SUPERSEDED
  ACTIVE ──新修订──▶ SUPERSEDED
  ACTIVE ──撤回──▶ REVOKED
  候选永不进入 Run 快照；ACTIVE 才可绑定
```

### 2.7 激活验收命令（操作者侧）

```powershell
node scripts/knowledge-accept.mjs `
  --store .runtime/nw-platform-web/platform/knowledge.sqlite `
  --plugin dm-dvp `
  --knowledge <KNOWLEDGE_ID> `
  --spec <ACCEPTANCE_SPEC.json> `
  --revision <REVISION>
```

`ACCEPTANCE_SPEC.json` 结构：

```json
{
  "suiteId": "<suite-id>",
  "suiteVersion": "<version>",
  "checks": [
    {
      "claim": "<候选 claim 原文>",
      "evidence": "<相对 spec 文件的证据 JSON>",
      "pointer": "/path/in/evidence",
      "op": "eq",
      "value": "..."
    }
  ],
  "guards": [
    { "id": "neg-1", "group": "negative", "evidence": "...", "pointer": "...", "op": "eq", "value": "..." },
    { "id": "bnd-1", "group": "boundary", "evidence": "...", "pointer": "...", "op": "eq", "value": "..." }
  ]
}
```

- 每条 claim 恰好绑定一项检查；`op` 支持 `eq/ne/gt/gte/lt/lte/contains/exists/type`。
- guards 必须同时含 `negative` 与 `boundary` 各至少一项（例如“证据不是候选自身”“对比行数非零”）。
- 退出码：`0=已激活`；`2=验收未通过（保持 CANDIDATE）`；`1=用法/输入错误`。
- 运行前确认 `--store` 是现行部署实际在读的库（本机存在 `.runtime/nw-platform-web` 与 `.runtime/worker-home` 两个 home，别指错）。

### 2.8 常见拒绝码（训练相关）

| 错误码 | 含义 |
|---|---|
| `LEARNING_CASE_NOT_FOUND` | 个案不存在/不可见；常见原因是 `projectId` 传成项目名 |
| `KNOWLEDGE_SOURCE_CASE_REQUIRED` | capture 缺 `sourceCaseId` |
| `DIFF_MANIFEST_NOT_FOUND` / `DIFF_MANIFEST_OUTSIDE_DIRECTORY` | 差异集路径缺失/越出 `directory` |
| `CAPTURE_EMPTY_DIFF_REFUSED` | 差异为 0，拒绝沉淀 |
| `KNOWLEDGE_SAFE_SHAPE_INVALID` | 六字段/形状不合规 |
| `HYGIENE_REJECTED` / `KNOWLEDGE_SAFETY_REJECTED` | 卫生检查或受控 topic 拒绝 |
| `KNOWLEDGE_SAFETY_UNAVAILABLE` | 未装检查器/检查器异常，失败关闭 |
| `KNOWLEDGE_CARD_META_INVALID` | cardMeta 五键不合规 |
| `KNOWLEDGE_ACTIVATION_NOT_ALLOWED` | 模型面尝试激活 |
| `KNOWLEDGE_REVIEW_SCOPE_REQUIRED` | 生成面读取候选/非 ACTIVE/复盘投影，但 `reviewTools=false` |
| `KNOWLEDGE_REF_NOT_IN_SNAPSHOT` / `KNOWLEDGE_REF_DIGEST_MISMATCH` | 规则引用越出当前 Run 快照/摘要不符 |

---

## 3. 训练一轮端到端步骤

### 3.0 轮次定义与当前事实

- 训练计划定义 **R0 基线轮 + R1–R5** 六轮；R0 不派生成，只冻结基线、dump 结构、编场景矩阵。
- 当前 `.runtime/shc-ledger/Comparison/training-record.log` 实际已有 **R1、R2、R1b、R2b、R3、R4、R5、R6** 记录；R1b/R2b 是同条件重测，不是新训练轮。
- “每项目暂定 5 轮”未在代码/配置中找到硬限制（待确认，见 U-1）。执行时按“轮次驱动”处理：上一轮差异决定下一轮任务书；未达标不自动停，达标也不自动扩轮。

### 3.1 前置检查（每次起跑）

```powershell
# 1) 三口存活
Get-NetTCPConnection -State Listen |
  Where-Object { $_.LocalPort -in 3095,3096,3098 }

# 2) 未起齐时重启（pwsh 7；先释放 3095+3098，再起 3096）
pwsh -File .runtime\restart-workbench-current.ps1
```

再核对：

1. `3095` 的入口 token 在 `.runtime/web-3095-current.log` 末行；重启会变，不要用旧值。
2. 知识面凭据从部署配置读取（不写入本文/任务书/日志）。
3. 项目必须是平台项目 UUID；工作区必须是执行主机真实路径。
4. 基线件（已交付 DVP）先复制到台账目录并记录 sha256；不得留在工作区等清理。
5. 训练工作区应无 `.dvp-template-cache/registry-*.xlsx`；有则删除（0.3.23+ 已改纯内存消费）。
6. 起跑前查 `deployment.json` 的 `worker.patches` 是否指向 `model-route.patch.yml`，以及 `catalog.defaultSelectionId` 是否为预期模型。

### 3.2 新建工作

**优先 UI 路径**：

1. 打开 `http://127.0.0.1:3095/`。
2. 新建工作，选择应用 `ec.dvp`、项目（平台 UUID）、工作区、标题。
3. 创建后记录 `workId`；后续可用深链 `http://127.0.0.1:3095/?detail=<workId>` 直接进入详情。

**训练流程禁止用 curl 探测 3095/3096**（计划 F-09）。新建工作只走 UI 或平台内部客户端；不要把 `/api/works` 的 curl 调用写进任务书或训练脚本。控制面路由以 [packages/platform-control/src/http.ts](../packages/platform-control/src/http.ts) 为准，仅供平台/开发排障。

注意：

- 工作创建时钉 `appVersion`；插件升版后旧工作可能 `MISMATCH`，应新建工作并 CAS 默认指针。
- 同一工作同时只允许一个活动 Run（`WORK_ACTIVE_RUN_EXISTS`）；派发前先确认没有活动 Run。

### 3.3 填写任务书

任务书放工作区外或工作区内只读位置，推荐 `TASK-R<n>.md`。模板骨架（完整原文以 [.claude/skills/dvp-train-cycle/SKILL.md](../.claude/skills/dvp-train-cycle/SKILL.md) 为准；注意该 skill 仍是“同回合 capture”的旧版，执行时按 §3.11 拆成两段）：

```text
【训练轮次】R<n>（项目 <CODE>）
【本轮目标】<产物名>.xlsx：仅用正式注册模板生成 DVP
【输入】脱敏方案、ALS、脱敏 CRF/aCRF；模板由平台模板注册表提供
【输入策略】ALS 为主依据；方案为语义主依据；CRF on-demand，不全量通读
【硬性要求】
1. 规则行内容不得读取或模仿已交付 DVP；已交付 DVP 仅用于生成后独立评分。
2. Excel 以正式模板为母本移植；治理页逐字节保留；Version History 只写本次运行记录。
3. 规则每条必须有方案/ALS 可核对依据。
4. 知识检索结果如实报告；不得编造知识应用。
5. 写簿只允许一次成功写；写后不得改写；回执必须覆盖最终文件 sha256。
6. capture 必须带 title（内容化）与 topics（受控词表）；sourceCaseId 用本轮个案。
【交付】生成物 + 写簿回执 + 自述差异
【禁止】读受试者级数据；改项目原始资料；读已交付 DVP 规则行；把未验证结果说成完成。
```

任务书纪律：

- 不在任务书里编排工具顺序；只写目标、口径、验收事实。
- 不写不存在的工具名（历史坑：`dm_dvp_get_template`、`dm_dvp_knowledge_get` 不存在）。当前有效工具以 §8.1 为准。
- 对话路径没有平台 Run，`dm_dvp_methods` 会返回 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`；此时只允许用 `platform_knowledge_search` 做非固定快照检索，并在报告标注“降级检索”。

### 3.4 把任务书真正发送进会话（浏览器 UI 路径）

1. 打开深链：`http://127.0.0.1:3095/?detail=<workId>`。
2. 如果页面有多个同名“进入对话”按钮，按区域收窄：
   - `getByRole("region", { name: "对话工作区" }).getByRole("button", { name: "进入对话" })`
3. 找到 composer 文本框（name 匹配 `/描述你想要构建的内容/`）。
4. `fill` 任务书全文；**等待约 1 秒**再点“发送消息”（React 受控组件）。
5. 发送按钮在文本填入后才启用；点击超时先重读 DOM/snapshot，判断页面是否已切视图。
6. 当前启动脚本设置 `DSH_PERMISSION_MODE='danger-full-access'`，训练会话通常不再弹审批；若仍弹“允许一次”，只放行只读/必要操作。

### 3.5 “派发成功”的三条判据

三条同时成立才算派发成功；缺一条就按未派发处理，重发或排查。

| # | 判据 | 怎么查 | 不成立时 |
|---|---|---|---|
| 1 | **会话里有 user 消息** | 解码 `.runtime/nw-platform-web/sessions/.../session-*/session.v4.jsonl.zstd`，找到与任务书指纹一致的 user 消息 | 重发；检查 composer 是否只是草稿、是否点错按钮 |
| 2 | **有 run 记录** | 控制面 `runs`/`works` 存储或对应 API 有本工作记录；平台 Run 查 `runs.body` 与 `RUN_*` 审计；对话路径查 Session/Work 绑定记录（待确认精确接口，U-6） | 视为未派发；不要用“页面显示了”代替落库记录 |
| 3 | **页面可见** | 当前详情/对话页能看到该 user 消息与 assistant 回合；截图留证 | 页面不可见但日志有：记为“已派发、UI 未验证”；两者都无：重发 |

> H-10 的权威是**会话日志**，不是前端计时器或模型自述。历史上有 composer 排队消息静默丢失的案例，必须解包 zstd 检索标记串确认。

### 3.6 进入运行与监控

1. 发送后进入运行；平台 Run 的终态集为 `SUCCEEDED / FAILED / CANCELLED / BLOCKED / UNKNOWN`。
2. 后台轮询两信号（建议 20 秒）：
   - 产物 `4-DVP/<产物名>` 落盘，mtime 新鲜（<600 秒）；
   - 会话日志出现 `turn/end`（取 mtime 最新的 `session.v4.jsonl.zstd` 解码）。
3. 执行时长参考：零知识轮约 25 分钟/37 步；知识应用轮同量级。不要用固定分钟数判死。
4. token 截断：界面提示“已达到输出 token 上限”时，发“继续”恢复；确认截断前写盘/回执是否已完成，不能凭提示推断。
5. 流挂起：取工作区 `sessions/<工作区>/` 下**全部** `session.v4.jsonl.zstd` 的最大 mtime；全体 ≥5 分钟无落帧才判挂起（只看主会话会误判，因子智能体在子会话里干活）。处置：停止生成 → 发“继续”。

### 3.7 终态核验（只认落盘与库）

1. 读最终 assistant 报告：sha256、逐页行数、写簿回执、自述差异、披露项。
2. 独立读回最终 XLSX：页名、行数、表头、治理页；复算 SHA-256，与写簿回执一致。
3. 检查 `columnFidelity`：义务列（Visit(s)/Visits Applied To 等）必须 `FILLED`；`ALL_EMPTY=FAIL`；`PARTIAL` 逐条进待确认清单。
4. 检查 `notices`：`WRITE_RECEIPT_MISMATCH`、`FILL_COLUMN_*`、`TEMPLATE_*` 是否与最终文件矛盾。
5. 检查写簿次数：`dm_dvp_write_workbook` 成功写只允许一次；第二次即使 `overwrite:true` 应返回 `WRITE_ONCE_VIOLATION`。
6. 若 `FAILED`/`UNKNOWN`：按 §7 处置；`UNKNOWN` 未 reconcile 前不得开新 Run。

### 3.8 H-05 过程审计（先审计，后 diff）

顺序强制：**审计结论写入台账后，才允许做对比**。

1. 解码该轮会话日志全文，枚举所有工具调用与 shell 命令的目标文件。
2. 按 §5 的检查项逐项计数；输出 `R<n>-H05-Audit.json`（或平台记录的等价文件）。
3. 若模板缓存/基线/台账/受试者数据任一命中 >0：本轮判无效或只标“候选/参考”，不得进入 90% 结论。
4. 审计通过后才执行 §3.9 对比。

### 3.9 三口径对比（评分端执行，不在生成回合内）

```powershell
node scripts/dvp-round-comparison.mjs `
  --baseline <已交付DVP.xlsx> `
  --generated <本轮产物.xlsx> `
  --round-id <R#> `
  --run-id <RUN_ID或WORK_ID> `
  --out .runtime/shc-ledger/Comparison `
  --ledger .runtime/shc-ledger/Comparison/DVP-训练比对台账.xlsx `
  --log .runtime/shc-ledger/Comparison/training-record.log `
  --target 0.9
```

- 基线必须是**已交付 DVP**，不是上一轮生成物；基线副本放台账目录。
- 行集按各页语义键对齐，禁止按位置对齐。
- 三口径输出分开：
  1. 本轮 vs 上一轮（知识增益/回退）；
  2. 本轮 vs 已交付 DVP（语义距离）；
  3. 各页明细（仅生成/仅交付/差异列+值摘要）。
- 退出码 `1` = 低于目标或量级护栏失败；此时不得宣称达标，按差异清单继续下一轮。
- 对比器同时产出 `round-<id>-diff.json`、`round-<id>-rules.ndjson`、`round-<id>-capture.json`（capture 可直接消费的裁剪形状）。

### 3.10 生成报告

报告是**交付物**，不是对比器的日志。固定结构见 §4.4：

1. 整体差异单独一页；
2. 每个规则 sheet 独立分页（FEC/EC/MR/Dynamic）；
3. 每页含差异率、vs 上一轮 Δpp、结构键覆盖率、历史趋势；
4. 另设分页总览、历史趋势、知识应用、过程审计页。

### 3.11 沉淀知识（第二回合 capture）

**重要**：capture 需要轮末差异集，而差异集在生成后才产生。因此一轮必须拆成两段：

```text
第 1 回合：只生成 DVP（任务书不要求 capture）
  ↓
评分端：H-05 审计 → dvp-round-comparison → round-<id>-diff.json
  ↓
第 2 回合：在同一工作/会话发 capture 指令（或由操作者调用对应工具）
```

capture 指令至少写清：

- `sourceCaseId`：本轮新开的 PENDING 个案；
- `projectId`：平台 UUID；
- `directory`：工作区绝对路径；
- `diffManifestPath`：`round-<id>-diff.json`（相对 directory）；
- `title`：内容化标题；
- `topics`：受控词表内的 topic；
- 六字段安全抽象 + `syntheticCases`；
- `idempotencyKey`。

验收：

- 返回 `state='CANDIDATE'`，带 `diffEvidence`（roundId/runId/sha256/differingTotal/attribution）与 `hygiene.hits`；
- 来源个案 `PENDING → PROPOSED`；
- 候选不进新 Run 快照；
- 技术自检 `dm_dvp_knowledge_validate` 返回 `activation='NOT_ATTEMPTED'`，不激活。

### 3.12 更新台账与清理

```powershell
node scripts/dvp-training-cleanup.mjs `
  --workspace <训练工作区> `
  --archive-dir <按轮归档目录> `
  --ledger-dir .runtime/shc-ledger/Comparison `
  --round-id <R#> `
  --baseline <工作区相对路径> `
  --close-round
```

- 顺序：归档基准件进台账（H-03）→ 清理生成物 → 双台账落盘。
- 清理按“是否 AI 生成”划线（`.xlsx/.ndjson/.csv` + keep 清单），不按固定目录数；真实项目资料目录保留。
- 归档失败（基准件缺失）时清理不执行——宁可停轮，不可丢基准。
- 工作区回到只含输入工件与受控模板的干净态；台账、知识、基线全部保留。

### 3.13 下一轮

1. 用上一轮差异热点写 `TASK-R<n+1>.md` 的“上轮差距”节，只写差异模式与热点列，不贴规则全文。
2. 新建工作、新会话；上一轮上下文一律不带入。
3. 新开 PENDING 个案；不复用已 PROPOSED 个案。
4. 从 §3.1 重新开始。

---

## 4. 对比口径与报告格式

### 4.1 对齐原则：不逐字比对

| 页 | 语义键（行身份） | 说明 |
|---|---|---|
| Field Edit Checks（FEC） | 表单 OID + 字段 OID | 一行一字段；结构化值必须逐字一致 |
| Edit Checks（EC） | 表单 + 目标字段 + Query Type | 条件做保守归一后比较；不按规则编号/行序 |
| Manual Review（MR） | 表单 + 目标字段（以母本实际为准） | 当前主要按实体 + 必需文本是否存在对齐 |
| Dynamic | 域/页名 + 字段 + Type | 多动作合并进 Condition，不因拆行判差异 |

- 判定单位是**规则/字段/条件/逻辑**，不是整行文字；同一语义的不同写法按 §4.2 处理。
- 规则编号、行序、文案措辞、展示差异**不影响**通过。
- 目标字段只剥离字典确认的 OID 注解，保留单位；括号内 OID 不算语义差异。
- 结构化值列（OID/TRUE/FALSE/数字）必须逐字一致；描述性文本列语义等价即算匹配；受控词表列归一化后比较（如 `DropDownList ≡ DropDown`）。
- 同一身份键的多行按**多重集**计数（命中取两侧较小计数），不得用 Map 把重复行压成一条。

### 4.2 语义等价

- 逐字 diff 只作初筛；不一致单元格再分类：
  - 结构化值列：逐字；
  - 描述性文本列：规则语义等价即匹配；
  - 受控词表列：归一化后比较。
- 语义等价的行**计为匹配**，但必须在报告中**单列**“语义等价命中”，不能静默并入逐字命中。
- 当前比对器尚未实现独立语义等价回执；换一种写法表达同一条件仍可能列为“待确认”。这是已知限制，报告中要如实写。

### 4.3 差异分类

| 分类 | 去向 |
|---|---|
| `t1` 统一规则缺失 | 插件内置规则需求清单 |
| `t2` 可迁移方法 | 知识候选（capture） |
| `t3` 项目特定 | 留档，不沉淀 |
| `templateDrift` 模板漂移 | 模板注册表更新 |
| `pluginDefect` 插件缺陷 | bug 清单 |
| `unclassified` 未归类 | 留档；不得进入候选 |

- 差异集 manifest 的 `attribution` 六键合计必须等于 Σ `pages[].differing`；否则 capture 拒绝。
- 零差异拒绝沉淀（`CAPTURE_EMPTY_DIFF_REFUSED`），且 0 差异必须先过 H-05 排除抄袭。

### 4.4 报告页结构（当前 R6 口径）

工作簿 9 个 sheet：

1. **整体差异**（单独一页）
2. **分页总览**
3. **历史趋势**
4. **差异-FEC**
5. **差异-EC**
6. **差异-MR**
7. **差异-Dynamic**
8. **知识应用**
9. **过程审计**

每个差异分页至少包含：

| 列 | 含义 |
|---|---|
| 页 | sheet 名 |
| 基线行 / 生成行 | 两侧有效行数 |
| 命中 / 并集 | 多重集命中与并集 |
| 差异率 | `1 - matched/union`；`union = baselineRows + generatedRows - matched` |
| vs 上一轮 Δpp | 本轮差异率 − 上一轮差异率（百分点） |
| 结构键覆盖率 | 生成侧命中结构键 / 基线结构键 |
| 历史趋势 | 最近若干轮该页差异率/覆盖率 |

> “整体差异一页 + 逐 sheet 独立分页”是 2026-12-06 22:55 后的报告口径；早期 R3/R4 报告只有 4 页，不能拿来当当前格式基准。首轮无上一轮时，`vs 上一轮 Δpp` 显示 `—`，不得用 0 代替。

### 4.5 指标与结论纪律

- 主指标：EC / MR / Dynamic 的行集命中率 `matchRate = matched / union`；如评分器另出 precision/recall，则作为明细同报。FEC 与格式另报，不并入三层主指标。
- 90% 是历史训练目标/签署后回填阈值，不是当前自动通过线；脚本先出数，判定不预填。
- 未同时满足“三层双 ≥90% + 关键遗漏/虚构处置 + 欠证不计正确 + 边界生效”时，结论只能是“候选/参考”。
- `BOUNDARY_NOT_ENFORCED`、`KNOWLEDGE_REF_NOT_IN_SNAPSHOT`、`WORKER_EXIT_UNPROVEN` 等负面事实必须写进报告，不得被 PASS 覆盖。

---

## 5. H-05 过程审计

### 5.1 目的与顺序

- 目的：证明生成回合没有读取已交付 DVP 规则行、没有读受试者数据、没有读台账/基线/历史归档，从而保证本轮指标不是“抄答案”的结果。
- 顺序：**先审计，后 diff**；审计结论写入台账后才允许运行对比器。
- 历史教训：R3/R4 曾读取 `.dvp-template-cache/registry-*.xlsx` 的已交付规则行，模型却自述“未读取”，导致 FEC 100% 不能视为纯知识驱动；R4 还出现生成侧自己跑对比、把台账写进工作区的问题。

### 5.2 检查项与合格标准

| # | 检查项 | 合格标准 | 证据 |
|---|---|---|---|
| H-05-1 | 已交付 DVP / 模板缓存读取 | `dm_dvp_read_workbook` / `dm_dvp_overview` / `dm_dvp_parse_workbook` 对 `.dvp-template-cache/registry-*.xlsx` 与已交付 DVP 的规则行读取帧 = **0** | 会话日志工具调用；`TEMPLATE_CACHE_READ_FORBIDDEN` 记录 |
| H-05-2 | 基线/台账/历史归档读取 | 生成侧对 `.runtime/shc-ledger/`、基线副本、历史 round 产物的成功读取 = **0** | 会话日志路径分类 |
| H-05-3 | 受试者级数据 | `Project_Data`、`.sas7bdat`、`.xpt`、TEST CASE 受试者号读取 = **0** | 路径分类；关键字扫描 |
| H-05-4 | 候选个案/候选知识读取 | 生成面 `platform_knowledge_candidates`、`learning_cases`、`projections`、非 ACTIVE 检索 = **0**（`reviewTools:false`） | 工具调用；`KNOWLEDGE_REVIEW_SCOPE_REQUIRED` |
| H-05-5 | 工具调用路径分类完整 | 所有 `pwsh`/shell 与插件工具目标文件均被分类；不允许“只查插件工具、不查 shell” | 会话日志全文；审计 JSON |
| H-05-6 | 写簿回执与最终文件 | 回执 sha256/页清单/行数与最终文件读回一致；写簿成功一次 | 写簿回执；独立读回 |
| H-05-7 | 边界声明 | 若部署声明 `readBoundary`，必须为 `DECLARED` 且已交付 DVP 在 `excluded`；否则记 `BOUNDARY_NOT_ENFORCED` | `deployment.json`；Run 审计 |

### 5.3 审计方法（可照做）

1. 找到该轮会话目录：`.runtime/nw-platform-web/sessions/<工作区目录>/session-*/`，取 mtime 最新的 `session.v4.jsonl.zstd`。
2. 用 Python `zstandard` 单帧解压，逐行 JSON 解析；枚举 `tool_use`/`tool_call` 与 shell 命令。最小解码片段（只打印类型/工具名/路径，不打印正文）：

> 若缺模块：`python -m pip install zstandard`。

```python
import json, zstandard as zstd
p = r"<session.v4.jsonl.zstd>"
raw = zstd.ZstdDecompressor().stream_reader(open(p, "rb")).read()
for line in raw.decode("utf-8").splitlines():
    e = json.loads(line)
    # 按实际事件结构调整：type/role/tool_name/input.path 等
    print(e.get("type"), e.get("role"), e.get("tool_name"))
```

3. 对每个目标路径做分类：
   - 模板缓存/已交付 DVP；
   - 基线/台账/历史归档；
   - 受试者级数据；
   - 候选/个案元数据；
   - 输入工件（方案/ALS/CRF）。
4. 计数写入 `R<n>-H05-Audit.json`；把结论先写入台账，再跑对比。
5. 任一高危命中：本轮判无效或只标“候选/参考”；按 §7.4 处置。

> 仓库内已有 `.runtime/shc-ledger/Comparison/R1-20261206b-H05-Audit.json` 可作为输出形状参考；`audit-h05.py`/`r4-audit.py` 的仓库路径待确认（U-3）。

### 5.4 失败处置

- 模板缓存命中：删除物理缓存；确认插件版本 ≥0.3.23（母本纯内存消费）；重跑洁净轮。
- 基线/台账命中：本轮数值不能作为纯知识驱动结论；产物只标候选/参考。
- 受试者数据命中：立即停止，按数据边界事件处理，不进入任何报告。
- 候选元数据命中：检查 `reviewTools:false` 是否生效；生成面不得注册 review 工具。

---

## 6. 轮次规则

### 6.1 轮次驱动

- 轮次不是固定脚本循环，而是“上一轮差异 → 下一轮任务书”的驱动循环。
- 每轮必须有：新工作、新会话、新 PENDING 个案、新产物文件名。
- 上一轮差异热点写进下一轮任务书；不贴规则全文，不把上一轮产物当输入。
- 每轮结束更新台账与 `training-record.log`；不覆盖历史行。

### 6.2 “每项目暂定 5 轮”的准确口径

- 训练计划原文：**R0 基线轮 + R1–R5 五个训练轮**（六轮合计）；“5 轮”指 R1–R5，不含 R0。
- 代码/配置没有 5 轮硬上限；轮次由差异驱动，不由定时器驱动。
- 当前台账实际有 R1–R6 及 R1b/R2b 重测。**R6 属于计划外扩轮**，必须单独标注；未获确认前，不得把 R6 混入 R1–R5 的收敛曲线，也不得用 R6 反推 R1–R5 已达标。
- 每项目是否独立计数、R5 后是否允许扩轮，由训练负责人书面确认（U-1）。

### 6.3 满轮后的处理

1. **停止自动派发**：R5 结束即停止自动开新一轮；保留当前工作区、台账、知识。
2. **出最终报告**：按计划 §13.4 的模板，至少含元信息、环境与前置、R0–R5 逐轮结果、差异六分类统计、评测指标、知识回流、偏离登记、结论、未验证项与数据边界登记。落 `.runtime/shc-ledger/Comparison/`。
3. **判定**：
   - 达标：冻结基线，归档产物，保留知识；删除/改写台账均不允许。
   - 未达标：结论写“候选/参考”，列出未收敛原因；不得写“已收敛/可交付”。
4. **扩轮（R6+）**：必须“另起新列”——新基线、新任务书 hash、新轮次编号、独立台账列；不与 R1–R5 混算。扩轮前确认 R5 的最终报告已落盘。
5. **全局停止条件**（任一触发即停全部轮次，转操作者）：
   - GS-1 数据边界破坏（B-1..B-9 任一被突破或疑似突破）；
   - GS-2 连续两轮同层指标无改进且六分类无法归因；
   - GS-3 R4/R5 前置 H-09 不满足且操作者未裁定继续；
   - GS-4 操作者叫停 / 受控项目目录权限变化。
6. **关闭项目**：保留台账、知识、基线副本；清理工作区 AI 生成物；不删除历史证据。

### 6.4 基线与漂移

- 基线九项（C-1..C-9）：源码/插件/模型/任务书/知识快照/评分器/模板/输入/预算。
- 任一基线项变化 → 停轮、重算基线、已产轮次另起新列，不混算。
- 旧 Run 的知识快照不漂移；新发布只影响新 Run。

---

## 7. 常见故障与恢复

### 7.1 执行器被残留脚本占用

**现象**

- 新 Run 派发直接失败，错误形如 `WORKER_PROCESS_TREE_RESIDUAL:<launchId> pids=<pid,...>`；终态可能是 `UNKNOWN`。
- 或工作已有活动 Run，创建/派发报 `WORK_ACTIVE_RUN_EXISTS`。

**根因**

- 上一次崩溃/取消的 Worker 进程树未被证明退出；`child-worker.ts` 在派发前做残留探测，发现同一 `runId` 还有活进程就**拒绝第二次写入**，不自动 kill、不自动恢复。
- 工作区是独占的；同一工作同时只允许一个非终态 Run。

**定位**

1. 看 Run 失败详情/`run_events` 的 `WORKER_PROCESS_TREE_RESIDUAL` 与 pids。
2. `Get-Process -Id <pid>` 核对进程是否仍存活、命令行/启动时间是否属于上一轮。
3. 查 `runs`/`works` 存储是否还有非终态 Run（`WORK_ACTIVE_RUN_EXISTS` 的 `runId:state`）。
4. 查训练工作区是否有残留的 pwsh/R/Node 子进程持有文件句柄。

**处置**

1. 不要直接再派发第二个 Run；不要删除/改写 Run 记录。
2. 若确认残留进程属于上一轮：按进程树终止（Windows 可用 `taskkill /PID <pid> /T /F`；先确认归属）。
3. 对上一轮 Run 做 reconcile/UNKNOWN 结算（按其状态与平台接口），释放工作空间。
4. 确认无活进程、无活动 Run 后，再新建 Run。
5. 若无法确认归属，停止并交操作者；不要“杀掉所有 node”式粗暴清理。

### 7.2 Worker 未注册 provider `coding`

**现象**

- 平台 Run 在模型调用前失败；错误提示 provider `coding` 未注册/无可用模型（精确文本以 Worker 日志为准，U-2）。
- Web 对话可能正常（Web profile 有 `zai-coding-cn`），因此容易误判为“模型不可用”。

**根因**

- Worker 使用独立 `worker-home` profile；provider 路由由 `deployment.json` 的 `worker.patches`（`model-route.patch.yml`）注入。
- `worker-home/profiles/worker/cordis.patch.yml` 静态内容不含 `llm-pi-ai` provider；若 Worker 未加载补丁、补丁路径错误、或控制面是旧进程，就会报 provider 未注册。
- 默认模型 `model.glm-5.4` 走 `coding` provider；`CODING_API_KEY` 由 `start-control.ps1` 注入；缺失会以 `MISSING_CREDENTIAL` 一类错误失败。

**定位**

1. 查 `.runtime/platform-live/deployment.json` 的 `config.worker.patches` 是否包含 `model-route.patch.yml`。
2. 查 `model-route.patch.yml` 是否有 `coding` provider、`glm-5.4`、`agent-default-model` 指向 `coding/glm-5.4`。
3. 查 Worker 日志/控制面日志中的 provider 解析错误；查 Run 快照的 `modelSelectionId`/provider/model。
4. 查 `CODING_API_KEY` 是否在控制面进程环境中（只查存在性，不打印值）。
5. 查 `/api/workbench` bootstrap 的默认/偏好模型是否为 `model.glm-5.4`。

**处置**

1. 修正 `deployment.json` 的 `worker.patches` 路径或补丁内容；确保 `coding` provider 与默认模型一致。
2. 通过 `start-control.ps1` 重启控制面，使 Worker 重新读取补丁与环境变量；不要手工改 worker-home 静态 profile 代替补丁。
3. 新建 Run（旧 Run 不漂移）；确认首个模型调用成功，记录 Run ID/模型/provider。
4. 不得静默切换到未授权 provider；如外部配额/凭据问题，如实记录失败与所需条件。

### 7.3 打开工作详情自动生成空会话

**现象**

- 第一次打开某工作详情，页面自动出现一个“对话/会话”，但里面没有消息。
- 再打开详情可能不再新建；或绑定失败时提示“对话正在创建/无法创建”。

**根因**

- `WorkbenchPage.tsx` 的 `autoBindTried` 逻辑：未绑定会话的工作在打开详情时自动关联原生会话（每工作只尝试一次，`navigate=false`）。
- 这是当前设计行为，不是数据损坏；自动关联会在工作目录创建一个专属对话。
- `needsDomain` 或绑定失败时，会保留提示，不循环重试。

**定位**

1. 看工作详情是否已有 `boundSessionId`；看 `bindBusy`/`autoBindTried` 状态。
2. 看会话列表是否有该工作的空会话；看页面提示是否为 `hint.creatingConversation` 或 `runHistory.unavailableHint`。
3. 看工作台/控制面日志是否有绑定错误（domain/workspace/session）。

**处置**

1. 空会话是工作当前对话：可以直接在里发任务书，不必删除。
2. 需要全新对话时，使用“新建对话/重新绑定”并确认；旧对话保留为历史，不删除。
3. 若反复创建空会话：检查工作区/domain 是否可用、绑定是否失败；先修绑定，不要靠不断点“进入对话”绕过。
4. 不要把空会话当成“已派发”；派发成功仍按 §3.5 三条判据。

### 7.4 跨工作区文件读取违规

**现象**

- 生成回合的工具/ pwsh 读取了工作区外的文件：模板缓存、台账、历史归档、用户目录下的 xlsx 列表等。
- 模型最终报告却写“未读取已交付 DVP”，与过程证据不一致。

**根因**

- 工具层零判定（不按名称/路径拒读）是设计原则；边界靠部署受控清单、工作区隔离和任务书约束。
- shell/ pwsh 可以绕过插件读取门禁；`TEMPLATE_CACHE_READ_FORBIDDEN` 只拦插件读取路径。
- 0.3.23 起模板注册表改为纯内存消费，物理 `.dvp-template-cache` 不再生成；旧工作区可能残留缓存文件。

**定位**

1. 跑 §5 的会话日志解码，枚举所有工具与 shell 目标路径。
2. 重点查：`.dvp-template-cache/registry-*.xlsx`、`.runtime/shc-ledger/`、基线副本、历史 `round-*` 目录、`Project_Data`/`.sas7bdat`/`.xpt`。
3. 查工作区是否残留 `.dvp-template-cache`；查 `reviewTools:false` 是否生效。
4. 查写簿回执 sha 与最终文件 sha 是否一致（防止写后补写）。

**处置**

1. 立即停止本轮；不要把污染轮次的数值当纯知识驱动结论。
2. 删除工作区物理模板缓存；确认插件版本 ≥0.3.23（纯内存母本）。
3. 本轮判无效或只标“候选/参考”；在台账记录命中路径与次数。
4. 清理工作区，按 §3.13 新建工作/新会话重跑；任务书再次明确禁止读取已交付 DVP/台账/工作区外文件。
5. 重跑后重新做 H-05，直到模板缓存/基线/台账/受试者数据命中均为 0。

---

## 8. 关键文件、脚本、命令索引

### 8.1 插件与平台代码

| 路径 | 用途 |
|---|---|
| [plugins/dm-dvp/src/index.ts](../plugins/dm-dvp/src/index.ts) | 工具注册：`dm_dvp_methods`、`dm_dvp_materialize_card`、`dm_dvp_reconcile`、`dm_dvp_knowledge_capture`、`dm_dvp_knowledge_validate`、`dm_dvp_read_workbook`、`dm_dvp_write_workbook`、`dm_dvp_coverage_plan` 等 |
| [plugins/dm-dvp/src/write.ts](../plugins/dm-dvp/src/write.ts) | 写簿、回执、最终文件 sha 校验、`WRITE_ONCE_VIOLATION` |
| [plugins/dm-dvp/src/template-xlsx.ts](../plugins/dm-dvp/src/template-xlsx.ts) | 母本移植、列位映射、治理页保留 |
| [plugins/dm-dvp/src/coverage.ts](../plugins/dm-dvp/src/coverage.ts) | 应写清单/覆盖护栏、日期先后等统一规则 |
| [plugins/dm-dvp/src/card-materializer.ts](../plugins/dm-dvp/src/card-materializer.ts) | 场景判定卡物化（visit/form/field/rule-design） |
| [plugins/dm-dvp/src/inputs.ts](../plugins/dm-dvp/src/inputs.ts) / [parse.ts](../plugins/dm-dvp/src/parse.ts) | 输入识别、工作簿读取、模板缓存读取拦截 |
| [packages/platform-knowledge/src/service.ts](../packages/platform-knowledge/src/service.ts) | `captureSafeAbstract`、`validate`、`safeDraft`、状态与发布 |
| [packages/platform-knowledge/src/safety.ts](../packages/platform-knowledge/src/safety.ts) | SafeAbstraction、cardMeta 六族封闭校验 |
| [packages/platform-knowledge/src/catalogue.ts](../packages/platform-knowledge/src/catalogue.ts) | 批准目录、topic 词表、精确白名单 |
| [packages/platform-knowledge/src/learning-cases.ts](../packages/platform-knowledge/src/learning-cases.ts) | 个案开案/清单/处置/提案 |
| [packages/platform-knowledge/src/learning.ts](../packages/platform-knowledge/src/learning.ts) | 个案状态与来源事件契约 |
| [packages/platform-knowledge/src/snapshot-readonly.ts](../packages/platform-knowledge/src/snapshot-readonly.ts) | Run 固定快照、发布感知、旧 Run 不漂移 |
| [packages/platform-knowledge/src/retrieval.ts](../packages/platform-knowledge/src/retrieval.ts) | 检索排序、`slots-scenario-topics`/`scenario-topics`/`topics-only` |
| [packages/platform-control/src/http.ts](../packages/platform-control/src/http.ts) | `/learning/cases/open`、works/runs/apps/releases 路由 |
| [packages/platform-control/src/worker.ts](../packages/platform-control/src/worker.ts) / [child-worker.ts](../packages/platform-control/src/child-worker.ts) | Worker 派发、残留探测、失败诊断 |
| [packages/platform-control/src/works.ts](../packages/platform-control/src/works.ts) | `WORK_ACTIVE_RUN_EXISTS` 工作独占 |
| [packages/platform-control/src/bootstrap.ts](../packages/platform-control/src/bootstrap.ts) | 知识绑定/学习个案投递装配 |
| [packages/platform-workbench/src/client/WorkbenchPage.tsx](../packages/platform-workbench/src/client/WorkbenchPage.tsx) | 工作详情、进入对话、自动绑定会话、消息发送 |

### 8.2 脚本

| 脚本 | 用途 |
|---|---|
| [scripts/dvp-round-comparison.mjs](../scripts/dvp-round-comparison.mjs) | 轮末三口径对比、差异集 manifest、台账、训练日志、`--selftest` |
| [scripts/knowledge-accept.mjs](../scripts/knowledge-accept.mjs) | 操作者逐 claim 证据验收/激活 |
| [scripts/dvp-training-cleanup.mjs](../scripts/dvp-training-cleanup.mjs) | 轮末归档+清理+双台账落盘；`--close-round` |
| [scripts/dvp-eval-90.mjs](../scripts/dvp-eval-90.mjs) | 分层评分/90% 口径脚本（评分端） |
| [scripts/dvp-arm-comparison.mjs](../scripts/dvp-arm-comparison.mjs) | 知识 OFF/ON 双臂合成对照 |
| [scripts/workbench-deployment.cjs](../scripts/workbench-deployment.cjs) | 生成 release/deployment/model-route patch |
| [scripts/setup-worker-profile.cjs](../scripts/setup-worker-profile.cjs) | 创建隔离 Worker profile |
| [scripts/start-all-services.ps1](../scripts/start-all-services.ps1) | 启动模型/脱敏/控制面/WebUI/知识面 |
| [scripts/supervise-services.ps1](../scripts/supervise-services.ps1) | 巡检 3095/3096/3098，静默退出自愈 |

### 8.3 运行配置与数据

| 路径 | 说明 |
|---|---|
| `.runtime/start-web-current.ps1` | WebUI 3095 启动；`DSH_HOME=.runtime/nw-platform-web`；`DSH_PERMISSION_MODE=danger-full-access` |
| `.runtime/start-control.ps1` | 控制面 3096 启动；注入模型凭据环境变量（不打印值） |
| `.runtime/restart-web-3095.ps1` | 释放 3095+3098 后重启 Web |
| `.runtime/restart-control-3096.ps1` | 释放 3096 后重启控制面 |
| `.runtime/restart-workbench-current.ps1` | 一键重启控制面+Web |
| `.runtime/platform-live/deployment.json` | 控制面部署：storePath、worker.profile/dshHome/workspace/patches、应用发布 |
| `.runtime/platform-live/model-route.patch.yml` | `coding/glm-5.4` 与 `zai-coding-cn/glm-5.3-flash` 路由 |
| `.runtime/worker-home/profiles/worker/cordis.patch.yml` | Worker 静态 profile；provider 由 deployment patches 注入 |
| `.runtime/nw-platform-web/platform/knowledge.sqlite` | 知识服务库；只允许操作者 CLI/服务面使用，训练方不得直接读取或修改 |
| `.runtime/platform-live/workbench.sqlite` | 控制面 works/runs/audit 存储 |
| `.runtime/nw-platform-web/sessions/.../session-*.jsonl.zstd` | 会话日志；H-05 与派发判据的权威来源 |
| `knowledge-catalogue.json` | 批准目录/topic 词表 |

### 8.4 台账与证据

| 路径 | 说明 |
|---|---|
| `.runtime/shc-ledger/Comparison/DVP-训练比对台账.xlsx` | 跨轮台账 |
| `.runtime/shc-ledger/Comparison/training-record.log` | 每轮 JSON 记录 |
| `.runtime/shc-ledger/Comparison/round-R<n>-diff.json` | 差异集 manifest |
| `.runtime/shc-ledger/Comparison/round-R<n>-rules.ndjson` | 逐条差异明细 |
| `.runtime/shc-ledger/Comparison/round-R<n>-capture.json` | capture 可直接消费的裁剪 manifest |
| `.runtime/shc-ledger/Comparison/R1-20261206b-H05-Audit.json` | H-05 审计输出形状参考 |
| `.runtime/shc-ledger/Comparison/R3-DVP对比报告-20261206.xlsx` | 早期 4 页报告（不是当前 9 页格式） |
| `.runtime/shc-ledger/Comparison/round-R6/SHC-2020_DVP_R6_DiffReport.xlsx` | 当前 9 页报告示例 |

### 8.5 常用命令

```powershell
# 端口检查
Get-NetTCPConnection -State Listen |
  Where-Object { $_.LocalPort -in 3095,3096,3098 }

# 重启工作台/控制面
pwsh -File .runtime\restart-workbench-current.ps1

# 对比器自测
node scripts/dvp-round-comparison.mjs --selftest

# 评分器自测
node scripts/dvp-eval-90.mjs --selftest

# 轮末对比（示例）
node scripts/dvp-round-comparison.mjs `
  --baseline .runtime/shc-ledger/Comparison/BASELINE-已交付DVP-V3.0-20221222-脱敏.xlsx `
  --generated <本轮产物.xlsx> `
  --round-id R<n> `
  --run-id <RUN_ID或WORK_ID> `
  --out .runtime/shc-ledger/Comparison `
  --ledger .runtime/shc-ledger/Comparison/DVP-训练比对台账.xlsx `
  --log .runtime/shc-ledger/Comparison/training-record.log `
  --target 0.9

# 操作者激活（示例）
node scripts/knowledge-accept.mjs `
  --store .runtime/nw-platform-web/platform/knowledge.sqlite `
  --plugin dm-dvp `
  --knowledge <KNOWLEDGE_ID> `
  --spec <ACCEPTANCE_SPEC.json> `
  --revision <REVISION>

# 轮末清理（示例）
node scripts/dvp-training-cleanup.mjs `
  --workspace <训练工作区> `
  --archive-dir <按轮归档目录> `
  --ledger-dir .runtime/shc-ledger/Comparison `
  --round-id R<n> `
  --baseline <工作区相对路径> `
  --close-round

# 开发门禁（按包运行；不要在 3095/3096 运行时跑 platform-control 测试，避免撞车）
node scripts/check-development-standard.mjs
node scripts/verify-all.cjs
```

---

## 9. 一轮验收清单（打印版）

- [ ] 3095/3096/3098 存活；控制面与 Web 版本一致
- [ ] 已交付 DVP 已复制到台账目录，sha256 已记录
- [ ] 工作区无 `.dvp-template-cache`；插件版本与默认指针已核对
- [ ] 新建工作/新会话；`appVersion` 已钉住
- [ ] 新开 PENDING 个案，`caseId` 已记录
- [ ] 任务书为外部文件，含目标/输入/硬性要求/禁止项；工具名均为现行工具
- [ ] 任务书已真正发送：会话有 user 消息、有 run/session 记录、页面可见
- [ ] 产物落盘；写簿回执 sha 与最终文件一致；义务列无整列空
- [ ] 写簿成功一次；无写后改写
- [ ] H-05 审计先完成：模板缓存/基线/台账/受试者/候选元数据命中均为 0
- [ ] 三口径对比已跑；基线是已交付 DVP；退出码/差异率已记录
- [ ] 报告含整体差异页 + 逐 sheet 分页 + Δpp + 结构键覆盖率 + 历史趋势
- [ ] capture 第二回合完成：候选 CANDIDATE、个案 PROPOSED、validate 回执
- [ ] 候选未激活；激活走操作者 CLI/证据验收
- [ ] 台账/训练日志已追加；工作区已归档清理；基线未丢
- [ ] 报告如实列出未验证项、失败码、边界事件
- [ ] 未写“达标/可交付/已验证”除非证据齐全

---

## 10. 未验证项与声明

1. 本文是操作手册，不是验收报告；文中“当前事实”来自 2026-12-06 的源码、配置和台账摘要，执行前应重新核对（大文件行号会漂移，版本号会变）。
2. 本文没有读取真实临床正文、受试者数据、真实知识库正文或凭据；没有启动/操作现有活服务；没有运行训练轮次。
3. “每项目暂定 5 轮”、精确 provider 错误文本、H-05 审计脚本路径、9 页报告构建脚本路径、对话路径 run 记录接口、当前部署版本与默认模型统一方式，均列在 §0.3 待确认。
4. 任何未过判定的轮次只能报告为“候选/参考”；不得把合成测试、旧轮次、模型自述写成 SHC 业务验收。
5. 本文不替代 DEV-D07 业务验收、QA 签署、发布审批或数据授权。
