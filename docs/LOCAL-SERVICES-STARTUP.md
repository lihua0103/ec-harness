# 本地/生产服务启动（scripts/start-all-services.ps1）

`scripts/start-all-services.ps1` 是 DSH 平台服务的一键启动唯一入口（I-001）。它按 profile 解析环境变量、预检 fail-closed、幂等拉起或跳过本脚本管理的服务、写脱敏日志与受限 token 文件，并提供 `-DryRun` / `-Status` / `-Stop`。

> 旧 `.runtime/start-all-services.ps1`、`.runtime/start-control.ps1`、`.runtime/start-web-current.ps1` 已弃用，仅保留不动，新入口不调用它们。

## 1. 组件与端口

| 组件 | 默认端口 | 健康检查 | 说明 |
| --- | --- | --- | --- |
| 控制面（api-cli） | `-ControlPort`（默认 3096） | `GET /health` → 200 且 `{"ok":true}` | 通过 `scripts/start-control.ps1` 子启动器消费 env 拉起 |
| 工作台 WebUI | `-WebPort`（默认 3095） | `GET /` → 200 或 401 | 子进程 `DSH_HOME=START_PLATFORM_WEB_HOME`；登录 token 写受限文件，不打印 |
| 脱敏模型 | 8817 | `GET /health` → 200 | `-NoModels` 可跳过；启动脚本/工作目录来自 env |
| 文档问答模型 | 8080 | `GET /health` → 200 | 同属 `-NoModels` |
| 脱敏工作台 | 8818 | `GET /` 有 HTTP 响应 | `-NoDeid` 可跳过 |

脚本只管理自己启动并登记在 `.runtime/start-platform/state.json` 的进程；不会 kill 非本脚本进程。端口被外部进程占用时报告 PID/进程名并 `exit 1`。旧 WorkMate 桥接不由本脚本启动，`-NoBridge` 仅为兼容 no-op。

## 2. 前置条件

- PowerShell 7.4 及以上（`pwsh` 7.4+；`Start-Process -Environment` 依赖 7.4；脚本首行校验，低于 7.4 直接 `exit 1`）。
- Node.js（`START_PLATFORM_NODE` 或 `PATH` 中的 `node`）。
- PostgreSQL 可达（控制存储为 PG，SQLite 回落已删除；`packages/platform-control/lib/api-cli.js` 已构建）。
- Web 启动依赖 `upstream/deepseek-harness-git` 的依赖已安装（脚本不执行安装/构建）。

## 3. 参数（全部由脚本 `param()` 声明）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `-Profile local\|prod` | `local` | local 强制生效库回环 + 开发替身；prod 为所有组件注入 `NODE_ENV=production`，控制面传 `--entry hosted` |
| `-EnvFile <path>` | `.runtime/start-platform.env`（存在则读） | 只补进程未设的键；显式指定但缺失/非法时 fail-closed；默认文件不存在不报错 |
| `-Deployment <path>` | 环境变量 `PLATFORM_WORKBENCH_DEPLOYMENT` | 部署配置；prod 必填 |
| `-Store <path>` | 平台实际控制存储（见 §4） | 必须与平台实际派生路径一致，否则预检 fail-closed（平台 `--store` 仅影响展示） |
| `-DbUrl <url>` | — | 仅在 deployment 未设 `config.controlPgUrl` 时注入 `EC_CLINICAL_PG_URL`；**含口令（userinfo 带 `:`）直接拒绝**，敏感连接串请走 env/EnvFile；与 deployment 值冲突时 fail-closed |
| `-ControlPort <int>` | `3096` | 控制面端口（1..65535）；`-Stop`/`-Status` 的端口参数只影响预期组件展示，不限制 state 遍历 |
| `-WebPort <int>` | `3095` | 工作台端口（1..65535） |
| `-DryRun` | 关 | 只读预检：不写日志/state/锁、不起子进程、不建库/写库；对 state 登记的 web 复用只读 token/ACL 复核（失败报错，不重新限权） |
| `-Status` | 关 | 只读健康表格：展示 state 全部条目 + 当前参数预期组件；全健康退出码 0，否则 1；不输出 token |
| `-Stop` | 关 | 遍历 state 全部条目（跨端口），逐条校验 PID+启动时间+命令行后停止并清理条目；无法校验的保留并提示 |
| `-NoModels` | 关 | 不启动/不检查 8817、8080 |
| `-NoDeid` | 关 | 不启动/不检查 8818 |
| `-NoBridge` | 关 | 兼容 no-op（本脚本不启动旧桥接） |
| `-NoBrowser`（别名 `-NoOpen`） | 关 | 不自动打开浏览器 |
| `-TimeoutSeconds <int>` | `240` | 单组件就绪等待秒数（默认覆盖 Web 冷启动 2–3 分钟） |

