# 新会话默认模型

为本项目/主会话新建独立 Claude Desktop Code 会话（`start_session`）时，如果用户没有为该会话明确指定模型，默认传架构主会话模型：

- `model: "claude-fable-ccs-765024"`（可设置 ID 不带 `[1m]` 后缀；`[1m]` 只是选择器显示的 1M 上下文变体，传入会被拒绝或忽略）。
- 对应模型选择器条目：**lingsuan / gpt-6.2-astra**（架构主会话 / 架构师编排接力主会话）。
- 2026-12-06 用户裁定：项目/主会话新建默认必须继续使用 gpt-6.2-astra（路由 ID `claude-fable-ccs-765024`），**不得**把本默认改成 GLM5.4；架构师编排接力 / 160k rollover 的新主会话同样使用 `claude-fable-ccs-765024`。创建后须用 `get_session` 核对实际 `model`。

## 执行子会话例外（唯一用 GLM5.4 的场景）

只有文档查询、源码读取、编码、测试 / verify / 脚本等**执行子会话**，才由主会话在 `start_session` 调用中**显式**传 `model: "claude-fable-ccs-402752"`（月卡 / glm-5.4）。这是调用时显式指定的例外，**不是**本文件的默认值，也不得靠默认规则或当前会话模型自动切换。斜杠命令（如 `/architecture-orchestrator`）本身不会切模型，必须由主会话调 `start_session` 时显式传参。

该 ID 是 CC Switch 栈路由哈希，供应商路由被编辑后会变化。若创建时被拒绝或目录中查无此 ID：向本会话 `ANTHROPIC_BASE_URL` 拼接 `/v1/models` 拉取目录（Bearer 用 CC Switch 桌面网关 token，存于 `~/.cc-switch/cc-switch.db` 的 `settings` 表 `claude_desktop_gateway_token` 键），按 `display_name` 匹配对应条目更新本文件。不得猜测 ID，不得静默改用其他模型启动；目标不可用时说明限制，请用户在选择器中确认。

边界：用户本次明确选择的模型优先；不修改当前会话、恢复中的会话或子代理的模型。传完任何模型 ID 后都要用 `get_session` 核对会话实际的 `model`（旧 ID 不会被拒绝，只靠返回值确认）。