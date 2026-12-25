# AI 团队系统简报（2026-12-22）

> 用途：所有 AI 团队角色（product-lead / architect / developer / dev-director / qa / dmdbd / medstat / knowledge-engineer）开工必读。本文只陈述现状与坐标，每条事实带 `文件:行号` 或标注「2026-12-22 实测（主控简报）」。不含凭据、连接串与真实业务数据。
> 架构权威：现行架构单一入口为 `docs/clinical-doc/01-系统架构设计.md`；`DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md`、`DSH-AGENT-PLATFORM-REQUIREMENTS-20261208.md`、`WORKBENCH-CHAT-FIRST-REFACTOR-DESIGN.md` 均标注被取代、只作溯源（各自文件头 :3-5）。冲突时以现行入口为准。

## 1. 平台定位与核心约束

- 平台形态：模块化单体控制面 + 每 Run 受管执行域 + 区域唯一写者知识服务 + 不可变工件库；核心决策 CD-01～CD-12 见 `docs/clinical-doc/01-系统架构设计.md:134-145`（自主有界 A0-A3、角色即编排单元、知识单一服务、EDC 适用收窄、PG 存储底座、签核二分等）。
- 存储权威：生产权威存储为 PostgreSQL 控制库与知识库；ADR-0007 已裁定退役中心 SQLite，历史 M2-M4 与文件库仅留档（`docs/clinical-doc/01-系统架构设计.md:91`）。SQLite 仅遗留识别。部署单元与唯一写者表见 `01-系统架构设计.md:225-245`。
- 角色三层：岗位（是谁的专业）/ 权限主体（由谁授权）/ 数字角色（编排单元，权限上限=发起人授权∩角色工具面）必须分开（`DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md:286-298`）。
- 知识闭环红线：候选 ≠ 已批准；激活仅两条路——受信自动验收套件（`packages/platform-knowledge/src/auto-validation.ts:1-6`：V-01 签发→套件执行→V-02 一次性回执 CAS→ACTIVE）或操作者证据验收；模型面恒不能自激活；绑定失败失败关闭、不回落文件库。
- 项目固定约束（每单必带）：不改 `upstream/`；改 `.ts/.tsx/.js/.mjs/.cjs` 后仓库根跑 `node scripts/check-development-standard.mjs` 且退出码 0；`scripts/verify-all.cjs` 与浏览器/UI 真测等重门禁全机串行（`AGENTS.md` 四条）；每次开发完成强制 clinical-dev-director code review，测试通过不替代审查。

## 2. 仓库/包/插件/应用目录职责地图

| 目录 | 职责（一句话） | 关键入口 |
|---|---|---|
| `packages/platform-control` | 控制面：HTTP API、Run/Work 编排、队形执行、发布指针、学习沉淀编排、审计与 outbox | `src/api-cli.ts`（3096 控制面 CLI）、`src/http.ts`、`src/store.ts` |
| `packages/platform-knowledge` | 知识面：schema/存储/检索/捕获/验证/发布与指针，唯一写者知识服务 | `src/http.ts`（3098，1729 行）、`src/service.ts`、`pg/knowledge-schema.sql` |
| `packages/platform-runtime` | 运行底座：DSH 原生 harness 封装与受管执行域 | 包内 `src/` |
| `packages/platform-identity` | 身份与授权：主体/委托/服务身份 | 包内 `src/` |
| `packages/platform-viz` / `platform-workbook` | 可视化交付 / 工作簿产物 | 包内 `src/` |
| `packages/platform-workbench` | Emerald 工作台插件（React+TS）：侧栏导航、会话流、队形/训练/审计面板 | `src/client/WorkbenchPage.tsx`、`src/client/route-store.ts` |
| `packages/plugin-client-common` | 插件客户端公共层 | 包内 `src/` |
| `plugins/dm-dvp` | DVP 生成/对照/覆盖/知识种子/检索闸业务插件 | `src/index.ts`、`src/compare/`、`src/rules.ts`、`src/template-xlsx.ts` |
| `plugins/dm-listing`、`dm-participants`、`dm-viz`、`edc-build` | Listing / 参与者 / 可视化 / EDC Build 插件 | 各 `src/` |
| `apps/enterprise-workbench` | 工作台宿主 App（3095 Web，DSH 原生会话 + workbench 插件） | `src/app.mjs`、`src/api.mjs` |
| `deid-service` | 脱敏服务 | 目录内 |
| `scripts/` | 门禁与轮次驱动：verify-all、check-development-standard、dvp-generation-round / learning-round / semantic-judge、knowledge-recall-eval、isolated-pg | 各脚本头注释 |
| `knowledge-assembly.json` / `knowledge-catalogue.json` | 知识装配与目录（覆盖门禁分母） | 仓库根 |

