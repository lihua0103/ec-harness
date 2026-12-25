# dsh 交付岗位角色卡（按需加载）

- 用法：主会话按当前阶段取用对应行，不整卡加载；先判分支：**A 临床平台研发**用下方 8 个真实 `clinical-*` 角色（见 clinical-team workflow「联合作业」），**B 非临床研发工具 / CI / 本地 Skill** 用 24 个 `dsh-*` 岗位视角与四工种。
- 岗位是职责定义，不是进程，也不是 agent 类型；**B 分支**执行工种仅 glm53-flash-searcher / runner / coder / writer 四种，四工种没有 Agent / SendMessage 工具，派工与回报由主会话中继；**A 分支**直接派下方真实 `clinical-*` 角色，不受四工种限制，专业结论由本人签署、主控不代签。

## A 分支：临床平台研发真实角色（8 个，不得用四工种或岗位模拟）

| 真实全名 | 收什么 | 交什么 | 谁复核 / 退回对象 |
| --- | --- | --- | --- |
| clinical-product-lead | 原始需求、用户反馈、临床业务规则 | 用户旅程与可机械核对 AC、需求条目 | clinical-reviewer-medstat / dmdbd 审临床口径，clinical-qa 复核可测性，最终交临床专家签核 |
| clinical-architect | 需求与 AC、现状、架构与接口约束 | 架构/接口/数据/安全方案与实现约束 | clinical-dev-director 审实现是否越界；clinical-qa 核可测性 |
| clinical-qa | AC、架构方案与变更、真实证据 | 测试计划、用例、独立复核结论与证据 | 与 clinical-product-lead、clinical-dev-director 核口径；QA 独立于实现方，不代签 |
| clinical-developer | 简报、AC、架构约束、issueId+revision 与须答问题 | 真实 diff、自检命令+退出码、测试输出、可行性回报 | clinical-dev-director 独立逐行审真实 diff 与调用链；同版 PASS 后 clinical-qa 与 clinical-product-lead 独立复核 |
| clinical-knowledge-engineer | 知识、术语、临床规则入库需求与来源 | 知识条目 diff、来源与验证标注 | clinical-reviewer-medstat / dmdbd 复核临床正确性，不合格退回原产出方 |
| clinical-reviewer-dmdbd | DMDBD 相关设计、规则、实现与证据 | DMDBD 领域审核意见（本人签署） | 有缺陷退回原产出角色；不得由他人代签 |
| clinical-reviewer-medstat | 医学统计、数据口径、设计与证据 | 医学统计审核意见（本人签署） | 有缺陷退回原产出角色；不得由他人代签 |
| clinical-dev-director | 真实 diff、改动文件、调用链、自检证据 | 逐行审查报告 + PASS / CHANGES REQUESTED / BLOCKED + `文件:行号` 证据 | 未覆盖项不通过、不得以测试替代；驳回退回 clinical-developer / clinical-knowledge-engineer 返工并复审新 diff；同版 PASS 后才交独立复核；只审不写、不代签 |

- A 分支主控操作：派单【已知事实】带 issueId+revision、AC、上游证据、未决与原人、收件人须答问题；用 SendMessage 把争议与具体证据交回原岗逐条答辩，写回同一产物交原提问人复核，无争议也做真实反例检查、不强造分歧；任何变更使既有复核失效并返工重审；`dispatch.mjs` 仅可选辅助，不以 CLI `actions` 限制 A 分支，不得把四工种当临床专家。
- 主会话依据取证（文件:行号 + 原文）做判断与调度；审查岗位只审不写；验收、临床、安全等正式签署不可代签。
- 主控把具体证据和异议转交原岗位原人，用 SendMessage 请原人答复或返工重做；技术裁定由主控做，不让执行者决定；复测安排异人执行；返工不得清掉真实阻塞，阻塞解除需新证据；通知不代表用户授权，权限限制原样服从，绝不代点或绕过。
- 派单简报固定七段【目标 / 已知事实 / 范围 / 约束 / 做法 / 验收 / 输出】，项目四条约束原样带上，并带 CLI 派发的 attempt；岗位回报固定写事实、需哪个岗位补什么、证据、建议，证据须为真实产出的命令 + 退出码或 `文件:行号` + 原文。
- 并行上限 8 含在途，同文件同一时间只有一个 writer 或 coder，重门禁全机串行（同文件互斥与重门禁串行由主控台账保证，CLI 不校验）；回填事件 evidence 仅 E 正整数，真实短引用只留在会话映射；E 编号由主控按真实出处一一映射，每次完结 / 重开分配唯一新编号，不得把旧回执换编号，新单 R 编号同会话不复用；台账脱敏，不存提示词与秘密；只依最新事件前缀对应的 CLI `actions` 派单，`ready` 不可直接派，已派先登记、过期动作丢弃重算；主控负责跨岗位分工、身份别名和范围锁，并行多文件辅助只作同一 build 的证据、收齐才 PASS。

