# 企业 Harness 计划独立审计报告（回归缺陷记录）

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../01-系统架构设计.md)）。

审计对象：企业临床 DSH Harness 全量开发计划（仓库原位 `ENTERPRISE-HARNESS-FULL-DEV-PLAN-2026-12-04.md`）（26 票）
被审交付：[H-DELIVERY-REPORT-20261204.md](H-DELIVERY-REPORT-20261204.md)（自称 19 PASS / 6 NOT_RUN / 1 BLOCKED）
审计基线：`c251a2bec5887e09daaa570e4a519abac3942a2e`。审计期间工作树未提交改动从 131 增至 180 项（另一会话同时开发），本文结论均标注复核时点
审计时间：2026-12-05 04:00–08:50
审计方式：**只读**。逐票读实现、读测试、跑门禁；未修改任何文件、未提交、未代签任何 T/Qᴮ/Pᴬ 证据

> **本文只做记录，不做修复。** 用途是把测试通过但实现/装配存在缺口的项登记为回归缺陷，供持有工作树的会话按条处置。本文不代表签署：T/Qᴮ/Pᴬ 级证据仍须由公司对应角色按 [H-SIGNOFF-REGISTER-20261205.md](H-SIGNOFF-REGISTER-20261205.md) 出具。

## 一、总体结论

**交付报告称 19 票 PASS，实测可靠 9 票、生产未接通 3 票、口径抬高 5 票、证据待补 2 票。**

计划 §8 原文：「一个证据可引用多门但不得提级」「`NOT_RUN/BLOCKED/FAIL` 不抵 PASS」。当前报告把「测试通过」当成「能力可用」，把「E 级测试」当成「E+T」。

| 评级 | 数量 | 票 |
|---|---:|---|
| **可靠**：实现、负例、生产装配三者齐 | 9 | H00-01、H00-02（文档类）、H01-01、H01-04、H02-01、H02-03、H03-01、H03-02、H03-03 |
| **生产未接通**：测试绿但真实部署不可用 | 3 | H01-02、H03-04、H04-01 |
| **实现正确但证据被抬高 / 覆盖不足** | 5 | H01-03、H01-05、H02-02、H02-04、H02-05 |
| **外部条件阻塞（判断正确）** | 7 | H04-03、H05-01、H05-02、H06-02、H06-03、H07-01、H07-02 |
| **另有** | 2 | H02-01（审计锚点缺口）、H06-01（仅 E 级） |

> H00-02 标注「文档类」是因为它是冻结报告本身：实现不适用，但**内容已失效**，见 §四-1。

## 一·补　缺陷台账（可勾选，供处置方使用）

状态列填写约定：`OPEN`（未处置）/ `FIXED @时间 @文件:行号`（已修，保留原判断供对账）/ `REJECTED @反证`（判断有误）。**不得为让报告变绿而删除条目**（计划 §9 硬停止项：硬写 PASS）。

