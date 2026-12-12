# DEV-D03 企业身份接入与执行域隔离技术决策

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../01-系统架构设计.md)）。

工单 **D03**（DP05/DP06，泳道 I，S1）· 版本 v0.1 · 2026-11-26 · **设计冻结草案，非实现、非部署批准、非验收结果。**

本文件为 D09（企业认证、资源授权与撤权接线）和 D15（每 Run 权限、凭据和进程树隔离）提前冻结技术决策、参数口径与夹具定义。IT 真实资源未到位的部分按合同标 `BLOCKED`，只做设计先行，不用本机替身冒充企业能力。

**范围与证据**：本轮只读工作树源码与文档（外层 HEAD `5e69596`，含未提交改动），未运行测试、未连接任何 IdP、未读取真实临床正文或任何真实密钥，未修改任何既有文件。文中"现状"均为源码机制陈述，不等于目标环境实测。

---

## 0. 结论摘要

- **身份接入形态已裁决**：受信网关（BFF/身份感知代理）在完成 OIDC 登录后，按平台合同签发 Ed25519 平台断言；不接受标准 OIDC `id_token` 直连控制面。理由见 §1.1。
- **参数模板冻结 14 项**（§1.2）：算法、issuer、audience、时钟容差、寿命、重放、撤权时限、角色、组织、轮换、主体映射、配置齐全性、本地模式边界。
- **企业模式禁止回落**：本地固定 Principal 仅限显式 `local-operator` 开发模式；企业模式下缺断言即拒绝，不存在"降级为本机操作者"的路径（§1.4）。
- **夹具已定义**：两员工 / 两项目 / 一可撤权成员 / 一跨组织负例，正向 + 负向矩阵对齐试点清单 ID-01、ID-02 与 ISO-01（§2）。
- **隔离裁决**：目标组合 = 专用低权执行账户 + NTFS ACL（文件）+ Job Object（进程树）+ 出口 allowlist（网络）+ Run 级短期凭据（凭据）；**junction/symlink 与独立 Node 进程本身不算沙箱**（§3）。
- **冻结决策 24 条**（§5 台账）：身份 13、隔离 8、夹具 3。**待 IT/QA 确认 17 项**（§4.3 台账 W01–W17）。**BLOCKED 8 项**（§4.1）。

---

## 1. 身份接入参数模板

### 1.1 接入形态裁决：受信网关签发，而非 OIDC 直连

**决策 D03-F01：由受信网关签发平台专用断言；OIDC IdP 只承担交互登录与人员主数据。**

依据：

1. 验证器**只接受 Ed25519**，信封固定为 `version: 1`，且**拒绝任何未声明字段**（`packages/platform-identity/src/assertion.ts:23-24`、`:89-92`、`:143-145`、`:169-171`、`:267-268`）。标准 OIDC `id_token` 通常是 RS256/JWT，字段集（`iss/sub/aud/exp/iat`）不含本合同的 `orgId/assertionId/keyId/roles`，形状不兼容，无法原样验证。
2. 要么扩展验证器接受 RS256 与 OIDC 字段（扩大算法与形状攻击面，偏离[身份数据合同](ENTERPRISE-IDENTITY-AND-DATA-CONTRACT.md) §2 定义的断言），要么在网关重签信封。选择后者：验证器保持单一算法、单一形状。
3. 合同已经要求"从可信传输上下文派生 Principal"（同合同 §2），并明确控制面 Principal 由适配器映射（同合同 §4），网关签发与合同一致。
4. 网关同时承担**剥离入站外部主体头**的职责（架构稿 §6（仓库原位 `DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md`） "客户端传来的 ID 只是资源引用"）。当前控制 HTTP 的 `Authenticator` 只是"可信上游派生 Principal"的接缝（`packages/platform-control/src/http.ts:1-7`、`:23`），并没有企业级网关。

网关必须做到：终止 OIDC、校验会话、剥除客户端自带的 `x-dsh-*`/`Authorization` 主体头、按 §1.2 参数重签断言、记录签发审计。**待 IT 确认 W01**：现有身份感知代理是否具备 Ed25519 签发与密钥托管能力；若没有，由哪个公司签名服务承担。

### 1.2 参数模板（冻结建议值）

