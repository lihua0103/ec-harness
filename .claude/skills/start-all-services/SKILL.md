---
name: start-all-services
description: 自动启动本机全部开发服务：脱敏工作台、两个本地模型、WorkMate 桥接、DSH 控制面和工作台 WebUI。用户说“启动全部服务”“启动开发环境”或调用 /start-all-services 时使用。
user-invocable: true
---

# 一键启动全部本地服务

当用户要求启动全部服务、启动开发环境，或调用 `/start-all-services` 时，直接在项目根目录执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start-all-services.ps1
```

不要只把命令作为建议返回；应实际执行脚本。脚本自身会：

- 幂等检查端口，已经运行的服务不重复启动；
- 按依赖顺序启动 8817、8080、8788、3096、3095、8818；
- 等待每个端口监听；单个服务超时**不中止**其余服务，结尾列出未就绪的服务并以退出码 1 结束（刚开机冷启动慢，8817 可能超过 120 秒；脚本打印的就绪情况以 PowerShell 的端口查询为准）；
- 将日志写入 `.runtime/service-logs/`；
- 默认打开脱敏工作台页面。

启动完成后报告实际结果和可用地址。若用户明确要求不打开浏览器，执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start-all-services.ps1 -NoBrowser
```

如果有服务未就绪，先查看对应的 `.runtime/service-logs/*` 日志并如实报告，不要宣称全部启动成功。核对本机端口用 PowerShell 的 `Get-NetTCPConnection`，不要用 `curl`（本机 Git Bash 里 `curl -m` 的超时不生效，会卡住）。

注意：这样启动的服务随当前应用会话存活，应用退出后会被一并结束，下次需要重新启动。曾写过经 WMI 脱离会话的启动器（`.runtime/start-all-detached.ps1`），2026-11-26 实测两次没有真正执行、原因未查明，已删除，不要重建后直接当默认入口。

## 服务地址

- 脱敏工作台：`http://127.0.0.1:8818/`
- 脱敏模型：`http://127.0.0.1:8817`
- 文档问答模型：`http://127.0.0.1:8080`
- WorkMate 桥接（新架构，OpenAI 格式，需 Bearer 密钥）：`http://127.0.0.1:8788/v1`（旧的 8787 已停用）
- DSH 控制面：`http://127.0.0.1:3096`
- DSH 工作台：`http://127.0.0.1:3095`（访问要带 token，每次重启都变，取 `.runtime\web-boot.log` 末行）

完整说明见 [LOCAL-SERVICES-STARTUP.md](../../../docs/LOCAL-SERVICES-STARTUP.md)。
