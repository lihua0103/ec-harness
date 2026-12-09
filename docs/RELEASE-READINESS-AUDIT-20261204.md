# DSH AI 国际智能体平台上线前完整审计报告

日期：2026-12-04  
审计目标：评估当前 DSH AI 国际智能体平台及四个业务插件是否具备下周一上线条件。  
审计范围：`platform-control`、`platform-knowledge`、`platform-workbench`、`platform-runtime`、`platform-identity`、`platform-viz`、`platform-workbook`、`dm-dvp`、`dm-listing`、`dm-participants`、`dm-viz`、企业工作台和发布/知识门禁脚本。  
数据边界：只读源码、测试、docs、合成门禁输出和当前工作树元数据；未读取真实临床正文、真实项目数据库、真实知识 SQLite 内容或凭据。

## 0. 审计结论

**当前不能报告为下周一生产上线就绪。建议结论：NO-GO。**

源码门禁通过不等于平台上线通过：

| 检查 | 实际结果 | 结论 |
|---|---:|---|
| `node scripts/check-development-standard.mjs --self-test` | PASSED | 检查器自身正确 |
| `node scripts/check-development-standard.mjs` | PASSED；新增边界违规 0 | 代码边界门通过；仍有 23 条旧基线收缩提示、19 条不稳定 exports 报告 |
| `node scripts/verify-knowledge-coverage.mjs --json` | managed 7/7、failures 0、blockers 0 | 静态知识 manifest 覆盖通过，不证明学习闭环或领域质量 |
| `node scripts/verify-applications.mjs` | 4/4 registered | 应用登记/制品回读通过，不证明宿主部署 |
| `git diff --check` | 仅 CRLF 警告，无空白错误 | 差异格式基本可读 |
| 当前工作树 | 约 60 个已修改文件 + 多个未跟踪文件 | 基线未冻结，不能作为唯一发布候选 |
| 运行生命周期合同 | 明确记录跨进程 Worker/会话绑定/部署恢复仍需实测或未闭环 | 上线阻断 |
| 知识验证合同 | 明确记录独立 ValidationExecutor、身份、租约仍未实现 | 上线阻断 |

**核心判断：** 当前系统是“工程门禁较完整、运行和知识治理机制部分存在、但真实自主运行与知识进化闭环仍未完成”的开发候选，不是经过部署验收的国际 AI 智能体生产平台。

---

## 1. P0 上线阻断项

### P0-1 Worker 运行隔离不足

证据：

- `packages/platform-control/src/child-worker.ts` 的 `spawn` 默认分支从 `process.env` 复制全部环境变量；只有配置 `envAllowlist` 时才收窄。
- `dshHome`/`runHome` 的隔离和 Windows ACL 需要部署配置与实测证明；目录隔离本身不等于安全隔离。
- Worker 访问的控制面/知识服务如果仅依赖回环或可伪造身份头，Run 内模型/代码可能访问超出授权的服务面。

失败场景：

```text
Run 内模型代码读取继承的模型密钥/服务令牌
或访问本机控制/知识 HTTP 面
→ 越权读写知识、发布或跨租户信息
```

上线要求：

- 默认拒绝全量环境继承；只允许明确 allowlist；
- 每 Run 独占 home、作业目录、凭据租约和可写输出目录；
- 控制面、Worker、知识服务使用不同主体和短期凭据；
- 回环监听不作为认证；
- Windows/Linux 目标环境分别完成 ACL、进程树、端口和凭据实测；
- 负例证明 Run A 无法读取 Run B、控制面凭据和其他租户知识。

### P0-2 员工 Web 仍可能形成未治理执行旁路

证据：

- 当前 `employee-web.patch.yml` 只覆盖部分侧栏入口。
- 历史架构评审已指出 preset 仍可能提供插件管理、schedule、goal、HMR 等能力。
- 工作台自身说明“原生会话 + 平台工作台”，但员工 Web 是否完全关闭管理/计划/目标旁路仍需真实宿主验证。

失败场景：

