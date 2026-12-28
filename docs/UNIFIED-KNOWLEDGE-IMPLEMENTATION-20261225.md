# 统一知识库架构 V1.0 开发落地说明（2026-12-25）

依据：`docs/DSH智能体平台-统一知识库架构设计-V1.0-20261225.docx`（下称"设计"）。
本文记录本次实现的代码落点、数据库迁移、接口面、验收用例映射与尚未完成的边界；所有未执行或被保留的旧路径均如实列出。

## 1. 总体落地

设计要求的"一个平台一个知识库"以新增的**统一知识库子系统**落地在 `packages/platform-knowledge/src/unified/`，与既有 PostgreSQL 权威存储同库、共用 `PgKnowledgeStore` 同步桥连接；旧 `knowledge_*` 快照/绑定路径继续服务存量 Run，不被破坏。新 Run 的决策点、使用记录、依赖边、自动录入、撤回台账与正式模板授权全部走新子系统。

| 设计条款 | 实现文件 | 说明 |
| --- | --- | --- |
| 4.4.1 统一主题表 | `src/unified/topics.ts`、迁移 `knowledge_unified_topics` | 15 个 EDC 中立业务主题；覆盖五插件现有全部主题别名；`als` 按语义拆为 listing（源数据定位与处理管线）与 edc-build（建库规格与数据库设计）两主题；同名别名无插件上下文时多义拒绝（不猜） |
| 7.3 / 11 清单第 3 版 | `src/manifest.ts`、`plugins/*/knowledge/manifest.json` | 支持 `schemaVersion: 2 | 3`；第 3 版新增 `decisionPoints`、`topicMap`、`applicabilityDimensions`；五插件清单升级为 v3，共声明 12/6/3/4/5 个决策点；第 2 版继续兼容，未声明决策点时按工具—主题映射生成默认决策点；校验决策点主题存在、检索要求合法、必查必须有失败策略 |
| 4.3 / 4.6 知识对象与适用判断 | `src/unified/types.ts`、`src/unified/retrieval.ts` | 四类知识、四类口径、五要素、确认状态、来源与触发、冲突、状态；适用标签按维度显式声明，未声明维度记为"未声明"不当作通用；主题精确 > 适用标签 > 词法排序；四要素缺失如实标 `UNKNOWN`；统计/医学口径命中呈现来源/确认状态/反例并提示专家复核 |
| 5.2 去项目化卫生闸 | `src/unified/hygiene-gate.ts` | 项目标识、文件与结构标识、个体与站点标识、原文连续片段（默认 12 汉字 / 6 英文单词，比对仅内存）、方案特异性参数与逻辑（参数化表述放行）、改写变体复检、元数据字段、五要素不齐；只返回命中类别与计数，不回显原文；受治理词典由调用方注入、不存知识库 |
| 5.1 / 5.3 / 5.4 自动录入与确认状态 | `src/unified/runtime.ts`（`ingestExperience`、`ingestAtTaskEnd`、`applyValidationResult`、`confirmExpert`、`recordUserCorrection`） | 经卫生闸后立即 `ACTIVE` 并加入当前发布版本；登记来源/触发/任务引用、无法解释的只留不可逆文件引用字段；验证套件录入后自动运行（必须真进程退出证据 + 正/反/边界齐全，空覆盖不记通过）；无套件保持 `UNVERIFIED` 不伪造；与既有用例相反立即撤回；连续用户纠正默认 3 次自动撤回；模型/工具自报确认状态被拒 |
| 5.5 正式模板独立授权 | `src/unified/template-authorization.ts`、`knowledge_unified_templates` | 独立版本号、签署人、来源白名单；训练成品来源直接拒收；OOXML ZIP 解析检查封面、审批页、隐藏页、页眉页脚、文档属性、嵌入对象；发布版本冻结模板版本，平台按场景/适用标签自动绑定，入参出现模板选择项即拒绝，不隐式取最新 |
| 5.6 / 5.7 发布、撤回、冲突、反馈 | `src/unified/runtime.ts` + `store.ts` | 发布版本冻结条目/模板与撤回水位；自动录入追加到当前版本但对在途任务冻结范围不可见；修订不可修改，新修订须声明 `supersedes` 且旧修订标 `SUPERSEDED`；撤回/取代写永久台账不可复活；依赖边账本按任务/决策点/发布版本/尝试次数唯一键幂等；受影响项可按知识标识反查并标记既有产物"依赖已失效知识，待人工确认"；结论相反同主题同适用自动标记冲突，并列呈现待人工裁决 |
| 6.1–6.3 决策点与触发判定 | `src/unified/decision.ts`、`src/unified/runtime.ts`、`packages/platform-control/src/knowledge-decision-closure.ts` | 必查/情境判定/不查；触发判定纯函数不查库；受控免查声明五项齐全、理由限定三类；必查不允许免查（仅知识服务不可用降级除外）；平台闭合校验（检索记录或合规免查）；整单"本次运行无知识"声明拒绝；取消质量复核角色与汇总步骤跳过；模型逐条声明采用/不采用及理由 |
| 6.4 快照与按需检索 | `src/unified/runtime.ts`（`bindTask`、`retrieve`） | 任务启动生成轻量索引（标识、修订、主题、适用标签、摘要指纹），正文按需批量取回；检索请求逐分支保留主题与脱敏查询意图；决策点检索最多 3 次数据库查询（主题路由、词法检索、批量取条目各至多 1 次）；同一运行重复触发同一修订走缓存；知识服务不可用按第三类免查降级并标注"知识不可用" |
| 6.5 / 6.6 证据链与变更传播 | `src/unified/runtime.ts`（`checkChanges`、`citeForDecision`、`registerArtifact`、`recoverRun`） | 引用前/检索前/登记前核对撤回、取代、发布移动、模板失效；登记提交在事务内再次核对撤回水位（D08），并直接核对条目当前状态；依赖边写入失败按预算重试，超限不登记产物、决策点证据不完整；服务重启依据已登记记录恢复未闭合决策点 |
| 6.8 / 6.9 共享口径 | `src/consume-plugin.ts`、`src/cordis.ts` | 消费端接受所有 `ACTIVE` 条目（含共享范围与其他插件来源），仅拒绝非生效状态；绑定集合仍限本 Run 冻结修订 |
| 4.5 原件轨 / 不可逆引用 | `src/unified/irreversible-reference.ts`、`src/unified/hygiene-gate.ts` | 文件来源只记录带密钥散列的不可逆引用（含任务盐与密钥版本，密钥不落知识库）；原件文本只在卫生闸内存中比对，不写库/不回显 |
| 4.5 / D28 推理通道约定 | `src/unified/inference-policy.ts` | 零留存/不训练/部署/传输加密/审计安排未全部核实即禁止原件进入推理通道，只能使用脱敏结构化输入 |
| 9.5 / D29/D30 训练目录入口 | `src/unified/training-entry.ts` | 只接受目录地址一个输入；写死的资料路径、文件清单、子目录、默认值一律拒绝并说明字段；换目录无需改脚本/配置（旧训练脚本尚未迁移到该入口，见第 4 节） |

