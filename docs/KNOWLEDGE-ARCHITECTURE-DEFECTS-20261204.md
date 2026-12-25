# 知识库架构缺陷报告（2026-12-04）

范围：本次会话实证 + 源码核对。只引用合成夹具与源码事实，不含真实临床正文、真实知识库内容或密钥。

## 结论摘要

知识库不是「缺一个激活按钮」，而是**闭环缺三段**：候选产生后无人触发验证、验证套件与候选内容强绑定导致新经验天然失配、检索只读 ACTIVE 使未验证经验永不可见。三者叠加，表现为「要人工激活但页面没有流程」。

## 缺陷清单

### K-01｜候选产生后无自动验证触发（阻断级）

> 2026-12-21 状态更新：**已修复（风险分级口径）**——cordis 已注册 auto validator，候选落库自动触发套件验证；新增风险分级（`packages/platform-knowledge/src/applicability/risk.ts:19-26`）仅 LOW 入队自动验证，非 LOW 留 `AUTO_VALIDATION_WITHHELD_RISK`（`service.ts:834-837`）人工复核；同题名/显式 conflictsWith 冲突嫌疑留 `KNOWLEDGE_CONFLICT_SUSPECTED` 保持 CANDIDATE（`validation-task.ts:41/189-191`）。判定仍由套件用例决定。详见 [ADR-0015](adr/ADR-0015-HYBRID-RETRIEVAL-AND-AUTO-ACTIVATION.md)。

- 证据：`packages/platform-control/src/service.ts` 的 `captureKnowledge`（`onTerminalRun` 终态钩子内调用）只投递投影事件；`packages/platform-knowledge/src/service.ts` 的 `captureFromProjection` 止于候选；全仓无 `capture → validate` 调用链。
- 影响：候选永远停在 CANDIDATE，除非有人手工调 `scripts/knowledge-accept.mjs`。
- 期望：候选落库即自动触发已安装套件验证，判定仍由套件用例决定。

### K-02｜验证套件 coverage 绑定固定摘要，新经验必然失配（阻断级）

> 2026-12-21 状态更新：本次知识库升级未见针对 coverage 动态绑定的修复取证，**待复核**（自动激活链路走 `scripts/knowledge-accept.mjs` 派生覆盖绑定 + 风险分级入队；既有套件绑定模型是否已改以代码复核为准）。

- 证据：`plugins/dm-dvp/src/knowledge-validators.ts:65-82` 的 `candidateDigest` 取自固定种子；`packages/platform-knowledge/src/validation.ts:96` 要求 `binding.candidateDigest === record.contentDigest`。
- 影响：任何新提炼的候选正文与种子不同 → `CONTENT_BINDING_MISMATCH` → 记 `VALIDATION_SCOPE_INSUFFICIENT`，不可能自动 ACTIVE。这不是判定过严，是**绑定模型只支持「已冻结的窄声明」**。
- 期望：候选携带自己的 claims 与可执行用例；或套件支持按候选摘要动态绑定。

### K-03｜检索默认只读 ACTIVE，未验证经验不可见（阻断级）

- 证据：`packages/platform-knowledge/src/service.ts` 的检索默认 `options.states ?? ['ACTIVE']`（候选/复盘按显式 states 才可见）；缺陷报告初稿误引 `store.ts:1090`（该处是 `supersedeActive`，与检索默认过滤无关）。
- 影响：CANDIDATE 既不能被业务检索，也无法在训练轮里被引用，形成「沉淀了但用不上」。
- 期望：区分可见面——CANDIDATE 仅进入复盘/验证/审核面（草案 §6.1 的 `review` 面）与零命中诊断面（只回存在性计数，不回正文）；业务 `run-pinned` 检索仍只读 ACTIVE。不是把候选放进业务检索。

### K-04｜模型面恒拒绝激活，且无操作者入口（体验级）

- 证据：`packages/platform-knowledge/src/cordis.ts` 模型面 `validate` 返回 `KNOWLEDGE_ACTIVATION_NOT_ALLOWED`；`dm_dvp_knowledge_validate` 返回 `activation:'NOT_ATTEMPTED'`；工作台无知识审核页（需求书 `DVP-KNOWLEDGE-TRAINING-SYSTEM-REQUIREMENTS.md:255` 标【拟议】未实现）。
- 影响：唯一可用通道是命令行脚本，页面无入口，操作者不知道有候选待处理。
- 期望：工作台展示候选/验证状态/回执，并提供操作者验收动作（后端仍走标准事务，不新增绕过）。

### K-05｜候选 claims 为自由文本，不是结构化可执行断言（设计级）

> 2026-12-21 状态更新：本次知识库升级未见针对 claims 结构化的修复取证，**待复核**。

- 证据：`captureSafeAbstract` 已经写入 `claims: [a.validationStrategy]`（知识 `service.ts` 的安全抽象装配处）；`validation.ts` 也已要求 `record.claims` 非空。错因不是「没有 claims」，而是 claims 值是自由文本的验证策略描述，不是草案 §5 要求的可执行断言（claimId/executorId/合成输入/expectedDigest/guardGroups）。
- 影响：即使触发验证，也会因 `NO_DECLARED_CLAIMS`/`CONTENT_BINDING_MISMATCH` 落到 `VALIDATION_SCOPE_INSUFFICIENT`。
- 期望：候选结构里带可检验断言（输入→期望输出），由提炼阶段产出；执行器与 expected 只来自插件注册目录，不来自模型。

### K-06｜投影只覆盖 failed/unknown，成功轮不产候选（覆盖缺口）

- 证据：`service.ts:5469-5471` 仅 `FAILED`/`UNKNOWN` 触发 `run.failed`/`run.unknown`。
- 影响：成功的训练轮不产生任何候选，经验沉淀依赖人工另行 capture。
- 期望：成功轮也投递投影事件（内容由提炼智能体决定是否有可复用结论）。

## 修复优先级建议

1. **P0**：K-01 + K-05 —— 候选结构带 claims，落库后自动触发验证（判定仍归套件）。
2. **P0**：K-02 —— 套件支持按候选摘要动态绑定，或候选自带用例。
3. **P1**：K-03 —— 检索区分可参考/已验证。
4. **P1**：K-04 —— 工作台候选审核页。
5. **P2**：K-06 —— 成功轮投影。

## 与既有裁定的关系

- ADR-0005 L-C/L-D 的「模型侧工具不能产生 ACTIVE」**不冲突**：自动激活由平台在 capture 后触发套件验证，模型仍不判定。
- 需求书「激活仅两条路」需扩为三条（新增：capture 后自动触发同一套件验证）。
- ADR-0005「候选只能经 captureSafeAbstract」保持不变。

## 本报告未覆盖

- 未验证真实库中的候选存量与状态分布（数据边界约束）。
- 未评估 K-02 动态绑定对既有已 ACTIVE 条目的迁移影响。