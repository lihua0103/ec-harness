# EC Harness 平台代码缺陷审查报告（2026-12-21）

范围：仓库当前工作树（含未提交 R9 重构改动）中 `packages/`、`plugins/`、`apps/`、`deid-service/` 源码。只读审查，未修改任何源码，未运行重门禁（`verify-all`、浏览器/UI 真测）。已运行：各包 `tsc --noEmit`（全部退出码 0）、`node scripts/check-development-standard.mjs`（退出码 0）。

状态说明：
- 「已复核」= 主控直接读取代码逐行确认；
- 「待复核」= 子审查给出文件:行号与代码摘录，主控尚未逐行复读；
- 行号基于 2026-12-21 磁盘当前版本。

---

## 零、总览

统计（共 155 条，其中 69 条由主控直接复读代码确认）：

| 级别 | 数量 | 含义 |
| --- | --- | --- |
| P0 | 6 | 跨项目/租户越权、存储型 XSS 等阻断级缺陷 |
| P1 | 42 | 高危安全/一致性/功能缺陷 |
| P2 | 89 | 中危并发/健壮性/边界缺陷 |
| P3 | 18 | 低危健壮性/卫生问题 |

已通过的基线检查：各包 `tsc --noEmit` 全部退出码 0；`node scripts/check-development-standard.mjs` 退出码 0。

### 建议优先修复顺序（Top 15）

1. **C-01 / C-02 / C-03 / C-06 / C-26 / C-05**：控制面多个读/写接口 `authorize` 不带 `resource`，跨项目/租户越权（先统一补 scope 鉴权）。
2. **K-01 / K-02 / K-03 / K-05 / K-06 / K-07 / K-23 / K-24**：知识服务 PG 查询缺租户过滤（FTS/撤回/反馈/验证证据）与 `/project-profile`、`/acceptance/operator` 越权，以及信号式临床语义崩溃。
3. **C-04**：批准后自动置默认发布指针绕过 A1 档位与门禁结论。
4. **R-01**：可视化交付 HTML 的 divider 样式属性注入（存储型 XSS）。
5. **W-01 / W-02**：工作台伪造 `x-dsh-*` 头影响控制面授权预检；模型路由保存抹掉既有 `apiKeyEnv`。
6. **C-37 / C-38 / C-39 / C-40 / C-41**：队形终态事务吞错、预算降级状态回写、训练轮次绕过前置闸与 H-12 自填放行。
7. **P-01 / P-02 / P-03 / P-16 / P-17 / P-21 / P-22**：插件任意目录/符号链接越界读、脱敏不完整、验收空 pairs 通过、参与者可选列读不到。
8. **K-19 / K-25**：生产 `/learning/captures/by-run` 不可达、学习停用开关在普通开案入口失效。
9. **S-01 / S-03 / S-04 / S-15**：计量代理 2MB 截断转发、同步脚本硬编码路径/明文 token/策略门强转 false。
10. **C-27 / C-29 / C-30**：出网白名单 fail-open、`DSH_DEVELOPMENT_DOUBLE` 无生产守卫、控制面默认监听所有网卡且本地入口无凭据默认 admin。

### 覆盖范围与限制

- 覆盖：`platform-control`（根目录 + 全部子目录）、`platform-knowledge`（根目录 + 全部子目录 + PG schema）、`platform-runtime`、`platform-identity`、`platform-viz`、`platform-workbook`、`platform-workbench`、`apps/enterprise-workbench`、`plugins/dm-dvp`、`dm-listing`、`dm-participants`、`dm-viz`、`edc-build`、`deid-service`、`scripts/`、`deployment/local/`。
- 未逐行覆盖：`packages/platform-control/src/service.ts`（约 1.3 万行）中段部分方法、`platform-workbench/src/client/WorkbenchPage.tsx` 部分纯展示子组件、`plugins/dm-dvp`/`dm-listing` 少量辅助文件、`scripts/` 中一次性脚本；详见各章末尾的覆盖说明。
- 未运行：`verify-all`、浏览器/UI 真测等重门禁（按要求只读审查，未改任何源码）。

---

## 一、控制面（platform-control）

### C-01 [P0][已复核] 差异报告接口缺 Run 归属鉴权，可跨项目读取 Run 事实
- 位置：`packages/platform-control/src/wiring/change-report-wiring.ts:44-68`、`packages/platform-control/src/delivery/change-report-service.ts:53-58`、`packages/platform-control/src/http.ts:553-559, 2827-2832`
- 证据：`createChangeReportWiring` 中 `runOf` 直接调用 `deps.runGet(runId)`（`http.ts:554` 注入为 `store.runGet`），服务里 `deps.authorize(principal, 'run.read')` 未传 `resource`；接线时 `runOf: (runId) => runOf(runId)` 丢弃了 `principal`。
- 影响：`LocalOperatorPolicy.authorize`（`policy.ts:360-383`）只有在 `resource.projectId/appId` 存在时才校验白名单，企业临床策略同理。任意持 `run.read` 的角色可传入任意其他项目/租户的 `runId`/`againstRunId`，读取两侧 Run 的 `inputDigest`、`releaseDigest`、知识清单摘要、findings 摘要与放行环境等。
- 修复：`runOf` 改走 `service.getRun(runId, principal)`（含 `authorizeRunScope`），并把 `{ appId, projectId, workId }` 传入 `authorize`。

### C-02 [P0][已复核] 交付四轴事实接口无项目范围鉴权
- 位置：`packages/platform-control/src/wiring/delivery-facts-wiring.ts:24-29`、`packages/platform-control/src/delivery/delivery-facts-service.ts:259-293`、`packages/platform-control/src/http.ts:519-524, 2878-2884`
- 证据：`DeliveryFactsWiringDeps.authorize(principal, action)` 无 `ResourceScope`；`factsOf/record/byAxis` 均只调 `deps.authorize(principal, 'delivery.facts.read' | 'delivery.facts.record')`；`fromPackageGet` 只保留 `{packageId,state}`，丢弃项目归属。
- 影响：任意角色可跨项目读取交付包四轴事实与历史；admin 可对任意项目写入 `clinicalApproval`/`qcUat` 等放行事实。
- 修复：保留包所属 `{appId, projectId}` 并在 `authorize` 传入；`byAxis` 按可见项目过滤。

### C-03 [P0][已复核] 就绪条件/观察接口无 Work/App 归属鉴权
- 位置：`packages/platform-control/src/wiring/readiness-wiring.ts:25, 42-56`、`packages/platform-control/src/delivery/readiness-service.ts:341, 362, 375-400`、`packages/platform-control/src/http.ts:525-530, 2885-2890`
- 证据：`fromWorkGet` 仅返回 `{ appId }`，丢弃 `projectId`；服务中 `deps.authorize(principal, 'work.delivery')` 等不带 resource。
- 影响：任意持 `delivery.read` 的角色可跨项目读取 Work 就绪评估；admin 可跨项目追加观察/登记条件。
- 修复：保留 `{appId, projectId}` 并传入 `authorize`；按 appId 反查项目后鉴权。

### C-04 [P0][已复核] 批准发布后自动置默认指针绕过放行档位与门禁结论
- 位置：`packages/platform-control/src/service.ts:3494-3495, 3531-3551`、`packages/platform-control/src/wiring/release-wiring.ts:118-127, 165-172`
- 证据：`approveRelease` 成功后无条件调用 `autoPromoteDefaultRelease`；该方法硬编码 `gateResults` 三项 `ok:true`，且未接收 `admission`（`releaseAdmissionOf` 的结果未传入）。`release-wiring.ts` 的 `promoteAfterAdmission` 同样只以 `release-admission` 为通过项，不看 `admission.verdict.autoReleasable`。
- 影响：开启 `releasePointerPolicy.autoPromote` 后，A1（需人工放行）档位、regulated 环境、无独立 QC 的版本也会被自动切为默认发布指针，绕过升级回归/签核分类门。
- 修复：`autoPromoteDefaultRelease` 接收 `admission`，仅 `admission.verdict.autoReleasable === true` 时置指针；门禁结果用真实判定生成；`promoteAfterAdmission` 同口径并传 `upgradeGate` 与 `signoffTickets`。

### C-05 [P1][已复核] 训练控制面轮次/臂方法缺项目范围鉴权
- 位置：`packages/platform-control/src/training/training-http-service.ts:366-372, 439-569`、`packages/platform-control/src/http.ts:2909-2915`
- 证据：`transitionRound` 等写方法与 `getRound/getScoreReport/armDelta/listProjects` 均调用 `deps.authorize(principal, action)` 不带 `{projectId}`。
- 影响：跨项目读取全部训练项目/轮次/评分报告，或改写轮次状态、验收结论、臂绑定与评分。
- 修复：按 `roundId/armId` 反查 `projectId` 后带 scope 鉴权；`listProjects` 按可见项目过滤。

### C-06 [P1][已复核] 候选工件来源接口只做无范围 `run.read`
- 位置：`packages/platform-control/src/delivery/candidate-provenance-service.ts:115-129`、`packages/platform-control/src/wiring/candidate-provenance-wiring.ts:36, 167-170`、`packages/platform-control/src/http.ts:2834-2843`
- 证据：`provenanceOf` 只调 `deps.authorize(principal, 'run.read')` 后直接按 `runId/artifactName` 查 `artifact_provenance`，无 Run 归属校验。
- 影响：跨项目读取任意 Run 的来源链（appId、releaseDigest、planDigest、队形步骤/角色修订、复核状态与 reviewer）。
- 修复：解析 Run 并走 `authorizeRunScope`。

### C-07 [P2][已复核] 学习个案上下文文件路径按未校验 caseId 拼接（路径穿越写）
- 位置：`packages/platform-control/src/learning/knowledge-curation-job.ts:154-155, 169-173`、`packages/platform-control/src/learning/review-job.ts:166-167, 183-188`
- 证据：`join(config.contextDirectory, \`kcurate-case-${caseId}.json\`)`，`caseId` 未做字符集校验；`restoreLaunches` 的正则 `/^kcurate:([^:]+):(\d+)$/` 允许 `/`、`..`。
- 影响：若个案 id 含路径片段，可在 `contextDirectory` 之外写入/覆盖 `.json` 文件（内容含 orgId/projectId/runId）。
- 修复：校验 `caseId` 仅 `[A-Za-z0-9._-]` 且不含 `..`，或用哈希/uuid 命名，并校验 `resolve` 仍在目录内。

### C-08 [P2][已复核] 知识沉淀 Run 识别仅用 `startsWith('kcurate:')`，可被普通角色伪造
- 位置：`packages/platform-control/src/scenarios/knowledge-curation.ts:51-62`
- 证据：`record.kind === 'knowledge-curation' && record.launchId.startsWith('kcurate:')` 即认定为受管 curation Run。
- 影响：普通 `run.create` 角色可提交 `input={kind:'knowledge-curation', launchId:'kcurate:x'}`，执行端据此投递 `reviewTools:true` patch 并注册 `knowledge-engineer` 技能，绕过受管派发边界。
- 修复：改为与恢复侧一致的严格形状 `^kcurate:[^:]+:\d+$`。