## 2. 数据库迁移与接口面

- 迁移文件：`packages/platform-knowledge/pg/migrations/uk-01-unified-knowledge.sql`（expand-only、幂等可重放），由 `src/pg/bootstrap.ts` 纳入 schema 摘要与自动重放；新增表：`knowledge_unified_topics/entries/releases/release_pointers/revocations/decisions/skips/usage/edges/conflicts/validations/templates/gaps/rejections/corrections/model_evaluations`。
- 服务入口：`KnowledgeService.unifiedRuntime(options)`（独立实例）与 `KnowledgeService.sharedUnifiedRuntime(tenant)`（HTTP/工具共用的按租户缓存实例）。
- HTTP 面：`packages/platform-knowledge/src/http.ts` 新增 `/unified/*` 路由（主题表、自动录入、绑定、决策点开始/检索/采用/免查/闭合/核对/撤回/引用/登记产物、验证标注、专家确认、发布、模板授权/绑定/撤回、恢复、冲突、免查抽样/挑战、用户纠正）。全部纳入 `SERVICE_ROUTES`，经既有认证器；未认证请求 401；租户只取连接身份，不采信请求体。
- 测试：`packages/platform-knowledge/tests/unified-knowledge.test.mjs`（17 项）、`packages/platform-control/tests/knowledge-decision-closure.test.ts`（5 项）。

## 3. 附录 D 验收用例映射

