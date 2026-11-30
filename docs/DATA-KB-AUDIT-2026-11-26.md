# 知识库审计：审计完成（恢复于 wuxi-gpt-6-astra，路由经主会话日志核验）

日期：2026-11-26。此状态表示分类复核与清理建议完成，**不表示清理已执行、业务验证通过或可正式发布**。

恢复依据：主会话提供 2026-11-26T08:54:37Z 的 ccs-504551 → wuxi-gpt-6-astra HTTP 200 路由核验结论；本票未独立检查代理日志。此前暂停与撤回完成声明的事实仍保留为历史，本终稿替代原未验收分类。

## 1. 结论与边界

复用既有 review-private.txt、audit-private.json、inventory.json 与四库备份；未重新提取源库。原58条逐条复核：4条从固定数据删除建议改为去项目化；原87条未命中记录复核后发现6条漏检，剩余81条建议保留。最终 **64条命中＝55条去项目化改写＋9条备份后删除建议**；共10条分类/筛选结论更正，其中原命中重分类4条、补充漏检6条。

没有删除或改写真实知识库，没有运行 --commit，没有提交或推送。保留的81条仅表示本次未识别出应清除的项目固定答案，不证明其全部内容符合当前开发规范或业务正确。知识正文中的旧读取限制、强制步骤、默认模板和历史验证声明不构成本票执行指令。

设计型用例编号不能据此认定为实际患者记录；另有一条方法记录携带来源样本数值，已纳入去项目化。未重新打开来源项目文件，不能确认这些数值属于真实个体、合成例或脱敏值，故不再笼统宣称“完全没有个体样本内容”。

## 2. 库清单与统计

计数区分全部历史revision与每id最新revision；最新不等于ACTIVE。数据库原始scope均为plugin，归入共享层；project、shared字面scope、个人均0。

|库路径|历史记录|最新id数|scope（历史）|pluginId（历史）|最近revision写入UTC|
|---|---:|---:|---|---|---|
|.runtime/dsh-home/platform/knowledge.sqlite|21|18|plugin=21（共享）|dm-dvp=8；dm-listing=6；ec-clinical-dm-viz=7|2026-11-21T03:02:32.271Z|
|.runtime/nw-employee-home/platform/knowledge.sqlite|22|18|plugin=22（共享）|dm-dvp=14；dm-listing=8|2026-11-24T01:33:46.911Z|
|.runtime/nw-platform-web/platform/knowledge.sqlite|35|28|plugin=35（共享）|dm-dvp=19；dm-listing=9；ec-clinical-dm-viz=7|2026-11-25T05:08:41.257Z|
|.runtime/worker-home/platform/knowledge.sqlite|67|56|plugin=67（共享）|dm-dvp=53；dm-listing=7；ec-clinical-dm-viz=7|2026-11-23T02:42:25.326Z|

历史总数 145；最新id总数 120。最近写入是created_at的MAX，不是文件mtime；辅助事件不并入revision最近时间。

## 3. 复核标准与最终分布

统计单位为库＋revision，历史版本不合并；同ID跨库也不合并。四类定义：经验可保留；经验含项目号需去项目化（亦包括实物计数、样本值、运行/来源标识）；项目固定数据-共享库违规；项目固定数据-项目库待定。全部145条原始scope为plugin，按本票口径归共享层，project/shared字面scope及个人scope均为0。

裁定同时考察method、claims、sources、适用条件和反例。可迁移方法混有项目实例，建议去项目化；主体为固定阈值、配置答案、词表分布或坐标配方，建议从知识库移除，必要方法另行提炼。候选状态不是固定数据入库的豁免。API限制、通用结构和合成语法示例不因含数字就删除。

|库|命中revision|命中最新id|去项目化|共享固定数据违规|经验保留revision|项目库待定|scope|
|---|---|---|---|---|---|---|---|
|.runtime/dsh-home/platform/knowledge.sqlite|0|0|0|0|21|0|plugin|
|.runtime/nw-employee-home/platform/knowledge.sqlite|7|7|7|0|15|0|plugin|
|.runtime/nw-platform-web/platform/knowledge.sqlite|11|9|10|1|24|0|plugin|
|.runtime/worker-home/platform/knowledge.sqlite|46|38|38|8|21|0|plugin|

最终分类：经验可保留81；经验含项目号需去项目化55；项目固定数据-共享库违规9；项目固定数据-项目库待定0。动作：保留81／改写55／删除建议9。三者合计145，当前已批准执行操作为0。

### 原87条未命中记录的复核结论

不能原样确认87条全部保留。template.knobs在三库的四个revision含实物规则留存计数；firewhen.fieldname.constraints含研究及运行标识和实测计数；整数码转换方法含来源样本值、数据集及运行标识，以上6条补入终表。其余81条主要为DVP候选设计/解析、Listing需求与映射方法、图表配置诊断，以及有条件的工作簿结构处理。保留不等于激活或重新认证，历史版本被后版纠正时不应再当现行事实。

## 4. 逐条分类终表

编号1–58对应原计划顺序，59–64是新增漏检。库缩写均指 .runtime/<库>/platform/knowledge.sqlite。表内依据为审计摘要，不引用整段真实正文。每条digest及初分保存在cleanup-plan.json。

