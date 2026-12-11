# 验收执行结果 2026-12-10（第二十一次续作会话）

> 执行环境：本机工作区 `D:\project\company\ec-clinical-dsh`，分支 `dev`，HEAD `51e7170`。
> 结果口径按 01 分册：PASS / FAIL / NOT_RUN / BLOCKED / N/A（N/A 须写理由）。
> 本文件只记录**实际执行并取得证据**的结果，未执行的一律 NOT_RUN。

## 阶段 1：15 条 TC-GATE

| 门禁 | 结果 | 证据 |
|---|---|---|
| TC-GATE-01 上游只读 | **PASS** | `check-upstream-readonly.mjs` exit 0（`upstream read-only: clean`，@ da0d984，0.2.3-alpha.4）；`git status --porcelain` 输出 0 行 |
| TC-GATE-02 开发规范 | **PASS** | `check-development-standard.mjs` exit 0；`--self-test` exit 0 |
| TC-GATE-03 全量门禁 | **PASS**（终轮） | `verify-all.cjs` **43/43**，`FAILED:` 段为空，exit 0。此前两次 42/43 分别是本会话修掉的 store 撕裂读竞态与 `access.ts` 误改，详见下方 |
| TC-GATE-04 控制面全量 | **PASS** | 1740 例 / 1739 通过 / 0 失败 / 1 跳过（POSIX process-group，Windows 预期跳过） |
| TC-GATE-05 知识包全量 | **PASS** | 568 例 / 568 通过 / 0 失败（94 个测试文件） |
| TC-GATE-06 五包全量 | **PASS** | runtime 357、identity 73、workbench 410、viz 124（+2 skip）、workbook 9，均 0 失败；workbench build 成功 |
| TC-GATE-07 应用/黄金集/角色卡 | **PASS** | 三脚本均 exit 0（4/4 applications；golden fail 0；role-card PASS） |
| TC-GATE-08 存储合同与夹具隔离 | **部分** | `storage-contract/run.mjs` exit 0（control PASS=23 GAP=3 FAIL=0；knowledge PASS=17 GAP=2 FAIL=0）；`fixture-isolation-check` PASS；**`store-authority-check` exit 1（R2：6 份库 authority 未决，业务裁定 D1）** |
| TC-GATE-09 SDK 验收套件 | **FAIL** | 12 例 10 通过；`09-crash-takeover-resume`（CHILD_PROCESS_NOT_FOUND_FOR_KILL）、`10-truncation-reason`（TransportClosedError）失败 |
| TC-GATE-10 企业 Harness | **FAIL** | 27 工单 11 PASS / 12 PARTIAL / 4 FAIL；`accept-knowledge-roles` exit 0（PASS=10 FAIL=0 BLOCKED=2 NOT_RUN=4） |
| TC-GATE-11 逐包重建（--plan） | **PASS** | 14 步，执行 13，跳过 1（enterprise-workbench 无 build 脚本） |
| TC-GATE-12 冻结清单与 SBOM | **BLOCKED** | `sbom-inventory.mjs` exit 0（39 组件）；`freeze-rc-manifest.cjs` REFUSED（依赖 verify-all 全绿），**且会覆写已审基线文件，未执行生成** |
| TC-GATE-13 登记类检查 | **PASS** | `direct-scripts-registry check` PASS（96/96）；`reason-code-register check` PASS（1238/1238） |
| TC-GATE-14 回执与台账 | **NOT_RUN** | 未逐门禁出 `plan-receipt.mjs` 回执 |
| TC-GATE-15 小应用校验 | **PASS** | `apps/enterprise-workbench/verify.mjs` 10/10 |

**本会话修复的 3 项既有缺陷**（均为验收暴露、已修并复验）：
1. `scripts/storage-contract/rls/fresh-tables.ts` 注释里 `adapters/*/support.ts` 的 `*/` 提前闭合块注释 → esbuild TransformError，两个 sqlite 适配器全崩。改为 `adapters/<backend>/support.ts`。
2. `scripts/storage-contract/rls/registry.mjs` 补登记 14 张表（autonomy_overrides 等，由 autonomy/delivery/recovery/training 等模块新增）。
3. `scripts/storage-contract/rls/registry.test.mjs` 的 `controlTables` 只扫顶层 schema 文件（52 张），漏扫 9 个子目录 schema 文件（14 张）→ 改为显式列出这 9 个文件（不递归，避免带进 artifact_provenance 等懒加载表）。修后自测 10/10。
4. `evidence/wp-03/reason-codes.json` 快照过期（896 条 vs 实际 1238 条）→ `build` 重建，check PASS。

## TC-GATE-09 两条失败（定性：alpha.4 运行时已知行为，非用例产品缺陷）

| 用例 | 现象 | 定性依据 |
|---|---|---|
| 09-crash-takeover-resume | `CHILD_PROCESS_NOT_FOUND_FOR_KILL`（`run-all.mjs:374`） | `killByMarker` 返回空 PID 列表。kill 判据是 `kill-by-marker.ps1:3-4` 的 `Get-CimInstance Win32_Process -Filter "Name='node.exe'"` + `CommandLine -like "*overlay-crash.yml*"`；WMI 查不到进程即判失败。**这是测试的匹配假设**（进程必名 `node.exe`、overlay 必出现在子进程 argv），不是运行租约/崩溃恢复能力有问题。 |
| 10-truncation-reason | `TRANSPORT_CLOSED_DURING_CASE`（`run-all.mjs:499`） | 10 自身 `:402-410` 无 kill、无主动关闭，且 `entry.error ??=` 说明主体未抛错（`finishReason` 已是非 null 非 completed）。真因是 **跨用例串扰**：09 在 `:368-371` 发起的 `longTurn` 只经 `:377` 的 `withTimeout` 竞速、底层 promise 未收口，09 结束后才以 `TransportClosedError`（SDK `lib/index.js:407` `failSubscriptions(... "runtime exited")`）拒绝，被 `:116-124` 的 `unhandledRejection` 捕获后按 `currentCaseEntry` 归到正在跑的 10 上。 |

两条都**不是用例断言失败**（10 的断言错误名会是 `FINISH_REASON_NULL_ON_TRUNCATION` / `TURN_REPORTED_COMPLETED_DESPITE_TINY_MAXTOKENS`）。

**已修复并复验（2026-12-10）**：

| 用例 | 真根因（比初判更精确） | 修法 | 复验证据 |
|---|---|---|---|
| 09 | **`kill-by-marker.ps1` 的编码缺陷**：原文件 UTF-8 无 BOM + 中文注释，Windows PowerShell 5.1 按 ANSI(936) 解码时把注释行末汉字与 `0x0a` 并成双字节，导致 `:3` 的 `Get-CimInstance ... \|` 整行被并进注释，管道只剩 `Where-Object` 无输入 → **`-File` 调用永远返回空**，`killed.length===0` 必中 | 整文件改纯 ASCII；匹配改为命令行含 `--patch` + 绝对 overlay 路径 + 进程名属 `node.exe/node/tsx`；每命中输出 `# MATCH <pid> <name> <commandline>` 诊断行 | 起 `node -e "setTimeout(()=>{},300000)" -- --patch <绝对overlay路径>` 后以 `-File` 方式调脚本 → 输出 `# MATCH 16460 node.exe ...` + 裸 PID `16460`，exit 0；反斜杠路径形态复测命中 `25464 / 35184`；dummy 已清理无残留 |
| 10 | **归因过宽**：错误文本 `runtime exited ... exit code: 0` 里的 `exit code: 0` 说明这是 finally 里 `harness.close()` 的正常 shutdown，不是崩溃；旧代码把用例期间任何迟到拒绝一律翻 FAIL | 迟到拒绝归因加 `bodyCompleted` 判据：只在 `entry.facts` 为空（主体没跑完）时才判 FAIL，主体完成只记 `strayRejection` | `node --check` exit 0 |
| 09 附带 | `longTurn` 底层 promise 未收口，09 结束后才拒绝，会漏到下一用例 | `longTurn.catch(() => {})` 收口，原 promise 仍与 `withTimeout` 竞速，断言语义不变 | `grep -n "catch(() => {})"` → `392: longTurn.catch(() => {})` |

规范门禁 `DEVELOPMENT STANDARD CHECK PASSED` exit 0。**未验证：修后未实跑整个 SDK 套件**（属重门禁，需串行，待全量测试收尾后单独跑）。

## 阶段 1 复跑关键发现（并发 vs 单独）

`verify-all` 里 `@ec-clinical/platform-control` 那 1 条失败可定性为两类不同问题，**其中一条是真缺陷**：

