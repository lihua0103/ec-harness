# 企业 Harness 待签登记表（Sign-off Register）

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../01-系统架构设计.md)）。

用途：把 H04-03…H07-02 中**只能由外部具名主体作出**的验收决定集中登记。任一栏签署并附证据后，对应票即可由 NOT_RUN 转 PASS。

**本表不含任何人工预填签名。** 依计划 §8 证据封套与 §9 硬停止：签署必须记录「执行主体/复核主体及权限决定」，禁止代签、禁止硬写 PASS。`accept-enterprise-harness.mjs` 只承认 `evidence/<票>/signoff.json`，并拒绝 `agent:/bot:/model:` 等生成者主体。

**开发阶段（当前）**：7 票已由默认角色账号以 `stage=development` + `fixture=synthetic` 签署，用于把开发流水线跑到可验证状态；这些记录**不是**人工/临床/生产证据。真实环境或 `--fixture` 非 synthetic 时，Harness 会拒绝 `dev:` 账号，必须由具名人员重签。对应账号定义见 dev-accounts.ts（仓库原位 `../packages/platform-control/src/dev-accounts.ts`）。

| 票 | 开发签署账号 | 角色 | 现有证据级别 | 生产要求（目标级别） |
|---|---|---|---|---|
| H04-03 | `dev:qa` | QA_LEAD | E（工程证据） | QA 独立环境复验 → T，再具名重签 |
| H05-01 | `dev:publisher` | RELEASE_OWNER | E | 组织发布方 + 成本负责人具名重签 → Qᴮ/Pᴬ |
| H05-02 | `dev:publisher` | AUDIENCE_APPROVER | E | 受众批准人具名重签 → Pᴬ |
| H06-02 | `dev:admin` | ARCHITECT_OR_SECURITY | E | 架构/安全 + 真实第二 Runtime ADR 重签 → T |
| H06-03 | `dev:legal` | LEGAL_OR_SUPPLY_CHAIN | E | 法务/供应链具名重签 → Qᴮ |
| H07-01 | `dev:qc` | BUSINESS_QC | E（合成 fixture） | 独立业务 QC 以真实金标/盲测重签 → Qᴮ |
| H07-02 | `dev:pilot` | PILOT_OWNER | E（合成 fixture） | 试点负责人以真实受众重签 → Pᴬ（须晚于 H07-01） |

> **级别口径（REG-10）**：E=工程/单测/集成；T=目标环境实测；Qᴮ=独立业务 QC；Pᴬ=组织/试点批准。开发期 7 票全部只有 **E** 级证据；`accept-enterprise-harness.mjs` 打印 PASS 不等于达到 T/Qᴮ/Pᴬ，签署栏必须按目标级别填写。

基线：`c251a2b` · 更新 2026-12-05 · 工程侧证据见各票 `evidence/` 目录与决策单

---

## 一、QA 独立复验（解锁 H04-03）

| 项 | 内容 |
|---|---|
| 需要谁签 | QA 负责人（独立于开发与生成者） |
| 签什么 | `RC_REVERIFY_ACCEPTED`：确认 R0–R6 适用项、A10–A16、真实宿主业务与平台双样本、产物读回、撤回、灾备均已复验 |
| 工程侧已备 | `evidence/h04-03/rc-reverify.json`（依赖闭包摘要、环境事实、R0–R6/A10–A16 工程项状态） |
| 仍缺（须 QA 环境） | 真实宿主双样本、灾备 RPO/RTO 实测、A10–A12/A14/A16 环境级证据 |
| 执行包 | H-DECISION-H04-03-20261205.md（仓库原位 `H-DECISION-H04-03-20261205.md`）（环境清单、命令、逐项矩阵、封套） |
| 模板 | `evidence/h04-03/signoff.template.json` |

## 二、法务 / 供应链（解锁 H06-02、H06-03）

| 项 | 内容 |
|---|---|
| 需要谁签 | 法务（许可证义务）+ 供应链/IT 安全（SBOM、制品来源） |
| 签什么 | 每适配器一份 `ADAPTER_ADR_APPROVED` + `LICENSE_OBLIGATIONS_REVIEWED` + `SBOM_ACCEPTED` |
| 工程侧已备 | `evidence/h06-03/sbom.json`（CycloneDX 1.5，39 组件：MIT 27 / Apache-2.0 1 / UNDECLARED 7 / UNLICENSED 4；另有随包静态资产 ECharts 5.5.1 Apache-2.0 单列）、`evidence/h06-03/license-review.md`（本仓依赖图无 LGPL/MPL/GPL；libvips 与 libreoffice-kit 仅在上游宿主，须另行对账）、`plugins/dm-viz/pnpm-lock.yaml`（已补）、`runtime-adapter.ts` 契约 + `runtime-adapter-secondary.ts` 合成实现 + 并行隔离测试 |
| 仍缺 | 真实第二 Runtime 的许可证原文、制品签名/摘要、供应链准入；真宿主并行与升级回退证据 |
| 决策包 | H-DECISION-H06-20261205.md（仓库原位 `H-DECISION-H06-20261205.md`）（适配器 ADR 七项、SBOM 验收、签署栏） |
| 模板 | `evidence/h06-02/signoff.template.json`、`evidence/h06-03/signoff.template.json` |

