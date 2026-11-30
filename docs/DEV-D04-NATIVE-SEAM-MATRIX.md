# D04 · 公开 Host/Client 接缝验证与首期路由（泳道 W）

日期：2026-11-26。工单：D04（`docs/DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md:47,87`）。前置依赖：无。下游：D10、D16、D22。

上游基线：`upstream/deepseek-harness-git` HEAD `9c2670d`（0.2.2-rc.5）。
公司侧基线：分支 `feat/enterprise-platform-20261125` 当前工作树。

本文是**只读核对**的结论：未启动任何 DSH 宿主或浏览器，未读真实临床正文，未修改任何现有文件。

引用约定：

- `dsh:<path>:<line>` = 上游公开契约页（包 README 或 `docs/subsystems/*.md`），行号相对 HEAD `9c2670d`，核对命令 `git -C upstream/deepseek-harness-git show HEAD:<path>`。
- 普通路径 = 本仓源码。
- 本票只有 C（契约页原文）与 S（本仓源码）级证据。**没有 B（真实宿主运行）级证据**，本文不把 C/S 说成 B，也不把上游 `src/` 实现当作公开 API。

---

## 1. 接缝矩阵

上游公开契约的三条总纲，先摆出来，因为下面每一行都受它约束：

1. 契约方是 Host，不是浏览器。Host 拥有权威状态、持久化、变更顺序、访问策略与流生产；浏览器只持有投影（`dsh:docs/subsystems/web-client.md`「Layers and ownership」表，首行）。
2. 浏览器对宿主是 owner。经认证的浏览器连接共用 `ctx.connection.browserPeer`，"has owner principal and defaults to `interactions: 'answer'`"（`dsh:packages/client/connection/README.md:49`）；连 `/connect` 铸造的 API Peer 也是 owner principal（同文件 `:51`）。
3. 非 owner 的参与面是方法级策略，不是 UI。`registerPolicy(kind, policy)` 只为**非 owner principal kind** 生效（`dsh:packages/api/remote-access/README.md:31`），而"答复转发 waterfall 的交互参与 owner-only"（同文件 `:87`）。