## 3. 运行拓扑（2026-12-22 实测，主控简报；部署配置以 `.runtime/platform-live/deployment.json` 为准）

- 3096 控制面：pid 13196，api-cli + PG control store，启动脚本 `.runtime/start-control.ps1`。
- 3095 Web + 3098 知识 HTTP 同进程：pid 28952，`.runtime/start-web-current.ps1`；DSH 原生会话 + platform-workbench 插件。
- 知识服务地址 `http://127.0.0.1:3098`；令牌以环境变量引用（`knowledgeServiceToken: env:DSH_KNOWLEDGE_HTTP_TOKEN`、`knowledgeServiceRouteToken: env:DSH_KNOWLEDGE_SERVICE_TOKEN`），deployment.json 不落明文。
- worker：`maxConcurrentRuns: 3`，`timeoutMs: 7200000`，egress allowlist 3 个声明域名（qiyovo.com:3000、open.bigmodel.cn、token-plan.cn-beijing.maas.aliyuncs.com）；`osDomainPolicy: development-double`；插件 artifact 路径映射 5 插件 + ec-platform-knowledge（deployment.json `worker` 节）。
- 知识检索/捕获闸当前为 `observe`；curation runner `ec.platform.knowledge-curation` 版本 0.1.3（deployment.json `knowledgeCuration` 节）。
- 模型目录：`catalog.defaultSelectionId = model.glm-5.3-flash`（zai-coding-cn/glm-5.3-flash，用户偏好默认）；另有 glm-5.4 与 deepseek-v4.1-flash-1214 条目（deployment.json `catalog` 节）。不得拉起已弃用本地 4000 网关（2026-12-22 实测简报）。

## 4. 控制面关键结构

- Schema：`CONTROL_SCHEMA_VERSION = 11`（`packages/platform-control/src/store.ts:891`）；PG 迁移阶梯 `packages/platform-control/pg/schema-ladder.sql:1-6`（v1..v11，可重放幂等，`ALTER ADD COLUMN` 改写为 `IF NOT EXISTS`）。
- HTTP 路由：`src/http.ts:600` `handleApi` 按 `segments[1]` 分组；`/health`（:2983）、`/api/*`（:2987）。分组清单（提取自 :600 起的分支）：admin、alerts、approvals、apps、assets、audit、autonomy、catalog、coverage-matrix、decision-policies、decisions、defect-patterns、defects、delivery-facts、deployment、domains、enterprise、evaluation-runs、evaluations、execution-environment、formation-declarations、fs、global-stop、handoffs、isolation、issues、knowledge、learning、metrics、models、ops、outbox、projects、quotas、recalls、relays、residency、retention、reviews、runs、scenario-catalog、sessions、spot-checks、submissions、templates、todos、training、usage、workbench、works 等。
- 编排关键文件：`src/orchestration-plan-store.ts`、`src/formation-store.ts`、`src/formation-executor/`、`src/run-command/`、`src/writer-lease.ts`（写租约）、`src/command-outbox-store.ts`（outbox）、`src/autonomy/`（自主档位）、`src/release/`（发布；`release/default-pointer.ts:175-183` 写 `release_default_pointer`，按 appId/scope 存控制库）。
- 幂等：Run 幂等键以 launchId 承载（`src/learning/knowledge-curation-dispatch.ts:258`）；curation 重试键不与既有 Run 幂等键相撞（`src/learning/knowledge-curation-job.ts:394,432`）。
- Worker 清单：启动注入插件 artifact 与 egress allowlist（见第 3 节；deployment.json `worker.pluginArtifactPaths`）。

