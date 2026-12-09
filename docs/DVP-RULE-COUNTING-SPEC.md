# DVP 编写口径与双锚评判标准（RULE-COUNTING-SPEC）

> 定版：2026-12-03（用户裁定）。本文是「写多少算写够」的唯一口径；比对器（`scripts/dvp-round-comparison.mjs`）
> 与插件门禁（`dm_dvp_write_workbook` coverage、`dm_dvp_knowledge_capture` 差异集合同）都按本文实现。
> 口径不锁过程，只锁结果边界：怎么写不限制，写够与否机械判定。

## 1. 双锚评判标准

| 锚 | 时机 | 来源 | 用途 |
|---|---|---|---|
| **事前锚（应写清单 coverage manifest）** | 生成前产出 | 本项目方案/ALS 自身 + 统一规则集 | 生成门禁：写够没有（写簿前强制对账） |
| **事后锚（已交付 DVP）** | 轮末归因 | 已交付脱敏件 | 归因：差在哪、为什么；**永不进生成流程**（R4 教训） |

- 评判标准 = **锚点覆盖率**，不是绝对条数（条数跨项目不可比：EC 198 / FEC 353 / MR 45 / Dynamic 152 各页各项目都不同）。
- 已交付 DVP 的条数是「答案」，只做轮末对比；事前锚从项目自己的输入推导，与已交付件无关，不构成抄袭。

## 2. 「一条编写规则」的唯一化口径（三元组）

一条**编写规则** = 规则页中一个可独立执行的核查定义，以三元组唯一化：

```
（规则编号 id，检查变量 targetField/fieldOid，判定逻辑 logic/condition）
```

- 计数口径：三元组规范化后（去首尾空白、压缩连续空白、去重）非空才计 1；空行/表头/说明行/合并单元格行不计。
- 手工评审页（MR）没有结构化 logic：以（规则编号，表单 formName，报告描述 reportDescription）替代三元组。
- 比对器按三元组对齐两份工作簿：同键=matched；同编号不同内容=differing；仅一侧存在=baselineOnly（锚漏写）/generatedOnly（锚外写）。

> **2026-12-06 训练口径修订（R1 实证）**：交付模板里 `Unique ID` 由 DBD 事后分配（实测存在空、`NA`、单元格内多编号、跨侧编号体系不同），
> 自由文本列（`Logic`/`Condition`/`Report Description`）措辞非确定。若把两者纳入身份键，任何语义正确的生成件都会被判 0 命中，
> 度量失去训练信号。故训练轮对比身份键改为**结构化语义键**：字段页=表单OID.字段OID；EC=表单+目标字段+Query Type；
> MR=表单+目标字段；Dynamic=域/页名+字段+Type。自由文本只校验**是否填写**（未填写≠已填写），其措辞相似度单独观察、不计入 diffRate。
> 逐条原文比对仍可用于人工抽样复核，不作为训练门禁。

## 3. 规则三分层与归属

| 层 | 定义 | 归属 | 判定方法 |
|---|---|---|---|
| T1 统一规则 | 各项目语义等价出现的规则（缺失/日期逻辑/格式类固定模式） | **插件定义内置规则集**（coverage 锚点声明 pattern，插件确定性物化，不经模型判断） | ≥N 个已交付项目同语义出现 |
| T2 模式知识 | 可泛化经验（领域核查模式、ALS→EC 映射惯例） | 知识库（沉淀候选的唯一合法层） | 跨项目可复用但非必现 |
| T3 项目特定 | 本项目方案/ALS 内容直接决定 | 当轮读方案/ALS 生成 | 只在本项目出现；知识只给模式不给内容 |

## 4. 差异集 manifest（dvp-round-diff）——沉淀的唯一合法输入

产出：`scripts/dvp-round-comparison.mjs --baseline <已交付.xlsx> --generated <生成.xlsx> --round-id R2 --run-id <run> --out <dir> [--target 0.9] [--ledger <台账.xlsx>] [--log <训练记录.log>]`。
消费：`dm_dvp_knowledge_capture`（必带 directory+diffManifestPath；缺失/形状不符/零差异/attribution 不合/基线不是注册母本全部拒绝）。

- **差异百分比**：`matchRate = matched / (baselineRows + generatedRows - matched)`，`diffRate = 1 - matchRate`；默认目标 90%，低于目标退出码 1。
- **Excel 台账**（默认 `<out>/DVP-训练比对台账.xlsx`）：`轮次记录` 每轮追加一行（百分比/判定/摘要），`分页明细` 每轮每页追加一行；同一台账文件重复运行自动追加，不覆盖历史。
- **训练记录日志**（默认台账同目录 `training-record.log`）：每轮追加一行 JSON（轮次/runId/百分比/判定/台账路径），用于训练闭环留痕。

