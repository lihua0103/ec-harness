# DSH 平台测试报告（阶段性）——系统整体运行 · DVP 插件 · 智能体知识库 · 其余插件 · 全页面

> 2026-12-12 复核：46/46、`652138f`。最新读数见 07 文档：第 1、3、10.4 章的 verify-all 43/43、561 条未提交改动与 HEAD `51e7170` 为 2026-12-11 读数，已被 2026-12-12 实测取代（`verify-all` 46/46 exit 0；改动已入库至 `652138f` 并推送 `github/dev`）。02 分册 TC-GATE 15 条本轮未重跑，其余 NOT_RUN 结论不变。

## 1 报告信息与总体结论

| 项 | 内容 |
| --- | --- |
| 报告名称 | DSH 平台测试报告（阶段性）——系统整体运行 · DVP 插件 · 智能体知识库 · 其余插件 · 全页面 |
| 版本 | V0.9 阶段性 |
| 日期 | 2026-12-11 |
| 编写 | AI 测试经理（第二十二次验收会话） |
| 报告性质 | 阶段性测试报告：本轮只成文，未执行任何测试操作（不起环境、不复制数据、不跑 verify-all／单测／benchmark／真实场景） |
| 验收对象基线 | 分支 dev，HEAD `652138f`（已推送 `github/dev`），工作树原 561 条改动已入库（12-11 读数：HEAD `51e71702f18b43bd42ab3ad354ab8efe3fd67c59`，未提交改动 561 条，其中 `plugins/`、`packages/`、`apps/`、`scripts/` 下 509 条；静态核对 2026-12-11） |
| 既有执行记录基线 | 既有执行记录自述同样基于 dev／HEAD `51e7170`（EXECUTION-RESULT-20261210.md:3，下称 ER） |
| 隔离环境口径 | 根目录 `$TEMP/dsh-acceptance/full`；知识权威 4310、控制面 3197、Web 3082（01-验收计划总纲.md:140，下称 01）；就绪判据 `GET /api/health`=200、`GET /health`=200（01:146） |
| 状态取值 | PASS／FAIL／BLOCKED／PARTIAL／NOT_RUN／N／A；PARTIAL 计入未通过（01:126-128） |
| 本轮执行结论 | 全部范围本轮复测 NOT_RUN；本报告只引用既有证据并标注出处，不新增任何测试结论 |
| 修订记录 | 2026-12-11 定稿：定点回查完成；TC-GATE-10 与 TC-API-C-14 定级 P2，TC-NFR-01 终态 PASS（ER:257 并入 ACC-DEF-EVD-01 待更正） |

**一句话总体结论**：2026-12-12 复测全量门禁 `verify-all` 46/46 全绿、exit 0，四套合同 control-pg 26/26、knowledge-pg 19/19、control-sqlite 26/26、knowledge-sqlite 18/18（KNW-WR-02 不适用），当前树整体门禁通过（12-11 读数：最后一次全量门禁 `verify-all` 43/43 全绿，ER:13、ER:372-378；其后工作树有 561 条未提交改动，静态核对 2026-12-11，该批改动已入库至 `652138f` 并推送 `github/dev`）；DVP 插件、智能体知识库、其余三插件、全页面四个范围在本轮均为 NOT_RUN。

### 1.1 定稿回查记录（2026-12-11）

本轮只做文档定点回查，未执行任何测试；回查结论如下。

| 回查项 | 依据 | 结果 |
|---|---|---|
| 第 2 章顺序表、第 3 章总览表「本轮复测」列 | 逐格取值（10 行） | 全为 NOT_RUN |
| 4.4 / 5.5 / 6.4 / 8.4 结论句 | 逐句读 | 无「通过 / 运行正常」类断言 |
| verify-all 43/43 | ER:13、ER:378 | 与原文一致（12-12 读数：46/46 exit 0，见文首复核行） |
| 控制面 1757 / 1756 / 0 / 1 | ER:374 | 与原文一致（含 C-14 幂等新增 9 例） |
| 02 终轮 PASS 12 / FAIL 2 / BLOCKED 20 | ER:135 | 与原文一致 |
| TC-NFR-01 证据 | ER:163-173；evidence/acceptance-20261210/TC-SED-51/report.json（records 30000、repeats 3、consistent true、status PASS） | 证据齐全，终态记 PASS |
| 5.2 工具矩阵 17 行工具名与注册行号 | plugins/dm-dvp/src/index.ts（注册行 469、563、657、765、922、978、992、1048、1085、1138、1172、1187、1203、1241、1271、1312、1403） | 17 行逐行一致；注册工具去重 17 个 |
| C-14 幂等实现三处行号 | packages/platform-control/src 的 http.ts:302、projects.ts:57、works.ts:32 | 与源码一致 |
| `verify-all.cjs:51`、`:90` | 两行原文 | 一致：遍历 packages／plugins／apps 目录，把各包的 verify 登记为执行目标 |
| 四插件版本与工具数 | 各插件 package.json 的 version；src/index.ts 的 `defineTool(` 计数 | dm-dvp 0.3.31／17、dm-listing 0.2.12／21、dm-participants 0.1.9／12、dm-viz 0.1.9／17，均与报告一致 |
| 三条 README 不一致（ACC-DEF-DOC-01／02／03） | plugins/dm-dvp/README.md:10 写 15 个、plugins/dm-viz/README.md:28 写 14 个、plugins/dm-listing/README.md:3 写 0.2.4 | 与报告所记一致 |

回查附带发现：ER:126、ER:159 仍写「无幂等键」，与现行源码矛盾，已并入 ACC-DEF-EVD-01 待更正。

## 2 测试范围与优先级

### 2.1 五级测试顺序

顺序取自用户 2026-12-11 裁定：① 先保证系统整体运行正常 → ② 优先 DVP 插件 → ③ 系统智能体知识库功能 → ④ 其余三插件（dm-listing、dm-participants、dm-viz）→ ⑤ 全页面逐按钮。

