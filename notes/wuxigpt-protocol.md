# WuXi WorkMate (wuxigpt.wuxiapptec.com) 协议分析笔记

## 1. 登录
- 企业 ADFS（`sts.wuxiapptec.com/adfs/ls/`），WS-Federation。
- 账号为本人的公司域账号；密码不记录在任何文件里，登录由本人（或 `npm run login` 弹出的浏览器）完成。
- 会话 cookie 由 ADFS 回调 `WsFederationCallback` 设置（HttpOnly，JS 不可见；Playwright 自动管理）。

## 2. 对话模型
- 用户登录后进入 `/chat`，创建对话时 `POST /api/Subject`（返回 subjectId）。
- 发消息：`POST /api/Chat/{subjectId}/StreamV2?modelId=wuxi-gpt-6.1-sol-search`
  - Content-Type: `multipart/form-data`
  - 字段：`prompt`（文本）、`deviceType=pc`、`source=self`、`imageFile`（可选 File/Blob）、`reasoningEffort`（可选）
  - 响应：`text/event-stream`，事件：
    - `event: chatId` → data: chatId
    - `event: ping` → data: alive
    - `data: {OpenAI chat.completion.chunk JSON}`（标准 OpenAI 流式 chunk，含 content、finish_reason=stop、usage、content_filters 等）
    - `data: [DONE]`
    - `event: dataItem` → data: {chatId, subjectId, userId, prompt, answer, gptModel, promptTokens, answerTokens, deviceType, source, ...}（落库记录）
    - `event: close`

## 3. 模型标识
- 下拉选项 `GPT6.1 Sol` → modelId `wuxi-gpt-6.1-sol-search`（开启联网搜索时带 `-search` 后缀）。
- **非搜索版 `wuxi-gpt-6.1-sol` 已验证可用**（model 字段返回 `gpt-6.1-sol-AGENT0001198`）。
- 其他模型：DeepSeek V4.1 Flash/Pro、GPT5.4/5.6、Gemini-3.1-Pro/3.8-Flash、Doubao-Seed-2.1、Qwen3.7 Plus、Kimi K3、GLM 5.3 等，modelId 命名规则 `wuxi-{slug}` + 可选 `-search`。

## 4. 会话/多轮对话
- **必须复用 subjectId 才能保持多轮上下文**：同一 subjectId 连续发送，模型能回忆前文（测试：记住42→回答42）；不同 subjectId 无记忆（回答"不知道"）。
- 创建 subject：`POST /api/Subject`，**Content-Type 必须 `application/x-www-form-urlencoded`**（JSON body 返回 500）。
  - 必填字段：`name`、`userId`、`temperature`（默认 0.5）、`plugins`、`systemRole`。
- subjectId 从响应的 `subjectId` 字段获取。

## 5. 图片/文件上传
- StreamV2 的 FormData 支持 `imageFile` 字段（File/Blob 对象），模型可直接识别图片内容（测试：4x4 红色 PNG → 回答"红色"）。
- 无单独的上传端点需要先调用；直接把 File 附加到 imageFile 字段即可。
- 支持的图片格式：PNG（已验证）；其他格式未测。

## 6. 工具调用 / 函数调用
- **后端不支持 OpenAI 风格的 function calling / tool_calls**：StreamV2 的 FormData 仅含 prompt/deviceType/source/imageFile/reasoningEffort，无 tools 参数；响应 chunk 中无 tool_calls 字段。
- 模型会自行回答"没有可用工具"，不会触发外部函数。
- 如需工具调用，必须在适配层自行实现（如 ReAct 循环），或改用官方 API。

## 7. 适用的开源工具
**结论：没有现成的"通用适配器"——所有工具都是"框架 + 针对某家协议的适配代码"。**

最贴合本场景的选型：
- **LiteLLM CustomLLM**（63.9k★，Python）：写一个 ~80 行适配器，实现 `streaming()` 将 prompt 打成 multipart POST 到 StreamV2，解析 SSE 中的 OpenAI chunk 直接转发，即可获得 OpenAI 兼容端点 + 负载均衡/回退/预算/日志。
- **new-api channel**（52.5k★，Go）：如需多用户/后台/计费/号池，加一个 channel 适配器。
- 协议转换参考：Z.ai2api（Z.ai Chat → OpenAI/Anthropic 双兼容）、Wecury/dsh-owui-chat2api。

## 8. 落地要点
1. 会话管理：每次新对话先 `POST /api/Subject`（form-encoded）取 subjectId，再 StreamV2；多轮对话复用同一 subjectId。
2. multipart/form-data 编码 prompt/deviceType/source/imageFile/reasoningEffort 五字段（imageFile 和 reasoningEffort 可选）。
3. SSE 解析：跳过 `chatId`/`ping`/`dataItem`/`close`/`error` 事件，只转发 `data:` 中的 OpenAI chunk；`[DONE]` → 结束。
4. 登录态：ADFS cookie（HttpOnly），适配器需维护 cookie jar 并处理过期重登。
5. 模型切换通过 query 参数 `modelId`，无需改 body。
6. 图片：直接附加 File 到 imageFile 字段，无需先上传。
7. 工具调用：不支持，需自建 ReAct 循环或用官方 API。

## 9. 未验证 / 已知限制
- 其他模型的 modelId slug 是否全部按 `wuxi-{slug}` 规则（部分已从下拉确认）。
- reasoningEffort 字段的可选值（null/low/medium/high）。
- 更大图片（>几 MB）是否有限制。
- ADFS cookie 的过期时间与刷新机制。