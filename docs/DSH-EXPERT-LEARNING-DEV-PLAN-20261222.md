# DSH 临床专家协作与经验学习整改｜详细开发计划与变更说明

- 版本：v1.0
- 日期：2026-12-22
- 状态：开发计划（PLANNED）。本文仅定义可拆票执行的工单、契约、验收与回退；不代表任何代码已修改、迁移已执行或门禁已运行。
- 关联文档：同目录姊妹文档 [整改说明 DSH-EXPERT-LEARNING-REMEDIATION-20261222](DSH-EXPERT-LEARNING-REMEDIATION-20261222.md)（编号与问题背景以该文为准；本文在其基础上补齐工程拆票）。
- 阅读约束：本文中凡标注「拟增」的模块、表、列、字段、错误码、开关名、接口均为计划新增，不是现有 API；未标注「拟增」的路径与行号为 2026-12-22 在仓库核对到的坐标，实施前必须重新核对最新代码与行号，禁止把计划写成现状、把未执行写成已执行。
- 边界：不修改 `upstream/`，不改权限，不自动提交/激活/改生产，不代签，不读取或写入真实业务数据与密钥。

## 1　目标、现状与基本原则

### 1.1 目标

在不破坏既有临床交付链路的前提下，把「专家协作 → 版本化交付 → 独立 QC → 正式评分与学习 → 受控知识沉淀与验证 → 可观测、可回退」建成可逐票实施、可正向与反向验收的工程闭环，让每一条分数、每一条学习记录、每一次专家意见都能追溯到权威回执与确切版本。

### 1.2 已知现状（只引用已核对事实）

| 项目 | 2026-12-22 已知事实 |
|---|---|
| 本机 DVP | 0.3.43 中心包；19 个不同角色均有指导语；10 个临床 v2 + 4 个临床 v1 + 5 个平台角色 |
| 学习轮 R13 | 0.3.41；7 步完成，8 条激活 |
| 生成轮 R14 | 0.3.42；生成 240min 后状态 PARTIAL（3 完成、3 运行、2 待）；整合与 QC 未开始仍被评分；不能跨版本对比；超时根因未证实 |
| 运行配置 | worker 超时 120min、并发 3；门禁 observe、自动整理关；在此配置下不能对超时归因 |
| 现有写簿保护 | 仅进程内按 baseDir 的 Map（`plugins/dm-dvp/src/index.ts:56`、`plugins/dm-dvp/src/index.ts:1783-1799`）；`plugins/dm-dvp/src/write.ts:670` 默认拒绝覆盖但保留 overwrite 选项；`plugins/dm-dvp/src/write.ts:971` 为临时文件 + rename；以上不等于跨进程锁，也没有持久化预留，不以此声称已发生过覆盖 |
| 既有实现阻断点（CR1-3/DEV1 答辩） | `scripts/lib/dvp-generation-round/formation.mjs:20` 的 `findLeadRunId` 在缺 lead 时回退占位 `'scoring'`；`packages/platform-control/src/delivery/versioned-delivery-adapter.ts:123`、`packages/platform-control/src/delivery/versioned-delivery-adapter.ts:159` 只按存活包取前驱、无前驱即落版本 1，撤回/替代后版本号可能回退到 1；这些实现点必须由本计划修正，不得把占位或缺证当正式输入，也不得把存活包版本号当稳定修订号 |

### 1.3 基本原则（所有工单共同遵守）

1. **先签发后拦截，避免断供**：实施顺序固定为 EL-01 → EL-03（最小存储、签发器）→ EL-02（隔离失败）→ EL-04 → EL-05 联合正式切换，编号不是执行顺序；无回执/无证据、sha skipped、runId 缺失或 `'scoring'` 占位不得进入正式评分与学习；影子运行或回滚期间不得据此放行旧件。
2. **权威源唯一**：正式评分、学习、展示只认权威 FinalReceipt（仅派生引用）与确切版本、实际摘要；禁止按存活包、文件名、目录名、最新时间、列表首条或版本号回退猜稿；sha256 仅作不可变属性，不替代修订号。
3. **失败不是成功**：失败、超时、PARTIAL、缺摘要、旧版本文件只进入诊断，不得进入正式评分或学习；保留诊断证据，不阻断留存；已授权用户仍可查看派生状态 PARTIAL_DRAFT 与缺项，不挡查看。
4. **版本不可原地覆盖**：主笔草稿一次成稿；修订在新路径物化新版本；修订号由控制面按 tenant+project+artifactId 单调分配、跨撤回/替代/失败永不复用；业务签发单独进行。
5. **权限在先**：岗位、机构、区域、项目身份由服务端冻结计划与绑定透传，不接受模型自报；检索、纠错、展示先鉴权。
6. **效果分层**：RETRIEVED、USED、ADOPTED、业务质量改善分别记录，不得互相等同；不强迫引用；纠错回执号只证明操作发生，不证明改善。
7. **兼容但不污染**：旧数据只读可追溯，不删旧库；新增列/表只增不删；不把 NULL 或未标注当成共享、授权或有效；污染样本按整簇阻断。
8. **大入口只接线**：`http.ts`、`worker.ts`、`plugins/*/src/index.ts`、`WorkbenchPage.tsx` 等入口只做参数校验、鉴权与调用编排，业务逻辑下沉到独立小模块，避免单文件膨胀。
9. **先评审后测试**：开发完成后由 clinical-dev-director 逐行审查真实新 diff（强制，不通过不得进入 QA）；QA 真测与重门禁全机串行，留存命令、退出码与输出证据。
10. **记录、资格与签发分离**：写账、QC、资格判定相互独立，FinalReceipt 只派生引用；资格在开始冻结、提交放行复验，旧/晚到结果只读；评论不自动学习，盲评集禁回流训练。

### 1.4 路径简写与标记

- PC = `packages/platform-control/src`；PK = `packages/platform-knowledge/src`；PR = `packages/platform-runtime/src`；PW = `packages/platform-workbench/src/client`
- G = `scripts/lib/dvp-generation-round`；L = `scripts/lib/dvp-learning-round`
- 「现有」= 当前仓库已有文件/函数/表/脚本；「拟增」= 本次必须新建并配套测试的模块/契约/表/开关/错误码。

---

## 2　总体设计、阶段、依赖与排期

### 2.1 统一主控设计

所有工单围绕一条主链组织，入口只接线，权威收口到 FinalReceipt 与受信服务端字段：

- **冻结（EL-01）**：任何复现与归因前先冻结应用、知识、岗位、模型、输入、队形与 run 级时间轴。
- **状态隔离（EL-02）**：正式评分/学习入口先验终态，非 COMPLETE 仅诊断、独立状态、非零退出，不删除诊断留存。
- **权威回执（EL-03）**：PC 的 delivery 与 PG 增量实现 FinalReceipt v1，生产者与消费者共用同一契约模块；CAS、幂等、写后崩溃对账、不可变版本、撤回。
- **协作链（EL-04）**：草稿一次 → 贡献引用确切版本 → 整合逐条理由处置 → 主笔新路径物化修订 → 独立 QC 复核确切版本，最多 2 轮修订升级，业务签发单独。
- **只认回执（EL-05）**：G/L 评分与学习两处复验同一权威 FinalReceipt 与实际摘要。
- **可靠调度（EL-06）**：降级无贡献不算满足，心跳与进展分开，重试/重启/死信与 outbox 续派不重复。
- **知识链（EL-07～EL-12）**：快照一致 → 受信岗位透传与检索网关 → DecisionEvidence v1 业务版本记账 → ExperiencePattern v1 安全结构 → 临床纠错捕获 → 学习验收与 ADR-0015 激活边界。
- **体验与扩展（EL-13～EL-16）**：工作台协作视图、edc-build、其余三插件、预登记评测与统计判定。
- **运营与验收（EL-17～EL-18）**：灰度/迁移/监控/回退演练，全站与插件真实运行、一次统一全量门禁、独立 QA 与人工签核。

### 2.2 阶段划分与依赖 DAG

| 阶段 | 工单 | 目标 | 进入条件 | 主要责任岗位 |
|---|---|---|---|---|
| P0 基线冻结与最小签发 | EL-01 → EL-03 | 可复现；最小回执存储与签发器先可用，避免先拦截导致断供 | 无（首批） | 架构、开发、QA |
| P1 状态隔离、协作与联合切换 | EL-03 → EL-02；EL-03 → EL-04；EL-02 + EL-04 → EL-05（与 EL-04 联合正式切换）；EL-03 → EL-06（EL-02 + EL-04 后） | 失败不评分/学习且不断供；交付、协作、评分、调度只认权威版本与回执 | EL-01、EL-03 完成；EL-02 完成前不得启用正式评分/学习阻断切换 | 架构、开发、开发总监、QA |
| P2 知识与学习链 | EL-07 → EL-08 → EL-09 → EL-10；EL-09 → EL-11；EL-05+09+10+11 → EL-12 | 受信检索、证据、模式、纠错与受控激活 | EL-01、EL-03；EL-07 可与 P1 并行 | 知识工程、架构、开发、临床审阅 |
| P3 体验、插件与评测 | EL-13（依赖 04/08/09/12）；EL-14、EL-15（依赖 04/07/08）；EL-16（依赖 03/05/09/10/12） | 用户可见、五插件对齐、可判定工程与临床效果 | 对应依赖通过单元与审查 | 产品、开发、统计审阅、QA |
| P4 灰度与验收 | EL-17（依赖 06/12/13/14/15/16）→ EL-18（依赖全部） | 可回退、可观测、可签核 | P0–P3 全部 PASS 且证据齐全 | 开发、QA、开发总监、临床专家（人签） |

依赖关系（箭头左项完成后右项才可进入验收；编号非执行顺序）：

```
EL-01 ──► EL-03 ──┬──► EL-02 ──┬──► EL-05（与 EL-04 联合正式切换）──► EL-16 ──┐
                   ├──► EL-04 ──┘        │                                   │
                   │                     └──► EL-06 ──► EL-17 ────────────────┼──► EL-18
                   └──► EL-07 ──► EL-08 ──► EL-09 ──┬──► EL-10 ──┐            │
                                            │        └──► EL-11 ──┴──► EL-12 ──┤
                                            │                                   │
                   EL-07 + EL-04 ──► EL-14 / EL-15 ────────────────────────────┤
                   EL-04 + EL-08 + EL-09 + EL-12 ──► EL-13 ────────────────────┘
```

说明：EL-03 先交付最小存储与签发器，EL-02 才在其后启用隔离，避免「先拦无回执导致断供」；EL-04 与 EL-05 联合正式切换（EL-02 就绪、EL-04 协作链就绪后一次切正式）；影子运行与回滚期间不得放行旧件进入正式。EL-16 依赖 EL-05 的正式评分与 EL-03/09/10/12 的版本化证据；EL-14/EL-15 不改 DVP 现有场景段，只按插件新增或扩展自己的清单与场景。

### 2.3 责任岗位与人日估算（粗估）

| 岗位/角色 | 承担范围 |
|---|---|
| clinical-product-lead | 需求口径、场景与负例清单、工作台文案与验收判据 |
| clinical-architect | 契约（FinalReceipt/DecisionEvidence/ExperiencePattern）、DAG 与跨服务边界评审 |
| clinical-developer | 各票实现、单测、失败注入、迁移脚本与自测证据 |
| clinical-dev-director | 每票 diff 与调用链逐行 Code Review（强制前置，不通过退回修复并复审） |
| clinical-qa | 独立复测、全站真测、重门禁串行执行与证据汇总 |
| clinical-knowledge-engineer | EL-07～EL-12 知识结构、安全约束与 ADR-0015 对齐 |
| clinical-reviewer-dmdbd / clinical-reviewer-medstat | EL-14～EL-16 的 DMB/D 统计与业务口径复核（工程侧复核，不替代人类医学统计与产品专家裁定） |
| 产品专家/临床专家（业务域，独立于 ZCode 研发团队） | 需求口径、临床意义（δ）与业务结果裁定、最终人工签核；不被研发团队角色的意见替代，不由执行者/QA/总监代签 |

**团队边界**：ZCode 研发团队（clinical-product-lead、clinical-architect、clinical-developer、clinical-dev-director、clinical-qa、clinical-knowledge-engineer、clinical-reviewer-*）是工程实现与工程审查角色，负责拆票、实现、独立审查、测试与证据；产品专家与临床专家是业务域裁定方，负责需求口径、临床意义阈值与最终签核。两者在每票同一 issue 上相互挑战、原人答辩、原提问人复核，流程见 6.5。

每票粗估人日（含开发与作者自测，不含评审、QA、人签与重门禁等待）：

| 工单 | 人日 | 工单 | 人日 | 工单 | 人日 |
|---|---|---|---|---|---|
| EL-01 | 2–3 | EL-07 | 2–3 | EL-13 | 3–4 |
| EL-02 | 2–3 | EL-08 | 4–5 | EL-14 | 2–3 |
| EL-03 | 5–7 | EL-09 | 3–4 | EL-15 | 3–4 |
| EL-04 | 5–7 | EL-10 | 3–4 | EL-16 | 5–6 |
| EL-05 | 3–4 | EL-11 | 3–4 | EL-17 | 2–3 |
| EL-06 | 4–6 | EL-12 | 3–4 | EL-18 | 3–5 |

**合计：57–79 人日**（开发实施口径；不含开发总监评审、独立 QA、业务评审、门禁串行等待与返工余量；EL-03 按 5–7、EL-04 按 5–7、EL-16 按 5–6 计）。