```text
员工 Web 原生会话直接调用未绑定 Run 的业务工具/调度/目标能力
→ 绕过固定知识快照、Run 审计、预算和发布策略
```

上线要求：

- 员工、运维、开发 profile 分离；
- 员工 profile 的管理、插件安装、schedule、goal、HMR 和配置写路径有明确禁用/代理策略；
- 浏览器宿主完成真实加载、调用、重启、HMR、权限负例验收；
- 若原生会话仍允许业务工具执行，必须补齐等同 Run 的授权、快照、审计、完成屏障和隔离合同。

### P0-3 知识固定绑定仍未证明为真实中心服务闭环

证据：

- `packages/platform-control/src/bootstrap.ts` 同时存在本地路径读取、远程访问和绑定适配分支。
- `packages/platform-knowledge` 的运行合同要求 Worker 按 Run 服务端解析固定集合，不回落活库。
- 旧架构评审指出：控制面直读本地库、Worker 可回落活库/绑定文件，跨 home/跨机固定绑定尚未完整闭环。
- `plugins/dm-dvp/src/index.ts` 的 Run 方法检索只接受 ACTIVE，但如果绑定缺失，必须确保是结构化失败而不是活库回落。

失败场景：

```text
Run 应使用发布时固定的知识集合
→ 绑定失败/本地库未命中
→ Worker 回落活库或读到候选/新修订
→ 同一 Run 不可重放，知识边界失真
```

上线要求：

- Run 创建时服务端写入 binding/snapshot digest；
- Worker 只能通过 `runId` 解析固定集合；
- 绑定缺失、过期、撤回、跨 scope 均显式失败；
- 禁止客户端快照、活库和候选静默 fallback；
- 控制面与 Worker 分机/分 home 完成一次真实 Run：绑定→检索→终态→重启重放；
- 负例证明 CANDIDATE 不进入业务 Run。

### P0-4 独立 ValidationExecutor 不存在

证据：

- `docs/PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md` 明确跨进程执行器身份/租约尚未实现。
- `packages/platform-knowledge/src/validation.ts` 已有 V-01/V-02 数据和 CAS 逻辑，但仓库内未发现真正的独立执行器生产调用链。
- `scripts/knowledge-accept.mjs` 明确标注为操作者侧过渡工具，使用无 principal 的进程内 `validate()`，并说明生产独立执行器待实现。

失败场景：

```text
候选产生 → 没有可信执行器签发回执
→ 只能人工在本机生成 spec 并激活
→ “独立验证”与“职责分离”不成立
```

上线要求二选一，必须在架构和文档中明确：

1. 实现并部署独立 ValidationExecutor：V-01 request → 固定 validator → V-02 receipt → 中心 CAS；或
2. 暂不宣称自动知识激活，把操作者验收正式定义为受控发布流程，加入可信主体、第二人职责分离、审计、证据存储和租户/区域上下文。

在二者完成前，不得宣称“知识自动进化”或“候选自动验证”。

### P0-5 运行事件没有形成完整项目经验蒸馏链

证据：

- `captureKnowledge()` 主要针对 FAILED/UNKNOWN；QC 另有投影。
- `RunScheduler` 当前负责运行租约、运行 outbox、usage outbox 和 knowledge capture outbox 泵，但没有项目经验账本、知识智能体复盘任务、候选产出率、老化和责任人闭环。
- `captureFromProjection()` 可打开 PENDING 个案，但没有生产级 Learner 任务调度证明。
- `learningCase`、projection、candidate 的一致回写和老化指标仍需端到端验证。

失败场景：

```text
训练项目完成/失败
→ 仅生成 PENDING_ANALYSIS 或 outbox 完成
→ 无负责人的复盘任务
→ 无项目方法账本
→ 无跨项目去项目化候选
→ 新项目无法可靠复用经验
```

上线要求：

