---
name: dsh-delivery
description: 普通自然语言研发需求、故障投诉处理、延续请求时触发：实现 / 新增 / 优化 / 修复，报故障或投诉需处理，或基于已定需求的「实施」「继续」「接着做」（「继续」继承未完任务与原有权限）；仅诊断研发故障、查原因且明确「只分析，先别改」走 analyze 只读取证、只出结论。纯问答、仅调研、仅方案、仅评审、临床业务操作不触发；任何明确限制优先。
when_to_use: 普通对话提出研发需求、故障投诉或接续已定研发任务时使用；限定范围不豁免。只分析、只读或计划模式仅做许可的分析；停止或取消后不续派；纯咨询、仅调研、仅方案、仅评审和临床业务操作不触发。
---

# dsh-delivery：自然语言研发交付操作规程

## 1. 触发与豁免与启动纪律
- 主会话先检查当前指令，通过判断后再按语义处理、无需口令：纯问答、仅调研、仅方案、仅评审及临床业务操作豁免；明确停止 / 取消、计划 / 只读与权限限制优先，计划 / 只读仅做许可的分析，未经允许不启动实施与产品测试，限定改动范围不是豁免。本轮未加载到本技能时，由同一名 inspect searcher 一并精读本文件与范围内取证，不重复派，不因技能未发现而停工。
- 判完豁免后先定分支：**A 临床平台研发**（临床业务 AI 智能体平台研发、含本仓临床平台需求）走真实 `clinical-*` 角色联合作业（§3、§5 A 分支与 `references/roles.md`），先读 `~/.zcode/clinical-team/README.md`、`protocols/workflow.md`「联合作业」与 `protocols/issue-schema.md`；本分支不受四工种与 CLI `actions` 限制，`dispatch.mjs` 仅可选辅助，不得把四工种当临床专家。**B 非临床研发工具 / CI / 本地 Skill** 沿用四工种与 §4 CLI 编排。
- B 分支：通过判断后首派 Agent 取证，并用 runner 跑 `node .agents/skills/dsh-delivery/scripts/dispatch.mjs --team` 算动作；收到执行者回报等通知即核实、重算、执行（停止 / 取消后的迟到通知只记不续；runner 算动作的自身回执只用于消费动作，不触发递归重算），只依 `actions` 派单，WAIT 时让出执行等自动通知，不以「计划 / 已派 / 等回报」作交付，不等用户说继续。
- 进入开发：普通自然语言提出实现 / 新增 / 优化 / 修复，报故障或投诉需处理，或基于已定需求的「实施」「继续」；「继续」继承未完任务与原有权限，不重问已定事项。
- analyze 仅用于诊断研发故障、查原因且明确「只分析，先别改」：只读取证、只出结论，不写入、不启动产品测试。
- 任何明确限制优先于本规程；绝不代点确认或绕过；有不可推断的真正关键业务或未授权的不可逆 / 对外操作才追问，其余先推进独立部分。
- 项目 `zcode.json` 仅是 UserPromptSubmit 静态提示，继承现有启用和信任，不依赖它、不改权限 / 不设 Stop；任何通知不代表用户授权。

## 2. 模式与影响域判定
- mode 按语义三选一：feature（新功能）/ fix（修缺陷）/ analyze（只分析不改代码）。
- B 分支 areas 受控枚举：ui, api, data, agent, knowledge, harness, plugin, training, ops, security；feature/fix 至少 1 个，按改动波及面取最小集合。
- 纯研发工具、CI、本地 Skill 的改动选 ops，不误当成产品 Agent 行为改动（agent 域专指产品内智能体行为）。
- 追问仅限两种情形：关键业务无法从上下文推断；涉及未授权的不可逆或对外操作。其余不追问，先推进无依赖部分。

