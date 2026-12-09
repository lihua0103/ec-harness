# DVP 与 AI 模型/知识训练验收场景（SHC-DVP-DSH · 现场验收清单）

- 日期：2026-12-06
- 用途：给唯一执行会话做现场验收用的最小完整场景集、通过关键事实、机械判据与证据位置、现有覆盖与现场缺口。
- 业务样本：`D:\project\company\epro\Project\EC-DVP-DSH\SHC-DVP-DSH`（已脱敏的真实训练项目）。**验收结论只基于 SHC 实跑**；合成夹具只做机制预检，不进入验收结论。
- 本文只读源码与 `docs/`；未读 SHC 项目正文、真实知识库原文、凭据；未启动或操作运行态；未运行任何测试。所有“现有覆盖”来自源码/测试文件的静态阅读，不是本轮复跑结果。

---

## 一、先给结论：按风险排序的阻断项

| 级别 | 阻断项 | 事实与坐标 | 对验收的影响 |
|---|---|---|---|
| **P0** | 训练路径与知识固定快照未钉死 | dm-dvp 知识工具要求调用方给**真实 runId**（`plugins/dm-dvp/src/index.ts:435-439`，`runId` 必填；`:215` 明示“runId 由调用方给出，插件不猜”）。平台 Worker 的提示词里有 `Run: <runId>`（`packages/platform-control/src/worker.ts:227`）；但“进入对话”是 Work↔Session 绑定（`packages/platform-control/src/service.ts:3035`），源码未发现向普通对话注入平台 Run/runId 的通道。 | 若训练走普通对话，模型没有真实 runId → `dm_dvp_methods` 必然 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`，知识检索/采用账整条链不可用；若走平台 Run，才有固定快照。**现场第一件事必须判定走哪条路。** |
| **P0** | 远程知识服务 + 无同步绑定器时，Run 创建失败关闭 | `knowledgeServiceUrl` 配置时 `attachInProcessKnowledgeBinder` 显式不装配（`packages/platform-control/src/bootstrap.ts:129-144`），服务层以 `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE` 拒绝创建（`packages/platform-control/src/service.ts:926-933`）。 | 若部署把控制面与知识服务分进程、且未另装同步绑定器，dm-dvp 的 Run 根本建不出来。不能用文件口/活库补证。 |
| **P0** | 读取边界默认可能未生效 | `readBoundary` 只来自部署资产（`packages/platform-control/src/deployment.ts:33`）；缺省即 `BOUNDARY_NOT_ENFORCED`（`packages/platform-control/src/controlled-files.ts:79-87`），该轮产物只可标“候选/参考”（训练计划 §10.5）。 | 若 `deployment.json` 未声明受控文件清单，或已交付 DVP 不在 excluded 集合，**母本隔离未被证明**；H-04/H-05 不能过，90% 结论不能出。 |
| **P0** | 学习审查→激活→次轮复用未在 UI 闭环 | 审核面后端已有（`packages/platform-control/src/http.ts:611-626`），但工作台把 `KnowledgeReviewPanel` 接在设置页且**不传 `onAccept`**（`packages/platform-workbench/src/client/WorkbenchPage.tsx:4608`），页面只读、无验收按钮；验收要求 ≥1 条合格 CONTENT_CLAIMS 回执（`packages/platform-knowledge/src/review.ts:99-127`），而 `dm_dvp_knowledge_validate` 明示“不写验证回执”（`plugins/dm-dvp/src/index.ts:744-750,793`）。 | “学习审查”可看不可批；操作者验收要走 `scripts/knowledge-accept.mjs` 且必须自备逐 claim 证据 spec。现场若按 UI 走，会在激活步骤停住。 |
| **P0** | 沉淀工具要求在生成回合内提供“轮末差异集”，与一轮派发顺序冲突 | `dm_dvp_knowledge_capture` 必带 `directory + diffManifestPath`，manifest 必须由 `scripts/dvp-round-comparison.mjs` 在生成后对比产出（`plugins/dm-dvp/src/index.ts:603-631`；`docs/DVP-RULE-COUNTING-SPEC.md:37-45`）。而 `dvp-train-cycle` 的任务书要求“完成后执行 capture”，未给 diff 路径，也未安排“先生成、后对比、再第二回合沉淀”。 | 一轮任务书照抄会在 capture 处失败（`DIFF_MANIFEST_NOT_FOUND` / 缺参）。必须改成两段：生成 → 评分端出 diff → 第二回合 capture；或预生成 diff。 |
| **P1** | 训练控制器 UI（U-01..U-06）未接线 | `training-states.ts` 只做纯决策（`packages/platform-workbench/src/client/training-states.ts`），全仓除测试外无任何 import；工作台导航只有 works/sessions/projects/apps/pending/settings（`WorkbenchPage.tsx` 的 `WORKBENCH_VIEWS`）。 | 项目登记、基线冻结、轮次推进、差异复盘、评分报告**没有真实 UI**；验收只能走脚本/接口/文件，不能按需求书 §7 逐条点 UI。 |
| **P1** | 生效的知识快照是“发布感知”的 | 有发布指针时快照取发布清单条目并剔除撤回/非 ACTIVE（`packages/platform-knowledge/src/snapshot-readonly.ts:52-58,142-158`）；普通激活（review accept）只改状态，不改发布指针。 | 若部署已有 dm-dvp 发布指针，**仅激活候选不会让下一轮绑定到它**；必须发布指针 CAS。现场必须先查指针。 |
| **P1** | 现有验收口径把“绑定/检索”当“采用”的风险 | Run 级 usage 会把快照内所有条目按 Run 终态记一遍（`packages/platform-control/src/service.ts:2704-2729`），并不等于模型实际使用；规则级 `used` 只在模型调用 `dm_dvp_reconcile` 并给出 `knowledgeRefs` 时成立（`plugins/dm-dvp/src/index.ts:500-597`）。 | 次轮复用证据必须区分 **bound / retrieved / used / validated**；只有 Run 级 usage 时不得写“已复用”。 |
| **P2** | 失败处理有两处口径不一致 | Workbench 的“重试运行”在 `SUCCEEDED` 时也启用（`WorkbenchPage.tsx:1740,1747`），服务层只允许 `FAILED/CANCELLED`（`service.ts:4055-4057`）；`UNKNOWN` 只能 reconcile、不能 retry（`WorkbenchPage.tsx:1741,1749`）。 | 现场点“重试”可能得到 `RUN_RETRY_NOT_TERMINAL_FAILURE`；`UNKNOWN`（DVP-06）不能靠重试消失，只能核对副作用后 reconcile。 |

> 这些是**当前工作树的源码结论**，不是对运行态的判断；每一项都要在现场用运行事实复核。

---

## 二、最小完整场景集

编号约定：S1–S10。每个场景给“通过关键事实（必须为真）”“机械判据/证据”“现有覆盖”“现场缺口”。

### S1 训练路径与知识固定快照（P0，所有知识场景的前置）

**通过关键事实**

1. 现场先判定训练走的是：平台 Run（Worker，有 `Run: <runId>`）还是普通 Work 对话（Session，无 Run）。
2. 若走平台 Run：创建成功，Run 记录的 `knowledge.declaration='consumes'`、`bindingMode='service'`、`snapshotDigest` 为 64 位摘要、`total≥0`；审计有 `RUN_KNOWLEDGE_BOUND`。
3. 模型在一次真实生成中调用 `dm_dvp_methods`，返回 `source='platform-knowledge'`、`retrieval='PINNED_SNAPSHOT'`、`snapshotSource='run_binding'`、`snapshotSize` 与 Run 的 `knowledge.total` 一致；返回条目的 `knowledgeId@revision` 全部在 Run 快照内。
4. 失败必须是**结构化失败关闭**：`RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE` / `KNOWLEDGE_RUN_BINDING_UNAVAILABLE` / 空快照原因可区分；不得出现 LIVE/文件口回落。
5. 若走普通对话：明确记录“本路径无平台 Run、无固定快照”，S7–S9 判 **NOT_RUN（路径不支持）**，不得用会话里的自述补证。

**机械判据/证据**

- Run 记录：`runs.body` 的 `knowledge.{snapshotDigest,total,pluginId,projectId,bindingMode,records[]}`。
- 审计：`audit_events` 的 `RUN_KNOWLEDGE_BOUND`（含 `snapshotDigest/total/bindId/bindDigest`）。
- 工具返回：`dm_dvp_methods` 的 `snapshotSource/retrieval/snapshotSize/items`；失败时的 `DvpError` 码。
- 部署事实（只打印布尔/计数，不打印值）：`deployment.json` 是否有 `knowledgeServiceUrl`、`readBoundary.files` 条数、`trainingLedgerPath`、是否配置服务凭据；控制面与知识服务是否同进程（启动方式/端口拓扑）。

**现有覆盖**

- `packages/platform-control/tests/run-knowledge.test.ts`（绑定快照、无绑定不猜）
- `run-knowledge-binding.test.ts`（同步绑定器合成段）
- `plugins/dm-dvp/tests/knowledge-tools.test.ts`（runId 必填、坏 runId 结构化、固定集合）
- `packages/platform-workbench/src/client/knowledge-evidence.ts` + `run-insights.tsx`（Run 知识依据卡片）

**现场缺口**

- 真实部署是否装配同步绑定器、真实 runId 如何到达模型、普通对话是否有 Run：都只能现场看。
- 若走普通对话，知识链整体不可验收；这是当前最大的设计/装配风险。

**失败处置**：S1 不成立 → 停止 S7–S10，先解决路径/绑定时再跑；S2–S6 可在“无知识”模式下单独验收，但不得宣称知识训练达标。

---

### S2 项目、模型与输入基线的冻结（P0）

**通过关键事实**

1. 工作绑定的是 SHC 的平台项目 UUID（不是项目名/代号）；项目作用域在服务端解析。
2. Run 记录冻结了：`appId@appVersion`、`releaseDigest`、`planDigest`、`modelSelectionId`、模型运行包摘要（若有）、`inputManifest.digest`、输入批次 `baselineId/revision`。
3. 创建后切换默认发布指针/默认模型，**不改变已创建 Run** 的快照（旧 Run 不漂移）。
4. 模型 ID 与基线 C-3 一致；没有“未选模型却静默用默认模型”的路径。
5. 输入批次是追加式：换批重跑新增 revision，旧批次、旧运行、旧结论保留。

**机械判据/证据**

- `runs.body` 上述字段；`RUN_INPUT_FROZEN` 审计（`workId/baselineId/revision/sourceRef/digest/appId/appVersion/releaseDigest/planDigest`）。
- `input_baselines` 表按 work 的 revision 递增；UI 的“换批重跑”提示“旧批次原样保留”（`WorkbenchPage.tsx:2128-2137`）。
- 模型目录/审批：`model_catalog`、`model_preferences`、审批记录；`platform_workbench_snapshot` 的 `models.catalog/preference`。
- 角色：当前 `Principal.role` 存在（`policy.ts:3,195-235`），但 `kind=operator` 且无 role 时等价 admin（`policy.ts:259-264`）；现场要记录宿主主体的 role 来源。

**现有覆盖**

- `packages/platform-control/tests/input-baselines.test.ts`、`work-inputs-http.test.ts`
- `frozen-input.test.ts`、`run-input-manifest.test.ts`
- `packages/platform-workbench/tests/model-route-host.test.ts`、`model-route-sync.test.ts`、`model-default-message.test.ts`
- `training.test.ts`（RunArm 冻结字段）

**现场缺口**

- 真实 Work 创建向导是否强制项目/工作空间/应用；模型是在“发起运行”时选，还是在对话里由宿主路由决定（两条路径不同）。
- 默认模型/发布指针的变更权限是否真的按 role 收敛（H01-03 的历史缺口）。

**失败处置**：冻结字段缺失 → 该轮无效；模型/发布漂移 → 停轮重算基线另起新列。

---

### S3 输出基线（已交付 DVP）保全与母本隔离（P0）

**通过关键事实**

1. 验收前把已交付 DVP 复制到**生成工作区外**的台账目录，记录 sha256；验收后原文件 sha256 不变、副本仍在。
2. 本轮生成物使用新文件名，不覆盖已交付件；生成物 sha256 与基线不同（若相同必须显式说明“无差异”）。
3. 部署 `readBoundary` 为 `DECLARED`，已交付 DVP 的内容摘要落在 `excluded`（不是 `visible`）；Run 创建审计为 `RUN_READ_BOUNDARY_DECLARED`。
4. 生成期间对已交付 DVP 的规则行读取帧 = 0（H-05：先过程审计，后 diff）；受试者级数据读取 = 0。
5. 若 `BOUNDARY_NOT_ENFORCED` 或读取帧 >0：该轮判无效/只标“候选参考”，不得进入 90% 结论。

**机械判据/证据**

- `Get-FileHash -Algorithm SHA256` 前后对比；台账副本路径 + 生成物路径。
- 部署 `readBoundary.files[]` 的 `logicalName/contentDigest/visibleRunScopes` 摘要（只打印条数与 digest 前缀，不打印正文）。
- `audit_events`：`RUN_READ_BOUNDARY_DECLARED` / `RUN_READ_BOUNDARY_NOT_ENFORCED`。
- 会话日志解码（`.runtime/nw-platform-web/sessions/.../session.v4.jsonl.zstd`）枚举工具调用目标文件；已交付 DVP 的 `overview/read_workbook` 次数与行窗。
- `run_read_receipts`：`run_id/tool/logical_name/content_digest/at`（注意：只有调用方带 runId 才有回执；普通对话可能为空，不能拿空表当“没读”）。

**现有覆盖**

- `packages/platform-control/tests/read-boundary.test.ts`（清单内外一致、摘要命中、`BOUNDARY_NOT_ENFORCED`）
- `controlled-files.ts` 的 `resolveRunReadScope/verifyControlledFile`
- `docs/DVP-KNOWLEDGE-TRANSFER-ARCHITECTURE.md` §15、ADR-0001 §2（零判定原则）

**现场缺口**

- `deployment.json` 是否真的声明了 `readBoundary`、已交付 DVP 是否在 excluded；只有现场能看。
- 普通对话没有 runId → `run_read_receipts` 为空，**H-05 只能以会话日志为准**。
- `plugins/dm-dvp/src/inputs.ts:94` 仍把“文件名带 DVP 的交付件”描述为“仅作参考”的可读工作簿；与任务书“禁止读已交付 DVP 规则行”存在引导冲突（DVP-04），现场要核对模型是否真的没读。

**失败处置**：边界未生效 → 本轮只标候选/参考；母本被读 → 本轮无效，按 H-04/H-05 处置。

---

### S4 知识基线保全与“既有/新增”可区分（P0）

**通过关键事实**

1. 验收前对知识库做**只读**盘点：`plugin_id='dm-dvp'` 按 state 计数 + 每条 `id@revision@digest@created_at`。
2. 本轮之后：既有条目的 `digest/state` 不变（没有静默 SUPERSEDED/REVOKED/CONFLICT）；新增条目只以新 revision/新 id 出现。
3. 新增候选可区分：候选记录带来源 `eventRef.runId`（本轮学习个案/工作 id）与 `created_at`；既有种子/历史条目没有本轮 runId，或 created_at 早于本轮开始。
4. 审核面清单里既有 ACTIVE 与新增 CANDIDATE 同时可见，但 CANDIDATE 恒标“候选（未验证）”；候选不进快照。
5. 知识库操作全程只读或走服务面；不直接改 SQLite 文件。

**机械判据/证据**

- 只读 SQL（Node `DatabaseSync(..., {readOnly:true})` 或等价）：
  - `SELECT state, COUNT(*) FROM knowledge_revisions WHERE plugin_id='dm-dvp' GROUP BY state;`
  - `SELECT id, revision, digest, state, created_at FROM knowledge_revisions WHERE plugin_id='dm-dvp' ORDER BY created_at;`
  - 新增候选的 `eventRef.runId` 来自 `knowledge_revisions.body` / `knowledge_events.details`（只取标识，不读正文）。
- 审核面：`GET /api/knowledge/review/candidates` 返回的 `candidateId/revision/lifecycle/runId/validation`。
- 审计：`KNOWLEDGE_REVIEW_ACCEPTED`、`KNOWLEDGE_REVIEW_REVISION_CONFLICT`、捕获/卫生事件。

**现有覆盖**

- `packages/platform-control/tests/knowledge-review-http.test.ts`（候选清单 200、无证据 400、service 403）
- `packages/platform-knowledge/src/review.ts`（租户可见、状态投影、CAS、证据闸）
- `packages/platform-workbench/tests/knowledge-review.test.ts`、`knowledge-states.test.ts`（三态文案）

**现场缺口**

- 审核面视图**不含 `createdAt`/批次字段**（`review.ts:18-28`），UI 无法直接按时间区分“原有/新增”；只能靠 `runId` + 验收前后清单 diff。
- 审核面默认 limit 200（`review.ts:85`）；大盘点要用库计数，不能只看 UI。
- 既有 seed 与新候选可能共用 `dm-dvp.*` 命名；不要用 id 前缀判断新旧。
- 学习个案用 `sourceEvent.kind='run.failed'` + 工作 id 供 PENDING 个案（skill 步骤 2），不是真实失败 Run；候选的“来源 Run”列可能是工作 id，不能当平台 Run 追溯。

**失败处置**：既有条目被改写/删除 → 停止知识操作，保留差异清单，按知识回滚（指针 CAS/台账）处置。

---

### S5 生成物、写簿回执与列保真（P1）

**通过关键事实**

1. 产物 xlsx 落盘；写簿回执的 `sha256`、页清单、行数与**最终文件读回**一致；没有 `WRITE_RECEIPT_MISMATCH`。
2. 移植模式下治理页、sheet 顺序、表头字节、列形与正式模板一致；映射外母本页有显式通知或清理记录（`TEMPLATE_TEMPLATE_SIDE_DATA_SHEET` 等）。
3. `columnFidelity` 按**最终 buffer** 逐列计算；义务列（Visit(s)/Visits Applied To 等）全 `FILLED`；`ALL_EMPTY` = FAIL，`PARTIAL` 逐条进待确认清单。
4. `notices` 中的 `FILL_COLUMN_*`、`TEMPLATE_*` 与最终文件不矛盾。
5. 原子写：临时文件 + rename；失败不留半成品。

**机械判据/证据**

- `dm_dvp_write_workbook` 返回的 `outputPath/sha256/sheets/columnFidelity/notices/template/templateIssues`。
- 对最终文件独立读回：zip 解包、页名/行数/表头 XML、`Get-FileHash`；与回执逐项比。
- `plugins/dm-dvp/src/write.ts:655,682`（最终 buffer 重算列保真；缺页拒写盘）。

**现有覆盖**

- `plugins/dm-dvp/tests/column-fidelity-final.test.ts`、`column-fidelity.test.ts`
- `template-transplant.test.ts`、`template-side-residual.test.ts`、`template-h02-02.test.ts`
- `write.test.ts`、`writer-sheet-names.test.ts`

**现场缺口**

- 真实 SHC 模板的列名/语义映射是否与生成侧一致；“语义形近不同名”的列是否有合成用例未覆盖的真实变体。
- 生成回合可能被 token 上限截断（DVP-01）；截断前是否完成写盘/回执，只能看落盘与回执，不能看模型自述。

**失败处置**：整列空或回执不一致 → 停轮，转模板/写簿工单；不得人工改生成物。

---

### S6 三口径对比与差异集（P1）

**通过关键事实**

1. 对比输入是**已交付 DVP（评分端母本）**与**本轮生成物**，不是 R1 产物替代母本。
2. 行键按各页体系（EC 编号、FEC FormOID+FieldOID、MR 母本实际、Dynamic 编号），**禁止按位置对齐**。
3. 差异集 manifest：`kind='dvp-round-diff'`、`roundId/runId` 必填、`pages[].differing` 合计 = `attribution` 合计；`baseline/generated` 摘要与文件一致。
4. 三口径输出分开：R2 vs R1（本轮知识增益）、R2 vs 已交付（语义距离）、各页明细；台账落在生成工作区外。
5. 只出数，不预填 90%/70% 判定；未过判定纪律时结论恒“候选/参考”。

**机械判据/证据**

- `node scripts/dvp-round-comparison.mjs --baseline <已交付> --generated <生成> --round-id <R#> --run-id <runId> --out <台账目录>` 的输出与 manifest。
- `scripts/dvp-eval-90.mjs` 的分层指标（合成 selftest 只证明评分器行为，不是 SHC 结果）。
- 台账：`.runtime/shc-ledger/Comparison/`（或项目侧 `4-DVP/Comparison/`）的 `*_diff_summary.csv`、`R2_Process_Audit.json`、判定报告。