| 顺序 | 范围 | 主分册 | 用例规模 | 本轮复测 |
| --- | --- | --- | --- | --- |
| ① | 系统整体运行 | 01 全量门禁；02 K／C 面健康项；04 TC-E2E-01；06 相邻项 | TC-GATE 15 条（01:169-185） | NOT_RUN |
| ② | DVP 插件 | 04 端到端与智能体质量；02 C／W 面运行派发与代理 | 点名 6 条 + 前置对象 5 条 + 02 面 7 条（见 5.3） | NOT_RUN |
| ③ | 系统智能体知识库 | 03 知识沉淀专项（59 条）；02 K 面（11 条）；06 相关 4 条 | TC-SED 59 条（03:72-181） | NOT_RUN |
| ④ | 其余三插件 | 五个分册均未点名，无 TC 编号 | 无编号用例；按插件静态事实 + 对话通道核查 | NOT_RUN |
| ⑤ | 全页面逐按钮 | 05 WebUI 页面（50 条） | TC-UI 50 条（05:85-203） | NOT_RUN |

### 2.2 用户裁定

| 日期 | 裁定 | 落点 |
| --- | --- | --- |
| 2026-12-11 | 测试顺序按 2.1 五级执行 | 本报告第 3 至 8 章按此顺序组织 |
| 2026-12-10 | 知识沉淀是验收重点 | 第 6 章单列，并按 03 分册两层判据表述（03:11） |
| 2026-12-10 | harness 能自主全量验证的事不设人工确认；多余人工断点按 P1 缺陷记 | 6.3 自主优先条款与人工断点 |
| 2026-12-10 | 按 AI 测试经理视角 | 全篇以页面逐按钮、表单逐校验、权限逐角色、数据逐隔离为口径（05:11） |
| 2026-12-10 | 真实启动工作台跑真实场景为主、固化用例只作底线，两类分开汇报 | 第 3 章分两列，全文不合并两类结果 |
| 2026-12-11 | 七项待裁定全部「按需求／架构设计实现」 | 第 9 章缺陷与裁定项 |
| 2026-12-11 | 交付分两道门：开发验收门＝隔离环境；真实环境放行门四项 NOT_RUN | 第 10 章 |
| 2026-12-11 | ACC-DEF-R01「运行收口」列开发第一优先 | 9.1、10 |
| — | 测试数据用已脱敏的 `D:\project\company\epro\Project\EC-DVP-DSH`；其中名字以 `_原始` 开头的目录／文件一律不读只登记存在；原目录只读，副本放 `$TEMP/dsh-acceptance/workspaces/<项目>/` | 5.4；本轮未动、未盘点该目录 |

### 2.3 状态口径

| 状态 | 含义 | 计入通过率 |
| --- | --- | --- |
| PASS | 判据全部满足且有证据 | 是 |
| FAIL | 判据不满足 | 否 |
| PARTIAL | 部分判据满足或仅覆盖部分范围 | 否（计入未通过） |
| BLOCKED | 前置不满足、无法执行 | 否 |
| NOT_RUN | 未执行 | 否 |
| N／A | 不适用 | 否 |

### 2.4 两类结果必须分开

| 类别 | 定义 | 本报告记法 |
| --- | --- | --- |
| 固化用例（底线） | 各包单测、脚本门禁、接口用例等可机械执行的用例 | 按 ER 记录状态原样引用，带 `（ER:行号）` |
| 真实启动场景 | 真实启动工作台、真实项目、真实模型调用下跑通的场景 | 独立成列；本轮全部 NOT_RUN |

## 3 总体结果一览

| 范围 | 固化用例（记录状态） | 真实启动场景 | 本轮复测 | 未通过主因 |
| --- | --- | --- | --- | --- |
| ① 系统整体运行 | TC-GATE 15 条：PASS 10／部分 1／FAIL 2／BLOCKED 1／NOT_RUN 1（ER:11-25）；最终基线 verify-all 46/46（2026-12-12 实测；12-11 读数：43/43，ER:13、ER:372-378） | 隔离环境知识权威 4310 + 控制面 3197 可起且健康，Web 3082 未被拉起（ER:90、ER:161） | NOT_RUN | 本轮未重跑 TC-GATE 15 条；全量门禁 12-12 已复测 46/46 exit 0（12-11 读数：其后有 561 条未提交改动，静态核对 2026-12-11，现已入库至 `652138f`）；GATE-08／09／10／12／14 非 PASS |
| ② DVP 插件 | 计划内 18 条（含 02 面 7 条）无逐条结果记录 | 真实项目场景未启动 | NOT_RUN | 需真实模型调用与真实项目副本；执行器缺口未补 |
| ③ 系统智能体知识库 | TC-SED 59 条：仅 TC-SED-51 实跑 PASS（ER:163-173），其余逐条状态文档未记（ER:218）；02 K 面含在终轮 12 PASS／2 FAIL／20 BLOCKED（ER:135） | 知识沉淀闭环未真实跑通 | NOT_RUN | 需造合成数据 7 条、需控制面配合 18 条、边界内拿不到 4 条（ER:218） |
| ④ 其余三插件 | 无 TC 编号；四插件测试随 verify-all 46/46 一并通过（verify-all.cjs:51、:90 按目录发现并登记各包 verify；46/46 为 2026-12-12 实测；12-11 读数：43/43，见 ER:13、ER:378） | 未启动 | NOT_RUN | 只有对话工具通道，无 Run／worker 入口（静态核对 2026-12-11） |
| ⑤ 全页面逐按钮 | TC-UI 50 条全部 NOT_RUN（ER:214） | 未做真实浏览器走查 | NOT_RUN | 无多身份／多租户／表单夹具，且分册要求真实浏览器（ER:207-214） |

## 4 系统整体运行

### 4.1 固化用例（TC-GATE 15 条）