| 用例 | 落地与验证 |
| --- | --- |
| D01–D04 | `knowledge-decision-closure.test.ts`（平台闭合校验纯函数）+ `unified-knowledge.test.mjs`（触发判定、免查声明校验、抽样/挑战实现） |
| D05 | `unified-knowledge.test.mjs` D05/D31/D35：必查零命中产物只作草稿标"待人工确认"，最终产物登记被拒 |
| D06 | 同文件 D06：知识服务不可用降级、必查不得完成、恢复后新尝试可继续 |
| D07 | 同文件 D07：运行中撤回后检索/引用/登记均阻断，受影响项反查，依赖免查声明失效重判 |
| D08 | 同文件 D08：核对与登记之间撤回，事务内复核拒绝登记 |
| D09 | 同文件 D08/D09/D10：重复派发 3 次使用记录与依赖边各 1 条 |
| D10 | 同文件：依赖边写入失败抛错、决策点证据不完整、恢复后重试可登记 |
| D11 | 同文件：新运行时实例 `recoverRun` 列出未闭合决策点，闭合后清空 |
| D12 | 同文件 D07/D12：撤回后新任务绑定同一发布版本，索引与检索不含该条目 |
| D13 | 同文件 D13：非 Rave 目标 EDC 不注入 Rave 约定，标注"目标 EDC 未适配，需人工确认" |
| D14 | 同文件 D14/D15：发布版本冻结模板版本自动绑定，入参版本选择被拒，不隐式取最新 |
| D15 | 同文件：训练成品来源拒收；模板二进制封面含项目标识拒收 |
| D16/D17 | 同文件 D16/D17：14 类泄漏样本全部拒绝且不回显；40 条通用合法经验全部放行（≥95%） |
| D18 | 同文件 D18：查询意图逐字进入请求并持久化；请求对象无丢失分支；HTTP 路由按同一 runtime 构造请求 |
| D19 | 同文件 D19：未认证/错误凭据访问 `/unified/retrieve`、`/unified/topics` 返回 401；请求体伪造租户无效 |
| D20 | 同文件 D33：原件哨兵不进入条目/拒绝记录/缺口记录；卫生闸拒绝结果不回显原文 |
| D21 | 同文件 D21：共享范围 ACTIVE 条目被其他插件消费成功；非生效状态仍拒绝 |
| D22 | 同文件 D18/D23/D27/D34：自报确认状态、模型运行验证、模型专家确认均被拒 |
| D23 | 同文件：统计/医学口径自动录入可检索，标注自动录入/未验证/专家复核提示，不显示专家确认 |
| D24 | 同文件 D24：决策点检索 SELECT 次数与 `queryCount` 均 ≤3 |
| D25 | 同文件 D25：服务关闭后触发判定仍可执行且 <50ms |
| D26 | 同文件 D24：同运行重复触发同修订命中缓存、0 次查询；任务结束自动录入 |
| D27 | 同文件：无套件插件录入保持 `UNVERIFIED`，验证记录为空，不伪造 |
| D28 | 同文件 D29/D30 含 `evaluateInferenceChannel`：未核实即禁止原件进入推理通道 |
| D29/D30 | 同文件：目录地址合法通行，写死路径/文件清单/子目录/默认值拒绝 |
| D31 | 同文件 D05/D31/D35：零命中任务结束自动录入，来源自动录入、触发零命中、立即可被新任务检索 |
| D32 | 同文件 D07/D12/D32：用户纠正生成新修订取代旧条目，旧条目 `SUPERSEDED` 入台账，在途任务按撤回阻断 |
| D33 | 同文件 D33：含项目编号的待录入经验被拒、第二次送检失败记知识缺口、不回显原文、不落库 |
| D34 | 同文件 D18/D23/D27/D34：验证未通过与既有用例相反立即撤回，新检索不再返回，依赖产物标记待人工确认 |
| D35 | 同文件 D05/D31/D35：在途任务冻结范围不追加新录入条目，之后启动的新任务可检索 |

## 4. 未完成 / 保留边界（如实登记）

