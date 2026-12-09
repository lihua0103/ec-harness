# 9 项目 DVP 人工编写识别与处理经验完整文档

> 数据边界：仅基于 9 个项目「脱敏件」（方案/ALS/CRF/DVP）的结构、枚举、计数与模式归纳；未读取任何 `_原始文件`，未外显规则原文/受试者数据。所有"人工判定条件"均为**从成品观察到的写法**，非人工自述；无编写说明/评审证据处标注「来源未明」。
>
> 配对可信度：A=方案+ALS+CRF 齐全且版本明确；B=方案/ALS 存在版本或格式错配；C=缺方案或 ALS 异构。

---

## 一、9 项目总览与配对可信度
| 项目 | DVP 版本 | 方案 | ALS | CRF | 配对 |
|---|---|---|---|---|---|
| 2021-CP101 | V2.0 20230222（含 test case） | V3.0 docx（1126段/27表） | .xls(XML) | V2.0 pdf | B（方案V3.0晚于DVP V2.0） |
| 3486 | V1.0 | V1.0 docx（792段/16表） | .xls(XML) | V2.0 pdf | A |
| ADG126 | V3.0 28Mar2024 | V1.3 pdf | .xls(XML) | V3.0 pdf | A |
| BMD-J-001 | V2.0 20250220（+V1.0 test_All；签字页pdf） | V2.0 docx/pdf（626段/21表） | 库导出xlsx | V3.0 pdf | A（双版本） |
| DXP-604 | V1.0 20210329 | V1.3 docx（650段/22表） | 库导出xlsx | V1.0 pdf | A |
| GL-GZR | V2.0 20240423 | 勘误说明docx（仅5段/1表） | 库导出xlsx | V2.0 pdf | B（方案为勘误说明非全文） |
| HMM0110 | V1.0 20190212 | V2.0 docx/pdf（683段/20表） | .xls(XML) | V4.0 pdf | A |
| SHC | V3.0 20221222 | V3.0 docx（581段/15表） | 库导出xlsx | V3.0 pdf | A |
| zs-01 | V2.0 20230628 | V1.0 pdf | 库导出xlsx | V2.0 pdf | A |

> 10 份 DVP：BMD 同一配对有 V1.0（test_All，335/49/65 行）与 V2.0（clean，319/49/333 行）两版。

---

## 二、DVP 结构骨架（人工编写 4 大落页）
所有项目 DVP 均围绕 4 类工作表组织（HMM 无 Dynamic）：
1. **Edit Checks（EC，字段/跨字段自动核查）**：列=Unique ID / Add-Delete-Update / Visit(s) Applied To / Form Name / Query Targeted Field / Related Field / Query Type / Discrepancy Text / Logic（+部分项目 Testcase、DM/DBD Comments）。
2. **Manual Review（MR，人工审阅）**：列=Unique ID / Visits / Form / Field / Report Description / Discrepancy Text / Condition（+部分 Review group、Comments）。
3. **Dynamic（动态显示/跳转/衍生）**：列=Unique ID / CRF Page / Field / Type / Visits / Discrepancy Text / Condition。
4. **字段级表（Field/Item/ALS Edit Checks）**：逐字段一行，列=FormOID/FormName/FieldOID/ControlType/DataFormat/Required/QueryFutureDate/QueryNonConformance 等四开关。

模板差异（需项目配置）：
- CP101：EC 带 Testcase Query Fired / not Fired 列。
- BMD：字段级=items(Required Y/N)，V1 版带 DM/DBD/R1/R2/R3 多轮评审列。
- GL：字段级=Edit Checks ALS(IsSDV/IsReview/IsClinicalSignificance/AsFormDate/AsVisitDate)。
- DXP：字段级 sheet 名=ALS；MR 无 Report Description（仅 Unique ID）。
- HMM：无 Dynamic；MR 有 Review group(DM/listing、DM/Raw dataset)。
- zs-01：字段级=Item(DisplayMode)。

---

## 三、人工编写规则矩阵（主表）
列：规则族｜来源类型｜人工判定条件（观察）｜落页及拆合行方式｜缺失/冲突处理｜适用范围｜证据强度