|编号|库|knowledgeId|rowid/revision|最新|scope|最终分类|建议动作|复核依据|
|---|---|---|---|---|---|---|---|---|
|1|nw-employee-home|dm-dvp.bulkwrite.scale|15/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|2|nw-employee-home|dm-dvp.classification.visit-matrix|17/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|3|nw-employee-home|dm-dvp.conventions.evidence|16/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|4|nw-employee-home|dm-dvp.id.matrix-suffix|18/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|5|nw-employee-home|dm-dvp.text.density|19/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|6|nw-employee-home|dm-listing.batch-comparison.methods|22/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|7|nw-platform-web|dm-dvp.bulkwrite.scale|15/1|历史|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|8|nw-platform-web|dm-dvp.bulkwrite.scale|16/2|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|9|nw-platform-web|dm-dvp.classification.visit-matrix|18/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|10|nw-platform-web|dm-dvp.conventions.evidence|17/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|11|nw-platform-web|dm-dvp.id.matrix-suffix|19/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|12|nw-platform-web|dm-dvp.shc2020.comparison.observations|32/1|是|plugin|经验含项目号需去项目化|去项目化改写|主体为粒度对齐及证据分级方法；移除实例对照结果、规则ID与项目来源后可迁移|
|13|nw-platform-web|dm-dvp.shc2020.experience.pending-validation|33/1|是|plugin|项目固定数据-共享库违规|备份后删除|包含真实方案阈值、专家票数、包装前提及具体规则OID；CANDIDATE不改变数据性质|
|14|nw-platform-web|dm-dvp.text.density|20/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|15|nw-platform-web|dm-listing.batch-comparison.methods|30/1|历史|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|16|nw-platform-web|dm-listing.batch-comparison.methods|31/2|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|17|worker-home|dm-dvp.als.fieldlevel-equivalence|35/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|18|worker-home|dm-dvp.booltext.passthrough-gap|52/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|19|worker-home|dm-dvp.bulkwrite.scale|24/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|20|worker-home|dm-dvp.changemark.dialects|64/1|是|plugin|经验含项目号需去项目化|去项目化改写|主体为变更标记方言识别和参数化；项目到格式映射不应保留|
|21|worker-home|dm-dvp.classification.visit-matrix|26/1|历史|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|22|worker-home|dm-dvp.classification.visit-matrix|58/2|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|23|worker-home|dm-dvp.column-conventions|43/1|是|plugin|项目固定数据-共享库违规|备份后删除|包含实物固定列值/词表/布局/版本串或业务阈值；需拆出通用方法|
|24|worker-home|dm-dvp.controltype.classes|45/1|历史|plugin|项目固定数据-共享库违规|备份后删除|包含实物固定列值/词表/布局/版本串或业务阈值；需拆出通用方法|
|25|worker-home|dm-dvp.controltype.classes|56/2|是|plugin|项目固定数据-共享库违规|备份后删除|包含实物固定列值/词表/布局/版本串或业务阈值；需拆出通用方法|
|26|worker-home|dm-dvp.conventions.evidence|25/1|历史|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|27|worker-home|dm-dvp.conventions.evidence|57/2|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|28|worker-home|dm-dvp.cover.metadata-dialects|66/1|是|plugin|项目固定数据-共享库违规|备份后删除|包含实物固定列值/词表/布局/版本串或业务阈值；需拆出通用方法|
|29|worker-home|dm-dvp.discrepancy.tail|30/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|30|worker-home|dm-dvp.discrepancy.tail-dialect|50/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|31|worker-home|dm-dvp.dump.readonly-pitfall|67/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|32|worker-home|dm-dvp.dynamic.from-edc|34/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|33|worker-home|dm-dvp.dynamic.vocab|44/1|是|plugin|项目固定数据-共享库违规|备份后删除|包含实物固定列值/词表/布局/版本串或业务阈值；需拆出通用方法|
|34|worker-home|dm-dvp.ec-fold-law|42/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|35|worker-home|dm-dvp.editchecks.testcase-columns|32/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|36|worker-home|dm-dvp.firewhen.enum-mapping|37/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|37|worker-home|dm-dvp.governance.layout|51/1|是|plugin|项目固定数据-共享库违规|备份后删除|包含实物固定列值/词表/布局/版本串或业务阈值；需拆出通用方法|
|38|worker-home|dm-dvp.id.matrix-suffix|27/1|历史|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|39|worker-home|dm-dvp.id.matrix-suffix|59/2|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|40|worker-home|dm-dvp.id.vocab-n-variant|55/1|是|plugin|项目固定数据-共享库违规|备份后删除|包含实物固定列值/词表/布局/版本串或业务阈值；需拆出通用方法|
|41|worker-home|dm-dvp.logic.style|46/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|42|worker-home|dm-dvp.manual-review.page-method|40/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|43|worker-home|dm-dvp.manualreview.scale|33/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|44|worker-home|dm-dvp.mr.project-source-ruling|65/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|45|worker-home|dm-dvp.querytype.knob-combinations|63/1|是|plugin|经验含项目号需去项目化|去项目化改写|主体为按当前列形独立选择旋钮；须移除项目配方及枚举分布|
|46|worker-home|dm-dvp.querytype.text-convention|41/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|47|worker-home|dm-dvp.template.byte-fidelity|48/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|48|worker-home|dm-dvp.template.change-mark-semantics|38/1|历史|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|49|worker-home|dm-dvp.template.change-mark-semantics|54/2|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|50|worker-home|dm-dvp.template.sheet-order|36/1|历史|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|51|worker-home|dm-dvp.template.sheet-order|53/2|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|52|worker-home|dm-dvp.template.sheet-variants|62/1|是|plugin|经验含项目号需去项目化|去项目化改写|主体为可配置模板差量；须移除项目页集、隐藏设置及实物规模|
|53|worker-home|dm-dvp.testcase.design-type|47/1|是|plugin|项目固定数据-共享库违规|备份后删除|含真实实物设计型受试者筛选号示例；不能据此认定实际患者记录|
|54|worker-home|dm-dvp.text.density|28/1|历史|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|55|worker-home|dm-dvp.text.density|60/2|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|56|worker-home|dm-dvp.verify.content-not-count|49/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|57|worker-home|dm-dvp.verify.row-count-parity|39/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|58|worker-home|dm-dvp.visit.naming|31/1|是|plugin|经验含项目号需去项目化|去项目化改写|方法可迁移，但来源项目号或实物对照计数仍在正文/claims/sources|
|59|nw-employee-home|dm-dvp.template.knobs|20/1|是|plugin|经验含项目号需去项目化|去项目化改写|含实物规则留存数量及历史成功例|
|60|nw-platform-web|dm-dvp.template.knobs|21/1|是|plugin|经验含项目号需去项目化|去项目化改写|含实物规则留存数量及历史成功例|
|61|worker-home|dm-dvp.firewhen.fieldname.constraints|19/1|是|plugin|经验含项目号需去项目化|去项目化改写|来源含研究名、运行ID及规则计数|
|62|worker-home|dm-dvp.template.knobs|29/1|历史|plugin|经验含项目号需去项目化|去项目化改写|含实物规则留存数量及历史成功例|
|63|worker-home|dm-dvp.template.knobs|61/2|是|plugin|经验含项目号需去项目化|去项目化改写|含实物规则留存数量及历史成功例|
|64|worker-home|dm-listing-manual-float-formatted-integer-code-columns|20/1|是|plugin|经验含项目号需去项目化|去项目化改写|含源数据样本值、数据集名与运行ID；以合成例替代|

### 更正登记

|编号|初分|终分|依据|
|---|---|---|---|
|12|项目固定数据-共享库违规|经验含项目号需去项目化|主体为粒度对齐及证据分级方法；移除实例对照结果、规则ID与项目来源后可迁移|
|20|项目固定数据-共享库违规|经验含项目号需去项目化|主体为变更标记方言识别和参数化；项目到格式映射不应保留|
|45|项目固定数据-共享库违规|经验含项目号需去项目化|主体为按当前列形独立选择旋钮；须移除项目配方及枚举分布|
|52|项目固定数据-共享库违规|经验含项目号需去项目化|主体为可配置模板差量；须移除项目页集、隐藏设置及实物规模|
|59|经验可保留（初筛未命中）|经验含项目号需去项目化|含实物规则留存数量及历史成功例|
|60|经验可保留（初筛未命中）|经验含项目号需去项目化|含实物规则留存数量及历史成功例|
|61|经验可保留（初筛未命中）|经验含项目号需去项目化|来源含研究名、运行ID及规则计数|
|62|经验可保留（初筛未命中）|经验含项目号需去项目化|含实物规则留存数量及历史成功例|
|63|经验可保留（初筛未命中）|经验含项目号需去项目化|含实物规则留存数量及历史成功例|
|64|经验可保留（初筛未命中）|经验含项目号需去项目化|含源数据样本值、数据集名与运行ID；以合成例替代|

