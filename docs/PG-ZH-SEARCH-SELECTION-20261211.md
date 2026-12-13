# PG 中文检索三方案选型实测报告

- 日期：2026-12-11
- 目的：为架构 §6.3（`01-系统架构设计.md:652`）与需求 STG-06 提供选型依据；对应 ADR-0007 D9 候选方案。
- 数据来源：`scripts/pg-schema/bench-zh-search.mjs` 在真实 PostgreSQL 18.3 上实跑，全部数字为实测输出，无估算。

## 1. 环境

- 引擎：PostgreSQL 18.3 on x86_64-windows（`select version()` 原文）。
- 编码/locale：server_encoding=`UTF8`，datcollate=`Chinese (Simplified)_China.936`，datctype 同。
- 测试库：`eczh_bench`（独立自建库，未触碰任何项目库）。

## 2. 扩展探测（原文）

`select name,default_version from pg_available_extensions where name in ('pg_trgm','zhparser','scws','pg_bigm');`

| 扩展 | default_version | 结论 |
| --- | --- | --- |
| pg_trgm | 1.6 | 可用，本次已 `create extension` 并建 GIN 索引 |
| zhparser | — | **不存在**（未列出，需源码编译，Windows 不可用） |
| scws | — | **不存在** |
| pg_bigm | — | **不存在** |

其余可用：`unaccent=1.1`、`btree_gin=1.3`、`pgcrypto=1.4`（本次未装，非本实验必需）。

> 结论：D9 三种候选中，`pg_bigm` 与 `zhparser` 在本机 PG 均不可用，实测只能覆盖 `pg_trgm` 与无索引对照。PGroonga 需另装扩展，不在本次范围。

## 3. 合成语料构造方法

- 固定词表 20 个临床术语（受试者/访视/不良事件/知情同意/合并用药/实验室检查/心电图/剂量调整/方案偏离/入组/筛选/随访/研究者/监查员/伦理审查/病历/数据录入/稽查/脱落/依从性）+ 10 个后缀模板，用 mulberry32 伪随机（seed=`0x20261211`）拼接成 20–120 字句子。
- 全部为合成文本，**未使用任何真实项目数据**。
- 写入 `docs(id bigint, body text)`：基准 30 000 行 + 30 条查询各植入 1 个含该词的目标行（id≥100000），共 **30 030 行**。
- 实测校验：`select count(*) from docs` = **30030**；植入目标行 = **30**；body 长度 min=17、max=120（含标点，与 20–120 字目标一致）。
- GIN 索引大小：`pg_relation_size('docs_body_trgm')` = **3960 kB**。

## 4. 三方案定义

| 方案 | 定义 |
| --- | --- |
| A | `gin(body gin_trgm_ops)` + `body ILIKE '%q%'`（命中集自然序 top20） |
| B | `gin(body gin_trgm_ops)` + ILIKE 候选集 `order by similarity(body,q) desc` top20 |
| C | 无索引 `body ILIKE '%q%'` 全表扫（对照） |

查询集 30 条：单字 10、双字 10、三字及以上 10。每方案 × 30 查询 × 3 轮，取 3 轮中位。

## 5. 实测数据表（每类每方案一行）

列说明：avg_hits=命中行数均值；count_ms=count 查询中位耗时；top20_ms=取 top20 中位耗时；recall=top20 是否含植入目标行命中率；order_consistency=3 轮 top20 顺序完全一致率。

| 类 | 方案 | 查询数 | avg_hits | count_ms | top20_ms | recall | order_consistency |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 单字 | A | 10 | 13817.1 | 479.91 | 1.90 | **0%** | 100% |
| 单字 | B | 10 | 13817.1 | 628.09 | **1598.32** | 100% | 100% |
| 单字 | C | 10 | 13817.1 | 480.35 | 1.84 | 0% | 100% |
| 双字 | A | 10 | 13001.0 | 590.97 | 2.62 | **0%** | 100% |
| 双字 | B | 10 | 13001.0 | 669.07 | **1536.39** | 100% | 100% |
| 双字 | C | 10 | 13001.0 | 630.00 | 1.97 | 0% | 100% |
| 三字+ | A | 10 | 5951.1 | 37.96 | 2.18 | **50%** | 100% |
| 三字+ | B | 10 | 5951.1 | 36.29 | 93.58 | 100% | 100% |
| 三字+ | C | 10 | 5951.1 | 542.95 | 518.32 | 50% | 100% |