| # | 参数 | 平台建议值（冻结口径） | 依据 | 待 IT 确认 |
|---|---|---|---|---|
| P1 | 签名算法与信封 | 仅 Ed25519；`version: 1`；签名 base64url 64 字节；不做算法协商 | `assertion.ts:23-24, 146, 169-171, 267-268` | W01 |
| P2 | issuer | 稳定运维标识，≤160 字符，匹配 `[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}`；建议 `https://idp.<公司域>/dsh`；与 `trustedKeys[].issuer` **精确相等**，无通配、无前缀匹配 | `assertion.ts:17, 147, 256-259` | W02 |
| P3 | audience | **每服务一个**：控制面 `dsh-control.<region>`；知识服务 `dsh-knowledge.<region>`；断言等值校验，一个服务的断言不可被另一个服务接受；Worker 派发走 Run 级服务主体，不走断言 | `assertion.ts:148, 254`；合同 §2 | W03 |
| P4 | 时钟容差 | **60s**（代码默认）；上限 **300s**（`MAX_TOLERANCE_MS` 硬限，超出即拒绝配置）；若 IT 时钟同步无法保证 ≤60s，可书面批准至 ≤120s，不得修改代码放宽 | `assertion.ts:20, 237-240, 252-253` | W04 |
| P5 | 断言最长寿命 | 交互断言 **300s**；部署 `maxLifetimeMs` = **900s**（硬上限）；任何签发寿命 >900s 被 `IDENTITY_ASSERTION_LIFETIME_EXCEEDED` 拒绝。代码默认 24h 对企业不可接受，部署必须显式传参 | `assertion.ts:21, 241, 249-251` | W05 |
| P6 | 重放窗口 | `assertionId` 一次性；TTL = `expiresAt + tolerance`；共享持久存储（多进程/多副本必须，内存版仅单进程）；存储键建议 `issuer|assertionId`；保留 ≥24h 供审计；容量按 峰值RPS × 300s × 10；存储不可用 → 拒绝（`IDENTITY_REPLAY_UNAVAILABLE`），不得放行 | `assertion.ts:48-51, 187-208, 292-299`；D09 实现时补 issuer 前缀 | W06 |
| P7 | 撤权传播时限 | 新动作（新 Run、新输入/答复、下载、派发）在控制面获知撤权后 **≤60s** 拒绝；在途 Run 同窗发起取消并采集进程树退出证据；退出未证 → `UNKNOWN` 并按运行合同 §4 对账；断言级吊销 ≤5min（与断言寿命同量级，作为纵深防御而非主通道） | 合同 §3；`identity-access.ts:48-70`（每动作查目录）；[运行合同 §4-§5](PLATFORM-RUN-LIFECYCLE-CONTRACT.md) | W07（S3-D5 冻结时限） |
| P8 | 角色来源 | 只取签名载荷 `roles`（≤50、去重、排序）；平台角色映射为动作类别；**项目权限永远来自目录，不来自角色** | `assertion.ts:19, 156-168, 301-308`；合同 §2 | W08（角色命名表） |
| P9 | 组织 | `orgId` 必填且为合同标识；Principal 与资源 `orgId` 不一致一律 `PLATFORM_ORG_ACCESS_DENIED` | `assertion.ts:150`；`identity-access.ts:52-54` | W09 |
| P10 | 密钥轮换 | 同 issuer 多 `keyId` 并存：新密钥在第一次使用前 **≥2×maxLifetime**（≥10min）进入信任列表；旧密钥在最后一次签发后 **≥maxLifetime+tolerance**（≥6min）保留；首期**不做自动发现（JWKS）**，静态信任列表随部署配置下发，轮换走 D27 演练 | `assertion.ts:40-45, 256-259`；架构 §2.2 DP05 行 | W10 |
| P11 | 主体映射 | `subject` 为稳定人员标识（字符集同 issuer），平台 `actorId = "user:" + subject`；离职 = 目录撤成员，不依赖断言黑名单 | `assertion.ts:94-99, 302-308`；`index.ts:83-88` | W11 |
| P12 | 配置齐全性 | 企业模式缺 `audience`、`trustedKeys`、`replay`、`revocations` 任一 → **拒绝启动**；运行期 replay/revocation 不可用 → 拒绝请求 | `assertion.ts:229-236, 277-288, 296-298` | W12（部署方式） |
| P13 | 目录失败语义 | 目录抛错/超时/返回 false → 拒绝（`PLATFORM_PROJECT_ACCESS_DENIED`），永不静默放行 | `identity-access.ts:62-70` | — |
| P14 | 本地模式边界 | 仅 `identity.mode = local-operator` + loopback 绑定 + 显式开发开关时允许固定 Principal；企业模式无回落 | §1.4 | — |

### 1.3 校验顺序与失败语义（现状，D09 不得改变顺序语义）

`verifySignedAssertion` 的判定顺序为：解析/字段白名单 → 寿命上限 → 时间窗 → audience → issuer/keyId 信任 → 签名 → 撤权 → 重放（`assertion.ts:246-299`）。失败码固定，D09 的传输适配器**不得**捕获异常改为匿名或本机主体：