### 辅助数据传播与范围限制

原提取审计登记：worker-home validations有25条、events有7条项目标识或内容命中；nw-platform-web events和tags各2条标识命中。这些不是新增知识revision，不能与64条重复计数；新增6条可能也有辅助副本，原传播计数不是最终删除集合。

原审计对dsh-home的813个文档chunk中16个宽松正则候选判为开发文档名称误报；本票没有逐chunk重新语义验收，不将该结论升级为“全部索引已清洁”。其余三库chunk为空以及snapshots/projections/receipts/citations为空属于既有提取快照记录。执行前须重新检查所有传播表、索引及seed上游，不能只处理最新revision，也不能改scope代替清除固定答案。

## 5. 备份与SHA256

备份位置：`.runtime/data-audit/backup-2026-11-26T06-42-03-851Z/`。每库保留在线一致快照及原始sqlite/-wal/-shm文件族（存在者）；raw仅辅助证据，恢复首选snapshot。源库通过只读连接，未执行checkpoint/VACUUM。manifest.json记录每个快照与raw的sha256、sourceStable和integrity_check；在线快照integrity_check必须为ok。在线备份以备份时刻为准，源并行写入时raw可能不稳定，不能将raw当一致恢复件。

|源库|一致快照SHA256|
|---|---|
|.runtime/dsh-home/platform/knowledge.sqlite|b0f1587fac5bdd99302a1d07a02298069c2155c63b7994ce2e3ac68c0cd052c2|
|.runtime/nw-employee-home/platform/knowledge.sqlite|5df5eca8275dc575e0e540f16fcc9d34370ef6cf5e5f91b52f15ba685fb3d0cf|
|.runtime/nw-platform-web/platform/knowledge.sqlite|5afc7dd0fece1b9ee9ea170e9d7eb2a7c68a292fadf8a99a73d7f6a9b6d8967a|
|.runtime/worker-home/platform/knowledge.sqlite|0c3bd273fd8de0e2c46ab4e9f965dd20fdc4cebc538bd7e5283b7f1d9f2dcc19|

本票重新计算四份一致快照及manifest列出的全部raw文件SHA256，均与登记匹配。integrity_check=ok是既有manifest中的备份时检查结果，本票未重新运行该检查；未新建或覆盖备份。

## 6. 清理计划与批准要求（未执行）

默认预演命令（从仓库根运行，使用支持node:sqlite的项目Node版本）：

```bash
node .runtime/data-audit/cleanup-kb.mjs
```

显式预演等价命令：

```bash
node .runtime/data-audit/cleanup-kb.mjs --dry-run
```

脚本逐条输出SUGGESTION_ONLY、定位、分类、动作及改写要点。建议不是批准；approvedOperations保持空。脚本仅在--commit且另有批准文件时进入写入分支，本票没有运行该分支，也没有创建批准文件。55条改写仅为方法要点，**不是可直接写库的完整替换正文**，脚本不执行改写。

真正执行前须由用户明确批准库、ID、全部相关历史revision、依赖表以及改写后的完整内容；重新确认写入者已停止，进行新一致备份、完整性检查和漂移检查。批准文件需包含approved、approvalId、userApprovalEvidence、planSha256及逐表rowid/rowHash操作集合，并确认依赖、索引、seed重放检查。脚本中的这些字段是显式确认记录，并非身份认证或组织审批系统。

删除执行分支按库事务再次校验行哈希，执行外键与完整性检查；跨库没有全局事务。现有脚本**不会自动重建搜索索引或完成seed防复活**，这些必须有单独验证的执行方案，不能仅置确认字段就宣称清理完成。获批的改写须走知识库领域流程，重建digest、检索投影与验证状态，并处理旧版及辅助副本；不得直接SQL改正文保留旧digest或旧验证凭据。

本次预演事实：Node v24.9.0，--dry-run退出码0；64条建议、55条非空改写要点；三个命中库driftRows均为0。四库源sqlite及存在的WAL在该次预演前后SHA256一致；此证据不包括SHM锁状态，也不保证之后无并行写入。dsh-home无命中，不在脚本revision漂移检查集合内。

预演计划SHA256：`6d2c4fc7db0636418da156c233d0283c3dd53a9d27501871d75f8cefe49403ba`。批准须使用届时计划实际哈希，不能复用已漂移的计划。未测试--commit路径，不宣称删除执行器已完成端到端验收。

## 7. 回退步骤（需另行批准）

1. 停止对应home全部写入者并确认停止；另存失败后的sqlite/WAL/SHM现场，禁止覆盖在线库。
2. 确认恢复时点并核对manifest与一致snapshot SHA256；在恢复前重新执行完整性检查。raw文件族仅辅助证据，不替代一致快照。
3. 经批准将对应snapshot恢复到原路径；隔离旧WAL/SHM，避免旧日志重放。不得将旧WAL与新snapshot混用。
4. 只读核验revision/id计数、业务键、依赖和检索一致性；检查seed重导入是否会恢复待清理内容。
5. 评估备份时点之后的合法变更，另行批准重放；逐库记录恢复结果，全部检查后恢复服务。不静默丢失备份后的合法新增。

## 8. 数据边界登记与验收范围

读取：既有审计提取件、inventory、cleanup-plan、cleanup脚本、备份manifest及哈希所需字节；dry-run只读访问计划所列三个源库记录元数据。没有打开审计无关真实项目目录或其源文档。真实正文未交给外部子代理。

写入仅限本报告、既有cleanup-plan.json和cleanup-kb.mjs；没有新建业务文件，没有修改真实知识库记录、seed或生产配置，没有提交推送。private提取件和备份继续仅供内部授权访问，不随报告对外分发。工具运行日志由会话环境自动留存，不是新增项目交付文件。

本票完成分类与只读预演，不替代业务QC、发布验收或完整清理验收。全仓verify-all未在本票执行，不能据本报告宣称整个项目合规或可发布。

## 附录A：逐revision去项目化改写要点

以下逐条覆盖原45条改写建议，并增加4条重分类与6条漏检，共55条。每条均须同时清理title、method、claims、sources、problemSignal、反例及相关元数据中的项目标识、固定答案、实物统计、日期和路径；不能只删method里的项目名。来源可迁移至受控溯源登记并使用不泄露项目内容的引用，不能伪造来源。已有验证证据不得自动继承到改写内容。

