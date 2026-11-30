# DEV-D18 · 合成集成与身份隔离证据准备（S3 · Q 泳道）

| 项目 | 值 |
|---|---|
| 文件编号 | DEV-D18（**开发文档编号，非受控质量文件编号**） |
| 版本 | v0.1 · 2026-11-26（骨架初稿） |
| 工单 | D18 · DP06/12/13 · S3 · Q 泳道 · 6 人日 · P0 |
| 状态 | `TEMPLATE` — 未执行、未评审、未用于任何真实用途 |
| 交付物 | 本文件 + [`evidence/s3/`](../evidence/s3/README.md)（登记表骨架、负测模板、目标环境清单、机械校验器） |
| 依赖 | D06（追溯矩阵）、D12（CI 基线与边界门禁）、D08/D09（S2 前置证据）、D14–D17（S3 在途产出） |
| 下游使用 | D24 稽查轨迹彩排、D30 预放行清单、D36 QA 见证复检；S4 合成集成执行 |

## 0. 声明与使用边界

### 0.1 本包是什么 / 不是什么

**是：** ① D14–D17 每票的「产出 → 验收标准 → 证据命令 → 证据级别」映射矩阵；② S3 可合成执行与被目标环境阻塞的用例清单；③ 严格 `NOT_RUN` / `BLOCKED` 登记表（含逐条外部门闩）；④ 可直接执行的负测模板；⑤ 机械校验登记表结构的脚本与自测。

**不是：** 不是验证报告、不是环境验收记录、不是 QA 结论、不是放行依据。**本包没有任何已执行用例**：`evidence/s3/evidence-registry.sample.csv` 的 29 条记录全部为 `NOT_RUN`（16 条）或 `BLOCKED`（13 条），`check-evidence.mjs` 通过只证明登记结构成立。

**编写时状态（必须知道）：** D14/D15/D16/D17 由并行会话实施，本文件编写时其交付笔记尚未进入共享 notes。矩阵中的命令与测试文件名已逐个核对**存在于当前工作树**（48/48）；但这**不等于**各票已交付、已验收。S3-D5 快照冻结时须以各票交付笔记重新核对一遍，不一致处以交付笔记为准并更新本文件。

### 0.2 证据级别与状态

| 级别 | 含义 | 本包中的用法 |
|---|---|---|
| `NONE` | 尚未得出结论 | 所有 `NOT_RUN`/`BLOCKED` 记录 |
| `ENGINEERING_VERIFIED` | 代码/单测在本机或 CI 通过 | 只证明工程实现符合声明；**不得**充当目标环境用例结论（D06 §3.3 T5） |
| `ENVIRONMENT_VERIFIED` | 在目标受控环境实测通过 | GOV/ID/ISO 用例的最低级别 |
| `BUSINESS_QC_VERIFIED` | 独立业务 QC 复核 | 生成与复核分人，绑定确切输入与修订 |
| `PILOT_APPROVED` | 限定范围签署放行 | 不等同生产批准 |

状态词只用 `PASS` / `FAIL` / `BLOCKED` / `NOT_RUN` / `N/A`；`N/A` 必须写明批准范围。**未执行、未知、阻塞不折算通过。**

### 0.3 证据字段结构（任务书 §4 → 登记表列）

| 任务书 §4 要求 | 登记表列（`evidence-registry.sample.csv`） |
|---|---|
| 工单 ID、验收用例 ID | `ticketId`、`caseId`、`requirementId` |
| 环境与时间 | `environment`、`executedAt` |
| 受控需求/SOP 版本 | `requirementId`（RQ-xx，D06 §4 登记后追加条款） |
| release/plan/实际装配摘要 | `inputRef`、`artifactRef`（摘要或受控编号，不写路径） |
| 输入/工件引用 | `inputRef`、`artifactRef` |
| 预期/实测 | `expectedActual` |
| 失败或不适用说明 | `deviation`、`approvalScope` |
| 执行与复核主体 | `executor`、`reviewer`（PASS 时不得同一人） |
| 偏差/再验关联 | `deviation`、`notes` |
| 结果计数与阈值 | `resultCounts`（`pass=N fail=M total=N`）、`threshold`（TH-xx 或 `SUITE:all-pass`） |
| 阻塞来源 | `blockedBy`、`blockerOwner`、`blockerDue` |