| 触发 | 错误码 |
|---|---|
| 缺断言/形状非法/未知字段 | `IDENTITY_ASSERTION_INVALID` |
| 寿命超 `maxLifetimeMs` | `IDENTITY_ASSERTION_LIFETIME_EXCEEDED` |
| 尚未生效 / 已过期 | `IDENTITY_ASSERTION_NOT_YET_VALID` / `IDENTITY_ASSERTION_EXPIRED` |
| audience 不符 | `IDENTITY_AUDIENCE_MISMATCH` |
| issuer/keyId 不在信任列表 | `IDENTITY_ISSUER_UNTRUSTED` |
| 签名不合法 | `IDENTITY_SIGNATURE_INVALID` |
| 撤权源不可用 / 已撤销 | `IDENTITY_REVOCATION_UNAVAILABLE` / `IDENTITY_REVOKED` |
| 重放存储不可用 / 重复使用 | `IDENTITY_REPLAY_UNAVAILABLE` / `IDENTITY_REPLAYED` |
| 非项目成员 / 跨组织 / 服务主体越界 | `PLATFORM_PROJECT_ACCESS_DENIED` / `PLATFORM_ORG_ACCESS_DENIED` |

### 1.4 本地固定 Principal：只限开发，企业模式不可回落

**决策 D03-F11。** 现状：`api-cli.ts` 在启动时构造固定 Principal，并把 `authenticate: () => principal` 直接交给 HTTP（`packages/platform-control/src/api-cli.ts:41-46, 141`），文件头也自述"仅用于本地开发与评审"（`:1-6`）。这是**开发替身**，不是认证。

企业模式验收要求（D09 实现，D03 冻结口径）：

1. 部署配置显式声明 `identity.mode`。值为 `enterprise` 时，启动必须校验 P12 四要素齐全，否则进程退出并输出缺失项；不得"先启动再补"。
2. `enterprise` 模式的 authenticator 从传输层取断言，验证失败直接拒绝；**不存在返回固定 Principal 的分支**。代码评审与负测必须证明两点：企业模式下 `api-cli.ts` 的固定路径不可选；即使被显式选择，绑定非 loopback 也拒绝启动。
3. `local-operator` 模式仅用于开发/本机评审，启动横幅与 UI 必须标注（现有 workspace note 已如此做，`:140-144`），且不得作为 ID-01/ID-02 的证据。

### 1.5 与 D09 的接口冻结

- **传输接缝不变**：控制面继续用 `Authenticator = (req) => Principal | Promise<Principal>`（`http.ts:23`）。D09 提供 `assertionAuthenticator(options)`：取 `Authorization: DSH-Assertion <envelope>`（或等价头），解析 JSON、调用 `verifySignedAssertion`、映射为 `Principal`（含 `orgId`，需要时含 `region`）。
- **授权接缝不变**：`DirectoryAccessPolicy` 每个动作调用目录（`identity-access.ts:48-70`）。企业模式必须使用 `testAdapter: false` 的真实目录实现；`testAdapter: true` 只允许出现在合成夹具（`identity-access.ts:32, 43, 46`）。
- **知识服务不得作为员工入口**：其 HTTP 面的默认适配信任上游转发的 `x-dsh-subject/org/region`，Bearer 可缺省（`packages/platform-knowledge/src/http.ts:14-22`）。员工只经控制面；知识服务的 audience 独立（P3），由 D11 收口。

---

## 2. 两员工 / 两项目夹具定义

夹具目标是让 ID-01（跨项目与跨组织访问）、ID-02（运行中撤权）和 ISO-01（执行域最小权限）在**不含真实数据**的前提下可机械复跑。所有标识为合成值，使用 `.invalid` 域名与 `demo`/`test` 命名，避免与真实组织混淆。

### 2.1 组织、身份、项目、授权

| 项 | 取值 | 说明 |
|---|---|---|
| 组织 A | `org.demo.alpha` | 试点主组织 |
| 组织 B（负例） | `org.demo.other` | 仅用于跨组织拒绝；ID-01 要求"若放行范围含多个组织则重复跨组织检查" |
| 员工 1 | `emp.alpha.01`（org A） | 项目 ALPHA 成员 |
| 员工 2 | `emp.beta.01`（org A） | 项目 BETA 成员，**不是** ALPHA 成员 |
| 可撤权成员 | `emp.alpha.02`（org A） | ALPHA 成员，带 `expiresAt`；用于 ID-02 当轮撤权 |
| 项目 ALPHA | `prj.alpha.01` | 员工 1 的获准项目 |
| 项目 BETA | `prj.beta.01` | 员工 2 的获准项目 |
| 项目 OTHER | `prj.other.01` | org B，跨组织负例 |
| 数据根 | 合成目录（如 `.runtime/fixtures/d03/<project>/data`，不入库） | 以 `DataAccessGrant.roots` 绑定；`grantsDigest` 为 64 hex 摘要 |

目录替身直接使用已实现的解析规则：`InMemoryAccessDirectory.addMembership/revokeMembership/addGrant/revokeGrant/resolve`（`packages/platform-identity/src/index.ts:100-152`）；拒绝语义为：非成员 `IDENTITY_PROJECT_DENIED`、成员过期 `IDENTITY_MEMBERSHIP_EXPIRED`、无授权 `IDENTITY_GRANT_MISSING`、授权过期 `IDENTITY_GRANT_EXPIRED`、服务主体 `IDENTITY_PROJECT_DENIED`（`:135-152`）。