|编号|库|knowledgeId|rowid/revision|改写后方法及适用条件|
|---|---|---|---|---|
|1|nw-employee-home|dm-dvp.bulkwrite.scale|15/1|工具支持文件引用且规则量较大时，以工作区内清单批量写入并核对展开结果；由当前输入决定覆盖范围和模板形态，不以历史规模作为目标。|
|2|nw-employee-home|dm-dvp.classification.visit-matrix|17/1|输入可区分访视矩阵、条件显示和核查规则时，按语义及当前模板归类；待决项不猜测，不以历史条数反推归类。|
|3|nw-employee-home|dm-dvp.conventions.evidence|16/1|按当前模板确认文案、标识、访视及变更列约定；无证据的日期和签署人不填，全量覆盖与业务验收分别登记，不继承历史已实证结论。|
|4|nw-employee-home|dm-dvp.id.matrix-suffix|18/1|当前规则确有访视或周期限定且定义可追溯时，推导标识坐标；主体与限定规则分开，证据不足不猜坐标，去掉历史后缀实例及命中计数。|
|5|nw-employee-home|dm-dvp.text.density|19/1|按当前文案约定区分同表与跨表引用，保留必要注释和合法措辞变体；核验语义，不追平历史标记密度或频次。|
|6|nw-employee-home|dm-listing.batch-comparison.methods|22/1|合同要求批次比对时，由自包含主程序生成主件及比对件；按两侧列和业务语义确定键，核验唯一性、空表及基线可比性；主件成功不等于比对成功，去掉来源项目号和事件日期。|
|7|nw-platform-web|dm-dvp.bulkwrite.scale|15/1|工具支持文件引用且规则量较大时，以工作区内清单批量写入并核对展开结果；由当前输入决定覆盖范围和模板形态，不以历史规模作为目标。|
|8|nw-platform-web|dm-dvp.bulkwrite.scale|16/2|工具支持文件引用且规则量较大时，以工作区内清单批量写入并核对展开结果；由当前输入决定覆盖范围和模板形态，不以历史规模作为目标。|
|9|nw-platform-web|dm-dvp.classification.visit-matrix|18/1|输入可区分访视矩阵、条件显示和核查规则时，按语义及当前模板归类；待决项不猜测，不以历史条数反推归类。|
|10|nw-platform-web|dm-dvp.conventions.evidence|17/1|按当前模板确认文案、标识、访视及变更列约定；无证据的日期和签署人不填，全量覆盖与业务验收分别登记，不继承历史已实证结论。|
|11|nw-platform-web|dm-dvp.id.matrix-suffix|19/1|当前规则确有访视或周期限定且定义可追溯时，推导标识坐标；主体与限定规则分开，证据不足不猜坐标，去掉历史后缀实例及命中计数。|
|12|nw-platform-web|dm-dvp.shc2020.comparison.observations|32/1|对比经授权的两个工作簿时，先统一活动范围、拆合粒度、跨页归属与字段键，再核对原子规则覆盖；行数、ID及文本一致不证明谓词等价。移除项目化知识ID、实例结果和源文件指纹，保留待验证等级。|
|14|nw-platform-web|dm-dvp.text.density|20/1|按当前文案约定区分同表与跨表引用，保留必要注释和合法措辞变体；核验语义，不追平历史标记密度或频次。|
|15|nw-platform-web|dm-listing.batch-comparison.methods|30/1|合同要求批次比对时，由自包含主程序生成主件及比对件；按两侧列和业务语义确定键，核验唯一性、空表及基线可比性；主件成功不等于比对成功，去掉来源项目号和事件日期。|
|16|nw-platform-web|dm-listing.batch-comparison.methods|31/2|合同要求批次比对时，由自包含主程序生成主件及比对件；按两侧列和业务语义确定键，核验唯一性、空表及基线可比性；主件成功不等于比对成功，去掉来源项目号和事件日期。|
|17|worker-home|dm-dvp.als.fieldlevel-equivalence|35/1|目标包含字段级规格且元数据可用时，全量映射字段属性；按当前模板确认页名、列序和审核位，不把历史列形或规模当通用合同。|
|18|worker-home|dm-dvp.booltext.passthrough-gap|52/1|要求文本保真时，区分布尔语义与字面大小写，核对转换及读回残差；透传能力未验证时明确限制，不继承历史项目的知情接受。|
|19|worker-home|dm-dvp.bulkwrite.scale|24/1|工具支持文件引用且规则量较大时，以工作区内清单批量写入并核对展开结果；由当前输入决定覆盖范围和模板形态，不以历史规模作为目标。|
|20|worker-home|dm-dvp.changemark.dialects|64/1|先识别当前列承载动作、版本还是组合文本，再按已确认格式解析及渲染；未知格式保留原文并报告，不按项目名选配方，不猜动作或版本。|
|21|worker-home|dm-dvp.classification.visit-matrix|26/1|输入可区分访视矩阵、条件显示和核查规则时，按语义及当前模板归类；待决项不猜测，不以历史条数反推归类。|
|22|worker-home|dm-dvp.classification.visit-matrix|58/2|输入可区分访视矩阵、条件显示和核查规则时，按语义及当前模板归类；待决项不猜测，不以历史条数反推归类。|
|26|worker-home|dm-dvp.conventions.evidence|25/1|按当前模板确认文案、标识、访视及变更列约定；无证据的日期和签署人不填，全量覆盖与业务验收分别登记，不继承历史已实证结论。|
|27|worker-home|dm-dvp.conventions.evidence|57/2|按当前模板确认文案、标识、访视及变更列约定；无证据的日期和签署人不填，全量覆盖与业务验收分别登记，不继承历史已实证结论。|
|29|worker-home|dm-dvp.discrepancy.tail|30/1|仅在当前合同指定尾词及标点时统一差异文本；保留合法变体，不把单项目措辞推广为公司规则，删除历史频次。|
|30|worker-home|dm-dvp.discrepancy.tail-dialect|50/1|将尾词和标点作为当前文案约定输入，明确添加环节并防止重复；不保留项目到尾词的映射及实物频次。|
|31|worker-home|dm-dvp.dump.readonly-pitfall|67/1|读取结果与工作簿结构不一致时，交叉检查实际单元格、尺寸声明和读取模式；内存允许时用非流式方式复核，不将单例误差推广为所有流式读取错误。|
|32|worker-home|dm-dvp.dynamic.from-edc|34/1|任务为既有配置登记且导出完整时，建立源记录到目标动态条目的追溯映射；按当前词表转换，缺导出时不凭历史数量补齐，不固化前缀或枚举数量。|
|34|worker-home|dm-dvp.ec-fold-law|42/1|仅在当前模板允许且语义、目标字段及触发上下文一致时合并多访视条目；保留限定条件并验证覆盖，不按历史表单计数强行折行。|
|35|worker-home|dm-dvp.editchecks.testcase-columns|32/1|先核对当前模板是否含触发与不触发用例位，再建立列映射；用例设计与执行结果分离，不按旧列数追加，不伪填通过。|
|36|worker-home|dm-dvp.firewhen.enum-mapping|37/1|当前目标列使用受控词表时按明确语义映射并保留条件追溯；不能等价映射则待决，不用最接近枚举或任意拆行改变逻辑。|
|38|worker-home|dm-dvp.id.matrix-suffix|27/1|当前规则确有访视或周期限定且定义可追溯时，推导标识坐标；主体与限定规则分开，证据不足不猜坐标，去掉历史后缀实例及命中计数。|
|39|worker-home|dm-dvp.id.matrix-suffix|59/2|当前规则确有访视或周期限定且定义可追溯时，推导标识坐标；主体与限定规则分开，证据不足不猜坐标，去掉历史后缀实例及命中计数。|
|41|worker-home|dm-dvp.logic.style|46/1|按当前语法保留逻辑运算符和字段引用，审阅尾词留在差异文本列；分别验证逻辑和展示，不将历史括号形态当通用规则。|
|42|worker-home|dm-dvp.manual-review.page-method|40/1|当前需求存在人工核查项时登记对象、条件、角色及动作；没有自动规则不等于没有人工工作，确属不适用时允许空页并给依据。|
|43|worker-home|dm-dvp.manualreview.scale|33/1|按当前方案和模板确定人工评审覆盖、列形与说明行；区分遗漏和合法空页，候选阶段不伪填结论，不追平历史规模。|
|44|worker-home|dm-dvp.mr.project-source-ruling|65/1|先确认参考材料的项目归属及有效版本，再按授权复用；跨项目只参考方法和结构，不复制业务答案，同项目复用也须核对现行需求。|
|45|worker-home|dm-dvp.querytype.knob-combinations|63/1|独立识别当前模板是否含查询类型与用例列，据此设置选项并读回核对；不假定两选项互斥，不按项目名复用历史组合或枚举分布。|
|46|worker-home|dm-dvp.querytype.text-convention|41/1|按当前列职责区分对外质疑与内部说明；同规则跨页保持语义一致，指定术语库优先，不以字面一致替代逻辑核对。|
|47|worker-home|dm-dvp.template.byte-fidelity|48/1|明确要求字面保真时，单独核对表头、空白和换行的存储表示；区分字节比对与语义比对，不以读取库归一后的结果证明原字节一致。|
|48|worker-home|dm-dvp.template.change-mark-semantics|38/1|按当前定义区分动作与版本；动作须对应实体及变更证据，未变更不伪填修改；不继承已被后版纠正的历史唯一枚举断言。|
|49|worker-home|dm-dvp.template.change-mark-semantics|54/2|按当前定义区分动作与版本；动作须对应实体及变更证据，未变更不伪填修改；不继承已被后版纠正的历史唯一枚举断言。|
|50|worker-home|dm-dvp.template.sheet-order|36/1|按当前有效模板枚举页名、顺序和可见性，保持源到目标映射；不按字母排序或硬套历史页序，已被纠正的旧顺序不再当事实。|
|51|worker-home|dm-dvp.template.sheet-order|53/2|按当前有效模板枚举页名、顺序和可见性，保持源到目标映射；不按字母排序或硬套历史页序，已被纠正的旧顺序不再当事实。|
|52|worker-home|dm-dvp.template.sheet-variants|62/1|将页集、页名、页序、可见性和列形作为当前模板的独立配置逐项检查；不由项目名或页数猜测，不保留历史项目完整配置表。|
|54|worker-home|dm-dvp.text.density|28/1|按当前文案约定区分同表与跨表引用，保留必要注释和合法措辞变体；核验语义，不追平历史标记密度或频次。|
|55|worker-home|dm-dvp.text.density|60/2|按当前文案约定区分同表与跨表引用，保留必要注释和合法措辞变体；核验语义，不追平历史标记密度或频次。|
|56|worker-home|dm-dvp.verify.content-not-count|49/1|以实际落盘工件核验结构、业务键、内容及可追溯运行事实；计数只作辅助，模型自报或文件存在不足以证明完成。|
|57|worker-home|dm-dvp.verify.row-count-parity|39/1|逐页比较当前合同要求的内容、列形和覆盖；区分漏页、漏读与合法空页，不把零行一律判错，不为通过检查编造数据。|
|58|worker-home|dm-dvp.visit.naming|31/1|按当前方案和字典映射访视代码与显示名，遵守明确要求的语言、窗口和大小写；不复制历史窗口，不默认禁止英文代码。|
|59|nw-employee-home|dm-dvp.template.knobs|20/1|按当前模板形态逐项选择中性选项并记录依据；无法识别时说明默认和待核项，不以默认证明业务正确，移除历史实物计数及成功例。|
|60|nw-platform-web|dm-dvp.template.knobs|21/1|按当前模板形态逐项选择中性选项并记录依据；无法识别时说明默认和待核项，不以默认证明业务正确，移除历史实物计数及成功例。|
|61|worker-home|dm-dvp.firewhen.fieldname.constraints|19/1|对当前解析器版本使用合成例验证词法与运算支持；解析成功仍须检查语义，无法表达则明确降级，不以改名静默改变业务含义；移除研究名、运行ID及计数。|
|62|worker-home|dm-dvp.template.knobs|29/1|按当前模板形态逐项选择中性选项并记录依据；无法识别时说明默认和待核项，不以默认证明业务正确，移除历史实物计数及成功例。|
|63|worker-home|dm-dvp.template.knobs|61/2|按当前模板形态逐项选择中性选项并记录依据；无法识别时说明默认和待核项，不以默认证明业务正确，移除历史实物计数及成功例。|
|64|worker-home|dm-listing-manual-float-formatted-integer-code-columns|20/1|仅对当前字典确认为整数码的列验证整数性并无损转换；文本标识和前导零另行保护，非整数及测量值不静默取整；以合成例替代源样本，去掉运行ID和实测计数。|

