# 临床知识库 V2.1 + 真实系统训练 · 交接 Checkpoint（2026-12-28，第 3 棒更新）

> 本文件为当前最新 checkpoint（取代 2026-12-27 旧版）。工作树共享 `D:\project\company\ec-clinical-dsh`；**不 commit/push/reset，不输出口令/密钥，不把真实临床正文写入对话/文档/知识库，不中途提问**。上下文触达 75%（750k/1M）即写 checkpoint 并按 context-rollover 交接 fresh 会话（不传 model，继承当前模型；绝不传 claude-fable-ccs-765024）。

## 0. 用户四条硬性要求（持续有效）
1. 旧代码/旧数据彻底删除，只留统一知识库架构，无双轨。
2. 防上下文超 1M：>750k 即停新业务、写 checkpoint、交接。
3. 真实启动系统 Web（3096 控制面、3098 知识服务在 Web 内、3095 工作台、worker、开发库），真实用户方式运行/训练；Claude 只做总控修复，不绕过系统手工跑生成脚本。
4. 运行页与 chat 会话 AI 数据流同源非空白；真实训练达标准 DVP 80%（真实分数，不编造）。
补充（总控/用户指示）：开发验证阶段**不跑全量测试/verify-all/全量套件**，只做小范围定向验证/构建/类型检查；迭代「开发→小验证→重启系统→真实 Web 验证」。

## 1. 当前状态（2026-12-28 02:47 本地 / 18:47Z）
- 服务：3096/3098/3095 健康（200/200/401 登录门），由 `start-all-services.ps1 -Profile local -NoModels -NoDeid -NoBrowser` 启动（本次已 Stop→Start 切换新构建与新部署）。
- 部署：新发布代 `releases/2026-12-27T18-39-41-709Z-c6a41e9b`（dm-dvp 0.3.48 / dm-listing 0.2.18 / dm-participants 0.1.15 / dm-viz 0.1.15 / edc-build 0.1.7）；默认发布指针已切（ec.dvp rev6→0.3.48、ec.listing rev4→0.2.18、ec.participants rev3→0.1.15、ec.viz rev3→0.1.15、ec.build rev2→0.1.7）；deployment.json 备份 `.bak-before-v21-r10`；worker.patches 含 session-root.patch.yml；catalog 与 worker runtimeBundleDigest 一致（e9ddd02b272a）。
- 统一库数据：`ecpknw_40cc06d9f4eddca689af9b3a`：entries 135（120 LEGACY_MIGRATION UNVERIFIED + 15 MANUAL/AUTO_INGEST/VERIFIED 来自 R9 学习，dm-lead 5 / dm 5 / medical 5）；validations 15/15 PASSED；releases v1（未发布 v2，待 R10 激活）。
- 模板登记修复：旧表清理误删 `knowledge_assets`+`knowledge_asset_versions`（DVP 母本 sha 8b483bbb…，sourceProject 2021-CP101），已从 `.runtime/kb-cleanup-backup-20261228/` 精确恢复；`/templates/by-sha`(service) 可解析。**模板登记属部署资产，不是旧知识数据，后续清理不得再删。**
- 控制器/学习闭环：R8 环 `dvp-2021-cp101` COMPLETED TARGET_REACHED（0.80795）；R9 环 `dvp-2021-cp101-r9` FAILED（LEARNING_FAILED:s7-independent-review，见 §3 缺陷 3）；新 R10 环 `dvp-2021-cp101-r10` 正在运行（roundNumberOffset=9，maxRounds=1，appVersion 0.3.48）：18:45:10Z 进入 GENERATING（genWork ef3840b9-4774-46ac-b2c4-fab119f8c8d6，formation form-253edda0-2cf6-49bc-8990-5bbc92179d9f），此后 SCORING→LEARNING→ACTIVATING。