| 行为维度 | 当前公司实现证据（源码） | 上游公开契约依据 | 缺口 / 不支持项 |
|---|---|---|---|
| **会话关联**（Work ↔ 原生 Session） | `packages/platform-workbench/src/client/index.ts:205-213`：`createSession` 先 `workspaces.create({path})` 再 `ctx.sessions.create({workspaceId})`，返回真实 id；`WorkbenchPage.tsx:4756-4771`：`bindWorkSession` 用该 id 写控制面绑定；`WorkbenchPage.tsx:5276`：`<SessionProvider session={sessionWork.reference}>` | `dsh:packages/api/session-controller/README.md:50`（create 复用规则：blank + 同目录 + 未归档 + 无其他写者，否则新建；`session/conflict`、`session/agent-busy`；响应携带实际使用的 id）；`dsh:packages/client/ui-conversation/README.md:223`（`conversation.content` **不能**独立寻址 Session，只能继承渲染位）；`dsh:docs/subsystems/slots.md`「Component inputs」（`SessionProvider` 显式 `SessionReference` 覆盖子树） | 上游没有"Work/业务对象"这一层：Work↔Session 关联只存在于公司控制面的 WorkBinding，其一致性没有上游事务，只能靠事后核对。原生会话 id 在 Web 宿主的 home 内，控制面只是引用它。 |
| **只读观察**（提交对账） | `packages/platform-workbench/src/client/submission-observer.ts:107-179`：`ctx.sessions.retain(id,{source})` → `binding.eventSource` 订阅，`append`/`replace`/`prepend` 增量；`platform-workbench/src/forms.ts:133-152`：只认 durable `user/message` + `source.kind === 'user'` + `rpcId` | `dsh:packages/api/session-controller/README.md:60`（`SessionEventStream`：先 follow 后 page、只发布连续增量、重连/序列缺口用尾页修复；live chunk 是 Client-only 临时项）；同文件 `:86`（`sessions.retain/using` 公共入口）；同文件 `:40`（读也要过 Remote 端访问控制，`session/events` 与 `session/follow` 读 session 资源）；同文件 `:30`（"Acceptance acknowledges insertion, not execution or completion"） | (a) 观察是**事后**：durable `user/message` 只在 Host 接纳并落日志后出现，不构成执行前授权。(b) `forms.ts:140-151` 只重组 text 块，图片/附件/非文本块不进 Submission，不是内容等价副本。(c) 窗口有界（首帧尾页 + `page()`），窗口外的历史不参与对账。(d) 观察者只能证明"Host 记录了什么"，证不了"模型执行了什么"。 |
| **问答** | 原生会话问答不拦截，交给原生栈（`client/index.ts:11-21`、`:196` "the native composer is never intercepted"）；受管 Run 问答走控制面：`packages/platform-workbench/src/api.ts:1059-1063`（`POST /api/interactions/:id/answer`）、`WorkbenchPage.tsx:1504-1510` | `dsh:docs/subsystems/approval.md`（answerer waterfall；缺失/不合规 answerer → `unavailable`，fail-closed）；`dsh:packages/sdk/protocol/README.md:74-76`（`user-question/ask` 与 `user-question/cancelled`，必须逐个 id 作答，无 answerer 报 `NO_PROVIDER`，SDK 不合成答案）；`dsh:packages/sdk/client/README.md`「Native user questions」（`onUserQuestion` 与 in-process answerer 共存）；`dsh:packages/api/remote-access/README.md:87`（非 owner 无参与） | 两套问答互不代答：原生问答的答者必须是**同一宿主进程内**的 answerer（Web 场景＝owner 浏览器）；控制面回答不了 Web 宿主会话的问答。Run 问答是公司自建协议，不回写原生 `inbox` 投影/会话日志。 |
| **审批** | 公司侧**没有**原生审批接缝代码：全仓无 `remoteAccess`/`RemoteAccessPolicy` 注册（`grep -rn "remoteAccess\|registerPolicy" packages/` 无命中）；`packages/platform-workbench/employee-web.patch.yml:13-28` 只禁 `ui-sidebar` 与插件/定时/goal/HMR 七行，不设审批策略 | `dsh:docs/subsystems/approval.md`（`ask`/`never` 策略、`allowed-once` 一次性授权、其余 fail-closed；"A missing, non-owning, throwing, or non-conforming answerer becomes `unavailable`"）；`dsh:packages/interaction/permission-presets/README.md:12,56,64`（preset 捆绑 sandbox+approval，`/permission` 切换，会话级钉住，改默认不影响既有会话）；`dsh:packages/sdk/client/README.md`（`approvalRequests: true` 才走 `approval/request`，否则既有 answerer 掌权）；`dsh:packages/api/remote-access/README.md:87` | 员工 Web 的全部工具审批由"共享宿主的 owner 浏览器"作答；公司的业务审批（SoD/发布/知识激活）与原生工具审批是两套，无公开接缝把公司审批语义注入原生 approval，反之亦然。`ask` 策略下首期员工会看到宿主级审批提示，这是产品事实，不是可关闭项。 |
| **真正执行 owner** | 原生 Work 会话的 Agent 跑在 Web 宿主进程内：会话由宿主 home 创建（`client/index.ts:205-213`），cwd 是 Work 目录（`workspaces.create({path})`）。受管 Run 在控制面 worker 子进程 + 独立 `dshHome`/profile：`packages/platform-control/src/worker.ts:313-320`、`child-worker.ts:202-270`（`DSH_HOME` 覆盖为 `run-home/<runId>`） | `dsh:docs/subsystems/web-client.md`「Layers and ownership」（Host application owns authoritative state, persistence, mutation ordering, access policy, stream production）；`dsh:packages/sdk/client/README.md`「Summary」（client owns the subprocess、reaps it）；`dsh:packages/api/session-controller/README.md:71`（`session/writer-held` 拒绝第二次 resume）；`dsh:packages/sdk/protocol/README.md:141` | 上游只保证"一个 Session 一个写者 + 写者在某个进程"，不提供"Web 原生会话由受管执行域驱动"的接缝。因此 Web 会话与 Run 会话必须分属不同 home/进程；共享 Web 宿主里的原生会话，其工具权限＝宿主进程身份（这也是 `dsh:packages/client/connection/README.md:49` 的直接后果）。 |
| **跨 home 会话载入** | `WorkbenchPage.tsx:3197-3222`：`openRunView` 取 `detail.result.sessionId` → `retainSessionById`；失败只设 `viewError`；`:3660` 文案"无法打开该运行的原生会话：{viewError}。对话抄本仍在上方运行记录卡片中" | `dsh:packages/sdk/client/README.md`（`resumeSession` 从配置的 `dshHome` 恢复，"Save the original session id and reuse its home and workspace"；缺失/不可读/被占用即拒绝，不造替代）；`dsh:packages/api/session-controller/README.md:50`（跨目录 `session/conflict`）；`dsh:docs/subsystems/web-client.md`「Remote communication」（`$events` 的 opening `ready` 帧携带 Host home）；无任何跨 home 枚举/挂载的公开 API | **不支持**。公司实现把"不可载入"降级为一条错误字符串（`errorText(...)`，依赖 API 返回文本而非稳定错误码），未区分"另一 home 的会话/不存在/未授权"，也不是架构设计 §4.2 要求的显式"明确显示不可载入"状态位。运行记录卡片承担了正文呈现。 |
| **停止 / 取消** | 原生视图的停止由原生栈提供（不拦截）；受管 Run：`child-worker.ts:143-154`（`taskkill /T` / 进程组 SIGTERM→SIGKILL）、`child-worker.ts:356-374`；`worker.ts:563-564`（"The locked SDK has no prompt-cancel RPC: closing the harness is the stop path"）、`worker.ts:683-700`（只有已证明退出才结算 cancel） | `dsh:packages/sdk/client/README.md:185`（"No runtime cancellation request … Stopping runtime work requires closing the harness"）；`dsh:packages/sdk/protocol/README.md:141`（"No cancel or session-close methods"）；`dsh:packages/api/session-controller/README.md:38`（"Cancellation requires live state"） | 受管 Run 的取消在模型层不可证明：关进程≠模型已停。原生 `Session.cancel` 只作用于宿主内 live 会话，无法取消另一 home 的 Run 会话。终态必须由控制面对账（公司已按"退出已证明才结算"处理）。 |
| **员工身份 / 非 owner 访问** | 控制面：`packages/platform-control/src/http.ts:1-8,23`（trusted authenticator 派生 Principal，服务每次读写再授权；明写"not an enterprise gateway"）；`packages/platform-control/src/api-cli.ts:141`（`authenticate: () => principal`，恒返回同一本地操作者）。Web 侧：`packages/platform-workbench/src/index.ts:141-217`（前缀代理只做方法/路径/Origin/体量校验，转发 cookie，不做身份判定） | `dsh:packages/client/connection/README.md:41`（进程 token→签名 cookie；静态资源公开；`/api` 与 index 才鉴权）、`:47`（`dsh web --host 0.0.0.0` 不支持；非 loopback 需 `trustedHosts`）、`:49`（browserPeer 恒 owner）、`:51`（`/connect` 亦 owner）；`dsh:packages/api/remote-access/README.md:31,38`（policy 只对非 owner principal）；`dsh:packages/experimental/liveshare/README.md:110,129`（唯一非 owner 浏览器路径是**实验性**分享：viewer 可 prompt/stop，但"interactive approvals and questions remain on the Host"） | 共享 Web 宿主上"员工"不是非 owner principal，而是同一个 owner。公开契约里没有"企业 SSO 主体 → Web 宿主 Peer"的稳定接缝（只有 profile 默认排除的实验性 LiveShare 能做非 owner 页面）。公司未注册任何 `RemoteAccessPolicy`，也没有非 owner Peer 入口。员工级授权当前只能在控制面 `authenticate` 处表达。 |