| 规则族 | 来源类型 | 人工判定条件（观察） | 落页及拆合行方式 | 缺失/冲突处理 | 适用范围 | 证据强度 |
|---|---|---|---|---|---|---|
| 日期先后 | 方案访视窗/时序 + ALS 日期字段 | QueryType=Date；Logic 用 </> ≤/≥ 比较两日期；部分相对天数(day)或 between | EC 1 组 1 行；跨访视按逻辑拆多行 | 空日期靠 QueryType=Missing 兜底；未来日期由字段级 QueryFutureDate 控制 | 9/9（Date 占 EC 40–85%） | 强 |
| 缺失/必填 | ALS Required + 方案必填 | QueryType=Missing 或 Logic 判 NULL/空；字段级 Required=TRUE | EC 单行；字段级逐字段标 | 与 Required=FALSE 冲突以字段级为准 | 9/9（SHC MR 缺失 8 最典型） | 强 |
| 数值范围 | 方案入排/安全窗 + ALS 范围 | QueryType=Range；Logic ≤/≥ 数字边界 | EC 单行 | 越界即触发 | GL(50)/HMM MR(17)/zs-01(15) | 中强 |
| 逻辑矛盾/不等 | 方案逻辑核查 + 人工判断 | Logic 用 <> / not equal / different | EC 单行 | 无 | 9/9（<> 44–304 次） | 强 |
| 跨表/跨字段一致 | ALS 多表单关联 + 人工判断 | Logic 引用多字段/表单（含 RelatedField） | EC 单行；GL 19 组按 RelatedField 拆 | 来源未明不补 | GL/ADG126/DXP | 中 |
| 衍生/计算 | ALS Derivations(Compute) | Dynamic Type=Derivation；EC QueryType=Derivation 偶见 | Dynamic 单行 | 计算源缺失→不触发 | DXP(119)/CP101/3486 | 中强 |
| 动态字段/页/访视 | ALS EventWorkflow + CheckActions | Dynamic Type∈{Field/Page/Visit/Search list} | Dynamic 单行；Condition 为 if/赋值 | 无 | 9/9（Dynamic Field 主导） | 强 |
| 受试者状态/事件 | ALS CheckActions(SetSubjectStatus/SetEventVisible) | Dynamic Type=Subject Status / Add Event | Dynamic 单行 | 无 | CP101/3486/ADG126/BMD | 中 |
| MR-交叉核对 | 人工判断（无系统检查） | Report Description 描述跨表/一致性 | MR 1 组 1 行 | 冲突交 DM | 9/9（MR 主模式 20–41/组） | 强 |
| MR-范围/异常 | 方案安全/实验室窗 | MR 描述范围/异常审阅 | MR 单行 | 异常交 DM | 9/9 | 中强 |
| MR-合规/资格 | 方案入排/知情 | MR 描述签署/资格审阅 | MR 单行 | 交 DM | ADG126(22)/HMM(12) | 中 |
| MR-病史/AE/合并用药/实验室 | 方案相关章节 | MR 描述对应医学审阅 | MR 单行；按 Review group 分派(HMM) | 交 DM/listing | 9/9 | 中强 |
| 字段级四开关 | ALS DataStructure/Edit Checks ALS | Required / QueryFutureDate / QueryNonConformance / ControlType | 字段级逐字段一行 | 未来日期 TRUE 仅 DateTime；NonConform 与 CheckBox 无关 | 9/9（GL/SHC Future 全 FALSE） | 强 |

---

## 四、逐项目处理习惯与经验

### 2021-CP101（肿瘤，V2.0）
- EC 434 行：Date198/Missing128/Custom58/Range49；QueryType 语义最完整。
- 拆行：124 多行组，99 仅逻辑变、25 逻辑+访视都变 → 拆行由条件驱动。
- 访视：29 种取值，All/ALL 混用 + 组合访视（终止治疗/安全性/非预期）。
- Dynamic 448 行：Field211/Search173/Page34/Visit15/Derivation9/SubjectStatus5/AddEvent1。
- 字段级 736：Required TRUE 495；FutureDate TRUE 75（全 DateTime）。
- 经验：带 Testcase 列，可半自动验证；方案 V3.0 晚于 DVP，配对需谨慎。

### 3486（镇静镇痛，V1.0）
- EC 472 行**全 Custom**（无 QueryType 列语义），靠 Logic 结构识别；缺失/空值 343、不等 93。
- 拆行：92 多行组，75 仅逻辑变、16 逻辑+访视。
- 访视：ALL 406 行主导。
- Dynamic 178：Field112/Page39/Derivation20/SubjectStatus5/AddEvent2。
- 字段级 529：Required TRUE 仅 121（多数字段非必填）；FutureDate TRUE 76。
- 经验：全 Custom 项目，编译需先解析 Logic 再归类。