| 用例 | 现象 | 根因 | 性质 |
|---|---|---|---|
| `schema-ladder.test.ts:189`（四进程并发打开同一新库） | `PLATFORM_STORE_IDENTITY_MISMATCH`，child 3 exit 1 | `store.ts:979-980` 的 `identity()` 分两条 `PRAGMA` 各开一个读事务，**无事务快照、无重试**。写入侧 `schema-ladder.ts:151-156` 在单事务内同时写 `application_id` 与 `user_version`，但读侧两次读之间被别的进程 COMMIT 穿过，就读到 `version=0 + id=1162038092` 的撕裂态，`version<1` 命中直接抛错 | **真缺陷（读侧撕裂）** |
| `writer-lease.test.ts:109`（死持有者 owner_dead 接管） | `EPERM` 临时目录清理 | Windows `rmSync` 清理权限 | 环境问题 |

即：`schema-ladder` 那条**不是**并发噪声，是 `identity()` 缺少统一快照的真竞态；并发度越高、负载越重，窗口越容易被踩到（单独跑稳定通过，因为只有单写者）。

**已修复并复验**：`store.ts:961-985` 把 `identity()` 提为模块级 `assertStoreIdentity(db)`，两条 PRAGMA 读包进同一个 `BEGIN`/`COMMIT` 只读事务快照；`db.isTransaction` 为真时不嵌套 `BEGIN`；`BEGIN` 抛错则退化为原无事务读（向后兼容）。三行判断逻辑原文未动。新增 `tests/store-identity-torn-read.test.ts` 6 例（含用两条连接复现撕裂时序的性质验证）。

复验证据：`schema-ladder.test.ts` 6/6 PASS、`store-identity-torn-read.test.ts` 6/6 PASS、`tsc` exit 0、规范门禁 exit 0、压力 5 轮无失败。

**无并发全量终态**：`tests/*.test.ts` 单独跑 → **1740 例 / 1739 通过 / 0 失败 / 1 跳过，exit 0**。证实此前 `verify-all` 的那 1 条失败由「并发噪声 + 上述已修竞态」共同造成。

## TC-GATE-10 四条 FAIL（未修，根因已查明）

| 工单 | 现象 | 根因 |
|---|---|---|
| H04-02 原子整合与干净安装 | `unassigned=112`（判据要求 =0） | 工作树有 112 个未归属文件（对应未提交的 384 个新文件） |
| H04-03 独立 RC 复验 | R0/A15「冻结清单摘要与当前源码不一致」 | 冻结清单是 2026-12-05 快照；源码已前进 12 项（control src 变更、插件版本 0.3.21→0.3.31 等、upstream rc.5→alpha.4） |
| H05-01 限域接 A2/A3 | `PlatformError: accountability 缺失`，pass=0 fail=0 total=0 | 演练脚本自身依赖未就绪 |
| H06-03 安全复核与升级回退 | SBOM 过期 +6 | `evidence/h06-03/sbom.json` 落后当前依赖 |

**共性根因**：验收基线快照（2026-12-05）落后于当前工作树，且工作树有大量未提交文件。重新生成冻结清单需 verify-all 全绿 + 会覆写已审基线，属对外证据变更，需用户裁定。

## TC-GATE-08 的 store-authority R2（业务裁定）

- `evidence/wp-02/store-authorities.json` 中 6 份库的 `authority`/`writable` 为 `null`：
  - control：`control-canonical`、`control-deployment`、`control-startup`、`control-native`
  - knowledge：`knowledge-canonical`、`knowledge-deployment`
- 决策项 **D1**（`store-authorities.json:185-194`）：「哪一份是控制面权威、哪一份是知识权威？」，`blockedUntil` 写「项目负责人（平台负责人）在 WP-02 收口评审时决定」。
- 结论：**必须业务裁定**，不能自行填值。

## 阶段 2：02 接口 API 验收（34 条，首轮已执行）

**执行方式**：本会话新建执行器 `scripts/acceptance-api-02.mjs`（1376 行，唯一新增文件）。它复用 `scripts/lib/run-live/env.mjs:240` 的 `prepareEnvironment()` 起隔离环境，实测起环境成功：知识权威 `127.0.0.1:4310` + 控制面 `3197` 均健康，默认发布指针设为 `ec.dvp 0.3.31`。证据落 `evidence/acceptance-20261210/<用例号>/`，汇总 `results.json` + `REPORT.md`。

**首轮结论分布**：PASS 6 / FAIL 17 / BLOCKED 11 / NOT_RUN 0 / N/A 0。

**首轮结果不可直接采信**——已定位执行器自身判据 bug：

| 问题 | 证据 | 定性 |
|---|---|---|
| `observe()`（`:284-291`）只返回 `{status,code,ok,error}`，**缺 `json`**，所有 `observed.json?.ok` / `health.json?...` 判据恒为 false | `TC-API-K-01/response.json` 实际是 `status:200, bodyDigest:"{\"ok\":true}"`，REPORT 却判 FAIL「响应含 ok:true：false」 | **执行器 bug，假失败** |
| `TC-API-C-04` 判 FAIL（无凭据 50/50 条未返 401） | 控制面以 local-operator 开发双替身装配（`api-cli.ts:159`），无凭据放行属环境模式差异 | 应记 **BLOCKED**（分册 `:255`：前置不满足记 BLOCKED） |
| `TC-API-K-03` 判「空请求体未被拒 11 条」 | 其中 `/audit/export`、`/drafts/list`、`/templates/latest` 是无必填字段的读接口，返 200 合理 | 判据未按「有无必填字段」分流 |
| `TC-API-C-14` 判「并发创建成功 2/2」 | 需确认两次创建是否用同一请求体；不同 name 本就该都成功 | 判据需改为「同一请求体重复提交」 |

**已确认非缺陷的项**（首轮 PASS，判据可信）：`TC-API-K-04` 知识面鉴权正常（证据：`status:401, bodyDigest:"{\"ok\":false,\"error\":\"KNOWLEDGE_AUTH_REQUIRED\"}"`）、`TC-API-K-07` 405/404 正确、`TC-API-C-01` 健康检查、`TC-API-C-03` 缺参与类型错误被拒、`TC-API-C-09` 知识代理与直连一致、`TC-API-C-12` 配额/运维面板/审计导出。

**已知执行器能力缺口（记 BLOCKED，非产品缺陷）**：
- W 面 5 条 + `TC-API-R-02` 共 6 条：`env.mjs` 不拉起工作台宿主 3082，W 面无法发起请求。
- `TC-API-C-16`、`TC-API-W-03`：`env.mjs` 只导出 `stopEnvironment`（按端口同时停两服务），无法构造「单停知识权威/控制面而另一侧存活」的观测点。
- `TC-API-C-05`：本地双替身固定 operator/admin，无法构造九种角色矩阵。
- `TC-API-C-07`、`TC-API-C-11`、`TC-API-K-08`：合成数据链路未建立（工作/运行/绑定前置不足）。

**状态**：已派返工修 `observe()` 与上述判据分流，修后重跑。**重跑前的首轮数字不得作为验收结论上报。**

### 02 分册重跑结果（修 `observe()` 后）

**结论分布：PASS 12 / FAIL 5 / BLOCKED 17 / NOT_RUN 0 / N/A 0**（首轮为 6/17/11，假失败已消）。

**重跑前修复的执行器缺陷**：`observe()` 补 `json`/`text`，并把知识权威 `{ok:false,error}` 的 ALLCAPS 码纳入 `code`。另修 11 处判据：C-04 改记 BLOCKED（环境模式差异，依据 `api-cli.ts:159` + 分册 `:255`）、K-03 按有无必填字段分流、K-05 前置缺口、K-06 偏好路由不按租户取数、K-09 的 400 样例换 `/citations`、K-10 模板放宽上限、C-08/C-13 用真实 workId、C-14 同一请求体并发、C-02 失败分类（5xx/路由缺失/前置缺口分开）、R-01 仅无原因未覆盖才 FAIL；并加 `resetEvidence` 清上一轮证据避免混轮。

**5 条 FAIL 的逐条定性**：

