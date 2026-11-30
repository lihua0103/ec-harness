# DSH 国际 AI 智能体平台缺陷报告

- 报告日期：2026-11-27
- 调查对象：`D:\project\company\ec-clinical-dsh` 当前工作树，包括未提交变更。
- 扫描时分支：`feat/enterprise-platform-20261125`；HEAD：`5e69596`。HEAD 不代表本次审查源码的完整版本，工作树另有大量未提交变更。
- 方法：只读代码路径分析、既有测试结果核对；本报告整理本轮已有证据，未重新执行全仓扫描。
- 状态：**6 项静态确认缺陷，1 项部署风险待验证；均未在本轮修复。**

## 1. 结论与判定口径

当前实现仍存在项目隔离、配置变更授权、租户隔离、跨进程身份传递和长上下文压缩方面的问题。优先处理前三项权限与数据隔离缺陷。

**“已确认（静态）”**表示已核对相关实现及调用链，能够指出确定的遗漏或契约不一致；不表示已经运行新增复现测试、验证真实服务可利用性，或确认线上发生过事故。

**“待验证”**表示风险依赖尚未核实的部署条件。严重度按满足所述触发条件时的影响评估，不是 CVSS 评分。以下验证步骤均为后续建议，除测试结果章节明确列明的命令外，不能视为已经执行。

| 编号 | 严重度 | 问题 | 状态 |
|---|---|---|---|
| DSH-001 | 高 | 学习个案缺少项目范围授权和过滤 | 已确认（静态） |
| DSH-002 | 高 | 数据安全开关写入绕过权限策略 | 已确认（静态） |
| DSH-003 | 高 | 私人草稿更新、删除遗漏租户校验 | 已确认（静态） |
| DSH-004 | 高 | 网关压缩不能保证工具定义和消息完整性 | 已确认（静态） |
| DSH-005 | 中 | HTTP 学习个案客户端遗漏主体身份 | 已确认（静态） |
| DSH-006 | 中 | 默认 HTTP 装配无法提供验证链路所需身份种类 | 已确认（静态） |
| DSH-007 | 条件性高 | 无 token 的知识服务可能接受自报身份 | 部署条件待验证 |

DSH-007 单列为条件性风险，不与已确认缺陷合并统计。

## 2. 缺陷详情

### DSH-001：学习个案缺少项目隔离

**严重度 / 状态：高 / 已确认（静态）**

**位置与证据**

- [platform-control/src/service.ts:938](../packages/platform-control/src/service.ts:938)：学习个案列表、创建、处置、提案入口调用权限策略时，没有传入项目资源范围。
- [platform-control/src/service.ts:887](../packages/platform-control/src/service.ts:887)：`learningContext` 将输入的 projectId 组装进上下文，没有在此补充项目授权。
- [platform-knowledge/src/store.ts:1319](../packages/platform-knowledge/src/store.ts:1319)：`learningCasesList` 的 SQL 仅过滤组织、区域、插件及可选状态，不过滤 projectId。
- [platform-knowledge/src/service.ts:1118](../packages/platform-knowledge/src/service.ts:1118)：`learningCaseVisible` 校验组织、区域、插件，但不校验所属项目。

**问题 / 触发条件**

同组织、同区域、同插件下存在 A/B 两项目个案。调用者仅获项目 A 授权时，学习接口未将该权限范围传递到底层；即使请求指定 A，查询仍未按项目过滤。处置已知个案 ID 时也没有项目匹配检查。

**影响**

可能越权读取其他项目的学习个案、来源事件及相关标识，或处置其他项目个案。该问题不等于已经确认临床正文泄露。

**验证方式（未执行）**

1. 使用合成数据建立同租户、同插件的 A/B 两项目个案。
2. 注入仅允许 A 的真实策略接口测试替身，查询 A 的个案。
3. 尝试以该主体处置 B 的已知个案 ID。
4. 验收：列表不返回 B，处置 B 被拒绝；省略 projectId 也不能扩大到未授权项目。