### C-09 [P2][已复核] curation/review 编排派发存在并发竞态与预算超额
- 位置：`packages/platform-control/src/learning/knowledge-curation-job.ts:157-192, 297-333`、`packages/platform-control/src/learning/review-job.ts:169-204, 315+`、`packages/platform-control/src/bootstrap.ts:943-958, 1265-1280`
- 证据：`tryDispatch` 先 `await dispatchRun(...)`，返回后才把 `entry.state` 置为 `inflight`、才累加 `inflightByOrg`。调度器 tick 之间有 `ticking` 互斥（`scheduler.ts:75-77`），但 `handleCaseOpened` 由捕获事件 fire-and-forget 调用（`bootstrap.ts:946`），可与 `poll()` 并发：`admit` 同步写入 registry 后即 `await tryDispatch`，此时另一拍的 `poll()` 看到 `state='queued'` 会再次派发同一 `caseId`（attempt 递增两次）；同时多个派发在 `inflightByOrg` 累加前通过预算检查，`maxConcurrentPerOrg` 可被突破。
- 影响：同一学习个案重复开跑、消耗执行预算；组织预算上限失效。
- 修复：在 `await` 之前同步占用状态/预算（先置 `inflight` 并 `inflightByOrg+1`，失败回滚），并对 `poll` 加串行互斥。

### C-10 [P3][已复核] 告警 webhook 投递无超时、未调用地址校验
- 位置：`packages/platform-control/src/ops/alert-delivery.ts:75-86`（同文件 `:95` 的 `assertWebhookUrl` 未被 `deliverAlerts` 调用）
- 影响：对端挂起会串行卡死后续告警；非法 scheme 不被本地拒绝。
- 修复：投递前调用 `assertWebhookUrl`，`fetch` 加 `AbortSignal.timeout`。

### C-11 [P3][已复核] 幂等记录 `expires_at` 恒为 `null`，表无界增长
- 位置：`packages/platform-control/src/api-data/idempotency-store.ts:78-92`
- 影响：幂等表只增不删，读取也未过滤过期记录。
- 修复：按策略写入 `expires_at` 并定期清理，读取忽略过期行。

### C-12 [P1][已复核] 审计链遇到 identity 永久缺口后卡死并误报断链
- 位置：`packages/platform-control/src/autonomy/audit-integrity-worker.mjs:250-267, 302-307`、`packages/platform-control/src/autonomy/audit-integrity.ts:61-63`、`packages/platform-control/pg/control-schema.sql:145-146`
- 证据：`audit_events.sequence` 为 `GENERATED BY DEFAULT AS IDENTITY`（PG 序号不随事务回滚回收）；增量校验要求 `entry.sequence === checkpoint.lastSequence + 1`，否则置 `complete:false, stoppedAtGap:true` 并停住；全量校验把缺口记为 `NON_MONOTONIC`。
- 影响：任何包含审计写入的事务回滚都会留下永久空洞，`advance()` 永远停住、`continuous=false`，全量校验长期误报断链，可能掩盖真实篡改。
- 修复：区分可解释空洞与断链（记录 gap 事件，仅对链头连续性与回填篡改做校验），或改用事务内 `max(sequence)+1` + 唯一约束分配。

### C-13 [P1][待复核] `audit.completeness` 跨租户统计且全表载入内存
- 位置：`packages/platform-control/src/autonomy/audit-routes.ts:289-301`、`packages/platform-control/src/wiring/audit-wiring.ts:62, 131-132`、`packages/platform-control/src/autonomy-audit-store.ts:152-168, 190-196`
- 证据：路由不传 `tenantId`，鉴权仅 `authorize(principal, 'audit.read')`；实现用 `ALL_ROWS = Number.MAX_SAFE_INTEGER` 拉全表后在 JS 统计。
- 影响：跨租户统计审计完整度；大表下 OOM/长阻塞。
- 修复：路由层补 `tenantId` 并带 resource 鉴权；改 SQL 聚合。

### C-14 [P2][待复核] 多处先读后写 CAS 未加锁，WHERE 缺修订号，并发丢失更新
- 位置：`packages/platform-control/src/pg/store/work-crud.ts:160-177`、`handoff-issue-recovery.ts:137-154`、`domain-binding-submission.ts:54-66, 113-126`、`misc-crud.ts:605-633`
- 证据：`workUpdate`、`issueLedgerSave`、`domainUpdate`、`bindingUpdate` 读出后比较 revision，`UPDATE ... WHERE <id>=?` 不含 revision/无 `FOR UPDATE`。
- 影响：并发同 revision 更新后提交者覆盖先提交者且都返回成功。
- 修复：`UPDATE ... WHERE id=? AND revision=?` 并校验 `changes===1`，或 `SELECT ... FOR UPDATE`。

### C-15 [P2][待复核] `quotaAdmit` 判定与记账分离，并发突破配额
- 位置：`packages/platform-control/src/enterprise/quota-governor.ts:154-182`
- 证据：策略/用量读取与判定在事务外，通过后才 `conn.transaction(() => chargeOne(...))`。
- 影响：并发请求同时读到未超限并各自累加，突破硬上限/保留额度。
- 修复：同一事务内 `FOR UPDATE` 或条件更新。

### C-16 [P2][待复核] `recoveryFenceInstall` 事务外读栅栏并盲目 UPSERT，可代次倒退
- 位置：`packages/platform-control/src/pg/store/handoff-issue-recovery.ts:267-297`
- 修复：读栅栏入事务 `FOR UPDATE`，UPSERT 加 `installed_epoch < excluded.installed_epoch` 条件。

### C-17 [P2][待复核] 知识 usage outbox 无 claim token/epoch 围栏，过期 worker 可覆盖新认领
- 位置：`packages/platform-control/src/pg/store/knowledge-training.ts:168-221`
- 证据：`knowledgeUsageClaim` 不返回 token；Complete/Retry/DeadLetter 仅校验 `state='CLAIMED'`。
- 修复：认领分配 token/epoch，完结按 token/epoch 围栏。

### C-18 [P2][待复核] `runMarkReconciled` 无 CAS/事务，与审计非同事务
- 位置：`packages/platform-control/src/pg/store/run-artifacts.ts:298-305`、`packages/platform-control/src/service.ts:10367-10376`
- 修复：按 revision CAS 并入事务，与审计同事务提交。

### C-19 [P2][待复核] 跨租户发现查询建立在 RLS 租户表上，多租户下失效
- 位置：`packages/platform-control/src/pg/store/recall-requests.ts:102-107`、`packages/platform-control/src/service.ts:5717-5728`、`packages/platform-control/pg/rls-policies.sql:117-119`
- 证据：发现 SQL 为 `SELECT DISTINCT org_id FROM recall_requests ...` / `run_command_outbox`，而表带 `using (org_id = app.current_tenant())` RLS。
- 影响：未绑定租户时零行，调度/召回永不消费；绑定单租户时看不到其他租户待办。
- 修复：用受控 BYPASSRLS 角色/专用只读视图做发现，或由部署显式提供租户清单。

### C-20 [P2][待复核] 评论 store：并发编辑静默成功；PG 下 `BEGIN IMMEDIATE` 非互斥导致 seq 冲突
- 位置：`packages/platform-control/src/collaboration/work-comment-store.ts:102-113, 132-168`
- 证据：`workCommentEdit/Withdraw` 不检查 `changes`；`workCommentInsert` 用 `BEGIN IMMEDIATE` + `MAX(seq)+1`，PG 侧 `execTransactionControl` 不取写锁。
- 修复：检查 `changes===1` 抛业务错；插入前 `SELECT ... FOR UPDATE` 或重试唯一冲突。

### C-21 [P2][待复核] 审计完整性检查点不检测审计表被删/回退
- 位置：`packages/platform-control/src/autonomy/audit-integrity-checkpoint.ts:124-131`
- 证据：`pending = checkpoint.complete !== true || (maxSequence !== undefined && maxSequence > checkpoint.lastSequence)`，未覆盖 `maxSequence < lastSequence` 或表被清空。
- 修复：补齐回退/清空判定并核对行数。

### C-22 [P2][待复核] 出口脱敏默认关闭且非法配置静默 fail-open
- 位置：`packages/platform-control/src/security/data-security.ts:26, 65, 216-229`
- 证据：`DEFAULT_DATA_SECURITY_CONFIG = { desensitize: false }`；`envFlag()` 无法识别时回落默认；密钥缺省为进程级随机值。
- 影响：未显式配置时受保护字段原样进入日志/审计/导出；随机密钥导致跨进程/重启映射不一致。
- 修复：生产默认开启并拒绝非法配置；密钥由部署配置注入。

### C-23 [P2][待复核] 恢复代次 sidecar 无锁并发推进可损坏链，且落在共享临时目录
- 位置：`packages/platform-control/src/recovery/recovery-epoch.ts:44-50, 205-227`
- 证据：`readFileSync` → `records.length+1` → `appendFileSync` 无锁；路径在 `tmpdir()`，digest 无密钥。
- 修复：文件锁/单写者串行；私有目录 + 权限收紧；加 HMAC。

