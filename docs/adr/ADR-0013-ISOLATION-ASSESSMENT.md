# ADR-0013：容器/虚拟机隔离评估

日期：2026-12-11 · 状态：**评估完成，结论 PARTIAL；容器/VM 试点 NOT_RUN**；依据：[详细需求说明书](../clinical-doc/02-详细需求说明书.md) §3.10 ISO-02（容器或虚拟机隔离评估与试点，验收要点「评估报告与试点结论各一」）。

## 1. 背景

ISO-02 要求对容器或虚拟机隔离做评估与试点，交付物为评估报告与试点结论各一。当前平台已落地的隔离能力是进程级隔离（独立子进程 + Job 排空证据）与执行域短时凭据（ISO-03 方向），三者都不构成容器或 VM 级边界。本 ADR 只回答「现状离容器/VM 隔离有多远」，不改代码、不做试点。

## 2. 结论

- 当前部署的隔离形态是**进程级隔离 + 执行域短时凭据**，不含容器或 VM 级隔离。
- 在允许目录内检索 `container|docker|podman|虚拟机` 无实现命中，可确认当前无容器/VM 隔离实现。
- 因此 ISO-02 判定为 **PARTIAL**：评估这一半可基于现状证据给出结论；试点这一半为 **NOT_RUN**，无试点结论可交付。
- 不得把「独立子进程」「junction/符号链接」当作沙箱或容器边界的证据。

## 3. 现状证据

| 能力 | 证据位置 | 说明 |
|---|---|---|
| 基线隔离三项判定（ISO-01 方向） | `packages/platform-control/src/isolation/isolation-evidence.ts:1` | 低权账户、NTFS ACL、Job Object 三项判定与汇总；模块只做判定与取证，不真正改 ACL、不创建 Job Object、不切换账户 |
| 进程级隔离边界声明 | `packages/platform-control/src/child-worker.ts:19` | 文件头注释明确「does NOT provide real OS isolation」，Windows 专用执行账户 + NTFS ACL、Job Object 限额、防火墙/出网控制均 NOT_RUN |
| 真实 STS/网关短时令牌 | `packages/platform-control/src/child-worker.ts:24` | 真实 STS/model-gateway 短时令牌 NOT_RUN；此处的凭据来源是供测试用的合成注入点 |
| 执行域短时凭据的工具面 | `packages/platform-control/src/identity/role-credential-wiring.ts:51` | 签发输入含 `toolSurface`（工具面）与 `dataVisibility`（数据可见面） |
| 执行域短时凭据的时效 | `packages/platform-control/src/identity/role-credential-wiring.ts:122` | 凭据带 `expiresAt` 与 `runEndsAt`、`maxTtlMs`，时效不超过 Run 生命周期 |
| 凭据链路测试 | `tests/iso-03-role-credential-wiring.test.ts` | 6/6 通过 |
| 进程级隔离与排空证明 | `packages/platform-control/src/child-worker.ts:321` | Job 级终止后由 supervisor 自证排空（ActiveProcesses == 0） |
| 排空证据判定 | `packages/platform-control/src/execution-domain.ts:359` | `drainedProven` 仅在出现 drained 记录时为真，只采信 OS 记录，不采信文件时间或进程扫描 |

## 4. 差距清单

对照容器/VM 隔离的构成要素，现状缺口如下：

- **无 cgroup/namespace 级资源与命名空间隔离**：现有 Job Object 证据只覆盖进程归属与终止，不是 Linux cgroup/namespace 或等价的内核级边界；文件头注释亦把 Job Object 限额列为 NOT_RUN。
- **无镜像供应链**：没有镜像构建、镜像摘要固定、镜像扫描与签名校验的实现或记录，无法证明执行环境的内容可复现。
- **无 VM 边界**：无虚拟机实例、虚拟化层或等价硬件级隔离的证据。
- **无容器运行时与编排**：允许目录内无 docker/podman 等运行时接入代码，无容器生命周期、卷挂载策略与出网策略的实现。
- **出网与防火墙控制未取证**：`child-worker.ts:19` 将防火墙/出网控制列为 NOT_RUN，这是容器化后仍需补齐的一环。

## 5. 后续条件

若要把 ISO-02 从 PARTIAL 推进到可试点，引入容器运行时前需同时满足以下条件：

1. **固定镜像与可复现构建**：镜像由仓库内构建脚本产出，按摘要固定并记录，构建产物可复算；执行时只允许按摘要拉取。
2. **边界与资源限制显式化**：以 cgroup/namespace 或等价机制限定 CPU、内存、进程数与文件系统挂载面，卷挂载只暴露 Run 作业目录，只读挂载其余路径。
3. **出网默认拒绝**：容器网络默认拒绝出网，按 Run 白名单放行，并留下可审计的放行记录。
4. **凭据与排空证据延续现有口径**：短时凭据仍按 Run 与角色签发、时效不超过 Run 生命周期（沿用 `role-credential-wiring.ts` 的 toolSurface/expiresAt 口径）；容器停止须给出与 `drainedProven` 等价的 OS 级排空证据，不以进程扫描或文件时间代替。

在上述条件落地前，不宣称具备容器或 VM 隔离；ISO-01 的基线隔离与 ISO-03 的短时凭据仍按各自条目单独取证。

## 6. 验收对应

- ISO-02 验收要点为「评估报告与试点结论各一」。本 ADR 构成评估报告这一项，覆盖现状形态、证据位置与差距清单。
- 试点结论一项缺失：无容器/VM 试点环境与试点记录，故整体判 **PARTIAL**，试点部分标 **NOT_RUN**。
- 判定口径：评估完成不改变需求「未实现」的现状标记；待试点结论落盘并附证据后，才能把 ISO-02 从 PARTIAL 改为通过。
