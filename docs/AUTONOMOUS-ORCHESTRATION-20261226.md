# 自主编排与平台级学习闭环改造（2026-12-26）

## 1. 目标与现状
- 场景从「固定供稿角色 + 固定合著步骤」改为**底线政策 + 安全边界**；选角与分工由系统 Harness 编排者（`platform.orchestrator`）读取全量 `ROLE_CARDS_V2` 岗位目录自主规划，控制面校验、冻结、审计。
- 岗位经验（角色卡 2.0 + 临床标准 + 知识镜头/检查清单）自动注入 Worker 提示；角色卡验证回执由确定性验证套件签发并与卡内容摘要绑定。
- 平台级自主编排学习闭环：生成 → 对照评分 → 学习轮 → 独立 QC 认可后激活 → 下一轮，由控制面调度器自动推进，不依赖 `dvp-*-round` CLI 作为生产触发。
- 单项目/业务口径经验不再写死在脚本或提示词中：由角色卡、标准、插件工具合同与知识库（学习轮沉淀、验证激活后的 ACTIVE 经验）提供。

## 2. 主要改动

### 2.1 场景政策化与自主规划（packages/platform-control）
- `src/scenarios/scenarios.v1.ts`：业务场景仅保留 apps/inputArtifacts/deliverables/riskLevel/defaultAutonomy/budget/independenceConstraints/knowledgePolicy（`retrievalGate`/`captureGate` 标志，去掉 `allowedTopics: []`）/planningMode='autonomous'；删除固定 `requiredRoles`/`allowedRoles`/`coauthorStructure`。
- `src/scenarios/templates.v1.ts`：原固定合著结构移入显式模板库，仅用于 `planningMode: 'template'` 路径与历史测试夹具，不再作为业务场景唯一路径。
- `src/scenarios/formations.ts`：队形标识由封闭枚举改为数据驱动目录（内置目录 + 形状校验）；`formationKindOfPlan` 从计划依赖图推导队形种类；显式模板场景保留声明队形种类。
- `src/scenarios/autonomous-planner.ts`：Harness 提案 → 规范编排计划；政策校验（岗位目录成员、不得使用平台治理岗位、独立复核岗位存在且不得同时编写/复用、预算与步骤上限）；校验失败把问题反馈给编排者重规划（有界重试），仍失败 fail-closed；供材场景随计划冻结供材/执行分列。
- `src/scenarios/planner-config.ts`：从部署配置 `config.autonomousPlanning` 装配模型提案方（支持 `anthropic-messages` / `openai-completions`；密钥只按环境变量名读取）。
- `formation-service.ts` / `service.ts` / `http.ts`：新增异步入口 `startAutonomous` / `startWorkFormationResolved`；`POST /works/:id/formation` 走该入口；策略型场景无规划器时以 `AUTONOMOUS_PLANNER_UNAVAILABLE` 失败关闭（不回落静态角色清单）。
- 步骤目标文本补充通用「步骤类别」事实（lead/contribution/integration/review），不写业务内容。

### 2.2 资深临床角色经验（packages/platform-knowledge）
- `src/clinical-standards.ts`：`company.dvp-template-schema` 的 OID 命名规则按 `docs/DVP-TEMPLATE-SCHEMA.md` 依据标为 verified；角色标准映射补齐。
- `src/role-cards/card-v2.ts`：角色卡合同增加可选 `traits`（authoring / independent-review / arbitration / platform）。
- `src/role-cards/role-card-derivation.ts`：从标准与职责确定性派生 `definitionOfDone`、`checklists`（含 verified/draft 标记）、`decisionRights`、`dataVisibility`、`traits`、`experienceLevels`、知识镜头主题；不写单项目经验。
- `src/role-cards/role-experience.ts`：岗位经验目录（规划器输入）、单岗位经验包与提示段（使命/职责/交付/完成判据/检查清单/经验档位/知识镜头主题/【遵循标准】）。
- `src/role-cards/role-card-validation.ts` + `receipts.v1.ts` + `scripts/role-card-validation-suite.mjs`：确定性检查签发内容摘要绑定回执；`role-card-authority` 生产判定接受回执（无回执 pending 仍拒、内容篡改摘要不符即拒）。
- `worker.ts`：按本 Run 生效岗位（选角结果 + 显式请求 + 队形步骤岗位）自动注入【资深岗位经验】段；发布快照指引链路保持不变。
- 知识检索门禁白名单改为场景政策 `knowledgePolicy.retrievalGate/captureGate` 驱动（`knowledge-retrieval-gate.ts` / `knowledge-capture-gate.ts`）。

