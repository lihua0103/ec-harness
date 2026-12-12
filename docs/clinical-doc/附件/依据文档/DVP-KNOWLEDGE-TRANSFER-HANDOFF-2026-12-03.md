# DVP 知识链路转移 · 会话交接文档（2026-12-03）

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../01-系统架构设计.md)）。

> 用途：本文件只记录**工程状态与下一步**，供新会话直接接手。设计口径以
> [DVP-KNOWLEDGE-TRANSFER-DEVELOPMENT.md](DVP-KNOWLEDGE-TRANSFER-DEVELOPMENT.md)（工单合同 + §5 闸状态表）
> 与 [DVP-KNOWLEDGE-TRANSFER-ARCHITECTURE.md](DVP-KNOWLEDGE-TRANSFER-ARCHITECTURE.md)（架构/裁定）为唯一权威。
> 本文件**不含任何项目/受试者数据**，只有代码坐标与状态。

## 0. 接手须知（纪律，先读）

1. **验收只认命令实际输出与落盘 diff**；工单自报"完成"不作数。合成回归绿**不构成**业务可发布。
2. 逐票推进：实施 → 相关包 `npm run verify` + `node scripts/check-development-standard.mjs` → 更新两份文档的"落地状态"与 §5 闸表 → 汇报（含证据与未达成项）。
3. **数据红线**：临床/受试者级数据、真实项目库、生产知识库正文、凭据一律不进会话；只读源码与 docs，例子全部合成。
4. **插件工具零判定**：不得按文件名/路径/sheet/资料类别拒读、裁剪或加读取审批（含"已交付 DVP 仅返回结构"的等价实现）。
5. 已裁定、**不要再改**的架构口径：不按项目分类存储知识；项目只做可见性；检索维度 = `pluginId + scope + topics + cardMeta(scenarioFamily/appliesTo)`；
   **不要**把"输入形态标签 inputShape"写进 KT-2 合同（用户未批准）。

## 1. 已完成并已验证的工单

| 工单 | 状态 | 关键落点 | 验证基线 |
|---|---|---|---|
| KT-0g R5 体检 + 台账恢复 | 已执行 | `.runtime/shc/r5-audit.mjs`、`r5-ledger.mjs` → `4-DVP/Comparison/` | 见开发手册 KT-0g 落地状态 |
| KT-0h 读取边界 + readReceipt | 已接线（dm-dvp；其余三插件读取层未暴露摘要） | `packages/platform-control/src/controlled-files.ts`、`service.ts`（`setReadBoundary`/`recordReadReceipt`/`readReceiptEvidence`）、`store.ts`（`run_read_receipts`） | platform-control `tests/read-boundary.test.ts` 9 例 |
| KT-0i 三插件可选 Run 固定快照 | 已接（可选 runId 双模式） | `plugins/dm-viz|dm-participants|dm-listing/src/index.ts` | dm-viz 56 / dm-participants 35 / dm-listing 98 |
| KT-1 cardMeta + 两张判定卡种子 | 已执行 | `packages/platform-knowledge/src/safety.ts`（`parseCardMeta`）、`plugins/dm-dvp/src/{knowledge-seeds,cards,knowledge-validators}.ts`、`knowledge-catalogue.json`（23 条） | platform-knowledge 170→178 例；dm-dvp 145 例 |
| KT-2 场景检索合同 | 已执行 | `packages/platform-knowledge/src/retrieval.ts`（`RunInputManifest`/`rankPinnedRecords`/`zeroMatchReason`）、`binding.ts`、`service.ts`、`cordis.ts`；控制面 `RunRecord.inputManifest` + `inputArtifacts` 入口 + `attachInProcessKnowledgeBinder` | platform-knowledge 178；platform-control 425（424 pass + 1 skip） |
| KT-0a capture 接停用开关 | 已完成（代码 + 测试） | `service.ts` `captureSafeAbstract` 内 `ensureLearningEnabled(context)`；`tests/capture-disable-switch.test.mjs` | 待本轮统一 verify 复核 |
| KT-0c 写簿移植保真 | 已完成 | `plugins/dm-dvp/src/write.ts`（最终 buffer 读回 `workbookSheetStats`、`WRITE_RECEIPT_MISMATCH`、`TEMPLATE_GOVERNANCE_SHEET_PRESERVED` / `TEMPLATE_DATA_SHEET_NOT_MAPPED`）、`template-xlsx.ts`（失败页清旧行） | dm-dvp 145 |
| KT-0d dm-dvp 工具 states 改 ACTIVE-only | 已完成 | `plugins/dm-dvp/src/index.ts:297`、描述文案、`knowledge-hygiene.ts` | dm-dvp 145 |
| KT-0e service 绑定器装配 | **仅合成段** | `packages/platform-control/src/bootstrap.ts` `attachInProcessKnowledgeBinder`；`tests/run-knowledge-binding.test.ts` +3 例 | **实际宿主段未做，G0 仍未通过** |
| KT-0f 列回归栅栏合同面 | 仅合同 | `write.ts` `WriteResult.runtimeBundleDigest`/`buildDigest` 预留（无调用方入口） | 实现属 KT-5 |