## 2. 本次（第 3 棒）已落盘改动（src，未提交；均已构建并部署）
### 2.1 平台知识（packages/platform-knowledge）
- `src/service.ts` `unifiedCaptureSafeAbstract`：修复 taskRef 传递——由 `source.taskRef` 改为 ingest 顶层 `taskRef`（此前 ingest 丢弃 source 内 taskRef，导致统一条目无 runId 来源，供稿回执反查恒空）。
- `src/unified/store.ts` 新增 `entriesBySourceRun(runId, tenant)`；`src/unified/runtime.ts` 新增 `capturesByRun(runId)`（只返回标识/状态，不含正文）。
- `src/http.ts` 新增路由 `/unified/captures/by-run`（SERVICE_ROUTES；返回数组，按 pluginId 可选过滤）；`src/access.ts` 新增 `unifiedCapturesByRun`（InProcess/Http）。
- `tests/unified-learning-capture.test.mjs` 增加 capturesByRun 断言。
### 2.2 控制面（packages/platform-control）
- `src/learning/autonomous-loop-activator.ts`：删除旧复核驱动死代码（ReviewDriver/loadReviewDriver/ReviewAcceptRequest/buildReviewAcceptRequest/postRaw/REVIEW_ACCEPT_PATH/REVIEW_PURPOSE_DEFAULT 及 crypto import、未用 token/pluginId/subject）；doc 更新为统一链；`OPERATOR_CREDENTIAL_MISSING`→`SERVICE_CREDENTIAL_MISSING`。
- `src/learning/autonomous-learning-loop.ts` activator 配置类型收缩为 `{candidatesPathTemplate, activationPathTemplate, knowledgeBaseUrl?, serviceTokenEnv?}`；`src/config.ts` allowedActivator 同步；`src/bootstrap.ts` activatorFor 只传 knowledgeBaseUrl。
- `src/service.ts` `captureReceiptsOf` 由 `access.learningCasesByRun` 迁移到 `access.unifiedCapturesByRun`（按 Run 反查统一库自动录入条目）；`src/formation-executor/contribution-evidence.ts` 回执判定接受 `status='DELIVERED'`（统一库供稿回执）。
- `tests/autonomous-loop-activator.test.ts` 整文件重写为统一链用例（read→validate→reread→publish；ALREADY_CONFIRMED；REVIEWER_ROLE_INVALID；SERVICE_CREDENTIAL_MISSING；validate FAILED）；`tests/autonomous-learning-loop.test.ts` 去掉旧 activator.pluginId。
### 2.3 插件（src 改，均重建 lib，版本已升）
- dm-dvp：`dm_dvp_knowledge_capture` 删 sourceCaseId、新描述（统一库语义）、topics 描述列出 manifest taxonomy.topics（`DVP_UNIFIED_TOPICS`）；删除旧库工具 `dm_dvp_knowledge_validate`/`dm_dvp_knowledge_events` 及 dm_dvp_status.tools 中对应条目。
- dm-participants / dm-viz / dm-listing：同口径——capture 统一 schema（去 sourceCaseId，新增必填 title/topics，manifest 主题别名列表，统一描述）、删除各自 `*_knowledge_validate`/`*_knowledge_events` 工具。
- edc-build：删除 `src/kernel/learning-case-open.ts`、pickOpener、CaptureRuntime.learningCaseOpen、sourceCaseId schema/文案；新增 `EDC_BUILD_UNIFIED_TOPICS`，capture 描述改统一语义。
### 2.4 测试改写/删除（按统一链）
- dm-dvp：knowledge-baseline-worker(3)/capture-shape(8)/capture-upgrade(5)/learning-chain(1 重写为统一链)/learning-case-cordis-context(2)/dvp-review-hardening(8)/production-capture(1)/knowledge-tools(3)/knowledge(6) 全过；unified-adapter-e2e 回归过。
- dm-participants：knowledge-learning-chain 重写为统一链业务 E2E（2 用例），删除 knowledge-validate.test.ts；production-capture/knowledge 更新。定向合并 14/14。
- dm-viz：同上 2 用例 + 删 knowledge-validate.test.ts；定向合并 12/12。
- dm-listing：platform-knowledge(3)/knowledge-learning-chain(3)/knowledge-loop(4)/tool-contract(8)/production-capture(1)/comparison(10)/integration(3) 全过（integration 改 skill 数 4→0 与统一检索工具断言）。
- edc-build：knowledge-capture-case(7)/edc-tools-wiring(15)/entry-exports(4)/source-tool-integration(5)/tools(8)/skill-and-standards-seeds(8)/knowledge(4)/worker-review(4) 全过。
### 2.5 重建与验证（实际执行）
- 构建：platform-knowledge、platform-control、dm-dvp、dm-listing、dm-participants、dm-viz、edc-build 全部 `node build.mjs` 成功（后台任务 exit 0）。
- tsc：platform-knowledge / platform-control / 五插件 `tsc --noEmit` 均 0 错误。
- 定向测试：platform-knowledge unified 10 文件 **61/61**；platform-control 10 文件 **89/89**；dm-listing integration 3/3；插件定向见 §2.4。
- 部署重生成：`node scripts/workbench-deployment.cjs --out .runtime/deploy-regen-20261228b` → `merge-v21-deploy-20261227b.mjs deploy-regen-20261228b`（envelope effective 0ca9e1c7b3dd；新代 18-39-41-709Z-c6a41e9b）。
- 重启：Stop→（等租约/端口）→Start；`/api/apps/*/default-release` 切五个新版本。
- 重启后验证：`/unified/practice-brief` 200 entries=15（含 knowledgeId@revision 引用，releaseVersion 1）；`/unified/maintenance` 200（revalidation 0、priorityGaps 10、conflicts 0）；`/unified/captures/by-run` 200（数组，R9 条目因修复前无 taskRef 返回 0）；audit `KNOWLEDGE_MAINTENANCE` 31 条（最近 18:43:28Z）；`KNOWLEDGE_CONFLICT_RESOLVED` 0。
- 真实浏览器（msedge headless，`.runtime/v21-ui-verify-after-restart.mjs`）：打开工作 f391b9b2 → main 242 行、41 行长文本、markers clinical.qc/QC/复核/工具调用 true、console/page error 0；截图 `.runtime/v21-ui-work-after-restart.png`。