## 3. 角色与边界
- 主会话只做：理解需求、设计与裁定、拆任务、派工、验收；专职执行不越权，设计与业务裁定不外包。
- 岗位是职责不是进程。**B 分支** Agent 实际只允许四个工种：`glm53-flash-searcher / runner / writer / coder`；`references/roles.md` 按需加载，派工前读取并把岗位的职责与证据要求写进对应简报；岗位卡不是新的 subagent_type，不虚构角色，不因角色未安装停工，不开新权限，不新开会话。**A 分支**直接派真实 `clinical-product-lead / clinical-architect / clinical-developer / clinical-dev-director / clinical-qa / clinical-reviewer-dmdbd / clinical-reviewer-medstat / clinical-knowledge-engineer`，不得用四工种岗位模拟临床专家。
- **B 分支**四工种没有 Agent / SendMessage 工具，所有派工与回报由主会话中继；主控把具体证据和异议转交原岗位原人，用 SendMessage 请原人答复、返工重做；**A 分支**主控用 SendMessage 把争议与具体证据交回原岗逐条答辩、写回同一产物交原提问人复核，无争议也做真实反例检查、不强造分歧；技术裁定由主控做，不让执行者决定（A 分支专业结论由对应临床角色本人签署，主控不代签）；复测安排异人执行。
- 每份简报固定七段【目标 / 已知事实 / 范围 / 约束 / 做法 / 验收 / 输出】，项目 AGENTS.md 四条约束原样带上；回报只写事实、需哪个岗位补什么、证据、建议。
- 互不依赖的独立任务成批并行，最多 8 路含在途；同一文件同一时间只派一个 writer 或 coder；verify-all 与浏览器/UI 真测等重门禁全机同一时间只跑一份（同文件互斥与重门禁串行由主控台账保证，CLI 输入无相关字段、不校验）。
- 各域验证与真实证据要求见 `references/roles.md` 与下文各阶段，必须用命令 + 退出码 + 输出摘录、`文件:行号` + 原文，拿不到真实证据不得判绿或交付。
- `upstream/` 只读，仅调用其公开扩展点；不改权限配置，不自动提交/推送/部署/外发；尊重只读与计划模式。
- 用 TodoWrite 建任务清单，随阶段推进更新。

## 4. 依赖编排 CLI（B 分支 runner 执行；A 分支仅可选辅助）
- 本节仅适用 B 分支（非临床研发工具 / CI / 本地 Skill）；A 分支走 §5 A 分支，`dispatch.mjs` 可作辅助但不作为派工前提，不把四工种当临床专家，不以 CLI `actions` 限制 A 分支流转。
- 日常在仓库根前台执行：`node .agents/skills/dsh-delivery/scripts/dispatch.mjs --team`，JSON 走 stdin；旧无参调用仅作兼容，不作验收依据。
- stdin 只允许受控枚举与脱敏证据编号；禁止把用户原文、代码片段或路径拼进命令行。
- 建图 / 首轮输入（可直接复制；`run` 新单编号同会话不复用）：

  ```json
  {"run":"R1","mode":"feature","areas":["ui","api"],"events":[]}
  ```

  ```json
  {"run":"R1","mode":"fix","areas":["knowledge"],"events":[]}
  ```

  ```json
  {"run":"R1","mode":"analyze","areas":["agent"],"events":[]}
  ```

- 回填事件时把累计 events 原样带上重放。下例为合法累计前缀（START→PASS），仅作格式示例，不代表真实执行；E1 对应的真实出处保存在会话台账中：

  ```json
  {"run":"R1","mode":"feature","areas":["ui","api"],"events":[{"id":"inspect","status":"START","attempt":"R1/inspect/1","actor":"A1"},{"id":"inspect","status":"PASS","attempt":"R1/inspect/1","actor":"A1","evidence":"E1"}]}
  ```