### ADG126（肿瘤，V3.0）
- EC 275：Date168/Custom56/Range30/Missing21；跨表/衍生 多（衍生 81、跨表 64）。
- MR 81：交叉核对21 + 合规/资格22 + 病史15 + 范围8，描述均长 211（最详细）。
- 访视：51 种取值（C1D1,C4D1、Cycle x Day…）。
- Dynamic 215：Field151/Page40/Visit11/Derivation6/SubjectStatus5/AddEvent2；Condition 200 行"仅if"。
- 字段级 495：Required TRUE 388；FutureDate TRUE 65。
- 经验：MR 描述最规范，可作 MR 编写范本。

### BMD-J-001（泊马度胺，V2.0 + V1.0）
- V2.0 EC 319：Date209/Custom108/Missing2；拆行 71 组（33 仅逻辑、38 逻辑+访视，逻辑+访视占比最高）。
- V1.0 EC 335、Dynamic 仅 65；V2.0 Dynamic 333（V2 大幅扩充动态）。
- 评审留痕最完整：V1 版 items 有 R1/R2 多轮 Test Subject/Pass-Fail；EC 有 DM TO DB 26、DB Comments 285、R1/R2/R3 多轮。
- 访视：27 种，计划外访视 31、共同页 27、C1D1、C2D1…组合。
- 字段级 648：Required Y 434；无 FutureDate 列。
- 经验：唯一有完整评审留痕的项目，是"人工为什么这么写"的最佳证据源。

### DXP-604（COVID-19 I期，V1.0）
- EC 242：**无 QueryType 列**；逻辑矛盾 75、跨表 23。
- MR 40：无 Report Description（仅 Unique ID），无法从描述归类 → MR 编写最不规范。
- Dynamic 155：**Derivation 119 主导**（衍生计算为核心）。
- 字段级 372：Required TRUE 301；FutureDate TRUE 67。
- 访视：32 种，PK/ADA 血样采集为特色。
- 经验：衍生驱动型项目，MR 缺描述需人工补全。

### GL-GZR（糖尿病 II期，V2.0）
- EC 470：Date340/Custom100/Range27；数值范围 50（最多）。
- 拆行：68 组，RelatedField 拆行 19（最突出）。
- MR 50：交叉核对26 + 病史23 + 实验室15，描述均长 316（最长）。
- 访视：35 种，计划外 41、ALL（除计划外）16、多访视空格分隔。
- 字段级 608=Edit Checks ALS：Required Y 511；IsSDV/IsReview/IsClinicalSignificance 等审阅开关。
- 经验：方案仅为勘误说明，条款追溯需结合 CRF；RelatedField 拆行是配置重点。

### HMM0110（V1.0）
- EC 566（最多）：**无 QueryType 列**；缺失/空值 486、不等 304、AND 499。
- 拆行：123 多行组，110 仅逻辑变（最纯粹的条件拆行）。
- **无 Dynamic**。
- MR 71：Review group 分派（DM/listing 41、DM/Raw dataset 30）。
- 字段级 405：Required TRUE 仅 52；FutureDate TRUE 49。
- 访视：All 535 主导。
- 经验：无 Dynamic + Review group 分派，是特殊模板。

### SHC（双环醇，V3.0）
- EC 174：Date84/Custom43/Missing30/Range16；字段覆盖率最高（88%）。
- 拆行：63 组，47 仅逻辑变、16 逻辑+访视。
- MR 45：病史26 + 交叉20 + 范围15。
- 访视：**区间写法 V1-V3（89 行）**为特色。
- Dynamic 139：Field102/Page25。
- 字段级 352：Required TRUE 253；FutureDate 全 FALSE。
- 经验：访视区间 + 高 ALS 覆盖，最接近"可自动编译"。

### zs-01（心衰，V2.0）
- EC 161：**全 Custom**；数值范围 15。
- 拆行：52 组，34 仅逻辑变、18 逻辑+访视。
- MR 31：交叉核对20 + 病史18 + 实验室14。
- 访视：V1-V14 编号 + 组合（V13,14，计划外）+ 计划外 18。
- Dynamic 311：Field231/Search54/Page18。
- 字段级 607=Item(DisplayMode)：Required Y 487；无 FutureDate 列。
- 经验：全 Custom + 计划外访视多，需配置化处理。

---