| 编号 | 名称 | 记录状态 | 备注与坐标 |
| --- | --- | --- | --- |
| TC-GATE-01 | 上游只读 | PASS | 两命令均 exit 0，`git status --porcelain` 输出 0 行（ER:11） |
| TC-GATE-02 | 开发规范检查 | PASS | 主命令与 `--self-test` 均 exit 0（ER:12） |
| TC-GATE-03 | 全量门禁 | PASS（终轮） | `verify-all.cjs` 46/46，`FAILED:` 段为空，exit 0（2026-12-12 实测；12-11 读数：43/43，ER:13） |
| TC-GATE-04 | 控制面全量 | PASS | 1740 例／1739 通过／0 失败／1 跳过（ER:14） |
| TC-GATE-05 | 知识包全量 | PASS | 568 例／568 通过／0 失败（94 个测试文件）（ER:15） |
| TC-GATE-06 | 五包全量 | PASS | runtime 357、identity 73、workbench 410、viz 124（+2 skip）、workbook 9，均 0 失败；workbench build 成功（ER:16） |
| TC-GATE-07 | 应用、黄金集与角色卡登记 | PASS | 三脚本均 exit 0（ER:17） |
| TC-GATE-08 | 存储合同与夹具隔离 | 部分 | 六份库 authority 为 null（ER:18、ER:82-86） |
| TC-GATE-09 | SDK 验收套件 | FAIL | 12 例 10 通过，两例失败（ER:19、ER:42-50） |
| TC-GATE-10 | 企业 Harness 与知识角色 | FAIL | 27 工单 11 PASS／12 PARTIAL／4 FAIL（ER:20、ER:73-77） |
| TC-GATE-11 | 逐包重建 | PASS | 14 步，执行 13，跳过 1（ER:21） |
| TC-GATE-12 | 冻结清单与物料清单 | BLOCKED | `freeze-rc-manifest.cjs` REFUSED，且会覆写已审基线（ER:22） |
| TC-GATE-13 | 登记类检查 | PASS | 两脚本均 PASS（ER:23） |
| TC-GATE-14 | 回执与需求台账 | NOT_RUN | 未逐门禁出 `plan-receipt.mjs` 回执（ER:24） |
| TC-GATE-15 | 小应用校验 | PASS | `apps/enterprise-workbench/verify.mjs` 10/10（ER:25） |

通过标准：L1 全部门禁 PASS、零失败零超时（01:191）。按此标准，TC-GATE 记录态为未通过（存在 1 部分、2 FAIL、1 BLOCKED、1 NOT_RUN）。TC-GATE 15 条 12-12 未重跑，记录态不变；其中 GATE-03 全量门禁 12-12 实测 46/46、exit 0。

### 4.2 最终基线数字

| 项 | 数字 | 坐标 |
| --- | --- | --- |
| verify-all | 46/46 全绿，exit 0，无失败项（多次实测，752s／14m16s） | 2026-12-12 实测；12-11 读数：43/43（ER:13、ER:372-378） |
| 四套合同 | control-pg 26/26、knowledge-pg 19/19、control-sqlite 26/26、knowledge-sqlite 18/18（KNW-WR-02 不适用） | 2026-12-12 实测 |
| 控制面 | 1757 例／1756 通过／0 失败／1 跳过（含 C-14 幂等新增 9 例） | ER:372-378 |
| 知识包 | 568 例／568 通过／0 失败 | ER:372-378 |
| 规范门禁 | exit 0 | ER:372-378 |
| tsc（control + knowledge） | exit 0 | ER:372-378 |
| 当前工作树 | 原 561 条改动已入库，HEAD `652138f` 并推送 `github/dev` | 2026-12-12 实测；12-11 读数：未提交改动 561 条（plugins／packages／apps／scripts 下 509 条），静态核对 2026-12-11 |

### 4.3 真实启动场景

| 场景 | 已记录事实 | 本轮复测 |
| --- | --- | --- |
| 隔离环境起服务 | 知识权威 127.0.0.1:4310 + 控制面 3197 可起且健康，默认发布 ec.dvp 0.3.31（ER:90） | NOT_RUN |
| Web 3082 | 未被 env.mjs 拉起，W 面 5 条 + R-02 BLOCKED（ER:161） | NOT_RUN |
| 真实环境放行门 | 四项全部 NOT_RUN（01 第 11 节） | NOT_RUN |
| 冷启动 ≤60 秒（TC-NFR-02） | NOT_RUN，需浏览器与三进程计时（ER:257 段表） | NOT_RUN |

### 4.4 结论

2026-12-12 复测全量门禁 46/46 全绿、exit 0，四套合同 control-pg 26/26、knowledge-pg 19/19、control-sqlite 26/26、knowledge-sqlite 18/18（KNW-WR-02 不适用），当前树整体门禁通过；TC-GATE 15 条 12-12 未重跑，仍为 NOT_RUN。（12-11 读数：最后一次全量门禁 43/43 全绿，ER:13、ER:372-378；当时本轮未复测、其后有 561 条未提交改动，静态核对 2026-12-11，该批改动已入库至 `652138f`。）

## 5 DVP 插件（优先）

### 5.1 静态事实

| 项 | 事实 | 坐标 |
| --- | --- | --- |
| 包名与版本 | `@ec-clinical/dsh-dm-dvp` 0.3.31 | 静态核对 2026-12-11 |
| 应用标识 | appId `ec.dvp`、capabilityId `ec.dvp.develop`、defaultScenario `dvp.produce` | application.json:2／:16／:24 |
| 测试文件 | 28 个 `*.test.ts` | 静态核对 2026-12-11 |
| 工具数 | 源码注册 17 个 | plugins/dm-dvp/src/index.ts（逐条见 5.2） |
| 文档一致性 | README.md:10 写「工具（15 个）」，与源码 17 个不一致 | ACC-DEF-DOC-01 |
| 运行通道 | 只有对话工具通道，无 Run／worker 入口 | 静态核对 2026-12-11 |

### 5.2 工具矩阵（17 行）

后三列本轮全部 NOT_RUN：本报告未执行任何工具调用，也未起环境。