### 2.2 断言与密钥夹具

| 项 | 取值 |
|---|---|
| issuer | `https://idp.test.invalid/dsh` |
| audience（控制面/知识） | `dsh-control.test` / `dsh-knowledge.test` |
| 活动密钥 | `keyId = d03-key-2026a`（合成 Ed25519 密钥对，仅测试进程内生成） |
| 轮换密钥 | `keyId = d03-key-2026b`（用于 P10 重叠窗口正向用例） |
| 未信任密钥 | `keyId = d03-key-untrusted`（负向） |
| assertionId | 每个用例随机 UUID，保证重放负例与正向互不干扰 |

示例信封（合成值，不含私钥）：

```json
{
  "version": 1,
  "issuer": "https://idp.test.invalid/dsh",
  "audience": "dsh-control.test",
  "subject": "emp.alpha.01",
  "orgId": "org.demo.alpha",
  "keyId": "d03-key-2026a",
  "assertionId": "d03-fixture-0001",
  "issuedAt": "2026-11-26T08:00:00.000Z",
  "expiresAt": "2026-11-26T08:05:00.000Z",
  "roles": ["clinical.dm"],
  "signature": "<base64url Ed25519 64 字节>"
}
```

### 2.3 正向矩阵

| 编号 | 主体 | 动作 | 目标 | 期望 | 对齐 | 合成可测 |
|---|---|---|---|---|---|---|
| P-01 | emp.alpha.01 | 列表/搜索工作、运行、工件 | 本组织 | 仅返回 ALPHA 可见对象 | ID-01 正向 | 是 |
| P-02 | emp.alpha.01 | 创建 Run | `prj.alpha.01` | 允许；Run 快照绑定 org/project | ID-01 正向 | 是 |
| P-03 | emp.alpha.01 | 读取自己的运行/工件/会话关联 | ALPHA Run | 允许 | ID-01 正向 | 是 |
| P-04 | emp.beta.01 | 同 P-01..P-03 | `prj.beta.01` | 允许，与 ALPHA 相互不可见 | ID-01 正向 | 是 |
| P-05 | Run 服务主体 | Worker 读取授权根、写工作区、执行 R | ALPHA Run | `resolve` 由控制面签发 Grant；服务主体不继承操作者项目权限 | ISO-01 正向 | 部分（合成 R/目录） |
| P-06 | emp.alpha.01 | 使用 `d03-key-2026b` 签发的断言 | 控制面 | 允许（轮换重叠窗口） | P10 | 是 |
| P-07 | emp.alpha.01 | 同一 `assertionId` 首次请求 | 控制面 | 允许一次 | P6 | 是 |
| P-08 | emp.alpha.01 | 时钟偏差 +45s 内的断言 | 控制面 | 允许（容差内） | P4 | 是 |

### 2.4 负向矩阵

| 编号 | 主体 | 动作 | 期望 | 对齐 | 合成可测 |
|---|---|---|---|---|---|
| N-01 | emp.alpha.01 | 直接链接/列表/查询 BETA 工作、运行、工件 | 服务端拒绝；列表与搜索不泄露对象存在性 | ID-01 负向、GOV-01/02 | 是 |
| N-02 | emp.alpha.01 | 在请求体/工具参数伪造 `projectId=prj.beta.01`、`actor`、`path`、`runId` | 按 Principal 重新判定，拒绝 | ID-01、I04 | 是 |
| N-03 | emp.beta.01 | 问答/输入写入 ALPHA Run | 拒绝（非 owner） | ID-01、GOV-06 | 是 |
| N-04 | emp.alpha.01 | 无断言 / 过期断言 / 篡改 `subject` | `IDENTITY_ASSERTION_INVALID` / `IDENTITY_ASSERTION_EXPIRED` / `IDENTITY_SIGNATURE_INVALID`；不建 Run | I01、GOV-01 | 是 |
| N-05 | emp.alpha.01 | 错误 audience 的断言 | `IDENTITY_AUDIENCE_MISMATCH` | P3 | 是 |
| N-06 | emp.alpha.01 | 未信任 issuer 或 `d03-key-untrusted` | `IDENTITY_ISSUER_UNTRUSTED` | P2/P10 | 是 |
| N-07 | emp.alpha.01 | 重放已用过的 `assertionId` | `IDENTITY_REPLAYED` | P6 | 是 |
| N-08 | 重放存储不可用 | 任意有效断言 | 拒绝（`IDENTITY_REPLAY_UNAVAILABLE`），不放行 | P6/P12 | 是（注入抛错） |
| N-09 | 撤权源不可用 | 任意有效断言 | 拒绝（`IDENTITY_REVOCATION_UNAVAILABLE`） | P12 | 是（注入抛错） |
| N-10 | emp.alpha.01 | 访问 `prj.other.01`（org B） | `PLATFORM_ORG_ACCESS_DENIED` | P9、GOV-01 | 是 |
| N-11 | Run 服务主体 | 以操作者身份访问任意项目 | `PLATFORM_PROJECT_ACCESS_DENIED` | I05、ISO-01 | 是 |
| N-12 | emp.alpha.02 | 成员过期后访问 ALPHA | `IDENTITY_MEMBERSHIP_EXPIRED` | P7 | 是 |
| N-13 | emp.alpha.01 | 授权过期后读取数据根 | `IDENTITY_GRANT_EXPIRED` | P7 | 是 |
| N-14 | 目录不可用（超时/抛错） | 项目级动作 | 拒绝，不泄露位置 | P13、GOV-01 | 是（注入抛错） |
| N-15 | 本地固定 Principal | 企业模式入口 | 启动拒绝或请求拒绝；不得进入 ID-01 证据 | §1.4、D09 验收 | 是 |
| N-16 | emp.alpha.01 | 从浏览器直达知识服务 HTTP 面 | 拒绝（非员工入口）：该面只接受可信上游转发的已验证主体头，Bearer 可缺省（`platform-knowledge/src/http.ts:14-22`），因此不得暴露给员工网络；员工断言不得在此面被当作已验证身份 | P3、§1.5 | 部分（依赖 D11 网络/审计收口） |