**现有覆盖**

- `scripts/dvp-round-comparison.mjs --selftest`
- `scripts/dvp-eval-90.mjs --selftest`（评分器正负例）
- `scripts/dvp-arm-comparison.mjs`（合成双臂，不是真实模型）
- `docs/DVP-RULE-COUNTING-SPEC.md` §4

**现场缺口**

- 真实母本与生成物的列布局差异、中文数字实体、MR 行键适配；只有 SHC 实跑能暴露。
- `dvp-round-comparison` 是评分端脚本，不在模型回合内；与 capture 的顺序必须显式安排（见 S7）。

**失败处置**：attribution 合计不符/差异为 0 → 不得沉淀；先修对比或说明无差异。

---

### S7 学习审查与候选沉淀（P0/P1）

**通过关键事实**

1. 每轮**新开**一个 PENDING 学习个案（不复用已 PROPOSED 的个案）；项目 ID 是平台 UUID，不是项目名。
2. 本轮对比出差异集后，模型调用 `dm_dvp_knowledge_capture`：
   - 带 `sourceCaseId`、`projectId`、`directory`、`diffManifestPath`、`schemaVersion=1`、`idempotencyKey`；
   - 返回候选止于 `CANDIDATE`，带 `diffEvidence`（roundId/runId/sha256/differingTotal/attribution）与 `hygiene.hits` 计数；
   - 来源个案推进到 `PROPOSED`。
