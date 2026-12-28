# DSH 平台现状与代码扫描报告

日期：2026-11-25 · 对应交付 1 · 状态：静态架构扫描，不是合规认证、运行验收或上线批准。

前置输入：[上下文与待确认清单](DSH-PLATFORM-CONTEXT-AND-OPEN-QUESTIONS.md)。本文仅报告本会话实际命令观察及其限制；旧评审、注释和历史测试结果不升级为本轮验证。

## 1. 扫描基线与方法

- 外层 HEAD：`5e695966446546621900ef243d0f9300eee6211f`，扫描末尾复核未变化。
- 上游独立仓库：`upstream/deepseek-harness-git`；HEAD 为 `9c2670d3bce5275e0d1610272958121af87787bb`；根 manifest 版本为 `0.2.2-rc.5`。末尾 `git status --short` 无输出，仅证明该命令未显示工作树变更，不证明安装产物或运行环境完整性。
- 文档写入后复核外层 `git status --short`：`.claude/rules/new-session-model.md` 与 `docs/README.md` 显示修改，七份 `DSH-PLATFORM-*.md` 文档及 `notes/` 显示未跟踪。状态输出本身不证明变更归属；未读取 notes 正文，未改其内容。上游正确仓库的 `git status --short` 无输出，HEAD 与上述基线一致。此前对错误上游目录执行的 HEAD 查询失败，不计入基线核验证据。
- 方法：读取 package manifest；`find` 枚举；`rg -n` 定位；`sed` 读取关键实现；`git rev-parse/status` 核对基线。未安装依赖、未构建、未运行测试、未启动宿主或模型、未修改源码和生产配置。
- 不是原子快照、完整依赖审计或完整安全审计。函数入口定位不等于其调用链已经验收。专项合同正文尚未全部核对，冲突仍依据开发规范、ADR 和专项合同裁决，不能由本文产生新合同。

## 2. 目录和包清单

本轮枚举 `packages/`、`plugins/`、`apps/` 下直接子目录中的 package.json，共观察到 12 个包；不包含上游全部包和更深层包。

