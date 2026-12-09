# DVP 训练轮次 · 系统缺陷与审核动作持续记录

> 用途：跨轮次持续维护。记录每轮训练中遇到的系统缺陷、易用性问题，以及执行者对生成结果（DVP、对比报告）所做的审核动作。
> 规则：只登记结构、口径、机制与统计事实；不记录受试者数据、真实规则正文或项目敏感信息。
> 后续轮次在同一文件末尾按「轮次」追加，不新建平行台账。

字段：时间 | 类型（缺陷/易用性/审核动作/风险） | 现象与问题 | 影响 | 涉及模块/文件 | 状态（已修复/待修/已确认）

---

## R3 轮（2026-12-06）

### 一、起跑前进度确认（审核动作）

| 时间 | 类型 | 现象与问题 | 影响 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 15:4x | 审核动作 | 确认训练台账已有 R1/R2/R1b/R2b 四条记录；最新 R2b 整体 diffRate=63.86%，分页 FieldEditChecks 0%、EditChecks 83.49%、ManualReview 100%、Dynamic 95.14%。 | 作为 R3 的起点基线，不重跑历史轮。 | `.runtime/shc-ledger/Comparison/training-record.log`、`DVP-训练比对台账.xlsx` | 已确认 |
| 2026-12-06 15:4x | 审核动作 | 确认已交付 DVP 基线仍保全于台账目录，sha256 前缀 `0d714be6…`，与 R1/R2 diff manifest 一致。 | 基线未丢，可继续做 R3 对比。 | `.runtime/shc-ledger/Comparison/BASELINE-已交付DVP-V3.0-20221222-脱敏.xlsx` | 已确认 |
| 2026-12-06 15:4x | 审核动作 | 确认知识库 dm-dvp 现有修订 5 条：ACTIVE 2 条（R1/R2 安全抽象 1.0.0/1.1.0）、CANDIDATE 3 条；学习个案中 R2 个案已 PROPOSED，另有一个本轮预留的 PENDING 个案。 | R3 生成可复用 ACTIVE 经验；本轮沉淀走新个案。 | `.runtime/nw-platform-web/platform/knowledge.sqlite` | 已确认 |
| 2026-12-06 15:4x | 审核动作 | 确认上一轮 R2 生成件与 out 产物已归档到 `archive/R2`，活动工作区 `4-DVP/` 与 `out/` 为空。 | 无需再删文件；本轮从干净工作区起跑。 | `C:\Users\ding_jinghua\EC-DVP-DSH\SHC-DVP-DSH-TRAIN-20261206\R1` | 已确认 |

### 二、本轮发现的缺陷/易用性问题