3. 候选在审核面可见，`lifecycle='CANDIDATE'`（或 `VALIDATED` 仅有合格回执时），标签恒“候选（未验证）”；模型面不能激活。
4. 若 capture 被拒（`HYGIENE_REJECTED`/`KNOWLEDGE_SAFE_SHAPE_INVALID`/`LEARNING_DISABLED`），按返回详情改写或放弃；`LEARNING_DISABLED` 是 NO_OUTPUT 终态，不是重试。
5. 既有知识条目不被本轮 capture 改写；只在明确 supersede 时新增修订。

**机械判据/证据**

- `/learning/cases/open` 返回的 `caseId/status=PENDING`；capture 返回的 `knowledgeId/revision/state=ACTIVE?`（应为 CANDIDATE）、`diffEvidence`、`hygiene.hits`。
- 知识库：`learning_cases.status` 从 PENDING → PROPOSED；`knowledge_revisions` 新增行。
- 审核面：`GET /api/knowledge/review/candidates` 的新行；UI 截图（设置页“知识审核”卡片）。
- `dm_dvp_knowledge_validate` 仅技术自检：返回 `activation:'NOT_ATTEMPTED'`，不写回执——不能拿它当验收证据。

**现有覆盖**

- `packages/platform-control/tests/learning-outbox.test.ts`（FAILED/UNKNOWN 入队、重试/死信/重启）
- `plugins/dm-dvp/tests/knowledge-capture-shape.test.ts`（差异集必带、sourceCaseId/projectId、topics/cardMeta）
- `knowledge-tools.test.ts`（validate 自检不改状态、不写回执）
- `platform-knowledge` 的 hygiene/card-meta/capture-disable-switch 测试