**修复建议**

控制面根据资源真实归属执行项目授权；列表在分页前应用可见项目集合；知识服务的详情、处置、提案路径补齐项目边界。不能只修复前端过滤。

### DSH-002：数据安全开关写入绕过权限策略

**严重度 / 状态：高 / 已确认（静态）**

**位置与证据**

- [platform-control/src/http.ts:390](../packages/platform-control/src/http.ts:390)：`PUT /api/data-boundary` 验证布尔参数后直接调用 `writeDataBoundary`，未调用权限策略。
- [platform-control/tests/data-boundary-http.test.ts:16](../packages/platform-control/tests/data-boundary-http.test.ts:16)：已读测试使用固定 operator，覆盖开关和参数行为，未覆盖拒绝授权主体。

**问题 / 触发条件**

认证通过不等于拥有配置管理权限。该路由不经过 service 的动作授权，因而拒绝配置操作的策略无法阻止写入。

**影响**

被认证的服务主体或受限操作者可能修改全局数据安全设置。关闭设置不代表所有执行端立即生效；执行端重新加载后可能采用该设置。

**验证方式（未执行）**

在隔离 HTTP 测试中使用临时配置文件，注入已认证服务主体及拒绝所有动作的策略，发送关闭开关请求。验收：返回授权失败，临时文件内容不变。禁止针对真实开关做验证。

**修复建议**

为配置变更定义明确的授权动作，通过服务层执行授权和审计；补充服务身份、受限 operator 的拒绝用例。保留用户主动控制安全开关的产品能力，不为普通数据读取增加审批。

### DSH-003：私人草稿更新、删除遗漏租户校验

**严重度 / 状态：高 / 已确认（静态）**

**位置与证据**

- [platform-knowledge/src/service.ts:1027](../packages/platform-knowledge/src/service.ts:1027)：更新只比较 owner、状态，删除只向 store 传递 draftId 和 actorId。
- [platform-knowledge/src/store.ts:1249](../packages/platform-knowledge/src/store.ts:1249)：列表使用 org_id、region、owner 联合过滤。
- [platform-knowledge/src/store.ts:1258](../packages/platform-knowledge/src/store.ts:1258)：更新仅检查 draftId/owner。
- [platform-knowledge/src/store.ts:1281](../packages/platform-knowledge/src/store.ts:1281)：删除仅检查 draftId/owner。

**问题 / 触发条件**

同一个 actorId 出现在不同组织或区域，调用者又持有另一租户的草稿 ID。列表虽然不可见该草稿，但写操作没有执行等价租户约束。

**影响**

可能跨租户修改或删除草稿，操作返回值还可能包含另一租户草稿内容。实际可利用性取决于身份编号复用和草稿 ID 获取条件，不能据此声称已发生越权。

**验证方式（未执行）**

创建相同 actorId、不同 orgId/region 的合成身份，用身份 A 创建草稿，再由身份 B 更新和删除。验收：返回不可见/不存在，内容及 revision 不变；分别覆盖跨组织和跨区域情况。

**修复建议**

将可信租户范围传递到 store，并在读取、条件更新和删除中统一使用租户、owner 与 draftId 校验，保持跨租户和不存在的错误掩蔽一致。

### DSH-004：网关压缩仍可能截断工具定义和消息

**严重度 / 状态：高 / 已确认（静态）**

**位置与证据**

- [wuxi-client.js:103](../.runtime/dist/wuxigpt-adapter-local/src/wuxi-client.js:103)：`snapHead` / `snapTail` 在无合适边界时可返回截断片段；`},{` 也不是可靠的 JSON 字符串外边界判定。
- [wuxi-client.js:132](../.runtime/dist/wuxigpt-adapter-local/src/wuxi-client.js:132)：虽注明完整保留 schemas，`headBudget` 实际上限为 40,000 字节。
- [react-loop.js:57](../.runtime/dist/wuxigpt-adapter-local/src/react-loop.js:57)：消息按行序列化，但单条消息仍可超过截断预算。