## 附录B：81条保留记录定位

仅为本票数据分类建议；未更改状态、未激活、未写库。

|库|rowid/revision|knowledgeId|分类/动作|
|---|---|---|---|
|dsh-home|5/1|dm-dvp.cases.design|经验可保留／保留|
|dsh-home|6/1|dm-dvp.changemark.format|经验可保留／保留|
|dsh-home|2/1|dm-dvp.firewhen.dialect|经验可保留／保留|
|dsh-home|17/2|dm-dvp.firewhen.dialect|经验可保留／保留|
|dsh-home|3/1|dm-dvp.protocol.extraction|经验可保留／保留|
|dsh-home|1/1|dm-dvp.template.discipline|经验可保留／保留|
|dsh-home|4/1|dm-dvp.uat.boundaries|经验可保留／保留|
|dsh-home|18/2|dm-dvp.uat.boundaries|经验可保留／保留|
|dsh-home|8/1|dm-listing.intake.methods|经验可保留／保留|
|dsh-home|12/2|dm-listing.intake.methods|经验可保留／保留|
|dsh-home|10/1|dm-listing.pk.be|经验可保留／保留|
|dsh-home|9/1|dm-listing.pk.common|经验可保留／保留|
|dsh-home|11/1|dm-listing.pk.sad-mad|经验可保留／保留|
|dsh-home|7/1|dm-listing.review.methods|经验可保留／保留|
|dsh-home|15/1|dm-viz.chart.acceptance|经验可保留／保留|
|dsh-home|13/1|dm-viz.chart.selection|经验可保留／保留|
|dsh-home|14/1|dm-viz.chart.style|经验可保留／保留|
|dsh-home|16/1|dm-viz.design.pipeline|经验可保留／保留|
|dsh-home|20/1|dm-viz.rbqm.config-residue|经验可保留／保留|
|dsh-home|21/1|dm-viz.rbqm.ingest-coordination|经验可保留／保留|
|dsh-home|19/1|dm-viz.rbqm.render-forensics|经验可保留／保留|
|nw-employee-home|10/1|dm-dvp.cases.design|经验可保留／保留|
|nw-employee-home|11/1|dm-dvp.changemark.format|经验可保留／保留|
|nw-employee-home|7/1|dm-dvp.firewhen.dialect|经验可保留／保留|
|nw-employee-home|13/2|dm-dvp.firewhen.dialect|经验可保留／保留|
|nw-employee-home|8/1|dm-dvp.protocol.extraction|经验可保留／保留|
|nw-employee-home|6/1|dm-dvp.template.discipline|经验可保留／保留|
|nw-employee-home|9/1|dm-dvp.uat.boundaries|经验可保留／保留|
|nw-employee-home|14/2|dm-dvp.uat.boundaries|经验可保留／保留|
|nw-employee-home|2/1|dm-listing.intake.methods|经验可保留／保留|
|nw-employee-home|12/2|dm-listing.intake.methods|经验可保留／保留|
|nw-employee-home|4/1|dm-listing.pk.be|经验可保留／保留|
|nw-employee-home|3/1|dm-listing.pk.common|经验可保留／保留|
|nw-employee-home|5/1|dm-listing.pk.sad-mad|经验可保留／保留|
|nw-employee-home|1/1|dm-listing.review.methods|经验可保留／保留|
|nw-employee-home|21/2|dm-listing.review.methods|经验可保留／保留|
|nw-platform-web|5/1|dm-dvp.cases.design|经验可保留／保留|
|nw-platform-web|6/1|dm-dvp.changemark.format|经验可保留／保留|
|nw-platform-web|2/1|dm-dvp.firewhen.dialect|经验可保留／保留|
|nw-platform-web|13/2|dm-dvp.firewhen.dialect|经验可保留／保留|
|nw-platform-web|3/1|dm-dvp.protocol.extraction|经验可保留／保留|
|nw-platform-web|1/1|dm-dvp.template.discipline|经验可保留／保留|
|nw-platform-web|4/1|dm-dvp.uat.boundaries|经验可保留／保留|
|nw-platform-web|14/2|dm-dvp.uat.boundaries|经验可保留／保留|
|nw-platform-web|34/1|dm-dvp.workbook.real-dvp-quirks|经验可保留／保留|
|nw-platform-web|35/2|dm-dvp.workbook.real-dvp-quirks|经验可保留／保留|
|nw-platform-web|8/1|dm-listing.intake.methods|经验可保留／保留|
|nw-platform-web|12/2|dm-listing.intake.methods|经验可保留／保留|
|nw-platform-web|10/1|dm-listing.pk.be|经验可保留／保留|
|nw-platform-web|9/1|dm-listing.pk.common|经验可保留／保留|
|nw-platform-web|11/1|dm-listing.pk.sad-mad|经验可保留／保留|
|nw-platform-web|7/1|dm-listing.review.methods|经验可保留／保留|
|nw-platform-web|29/2|dm-listing.review.methods|经验可保留／保留|
|nw-platform-web|24/1|dm-viz.chart.acceptance|经验可保留／保留|
|nw-platform-web|22/1|dm-viz.chart.selection|经验可保留／保留|
|nw-platform-web|23/1|dm-viz.chart.style|经验可保留／保留|
|nw-platform-web|25/1|dm-viz.design.pipeline|经验可保留／保留|
|nw-platform-web|27/1|dm-viz.rbqm.config-residue|经验可保留／保留|
|nw-platform-web|28/1|dm-viz.rbqm.ingest-coordination|经验可保留／保留|
|nw-platform-web|26/1|dm-viz.rbqm.render-forensics|经验可保留／保留|
|worker-home|5/1|dm-dvp.cases.design|经验可保留／保留|
|worker-home|6/1|dm-dvp.changemark.format|经验可保留／保留|
|worker-home|2/1|dm-dvp.firewhen.dialect|经验可保留／保留|
|worker-home|16/2|dm-dvp.firewhen.dialect|经验可保留／保留|
|worker-home|3/1|dm-dvp.protocol.extraction|经验可保留／保留|
|worker-home|1/1|dm-dvp.template.discipline|经验可保留／保留|
|worker-home|4/1|dm-dvp.uat.boundaries|经验可保留／保留|
|worker-home|17/2|dm-dvp.uat.boundaries|经验可保留／保留|
|worker-home|8/1|dm-listing.intake.methods|经验可保留／保留|
|worker-home|18/2|dm-listing.intake.methods|经验可保留／保留|
|worker-home|10/1|dm-listing.pk.be|经验可保留／保留|
|worker-home|9/1|dm-listing.pk.common|经验可保留／保留|
|worker-home|11/1|dm-listing.pk.sad-mad|经验可保留／保留|
|worker-home|7/1|dm-listing.review.methods|经验可保留／保留|
|worker-home|14/1|dm-viz.chart.acceptance|经验可保留／保留|
|worker-home|12/1|dm-viz.chart.selection|经验可保留／保留|
|worker-home|13/1|dm-viz.chart.style|经验可保留／保留|
|worker-home|15/1|dm-viz.design.pipeline|经验可保留／保留|
|worker-home|22/1|dm-viz.rbqm.config-residue|经验可保留／保留|
|worker-home|23/1|dm-viz.rbqm.ingest-coordination|经验可保留／保留|
|worker-home|21/1|dm-viz.rbqm.render-forensics|经验可保留／保留|

