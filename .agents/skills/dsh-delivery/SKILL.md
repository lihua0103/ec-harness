---
name: dsh-delivery
description: 用户要求研发交付时触发：实现 / 新增 / 优化 / 修复，或基于已定需求的「实施」「继续」（「继续」继承未完任务与原有权限）；仅诊断研发故障、查原因且明确「只分析，先别改」走 analyze 只读取证、只出结论。纯问答、仅调研、仅方案、仅评审、临床业务操作不触发；任何明确限制优先。
---

# dsh-delivery：自然语言研发交付操作规程

## 1. 触发与豁免
- 主会话按语义判断，无需口令；本轮未加载到本技能时，先派 `glm53-flash-searcher` 精读本文件，再按同一流程执行，不因技能未发现而停工。
- 进入开发：要求实现 / 新增 / 优化 / 修复，或基于已定需求的「实施」「继续」；「继续」继承未完任务与原有权限，不重问已定事项。
- analyze 仅用于诊断研发故障、查原因且明确「只分析，先别改」：只读取证、只出结论，不写入、不启动产品测试。
- 豁免：纯问答、仅调研、仅方案、仅评审；临床业务操作本身不是研发任务；任何明确限制优先于本规程。

## 2. 模式与影响域判定
- mode 按语义三选一：feature（新功能）/ fix（修缺陷）/ analyze（只分析不改代码）。
- areas 受控枚举：ui, api, data, agent, knowledge, harness, plugin, training, ops, security；feature/fix 至少 1 个，按改动波及面取最小集合。
- 纯研发工具、CI、本地 Skill 的改动选 ops，不误当成产品 Agent 行为改动（agent 域专指产品内智能体行为）。
- 追问仅限两种情形：关键业务无法从上下文推断；涉及未授权的不可逆或对外操作。其余不追问，先推进无依赖部分。

## 3. 角色与边界
- 主会话只做：理解需求、设计与裁定、拆任务、派工、验收；专职执行不越权，设计与业务裁定不外包。
- Agent 实际只允许四个工种：`glm53-flash-searcher / runner / writer / coder`；`references/roles.md` 按需加载，派工前读取并把岗位的职责与证据要求写进对应简报；岗位卡不是新的 subagent_type，不虚构角色，不因角色未安装停工，不开新权限，不新开会话。
- 每份简报带【目标/已知事实/范围/约束/做法/验收/输出】，项目 AGENTS.md 四条约束原样带上；互不依赖的独立任务成批并行，最多 8 路；同一文件同一时间只派一个 writer 或 coder；verify-all 与浏览器/UI 真测全机同一时间只跑一份。
- `upstream/` 只读，仅调用其公开扩展点；不改权限配置，不自动提交/推送/部署/外发；尊重只读与计划模式。
- 用 TodoWrite 建任务清单，随阶段推进更新。

## 4. 依赖编排 CLI（runner 执行）
- 仓库根前台执行：`node .agents/skills/dsh-delivery/scripts/dispatch.mjs`，JSON 走 stdin。
- stdin 只允许受控枚举与脱敏证据编号；禁止把用户原文、代码片段或路径拼进命令行。
- 建图（首批输入），可直接复制：

  ```json
  {"mode":"feature","areas":["ui","api"]}
  ```

  ```json
  {"mode":"fix","areas":["knowledge"]}
  ```

  ```json
  {"mode":"analyze","areas":["agent"]}
  ```

- 回填事件（后续轮次把累计 events 原样带上重放；下例为合法累计前缀 inspect→scope→design→cases，仅作示例，E1–E4 对应的证据保存在会话台账中，并非真实执行）：

  ```json
  {"mode":"feature","areas":["ui","api"],"events":[{"id":"inspect","status":"PASS","evidence":"E1"},{"id":"scope","status":"PASS","evidence":"E2"},{"id":"design","status":"PASS","evidence":"E3"},{"id":"cases","status":"PASS","evidence":"E4"}]}
  ```