审查的是启动脚本候选路径中的源码；未核对当前存活进程究竟加载了哪次文件版本。

**问题 / 触发条件**

输入超过压缩阈值（所读默认值为 1.5 MB），同时 schema 区块超过头部预算，或单条消息超过保留预算。输出可能截断 schema 区块或保留残缺消息，不满足注释声称的完整性保证。

**影响**

长任务中可能丢失工具定义、必填参数约束或关键上下文，导致调用退化、重复操作或任务中断。未通过真实模型请求量化其发生率。

**验证方式（未执行）**

用纯合成输入调用压缩纯函数，不访问真实模型：包含超过 40 KB 的 schema、超过 1.5 MB 的总输入，以及超长单条消息。检查 schema 标签及 JSON 是否完整、保留消息是否可独立解析，并覆盖含 `},{` 字面字符串的内容。

**修复建议**

以结构化块分配预算，完整保留必需工具契约；按消息对象而非字节片段截取。无法保留时应输出明确、结构化的省略标记或容量错误，不返回看似完整的残缺 JSON。

### DSH-005：HTTP 学习个案客户端遗漏主体身份

**严重度 / 状态：中 / 已确认（静态）**

**位置与证据**

- [platform-knowledge/src/access.ts:299](../packages/platform-knowledge/src/access.ts:299)：只有传入 principal 时才设置 `x-dsh-subject`。
- [platform-knowledge/src/access.ts:352](../packages/platform-knowledge/src/access.ts:352)：`learningCaseOpen`、`learningCases`、`learningCaseDispose` 只传 body，没有 principal。
- [platform-knowledge/src/http.ts:27](../packages/platform-knowledge/src/http.ts:27)：默认认证器要求主体头。
- [platform-control/src/bootstrap.ts:150](../packages/platform-control/src/bootstrap.ts:150)：配置远端知识服务时使用该 HTTP 客户端。

**问题 / 影响**

采用默认认证器的分进程部署中，这三类操作会因缺失主体而失败；持有通道 token 也不补足主体要求。同进程调用成功不能证明 HTTP 链路可用。

**验证方式（未执行）**

以默认认证器启动隔离服务，通过实际 `HttpKnowledgeAccess` 调用三种方法，检查认证错误；修复后验证来自控制面的可信主体能正常调用，同时伪造主体不能通过上游认证。

**修复建议**

统一 KnowledgeAccess 契约，将可信 principal 显式传递到这些方法；不能用固定用户身份或免认证回退掩盖缺失。增加真实客户端与服务端组合测试，而不只是手工构造完整请求头的服务端测试。

### DSH-006：默认 HTTP 装配无法提供验证链路所需身份种类

**严重度 / 状态：中 / 已确认（静态）**

**位置与证据**

- [platform-knowledge/src/http.ts:31](../packages/platform-knowledge/src/http.ts:31)：默认认证器返回 actorId/orgId/region，不产生 kind。
- [platform-knowledge/src/cordis.ts:194](../packages/platform-knowledge/src/cordis.ts:194)：默认装配未注入独立 `serviceAuthenticator`。
- [platform-knowledge/src/service.ts:1693](../packages/platform-knowledge/src/service.ts:1693)：签发验证请求要求 operator/service，缺省 kind 按 agent 处理。
- [platform-knowledge/src/service.ts:1819](../packages/platform-knowledge/src/service.ts:1819)：提交回执要求 validator。

**问题 / 影响**

当前默认 Cordis HTTP 装配下，验证请求签发及回执提交无法获得所需身份种类而被拒绝。该项是默认装配的功能接线缺口，不是激活权限绕过；自定义可信认证器的其他装配不在该结论范围内。

**验证方式（未执行）**