1. **控制面检索门禁**：新统一决策点闭合门禁已接入控制面终态收口（`knowledgeDecisionClosure: off|observe|enforce|auto`，缺省 `auto` 沿用 `knowledgeRetrievalGate` 模式）；经 `/unified/closure` 读取平台闭合事实，存在统一决策记录时以新闭合校验为准、失败关闭/审计；无统一决策记录的旧访问面/隔离桩继续走旧 `knowledge-retrieval-gate.ts`，兼容存量 Run。
2. **Worker 钩子**：已新增 `src/unified/hooks.ts` 并在 `cordis.ts` 的 `runBindingFile` 路径挂载 `agent/pre-step` 钩子：首个模型步骤前为绑定场景声明的决策点建立平台记录、触发检索、写入使用账与采用声明并闭合；钩子失败不阻断/改写 agent 步骤。统一录入的 ACTIVE 条目同时镜像到既有 `knowledge_revisions`（shared ACTIVE），既有插件工具/绑定快照可直接检索到统一知识；撤回/取代同步镜像状态。尚未替换自定义消息注入与工具级采用声明（目前仍由既有固定消费工具通道提供知识正文）。
3. **旧训练脚本**：已移除 `scripts/lib/knowledge-loop/steps.mjs` 与 `scripts/lib/dvp-learning-round/project.mjs` 的人工基线自动注册模板行为（设计 9.1），`driver.test.mjs` 33/33 保持通过；目录地址入口校验模块 `training-entry.ts` 已落地（写死路径/清单/子目录拒绝）。旧 driver 仍保留 registry/固定子目录参数作为兼容评测工具，尚未整体切换到平台新建项目 + 目录地址的真实流程。
4. **D21 以外的插件实测**：Listing / Participants / Viz / EDC Build 的知识效果与性能预算（第 10 章）尚未做真实并发压测与逐插件实测。
5. **存量模板资产迁移**：3 份二进制模板资产的来源核验、隔离与迁移（第 9 章）未执行，需业务确认与真实库只读凭据。
6. **统计/医学口径是否须专家确认后才能用于正式判定**（开放项 12.2）未裁定，当前按自动录入口径并做使用标注。
7. **语义检索评测门**与 pgvector/本地 embedding 服务未在本轮变化范围内（沿用 2026-12-21 升级基线）。
8. **旧数据与测试库清理**：本次已按用户要求清空本地测试/开发知识库（`ecpknw_40cc06d9f4eddca689af9b3a` 与 `postgres` 库的全部知识相关表行，保留库结构）并删除 44 个测试残留库与旧隔离 PG 残留目录；dsh_control/dsh_knowledge/sysmain-dev/expert_survey 等受保护真实库未动。

## 5. 本次验证命令与结果

- `node scripts/lib/isolated-pg.cjs node packages/platform-knowledge/scripts/run-tests.mjs tests/unified-knowledge.test.mjs`：20/20 通过（含缺陷加固、既有检索镜像互通与 Worker 步骤钩子用例）。
- `node scripts/lib/isolated-pg.cjs node packages/platform-control/scripts/run-tests.mjs tests/knowledge-decision-closure.test.ts`：6/6 通过（含配置枚举用例）。
- 合并回归：unified + manifest + hygiene + golden + consume + http + decision-scope-registration：59/59 通过。
- `node --test scripts/lib/dvp-learning-round/driver.test.mjs`：33/33 通过（移除训练基线自动登记模板后）。
- 加固项：登记拒绝不污染使用账、模板失效阻断产物登记、合规免查无检索记录可登记、撤回后重新检索更新同一条使用记录、卫生闸扫描来源元数据/知识标识/文件引用、模板 ZIP 体积与条目越界限制、模板绑定同模板多版本歧义拒绝、发布/终态写事务 advisory lock、依赖边缺失与提交时复核等。
- 既有回归：`manifest.test.mjs`、`hygiene.test.mjs`、`golden.test.mjs`、`consume-plugin-run.test.ts`、`binding-consume-pinned.test.mjs`、`http.test.mjs`、`business-decision-http.test.mjs` 全部通过（注：`cordis-bound-search.test.mjs` 中 2 项在本次修改前即因测试直接访问被宿主隐藏的 `retrievalCalls` 而失败，与本次变更无关）。
- `node scripts/verify-knowledge-coverage.mjs`：8/8 managed 插件通过，0 pending release blockers。
- `node --test packages/platform-knowledge/tests/decision-scope-registration.test.mjs`：6/6 通过（已同步新增 `uk-01` 迁移到 schema 摘要/重放顺序断言）。
- `node scripts/check-development-standard.mjs`：通过。
- 全量 `platform-knowledge` 套件有一次中途运行被提前终止（未产出最终汇总），已观察到的失败集中在本变更无关的既有套件（decision evidence / experience pattern / 混合检索 / cordis-bound-search 直接访问被隐藏的 `retrievalCalls` 等）；本变更相关的新旧用例均已单独运行通过。完整 `verify-all` 未跑完，不能据此宣称全量门禁通过。
