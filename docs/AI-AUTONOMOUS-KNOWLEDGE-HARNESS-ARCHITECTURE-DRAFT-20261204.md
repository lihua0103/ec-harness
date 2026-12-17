# Harness AI 自主运行与持续学习知识架构（草案）

> **代际标注（2026-12-09，ENG-02）**：本文是第 4 代历史架构文档，已被现行架构取代，只作专项输入与溯源，不再是架构入口；与现行架构冲突时以下列单一入口为准。现行架构单一入口：[DSH 知识 AI 智能体平台 · 架构核心设计（2.1 开发定稿）](clinical-doc/01-系统架构设计.md)，配套[详细需求说明书](clinical-doc/02-详细需求说明书.md)与[详细开发计划](clinical-doc/03-详细开发计划.md)。
<!-- doc-generation: role=superseded; generation=4; entry=clinical-doc/01-系统架构设计.md -->
<!-- 代际：G4；已由 01-系统架构设计.md 取代；现行入口：clinical-doc/01-系统架构设计.md -->

版本：0.1-draft · 日期：2026-12-04 · 状态：**架构评审前草案，不是实现承诺**

## 0. 设计目的

本草案不是对现有 `platform-knowledge`、`platform-control` 或插件代码做局部修补，而是定义一套可替换实现的目标架构：

> AI 智能体能够在授权范围内自主观察、规划、执行、验证、复盘、形成候选知识、回归评测、恢复长任务并持续改进；但任何智能体都不能自行扩大权限、改变事实、把自报结论写成验证事实或绕过发布门禁。

“自主”与“自我授权”严格分离：

```text
自主计划 / 自主调用工具 / 自主重试 / 自主复盘 / 自主提出知识
                         ≠
       自主授予权限 / 自主修改生产策略 / 自主宣称业务验收
```

本文件在架构评审通过前不接入当前系统、不修改现有运行合同、不删除现有实现。

---

## 1. 现状判断：保留什么，推翻什么

### 1.1 必须保留的安全不变量

以下原则是目标架构的基础，不因引入开源 Agent 或工作流产品而放宽：

1. DSH 控制面是 Run、Session、Artifact、Principal 和授权的事实源。
2. DSH KnowledgeService 是知识对象、修订、验证回执、发布指针和撤回台账的唯一写者。
3. 一个 Run 绑定不可漂移的知识快照；新知识只能影响新 Run。
4. 运行事实、项目证据、候选知识、发布知识、评分母本分区存储。
5. Agent、Worker 和开源组件只能提交命令、候选或回执，不能直接写权威 SQLite/Postgres。
6. 模型自报的 retrieved、used、validated、approved 不构成事实。
7. 候选知识不能进入业务 Run 快照；候选只能进入复盘、验证和审核面。
8. 真实临床正文、受试者信息、项目专属阈值、路径和凭据不得进入经验知识正文。
9. 所有跨进程动作必须具备幂等键、租约、epoch、超时、回执和可重放审计。
10. 撤回必须优先于重新取用；回滚不能复活已撤回条目。

### 1.2 必须推翻的现有假设

当前系统的主要问题不是少几个 API，而是以下假设不成立：

- 运行事件投影后，后续会有人手动推动复盘；
- 候选产生后，固定 seed coverage 可以验证任意新候选；
- 有了 `issueValidationRequest` / `applyValidationReceipt` 就等于有验证执行能力；
- projection、learning case、candidate 三套台账可以各自维护而不需要统一状态转移；
- 注册一个 knowledge-review skill 就等于具备复盘编排；
- 把更多候选直接放进 Run 检索可以解决“知识用不上”；
- 引入一个开源 Agent/Workflow/RAG 产品就能自动获得可靠的学习闭环。

目标架构必须把这些假设替换成可证明的控制回路。

---

## 2. 总体架构：六平面、一个事实账本

