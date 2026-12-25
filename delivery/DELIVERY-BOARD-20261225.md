# 交付看板 · ec-harness 临床智能体平台

**日期**：2026-12-25（v2，首批范围已定 DVP 主导）　**编制**：交付总控
**状态**：工程候选，**HOLD，禁止生产放行**
**目标链**：从训练项目学经验 → 生成可直接使用的 DSH 场景插件 → 达到可上线标准

## 0 基线、方法与本轮增量

| 项 | 值 |
|---|---|
| 仓库 / 分支 | `ec-harness` / `feat/arch-remediation-20261217` |
| 远端 tip | `cdd1c19`（"feat: update workspace"） |
| 委托口径 HEAD | `fed882b` —— 实为 `cdd1c19` 的**父提交**，落后 1 个提交（见 D-1） |
| 核实方式 | `git fetch` + `git archive fed882b` 抽取到 `/tmp/arch` 只读核查；未改源码、未提交、未连 PG、未跑 verify-all |
| 本地工作区说明 | 当前工作区签出的是旧 Python 训练项目树（`feat/data-egress-switch-refactor`），**不是**本分支；所有结论基于 `/tmp/arch` 抽取树 |
| 边界 | 未读「_原始文件」（该分支无此目录）、未读密钥、未全库重扫 |
| 本轮增量取证 | 聚焦 `plugins/dm-dvp`、`plugins/dm-listing`、`plugins/edc-build`、`scripts/*dvp*`、`scripts/verify-all.cjs`、`packages/platform-workbench/*.patch.yml` |

---

## 1 首批范围：DVP 主导

| 应用 | 结论 | 依据 | 排期位置 |
|---|---|---|---|
| **DVP**（`plugins/dm-dvp`） | **纳入，主导首批** | 唯一"评分协议已进主门禁 + 零 R/PG/模型依赖"的生产线（详见 §2） | 阶段 G1 主线 |
| **build**（`plugins/edc-build`） | **后置，列第二批** | 依赖最轻（仅 `fast-xml-parser`，无 R、无 PG），但 `scripts/verify-all.cjs` 对它 **0 命中**：没有独立评分协议脚本，只有 `edc-build-round.mjs`/`edc-learning-round.mjs` 两个需控制面的驱动入口；且判对错依赖人工行级裁决 → 现只能出"编译可复现"级回执 | G1 后半 / G2 |
| **listing**（`plugins/dm-listing`） | **后置，列末位** | 三重外部依赖：R 运行时（`src/runner.ts:13` `Rterm`/`Rscript`）+ R 包锁 + 真实批次数据；`scripts/verify-listing-linux.mjs` 虽能出 `RESULT: PASS`，但**未注册进 verify-all**；README 自述"模型生成的主程序尚无真实或合成项目验证" | G2 之后 |

判据口径：先选**能拿到验收回执**、再比**外部依赖多少**。build 在依赖上最优但回执能力最弱，listing 反过来，DVP 两项同时占优，故 DVP 主导。

---

## 2 DVP 生产线可用度评估

### 2.1 现在可用到什么程度（取证）

| 环节 | 现状 | 证据 |
|---|---|---|
| 应用登记 | 完整：`appId: ec.dvp`、`capabilityId: ec.dvp.develop`、材料角色 4 类、产物 3 类、`accountability.acceptanceSamples` 三条 | `plugins/dm-dvp/application.json` |
| 插件实现 | `0.3.43`，依赖仅 `fflate/yauzl/fast-xml-parser`，**无 R、无 PG** | `plugins/dm-dvp/package.json` |
| 单测规模 | 67 个测试文件（五插件中最多） | `plugins/dm-dvp/tests/` |
| xlsx 产出 | 自研 `xlsx-out`/`template-xlsx`，不依赖外部 Office/R | `plugins/dm-dvp/src/write.ts:10,20` |
| 评分协议 | `scripts/dvp-eval-90.mjs`，纯 Node、不 import 包内代码、内嵌合成夹具、`--selftest` 已知答案自测 | 脚本头注释 + `--selftest` |
| 门禁位置 | `verify-all.cjs:108`（eval selftest）、`:109`（轮末清理）、`:110`（三口径比对）**三条已在主门禁** | `scripts/verify-all.cjs:108-110` |
| 判定阈值 | 已实现 `applyVerdict`，target=0.90（来自 DEV-D07，`TH_PLACEHOLDER(DEV-D07)` 已回填 0.90） | `scripts/dvp-eval-90.mjs:22,191,527,791` |
| 学习轮 | `dvp-learning-round.mjs` 已接线：对照→归因→分角色沉淀→整合→QC 评审→仅激活 QC 认可候选 | 脚本头注释 |

