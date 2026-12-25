# ec-harness 并发能力与稳定性评估（DVP 首批上线）

- 评估角色：架构师（只读分析，未改代码、未提交）
- 评估日期：2026-12-25
- 评估范围：`dsh-clinical-data-guard/`（插件 + Python 安全内核）、`src/*.js`、`security/*.py`、`.dsh/profiles/clinical/`、`start.ps1`、`runtime/`
- 红线遵守：未读取、未操作任何 `_原始文件`；未读取、未输出任何密钥值；仅只读命令

---

## 0. 基线确认（与任务描述不一致，需先对齐）

任务指定基线为 `feat/arch-remediation-20261217` / HEAD `cdd1c19`。**该分支与提交在本环境中均不存在。**

实际检出状态：

```
当前分支      : trae/agent-f46542c61f30513a
HEAD          : 3374f9f55d7484701de1d8bdd686e382ad96bb14
提交信息      : fix: 移除基于旧设计的 CJK 数字脱敏测试，恢复 test_listing_security 可收集
作者 / 日期   : lihua0103 / 2026-08-25 15:34:09 +0800
浅克隆        : 是（.git/shallow，rev-list --count HEAD = 1）
本地分支      : feat/data-egress-switch-refactor、trae/agent-f46542c61f30513a（同一提交）
远端分支      : origin/feat/data-egress-switch-refactor（origin/HEAD 指向它）
```

`git rev-parse --verify cdd1c19` 返回“需要一个单独的版本”，`feat/arch-remediation-20261217` 在本地与远端 ref 中均不存在。

**结论**：本次评估基于 `3374f9f`（≈ `feat/data-egress-switch-refactor`）与浅克隆可见的完整工作树。仓库仅 1 个提交历史，**无法做变更历史/回归对比分析**。若 DVP 上线基线确为 `cdd1c19`，本报告结论需在新基线重跑第 1、2 节核实；结构性结论（进程模型、队列、超时链）大概率仍适用，但行号会漂移。

---

## 1. 背景数字核实表（任务称“需在代码里核实”）

这是本次评估最先要报告的结论：**任务给出的多数硬编码数字在本仓库中不存在或含义不符**。全部逐条核实如下，未做任何推测性“对号入座”。