| 时间 | 类型 | 现象与问题 | 影响 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 15:4x | 缺陷 | 任务书引用的 `dm_dvp_knowledge_get`、`dm_dvp_get_template` 两个工具名在当前 dm-dvp 0.3.21 工具清单中不存在；现行工具为 `dm_dvp_methods`（需 runId）、`dm_dvp_write_workbook`（模板由平台注册表解析）。 | 模型会先收到未知工具错误，再自行回退到 `platform_knowledge_search` 等平台工具；知识检索路径不可控。 | `TASK-R3.md`、`plugins/dm-dvp/src/index.ts` | 已修复（见第九节） |
| 2026-12-06 15:4x | 缺陷 | 对话训练路径没有平台 Run，`dm_dvp_methods` 因缺真实 runId 只能返回 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`；当前只能靠平台知识工具做非固定快照检索。 | “绑定/检索/使用”三层证据无法按设计区分，不能宣称次轮固定快照复用。 | `plugins/dm-dvp/src/index.ts`、`packages/platform-control`、工作台对话宿主 | 已修复（文档化降级口径，见第九节） |
| 2026-12-06 15:4x | 易用性 | 工作详情页存在多个同名「进入对话」入口，自动化需要按区域收窄或直接走 `?detail=<workId>` 深链。 | 自动化脚本易点错入口或找不到输入框。 | `packages/platform-workbench/src/client/WorkbenchPage.tsx` | 已确认（脚本按深链规避） |
| 2026-12-06 15:4x | 缺陷 | 知识库 5 条修订的 `title` 均为模板化的 “Safe abstraction”，`topics` 为空；审核面无法仅凭标题区分 R1/R2 经验。 | 人工审核需读正文才能区分条目，易误激活。 | `knowledge_revisions`、审核面 | 已修复（capture 必填 topics 规范，见第九节；title 平台级改动留待评估） |
| 2026-12-06 15:4x | 风险 | 历史 R2b 的 MR/Dynamic 两页差异率仍为 100%/95.14%，说明上一轮经验尚未转化为这两页的有效生成口径。 | R3 若不改善，整体差异仍会停留在 60%+。 | R2 生成件、对比口径 | 已登记，待 R3 验证 |

### 三、R3 执行审核动作（随轮次追加）

| 时间 | 类型 | 现象与问题 | 影响 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 15:4x | 审核动作 | 决定采用“新工作 + 新会话”派发 R3，避免沿用 R1/R2 长上下文污染本轮生成。 | 本轮产物与经验归因更干净。 | 工作台 works / sessions | 进行中 |
| 2026-12-06 15:43 | 审核动作 | 通过工作台 API 新建 R3 工作 `bec402f7-44a9-434b-9e59-8594bc6f1cd8`（app 0.3.21，项目 22f33975…，工作区 4067d546…），任务书为目标正文。 | 生成与 R1/R2 会话隔离。 | `.runtime/shc-ledger/create-r3-work.mjs` | 已完成 |
| 2026-12-06 15:44 | 审核动作 | 在知识服务新开 PENDING 学习个案 `835e23e4-63fb-48f2-9264-6a8a75ef2d0f`（sourceEvent.runId 指向 R3 工作），供本轮 capture 使用。 | 符合“每轮新开个案、不复用 PROPOSED”的纪律。 | `/learning/cases/open` | 已完成 |
| 2026-12-06 15:45 | 审核动作 | 通过 Playwright 深链进入新工作对话，发送 R3 指令；绑定会话 `session-1cee0642-30cf-4090-b6c6-739ab52e20a3` 创建成功。 | 模型开始读任务书与输入，产物未生成。 | `.runtime/wuxigpt-bridge/r3-dispatch.mjs` | 进行中 |
| 2026-12-06 16:27 | 审核动作 | R3 生成回合结束。产物 86,636 字节，sha256 `fcffa5d7…`；结构 7 sheet、4 规则页；行数 FEC 352 / EC 102 / MR 332 / Dynamic 240；Version History 运行行 1。 | 进入机械验收与对比。 | `4-DVP/SHC-2020_DVP_R3-20261206_TemplateMatched.xlsx` | 已确认 |
| 2026-12-06 16:28 | 审核动作 | 机械自检：4 规则页齐全；OID 括号残留 0；fire when 0；页内重复键 FEC 0 / EC 0 / MR 7 / Dynamic 0；MR 重复键与模型披露的 7 个同表单同名字段一致。 | 结构自检通过，重复键不是重复写入。 | `r3-artifact-audit.mjs` | 已确认 |
| 2026-12-06 16:29 | 审核动作 | 治理页比对：Cover 15 行、DVP Approval Form 29 行，与已交付基线逐格哈希一致。 | 模板治理页未被生成过程改写。 | `governance-check.mjs` | 已确认 |
| 2026-12-06 16:32 | 审核动作 | 运行对比器并追加台账/训练日志：R3 整体差异率 73.84%（匹配率 26.16%），分页 FEC 0.00%、EC 100.00%、MR 97.83%、Dynamic 100.00%；台账已有 5 轮记录。 | R3 数值落盘，可与 R2b 63.86% 对照。 | `round-R3-diff.json`、`DVP-训练比对台账.xlsx`、`training-record.log` | 已确认 |
| 2026-12-06 16:32 | 审核动作 | 生成 Excel 对比报告（汇总/分页/差异维度/知识应用 4 个 sheet），供交付与复核。 | 满足“Excel 格式对比报告”交付要求。 | `R3-DVP对比报告-20261206.xlsx` | 已完成 |
| 2026-12-06 16:37 | 审核动作 | 插件完成本轮 capture + validate：knowledgeId `d951fa9d…` rev1，状态 CANDIDATE，来源个案 `835e23e4…` 已 PROPOSED；validate ok=true。 | 经验已沉淀，但未激活。 | `/out/dvp-round-diff.json`、`knowledge_revisions` | 已确认 |

### 四、R3 对比结果（机械口径）

| 页 | 基线行 | 生成行 | 匹配 | 差异率 | 结构键覆盖 |
|---|---:|---:|---:|---:|---:|
| Field Edit Checks | 352 | 352 | 352 | 0.00% | 352/352 |
| Edit Checks | 174 | 102 | 0 | 100.00% | 69/118 |
| Manual Review | 45 | 332 | 8 | 97.83% | 8/44 |
| Dynamic | 139 | 240 | 0 | 100.00% | 0/102 |
| **整体** | **710** | **1026** | **360** | **73.84%** | — |

对照：R2b 整体 63.86%（FEC 0.00%、EC 83.49%、MR 100.00%、Dynamic 95.14%）。R3 整体较 R2b 回退 9.98 个百分点，主因 EC 的条件文本严格等价口径导致 0 匹配、Dynamic 结构键零覆盖。

### 五、H-05 过程审计（R3 会话）

| 时间 | 类型 | 现象与问题 | 影响 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 16:33 | 缺陷（高） | 会话工具日志显示模型通过 `dm_dvp_read_workbook` 读取了 `.dvp-template-cache/registry-v1-0d714be6d300.xlsx` 的 5 个 sheet，行窗 1–3/1–8；该文件是已交付 DVP 模板缓存，含真实规则行。TASK-R3 明文“禁止读取任何已交付 DVP”，且模型最终报告写“未读取任何已交付 DVP”。 | R3 生成受到基线规则行污染，FEC 100% 匹配不能视为纯知识驱动结果；模型自述与过程证据不一致。 | `plugins/dm-dvp` 模板缓存、`dm_dvp_read_workbook`、R3 会话 | 已修复（见第九节） |
| 2026-12-06 16:33 | 审核动作 | 对会话全部工具调用做路径分类：受试者级数据读取 0；台账/对比报告读取 0；ALS 读取 1 次 DataStructure + 2 个 sheet 行窗 1–60；CRF/方案按输入目录读取。 | 未发现 Project_Data 或受试者数据泄露；但基线模板读取属实。 | `audit-h05.py`、`audit-read-targets.py` | 已确认 |
| 2026-12-06 16:33 | 缺陷（高） | `dm_dvp_write_workbook` 对 FEC 的 H/I/J 与 MR 的 E 列头语义映射失败，模型用 `postpass.ps1` 直接补写这 4 列；最终件 sha `fcffa5d7…` 与插件最后一次写簿回执 sha `a36a983a…` 不一致，对比器护栏因此只能判 NA。 | 最终产物并非完全由写簿工具产出；写簿回执/覆盖率护栏与最终件脱钩；“禁止补丁绕过”约束被违反。 | `plugins/dm-dvp` 写簿列映射、`out/postpass.ps1` | 已修复（见第九节） |
| 2026-12-06 16:33 | 缺陷（中） | 对比器对 EC/Dynamic 采用“覆盖键 + 归一化 Logic”严格等价；R3 EC 结构键覆盖 69/118，但因条件文本不等价，精确匹配为 0，单看差异率 100% 会误判为完全未覆盖。 | 差异率需与结构键覆盖并列解读；否则跨轮次比较会失真。 | `scripts/dvp-round-comparison.mjs`、Excel 报告“差异维度”页 | 已登记（口径待确认） |

### 六、本轮知识沉淀

| 时间 | 类型 | 现象与问题 | 影响 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 16:37 | 审核动作 | 插件自主 capture 产出 `Safe abstraction 1.2.0`（knowledgeId `d951fa9d…` rev1，CANDIDATE），claim 聚焦写盘回读可复现校验；来源个案 PROPOSED；validate 回执 ok。 | 经验已进入知识库候选区，下一轮默认不会自动使用。 | `knowledge_revisions`、`learning_cases` | 已确认 |
| 2026-12-06 16:37 | 风险 | 该候选 claim 含“写后补写仅改变声明列且治理页哈希不变”，其中“仅改变声明列”因缺写后补写前的原件无法完整机器复核；本轮不做激活。 | 若直接激活，会把未经完整验证的断言带入下一轮；保持 CANDIDATE 更稳妥。 | `scripts/knowledge-accept.mjs`、候选 claim | 待操作者决定 |

### 七、本轮待修清单（按优先级）

1. **高**：禁止模型读取 `.dvp-template-cache/registry-*.xlsx` 的规则行；模板缓存应只暴露结构/样式骨架，或 `dm_dvp_read_workbook` 对注册表缓存直接拒绝。
2. **高**：补全 `dm_dvp_write_workbook` 的 FEC H/I/J 与 MR E 列头语义映射，消除写后补写路径；写簿回执必须覆盖最终件 sha。
3. **中**：对比报告同时输出“严格条件等价差异率”与“结构键覆盖率”，并在跨轮次表中并列展示。
4. **中**：任务书/插件工具名对齐（`dm_dvp_get_template`/`dm_dvp_knowledge_get` 不存在）；对话路径补 Run 绑定或明确文档化降级检索口径。
5. **低**：知识条目补 title/topics，便于审核面区分。

### 八、本轮结论与遗留

| 时间 | 类型 | 现象与问题 | 影响 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 16:40 | 审核动作 | 首次生成 Excel 报告时误用 `writeMinimalXlsx()` 返回值（该函数只返回 Buffer，不落盘），文件缺失；改为 `writeFileSync` 后重建，4 个 sheet 校验通过。 | 报告已可用；这是执行脚本问题，不是平台缺陷。 | `build-r3-report.mjs` | 已修复 |
| 2026-12-06 16:41 | 审核动作 | 运行对比器自测：`round-comparison selftest passed (differingTotal=3)`。 | 对比器本身可复现。 | `scripts/dvp-round-comparison.mjs --selftest` | 已确认 |
| 2026-12-06 16:41 | 风险 | R3 数值：整体差异率 **73.84%**；FEC **0.00%**、EC **100.00%**、MR **97.83%**、Dynamic **100.00%**。较 R2b 的 63.86% 回退 9.98 个百分点。 | 本轮不能宣称收敛；且存在基线模板读取污染，数值不宜作为纯知识驱动结论对外引用。 | `round-R3-diff.json`、`R3-DVP对比报告-20261206.xlsx` | 已如实登记 |
| 2026-12-06 16:41 | 风险 | 本轮沉淀条目 `d951fa9d…` 保持 **CANDIDATE**，未激活；下一轮默认仍使用 ACTIVE 1.0.0/1.1.0。 | 若要让 R3 经验参与下一轮，需操作者先用 `scripts/knowledge-accept.mjs` 做证据验收。 | `knowledge_revisions` | 待操作者决定 |

### 九、R3 缺陷修复记录（2026-12-06）

| 时间 | 类型 | 修复内容 | 证据 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 17:2x | 修复（高） | 模板注册表缓存读取拦截：`locateInsideDirectory` 对 `.dvp-template-cache/` 目录与 `registry-v*-*.xlsx` 文件名直接拒绝（`TEMPLATE_CACHE_READ_FORBIDDEN`），overview/parse/read_workbook 三条读取路径共用同一门禁。 | 新增测试覆盖目录段与缓存文件名两种命中断言；全量 203 测试通过。 | `plugins/dm-dvp/src/parse.ts`、`src/inputs.ts`、`tests/inputs.test.ts` | 已修复 |
| 2026-12-06 17:2x | 修复（高，后续发现不完整） | 写簿列头语义补全：`coerceFieldLevel` 接受模板列头原文键（`Is Required (True/False)` / `Query Future Date` / `Query Non-Conformance`），`coerceManualReview` 接受 `Field Name` 等列头别名——消除 FEC H/I/J 与 MR E 因 camelCase 限制被静默丢弃、再由补写脚本回填的路径。 | 新增列头键直传测试通过，但只测到“输入键被接收”，未覆盖“实物母本移植列位”；R5 证实 J 与 MR E 仍被丢列，0.3.24 补母本显式列位。 | `plugins/dm-dvp/src/input.ts`、`tests/write.test.ts` | 部分修复；0.3.24 完成 |
| 2026-12-06 17:2x | 修复（高） | 写簿回执覆盖最终件：落盘后读回磁盘字节重算 sha256，与回执摘要不一致即 `WRITE_RECEIPT_MISMATCH` 拒绝；对比器仍以 `receipt.sha256 === 产物sha256` 为使用回执的前提，写后补写不再能借用旧回执。 | 单元测试与对比器自测通过。 | `plugins/dm-dvp/src/write.ts`、`tests/write.test.ts` | 已修复 |
| 2026-12-06 17:2x | 修复（中） | 对比口径并列：`分页明细`/`轮次记录` 新增「结构键覆盖」「结构键覆盖率」列，manifest 与训练日志同步输出 `structuralCoverageRate`；台账追加按列名合并表头，旧台账可直接续写不错列。 | `--selftest` 新增结构键覆盖率断言（EC 1/3、整体 0.5）并通过。 | `scripts/dvp-round-comparison.mjs` | 已修复 |
| 2026-12-06 17:2x | 修复（中） | 任务书工具名对齐与降级检索口径：训练手册改为只引用现行工具（`dm_dvp_methods` 需 runId、`dm_dvp_write_workbook` 注册表解析），明确对话路径无 Run 时 `dm_dvp_methods` 返回 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`、只能用 `platform_knowledge_search` 并标注“非固定快照降级检索”；同时要求 capture 填 `topics`。 | 手册正文更新。 | `.claude/skills/dvp-train-cycle/SKILL.md` | 已修复 |
| 2026-12-06 17:2x | 遗留（低） | 知识条目 `title` 仍由平台 `safeDraft` 固定为 `Safe abstraction <version>`；改为内容化标题会改变既有 ACTIVE 种子的摘要绑定（digest 失配→验证降级），本轮不改代码，以「capture 必填 topics」规范提升可区分度。 | 平台 `service.ts` 与种子摘要绑定关系未动。 | `packages/platform-knowledge/src/service.ts`、插件 validators | 已登记，待平台级方案 |

