# DEV-D30 · 验证候选、缺陷分类与预放行清单（S5 · Q 泳道）

**文档性质（先读此段）**：本文件是 **D30 预 RC 报告**——本票在**本机合成环境**实际执行 `verify-all` 全量聚合验证后，对「工程证据 / 缺陷分类 / NOT_RUN·BLOCKED / 预放行门槛」的登记与对照。**它不是验证报告、不是环境验收、不是放行依据。** 工程结果只到 `ENGINEERING_VERIFIED`，不得充当任何目标环境（GOV/ID/ISO/REL/RUN/UX/QC）结论；**本报告不修复任何失败项**（失败只登记并归泳道），**不掩盖任何阻塞**。预放行结论以 S6 交付与 QA/D36 签署为准。

**数据边界声明**：本票只读 `docs/`、源码、`evidence/` 模板与合成夹具结构；**未读真实项目数据**——未读任何真实临床正文、`.runtime` 下真实项目目录、真实知识库 sqlite 内容；报告**只登记证据与计数，不纳入任何真实项目数据**。全量 `verify-all` 仅使用仓库内**合成**夹具。

| 项目 | 值 |
|---|---|
| 文件编号 | DEV-D30（开发文档编号，非受控质量文件编号） |
| 版本 | v0.1 · 2026-11-26 |
| 工单 | D30 · DP12/13/14 · S5 · Q 泳道 · 6 人日 · 依赖 D12 / D24 / D25 · P0 |
| 状态 | `PRE_RC` — 工程聚合验证已实跑；目标环境/真实模型/远端 CI/RTO-RPO/试点 P0 均未达成 |
| 产出 | 本文件 + [`evidence/s5/`](../evidence/s5/README.md)（执行登记表 25 行 + README） |
| 环境 | 本机合成 `local-dev`，Node **v24.9.0**（`.nvmrc`），Windows 11，工作树 `feat/enterprise-platform-20261125`（未提交、未推送、未切分支） |
| 执行主体 | D30 Q 泳道执行会话（本机）；复核为机械复核（`verify-all` 聚合门禁 + 其自检），**非独立人工 QA**（D36 另行见证） |
| 不在本票范围 | 修复失败项、改实现、改 fixtures / `evidence/s3` 其他目录、启动服务/浏览器、读取真实临床正文、真实模型、远端 CI、提交/推送/切分支 |

---

## 1. 全量聚合验证实际执行（本票唯一一次全量）

按任务书，S1–S4 四波并行已全部结束、本轮允许全量执行；验证对象为**执行时点的工作树快照**（分支 `feat/enterprise-platform-20261125`，含此前各票未提交改动）。若后续 S5 票（D26–D29 等）再向同一工作树落盘实现改动，须在 **RC 冻结（D32）前重跑** 本聚合验证。实际执行的入口与结果**均以命令输出为准**，不引用任何会话自报：

| 命令 | 实际输出 | 结果 |
|---|---|---|
| `node --version` | `v24.9.0`（满足 `.nvmrc` 与 `verify-all.cjs` 的 `>=24.9.0` 校验） | 通过 |
| `node scripts/verify-all.cjs` | `23/23 verification commands passed`；无 `FAILED:` 段；`EXIT=0` | **23/23 通过** |
| `node evidence/s3/check-evidence.mjs --self-test` | `[self-test] 21/21 passed`；`EXIT=0` | **21/21 通过**（不变） |
| `node evidence/s3/check-evidence.mjs evidence/s5/evidence-registry.csv` | 25 条、**0 错误**、25 警告（W001：聚合 caseId 不在 D18 目录，属预期）；`EXIT=0` | 结构通过 |

- 全量聚合时间窗：**2026-11-26T06:17:04Z → 06:24:03Z**（约 7 分钟）；自测：**06:27:18Z**。
- `verify-all` 覆盖 **23 个独立检查**：7 个包 + 4 个插件 + 1 个 app + 9 个工具/门禁 + 2 个原型（原型计入命令数，**不计产品验收**）。
- **失败明细：无**（`FAILED:` 段为空）。因此「verify-all 失败项」为 **0**，本报告无失败项需归泳道。

### 1.1 各检查命令实际计数（逐条，均 `fail=0`）