| 任务给定 | 代码实际 | 核实结论 |
|---|---|---|
| 调度每拍只处理 1 条 | 仓库内**无调度器**。等价事实：每车道 1 个常驻 worker，`for line in sys.stdin` 串行消费，见 [worker.py](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/worker.py#L256-L273) | **语义近似成立，机制不同**：不是“每拍取 1 条”，是“单进程串行、无批处理、无调度轮次” |
| R 执行 120 秒硬封顶 | 仓库内**无 R 执行路径**（无 Rscript、无 .R、无 exec_r）。唯一的 120 秒是 `HOOK_TIMEOUT_DEFAULT_MS = 120_000`，见 [index.js](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L14) | **不成立**。120s 是出域检查/文本 scrub 的 hook 超时，不是 R 执行 |
| stdout 256KB | 仓库内**无 stdout 体积上限**。`capture_output=True` 全量捕获，见 [code_sandbox.py](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/code_sandbox.py#L182-L192) | **不成立**。`256` 出现处均为**条目数/字符数**：`MAX_ITEMS_PER_OUTPUT = 256`（[listing_plan.py:31](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_plan.py#L31)）、字符串截断 `[:256]` |
| 输出表回读 1 万单元格 | 仓库内**无单元格回读上限** | **不成立**。`10_000` 实际是 `MAX_ARCHIVE_FILES = 10_000`（压缩包成员数上限），见 [path_policy.py:31](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/path_policy.py#L31) |
| 产物 64MB | 仓库内**无 64MB 产物上限** | **不成立**。`64` 实际是 `MAX_OUTPUTS = 64`（输出表个数，且属已退役 IR 车道），见 [listing_plan.py:30](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_plan.py#L30) |
| 训练每臂 20 轮 | 仓库内**无训练/臂/轮次代码** | **不成立**。`20` 实际是 `MAX_SCAN_ROWS_DEFAULT = 20`（表头扫描行数），见 [header_detect.py:30](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/header_detect.py#L30)、[index.js:264](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L264) |
| 控制面 3096、知识服务 3098/4310、工作台 3095 | 仓库内**只有 3080**，且仅监听 `127.0.0.1` | **完全不成立**。见 [cordis.patch.yml:1](file:///workspace/ec-harness-adtngpko/.dsh/profiles/clinical/cordis.patch.yml#L1)（“仅运行主工作台，监听端口为 3080”）、[start.ps1:264](file:///workspace/ec-harness-adtngpko/start.ps1#L264)、README“不启动额外的观察或调试端口” |
| 插件均 inject tools/skills/clinicalKnowledge | 实际为 `inject = ['tools','llm','webServer','systemPrompt']`，见 [index.js:614](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L614) | **不成立**。无 `skills`、无 `clinicalKnowledge` 注入 |

**判断**：上述数字与“控制面/知识服务/工作台多端口 + R 执行 + 训练轮次”的形态，指向的是**另一个代码库或另一条产品线**（多服务化部署 + R 分析 + 模型训练），不是本仓库。本仓库是**单机单用户桌面工作台形态的 DSH 插件**：

- 无数据库（全仓无 postgres/pg/Pool/redis/sqlite 引用）
- 无 HTTP 业务服务（仅 3 个 webServer 端点：manifest、favicon、设置开关）
- 无 R、无训练、无调度器
- 无多服务端口

**这对评估的影响**：第 5 节“存储与连接（PG 连接池/事务边界）”与第 6 节“多租户与多地区”在本基线**不适用**——不是“实现得差”，是“这一层不存在”。我按要求仍给出章节结论，但会明确标注“本仓库无此层”，不做编造。若 DVP 上线的并发与多租户压力来自另一套服务，那套服务不在本次可核实范围内。

---

## 2. 现状与风险清单（按对上线的影响排序）

### P0 —— 上线前必须解决

#### R1　heavy 车道 worker 崩溃后永不自动恢复（最严重）

调用链：

1. `#spawnWorker` 注册 `child.on('exit')` → 调 `#failAll`，见 [index.js:110-116](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L110-L116)
2. `#failAll` 把 `lane.broken = true`、清空并 reject 全部 pending、kill 子进程，**但不重启**，见 [index.js:119-127](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L119-L127)
3. 此后 `request()` 首行判断 `lane.broken` 直接 `reject('security worker unavailable')`，见 [index.js:161-167](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L161-L167)
4. 唯一的重启路径是 `#restartWorker`（[index.js:233-245](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L233-L245)），入口只有两处：请求超时且车道无在飞请求（[index.js:168-175](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L168-L175)）、心跳
5. **心跳只探活 fast 车道**：`const fast = this.lanes.fast;`，见 [index.js:196-221](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L196-L221)（`lanes.heavy` 在 `startHeartbeat` 全函数中一次未被引用）

后果：heavy 车道 worker 一旦进程退出（pandas 读大 SAS 触发 OOM killer、pyreadstat 原生崩溃、子进程拖死父进程），`broken` 永久为 true。**该会话剩余时间内 `clinical_listing_inspect / run_code / publish` 全部失败，用户只能重启工作台。** fast 车道因有 30s×3 心跳尚有自愈（延迟 ≥90s），heavy 车道为零。

#### R2　排队时间计入超时预算 → 第 3 个并发 heavy 请求必超时

`request()` 的定时器在**入队时**启动，而非在 worker 开始处理时，见 [index.js:168-175](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L168-L175)：

```js
const timer = setTimeout(() => { ... reject(timeout) ... }, timeoutMs);
lane.pending.set(requestId, { resolve, reject, timer, probe: ... });
lane.child.stdin.write(...)
```

第 k 个请求的实际可用执行时间为 `D - (k-1)·T`（D 为 Node 超时，T 为单次执行时长）。当 `k·T > D` 即必然超时。以代码可证上限 D=600s、T=300s 计，`floor(600/300)=2`——**第 3 个排队请求注定拿到 `LISTING_TIMEOUT`**。

更坏的是该超时被标记为可重试，见 [clinical-listing-plugin.js:104-111](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/clinical-listing-plugin.js#L104-L111)：`retryable: true`。模型收到可重试会立即重发，队列进一步拉长，形成正反馈。

#### R3　worker stderr 被完全丢弃 → 无法定位任何 Python 侧故障

```js
child.stderr.setEncoding('utf8');
child.stderr.on('data', () => {});   // index.js:105-106
```

见 [index.js:105-106](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L105-L106)。Python 侧的 traceback、依赖告警、pandas 内存告警、OOM 前的异常全部丢弃。用户与运维只能看到 `security worker exited`（[index.js:113-115](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L113-L115)）。当前唯一的 Python 侧结构化诊断是启动预检横幅（[worker.py:243-253](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/worker.py#L243-L253)），运行期故障完全黑盒。

#### R4　worker 重启丢失 run 状态 → publish 必然失败

`_LAST_RUNS` 是 worker 进程内全局字典，见 [listing_code_lane.py:42](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L42)。publish 依赖它重放“最近一次成功 run”（[listing_code_lane.py:328-340](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L328-L340)），缺失即返回 `NO_SUCCESSFUL_RUN`。

触发路径：run_code 成功 → 下一次 publish 前的任一请求超时触发 `#restartWorker`（[index.js:172-174](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L172-L174)）或 worker 崩溃 → `_LAST_RUNS` 清空 → publish 报“请先成功运行转换代码”。用户视角是“我刚跑成功了，怎么又要我跑”。

#### R5　无并发准入 + 无资源上限 → OOM 与级联失败

三层叠在一起：

1. **无队列上限**：`lane.pending` 是无界 `Map`，见 [index.js:39](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L39)、[index.js:176](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L176)
2. **无资源限制**：全仓无 `setrlimit` / `resource` / cgroup 引用（已 grep 确认）；沙箱子进程裸 `subprocess.run`，见 [code_sandbox.py:182-192](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/code_sandbox.py#L182-L192)；子进程内裸 `exec`，见 [sandbox_runner.py:297](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/sandbox_runner.py#L297)
3. **输入上限极宽**：单归档成员 10GB、总量 20GB，见 [path_policy.py:31-36](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/path_policy.py#L31-L36)

后果：一次大 RBQM 归档装载可将 pandas 峰值内存推到宿主上限，OOM killer 随机杀进程（可能是 worker，也可能是宿主的 Node）。而 R1 决定 heavy worker 被 OOM 杀掉后不会自愈。

### P1 —— 上线后短窗口内必须补

#### R6　inspect 缓存无上限、无 TTL、key 缺 scenario

```python
_INSPECTION_CACHE: dict[tuple[str, str], dict[str, Any]] = {}
key = (str(local_data_root), str(project))   # listing_code_lane.py:78
```

见 [listing_code_lane.py:44](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L44)、[listing_code_lane.py:75-88](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L75-L88)。两个问题：内存随项目数单调增长且永不释放；key 不含 `scenario`，同一项目不同场景会命中同一份缓存（`inspect_listing_context` 的 scenario 参数被忽略）。

#### R7　单次 run_code 重复解压与重复全量哈希 2–3 次

一次 `run_listing_code` 的实际调用序列：

| 顺序 | 位置 | 动作 |
|---|---|---|
| 1 | [listing_code_lane.py:189](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L189) → [listing_inspector.py:216](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_inspector.py#L216) | `DatasetCatalog(materialize_archives=True)` **解压** |
| 2 | 同上 220-242 | 逐 dataset `inspect_local_data` 读 schema |
| 3 | [listing_code_lane.py:210](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L210) → [listing_data_catalog.py:183-195](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_data_catalog.py#L183-L195) | 再遍历项目树 + **全文件 SHA-256** |
| 4 | [listing_code_lane.py:213](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L213) | `DatasetCatalog(materialize_archives=True)` **再解压一次** + 再算 SHA-256 |

注：`listing_inspector.py:203` 的注释写“inspect 不解压归档”，但 216 行实际传 `materialize_archives=True`，**注释与实现矛盾**。`_INSPECTION_CACHE` 只让第 1 步在首次之后免掉，第 3、4 步每次 run 都发生。

#### R8　`_LAST_RUNS` 无 TTL + session 键可退化为全局共享

`_LAST_RUNS` 的 key 为 `(session_id, project, scenario)`（[listing_code_lane.py:264](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L264)）。`session_id` 的兜底值在三处都是同一个常量：

- [index.js:331](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L331) `exec.agent?.sessionId ?? config.sessionId ?? 'unknown-session'`
- [clinical-listing-plugin.js:59](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/clinical-listing-plugin.js#L59) 同上
- [worker.py:168](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/worker.py#L168) `context.get("sessionId") or "unknown-session"`

若宿主未提供 `sessionId`（配置缺失、或非标准执行上下文），所有会话退化为同一 key → **A 用户 publish 时可能重放 B 用户最后一次成功的代码**。这在单机单用户下不显形，在多用户/多租户下是数据错配级缺陷。同理 `_INSPECTION_CACHE` 的 key 也缺租户维度。

#### R9　无幂等键，requestId 不可作为幂等标识

`requestId = 'req-' + (++lane.seq)`，见 [index.js:155](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L155)。这是**进程内自增序号**，worker 重启后归零，且不含会话/请求内容摘要。无去重表、无幂等键、无结果复用。

分操作看重复执行后果：

| 操作 | 重复执行后果 | 判定 |
|---|---|---|
| `listing_run_code` | 只读数据 + 内存计算 + 追加审计，产物不落盘 | 天然幂等，可安全重试 |
| `listing_publish` | 重放代码写 staging → `os.replace` 覆盖同名产物（[listing_code_lane.py:286-315](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L286-L315)）；但 `_sweep_stale_transient` 会删 staging 残留（[listing_workflow.py:148-163](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_workflow.py#L148-L163)） | 文件层面幂等，**但无版本残留**，且并发两次 publish 会互相覆盖 |
| `charge_code_run` / `charge_execution` | 审计条目重复计数，`sequence` 虚增（[listing_budget.py:100-115](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_budget.py#L100-L115)） | 非幂等，污染限频观测 |

#### R10　审计写同步 fsync，串行化 worker 且锁超时后降级为无锁

`_append_line` 每写一条执行 `os.write + os.fsync`（[audit_log.py:84-92](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/audit_log.py#L84-L92)），全程持跨进程文件锁，锁等待上限 2s（[audit_log.py:25](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/audit_log.py#L25)）。超时后**跳过锁直接追加**（[audit_log.py:151-157](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/audit_log.py#L151-L157)）——注释的理由是“不能让请求排队”，但在 Windows 上 `O_APPEND` 非原子，该降级路径本身就有覆盖丢记录的可能。

`charge_code_run` 在 run 主路径上同步调用（[listing_code_lane.py:160-162](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L160-L162)），即每次 run 都付一次 fsync 延迟。

#### R11　无优雅关闭：dispose 直接 kill，不 drain 在飞请求

[`index.js:247-252`](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L247-L252) 直接 `child.kill()`。全仓无 SIGTERM 处理、无 drain 逻辑（已 grep 确认，`SIGTERM` 仅出现在 extractor 子进程 kill，[tool-result-guard.js:133](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/tool-result-guard.js#L133)）。任何重启/热更新都硬中断在飞工作，叠加 R4 直接导致 publish 失败。

#### R12　切换数据拦截开关会触发进程重启，中断全部在飞请求

`setEnabled` 在状态变化时回调 `onSwitch`，见 [data-interception-policy.js:47-60](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/data-interception-policy.js#L47-L60)；`index.js` 据此 `ctx.emit('plugin:restart')`，见 [index.js:516-529](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L516-L529)。该开关由未鉴权的 HTTP 端点触发（见 R16）。运维上等于“改配置 = 中断线上会话”。

### P2 —— 可观测性与合规

#### R13　无指标、无追踪、无告警

全仓无 prometheus / otel / statsd 引用。唯一结构化日志是开关变更（[index.js:507-513](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L507-L513)）。运行期关键信号（队列深度、单请求耗时、worker 重启次数、`lane.broken` 状态）**全部不可观测**。

#### R14　审计字段不足以定位“请求 × 条目版本”

两套审计口径不一致：

- 出域审计（[egress_checkpoint.py:822-852](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/egress_checkpoint.py#L822-L852)）：有 `audit_id`、`session_id`/`user_id` 的 `stable_hash`、威胁摘要，**无 requestId**
- 操作审计（[listing_budget.py:100-110](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_budget.py#L100-L110)）：`sessionId` 为**明文**（与出域侧的 hash 口径不一致）、有 `codeFingerprint`、`sequence`，**无 schemaFingerprint、无产物版本、无 requestId**

结论：事后可以回答“谁在什么时候跑过什么代码指纹”，**不能**回答“某份 Excel 是哪一次请求、基于哪个 schema 版本生成的”。对临床交付溯源是实质缺口。

#### R15　产物无版本号，覆盖写，无回滚点

产物路径固定为 `<project>/.clinical-listing/output/<scenario>/`（[listing_code_lane.py:382](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L382)），发布用 `os.replace` 覆盖同名文件（[listing_code_lane.py:286-315](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L286-L315)）。IR 车道的两步改名回滚语义（`listing_workflow.py:208-239`）在代码车道**未被沿用**。重新发布即永久覆盖上一版，无备份、无版本号、无法回到上一版。

#### R16　无认证、无租户边界（单机形态下可接受，对外暴露即不可接受）

- 无认证中间件，全仓无 session/token 校验
- 设置端点仅做 CSRF 防护（`sec-fetch-site` / `origin` 与 `host` 比对），见 [branding.js:297-305](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/branding.js#L297-L305)
- 请求体上限 1024 字节（[branding.js:6](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/branding.js#L6)）
- 仅监听 `127.0.0.1:3080`（[start.ps1:264](file:///workspace/ec-harness-adtngpko/start.ps1#L264)）

R8 的 session 键退化与 R14 的明文 sessionId 在此形态下不显形，但只要改成对外服务就立即成为问题。

#### R17　发布无灰度、无版本标记、回滚靠重启

[`start.ps1:264-307`](file:///workspace/ec-harness-adtngpko/start.ps1#L264-L307) 的流程是：检测 3080 占用 → kill 占用进程 → 全量启动。无灰度、无双跑、无健康检查门禁。插件版本 `1.0.7`（[package.json:3](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/package.json#L3)）仅存在于包元数据，运行期无版本上报，无法从日志判断线上跑的是哪个版本。

#### R18　崩溃残留解压目录最长驻留 6 小时

`_sweep_stale_work_dirs` 只回收 6 小时前的 `_work/listing-*`（[listing_data_catalog.py:23](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_data_catalog.py#L23)、[listing_data_catalog.py:34-53](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_data_catalog.py#L34-L53)）。单次解压可达数十 MB 至 GB 级，崩溃/超时残留会在项目树内累积最多 6 小时。属数据驻留（留存期）与磁盘容量的双重风险。

---

## 3. 八项专题答复

### 3.1 请求与执行模型

**快慢车道**：两条车道，见 [index.js:23-30](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L23-L30)。分流规则在 [`#laneFor`](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L44-L49)：

```js
if (options?.lane === 'heavy') return this.lanes.heavy;
if (options?.lane === 'fast')  return this.lanes.fast;
return HEAVY_OPERATIONS.has(String(payload?.operation ?? '')) ? this.lanes.heavy : this.lanes.fast;
```

`HEAVY_OPERATIONS = {'listing_inspect','listing_run_code','listing_publish'}`（[index.js:15](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L15)）；listing 工具在调用处显式指定 `lane: 'heavy'`（[clinical-listing-plugin.js:102](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/clinical-listing-plugin.js#L102)）。fast 车道承载 `check_llm`、`scrub_text`、`inspect_local_data`、`ping`。

**worker 进程模型**：每车道 1 个常驻 `python -m security.worker`（[index.js:96-100](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L96-L100)），协议为 stdin/stdout 逐行 JSON。**worker 内部单线程串行**：`for line in sys.stdin` 逐行消费、逐行响应（[worker.py:256-273](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/worker.py#L256-L273)），无工作线程池、无线程池、无协程。

**并发上限**（可证）：

| 层 | 上限 | 依据 |
|---|---|---|
| fast 车道 | 1 个在**处理**的请求 | worker.py:256 串行 |
| heavy 车道 | 1 个在**处理**的请求 | worker.py:256 串行 |
| 全系统 | 2 个在处理的请求 | index.js:28-29 每车道 1 进程 |
| 排队 | **无上限** | index.js:39 pending 为无界 Map |

**单请求生命周期**（以 `run_code` 为例）：

```
tool.execute → runtime.request(lane:heavy)  [入队 + 启动超时计时  ← R2]
  → worker stdin 一行 JSON
  → _handle() 路由             worker.py:161-169
  → _inspect_cached()          首次：解压 + 逐 dataset 读 schema
  → _available_dataset_names() 项目树遍历 + 全文件 SHA-256
  → _sandbox_files()           再解压 + 再 SHA-256
  → run_sandbox()              spawn 新 python 子进程（import pandas）
  → exec(compile(code))        受限命名空间执行
  → 聚合信封 → 父层 scrub → 审计 fsync → stdout 一行 JSON
  → catalog.close()            rmtree 解压产物
```

**长任务如何排队**：不排队——是 FIFO 阻塞在单 worker 的 stdin 管道里。前一个未返回，后一个的字节虽已写入管道缓冲，但 worker 不会读取，也不会处理。用户侧表现为“一直转圈”，直到 Node 侧计时器到点拒绝（R2）。

补充：`sandbox_runner` 是**每 job 新建一次进程**（[code_sandbox.py:183](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/code_sandbox.py#L183)），每次都要冷启动 `import pandas / pyreadstat / openpyxl`。无进程复用、无预热池。表头提取同样每次 spawn（[tool-result-guard.js:112-154](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/tool-result-guard.js#L112-L154)）。

### 3.2 背压与排队

**队列实现在哪**：没有队列组件。唯一的“队列”是两个内存结构：

1. Node 侧 `lane.pending`（`Map`），见 [index.js:39](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L39)、[index.js:176](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L176)
2. 操作系统管道缓冲（`child.stdin`）

**满了怎么办**：不会满——`pending` 无界，`stdin.write` 无 `highWaterMark` 检查、无 `drain` 等待（[index.js:177-184](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L177-L184)）。写入失败（EPIPE）走 `#failAll`，即**整车道一起失败**。

**有无丢弃或降级**：无丢弃、无降级、无 429、无 shed、无优先级。唯一的“背压”是超时（R2），而超时发生在排队很久之后，属于**滞后且破坏性**的背压：服务端仍在继续执行那个用户已收到超时的任务，算力被已放弃的请求占满。

**“调度每拍 1 条”带来什么瓶颈**：本仓库的等价事实是“单进程串行”。瓶颈链条：

1. heavy 串行 → 一个 300s 的解析阻塞其后所有用户的全部 listing 操作
2. 阻塞期间新请求仍被接受并入队 → 排队时长线性增长
3. 排队计入超时（R2）→ 第 3 个请求必失败并声明 `retryable` → 重试放大
4. 超时后若车道无其他在飞请求会重启 worker（[index.js:172-174](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L172-L174)）→ `_LAST_RUNS` 清空（R4）→ publish 失败

这四步构成一条确定性故障链：**并发一上来就同时踩中“超时 + 状态丢失”。**

### 3.3 超时 / 重试 / 幂等

**各层超时配置**（全部来自代码常量）：

| 层 | 配置 | 位置 | 可覆盖 |
|---|---|---|---|
| 默认请求 | 30s | [index.js:13](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L13) | `requestTimeoutMs` |
| hook（check_llm / scrub_text / local_metadata） | 120s | [index.js:14](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L14)、[index.js:315-319](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L315-L319) | `hookTimeoutMs` / `EMERALD_HOOK_TIMEOUT_MS` |
| listing inspect | 600s | [clinical-listing-plugin.js:5-9](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/clinical-listing-plugin.js#L5-L9) | `listingTimeoutMs.*` / `EMERALD_LISTING_TIMEOUT_MS` |
| listing run_code | 600s | 同上 | 同上 |
| listing publish | 900s | 同上 | 同上 |
| 沙箱 run | 300s | [listing_code_lane.py:37](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L37) | 内部参数 |
| 沙箱 publish | 600s | [listing_code_lane.py:38](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L38) | 内部参数 |
| 表头提取 | 10s（上限 30s，宽限 2s） | [tool-result-guard.js:27-29](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/tool-result-guard.js#L27-L29) | `extractorTimeoutMs` |
| 审计锁 | 2s | [audit_log.py:25](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/audit_log.py#L25) | — |
| 心跳间隔 / 探测 / 阈值 | 30s / 5s / 3 | [index.js:16-18](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L16-L18) | `heartbeatIntervalMs` 等 |

**超时预算自洽性核查**：Node 600s > 沙箱 300s ✓；Node 900s > 沙箱 600s ✓。但**hook 120s 被用作 fast 车道 `check_llm` 的超时**（[index.js:589](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L589)），而 `check_llm` 要全量扫描完整模型请求（`scanScope: 'full_generate_options'`，[index.js:587](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L587)）。这意味着 fast 车道的单请求可占住 120s，比默认 30s 宽 4 倍——fast 车道实际上也不“快”。

**重试是否会重复写库/重复产生产物**：仓库内**无自动重试机制**。Node 侧没有 retry 循环，超时直接 reject 或返回 `LISTING_TIMEOUT`。重试由调用方（模型/用户）发起。因此：

- 无“系统自动重试导致重复写”的风险
- 但有“**模型看到 retryable 就自动重试**”的风险（R2），且每次重试都重新完整执行（含解压 + 哈希 + spawn），成本全额重付
- `publish` 并发两次会互相覆盖同名产物（R15）

**有无幂等键**：**无**。`requestId` 是进程内自增序号（[index.js:155](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L155)），重启归零，不能作为幂等键。逐操作幂等性见 R9 表格：`run_code` 天然幂等（只读），`publish` 文件层幂等但无版本，审计计数不幂等。

### 3.4 故障隔离与自愈

**心跳**：30s 间隔、5s 探测、3 次失败重启（[index.js:188-224](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L188-L224)）。**但只覆盖 fast 车道**（R1）。心跳在车道有在飞非 probe 请求时直接跳过并清零失败计数（[index.js:206-209](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L206-L209)）——合理（避免忙时误判），但意味着 fast 车道在长请求期间无故障检测。

**重启路径**（仅 2 条）：

| 路径 | 触发 | 覆盖车道 |
|---|---|---|
| 心跳 `#restartWorker` | 3 次失败 / broken 且达阈值 | **仅 fast** |
| 请求超时后 `#restartWorker` | 超时 且 车道无其他在飞请求 | 当前车道（含 heavy） |

heavy 车道的唯一自愈机会是“恰好有一个请求超时且此时无其他在飞请求”。若 heavy 因 OOM 被杀，`exit` 事件走的是 `#failAll`（不重启），**自愈概率为零**。

**单请求失败会不会拖垮进程**：分两层看，结论相反：

- **Python 层做得好**：`worker.py:266-270` 把畸形行/异常收敛为 `SECURITY_UNAVAILABLE` 并继续服务；`_emit` 对编码异常有兜底（[worker.py:54-70](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/worker.py#L54-L70)）；`sandbox_runner` 用 `except BaseException` 收敛一切（[sandbox_runner.py:321-322](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/sandbox_runner.py#L321-L322)）。单请求异常不会杀死 worker。
- **Node 层做得差**：任一请求超时可能触发 `#restartWorker`（R4），**把同车道其他请求一并 reject**（[index.js:236-240](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L236-L240)）；EPIPE 走 `#failAll` 一次性 reject 全车道（[index.js:178-183](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L178-L183)）。**一个请求的问题会波及同车道全部请求。**

对照已有测试 [test_runtime_resilience.py](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/tests/integration/test_runtime_resilience.py)：4 个用例分别覆盖单请求超时、超时后重启、EPIPE 全拒、心跳重启——三个用例的断言本身就是“连带失败”行为（`rejected == 2`、心跳 kill 后 pending 全拒）。**测试固化了当前行为，但没有 heavy 车道自愈的用例。**

**崩溃后状态是否可恢复**：**不可恢复**。进程内状态全部丢失且无持久化：`_LAST_RUNS`（R4）、`_INSPECTION_CACHE`（R6）、`_counters` / `_run_counters`（[listing_budget.py:37](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_budget.py#L37)、[listing_budget.py:80](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_budget.py#L80)）。后者的副作用是**限频可被重启绕过**（重启即清零），审计虽持久但事后才发现异常频次。

### 3.5 存储与连接

**PG 连接池大小与上限**：**本仓库无 PG、无任何数据库**。已全仓 grep `postgres|pg.|Pool|knex|sequelize|sqlite|redis|mongodb|jdbc`，零命中。

**事务边界**：不适用。数据面全部是文件系统 + 进程内存。

**实际存储形态**：

| 用途 | 位置 | 生命周期 | 上限 |
|---|---|---|---|
| 解压工作区 | `<project>/_work/listing-*` | `catalog.close()` 即 rmtree；崩溃残留保留 6h | 单成员 10GB / 总量 20GB（[path_policy.py:31-36](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/path_policy.py#L31-L36)） |
| publish staging | `<系统根>/.cache/tmp/emerald-listing-staging-*` | `finally` 中 rmtree（[listing_code_lane.py:427-428](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L427-L428)） | 无 |
| 产物 | `<project>/.clinical-listing/output/<scenario>/*.xlsx` | 永久，覆盖写 | **无上限、无版本** |
| 审计 | `EMERALD_AUDIT_ROOT` 下 JSONL | 按月轮转 | 10MB × (1+5) / prefix（[audit_log.py:20-21](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/audit_log.py#L20-L21)） |
| 运行态 | worker 进程内存 | 进程生命周期 | **无上限**（R5/R6） |

**大产物存储方式**：publish 阶段由固定 Writer 在 staging 落 Excel（[sandbox_runner.py:198-263](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/sandbox_runner.py#L198-L263)），再 `os.replace` 到产物目录。模型代码不接触文件写出（代码沙箱禁用全部 `to_*`/`save`/`dump`，[code_sandbox.py:56-72](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/code_sandbox.py#L56-L72)）——这条安全设计是好的。但**产物侧无体积上限、无版本、无校验和**。

**并发写冲突处理**：

- 产物：`os.replace` 优先，`PermissionError` 时 2.5s 内指数退避重试（0.1/0.3/0.7/1.4s），仍失败退 `copy2 + unlink`，见 [listing_code_lane.py:286-315](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L286-L315)。这是针对 Windows 文件锁的合理设计。
- 审计：跨平台文件锁 + `O_APPEND` + fsync（[audit_log.py:43-92](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/audit_log.py#L43-L92)），锁超时降级（R10）。
- staging 清扫：`_sweep_stale_transient` 在 publish 前删 `.*-tmp-*` / `.*-backup-*` / `.clinical-listing/staging`（[listing_workflow.py:148-163](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_workflow.py#L148-L163)）。注释理由“worker 串行处理请求……不会误删进行中的运行”是**直接依赖串行假设**的——一旦引入多 worker，这里会变成并发删产物的事故点。这是“并发改造”必须同步改的地方。

**评估**：单机单用户串行下，文件层冲突处理是充分的。它的问题不在于冲突处理，而在于**所有正确性论证都建立在“串行”这个前提上**（`_sweep_stale_transient`、`_LAST_RUNS`、`_counters`），这决定了并发化不能靠加进程数实现。

### 3.6 多租户与多地区

**租户隔离手段**：**无租户概念**。仅有 `sessionId` / `userId` 两个字符串，用于：

1. 审计记录（出域侧 hash、操作侧明文）
2. `_LAST_RUNS` / `_INSPECTION_CACHE` / `_counters` 的 dict key

无认证、无授权、无租户级配额、无租户级数据目录、无跨租户访问检查。隔离强度 = “dict key 恰好不同”，且该前提可退化（R8）。

**跨区部署与数据驻留现状**：

- 部署形态为单机：`127.0.0.1:3080`（[start.ps1:264](file:///workspace/ec-harness-adtngpko/start.ps1#L264)）
- 全部数据留在本机项目目录：解压在项目内 `_work`、产物在项目内 `.clinical-listing/output`、审计在 `.dsh/var/egress_audit`
- 系统临时目录统一收口到 `<系统根>/.cache/tmp`（[path_policy.py:16-28](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/path_policy.py#L16-L28)），明确不写 C 盘用户临时区
- 唯一向外的是模型请求，上游由 `EMERALD_UPSTREAM_BASE` 配置（`.env.china` 中为国内 GLM 端点，`.env` 同为 GLM）

**数据驻留结论**：现状是“数据不出本机，除模型请求外无跨区传输”。这是本项目最扎实的部分——出域检查在 `llm/stream` 前置执行（[index.js:571-605](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L571-L605)），SAS 行级数据与产物内容均不进模型上下文。

**跨区延迟对会话的影响**：本仓库无跨区部署能力，因此**不适用**。若 DVP 要求多地区部署，需要新建的能力（当前完全没有）：

- 会话粘性（`_LAST_RUNS` 在进程内存，多实例部署后 publish 必打不到同一实例 → 必然 `NO_SUCCESSFUL_RUN`）
- 产物集中存储与版本（当前是本地文件）
- 租户级数据目录与隔离
- 跨区审计汇聚

**这一节对 DVP 的结论**：若 DVP 首批上线是**单地区单实例桌面/单机形态**，本节无阻断项。若要求**多租户或多地区**，当前架构不可直接演进——`_LAST_RUNS` 的进程内状态是硬阻断，必须先外置。

### 3.7 可观测性与运维

**日志**：

- Node 侧：仅开关变更写 `ctx.logger.info`（[index.js:507-513](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L507-L513)）
- Python 侧：**stderr 被丢弃**（R3）
- 结构化审计：出域审计 + 操作审计，字段见 R14

**指标**：无。以下关键量全部不可观测：pending 深度、单请求耗时分布、worker 重启次数与原因、`lane.broken` 状态、解压耗时、`_LAST_RUNS` 条目数、`_INSPECTION_CACHE` 条目数、内存峰值。

**追踪**：无。无 requestId 贯穿（`requestId` 仅在单次 request-response 内使用，不写日志、不写审计）。

**告警**：无。

**能否定位到请求与条目版本**：**不能**。具体缺口：

| 问题 | 现状 | 缺什么 |
|---|---|---|
| 某次出域拦截对应哪个会话的哪一轮 | 有 `audit_id` + 时间戳 + session/user hash | 无 requestId、无消息序号，只能靠时间窗猜 |
| 某份 Excel 由哪次 run 生成 | 操作审计有 `codeFingerprint`、`sessionId`、`sequence` | 无产物名/版本/校验和，无法把审计条目与文件对应 |
| 产物对应哪个 schema 版本 | 收据里有 `schemaFingerprint`（[listing_code_lane.py:231](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L231)） | 审计记录里没有，且产物无 sidecar 元数据 |
| worker 为什么重启 | 无记录 | 无重启事件日志（且 stderr 丢弃） |

**运维可用性判断**：出问题时可定位到“哪个会话在什么时候触发了什么安全检查结论”，**无法**定位到“哪个请求、哪个条目版本、为什么 worker 挂了”。对临床数据系统的事后审计，这个粒度不够。

### 3.8 发布与回滚

**变更如何发布**：[`start.ps1`](file:///workspace/ec-harness-adtngpko/start.ps1) 一条命令：校验版本 → 按锁文件装 DSH runtime → 建 `.venv` 装 Python 依赖 → 刷新 pnpm profile → 检测并 kill 3080 占用进程（[start.ps1:264-307](file:///workspace/ec-harness-adtngpko/start.ps1#L264-L307)）→ 启动。

插件以 `link:` 方式挂进 profile（[.dsh/profiles/clinical/package.json](file:///workspace/ec-harness-adtngpko/.dsh/profiles/clinical/package.json)），即**本地源码直连**，无打包、无产物校验。

**能否灰度**：不能。单实例、单端口、单 profile。无灰度、无双跑、无流量切分、无特性开关（唯一的运行期开关是数据拦截，而它切换会重启进程，R12）。

**回滚路径**：

| 层 | 回滚手段 | 评价 |
|---|---|---|
| 代码 | `git revert` + 重跑 `start.ps1` | 可行，但工作树是 `link:`，回滚后必须重启 |
| Python 依赖 | 锁文件 + `requirements.txt` | 可行 |
| 配置 | 环境变量 / `.env` | 可行 |
| **产物** | **无** | R15：产物覆盖写，无版本、无备份，误发布无法回到上一版 |
| 运行态 | 无 | R4：回滚重启丢失 `_LAST_RUNS`，进行中的会话需重跑 |

**结论**：代码与配置可回滚（靠 git + 重启），**产物不可回滚**。对临床交付物这是实质缺口——一旦发布出错版本，只能重跑（而重跑依赖 `_LAST_RUNS` 仍在，重启后即失效）。

---

## 4. 容量模型

### 4.1 假设（显式声明）

| 编号 | 假设 | 依据 / 状态 |
|---|---|---|
| A1 | 单实例、单机、单工作台，2 个 worker 进程 | [cordis.patch.yml:1](file:///workspace/ec-harness-adtngpko/.dsh/profiles/clinical/cordis.patch.yml#L1)、[index.js:28-29](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L28-L29) |
| A2 | 每个 listing 任务 = 1 次 inspect + k 次 run_code + 1 次 publish | 工作流契约（[clinical-listing-plugin.js:174-181](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/clinical-listing-plugin.js#L174-L181)）；**k 待实测**（AI 迭代通常数次） |
| A3 | FIFO，无优先级、无抢占 | [worker.py:256](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/worker.py#L256) 串行 |
| A4 | 单次操作占 worker 时长 T 为**待测** | 无任何基准数据 |
| A5 | 超时从入队起算 | [index.js:168](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L168) |

### 4.2 上界 1：heavy 车道吞吐（代码可证）

```
C_heavy_run  = 1 / T_run
C_heavy_pub  = 1 / T_pub
```

T 的**代码上界**（沙箱硬超时）：`T_run ≤ 300s`、`T_pub ≤ 600s`，见 [listing_code_lane.py:37-38](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L37-L38)。

→ 理论**最小**吞吐（最慢情况）：`run ≥ 12 次/小时`，`publish ≥ 6 次/小时`。

这是下界，不是目标值。真实 T 未知。

### 4.3 上界 2：heavy 车道队列容量（关键结论）

第 k 个请求（FIFO）：
- 排队等待 `W = (k-1)·T`
- 总耗时（含自身执行）`= k·T`
- 超时条件 `k·T > D`，D = Node 超时

```
k_max = floor(D / T)
```

代入代码可证参数（D_run = 600s，[clinical-listing-plugin.js:7](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/clinical-listing-plugin.js#L7)）：

| T_run（待测） | k_max | 说明 |
|---|---|---|
| 300s（撞沙箱上限） | **2** | 第 3 个必超时 |
| 150s | 4 | 第 5 个必超时 |
| 60s | 10 | 第 11 个必超时 |
| 20s | 30 | 第 31 个必超时 |

publish（D_pub = 900s）：`k_max = floor(900 / T_pub)`。

**这是本次评估最重要的可量化结论**：heavy 车道的有效并发容量等于 `floor(D/T)`，**在 T 未实测前，任何并发承诺都是无依据的**。且失败方式是“超时 + 声明可重试”，会诱导重试放大。

### 4.4 上界 3：fast 车道（出域检查）

每次模型调用触发 1 次 `check_llm`（[index.js:582-589](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L582-L589)），超时 120s。设单次耗时 `t_check`（**待测**），并发会话数 N。

M/M/1 近似（仅量级判断，真实分布未知）：稳态排队 `≈ (N-1)·t_check/2`，超时约束：

```
(N-1)·t_check/2 < 120   ⇒   N < 240/t_check + 1
```

| t_check（待测） | N 上界（近似） |
|---|---|
| 0.2s | ≈ 1200 |
| 1s | ≈ 240 |
| 2s | ≈ 120 |
| 5s | ≈ 48 |
| 10s | ≈ 25 |

**放大因素**：`scrub_text` 按 text block 逐个串行消耗 fast 车道。一次列表工具结果若含 B 个文本块，就消耗 B 个串行时隙（[tool-result-guard.js:207-240](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/tool-result-guard.js#L207-L240) 用 `Promise.all` 并发发出，但 worker 串行处理）。B **待测**，若 B=5 则 fast 车道有效容量再降 5 倍。

### 4.5 上界 4：内存（无约束）

- 无 `setrlimit`、无 cgroup、无容器内存限制（已 grep 确认）
- 单请求内存 ≈ pandas 装载数据集峰值
- 输入上限：单成员 ≤ 10GB、总量 ≤ 20GB（[path_policy.py:32-33](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/path_policy.py#L32-L33)）

```
峰值进程数 = 2 (常驻 worker) + 1 (沙箱子进程，heavy 串行故最多 1) + E (extractor 并发数)
```

`E` **无上限**：`runExtractor` 每次 spawn（[tool-result-guard.js:116](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/tool-result-guard.js#L116)），无池化、无信号量控制。

→ **内存容量无法用代码常量给出上界**，只能标注为“受宿主物理内存约束，需实测峰值”。这是一个必须实测才能回答的项。

### 4.6 上界 5：磁盘

| 项 | 单次/单条上限 | 累积上限 |
|---|---|---|
| 解压工作区 | ≤ 20GB | 崩溃残留 × 6h 窗口内所有失败任务 |
| staging | 单份 Excel，未设上限 | 每次 publish 一份，正常即删 |
| 审计 | 10MB / 文件 | 60MB / prefix（1 + 5 归档） |
| 产物 | **未设上限** | 无界（覆盖写，故只保留最新一份/场景） |

### 4.7 容量结论

1. **代码里没有任何并发准入控制**——无队列上限、无信号量、无 429、无 shed、无优先级。系统唯一的背压是超时。
2. **超时背压是滞后且破坏性的**：排队计入超时预算（A5），导致客户端已放弃的请求仍在服务端跑完，算力被浪费，且返回 `retryable: true` 诱导重试。
3. **heavy 车道容量 = floor(D/T)**，D 已知（600s/900s），**T 未知**。因此当前**无法给出任何有依据的并发 SLA**。
4. **内存无上界**，容量由宿主物理内存决定，且 OOM 后 heavy 车道不自愈（R1）。
5. 真实容量数字必须来自压测（第 6 节），代码层面只能给出上界与结构性瓶颈。

### 4.8 待测清单（明确无法从代码推出，禁止编造）

| 编号 | 待测量 | 为什么必须实测 | 建议取法 |
|---|---|---|---|
| M1 | `T_inspect`、`T_run`、`T_pub` 分布（p50/p95/max） | 决定 R2 的 k_max | 第 6 节 S1/S2 |
| M2 | `t_check`（check_llm 单次耗时）随 payload 大小的曲线 | 决定 fast 车道 N 上界 | 第 6 节 S3 |
| M3 | `B`（单次列表结果的 text block 数） | fast 车道放大系数 | 从真实会话收据统计 |
| M4 | `k`（每任务 run_code 迭代次数） | 单任务总耗时 = k·T_run | 从真实会话日志统计 |
| M5 | 单次 run 的内存峰值（按归档规模分档） | 无 rlimit，容量唯一硬约束 | 第 6 节 S4 |
| M6 | 解压耗时与 SHA-256 耗时占比 | R7 的收益量化 | 插桩临时计时（只读，不改生产代码） |
| M7 | worker 冷启动耗时（含 import pandas） | 决定 spawn 成本 | 本地计时 |
| M8 | `_INSPECTION_CACHE` / `_LAST_RUNS` 实际条目增长速率 | 内存泄漏速率 | 长稳测试 S9 |

---

## 5. 稳定性缺口与最小改造建议

改造原则：**不动 security/ 与 src/index.js 的系统流程代码**（项目规则最高优先级）。以下建议区分“需人类评审后实施”与“配置层即可完成”。

### 5.1 上线前必须（阻断级）

| 编号 | 缺口 | 最小改造 | 触及系统代码 | 理由 |
|---|---|---|---|---|
| B1 | R1 heavy 车道无自愈 | 把 `startHeartbeat` 的探活目标从 `lanes.fast` 扩为**两条车道各自独立的探活与重启**。改动点极小：`index.js:196-221` 的 `fast` 改为遍历 `[fast, heavy]`，失败计数按车道独立 | **是**（`src/index.js`） | 不改则 heavy 崩溃后列表功能永久不可用，无法上线 |
| B2 | R2 排队计入超时 | 定时器改为**worker 开始处理时才启动**。协议层需加“开始处理”回执（worker 在 `_handle` 前先 emit 一条 `{requestId, phase:'start'}`），Node 侧收到后才 `setTimeout` | **是**（`src/index.js` + `security/worker.py`） | 不改则并发第 3 个请求必失败 |
| B3 | R3 stderr 丢弃 | `child.stderr.on('data', chunk => …)` 至少落到 `ctx.logger`（脱敏后），保留环形缓冲供故障时 dump | **是**（`src/index.js:106`） | 不改则任何 Python 侧故障无法定位 |
| B4 | R4 重启丢 run 状态 | 最小方案：把 `_LAST_RUNS` 落盘到项目内 `.clinical-listing/state/<session>-<project>-<scenario>.json`（代码 + required 列表，不含数据值），worker 启动时按需加载 | **是**（`security/listing_code_lane.py`） | 不改则“run 成功→publish 失败”随机发生 |
| B5 | R5 无资源上限 | 沙箱子进程加载 `resource.setrlimit`（RLIMIT_AS / RLIMIT_CPU / RLIMIT_FSIZE）；extractor 同样加 | **是**（`security/code_sandbox.py`、`src/tool-result-guard.js`） | 不改则 OOM 随机杀进程，且因 R1 不可恢复 |
| B6 | R15 产物不可回滚 | 发布前把现有产物 rename 为 `*.prev-<ts>`（保留 1 份），新产物写完后删更早的 | **是**（`security/listing_code_lane.py:376-393`） | 临床交付物误发布需可回退 |

**若人类评审不允许在上线前动系统代码**，则必须接受的上线约束（写进上线说明）：

- heavy 车道故障后需人工重启工作台（SOP）
- 单实例并发上限按 `floor(600/T_run)` 保守设定准入，且**只允许单用户单任务并行**
- 运维必须能拿到 worker stderr（临时方案：启动脚本重定向 `2>` 到文件——但 `index.js:106` 已消费 stderr，外部重定向无效，故此项**无临时绕过**）

### 5.2 配置层即可完成（无需改代码，可立即做）

| 编号 | 措施 | 配置项 | 说明 |
|---|---|---|---|
| C1 | 收紧 listing 超时使超时早于沙箱上限暴露 | `EMERALD_LISTING_TIMEOUT_MS`（[index.js:274-282](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/index.js#L274-L282)） | 让“排队超时”更快暴露，避免长时间占用 |
| C2 | 收紧 hook 超时 | `EMERALD_HOOK_TIMEOUT_MS` | fast 车道 120s 过长 |
| C3 | 收紧表头提取超时 | `extractorTimeoutMs`（上限 30s） | 缩小 fast 阻塞 |
| C4 | 收紧表头扫描行数 | `MAX_SCAN_ROWS`（1–200，默认 20） | 减少 extractor 工作量 |
| C5 | 下调 run 迭代上限（仅告警不阻断，但可观测） | `EMERALD_LISTING_MAX_CODE_RUNS`（[listing_budget.py:78](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_budget.py#L78)） | 当前 `charge_code_run` 恒 `allowed=True`，只能作为告警阈值使用 |
| C6 | 数据拦截开关禁用运维路径 | — | 明确 SOP：**不得在会话进行中切换开关**（R12 会重启进程） |

### 5.3 上线后补齐

| 编号 | 缺口 | 建议 | 优先级理由 |
|---|---|---|---|
| P1 | R6 缓存无界 + key 缺 scenario | `_INSPECTION_CACHE` 加 LRU（如 32 条）+ TTL；key 补 `scenario` | 不是立即致命，但长稳必泄漏且会串场景 |
| P2 | R7 重复解压/哈希 | inspect 与 sandbox 共用一次 `DatasetCatalog` 生命周期；`files()` 的 SHA-256 改为按 (size, mtime) 缓存 | 直接决定 T_run，是容量主因 |
| P3 | R8 session 键退化 | 宿主未提供 sessionId 时 fail-closed，而不是兜底 `'unknown-session'` | 单机不显形，多用户即数据错配 |
| P4 | R9 无幂等键 | 引入 `clientRequestId`（调用方生成），worker 侧维护短 TTL 结果表 | 重试放大的根治手段 |
| P5 | R10 审计 fsync 串行 | 审计改为异步队列 + 批量 fsync；锁超时保持 fail-closed 而非降级无锁写 | 当前降级路径有丢记录风险 |
| P6 | R11 无优雅关闭 | `dispose()` 先 drain（等待 pending 归零或超时）再 kill | 影响发布体验 |
| P7 | R13/R14 可观测性 | 结构化事件日志（重启原因、队列深度、T、broken 状态）；requestId 贯穿到审计；操作审计补 `artifactId` + 产物 sha256 | 决定“能不能定位” |
| P8 | R16 无鉴权 | 若维持单机 127.0.0.1 则风险可接受；一旦对外必须加认证与租户维度 | 与部署形态绑定 |
| P9 | R17 无灰度 | 引入版本上报 + 启动自检 + 双端口蓝绿（或先做“先起新实例再切端口”） | 当前回滚需全量重启 |
| P10 | R18 解压残留 6h | 缩短残留窗口；或崩溃时立即清扫 | 数据驻留合规 |

### 5.4 并发化的前提（若 DVP 后续要多实例/多用户）

按当前代码，**不能通过“加 worker 数”提升并发**。必须先把四个串行假设去掉：

1. `_LAST_RUNS`（进程内）→ 外置（文件或 DB）
2. `_INSPECTION_CACHE` / `_counters`（进程内）→ 外置或按实例分片
3. `_sweep_stale_transient` 的“串行不会误删”假设（[listing_workflow.py:148-163](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_workflow.py#L148-L163)）→ 改为按 run id 精确清扫
4. `DatasetRegistry._ALLOWED_DATA_DIRS` 为**类变量**（[sandbox_runner.py:40-50](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/sandbox_runner.py#L40-L50)）→ 若复用进程需改实例级

这四项属于“必须改”，不做则并发改造会引入数据错配而非性能提升。

---

## 6. 压测与故障注入方案

### 6.1 环境要求

| 项 | 要求 | 说明 |
|---|---|---|
| PG 规格 | **不需要** | 本仓库无 DB。若 DVP 另有服务依赖 PG，那部分不在本方案内 |
| 操作系统 | **必须覆盖 Windows** | 文件锁、`os.replace`、进程 kill 语义均不同（代码里多处 Windows 专门逻辑：[listing_code_lane.py:286-315](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/listing_code_lane.py#L286-L315)、[audit_log.py:57-61](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/security/audit_log.py#L57-L61)） |
| Node / Python | Node ≥ 24、Python ≥ 3.10（[start.ps1:104-119](file:///workspace/ec-harness-adtngpko/start.ps1#L104-L119)） | 与生产一致 |
| 数据 | 真实量级的 SAS/XPT（建议 ≥ 3 档：小 <10MB、中 ~100MB、大 ≥ 1GB） | 可用 pyreadstat 合成 xport，不必用真实患者数据 |
| 并发工具 | **首选** Node 脚本直接 `import { SecurityRuntime } from './src/index.js'` 并发发请求 | 复用 [test_runtime_resilience.py:33-44](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/tests/integration/test_runtime_resilience.py#L33-L44) 已验证的 `run_node` 模式；无需额外压测工具 |
| 备选 | Python `asyncio` 直接对 worker stdin 打并发 | 绕开 Node 层，单独测 worker 串行吞吐 |
| 时长 | 功能场景各 ≥ 10 分钟稳态；浸泡 ≥ 8 小时 | 覆盖 6h 解压残留窗口 |
| 监控 | 进程 RSS、句柄数、磁盘、`lane.broken`、pending 深度 | 当前无指标，需外部采样（`/proc`、`psutil`、`Get-Process`） |

### 6.2 场景列表

通过线标注 **（建议值）**，均非代码事实，须结合首批实际上线量校准。

| ID | 场景 | 注入方式 | 观测指标 | 通过线（建议值） |
|---|---|---|---|---|
| **S1** | 单用户基线 | 1 用户完整跑 inspect→N 次 run→publish，3 档数据各 10 次 | T_inspect/T_run/T_pub 的 p50/p95/max、RSS 峰值、解压与哈希耗时占比 | p95 全部 < 对应 Node 超时的 50%（即 run < 300s、publish < 450s）；无超时 |
| **S2** | heavy 并发阶梯 | 并发 2 / 3 / 5 / 10 个 run_code，同一项目与不同项目各一组 | 成功率、`LISTING_TIMEOUT` 次数、排队时长分布、k_max 实测 | 并发 ≤ 2 时成功率 100%；并发出实测 k_max，与 `floor(600/T_run)` 吻合（误差 ±1）；**若 2 并发已出现超时，判定不满足上线** |
| **S3** | fast 车道并发 | 并发 10 / 50 / 100 路 `check_llm`（小/中/大 payload 各一组）+ 100 路 `scrub_text` | `t_check`、超时率、队列深度 | 目标并发下超时率 < 0.1%；得出 N 上界并与 `240/t_check + 1` 对照 |
| **S4** | 大归档内存 | 单次 run 装载 1GB 级 SAS；逐步加大直至失败 | RSS 峰值、沙箱子进程峰值、是否被 OOM kill、失败后 heavy 车道是否恢复 | RSS 峰值留 ≥ 30% 余量；**OOM 后 heavy 车道必须能恢复（验证 B1）** |
| **S5** | heavy worker 崩溃 | 外部 `kill -9` / `TerminateProcess` heavy worker，随后立即发 listing 请求 | 请求结果、是否自动重启、恢复耗时、pending 是否被误拒 | 恢复时间 < 90s；恢复后 listing 可正常执行；**当前预期 FAIL（R1），本场景用于证明 B1 必要** |
| **S6** | fast worker 崩溃 | 同上，杀 fast worker | 同上 | 恢复时间 < 90s（心跳 30s×3）；当前预期 PASS |
| **S7** | 超时链路 | 构造 T > 沙箱超时的任务（死循环或 sleep） | 是否在 300s 终止、Node 侧回执、`_LAST_RUNS` 是否丢失、后续 publish 是否失败 | 沙箱在 300s 内终止且返回结构化 error；**publish 不应因重启而失败（验证 B4）** |
| **S8** | 文件锁竞争 | 用另一个进程持续打开产物 xlsx（模拟 Excel 占用）后 publish | 重试次数、最终成败、耗时 | 在 2.5s 内成功，或给出明确 `LISTING_PUBLISH_FAILED`；不得静默产出半份文件 |
| **S9** | 长稳浸泡 | 8 小时，混合负载（持续 fast 调用 + 周期性 heavy 任务） | RSS 增长曲线、`_INSPECTION_CACHE`/`_LAST_RUNS` 条目数、磁盘增长、解压残留目录数、审计文件数 | RSS 增长 < 10%；缓存条目收敛（当前预期 FAIL，R6）；无解压残留 > 6h |
| **S10** | 审计并发 | 8 进程并发写审计（复用 [test_security.py:392-423](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/tests/unit/test_security.py#L392-L423) 的既有用例思路） | 记录数完整性、锁超时次数 | 零丢记录；锁超时 > 0 时须记录告警（当前降级无锁写，属 R10 风险） |
| **S11** | 开关切换 | 会话进行中调用 `PUT /api/settings/data-interception` | 在飞请求结果、进程是否重启、会话是否可继续 | 在飞请求应被优雅等待或明确拒绝；当前预期 FAIL（R12） |
| **S12** | 磁盘满 | 将项目盘填至阈值以下余量后 publish | 失败文案、是否留下半成品、重试语义 | 失败必须明确且不产出半份产物；staging 必须被清理 |
| **S13** | 多会话键碰撞 | 不提供 sessionId（走 `'unknown-session'` 兜底），两个"会话"交替 run/publish | publish 是否重放错误会话的代码 | 必须拒绝或按会话隔离；**当前预期 FAIL（R8）** |

### 6.3 无环境时的降级验证

| 缺失条件 | 降级方案 | 可验证的结论 |
|---|---|---|
| 无压测平台 | 用 Node 脚本 import `SecurityRuntime`（[test_runtime_resilience.py:33](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/tests/integration/test_runtime_resilience.py#L33) 已证明可行），`Promise.all` 打并发 | S2/S3/S5/S6 全部可做 |
| 无大文件 | `pyreadstat.write_xport` 合成 ≥ 1GB XPT（随机数，不含真实患者数据） | S4 |
| 无 OOM 注入工具 | `ulimit -v`（Linux）或 Job Object（Windows）限制子进程；或用 `resource.setrlimit` 临时验证 B5 方案 | S4 的失败模式 |
| 无 8 小时窗口 | 压缩时间尺度：把 `STALE_WORK_AGE_SECONDS` 通过在测试环境改环境变量/临时分支调小后跑 10 分钟（非生产配置） | S9 的残留回收逻辑 |
| 无 Windows | 只能在 Linux 上验证 Prefork 语义；**Windows 专属路径（文件锁、`os.replace`、跨卷 copy 回退）必须补测**，不能以 Linux 结论代替 | S8/S12 需 Windows |
| 无法构造真实 spec/SAS 项目 | `tests/e2e/run_real_projects.py` 已有真实项目跑法参考；或用 `tests/` 内既有 fixture | S1 |
| 无监控系统 | 外部轮询 `/proc/<pid>/status`（Linux）或 `Get-Process`（Windows）采 RSS/句柄；`ls` 统计剩余目录数 | S9 |

---

## 7. 结论摘要

**能上线的部分**：数据出域的架构设计是扎实的——来源域判定（[planes.js](file:///workspace/ec-harness-adtngpko/dsh-clinical-data-guard/src/planes.js)）、`llm/stream` 前置检查、AST 白名单沙箱、受限 builtins、固定 Writer 落盘、跨进程 `subprocess` 隔离、审计脱敏。这部分不构成并发风险。

**阻断上线的部分**（按严重度）：

1. **heavy 车道故障不可自愈**（R1）——一次 OOM 就让列表功能在整个会话内死亡。这是最该先修的。
2. **排队计入超时**（R2）——并发天然不可用，且失败被标为可重试，会自激。
3. **worker stderr 全丢**（R3）——出问题查不出原因，等于不具备线上运维能力。
4. **重启丢 run 状态**（R4）——用户可见的功能随机失效。
5. **无资源上限**（R5）——容量不可预测，OOM 随机杀进程。

**必须纠正的认知**：任务给出的“调度每拍 1 条、R 执行 120 秒、stdout 256KB、1 万单元格、64MB、20 轮、3096/3098/4310/3095 端口”在本仓库中**均不存在或含义不符**（第 1 节逐条核实）。本仓库是单机单用户、单端口 3080、无数据库、无 R、无训练、无调度器的 DSH 插件形态。**如果 DVP 上线的并发压力来自那套多服务/R/训练的系统，那套代码不在本次可核实范围内，需要单独指定仓库再评。**

**容量数字的可信度**：除“heavy 车道 k_max = floor(D/T)”和“并发处理上限 = 2”这两个由代码常量直接推出的结论外，**所有绝对容量数字都必须等压测（第 6 节）**。第 4.8 节列出 8 项待测，其中 M1（T_run 分布）是解锁其他所有估算的前置。

**建议的落地顺序**：B3（stderr，最小改动、最大收益）→ B1（heavy 心跳）→ B4（run 状态落盘）→ B5（资源上限）→ B2（超时计时点前移，需协议改动，最后做）。前四项都是局部改动，可分批交付、可单独回滚；B2 涉及 Node 与 Python 两侧协议，应单独评审。

---

### 附：本报告核实过的文件清单

`src/index.js`、`src/planes.js`、`src/tool-result-guard.js`、`src/branding.js`、`src/clinical-listing-plugin.js`、`src/data-interception-policy.js`、`security/worker.py`、`security/code_sandbox.py`、`security/sandbox_runner.py`、`security/listing_code_lane.py`、`security/listing_workflow.py`、`security/listing_inspector.py`、`security/listing_data_catalog.py`、`security/listing_budget.py`、`security/audit_log.py`、`security/path_policy.py`、`security/listing_plan.py`、`security/local_data_inspector.py`、`security/header_detect.py`、`security/egress_checkpoint.py`（审计字段段）、`tests/integration/test_runtime_resilience.py`、`tests/unit/test_security.py`（并发段）、`.dsh/profiles/clinical/*`、`runtime/package.json`、`start.ps1`、`README.md`、`dsh-clinical-data-guard/package.json`。

未读取：`_原始文件`（不存在于本工作树，且属禁区）、任何密钥值（`.env` / `.env.china` 仅按键名脱敏查看）。