```jsonc
{
  "schemaVersion": 1,
  "kind": "dvp-round-diff",
  "roundId": "R2",                      // 必填
  "runId": "<本轮 run id>",              // 必填
  "baseline": { "path": "…", "sha256": "…" },   // sha256 必填（64 hex）
  "generated": { "path": "…", "sha256": "…" },
  "pages": [                            // 非空；page ∈ 四页枚举
    { "page": "EditChecks", "baselineRows": 198, "generatedRows": 197, "matched": 196, "differing": 1 }
  ],
  "attribution": {                      // 六键封闭；合计必须 == Σ pages.differing（每条差异都要归因）
    "t1": 0, "t2": 1, "t3": 0, "templateDrift": 0, "pluginDefect": 0, "unclassified": 0
  },
  "rulesRef": "…/round-R2-rules.ndjson",   // 可选：逐条差异明细（锚漏写/锚外写/逐字段差异）
  "rulesSha256": "…"
}
```

- **零差异拒绝沉淀**（CAPTURE_EMPTY_DIFF_REFUSED）：无差异无可沉淀；且 0 差异按 R4 教训须先走过程审计（对照已交付件读取足迹）排除抄袭。
- 归因四出口：t2→知识候选；t1→插件内置规则需求清单；templateDrift→模板注册表更新；pluginDefect→bug 清单；t3/unclassified→留档不沉淀。
- 比对器产出时 attribution 全量落 unclassified（机械自洽）；归因步骤（模型/操作者逐条裁定）再细化——capture 只校验合计一致。

## 5. 应写清单 manifest（dvp-coverage-manifest）——事前锚

产出：生成轮 ALS/方案消化阶段（锚点来自输入证据，带 ID）；`dm_dvp_coverage_plan` 校验/写出。
消费：`dm_dvp_write_workbook` 的 `documentJson.coverage`（内联对象或文件引用）；提供即强制对账。

```jsonc
{
  "schemaVersion": 1,
  "kind": "dvp-coverage-manifest",
  "roundId": "R2",
  "anchors": [
    {
      "anchorId": "ANC-001",
      "page": "EditChecks",            // EditChecks | FieldEditChecks | ManualReview | Dynamic
      "source": "ALS",                 // ALS | PROTOCOL | FORM_VISIT | UNIVERSAL
      "ref": "ALS-check-123",          // ALS 检查 id / 方案章节 / 矩阵格 / 统一规则模式 id
      "title": "AE 开始日期不得晚于结束日期",
      "pattern": {                     // 可选：T1 固定模式声明（声明了才被插件物化）
        "kind": "DATE_ORDER",          // MISSING_REQUIRED | DATE_ORDER | FUTURE_DATE | RANGE_NUMERIC
        "field": "AE.AE_STARTAT", "secondField": "AE.AE_ENDAT", "operator": "<="
      }
    }
  ]
}
```

- 规则行用 `anchorRef` 指向锚点 anchorId 参与对账（各规则区行均接受 anchorRef 键）；规则 `id == 锚点 ref` 亦可对上。
- **对账三分账**：锚漏写（清单有、簿上无）→执行缺陷，逐条进 notices；锚外写（簿上有、清单无）→过度生成/编造，需说明来源或剔除；漏锚（ALS 消化清单缺）→消化缺陷，由清单侧对账（锚点数 vs ALS 检查数）。
- **量级护栏**先于逐条对账：某页 `已写/锚点 < 50%` → `COVERAGE_GUARDRAIL_FAIL`，拒绝写盘。FreshC1 的「40 条 vs 300 条」式巨差第一秒被抓。
- 清单未声明锚点的页不对账（如实报 COVERAGE_NO_ANCHORS 提示，确认是有意不锚定还是漏锚）。

## 6. 轮末序列（缺陷 a 定稿口径）

```
生成 → 对比（本口径 §4）→ 逐条归因 → 判定落库（只有 t2 进候选）
  → 归档基准件+产物进台账（H-03，scripts/dvp-training-cleanup.mjs --close-round --baseline …）
  → 按 run manifest 清空工作区全部 AI 生成物
```

- 清理按「是否 AI 生成」划线（扩展名分类 + keep 清单），不按固定目录数；真实项目资料目录原样保留（列进 keep）。
- 归档失败（基准件缺失）时清理不执行——宁可停轮，不可丢基准（FreshC1 教训）。
- 跨轮资产物理隔离在工作区外：模板注册表、知识库、台账目录。

## 7. 模板注册表（缺陷 c）

- 模板不打包进插件（冻结快照会过期；升版要重登记）。平台侧版本化托管（`/templates/register` 操作者晋升），
  同指纹去重；插件 `templatePath` 缺省时自动解析**最新版**（pin 可固定/回退），显式 templatePath 仍可覆盖；
  每轮回执带 `registry.version + sha256` 模板指纹，归因时可剥离「模板版本漂移」。