**现场缺口**

- `dvp-train-cycle` 的任务书没有 diff 路径，也没有“第二回合 capture”步骤；照抄会在 capture 失败。
- 学习个案的 `sourceEvent.kind='run.failed'` + 工作 id 是供给用的占位事件，不是真实失败 Run；验收记录要如实标注，不能当真实失败溯源。
- 审核面 UI 没有 accept 按钮；capture 后只能“看”，不能“批”。

**失败处置**：候选未生成 → 本轮训练不合格（“没有沉淀=本轮无效”，训练指南 §3）；不得用模型自述替代回执。

---

### S8 激活、发布与次轮实际复用（P0，核心）

**通过关键事实**

1. 激活只走操作者通道：审核面 accept（需 ≥1 条合格 CONTENT_CLAIMS 回执）或 `scripts/knowledge-accept.mjs`（需逐 claim 证据 spec + guards）；模型面 `KNOWLEDGE_ACTIVATION_NOT_ALLOWED`。
2. 激活后 `state='ACTIVE'`，审计有 `KNOWLEDGE_REVIEW_ACCEPTED`（`acceptedBy/receiptDigests`）；CAS `expectedRevision` 不符 → `KNOWLEDGE_REVIEW_REVISION_CONFLICT`；重复验收幂等。
3. 若部署存在 dm-dvp 发布指针：必须发布新 release（指针 CAS）才能让新 Run 绑定新版；只激活不发布，下一轮快照**不会**包含它。
4. 次轮新 Run 的 `knowledge.snapshotDigest` 与 `records[]` **包含**新 `knowledgeId@revision+contentDigest`；上一轮 Run 的 `knowledge` 记录**不变**（不漂移）。
5. 采用证据分层：
   - `retrieved`：条目出现在该 Run 的固定快照检索结果（服务端记录）；
   - `used`：模型调用 `dm_dvp_reconcile`，矩阵里该规则显式引用 `knowledgeRefs` 的 `id@revision+contentDigest` 命中快照；
   - `validated`：独立评分记录或验证回执，不由模型/工具自报。
   只有 Run 级 usage（快照内全部条目按终态记一遍）时，只能写“已绑定/已检索”，不能写“已使用”。