| ID | 票 | 严重度 | 缺陷摘要 | 证据定位 | 状态 |
|---|---|---|---|---|---|
| REG-01 | H03-04 | P0 | 审核面前端调用的 `/api/knowledge/review/candidates` 后端不存在，工作台审核页 404；13 例测试只测纯函数未打后端 | `platform-workbench/src/api.ts:1119`、`platform-control/src/http.ts:567` | **FIXED @2026-12-05** `platform-control/src/http.ts:652` 起实现 candidates/accept 两路由 + `knowledge-review-http.test.ts` 打真后端 |
| REG-02 | H04-01 | P0 | `enforceReleasePolicy` 生产装配未传，A4/A5 三道闸门（策略/缩减/指针 CAS）在生产永不触发 | `platform-knowledge/src/cordis.ts:330-332`、`service.ts:134` | **FIXED @2026-12-05** `cordis.ts:63,226,413-414` 配置项已声明并透传；部署仍须显式置 true（运维配置项） |
| REG-03 | H01-02 / H02-02 | P0 | 模板链路三缺口：控制面无 `/templates/*` 代理；写读租户键不一致（写 `acme/eu`、读 `('','')`）；schema v12 仍含 `dvp_templates`+BLOB | `platform-control/src/http.ts`（无路由）、`platform-knowledge/src/http.ts:232` vs `plugins/dm-dvp/src/index.ts:832`、`store.ts:35,750-764` | **FIXED @2026-12-05** ① `/api/templates/*` 代理 + `template-proxy-http.test.ts`；② 读用主体同键 + `TEMPLATE_TENANT_MISMATCH` 闸；③ v14 迁出 BLOB（旧表只读保留，清退待批准） |
| REG-04 | H01-03 | P1 | 无「管理员」角色：`Principal.kind` 仅 `operator\|service`，`model.default.set` 在 `operatorActions` → 任何员工可改组织默认模型；宿主预检不带凭据，校验的是匿名请求 | `platform-control/src/policy.ts:5,118`、`platform-workbench/src/index.ts:203`、`model-route-host.ts:125-128` | **PARTIAL @2026-12-05** `policy.ts:3` 已增 `PlatformRole`（admin/employee 等），`model.default.set` 仅 admin/publisher；宿主预检凭据仍待复核 |
| REG-05 | H01-01 | P1 | 三个负例缺口：绑定文件无 expiresAt（过期负例无法实现）；授权撤回无测试；`fileBindingCache` 有代码但三测试文件从未调用 | `knowledge-binding.ts`、`run-binding-file.ts`、`run-binding-cross-run.test.ts` | **FIXED @2026-12-05** expiresAt 双解析器校验 + 共享向量 `fixtures/run-binding-vectors.json` + 缓存/RunId/TTL 负例 |
| REG-06 | H02-05 | P1 | 四插件仍是可选 runId + LIVE 回落，与计划「必须 runId」不符；`runBindingTargetId` 为死配置 | `plugins/dm-{listing,participants,viz,dvp}/src/index.ts`、`platform-control/src/config.ts:60` | **FIXED @2026-12-05** 四插件 runId required + 空白即 `KNOWLEDGE_RUN_ID_REQUIRED`（NONE）；`runBindingTargetId` 已删并按未知键拒绝 |
| REG-07 | H02-01 | P1 | 缺独立受控锚点：`auditChainHead` 只从库内取，库被整体替换无法发现 | `platform-knowledge/src/store.ts:865-873` | **FIXED @2026-12-05** 新增库外只增锚点文件 `audit-anchor-file.ts` + 库内记忆比对；整库回滚/截断/改写均有 15 例测试（`audit-anchor-external.test.mjs`） |
| REG-08 | 门禁 | P1 | control 全量套件曾挂死 45 分钟无输出（`--test-concurrency=1` 下仍复现），会拖死 `verify-all`；同两例定点单跑 13/13 全绿 | `packages/platform-control/tests/audit-worker-lifecycle.test.ts` | **OPEN** 本轮 3 次全量 `verify-all` 中，1 次在负载尖峰下 control 与 dm-listing 的 `verify` 失败；随后单独 `npm run verify` 均 exit 0（control 47s），未再复现挂死；根因未定位，门禁重跑须留意 |
| REG-09 | H00-02 | P2 | 冻结报告称 89 条，实测 180 条、40+ 文件不在清单（含 `store.ts`/`policy.ts`/`validation.ts`/`release.ts`），已不能作 H04-02 输入 | `docs/H00-02-FREEZE-REPORT-20261204.md:12,123` | **FIXED @2026-12-05** 冻结清单/报告已重生成，见 `H00-02-FREEZE-REPORT-20261204.md` 本轮更新段 |
| REG-10 | 验收口径 | P2 | 11 张「E+T」票中 9 张仅 E 级证据却打印 PASS（`envelope` 不区分 E/T） | `scripts/accept-enterprise-harness.mjs` CASES 表 | **FIXED @2026-12-05** `accept-enterprise-harness.mjs` 按票声明 `levels` 数组，封套输出 `evidenceObtained`/`missingLevels`/逐级 `levels{status,expected,actual,command}`；T/Qᴮ/Pᴬ 仅认具名非开发签署，部分覆盖记 PARTIAL |
| REG-11 | H04-02 | P2 | 对活动工作树复算，只要有人同时开发就 FAIL（审计期间实测 `unassigned=1`，收尾时 0） | `scripts/atomic-commit-groups.cjs` | **PARTIAL @2026-12-05** 已补 `packages/platform-control/native/`（G1）与 4 个平台包 `pnpm-lock.yaml`（G6）的归属规则，当前工作树 `changed 257 / assigned 257 / unassigned 0`；仍按活动工作树复算，尚未改为按 commit 分组 |
| REG-12 | H02-02 | P2 | 公共 schema 未迁移，`dvp_templates` 表与 `asset BLOB` 仍在 DDL | `platform-knowledge/src/store.ts:35,750-764` | **FIXED @2026-12-05** v14 库内只存通用资产引用，字节落库外 `knowledge-assets/` 并纳入备份；旧表迁移后只读保留 |

