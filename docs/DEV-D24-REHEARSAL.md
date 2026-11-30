# DEV-D24 · 稽查轨迹与临床验证彩排准备（S4 · 泳道 Q）

**文档性质声明（先读此段）**

本文件是 **彩排准备包（模板 + 字段映射 + 登记结构）**，**不是已执行结果、不是验证报告、不是放行依据**。全部彩排模板标注「模板，未执行」；全部登记记录为 `NOT_RUN`；字段映射仅为「架构要求 ↔ 控制面源码实际字段」的只读对照与缺口清单，**不代表任何缺口已修复、已合规或已通过验证**。任何 `PASS` 只能由执行人在受控环境实际运行后回填并通过机械校验；即使校验通过也只证明登记结构成立，不产生 QC/放行结论。

| 项目 | 值 |
|---|---|
| 文件编号 | DEV-D24（开发文档编号，非受控质量文件编号） |
| 版本 | v0.1 · 2026-11-26（准备包初稿） |
| 工单 | D24 · DP12/14 · S4 · Q 泳道 · 6 人日 · 依赖 D06 / D18 / D19 · P0 |
| 状态 | `DRAFT` — 模板与映射，未执行、未评审、未签署 |
| 上游口径 | [架构稿 §8.2 行 4 数据完整性与稽查轨迹](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#82-从规范到控制与验收证据) · [D06 RQ-08/RQ-21](DEV-D06-QA-TRACEABILITY.md)（稽查轨迹/审计反查 + `TH-xx`）· [D19 QC 程序](DEV-D19-QC-PROGRAM.md) · [试点验收 QC-01/02/03、RUN-02](ENTERPRISE-AGENT-PILOT-ACCEPTANCE.md#2-p0--试点放行门槛) |
| 产出目录 | `evidence/s4/`（`field-mapping.md`、`templates/`、`registry.schema.json`、`evidence-registry.sample.csv`、`README.md`） |
| 只读引用 | `packages/platform-control/src/store.ts`（表结构/审计）、`service.ts`/`runs.ts`（`store.audit` 调用）、`packages/platform-runtime/src/run.ts`（`RunSnapshot`）；`fixtures/s1-pilot/`（D13）、`fixtures/s1-qc/`（D19） |
| 下游使用 | D25（DVP 独立复核）、D30（预放行清单）、D31（Listing 换批复跑）、D36（QA 见证）、D37（独立 QC 签署）；S6 用锁定 RC **重跑**，不复用彩排为最终验收 |
| 不在本票范围 | 执行真实彩排、改动实现、改动夹具（D13/D19 只读）、启动服务、读取真实临床正文、修复映射缺口 |

---

## 0. 目的与边界

- **目的**：为 S4/S5 的稽查轨迹与临床验证彩排准备**可直接执行的步骤化模板**与**字段映射**，并为彩排结果准备**沿用 D18 s3 Schema 的登记结构**（加入抽样口径、评阅人、盲测访问记录等彩排专字段）。
- **不执行**：本票只准备模板与映射；真实彩排、目标环境、真实模型、真实资料均不在本票。
- **不冒充**：不把"模板存在""映射已完成"当作"彩排已做""审计已合规"。审计轨迹是否满足 GCP/E6(R3) 的实际签署归 QA/D36；D24 只提供准备素材。
- **依赖已完成**：D06（追溯矩阵）、D18（`evidence/s3` 证据骨架 + `check-evidence.mjs`）、D19（`fixtures/s1-qc` QC 程序与评分模板）。本票只引用，不改它们。

---

## 1. 稽查轨迹字段映射表（架构 §8.2 行 4 ↔ 控制面实际字段）

> 权威版本见 [`evidence/s4/field-mapping.md`](../evidence/s4/field-mapping.md)；下表为其摘要，逐行均给出**源码列名**或**「缺口」**标注。只读源码：`packages/platform-control/src/store.ts`（`CREATE TABLE` L666–1039）、`service.ts`/`runs.ts` 的 `store.audit(...)`、`packages/platform-runtime/src/run.ts`。

| # | 架构 §8.2 要求字段 | 控制面实际字段 / 源码位置（真实列名） | 状态 |
|---:|---|---|---|
| 1 | **主体（actor）** | `audit_events.actor`（L788）、`run_events.actor`（L701）、`work_drafts.actor_id`（L769）、`submissions.submitted_by`（L836）、`app_default_releases.updated_by`（L907） | 有落点 |
| 2 | **org** | `execution_domains.owner`（L810）、`RunRecord.knowledge.orgId`（run body）、`submissions.orgId`（body）；**`works`/`runs`/`audit_events` 无 `org` 列** | 部分落点（缺口 G1） |
| 3 | **项目** | `works.project_id`（L777）、`projects.project_id`（L757）、`project_workspaces.project_id`（L762）、审计 `RUN_KNOWLEDGE_BOUND` details `projectId`；`audit_events` 无 `project` 列（经 `runs.work_id→works.project_id` 反查） | 有落点（经关系） |
| 4 | **Work** | `runs.work_id`（L681）、`works.work_id`（L776）、审计 details `workId` | 有落点 |
| 5 | **Run** | `runs.run_id` PK（L680）；审计 `target = runId` | 有落点 |
| 6 | **release** | `runs.release_digest`/`app_id`/`app_version`（L684–686）、`app_releases.release_digest`（L670）、审计 details `releaseDigest` | 有落点 |
| 7 | **plan** | `runs.plan_digest`（L687）、审计 details `planDigest` | 有落点 |
| 8 | **执行域** | `execution_domains(domain_id,owner,state)`（L808）、`work_session_bindings.domain_id`（L820）、`submissions.domain_id`（L832）；**`runs`/`launch_attempts` 无 `domain_id`** | 部分落点（缺口 G2） |
| 9 | **epoch** | **无任何列**；仅 audit details 自由 JSON `bindingEpoch`（`RUN_KNOWLEDGE_BOUND` service.ts L2492、`RUN_KNOWLEDGE_BINDING_REVALIDATED` L3296）；`RunRecord.knowledge` 无 epoch | 无落点（缺口 G3） |
| 10 | **session 引用** | `work_session_bindings.session_id`（L821）、`run_interactions.session_id`（L718）、`submissions.session_id`（L833）、`RunRecord.result.sessionId`；**`runs` 无 `session_id` 列** | 部分落点（缺口 G4） |
| 11 | **幂等键** | **无 `idempotency_key` 列**；`idempotencyKey` 仅透传知识绑定 `planRunKnowledge()`（service.ts L563/592）不落库；去重靠 `dispatch_claims.run_id` 唯一（L869）、`runs_one_active_per_work`（L1038）、`run_interactions UNIQUE(run_id,request_id)`（L726）、`submissions UNIQUE(domain_id,session_id,request_id)`（L841） | 部分落点（缺口 G5） |
| 12 | **工件与知识修订** | 工件：`run_artifacts(run_id,name,digest,bytes,sealed_path,sealed_at)`（L704–714）、`delivery_packages.package_digest`（L935）；知识修订：`RunRecord.knowledge.records[].revision`（run body JSON）、审计 `RUN_KNOWLEDGE_BOUND` details `snapshotDigest/bindId/bindDigest` | 部分落点（缺口 G7） |

**统计（12 行）**：有落点 **6** 行（#1、#3、#4、#5、#6、#7）；部分落点 **5** 行（#2、#8、#10、#11、#12）；无落点 **1** 行（#9）。

### 1.1 缺口清单（7 条）

> 字段级缺口 = 上表「部分落点/无落点」的 6 行（G1–G5、G7）；结构级缺口 = 架构 §8.2 行 4「改动保留原值、改后值、时间、主体与理由」无标准化列（G6）。合计 **7 条**；其中 **G3 完全无落点**，其余为部分落点。

| 编号 | 字段 | 缺口性质 | 影响 |
|---|---|---|---|
| G1 | org | 部分落点 | `works/runs/audit_events` 无 org 列，跨租户审计须 join `execution_domains.owner` 或 body |
| G2 | 执行域 | 部分落点 | `runs`/`launch_attempts` 无 `domain_id`，Run↔域不可直接 join |
| G3 | epoch | **无落点** | 知识绑定 epoch 只在 `audit_events.details` 文本，不可稳定列查询 |
| G4 | session 引用 | 部分落点 | `runs` 无 `session_id`，须经 interaction/binding 反查 |
| G5 | 幂等键 | 部分落点 | 无 Run 级 `idempotency_key` 列；`idempotencyKey` 仅透传知识绑定 |
| G6 | 改动原值/改后值/理由 | 结构级部分落点 | `audit_events` 无标准化 `old_value/new_value/reason` 列；部分调用在 details 写 `{from,to}` 靠约定 |
| G7 | 知识修订 | 部分落点 | 修订仅存 run `body` JSON `records[].revision`，无独立列 |

> 关键轨迹**检索/导出**有落点：`auditList`/`auditRowsAfter`/`auditRowsForTarget`（store.ts L1166–1184）、`auditExport`（service.ts L3124，升序 JSONL + SHA-256 链，"完整性辅助非签名"）。原始记录可读/完整性：`Store.integrityCheck()`（L1056）；恢复证据归 D27/RUN-02。缺口修复属实现变更，**本票不实施**，须另立工单由对应泳道实施与再验。

---

## 2. 彩排模板（四份，均为「模板，未执行」）

四份模板位于 `evidence/s4/templates/`，逐条含「前置/引用夹具/步骤（动作·记录字段·预期·实测留空）/抽样口径/结论栏/边界」。夹具只读引用 D13 `fixtures/s1-pilot/` 与 D19 `fixtures/s1-qc/`，不含真实正文。

| 模板 | 覆盖用例 | 引用夹具 | 要点 |
|---|---|---|---|
| [`QC-01-dvp-rule-review.md`](../evidence/s4/templates/QC-01-dvp-rule-review.md) | QC-01（DVP 独立 QC） | `fixtures/s1-pilot/dvp/*`、`fixtures/s1-qc/templates/dvp-scoring-template.json`、`blind/*` | 关键规则 100% 全查；阶段 1 独立记录（不读盲测）→阶段 2 比对→阶段 3 三态汇总；`UNKNOWN/N/A/NOT_RUN` 不入分子 |
| [`QC-02-listing-rerun.md`](../evidence/s4/templates/QC-02-listing-rerun.md) | QC-02（Listing 独立 QC） | `fixtures/s1-pilot/listing/batch-A/B.csv`、`scenario-expectations.json`、`business-keys.json`、`fixtures/s1-qc/templates/listing-scoring-template.json` | 独立人员/环境/运行；A/B 双批 + 边界四例（BC-EMPTY/SINGLE/MISSING-KEY/SWAP）；旧批次不覆盖 |
| [`QC-03-no-inheritance.md`](../evidence/s4/templates/QC-03-no-inheritance.md) | QC-03（旧结论不继承） | `fixtures/s1-pilot/listing/batch-A→B` | 换批/重生成后旧结论不继承；当前交付不显示"已复核"；从工件摘要倒查输入/发布/运行/QC 四状态 |
| [`RUN-02-interruption-recovery.md`](../evidence/s4/templates/RUN-02-interruption-recovery.md) | RUN-02（中断恢复） | 控制面存储 `runs`/`launch_attempts`/`run_inputs`/`outbox_messages`（合成） | 中断 Worker/重启控制面：未证实结局保持 `UNKNOWN`、不自动重发、对账后处理、隔离恢复摘要一致 |

**共同纪律**：执行人/评阅人/生成角色分离；阈值 `TH-xx` 未签即 `NOT_RUN`；不把 `UNKNOWN`/`N/A`/`NOT_RUN` 折为通过；证据级别上限——QC-01/02/03 最高 `BUSINESS_QC_VERIFIED`，RUN-02 目标环境 `ENVIRONMENT_VERIFIED`，本机合成不得充当目标环境结论。

---

## 3. 登记表结构（沿用 s3 Schema + 彩排专字段）

`evidence/s4/registry.schema.json` 完整保留 [evidence/s3/registry.schema.json](../evidence/s3/registry.schema.json) 的基线字段与纪律（状态枚举、`PASS` 折算 `NOT_RUN`、证据级别下限、职责分离、`BLOCKED/NOT_RUN` 阻塞三要素、`N/A` 批准范围），新增彩排专字段：

- **抽样口径**：`samplingBasis`（抽样框/分层/种子/必跑场景）、`samplingBasisRef`（如 `fixtures/s1-pilot/blind/sampling-plan.json` seed、`TH-10`）。
- **评阅人**：`reviewerRole`（只写角色）、`reviewerIndependent`（是否独立于生成）。
- **盲测访问记录**：`blindAccessLogRef`（访问 `fixtures/s1-pilot/blind/` 的留痕引用）。
- 追溯辅助：`rehearsalType`（QC-01/02/03/RUN-02）、`templateRef`、`fixtureRefs`。

`evidence-registry.sample.csv`：s3 的 22 列 + 8 个彩排列 = **30 列**；4 行骨架（`EV-S4-0001..0004`，QC-01/02/03、RUN-02），全部 `NOT_RUN` / `NONE`，阻塞三要素已填（`blockedBy=本票仅准备模板`、`blockerOwner=Q 泳道…`、`blockerDue=S4-M2`）。基线列沿用 s3 纪律，故登记表可被 `check-evidence.mjs` 的解析器读取。

---

## 4. 验收自检（实际执行）

| 自检项 | 命令/方法 | 实际结果 |
|---|---|---|
| s3 校验器未被改动仍 21/21 | `node evidence/s3/check-evidence.mjs --self-test` | **`[self-test] 21/21 passed`** |
| 开发规范检查（本票新增文件） | `node scripts/check-development-standard.mjs` | **`DEVELOPMENT STANDARD CHECK PASSED`**（ratchet 23/23，无新增违规） |
| 字段映射表每行有源码列名或「缺口」 | 人工/结构核对 `field-mapping.md` | **12 行**，均有源码列名或「缺口」标注；缺口 **7 条**（G1–G7） |
| 登记表列结构一致 | 解析 `evidence-registry.sample.csv` | 表头 **30 列**与 schema 一致；4 行各 30 cells，无错位 |
| 未改实现/fixtures/s3 | 改动范围核对 | 仅新增 `docs/DEV-D24-REHEARSAL.md` 与 `evidence/s4/`；未提交/推送/切分支 |

> 说明：`check-development-standard` 输出中的 "exports 允许但不稳定的导入 67 处（不计失败；整改归属泳道 P）" 为既有基线，非本票新增；本票只新增文档与 evidence 文件。

---

## 5. 已知缺口与待办（不在本票自行补齐）

1. **映射缺口 G1–G7**：均为只读观察，修复属实现变更（加列/标准化 details schema/落 domain_id 等），须另立实现工单并由对应泳道实施与再验；本票不实施、不声称已修复。
2. **彩排未执行**：四份模板与登记表全部 `NOT_RUN`；真实彩排需在 S4/S5 窗口由 Q/B 泳道执行，S6 用锁定 RC **重跑**，不复用彩排为最终验收。
3. **阈值未签**：`TH-01…TH-10`、RUN-02 的 RTO/RPO 与对账时限均未签署；未签前对应判定为 `NOT_RUN`，不得填 `PASS`。
4. **无独立 s4 校验器**：本票沿用 s3 校验器（不改动）与字段纪律；如后续需机械校验彩排列，另立工具工单，不在本票扩实现。
5. **盲测访问记录为空**：`blindAccessLogRef` 需在评阅人访问 `fixtures/s1-pilot/blind/` 时按 D19 §3.5 / D13 `blind/access-log.md` 登记；模板阶段留空。

---

*本文件为 D24 彩排准备包，版本 v0.1 · 2026-11-26。全部为模板与映射，**不冒充已执行结果**。稽查/QC 结论以实际运行证据与 QA/D36 签署为准；实现缺口须另立工单修复与再验。*