```text
┌──────────────────────────────────────────────────────────────┐
│ L6 运营与治理面                                               │
│ 工作台 / 审批 / 策略 / 发布 / 撤回 / 预算 / 责任主体           │
└──────────────────────────────┬───────────────────────────────┘
                               │ commands / decisions
┌──────────────────────────────▼───────────────────────────────┐
│ L5 Agent Harness 控制面                                       │
│ Planner · Supervisor · Tool Router · Critic · Learner          │
│ 任务图、停止条件、预算、恢复、重试、模型路由、能力令牌         │
└──────────────────────────────┬───────────────────────────────┘
                               │ durable commands/events
┌──────────────────────────────▼───────────────────────────────┐
│ L4 工作流与执行面                                              │
│ DSH Run/Session · Sandbox Worker · Validator Worker             │
│ 可插拔 LangGraph/Temporal/Kestra/OpenHands 等适配器             │
└──────────────────────────────┬───────────────────────────────┘
                               │ evidence / receipts
┌──────────────────────────────▼───────────────────────────────┐
│ L3 评测与知识生命周期面                                        │
│ Hypothesis · Candidate · Check · Evaluation · Release           │
│ ACTIVE 只能由独立验证/正式操作者通道事务产生                    │
└──────────────────────────────┬───────────────────────────────┘
                               │ pinned references
┌──────────────────────────────▼───────────────────────────────┐
│ L2 检索与上下文面                                              │
│ Scope Filter · FTS/Tags · 可选 ANN · Evidence Assembly          │
│ Run 只读固定快照；候选单独隔离                                  │
└──────────────────────────────┬───────────────────────────────┘
                               │ references / digests only
┌──────────────────────────────▼───────────────────────────────┐
│ L1 事实与边界面                                                │
│ Principal · Run · Artifact · Event · Audit · Policy · Digest     │
│ 真实项目正文仍留在授权业务域，不复制到知识库                    │
└──────────────────────────────────────────────────────────────┘
```

六个平面的职责不能互相替代：

| 平面 | 权威问题 | 不允许做什么 |
|---|---|---|
| 事实与边界 | 发生了什么、谁能读什么 | 不替模型生成结论 |
| 检索与上下文 | 当前任务可参考什么 | 不授予权限、不返回越快照内容 |
| 评测与知识 | 哪条方法被什么证据验证 | 不把模型自评当验证 |
| 工作流与执行 | 任务执行到哪里、如何恢复 | 不直接改知识状态 |
| Agent Harness | 下一步做什么、何时停止 | 不越过策略门禁 |
| 运营与治理 | 谁批准、何时发布/撤回 | 不读取不必要的业务正文 |

---

## 3. Harness 自主运行模型

### 3.1 五类角色

目标架构不再把“一个模型 + 一组工具”视为智能体，而是使用职责隔离的角色：

1. **Planner**：把目标转化为有界任务图；不能写业务事实或知识状态。
2. **Executor**：在能力令牌允许范围内调用工具；只能产出结果和证据。
3. **Observer**：读取事件、超时、资源、产物和回执；不修改结论。
4. **Critic/Evaluator**：独立检查目标是否达成、证据是否完整、是否存在矛盾。
5. **Learner**：从授权的失败/QC/纠正事件提炼 SafeAbstraction 候选；不能自验证、自激活。

同一模型可以在不同阶段执行不同角色，但角色的权限、输入和输出合同必须不同，不能靠 prompt 文字声明替代权限隔离。

### 3.2 一个自主任务的耐久状态机

```text
INTENT_RECEIVED
  → ADMITTED
  → PLANNED
  → READY
  → RUNNING
  → OBSERVING
  → VERIFYING
  → SUCCEEDED
  → LEARNING_SIGNAL?
  → REVIEWING
  → CANDIDATE?
  → VALIDATING
  → EVALUATED
  → RELEASE_PENDING
  → RELEASED / REJECTED / REVOKED
```

每个状态必须有：

- 状态进入事件；
- 状态退出命令；
- 允许的前置状态；
- 主体和能力令牌；
- 输入摘要；
- 输出摘要；
- 停止/失败原因；
- 预期重试策略；
- 可重放证据。

模型的自然语言“完成”永远不是状态转移条件。

### 3.3 自主控制回路

每一轮由同一套控制回路驱动：

