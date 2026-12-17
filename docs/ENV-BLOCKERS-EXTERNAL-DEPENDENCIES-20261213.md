# 环境阻塞与外部依赖清单（2026-12-13）

本轮把可在本机完成的部分全部跑完：5 项用合成夹具/临时库完成演练并落证据；
剩余 10 项的本机可做证据也已全部完成，剩余阻塞为目标环境与待用户两类。
本文件列明每项「谁提供什么、产出什么证据」，不做环境假设、不伪造 PASS。

## 一、本机已完成（合成演练与本机真实执行，非目标环境）

| 需求 | 演练脚本 | 证据 | 结论 |
| --- | --- | --- | --- |
| ENT-01 | `scripts/ent-01-tenant-lifecycle-drill.mjs` | `evidence/s6/ent-01-tenant-lifecycle-20261213.json` | 38/38：两租户、同名项目/修订复合键、四类主体、撤权后缓存/排队/在途 Run 处置 |
| ENT-03 | `scripts/ent-03-workload-queue.mjs` | `evidence/s6/ent-03-workload-queue-20261213.json` | 交互/批处理独立容量池、分租户轮转、p95/饿死率/占用四项 SLO 全 PASS |
| ENT-07 | `scripts/ent-07-usage-reconciliation-drill.mjs` | `evidence/s6/ent-07-usage-reconciliation-20261213.json` | 38/38：取消/重试/少报对账、重复上报不重复计费、缺报保留 UNKNOWN |
| ENT-08 | `scripts/ent-08-upgrade-rollback-drill.mjs` | `evidence/s6/ent-08-upgrade-rollback-20261213.json` | 33/33：兼容窗、升级门禁、灰度停止、回滚不改写 PG 新事实、紧急封禁即时阻断 |
| TRN-04 | `scripts/trn-04-edc-adapter-round.mjs` | `evidence/s6/trn-04-edc-adapter-round-20261213.json` | 21/21：第二 EDC 族（taimei）一轮训练，且产出卡通过知识库服务层收窄契约 |

本轮新增本机真实执行清单：IDN-03 真实撤权演练（r6 17/17）、ISO-01 Windows 真主机
34 用例 + 主机探针、ISO-02 podman 5.4.2 容器隔离试点（final2 PASS）、ENT-02/ENT-06
真 PG 故障切换计时演练、ENT-07 账单-SIEM 回环对接（r2）、PLT-12 七门 `--strict` 真跑
全过、TRN-05 建 Run 修复与真实执行观测、STG-10 分范围切库检查（17 条全 PASS）；
IDN-02 合成断言证据齐（PLT-12 identity 门 12/0）。逐节见第三节。

本机核验事实：Windows，无 ADMIN；无 docker，WSL 无发行版；podman 5.4.2（QEMU）
本轮可用并用于 ISO-02 试点；Node 24.23；本机 PostgreSQL 18.3 可用（演练只用临时库
并在结束后删除）；控制面/运行时/知识库用例与 `node scripts/verify-all.cjs` 在本仓库
可跑。以上均不等于目标环境取证。

## 二、代码侧接线判定（非阻塞）

1. ENT-03 容量模型不接在线派发。`workload-queues.ts` 是确定性离散事件容量模型（输入为已捕获
   到达/服务轨迹，输出 p95、饿死率、占用），没有在线 enqueue/release 入口。在线准入与背压
   已由 `enterprise/quota-governor.ts` 的 `quotaAdmit/quotaRelease`（含 `WORKLOAD` 维度）与
   `fairShareOrder` 提供，撤回另有独立预留通道。若在派发路径再扣一次并发/token，会与
   `quota_usage` 重复记账；在线按类别排队还需先给 outbox/Run 增加类别与策略来源（schema 与
   产品决策）。因此该模型用于容量规划与目标环境复跑，不硬接在线派发。判定写在证据
   `wiringDecision` 字段。
2. TRN-04 两层适配器保持上下游关系。具体适配器把族原始记录归一为适用性卡并给字段映射报告；
   `KnowledgeService` 的注册表只收窄适用性卡，不直接读族原始记录。训练轮已加交叉核对：
   每张卡再过一遍服务层同款注册表，两层结论必须一致（见证据 `integrationBoundary`）。

## 三、剩余 10 项硬外部依赖（本机可做证据已完成，剩余为目标环境与待用户两类）

### IDN-02 受信 IdP 与企业模式准入
- 本机真实执行：受信 IdP 合成证据齐——断言/issuer 等测试在 PLT-12 identity 门 12/0 通过。
- 仍剩的阻塞：需企业 IT/身份平台团队、安全负责人提供——B1 测试租户、2 名测试身份、
  Ed25519 签发与密钥托管、受众与有效期口径、B7 撤权时限/留存/驻留/RTO/RPO 冻结值、
  B8 密钥轮换责任人；缺断言、错误受众、过期断言、本地身份回落四类拒绝的目标环境记录未采集。
- 证据分级：【本机真实执行完成；目标环境未采集】

