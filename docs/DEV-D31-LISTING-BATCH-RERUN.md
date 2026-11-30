# DEV-D31 · Listing 换批、独立复跑与修订复核（合成切片）

> **工单**：D31（泳道 B · S5）· **版本**：v1.0 · **日期**：2026-11-26 · **仓库**：`D:\project\company\ec-clinical-dsh` · **分支**：`feat/enterprise-platform-20261125`（未提交、未推送、未切分支）
> **上游依赖**：D19（QC 程序，`docs/DEV-D19-QC-PROGRAM.md` §2）· D22（下载拒收/防旁路，`docs/DEV-D22-*`）· D25（彩排记录，`docs/DEV-D25-REHEARSAL-RECORD.md`）
> **业务口径**：`docs/DEV-D07-DVP-LISTING-PILOT-SCOPE.md` §2.1–§2.4 · **夹具**：D13 `fixtures/s1-pilot/listing/`（只读引用）· **机器记录**：`fixtures/s1-listing-rerun/rerun-record.json`

## 1. 本票定位与边界

**是**：对 D13 冻结的 Manual Listing 两批次（A 基线 / B 换批）执行一次**换批对账**与**纯 JS 比对契约引擎的独立复跑**，留下可复算的机器记录与独立校验脚本。

**不是**：

- **不是 `BUSINESS_QC_VERIFIED`**：本票为单会话合成执行，不满足 D19 §2.2 独立三要素（独立人员/环境/运行）；最高可支持级别为 `ENGINEERING_VERIFIED`（合成夹具 + 实装代码本机执行）。
- **不是 R 复跑**：冻结 R 程序未随 D13 冻结（D25 P-09），Rterm 在 Windows 沙箱受限，**独立 R 复跑 NOT_RUN**。
- **不是模型切片**：未启动服务/模型，真实模型切片 NOT_RUN。
- **不是放行依据**：TH-05…TH-09 未签署，对账结论只对合成夹具的两批次成立。

**读取边界（本轮实际遵守）**：只读源码、`docs/`、`fixtures/` 合成件（`s1-pilot` / `s1-qc` / `s1-rehearsal`）与本票交付文件；**未读真实项目数据**——无真实临床正文、无 `.runtime` 下真实项目目录/数据库、无真实批次数据。Listing 对账只用 `s1-pilot` 合成批次 A/B。

```mermaid
flowchart LR
  A["D13 batch-A.csv\n基线批 6 行"] --> K["引擎键方案\nSUBJID+RECORDID+SUBTRID+CSN + CmpRowSeq"]
  B["D13 batch-B.csv\n换批 7 行"] --> K
  K --> C["对账层\n行数/命中/归属/差异"]
  C --> R["rerun-record.json"]
  R --> V["verify.mjs\n复算 + 9 用例套件 + D13 摘要绑定"]
  D["D25 彩排结论\n(12 项样例)"] -. 交叉核对 .-> C
```

## 2. 引擎定位结果

在仓库内检索"比对/种子/用例验证器/`batch-comparison`"，定位到 dm-listing 插件的**实装纯 JS 比对契约**与**固定用例验证器**，均为生产代码本体：

| 角色 | 路径 | 标识 | 摘要（sha256 前 16） |
|---|---|---|---|
| 比对契约（纯函数） | `plugins/dm-listing/src/comparison.ts` | `COMPARISON_CONTRACT_VERSION = batch-comparison-v1` | `851189b766a37bd2` |
| 交付方法正文（知识种子） | `plugins/dm-listing/src/comparison-methods.ts` | `BATCH_COMPARISON_METHODS_VERSION = 2026.11.24.1` | `b2f8818f6a6a747b` |
| 固定用例验证器 | `plugins/dm-listing/src/knowledge-validators.ts` | `dm-listing.comparison-suite` v1.0.0（9 个固定用例） | `f6ef54748ace8448` |
| 种子登记 | `plugins/dm-listing/src/knowledge-seeds.ts` | `dm-listing.batch-comparison.methods`（5 条窄声明） | `61748e54722c7dd5` |
| **R** 比对引擎（团队约定） | Rcompare `compare_data` | 仅在方法正文与程序内嵌段中出现 | 无本地安装/无冻结程序（NOT_RUN） |

**定位结论**：