| 工具名 | 注册处 | 正例 | 参数错例 | 越权／越界例 |
| --- | --- | --- | --- | --- |
| dm_dvp_methods | plugins/dm-dvp/src/index.ts:469 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_materialize_card | plugins/dm-dvp/src/index.ts:563 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_reconcile | plugins/dm-dvp/src/index.ts:657 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_knowledge_capture | plugins/dm-dvp/src/index.ts:765 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_knowledge_validate | plugins/dm-dvp/src/index.ts:922 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_knowledge_events | plugins/dm-dvp/src/index.ts:978 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_status | plugins/dm-dvp/src/index.ts:992 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_overview | plugins/dm-dvp/src/index.ts:1048 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_parse_workbook | plugins/dm-dvp/src/index.ts:1085 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_validate_rules | plugins/dm-dvp/src/index.ts:1138 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_suggest_cases | plugins/dm-dvp/src/index.ts:1172 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_render_checks | plugins/dm-dvp/src/index.ts:1187 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_read_protocol | plugins/dm-dvp/src/index.ts:1203 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_scan | plugins/dm-dvp/src/index.ts:1241 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_read_workbook | plugins/dm-dvp/src/index.ts:1271 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_write_workbook | plugins/dm-dvp/src/index.ts:1312 | NOT_RUN | NOT_RUN | NOT_RUN |
| dm_dvp_coverage_plan | plugins/dm-dvp/src/index.ts:1403 | NOT_RUN | NOT_RUN | NOT_RUN |

### 5.3 计划内 DVP 用例

| 用例号 | 名称 | 与 DVP 的关系 | 记录状态 | 本轮复测 | 坐标 |
| --- | --- | --- | --- | --- | --- |
| TC-E2E-02 | 应用发布就绪 | 逐条点名 | 未记（34 条 BLOCKED 内） | NOT_RUN | 04:111 |
| TC-E2E-08 | DVP 合著队形跑通 | 逐条点名 | 未记（34 条 BLOCKED 内） | NOT_RUN | 04:117 |
| TC-E2E-09 | 独立复核与定向返修 | 逐条点名 | 未记（34 条 BLOCKED 内） | NOT_RUN | 04:118 |
| TC-AGT-01 | 黄金集回归·DVP 插件黄金集 11 个用例 | 逐条点名 | 未记（34 条 BLOCKED 内） | NOT_RUN | 04:170 |
| TC-AGT-08 | 产物质量评分 | 逐条点名 | 未记（34 条 BLOCKED 内） | NOT_RUN | 04:177 |
| TC-AGT-12 | 岗位按角色卡执行 | 逐条点名 | 未记（34 条 BLOCKED 内） | NOT_RUN | 04:181 |
| TC-E2E-19 | 现成真实场景脚本全过 | 以其为前置／对象，未点名 DVP | 未记（34 条 BLOCKED 内） | NOT_RUN | 04:128 |
| TC-E2E-23 | 意见对立逐级升级 | 以其为前置／对象，未点名 DVP | 未记（34 条 BLOCKED 内） | NOT_RUN | 04:139 |
| TC-E2E-24 | 超限降级顺序收口 | 以其为前置／对象，未点名 DVP | 未记（34 条 BLOCKED 内） | NOT_RUN | 04:140 |
| TC-AGT-03 | 工具调用正确性 | 以其为前置／对象，未点名 DVP | 未记（34 条 BLOCKED 内） | NOT_RUN | 04:172 |
| TC-AGT-10 | 合著成本上限 | 以其为前置／对象，未点名 DVP | 未记（34 条 BLOCKED 内） | NOT_RUN | 04:179 |
| TC-API-C-02 | 三十四个资源分组全覆盖 | 02 面运行派发 | FAIL（分册表三写错） | NOT_RUN | 02:227、ER:158 |
| TC-API-C-03 | 参数校验 | 02 面运行派发 | 见终轮 BLOCKED 集合 | NOT_RUN | 02:228、ER:135 |
| TC-API-C-09 | 知识代理路由 | 02 面运行派发 | 见终轮 BLOCKED 集合 | NOT_RUN | 02:234、ER:135 |
| TC-API-C-16 | 知识权威不可达 | 02 面运行派发 | BLOCKED（不能单停一侧） | NOT_RUN | 02:241、ER:161 |
| TC-API-W-01 | 代理透传 | 02 面代理 | BLOCKED（3082 未起） | NOT_RUN | 02:247、ER:161 |
| TC-API-W-03 | 控制面不可达与未配置 | 02 面代理 | BLOCKED（不能单停一侧） | NOT_RUN | 02:249、ER:161 |
| TC-API-W-05 | 代理路径校验 | 02 面代理 | BLOCKED（3082 未起） | NOT_RUN | 02:251、ER:161 |

04 面 40 条的整体记录态：34 条 BLOCKED（需真实模型调用 26、需人工判定 8，ER:187、ER:193），其余 6 条文档未记（ER:187-193 段）。

### 5.4 真实项目场景

| 场景 | 计划做法 | 记录状态 | 本轮复测 |
| --- | --- | --- | --- |
| 脱敏项目盘点 | 对已脱敏项目目录做清单盘点；`_原始` 开头目录／文件只登记存在不读 | 未盘点 | NOT_RUN |
| 链路冒烟 | 复制副本到 `$TEMP/dsh-acceptance/workspaces/<项目>/`，原目录只读，跑通读写链路 | 未执行 | NOT_RUN |
| 产物比对 | 产物与黄金期望逐项比对（对应 TC-AGT-08、TC-AGT-01） | 未执行 | NOT_RUN |

前置风险：执行前须先确认插件扫目录与写簿逻辑不会进入 `_原始` 目录、不会写回原路径（见 10.2）。

### 5.5 结论

DVP 插件为第二优先级，但本轮未执行任何工具调用与真实场景；17 个工具的正例、参数错例、越权／越界例三类均 NOT_RUN，计划内 18 条用例均无本轮结果。已知文档不一致 1 项（ACC-DEF-DOC-01）。

## 6 系统智能体知识库

### 6.1 03 分册 59 条按 10 小节

记录状态口径：除 TC-SED-51 实跑 PASS（ER:163-173）外，逐条状态文档未记（ER:218 只记可执行性分类 30／18／7／4），故本表除该条外记 NOT_RUN。