### 2.4 假设

1. 基线为 2026-12-22 可访问的当前工作区；实施前逐票核对行号与现有函数签名，不以旧行号直接下刀。
2. 1 人日 = 1 名熟悉仓库的工程师 6–8 小时净开发（含新增单测与本地失败注入），不含环境故障与外部审批。
3. 契约评审 0.5–1 天已含在 EL-01/EL-03/EL-10 内，不单列；每票须在开发总监审查通过后方可转 QA。
4. 本机留有 D 盘隔离 PG 可重置、可备份恢复；所有验证使用合成或脱敏数据，不接真实研究库与真实个人信息。
5. 重门禁（全量 verify、浏览器真测）同一时间只跑一份；同文件同一时间只有一个 writer/coder。
6. 日历工期假设 3–4 名开发并行、QA 与评审可排期，约 8–11 周（含串行门禁与返工余量）；若仅 1 名开发，按 57–79 人日顺延。
7. 不包含上游改造、pgvector 安装、外部 embedding/rerank 部署及 Phase 2 能力；知识混合检索与自动激活维持 ADR-0015 的 flag 默认关闭口径。

### 2.5 并行与同文件互斥

| 文件/目录（仓库相对） | 涉及工单 | 互斥规则 |
|---|---|---|
| `scripts/lib/dvp-generation-round/project.mjs` | EL-02、EL-05 | 串行：EL-02 完成并合入后 EL-05 才可改 |
| `scripts/lib/dvp-generation-round/formation.mjs` | EL-02 | EL-02 独占 |
| `scripts/lib/dvp-generation-round/goal.mjs` | EL-04 | EL-04 独占 |
| `scripts/lib/dvp-generation-round/scoring.mjs` | EL-05 | EL-05 独占 |
| `scripts/lib/dvp-learning-round/resolve.mjs` | EL-02、EL-05 | 串行：EL-02 → EL-05 |
| `scripts/lib/dvp-learning-round/project.mjs`、`goal.mjs` | EL-05 | EL-05 独占 |
| `scripts/lib/dvp-learning-round/acceptance.mjs` | EL-12 | EL-12 独占 |
| `scripts/lib/dvp-learning-round/driver.test.mjs` | EL-02、EL-12 | 串行且分开提交：EL-02 用例先合，EL-12 后加 |
| `scripts/lib/edc-learning-round/project.mjs`、`judgments.mjs`、`driver.test.mjs` | EL-12 | EL-12 独占 |
| `packages/platform-control/src/delivery/versioned-delivery-adapter.ts`、`handoff-service.ts` | EL-03 | EL-03 独占，EL-04 只读消费 |
| `packages/platform-control/src/scenarios/scenarios.v1.ts`、`plan-from-scenario.ts` | EL-04、EL-14、EL-15 | 以 EL-04 基线为先；插件只追加各自命名场景或独立新文件，同文件编辑串行 |
| `packages/platform-control/src/formation-executor/formation-executor.ts` | EL-04、EL-06 | 串行：EL-04 → EL-06（EL-04 结束时合入基线） |
| `packages/platform-control/src/worker.ts` | EL-06、EL-07 | 串行：EL-07（行 279、325 附近）先完成，EL-06（行 511 附近）后改 |
| `packages/platform-control/src/scheduler.ts`、`learning/review-job.ts`、`learning/knowledge-curation-job.ts` | EL-06 | EL-06 独占 |
| `packages/platform-runtime/src/formation/scheduling.ts` | EL-06 | EL-06 独占 |
| `packages/platform-runtime/src/plan.ts` | EL-07 | EL-07 独占 |
| `packages/platform-knowledge/src/cordis.ts`、`consume.ts`、`consume-plugin.ts` | EL-08 | EL-08 独占 |
| `packages/platform-knowledge/src/service.ts` | EL-08；EL-12 若触及须串行 | EL-12 默认不改此文件；确需修改激活路径时在 EL-08 后串行并复审 |
| `packages/platform-control/src/knowledge-binding.ts`、`knowledge-retrieval-gate.ts` | EL-08 | EL-08 独占 |
| `packages/platform-knowledge/src/feedback-ledger.ts`、`pg/store/core-crud.ts`、`pg/store/usage-facts.ts` | EL-09 | EL-09 独占 |
| `plugins/dm-dvp/src/index.ts`、`write.ts` | EL-04 | EL-04 独占；EL-09 只改 `feedback-writer.ts`，EL-10 不改插件入口 |
| `packages/platform-knowledge/src/safety.ts` | EL-10 | EL-10 独占 |
| `packages/platform-control/src/http.ts`、`learning/clinical-correction.ts`、`learning/knowledge-capture.ts` | EL-11 | EL-11 独占 |
| `plugins/dm-listing/src/index.ts`、`plugins/dm-participants/src/index.ts`、`plugins/dm-viz/src/index.ts`、`plugins/edc-build/src/index.ts` | EL-14、EL-15 | 四个插件互不重叠，可并行；共享场景文件按段锁 |
| `packages/platform-workbench/src/client/work-collab-panel.tsx` | EL-11 | EL-11 独占 |
| `packages/platform-workbench/src/client/WorkbenchPage.tsx`、`sidebar-nav.tsx` | EL-13 | EL-13 独占；与 EL-11 均须合并构建一次工作台 |
| `packages/platform-control/src/training/evaluation-set.ts`、`role-evaluation-service.ts`、`experiment-attribution.ts`、`scripts/lib/statistics/cluster-bootstrap.mjs`（拟增）及测试 | EL-16 | EL-16 独占，禁止与其他票并行改 |
| PG schema：`packages/platform-control/pg/schema-ladder.sql`、`control-schema.sql`、`packages/platform-knowledge/pg/schema-ladder.sql`、`knowledge-schema.sql`、`packages/platform-knowledge/src/pg/ensure-learning-role-columns.ts` | EL-03、04、06、09、11、12、17 | 设单一迁移序号锁：按票顺序串行追加，禁止并行编辑；EL-17 做最终一致性核对 |

### 2.6 首批执行顺序（可立即开工）

1. **第 1 批**：EL-01（1–2 人），2–3 人日；产出冻结清单与 R14 类超时可复现证据，不先定性根因。
2. **第 2 批**：EL-03 与 EL-07 并行（文件域互不重叠；EL-07 先于 EL-06 占用 `worker.ts`）。EL-03 本批必须按序完成并留存证据：① 迁移（expand：新表/列/索引）→ ② 在隔离环境**受控打开签发器**（拟增开关 `DELIVERY_FINAL_RECEIPT_V1` 默认关，打开前须满足迁移完成、对账器就绪、灰度配置齐备、隔离库就绪）→ ③ **同一隔离环境**验证可签发、可回读、同键冲突拒绝、跨租户/跨项目等边界负例全部通过。默认关不视为签发器可用；验证未通过不得进入后续准入。
3. **第 3 批（并行）**：EL-02 仅在 2.6 第 2 批隔离环境验证通过后准入（配置前置未满足不得开启隔离，避免「先拦无回执」断供）；EL-04（依赖 EL-03）、EL-08（依赖 EL-07）同步进行。EL-04 完成后开 EL-06；EL-08 完成后开 EL-09。
4. **第 4 批**：EL-04 与 EL-05 **联合正式切换**，前置为迁移完成、签发器受控开启且隔离验证通过、EL-02 准入、EL-04/05 联合演练通过（同时满足 EL-01/02/03/04 与配置前置）；任一前置未满足不得正式切流，只可影子/诊断。随后 EL-09、EL-10、EL-11、EL-12、EL-13～EL-16 按 2.2 依赖滚动排单；任何同文件冲突按 2.5 排队，不并行改同一文件。

---

## 3　工单明细（EL-01 ～ EL-18）

> 统一约定：每票的「改哪里」均区分现有与拟增；「验收」分正向（必须通过）与反向（必须拒绝/不得发生）；「失败回退」须给出具体开关、数据保留与恢复动作。每票完成后必须附 `git diff --stat`、命令与退出码、失败注入日志，并经 clinical-dev-director 审查；未附证据视为未完成。

### EL-01　冻结运行证据与 run 级时间轴（P0）

- **依赖**：无。
- **改哪里**：现有：`scripts/lib/dvp-generation-round/project.mjs`、`scripts/lib/dvp-generation-round/formation.mjs`、`scripts/lib/dvp-learning-round/resolve.mjs`、PC 运行记录/队形视图读取路径（实施时定位）。拟增：`scripts/lib/dvp-observation/run-freeze.mjs`（冻结采集、规范化 JSON、自摘要与比对）、`packages/platform-control/src/observation/run-freeze-route.ts`（只读查询接口，入口 `http.ts` 只接线），CLI 子命令 `--freeze-run`；冻结记录落盘到隔离目录且不写生产库。
- **怎么改**：一次冻结必须包含七个维度：应用（版本、提交标识、脏工作区标记）、知识（中心包 manifest 摘要与角色指引摘要）、岗位（冻结计划中的角色/岗位绑定、指导语摘要）、模型（模型标识与策略版本，不记录密钥）、输入（输入文件与参数摘要）、队形（steps、roleId、state、runId、lastReason）、run 级时间轴（run 开始、每步开始/结束/终态、worker 超时与并发配置、门禁/自动整理开关）。按规范 JSON 排序后计算 sha256，写入不可变文件；再次冻结同输入须得同摘要。对 R14 类 240min 超时只做复现与证据冻结，不在本票给根因结论。
- **正向验收**：给定同一冻结输入连续两次采集，摘要一致且七维字段齐全；R14 类数据可离线加载，时间轴显示已完成/运行/待步与最后可用时间；缺失字段显式为 `null` 并带原因码，而非省略或补默认值。
- **反向验收**：输入被截断/篡改、指导语与知识包摘要不一致、模型标识缺失时冻结失败并返回非零退出与 `FREEZE_INCOMPLETE`（拟增），不得生成「可用」冻结包；不得把旧文件修改时间当版本证据。
- **失败回退**：拟增开关 `DVP_RUN_FREEZE`（默认关）；关闭后回到只读采集前的行为，不影响现有生成与评分；已落盘冻结包只读保留，不删除。
- **人日**：2–3。

### EL-02　非正式终态隔离与退出码（P0）

- **依赖**：EL-01、EL-03（必须先完成迁移、受控打开签发器，并在同一隔离环境通过签发/回读/冲突/跨界负例，之后本票才准入；避免「先拦无回执」造成断供）。准入以 EL-03 隔离验证证据为准，不以代码合入为准。
- **改哪里**：现有：`scripts/lib/dvp-generation-round/project.mjs:167`（生成件存在性判定与失败码汇合处）、`scripts/lib/dvp-generation-round/formation.mjs:132`（lead runId 缺失时跳过校验的分支）、`scripts/lib/dvp-generation-round/formation.mjs:20`（`findLeadRunId` 在缺 lead 时返回占位 `'scoring'`）、`scripts/lib/dvp-learning-round/resolve.mjs:48`（学习输入解析）。拟增：`scripts/lib/dvp-generation-round/terminal-state.mjs`（统一终态分类：COMPLETE / FAILED / TIMEOUT / PARTIAL / MISSING_DIGEST / STALE_ARTIFACT 与退出码映射）、`scripts/lib/dvp-learning-round/formal-input-guard.mjs`（学习入口同口径守卫）。
- **怎么改**：正式评分与学习入口先读取 EL-01 冻结包、EL-03 权威 FinalReceipt 与终态清单：仅存在权威回执、COMPLETE 且摘要校验通过才可进入正式分数/学习；无回执/无证据、sha skipped、runId 缺失或 `'scoring'` 占位、失败/超时/PARTIAL/缺摘要/旧版本文件一律只进入诊断，保留原始工件与日志，出口非零且不产出正式分数、不产生学习候选。修正 `findLeadRunId` 不再回退字符串 `'scoring'`，改为返回空值/带类型结果并由调用方拒绝；修正 `project.mjs` 中「仅检查 generatedProduced 存在」的路径，使超时/PARTIAL/队形失败不再落入后续正常评分；修正 `formation.mjs` 中 LEAD_RUN_MISSING 的 skipped 语义，使 skipped 不得被当作 sha 匹配通过；学习解析不得因文件存在或目录符合就接纳。本票不得先于 EL-03 的受控签发与隔离验证启用；配置前置（迁移完成、签发器打开且验证通过、对账器就绪）未全满足时保持未启用状态，正常回执供给以 EL-03 验证结果为准。
- **正向验收**：注入 COMPLETE 且带权威回执的固定样例，输出与冻结基线一致且仍走成功路径；注入无回执、TIMEOUT、PARTIAL、缺 lead 摘要、`'scoring'` 占位 runId、旧版本文件各类样例，各自得到明确独立状态、非零退出码、诊断文件完整落盘且无正式分数/学习记录。
- **反向验收**：不得出现「PARTIAL 仍打分」「无回执仍评分/学习」「skipped 当作 checked」「无 leadRunId 回退到 scoring 继续」「旧件被放行」；不得为通过测试而删改既有 COMPLETE 样例的期望值；诊断留存不得被清理逻辑误删；影子运行与回滚不得成为放行旧件的通道。
- **失败回退**：正式链「无权威回执、非 COMPLETE 不算成功」为硬规则，不设绕过开关；如新诊断输出格式或已准入隔离逻辑异常，仅回退诊断展示/停正式消费并保留诊断只读，硬规则保留；回滚不得放宽旧件、不得让旧件重新取得正式资格；原有诊断记录保留。
- **人日**：2–3。