| # | 检查目标 | 命令 | 实际计数 |
|---:|---|---|---|
| 1 | platform-control | `npm run verify` | tests 326 / pass 326 / fail 0 |
| 2 | platform-identity | `npm run verify` | tests 21 / pass 21 / fail 0 |
| 3 | platform-knowledge | `npm run verify` | tests 108 / pass 108 / fail 0 |
| 4 | platform-runtime | `npm run verify` | tests 10 / pass 10 / fail 0 |
| 5 | platform-viz | `npm run verify` | tests 81 / pass 79 / fail 0 / **skipped 2** |
| 6 | platform-workbench | `npm run verify` | tests 183 / pass 183 / fail 0 |
| 7 | platform-workbook | `npm run verify` | typecheck（`tsc --noEmit`）exit 0，无单测 |
| 8 | dm-dvp（插件） | `npm run verify` | tests 115 / pass 115 / fail 0 |
| 9 | dm-listing（插件，含合成 R 执行） | `npm run verify` | tests 87 / pass 87 / fail 0 |
| 10 | dm-participants（插件） | `npm run verify` | tests 14 / pass 14 / fail 0 |
| 11 | dm-viz（插件） | `npm run verify` | tests 35 / pass 35 / fail 0 |
| 12 | enterprise-workbench（app） | `npm run verify` | tests 10 / pass 10 / fail 0 |
| 13 | development standard check | `node scripts/check-development-standard.mjs` | PASS（ratchet 23/23，无新增违规） |
| 14 | development standard checker self-test | `--self-test` | PASS |
| 15 | application registration check | `node scripts/verify-applications.mjs` | 4/4 applications registered |
| 16 | knowledge golden retrieval check | `node scripts/verify-knowledge-golden.mjs` | tests 1 / pass 1 |
| 17 | knowledge agent coverage check | `node scripts/verify-knowledge-coverage.mjs` | coverage 7/7 managed plugins，0 pending |
| 18 | knowledge coverage gate self-test | `node scripts/verify-knowledge-coverage.test.mjs` | tests 5 / pass 5 |
| 19 | knowledge acceptance by real roles | `node scripts/accept-knowledge-roles.mjs` | 命令 exit 0；内部 A01–A16 PASS=11 / FAIL=0 / BLOCKED=2 / NOT_RUN=3 |
| 20 | verification aggregator self-test | `node --test scripts/verify-all.test.cjs` | tests 21 / pass 21 |
| 21 | worker profile assembly check | `node --test scripts/setup-worker-profile.test.mjs` | tests 4 / pass 4 |
| 22 | prototype enterprise-workbench（非产品验收） | `node prototypes/enterprise-workbench/verify.mjs` | tests 27 / pass 27 |
| 23 | prototype workbench-flow（非产品验收） | `node prototypes/workbench-flow/verify.mjs` | 10 项 PASS / 0 fail |

> 逐条一行登记与时间戳见 [`evidence/s5/evidence-registry.csv`](../evidence/s5/evidence-registry.csv)（`EV-S5-0001..0025`）。第 19 项 `accept-knowledge-roles` 内部含 2 BLOCKED / 3 NOT_RUN（非失败，命令仍 exit 0）；其 A15「通过数」由脚本内置（见 §4.3 观察）。

---

## 2. 工程证据汇总（以本票实际执行为准）

> 原则：本节只登记**本票实际跑出**的结果。凡本票未执行的（夹具 verify、彩排、真实模型、远端 CI、RTO/RPO），一律记 **NOT_RUN（本票口径）**，**不引用并行会话自报**。

### 2.1 四包测试计数（核心包，本轮实跑）

| 包 | 测试计数 | 备注 |
|---|---|---|
| `platform-control` | **326 / 326 pass，0 fail** | 控制面整包（含派生身份/授权、派发/租约、封套/字节核验、worker 隔离、故障注入等测试文件） |
| `platform-identity` | **21 / 21 pass，0 fail** | 身份断言/传输 |
| `platform-knowledge` | **108 / 108 pass，0 fail** | 知识绑定/固定快照/回执/撤回/投影 |
| `platform-workbench` | **183 / 183 pass，0 fail** | 工作台关联/宿主代理/交互契约/宿主加固 |
| **四包合计** | **638 pass / 0 fail** | 其余包/插件/app 见 §1.1；全量 23/23 命令 |

