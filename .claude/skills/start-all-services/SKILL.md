---
name: start-all-services
description: 自动启动 DSH 平台全部本地服务：DSH 控制面、工作台 WebUI、两个本地模型和脱敏工作台。用户说“启动全部服务”“启动开发环境”或调用 /start-all-services 时使用。
user-invocable: true
---

# 一键启动全部本地服务

当用户要求启动全部服务、启动开发环境，或调用 `/start-all-services` 时，直接在项目根目录执行（需要 PowerShell 7.4 及以上，脚本启动时校验，低于 7.4 直接以退出码 1 结束）：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\start-all-services.ps1
```

不要只把命令作为建议返回；应实际执行脚本。脚本自身会：

- 预检 fail-closed：端口被非本脚本的进程占用时报告 PID/进程名并以退出码 1 结束（不 kill）；
- 幂等拉起或跳过：state 登记的进程存活且健康即 `[skip]`，不杀不重启，第二次运行 PID 不变；
- 启动：控制面 3096、工作台 WebUI 3095、脱敏模型 8817、文档问答模型 8080、脱敏工作台 8818（`-NoModels`/`-NoDeid` 可跳过；旧 WorkMate 桥接 8788 不由本脚本启动，`-NoBridge` 仅为兼容 no-op）；
- 等待每个端口就绪，单组件默认超时 240 秒；单个服务超时**不中止**其余服务，结尾列出未就绪的服务并以退出码 1 结束；
- 将日志写入 `.runtime/start-platform/logs/`（out/err 分开写、追加不覆盖、已脱敏）；
- 默认打开工作台 WebUI 页面（3095）。

启动完成后报告实际结果和可用地址。若用户明确要求不打开浏览器，执行：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\start-all-services.ps1 -NoBrowser
```

常用运维命令：

```powershell
# 只读预检：不写任何文件、不起子进程
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\start-all-services.ps1 -DryRun
# 只读健康表格：全健康退出码 0，否则 1；不输出 token
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\start-all-services.ps1 -Status
# 停止本脚本管理的全部服务（遍历 state 全部条目，跨端口）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\start-all-services.ps1 -Stop
```

如果有服务未就绪，先看 `.runtime/start-platform/logs/` 对应日志（控制面 `control-<端口>.err.log`、WebUI `web-<端口>.err.log`）并如实报告，不要宣称全部启动成功。工作台登录 token 不在日志里：写入受限文件 `.runtime/start-platform/web-<WebPort>.token`（每次重启都变，日志里脱敏为 `token=***`，脚本与 `-Status` 均不打印）。核对本机端口用 PowerShell 的 `Get-NetTCPConnection`，不要用 `curl`（本机 Git Bash 里 `curl -m` 的超时不生效，会卡住）。

注意：这样启动的服务随当前应用会话存活，应用退出后会被一并结束，下次需要重新启动。曾写过经 WMI 脱离会话的启动器（`.runtime/start-all-detached.ps1`），2026-11-26 实测两次没有真正执行、原因未查明，已删除，不要重建后直接当默认入口。

## 参数（15 个，默认值与 scripts/start-all-services.ps1 的 param 块一致）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `-Profile local\|prod` | `local` | local 强制生效库回环 + 开发替身；prod 为所有组件注入 `NODE_ENV=production`，控制面 `--entry hosted` |
| `-EnvFile <path>` | `.runtime/start-platform.env`（存在则读） | 只补进程未设的键；显式指定但缺失/非法时 fail-closed |
| `-Deployment <path>` | 环境变量 `PLATFORM_WORKBENCH_DEPLOYMENT` | 部署配置；prod 必填 |
| `-Store <path>` | 平台实际控制存储 | 与平台实际派生路径不一致时预检 fail-closed |
| `-DbUrl <url>` | — | deployment 未设 `controlPgUrl` 时注入；含口令的连接串直接拒绝 |
| `-ControlPort <int>` | `3096` | 控制面端口（1..65535） |
| `-WebPort <int>` | `3095` | 工作台端口（1..65535） |
| `-DryRun` | 关 | 只读预检：不写日志/state/锁、不起子进程 |
| `-Status` | 关 | 只读健康表格：全健康退出码 0，否则 1 |
| `-Stop` | 关 | 遍历 state 全部条目，校验后停止并清理 |
| `-NoModels` | 关 | 不启动/不检查 8817、8080 |
| `-NoDeid` | 关 | 不启动/不检查 8818 |
| `-NoBridge` | 关 | 兼容 no-op（本脚本不启动旧桥接 8788） |
| `-NoBrowser`（别名 `-NoOpen`） | 关 | 不自动打开浏览器 |
| `-TimeoutSeconds <int>` | `240` | 单组件就绪等待秒数 |

## 服务地址

- DSH 控制面：`http://127.0.0.1:3096`（健康检查 `GET /health` → 200 且 `{"ok":true}`）
- DSH 工作台（默认打开）：`http://127.0.0.1:3095`（访问要带 token，每次重启都变，取受限文件 `.runtime/start-platform/web-<WebPort>.token` 末次启动内容）
- 脱敏模型：`http://127.0.0.1:8817`
- 文档问答模型：`http://127.0.0.1:8080`
- 脱敏工作台：`http://127.0.0.1:8818`（由脚本拉起，但默认打开的是 3095 工作台，不再是本页面）
- WorkMate 桥接（旧架构，不由本脚本启动）：`http://127.0.0.1:8788/v1`（OpenAI 格式，需 Bearer 密钥）

完整说明见 [LOCAL-SERVICES-STARTUP.md](../../../docs/LOCAL-SERVICES-STARTUP.md)。