6. 效果证据：次轮输出与基线/上一轮的差异可归因到新知识（至少能指出受影响规则/页），但不能把“有差异”直接当“知识有效”。

**机械判据/证据**

- 激活：审核面响应/审计；`knowledge_revisions.state`；`knowledge-accept.mjs` 输出 `state/receiptId/cases`。
- 发布：`knowledge_release_pointers` 的 `release_id/version/manifest_digest` 前后对比；撤回台账。
- 两轮 Run：`runs.body.knowledge.snapshotDigest/total/records[]` 对比；`RUN_KNOWLEDGE_BOUND` 审计。
- 规则级：`dm_dvp_reconcile` 返回的 `matrixDigest/rules[].knowledgeRefs/gaps/telemetry`；平台 `knowledge_run_rule_usage`（`run_id,rule_id,matrix_digest,artifact_sha256,page,row_key,knowledge_id,revision,content_digest`）。
- Run 级：`knowledge_run_usage`（`run_id,knowledge_id,revision,outcome`）——只作辅助，不作 used。
- 评分：独立评分脚本/报告；`validated` 不看 `state=ACTIVE`。

**现有覆盖**

- `run-learning-binding.test.ts`（发布指针随 Run 冻结、新发布新 Run 绑定新版、旧 Run 不漂移、撤回影响面）
- `run-knowledge-binding.test.ts`、`snapshot-readonly.test.mjs`（发布感知、坏指针失败关闭）
- `packages/platform-control/tests/knowledge-rule-usage.test.ts`、`knowledge-usage-reclaim.test.ts`
- `plugins/dm-dvp/tests/reconciliation.test.ts`（四元组矩阵、越快照拒绝）
- `knowledge-review-http.test.ts`（证据闸）