### IDN-03 企业项目目录与撤权通道
- 本机真实执行：本会话以真 PG + 真实控制面（4310/3197）+ 真实成员目录快照 + 真实队形与
  步骤 Run 做撤权演练，第 6 次真跑（r6）17/17 断言全过：撤权只认目录 state='revoked'
  →队形 2 秒内 STOPPED→审计 FORMATION_STOPPED_ACCESS_REVOKED→封包 409 ACCESS_REVOKED
  →重新授权放行→run 侧结构校验 409 DELIVERY_PACKAGE_NOT_SUCCEEDED→队形不自动恢复；
  步骤 Run 真实派发并到终态（UNKNOWN，撤权后 8m55s）。为此修复三个产品缺口：PG 方言
  STRICT 全清（platform-knowledge 10 文件 58 处）、PgConnection 方言标记 + PG 跳过 SQLite
  补列探测、6 处 ORDER BY rowid 改显式主键（泵 42703 根因）。证据
  `evidence/s6/idn-03-revocation-20261213.json`。
- 仍剩的阻塞：真实企业目录源接入（项目成员/数据位置 API、撤权事件通道 B2 上线、试点项目
  与成员范围），待用户/目录管理员。
- 证据分级：【本机真实执行完成；目标环境待接入】

### ISO-01 目标 Windows 多用户节点隔离取证
- 本机真实执行：34 用例 + 主机探针全过（`evidence/s6/iso-01-real-host-20261213-rerun/`）；
  四项限制如实保留：防火墙出站白名单、域 SID ACL、跨用户读、Job Object 与 STS。
- 仍剩的阻塞：目标节点管理员（需 ADMIN）提供低权执行账户、NTFS ACL 下发权限（B3）、
  防火墙/出口代理策略（B4）、Job Object 监督器部署点（B5）、STS/网关短期凭据签发（B6）；
  实机取证未采集。
- 证据分级：【本机真实执行完成；目标环境未采集】

### ISO-02 容器/虚拟机隔离试点
- 本机真实执行：podman 5.4.2（QEMU）本机真实试点 final2 PASS——试点命令 1479ms、
  isolation_evidence 1 行（`evidence/s6/iso-02-container-pilot-20261213-final2/`）；
  final2 之前的 r5 有一例超时失败，如实保留。评估报告
  `docs/ISO-02-CONTAINER-ISOLATION-EVALUATION-20261213.md` 中「试点当前 UNVERIFIED」
  结论已被本轮 final2 PASS 取代。
- 仍剩的阻塞：目标节点容器运行时安装与三项反向拒绝演练未做，待目标节点管理员、基础设施。
- 证据分级：【本机真实执行完成（试点）；目标环境未采集】

### ENT-02 多区域拓扑与切换
- 本机真实执行：真 PG 故障切换计时演练通过——接管 26-27 秒、零丢写、无双写
  （`evidence/s6/ent-02-06-failover-timing-20261213.json`）。
- 仍剩的阻塞：真实故障域、区域实例与写主、可注入失联的演练窗口、异地正文与备份的数据
  驻留批准，待基础设施/SRE 与数据保护负责人（DPO）；实记录未采集。
- 证据分级：【本机真实执行完成；目标环境未采集】

### ENT-06 故障切换与恢复 SLO
- 本机真实执行：计时证据同 ENT-02（真 PG 故障切换计时演练，接管 26-27 秒、零丢写、
  无双写，`evidence/s6/ent-02-06-failover-timing-20261213.json`）。
- 仍剩的阻塞：SLI/SLO、采样窗口、错误预算、RPO/RTO 的批准值，待 SRE/批准人裁定。
- 证据分级：【待用户裁定】

### ENT-07 B3 供应商账单与 SIEM
- 本机真实执行：r2 四段全通——env/import/reconcile 三用例全 matched，SIEM 导出 10 行到
  回环收集器 delivered=10（`evidence/s6/ent-07-usage-siem-20261213-r2/`）。
- 仍剩的阻塞：真实账单供应商与格式（供应商账单导出与对账接口、SIEM/计量流水、扩量后
  租户实耗数据），待采购/财务、平台运维、供应商。
- 证据分级：【本机真实执行完成；待用户】

### PLT-12 目标环境七门与跨区授权
- 本机真实执行：七门全 passed=true（`--strict` 退出码 0，
  `evidence/s6/plt-12-seven-gates-20261213.json`）；14 个测试文件真跑，member-revocation
  门证据 = IDN-03 演练 JSON；denialCodes 仅 ADMISSION_EVIDENCE_MISSING（目标环境证据
  未采集，按口径保持关闭）；execution-isolation 门首跑 1 例波动，复测未复现（22/0）。
- 仍剩的阻塞：六类目标环境证据（真实断言、双主体越权、撤权、执行隔离、同名键隔离、
  灾备恢复）与跨 Sponsor/跨区域所有者授权、目的地区域准入未采集，待企业 IT、DPO、
  区域准入负责人、发布负责人。
- 证据分级：【本机真实执行完成；目标环境未采集】

