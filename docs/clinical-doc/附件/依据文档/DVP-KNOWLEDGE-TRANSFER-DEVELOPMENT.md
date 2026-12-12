# DVP 知识链路转移 · 工程实施手册

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../01-系统架构设计.md)）。

版本：1.3（实施计划；本文件只做设计拆票，**不运行任何实现**；文中命令是交付时应执行的验收命令，执行与否以实际输出为准）
日期：2026-12-02
修订：2026-12-02 第二会话（交叉审计）依架构文档 §13 D-GAP1..5 裁定修正 KT-0c/KT-1/KT-2 合同，新增 KT-0g；其余未动。
修订：2026-12-02 第三会话（跨插件适配审计）依架构文档 §14 为工单表增加"适用面"列，KT-0d 扩为四插件核对票，KT-1/KT-3 加平台/领域分层注；其余未动。
修订：2026-12-02 第四会话（读取边界裁定）依架构文档 §15 D-GAP6 新增 KT-0h，§1 矩阵补禁止项，G0 闸与合成回归清单同步；其余未动。
配套设计：`docs/DVP-KNOWLEDGE-TRANSFER-ARCHITECTURE.md`（下称"架构文档"；本文引用其章节号）

## 0. 定位与读法

1. 本文是架构文档的**工程实施手册**：模块与文件责任、依赖批次与工单、拟议合同/错误码、fixture 与验收命令、回滚预案。**不包含实现代码，不声称任何工单已完成。**
2. 验收只认**命令实际输出与落盘 diff**；工单自报"完成"不作数（模型分工纪律）。
3. 【拟议】= 未实现接口；【现状】= 当前 checkout 事实。拟议合同在任何工单落地前不得写成"已支持"。
4. 同一组文件的写入者唯一（见 §1 责任矩阵）；并行派发时每张票只允许一个写入者。
5. 本会话受数据边界约束（§7）：只看源码与 docs，合成例子；未读真实临床正文、`.runtime/` 真实项目库、生产知识库、凭据。

## 1. 模块与文件责任（单写者矩阵）

| 模块 | 目录/文件 | 本计划中的职责 | 禁止 |
|---|---|---|---|
| **platform-knowledge** | `packages/platform-knowledge/src/{safety,schema,service,cordis}.ts`、`tests/*.test.mjs` | cardMeta 解析与封闭校验（KT-1）；场景检索排序与缺证/冲突返回（KT-2）；对账链数据结构与验证回执衔接（KT-3）；`captureSafeAbstract` 接停用开关（KT-0a） | 不引入模型侧激活通道；不做活库回落；cardMeta 校验失败不降级放行 |
| **platform-control** | `packages/platform-control/src/{bootstrap,service,store,scheduler}.ts`、`tests/*.test.ts` | service 模式绑定器装配与实际宿主验证（KT-0e）；usage outbox 过期认领回收（KT-0b）；对账链跨服务读取通道（KT-3） | 不直接写知识库；不把绑定退回文件口 |
| **dm-dvp 插件** | `plugins/dm-dvp/src/{index,knowledge-seeds,knowledge-validators,knowledge-hygiene,write,template-xlsx}.ts`、`knowledge/manifest.json`、`tests/*.test.ts` | 写簿保真修复（KT-0c）；工具合同候选承诺修正（KT-0d）；判定卡种子与验证套件扩展（KT-1）；规则 IR 追溯四元组（KT-3） | 不自造 checker；不自报批准/激活；工具合同不得再承诺候选可见；**不得新增按文件名/路径/sheet/资料类别拒读或裁剪**（CLAUDE.md、ADR-0001 §2、架构文档 §15） |
| **工作台 platform-workbench** | 复盘任务界面（个案/候选/验证状态区分） | KT-4（后置，最小化：复用现有工作台卡片形态） | 不在界面暗示 CANDIDATE=已验证 |
| **回归/评测 harness（新脚本）** | `scripts/`（新文件，另票批准） | 列回归栅栏与 SHC 回归/盲测评分器（KT-5、KT-6） | 评分器不进生成端上下文；不读真实项目正文 |
| **文档** | `docs/` | 本文与架构文档；工单交付报告 | 文档不得把合成回归报告成业务验收 |

既有批次纪律沿用交付任务书：跨泳道工作只交已评审的接口版本；`platform-control`/`platform-knowledge` 公共接口改动由单一整合负责人合入（`DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md` 排期节）。

## 2. 工单批次与依赖

```
KT-0 缺陷修复批 ──┬─→ KT-1 判定卡元数据 ─→ KT-2 检索合同 ─→ KT-3 对账链与规则级遥测
（a–f 可并行）     └─────────────────────────→ KT-4 复盘工作流（依赖 KT-1/KT-2）
KT-0c ─→ KT-5 列回归 harness；KT-2/KT-3 ─→ KT-6 评测协议落地
```

| 工单 | 名称 | 依赖 | 适用面 | 摘要 |
|---|---|---|---|---|
| KT-0a | capture 接停用开关 | — | 平台（四插件） | 修架构文档 §9-D1 |
| KT-0b | usage outbox 过期认领回收 | — | 平台（四插件） | 修 §9-D4 |
| KT-0c | 写簿移植保真（回执=最终文件） | — | dm-dvp 领域 | 修 §9-D5/D6/D7 |
| KT-0d | 工具合同候选承诺修正（dm-dvp）+ 主题面扩展设计 | — | dm-dvp 领域（其余三插件按架构文档 §14.3-2 实测不改 states） | 修 §9-D3/D8 |
| KT-0e | service 绑定器装配与实际宿主验证 | — | 平台（四插件） | 修 §9-D9 |
| KT-0f | 列回归栅栏约定（写回校验） | — | 平台（四插件） | 修 §9-D10 的合同面（harness 实现在 KT-5） |
| KT-0g | R5 产物独立复算体检 + 训练台账恢复 | — | dm-dvp 领域 | 修架构文档 §13 D-GAP5（事实登记项） |
| KT-0h | 读取边界实现：受控文件清单 + 读取事实登记（禁工具拒读） | — | 平台（部署/审计能力，四插件共用） | 落架构文档 §15 D-GAP6 |
| KT-1 | 判定卡 cardMeta 与种子迁移 | KT-0a/0d | 平台合同（cardMeta 解析，一次实施四插件共用）+ DVP 领域（两张卡种子） | 架构文档 §4.2 拟议列 |
| KT-2 | 场景检索合同 | KT-1 | 平台（含 runInputManifest，架构文档 §14.2） | 架构文档 §5 过滤链第 3/4 级 |
| KT-3 | 规则 IR 对账链 + 规则级遥测 | KT-2 | 平台结构 + DVP 产物单元（对账四元组结构平台统一，产物单元领域定义，架构文档 §14.2） | 架构文档 §6 |
| KT-4 | 复盘工作流模板与工作台 | KT-1,KT-2 | 平台（四插件） | 架构文档 §7.1 |
| KT-5 | 列回归 harness（栅栏实现） | KT-0c,KT-0f | dm-dvp 领域 | §9-D10 落地 |
| KT-6 | 90% 评测协议脚本化（评分端） | KT-2,KT-3 | dm-dvp 领域（其他插件领域指标另行立票，不外推本票口径） | 架构文档 §8 |

与既有交付工单的关系：不新增泳道；KT-0e 与 D14/D17（固定绑定、区域消费）重叠部分按其验收为准；KT-4 与 D23/D35 治理环节衔接；KT-6 的阈值签署走 DEV-D07 §4 占位回填流程。

### KT-0a capture 接停用开关

- 落点：`packages/platform-knowledge/src/service.ts`（`captureSafeAbstract` 开头加 `ensureLearningEnabled(context)`，与 `capture`/`captureFromRunEvent` 同款）；新测试 `tests/capture-disable-switch.test.mjs`。
- 合同：停用时返回 `{ status: 'NO_OUTPUT', code: 'LEARNING_DISABLED' }`（与现有抛错风格二选一，**以与 feedback 账本一致的现有语义为准**，实施时对齐 `ensureLearningEnabled` 现行为——租户键优先、回落全局）。
- fixture/断言：`knowledge_runtime_flags` 置 `learning=DISABLED` → DELIVERED 不得出现；租户级 DISABLED 同样拦截；开关关闭（ENABLED/未设）行为与现状逐字节一致；种子导入 `importSeeds` 不受影响（ADR-0005 D8 停用只关学习）。
- 验收：`cd packages/platform-knowledge && npm run verify` 全绿；输出中含上述三条断言名。
- 回滚：单 commit revert；无数据迁移。