已修复项（审计期间对方处理，保留记录）：
- H01-03 验收脚本原跑 control 包不存在的 `model-route-host.test.ts`；现拆为 `H01-03`（control）+ `H01-03b`（workbench）——`scripts/accept-enterprise-harness.mjs:153-154`。
- H04-02 `unassigned` 从 1 变为 0（`runtime-adapter-secondary.ts` 已归组）。

### 一·补2　§九新增发现的台账化（REG-13…，2026-12-05 回写）

| ID | 来源 | 严重度 | 摘要 | 状态 |
|---|---|---|---|---|
| REG-13 | §9.3 #9 | P0 | `knowledge_revisions` 主键仍为 `(id,revision)`，仅补 `org_id/region` 列与索引；第二租户录同一 `knowledgeId` 仍会 `KNOWLEDGE_REVISION_STALE` | **OPEN** 需改主键/唯一键（schema 迁移，破坏性，待批准） |
| REG-14 | §9.3 #1 | P0 | 90 个生产直连脚本受 Git 跟踪，含硬编码明文 HTTP 地址与 `DELETE FROM PATIENT_PROFILE` | **OPEN（用户决策）** 移库/清历史/加保险丝均需批准 |
| REG-15 | §9.3 #2 | P0 | `dataSecurity` 脱敏开关在产品代码不存在，但文档/skill 曾声称开启即拒读 | **PARTIAL @2026-12-05** skill/标准/对比文档已加声明更正；产品实现/撤销声明待决策 |
| REG-16 | §9.3 #3/#4/#5 | P0 | 上游宿主 LGPL/MPL 义务、无 SBOM 传递闭包、`dm-viz` 无锁文件 | **PARTIAL @2026-12-05** `dm-viz/pnpm-lock.yaml` 已补；许可证范围已在 `evidence/h06-03/license-review.md` 澄清；上游二进制义务仍待法务 |
| REG-17 | §9.3 #7/#8 | P0 | 回执照抄 expected 摘要即可激活；重验清除无需新回执 | **OPEN** 未在本轮范围 |
| REG-18 | §9.3 #10 | P0 | ECharts 走 CDN 且无 SRI，图表页向 jsdelivr 出站 | **FIXED @2026-12-05** 本地内联 `platform-viz/assets/echarts-5.5.1.min.js`（Apache-2.0，含 LICENSE/NOTICE），默认零 CDN |
| REG-19 | §9.3 #6 | P0 | 上游基线文档记 rc.1，实际 checkout rc.5；另有坏检出 `upstream/deepseek-harness` | **PARTIAL @2026-12-05** `docs/UPSTREAM-BASELINE.md` 已复核为 `9c2670d3…`；坏目录删除待用户确认 |
| REG-20 | §四-1 | P2 | H00-02 冻结报告/清单失效 | **FIXED @2026-12-05** 清单与报告已按当前工作树重生成（见该文件“本轮更新”段） |

## 二、生产未接通（P0，必须修）

### P0-1　H03-04 审核面：只有前端，没有后端

| 事实 | 证据 |
|---|---|
| 客户端调用 `GET /api/knowledge/review/candidates`、`POST .../accept` | `packages/platform-workbench/src/api.ts:1119`、`:1128` |
| 控制面 `/api/knowledge/*` 只实现 `releases` 分支 | `packages/platform-control/src/http.ts:567` |
| 知识包 HTTP 路由表 40 条无该路径 | `packages/platform-knowledge/src/http.ts` `ROUTES` |
| 全仓 grep `review/candidates` 仅命中客户端 | `grep -rn "review/candidates" packages/*/src` |

**后果**：工作台审核页打开即 404。13 个测试全绿是因为测的是 `knowledge-states.ts` 纯函数与组件渲染，**没有一条打通到后端**。