## 4. 环境变量

脚本侧解析优先级：**命令行显式（仅非敏感）> 进程 env（绝不覆盖）> `-EnvFile`（只补未设）> 非敏感缺省**。敏感项（连接串口令、token、API key）只从进程 env 或 EnvFile 读取；脚本不打印敏感变量值（口令/token/连接串），只打印非敏感路径与目标库 `host:port/db`（不含口令），也不展开 `$`、不做 eval。**相对路径（`-EnvFile`/`-Deployment`/`-Store`/`DSH_HOME`/`START_PLATFORM_WEB_HOME`/`START_PLATFORM_NODE`/模型与脱敏路径等）统一按仓库根解析，不依赖调用方 cwd。**

**数据库生效 URL 与平台同源**（预检校验与子进程注入均按此）：
- 生效控制库 URL = `deployment.config.controlPgUrl` ?? `EC_CLINICAL_PG_URL`（`config.ts:1222`）。deployment 显式配置优先于 env/EnvFile/`-DbUrl`；若用户 `-DbUrl`、进程 env 或 EnvFile 与 deployment 值不一致，启动前 fail-closed 并说明实际生效方。
- 生效知识库 URL = `deployment.config.knowledgePgUrl` ?? `KNOWLEDGE_PG_URL` ?? `EC_CLINICAL_PG_URL` ?? `DATABASE_URL`（`bootstrap.ts:336`；`platform-knowledge pg/store-target.ts:39`、`pg-store-options.ts:25`）。与 deployment 值冲突同样 fail-closed；local 回环校验覆盖含 `DATABASE_URL` 回落的生效知识库 URL。
- local 模式对**生效**控制库与生效知识库做回环白名单校验（`127.0.0.1`/`localhost`/`::1`，含 `[::1]`）；拒绝 host/hostaddr/options/service/passfile/dbname/user/password/port 等覆盖类 query 参数。