### 2.2 缺什么才能出 PASS 级回执

| # | 缺口 | 后果 | 归属 |
|---|---|---|---|
| G-1 | **KT-0e 宿主段恒 `NOT_RUN`**：脚本明写"离线评测无法执行真实宿主，恒标 NOT_RUN，并阻断相应验收" | 最高只能到 ENGINEERING_VERIFIED，**不可能**到 PILOT_APPROVED | 脚本设计如此（`dvp-eval-90.mjs:24,71-73`） |
| G-2 | 夹具仅内嵌合成演示（`synthetic:true` 强制），DEV-D07 §3 的黄金/盲测需求尚未冻结成 D13 夹具 | 分数不能代表临床准确率，只能证明协议自洽 | D13（夹具冻结）未启动 |
| G-3 | 阈值 0.90 出自 DEV-D07，而该文状态 `DRAFT — 未评审、未签署`，阈值项按 D06 用 `TH-xx` 占位 | 评测 PASS 无业务效力，不能作为放行依据 | 业务系统所有者 + QA 签核 |
| G-4 | 学习轮需 operator token + 控制面 + 知识服务（PG）；生成端正本由宿主模型驱动，未接获批模型网关 | 只能跑离线评分端，跑不了真实一轮"学经验→沉淀" | B-1 / B-4 |
| G-5 | 回执本身没有 schema，也没有输入侧摘要绑定（`contentDigest` 只用于 `backup-pg.ts` 备份一致性） | 即便跑通，也无法证明"这次分数对应这份输入" | **本轮 W-01 解决** |

**结论**：DVP 可立即产出**ENGINEERING_VERIFIED 级**可复跑回执（无 PG、无 R、无模型）；PASS 级回执缺 G-1/G-2/G-3 三件外部输入，其中 G-1 是脚本的诚实设计，不应绕过。

---

## 3 定点核实结果：文档声称 vs 代码事实

状态：**已验证**＝本次只读取证可确认；**待验证**＝需一次运行或走读；**阻塞**＝缺外部输入。

| # | 事项 | 文档声称 | 代码事实 | 状态 |
|---|---|---|---|---|
| V-1 | 需求基线 | 208 槽，194 条有实现，206/208 无正式回执 | `evidence/req-verification-20261212.json` 仅 **206** 条（`CODE_DONE` 193 / `ENV_BLOCKED` 13），且是静态定位非执行回执 | 已验证（缺口成立），**分母口径需对齐** |
| V-2 | CI 从未在托管 runner 运行 | 未运行 | `verify.yml` 头注释 `REMOTE RUN EVIDENCE: NOT_RUN` | 已验证 |
| V-3 | 评测仅 14 条合成 golden 且不在 verify-all | 同上 | 需拆两条线：门禁内是包级合成召回（`verify-all.cjs:102`）；14 条外置 golden 配 `knowledge-recall-eval.mjs`，**未**注册进 verify-all | 已验证，**原表述需修正** |
| V-4 | deid-service 未接入 | 未接入 | 全仓仅 `platform-knowledge/src/embedding/privacy.ts:76` 一处注释提及 | 已验证 |
| V-5 | 区域驻留无工件 | 无 | `deployment/` 只有 `local/` | 已验证 |
| V-6 | 引用只校标识符、不校输入摘要 | 同上 | `contentDigest` 在 `platform-control` 仅见 `backup-pg.ts` | 待验证（方向成立，需引用写入路径走读） |
| V-7 | 人工修正进不了正文 | 同上 | `service.ts:4273-4291`：修正走 `reasonCode` 封闭词表 + revision-hold | 待验证 |
| V-8 | `expiresAt` 永远为空 | 同上 | 字段遍布 `release.ts:52/72/95`、`authority/*`、`run-binding-file.ts`、`trusted-role.ts:370`，且有校验与过期判定（`service.ts:1177`） | 待验证，**口径需先界定**（条目 / 发布策略 / 绑定） |
| V-9 | 多租户在线排队不做 | 不做 | 本轮未取证 | 待验证 |
| V-10 | 硬编码限制审计（在跑） | 在跑 | `docs/` 无审计工件 | 待验证，无产出 |
| V-11 | 知识库闭环（在跑） | 在跑 | `docs/` 无 20261223 之后新增；远端 `trae/agent-*` 无新提交 | 待验证，无产出 |
| V-12 | 基线一致性 | HEAD `fed882b` | 远端 tip `cdd1c19` | 已验证，需定基线 |
| **V-13** | DVP 评测链可离线跑 | "训练/评测真实执行未接线" | 评分端 `dvp-eval-90.mjs` 纯 Node 可跑且**已在主门禁**；未接线的是**生成端与宿主段** | 已验证，**原表述需按端拆分** |
| **V-14** | DVP 无 R 依赖 | — | 依赖仅 3 个 JS 包；xlsx 自研 | 已验证 |
| **V-15** | build 无评分协议 | — | `verify-all.cjs` 对 edc-build 0 命中；仅有需控制面的 round 驱动 | 已验证 |
| **V-16** | listing 依赖 R | — | `dm-listing/src/runner.ts:13` `Rterm`/`Rscript`；`verify-listing-linux.mjs` 未进 verify-all | 已验证 |
| **V-17** | profile 禁用装卸/schedule/goal/hmr | 审计方结论 | `packages/platform-workbench/employee-web.patch.yml` 冻结 **8 行** `disabled`：`ui-sidebar`、`tool-plugin-manager`、`schedule`、`tool-schedule`、`goal`、`command-goal`、`tool-goal`、`hmr`；注释声明"增删任何一行都会改变员工默认可达面"，须同步 `tests/host-profile-rows.test.ts` | 已验证（与审计一致） |
| **V-18** | "HTTP 只有 GET" | 审计方结论 | 该叠加层只做禁用，不涉方法；`platform-workbench/src/index.ts:36` 有 `ALLOWED_METHODS = ['GET','HEAD','POST','PUT']`，非 GET 需 write origin（`:241`） | **口径待澄清**：是"场景目录接口只读"还是"整站只允许 GET"？我不改审计结论，只标口径 |