**修法**：控制面加两个只读路由（`policy.authorize(principal,'knowledge.review')` + 转发知识包 `search(states:['CANDIDATE'])`），或把前端入口摘除并如实标「未实现」。约 40 行。

### P0-2　H04-01 自动发布：策略门在生产默认关闭

| 事实 | 证据 |
|---|---|
| `enforceReleasePolicy` 仅由构造选项 `=== true` 开启 | `packages/platform-knowledge/src/service.ts:134` |
| 生产装配构造时**未传**该选项 | `packages/platform-knowledge/src/cordis.ts:330-332`：`new KnowledgeService(storePath, { safetyChecker })` |
| 全仓唯一设 true 之处是测试（5 处） | `packages/platform-knowledge/tests/release-policy.test.mjs:61,78,105,142,178` |

**后果**：`RELEASE_POLICY_DENIED`、`RELEASE_SHRINK_BLOCKED`、`POINTER_CONFLICT` 在生产**永不可能触发**。A4/A5 的授权、缩减保护、指针 CAS 只有测试意义。

**修法**：`cordis.ts` 的配置项加 `enforceReleasePolicy` 并在部署中设为 true；或明确改为「A4/A5 未启用」并把 H04-01 降为 PARTIAL。1 行 + 配置。

### P0-3　H01-02 / H02-02 模板注册：链路对不上

三处独立缺口，任一都足以让模板注册不可用：

| 缺口 | 证据 |
|---|---|
| ① 控制面**没有** `/templates/*` 代理路由，但所有错误文案都指引「经控制面 /templates/register」 | `grep -rn "templates" packages/platform-control/src/*.ts` 为空；文案见 `plugins/dm-dvp/src/index.ts:841`、`:1184`、`write.ts:543` |
| ② 写读租户键不一致：注册走 HTTP 用 `principal.orgId/region`（`http.ts:232`），dm-dvp 读走进程内且**不传** orgId/region（`index.ts:832`、`:1188`）→ 写进 `acme/eu`、读查 `('','')`，**必然 EMPTY** | `packages/platform-knowledge/src/service.ts:1376` |
| ③ 公共 schema 仍 v12，`dvp_templates` 表与 `asset BLOB` 仍在 DDL，计划 §6 的迁移未做 | `packages/platform-knowledge/src/store.ts:35`、`:750-764` |

**修正说明**：我最初判断「生产装配完全没传 serviceAuthenticator」**不准确**——`cordis.ts:350-368` 在配置了 `http.serviceCredentials` 时会传入 `credentialAuthenticator`，且允许 `kind:'operator'`，服务层 `TEMPLATE_FORBIDDEN` 能通过。真实情况是：**全仓只有 1 个测试文件出现 `serviceCredentials`，没有任何部署配置或生成器写它**，因此现有部署下模板注册无可用凭据。

## 三、证据被抬高（P1）

### P1-1　H01-03 模型路由：没有「管理员」这个角色

| 事实 | 证据 |
|---|---|
| `Principal.kind` 只有 `'operator' \| 'service'` | `packages/platform-control/src/policy.ts:5` |
| `model.default.set` 被加入 `operatorActions` → **任何员工主体都能改组织默认模型** | `policy.ts:118` |
| 测试用 `service` 主体冒充「无管理权」，测不出员工越权 | `tests/model-default-generation.test.ts:17-18`、`:57` |
| 带代际 CAS + 审计的 `setModelDefault` **全仓零调用方**（UI 无入口） | `grep -rn "models/default\|setModelDefault" packages/platform-workbench plugins scripts` 为空 |
| 宿主预检请求**不带调用者凭据**，校验的是匿名请求 | `packages/platform-workbench/src/model-route-host.ts:125-128`、`index.ts:203` |
| 预检失败返回 `CROSS_ORIGIN_REFUSED`，与授权无关 | `index.ts:206` |
| ~~验收脚本仍在跑 control 包里不存在的 `model-route-host.test.ts`~~ **已于审计期间修复**：现拆为 `H01-03`（control 4 例）与 `H01-03b`（workbench `model-route-host` + `model-route-sync`） | `scripts/accept-enterprise-harness.mjs:153-154` |

**结论**：「管理员用可信 Principal 才可按代际变更并审计」这条验收**不成立**。这不是编码问题——需要先在身份模型里定义「管理员」，是设计决策。