| 小节 | 编号范围 | 条数 | 记录状态 | 坐标 |
| --- | --- | --- | --- | --- |
| 5.1 捕获 | TC-SED-01~08 | 8 | NOT_RUN（逐条状态未记） | 03:72 |
| 5.2 分诊 | TC-SED-09~11 | 3 | NOT_RUN（逐条状态未记） | 03:87 |
| 5.3 候选与安全入库 | TC-SED-12~17 | 6 | NOT_RUN（逐条状态未记） | 03:95 |
| 5.4 自动验证与激活（核心） | TC-SED-18~28 | 11 | NOT_RUN（逐条状态未记） | 03:106 |
| 5.5 人工兜底入口 | TC-SED-29~33 | 5 | NOT_RUN（逐条状态未记） | 03:122 |
| 5.6 发布与指针 | TC-SED-34~37 | 4 | NOT_RUN（逐条状态未记） | 03:132 |
| 5.7 绑定与固定消费 | TC-SED-38~43 | 6 | NOT_RUN（逐条状态未记） | 03:141 |
| 5.8 检索 | TC-SED-44~52 | 9 | NOT_RUN（TC-SED-51 除外，见 6.2） | 03:152 |
| 5.9 采用与反馈 | TC-SED-53~57 | 5 | NOT_RUN（逐条状态未记） | 03:166 |
| 5.10 唯一写者与审计 | TC-SED-58~59 | 2 | NOT_RUN（逐条状态未记） | 03:176 |
| 合计 | 01~59 | 59 | 1 条 PASS、其余未记 | 03:72-181 |

判据两层叠用，任一层不通过即专项不通过（03:11）。接口面 K 面 TC-API-K-01~11（02:210-220）含在 02 终轮 PASS 12／FAIL 2／BLOCKED 20 内（ER:135）。

### 6.2 已实跑项与状态口径

| 用例 | 记录状态 | 事实 | 坐标 |
| --- | --- | --- | --- |
| TC-SED-51 检索基准 | PASS | 30000 条 × 3 轮；p50 命中 14.47 ms／未命中 0.512 ms；p95 命中 24.197 ms／未命中 1.418 ms；召回 1、排序 1、`consistent` true、`summary.status` PASS | ER:163-173 |
| TC-NFR-13 跨区屏障 | PASS（限合成） | passed=12 failed=0 total=12 | ER:275 段、ER:308-310 |
| TC-NFR-19 备份恢复 | PARTIAL | 脚本层 17/17 通过；真实环境备份恢复与 RPO／RTO 未覆盖 | ER:275、ER:308-310 |
| TC-NFR-07 凭据与令牌不泄露 | PARTIAL | 无真实派发，前置未满足，不记 PASS | ER:263 |
| TC-NFR-01 检索基准报告完整性 | PASS（终态，既有证据） | ER:163-173 + evidence/acceptance-20261210/TC-SED-51/report.json（records 30000、repeats 3、consistent true、status PASS）；ER:257 的 BLOCKED 属文档滞后，并入 ACC-DEF-EVD-01 待更正；本轮未复测 |

### 6.3 自主优先条款与人工断点

| 条款 | 内容 | 已登记口径 | 检出实例 |
| --- | --- | --- | --- |
| 03:26（三层授权第二层） | 机器能全量验证的知识，从验证请求签发到下一 Run 绑定采用，全程不设人工确认 | 多余人工断点按 P1 缺陷记 | 尚无检出实例（本轮未执行） |
| 03:29（独立性不等于人工） | 独立性由独立验证主体保证，把独立性实现为人工确认属不必要人工断点 | 同上 | 尚无检出实例（本轮未执行） |
| TC-SED-28（03:120） | 人工断点盘点：列出全部人工确认点并逐点定性 | 能机器验证却设人工的按 P1 记 | NOT_RUN |
| TC-UI-20（05:133） | 逐页面登记人工确认点并逐处判定 | 机器能验证却要求人工的按 P1 记 | NOT_RUN |

### 6.4 结论

知识库是验收重点（2026-12-10 裁定），但 59 条中仅 TC-SED-51 有实跑证据，逐条状态文档未记（ER:218），本轮全部 NOT_RUN；TC-NFR-01 终态按既有证据记 PASS（ER:163-173、evidence/acceptance-20261210/TC-SED-51/report.json），ER:257 的 BLOCKED 属文档滞后，已并入 ACC-DEF-EVD-01 待更正；本轮未复测。

## 7 其余三插件

五个分册均未点名 dm-listing／dm-participants／dm-viz，无 TC 编号（01:151、04:40 仅以 Listing 作测试项目出现）。四插件测试随 verify-all 46/46 一并通过（verify-all.cjs:51 按目录发现各包、:90 统一执行各包 verify；12-11 读数：43/43）。

| 插件 | 包版本 | 工具数 | 测试文件数 | 对话通道 | 运行通道 | 真实场景 |
| --- | --- | --- | --- | --- | --- | --- |
| dm-listing | 0.2.12（appId `ec.listing`） | 21 | 18 | 有 | 无 Run／worker 入口 | NOT_RUN |
| dm-participants | 0.1.9（appId `ec.participants`） | 12（`pt_viz_` 前缀） | 6 | 有 | 无 Run／worker 入口 | NOT_RUN |
| dm-viz | 0.1.9（appId `ec.viz`） | 17 | 9 | 有 | 无 Run／worker 入口 | NOT_RUN |

附带静态事实：dm-participants 的 knowledgePluginId 为 `ec-clinical-dm-participants`（application.json:17）；dm-viz 为 `ec-clinical-dm-viz`（application.json:17），且 application.json 无 defaultScenario；dm-listing README.md:3 仍写「包版本0.2.4」，与 0.2.12 不一致（ACC-DEF-DOC-03）；dm-viz README.md:28 写「工具（14 个）」，与源码 17 个不一致（ACC-DEF-DOC-02）。四插件 knowledgePluginId 命名口径不一致（dm-dvp／dm-listing 用短名，另两个用 `ec-clinical-` 前缀）登记为 ACC-OBS-01，待执行时核实。

## 8 全页面逐按钮

### 8.1 TC-UI 50 条按 14 组

50 条全部 NOT_RUN（ER:214），原因：无多身份／多租户／表单夹具，且分册要求真实浏览器（ER:207-214）。