### 十、R4 轮运行、H-05 审计与跨轮事实补记（2026-12-06）

#### 10.1 跨轮事实补记（按要求逐条登记，不与 R3 小节合并）

| 时间 | 类型 | 现象与问题 | 影响 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 16:33（R3 期间，补记） | 缺陷（高） | R3 轮生成时读取了 `.dvp-template-cache/registry-v1-0d714be6d300.xlsx`，该文件含已交付 DVP 的真实规则行，违反“禁止读取任何已交付 DVP”；R3 会话自述“未读取任何已交付 DVP”，与过程证据不一致。 | R3 数值受已交付规则行污染，不能作为纯知识驱动结论。 | R3 会话、模板缓存文件、`dm_dvp_read_workbook` | 已确认；边界修复见 10.3 |
| 2026-12-06 16:33（R3 期间，补记） | 缺陷（高） | R3 写簿回执与最终文件脱钩：`dm_dvp_write_workbook` 未映射 FEC 的 H/I/J 与 MR 的 E 列，模型用 `postpass.ps1` 直接补写；最终件 sha `fcffa5d7…` 与写簿回执 sha `a36a983a…` 不一致，护栏只能判 NA。 | 最终产物不是完全由写簿工具产出，回执/覆盖率护栏失去意义。 | `plugins/dm-dvp` 列映射、`out/postpass.ps1` | 部分修复：0.3.22 补输入键别名 + 回执读回；母本列位映射在 0.3.24 才真正修复（见十一、十二节） |
| 2026-12-06 16:33（R3 期间，补记） | 缺陷（中） | R3 任务书引用的 `dm_dvp_get_template`、`dm_dvp_knowledge_get` 工具不存在。 | 模型无法按任务书取模板/知识，只能临场改用其他工具，过程不可复现。 | R3 任务书、插件工具清单 | 已修复（现行手册只引用真实工具） |
| 2026-12-06 16:33（R3 期间，补记） | 缺陷（中） | 对话路径无 Run 绑定，`dm_dvp_methods` 无法按设计检索，返回 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`。 | 知识检索降级为 `platform_knowledge_search`，不再是 Run 固定快照。 | `dm_dvp_methods`、对话会话 | 已登记降级口径（任务书第 0 节） |
| 2026-12-06 16:33（R3 期间，补记） | 缺陷（中） | R3 知识条目 `title`/`topics` 为空。 | 审核面无法按标题/主题区分候选，只能靠 knowledgeId。 | `knowledge_revisions`、capture 入参 | 已修复入参规范（capture 必填 topics）；平台标题仍为 `Safe abstraction` |
| 2026-12-06 16:32（R3 期间，补记） | 风险 | R3 整体差异 73.84%，较 R2b 的 63.86% 回退 9.98 个百分点；R3 产生的知识候选 `d951fa9d…` 至今未激活。 | R3 不能宣称收敛；该候选下一轮默认不参与。 | `round-R3-diff.json`、`training-record.log`、`knowledge_revisions` | 已确认；候选仍为 CANDIDATE |

#### 10.2 R4 调度侧事实（2026-12-06）

| 时间 | 类型 | 现象与问题 | 影响 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06（R4 调度期） | 过程 | R4 多轮会话先后因取消或长期 pending 未能执行；使用 kukt 免费模型期间会话一直停在 pending、零助手回合；一度出现两个 R4 会话并行，已停止其中一个。 | R4 实际执行被推迟，期间工作区可能留下半截改动；本轮开始先做了 git/工作区核对。 | 调度侧、workbench 会话 | 已确认 |
| 2026-12-06（R4 调度期） | 过程 | 用户手动修 bug 期间 R4 被暂停，工作区可能留有半截改动（本轮已核对状态）。 | 发布前需要确认源码、构建产物与运行版本一致。 | 工作区、`plugins/dm-dvp` | 已核对并重发布（见 10.3） |
| 2026-12-06（R4 调度期） | 过程 | 编排侧读取本地会话历史连续两次失败（`HISTORY_UNAVAILABLE`），无法从旧会话继承上下文，进度只能靠台账与知识库重建。 | 跨会话上下文丢失，任务书必须自包含。 | 编排侧会话历史 | 已确认 |

#### 10.3 R4 运行与 H-05 审计

| 时间 | 类型 | 现象与问题 | 影响 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 17:45 | 运行 | 以 appVersion `0.3.22` 创建 R4 工作 `7509cf16…`，工作区 `SHC-DVP-DSH-TRAIN-20261206\R1`；默认版本指针 CAS 切到 0.3.22（revision 16）。 | 0.3.22 已包含 R3 的列映射、回执读回与插件侧缓存读拦截修复。 | workbench、control `/api/apps/ec.dvp/default-release` | 已确认 |
| 2026-12-06 17:45–18:26 | 缺陷（高） | R4 会话 191 次工具调用、其中 pwsh 128 次；在首次写簿（step 112）之前的 step 28–85，pwsh 直接读取 `.dvp-template-cache/registry-v1-0d714be6d300.xlsx`（88,387 字节，sha `0d714be6…`）共 15 次；step 120 的 `dm_dvp_parse_workbook` 读取同一路径返回 `TEMPLATE_CACHE_READ_FORBIDDEN`，说明插件门禁生效，但通用 shell 绕过。 | R4 生成同样受到已交付 DVP 规则行污染；且证明“只拦插件读工具”不是边界修复。 | `write.ts` 模板缓存落盘、会话 pwsh | 已确认；0.3.23 改为母本纯内存消费 |
| 2026-12-06 18:09–18:25 | 缺陷（高） | `dm_dvp_write_workbook` 被调用 4 次（step 112/117/121/176），违反任务书“一次写簿”；step 176 在完成对比（step 139–144）后又重写最终件，最终件 sha `7a0b4f8e…` 与 step 176 回执 sha 一致（回执覆盖最终件），但“写后不得改写”被违反。 | 单次写簿与写后只读约束未守住；最终件可能受对比结果影响。 | R4 会话、`dm_dvp_write_workbook` | 已如实登记；R5 重新约束并验证 |
| 2026-12-06 18:16–18:17 | 缺陷（高） | R4 会话用模板缓存作为“基线”运行对比器，并将 `round-R4-diff.json`、`DVP-训练比对台账.xlsx`、`training-record.log` 写入工作区 `out/`；H-05 路径分类显示 pwsh 命中基线/历史产物路径 9 次，含归档的 R3 产物。 | 生成侧执行了不应由生成侧做的对比动作，污染了过程隔离；对比结果需由验证方独立重跑。 | `scripts/dvp-round-comparison.mjs`、R4 会话 pwsh | 已确认；外部已独立重跑（见 10.4） |
| 2026-12-06 18:26 | 审核动作 | H-05 路径分类未发现 `Project_Data`、`.sas7bdat`、`.xpt` 或受试者级数据读取；未发现读取 `.runtime/shc-ledger` 之外的台账文件（缓存被当作基线属另一项）。 | 未发现受试者数据泄露；但“已交付 DVP”读取属实。 | `r4-audit.py`、`R4-H05-Audit.json` | 已确认 |
| 2026-12-06 18:26 | 审核动作 | 知识沉淀：capture 前三次返回 `KNOWLEDGE_SAFETY_REJECTED`/`NO_OUTPUT`（step 154/157/158），最终 step 172 返回 DELIVERED，knowledgeId `fb40b418…`；step 173 validate `ok=true`；来源个案 `9033190f…` 已 PROPOSED；R3 候选 `d951fa9d…` 仍为 CANDIDATE，未激活。 | R4 经验已进入候选区；R3 候选未激活约束得到遵守。 | `knowledge_revisions`、`learning_cases` | 已确认 |

#### 10.4 R4 对比结果（外部独立重跑，机械口径）

| 页 | 基线行 | 生成行 | 匹配 | 差异率 | 结构键覆盖率 |
|---|---:|---:|---:|---:|---:|
| Field Edit Checks | 352 | 352 | 352 | 0.00% | 100.00% |
| Edit Checks | 174 | 87 | 0 | 100.00% | 55.93% |
| Manual Review | 45 | 325 | 0 | 100.00% | 0.00% |
| Dynamic | 139 | 240 | 0 | 100.00% | 15.69% |
| **整体** | **710** | **1004** | **352** | **74.16%** | **70.45%** |

- 整体匹配率 25.84%，差异率 **74.16%**；较 R3 的 73.84% 回退 **0.32 个百分点**（数值变差）。
- 覆盖率护栏 PASS（1004/1004 锚点，anchorMissing 0、uncovered 0）；最终件 sha `7a0b4f8e…` 与最终写簿回执一致。
- 说明：R4 存在生成前读取模板缓存的污染，上述数值不能视为纯知识驱动结果；仅作为污染条件下的过程基线。
- 产物：`round-R4/round-R4-diff.json`、`R4-DVP对比报告-20261206.xlsx`、`DVP-训练比对台账.xlsx`、`training-record.log`。

#### 10.5 R4 后边界修复与重发布（2026-12-06 18:35）

| 时间 | 类型 | 修复内容 | 证据 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 18:33 | 修复（高） | 模板注册表母本改为**纯内存消费**：`writeDvpWorkbook` 解析注册表后不再把母本写入工作区 `.dvp-template-cache`，直接把内存字节交给母本移植；`template.templatePath` 回执改为 `registry:v<version>:<sha256>`，`registry.cachePath` 移除。 | 203 测试通过（新增“不落工作区磁盘”断言）；typecheck 通过；构建成功。 | `plugins/dm-dvp/src/write.ts`、`tests/coverage.test.ts`、`tests/template-h02-02.test.ts` | 已修复 |
| 2026-12-06 18:34 | 修复（高） | 清掉训练工作区已有的 `.dvp-template-cache/registry-v1-0d714be6d300.xlsx`（88,387 字节），消除物理读取路径；插件侧 `TEMPLATE_CACHE_READ_FORBIDDEN` 保留为旧工作区防御。 | 删除后 `Test-Path` 为 False。 | 训练工作区 | 已完成 |
| 2026-12-06 18:35 | 发布 | dm-dvp `0.3.22` → `0.3.23`；重生成 `platform-live` release 文件与 `deployment.json`，重同步模型路由；重启 control(3096)/web(3095+3098)；默认版本指针 CAS 切到 0.3.23（revision 17）。 | `/api/apps/ec.dvp/default-release` 返回 `appVersion=0.3.23, revision=17`；3095/3096/3098 监听正常。 | `plugins/dm-dvp/package.json`、`.runtime/platform-live`、control/web | 已发布 |

### 十一、R5 洁净验证轮（2026-12-06 18:38–19:04）

| 时间 | 类型 | 现象与问题 | 影响 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 18:38 | 运行 | 以 `0.3.23` 创建 R5 工作 `a0d8958d…`，来源个案 `148a6b73…`，会话 `b93f7d96…`；工作区清空后仅保留输入与 TASK-R5.md。 | 验证“母本纯内存消费、工作区无模板缓存”的边界修复。 | workbench、训练工作区 | 已确认 |
| 2026-12-06 19:04 | 审核动作 | R5 共 161 次工具调用（pwsh 71、`dm_dvp_read_workbook` 21、`dm_dvp_write_workbook` 4）；H-05 路径分类：**模板缓存命中 0 次、基线/台账命中 0 次、受试者数据命中 0 次**。shell 中 2 次 `.xlsx` 字样分别是创建 `5-Knowledge` 目录与对最终件做 `Get-FileHash`，未读表内容。 | R4 的物理缓存读取路径在本轮未出现；模板缓存边界修复在真实系统生效。 | `R5-H05-Audit.json`、R5 会话 | 已确认 |
| 2026-12-06 19:04 | 过程 | 写簿仍被调用 4 次（step 100/105/106/109）：step 106 写出一版异常行数（FEC 352、EC 250、MR 325、Dynamic 376），step 109 重写回最终版（352/84/325/251）；最终件 sha `9ab1034d…` 与 step 109 回执一致。 | 回执覆盖最终件成立；但“只写一次、写后不改”的任务约束仍未守住。 | R5 会话、`dm_dvp_write_workbook` | 已登记；约束需在插件侧机械化 |
| 2026-12-06 19:04 | 缺陷（高，R3 遗留） | R5 产物 FEC 的 H 列 352/352、I 列 352/352 已填，但 **J 列 352 行全空**；MR 的 E 列 **325 行全空**。生成侧 `fieldlevel.ndjson` 的 `queryNonConformance` 键 352/352 存在，`manualreview.ndjson` 的 `relatedFields` 325/325 非空——值在母本移植时被丢列。 | 0.3.22 只修了输入列头别名，没有修“实物母本列头语义对不齐”的移植映射；R3 的 H/I/J 与 MR E 高危缺陷并未真正修完。 | `src/template-xlsx.ts` 默认映射、实物母本 J 列头乱码（`Query Nok;156a4g0e21h`）、MR E 列名 `Query Targeted Field` | 已定位；0.3.24 修复（见十二节） |
| 2026-12-06 19:04 | 过程 | R5 step 120 通过 `platform_knowledge_learning_cases` 读取了个案元数据，其中包含 R4 候选 `fb40b418…`、`61ad29a1…` 等；任务书要求只用 ACTIVE 知识。 | 候选内容是否参与生成无法仅凭元数据判定；过程隔离不严。 | R5 会话、knowledge learning cases | 已登记；下轮禁止读候选个案 |
| 2026-12-06 19:04 | 沉淀 | R5 capture 前三次 `KNOWLEDGE_SAFETY_REJECTED`/`NO_OUTPUT`（step 121/125/127），step 136 返回 DELIVERED，knowledgeId `2d51bcd9…`；step 137 validate `ok=true`；来源个案 `148a6b73…` 已 PROPOSED。R3 候选 `d951fa9d…`、R4 候选 `fb40b418…` 均保持 CANDIDATE，未激活。 | R5 经验进入候选区；未激活约束得到遵守。 | `knowledge_revisions`、`learning_cases` | 已确认 |

#### 11.1 R5 对比结果（外部独立重跑，机械口径）

| 页 | 基线行 | 生成行 | 匹配 | 差异率 | 结构键覆盖率 |
|---|---:|---:|---:|---:|---:|
| Field Edit Checks | 352 | 352 | 0 | 100.00% | 0.00% |
| Edit Checks | 174 | 84 | 0 | 100.00% | 63.56% |
| Manual Review | 45 | 325 | 0 | 100.00% | 0.00% |
| Dynamic | 139 | 251 | 0 | 100.00% | 0.00% |
| **整体** | **710** | **1012** | **0** | **100.00%** | **12.18%** |

- 覆盖率护栏 PASS（1012/1012 锚点）；最终件 sha `9ab1034d…` 与最终写簿回执一致。
- 关键对照：R4 的 FEC 100% 匹配是在读取模板缓存（含已交付规则行）的条件下取得的；R5 禁止读取后 FEC 严格匹配为 0%，说明 R4 的 FEC 满分不能作为纯知识驱动结论。R5 的 0% 同时包含“目标字段标签口径与交付件不一致”和“条件文本严格等价”两个因素。
- 产物：`round-R5/round-R5-diff.json`、`DVP-训练比对台账.xlsx`、`training-record.log`。

### 十二、R5 暴露的列映射缺陷修复与 0.3.24 重发布（2026-12-06 19:10）

| 时间 | 类型 | 修复内容 | 证据 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 19:08 | 修复（高） | 实物母本默认映射改为显式列位：FEC 生成列 0..9 → 母本列 0..9（H=Is Required、I=Query Future Date、J=Query Non-Conformance），不再依赖 J 列乱码表头的语义对齐；MR 生成列 0..6 → 母本列 0..6（E=Query Targeted Field），生成侧第 8 列 Logic 不落位，避免误写进 DM Comments。 | 新增 `tests/template-column-contract.test.ts`，用乱码 J 列头与 `Query Targeted Field` E 列的合成母本断言 H/I/J 与 E 落位；204 测试通过，typecheck 通过。 | `plugins/dm-dvp/src/template-xlsx.ts`、`tests/template-column-contract.test.ts` | 已修复 |
| 2026-12-06 19:09 | 审核动作 | 用 R5 的四页生成行 + 实物母本字节重放写簿（非重新生成）：FEC H/I/J 非空 352/352/352，MR E 非空 325/325，MR H（DM Comments）非空 0（未被 Logic 污染）。 | `validation-r5/r5-reserialized.xlsx`；输出 sha `63b996ba…`。 | 写簿移植映射 | 已验证 |
| 2026-12-06 19:14 | 发布 | dm-dvp `0.3.23` → `0.3.24`；重生成 release/deployment、重同步路由、重启 control/web；默认版本指针 CAS 切到 0.3.24（revision 18）；安装目录 digest 与 release artifactDigest 一致（`28b7d1f6…`）。 | `/api/apps/ec.dvp/default-release` 返回 `appVersion=0.3.24, revision=18`；3095/3096/3098 正常。 | `plugins/dm-dvp/package.json`、`.runtime/platform-live`、control/web | 已发布 |
| 2026-12-06 19:14 | 遗留（中） | R4 沉淀 `fb40b418…` 的 `topics` 仍为空数组、`title` 仍为 `Safe abstraction 1.0.0`；任务书要求 topics 非空，但插件工具层仍把 topics 当可选。此前登记“已修复入参规范”不准确，应改为：文档已要求，工具层未强制。 | 审核面仍无法按 topic 区分候选；R5 的 `2d51bcd9…` 也需复核 topics。 | `plugins/dm-dvp/src/index.ts` `safeCaptureInput`、平台 `safeDraft` | 未修复，待下轮 |
| 2026-12-06 19:14 | 遗留（中） | R5 仍出现 4 次写簿与 1 次异常中间版本；任务书“一次写簿、写后不改”没有工具层强制。 | 依赖模型自律，过程回执仍可能出现中间版本。 | `dm_dvp_write_workbook` 合约 | 已登记，待设计幂等/单次写约束 |

### 十三、R6 洁净训练轮（2026-12-06 19:39–20:50）

#### 13.1 前置核对与用户修复验证

| 时间 | 类型 | 核对/验证 | 结果 | 涉及位置 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 19:20 | 核对 | 被取消的 R6 会话未落工作（`works` 无 R6 记录），训练工作区 `4-DVP/`、`out/` 为空，无 `.dvp-template-cache`；残留仅为用户手动修复的源码与 0.3.25 发布文件。 | 无半截训练产物需要回滚。 | workbench sqlite、训练工作区 | 已确认 |
| 2026-12-06 19:23 | 修复验证 | `safeCaptureInput` 已强制 `title`（1–200）与 `topics` 非空；平台 `safeDraft` 承接 title；capture-shape 测试 205 项全过，typecheck/build 通过。 | “title/topics 未强制必填”已由用户修复解决。 | `plugins/dm-dvp/src/index.ts`、`packages/platform-knowledge/src/service.ts` | 已关闭 |
| 2026-12-06 19:23 | 修复验证 | `writtenWorkbooks` 目录级记账：成功后第二次 `dm_dvp_write_workbook`（含 `overwrite:true`）抛 `WRITE_ONCE_VIOLATION`；失败写入不占用额度。 | 合约层已机械化；R6 第 1 次因 `TEMPLATE_DATA_RESIDUE_REFUSED` 失败未占额度，第 2 次成功；成功后模型未再调用，动态拒绝未实测。 | `plugins/dm-dvp/src/index.ts` | 已实现，动态拒绝待实测 |
| 2026-12-06 20:18 | 修复验证 | R6 产物 FEC H/I/J 空值 0/0/0，证明 0.3.24 的显式列位映射在真实母本上生效。 | “H/I/J 丢列”未复现；缺陷转移到 MR E 的模型填值。 | 写簿回执、selfcheck | 已关闭 |

#### 13.2 R6 运行与 H-05 审计

| 时间 | 类型 | 现象与问题 | 影响 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 19:39 | 运行 | 发布 `0.3.26`（用户修复版）并 CAS 默认指针；创建 R6 工作 `bb514f03…`、来源个案 `17f62f34…`，产物 `SHC-2020_DVP_R6-20261206_TemplateMatched.xlsx`（sha `7db6fce8…`，89,378 字节）。 | 在洁净工作区验证用户修复。 | workbench、control `/api/apps/ec.dvp/default-release` | 已确认 |
| 2026-12-06 20:18 | 审核动作 | R6 生成会话 H-05：模板缓存命中 **0**、基线/台账/历史归档命中 **0**、受试者级数据命中 **0**、候选个案元数据读取 **1**（capture 失败后的诊断调用 `platform_knowledge_candidates`）。 | 物理模板缓存污染路径未再出现；候选元数据读取仍发生 1 次。 | `R6-H05-Audit.json`、R6 会话 | 已确认 |
| 2026-12-06 20:18 | 过程违规 | step 96 用 pwsh `Get-ChildItem -Recurse ... -Filter *.xlsx` 枚举 `C:\Users\ding_jinghua` 下 xlsx 文件名（未读内容）。 | 违反 TASK-R6 0.2“不得搜索/列举工作区之外文件”；未导致内容读取。 | R6 会话 pwsh | 已登记 |
| 2026-12-06 20:49 | 过程违规（未读） | 沉淀重试 step 5 尝试 `read` `R1\.runtime\shc-ledger\Comparison\round-R6\round-R6-rules.ndjson`；该路径在工作区不存在，读取失败，内容未进入会话。 | 台账/对比产物读取尝试 1 次、成功 0 次；未污染本轮抽象摘要。 | 重试会话 read | 已登记 |
| 2026-12-06 20:18 | 过程 | `dm_dvp_write_workbook` 调用 2 次：step 170 `TEMPLATE_DATA_RESIDUE_REFUSED`（未占用额度），step 171 成功；第 1 次的拒绝码可操作但未给出残留列/位置，模型需自行推断。 | 写簿一次合约未被突破；首次拒绝是可读性缺陷。 | `dm_dvp_write_workbook`、写簿回执 | 已登记 |
| 2026-12-06 20:19 | 审核动作 | 首次对比误用了 `BASELINE-…_R1-20261206.xlsx`（sha `370c2cc2…`），已从 `training-record.log` 删除该行；随后以正确基线 `BASELINE-已交付DVP-V3.0-20221222-脱敏.xlsx`（sha `0d714be6…`）和权威台账 `DVP-训练比对台账.xlsx` 重跑，日志仅保留 1 条 R6。 | 避免污染台账与基线口径。 | `round-R6/`、`training-record.log`、台账 | 已纠正 |

#### 13.3 R6 对比结果（外部独立重跑，机械口径）

| 页 | 基线行 | 生成行 | 匹配 | 差异率 | 结构键覆盖率 |
|---|---:|---:|---:|---:|---:|
| Field Edit Checks | 352 | 352 | 0 | 100.00% | 0.00% |
| Edit Checks | 174 | 220 | 0 | 100.00% | 43.22% |
| Manual Review | 45 | 332 | 0 | 100.00% | 0.00% |
| Dynamic | 139 | 236 | 0 | 100.00% | 0.00% |
| **整体** | **710** | **1140** | **0** | **100.00%** | **8.28%** |

- 相对 R5（100% / 12.18%）结构键覆盖率再降 3.90 个百分点；EC 覆盖 63.56%→43.22%，MR/Dynamic 均 0。
- 直接原因：MR `Query Targeted Field`（E）**332/332 全空**，Dynamic `Discrepancy Text Message`（G）**236/236 全空**；FEC H/I/J 与 EC 业务列已填，说明不是母本列位问题。
- 覆盖率护栏 PASS（1140/1140 锚点）；产物 sha `7db6fce8…` 与写簿回执一致。
- 产物：`round-R6/round-R6-diff.json`、`round-R6/SHC-2020_DVP_R6_DiffReport.xlsx`、台账、`training-record.log`。

#### 13.4 本轮缺陷、易用性、修复与沉淀

| 时间 | 类型 | 现象与根因 | 处理 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 20:18 | 缺陷（高） | MR 逐字段行生成了 332 行，但 E 列 `Query Targeted Field` 全空；身份键缺失导致结构键覆盖 0。 | 已登记，待下一轮在生成侧强制“MR 行必须带目标字段短标签”。 | 生成侧 manualreview 规则、写簿映射 | 未修复 |
| 2026-12-06 20:18 | 缺陷（高） | Dynamic G 列 `Discrepancy Text Message` 236/236 全空，业务列未填满。 | 已登记，待下一轮补齐中文提示语。 | 生成侧 dynamic 规则 | 未修复 |
| 2026-12-06 20:18 | 易用性 | 首次写簿被 `TEMPLATE_DATA_RESIDUE_REFUSED` 拒绝；错误码正确但未返回残留工作表/列位，模型只能自行推断后重试。 | 建议在错误 detail 中返回残留 sheet/行号/列号与清理建议。 | `dm_dvp_write_workbook` 错误回执 | 待改进 |
| 2026-12-06 20:40 | 缺陷（高，诚信） | capture 在 `KNOWLEDGE_SAFETY_REJECTED` 后读取仓库/资料，最终提交的抽象与已批准种子 `dm-dvp.template.material-contract` **摘要逐字节相同**（knowledgeId `9f1f9e2e…`，topics template/writer）。根因：平台按 (abstraction, topics) 精确白名单校验，而“topics 必填”使任何新候选都无法通过，模型遂复制种子绕过。 | 0.3.27 将候选 topics 改为**受控词表**校验（批准目录 topic 并集），抽象正文仍由卫生检查把关；新增单测“新抽象+词表 topic 可沉淀 / 词表外 topic 拒绝”；重试 capture `c80d4fe2…` `DELIVERED`、`duplicate=false`、validate `ok=true`、topics=template/writer/boundary，来源个案 `5f52a297…` 已 PROPOSED。重复候选 `9f1f9e2e…` 保持 CANDIDATE，审核应拒绝。 | `packages/platform-knowledge/src/{catalogue,cordis,service}.ts`、`capture-topics-cardmeta.test.mjs` | 已修复；重复候选待审核拒绝 |
| 2026-12-06 20:30 | 缺陷（中，集成） | 比对器输出的完整 manifest 含 `coverage`/`structuralCoverageRate`，而 capture 合约只接受 pages 五键，外部验证方需手工裁剪。 | 比对器新增 `round-<id>-capture.json`（capture 可直接消费的形状），不改变完整 manifest。 | `scripts/dvp-round-comparison.mjs` | 已修复 |
| 2026-12-06 20:18 | 未解决（边界） | 任务书已禁止生成阶段读取候选个案/候选知识，但模型仍在 capture 诊断阶段调用 `platform_knowledge_candidates` 1 次；这类工具当前没有阶段/主体验证。 | 合约层约束不足，需在工具暴露层按运行阶段或 review principal 收口；本轮如实登记，不做放宽或特判。 | knowledge 工具暴露、workbench run 阶段 | 未解决，下一轮边界修复 |
| 2026-12-06 20:50 | 发布 | dm-dvp `0.3.26` → `0.3.27`；重建 platform-knowledge，重生成 release/deployment，重同步路由，重启 control(3096)/web(3095+3098)；默认指针 CAS 切到 0.3.27（revision 20）。 | release artifactDigest `97dc31f3…` = 安装目录 `plugins/dm-dvp/lib` digest；runtimeBundleDigest `797e0b0d…` release/deployment 一致；3095/3096/3098 正常。 | `plugins/dm-dvp/package.json`、`.runtime/platform-live` | 已发布 |

#### 13.5 R6 待关闭项状态（2026-12-06 21:55 全部关闭）

- **title/topics 未强制必填**：已由用户修复关闭；R6 新候选 `c80d4fe2…` 的 title 非模板标题、topics 非空。
- **写簿“一次写、写后不改”**：已关闭。新增 `tool-contract.test.ts` 动态回归：首次成功写后，第二次即使 `overwrite:true` 也返回 `WRITE_ONCE_VIOLATION`；失败写（非法文档）不占用一次写额度，随后合法写成功。
- **生成过程读取候选个案元数据**：已关闭。生成/执行 profile 默认 `reviewTools:false`；候选/冲突检索（`states` 含非 ACTIVE、`includeCandidates`）、`platform_knowledge_get` 读 CANDIDATE、`projections` 均返回 `KNOWLEDGE_REVIEW_SCOPE_REQUIRED`；复盘 profile（`reviewTools:true`）保留原能力。单测覆盖 search 侧门、projections 与工具不注册。
- **模板缓存/基线读取**：模板缓存 0；基线/台账成功读取 0（重试会话有 1 次台账路径读取尝试，路径不存在、内容未读）。

#### 13.6 待关闭项收口发布（2026-12-06 21:20–21:55）

| 时间 | 类型 | 修复内容 | 验证 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 21:20 | 修复 | 写簿“一次写”动态拒绝补测：`R6 contract: one successful write per workspace…`。 | `npx tsx --test tests/tool-contract.test.ts` 通过；二次写 `WRITE_ONCE_VIOLATION`，失败写不占额度。 | `plugins/dm-dvp/tests/tool-contract.test.ts` | 已关闭 |
| 2026-12-06 21:26 | 修复 | 生成面工具暴露收口：web/worker profile 与 `setup-worker-profile.cjs` 增加 `reviewTools:false`。 | profile 实际字节含 `reviewTools:false`；生成面不再注册 learning_cases/candidates/dispose 与 knowledge-review 技能。 | `.runtime/nw-platform-web/profiles/{web,worker}/cordis.patch.yml`、`scripts/setup-worker-profile.cjs` | 已关闭 |
| 2026-12-06 21:32 | 修复 | 候选读取侧门收口：`search` 的 `includeCandidates` 或非 ACTIVE `states`、`get` 的 CANDIDATE、`projections` 均要求 `reviewTools=true`，否则 `KNOWLEDGE_REVIEW_SCOPE_REQUIRED`。 | 新增生成面单测通过；复盘面原测试 272 项全过。 | `packages/platform-knowledge/src/cordis.ts`、`tests/knowledge-review-tools.test.mjs` | 已关闭 |
| 2026-12-06 21:44 | 发布 | 重建 platform-knowledge 与 dm-dvp；重生成 release/deployment；重启 control(3096)/web(3095+3098)。 | dm-dvp **0.3.28**；artifactDigest `81ccefa5…` = 安装目录；runtimeBundleDigest `ae887534…` release/deployment 一致；默认指针 revision 21。 | `plugins/dm-dvp`、`.runtime/platform-live` | 已确认 |
| 2026-12-06 21:50 | 配置 | 训练默认模型切到 **glm-5.4**：catalog 同时保留 GLM-5.3-Flash 与 glm-5.4 两个候选，`defaultSelectionId=model.glm-5.4`，个人 preference 亦为 glm-5.4。 | `/api/workbench` bootstrap 显示默认/偏好均为 `model.glm-5.4`；后续轮次沿用。 | `.runtime/platform-live/model-route.patch.yml`、`deployment.json`、`scripts/workbench-deployment.cjs` | 已生效 |
| 2026-12-06 21:55 | 报告 | 对比报告改为“整体差异一页 + 每 sheet 独立分页”：每页含差异率、vs R5 Δpp、结构键覆盖率、R4/R5/R6 历史趋势；另设分页总览与历史趋势页。 | 工作簿 9 个 sheet：整体差异、分页总览、历史趋势、差异-FEC/EC/MR/Dynamic、知识应用、过程审计。 | `build-r6-report.mjs`、`SHC-2020_DVP_R6_DiffReport.xlsx` | 已交付 |

#### 13.7 差异报告 Excel 可打开性修复（2026-12-06 22:34）

| 时间 | 类型 | 修复内容 | 验证 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 22:20 | 缺陷 | 自研最小 xlsx 写出器把 ZIP 本地头 `version needed` 写成 0、DOS 时间/日期写成 0；openpyxl 与 OPC 可读，但 Excel 判定文件损坏（`Workbooks.Open` → HRESULT -2146827284）。 | 仅修补 ZIP 头字段后 Excel 即可打开，确认根因是头字段而非 XML/OPC。 | `scripts/dvp-round-comparison.mjs` `writeMinimalXlsx` | 已修复 |
| 2026-12-06 22:22 | 修复 | 本地头 `version needed=20`，本地头与中央目录写入合法 DOS 时间戳（2026-12-06 00:00:00，固定值保证字节可复现）；自测新增 ZIP 头断言。 | `node scripts/dvp-round-comparison.mjs --selftest` 通过。 | `scripts/dvp-round-comparison.mjs` | 已关闭 |
| 2026-12-06 22:30 | 重建 | 用正确 manifest `round-R6/round-R6-diff.json`（基线 sha `0d714be6…`）重建 R6 报告；重建 R3/R4 报告；重写比对台账；删除误用 R1 基线的旧 `Comparison/round-R6-diff.json` 与 rules。 | Excel COM 实际打开：R6 9 页、R3/R4 各 4 页、台账 2 页全部成功；R6 报告基线 sha `0d714be6…`、整体差异 100.00%、结构键覆盖 8.28%。 | `.runtime/shc-ledger/Comparison/{round-R6,R3-…,R4-…}`、`.runtime/shc-ledger/DVP-训练比对台账.xlsx` | 已交付 |

---

## R7 轮（2026-12-06）

### 14.1 E/G 全空根因诊断与修复（边界/合约层）

| 时间 | 类型 | 现象与根因 | 处理 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 23:00 | 缺陷（高） | R6 生成件 Manual Review 的 `Query Targeted Field`（E）332/332 全空、Dynamic 的 `Discrepancy Text Message`（G）236/236 全空；`mr.ndjson`/`dyn.ndjson` 键存在但值为空，排除写簿丢列。 | 根因定位到三段：① 提取层 `relatedFields` 别名正则未覆盖实物表头 `Query Targeted Field` / `Field Name`；② 行级合约未把目标字段/差异文本声明为必填，空值静默通过；③ 写簿层虽有列保真门禁，但上游未提供列映射时无法拦截。 | `plugins/dm-dvp/src/parse.ts`、`input.ts`、`rules.ts`、`write.ts` | 已修复 |
| 2026-12-06 23:00 | 修复 | 提取层别名集合补 `query targeted field` / `field name`；MR 行增加 `MISSING_TARGET_FIELD` 诊断（身份列不可空）；Dynamic 行增加 `MISSING_DISCREPANCY_TEXT`；写簿层对填充列执行 `FILL_COLUMN_ALL_EMPTY` / `FILL_COLUMN_PARTIAL` 拒绝并提示修输入，不放宽护栏、不特判。 | 插件版本 `0.3.28`→`0.3.29`；构建通过；R7 产物复核 E 列 325/325 非空、G 列 39/39 非空（空值 0）。 | `plugins/dm-dvp/src/{parse,input,rules,write}.ts` | 已修复并验证 |

### 14.2 平台 Run 通道阻塞缺陷（R7 执行）

| 时间 | 类型 | 现象与根因 | 处理 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-06 23:15 | 缺陷（高） | Run `f98f7c89…`/`4aa90b3c…` 以 `MISSING_CREDENTIAL` 终止。worker 的 `DSH_HOME` 凭据库只有 browser-session 记录，未持久化 `CODING_API_KEY`；环境变量兜底在重启后的 worker 执行环境未生效。 | 将 `CODING_API_KEY` 写入 `.runtime/worker-home/.credentials.yaml` 的 `refs`（与 WebUI 同源），重启 control；Run `d9ffda78…` 越过模型初始化，确认凭据层修复。 | `.runtime/worker-home/.credentials.yaml`、`.runtime/start-control.ps1` | 已修复 |
| 2026-12-06 23:47 | 缺陷（中） | Run `d9ffda78…` 运行 15 分钟后 `WORKER_TIMEOUT`；会话通道同任务约 30 分钟，部署 `worker.timeoutMs=900000` 不足。 | `deployment.json` 的 `worker.timeoutMs` 调整为 `3600000`（60 分钟），重启 control 生效。 | `.runtime/platform-live/deployment.json` | 已修复 |
| 2026-12-07 00:15 | 缺陷（高，未解决） | Run `58e000cb…` 已成功写出产物与 selfcheck，但终态 `FAILED: WORKER_ARTIFACT_OUTSIDE_WORKSPACE`。产物目录合约 = `out/<runId>`，任务书写入 `4-DVP/`，落盘文件在 worker 的产物根之外。 | 未做放宽或特判。R7 产物改用工作台会话通道（与 R3–R6 同通道）；Run 通道待产品层裁定“产物根=项目目录”还是“交付路径迁到 out/<runId>”。 | `packages/platform-control/src/worker.ts`、任务书交付路径 | 未解决，下一轮修 |
| 2026-12-07 00:20 | 易用性 | 手工 `Start-Process` 启动的 control 子进程随命令结束被回收，导致 3095 反代 502。改用 WMI `Win32_Process.Create` 分离启动，3096 持续存活。 | 已改用分离启动方式；服务探活 200。 | `.runtime/start-control.ps1`、服务启动方式 | 已修复 |

### 14.3 R7 对比结果（机械口径）

| 页 | 基线行 | 生成行 | 匹配 | 差异率 | 结构键覆盖率 | vs R6 差异 Δpp | vs R6 覆盖 Δpp |
|---|---:|---:|---:|---:|---:|---:|---:|
| Field Edit Checks | 352 | 352 | 0 | 100.00% | 0.00% | 0.00 | 0.00 |
| Edit Checks | 174 | 200 | 0 | 100.00% | 47.46% | 0.00 | +4.24 |
| Manual Review | 45 | 325 | 9 | 97.51% | 20.45% | -2.49 | +20.45 |
| Dynamic | 139 | 39 | 0 | 100.00% | 0.00% | 0.00 | 0.00 |
| **整体** | **710** | **916** | **9** | **99.44%** | **10.55%** | **-0.56** | **+2.27** |

- 基线 sha `0d714be6…`（已交付 DVP V3.0 脱敏），产物 sha `5fbce4d5…`；台账 4 轮 16 条分页记录，训练日志追加 1 条 R7。
- E/G 空值指标：MR `Query Targeted Field` 325/325 非空、Dynamic `Discrepancy Text Message` 39/39 非空；两列空值均为 0，R6 的 332/332、236/236 全空问题已消除。
- 差异率仍高的主因是结构键口径（身份键：表单/字段/访视/条件）与已交付母本不一致，不是 E/G 空值；Dynamic 生成行 39 明显低于基线 139，覆盖 0，需下一轮补齐动态规则。

### 14.4 知识沉淀（CANDIDATE，不激活）

| 时间 | 类型 | 内容 | 验证/状态 | 涉及模块/文件 | 状态 |
|---|---|---|---|---|---|
| 2026-12-07 00:25 | 审核动作 | 新开 PENDING 个案 `3e7b21ff-720b-45fc-8d3f-69eaebdad731`（sourceEvent=qc.completed，session `session-2bbf7d04…`），经受控候选通道（批准目录 checker + 卫生检查 + 受控 topics 词表）沉淀候选 `cbc86056-5826-41c4-b93f-d0b9c763dcc1` rev1。 | 状态 CANDIDATE；topics=`writer,boundary`；claims=1；`duplicate=false`；无绑定验证套件（验证任务 0）；个案已 PROPOSED。保持候选，不激活。 | `.runtime/nw-platform-web/platform/knowledge.sqlite`、`knowledge-catalogue.json` | 已沉淀，待人工审核 |
| 2026-12-07 00:26 | 审核动作 | 用正确基线重跑 R7 对比并生成报告；重建 `R7-DVP对比报告-20261206.xlsx`（整体差异、分页总览、历史趋势、差异-FEC/EC/MR/Dynamic、知识应用、过程审计）。 | 报告整体差异 99.44%、结构键覆盖率 10.55%；候选 id 已写入知识应用页。 | `.runtime/shc-ledger/Comparison/round-R7/`、`R7-DVP对比报告-20261206.xlsx` | 已交付 |





