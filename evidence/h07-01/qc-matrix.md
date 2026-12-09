# H07-01 · QA 验证矩阵骨架（QC 就绪包，待独立 QC 填写）

> **性质**：本文件是**工程生成的骨架**，不是已批准的质量文件、验证报告或放行依据。
> 所有 `____` 必须由具名独立主体（与生成者分离）从受控来源填写并签署；工程侧不得代填。
> 编号与口径来源：计划 §10（关键质量因素 / 锁定测试 / 金标留出 / 失败定义 / 偏差 / 审计轨迹 / 可追溯复算）、
> `docs/DEV-D06-QA-TRACEABILITY.md`（CQF-DVP-* / CQF-LST-* / TH-xx）、`docs/DEV-D19-QC-PROGRAM.md`（QC-01/02/03）。
> 生成时间：2026-12-05T15:23:19.908Z · 基线提交：c251a2bec5887e09daaa570e4a519abac3942a2e · 数据边界：仅合成夹具，无真实临床正文/真实项目库/生产知识库。

## 0. 签署栏（每行独立签署；不得合并为一次签）

| 栏位 | 值 |
|---|---|
| qc_owner | `____` |
| independent_reviewer | `____` |
| date | `____` |
| scope（项目 / 用途 / 版本 / 期间） | `____` |
| 签名依据（受控文件编号/版本） | `____` |

## 1. 关键质量因素（KQF）— 待 QC 按项目适用法规与 SOP 裁剪

| KQF ID | 质量因素 | 失效影响 | 适用性（项目/地区） | 来源（CTL/RQ） | qc_owner | independent_reviewer | date |
|---|---|---|---|---|---|---|---|
| KQF-01 | `____` | `____` | `____` | `____` | `____` | `____` | `____` |
| KQF-02 | `____` | `____` | `____` | `____` | `____` | `____` | `____` |
| KQF-03 | `____` | `____` | `____` | `____` | `____` | `____` | `____` |
| KQF-04 | `____` | `____` | `____` | `____` | `____` | `____` | `____` |
| KQF-05 | `____` | `____` | `____` | `____` | `____` | `____` | `____` |

> 候选 KQF 清单（工程建议，QC 可采纳或改写；采纳后必须落到上表并签名）：
> CQF-DVP-01 来源可追溯 · CQF-DVP-02 条件一致性 · CQF-DVP-03 单位与阈值 · CQF-DVP-04 边界与例外 ·
> CQF-DVP-05 条目覆盖可对账 · CQF-DVP-07 未知显式化 · CQF-DVP-10 输入批次身份 ·
> CQF-LST-01 批次身份 · CQF-LST-02 关键业务键 · CQF-LST-03 规则命中可复现 · CQF-LST-04 空结果与边界 ·
> CQF-LST-05 独立复跑一致 · CQF-LST-06 输出覆盖与行数 · CQF-LST-07 旧批次不覆盖。详见 DEV-D06 §3。

## 2. 锁定测试 / 金标 / 留出集

| 层 | 锁定测试（不可变工具，含 digest） | 金标 / 留出集（冻结夹具或受控样本） | 阈值登记（TH-xx，留空待签） | 证据位置 | qc_owner | independent_reviewer | date |
|---|---|---|---|---|---|---|---|
| DVP 规则 | `____` | `fixtures/s1-pilot`（合成冻结）→ 真实金标须 QC 另行登记 `____` | `____` | `____` | `____` | `____` | `____` |
| Listing 换批 | `____` | `fixtures/s1-listing-rerun`（合成）→ 真实留出须 QC 另行登记 `____` | `____` | `____` | `____` | `____` | `____` |
| 独立复算 | `____`（QC-02 独立 R 复跑） | `____` | `____` | `____` | `____` | `____` | `____` |
| 独立评分 | `scripts/dvp-eval-90.mjs` 母本隔离自测 `____` | `____` | `____` | `____` | `____` | `____` | `____` |
| 盲测 | `____`（期间禁读 blind/） | `fixtures/s1-pilot/blind`（合成） | `____` | `____` | `____` | `____` | `____` |