1. 存在可执行的纯 JS 引擎，覆盖**键方案推导**（候选链最大公共子集 / 受试者回退 / 行位配对）、**组内序号 `CmpRowSeq`**、**全键唯一性硬校验**、**基线/引擎缺失的优雅跳过**——与 `business-keys.json` 声明的契约完全对应。
2. 引擎**不含 New/Modified/Old 归因函数**（归因在交付 R 程序的比对件中产出）。本票的对账层按两套键口径分别计算归因并同时登记，见 §4.3。
3. 验证套件 `dm-listing.comparison-suite` 是知识种子的窄声明载体：5 条 claims ↔ 9 个用例，候选摘要 `a30ece71ac6db272…`。

## 3. 输入绑定与批次身份

批次身份 = 快照 + 摘要 + 源版本，路径不是版本（D07 §2.1）。本记录绑定 D13 实际字节，并由 `s1-pilot/MANIFEST.json` 二次核对（D13 被改动即失败）：

| 输入 | 路径 | 字节摘要（sha256 前 16） |
|---|---|---|
| 基线批 A | `fixtures/s1-pilot/listing/batch-A.csv` | `3d3c7a01f25d1b2e` |
| 换批 B | `fixtures/s1-pilot/listing/batch-B.csv` | `fa49c498391516c8` |
| 关键业务键 | `fixtures/s1-pilot/listing/business-keys.json` | `f03b524b6d1a6a83` |
| 场景合同 | `fixtures/s1-pilot/listing/scenario-expectations.json` | `1fab0ad48af4c56f` |
| 需求 spec | `fixtures/s1-pilot/listing/spec-synthetic.json` | `4b08caf101a2f9b5` |

引擎侧同时登记 4 个模块摘要（§2 表）；模块任何变更都会使本记录不可比，须受控再冻结。

## 4. 换批对账执行

### 4.1 键方案（实装 `deriveComparisonKeyPlans` + `assignComparisonSeq`）

| 项 | 实测 |
|---|---|
| 两侧列集公共候选 | `SUBJID`、`RECORDID`、`SUBTRID`、`CSN`（4/4） |
| baseKeys / fullKey | `SUBJID+RECORDID+SUBTRID+CSN` / 追加 `CmpRowSeq` |
| 来源 | `common-candidates` |
| `CmpRowSeq` 是否批次列 | **否**——CSV 无该列（D25 P-10 仍开放）；由引擎派生：A `[1×6]`、B `[1×7]` |
| 全键唯一性 | A 重复 0、B 重复 0；派生全键后仍为 0 |
| `minimalBusinessKey` 全列存在 | **否**（含 `CmpRowSeq`），如实登记；键硬校验实际到四段 |

### 4.2 逐批事实（按场景合同复算）

| 维度 | 批次 A | 批次 B |
|---|---|---|
| 行数 | 6（期望 6） | 7（期望 7） |
| 分域 | DM 2 / VS 2 / LB 2 | DM 3 / VS 2 / LB 2（DM 增 1 = R0007） |
| 规则命中 | 3 行：`VS_SYSBP_RANGE_HIGH` 1、`LB_HGB_LOW` 1、`LB_K_HIGH` 1 | 2 行：`VS_SYSBP_RANGE_HIGH` 0、`LB_HGB_LOW` 1、`LB_K_HIGH` 1 |
| 列头 | 14 列，与 `requiredColumns` 逐位相等 | 同 A（14 列逐位相等） |
| BATCH 归属 | 全 `A` | 全 `B`（无跨批串号） |
| 键唯一性 | 复合键重复 0 | 复合键重复 0（含 `S003|R0005|1|2`、`S004|R0007|1|1`） |

### 4.3 批次归属（B 相对 A，双口径）

D19 §2.3 未定义归属配对键（D25 P-11），两套口径都能自称合规，本记录同时登记：

| 口径 | 配对键 | new | modified | unchanged | old |
|---|---|---|---|---|---|
| **D13 verify 口径**（场景合同期望） | `SUBJID+RECORDID+SUBTRID`，去 `BATCH` 比内容 | 1 | 2 | 4 | 0 |
| **引擎全键口径** | `SUBJID+RECORDID+SUBTRID+CSN+CmpRowSeq`，去 `BATCH` 比内容 | 2 | 1 | 4 | 1 |

- D13 口径 = **1/2/4**，与 `scenario-expectations.json` 的 `attribution` 完全一致（`d13VerifiedAgainstExpectations=true`）。
- 引擎全键口径 = **2/1/4 + 1 old**：R0005 的 `CSN` 由 1 变 2 使全键不匹配，B 侧记 new、A 侧记 old；R0002 内容变化（ORRES 142→138、命中消失）在两套口径均为 modified。