### 1.1 矩阵带来的两条硬结论

- **能用的接缝都在"视图/观察/路由"层，业务授权一条都不在。** 上游对浏览器一律按 owner 处理（`connection:49`），所以任何"员工在 Web 里点了什么"的分类都由公司控制面自己的 Principal 承担，而不是 DSH。
- **"原生会话"与"受管 Run"是两个 home、两个写者、两套问答。** 上游的单一写者与 writer-held 事实（`session-controller:71`、`:50`）使二者不可能共享同一 Session；这不是公司实现取舍，是契约边界。

---

## 2. 首期路由结论

架构设计 §4.2（`docs/DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md:84-89`）给出的是条件式结论。下面把它逐条落到源码事实。

### 2.1 原生 Chat 保留交互体验 —— 体验保留，业务不留在该会话

成立的部分（逐条可指源码）：

- 嵌入形态是上游文档化的 occurrence：`conversation.content` 的嵌入位置可以替换 `views`、省略宽度手柄、不渲染主 Header（`dsh:packages/client/ui-conversation/README.md:109`）。公司正是这样用（`WorkbenchPage.tsx:205-211` 传 `variant: 'embedded'` + `views`）。
- 流式、队列、停止、问答、附件、刷新/重连全部由原生栈承担，公司没有第二套（`dsh:docs/subsystems/web-client.md`「Data paths」的 user command 行；`session-controller:60`）。`WorkbenchPage.tsx` 只有命令面板的 keydown 与 `beforeunload` 监听（`:796,1003`），没有 composer/submit 拦截；`index.ts:195-196` 注释即实现约束。
- 提交回显是 Client 内存（`dsh:packages/api/session-controller/README.md:62`），刷新后由 durable 事件重建——所以"看起来发出去了"不等于已记录。