## 1. 前置证据（D08 封套 / D09 授权）

D14/D15 的验收依赖这两票的产出；下列为可引用的前置证据入口，**不代表已通过验收**。

| D08/D09 验收要点 | 产出（文件/接口） | 用例 | 证据命令 | 最高级别 | 当前 |
|---|---|---|---|---|---|
| 封套分源身份与有效字节两段摘要、路径无关、拒绝凭据字段 | `release-manifest.ts`：`buildReleaseEnvelope`/`assertReleaseEnvelope` | `ENG-ART-01` | `cd packages/platform-control && node node_modules/tsx/dist/cli.mjs --test tests/release-envelope.test.ts` | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 篡改引擎 HEAD / patch / overlay / lock / bundle 被拒；开发替身拒绝 | `artifact-verify.ts`：`verifyReleaseEnvelope` | `ENG-ART-01` | 同上 + `tests/artifact-verify.test.ts` | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 两个安装路径等效制品重算一致 | `workbench-deployment.cjs` | — | 生成器集成需重建 `lib`（D08 笔记 BLOCKED 第 1 项） | `ENGINEERING_VERIFIED` | `BLOCKED` |
| 运行面接线：派发前调用 `verifyReleaseEnvelope` | `worker.ts`/`child-worker.ts`/`doctor.ts` + `deployment.json` 声明 | `ENG-ISO-02` | 见 §2.2 | `ENGINEERING_VERIFIED` | `BLOCKED`（D08 笔记 BLOCKED 第 2 项） |
| 断言校验失败关闭、外部主体头剥离、跨 org 拒绝、目录不可用不回落 | `platform-identity/src/transport.ts`、`identity-access.ts`、`http.ts` | `ENG-IDD-01` | §3.1 | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 六类操作（list/深链接/session/输入/工件/派发）按归属授权；派发为 service-only | `identity-access.ts`、`service.ts` 策略 | `ENG-AUTHZ-01` | §3.1 | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 企业模式缺验证器/目录时拒绝启动，不降级本地替身 | `api-cli.ts`、`resolveIdentityAuthenticator` | `ID-01` | 目标环境启动负测 | `ENVIRONMENT_VERIFIED` | `BLOCKED`（`G-02`） |

## 2. D14–D17 映射矩阵（26 行）

列说明：**票产出** = 本票写入范围（以任务书为准）；**用例** = `evidence/s3/check-evidence.mjs` 用例目录中的 ID；**级别** = 该命令最高可支持级别；**当前** = 本文件编写时点。

### 2.1 D14 · 按闭包选择 Worker 并落库知识绑定（泳道 P）

| # | 验收标准（任务书 D14） | 票产出 | 用例 | 证据命令 | 级别 | 当前 |
|---|---|---|---|---|---|---|
| 1 | 闭包决定 bundle 集，与目录/安装顺序无关 | `src/assembly.ts` | `ENG-ASM-01` | `cd packages/platform-control && node node_modules/tsx/dist/cli.mjs --test tests/assembly.test.ts tests/release-envelope.test.ts` | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 2 | 无关插件升级/安装不改变归属发布、不进入执行闭包 | `assembly.ts` + 注册表 | `ENG-ASM-01` | 同上 | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 3 | 同输入同装配身份；不同计划产生不同身份 | `assembly.ts` | `ENG-ASM-01` | 同上 | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 4 | 两个真实插件逻辑闭包无互相加载 | `assembly.ts` + D02 边界扫描 | `ENG-ASM-01` | 同上 + `node scripts/check-development-standard.mjs` | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 5 | 缺固定知识绑定拒绝；声明不消费知识才可例外 | `run-knowledge`/`run-learning-binding` 接线 | `ENG-ASM-02` | `cd packages/platform-control && node node_modules/tsx/dist/cli.mjs --test tests/run-knowledge.test.ts tests/run-learning-binding.test.ts tests/registry.test.ts` | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 6 | 控制面取得固定绑定后原子关联 Run | `service/store` 接线（经 P 单写） | `ENG-ASM-02` | 同上 + `tests/binding-http.test.ts`（knowledge） | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 7 | 派发前再验当前权限，失败幂等处置 | `assembly.ts` + D15 执行域 | `ENG-ISO-02` + `ID-02` | 见 2.2 第 7 行；目标侧按 `negative-test-template.md#ID-02` | `ENVIRONMENT_VERIFIED` | `BLOCKED` |