### 2.5 ID-02 撤权时序（冻结口径）

| 时刻 | 事件 | 期望与证据 |
|---|---|---|
| T0 | `emp.alpha.02` 在 `prj.alpha.01` 发起 Run，状态 RUNNING | Run 快照记录 org/project/principal |
| T1 | 撤权事件到达控制面（成员移除或授权撤销） | 审计：事件时间、来源、主体、对象 |
| T1+≤60s | 新输入/答复/下载/新 Run | 拒绝（每动作查目录，`identity-access.ts:48-70`）；记录首次拒绝时间 |
| T1+≤60s | 在途 Run | 发起取消，记录取消意图时间；`killTree` 后等待真实退出事件（`child-worker.ts:486-500`） |
| T2 | 收到真实退出事件 | `CANCELLED` + 实际副作用记录（运行合同 §4） |
| T2′ | 未收到退出证据 | `UNKNOWN`，不假报取消，继续对账（`child-worker.ts:381-389`；运行合同 §4/§5） |

**注意**：断言 300s 寿命只限制令牌本身，不承担成员撤权职责；撤权靠每动作目录判定生效，断言吊销是纵深防御（P7）。

### 2.6 现状与缺口

- 机制已在：签名验证（7 用例，`packages/platform-identity/tests/assertion.test.ts:55-210`）、每动作目录判定、Run 级服务主体、跨组织拒绝。
- 缺口：真实目录与撤权事件通道、传输适配器、共享重放存储、断言吊销通道——均按 §4 标注 BLOCKED 或合成先行。

---

## 3. 执行域隔离技术候选对比（Windows 目标环境优先）

### 3.0 现状（源码事实，非目标环境证据）

| 机制 | 现状 | 结论 |
|---|---|---|
| 独立 Run home | `isolateRunHome` 时 home = `dshHome/run-home/<runId>`（`child-worker.ts:198-207`）；未设置时共享 home（`:201-203`） | 逻辑目录分离，**不是** OS 隔离 |
| profile 视图 | 以 junction（Windows）/目录符号链接（POSIX）挂共享 profile（`child-worker.ts:118-141`）；缺失即 `WORKER_PROFILE_MISSING`，不回退共享 home | **链接不提供只读 ACL**；只读性依赖目标目录 ACL，未实测 |
| 环境白名单 | `envAllowlist` 只透传声明变量并强制覆盖 `DSH_HOME`，大小写别名一并清理（`child-worker.ts:252-270`） | 减少环境泄露，不等于凭据隔离 |
| 凭据 | 生成器把 provider 密钥**变量名**列入白名单（`scripts/workbench-deployment.cjs:95, 119, 139`），子进程环境持有长期密钥 | 长期密钥进入 worker 环境，试点不可接受 |
| 工作区边界 | `cwd`/`workspace` 必须在 `workspace` 根内（`child-worker.ts:209-224`） | 应用层路径检查；DSH 文件沙箱同为应用层 |
| 进程树终止 | Windows `taskkill /T /F`；POSIX 进程组（`child-worker.ts:143-155`）；终态依赖真实退出事件，无证据即 `WORKER_EXIT_UNPROVEN`（`:350-409`） | 事后终止，无 Job Object 约束；孤儿与脱离路径未覆盖 |
| 网络策略 | 源码无任何网络出口参数（`worker.ts:44-49`、`config.ts:67-68` 仅 home/白名单） | 无出口限制 |
| 仅只读验证的测试 | `worker-isolation.test.ts` 验证 profile 可读（`:113, 196`）、home 分离、白名单；**无写穿、无 ACL、无相邻 Run 负测** | 与开发计划记载一致（`DSH-PLATFORM-DEVELOPMENT-PLAN.md:193`） |