### P1-2　H01-05 退出屏障：实现正确，T 级证据不存在

- env 白名单、`osDomainPolicy=required` 判定、取消不假报完成**均已正确实现**（`service.ts:5745-5746`），`worker-close-proof.test.ts` 7 例 + `worker-isolation.test.ts` 14 例。
- 但计划要求「真实独立进程、网络/文件隔离」，实际 Validator **仍是进程内执行**；DVP-06 的 `WORKER_EXIT_UNPROVEN:WORKER_CLOSE_FAILED:UNPROVEN` 只是被如实映射为 UNKNOWN，根因未消除。
- 定点单跑 `audit-worker-lifecycle.test.ts` **13/13 全绿**（1.1s/0.7s），全量套件下同两条跑 95s/4s 失败 → **负载时序假阳性**，但全量套件曾挂死 45 分钟无输出，会拖死 `verify-all`，需单独处理。

### P1-3　H02-05 受管消费：四插件仍是可选 runId + LIVE 回落

| 插件 | runId | 无 runId 时 | 证据 |
|---|---|---|---|
| dm-listing | 可选 | `retrieval:'LIVE'` + 读活库 | `plugins/dm-listing/src/index.ts:224-260` |
| dm-participants | 可选 | 同上 | `index.ts:272-300` |
| dm-viz | 可选 | 同上 | `index.ts:281-308` |
| dm-dvp | 可选 | 同上 | `index.ts:453`、`:539` |

计划 §2 要求「删除受管 profile 文件/活库回退」，Phase 2 要求「4 插件受管消费**必须** runId」。现状与计划不符。

另：`runBindingTargetId` 在 `config.ts:60` 定义、`:552` 校验形状，但**全仓无任何代码读取**，是死配置项。

`states` 在四插件均硬编码 `['ACTIVE']`，无法从参数传入 CANDIDATE —— 这点**符合** G0 候选可见边界，是正确实现。

### P1-4　H01-01 绑定统一：三个负例缺口

已实现且正确：runId 逐字校验、失败关闭、不跨 Run 串用、中心不可达不回落（`run-binding-cross-run.test.ts` 3 例）。

缺口：
1. 「**过期**」负例无法实现——绑定文件无 expiresAt 字段，解析器不校验过期。
2. 「**授权撤回**」负例无测试。
3. 「**先热 A 缓存再用 B**」——`cordis.ts` 有 `fileBindingCache`，但只出现在测试文件头注释里，**三个测试文件从未调用该缓存**。
4. 控制面 `knowledge-binding.ts` 与知识包 `run-binding-file.ts` 是两份**参数顺序不同**的副本（`(path, readFile, expectedRunId)` vs `(path, expectedRunId, readFile)`），仅靠注释约束一致。

### P1-5　H02-01 审计写时链：实现正确，缺独立锚点

已核实：`AUDIT_GENESIS`、`auditEventHash(prevHash|id|revision|operation|details|created_at)`、`event()` 同事务取链头写入、`verifyAuditChain` 从锚点重算、旧行 `prev_hash NULL` 明示（`store.ts:17-21`、`:848-900`）。

缺口：计划 §5 要求「独立受控锚点」，实际 `auditChainHead` 只从库内取——**库被整体替换时无法发现**。

## 四、口径问题（报告不实）

### 1. H00-02 冻结报告已失效

报告 §1 声明「共 89 条，全部逐条归属」；实测当前 **180 条**，其中 **40+ 文件不在清单内**（含 `store.ts`、`policy.ts`、`validation.ts`、`release.ts`、`snapshot-readonly.ts` 等核心文件）。计划 §7 要求它作为 H04-02 的输入，现已不能承担该角色。

### 2. 11 张「E+T」票里 9 张只有 E 级证据

`harness` 的 `envelope` 只带 `evidenceLevel`，不区分 E 与 T；H02-02/05、H03-01…04、H04-01/02、H06-01 共 9 张被打印 PASS，执行的命令**全部是单元/集成测试**，没有一条是环境证据。

### 3. H04-02 的统计口径

审计期间实测曾 FAIL（`unassigned=1`，新增文件 `runtime-adapter-secondary.ts` 未归属）；收尾复核时已 `unassigned=0`。这项本身是「对活动工作树复算」，**只要有人同时开发就会 FAIL**。建议改为「对某个 commit 分组复算」而非工作树。