- 每个训练 Run 自动生成项目经验账本；
- 账本至少记录方法应用、设计模式、字段/访视映射、参数修正、失败修正、项目特例和未解决项；
- Learner 有任务、租约、超时、重试、NO_REUSE 和 CANDIDATE 结局；
- 项目经验与跨项目候选分层；
- 候选来源、diff digest、round/run、方法指纹可追溯；
- 复盘积压、候选老化、候选产出率可观测；
- 至少完成一个合成项目 A→方法账本→候选→验证/拒绝→项目 B 同场景检索的闭环。

### P0-6 当前工作树未冻结

证据：

- 当前分支存在大量跨平台包、插件、脚本和测试修改；
- 同时存在多个未跟踪架构、运行绑定、训练和评估文件；
- 审计命令验证的是当前工作树混合状态，而非一个已提交、可回滚、可分发的发布候选。

上线要求：

- 冻结源码、lock、上游 DSH commit、Node/R/OS、profile、deployment 配置；
- 生成制品和 digest；
- 单一发布候选版本；
- 单 commit/PR 可回滚；
- 干净消费环境安装验证；
- 记录所有未验证项，不允许把当前 dirty tree 直接作为生产基线。

---

## 2. 当前已通过但不能过度解释的项目

### 2.1 规范和包边界

`check-development-standard` 自测和正式扫描通过：

- 新增跨插件/越权 exports 边界违规为 0；
- 既有基线出现收缩提示；
- 仍有不稳定 exports 报告，属于待整改质量项，不等于运行安全已完成。

### 2.2 知识覆盖

`verify-knowledge-coverage.mjs --json`：

```text
managed = 7/7
failures = 0
blockers = 0
```

这只证明：

- 知识 manifest 可解析；
- 装配清单与目录一致；
- manifest/golden/validator 静态引用没有断链。

它不证明：

- 项目经验自动沉淀；
- 独立验证执行器存在；
- ACTIVE 真实发布并被 Run 消费；
- 真实临床场景质量；
- 同场景跨项目复用效果。

### 2.3 应用登记

`verify-applications.mjs` 的 4/4 通过只证明应用登记、制品目录和临时控制库回读一致。它不证明：

- 真实宿主安装；
- profile 隔离；
- Worker 运行；
- 浏览器 UI；
- 模型流；
- 真实数据授权；
- 生产恢复和回滚。

---

## 3. P1/P2 重要缺陷

这些问题不一定单独阻断合成开发，但会阻断“国际平台”长期稳定运行：

1. Runtime digest 是否覆盖实际有效 patch、profile、引擎字节和依赖闭包；
2. 发布摘要是否被无关插件升级耦合；
3. Principal 是否具备签名、时钟容差、角色和受众约束；
4. 审计是否实时不可抵赖，而不只是导出时计算哈希链；
5. outbox 死信重放、数据边界开关修改是否有授权和审计；
6. 文档/知识检索证据是否落库并与 Run 绑定；
7. `cite` 是否仍然依赖模型自报；
8. 100+ 插件是否具备按需装配，而非静态全量 profile；
9. CI 全量 lane 是否为必需合并门禁，而不只是手动触发；
10. 独立验证器与插件版本是否有兼容范围和 artifact digest；
11. Worker 模型密钥、签名密钥、轮换和撤销责任未完整定义；
12. 撤权、撤回、在途 Run 影响标记和已读上下文处理未完成；
13. 员工/运维 profile、home、代理信任链和会话身份映射未完整实测；
14. 包级 lock、private 包、源码 exports 和干净安装策略未统一。

---

## 4. 周一上线建议

### 4.1 推荐决策

如果目标是“平台正式上线，允许员工处理真实项目”，当前应执行：

```text
NO-GO：暂不开放真实临床项目生产运行
```

### 4.2 若必须周一开放，唯一安全降级方案

只能定义为：

```text
受限试点 / 合成数据 / 内部开发验收环境
```

必须同时：

- 禁止真实临床数据；
- 禁止把候选自动发布为 ACTIVE；
- 禁止员工使用未闭合的 Web 旁路；
- 禁止跨机/跨 home 未验证的 Worker 模式；
- 所有 Run 绑定缺失即失败关闭；
- 所有 UNKNOWN 禁止自动重试；
- 所有知识激活由受控操作者流程完成并留审计；
- 每个试点项目保留项目经验账本和完整产物回执；
- UI 明确显示“试点/候选/未完成生产验收”。