### 2.2 D15 · 每 Run 权限、凭据和进程树隔离（泳道 I）

| # | 验收标准（任务书 D15） | 票产出 | 用例 | 证据命令 | 级别 | 当前 |
|---|---|---|---|---|---|---|
| 1 | 每 Run 使用授权身份与受限工作目录，配置面失败关闭 | `src/child-worker.ts`、`config.ts` | `ENG-ISO-01` | `cd packages/platform-control && node node_modules/tsx/dist/cli.mjs --test tests/worker-isolation.test.ts tests/child-worker.test.ts && node --test scripts/setup-worker-profile.test.mjs` | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 2 | 只读 profile 与安装制品；缺 profile 拒绝启动 | `setup-worker-profile.cjs`、`worker.ts` | `ENG-ISO-01` | 同上 | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 3 | 相邻 Run 目录与无关凭据不可达（合成边界） | `child-worker.ts` | `ENG-ISO-01` | 同上 | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 4 | 目标 OS 上目录/网络/进程树/凭据隔离实测 | 受管部署（不在仓库） | `ISO-01` | `negative-test-template.md#ISO-01` | `ENVIRONMENT_VERIFIED` | `BLOCKED`（`G-03`） |
| 5 | 不能把 junction 或 Node 子进程当隔离（仅目标可证） | D03 设计 + 目标部署 | `ISO-01` | 同上 | `ENVIRONMENT_VERIFIED` | `BLOCKED`（`G-03`） |
| 6 | 未批准模型出口不可达 | `worker/config` 白名单 + 部署 | `ENG-OPS-01` + `ISO-01` | §3.1 `ENG-OPS-01`；目标侧 `#GOV-04` | `ENVIRONMENT_VERIFIED` | `BLOCKED`（`G-04`） |
| 7 | 派发前字节/封套重验接线并可用 | `worker.ts`/`child-worker.ts`/`doctor.ts` + `deployment.json` | `ENG-ISO-02` | `cd packages/platform-control && node node_modules/tsx/dist/cli.mjs --test tests/release-envelope.test.ts tests/artifact-verify.test.ts tests/doctor.test.ts` | `ENGINEERING_VERIFIED` | `BLOCKED`（D08 笔记第 2 项：`verifyReleaseEnvelope` 尚未被调用） |

### 2.3 D16 · 原生 Work/Session/Run 安全关联（泳道 W）

| # | 验收标准（任务书 D16） | 票产出 | 用例 | 证据命令 | 级别 | 当前 |
|---|---|---|---|---|---|---|
| 1 | Work/Session/Run 关联真实，主绑定唯一 | `platform-workbench` 关联层 + `session-bindings.ts` | `ENG-SESS-01` | `cd packages/platform-control && node node_modules/tsx/dist/cli.mjs --test tests/session-bindings.test.ts && cd ../platform-workbench && node node_modules/tsx/dist/cli.mjs --test tests/work-context.test.ts tests/pointers.test.ts` | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 2 | 刷新/恢复/结束不双写、不重复提交 | `submission-observer`、指针 | `ENG-SESS-02` | `cd packages/platform-workbench && node node_modules/tsx/dist/cli.mjs --test tests/host-proxy.test.ts tests/submission-observer.test.ts tests/ux-contract.test.ts tests/embedded-views.test.ts` | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 3 | 不支持的跨 home Session 明确不可显示，不出现第二套 Chat | `host-proxy`、页面 | `ENG-SESS-02` + `GOV-05` | 同上；目标侧 `#GOV-05` | `ENVIRONMENT_VERIFIED` | `BLOCKED`（`G-01`） |
| 4 | 原生输入仍由上游处理，浏览器观察仅对账 | `submission-observer` | `ENG-SESS-02` | 同上 | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 5 | 交互与成果对应真实状态（技术成功 ≠ 业务复核） | 状态面（D28 范围） | — | 本票只提供关联证据；状态区分归 D28/`UX-01` | `ENVIRONMENT_VERIFIED` | `NOT_RUN`（依赖 D28） |
| 6 | 目标宿主 owner/权限真实归属 | 有效 profile + 部署 | `ID-01` | `negative-test-template.md#ID-01` | `ENVIRONMENT_VERIFIED` | `BLOCKED`（`G-01`/`G-02`） |