---

## 4 交付看板主表

| 阶段 | 当前主线 | 负责人 | 验收判据（可执行） | 状态 | 阻塞项 | 下一轮候选 |
|---|---|---|---|---|---|---|
| G1 | **W-01 DVP 验收回执机制 v1** | 测试工程师（主）＋AI 应用工程师＋产品经理 | 回执校验脚本对合法集返回 0、三类负例非 0；DVP 首批 5 条回执字段齐备且 `commit`/`inputDigest` 可复算；每条 PASS 附真实命令与退出码，否则记 BLOCKED 并写明缺 G-1/G-2/G-3 哪一项 | **待验证**（本轮派发） | G-1/G-2/G-3 仅影响 PASS 级，不影响 ENGINEERING 级 | T-09 DVP 夹具冻结、T-10 阈值签核 |
| G0 | 训练项目经验→插件规范映射 | 知识库工程师 | 每条映射指到训练项目证据与插件落点 | 待验证 | 装配面限制（§7） | T-11 |
| G2 | 门禁可信化 | 测试工程师 | 托管 runner 留一次 run 记录含失败项 | **阻塞** | B-1、B-3 | — |
| G3 | 试点放行 | 医疗合规与质量 | 具名业务/QA/发布签核 | **阻塞** | 全部阻塞项 | — |

---

## 5 上线标准逐项对照

| # | 标准 | 现状 | 判定 |
|---|---|---|---|
| 1 | 需求可追溯 + 正式回执 | 206 槽只有静态定位；回执机制本轮才建 | 未达标 |
| 2 | 全量门禁在受控 runner 绿 | `NOT_RUN` | 未达标 |
| 3 | 临床准确性达门槛 | DVP 有 0.90 判定协议但夹具为合成、阈值未签、宿主段 `NOT_RUN` | 未达标（协议达标，数据与签核未达标） |
| 4 | 数据出域与脱敏链路 | deid 仅注释 | 未达标 |
| 5 | 知识闭环 | 在跑，无工件 | 未达标 |
| 6 | 多租户 + 区域驻留 | 排队未做；`deployment/` 仅 `local` | 未达标 |
| 7 | 插件可直接交付 | DVP 登记与测试最完整；交付证据包（安装/样例/期望产物/回执）缺 | 部分达标（DVP 领先） |
| 8 | 合规签批 | 未发生 | 未达标 |

---

## 6 阻塞清单（必须先拿到的东西）

