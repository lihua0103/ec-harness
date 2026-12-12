# ADR-0008：知识绑定统一到服务模式，文件通道退役

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../../01-系统架构设计.md)）。

日期：2026-12-08 · 状态：**已接受，未实施**（架构师决定，处置缺陷 A-02；平台负责人 2026-12-08 授权）；依据：[ADR-0004](ADR-0004-KNOWLEDGE-LEARNING-DATA-PLANE.md)、[知识治理手册](../DEV-D35-KNOWLEDGE-GOVERNANCE.md) §2.7、[DVP 知识转移开发手册](../DVP-KNOWLEDGE-TRANSFER-DEVELOPMENT.md)（禁止文件口回落）、[G0 决策登记册](../ARCH-G0-DECISION-REGISTER-20261204.md) §3（失败码）、[架构核心设计](../DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md) §5.5、§6、[详细需求说明书](../DSH-AGENT-PLATFORM-REQUIREMENTS-20261208.md) KNW-12、STG-03、REL-03、NFR-02、IDN-06。

## 1. 背景

知识绑定现行有三种部署模式：

| 模式 | 做法 | 现状 |
|---|---|---|
| `service` | 进程内同步绑定器向权威登记 | 同进程权威服务存在且未配置远程地址时可以装配 |
| `development-double` | 控制面只读打开知识库文件，绑定文件写入作业目录 | 当前实际使用；绑定不向权威登记 `bindId → runId`，Run 固定检索报 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`，生产检索实际走项目域实时检索 |
| `unconfigured` | 不绑定 | — |

`development-double` 下 Run 的知识来源没有「固定」保证，不变量 I1（引用确定性）在这条路径上不成立（缺陷 A-02）。只读文件快照有四处消费方：工作台启动的快照读取、知识 HTTP 的快照路由、知识服务、cordis 类型；它还承载发布指针与个人偏好引用的读取。存储迁到 PostgreSQL 之后（[ADR-0007](ADR-0007-POSTGRESQL-STORAGE.md)），只读文件快照不复存在，这条通道必须先有去处。

## 2. 决策

### D1 绑定只经知识服务，且不在创建 Run 的同步路径上

绑定只能向知识服务取得：有版本、有时效的绑定引用。创建 Run 的同步路径里没有远程调用（需求 NFR-02）：Run 先在本地创建，绑定在派发之前取得；取得后把确定引用落在 Run 上。取得失败走幂等补偿或待处理；到派发前仍未取得绑定的 Run 失败关闭（`RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE`），不回落到文件，也不静默重试。

### D2 文件通道退役

`development-double` 随存储迁移退役，与只读文件快照的退役同一窗口完成。退役之前维持现行规则：它只能由显式的 `knowledgeStorePath` 选择，禁止作为服务模式失败时的回落；生产部署启用知识绑定前，必须先用一次真实创建与派发证明策略不是 `development-double`。

### D3 绑定向权威登记

每个绑定在知识服务登记 `bindId → runId` 的对应关系。Run 固定检索凭绑定引用解析，不再报 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`。

### D4 快照消费方改走服务接口

四处消费方改走知识服务接口。发布指针与个人偏好引用的读取补进绑定接口；全局键的空串语义（`plugin_key=''`）保持，不得改成 NULL。「逐字节一致」的契约改为「同一快照」。

### D5 每个角色步骤独立绑定

队形里的每个角色步骤是一个独立 Run，各带自己的绑定与角色级凭据。复核 Run 的绑定独立于生产者 Run：复核者可见基准件，生产者不可见，母本只在评分端。

### D6 服务间认证收口

控制面到知识服务的调用不再依赖本机或部署级共享凭据；知识服务 HTTP 面不是员工入口，只接受可信上游转发的已验证主体（DEV-D03 D11、N-16；需求 IDN-06）。这是存储迁移的前置。

## 3. 与现状的差异（实施清单）

| 改动 | 落点 | 需求 |
|---|---|---|
| 绑定策略统一为 `service`，装配同步绑定器 | `packages/platform-control/src/bootstrap.ts`、`cordis.ts` | KNW-12 |
| 绑定在派发前取得，带版本与时效；确定引用落在 Run 上 | `packages/platform-control/src/service.ts`（`createWorkRun`、`planRunKnowledge`）、`scheduler.ts` | KNW-12、REL-03、NFR-02 |
| 登记 `bindId → runId`；Run 固定检索可用 | `packages/platform-knowledge`（绑定与固定消费） | KNW-12 |
| 快照消费方改接口，补偏好通道 | `packages/platform-workbench`（启动快照读取）、`packages/platform-knowledge/src/snapshot-readonly.ts`（退役）、cordis 类型 | KNW-12 |
| 服务间认证收口 | `packages/platform-knowledge/src/http.ts`、控制面的服务凭据 | IDN-06 |

## 4. 被否决的方案

- **修补文件通道**（让它也登记 `bindId → runId`）：只读文件快照在 PostgreSQL 下不存在，修了也要退役。
- **保留文件通道作为回落**：失败关闭是现行规则，回落会让「来源不确定」重新出现。
- **迁移与绑定统一分两次做**：只读文件快照一退役，文件通道就没有数据源，两件事必须同一窗口完成。

## 5. 后果

- 开发与测试环境也要常驻一个知识服务进程，才能跑带绑定的 Run。
- 绑定在派发前取得；取得失败是失败关闭，运维面要能看到待处理的 Run。
- 不变：激活的两道门、模型面恒拒绝、候选不进生产检索。

## 6. 验收事实

| 必须成立 |
|---|
| 策略为 `service` 时，一次真实创建与派发后，知识服务里能查到 `bindId → runId` |
| Run 固定检索不再报 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`，检索结果与绑定引用指向的快照一致 |
| 知识服务不可达时 Run 失败关闭，错误码为 `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE`，没有任何文件回落 |
| 创建 Run 的同步路径里没有远程调用 |
| 复核 Run 与生产者 Run 的绑定不同，各按自己的可见面取用 |
| 发布指针与个人偏好引用经服务接口读取；全局键仍以空串表示 |
| 无有效服务凭据的调用被拒，调用方身份可审计 |
| `node scripts/verify-all.cjs` 全绿 |
