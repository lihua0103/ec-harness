# §9 阈值决策单（TH-01…TH-05）· H05-01 / H05-02

状态：**开发阶段已签署（stage=development / synthetic，账号 `dev:publisher`）**；生产上线前须由组织具名重签。本文所有数字均为按计划 §9 口径填写的**拟议值**，不是已批准上限。

- 基线：`c251a2b`（工作树含 2026-12-05 变更；签署前须在冻结制品上复算）
- 适用票：H05-01（限域接 A2/A3）、H05-02（自动发布分档）
- 上游合同：计划 §9（性能、预算和停止阈值）、§4（A0–A5 能力）、§8（证据封套）
- 相关实现：`ReleasePolicy`（[release.ts](../packages/platform-knowledge/src/release.ts)）、发布策略装配（[cordis.ts](../packages/platform-knowledge/src/cordis.ts)）
- 工程演练证据：`evidence/h05-01/rollout-drill.json`（5/5）、`evidence/h05-02/staging-drill.json`（6/6，含 1 项 PARTIAL）

**签署边界**：本单不包含任何预填签名，也不代表任何阈值已生效。未签期间只允许明确上限的隔离合成验证，不开自动化、不扩大受众（计划 §9）。签署人不得是生成者或自动化主体；`accept-enterprise-harness.mjs` 会拒绝 `agent:/bot:/model:` 主体。

---

## 一、拟议阈值

| ID | 维度 | 拟议值（单位 / 分母） | 测法与证据 | 达限动作 |
|---|---|---|---|---|
| TH-01 自主预算 | 单 Run token | 2,000,000 tokens / Run | 账本记录实际已用 + 已预留，原子扣限；并发与串行两种耗尽用例 | 停止领取新工作，释放未用预留并对账；禁止换身份续烧 |
| | 单 Episode token | 500,000 tokens / Episode | 同上，按租约 fencing token 归属 | 同上 |
| | 项目日预算 | 3,000,000 tokens + ￥5,000 / 项目 / 日 | 按项目域聚合，跨 Run | 触发背压并通知预算负责人 |
| | 组织日预算 | 20,000,000 tokens + ￥30,000 / 组织 / 日 | 按 org/region 聚合 | 停止 A2/A3 新派发，保留审计 |
| | 单 Run 墙钟 | 2 小时 | 启动到终态（含等待用户的时间另计并单列） | 进入取消/结算，不静默延长 |
| | 单 Run 工具调用 | 500 次 | 工具事件计数 | 拒绝新工具调用，Run 失败关闭 |
| | 单 Run 外联字节 | 20 MB | 出站网关计数（只计授权地址） | 阻断外联并记 UNKNOWN 对账 |
| | 深度 / 扇出 | 深度 4 / 扇出 8 | 计划图深度与子代理并发 | 拒绝扩张，保留已批准部分 |
| TH-02 租约与容量 | 最大重试 | 3 次 / Run | 重试计数与退避窗口 | 停止自动重试，转人工对账 |
| | 退避总窗口 | 10 分钟 | 首次失败到最后一次重试 | 超窗不再重试 |
| | 并发分层 | 区域 4 / 插件 2 / Runtime 2 | 调度器并发槽位与队列 | 排队或拒绝，不越层抢占 |
| | 租约 TTL / 心跳 | TTL 60 秒 / 心跳 20 秒 | 过期拒旧写；双实例接管用例 | 旧持有者写入被拒（STALE_LEASE） |
| | outbox 积压 | 1,000 条或 5 分钟 | 积压计数与最老事件年龄 | 背压并暂停新开案 |
| | 长尾 | p95 ≤ 3 秒 / p99 ≤ 10 秒（检索与状态查询） | 合成峰值压测，冷/热两套 | 超限降级只读或拒绝 |
| TH-03 技术验证与发布 | 断言覆盖 | 100%（候选声明 claims 全覆盖） | `applyValidationReceipt` 覆盖检查 | 未全覆盖不晋级 |
| | canary 最低样本 / 窗口 | 20 个 Run / 72 小时 | 发布方提供样本数与观测时长，服务端按策略核对 | 不足不推进阶段 |
| | 回归阈值 | 关键指标 0；非关键 ≤ 2% | 固定对照组、预先固定分母 | 任一回归拒绝晋级 |
| | 缩减上限 / 最小覆盖 | 最多 2 条或 10%（取严）；保留覆盖 ≥ 80% | `releaseShrinkAllowed` 双闸 | 超限 `RELEASE_SHRINK_BLOCKED` |
| | 撤回传播 | ≤ 5 分钟全受众生效 | 撤回后新 Run 与在途读取验证 | 超时关闭对应能力 |
| TH-04 业务和收益 | QC 抽样 | 每插件/项目场景 ≥ 30 例 | 独立 QC 抽样表，评前锁定 | 不足不进入 QC 结论 |
| | 准确 / 一致性 | 准确率 ≥ 95%，一致性 ≥ 98% | 双指标分别统计，不用回归列替代盲测 | 未达报 FAIL |
| | 假阳 / 漏项 | 假阳 ≤ 2%，漏项 ≤ 1% | 盲样本与金标对照 | 超限报有条件或失败 |
| | 未决率 | ≤ 5% | 未决项单列，不并入通过 | 超限不得签 `BUSINESS_QC_VERIFIED` |
| TH-05 灾备与撤权 | RPO / RTO | RPO ≤ 15 分钟；RTO ≤ 2 小时 | 目标环境实测备份周期、恢复时长、丢失量 | 超时限关闭读写与准入 |
| | 撤权 / 撤回传播 | ≤ 60 秒 | 真实受众撤权演练（非合成租户） | 超时关闭相应入口 |
| | 审计导出时延 | ≤ 5 分钟 | 导出链路计时 | 超时暂停发布 |
| | 留存期 | 按公司 SOP（拟议 ≥ 5 年） | 受控归档位置与保留策略登记 | 不满足不开放试点 |