不成立的部分（同样可指源码）：

- 这个会话的**写者是 Web 宿主进程**，其工具权限就是宿主进程身份（`connection:49` owner principal；`web-client.md` Host owns access policy）。会话 cwd 是 Work 的真实目录，因为 `createSession` 会把它 `workspaces.create` 进宿主 home（`platform-workbench/src/client/index.ts:205-213`）。
- 因此"原生 Chat 保留体验"只在 §4.2 的前提成立时可用：**共享 Web 宿主不暴露真实项目数据、模型出口和领域/通用执行权限**。首期该前提只能靠部署边界满足（宿主 home 无项目目录、无 worker 凭据、仅合成/演示工作区），不能靠插件拦截。

结论：原生 Chat 作为**交互与准备面**保留；凡是需要项目资料计算、需要审批/输入账/封存的动作，不进入该会话。

### 2.2 受治理业务走受管 Run 分流 —— 唯一具备授权与结算的路径

- 执行 owner 明确：控制面 worker 子进程 + 独立 `dshHome`/profile（`packages/platform-control/src/worker.ts:313-320`；`child-worker.ts:202-270` 覆盖 `DSH_HOME`），SDK 驱动模型回合（`dsh:packages/sdk/client/README.md`「Summary」）。
- 浏览器只拿投影：运行事件 SSE（`WorkbenchPage.tsx:3296`）与运行记录卡片（`:3660`），浏览器不是 Run 会话的写者。
- Run 的问答有唯一入口：控制面 `POST /api/interactions/:id/answer`（`platform-workbench/src/api.ts:1059-1063`），服务端拒绝迟到/重复/终态后的答复。
- 授权发生在每次调用：`platform-control/src/http.ts:1-8`（trusted authenticator 派生 Principal、服务再授权、投影不含原始输入/凭据/worker 路径）。

结论：受管 Run 是首期唯一"可授权 + 可结算 + 可封存"的业务执行面。原生 Chat 不承担它，也不替它收集输入。