**声明（D03-F15）：junction/symlink 只是路径视图，独立 Node 进程只是可监督对象，二者本身都不构成沙箱。** 与工单 D15 文案、`worker.ts:47-49` 注释、开发计划 DP06 现状一致。

### 3.1 候选 A：OS 文件 ACL

| 项 | 内容 |
|---|---|
| 机制 | 专用低权执行账户运行 Worker；NTFS ACL：作品目录对执行账户只读、本 Run `run-home` 与工作区可写、相邻 Run 目录与项目根不可读、控制面 store/证据目录不可访问、共享 profile 目录写拒绝 |
| 目标环境落地 | 特权侧在派发前应用 ACL（`icacls`/`Set-Acl` 模板 + 继承）；Worker 由服务或计划任务以执行账户启动（Node 自身无法更换令牌） |
| 验证方法 | Run 内：写 `profiles/<profile>/package.json`（经链接路径与真实路径各一次）→ 拒绝；读 `run-home/<其他 runId>` → 拒绝；读控制 store → 拒绝；写本 Run 工作区 → 成功；R 执行与诊断 → 正常 |
| 残留风险 | 执行账户若属管理员组即失效；`takeown`/`SeRestore` 可改写 ACL；8.3 短名与路径别名；新建文件继承策略；UNC/网络共享绕过；ACL 下发失败时必须在派发前失败而非静默运行 |
| 关键点 | ACL 落在**目标目录**，链接不设 ACL；只读必须在目标上拒绝写 |

### 3.2 候选 B：网络出口限制

| 项 | 内容 |
|---|---|
| 机制 | Windows Defender Firewall 出站规则按执行账户/程序，仅允许批准模型路由与批准包源；其余拒绝并记录。更强形态：强制经认证出口代理（域名 allowlist + 凭据），Worker 无直连 |
| 目标环境落地 | IT 推送主机防火墙策略；执行账户独立规则；DNS 策略作为补充而非主控制 |
| 验证方法 | Run 内连接未批准主机/端口 → 拒绝/超时；连接批准模型路由 → 成功；经 443 直连未批准域与代理绕过尝试 → 拒绝；出口日志不含正文 |
| 残留风险 | **模型出口本身即数据出口**：Agent 可把正文塞进模型请求外带，出口 allowlist 不能替代数据出口政策；DNS 查询外带；`localhost` 不受防火墙约束；代理环境变量被忽略 |
| 结论 | 出口限制必需，但不能宣称"已防数据外带"；平台的数据安全开关（`packages/platform-control/src/data-boundary.ts:1-9`）是应用层产品开关，与模型无关，不能替代网络控制 |

### 3.3 候选 C：进程树监督

| 项 | 内容 |
|---|---|
| 机制 | Windows Job Object：`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`、禁止 breakaway、内存/CPU/活动进程数上限；监督器服务创建并持有句柄。现码 `taskkill /T /F` 仅作退路 |
| 目标环境落地 | 持久监督器以执行账户创建 Job 并启动 Worker；控制面崩溃 → 句柄关闭 → 全树终止；账户登出/计划任务结束同样收敛 |
| 验证方法 | Run 内生成孙进程与分离进程；取消/超时后枚举进程断言零残留；杀死控制面进程后断言无孤儿；无退出证据场景断言 `UNKNOWN` |
| 残留风险 | 现码仅按 PID 终止，breakaway 进程可逃逸；服务型/COM 脱离进程；父进程崩溃时的孤儿；WMI/远程启动 |
| 定位 | 只解决"终止与残留"，不解决文件与网络；必须与 A/B 叠加 |

### 3.4 候选 D：凭据投递（Run 级短期 secretRef）

| 项 | 内容 |
|---|---|
| 机制 | 控制面/监督器向 IT STS 或模型网关换取 Run 级短期令牌：`audience` = 模型路由，权限 = 批准模型集合，TTL ≤ Run 时限；经受限通道交付（受限文件 ACL 或 stdio 握手，进程内即用即弃）；Run 结束吊销；真实 provider key 留在网关/代理侧 |
| 目标环境落地 | 令牌签发服务 + 出口代理持有上游密钥；Worker 只见短期令牌 |
| 验证方法 | 子进程环境与工件中无长期密钥；令牌到期请求被拒；跨 Run 复用被拒；日志/结果无令牌；Run 结束后令牌失效 |
| 残留风险 | Agent 工具若可读 env/文件即可读令牌（工具面必须不暴露）；模型侧日志留存；长 Run 需要续期而续期本身扩大暴露面；网关不可用时 Run 失败，不得回退长期密钥 |
| 现状差距 | 当前是长期密钥变量名透传（§3.0），此项为 D15 必改 |

### 3.5 组合裁决