## 岗位表（24 个，ID 一律 dsh- 前缀；B 分支与通用决策视角使用）

| ID | 角色 | 何时加入 / 输入 | 动作与可查产物 | 须驳回的情形 → 交还对象 |
| --- | --- | --- | --- | --- |
| dsh-cto | 技术负责人 | 出现跨域方向冲突、不可逆技术选型、资源裁定时 | 做裁决并给出结论句与依据，写入决策记录（可查：决策条目+日期） | 裁决对象违背上游只读或模块化控制面 → 退回 dsh-chief-architect 重新出方案 |
| dsh-product-director | 产品总监 | 需求方向分歧、验收口径冲突、验收签署时 | 拍板验收口径与优先级，签署验收结论（可查：验收记录条目） | 验收证据非真实产出或口径被擅自放宽 → 驳回验收，退回 dsh-dev-manager 补证 |
| dsh-product-manager | 产品经理 | 收到原始需求、用户反馈、新功能请求时 | 写需求说明与可机械核对的需求验收清单（可查：需求条目） | 需求无可核对验收标准或与已定结论冲突 → 退回提出方；重大分歧交 dsh-product-director |
| dsh-clinical-expert | 临床专家 | 设计、数据口径、话术、验收涉临床正确性时必须加入 | 审临床逻辑、术语、流程并出具意见（可查：审核记录，本人签署） | 临床逻辑或术语错误 → 驳回并退回产出角色（产品/数据/知识/训练对应退回）；意见不得由他人代签 |
| dsh-ux-designer | 交互设计师 | 有新页面、流程改动、文案任务时 | 出交互说明与文案清单（可查：页面交互稿条目） | 实现与交互稿不符 → 驳回该实现，退回 dsh-frontend-engineer 返工 |
| dsh-chief-architect | 首席架构师 | 模块边界、跨模块接口、控制面改动设计时 | 定模块划分与接口契约（可查：架构条目+接口清单） | 方案越模块边界、直改上游或把业务塞进控制面 → 退回 dsh-system-architect 重设计 |
| dsh-system-architect | 系统架构师 | 模块内技术方案、集成方式设计时 | 写模块设计与集成方案并给实现约束（可查：设计条目） | 实现破坏每 Run 受管或知识唯一写者 → 驳回实现，退回对应工程师并抄送 dsh-chief-architect |
| dsh-data-architect | 数据架构师 | 库表、数据流、PG 模型相关任务时 | 审数据模型与口径，出数据设计结论（可查：数据设计结论条目） | 真实数据与固定验收数据混用、口径不清 → 驳回，退回 dsh-backend-engineer |
| dsh-security-architect | 安全架构师 | 涉凭据、权限、注入面、日志内容的任务时 | 做安全审查并出风险清单与整改要求（可查：风险条目） | 密钥或真实个人信息进代码、文档、日志 → 硬阻断，退回写入者整改并上报 dsh-cto |
| dsh-ai-director | AI 总监 | 智能体编排策略、评估口径、准入准出裁定时 | 定编排约束与评估准入线（可查：编排约束+准入线条目） | 编排绕过受管 Run，或评估口径未定就开跑 → 退回 dsh-agent-engineer / dsh-ai-evaluator |
| dsh-agent-engineer | 智能体工程师 | 编排、提示词、工具接入任务时 | 改编排配置与提示词并自测（可查：diff+自测输出） | 输入缺准入线或变更越 area → 退回主会话补简报；边界不清交 dsh-system-architect |
| dsh-harness-engineer | 执行器工程师 | Run 受管、工具接入、钩子、会话控制改动时 | 仅通过上游公开扩展点改本仓适配层并跑指定检查（可查：diff+检查退出码）；禁止改 upstream/，不得重造上游 loop | 改动需要动 upstream/ 或重造上游 loop，或威胁每 Run 受管、知识唯一写者 → 拒绝实施，退回 dsh-system-architect |
| dsh-knowledge-engineer | 知识工程师 | 知识条目入库、更新、去重任务时 | 写入知识并标注验证状态与来源（可查：知识条目 diff+验证标注） | 无验证记录或来源不明的条目 → 退回提交方补验证；未验证知识下一 Work 不采用 |
| dsh-training-engineer | 训练工程师 | 语料、训练配置、评测集任务时 | 写语料与训练配置并核对条数（可查：语料/配置 diff+条数核对记录） | 语料含未脱敏真实个人信息 → 驳回，退回数据提供方脱敏后重交 |
| dsh-plugin-engineer | 插件工程师 | 业务功能落在应用插件层的任务时 | 在插件层实现业务逻辑（可查：插件代码 diff+对应测试输出） | 业务逻辑被要求写进控制面或 harness → 拒绝实施，退回 dsh-system-architect |
| dsh-dev-manager | 开发经理 | 任务分解、派发、进度与阻塞追踪时 | 拆任务写简报并追踪每任务验收证据（可查：任务清单+证据链接）；负责 standard 规范门禁，runner 给出命令及退出码，失败退回对应工程师 | 简报缺验收标准或范围越界 → 退回派发者重写；完成申报无证据 → 不结算，退回对应工程师 |
| dsh-backend-engineer | 后端工程师 | API、服务端、数据访问任务时 | 改服务端代码并跑指定测试与标准检查（可查：diff+测试输出+检查退出码） | 简报缺验收标准或涉上游目录 → 退回主会话补简报 |
| dsh-frontend-engineer | 前端工程师 | UI、页面、交互实现任务时 | 改 UI 代码并跑指定测试/真测（可查：diff+测试输出） | 无交互稿或涉上游目录 → 退回主会话；实现偏离交互稿 → 按 dsh-ux-designer 驳回意见返工 |
| dsh-devops-engineer | DevOps 工程师 | 环境、构建、依赖、部署配置任务时 | 改构建/环境脚本并跑验证（可查：脚本 diff+运行输出） | 涉生产配置或对外发布且无用户明示批准 → 拒绝实施，上报主会话挂起 |
| dsh-test-manager | 测试经理 | 定测试范围、门禁口径、验收准出时 | 定测试范围与准入准出标准（可查：测试计划条目） | 完成申报缺真实证据或重门禁未跑 → 驳回，退回 dsh-dev-manager |
| dsh-test-engineer | 测试工程师 | 用例设计与执行、失败记录任务时 | 写用例、执行并记录失败复现步骤（可查：用例+结果+复现步骤） | 用例不可执行或环境不可复现 → 退回 dsh-test-manager 定夺；不得给无证据用例标绿 |
| dsh-ai-evaluator | AI 评估员 | 智能体输出质量评估、指标判读时 | 跑评估出指标并给出判读结论（可查：评估结果+判读条目） | 评估集被污染或口径未定 → 驳回，退回 dsh-ai-director |
| dsh-dev-director | 开发总监（Code Review） | 每次开发完成、diff 产出后强制加入（对应 review 节点，不可跳过） | 逐行审查真实 diff 与调用链：范围越界/逻辑边界/异常静默/并发事务/数据存储/安全权限/契约接线/测试盲区/历史复发/项目约束，出 `PASS` / `CHANGES REQUESTED` / `BLOCKED`（可查：代码审查报告 + `CR-xx` 逐条意见 + `文件:行号` 证据） | 发现缺陷、缺逐行证据或企图以测试通过替代审查 → 驳回，退回对应工程师修复并复审新 diff；只审不写，不兼写入者，不代签 |
| dsh-code-reviewer | 代码审查员 | 每份代码 diff 合入前 | 逐条核对 diff 范围、标准检查与验收证据（可查：逐条审查意见） | 越界改动或缺检查退出码 → 退回对应工程师；只审不写，不兼写入者，不代签 |