### 2.3 平台级自动编排学习闭环（packages/platform-control）
- `src/learning/autonomous-learning-loop.ts`：状态机 `PLANNED → GENERATING → SCORING → LEARNING → ACTIVATING → 下一轮/COMPLETED/STOPPED/FAILED`；状态与事件持久化在控制库 `task_state_events` / `task_state_latest`（owner=`autonomous-learning-loop`，revision 单调、事件幂等）；每次迁移写控制面审计；停止条件：达到目标 `overallRatio`、最大轮次、失败码、墙钟超时、人工停止。
- `src/learning/autonomous-loop-activator.ts`：只激活独立 QC 在评审 Run 中以 `[ENDORSE] knowledgeId@revision` 认可的候选，经既有 `/acceptance/operator` 标准验证事务激活；未获认可保留 WITHHELD；候选文件缺失等硬失败 fail-closed。
- `scripts/lib/autonomous-loop/dvp-scorer.mjs`：部署配置的评分模块，调用 dm-dvp 对照引擎 `compareRound` 产出 `overallRatio` 与六项指标。
- `src/config.ts`：新增 `autonomousPlanning` 与 `autonomousLearningLoops` 配置校验；`bootstrap.ts` / `scheduler.ts`：调度拍自动推进闭环；`service.ts` / `http.ts`：`GET /api/learning-loops`、`POST /api/learning-loops/:id/stop`。
- 部署配置 `.runtime/platform-live/deployment.json`（备份 `.bak-before-autonomy-20261226`）写入规划器（zai-coding-cn / glm-5.3-flash）与闭环 `dvp-2021-cp101`（`targetOverallRatio=0.8`，`maxRounds=2`，R5/R6 轮次标签；goal 模板通用化：仅输入/输出路径、步骤类别职责、工具合同与去项目化要求，不含项目专属规则或阈值）。

### 2.4 发布与规范化摘要修复
- 角色快照摘要改为**键序规范化 JSON**（platform-knowledge `clinicalRoles.ts`、control `release-manifest.ts`、runtime `plan.ts`），修复经控制库存储后键序变化导致复算失败的问题。
- 通过 `scripts/workbench-deployment.cjs` 重新生成发布制品（5 个业务应用 release、`release-envelope.json`、`model-route.patch.yml`）并合并进 `.runtime/platform-live/releases/<gen>/`，部署声明 `worker.releaseEnvelope` 与运行时摘要。

## 3. 验证
- 单元/集成测试（见日志）：
  - `packages/platform-knowledge`：role-experience / role-cards-v2 / role-cards-phase2 / clinical-standards 24/24 通过。
  - `packages/platform-control`：autonomous-planner 5/5；autonomous-learning-loop 3/3；control-plane-hardening 24/24；scenarios/scenario-catalog/formations 系列与 knowledge gates 已更新通过；全量结果见 `.runtime/train-20261225/logs/platform-control-tests-clean.log`。
- 真实模型编排探针：glm-5.3-flash 在 1 次尝试内产出 6 步计划（dm-programmer 主笔 → dbd/medical/stats 并行供稿 → integrate → qc 独立复核），政策校验通过。
- 真实运行：控制面学习闭环 `dvp-2021-cp101` 第 1 轮（R5）经规划器自动出计划并启动：
  - 计划：`S1-lead-draft(clinical.dm-programmer)` → `S2-dbd…/S3-medical…/S4-stats…` → `S5-integration-write(clinical.dm-lead)` → `S6-independent-qc(clinical.qc)`
  - S1 于约 9 分钟内完成并写出 `workspace/_work/lead-draft.xlsx`、`lead-coverage-manifest.json`、`lead-open-issues.md`；后续步骤由队形泵自动派发。
  - 训练指标与后续轮次结果见 `.runtime/train-20261225/` 下日志与闭环状态（`task_state_latest` owner=`autonomous-learning-loop`）。

## 4. 未完成/待办（如实）
- 插件侧仍存在与具体项目无关但尚未数据化的硬编码：`plugins/dm-dvp` 的 `SKILL_CONTENT` 长文本与覆盖阈值常量（0.95/1.5）、`plugins/dm-viz` 封闭维度表、`plugins/dm-listing` 四类闭集、`platform-knowledge` 的 KT 六族枚举；改动需同步重建插件 lib 与发布摘要，本轮未改以免影响在途训练与发布核验。
- 旧 CLI 驱动 `scripts/dvp-generation-round.mjs` / `dvp-learning-round.mjs` 仍保留作为评估/回放工具（其 goal 文本仍含历史细项），生产触发已由平台闭环取代。
- 控制面全量测试与 `scripts/verify-all.cjs` 结果以实际日志为准；未执行/未通过的检查不宣称通过。