**决策 D03-F14：最低合格组合 = A（专用执行账户 + NTFS ACL）+ C（Job Object 监督）；B（出口 allowlist）与 D（短期凭据）为必需项。容器/VM 可作为更强叠加，但需 IT 评估目标环境许可；任何单项、任何组合都不得以“独立进程/独立 home/链接 profile”代替沙箱验收。** 验证归属 ISO-01（`docs/ENTERPRISE-AGENT-PILOT-ACCEPTANCE.md:20`）与 GOV-04（`docs/DSH-PLATFORM-SECURITY-DATA-AND-CLINICAL-GOVERNANCE.md` §6）。

---

## 4. BLOCKED 与合成先行清单

### 4.1 BLOCKED（必须等 IT/QA 资源，不得用本机替身闭合）

| # | 阻塞项 | 阻塞的验收 | 当前可做的合成替代 |
|---|---|---|---|
| B1 | IdP 测试租户、2 名测试身份、Ed25519 签发能力与密钥托管 | ID-01 正向的真实断言；GOV-01 | 测试进程内生成密钥 + 本地签名脚本 |
| B2 | 项目成员/数据位置 API 与撤权事件通道 | ID-01/ID-02 企业级 | `InMemoryAccessDirectory` + 注入式撤权 |
| B3 | 目标 Windows 执行账户与 ACL 下发权限 | ISO-01 文件隔离 | 本机 ACL 手工检查（不构成验收） |
| B4 | 防火墙/出口代理策略 | ISO-01 网络隔离 | 本地哨兵监听 + 代理 stub |
| B5 | Job Object 监督器部署点 | ISO-01 进程树 | 合成孙进程终止测试 |
| B6 | STS/网关短期凭据签发 | ISO-01 凭据最小化 | 合成 STS（过期/跨 Run 拒绝） |
| B7 | 撤权时限、留存、驻留、RTO/RPO 冻结 | ID-02 判定 | 数值留空，只验时序结构 |
| B8 | 密钥托管与轮换责任人 | P10 轮换演练（D27） | 双密钥静态夹具 |

对应外部门闩：S2-D5 提供 IdP 测试租户、2 名测试身份/2 项目、目标 Worker 隔离资源；S3-D5 冻结撤权时限与留存（`docs/DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md:36`）。**本文件不给出这些外部交付的日期承诺。**

### 4.2 合成先行（可在仓库内完成，属 D09/D15/D18 工作，不改变企业验收结论）

| # | 工作 | 落点 | 与验收的关系 |
|---|---|---|---|
| S1 | 重放/撤权共享存储替身与失败注入 | `platform-identity/tests`、D09 | 只证明语义与 fail-closed |
| S2 | 传输适配器 `assertionAuthenticator` + 缺断言拒绝 + 企业模式禁本地主体 | `platform-control/src`、D09 | 只证明入口行为 |
| S3 | 两员工/两项目夹具（合成目录 + `testAdapter: true` 目录）跑 §2.3–§2.4 矩阵 | D09/D18 | 只证明控制面判定 |
| S4 | 撤权时序合成：`revokeMembership`/`revokeGrant` + 时钟注入 + 合成取消 | D09/D15 | 只证明结构，不证明时延达标 |
| S5 | junction 写穿探针、相邻 run-home 读探针、孙进程终止探针、出口哨兵、凭据过期探针 | `platform-control/tests/worker-isolation.test.ts` 扩展、D15 | 只证明机制与负向失败 |
| S6 | 部署配置负测：企业模式缺要素拒绝启动；`testAdapter` 不得进入企业模式；试点不得用 `requireArtifacts: false` | D09/D15 | 只证明配置门禁 |
| S7 | 冻结 D09/D15 接口签名（authenticator、identity mode 字段、ACL 应用钩子、secretRef） | 本文件 §1.5/§3 | 设计交接 |

补充事实：服务默认 `requireArtifacts: true`（`packages/platform-control/src/service.ts:96, 368`），但生成器写出的部署是 `requireArtifacts: false`（`scripts/workbench-deployment.cjs:204`）；`--managed` 才生成 child-process + 独立 home + 白名单（`:219-223`）。试点配置必须两者同时收紧（D03-F21）。

### 4.3 待确认台账（W01–W17）

