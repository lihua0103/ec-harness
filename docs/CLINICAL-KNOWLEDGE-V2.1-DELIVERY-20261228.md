# 临床知识库 V2.1 本轮交付记录（2026-12-28）

> 续接 `CLINICAL-KNOWLEDGE-V2.1-HANDOFF-CURRENT.md`。本文件只记录**实际执行过的命令、落盘改动与实测结果**；不代替独立验收签收。所有测试/演练使用合成数据与隔离 PostgreSQL；真实项目训练仅记录统计量、摘要与路径，不输出临床正文或密钥。

## 1. 真实系统 Web 训练：2021-CP101 R8 达标（≥0.80）

- 训练项目：`D:\project\company\epro\Project\EC-DVP-DSH-DEV\2021-CP101-DVP-DSH`（方案/ALS/CRF 与标准 DVP 的人工基线；训练工作区 `.runtime/train-20261225/2021-CP101-DVP-DSH/workspace` 与真实项目输入逐文件 sha256 一致；基线 DVP sha256 前缀 `8b483bbb28a3e5ce`）。
- 启动方式：真实服务（控制面 3096、知识服务 3098 于 Web 进程、工作台 Web 3095、开发库 PostgreSQL）；由平台自主编排学习闭环 `dvp-2021-cp101`（`autonomousLearningLoops` 配置，maxRounds=4）经调度器自主创建生成工作/队形、由 DeepSeek Harness + 配置模型路由（`deepseek-v4.1-flash-1214`）执行 Worker；评分由部署配置的 `scripts/lib/autonomous-loop/dvp-scorer.mjs` → dm-dvp `compareRound` 对生成件与标准 DVP 基线计算。未由 Claude 充当 Harness，未手工跑生成脚本。
- R8 结果（round 4，系统闭环终态）：
  - `phase=COMPLETED`，`stopReason=TARGET_REACHED`，revision 51。
  - **overallRatio = 0.8079466668177007（≥ 0.80）**；分项：designCoverage 0.77902 / ruleValidRate 0.59221 / codingConsistency 0.92269 / typeDistSimilarity 0.95036 / pagePlanCoverage 1 / ruleScaleRatio 0.97334。
  - 生成工作 `f391b9b2-f194-4ff4-b620-ae73850f579b`（formation `form-6c0a2c1d-f815-4d56-a93d-d1099beafc6d`，5 步 S1 lead → S2/S3 供稿 → S4 集成 → S5 独立 QC 全部 DONE）；生成件 `.runtime/train-20261225/2021-CP101-DVP-DSH/4-DVP/2021-CP101_DVP_R8_TemplateMatched.xlsx`（sha256 前缀 `b0ce226aeec94591`）；对照产物 `4-DVP/comparison/R8/round-R8-full-diff.xlsx`。
  - 学习工作 `25751e62-217e-44b6-935d-7b9b57a72ba6`：6 步完成；激活候选 18、已激活 14、未认可保留 4（`round-R8-activation.json`）。
- 修复记录（真实使用中发现→修→重启→再运行）：R8 首轮暴露并修复 3 个系统缺陷：
  1. 部署重生成后目录 `runtimeBundleDigest` 未同步 → `DEPLOYMENT_RUNTIME_MISMATCH`（已同步 catalog）。同时 dm-dvp/dm-listing lib 摘要变化需升版本重登记（见 §3）。
  2. D04 删除旧库活库快照回退后，Run 知识绑定（`bindKnowledge`）无旧发布指针时失败 → `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE`。新增统一库发布快照绑定口（`KnowledgeService.unifiedBindSnapshot`：租户/项目作用域 ACTIVE、有效期实时否决、摘要公式同快照合同），并补测试 `unified-bind-snapshot.test.mjs`。
  3. Worker profile/session-root 补丁使用 YAML 子集不支持的流式映射/单引号（`{...}`、`['docs/']`、`'D:\...'`）→ `DISPATCH_RESPONSE_UNCONFIRMED` 子集外语法。已改为块样式+双引号并修正生成器（`setup-worker-profile.cjs`、`render.cjs`），重建封套摘要；另修复学习闭环墙钟上限（12h→7d）。
- 学习链切换：R8 学习轮在切换前的运行进程内完成（旧候选接受通道，随后 13 条新 ACTIVE 经验经统一迁移进入统一库）。R8 完成后已把生产代码切换为统一链（见 §2），后续轮次直接走统一库；本轮未再跑新一轮真实系统训练来验证新学习链（见 §5 未验证项）。

## 2. 本轮代码改动（未提交，全部保留在工作树）