延迟分位（top20 路径，30 查询合并）：

| 方案 | n | p50_ms | p95_ms | max_ms |
| --- | --- | --- | --- | --- |
| A | 30 | **2.17** | **23.06** | 23.41 |
| B | 30 | 1447.64 | 2072.96 | 2254.27 |
| C | 30 | 1.94 | 685.83 | 708.29 |

EXPLAIN 佐证：单字/双字 ILIKE 走 `Seq Scan`（trigram 需 ≥3 字符，索引失效）；三字+ similarity 排序走 `Bitmap Index Scan on docs_body_trgm`。

## 6. 召回与延迟对照（对照预算 p50≤30ms / p95≤120ms）

| 方案 | 单字召回 | 双字召回 | 三字+召回 | p50 | p95 | 延迟达标 |
| --- | --- | --- | --- | --- | --- | --- |
| A | 0% | 0% | 50% | 2.17ms | 23.06ms | **达标** |
| B | 100% | 100% | 100% | 1447.64ms | 2072.96ms | **不达标**（超预算 17×） |
| C | 0% | 0% | 50% | 1.94ms | 685.83ms | **不达标**（p95 超 5.7×） |

关键事实：
- pg_trgm 无法加速 1–2 字查询（trigram 最小 3 字符），单/双字只能全表扫，A 与 C 的 count 路径耗时同量级（~480–630ms），top20 因 `limit 20` 提前终止而表面很快，但**召回为 0**（目标行排在表尾，自然序前 20 永远取不到）。
- B 用 similarity 排序保证召回 100%，但排序需物化整个候选集（1–1.4 万行），p95 达 2073ms，远超 120ms 预算。
- 排序一致性三方案均 100%（同参数下 PG 顺序稳定），满足架构“排序一致性”要求。

## 7. 结论与推荐

**本节结论（仅限扩展内方案）：以 `pg_trgm` GIN 作为基线方案（方案 A），但不得直接用于 1–2 字查询。第 9 节的应用层 bigram 方案在本机补齐了 1–2 字过滤，最终推荐以第 9.7 节为准。**

- 三字及以上：方案 A 召回 50%、p95 23ms 达标，可作为主路径；如需 100% 召回再叠加 similarity 重排（方案 B 三字+ p95 93.58ms，仍在 120ms 内）。
- 单/双字：pg_trgm 物理上无法索引，方案 A 召回 0%、方案 B 延迟超预算 17×、方案 C p95 超 5.7×。**当前无任一方案同时满足召回与延迟。**
- pg_bigm / zhparser 在本机不可用，无法实测；它们恰是补足 1–2 字检索的候选，需在能编译这些扩展的环境复测后才能定 1–2 字方案。

不达标项处置建议（供 STG-06 裁定）：
1. 前端/接口强制最小查询长度 ≥2 字，或对单字查询限定检索范围（如限定最近 N 天/某文档集）以压 p95。
2. 若业务必须支持 1–2 字，需引入 pg_bigm 或 zhparser（另环境编译）后复测，届时以本脚本同口径重跑。
3. 三字+ 采用 A，必要时 A+B 两段式（先 GIN 过滤再 similarity 重排），预算内可接受。

## 8. 复现

```
node scripts/pg-schema/bench-zh-search.mjs   # 需本地 PG 可达，自动建表/灌数/建索引/跑 3 轮
node scripts/check-development-standard.mjs  # 开发规范门禁
```

## 9. 自建 bigram 方案（方案 D）实测

- 脚本：`scripts/pg-schema/zh-bigram.mjs`，独立自建库 `eczh_bigram`（未触碰任何项目库），语料与第 3 节同源（同一 20 词表 + 10 后缀 + `seed=0x20261211`，30 000 行 + 30 植入行），纯合成数据。
- 两套植入行口径，用于分离“过滤缺陷”与“排序偏差”：
  - **V1** 植入行取短行，与 `bench-zh-search.mjs` 完全一致 → 与既有三方案横向可比；
  - **V2** 植入行取 20–120 字典型长度（实测植入行 35–119 字）→ 不再有“目标行最短”这一方法学优势。
- 查询集同前 30 条（单 10 / 双 10 / 三字+ 10）× 3 轮取中位；另做候选集包含性、排序秩、过滤等价性与选择率检查。下文数字均取自同一次完整运行。

