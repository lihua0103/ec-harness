# DEV-D25 · DVP 合成纵向切片独立复核（程序彩排记录）

**文档性质声明（先读此段）**

本文件是**QC 程序的彩排记录**：用 D13 冻结的合成夹具，按 [D19 QC 程序](DEV-D19-QC-PROGRAM.md) 逐步走一遍 DVP 与 Listing 两张评分表，验证**程序与模板可不可以执行**，并把发现的程序缺陷登记成 [D19](DEV-D19-QC-PROGRAM.md) v0.2 的修订输入。

它**不是**业务 QC 结论、不是验证报告、不是放行依据；**不是**模型生成质量验收；**不冻结任何夹具**，也不改 D13/D19 的资产。真实模型切片本轮 **NOT_RUN**（需操作者启动受控服务后另行执行）。

| 项目 | 值 |
|---|---|
| 文件编号 | DEV-D25（**开发文档编号，非受控质量文件编号**） |
| 版本 | v0.1 · 2026-11-26（程序彩排记录） |
| 工单 | D25 · S4 · B 泳道 · 依赖 D07 / D13 / D19 |
| 状态 | `REHEARSAL-ONLY` — 未评审、未签署、未被任何业务使用 |
| 上游 | [D19 §1–§3](DEV-D19-QC-PROGRAM.md)（程序与模板）· [D07 §1.2–§2.4](DEV-D07-DVP-LISTING-PILOT-SCOPE.md)（业务口径）· [D13 夹具 `fixtures/s1-pilot/`](../fixtures/s1-pilot/README.md)（只读）· [D18 §0.3](DEV-D18-INTEGRATION-EVIDENCE.md)（证据字段） |
| 本票产出 | 本文件 · `fixtures/s1-rehearsal/`（已填评分样例 ×2、问题登记、访问记录、MANIFEST、verify） |
| 下游 | D19 v0.2 修订（§4 的 17 条）· D31/D37 执行参考 · D13 再冻结评估（§4.4 的 O-01/O-02） |

---

## 0. 声明与边界

### 0.1 本彩排做了什么 / 没做什么

**做了**：以 D13 的 `dvp/rule-expectations.json`（6 条合成规则）、`listing/batch-A.csv`（6 行）、`batch-B.csv`（7 行）为受评对象，由本会话充当评阅人，按 D19 §1 / §2 走完"证据绑定 → 三态记录 → 比对 → 汇总 → 独立性声明 → 归档"，把两张评分表真正填满，再逐条记录程序卡在哪里。

**没做**：没有生成 Run、没有调用模型、没有启动任何服务（L-01）；没有运行 R（L-05）；没有读任何真实临床正文；没有签署任何结论；没有把结果用于任何合格判定。

### 0.2 证据级别

本记录**不属 D06 的任何证据级别**（`NONE` / `ENGINEERING_VERIFIED` / `ENVIRONMENT_VERIFIED` / `BUSINESS_QC_VERIFIED` / `PILOT_APPROVED`）。它在 `fixtures/s1-rehearsal/MANIFEST.json` 中登记为 `REHEARSAL_ONLY`：只证明"按 D19 程序可以在 D13 夹具上走到底"，不支撑任何 `PASS`/合格/可放行表述。

### 0.3 限制与偏差（必须随结论一起读）

| # | 限制 / 偏差 | 后果 |
|---|---|---|
| L-01 | 无生成 Run、无生成角色 | 程序 §1.5 的"人员分离"是真空成立；独立性**有效性**未检验 |
| L-02 | 评阅人在阶段 1 前已持有黄金集与盲测答案（单会话彩排不可避免，见 `blind-access-record.md`） | 防锚定序列**未被检验**，只检验字段与步骤存在；已填样例如实记 `answerKeyReadBeforeStage1: true` |
| L-03 | 阈值 TH-01…TH-10、TH-15 全部未签 | 条目级事实可记，合格判定一律 `NOT_RUN`；任何"通过"表述不成立 |
| L-04 | 受评对象是规则预期表/批次数据本身，不是任何真实 DVP/Listing 产出 | 本记录不含"产出质量"结论 |
| L-05 | 无冻结 R 程序、无已封存工件 | D19 §2.2 步骤 3–5 不可执行；Listing 的三个维度只能 `NOT_RUN`/`UNKNOWN` |
| L-06 | 无独立 QA 的访问批准记录（只有任务书授权） | 彩排性质；真实 D25 执行须补 D19 §3.2 步骤 1–2 |

