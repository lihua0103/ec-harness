# DEV-D01 基线冻结、工作范围与恢复语义裁决建议

**工单 D01 · 泳道 P · 2026-11-26 · 类型：候选基线文档（非发布批准、非承诺工期）。**
依据：[任务书](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L44)（D01 = 冻结基线、工作范围与 ADR 冲突裁决，验收见 [#L84](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L84)）、[架构评审稿 1.1](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#L17)、[插件开发规范](DSH-PLUGIN-DEVELOPMENT-STANDARD.md#L51)、[ADR-0002](adr/ADR-0002-WORKER-EXECUTOR.md)、[运行合同](PLATFORM-RUN-LIFECYCLE-CONTRACT.md)。

本文件是本会话唯一写入；未修改、未提交、未推送、未切分支，未启动服务、未运行 `verify-all`/构建/安装，未读取临床正文、密钥或会话转录。测量时间 2026-11-26 12:01（本地）。凡未在本会话实测的事实一律标 `NOT_RUN` 并在 §5 汇总。

---

## 1. 候选出处台账

### 1.1 外层公司仓库

| 项 | 实测值 | 命令 |
|---|---|---|
| HEAD | `5e695966446546621900ef243d0f9300eee6211f` | `git rev-parse HEAD` |
| 分支 | `feat/enterprise-platform-20261125` | `git rev-parse --abbrev-ref HEAD` |
| 精确 tag | 无（`fatal: No names found`） | `git describe --tags --exact-match` |
| 工作树差异 | 23 个已修改 + 21 个未跟踪 = 44 路径（清单见 1.2） | `git status --porcelain=v1` |
| Node | `v24.9.0`（与 `.nvmrc` 一致） | `node --version` |

**裁定**：HEAD 单独不构成候选出处。21 个未跟踪路径（11 份平台设计文档、3 个源码文件 `assembly.ts`/`assertion.ts`/`errors.ts`、5 个新测试、`dp06-verify.log` 与 `notes/`）尚在工作树中、不在该 commit 内；架构稿 §2 已用同一措辞限定"引用的是观察时工作树，不等同于该提交的发布制品"。因此首期唯一候选出处必须表述为：

> **`外层 commit 5e69596…` + `该测量时工作树快照（由 D02/D08 生成可重算摘要）` + `上游 commit 9c2670d…` + 五契约引用（1.4）**

只引用 commit、或只引用工作树，都不满足 D01 的"唯一候选出处"验收。

### 1.2 工作树差异清单（只列路径）

**已修改（23）**

```text
.claude/rules/new-session-model.md
.claude/skills/start-all-services/SKILL.md
docs/LOCAL-SERVICES-STARTUP.md
docs/README.md
packages/platform-control/README.md
packages/platform-control/src/artifact-verify.ts
packages/platform-control/src/bootstrap.ts
packages/platform-control/src/child-worker.ts
packages/platform-control/src/config.ts
packages/platform-control/src/doctor.ts
packages/platform-control/src/index.ts
packages/platform-control/src/service.ts
packages/platform-control/src/store.ts
packages/platform-control/src/worker.ts
packages/platform-control/tests/artifact-verify.test.ts
packages/platform-control/tests/child-worker.test.ts
packages/platform-identity/README.md
packages/platform-identity/src/index.ts
scripts/setup-worker-profile.cjs
scripts/start-all-services.ps1
scripts/verify-all.cjs
scripts/verify-all.test.cjs
scripts/workbench-deployment.cjs
```

**未跟踪（21）**

```text
docs/DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md
docs/DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md
docs/DSH-CLINICAL-PLATFORM-DELIVERY-TICKETS.csv
docs/DSH-PLATFORM-CAPABILITY-LIFECYCLE.md
docs/DSH-PLATFORM-CONTEXT-AND-OPEN-QUESTIONS.md
docs/DSH-PLATFORM-CURRENT-STATE-AND-CODE-SCAN.md
docs/DSH-PLATFORM-DEVELOPMENT-PLAN.md
docs/DSH-PLATFORM-EVOLUTION-AND-IMPLEMENTATION-PLAN.md
docs/DSH-PLATFORM-HARNESS-DESIGN-INTENT.md
docs/DSH-PLATFORM-SECURITY-DATA-AND-CLINICAL-GOVERNANCE.md
docs/DSH-PLATFORM-TARGET-ARCHITECTURE.md
dp06-verify.log
notes/
packages/platform-control/src/assembly.ts
packages/platform-control/tests/assembly.test.ts
packages/platform-control/tests/dispatch-idempotency.test.ts
packages/platform-control/tests/worker-isolation.test.ts
packages/platform-identity/src/assertion.ts
packages/platform-identity/src/errors.ts
packages/platform-identity/tests/assertion.test.ts
scripts/setup-worker-profile.test.mjs
```

这 44 个路径横跨 §4 的 P/I/Q 三泳道写入范围，本会话只能观测、不能核实其归属（见 §5 U07）。这是 S1 期间六个并行工单共用的工作树，任何"冻结"都必须以写时快照为准，并承认快照会随其他泳道推进而漂移——本清单是 12:01 的点测；其后出现的 `docs/DEV-D06-QA-TRACEABILITY.md`、`docs/DEV-D07-DVP-LISTING-PILOT-SCOPE.md` 及本文件即为例证，它们不在上述计数内。

### 1.3 上游引擎 checkout

| 项 | 实测值 | 命令 |
|---|---|---|
| 引擎 HEAD | `9c2670d3bce5275e0d1610272958121af87787bb` | `git -C upstream/deepseek-harness-git rev-parse HEAD` |
| 包名/版本 | `@deepseek-ai/dsh-root` `0.2.2-rc.5` | 读 `upstream/deepseek-harness-git/package.json` |
| checkout 清洁度 | 干净（porcelain 空） | `git -C upstream/deepseek-harness-git status --porcelain` |
| HEAD 提交 | 2026-11-18 `Merge pull request #8728 from … worktree-release-dsh-0.2.2-rc.5` | `git log -1` |
| 精确 tag | **本地不存在** `dsh-v0.2.2-rc.5`；仅 `dsh-v0.2.1-rc.5 → b830ec950faba0a46dda564be3e2d854afed94f1` | `git tag -l '*rc.5*'` / `git describe --tags --exact-match` |

**出处唯一性核查** —— 目录里存在四个 `upstream/*` 条目，只有一个可用：

| 路径 | 状态 | 实测 |
|---|---|---|
| `upstream/deepseek-harness-git/` | **唯一有效引擎 checkout** | HEAD `9c2670d…`，版本 `0.2.2-rc.5` |
| `upstream/deepseek-harness/` | 中断的 shallow clone，不可用 | `.git/HEAD` = `ref: refs/heads/.invalid`，有 `shallow.lock`，无 `package.json` |
| `upstream/download-fcc0ad462172/` | 非 git 仓库 | `git -C` 解析回外层仓库 `5e69596…` |
| `upstream/download-fcc0ad462172-long/` | 非 git 仓库 | 同上 |

结论：候选出处在物理上唯一可定为 `upstream/deepseek-harness-git/`，但路径解析存在两处陷阱（1.5），D08 的封套必须按**显式子目录**取引擎身份，而不是按 `upstream/` 推断。

### 1.4 五契约冻结基线（D01 验收项）

D01 要求"冻结工具/配置/会话/Client/安装五契约"。本轮冻结方式是**引用锁定 commit 的合同结论**，不是重新验证：

| 契约 | 冻结基线 | 来源 | 本轮状态 |
|---|---|---|---|
| 工具 | `defineTool`/`ToolExecution` 形状未变；新增结构化错误身份与 `ABORTED` 归一 | [规范 §2](DSH-PLUGIN-DEVELOPMENT-STANDARD.md#L59)，锚定 commit `9c2670d` | `NOT_RUN`（未跑包级测试，归 D02/D12） |
| 配置 | `cordis` 无差异；`dsh.client` 与 `dsh.bundle.*` 读取方无差异；新增 `dsh.bundle.platforms` 可写 `wsl` | [规范 §2](DSH-PLUGIN-DEVELOPMENT-STANDARD.md#L60) | `NOT_RUN` |
| 会话 | `SessionSnapshot` 新增必填 `historyWasPartial`/`historyLoadStatus`；本项目不调用 `loadOlder` | [规范 §2](DSH-PLUGIN-DEVELOPMENT-STANDARD.md#L61) | `NOT_RUN`；**与 §2 恢复语义直接相关**（会话快照字段决定"重建上下文"还是"复用会话"） |
| Client | 占用的 7 个 slot 名称/kind 未变；macOS 浮层需 `data-window-drag-exclude`（工作台已声明，测试 `packages/platform-workbench/tests/window-regions.test.ts`） | [规范 §2](DSH-PLUGIN-DEVELOPMENT-STANDARD.md#L62) | `NOT_RUN`（未跑该测试） |
| 安装 | `engines.dsh` 门禁未变；`dsh plugin add <tgz>` 路径不变；新增 `unexpected-package` 校验 | [规范 §2](DSH-PLUGIN-DEVELOPMENT-STANDARD.md#L63) | `NOT_RUN`（仓库外安装证明归 D02/D08） |

规范 §2 同时声明"该基线不是对未来 DSH 版本的兼容承诺"（[#L53](DSH-PLUGIN-DEVELOPMENT-STANDARD.md#L53)），升级须重核五契约（[#L78](DSH-PLUGIN-DEVELOPMENT-STANDARD.md#L78)）。

### 1.5 本轮实测复现的已知缺陷

`scripts/workbench-deployment.cjs:13-21` 的 `upstreamEngineCommit()` 执行 `git -C <root>/upstream rev-parse HEAD`（第 17 行）。本轮实测该命令返回 **`5e69596…`（外层仓库）**，`git -C upstream rev-parse --show-toplevel` 返回 `D:/project/company/ec-clinical-dsh`——即 `upstream/` 不是仓库，git 上溯到公司仓库。

这与任务书 [#L9](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L9)（"修复生成器 `[upstream/]` 取外层 commit 的问题"）和架构稿 [#L36](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#L36) 的记载一致，本轮由实测确认。**修复责任的工单是 D08，不是 D01**；D01 只负责把它登记为候选出处不可信的既知原因，并禁止在任何封套/摘要中把该字段当作引擎身份。

---

## 2. 恢复语义冲突裁决建议

### 2.1 冲突原文与锚点（含任务书锚点更正）

| 案 | 原文 | 锚点 | 文件效力 |
|---|---|---|---|
| **A 案（新 Run）** | "一个 Run 一个 worker home/session；恢复/重试生成新 Run，不静默复用旧队列。" | [ADR-0002 实现约束 6](adr/ADR-0002-WORKER-EXECUTOR.md#L39) | **已决策**（[状态行](adr/ADR-0002-WORKER-EXECUTOR.md#L3)） |
| **B 案（同 Run 恢复）** | "恢复用于同一 Run 的技术中断：保留 runId、原 session 与 runtimeLock，增加 launch epoch，重新获得租约；先确认旧进程树已退出……不能确认旧执行是否存活时，只允许对账/停止。" | [运行合同 §1 首期规则](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L24)，另见 [#L42](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L42)（runtimeLock）、[§5 #L103](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L103)、[§8 R09 #L136](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L136) | **目标合同，未实现或运行验证**（[状态行](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L3)） |

**锚点更正**：任务书写"运行合同 §4"。§4 是"取消与完成竞争"（[#L72](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L72)），**不含**该句；"非终态同 Run 恢复"实际在 §1（#L22–24），并在 §5（#L103）和 §8 R09（#L136）复述。后续引用一律用 §1/§5/R09。

两案并非严格互斥：合同把"普通重试"（新 Run、新 home、新 session，[#L22](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L22)）与"技术中断恢复"（同 Run、epoch+1）分成了两档；ADR 只写了前者并禁止"静默复用旧队列"。真正的冲突点是：**首期是否把第二档（同 Run 恢复）作为可自动执行的路径**。

### 2.2 两案适用条件

| 维度 | A 案：恢复/重试一律新 Run | B 案：非终态同 Run 技术恢复 |
|---|---|---|
| 适用前提 | 默认；无需额外证明 | 仅当：单机监督器存活、**旧进程树退出可证实**、engine home 与持久存储兼容、runtimeLock 未变、旧执行无未核对外部副作用、变更未触及能力集合 |
| 不适用 | — | 取消已请求（[§4 #L85](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L85) 禁止静默清掉取消并恢复该 Run）；跨 home/跨机；授权已变更；UNKNOWN 未结清（[#L22](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L22)） |
| 上下文 | 平台按获准历史消息/裁定/工件引用重建，记 context manifest | 沿用原 session；未消费输入边界须仍可证（[§2 #L30](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L30)） |
| 成本 | 重建开销、重复模型/工具调用 | 复用会话，避免重建；但恢复本身要求对账与驻留证据 |
| 可自动执行条件 | 需先确认旧执行已停止并核对副作用，**再生成新 Run**——这一步本身也不是无条件的 | 需专属 ADR 批准（任务书 [D20 #L110](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L110)"仅按批准 ADR 实现恢复"） |

### 2.3 风险与影响面

**A 案风险**：上下文重建保真度（会话快照字段刚变更，见 1.4"会话"）、重复模型调用成本、新 home 下工具/知识绑定需再验；若把"新 Run"做成自动重发，会违反 [§2 #L46](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L46)"不自动重发同一输入"。

**B 案风险（更陡）**：
1. **双跑/双写**——旧进程未证实退出即恢复，等于同一 root session 两个写入者，直接违反[合同 §1 #L24](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L24)与 [§3 #L68](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L68)"先证明旧进程被终止"。
2. **旧队列复活**——ADR-0002 禁止的"静默复用旧队列"正是 B 案最容易退化成的东西（尤其当 SDK 只提供会话续接而无真正 resume 语义时）。
3. **撤权绕过**——恢复时若沿用旧授权状态，会违反[架构 §4.1 #L78](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#L78)"每次创建/恢复重新校验当前授权"。
4. **epoch 语义未定义**——合同要求"增加 launch epoch"，但现有 `launch_attempts` 只有 `fencing_token`，无 `epoch` 列（[store.ts:739-755](../packages/platform-control/src/store.ts#L739)）；epoch 与 fencingToken、leaseEpoch 三者关系无用例或类型约束，实现时必然自造语义。

**影响面（按代码实测）**：

| 影响面 | A 案 | B 案 |
|---|---|---|
| 存储 schema | 无变更 | 需给 `runs`/`launch_attempts` 增列：`epoch`、session binding 引用、runtimeLock（现 `runs` 仅冻结 `release_digest`/`plan_digest`，[store.ts:679-695](../packages/platform-control/src/store.ts#L679)） |
| 控制面派发 | 复用现有 `fencingToken`（[service.ts:242](../packages/platform-control/src/service.ts#L242)）与 `dispatch_claims`/`outbox`（[store.ts:852-873](../packages/platform-control/src/store.ts#L852)） | 需 epoch 级 fencing、按 launchId 的旧写拒绝、租约重获（`leaseExpiresAt` 已有，[service.ts:2894](../packages/platform-control/src/service.ts#L2894)） |
| 启动对账 | 不变 | 需把 `reconcileOrphans`（[service.ts:3010-3036](../packages/platform-control/src/service.ts#L3010)）从"一律 UNKNOWN"改为"先证退出→可恢复"分支 |
| Worker 执行器 | 不变 | 需 engine home/session 复用、SDK resume 能力实证（[架构 §3 #L52](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#L52) 只保证 prompt 排队确认） |
| 身份 | 新 Run 重新校验 | 恢复路径同样必须重新校验，且要证明旧 token 失效 |
| 测试 | 复用 `dispatch-idempotency`/`worker-isolation` | 新增 R09 双路径用例、旧进程仍活（R05）、终态不可再激活（[§5 #L103](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#L103)） |
| 工作台/UI | 需展示"上下文已重建" | 需展示 epoch/恢复次数；不得把恢复做成"重试成功"按钮（[架构 §4.1 #L80](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#L80)） |
| 知识绑定 | 新 Run 重新取固定绑定 | 恢复须证明绑定未漂移；撤回后不得恢复旧正文 |

### 2.4 现行实现（第三事实，非两案之一）

`bootstrap.ts:98-103` 保证"启动对账先于调度"；`service.ts:3010-3036` 把 `STARTING`/`RUNNING` 的孤儿 Run 一律置 `UNKNOWN`（原因 `HOST_RESTARTED_RECONCILIATION_REQUIRED`）并清租约，**既不自动建新 Run，也不恢复同 Run**。代码中不存在 `runtimeLock`、`launchEpoch` 或同 Run 恢复路径（全仓检索无命中）。因此当前运行行为是保守的第三条路：**UNKNOWN + 人工对账**，由操作者决定后续动作。

### 2.5 推荐与结论

**推荐：首期以 A 案为唯一自动路径，B 案冻结为"待批准能力"。**

理由（按权重）：
1. **文件效力**：ADR-0002 是"已决策"，运行合同是"目标合同，未实现或运行验证"；冲突未裁决时以已决策 ADR 为准，这也正是任务书 S1 硬门槛的要求（[#L29](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L29)"恢复语义仍未裁决时禁实现自动恢复"）。
2. **风险不对称**：B 案实现错误直接产生双跑/双写/撤权绕过（数据完整性与权限事件）；A 案实现错误只增加成本与重建失真，可被 QC 与用户可见事实吸收。
3. **依赖未证实**：B 案依赖 SDK 同 session 恢复能力，而锁定版 SDK 文档只承诺排队确认与等待语义（[架构 §3 #L52](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#L52)），本会话 `NOT_RUN`。以未证实的上游能力做首期自动路径，违反规范"不能因包名未变就假定兼容"的精神。
4. **改动面最小**：现行实现已落在 A 案一侧（2.4），B 案需 schema 迁移 + 派发/对账/执行器/测试五处联动，且与 D20（结算/恢复与可审计场景准入）工期直接冲突。
5. **可逆性**：A 案不妨碍以后升级到两档语义；B 案一旦上线，回退要处理已恢复的 Run 与 epoch 历史，成本高。

**结论标注：待平台负责人确认；未确认前禁实现自动恢复。** 确认前的过渡规则（建议直接作为 D20/D21 的实现约束）：

- R1 未结清状态（`STARTING`/`RUNNING` 且旧执行不可证、`UNKNOWN`、取消在途）**只允许对账/停止**，不新建 Run、不重发输入。
- R2 自动路径只做一件事：把非终态孤儿置 `UNKNOWN` 并清租约（= 现状），UI 呈现"未知 + 对账入口"，不提供"一键重试成功"。
- R3 操作者确认旧执行已停止且副作用已核对后，才可手动创建新 Run（新 home、新 session、记 context manifest）。
- R4 若负责人选择 B 案，须先立 ADR-0003 明确：epoch 与 fencingToken/leaseEpoch 的关系、旧进程退出的**可接受证据集**与判定者、SDK resume 实测报告、撤权复核点、以及"旧队列不可复活"的落地断言；通过后方可改 `reconcileOrphans`。

---

## 3. 首期范围表

依据任务书 §1（[#L7](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L7)–[#L9](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L9)）与架构稿 §7 首个纵向切片（[#L144](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#L144)）。两列严格分开：左列是**工程开发范围**（做到可 `ENGINEERING_VERIFIED`），右列是**试点放行范围**（可进入 `PILOT_APPROVED` 的最小组合）。证据等级定义见任务书 [#L171](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L171)。

| 链路 | 工程开发范围（ENGINEERING_VERIFIED 目标） | 试点放行范围（PILOT_APPROVED 目标） | 放行门闩 |
|---|---|---|---|
| **① DVP 候选规则首链** | 合成/公开方案 → 原生工作台（原生 Chat 保留，右栏显示运行/成果）→ 受管 Run（冻结发布、输入、模型、知识引用）→ 固定知识版本 → 可追溯候选工件（不可变封存）→ 独立 QC 接口。规则条件、来源、阈值/单位、缺失不编造可逐条核对。 | 仅交付**候选**；限定「插件版本 × 场景 × 项目 × 员工权限 × 风险等级」组合；只读获准资料、只产出候选；**不**改 EDC/发质疑/锁库/替代最终判断（[架构 §8.2 #L165](DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md#L165)）。真实资料前仅合成/公开方案。 | D13 冻结夹具；D24/D25 独立复核；真实资料需 S5-D3 书面许可（[#L36](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L36)）。 |
| **② Manual Listing 换批次链** | 同应用换批（新输入修订、旧修订只读）、独立 R 复跑、新工件修订、**旧 QC 不继承**；两冻结批次 A/B 有可核验差异；关键键/覆盖/命中/边界可对账。 | 单一 Listing 类型（类型由 D07 冻结；PK 方法保留为领域内部能力，不作业务入口）；只输出候选与对账结果，不自动外发。 | D13 夹具 A/B；D31 换批复跑复核；D37 在锁定 RC 上重复。 |
| **③ 合成夹具先行** | 夹具冻结（方案修订/页表参照、ALS 结构、空结果、边界、反例）、黄金/盲测摘要可重建、**评测答案不出现在模型可读范围**。 | 合成/公开演示可对指定员工开放，作为体验与验收准备；不得据合成结果声明业务合格或临床适用。 | D13 验收；留出集只由独立评阅访问（[#L122](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L122)）。 |
| **横切（两列共同）** | 受管执行域隔离（受权身份、只读批准制品、受限工作区）；运行/输入/工件/审计可追溯；刷新/重连/历史可复现。 | 员工 Chat 永远原生；正式受治理执行走受管 Run；共用 Web Host 不执行真实项目任务（[#L7](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L7)）。 | D10/D15/D22；ID/ISO 证据缺失即 BLOCKED。 |

**首期明确不做（两列皆无，亦不得作为延迟安全出口的理由）**：另造 Chat/Agent loop、跨区多活、自动外发/改 EDC/锁库、合规电子签名能力、后训练、向量集群、插件市场、全业务一次迁移、第二地区、第三插件形态、正式员工原生业务执行（[#L8](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L8)；EX01–EX03 不计入首期 215 人日）。

**范围变更规则**：范围变化由业务负责重新签署（[#L89](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L89)）；技术候选、独立 QC、业务放行、QA 决定分栏记录，不得互相折算（[#L171](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L171)）。

---

## 4. 共享文件组唯一写者表

依据任务书 §2 泳道表（[#L18](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L18)–[#L23](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L23)）与"每票一个写入负责人"（[#L25](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L25)）、项目约束"同一组文件只允许一个写入负责人"（[CLAUDE.md](../CLAUDE.md)）。

| 文件组（写入根） | 唯一负责人泳道 | 边界与例外 |
|---|---|---|
| `packages/platform-runtime/`；`packages/platform-control/` 的 `service`/`store`/`bootstrap`/`registry` 及 adapter glue；发布/装配脚本（`scripts/workbench-deployment.cjs`、`scripts/verify-all.cjs` 等）及其实例测试 | **P** | 跨包 API、manifest 与锁的迁移由 P 集中合入（#L18） |
| `packages/platform-identity/`；`packages/platform-control/` 的 `identity-access`/`http`/`api-cli`/`child-worker`/`worker`/`config` 及相应测试；受管部署与运行身份 | **I** | 涉及 `service`/`store`/`bootstrap` 的改动**只提交评审过的接口给 P**，不得同改（#L19） |
| `packages/platform-workbench/`（含 `employee-web.patch.yml`）与员工 Web patch/应用脚本 | **W** | 不变更引擎源码、控制面业务状态或旧 Chat（#L20） |
| `packages/platform-knowledge/`；验证执行器；知识迁移脚本 | **K** | Control 绑定/outbox 接线以评审过的 API 交 **P 单写**（#L21） |
| `.github/workflows/verify.yml`；聚合验证与验收矩阵；独立验证夹具/报告目录 | **Q** | 不得改实现测试断言冲抵缺陷；远端保护设置归仓库管理员（#L22） |
| DVP/Listing 评测夹具、适用范围、操作证据与独立复核记录 | **B** | 领域代码如需修改，由领域维护者**独占插件目录**；共用 manifest 由 P 协调（#L23）；生成与最终评阅须分人 |
| `docs/adr/`、候选清单与基线文档（本票产物） | **P（D01）** | 后续修订须经 D01 负责人；本文件是本会话唯一写入 |
| 跨泳道公共 manifest / bundle 锁 / 版本钉 | **P** | "集中合并"不授权覆盖他人未提交工作（#L25） |

**切分风险点（实施时按此执行）**：
1. `packages/platform-control/` 被 P 与 I 同时覆盖——**必须按子路径切分**（P: `service/store/bootstrap/registry`；I: `http/api-cli/child-worker/worker/config/identity-access`），禁止"同文件内各改一段"。
2. `scripts/verify-all.cjs` 同时是 P 的发布/装配脚本与 Q 的聚合验证入口——本轮按工单表归 P 写入，Q 只读并提证据；若 Q 需改，须先换手并记录。
3. 本工作树已有 44 个脏路径横跨 P/I/Q（§1.2），**D01 无法核实其泳道归属**，见 §5 U07；在归属确认前，任何泳道不得把该工作树当作"可自由重基线"的对象。
4. 已排队消息不构成协调达成（项目约束），接手须显式确认。

---

## 5. 未证实项清单（NOT_RUN / 待确认）

| ID | 事项 | 现状 | 影响 | 补证入口 / 责任 |
|---|---|---|---|---|
| U01 | 上游 tag `dsh-v0.2.2-rc.5` 与 commit `9c2670d` 的对应关系 | 本地**无**该 tag，仅有 `dsh-v0.2.1-rc.5`；规范 §2 #L53 称基线 tag 为该名 | 封套若按 tag 钉基，本机无法复现；只能按 commit 钉 | D02/D08；由上游发布核对，**不得猜 tag** |
| U02 | 五契约回归测试（工具/配置/会话/Client/安装） | `NOT_RUN`，本会话禁跑构建/安装/测试 | 1.4 的冻结仅为引用，不是本轮复验 | D02（依赖图与检查入口）、D12（CI 双 OS） |
| U03 | `verify-all`、包级测试、仓库外安装 | `NOT_RUN` | 任何"已验证"表述不成立 | Q/D12；须干净环境 + 项目支持的 Node |
| U04 | SDK 是否支持同一 root session 的技术恢复 | `NOT_RUN`；文档只承诺排队确认/等待语义（架构 §3 #L52） | B 案可行性的根本前提 | 恢复语义裁决前先做有界探针（不启用自动路径） |
| U05 | 同 Run 恢复所需的 schema/类型（`epoch`、runtimeLock、session binding） | 代码中不存在；`runs` 无这些列（store.ts:679-695），`launch_attempts` 无 `epoch`（store.ts:739-755） | B 案实现范围与迁移顺序 | ADR-0003（若选 B 案） |
| U06 | 本机 3095/3096 服务与部署状态 | 未检查（禁启动服务） | 不得据本会话推断运行面健康 | 运维/D15 |
| U07 | 44 个脏路径的泳道归属与是否有人在写 | 本会话只观测；其他工单并行 | 冻结快照可能与并发写入冲突；§4 的写者表此刻未被证明遵守 | 各泳道负责人；S1 每日复核 |
| U08 | `workbench-deployment.cjs` 摘要的实际覆盖范围（引擎/SDK 字节、依赖锁、全部 overlay、模型配置） | 只读了 `upstreamEngineCommit()` 路径缺陷；摘要字段覆盖未逐项复算（架构 §2.2 #L36 已列缺口） | 封套不可信的具体边界 | D08 |
| U09 | ADR-0002 状态"适配器已实现、进程监督/调度未实现"与现行 `dispatch_claims`/`scheduler`/fencing 实现的时序差 | ADR 日期 2026-11-11；现行代码已有派发/claim（service.ts:2841 附近、store.ts:867） | 若照 ADR 字面理解会低估现有能力；反之高估 | D02/D08 对账后更新 ADR 状态 |
| U10 | 数据安全开关（`.runtime/data-boundary.json`）当前取值 | 未读取 | 影响合成夹具是否会被当作"受控数据"处理 | 平台负责人；本会话不触碰运行缓存 |
| U11 | 试点/工程两列的具体人日与仅单工程师下的重排 | 任务书 [#L14](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L14) 明确不套用日历 | §3 范围表不含工期承诺 | 平台负责人/PM |

---

## 自检

- 每个事实均带源码路径（`file:line`）或文档锚点（`doc#Lxx`）；未实测者集中在 §5。
- 未读取临床正文、密钥、会话转录；未启动服务；未运行 `verify-all`/构建/安装；未提交、未推送、未切分支。
- 本会话唯一写入 = 本文件。
- D01 四项验收对应：唯一候选出处 → §1.1 裁定 + §1.3 唯一性核查；试点与工程范围分开 → §3；每个共享文件组唯一写者 → §4；未达成一致不得启用自动恢复 → §2.5 结论标注。