| 变量 | 必填 | 缺省 | 敏感 | 消费方 | local / prod 差异 |
| --- | --- | --- | --- | --- | --- |
| `EC_CLINICAL_PG_URL` | 是（deployment 未设 controlPgUrl 时） | 无（缺失报 `CONTROL_STORE_PG_REQUIRED`） | 是 | 控制面控制存储 | local 生效值必须回环；prod 指向真实库 |
| `KNOWLEDGE_PG_URL` | 否 | 回落 `EC_CLINICAL_PG_URL` | 是 | 知识库 PG 基址 | local 同受回环白名单限制 |
| `PLATFORM_DEV_ACCOUNT` / `PLATFORM_DEV_PRINCIPAL` | local 自动设 | `dev:admin` | 否 | 控制面 local-operator 开发替身 | local 白名单：`dev:admin`、`dev:publisher`、`dev:reviewer`、`dev:qa`、`dev:qc`、`dev:pilot`、`dev:employee`、`dev:legal`、`dev:supply`（及对应 role 名）；prod 拒绝 |
| `PLATFORM_WORKBENCH_DEPLOYMENT` | prod 是 | 无 | 否 | 控制面部署配置 | prod 必填且校验 `config.identity.mode=enterprise`、`identity.audience/idpUrl/revocationUrl`、`requireReleaseApproval=true`、`knowledgeScope.mode=enterprise`/`orgId`、token 为 `env:VAR` |
| `DSH_HOME` | 否 | `<root>/.runtime/dsh-home` | 否 | 控制面/默认 DSH 目录（绝对化） | 两 profile 相同；Web 不使用它 |
| `START_PLATFORM_WEB_HOME` | 否 | `<root>/.runtime/nw-platform-web` | 否 | Web 子进程的 `DSH_HOME`（绝对化） | 隔离端口运行时需独立 Web home（见 §9） |
| `START_PLATFORM_STORE` | 否 | 平台实际控制存储 | 否 | 与 `-Store` 等价 | 见下方说明 |
| `START_PLATFORM_NODE` | 否 | `PATH` 中 `node` | 否 | 控制面/Web/脱敏启动器 | 建议显式绝对路径；相对路径按仓库根解析 |
| `MODEL_8817_START_CMD` | `-NoModels` 外需拉起时必填 | 无 | 否 | 8817 模型启动脚本（`cmd /c <cmd> fast`） | 路径不存在预检报变量名 |
| `MODEL_8817_WORKDIR` | 否 | 脚本所在目录 | 否 | 8817 工作目录 | — |
| `MODEL_8817_PID_FILE` | 否 | 无 | 否 | 启动前清理的 pid 文件 | — |
| `DOC_MODEL_EXE` | `-NoModels` 外需拉起时必填 | 无 | 否 | 8080 `llama-server` 可执行文件 | — |
| `DOC_MODEL_GGUF` | `-NoModels` 外需拉起时必填 | 无 | 否 | 8080 模型文件 | — |
| `DOC_MODEL_WORKDIR` | 否 | 可执行文件所在目录 | 否 | 8080 工作目录 | — |
| `DEID_UI_ENTRY` | `-NoDeid` 外需拉起时必填 | 无 | 否 | 8818 脱敏工作台入口 `ui.mjs` | — |
| `DEID_WORKDIR` | 否 | 入口所在目录 | 否 | 8818 工作目录 | — |
| `EC_CLINICAL_MEMBERSHIP_DIRECTORY` | prod 必填 | 无 | 否 | 控制面企业成员目录 | prod 禁止 http(s) 地址，文件必须存在 |
| `DSH_KNOWLEDGE_HTTP_TOKEN` / `DSH_KNOWLEDGE_SERVICE_TOKEN` / `DSH_KNOWLEDGE_VALIDATOR_TOKEN` 及 deployment 中任意自定义 `env:VAR` 引用 | 由 deployment `env:VAR` 引用决定 | 无 | 是 | 知识服务/自定义服务凭据（控制面与 Web 注入） | deployment 里必须写 `env:VAR`，禁止明文 token；引用集合从 deployment 递归计算，控制面与 Web 均注入，模型/脱敏移除 |
| `EC_KNOWLEDGE_INSTANCE_ORG_ID` | prod 由部署/知识服务要求 | 无 | 否 | 知识 PG 实例机构归属（`pg-knowledge-store.ts` / `pg/store/instance-org.ts`） | 设置时注入控制面与 Web；模型/脱敏移除 |
| `KNOWLEDGE_PG_DB_MAP` | 否 | 无 | 否 | 知识库库名映射（`pg/store-target.ts`） | 设置时注入控制面与 Web；模型/脱敏移除 |
| `DATABASE_URL` | 否 | 无 | 是 | 知识 PG 目标回退（`pg/store-target.ts`） | 仅在更高优先级知识 URL（deployment.knowledgePgUrl / `KNOWLEDGE_PG_URL` / `EC_CLINICAL_PG_URL`）均未设、即它是生效知识库来源时注入控制面与 Web；否则不注入并从子进程移除；模型/脱敏始终移除 |
| `DSH_DEVELOPMENT_DOUBLE` | 否 | 无 | 否 | 执行器开发替身豁免 | prod 出现即拒绝 |
| `NODE_ENV` | 否 | local 不设 | 否 | 生产判定（控制面/Web/知识面） | prod 由脚本为**所有组件**（控制面/Web/模型/脱敏）注入 `production`，prod 预检遇非 `production` 拒绝；local 遇 `production` 冲突退出 |
| `CODING_API_KEY` / `ALIYUN_API_KEY` / `ZAI_CODING_CN_API_KEY` / `WM_BRIDGE_API_KEY` / `WM_GATEWAY_API_KEY` | 否 | 无 | 是 | Run/Web 模型与桥接凭据 | 启动不强制，按需放 env/EnvFile；仅注入控制面与 Web |
| `DSH_NO_PROGRESS_*` | 否 | 无 | 否 | Run 进度放宽参数 | 可选；仅注入控制面与 Web |