## 五、门禁实测

| 门禁 | 结果 |
|---|---|
| `check-development-standard.mjs` | **PASS**（23 条基线，0 新增违规），两轮一致 |
| `accept-enterprise-harness --all` | 首轮 8 PASS / 17 NOT_RUN；二轮 **18 PASS / 1 FAIL（H04-02）/ 6 NOT_RUN / 1 BLOCKED** |
| `platform-control` 全量（`--test-concurrency=1`） | 曾出现 20 fail（撞上他人改 `validate()` 权限门，已由对方修复）；后出现 2 例 B02 时序失败 + 挂死 45 分钟 |
| 定点单跑 `audit-worker-lifecycle.test.ts` | **13/13 全绿** → 上条定性为负载假阳性 |
| `platform-knowledge` / workbench / 四插件 / 脚本门（首轮） | 全 PASS |

**重要事实**：审计开始时（04:00）`harness` 只接 8 条真实用例，其余写死 `NOT_RUN`，工作树 131 项；审计期间另一会话持续开发，到 08:45 已 178 项、18 PASS。「19 票 PASS」是在审计过程中才出现的。

## 六、建议处置顺序

| 优先级 | 动作 | 工作量 |
|---|---|---|
| 1 | `cordis.ts` 传 `enforceReleasePolicy`（H04-01） | 1 行 + 配置 |
| 2 | 补 `/api/knowledge/review/candidates` 两路由，或摘除前端入口（H03-04） | ~40 行 |
| 3 | 统一模板租户键 + 加控制面 `/templates/*` 代理 + 部署凭据（H01-02） | ~60 行 |
| 4 | 身份模型定义「管理员」（H01-03）——**设计决策，非编码** | 需先定方案 |
| 5 | 绑定文件加 expiresAt + 撤回负例 + 缓存路径测试（H01-01） | ~30 行 |
| 6 | 发布报告把 §二 的 H01-02/H03-04/H04-01 改为 PARTIAL 并注明「E 级通过、生产装配未接通」 | 文档 |

## 七、审计边界

- 未读真实临床正文、`.runtime` 项目内容、生产知识 SQLite、任何凭据。
- 未执行真实宿主 / 迁移 / 发布 / 临床资格验证。
- 子智能体未参与签署；本文不构成任何 T/Qᴮ/Pᴬ 证据。
- 所有结论带 `文件:行号`，均在 2026-12-05 08:40–08:50 对当时工作树复核过一遍；期间两处变化已就地注明：H04-02 从 `unassigned=1` 变为 `unassigned=0`（§四-3）、H01-03 验收脚本拆包（§三 P1-1）。“180 项改动”为 08:50 读数，另一会话仍在推进。

## 八、致另一个会话

本报告对应的工作树与我审计起点**不一致**（同一分支同一 HEAD，未提交改动 131 → 180）。请按条处理：

- 若你已修复 §二/§三 任一项，请在该条后追加「已修 @时间 @文件:行号」并保留原判断，便于第三方对账。
- 若你认为某条判断有误，请直接附反证（`文件:行号` 或命令输出）。
- **不要为了让报告变绿而删条目**——计划 §9 把「硬写 PASS」列为硬停止项。

相关文件：[H-SIGNOFF-REGISTER-20261205.md](H-SIGNOFF-REGISTER-20261205.md)（待签项）、[H-DELIVERY-REPORT-20261204.md](H-DELIVERY-REPORT-20261204.md)（被审报告）。

---

## 九、另一会话的修复与新增发现（2026-12-05 09:30–11:00）

按 §八 约定，在原文追加，不删任何原条目。

### 9.1 已修复（附文件与验证）

