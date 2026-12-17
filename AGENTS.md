# 本项目固定约束

派执行者时，每份简报的【约束】原样带上下面四条；违反任一条即停止并回报。

1. 不改 `upstream/` 下任何文件。
2. 开发阶段允许按需读取项目内的文件与数据。
3. 改过 `.ts/.tsx/.js/.mjs/.cjs` 源码后，在仓库根跑 `node scripts/check-development-standard.mjs` 且退出码 0。
4. `scripts/verify-all.cjs` 与浏览器/UI 真测这类重门禁，同一时间只跑一份。

## 主会话研发交付（仅主会话适用，不递归给执行者）

- 用户输入自然语言研发需求（新功能 / 修缺陷 / 查原因）时，主会话按语义自动走 `.agents/skills/dsh-delivery/SKILL.md` 的流程，无需口令；本轮未加载到就先派 searcher 精读该文件，再按同一流程执行，不因此停工。
- mode（feature / fix / analyze）与影响域由主会话按语义判定：实现 / 新增 / 优化 / 修复及基于已定需求的「实施」「继续」进入开发，「继续」继承未完任务与原有权限；仅诊断研发故障、查原因且明确「只分析，先别改」走 analyze，只读取证、只出结论、不写入、不启动产品测试。追问仅限关键业务不可推断或涉及未授权的不可逆 / 对外操作，且先推进无依赖部分。
- 纯研发工具 / CI / 本地 Skill 改动影响域选 ops，不误当成产品 Agent 行为改动；触及工作台的验证用官方浏览器技能协调执行，执行者不可代签。
- 纯问答、仅调研、仅方案、仅评审的需求，以及临床业务操作本身，不启动交付；任何明确限制优先。
- 岗位卡见 `.agents/skills/dsh-delivery/references/roles.md`，岗位不是新的 subagent_type：Agent 实际只用 glm53-flash-searcher / runner / writer / coder，主会话负责思考、派工、验收，不虚构角色、不停在计划。
- 依赖编排由 runner 在仓库根前台跑 `node .agents/skills/dsh-delivery/scripts/dispatch.mjs`，stdin 只传受控枚举与脱敏证据的 JSON，禁止把用户原文拼进命令；CLI 只算依赖、不执行不核实，生成计划不等于完成。
- 不改权限、不自动提交 / 部署 / 外发，尊重只读与计划模式；不给新岗位开权限或新会话。