### 2.1 统一知识库 / 学习链生产调用
- `packages/platform-knowledge/src/unified/default-validator.ts`（新）+ `service.ts`：`sharedUnifiedRuntime` 默认注入确定性验证器（五要素完整性/作用域、卫生闸、反例与适用条件三组用例；LEGACY_MIGRATION 与无套件不伪造验证）。
- `packages/platform-knowledge/src/unified/migration.ts`、`service.ts`、`http.ts`：迁移器支持操作者逐条显式批准隔离作用域（`approvals`）与租户为空受控种子纳入（`includeTenantless`）；新增 `POST /unified/migrate`（运维、批准人取连接身份）、`POST /unified/read`、`POST /unified/maintenance`（再验证队列/补盲优先队列/冲突计数/有界去项目化 Job）、`POST /unified/practice-brief`。
- `packages/platform-knowledge/src/service.ts`：新增 `unifiedCaptureSafeAbstract`（插件受限抽象→统一库 shared/AUTO_INGEST、卫生闸、确定性验证、幂等键去重、NO_OUTPUT/HYGIENE_REJECTED 语义）、`unifiedPracticeBrief`（带缓存）、`unifiedMaintenance`。
- `packages/platform-knowledge/src/cordis.ts`、`scope.ts`：插件面/生产面/边界新增 `unifiedCaptureSafeAbstract`；`platform_knowledge_capture_safe` 改走统一捕获；删除旧工具 `platform_knowledge_search`/`search_pinned`/`search_run`/`cite`/`get`/`capture`/`projections`/`learning_cases`/`learning_case_dispose`/`candidates`/`status`（旧检索/候选/个案工具面）与旧复盘技能注册；删除知识 HTTP 路由 `/learning/cases/*`（open/list/dispose/propose/projects）、`/learning/capture-safe`、`/learning/captures/by-run`。
- 插件：`plugins/dm-dvp`（capture 改统一捕获、移除 `dm_dvp_learning_case` 工具与 `learning-case-tool.ts`）、`plugins/dm-listing`、`plugins/dm-participants`、`plugins/dm-viz`、`plugins/edc-build` 捕获调用改 `unifiedCaptureSafeAbstract`；五插件不再在装配时 `importSeeds` 写入旧库（种子经验已在统一库发布）。
- `packages/platform-control/src/learning/autonomous-loop-activator.ts`：激活改为统一链——独立 QC `[ENDORSE]` 候选经 `/unified/read` 读回、`/unified/validate`（qc.endorsement 套件、证据含 QC runId）标注 VERIFIED、读回确认后 `/unified/publish`；未认可候选 withheld；服务凭据取自 `DSH_KNOWLEDGE_SERVICE_TOKEN`。
- `packages/platform-control/src/http.ts`、`service.ts`：删除 `/api/learning/*` 旧学习个案路由与代理方法。

### 2.2 剩余开发项接线
- Practice Brief：`access.ts`（InProcess/Http）新增 `unifiedPracticeBrief`；`platform-control/src/{worker.ts,child-worker.ts,bootstrap.ts}` 按生效岗位（角色需求+显式选择+队形岗位）取简报并渲染进 Worker 提示段（有界 8 条/4000 字符；失败降级不阻断；知识 OFF 臂不注入）；`renderPracticeBriefSections` 纯函数。对照 `bootstrap.ts` 重构了 `HttpKnowledgeAccess` 的单一实例创建。
- 调度任务：`scheduler.ts` 新增 `knowledgeMaintenance` 节拍（缺省 5 分钟节流，异常不阻断）+ `bootstrap.ts` 装配 `service.runUnifiedKnowledgeMaintenance(... executeDeprojectize: true, limit: 10)`；审计事件 `KNOWLEDGE_MAINTENANCE`（实测 16:45Z 拍：`priorityGaps=1`，说明补盲队列被系统调度读取）。
- 冲突工作台：控制面 `GET /api/knowledge/conflicts`、`POST /api/knowledge/conflicts/resolve`（权限 `knowledge.review.read/accept`，操作者写入 actorId+审计 `KNOWLEDGE_CONFLICT_RESOLVED`）；工作台 `api.ts` + `client/knowledge-conflicts.tsx`（必须填依据、保留方胜出、淘汰方撤回、刷新）已挂入设置页；真实浏览器验证到卡片与接口数据（当前 0 冲突）。
- 旧脚本清理：删除 `scripts/kcurate-maintenance-20261222.mjs`、其测试、`scripts/knowledge-review-deploy-drill.mjs`（引用已删门禁/旧配置键）。
- 容量/恢复测量：新增 `packages/platform-knowledge/scripts/unified-capacity-recovery.mjs`（隔离 PG + 合成数据），实测（200 条/100 查询）：录入 1949ms（均值 9.74ms/条）；检索 p50 21.51ms / p95 27.24ms / 均值 22.32ms；实践简报 p50 0.66ms；重启恢复：发布版本与 ACTIVE 数保持（4/199）、撤回条目状态 REVOKED 且重启后检索不再命中、重启后首查 24.58ms。未定义规模化承诺。
- 配置/工具修复：`scripts/setup-worker-profile.cjs`、`scripts/lib/model-route-sync/render.cjs` 输出 YAML 子集兼容样式；`.runtime/worker-home/profiles/worker/cordis.patch.yml` 与 `.runtime/platform-live/session-root.patch.yml` 改为块样式/双引号（会话根指向 `.runtime/nw-platform-web/sessions`）。