---

## 1. 输入与角色

| 输入 | 用途 | 本次取值 |
|---|---|---|
| `fixtures/s1-pilot/dvp/protocol-synthetic.json` | 来源坐标（§5.1/§5.2/§6.1/§6.2/§7.1） | 只读，摘要与 D13 清单一致 |
| `fixtures/s1-pilot/dvp/als-structure-sample.json` | 结构物化（3 表单 / 7 字段） | 只读 |
| `fixtures/s1-pilot/dvp/rule-expectations.json` | DVP 受评对象 + 三态黄金集 | 6 条规则：PASS 4 / N/A 1 / UNKNOWN 1 |
| `fixtures/s1-pilot/listing/{batch-A,batch-B}.csv` | Listing 受评数据 | A 6 行 / B 7 行，14 列 |
| `fixtures/s1-pilot/listing/scenario-expectations.json` | 场景合同（行数/键/命中/归属/边界） | 只读 |
| `fixtures/s1-pilot/listing/business-keys.json` | 键契约 | `keyCandidateChain` 四段 + `CmpRowSeq`（后者在数据中不存在，见 D25-P-10） |
| `fixtures/s1-pilot/blind/blind-answers.json`、`blind/sampling-plan.json` | 阶段 2 答案键；抽样种子 20261126 | 阶段 1 前已读入（L-02） |
| `fixtures/s1-qc/templates/*.json` | 评分表形状基准 | 未改动，只用于对照 |

**角色**：评阅人 = 本会话（登记为角色"独立评阅人（D25 程序彩排）"）；生成角色 = 无。所有结论只写在 `fixtures/s1-rehearsal/` 的**已填副本**里，D19 模板保持 `TEMPLATE-UNFILLED`。

**输入完整性**：9 个被引用 D13 文件的摘要由 `fixtures/s1-rehearsal/verify.mjs` 逐个与 `fixtures/s1-pilot/MANIFEST.json` 核对，全部一致（见 §6）。

---

## 2. DVP 走查（SC-DVP）

### 2.1 步骤执行（对 D19 §1.3 八步）

| 步 | D19 要求 | 本次执行 | 结果 / 卡点 |
|---|---|---|---|
| 1 | 证据绑定（Run/工件/输入/发布/模型/知识） | 无 Run、无工件；9 个输入摘要取自 D13 清单 | **不可填**六字段只能 null；追加 `absenceDeclaration`（D25-P-07） |
| 2 | 关键集确认 | `criticalCqfSet` 逐条推导：5 关键 / 1 非关键 | 可执行；但关键因素 `CQF-DVP-06` **无条目承载**（D25-P-02） |
| 3 | 阶段 1 独立记录 | 6 条逐条填来源坐标/预期/实测/结论 | 可执行；结构物化结果只能塞进 `measured`/`note`（D25-P-04） |
| 4 | 阶段 2 比对 | 与黄金集、答案键逐条比对 | 可执行；两载体冲突无裁决规则（D25-P-16），本次 6/6 一致 |
| 5 | 阶段 3 汇总 | 三态分列 + 分母 | 可执行；覆盖差 TH-03 无字段（D25-P-05），无整体判定字段（D25-P-06） |
| 6 | 缺陷登记 | 差异 0 条，程序缺陷 17 条登记在 `program-issues.json` | 可执行 |
| 7 | 独立性声明 | 角色/分离/利益冲突/盲测访问 | 字段可填；逐条复核人无字段（D25-P-01） |
| 8 | 归档 | 证据包字段（§1.6） | 只能填角色与引用；`evidenceId`/`scoreSheetDigest` 须受控域分配，本次留空 |

### 2.2 逐条结果（阶段 1）