## 3. 失败定义 / 偏差记录 / 可追溯复算

| 项 | 定义（待 QC 签署） | 记录方式 | 复算方法（命令 + 输入 digest + 期望值） | qc_owner | independent_reviewer | date |
|---|---|---|---|---|---|---|
| 关键遗漏（critical miss） | `____` | `____` | `____` | `____` | `____` | `____` |
| 虚构（fabrication） | `____` | `____` | `____` | `____` | `____` | `____` |
| 欠证（缺证据引用） | `____` | `____` | `____` | `____` | `____` | `____` |
| 偏差（deviation） | `____` | 偏差台账编号 `____` | `____` | `____` | `____` | `____` |
| 审计轨迹 | `____` | `verifyAuditChain` 链断点 `____` | `____` | `____` | `____` | `____` |
| 可追溯复算 | `____` | `____` | `____` | `____` | `____` | `____` |
| QC-01（DVP 逐条） | `____` | `____` | `____` | `____` | `____` | `____` |
| QC-02（Listing 独立复跑） | `____` | `____` | `____` | `____` | `____` | `____` |
| QC-03（换版不继承） | `____` | `____` | `____` | `____` | `____` | `____` |

## 4. 可复用 QC 工具清单（本次实跑结果，工程证据，不等于 QC 结论）