### 2.3 共享 Web Host 不承载真实项目执行 —— 四项事实链

1. 认证过的浏览器即 owner（`dsh:packages/client/connection/README.md:49`），可对该 home 内任意会话 prompt/stop，工具即宿主权限。
2. 没有非 owner 入口：`registerPolicy` 只作用于非 owner principal（`dsh:packages/api/remote-access/README.md:31`），而浏览器/API Peer 恒为 owner（`connection:49,51`）；公司也未注册策略（grep 无命中）。想区分员工，只能在控制面 `authenticate` 做。
3. 监听面受约束但非自动封闭：`dsh web --host 0.0.0.0` 不支持（`connection:47`），但 webserver 接受任意本机具体地址字面量（`dsh:packages/host/webserver/README.md:39`）；`/platform-workbench` 前缀路由不经 cookie 鉴权（`webServer.register` 的 handler 路由，`dsh:.../webserver/README.md:61,63`；鉴权只在 `/api` 与 index，`connection:41`），其唯一身份判定是控制面 `authenticate`，而开发态恒返回同一 principal（`api-cli.ts:141`）。
4. 员工 overlay 只降低默认可达面："UI 隐藏不充当服务端授权"（`docs/adr/ADR-0003-NATIVE-WEBUI-WORKBENCH.md:63`）；`employee-web.patch.yml:13-28` 禁的是客户端 bundle 行与 agent 侧插件行，不改变 Host 的方法级策略。

结论：共享 Web 宿主必须被当作"无项目数据、无执行凭据的员工前端域"运营。真实项目目录不得 `workspaces.create` 进该 home；员工入口的开启条件是 D10 的宿主配置证据，不是 D04 的接缝。

### 2.4 不支持而必须分流的路径清单

首期必须分流、不得尝试在共享 Web 宿主内打通的路径共 **9 条**：

1. **非 owner 员工的问答/审批参与**——owner-only（`dsh:packages/api/remote-access/README.md:87`；`ADR-0003:41,53`）。分流：业务问答走 Run interactions（`api.ts:1059-1063`）。
2. **原生会话与受管 Run 共享写者/会话**——`session/writer-held`、跨目录 `session/conflict`（`session-controller:71,50`）。分流：Run 用独立 home/Session，浏览器只读投影。
3. **跨 home 载入 Run 原生会话**——SDK `resumeSession` 要求同一 home（`sdk/client/README.md`），无跨 home 枚举/挂载 API。分流：不显示为会话，运行记录卡片呈现（`WorkbenchPage.tsx:3197-3222,3660`）。
4. **以原生 Chat 提交作为受管业务输入**——观察器事后对账、接纳≠执行（`session-controller:30`），且只重建 text（`forms.ts:140-151`）。分流：业务输入必须走控制面 API + 输入账。
5. **受管 Run 的"模型级取消"**——协议无 cancel（`sdk/protocol/README.md:141`；`sdk/client/README.md:185`）。分流：停止＝关 harness/进程树 + 控制面对账（`worker.ts:563-564,683-700`），不得显示为"模型已停止"。
6. **员工身份在 Web 宿主侧授权**——browserPeer 恒 owner（`connection:49,51`），无非 owner 稳定入口（实验性 LiveShare 除外：`experimental/liveshare/README.md:110,129`）。分流：员工授权只在控制面 `authenticate`（`http.ts:1-8,23`）。
7. **把真实项目目录挂进共享 Web 宿主的原生工作区**——`workspaces.create({path})` 会把 Work 目录纳入宿主 home（`client/index.ts:205-213`），工具随宿主身份执行。分流：项目工作区只进 Run 的 worker workspace（`child-worker.ts:202-270`）。
8. **把附件/文件当数据边界**——`session.attachment` 授权即整个附件 store（`dsh:packages/api/session-controller/README.md:79`；`remote-access`「Policy authors must treat `session/attachment` as access to the entire attachment store」），`/api/file?path=` 连目录包含与 MIME 类别都不限制（`session-controller:93`）。分流：隔离靠独立 home/store，不靠 sessionId 参数。
9. **把管理/持久自动化能力留在员工 Web 宿主**——overlay 只禁 UI 行（`employee-web.patch.yml`；`ADR-0003:58-66`）。分流：管理面归独立 ops profile（D10），不得以 overlay 禁用代替服务端边界。