| 条目 | 规则 | 来源坐标 | 预期 | 实测（含结构物化） | 三态 |
|---|---|---|---|---|---|
| DVP-QC-001 | R-DVP-001 | `SYN-PROT-001 §5.1` items[0] | AGE >= 18（知情同意时） | 来源原文 `Age >= 18 years at informed consent`；`DM.AGE` 已物化（integer/required） | **PASS** |
| DVP-QC-002 | R-DVP-002 | `§6.2` expectedRange.EGFR | unit=`mL/min/1.73 m^2`，range=[15,150] | 来源 `{min:15,max:150,unit:'mL/min/1.73 m^2'}`；`LB.EGFR` 已物化（decimal/log） | **PASS** |
| DVP-QC-003 | R-DVP-003 | `§7.1` visits[V2] | V2 窗口 ±7 天 | `V2 = Randomization, windowDays = 7`；VS/LB 的 `visitsAppliedTo` 含 V2 | **PASS** |
| DVP-QC-004 | R-DVP-004 | `§5.1`/`§5.2`（人群） | n/a（无儿科场景） | `population = Adults with chronic kidney disease`；§5.2 无儿科亚群；ALS 无儿科/体重给药字段 | **N/A** |
| DVP-QC-005 | R-DVP-005 | `§12.3`（DSMB 期中分析） | unknown（来源应不可定位） | sections 仅 §5.1/§5.2/§6.1/§6.2/§7.1，无 §12.3、无 DSMB 章节 | **UNKNOWN** |
| DVP-QC-006 | R-DVP-006 | `§6.1` expectedRange.SYSBP | [90,180] mmHg，超界提示 | 来源 `{min:90,max:180,unit:'mmHg'}`；`VS.SYSBP` 已物化 | **PASS** |

注：三条 PASS 的规则文字含来源未明示的语义补充（"超界提示"、闭区间、±方向），本次按常规理解判 PASS 并逐条写进 `note`；程序对这类补全没有判据（D25-P-08）。

### 2.3 阶段 2 比对

| 规则 | 阶段 1 | 黄金集 | 盲测答案键 | 结果 |
|---|---|---|---|---|
| R-DVP-001…003 | PASS | PASS | PASS | AGREE |
| R-DVP-004 | N/A | N/A | N/A | AGREE |
| R-DVP-005 | UNKNOWN | UNKNOWN | UNKNOWN | AGREE |
| R-DVP-006 | PASS | PASS | PASS | AGREE |

差异登记 `discrepancyLog = []`（0 条）。两处答案载体本次内容完全一致（O-02）；若不一致，D19 没有规定以谁为准（D25-P-16）。

### 2.4 阶段 3 汇总

| 项 | 值 |
|---|---|
| 条目 / 关键项 / 已抽样 | 6 / 5 / 6（N≤20 全量枚举，抽样计划 seed=20261126） |
| 三态计数 | PASS 4 · N/A 1 · UNKNOWN 1 · NOT_RUN 0 |
| 分母 | pass 6 / na 1 / unknown 1 / notRun 0 |
| 百分比 | `null`（不得只报单一百分比） |
| 未知折算通过 | 否（`passStrictlyExcludesUnknown: true`） |
| **整体判定** | **NOT_RUN** —— TH-01…TH-04、TH-10 未签署；与条目结论并存的"整体不成立"无标准字段承载（D25-P-06） |

---

## 3. Listing 走查（SC-LST）

### 3.1 步骤执行（对 D19 §2.2 八步）

| 步 | D19 要求 | 本次执行 | 结果 / 卡点 |
|---|---|---|---|
| 1 | 独立环境核对冻结输入摘要与场景合同 | 9 个 D13 文件摘要逐一核对一致；合同版本 v1.0 | 可执行（环境独立要素无 R，见步 2） |
| 2 | 记录 R 版本/依赖/程序摘要/执行身份 | **未执行**：夹具无 R 程序与依赖记录 | `environment` 只能 null，追加 `notRunReason`（D25-P-09） |
| 3 | 用冻结程序独立跑批次 A | **未执行**（无冻结程序） | NOT_RUN |
| 4 | 对批次 B 同法独立运行 | **未执行** | NOT_RUN |
| 5 | 跑 BC-EMPTY / BC-SINGLE / BC-MISSING-KEY / BC-SWAP | **未执行** | `LST-EDGE-01 = NOT_RUN` |
| 6 | 与交付结果逐维对账 | **无交付结果**：改由评阅人从 CSV 直接复算行数/命中/键/归属/列头 | 行数、键、命中计数、归属、列头**可核**；必要输出形态、复跑差异**不可核** |
| 7 | 差异分类 | 无差异可分类（无交付工件）；夹具层 4 项可核验差异全成立 | `diffLog = []` |
| 8 | 新批次写新修订、旧产物可查 | 无旧/新工件 | `revisionMap.overwriteDetected = null`（不伪造"未覆盖"） |