```text
Observe → Decide → Act → Verify → Record → Re-plan
   ▲                                      │
   └────────────── bounded loop ─────────┘
```

控制回路必须在以下任一条件满足时停止：

- 验收条件全部由事实账本满足；
- 预算耗尽；
- 重试上限达到；
- 状态不可恢复；
- 权限/边界失效；
- 需要人工决策；
- 检测到证据矛盾或数据漂移。

禁止“直到模型满意为止”的无限循环。

---

## 4. 学习闭环：从事件到可发布方法

### 4.1 学习对象分层

每个真实训练项目确实都应成为系统的经验输入，但“项目经验进入知识池”不能等同于“把项目原文和项目结果复制进公共知识库”。目标架构采用四层经验模型：

```text
P0 项目事实与证据
  方案、ALS、CRF、字段、访视、母本、运行产物
  权威来源：项目域 / Run / Artifact；不进入跨项目知识索引
        ↓ 只引用标识、摘要和授权读取句柄
P1 项目方法账本
  本项目采用的处理策略、字段映射、判定理由、失败修正、工具参数经验
  scope=project；可供本项目后续 Run 和项目复盘使用
        ↓ 去项目化抽象 + 卫生检查 + 来源关联
P2 可迁移方法候选
  跨项目可复用的临床数统方法、设计模式、边界和反例
  state=CANDIDATE；只进入 review/validation 面
        ↓ 独立验证、回归评测、发布策略
P3 已验证发布知识
  可供同等条件/规则设计直接检索的 ACTIVE 方法卡
  进入新 Run 固定快照，带版本、适用条件、反例和证据
```

因此，系统应自动记录每个项目的**结构化处理经验**，但必须区分：

- 项目专属事实：留在项目域；
- 项目方法账本：可持久化，但只在项目授权范围可见；
- 跨项目方法：必须去项目化并经过独立验证；
- 已验证方法：才允许进入后续业务 Run 的固定知识快照。

这能同时满足“每个实训项目都为知识池提供经验”和“不能把真实项目数据泄漏到公共知识库”两个要求。

```text
Run Fact
  ↓ 只引用标识和 digest
Learning Signal
  ↓ Learner 形成项目方法账本或可迁移假设
Project Method Ledger / Hypothesis
  ↓ 去项目化、卫生检查、结构校验
Candidate Knowledge
  ↓ 生成可执行 checks，进入独立验证域
Validated Knowledge
  ↓ 发布策略 + 快照绑定
Published Knowledge
```

### 4.2 统一学习事件

事件来源不再只按 FAILED/UNKNOWN 粗分，而由 `LearningSignalPolicy` 决定：

- Run failed / unknown；
- QC 明确指出方法问题；
- 操作者 CORRECTED；
- 双臂对照出现稳定差异；
- 回归测试出现可重复失败；
- 知识过期/冲突/漂移；
- 计划性知识复盘任务。

成功 Run 默认不生成学习个案。只有满足策略条件的成功信号才会进入学习流，避免噪声爆炸。

### 4.3 每个训练项目的自动入账合同

“每个项目都为系统积累经验”必须是平台自动保证的事实，而不是依赖模型记得调用某个工具。每个训练项目完成或被判定为可复盘时，Harness 自动创建一个 `ProjectExperienceLedger`：

```ts
interface ProjectExperienceLedger {
  ledgerId: string;
  projectId: string;
  runId: string;
  inputManifestDigest: string;
  knowledgeSnapshotDigest?: string;
  artifactDigest?: string;
  entries: Array<{
    entryId: string;
    kind:
      | 'METHOD_APPLIED'
      | 'DESIGN_PATTERN'
      | 'FIELD_MAPPING'
      | 'VISIT_MAPPING'
      | 'PARAMETER_CORRECTION'
      | 'FAILURE_CORRECTION'
      | 'UNRESOLVED'
      | 'PROJECT_EXCEPTION';
    situationFingerprint: string;
    methodFingerprint?: string;
    evidenceRefs: Array<{ source: string; digest: string; locator?: string }>;
    outcome: 'APPLIED' | 'CORRECTED' | 'REJECTED' | 'PENDING_REVIEW';
    reusableDecision?: 'PROJECT_ONLY' | 'CANDIDATE_FOR_TRANSFER' | 'NO_REUSE';
  }>;
  status: 'OPEN' | 'SEALED' | 'REVIEWED';
  createdAt: string;
}
```