逐行归属（B 侧 7 行）：

| B 行 | 三元组 | 引擎全键 | D13 口径 | 引擎口径 | 匹配的 A 行 |
|---|---|---|---|---|---|
| S001/R0001 | `S001\|R0001\|1` | `S001\|R0001\|1\|1\|1` | unchanged | unchanged | R0001 |
| S001/R0002 | `S001\|R0002\|1` | `S001\|R0002\|1\|1\|1` | modified | modified | R0002（ORRES/RULE_HIT 变） |
| S002/R0003 | `S002\|R0003\|1` | `S002\|R0003\|1\|1\|1` | unchanged | unchanged | R0003 |
| S002/R0004 | `S002\|R0004\|1` | `S002\|R0004\|1\|1\|1` | unchanged | unchanged | R0004 |
| S003/R0005 | `S003\|R0005\|1` | `S003\|R0005\|1\|2\|1` | modified | **new** | 仅三元组匹配 A 的 `…\|1\|1` |
| S003/R0006 | `S003\|R0006\|1` | `S003\|R0006\|1\|1\|1` | unchanged | unchanged | R0006 |
| S004/R0007 | `S004\|R0007\|1` | `S004\|R0007\|1\|1\|1` | new | new | 无 |

A 侧未被匹配的行（引擎口径 old）：`S003/R0005/SUBTRID 1/CSN 1` 1 行。

### 4.4 可核验差异（D07 §2.1 要求两批有可观测差异）

| 类别 | 实测 | 成立 |
|---|---|---|
| 行数 | 6 → 7 | 是 |
| 关键键值 | R0005 `CSN` 1 → 2 | 是 |
| 规则命中 | 3 行 → 2 行；R0002 SYSBP 142（命中）→ 138（不命中） | 是 |
| 仅 B 存在 | S004/R0007 | 是 |

### 4.5 对账表（D19 §2.3 七维 + A/B 分组，共 12 项）

| 检查项 | 维度 | 批次 | 结论 | 依据（实测） |
|---|---|---|---|---|
| LST-KEY-A | 关键业务键 | A | PASS | 四段复合键唯一，重复 0；`CmpRowSeq` 非列、按引擎派生 |
| LST-KEY-B | 关键业务键 | B | PASS | 重复 0；含新键值 `S003\|R0005\|1\|2` 与新增 `S004\|R0007\|1\|1` |
| LST-ROW-A | 行数 | A | PASS | 6 行；DM 2 / VS 2 / LB 2 |
| LST-ROW-B | 行数 | B | PASS | 7 行；DM 3 / VS 2 / LB 2 |
| LST-HIT-A | 规则命中 | A | PASS | 3 行，三规则 1/1/1，与合同一致 |
| LST-HIT-B | 规则命中 | B | PASS | 2 行，`VS_SYSBP_RANGE_HIGH` 0，其余 1/1 |
| LST-OUT-A | 必要输出 | A | PASS | 14 列逐位相等；BATCH 全 A；RULE_HIT 取值可枚举 |
| LST-OUT-B | 必要输出 | B | PASS | 14 列逐位相等；BATCH 全 B |
| LST-ATTR-B | 批次归属 | B | PASS | D13 口径 1/2/4 = 期望；引擎口径 2/1/4+1old 同时登记 |
| LST-DIFF-01 | 复跑差异 | A+B | UNKNOWN | 夹具层差异 4/4 成立；独立 R 复跑 vs 交付工件无对象（P-09） |
| LST-EDGE-01 | 空结果与边界 | A+B | UNKNOWN | 引擎层 2/4 PASS、1 项口径差异、1 项无产物对象 |
| LST-NINH-01 | 旧 QC 不继承 | A+B | PASS | T1 触发 → `NOT_INHERITED`（§8） |

**三态计数**：PASS 10 / UNKNOWN 2 / N/A 0 / NOT_RUN 0（分母 12）。UNKNOWN 两项均因**无冻结 R 程序/工件**，不是"差异可接受"，按 D19 §2.2 步骤 7 不得折算为通过。

## 5. 边界用例（引擎层实测，推进 D25 的整项 NOT_RUN）

