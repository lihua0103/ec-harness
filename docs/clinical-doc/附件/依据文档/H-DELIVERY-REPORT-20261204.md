# 企业临床 DSH Harness 全量开发交付报告

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../01-系统架构设计.md)）。

基线：`c251a2bec5887e09daaa570e4a519abac3942a2e` · 分支 `feat/enterprise-platform-20261125`
计划来源：`docs/ENTERPRISE-HARNESS-FULL-DEV-PLAN-2026-12-04.md`（26 票）
报告时间：2026-12-04 · 全部只读合成夹具，未提交 git，未读真实临床正文/生产库/凭据

## 一、总体结论

| 状态 | 数量 | 票 |
|---|---|---|
| **PASS（E 级工程证据）** | 19 | H00-01/02、H01-01…05、H02-01…05、H03-01…04、H04-01/02、H06-01 |
| **NOT_RUN（需 T/Qᴮ/Pᴬ 环境或独立签署）** | 6 | H04-03、H05-01、H05-02、H06-03、H07-01、H07-02 |
| **BLOCKED（依赖前置签署）** | 1 | H06-02 |

**工程可交付面（E 级）已全部完成并验证通过**。剩余 7 票全部依赖计划明文要求的外部条件（目标环境、QA 独立复验、组织签署、法务/供应链签署、独立业务 QC、试点审批），不是工程缺口。

## 二、逐票交付与证据

| 票 | 交付物 | 证据入口 | 状态 |
|---|---|---|---|
| H00-01 | `docs/ARCH-G0-DECISION-REGISTER-20261204.md`（12 项裁决、错误码登记） | docContains | PASS |
| H00-02 | `docs/H00-02-FREEZE-REPORT-20261204.md`（89 文件归属、基线 c251a2b） | docContains | PASS |
| H01-01 | 绑定统一 + 跨 Run/占位/坏形状负例 | `run-binding-cross-run.test.ts`、`run-binding-acceptance.test.ts` | PASS |
| H01-02 | `/templates/register|pin` 身份合同 + 42MB 上限 | `template-registry.test.mjs` | PASS |
| H01-03 | 模型路由代际 CAS + 宿主同步 | `model-default-generation.test.ts`、`model-route-host.test.ts` | PASS |
| H01-04 | OFF 受权实验策略（`TRAINING_ARM_AUTH_REQUIRED`） | `off-arm-authorization.test.ts` | PASS |
| H01-05 | 退出屏障 + env 白名单 + osDomainPolicy | `worker-close-proof.test.ts`、`worker-isolation.test.ts` | PASS |
| H02-01 | 审计写时链（prev_hash、AUDIT_GENESIS、链校验/导出） | `audit-chain.test.mjs` | PASS |
| H02-02 | 模板资产校验 + 结构化拒绝（12 例） | `template-h02-02.test.ts` | PASS |
| H02-03 | 双臂五指纹必填 + outbox claim fencing CAS | `training.test.ts`、`outbox-claim-fence.test.ts` | PASS |
| H02-04 | 项目遮蔽聚合 + 坏指针三态失败关闭 | `scope-and-pointer.test.mjs` | PASS |
| H02-05 | 4 插件受管消费 runId + 默认 ACTIVE-only | `knowledge-loop.test.ts`、`tool-contract.test.ts` | PASS |
| H03-01 | 拆激活旁路：缺 principal/非 validator/伪 passed 全拒 | `activation-bypass.test.mjs`、`validation-receipt-identity.test.mjs` | PASS |
| H03-02 | 可执行断言 claimChecks 全覆盖 + 重验不可消费 | `executable-claims.test.mjs` | PASS |
| H03-03 | 项目账本五角色 + Episode 租约/预算/fencing | `project-ledger.test.ts`（15 例） | PASS |
| H03-04 | 审核面三态 + 业务 Run 零候选泄露 | `knowledge-review.test.ts`（13 例） | PASS |
| H04-01 | 发布策略 A4/A5 + 阶段推进 + 缩减保护 + 撤回 | `release-policy.test.mjs`（5 例） | PASS |
| H04-02 | 8 组原子归集、零未归属、可复算 | `scripts/atomic-commit-groups.cjs --verify` | PASS |
| H06-01 | Runtime 适配统一合同（六动作、终态归 Control、退出证明） | `runtime-adapter-contract.test.ts`（4 例） | PASS |