### TRN-05 20 轮真实联验
- 本机真实执行：建 Run 500 已修复并双重验证（复现测试两场景 ok:true；真实部署建出 Run
  进 RUNNING）。单臂两次执行观测：真实执行器接单，单轮执行 8-13 分钟量级（8 分钟窗
  超时；30 分钟窗实测撤权后 12m16s 到终态）。usage totals=null（worker 不记 token 账），
  40 轮用量估算无法从本机产出；single-direct 计划
  409 SCENARIO_REQUIRED_ROLE_MISSING(clinical.qc)（部署缺该岗位），按设计回落普通单 Run。
- 20 分钟窗第 3 跑最终事实：Run d1abdc66-3082-48a3-9193-7d90884cc446
  建出→STARTING→RUNNING→约 9 分 18 秒后（08:52:44Z）落 UNKNOWN 终态，outcome=failed
  （reason=单 Run 终态 UNKNOWN）；证据 `evidence/s6/trn-05-real-arm-single-20261213-r2/`
  （round-1/run-summary.json）。三处独立观测一致（IDN-03 演练 r5 撤权后 12m16s 落
  UNKNOWN、r6 8m55s 落 UNKNOWN、本单臂 9m18s）：真实执行器接单后约 9-13 分钟 Run 中段
  失联落 UNKNOWN——worker 长任务稳定性问题，UNKNOWN 在平台口径下需操作者 reconcile；
  根因需 worker 侧日志定位（本机日志随清理丢失，未取证）。usage totals=null、
  reportCount=0（worker 不记 token 账）→单轮用量与 40 轮估算无法从本机产出。
  本机已验证：建 Run 方言修复（复现测试两场景 ok:true + 真实部署建出 Run 进 RUNNING）、
  派发链路（执行器真实接单）、single-direct 409 回落机制。
- 仍剩的阻塞：①worker 长任务 UNKNOWN 根因定位（需保留 worker/控制面日志重跑）；
  ②计量记账接线（worker 上报 token 用量）；③额度池与评分端（待用户），
  待训练负责人、预算批准人、独立评分端负责人。
- 证据分级：【本机部分真实执行；用量与 20 轮评测未跑】

### STG-10 常驻控制面切库与治理裁定
- 本机真实执行：本机检查按 scope 分范围判定 17 条全 PASS，带 `--layout` 退出码 0
  （`evidence/wp-02/store-authorities-layout-20261213.json`）。
- 仍剩的阻塞：STG-10-D4 隔离环境备份策略与磁盘现状核实，待环境负责人、项目负责人。
- 证据分级：【本机真实执行完成；目标环境未采集】

## 四、判定口径

- 本文件所列 10 项的本机可做证据已全部完成，剩余阻塞为目标环境与待用户两类，
  不再以「硬外部依赖未动」统一口径：

| 需求 | 本机现状 | 剩余阻塞类型 | 剩余内容与待谁 |
| --- | --- | --- | --- |
| IDN-02 | 合成证据齐（identity 门 12/0） | 目标环境 | B1 测试租户、Ed25519 托管、B7/B8 冻结值 → 身份平台团队 |
| IDN-03 | 真实撤权演练 r6 17/17 | 目标环境（待接入） | 真实企业目录源 → 用户/目录管理员 |
| ISO-01 | 真主机 34 用例 + 探针全过 | 目标环境 | 实机取证（需 ADMIN） → 目标节点管理员 |
| ISO-02 | podman 试点 final2 PASS | 目标环境 | 目标节点运行时 + 三项反向拒绝 → 节点管理员 |
| ENT-02 | 真 PG 切换计时 26-27 秒、零丢写 | 目标环境 | 真实故障域/区域实例/驻留批准 → 基础设施/DPO |
| ENT-06 | 计时证据同 ENT-02 | 待用户 | SLI/SLO/RPO/RTO 批准值 → SRE/批准人 |
| ENT-07 | r2 四段全通 | 待用户 | 真实账单供应商与格式 → 采购/财务 |
| PLT-12 | 七门全过（`--strict` 退出码 0） | 目标环境 | 六类目标环境证据 + 跨区授权 → 企业 IT/DPO 等 |
| TRN-05 | 建 Run 修复、真实执行观测；20 分钟窗第 3 跑落 UNKNOWN；用量与 20 轮评测未跑 | 待用户（额度池/评分端）、worker UNKNOWN 根因（目标环境/日志定位类） | 计量接线/额度池/评分端 → 训练/预算/评分负责人；UNKNOWN 根因需保留 worker/控制面日志重跑定位 |
| STG-10 | 分范围检查 17 条 PASS、`--layout` 退出码 0 | 目标环境 | STG-10-D4 备份策略与磁盘核实 → 环境负责人 |

- TRN-04 的验收是「第二个 EDC 族跑通一轮训练」，该轮已用合成夹具完成并通过服务层交叉核对，
  台账改判 `CODE_DONE`，并在 gap 中注明真实批次联验受数据授权约束。
- 任何未执行项写 `NOT_RUN`/`UNKNOWN`，不以设计容量、合成演练或推测值代替目标环境证据。