> 说明：这些是 `ENGINEERING_VERIFIED`。控制面/工作台整包全绿**涵盖** `evidence/s3` 登记的 ENG-AUTHZ-01 / ENG-RUN-01 / ENG-ART-01 / ENG-ISO-01 / ENG-SESS-* / ENG-HOME-01 / ENG-OWNER-01 等合成子集的测试文件（`verify` 运行 `tests/*.test.ts` 全量）。**这不升级为任何 GOV/ID/ISO 目标环境结论**（D06 §3.3 T5）。

### 2.2 门禁基线（本轮实跑）

- `check-development-standard`：**PASS**，ratchet 基线 **23/23 命中、新增 0**（D12 门禁；含插件互引/包边界/知识沉淀合同）。
- `verify-all` 聚合器自测：**21/21 pass**；聚合入口 **23/23**。
- 应用注册：**4/4**（dvp / listing / participants / viz 的 release/plan 摘要均可解析）。
- 知识代理覆盖：**7/7 managed 插件**，0 pending release blockers。

### 2.3 夹具（本票未执行 → NOT_RUN）

- 冻结夹具存在：`fixtures/s1-pilot/`（D13）、`fixtures/s1-qc/`（D19）、`fixtures/s1-rehearsal/`（D25）。
- **本票未运行** `fixtures/*/verify.mjs`（不在 `verify-all` 内，且本票约束只允许 `verify-all` 内部命令执行）→ 夹具完整性/摘要校验在本票口径为 **NOT_RUN**，其结果为**会话自报，不作为本报告证据**。

### 2.4 演练结果（本票未执行 → NOT_RUN）

- D24 稽查轨迹与临床验证彩排：**四份模板 + 登记表全部未执行**（来源：D24 文档，本身即「模板，未执行」）。
- D25 DVP/Listing **程序彩排**：`verdictStatus=NOT_RUN`（无生成 Run、无模型、无服务、无 R；来源：D25 文档，属会话自报）。本票**未复跑**。
- → 演练在本票口径为 **NOT_RUN**，**不构成任何 QC/放行结论**。

---

## 3. 缺陷清单（按泳道分类）

### 3.1 verify-all 失败项

**0 条**（本轮 23/23 全绿，`FAILED:` 段为空）。

### 3.2 整改中（由并行票处理，本票只登记，归泳道）

| 编号 | 缺陷 | 来源 | 负责票 / 泳道 | 状态 | 影响 |
|---|---|---|---|---|---|
| R-01 | **D20 服务层新参数未接线到 HTTP/cordis 入口**：`http.ts` POST work runs、`cordis.ts` `platform_run_create` 等未传 `scenario` / `riskLevel` / `idempotencyKey`；服务层已支持，入口未接 → 新参数目前只对服务/嵌入调用方生效 | D20 交接笔记「未接线 1」 | **D26（P 泳道）** | **整改中** | RUN-01 场景准入/幂等的端到端入口可用性 |
| R-02 | **D23 工具面 legacy 激活路径未收口**：`service.validate()` / `validateWithReceipt()` 及 cordis 工具 `platform_knowledge_validate` 不按 Principal 分权，普通 Agent 经工具通道自激活的门未关（V 族服务接口上已收口）。另 `supersededReceipts` 留档表未落地 | D23 交接笔记「残留 R1」「取舍 2」 | **D29（K 泳道）** | **整改中** | GOV-08 端到端「普通 Agent 不可自激活」的完整性 |

### 3.3 已知实现缺口（未修复，归泳道；非本票范围，仅登记）

> 均来自各票交接/文档的**已知缺口**，非 `verify-all` 失败项；本票不改实现，按要求登记归泳道。