### C-24 [P3][待复核] `toPgPlaceholders` 不处理 `E''` 反斜杠转义，参数可能错位
- 位置：`packages/platform-control/src/pg/pg-connection.ts:180-185`
- 修复：识别 `E''`/`U&''` 并处理 `\` 转义，或禁止 SQL 中使用 E 字符串。

### C-25 [P3][待复核] `work_shares` 取"最近授予"依赖时间字符串与时钟单调性
- 位置：`packages/platform-control/src/collaboration/work-share-store.ts:38-43, 54-60`
- 修复：改单调序列排序或单一当前范围行 + revision CAS。

### C-26 [P1][已复核] `knowledgeReleaseImpact` 无项目/租户范围过滤
- 位置：`packages/platform-control/src/service.ts:3327-3342`、`packages/platform-control/src/http.ts:1218-1221`、`packages/platform-control/src/policy.ts:273`
- 证据：仅 `authorize(principal, 'knowledge.release.read')`，直接 `store.runsBoundToRelease(releaseId)` 返回全部绑定 Run、交付包与接收者；该动作在 `roleReadBase` 中对 employee/pilot/qc/legal/supply 等角色开放。
- 影响：任意已认证角色可跨项目/租户读取发布影响面（Run ID、交付包、接收者清单）。
- 修复：按 `visibleProjectIds` 过滤 Run/交付包并核对发布归属，或将动作收紧为 operator 专用。

### C-27 [P2][已复核] 出网白名单校验 fail-open：未配置即跳过，in-process 执行器不校验
- 位置：`packages/platform-control/src/child-worker.ts:179-187, 431-434`、`packages/platform-control/src/worker.ts:94-96`、`packages/platform-control/src/config.ts:400-407`
- 证据：`if (this.config.egressAllowlist?.length) { ... assertEgressAllowlist(...) }`；而 `assertEgressAllowlist` 自身契约是空清单即拒绝任何已声明出网主机；`worker.ts` 的 in-process 执行器从未调用该检查。
- 影响：省略 `worker.egressAllowlist` 时补丁中的 `baseURL` 可指向任意主机，C2 控制静默失效。
- 修复：无条件调用 `assertEgressAllowlist(patchTexts, allowlist ?? [])`；in-process 执行器补齐同一检查。

### C-28 [P2][已复核] 模型目录 `region` 被封闭键校验拒绝，I18-02 异地路由拒绝永不生效
- 位置：`packages/platform-control/src/models.ts:39-40, 206-224, 238+`、`packages/platform-control/src/service.ts:11573-11582`
- 证据：`closedKeys` 白名单无 `'region'`，`validateEntry` 未回填 `region`；消费端 `decideModelRouteResidency({ entryRegion: entry.region, ... })`，而 `entry.region` 恒为 `undefined` 时判定 `allow`。
- 影响：即使部署配置了 `assetAdmission.region/allowedModelRegions`，异地模型路由约束实际失效。
- 修复：把 `region` 加入白名单并在 `validateEntry` 校验回填。

### C-29 [P2][已复核] `DSH_DEVELOPMENT_DOUBLE` 无 `NODE_ENV` 守卫，生产可开开发替身豁免
- 位置：`packages/platform-control/src/bootstrap.ts:580-581, 607-614`、`packages/platform-control/src/child-worker.ts:463-465`、`packages/platform-control/src/service.ts:12210-12214`
- 证据：`developmentSnapshot` 有 `NODE_ENV !== 'production'` 守卫，但 `developmentDouble = workerConfig.mode === 'child-process' && process.env.DSH_DEVELOPMENT_DOUBLE === '1'` 无该守卫；生效后豁免 `requirePaths` 与 `EXIT_SCOPE_INSUFFICIENT`。
- 影响：生产进程环境若继承该变量，已安装工件路径校验与 OS 执行域退出证明被同时豁免。
- 修复：加 `NODE_ENV !== 'production'` 守卫，生产检测到该变量直接拒绝启动。

### C-30 [P2][已复核] 控制面 HTTP 默认监听所有网卡（`host: '::'`），配合 local-operator 无凭据默认 admin
- 位置：`packages/platform-control/src/http.ts:2990-3001`、`packages/platform-control/src/api-cli.ts:107-108, 229-233`、`packages/platform-identity/src/transport.ts:100-102`
- 证据：`server.listen({ port, host: '::', ipv6Only: false })` 但返回 `url: http://127.0.0.1:<port>`；`api-cli` 在非 production 且未指定 entry 时走 `local-operator`，空 Authorization 回落为默认 dev admin Principal。
- 影响：非生产入口部署在共享网络/多用户主机时，局域网内任意主机可无凭据调用管理接口。
- 修复：默认监听 `127.0.0.1`；local-operator 需显式开发开关并打印告警。

### C-31 [P2][已复核] `auditExport` 分页导出时哈希链每页从全零重启
- 位置：`packages/platform-control/src/service.ts:10059-10088`、`packages/platform-control/src/http.ts:828-836`
- 证据：`let previous = '0'.repeat(64)` 不随 `after` 游标恢复上一页末行摘要；`http.ts` 支持 `body.after` 翻页。
- 影响：第二页起链式校验失效，跨页删除/重排/篡改不可发现。
- 修复：`after > 0` 时先取 `sequence <= after` 末行 digest 作为初值，或要求调用方传入并校验上次 `headDigest`。

### C-32 [P2][已复核] 放行依据失效写入仅凭 `run.read` 授权（读权限可写）
- 位置：`packages/platform-control/src/service.ts:4126-4152`、`packages/platform-control/src/http.ts:2679-2698`
- 证据：方法先 `this.getRun(runId, principal)`（`authorizeRunScope(principal,'run.read')`），随后写 `decision_audit` 与操作审计；路由把 `body.event`、`body.action` 直接强转传入。
- 影响：具 `run.read` 的 employee 可对可见项目内任意 Run 写失效事件、指定 `action`，污染审计/审批事实。
- 修复：改专用写动作授权并白名单校验 `event/action`。

### C-33 [P3][已复核] SSE 活动流订阅泄漏：`unsubscribe` 赋值晚于 `close` 回调
- 位置：`packages/platform-control/src/http.ts:2493-2523`、`packages/platform-control/src/service.ts:11736-11742`
- 影响：客户端在 `activityStream` 返回前断开，waiter 永不删除，内存与后续鉴权开销持续累积。
- 修复：`activityStream` 返回后若已 `stopped` 立即调用取消函数。

### C-34 [P3][已复核] `GET /api/learning/capture-outbox` 无授权
- 位置：`packages/platform-control/src/http.ts:1339-1341`、`packages/platform-control/src/service.ts:12023-12025`
- 修复：路由层补 `run.reconcile`/`metrics.read` 授权并传入 principal。

### C-35 [P3][待复核] `projectLedger`/`learningEpisode` 缺项目范围校验
- 位置：`packages/platform-control/src/service.ts:13266-13285`（同类 `projectLedgers` 有校验）
- 说明：当前未见 HTTP 路由挂接，属潜在越权入口。
- 修复：与 `projectLedgers` 同口径校验，或删除未接线入口。

### C-36 [P3][待复核] `submitOrchestratorProposal` 写审计仅凭 `work.read`
- 位置：`packages/platform-control/src/service.ts:8613-8617, 8651-8660`
- 修复：增加写动作授权或限定服务/operator 主体。

### C-37 [P1][已复核] 终态回写回调在 Run 终态事务内吞异常，步骤可能永久卡 RUNNING
- 位置：`packages/platform-control/src/formation-executor/formation-service.ts:751-768`、`formation-executor.ts:367, 381-389`
- 证据：`onRunTerminal` 在 Run 终态事务内运行，`onStepRunTerminal` 抛错被 catch 后只审计并 `return`，外层事务照常提交；`formationAttemptSettle` 已成功但步骤补丁/交接未落，后续迟到回调因 `attempt.outcome !== null` 被忽略。
- 影响：尝试行已结算、步骤永久停在 RUNNING/旧状态，下游交接缺失。
- 修复：事务内不吞错；结算与补丁/交接同一原子单元，失败回滚或保存点回滚后补偿重试。

### C-38 [P1][已复核] 预算耗尽将 RUNNING 步骤置 SKIPPED 但不清 `activeRunId`、不取消 Run
- 位置：`packages/platform-control/src/formation-executor/formation-service.ts:577-584`、`platform-runtime/src/formation/step-claim.ts:66`
- 证据：只 `formationStepUpdate(..., { state: 'SKIPPED' })`；`STOPPABLE_STATES` 含 `'RUNNING'`；`markStep` 只校验 `activeRunId`，不校验当前 state。
- 影响：Run 继续消耗资源；其终态把 SKIPPED 覆写为 DONE 并追加交接；`runningCountOf` 已不计该步导致超额认领。
- 修复：置 SKIPPED 同时清 `activeRunId` 并取消 Run；`markStep` 增加终态前置校验。

### C-39 [P1][已复核] `exhaustedSteps` 不按步骤状态过滤，DONE/RUNNING 步骤会被覆写为 DEGRADED
- 位置：`packages/platform-control/src/formation-executor/formation-executor.ts:249-264, 311-328`
- 证据：遍历全部 `formation.steps`，无状态过滤；`degradeExhaustedSteps` 直接 `state: 'DEGRADED'`。
- 影响：成功 DONE 步骤被改写为 DEGRADED 并记 `FORMATION_STEP_EXHAUSTED`；在跑步骤被提前降级且 `activeRunId` 未清。
- 修复：只统计可再尝试状态；更新时加状态条件。

### C-40 [P1][已复核] 训练轮次可直接推进 READY，绕过全部前置闸
- 位置：`packages/platform-control/src/training.ts:624-635`、`training/training-http-service.ts:473-478`
- 证据：HTTP `transitionRound` 直接调 `ledger.roundTransition`，`roundReadinessSet`（`training.ts:617-622`）未被使用；`ROUND_TRANSITIONS.PENDING` 含 `READY`。
- 影响：`PENDING→READY→RUNNING→…→ACCEPTED` 全程跳过 `GATE_R0_ACCEPTED`、`H-12`、`GATE_R1_STRUCTURE_PASS` 等闸。
- 修复：`roundTransition` 到 `READY`（及关键目标）时强制校验 `roundMissingGates`，或 HTTP 走 `roundReadinessSet`。

### C-41 [P1][已复核] H-12 闸只读调用方自填 `acceptance['H-12']`，不看项目 `alsExemption`
- 位置：`packages/platform-control/src/training.ts:590-614, 507-517`、`training/training-http-service.ts:491-498`
- 证据：`H-12` 分支判断 `r.acceptance[gate] !== 'PASS'`；`projectAlsExemptionSet` 对 `status` 无枚举校验。
- 影响：`alsExemption` 为 PENDING/未设置时仍可自填 PASS 放行 R1；非法状态值同样失效。
- 修复：H-12 以 `project.alsExemption?.status === 'EXEMPT'`（或合法非 PENDING）判定，status 做白名单校验。

### C-42 [P2][待复核] 队形启动复用既有计划行不校验 workId/摘要，跨 Work 计划混淆
- 位置：`packages/platform-control/src/formation-executor/formation-service.ts:420-435, 539-543`
- 修复：命中既有 `(planId,version)` 时校验 `workId/scenarioId/digest`，不一致拒绝。

### C-43 [P2][待复核] 缺陷模式验证 `verifierRoleId` 取自请求体，可绕过独立岗位验证；先查后改无事务
- 位置：`packages/platform-control/src/review/defect-pattern-store.ts:130-152`、`review/defect-pattern.ts:90-96`
- 修复：`verifierRoleId` 从服务端主体解析并校验；事务 + 行锁 + `AND state='CANDIDATE'`。

### C-44 [P2][待复核] 缺陷模式候选表无唯一约束，并发提出产生重复候选行
- 位置：`packages/platform-control/src/review/defect-pattern-store.ts:36-53, 101-117`
- 修复：加 `UNIQUE(owner_role_id, finding_key)`（或部分唯一索引），改 `ON CONFLICT DO UPDATE`。