补充（不计入上表，因为属于"未承诺"）：**完整受管原生执行**（EX03，以 Web 原生会话直接驱动受管执行域）不在 D04 承诺范围（`docs/DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md:87,138`）。若将来要做，前置是 §4.2 第二行的"按 actor/project/Work/Run 路由并保证唯一写 owner"被证明成立；本文的证据表明该证明目前只能来自实验性 LiveShare 或上游修改，两者都不是首期路径。

---

## 3. 边界声明

以下四条是本文对"看起来能用、实际不构成授权"的地方的定性，每条都指源码。

**B1 · 浏览器提交观察器是事后对账，不是执行前授权。**
`submission-observer.ts:1-11` 自述"not a DOM listener and not a second chat protocol: nothing is intercepted, blocked or replayed"；实现只订阅 `binding.eventSource`（`:161-168`），而 durable `user/message` 是 Host 接纳并落日志之后的事件（`dsh:packages/api/session-controller/README.md:30,60`）。后果：观察器晚到、断线或插件未加载时，提交仍会发生；观察器失败不阻止执行，也不能把一次提交判为"未授权"。企业侧对提交的处置只能是记录与对账（UNKNOWN 不自动重发，`submission-observer.ts:63-66`）。

**B2 · 工具/界面不可见不等于服务端拒绝。**
`employee-web.patch.yml` 的 `disabled: true` 禁的是客户端 bundle 行与 agent 侧插件行（文件头注释 :3-6），改变的是"默认装配与可达面"；上游明确"UI 隐藏不充当服务端授权"（`ADR-0003:63`；`dsh:packages/experimental/liveshare/README.md:110` "CSS hiding is not authorization"）。DSH 真正的服务端判定只有一处：Remote 方法级 `remoteAccess.decide`（`dsh:packages/api/remote-access/README.md`「Host service」），而它只对非 owner principal 起作用（`:31`），浏览器又恒为 owner（`connection:49`）。后果：只要某能力在 web profile 里被组合出来，owner 浏览器（或任何能连上该端口的进程）就能到达它；员工界面看不到某个按钮，不证明服务端拒绝该动作。反过来也成立：要"真的禁"，要么不组合该能力（profile 层），要么由控制面在自己的 Principal 上拒绝。

**B3 · 一次会话只有一个写者；Web 与 SDK 不同时拥有同一 Session。**
`dsh:packages/api/session-controller/README.md:71`（`session/writer-held`）、`:50`（另一目录 `session/conflict`）；`ADR-0003:19`。后果：任何"浏览器继续聊、Worker 接着算"的设计都不能靠共享 Session 实现；只能换 Session，或让一方只读。

**B4 · 受管 Run 的结果不是"对这条输入的回答"，也不是"模型已停止"的证据。**
`dsh:packages/sdk/client/README.md:186`（"No exclusive model response"：prompt 结果覆盖 receipt→idle 的活动，可含 steering 或其他排队工作）；`:185` 与 `sdk/protocol/README.md:141`（无取消 RPC）。后果：产物正确性只能靠封存/摘要/独立复跑核对（对应运行合同的完成屏障），不能把 `finalResponse` 当成因果归属；UI 的"已停止"必须来自控制面对账结果，而不是一次 kill 调用。

**B5 · `/platform-workbench` 代理不是身份网关。**
`platform-workbench/src/index.ts:1-13` 自述它只做前缀代理与负例校验；`platform-control/src/http.ts:1-8` 明写"This is not an enterprise gateway; production deployments replace the dev authenticator and put this behind their identity-aware proxy/BFF"，且 `api-cli.ts:141` 的开发态认证恒返回同一 principal。后果：本机可达即等于该 principal 可达；D10/D22 的"员工直达管理接口失败"不能靠这条代理的现有形态证明。