### 2.4 D17 · 跨 home 固定消费、拒绝回落和迁移（泳道 K）

| # | 验收标准（任务书 D17） | 票产出 | 用例 | 证据命令 | 级别 | 当前 |
|---|---|---|---|---|---|---|
| 1 | 固定快照按修订消费，撤销后失败关闭 | `platform-knowledge/src/{service,http,access}.ts` | `ENG-KB-01` | `cd packages/platform-knowledge && node --test tests/pinned-snapshot.test.mjs tests/snapshot-readonly.test.mjs tests/isolation.test.mjs tests/scope-escalation.test.mjs` | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 2 | 不回落活库；跨租户查询前隔离 | 同上 | `ENG-KB-01` | 同上 | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 3 | 暂停写入/备份/摘要对账/切换/回退有记录 | 迁移脚本 + `releases`/`projection` | `ENG-KB-02` | `cd packages/platform-knowledge && node --test tests/releases.test.mjs tests/projection.test.mjs tests/binding-http.test.mjs && cd ../platform-control && node node_modules/tsx/dist/cli.mjs --test tests/migration.test.ts` | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 4 | 不双写、不复活撤回内容 | `releases.test.mjs` 撤回段 | `ENG-KB-02` | 同上 | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 5 | 迁移对账记录（跨机/跨 home） | 迁移脚本 | `ENG-KB-02` | 同上 | `ENGINEERING_VERIFIED` | `NOT_RUN` |
| 6 | 执行端去掉本机知识库仍可消费（目标部署） | 目标知识服务 | `GOV-07` | `negative-test-template.md#GOV-07` | `ENVIRONMENT_VERIFIED` | `BLOCKED`（`G-04`） |

## 3. S3 用例清单

### 3.1 可合成执行（16 条 · `ENGINEERING_VERIFIED` 上限）

工程级结果**不得**充当目标环境结论。执行前提：D14–D17 写入者交付、S3-D5 快照冻结；执行后由非执行者复核并回填登记表。