## 5. 知识库

- 存储：PG 唯一现役。DDL 由 `scripts/pg-schema/emit-pg-ddl.ts` 生成、勿手改（`packages/platform-knowledge/pg/knowledge-schema.sql:1-2`）；当前 v24（:769，KNOWLEDGE-UPGRADE-PLAN Phase 1：embedding 地基与上下文增强分块）；核心 30 张表清点见 `docs/KNOWLEDGE-UPGRADE-PLAN-20261221.md:34`（:7-396 区段）。
- 生命周期：`knowledge_revisions.state ∈ CANDIDATE/ACTIVE/CONFLICT/SUPERSEDED/REVOKED`（knowledge-schema.sql:7-8）；候选经验证/激活或操作者验收转 ACTIVE，修订不覆盖、事件链带 prev_hash（knowledge-schema.sql:15-19 + 审计锚点表）。
- 证据维度：`evidenceAttributes`（edcFamily/phase/studyType）入 `knowledge_revisions` 列 `edc_family/phase/study_type`（knowledge-schema.sql:11-12；`src/schema.ts:79-80`：写入时由 attributes 派生标签，调用方提供值被忽略）；capture 自动写 evidenceAttributes：edcFamily 取 Run 绑定、phase/studyType 取项目档案高置信（2026-12-22 简报，机制见 `src/learning/edc-tagging.ts`）。
- 捕获：`/learning/capture-safe`（`src/http.ts:400`；生产路径 :1662）产合规抽象候选；`captureSafeAbstract` 不回显敏感原文。
- 自动验证：受信套件工厂 `src/auto-validation.ts:1-14`——expected/execute 绝不来自候选正文或模型输入；hygiene 检查 fail-closed；不合规候选保持 CANDIDATE 留验证失败记录。
- 检索：新混合检索通道（hybrid flag）须过召回评测门禁才允许启用，基线缺失/不达标拒绝启用并记 DEGRADED（fail-closed，`src/embedding/gate.ts:1-7`）；门禁阈值 recall@k≥0.8、MRR≥0.6、nDCG@5≥0.8、safety=1、groundedness=1、冲突暴露率≤0.5（gate.ts:20-32，与 `scripts/lib/knowledge-recall-eval/core.mjs` 同初值）。检索调用留账（`src/retrieval/retrieval-call-ledger.ts`）。
- 学习角色维度：learning_cases 带 role_id:246 / role_version:248、learning_proposals role_id:291（`docs/KNOWLEDGE-UPGRADE-PLAN-20261221.md:75`）；沉淀不靠词面代替角色判断。
- knowledge.curate 编排：控制面场景 `knowledge.curate`（`packages/platform-control/src/scenarios/knowledge-curation.ts`），Work 级通道每案一个 Work（dispatch.ts:4）；已知缺陷与修复见第 10 节。

## 6. DVP 训练/评测链

