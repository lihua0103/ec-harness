# 审计与修复交付说明（2026-11-30）

本轮对全仓前后端、架构、DSH 插件、工作台做了一次完整审计（3 个子代理并行），并完成了**不依赖企业基础设施、不引入 breaking change** 的全部缺陷修复。breaking change 与需目标环境才能闭合的项如实标注，未做。

## 已闭合（已提交，验证通过）

| 批次 | commit | 内容 | 验证 |
|---|---|---|---|
| 1 P0 止血 | 3dacfed | 工作台 V5 无条件覆盖移除、work-brief 假加载状态机 idle、紧凑字号 13px、工具菜单 aria-label 本地化 | workbench typecheck 干净、230/230 |
| A 组 P1 硬化 | aafde3f | exitProven 硬门禁（runtime finish + control supervisor finish）、legacy knowledge outbox counts 不抛、identity verifier/revocations fail-closed、viz describe() 只列被引用数据集、dm-dvp realpath 路径+原子写 | runtime/control/identity/viz typecheck 干净、identity 21/21 |
| A 组续 | c5dcf76 | platform-workbook 补 9 条边界测试（zip-slip/加密/vba/超限/非法 zip）、dm-listing en locale 真英文 | workbook 9/9、listing typecheck 干净 |
| A 组续 | b7013cc | spawn permit grant 幂等（launch_id 唯一索引） | control typecheck 干净 |
| B2 取消 | 89276b3 | viz/participants design_extract 合作取消（AbortSignal + SIGTERM→SIGKILL 升级） | viz 122/124（2 skip 需 R）、dm-viz/dm-participants typecheck 干净 |
| B4 src 收敛 | （B4 提交） | runtime/identity 补 lib 构建+.d.ts、control 全部跨包 import 走 @ec-clinical/* 包名、测试同步 | control 412/413、ratchet 23→4、0 新增违规 |
| B4 补全 | （B4 补全提交） | knowledge ./src/* 通配移除、11 个 lib 子路径+.d.ts、control/workbench/plugins 全部走 @ec-clinical/platform-knowledge/<subpath>、checker 修复 subpath 解析 | ratchet 23→4、0 新增、control 412/413 |
| A2 usage 重试 | 4bb7aee | knowledge_usage_outbox 表 + replayKnowledgeUsage + scheduler tick 钩子；失败退避重试、超限死信 | control 412/413 |
| 测试修复 | 59b95b4 | dvp resolveWithinDirectory 走到最近存在祖先、runtime run.test 传 exitProven | dvp 15/15、runtime 10/10 |

## 未做（需拍板或 breaking）

| # | 项 | 原因 |
|---|---|---|
| B1 | 4 插件 ~64 工具 canonical JSON（output.schema:string）改 typed object | breaking change，需逐工具设计 canonical 契约；建议双形态渐进，单独立项 |
| B3 | control service.ts 5688 行 / knowledge service.ts 2821 行拆分 | 大重构，风险高，建议独立批次 |
| B5 | knowledge snapshot-readonly vs HTTP 分裂收敛 | 架构级，需三角色合同设计 |
| A2 | 知识 usage 推送 fire-and-forget 重试队列 | 需新表+调度，建议随 B3 一起做 |

## 不可代码闭合（需企业基础设施，NOT_RUN）

- 真实 SSO/STS、OS 级 ACL/防火墙、跨机知识绑定、远端 CI runner、真实临床 QC。
- CI `verify.yml` 三 job 仍标 NOT_RUN；`dm-viz` 缺 pnpm-lock.yaml，full lane 预计失败。
- 生成器引擎身份 bug 已在先期轮次修过（workbench-deployment.cjs:18-53 显式指 upstream checkout）。

## P2 债务（记入 ratchet/待后续）

- knowledge `./src/*` 通配 exports、viz/workbook exports 指向 src、workbook 27 处 any、workbench 类型断言、测试以合成桩为主等。