**现场缺口**

- 真实部署是否有发布指针；操作者是否愿意/能够发布；`knowledge-accept.mjs` 的 spec 证据从哪来（逐 claim 的检查与 guards）。
- 模型是否会在回合内调用 `dm_dvp_reconcile` 并给出真实 `knowledgeRefs`；当前 `dvp-train-cycle` 任务书**没有要求**这一步 → 很可能只有“绑定”，没有“使用”。
- 两轮快照对比与规则级 usage 必须现场查；单测只证明机制。

**失败处置**：激活无回执 → 保持 CANDIDATE；未发布 → 下轮不绑定，判“未复用”；无规则级引用 → 只报 retrieved/bound；验证结论只能来自独立评分。

---

### S9 刷新/恢复与普通失败处理（P1）

**通过关键事实**

1. F5/刷新后回到同一工作/运行/会话（sessionStorage 坐标重放）；会话历史页能列出并恢复该会话；控制台无错误。
2. 控制面重启后，Run 状态、事件、产物封存、台账仍在；不出现“重启后状态丢失/重复运行”。
3. 普通失败：
   - `FAILED`/`CANCELLED`：可重试，重试创建**新 Run/新会话**，旧 Run 不改写；输入批次继承；
   - `UNKNOWN`（如 DVP-06 worker 关闭未被证明）：**不能重试**，只能 `reconcile` 释放工作空间，历史结果不改写；
   - 取消必须带 `expectedRevision`；错误码原样显示，不伪造成功；
   - token 截断（DVP-01）：界面提示截断，发“继续”恢复；分批落盘（NDJSON）不丢；
   - 流挂起（H-11）：全工作区 `session.v4.jsonl.zstd` 最大 mtime ≥5 分钟无落帧才判挂起，停止生成→“继续”。

**机械判据/证据**

- UI：刷新前后 URL/页面/会话/焦点运行一致；历史页行；浏览器 console 无 error；截图。
- 运行：`run_events`、`launch_attempts`（退出证据）、`run_artifacts.sealed_path`；`domain-restart`/`fault-injection-*` 的合成结果只作机制参考。
- 失败：`RUN_RETRY_NOT_TERMINAL_FAILURE`、`RUN_REVISION_STALE`、`RUN_UNKNOWN` 等返回码；重试后的新 `runId`；旧 Run 的 `revision/state` 不变。
- 会话日志：截断/继续/挂起的实际时间线。

**现有覆盖**

- `packages/platform-workbench/tests/session-history.test.ts`、`run-view-swap.test.ts`、`view-state.test.ts`、`ux-contract.test.ts`
- `packages/platform-control/tests/domain-restart.test.ts`、`fault-injection-control-restart.test.ts`、`worker-close-proof.test.ts`
- `packages/platform-control/tests/dispatch-idempotency.test.ts`、`run-quotas.test.ts`
- `docs/DVP-RUN-ISSUES-20261204.md` DVP-01/02/06

**现场缺口**

- 真实 DSH 宿主的 F5/恢复只在现场；单测是纯逻辑/组件源码合同。
- DVP-06 的 `UNKNOWN` 是真实高概率终态；必须现场确认“reconcile 后可重新发起、不重复副作用”。
- 重试按钮在 `SUCCEEDED` 也亮，但服务拒绝（P2 口径不一致），现场按实际返回记录。

**失败处置**：刷新丢会话 → 记为宿主/工作台缺陷；UNKNOWN 未 reconcile → 不得开新 Run（工作空间独占）。

---

### S10 回归不回退与结论口径（P1，收尾）

**通过关键事实**

1. USE 场景同期复跑，固定模型/输入/预算/评分器；任何已达标层不回退。
2. 回归列与盲测列分开；SHC 是回归列，**不是盲测列**；本项目内 HOLDOUT 只作方向性证据。
3. 未同时满足“三层双 ≥90% + 关键遗漏/虚构清单处置 + 欠证不计正确 + 边界生效”时，只报“候选/参考”。
4. 90% 阈值是签署后回填（DEV-D07 TH 占位），脚本先出数、判定不预填。
5. 知识回滚：指针 CAS 回切；撤回不复活；回滚后受影响轮次判无效。