| 组 | 编号范围 | 条数 | 记录状态 | 本轮复测 | 坐标 |
| --- | --- | --- | --- | --- | --- |
| 入口与连接 | TC-UI-01~05 | 5 | NOT_RUN | NOT_RUN | 05:85 |
| 我的工作 | TC-UI-06~08 | 3 | NOT_RUN | NOT_RUN | 05:95 |
| 新建工作向导 | TC-UI-09~13 | 5 | NOT_RUN | NOT_RUN | 05:103 |
| 项目空间 | TC-UI-14~16 | 3 | NOT_RUN | NOT_RUN | 05:113 |
| 应用中心 | TC-UI-17 | 1 | NOT_RUN | NOT_RUN | 05:121 |
| 待我处理 | TC-UI-18~20 | 3 | NOT_RUN | NOT_RUN | 05:127 |
| 覆盖矩阵 | TC-UI-21 | 1 | NOT_RUN | NOT_RUN | 05:135 |
| 平台设置 | TC-UI-22~24 | 3 | NOT_RUN | NOT_RUN | 05:141 |
| 工作详情 | TC-UI-25~33 | 9 | NOT_RUN | NOT_RUN | 05:149 |
| 会话 | TC-UI-34~38 | 5 | NOT_RUN | NOT_RUN | 05:163 |
| 多语言 | TC-UI-39~41 | 3 | NOT_RUN | NOT_RUN | 05:173 |
| 权限与数据隔离 | TC-UI-42~45 | 4 | NOT_RUN | NOT_RUN | 05:181 |
| 兼容性与可用性 | TC-UI-46~48 | 3 | NOT_RUN | NOT_RUN | 05:190 |
| 探索式走查与冒烟 | TC-UI-49~50 | 2 | NOT_RUN | NOT_RUN | 05:198 |
| 合计 | 01~50 | 50 | 全部 NOT_RUN | NOT_RUN | 05:85-203 |

七个键控页：我的工作、历史会话、项目空间、应用中心、待我处理、覆盖矩阵、平台设置（05:11）。

### 8.2 控件五项与控件清单导出

| 项 | 要求 | 本轮状态 |
| --- | --- | --- |
| 控件清单导出 | 每页执行前导出全部可交互控件及其可访问名，存 `<用例号>-controls.json`（05:56） | NOT_RUN（未导出任何清单） |
| 可见 | 默认视口与 768 像素窄视口下均可见，或被容器查询正确切换（05:60-64） | NOT_RUN |
| 可用态正确 | 不可用控件须为禁用态并给出原因，不得点击后才报错 | NOT_RUN |
| 点击后结果正确 | 结果与控件语义一致，不得点击无反应或跳错页面 | NOT_RUN |
| 无权限时隐藏或禁用 | 无权限身份不得显示可点击的越权入口 | NOT_RUN |
| 快速重复点击不产生重复结果 | 连续点击 3 次只产生一次业务结果 | NOT_RUN |

### 8.3 中英双语用例

| 用例 | 内容 | 记录状态 | 本轮复测 | 坐标 |
| --- | --- | --- | --- | --- |
| TC-UI-23 | 语言切换与保持（切英文、刷新保持、切回中文） | NOT_RUN | NOT_RUN | 05:146 |
| TC-UI-39 | 英文全流程走通（补件、改派、裁决、撤回四条流程） | NOT_RUN | NOT_RUN | 05:177 |
| TC-UI-40 | 硬编码文案检测（逐页扫描中文字符） | NOT_RUN | NOT_RUN | 05:178 |
| TC-UI-41 | 缺译回退计数（回退条数须为 0） | NOT_RUN | NOT_RUN | 05:179 |

### 8.4 结论

50 条全部 NOT_RUN，未做任何真实浏览器走查；分册硬约束「以真实浏览器操作为准、不得替代人工逐页走查」（05:11）未满足，不冒充已验。

## 9 缺陷清单

### 9.1 缺陷与待决项