## 3. R9 真实闭环暴露并修复的 3 个缺陷（R10 用于终验）
1. **模板登记被清理误删**（旧表清理删了 `knowledge_assets`/`knowledge_asset_versions`，`dm_dvp_knowledge_capture` 报 `DIFF_BASELINE_NOT_DELIVERED`、`dm_dvp_status.templateRegistry.state=EMPTY`，导致 s2-contrib-dbd 两次失败→DEGRADED）。→ 已从备份恢复两行（`v21-restore-template-asset.mjs`）；恢复后 s3/s4/s5 捕获全部成功：统一库 120→135，15 条 MANUAL/AUTO_INGEST/VERIFIED（dm-lead 5/dm 5/medical 5），captures-*.json 15 条 DELIVERED，round-R9-candidates.json 15 条 `uk-…@1`。
2. **统一捕获 taskRef 丢失**（`unifiedCaptureSafeAbstract` 把 taskRef 放进 `source` 内而 ingest 只读顶层 `taskRef` → 统一条目无 `source.taskRef.runId`；控制面供稿回执/新的 captures-by-run 查不到）。→ 已修复（顶层 taskRef）+ 新增统一供稿回执反查通道与 `captureReceiptsOf` 迁移 + 单测。R10 条目应带 taskRef（待验）。
3. **学习复核 JSON 契约缺失**（D07 删除 worker 固定契约后，学习目标模板只说“输出 clinical-role-judgment/1 代码块”，模型在 s7 输出扁平结构 `{protocol,roundId,runId,attempt,stepId,roleId,verdict,claims}` 无 `roles` 数组 → `WORKER_JUDGMENTS_INVALID:CLINICAL_ROLE_JUDGMENT_INVALID:roles`，两次失败→R9 环 FAILED）。→ 已在新 R10 环 learningGoalTemplate 末尾追加【复核输出格式（clinical-role-judgment/1）】完整结构（protocol/roles[{id,version,verdict,claims[].claim+evidence/conflicts/openQuestions/suggestedActions]}/[ENDORSE] 前缀要求）。未改严格校验器（避免放松封闭契约）。
- R9 残留：环状态 FAILED（round-R9-activation.json 未生成）；15 条 R9 统一条目保留（合法学习产物，无 taskRef）；s2 dbd 贡献缺失（DEGRADED）。

## 4. 待办 / 下一步（按优先级）
1. **等 R10 终态并采集证据**：`node .runtime/v21-r9-evidence.mjs` 仍指 r9，需改 loopId 或直接用 new script 采集：环 phase（期望 COMPLETED TARGET_REACHED，score 0.8079466668177007）、round-R10-candidates.json（uk-…@1）、with_taskref>0、round-R10-activation.json（activated/withheld/results outcomes：VERIFIED→ALREADY_CONFIRMED 或 /unified/validate→ACTIVATED）、unified_releases 新版本（publishRelease v2）、validations 计数、capturesByRun 命中。
   - 若 s7 仍 JSON 契约失败：检查模型输出块结构，调整 learningGoalTemplate 措辞（不要放松 parse 契约）；必要时再起 R11。
   - 若 /unified/validate 未实际被调用（因 15 条默认验证器已标 VERIFIED → ACTIVATOR 走 ALREADY_CONFIRMED 分支）：如实记录，说明 validate 路径由单测/inProcess 覆盖；不要伪造对 legacy UNVERIFIED 条目的验证。