### 4.3 不能在一个周末安全完成的事项

以下内容不应通过快速打补丁假装完成：

- 完整独立 ValidationExecutor；
- Windows/Linux 真实隔离与密钥体系；
- 员工 Web 第二执行域治理；
- 跨机知识绑定和中心服务切换；
- 全部插件真实领域质量签收；
- 国际化、多区域、撤权、灾备和生产恢复；
- 100+ 插件按需装配和长期性能门。

---

## 5. 修复总路线

### R0：发布基线冻结

- 建立干净分支/候选 commit；
- 冻结 DSH rc.5 commit、Node 24.9+、依赖 lock、profile、deployment；
- 运行完整 `verify-all` 并保存实际输出；
- 删除/隔离不属于候选的临时文件；
- 生成制品和校验摘要。

### R1：安全与身份

- 审批主体来自可信 Principal，禁止请求体 `approvedBy`；
- 控制面、Worker、知识服务分离凭据；
- 环境 allowlist 默认开启；
- Run home、workspace、凭据按 Run 隔离；
- employee-web / operations-web / worker profile 分离；
- 禁止客户端伪造身份头；
- 审计主体、角色、受众、授权决定和拒绝原因完整留痕。

### R2：真实 Run 执行与恢复

- Runtime digest 覆盖有效 profile/patch/bundle/引擎和依赖闭包；
- 实现按 Run 固定绑定和无 fallback；
- 实测取消、超时、崩溃、租约过期、重启恢复、UNKNOWN、进程树清理；
- 确认产物封存后不可被 Worker 改写；
- Worker 与模型/工具流做真实宿主验收。

### R3：项目经验蒸馏

- 每个 Run 自动产生项目方法账本；
- Learner 任务自动领取 PENDING 个案；
- 记录 PROJECT_ONLY / CANDIDATE_FOR_TRANSFER / NO_REUSE；
- 去项目化候选保留来源 digest、round、run、diff、方法指纹；
- 同等场景新项目自动检索 ACTIVE 方法并按当前证据重绑定。

### R4：知识固定消费

- 中心 KnowledgeService 是唯一写者；
- Run 创建时固定发布和知识快照；
- Worker 只能按 runId 读 pinned；
- CANDIDATE 不进入业务 Run；
- 撤回、撤权、篡改和快照外条目显式 excluded；
- 引用与规则级采用账落库，不信模型自报。

### R5：验证和发布

- 实现独立 ValidationExecutor 或正式化双人操作者验收；
- 固定 validator artifact、case set、epoch、一次性 receipt；
- 候选 claims/checks 全覆盖；
- 独立验证与业务放行分离；
- 发布指针、受众、撤回、回滚和缩减保护补齐。

### R6：插件真实验收

四个插件分别完成：

- 工具合同、取消、错误、输出 schema；
- 真实 DSH 宿主装配；
- 业务方法黄金集和负例；
- 项目账本与知识贡献；
- 产物读回、保真、回执和失败场景；
- 干净安装和卸载/重挂载。

---

## 6. 结论纪律

在 R1–R5 的实际证据补齐前，任何报告不得使用：

- “国际平台已生产就绪”；
- “AI 已自主学习”；
- “知识已自动进化”；
- “ACTIVE 代表业务正确”；
- “verify-all 全绿因此可上线”；
- “模型已完成因此 Run 成功”。

当前最诚实的产品状态是：

> **DSH AI 智能体平台具备较完整的插件、控制面、知识服务和工程门禁原型，部分合成验证通过；但真实生产上线仍被运行隔离、身份安全、知识固定绑定、独立验证执行器、项目经验蒸馏和宿主部署验收阻断。**

未完成审计、未完成宿主验证和未完成独立验证之前，不应直接接入真实临床项目，也不应把剩余工作作为“周末一次性补丁”处理。