| 用例 | 定性 | 依据 |
|---|---|---|
| TC-API-K-02 | **判据/造数问题**（非产品缺陷） | 36 条状态码不符，全部是执行器构造的请求体不满足各路由必填契约（如 `/binding/bind` 缺字段返 400、`/binding/get` 路径不存在返 404）。属合成数据前置缺口 |
| TC-API-C-02 | **含 1 条真缺陷 + 3 条快照差异 + 18 条前置缺口** | ①真缺陷：`GET /api/projects/:id/profile` = **500 `PLATFORM_OPERATION_FAILED`**（新发现，取证中）；②3 条表三路由在控制面返 `API_ROUTE_NOT_FOUND`（分册表三快照与代码不符，按 `02:184` 应登记后重测）；③18 条为合成数据前置缺口（`PROJECT_NOT_FOUND`、`ISSUE_FILTER_REQUIRED`、`APP_APPROVAL_DIGEST_MISMATCH`、`WORKSPACE_DIRECTORY_INVALID` 等，均为正常业务拒绝）；④19 组无表三取证路由（分册 `:97` 注明以 grep 对账、未给路径） |
| TC-API-C-13 | **真缺陷** | `GET /api/coverage-matrix` = 500（已定位根因，修在途）。另一侧 `GET /api/issues?workId=…` = 200 正常 |
| TC-API-C-14 | **产品能力缺口** | 同一请求体并发创建**各成功 2/2**（期望 1）。`projects.ts:54-65` 与 `works.ts:29-59` 每次 `randomUUID()`，**无幂等键、无重名约束**——产品确实没有幂等保护 |
| TC-API-C-15 | **判据选错场景** | 用不存在的 runId 测冲突类映射 → 得 404 `RUN_NOT_FOUND` 而非 409。409 需用**过期版本号**对已存在的 running 对象构造，执行器场景选错 |

**BLOCKED 17 条的构成**：W 面 5 条 + R-02（`env.mjs` 不拉起工作台 3082）、C-16 与 W-03（`env.mjs` 只导出 `stopEnvironment`，无法单停一侧）、C-05（本地双替身固定 operator/admin）、C-07/C-11/K-08 等合成数据链路未建立、C-04（E2 企业身份未配置）。

**求真结论**：02 分册 34 条里，**确认的产品缺陷/能力缺口是 3 处**（`coverage-matrix` 500、`projects/:id/profile` 500、并发创建无幂等），其余 FAIL/BLOCKED 均为执行器判据、分册快照滞后或造数前置不足。

### 02 分册终轮结果（修复 `this` 丢失缺陷后）

**结论分布：PASS 12 / FAIL 2 / BLOCKED 20 / NOT_RUN 0 / N/A 0。**

**两条 500 的真根因（已修并实测验证）**：不是网络、不是 `fetch`、不是 `knowledgePort`——是**解构类实例的原型方法导致 `this` 丢失**。

| 位置 | 缺陷 |
|---|---|
| `run-data-service.ts:78` | `const coverageFacts = access.coverageFacts` → `coverageFacts(...)` 调用时 `this === undefined`，方法体第一行 `this.call(...)` 立即抛 `TypeError: Cannot read properties of undefined (reading 'call')` |
| `run-data-service.ts:94` | `const projectProfile = access.projectProfile` → 同因 |
| `run-data-service.ts:137` | `const runCitationFacts = access.runCitationFacts` → 同因（同类隐患，一并修） |

**为什么是 2ms 且落 500**：`HttpKnowledgeAccess` 是 class（`access.ts:485`），方法在原型上；解构后调用 `this` 丢失 → 同步抛 `TypeError`，零网络（故 2ms）；message 首字母小写不匹配 `knowledgeCodeOf` 的 `^([A-Z][A-Z0-9_]{3,80})`（`http.ts:241`），`typedErrorCode` 也认不出 → 落 `http.ts:235 return 500` + `:261 PLATFORM_OPERATION_FAILED`。

**修法**：三处改为经实例调用（`access.coverageFacts(...)` / `access.projectProfile(...)` / `access.runCitationFacts(...)`），并加注释说明原因。

**一处返工记录（必须留下）**：我最初误判根因是 `access.ts:563` 的 `fetch` 抛裸 `TypeError`，于是在那里加 `.catch(cause => { throw new Error('KNOWLEDGE_SERVICE_UNAVAILABLE', { cause }) })`。这个改法**破坏了既有测试** `tests/binding-consume-pinned.test.mjs:193`——该测试期望中心不可达时得到 `KNOWLEDGE_BIND_SERVICE_UNAVAILABLE`（带 family/retryable/fallback 结构），而我的统一 `.catch` 把它降级成了泛化的 `KNOWLEDGE_SERVICE_UNAVAILABLE`。**已完全撤销该改动**，knowledge 包测试恢复 **568/568 全过**；撤销后 coverage-matrix 仍返回 **200**，反证 `this` 丢失才是唯一根因。教训：**在底层统一改写错误类型会破坏上层精心设计的错误语义**。

**第二处返工（测试假阴性，同样必须留下）**：两个执行者各自新建了回归测试，我合并时做了**变异测试**（把 `run-data-service.ts` 临时改回解构写法，看测试会不会失败）。结果发现第一个版本的测试**变异后仍然 pass**——因为它注入的类方法体是直接的 `throw new Error('...')`，不读 `this`，所以解构后照样抛对，**对本次真实缺陷是假阴性**。已改为方法体经由 `this.transport.fail` 取值，重做变异测试确认**改回解构时测试正确失败**（`✖ E5：知识服务不可达时覆盖矩阵返回 503 而不是 500`），恢复正确代码后 2/2 通过。**教训：回归测试必须做变异验证，否则不知道自己守住了什么。**

**关键教训**：隔离环境跑的是 `lib/` 编译产物（`env.mjs:166-178` 用 `packages/platform-control/lib/api-cli.js`），**只改 `src/` 不重建 `lib/` 等于没改**。本次改完 `src/` 后重建了两个包（control 1289614 B、knowledge 17025 B，均 00:31）。

**实测验证**：`GET /api/coverage-matrix` 从 `500 / PLATFORM_OPERATION_FAILED / 2ms` 变为 **`200` / `{"pluginIds":[],...,"facts":[]}` / 7ms**；`GET /api/projects/:id/profile` 的 5xx 也归零（C-02 的 basis 已显示「出现 5xx 0 条」）。

**最终 2 条 FAIL 的定性**：
- **TC-API-C-02**：5xx 已 0 条。剩余仅是 3 条分册表三路由在控制面返 `API_ROUTE_NOT_FOUND`（`POST /api/decision-policies`、`GET /api/apps/:app/:ver/models`、`POST /api/knowledge/review/candidates/:id/accept`）——**分册快照写错**，按 `02:184` 应登记后重测，不是产品缺陷。
- **TC-API-C-14**：同一请求体并发创建项目与工作**各成功 2/2**。`projects.ts:54-65`、`works.ts:29-59` 每次 `randomUUID()`，**无幂等键、无重名约束**——**产品能力缺口**，需业务裁定是否补幂等键。

**BLOCKED 20 条**：W 面 5 条 + R-02（不拉起工作台 3082）、C-16/W-03（不能单停一侧）、C-05（本地双替身）、C-07/C-11/K-08 等造数前置不足、C-04（E2 企业身份未配置）。

### TC-SED-51 / TC-NFR-01 检索基准：3 万条 × 3 轮 PASS

新建 `packages/platform-knowledge/scripts/knowledge-retrieval-benchmark.mjs`（580 行，补建了原缺失的脚本）。**实测 30000 条 × 3 轮**：

| 度量 | 命中 | 未命中 |
|---|---|---|
| p50 | 14.47 ms | 0.512 ms |
| p95 | 24.197 ms | 1.418 ms |
| 样本数 | 60 | 24 |

召回 **1**、排序 **1**、唯一 top1 **1**、零结果率 **1**、`repeats` **3**、`consistent` **true**、`dataset.records` **30000**、`summary.status` **PASS**。

报告字段完整覆盖 TC-NFR-01 的七项要求：命中/未命中分报、数据分布、版本、硬件（i7-1165G7 / 8 核 / 34GB）、编码（UTF-8 + NFKC）、并发（SERIAL）、冷热缓存、重复次数。

**两处 `UNKNOWN`（有正当理由，不补零）**：
- `retrievalEntry.snapshotPath`：`readPinned`/`searchPinned` 未测——逐条解码 3 万条快照单次约 10s，不属 NFR-01 的 FTS5 口径。
- `cache.osPageCacheCold`：进程内无法清空 OS 页缓存，冷只指首轮未预热。

**`consistent` 口径裁定（本会话）**：各轮阈值/召回/排序/零结果/top1 相同即 `consistent: true`；**墙钟分位数波动单列 `timingStable`/`deltas`，不参与 PASS/FAIL**。理由：忙碌机器上墙钟波动会随机判 FAIL，那是对环境的度量而非对产品的度量。

## 阶段 3–7：可执行性已取证，执行受限

### 04 真实项目端到端（40 条）

**分类（合计 40）**：有现成脚本 6 条 / **需真实模型调用 26 条** / 需人工判定 8 条 / 设计性前置不足 0 条。