2. 若 R10 成功：更新 `docs/CLINICAL-KNOWLEDGE-V2.1-DELIVERY-20261228.md`（追加 §6 第3棒续作）、`docs/CLINICAL-KNOWLEDGE-V2.1-PROGRESS-20261227.md`（追加 §8）与本文件；最终报告如实列出未完成项。
3. 未完成（如实，不得宣称完成）：
   - **KnowledgeService 内部旧学习个案实现未删除**：legacy `learningCaseOpen/learningCases/learningCasesByRun/learningCaseDispose/proposeFromCase/captureSafeAbstract/capture/captureFromRunEvent/captureFromProjection/clinicalPatterns` 与 `learning-cases.ts`、`pg/store/learning.ts` 仍在（旧库表 `learning_cases` 等已清空为 0 行、产品 HTTP/工具面旧入口已删；platform-knowledge 有 ~65 个旧测试文件直接依赖这些 API，整批拆分/重写属后续阶段；工作台设置页“知识审核”面板仍依赖控制面 `/api/knowledge/review/*` 旧候选通道（旧表为空）与 `/acceptance/operator`、`/knowledge/read` 旧通道，未迁移到统一审核面）。`trusted-case-binding.ts`（无生产者，仅读路径残留）、`clinicalPatterns` 路由、`/learning/clinical/open`（CLINICAL_OPEN_ROUTE）等旧路由仍在。
   - M1–M6 独立签收/盲测/QA/临床签收未做；verify-all 未跑；未 commit/push。
   - R9 s2 dbd 贡献缺失（因缺陷 1，DEGRADED）。
4. 若上下文 >750k：立即停新业务，按 context-rollover 技能写 checkpoint 并尝试 start_session(context:"fresh", use_worktree:false)（不传 model；绝不传 claude-fable-ccs-765024）；若宿主在自动回合拒绝，报告 checkpoint 已就绪并结束回合。

## 5. 关键路径/脚本
- 启动/停止：`pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/start-all-services.ps1 -Profile local -NoModels -NoDeid -NoBrowser [-Stop|-Status|-DryRun]`（Stop 后如遇 writer_lease 冲突，等 ~1-3 分钟到 lease 过期再 Start）。
- 部署重生成：`node scripts/workbench-deployment.cjs --out .runtime/deploy-regen-<name>` → `node .runtime/merge-v21-deploy-20261227b.mjs <name>` → 默认发布切换 `POST /api/apps/<appId>/default-release {version,expectedRevision|null}`。
- 证据脚本：`.runtime/v21-r9-evidence.mjs`（R9 版）、`.runtime/v21-probe-unified-http.mjs`、`.runtime/v21-probe-template-sha.mjs`、`.runtime/v21-ui-verify-after-restart.mjs`、`.runtime/v21-watch-loop-steps.mjs <loopId>`（Monitor）、`.runtime/v21-restore-template-asset.mjs`、`.runtime/v21-prepare-r10-loop.mjs`。
- 学习产出：`.runtime/train-20261225/2021-CP101-DVP-DSH/learning/R9|R10/`（captures-*.json / round-R10-candidates.json / round-R10-activation.json）。
- 控制库 `ecctlx_4d21251e9b872bc44945481a`；知识库 `ecpknw_40cc06d9f4eddca689af9b3a`；PG 查询辅助 `.runtime/pgq.mjs --db=<name> "<sql>"`。
- 旧表清理备份 `.runtime/kb-cleanup-backup-20261228/`；清理前已删 25,375 行（旧表计数均 0；仅剩 knowledge_receipts 126 / knowledge_receipt_permissions 126 / knowledge_audit_anchors 12 / knowledge_audit_meta 1667 与本次恢复的 assets 1 + asset_versions 1）。