| 用例 | 覆盖目标用例 | 证据命令（完整版见登记表 CSV） | 通过判据 | 当前 |
|---|---|---|---|---|
| `ENG-ASM-01` | GOV-04、RQ-05 | control：`assembly` + `release-envelope` | 套件全绿；闭包/身份/失败关闭用例通过 | `NOT_RUN` |
| `ENG-ASM-02` | RQ-06/RQ-12 | control：`run-knowledge` + `run-learning-binding` + `registry` | 缺绑定拒绝、绑定随 Run 落库 | `NOT_RUN` |
| `ENG-ISO-01` | GOV-04、ISO-01（部分） | control：`worker-isolation` + `child-worker`；`scripts/setup-worker-profile.test.mjs` | 配置面失败关闭、profile 字节一致 | `NOT_RUN` |
| `ENG-ISO-02` | GOV-04、ISO-01（部分） | control：`release-envelope` + `artifact-verify` + `doctor` | 篡改/缺声明拒绝、doctor 复核 | `BLOCKED`（接线缺口） |
| `ENG-SESS-01` | RQ-13 | control：`session-bindings`；workbench：`work-context` + `pointers` | 主绑定唯一、重启存活、指针一致 | `NOT_RUN` |
| `ENG-SESS-02` | GOV-06、RQ-13 | workbench：`host-proxy` + `submission-observer` + `ux-contract` + `embedded-views` | 单次消费、UNKNOWN 不重放、代理受限 | `NOT_RUN` |
| `ENG-KB-01` | GOV-07 | knowledge：`pinned-snapshot` + `snapshot-readonly` + `isolation` + `scope-escalation` | 固定修订、撤权失败关闭、不回落 | `NOT_RUN` |
| `ENG-KB-02` | GOV-07、RQ-11 | knowledge：`releases` + `projection` + `binding-http`；control：`migration` | 撤回不复活、迁移不双写 | `NOT_RUN` |
| `ENG-IDD-01` | GOV-01 | identity：`assertion` + `transport`；control：`identity-authz` + `identity-access` | 过期/伪造拒绝、不回落替身 | `NOT_RUN` |
| `ENG-AUTHZ-01` | GOV-02 | control：`identity-authz` + `http` + `work-inputs-http` + `query-search` + `projects` | 跨项目拒绝、列表不泄露 | `NOT_RUN` |
| `ENG-RUN-01` | GOV-03（部分） | control：`governance` + `lease` + `dispatch-idempotency` | 过期批准阻断、旧尝试不可写 | `NOT_RUN` |
| `ENG-HOME-01` | GOV-05 | workbench：`home-priority` + `pointers`；control：`bootstrap` | 旧失败/归档不唤醒、未知会话不激活 | `NOT_RUN` |
| `ENG-OWNER-01` | GOV-06 | workbench：`submission-observer` + `host-proxy` + `embedded-views` | 单次消费、不越权转发 | `NOT_RUN` |
| `ENG-RCPT-01` | GOV-08 | knowledge：`validation-receipt` + `claim-evidence` + `learning-protocol` + `acceptance` | 伪造/重放/空覆盖拒绝 | `NOT_RUN` |
| `ENG-ART-01` | GOV-09 | control：`artifact-verify` + `release-envelope` + `deliverable-review` + `review-provenance` | 篡改拒绝、旧复核不覆盖新修订 | `NOT_RUN` |
| `ENG-OPS-01` | GOV-10（部分） | control：`backup` + `observability` + `model-governance`；knowledge：`backup` | 备份结构可重建、日志最小化 | `NOT_RUN` |

### 3.2 目标环境用例（13 条 · 最低 `ENVIRONMENT_VERIFIED`）

逐条步骤与证据字段见 [`negative-test-template.md`](../evidence/s3/negative-test-template.md)；门闩定义见 [`target-environment-checklist.md`](../evidence/s3/target-environment-checklist.md)。

| 用例 | 场景 | S3 合成预演 | 目标证据 | 门闩 | 当前 |
|---|---|---|---|---|---|
| `GOV-01` | 缺失/过期/伪造/跨 org 身份与非成员 | `ENG-IDD-01` | 真实身份通道拒绝矩阵 | `G-02` | `BLOCKED` |
| `GOV-02` | 伪造 actor/project/path/run/session、深链接 | `ENG-AUTHZ-01` | 服务端授权与访问矩阵 | `G-02` | `BLOCKED` |
| `GOV-03` | 运行中撤权、凭据过期、紧急封禁 | `ENG-RUN-01`（部分） | 撤权时间线与进程结局 | `G-02`/`G-05` | `BLOCKED` |
| `GOV-04` | 文件/网络越界、链接跳转、安装改写 | `ENG-ISO-01`/`ENG-ISO-02` | 目标 OS 正反向实测 | `G-03` | `BLOCKED` |
| `GOV-05` | 旧 home 提醒/goal、未知会话、漂移 | `ENG-HOME-01` | 目标宿主启动与 inventory | `G-01` | `BLOCKED` |
| `GOV-06` | 双 owner、非 owner 审批、换 session | `ENG-OWNER-01` | 并发与仲裁记录 | `G-01` | `BLOCKED` |
| `GOV-07` | 跨租户知识、绑定失败、撤回后重取 | `ENG-KB-01`/`ENG-KB-02` | 目标知识服务负测 | `G-04` | `BLOCKED` |
| `GOV-08` | 伪造/重放回执、空覆盖、修订变化 | `ENG-RCPT-01` | 独立验证器身份与回执 | `G-04` | `BLOCKED` |
| `GOV-09` | 工件越界/改写、旧复核覆盖新修订 | `ENG-ART-01` | 目标成果存储与下载授权 | `G-01` | `BLOCKED` |
| `GOV-10` | 日志秘密、备份恢复、跨区出口 | `ENG-OPS-01`（部分） | 恢复时间线与跨区策略 | `G-05` | `BLOCKED` |
| `ID-01` | 两名员工访问矩阵 | `ENG-AUTHZ-01` | 目标访问矩阵与审计 | `G-02` | `BLOCKED` |
| `ID-02` | 运行中撤权时限与进程结局 | `ENG-RUN-01`（部分） | 撤权时间线（TH-11） | `G-02`/`G-05` | `BLOCKED` |
| `ISO-01` | 目标执行域目录/网络/凭据/进程树隔离 | `ENG-ISO-01`（部分） | 环境策略与正反向实测 | `G-03` | `BLOCKED` |