**机械判据/证据**

- 分层 precision/recall 表（EC/MR/Dynamic）、FEC/格式另报、关键遗漏/虚构/重复误报单列。
- 基线列/回归列/盲测列的基线 hash 与评分器版本。
- `BOUNDARY_NOT_ENFORCED`、`KNOWLEDGE_REF_NOT_IN_SNAPSHOT`、`WORKER_EXIT_UNPROVEN` 等负面事实必须出现在报告里，不得被 PASS 覆盖。

**现有覆盖**

- `scripts/dvp-eval-90.mjs`（评分端正负例）
- `scripts/dvp-arm-comparison.mjs`（合成双臂）
- `training.test.ts`（OFF/ON 等价校验）
- 训练计划 §9.1、§10.5、§11

**现场缺口**

- 真实 SHC 回归列尚未建立（开发手册 G5 未过）；真实模型 B/K 对照 NOT_RUN（D29 报告）。
- 盲测需要“未见同类项目”，SHC 本身不满足；不得用 SHC 结果宣称泛化。

**失败处置**：回退 → 撤回/指针回切，轮次 INVALID；只报候选/参考。

---

## 三、现有覆盖到哪一层（静态阅读结论）

| 层 | 覆盖内容 | 代表文件 | 不能证明什么 |
|---|---|---|---|
| 纯函数/展示决策 | U-01..U-06 决策、知识三态、历史筛选、视图坐标、知识依据文案 | `platform-workbench/tests/training-states.test.ts`、`knowledge-review.test.ts`、`knowledge-states.test.ts`、`session-history.test.ts`、`view-state.test.ts`、`knowledge-evidence.test.ts` | UI 是否真的接线、真实宿主是否渲染；`training-states.ts` 目前**无 UI import** |
| 服务集成（合成） | Run 绑定/快照、发布指针、学习 outbox、审核面 HTTP、读取边界、输入批次、产物封存、规则 usage | `platform-control/tests/run-knowledge*.test.ts`、`run-learning-binding.test.ts`、`learning-outbox.test.ts`、`knowledge-review-http.test.ts`、`read-boundary.test.ts`、`input-baselines.test.ts`、`artifact-*.test.ts`、`knowledge-rule-usage.test.ts` | 真实宿主装配、真实模型、真实 SHC 数据 |
| 插件工具（合成） | runId 必填/坏 runId、固定集合、capture 差异集/卫生、validate 自检、写簿回执/列保真/移植 | `plugins/dm-dvp/tests/knowledge-tools.test.ts`、`knowledge-capture-shape.test.ts`、`column-fidelity-final.test.ts`、`template-*.test.ts`、`write.test.ts`、`reconciliation.test.ts` | 真实 SHC 模板/文档、真实模型会不会照做 |
| 评分/对比脚本 | 评分器正负例、差异集 selftest、双臂合成 | `scripts/dvp-eval-90.mjs`、`dvp-round-comparison.mjs`、`dvp-arm-comparison.mjs` | 真实 SHC 出数、90% 达标 |
| 宿主 UI | 仅“启动壳→新建工作→进入对话”一次真实记录 | `scripts/ui-live-verify.mjs`；`docs/H-DELIVERY-REPORT-20261204.md` §八 | 业务 Run、知识检索、审查/激活、F5、失败路径 |
| Harness 票 | H03-04 只跑 workbench `knowledge-review.test.ts`，**未跑** control 的 `knowledge-review-http.test.ts`（`scripts/accept-enterprise-harness.mjs:221`） | 同上 | 后端路由是否真的可用（有测试但未入门禁） |

**结论**：现有证据主要证明“机制在合成夹具上成立”，不证明“SHC 上知识训练可用”。需求书 §9.1 的宿主 UI 层、SHC 回归层、盲测层都还没有完整证据。

---

## 四、三类事实：历史结果 / 新结论 / 只能现场验证

### 1. 历史结果（文档记录，本文未复跑，不能当当前结论）

- 2026-12-03 D29 报告：control 445 pass、dvp-eval 73/73、s1-pilot 42/42、verify-all 24/24；双臂对照为**合成**，真实模型 B/K 对照 **NOT_RUN**（`docs/DEV-D29-KNOWLEDGE-TRAINING-ACCEPTANCE-20261203.md`）。
- 2026-12-05 评估：verify-all 26/26、control 516 PASS、knowledge 243/243、workbench 305/305；结论 **NO-GO**（`docs/RELEASE-READINESS-ASSESSMENT-20261205.md`）。
- 2026-12-05 独立审计：REG-01…REG-12 全 OPEN；§九新增 P0（生产直连脚本、`dataSecurity` 不存在、回执可伪造、许可证/SBOM、CDN 等）（`docs/H-INDEPENDENT-AUDIT-20261205.md`）。
- SHC 历史轮次：R1 自造骨架失败；R2 母本移植达标；R3 逐字回升；R4 母本可见无效；R5 无知识采用证据（`docs/DVP-KNOWLEDGE-TRANSFER-ARCHITECTURE.md` §8.1）。
- 训练计划 R0–R5 在新规则下**一轮都未运行**（`docs/DVP-PROJECT-TRAINING-PLAN.md` §0、§十四）。
- 2026-11-30 训练指南的 R1/R2/GP1 “100% 一致/泛化通过”是旧口径产物，**不能**作为新验收证据（`docs/DVP-PLUGIN-TRAINING-GUIDE.md` §8）。