### KT-0b usage outbox 过期认领回收

- 落点：`packages/platform-control/src/store.ts`（`knowledgeUsageClaim` 增加过期回收：认领查询先执行 `UPDATE knowledge_usage_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL WHERE state='CLAIMED' AND claim_expires_at < ?`，或在 `replayKnowledgeUsage` 前置同语义回收步骤；选一实现并在测试钉死）；`tests/`（platform-control `.test.ts`）新增过期回收用例。
- 合同：过期 CLAIMED 消息回到 PENDING 并重试；`attempts` 不因回收递增（回收不是失败）；不改变 DONE/DEAD 终态；`knowledgeUsageCounts` 反映回收后状态。
- fixture/断言：插入一条 `claim_expires_at` 已过期的 CLAIMED → 一次 tick 后回到 PENDING 且被再次认领投递；未过期的 CLAIMED 不被回收（并发安全：`BEGIN IMMEDIATE` 内完成）；回收后 `payload` 字节不变。
- 验收：`cd packages/platform-control && npm run verify` 全绿。
- 回滚：单 commit revert；表结构不变。
- **落地状态（2026-12-03，已完成）**：store.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-control/src/store.ts`） 新增 `knowledgeUsageReclaimStale(nowIso)` 并在 `knowledgeUsageClaim` 的 `BEGIN IMMEDIATE` 事务内先回收再认领：`CLAIMED AND claim_expires_at <= now` → `PENDING`（清 `claimed_by`/`claim_expires_at`），`attempts` 不递增、`next_attempt_at` 不变、`payload` 字节不变；`DONE`/`DEAD` 不受影响；无租约时间的脏 CLAIMED 不回收（留人工对账）。新测试 `tests/knowledge-usage-reclaim.test.ts` 3 例过；platform-control 全量 427 pass / 0 fail / 1 skip（2026-12-03 实测，含本票）。

### KT-0c 写簿移植保真（回执必须描述最终文件）

- 落点：`plugins/dm-dvp/src/write.ts:419-478`、`plugins/dm-dvp/src/template-xlsx.ts:209-381`；对应 `tests/*.test.ts`。
- 修复口径（三件事一起验收）：
  1. **保真按最终文件算**：`columnFidelity`、`sheets` 行数、`sha256` 必须在移植**之后**、对最终落盘 buffer 计算（D5/D7）。未映射生成页按**页类区分**（架构文档 §13 D-GAP3 裁定）：治理页（Cover / DVP Approval Form / Version History）不落位属现状合法行为，回报 `TEMPLATE_GOVERNANCE_SHEET_PRESERVED`；数据页未映射回报 `TEMPLATE_DATA_SHEET_NOT_MAPPED` 并逐页列出（**选"显式列出"支，不选拒绝写盘**：母本缺该页——如 Mother 无 Manual Review for Programming——是合法交付形态，一刀切拒绝会误伤真实产物；但回执只报最终文件里真实存在的页，不虚报）。未落位页的 `columnFidelity` 条目不进入回执（保真不得覆盖不存在的页）。
  2. **失败页不保留旧母本行**：映射失败的母本页，其旧数据行必须从输出剔除（保留表头/治理页）或在显式确认模式下才保留并逐页报警（D6）。默认失败模式 = 剔除数据行 + 回执 `status: 'HEADER_ROW_UNRESOLVED'` + 汇总页级失败清单；任一页失败时返回体顶部带 `templateIssues` 汇总。
  3. **回执 = 最终文件**：新增最终文件读回校验（页名单、每页行数与回执一致），不一致即抛 `WRITE_RECEIPT_MISMATCH`，不写盘半成品。
- fixture/断言（全部合成）：7 页母本 + 生成 5 页映射 4 页 → 未映射页按合同行为断言；母本含旧数据行 + 注定失败映射 → 最终文件不含旧行；fidelity 全 FILLED + 未映射丢页的组合 → 必须报错或显式列出，不得全绿回执；`overwrite=false` 原子提交行为不变。
- 验收：`cd plugins/dm-dvp && npm run verify` 全绿；真实母本冒烟由操作者在隔离副本执行（本计划不跑）。
- 回滚：单 commit revert；产物文件格式不变（仍是 xlsx）。

### KT-0d 工具合同候选承诺修正（dm-dvp；架构文档 §14.3-2 实测口径）

- 落点：`plugins/dm-dvp/src/index.ts`（`dm_dvp_methods` 的 `states` 请求与描述文案、SKILL 文本）、`plugins/dm-dvp/src/knowledge-hygiene.ts`（`summarizeKnowledgeItems` 的候选提示）、`plugins/dm-dvp/README.md`（工具表）；测试同步。
- 落点理由（代码实证）：dm-dvp 用 `searchPinnedForRun`（Run 固定快照只含 ACTIVE），请求 CANDIDATE 恒为空——这是**不可兑现的承诺**，会误导模型以为还有可参考的候选。
- 合同变更：`dm_dvp_methods` 的 `states` 改为 `['ACTIVE']`；描述统一为"Run 内只返回 Run 绑定快照中的 ACTIVE 已发布知识；候选不进入 Run 检索，候选评审走授权通道（`platform_knowledge_candidates` 仅元数据）"；`summarizeKnowledgeItems` 在 candidate 恒 0 时不再输出"仅供参考"提示（`candidate > 0` 分支自然不触发，保留函数以防 ACTIVE 与候选并存场景）。
- **不改的三处**：dm-viz / dm-participants / dm-listing 的 `states:['ACTIVE','CANDIDATE']` 保持——它们用活库 `search`，候选可兑现且种子以 CANDIDATE 交付是其现状合同；改 ACTIVE-only 会让全部种子不可见。其"未接 Run 固定快照"登记为 D-GAP7/KT-0i，不在本票内。
- 边界：**不新增活库回落**；候选可见性只存在于授权评审工具。
- fixture/断言：含 CANDIDATE 的库中创建 Run → `dm_dvp_methods` 返回 0 条候选，且返回体/描述无候选承诺字样；撤回条目出现在 `evidence.excluded`；三插件工具回归不变（防止误改扩散）。
- 验收：`cd plugins/dm-dvp && npm run verify` 全绿；README 工具表同步。
- 回滚：单 commit revert。

### KT-0e service 绑定器装配与实际宿主验证

- 落点：`packages/platform-control/src/bootstrap.ts:159-181`（`knowledgeServiceUrl` 分支装配同步绑定器）、可能的 `cordis.ts` 同进程路径、`service.ts:710`（`setKnowledgeBinder` 现有挂点）；`tests/*.test.ts` 新增装配负例。
- 合同：配 `knowledgeServiceUrl` 时必须装配同步绑定器（经 `HttpKnowledgeAccess` 的绑定/解析接口或部署声明的等效同步通道）；未装配 → 维持 `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE` 失败关闭（现状行为保留）；**禁止文件口回落**（`development-double` 只能由显式 `knowledgeStorePath` 选择，现状保留）。
- 验收（两段，缺一不可）：
  1. 合成：`npm run verify`（platform-control）含"配 URL 未装绑定器 → Run 创建拒绝；装绑定器 → Run 携带 binding 且 `bindingMode:'service'`"。
  2. **实际宿主**：在真实锁定宿主上完成一次 Run 创建→固定检索→终态，留宿主版本、Run ID（脱敏）、实际输出；只有合成段通过**不构成**本票完成。
- 回滚：装配代码 revert 即回到现状失败关闭语义，无数据迁移。
- 已知环境事项：本机 Git Bash 下 npm 脚本曾因系统 PATH 含多余 `"` 条目找不到 node（见 `dsh-rebaseline-rc5` 分析记录）；宿主验证前先在该环境实测一条 npm 脚本。
- **落地状态（2026-12-03，合成段已完成；实际宿主段仍未做）**：
  - 新增 bootstrap.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-control/src/bootstrap.ts`） `attachInProcessKnowledgeBinder(service, knowledge, { remoteServiceConfigured })`：同进程权威服务存在且未配置远程 URL 时装配 `knowledgeServiceBinder` 并把政策置为 `service`（Run 绑定 `bindingMode:'service'`）；`remoteServiceConfigured=true`（远程 URL 是异步 HTTP，无法满足同步创建点）或部署已显式选择 `development-double` 时不装配、不覆盖。
  - cordis.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-control/src/cordis.ts`） 的 bundle 装配在取得 `clinicalKnowledge` 后调用该函数（`remoteServiceConfigured: Boolean(validated.knowledgeServiceUrl)`）。
  - `service.ts` 增只读投影 `knowledgeBindingPolicyOf()`（供装配器判断显式选择，不提供写入口）。
  - 测试（`tests/run-knowledge-binding.test.ts` 追加 3 例）：同进程装配 → `bindingMode:'service'`；远程 URL → 不装配且 `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE`（无文件口回落）；显式 `development-double` 不被覆盖。
  - **实际宿主段：未做（待宿主）**。本票按合同"只有合成段通过不构成本票完成"，G0 闸仍不通过。

### KT-0f 列回归写回栅栏（合同面）

- 落点：拟议合同写入 `docs/`（本文 §5 合同表）+ `plugins/dm-dvp` 回执结构预留字段；harness 实现在 KT-5。
- 合同：列回归批次只接受携带**当前批次制品摘要**（worker `runtimeBundleDigest` 或插件 build digest）的回执；摘要不匹配的写回拒绝并计数（`STALE_WORKER_WRITEBACK_REJECTED`）。旧 worker 可以跑，但其回执不得混入当前批次指标。
- **落地状态（2026-12-03，合同面已落，实现留给 KT-5）**：
  - 错误码 `STALE_WORKER_WRITEBACK_REJECTED` 已登记进 §3 错误码总表；本票不实现拒收逻辑（属 KT-5 harness）。
  - 回执结构预留：write.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/plugins/dm-dvp/src/write.ts`） `WriteResult` 新增可选 `runtimeBundleDigest` / `buildDigest`，注释明确：只允许部署/宿主身份通道填充，**不提供调用方（模型）自报入口**（ADR-0005 D6），未填充保持缺省、不编造。
  - 未达成：写回入口的实际拒收与计数、旧 worker 隔离验证均待 KT-5；本票不为"已生效"。
  - **更新（2026-12-03）**：栅栏实现已由 KT-5 落地（`scripts/dvp-column-regression-harness.mjs`，两道栅栏 + 拒收计数 + 自测 7/7，见 KT-5 落地状态）；本票合同面保持不变，"已生效"以 KT-5 接入真实回执流为准，仍不宣称。

### KT-0i 三插件接入 Run 固定快照（可选 runId 双模式，架构文档 §13 D-GAP7）

- 背景：dm-viz / dm-participants / dm-listing 走活库 `search`，Run 内知识集合未冻结；但**不能**改成 ACTIVE-only——其种子全为 CANDIDATE，改后功能失效。
- 落点：`plugins/dm-viz/src/index.ts`（`dm_viz_methods`）、`plugins/dm-participants/src/index.ts`（`pt_viz_methods`）、`plugins/dm-listing/src/index.ts`（`dm_listing_manual_methods`、`dm_listing_scenario_methods`）。
- 合同：可选 `runId`。给出时 `knowledge.searchPinnedForRun(context, runId, { states: ['ACTIVE'], topics, limit: 100 })`，返回 `retrieval: 'PINNED_SNAPSHOT'`；`KNOWLEDGE_*` 失败返回结构化 `{ok:false, code, detail}` 且**不回落活库**（非 `KNOWLEDGE_*` 异常照旧经 `run()` 包装）。省略时维持活库 `states:['ACTIVE','CANDIDATE']` 并返回 `retrieval: 'LIVE'` + notice「活库检索（非 Run 绑定）：知识集合未冻结，含未验证 CANDIDATE，仅供参考」。
- 验收：dm-viz 56 例、dm-participants 35 例、dm-listing 97 例全绿；三包 `npm run verify` 全绿（typecheck/build 含宿主打包）。
- 断言：默认路径仍为活库，**不得**把该结果描述为"Run 绑定快照"；D-GAP7 缺口未消除，只把能力可选开放且标注真实检索面。

### KT-0g R5 产物独立复算体检 + 训练台账恢复（D-GAP5）

- 落点：评测脚本（评分端专用，不进生成端上下文）；台账恢复到受控项目目录 `4-DVP/Comparison/`。
- 背景事实（架构文档 §13 D-GAP5）：R5 产物未经独立复算；`4-DVP/Comparison/` 台账目录缺失，R1–R5 轮次指标断链；D5/D6/D7 对 R5 的实际影响未排除。
- 合同：
  1. 对 `SHC-2020_DVP_R5_TemplateMatched.xlsx` 按口径同 R2/GP1 的四层独立复算（结构 / 样式 / 行级 / 知识沉淀），不依赖插件回执，不读受试者级数据；行键与母本口径沿用训练指南。
  2. D5/D6/D7 逐页给出是/否结论：回执照报页与最终文件页是否一致（D5/D7）、映射失败页是否残留旧母本行（D6）。
  3. 恢复/重建训练台账至 `4-DVP/Comparison/`（R1–R5 各轮四层指标可追溯；无法追溯的轮次如实标注"数据缺失"，不编造）。
- 断言：体检结论产出前，R5 产物只可标注"候选/参考"，不得并入收敛曲线宣称。
- 验收：体检报告 + 台账文件落受控项目目录并注明口径与轮次；报告只含结构元数据、规则语义、差异计数（训练指南 §6 红线）。
- 回滚：只读体检 + 台账恢复，无代码回滚。
- **落地状态（2026-12-02，已执行）**：
  - 复算：`.runtime/shc/r5-audit.mjs`（不依赖插件回执、不读受试者级数据）；台账：`.runtime/shc/r5-ledger.mjs` → `4-DVP/Comparison/DVP_Training_Ledger.xlsx` + `R5_Audit.json`（页：Layers/R5_Structure/R5_Style/R5_Row/R5_D5D6D7/Provenance/Scope）。
  - 四层：结构=通过（7 页同序、列/合并/冻结逐项一致，治理页 3 页与母本逐行一致）；样式=通过（`styles.xml` 摘要一致，字体 62/填充 9/边框 9/xf 132 同，未带样式数据单元格 1 个且位于治理页）；行级=总体差异率 55.65%（Edit Checks 100%、Field Edit Checks 0%、Dynamic 99.35%；Manual Review 键口径与母本版式不适配，指标不作质量判断）；知识沉淀=缺失（无 R5 沉淀文档/知识条目）。
  - D5/D7=**是（旁证）**：R5 无自身回执；最近可得 V1.4 台账 `write.sha256=d30bf51c…` ≠ 产物 `c633f774…`，且其 `fieldLevel=353` 与文件 352 行不符。D6：数据页除 Field Edit Checks 外均实证内容已替换（整行内容=母本行 0/198、0/45、1/149）；Field Edit Checks **无法判定**（文件整行=母本行 352/352，但六个实质列与生成 352/352 一致，两种实现都可解释）。
  - 断言遵守：R5 继续只标"候选/参考"，不进收敛曲线；补 R5 回执后复核 D5/D6/D7。

### KT-0h 读取边界实现：受控文件清单 + 读取事实登记（架构文档 §15 D-GAP6）

- 背景：审计曾建议"read/parse 对已交付 DVP 仅返回结构"。该方向与 `CLAUDE.md` 第 6 行、ADR-0001 §2 及 2026-12-01 代码层撤出拒读的裁定直接冲突，且"已交付 DVP"无识别机制——**否决**，本票给出替代实现。
- 落点：部署清单结构与校验（执行环境/部署侧，非插件）；`packages/platform-control` 的 Run 可读面装配与 `readReceipt` 登记；四插件读取工具**仅做零判定确认**（不加任何分类裁剪）。
- 合同：
  1. `controlledFileManifest`：条目 = `{logicalName, contentDigest(sha256), visibleRunScope}`；识别以内容摘要为准，文件名/路径/改名/移动不影响判定；清单是部署资产，不进知识库、不做插件配置。
  2. 生成 Run 的可读面不含母本原件；母本只在评分 Run 的 `visibleRunScope` 内。
  3. 插件工具零判定：`read/parse/read_workbook` 对任何文件如实返回；**禁止**新增按名称/路径/sheet/类别拒读、裁剪或读取审批（含以"已交付 DVP"为名的等价实现）。
  4. `readReceipt`：记录 Run × 工具 × 文件摘要 × 时刻；仅用于验收证明，不阻断读取、不做门禁。
  5. 失败关闭与诚实标注：清单缺失/损坏/摘要不匹配 → 标注 `BOUNDARY_NOT_ENFORCED`，不得声称两段式边界已生效，也不得退回插件拒读；该轮产物只可标注"候选/参考"，不计入盲测/回归达标列。
- fixture/断言：
  - 同一工作簿在生成 Run（清单外）与评分 Run（清单内）分别可读，工具输出逐字节一致（零判定证明）；
  - 工作簿改名/移动后清单仍按摘要命中，判定不变；
  - 清单缺失 → `BOUNDARY_NOT_ENFORCED` 标注出现，且无任何工具拒绝读取；
  - `readReceipt` 覆盖生成 Run 全部读取动作，可导出为验收证据。
- 验收：`packages/platform-control` `npm run verify` 全绿 + 四插件各加"零判定"负例（断言不存在按名称裁剪的代码路径）；合成清单演练一次。
- 回滚：清单与回执为附加能力，revert 后回到"无边界声明"的诚实状态，不引入拒读。
- 边界：本票**不**修改任何插件读取语义；若实施中出现"为省事在插件里判文件名"的写法，按 CLAUDE.md 违规处理，须重做。
- **落地状态（2026-12-02，已接入）**：
  - 新增 `packages/platform-control/src/controlled-files.ts`：`parseControlledFileManifest`（封闭校验，非对象/空 files/空 logicalName/非 hex64 摘要/空范围 → `CONTROLLED_FILES_INVALID`；重名 → `CONTROLLED_FILES_DUPLICATE`；`digest` = 排序规范化条目串 sha256）、`resolveRunReadScope`（清单缺失 → `BOUNDARY_NOT_ENFORCED`）、`verifyControlledFile`（`MATCH`/`MISMATCH`/`NOT_DECLARED`/`SCOPE_EXCLUDED`，只比内容摘要）、`ReadReceipt`。
  - `service.ts`：`setReadBoundary(manifest | null)`、`resolveRunReadScope(runId)`（Run 不存在 → `RUN_NOT_FOUND`）；工作区创建/直接创建/重试三条路径均落审计 `RUN_READ_BOUNDARY_DECLARED` 或 `RUN_READ_BOUNDARY_NOT_ENFORCED`（manifestDigest / visible / excluded）。
  - `deployment.ts` + `api-cli.ts`：部署可选声明 `readBoundary`；损坏声明拒绝启动（避免把应生效的控制静默降级），缺省 = 未生效并如实标注。
  - 测试：`tests/read-boundary.test.ts` 9 例（封闭校验、摘要规范化/漂移、改名仍按摘要命中、scope 排除、清单缺失诚实标注、Run 审计与 `RUN_NOT_FOUND`、部署缺省与损坏拒绝、回执封闭校验、取证分档、回执幂等落库）；`packages/platform-control` 418 例全绿。
  - 读取事实登记（审计层）已接线：`controlled-files.ts` 增 `parseReadReceipt`（封闭键，未知键/缺字段/非 hex64 摘要/非时刻 → `READ_RECEIPT_INVALID`）与 `evaluateReadEvidence`（按内容摘要把回执归入 `visibleRead`/`excludedRead`/`undeclaredRead`，清单缺失 → `BOUNDARY_NOT_ENFORCED` 且全部记清单外）；`store.ts` 增 `run_read_receipts`（同一 Run×工具×逻辑名×摘要唯一，重复幂等）与 `insertReadReceipt`/`readReceipts`；`service.ts` 增 `recordReadReceipt()`（Run 不存在 → `RUN_NOT_FOUND`，新事实落审计 `RUN_READ_RECEIPT_RECORDED`）与 `readReceiptEvidence()`。
  - 插件侧接线（**dm-dvp 已完成**）：`ctx.inject(['platformControl'], …)` 可选依赖取上报通道（控制面缺席即不上报，读取语义与返回内容逐字节不变）；`dm_dvp_overview` / `dm_dvp_parse_workbook` / `dm_dvp_read_workbook` / `dm_dvp_read_protocol` 增可选 `runId`，读取成功后上报 `{tool, logicalName, contentDigest, at}`，上报异常一律吞（留证不是门禁）；SKILL 文本要求 Run 内读取项目文件时带上 runId。测试 `tool-contract.test.ts` 增例：带 runId 的返回体与不带 runId 逐字节一致、只上报一次、摘要取自读取结果。
  - 其余三插件（dm-listing / dm-viz / dm-participants）读取工具当前不返回被读文件的内容摘要，接线需先在各自读取层暴露摘要（属各插件领域改动），本轮未改；其读取语义同样保持零判定，平台侧接收/取证入口已就绪可直接复用。

### KT-1 判定卡 cardMeta 与种子迁移【拟议合同】

- 落点：`packages/platform-knowledge/src/safety.ts`（`cardMeta` 封闭键解析，进 `parseSafeCapture` 精确键集——**平台合同部分，一次实施四插件共用，各插件不得自带第二套解析**，架构文档 §14.3-1）、`schema.ts`（如需草稿侧承载）、`plugins/dm-dvp/src/knowledge-seeds.ts`（首批 2 张卡种子：架构文档 §4.4/§4.5 合成卡——**DVP 领域部分**；dm-listing / dm-participants / dm-viz 的种子迁移与 `cardMeta: null` 标注另行立票，本票不实施）、`knowledge-validators.ts`（卡 claims 的 coverage 与正/反/边界用例）、`knowledge/manifest.json`。
- 合同：`cardMeta` = 封闭键对象 `{scenarioFamily, appliesTo{pageSet,edcFamilies}, evidenceSlots[], triage[], conflictsWith[]}`；未知键 = 整条拒绝（`KNOWLEDGE_CARD_META_INVALID`）；`conflictsWith[].knowledgeId` 写入时必须存在且**scope 对本卡 scope 可达**（架构文档 §13 D-GAP2 裁定：shared↔shared、plugin 引用 shared/plugin、project 只引用同 project 或 shared），否则 `KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID`；cardMeta 只做检索/分流元数据，不携带权限或激活语义。**不设静默豁免**（D-GAP4 裁定）：旧种子无 cardMeta 的，要么迁移到新合同，要么显式 `cardMeta: null`；工具与检索返回体对无卡元数据条目一律标注 `isCard: false`，检索层不得对未标注条目按场景族语义消费。
- fixture：两张合成卡种子 + 正/反/边界用例（含：矩阵缺失留空进待确认清单、锚点缺失不虚构区间、单位不换算内联数字）；cardMeta 未知键负例；conflictsWith 悬空引用负例。
- 验收：`packages/platform-knowledge` 与 `plugins/dm-dvp` 双包 `npm run verify` 全绿；`node scripts/check-development-standard.mjs` 通过（知识 manifest 规则不回退）。
- 回滚：种子与 schema 均版本化；revert 后旧库打开不迁移降版（store 只前进），cardMeta 字段被忽略的兼容读取**不做**（失败关闭）。
- **落地状态（2026-12-03，已执行）**：
  - 平台合同（safety.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-knowledge/src/safety.ts`））：`CARD_SCENARIO_FAMILIES=['visit-applicability','date-window']`、`CARD_PAGES=['EC','FEC','MR','Dynamic','FORMAT']`、`CARD_CONFLICT_RELATIONS`、`CARD_SLOT_MISSING_BEHAVIORS` 与 `CardMeta` 五键封闭解析 `parseCardMeta`（`null` = 显式非卡；未知键/缺键/越界枚举/重复槽位/非法 id → `KNOWLEDGE_CARD_META_INVALID`）。
  - 种子侧：`SafeSeed.cardMeta` 为**必填**（对象或 `null`），缺键不被接受（不设静默豁免）；`parseSafeCapture` 的 `cardMeta` 可选，出现即封闭校验，显式 `null` 与缺省同义且不落盘。四个插件的种子构造器已统一显式 `cardMeta: null`（dm-viz/dm-participants/dm-listing 仅此标注，卡迁移仍另行立票）。
  - 草稿侧（schema.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-knowledge/src/schema.ts`））：`KnowledgeDraft.cardMeta` 由 `parseCardMeta` 单点校验后落盘；`null` 不写入（避免给全部存量种子制造无意义修订哈希漂移）。
  - 冲突目标（service.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-knowledge/src/service.ts`））：`assertCardConflictTargets` 在 `importSeeds` / `capture` / `captureSafeAbstract` 的事务内核对——目标须存在、非自引用、租户/区域一致，且 scope 可达（shared→shared；plugin→shared 或同插件 plugin；project→shared 或同项目同插件），否则 `KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID`。
  - DVP 领域（knowledge-seeds.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/plugins/dm-dvp/src/knowledge-seeds.ts`））：两张合成卡种子 `dm-dvp.visits.conditional-required-matrix`（refines `dm-dvp.visits.evidence`）与 `dm-dvp.datewindow.anchor-unit-boundary`（refines 前一张）；卡声明的可机读判据落在新模块 cards.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/plugins/dm-dvp/src/cards.ts`）（`resolveConditionalRequiredVisits` / `resolveDateWindow`）。
  - 验证套件：`dm-dvp.methods-suite` 升 v1.2.0，新增 5 条 coverage（2 卡 + 3 旧条目 evidence 同步套件版本），新增 7 条用例（卡 A 正/反/边界 3 条、卡 B 正/边界/负/单位 4 条）；manifest `seeds`/`validators.covers` 同步。
  - 部署目录：`knowledge-catalogue.json` 增至 23 条（两张卡按 `abstractionDigest` 登记，`reviewRef` 标注 KT-1 合成卡）。
  - 检索标注：`dm_dvp_methods` 返回体新增逐条 `cards[]`（`{knowledgeId, revision, isCard, scenarioFamily}`），无卡元数据条目 `isCard:false`；排序语义未改（仍为 topics-only，等 KT-2）。
  - 验证：platform-knowledge 170 例、dm-dvp 145 例、platform-control 418 例、dm-listing 98 例、dm-viz 56 例、dm-participants 35 例全绿；六包 `npm run verify` 通过；`node scripts/check-development-standard.mjs` PASSED。
  - 未达成/边界：平台检索工具（`platform_knowledge_search`）目前只在记录体上携带 `cardMeta`（无卡即缺省），未加显式 `isCard` 派生字段——统一标注留到 KT-2 返回体重构；`knowledgeSeeds`（平台自带 KnowledgeDraft 示例）不经 `parseSafeSeed`，未加 cardMeta。


### KT-2 场景检索合同【拟议】

- 落点：`packages/platform-knowledge/src/service.ts`（快照内排序）、`cordis.ts`（检索工具返回结构）、`packages/platform-control/src/service.ts`（`runInputManifest` 生成，D-GAP1）、测试。
- 合同：过滤链固定为架构文档 §5.1 五级；排序键 = 槽位可满足性 > scenarioFamily 精确 > topics > 版本新。槽位可满足性**仅以 `runInputManifest` 评估**（架构文档 §13 D-GAP1 裁定）：Run 创建时由控制面按实际输入工件类型生成封闭清单（如 `als.form_visit_matrix` / `visit.activation.config` / `protocol.schedule`），manifest 缺某工件类型时对应槽位记"不可满足"，不猜、不回落全文探测。`conflicts[]` 仅解析**消费 Run 可见**的卡（D-GAP2 裁定），不可见者降级为"冲突目标不可见"说明条目并计入 `missingSlots` 同级披露。返回体新增 `missingSlots[]`（命中卡但槽位不可满足）与 `conflicts[]`（同族冲突卡对，附 conflictsWith 关系），**禁止静默丢弃冲突方**；零命中返回结构化 `{matched:0, reason}`，不回落。cardMeta 或 runInputManifest 未落地时（KT-1 未完成）排序只允许 topics/标题，返回体必须如实标注 `ranking: 'topics-only'`。
- fixture：同族两卡冲突 → 两卡都返回 + conflicts 说明；卡缺槽位 → missingSlots 列出；零命中 → 结构化原因；CANDIDATE 在库 → 任何通道不返回。
- 验收：`packages/platform-knowledge && npm run verify` 全绿。
- 回滚：revert 排序逻辑即回 topics-only；返回体新增字段为附加字段，旧消费方不破坏（只读扩展）。
- **落地状态（2026-12-03，已执行）**：
  - 平台合同（retrieval.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-knowledge/src/retrieval.ts`））：`RunInputManifest` = `{artifacts[], digest}` 封闭键；工件类型是小写 token（`^[a-z][a-z0-9._:-]{0,63}$`，去重 + 字典序），其语义由判定卡 `evidenceSlots[].sourcePriority` 词汇解释——**平台不内置业务工件枚举**，也不按名称/路径/类别拒读。`buildRunInputManifest` 生产、`parseRunInputManifest` 消费（未知键/缺键/非法 token/摘要不可复算 → `RUN_INPUT_MANIFEST_INVALID`）。
  - 排序与披露 `rankPinnedRecords`：排序键 = 槽位可满足性（**只**按 manifest 交集评估）> `scenarioFamily` 精确（按 `context.scenario` 及插件别名）> 主题命中数 > 修订新者优先 > id 稳定序；无卡集合保持既有"作用域细>粗 + id"排序（不改历史行为）。`ranking` 三值如实标注：`slots-scenario-topics`（有卡且有清单）/`scenario-topics`（有卡无清单）/`topics-only`（无卡或活库）。
  - 返回体（`searchPinned` / `searchPinnedForRun` / `readPinned`）新增：`matched`、`ranking`、`inputManifest`（null 或 `{digest,artifacts}`）、`missingSlots[]`（逐槽位，reason=`ARTIFACT_TYPE_ABSENT` | `MANIFEST_ABSENT`）、`conflicts[]`（status=`PRESENT_IN_SNAPSHOT` | `TARGET_NOT_IN_SNAPSHOT` | `TARGET_NOT_VISIBLE`，对称声明去重），零命中给 `reason`（`SNAPSHOT_EMPTY` / `ALL_EXCLUDED` / `FILTERS_EXCLUDED_ALL`；活库路径另加 `NO_RECORD_IN_SCOPE`）。冲突双方都返回，不静默丢弃。
  - 控制面（service.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-control/src/service.ts`））：`createWorkRun`/`createRun` 新增可选 `inputArtifacts`（服务端调用方按权威元数据声明，**绝不从输入正文推断**），写事务前封闭校验 → `RunRecord.inputManifest` 持久化 + 审计 `RUN_INPUT_MANIFEST_DECLARED` / `RUN_INPUT_MANIFEST_ABSENT`；重试缺省继承原 Run 清单（重试冻结同一份输入），显式声明可覆盖并记 `source: 'declared'`。入口接线：HTTP `POST /works/:id/runs` body `inputArtifacts`；工具 `platform_work_run_create` 同名参数。
  - 绑定关联（binding.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-knowledge/src/binding.ts`））：`RunBindingResolution` 增可选 `inputManifest`；cordis.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-control/src/cordis.ts`） 的 Run 解析器随快照一起交回（只由服务端还原，不接受客户端自带）。槽位可满足性只按它评估，不做全文探测、不回落活库。
  - 平台检索工具（cordis.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-knowledge/src/cordis.ts`））：`platform_knowledge_search` / `_search_pinned` / `_search_run` 返回体逐条 `cards[]`（`{knowledgeId, revision, isCard, scenarioFamily}`），无卡元数据条目一律 `isCard:false`；`_search_run` 描述同步说明 ranking/missingSlots/conflicts/零命中口径。
  - 测试：platform-knowledge 新增 `tests/retrieval-contract.test.mjs` 8 例（清单封闭与摘要复算、槽位排序+缺证披露不丢卡、无清单诚实降级、场景族精确命中、冲突双返回与目标状态、零命中三态可区分、Run 解析器清单传递与篡改拒绝、CANDIDATE 不进快照）；platform-control 新增 `tests/run-input-manifest.test.ts` 4 例（声明冻结+摘要求值+审计、缺省诚实、非法零写入、重试继承与显式覆盖）。
  - 验证：platform-knowledge 178 例全绿（170+8）；platform-control 全量除 `execution-domain` 2 例（需真实 OS 作业对象起始回执，本会话沙箱无法提供）外全绿；dm-dvp / dm-listing / dm-viz / dm-participants 回归结果见交付汇报。
  - 未达成/边界：①过滤器"第 1/2 级"（Run 可见、ACTIVE）仍由既有快照机制保证，本票只钉死第 3/4/5 级；②工件类型词汇未做平台级注册表（由卡片 `sourcePriority` 解释，避免平台认识 DVP 业务）；③`platform_knowledge_search`（活库）如实标 `ranking:'topics-only'`，不提供缺证/冲突字段（活库没有 Run 输入清单）；④dm-dvp 工具面直接透传新字段，SKILL 文案未逐字改写。

### KT-3 规则 IR 对账链与规则级遥测【拟议】

- 落点：`plugins/dm-dvp/src/{rules,index,write}.ts`（IR 附 knowledgeRefs/evidenceRefs/artifactRef）、`packages/platform-knowledge`（规则级采用记录的受控写入面，仅标识与摘要）、`platform-control`（usage outbox payload 扩展为可含规则级引用）。
- 分层注（架构文档 §14.2）：对账四元组结构为平台合同（knowledgeRefs/evidenceRefs/artifactRef 形态）；**产物单元由各插件领域定义**——本票只实施 DVP 的规则行单元；dm-listing（核查项/清单配置）、dm-participants（图表与页面判定）、dm-viz（图表目标）的产物单元对账另行立票，共用同一四元组结构与越快照校验。
- 合同：四元组定义见架构文档 §6.1；`knowledgeRefs` 只能引用本 Run 快照内的 `{knowledgeId,revision,contentDigest}`（服务端校验，越快照引用拒绝 `KNOWLEDGE_REF_NOT_IN_SNAPSHOT`）；retrieved/used/validated 三标签按架构文档 §6.2 事实产生，**used 无对账链不得宣称**。
- fixture：规则引用快照外知识 → 拒绝；引用撤回修订 → 回执如实标注；对账链 hash 与最终文件 sha256 复核一致。
- 验收：dm-dvp + platform-control + platform-knowledge 三包 `npm run verify` 全绿；一条合成 Run 的对账矩阵落盘（JSON 示例入 tests fixture）。
- 回滚：对账字段全部为附加字段；revert 后规则 IR 无追溯（如实降级，不保留半成品合同）。
- **落地状态（2026-12-03，已实施·合成段）**：
  - 平台结构（上一会话写就，本轮 verify 转绿）：platform-knowledge `recordRunRuleUsage`（service.ts:1594，封闭校验 + `KNOWLEDGE_REF_NOT_IN_SNAPSHOT`/`KNOWLEDGE_REF_DIGEST_MISMATCH`/`KNOWLEDGE_RUN_RULE_USAGE_INVALID`）+ `runRuleUsage` 读回 + `knowledge_run_rule_usage` 表（`krru_target`/`krru_run` 索引）；platform-control `parseRuleUsagePayload`（封闭键）+ `recordRunRuleUsage` 入 `knowledge_usage_outbox`（`kind:'rules'`）+ 审计 `RUN_RULE_USAGE_QUEUED` + `replayKnowledgeUsage` 分流（缺通道 → `RULE_USAGE_CHANNEL_UNAVAILABLE` 重试→死信）+ `runRuleUsageReport`；`HttpKnowledgeAccess` 与 `InProcessKnowledgeAccess` 双通道补齐（后者同时补上此前缺失的 `recordRunUsage`——同进程路径此前根本不记账）。
  - dm-dvp 领域：新建 reconciliation.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/plugins/dm-dvp/src/reconciliation.ts`）（`buildReconciliationMatrix`：封闭键、hex64、幂等折叠/冲突拒绝、字典序稳定排序、canonical sha256 `matrixDigest`、`gaps[]` 三态、越快照两码拒绝、被引修订不在快照带 `annotation` 不整体拒绝；`retrieved`/`used` 事实标签，`validated` **恒 false** 只认验证回执/独立评分）+ index.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/plugins/dm-dvp/src/index.ts`） 新工具 `dm_dvp_reconcile`（runId+claimsJson；分页取 ACTIVE 快照——服务端单页上限 100，交接稿原拟 limit:200 不可行，已按语义等同改为 limit 100+`nextOffset` 翻页；仿 receiptSink 鸭子类型经可选 `platformControl` 通道上报封闭形状，`telemetry:'QUEUED'|'UNAVAILABLE'` 如实标注、上报失败吞掉矩阵照常返回）；`dm_dvp_status` 工具清单、SKILL 文本、README 工具表各加一条；`knowledge/manifest.json` 按 `noMethodKnowledge` 声明（对账工具不做主题检索、无 DVP 方法语义）。
  - fixture（G3 闸证据）：tests/fixtures/reconciliation-sample.json（仓库原位 `file:///d:/project/company/ec-clinical-dsh/plugins/dm-dvp/tests/fixtures/reconciliation-sample.json`）——合成 Run（`run-synth-2026-12-03`）三规则矩阵（完整引用/撤回修订标注/缺证缺口），测试断言与 `buildReconciliationMatrix` 复算逐字段一致。如实登记：`matrixDigest` 只由规范化 rules 决定（不含 runId/快照），便于同内容幂等对账；规则级账按引用行落，零引用规则计入 `rules` 计数但不产生账行，读回不含零引用规则。
  - 测试与验证：dm-dvp 新增 `tests/reconciliation.test.ts` 12 例；platform-control 新增 `tests/knowledge-rule-usage.test.ts` 3 例；platform-knowledge 新增 `tests/rule-usage.test.mjs` 5 例。实测：dm-dvp 157/157、platform-knowledge 183/183（wave1 全链）、platform-control 单文件 3/3（全量收尾复跑见 §5 闸表更新）。
  - 未达成：真实 Run 对账（宿主端到端）未做——G3 判定按合同只要求合成 Run 矩阵，已满足；但不构成业务验收（§6 纪律）。

### KT-4 复盘工作流模板与工作台【拟议】

- 落点：复盘任务模板（`docs/` 或插件 skill 文本）、`platform-knowledge` 复盘分类只读工具（若需）、工作台个案/候选/验证状态区分（复用现有卡片）。
- 合同：复盘报告必填四分类（项目特例/工具错误/评分问题/可迁移场景）+ 处置（合并→新修订 supersedes / 变体→新卡 conflictsWith: variant-of / 不动）；合并与变体后必须走 KT-1/KT-2 合同的候选→独立验收→版本化发布；**D7 通用试点结论与 DVP 领域结论分开报告**（架构文档 §7.2）。
- 验收：合成复盘演练一份（全部合成数据），四分类覆盖四条合成理由；工作台区分三态截图/记录。
- 回滚：模板与界面改动独立 revert。
- **落地状态（2026-12-03，合成段已实施；界面截图 NOT_RUN）**：
  - 模板：docs/DVP-RETROSPECTIVE-WORKFLOW.md（仓库原位 `file:///d:/project/company/ec-clinical-dsh/docs/DVP-RETROSPECTIVE-WORKFLOW.md`）——四分类定义+判定表+各类必填字段（含各类禁止项）；处置三分支判定树与逐环落地动作（引用 KT-1 `KNOWLEDGE_CARD_META_INVALID`/`KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID` 与候选→独立验收→版本化发布链）；D7 通用结论与 DVP 领域结论分节硬合同（缺任一小节=报告不合格）；开头显式声明「CANDIDATE ≠ VERIFIED」。
  - 合成演练：同文档附录 A，六例全合成（R1 项目特例 / R2 工具错误 / R3 评分问题 / R4 可迁移·合并 supersedes / R5 可迁移·变体 variant-of / R6 不动），R4/R5 逐环给记录指针；未写任何真实库（纸面走链）。
  - 工作台：`packages/platform-workbench` 新增 knowledge-states.ts（仓库原位 `file:///d:/project/company/ec-clinical-dsh/packages/platform-workbench/src/client/knowledge-states.ts`）（五态映射：个案「个案 · 不是知识」/「候选（未验证）」/已验证/已退场/状态未记录，生命周期优先于个案出处）+ `run-insights.tsx` 知识依据卡新增「知识三态口径」段（`data-testid="knowledge-state-breakdown"`）；新增 `tests/knowledge-states.test.ts` 11 例（候选文案逐字断言、CANDIDATE/退场永不渲染为已验证）；包内 typecheck 0 错、252/252 pass。
  - 未达成：**界面可视截图未做（需宿主，NOT_RUN）**——三态行为由纯模块测试钉死，目检待宿主；`platform-knowledge` 复盘分类只读工具未另建（现有只读面已覆盖，模板不依赖新工具）。

### KT-5 列回归 harness【拟议】

- 落点：`scripts/` 新 harness（独立票批准文件名）；输入：固定合成母本 + 固定生成输入 + 回执流。
- 合同：实现 KT-0f 栅栏——回执无制品摘要或摘要不匹配 → 拒收计数；指标只统计当批。
- fixture：含一条"旧摘要回执"负例。
- 验收：harness 对合成回执流跑通，拒收计数正确；**本票不接真实项目**。
- 回滚：独立脚本，删除即回滚。
- **落地状态（2026-12-03，已实施·合成段）**：scripts/dvp-column-regression-harness.mjs（仓库原位 `file:///d:/project/company/ec-clinical-dsh/scripts/dvp-column-regression-harness.mjs`）（纯 Node ES 模块，零第三方依赖，fixture 全内嵌合成）。`evaluateReceipts(batchDigest, receipts)` 两道栅栏：第 1 关 KT-0f 摘要栅栏（`runtimeBundleDigest` 或 `buildDigest` 任一匹配当批才收；缺失 → `MISSING_ARTIFACT_DIGEST`；不匹配 → `STALE_WORKER_WRITEBACK_REJECTED`）；第 2 关 KT-0c"回执=最终文件"（保真引用不存在页 → `WRITE_RECEIPT_MISMATCH` 拒收留痕）。`--selftest` 7/7 过（当批 3 收、旧摘要/缺摘要/幽灵页各拒 1、metrics 逐项对账、换批次摘要同批 6 条全拒）；外部导入纯函数复验通过。**未达成**：真实回执流接入（文件/管道输入）未做，属后续票；本票不接真实项目（合同遵守）。

### KT-6 90% 评测协议脚本化（评分端）【拟议】

- 落点：评分脚本（评分端专用，不进生成端上下文）；台账落受控项目目录。
- 合同：实现架构文档 §8.3 口径——EC/MR/Dynamic 分层准确率/召回率、FEC 与格式另计、关键遗漏/虚构单列、重复误报按模式计数、欠证不计正确；SHC 回归基线对照；盲测前置检查（目标场景族未出现在已发布卡适用范围/训练记录中才允许盲测列）。
- 验收：对合成母本/生成对跑通并输出全部分层指标；阈值（≥90%）为签署后回填项（DEV-D07 TH 占位），**脚本先出数，判定不预填**。
- 回滚：独立脚本。
- 边界：本票是评分端工具；不读真实临床正文；母本只在评分端（架构文档 §3.2 第四分区）。
- **落地状态（2026-12-03，已实施·评分端）**：scripts/dvp-eval-90.mjs（仓库原位 `file:///d:/project/company/ec-clinical-dsh/scripts/dvp-eval-90.mjs`）（文件头声明评分端专用、禁止生成端 import；零 packages/plugins 依赖，已 grep 核实）。判定键 `(page, ruleId)` 行集匹配禁位置对齐；`scoreLayer`（分母 0 → null 不编造）、关键遗漏/虚构/欠证三清单、重复误报按 pattern 归并（`occurrences/unique`）、`checkBlindEligibility`（appliesTo/scenarioFamily/训练记录三途径）、SHC 基线对照为可选 `baseline` 字段并排打印。自测 60/60 过（含精确分数断言与"输出不出现达标/90% 自动判定"断言）；报告末行恒 `TH_PLACEHOLDER(DEV-D07)`，**未预填阈值判定**；`--fixture` 仅接受显式 `synthetic:true` 合成文件（无标记 exit 2）。**未达成**：SHC 回归列未建立（未接真实回归流，属回归执行票，非本脚本票）。

## 3. 错误码总表（本计划新增/变更部分）

| 错误码 | 工单 | 语义 | 处置 |
|---|---|---|---|
| `LEARNING_DISABLED`（NO_OUTPUT） | KT-0a | 学习停用后的候选写入 | 如实回报，不重试不换词 |
| `KNOWLEDGE_CARD_META_INVALID` | KT-1 | cardMeta 键/值不合规 | 整条拒绝，失败关闭 |
| `KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID` | KT-1 | conflictsWith 目标不存在/不可见 | 拒绝写入 |
| `TEMPLATE_DATA_SHEET_UNMAPPED` / `WRITE_RECEIPT_MISMATCH` | KT-0c | 数据页未映射 / 回执与最终文件不符 | 显式逐页列出（`TEMPLATE_DATA_SHEET_NOT_MAPPED`）；回执声明的页不在最终文件中 → 拒写盘 |
| `STALE_WORKER_WRITEBACK_REJECTED` | KT-0f/KT-5 | 旧制品摘要回执 | 拒收并计数 |
| `KNOWLEDGE_REF_NOT_IN_SNAPSHOT` | KT-3 | 对账引用越快照 | 拒绝该规则落账 |
| `RUN_INPUT_MANIFEST_INVALID` | KT-2 | 输入工件清单键/值/摘要不合规 | 整条拒绝，写事务前零写入（HTTP 映射 400） |
| `LEARNING_DISABLED`（NO_OUTPUT） | KT-0a/P0-P1 | 学习停用后的候选写入（控制面包装层透传停用终态，不折 RETRY） | 如实回报，不重试不换词 |
| `KNOWLEDGE_SAFETY_REJECTED`（topics 未审定，P0-P4） | P0-P4 | captureSafeAbstract 请求 topics 但 (abstraction,topics) 对未被已装目录检查器核准（含未装检查器） | NO_OUTPUT 终态；不静默降级空 topics |
| `TEMPLATE_TEMPLATE_SIDE_DATA_SHEET` | P0-P3 | 映射清单外的母本自带数据页 | 显式逐页列出（notices+templateIssues），不静默保留 |
| `TEMPLATE_DATA_ROWS_CLEAR_FAILED` | P0-P3 | D6 旧数据行剔除失败（定位不到 sheetData） | 进 notices+templateIssues，旧行保留如实标注 |
| `TEMPLATE_FIDELITY_UNRESOLVED` | P0-P2 | 保真终局化读不回最终文件表头（防御路径） | fail-closed：义务列按 ALL_EMPTY 报告并留 templateIssues |

现有错误码（`RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE`、`KNOWLEDGE_RUN_BINDING_UNAVAILABLE` 等）语义不变。

## 4. 合成回归清单（独立于真实业务验收）

每个工单交付前必须通过的合成回归最小集（全部合成数据，命令见各票）：

1. 停用开关三态（全局 DISABLED / 租户 DISABLED / 未设）。
2. usage outbox：正常投递、失败退避、死信、过期回收、崩溃时序（回收前 claim）。
3. 写簿：数据页未映射拒写盘、治理页不落位回报、失败页旧行剔除、回执=最终文件读回一致、原子提交不半成品。
4. 检索：CANDIDATE 隔离（四插件工具面逐个核对，KT-0d）、撤回 excluded、冲突双返回、missingSlots、零命中结构化。
5. 对账链：快照内引用、越快照拒绝、hash 复核。
6. 绑定：未装绑定器拒绝、装配后 bindingMode:'service'、无文件回落。
7. 栅栏：旧摘要回执拒收。
8. 评测：分层指标合成全流程。
9. 读取边界：清单内外同一文件工具输出逐字节一致（零判定）；改名/移动后摘要命中；清单缺失 → `BOUNDARY_NOT_ENFORCED` 且无拒读。

交付门（全部工单共用）：`node scripts/check-development-standard.mjs` 通过；`node scripts/verify-all.cjs` 按项目支持的 Node 版本全绿；门禁结果只证明实际执行的检查。

## 5. 阶段闸

| 闸 | 通过条件（全部满足才进下一阶段） |
|---|---|
| **G0 缺陷清零闸** | KT-0a–0f 全部合成验收绿；KT-0e 的实际宿主段完成；KT-0g 的 R5 体检结论产出且台账恢复（架构文档 §13 D-GAP5）；KT-0h 的零判定负例与清单演练通过（架构文档 §15 D-GAP6）；架构文档 §9 表逐条标"已修复（commit/输出）" |
| **G1 卡面闸** | KT-1 完成：两张合成卡作为种子随包发布、验证套件覆盖其 claims、manifest/目录检查器通过 |
| **G2 检索闸** | KT-2 完成：过滤链五级有测试钉死；零命中/缺证/冲突三路径回执可区分 |
| **G3 对账闸** | KT-3 完成：一条合成 Run 产出完整四元组对账矩阵并复核通过 |
| **G4 复盘闸** | KT-4 完成：合成复盘演练四分类闭环（理由→分类→合并/变体→候选→验收→发布） |
| **G5 回归/评测闸** | KT-5/KT-6 完成：列回归栅栏生效；SHC 回归列建立；盲测列规则就绪（是否开测由 §6 关系裁决） |
| **G6 业务验收闸** | 真实项目试点只受 DEV-D07 范围占位与 QA 签署约束，不由本计划任何合成门禁替代 |

闸未过时对应能力**不得**在文档/界面/工具描述中宣称可用；未通过的实现不得报告为合规、已验证或可发布（项目约束原文）。

**当前闸状态（2026-12-03，KT-3/4/5/6 实施后更新）**：

| 闸 | 状态 | 依据 / 缺口 |
|---|---|---|
| G0 | **未过** | KT-0a/0b/0c/0d/0g/0h 合成验收绿、KT-0f 合同面已落且栅栏 harness（KT-5）合成段实现、KT-0i 已接双模式；需求书 P0 批（2026-12-03）：P0-P1（停用透传 NO_OUTPUT）/P0-P2（保真终局化）/P0-P3（移植残留三处）/P0-P4（候选受控 topics+cardMeta 通道）已实施且各包 verify 全绿，P0-P5 配置已落（live deployment.json 补 `knowledgeServiceUrl`、撤文件口，回滚备份 backup-deployment-pre-p0p5-20261203.json）；**KT-0e 实际宿主段仍未做（P0-P0，宿主已起、待真实 UI 派发 Run 取证）**；架构文档 §9 表未逐条标"已修复（commit/输出）"。 |
| G1 | 合成段过、待复核 | KT-1 六包 verify 绿（见 KT-1 落地状态）；卡面合同由测试钉死。 |
| G2 | **过（合成）** | KT-2 落地状态：五级过滤链第 3/4/5 级有测试；零命中（`SNAPSHOT_EMPTY`/`ALL_EXCLUDED`/`FILTERS_EXCLUDED_ALL`）、缺证（`missingSlots`）、冲突（`conflicts`）三路径返回体可区分；platform-knowledge 183 例全绿、platform-control 串行全量 435 例（434 pass + 1 skip）全绿（2026-12-03 收尾复跑）。**不构成业务验收**（§6）。 |
| G3 | **过（合成）** | KT-3 落地状态：合成 Run 四元组对账矩阵落盘 `plugins/dm-dvp/tests/fixtures/reconciliation-sample.json`，测试断言与 `buildReconciliationMatrix` 复算逐字段一致；dm-dvp 157、platform-knowledge 183、platform-control 串行全量 434 pass 全绿。**不构成业务验收**（§6）。 |
| G4 | **过（合成演练；界面截图 NOT_RUN）** | KT-4 落地状态：模板 + 六例合成演练四分类闭环（含合并 supersedes 与变体 variant-of 两分支、"不动"）落 `docs/DVP-RETROSPECTIVE-WORKFLOW.md`；工作台三态区分由 platform-workbench 测试（252 例，含新增 11 例）钉死；**界面可视截图未做（需宿主）**，不据此宣称界面验收完成。 |
| G5 | **未过（合成工具就绪）** | KT-5 栅栏 harness 自测 7/7、KT-6 评测协议脚本自测 60/60（TH 占位不预填）、盲测资格检查已实现；但**栅栏未接真实回执流、"SHC 回归列"未建立**——两项真实执行未做，闸不通过。是否开测仍由 §6 关系裁决。 |

## 6. 独立合成回归与真实业务验收的关系

1. **合成回归是工程证据**：证明机制行为符合合同（隔离、失败关闭、回执一致）。它**不是**业务正确性证据。
2. **真实业务验收走独立通道**：DEV-D07 业务口径（试点范围五列占位、QC 抽样、三态结论、阈值 TH 占位回填、QA 签署）+ 架构文档 §8 的 SHC 回归/盲测协议（固定模型/输入/预算/评分器、母本仅评分端、90% 双指标）。两者都过才谈"可迁移"；任一不过只允许"候选/参考"。
3. **禁止互相替代**：合成回归绿 ≠ 90% 达标；SHC 回归绿 ≠ 新项目泛化（回归列不算盲测列）；盲测达标 ≠ 业务放行（还差 D07 签署与 QA）。
4. **证据分开落盘、分开引用**：合成回归输出入各包测试与工单报告；评测台账入受控项目目录 `4-DVP/Comparison/`；验收报告注明口径与轮次（训练指南 §7）。

## 7. 数据边界登记

- 本计划编写会话：只读源码与 `docs/`；未读真实临床正文/病历、`.runtime/` 真实项目库、生产知识库 SQLite、凭据；未运行任何实现、测试、宿主。
- 所有示例（判定卡、项目 Alpha/Beta、fixture 描述）为合成；不指向真实项目。
- 实施工单交付时按 D26 纪律附各自的数据边界登记（只读面、合成面、禁读面）。

## 8. 备选设计为何不选（索引）

完整论证在架构文档 §11（项目相似度检索、开放候选检索、母本可见、分库、自动投影、伪结构化正文、第二写者——七条均否决）。本文不重复展开，实施中不得绕过该裁决。

## 9. 回滚预案

| 层 | 回滚方式 |
|---|---|
| 代码 | 每票单 commit、可独立 revert；KT-0 批内六票互不依赖，逐票回滚 |
| 知识数据 | 卡/候选走版本化修订与撤回台账（ADR-0004 D1/D4）：撤回不删数据；发布指针 CAS 回切上一版本；回滚不复活撤回条目 |
| 学习开关 | `knowledge_runtime_flags` 运行时停用学习写入（KT-0a 修复后候选通道真正受控）；不阻断普通任务路径（ADR-0005 D8） |
| 种子 | 种子导入幂等且受目录 checker 精确匹配约束；revert 种子文件 + 重导入即回到上一种子集；`SEED_CONFLICT_DYNAMIC_REVISION` 事件路径保留 |
| 回归/评测脚本 | 独立文件，删除即回滚；台账追加式，不覆写历史列 |
| 宿主 | KT-0e 装配 revert 后回到现状"service 政策失败关闭"语义；无数据迁移、无文件口回落 |

## 10. 未验证声明

1. 本文全部工单**未实施**；所有验收命令在本计划编写时均未执行。
2. 本文引用的【现状】行号基于 2026-12-02 checkout；实施前应重核（尤其 `service.ts`/`store.ts` 大文件行号会漂移）。
3. 已知环境事项（Git Bash PATH 多余引致 npm 脚本失败）来自既往记录，本会话未复测。
4. 本文不构成任何"已排期/已批准"的宣布；进入实施前按项目流程确认票面与写入者。