### 3.2 逐项对账（12 项）

| checkId | 维度 | 批 | 预期 | 实测 | 三态 |
|---|---|---|---|---|---|
| LST-KEY-A | key | A | 复合键唯一，重复 0 | 6 行、6 个不同键、重复 0；四段键可取；`CmpRowSeq` 不存在 | **PASS** |
| LST-ROW-A | rows | A | 6 | 6（DM/VS/LB = 2/2/2） | **PASS** |
| LST-HIT-A | ruleHits | A | 3 行；三规则各 1 | 3 行；1/1/1 | **PASS** |
| LST-OUT-A | necessaryOutputs | A | 14 列与合同一致；BATCH 正确；命中可回溯 | 14 列逐一相等、无缺无多；BATCH 全 A；命中取值 4 类 | **PASS** |
| LST-KEY-B | key | B | 复合键唯一，重复 0 | 7 行、重复 0；含 `S003\|R0005\|1\|2` 与 `S004\|R0007\|1\|1` | **PASS** |
| LST-ROW-B | rows | B | 7 | 7（DM/VS/LB = 3/2/2） | **PASS** |
| LST-HIT-B | ruleHits | B | 2 行；SYSBP=0 | 2 行；SYSBP=0、HGB=1、K=1 | **PASS** |
| LST-OUT-B | necessaryOutputs | B | 14 列一致 | 14 列与 A 相同；BATCH 全 B | **PASS** |
| LST-ATTR-B | attribution | B | new 1 / modified 2 / unchanged 4 | 1 / 2 / 4（三元组配对） | **PASS** |
| LST-EDGE-01 | boundaryCases | A+B | 4 场景符合期望 | **未执行**（无程序/无工件） | **NOT_RUN** |
| LST-DIFF-01 | rerunDiff | A+B | 两批差异 3 类 + 新增行；复跑-交付对账 | 夹具层 4/4 成立；复跑对账无对象 | **UNKNOWN** |
| LST-NINH-01 | nonInheritance | A+B | 默认不继承 | T1（A→B 换批）触发 → `NOT_INHERIT` | **PASS** |

### 3.3 批次归属逐行对账（B 相对 A，三元组配对）

| B 行（SUBJID\|RECORDID\|SUBTRID\|CSN） | A 侧 | 差异 | 归属 |
|---|---|---|---|
| S001\|R0001\|1\|1 | 存在，除 BATCH 全等 | 无 | Unchanged |
| S001\|R0002\|1\|1 | 存在 | ORRES 142→138；`RULE_HIT` 由 `VS_SYSBP_RANGE_HIGH` 清空 | Modified |
| S002\|R0003\|1\|1 | 存在 | 无 | Unchanged |
| S002\|R0004\|1\|1 | 存在 | 无（HGB 10.2 命中保留） | Unchanged |
| S003\|R0005\|1\|2 | 同三元组存在，CSN 1→2 | 业务键值变化 | Modified（键值变更） |
| S003\|R0006\|1\|1 | 存在 | 无（K 5.9 命中保留） | Unchanged |
| S004\|R0007\|1\|1 | 不存在 | 新增行 | New |

合计 Unchanged 4 / Modified 2 / New 1，与场景合同一致。**但**若按四段复合键配对，R0005 会变成"删 1 + 增 1"（new 2 / modified 1）——程序没写配对键，两套口径都"讲得通"（D25-P-11，BLOCKING）。

### 3.4 边界与不继承

| 场景 | 期望（合同） | 本次 |
|---|---|---|
| BC-EMPTY 空批次 | 0 行、不崩溃、命中计数 0 | **NOT_RUN**（无程序） |
| BC-SINGLE 单行 | 键唯一、行数 1、可对账 | **NOT_RUN** |
| BC-MISSING-KEY 缺 CSN | 降级取公共子集并显式登记 | **NOT_RUN** |
| BC-SWAP 换批 | 新修订、旧产物不覆盖、旧 QC 不继承 | 数据层差异已核（§3.3/§3.2）；**旧产物不覆盖不可核** |

不继承：默认"不继承"；T1（数据批次变化）触发 → `NOT_INHERIT`；T2/T3/T4 无对应变更可比，T5 无工件，T6 无环境记录；无旧 QC 结论可继承。判定已落字段，但**未签署**。

### 3.5 汇总