## 三、组织发布策略与预算（解锁 H05-01、H05-02）

| 项 | 内容 |
|---|---|
| 需要谁签 | 组织发布方（A4/A5 授权与受众）+ 成本负责人（§9 TH-01/TH-02 预算上限与有效期） |
| 签什么 | `RELEASE_POLICY_SIGNED`（policyVersion、allowAudienceRelease、allowDefaultPromote、缩减阈值、canary 样本/窗口、expiresAt）+ `AUTONOMY_BUDGET_SIGNED`（TH-01/TH-02 各维度上限） |
| 工程侧已备 | `evidence/h05-01/rollout-drill.json`（A2 启/A3 停、A3 启/A4 停、租约超时、崩溃恢复、预算触顶矩阵）、`evidence/h05-02/staging-drill.json`（shadow 无副作用、canary 阈值、回归报警、A5 需批、缩减保护、撤回、策略过期） |
| 仍缺 | 真实目标域与隔离开关、组织预算数字、观测窗口时长、生产自动晋级编排器 |
| 决策单 | H-DECISION-TH-20261205.md（仓库原位 `H-DECISION-TH-20261205.md`）（TH-01…TH-05 拟议值、`ReleasePolicy` 映射、签署栏） |
| 模板 | `evidence/h05-01/signoff.template.json`、`evidence/h05-02/signoff.template.json` |

## 四、独立业务 QC 与试点（解锁 H07-01、H07-02）

| 项 | 内容 |
|---|---|
| 需要谁签 | 独立业务 QC（与生成者分离）+ 项目方/QA/IT（试点受众条件）+ Ops（灾备） |
| 签什么 | `BUSINESS_QC_VERIFIED`（范围、版本、金标/盲测、独立复算、偏差、QC-01/02/03）→ 再以同范围同版本 `PILOT_APPROVED`（培训、反馈、退出指标、撤权复测、灾备窗口） |
| 工程侧已备 | `evidence/h07-01/qc-readiness.json`（`engineering_all_pass=true`，5 项外部阻塞）+ `qc-matrix.md`、`evidence/h07-02/revoke-drill.json`（20/20 子项 PASS，5 项外部阻塞，0 findings；含悬空指针失败关闭 BP-01/BP-02）、`fixtures/s1-listing-rerun` 受控再冻结后 65/65 |
| 仍缺 | 真实项目资格与 SOP、真实金标/留出/盲测样本、独立人员复算、真实受众撤权、RPO/RTO 实测、培训与退出记录、受控冻结制品 digest |
| 决策包 | H-DECISION-H07-20261205.md（仓库原位 `H-DECISION-H07-20261205.md`）（QC 口径、试点五项、停止规则、两段式签署） |
| 模板 | `evidence/h07-01/signoff.template.json`、`evidence/h07-02/signoff.template.json` |

---

## 五、§9 阈值一览（拟议，待组织签署）

| ID | 阈值 | 拟议值 |
|---|---|---|
| TH-01 | 自主预算 | 单 Run 200 万 tokens / ￥50；Episode 50 万；项目日 300 万 + ￥5,000；组织日 2,000 万 + ￥30,000；单 Run 2 小时、500 次工具、外联 20MB；深度 4 / 扇出 8 |
| TH-02 | 租约与容量 | 重试 3 次 / 退避窗口 10 分钟；并发 区域 4 / 插件 2 / Runtime 2；租约 TTL 60s / 心跳 20s；outbox 积压 1,000 条或 5 分钟；p95 ≤ 3s、p99 ≤ 10s |
| TH-03 | 技术验证与发布 | claims 覆盖 100%；canary ≥ 20 Run / 72h；关键指标 0 回归、非关键 ≤ 2%；缩减 ≤ 2 条或 10%、覆盖 ≥ 80%；撤回传播 ≤ 5 分钟 |
| TH-04 | 业务 QC | 每场景 ≥ 30 例；准确率 ≥ 95%、一致性 ≥ 98%、假阳 ≤ 2%、漏项 ≤ 1%、未决 ≤ 5% |
| TH-05 | 灾备与撤权 | RPO ≤ 15 分钟、RTO ≤ 2 小时；撤权传播 ≤ 60 秒；审计导出 ≤ 5 分钟；留存 ≥ 5 年（拟议） |

以上数字全部为拟议值，详见 H-DECISION-TH（仓库原位 `H-DECISION-TH-20261205.md`）。签署前不得作为生产上限引用。

---

## 签署后的处理方式

1. 签署人复制对应模板 `signoff.template.json` 为 `signoff.json`，填写 `decision: "ACCEPTED"`、`scope`、`signer`、`role`、`date`、`evidence_ref`。
2. Harness 已内置签署闸：存在有效 `signoff.json` 时该票转 PASS，否则保持 `NOT_RUN`；无需改代码。
3. 重跑 `node scripts/accept-enterprise-harness.mjs --all` 复验，并保留输出作为签署后的证据。

在此之前，该票状态**保持 NOT_RUN**——这是计划的强制要求，不是遗漏。