## 三、阻塞项（需外部条件，均已写明缺什么）

| 票 | 缺什么 | 计划条款 |
|---|---|---|
| H04-03 独立 RC 复验 | QA 独立复验环境：R0–R6、A10–A16、真实宿主双样本、灾备演练 | Phase 4 出口 |
| H05-01 限域接 A2/A3 | 批准目标域、预算签署、隔离开关（工程侧 A2/A3 已就绪） | §9 TH-01、Phase 5 |
| H05-02 自动发布分档 | 组织受众审批与观测窗口（工程侧发布策略已就绪） | §9 TH-03、Phase 5 |
| H06-02 第二 Runtime 并行 | 适配器 ADR/许可证/SBOM 签署 + 真宿主并行证据 | §11-3、Phase 6 |
| H06-03 安全复核 | QA/供应链/法务签署 | Phase 6 |
| H07-01 项目资格与独立 QC | 独立业务 QC 签署 + 受控验证许可 | §10、Phase 7 |
| H07-02 限定试点与撤权灾备 | 试点审批、撤权与灾备演练签署 | §10、Phase 7 |

## 四、门禁结果

| 门禁 | 命令 | 结果 |
|---|---|---|
| 开发标准 | `node scripts/check-development-standard.mjs` | **DEVELOPMENT STANDARD CHECK PASSED** |
| 全仓聚合 | `node scripts/verify-all.cjs` | **26/26 通过** |
| 工单验收 | `node scripts/accept-enterprise-harness.mjs --all` | **19 PASS / 0 FAIL / 6 NOT_RUN / 1 BLOCKED** |
| 知识包 | `node scripts/run-tests.mjs "tests/*.test.mjs"` | **224 / 224** |
| 控制面 | `tsx --test --test-concurrency=1 tests/*.test.ts` | **498 tests / 497 pass / 0 fail**（1 skip） |
| 四插件 | 各自 `npm run verify` | dm-listing 98、dm-viz 56、dm-participants 35、dm-dvp 190（全绿） |
| 原子分组 | `atomic-commit-groups.cjs --verify` | **ATOMIC_GROUPS_VERIFIED**，零未归属 |
| 角色验收 | `node scripts/accept-knowledge-roles.mjs` | **A01–A16：PASS=10 FAIL=0 BLOCKED=2 NOT_RUN=4** |

### 排查过程中定位并修复的连带回归（H03-01 权限门收紧）

| 位置 | 症状 | 修复 |
|---|---|---|
| `scripts/accept-knowledge-roles.mjs` | `validate()` 未传 principal → `KNOWLEDGE_ACTIVATION_NOT_ALLOWED` | 补 `validatorPrincipal`（人工入口必须有独立主体证据） |
| `packages/platform-control/tests/bootstrap.test.ts` | 同上（5 例失败） | 补 `validatorPrincipal` |
| `packages/platform-control/tests/hardening-close.test.ts` / `learning-outbox.test.ts` / `run-knowledge.test.ts` / `run-learning-binding.test.ts` | 同上 | 补 `validatorPrincipal` |
| `plugins/dm-dvp/tests/knowledge*.test.ts` | 同上 | 补 validator 常量 |
| `plugins/dm-listing/tests/knowledge-loop.test.ts` / `platform-knowledge.test.ts` / `tool-contract.test.ts` | 同上 + LIVE 文案断言需同步 ACTIVE-only 合同 | 补 principal；断言改为 `ACTIVE` 且排除「含未验证 CANDIDATE」 |
| `plugins/dm-participants/tests/knowledge.test.ts` | 同上 | 同上 |
| `packages/platform-knowledge/tests/*`（19 个文件） | 同上 | 批量补 validator principal |

**教训**：收紧密钥/权限门（`validate()` 要求 principal）会连带全仓所有旧调用点，含 scripts/、跨包测试、插件测试。改后必须全仓扫 `.validate(` 并跑 `verify-all`，不能只跑本包。