| 路径简称 | 包名后缀（均属 @ec-clinical） | 版本 | 公开入口及 verify 声明 |
|---|---|---|---|
| packages/platform-control | platform-control | 0.1.0 | lib 主入口、cordis、http；typecheck/test/build |
| packages/platform-identity | platform-identity | 0.1.0 | src/index.ts；typecheck/test |
| packages/platform-knowledge | platform-knowledge | 0.1.0 | lib 主入口、cordis、src/*；typecheck/build/node tests |
| packages/platform-runtime | platform-runtime | 0.1.0 | src/index.ts；typecheck/test |
| packages/platform-viz | platform-viz | 0.1.0 | src/index.ts；typecheck/test |
| packages/platform-workbench | platform-workbench | 0.1.0 | lib、client、src/*、package.json、locale；typecheck/build/test |
| packages/platform-workbook | platform-workbook | 0.1.0 | src/index.ts；typecheck |
| plugins/dm-dvp | dsh-dm-dvp | 0.3.13 | lib、client、package.json、application.json；typecheck/test/build |
| plugins/dm-listing | dsh-dm-listing | 0.2.7 | lib、client、package.json、application.json；scripts/verify.mjs |
| plugins/dm-participants | dsh-dm-participants | 0.1.4 | lib、package.json、application.json；typecheck/test/build |
| plugins/dm-viz | dsh-dm-viz | 0.1.4 | lib、package.json、application.json；typecheck/test/build |
| apps/enterprise-workbench | enterprise-workbench | 0.1.0 | src/state.mjs 子入口；verify.mjs |

manifest 明示的普通 dependencies：workbook 使用 fast-xml-parser 5.11.1、yauzl 3.4.0；四个插件亦声明这两项，listing/dvp 另声明 fflate 0.8.2。此枚举未展开 peer/dev/optional dependencies，不能推断其它依赖不存在。

`lib` 与 `src` 出口并存，说明发布边界不统一；不能仅改成 workspace:* 就宣称可独立安装。根 workspace/逐包构建的唯一发布路径、锁文件闭包、仓库外安装和双 OS 构建仍待 Q08 验证。

## 3. 上游复用接缝

直接读取 `packages/sdk/client/package.json` 与 `src/index.ts`：公开包为 `@deepseek-ai/dsh-sdk-client`，版本 `0.2.2-rc.5`；主入口导出 `DeepSeekHarness`、`HarnessSession`、`HarnessClient` 等。入口说明使用同版本 `dsh --profile sdk` 子进程，经 stdio JSON-RPC 驱动，profile/patch 定制运行时；这是复用引擎的公开接缝，不需要另造模型客户端和 Agent 循环。

目录枚举还观察到 sdk/protocol、sdk/server、core/tools、skill/skill、skill/tool-skill、extensions/tool-cordis 等；其正文未逐一核对，不据目录存在宣称所有工具/Skill 接入合规。

扫描中曾误把 sdk 分组目录当成包，读取 `packages/sdk/package.json` 和 `packages/sdk/src/index.ts` 失败；随后定位到 sdk/client 并实际读取。失败命令不计覆盖证据。早期 find 输出包含 node_modules，也不计作上游源码接缝证据。

## 4. 实际依赖边界与工程门禁

`platform-control/src/cordis.ts`、bootstrap.ts、registry.ts、worker.ts、service.ts 等直接相对导入 runtime/knowledge 的 src 文件。插件源码亦观察到对 workbook/viz 的 src/index.js 及 knowledge 的 src/schema.js、src/cordis.js 的相对导入。

这说明当前源码和仓库目录布局耦合，但不能把所有 src 导入一概判为违反当前 exports：workbook/viz 的 exports 指向 src/index.ts，knowledge 明示 src/*，规范检查器亦按 exports 判断。

`check-development-standard.mjs: runChecks` 的实际跨插件/包边界循环遍历 **plugins/*/src**；不等于它检查了平台公共包彼此之间的全部导入。公开 src/* 也扩大了允许面，不能将“检查通过”视作稳定发布 API 的证明。此轮没有运行该检查，更未运行 verify-all。

`.github/workflows/verify.yml` 声明 Ubuntu/Windows 静态检查和 Linux/Windows full lane，Node 24.9；full 名称标记 manual。文件注释记载此前未在 hosted runner 执行，不是远端当前状态证据。本轮远端 CI、分支保护、必需合并检查均 NOT_RUN（Q16）。

## 5. 发布、控制面和 Worker

### 5.1 发布与摘要

`platform-runtime/src/plan.ts` 观察到 capability/provider 匹配、runtimeBundleDigest 格式校验、v1/v2 planDigest 分支和 `assertPlanMatchesRelease` 重算计划核对入口。它证明计划声明的校验机制存在，不能推出运行时 bundle 全部字节已经重算。

`platform-control/src/artifact-verify.ts` 在给定 pluginArtifactPaths 时对 provider 目录执行 directoryDigest，并拒绝缺失/摘要不符。关键限制是：**没有 paths 就直接返回；某 provider 未声明路径则 continue**。因此这是有配置条件的业务插件制品核对，不是所有运行入口的默认完整闭包校验，也不涵盖引擎、依赖、有效 patch/profile 的全部字节（Q07）。

### 5.2 生命周期

`platform-runtime/src/run.ts` 是纯状态内核，含 QUEUED/STARTING/RUNNING 及 SUCCEEDED/FAILED/CANCELLED/UNKNOWN，观察到 revision、fencing、终态限制和 completion barrier：成功前要求当前 barrier 全部为真。进程监督和恢复不由此文件完成。

本轮未完整追踪 Work/Run/Artifact 存储模式、所有恢复路径、后代进程结束和宿主完成屏障；不将内核存在等同于异常恢复/业务成功已经验收。

### 5.3 隔离与装配

`child-worker.ts` 观察到 spawn、工作目录检查及可选 Run home：isolateRunHome=true 才使用 run-home/runId，否则沿用共享 dshHome。环境变量分支同样可选：envAllowlist 未定义时展开 process.env；定义时仅初始 DSH_HOME 再透传白名单变量。此轮不读取环境值或凭据。

所以“代码有独立 home/白名单选项”与“目标部署强制启用”必须分开；独立进程/home 也不是 OS 文件、网络或凭据沙箱证据（Q05）。

`setup-worker-profile.cjs` 观察到固定 worker profile、listing/dvp 的链接依赖和 bundles 声明；不是按每个 Run 的实际依赖闭包装配。完整百插件按需加载、启动/schema 容量和冲突测量均未验证（Q14）。

## 6. 身份与双执行域

`identity-access.ts` 的 DirectoryAccessPolicy 先调用基础策略，再拒绝跨组织冲突，并对项目资源查询目录；目录抛异常或显式 false 都拒绝。未带 projectId 的资源不会走该项目目录判断；其安全性依赖资源范围和基础策略是否正确构造，不能据此单文件证明完整项目授权。

本轮未验证 SSO issuer/audience、签名、重放、受信代理和角色来源，也未执行真实撤权/隔离负测（Q04/Q05）。

`apply-employee-web-profile.cjs` 的静态禁用列表为 ui-sidebar、tool-plugin-manager、schedule、tool-schedule、goal、command-goal、tool-goal、hmr。它是 profile 写入工具，不证明目标 profile 已应用，更不证明原生 Web 会话领域工具受 Run 治理；列表本身也不能作为全部执行能力隔离证明。未启动或修改员工宿主。双执行域政策与有效 row 验收仍待 Q06。

> 2026-12-27 修订：上段 8 行清单已作废。用户裁定本仓库不得写死禁用 Harness 原生能力：员工叠加层现只禁 `ui-sidebar`（恰 1 行），`setup-worker-profile.cjs` 不再写任何 disabled 行；goal / schedule / 插件管理 / HMR 的启停由上游 bundle 默认与部署自声明的 patch 决定（见 `docs/adr/ADR-0003-NATIVE-WEBUI-WORKBENCH.md` 2026-12-27 修订）。

## 7. 知识学习链路

### 7.1 权威与固定绑定

`platform-knowledge/src/access.ts` 的 KnowledgeAccess 观察到偏好、个人草稿、学习个案、候选提出和发布/撤回等交互接口及进程内/HTTP 适配。接口开头明确 Run 创建绑定仍走 snapshot-readonly 同步文件口；当前接口不是完整的控制面绑定、Worker 固定消费和交互三角色面。

`platform-control/src/bootstrap.ts` 亦直接观察到：配置 knowledgeServiceUrl 时设置 HttpKnowledgeAccess，但绑定函数仍读取 knowledgeStorePath 的 snapshot、release pointer、preference refs。HTTP 交互通道存在不等于跨 home/跨机器绑定链路完整。默认路径指向控制 home 的 platform/knowledge.sqlite，是否与权威服务同一库须由部署核验（Q09）。

`service.ts: searchPinned` 在 snapshot.records 的固定修订内检索，检查摘要、可见性等；不可用/被篡改/不可见条目进入 excluded，不暗换新版。`searchPinnedForRun` 入口亦已定位，但未完整核验 Worker 传递和服务端授权调用链。

### 7.2 捕获不等于闭环

`platform-control/src/service.ts:3245–3335` 实际读取到终态和 QC 事件捕获、outbox 入队、claim、完成、退避重试和死信审计逻辑。没有 sink 时返回零投递，不清空事件。方法存在不证明泵已在部署中调度，事务原子性和崩溃恢复仍需存储/执行证据。

`platform-knowledge/src/service.ts: captureFromProjection` 观察到投影幂等键、旧结局返回及 PENDING_ANALYSIS/NO_REUSABLE_CONCLUSION 输入。待分析投影不能记为自动蒸馏成功。validateWithReceipt、publishRelease 已定位，未完整执行候选→独立验证→发布→新 Run 消费真链路（Q11/Q12）。

### 7.3 检索和规模

观察到 FTS5_TRIGRAM/SCOPED_UNICODE_SUBSTRING 两种 searchMode 和短查询降级分支；searchPinned 当前对固定引用集合逐条读取、过滤。未测短词/引号/多语言性能、写入预算或固定集规模；不引用旧 20k/2ms 数值作本轮达标。向量检索和后训练不是本轮验证成果，评估仍须先冻结质量/收益/政策阈值（Q13/Q14）。

## 8. 差距与下一步设计输入

| 优先级（建议） | 差距/证据限制 | 退出证据 |
|---|---|---|
| 阻断真实数据开放 | 可信身份、执行域隔离及撤权未验证 | 目标环境身份集成、跨项目/跨 home/撤权负测 |
| 阻断发布完整性声明 | 插件字节核对可跳过；完整 runtime 摘要边界未确认 | 强制路径策略、有效配置与引擎/依赖篡改负测 |
| 阻断知识跨机能力声明 | HTTP 交互与本地同步绑定分裂 | 三角色合同、跨机固定绑定/鉴权失败用例 |
| 阻断学习闭环声明 | outbox/待分析不等于候选与独立验证 | 真链路回执、分析责任、未产生候选原因台账 |
| 工程发布缺口 | 混合出口、相对 src 依赖、检查遍历有限 | 依赖 DAG、唯一构建路径、仓库外安装和双 OS 证据 |
| 容量设计缺口 | 固定 profile，按 Run 闭包与百插件负载未验证 | 闭包装配及冻结负载下的启动/schema/检索测量 |
| 运维/验收缺口 | 未复核备份恢复、RTO/RPO、远端 CI 和宿主完成链路 | 目标环境演练、远端运行与合并门禁证据 |

这些是静态机制与证据差距，不是已确认的生产事故或新批准的合同。旧架构集评审的标题和部分建议已查看，但其中“独立 home 未实现”等历史判断不能覆盖本轮已观察到的可选实现；反之可选实现也不能抹去部署未验证的缺口。

## 9. 覆盖台账及未执行项

实际读取/定位：根 CLAUDE.md；会话规则；上下文文档；本地 12 个包 manifest；上游根及 sdk/client manifest/入口；control 的 bootstrap、identity-access、artifact-verify、child-worker、service 片段与导入位置；runtime 的 plan/run 定位；knowledge 的 access 与 service 片段；开发规范检查脚本；员工/Worker profile 脚本；CI workflow 定位；架构集评审部分标题和表项。

本报告覆盖了要求的各主题，但**深度是入口与关键分支抽检**。专项合同/ADR 正文逐条一致性、完整目录与依赖 DAG、应用描述及所有 Skill/工具贡献、全部配置有效值、身份 HTTP 认证链、验证回执可信度、运维/试点验收均未完成。历史材料只作为后续阅读输入。

所有构建、测试、真实业务、性能、远端 CI、员工宿主、跨机、撤权、备份恢复执行结果：**NOT_RUN**。当前结论是“存在可复用机制，但不能批准真实员工/临床开放”，不是 PASS，也不假称原始七项交付全部完成。
