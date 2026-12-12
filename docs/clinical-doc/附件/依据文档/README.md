# 架构与需求评审包（2026-12-08）

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../01-系统架构设计.md)）。

用途：评审《架构核心设计（定稿 1.0）》与《详细需求说明书（定稿 1.0）》及其全部关联内容。本文件夹是 2026-12-08 生成的一份只读拷贝，权威文本在 `docs/` 原位并继续维护；两者不一致时以原位为准。

布局说明：两份定稿与被引文档在本包根目录，12 份 ADR 在 `adr/` 子目录——这样包内文档的相对链接（定稿 ↔ 需求书、定稿 → `adr/`、ADR → `../文档`）全部保持可解析。

## 1. 评审对象

| 文件 | 说明 |
|---|---|
| DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md | 架构核心设计，定稿 1.0（1444 行）。评审入口：§8 决策记录、§9 演进路线、§10 当前实现与进度、§11 对标与独立审查、§12 异常处置 |
| DSH-AGENT-PLATFORM-REQUIREMENTS-20261208.md | 详细需求说明书，定稿 1.0（529 行、185 条）。评审入口：第 8 章外部输入与前置条件、第 5 章追溯矩阵、第 6 章批次 |

## 2. 配套决策（adr/ 目录，共 12 份）

| ADR | 状态与关系 |
|---|---|
| ADR-0006 至 ADR-0012 | 本次定稿新立，均已接受、未实施（状态见各自文件头） |
| ADR-0005 | 被 ADR-0006 修订（文件头有 2026-12-08 修订指引） |
| ADR-0001 至 ADR-0004 | 现行决策链上游，被 ADR-0006/0007/0008 引用 |

## 3. 被引权威文档（本包根目录，共 27 份）

| 主题 | 文件 | 与评审的关系 |
|---|---|---|
| 决策与签署 | ARCH-G0-DECISION-REGISTER-20261204.md | G0 十二项登记册；架构 §8.3 逐项对照，ADR-0010 是其第 2、4、5、6 项的开发阶段范围批准 |
| 决策与签署 | H-SIGNOFF-REGISTER-20261205.md | 待签登记表；ADR-0009 签核二分的对象 |
| 知识体系 | ENTERPRISE-KNOWLEDGE-ARCHITECTURE.md | 知识库架构 0.3；架构 §5 整理稿的上位文档，ADR-0007 引其演进表 |
| 知识体系 | KNOWLEDGE-AGENT-CONTRACT.md | 知识智能体合同；ADR-0005/0006 的依据 |
| 知识体系 | PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md | 验证合同（激活两道门）；PD-07 与 ADR-0006 D5 不改变其两道门 |
| 知识体系 | KNOWLEDGE-ARCHITECTURE-DEFECTS-20261204.md | K-01 至 K-06；ADR-0006 处置 K-06 |
| 知识体系 | DEV-D35-KNOWLEDGE-GOVERNANCE.md | 知识治理手册；ADR-0008 引其 §2.7 绑定与消费 |
| 知识体系 | DSH-AGENT-LEARNING-DEVELOPMENT.md | 持续学习平台开发设计；ADR-0005/0007 的依据 |
| 知识体系 | DSH-AUDIT-REMEDIATION-DEVELOPMENT-PLAN-2026-11-27.md | L01-A/B/C 任务定义；ADR-0005 的依据 |
| 合同 | PLATFORM-RUN-LIFECYCLE-CONTRACT.md | 运行合同（目标合同）；架构 §4.12、§12 引其 §8 |
| 合同 | PLATFORM-APPLICATION-RELEASE-CONTRACT.md | 发布合同（目标合同）；PD-07 的发布面 |
| 合同 | ENTERPRISE-IDENTITY-AND-DATA-CONTRACT.md | 身份与数据合同；IDN 域的上位文档 |
| 合同 | DEV-D03-IDENTITY-ISOLATION-DESIGN.md | 身份隔离设计（DEV-D03）；ADR-0008 D6 引其 D11、N-16 |
| 需求上游 | CLINICAL-WORKBENCH-REQUIREMENTS.md | 工作台需求 v0.1；37 条由需求书承接（需求书 §5.2） |
| 需求上游 | DVP-KNOWLEDGE-TRAINING-SYSTEM-REQUIREMENTS.md | 训练系统需求说明书 v1.0；工单追溯见需求书 §5.2 |
| 需求上游 | DVP-KNOWLEDGE-TRANSFER-ARCHITECTURE.md | DVP 知识转移架构；训练与转移裁定来源 |
| 需求上游 | DVP-KNOWLEDGE-TRANSFER-DEVELOPMENT.md | DVP 知识转移开发手册；ADR-0008 引其「禁止文件口回落」 |
| 需求上游 | DVP-KNOWLEDGE-TRANSFER-HANDOFF-2026-12-03.md | 交接 03（12-03 裁定清单）；架构 §4.12、附录 C 逐条对照的对象 |
| 治理与边界 | DSH-PLATFORM-SECURITY-DATA-AND-CLINICAL-GOVERNANCE.md | 安全数据临床治理（R0–R3）；ADR-0012 的治理口径来源 |
| 治理与边界 | CLINICAL-ROLE-KNOWLEDGE-BASELINE.md | 临床角色基线 v0.1；架构 §4.3 岗位字典来源 |
| 治理与边界 | DEV-D02-PACKAGE-BOUNDARY-PLAN.md | 包边界计划；C-05 决定采用其路径 B（需求 ENG-06） |
| 治理与边界 | UPSTREAM-BASELINE.md | 上游基线；架构附录 A 标注 rc.1/rc.5 冲突待修（ENG-05） |
| 治理与边界 | DSH-PLUGIN-DEVELOPMENT-STANDARD.md | 插件开发规范 v1.0；现行开发约束，评审结论不得与其冲突 |
| 缺陷与验收台账 | H-INDEPENDENT-AUDIT-20261205.md | 独立缺陷台账（REG 系列）；架构 §7 引 REG-13 |
| 缺陷与验收台账 | H-DELIVERY-REPORT-20261204.md | 交付报告；架构 §10 门禁数字的出处 |
| 缺陷与验收台账 | PLATFORM-FAULT-RUNBOOK.md | 故障排查手册；架构 §12 现状列的证据之一 |
| 缺陷与验收台账 | DEV-D36-PILOT-DECISION.md | 试点决定（D36）；架构 §10.7 实证记录引用 |

## 4. 未收进本包

- 历史架构文档（11-25 目标架构、架构集 v1.1、11-26 设计稿、平台总架构 1.1 等）：已降为历史与专项输入，冲突清单见架构文档 §7.3。
- 进度、工单、演练、对比类文档：与本次定稿无直接引用关系。
- 权威全图见架构文档附录 A；本包只收「评审两份定稿时会被引用到」的部分。
- 包内被引文档（第 3 节 27 份）与 ADR-0001 至 0004 自身还引用了更多文档、源码与 upstream 路径，属第二层引用，不在本包内；需要时按其链接到仓库原位阅读。
- 评审入口（两份定稿、ADR-0004 至 0012、本 README）的包内链接全部可解析。

---

生成：2026-12-08，由《架构核心设计》附录 A 与七份新 ADR 的引用关系清单化而来。