自动入账分为四步：

1. **事实抽取**：从 Run 事件、工具回执、最终产物回读和人工复核中提取结构化事实；不接受模型自报作为唯一来源。
2. **项目方法记录**：把本项目采用的处理方法、字段/访视映射、参数纠正和失败修正写入项目 scope 账本；正文仍受项目授权保护。
3. **可迁移性判定**：Learner 比较当前项目与既有方法卡，输出 `PROJECT_ONLY`、`CANDIDATE_FOR_TRANSFER` 或 `NO_REUSE`，必须附依据和证据摘要。
4. **跨项目蒸馏**：只有 `CANDIDATE_FOR_TRANSFER` 才生成去项目化候选；候选必须经过卫生闸、结构化 claims/checks、独立验证和发布门。

关键区别：

```text
自动记录项目经验       = 平台事实闭环，不能丢
自动形成可迁移候选     = Learner 的受控推理结果
自动进入公共 ACTIVE    = 独立验证 + 发布策略，不由模型决定
```

即使 Learner 判断“不可迁移”，也要留下 `PROJECT_ONLY` 或 `NO_REUSE` 的结构化结论，不能让项目经验无声消失。

### 4.4 同等场景的直接复用路径

当新项目进入 Harness 时，系统不把历史项目全文塞入上下文，而执行以下固定路径：

```text
当前方案/ALS/CRF/访视/字段设计
        ↓
形成 current-situation fingerprint + inputManifest
        ↓
检索 ACTIVE 方法卡（按场景族、条件、EDC、证据槽位）
        ↓
返回方法卡、适用条件、反例、checks、版本和证据
        ↓
按当前项目工件重绑定 evidenceSlots
        ↓
缺证/冲突/不适用 → 进入待确认清单，不猜测
        ↓
Harness 生成 DVP / Listing / Viz / Participants 产物
        ↓
工具机械验收 + 产物读回 + 规则级引用账
        ↓
结果写入 ProjectExperienceLedger
```

同场景复用必须满足：

- 命中的是 ACTIVE 方法卡，不是历史项目原文；
- 当前条件满足方法卡 `preconditions`；
- 当前项目证据能够填充所需槽位；
- 当前 Run 绑定的知识版本和 checks 可追溯；
- 任何不适用条件或冲突都显式返回；
- 生成失败与人工修正自动成为下一轮项目账本输入。

这使 Harness 具备“根据历史经验直接生成”的能力，但生成仍然是**经验卡 + 当前项目证据重绑定**，不是复制历史答案。

### 4.5 学习个案、投影、候选必须是一条状态链

三者不能是互不回写的三张表。设计为一个 `LearningEpisode` 的多视图：

```ts
interface LearningEpisode {
  episodeId: string;
  sourceEvent: {
    eventId: string;
    runId: string;
    pluginId: string;
    projectId?: string;
    inputDigest?: string;
    artifactDigest?: string;
  };
  state:
    | 'OPEN'
    | 'CLAIMED'
    | 'ANALYZING'
    | 'NO_REUSABLE_CONCLUSION'
    | 'CANDIDATE_CREATED'
    | 'VALIDATING'
    | 'VALIDATED'
    | 'REJECTED'
    | 'STALE';
  candidateRef?: { knowledgeId: string; revision: number; contentDigest: string };
  origin?: { roundId?: string; diffDigest?: string; category?: string };
  lease?: { holder: string; epoch: number; expiresAt: string };
}
```

`projection`、`learning_case`、`candidate` 是查询投影，但状态转移必须由同一事务/同一事件流驱动，不能分别自报。

### 4.6 Learner 的自主权限

Learner 可以：

- 领取待分析事件；
- 在项目授权范围内读取 Run 事实；
- 形成去项目化方法抽象；
- 生成结构化 checks；
- 提交候选；
- 明确记录 NO_REUSABLE_CONCLUSION；
- 请求追加证据；
- 请求独立验证。