### 2.3 部署、迁移与数据清理（开发库）
- 发布：插件版本 dm-dvp 0.3.47 / dm-listing 0.2.17 / dm-participants 0.1.14 / dm-viz 0.1.14 / edc-build 0.1.6；重生成代 `releases/2026-12-27T17-17-42-187Z-1de70123`（`deployment.json` 备份 `.bak-before-v21-final-regen`）；`worker.patches` 保留 `session-root.patch.yml`；闭环 `appVersion=0.3.47`；默认发布指针已切换（ec.dvp rev5→0.3.47、ec.listing rev3→0.2.17、ec.participants rev2→0.1.14、ec.viz rev2→0.1.14）。
- 迁移：`uk-03/04/05` 列/表已在开发知识库（`ecpknw_40cc06d9f4eddca689af9b3a`）核验存在；旧 ACTIVE 123 条经 `/unified/migrate`（操作者批准 shared + 纳入租户为空种子）迁移：首轮 109 条 → 107 活跃 + 2 条卫生拒绝（PROTOCOL_SPECIFIC / PROJECT_IDENTIFIER，隔离不入库）；R8 增量 14 条 → 映射 13 条 + 1 条卫生拒绝；最终统一库 ACTIVE 120 条；每轮 `classificationComplete=true`、`unexplained=0`（`switchReady=false` 仅因 3 条卫生拒绝项被隔离，未强行入库）。
- 清理：备份 `.runtime/kb-cleanup-backup-20261228/`（62 张旧表、18966 行 JSON，不入库不输出正文）；`v21-kb-cleanup.mjs apply` 删除 25,375 行旧知识/学习个案/旧反馈/旧快照/旧验证与用量账等；最终 `knowledge_revisions=0`、`learning_cases=0`、`learning_proposals=0`、`knowledge_feedback=0`、`knowledge_seed_imports/states=0`，统一库 `knowledge_unified_entries=120` 活跃；审计锚点/元数据保留（12/1667），个人设置/项目档案/目录等保留资产未动。重启服务后再次核对旧表保持 0（新代码不再写旧库种子/捕获）。

## 3. 验证结果（实际执行）

| 命令/检查 | 结果 |
|---|---|
| `tsc --noEmit`：platform-knowledge / platform-control / platform-workbench / dm-dvp / dm-listing / dm-participants / dm-viz / edc-build | 全部 0 错误（最终源码与仓库内现有测试类型；`learning-project-scope.test.ts` 等旧 API 测试已随 API 删除） |
| `node scripts/check-development-standard.mjs` | `DEVELOPMENT STANDARD CHECK PASSED`（仅存量 ratchet 提示） |
| `isolated-pg … platform-knowledge run-tests`：unified-bind-snapshot / unified-learning-capture / unified-knowledge / unified-m1 / unified-m3 / unified-migration / d08-legacy-removed | **47/47 通过**（含新增统一绑定快照与统一学习捕获测试） |
| `isolated-pg … platform-control run-tests`：d03-legacy-removed / d06-legacy-removed / worker-guidance / autonomous-learning-loop / config-autonomy-keys | **34/34 通过** |
| `isolated-pg … dm-participants` 全量 | 69/71 通过（2 失败均为旧学习链/旧绑定点测试，已被统一链取代待改写） |
| `isolated-pg … dm-viz` 全量 | 191/192 通过（1 失败为旧学习全链 F4 测试，同上） |
| `isolated-pg … dm-dvp` 全量（套件按全量 543 跑） | 517/543 通过；26 失败为旧 capture/学习个案/旧种子导入/旧工具测试（旧接口已退役，待改写为统一链用例） |
| capacity/recovery 脚本 | 通过并产出实测数据（见 §2.2） |
| 真实浏览器（Edge/Playwright）：工作 `f391b9b2` 进入会话 | 中央原生 Chat 显示 R8 运行原生会话（S5 QC 复核正文、10.5M tok、会话 `fs-813ae`），非空白且与运行同源；截图 `.runtime/v21-ui-work.png` |
| 真实浏览器：设置页 | 「知识冲突」卡片真实渲染并读取 `/api/knowledge/conflicts`；截图 `.runtime/v21-ui-settings.png` |
| 服务健康 | 3096 `/health` ok、3095 可达（401 登录门）、3098 `/health` 200；`/unified/maintenance` 200（priorityGaps 1）、`/unified/conflicts` 200 []、学习闭环 `COMPLETED TARGET_REACHED` |

## 4. 旧代码清理现状（如实）
- 已删除/替换：旧镜像、旧库活库回退、控制面检索/沉淀门禁、固定角色 JSON 契约与截断、DVP/Listing 硬编码主题常量（前任）；本轮删除旧学习个案与旧候选/旧检索工具面、知识服务旧学习/捕获 HTTP 路由、控制面旧 `/api/learning/*` 路由与代理方法、`dm_dvp_learning_case` 工具与模块、旧脚本；五插件停止向旧库导入种子。
- 仍保留但已无外部产品面入口（内部实现待收口）：`KnowledgeService` 内旧 `learningCaseOpen/captureFromProjection/learningCases/captureSafeAbstract/capture/proposeFromCase` 等方法及 `learning-cases.ts` 模块、旧库 `claims/coverage` 验证器（架构明确保留的可执行验证能力）、旧候选审核 `/review/candidates*` 与 `/acceptance/operator`、`/knowledge/read` 等控制面审核/操作通道（工作台知识审核面板仍依赖，后续应随统一审核面迁移再删）。旧库表结构保留（数据已清空），以便保留审计/验证映射；未 DROP 表。