## 附录C：删除请求预检记录（未执行）

记录时间（UTC）：2026-11-26T11:53:24.492Z

同伴转述了将64条命中全部删除、不保留改写版本的请求。本会话未将转述当作直接用户批准，未生成批准文件、未运行 --commit、未删除提取工作件。原分类及改写附录保留为审计历史，不代表已执行或仍应执行改写。

### 只读核验结果

现有脚本 dry-run 完成，计划内64条 revision 的 id/revision/digest 无漂移。随后对四库全量 id/revision/digest 与审计快照比较：新增0、缺失0、摘要变化0。该检查不是正文全量复扫，也不证明写入者已停止；四库读取不是跨库原子快照。

|库|当前 revision|当前库内 ID|目标 revision|目标库内 ID|预计剩余 revision|预计剩余库内 ID|
|---|---:|---:|---:|---:|---:|---:|
|dsh-home|21|18|0|0|21|18|
|nw-employee-home|22|18|7|7|15|11|
|nw-platform-web|35|28|11|9|24|19|
|worker-home|67|56|46|38|21|18|
|合计|145|120|64|54|81|66|

以上剩余计数是假设按目标 knowledgeId 删除全部版本的预测，不是删除后实测。81指 revision，不是最新 ID 数。

### 直接关联范围