- 生成轮：`scripts/dvp-generation-round.mjs:1-5`——按项目建工作并发起 `dvp.produce` 合著队形，终态后用统一对照引擎把生成件与人工 DVP 比对，另存对照差异 Excel。
- 语义判定：`scripts/dvp-semantic-judge.mjs:1-6`——读取对照产物未匹配候选规则对，模型输出严格结构化 L0-L3 判定（L0 精确由代码给出，模型只出 L1/L2/L3），汇总语义一致率（ARCH-08）。
- 学习轮：`scripts/dvp-learning-round.mjs:1-5`——对照→逐条归因→分临床角色提炼沉淀→整合→QC 独立评审→只对 QC 认可的候选激活。
- 插件侧：`plugins/dm-dvp/src/`（compare/、coverage.ts、rules.ts、template-xlsx.ts、knowledge-seeds.ts、retrieval-gate.ts、knowledge-validators.ts 等）；知识种子与目录在仓库根 `knowledge-assembly.json`、`knowledge-catalogue.json`，发布覆盖门禁 `scripts/verify-knowledge-coverage.mjs`（分母来自 assembly，`--release` 阻断 pending）。
- 当前 R14（2026-12-22 实测简报）：workId `d6422918-b6de-4aca-b004-96ee03bff63d`，run `fs-fcd4a`，ec.dvp 0.3.42，目标 2021-CP101 逐 sheet 语义≥80%。近期已修：R14 前模板自动映射/禁 useRegistry=false 骨架/字段覆盖 0.95 护栏/{files} 多窗口合并/worker 相对路径清单。

## 7. 工作台页面与功能清单

- 宿主：`apps/enterprise-workbench`（3095 Web；`src/app.mjs`）；插件 UI：`packages/platform-workbench/src/client/`。
- 键控页 12 个：`works | sessions | projects | apps | pending | coverage | training | decisions | audit | facts | spot-checks | settings`（`src/client/view-state.ts:28`）；侧栏导航顺序 works 优先、平台设置固定栏底（`src/client/sidebar-nav.tsx:29-41`）。
- 路由：单侧栏架构，一份插件自有路由状态连接 sidebar 与主区 slot；工作台不存消息/会话副本，业务数据以控制面 API 为唯一来源（`src/client/route-store.ts:1-5`）。
- 关键组件：`run-conversation-view.tsx`（会话流）、`work-desk-frame.tsx`、`formation-panel.tsx`（队形）、`plan-reassign-panel.tsx`（Plan 改派）、`training-rounds-panel.tsx` / `training-panel.tsx`（训练）、`knowledge-review.tsx`（知识评审）、`model-route-editor.tsx`（模型路由）、`global-stop-panel.tsx`、`audit-page.tsx`、`coverage-matrix-page.tsx`、`spot-check-page.tsx`、`decision-inbox-panel.tsx`、`project-profile-panel.tsx`。
- 当前 UX 整改（chat-first 重做，在途，2026-12-22 简报）：运行总览折叠为任务摘要、对话流气泡、输入框贴底、右栏默认收起、内部术语隐藏；设计溯源 `docs/WORKBENCH-CHAT-FIRST-REFACTOR-DESIGN.md`（G2 已标注被取代，仅作专项输入）。

## 8. 部署与运维

- 部署登记：`.runtime/platform-live/deployment.json` + 按 app 的 `release-*.json`（dm-dvp / dm-listing / dm-participants / dm-viz / edc-build / ec-knowledge-curation / envelope / policy）；release-dm-dvp.json 版本 0.3.42（:380、:435）、defaultScenario `dvp.produce`（:409）。默认发布指针按 appId 存控制库 `release_default_pointer`（`packages/platform-control/src/release/default-pointer-schema.ts:14`）。
- 进程/端口：3096 控制、3095 Web、3098 知识 HTTP（见第 3 节）；重启脚本 `.runtime/start-control.ps1` / `.runtime/start-web-current.ps1`。重启涉及写租约：注意先停派发、按 writer-lease 语义避免双写者（`src/writer-lease.ts`）。
- 备份与日志：`.runtime/platform-live/` 下有 backup-* 目录（含 backup-20261222）与 control.log / control.err.log；PG 备份入口 `src/backup-pg.ts`、覆盖检查 `src/backup-coverage.ts`。恢复前停派发、核实双库后恢复消费（`docs/clinical-doc/01-系统架构设计.md:225-235`）。
- 禁项：不得启动已弃用本地 4000 网关；不得改 `upstream/`；不自动提交/部署/外发。
- deployment.json 中 `config.storePath`（workbench.sqlite）与 `knowledgeStorePath`（knowledge.sqlite）为兼容路径/命名空间映射，权威事实在 PG，不得按文件后缀清除（`docs/clinical-doc/01-系统架构设计.md:245`）。