| 编号 | 缺口 | 来源 | 泳道 / 后续票 | 对 P0 的影响 |
|---|---|---|---|---|
| G-01 | **`ENG-ISO-02` 运行面接线未完成**：`verifyReleaseEnvelope` 尚未被 `worker/child-worker/doctor` 调用；`deployment.json` 无声明封套路径字段 | D08 笔记 BLOCKED 第 2 项；`evidence/s3` EV-S3-0004 | P 泳道（`D14` 派发前补 `config/worker/doctor`） | ISO-01 / REL-01 / RUN-01 派发前字节重验 |
| G-02 | **D08 生成器运行集成未完成**：`workbench-deployment.cjs` 需重建 `packages/platform-control/lib` 才能取 `buildReleaseEnvelope`；因「实时服务耦合工作树」约定未就地重建 | D08 笔记 BLOCKED 第 1 项 | P 泳道 | REL-01 两安装路径等效重算 |
| G-03 | **审计字段缺口 G1–G7**：`org`/`domain_id`/`epoch`/`session`/`idempotency_key`/旧新值理由/知识修订 无标准化列（G3 完全无落点） | D24 字段映射（`evidence/s4/field-mapping.md`） | P 泳道（须另立实现工单） | QC-01/03、稽查倒查的可查询性 |
| G-04 | **D25 QC 程序三阻断 P-09/P-10/P-11**：无「冻结 R 程序 + 已封存工件」执行对象；`business-keys.json` 声明 `CmpRowSeq` 但批次 CSV 无该列；批次归属配对键未定义 | D25 交接「三条阻断项」 | B 泳道（D19 修订） | QC-02 Listing 独立 QC 可完成性 |
| G-05 | **D25 观察 O-01/O-02/O-03**：SYSBP 命中差异缺规则目录；`rule-expectations` 与 `blind-answers` 双载体；D06 TH-09 引用未定义的 `CQF-DVP-10` | D25 交接「观察」 | D13 / D06 修订 | QC-01 判据可复现性 |
| G-06 | **A15 验收脚本写死通过数**：`accept-knowledge-roles.mjs` 的 A15 内置「verify-all N/N 通过」由脚本硬编码（本轮另据实跑为 23/23） | 本票观察 + 既往审计 | Q 泳道（观察） | 门禁可信度（不得据此自证） |

---

## 4. 全部 NOT_RUN / BLOCKED 汇总

### 4.1 目标环境安全用例（GOV/ID/ISO）— 全部 BLOCKED（外部门闩未解锁）

来源：[`evidence/s3/evidence-registry.sample.csv`](../evidence/s3/evidence-registry.sample.csv)（`EV-S3-0017..0029`，13 条目标用例）+ `EV-S3-0004`（ENG-ISO-02 工程 BLOCKED，因接线缺口）。

| 门闩 | 含义 | 覆盖用例 |
|---|---|---|
| `G-01` | 目标环境与版本基线 / 原生宿主 | GOV-05、GOV-06、GOV-09 |
| `G-02` | IdP 测试租户、两名测试身份/两项目 | GOV-01、GOV-02、GOV-03、ID-01、ID-02 |
| `G-03` | 目标 Worker 隔离资源 | GOV-04、ISO-01 |
| `G-04` | 模型出口与知识服务部署 | GOV-07、GOV-08 |
| `G-05` | 撤权时限与 RTO/RPO 冻结 | GOV-03、GOV-10、ID-02 |
| `G-06` | 远端 CI 双 OS | （CI 类，见 §4.3） |
| `G-07` | 受控 SOP/WI 与数据许可 | 试点数据前置 |
| `G-08` | 独立 QC 与 QA 见证 | QC 类 |

**BLOCKED 合计：目标用例 13 + 工程 ENG-ISO-02 1 = 14 条**（均见 `evidence/s3`，本票未执行）。

### 4.2 基础设施类 NOT_RUN（本票未执行）

| 项 | 状态 | 原因 |
|---|---|---|
| 目标环境（受控试点环境本身） | NOT_RUN | 未提供（S2-D5 / S3-D5 外部条件） |
| 真实模型 / 真实资料 | NOT_RUN | 本票只跑合成夹具；未接真实模型、未读真实正文 |
| 远端 CI 双 OS 实际运行 | NOT_RUN | `verify.yml` 仅本机解析；远端运行证据归 D12（`NOT_RUN`） |
| RTO / RPO 冻结与恢复演练 | NOT_RUN | D27 未冻结 RTO/RPO；恢复演练未做 |
| 夹具 verify / 彩排执行 | NOT_RUN（本票口径） | §2.3 / §2.4；本票未复跑（不采信会话自报） |