### EL-03　FinalReceipt v1、修订分配与交付记账（P0）

- **依赖**：EL-01；为 EL-02/EL-04/EL-05/EL-06 前置的最小存储与签发器。**启用闸门**：先迁移（expand 新表/列/索引）→ 受控打开签发器（`DELIVERY_FINAL_RECEIPT_V1` 默认关，配置前置：迁移完成、对账器就绪、灰度配置齐备）→ 在同一隔离环境完成可签发、可回读、同键冲突与跨租户/跨项目等边界负例通过 → 才允许 EL-02 准入 → 才允许 EL-04/EL-05 联合正式切换；配置前置未满足不得正式切流。
- **改哪里**：现有：`packages/platform-control/src/delivery/versioned-delivery-adapter.ts:116`、`packages/platform-control/src/delivery/versioned-delivery-adapter.ts:123`、`packages/platform-control/src/delivery/versioned-delivery-adapter.ts:159`、`packages/platform-control/src/delivery/handoff-service.ts:226`；现有 PG 文件 `packages/platform-control/pg/schema-ladder.sql`、`packages/platform-control/pg/control-schema.sql`（实施时按当前最新序号追加）。拟增：`packages/platform-control/src/delivery/final-receipt.ts`（FinalReceipt v1 类型、校验、规范化摘要、状态机；生产者与消费者共用，禁止各处私自定义）、`packages/platform-control/src/delivery/revision-allocator.ts`（原子单调修订分配与资格）、`packages/platform-control/src/delivery/provenance-check.ts`（来源链、授权范围/用途与消费者校验）、`packages/platform-control/src/delivery/receipt-reconciler.ts`（重启对账）、PG 增量表 `delivery_revision_allocations`、`delivery_eligibility`、`delivery_final_receipts`、`delivery_outbox`（唯一索引与状态列）。
- **怎么改**：
  1. **身份与单调修订**：身份/唯一键严格为 `(tenantId, projectId, artifactId, revision)`，四列共同唯一；`producerRunId`、`formationId`、`reviewAttemptId`、快照摘要、授权范围（org/region/project/用途）只作关联与校验字段，**不进入唯一键**；`consumerRunId` 不属于身份，也不进唯一键。控制面原子分配 `revision`，跨撤回/替代/失败仍单调递增、永不复用，不依赖 `livePackages` 或文件名；修正 `versioned-delivery-adapter.ts` 中 `isLivePackage` 与 `planSeal` 无前驱落版本 1 的逻辑，版本号不得因撤回/替代回退到 1；`artifact.sha256` 仅是不可变属性，不替代修订号；撤回/替代写新状态事件（previousState、原因、操作者、时间），不物理删除。
  2. **记录、QC、资格独立，回执只派生**：写账、QC 报告与放行资格独立存储与判定；FinalReceipt 只派生引用当前有效版本与摘要，不让回执成为修订/资格的唯一来源。签发一次：同一幂等键且内容相同返回同一回执；同键不同内容返回 `ISSUANCE_CONFLICT`（拟增）拒绝。相同提交的幂等重放返回原 revision 与原回执；新的整合提交即使内容无变化，也必须分配新 revision 与独立路径、可同摘要但必须新 QC 与新回执，禁止重用旧版本。
  3. **资格冻结与复验**：资格开始时冻结、提交与放行时复验，必须当前有效且与快照一致，否则拒绝；旧判定只留痕并另开 `reviewAttempt`；已发回执后旧工件失去新的放行资格，只能另建新 revision 重审。
  4. **学习/评测消费与来源链校验（消除异 run 一概拒绝）**：学习/评测的 `consumerRunId` 可以与 `producerRunId` 不同，但必须同时满足：授权上下文明确允许该消费者/用途；沿来源链准确校验生产者（producerRunId/formationId/reviewAttemptId 与快照摘要）、确切版本（artifactId+revision+sha256）与用途（评测/学习/评分）一致；任一链条断裂或伪造来源、跨租户/跨项目、未授权消费时拒绝。已批准的脱敏知识跨项目迁移使用独立迁移记录与迁移标记，与原件分开存储、保留溯源，不因迁移扩大原件授权范围或把迁移副本当成原件/共享；未批准不得迁移或跨项目引用。
  5. **PG 租约围栏与崩溃**：写入采用 PG 租约围栏 `fenceToken` + 私有 attempt 暂存 + CAS 发布引用，旧写者与离线写一律拒绝；回执落账遵循临时写入 → 校验摘要 → 原子 rename 到版本路径 → 控制库同事务写回执与 outbox（含 CAS）；写后崩溃由 reconciler 回收：仅在可信摘要相同确为同一写事实时补记写账事实，**不补签**；摘要不明则标 `WRITE_RECONCILE_UNCERTAIN` 隔离，不覆盖目标。
- **正向验收**：同一幂等键重复调用返回同一 revision 与同一回执且数据库仅一行；跨撤回/替代/失败连续提交修订号严格单调、不复用、不回 1；两个并发写者争同一版本仅一个成功，旧 fenceToken 写者被拒；在写文件后、写账前杀进程，重启仅同一可信摘要补记写事实且不补签回执；新整合提交同内容仍得到新 revision/独立路径/新 QC/新回执；资格在提交和放行时有效且快照一致才放行；消费端对 ACTIVE 且摘要匹配的回执放行；**授权且来源链完整的评测/学习 consumerRunId ≠ producerRunId 可通过**；已批准脱敏知识跨项目迁移以独立记录通过且原件保持独立。
- **反向验收**：版本 CAS 过期、身份/唯一键或 schemaVersion 不符、摘要被篡改、回执已撤回/替代、同键不同内容、资格过期或与快照不一致、旧写者/离线写、已发回执旧件再次申请放行、新整合提交复用旧 revision/旧 QC/旧回执时一律拒绝（`FINAL_RECEIPT_INVALID`、`FINAL_RECEIPT_CONFLICT`、`ISSUANCE_CONFLICT`、`ELIGIBILITY_FROZEN`、`FENCE_STALE_WRITE_REJECTED` 等拟增）；**伪造 producerRunId/formationId/reviewAttemptId、跨租户/跨项目、未授权 consumerRunId、来源链或快照不符、未经批准跨项目迁移或把迁移副本当原件时拒绝**；不得把合法异 run 消费一概拒绝，也不得放行无授权异 run；禁止用存活包、目录最新文件或文件名替代权威修订；禁止删表或物理删回执。
- **失败回退**：拟增开关 `DELIVERY_FINAL_RECEIPT_V1`（默认关）。默认关时只完成迁移与测试，不启用签发与消费；受控打开须在隔离环境完成前置配置与负例验证，回滚时停止正式消费与出箱派发、保留诊断只读、不放宽旧件（影子运行/回滚期间不得重新放行旧件），旧交付路径只可诊断；新增表与回执数据只读保留，不回填为空值、不以 NULL 代表状态；恢复时先对账未决 outbox 与租约，重新验证签发/回读/冲突/边界负例后再开消费。
- **人日**：5–7。

### EL-04　主笔草稿、贡献、整合、修订物化与独立 QC（P0）

- **依赖**：EL-03。
- **改哪里**：现有：`packages/platform-control/src/scenarios/scenarios.v1.ts:166-208`、`packages/platform-control/src/scenarios/plan-from-scenario.ts:92`、`packages/platform-control/src/formation-executor/formation-executor.ts`（起草与协作编排处，实施时核对具体函数）、`scripts/lib/dvp-generation-round/goal.mjs:35`、`plugins/dm-dvp/src/index.ts:1783-1799`（写前查重与占位）、`plugins/dm-dvp/src/write.ts:670`（覆盖判定）、`plugins/dm-dvp/src/write.ts:971`（临时文件 + rename）。拟增：`packages/platform-control/src/collaboration/revision-service.ts`（草稿/贡献/整合/修订/QC 的状态机与回执绑定）、`packages/platform-control/src/collaboration/write-reservation.ts`（持久化预留与租约对账）、`packages/platform-control/src/collaboration/partial-draft-view.ts`（PARTIAL_DRAFT 派生视图与缺项清单）、PG 增量表 `collaboration_revisions`、`write_reservations`、`review_attempts`；`plugins/dm-dvp` 写簿入口新增正式链模式判定（拟增参数 `formalChain`，默认关）。
- **怎么改**：流程固定为：① 主笔只写草稿一次，绑定 FinalReceipt v1（draft）与确切路径；② 贡献者提交意见时引用确切 artifact 版本/sha256 与角色（服务端受信值），不接受指向「最新」或不带版本的引用；③ 整合者对每条贡献给出 accept/reject/defer 与理由码，形成新的整合提交——即使内容无变化也按 EL-03 分配新 revision 与独立路径、可同摘要但必须新 QC 与新回执，不重用旧版；④ 主笔复用现有 `dvp.revise`（实施前核对现有参数与输出契约）在新版本目录物化修订，禁止在旧 baseDir 原地覆盖；⑤ 独立 QC 对确切版本（revision + sha256 + receiptId）复核，输出新 QC 回执；⑥ 最多 2 轮自动「修订 → 复核」，耗尽后交项目负责人与授权 QC 处置（不自动无限修订）；⑦ 业务签发单独票据/动作，不与 QC 合并。
- **派生态与受控接管**：授权用户可查看派生的 `PARTIAL_DRAFT`（未 QC、缺项清单、最后进展、已有哪些回执）且不挡查看、不被当成可提交放行的正式件；授权用户可对缺项发起纠错并由受控接管开启新 `reviewAttempt`（新 attempt 使用新暂存与新预留，不复用旧写权）；旧 attempt/旧判定只留痕。
- **并发与重启硬要求（补充口径）**：现有 `writtenWorkbooks` 是进程内按 baseDir 的 Map（`plugins/dm-dvp/src/index.ts:56`），`write.ts` 默认拒绝覆盖但允许调用方传 overwrite（`plugins/dm-dvp/src/write.ts:670`），落盘为临时文件 + rename（`plugins/dm-dvp/src/write.ts:971`）；它既不是跨进程锁，也不是持久化预留，本票不声称已发生覆盖。正式链必须：禁止 overwrite（正式模式拒绝 `overwrite:true` 与任何覆盖语义）；按修订隔离 baseDir（如 `workspace/<runId>/revisions/<rev>/`，切换修订必须换目录）；写入前取 PG 租约围栏 `fenceToken` 并持久化 `write_reservations`（幂等键、目标相对路径、owner/租约、fenceToken、预期摘要、状态），再在私有 attempt 暂存区写盘，校验后 CAS 发布引用；进程内 Map 仅作同进程快速拒绝，不作为权威；多进程并发由持久化唯一约束与 CAS 保证只有一个成功；崩溃重启后对账：目标摘要等于可信预留摘要→仅补记写账事实（不补签）；目标不存在→释放或置 FAILED；不一致或状态不明→隔离并标 `WRITE_RECONCILE_UNCERTAIN`，不覆盖、不自动重试写同一路径；旧 fenceToken 写者与离线写一律拒绝。
- **正向验收**：单草稿→多贡献→整合→修订→QC 全链生成连续回执，每条贡献可对应接受/拒绝/延后与理由；相同提交幂等重放返回原 revision/原回执，新整合提交即使内容相同也生成新 revision/独立路径/新 QC/新回执；同一 run 多进程并发写同一草稿仅一成功；在临时文件 rename 之后、记账之前 kill 进程，重启仅同摘要补记写事实、无二次改写且不补签；QC 报告绑定 exact revision 与 sha256；两轮自动修订耗尽进入项目负责人+授权 QC 处置、不再自动开第三轮；授权用户可见 PARTIAL_DRAFT 与缺项并可受控接管新 attempt。
- **反向验收**：正式链传 `overwrite:true` 必须被拒并返回 `REVISION_OVERWRITE_FORBIDDEN`（拟增）；并发第二写者返回 `WRITE_RESERVED`（拟增）；旧 fenceToken 写入返回 `FENCE_STALE_WRITE_REJECTED`（拟增）；贡献引用旧版本、缺理由、角色与冻结计划不符被拒；QC 针对旧版本或摘要不符被拒；同一 baseDir 内出现新修订物化被拒；已发回执旧件再申请放行被拒，只能新建 revision 重审；不得把进程内 Map 当跨进程锁；不得把「默认不覆盖」说成「已阻断并发」；`PARTIAL_DRAFT` 不得显示为已通过或参与评分。
- **失败回退**：拟增开关 `COLLAB_REVISION_FLOW`（默认关）；关闭后回到旧单 run 路径，新表与新目录只读保留不删；影子/回滚期间不得放行旧件；本次新增的正式链禁 overwrite、租约围栏与持久化预留校验在开关关闭时不生效，但不得改写或删除已产生的草稿/修订/QC 文件。回退前先对账所有 `writing` 预留与租约并记录结果。
- **人日**：5–7。

### EL-05　正式评分与学习只认权威回执与实际摘要（P0，与 EL-04 联合正式切换）

