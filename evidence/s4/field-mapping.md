# D24 · 稽查轨迹字段映射表（架构 §8.2 行 4 ↔ 控制面 audit/store 实际字段）

> **性质：映射与缺口清单，非执行结果、非合规结论。** 本表逐项对照[架构评审稿 §8.2「数据完整性与稽查轨迹」](../../docs/DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#82-从规范到控制与验收证据)要求的必留字段，与控制面只读源码中的真实列名 / 键名，标出落点与缺口。**只读源码，不读真实临床正文、不启动服务、不改实现。**
>
> - 源码基准：`packages/platform-control/src/store.ts`（表结构，`CREATE TABLE` 于 L666–1039）、`service.ts` / `runs.ts` / `deliveries` 的 `store.audit(...)` 调用、`packages/platform-runtime/src/run.ts`（`RunSnapshot`）。
> - 对应需求：[D06 RQ-08](../../docs/DEV-D06-QA-TRACEABILITY.md)（数据完整性与稽查轨迹）、RQ-21（审计可反查）。
> - 状态口径：**有落点** = 有一等列或确定性键可查；**部分落点** = 只能经关系反查或存于 `body`/`details` 自由 JSON，无稳定列；**无落点（缺口）** = 无任何存储位。

## 1. 字段映射（12 行）

| # | 架构 §8.2 要求字段 | 控制面实际字段 / 源码位置 | 状态 | 说明 |
|---:|---|---|---|---|
| 1 | **主体（actor / 人员）** | `audit_events.actor TEXT NOT NULL`（store.ts L788）；`run_events.actor`（L701）；`work_drafts.actor_id`（L769）；`model_preferences.actor_id`（L804）；`submissions.submitted_by`（L836）；`app_default_releases.updated_by`（L907）。`store.audit(actor, …)`（L1151）逐条写入。 | 有落点 | 每条审计行都带 `actor`，可定位实际主体。 |
| 2 | **org（组织 / 租户）** | `execution_domains.owner`（L810，注释：所属组织或本地操作者身份）；`RunRecord.knowledge.orgId`（run `body` JSON，store.ts L164）；`submissions.orgId`（submission `body` JSON，L524）。**`works` / `runs` / `audit_events` 无 `org` 列。** | 部分落点（缺口 G1） | 仅能经执行域 owner 或 knowledge/submission 的 body 反推，无稳定 org 列。 |
| 3 | **项目（project）** | `works.project_id TEXT NOT NULL`（L777）；`projects.project_id`（L757）；`project_workspaces.project_id`（L762）；审计 `RUN_KNOWLEDGE_BOUND` details 含 `projectId`（service.ts L2487）。**`audit_events` 无 `project` 列，`RUN_CREATED` details 不含 projectId。** | 有落点（经关系） | 审计行需经 `runs.work_id → works.project_id` 反查；缺口 G8 仅为冗余便利，不影响可查性。 |
| 4 | **Work** | `runs.work_id TEXT`（L681）；`works.work_id`（L776）；审计 `RUN_CREATED` / `RUN_INPUT_FROZEN` details 含 `workId`（runs.ts L84、service.ts L2498）。 | 有落点 | — |
| 5 | **Run** | `runs.run_id TEXT PRIMARY KEY`（L680）；审计 `target = runId`（`store.audit(..., runId, ...)`）。 | 有落点 | — |
| 6 | **release** | `runs.release_digest` / `runs.app_id` / `runs.app_version`（L684–686）；`app_releases.release_digest`（L670）；审计 `RUN_CREATED` details `releaseDigest/appId/appVersion`（runs.ts L86–88）。 | 有落点 | — |
| 7 | **plan** | `runs.plan_digest TEXT NOT NULL`（L687）；审计 `RUN_CREATED` / `RUN_INPUT_FROZEN` details `planDigest`（runs.ts L88、service.ts L2504）。 | 有落点 | — |
| 8 | **执行域（execution domain）** | `execution_domains(domain_id, owner, state, body)`（L808–816）；`work_session_bindings.domain_id`（L820）；`submissions.domain_id`（L832）。**`runs` 与 `launch_attempts` 均无 `domain_id` 列**（attempt 仅有 `process_identity/process_mode/pid`，L752–753）。 | 部分落点（缺口 G2） | Run 与执行域无直接外键，需经 session 绑定或 submission 反查。 |
| 9 | **epoch（知识绑定 epoch）** | **无任何列。** 仅出现在审计 details 自由 JSON：`RUN_KNOWLEDGE_BOUND` details `bindingEpoch`（service.ts L2492）、`RUN_KNOWLEDGE_BINDING_REVALIDATED` details `bindingEpoch`（L3296）。`RunRecord.knowledge` 无 epoch 字段（L162–172 仅有 `boundAt/release.version`）。 | 无落点（缺口 G3） | epoch 只存在于 `audit_events.details` 文本，不可作稳定列查询。 |
| 10 | **session 引用** | `work_session_bindings.session_id`（L821）；`run_interactions.session_id`（L718）；`submissions.session_id`（L833）；`RunRecord.result.sessionId`（run body）。**`runs` 表无 `session_id` 列。** | 部分落点（缺口 G4） | Run→session 需经 interaction / 绑定表反查。 |
| 11 | **幂等键** | **无 `idempotency_key` 列。** Run 创建入参 `idempotencyKey` 仅透传给知识绑定 `planRunKnowledge()`（service.ts L563/592），不落库、不进 `RUN_CREATED` details。去重实际散落：`dispatch_claims.run_id` 唯一（L869）、唯一索引 `runs_one_active_per_work`（L1038）、`run_interactions UNIQUE(run_id,request_id)`（L726）、`submissions UNIQUE(domain_id,session_id,request_id)`（L841）、`knowledge_capture_outbox(kind,event_id)`（L874–877）。 | 部分落点（缺口 G5） | 无 Run 级一等幂等键；去重靠组合唯一约束，语义与"请求重试明确幂等键"未一一对应。 |
| 12 | **工件与知识修订** | 工件：`run_artifacts(run_id,name,digest,bytes,media_type,sealed_path,sealed_at,created_at)`（L704–714）、`delivery_packages.package_digest`（L935）。知识修订：`RunRecord.knowledge.records[].revision` 存于 run `body` JSON（store.ts L164–171）、`knowledge.snapshotDigest`；审计 `RUN_KNOWLEDGE_BOUND` details `snapshotDigest/bindId/bindDigest/total`（service.ts L2493–2494）。 | 部分落点（缺口 G7） | 工件修订有稳定列（`digest`）；知识修订仅存 run body JSON，无独立 revision 表/列。 |

**（跨字段）附加结构要求**（架构 §8.2 行 4 后半句「改动保留原值、改后值、时间、主体与理由」）：

| 附加要求 | 实际落点 | 状态 | 说明 |
|---|---|---|---|
| 原值 / 改后值 / 时间 / 主体 / 理由 | `audit_events` 有 `created_at`（时间）、`actor`（主体）、`action`、`target`、`details`（自由 JSON）。部分调用在 `details` 内写 `{from,to,revision}`（`RUN_*` 状态迁移 runs.ts L133、`WORK_ARCHIVED` works.ts L93、执行域健康 session-bindings.ts L96）。**无标准化 `old_value/new_value/reason` 列，无 `reason` 列。** | 部分落点（缺口 G6） | 改动前后值/理由只能靠约定俗成的 details 键，未标准化，不可强查询。 |
| 关键轨迹可检索、导出、按风险复核 | `Store.auditList` / `auditRowsAfter`（"可验证导出"）/ `auditRowsForTarget`（store.ts L1166–1184）；`PlatformControlService.auditExport`（service.ts L3124，升序 JSONL + SHA-256 链，"完整性辅助，非签名"）。 | 有落点 | 检索/导出有实现；复核范围与留存见 D27/D30。 |
| 原始记录可读、受控归档与恢复 | `Store.integrityCheck()`（store.ts L1056）；备份/恢复在 platform-control backup（见 RUN-02 / D27）。 | 有落点（恢复演练归 D27/RUN-02） | 结构级可读与完整性检查在位；目标环境恢复证据归 D27。 |

## 2. 缺口清单（7 条）

> 口径：**字段级缺口** = 第 1 节中标「部分落点」或「无落点」的行（G1–G5、G7 共 6 项）；**结构级缺口** = 跨字段附加要求（G6）。合计 **7 条缺口**；其中 **G3 为完全无落点**，其余为部分落点（存在但非一等列 / 仅自由 JSON）。

| 编号 | 字段 | 缺口性质 | 影响 | 建议方向（本票不实施） |
|---|---|---|---|---|
| G1 | org | 部分落点 | `works/runs/audit_events` 无 org 列，跨租户审计须 join `execution_domains.owner` 或 body | 审计行冗余 `org_id`，或建 `works→project→org` 稳定链 |
| G2 | 执行域 | 部分落点 | `runs`/`launch_attempts` 无 `domain_id`，Run↔域不可直接 join | Run 落库时冻结 `domain_id`（准入快照已是此语义） |
| G3 | epoch | **无落点** | 知识绑定 epoch 只在 details 文本，不可查、不可对账 | 知识绑定在 Run 上落一等 `binding_epoch` 列 |
| G4 | session 引用 | 部分落点 | `runs` 无 `session_id`，须经 interaction/binding 反查 | 主 session 引用落 Run 行或稳定视图 |
| G5 | 幂等键 | 部分落点 | 无 Run 级 `idempotency_key` 列；`idempotencyKey` 仅透传知识绑定 | `runs` 增 `idempotency_key` 并参与 `RUN_CREATED` 审计 |
| G6 | 改动原值/改后值/理由 | 结构级部分落点 | `audit_events` 无标准化 `old/new/reason`；`{from,to}` 靠约定 | 审计 details 标准化 schema，或增 `old_value/new_value/reason` 列 |
| G7 | 知识修订 | 部分落点 | 修订仅存 run `body` JSON `records[].revision`，无独立列 | 知识绑定修订表化，或提列到可查视图 |

> G8（审计行未冗余 projectId）列为**便利性备注**，因可经 `runs.work_id → works.project_id` 稳定反查，不计入缺口计数。

## 3. 结论

- 12 个必留字段中：**6 个有落点**（#1 主体、#3 项目、#4 Work、#5 Run、#6 release、#7 plan），**5 个部分落点**（#2 org、#8 执行域、#10 session、#11 幂等键、#12 工件与知识修订【工件有落点、知识部分】），**1 个无落点**（#9 epoch）。
- 另有 **1 项结构级缺口**（G6 改动原值/改后值/理由无标准化列）。
- **缺口共 7 条**（G1–G7）。全部为「映射观察」，**不代表已修复、已合规、或已通过任何验证**；修复属实现变更，须另立工单并由对应泳道实施与再验。

*D24 字段映射表 · v0.1 · 2026-11-26 · 模板与映射，未执行。*