- `scripts/run-live-scenarios.mjs` 只覆盖 **6 个场景**（S1 发起并观察、S2 并发被拒、S3 中途取消、S4 控制面重启、S5 产物/发现/事件接口、S6 终态后再发起），判据**只有退出码**（`scripts/lib/run-live/report.mjs:5-11`：全 PASS 为 0，否则 1），**无逐条 TC 断言**。
- TC-AGT 12 条里只有 1 条（TC-AGT-01，脚本 `verify-knowledge-golden.mjs`）可脚本化；**其余 11 条判据必须取自真实运行记录**（工具调用日志、对话、引用卡片、合著成本）。分册标「确定性」**不等于不需要模型**——TC-AGT-03/04/05/07/10/12 虽标确定性，判据仍取自真实运行记录。
- L-01、L-02 两条已知局限**仍成立**：S1 判据只要求「进入 RUNNING 或终态」、不校验 COMPLETED，故 L-01 无法被脚本暴露；S6 仍把 2xx 视为唯一 PASS、无 409 豁免，故 L-02 仍成立。

**结论**：34 条（26 需真实模型 + 8 需人工判定）在当前条件下记 **BLOCKED**（分册 `:193` 明确「E2 未就绪记 BLOCKED 不得记 FAIL」）。

### 05 WebUI 页面（50 条）

**分册与实际不符**（计划文档滞后，非产品缺陷）：

| 项 | 分册写的 | 代码实际 | 证据 |
|---|---|---|---|
| 页面数 | 7 个键控页 | **12 页** | `view-state.ts:76` `LINKABLE_PAGES` 12 项；`sidebar-nav.tsx:30-41` 11 项 + 栏底 settings = 12 |
| 侧栏项数 | 6 项 + 平台设置 | 11 项 + 栏底设置 = 12 | `sidebar-nav.tsx:363-365` |
| 引用行号 | — | 全部偏移 | 分册 `:31` 引 `view-state.ts:81/94` → 实际 `83/93`；`i18n.ts:401-407` → `590-597`；`sidebar-nav.tsx:35-42` → `30-41` |

**可执行性分类（合计 50）**：单页内完成 28 条 / 单页为主终点跳页 2 条 / 必须跨页或环境级 20 条。

**三类前置全部缺夹具**：
- **权限逐角色**（TC-UI-16/31/42/43/44/45/49，7 条）：需无权员工、两个测试员工、至少三种岗位、五种角色多套身份凭据。现有脚本 grep `employeeId|identity|DSH_IDENTITY` **零命中**，`ui-live-verify.mjs:48` 只设 `PLATFORM_WORKBENCH_CONTROL_URL`——多身份无任何现成夹具。
- **数据逐隔离**（TC-UI-16/31/42/44）：需两租户/两员工各自可见数据 + 改 hash 验证越界；分册未给造数脚本。
- **表单逐校验**（TC-UI-09~14，6 条）：需四种错误输入、草稿持久化、连点去重、有/无默认发布的应用、重复项目编号。

**ui-live-verify 实况**：`--stage` 只有 `probe` 与 `run`（缺省 `all`），且 **`run` 与 `all` 行为相同**（`ui-live-verify.mjs:142` 只有 `probe` 一个分支）。脚本内**无 4310**，知识权威须外部先起。被测对象是**上游 web 外壳加载 platform-workbench bundle**，不是 `apps/enterprise-workbench`（后者独立静态应用、无构建）。

**结论**：分册硬约束「必须以真实浏览器操作为准、不得替代人工逐页走查」，三类前置夹具均缺。**本会话未做真实浏览器走查，50 条全部 NOT_RUN**，不冒充已验。

### 03 知识沉淀（59 条）

分类（合计 59）：只要知识权威在跑 30 条 / 需控制面配合 18 条 / 需造合成数据 7 条 / 边界内拿不到 4 条（TC-SED-07 工具不存在、TC-SED-04 `captureFromProjection` 无 HTTP 路由、TC-SED-33 需 3082、TC-SED-58 无 lease 路由）。确定性 57 / 统计 2（TC-SED-27、TC-SED-51）。

**额外限制**：K 面无 search 路由，检索只能走 `/binding/read`（`http.ts:412` → `service.ts:1168 readPinned` 按 runId 解析绑定），故 TC-SED-45/47/48/50 必须先有 Run。

**硬阻断**：TC-SED-51 点名的 `knowledge-retrieval-benchmark.mjs` 全仓不存在（本会话已派 coder 补建）。

### 06 非功能安全与隔离（24 条）

分类（合计 24）：可自动 21 条 / 需外部前置 1 条（TC-NFR-05：NTFS ACL + Job Object + 出站白名单须管理员在 E2 主机配置）/ 只能人工 2 条（TC-NFR-14 放行裁定、TC-NFR-24 审阅时长需真实审阅者）。

两个点名脚本均存在：`cross-region-barrier-drill.mjs`（12047 B）、`drill-backup-restore.cjs`（21721 B）。**硬约束**：同一条用例重复三次、三次一致方可 PASS（`:32`），三次须给不同 `--evidence` 目录，两脚本不得并行（`:138`）。两脚本均自述不覆盖真实环境（XL `notCovered` 明写真实区域/网络分区/容器隔离未覆盖；BR 自述真实备份恢复演练 NOT_RUN）。

**TC-NFR-13 跨区驻留屏障：PASS（限合成范围）**

三次运行均 exit 0，末行结论**逐字一致**：`[WP-21] 结果: PASS (passed=12 failed=0 total=12)`。证据规范化比对（剔除 `generatedAt`）后 `run1==run2==run3` 为 true。12 条断言全通过（id：serve、serve-outbound-approved、forward-revocation、delayed-broadcast、check-unavailable、not-approved、path-closed、target-no-right、policy-version-mismatch、log-invalid-seq-gap、reverse-order、reproducible-decision）。证据在 `evidence/acceptance-20261210/TC-NFR-13/run1|run2|run3/`（各含 `drill-summary.json` 21810 B + `drill-timeline.ndjson` 9019 B）。

**限定说明（不得省略）**：脚本自述 `notCovered` = `["真实区域环境（本演练仅用合成 region-a / region-b）","网络分区实测（广播延迟以权威水位差模拟）","ISO-02 容器 / 虚拟机隔离评估","真实授权系统联动"]`。故本 PASS **仅证明合成 region-a/b 下的行为一致性**，不能作为上述四项的覆盖证明。

## 本会话新发现的第二个产品缺陷：`/api/coverage-matrix` 返回 500

| 项 | 事实 | 证据 |
|---|---|---|
| 现象 | `GET /api/coverage-matrix` 返回 500 `PLATFORM_OPERATION_FAILED` | `evidence/acceptance-20261210/TC-API-C-13/response.json` |
| 该路由是否要求参数 | **否**。`http.ts:1141` 分支只判 `segments[1]==='coverage-matrix' && length===2 && GET`，直接 `:1142` 调 `service.coverageMatrix(principal)`，不读任何 query 参数 | `packages/platform-control/src/http.ts:1141-1142` |
| 500 的抛出条件 | 只有「非 `PlatformError/AuthorizationError/RunError`、无字符串 `code`、消息不以 ALLCAPS 码开头」的**裸异常**才落 500 兜底 | `http.ts:210-235`、`:252-261` |
| 正常拒绝长什么样 | `ISSUE_FILTER_REQUIRED` 走 `run-data-service.ts:128` → `http.ts:224` 正则 `_REQUIRED$` → 400 | 同文件确有正确范式 |
| 设计意图反证 | `tests/http-run-data-wiring.test.ts:97-102` 断言「未装配知识面时必须 503 `KNOWLEDGE_SERVICE_UNAVAILABLE`」 | 说明 500 不符合设计 |
| 最可能根因 | `packages/platform-knowledge/src/access.ts:563` 的 `fetch` 失败抛 `TypeError('fetch failed')`——无 code、非 ALLCAPS，正好落 500 兜底（与 `elapsedMs:2` 的立即失败一致） | 静态判定；具体异常类需带堆栈复现才能定死 |

**定性**：**产品缺陷**（错误映射不符 TC-API-C-15「未知错误不得静默返回 500」）。**诚实边界**：`http.ts:1950-1951` 的唯一兜底 catch 不记录 error 的任何信息，故具体异常类型无法仅凭静态阅读确定。

**处置**：已派修——①`http.ts:1950-1951` 的 catch 记录 `error.name/message/stack`（当前完全丢失，导致无法诊断）；②`access.ts:563` 的 `fetch` 外包 try/catch，失败抛 `PlatformError('KNOWLEDGE_SERVICE_UNAVAILABLE')` 使其映射 503；③补「知识服务不可达→503」测试（现有只覆盖「未装配→503」）。

## 06 分册逐条执行结果