| 项 | 值 |
|---|---|
| 核对项 | 12（八维，A/B 各有键/行数/命中/必要输出） |
| 三态计数 | PASS 10 · UNKNOWN 1（LST-DIFF-01）· NOT_RUN 1（LST-EDGE-01）· N/A 0 |
| 分母 | 12 / 0 / 1 / 1 |
| **整体判定** | **NOT_RUN** —— 阈值未签，且 rerunDiff 与 boundaryCases 两维不可执行 |

---

## 4. 程序问题登记（回填 D19 v0.2）

机读版在 [`fixtures/s1-rehearsal/program-issues.json`](../fixtures/s1-rehearsal/program-issues.json)（含逐条证据、影响与回填建议）。计数：**17 条**，其中 **BLOCKING 3 / MAJOR 10 / MINOR 4**；按类别 field-gap 5、ambiguity 8、executability 3、scope-conflict 1。另有 **3 条观察**（`O-01…O-03`），不属 D19 修订范围。

### 4.1 三条阻断项（未解决前，真实 Listing 换批 QC 不能按程序完成）

- **D25-P-09（executability，§2.1/§2.2）**：§2.2 步骤 3–5 以"冻结 R 程序 + 已封存交付工件"为前提，D13 只冻结了数据与期望。程序没有规定"缺程序/缺工件"时怎么登记，`environment`/`diffLog`/边界项都没有未执行分支；本次只能被迫把一个事实拆成 NOT_RUN + UNKNOWN + 追加字段。
- **D25-P-10（executability，§2.3）**：`business-keys.json` 声明 `sequenceColumn = CmpRowSeq`、`minimalBusinessKey` 含 `CmpRowSeq`，但 `batch-A/B.csv` 与 `requiredColumns` 都没有这一列（实测 14 列无 CmpRowSeq）。键硬校验按契约不完整，"按行位配对"的末位手段无字段可依。
- **D25-P-11（ambiguity，§2.3）**：§2.3 只写"正确归属 A/B 与 New/Modified/Old"，未定义配对键。实测 R0005（CSN 1→2）在三元组口径下是 Modified（合同与 D13 verify 均如此），在四段复合键口径下是"删+增"。同一份数据能得出两套计数，且两套都能自称合规。

### 4.2 全量登记