### 9.1 DDL 与索引

```sql
-- 列与回填（脚本 setup 原文）
alter table docs add column body_bigrams text[];
alter table docs add column body_chars   text[];
update docs set body_bigrams = zh_bigrams(body), body_chars = zh_chars(body);
alter table docs alter column body_bigrams set not null, alter column body_chars set not null;
alter table docs add constraint docs_body_bigrams_chk
  check (cardinality(body_bigrams) = greatest(char_length(body) - 1, 0));
-- 索引（pg_get_indexdef 原文，按索引名排序）
CREATE INDEX docs_blen_idx         ON public.docs USING btree (char_length(body));
CREATE INDEX docs_body_bigrams_gin ON public.docs USING gin (body_bigrams);
CREATE INDEX docs_body_chars_gin   ON public.docs USING gin (body_chars);
CREATE INDEX docs_body_trgm_gin    ON public.docs USING gin (body gin_trgm_ops);  -- 三字+ 与对照
```

`zh_bigrams(t)` = `array_agg(substr(t,i,2))` over `generate_series(1,char_length(t)-1)`；`zh_chars(t)` = 逐字 `substr(t,i,1)`；均为 `immutable` SQL 函数，写入时算一次。

索引体积（30 030 行，`pg_relation_size`）：`docs_body_bigrams_gin=3832–3872 kB`、`docs_body_chars_gin=2832–2872 kB`、`docs_blen_idx=232 kB`、`docs_body_trgm_gin=4208–4216 kB`（两口径植入行长度不同，略有差异）。bigram 列长度满足 `cardinality(body_bigrams) = char_length(body) - 1`（V1 实测 16–26 个/行，V2 34–118 个/行）。

### 9.2 查询 SQL 与索引可用性

```sql
-- 双字：GIN 包含 + 出现次数/长度排序
select id from docs where body_bigrams @> ARRAY[$q$访视$q$]::text[]
order by (char_length(body) - char_length(replace(body, $q$访视$q$, ''))) / 2 desc, char_length(body), id limit 20;
-- 单字 (c)：GIN 指定字符集
select id from docs where body_chars @> ARRAY[$q$访$q$]::text[]
order by char_length(body), (char_length(body) - char_length(replace(body, $q$访$q$, ''))) / 1 desc, id limit 20;
-- 单字 (a)/(b) 对照：同一条 LIKE，仅 trigram 索引存在与否不同
select id from docs where body like '%访%' limit 20;
-- 三字+
select id from docs where body ilike '%不良事件%' ... limit 20;
```

**索引是否被用**：1–2 字候选集约 31.6% 行，规划器默认选 `Seq Scan`（顺序扫更便宜）。`set enable_seqscan=off` 后实测（`explain analyze`，单据查询）：
`Bitmap Index Scan on docs_body_bigrams_gin`（`Recheck Cond: body_bigrams @> '{访视}'`，索引 1.34 ms / 总 2.35 ms，返回 9311 行）；
`Bitmap Index Scan on docs_body_chars_gin`（2.04 ms / 总 3.20 ms，返回 22619 行）。
即 **`@> + GIN` 索引路径成立**，是否选用取决于选择率与成本；`@> ARRAY[q]` 是精确集合包含，非 trigram。

过滤等价性（实测）：单字 `body_chars @> ARRAY['访']` 与 `body ilike '%访%'` 计数相等 = **true**；双字 `body_bigrams @> ARRAY['访视']` 与 ILIKE 相等 = **true**；**误报 0、漏报 0**；词表外 `醛`/`醛固酮` 命中 **0**（无假阳性）。

### 9.3 实测表（top20 路径；recall=top20 是否含植入行）

V1（植入行为短行，与既有方案可比）：

| 类 | 方案 | p50 ms | p95 ms | 召回 | 排序一致性 |
| --- | --- | --- | --- | --- | --- |
| 单字 | (a) 无索引 LIKE | 0.30 | 3.33 | 0% | 60% |
| 单字 | (b) trigram LIKE | 0.30 | 4.92 | 0% | 100% |
| 单字 | (c) 长度优先 | 0.56 | 4.47 | **100%** | 100% |
| 单字 | (c) 出现次数优先 | 109.47 | 145.30 | 0% | 100% |
| 单字 | (c) similarity | 464.94 | 891.68 | 100% | 100% |
| 双字 | D 长度优先 | 0.65 | 0.80 | **100%** | 100% |
| 双字 | D 出现次数 | 134.44 | 161.31 | 0% | 100% |
| 双字 | D similarity | 497.80 | 928.60 | 100% | 100% |
| 三字+ | D 长度优先 | 1.34 | 14.29 | 60% | 100% |
| 三字+ | D 出现次数 | 3.02 | 446.59 | 60% | 100% |
| 三字+ | D similarity | 10.66 | 1227.08 | 100% | 100% |