Learner 不可以：

- 读取未授权项目或母本；
- 把原文写入知识库；
- 把候选直接写成 ACTIVE；
- 伪造验证回执；
- 让自己成为自己的独立验证者；
- 改变学习策略、权限、预算或发布策略。

---

## 5. 新知识验证模型

### 5.1 从固定摘要绑定改为“候选声明 + 注册执行器”

固定 seed coverage 继续支持随包种子，但不能作为运行期新候选的唯一验证路径。

候选应携带受限结构化断言：

```ts
interface ExecutableClaim {
  claimId: string;
  executorId: string;       // 只允许插件 manifest 注册的执行器
  input: unknown;            // 仅合成输入，受封闭 schema 校验
  expectedDigest: string;    // expected 由批准的 executor/fixture 派生
  guardGroups: Array<'positive' | 'negative' | 'boundary'>;
}
```

候选不得携带：

- 任意函数或脚本；
- 自定义执行器；
- 未经注册的 expected；
- 真实项目正文；
- 只由模型生成的“证明已通过”字段。

### 5.2 双层验证

每个候选至少同时通过：

1. **候选声明检查**：候选的每条 claim 对应注册 executor，并且输入满足合成数据 schema。
2. **独立守护检查**：插件固定提供至少一条 positive、一条 negative、一条 boundary；expected 和执行逻辑不来自候选。

只有以下条件全部满足才可进入 `VALIDATED`：

```text
候选 digest 未漂移
+ executor artifact digest 一致
+ 固定守护用例非空且全通过
+ 候选 claims 全覆盖且全通过
+ 验证主体与候选生成主体不同
+ 回执一次性、未过期、epoch 正确
+ 没有撤回、冲突或并发修订
```

### 5.3 ValidationExecutor

验证执行域是独立的 DSH 插件/进程，不共享知识库写权限：

```text
KnowledgeService
  → ValidationRequest
  → ValidationExecutor 插件
  → ValidationReceipt
  → KnowledgeService CAS
```

执行器只可：

- 读取被 request 固定的候选修订；
- 读取插件已安装的 executor 和 fixture；
- 运行封闭用例；
- 返回逐项结果和摘要。

中心服务只可：

- 签发 request；
- 校验 receipt；
- 在事务内决定状态；
- 记录证据；
- 触发发布门禁。

---

## 6. 检索与消费分层

### 6.1 三个检索面

| 检索面 | 可读对象 | 用途 |
|---|---|---|
| `reference` | ACTIVE + 明确标记的文档语料 | 普通任务参考 |
| `run-pinned` | 当前 Run 快照内 ACTIVE | 受控业务生成 |
| `review` | CANDIDATE、验证回执、学习个案元数据 | 复盘、审核、验证 |

CANDIDATE 不能进入 `run-pinned`。业务 Run 零命中时可以返回候选存在性摘要和复核入口，但不返回候选正文，不暗中回落。

### 6.2 检索结果必须带证据

每次检索都返回：

- query digest；
- Principal 和 scope digest；
- snapshot/release digest；
- returned references；
- excluded references 和原因；
- candidate count（仅在 review/零命中诊断面）；
- search mode 和 degraded 标识；
- latency/budget；
- 是否被 Agent 实际引用的后续事实由 cite/RuleIR 记录，不由检索结果推断。

---

## 7. 开源产品接入原则：只做 DSH 插件适配器

### 7.1 不允许引入第二真源

任何开源产品都不能直接成为：

- Run 状态源；
- 知识修订源；
- Principal/权限源；
- 发布/撤回源；
- 审计源；
- 业务产物源。

开源产品只能通过 DSH 插件实现以下一种或多种适配器：

```text
AgentRuntimeProvider
WorkflowExecutorProvider
ValidationExecutorProvider
RetrieverProvider
EvaluationProvider
SandboxProvider
ObservabilityExporter
```

### 7.2 候选开源组件的角色定位