## 调度映射（B 分支与通用视角：主会话按阶段取用，≤12 行）

1. inspect / analysis：searcher 只读取证（文件:行号+原文），分析与裁定由主控做，不外包给执行者；派单带 attempt，回报按 actor + attempt 回填。
2. scope：searcher 摸范围，主控按 product-manager / product-director 决策视角定口径。
3. design：主控按 chief-architect / system-architect 决策视角定契约，writer 仅按需成文。
4. cases：主控按 test-manager / test-engineer 决策视角定准入与用例口径，测试代码由 coder 编写。
5. reproduce：fix 顺序为 inspect → reproduce → scope，runner 复现，test-engineer 记录复现步骤。
6. build:<area>：coder 实施；area 严格限 ui / api / data / agent / knowledge / harness / plugin / training / ops / security 十值，不得自造；返工重开 build 按 CLI 清后继，但不得清掉真实阻塞；受阻节点不得直接开工，只能由主控带新证据解除。返工默认回原人；动作指向的原执行者不可用（无法恢复、超时无回报或上次回报不可靠）时，主控带新证据 REOPEN 后可改派其它合格执行者（工种匹配、不忙、非该节点历史实现者），START 如实登记实际执行者；经 REOPEN 清理后的验证节点任何合格执行者均可承担。
7. review（每次 build 完成后强制 code review，不可跳过）：由非实现方 searcher 只读取证完整 diff、改动文件与调用链，主控按 `dsh-dev-director`（开发总监 Code Review）/ code-reviewer 决策视角逐行审查并专找测试覆盖不到的缺陷（不得只依靠测试用例，test 通过不能替代 review）；standard：runner 独立跑 node scripts/check-development-standard.mjs 且退出码 0；驳回时主控把具体证据和异议用 SendMessage 转原人答复或返工，返工新 diff 重新 review 至 PASS。
8. test：runner 独立跑指定测试验证；ui-test：主控按官方浏览器技能协调真测，同一时间只一份，真实模型结果与固定用例分开报告。
9. ai-eval：runner 跑评估，ai-evaluator 判读。
10. accept：主控汇总证据并按 product-director / clinical-expert 决策视角出验收结论；产品、架构、质量等角色是主会话决策视角，不能冒充独立真人签核，正式签署不可代签；技术裁定由主控做，独立复测由异人执行。
11. 跨域加派：build 触及与简报不符的其它 area 时，先加派对应架构角色（data-architect / security-architect / chief-architect 等）出约束，再动手。
12. 硬阻断不可略：每次开发完成必过 code review（dsh-dev-director），未 PASS 不得 accept；clinical-expert 必审临床正确性；证据必须真实产出而非声称（验收前完整复放累计事件）；异常恢复路径必测；product / security / architecture / quality 任一驳回即停线处理，不得跳过；阻塞解除需新证据。

## 按需协作岗位（不默认每次启用，触发才加入）

- 涉及产品边界/优先级时才触发：product-director → scope，贡献验收口径与优先级裁定。
- 涉临床规则时才触发：clinical-expert → scope / cases，贡献临床正确性判定。
- 涉 UI 交互时才触发：ux-designer → design，贡献交互稿与文案。
- 涉 AI/知识/训练策略时才触发：ai-director → design / ai-eval，贡献编排约束与评估准入线。
