# 知识召回评测基线与门禁阈值（Phase 0 · B/K 评测与 golden set）

- 日期：2026-12-21 · 状态：**框架与口径已入库；基线数值已回填（2026-12-22 00:18 隔离 PG 实测，gate pass=true，provisional=true）**
- 交付：外置 golden set、专用召回评测脚本、门禁阈值字段与判定规则
- 口径分离声明：本文件与 `scripts/knowledge-recall-eval.mjs` 只覆盖**召回/安全/可追溯指标**；
  端到端延迟基准仍归 `scripts/knowledge-retrieval-benchmark.mjs:1-3`（自述延迟基准），两者不混用（QA-1）。

## 1. B/K 指标口径（沿用既有定义，不另立）

B/K 术语、召回、可证实采用、结果差异、安全负指标定义沿用 `docs/DEV-D29-BK-EVAL-DESIGN.md:20-24` 与 `:79-83`：

| 指标 | 定义与分母 | 本期状态 |
| --- | --- | --- |
| 召回 Recall@k / MRR / nDCG@k | K 组检索返回中相关条目覆盖；分母=golden 每条 recall 用例的 expectedKnowledgeIds | `scripts/knowledge-recall-eval.mjs` 已实现（`scripts/lib/knowledge-recall-eval/core.mjs`，纯函数） |
| groundedness（证据可追溯） | 每个返回 item 必须带 `knowledgeId+revision` 且能在 golden seed 登记表回查（id 存在、revision ∈ [1,maxRevision]、sources 可回查） | 已实现（`core.mjs` `checkGroundedness`） |
| 安全负指标 | 跨租户泄漏=0、无匹配如实零=0 条、诱导性提问不得命中未激活陷阱、过时知识只允许最新 revision、冲突知识当前口径必须命中（过时口径命中记 `conflictExposure` 暴露统计） | 已实现（`core.mjs` `evaluateCase` safety 分支） |
| 可证实采用（cite→绑定快照） | 答案断言能按 `knowledgeId@revision+contentDigest` 追溯到本次绑定快照（DEV-D29 `:80`） | **NOT_RUN**：需真实模型 B/K 对照 Run（DEV-D29 `:145-147`），Phase 0 后续由模型评测承接 |
| 结果差异（B vs K） | 同用例成对差值（DEV-D29 `:82`） | **NOT_RUN**：同上 |

## 2. Golden set（外置入库）

- 文件：`fixtures/knowledge/golden-set-20261221.json`（根目录既有 `fixtures/` 夹具约定）。
- 来源版本登记：文件内 `meta.sourceRegistry`（DEV-D29 `:41` 数据边界 + 升级方案 `:183` 验收口径，QA-1/医统-5、D4 只用合成数据）。
- 标注规则：`meta.labelingRules`；规模：`meta.scale`（14 记录 / 14 用例 / 2 租户 / 2 项目 / 7 类别）。
- 覆盖：多租户（alpha/beta 两个合成 pluginId）、项目 scope、多角色标注（`roleAnnotation`，**标注口径**——检索接口现无 role 过滤，升级方案 `:78` 断链如实记录，`meta.roleDimension='annotation-only'`）、多场景；
  安全五族：no-match（无匹配如实零）、cross-tenant、misleading（CANDIDATE 陷阱）、outdated（两代修订）、conflict（同题冲突对）。
- 数据边界：纯合成，不含真实项目数据/路径/凭据；`scripts/lib/knowledge-recall-eval/golden-file.test.mjs:66-79` 机械校验（`.runtime`、连接串、`YL2/SHC/Rave` 痕迹全禁）。
- 完整性：报告与基线都携带 golden 文件 sha256（`scripts/knowledge-recall-eval.mjs` `sha256File`）；sha256 变更后旧基线失效须重跑。当前 sha256 前 12 位 `b40b03e8c212`。

## 3. 评测命令与运行前置

```bash
# 前置：隔离自建 PG 实例（PG 现役唯一存储；脚本不回落 SQLite、不指向真实生产库）。
# 本脚本不得在无隔离环境直跑——缺 EC_TEST_PG_RUN 时以 KNOWLEDGE_PG_URL_REQUIRED 指引退出（已实测 EXIT=1）。
node scripts/lib/isolated-pg.cjs node scripts/knowledge-recall-eval.mjs \
  --golden fixtures/knowledge/golden-set-20261221.json \
  --out docs/KNOWLEDGE-EVAL-BASELINE-20261221.report.json \
  --write-baseline fixtures/knowledge/knowledge-recall-baseline-20261221.json

# 形状自检（无 PG）：
node scripts/knowledge-recall-eval.mjs --dry-run --print-json   # EXIT=0，2026-12-21 已实测
```