| 原条 | 修复 | 文件 | 验证 |
|---|---|---|---|
| **新增 P0**：工作台在真实 DSH 宿主中完全不可用 | 补 `dsh.bundle` 声明。此前宿主打印 `skipping profile bundle "@ec-clinical/platform-workbench": declares no dsh.bundle`，跳过整个 bundle，`/platform-workbench/api/*` 全 404 | `packages/platform-workbench/package.json` | UI 真测发现，修复后待复跑 |
| **新增 P0**：验收脚本假绿——不存在的测试文件判 PASS | `runTests()` 加文件存在性预检 + `pass>0` 下限 + 输出含 `Could not find` 判失败 + `signal` 检查 | `scripts/accept-enterprise-harness.mjs:32-75` | H01-03 由假 PASS 变真实；全量重跑 19 PASS + 新增 H01-03b |
| §三 P1-1（H01-03 路径） | 拆为 H01-03（control 4 测试）+ H01-03b（workbench 32 测试） | 同上 `:153-154` | 两票真实 PASS |
| **新增 P0**：悬空指针回落活库 | `snapshotFromRelease` 三处 `return undefined` → `return null`（坏指针失败关闭） | `packages/platform-knowledge/src/snapshot-readonly.ts:73,78,80` | 知识包 224/224 |
| **新增 P0**：备份空库假绿 | 打开前校验文件存在/非空/`quick_check`/`app_id`+`user_version` 非 0/至少一张表 | `packages/platform-control/src/backup.ts:68-105` | 新错误码 `BACKUP_SOURCE_MISSING`/`NOT_A_DATABASE` |
| **新增 P0**：verifyBackup 只验字节 | 增 `quick_check`+身份 pragma+关键表存在性+manifest 路径逃逸检查 | 同上 `:140-200` | 同上 |
| **新增 P0**：发布/撤回/回滚无角色授权 | 新增 `assertReleaseAuthority()`（仅 `kind==='operator'`）；HTTP 映射 403 | `packages/platform-knowledge/src/release.ts:117-124`、`src/http.ts:104-115` | 知识包 224/224（原 9 个测试主体补 `kind`） |
| **新增 P0**：出网白名单 fail-open | `if (!allowlist.length) return;` → fail-closed（有声明无 allowlist 即拒；`['*']` 显式全放行） | `packages/platform-control/src/child-worker.ts:165-179` | `worker-isolation` 17/17 |

### 9.2 由并行子代理修复中（待回收验证）

审计链并发分叉 / `prev_hash IS NULL` 洗白 / 尾部截断无锚点；知识库纳入备份；恢复清理 `-wal`/`-shm`；恢复原子性。四项均有本机复现证据（见 Ops 报告）。

### 9.3 新增未修复项（原报告未覆盖）

| # | 缺陷 | 证据 | 严重度 |
|---|---|---|---|
| 1 | **85 个生产直连脚本被 git 跟踪**，69 个含硬编码 `10.111.6.155:2222`（明文 HTTP），**21 个含 `DELETE FROM PATIENT_PROFILE`** 可对生产 RBQM 真实执行；部分从仓库外读管理员口令 | `plugins/dm-participants/scripts/*.mts` | P0（数据安全事件，非代码缺陷） |
| 2 | **`dataSecurity` 脱敏开关在产品代码中不存在**——文档/skill 声称开启后拒读 Cover/Approval，实际 `git grep dataSecurity -- plugins packages` 零命中；`dm-dvp/src/parse.ts:28-31` 明确两者 `readable: true` | 两套说法并存 | P0（合规声明不实） |
| 3 | **LGPL 义务未履行**：`@img/sharp-win32-x64` 声明 `Apache-2.0 AND LGPL-3.0-or-later`，分发 `libvips-*.dll` 19MB，但 LICENSE 全文为 Apache-2.0（`grep "GNU LESSER"` = 0），无源码指针 | `upstream/.../@img/sharp-win32-x64/` | P0（法务） |
| 4 | **MPL 义务未履行**：`dsh-sdk-app` 无条件挂 `office-kit` → `libreoffice-kit`（MPL-2.0），落盘 192MB 二进制，无 MPL 正文与 sources 归档证据 | `upstream/.../bundle/sdk-app/cordis.patch.yml:36-39` | P0（法务） |
| 5 | **无 SBOM 生成器**；`dm-viz` 无 `pnpm-lock.yaml`（依赖由邻居包符号链接决定） | `plugins/dm-viz/` | P0（供应链可复现性） |
| 6 | **上游基线冲突**：文档记 `fcc0ad46…`(rc.1)，实际 checkout `9c2670d3…`(rc.5)；另有坏 checkout `upstream/deepseek-harness`（无 HEAD、残留 `shallow.lock`） | `docs/UPSTREAM-BASELINE.md:38` | P0（可复现性） |
| 7 | **回执照抄 expected 摘要即可激活**：`validation-protocol.ts:182-203` 只校验结构绑定，`receipt.exit` 可选且从不校验 | QA 复现：不执行套件、直接填 `actualDigest: digest(expected)` → `state: ACTIVE, CONTENT_CLAIMS` | P0 |
| 8 | **重验清除无需新回执**：`resolveRevalidation` 只 `UPDATE state='DONE'`；`REVALIDATION_REQUIRED` 全仓 0 命中 | `feedback-ledger.ts:179-196` | P0 |
| 9 | **`knowledge_revisions` 主键缺租户维度**：第二租户录同一 `knowledgeId` → `KNOWLEDGE_REVISION_STALE`，插件种子跨租户导入必失败 | `store.ts:432-436` | P0（schema 级） |
| 10 | **ECharts 走 CDN 且无 SRI**：生成的临床图表页向 `cdn.jsdelivr.net` 发起出站并执行其脚本 | `platform-viz/src/render.ts:166`、`dm-participants/src/participant-page.ts:229` | P0（供应链+出境） |

