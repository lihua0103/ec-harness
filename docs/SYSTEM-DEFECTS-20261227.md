# 当前系统缺陷问题清单（2026-12-27）

> 范围：除 `upstream/deepseek-harness-git` 源码、node_modules、构建产物、`.runtime` 真实数据外的全系统业务代码与配置。依据：全系统只读扫描、控制面/插件/角色测试结果、R5–R7 平台自主闭环运行记录、`docs/AUTONOMOUS-ORCHESTRATION-20261226.md` 与 `.runtime/train-20261225/DEV-PROGRESS.md`。仓库当前改动未提交、未推送。

## 一、门禁与交付缺陷（未闭环）

1. **控制面全量测试仍失败**：4351 通过 / 90 失败（46 文件），集中于 PG integer 越界（时间戳/`MAX_SAFE_INTEGER`）、角色评估表与审计检查点表缺迁移、correction / fence / revision（`integration:no-pending`）协议、知识门控配置测试、training-wiring 等存量/WIP 模块。
2. **`scripts/verify-all.cjs` 未运行**：全量规范/包/插件门禁未证明。
3. **`dm-dvp` 仍有存量类型错误**：`tsc --noEmit` 存在与本次无关的既有错误。
4. **代码未提交、未推送**：无 PR、无 CI/分支保护验证，不能视为可发布状态。
5. **80% 指标口径问题**：0.80 来自对照引擎 4 项语义等价归一后的重评（R5/R6 0.8014、R7 0.8077）；历史 `task_state` 仍记录旧值（R5/R6 0.7811、R7 0.7799），生成侧本身未提升到原口径 80%。

## 二、仍写死限制 Harness 自主的缺陷

6. `packages/platform-workbench/employee-web.patch.yml` 仍禁用 8 行：`ui-sidebar / tool-plugin-manager / schedule / tool-schedule / goal / command-goal / tool-goal / hmr`。
7. `scripts/setup-worker-profile.cjs` 仍禁用 `tool-plugin-manager / hmr`。
8. Agent Teams、plan mode、MCP 仍未接线/启用；native `goal/schedule` 只在 worker profile 恢复，employee web 未恢复。
9. `plugins/dm-dvp/src/retrieval-gate.ts`：`REQUIRED_RETRIEVAL_TOPICS` 固定 5 个主题（template/firewhen/protocol/uat/cases）。
10. `plugins/dm-dvp/SKILL_CONTENT` / 业务合同仍有固定口径与默认阈值：Query Type/Dynamic Type 枚举、ManualReview listing 级阻断、覆盖护栏 0.95/1.5、写簿前强制检索记录等。
11. `plugins/dm-viz/src/source-guard.ts:225`：支持维度固定 6 个。
12. `plugins/dm-listing/application.json:5`：`listingTypes` 固定 4 类（Manual/Medical/PK/Report）。
13. `packages/platform-knowledge/src/safety.ts:16`：KT 判定卡场景族固定 6 族、页面固定、缺证行为只有 2 种。
14. `packages/platform-control/src/scenarios/clinical-intent.ts`：模型输出仍封闭为单 label、`readOnly/canDispatch:false`，场景/应用映射固定。
15. 旧 CLI 脚本 `scripts/dvp-generation-round.mjs` / `dvp-learning-round.mjs` 及 `scripts/lib/dvp-*-round` 的固定 goal/角色/步骤/阈值/路径/归因分类仍在（仅保留作评估工具）；`input-preflight.mjs` 固定根路径、九项目名单、`trainingAuthorized` 恒 false。
16. 运行时决策默认仍保守：A1 需人工批准；`knowledge.auto-adoption`、`knowledgeReview`、`knowledgeCuration` 等开关默认关闭。
17. `worker.ts` 仍固定注入 `clinical-role-judgment/1` 输出契约与格式/数量限制（角色≤16、claims≤64 等）；步骤目标仍由平台模板拼装。
18. `edc-build` 生成前禁止读取人工 ALS/库设计（学习纯化设计）；`dm-listing` PK 方法选择仍强制 `STOP_AUTO_OUTPUT_HUMAN_CONFIRM`。
19. DSH **worker-home / web-home 双 home 未统一**；工作台“进入工作会话”仍是空会话，运行对话只在运行记录投影可见。
20. 旧后台残留：R4（`d4c1b136…`）已 EXIT:127 无交付件；历史训练/对比状态与旧 CLI 产物仍分散在 `.runtime/train-20261218`、`.runtime/train-20261225` 等多处，未清理统一。

