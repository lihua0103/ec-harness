# 知识检索基准报告（TC-SED-51 / NFR-01）

- 生成时间：2026-12-10T16:31:40.157Z
- 记录数：200（合成，固定 seed=20261210）
- 检索入口：KnowledgeService.search（FTS5_TRIGRAM（词长 <3 或含引号时降级作用域子串扫描））
- 判定：PASS（退出码 0）

## 1 命中 / 未命中分报

| 类别 | 样本数 | p50 (ms) | p95 (ms) | 最小 | 最大 | 召回 | 零结果率 | 排序正确率 | 唯一命中 top1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 命中 | 60 | 3.236 | 5.873 | 1.236 | 13.721 | 1 | 0.15 | 1 | 1 |
| 未命中 | 24 | 0.678 | 2.124 | 0.344 | 2.687 | 1 | 1 | 1 | N/A |

- 阈值：p50 ≤ 30 ms、p95 ≤ 120 ms（NFR-01）；命中集召回口径：返回页(limit=20)内属于期望命中集合的条数 / min(|期望集合|, 20) 的均值；1.0 表示一页被相关条目填满
- 未命中集召回口径：未命中集不适用集合召回；此字段记「正确判零率」（返回零结果的比例），与 zeroResultRate 同值
- 排序口径：返回页按 scope 细→粗（project→plugin→shared）单调不减；唯一命中用例另核 top1 是否为目标记录。
- 检索模式：命中 FTS5_TRIGRAM；未命中 FTS5_TRIGRAM

## 2 报告完整性（06 分册 TC-NFR-01）

| 度量项 | 值 |
| --- | --- |
| 数据分布 | scope 分布 project=67 / plugin=67 / shared=66；主题数 10（每记录 1 个 syn.topic.NNNN）；队列数 12（每队列 17 条）；状态全部 ACTIVE；租户 bench-org / 区域 region-alpha |
| 版本 | 0.1.0（@ec-clinical/platform-knowledge） |
| 硬件 | CPU: 11th Gen Intel(R) Core(TM) i7-1165G7 @ 2.80GHz × 8；内存: 34043187200 B；win32-x64 / Node v24.23.0 |
| 编码 | UTF-8（NFKC + toLocaleLowerCase，与 service.search 的分词口径一致） |
| 并发 | 请求 1；实际 SERIAL |
| 冷热缓存 | 首轮（round 0）视作冷：检索索引页尚未被查询预热 / 第 2 轮起视作热：同进程内索引页已缓存 |
| 重复次数 | 3（三次判定一致：true；墙钟波动 timingStable=true） |

## 3 逐轮读数

| 轮次 | 缓存 | 命中 p50 | 命中 p95 | 命中样本 | 未命中 p50 | 未命中 p95 | 未命中样本 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | cold | 3.042 | 5.55 | 20 | 0.645 | 1.016 | 8 |
| 1 | warm | 3.406 | 10.909 | 20 | 1.196 | 2.687 | 8 |
| 2 | warm | 2.916 | 5.512 | 20 | 0.4 | 0.678 | 8 |

- 一致性口径：consistent 只判「三次结果一致」（各轮阈值/召回/排序/零结果/top1 全过且相同）；墙钟分位数波动另记 timingStable 与 deltas，不参与 PASS/FAIL
- 第 0 轮判定：阈值全过=true，召回=1，排序=1，top1=1，未命中判零=1
- 第 1 轮判定：阈值全过=true，召回=1，排序=1，top1=1，未命中判零=1
- 第 2 轮判定：阈值全过=true，召回=1，排序=1，top1=1，未命中判零=1
- 墙钟波动 第 2 轮 hit.p50ms：3.406 → 2.916（Δ -0.49，容差 2，在容差内=true）
- 墙钟波动 第 2 轮 hit.p95ms：10.909 → 5.512（Δ -5.397，容差 5.455，在容差内=true）
- 墙钟波动 第 2 轮 miss.p50ms：1.196 → 0.4（Δ -0.796，容差 2，在容差内=true）
- 墙钟波动 第 2 轮 miss.p95ms：2.687 → 0.678（Δ -2.009，容差 4，在容差内=true）

## 4 宽口径观察项（不计入 NFR-01 分报与断言）

| 用例 | 查询 | 返回总数 | 页内条数 | 单次耗时 (ms) | 模式 |
| --- | --- | --- | --- | --- | --- |
| wide-topic-only | syn.topic.0007 | 20 | 20 | 7.091 | FTS5_TRIGRAM |
| wide-method-cohort | method alpha cohort11 | 13 | 13 | 8.734 | FTS5_TRIGRAM |
| wide-cjk | 合成记录 | 200 | 20 | 6.411 | FTS5_TRIGRAM |
| wide-signal | signalgrp0007 | 1 | 1 | 4.031 | FTS5_TRIGRAM |
| wide-topic-only | syn.topic.0007 | 20 | 20 | 12.249 | FTS5_TRIGRAM |
| wide-method-cohort | method alpha cohort11 | 13 | 13 | 5.83 | FTS5_TRIGRAM |
| wide-cjk | 合成记录 | 200 | 20 | 7.785 | FTS5_TRIGRAM |
| wide-signal | signalgrp0007 | 1 | 1 | 5.043 | FTS5_TRIGRAM |
| wide-topic-only | syn.topic.0007 | 20 | 20 | 3.74 | FTS5_TRIGRAM |
| wide-method-cohort | method alpha cohort11 | 13 | 13 | 8.844 | FTS5_TRIGRAM |
| wide-cjk | 合成记录 | 200 | 20 | 5.396 | FTS5_TRIGRAM |
| wide-signal | signalgrp0007 | 1 | 1 | 3.204 | FTS5_TRIGRAM |

单词全库命中的查询（如 CJK 单 token、全库共享的 signal/method 词）会命中全部或数千条记录，单次读数显著高于分报样本；
它们不是 TC-SED-51 的检索口径（该用例要求的是分报的 p50/p95），只作观察，不参与断言，也不得用来替代分报读数。

## 5 UNKNOWN 与限制

- pinned.readPinned/searchPinned.p50/p95：readPinned 走 Run 绑定快照（service.ts:1168）而 searchPinned 对快照逐条解码，复杂度 O(snapshot.records)：30 000 条下单次实测约 10 s 量级，不属于 NFR-01 的 FTS5 trigram 检索口径；本报告只测 service.search（service.ts:788）的 FTS5 路径，未测绑定快照路径的分位数。
- cache.osPageCacheCold：进程内无法清空操作系统页缓存；「冷」只指首轮（索引页尚未被检索预热），真实冷盘缓存读数拿不到。

## 6 断言

- PASS hit.p50<=30ms：期望 true，实际 true
- PASS hit.p95<=120ms：期望 true，实际 true
- PASS hit.samples>0：期望 true，实际 true
- PASS miss.p50<=30ms：期望 true，实际 true
- PASS miss.p95<=120ms：期望 true，实际 true
- PASS miss.samples>0：期望 true，实际 true
- PASS miss.zeroResultRate==1：期望 1，实际 1
- PASS miss.recall==1：期望 1，实际 1
- PASS hit.recall==1：期望 1，实际 1
- PASS hit.orderOkRate==1：期望 1，实际 1
- PASS hit.uniqueTop1Rate==1：期望 1，实际 1
- PASS consistent：期望 true，实际 true
- PASS dataset.records==requested：期望 200，实际 200