### 4.3 试点 P0 用例状态（ENTERPRISE-AGENT-PILOT-ACCEPTANCE）

全部 **NOT_RUN（目标环境）**：`ID-01`、`ID-02`、`ISO-01`、`REL-01`、`RUN-01`、`RUN-02`、`UX-01`、`QC-01`、`QC-02`、`QC-03` —— **共 10 条**。本票只有其**合成工程子集**（见 §5），**0 条具备目标环境证据**。

---

## 5. 预放行门槛对照表（P0：合成证据 vs 完全没有）

> 判定规则（引自[试点验收清单](../docs/ENTERPRISE-AGENT-PILOT-ACCEPTANCE.md)）：适用 P0 有 `FAIL`/`BLOCKED`/`NOT_RUN` 或缺证据 → **不放行**对应范围；不能用 P1 通过、本机演示、模型自报或单测冲抵。下表「合成工程证据」列仅表示**本轮 `verify-all` 是否覆盖了对应工程测试子集（ENGINEERING_VERIFIED）**，**不构成 P0 结论**。

| P0 | 场景 | 本轮可用的合成工程证据（ENGINEERING） | 目标环境证据 | P0 结论 |
|---|---|---|---|---|
| ID-01 | 两员工访问矩阵 | 有子集：控制面 326/326 含 `identity-authz/http/projects/work-inputs-http/query-search` 类用例（ENG-AUTHZ-01）+ 身份 21/21 | **无** | 未达成（NOT_RUN） |
| ID-02 | 运行中撤权时限与进程结局 | 有子集：控制面含 `governance/lease/dispatch-idempotency`（ENG-RUN-01）+ D21 故障注入（`fault-injection-*`，8 例，在内）；TH-11 未签 → 不主张时限 | **无** | 未达成（NOT_RUN，且阈值未签折算） |
| ISO-01 | 目标执行域隔离 | 有子集：`worker-isolation/child-worker`（ENG-ISO-01）+ `setup-worker-profile` 4/4；`ENG-ISO-02` 接线 **BLOCKED** | **无** | 未达成（NOT_RUN；工程子集不完整） |
| REL-01 | 独立候选部署加载/拒绝/回退 | 有子集：`release-envelope/artifact-verify`（ENG-ART-01，含于 326/326）+ 应用注册 4/4；生成器集成 `/ 运行面接线` 缺口（G-01/G-02） | **无** | 未达成（NOT_RUN） |
| RUN-01 | 冻结发布/计划的 Run 隔离 | 有子集：`dispatch-idempotency/lease/frozen-input` + D20 结算/准入/恢复用例（含于 326/326）；D20 入口接线 **整改中**（R-01） | **无** | 未达成（NOT_RUN） |
| RUN-02 | 中断/重启恢复与 RTO/RPO | 有子集：D21 `fault-injection-control-restart/exit-evidence`（合成重开/UNKNOWN 保持）；**实际恢复演练 + RTO/RPO 均无** | **无** | 未达成（NOT_RUN） |
| UX-01 | 原生工作台一次工作/刷新/下载 | 有子集：工作台 183/183（`host-proxy/ux-contract/embedded-views/session-run-association`）+ D22 `host-hardening`（14 例，在内） | **无（真实宿主回归 NOT_RUN）** | 未达成（NOT_RUN） |
| **QC-01** | DVP 独立 QC | **完全无**执行级证据：仅 D24 模板（未执行）；D25 程序彩排 `verdictStatus=NOT_RUN`（无 Run/模型/R） | **无** | **未达成（无任何执行证据）** |
| **QC-02** | Listing 独立 QC（独立 R 复跑） | **完全无**执行级证据：仅 D24 模板；D25 程序彩排 NOT_RUN；D25 阻断 P-09/P-10/P-11（G-04） | **无** | **未达成（无任何执行证据）** |
| **QC-03** | 旧结论不继承/审计倒查 | **完全无**执行级证据：仅 D24 模板（未执行）；依赖已完成 QC-02 的旧批次，尚不存在 | **无** | **未达成（无任何执行证据）** |