通过默认装配调用 `/receipt/issue` 和 `/receipt/apply`，检查角色拒绝错误；之后使用独立受信 operator/service 与 validator 凭据验证正确放行，并保留 agent 拒绝用例。

**修复建议**

由可信认证源或独立服务凭据映射 principal.kind，明确普通用户、服务端、验证执行域的凭据边界。不得直接信任客户端自报 kind 头或请求体字段。

## 3. 待验证部署风险

### DSH-007：无 token 的知识服务可能接受自报身份

**严重度 / 状态：满足条件时高 / 部署条件待验证**

**位置与证据**

- [platform-knowledge/src/cordis.ts:61](../packages/platform-knowledge/src/cordis.ts:61)：token 可省略，host 可指定非回环地址，没有两者组合的禁止规则。
- [platform-knowledge/src/http.ts:17](../packages/platform-knowledge/src/http.ts:17)：未配置 token 时不校验 Authorization，主体和租户来自转发头。

**成立条件与影响**

仅当该端口能被不可信客户端直接访问，且外层没有有效认证、头部清洗或网络隔离时，客户端才可能通过自报主体及租户冒用身份。本轮未核查实际凭据、监听、防火墙和代理配置，**不能认定当前实例已经暴露**。

**验证方式（未执行）**

由获授权运维核对有效监听地址、访问控制、认证代理及直接访问路径；仅在隔离实例验证缺省配置行为，避免真实知识内容进入测试输出。

**修复建议**

对非回环监听要求明确的受信认证配置，或拒绝启动；将无凭据开发模式标识为受控本地模式。保护转发身份头，不能把共享 token 误认为终端用户授权。

## 4. 实际测试结果与局限

运行环境：Node.js `v24.9.0`。以下命令在此前扫描阶段执行，本次仅整理结果。

| 范围 | 实际执行 | 实际输出 | 证明范围 |
|---|---|---|---|
| platform-control | 在包目录运行 `node node_modules/tsx/dist/cli.mjs --test tests/*.test.ts`，输出经 `tail -50` 截取 | tests 350 / pass 350 / fail 0 | 该次既有源码测试通过，不覆盖本报告所有新增场景 |
| platform-knowledge | 在包目录运行 `node --test tests/*.test.mjs`，输出经 `tail -25` 截取 | tests 113 / pass 113 / fail 0 | 测试导入既有 `lib`；未重建，不能证明当前未构建源码全部通过 |

注意事项：

- 最初一次知识库命令因工作目录错误只发现 0 个测试，已纠正重跑；0 测试不计作有效通过。
- 命令带管道，退出状态可能只反映末端命令；上述结论依据明确的测试计数，而不是单独依据退出码。
- 未执行本报告列出的新增复现步骤、完整 `verify-all`、浏览器验收、真实业务 E2E 或部署验收。
- 三个辅助审查子代理因供应商配额认证错误终止，没有有效审查结论；上述发现由当前会话直接复核。
- 调查没有读取真实临床文档正文或真实知识库数据库，没有修改源码、生产 profile、运行开关，也没有提交或推送。
- 本轮是重点抽查，不是全仓无遗漏审计；未对所有插件、前端交互及上游运行时做完整覆盖。

## 5. 建议处理顺序与关闭标准

1. 优先修复 DSH-001、DSH-002、DSH-003，补充项目、角色、租户拒绝测试。
2. 对 DSH-004 增加纯合成长输入回归，确认 schema 与消息边界完整。
3. 联合处理 DSH-005、DSH-006 的身份传递契约，补充分进程端到端测试。
4. 核实 DSH-007 的部署条件，结论应为风险已排除、有条件接受或需要修复，不得凭代码默认值推断实际部署状态。

缺陷关闭至少需要：修复前失败、修复后通过的针对性测试证据；相关包验证及项目要求的交付门禁；必要的真实宿主或部署验收。单元测试通过不替代业务验收与生产准入。本报告不构成修复授权，也不表示平台已达到正式发布条件。