- 事件字段 `{id,status,attempt,actor,evidence}`；`status` ∈ START / PASS / FAIL / BLOCKED / REOPEN；`attempt` 格式固定 `本单编号/任务id/递增序号`（如 R1 单的 `R1/inspect/1`）；`actor` 只能是 `main` 或 A 正整数（如 `A1`）。派单简报必须带 attempt；Agent / SendMessage 成功或 MAIN `kind=work` 开工后记 START（无 evidence，MAIN `kind=work` 的 attempt 为下一序号），之后才可对同一 actor + attempt 记 PASS / FAIL / BLOCKED（evidence 仅 E 正整数）；MAIN `kind=judge` 沿用最近已完结 attempt、不记 START。attempt 或 actor 失配一律拒收，禁止猜测或改写。
- REOPEN 只能由 main 发起，attempt 填目标节点最近已完结 attempt 并带新证据，且先收齐受影响在途；验证闸门失败后重开，须先收齐同层其它在途验证；返工重开 `build:<area>` 会由 CLI 清除该节点及全部后继。返工不得清掉真实阻塞，受阻节点不得直接开工，只能由主控带新证据解除；阻塞解除须有新证据。FAIL 由主控判因并转交对应岗位，BLOCKED 须写明真实阻塞与解除条件，解除后重开新 attempt。
- 返工默认回原人；动作指向的原执行者不可用（无法恢复、超时无回报或上次回报不可靠）时，主控带新证据 REOPEN 后可改派其它合格执行者（工种匹配、不忙、非该节点历史实现者），START 如实登记实际执行者；经 REOPEN 清理后的验证节点任何合格执行者均可承担。
- 主会话保留累计事件、A 正整数一一映射实际 agentId、E 正整数一一映射真实出处（每次完结 / 重开全程分配唯一新 E 编号，必须映射新证据，不得把旧回执换编号）、范围锁与分歧；事件 evidence 严格只许 E 正整数，真实短引用（命令+退出码或 文件:行号）只保存在会话台账的 E 编号映射里，不直接写入事件，禁止虚填；压缩或续作时同会话带回脱敏台账，不存提示词与秘密；编排 runner 不递归派工。
- CLI 返回含 `actions` 列表及各动作 `type`：Agent（带 `subagent_type`）、SendMessage（带原 `actor`）、MAIN（带 `kind`：`work` 为正常开工或主控节点失败后的重做，attempt 为下一序号、开工后记 START；`judge` 为验证闸门失败后的判因动作，沿用最近已完结 attempt、不记 START，判因后对相应节点 REOPEN）、WAIT（仅等通知、不轮询）、BLOCKED、DELIVER、ANALYZED；脚本只算依赖与动作，不自动调用任何工具。
- 首轮防重复：首派 inspect 时给定 `本单编号/inspect/1`（示例单 R1 即 `R1/inspect/1`），Agent 派发成功即记 START；编排 runner 用含 START 的累计前缀算动作。若并行先算空前缀，回报版本落后不得照旧二次派工；每次只消费对应最新事件前缀的 `actions`，已派先登记，过期动作丢弃并重算。
- 主控负责跨岗位分工、身份别名（A 编号→agentId）和范围锁；并行的多文件辅助只在同一 `build:<area>` 下作证据，必须收齐全部回报才可对该 attempt 记 PASS。
- 调用节奏：仅依 CLI 返回的 `actions` 派单，`ready` 不可直接派；收到执行者通知即核实、重算、执行，runner 算动作的自身回执只消费动作、不触发递归重算；WAIT 时让出执行、等自动通知，不轮询、不要求用户继续；验收前用累计事件完整复放一次；返工或会话恢复时重放台账；改动跨出已建图领域则重建图并重新验证。台账全程脱敏。
- 状态图无持久化，建图与重放只算依赖，不等于已验证；CLI 不执行也不核实任何任务，生成计划不等于完成；文档示例不能冒充执行证据。

## 5. 阶段流程（B 分支以 CLI 返回的 tasks 与 actions 为准；A 分支按临床团队 workflow 联合作业）
- B 分支 analyze：inspect → analysis，终态 ANALYZED，只出结论不改代码。
- feature：inspect → scope → design 与 cases 并行 → 各 `build:<area>`（依赖 design+cases）→ review / standard / test 并行 → 含 ui 则 ui-test → 含 agent/knowledge/harness/training 则 ai-eval（两者都有时先 ui-test 后 ai-eval）→ accept。
- fix：inspect → reproduce → scope → design / cases 并行；其余与 feature 相同。
- B 分支 review 是每次开发完成后的强制 code review（dsh-dev-director / 开发总监视角）：逐行审查真实 diff 与调用链，专门找测试用例覆盖不到的缺陷；不得只依靠测试用例，测试全部通过不能替代 review；review 未 PASS 不得 accept 进入 DELIVERABLE。
- 只有证据齐全且经独立核验（非写代码方自证）才能 accept 进入 DELIVERABLE。

### A 分支（临床平台研发，真实 clinical-* 角色，不受四工种 / CLI actions 限制）
- 产物链：`clinical-product-lead` 出用户旅程与可核对 AC → `clinical-architect` 与 `clinical-qa` 并行按同一 AC 挑战（缺漏、不可测、风险）→ `clinical-developer` 回报可行性 → 按域加入 `clinical-knowledge-engineer` / `clinical-reviewer-dmdbd` / `clinical-reviewer-medstat`，临床正确性必审且本人签署。
- 争议处理：主控用 SendMessage 把争议与具体证据交回原岗逐条答辩，写回同一产物交原提问人复核；无争议也须做真实反例检查，不强造分歧。
- 实现与审查：开发接手并自检（真实 diff + 命令/退出码）→ `clinical-dev-director` 独立逐行审真实 diff 与调用链，出 PASS / CHANGES REQUESTED / BLOCKED，未覆盖项不通过、不得以测试替代 → 同版 PASS 后才由 `clinical-qa` 与 `clinical-product-lead` 独立复核 → 任何变更使既有复核失效并返工重审。
- 临床 Agent 研发校验（仅临床产品 Agent 的行为、工具、检索与记忆、提示、编排或模型策略变更适用，普通开发不变）：主控按 `~/.zcode/clinical-team/README.md` 专业岗位表派真实角色，交付前独立核对内容指纹、真实身份与证据映射、专业复核及 S1/S2 闭环；校验命令 `node .agents/skills/dsh-delivery/scripts/clinical-check.mjs`，stdin 严格传合法 JSON：`run` 为 `R1` 式字符串、`revision` 为正整数、`actor` 为 `A1` 式字符串（A 正整数）、`evidence` 为 `E101` 式字符串（E 正整数，全历史唯一）。
- 示例（仅 ac 单事件前缀，预期输出 `IN_PROGRESS`、exit 1，非完整放行例）：

  ```json
  {"run":"R1","revision":1,"events":[{"id":"ac","revision":1,"actor":"A1","status":"PASS","evidence":"E101"}]}
  ```

