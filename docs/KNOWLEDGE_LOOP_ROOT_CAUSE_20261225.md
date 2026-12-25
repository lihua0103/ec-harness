# ec-harness 临床 Listing「知识库」链路排查：为什么学不会人工经验

> 排查方式：只读静态读码（未切分支、未改代码、未提交）。
> 排查时间：2026-12-25。本文件是唯一新增产物（仓库内未跟踪文件，未 commit）。

---

## 0. 排查范围与限制（先说清楚，避免结论被当成实测）

| 项 | 实际情况 |
|---|---|
| 分支 | 用户指明 `feat/arch-remediation-20261217`。**该分支在本工作区不存在**：`git show-ref` 只有 `feat/data-egress-switch-refactor`、`trae/agent-f8de3048f4c8884d`，两者同指向唯一 commit `3374f9f`。按要求未切换分支，以下结论基于该单 commit 快照（仓库历史已被压成 1 个 commit，无法做历史版本对比）。 |
| 测试 | **未运行**：本环境缺 `pandas/pyreadstat/openpyxl`（`pytest --collect-only` 报 4 个 collection error，56 项已收集）。因此本报告不含任何通过率/精度数值。 |
| 未覆盖 | DSH 宿主 runtime（`node_modules`、`runtime/` 锁文件）、`_原始文件`（本仓库不存在该目录）、真实项目数据与真实产物、旧 DM 仓源码（仅按其文档描述引用，已标注）、凭据目录。 |
| 「知识库」命名 | 全仓 grep `knowledge|知识库|memory|lesson` 零命中。**这个系统里没有一个叫知识库的模块**；用户所说的「知识库」，在代码里由三处物理载体承担（见 §1.1）。这是第一个需要纠正的前提。 |

---

## 1. 知识库链路现状（按实际代码）

### 1.0 一张图

```
                ┌─────────────── 知识的三个物理载体（全部是硬编码/手写文件）───────────────┐
                │ A 词表  security/project_profile.py  + <project>/.clinical-listing/listing-profile.json
                │ B 规则  security/listing_plan.py 常量 + _require_medical_provenance() 子串判据
                │ C 文本  .trae/skills/clinical-listing-flow/SKILL.md + plugin systemPrompt 一段
                └───────────────────────────────┬───────────────────────────────┘
                                                │ 全量加载，无检索、无打分、无引用
clinical_listing_inspect ──► inspect_listing_context()  ──► 模型上下文
   (listing_inspector.py)      · 场景推断 _infer_scenario()       · documents[].content.requirements（spec 全 sheet 全行）
                                · schema / dataset 元数据          · schemaFingerprint
                                                │
                                                ▼
clinical_listing_run_code ──► run_sandbox(mode=run) ──► 元数据信封（行数/列名/dtype/空值计数）
   (listing_code_lane.py)      · _LAST_RUNS 记住最近一次成功代码（进程内 dict）
                                                │
                                                ▼
clinical_listing_publish ──► run_sandbox(mode=publish) ──► 固定 Writer 落 xlsx ──► 覆盖写 output/
                              · 重放 _LAST_RUNS 中的代码                          · 旧产物 rename 为 backup 后删除

        ▲                                                    │
        │                                                    ▼
   人工经验 ◄────── ✗ 没有任何回写通道 ──────────────────  人工修改的 Excel（下一次 publish 即被覆盖）
```

### 1.1 知识的三个物理载体