## 5. 未验证 / 遗留项（不得宣称完成）
1. **新统一学习链未再跑一轮真实系统训练**：R8 学习轮在切换前进程内旧链完成；新链（`unifiedCaptureSafeAbstract` + 统一激活器）经服务单测、类型检查与 HTTP 端点实测，但未在真实 Worker 学习轮端到端复跑。后续开启新闭环轮次时应首先验证：`dm_dvp_knowledge_capture` 写统一库返回 DELIVERED、候选清单 knowledgeId@revision 属统一库、激活器 `/unified/validate` + `/unified/publish` 成功并刷新学习报告。
2. **旧测试待改写**：dm-dvp 26 项、dm-participants 2 项、dm-viz 1 项失败均为旧链测试；需按统一链语义重写后全量复跑。`verify-all` 未跑。
3. **独立验收未做**：M1–M6 独立盲测/QA/临床签收、配对评估、向量/重排评估仍未做；不得宣称生产就绪。
4. 本轮未提交/推送；未改生产 profile。

## 6. 2026-12-28 第 3 棒续作：R12 真实闭环统一学习链终验（取代 §5-1/§5-2 的未验证状态）

- **R12 真实系统闭环达标**：`dvp-2021-cp101-r12`（offset=11,maxRounds=1,appVersion 0.3.49）`COMPLETED / TARGET_REACHED`，rev 7，updatedAt 2026-12-27T20:14:29.530Z；score **0.8079466668177007（≥0.80）**；生成工作 `8103d02a…`（S1–S6 完成，S3 生成贡献 DEGRADED）；学习工作 `6bae9943…` 6 步完成。
- **统一学习链实测**：`round-R12-candidates.json` 13 条全部 `uk-…@1`；统一库 161 条（120 LEGACY + 41 MANUAL/AUTO_INGEST：R9 15、R10 13、R12 13，均 VERIFIED，failed 0）；validations 41/41 PASSED；R12 条目带 `source.taskRef.runId`；`POST /unified/captures/by-run` 返回 13；激活器 `round-R12-activation.json`：candidates 13 / activated 7 / withheld 6 / failed 0；7 条 ENDORSE 为 `ALREADY_CONFIRMED`（默认验证器已标 VERIFIED，故未调用 `/unified/validate`），6 条 CONCERN 为 `WITHHELD_NOT_ENDORSED`；`/unified/publish` 生成统一发布 **v2**（161 条，2026-12-27T20:14:29.524Z）。`/unified/practice-brief {roleId:'clinical.dm'}`→200 entries=20 releaseVersion 2；`/unified/maintenance`→200（revalidation 0/priorityGaps 33/conflicts 0）。
- **本轮修复的 4 个真实缺陷**（详见 progress §8.2）：①模板登记（knowledge_assets/asset_versions）被旧表清理误删→自备份恢复 1+1 行；②统一捕获 taskRef 未落顶层→修复+新增 captures-by-run 反查并迁移 `captureReceiptsOf`；③学习复核 JSON 契约缺失→学习模板补 clinical-role-judgment/1 结构提示，并将 evidence/conflicts/openQuestions/suggestedActions 单项上限 160/500 放宽为 2000（`clinicalRoleJudgment.ts`，仍封闭有界）；④subject-data-guard 误杀 `UAT-xx`→`KNOWN_METADATA_PREFIXES` 增 `UAT`（platform-runtime）。
- **旧代码/旧测试收口**：activator 旧复核驱动死代码与配置键删除（activator 仅保留 candidatesPathTemplate/activationPathTemplate/knowledgeBaseUrl/serviceTokenEnv）；五插件删除旧库 `*_knowledge_validate`/`*_knowledge_events` 工具与 edc-build learning-case-open/pickOpener；四个 capture 工具统一为 title/topics 必填、无 sourceCaseId；dm-dvp 9 个测试文件、dm-participants/dm-viz knowledge-learning-chain 重写为统一链业务 E2E 并删 knowledge-validate 测试，dm-listing/edc-build 旧链测试改写删除——定向测试全过（knowledge unified 61/61、manifest 12/12、control 89/89 + role-output 8/8、runtime guard 23/23、插件定向合并述于 progress §8.3）；tsc 0 错误；check-development-standard PASSED。
- **构建/部署/浏览器**：新代 `releases/2026-12-27T19-23-12-794Z-c8fc9e05`（0.3.49/0.2.19/0.1.16/0.1.16/0.1.8，bundleDigest 81361c26d44e），默认发布指针已切；重启后 3096=200/3098=200/3095=401；msedge 复核工作 f391b9b2 会话同源非空白（242 行、41 行长文本、markers true、0 error；截图 `.runtime/v21-ui-work-after-restart.png`）。
- **仍未完成（不得宣称）**：KnowledgeService 内部旧学习个案实现/learning-cases.ts/pg store 未删除（~65 旧测试依赖；产品面旧入口已删、旧表数据 0）；工作台旧知识审核面板未迁移到统一审核面（仍走 `/api/knowledge/review/*`、`/acceptance/operator`、`/knowledge/read`）；`/unified/validate` 真实环未触发（由单测覆盖，未伪造验证）；M1–M6 独立签收/盲测/verify-all 未做；未 commit/push。