---

## 4. 计数与 BLOCKED（供结束报告直接引用）

**确认可用的公开接缝：9 条。**

1. `main` keyed slot + `ctx.layout.selectPanel(id)`（`dsh:packages/client/ui-layout/README.md:36,63`；公司 `client/index.ts:184-230`）。
2. `sidebar` single slot 占位与 `priority` 遮蔽（`dsh:docs/subsystems/slots.md`「Cardinality and scope」；公司 `client/index.ts:102-112`），`shell.leading` 座位（`dsh:ui-layout/README.md:43`；公司 `:118-125`）。
3. `SessionProvider` 显式 `SessionReference` 绑定（`dsh:docs/subsystems/slots.md`「Component inputs」；公司 `WorkbenchPage.tsx:5276-5291`）。
4. `conversation.content` factory 嵌入 occurrence（`dsh:packages/client/ui-conversation/README.md:109`；继承渲染位 Session 的限制见 `:223`；公司 `WorkbenchPage.tsx:205-211`）。
5. `ctx.sessions.create({workspaceId,cwd,sessionId})` 与复用规则（`dsh:packages/api/session-controller/README.md:50`；公司 `client/index.ts:205-213`、`WorkbenchPage.tsx:4756-4771`）。
6. `ctx.sessions.retain/using` + `binding.eventSource` 持久事件窗（`dsh:session-controller/README.md:60,86`；公司 `submission-observer.ts:107-179`）。
7. `ctx.slots.provideRoot({hooks})` 扩展标准 props（`dsh:docs/subsystems/slots.md`「Framework-provided hooks」末段；公司 `client/index.ts:131-132`）。
8. `ctx.layout.beginNavigation()` 中止语义（`dsh:packages/client/ui-layout/README.md:63`；公司 `client/index.ts:191-195`、`WorkbenchPage.tsx:4661-4725`）。
9. Host `webServer.register({kind:'prefix', handler})` 写入口（`dsh:packages/host/webserver/README.md:61,63`；`resource` 路由只接 GET/HEAD；公司 `src/index.ts:141-217`）。

另有 1 条接口存在但**当前无入口**、故不计入上表：`remoteAccess.registerPolicy/invalidate` + Client `useSessionAccess/whenAccess`（`dsh:packages/api/remote-access/README.md:31,32,38` 与「Client face」）。它只约束非 owner principal，而本产品的浏览器/API Peer 恒为 owner（`connection:49,51`），公司也未注册策略。

**必须分流的路径：9 条**（见 §2.4）。

**BLOCKED（本票结论，不因后续阅读改变）：**

- **BLK-1** 非 owner 员工在共享 Web 宿主参与原生问答/审批：上游 owner-only（`remote-access:87`），无稳定接缝。
- **BLK-2** 跨 home 原生会话显示/载入：无公开 API；SDK 恢复要求同一 home。
- **BLK-3** 企业 SSO 主体 → Web 宿主 Peer 的身份映射：仅实验性 LiveShare 有非 owner 页面，且其审批/问答仍在宿主（`liveshare:129`）。
- **BLK-4** SDK 运行时取消：协议级不支持（`sdk/protocol/README.md:141`），只能关进程。
- **BLK-5** 共享 Web 宿主上的服务端员工策略：公司未注册 `RemoteAccessPolicy`，开发态 authenticator 恒同一 principal（`api-cli.ts:141`）；需 D10 宿主配置 + 身份 adapter，不在 D04 内闭合。

**未做的验证（明确不声称）：** 本票无 B 级证据——没有启动 Web 宿主验证 slot 装配、没有实测 `dsh web` 监听配置、没有实测跨 home 拒绝的错误形态、没有实测 LiveShare。上述结论全部来自契约页原文与本仓源码，属 C/S 级。