| ID | 需要什么 | 由谁提供 | 卡住什么 |
|---|---|---|---|
| B-1 | 隔离 PostgreSQL（≥17.x）＋ ≥32 GiB 测试卷 | 用户 / IT | verify-all 预检、学习轮、所有需真实执行的 PASS 回执 |
| B-2 | R 运行时 + `R_PACKAGE_LOCK` | IT | **仅 listing**（DVP 不需要，故 DVP 可先跑） |
| B-3 | 托管 runner | 用户 / IT | 标准 2 门禁真实运行记录 |
| B-4 | 获批模型网关凭证（不读密钥，只确认可用） | 用户 / 模型负责人 | DVP 生成端正本、可证实采用指标 |
| B-5 | 研究级留出样本（去标识化） | 临床医学专家 / 用户 | 临床泛化与 80% 门槛 |
| B-6 | deid 生产参数与签发公钥/轮换 | 安全 / IT | 临床数据进链路 |
| B-7 | 插件市场上架清单与审核口径 | 产品经理 / 用户 | "可直接使用"的定义 |
| B-8 | 验收基线提交（`fed882b` vs `cdd1c19`） | 用户 | 回执 `commit` 可比性 |
| **B-9** | DVP 夹具冻结（DEV-D07 §3 → D13 裁决书） | 业务系统所有者 + QA | G-2：合成夹具不能代表临床准确率 |
| **B-10** | 0.90 阈值签核（DEV-D07 由 DRAFT 转受控） | 业务系统所有者 + QA | G-3：评测 PASS 无业务效力 |
| **B-11** | DVP 宿主段可执行环境（控制面 + PG + 已装插件） | IT（含 B-1） | G-1：`NOT_RUN` 无法转 PASS |

---

## 7 装配面限制与依赖顺序（新增，来自硬编码审计）

**已核实**：`packages/platform-workbench/employee-web.patch.yml` 以 8 行 `disabled` 冻结员工默认可达面——`tool-plugin-manager`（插件装卸）、`schedule`/`tool-schedule`、`goal`/`command-goal`/`tool-goal`、`hmr`、`ui-sidebar`。注释明确该 8 行即"有效配置契约"，与 `tests/host-profile-rows.test.ts` 断言绑定。

**对本轮的影响**：不阻断验收回执主线（回执走离线脚本与文档证据，不依赖员工面装配）。

**对"学经验→生成插件"的影响**：阻断，且必须按下面顺序解，不能并行开：

| 顺序 | 依赖项 | 被卡住的环节 | 为什么排这个位置 |
|---|---|---|---|
| 阶段 1（本轮） | 无（回执照做） | — | 先有回执，"生成的插件是否可用"才有判据；否则恢复装配面只是让不可验证的东西更容易装 |
| 阶段 2 | 插件装卸（`tool-plugin-manager`）+ 场景可配（场景表常量） | 新插件无法在员工面装卸、场景无法扩充 → "生成插件"只能停在仓库里 | 手工安装可绕过，但每轮生成都要人工装，学经验闭环无法自动成立 |
| 阶段 3 | `schedule` / `goal` 三件套 | 定时评测、无人值守学习轮无法编排 | 手工触发可绕，先不做；等回执与装卸稳定后再开 |
| 阶段 4 | `hmr` | 仅影响开发迭代效率 | 与交付无关，最后处理 |

注：HMR 恢复会改变员工面配置契约，需同步改 `host-profile-rows.test.ts` 与 D10 分流结论；按项目规则属"系统流程代码"相关面，须人类评审后落地，AI 只出方案。

---

## 8 下一轮候选（排序即优先级）

1. **T-09 DVP 夹具冻结**（P0）：解除 G-2，唯一能让 DVP 分数具备业务含义的动作。
2. **T-10 阈值签核**（P0）：解除 G-3，否则评测 PASS 只是工程自证。
3. **T-03 输入侧摘要绑定**（P0）：V-6，回执立身之本。
4. **T-01 门禁真实运行**（P0）：B-1/B-3 到位即可。
5. **T-02 deid 接线**（P0）：合规硬门槛。
6. **T-12 build 评分协议**（P1）：补上后 build 可升第二批。
7. **T-04 驻留工件 / T-05 多租户排队**（P1）：G3 前必须。
8. **T-06 知识闭环 / T-07 硬编码审计**（P1/P2，在跑）：等工件。

---

**本轮一句结论**：首批范围按"回执可得 + 依赖最少"落到 DVP 主导，build 后置第二批、listing 末位；G1 主线随之从 listing 换成 DVP，理由是 DVP 是唯一评分协议已进主门禁且零 R/PG 依赖的生产线，能立刻产出 ENGINEERING 级可复跑回执，而 listing 会被 R 与批次数据直接卡死。阶段 1 证据工程通过与否，取决于 `inputDigest` 能否复算与 PASS 是否附真实命令。