## 7. 2026-12-28 第 4 棒续作：旧学习个案/旧审核链收口与旧表清理（用户硬性要求 1）

依据 `CLINICAL-KNOWLEDGE-V2.1-HANDOFF-CURRENT.md` §4-3 清单执行；开发验证仅做定向 tsc/build/小范围测试，不跑全量套件/verify-all。

### 7.1 代码删除/迁移（实际落盘，未提交）
- **platform-knowledge**：删除 26 个旧实现模块文件：`learning-cases.ts`、`review.ts`、`review-delegation.ts`、`operator-acceptance.ts`、`revision-hold.ts`、`auto-validation.ts`、`acceptance.ts`、`lens/{lens-read-service,lens-read,lens-viewer-directory,review-detail,validation-lens}.ts`、`read-facts/inventory-facts.ts`、`pg/store/{inventory,learning,projections,triage}.ts`、`pg/ensure-learning-role-columns.ts`、`learning/{clinical-patterns,learning-signal-dispatch,activation-evidence,activation-evidence-service,activation-evidence-client,learning-budget-schema}.ts`、`feedback/activation-context.ts`、`triage/learning-triage.ts`。
- `KnowledgeService` 删除旧方法：`learningCaseOpen/learningCases/learningCasesByRun/learningCaseDispose/proposeFromCase/learningCaseVisible/learningCaseProjects/capture/captureSafeAbstract/captureFromRunEvent/captureFromProjection/listProjections/claimProjection/projectionMetrics/readKnowledgeRevision/recordTriageDecision/clinicalPatterns/reviewCandidates/acceptReviewCandidate/setReviewCandidateState/setReviewCandidateHold/inventoryFacts/readCandidate/readReviewCandidate/setClinicalReviewAuthority/setLensViewerResolver/learningActivationContext/activationRunProject` 及旧 store 接口条目；`scope.ts` 去 `capture/captureSafeAbstract`。
- 平台知识 HTTP 删除旧路由：`/learning/clinical/open`(CLINICAL_OPEN_ROUTE)、`/learning/clinical-patterns`、`/knowledge/read`、`/review/candidates*`（5 条）、`/inventory-facts`、`/acceptance/operator`、`/lens/read`、`/triage/decisions`、`/knowledge/activation-evidence/by-proposal`、GET `/knowledge/feedback/activation-context`；同步移除 review delegation/security、operator acceptance、activation evidence、auto-validation 装配与旧配置键 `http.reviewSecurity`/`lensViewerDirectoryFile`；`authority-cli.ts`/`cordis.ts` 同步；`build.mjs` 去 `learning-cases` 入口并清理 `lib` 中 28 个旧产物（含 d.ts/map）。
- 旧库代码引用清理：`pg/store/profile-correction.ts` 不再写 `learning_cases`（`learningCaseId` 恒空）；`pg/store/core-crud.ts` 去 `learning_cases` 子查询与 `revision-hold` 检查；`pg/store/search.ts` 去 hold 排除 SQL；`validation.ts` `revisionHeldOf` 恒 false（去旧表查询）；`validation-task.ts` 不再写 `knowledge_triage_decisions`；`store.ts` 去 `ProjectionRecord/ProjectionOutcome/TriageDecisionRow` 类型与解码；`learning/clinical-review.ts` 对旧存储方法做可选读取（旧表删除后返回 undefined，仅保留 marker 判定）；`pg/bootstrap.ts` 去 `ensureLearningRoleColumns` 调用。
- **platform-control**：删除旧审核/操作路由 `/api/knowledge/review/{candidates,accept,state,inventory,hold,receipts}` 与 `/api/knowledge/lens/read` 及 service 方法（`knowledgeReviewCandidates/acceptKnowledgeCandidate/setKnowledgeReviewCandidateState/knowledgeReviewInventory/setKnowledgeReviewCandidateHold/knowledgeLensRead/captureSafeAbstract/reviewContext/clinicalReviews`）；删除 `src/learning/clinical-review-authority.ts`、`src/learning/trusted-case-binding.ts`；`api-cli.ts`/`bootstrap.ts` 去 `reviewDelegation` 装配；`runs.ts`/`scheduling/progress-reconciliation.ts`/`service.ts` 去 `internalTrustedCaseBinding` 逻辑；删除旧脚本 `packages/platform-control/scripts/p1-acceptance.ts`。
- **platform-workbench**：设置页移除旧「知识审核」面板（`KnowledgeReviewPanel`）及其 reviewError/验收命令状态，保留统一知识库「知识冲突」面板作为统一治理面；删除 `client/knowledge-review.tsx`、`client/knowledge-inventory.tsx`、`client/knowledge-lens-result.tsx`、`client/clinical-review-state.ts`；`api.ts` 删除旧 review/lens 类型与方法（`knowledgeReviewCandidates/acceptKnowledgeCandidate/setKnowledgeReviewCandidateState/knowledgeReviewInventory/setKnowledgeReviewCandidateHold/knowledgeReviewReceipts/exportKnowledgeReviewReceipts/knowledgeLensRead`）。
- **五插件 + edc-build**：生产态捕获提示从旧 `POST /learning/capture-safe` 改为统一知识库通道说明；dm-dvp 将 `LearningCaseRuntime/resolveLearningCaseRuntime/learningCaseWorkerReader/learningCaseRuntimeField` 重命名为 `CaptureRuntime/resolveCaptureRuntime/captureWorkerReader/captureRuntimeField`（行为不变，仅命名收口）；版本递增并重建 lib：dm-dvp 0.3.50、dm-listing 0.2.20、dm-participants 0.1.17、dm-viz 0.1.17、edc-build 0.1.9。
- **SQL/配置**：`pg/knowledge-schema.sql`、`pg/schema-ladder.sql` 删除 7 张旧表 DDL 与 `knowledge_projections` ALTER、旧索引、v22/v23 旧表 ALTER/约束块；`pg/rls-policies.sql` 移除旧表登记与 `learning_case_decisions` 特例；`pg/bind-instance-org.sql` 与 `src/pg/store/instance-org.ts` 的 RLS ledger 校验 30→25。隔离临时库自测：`identity.sql → knowledge-schema.sql → schema-ladder.sql → rls-policies.sql → search-indexes.sql → asset-bytes.sql` 全部 OK，旧表=[]、rls ledger tenant rows=25。
- **运行配置**：从 `.runtime/model-routes.json`（备份 `.runtime/model-routes.json.bak-before-v21-r13`）、`scripts/lib/model-route-sync/render.cjs`、`.runtime/nw-platform-web/profiles/web/cordis.patch.yml`（备份 `.bak-before-v21-r13`）移除已无消费者的 `reviewSecurity`。
- **残留 grep**：对 platform-knowledge/platform-control/platform-workbench/五插件+edc-build 的 `src`、`lib`（含 `.d.ts`）、manifest 与 SQL 逐一 grep：`learningCaseOpen/learningCases/captureFromProjection/reviewCandidates/operatorAcceptance/clinicalPatterns/readKnowledgeRevision/learning-cases/review-delegation/operator-acceptance/revision-hold/trusted-case-binding/clinical-review-authority` 及旧路由串均 **0 命中**（`/api/knowledge/review/*` 等旧路径 HTTP 实测 404/API_ROUTE_NOT_FOUND）。