| 用例 | 期望（场景合同） | 实测（实装引擎） | 结论 |
|---|---|---|---|
| BC-EMPTY | 0 行、不崩溃、不引用缺失键列、命中全 0 | 空表 → 空序列 `[]`，重复 0，命中 0 行 | PASS |
| BC-SINGLE | 唯一性通过、行数 1、归属可对账 | 序列 `[1]`，重复 0，相对空基线 new=1 | PASS |
| BC-MISSING-KEY | 按候选链降级（可能去掉 `CSN`）；不得静默、需显式登记 | `CSN` **列**存在即保留，空值作为空键段参与（`dup 0`）；**未降级、未登记** | UNKNOWN |
| BC-SWAP | 新批次写新修订、旧产物不覆盖；旧 QC 不继承 | 数据层：A 全 `A`、B 全 `B`，无串号；产物层：无冻结 R 程序与已封存工件 | NOT_RUN |

BC-MISSING-KEY 的口径差异要如实记录：契约只按**列集**降级，场景合同措辞含**值级**（CSN 为空）降级；两者不一致，待 D07/D19 定口径（不影响其他用例）。BC-SWAP 的"不覆盖旧产物"仍不可核（D25 P-09）。

## 6. 验证套件复跑（种子 + 9 用例）

以实装 `dm-listing.comparison-suite`（`execute()` 走 `plugins/dm-listing/src/knowledge-validators.ts` → `comparison.ts` 本体）经插件自带 tsx 回放全部固定用例，**9/9 通过**：

| 用例 | 分组 | 结果 |
|---|---|---|
| keys-common-subset | positive | PASS |
| keys-fallback-subject | positive | PASS |
| keys-positional | boundary | PASS |
| seq-grouped | positive | PASS |
| dupes-none | positive | PASS |
| dupes-abort | negative | PASS |
| empty-table-empty-seq | boundary | PASS |
| readiness-first-delivery | positive | PASS |
| readiness-no-engine | negative | PASS |

套件绑定的候选摘要 `a30ece71ac6db272…` 与种子窄声明（5 条 claims）一致；用例 id 与 `coverage.caseIds` 逐条一致。

## 7. 与 D25 彩排结论交叉核对

| 核对项 | D25 彩排 | D31 本轮 | 一致 |
|---|---|---|---|
| 批次行数 A/B | 6 / 7 | 6 / 7 | 是 |
| 规则命中 A/B | 3 / 2（1/1/1 与 0/1/1） | 3 / 2 | 是 |
| 归属（三元组） | 1/2/4 | 1/2/4 | 是 |
| D25 P-10 `CmpRowSeq` 非列 | 键校验止于四段 | 确认：列不存在，按引擎派生 | 是 |
| D25 P-11 配对键未定义 | 两套口径自洽 | 确认：三元组 vs 全键两套并存 | 是 |
| D25 P-14 命中缺规则目录 | 142 命中 / 138 不命中无法解释 | 确认同一现象，仍无目录 | 是 |
| D25 P-09 无冻结 R 程序/工件 | 复跑与产物类维度不可执行 | 确认：R 复跑与产物层维持 NOT_RUN | 是 |
| D25 评分样例 12 项 | PASS 10 / UNKNOWN 1 / NOT_RUN 1 | 不重评；其测量值与本记录一致 | 是 |

**结论一致性**：8/8 一致。D31 只把**引擎层**（键/序号/唯一性/边界/9 用例）从"不可执行"推进为实测；D25 的 P-09/P-10/P-11/P-14 四项程序问题仍 **OPEN**，需 D19 v0.2 / D13 再冻结处理。

## 8. 修订复核：旧 QC 结论不继承判定

| 触发 | 条件 | 本轮判定 | 依据 |
|---|---|---|---|
| T1 | 数据批次变化（A→B） | **命中** | 行数 6→7、`CSN` 1→2、命中 3→2 |
| T2 | R/比对程序变更 | 不可比（按命中处理） | 实装模块摘要已登记；无前次 QC 基线可比 |
| T3 | 需求/spec/模板修订 | 不可比（按命中处理） | 场景合同为 D13 v1.0；无前次签署基线 |
| T4 | ALS/结构变化 | 未命中 | 本切片无 ALS 输入 |
| T5 | 输出工件重生成 | 不可比（按命中处理） | 无工件（R 复跑 NOT_RUN） |
| T6 | 环境/版本变化影响结果 | 不可比（按命中处理） | 单会话执行环境，无前次 QC 环境记录 |

**判定：`NOT_INHERITED`**（默认不继承；T1 直接触发，其余不可比项按 D19 §2.4 同向处理）。`impactAssessmentRef` = null（无书面影响评估），任何人不得把本记录或 D25 彩排结论当作"已复核/已批准"；换批须重跑并重签（D37 边界）。差异不等于异常：R0005 的归属差异源于配对键口径，不是数据缺陷。