| 命令 | 覆盖能力 | 模式 | 本次退出码 | 关键输出行 |
|---|---|---|---|---|
| `scripts/verify-knowledge-golden.mjs` | 知识金标召回（KA15 golden：种子导入后按 query/facet 召回、no-hit 诚实、跨插件隔离） | readonly | exit=0 | ℹ tests 2 |
| `scripts/accept-knowledge-roles.mjs` | A01–A16 按真实角色场景的合成验收入口（PASS/FAIL/BLOCKED/NOT_RUN 分列） | synthetic | exit=0 | A01–A16: PASS=10 FAIL=0 BLOCKED=2 NOT_RUN=4 |
| `scripts/dvp-eval-90.mjs --selftest` | DVP 独立评分协议（评分端母本隔离、行键匹配、精确分数、阈值只占位） | selftest | exit=0 | PASS dvp-eval-90 selftest — 73/73 checks passed |
| `scripts/dvp-column-regression-harness.mjs --selftest` | KT-5 列回归 harness（写回栅栏：只统计当批摘要匹配的回执） | selftest | exit=0 | PASS 7/7 checks |
| `scripts/dvp-arm-comparison.mjs` | FR-004 双臂对照（OFF 空快照 / ON 绑定快照 / 同输入同模型同评分器 / 独立评分） | synthetic | exit=0 | "verifyAll": true |
| `scripts/dvp-round-comparison.mjs --selftest` | DVP 轮末三口径比对器（差异集合与守护线） | selftest | exit=0 | round-comparison selftest passed (differingTotal=0) |
| `scripts/dvp-training-cleanup.mjs --selftest` | DVP 轮末清理与归档序列（先归档后清理） | selftest | exit=0 | cleanup selftest 8/8 passed |
| `scripts/verify-applications.mjs` | 插件 application.json → 控制面登记 → 回读 ACTIVE（合成控制面临时库） | synthetic | exit=0 | 4/4 applications registered |
| `scripts/verify-knowledge-coverage.mjs` | 知识智能体发布覆盖门禁（managed 插件分母全覆盖，pending 发布阻断） | readonly | exit=0 | coverage 7/7 managed plugins; 0 pending release blockers |
| `scripts/check-development-standard.mjs` | 开发标准检查（跨插件互引、包边界、绕过 exports、ratchet 基线） | readonly | exit=0 | DEVELOPMENT STANDARD CHECK PASSED: 插件互引、包边界导入与 ratchet 基线未发现新增违规。 |
| `scripts/check-development-standard.mjs --self-test` | 开发标准检查器的自测（检出能力本身可信） | selftest | exit=0 | SELF-TEST PASSED: 跨插件导入、包引插件、绕过 exports、包间扫描面、ratchet 基线机制与知识沉淀合同违规均被检出，合规实现不误报。 |
| `fixtures/s1-qc/verify.mjs` | D19 独立 QC 评分模板与程序资产（模板留空、三态不计通过、D13 摘要绑定） | readonly | exit=0 | RESULT: PASS (61 项检查全绿) |
| `fixtures/s1-pilot/verify.mjs` | D13 冻结夹具（DVP/Listing 期望、盲测答案分离、摘要冻结） | readonly | exit=0 | RESULT: PASS (42 项检查全绿) |
| `fixtures/s1-rehearsal/verify.mjs` | D24 稽查轨迹彩排夹具（程序问题记录与盲访问记录完整性） | readonly | exit=0 | RESULT: PASS (62 项检查全绿) |
| `fixtures/s1-listing-rerun/verify.mjs` | Listing 换批复跑夹具（候选摘要与实装套件的绑定校验） | readonly | exit=0 | RESULT: PASS (65 项检查全绿) |
| `scripts/drill-backup-restore.cjs` | 备份→校验→篡改拒绝→恢复→对账→死信重放授权（H07-02 复用同一演练） | synthetic | exit=0 | "ok": true, |
| `scripts/rc-reverify.mjs --verify` | H04-03 独立 RC 复验的工程部分（依赖闭包、制品摘要复算、R0–R6/A10–A16 三态分类） | adjacent-ticket | declared-only（adjacent-ticket） | 写入 evidence/h04-03 并整跑 freeze-rc-manifest（含全包 verify，约 45 分钟）；属 H04-03 票，不叠加到本包。 |
| `scripts/freeze-rc-manifest.cjs --verify` | D32 RC 冻结清单生成与复算（制品目录摘要、上游版本、冻结时间） | adjacent-ticket | declared-only（adjacent-ticket） | 复算会重跑全仓 verify 与四包测试；属 RC 冻结活动，须在受控冻结窗口执行，不在 QC 就绪包里重复。 |
| `scripts/accept-enterprise-harness.mjs --case H07-01 --fixture synthetic` | H 工单验收入口（证据封套与 PASS/FAIL/BLOCKED/NOT_RUN 分列） | adjacent-ticket | declared-only（adjacent-ticket） | 只读本票签署状态；H07-01 在签署完成前固定 NOT_RUN（本包不改变该判定）。 |
| `scripts/workbench-live-e2e.mjs` | 需要真实宿主的端到端验证（workbench-live-e2e / ui-live-verify / platform-worker-e2e / dsh-smoke / sdk-minimal-e2e） | needs-environment | declared-only（needs-environment） | 需已部署宿主、凭据与真实项目域；计划 §12 禁止在本包启动真实宿主，故只声明不执行。 |
| `scripts/release-staging-drill.mjs` | H05-01/H05-02 限域与发布分档演练（autonomy-rollout-drill / release-staging-drill） | adjacent-ticket | declared-only（adjacent-ticket） | 属 H05 票的发布策略/受众演练；其结论由 H05 证据承担，本包不重复也不代签。 |

> `scripts/verify-all.cjs` 为完整聚合门（各包 verify + 脚本门 + 原型 verify），耗时较长，本轮不重复整跑；
> 其子工具在上表逐个实跑。`scripts/accept-enterprise-harness.mjs` 中 H07-01/H07-02 仍为 NOT_RUN：
> 本文件与同目录 JSON 只把「工程侧证据已前置」，签署完成前不得改判 PASS。

## 5. 隔离与证据能力断言（合成数据，工程验证）