### 7.2 旧测试处理
- platform-knowledge 删除 86 个依赖已删旧 API/模块/路由的过时测试文件（82 个见 `.runtime/kb-v21-deleted-old-tests.txt`，另删 `activation-context*.test.*` 3 个与 `pg-ensure-learning-role-columns.test.mjs`）；保留 unified 系列与其余仍针对现存行为的测试。
- platform-control 删除 6 个旧审核通道测试（`capture-disabled-transparency.test.ts`、`knowledge-inventory-hold.test.mjs`、`knowledge-review-http.test.ts`、`knowledge-review-state.test.ts`、`review-delegation-hosted.test.mjs`、`wb-05-review-receipts.test.ts`）；从 `enterprise-clinical-policy.test.ts`/`progress-recovery-handoff.test.ts`/`knowledge-excerpts.test.ts` 移除引用已删模块的旧用例；`knowledge-command-route.test.ts` 去 `ClinicalReviewBridge` 夹具；8 个仍用旧 `KnowledgeService.capture` 做夹具的测试改走测试夹具 `tests/synthetic-seed.ts`（直接写合成 CANDIDATE，不改生产 API）。
- platform-workbench 删除 5 个旧面板/接口测试（`knowledge-review-denied.test.ts`、`knowledge-review-state.test.ts`、`knowledge-inventory.test.ts`、`knowledge-lens-read.test.ts`、`clinical-review-state.test.ts`），`stale-response-guard.test.ts` 移除旧回执导出用例。
- dm-participants/dm-viz `tests/knowledge.test.ts` 移除调用已删 `KnowledgeService.capture` 的旧用例；dm-dvp 测试同步 helper 改名。