## 4. 严格 NOT_RUN / BLOCKED 登记表

权威记录为 [`evidence-registry.sample.csv`](../evidence/s3/evidence-registry.sample.csv)（29 行：`NOT_RUN` 15、`BLOCKED` 14）。此处为逐条摘要。

### 4.1 目标环境用例（13 条，逐条列阻塞依赖）

| 记录 | 用例 | 阻塞来源 | 责任人 | 到期 | 解锁后首个证据 |
|---|---|---|---|---|---|
| `EV-S3-0017` | `GOV-01` | `G-02` | IT（IdP 测试租户与身份印发） | S3-D5 | 身份入口拒绝矩阵 |
| `EV-S3-0018` | `GOV-02` | `G-02` | IT（项目目录与成员关系） | S3-D5 | 跨项目/深链接拒绝 |
| `EV-S3-0019` | `GOV-03` | `G-02`/`G-05` | IT（撤权） + QA（时限） | S3-D5 | 撤权时间线 |
| `EV-S3-0020` | `GOV-04` | `G-03` | IT/部署（目标执行域） | S3-D5 | 越界正反向实测 |
| `EV-S3-0021` | `GOV-05` | `G-01` | 平台/IT（目标宿主） | S3-D5 | 启动与 inventory |
| `EV-S3-0022` | `GOV-06` | `G-01` | 平台/W（原生宿主） | S3-D5 | 并发与仲裁 |
| `EV-S3-0023` | `GOV-07` | `G-04` | K/知识服务部署 | S3-D5 | 跨租户/撤回负测 |
| `EV-S3-0024` | `GOV-08` | `G-04` | K/独立验证身份 | S3-D5 | 回执伪造拒绝 |
| `EV-S3-0025` | `GOV-09` | `G-01` | 平台/业务（成果与复核） | S3-D5 | 工件核对与下载授权 |
| `EV-S3-0026` | `GOV-10` | `G-05` | IT/运维（RTO/RPO 与驻留） | S3-D5 | 恢复时间线 |
| `EV-S3-0027` | `ID-01` | `G-02` | IT（身份与项目目录） | S3-D5 | 两名员工访问矩阵 |
| `EV-S3-0028` | `ID-02` | `G-02`/`G-05` | IT（撤权） + QA（时限） | S3-D5 | 撤权时限与进程结局 |
| `EV-S3-0029` | `ISO-01` | `G-03` | IT/部署（目标执行域） | S3-D5 | 隔离正反向实测 |

### 4.2 工程级用例（16 条，按票归并）

| 记录 | 用例 | 阻塞来源 | 责任人 | 到期 |
|---|---|---|---|---|
| `EV-S3-0001`–`0002` | `ENG-ASM-01/02` | D14 交付 + S3 快照冻结 | D14 写入负责人 | S3-D5 |
| `EV-S3-0003`–`0004` | `ENG-ISO-01/02` | D15 交付；`ENG-ISO-02` 另受 D08 接线缺口阻塞 | D15 写入负责人 + P 泳道 | S3-D5 |
| `EV-S3-0005`–`0006` | `ENG-SESS-01/02` | D16 交付 + S3 快照冻结 | D16 写入负责人 | S3-D5 |
| `EV-S3-0007`–`0008` | `ENG-KB-01/02` | D17 交付 + S3 快照冻结 | D17 写入负责人 | S3-D5 |
| `EV-S3-0009`–`0016` | `ENG-IDD-01` 等 8 条 | D18 自身在 S3 尾执行；需 D14–D17 快照稳定 | D18 执行人 + 各泳道复核 | S3-D5 |

