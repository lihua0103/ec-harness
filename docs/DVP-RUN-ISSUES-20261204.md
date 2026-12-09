# DVP 运行问题台账（2026-12-04）

记录范围：本轮生成会话已报告的现象与本会话核对的源码事实。只登记，不整改；不引用临床正文、规则行或真实知识库内容。

## 待处理问题

| 编号 | 问题 | 观察与影响 | 后续核验（未执行） |
| --- | --- | --- | --- |
| DVP-01 | 单轮输出达到 token 上限，再次截断 | 界面提示「已达到输出 token 上限回答被截断，已有输出保留在对话中。发送“继续”可让模型接着输出。」回答不完整；截断前工具调用、文件写入和沉淀是否完成，不能从该提示推断。 | 用脱敏元数据核对模型/路由、请求输出预算、输出用量、上游终止原因及网关/宿主映射。将单轮输出上限与上下文窗口分开核对。补跑前先确认已提交的副作用，避免重复写入或沉淀。 |
| DVP-02 | `pwsh` 可执行路径解析失败 | 本轮两次复现；原计划的 Python 脚本未执行。临时使用 DOCX 转 PDF，再由 `dm_dvp_read_protocol` 读取文本层；PDF 是放在 runtime 输出目录的只读派生件。 | 在同一执行宿主核对命令解析、PATH 和可执行文件是否可达。现有记录不证明 Python 本身不可用。 |
| DVP-03 | `dm_dvp_methods` 返回 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE` | 使用占位 `runId` `shc-2020-fc-r1` 再次报错；本轮未取得或应用知识。此结果不是「检索成功、零命中」，也不能单凭占位 ID 证明真实 run 的绑定链路有故障。星空 Pro 独立只读诊断已派发，本文不预判结论。 | 用平台签发的真实 run 验证合法绑定下空库正常返回空结果，并保留占位 ID 应拒绝的对照。若真实 run 也拒绝，再核对绑定创建、持久化和 worker 投递。 |
| DVP-04 | 生成阶段把已交付 DVP 当成模板 | [训练任务书](../.claude/skills/dvp-train-cycle/SKILL.md#3-工作与对话派发训练轮唯一正确路径)允许从交付件学习结构和样式；`plugins/dm-dvp/src/inputs.ts` 又按文件名中的 `DVP` 标为 `dvpTemplate` 并建议读取。已确认错误引导；未核验本轮是否实际打开了交付件。 | 生成仅使用正式注册模板取得表头、治理页和样式；已交付 DVP 只用于生成后的独立评分。正式模板不可用时明确报错或说明，不拿交付件替代。该项暂不修改。 |
| DVP-05 | 全树 glob 定位差异集脚本超时 | 本轮全树搜索未在时限内完成，改用平台文档语料检索定位。未确认超时根因，也未确认替代检索已定位脚本。 | 记录搜索范围、耗时与返回状态；有候选路径后再定点核对，避免把语料命中当成脚本已执行。 |
| DVP-06 | 真实 run 终态 `WORKER_EXIT_UNPROVEN:WORKER_CLOSE_FAILED:UNPROVEN` | 2026-12-04 真实 E2E 复现：创建 run 成功、模型与知识绑定正确冻结，但 worker 子进程关闭未被证明，barrier 判 UNKNOWN。**修复前既有**：2026-12-03 两次运行同因同结果。绑定文件与 per-run patch 已正确投递到 job 目录，patch target 为 worker profile 中真实存在的 `@ec-clinical/platform-knowledge`。 | 在 [worker.ts](../packages/platform-control/src/worker.ts:866) 定位 `stop()` 返回 false 的实际原因（Job 对象/句柄未释放、超时、或 supervisor 未回报）；需 worker 侧日志佐证。修复前不得把该 run 当作成功验收。 |
| DVP-07 | 部署重生成触发 `APP_RELEASE_CONFLICT` 使控制面启动失败 | 重建插件 lib 后 digest 变化但版本号未升，同版本不同内容被注册表按设计拒绝；控制面进程退出、3096 不监听。已按「内容变更必须升版」处置：dm-dvp 0.3.20、dm-listing 0.2.10、dm-participants 0.1.7、dm-viz 0.1.7。 | 构建脚本应把 lib digest 纳入版本或发布检查，避免「重建即冲突」。当前靠人工升版。 |
| DVP-08 | 默认发布指针不随部署重登记更新 | `ec.dvp` 默认仍指向 0.3.18，创建工作被 `APP_DEFAULT_RELEASE_CONFLICT` 拒绝。需经 `POST /api/apps/:appId/default-release` 显式切换（含 revision CAS）。 | 重登记流程应附带默认指针 CAS 切换步骤，或由部署生成器给出待切换清单。

## 运行观察（不计为缺陷）

- **首次运行的学习台账为空**：`cases:[]`、`projections:[]` 是正常冷启动，不补造数据，不阻断生成。到沉淀时由平台裁决 `sourceCaseId` 和 `projectId` 的适用值域；若拒绝，按返回详情处理。
- **`DataStructure` 未读到表尾**：`2..300` 窗口返回 `rowCount: 299`，后续仍有数据。改用较小窗口逐段读到表尾，不能把窗口行数当成整表行数。

本次只新增此台账，不修改插件、任务书或配置，不重跑训练，不读取已交付 DVP。