### C-45 [P2][待复核] 问题台账乐观并发校验无事务先查后写，多进程丢更新
- 位置：`packages/platform-control/src/review/issue-ledger-store.ts:47-63`、`wiring/ledger-wiring.ts:41-43`
- 修复：`issueLedgerSave` 自带事务 + 行锁或 `UPDATE ... WHERE revision=?` 检查影响行数。

### C-46 [P2][待复核] curation 幂等冲突回退按标题全局查 Work，未限定项目/租户
- 位置：`packages/platform-control/src/learning/knowledge-curation-dispatch.ts:194-205`
- 修复：回退结果须满足 `projectId/appId/orgId/createdBy` 一致。

### C-47 [P2][待复核] `appendAnswer` 在 PG 上 `BEGIN IMMEDIATE` 退化，查 MAX→插入并发冲突
- 位置：`packages/platform-control/src/api-data/issue-answer-store.ts:26-44, 84-98`
- 修复：行锁或唯一约束冲突转换为 `ISSUE_REVISION_STALE`。

### C-48 [P2][待复核] 绑定命令租户核对在 `tenantId` 缺失时 fail-open 并仍发起远端绑定调用
- 位置：`packages/platform-control/src/run-command/bind-knowledge-handler.ts:155-163, 205-218, 234-246`
- 修复：`tenantId` 缺失直接 `failRun`，不发起远端调用；入队侧强制必填。

---

## 二、知识服务（platform-knowledge）

### K-01 [P0][已复核] PG 全文检索跨租户泄漏摘要/正文/状态
- 位置：`packages/platform-knowledge/src/pg/store/search.ts:158-191, 200-208`、`packages/platform-knowledge/pg/knowledge-schema.sql:185`
- 证据：`matched` 带 `tenantClause`，但 `newest` 只按 `id` 分组，`JOIN knowledge_revisions r ON r.id=x.id AND r.revision=n.revision` 无租户过滤；正文批量查询 `SELECT * FROM knowledge_revisions WHERE (id, revision) IN (...)` 也无租户过滤。schema 唯一索引为 `UNIQUE(org_id,region,id,revision)`，允许两租户同 `id+revision`。
- 影响：`refs` 混入他租户 `digest/state`，`items` 的 `byRef` Map 可能被他租户正文覆盖；`total` 虚增、分页错位。
- 修复：JOIN 与正文查询都加租户条件，Map 键含租户或仅取当前租户行。

### K-02 [P1][已复核] 撤回/重验/水位查询缺租户过滤
- 位置：`packages/platform-knowledge/src/pg/store/release.ts:147-153, 194-201`、`packages/platform-knowledge/src/pg/snapshot-readonly.ts:93-118`、`packages/platform-knowledge/src/validation.ts:750`
- 证据：`releaseWithdrawal` 按 `knowledge_id,revision` 全局查且 `knowledge_release_withdrawals` 表无 `org_id/region` 列（`knowledge-schema.sql:327-334`）；`snapshotFromRelease` 的撤回查询、修订回表 `[0]`、`knowledge_revalidation_requests` 查询均无租户过滤；`MAX(revision)` 水位取全库。
- 影响：他租户的撤回/待重验会让本租户同 `id@revision` 被误判撤回/剔除（拒绝服务）；修订回表取任意租户行；水位可能取到他租户修订号。
- 修复：撤回表补租户列与唯一键，各查询统一带租户条件。

### K-03 [P1][已复核] 发布快照合并 project 域条目时绕过撤回与待重验闸门
- 位置：`packages/platform-knowledge/src/pg/snapshot-readonly.ts:122-147`
- 证据：`projectRows` 只按 `state='ACTIVE'` 与最新修订过滤，未排除 `knowledge_release_withdrawals` 与 `state='OPEN'` 的 `knowledge_revalidation_requests`。
- 影响：已撤回或待重验的 project 专属知识被并入只读快照参与消费。
- 修复：并入前复用与清单条目相同的撤回/重验判定。

### K-04 [P1][已复核] 验证结局 sequence 自分配竞态，`ON CONFLICT DO NOTHING` 静默丢行
- 位置：`packages/platform-knowledge/src/pg/store/validation.ts:94-106`、`packages/platform-knowledge/pg/knowledge-schema.sql:103-105`
- 证据：`VALUES((SELECT COALESCE(MAX(sequence),0)+1 ...), ...) ON CONFLICT DO NOTHING`；`sequence` 为 `GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY`，`idempotency_key` 另有 `UNIQUE`。并发写入可能撞 `sequence` 主键，冲突被静默吞掉并返回 `false`。
- 影响：合法验证结局行丢失，验证/激活证据链缺行；调用方忽略返回值。
- 修复：改用 identity 默认值或 `ON CONFLICT (idempotency_key) DO NOTHING`，检查返回值。

### K-05 [P1][待复核] 反馈账查询无租户过滤，跨租户返回同 ID 反馈
- 位置：`packages/platform-knowledge/src/pg/store/core-crud.ts:147-162`、`packages/platform-knowledge/src/feedback-ledger.ts:90-111`
- 证据：`feedbackList` 仅按 `knowledge_id` 查询，无 `org_id/region` 条件。
- 修复：按上下文命名空间过滤。

### K-06 [P1][已复核] `/project-profile` 忽略主体，任意认证方可跨租户读项目档案
- 位置：`packages/platform-knowledge/src/http.ts:968-975`、`packages/platform-knowledge/src/service.ts:2583-2586`
- 证据：handler 内 `void principal`；`service.projectProfile` 按 `projectId` 全局查 `profileForRetrieval`。该路径不在 `SERVICE_ROUTES/CONTROL_READ_ROUTES`（`http.ts:1236-1272`）。
- 影响：任意已认证主体可枚举/读取任意项目档案（草稿修订、EDC 族/分期/方案版本等元数据）。
- 修复：限定 `operator/service` 或做项目归属授权，并按租户查询。

### K-07 [P1][已复核] `/retrieval/calls` 跨租户且回显原始查询词
- 位置：`packages/platform-knowledge/src/http.ts:565-580`、`packages/platform-knowledge/src/service.ts:3502-3505`、`packages/platform-knowledge/src/pg/store/retrieval-calls.ts:45-48`
- 证据：按 `run_id` 全局查询，无租户/插件过滤；响应返回 `query: call.query`。
- 影响：operator/service 可跨租户读取检索调用账及查询原文、命中/加载修订标识。
- 修复：表补租户/插件列并过滤；响应不回显查询原文。

### K-08 [P1][待复核] 验证证据/回执/权限表无租户维度，跨租户复用验证证据
- 位置：`packages/platform-knowledge/src/pg/store/citations.ts:94-141`、`packages/platform-knowledge/pg/knowledge-schema.sql:31, 53-64, 89-99`
- 证据：`knowledge_validations`、`knowledge_receipts`、`knowledge_receipt_permissions` 无 `org_id/region`，查询仅按 `knowledge_id,revision`。
- 修复：补租户列或 JOIN 修订表校验租户。

### K-09 [P1][待复核] `recordChangeImpact` 非事务且无租户，跨租户同名时审计抛错导致部分写入
- 位置：`packages/platform-knowledge/src/pg/store/change-impact.ts:31, 77-94`、`packages/platform-knowledge/src/pg/store/audit-chain.ts:48-51`
- 修复：补租户透传；三处写入放同一事务；`auditChain.event` 必传 namespace。

### K-10 [P2][待复核] 学习预算上限常量 100%，与 20% 设计上限不符
- 位置：`packages/platform-knowledge/src/learning/learning-budget-schema.ts:8-9`、`packages/platform-knowledge/pg/knowledge-schema.sql:566`
- 证据：`LEARNING_BUDGET_MAX_CAP_PCT = 100`，DB CHECK `cap_pct <= 100`。
- 修复：上限改为 20 并同步 DB CHECK。

### K-11 [P2][待复核] 预算 CAS 失败被静默忽略
- 位置：`packages/platform-knowledge/src/pg/store/usage-facts.ts:132-152`
- 证据：`releaseSucceeded` 不检查 `changes`；`tryReserveSucceeded` CAS 失败直接返回 `false`。
- 修复：归还用原子递减；预留冲突重试；预留后异常路径归还。

### K-12 [P2][待复核] 异地模型路由驻留判定缺区域时 fail-open
- 位置：`packages/platform-knowledge/src/residency/region-residency.ts:91-96`
- 证据：`entryRegion` 或 `requestRegion` 缺失即 `allow`。
- 修复：缺区域应拒绝或要求显式批准。

### K-13 [P2][待复核] 租户命名空间读写口径不一致（`'default'` vs `''` vs NULL）
- 位置：`packages/platform-knowledge/src/pg/store/audit-chain.ts:53-55`、`packages/platform-knowledge/src/pg/store/events.ts:18`、`packages/platform-knowledge/src/pg/store/citations.ts:58, 72-73`、`packages/platform-knowledge/src/pg/store/release.ts:225-226, 249-250`
- 影响：写入 `org_id='default'`、读取过滤 `org_id=''` 永不命中，临床复核事件/引用/影响索引读空。
- 修复：统一规范化函数读写共用。

### K-14 [P2][待复核] NULL/`''` 租户旧行对所有租户 fail-open 可见
- 位置：`packages/platform-knowledge/src/pg/store/search.ts:120-121`、`list-states.ts:19-20`、`core-crud.ts:128-133`、`pg/snapshot-readonly.ts:46-47`
- 修复：有租户上下文时要求精确匹配，旧行显式迁移归属。

### K-15 [P2][待复核] 档案确认 TOCTOU
- 位置：`packages/platform-knowledge/src/pg/store/profile-confirm.ts:59-72`
- 证据：修订/状态检查在事务外，事务内无条件 UPDATE。
- 修复：检查与 CAS 更新同事务。

### K-16 [P2][待复核] `nextBindingEpoch` 全表扫描 + 无保护 `JSON.parse`
- 位置：`packages/platform-knowledge/src/pg/store/misc.ts:18-28`
- 修复：包裹解析异常并持久化水位/聚合查询。

### K-17 [P2][待复核] taxonomy 术语登记无事务/唯一约束，并发重复别名
- 位置：`packages/platform-knowledge/src/pg/store/taxonomy.ts:148-171`
- 修复：事务 + 锁或归一键唯一索引。

### K-18 [P2][待复核] `knowledge_tags` 主键缺 region；FTS facet 子查询无租户过滤
- 位置：`packages/platform-knowledge/pg/knowledge-schema.sql:148-152`、`packages/platform-knowledge/src/pg/store/search.ts:170-173`
- 修复：主键补 region；facet 子查询加租户条件。