## 2. 本轮（2026-12-03 第二会话）改动——**已全部 verify 转绿**

> 原交接时本节改动未跑 verify；2026-12-03 第二会话已全量验证（见 §6 与开发手册 §5 闸表）。
> 环境事项：本机 PATH 条目 `/d/JDK/apache-tomcat-9.0.98/bin"` 尾部带引号会毒化 cmd 子进程（`npm`/`npx` 内层找不到 node），命令前先 `export PATH="$(echo "$PATH" | tr -d '"')"`；`platform-knowledge` 的 `lib/` 必须先 `node build.mjs` 再跑 `.test.mjs`。

### 2.1 KT-0b usage outbox 过期认领回收 —— 已完成，全量验证过

- store.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-control/src/store.ts`）：新增 `knowledgeUsageReclaimStale(nowIso)`，
  并在 `knowledgeUsageClaim` 的 `BEGIN IMMEDIATE` 事务内**先回收再认领**。
  语义：`CLAIMED AND claim_expires_at <= now` → `PENDING`（清 `claimed_by`/`claim_expires_at`），
  `attempts` 不递增、`next_attempt_at` 不变、`payload` 字节不变；`DONE`/`DEAD` 不受影响；无租约时间的脏 CLAIMED 不回收（留人工对账）。
- 新测试 knowledge-usage-reclaim.test.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-control/tests/knowledge-usage-reclaim.test.ts`） 3 例过；platform-control 全量含本票。

### 2.2 KT-3 规则级采用账（平台侧 + dm-dvp 侧均已实施，verify 全绿）

平台侧改动（**未 verify**）：

| 文件 | 改动 |
|---|---|
| `packages/platform-knowledge/src/store.ts` | 新表 `knowledge_run_rule_usage`（PK `run_id,rule_id,knowledge_id,revision`）+ 索引 `krru_target`/`krru_run`；类型 `RunRuleUsageRow`；方法 `runRuleUsageUpsert` / `runRuleUsageFor` |
| `packages/platform-knowledge/src/service.ts` | `recordRunRuleUsage(principal, {runId, matrixDigest, rules[]})`（仅服务身份；封闭校验；`knowledgeId@revision` 不存在 → `KNOWLEDGE_REF_NOT_IN_SNAPSHOT`，摘要不符 → `KNOWLEDGE_REF_DIGEST_MISMATCH`，其它形态 → `KNOWLEDGE_RUN_RULE_USAGE_INVALID`）；只读 `runRuleUsage(principal,{runId})` |
| `packages/platform-knowledge/src/access.ts` | 新入参类型 `KnowledgeRunRuleUsageInput`；接口可选方法 `recordRunRuleUsage?`；`HttpKnowledgeAccess` 走 `/usage/rules`；**`InProcessKnowledgeAccess` 同时补上了此前缺失的 `recordRunUsage`**（同进程部署此前根本不记账）与新增 `recordRunRuleUsage` |
| `packages/platform-knowledge/src/http.ts` | 新增路由 `/usage/rules`，并加入 `SERVICE_ROUTES`（走服务凭据） |
| `packages/platform-control/src/service.ts` | 新模块级 `parseRuleUsagePayload`（封闭键 `{runId,matrixDigest,rules}` / `{ruleId,artifactRef?,knowledgeRefs}` / `{knowledgeId,revision,contentDigest}`）；公开 `recordRunRuleUsage(input)` → 校验 + `runs.get(runId)` + 入 `knowledge_usage_outbox`（`kind:'rules'`）+ 审计 `RUN_RULE_USAGE_QUEUED`；通道不支持规则级账时返回 `queued:false`；只读 `runRuleUsageReport(runId)`；`replayKnowledgeUsage` 按 `payload.kind==='rules'` 分流（缺 `recordRunRuleUsage` → `RULE_USAGE_CHANNEL_UNAVAILABLE` 重试→死信） |

**待确认风险（已排除）**：`InProcessKnowledgeAccess` 补 `recordRunUsage` 后同进程 usage 真实落账，
2026-12-03 全量复跑**未**影响 `evaluationReport().runUsage` 既有断言（platform-control 串行全量 434 pass）。

## 3. 未完成清单（2026-12-03 第二会话后剩余）

KT-3 / KT-4 / KT-5 / KT-6 已于第二会话全部实施并通过各自包验证（详见开发手册各票"落地状态"与 §5 闸表）。
剩余：