### 9.4 对交付报告的修正建议

按 §六 第 6 条执行：H01-02 / H03-04 / H04-01 应改 PARTIAL（E 级通过、生产装配未接通）；另新增 H03-02（重验无回执）、H03-01（回执可伪造）两项降级。**H02-01 按 QA 意见应升至 P0**（尾部截断 `chainValid=true` 且 `breaks=0`，测试名声称覆盖「截断」但无一条 DELETE 用例）。

### 9.5 真实 UI 验证能力（本轮新增）

`scripts/ui-live-verify.mjs`：启动真实 DSH web 外壳 + 隔离控制面，Playwright（系统 Chrome）打开真实页面、读启动令牌、截图、抓控制台错误、探测 workbench API。首轮即抓到 9.1 第一条（bundle 被跳过）——这是单测与 verify-all 都不可能发现的缺陷类型。

**结论不变且更明确：当前系统不可放行。** 优先顺序：① 生产直连脚本移出仓库并清历史（数据安全）；② harness 假绿已修，重跑复核全部 PASS；③ 发布链路从 Config 类型+白名单+生产构造三处打通；④ 回执须校验真实退出证据；⑤ 许可证义务与 SBOM；⑥ 上游基线唯一化。

### 9.6 审计方对 §九 的逐条核实（2026-12-05 09:55，只读）

对 §九 中最严重的四条做了独立复核，结论**全部成立**，其中一条数字需更正：

| §九 条 | 核实命令 | 实测 | 判定 |
|---|---|---|---|
| #1 生产直连脚本 | `git ls-files plugins/dm-participants/scripts \| wc -l`；`git grep -l 10.111.6.155`；`git grep -l "DELETE FROM PATIENT_PROFILE"` | **90 / 69 / 6** | 成立；原文「85 个」「21 个 DELETE」需更正为 **90**、**第 #1 条 DELETE 为 6**（21 可能是含其他写语句的计数，请 §九 作者补命令） |
| #2 `dataSecurity` 开关不存在 | `git grep -n dataSecurity -- packages plugins` | **0 命中** | 成立 |
| #7 回执照抄 expected 即可激活 | 读 `packages/platform-knowledge/src/validation-protocol.ts:182-205` | `verifyValidationReceiptV2` 只校验 permission/epoch/executor/request 绑定与 `results` 结构，**无 `actualDigest===expectedDigest` 比较，无 `exit` 字段校验** | 成立；与本报告 §三 P1-1 记的 `validation.ts:640` 的 `FAKE_PASSED` 是**两条不同路径**（V-01/V-02 协议版未加该比较），需两条都修 |
| #9 `knowledge_revisions` 缺租户 | 读 `packages/platform-knowledge/src/store.ts:432-436` | `PRIMARY KEY(id,revision)`，无 org/region 列 | 成立 |

补充一条关联判断：§三 P1-1 已记 `validation.ts:640` 有 `KNOWLEDGE_RECEIPT_FAKE_PASSED` 封堵，但那是**旧回执路径**；§九 #7 指的是 **V-02 协议路径**（`validation-protocol.ts`），两者未互通。修复时不能只改一处。

**审计方立场**：§九 的判断我认可，不代签、不代修；上述四条已在本节留证，供处置方对账。
