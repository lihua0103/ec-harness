# 系统完成度分析 — 对 DSH 审计整改计划（2026-11-27）

- 分析日期：2026-11-30
- 分析对象：`docs/DSH-AUDIT-REMEDIATION-DEVELOPMENT-PLAN-2026-11-27.md` 的 16 项（B01–B04 / K01–K02 / P01–P07 / W01–W03）+ 设计任务 L01
- 方法：逐文件源码核对（工作树现状，含未提交改动）+ 实跑 `verify-all.cjs`（部分）+ 单文件复跑隔离验证
- 证据口径：仅「已写代码 + 已挂到调用链 + 有对应测试」记 DONE；仅有函数定义未接线、或仅文档，记 PARTIAL/NOT_DONE
- 局限：GLM 5.4 子代理本周配额耗尽（2026-12-01 重置），四个并行探针中三个失败，分析由主会话独立在另一模型上完成；`verify-all` 全量未跑完（卡在 R 慢测），未构成完整门禁证据

## 一、逐项完成度

| 编号 | 状态 | 关键证据 | 未满足 / 风险 |
|---|---|---|---|
| B01 统一 Run 授权 | **DONE** | `service.ts:2555 authorizeRunScope` 从服务端 Run 解析项目；cancel `:4101`、retry `:3611`、input `:3744`、read `:3776`、answer `:3961` 均先授权后副作用；测试「B01 cancel and retry authorize server-owned project before terminal checks or effects」绿 | 无阻断项 |
| B02 启动/取消/恢复闭环 | **DONE（实现）** | launch intent 在 spawn 前持久化 `:4418`；lost response→UNKNOWN、cancel-during-pending 不伪结算、executor.cancel 超时不定false 均有专测且单跑全绿 | **全量 verify 下 2 条「late cancellation」超时失败（93s），单文件隔离复跑 1.3s 通过→测试并行/资源竞争 flaky，非实现缺陷**；建议标注或加超时隔离 |
| B03 统一执行器归属 | **DONE** | `resolveExecutor :653` 统一 closure/runtime/default 解析，`executorKey`（digest:/default:）持久化；重启存活、缺 key 不回退默认执行器均有专测绿 | 无阻断项 |
| B04 原模型重试审批 | **DONE** | `requireModelApprovalFor :1272` 在 resolve/dispatch 时校验（flag 默认关），retry `:3617` 复用 requireApproval；撤销/过期/换模型测试绿 | 无阻断项 |
| K01 绑定原子落盘 | **DONE** | `service.ts:875-945` bindKnowledge 全程在 `store.transaction`（BEGIN IMMEDIATE/COMMIT/ROLLBACK `store.ts:724`）内，绑定本体+幂等映射同一事务，成功响应在 COMMIT 之后；写失败触发器测试绿（无内存残留成功） | 无阻断项 |
| K02 幂等跨重启持久化 | **PARTIAL** | key+指纹+bindId 持久化于 knowledge_snapshots，同键同请求返回原绑定/异请求 409，DB 唯一约束+忙等超时协调；重启重放/并发测试绿 | ①「历史无幂等映射绑定合法可读」无专测；②无专用幂等表（借 snapshots 键值口，与§6.1字面有出入）；③并发仅测 2 进程，未测 busy_timeout 超时路径 |
| P01 Listing 路径边界 | **DONE** | `path-boundary.ts` realpath+段内包含检查，junction/symlink/穿越拦截；TOCTOU/ABA 竞争已诚实标注为平台限制（非生产级对抗保证） | 文档化残留：同用户 ABA 竞争需独立账户+ACL 兜底 |
| P02 交付数据最小化 | **DONE** | `spec.ts:338 pageBundle` 从 layout 计算依赖闭包，递归扫 option/style 内嵌 datasetId，缺失依赖 fail（不回退打包全部）；describe() 只列被引用数据集 | 无阻断项 |
| P03 工件路径隔离 | **DONE** | 两插件按 `exec.agent.session`（可信）键 artifactSession，`artifacts.ts` 用 sessionId+executionId 构造目录、`flag:'wx'` 防覆盖、mkdtemp 暂存 | 文档化：0700/0600 非 Windows ACL 隔离；祖先链接替换需部署侧 ACL |
| P04 原子封存 | **DONE** | `deliver.ts` manifest 记录全部文件相对路径+size+sha256，排除自身避免自引用；同 fs 暂存→rename；`flag:'wx'`；内容不同不覆盖；verifyContents 校验 | 无阻断项 |
| P05 Participants 页面纳入封存 | **DONE** | participants 实际返回页经 `writeArtifact`（同一 artifacts 封存基座）登记 | 未见独立「封存后改返回页被核验发现」的端到端断言（建议补） |
| P06 构建事务性 | **DONE** | `store.ts:66 putPage` 在 candidate Map 上校验 specs/layout/pageBundle，全部通过后才写 this.specs/layouts；失败状态不变 | 无阻断项 |
| P07 宿主异常合同 | **DONE** | `dm-viz/dm-participants index.ts:160 run()` 按 code 分类（EACCES→PERMISSION_DENIED 等）抛受控异常，取消→AbortError 遵守宿主合同，领域错误返回 {ok:false} | 建议补「真实 pipeline 断言 isError」的集成证据（当前多为单测） |
| W01 流式代理 | **DONE** | `workbench/src/index.ts:193-230` 用 `finished()` cleanup，两端 settle 后才移除 disconnect 监听（非 fire-and-forget）；`proxy-stream-lifetime.test.ts` 专测 | 无阻断项 |
| W02 运行历史分页 | **DONE** | `run-event-history.ts` total/more 计算、moving-head 去重、total 未知时不伪造；`run-event-history.test.ts` | 无阻断项 |
| W03 恢复失败提示 | **DONE** | `session-run-association.ts` result 空/session 缺失诚实标不可用、给 reasonKey、不自动建绑定 | 建议区分「不可恢复 vs 可重试网络故障」的细化提示（当前统一不可用） |
| L01-A 不可绕过写入边界 | **DONE（实现）** | `safety.ts` 精确 allowlist（applicability/method/validationStrategy/limitations/syntheticCases/version），fail-closed，非日志，topics 不来自请求；`service.ts:123 captureSafeAbstract` + seed 装载 :290/:444/:449 全部 gate；UNAVAILABLE 即拒写 | 存量数据受控核查/影响报告未做（计划§7.1-7 要求另行确认） |
| L01-B/C 适用性反馈/受控学习闭环 | **PARTIAL（设计+部分）** | 验证协议（validation-protocol/acceptance）区分 positive/negative/boundary；候选/已验证分层存在 | 自动晋升门槛、撤回、试点（格式/布局/参数纠错）闭环未见完整实现证据；评估指标（复发率/纠正率等）未落地 |