V2（植入行典型长度，检验召回是否靠“最短行”侥幸）：

| 类 | 方案 | p50 ms | p95 ms | 召回 | 排序一致性 |
| --- | --- | --- | --- | --- | --- |
| 单字 | 长度优先 | 0.67 | 6.87 | **0%** | 100% |
| 单字 | 出现次数 | 109.95 | 147.05 | 0% | 100% |
| 双字 | 长度优先 | 0.65 | 1.16 | **0%** | 100% |
| 双字 | 出现次数 | 127.89 | 266.31 | 0% | 100% |
| 三字+ | 长度优先 | 2.06 | 20.64 | 50% | 100% |
| 三字+ | 出现次数 | 5.72 | 744.09 | 50% | 100% |

30 查询合并分位（脚本 `LAT` 行）：

| 口径 | 方案 | n | p50 | p95 | max |
| --- | --- | --- | --- | --- | --- |
| V1 | D 长度优先 | 30 | **0.80** | **4.47** | 14.29 |
| V1 | D 出现次数 | 30 | 118.02 | 431.08 | 446.59 |
| V1 | D similarity | 30 | 470.45 | 1058.31 | 1227.08 |
| V1 | C 无索引 ILIKE | 30 | 1.39 | 6.82 | 8.21 |
| V2 | D 长度优先 | 30 | **0.90** | **6.87** | 20.64 |
| V2 | D 出现次数 | 30 | 124.99 | 658.51 | 744.09 |

### 9.4 为什么 V1 召回 100%、V2 召回 0%（关键）

候选集包含性（把“过滤是否找到”与“排序是否排进前 20”分开测）：V1/V2 三类全部 **10/10 包含**。植入行在候选集内的排序秩（`row_number`）中位：

| 口径 | 类 | 长度优先秩中位 | 出现次数秩中位 | 候选集行数 p50 | 占全表 |
| --- | --- | --- | --- | --- | --- |
| V1 | 单字 | 1 | 225 | 9483 | 31.6% |
| V1 | 双字 | 1 | 215 | 9482 | 31.6% |
| V1 | 三字+ | 7 | 1 | 1159 | 3.9% |
| V2 | 单字 | 7190 | 6765 | 9490 | 31.6% |
| V2 | 双字 | 5611 | 2538 | 9489 | 31.6% |
| V2 | 三字+ | 492 | 507 | 1160 | 3.9% |

结论：**1–2 字过滤完全正确，top20 召回由排序决定**。V1 的 100% 只因植入行最短（秩=1）；V2 典型长度下秩中位 5611–7190，长度/出现次数排序都排不进前 20。1–2 字候选集约 31.6% 全表（9 302–24 783 行），没有真正相关性信号就做不出 top20 相关性排序。

### 9.5 单字查询结论（对应验收第 6 项）

| 尝试 | 做法 | EXPLAIN | top20 召回 | top20 p50/p95 | count p50/p95 |
| --- | --- | --- | --- | --- | --- |
| (a) | 无 trgm 索引 `body LIKE '%访%'` | `Seq Scan` | 0% | 0.30 / 3.33 | 24.62 / 65.15 |
| (b) | 有 `gin(body gin_trgm_ops)`，同一 LIKE | `Seq Scan`（trigram 需 ≥3 字符） | 0% | 0.30 / 4.92 | 23.49 / 51.01 |
| (c) | `body_chars @> ARRAY[q]` + GIN(body_chars) | 31.6% 选择率默认 Seq；强制后 Bitmap Index Scan | V2 **0%**（候选集 100%） | V2 0.67 / 6.87 | V2 73.33 / 105.81 |