判定口径（06 `:32-38`）：确定性判据需**三次一致**；拒绝类必须同时有「请求已发出」+「被拒回执」两侧证据；覆盖率类分母不可枚举时记 NOT_RUN；证据目录缺失即 NOT_RUN。

| 用例 | 结果 | 依据 |
|---|---|---|
| TC-NFR-01 检索基准报告完整性 | **BLOCKED** | 点名的基准脚本全仓不存在（本会话已派 coder 补建），且需 3 万条合成记录 |
| TC-NFR-02 工作台响应与冷启动 | **NOT_RUN** | 需浏览器与三进程计时；Web 3082 未起 |
| TC-NFR-03 公平调度与背压 | **BLOCKED** | 需两测试租户 + 配额公平调度配置，无造数夹具 |
| TC-NFR-04 上下文预算与成本计量 | **BLOCKED** | 需角色与场景成本上限已配置；已用 tokens 在队形链无来源（本会话已确认的限制） |
| TC-NFR-05 执行域隔离组合 | **BLOCKED** | 需管理员在 E2 主机配 NTFS ACL + Job Object + 出站白名单，仓库内不可脚本化 |
| TC-NFR-06 最小权限与委托核验 | **BLOCKED** | 需发起人/数字角色/工具面三类主体，当前 local-operator 双替身不足 |
| TC-NFR-07 凭据与令牌不泄露 | **PARTIAL** | 前置「已跑过含登录与派发的完整流程」未满足（无真实派发）；无日志即扫描无意义，不记 PASS |
| TC-NFR-08 审计与可观测 | **BLOCKED** | 需含自主决定/撤回传播/自动处置的运行，前置不足 |
| TC-NFR-09 受试者级数据防护 | **BLOCKED** | 需可写工作目录 + 知识正文入口；控制面不持有正文（已确认限制），FAL-11 只能检 `finalResponse` |
| TC-NFR-10 代理主体不得签署须人担责项 | **BLOCKED** | 需具名签署与机器回执两条通道可用，前置不足 |
| TC-NFR-11 租户隔离同名对象负测 | **BLOCKED** | 需两测试租户各自绑定身份域，无多租户夹具 |
| TC-NFR-12 文件与工作空间边界 | **BLOCKED** | 需已登记工作目录清单 |
| TC-NFR-13 跨区驻留屏障 | **PASS（限合成范围）** | 见下节 |
| TC-NFR-14 开放准入前置 | **NOT_RUN** | 分册 `:146` 明确需真实多人/真实租户的判定记 NOT_RUN，不得自行操作真实环境 |
| TC-NFR-15 撤权即时生效 | **BLOCKED** | 需项目成员/运行中发起人/历史绑定三类样本 |
| TC-NFR-16 服务身份与命令合同 | **BLOCKED** | 需双向服务身份已配置 |
| TC-NFR-17 创建运行不依赖远程同步调用 | **BLOCKED** | 需知识服务可注入延迟与断开（属停服类，须排最后一批） |
| TC-NFR-18 单一写者 | **BLOCKED** | 重复权威副本清单未出；且 R2 六份库 authority 未决（业务裁定 D1） |
| TC-NFR-19 备份恢复与不丢新事实 | **PARTIAL**（脚本已跑，见下） | 脚本自述真实环境备份恢复 NOT_RUN，RPO/RTO 只能记 NOT_RUN || TC-NFR-20 未知退出与恢复栅栏 | **BLOCKED** | 需构造运行处于未知退出状态，属停服重启类 |
| TC-NFR-21 撤回传播 | **BLOCKED** | 需知识/模板/模型各一条处于在用状态 |
| TC-NFR-22 来源可复现 | **BLOCKED** | 需已产出候选工件及来源清单 |
| TC-NFR-23 多语言覆盖 | **NOT_RUN** | 覆盖率类，分母需「新增界面文案清单已导出」，该清单不存在，按 `:35` 记 NOT_RUN |
| TC-NFR-24 不伪造与人工介入质量 | **NOT_RUN** | 需真实审阅者裁决记录（一次通过率、审阅时长、抽检误判率），只能人工 |

**统计**：PASS 1（限合成范围）/ PARTIAL 2 / BLOCKED 15 / NOT_RUN 6。

**共性根因**：24 条里 21 条技术上可自动，但**绝大多数前置是「需要造合成数据 + 多身份/多租户夹具」**，而验收计划只给了口径、没给造数脚本；现有 `scripts/` 里也没有任何多身份夹具（`ui-live-verify.mjs:48` 只设 `PLATFORM_WORKBENCH_CONTROL_URL`）。这不是产品缺陷，是**验收基础设施缺口**，需单独立项补齐后才能真跑。

### TC-NFR-19 备份恢复演练：脚本层 17/17 PASS（三次断言结论一致）

三次运行各 **17 条断言全过、0 失败**，`summary.json` 三轮结构一致：`{"ok":true,"steps":17,"passed":17,"failed":[],"auditEvents":2,"artifactFiles":2}`。证据在 `evidence/acceptance-20261210/TC-NFR-19/run1|run2|run3/`（各含 `summary.json` 297 B + `timeline.ndjson` 4244 B + `audit.ndjson` 317 B）。

**一处必须先纠正的事实**：我先前写的「三轮 `storeDigest` 完全相同」**是错的**。实际三次 digest 互不相同：
- run1 `59a8fa18e52cf75318a62aca9bd0245141b3f38d78b24f22be31ecbb4b653b71`
- run2 `fc850f4f…`
- run3 `5791cb61…`
（`storeBytes` 恒为 765952）

**`storeDigest` 跨轮不同的根因已查清：预期行为，不是脚本缺陷。** `storeDigest` 是对 `VACUUM INTO` 产出的 **SQLite 文件整体字节**做 sha256（算法在 `packages/platform-control/src/backup.ts:161-172`：`db.exec("VACUUM INTO ...")` → `readFile(target)` → `sha256(storeData)`；脚本 `drill-backup-restore.cjs:233` 只读取清单里的值）。库里含 `randomUUID`（`store.ts:2517` `claimToken = randomUUID()`）与恢复栅栏的运行时时间戳（`recovery/epoch-fence.ts:175`），写入页后使**结构相同、内容块不同** → 长度不变（765952）而 sha256 变。

**正确用法**：该字段**只在单轮内**比对（`07` 断言正是"本次恢复落盘的 store 重算摘要 == 本次备份清单里的摘要"，`drill-backup-restore.cjs:289-291`），**不能**用作跨轮"摘要一致"判据。跨轮一致性应看：①剔除时间戳与临时路径后的 timeline（已确认三次 `IDENTICAL`）；②逻辑行核对（`09` 步骤 `JSON.stringify(restoredRows) === JSON.stringify(originalRows)`，三次均 PASS）。

timeline 剔除时间戳与临时路径后三次 `IDENTICAL`。

三个关键断言的实测结论：
- **条数一致**：PASS。`09 恢复库数据行与原始逐项相等 — {"works":1,"runs":2}`
- **摘要一致**：PASS。`07 {"restoredDigest":"…","manifestDigest":"…"}` 两者相同；`08 恢复产物字节逐项一致`。**注意**：这里比的是同一次运行内「恢复后 digest == manifest 里记录的 digest」，不是跨三次比较，所以 digest 跨轮不同不影响该断言成立。
- **审计锚点重设**：**待裁定**。脚本与证据里**没有** `anchor`/「锚点」字段。对应能力是恢复代次栅栏 `09b-a {"fenceBeforeEpoch":0,"authorityEpoch":1,"kind":"RECOVERY","fromEpoch":0,"toEpoch":1,"supersededRunIds":["run-002"]}` 加 09b-b~f（旧 outbox 转 DEAD、许可转 REVOKED、旧回执 RECONCILE_ONLY、代次倒退 RECOVERY_EPOCH_REGRESSED、旧命令不可 claim、同代次幂等零计数），全部 PASS。**「代次栅栏」是否等同分册说的「审计锚点重设」，需业务裁定。**

其中一条值得单列：`[D27] 05 篡改备份恢复被阻止且目标不落盘 — {"blocked":true,"code":"BACKUP_VERIFY_FAILED","targetExists":false}`——**篡改备份被拒且目标未落盘**，双侧证据齐备，符合 06 `:37` 的拒绝类判定要求。

**RPO/RTO**：脚本、日志、evidence 三处均无该字段（`BR:24` 明写真实目标环境演练 NOT_RUN）→ **NOT_RUN**。

**该用例结论**：**PARTIAL**——脚本层 17/17 通过且三次断言结论一致，但 ①真实环境备份恢复与 ②RPO/RTO 未覆盖，③「审计锚点重设」是否等同「代次栅栏」待裁定。

### 07 需求追溯