**汇总**：
- 具备**合成工程子集**（但无 P0 结论）的 P0：**ID-01、ID-02、ISO-01、REL-01、RUN-01、RUN-02、UX-01 —— 7 条**（且多为子集/部分，ISO-01、REL-01、RUN-01 还叠加实现缺口）。
- **完全没有执行级证据**的 P0：**QC-01、QC-02、QC-03 —— 3 条**（仅模板/程序彩排）。
- **具备目标环境（ENVIRONMENT_VERIFIED 及以上）证据的 P0：0 条。**

---

## 6. 预 RC 结论

- **工程聚合侧**：本轮 `verify-all` **23/23 通过**、`check-evidence --self-test` **21/21**，规范门禁 PASS（ratchet 23/23，新增 0）。控制面/身份/知识/工作台四包 **638/638 pass**。→ 工程候选在**本机合成**范围内干净。
- **发布候选侧（门槛对照）**：目标环境用例 13 BLOCKED、试点 P0 **10 条全部 NOT_RUN**、远端 CI 双 OS、RTO/RPO、真实模型均 **NOT_RUN**；**0 条 P0 具备目标环境证据**。
- **判定**：**工程侧预 RC 通过；发布候选不可开放真实数据/真实员工入口**。按验收判定规则，P0 存在 `BLOCKED`/`NOT_RUN`/缺证据 → **不放行任何真实试点范围**。是否进入「仅限指定试点」须待 S6（D32–D37）与 QA/D36 在**锁定 RC** 上取得环境证据后另行判定——本报告不复用任何合成/彩排结果为最终验收。
- **进入下一段的动作**：整改中项（R-01→D26、R-02→D29）与已知实现缺口（G-01～G-06）由对应泳道处理后再验；目标环境门闩（G-01..G-08）解锁后按 `evidence/s3` 负测模板执行 13 条目标用例。

---

## 7. 本票执行清单与改动范围

### 7.1 实际执行的命令（对应 `evidence/s5` 登记）

| 命令 | 结果 | 时间（UTC） |
|---|---|---|
| `node --version` | `v24.9.0` | — |
| `node scripts/verify-all.cjs` | 23/23，exit 0 | 06:17:04 → 06:24:03 |
| `node evidence/s3/check-evidence.mjs --self-test` | 21/21，exit 0 | 06:27:18 |
| `node evidence/s3/check-evidence.mjs evidence/s5/evidence-registry.csv` | 25 行、0 错误（25 W001 预期）、exit 0 | 06:27+ |

`evidence/s5/evidence-registry.csv`：**25 行**（23 个 `verify-all` 检查命令 + 聚合 1 + 自测 1），全部 `PASS` / `ENGINEERING_VERIFIED` / `环境=本机合成`。

### 7.2 改动文件（仅新增，未提交/未推送/未切分支）

- 新增 `docs/DEV-D30-PRE-RC.md`（本文件）
- 新增 `evidence/s5/README.md`
- 新增 `evidence/s5/evidence-registry.csv`

未改实现文件；未改 `fixtures/` 或 `evidence/s3`/`evidence/s4`；未启动服务/浏览器；未读真实临床正文。

### 7.3 限制

1. 本报告所有结论上限为 `ENGINEERING_VERIFIED`（本机合成），**不含**任何 `ENVIRONMENT_VERIFIED`/`BUSINESS_QC_VERIFIED`/`PILOT_APPROVED`。
2. `reviewer` 为机械复核（聚合门禁 + 自检），非独立人工 QA；独立见证归 D36。
3. 阈值 `TH-01..TH-15`、RTO/RPO 均未签署/未冻结；相关判定保持 NOT_RUN。
4. 未执行夹具 verify / 彩排；其结果为会话自报，未采信。
5. **未读真实项目数据**（明确声明）：本票全程未读真实临床正文、`.runtime` 下真实项目目录、真实知识库 sqlite 内容；仅读 `docs/`、源码、`evidence/` 模板与合成夹具结构，及共享 notes 中的各票交接说明（非真实项目数据）。全量验证只使用仓库内合成夹具，报告不含任何真实项目数据。

---

*DEV-D30 预 RC 报告 · v0.1 · 2026-11-26 · 工程聚合验证实跑 23/23 + 自测 21/21；目标环境/真实模型/远端 CI/RTO-RPO/试点 P0 全部 NOT_RUN·BLOCKED，0 条 P0 具备目标环境证据。不构成放行依据。*