| 编号 | 级别 | 标题 | 状态 | 复现步骤 | 预期断言 | 证据位置 |
| --- | --- | --- | --- | --- | --- | --- |
| ACC-DEF-R01 | P1 | 运行收口 | 待修复 | 受管模式发生 maxTokens 截断 → 终态落 UNKNOWN → 同一工作再发起返回 409；取消后 UNKNOWN 仍占住工作 | 取消 → 取得退出证据 → 自动对账 → 同一工作可再发起；截断按 FAL-02 记 FAILED 并带原因码 | 01:301、01:303-308；静态核对 `自动对账` 在 packages/platform-control/src/ 零命中 |
| ACC-DEF-DOC-01 | P3 | dm-dvp README 工具数 15 与源码 17 不一致 | 待修复 | 对照 plugins/dm-dvp/README.md:10 与源码注册处 | README 工具数须与源码一致 | plugins/dm-dvp/README.md:10 |
| ACC-DEF-DOC-02 | P3 | dm-viz README 工具数 14 与源码 17 不一致 | 待修复 | 对照 plugins/dm-viz/README.md:28 与源码注册处 | README 工具数须与源码一致 | plugins/dm-viz/README.md:28 |
| ACC-DEF-DOC-03 | P3 | dm-listing README 版本 0.2.4 与 package.json 0.2.12 不一致 | 待修复 | 对照 plugins/dm-listing/README.md:3 与 package.json | README 版本须与包版本一致 | plugins/dm-listing/README.md:3 |
| ACC-DEF-EVD-01 | P2 | 执行结果文档自相矛盾 | 待修复 | 对照四处：06 计数（表内 vs ER:281）、TC-NFR-01 状态（ER:163-173 vs ER:257）、01 的 TC-GATE 结果表未随终态更新（ER:11-25 vs ER:372-378）；TC-NFR-01 终态已裁定 PASS（ER:163-173 + evidence/acceptance-20261210/TC-SED-51/report.json），ER:257 的 BLOCKED 待更正；另 ER:126、ER:159 仍写「无幂等键」，与现行源码（http.ts:302、projects.ts:57、works.ts:32）矛盾，待更正 | 四处计数与状态须自洽，结果表须与终态一致 | ER:11-25、ER:163-173、ER:257、ER:281、ER:372-378、ER:126、ER:159 |
| ACC-DEF-EVD-02 | P2 | results.json／REPORT.md 只存 1 条用例 | 待补 | 查看 evidence/acceptance-20261210/results.json:17-27、REPORT.md:5-11，仅 TC-API-C-13 BLOCKED 一条 | 03／04／05／07 须有用例级结果与证据 | results.json:17-27、REPORT.md:5-11 |
| ACC-OBS-01 | 待核实 | 四插件 knowledgePluginId 命名不一致；dm-viz 无 defaultScenario | 待执行时核实 | 对照四插件 application.json 的 knowledgePluginId 与 defaultScenario | 命名口径一致；defaultScenario 缺省须有依据 | 静态核对 2026-12-11 |
| TC-GATE-10 四条 FAIL | P2 | 企业 Harness 四工单 | 未修；基线快照落后，阻断 L1 出口，需重跑确认 | 按 ER:73-77 逐工单复现；共性为 2026-12-05 基线快照落后、工作树 112 未归属文件 | 零 FAIL；NOT_RUN 逐条列明原因（01:180） | ER:20、ER:73-77 |
| TC-API-C-14（C-14）并发创建幂等 | P2 | 并发创建幂等缺口（已实现，待重测确认） | 已实现·未重测（NOT_RUN） | 修复前同一请求体并发创建项目与工作各成功 2/2（ER:159）；现行源码已有 idempotency（http.ts:302、projects.ts:57、works.ts:32）；重测步骤：①带同一 Idempotency-Key 并发提交同一请求体；②同键提交不同请求体 | 相同键 + 相同请求返回原引用；相同键 + 异体返回 409 | ER:159、ER:406；静态核对 2026-12-11 |
| CTL-IDEM-02 | 未定级（文档未写） | run_command_outbox 同键异内容未报冲突 | 未修 | 第二次以同键异内容提交，`runId=run-idem02-b`、预算 9，返回 `created=false` 且记录仍是首案，行数=1 | 同键 + 异体须返回 409 | ER:455 |
| CTL-IDEM-03 | 未定级（文档未写） | delivery 侧同键异内容未报冲突 | 未修 | 第二次 `projectId=SYN-B` 同键提交，未报冲突 | 同上 | ER:456 |
| CTL-OOO-03 | 未定级（文档未写） | 乱序回执产生副作用 | 未修 | 甲认领成功后乙可重新认领；甲晚到完成仍写 `state=DONE`（完成只按 `message_id`，无持有者校验） | 完成须校验持有者 | ER:457 |
| 未重生成项 | — | SBOM 与冻结清单未重生成 | 未执行 | 当前树比清单记录 `c251a2b` 前进 2 提交，`--verify-digests` 报 12 项漂移 | 切新 RC 时重生成并立即提交 | ER:403-404 |
| 未签署项 | — | T 级具名签署 | 不能实现（需真实的人） | 需 QA_LEAD／IT_OPS／RELEASE_OWNER／LEGAL_OR_SUPPLY_CHAIN 角色 | 具名签署按 E 侧 PASS 记 PARTIAL 且 `missingLevels` 含 T | ER:411-415 |
| D3 受硬约束项 | — | 启动脚本是否只指向权威库 | 无法在约束内判定 | 需读的脚本只存在于受禁目录，仓库无生成器 | 须在授权范围内另行取证 | ER:403-404、ER:411-415 |

### 9.2 已修复缺陷

| 编号 | 现象 | 修复方向 | 回归证据坐标 |
| --- | --- | --- | --- |
| 无编号 | store 身份校验撕裂读：两条 PRAGMA 分两个读事务，并发开库被 COMMIT 穿过，误抛 MISMATCH | 读侧改单事务原子 | ER:361（6 例新测试 + 压力 5 轮 + 全量 0 失败） |
| 无编号 | SDK09 kill-by-marker 脚本编码：UTF-8 无 BOM + 中文注释，PowerShell 5.1 按 ANSI 吞掉整行，`-File` 恒返回空 | 整文件改纯 ASCII，匹配改为命令行 + 绝对 overlay 路径 | ER:362（实测 `# MATCH 16460 node.exe`） |
| 无编号 | SDK10 归因过宽：用例期间任何迟到拒绝一律翻 FAIL | 加 `bodyCompleted` 判据，主体完成只记 `strayRejection` | ER:363（`node --check` exit 0） |
| 无编号 | `/api/coverage-matrix` 500 | 解构丢 `this` 改实例调用 | ER:364（实测 200） |
| 无编号 | `/api/projects/:id/profile` 500 | 同源 | ER:365（5xx 归零） |
| 无编号 | `runCitationFacts` 同类隐患 | 同源，预防性修复 | ER:366 |
| 无编号 | 既有缺陷 3 项（RLS 注释提前闭合、registry 漏登记 14 张表、registry.test 漏扫 9 个子目录） | 逐项修并自测 | ER:27-31 |
| 无编号 | 验收设施 4 项（`observe()` 缺 json、RLS 夹具漏扫、注释闭合、reason-code 快照过期） | 逐项修 | ER:368 |
| 无编号 | freeze-rc-manifest 先写后判 | 改为先判 REFUSED 再写 | ER:403 |
| 无编号 | 签署模板字段不一致 | 修 4 个模板（含新增 h04-02），实测 `state:'real'` | ER:405 |
| 无编号 | D1 六份库权威、D2 部署生成器库名 | 填 authority／writable；库名改 `CONTROL_STORE_FILENAME` | ER:401-402 |
| 无编号 | TC-NFR-19 审计锚点演练缺步 | 新增 09c-a/b/c 三步，三次实跑 steps=20／passed=20 | ER:408；静态核对 drill-backup-restore.cjs 含 anchor 49 处 |

### 9.3 分册写错·非产品缺陷

| 项 | 事实 | 坐标 |
| --- | --- | --- |
| 02 表三 3 条路由 | 控制面返 `API_ROUTE_NOT_FOUND`，产品侧均有实现 | ER:158、ER:409 |
| TC-SED-07 工具名 | 分册写错工具名，非产品缺口 | ER:407 |
| 05 页面数与侧栏数及行号偏移 | 分册写 7 键控页，实际 12 页；侧栏 11 项 + 栏底设置；引用行号系统性偏移 | ER:201-203 |
| TC-GATE-09 两条 | 初判为分册／测试匹配假设问题，后经修复复验 | ER:33-50 |
| TC-API-K-02 判据造数 | 判据造数写法有误 | ER:123 |

