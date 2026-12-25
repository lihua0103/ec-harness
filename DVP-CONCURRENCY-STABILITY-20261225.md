# ec-harness 并发能力与稳定性评估（DVP 首批上线）

- 评估角色：架构师（只读分析；未改代码、未提交、未安装 node_modules、未运行测试）
- 评估日期：2026-12-25
- 分支：`feat/arch-remediation-20261217`
- **实测 HEAD：`b61b59fe209e24ab08127e83f855e18f648975b1`**
- 红线遵守：未读取/未操作 `_原始文件`（仓库内不存在该目录，已 `find` 确认）；未读取/输出任何密钥值；未运行 `verify-all` 等重门禁

---

## 0. 基线确认（前置条件逐条落地）

按要求的三个硬性前置执行，结果如下。

**① `git ls-remote` 确认远端分支**：存在。

```
b61b59fe209e24ab08127e83f855e18f648975b1  refs/heads/feat/arch-remediation-20261217
```

**② 完整 refspec 拉取**：已执行 `git fetch origin '+refs/heads/*:refs/remotes/origin/*' --depth=200`，14 个远端分支全部到位（dev、main、feat/arch-remediation-20261217、feat/clinical/*、feat/dsh-platform-2.2-*、feat/enterprise-*、feat/listing-agent-refactor 等）。

**③ 检出并打印 HEAD**：

```
$ git checkout -b feat/arch-remediation-20261217 origin/feat/arch-remediation-20261217
$ git rev-parse HEAD
b61b59fe209e24ab08127e83f855e18f648975b1
```

**判定：基线成立。** `cdd1c19` 存在，且经 `git merge-base --is-ancestor cdd1c19 origin/feat/arch-remediation-20261217` 确认为远端 HEAD 的祖先；`git diff --stat cdd1c19..HEAD` 仅 `AUDIT-HARDCODE-LIMITS-20261225.md`（1 file, 206 insertions，纯文档）。即 **代码内容与 `cdd1c19` 完全一致**，符合任务给定的“HEAD 必须是 cdd1c19 或它的后继（只用新增 md，代码一致）”。

提交链（`git log --oneline`）：

```
b61b59fe feat: update workspace      ← 当前 HEAD，仅 +md
cdd1c19  feat: update workspace
fed882b5 feat: update workspace
647be231 feat: 架构整改续作整树收口——控制面/知识/插件/工作台在途开发与脚本、文档更新
8be63a6e feat: 合入 R9 架构重构整树并升级 DeepSeek Harness 至 dsh-v0.3.0-rc.3
```

> 上一轮评估已作废并删除：那份基于 `3374f9f` 的旧 Python 单机栈（浅克隆、单提交、无 DB 无 HTTP 服务），与本栈无对应关系，其所有结论不适用。

**本栈形态确认**：TypeScript monorepo，2047 个 `.ts/.tsx` 文件，约 47 万行。`packages/platform-{control,identity,knowledge,runtime,viz,workbench,workbook,plugin-client-common}` + `plugins/dm-{listing,dvp,participants,viz}` + `plugins/edc-build` + `apps/enterprise-workbench`。与用户描述一致：控制面 3096、知识 3098/4310、工作台 3095、PG 唯一存储、业务应用 listing/dvp/build/viz/participants。

---

## 1. 背景常量核实（全部在本分支代码中重新核实）

| 任务给定 | 代码实际 | 判定 |
|---|---|---|
| 调度每拍 1 条 | `scheduler.ts:132`、`:218` → `limit: this.options.batchSize ?? 1`；`batchSize` 取值范围 1–100（`scheduler.ts:80`） | **成立**（缺省 1，可配） |
| R 执行 120s | `plugins/dm-listing/src/runner.ts:135` → `setTimeout(() => stop('TIMED_OUT'), Math.min(Math.max(request.timeoutMs ?? 30000, 100), 120000))` | **成立，需补细节**：缺省 30s，**上限 120s 硬夹断**（调用方传更大也被截断），下限 100ms |
| stdout 256KB | `runner.ts:138` → `if (bytes > 256 * 1024) stop('OUTPUT_LIMIT')` | **成立，需修正口径**：`bytes` 累计的是 **stdout + stderr 合并**（`:140` 两个流都挂 `capture`），超限直接判 `OUTPUT_LIMIT` 失败，非截断 |
| 回读 1 万单元格 | `packages/platform-workbook/src/index.ts:146` → `if (cells.length > 10000) throw new WorkbookError('TOO_MANY_CELLS')` | **成立**（硬拒，不是截断） |
| 产物 64MB | `packages/platform-control/src/worker.ts:166` → `MAX_ARTIFACT_BYTES = 64 * 1024 * 1024`；`:167` → `MAX_TOTAL_ARTIFACT_BYTES = 256 * 1024 * 1024` | **成立，需补**：单产物 64MB，**合计 256MB**（第二道没在任务里） |
| 训练每臂 20 轮 | `packages/platform-control/src/training/arm-comparison-protocol.ts:57` → `export const MIN_ROUNDS_PER_ARM = 20`，注释“调用方可提高不可降低” | **成立** |
| 端口 3096/3098/4310/3095 | 3096 控制面（`api-cli.ts`）、3095 工作台 Web、3098 知识 HTTP、4310 知识权威服务 | **成立，需修正一处语义**：4310 不是 3098 的并列替代，而是**知识权威服务（`authority-cli --config`）的部署默认端口**，与 3098（`platform-knowledge/src/http.ts`）是不同角色的两个面 |

补充核实（任务未提但对本评估关键）：

| 项 | 值 | 位置 |
|---|---|---|
| 调度节拍 `intervalMs` 默认 | **5000ms** | `bootstrap.ts:1537`（`config.scheduler?.intervalMs ?? 5000`）；`api-cli.ts:63`、`:282` 再夹断 1000–600000 |
| `maxConcurrentRuns` 上限 | ≤ 100 | `config.ts:956-962` |
| 每项目并发配额 | `quotas.maxConcurrentRunsPerProject` | `config.ts:77`、`:946-950` |
| PG 各档超时 | connect 15s / oltp 10s / long 60s | `pg-sync-bridge.ts:40-44` |
| 单写者租约 TTL | 30s | `writer-lease.ts:106` |
| HTTP 请求体上限 | 1MB | `http.ts:168`（`MAX_BODY`） |
| Run 输入上限 | 1MB | `runs.ts:45`（`MAX_INPUT_BYTES`） |
| 归档成员/单文件/总量/压缩比（插件侧） | 10000 / 10GB / 20GB / 1000 | 见 `AUDIT-HARDCODE-LIMITS` B13 之外，本次未逐项复核 |

---

## 2. 现状与风险清单（按对上线的影响排序）

### P0 —— 上线前必须解决

#### R1　PG 访问是「单连接 + 主线程同步阻塞」，控制面有效并发 = 1

这是本栈最根本的并发瓶颈，比“调度每拍 1 条”严重一个数量级。

机制链条（全部代码可证）：

1. **worker 侧单连接**：`pg-connection-worker.mjs:1` 文件头自述「一个 worker 独占一条 Client，按收到的 op 串行执行」；`:40` 用 `new pg.Client({...})` —— 是 Client，**不是 Pool**，无连接复用、无并发查询。
2. **worker 内队列串行**：`let queue = Promise.resolve()`（`pg-connection-worker.mjs` 顶部），所有 op 排队执行。
3. **主线程同步阻塞等待**：`pg-sync-bridge.ts:222` → `Atomics.wait(this.flag, 0, current, Math.min(remaining, PROBE_SLICE_MS))`；等待循环在 `:196-223`。
4. **作者自述后果**：`pg-sync-bridge.ts:153` 注释——「`Atomics.wait` 阻塞期间主线程事件循环停摆，`'exit'` 回调不会执行，`worker.threadId` 也不会更新」。
5. **单实例**：`pg-platform-store.ts:257` → `this.connection = new FencedPgConnection(connectionString, { deploymentOrgId })`，一个 store 一个连接。

**合并后果**：控制面 HTTP 服务（`http.ts:3240` `createServer(async (req,res) => ...)`）在**任何** PG 查询期间，Node 主线程被 `Atomics.wait` 阻塞 → 事件循环停摆 → 不能接收新连接、不能推进其他请求的 promise、timers 不触发、流不推进。

即：**控制面的并发度不是“受限于调度 1 条”，而是“同一时刻只能有一个 PG 查询在跑，且跑期间整个服务停摆”。** 单次 oltp 查询即便只要 5ms，也意味着理论吞吐上限 ≈ 200 次 PG 调用/秒，且这 200 次是**严格串行**的，没有任何重叠。若某次查询退化到 2s，这 2s 内全部 HTTP 请求（含 `/health`）一起无响应。

判断：**对 DVP 首批上线的多用户并发场景，这是阻断项。**

#### R2　PG 超时即杀连接，事务中断连不可恢复

- `pg-sync-bridge.ts:216-221`：超时直接 `this.terminate()` 杀 worker，抛 `PG_BRIDGE_TIMEOUT`；之后任何 `call` 立即抛 `PG_BRIDGE_DEAD`（`:162-163`），需调用方重建。
- 事务中的断连**明令禁止重放**：`pg-connection.ts:376-380` 抛 `PG_TXN_LOST_AFTER_DISCONNECT`，注释「事务已随连接断开在服务端回滚，无从恢复，显式报丢失而不是重建后盲重放」。
- 写操作一律 fail-closed 不重试：`pg-connection.ts:358-359`（`retryableRead` 才允许 `maxAttempts > 1`）。

设计意图是正确的（写不盲重放），但代价是：**oltp 档只有 10s**。一次慢查询/锁等待超过 10s → 连接被杀 → 正在进行的事务全部丢失 → 上层要么 500、要么整条 Run 失败。对一个「单连接串行」的服务，10s 很容易被一次 DDL/大表统计/锁竞争吃满。

#### R3　单写者租约使多实例部署在架构上被拒

`writer-lease.ts:105` `acquireWriterLease`，TTL 30s（`:106`），心跳 `ttlMs/3`；第二个写者会被拒 `WRITER_LEASE_HELD`（`:102-103`），并用 `writer-lease-schema.ts` 的 TEMP 触发器在**引擎层**fence 旧写者（`:6-7`、`:12`）。

后果：控制面**不能水平扩容**。要提升并发只能纵向（更快 CPU / 更大 PG），而 R1 又决定了纵向也不能解决主线程串行。这是「DVP 首批上线若预计会有并发压力」的结构性阻断。

补充：代码里 `:1` 注释写「SQLite keeps it off by default」，但 `bootstrap.ts` 已改为无条件要求 PG（见 `AUDIT-HARDCODE-LIMITS` C6：`CONTROL_STORE_PG_REQUIRED`，SQLite 回落已删除）——**注释与现状已漂移**，评审时不要按注释判断“默认关闭”。

#### R4　Run 执行是「每 Run 一个 Node 子进程」，缺全局并发闸门

`child-worker.ts:684` → `spawn(process.execPath, [runner, jobPath], {...})`。

- 每个 Run 拉起一个完整 Node 进程（含 DSH worker 运行时），启动成本高、内存独立。
- 全局并发上限**没有运行时执行点**：`maxConcurrentRuns ≤ 100`（`config.ts:956-962`）是**配置校验的取值范围**，不是派发时的闸门。
- 实际闸门只有**每项目**配额：`service.ts:4610-4625` `requireProjectQuota` → `RUN_QUOTA_CONCURRENCY_EXCEEDED` / `RUN_QUOTA_DAILY_EXCEEDED`。注释明确「A refused run is refused BEFORE any launch happens」——**这是个好设计**（拒绝发生在 spawn 之前），但它是 per-project 的，n 个项目并行仍有 n 倍进程。
- 代码自己承认负载下进程管理会超预算：`child-worker.ts:342` 注释「under load that spawn can exceed the whole kill budget」。

后果：并发 Run 数 = 项目数 × 每项目配额，无全局上限 → 宿主进程数与内存可能被顶穿。叠加 R1（每个 Run 的进度写库都要过那条串行 PG 通道），高并发下会形成「Run 越多 → PG 排队越长 → 主线程停摆越久 → Run 进度更新越慢」的正反馈。

### P1 —— 上线后短窗口内必须补

#### R5　调度缺省 1 条/5s，吞吐被两处同时限制

- `scheduler.ts:132`、`:218` → `limit: batchSize ?? 1`
- `intervalMs` 默认 5000ms（`bootstrap.ts:1537`）
- 溢出策略是**丢弃**而不是排队：`scheduler.ts:106` `if (this.ticking) return;`，`:10` 与 `:104` 注释「Overlapping ticks are skipped rather than queued, so a slow dispatch never doubles a run」

缺省调度吞吐 = `1 条 / 5s` = **12 条/分钟 = 720 条/小时**（全平台，所有项目共享）。

这是**正确性优先**的设计（不会重复派发），但意味着：积压时不会加速追赶，只会以固定速率线性推进，且 tick 期间的慢 dispatch 会让后续 tick 被整拍跳过（实际吞吐进一步低于 720/h）。

#### R6　无通用幂等键，重试语义按操作分裂

全仓 `idempotencyKey` 只出现在 `delivery/explicit-decision-store.ts`（DEC1C1R 显式决策的确定性服务端 ID，`:117`、`:153-197`），**Run/Work/发布主链路没有通用幂等键**。

- Run 层：`runs.ts:315-330` 有 `retry` 事件与 attempt 台账，但「同一请求重复提交」不会去重 → 会新建 Run。
- PG 读：允许有限重试（`pg-connection.ts:358-359`，指数退避+抖动+单飞重建）。
- PG 写：不重试（fail-closed）。
- HTTP：`http.ts:3241` 有 `x-request-id`（correlation），但仅用于日志/指标关联，**不做幂等去重**。

后果：客户端/网关层的重试会放大成真实的重复 Run 与重复产物。发布类操作尤其要小心（产物路径是否覆盖、是否有版本号——见 R9）。

#### R7　工作台 3095 与知识 3098 同进程，事件循环耦合

`docs/AI-TEAM-SYSTEM-BRIEF-20261222.md:35` 记载「3095 Web + 3098 知识 HTTP 同进程：pid 28952」。代码侧 `apps/enterprise-workbench/src/` 存在 `app.mjs`、`api.mjs`，端口未硬编码在 `app.mjs`（本次 grep 未命中），**属文档声称、代码未直接体现端口绑定**，需在部署环境核对。

若该说法成立：知识检索（含向量召回 `HYBRID_VECTOR_TOP_K = 50`、`platform-knowledge/src/service.ts:287`）与工作台 UI 共享同一事件循环。叠加知识面同样走 PG（`platform-knowledge/src/pg/pg-knowledge-store.ts`），则**知识查询慢会直接卡住工作台页面**。

证据强度：中（文档 + 代码结构一致，未在代码中定位到同进程绑定语句）。列 P1 并标注需部署核实。

#### R8　崩溃恢复覆盖面有限，进程级状态不持久

`recovery/` 有 10 个模块（`epoch-fence`、`startup-fence`、`run-resume`、`superseded-reconcile`、`guarded-restore-pg`、`fact-watermarks` 等），说明恢复是有设计的。但需注意：

- `run-resume.ts` 的恢复语义是「恢复 Run 的编排推进」，不是「恢复进程内未完成的内存态」。
- `recovery-epoch.ts` 的 HMAC 未注入时退化到源码常量键（`AUDIT-HARDCODE-LIMITS` A5：`recovery-epoch.ts:65-66`、`:86-95`），生产仅告警不阻断 → 审计链防篡改强度在生产可能低于预期。
- 评估为 P1 而非 P0：有恢复机制，但强度需验收确认。

#### R9　产物无版本号语义待核，覆盖写风险

`worker.ts:166-167` 只限制产物**体积**，未见产物版本/校验和/历史保留的执行点。发布链路是否覆盖同名产物、能否回到上一版，需在 `release/` 与 `artifact-verify.ts` 侧逐点核实（本次未展开）。

标为 P1 + 待核，不臆断。

#### R10　调度与 PG 的可观测性好，但阻塞期盲区

已有能力（这部分是本栈的亮点）：

- `observability.ts:116` `Metrics` 类：counters / gauges / histograms，固定桶阶梯；`:6` 注释「in-process counters/gauges/histograms exposed as a stable JSON snapshot」。
- HTTP 层每请求埋点：`http.ts:3293-3297` → `platform_http_requests`、`platform_http_duration_ms`（含 method/route/status 标签，route 做了 ID 归一化 `:3290-3291`）。
- 调度每步埋点：`scheduler.ts` 内 `platform_scheduler_tick_*` 系列（`:123`、`:138`、`:221`、`:227`、`:350` 等）。
- PG 慢调用埋点：`pg-sync-bridge.ts:47-52`、`:172-189`（`PG_BRIDGE_SLOW_LOG_MS`，缺省 1s）。
- correlation 贯穿：`http.ts:3243-3244` `x-request-id` → `runWithCorrelation`。

缺口：

- 指标是 **in-process JSON snapshot**，仓库内未见 Prometheus/OTel 导出端点（本次未展开 `ops/` 目录，标待核）。
- **最关键的盲区**：`Atomics.wait` 阻塞期间主线程停摆（R1），此时指标采集、日志写入、HTTP 埋点**全部暂停**。也就是说，最需要观测的「卡死时刻」，恰恰是观测停摆的时刻。事后只能看到一条 `pg.bridge.slow_call`，看不到当时排队的请求数。

### P2 —— 可观测性与运维细化

| 编号 | 项 | 现状 | 位置 |
|---|---|---|---|
| R11 | 控制面只绑回环，无 `--host` | 硬编码 `host: '127.0.0.1'`，跨机部署必须自建反代 | `http.ts:3315` |
| R12 | HTTP 无显式超时/连接上限 | `createServer` + `listen` 均未设 `headersTimeout`/`requestTimeout`/`maxConnections`，走 Node 默认 | `http.ts:3240`、`:3315` |
| R13 | 兜底异常日志不足 | 仅未分类错误打一行（`console.error`），已分类错误不刷日志 | `http.ts:3280-3282` |
| R14 | worker 进程关闭/错误观测 | `child-worker.ts:691-700` 有 close/error/stdout 观察，但负载下的 kill 预算已被自述为风险（`:342`） | `child-worker.ts:342`、`:691-700` |

---

## 3. 八项专题答复

### 3.1 请求与执行模型

**入口**：控制面 `http.ts:3240` `createServer(async (req, res) => ...)`，每请求一个 async handler，外层 `runWithCorrelation`。

请求生命周期（`http.ts:3241-3299`）：

```
req → x-request-id 生成/透传 (:3241)
    → /health 短路 (:3247-3250)
    → /api/* 先 authenticate (:3254)，失败 401/403 直接返回
    → stripExternalPrincipalHeaders (:3265，防伪造主体)
    → handleApi (:3266)
    → 静态资源 (:3269-3271)
    → 兜底 404 (:3272)
    → finally 打指标 (:3287-3298)
```

**快慢车道**：**本栈没有快慢车道概念**。与旧栈的 fast/heavy 双 lane 完全不同——这里是单一 HTTP 事件循环，所有路由同权重。区分只在**是否走 PG**，而 PG 是串行的（R1）。

**执行分层**：

| 层 | 模型 | 并发 |
|---|---|---|
| HTTP 接入 | Node 单事件循环 | 受 R1 制约，实质串行 |
| PG 访问 | 每 store 一条 `pg.Client` + worker 线程 + `Atomics.wait` | **1**（严格串行） |
| Run 执行 | 每 Run 一个 Node 子进程（`child-worker.ts:684`） | 无全局上限；per-project 配额 |
| 调度 | 单 tick 单协程，重叠跳过 | 每拍 1 条 |
| 插件（R/DVP） | 插件进程内 spawn R 子进程（`runner.ts`），每 Run 一个 worker 进程 | 由 Run 数决定 |

**单 Run 生命周期**：HTTP 创建 Run → 配额检查（`service.ts:4610`）→ 落库 → 调度 tick 认领（`FOR UPDATE SKIP LOCKED`，`pg-platform-store.ts:628-647`）→ `child-worker` spawn 子进程（`child-worker.ts:684`）→ 子进程内跑插件工具（R 执行 `runner.ts:135` 夹 120s）→ 结果回写（产物 64MB 闸门，`worker.ts:166`）。

**长任务如何排队**：走 `FOR UPDATE SKIP LOCKED` 认领（`pg-platform-store.ts:628-647`、`knowledge-training.ts:86`、`clinical-corrections.ts:458`）。这是**正确的**多实例安全认领模式，比旧栈的「内存 pending Map」强得多。但认领速率被 `batchSize=1 / 5s` 限死（R5）。

### 3.2 背压与排队

**队列在哪**：三道，性质完全不同。

| 队列 | 实现 | 满了怎么办 | 位置 |
|---|---|---|---|
| Run 待派发队列 | PG 表 + `FOR UPDATE SKIP LOCKED` 认领 | 不会满（持久化）；溢出即积压 | `pg-platform-store.ts:628-647` |
| 调度消费速率 | 每拍 `batchSize ?? 1` | tick 重叠时**整拍跳过**（不排队） | `scheduler.ts:106`、`:132` |
| PG 调用 | worker 线程内 `queue` + 主线程 `Atomics.wait` | **无上限、无排队深度控制**；满的表现是全部请求一起变慢 | `pg-connection-worker.mjs`、`pg-sync-bridge.ts:222` |

**有无丢弃或降级**：有一处明确丢弃——调度 tick 重叠时跳过（`scheduler.ts:106`），注释明确这是为了避免重复派发（`scheduler.ts:10`）。这是**正确的选择**，但代价是没有追赶能力。

**配额拒绝 vs 排队**：`service.ts:4610-4625` 的选择是**直接拒绝**（`RUN_QUOTA_CONCURRENCY_EXCEEDED`），不是排队。对用户是好体验（立刻知道），对吞吐是硬顶。

**“调度每拍 1 条”带来什么瓶颈**：

- 缺省吞吐 12 条/分钟（720/h），**全平台共享**。
- 积压时无加速：tick 排队等待的 Run 只能等下一拍。
- 若 tick 本身慢（dispatch 内有 PG 调用，走 R1 的串行通道），则该拍可能跨过多个 interval，`ticking` 标志让后续拍全部跳过 → 实际吞吐进一步衰减。
- 与 R4 组合：Run 越多，每个 Run 的进度写库越频繁地争抢那条串行 PG 连接 → tick 变慢 → 调度更慢。**这是一个自我强化的衰减环**。

### 3.3 超时 / 重试 / 幂等

**各层超时**：

| 层 | 配置 | 位置 | 可配 |
|---|---|---|---|
| PG connect | 15s | `pg-sync-bridge.ts:41` | `PG_BRIDGE_CONNECT_TIMEOUT_MS` |
| PG oltp | **10s** | `pg-sync-bridge.ts:42` | `PG_BRIDGE_OLTP_TIMEOUT_MS` |
| PG long | 60s | `pg-sync-bridge.ts:43` | `PG_BRIDGE_LONG_TIMEOUT_MS` |
| PG 总默认 | 60s | `pg-sync-bridge.ts:25` | `PG_BRIDGE_TIMEOUT_MS` |
| R 执行 | 缺省 30s，**上限 120s 夹断** | `runner.ts:135` | 否（硬夹断） |
| R 数据探查 | 60s 缺省，1000–120000 夹断 | `datasets.ts:18`、`:61` | 否 |
| 写租约 TTL | 30s | `writer-lease.ts:106` | `ttlMs` |
| HTTP | 未显式设置，走 Node 默认 | `http.ts:3315` | 否 |

**超时预算自洽性**：R 执行上限 120s，而 PG oltp 只 10s。若某工具在一次 PG 事务内等 R（不会，R 是插件侧），或 Run 结果回写触发的 PG 写超过 10s，就会先被 PG 杀连接。**10s 的 oltp 档与 120s 的 R 上限之间存在两个数量级的落差**，中间没有过渡档（只有 60s 的 long，需显式指定 `timeoutClass: 'long'`）。

**重试是否重复写库/重复产生产物**：

- PG 读：允许重试（`pg-connection.ts:358-359`），最多 `readRetryMaxAttempts`，指数退避+抖动，且**单飞重建**（`:246-247` `rebuildInFlight`）→ 不会重试风暴。
- PG 写：`maxAttempts = 1`，fail-closed（`pg-connection.ts:359`）→ **不会重复写**。
- 事务中断连：显式 `PG_TXN_LOST_AFTER_DISCONNECT`，不重放（`:376-380`）→ 正确。
- Run 重试：`runs.ts:315-330` 的 retry 事件会先给旧 launch 落 FAILED 回执（`:316-317` 注释「retry 会清掉 launchId，不能事后补」）→ 有台账。
- 产物：见 R9，待核。

**有无幂等键**：只有 `explicit-decisions` 有（`explicit-decision-store.ts:117`、`:153-197`，且 ID = SHA-256(命名空间 ⊕ 四域 ⊕ idempotencyKey)，是确定性服务端 ID，设计良好）。**Run/Work/发布主链路无通用幂等键**（R6）。

### 3.4 故障隔离与自愈

**隔离做得好的部分**：

- Run 在独立子进程中执行（`child-worker.ts:684`）→ 插件崩溃不伤控制面。
- PG 在独立 worker 线程（`pg-sync-bridge.ts:115-119`）→ PG 崩溃不直接杀主线程（但会经 `Atomics.wait` 检测）。
- 每 Run 有 launch lease（`child-worker.ts:94` 注释「Epoch ms when this lease expires; an already-expired lease is refused before spawn」）→ 过期租约不 spawn。
- 出网 allowlist fail-closed（`child-worker.ts:438` 注释「A declaration check at spawn, not a firewall」；`:176`）。
- 单写者 fence（`writer-lease.ts:6-7`）→ 引擎层拒绝旧写者写入。

**自愈**：

- PG 桥：崩溃/超时后由 `PgConnection` 重建（`pg-connection.ts:316-334`），带冷却（`rebuildCooldownMs`，`:278-279`）与单飞（`:246-247`）。
- Run：`recovery/` 10 个模块，含 `startup-fence`、`run-resume`、`superseded-reconcile`。
- 进程级：有守护脚本巡检 3095/3096/3098（文档 `DVP-KNOWLEDGE-TRAINING-SYSTEM-REQUIREMENTS.md:298` NFR-001「控制面/服务静默退出自愈（守护脚本 pwsh7 巡检 3095/3096/3098）」）——**这是外部脚本，不在代码里**，属运维依赖。

**单请求失败会不会拖垮进程**：分情况。

- 单 HTTP 请求异常：`http.ts:3274-3286` 兜底 catch，返回分类错误 → **不拖垮**。
- 单 Run 失败：子进程隔离 → 不拖垮控制面。
- **但**：一次 PG 超时会 `terminate()` worker 线程（`pg-sync-bridge.ts:219`）→ 该连接上**所有**在途事务一起丢失。因为 PG 是单连接串行，杀连接等于**杀掉当前唯一在途的 DB 操作**，而队列里排队的其他请求会以 `PG_BRIDGE_DEAD` 失败（`:162-163`），直到重建完成。**这是单点放大**：一个慢查询拖垮当时全部排队请求。

**崩溃后状态是否可恢复**：部分可恢复（有 recovery 模块与 launch lease），但有两个不可恢复项：

1. 事务中崩溃 → 事务丢失，明确不可重放（`pg-connection.ts:376-380`）。
2. `recovery-epoch` 的 HMAC 若未注入生产环境，退化到源码常量键（`AUDIT-HARDCODE-LIMITS` A5）→ 恢复纪元的防篡改强度下降。

### 3.5 存储与连接

**PG 连接池大小与上限**：**没有连接池**。

- `pg-connection-worker.mjs:40` `new pg.Client(...)` → 单 Client。
- `pg-connection-worker.mjs:1` 自述「一个 worker 独占一条 Client，按收到的 op 串行执行」。
- 每个 `PgConnection` = 1 个 worker 线程 = 1 条连接。`PgConnection` 的实例化点散布在 bootstrap/migration/doctor/backup/restore/store 等处（`backup-pg.ts:66`、`migration.ts:177`、`doctor.ts:94`、`store.ts:1135` 等），但这些多为 CLI/一次性任务，**HTTP 服务路径上只有 `pg-platform-store.ts:257` 那一个**。
- 因此控制面 HTTP 服务对 PG **并发度为 1**，且受 `max_connections` 层面无压力（用不到多连接）。

补充：这是「为什么没有连接池」的合理解释——同步 API 无法并发用池。但代价就是 R1。

**事务边界**：

- `PgConnection` 维护 `transactionDepth`（`pg-connection.ts:245`），`transaction()` 与手动 `BEGIN` 同账（`:319-320` 注释）。
- 事务内断连 fail-closed（`:376-380`）。
- 事务被首错中止后，后续 `25P02` 回抛首错而非掩盖（`:252-255` `firstTransactionError` / `transactionAborted`）→ **根因保留，设计良好**。
- 租户事务：`runInTenantTransaction`（`tenant-transaction.ts:17`）在事务内 `set_config('app.org_id', tenantId, true)`（`:29`，`is_local=true` 随事务结束失效）；并校验「不得串租户」（`:23-26` 抛错）→ **设计正确**。

**大产物存储方式**：

- 单产物 64MB、合计 256MB（`worker.ts:166-167`）。
- 封存同额限制（`AUDIT-HARDCODE-LIMITS` B13 引 `service.ts:498-499`）。
- 具体落盘/对象存储形态本次未展开，标待核。

**并发写冲突处理**：

- **单写者租约**（`writer-lease.ts:105-106`）：epoch 递增 + 交接记录 + 引擎级 fence 触发器 → 从根上排除双写者。这是**最强的一档**并发写保护。
- 行级认领用 `FOR UPDATE SKIP LOCKED`（`pg-platform-store.ts:628-647`）→ 多消费者不互斥阻塞。
- 唯一约束冲突按 SQLSTATE 分类重试，且把 PG 小写文案改写成含大写 `UNIQUE` 以对齐旧契约（`pg-sync-bridge.ts:84-99`）——兼容性处理，非并发问题。

**评估**：写入正确性是本栈最扎实的部分（单写者 fence + SKIP LOCKED + 事务首错保留）。问题不在正确性，在**吞吐**（R1）与**可扩容性**（R3）。

### 3.6 多租户与多地区

**租户隔离手段**（四层，均可代码定位）：

1. **PG RLS**：`packages/platform-control/pg/rls-policies.sql:27` → `select nullif(current_setting('app.org_id', true), '')` 作为策略谓词。
2. **事务级上下文注入**：`tenant-transaction.ts:29` `set_config('app.org_id', ?, true)`，`is_local=true` 随事务结束自动失效 → 不会泄漏到连接池的下一个事务（本栈单连接，风险更小）。
3. **串租户防护**：`tenant-transaction.ts:23-26` 若已有不同 tenantId 则拒绝。
4. **读路径复核**：多处显式复核 `current_setting('app.org_id')` 并「异租户/缺失即拒零业务读」（`candidate-authority-reader.ts:7`、`:199`；`explicit-decision-production.ts:67`；`service.ts:5140`、`:5991`）。

四域作用域：`explicit-decision-store.ts:166` 出现 `[tenantId, projectId, orgId, regionId, idempotencyKey]` → **租户 × 项目 × 机构 × 地区** 四域组合，说明多地区在数据模型层是有位置的。

**跨区部署与数据驻留现状**：

- 控制面只绑 `127.0.0.1`（`http.ts:3315`）→ 当前形态是**单机部署**，跨区部署无代码支持（需自建反代，且会绕过「只绑回环」这个安全设计）。
- 时区写死 `Asia/Shanghai`（环境信息），未见 region-based 时区/路由分支。
- `regionId` 在数据模型里存在，但未见「跨区数据同步/复制」实现（本次未展开 `tenant-transaction.ts` 全文与 `ops/`）。
- 结论：**多地区是「数据模型已留位、部署形态未支持」**。DVP 首批若只做单地区单实例，无阻断；若要求多地区，需要新建能力。

**跨区延迟对会话的影响**：当前不适用（单机）。若强行跨区，R1（PG 主线程阻塞）会把跨区 RTT 直接累加进每一次 PG 调用的阻塞时间——**跨区部署与当前架构完全不兼容**。这不是延迟调优问题，是架构冲突。

### 3.7 可观测性与运维

**日志**：

- `observability.ts:74-113` `Logger` + `createLogger`，有级别（`:41` `LogLevel`）、`logLevel()`（`:55`）。
- 明确设计原则：`observability.ts:101` 注释「Logging must never break the operation it observes」→ 日志失败不影响业务（正确）。
- 兜底异常：`http.ts:3280-3282` 对未分类错误打 `console.error`，只记异常名与首行消息，不记正文与身份 → 合规友好。

**指标**：

- `Metrics` 类（`observability.ts:116`）：counters（`:132`）、observe/histograms（`:141`）、gauges；固定桶阶梯（`:115` 注释）。
- 已埋点：HTTP（`http.ts:3293-3297`）、调度（`scheduler.ts` 十余处）、PG 慢调用（`pg-sync-bridge.ts:172-189`）、PG fail-closed（`pg-connection.ts:379-380`）、release withdrawal（`scheduler.ts:364`）。

**追踪**：

- `x-request-id` 贯穿（`http.ts:3241-3244`），`correlationFromHeader`（`observability.ts:28`）、`runWithCorrelation`（`:33`）、`currentCorrelation`（`:37`）。
- 是**相关性 ID**，不是分布式 trace（无 span/parent）。

**告警**：代码内未见告警阈值/通知逻辑（标待核 `ops/` 目录）。

**能否定位到请求与条目版本**：

| 问题 | 能力 | 依据 |
|---|---|---|
| 某次请求 | **能**——`x-request-id` + `platform_http_requests`（含 method/route/status）+ `platform_http_duration_ms` | `http.ts:3243`、`:3293-3297` |
| 某次 Run | **能**——launch/attempt 台账（`runs.ts:315-330`） | `runs.ts:316-327` |
| 某次 PG 慢调用 | **能**——`pg.bridge.slow_call`（op/耗时/档位/重试/重建），且明确不含 SQL 文本与参数 | `pg-sync-bridge.ts:62-72`、`:174-184` |
| **卡死时刻的现场** | **不能**——`Atomics.wait` 阻塞期主线程停摆，指标/日志/埋点全部暂停 | `pg-sync-bridge.ts:153`、`:222` |
| 产物与版本的对应 | 待核（R9） | — |

结论：**常规路径的可定位性良好**（明显强于旧栈），但**最需要现场的那个时刻恰好观测停摆**——这是 R1 在可观测性上的投影。

### 3.8 发布与回滚

- **发布**：`release/` 目录 + `release-manifest.ts` + `artifact-verify.ts`（`child-worker.ts:174-177` 注释提到 D15「re-verify the sealed release envelope at the worker entrance before any launch」，`WORKER_ENVELOPE_MISMATCH` fail-closed）。说明**发布包有密封校验、在每次 launch 前复核**——设计强。
- **灰度**：未见代码级灰度/流量切分。单写者租约（R3）也意味着不能双实例并行做蓝绿。若要灰度，方式是「停旧起新」或改配置，不是流量级。
- **回滚**：`recovery/guarded-restore-pg.ts`、`guarded-restore.ts`、`restore-guard.ts` 提供受控恢复；`scheduler.ts:364-376` 有 `platform_release_withdrawal_pending_tick` 与 `release_withdrawal_reconcile` → **有发布撤回的对账机制**。
- **缺口**：撤回的语义是「撤回发布指针」还是「回滚产物」，本次未展开；产物侧版本见 R9。

---

## 4. 容量模型

### 4.1 假设（显式声明）

| 编号 | 假设 | 依据 / 状态 |
|---|---|---|
| A1 | 单控制面实例（单写者租约拒绝第二实例） | `writer-lease.ts:102-103` |
| A2 | 1 条 PG 连接，严格串行，主线程同步阻塞 | `pg-connection-worker.mjs:1`、`pg-sync-bridge.ts:222` |
| A3 | 调度 `batchSize = 1`、`intervalMs = 5000ms`（缺省） | `scheduler.ts:132`、`bootstrap.ts:1537` |
| A4 | 每个 Run = 1 个子进程 | `child-worker.ts:684` |
| A5 | 单次 PG 调用耗时 `t_pg` **待测** | 无基准数据 |
| A6 | 每请求 PG 调用次数 `k` **待测** | 随路由不同 |
| A7 | 每 Run 的进度写库次数 `m` **待测** | — |

### 4.2 上界 1：调度吞吐（代码可证，无需实测）

```
C_sched = batchSize / intervalMs = 1 / 5000ms = 0.2 条/秒 = 12 条/分钟 = 720 条/小时
```

**这是全平台所有项目共享的上限。** 若把 `batchSize` 提到配置上限 100（`scheduler.ts:80`），则 `100/5000ms = 20 条/秒 = 72,000 条/小时`；但受 `intervalMs` 下限 100ms（`scheduler.ts:74`）与 `api-cli.ts:63` 的 1000ms 夹断，实际最激进为 `100 / 1000ms = 100 条/秒`。

注意：调度 tick 内若有 PG 调用（`scheduler.ts:132`、`:218` 附近有 claim 与 drain），则每拍的**实际耗时受 R1 串行通道限制**。若单拍内 `j` 次 PG 调用，拍实际时长 = `max(intervalMs, j × t_pg)`。当 `j × t_pg > intervalMs` 时，下一拍被 `ticking` 跳过（`scheduler.ts:106`），实际吞吐衰减为：

```
C_sched_real = batchSize / max(intervalMs, j × t_pg)
```

### 4.3 上界 2：控制面请求吞吐（R1 是决定项）

因 PG 调用期间主线程阻塞，**请求之间无法重叠**。设平均每请求 `k` 次 PG 调用、单次 `t_pg`：

```
单请求占用主线程时间 ≈ k × t_pg + t_cpu
控制面吞吐上限 C_api ≈ 1 / (k × t_pg + t_cpu)
```

且这是**串行**吞吐，不存在并发加速。举例（`t_pg` 全部为**待测假设值**，仅示量级）：

| `t_pg`（假设） | `k`（假设） | 单请求占用 | 吞吐上限 |
|---|---|---|---|
| 2ms | 5 | 10ms | ≈ 100 req/s |
| 5ms | 5 | 25ms | ≈ 40 req/s |
| 10ms | 5 | 50ms | ≈ 20 req/s |
| 50ms（慢查询） | 5 | 250ms | ≈ 4 req/s |

**关键**：表中 `t_pg` 是**串行等待**，不是并行等待。N 个用户同时操作时，第 N 个用户的等待 ≈ `N × k × t_pg`，线性劣化，无排队公平性保证。

### 4.4 上界 3：PG 调用吞吐

```
C_pg = 1 / t_pg   次/秒
```

硬上界由 oltp 超时 10s 兜底：最坏情况 `1/10s = 0.1 次/秒`。即在 PG 持续慢的情况下，控制面整体退化为 **6 次 PG 调用/分钟**，HTTP 服务基本不可用。

另：每次超时都会 `terminate()` 并触发重建（`pg-sync-bridge.ts:219`、`pg-connection.ts:316-334`），重建本身要重新 `connect`（connect 档 15s）+ 会话核验（`pg-connection.ts:303-308`）→ **超时一次的实际代价是 `10s + 重建耗时`**，且重建期间所有请求以 `PG_BRIDGE_DEAD` 快速失败。

### 4.5 上界 4：Run 并发（无全局闸门）

```
最大并发 Run = Σ(每个项目的配额)   ← 无全局上限
理论配置上限 = maxConcurrentRuns ≤ 100（config.ts:956-962），但非运行时闸门
每个 Run 的宿主成本 = 1 个 Node 进程（child-worker.ts:684）
```

宿主进程数 ≈ `1（控制面） + 1（PG worker 线程，非进程） + N（Run 子进程） + N'（R 子进程，仅 listing） + 1（工作台/知识同进程，若同进程则不算独立进程）`。

**内存上界无法用代码常量给出**：每 Run 子进程的堆由 Node 默认决定，仓库内未见 `--max-old-space-size` 设置。标为待测（M4）。

### 4.6 上界 5：单 Run 时长

```
T_run_max ≈ 各阶段上限之和
         = 调度排队（≤ 1 拍 = 5s，但积压时可任意长）
         + spawn 子进程（待测）
         + R 执行（≤ 120s，硬夹断；缺省 30s）
         + 结果回写（受 PG 10s oltp 制约）
         + 产物封存（64MB 上限，耗时待测）
```

代码可证硬上界：R 阶段 ≤ 120s（`runner.ts:135`）。其余阶段待测。

**注意**：若一个 Run 的 R 程序需要 > 120s，`runner.ts` 会判 `TIMED_OUT`，且这是**硬夹断，调用方无法提高**。对生产级 SAS Listing，这是真实业务阻断（与 `AUDIT-HARDCODE-LIMITS` B7 判断一致）。

### 4.7 上界 6：单次 listing 产出的可回读性

`platform-workbook/src/index.ts:146`：`cells.length > 10000` → `TOO_MANY_CELLS`。

按「一行约 20 列」估算，**约 500 行即打满**。真实 Listing 产物远超此量 → 回读校验必然失败或必须分窗。这是**功能可用性**上限，不是性能上限，但对 DVP 交付有直接影响。

### 4.8 容量结论

1. **控制面有效并发 = 1**（PG 串行 + 主线程阻塞）。这是本栈最紧的约束，比调度更紧。
2. **调度缺省 720 条/小时**（全平台共享），可配到最高约 100 条/秒（需同时调 `batchSize` 与 `intervalMs`）。
3. **PG 慢 1 个数量级，控制面慢 1 个数量级**，且是线性劣化，无并发缓冲。
4. **Run 并发无全局闸门**，只有 per-project 配额，进程数可被顶穿。
5. **单 Run 的 R 阶段硬上界 120s**，超出即失败，属业务阻断。
6. 真实容量数字必须来自压测（第 6 节）。代码层面只能给出上述上界与结构性瓶颈。

### 4.9 待测清单（代码无法推出，禁止编造）

| 编号 | 待测量 | 为什么必须实测 | 取法 |
|---|---|---|---|
| M1 | `t_pg`：PG 单次调用耗时分布（按 oltp/long 分档，p50/p95/max） | 决定 C_api 与 C_pg | 压测 S1/S2 |
| M2 | `k`：各路由的 PG 调用次数 | 决定单请求成本 | 静态插桩 + 压测 |
| M3 | `m`：每 Run 的进度写库次数 | 决定 Run 对 PG 通道的占用 | 压测 S3 |
| M4 | 每 Run 子进程的 RSS 峰值与进程启动耗时 | 决定 Run 并发上限与内存预算 | 压测 S3 |
| M5 | 一次超时后 PG 桥重建的实际耗时 | 决定故障恢复窗口 | 故障注入 S5 |
| M6 | 120s R 上限在真实项目上的触发率 | 决定这是否是业务阻断 | 用真实项目 S6 |
| M7 | 工作台 3095 与知识 3098 是否同进程 | 决定故障域与事件循环耦合 | 部署核对 + S7 |
| M8 | 调度 tick 内实际 PG 调用数 `j` | 决定 tick 是否超拍 | 插桩 |

---

## 5. 稳定性缺口与最小改造建议

改造原则：**不动安全边界**（RLS、单写者 fence、出网 allowlist、回环监听、fail-closed 写不重试）——这些都是正确的，放开即数据出域或写入不可审计。以下只针对并发与稳定性。

### 5.1 上线前必须

| 编号 | 缺口 | 最小改造 | 影响面 | 回滚方案 |
|---|---|---|---|---|
| **B1** | R1 PG 主线程阻塞 | 把 PG 访问改为**异步**（主线程 `await` worker 的 promise 回复，不用 `Atomics.wait`）。这是根治项，但改动大。**最小可行替代**：为 HTTP 服务引入**多实例读扩展**，或把 PG 访问移入独立进程并用 async IPC。若两者都来不及，则**上线前必须用压测 S1/S2 证明单连接串行下的并发承载满足首批用户量**，并把该上限写进上线准入 | 高（`pg-sync-bridge.ts`、`pg-connection.ts`、所有 store 调用点） | 保留 `Atomics.wait` 路径作为开关，灰度切换 |
| **B2** | R2 oltp 10s 过紧且超时即杀连接 | ① 提高 oltp 档（如 30s）；② 对**已确认只读**的查询在超时时只取消查询不杀连接（PG `pg_cancel_backend` 语义），避免整条连接重建 | 中（超时值 + terminate 策略） | 纯配置可回滚（①②①）、②需代码开关 |
| **B3** | R4 Run 无全局并发闸门 | 增加**全局** `maxConcurrentRuns` 运行时闸门（在 `requireProjectQuota` 旁边做全局计数），拒绝发生在 spawn 之前（沿用现有 `RUN_QUOTA_*` 模式） | 低（`service.ts:4610` 附近） | 配额置 0 即关闭 |
| **B4** | R5 调度吞吐过低 | 把 `scheduler.batchSize` 缺省从 1 提高到与部署规模匹配的值（如 8），并把 `intervalMs` 纳入正式部署配置（当前已有 `config.scheduler`，仅缺省偏保守） | 低（纯配置） | 改回 1 |
| **B5** | R9 产物版本待核 | 确认发布产物是否有版本号/历史保留；若无，补「发布前备份上一版」与产物校验和 | 中 | — |
| **B6** | 卡死期观测盲区（R10） | 在 PG worker 线程内（不受主线程阻塞影响）记录调用开始/结束与排队深度，直接写 stderr 或独立 channel | 低（`pg-sync-bridge.ts` + worker） | 可开关 |

**若 B1 无法在上线前完成**，必须接受并写入上线说明的约束：

- 单控制面实例、单 PG 连接串行，**并发用户数按压测实测值封顶**（不得沿用任何估算数字）
- 运维必须能识别「`pg.bridge.slow_call` 密集 + 全站变慢」这个故障模式，并知道处置是「降低并发/排查慢查询」而非「重启」
- 严禁在没有压测数据的情况下对外承诺并发数

### 5.2 配置层即可完成（不写代码，可立即做）

| 编号 | 措施 | 配置项 | 位置 |
|---|---|---|---|
| C1 | 调度节拍与批量按部署规模调整 | `scheduler.intervalMs`、`scheduler.batchSize` | `bootstrap.ts:1537`、`scheduler.ts:80` |
| C2 | 放宽 oltp 超时 | `PG_BRIDGE_OLTP_TIMEOUT_MS` | `pg-sync-bridge.ts:42` |
| C3 | 设每项目并发与日配额 | `quotas.maxConcurrentRunsPerProject`、`maxRunsPerDayPerProject` | `config.ts:77`、`:946-950` |
| C4 | 降低慢调用日志阈值以便早期发现 | `PG_BRIDGE_SLOW_LOG_MS`（缺省 1s，可更小） | `pg-sync-bridge.ts:47-52` |
| C5 | 注入恢复纪元 HMAC，避免退化到源码常量键 | `DSH_RECOVERY_EPOCH_HMAC_KEY` | `recovery-epoch.ts:65-66`（生产应改拒启） |
| C6 | 生产强制脱敏与审计键 | `PLATFORM_DATA_SECURITY_KEY`、`PLATFORM_DATA_SECURITY_DESENSITIZE` | `security/data-security.ts:23`、`:29-32` |

### 5.3 上线后补齐

| 编号 | 缺口 | 建议 | 优先级理由 |
|---|---|---|---|
| P1 | R1 根治 | 把同步桥改为异步（worker promise + await），彻底消除主线程阻塞；届时才可引入 PG 连接池 | 决定后续所有扩容能力 |
| P2 | R3 单写者限制扩容 | 若要水平扩容，需把「单写者」从全局降为「分片单写者」（按 tenant/project 分片），或改为乐观并发 + 冲突重试 | 与 DVP 规模增长绑定 |
| P3 | R7 3095/3098 同进程 | 拆分进程，避免知识检索卡住工作台 | 影响用户体验 |
| P4 | R6 无通用幂等 | 为 Run/发布引入 `Idempotency-Key`（可复用 `explicit-decision-store.ts:153-197` 的确定性 ID 范式） | 防重试放大 |
| P5 | R11 只绑回环 | 若要跨机，新增显式 `--host` 并强制企业身份 + 反代鉴权，文档写明不得用反代绕过 | 部署形态演进 |
| P6 | R12 HTTP 无超时 | 显式设置 `headersTimeout`/`requestTimeout`/`keepAliveTimeout`/`maxConnections` | 防慢连接耗尽 |
| P7 | R13 已分类错误不留痕 | 对 5xx 分类错误也记一行结构化日志 | 排障 |
| P8 | R10 指标导出 | 若 `ops/` 未提供 Prometheus/OTel 端点，补一个 | 运维集成 |
| P9 | 4.7 回读 1 万格 | 提为配置或按「表×列」动态预算，错误码回显实际计数 | 业务可用性 |
| P10 | 120s R 上限 | 提为插件/部署配置，允许按项目上调至分钟级 | 业务可用性（与 AUDIT B7 同判） |

---

## 6. 压测与故障注入方案

### 6.1 环境要求

| 项 | 要求 | 理由 |
|---|---|---|
| PG 规格 | 与生产同档（连接数、IOPS、CPU）；**必须** `max_connections` ≥ 生产值，便于验证「单连接是否真是瓶颈」 | R1 的结论完全取决于 PG 单次延迟 |
| PG 数据量 | 与生产同量级（至少控制面主表达到真实行数），否则 `t_pg` 偏乐观 | 慢查询是 R1 的放大器 |
| 操作系统 | **必须覆盖 Windows**：仓库内 `taskkill`、`SystemRoot`、`windowsHide` 分支大量存在（`runner.ts:130`、`child-worker.ts:363`、`datasets.ts:49`） | 非 Windows 的结论不能替代 |
| 运行时 | Node 版本按 `.nvmrc`；`engines.dsh 0.3.0-rc.3` | 与生产一致 |
| 并发工具 | 首选 `k6` / `autocannon` 打 3096 HTTP；**必须同时**采集控制面进程的 CPU 占用与 PG `pg_stat_activity` | 要证明「主线程阻塞」这个机制 |
| 观测 | 采 `platform_http_requests`、`platform_http_duration_ms`、`platform_scheduler_tick_*`、`pg.bridge.slow_call`、PG 侧 `pg_stat_statements` | 已有埋点可直接用 |
| 时长 | 功能场景各 ≥ 10 分钟稳态；浸泡 ≥ 8 小时 | 覆盖调度积压与连接重建累积 |
| 真实数据 | 用 `fixtures/`、`evidence/` 内既有夹具；**不得用真实患者数据** | 合规 |

### 6.2 场景列表

通过线均为**建议值**，须结合 DVP 首批实际用户量校准，不是代码事实。

| ID | 场景 | 注入方式 | 观测指标 | 通过线（建议值） |
|---|---|---|---|---|
| **S1** | 控制面单接口基线 | 单请求循环打 1 个只读路由（如 `GET /api/domains`），逐步加压 | `platform_http_duration_ms` p50/p95/p99、PG `t_pg`、进程 CPU | p95 < 200ms；**且吞吐随并发不增长（验证串行性）**——若曲线是平的，即证实 R1 |
| **S2** | 控制面并发阶梯 | 并发 1/5/10/25/50 打混合只读路由 | 吞吐、p95、错误率、`pg_stat_activity` 中 `active` 连接数 | 目标并发下错误率 < 0.1%；**记录吞吐饱和点**，该点即「单连接容量」；若饱和点 < 首批用户数，判定不满足上线 |
| **S3** | Run 并发 | 同时创建 N 个 Run（跨多项目），N 从 2 递增到全局上限 | Run 派发延迟（创建→spawn）、并发子进程数、宿主 RSS、`RUN_QUOTA_CONCURRENCY_EXCEEDED` 次数、调度积压深度 | 派发延迟 p95 < 2×`intervalMs`；宿主 RSS 留 ≥ 30% 余量；**验证是否有全局闸门（当前预期无，即 B3 必要）** |
| **S4** | 调度积压 | 预置 500 个待派发 Run，观察排空速率 | `platform_scheduler_tick_claimed` 累计、积压深度曲线 | 实际排空速率 ≈ `batchSize/intervalMs`（验证 4.2 算式）；若显著低于算式，说明 tick 内 PG 调用超拍（验证 M8） |
| **S5** | PG 桥故障注入 | ① 外部 `pg_terminate_backend` 杀控制面连接；② 制造 > 10s 的慢查询触发超时；③ `kill -9` PG worker 线程 | 请求错误码分布（`PG_BRIDGE_DEAD`/`PG_BRIDGE_TIMEOUT`/`PG_TXN_LOST_AFTER_DISCONNECT`）、恢复耗时、事务丢失数 | 恢复 < 5s；**在途事务丢失必须被显式报告而非静默**；恢复后无数据不一致 |
| **S6** | R 执行上限 | 用真实量级 SAS 项目跑 listing，记录 R 阶段耗时分布 | `TIMED_OUT` 率、`OUTPUT_LIMIT` 率、R 进程清理是否干净（`process.json` 残留） | 120s 触发率 < 5%；**每次超时后 R 子进程必须被回收（验证 `taskkill /T /F` 在负载下有效）** |
| **S7** | 进程耦合 | 若 3095/3098 同进程：压知识检索，同时打工作台页面 | 工作台页面响应时间、知识检索吞吐 | 工作台 p95 不受知识负载显著影响（< 1.2 倍）；否则证实 R7 |
| **S8** | 写租约争抢 | 起第二个控制面实例指向同一 PG | 第二实例的 `WRITER_LEASE_HELD` 行为、fence 触发器是否拒绝旧写者写入 | 第二实例**必须被拒**且不产生双写；fence 生效 |
| **S9** | 产物上限 | 生成 > 64MB 与 > 256MB 合计产物 | 错误码、是否留半份产物、磁盘增长 | 显式失败、无半成品、staging 清理干净 |
| **S10** | 回读上限 | 生成 > 10000 单元格的产物并回读 | `TOO_MANY_CELLS` 触发点、实际行列数 | 确认 500 行×20 列即触顶（验证 4.7）；错误码应回显实际计数 |
| **S11** | 长稳浸泡 | 8 小时混合负载（持续 HTTP + 周期性 Run + 调度积压） | RSS 曲线、PG 连接重建次数、`writer_lease` 心跳、审计表增长、慢调用累计 | RSS 增长 < 10%；连接重建不随时间递增（若递增说明有泄漏型慢查询）；无租约丢失 |
| **S12** | 配额拒绝路径 | 触发 `RUN_QUOTA_CONCURRENCY_EXCEEDED` / `RUN_QUOTA_DAILY_EXCEEDED` | 拒绝是否发生在 spawn 之前（子进程数不增） | **必须 spawn 前拒绝**（`service.ts:4610` 已如此设计，需回归确认） |

### 6.3 无环境时的降级验证

| 缺失条件 | 降级方案 | 可验证结论 | 不能替代的 |
|---|---|---|---|
| 无生产级 PG | 本地 PG + 人为注入延迟（`pg_sleep` 包裹或 PG 前面加 tc netem） | 验证 `t_pg` 对吞吐的**线性影响**，即 R1 的机制 | 绝对容量数字 |
| 无压测工具 | Node 脚本 `fetch` 循环 + `Promise.all`（仓库 `scripts/` 已有大量 node 脚本范式） | S1/S2 的串行性验证 | 高并发下的连接风暴 |
| 无多项目并行数据 | 用 `fixtures/` 造 N 个项目 + `--seed` 合成数据（**生产禁 seed**，`api-cli.ts:116-119`） | S3 的进程数增长 | 真实业务分布 |
| 无 8 小时窗口 | 缩短 `scheduler.intervalMs` 与租约 TTL，压缩时间尺度跑 20 分钟 | 积压排空、租约心跳、连接重建累积 | 真实长稳 |
| 无 Windows | Linux 上验证调度/PG/租约语义；**R 执行与 `taskkill` 路径必须在 Windows 补测** | 大部分并发逻辑 | R 链路与进程回收（Windows 专属） |
| 无故障注入工具 | `pg_terminate_backend()` 直接杀连接（PG 内置 SQL，无需工具）；worker 线程崩溃可用 `worker.terminate()` 在测试内模拟（`pg-sync-bridge.ts:134-137` 已暴露 `workerThread` 供测试真杀） | S5 全部 | 网络分区 |
| 无指标导出端点 | 直接读 `Metrics` 的 JSON snapshot（`observability.ts:6`）；或读 `pg.bridge.slow_call` 日志 | S1/S2/S11 的趋势 | 跨实例汇聚 |
| **无法绕过 B1 验证并发** | 用 S2 的**饱和点**作为唯一可信容量数字，**禁止用估算代替** | 有据可依的上线准入 | — |

---

## 7. 结论摘要

**做得好、不构成风险的部分**（评审时不要误改）：

- 单写者租约 + 引擎级 fence：从根上排除双写者（`writer-lease.ts`）
- `FOR UPDATE SKIP LOCKED` 认领：多消费者安全（`pg-platform-store.ts:628-647`）
- 写操作 fail-closed 不重试、事务首错保留、事务中断连显式报丢失：并发写正确性强（`pg-connection.ts:348-380`）
- 配额拒绝发生在 spawn 之前（`service.ts:4610-4625`）
- 租户 RLS + 事务级 `set_config` + 串租户防护（`rls-policies.sql:27`、`tenant-transaction.ts:23-29`）
- 发布包密封校验在每次 launch 前复核（`child-worker.ts:174-177`）
- 指标与 correlation 埋点覆盖充分（`observability.ts`、`http.ts:3293-3297`）

**阻断上线的部分**（按严重度）：

1. **R1 控制面有效并发 = 1**：PG 单连接 + 主线程 `Atomics.wait` 阻塞，任何查询期间整个 HTTP 服务停摆。这是比「调度每拍 1 条」紧得多的约束。
2. **R2 oltp 10s 超时即杀连接**：一次慢查询丢失全部在途事务，并让排队请求以 `PG_BRIDGE_DEAD` 连环失败。
3. **R3 单写者租约拒绝水平扩容**：R1 无法用「加实例」解决。
4. **R4 Run 无全局并发闸门**：进程数可被 per-project 配额 × 项目数顶穿。

**背景常量核实结论**：7 项中 **6 项成立**、1 项（端口）需修正语义——4310 是知识权威服务（`authority-cli`）的部署默认端口，不是 3098 的替代面。另补充两项任务未提但同等关键的上限：产物合计 256MB、stdout 是 **stdout+stderr 合并** 256KB。

**容量数字可信度**：仅 4.2（调度 720 条/小时）由代码常量直接推出，可直接引用。其余全部等压测。第 4.9 节 8 项待测中，**M1（`t_pg` 分布）是解锁所有其他估算的前置**——没有它，任何并发数承诺都是编造。

**建议落地顺序**：B4（调度批量，纯配置，最快）→ B2（oltp 超时，纯配置）→ B3（全局 Run 闸门，局部代码）→ B6（阻塞期观测，局部代码）→ 同时启动 S1/S2 压测取得 `t_pg` 与饱和点 → 用实测饱和点决定 B1 是否必须在上线前完成。**B1 是唯一无法快速完成但决定上限的项，必须尽早决策。**

---

### 附：本报告核实过的文件

`packages/platform-control/src/`：`scheduler.ts`、`http.ts`（服务创建段 3240-3328）、`service.ts`（配额段 4600-4625）、`child-worker.ts`、`config.ts`（并发/配额段）、`observability.ts`、`tenant-transaction.ts`、`writer-lease.ts`、`runs.ts`、`worker.ts`（产物体积段 158-175）、`bootstrap.ts`（调度默认段）、`api-cli.ts`、`recovery/`（目录与 `recovery-epoch` 引用）、`training/arm-comparison-protocol.ts`、`pg/pg-sync-bridge.ts`（全文）、`pg/pg-connection.ts`（200-380）、`pg/pg-connection-worker.mjs`（前 60 行）、`pg/pg-platform-store.ts`（实例化与认领段）、`pg/store/knowledge-training.ts`、`pg/store/clinical-corrections.ts`、`delivery/explicit-decision-store.ts`、`delivery/candidate-authority-reader.ts`、`pg/rls-policies.sql`。
`packages/platform-workbook/src/index.ts`（146 行附近）、`packages/platform-knowledge/src/service.ts`（287 行附近）、`plugins/dm-listing/src/runner.ts`（125-145）、`plugins/dm-listing/src/datasets.ts`（1-25）、`apps/enterprise-workbench/src/`（目录）。
文档用于**定位**（不用于结论）：`AUDIT-HARDCODE-LIMITS-20261225.md`、`docs/AI-TEAM-SYSTEM-BRIEF-20261222.md`、`docs/DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md`、`docs/native-workbench/*`。

未读取：`_原始文件`（不存在）、任何密钥值、`upstream/`。