**关于 `-Store` / `START_PLATFORM_STORE`**：控制面实际 PG 库由 `openControlStore` 按 `deployment.config.storePath`（相对 `DSH_HOME`）或 `<DSH_HOME>/platform/control.sqlite` 派生（`ecctlx_<sha256(absPath)[:24]>`）；api-cli 的 `--store` 仅影响展示行。脚本按平台实际规则计算目标库并在 DryRun/启动行打印 `host:port/db`（仅显式端口才打印端口，IPv6 保持 `[..]:port`，与平台 `url.host` 同源，不含口令），启动后还会按本次日志偏移比对控制面 `Workbench ready ... (store: host:port/db)` 行。传入与平台实际不一致的 `-Store` 会 fail-closed 报错。

**子进程最小环境注入**：脚本不把 EnvFile 键写入本进程环境。控制面只注入控制库/知识库 URL、deployment 引用的全部 `env:VAR` 凭据（含自定义 token）、`EC_KNOWLEDGE_INSTANCE_ORG_ID`、`KNOWLEDGE_PG_DB_MAP`、`DATABASE_URL`（仅当其为生效知识库来源）、开发替身账号（local）、成员目录（prod）、`NODE_ENV=production`（prod）与 Run 凭据/进度键；Web 注入 `DSH_HOME=START_PLATFORM_WEB_HOME`、控制面 URL、PG/知识 URL、deployment 引用的全部 `env:VAR` 凭据、`EC_KNOWLEDGE_INSTANCE_ORG_ID`、`KNOWLEDGE_PG_DB_MAP`、`DATABASE_URL`（仅当其为生效知识库来源）、`NODE_ENV=production`（prod）与 Run 凭据；模型/文档问答/脱敏工作台不注入任何敏感键，并在启动前从继承环境移除 PG 口令、`DATABASE_URL`、知识/自定义 token、API key 等敏感键（启动行只打印注入键名、`NODE_ENV` 等非敏感值与移除键名，不打印敏感值）。

## 5. `-EnvFile` 与模板

- 模板：`scripts/start-platform.env.example`（只有占位符与说明）。复制为 `.runtime/start-platform.env`（未跟踪、已 gitignore）或通过 `-EnvFile` 指定。
- 解析规则：逐行；去 BOM/CRLF；支持 `export ` 前缀与成对单/双引号；行内 `#` 仅在引号外且前有空白时剥离；按首个 `=` 切分；保留非 ASCII；不做 `$` 展开与 eval；**重复键、空值、引号不成对、显式 `-EnvFile` 缺失均 fail-closed**（默认 `.runtime/start-platform.env` 不存在时仅使用进程 env 与参数，不报错）。
- 进程已有同名 env 时绝不覆盖；脚本只输出键数量与键名，不输出敏感值。