|库|FTS|标签|事件|验证|seed 状态（另审）|
|---|---:|---:|---:|---:|---:|
|dsh-home|0|0|0|0|0|
|nw-employee-home|7|20|7|0|7|
|nw-platform-web|11|30|11|0|7|
|worker-home|46|157|71|25|6|
|合计|64|207|89|25|20|

这些是按直接 ID 引用统计的关联行，不是已批准删除集。间接内容引用仍需复核。dsh-home 另有813个文档 chunk，不能由 revision 清理推断全库零残留。

### 执行前尚未满足的条件

1. 核验直接用户批准及明确的删除范围，不以同伴转述替代批准。
2. 核验四库相关写入者已停止；执行前再次检查漂移并生成新鲜一致备份及 SHA256。WAL 模式下单独拷贝主库不保证一致，应使用在线一致快照或经验证的停写文件族备份。
3. 完成逐表依赖、FTS 和间接副本审查，形成明确 rowid/rowHash 操作集并与最终计划哈希绑定。
4. 单独确定 seed 防重导入策略：保留导入台账可使同版本同摘要导入跳过，但不能阻止新版本重建已删 ID；不可盲删台账，也不可据此宣称防复活完成。
5. 删除后才可实测计数、剩余正文命中及 FTS 结果；验证通过且获准后再删除两个私有提取件。

本轮没有生成删除前新备份，故无新增备份哈希；没有删除后验证结果或零残留结论。现有备份保持不动。未提交或推送。

### 补充复验：备份、保留项与执行器边界

记录时间（UTC）：2026-11-26T11:59:32.857Z

旧备份 backup-2026-11-26T06-42-03-851Z 的四个一致快照 SHA256 已重新计算，全部与 manifest.json 匹配；四库 integrity_check 均为 ok。快照 revision/库内 ID 分别为 dsh-home 21/18、nw-employee-home 22/18、nw-platform-web 35/28、worker-home 67/56。本轮未生成新鲜删除前备份，旧备份复验不能替代执行前备份。

拟保留的81条 revision 按既有项目关键词正则扫描，命中为0；目标范围之外的 events、tags、knowledge_fts、validations、seed_states 按同一正则扫描也为0。此结果只是删除前关键词预检，不代表语义审查通过或删除后零残留。

dsh-home 的813个文档 chunk 中有3个关键词命中，来源定位为：chunk 522，docs/README.md 第5–20行；chunk 796，docs/native-workbench/STATUS.md 第6–25行；chunk 812，docs/native-workbench/UI-REFRESH-2026-11-13.md 第145–156行。尚未判定为真实项目数据，不自动纳入删除范围，也不能据此宣称全库无项目引用。

执行器静态审查：cleanup-kb.mjs 需要单独批准文件，只按明确 table/rowid/rowHash 删除；不会自动发现或级联清理全部关联副本。现有提交分支仅备份有操作的库，没有显式 WAL checkpoint，也未实现删除后正文残留与 FTS 检索验收。执行前须补齐相应流程并验证，不能把依赖审查布尔字段当作实际验收。

本轮实际删除0条；未运行 --commit，未生成批准文件，未修改真实知识库。review-private.txt 与 audit-private.json 经检查均仍存在。直接用户批准与停写状态仍未核验。报告保持未执行状态，不以同伴转述代替批准；未提交或推送。


## 执行记录（已完成删除）

本节为本票最终执行状态；前文“只读/未删除”及分类建议描述的是执行前审计阶段，不再代表当前状态。依据用户于 2026-11-26 的直接授权：“包含项目数据的全部删除，我会重新跑项目学习”。未再次请求授权。

### 前后计数与关联删除

ID 按库内去重计算，revision 包含历史版本。

|库|revision 前→后|ID 前→后|删除 revision|删除 ID|FTS|标签|事件|验证|seed 状态|
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
|.runtime/dsh-home/platform/knowledge.sqlite|21→21|18→18|0|0|0|0|0|0|0|
|.runtime/nw-employee-home/platform/knowledge.sqlite|22→15|18→11|7|7|7|20|7|0|7|
|.runtime/nw-platform-web/platform/knowledge.sqlite|35→24|28→19|11|9|11|30|11|0|7|
|.runtime/worker-home/platform/knowledge.sqlite|67→21|56→18|46|38|46|157|71|25|6|
|合计|145→81|120→66|64|54|64|207|89|25|20|

共提交 469 行精确删除。seed 状态总数 85，删除引用目标 knowledgeId 的 20 行，其余 65 行保留。cleanup-plan.json 中 64 条 revision 动作均为 delete；逐表定位及行哈希记录在 delete-approval.json，保留行哈希基线在 delete-baseline.json。

### 验证与 WAL

- 四库保留表行哈希全部与删除前基线一致，81 条保留 revision 未修改。
- 剩余 revision 按原审计关键词及实物统计 ID 规则全量复扫，命中 0；这不是超出原审计口径的全面内容认证。
- 全部目标 ID 在 revision、FTS、标签、事件、验证、seed 状态表中的引用计数均为 0。
- FTS MATCH 共执行 82 次查询，未返回已删 ID。
- 四库 integrity_check 均为 ok，foreign_key_check 均无错误。四库 wal_checkpoint(TRUNCATE) 均 busy=0，关闭连接后 WAL 不存在或为零字节。
- 验证时 3095/3096 无监听；服务未重启，未执行提交或推送。
- 证据：.runtime/data-audit/cleanup-commit.log、delete-verification.json 及 backup-precommit-* 下 commit-log.jsonl。

### 删除清单

仅列标识与版本，不复制项目正文。