### K-19 [P2][已复核] 生产环境 `/learning/captures/by-run` 被兜底分支永久拒绝
- 位置：`packages/platform-knowledge/src/http.ts:1663-1673`
- 证据：路径不以 `/learning/cases/` 开头、也不等于 `/learning/capture-safe`，生产下落入 `else if (production && path.startsWith('/learning/')) throw new Error('LEARNING_PROJECT_FORBIDDEN')`。
- 影响：控制面对学习沉淀回执的只读核验在生产恒失败。
- 修复：为该路径补显式分支（含 `requireLearningProject`）或兜底排除 `CONTROL_READ_ROUTES`。

### K-20 [P2][待复核] 固定消费模式 `scopes` 为空时作用域校验 fail-open
- 位置：`packages/platform-knowledge/src/consume-plugin.ts:46-48`
- 修复：`scopes` 为空直接不可用。

### K-21 [P3][待复核] 反馈账自动召回事务外读取状态、无租户
- 位置：`packages/platform-knowledge/src/feedback-ledger.ts:33, 68-82`
- 修复：事务内按命名空间重读并 CAS。

### K-22 [P3][待复核] 非临床候选缺少执行人自审隔离
- 位置：`packages/platform-knowledge/src/review.ts:283-285`
- 证据：`executorId === principal.actorId` 检查仅在 `clinicalReview` 条件内。
- 修复：移出条件或至少对内容类候选强制分离。

### K-23 [P1][已复核] 新“信号式临床语义”被下游当作 `ClinicalCorrection` 消费，学习个案复盘/归纳崩溃
- 位置：`packages/platform-knowledge/src/learning.ts:154-172`、`packages/platform-knowledge/src/learning/clinical-patterns.ts:6-10, 24-26, 164-169`、`packages/platform-knowledge/src/service.ts:2746`
- 证据：`parseSignalClinicalSemantics` 产出 `{ roleId, scenario?, artifactRef, artifactDigest, clinical: normalizeSignalSummary(...) }` 并 `as unknown as LearningCaseEventSemantics`；`clinical-patterns.correction()` 直接把 `semantics.clinical` 当 `ClinicalCorrection` 用，读取 `c.edc/c.baseline/c.visit/c.form/c.field/c.condition/c.before/c.after` 均为 `undefined`。
- 影响：`clinicalReviewWindow` 的 `digest([...c.edc...])` 遇 `undefined` 抛 `KNOWLEDGE_NON_JSON_VALUE`；`platform_knowledge_learning_case_dispose` 先写库再抛错，模型看到失败但状态已变；`summarizeClinicalPatterns` 访问 `semantics.evidence.artifactRef` 抛 `TypeError`。
- 修复：定义判别联合（`kind: 'correction' | 'signal'`）；信号式个案走独立分支，不进入纠正语义消费路径。

### K-24 [P1][已复核] `/acceptance/operator` 未校验 `principal.pluginIds`，可跨插件注册套件并激活候选
- 位置：`packages/platform-knowledge/src/operator-acceptance.ts:40-45, 70-74`、`packages/platform-knowledge/src/http.ts:677`
- 证据：仅校验 `principal.kind === 'operator'`，不校验 `principal.pluginIds?.includes(pluginId)`；`service.registerValidator` 无主体校验。
- 影响：受限 operator 可将 body 中 `pluginId` 换成同租户其它插件，注册临时验收套件并 `validate()` 激活其 CANDIDATE。
- 修复：入口与 `service.validate/registerValidator` 强制校验 `pluginIds`（及 `allowedProjects`），拒绝用 `KNOWLEDGE_SCOPE_ESCALATION`。

### K-25 [P2][已复核] 学习停用开关对普通学习个案开案入口失效
- 位置：`packages/platform-knowledge/src/service.ts:2645-2652`、`packages/platform-knowledge/src/http.ts:436-438`
- 证据：`if (input.sourceEvent?.semantics?.clinical !== undefined) this.ensureLearningEnabled(context)`；HTTP 普通开案路由明确拒绝带 `semantics.clinical` 的事件，故该分支永不执行。
- 影响：`LEARNING_DISABLED` 期间仍可新建普通个案，与其它 capture 入口 fail-closed 行为不一致。
- 修复：`learningCaseOpen` 入口无条件调用 `ensureLearningEnabled`。

### K-26 [P2][待复核] `captureFromProjection` 临床别名判定早于信号生成，临床事件仍用裸 eventId/明文 runId 且跳过冲突校验
- 位置：`packages/platform-knowledge/src/service.ts:1267-1283, 1299, 1313-1319`
- 证据：`:1269` 读 `sourceEvent.semantics?.clinical` 时控制面临床事件尚未带 semantics（由 `:1313` 的 `dispatchLearningSignal` 生成），`clinical` 恒 `undefined`。
- 影响：投影键未用租户别名、`detail` 落明文 `runId`、重放跳过 outcome/sourceDigest 冲突检查。
- 修复：提前判定临床事件（含 `context.roleId`）再计算 eventId/sourceDigest。

### K-27 [P2][已复核] operator 验收构造的 validator 主体丢失 orgId/region，租户记录再验证无法完成
- 位置：`packages/platform-knowledge/src/operator-acceptance.ts:72-74`、`packages/platform-knowledge/src/validation.ts:135-137`
- 证据：`operatorValidator = { actorId: 'operator:'+..., kind: 'validator' }` 不带 org/region；`validate` 中 OPEN 再验证要求 `principal.orgId === record.orgId && principal.region === record.region`。
- 影响：带 orgId/region 的记录发起重验后，operator 验收恒抛 `KNOWLEDGE_ACTIVATION_NOT_ALLOWED`。
- 修复：透传主体 orgId/region。

### K-28 [P2][待复核] 其它治理读入口未执行 `principal.pluginIds` 上限；`learningCasesByRun` 可跨项目读取
- 位置：`packages/platform-knowledge/src/service.ts:1107-1115, 2688-2703, 2860-2862, 2943-2952, 2969-2971`
- 证据：`/knowledge/read` 无 `pluginIds` 校验；`/learning/captures/by-run` 无 `pluginIds` 校验且未传 `projectId` 时 SQL 不加项目条件；模板入口只校验 `kind`。
- 影响：受限 operator/service 可读同租户其它插件 CANDIDATE 正文、其它项目个案与提案正文、操作其它插件模板资产。
- 修复：统一校验 `principal.pluginIds`；明确 `learningCasesByRun` 是否要求 `projectId` 必填。

### K-29 [P3][已复核] `standardsForRole` 原型链键误命中导致 TypeError
- 位置：`packages/platform-knowledge/src/clinical-standards.ts:361-364`
- 证据：`const ids = ROLE_STANDARD_IDS[roleId]; if (!ids) return ...`，`roleId='constructor'` 时取到 `Object` 构造函数，随后 `ids.includes` 抛错。
- 修复：`Object.hasOwn(ROLE_STANDARD_IDS, roleId)`。

### K-30 [P3][待复核] 卫生检查“分期排除”正则在多位数字上回溯失效
- 位置：`packages/platform-knowledge/src/hygiene.ts:54, 58`
- 证据：`\d{1,4}(?!\s*期)` 对“中心12期”回溯匹配 `1`，负向断言通过。
- 修复：`\d+(?!\d)(?!\s*期)` 等固定回溯写法。

### K-31 [P3][待复核] `isPermissionExpired` 对非法 `expiresAt` fail-open
- 位置：`packages/platform-knowledge/src/validation-protocol.ts:218-221`
- 证据：`Number.isFinite(expires) && nowMs >= expires`，`NaN` 返回 `false`（未过期）。
- 修复：`!Number.isFinite(expires) || nowMs >= expires`。

### K-32 [P3][待复核] v1 旧回执兼容重放未带入绑定 EDC，合法重试被判形状非法/已提案
- 位置：`packages/platform-knowledge/src/service.ts:587-590, 652-653`
- 修复：v1 分支用 `sourceEdc` 重建 body。

---

## 三、运行时 / 身份 / 可视化 / 工作簿

### R-01 [P0][已复核] 可视化交付 HTML 属性注入（divider 样式未转义）
- 位置：`packages/platform-viz/src/render.ts:110-119`、`packages/platform-viz/src/spec.ts:284-314`
- 证据：`titleColor/titleSize/subTitleColor/subTitleSize/align` 直接拼入 `style="..."`，未走 `escapeHtml`；`validateLayout` 只校验 `kind/x/y/w/h`，不校验 `divider.style`。
- 触发：模型或外部输入的 `ChartSpec/Layout` 中 `style.align='left"><script>…'` 等。
- 影响：写入 `page.html` 的存储型 XSS，打开交付页即执行任意脚本。
- 修复：对颜色/字号/对齐做白名单校验并在渲染时转义 CSS 值。

### R-02 [P1][已复核] XLSX 解析先物化稠密矩形再校验行列上限
- 位置：`packages/platform-viz/src/xlsx.ts:63, 68, 102-130, 143-158`
- 证据：`gridFromCells` 按 `firstRow..lastRow × 1..lastColumn` 构造完整二维数组，行/列上限检查在物化之后。
- 影响：仅含 `A1` 与 `A1048576` 两格的工作簿即可触发百万行数组分配（OOM/阻塞）。
- 修复：物化前检查跨度上限，或使用稀疏结构并在超限时直接报错。

### R-03 [P2][已复核] `markStep` 不校验步骤状态，UNKNOWN 步骤可被直接置 DONE
- 位置：`packages/platform-runtime/src/formation/step-claim.ts:22-26, 60-71`
- 证据：`UNKNOWN` 保留 `activeRunId`，`markStep` 仅比对 `activeRunId` 不检查 `step.state === 'RUNNING'`。
- 影响：内核层可绕过 `resolveUnknownStep` 的证据必填与 resolutions 审计；当前唯一生产调用方 `onStepRunTerminal`（`formation-executor.ts:362-401`）受 `attempt.outcome === null` 栅栏保护，属防御纵深缺陷。
- 修复：`markStep` 要求 `step.state === 'RUNNING'`。

### R-04 [P2][已复核] 企业断言校验器不验签，伪造 issuer 即可通过（潜在误用面）
- 位置：`packages/platform-identity/src/enterprise/assertion.ts:77-95`
- 证据：`parseTrustedAssertion` 后仅校验 `issuer/audience/...`，无签名/重放校验即返回 `{ ok: true, assertion }`；同包 `assertion.ts` 另有 `verifySignedAssertion`。当前全仓仅测试引用该函数，尚未接入生产准入路径。
- 影响：一旦被当作准入实现接线，攻击者构造 JSON 即可伪造身份（接口层面 fail-open）。
- 修复：函数内接入验签，或在返回类型中强制标记未验签并禁止用于准入。

### R-05 [P2][已复核] 交接件接收接受“未来修订”
- 位置：`packages/platform-runtime/src/handoff/accept.ts:49-54`
- 证据：只拒 `artifact.sourceRevision < probe.currentRevision`，注释要求“等于当前修订才接受”。
- 影响：`sourceRevision > currentRevision` 的错配交接件被放行。
- 修复：改为 `!==`（或另给 `HANDOFF_SOURCE_REVISION_AHEAD` 拒绝码）。