### 7.3 旧表清理（开发知识库 `ecpknw_40cc06d9f4eddca689af9b3a`）
- 清理前 public 表 79 张 → 清理后 72 张。备份：`.runtime/kb-cleanup-backup-20261228/v21-drop-old-tables-20261228.json`（含 7 表列定义与行数）。
- DROP 7 张无代码/审计引用且全为 0 行的旧表：`learning_case_decisions`、`learning_cases`、`learning_proposals`、`knowledge_projections`、`knowledge_revision_holds`、`knowledge_triage_decisions`、`learning_budget`（`DROP TABLE ... CASCADE`），重启后复核仍不存在。
- 保留表均有现存代码引用或为明确资产（理由）：模板登记 `knowledge_assets`(1)/`knowledge_asset_versions`(1) 属部署资产；审计 `knowledge_audit_anchors`(12)/`knowledge_audit_meta`(1668)；`knowledge_receipts`(126)/`knowledge_receipt_permissions`(126) 与 `knowledge_validation_*`、`knowledge_snapshots`(92)、`knowledge_retrieval_calls`(46) 等仍被现存可执行验证/绑定/反馈/检索账代码引用；统一库表全部保留（entries 161、validations 41、releases 2/release v2、decisions 414、gaps 33、topics 15、usage 413、rejections 10、release_pointers 1）。

### 7.4 构建/部署/重启与真实验证
- 构建：platform-knowledge / platform-control / platform-workbench / 五插件全部 `node build.mjs` 成功 exit 0；`tsc --noEmit` 8 个目标包全部 0 错误；`node scripts/check-development-standard.mjs` → `DEVELOPMENT STANDARD CHECK PASSED`（存量 ratchet 提示）。
- 定向测试（隔离 PG）：platform-knowledge `tests/unified-learning-capture.test.mjs tests/unified-knowledge.test.mjs` **21/21**；control `d03-legacy-removed.test.ts progress-recovery-handoff.test.ts knowledge-command-route.test.ts` **12/12**；control `learning-outbox.test.ts release-withdrawal-consistency.test.ts bootstrap-knowledge-default.test.ts` **15/16**（唯一失败 `bootstrap-knowledge-default.test.ts:104` 断言无发布指针时 `run.knowledge` 必存在，属 D04「无发布指针不再回退活库快照」契约后的既有陈旧断言，与本棒改动无关，未修改）。
- 部署重生成：`node scripts/workbench-deployment.cjs --out .runtime/deploy-regen-20261228c` → `node .runtime/merge-v21-deploy-20261227b.mjs deploy-regen-20261228c`（deployment 备份 `.runtime/platform-live/deployment.json.bak-before-v21-r13`）；新代 `releases/2026-12-28T01-00-55-321Z-fc713b89`（0.3.50/0.2.20/0.1.17/0.1.17/0.1.9，bundleDigest `7ecabd5a4eb7`，envelope effective `29f941d60087`）；`POST /api/apps/*/default-release` 切换默认指针成功：ec.dvp 0.3.49→0.3.50(rev8)、ec.listing→0.2.20(rev6)、ec.participants→0.1.17(rev5)、ec.viz→0.1.17(rev5)、ec.build→0.1.9(rev4)。
- 重启：`start-all-services.ps1 -Stop` 后首次 Start 遇 control writer lease 冲突（旧租约至 01:02:25Z），租约过期后再 Start 成功：`-Status` control:3096 up / web:3095 up；HTTP 探测 3096 `/health`=200、3098 `/health`=200、3095=401（登录门）。
- 接口/数据复核：`.runtime/v21-probe-unified-http.mjs` → captures/by-run 200 len 13；practice-brief 200 entries 20 releaseVersion 2 hasRefs true；maintenance 200 revalidation 0 priorityGaps 33 conflicts 0；conflicts 200 0；DB 161 entries / release max 2 / validations 41；旧路由 3098 全部 404、3096 `/api/knowledge/review/*` 与 `/api/knowledge/lens/read` 404。
- 真实浏览器（msedge headless，`.runtime/v21-ui-verify-r13.mjs`，只输出计数/布尔）：
  - 设置页：`#/settings` 203 行、`知识冲突` true、`知识审核` false、旧通道请求 `[]`、/api/knowledge 错误响应 `[]`；唯一 console error 为既有 `GET /platform-workbench/api/regions/current` 404（RegionResidencyCard 既有容错端点，与本棒改动无关）。截图 `.runtime/v21-ui-settings-r13.png`。
  - 工作 `f391b9b2-f194-4ff4-b620-ae73850f579b`：主区 242 行、41 行长文本；markers `clinical.qc/QC/复核/工具调用/运行/会话/DVP` 全部 true（点击进入对话前后一致）；截图 `.runtime/v21-ui-work-r13.png`。

### 7.5 未完成/未验证/外部项（如实）
- 独立验收/盲测/QA/临床签收（M1–M6）、配对评估、向量/重排评估未做；不得宣称生产就绪。
- 按用户指示未跑全量测试/`verify-all`；未 commit/push；未改生产 profile。
- 上述一项目标测试失败为 D04 后既有陈旧断言（未处理）；既有端点 `/api/regions/current` 404 仍会在设置页产生浏览器 console 资源错误（组件按“未知”降级）。
- 仓库根 `scripts/` 下仍有旧学习轮次/验收辅助脚本引用已删 `/api/learning/*` 等旧通道（非产品运行入口，本次限定范围外未清理）；旧模板库（`ecknw_tmpl_*` 历史模板）按设计不 drop。


## 8. 2026-12-28 第 4 棒追加：用户新口径「全部 sheet 逐项 ≥80%」落定（a/b 已完成，c 待续）