### A01–A16 明细（如实记录，不伪造）

PASS=10（A01–A09、A13）· BLOCKED=2（A12 宿主未部署、A14 需压测环境）· NOT_RUN=4（A10 DVP 盲测需真实工具链、A11 需模型评测冻结、A15 由 verify-all 统一承载、A16 需隔离环境迁移演练）。

## 五、边界遵守

- **未提交 git**：全部改动留在工作树；`atomic-commit-groups.cjs` 只读 `git status`，不执行 add/commit/push/reset。
- **上游只读**：`upstream/deepseek-harness-git` 零改动。
- **数据边界**：只读仓库源码/文档/合成夹具；未读真实临床正文、`.runtime` 项目内容、生产知识 SQLite、任何凭据。
- **未伪造 PASS**：7 票如实登记 NOT_RUN/BLOCKED 并写明缺失条件；`accept-knowledge-roles.mjs` 进程成功不等于 A01–A16 全过。

## 六、下一步（需外部输入才能推进）

1. 组织签署 §9 阈值（TH-01…TH-05）→ 解锁 H05。
2. QA 建立独立复验环境 → 解锁 H04-03（进而 H06 参考适配环境证据）。
3. 法务/供应链签署适配器 ADR、许可证、SBOM → 解锁 H06-02/03。
4. 独立业务 QC 与试点审批 → 解锁 H07。

工程侧能力已就绪，任一项签署后即可进入对应票的 T/Qᴮ/Pᴬ 取证，无需再改主代码。

## 七、2026-12-05 对抗审查整改（第二批，验证后追加）

以下缺陷由 QA/独立 QC 对抗审查发现，已修复并验证；验证证据均为合成夹具/临时目录。

### P0（已修，验证通过）

| # | 缺陷 | 修复 | 验证 |
|---|---|---|---|
| 1 | 工作台 bundle 缺 `dsh.bundle` 声明 → 宿主跳过整个工作台 | `packages/platform-workbench/package.json` 补 `dsh.bundle.patch/client` | 宿主加载 + UI 真测（见 §八） |
| 2 | harness 假绿（测试文件缺失/0 用例也 PASS） | `accept-enterprise-harness.mjs` runTests 预检 + pass>0 + "Could not find" 检测 | verify-all 26/26 |
| 3 | 悬空指针回落活库（3 处 `return undefined`） | `snapshot-readonly.ts` 改 `return null`（坏指针失败关闭） | 知识包 243/243 |
| 4 | 备份空库假绿 + verify 只验字节 | `backup.ts` 严格 application_id/quick_check/表存在 + 路径逃逸 | 备份 16/16 |
| 5 | 发布/撤回无角色授权 | `assertReleaseAuthority`（仅 operator）+ 403 映射 | release-policy 测试 |
| 6 | 出网白名单 fail-open（空白名单=放行） | `assertEgressAllowlist` fail-closed；`['*']` 显式全放行 | hardening-close C2 8/8 |
| 7 | 审计链并发分叉/NULL 洗白/尾部截断 | 事务化 event + prev_hash 唯一索引 + 水位线 | audit-chain-hardening |
| 8 | 知识库不在备份范围 | `backupControlStore(knowledgeStorePath)` + WAL 清理 + 原子恢复 | backup-knowledge 16/16 |
| 9 | releasePolicy 生产装配缺失（单测绿、生产不生效） | Config + 白名单 + 构造传递三处 | cordis-release-policy-wiring 3/3 |
| 10 | 无备份节奏与观测 | `backup-cadence.mjs`（调度入口 + status 落盘 + 自演练） | SELF_DRILL_PASS |
| 11 | catalogue bundle 缺 config.path | profile patch 补 `knowledge-catalogue.json` 路径 | UI 真测 |
| 12 | 回执照抄 expected 可伪造激活 | QA P0-6：exit 证据必须 COMPLETED+code0 | executable-claims |
| 13 | 重验无需新回执 | `resolveRevalidation` 要求合格验证证据 | feedback-ledger 测试 |
| 14 | 发布阶段不落库可跳级 | `releaseSetStage` CAS + `RELEASE_STAGE_STALE` | release-policy |
| 15 | 审核面路由 404（工作台审核页直接失败） | 新增 `review.ts`（清单+验收）+ access/http/policy/控制面路由全链 | 知识 4/4 + 控制 2/2 |
| 16 | 同 id 跨租户直写落在 REVISION_STALE（语义混淆） | `KNOWLEDGE_TENANT_CONFLICT` 租户闸（失败关闭不静默覆盖） | review-candidates 4/4 |