| 断言 | 内容 | 结果 | 详情 |
|---|---|---|---|
| ISO-01 | 跨租户检索不泄漏（org-a 不见 org-b 的 ACTIVE 知识，反之亦然） | PASS | org-a=["h0701.neighbor-org"] org-b=["h0701.other-org"] total(a/b)=1/1 激活=ACTIVE/ACTIVE |
| ISO-02 | 跨租户直接 ID 读取失败关闭（返回 KNOWLEDGE_NOT_FOUND，不掩蔽为成功） | PASS | code=KNOWLEDGE_NOT_FOUND |
| ISO-03 | 跨租户快照互不包含（service 与只读 readSnapshot 两条入口一致） | PASS | snapA=h0701.neighbor-org snapB=h0701.other-org digestOk=true/true |
| ISO-04 | 跨项目隔离：P-1 上下文看不到 P-2 的项目知识（检索与快照两条路径） | PASS | searchP1=["h0701.proj-p1"] searchP2=["h0701.proj-p2"] snapP1=h0701.proj-p1 snapP2=h0701.proj-p2 |
| EV-01 | cite 对未授权引用结构化拒绝（NOT_IN_SNAPSHOT），只记录快照内引用 | PASS | recorded=["h0701.cited"] rejected=[{"knowledgeId":"h0701.not-in-snapshot","revision":1,"reason":"NOT_IN_SNAPSHOT"}] |
| EV-02 | cite 对摘要不匹配的引用拒绝（DIGEST_MISMATCH），不写引用台账 | PASS | recorded=0 rejected=[{"knowledgeId":"h0701.cited","revision":1,"reason":"DIGEST_MISMATCH"}] |
| EV-03 | reconcileCitations 把未出现在实际返回中的引用归入 unknown（不冒称采纳） | PASS | cited=h0701.cited unknown=h0701.fabricated uncited=h0701.uncited |
| EV-04 | 跨租户复用他人快照被拒绝（KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH） | PASS | code=KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH |
| EV-05 | searchPinned 的 evidence 结构可区分 BOUND/DEGRADED（returned 与 excluded 分列，摘要带快照 digest） | PASS | status=BOUND returned=2 excluded=0 digest=b235c383b9eb |

## 5.1 已知欠账（FINDING，不冒充通过）

- 本次实跑未发现工具级欠账。

## 6. 仍缺项（必须由真实环境 / 真实项目 / 独立人员提供，工程侧无法代替）

1. **真实项目资格与适用法规/SOP**：QA 须按项目设计核对适用地区 GCP、ICH E6(R3) 与公司获准 SOP/WI，并登记附件适用性；仓库无受控 SOP 来源（需签署/提供方：qa_authority）
2. **真实金标 / 留出集 / 盲测样本**：现有金标与评分模板均为合成冻结夹具（fixtures/s1-pilot、s1-qc）；真实项目金标、留出与盲测样本必须由项目方/QC 提供并冻结（需签署/提供方：business_qc）
3. **独立人员复算（QC-01/02/03）**：独立复算要求与生成者分离的具名人员、真实输入与受控环境；工程侧只能提供可复跑工具与合成演练（需签署/提供方：business_qc / independent_reviewer）
4. **真实制品 digest 与不可变工件**：BUSINESS_QC_VERIFIED 须按固定制品 digest 签署；本轮证据基于工作树（有未提交改动），不是受控冻结制品（需签署/提供方：qa_authority）
5. **受控验证许可与签署记录**：§10 要求 QC 使用不可变工件、独立人员、合成/真实两套证据与 QA 认可的签署记录；签署主体与受控文件编号未登记（需签署/提供方：qa_authority）

## 7. 签署后处理（与 docs/H-SIGNOFF-REGISTER-20261205.md §四 一致）

1. 签署人在 `evidence/h07-01/` 下新增 `signoff.json`：`{ ticket: 'H07-01', decision: 'ACCEPTED', scope, signer, role, date, evidence_ref }`。
2. 将 `scripts/accept-enterprise-harness.mjs` 中 H07-01 的 `run` 改为读取该文件并校验 `decision === 'ACCEPTED'`、`signer` 非空且非生成者。
3. 重跑 `node scripts/accept-enterprise-harness.mjs --case H07-01 --fixture synthetic` 才可转 PASS。
   在此之前 H07-01 **保持 NOT_RUN**（计划的强制要求，不是遗漏）。
