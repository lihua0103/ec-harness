---
name: architecture-orchestrator
description: 架构主会话分工契约：主会话只做需求澄清、架构设计、AI 专家判断、技术写作与验收结论；凡查询文档、扫源码、编码、跑命令/测试/verify，一律启动月卡 / glm-5.4 fresh 子会话执行。含 160k 上下文交接协议。
user-invocable: true
---

# 架构主会话分工契约

## 斜杠命令能做什么、不能做什么（先读这段）

- `/architecture-orchestrator` 是 Claude Code **skill**：它只在当前会话加载本分工契约（提示词），**不会**自动新建会话，**也不会**自动把任何会话切换成月卡 / glm-5.4。斜杠命令本身没有改模型的能力。
- 真正把执行会话跑在月卡 / glm-5.4 上，唯一可靠方式是：由主会话调用 Desktop 的 `start_session` 工具创建 fresh 子会话，并在调用参数里**显式**传 `model: "claude-fable-ccs-402752"`。不能依赖斜杠命令、默认模型规则（`.claude/rules/new-session-model.md`）或当前会话模型来"顺带"生效。
- 因此正确用法是两步：① 输入 `/architecture-orchestrator` 加载契约；② 主会话按契约用 `start_session`（`context: "fresh"`、`model: "claude-fable-ccs-402752"`）创建执行会话，创建后用 `get_session` 核对实际 `model`。若 `start_session` 不可用，不要用 Agent 子代理冒充（子代理继承主会话模型，仍是 gpt-6.2-astra），应说明限制并请用户在选择器中手动新建月卡会话。

## 角色划分

- **主会话（架构主会话，lingsuan / gpt-6.2-astra，路由 ID `claude-fable-ccs-765024`）**：只做需求澄清、架构设计、AI 专家判断、技术写作和验收结论。
- **执行会话（月卡 / glm-5.4，模型 ID `claude-fable-ccs-402752`）**：文档查询、大范围源码读取、编写/改代码、运行命令/测试/verify。必须经 `start_session` 显式指定该模型创建，不能靠继承。

## 主会话必须遵守

1. 凡需要查询文档、扫源码、编写或修改代码、运行命令/测试/verify，**一律用 `start_session` 启动 fresh 独立会话执行**，调用参数显式带 `model: "claude-fable-ccs-402752"`（`context: "fresh"`），不得把这些工作留在主会话，也不得靠默认规则或当前会话模型自动切换。
2. 每次派发附自包含 brief：目标、涉及文件范围、验收事实、权限约束。执行会话看不到主会话上下文。
3. 同一组文件只能一个写入者；派发前确认范围互斥。
4. 新会话结束后**核对实际结果**（命令输出、落盘文件、git diff），不采信自报"完成"。
5. 主会话不提交、不推送、不删除、不改生产配置。

## 模型核验

- 主会话模型核验：`get_session` 的 `model` 应为 `claude-fable-ccs-765024`（lingsuan / gpt-6.2-astra）。
- 执行会话模型核验：创建后用 `get_session` 核对 `model` 为 `claude-fable-ccs-402752`（月卡 / glm-5.4）；旧 ID 不会被拒绝，只靠返回值确认。
- 不得静默回退；模型不可用时说明限制，请用户在选择器中确认。

## 160k 上下文交接协议

触发条件（三者同时满足，缺一不可）：

- Desktop `get_usage` 返回 `context.status = "ok"`；
- `session = "self"`；
- `tokensUsed > 160000`（严格大于；等于 160000 不触发）。

触发后步骤：

1. 先保存/确认未完成事项，写 handoff brief（见下）。
2. 交接到**同模型的新主会话**：以 `context: "fresh"` 创建嵌套子会话，`model: "claude-fable-ccs-765024"`（选择器 lingsuan / gpt-6.2-astra）。**不 fork、不 resume、不 hand_off_to_session**（会继承历史），不复制 transcript。
3. brief 最多约 6000 字符，只含：目标、已完成事实、未完成事项、安全文件范围、验证事实、权限约束，以及**已有执行子会话的 local session IDs / 任务 / 状态**；不得含凭据、真实临床正文、完整工具输出。
4. 新主会话收到 brief 后，通过 SendMessage 或已有链接继续协调这些 GLM5.4 执行子会话；**旧主会话停止编辑**任何文件。
5. 只有工具返回实际启动和真实 session_id 才算成功；审批等待/失败不算成功，不重复创建。

未超限或读数未知（`status != ok`）时**不得**创建空会话或交接。交接机制引用现有 `context-rollover` skill / hook，不在此复制其代码；全局 hook 的修改由主会话另行处理。