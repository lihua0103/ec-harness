# 人工编写规则矩阵（首份产出）

> 数据边界：本矩阵仅基于 9 个项目「脱敏件」的结构、枚举、计数与模式归纳，未读取任何 `_原始文件`，未外显任何规则原文/受试者数据。所有"人工判定条件"均为**从成品观察到的写法**，非人工自述；无编写说明/评审证据处标注「来源未明」。
>
> 配对可信度：A=有方案+ALS+CRF 且 DVP 版本明确；B=有方案+ALS 但版本/日期存在错配；C=缺方案或 ALS 为异构格式。BMD 存在 V1.0/V2.0 同一配对两版（见文末）。

## 0. 9 项目配对与证据强度
| 项目 | DVP 版本 | 方案 | ALS | 配对可信度 |
|---|---|---|---|---|
| 2021-CP101 | V2.0 20230222（含 test case） | V3.0 docx | .xls(XML) | B（方案V3.0晚于DVP V2.0） |
| 3486 | V1.0 | V1.0 docx | .xls(XML) | A |
| ADG126 | V3.0 28Mar2024 | V1.3 pdf | .xls(XML) | A |
| BMD-J-001 | V2.0 20250220（+V1.0 test_All；签字页pdf） | V2.0 docx/pdf | 库导出xlsx | A（双版本） |
| DXP-604 | V1.0 20210329 | V1.3 docx | 库导出xlsx | A |
| GL-GZR | V2.0 20240423 | 勘误说明docx | 库导出xlsx | B（方案为勘误说明非全文） |
| HMM0110 | V1.0 20190212 | V2.0 docx/pdf | .xls(XML) | A |
| SHC | V3.0 20221222 | V3.0 docx | 库导出xlsx | A |
| zs-01 | V2.0 20230628 | V1.0 pdf | 库导出xlsx | A |

## 1. 人工编写规则矩阵（主表）
列：规则族｜来源类型｜人工判定条件（观察到的写法）｜落页及拆合行方式｜缺失或冲突处理｜适用范围｜证据强度

| 规则族 | 来源类型 | 人工判定条件（观察） | 落页及拆合行方式 | 缺失/冲突处理 | 适用范围 | 证据强度 |
|---|---|---|---|---|---|---|
| 日期先后 | 方案访视窗/时序条款 + ALS 日期字段 | QueryType=Date；Logic 用 </> ≤/≥ 比较两个日期字段；部分用相对天数(day)或 between | EC 1 组 1 行；跨访视时按逻辑拆多行（非按访视展开） | 空日期靠 QueryType=Missing 兜底；未来日期由字段级 QueryFutureDate 控制 | 全部 9 项目（Date 占 EC 40–85%） | 强（9/9 一致） |
| 缺失/必填 | ALS Required + 方案必填 | QueryType=Missing 或 Logic 判 NULL/空；字段级 Is Required=TRUE | EC 单行；字段级表逐字段标 Required | 与 Required=FALSE 冲突时以字段级为准 | 全部（SHC MR 缺失 8 条最典型） | 强 |
| 数值范围 | 方案入排/安全窗 + ALS 范围 | QueryType=Range；Logic 用 ≤/≥ 数字边界 | EC 单行 | 越界即触发；无缺失单列 | GL(50)/HMM MR(17)/zs-01(15) 为主 | 中强 |
| 逻辑矛盾/不等 | 方案逻辑核查 + 人工判断 | Logic 用 <> / not equal / different | EC 单行 | 无 | 全部（<> 普遍 44–304 次） | 强 |
| 跨表/跨字段一致 | ALS 多表单关联 + 人工判断 | Logic 引用多个字段/表单（含 RelatedField） | EC 单行；GL 有 19 组按 RelatedField 拆行 | 来源未明处不补 | GL/ADG126/DXP 为主 | 中 |
| 衍生/计算 | ALS Derivations(Compute) | Dynamic Type=Derivation；EC QueryType=Derivation 偶见 | Dynamic 单行 | 计算源缺失→不触发 | DXP(119)/CP101/3486 | 中强 |
| 动态字段/页/访视 | ALS EventWorkflow + CheckActions | Dynamic Type∈{Dynamic Field/Page/Visit/Search list} | Dynamic 单行；Condition 为 if/赋值表达式 | 无 | 全部（Dynamic Field 主导） | 强 |
| 受试者状态/事件 | ALS CheckActions(SetSubjectStatus/SetEventVisible) | Dynamic Type=Subject Status / Add Event | Dynamic 单行 | 无 | CP101/3486/ADG126/BMD | 中 |
| 人工审阅-交叉核对 | 人工判断（无系统检查对应） | MR Report Description 描述跨表/一致性核对 | MR 1 组 1 行（几乎不拆） | 冲突交 DM 人工裁决 | 全部（MR 主模式，20–41/组） | 强 |
| 人工审阅-范围/异常 | 方案安全/实验室窗 | MR 描述范围/异常审阅 | MR 单行 | 异常交 DM | 全部 | 中强 |
| 人工审阅-合规/资格 | 方案入排/知情 | MR 描述签署/资格审阅 | MR 单行 | 交 DM | ADG126(22)/HMM(12) | 中 |
| 人工审阅-病史/AE/合并用药/实验室 | 方案相关章节 | MR 描述对应医学审阅 | MR 单行；按 Review group 分派(HMM) | 交 DM/listing | 全部 | 中强 |
| 字段级四开关 | ALS DataStructure/Edit Checks ALS | Required / QueryFutureDate / QueryNonConformance / ControlType | 字段级表逐字段一行 | 未来日期 TRUE 仅 DateTime；NonConform 与 CheckBox 无关 | 全部（GL/SHC Future 全 FALSE） | 强 |