- **依赖**：EL-01、EL-02、EL-03、EL-04；切换前置：迁移完成、签发器受控打开且隔离验证通过、EL-02 已准入、EL-04/05 联合演练通过，配置前置未全满足不得正式切流。
- **改哪里**：现有：`scripts/lib/dvp-generation-round/scoring.mjs:106`、`scripts/lib/dvp-generation-round/project.mjs`、`scripts/lib/dvp-learning-round/resolve.mjs`、`scripts/lib/dvp-learning-round/project.mjs`、`scripts/lib/dvp-learning-round/goal.mjs`。拟增：`scripts/lib/dvp-generation-round/authoritative-artifact.mjs` 与 `scripts/lib/dvp-learning-round/authoritative-artifact.mjs`（或共用模块，二选一避免重复实现）负责解析最终版本路径、读取回执、复验实际 sha256、修订与撤回状态，并调用来源链校验。
- **怎么改**：评分与学习两个入口分别调用同一复验逻辑：① 读取 FinalReceipt v1（final/QA 通过且 ACTIVE、对应 revision 当前有效）；② 重新计算磁盘文件 sha256 与回执一致；③ 沿来源链校验身份 `(tenantId, projectId, artifactId, revision)`、生产者（producerRunId/formationId/reviewAttemptId 与快照）、版本与用途；学习/评测的 `consumerRunId` 可与 `producerRunId` 不同，但必须有授权且来源链、授权范围、快照与用途一致，**不得对异 run 一概拒绝，也不得放过伪造来源/跨租户跨项目/未授权消费**；④ 核对资格在提交与放行复验时有效且与快照一致、版本未被撤回/替代；⑤ 缺任一项即终止正式评分/学习并输出对应错误码，仅可进入诊断。已批准脱敏知识跨项目迁移按独立迁移记录与迁移标记校验，与原件分开，不把迁移副本当原件。彻底去掉按目录扫描挑文件、按文件名含 final、按最新 mtime、按列表首条选择稿件及按存活包/文件名推版本号的逻辑。**联合切换**：EL-04 与 EL-05 就绪、EL-03 受控签发验证通过、EL-02 准入完成并联合演练通过且配置前置齐备后，一次切正式；前置未满足不得正式切流，切换前为影子模式（只记录差异、不发布正式分数/学习、不放行旧件）；切换失败或回滚时停止正式消费，旧路径仅用于诊断并保留诊断只读，不得据此发布正式分数、学习或激活旧件。跨版本对比必须携带冻结版本标识；版本不同输出 `INCOMPARABLE_VERSION`（拟增），不得给出数值差。
- **正向验收**：固定回执 + 文件摘要一致样例评分/学习输出与既有基线一致；新整合提交同内容但新 revision/新 QC/新回执可正常进入正式；授权且来源链完整的评测/学习 `consumerRunId != producerRunId` 正常通过；已批准脱敏知识跨项目迁移以独立迁移记录通过且不影响原件；目录内额外放入更新的干扰文件不影响选中版本；同版本内对比可计算；撤回或旧件被拒。
- **反向验收**：无回执/回执缺失、文件被改、摘要不符、伪造 producerRunId/formationId/reviewAttemptId、跨租户/跨项目、未授权 consumerRunId、回执已撤回/替代、资格冻结复验失败、sha skipped、runId 为 `'scoring'` 占位、未经批准跨项目迁移或把迁移副本当原件时均非零退出且 `ARTIFACT_DIGEST_MISMATCH` / `FINAL_RECEIPT_INVALID` / `ELIGIBILITY_FROZEN` 等明确报错，且没有分数与学习记录；影子或回滚期间不得放行旧件；不得把合法异 run 消费错误拒绝；跨版本对比不得给出「提升/下降」结论。
- **失败回退**：拟增开关 `SCORING_RECEIPT_AUTHORITY`（默认关）；上线前先影子双跑（新路径只诊断、不发布），前置满足且 EL-04/EL-05 联合演练通过后一次切换。故障时关闭开关停止正式消费、旧读路径仅用于诊断并保留诊断只读，不得用旧路径发布正式分数、学习或激活，不放宽旧件；回执与诊断记录保留。
- **人日**：3–4。

### EL-06　调度、降级、心跳与进展、重试、死信与 outbox 续派（P0）

- **依赖**：EL-02、EL-03、EL-04（`formation-executor.ts` 先合入 EL-04 基线；EL-05 联合正式切换前不得派发正式学习/整理任务）。
- **改哪里**：现有：`packages/platform-control/src/formation-executor/formation-executor.ts:334`、`packages/platform-runtime/src/formation/scheduling.ts:39`、`packages/platform-control/src/scheduler.ts:79`、`packages/platform-control/src/worker.ts:511`、`packages/platform-control/src/learning/review-job.ts:218`、`packages/platform-control/src/learning/knowledge-curation-job.ts:475`。拟增：`packages/platform-control/src/scheduling/progress-lease.ts`（步骤进展快照、心跳与租约分离）、`packages/platform-control/src/scheduling/dead-letter.ts`（死信记录与重放接口，仅供受控人工触发）；PG 增量表 `scheduler_job_attempts`（或等价扩展，实施时按现有表核对）。
- **怎么改**：把「心跳」与「有效进展」拆成两个字段/事件：心跳只表示 worker 存活，不推进步骤；进展必须带步骤版本号/产物摘要/贡献计数中的可验证变化。步骤终态增加 DEGRADED（无贡献或贡献全部超时/失败）；降级步骤不得计入「满足」。重试采用有界退避并保留尝试记录；worker 重启后按租约与幂等键恢复，过期租约回收；超过上限进死信并带原因码；提交死信需人工批准，不自动无限重试。对已有 outbox：派发前按事件幂等键查询是否已派/已记账，续派只补未完成事件，不得重复生成 run 或重复通知；worker 推进行末状态时以 CAS/租约纪元拒绝旧 worker 的迟到回报。门禁为 observe、自动整理关闭时，本票不得新增自动整理或自动学习触发。
- **正向验收**：注入「无贡献/贡献全失败」步骤，终态为 DEGRADED 且不计满足；worker 被杀后心跳停止但进展保持原值，租约过期被新 worker 接管一次；同一 outbox 事件重放两次只产生一次副作用；失败重试有次数上限与死信记录；重启后未完成步骤继续且不重复派 run。
- **反向验收**：心跳更新不得被当作进展；旧租约持有者迟到写入被拒；同一幂等键第二次派发被抑制并记录 `OUTBOX_DUPLICATE_SUPPRESSED`（拟增）；门禁 observe/自动整理关时不得启动整理任务或写入知识库；死信不得被自动重放。
- **失败回退**：拟增开关 `SCHEDULER_PROGRESS_V2`（默认关）；关闭后新调度逻辑停用、旧调度继续，已写尝试/死信/outbox 只读保留；回退前对在途租约执行一次对账并记录；不得删除未完成事件或死信。
- **人日**：4–6。

### EL-07　中心知识包、部署清单、运行时计划与角色指引快照一致（P1）

- **依赖**：EL-01。
- **改哪里**：现有：`packages/platform-knowledge/knowledge/manifest.json`、`scripts/workbench-deployment.cjs:400`、`packages/platform-control/src/release-manifest.ts:205`、`packages/platform-runtime/src/plan.ts:197`、`packages/platform-control/src/worker.ts:279`、`packages/platform-control/src/worker.ts:325`。拟增：共用快照校验模块（如 `packages/platform-runtime/src/knowledge/guidance-snapshot.ts` 供 plan/worker 共用，实施时按包边界定位置）、独立“角色要求 vs 实际出场”清单结构（随冻结计划输出，不改上游）。
- **怎么改**：把「中心知识包 manifest → 部署脚本 → 控制面发布清单 → 运行时计划 → worker 执行」每一跳的 role 指导语与知识包摘要纳入同一次快照校验：每一跳只传递并核对摘要，不在中途重算或省略；部署时记录快照声明；运行时计划同时记录「场景职责清单要求的角色」与「冻结队形实际出场的角色」，两者分字段保存并可比对，角色要求不等于实际出场；缺少指导语或摘要不一致时阻断该 run 派发，不回退到旧默认指导语。不改 `upstream/`。
- **正向验收**：固定夹具贯通五跳后摘要与角色清单逐项一致；计划/worker 输出中 requiredRoles 与 actualRoles 分开可见；冻结角色全部有指导语时校验通过。
- **反向验收**：篡改 manifest、部署脚本省略某角色、发布清单与知识包版本错配、某角色被要求但未实际出场、某出场角色缺指导语时均阻断，返回 `GUIDANCE_SNAPSHOT_MISMATCH`（拟增）且不派发；不得静默补默认指导语。
- **失败回退**：拟增开关 `GUIDANCE_DIGEST_STRICT`（默认关，灰度后开）；关闭时只记录差异不阻断，但记录必须保留；发布失败回退到上一份发布清单指针，不回删知识数据；worker 回退到上一构建版本，保留现场快照。
- **人日**：2–3。

### EL-08　受信岗位透传、检索网关与零命中/错误区分（P1）

- **依赖**：EL-07。
- **改哪里**：现有：`packages/platform-knowledge/src/cordis.ts:1437`、`packages/platform-knowledge/src/cordis.ts:1484`、`packages/platform-knowledge/src/consume.ts:238`、`packages/platform-knowledge/src/consume-plugin.ts:57`、`packages/platform-knowledge/src/service.ts:1778`、`packages/platform-knowledge/src/service.ts:2725`、`packages/platform-control/src/knowledge-binding.ts:366`、`packages/platform-control/src/knowledge-retrieval-gate.ts:104`。拟增：`packages/platform-knowledge/src/retrieval/trusted-role.ts`（受信岗位上下文解析与拒绝模型自报）、`packages/platform-knowledge/src/retrieval/outcome-codes.ts`（零命中/错误/拒绝分类），以及控制面绑定传递字段的兼容校验。
- **怎么改**：调用上下文中的机构、区域、项目、场景、EDC 修订集合、岗位由控制面冻结计划/绑定与鉴权主体生成并随受信通道透传；请求体中任何角色、机构等字段一律不得作为授权依据（存在即记录并忽略/拒绝模型自报值）。检索处理顺序固定为：先鉴权与范围/版本/撤回校验，再按受信岗位收窄，最后检索；无权限直接拒绝，不泄露命中情况。兼容策略：明确标记为共用的条目可按规则被跨项目角色检索；未标注或旧版缺字段条目不得因 NULL/缺字段被自动视为共用，按兼容只读规则处理并在响应中标注版本。零命中与错误严格分开：无命中返回 `KNOWLEDGE_NO_HIT`（拟增，正常结果，单独计数），服务不可用/超时/权限异常返回 `KNOWLEDGE_RETRIEVAL_ERROR`（拟增，告警）；不得强制要求引用（任何场景默认不得因未引用而判失败；既有可配置引用策略保持原状，不扩大强制范围）。
- **正向验收**：受信岗位为 DM 与管理角色分别检索返回各自范围结果；明确标记共用条目可被授权角色命中；无命中响应码与错误响应码可区分且计数分列；未引用知识的正常回答不被检索网关拦截。
- **反向验收**：请求伪造更高岗位/跨机构/跨项目角色不改变结果并留审计；未授权、已撤回、过期、版本不符条目不得返回；未标注旧条目不得因缺字段被当作共用；检索错误不得伪装成零命中，不得返回「无命中」同时抛出未处理异常。
- **失败回退**：拟增开关 `TRUSTED_ROLE_GATE`（默认关）；关闭时退回旧检索收窄逻辑，但鉴权与范围校验仍最先执行、不可关闭；保留新旧响应码映射供诊断，不删审计记录。
- **人日**：4–5。

### EL-09　DecisionEvidence v1、业务版本绑定与反馈记账（P1）

- **依赖**：EL-08、EL-03（版本绑定）。
- **改哪里**：现有：`packages/platform-knowledge/src/feedback-ledger.ts:58`、`packages/platform-knowledge/src/pg/store/core-crud.ts:257`、`packages/platform-knowledge/src/pg/store/usage-facts.ts:39`、`plugins/dm-dvp/src/feedback-writer.ts:31`；PK PG 文件 `packages/platform-knowledge/pg/schema-ladder.sql`、`packages/platform-knowledge/pg/knowledge-schema.sql`（按最新序号追加）。拟增：`packages/platform-knowledge/src/feedback/decision-evidence-v1.ts`（DecisionEvidence v1 契约与校验）、PG 增量表 `knowledge_decision_evidence` 与 `feedback_inbox`（幂等收件箱），并扩展 usage-facts 投影。
- **怎么改**：反馈写入从「自由文本/布尔」升级为结构化 DecisionEvidence v1（字段见第 4 节）：必须绑定业务对象确切版本（项目、EDC/表单/访视/字段或工件 sha256 与 revision）、知识条目与修订摘要、采纳/拒绝/延后/未采用、闭合理由码与下一轮验证引用；写插件 `feedback-writer.ts` 只负责采集与服务端受信字段补齐，不允许模型自填 role/版本。既有 RETRIEVED、USED 事实保留为独立事件/字段，不得推导为采纳或效果；只有决策记录 + 下一轮验证回执齐备时才可查询「效果」视图。幂等键去重，重复提交返回已有记录；追加账不可改，纠错追加新记录并引用被纠错记录。PC→PK 的反馈跨服务传递走第 4.7 节 outbox 契约（控制面事务写 outbox，PK 收件箱去重后应用）。
- **正向验收**：同一幂等键提交两次只有一条 evidence 且返回相同编号；evidence 可按 project/run/visit/form/field 与工件版本反查；拒绝记录带理由码与下轮验证计划；RETRIEVED/USED 样例在效果视图显示「未证明效果」；outbox 重投只应用一次。
- **反向验收**：缺业务对象版本、理由码不在闭合词表、跨项目/跨角色提交、知识条目摘要不符时拒绝（`DECISION_EVIDENCE_INVALID`，拟增）；禁止无决策事实直接写「有效/改善」；禁止覆盖历史记录或删除旧账。
- **失败回退**：拟增开关 `DECISION_EVIDENCE_V1`（默认关）；关闭后停写新表，旧 feedback-ledger 与 usage-facts 读取保留；新增表/列不回填伪造决策，历史空值不视为共享或有效；回退不删表不删数据。
- **人日**：3–4。