## 6. R12 终验结果（2026-12-28 04:14 本地 / 20:14Z）——最终状态
- R12 环 `dvp-2021-cp101-r12` **COMPLETED / TARGET_REACHED**（rev 7，score 0.8079466668177007≥0.80）；激活 candidates 13 / activated 7 / withheld 6 / failed 0；统一发布 **v2** 已生成（161 条）。
- 统一库 161 条（120 LEGACY + 41 MANUAL/AUTO_INGEST 全 VERIFIED）；validations 41/41；`/unified/captures/by-run` 对 R12 学习 lead run（fs-56926b0884275648215a8c9d288297ab）返回 13；practice-brief entries=20 releaseVersion 2；maintenance priorityGaps 33/conflicts 0。
- 本轮又修 2 缺陷：clinicalRoleJudgment evidence 等上限 160/500→2000（manifest.test.mjs 同步 12/12）；platform-runtime KNOWN_METADATA_PREFIXES 增 UAT（guard 测试 23/23；build.mjs d.ts 步骤因 PATH 无 node 报错，已直接 `tsc -p tsconfig.build.json` 退 0 补齐）。服务在 19:53Z 左右重启后保持健康（3096/3098=200、3095=401）。
- 文档已更新：`CLINICAL-KNOWLEDGE-V2.1-PROGRESS-20261227.md` §8、`CLINICAL-KNOWLEDGE-V2.1-DELIVERY-20261228.md` §6、本文件 §1/§3/§4/§6。
- 交付标准四条：①旧码/旧数据——旧表数据 0、产品旧入口已删、插件旧工具与旧链测试已清，但 KnowledgeService 内部旧学习个案实现/模块与工作台旧审核通道仍未删除（见 §4-3）；②上下文管理——本棒在 750k 内完成，无溢出；③真实系统 Web 训练——R12 十次真实闭环（R8–R12）中最终 R12 新统一学习链端到端 COMPLETED 0.80795；④运行页/chat 同源非空白——重启后 msedge 复验通过。
- 无后续写入进行中；若新会话接手，按 §4 未完成项继续。


## 7. 2026-12-28 第 4 棒收口状态（当前最新 checkpoint）

- **完成**：用户硬性要求 1 的旧实现收口——platform-knowledge 旧学习个案/旧候选/旧审核/旧投影/旧分诊/旧隔离实现与 26 个模块、旧 HTTP 路由、旧工具面、旧装配全部删除；platform-control 旧 `/api/knowledge/review/*`、`/api/knowledge/lens/read`、`/acceptance/operator`、`/knowledge/read` 代理与 `clinical-review-authority`/`trusted-case-binding` 删除；platform-workbench 设置页旧知识审核面板/组件/API 删除，保留统一知识冲突面板；五插件 capture 提示/helper 收口并升版重建。
- **测试**：platform-knowledge 删除 86 个旧测试、workbench/control 删除旧通道测试并迁移 8 个夹具测试；定向 isolated-pg：unified 21/21、control 12/12、夹具组 15/16（1 个既有 D04 陈旧断言 `bootstrap-knowledge-default:104`）。8 目标包 build/tsc 0 错误，check-development-standard PASSED。
- **旧表**：`ecpknw_40cc06d9f4eddca689af9b3a` 79→72 表；DROP 7 张 0 行旧表（备份 `.runtime/kb-cleanup-backup-20261228/v21-drop-old-tables-20261228.json`）；schema/ladder/RLS/bind-instance-org 同步去旧表 DDL/登记；临时库自测通过。
- **部署/真实系统**：新代 `releases/2026-12-28T01-00-55-321Z-fc713b89`（dm-dvp 0.3.50 / dm-listing 0.2.20 / dm-participants 0.1.17 / dm-viz 0.1.17 / edc-build 0.1.9；bundleDigest `7ecabd5a4eb7`）；默认指针已切（ec.dvp rev8→0.3.50、ec.listing rev6→0.2.20、ec.participants rev5→0.1.17、ec.viz rev5→0.1.17、ec.build rev4→0.1.9）；服务 3096/3095 up、3098=200；统一库 161 条 / validations 41 / release v2 完好；旧路由全部 404；真实 msedge 设置页（旧面板/旧请求消失、知识冲突在）与工作 f391b9b2 会话（242 行/41 长文/markers 全 true）通过（唯一 console error=既有 `/api/regions/current` 404）。
- **未完成/外部项**：M1–M6 独立签收/盲测/QA/临床签收、配对/向量/重排评估未做；verify-all 未跑；未 commit/push；根 `scripts/` 旧学习轮次脚本未清（范围外、非产品入口）；历史模板库按设计不 drop。
- 证据文档：`CLINICAL-KNOWLEDGE-V2.1-DELIVERY-20261228.md` §7、`CLINICAL-KNOWLEDGE-V2.1-PROGRESS-20261227.md` §9。