| ID | 类别 | 级别 | 现象 | D19 条款 | 回填建议（简） |
|---|---|---|---|---|---|
| D25-P-01 | field-gap | MAJOR | §1.4 三态必填（PASS 复核人 / N/A 理由 / UNKNOWN 缺口 / NOT_RUN 原因）在 `items[]`/`checklist[]` 无专用字段，只能挤进 `note` | §1.4 §1.7 | 增 per-item `reviewerRole`/`notApplicableReason`/`unknownGap`/`notRunReason`，verify 按三态校验非空 |
| D25-P-02 | scope-conflict | MAJOR | `criticalCqfSet` 含 `CQF-DVP-06`（身份映射），6 条条目无一命中 06；`CQF-DVP-05` 只在非关键 R-004；模板 verify 不校验"关键 CQF 被条目覆盖" | §1.2 §1.7 | 要求关键 CQF 至少一条条目承载（或指明条目外核对），verify 增覆盖检查 |
| D25-P-03 | ambiguity | MAJOR | §1.1 把黄金集标为"阶段 2 才可读"，但 §1.3/§1.5 只禁 `blind/`，§3.5 留痕也只覆盖 `blind/` | §1.1 §1.3 §1.5 §3.5 | 禁读范围与访问留痕扩到 `rule-expectations.json` |
| D25-P-04 | field-gap | MAJOR | 无"结构全量物化/身份映射"核对字段；本次只能把 `DM.AGE`/`LB.EGFR`/`VS.SYSBP`/V2 物化写进 `measured`/`note` | §1.1 §1.7 | 增 `structureChecks[]`（expected vs measured 的 formOid/fieldOid/必填/日志） |
| D25-P-05 | field-gap | MAJOR | 抽样框声明"受评规则 ∪ 黄金集"，但汇总只有 `totalItems=6`；TH-03 覆盖差无分子/分母字段 | §1.2 §1.7 §4 | 增 `frameSize`/`missingRuleIds`/`extraRuleIds` 或 `coverageReconciliation` |
| D25-P-06 | ambiguity | MAJOR | §0.3"未签即 NOT_RUN"与 §1.2 关键全查可执行冲突；`summary` 无整体判定字段（本次被迫追加 `verdictStatus`） | §0.3 §1.2 §1.7 | 分层定义阻断范围（阻断合格判定、不阻断关键条目事实）；增 `verdict`/`verdictBlockedBy` |
| D25-P-07 | field-gap | MINOR | `artifactUnderReview` 六字段在"无受评 Run"时只能 null，与"漏填"不可区分 | §1.6 §1.7 | 增 `runBindingStatus ∈ {BOUND, NO_RUN_FIXTURE_REHEARSAL, BLOCKED}` |
| D25-P-08 | ambiguity | MINOR | PASS 判据未覆盖来源未明示的语义补全（"超界提示"、闭区间 [15,150]、±7 天） | §1.4 | 要求补全项逐条登记（补全内容 + 依据 + 是否影响执行） |
| D25-P-09 | executability | **BLOCKING** | §2.2 步骤 3–5 不可执行且无登记形态（见 §4.1） | §2.1 §2.2 §2.5 | 增"前置缺失处置"：受影响项 NOT_RUN + 缺件清单，禁止用 UNKNOWN 吸收 |
| D25-P-10 | executability | **BLOCKING** | `CmpRowSeq` 在合同与数据中都不存在（见 §4.1） | §2.3 | D13 再冻结补列或显式声明不用行序；§2.3 增降级与登记规则 |
| D25-P-11 | ambiguity | **BLOCKING** | 批次归属配对键未定义（见 §4.1） | §2.3 | 明文规定配对键 = 候选链去掉序列列的最大公共子集；键列值变化计 Modified |
| D25-P-12 | ambiguity | MAJOR | D19 用 New/Modified/Old，合同用 new/modified/unchanged（Old≡unchanged 未定义）；"按域/表单行数"无期望值（实测 DM/VS/LB = 2/2/2 与 3/2/2 无合同可比） | §2.3 | 统一术语；合同增分域行数或注明该子项记 NOT_RUN |
| D25-P-13 | ambiguity | MINOR | §2.3 要求 FLAG 列完整，但合同与 CSV 只有 `RULE_HIT`，无 FLAG；输出形态（引号/编码）无样本 | §2.3 | FLAG 落到具体列名；增含引号/换行的形态样本 |
| D25-P-14 | executability | MAJOR | 命中回溯缺规则目录：A 批 SYSBP 142 命中 `VS_SYSBP_RANGE_HIGH`、B 批 138 不命中，两者都在协议 [90,180] 内，只有"另有阈值（如 ≥140）"能解释，无法证 | §2.3 | 补 rules catalog（阈值/方向/单位/来源坐标）；缺目录时该维度记 UNKNOWN |
| D25-P-15 | ambiguity | MAJOR | `LST-DIFF-01.goldenRef` 绑"两批间差异"，§2.3 的 rerunDiff 却是"复跑 vs 交付"；同一 checkId 无法同时成立 | §2.3 §2.5 | 拆成两个核对项，或把 goldenRef 改为交付/复跑工件 |
| D25-P-16 | ambiguity | MAJOR | 黄金集与答案键各存一份期望（本次 6/6 相同），冲突时无裁决规则 | §1.1 §1.3 | 规定裁决顺序并记两载体摘要；或合并为单载体 |
| D25-P-17 | field-gap | MINOR | `expected/measured` 是自由文本，`verify` 只能校验"非空 + 三态域"（§6.3 已自述）；本次为机械核对被迫追加 `measuredFacts` | §1.7 §2.5 §6.3 | 增结构化 `measuredFacts`，verify 对可复算项重算比对 |

### 4.3 与 D19 §6 已知缺口的关系

D19 §6 已自述 5 项缺口（关键清单未签、阈值全空、评分表工具化未做、回填位置未登记、R 复跑只在合成夹具演练）。本次彩排**新增的发现**不在那 5 项之内：P-02（关键 CQF 零覆盖）、P-03（黄金集未纳入禁读/留痕）、P-05（覆盖差无字段）、P-09/P-10/P-11（三条阻断）、P-12…P-16（口径与术语）。其余（P-01/P-04/P-07/P-08/P-17）属于"字段能否承载"的实证，可并入 §6.3 那一条的扩展。

### 4.4 观察（不属 D19 回填）