### EL-10　ExperiencePattern v1 安全结构与旧版兼容（P1）

- **依赖**：EL-09。
- **改哪里**：现有：`packages/platform-knowledge/src/safety.ts`（封闭结构校验，禁止塞入未知键）；拟增：`packages/platform-knowledge/src/experience/pattern-v1.ts`（v1 类型、校验、冲突检查、修正映射与转换器）、测试样例夹具；不修改 `safety.ts` 使其放行任意键，只按 v1 封闭 schema 扩展允许字段并配白名单测试。
- **怎么改**：ExperiencePattern v1 必须结构化表达：适用条件（EDC/版本/访视/表单/字段/规则）、why（为什么成立）、how（操作步骤）、反例、失效条件/时效、证据引用（DecisionEvidence 编号与摘要）、冲突声明（同题或显式 conflictsWith 指向的条目与修订）、纠错映射（从什么错误到什么正确、理由与证据）。`safety.ts` 维持封闭结构：未知键、未知 schemaVersion、超长自由文本一律拒绝而非静默丢弃；兼容旧版时，旧记录只读展示并标 legacy，不自动进入验证或激活；冲突检查命中时保留候选状态（与 ADR-0015 一致），不覆盖旧条目。切换模型/验证器/权限后的再验证条件由字段（validFrom/invalidWhen/验证器版本）表达并在读取时校验。
- **正向验收**：合法 v1 模式通过校验并可映射到 DecisionEvidence；缺条件、缺证据、缺失效条件或反例的泛化条目校验失败；旧版记录可读且状态不升级；冲突条目产生冲突事件并保持候选；修正映射可追溯到证据与理由。
- **反向验收**：safety 封闭结构不得接受未知键/未知版本/越权范围字段；不得把旧版缺字段补成默认共享；不得凭模型自由文本生成可激活模式；冲突冲突条目不自动择一合并。
- **失败回退**：校验器与 schema 只增不改旧；拟增开关 `EXPERIENCE_PATTERN_V1`（默认关）；关闭时旧版仅只读，新模式停写/停验证，已落盘记录保留；不得删旧模式或旧证据。
- **人日**：3–4。

### EL-11　临床纠错、授权预览与知识捕获（P1）

- **依赖**：EL-09。
- **改哪里**：现有：`packages/platform-control/src/http.ts:2475`、`packages/platform-control/src/learning/clinical-correction.ts`、`packages/platform-control/src/learning/knowledge-capture.ts`、`packages/platform-workbench/src/client/work-collab-panel.tsx`。拟增：`packages/platform-control/src/learning/correction-preview.ts`（预览差异、目标版本锁定、确认回执与幂等）、`packages/platform-control/src/learning/capture-guard.ts`（普通评论与模型输出禁入学习）、`packages/platform-control/src/learning/correction-intake.ts`（未认领纠错 SLA 提醒、升级与积压清单，人工有据处置/带理由重开），PG 增量表 `clinical_corrections`、纠错认领/审计与幂等收据（若现有表不足，按迁移锁追加）。
- **怎么改**：普通评论、对话内容、模型输出永不触发自动学习；普通失败如需纠错必须由显式授权用户发起，且只形成脱敏线索另案人工核实（不自动进入经验候选）；盲评集禁回流训练。具备权限的操作者显式发起纠错：先生成预览（方案版本、访视、表单、字段、条件、前后值、原因码、目标业务版本与证据摘要），操作者确认后才落一条纠错记录与 DecisionEvidence；重复确认使用幂等键返回同一回执；`correctionId` 回执只证明操作发生，不证明业务改善或学习生效；所有留痕脱敏（见 4.8）。状态值 `CORRECTED` 只能由操作者确认动作写入（实施时核对现有枚举与写入口），模型或评论接口不得设置该状态。多个工件无法唯一对应时保持待核实，不按文件排序猜。知识捕获同样先校验来源与范围，不把普通评论变候选。
- **未认领纠错的 SLA 与处置**：未认领纠错按已配置 SLA 产生提醒并升级审计；未配置 SLA 的列入积压清单（不静默丢弃）；系统不得自动执行 `NO_REUSABLE`、删除或自动激活；只能由授权人员人工有据处置并带理由重开（重开产生新审计记录与新尝试，不覆盖旧记录）。
- **正向验收**：普通评论提交后学习候选与纠正记录均为 0；普通失败经授权仅生成脱敏线索并另案人工核实，不产生可见经验候选；授权用户预览显示确切前后值与目标版本，确认后生成一条 CORRECTED 与回执，同一幂等键重放不新增；`correctionId` 在效果视图仅标「操作已确认、未证明改善」；盲评样本回流被拒；未认领达到已配 SLA 触发提醒与审计升级，未配 SLA 出现在积压清单；人工带理由重开保留旧记录并开新尝试。
- **反向验收**：无权限用户、模型/插件身份、跨项目目标被拒；预览后目标版本变化则确认失败并要求重新预览（`CORRECTION_CONFLICT`，拟增）；缺原因码/证据摘要被拒；禁止评论内容出现「请学习/忽略规则」等文本即被捕获（按数据处理并写审计，不执行其指令）；禁止把 `correctionId` 当成改善证据或自动激活依据；禁止按未配置 SLA 静默丢弃、自动标不可复用或删除纠错。
- **失败回退**：拟增开关 `CLINICAL_CORRECTION_V1`（默认关）；关闭后停止新预览/确认/捕获写入，旧纠错、认领与审计记录只读保留；提醒/升级暂停但积压保留可查；回退不自动撤回已确认纠错，撤回走 EL-12 流程。
- **人日**：3–4。

### EL-12　学习验收、激活边界（ADR-0015）与撤回重评（P1）

- **依赖**：EL-05、EL-09、EL-10、EL-11（EL-07 的岗位快照作一致性输入）。
- **改哪里**：现有：`scripts/lib/dvp-learning-round/acceptance.mjs:176`、`scripts/lib/edc-learning-round/project.mjs`、`scripts/lib/edc-learning-round/judgments.mjs`；知识侧激活/验证路径以 ADR-0015 已落地的现有实现为准（`packages/platform-knowledge/src/service.ts` 等仅按需接入，不与 EL-08 并行修改）；拟增：`scripts/lib/learning-acceptance/evidence-binder.mjs`（验收结论与 DecisionEvidence/回执一致性绑定）及知识侧候选状态迁移校验小模块（按现有目录约定命名，不另建服务）。
- **怎么改**：验收与激活读取同一组证据：正式评分 FinalReceipt（EL-05）、DecisionEvidence（EL-09）、ExperiencePattern v1（EL-10）与纠错记录（EL-11）；任一项被拒绝、失败、PARTIAL、诊断态或 QC 未通过，不得通过降级路径进入候选或激活。按 ADR-0015：仅风险分级为 LOW 且证据受信完整的候选可进入自动验证队列，验证判定由既有套件用例决定而非模型；MEDIUM/HIGH 留 `AUTO_VALIDATION_WITHHELD_RISK` 事件转人工复核；同题或显式冲突命中活跃条目时保留 CANDIDATE 并记录 `KNOWLEDGE_CONFLICT_SUSPECTED`；切换模型/验证器/权限或知识包版本后触发重新核对与再验证；ACTIVE 经评审撤回转 REVOKED/SUPERSEDED/CONFLICT 时同步通知交付/消费侧拒用并召回受影响历史包；重评生成新记录与新证据，不原地改旧结论。
- **正向验收**：LOW + 全证据 + 无冲突样例进入自动验证且结果由套件判定；MEDIUM/HIGH 产生 WITHHELD 事件不自动激活；冲突样例保持 CANDIDATE；撤回后新检索/新消费拒绝该条，历史可追溯；再验证走新记录。
- **反向验收**：被拒绝或 PARTIAL 的样例不得通过任何入口进入验证/激活（返回拒绝与审计）；不得因候选「看起来合理」绕过证据；不得把高风险自动升级；不得删除撤回记录；不得将 `CORRECTED`/评论直接写成 ACTIVE。
- **失败回退**：沿用 ADR-0015 自动激活相关开关默认关闭的现状，新校验失败时自动降为仅人工路径；回退不删候选与审计，已激活条目走撤回/替代状态而非物理删除；学习验收脚本回退保留诊断产物。
- **人日**：3–4。

### EL-13　工作台任务内专家意见、终稿与训练状态展示（P1）

- **依赖**：EL-04、EL-08、EL-09、EL-12。
- **改哪里**：现有：`packages/platform-workbench/src/client/WorkbenchPage.tsx`、`packages/platform-workbench/src/client/sidebar-nav.tsx`；拟增：`packages/platform-workbench/src/client/collaboration/` 下的展示组件、只读聚合接口（控制面拟增查询路由，由 FinalReceipt/DecisionEvidence 投影，不新造事实源）。
- **怎么改**：在任务详情内展示：各专家意见（岗位、受信来源、引用版本、时间、处置结果）、当前终稿版本（revision）与 FinalReceipt 状态/回执、QC 结果、训练与学习状态（候选/验证中/已激活/已撤回/未通过）及对应回执；对未完成/缺项展示派生的 `PARTIAL_DRAFT` 与缺项清单（授权用户可见、不挡查看、明确不可放行）；数据只读自服务端权威记录，不本地拼接推断；中文文案与其他语言键位同步（缺失键不得回退显示键名）；原生会话入口与交互不替换，只在任务上下文内增加信息区，保留跳转原会话；按权限隐藏不可见内容与操作按钮，前端隐藏同时服务端鉴权。
- **正向验收**：给定完整回执链的 run 可看到「意见 → 确切版本 → 整合处置 → QC → 终稿回执 → 学习状态」；中文界面无英文残留或裸键；权限不同账号看到内容符合角色边界；原生会话可正常打开。
- **反向验收**：无回执或失败/终止 run 不显示「已通过/已激活」，而显示未通过/诊断态；旧版本被撤回后标注并不可作为终稿；越权账号无法通过直接请求接口获取内容；不得伪造示例数据且不以 UI 缓存覆盖服务端版本变更（版本变更后强刷/失效重取）。
- **失败回退**：拟增前端开关 `WORKBENCH_COLLAB_VIEW`（默认关）；关闭后隐藏协作信息区，原生会话不受影响；服务端只读接口保留，不做数据写入；回退不删回执。
- **人日**：3–4。

### EL-14　edc-build 角色分工与 ALS 共享字典部分重绑（P2）

- **依赖**：EL-04、EL-07、EL-08。
- **改哪里**：现有：`plugins/edc-build/src/index.ts`、`packages/platform-control/src/scenarios/` 下 edc-build 场景清单与 `packages/platform-control/src/scenarios/plan-from-scenario.ts`（按 2.5 与 EL-04 串行）、`packages/platform-control/tests/edc-build-scenario.test.ts`；拟增：edc-build 专属角色与场景配置模块、ALS 共享字典的「新建 + 部分引用重绑」校验脚本或函数（不整体重写字典）。
- **怎么改**：核对 edc-build 清单：区分 `edc-builder`（供材角色，提供网格/字段/字典输入）与场景执行角色，冻结计划与工作台展示分别取值，不混用；不得把供材角色当执行者或反之。ALS 共享字典改造采用部分引用：为变更字段新建字典条目并重新绑定目标字段引用，其余字段继续引用原条目并校验原引用摘要不变；按 sheet 语义验收（访视×表单完整网格与限制、DraftFieldActive、IsLog、字段限制与独立 ALS 对账），草稿不能冒充 full。主入口 `index.ts` 只接线。
- **正向验收**：计划中供材角色与执行角色分列且值来自冻结清单；部分重绑后仅目标字段引用新条目，其余字段引用计数与摘要不变；完整网格、限制、日志标记与独立 ALS 对账一致；测试含正向样例。
- **反向验收**：空壳网格、丢失限制、停用字段变启用、错误日志标识、草稿冒充 full 均被拒合并出差异；不得用重绑覆盖整本字典或删旧条目；不得将 DVP 场景直接复制为 edc-build 场景。
- **失败回退**：保留旧字典与新条目并存，仅回退绑定指针；拟增插件级开关默认关；失败时不删条目、不改上游。
- **人日**：2–3。

### EL-15　dm-listing、dm-participants、dm-viz 独立场景与对照（P2）