### R-06 [P2][待复核] 预算降级分层去重 `taken` 提前求值，步骤重复进入停止清单
- 位置：`packages/platform-runtime/src/execution-limits/degrade-order.ts:68-92`
- 证据：`tiers` 的三个 `filter` 在构造时求值（此时 `taken` 恒空），循环内只 `add` 不复查。
- 修复：循环内 `if (taken.has(step.stepId)) continue;` 或惰性求值。

### R-07 [P2][待复核] 决定包时间解析 `NaN` 失败开放
- 位置：`packages/platform-runtime/src/decision/decision-package.ts:107-112, 138, 171`
- 证据：`toEpochMs` 对非法日期返回 `NaN`，`NaN <= NaN`、`NaN >= x` 均为 `false`，使有效期校验与到期判定被绕过。
- 修复：`toEpochMs` 对 `NaN` 抛 `VALIDITY_INVALID`，校验 `validUntil/createdAt/at`。

### R-08 [P2][待复核] 恢复栅栏状态机缺阶段校验，且原地修改入参
- 位置：`packages/platform-runtime/src/operations/recovery-fence.ts:79-85, 98-108`
- 证据：`confirmWriterFenced` 未要求 `DRAINING`，`resumeServing` 未要求 `RECOVERING`，`recordExternalCheck` 任意阶段可写。
- 修复：补齐阶段校验并返回新冻结对象。

### R-09 [P2][待复核] 真实用户准入未校验许可生效时间
- 位置：`packages/platform-identity/src/enterprise/admission.ts:223-229, 277`
- 证据：`decideRealUserAdmission` 的 `live` 过滤缺 `grant.issuedAt <= now`（`findValid` 有）。
- 修复：补生效时间判断并补测。

### R-10 [P2][待复核] XLSX 写出未转义属性引号，工作表名可破坏/注入 XML
- 位置：`packages/platform-viz/src/xlsx-write.ts:62-64, 110`
- 证据：`escapeXml` 只替换 `& < >`，`<sheet name="${escapeXml(sheetName)}">` 中 `"` 可闭合属性。
- 修复：增加 `"`/`'` 转义，并清洗 Excel 非法工作表名字符/长度。

### R-11 [P2][待复核] 单步骤队形无法通过收尾门禁
- 位置：`packages/platform-runtime/src/formation/finalize.ts:11-16, 31-34`（对照 `formation-state.ts:175-179`）
- 证据：单步骤队形无 `review` 步骤，`assertFinalizable` 对 `review === undefined` 必返 `REVIEW_FAILED_NOT_RELEASABLE`。
- 修复：明确单步骤放行口径（跳过复核门或强制补 review 步骤）。

### R-12 [P2][待复核] 知识引用角色可见性空数组 fail-open
- 位置：`packages/platform-runtime/src/review/citation-check.ts:107-113`
- 证据：`entry.visibleToRoles.length > 0` 才检查，空数组跳过校验。
- 修复：空数组按“无角色可见”判违规，或用 `undefined` 表达公开。

### R-13 [P2][待复核] 可见面脱敏不递归嵌套数组
- 位置：`packages/platform-runtime/src/review/visibility.ts:84-87`
- 证据：数组元素仅当 `isJsonObject` 时递归，元素为数组时原样保留。
- 修复：抽出统一递归处理嵌套数组。

### R-14 [P2][待复核] `aggregateCells` 用展开运算符求 MIN/MAX，大数据集栈溢出
- 位置：`packages/platform-viz/src/option.ts:64-67`、`spec.ts:158-163`、`store.ts:28-32`
- 证据：`Math.min(...numbers)`；`validateDataset` 不限制行数。
- 修复：改 `reduce`，并在数据集校验中加行数/单元格上限。

### R-15 [P2][待复核] RBQM HTTP 客户端无超时/取消信号
- 位置：`packages/platform-viz/src/rbqm-http.ts:97-101, 121, 129, 150, 203`
- 证据：登录、JSON 接口、上传、`assertEnvironment` 的 `fetch` 均未传 `AbortSignal`/超时。
- 影响：服务端挂起时工具线程无限阻塞；另 `saveDiagramsData/executeDiagramsSql` 仅用正则黑名单做系统表防护（`:476, :493`）。
- 修复：统一加 `AbortSignal.timeout`；系统表防护改白名单。

## 四、业务插件与脱敏服务

### P-01 [P1][已复核] dm-listing/dm-dvp 读工具接受模型任意 `directory`，可读取并回传任意本地文件
- 位置：`plugins/dm-listing/src/index.ts:339-345, 378-385`、`plugins/dm-listing/src/project.ts:75-84, 108-114`、`plugins/dm-dvp/src/index.ts:1430-1432, 1582-1589, 1649-1660`
- 证据：`directory` 为模型可控参数，工具层无允许根白名单；`locate()` 只保证目标在模型自选的 `root` 内，非文本文件以 base64 返回。
- 影响：模型或被注入内容可将 `directory` 指向用户主目录/其他项目，读取任意文件（凭据、配置、其他项目数据）回传模型。
- 说明：与平台“边界由部署层受控清单实施”的架构规则相关，但当前工具层无任何根目录约束，需确认部署层确实提供了文件清单/沙箱；否则为高危数据外泄通道。
- 修复：由部署层注入允许根目录白名单并逐次校验，拒绝系统目录/用户主目录。

### P-02 [P1][已复核] compare 工具 `baselinePath` 未限定工作目录，可读任意 xlsx 并落盘到工作区
- 位置：`plugins/dm-dvp/src/compare/tool.ts:81, 85-92`、`plugins/dm-dvp/src/compare/index.ts:85, 94-96, 214-227`
- 证据：仅 `generatedPath`/`outDir` 做 `isWithin(cwd, ...)`，`baselinePath` 只做 `assertXlsxFile`；对比结果把 baseline 整行单元格写入 `outDir/round-<id>-full-diff.xlsx`。
- 影响：宿主任意 `.xlsx` 内容可被读出并转存进工作区，形成模型可读的外泄通道。
- 修复：`baselinePath` 同样执行 `isWithin(cwd, ...)` 或限定到显式授权输入根。

### P-03 [P1][已复核] compare `canonicalPath` 对不存在路径不做祖先 realpath，符号链接可逃逸 outDir 边界
- 位置：`plugins/dm-dvp/src/compare/tool.ts:39-53, 88-108`
- 证据：`existsSync(resolved)` 为 false 时直接返回 `resolved`；工作区内符号链接 `link -> 外部目录` 配合 `outDir: "link/newsub"` 可通过 `isWithin`，随后 `mkdirSync(recursive)` 与产物写入落到工作区外。
- 修复：对不存在路径逐级向上 realpath 已存在祖先再拼回；创建目录后再次校验真实路径。

### P-04 [P2][已复核] `dm_dvp_read_protocol` 路径检查仅字符串前缀，符号链接可逃逸
- 位置：`plugins/dm-dvp/src/protocol.ts:46-55, 437`
- 证据：`resolve(base, protocolPath)` 前缀校验后直接 `statSync/readFileSync`，未 realpath/lstat 拒符号链接。
- 修复：realpath 后再比较前缀并拒绝 symlink。

### P-05 [P2][已复核] bulk/coverage 文件引用仅字符串前缀检查，符号链接可逃逸目录
- 位置：`plugins/dm-dvp/src/input.ts:412-423, 435-445`
- 证据：只对 `base` 做 `realpathSync`，`resolve(base, ref)` 前缀校验后直接读取；目录内 `rules.json -> 外部文件` 可越界读取。
- 修复：对 `target` 做 realpath 比较并拒绝 symlink。

### P-06 [P2][待复核] PDF FlateDecode 解压无上限，压缩炸弹可打爆内存
- 位置：`plugins/dm-dvp/src/protocol.ts:145-150`
- 证据：`unzlibSync/inflateSync` 无输出长度上限，仅限制压缩后文件大小。
- 修复：流式 inflate + 输出硬上限，超限计入 `inflateFailures`。

### P-07 [P2][已复核] `dm_dvp_write_workbook` 写一次契约存在 await 竞态
- 位置：`plugins/dm-dvp/src/index.ts:1743-1760`
- 证据：`writtenWorkbooks.get(baseDir)` 检查后 `await deriveAlsInputExpectation(...)`，写盘与 `writtenWorkbooks.set` 在 await 之后；并发两次调用都通过检查。
- 修复：await 前占位（writing 标记），失败回滚。

### P-08 [P2][待复核] T1 `FUTURE_DATE` 物化的 `TODAY()` 不被 fire-when 方言解析，规则写入必被阻断
- 位置：`plugins/dm-dvp/src/coverage.ts:273-276`、`plugins/dm-dvp/src/firewhen.ts:130-137, 218-227`、`plugins/dm-dvp/src/rules.ts:165-170`
- 证据：物化 `logic = "${p.field} > TODAY()"`，parser 的 `parseOperand` 不处理函数调用，`(` 触发 `TRAILING_TOKENS` → `freeform` → `LOGIC_NOT_STRUCTURED` 阻断。
- 修复：方言支持 `TODAY()` 或改用可解析表达并补用例。

### P-09 [P2][待复核] compare 自研 XLSX/ZIP 解析无解压上限，行/列引用无界
- 位置：`plugins/dm-dvp/src/compare/workbook.ts:14-31, 80-103, 217-221`
- 证据：`inflateRawSync` 无上限；`<row r="1000000000">` 直接撑大 `grid`；列索引巨大触发 `Array.from` 巨量分配；ZIP 偏移无越界检查。
- 修复：有界 inflate；校验行列上限（1,048,576 × 16,384）后再写稀疏结构。

### P-10 [P2][待复核] 母本移植对模板 ZIP 全量解压且本地 `templatePath` 无大小上限
- 位置：`plugins/dm-dvp/src/template-xlsx.ts:322-327`、`plugins/dm-dvp/src/write.ts:740-742`
- 修复：模板文件大小上限、条目数/解压总大小上限，超限拒绝。

### P-11 [P2][待复核] ALS 计数按 1000 行分窗但每窗重开整簿，空窗提前终止会漏行
- 位置：`plugins/dm-dvp/src/inputs.ts:289-292, 362-379`
- 证据：每窗 `readInputWorkbook` 重新读文件并 `Workbook.open`（最多 200 次）；`cells.length === 0` 即 `break`。
- 影响：性能放大；中间空窗后漏计 ALS 行，导致覆盖度校验误判。
- 修复：单次打开复用；空窗不作为终止条件。

### P-12 [P2][待复核] `parse.ts` 对大表使用 `Math.max(...spread)` 栈溢出
- 位置：`plugins/dm-dvp/src/parse.ts:105-113, 132-148`
- 修复：改循环归约求最大值。