判定口径（`:112-114`）：不满足六条准入的工作包其用例记 **BLOCKED**，**不记 FAIL、不计入通过率**，单独列「未准入工作包数」作为交付风险。R03/R06/R10/R11 的需求绑定须执行时回填，**回填前不得记 PASS**。

**21 包准入核查结果**：满足六条 **3**（WP-05、07、19）/ 不满足 **7**（WP-12、13、14、16、18、20、21）/ 无法判定 **11**。

（早期版本记为「满足 5 / 不满足 5」，复核后下调为 3/7——原因见下方「只被测试引用的 wiring 模块」。）

**不满足的 7 包（均缺第④条「已接线到接口/调度/工作台」）**：

| 包 | 缺口 | 证据 |
|---|---|---|
| WP-12 | 学习分诊只有模块，无路由无消费方 | `platform-knowledge/src/triage/learning-triage.ts` 仅经 `index.ts:8` 导出；`platform-control/src` 内 grep `triage` **零命中** |
| WP-13 | **部分**：召回影响面与问题台账链只有测试，无生产路由 | `recall-wiring.ts`/`ledger-wiring.ts` 只在各自 `tests/*.test.ts` 被 import；`src` 内零引用。同包交付包撤回走另一条真实路径（`http.ts:1559-1560` `withdrawDeliveryPackage`、`service.ts:2743` `deliverDeliveryPackage`），故是「部分未接线」而非全缺 |
| WP-14 | 九数据端点部分接线 | `http.ts` 中 `plan-reassign` 命中 0；客户端 `platform-workbench/src/api.ts` 有 115 个 `call(` 调用，端点未对齐 |
| WP-16 | 无 PostgreSQL 适配器 | `scripts/storage-contract/adapters/` 只有 control/control-sqlite/knowledge/knowledge-sqlite |
| WP-18 | **部分**：发布/晋升链只有测试 | `release-wiring.ts`、`promotion-wiring.ts` 只在各自测试出现；`createReleaseService`/`createPromotionService` 在 `src` 内零命中 |
| WP-20 | 公平队列零引用 | `platform-runtime/src/delivery/fair-queue.ts` 只被同目录 `index.ts:6` 转导出；`platform-control/src` 内 grep **零命中**（另两条命中是 `node_modules` 依赖副本，非调用） |
| WP-21 | 跨区屏障零外部 import | `platform-knowledge/src/residency/cross-region-barrier.ts` 全 `packages/` 内仅被自身引用 |

**只被测试引用的 wiring 模块（本轮新发现，也是下调原因）**：`recall-wiring.ts`、`release-wiring.ts`、`promotion-wiring.ts`、`ledger-wiring.ts` 四个模块**只在各自 `tests/*.test.ts` 被 import 和调用，`src` 内无生产引用**，`http.ts`/`service.ts` 都没有它们。对照：`audit-wiring`、`change-report-wiring`、`spot-check-wiring`、`readiness-wiring`、`role-evaluation-wiring`、`delivery-facts-wiring`、`handoff-wiring` 均在 `http.ts:28-41` 被 import；`training-wiring` 在 `http.ts`、`api-cli.ts`、`cordis.ts` 三处被 import。**这是「有模块 + 有测试 ≠ 已接线」的又一批实例。**

**FAL-03/04/09 三模块确认已在生产路径（不悬空）**：
- `no-progress-wiring`：`service.ts:65-69` import，调用点 `:7181` 建 tracker、`:7185` `tracker.observe(...)`，按 `verdict.stop` 判 `NO_PROGRESS:*` 失败。
- `budget-degrade-wiring`：`formation-service.ts:17` import，调用 `:224-225` 落 `FORMATION_BUDGET_EXHAUSTED` 审计并停步骤；该 service 由 `service.ts:1026` 装配。
- `injection-scan-wiring`：`handoff-service.ts:15` import，调用 `:154/:185/:190/:209`；经 `wiring/handoff-wiring.ts:8` 装配、`http.ts:36` 引入。

**第⑤条口径裁定（分册未定义，由本会话据证据裁定）**：分册 `:117` 的「工作台对应面板已接客户端并完成构建」对**无工作台界面**的包（WP-01/02/03/10/11/12/15/16/17/20/21 共 11 个）如何适用，分册未定义。本会话按以下口径判定，理由写明以免被误读为放宽：

- 若该包的能力通过**已挂载的面板**对外可见（如 WP-13 的全局停止 → `GlobalStopPanel:5755/5775`、WP-10 的覆盖矩阵 → `CoverageMatrixPage:5909`），则第⑤条**满足**。
- 若该包是**纯后端/存储/运行时内核**能力、本就不该有面板（如 WP-16 存储合同适配器、WP-20 公平队列内核、WP-21 跨区屏障），则第⑤条**不适用（N/A）**，改由第④条「已接线到接口/调度」判定——**这正是上面 5 包不满足的真正原因**。
- 已证面板挂载点（`WorkbenchPage.tsx`）：`:3940` FormationPanel、`:3941` PlanActivityPanel、`:3942` WorkUsagePanel、`:3945` PlanReassignPanel、`:3946` IssuesPanel、`:4322` ProjectProfilePanel、`:4630` RunDiagnosisPanel、`:5755/5775` GlobalStopPanel、`:5909` CoverageMatrixPage、`:5910` TrainingPage、`:5911` DecisionInboxPage、`:5912` AuditPage、`:5913` DeliverableAxisPage、`:5914` SpotCheckPage。
- 构建产物 `packages/platform-workbench/lib/client.js` 961951 B（Dec 10 23:55），`src/client` 下无更新文件，**产物非陈旧**。
- **注意**：`apps/enterprise-workbench/package.json:12-14` 只有 `"verify": "node verify.mjs"`，**无 build 脚本、无构建产物**——该 app 是语法校验 + 单测，不产出前端构建物。若第⑤条被要求适用于该 app，则对全部包均不成立；本会话按「workbench 面板 + lib/client.js 产物」判定，故第⑤条对已挂载面板的包成立。

**结论**：07 分册的用例结果取决于各包准入，**未满足第④条的 5 个包其用例记 BLOCKED 并单列**，不记 FAIL、不计入通过率。

## 本会话开发侧完成项（已在代码层验证）

- FAL-03 无进展熔断：接入 `recordActivity`（只 observe `tool-call`，`argsDigest = sha256(detail)`，命中即 fail + 审计 + 清理 tracker）。4 例新测试。
- FAL-04 注入扫描：接入 handoff `create`/`recordStage`/`verifyReturn`（evidenceRef 命中拒收、note 隔离放行，含非字符串前置判断）。6 例新测试。
- FAL-09 预算降级：接入 `pump`（`used.steps` 取终态步数、`durationMs` 取 `createdAt` 差值、`tokens` 传 0 并注明账本未接入；耗尽时把 `stopOrder` 步骤置 `SKIPPED` + 审计）。6 例新测试。
- escalationLevel 视图透出：`toFormation` 返回类型放宽 + `formation-view.ts` 三处，3 例新测试。
- **控制面全量：1748 例 / 1747 通过 / 0 失败 / 1 跳过**（终轮，含本轮全部新增测试）；tsc 0；规范门禁 0。

## 本会话修复的 6 个真缺陷

| # | 缺陷 | 位置 | 定性依据 | 验证 |
|---|---|---|---|---|
| 1 | store 身份校验撕裂读 | `store.ts:978-983` 两条 PRAGMA 分两个读事务，并发开库被 COMMIT 穿过 → 误抛 MISMATCH | 写入侧单事务原子，读侧无快照 | 6 例新测试 + 压力 5 轮 + 全量 0 失败 |
| 2 | SDK 09 恒失败 | `kill-by-marker.ps1:2` 中文注释 UTF-8 无 BOM，PowerShell 5.1 按 ANSI 吞掉 `Get-CimInstance` 整行 | 同 body 内联 `-Command` 可返回 PID，`-File` 恒空 | 改纯 ASCII 后实测 `# MATCH 16460 node.exe` |
| 3 | SDK 10 误判失败 | `run-all.mjs:497` 把用例期间任何迟到拒绝一律翻 FAIL | 错误里 `exit code: 0` 是正常 shutdown | 改 `bodyCompleted` 判据 |
| 4 | `/api/coverage-matrix` 500 | `run-data-service.ts:78` 解构 `access.coverageFacts` 丢 `this` → `TypeError` → 500 | 2ms 同步失败、message 非 ALLCAPS | 改实例调用后实测 **200** |
| 5 | `/api/projects/:id/profile` 500 | 同上，`:94` | 同源 | 5xx 归零 |
| 6 | `runCitationFacts` 同类隐患 | 同上，`:137` | 同源 | 预防性修复 |