- 事件字段 `{id,status,evidence}`；status ∈ PASS / FAIL / BLOCKED / REOPEN；失败重试或阻塞解除用同一 id 回填 PASS，代码返工用 REOPEN 清除该节点及全部后继，返工改了代码必须 REOPEN 对应 `build:<area>`。evidence 用脱敏证据编号或非空短引用（命令+退出码或 文件:行号），映射保存在会话台账，禁止虚填。
- 返回 `{state,tasks,ready,failed,blocked}`，tasks 含 `id,needs,executor,role`；state ∈ ACTIVE / FAILED / BLOCKED / DELIVERABLE，analyze 终态 ANALYZED。
- 调用节奏：不必每步都调。建图后按 ready 节点的 needs 逐批派工；交付前用累计 events 复核一次；返工或会话恢复时重放台账；改动跨出已建图领域则重建图并重新验证。台账全程脱敏。
- 状态图无持久化，建图与重放只算依赖，不等于已验证；CLI 只计算依赖，不执行也不核实任何任务，生成计划不等于完成。

## 5. 阶段流程（以 CLI 返回的 tasks 为准）
- analyze：inspect → analysis，终态 ANALYZED，只出结论不改代码。
- feature：inspect → scope → design 与 cases 并行 → 各 `build:<area>`（依赖 design+cases）→ review / standard / test 并行 → 含 ui 则 ui-test → 含 agent/knowledge/harness/training 则 ai-eval（两者都有时先 ui-test 后 ai-eval）→ accept。
- fix：在 inspect 之后、design 之前额外插入 reproduce；其余与 feature 相同。
- 只有证据齐全且经独立核验（非写代码方自证）才能 accept 进入 DELIVERABLE。

## 6. 派工与验收操作
1. inspect / scope：派 searcher 读相关代码与文档取事实；主会话据此写验收标准，对齐需求与现状的差距。
2. design：主会话自己设计方案；cases：主会话按需求定义用例与可机械核对的验收标准，派 coder 实现可执行测试，writer 只限文档、不写代码。
3. build:<area>：派 coder 改码并按目标包定点跑测试（仓库根无 package.json，不许全量盲跑）；改过 .ts/.tsx/.js/.mjs/.cjs 后在仓库根跑 `node scripts/check-development-standard.mjs` 且退出码 0。
4. review：派与实现方不同的只读 searcher 取 diff 与证据，主会话判断；standard / test 派独立 runner 跑门禁与测试，不复用实现方自证；失败派回对应实现者修复后重验，不能跳过。
5. ui-test：触及工作台时用官方浏览器技能由主会话协调验证，执行者不可代签；真实工作台加真实模型的结果与固定用例分开报告。
6. ai-eval：验证知识/智能体改动在下一个任务里被真正用上，而不是只在当轮生效。
7. 真实环境不可测的项，如实回填 BLOCKED 并写明缺什么，不伪绿。
8. 每批派工按 CLI 的 needs 就绪关系推进；验收以命令+退出码+输出摘录、`文件:行号`+原文为证据。

## 7. 交付
- 完整链路：需求澄清 → 验收标准 → 差距 → 写代码与测试 → 构建接线 → 独立证据 → 实际试用 → 修复复测 → 交付。
- 交付简报必须含：用户可亲自试用的步骤、已验证范围与证据、未完成项与风险。
- analyze 模式交付原因分析与建议，明确不改代码；用户后续说「改」再转 feature/fix 流程。

## 8. 示例
- 「给工作台加导出按钮」：mode=feature，areas 至少含 ui，波及接口则加 api，走完整流程至 DELIVERABLE。
- 「修复知识发布后下次任务没用上的问题」：mode=fix，areas 含 knowledge 或 agent，先 reproduce 复现再修。
- 「只分析原因，先别改代码」：mode=analyze，只推进到 ANALYZED，产出原因结论，不动代码。