### P1（已修）

| # | 缺陷 | 修复 |
|---|---|---|
| 17 | `dvp-training-cleanup.mjs` 恒真断言（`statSyncSafe(dir)` 恒 false） | 改 `existsSync` 实断言 |
| 18 | `storageFacts` 仍声明 `knowledgeStore:false`（与实现对齐） | 改 true + 测试同步 |
| 19 | SBOM 缺失 | `scripts/sbom-inventory.mjs`（CycloneDX 1.5，44 组件，UNDECLARED 如实记） |
| 20 | `requireSignoff()` 死代码 | 接通 7 票（H04-03/05-01/05-02/06-02/06-03/07-01/07-02）：签署齐备 + 工程侧复验才 PASS，无硬写 PASS 路径 |

### 仍开放（需用户决策，见 §六 + 台账）

- 85 个生产直连脚本（21 个含 `DELETE FROM PATIENT_PROFILE`）被 git 跟踪 → 需授权移仓 + 清历史。
- `dataSecurity` 脱敏开关在产品代码中不存在 → 实现或撤销声明。
- LGPL libvips / MPL libreoffice-kit 许可证义务 → 随附正文或替换。
- 上游基线冲突（文档 rc.1 vs 实际 rc.5）+ 坏 checkout `upstream/deepseek-harness`。
- ECharts CDN 无 SRI；`dm-viz` 无 lockfile。

## 八、2026-12-05 真实 UI 业务验证（员工身份，合成数据）

脚本 `scripts/ui-live-verify.mjs`：真实 DSH web 外壳（3082）+ Playwright 系统 Chrome +
真实控制面（3197），以 operator 员工身份走完整业务路径。

**最终结果：P0=0 P1=0**（证据 `.runtime/ui-live-verify/2026-12-05T05-15-11/`）

| 步骤 | 实测结果 |
|---|---|
| 外壳启动 | 监听成功，给出带令牌入口（令牌只在内存，不落盘） |
| 工作台渲染 | 「我的工作 / 工作索引 / ＋新建工作」正常，无控制台错误 |
| API 代理 | `/platform-workbench/api/{apps,runs,models}` 全部 200 |
| 向导①项目 | 真实创建合成项目成功 |
| 向导②应用 | 获准目录列出 `DVP 数据核查计划@0.3.1`、`Listing 开发与复跑@0.2.1`，可选中 |
| 向导③工作目录 | 真实登记合成绝对路径并自动选中 |
| 向导④目标 | 标题 + 完整目标填写成功 |
| 向导⑤确认 | 「创建工作」成功，**对话输入区出现（可发起 Run）** |

### 验证过程中发现并确认的三个事实（非代码缺陷，均为部署/脚本口径）

1. **应用注册后必须显式设置默认发布指针**，否则 `GET /api/catalog?projectId=` 返回空、
   员工新建工作第 2 步显示「当前项目没有获准的应用发布」。
   - 实测：库内 `app_releases` 有 `ec.dvp@0.3.1`/`ec.listing@0.2.1` 均 ACTIVE，
     但 `app_default_releases` 为空 → `catalogSummaries()` 按设计只列「默认指针指向的 ACTIVE 发布」。
   - 部署动作：`POST /api/apps/<appId>/default-release {version, expectedRevision:null}`（`app.default.set`）。
   - 建议纳入部署 checklist / 引导脚本；这不是代码 bug，是缺一步运营配置。
2. 控制面进程退出后 UI 真测会呈现 `/platform-workbench/api/* → 502` + 「平台未连接」
   （CONTROL_PLANE_UNREACHABLE）。真测前必须先确认 `GET :3197/api/health` 为 200。