- 校验 id 顺序：ac产品→(arch架构,cases测试)→answer原产品→(archCheck原架构,caseCheck原测试)→feasible开发→build同开发→review独立clinical-dev-director→(eval原测试,product原产品)，括号内可交换；一岗一人不跨岗；revision 从 1 逐次 +1、每版从 ac 重新开始，任一环节变化即整版失效并保留历史；完成事件仅 PASS/FAIL/BLOCKED，失败版本不可续过；仅 `READY_FOR_HUMAN_REVIEW`（exit 0）表示结构齐全，不能验真、不代签、不自行派工，专业岗证据仍人工核验。
- 短台账示例（主控派单【已知事实】必带 issueId+revision、AC、上游证据、未决与原人、收件人须答问题）：

  ```text
  issueId=I-014 | revision=r3 | AC: AC1 导出按钮可见可用; AC2 无权限不导出
  上游证据: clinical-product-lead/AC r3（文件:行号）; 未决: 导出列口径 / 原人 clinical-architect
  派给: clinical-developer | 须答: 口径落地可行性与风险，逐条回应未决
  ```

## 6. 派工与验收操作（B 分支；A 分支操作见 §5 A 分支）
1. inspect / scope：派 searcher 读相关代码与文档取事实；主会话据此写验收标准，对齐需求与现状的差距。
2. design：主会话自己设计方案；cases：主会话按需求定义用例与可机械核对的验收标准，派 coder 实现可执行测试，writer 只限文档、不写代码。
3. build:<area>：派 coder 改码并按目标包定点跑测试（仓库根无 package.json，不许全量盲跑）；改过 .ts/.tsx/.js/.mjs/.cjs 后在仓库根跑 `node scripts/check-development-standard.mjs` 且退出码 0。
4. review（每次 build 完成后强制 code review，不可跳过）：派与实现方不同的只读 searcher 取完整 `git diff`、改动文件全文与调用链证据，主会话按 `dsh-dev-director`（开发总监 Code Review）视角逐行审查：范围越界、逻辑与边界、异常静默、并发事务、数据存储、安全权限、契约接线、测试有效性/盲区、历史复发与项目约束，逐项给「符合 / 有 issue / 未覆盖」与 `文件:行号` 原文证据；**不得只依靠测试用例，test 通过不能替代 review，review 未 PASS 不得 accept**；standard / test 派独立 runner 跑门禁与测试，不复用实现方自证；驳回时主控判因，用 SendMessage 把具体证据与异议转交原实现者返工，返工后的新 diff 必须重新 review 至 PASS，不能跳过。
5. ui-test：触及工作台时用官方浏览器技能由主会话协调验证，执行者不可代签；真实工作台加真实模型的结果与固定用例分开报告。
6. ai-eval：验证知识/智能体改动在下一个任务里被真正用上，而不是只在当轮生效。
7. 真实环境不可测的项，如实回填 BLOCKED 并写明缺什么，不伪绿。
8. 每批派工按 CLI 的 needs 就绪关系推进；派单带 attempt，收到回报后由主控按同 actor + attempt 回填事件；验收以命令+退出码+输出摘录、`文件:行号`+原文为证据，独立复测由异人执行。

## 7. 交付
- 完整链路：需求澄清 → 验收标准 → 差距 → 写代码与测试 → 构建接线 → 独立证据 → 实际试用 → 修复复测 → 交付。
- 交付简报必须含：用户可亲自试用的步骤、已验证范围与证据、未完成项与风险。
- analyze 模式交付原因分析与建议，明确不改代码；用户后续说「改」再转 feature/fix 流程。
- A 分支叠加 `protocols/workflow.md`「联合作业」与 issue-schema 留痕，最终验收交用户 / 临床专家签核，主控不代签。

## 8. 示例
- B 分支「给工作台加导出按钮」：mode=feature，areas 至少含 ui，波及接口则加 api，走完整流程至 DELIVERABLE。
- B 分支「修复知识发布后下次任务没用上的问题」：mode=fix，areas 含 knowledge 或 agent，先 reproduce 复现再修。
- B 分支「只分析原因，先别改代码」：mode=analyze，只推进到 ANALYZED，产出原因结论，不动代码。
- A 分支「临床平台加用药核对导出」：product-lead 出用户旅程与 AC，architect/QA 按同 AC 挑战，developer 回报可行性，clinical-dev-director 审真实 diff，同版 PASS 后 QA 与产品独立复核。