| 组件类别 | 可借鉴/适配方向 | 不能交给它的责任 |
|---|---|---|
| LangGraph / AutoGen / CrewAI | Agent 状态图、角色协作、检查点、工具编排 | 权限、知识写入、发布、最终事实 |
| OpenHands | 受控代码/工具执行沙箱、长任务交互 | 直接访问临床数据或中心库 |
| Temporal / Kestra / DBOS | Durable workflow、重试、租约、定时和恢复 | 取代 DSH Run/审计/授权事实源 |
| LlamaIndex / Haystack / RAGFlow | 索引、Retriever、文档连接器、引用 | 取代 ACTIVE/快照/作用域策略 |
| Phoenix / OpenTelemetry / Langfuse 类工具 | trace、评测、观测和成本指标 | 作为业务质量或临床验收判定源 |
| 外部 Eval 框架 | 结构化评测、回归集、指标计算 | 直接写 ACTIVE 或发布指针 |

具体组件必须经过许可证、供应链、数据流和隔离评审后才能接入；名称本身不构成推荐。

### 7.3 MCP 的取舍：不进入核心架构

MCP 本身是工具/资源互操作协议，不是知识库、持续学习系统、Durable Harness 或权限事实源。结合当前 DSH 的真实目标，**MCP 不作为内部主协议，也不作为本轮架构和开发前置条件**。

当前内部优先采用：

- DSH 原生强类型工具合同；
- `Command → Event → Projection → Receipt` 事实链；
- DSH Principal、Policy、Run、Artifact 和 KnowledgeService；
- 进程内或受控跨进程的版本化接口；
- 统一的 `commandId / causationId / correlationId / runId / snapshotDigest` 关联字段。

原因不是 MCP 不好，而是当前最主要的风险不在工具互操作，而在：

1. 项目经验是否完整沉淀；
2. 项目专属事实和可迁移方法是否分离；
3. 候选是否可验证；
4. 验证是否有真正的独立执行器；
5. 发布知识能否被同场景 Run 稳定检索和复用；
6. 崩溃、重试、撤回和版本漂移能否恢复。

这些问题引入 MCP 也不会自动解决，反而可能增加协议转换、权限映射、供应链和观测面。

MCP 仅保留为未来的**外部互操作适配器候选**，适用条件必须同时满足：

- 外部 Agent Runtime 确实只能通过 MCP 接入；
- DSH 原生工具合同无法以合理成本复用；
- MCP 适配不会产生第二事实源；
- 有完整的授权、审计、结构化结果、版本锁定和失败关闭实现；
- 通过一个真实插件的互操作、越权、断连、重试和回执验收。

届时它只能位于边缘适配层：

```text
外部 Agent / 开源产品
          │（可选）
    MCP Adapter Plugin
          │（翻译，不拥有事实）
DSH 原生 Command / Tool / Receipt Contract
          │
DSH Control + KnowledgeService（唯一事实源）
```

在 MCP 适配器被正式批准前：

- 不新增 MCP Gateway；
- 不以 MCP 替换现有 DSH 工具；
- 不把 MCP Resource 当作知识库；
- 不把 MCP tool 调用当作验证回执；
- 不把 MCP Server 当作 Agent 工作流调度器。

### 7.4 DSH 插件适配合同

每个外部组件必须有独立插件 manifest：

```json
{
  "pluginId": "ec-agent-runtime-langgraph",
  "kind": "adapter",
  "upstream": { "name": "...", "version": "...", "license": "...", "digest": "..." },
  "provides": ["AgentRuntimeProvider"],
  "reads": ["run.refs", "knowledge.run-pinned"],
  "writes": ["run.commands", "evidence.receipts"],
  "forbidden": ["knowledge.direct-write", "policy.mutate", "release.force"],
  "network": "declared-only",
  "sandbox": "required",
  "evaluation": { "suite": "...", "version": "..." }
}
```

接入验收必须证明：

- 外部组件只能通过 DSH 工具/事件合同工作；
- 不能绕过 scope、snapshot、audit 和 policy；
- 中心服务不可用时不会静默写入本地第二库；
- 组件升级有 artifact digest、回归集和回滚路径；
- 许可证和依赖风险有台账。

