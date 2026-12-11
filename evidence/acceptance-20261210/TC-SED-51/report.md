# 知识检索基准报告（TC-SED-51 / NFR-01）

- 生成时间：2026-12-10T16:32:22.919Z
- 记录数：30000（合成，固定 seed=20261210）
- 检索入口：KnowledgeService.search（FTS5_TRIGRAM（词长 <3 或含引号时降级作用域子串扫描））
- 判定：PASS（退出码 0）

## 1 命中 / 未命中分报

| 类别 | 样本数 | p50 (ms) | p95 (ms) | 最小 | 最大 | 召回 | 零结果率 | 排序正确率 | 唯一命中 top1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 命中 | 60 | 14.47 | 24.197 | 1.934 | 59.386 | 1 | 0 | 1 | 1 |
| 未命中 | 24 | 0.512 | 1.418 | 0.322 | 2.514 | 1 | 1 | 1 | N/A |

- 阈值：p50 ≤ 30 ms、p95 ≤ 120 ms（NFR-01）；命中集召回口径：返回页(limit=20)内属于期望命中集合的条数 / min(|期望集合|, 20) 的均值；1.0 表示一页被相关条目填满
- 未命中集召回口径：未命中集不适用集合召回；此字段记「正确判零率」（返回零结果的比例），与 zeroResultRate 同值
- 排序口径：返回页按 scope 细→粗（project→plugin→shared）单调不减；唯一命中用例另核 top1 是否为目标记录。
- 检索模式：命中 FTS5_TRIGRAM；未命中 FTS5_TRIGRAM

## 2 报告完整性（06 分册 TC-NFR-01）

| 度量项 | 值 |
| --- | --- |
| 数据分布 | scope 分布 project=10000 / plugin=10000 / shared=10000；主题数 500（每记录 1 个 syn.topic.NNNN）；队列数 12（每队列 2500 条）；状态全部 ACTIVE；租户 bench-org / 区域 region-alpha |
| 版本 | 0.1.0（@ec-clinical/platform-knowledge） |
| 硬件 | CPU: 11th Gen Intel(R) Core(TM) i7-1165G7 @ 2.80GHz × 8；内存: 34043187200 B；win32-x64 / Node v24.23.0 |
| 编码 | UTF-8（NFKC + toLocaleLowerCase，与 service.search 的分词口径一致） |
| 并发 | 请求 1；实际 SERIAL |
| 冷热缓存 | 首轮（round 0）视作冷：检索索引页尚未被查询预热 / 第 2 轮起视作热：同进程内索引页已缓存 |
| 重复次数 | 3（三次判定一致：true；墙钟波动 timingStable=true） |

## 3 逐轮读数

| 轮次 | 缓存 | 命中 p50 | 命中 p95 | 命中样本 | 未命中 p50 | 未命中 p95 | 未命中样本 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | cold | 12.046 | 20.88 | 20 | 0.336 | 0.598 | 8 |
| 1 | warm | 12.785 | 22.494 | 20 | 0.748 | 1.418 | 8 |
| 2 | warm | 16.097 | 31.17 | 20 | 0.512 | 2.514 | 8 |

- 一致性口径：consistent 只判「三次结果一致」（各轮阈值/召回/排序/零结果/top1 全过且相同）；墙钟分位数波动另记 timingStable 与 deltas，不参与 PASS/FAIL
- 第 0 轮判定：阈值全过=true，召回=1，排序=1，top1=1，未命中判零=1
- 第 1 轮判定：阈值全过=true，召回=1，排序=1，top1=1，未命中判零=1
- 第 2 轮判定：阈值全过=true，召回=1，排序=1，top1=1，未命中判零=1
- 墙钟波动 第 2 轮 hit.p50ms：12.785 → 16.097（Δ 3.312，容差 6.393，在容差内=true）
- 墙钟波动 第 2 轮 hit.p95ms：22.494 → 31.17（Δ 8.676，容差 11.247，在容差内=true）
- 墙钟波动 第 2 轮 miss.p50ms：0.748 → 0.512（Δ -0.236，容差 2，在容差内=true）
- 墙钟波动 第 2 轮 miss.p95ms：1.418 → 2.514（Δ 1.096，容差 4，在容差内=true）

## 4 宽口径观察项（不计入 NFR-01 分报与断言）

| 用例 | 查询 | 返回总数 | 页内条数 | 单次耗时 (ms) | 模式 |
| --- | --- | --- | --- | --- | --- |
| wide-topic-only | syn.topic.0007 | 60 | 20 | 42.408 | FTS5_TRIGRAM |
| wide-method-cohort | method alpha cohort11 | 2500 | 20 | 97.284 | FTS5_TRIGRAM |
| wide-cjk | 合成记录 | 30000 | 20 | 733.94 | FTS5_TRIGRAM |
| wide-signal | signalgrp0007 | 30 | 20 | 21.799 | FTS5_TRIGRAM |
| wide-topic-only | syn.topic.0007 | 60 | 20 | 51.627 | FTS5_TRIGRAM |
| wide-method-cohort | method alpha cohort11 | 2500 | 20 | 93.477 | FTS5_TRIGRAM |
| wide-cjk | 合成记录 | 30000 | 20 | 824.878 | FTS5_TRIGRAM |
| wide-signal | signalgrp0007 | 30 | 20 | 20.023 | FTS5_TRIGRAM |
| wide-topic-only | syn.topic.0007 | 60 | 20 | 62.111 | FTS5_TRIGRAM |
| wide-method-cohort | method alpha cohort11 | 2500 | 20 | 103.365 | FTS5_TRIGRAM |
| wide-cjk | 合成记录 | 30000 | 20 | 841.865 | FTS5_TRIGRAM |
| wide-signal | signalgrp0007 | 30 | 20 | 30.273 | FTS5_TRIGRAM |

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
- PASS dataset.records==requested：期望 30000，实际 30000
