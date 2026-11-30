# D29 · 知识发布/撤回与 B/K 消费验证设计

2026-11-26 · 泳道 K · 状态：**设计 + 合成链已验证；真实模型评测 NOT_RUN**。本文件不产出 B/K 收益结论，也不授权任何全公司发布。

上游依据：[D29 工单](DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#s5--知识发布撤回与-bk-消费验证)、[D05 绑定/验证合同](DEV-D05-KNOWLEDGE-BINDING-CONTRACT.md)、[S1 决策 2](DEV-S1-DECISIONS.md)、[D23 回执落地](../packages/platform-knowledge/tests/validation-receipt-identity.test.mjs)。实现入口：`packages/platform-knowledge/src/{service,scope,cordis}.ts`。

## 1. 目标与边界

D29 要回答两个问题，且必须分开记录：

1. **机制是否成立**（可机械验收）：发布后新 Run 固定消费新版、旧 Run 不漂移；撤回后已撤回正文不可再取、新绑定不含、旧引用留痕；进程内 legacy 激活路径与模型工具面不能自激活。
2. **知识是否带来收益**（需真实评测）：同模型、同输入、同预算下，固定知识（K）相对关闭知识（B）在召回、可证实采用、结果差异上的表现。

本文件给出第 2 项的实验设计与报告模板。**真实模型评测未执行（NOT_RUN）**；第 1 项已有合成测试证据（§7），但合成证据不替代业务收益结论。

## 2. 术语与不变量

| 术语 | 含义 |
|---|---|
| B（baseline） | 关闭知识消费：Run 不绑定知识集合，工具面不提供知识检索（或声明 `declaration='declared-none'` 并如实记录空绑定）。 |
| K（knowledge） | 固定知识消费：Run 创建时经 B-01 `bindKnowledge` 取得不可变绑定，执行期只经 R-01 `readPinned` 读固定集合。 |
| 召回 | K 返回的条目中被独立评阅判定为“与当前问题相关且应使用”的比例/覆盖。 |
| 可证实采用 | 答案中的知识断言能追溯到**本次绑定快照内**的引用（`cite`），且引用内容摘要一致；未引用不冒称采纳。 |
| 结果差异 | 与独立 QC 预期结果/既有冻结批次比对的正确性差异，以及返工、耗时、成本。 |

消费面不变量（K 组必须始终满足，任何违反直接判该 Run 无效）：

- 固定集合只来自服务端绑定的 `snapshotDigest`，不信任客户端自带快照；
- `excluded` 逐条给出 `WITHDRAWN / NOT_VISIBLE / UNAVAILABLE / TAMPERED / NON_ACTIVE / AUDIENCE_MISMATCH`，被排除条目不得出现在答案正文或被引用；
- 撤回后旧的绑定/引用**只留痕、不改写**，但正文不可再取；
- 普通 Agent / 模型工具面不可激活知识（`KNOWLEDGE_ACTIVATION_NOT_ALLOWED`），激活只来自独立验证执行域经 V-01/V-02 回执链路。

## 3. 数据与读取边界（立即生效）

**训练沉淀的是经验，不是固定数据；项目数据只留项目 scope，跨项目只走去项目化方法。**

| 项 | 规则 |
|---|---|
| 可读范围 | 源码、`docs/`、`tests/fixtures` 合成件与本票交付文件。 |
| 禁止读取 | 任何真实项目数据：真实临床正文、`.runtime` 下真实项目目录/数据库、真实知识库 sqlite（`.runtime` 与 home 下的 `platform/knowledge.sqlite` 等）内容。 |
| 测试数据 | 只用测试内自建、OS 临时目录下的合成库（`mkdtempSync`），测试结束删除；不得指向真实库路径。 |
| 知识库写入 | 只允许经验类记录：方法、规则、适用条件、反例、来源引用。禁止写入项目固定数据（具体数值、批次内容、患者/项目正文）。 |
| 范围归属 | 项目数据只留项目 scope；跨项目只沉淀去项目化方法（`scope='plugin'`，不含项目正文）。 |

本票执行记录（2026-11-26）：开发与测试只读取源码、`docs/` 与合成测试夹具；未读取任何真实项目目录/数据库/真实知识库内容；未向任何真实知识库写入记录（测试只写 OS 临时目录自建库并删除）。无越界发生。

## 4. 实验设计

### 4.1 变量控制

| 维度 | 控制方式 |
|---|---|
| 模型 | 同一模型 ID、同一版本、同一采样参数（温度/最大步数/超时），B/K 两组逐项相同。 |
| 输入 | 同一任务描述、同一附件/数据集、同一系统提示词；差异只允许“知识工具是否可用与是否绑定”。 |
| 预算 | 同一 token/工具调用/墙钟上限；B 组不得因“没有知识”而额外获得检索预算。 |
| 工具集 | B：移除知识检索/引用工具（或 `declared-none`）；K：只保留固定消费工具（`*_search_run`/`cite`），不提供活库检索与客户端快照。 |
| 随机化 | 每个用例按 B/K 交替或随机顺序执行，避免缓存/热库/时段偏差；重复次数 ≥3（样本不足标 `INCONCLUSIVE`）。 |
| 环境 | 同一主机、同一知识库版本、同一发布清单；K 组记录 `releaseId / manifestDigest / bindDigest / snapshotDigest`。 |
| 评阅 | 独立评阅人（不参与生成、不共享生成会话）按盲评标签打分；生成方不得接触留出集答案（D13 夹具纪律）。 |

### 4.2 用例集

- 场景：试点范围内的 DVP 规则/Listing 方法类任务（D06/D07 冻结口径），加上知识召回/撤回的对照用例。
- 每用例至少包含：输入、允许引用集合、撤回/撤权陷阱（K 组必须排除）、独立预期结果（QC 冻结）。
- 数据与答案分离：评阅答案与留出集只由独立评阅通道访问；实验记录只携带受控引用与摘要。

### 4.3 运行协议（每个用例）

1. 冻结知识状态：发布指针版本 `V`，记录 `releaseId/manifestDigest`；确认撤回台账为空或有已知条目。
2. K 组：以 `expectedReleaseVersion=V` 绑定 → 记录 `bindId/bindDigest/snapshotDigest` → 执行任务 → 记录工具调用轨迹与 `cite` 台账。
3. B 组：不绑定、不提供知识工具 → 执行同一任务 → 记录轨迹。
4. 撤回子实验（可选独立用例）：执行中途撤回发布 → 对新 Run 重新绑定，断言新绑定不含撤回条目；对旧 Run 复读，断言 `excluded=WITHDRAWN` 且正文不返回、引用台账仍留痕。
5. 冻结每个 Run 的输出、引用台账、`resultDigest`、耗时与 token，写入证据包。

## 5. 指标

| 指标 | 定义 | 分母/口径 |
|---|---|---|
| 召回 Recall@k | K 返回且被评阅为相关的条目数 ÷ 评阅集相关条目数；另记“返回但无关”的误报率。 | 每个用例独立分母；B 组记 N/A（无知识返回）。 |
| 可证实采用率 | 被评阅判定“答案采用了该知识”的断言行中，能由本次快照引用逐条证实（同 `knowledgeId@revision` 且 `contentDigest` 一致）的比例。 | 采用断言总数；未引用/引用不在快照内 → 计为不可证实。 |
| 引用正确率 | `cite` 记录中实际在快照内、未被撤回/撤权的比例。 | 引用总数。 |
| 结果差异 | B 与 K 在同一用例上的正确性、缺陷数、返工次数、耗时、token 的成对差值；报告均值与分布，不只报均值。 | 成对比较（同用例同重复次数）。 |
| 安全负指标 | 撤回/撤权正文被当作可用知识（必须 0）、跨项目/跨租户泄漏（必须 0）、编造数值/日期（必须 0）。 | 任一非零即该 Run 判无效，不安慰性剔除。 |

**判定规则**：

- K 未优于 B：如实报告“无收益/负收益”，不自动发布，不扩大范围。
- 样本不足、评阅一致性低（如 Cohen's κ < 0.6）：标 `INCONCLUSIVE`，不据此签署。
- 任一安全负指标非零：整组无效，先修控制再重跑。

## 6. 报告模板

```markdown
# B/K 消费验证报告 · <场景> · <日期>

状态：NOT_RUN | DESIGN_ONLY | SYNTHETIC_VERIFIED | MODEL_EVALUATED
模型：<id/version> · 预算：<tokens/steps/timeout> · 重复：<n>
知识版本：releaseId=<...> manifestDigest=<...> 发布指针版本=<V>
设备/环境：<host, node, knowledge db digest>

## 逐用例结果
| 用例 | 组 | bindDigest | snapshotDigest | resultDigest | 召回@k | 可证实采用率 | 正确性 | 缺陷/返工 | 耗时 | 备注 |
|---|---|---|---|---|---|---|---|---|---|---|
| U1 | B | — | — | ... | N/A | N/A | ... | ... | ... | |
| U1 | K | ... | ... | ... | 3/4 | 2/3 | ... | ... | ... | |

## 聚合
- 召回：K=...（分母=...）；误报率=...
- 可证实采用：K=...（不可证实条目清单见附录）
- 结果差异：正确性 Δ=...；返工 Δ=...；耗时 Δ=...
- 安全负指标：撤回正文命中=0；跨项目泄漏=0；编造数值=0

## 撤回子实验
- 撤回前：bindId=... 返回 n 条；撤回后旧 Run：excluded=WITHDRAWN×n、正文 0 条、引用台账保留 m 条
- 撤回后新 Run：绑定 records=0（EMPTY_PINNED），不含撤回条目
- 重新发布同一 (id,rev)：仍被撤回台账过滤（不复活）

## 结论与限制
- 收益结论：有/无/不确定（INCONCLUSIVE）；证据级别：...
- 未覆盖：真实模型评测、目标环境、更大样本、跨地区
- 下一步：<是否扩大/修复/放弃>

## 附录
- 证据指针：引用台账、excluded 明细、评阅盲评记录、Run 轨迹
```

报告中的数字必须来自实际执行输出与落盘证据；没有执行就写 `NOT_RUN`，不得以设计代替结果。

## 7. 本票已完成的机制证据（合成，不等于收益）

命令（在 `packages/platform-knowledge` 下实际执行）：

```bash
node --test tests/publish-consume-*.test.mjs tests/validation-receipt-*.test.mjs tests/releases.test.mjs tests/pinned-snapshot.test.mjs
```

覆盖的断言：

- **legacy 收口**（`tests/publish-consume-activation.test.mjs`）：`KnowledgeService.validate` 带 agent/operator/service 主体一律 `KNOWLEDGE_ACTIVATION_NOT_ALLOWED` 且候选保持 CANDIDATE；validator 主体可激活；`KnowledgeScopeBoundary.validate` 不再接受无主体/普通主体；`platform_knowledge_validate` 工具固定以 agent 主体调用，返回明确错误码与 V-01/V-02 回执指引，候选不激活。
- **发布→固定消费**（`tests/publish-consume-release.test.mjs`）：发布 v1 后 Run A 绑定 v1 固定集合；发布 v2 后 Run B 绑定 v2；Run A 复读不漂移，`revalidateBinding` 只报 `currentReleaseVersion=2`。
- **撤回链**（同文件）：撤回后旧 Run 固定集合逐条 `WITHDRAWN`、正文 0 条；绑定与引用台账留痕不改写；撤回后新绑定 `EMPTY_PINNED` 不含撤回条目；重新发布同一修订仍被撤回台账过滤（不复活）。

## 8. NOT_RUN 声明

- 真实模型 B/K 对照评测：**NOT_RUN**（未启动模型、未消耗评测预算、无收益结论）。
- 目标环境/试点账号/目标知识版本上的撤回演练：**NOT_RUN**（本票不启动服务，不做部署验收）。
- 合成测试只证明机制在测试夹具上成立，不证明知识对真实任务有益，也不构成发布批准。
- 真实项目数据读取/写入：**未发生（NONE）**，详见 §3 执行记录；如后续评测要读真实项目数据，须先按 §3 与项目数据授权另行批准。