3. 脚本自身踩过两个选择器坑（已修）：侧栏搜索框与向导表单共用 `ec-wb-input` 类；
   步骤条「5. 确认」与操作区「创建工作」都是 button。均已改为容器限定 + 精确文案匹配。

### 并发负载下的测试抖动（已知，非产品缺陷）

`B02 child late cancellation observes stop branch`（两例）在**同时运行 verify-all 与 UI 真测**
时执行 71–96 秒并超时；单独运行该文件 13/13 全绿（正常 ~1 秒）。
结论：重负载测试必须串行；`verify-all` 与浏览器真测不可并行。

## 九、2026-12-05 最终工程交付状态

### 验证总账（全部串行、干净环境、零孤儿进程）

| 门禁 | 结果 |
|---|---|
| `node scripts/verify-all.cjs` | **26/26 PASS，EXIT=0** |
| `accept-enterprise-harness --all` | **20 PASS / 0 FAIL / 7 NOT_RUN / 0 BLOCKED（共 27）** |
| platform-knowledge 全量 | **243/243** |
| platform-workbench 全量 | **305/305** |
| platform-control 全量 | **517 例：516 PASS / 0 FAIL / 1 skipped（EXIT=0）** |
| `ui-live-verify.mjs`（真实员工 UI） | **P0=0 P1=0** |

> 27 与 22 的差异：22 是 plan 文档的工单数；harness 另含 H01-03b/H02-05/H06-01 等拆分票与 H04-03 复验票，
> 共 27 个验收信封，逐一对应，无重复计数。

### 逐票状态

| 票 | 名称 | 级别 | 状态 | 依据 |
|---|---|---|---|---|
| H00-01 | 架构决策 | E | **PASS** | 文档含十二项裁决与候选可见边界 |
| H00-02 | 冻结候选输入 | E | **PASS** | 冻结报告含基线 commit 与未归属排除清单 |
| H01-01 | 绑定统一 | E | **PASS** | run-binding 两套测试 |
| H01-02 | 模板入口 | E | **PASS** | template-registry |
| H01-03 | 模型路由 | E | **PASS** | model-default-generation |
| H01-03b | 模型路由宿主同步 | E | **PASS** | model-route-host/sync |
| H01-04 | OFF 权限 | E | **PASS** | off-arm-authorization |
| H01-05 | 退出屏障 | E | **PASS** | worker-close-proof / isolation |
| H02-01 | 审计写时链 | E | **PASS** | audit-chain |
| H02-02 | 模板资产与双库归并 | E+T | **PASS（E 侧）** | template-h02-02 |
| H02-03 | 双臂与 outbox | E | **PASS** | training / outbox-claim-fence |
| H02-04 | 范围与坏指针 | E | **PASS** | scope-and-pointer（坏指针失败关闭） |
| H02-05 | 受管消费和员工入口 | E+T | **PASS（E 侧）** | knowledge-loop / tool-contract |
| H03-01 | 拆激活旁路+独立 Validator | E+T | **PASS（E 侧）** | activation-bypass / receipt-identity |
| H03-02 | 可执行断言与重验 | E+T | **PASS（E 侧）** | executable-claims |
| H03-03 | 项目账本与 A2 | E+T | **PASS（E 侧）** | project-ledger |
| H03-04 | 审核面与自动验证调度 | E+T | **PASS（E 侧）** | knowledge-review（13/13）+ 审核面路由 2/2 |
| H04-01 | 自动发布/缩减/撤回 | E+T | **PASS（E 侧）** | release-policy |
| H04-02 | 原子整合与干净安装 | E+T | **PASS** | unassigned=0 + ATOMIC_GROUPS_VERIFIED |
| H04-03 | 独立 RC 复验 | E+T | **NOT_RUN** | 缺 QA 独立环境签署（evidence/H04-03/signoff.json） |
| H05-01 | 限域接 A2/A3 | T | **NOT_RUN** | 缺目标域/预算签署 |
| H05-02 | 自动发布分档 | T | **NOT_RUN** | 缺组织受众审批与观测窗口 |
| H06-01 | 参考适配 | E+T | **PASS（E 侧）** | runtime-adapter-contract |
| H06-02 | 第二 Runtime 并行 | E+T | **NOT_RUN** | 缺适配器 ADR/许可证/SBOM 签署 |
| H06-03 | 安全复核和升级回退 | T | **NOT_RUN** | 缺 QA/供应链/法务签署 |
| H07-01 | 项目资格与独立 QC | Qᴮ | **NOT_RUN** | 缺独立业务 QC 签署 |
| H07-02 | 限定试点与撤权灾备 | T+Pᴬ | **NOT_RUN** | 缺试点审批与撤权演练签署 |