### P-13 [P2][待复核] compare 对 ambiguous 规则处理不一致，覆盖计数与明细/配对口径漂移
- 位置：`plugins/dm-dvp/src/compare/rules.ts:193-203`、`plugins/dm-dvp/src/compare/pairing.ts:75-94`
- 证据：覆盖集合排除 generated 侧 ambiguous，但 `unmatchedGenerated` 与 entity 层配对未排除。
- 修复：两侧统一口径，ambiguous 不参与覆盖键与任何配对。

### P-14 [P3][已复核] AES zip 回退 7z 时密码进入命令行参数
- 位置：`plugins/dm-listing/src/archive.ts:249-250, 295`
- 证据：`runSevenZip(exe, ['x','-y',`-p${pw}`,`-o${staging}`,zipPath])`。
- 影响：同机进程/审计日志可读取解压密码。
- 修复：避免 argv 传密（stdin/受限临时文件），日志脱敏。

### P-15 [P3][待复核] `writeMinimalXlsx` 未转义属性双引号、未处理重名 sheet
- 位置：`plugins/dm-dvp/src/compare/workbook.ts:135, 159, 268`
- 修复：属性转义 `"`→`&quot;`，sheet 名清洗后唯一化并限制 31 字符。

### P-16 [P1][已复核] 脱敏服务去重按 (text,type) 合并、重叠实体倒序替换，原文残留与占位符损坏
- 位置：`deid-service/app.py:181-205`
- 证据：`deduplicate` 以 `(e.text, e.type)` 为键只保留一条；`replace_entities` 按 `-start` 倒序用旧偏移切片，重叠实体（规则整段 match 与 LLM 子串）导致错位替换。
- 影响：同文本多处出现只替换一处；重叠时残留原文 PII、占位符损坏。
- 修复：去重键改 span；重叠消解（最长/合并区间）；规则实体记录捕获组 span。

### P-17 [P1][已复核] 脱敏长文本固定分块切断实体，LLM 仅替换首次出现
- 位置：`deid-service/app.py:167, 211-223`
- 证据：`CHUNK_SIZE=2000` 固定切块无重叠；跨边界实体两侧都无法匹配；`text.find(item["text"])` 只定位首次出现。
- 影响：脱敏不完整，PII 泄漏到输出。
- 修复：按句/段边界带重叠切块；`finditer` 定位全部出现。

### P-18 [P1][已复核] 脱敏页面 `innerHTML` 拼接实体文本与类型，存在 XSS
- 位置：`deid-service/app.py:489, 532`、`deid-service/app_v2.py:600-605`
- 证据：`tag.innerHTML = \`<span class="type">${e.type}</span>: ${e.text}\``；`e.type` 来自 LLM JSON 不受控。
- 影响：文档内容在服务页执行任意脚本；服务无鉴权且监听 `0.0.0.0`。
- 修复：改用 `textContent`/DOM 创建并做类型白名单。

### P-19 [P1][待复核] edc-build K7 重命名表单/夹 OID 后未同步矩阵、表头、计数与 folderRows，且无碰撞/空值校验
- 位置：`plugins/edc-build/src/kernel/conventions.ts:190-218`、`plugins/edc-build/src/kernel/compile.ts:152-154, 183-188`
- 证据：K5 先生成矩阵后 K7 改 `forms[].oid`/`folders[].oid`，矩阵 `grid.rows[0]`、`grid.header`、`matrix.formOids`、`formVisitCounts` 键、`folderRows` 仍为旧 OID；`normalizedFormOid` 不校验非空/唯一。
- 影响：生成 ALS 引用不一致、重复/空 OID，导入失败或数据错乱。
- 修复：K7 同步重写相关结构或把归一化移到 K5 前，并做唯一性/非空校验。

### P-20 [P1][已复核] `attribute_round`/`knowledge_capture` 的 `directory` 未限制在工作目录内
- 位置：`plugins/edc-build/src/kernel/attribution/index.ts:40-46, 94-100`、`plugins/edc-build/src/kernel/knowledge-capture.ts:482`
- 证据：`resolveWithinDirectory(directory, '.', ...)` 只对 `base` 做 realpath，不校验位于 `process.cwd()` 内；随后读取/写入 `round-*` 文件。
- 影响：模型可控绝对路径导致任意目录文件读取与受控名文件覆盖。
- 修复：统一走工作区包含校验。

### P-21 [P1][已复核] `dm_viz_verify`/`dm_viz_deliver` 信任模型传入的 `pairsJson`，缺省空数组即可通过验收
- 位置：`plugins/dm-viz/src/index.ts:744-752, 767-776`
- 证据：`pairs` 缺省为 `[]`，`acceptPage(bundle, [])` 无 pending 即判 pass；配对工具结果未落 store 校验（对照 `dm-participants` 的 `matchedPairs` 校验）。
- 影响：未配对/有 diff 的页面可被判 pass 并封存交付。
- 修复：配对结果写 session store，verify/deliver 强制校验完整配对结论。

### P-22 [P1][已复核] 参与者工作簿可选列 `exitWeek`/`procBeforeConsent`/`screeningDay` 永远读不到
- 位置：`plugins/dm-participants/src/data.ts:86, 112-120, 161-164`
- 证据：`PARTICIPANT_SHEETS.participants.columns` 不含这三列，读取器表头小写化后 `canon` 无法回映射为驼峰键。
- 影响：退出周次恒空、随机化前操作恒 false、筛查天数恒 0，数据静默错误。
- 修复：把三列加入 `columns` 或统一 camelCase 归一，并补导入用例。

### P-23 [P1][已复核] 设计稿提取接受模型可控 `executablePath`/任意 `url`/`storageJson`
- 位置：`plugins/dm-viz/src/index.ts:671-682`、`plugins/dm-participants/src/index.ts:664-666`、`packages/platform-viz/src/design.ts:150, 155`
- 证据：`executablePath` 可直接由工具参数指定并 `spawn`；`url` 无协议/内网限制；`storageJson` 可写任意 origin sessionStorage。
- 影响：任意程序启动、SSRF/本地文件读取、凭据外泄到外部 origin。
- 修复：`executablePath` 仅取部署配置；限制 `url` 白名单；移除或限定 `storageJson`。

### P-24 [P2][待复核] SpreadsheetML `ss:Index` 无上界，稀疏巨数组致 OOM/挂死
- 位置：`plugins/edc-build/src/edc/rave/xls.ts:61-66, 130-133`
- 修复：限制最大列索引/单元格数与输入字节上限，越界 fail-closed。

### P-25 [P2][待复核] 新表单只追加到 ALL 网格，已有合规 U_CRF 网格时不会被加入
- 位置：`plugins/edc-build/src/kernel/compile.ts:197, 220-233`、`conventions.ts:153-154`
- 修复：同步向所有 U 视图网格追加，或 K5 先校验覆盖完整性。

### P-26 [P2][待复核] 知识沉淀差异证据 `itemsRef/itemsSha256` 可省略，抄写检测被跳过
- 位置：`plugins/edc-build/src/kernel/knowledge-capture.ts:354-361, 491`
- 修复：两键改必填，缺失直接拒绝并核对 manifest sha。

### P-27 [P2][待复核] 脱敏服务无上传大小上限、无鉴权监听 0.0.0.0、全局映射无界且固定盐
- 位置：`deid-service/app_v2.py:32, 176-186, 245-246, 651`、`deid-service/app.py:282, 560`
- 修复：限制大小、默认 `127.0.0.1` + 认证、映射有界、盐用部署随机密钥。

### P-28 [P2][待复核] `draftNameOf` 日期不补零且不校验月日合法性
- 位置：`plugins/edc-build/src/kernel/conventions.ts:21-26`、`benchmark-dimensions.ts:54`
- 修复：日保留两位并用真实日期校验。

### P-29 [P2][待复核] 参与者导入错误/告警回显原始单元格值给模型
- 位置：`plugins/dm-participants/src/data.ts:75-78, 150, 191, 236`
- 修复：错误仅含列名/行号/规则/错误码，不回显值。

### P-30 [P3][待复核] 输入文件先整体读入内存再校验 16MB 上限
- 位置：`plugins/edc-build/src/kernel/tools/input-source.ts:81-84`
- 修复：先 `statSync().size` 判断再读。

## 五、工作台与前端

### W-01 [P1][已复核] 宿主代理透传客户端可伪造的 `x-dsh-*` 身份头到控制面授权预检
- 位置：`packages/platform-workbench/src/index.ts:107-114`（调用点 `:256-261, 302-307`）
- 证据：`controlIdentityHeaders` 直接复制入站请求的 `authorization/cookie/x-dsh-subject/x-dsh-org/x-dsh-region`；模型路由写前预检用该身份调控制面 `/api/models/authorization`。
- 影响：若前置网关未强制剥离/覆盖同名头，浏览器可伪造管理员主体通过写前授权，改写宿主模型路由/凭据（`baseURL`、`apiKeyEnv`）。
- 修复：工作台显式丢弃客户端传入的 `x-dsh-*`，只信任前置代理签发的值。

### W-02 [P1][已复核] 模型路由按 provider「合并」实为整对象替换，留空 key 会抹掉已有 `apiKeyEnv`
- 位置：`packages/platform-workbench/src/model-route-host.ts:319-344`
- 证据：注释宣称“空 key 保留已有 apiKeyEnv”，但 `plan.routes` 生成的 `value` 在 `key` 为空时不含 `apiKeyEnv`，而 `settings.mutate(..., [{op:'set', path:['providers', provider], value}])` 整值替换该 provider。
- 影响：编辑 provider（改 baseURL/模型）时既有 `apiKeyEnv` 与其他未提交字段被丢弃，路由失去凭据或配置。
- 修复：写入前读取当前 provider 做浅合并，保留未提交字段与既有 `apiKeyEnv`。

### W-03 [P1][已复核] ReviewPanel 未按 run 隔离，陈旧响应可导致对错误运行批准/驳回
- 位置：`packages/platform-workbench/src/client/WorkbenchPage.tsx:1812-1821, 1852-1871, 2790-2792, 4063`
- 证据：`ReviewPanel` 挂载无 `key`，`load` 无请求序号/取消守卫，`items`/`note` 不随 `runId` 重置；`decide` 用当前 `open.reviewId` 提交。
- 影响：A→B 切换时 A 的复核记录晚到覆盖 B，审批动作落到 A 的运行。
- 修复：`key={run.runId}` 或 live 守卫并重置本地状态。