| ID | 观察 | 归属 |
|---|---|---|
| O-01 | A 批 SYSBP 142 命中 `VS_SYSBP_RANGE_HIGH`、B 批 138 不命中，均落在协议 [90,180] 内 → 夹具可能另有高值阈值（如 ≥140）而非协议范围规则；不能据此判 D13 数据缺陷 | D13 再冻结评估（补规则目录，配合 P-14） |
| O-02 | `rule-expectations.json` 与 `blind-answers.json` 的期望 6/6 完全相同（双处维护，易漂移） | D19 裁决规则（P-16） |
| O-03 | D06 阈值表 TH-09 行引用未定义的 `CQF-DVP-10`（D06 只定义到 CQF-DVP-09） | D06 修订，本票只登记 |

---

## 5. 本彩排证明与未证明

**证明**：D19 §1/§2 的步骤在合成夹具上**可以逐步执行到归档**；两张评分表的字段**基本可承载**三态结论（17 条缺口见 §4）；三态分列、未知不折算通过、样本级比对与汇总闭合**可机械校验**（`fixtures/s1-rehearsal/verify.mjs`）。

**未证明 / NOT_RUN**：

| 项 | 状态 | 说明 |
|---|---|---|
| 真实模型切片（生成质量） | **NOT_RUN** | 需操作者启动受控服务并跑生成 Run 后另行执行 |
| 真实项目/真实数据 | **NOT_RUN** | 本票只用合成夹具 |
| Listing 独立 R 复跑（A/B/边界） | **NOT_RUN** | 无冻结 R 程序与依赖记录（P-09/P-10） |
| 复跑 vs 交付结果的差异分类 | **NOT_RUN** | 无已封存交付工件 |
| 旧产物不被覆盖（CQF-LST-07） | **NOT_RUN** | 无工件可核 |
| 盲测防锚定序列的有效性 | **未检验** | 答案键先读（L-02） |
| 阈值签署后的合格判定 | **NOT_RUN** | TH-01…TH-15 全空 |

**结论口径**：本记录只能被引用为"D19 程序可执行性彩排"，引用时须同时带上 §0.3 的限制与 §5 的 NOT_RUN 清单；不得被写成"独立复核已完成""模型质量已验收""可放行"。

---

## 6. 自检与验收命令（实际执行）

| 检查 | 命令 | 结果 |
|---|---|---|
| 彩排资产完整性与复算 | `node fixtures/s1-rehearsal/verify.mjs` | `RESULT: PASS (62 项检查全绿)` |
| D19 资产未变 | `node fixtures/s1-qc/verify.mjs` | `RESULT: PASS (61 项检查全绿)` |
| D13 夹具未变 | `node fixtures/s1-pilot/verify.mjs` | `RESULT: PASS (42 项检查全绿)` |
| 开发规范 | `node scripts/check-development-standard.mjs` | `DEVELOPMENT STANDARD CHECK PASSED`（新增违规 0） |
| 未改实现代码 | `git status` | 只新增本文件与 `fixtures/s1-rehearsal/`；未改 `fixtures/s1-pilot/`、`fixtures/s1-qc/`、实现代码；未提交、未推送、未切分支 |
| 不含真实临床正文 | 全文审阅 | 只引用合成/公开夹具坐标；无受试者真实数据、无方案原文 |

`fixtures/s1-rehearsal/verify.mjs` 的校验面：MANIFEST 摘要与文件集；DVP 6 条与黄金集/答案键**逐条一致**；`measuredFacts` 按 `protocol-synthetic.json` 与 `als-structure-sample.json` 复算（边界 18、区间 15/150、单位字符串、V2 窗口 7、§12.3 不存在、SYSBP 90/180）；Listing 12 项与模板形状一致，`measuredFacts` 按 A/B CSV 重算行数、分域行数、命中计数、键唯一性、列头、归属与差异；`program-issues.json` 编号连续、字段齐全、计数自洽；9 个 D13 文件摘要绑定；本文件必须逐一出现 17 个问题号。

---

*本文件为 D25 程序彩排记录，v0.1 · 2026-11-26。业务口径以 [D07](DEV-D07-DVP-LISTING-PILOT-SCOPE.md) 为准，程序以 [D19](DEV-D19-QC-PROGRAM.md) 为准，夹具以 [D13](../fixtures/s1-pilot/README.md) 为准；签署与放行由 D37/D36 按 D06 流程执行，本文件不构成其中任何一步。*