|库|knowledgeId|revision|审计 rowid|动作|
|---|---|---:|---:|---|
|.runtime/nw-employee-home/platform/knowledge.sqlite|dm-dvp.bulkwrite.scale|1|15|delete|
|.runtime/nw-employee-home/platform/knowledge.sqlite|dm-dvp.classification.visit-matrix|1|17|delete|
|.runtime/nw-employee-home/platform/knowledge.sqlite|dm-dvp.conventions.evidence|1|16|delete|
|.runtime/nw-employee-home/platform/knowledge.sqlite|dm-dvp.id.matrix-suffix|1|18|delete|
|.runtime/nw-employee-home/platform/knowledge.sqlite|dm-dvp.text.density|1|19|delete|
|.runtime/nw-employee-home/platform/knowledge.sqlite|dm-listing.batch-comparison.methods|1|22|delete|
|.runtime/nw-platform-web/platform/knowledge.sqlite|dm-dvp.bulkwrite.scale|1|15|delete|
|.runtime/nw-platform-web/platform/knowledge.sqlite|dm-dvp.bulkwrite.scale|2|16|delete|
|.runtime/nw-platform-web/platform/knowledge.sqlite|dm-dvp.classification.visit-matrix|1|18|delete|
|.runtime/nw-platform-web/platform/knowledge.sqlite|dm-dvp.conventions.evidence|1|17|delete|
|.runtime/nw-platform-web/platform/knowledge.sqlite|dm-dvp.id.matrix-suffix|1|19|delete|
|.runtime/nw-platform-web/platform/knowledge.sqlite|dm-dvp.shc2020.comparison.observations|1|32|delete|
|.runtime/nw-platform-web/platform/knowledge.sqlite|dm-dvp.shc2020.experience.pending-validation|1|33|delete|
|.runtime/nw-platform-web/platform/knowledge.sqlite|dm-dvp.text.density|1|20|delete|
|.runtime/nw-platform-web/platform/knowledge.sqlite|dm-listing.batch-comparison.methods|1|30|delete|
|.runtime/nw-platform-web/platform/knowledge.sqlite|dm-listing.batch-comparison.methods|2|31|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.als.fieldlevel-equivalence|1|35|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.booltext.passthrough-gap|1|52|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.bulkwrite.scale|1|24|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.changemark.dialects|1|64|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.classification.visit-matrix|1|26|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.classification.visit-matrix|2|58|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.column-conventions|1|43|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.controltype.classes|1|45|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.controltype.classes|2|56|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.conventions.evidence|1|25|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.conventions.evidence|2|57|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.cover.metadata-dialects|1|66|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.discrepancy.tail|1|30|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.discrepancy.tail-dialect|1|50|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.dump.readonly-pitfall|1|67|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.dynamic.from-edc|1|34|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.dynamic.vocab|1|44|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.ec-fold-law|1|42|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.editchecks.testcase-columns|1|32|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.firewhen.enum-mapping|1|37|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.governance.layout|1|51|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.id.matrix-suffix|1|27|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.id.matrix-suffix|2|59|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.id.vocab-n-variant|1|55|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.logic.style|1|46|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.manual-review.page-method|1|40|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.manualreview.scale|1|33|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.mr.project-source-ruling|1|65|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.querytype.knob-combinations|1|63|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.querytype.text-convention|1|41|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.template.byte-fidelity|1|48|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.template.change-mark-semantics|1|38|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.template.change-mark-semantics|2|54|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.template.sheet-order|1|36|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.template.sheet-order|2|53|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.template.sheet-variants|1|62|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.testcase.design-type|1|47|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.text.density|1|28|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.text.density|2|60|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.verify.content-not-count|1|49|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.verify.row-count-parity|1|39|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.visit.naming|1|31|delete|
|.runtime/nw-employee-home/platform/knowledge.sqlite|dm-dvp.template.knobs|1|20|delete|
|.runtime/nw-platform-web/platform/knowledge.sqlite|dm-dvp.template.knobs|1|21|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.firewhen.fieldname.constraints|1|19|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.template.knobs|1|29|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-dvp.template.knobs|2|61|delete|
|.runtime/worker-home/platform/knowledge.sqlite|dm-listing-manual-float-formatted-integer-code-columns|1|20|delete|

### 删除前备份及 SHA-256

复用并校验四库一致备份：`.runtime/data-audit/backup-predelete-2026-11-26T12-06-49-285Z`。manifest.json 同时记录一致快照和原始拷贝的 SHA-256；提交前与验证阶段均检查备份哈希。

|源库|一致快照 SHA-256|
|---|---|
|.runtime/dsh-home/platform/knowledge.sqlite|`b0f1587fac5bdd99302a1d07a02298069c2155c63b7994ce2e3ac68c0cd052c2`|
|.runtime/nw-employee-home/platform/knowledge.sqlite|`5df5eca8275dc575e0e540f16fcc9d34370ef6cf5e5f91b52f15ba685fb3d0cf`|
|.runtime/nw-platform-web/platform/knowledge.sqlite|`5afc7dd0fece1b9ee9ea170e9d7eb2a7c68a292fadf8a99a73d7f6a9b6d8967a`|
|.runtime/worker-home/platform/knowledge.sqlite|`0c3bd273fd8de0e2c46ab4e9f965dd20fdc4cebc538bd7e5283b7f1d9f2dcc19`|

### 时间线（UTC）

- 删除前已核验维护窗口：3095/3096 无监听，四库 SHM 时间戳静止。
- 2026-11-26T12:06:49.287Z：生成四库删除前备份，随后复用并核验无漂移。
- 写库前修正两处预检问题：seed 总数 85 与待删数 20 的断言混淆；事件表 INTEGER PRIMARY KEY 的 sequence 别名导致 rowid 定位字段缺失。修正定位字段时保留原行哈希与原删除范围。此前失败均未打开写连接、未删除数据。
- 2026-11-26T12:07:37.786Z：.runtime/nw-employee-home/platform/knowledge.sqlite 提交 48 行删除。
- 2026-11-26T12:07:37.836Z：.runtime/nw-platform-web/platform/knowledge.sqlite 提交 70 行删除。
- 2026-11-26T12:07:37.960Z：.runtime/worker-home/platform/knowledge.sqlite 提交 351 行删除。
- 2026-11-26T12:08:02.544Z：开始删除后验证及四库 checkpoint。
- 2026-11-26T12:08:05.196Z：验证通过，确认两个提取件已删除。
- 2026-11-26T12:08:38.435Z：写入本执行记录。

### 提取件删除与遗留

- .runtime/data-audit/review-private.txt：已删除，并检查不存在。
- .runtime/data-audit/audit-private.json：已删除，并检查不存在。
- 81 条保留记录不等于业务正确认证；用户将重新跑项目学习。
- 本次为在线知识库精确逻辑删除与 WAL checkpoint，并非介质级安全擦除；授权保留的删除前备份仍含原始数据，不应作为在线检索或未经审查的恢复源。
- 服务保持停止，重启由用户另行指示；未修改学习来源或自动重放策略，后续重新学习仍需检查项目数据是否再次进入知识库。