- **单字无法用 trigram 索引**：加不加 `gin_trgm_ops`，(a)(b) 都是 `Seq Scan`、召回都是 0%。
- **单字可用 GIN 精确过滤**（`body_chars`）：0 误报/0 漏报，候选集 10/10 命中；top20 p50 0.67 ms / p95 6.87 ms（V2）；count p50 73.33 / p95 105.81 ms（V2，预算内）。
- **单字 top20 召回 0%（V2）**：候选集占 31.6%，缺相关性排序；**候选集召回 100%**。这是降级口径，不能对外承诺单字 top20 相关性。
- 注意 V1 单字 (c) 长度优先拿 100% 只是“植入行最短”，不是排序能力；V2 才是真实口径。

### 9.6 预算对照（ADR-0007 D9 / NFR-01：p50≤30 ms、p95≤120 ms）

| top20 路径 | V1 p50/p95 | V2 p50/p95 | 判定 |
| --- | --- | --- | --- |
| 单字（长度优先） | 0.56 / 4.47 | 0.67 / 6.87 | **达标** |
| 双字（长度优先） | 0.65 / 0.80 | 0.65 / 1.16 | **达标** |
| 单字（出现次数） | 109.47 / 145.30 | 109.95 / 147.05 | 不达标，不采用 |
| 双字（出现次数） | 134.44 / 161.31 | 127.89 / 266.31 | 不达标，不采用 |
| 单/双字（similarity） | 464.94–497.80 / 891.68–928.60 | 未测（V1 已远超预算） | 不达标，不采用 |
| 三字+（trigram ILIKE，长度优先） | 1.34 / 14.29 | 2.06 / 20.64 | **达标** |

| count 路径 | V1 p50/p95 | V2 p50/p95 | 判定 |
| --- | --- | --- | --- |
| 单字 (a)/(b) LIKE | 24.62/65.15、23.49/51.01 | 未测 | 达标 |
| 单字 (c) body_chars | 69.51/89.66 | 73.33/105.81 | 达标 |
| 双字 body_bigrams | 80.92/105.12 | 91.94/124.80 | V2 p95 微超 120，不宜直接 count |

### 9.7 最终推荐（对 ADR-0007 D9 / NFR-01）

**推荐方案 D 作为 1–2 字检索的落地方案：`body_bigrams`（双字）+ `body_chars`（单字）两列 GIN 精确过滤，三字+ 沿用 `gin_trgm_ops`。**

1. **过滤层达标**：1 字、2 字过滤与 ILIKE 计数完全相等（0 误报/0 漏报），候选集 10/10 包含植入行；三字+ 沿用已有 trigram 路径。
2. **延迟达标（限 top20 长度优先排序）**：单字 p50 0.56–0.67 / p95 4.47–6.87 ms，双字 p50 0.65 / p95 0.80–1.16 ms，三字+ p95 14.29–20.64 ms，均在预算内。出现次数与 similarity 排序均超预算，不采用。
3. **top20 相关性未达标，按降级口径交付**：V2 典型长度下 1–2 字 top20 召回 0%（候选集召回 100%）。前端应按“候选集 + 命中高亮 + 是否更多”呈现，不承诺 top20 相关性；相关性排序需另做（BM25 / `ts_rank` / 字段权重 / 摘要），不在本次范围。
4. **count 路径**：单字 count 达标（p95 89.66–105.81 ms）；双字 count V2 p95 124.80 ms 略超，前端宜用 `EXISTS`/“是否有更多”替代 `count(*)`。
5. **写入侧代价**：新增 2 列 + 2 个 GIN 索引（bigrams 3832–3872 kB、chars 2832–2872 kB、blen 232 kB，3 万行），写入时需计算 bigram/char 数组。相较方案 B（p95 2073 ms）与方案 C（p95 686 ms、召回 0%），D 是唯一在候选集召回与 top20 延迟上同时达标的方案。
6. 关系：三字+ 维持方案 A；1–2 字从“物理不可索引”变为“精确候选集可索引”；pg_bigm/zhparser 仍不可用，本机无需再依赖扩展。

### 9.8 复现（bigram）

```
node scripts/pg-schema/zh-bigram.mjs         # 自动建库 eczh_bigram、灌合成语料、建索引、跑 V1/V2 各 3 轮
node scripts/check-development-standard.mjs  # 开发规范门禁
```

## 10. 第三候选：PostgreSQL 内置全文检索（方案 E）实测（2026-12-13）