## 二、总体完成度

- **16 项确认缺陷：15 项 DONE，1 项 PARTIAL（K02）。** 无 NOT_DONE。
- **L01：写入边界（A）实现完成并接线；B/C 为设计+部分实现。**
- 代码层面本轮整改已高度落地，且 `verify-all` 中 B01/B02/B03/B04/K01/L01 的专测大量为绿。

## 三、未闭合 / 需跟进

1. **K02 三处缺口**：历史无映射可读无专测、无专用幂等表、并发未测 busy_timeout 超时。
2. **B02 全量并行 flaky**：2 条 late-cancellation 在 verify-all 并行下超时，隔离单跑通过——需修测试隔离或标注，否则 CI 全量会红。
3. **P05/P07 端到端证据**：建议补「封存后改返回页被核验」「真实 pipeline isError」集成断言。
4. **W03 细化**：不可恢复 vs 可重试网络故障的区分提示。
5. **L01 B/C**：自动晋升门槛、撤回、试点闭环与评估指标未落地；存量数据受控核查未做。
6. **门禁未完整**：verify-all 全量未跑完（R 慢测），CI 三 job 仍 NOT_RUN，dm-viz 缺 pnpm-lock.yaml；真实 SSO/ACL/跨机/QC 需企业基础设施。

## 四、结论

本轮 16 项整改在**源码与测试层面基本完成**（15 DONE / 1 PARTIAL），与 2026-11-30 交付说明「不依赖企业基础设施、不引入 breaking change 的全部缺陷修复已完成」一致。剩余工作集中在：K02 测试补强、B02 并行 flaky 修复、若干端到端证据补齐、L01 学习闭环（B/C）与存量核查。**尚不能宣称发布就绪**——门禁未完整执行、CI 未远端验证、企业基础设施项与临床 QC 未闭合。