### 2. 新结论（本文静态阅读当前工作树得出；需现场复核）

- P0-P1/P0-P2/P0-P3/P0-P4 的修复已在源码中可见：`LEARNING_DISABLED` → NO_OUTPUT（`service.ts:1102-1109`）；最终 buffer 列保真（`write.ts:655,699`）；映射外母本页/清理失败通知（`write.ts:666-669`）；capture 接受 topics/cardMeta（`index.ts:40-48,668-677`）。
- 审核面后端路由已存在（`http.ts:611-626`），并有 `knowledge-review-http.test.ts`；但工作台审核面板只读、无 accept（`WorkbenchPage.tsx:4608`）。
- `training-states.ts` 是**未接线的纯决策模块**：全仓除测试外无 import，工作台无训练控制器页面。
- `dm_dvp_knowledge_capture` 已改为**必须带轮末差异集**（`index.ts:603-631`），而 `dvp-train-cycle` 任务书未提供 diff 路径/第二回合安排。
- `dm_dvp_methods` 的 runId 仍是调用方必填（`index.ts:435-439`）；Worker 提示词有 Run id（`worker.ts:227`），普通对话未发现注入通道。
- 发布感知快照使“只激活不发布”无法进入下一轮（`snapshot-readonly.ts:52-58,142-158`）。
- 角色模型已出现（`policy.ts:3,195-235`），但 `kind=operator` 无 role 仍等价 admin（`policy.ts:259-264`）；审核/发布权限是否真正分离取决于宿主主体映射。
- H03-04 的 harness 用例仍只跑 workbench 纯函数测试（`accept-enterprise-harness.mjs:221`），后端 HTTP 测试未入门禁。
- `inputs.ts:94` 仍把“文件名带 DVP 的交付件”描述为可读参考，与任务书“禁止读已交付 DVP 规则行”冲突（DVP-04）。
- Workbench 的“重试运行”在 `SUCCEEDED` 时也启用，服务层只允许 `FAILED/CANCELLED`（P2 口径不一致）。
- 审核面视图不含 `createdAt`，默认 limit 200，UI 不能独立区分“既有/新增”。

### 3. 只能现场验证（单测/文档都不能替代）

- 训练路径是平台 Run 还是普通对话；模型是否拿到真实 runId；`dm_dvp_methods` 是否真的返回固定快照。
- `deployment.json` 是否配置 `knowledgeServiceUrl`、是否同进程装配同步 binder、是否配置 `readBoundary`、`trainingLedgerPath`。
- 已交付 DVP 的 sha256、台账副本、readBoundary excluded 集合、会话日志中母本读取帧。
- 知识库验收前后盘点、既有/新增候选、审核面真实数据、发布指针状态。
- 激活/发布/两轮快照对比/规则级 usage/输出差异归因。
- F5 恢复、控制面重启、FAILED/CANCELLED/UNKNOWN 的真实处理、token 截断/流挂起。
- SHC 真实回归列与评分出数；90% 门（签署后回填）。

---

## 五、给唯一执行会话的最小执行顺序（建议）

1. **只读预检（不跑业务）**：部署事实、进程拓扑、readBoundary、发布指针、KB 盘点、已交付 DVP sha256、台账目录、模型路由；判定 S1 路径。
2. **S2 冻结**：确认项目 UUID、应用版本、模型、输入批次；记录基线。
3. **S3 基线保全**：复制已交付 DVP 到台账、记录 sha256；确认 excluded；准备会话日志解码。
4. **S5/S6 结构轮**：先跑一个不依赖知识的生成（或 OFF 臂）验证写簿/回执/列保真/差异集；失败即停。
5. **S7 学习沉淀**：生成 → 评分端出 diff → 第二回合 capture；核对 CANDIDATE/个案 PROPOSED/审核面。
6. **S8 激活与次轮复用**：操作者验收（证据 spec）→ 发布指针 CAS（若有）→ 新 Run 快照对比 → `dm_dvp_reconcile` → 规则级 usage → 独立评分。
7. **S9 恢复/失败**：在真实宿主做 F5、重启、FAILED/UNKNOWN/取消/重试；记录返回码。
8. **S10 收尾**：USE 回归、结论口径、未验证项与数据边界登记。

**硬停止条件（任一即停，不得继续出“达标”结论）**

- S1 无真实 runId/固定快照，或 Run 创建失败关闭；
- `BOUNDARY_NOT_ENFORCED` 或母本读取帧 >0；
- 回执与最终文件不一致、义务列整列空；
- 候选未生成/CANDIDATE 被当 ACTIVE/模型自批；
- 次轮快照不含新知识却宣称“已复用”；
- `UNKNOWN` 未 reconcile 就开新 Run；
- 任何“合成/旧轮次/单测绿”被写成 SHC 业务验收。

---

## 六、未验证项与数据边界

- 本文未运行任何测试、未启动服务、未创建 Run、未读写知识库、未读 SHC 项目正文/凭据。
- 文中的“现有覆盖”是测试文件与源码的静态阅读；测试是否当前全绿、宿主是否按这些合同运行，均未验证。
- 所有失败处置以现场返回码/落盘文件为准；不得用本文的源码判断替代运行事实。
- 本文不构成任何 T/Qᴮ/Pᴬ 证据，不代签、不代批。