## 8. 2026-12-28 第 4 棒追加 checkpoint（新口径 a/b 已落，c 待下一棒）

- 用户新强制要求见共享笔记 `user-guidance-20261228-dvp-all-sheets-80-and-no-hardcode.md`：①DVP 所有 sheet 逐项一致率 ≥80% 才算达标（不得用综合 overallRatio 宣称）；②绝不硬编码限制 DeepSeek Harness 能力（不强制工具顺序/不固定答案模板/不人为截断封顶/不写死岗位契约/不改口径伪造）。
- 已落 (a)：`plugins/dm-dvp/src/compare/index.ts` collectOtherStats 纳入全部非标准 sheet（治理页也按 others 口径）；R12 真实逐 sheet 指标（target 0.8）：
  - FieldEditChecks 0.9010(PASS,struct 0.9682)；EditChecks 0.0000(0/829,struct 0.8325)；ManualReview 0.0500(4/80,struct 0.5789)；Dynamic 0.0000(0/939,struct 0.2510)；DVP Approval Form 1.0(17/17)；Cover 1.0(8/8)；Version History 0.0(0/10,base9/gen1)；Sheet2 1.0(2/2)；overallRatio 参考 0.80743498；未达标=[EditChecks,ManualReview,Dynamic,Version History]。证据：`.runtime/v21-r12-persheet-metrics.json`（重算命令见 delivery §8.1）。
- 已落 (b)：`scripts/lib/autonomous-loop/dvp-scorer.mjs` 返回 `metrics.sheets[]/perSheetTargetRatio/allSheetsPass/sheetsBelowTarget`，compareRound target 取 `context.perSheetTargetRatio`(0.8)；`packages/platform-control/src/learning/autonomous-learning-loop.ts` 的 `TARGET_REACHED` 改为 `overallRatio≥targetOverallRatio && perSheetPass`（配置 targetPerSheetRatio 或 scorer 给出 sheets 时强制；缺 sheets 不算达标），审计记 perSheetTargetRatio/perSheetPass/sheetsBelowTarget；`config.ts` 允许键加入 targetPerSheetRatio；deployment.json 两 DVP 环加 targetPerSheetRatio 0.8 与 context.perSheetTargetRatio="0.8"（备份 `.runtime/platform-live/deployment.json.bak-before-persheet`）。dm-dvp/control tsc 0、build 成功。重启后需复核 3096/3098/3095 与 unified 接口。
- R12 归因初查（仅统计量）：`round-R12-diff.json` attribution = t1 0 / t2 0 / t3 0 / templateDrift 0 / pluginDefect 0 / unclassified 1921（模板尚未人工归因）；observedDifferences：EditChecks VISIT_MISMATCH 293、CONDITION_OR_MULTIPLICITY 369、TYPE_MISMATCH 98；Dynamic AMBIGUOUS_TARGET 107、VISIT_MISMATCH 90、TYPE_MISMATCH 86、CONDITION_OR_MULTIPLICITY 44、COVERAGE_MISSING 231、COVERAGE_EXTRA 375；FieldEditChecks AMBIGUOUS_TARGET 10、COVERAGE_MISSING 25、COVERAGE_EXTRA 32；ManualReview COVERAGE_MISSING 57、VISIT_MISMATCH 9。下一棒据此定位生成/配对/渲染口径问题。
- 下一步 (c，未开始)：按真实系统 Web/闭环/Harness（不可硬编码限制）定位并修复 4 个低一致率 sheet。建议起点：读 `.runtime/train-20261225/2021-CP101-DVP-DSH/4-DVP/comparison/R12/round-R12-diff.json`（pages[]/attribution）与 `round-R12-rules.ndjson` 统计 matched/differing 原因、full-diff.xlsx 明细，以及 dm-dvp 生成端模板匹配/规则渲染/行键配对逻辑（compare/rules.ts、pairing.ts、attribution.ts、plugins/dm-dvp 捕获与提示词），判断是配对/引擎口径缺陷还是生成内容能力不足；每轮用真实闭环（dvp-2021-cp101-rXX，targetPerSheetRatio 0.8）跑分，直到 scorer `allSheetsPass=true` 且 overallRatio≥0.8，再更新交付文档；禁止绕过系统手工跑生成脚本、禁止硬编码/特判/伪造。
- 旧代码收口与本棒其余证据见 HANDOFF §7、DELIVERY §7、PROGRESS §9。