> TH-04 的 90% 不是通用生产阈值：本单只把 90% 用作 KT 协议参考，生产判定以本表双指标与样本量为准（计划 §9）。

## 二、与实现字段的映射（签署后由部署写入，不提交密钥）

`ReleasePolicy`（[release.ts](../packages/platform-knowledge/src/release.ts)）字段与拟议值：

```json
{
  "policyVersion": "h05-policy-2026-12-05.1",
  "allowAudienceRelease": true,
  "allowDefaultPromote": false,
  "maxShrinkEntries": 2,
  "maxShrinkRatio": 0.1,
  "minObservationMs": 259200000,
  "minCanarySamples": 20,
  "approvedBy": "<组织发布方具名主体>",
  "expiresAt": "2027-03-31T00:00:00.000Z"
}
```

- `allowDefaultPromote=false` 表示 A5 默认晋级默认关闭；H05-02 只开 A4 受众位。要开 A5 须另签一版策略并单独演练。
- `minObservationMs = 72h`、`minCanarySamples = 20` 对应 TH-03。
- 装配键：`ec-platform-knowledge` 的 `config.releasePolicy` + `config.enforceReleasePolicy: true`；服务间凭据 `config.http.serviceCredentials`（[cordis.ts](../packages/platform-knowledge/src/cordis.ts)）。三者缺一，A4/A5 闸门在生产不生效。
- TH-01/TH-02 的预算与租约上限写入控制面预算配置与调度器配置；本单只冻结数字，不写生产凭据。

## 三、签署栏（由组织发布方与成本负责人分别填写）

| 字段 | 值 |
|---|---|
| decision | `APPROVED` / `APPROVED_WITH_CONDITIONS` / `REJECTED` |
| release_owner（A4/A5 授权） | |
| audience_approver（受众范围） | |
| budget_owner（TH-01/TH-02 上限与有效期） | |
| policyVersion | |
| scope（org / region / project / plugin） | |
| expiresAt | |
| evidence_ref（本单 + 两份演练 JSON 的受控引用） | |
| date | |

签署后：在 `evidence/h05-01/`、`evidence/h05-02/` 各新增 `signoff.json`（字段见 [H-SIGNOFF-REGISTER](H-SIGNOFF-REGISTER-20261205.md) §签署后的处理方式），再重跑 `node scripts/accept-enterprise-harness.mjs --all`。签署前两票保持 `NOT_RUN`。

## 四、仍未覆盖（签前必须补齐）

- 真实目标域与隔离开关（capability TTL）。
- 真实预算数字的有效期与各维度上限（本单为拟议）。
- 生产自动晋级编排器与真实观测窗口（当前只有阶段推进校验与指针 API）。
- 真实受众身份/项目授权与真实回归指标来源。

以上未覆盖项不因本单存在而消失；H05-01/02 在签署与目标域证据齐备前不得标 PASS。