## 2. 跨项目归纳（人工习惯）
- **通用规则（9/9）**：日期先后、缺失必填、逻辑矛盾、Dynamic 字段/页、MR 交叉核对。→ 可编译为固定逻辑。
- **模板差异**：CP101 带 Testcase 列；BMD 字段级=items(Required Y/N) 且有 DM/DBD/R1/R2 评审列；GL 字段级=Edit Checks ALS(IsSDV/IsReview/IsClinicalSignificance)；DXP 字段级 sheet=ALS 且 MR 无 Report Description（仅 ID）；HMM 无 Dynamic、MR 有 Review group；zs-01 字段级=Item(DisplayMode)。→ 需项目配置。
- **项目特例**：SHC EC 访视用区间(V1-V3, 89 行)；BMD/zs-01/GL 大量"计划外访视"；3486/zs-01 EC 全 Custom（无 QueryType 列语义）。→ 需项目配置。
- **必须人工判断**：MR 全部（无系统检查可替代）；跨表一致性中来源未明部分；拆行中"逻辑+访视都变"的组（CP101 25/124、BMD 38/71、zs-01 18/52）。→ 保留人工审核。

## 3. 拆合行结论（关键人工习惯）
- EC 多行组**由 Logic/条件差异驱动**（"仅逻辑变"占多数：CP101 99、HMM 110、3486 75、SHC 47、zs-01 34），**不是按访视展开**。
- "逻辑+访视都变"组（BMD 38、GL 28、CP101 25）是真正需人工判断拆行的部分。
- MR 几乎 1 组 1 行（仅 6 项目各 1–2 组多行）。→ 行粒度：EC 按条件拆、MR 不拆，可作为默认，特例进配置。

## 4. 系统 vs 人工来源
- ALS Checks(Enable)≈DVP 规则数（BMD 629/GL 743/zs-01 482），CheckActions 中 OpenQuery 对应 EC、SetItem/FormVisible 对应 Dynamic、SetSubjectStatus 对应 Subject Status。→ 系统检查可半自动编译。
- MR 无对应系统检查 → 纯人工。
- 字段级四开关来自 ALS DataStructure，可与 ALS Required/AllowedFutureDate 对齐（覆盖率 SHC 88%/BMD 76%/zs-01 57%/DXP 54%/GL 44%，未命中=人工判断或 ALS 外字段）。

## 5. 证据基础（逐项目计数，供追溯）
| 项目 | EC行 | QueryType分布 | EC多行组(逻辑拆/逻辑+访视) | MR行/主模式 | Dynamic Top类型 | 字段级Required/未来日期 |
|---|---|---|---|---|---|---|
| CP101 | 434 | Date198/Missing128/Custom58/Range49 | 124 (99/25) | 70 / 交叉核对41 | Field211/Search173 | T495/F75 |
| 3486 | 472 | Custom472 | 92 (75/16) | 41 / 交叉核对14 | Field112/Page39 | T121/F76 |
| ADG126 | 275 | Date168/Custom56/Range30/Missing21 | 多行组48 | 81 / 交叉核对21+合规22 | Field151/Page40 | T388/F65 |
| BMD-V2 | 319 | Date209/Custom108/Missing2 | 71 (33/38) | 49 / 交叉核对29+实验室24 | Field245/Page57 | Y434/(无Future列) |
| DXP-604 | 242 | 无QueryType列 | 53 | 40 / 无ReportDescription | Derivation119/Page27 | T301/F67 |
| GL-GZR | 470 | Date340/Custom100/Range27 | 68 (20/28,RelatedField19) | 50 / 交叉核对26 | Field195/Page35 | Y511/F0 |
| HMM0110 | 566 | 无QueryType列 | 123 (110/11) | 71 / 实验室23+病史17 | 无Dynamic | T52/F49 |
| SHC | 174 | Date84/Custom43/Missing30/Range16 | 63 (47/16) | 45 / 病史26+交叉20 | Field102/Page25 | T253/F0 |
| zs-01 | 161 | Custom161 | 52 (34/18) | 31 / 交叉核对20 | Field231/Search54 | Y487/(无Future列) |

> 说明：DXP/HMM 无 QueryType 列，语义靠 Logic 结构识别；BMD/GL/zs-01 字段级用 Y/N 且无 FutureDate 列（GL Future 全 N）。完整脚本与计数见 `.runtime/dvp-matrix-survey/`（survey_deep/mr/split_reason/groupkey/als_checks）。

## 6. 待补（下一步）
- 方案条款级双向追溯抽样（访视窗/生长曲线/合并用药具体条款→DVP 行）。
- BMD V1.0↔V2.0 版本差异对拆合行/评审留痕的影响。
- 行粒度/唯一键/验收指标定稿（本矩阵之后）。