| 载体 | 位置 | 内容 | 加载入口 |
|---|---|---|---|
| A 词表 | [project_profile.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/project_profile.py#L24-L63) | `spec_directory="doc"`、`default_scenario="report"`、`scenario_keywords`（report→`report/status/rt01`；medical→`medical/ae/adverse`；rbqm→`rbqm/quality/kri/test_final`；manual→`manual/review/data validation plan/数据核查计划`）、`spec_keywords`、`report_support_keywords`、`review_columns`（Flag / Update Details / Review Comments / Initial_Date）、`contents_headers` 8 列、`status_column_name="status"` | `load_project_profile()` [L163-L179](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/project_profile.py#L163-L179)，来源优先级：`EMERALD_LISTING_PROFILE` 环境变量 > `<project>/.clinical-listing/listing-profile.json` > 默认值 |
| B 规则 | [listing_plan.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_plan.py#L206-L235) | `PLAN_VERSION=1`、`SCENARIOS`、`REVIEW_COLUMNS`、`_require_medical_provenance()`：spec 文本同时含 `new`+`modified` ⇒ 必须启用复核列；含 `已编码`+`status` ⇒ 必须声明 `statusFilter` | `validate_listing_plan()` [L238](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_plan.py#L238) —— **已不可达，见断点 D2** |
| C 文本 | [SKILL.md](file:///workspace/ec-harness-jtg9xoez/.trae/skills/clinical-listing-flow/SKILL.md) + [clinical-listing-plugin.js#L175-L181](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/src/clinical-listing-plugin.js#L175-L181) | 流程纪律（先 inspect 再 run 再 publish）、失败码速查、红线 4 条、「doc/ 外 xlsx 是数据域」 | 作为 prompt 段落注入，无版本号 |

### 1.2 问题 1：知识从哪来——**没有人判定「这条值得存」**

- **没有入库流程**：不存在候选区、审核队列、条目 ID、来源字段。所谓「新增一条知识」= 直接改 Python 常量，或手写一个 JSON。全仓 `feedback|correction|回写|人工修正` 在业务代码中零命中（仅 `runtime/package-lock.json` 里的 DSH 包名 `dsh-message-feedback` 与之无关）。
- **判定阈值与依据（现状唯一有「判定」的地方）**，全部是文件名/子串匹配：

| 判定 | 实现 | 阈值/依据 |
|---|---|---|
| 文件是 spec 还是 ALS 还是辅助数据 | `classify_spec_document()` [spec_parser.py#L365-L375](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/spec_parser.py#L365-L375) | 路径含 `doc` 段 → ALS 看文件名是否含 `als`；否则命中 `spec_keywords` 即 specification；命中 `report_support_keywords` 即 report_support_data；否则 `requirement_note` |
| 场景是 medical/rbqm/manual/report | `_infer_scenario()` [listing_inspector.py#L65-L83](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_inspector.py#L65-L83) | 每个命中 +2 分；置信度 `min(1.0, score/2)`；**平票直接回退 `default_scenario`（=report）且置信度置 0**；无命中同样回退 report/0.0 |
| spec 是否要求 New/Modified 标识 | `_require_medical_provenance()` [listing_plan.py#L217-L235](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_plan.py#L217-L235) | `"new" in text and "modified" in text`；`"已编码" in text and "status" in text`——纯英文/中文子串，无同义词、无否定句处理 |
| 词表长度上限 | `_MAX_KEYWORDS=64`、`_MAX_KEYWORD_CHARS=64` | 防注入/防膨胀，不是精度约束 |
| 配置非法 | `_from_mapping()` 逐字段回退 + 追加 warning [L119-L160](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/project_profile.py#L119-L160) | 不阻断工作流；warning 只进 inspect 收据 |

- **模型自判的入口存在但已断**：`plan.assumptions` 与 `plan.layout.unsupportedRequirements`（模型主动声明「这条需求我做不到」）只存在于 IR 计划合同里，而该车道已在 [worker.py#L123-L125](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/worker.py#L123-L125) 明确退役，工具面只注册了 inspect / run_code / publish 三个（[clinical-listing-plugin.js#L132-L172](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/src/clinical-listing-plugin.js#L132-L172)）。**模型没有任何结构化通道表达"这个判定点我不确定"**，也就没有任何东西可以被人工确认后沉淀。

### 1.3 问题 2：怎么存——**字段级配置，不是条目**

`ProjectProfile` 是一个 frozen dataclass（[L50-L63](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/project_profile.py#L50-L63)），存的是「本项目用哪些关键词/哪些复核列/目录页叫什么」。逐项对照用户关心的六要素：

| 要素 | 现状 |
|---|---|
| 来源坐标 | **无**。没有「引自哪个 spec 的哪个 sheet 哪一行」，也没有「由哪次人工修改产生」 |
| 适用条件 | 只有物理隔离：`<project>/.clinical-listing/listing-profile.json` 是项目级；默认值事实上是从**单个项目**的文件命名演化来的（模块 docstring 自认：「词表历史上硬编码自单个项目的文件命名与交付模板」） |
| 边界/判定点 | **无**。词表只能回答"这文件像什么场景"，不能回答"这个 listing 的 H 列应该是什么" |
| 版本/生效日期 | **无**。JSON 无 `version`、无 `effectiveFrom`；Python 常量靠 git，而本仓只有一个 commit |
| 重复处理 | 无去重概念（后写的字段覆盖前面的，逐字段 `pick`） |
| 冲突处理 | 仅两处：场景平票 → 回退 default 且 `scenarioConfidence=0`（[listing_inspector.py#L78-L83](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_inspector.py#L78-L83)）；数据集同名多份 → `warnings += "a local dataset name is ambiguous"` 并跳过（[L221-L224](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_inspector.py#L221-L224)） |
| 地区/语言 | 无分区。`titleLanguage` 只允许 `""/zh/中文`（[listing_plan.py#L381-L383](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_plan.py#L381-L383)），即在结构上就假定单一语言交付 |

### 1.4 问题 3：怎么被用——**全量灌入，没有检索**

- **检索路径实际上不存在**。`inspect_listing_context()`（[listing_inspector.py#L144-L296](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_inspector.py#L144-L296)）做的事是：加载 profile → 列出 doc/ 下所有文件 → 逐个解析 → 把 spec 的**每一行每一列**塞进 `documents[].content.requirements`。`_parse_requirement_rows()`（[spec_parser.py#L302-L312](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/spec_parser.py#L302-L312)）对 sheet 逐行 append，无截断、无排序、无相关度过滤；`_safe_spec()`（[listing_inspector.py#L42-L62](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_inspector.py#L42-L62)）只剔除 `layout` 里被识别为数据示例的页，requirements 全保留。
- 结果是：**「条目命中」这个动作在系统里没有定义**。知识（词表）只决定"给模型喂什么、产什么场景"，不参与"这一条需求应该用哪条判定规则"。模型拿到的是一整片 spec 文本 + 一条 pandas 自由编写权。
- **命中后用错没有记录**。run 的返回只有聚合信封：`name/rowCount/columnCount/columns[{name,dtype,nullCount}]`（[listing_code_lane.py#L243-L263](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_code_lane.py#L243-L263)，信封构造在 [sandbox_runner.py#L161-L183](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/sandbox_runner.py#L161-L183)）。没有任何"期望 vs 实际"的对照，因此**不存在"用错"这个事实**，也就无从记录。审计里只有 `codeFingerprint`（[listing_budget.py#L100-L113](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_budget.py#L100-L113)），不带任何业务结果。
- **人工标准的字段在产物里是空壳**：Contents 8 列中 `Data Set Label` / `New/Modified ?` 被写成 `""`，`New Count` / `Modified Count` 写成 `0`（[sandbox_runner.py#L227-L233](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/sandbox_runner.py#L227-L233)）。旧 IR 执行器至少会填 `definition["source"]`（[listing_executor.py#L381](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_executor.py#L381)），代码车道连这个都没接。参考旧系统的标准（[EMERALD_EXCEL_OUTPUT_RULES.md#L170-L190](file:///workspace/ec-harness-jtg9xoez/docs/EMERALD_EXCEL_OUTPUT_RULES.md#L170-L190)，注：该文档描述的是另一个仓 `G:\home\DM` 的快照）：`Data Set Label` 应由 ALS FormName 填充，`New/Modified` 等固定 None/0——即 8 列里本应有 5 列是真实值，现在只有 3 列有值。

### 1.5 问题 4：修正怎么回写——**这条路径不存在，物理载体还会被销毁**

逐段核对了从「人工改 Excel」到「影响下一轮」的所有可能落点，四处全断：

1. **人工改过的产物会被下一次 publish 覆盖**：publish 取 `_LAST_RUNS` 里的代码重放，产物直接 `_move_with_lock_retry(source, target)` 覆盖同名文件（[listing_code_lane.py#L382-L393](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_code_lane.py#L382-L393)，覆盖逻辑 [L286-L315](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_code_lane.py#L286-L315)）。
2. **连"上一版"都不留**：`_sweep_stale_transient()` 会删除 `.{scenario}-backup-*`、`.*-tmp-*` 与 staging（[listing_workflow.py#L148-L163](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_workflow.py#L148-L163)）。IR 车道发布流程里 backup 目录在成功后也被 `rmtree`（[listing_workflow.py#L229-L239](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_workflow.py#L229-L239)）。**没有历史版本，就无法做前后对比。**
3. **人工产物即使留在盘上，模型也读不到**：按红线，`doc/` 之外的一切 Excel 属数据域，只可见元数据（[SKILL.md#L28-L29](file:///workspace/ec-harness-jtg9xoez/.trae/skills/clinical-listing-flow/SKILL.md#L28-L29)；平面判定见 [planes.js](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/src/planes.js)）。人工标准产物 = 一份 xlsx = 数据域 = 不许进模型。
4. **没有任何 diff/回写代码**：全仓业务代码 grep `expected|compare|gold|reference` 无命中；历史审计已把这条记成盲区：「grep 全仓未找到 R/gold standard/expected output 对比相关实现」（[CODEBASE_AUDIT_DSH_GUARD_20260822.md#L71](file:///workspace/ec-harness-jtg9xoez/docs/CODEBASE_AUDIT_DSH_GUARD_20260822.md#L71)），且被明确定位为**不在本插件职责内**：「R 或 gold standard 医学结果比对属于企业 Listing 生成器的验证职责，不并入安全插件」（[CODEBASE_AUDIT_DSH_GUARD_20260822_REMEDIATION.md#L32](file:///workspace/ec-harness-jtg9xoez/docs/CODEBASE_AUDIT_DSH_GUARD_20260822_REMEDIATION.md#L32)）。

**这就是"学不会"的总根因**：不是模型不够强，是这条链路上**没有误差信号**——既没有"标准答案"可读，也没有"差在哪"的记录，更没有把差异变成规则的文件。

### 1.6 问题 5：评测与回归——**只有结构回归，没有精度基线**

| 存在的 | 作用 | 证据 |
|---|---|---|
| `tests/unit`（56 项可收集） | 契约/安全/路径/信封结构断言 | 如 `test_scenario_is_inferred_and_conflicts_are_structured` 断言平票时 `scenarioCandidates=={medical,report}`、`scenarioConfidence==0.0`（[test_listing_e2e_fixes.py#L386-L398](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/tests/unit/test_listing_e2e_fixes.py#L386-L398)）；`test_real_project_filenames_map_to_expected_roles_and_scenarios` 用 6 个文件名固定断言场景（[L361-L375](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/tests/unit/test_listing_e2e_fixes.py#L361-L375)） |
| `tests/e2e/run_real_projects.py` | 8 个真实项目的**管道连通性** | 跑的代码是 `result = datasets[<dataset>]`（[#L97](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/tests/e2e/run_real_projects.py#L97)），校验的是「workbook 行数 == 收据行数 == 上次 run 行数」「列数 ≥ 上次」（[#L49-L75](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/tests/e2e/run_real_projects.py#L49-L75)）。**它验证的是"能出货"，不是"出对货"** |

- 没有基线集、没有改前改后对比、没有防退化机制、没有"这次变好还是碰巧"的判定依据。「80%」这个目标在本仓库里**没有任何度量口径**——连"一个 listing 的一条需求算不算对"都没有定义。
- 唯一能算"知识点准确率"的代理，是上面那 6 条文件名 fixture 的场景分类断言；覆盖面是 6/∞。

### 1.7 问题 6：版本与审计——**条目无版本，误用不可回溯**

- 知识本身没有 `id`/`version`/`effectiveFrom`；改变知识 = 改代码常量，只能靠 git。而本工作区 git 只有 1 个 commit（`3374f9f`），历史不可用。
- 审计通道存在且做工不错（跨平台文件锁 + fsync + 轮转，[audit_log.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/audit_log.py)），但记录内容只有结构指标：`sessionId/project/scenario/codeFingerprint/sequence/thresholdExceeded`（[listing_budget.py#L100-L113](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_budget.py#L100-L113)）。**没有产物 ID、没有知识版本、没有判定结果**，因此「某次交付用错哪条规则」永远查不出来。
- `_LAST_RUNS` / `_INSPECTION_CACHE` 都是进程内 dict（[listing_code_lane.py#L42-L44](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_code_lane.py#L42-L44)），worker 一重启即归零；成功代码不落盘、不进 git、不可复核。

---

## 2. 断点清单（按对「学不会」的影响排序）

### D1 · 没有人工标准对照通道（根因级）

- **证据**：`doc/` 外 xlsx 判为数据域（[SKILL.md#L28-L29](file:///workspace/ec-harness-jtg9xoez/.trae/skills/clinical-listing-flow/SKILL.md#L28-L29)、[planes.js](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/src/planes.js)）；全仓无 gold 对比实现（[CODEBASE_AUDIT_DSH_GUARD_20260822.md#L71](file:///workspace/ec-harness-jtg9xoez/docs/CODEBASE_AUDIT_DSH_GUARD_20260822.md#L71)）；职责被显式划出插件（[REMEDIATION#L32](file:///workspace/ec-harness-jtg9xoez/docs/CODEBASE_AUDIT_DSH_GUARD_20260822_REMEDIATION.md#L32)）。旧系统的 `expected*.xlsx` / `read_expected_output`（标准答案）通道在安全层里是被**拦截**项（[listing-spec-report.md#L131](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/.claude/artifacts/fixes/listing-spec-report.md#L131)）。
- **后果**：系统永远拿不到"错在哪"。没有误差信号，任何"迭代到 80%"的目标都不可度量、不可验证。这是所有其他断点的上游。

### D2 · 判定点未结构化，唯一的规则校验器已不可达

- **证据**：`_require_medical_provenance()`、`validate_listing_plan()` 只在 `validate_listing_submission()`（[listing_workflow.py#L91-L145](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_workflow.py#L91-L145)）里被调用；而 worker 的分派只保留 `listing_inspect / listing_run_code / listing_publish`，IR 车道注释明确「退役」（[worker.py#L123-L126](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/worker.py#L123-L126)），JS 侧也没注册 validate/execute 工具。
- **后果**：仓库里**已经写好**的判断知识（New/Modified ⇒ 复核列；已编码 ⇒ statusFilter；report 场景 sheet 名唯一、复核列不可被覆盖等）在当前线上路径上**一条都不执行**。产物对错完全依赖模型自觉 + 人眼复核。这也解释了为什么"加规则"不涨分：规则没接线。

### D3 · 知识不持久，跨会话归零

- **证据**：`_LAST_RUNS`、`_INSPECTION_CACHE` 为模块级 dict（[listing_code_lane.py#L42-L44](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_code_lane.py#L42-L44)），标注 session 维度；`reset_code_lane_state()` 仅供测试。
- **后果**：本次会话调通的代码、本次人工修正，下一次会话从零开始。经验无法跨案例累积——这正是"人用它的经验"传不进去的直接机制。

### D4 · 知识只增不改、无来源无版本，且跨项目误用

- **证据**：词表默认值出自单项目（[project_profile.py#L1-L9](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/project_profile.py#L1-L9) 自述）；`_require_medical_provenance` 用 `new`+`modified` 子串（[listing_plan.py#L217-L226](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_plan.py#L217-L226)）；条目无 `version/effectiveFrom/scope/source`（§1.3）。
- **后果**：同一规则会被无差别套到所有项目；一旦某项目 spec 用词不同（比如只写 "新增/修改"），规则静默失效且无人知道。知识过期/错配比缺失更危险，而这里既没有生效日期也没有失效机制。

### D5 · 全量灌入，无检索、无引用

- **证据**：`_parse_requirement_rows()` 全行 append（[spec_parser.py#L302-L312](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/spec_parser.py#L302-L312)），`_safe_spec()` 保留全部 requirements（[listing_inspector.py#L42-L62](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_inspector.py#L42-L62)）。
- **后果**：spec 越大，关键判定点被稀释得越厉害；模型无法把某个输出列追溯到某条需求，"命中/未命中"无法统计。

### D6 · 人工修正的物理载体在 publish 时被销毁

- **证据**：覆盖写（[listing_code_lane.py#L382-L393](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_code_lane.py#L382-L393)）+ 历史备份清扫（[listing_workflow.py#L148-L163](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_workflow.py#L148-L163)）。
- **后果**：即使有人手工修好了一份交付物，下一次 publish 之后它就不存在了，连"事后对比"的机会都没有。

### D7 · 改了知识不生效（缓存无失效）

- **证据**：`_inspect_cached()` 以 `(local_data_root, project)` 为键、无 TTL、无失效（[listing_code_lane.py#L75-L88](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_code_lane.py#L75-L88)），缓存内含场景推断结果（由 profile 词表决定）。
- **后果**：运维改了 `listing-profile.json`，本 worker 生命周期内所有 run/publish 仍走旧词表；而项目规则禁止 kill/restart worker。**迭代器在架构上无法即时生效**——这条直接影响闭环方案的设计（见 §3.5）。

### D8 · 交付物元数据是空壳，人工标准的 8 列只填 3 列

- **证据**：[sandbox_runner.py#L227-L233](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/sandbox_runner.py#L227-L233) 里 Contents 行写 `[index, sheet_name, "", "", "", len(frame), 0, 0]`；标准参考 [EMERALD_EXCEL_OUTPUT_RULES.md#L170-L190](file:///workspace/ec-harness-jtg9xoez/docs/EMERALD_EXCEL_OUTPUT_RULES.md#L170-L190)（`Data Set Label` 应由 ALS FormName 填充）。
- **后果**：即便行列全对，目录页也与人工标准不符；而这类结构性差异本来是最容易做成判定点的部分，现在反而没有基线。

### D9 · 审计只有指纹，误用不可回溯

- **证据**：[listing_budget.py#L100-L113](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_budget.py#L100-L113)。
- **后果**：出现一次临床交付错误时，无法回答"当时用的是哪版知识、哪条规则、谁确认的"。

### D10 · 回归门禁是连通性而非精度

- **证据**：e2e 只用直通代码（[run_real_projects.py#L97](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/tests/e2e/run_real_projects.py#L97)），断言行数/列数与收据自洽。
- **后果**：任何"更聪明但会算错"的改动都能顺利通过 CI。防退化机制为零。

---

## 3. 最小可行闭环方案（复用现有结构，不推倒重来）

### 3.0 设计原则

1. **不改 `security/**` 与 `src/index.js`**（项目规则硬约束）。闭环用**新增模块**承载：一个新 Python 比对模块 + 一个知识目录 + 一个 eval 目录。
2. **复用已有三块基建**，不造新范式：
   - `ProjectProfile` 的"默认值 + 项目级 JSON 覆写 + 非法逐字段回退"模式 → 直接照抄给知识条目加载器；
   - `listing_plan` 的判定语义（复核列、statusFilter、report sheet 契约）→ 作为第一批判定点的定义来源；
   - `audit_log.write_audit_record` 的 JSONL + 锁 + 轮转 → 作为 eval 运行台账；
   - `scripts/sync_patterns.py` 的"单一来源 → 生成产物"模式 → 知识表单一来源、生成校验清单。
3. **知识形态先定，再入库**（不先堆文档）。

### 3.1 条目格式（先行定义，这一条是整件事的关键）

落在 `<project>/.clinical-listing/knowledge/<scenario>.json`（该目录已被 `DatasetCatalog` 排除，不会当数据集索引），字段：

```json
{
  "id": "med.review-columns.required",
  "scope": "project" | "global",
  "project": "H301",
  "scenario": "medical",
  "region": "CN",                     
  "lang": "zh",
  "claim": "spec 要求标识 New/Modified 时，产物必须追加 4 个复核列",
  "check": {
    "type": "columns_superset",
    "target": "<sheet>",
    "expected": ["Flag", "Update Details", "Review Comments", "Initial_Date"]
  },
  "boundary": "仅当 spec 正文出现变更标识要求时适用；ALS 不承载该语句",
  "evidence": {
    "kind": "human_correction" | "spec",
    "ref": "review/2026-12-25-H301/001",
    "sourceCoord": "doc/MM Listing要求.xlsx#Sheet1!B12"
  },
  "version": "1.0.0",
  "effectiveFrom": "2026-12-25",
  "status": "candidate" | "active" | "deprecated",
  "confirmedBy": "<人工确认人>"
}
```

判定标准（缺一不入库，四道检验沿用现有临床知识治理口径）：
- 能机器判定（`check.type` 在有限枚举内，第一版只需 6 类：`columns_superset` / `columns_order` / `header_label` / `row_count` / `cell_equals` / `sheet_names`）；
- 有来源坐标或人工修正记录号；
- 过替换测试（换一个项目名/患者编号仍成立，即不含项目专有值）；
- 有边界句（什么情况下不适用）。

### 3.2 五步闭环（每步给输入/输出/判定标准）

| 步 | 动作 | 输入 | 输出 | 判定标准 |
|---|---|---|---|---|
| S1 捕获 | 人把人工标准产物登记为 golden | 人工复核后的 xlsx + 一句"改了什么" | `_review/golden/<scenario>/<listing>.xlsx` + `_review/notes/<id>.md` | 文件能打开、sheet 名与产物一致、notes 必填 |
| S2 比对 | 新增 `clinical_listing_compare`（只读） | 最新产物 + golden + 当前 knowledge | 判定点级 diff JSON（每点 pass/fail/缺条目/缺产物列） | diff 只读、不写产物、不触发 publish；输出不含数据值（只输出列名/行数/元数据） |
| S3 归因 | 把 fail 聚成候选条目 | diff JSON | `knowledge/candidate/*.json`（`status: candidate`） | 每条 fail 必须映射到 1 条候选；不能映射的标 `unmapped` 并单独列出（这是知识缺口，不是模型问题） |
| S4 确认 | 人工确认入库 | candidate + notes | `knowledge/*.json`（`status: active`）、版本 +1 | 人工签字；旧条目置 `deprecated` 而非删除；冲突时人工优先 |
| S5 评测 | 跑固定 eval 集 | knowledge + golden 集 + 固化代码 | 判定点级一致率 + 翻转明细 + 台账行 | 同一 golden、同一 schemaFingerprint；无 pass→fail 新增翻转；held-out 项目不退化 |

关键：**S2 的比对必须发生在本地、只回元数据**，这样才能在不突破数据域红线的条件下拿到"差在哪"。

### 3.3 落地位置（新增，不改核心）

```
dsh-clinical-data-guard/
  knowledge/                      # 新增：全局知识条目单一来源
    global.json
  security/knowledge_store.py      # 新增：条目加载/校验（照抄 project_profile 的回退语义）
  security/listing_compare.py      # 新增：golden vs 产物 的判定点比对（只读、只回元数据）
  tests/eval/
    cases.json                     # 判定点清单（与 knowledge 同源生成）
    run_eval.py                    # 输出一致率与翻转明细
    records/                       # eval 台账 JSONL（复用 audit_log）
```

### 3.4 与「评测闸门」的接线（第二期，需授权）

- 第一期：`run_eval.py` 作为独立命令跑，结果进 CI（软门禁，只报告不阻断）。
- 第二期（需明确授权，因触及流程边界）：在 publish 前做一次 compare，`一致率 < 阈值` 或 `出现新增 pass→fail` 时返回结构化拒绝码（沿用现有 `LISTING_*` 码风格），并附"缺哪几个判定点"。
- 现有 `MEDICAL_PROVENANCE_REQUIRED` 这个码已经是这种形态，可直接复用其收据结构。

### 3.5 规避 D7（缓存）的做法

- eval 与 compare **不经过 `_inspect_cached()`**，每次从磁盘新鲜加载 knowledge / golden / 产物。
- 线上路径若要让新知识生效，只能由人工在会话层面触发（重启 worker 被规则禁止）。因此**闭环的价值先落在"可测、可比、可回溯"，而不是"立刻改变线上行为"**——这一点必须在方案里讲清楚，否则会被误判为"改了没效果"。

---

## 4. 基线怎么建（建议值，非实测）

### 4.1 首轮案例量

| 维度 | 建议 | 理由 |
|---|---|---|
| 项目数 | 3 个建库项目 + 1 个 held-out 项目 | 3 个足够覆盖 report / medical / rbqm 三种场景；held-out 用来证明"不是背答案" |
| listing 输出（sheet 级） | 每项目 3–4 个，合计 10–12 个 | 少于此无法区分"类内偶然"与"真提升" |
| 每输出判定点数 | 8–15 个 | 太少则一致率粒度太粗（1 个点 = 7%+跳变）；太多则人工标注成本失控 |
| 合计判定点 | 约 150–200 点 + held-out 约 50 点 | 数量级够算出有意义的差值 |

判定点选取优先级（从易到难，先拿下结构性差异）：
1. sheet 集合与顺序；
2. 每 sheet 列集合、列序、表头 label（ALS PreText 优先）；
3. 复核列存在性与顺序（medical/rbqm）；
4. Contents 8 列各自取值规则（尤其 `Data Set Label` 必须来自 ALS）；
5. 行数（与 spec 的筛选条件一致）；
6. 筛选/派生字段的取值（这一层最贵，最后做）。

### 4.2 指标口径：判定点级一致率

- **PPA（Point-level Pass Agreement）** = 通过判定点数 / 判定点总数。**不用整体一致率做目标**，因为"一份 listing 差一列"和"完全算错"在整体口径里都是 0，无法指导迭代。
- 分层统计，至少要 3 层分别报：
  - L1 结构（sheet/列/label/复核列）
  - L2 语义（行数/筛选/派生）
  - L3 元数据（Contents 8 列、日期格式、Go back）
- 另记四个正交指标（与角色要求的评测口径对齐）：
  - **命中率**：某判定点是否被某条 `active` 条目覆盖（覆盖不到 = 知识缺口，单列）；
  - **改对率**：上一轮 fail 的点，本轮转 pass 的比例；
  - **整体一致**：一份 listing 内**全部**判定点通过的比例（严格口径，用于对外交付陈述）；
  - **迁移**：held-out 项目的 PPA。
- **误报必须单列**：条目存在但判错（把对的判成错）单独计一类，并在台账登记原因——这是"知识过期比缺失更危险"的具体落点。

### 4.3 怎么证明"这一轮真的提升了"（而不是碰巧）

四条同时满足才算：

1. **同集同参**：同一份 golden、同一 `schemaFingerprint`（inspect 已产出，[listing_inspector.py#L34-L39](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_inspector.py#L34-L39)）、同一 knowledge 版本号以外的所有条件固定。
2. **配对而非总数**：报"翻转矩阵"（pass→pass / pass→fail / fail→pass / fail→fail）。**只要出现新的 pass→fail，就不能宣布变好**，必须先解释。
3. **分层看**：L1 涨、L2 没动是可接受的（说明这一轮只动了结构知识）；L1 涨而 L2 跌 = 规则互相打架，必须回退。
4. **迁移看**：held-out 项目 PPA 不下降（容差需人工事前定，不许事后调）。

只有 1+2+3+4 都过，才写"本轮提升"；否则写"本轮无效"并登记原因。**没有实测数据前，本报告不给任何具体百分比。**

---

## 5. 第一轮落地步骤与风险

### 5.1 步骤（按可独立验收的切片排）

1. **定条目 schema**（§3.1）+ 写 3 条样例条目（复核列 / Contents Data Set Label / 场景平票处理），只写不接线。
2. **选 1 个项目、1 个场景（建议 report）**，人工标注 1 份 golden + 该 listing 的 12–15 个判定点。目的是验证"判定点这件事能不能稳定标注"——标不稳就不要往下做。
3. **实现 `security/knowledge_store.py` + `security/listing_compare.py`**（新文件，只读）。compare 只输出列名/行数/元数据级 diff。
4. **跑首轮基线**：3 项目 × 3–4 listing，产出 PPA 与分层明细，入库到 `tests/eval/records/`。
5. **用 diff 提候选条目**：目标 10–15 条，人工确认后入 `knowledge/`。
6. **复跑同集 + held-out**，出翻转矩阵，判定本轮有效/无效。
7. 把 `run_eval.py` 挂进 `tests/run_all.py`（只报告）。

### 5.2 风险与缓解

| 风险 | 触发条件 | 缓解 |
|---|---|---|
| **golden 属数据域，AI 读不到**（最大风险） | 把人工标准 xlsx 放进项目即被判为 data plane | 必须显式引入「golden plane」概念（需人工授权，涉及 `planes.js` 等边界模块）。第一期可以让人工**先导出判定点清单**（列名/行数/元数据，非数据值）替代直接读 xlsx，绕开授权 |
| 条目过拟合单项目 | 条目里出现项目名、编号、具体 sheet 名 | 入库前跑替换测试；held-out 项目必须过 |
| 判定点粒度太粗 | "这份 listing 对不对"这类点 | 强制 `check.type` 枚举 + `expected` 必须可枚举值 |
| 改了知识不生效（D7） | 依赖 inspect 缓存 | compare/eval 直读磁盘；线上生效只能人工重启会话，方案里如实标注 |
| 修好一处、坏另一处 | 新条目与旧词表冲突 | 条目置 `deprecated` 不删除；翻转矩阵里 pass→fail 一票否决 |
| 越界改系统代码 | 有人图方便直接动 `security/`、`worker.py`、`index.js` | 闭环全部落在新增文件；凭据/数据域不动；需要动边界时先出 diff 等授权 |
| 拿数量当成绩 | 条目堆到几百条但 G2 覆盖率没涨 | 汇报只给"按层的 PPA + 覆盖缺口"，不给条目总数 |

---

## 6. 结论（一句话版）

这条链路现在是一条**单向流水线**：硬编码词表 → 全量 spec 灌入 → 模型自由写 pandas → 元数据信封 → 覆盖式出货。它没有「标准答案」、没有「差在哪」的记录、没有「差异变成条目」的文件、也没有「改完怎么证明变好」的度量；连仓库里已经写好的结构化判定知识（`listing_plan` 的复核列/statusFilter 规则）都因为 IR 车道退役而不可达。所以它「学不会人使用它的经验」——不是学习能力不足，是**回路根本没有接上**：D1（无对照）决定拿不到误差，D2（判定点不可达）决定误差无法定位，D3/D6（不持久 + 覆盖销毁）决定误差经验无法留存，D4/D9（无来源版本）决定经验无法治理。

要动的最小一步不是改模型提示词，而是**先把「判定点」和「golden」这两件东西定义出来并落成文件**，再谈 80%。

---

## 附：本报告引用的关键文件清单

| 文件 | 用途 |
|---|---|
| [security/project_profile.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/project_profile.py) | 知识载体 A：词表与项目级覆写 |
| [security/listing_inspector.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_inspector.py) | inspect 主流程、场景推断、schemaFingerprint |
| [security/spec_parser.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/spec_parser.py) | spec 解析、requirements 全量抽取 |
| [security/listing_plan.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_plan.py) | 知识载体 B：唯一的结构化判定规则（当前不可达） |
| [security/listing_workflow.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_workflow.py) | IR 车道编排、临时件清扫 |
| [security/listing_code_lane.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_code_lane.py) | 现行代码车道：run/iterate/publish、进程内状态 |
| [security/sandbox_runner.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/sandbox_runner.py) | 元数据信封、固定 Writer（Contents 空壳出处） |
| [security/listing_executor.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_executor.py) | IR 执行器、Contents 表头常量 |
| [security/worker.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/worker.py) | 操作分派、IR 车道退役声明 |
| [security/listing_budget.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/security/listing_budget.py) | 审计只记指纹 |
| [src/clinical-listing-plugin.js](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/src/clinical-listing-plugin.js) | 工具面（仅 3 个工具）、prompt 段落 |
| [tests/e2e/run_real_projects.py](file:///workspace/ec-harness-jtg9xoez/dsh-clinical-data-guard/tests/e2e/run_real_projects.py) | 现有 e2e 只验证连通性 |
| [.trae/skills/clinical-listing-flow/SKILL.md](file:///workspace/ec-harness-jtg9xoez/.trae/skills/clinical-listing-flow/SKILL.md) | 知识载体 C：流程纪律与红线 |
| [docs/EMERALD_EXCEL_OUTPUT_RULES.md](file:///workspace/ec-harness-jtg9xoez/docs/EMERALD_EXCEL_OUTPUT_RULES.md) | 人工标准产物的规则参考（另一仓快照） |
| [docs/CODEBASE_AUDIT_DSH_GUARD_20260822.md](file:///workspace/ec-harness-jtg9xoez/docs/CODEBASE_AUDIT_DSH_GUARD_20260822.md) | 已记录的盲区：无 gold 对比 |