---

## 8. 策略、权限和自主等级

### 8.1 自主等级

| 等级 | 能力 | 仍需外部门禁 |
|---|---|---|
| A0 | 只读分析、提出计划 | 不产生副作用 |
| A1 | 在沙箱执行工具、生成证据 | 工具能力令牌 |
| A2 | 自动重试、恢复、复盘、提交候选 | 预算、租约、卫生闸 |
| A3 | 自动运行独立验证、形成 VALIDATED | 独立 executor、回执、CAS |
| A4 | 自动生成 canary release / shadow Run | 发布策略与隔离环境 |
| A5 | 生产默认知识发布 | 组织策略明确批准；临床业务验收不能由模型代替 |

默认所有插件从 A0 开始，按验收事实逐级启用。不存在“全局打开自主模式”。

### 8.2 策略即代码

以下策略必须是版本化、可审计、不可由 Agent 修改的策略对象：

- 可访问项目和文档前缀；
- 可调用工具及参数 schema；
- 预算和超时；
- 可生成的副作用级别；
- 学习信号触发条件；
- 候选数据边界；
- 验证器与执行域；
- 发布、canary、撤回条件；
- 需要人工的状态转移。

---

## 9. 事实账本、恢复和可观测性

### 9.1 命令与事件分离

- Command：请求改变状态，必须有主体、能力、幂等键和预期版本。
- Event：已经发生的事实，只增不改，带 eventId、causationId、correlationId、actor、digest。
- Projection：可重建视图，不是真源。
- Receipt：外部执行证据，不是模型回复。

### 9.2 每个自主循环必须可回答

```text
谁发起？
依据哪个事件？
使用了哪个策略/模型/插件版本？
调用了哪些工具？
读取了哪些固定快照？
产生了哪些证据？
哪一个独立检查通过？
谁/什么主体允许下一状态？
如果崩溃，下一次从哪里恢复？
如果发现错误，如何撤回而不改写历史？
```

### 9.3 必须观测的指标

- active workflow / lease / stale lease；
- planned → completed / failed / abandoned；
- tool success / timeout / retry / boundary rejection；
- evidence completeness；
- candidate aging；
- validation pass / scope insufficient / stale receipt；
- release canary regression；
- knowledge retrieval no-hit honesty；
- cross-scope leak（目标为 0）；
- token、时间、工具和外部组件成本。

---

## 10. 评审前的关键架构问题

在任何代码接入前，领域架构师必须对以下问题形成一致结论：

1. DSH Run/Session 是否继续作为唯一任务事实源，外部 Workflow 只做执行适配？
2. 首版是否采用一个 Durable Orchestrator，还是由 DSH 自身实现最小状态机？
3. Agent Runtime 是否允许 LangGraph/OpenHands 等多个实现并存？如何保证统一证据合同？
4. 候选的 executable claims 是否采用插件注册 executor + 固定守护用例？
5. 是否允许自动进入 VALIDATED？哪些情形必须人工？
6. Release 是否允许自动 canary，生产默认是否永远需要组织策略？
7. 文档 RAG、方法知识、个人偏好和运行事实是否继续四域分离？
8. 是否引入 ANN/vector？若引入，如何保证它只是召回器而不是第二真源？
9. 多插件知识智能体如何共享平台能力而不共享领域事实？
10. 开源组件的许可证、版本、供应链和升级回滚门禁由谁负责？
11. 自主循环的最大预算、最大深度、最大重试、最大并发是多少？
12. 真实临床项目正文是否只可在临时授权执行域中读取，且绝不进入 Agent 长期记忆？

---

## 11. 开发准入门槛（评审通过后仍需满足）

架构一致通过不等于可以直接开发。必须先完成：

### G0 架构门

- 评审意见全部收敛；
- 未决项有决策人和期限；
- 与 ADR-0001、ADR-0004、ADR-0005 和 DSH 插件开发规范无冲突；
- 明确哪些现有代码废弃、迁移、保留；
- 明确开源组件清单和许可证；
- 明确数据边界登记。

### G1 合同门