## 6. 启动命令

本地（依赖 `.runtime/start-platform.env`）：

```powershell
# 只读预检（不写任何文件、不起子进程）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/start-all-services.ps1 -Profile local -DryRun -NoBrowser

# 一键启动（默认 3096/3095 + 模型/脱敏；默认超时 240s）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/start-all-services.ps1 -Profile local -NoBrowser

# 指定 env 文件；跳过模型/脱敏
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/start-all-services.ps1 -Profile local -EnvFile .runtime/start-platform.env -NoModels -NoDeid
```

生产（真实库；敏感值放 env/EnvFile，不放命令行）：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/start-all-services.ps1 -Profile prod `
  -EnvFile <prod.env> -Deployment <deployment.json> -NoBrowser
```

prod 要求：`deployment` 中 `config.identity.mode=enterprise`、`config.identity.audience/idpUrl/revocationUrl`、`config.requireReleaseApproval=true`、`config.knowledgeScope.mode=enterprise` 与 `orgId`、知识 token 以 `env:VAR` 声明；环境变量 `EC_CLINICAL_MEMBERSHIP_DIRECTORY` 指向成员目录文件；不得设置 `PLATFORM_DEV_ACCOUNT`/`PLATFORM_DEV_PRINCIPAL`/`DSH_DEVELOPMENT_DOUBLE`；不得使用 `--seed`。缺项一次列出全部字段/变量名后 `exit 1`。控制库 URL 建议由 `EC_CLINICAL_PG_URL` 或 deployment `config.controlPgUrl` 提供；`-DbUrl` 仅接受无口令 URL。

## 7. 健康验证

```powershell
# 控制面：期望 200 且 {"ok":true}
curl.exe -s http://127.0.0.1:3096/health
# 工作台：期望 200 或 401（token 不打印）
curl.exe -s -o NUL -w "%{http_code}" http://127.0.0.1:3095/
# 模型
curl.exe -s http://127.0.0.1:8817/health
curl.exe -s http://127.0.0.1:8080/health
# 脱敏工作台：期望有 HTTP 响应
curl.exe -s -o NUL -w "%{http_code}" http://127.0.0.1:8818/
```

Web 登录 token 写入独立受限文件 `.runtime/start-platform/web-<WebPort>.token`（创建即限权为当前用户，旧文件启动前删除，仅接受本次启动后非空新文件），日志行内 `token=...` 已脱敏为 `token=***`；token 值不进入 stdout/stderr/日志，也不由 `-Status` 输出。