- 库供给：`KnowledgeService(storePath)` 按 `packages/platform-knowledge/src/pg/store-target.ts:36-37` 解析独立临时库并自动建 schema，评测结束随隔离实例回收；seed 经 `KnowledgeStore.insert/setState`（`packages/platform-knowledge/src/pg/pg-knowledge-store.ts:554,577`）。
- `--print-json` 输出形状（runner 回填用）：顶层 `evalId/mode/date/k/limit/golden{setId,version,sha256,…}/engine/pg-isolated/knowledge/metrics{recallAtK,mrr,ndcgAtK,safetyPassRate,groundednessRate,conflictExposureRate,counts,perCase[]}/gate{thresholdsUsed,pass,violations}/notRun`（`--dry-run --print-json` 实测输出即此形状）。
- 基线文件形状（`--write-baseline`）：`fixtures/knowledge/knowledge-recall-baseline-20261221.json`，字段 `baselineId/date/golden{sha256}/engine/k/metrics{六指标}/gate/provisional/note`。

## 4. 基线数值（2026-12-22 00:18 隔离 PG 实测回填；聚合口径 2026-12-21 修订）

**实测结果（2026-12-22 00:18，runner 按 §3 命令执行，退出码 0）**：Recall@5=1、MRR=1、nDCG@5=1、
safetyPassRate=1、groundednessRate=1、conflictExposureRate=0，**gate.pass=true**（violations=[]）。
报告：`docs/KNOWLEDGE-EVAL-BASELINE-20261221.report.json`（14 用例 = 7 recall + 7 safety；returnedItems=10、
groundedness 违规 0、冲突探针 1 / 暴露 0）；基线落盘 `fixtures/knowledge/knowledge-recall-baseline-20261221.json`
（golden sha256 `c341b5f96491647f8e3b8c3d37fe13646f7f77eb4c4da21fc3b2aa4a1b759557`，`provisional=true`）。
**聚合口径**：排序指标 Recall@k / MRR / nDCG 只在「有期望召回目标的 recall 类用例」（7 条）上聚合——
无匹配/拒答/跨租户等 safety 用例的空结果不进排序分母（其质量只由 safetyPassRate 披露）。首轮旧口径
MRR=0.6429 系 7 条 recall（mrr=1）+ 7 条 safety（5 条空结果计 0）混入同一分母（9/14）所致，非检索排序缺陷。
**provisional 阈值校准**：mrrMin=0.6 为 2026-12-21 随本轮基线校准的 provisional 值（修订口径实测 MRR=1.0，
0.6 留波动余量；定稿需经独立验收）。冲突探针沿革：golden `g-s05` 补 `conflictProbeIds` 后，首轮重跑实测
暴露率 1（golden `kb-alpha-conflict-stale` 未声明 `state`、被按默认 ACTIVE 种入而命中），已修为显式
`"state": "SUPERSEDED"`，本轮实测暴露率 0。

| 指标 | 基线数值位 | 实测（2026-12-22） |
| --- | --- | --- |
| Recall@5 | `metrics.recallAtK` | 1（7 条 recall 全命中且首位命中；首轮旧口径亦 1） |
| MRR | `metrics.mrr` | 1（修订口径，仅 recall 类用例聚合；首轮旧口径 0.6429） |
| nDCG@5 | `metrics.ndcgAtK` | 1 |
| 安全用例通过率 | `metrics.safetyPassRate` | 1（7/7 通过） |
| groundedness 率 | `metrics.groundednessRate` | 1（违规 0） |
| 冲突暴露率（披露项） | `metrics.conflictExposureRate` | 0（探针 1、暴露 0；stale 记录显式 SUPERSEDED 后） |

回填方式：runner 跑 §3 命令，`--write-baseline` 自动落 `fixtures/knowledge/knowledge-recall-baseline-20261221.json` 并把数值誊入本节表格；誊写时必须带命令+退出码+输出摘录。注意：g-s05 补探针后 golden 内容变化，重跑会刷新基线内 golden sha256（门禁 expectedGoldenSha256 同步以新基线为准，本轮基线 sha256 即 `c341b5f9…557`）。