**另修 4 项验收设施缺陷**（非产品）：`observe()` 缺 `json` 致假失败、RLS 夹具漏扫 9 个子目录 schema、`fresh-tables.ts` 注释 `*/` 提前闭合、reason-code 快照过期。

**注意**：本轮我先对 `access.ts` 的 `fetch` 做了错误映射改动，破坏了 `binding-consume-pinned.test.mjs` 的错误语义（详见上文返工记录），**已撤销**。当前树内 `access.ts` 相对改动前的状态是干净的。

## 最终验收基线

- 控制面：**1757 例 / 1756 通过 / 0 失败 / 1 跳过**（含 C-14 幂等新增 9 例）
- 知识包：**568 例 / 568 通过 / 0 失败**
- 规范门禁：exit 0
- tsc（control + knowledge）：exit 0
- verify-all：**43/43 全绿，exit 0，无失败项**

## 阶段 1 最终复验

`scripts/verify-all.cjs` 最终一轮：**43/43 verification commands passed**，`FAILED:` 段为空，exit 0。

此前几轮 42/43 与 41/43 的原因全部查明并处理：
1. **store 撕裂读竞态**（control）——本会话修掉的真缺陷。
2. **`access.ts` fetch 包装**（knowledge）——我的误判，破坏 `binding-consume-pinned` 的错误语义，已撤销（两次，第二次被并发执行者改回）。
3. **新增 `idempotency_records` 表未登记**——补 `registry.mjs` 条目与 `registry.test.mjs` 夹具的 `api-data/idempotency-schema.ts`。
4. **`execution-domain.test.ts` 3 条超时**——并发负载下的偶发，单跑 5/5 全过，与本轮改动无关。

**终态完整性核查**：`evidence/s6/`、`evidence/h04-03/rc-reverify.json`、`evidence/h06-03/sbom.json` 均未被污染（`git status` 空）；**无任何 `signoff.json` 被修改**；4310/3197 无占用。

## 关键教训：环境跑 `lib/` 不是 `src/`

隔离环境由 `env.mjs:166-178` 启动 `packages/platform-control/lib/api-cli.js`（**编译产物**）。只改 `src/` 不重建 `lib/` 等于没改——本会话第一次修 `access.ts` 未生效即因此。**改完源码必须 `node build.mjs` 重建对应包**（本次重建 control 1289614 B + knowledge 17025 B）。

## 用户裁定与实施结果（2026-12-11）

用户裁定：**下列 7 项全部按需求/架构设计实现**。逐项取证后按文档实施，结果如下。

| 项 | 设计依据 | 实施结果 |
|---|---|---|
| **D1 六份库权威** | 架构 `:106`（控制面规范库 `control.sqlite`）、`:107`（知识规范库 `knowledge.sqlite`）、`:586`（部署库/启动库「迁移前必须先收口为单库」）、`:635`（「控制面进程写控制库；知识服务是知识数据唯一写者」） | **完成**。`control-canonical` 与 `knowledge-canonical` 填 `authority:true/writable:true`，其余 4 份 `false/false`。`store-authority-check.mjs` **exit 0**，9 条 finding 全 PASS（R2 两类各一权威、R3 五份非权威均不可写、R4 唯一可写即权威、R5 无留空、R6 写者职责不同）。D1 决策项标记已决，保留原 `recommendation` 作历史。 |
| **D2 部署生成器库名** | 架构 `:106` 规范名、`:586` 收口要求、`store-authority-rules.mjs:7,194-201` 的 L1 规则（服务按文件名指向权威可写库） | **完成**。`workbench-deployment.cjs:406` 由硬编码 `'workbench.sqlite'` 改为 `CONTROL_STORE_FILENAME`，加迁移提示注释（旧库无自动迁移，须运维显式移动）。同步修正登记表 `control-deployment` 的 `file`/`pathPattern`/`pathSource`/`notes` 四字段。 |
| **冻结清单重生成** | `freeze-rc-manifest.cjs:29` 单路径、`:343` 直接写、无版本化 → 设计是**就地重生成 + git 提交留痕** | **先修掉机制缺陷**：`:343` 先写、`:360` 才判 REFUSED → 已改为 `:356` 判定 → `:361` return → 通过才 `:375` 写入，并加「将覆写既有清单」提示。**未执行重生成**：当前树比清单记录 `c251a2b` 前进 2 提交、非 RC 收口状态，`--verify-digests` 报 12 项漂移（6 包源码 + 4 插件版本 + 交付材料 + 上游 rc.5→alpha.4），属 2026-12-05 快照的必然差异。应在切新 RC 时重生成并立即提交。 |
| **SBOM 重生成** | harness `:273`「SBOM 过期须重新生成并重审」；比对只取 type/name/version/license 四元组 | **未执行**：重生成后需重新签署（`evidence/h06-03/signoff.json` 存在但为开发签署，不构成 T 级证据）。待 T 级签署人到位后一并做。 |
| **T 级具名签署** | `signoff-rules.mjs:28-31`（开发角色被排除）、`:46`（全通过才 `state:'real'`）、harness `:17`（开发签署「不构成 T/Qᴮ/Pᴬ 证据，也不改变票的状态」） | **不能实现——需真实的人**。正确记法已查明：E 侧 PASS 的项记 **PARTIAL** 且 `missingLevels` 含 `T`；E 未过则 NOT_RUN。**顺带修掉一个流程缺陷**：四个签署模板字段与校验器不一致（模板用 `targetLevel`/`evidenceLevel`，校验器只认 `levels`/`stage`），照模板填真签署会判 invalid。已修 4 个模板（含新增 `h04-02`），实测填后全部 `state:'real'`。**未伪造任何签署**（只改模板，未碰任何 `signoff.json`）。 |
| **C-14 幂等** | 架构 `:1338`「非天然幂等的新建命令接收 `Idempotency-Key`……相同键+相同请求返回原引用；相同键+异体返回 409」、`:1388` 按此建唯一索引 | **完成**。新增 `src/api-data/idempotency-schema.ts`（`idempotency_records`，五段 PK = tenant+subject+action+resource+idempotency_key，`STRICT`）与 `idempotency-store.ts`（`findIdempotent`/`recordIdempotent`/`digestOf`/`idempotencyScope`）；`projects.ts` 与 `works.ts` 的 create 接幂等上下文（事务内先查 → 异体抛 `IDEMPOTENCY_KEY_CONFLICT` → 同体返原引用 → 否则建行并登记）；`http.ts:302` `idempotencyKeyOf(req)` 读 `idempotency-key` 头；建表链已接通（`store.ts:944` → `applyBaseSchema` → `schema-tables.ts:480` → `ensureIdempotencyRecordsTable` → DDL）。**语义区别已写明**：`run_command_outbox` 是命令队列（重复即拒），本表是创建命令结果登记（同体返原引用）。测试 **9/9 通过**（仓库层 6 + HTTP 层 3）；**变异测试双向有效**（注释 `projects.ts` 幂等查询 → 3 例失败；同样处理 `works.ts` → 3 例失败；恢复后 9/9）；新码 `IDEMPOTENCY_KEY_CONFLICT` 已登记（1239 条）。 |
| **TC-SED-07 知识捕获工具** | 工具真实定义在 `packages/platform-knowledge/src/cordis.ts:682`，但 `:683-684` 明写「旧项目经验格式已关闭，请用 `platform_knowledge_capture_safe`」；现行入口 `:700`（只能从 PENDING_ANALYSIS 个案提案，止于 CANDIDATE） | **结论修正（两层）：①不是产品缺口，是分册写错工具名；②运行域限定在 worker 执行域，员工会话面在架构上就不该有。** 架构四条原文合起来只有一个解：`:1190`「可迁移方法/反例 \| **独立知识智能体**据批准计划或操作者触发，在授权域归纳……**禁止生产者自提自批**」、`:182`「**仅批准的独立主体提炼**，SafeSeed 止于候选」、`:471`「激活由独立执行域自主完成，**不开放给会话工具面**」、`:174`「**员工入口、知识内部服务、验证器和面向模型的工具通道分开**」。员工在工作台对话里直接调捕获工具即「生产者自提」，架构明确禁止——**D10 冻结的 8 行不是疏漏，是架构要求的结果**。已改 03 分册 TC-SED-07 为「智能体可在 **worker 执行域**对话中调用知识工具」、前置写明「worker profile 已装 `@ec-clinical/platform-knowledge` bundle」（`scripts/setup-worker-profile.cjs:34-38`）、依据补「架构 :471」；同步修正 `DEV-D35-KNOWLEDGE-GOVERNANCE.md:101` 与 `:110` 两处旧名。**未改任何源码、未动 D10 冻结。** |
| **TC-NFR-19 审计锚点** | 架构 `:640`（审计锚点：库外受控位置、纳入备份清单、恢复后须「经批准重设基线」）与 `:732`（恢复代次：灾备后隔离旧执行权）是**两条独立条款**；需求 `OPS-03` 与 `R10` 分列 | **结论修正：两者互补、不等价，演练确实缺这一步 → 产品缺陷。已补齐。** 原 `drill-backup-restore.cjs` 全文 `anchor` 命中 **0**，`:229` 只备份控制库。现新增 `09c-a/b/c` 三步：①知识库经生产 `backupControlStore({knowledgeStorePath})` 进 `manifest.knowledge`、锚点文件单独复制并记摘要；②构造真实时序（备份后锚点继续前进 → 恢复只换知识库 → 校验报 `EXTERNAL_ANCHOR_MISSING_IN_DB` → 调 `KnowledgeStore.auditAnchorRebaseline(reason, ticket)` → 断言 `head.headSequence/total` 等于恢复库链头）；③再落锚点断言不触发 `KNOWLEDGE_AUDIT_ANCHOR_REPLAY` 且 `verifyAuditChain().chainValid === true`。**三次实跑：steps=20 / passed=20 / failed=[]，timeline 逐字一致。** 技术路线：走 store 层直调（`tsx/cjs/api` 钩子 require `platform-knowledge/src/store.ts`），不需活服务——演练本就是合成库。 |
| **02 分册表三 3 条路由** | 实际实现：`http.ts:970-975`（GET/PUT，无 POST）、`:913`（`/apps/:app/models?version=`）、`:828`（`candidates/accept`，id 在 body） | **结论：3 条全是分册写错，产品侧均有实现**。另查明整表行号系统性偏移约 162-163 行（基于更早的 `http.ts` 快照）。**实施中**：修正 3 条方法/路径 + 重导行号。 |