## 8. `-Status` 与 `-Stop`

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/start-all-services.ps1 -Status
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/start-all-services.ps1 -Stop
```

- `-Status`：只读表格，展示 state 内**全部条目** + 当前参数预期组件（组件/端口/来源 managed|external/ PID / 健康），全健康 `exit 0`，否则 `exit 1`；不输出 token。
- `-Stop`：遍历 state 内**全部条目**（跨端口，不受 `-ControlPort`/`-WebPort`/`-NoModels`/`-NoDeid` 限制），按 state 涉及的控制面端口加 `-ControlPort` 逐一获取启动锁互斥，逐条校验 PID 存活、启动时间与命令行哈希；校验通过则停止进程树并清理对应条目；已退出/PID 复用则清理条目；无法校验（含缺 pid、命令行不可用/不匹配）的条目保留并提示，整体 `exit 1`。
- state 文件损坏或格式非法时 `-Status`/`-Stop`/启动均告警并 `exit 1`，不静默当作空 state。

## 9. 幂等、互斥与故障排查

- **幂等**：state 登记 PID 存活 + 命令行哈希匹配 + 健康检查通过 → `[skip]`，不杀不重启；第二次运行 PID 不变。Web 在 skip 前复核 token 文件（存在、非空、mtime 属该次启动、ACL 仅当前用户 Allow；ACL 不满足时先 reset+重新限权，仍失败则不 skip 并 `exit 1`）；`-DryRun` 对 state 登记的 web 做同一只读复核（不重新限权）。
- **互斥锁**：`.runtime/start-platform/lock-<ControlPort>.lock`（临时文件+原子移动发布；持有者 PID/启动时间/命令行哈希）；第二实例、锁文件无法校验或无法读取当前进程命令行时按忙/拒绝处理并 `exit 1`；仅当持有者 PID 不存在或启动时间不匹配时回收陈旧锁；`-Stop` 按 state 涉及的控制面端口加 `-ControlPort` 取锁；`-DryRun` 不加锁。
- **state**：`.runtime/start-platform/state.json` 记录组件名/类型/端口/PID/启动时间/命令行摘要（脱敏）/profile/目标库/日志路径/token 文件/注入环境键名。
- **部分失败**：已启动组件不停止，最终 `exit 1`，输出失败项、日志目录与 err/out 日志尾部（已脱敏）。
- **3096 未监听**：先看 `.runtime/start-platform/logs/control-<ControlPort>.err.log`（stdout/stderr 分开写、append 不覆盖；脱敏）。常见原因：`CONTROL_STORE_PG_REQUIRED`、`WRITER_LEASE_HELD`（同库已有写者）、`local-operator 入口需要显式开发账号`、`config.identity`/`requireReleaseApproval` 缺项（prod）、生效 URL 与 deployment 冲突。
- **Web 未就绪**：看 `logs/web-<WebPort>.err.log`。若同机 3095 已在运行，其知识 HTTP 端口（profile 中固定）被占用会导致 `EADDRINUSE`；隔离端口运行需独立 `START_PLATFORM_WEB_HOME`（profile 中改独立知识端口）。默认 `-TimeoutSeconds 240` 覆盖冷启动；必要时再调大。
- **端口被占用**：`[dry-run]` 仅提示占用 PID/进程名并仍 `exit 0`；真实启动遇非本脚本进程占用则 `exit 1`（不 kill）。本脚本管理的进程健康时自动 skip。
- **隔离端口运行**：同机已有 3096 在运行时，其控制库持有 PG 写者租约；隔离端口的控制面需使用独立控制存储（例如独立 deployment 副本的 `config.storePath`），否则会因 `WRITER_LEASE_HELD` 启动失败。

## 10. 安全与凭据卫生

- 仓库内只保留 `scripts/start-platform.env.example` 占位符；真实口令/token/密钥只放未跟踪的 `.runtime/start-platform.env` 或进程 env，禁止提交。
- 不打印任何连接串/口令/token；日志与错误尾部经脱敏（`token=***`、URL 用户信息 `***`、`password/secret/api_key` 等）。
- `-DbUrl` 含口令（userinfo 带 `:`）直接拒绝；敏感值只能走 env/EnvFile。
- 子进程按组件最小环境注入；模型/文档问答/脱敏工作台不继承 PG 口令与敏感键。
- Web token 文件创建即限权为当前用户（仅当前用户 Allow 项，无其他 ACE/拒绝项）；旧 token 文件启动前删除；skip 前复核 token/ACL，失败仅报错并 `exit 1`（不回收运行中进程，需人工 `-Stop`）；启动期 token 不可用/ACL 失败才回收该组件进程并清理 state 条目；停止后可按需删除。
- 生产部署 token 必须是 `env:VAR` secretRef；拒绝明文、拒绝开发替身账号与 `DSH_DEVELOPMENT_DOUBLE`。
- 脚本不读取旧 `.runtime/*.ps1`，不自动注入任何硬编码凭据。

## 11. 非目标

- 不做进程守护/自动重启（由既有守护或人工处理）。
- 不停止、不接管非本脚本启动的进程。
- 不启动旧 WorkMate 桥接；不执行安装、构建、迁移、PG 建库/清理。
- 不生成或轮换凭据；不修改 `upstream/`。