### 9.4 验收执行器缺口（非产品缺陷）

| 缺口 | 事实 | 坐标 |
| --- | --- | --- |
| env.mjs 不拉起工作台 3082 | W 面 5 条 + R-02 BLOCKED | ER:161 |
| 不能单停一侧服务 | C-16、W-03 类用例无法执行 | ER:161 |
| 本地双替身固定 operator／admin | 无法构造九角色 | ER:161 |
| 合成知识数据未建 | 03 分册 7 条需造数 | ER:161、ER:218 |
| 无多身份／多租户／表单夹具 | TC-UI 50 条全部 NOT_RUN | ER:207-214 |

## 10 遗留风险与下一步

### 10.1 按五级顺序的待执行清单

| 顺序 | 待执行项 | 前置条件 | 状态 |
| --- | --- | --- | --- |
| ① | 复测全量门禁（TC-GATE 15 条，重点 GATE-08／09／10／12／14） | 当前树干净或改动已提交；重门禁同一时间只跑一份 | 部分：全量门禁 12-12 已复测 46/46 exit 0，改动已入库至 `652138f`；TC-GATE 15 条未重跑（12-11 读数：NOT_RUN） |
| ② | DVP 插件逐工具三例（正例、参数错例、越权／越界例） | 先查插件扫目录／写簿逻辑是否会进 `_原始` 或写回原路径；再搭隔离环境复制副本 | NOT_RUN |
| ③ | 知识库专项逐条（TC-SED 59 条） | 合成数据造数脚本；K 面 search 路由缺失的替代路径 | NOT_RUN |
| ④ | 其余三插件 | 补 Run／worker 入口或明确只走对话通道的验收口径 | NOT_RUN |
| ⑤ | 全页面逐按钮（TC-UI 50 条，含中英双语） | 多身份／多租户／表单夹具；Web 3082 可起 | NOT_RUN |

### 10.2 DVP 执行前必查项

| 检查项 | 理由 | 状态 |
| --- | --- | --- |
| 扫目录是否进 `_原始` | 项目约束要求 `_原始` 开头目录／文件只登记不读 | NOT_RUN |
| 写簿是否写回原路径 | 原目录只读，副本放 `$TEMP/dsh-acceptance/workspaces/<项目>/` | NOT_RUN |
| 隔离环境是否独立于正式实例 | 全部使用合成数据，不碰正式实例与真实项目数据（01:140） | NOT_RUN |

### 10.3 真实环境放行门

| 工作包 | 事项 | 状态 |
| --- | --- | --- |
| WP-16 | PostgreSQL 影子回放 | NOT_RUN |
| WP-17 | 目标环境切写与回退演练 | NOT_RUN |
| WP-18 | 真实宿主取证与试点签字 | NOT_RUN |
| WP-19 | 真实项目效果与自治复评 | NOT_RUN |

### 10.4 风险

| 风险 | 说明 | 坐标 |
| --- | --- | --- |
| 基线漂移 | 12-12 已复测全量门禁 46/46 exit 0，且原 561 条改动已入库至 `652138f` 并推送 `github/dev`，该项关闭（12-11 读数：最后全量门禁后工作树有 561 条未提交改动，43/43 不能代表当前树；静态核对 2026-12-11） | 2026-12-12 实测 |
| 证据不完整 | results.json／REPORT.md 只存 1 条用例，03／04／05／07 无用例级结果 | ACC-DEF-EVD-02 |
| 文档自相矛盾 | 06 计数、TC-NFR-01 状态（ER:257）、01 结果表、ER:126/159 幂等描述过时，四处不自洽 | ACC-DEF-EVD-01 |
| 未准入工作包 | 21 包中不满足 7 包、无法判定 11 包；四个 wiring 模块只被测试引用 | ER:316、ER:332 |

## 11 证据索引

| 文件或目录 | 用途 |
| --- | --- |
| docs/ACCEPTANCE-TEST-PLAN-20261210/01-验收计划总纲.md | 门禁用例、通过标准、隔离环境口径、两道门、ACC-DEF-R01 |
| docs/ACCEPTANCE-TEST-PLAN-20261210/02-接口API验收.md | K／C／W／R 四面用例、模板 T1-T7、执行顺序 |
| docs/ACCEPTANCE-TEST-PLAN-20261210/03-知识沉淀专项验收.md | 59 条用例、三层授权、两层判据 |
| docs/ACCEPTANCE-TEST-PLAN-20261210/04-真实项目端到端与智能体质量.md | TC-E2E 28 条、TC-AGT 12 条、测试项目包 |
| docs/ACCEPTANCE-TEST-PLAN-20261210/05-WebUI页面验收.md | TC-UI 50 条、控件五项、中英双语用例 |
| docs/ACCEPTANCE-TEST-PLAN-20261210/06-非功能安全与隔离验收.md | TC-NFR 24 条 |
| docs/ACCEPTANCE-TEST-PLAN-20261210/07-在途功能与需求追溯.md | 21 包准入核查 |
| docs/ACCEPTANCE-TEST-PLAN-20261210/EXECUTION-RESULT-20261210.md | 既有执行结果（全文以 ER 引用） |
| evidence/acceptance-20261210/REPORT.md | 02 面汇总报告（仅 1 条用例） |
| evidence/acceptance-20261210/results.json | 用例级结果（仅 1 条用例） |
| evidence/acceptance-20261210/TC-API-C-01、TC-API-C-02、TC-API-C-03、TC-API-C-13 | 02 面用例证据目录 |
| evidence/acceptance-20261210/TC-SED-51、TC-SED-51-self-test | 检索基准证据 |
| evidence/acceptance-20261210/TC-NFR-13 | 跨区屏障证据 |
| evidence/acceptance-20261210/TC-NFR-19、TC-NFR-19-anchor | 备份恢复与审计锚点证据 |