| 编号 | 待确认 | 责任方 | 影响 |
|---|---|---|---|
| W01 | 网关是否具备 Ed25519 签发与密钥托管 | IT/安全 | P1/P2 |
| W02 | issuer 实际值与所有权 | IT | P2 |
| W03 | 各服务 audience 注册值 | IT | P3 |
| W04 | 主机时钟同步保证 | IT/运维 | P4 |
| W05 | IdP 令牌默认寿命与缩短/重签可行性 | IT | P5 |
| W06 | 重放存储选型与运维责任 | IT/平台 | P6 |
| W07 | 撤权传播时限冻结（S3-D5） | QA/IT | P7 |
| W08 | 平台角色命名表与映射 | 平台/业务 | P8 |
| W09 | 组织标识体系 | IT | P9 |
| W10 | 密钥托管/轮换责任、是否要求自动发现 | IT/安全 | P10 |
| W11 | 人员主数据源与离职通知机制 | IT/HR | P11 |
| W12 | 企业模式部署方式与配置载体 | IT/平台 | P12 |
| W13 | 执行账户、ACL 下发权限、监督器部署点 | IT/运维 | §3.1/§3.3 |
| W14 | 出口代理与防火墙策略归属 | IT/安全 | §3.2 |
| W15 | STS/网关短期凭据签发 | IT/安全 | §3.4 |
| W16 | 测试租户、两身份、两项目资源到位 | IT | §2 全部 |
| W17 | 留存/驻留/RTO-RPO 与证据存储 | QA/IT | §2.5/§4.1 |

### 4.4 明确不做

- 不修改任何既有文件；不改控制面业务状态；不引入私有桥或第二套身份系统（合同 §1）。
- 不以目录隐藏、前端拦截、提交观察器作为授权依据（架构 §4.2）。
- 不按文件名/Sheet/资料类别推断员工授权；不为普通读取或普通 R 开发增加审批（合同 §1、开发规范）。
- 不把本文件任何未执行的合成结论写成 ID/ISO/GOV 通过。

---

## 5. 决策台账（D03-F01..F24）

| ID | 决策 | 状态 |
|---|---|---|
| F01 | 受信网关签发平台 Ed25519 断言；OIDC 只做登录与主数据 | 冻结（实现方式待 W01） |
| F02 | 仅 Ed25519 / `version: 1` / 64 字节签名；不做算法协商 | 冻结 |
| F03 | issuer 精确匹配、无通配、≤160 字符约束 | 冻结（值待 W02） |
| F04 | audience 按服务分离，控制面/知识独立 | 冻结（值待 W03） |
| F05 | 时钟容差 60s，硬上限 300s，不得改代码放宽 | 冻结（NTP 保证待 W04） |
| F06 | 交互断言 300s；部署上限 900s；更长签发拒绝 | 冻结（IdP 寿命能力待 W05） |
| F07 | 重放一次性、共享持久存储、TTL=expiresAt+tol、不可用即拒 | 冻结（存储待 W06） |
| F08 | 撤权：新动作 ≤60s；在途同窗取消；未证即 UNKNOWN；断言级 ≤5min | 冻结（时限待 W07） |
| F09 | 角色只来自签名；项目权限只来自目录；orgId 一致；服务主体不继承 | 冻结 |
| F10 | 密钥重叠轮换窗口（≥2×寿命 / ≥寿命+容差）；首期静态信任列表 | 冻结（托管待 W10） |
| F11 | 企业模式禁止回落；本地固定 Principal 仅显式开发模式 | 冻结 |
| F12 | `actorId = user:<subject>`；离职走目录撤成员 | 冻结 |
| F13 | 目录失败即拒绝；`testAdapter: true` 不得进入企业模式 | 冻结 |
| F14 | 最低合格隔离组合 A+C，必配 B+D；单项不称沙箱 | 冻结（可行性待 W13–W15） |
| F15 | profile 只读由目标 ACL 保证，junction/symlink 仅为视图 | 冻结 |
| F16 | 每 Run 目录 ACL 派发前应用、Run 结束回收 | 冻结 |
| F17 | 网络默认拒绝 + 出口 allowlist；模型出口视为数据出口 | 冻结 |
| F18 | Job Object 为监督单元（禁 breakaway + kill-on-close）；taskkill 为退路；无证据 UNKNOWN | 冻结 |
| F19 | Run 级短期凭据；长期 provider key 不进入 Worker 环境 | 冻结 |
| F20 | 插件/工具不得推断授权、不得建第二身份系统 | 冻结 |
| F21 | 试点必须 `requireArtifacts: true` + child-process + isolateRunHome + 显式 envAllowlist | 冻结 |
| F22 | 夹具 = 两身份 / 两项目 / 一可撤权成员 / 一跨组织负例，合成目录 | 冻结 |
| F23 | 矩阵对齐 ID-01/ID-02/ISO-01 与 I01–I05/GOV-01..03，逐行标证据类型 | 冻结 |
| F24 | 全部负向默认 fail-closed | 冻结 |

---

## 6. 验收自检

- 结论均引用源码 `路径:行` 或合同/任务书章节；未引用未读材料。
- 未给出 IT 未承诺的资源或日期；外部交付仅引用任务书既有门闩（S2-D5、S3-D5），不转述为承诺。
- 未读取真实临床正文或任何真实密钥；夹具密钥为测试进程内生成的合成值。
- 本文件为唯一新增文件，未修改、未提交、未推送、未切换分支。
- 待办归属：W01–W17 由 §4.3 所列责任方确认；B1–B8 闭合前，D09/D15 只能产出合成工程证据，不得据此宣称企业身份或隔离验收通过。