### 8.1 逐 sheet 一致率口径与 R12 真实数值（a）
- 口径：以 `dm-dvp` 对照引擎 `compareRound` 的逐 sheet `matchRate`（匹配行/并集行）为准，`target=0.80`；标准页取 `metrics.pages[]`（含 `matchRate/structuralCoverageRate/percentVerdict`），**全部非标准 sheet（含 DVP Approval Form/Cover/Version History/Sheet2 等治理页及其它页）按引擎 `others` 同口径（对齐行匹配/并集）逐 sheet 统计**。修改 `plugins/dm-dvp/src/compare/index.ts` `collectOtherStats`：不再跳过治理页/null 别名页与专属 other 页。
- R12 实测（命令：`compareRound` 对 baseline/generated 以 target 0.8 重算，结果保存 `.runtime/v21-r12-persheet-metrics.json`；仅统计量，无正文）：
  - overallRatio（参考分）= **0.8074349822911007**（引擎 `verdict=FAIL`）
  - 标准页：FieldEditChecks **0.9010**（PASS；struct 0.9682；701/778）、EditChecks **0.0000**（FAIL；0/829；struct 0.8325）、ManualReview **0.0500**（FAIL；4/80；struct 0.5789）、Dynamic **0.0000**（FAIL；0/939；struct 0.2510）
  - 其它 sheet（others 口径）：DVP Approval Form **1.0000**（17/17，PASS）、Cover **1.0000**（8/8，PASS）、Version History **0.0000**（0/10，FAIL；base 9 行/gen 1 行）、Sheet2 **1.0000**（2/2，PASS）
  - **结论：远未达到「全部 sheet ≥80%」**；未达标 sheet = EditChecks、ManualReview、Dynamic、Version History。不得再以综合 overallRatio 宣称达标。

### 8.2 系统验收门改为逐 sheet 全达标（b）
- `scripts/lib/autonomous-loop/dvp-scorer.mjs`：从 compareRound 组装 `metrics.sheets[]`（standard + other 全部 sheet：sheet/matchRate/structuralCoverageRate/percentVerdict/matched/differing/union 等）、`metrics.perSheetTargetRatio`（来自 `context.perSheetTargetRatio`，缺省 0.8）、`metrics.sheetsBelowTarget`、`metrics.allSheetsPass`；`compareRound` 以该 target 调用（percentVerdict 按 0.8）；保留 overallRatio 作为参考。
- `packages/platform-control/src/learning/autonomous-learning-loop.ts`：`AutonomousLearningLoopConfig.targetPerSheetRatio?`（校验 0<x≤1）；ACTIVATING 阶段 `TARGET_REACHED` 条件改为 `overallRatio >= targetOverallRatio && perSheetPass`（`perSheetPass = 每个 sheet.matchRate 为数值且 ≥ targetPerSheetRatio`；当配置了 `targetPerSheetRatio` 或评分器返回 `sheets` 时强制要求，缺失/sheet 为空一律不算达标）；审计 details 追加 `targetPerSheetRatio/perSheetPass/sheetsBelowTarget`。`config.ts` 允许键加入 `targetPerSheetRatio`。
- 运行配置：`.runtime/platform-live/deployment.json`（备份 `.bak-before-persheet`）为 `dvp-2021-cp101` 与 `dvp-2021-cp101-r12` 增加 `targetPerSheetRatio: 0.8` 与 `context.perSheetTargetRatio: "0.8"`。
- 构建：`plugins/dm-dvp` 与 `packages/platform-control` `tsc --noEmit` 0 错误、`node build.mjs` 成功；服务重启（加载新验收门）结果见交接 checkpoint。

### 8.3 真实训练逐 sheet 达标迭代（c）——未开始（待续）
- 现状 R12 四页低一致率原因未定位/未修复；需在新会话内基于真实系统（真实 Web/闭环/Harness，禁硬编码限制 Harness 能力）做归因（attribution t1/t2/t3/templateDrift/pluginDefect/unclassified、`round-R12-rules.ndjson`/`round-R12-full-diff.xlsx`）与多轮真实训练+真实跑分，直至 `allSheetsPass=true`。
- R12 归因初查（仅统计量）：`round-R12-diff.json` attribution = t1 0 / t2 0 / t3 0 / templateDrift 0 / pluginDefect 0 / unclassified 1921（模板尚未人工归因）；observedDifferences：EditChecks VISIT_MISMATCH 293、CONDITION_OR_MULTIPLICITY 369、TYPE_MISMATCH 98；Dynamic AMBIGUOUS_TARGET 107、VISIT_MISMATCH 90、TYPE_MISMATCH 86、CONDITION_OR_MULTIPLICITY 44、COVERAGE_MISSING 231、COVERAGE_EXTRA 375；FieldEditChecks AMBIGUOUS_TARGET 10、COVERAGE_MISSING 25、COVERAGE_EXTRA 32；ManualReview COVERAGE_MISSING 57、VISIT_MISMATCH 9。下一棒据此定位生成/配对/渲染口径问题。