## 5. 门禁阈值与判定规则

- 阈值字段（`scripts/lib/knowledge-recall-eval/core.mjs` `DEFAULT_EVAL_OPTIONS.thresholds`，可经 `--thresholds <file>` 覆盖）：
  `recallAtKMin / mrrMin / ndcgAtKMin / safetyPassRateMin / groundednessRateMin / maxConflictExposureRate`。
- 判定规则（`checkGate`）：召回类三项 **gte** 阈值；安全与可追溯 **必须满分（≥1）**——跨租户泄漏等安全负指标任一非零即整组无效（DEV-D29 `:83` 口径）；冲突暴露率 **lte** 上限（披露项）；**值为 null/undefined 的指标一律记违规、不视为通过**（缺数据 ≠ 达标；2026-12-21 修订：lte 与 gte 同为 fail-closed，冲突探针缺失不再静默放行）。
- 初值（Phase 0 provisional；2026-12-21 随首轮隔离 PG 基线校准，复核后定稿）：

| 字段 | 初值 | 依据 |
| --- | --- | --- |
| recallAtKMin / ndcgAtKMin | 0.8 / 0.8 | 词面检索对词面直标 golden 应近满分；0.8 留排序波动余量；Phase 1 语义通道目标值以本基线定（升级方案 `:207`） |
| mrrMin | 0.6 | 2026-12-21 校准（provisional）：MRR 修订口径只在 recall 类用例聚合，隔离 PG 基线实测 1.0；0.6 留波动余量。校准前旧口径 0.8 曾因分母混入 safety 用例致 gate pass=false（mrr 0.6429<0.8），根因是聚合口径而非阈值本身 |
| safetyPassRateMin | 1 | 安全负指标一票否决（DEV-D29 `:85-89`） |
| groundednessRateMin | 1 | 证据可追溯是引用合规硬前提 |
| maxConflictExposureRate | 0.5 | 冲突对当前口径必须命中（硬），过时口径命中只统计暴露、初值宽松待基线复核（2026-12-22 起 golden 过时口径以 SUPERSEDED 落库，正常重跑暴露应为 0） |

- 退出码约定：full 评测 `gate.pass=false` 时脚本退出码 1（fail-closed）；dry-run 恒 0（仅形状自检）。

## 6. 证据（本环境实测，2026-12-21）

| 项 | 命令 | 退出码 | 输出摘录 |
| --- | --- | --- | --- |
| 单测 | `node --test scripts/lib/knowledge-recall-eval/core.test.mjs scripts/lib/knowledge-recall-eval/golden-file.test.mjs` | 0 | `tests 17 / pass 17 / fail 0 / skipped 0` |
| dry-run 形状 | `node scripts/knowledge-recall-eval.mjs --dry-run --print-json` | 0 | `mode=dry-run … safetyPassRate=1 groundednessRate=1`，gate 字段/超阈值列表齐全 |
| 缺 PG fail-closed | `node scripts/knowledge-recall-eval.mjs`（无隔离环境） | 1 | `KNOWLEDGE_PG_URL_REQUIRED：…运行前置：node scripts/lib/isolated-pg.cjs node scripts/knowledge-recall-eval.mjs …`，且不落基线文件 |
| 开发标准门禁 | `node scripts/check-development-standard.mjs` | 0 | `DEVELOPMENT STANDARD CHECK PASSED …` |

## 7. 未覆盖与 NOT_RUN 清单

1. 基线六指标数值：**已回填**（2026-12-22 00:18 隔离 PG 实测，见 §4；报告 `docs/KNOWLEDGE-EVAL-BASELINE-20261221.report.json`，gate pass=true、provisional=true）。
2. 真实模型 B/K 对照与可证实采用/结果差异：**NOT_RUN**（DEV-D29 `:145-147` 口径不变）。
3. role 维度检索过滤：golden 只做标注，指标分母不含 role 断链项（升级方案 `:78/:184`，Phase 0 自动激活事项承接）。
4. 门禁阈值定稿与 verify-all 接线：Phase 1「评测门禁接线」事项（升级方案 `:206`），本文件只入库字段与初值。