## 五、跨项目归纳（人工习惯 → 系统处理分流）
- **通用规则（9/9，可编译为固定逻辑）**：日期先后、缺失必填、逻辑矛盾、Dynamic 字段/页、MR 交叉核对。
- **模板差异（需项目配置）**：Testcase 列(CP101)、评审列(BMD)、IsSDV/IsReview(GL)、无 QueryType(DXP/HMM/zs-01/3486)、无 Dynamic(HMM)、Review group(HMM)、Item DisplayMode(zs-01)。
- **项目特例（需配置）**：SHC 区间访视；BMD/zs-01/GL 计划外访视；GL RelatedField 拆行；DXP 衍生主导。
- **必须人工判断**：MR 全部；跨表一致性来源未明部分；拆行"逻辑+访视都变"组（BMD 38/71、CP101 25/124、zs-01 18/52、GL 28/68）。

## 六、拆合行结论（关键人工习惯）
- EC 多行组**由 Logic/条件差异驱动**（仅逻辑变占多数：HMM 110、CP101 99、3486 75、SHC 47、zs-01 34），**不是按访视展开**。
- "逻辑+访视都变"组（BMD 38、GL 28、CP101 25、zs-01 18）是真正需人工判断拆行的部分。
- MR 几乎 1 组 1 行（仅 6 项目各 1–2 组多行）。
- 行粒度默认：EC 按条件拆、MR 不拆；特例进配置。

## 七、系统 vs 人工来源
- ALS Checks(Enable)≈DVP 规则数（BMD 629/GL 743/zs-01 482/DXP 468/SHC 334），CheckActions：OpenQuery→EC、SetItem/FormVisible→Dynamic、SetSubjectStatus→Subject Status。→ 系统检查可半自动编译。
- MR 无对应系统检查 → 纯人工。
- 字段级四开关来自 ALS DataStructure，与 Required/AllowedFutureDate 对齐率：SHC 88%/BMD 76%/zs-01 57%/DXP 54%/GL 44%（未命中=人工判断或 ALS 外字段）。

## 八、证据基础（逐项目计数）
| 项目 | EC | QueryType | 多行组(逻辑/逻辑+访视) | MR/主模式 | Dynamic Top | 字段级 Req/Future |
|---|---|---|---|---|---|---|
| CP101 | 434 | Date198/Miss128/Cust58/Range49 | 124(99/25) | 70/交叉41 | Field211/Search173 | T495/F75 |
| 3486 | 472 | Custom472 | 92(75/16) | 41/交叉14 | Field112/Page39 | T121/F76 |
| ADG126 | 275 | Date168/Cust56/Range30/Miss21 | 48 | 81/交叉21+合规22 | Field151/Page40 | T388/F65 |
| BMD-V2 | 319 | Date209/Cust108/Miss2 | 71(33/38) | 49/交叉29+实验24 | Field245/Page57 | Y434/无 |
| DXP | 242 | 无列 | 53 | 40/无描述 | Deriv119/Page27 | T301/F67 |
| GL | 470 | Date340/Cust100/Range27 | 68(20/28,RelField19) | 50/交叉26 | Field195/Page35 | Y511/F0 |
| HMM | 566 | 无列 | 123(110/11) | 71/实验23+病史17 | 无 | T52/F49 |
| SHC | 174 | Date84/Cust43/Miss30/Range16 | 63(47/16) | 45/病史26+交叉20 | Field102/Page25 | T253/F0 |
| zs-01 | 161 | Custom161 | 52(34/18) | 31/交叉20 | Field231/Search54 | Y487/无 |

## 九、评审留痕（"为什么这么写"的证据）
- BMD-V1 最完整：items R1/R2 多轮 Test Subject/Pass-Fail；EC DM TO DB 26、DB Comments 285、R1/R2/R3 多轮；Dynamic R1/R2 各 41/30。
- DXP MR ReviewComments 40；zs-01 DM Comments 1；其余项目评审列为空。
- CP101 带 Testcase 列可半自动验证。

## 十、结论与下一步
- 9 项目全部识别读取完成，人工编写习惯已归纳（通用/模板/特例/人工判断四类）。
- 可编译：日期/缺失/范围/矛盾/Dynamic 字段页；需配置：模板差异与项目特例；必须人工：MR + 复杂拆行。
- 下一步：①方案条款级双向追溯抽样 ②BMD V1↔V2 版本差异对拆合行影响 ③行粒度/唯一键/验收指标定稿。

> 脚本与计数：`.runtime/dvp-matrix-survey/`（survey_structure/enums/families/dialect/split/als_visit/field/deep/mr/split_reason/groupkey/als_checks/proto/extra）。