- Command/Event/Receipt/Projection 合同冻结；
- AgentRuntime/Workflow/Validator/Knowledge/Policy 插件接口冻结；
- 状态机转移表和错误码冻结；
- 旧 Run、旧知识、旧发布指针的兼容/迁移/回滚方案冻结。

### G2 合成验证门

- 失败、成功、超时、崩溃、重复投递、租约过期、模型胡说、工具越权、候选泄漏、验证漂移、撤回和恢复均有合成场景；
- 能证明“模型说完成但事实未完成”不会进入成功状态；
- 能证明任意外部插件不能越过 DSH 权限和知识写者。

### G3 宿主验证门

- 真实 DSH 宿主接线；
- 真实工作台可观察；
- 独立验证执行域可恢复；
- 运行、知识、审计、发布和撤回链路均留实际输出；
- 未完成的项目只报候选/参考，不报生产就绪。

---

## 12. 明确不采用

1. 不把任何单一开源框架当作整个 Harness。
2. 不让 Agent 直接写知识库、Run store 或发布指针。
3. 不把向量相似度当作验证或授权。
4. 不把候选直接暴露给生产 Run 以“提高召回”。
5. 不让生成候选的 Agent 同时成为唯一验证者。
6. 不用自然语言“已完成”替代事实回执。
7. 不用无限自治替代预算、策略和停止条件。
8. 不把临床业务批准交给模型或知识状态机。
9. 不为每个插件创建独立知识真源。
10. 不在一致评审前开始代码接入或迁移现有实现。

---

## 13. 草案结论

目标不是把现有知识库继续补成“更多工具 + 更多状态”，而是建立一个可持续的**项目经验蒸馏系统**：

```text
每个训练项目
  → 记录项目方法账本
  → 识别可迁移处理经验
  → 去项目化并形成方法候选
  → 独立验证与回归评测
  → 发布为版本化经验卡
  → 同等场景 Harness 检索固定经验
  → 直接生成 DVP / Listing / Viz / Participants 等插件产物
  → 新项目结果继续反馈和进化
```

最终期望的同场景路径是：

```text
新项目方案 / ALS / CRF / 访视 / 字段设计
        ↓
Harness 识别场景、条件、设计模式和缺证槽位
        ↓
检索 ACTIVE 方法卡与适用范围
        ↓
按当前项目证据重绑定，不复制历史项目正文
        ↓
生成 DVP 或其他插件产物
        ↓
机械检查、独立评估、业务复核
        ↓
把差异和新处理方法回写项目账本
        ↓
达到迁移条件后形成下一版候选知识
```

这里的“像蒸馏模型一样”不是把每个项目直接训练进模型参数，而是形成**可审计的外部方法记忆**：

- 方法卡保存适用条件、步骤、输入槽位、反例、检查器和证据；
- Harness 在同等场景下先检索方法卡，再进行当前项目重绑定；
- 生成结果必须带知识版本、证据引用和检查回执；
- 结果不佳时，系统能区分项目特例、业务误判、工具 Bug、评分 Bug、模板问题和可迁移方法；
- 只有可重复、可验证、跨项目适用的方法才升级为公共 ACTIVE 知识。

因此，真正的效率提升来自：

```text
项目经验累积
+ 可迁移方法抽象
+ 场景匹配检索
+ 受控证据重绑定
+ 独立回归验证
= Harness 同场景直接产出
```

而不是来自：

```text
把所有历史项目文本塞进向量库
或把某个 MCP / Agent 框架接入后宣称系统会自动学习
```

在 MCP 是否适用这一点上，本草案的最终判断是：**当前核心架构不采用 MCP；优先把 DSH 原生 Harness、项目经验账本、知识蒸馏和验证发布闭环做稳定。MCP 仅作为未来外部互操作的可选适配器，不影响本系统达到自主运行学习目标。**

只有当这七部分形成一个可恢复、可验证、可回滚的闭环后，系统才可以称为“AI 智能体自主运行学习平台”。在此之前，任何单点的自动 capture、自动 validate、自动 RAG 或自动发布，都只能是局部自动化，不是自主智能体架构。