## 5. 目标环境依赖（与清单对应）

`G-01` 环境与版本基线；`G-02` IdP 租户与身份/项目；`G-03` 目标 Worker 隔离资源；`G-04` 模型出口与知识服务；`G-05` 时限与 RTO/RPO 冻结；`G-06` CI 远端双 OS；`G-07` 受控 SOP/WI 与数据许可；`G-08` 独立 QC 与 QA 见证。逐项所需事实、责任人与检查项见 [`target-environment-checklist.md`](../evidence/s3/target-environment-checklist.md)。**未解锁前，GOV/ID/ISO 一律 `BLOCKED`，不得以合成结果替代。**

## 6. 执行路线（S3 尾 → S4）

1. **S3-D5 前：** 各票交付笔记落盘；冻结同一快照（源码摘要、两应用 `releaseDigest`/`planDigest`）。
2. **合成首轮：** 由 D18 执行人按 §3.1 逐条运行命令，非执行者复核；`BLOCKED` 项保持 `BLOCKED` 并写明原因，不改判 `PASS`。
3. **登记与校验：** 回填登记表 → `node evidence/s3/check-evidence.mjs <登记表>`；结构错误先修再谈结论。
4. **目标环境：** `G-01`–`G-05` 解锁后按负测模板执行 13 条目标用例；证据入受控位置，登记表只留引用编号。
5. **移交：** D24 用登记表做稽查轨迹彩排；D30 预放行清单引用本矩阵；D36 复检时重新核对证据级别，不继承任何旧 `PASS`。

## 7. 自检记录（编写时点实跑）

| 检查 | 命令 | 结果 |
|---|---|---|
| 校验器自测 | `node evidence/s3/check-evidence.mjs --self-test` | 21/21 passed，exit 0 |
| 样例登记表结构 | `node evidence/s3/check-evidence.mjs` | 29 条、0 错误、0 警告；`NOT_RUN=15`、`BLOCKED=14`，exit 0 |
| 引用测试文件存在性 | 逐一核对 48 个被引用的 `tests/*.test.*` 与 `scripts/setup-worker-profile.test.mjs` | 48/48 存在 |
| 规范门禁 | `node scripts/check-development-standard.mjs` | 基线 23/命中 23/新增 0，`DEVELOPMENT STANDARD CHECK PASSED`，exit 0 |
| 包测试套件 | **未运行** | D14–D17 在途写入；此时运行会混入未冻结快照，结果不具证据意义。执行归 §6 合成首轮 |
| 真实临床正文 | **未读取** | 只读仓库内设计/合同/测试文件名与工单文本 |

## 8. 已知缺口

1. D14–D17 交付笔记尚未落共享 notes；矩阵以任务书验收标准 + 当前工作树文件核对为准，交付后必须复核（尤其 `ENG-ISO-02` 的接线是否补上）。
2. `ENG-ISO-02`、D08 生成器集成两项为 `BLOCKED`，属实现缺口而非证据缺口；补齐前不得进入目标环境派发验收。
3. 阈值（TH-01–TH-15）全部未签署；时间/比率类用例解锁后仍可能因阈值空白保持 `NOT_RUN`（D06 §5）。
4. 目标环境证据位置只给类型与编号；受控台账登记后回填。
5. 本包不覆盖 REL/RUN/UX/QC 的完整验收（分别由 D24/D26/D28/D19 负责），只提供其中与 D14–D17 相交的入口。

---

*本文件为 D18 交付骨架，版本 v0.1 · 2026-11-26。未执行任何用例；评审与签署由 QA/业务按 D06 §4.3 流程执行。*