## 9. NOT_RUN 与证据级别

| 项 | 状态 | 原因 |
|---|---|---|
| 独立 R 复跑（A、B） | **NOT_RUN** | 冻结 R 程序未随 D13 冻结（D25 P-09）；Windows 沙箱 Rterm 受限 |
| 复跑 vs 交付工件差异分类 | **NOT_RUN** | 无交付工件 |
| 旧批次产物不覆盖（TH-09） | **NOT_RUN** | 无产物、无换批发布动作 |
| 独立三要素（人员/环境/运行） | **NOT_RUN** | 单会话执行 |
| 真实模型切片 | **NOT_RUN** | 未启动服务/模型 |

**证据级别**：`ENGINEERING_VERIFIED`（合成夹具 + 实装代码本机执行）。未达 `ENVIRONMENT_VERIFIED` / `BUSINESS_QC_VERIFIED` / `PILOT_APPROVED`；TH-05…TH-09 未签署，计数只作留空前的实测参考，不得作为阈值判定。

## 10. 验收命令与实测输出

| 命令 | 实测结果 |
|---|---|
| `node fixtures/s1-listing-rerun/verify.mjs` | `RESULT: PASS (65 项检查全绿)` |
| `node fixtures/s1-pilot/verify.mjs` | `RESULT: PASS (42 项检查全绿)`（D13 未触碰；**42/42**） |
| `node fixtures/s1-qc/verify.mjs` | `RESULT: PASS (61 项检查全绿)`（D19 资产未变；**61/61**） |
| `node fixtures/s1-rehearsal/verify.mjs` | `RESULT: PASS (62 项检查全绿)`（D25 资产未变，额外核对） |
| `node scripts/check-development-standard.mjs` | `DEVELOPMENT STANDARD CHECK PASSED`（新增文件 0 违规） |

`verify.mjs` 校验内容：MANIFEST 摘要自校验 → D13 摘要绑定 → 实装引擎加载与模块摘要 → 行数/分域/命中/列头/BATCH/键值差异/逐行归属两套口径复算 → 实装验证套件 9/9 → 边界用例复算 → 不继承与 NOT_RUN 登记 → D25 交叉核对 → 本文档要点一致。

## 11. 再冻结与下游

- **受控再冻结**：改 `rerun-record.json`、`run-suite.mts` 或 `verify.mjs` 任一文件 → 重算 `MANIFEST.json` 摘要 → `node fixtures/s1-listing-rerun/verify.mjs` 全绿；D13 任一文件变动 → 本记录输入绑定先失败，须重跑对账。
- **下游 D37**：锁定 RC 的独立 QC 签署可用本记录作为**引擎层证据**与填写形态参考，但必须补：独立 R 程序与摘要、独立人员/环境、工件修订映射、TH-05…TH-09 签署分母。
- **下游 D36**：本记录只能作为 S5 支撑材料，不能替代 QA 见证或签署；四项 OPEN 程序问题须在 D19 v0.2 关闭后才谈"程序完整落地"。

## 12. 目录与复算入口

| 文件 | 作用 |
|---|---|
| `fixtures/s1-listing-rerun/rerun-record.json` | 机器记录：输入/模块摘要、键方案、逐批事实、逐行归属、边界用例、9 用例、12 项对账、不继承判定、NOT_RUN |
| `fixtures/s1-listing-rerun/run-suite.mts` | 经插件 tsx 执行实装验证套件（固定用例，无外部输入） |
| `fixtures/s1-listing-rerun/verify.mjs` | 独立复算与绑定校验（node 内置模块 + 实装引擎） |
| `fixtures/s1-listing-rerun/MANIFEST.json` | 受控冻结清单（sha256 + 字节数 + 边界声明） |
| `fixtures/s1-listing-rerun/README.md` | 边界、使用与再冻结说明 |

> 说明：本目录放在 `fixtures/s1-listing-rerun/` 而非 `fixtures/s1-rehearsal/listing-rerun/`——D25 的 `MANIFEST.json` + `verify.mjs` 按**递归文件集**冻结 `fixtures/s1-rehearsal/`，在其下新增任何文件都会被判"未登记文件"并使 D25 校验失败。本轮约束为"不改 s1-rehearsal 既有文件"，故采用独立顶层目录，D25 校验保持 62/62 全绿。