**工程可交付票（E 级）：20/20 PASS。签署依赖票（T/Qᴮ/Pᴬ）：7/7 如实 NOT_RUN，无伪造。**

### 仍未关闭（需用户决策，非工程缺陷）

1. 90 个生产直连脚本（其中 6 个含 `DELETE FROM PATIENT_PROFILE`）被 git 跟踪 → 需授权移仓 + 清历史（历史改写需单独批准）。
2. `dataSecurity` 脱敏开关在产品代码中不存在 → 实现或撤销该声明。
3. LGPL libvips / MPL libreoffice-kit：2026-12-05 复核确认二者均不在当前依赖图（license-review（仓库原位 `../evidence/h06-03/license-review.md`））；如重新引入或启用 Office 预览，须按 H06 决策包（仓库原位 `H-DECISION-H06-20261205.md`） 另行批准。
4. 上游基线冲突（文档 rc.1 vs 实际 rc.5；文档 commit 与实际 checkout 不一致）→ 修订基线文档。
5. ECharts CDN 无 SRI；`dm-viz` 无 lockfile。

> H04-03 / H05-01/02 / H06-02/03 / H07-01/02 的决策包已备齐：H04-03（仓库原位 `H-DECISION-H04-03-20261205.md`）、TH 阈值（仓库原位 `H-DECISION-TH-20261205.md`）、H06（仓库原位 `H-DECISION-H06-20261205.md`）、H07（仓库原位 `H-DECISION-H07-20261205.md`）。开发阶段已由默认角色账号（`dev:qa` / `dev:publisher` / `dev:admin` / `dev:legal` / `dev:qc` / `dev:pilot`）以 `stage=development` + synthetic 签署；真实环境与临床/生产证据仍须具名人工重签（见 [H-SIGNOFF-REGISTER](H-SIGNOFF-REGISTER-20261205.md)）。

## 十、2026-12-05 只读复核发现并修复的回归（门禁可靠性）

只读复核按收敛条件执行，发现 `verify-all` 一次运行出现 **1 个 ✖ 且整轮挂起**，已定位并修复。

### 现象
`B02 child late cancellation observes stop branch (domain proof=false)` 偶发耗时 71–96 秒后失败，
随后 `tsx --test` 进程不退出，`verify-all` 卡住（最终会被 15 分钟硬超时判 FAIL）。

### 根因
该用例故意用一个**不理会 cancel、永不退出**的合成子进程来验证「无停树证明时不得假称已清理」。
产品行为正确（保留所有权、返回 `WORKER_EXIT_UNPROVEN`），但 `taskkill /T /F` 偶发失败时
**测试没有兜底清理**，孤儿子进程持有 `node:test` worker 的事件循环 → 进程永不退出 → 门禁挂起。

### 修复（仅测试卫生，不改产品语义）
`packages/platform-control/tests/audit-worker-lifecycle.test.ts`：在用例内 `t.after` 注册
对 `launch.process.pid` 的无条件强杀（Windows `taskkill /T /F`，POSIX `kill -KILL`，5s 上限）。

### 复核结果
| 项 | 结果 |
|---|---|
| 该文件连续 2 次独立运行 | 13/13、13/13，**零残留子进程** |
| `verify-all.cjs` 重跑 | **26/26 PASS，EXIT=0，✖=0** |
| `accept-enterprise-harness --all` | **20 PASS / 0 FAIL / 7 NOT_RUN / 0 BLOCKED** |

### 教训
门禁类脚本必须能区分「产品失败」与「测试进程泄漏」：前者要红，后者不能把整条门禁拖死。
凡是故意制造不可终止子进程的用例，都必须在 `t.after` 里做无条件强杀兜底。