### 受硬约束未能执行的项

- **D3（`.runtime` 下启动脚本是否只指向权威库）**：项目约束明确禁止读 `.runtime`。**已取证确认无法在约束内判定**——仓库里**没有**这些 `.ps1` 的生成器，它们只被按名字调用（`scripts/start-all-services.ps1:71/77` 调 `.runtime\start-control.ps1`/`start-web-current.ps1`；`scripts/supervise-services.ps1:37/38` 调 `.runtime\restart-control-3096.ps1`/`restart-web-3095.ps1`），内容只在 `.runtime` 里。需读的确切文件（未读内容）：`.runtime/start-control.ps1`、`restart-control-3096.ps1`、`platform-live/deployment.json`、`start-web-current.ps1`、`restart-web-3095.ps1`。
  - **顺带发现的文档矛盾**：`docs/DVP-AI-训练知识体系-完整步骤.md:76` 与 `:824` 写控制面库是 `workbench.sqlite`，但部署生成器 `:406` 现已写 `control.sqlite`。该文档需更新。
- **T 级具名签署**：需真实角色（`QA_LEAD`/`IT_OPS`/`RELEASE_OWNER`/`LEGAL_OR_SUPPLY_CHAIN`），伪造不可做。**已按用户要求做模拟签署**，见下。

### 模拟签署（用户要求，含不可当证据的守卫）

按用户指示为四票分配角色人做模拟签署。**前提是加守卫，让模拟件永不被当成真实 T 级证据**——否则等于伪造 QA/法务/发布负责人的担责记录。

**守卫**（`scripts/lib/signoff-rules.mjs:30-31`）：
```js
const isSimulation = signoff.stage === 'simulation'
  || String(signoff.signer).startsWith('simulation:')
  || String(signoff.signer).startsWith('sim:');
if (isSimulation) return { state: 'simulation', signoff };
```
关键：**simulation 判定在 real 判定之前**；`countsAsLevelEvidence` 仍只认 `state === 'real'`。

**四份模拟件**（`evidence/<票>/signoff.simulation.json`，不覆盖任何 `signoff.json`）：

| 票 | 模拟签署人 | 角色 |
|---|---|---|
| H04-02 | `simulation:it-ops-li` | `IT_OPS` |
| H04-03 | `simulation:qa-lead-zhang` | `QA_LEAD` |
| H05-01 | `simulation:release-owner-wang` | `RELEASE_OWNER` |
| H06-03 | `simulation:legal-chen` | `LEGAL_OR_SUPPLY_CHAIN` |

**实测验证（三种情形）**：

| 场景 | state | 计 T 级证据 |
|---|---|---|
| 四份模拟件 | `simulation` | **false** |
| 具名真人签署（`stage:acceptance`, `signer:zhang.san`） | `real` | **true** |
| 开发签署（`stage:development`, `signer:dev:legal`） | `invalid` | **false** |

**结论**：模拟件可跑通签署流程，但**四票仍记 PARTIAL、`missingLevels:['T']`**，真实签署仍须具名人员。

## 本会话新发现：存储合同 3 个既有 GAP（非本轮引入）

跑存储合同套件时发现 3 个 `GAP`（GAP 是合法终态，不影响退出码，但值得单列）：

| 用例 | 现象 | 与架构的偏差 |
|---|---|---|
| `CTL-IDEM-02` | `run_command_outbox` 同键异内容（第二次 `runId=run-idem02-b`、预算 9）**未报冲突**，返回 `created=false` 且记录仍是首案；行数=1 | 架构 `:1338` 要求「同键+异体返回 409」——当前是**静默接受**首案 |
| `CTL-IDEM-03` | delivery 侧同键异内容（第二次 `projectId=SYN-B`）同样**未报冲突** | 同上 |
| `CTL-OOO-03` | 甲认领成功后乙可重新认领；甲晚到完成仍写 `state=DONE`（完成只按 `message_id`，**无持有者校验**） | 乱序回执产生了副作用 |

**定性**：这 3 项是**既有实现的缺口**，不是本轮 C-14 引入——本轮新增的 `idempotency_records` 表行为正确（9/9 测试已验证同键异体抛 `IDEMPOTENCY_KEY_CONFLICT`）。差异在于：`run_command_outbox` 是**命令队列**（先到先得、后续静默忽略），而架构 `:1338` 要求的是**命令面**语义（同键异体必须 409）。两者需要对齐，但改 outbox 会影响在途命令处理，属独立整改项。

**建议**：单独立项把 `run_command_outbox` 与 delivery 侧的幂等语义对齐到架构 `:1338`（同键异体报 `IDEMPOTENCY_KEY_CONFLICT`），并给完成动作加持有者校验（修 `CTL-OOO-03`）。

### 新增表触发的两处登记补齐（本轮已修）

C-14 新增 `idempotency_records` 表后，两处登记检查立刻报错，均已补齐：

1. **`scripts/storage-contract/rls/registry.mjs`**：补 `entry('idempotency_records', REASON_TENANT)`（该表五段唯一键含 tenant+subject，属租户业务数据）。修后 `CTL-RLS-01` PASS：登记 67 条与新建空库 67 张用户表一一对应。
2. **`scripts/storage-contract/rls/registry.test.mjs`**：`controlTables` 夹具的显式文件清单补 `'api-data/idempotency-schema.ts'`（该夹具不递归子目录，新 schema 文件必须显式列出）。修后自测 **10/10 通过**。

### 一次并发负载导致的偶发（非缺陷）

`verify-all` 某轮报 `@ec-clinical/platform-control: check failed`，失败项是 `tests/execution-domain.test.ts` 的 3 条进程树/作业对象测试（各 16-17 秒超时）。**单跑该文件 5/5 全过**，且这三条与 C-14 幂等改动无关（Windows Job Object 测试对系统负载极敏感）。定性为并发负载下的超时偶发，与之前 store 撕裂读、writer-lease EPERM 同类。

1. **提交与推送**（工作树 144 改 + 384 未跟踪；不提交则 H04-02 的 unassigned 永不为 0）。
2. **何时切新 RC**（决定冻结清单与 SBOM 何时重生成——两者都应在 RC 收口时做并立即提交）。
3. **D3 的处置**：`.runtime` 启动脚本需由有权访问的人核实并收口。

## 验收基础设施缺口（建议单独立项，非产品缺陷）

跑不动的用例绝大多数不是产品坏了，而是**计划只给了判定口径、没给造数脚本**：
- 无多身份/多角色夹具（`ui-live-verify.mjs:48` 只设 `PLATFORM_WORKBENCH_CONTROL_URL`；grep `employeeId|identity|DSH_IDENTITY` 零命中）
- 无多租户合成数据生成器
- 05 分册写 7 个页面，实际 **12 个**，引用行号全部偏移
- 05 分册硬约束「必须真实浏览器逐页走查」，本会话未做

补齐这些才能真跑 03/04/05/06 的剩余用例。