### W-04 [P1][已复核] 工作协作面板无 workId 守卫，陈旧响应跨工作覆盖并可写错共享范围
- 位置：`packages/platform-workbench/src/client/work-collab-panel.tsx:309-323, 326-340, 343-357, 435-443`
- 证据：`getWork/workComments/workShareScope` 的响应直接 `setState`，无发起 `workId` 比对；`WorkConsole` 无 `key`（`WorkbenchPage.tsx:5937`）。
- 影响：A 的评论/范围晚到显示在 B 上；`shareWork(B.workId, {scope: A.scope, expectedRevision: revision})` 可能把 A 的更宽范围写到 B。
- 修复：请求序号/AbortController + `workId` 变化清空状态。

### W-05 [P2][已复核] `hashToView` 未捕获 `decodeURIComponent` 异常，畸形深链致整页崩溃
- 位置：`packages/platform-workbench/src/client/view-state.ts:101-103`（调用点 `WorkbenchPage.tsx:5552, 5674`）
- 影响：`#/work/%E0%A4%A` 抛 `URIError` 发生在渲染期，React 白屏。
- 修复：逐个 `decodeURIComponent` 包 try/catch，非法返回 `null`。

### W-06 [P2][待复核] 工作详情 `loadArtifacts` 无过期响应守卫，切换运行显示/下载另一运行成果
- 位置：`packages/platform-workbench/src/client/WorkbenchPage.tsx:2420-2435, 2496-2502, 2874`
- 修复：比较当前 `selectedRunId` 丢弃过期响应。

### W-07 [P2][待复核] 交付包审计抽屉响应竞态
- 位置：`packages/platform-workbench/src/client/WorkbenchPage.tsx:3067-3073`
- 修复：闭包记录请求包 id，仅与当前 `auditPkg` 一致时写入。

### W-08 [P2][待复核] 新建工作表单 `loadCatalog/loadSpaces` 无过期守卫，目录翻页无上限
- 位置：`packages/platform-workbench/src/client/WorkbenchPage.tsx:1058-1102`
- 修复：请求序号/Abort；翻页加页数上限并检测游标不前进。

### W-09 [P2][待复核] InteractionPanel 切换运行不清空状态、响应无守卫
- 位置：`packages/platform-workbench/src/client/WorkbenchPage.tsx:1625-1654, 2811-2816`
- 修复：`runId` 变化清空 `items/values` 并加 live 守卫。

### W-10 [P2][已复核] enterprise-workbench 下载链接未拒绝 `.`/`..` 段
- 位置：`apps/enterprise-workbench/src/app.mjs:61`
- 证据：`a.name.split('/').map(encodeURIComponent).join('/')`，`encodeURIComponent('..') === '..'`，浏览器按 URL 规范折叠路径。
- 修复：拒绝 `.`/`..` 段（与平台版 `reports.ts:77-85` 同口径）。

### W-11 [P2][已复核] enterprise-workbench 问答选项只认 `{label}`，字符串选项渲染为空
- 位置：`apps/enterprise-workbench/src/app.mjs:60`（契约 `packages/platform-workbench/src/api.ts:642`）
- 证据：`o.label` 在字符串选项下为 `undefined` → 空 label/value。
- 修复：`typeof o === 'string' ? o : o?.label ?? ''`。

### W-12 [P2][待复核] 四轴事实页切包不清理旧数据且无响应守卫
- 位置：`packages/platform-workbench/src/client/deliverable-axis-page.tsx:122-136`
- 修复：请求开始清空 `data` 并用序号丢弃过期响应。

### W-13 [P2][待复核] 训练轮次切换后 ArmPanel 保留旧 `armId`/草稿
- 位置：`packages/platform-workbench/src/client/training-rounds-panel.tsx:673-725, 862-864`
- 影响：绑定/评分可能写到上一轮的臂。
- 修复：`key={selected.roundId}` 或 `useEffect` 重置本地状态。

### W-14 [P2][待复核] 抽检影响范围与决定包详情异步展开无过期守卫
- 位置：`packages/platform-workbench/src/client/spot-check-page.tsx:122-143`、`decision-inbox-panel.tsx:317-327`
- 修复：按选中 id/序号丢弃过期响应，切换时先清空。

### W-15 [P3][待复核] `WorkbenchApi.call` 非 JSON/畸形头无兜底，导出无超时且逐行 `JSON.parse` 未捕获
- 位置：`packages/platform-workbench/src/api.ts:1055, 1061, 1512-1539, 1860-1870`
- 修复：解析包 try/catch；导出接入超时/Abort 并逐行容错。

## 六、脚本与部署

### S-01 [P1][已复核] 计量代理请求体超过 2MB 被截断后仍按原样转发
- 位置：`scripts/lib/llm-metering-proxy/forwarder.mjs:10, 42-47, 121`
- 证据：`req.on('data')` 仅在 `requestBytes + chunk.length <= REQUEST_BODY_CAP` 时收集 chunk，随后 `upstreamReq.end(Buffer.concat(requestChunks))` 转发被截断的请求体，`content-length` 仍为原值。
- 影响：大于 2MB 的模型请求（长对话/工具结果）上游收到截断 JSON，挂起或 400；与注释“不影响转发”相反。
- 修复：转发流全量 pipe，仅对计量副本截断。

### S-02 [P1][待复核] 服务守护脚本同步等待重启脚本，控制面重启后守护循环被阻塞
- 位置：`scripts/supervise-services.ps1:55`、`scripts/restart-control-3096.ps1:12`、`scripts/start-control.ps1:26`
- 证据：守护用 `& pwsh ... -File $svc.Script` 同步调用，重启脚本内 `& start-control.ps1` 再 `& $node @nodeArgs` 前台常驻。
- 影响：守护阻塞直到服务退出，期间不再巡检/拉起其他服务。
- 修复：重启脚本 `Start-Process` 分离拉起后立即返回。

### S-03 [P1][已复核] 模型路由同步硬编码知识库路径为开发机绝对路径
- 位置：`scripts/lib/model-route-sync/deployment.cjs:34`
- 证据：`deployment.config.knowledgeStorePath = 'D:/project/company/ec-clinical-dsh/.runtime/nw-platform-web/platform/knowledge.sqlite'`，忽略 `--root` 与源配置。
- 影响：其他部署/实例的 Run 绑定指向错误或不存在的库。
- 修复：从 `routes.knowledge.storePath` 或 `root` 派生并做必填校验。

### S-04 [P1][已复核] 模型路由同步把明文知识服务 token 写入 deployment.json 及备份
- 位置：`scripts/lib/model-route-sync/deployment.cjs:36, 39`、`scripts/lib/model-route-sync/store.cjs:50`
- 证据：`knowledgeServiceToken = knowledge.http.token`、`knowledgeServiceRouteToken = serviceCredential.token` 明文写入，并 `copyFileSync(file, \`${file}.bak-sync\`)`。
- 修复：改为 `env:<VAR>` 引用或保留 secretRef，拒绝把 token 值落盘。

### S-05 [P1][待复核] `--knowledge-only` 就地迁移 host 校验优先级错误，旧 host 覆盖 127.0.0.1
- 位置：`scripts/workbench-deployment.cjs:191-193`
- 证据：`if (url && (!existsSync(configPath) && !['127.0.0.1',...].includes(...) || port!==knowledgePort))`；`const next = {host: '127.0.0.1', ...old, port, storePath, ...}`。
- 影响：配置文件已存在时跳过 host 白名单校验，且 `...old` 覆盖回环 host，旧的非回环监听被保留。
- 修复：host 校验无条件执行；`host` 放在 `...old` 之后或拒绝非回环 `old.host`。

### S-06 [P2][已复核] 默认（非 `--managed`）部署生成关闭发布策略门、Worker 隔离与 allProjects 保护
- 位置：`scripts/workbench-deployment.cjs:292, 442-447, 477-480`
- 证据：`enforceWithPolicy: managed`、默认 `osDomainPolicy: 'development-double'`、仅 `--managed` 才校验 `allProjects: true`。代码注释表明这是“开发工作台”有意设计。
- 影响：默认产物为 fail-open 的开发形态（策略门不启用、无知识 token、Worker in-process），若被误当正式部署使用将绕过安全门。
- 修复：默认安全姿态、开发形态显式 opt-in，或在输出中强制标注不可用于受管派发。

### S-07 [P1][待复核] Worker profile 生成硬编码知识库路径，默认 `allProjects: true` 与信任投递绑定
- 位置：`scripts/setup-worker-profile.cjs:30, 65-69, 113, 118`
- 修复：`storePath` 随 `--home` 派生；安全默认关闭。

### S-08 [P2][待复核] 计量落盘流无 `error` 监听，写失败会崩掉代理进程
- 位置：`scripts/lib/llm-metering-proxy/recorder.mjs:11-16`
- 修复：监听 `error` 并降级/受控退出。

### S-09 [P2][待复核] 平台中途断开时不落计量记录
- 位置：`scripts/lib/llm-metering-proxy/forwarder.mjs:117-120`
- 修复：`res.on('close')` 中显式落 `CLIENT_ABORTED`；处理 `req` 的 aborted/error。

### S-10 [P2][待复核] 保留策略报告类别顺序不一致时仍退出码 0
- 位置：`scripts/retention-report.mjs:118-126`
- 修复：累计失败标志并返回 1。

### S-11 [P2][待复核] `--target` 无密码时对 `PGPASSWORD` 做 `decodeURIComponent`
- 位置：`scripts/retention-report.mjs:33`
- 修复：仅解码 `url.password`，环境变量原样使用。

### S-12 [P2][待复核] 无 `requestId` 的计量记录共享同一常量 `reportId`，导入把 409 冲突按成功退出
- 位置：`scripts/lib/llm-metering-import/aggregate.mjs:6-7, 44, 50`、`scripts/llm-metering-import.mjs:100`
- 修复：空 requestId 生成唯一 reportId 或拒绝上报；冲突计入失败。

### S-13 [P2][待复核] pg_dump 备份与校验存在路径穿越（`--db` 与 manifest 字段）
- 位置：`scripts/pg-dump-backup.mjs:173-174, 220, 240`
- 修复：校验文件名/路径仍在输出目录内，manifest 字段做形状校验。

### S-14 [P2][待复核] pg-schema 基准脚本硬编码默认超级用户口令 `123456` 并执行 `drop database if exists`
- 位置：`scripts/pg-schema/bench-zh-search.mjs:31`、`zh-bigram.mjs:36`、`zh-simple-fts.mjs:19, 90`、`scripts/pg-adapter/rls-probe.mjs:2`
- 修复：移除默认口令回退；库名隔离/随机前缀。

### S-15 [P2][已复核] 模型路由 web 补丁把 `enforceReleasePolicy` 缺省/笔误静默生成为 `false`
- 位置：`scripts/lib/model-route-sync/render.cjs:68-69`
- 证据：`enforceReleasePolicy: ${knowledge.enforceReleasePolicy === true}`。
- 影响：源配置漏写或写成字符串时输出 `false`，知识服务以策略门关闭状态启动（与注释相反）。
- 修复：字段必须为布尔值，非布尔/缺失拒绝生成。