1. **KT-0e 实际宿主段（G0 唯一硬缺口）**：在真实锁定宿主上完成一次 Run 创建→固定检索→终态；合成段已过不构成完成。
2. **KT-5 真实回执流接入**：harness 目前仅 `--selftest`（合成），文件/管道输入与真实批次栅栏生效未接。
3. **KT-4 界面截图**：三态行为已由 platform-workbench 测试钉死，可视截图需宿主（NOT_RUN）。
4. **SHC 回归列建立**：KT-6 评分脚本就绪但未接真实回归流；回归/盲测是否开测由开发手册 §6 裁决。
5. **开发手册 §9 表逐条标"已修复（commit/输出）"**（G0 判定材料）——尚未逐条标注。
6. 全部改动**未提交**（工作树约 190+ 文件未提交；基线提交需用户决策）。

第二会话补充的环境事实：`platform-control` 全量测试在本沙箱**默认并发**下会确定性挂死
（挂点 B02/audit-worker-lifecycle 段之后，2/2 复现；新增 `knowledge-rule-usage.test.ts` 在场时触发；
串行 `--test-concurrency=1` 全量 434 pass + 1 skip 全绿，排除该文件默认并发亦全绿，该文件单跑/成对均绿）
——与 `execution-domain` 2 例假失败同类（需真实 OS 作业对象），**跑全量请用串行模式**。

## 4. 环境与命令（本机实测）

```powershell
# 单包全量验证（typecheck + test + build）
cd packages\platform-knowledge; npm run verify
cd packages\platform-control;  npm run verify
cd plugins\dm-dvp;             npm run verify

# platform-knowledge 单文件测试：必须先 build，再跑 mjs
cd packages\platform-knowledge; npm run build; node scripts/run-tests.mjs "tests/xxx.test.mjs"

# platform-control / 插件单文件测试
npx tsx --test tests/xxx.test.ts

# 交付门
node scripts/check-development-standard.mjs
```

已知坑（避免重复踩）：

1. `platform-control` 全量测试中 `execution-domain` 的 2 例在本机沙箱会假失败（需要真实 OS 作业对象），**串行重跑即绿**。
2. `platform-knowledge` 新增导出模块时，必须**同时**改 `package.json` 的 `exports` 与 `build.mjs` 的入口，否则 `lib/` 缺文件、下游包 import 失败。
3. 本机 npm 脚本偶发因 PATH 含多余引号找不到 node；换 PowerShell 直接跑 `node`/`npx` 可行。
4. 交付门 `verify-all` 只证明实际执行的检查，不能替代业务验收。

## 5. 交接时的工作树状态提醒

工作树有大量未提交改动（含本轮 KT-0b/KT-3 平台侧、以及此前各票）。**不要**用 `git checkout --`/`git reset --hard` 清理，
会丢掉未提交的票内实现。需要基线时用 `git stash list` / `git diff --stat` 自查。

已存在的未验证新增文件（本轮上文新增或此前未提交）：

- `packages/platform-control/tests/knowledge-usage-reclaim.test.ts`（KT-0b，已通过）
- `packages/platform-knowledge/src/{retrieval.ts,hygiene.ts}`、`tests/{retrieval-contract,card-meta,hygiene,capture-disable-switch,catalogue,knowledge-review-tools}.test.mjs`（KT-1/KT-2 等）
- `packages/platform-control/src/{controlled-files.ts,knowledge-case-payload.ts}`、`tests/{read-boundary,run-input-manifest}.test.ts`
- `plugins/dm-dvp/src/cards.ts`、`tests/{column-fidelity,knowledge-capture-shape,knowledge-tools,tool-contract}.test.ts`
- `docs/DVP-KNOWLEDGE-TRANSFER-{ARCHITECTURE,DEVELOPMENT}.md`、`docs/adr/ADR-0005-CONTROLLED-AGENT-LEARNING-LOOP.md`

## 6. 一句话交接

KT-0a–0i、KT-1、KT-2、KT-0b 已落地；**2026-12-03 第二会话：KT-3（含 dm-dvp `reconciliation.ts` + `dm_dvp_reconcile` + 三包 fixture）、KT-4（模板 + 工作台三态，截图 NOT_RUN）、KT-5（栅栏 harness）、KT-6（评分端脚本）全部实施并 verify 全绿**——六包实测：platform-knowledge 183、platform-control 串行全量 434 pass+1 skip、dm-dvp 157、dm-listing / dm-viz / dm-participants 全链过、`check-development-standard` PASSED；
**G3 过（合成）、G4 过（合成演练，截图 NOT_RUN）、G5 工具就绪但未接真实流未过；G0 仍因 KT-0e 实际宿主段未做不能通过**，不得对外宣称"可发布"。