- 脚本：`scripts/pg-schema/zh-simple-fts.mjs`；独立自建库 `eczh_fts`（未触碰任何项目库）；语料、查询集与植入行与第 3 节同源同种子（30 000 行 + 30 条植入行 = 30 030 行），全部为合成文本。
- 方案定义：`to_tsvector('simple', body)` 表达式 GIN 索引 + `body @@ plainto_tsquery('simple', q)`；top20 按 `ts_rank_cd(...)` 排序。不依赖任何扩展。
- 环境同第 1 节：PostgreSQL 18.3 / `server_encoding=UTF8` / `datcollate=datctype=Chinese (Simplified)_China.936`。索引 `docs_body_fts` = **552 kB**。

### 10.1 分词探针（原文）

| 探针 | 实测输出 |
| --- | --- |
| `to_tsvector('simple','受试者访视记录已归档')` | `'受试者访视记录已归档':1` |
| `to_tsvector('simple','不良事件：不良事件相关记录已归档，研究者确认。')` | `'不良事件':1 '不良事件相关记录已归档':2 '研究者确认':3` |
| `plainto_tsquery('simple','访视')` | `'访视'` |
| `plainto_tsquery('simple','不良事件')` | `'不良事件'` |

即内置 `simple` 配置只按标点把整句切成 token，不做中文分词；自然句子里的「访视」「受试」不会成为独立词元。

### 10.2 实测表（每类 10 条查询 × 3 轮取中位）

列说明：truth_avg=ILIKE 真值命中行数均值（相关集合大小）；fts_avg=FTS 命中行数均值；relevant_recall=fts_avg/truth_avg（相关集合召回）；top20_recall=top20 是否含植入目标行。

| 类 | 方案 | 查询数 | truth_avg | fts_avg | relevant_recall | top20_recall | count_ms | top20_ms | 排序一致性 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 单字 | E | 10 | 13817.1 | 1.0 | **0.0%** | 100% | 0.09 | 0.11 | 100% |
| 双字 | E | 10 | 13001.0 | 1.0 | **0.0%** | 100% | 0.08 | 0.11 | 100% |
| 三字+ | E | 10 | 5951.1 | 1.0 | **0.0%** | 100% | 0.09 | 0.11 | 100% |

延迟分位（top20 路径，30 查询合并）：p50 **0.11 ms**、p95 **0.16 ms**、max 0.54 ms。EXPLAIN 佐证：过滤走 `Bitmap Index Scan on docs_body_fts`；top20 排序走 Sort + Bitmap Heap Scan。

### 10.3 判定：否决

- **相关集合召回 0.0%**：三类查询都只有 1 行命中（植入行本身），自然语料里的中文子串全部漏检。
- top20_recall 100% 是因为每类只有这 1 条候选，**不代表相关性能力**；不能据此宣称达标。
- 延迟 0.11–0.16 ms 远低于预算，但召回不成立，速度无意义。方案 E 不采用。

### 10.4 三候选的两字词召回对照（合并第 9 节与本节）

| 候选 | 两字词相关集合召回 | top20 延迟 p95 | 判定 |
| --- | --- | --- | --- |
| A `pg_trgm` | 0%（trigram 最小 3 字符，1–2 字过滤不到，自然序 top20 取不到目标） | 23.06 ms | 不达标 |
| D 自建 bigram（`body_bigrams`/`body_chars` GIN） | **候选集 100%**（V2 top20 相关性 0%，按「候选集 + 高亮」降级口径交付） | 1.16 ms（V2 双字） | **采用** |
| E PG 内置 `tsvector('simple')` | 0%（按标点切整句，不做中文分词） | 0.16 ms | 否决 |

`pg_bigm` / `zhparser` / `PGroonga` 在本机 PG 不可安装，仍无实测；保留为「可安装这些扩展的环境须用同一脚本同口径复测」的待办，不以估算代替。

### 10.5 编码与 locale

本次实测的环境值（`UTF8` + `Chinese (Simplified)_China.936`）已写入[平台运行手册 §14 部署合同](PLATFORM-OPERATIONS-RUNBOOK.md)（STG-06）。换 locale 或编码须重跑 `bench-zh-search.mjs`、`zh-bigram.mjs`、`zh-simple-fts.mjs` 并重新落证据，不得沿用本报告数字。

### 10.6 复现（内置 FTS）

```
node scripts/pg-schema/zh-simple-fts.mjs      # 自建库 eczh_fts，灌同一合成语料、建 GIN、跑 3 轮
node scripts/check-development-standard.mjs   # 开发规范门禁
```