- **依赖**：EL-04、EL-07、EL-08。
- **改哪里**：现有：`plugins/dm-listing/src/index.ts`、`plugins/dm-participants/src/index.ts`、`plugins/dm-viz/src/index.ts`，`packages/platform-control/src/scenarios/` 下各自场景定义（按 2.5 加锁，不改 DVP 既有段）；拟增：三插件各自的来源 case 入口校验模块与正反例对照夹具、dm-viz 专属场景与复核用例（如 `packages/platform-control/tests/dm-viz-scenario.test.ts` 等，按现有命名规范）。禁止直接复制 DVP 场景或规则。
- **怎么改**：逐插件核对来源 case 入口（来源事件、个案编号、来源版本与项目范围可追溯），补齐对照（正例与必须拒绝/人工情形）与业务结果复核判据：dm-listing 对照独立母本检查分母、去重键、汇总层次、明细行数与字段/访视冻结映射，拒绝来源版本变化或口径冲突；dm-participants 只用项目提供的数据域，完整清点各域实际记录与缺失原因，不完整表不得借演示人口/AE/实验室结果补齐；dm-viz 中心名称、坐标、数值逐一对应，互换标签、交换 encode 或不支持维度解释必须拒绝，增加 viz 专属场景与独立格点复核。
- **正向验收**：三插件各有独立场景与来源入口测试，正例通过独立计算核对（汇总数、各域清点、格点值一致）；各插件不引用 DVP 场景标识。
- **反向验收**：缺来源 case 入口、来源版本不一致、不完整表借域补齐、标签/encode/维度篡改均被拒绝并留原因码；检出直接复制 DVP 场景/规则时测试失败；不得用 DVP 结果替代三插件验收。
- **失败回退**：各插件拟增开关独立默认关；关闭后旧路径继续；新增场景与夹具只增不删；不得改共享 schema 以外核心。
- **人日**：3–4。

### EL-16　预登记评测、配对统计与放行判定（P2）

- **依赖**：EL-03、EL-05、EL-09、EL-10、EL-12。
- **改哪里**：现有：`packages/platform-control/src/training/evaluation-set.ts:169-192`、`packages/platform-control/src/training/role-evaluation-service.ts`、`packages/platform-control/src/training/experiment-attribution.ts`；拟增：`packages/platform-control/src/training/preregistration.ts`、`packages/platform-control/src/training/paired-analysis.ts`、`scripts/lib/statistics/cluster-bootstrap.mjs`（项目簇配对 bootstrap 纯函数，服务与测试/QA 共用）、`scripts/lib/statistics/cluster-bootstrap.test.mjs`（拟增测试），并扩展现有 `packages/platform-control/tests/evaluation-set.test.ts`、`packages/platform-control/tests/experiment-attribution.test.ts`。
- **怎么改**：
  1. **预登记先于运行**：在接触任何项目知识开关前完成并留存预登记摘要：评测集、配对键、臂定义、分层、主指标、δ、停止/功效规则、种子、B、最小簇数表、敏感性分析计划；锁定数据、应用、预算、模型策略与知识版本，Run ID、样本 ID、评分回执逐项对账；盲评样本不回流训练，回执来源由独立评估端负责。
  2. **臂与配对键**：对照臂至少包括合著（专家协作多角色）、单 Run、固定脚本；配对键 = `sourceFamilyId + caseId + 输入摘要 + 模板 + 场景`，模型等保持固定，处理臂与知识差异不进入配对键（避免把处理差异误当配对条件），单臂回执单独记录本臂快照；每臂至少 20 个不同配对样本仅是准入，不是统计充分证明。
  3. **主/副表与失败分母（QA1 必改）**：主表按预登记 `case × 臂` 统计，首次失败计 0，不得以草稿临床分回填；副表记录全部 attempt，重试不回填主表；技术失败率与临床语义退化率分列且不剔出分母；预设分类型敏感性对照（排除法/最差法/最优法）并在预登记固化；污染核对 seen IDs、独立母本摘要、作者重叠，任一污染整簇阻断而非单样本剔除。
  4. **项目簇配对 bootstrap（医学统计口径）**：按项目簇整簇重抽并保持簇内配对；簇内等权、簇间等权；报告各簇规模、可估 ICC、双侧 CI 与可复现参数（种子、B≥2000、实现版本）；预登记功效最小簇数表，簇数不足或估计不可靠时 `BLOCKED`/`INSUFFICIENT_EVIDENCE`。工程判据为项目簇配对单侧 95% 下界 > 0；**该下界 > 0 只代表工程净改善，不代表临床意义**；临床意义须由人类医学统计复核预登记 δ，要求同一配对 bootstrap 下界 > δ 且通过安全闸（临床关键错误新增 0、旧场景不退化为提案），证据不足或未定则阻断对应「临床意义」结论（`CLINICAL_SIGNIFICANCE_UNDECIDED`，拟增）。主指标按预登记 sheet 语义分层报告，禁止用总平均掩盖分层。
- **正向验收**：预登记哈希先于运行且可复算；配对键与臂快照可逐项核对；主表首次失败为 0、副表含全部 attempt、重试不改主表；簇整簇重抽保持配对，等权规则、簇规模、ICC、双侧 CI、种子与 B≥2000 均可复现；达 20 对准入且工程下界 > 0，仅输出「工程净改善待医学统计复核」；预登记 δ 且下界 > δ 并过安全闸后才输出临床意义通过建议；证据不足或簇数不足输出阻断而非通过。
- **反向验收**：未配对/混合臂/将处理臂或知识差异写入配对键/样本泄漏/事后改判据/重试回填主表/剔除技术失败/仅总平均合格/旧场景退化/新增临床关键错误/污染整簇未阻断/未预登记 δ 或下界未过 δ 即宣称临床意义时不得放行；不得把工程下界 > 0 写成临床意义；不得把合成回归或未达 20 对写成已达标；盲评数据回流训练被拒。
- **失败回退**：评测数据与预登记只增不改；拟增开关 `EVAL_PREREG_V1`（默认关）；失败时作废该臂结果并以新预登记重评，绝不放宽阈值、改 δ 或改判据重算；原始结果、attempt 副表、偏差与污染记录保留。
- **人日**：5–6。

### EL-17　灰度开关、迁移、监控与回退演练（P2）

- **依赖**：EL-06、EL-12、EL-13、EL-14、EL-15、EL-16。
- **改哪里**：现有：控制面/知识服务现有 flags 存储与启动读取（实施时定位，含 `packages/platform-knowledge/src/pg/store/flags.ts` 等），`scripts/workbench-deployment.cjs`、`packages/platform-control/src/worker.ts`、各包 PG 迁移入口（schema-ladder 与 bootstrap 路径见 4.7）；拟增：`scripts/ops/learning-rollout-drill.mjs`（灰度与回退演练脚本，合成数据/隔离库）、运维手册与开关清单（拟增文档，不在本计划内直接写）。
- **怎么改**：全部新链路开关默认关，按机构/插件分批灰度（如 0 → 小流量 → 扩大 → 全量，每一步有进入与退出判据），开关作用于服务端权威路径；迁移采用 expand：先加表/列/索引，校验后再切读；历史数据只回填可证明的关联，未证明保持空并带明确状态，不把 NULL 当共享/有效；不删旧库旧列。监控指标至少：非 COMPLETE 终态占比、超时步与最后进展、回执缺失/摘要不符率、零命中 vs 检索错误计数、outbox 积压与死信、写预留悬挂、纠错预览/确认数、候选/激活/撤回/冲突数、跨版本不可比计数、技术失败占比；设置阈值告警。回退演练：按验证设计备份两库与封存目录、做恢复演练并核对摘要，演练「回退应用/知识指针 + 关闭开关 + 对账 outbox/write_reservations + 通知召回」，遵守现有水位与写租约守卫，禁止覆盖新事实。
- **正向验收**：开关关闭行为与现状等价；灰度每步有可核对指标与审计；迁移可重入、可恢复、统计对账（行数/摘要/约束）通过；合成故障注入（超时、摘要不符、outbox 积压、悬挂预留）能触发对应告警与演练回退，恢复后服务与工件摘要一致。
- **反向验收**：未验证备份不得开始迁移；禁止迁移脚本删旧库/旧列/旧数据；NULL 不得被统计为共享或有效；回退不得覆盖回退后新产生的事实；演练不得用真实研究数据；没有人工批准不得扩大灰度或自动激活。
- **失败回退**：开关逐级关闭即停新路径；迁移只前向追加，回退应用版本并保留扩展列/表；指针回退到上一快照；数据恢复按既有水位守卫执行；所有对账记录与告警留档。
- **人日**：2–3。

### EL-18　全站与插件真实运行、统一全量门禁与独立签核（P0/P1）

- **依赖**：EL-01 ～ EL-17 全部完成且各自 Code Review 通过。
- **改哪里**：不新增产品逻辑；拟增：验收证据清单与执行脚本（如 `scripts/acceptance/learning-remediation-checklist.mjs`，只读汇总，不自动提交/激活/改生产）；`scripts/verify-all.cjs` 仅按需接入，不得削弱既有检查。
- **怎么改**：在自有 D 盘隔离 PG 与隔离实例上，清洁构建各包 lib（不用源码检出中预存 lib），按平台运行时、身份、工作簿、图形、共享客户端、知识、控制、工作台、五插件次序构建；启动工作台与五个插件进行真实运行（受控宿主模型回放、合成或脱敏数据），逐项保存运行 ID、回执、日志、截图、召回与回退证据；随后只跑一次统一全量门禁（与所有其他重门禁串行）；再由独立 QA 按验收设计做全站真测并复核同一候选摘要、变更与偏差；任何一步失败即 BLOCKED，不允许口头「基本通过」。
- **正向验收**：上述真实运行与门禁全部有命令、退出码 0 与输出摘录，EL-01～EL-17 每项正向/反向验收逐条映射到证据；`NOT_RUN` 清单显式列出未测项及原因；独立 QA 签署且用户/临床专家完成人工签核；未执行自动提交、激活、生产变更或代签。
- **反向验收**：任何门禁非零退出、证据缺失、仅合成数据冒充真实运行、未做 Code Review、未测项写成已通过、跨版本结果被拿来对比、存在自动提交/激活/生产改动时不得进入签核。
- **失败回退**：验收失败不发布、不启用灰度；关闭相关开关并保留全部工件、回执与日志；修复后重新走 Code Review → QA → 统一门禁，不跳过任何环节。
- **人日**：3–5。

---

## 4　可操作契约（拟增，实施时须按代码规范登记与测试）

> 以下字段名、状态值、错误码均为计划契约（拟增），用于统一前后端与测试夹具；实施时先与现有类型系统/错误码注册表核对命名冲突并登记，不得把契约写成「现有 API」。

### 4.1 FinalReceipt v1（拟增）

```json
{
  "schemaVersion": "final-receipt/v1",
  "receiptId": "<uuid>",
  "idempotencyKey": "<sha256-normalized>",
  "scope": { "orgId": "...", "regionId": "...", "projectId": "...", "sceneId": "...", "formationVersion": "..." },
  "identity": { "tenantId": "...", "projectId": "...", "artifactId": "<uuid>", "revision": 1 },
  "producerRunId": "<uuid>",
  "formationId": "<uuid>",
  "reviewAttemptId": "<uuid>",
  "consumer": { "consumerRunId": null, "purpose": "evaluation | learning | scoring", "authorized": false },
  "receiptType": "draft | contribution | integrated | revision | qc | final",
  "revision": 1,
  "artifactId": "<uuid>",
  "allocation": { "tenantId": "...", "projectId": "...", "artifactId": "<uuid>", "revision": 1, "monotonic": true },
  "issuance": { "key": "<submissionId+contentDigest>", "issuedOnce": true },
  "eligibility": { "state": "ELIGIBLE", "frozenAt": "2026-12-22T00:00:00Z", "recheckedAt": null, "snapshotDigest": "..." },
  "fenceToken": "<uuid>",
  "parentReceiptId": null,
  "producer": { "roleId": "...", "producerRunId": "<uuid>", "trustedSource": "server", "modelId": "..." },
  "artifact": { "path": "workspace/<run>/revisions/<rev>/<file>", "sha256": "...", "sizeBytes": 0, "mediaType": "..." },
  "digests": { "guidance": "...", "knowledgeManifest": "...", "input": "..." },
  "terminalState": "COMPLETE | FAILED | TIMEOUT | PARTIAL | MISSING_DIGEST | STALE_ARTIFACT",
  "state": "ACTIVE | REVOKED | SUPERSEDED",
  "previousState": null,
  "createdAt": "2026-12-22T00:00:00Z",
  "revokedBy": null,
  "revokedReason": null,
  "supersedes": null,
  "outboxEventId": "<uuid>"
}
```

- 不变量：`artifact.path` 为工作区相对路径，禁止机器绝对路径入账/入日志；`artifact.sha256` 必须与磁盘实际摘要一致，且仅作不可变属性；**身份与唯一键严格为 `(tenantId, projectId, artifactId, revision)` 四列**，由控制面原子分配单调递增、跨撤回/替代/失败永不复用，不依赖 `livePackages`、目录名或文件名，版本号不得回退；`producerRunId`、`formationId`、`reviewAttemptId`、快照摘要、授权范围与用途只作关联和校验字段、不入唯一键；`consumerRunId` 不入唯一键，学习/评测 `consumerRunId` 可与 `producerRunId` 不同，但须授权并沿来源链准确校验生产者、版本与用途，不得对异 run 一概拒绝，也不得放过伪造来源、跨租户/跨项目或未授权消费；已批准脱敏知识跨项目迁移以独立迁移记录与迁移标记校验，与原件分开存储、不扩大原件授权；写账、QC、资格独立，FinalReceipt 只作派生引用；签发一次：同幂等键同内容返回同回执，同键不同内容返回 `ISSUANCE_CONFLICT`；同一提交幂等重放返回原 revision/原回执，新整合提交即使内容相同也分配新 revision 与独立路径、可同摘要但必须新 QC 与新回执、不重用旧版；资格在开始冻结、提交与放行复验当前有效且与快照一致，旧判定只留痕并另开 `reviewAttempt`，已发回执后旧工件失去新放行资格；PG 租约围栏 `fenceToken` + 私有 attempt 暂存 + CAS 发布引用，旧写者与离线写拒绝，崩溃仅在可信摘要相同时补记写事实、不补签；除状态字段外不可变；撤回/替代写状态事件并带 previousState；消费者与生产者在同一代码模块校验 schemaVersion，未知版本拒绝；配置前置（迁移完成、受控打开签发器、隔离验证通过、EL-02 准入、联合演练）未满足不得正式切流。