## 三、AI 知识库“智能性”缺陷

21. 默认检索只有 **FTS5 trigram 词法检索 + 角色/主题/scope 过滤**；embedding/hybrid/rerank 代码存在但默认关闭，部署未启用，无真正语义检索/重排。
22. 角色经验（`role-experience.ts`）是从静态 `ROLE_CARDS_V2` + `CLINICAL_STANDARDS` **确定性派生**，不是学习出来的；角色卡经验仍偏薄，未按资深/专家差异化积累。
23. 缺少稳定的 **角色→经验种子/已激活知识条目** 映射保证；学习到的候选主要靠检索命中与 topic 过滤，不保证按角色自动携带。
24. 学习闭环只能捕获 Harness formation 当轮写出的候选，受 QC ENDORSE、operator/审核、`CLINICAL_REVIEW_REQUIRED`、批准目录、预算门禁限制；没有自主知识发现、主动补盲、自动泛化或跨项目推理能力。
25. 知识语料与批准目录封闭：知识种子静态、`knowledge-catalogue.json` 精确 allowlist、KT 六族封闭、corpus 仅 docs 前缀；新领域/新判定类型无法自动沉淀为卡片。
26. 知识绑定/摘录存在上限（如 8 条 / 6000 字符）与作用域 fail-closed 默认限制；知识可用性仍可能因 scope/绑定失败。

## 四、生成与评分质量缺陷

27. R7 重评分 0.8077，但分项仍偏低：`designCoverage≈0.778`、`ruleValidRate≈0.592`；旧口径 R7 0.7799，内容质量并未真正提升到 80%。
28. 对照引擎 4 项“语义等价归一”虽通过 25/25 测试，但需独立复核是否可能把真实差异归并掉（表头截断、标签↔OID、ManualReview 合并行、ambiguous 键口径）。
29. 历史扫描确认的生成质量缺陷未根治：EditChecks 的 Query Type 语义分类与 Visit 适用性、ManualReview 覆盖少量表单、Dynamic 类别/目标覆盖等（此前 R2/R7 中 `VISIT_MISMATCH`、`TYPE_MISMATCH`、`COVERAGE_MISSING` 仍高）。
30. `subject-data-guard` 是正则/启发式规则，已修两处误杀（QC/SS/OPT 前缀、rows/lines 行号范围），仍存在误杀/漏放风险；R6 已有步骤 DEGRADED，R7 attempt 1 曾因误杀失败。
31. 只验证了 2021-CP101 单项目，未做跨项目泛化验收；闭环因 `MAX_ROUNDS_REACHED` 停止，未证明能持续稳定达到阈值。

## 五、安全与运维缺陷

32. `.claude/skills/dvp-train-cycle/SKILL.md` 历史明文 token/UUID 虽已替换占位符，但凭据曾落盘，**仍需轮换**；`.runtime/platform-live/knowledge-review-server.json`、`knowledge-review-driver.json`、`start-platform.env` 等含凭据配置仍在本机文件，需权限/轮换管理。
33. 为当前项目手动扩展的 `allowedProjects`（`knowledge-review-server.json`）与部署配置中的项目特定条目仍是运维硬配置，换项目需人工维护。
34. 架构/需求文档与实际代码存在代际差（部分“未实现/靠人推”描述过时，新自主化实现尚未完整同步文档与验收证据）；全量测试/verify-all/独立评审证据不完整。
35. 明文未提交的大规模工作树（约 228 个文件、5.6 万行插入/2.7 万行删除级别）与多会话历史改动混在一起，缺清晰基线/回滚边界，后续审查与发布风险高。

## 结论

核心自主化链路（场景政策化、Harness 自主规划选角、角色经验派生注入、平台自动学习闭环）已实现并跑通 R5–R7；但**并未全部修复**：全量门禁未过、仍有硬编码限制、知识库非真正语义智能、生成质量与原口径分数未达标、安全凭据与工作树管理存在风险。