## 9. 测试与门禁

- `node scripts/verify-all.cjs`：聚合门禁（:1-2），内置隔离 PG（:4 引 `./lib/isolated-pg.cjs`）；重门禁，全机串行，同一时间只跑一份。
- `node scripts/check-development-standard.mjs`：包边界/插件互引/知识 manifest/upstream 卫生（:1-6），改源码后必须退出码 0。
- 知识专项：`scripts/verify-knowledge-coverage.mjs`（发布覆盖）、`scripts/role-card-registration-check.mjs`（角色卡注册）、`npm --prefix packages/platform-knowledge run verify`；召回评测 `scripts/knowledge-recall-eval.mjs:1-5`（隔离 PG 独立临时库，PG 唯一存储，不回落 SQLite、不指向生产库；Recall@k / MRR / nDCG@5、groundedness、安全用例）。
- 双引擎存储合同：`node scripts/storage-contract/run.mjs`（需隔离/本地 PG，重门禁）。
- 基线参考：各包 `tsc --noEmit` 全部退出码 0（`docs/CODE-REVIEW-20261221.md:4-5`）。常见坑：verify 前需先 build 平台知识包 lib；重门禁与浏览器真测不并发。

## 10. 当前进行中事项 / 已知缺陷 / 下一步（2026-12-22）

- 在跑：R14 DVP 生成（第 6 节）。R14 后计划：重跑带维度学习轮、v4 语义判定、最后全量 verify-all 一次（2026-12-22 简报）。
- 在途：工作台 chat-first 重做（第 7 节）。
- knowledge.curate 缺陷（已定位/修复中）：重复 Work 与重启撞 Run 幂等键；根因是幂等行 `expires_at=NULL` 过期判定永不命中——Work 幂等记录 24h TTL、存量 NULL 过期行永不命中（`knowledge-curation-dispatch.ts:195`），重启重来会撞既有失败 Run 幂等键 RUN_IDEMPOTENCY_CONFLICT（`knowledge-curation-job.ts:432`）；curation runner 已升 0.1.3 + 新 artifactDigest（deployment.json；简报）。kcurate 存量重复 Works 待清理（简报）。
- 全库缺陷账：`docs/CODE-REVIEW-20261221.md:18-21` P0×6 / P1×42 / P2×89 / P3×18；Top 15 修复顺序以控制面越权（authorize 缺 resource）、知识 PG 查询缺租户过滤、发布指针绕闸等为优先（同文件建议节）。
- 知识库升级：`docs/KNOWLEDGE-UPGRADE-PLAN-20261221.md` v0.3 裁定稿待实施，D1-D5 已裁定（:253-255）；历史缺陷闭环三段缺口 K-01～K-06 见 `docs/KNOWLEDGE-ARCHITECTURE-DEFECTS-20261204.md`。
- 开工必读：本文 + 产品验收文档 `docs/WORKBENCH-PRODUCT-AUDIT-20261222.md`（产品负责人撰写中，截至本文落盘尚未出现，出现后以该文件为准）。

## 11. 变更维护约定

- 架构/页面/拓扑/schema 变化时，由 clinical-architect（架构节）或 clinical-product-lead（页面/验收节）更新本文对应节并改首行日期；每次更新须补 `文件:行号` 证据或标注实测日期；不覆盖他人角色段落，冲突交主控路由。
- 本文是入口索引不是规范：实现细节以源码与现行架构入口 `docs/clinical-doc/01-系统架构设计.md` 为准；引用「实测简报」条目在复核后应替换为可回查证据。