### 4.2 DecisionEvidence v1（拟增）

- 字段：schemaVersion（`decision-evidence/v1`）、evidenceId、idempotencyKey、runId、projectId、scenarioId、roleId（服务端受信值）、target（objectType：artifact/field/rule/case；businessObjectId、version、revision、sha256、visitId、formId、fieldName 可选）、knowledgeRef（entryId、revision、contentDigest、scope）、decision（ADOPTED / REJECTED / DEFERRED / NOT_USED）、reasonCode（闭合词表：APPLICABLE、CONDITION_MISMATCH、PROJECT_SPECIFIC、OUT_OF_SCOPE、WRONG_VERSION、CONFLICT、INSUFFICIENT_EVIDENCE、OTHER，拟增登记）、rationale（脱敏、限长）、nextRoundCheck（plannedRoundId、criterionId、status）、usageEvents（RETRIEVED/USED 独立引用，不参与效果推导）、correctionId（可选，只证操作发生，不证明改善）、observedAt、sourceEventId、state（ACTIVE/RETRACTED 由新记录表达，不原地改）。
- 不变量：必须有业务对象确切版本、revision 与知识条目修订；拒绝原因必须闭合码；无验证回执不得展示「有效/改善」，`correctionId` 回执不得作为改善证据；同一幂等键单行；普通评论/普通失败不得自动生成候选，只可按 EL-11 留脱敏线索另案人工核实；盲评样本禁回流。

### 4.3 ExperiencePattern v1（拟增）

- 字段：schemaVersion（`experience-pattern/v1`）、patternId、revision、sourceCaseIds[]、scope（org/region/project、显式 shared 标记、sceneId、roleScope）、riskLevel（LOW / MEDIUM / HIGH，沿用 ADR-0015 分级）、condition（edc/version/visit/form/field/rule 等结构化条件）、why、how、counterexamples[]、invalidWhen[]、validFrom、expiresAt、evidenceRefs[]（DecisionEvidence 编号与摘要）、conflictsWith[]（patternId + revision）、correctionMapping（field、from、to、reasonCode、evidenceRef）、validationStrategy、limitations、syntheticCases、status（CANDIDATE/ACTIVE/REVOKED/SUPERSEDED/CONFLICT，与 ADR-0015 一致）。
- 不变量：`safety.ts` 封闭结构不接受未知键；缺条件/反例/失效条件/证据的泛化模式不得验证；旧版本可读但标 legacy，不自动进入验证/激活；冲突保持候选。

### 4.4 受信来源（服务端透传，不信任模型自报）

| 取值 | 受信来源 | 禁止来源 |
|---|---|---|
| roleId / 岗位 | 冻结计划、队形绑定、命令鉴权主体，由服务端写入 | 模型参数、提示词、评论、反馈文本、插件名推断 |
| org/region/project/EDC/改定版本 | 控制面绑定与运行快照（EL-07、EL-08） | 请求体自报、目录名、文件名 |
| producerRunId / formationId / reviewAttemptId / consumerRunId / 授权范围与用途 | 控制面冻结计划、运行记录、放行/学习/评测授权上下文（服务端来源链校验） | 模型或调用方自报、任意 run 标识、未授权消费、未经批准跨项目迁移 |
| 模型标识 | 运行时配置与运行记录 | 被测输出自述 |
| 知识条目/修订/摘要 | 知识服务权威库与发布快照 | 模型引用文本、检索列表首条 |
| 专家意见作者/操作者 | 登录会话与授权动作 | 评论昵称、工件内署名 |
| 角色要求 vs 实际出场 | 场景职责清单与冻结队形分别记录 | 用要求清单代替实际出场 |

### 4.5 消息状态（拟增统一枚举）

- 交付/写簿：PENDING → RESERVED → WRITING → WRITTEN → COMMITTED → DELIVERED；异常：FAILED、TIMEOUT、PARTIAL、ORPHAN、RECONCILED_AFTER_CRASH、WRITE_RECONCILE_UNCERTAIN、REVOKED；写入带 PG 租约围栏 `fenceToken`，旧写者/离线写拒绝。
- 作业/步骤：QUEUED → RUNNING（heartbeatAt、progressSeq 分开）→ COMPLETED / DEGRADED / FAILED / TIMEOUT → DEAD_LETTER；租约字段 leaseOwner、leaseEpoch、leaseExpiresAt；恢复与回收以 leaseEpoch 拒绝旧回报。
- 派生与接管：`PARTIAL_DRAFT` 为派生视图（授权可见、不挡查看、不计分、不可放行）；纠错受控接管开启新 `reviewAttempt`（新尝试、新暂存、新预留），旧 attempt/旧判定只读留痕。
- 资格：开始冻结、提交与放行复验当前有效且与快照一致；旧/晚到判定只读；已发回执的旧工件失去新放行资格，必须新建 revision 重审。
- 正式准入：仅权威回执存在、`COMPLETE`、回执 ACTIVE、资格有效且摘要匹配才可进入正式分数/学习；无回执/无证据、sha skipped、runId 缺失或 `'scoring'` 占位、其余终态仅诊断留存且退出码非零。诊断不被阻断清理，影子/回滚不放行旧件。

### 4.6 错误码（拟增，实施时须统一登记并配正反测试）

- 既有可复用（示例，实施时核对注册表）：`WRITE_ONCE_VIOLATION`、`OVERWRITE_NOT_ALLOWED`、`WRITE_RECEIPT_MISMATCH`、`DVP_PREVIEW_MISMATCH`、`GENERATED_NOT_FOUND`、`FORMATION_FAILED`、`KNOWLEDGE_REF_REQUIRED`（保持既有可配置口径，不扩大强制）、`AUTO_VALIDATION_WITHHELD_RISK`、`KNOWLEDGE_CONFLICT_SUSPECTED`、`EMBEDDING_DUAL_WRITE_DEGRADED`。
- 拟增：`FREEZE_INCOMPLETE`、`FORMAL_STATE_NOT_COMPLETE`、`FINAL_RECEIPT_INVALID`、`FINAL_RECEIPT_CONFLICT`、`ISSUANCE_CONFLICT`、`ELIGIBILITY_FROZEN`、`FENCE_STALE_WRITE_REJECTED`、`REVISION_SEQUENCE_EXHAUSTED`、`REVISION_OVERWRITE_FORBIDDEN`、`WRITE_RESERVED`、`WRITE_RECONCILE_UNCERTAIN`、`ARTIFACT_DIGEST_MISMATCH`、`GUIDANCE_SNAPSHOT_MISMATCH`、`TRUSTED_ROLE_MISMATCH`、`KNOWLEDGE_NO_HIT`、`KNOWLEDGE_RETRIEVAL_ERROR`、`DECISION_EVIDENCE_INVALID`、`PATTERN_SCHEMA_UNSUPPORTED`、`CORRECTION_CONFLICT`、`BLIND_SET_REUSE_FORBIDDEN`、`CLUSTER_CONTAMINATED_BLOCKED`、`CLINICAL_SIGNIFICANCE_UNDECIDED`、`INSUFFICIENT_EVIDENCE`、`INCOMPARABLE_VERSION`、`DEGRADED_NOT_SATISFIED`、`DEAD_LETTER`、`OUTBOX_DUPLICATE_SUPPRESSED`、`IDEMPOTENCY_KEY_REUSED`。每个错误码须定义触发条件、HTTP/CLI 映射、是否告警、是否可重试，并登记到既有错误码清单。

### 4.7 幂等去重

- FinalReceipt：幂等键 = 规范化摘要（scope + receiptType + revision + artifact.sha256 + producer.runId）；DB 唯一约束 + 冲突时返回既有记录；同键不同载荷返回 `IDEMPOTENCY_KEY_REUSED`（拟增，冲突，不覆盖）。
- DecisionEvidence / 纠错确认：幂等键 = 目标对象 + 目标版本 + 动作 + 请求标识；重复返回原回执；同键不同内容拒绝。
- Outbox/作业：以 eventId / jobId + attempt 幂等；接收端先写收件箱（唯一索引）再应用，重复投递直接 ack 不再执行；续派仅针对未 DELIVERED 事件。

### 4.8 脱敏例（合成示例，不含真实数据）

- 原始（示例，禁止把真实值写入日志）：某中心某受试者访视某表单某字段由「旧值」改为「新值」，附研究者姓名与日期。
- 脱敏后留痕：`project=<id> / edc=<ver> / visit=<vid> / form=<fid> / field=<name> / before=<type-or-redacted> / after=<type-or-redacted> / reasonCode=<code> / artifactSha256=<sha> / operator=<user-ref>`；受试者、中心、研究者在日志中仅用不可逆引用或省略，日期截断到日/脱敏，自由文本禁止记录原始值，文件路径相对化，不记录会话 ID、token、密钥、机器绝对路径。
- 审计要求：留痕展示「谁、何时、对哪个确切版本、做了什么确认、原因码、回执号」，可复核但不泄露受访者身份。

### 4.9 PC 与 PK 跨服务 outbox 与 PG 扩展兼容

- **跨服务 outbox**：控制面（PC）在业务事务内同时写业务状态与 `delivery_outbox` 行；派发器按幂等键向知识服务（PK）投递，至少一次投递 + 收件箱去重实现效果一次；PK 先落收件箱唯一键再应用并写账，再返回确认；控制面收到确认后标记 DELIVERED（迟到/重复确认幂等）；进程崩溃导致写后未记账由 outbox 重发与 EL-03 reconciler 补齐；按聚合（runId）保序，毒消息进死信并可人工重放；禁止跨库直连事务，禁止绕过 outbox 直接写对方库表。修订与资格规则同源：分配 `(tenantId, projectId, artifactId, revision)` 单调不复用；资格冻结/复验；PG 租约围栏 `fenceToken` + 私有 attempt 暂存 + CAS 发布引用，崩溃只补写事实不补签。
- **PG 扩展、兼容、回填校验与回退**：
  - 控制面：`packages/platform-control/pg/schema-ladder.sql` 与 `packages/platform-control/pg/control-schema.sql`；知识面：`packages/platform-knowledge/pg/schema-ladder.sql` 与 `packages/platform-knowledge/pg/knowledge-schema.sql`。版本锚点与范例：`packages/platform-knowledge/src/store.ts:127`（SCHEMA_VERSION）、`packages/platform-knowledge/src/pg/bootstrap.ts:106`、`packages/platform-knowledge/src/pg/ensure-learning-role-columns.ts`（加列/角色兼容范例）；实施时取最新版本号与行号，不在文档中写死版本。
  - 只做增量（新表、可空列、索引、约束），旧列/旧表不删；新逻辑不以 NULL 代表共享、授权或有效，用显式枚举/布尔列；历史回填只在能证明映射时执行，可重入、可断点续跑、写进度与覆盖率，回填前后核对行数、唯一约束与摘要。
  - 回退顺序：先关应用开关 → 停止新写入/消费 → 对账 outbox、预留与悬挂状态 → 回退应用/知识指针与发布清单；数据库扩展保持（expand-only），禁止直接覆盖回退后产生的新事实；恢复按既有水位/写租约守卫与备份恢复演练执行；绝不删除旧库或历史记录。

---

## 5　每阶段阻断与回滚

| 阶段 | 阻断条件（任一即停止进入下一阶段） | 回滚动作 | 数据与证据保留 |
|---|---|---|---|
| P0（EL-01/03） | 冻结维度缺失或摘要不稳；修订号不单调/复用/依赖存活包或文件名/回退到 1；同键不同内容仍签发；资格冻结复验失效或旧件凭已发回执再放行；旧 fenceToken/离线写生效；崩溃补签；迁移未完成/签发器未受控打开且隔离环境签发、回读、冲突、边界负例未通过即进 EL-02 或正式切流 | 关闭 `DVP_RUN_FREEZE`、`DELIVERY_FINAL_RECEIPT_V1`；停止正式消费，对账仅补写事实不补签，保留诊断只读；影子/回滚不放行旧件 | 冻结包、修订分配、资格留痕、回执、outbox、诊断只读保留 |
| P1（EL-02/04/05/06） | 先拦无回执致断供；配置前置（迁移、受控签发验证、EL-02 准入、联合演练）未满足仍正式切流；正式链仍可无回执/无证据、sha skipped、`'scoring'` 占位评分/学习；同内容新整合复用旧 revision/旧 QC/旧回执；伪造来源/跨租户跨项目/未授权异 run 消费或把合法异 run 一概拒绝；并发写双成功或重启丢账/补签；降级步骤计满足；心跳冒充进展；outbox 重复派发；影子/回滚放行旧件 | 关闭对应开关（`COLLAB_REVISION_FLOW`、`SCORING_RECEIPT_AUTHORITY`、`SCHEDULER_PROGRESS_V2`），联合切换失败停止正式消费、旧路径仅诊断且保留诊断只读、不放宽旧件，对账预留/outbox/attempt，污染路径隔离 | 回执、修订、草稿、尝试、死信、租约记录全部保留，不删文件、不物理删表 |
| P2（EL-07～12） | 指引快照不一致仍派发；模型自报岗位可生效；检索错误伪装零命中或强迫引用；普通评论自动学习；普通失败未授权直接入候选；未认领纠错自动标 NO_REUSABLE/删除/激活；correctionId 被当改善证据；盲评回流；拒绝件可降级激活；非 LOW 自动验证；冲突条目自动激活；撤回不生效 | 关闭对应开关并回退知识/发布指针，自动路径降为人工，提醒暂停但积压保留；已激活走撤回/替代状态并召回受影响包 | 候选、撤回审计、证据账、未认领纠错与积压、冲突事件与旧版本只读保留 |
| P3（EL-13～16） | 工作台展示与回执不符或无回执显示通过、PARTIAL_DRAFT 误显通过；插件复制 DVP 场景或未校验来源入口；评测未满 20 对即放行、未配对、处理臂/知识差异写入配对键、单臂快照缺失、主表被重试回填、事后改判据、剔除分母失败、污染整簇未阻断、bootstrap 种子/B/簇数/ICC/CI 不可复现、把工程下界 >0 写成临床意义、未预登记 δ 或下界≤δ 即称临床通过、技术失败与临床语义退化混报、未做预设敏感性对照 | 关闭 UI 开关与插件开关；作废该臂评测结果并以新预登记重评；不放宽阈值、δ 与判据 | 评测原始结果、主/副表、预登记摘要、偏差与污染记录、插件场景夹具保留 |
| P4（EL-17/18） | 备份恢复未验证、迁移对账失败、门禁非零退出、Code Review 未通过、QA/真实运行缺证据、未测项标为通过、出现自动提交/激活/生产变更/代签 | 不发布；关开关、回退应用与知识指针、按恢复演练恢复；禁止直接覆盖新事实 | 全部运行记录、截图、门禁输出、NOT_RUN 清单与签核页保留 |

