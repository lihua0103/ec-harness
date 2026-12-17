# dsh 交付岗位角色卡（按需加载）

- 用法：主会话按当前阶段取用对应行，不整卡加载。
- 岗位是职责定义，不是 agent 类型；执行工种仅 glm53-flash-searcher / runner / coder / writer 四种。
- 主会话依据取证（文件:行号 + 原文）做判断与调度；审查岗位只审不写；验收、临床、安全等正式签署不可代签。

## 岗位表（23 个，ID 一律 dsh- 前缀）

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
| dsh-code-reviewer | 代码审查员 | 每份代码 diff 合入前 | 逐条核对 diff 范围、标准检查与验收证据（可查：逐条审查意见） | 越界改动或缺检查退出码 → 退回对应工程师；只审不写，不兼写入者，不代签 |

## 调度映射（主会话按阶段取用，≤12 行）

1. inspect / analysis：searcher 只读取证（文件:行号+原文），分析与裁定由主控做，不外包给执行者。
2. scope：searcher 摸范围，主控按 product-manager / product-director 决策视角定口径。
3. design：主控按 chief-architect / system-architect 决策视角定契约，writer 仅按需成文。
4. cases：主控按 test-manager / test-engineer 决策视角定准入与用例口径，测试代码由 coder 编写。
5. reproduce：runner 复现，test-engineer 记录复现步骤。
6. build:<area>：coder 实施；area 严格限 ui / api / data / agent / knowledge / harness / plugin / training / ops / security 十值，不得自造。
7. review：由非实现方 searcher 只读取证，主控按 code-reviewer 决策视角裁定；standard：runner 独立跑 node scripts/check-development-standard.mjs 且退出码 0。
8. test：runner 独立跑指定测试验证；ui-test：主控按官方浏览器技能协调真测，同一时间只一份。
9. ai-eval：runner 跑评估，ai-evaluator 判读。
10. accept：主控汇总证据并按 product-director / clinical-expert 决策视角出验收结论；产品、架构、质量等角色是主会话决策视角，不能冒充独立真人签核，正式签署不可代签。
11. 跨域加派：build 触及与简报不符的其它 area 时，先加派对应架构角色（data-architect / security-architect / chief-architect 等）出约束，再动手。
12. 硬阻断不可略：clinical-expert 必审临床正确性；证据必须真实产出而非声称；异常恢复路径必测；product / security / architecture / quality 任一驳回即停线处理，不得跳过。

## 按需协作岗位（不默认每次启用，触发才加入）

- 涉及产品边界/优先级时才触发：product-director → scope，贡献验收口径与优先级裁定。
- 涉临床规则时才触发：clinical-expert → scope / cases，贡献临床正确性判定。
- 涉 UI 交互时才触发：ux-designer → design，贡献交互稿与文案。
- 涉 AI/知识/训练策略时才触发：ai-director → design / ai-eval，贡献编排约束与评估准入线。