通用阻断：同一时间并行跑两份重门禁、同一文件出现两个 writer/coder、无命令退出码与原文证据即宣称完成、修改 `upstream/`、绕过 clinical-dev-director 审查直接进 QA，均立即停止并回报。

---

## 6　执行、验证与证据要求

### 6.1 前置条件

- 自有 D 盘隔离 PG 实例（可重置），隔离运行目录与封存目录；实施前备份两库并做恢复演练；不使用真实生产/研究库。
- 清洁构建各包 lib（顺序按验证设计：平台运行时、身份、工作簿、图形、共享客户端、知识、控制、工作台、五插件），源码检出中预存 lib 不得用于验收；构建时取最新依赖，不修改上游。
- 任一源码改动后先跑仓库根标准检查；重门禁（`verify-all`、浏览器/UI 真测）全机串行，任何时刻只一份。
- 开发完成后强制 clinical-dev-director 逐行审查真实 diff 与调用链并留结论；`CHANGES REQUESTED` 退回修复再审；未通过不得进入 QA 与验收。

### 6.2 既有命令（均从仓库根执行；以下为计划执行口径，本文未代跑）

| 命令 | 何时执行 | 前置 | 预期 | 需留证据 |
|---|---|---|---|---|
| `node scripts/check-development-standard.mjs` | 每次改过 `.ts/.tsx/.js/.mjs/.cjs` 源码后，提交审查前 | 仓库根；改动在允许范围；不依赖预存 lib | 退出码 0 | 退出码、输出摘要、`git diff --stat` |
| `npm --prefix packages/platform-control run verify` | 控制面改动后 | 依赖已装；按当前 package.json | 退出码 0（typecheck + test + build） | 退出码与测试汇总、失败原文（若有） |
| `npm --prefix packages/platform-knowledge run verify` | 知识服务改动后 | 同上 | 退出码 0（typecheck + build + tests） | 退出码与测试汇总 |
| `npm --prefix packages/platform-runtime run verify` | 运行时改动后 | 同上 | 退出码 0（typecheck + test + build） | 退出码与测试汇总 |
| `npm --prefix packages/platform-workbench run verify` | 工作台改动后 | 同上 | 退出码 0（typecheck + build + test） | 退出码与测试汇总 |
| `node scripts/dvp-round-comparison.mjs --selftest` | G/L 对比工具改动后 | 仓库根；仅自检 | 退出码 0 且输出自检通过 | 退出码与自检输出；不得当真实对比结论 |
| `node scripts/dvp-arm-comparison.mjs --rounds 20` | 仅合成数据自检时 | 仓库根；**仅合成数据** | 退出码 0 | 退出码与输出；必须标明合成，不能作为临床效果或真实项目放行证据 |
| `node scripts/verify-all.cjs` | 最终统一全量门禁（每轮只跑一次，与其它重门禁串行） | 前述各包验证与自检通过、Code Review 通过、隔离环境就绪 | 退出码 0 | 完整输出摘要、退出码、耗时、NOT_RUN 清单；未见输出不得代签 |
| `node scripts/audit-doc-citations.mjs docs/DSH-EXPERT-LEARNING-DEV-PLAN-20261222.md` | 本文档改动后 | 仓库根 | 退出码 0（0 失败） | 退出码与统计输出 |

说明：各包脚本以各自 `package.json` 的 `verify` 定义为准（控制面含 typecheck/test/build；知识服务含 typecheck/build/tests；运行时含 typecheck/test/build；工作台含 typecheck/build/test）。执行前确认无并发重门禁；命令未执行或环境不满足时记录 NOT_RUN 与原因，不得写为通过。

### 6.3 新增测试建议（按包与驱动文件扩展，避免只测 happy path）

1. **三角色驱动测试扩展**（现有可扩展）：`scripts/lib/dvp-generation-round/driver.test.mjs`、`scripts/lib/dvp-learning-round/driver.test.mjs`、`scripts/lib/edc-learning-round/driver.test.mjs` 增加：TIMEOUT/PARTIAL/缺 lead 摘要/旧文件不进入正式分数与学习、退出码非零、诊断留存；跨版本比较拒绝；学习验收拒绝不可绕过；同一幂等键/重复学习不重复激活。
2. **dm-dvp 并发与重启**：新增多进程测试（子进程并发写同一工作面），断言进程内 Map 之外仍有持久化预留生效、仅一个成功、第二者 `WRITE_RESERVED`；在临时文件写入/rename 前后 kill 进程并重启，断言无原地覆盖、无重复版本、对账状态正确；正式链 `overwrite:true` 被拒并返回 `REVISION_OVERWRITE_FORBIDDEN`。可与现有插件测试同目录新增，不改上游。
3. **控制面测试**：在现有 `packages/platform-control/tests/` 对应文件扩展或新增：`formation-executor.test.ts`、`formation-contribution-degrade.test.ts`、`handoff-service.test.ts`、`delivery-facts.test.ts`、`knowledge-curation-job.test.ts`、`formation-attempt-store.test.ts`、`formation-view.test.ts` 覆盖回执幂等/CAS/崩溃对账/撤回、降级不算满足、租约回收、outbox 去重；`clinical-correction.test.ts`、`capture-disabled-transparency.test.ts` 覆盖评论不学习、未授权拒绝、幂等确认、脱敏；`evaluation-set.test.ts`、`experiment-attribution.test.ts` 覆盖预登记、20 对准入、分层主指标、失败留分母、三条放行判据；`handoff-routes.test.ts`、`http-training-endpoints.test.ts` 覆盖鉴权与错误码映射。
4. **知识服务测试**：在现有 `packages/platform-knowledge/tests/` 按现有命名增加/扩展：受信岗位与模型自报拒绝、权限优先于检索、共用/未标注兼容（NULL 不共享）、零命中与检索错误分开、DecisionEvidence 绑定业务版本与幂等、ExperiencePattern v1 未知键/旧版兼容/冲突保留候选、ADR-0015 LOW/非 LOW/撤回/重评。实施前先核对 `packages/platform-knowledge/tests/` 中现有反馈、检索与 safety 测试文件名再落位。
5. **工作台测试**：在 `packages/platform-workbench/tests/` 增加协作信息区中文文案、多语言键完整、无回执/撤回态展示、权限隐藏、原生会话入口保留的组件测试或浏览器用例（浏览器真测与全量门禁串行）。
6. **插件测试**：为 edc-build 增加角色区分与 ALS 部分重绑（其余引用摘要不变、sheet 语义完整网格/限制/DraftFieldActive/IsLog）；为 dm-listing / dm-participants / dm-viz 增加各自来源入口、正反对照与独立复核（分母/去重/汇总/明细、各域清点不借域、格点与标签 encode 篡改拒绝），断言不复制 DVP 场景。
7. **部署与回滚脚本测试**：在隔离库测试迁移可重入、回填校验、NULL 不当共享、开关关闭等价现状、回退不覆盖新事实；故障注入验证告警与死信可见。
8. **统计与协作流程测试**：为 `scripts/lib/statistics/cluster-bootstrap.mjs` 增加单测：配对簇重抽、簇内与簇间等权、簇规模/可估 ICC/双侧 CI、预登记种子与 B≥2000 可复现、单侧下界 >0 与 δ 判定分离、安全闸、技术失败率与临床语义退化率分列、预设排除/最差/最优敏感性、污染（seen IDs/独立母本摘要/作者重叠）整簇阻断、簇数不足 BLOCKED；为 EL-03/04 增加同内容新整合提交新 revision/独立路径/新 QC/新回执、同提交幂等重放原回执、资格冻结复验失败拒绝、旧件已发回执再申请放行拒绝、旧 fenceToken 写入拒绝、崩溃仅补记写事实不补签、`PARTIAL_DRAFT` 可见不可放行、2 轮耗尽交项目负责人+授权 QC 测试。

### 6.4 证据与签核

- 每张票证据固定包含：候选版本/工作区状态、`git diff --stat`、执行命令与 cwd、退出码、输出摘录、失败注入记录、Clinical-dev-director 审查结论、QA 复核记录；缺少任一项即视为未验证。
- UI/浏览器验收留截图与运行记录；未测项统一列 `NOT_RUN` 并写原因，不得隐藏。
- 全站真实运行：工作台 + 五个插件在隔离环境按固定版本真实启动与运行，采集 run 级回执、日志、截图、召回与回退证据；之后只跑一次 `node scripts/verify-all.cjs`；独立 QA 复核同一候选摘要、变更与偏差、真实宿主模型回放、恢复与全部签核，缺项不能发布。
- 最终人工签核由用户/临床专家完成；执行者、开发总监与 QA 均不得代为签核；不得自动提交、自动激活知识、改生产配置或对外发送。
- 文档引用与脱敏：本文及后续记录不写机器绝对路径、会话 ID、姓名/受试者等隐私数据；脱敏按 4.8。

---

### 6.5　研发团队与产品专家协作、交接模板与停线条件

- **角色区分**：ZCode 研发团队（产品负责人、架构师、开发、测试/QA、知识工程、领域复核与开发总监）是工程执行与工程审查团队，负责拆票、实现、自检、独立审查与测试；产品专家与临床/医学统计专家是业务域裁定方，负责业务口径、临床意义 δ、样本与安全判据及最终签核。研发团队不得以工程意见替代业务裁定，也不得代签。
- **同 issue 相互挑战流程**：每票在产品、架构、测试、开发之间于同一 issue 上公开相互挑战（不得私下定论或代人回答）；由原提问人或原实现人**原人答辩**并提交自检证据（命令、退出码、输出摘录、`git diff --stat`、失败注入与回执）；随后由独立 clinical-dev-director 审阅真实 diff 与调用链，通过后由独立 QA 复测，最后由**原提问人复核**关闭；业务或不可逆事项升级产品/临床专家裁定与签核。
- **交接模板（每次挑战/交接按此填写）**：

```text
issueId / 票号：
from → to（原提问人必须保留）：
对象：文件:行号 / 回执号 / runId / 文档行
争议或阻断点（一句话）：
己方证据：命令 + 退出码 + 输出摘录 / diff --stat / 失败注入 / 回执摘要
要求对方动作：答辩 / 补证 / 修复 / 复审 / 复核
原人答辩（不可代答）：
结论：接受 / 退回 / 待补（附理由与后续动作）
截止时间与停线判定：
```

- **停线条件**（任一出现立即停线，不合并、不进 QA、不验收）：关键路径争议未关闭或只由非原人代答；要求证据缺失或只有口头结论；clinical-dev-director 给出 `CHANGES REQUESTED` 未修复复审；原提问人未复核；同文件并行写或重门禁并行；越界修改 `upstream/`、权限或生产配置；未授权自动提交/激活/外发或代签；把 `NOT_RUN`、合成数据、工程下界 >0 写成已验收或临床有效。停线由主会话/项目负责人协调，解除须补齐证据并经原提问人复核；不可逆或业务裁定交产品/临床专家决定。

## 7　与姊妹文档的对应关系

- 问题背景、整改项清单与验收范围见 [DSH-EXPERT-LEARNING-REMEDIATION-20261222](DSH-EXPERT-LEARNING-REMEDIATION-20261222.md)。本文的 EL-01 ～ EL-18 与其整改主题一一对应：EL-01/03 对应基线冻结、最小存储与签发器；EL-02 对应失败隔离；EL-04～06 对应协作、评分联合切换与调度；EL-07～12 对应知识快照、受信检索、证据反馈、经验模式、纠错与学习激活；EL-13～16 对应工作台、edc-build、其余三插件与预登记评测放行；EL-17/18 对应灰度回退与最终验收。执行顺序按 2.6（01→03→02→04→与 04 联合切换 05），编号非顺序。
- 若两文出现口径差异，以姊妹文档及主会话/用户裁定为准，并回改本计划编号与口径，不擅自改变结论。
