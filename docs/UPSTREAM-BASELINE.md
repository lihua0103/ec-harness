# DeepSeek Harness 上游基线调查

## 2026-12-17 现行候选基线

[上游锁定记录](../evidence/wp-01/upstream-pin.json) 指定 `upstream/deepseek-harness-git`，Git 提交为 `bb6cdc38265d7e445b9ae6e18ff025cc918a9b87`，DSH 为 `0.3.0-rc.1`。这是预发布版本。构建前应在该目录核验 `git rev-parse HEAD` 和 `git status --porcelain`，确认提交一致、工作树干净。根包 `@deepseek-ai/dsh-root` 声明 Node.js `^24.22.3 || >=26.13.1`、`pnpm@11.28.5`。源码包未携带该检出时，须单独取得指定提交。

本轮在隔离目录按实际链接逐项核对。8 个包的 24 条宿主 peer 中，`@deepseek-ai/cordis` 对应 `4.2.0`，`@deepseek-ai/dsh-*` 对应 `0.3.0-rc.1`。5 个插件均声明 `engines.dsh = 0.3.0-rc.1`，保留各自业务版本。8 个平台包和 5 个插件分别持有 `pnpm-lock.yaml`，13 份锁均已验证可按冻结锁安装。宿主单例的运行时身份、打包后的加载行为仍需在目标装配核验。

**冻结与复验。** D32 和 H04-03 使用第 3 版清单。摘要和锁检查覆盖 13 包（含 `plugin-client-common`、`edc-build`），并单独绑定工作台应用、启动和部署工具、两库 PG SQL、知识清单和上游锁定记录。保留原四包独立测试、四套夹具和回滚套件计数，全仓聚合项按运行时发现的完整集合判断。候选环境构建后，可用 `node scripts/freeze-rc-manifest.cjs --verify-digests` 只读复算摘要。该命令不重跑测试。旧版清单或缺失构建物将导致复验失败。历史清单须归档保留，新版清单应在独立候选工作区生成。

**放行条件。** 上游锁定与依赖安装只证明构建输入已核对。企业上线仍需对同一候选完成完整门禁、真实宿主与授权项目验收、隔离与恢复演练，由独立 QA 和运维在现场签署。本文不提供签署或生产放行结论。

## 历史调查记录

以下保留自 2026-11-08 起取得和升级上游的调查记录。各节中的安装、构建、测试和回退结论仅适用于对应历史提交。职责说明见[平台架构](ENTERPRISE-PLATFORM-ARCHITECTURE.md)与[ADR-0001](adr/ADR-0001-DEVELOPMENT-AND-KNOWLEDGE-ARCHITECTURE.md)。

## 来源

- 官方仓库：https://github.com/deepseek-ai/deepseek-harness
- GitHub API 主线查询：https://api.github.com/repos/deepseek-ai/deepseek-harness/commits/master
- API 返回 commit：`fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159`
- API 返回提交时间：`2026-11-04T08:40:00Z`
- 固定源码归档候选：https://codeload.github.com/deepseek-ai/deepseek-harness/tar.gz/fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159

以上 commit 由实际 API 响应得到，现已完成本地 checkout 与 Git 对象完整性检查；不代表已完成构建、运行或扩展 API 验证。

## 本次拉取结果

1. `git clone` 官方仓库：连接 GitHub 超时，退出码 128（300031ms）。
2. 浅克隆重试：未取得完成结果，已主动停止，避免持续占用后台任务；如残留目录须先检查，不能直接覆盖或声称有效 checkout。
3. 官方 codeload 地址 HEAD 请求：HTTP 200，归档通道可达。
4. 固定提交归档下载此前被自动安全判定服务不可用阻挡，命令未执行。
5. 后续将会话降至 Manual（逐次确认）权限模式后，命令恢复执行；固定提交的 codeload 通道实际返回 HTTP 200，归档下载已启动，最终结果待下文更新。权限工具报告此前模式为 Bypass，与错误文本的 Auto 描述不一致，因此只记录观察到的结果，不断言内部故障机制。
6. 参考项目 `dsh-clinical-boundary/upstream` 中存在 `archive2.tar.gz`（40,314,465 字节），已有源码 HEAD 为 `b830ec950faba0a46dda564be3e2d854afed94f1`；本次不将它冒充新下载的官方候选提交。

**当前结果：固定提交源码已获取、检出并通过 Git 对象完整性检查。**

此前归档通道的失败记录：

- 首次归档下载收到 5,935,165 字节后因 180 秒上限退出（curl 28）。
- 分段探测返回 HTTP 200 而非 206，不依赖断点续传。
- 长时下载在 682.65 秒收到 14,620,055 字节后连接中断（curl 18）；gzip 完整性检查报 EOFError，未解包。日志中的 `Download complete` 是无条件输出标签，不是成功证据。

实际成功路径与验证结果（2026-11-08）：

- 在新的 `upstream/deepseek-harness-git` 目录中复制参考仓库的 Git 对象（no-hardlinks、no-checkout，不复制其未提交工作区），再从官方 origin 获取固定目标提交并检出。
- `origin`：`https://github.com/deepseek-ai/deepseek-harness.git`。
- `HEAD`：`fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159`，detached HEAD；不是参考仓库的 `b830ec950faba0a46dda564be3e2d854afed94f1`。
- `git fsck --connectivity-only` 与 `git fsck --full` 均成功退出、无报错；`git status --porcelain=v1` 无输出。
- `git ls-files` 统计为 20,665 个受跟踪文件，`git ls-files -d` 为 0，未发现受跟踪文件缺失。
- 当前提交显示为浅历史边界（grafted）；上述检查确认本地现有 Git 对象的完整性与检出状态，不代表取得完整上游历史，也不是签名认证、代码安全审计或运行验收。
- 根 `package.json` 声明版本 `0.2.2-rc.1`、包管理器 `pnpm@11.28.5`、Node.js 要求 `>=24.9.0`；尚未核对本机环境是否满足这些声明。
- 检出时关闭 Git hooks，并使用 `core.symlinks=false`；符号链接以链接目标文本文件形式检出，运行前仍需检查 Windows 兼容性。
- 未安装依赖、执行上游脚本或启动 Harness。失败的归档未作为有效源码使用；本次成功基线由 Git commit 标识，不提供归档摘要。

## 当前架构依据

- 现有设计基于 Context7 的官方仓库文档索引，以及参考项目中少量开发源码与架构说明的只读检查。
- 目标提交现已可供本地核对；已读取根 `AGENTS.md`、根 `package.json` 的版本与环境声明，并抽查 README。不把这些初步检查视为扩展接口验证。

尚未完成：按锁定源码核对架构与真实公开 exports/UI/provider 调用链、依赖和运行环境检查、插件装配及安全测试。在线文档与源码获取成功不能替代这些验证。

## 2026-12-05 复核（唯一化基线）

本节是只读复核，不替代上文 2026-11-08 的取得记录。

- 实际参与构建与联调的 checkout 是 `upstream/deepseek-harness-git`，`git rev-parse HEAD` = `9c2670d3bce5275e0d1610272958121af87787bb`，根 `package.json` 版本 `0.2.2-rc.5`。上文记录的 `fcc0ad46…`（rc.1）已不是当前基线。
- `upstream/deepseek-harness` 是坏检出（只有 `.git`，`git rev-parse HEAD` 失败、残留 `shallow.lock`），**不得**作为基线或构建输入。**2026-12-12 已按用户确认删除**；删除后 `scripts/assert-clean-upstream.cjs` 与 `scripts/check-upstream-readonly.mjs` 均通过（`upstream/` 现只剩 `deepseek-harness-git`）。
- 本仓库插件 `engines.dsh` 统一声明 `0.2.2-rc.5`，与上述 checkout 一致（当时状态，现行声明见文首）。
- 结论：rc.5（`9c2670d3…`）是上一版基线；其后升级记录见下文「2026-12-09 升级到 0.2.3-alpha.4」一节；`fcc0ad46…`（rc.1）仅保留为历史记录。

## 2026-12-09 升级到 0.2.3-alpha.4

本节记录当时基线及本次升级的步骤、兼容修复、验证结果与回退演练；上文 2026-11-08（rc.1）与 2026-12-05（rc.5）记录保留为历史。本节兼作 ENG-05（基线文档与实际一致）与 ENG-08（一次升级演练含回归结果与回退记录）的交付记录。

- 历史基线：`0.2.3-alpha.4`，`git rev-parse HEAD` = `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`，有效检出仍是 `upstream/deepseek-harness-git`；升级全程上游受跟踪改动为 0（PLT-07）。
- 升级前对照：上一版基线 rc.5 `9c2670d3bce5275e0d1610272958121af87787bb`（rc.5 上 verify-all 26/26）。
- alpha.4 没有自己的升级指南（上游最高到 `docs/upgrade-guide/v0.2.3-alpha.3`），以下清单按本轮实际发生顺序记录。
- Node 要求：上游根 `package.json` 声明 `engines.node` 为 `^24.22.3 || >=26.13.1`；本机 Node v24.23.0 满足。
- 包管理器：pnpm `11.28.5`（`packages/platform-workbench` 按其 `.modules.yaml` 记录使用 pnpm `10.7.0`）。
- 包仓：改用 `D:\.pnpm-store\v11-fresh\v11`；旧包仓 `D:\.pnpm-store\v11` 缺 473 个文件对象，不再使用。注意只有命令行 `--store-dir` 能生效。

### 升级步骤清单

1. Node 联接切到 v24.23.0，满足上游根 `engines.node`（`^24.22.3 || >=26.13.1`）。
2. 上游检出切到 alpha.4（`da0d9842…`）；依赖从新包仓安装（`--store-dir D:\.pnpm-store\v11-fresh`）。
3. 清掉 rc.5 遗留的 388 个 `lib/` 产物与 2 个 tsbuildinfo，用上游脚本 `pnpm run build:lib` 重建出 452 个 `lib/`。
4. 11 个单元各自重建 `lib`（7 个平台包、4 个插件）。
5. **重建上游 web 前端产物 `apps/web/dist`：`pnpm run build:web`。易漏，必须做。** 该目录是被 git 忽略的 vite 产物，本轮升级时漏掉，里面还是 2026-11-25 的旧文件，导致真实启动时工作台页面挂不上；补跑该脚本后恢复。以后每次升级这一步必须做。

### 声明层改动

- 本仓库 12 个 `package.json` 的 `engines.node` 统一改为 `^24.22.3 || >=26.13.1`，与上游根声明一致。
- 4 个插件的 `engines.dsh` 与 `@deepseek-ai/dsh-*` peerDependencies 改为 `0.2.3-alpha.4`；插件版本：dm-dvp 0.3.31、dm-listing 0.2.12、dm-participants 0.1.9、dm-viz 0.1.9。
- 3 个脚本与 4 份 overlay 的版本标注同步为 `0.2.3-alpha.4`；overlay 的 `tool-fs` 增加 `applyPatch: false`。

### 源码层兼容修复

全部只改本仓库，上游零改动。逐条按「现象 → 根因 → 改法」记录：

1. **工作台客户端的工作区选择接线**
   - 现象：工作台客户端缺少 `onWorkspaceSelected` 接线与 `uiWorkspace` 注入；alpha.4 的会话内容要求每个出现位置自己处理「工作区选择」。
   - 改法：补 `onWorkspaceSelected` 接线并注入 `uiWorkspace`。
2. **测试装配（SystemPrompt 与工具根注册表）**
   - 现象：首轮全量门禁 2 个包 check failed，共 8 个用例失败。
   - 根因：alpha.4 的 SystemPrompt 需要 sessionProjections 服务链；工具查找需要挂载根注册表。
   - 改法：4 个插件的测试与控制面包 3 个测试文件改为注入 `systemPrompt` 桩并 `ctx.tools.setRoot(new NativeToolRegistry())`。共修 9 个失败用例，未改产品源码。
3. **SDK 验收 overlay 条目缺包名**
   - 现象：「崩溃接管恢复」「截断语义」两个用例失败；第 10 个用例期间验收脚本崩溃。
   - 根因：alpha.4 新增条目校验，条目必须写 `name`；4 份 overlay 里 6 个只有 `id` 的条目不通过校验而未激活，运行时在截断回合后主动退出——正是上述两个用例失败的根因。
   - 改法：6 个条目补上包名；验收脚本另加统一捕获。
4. **dm-viz 工具描述失真**
   - 现象：dm-viz 的工具描述与实际行为不符。
   - 改法：按实际行为改正描述。

### 真实验证结果

**固化用例（verify-all 全量门禁）**

- 首轮在 alpha.4 上：26/28 通过，失败 2 项共 8 个用例（即上面「测试装配」一条）。首轮按 FAIL 如实记入 `evidence/wp-01/receipts/eng-08-upgrade-alpha4.json`（exit 1）。
- 修复后两个包单独复跑通过：控制面 561 例中 560 过、1 跳过；工作台 308 例全过。
- 修复后的全量门禁复跑尚未执行，结果以后续回执为准。

**真实启动（隔离验收环境，合成数据）**

- 首轮页面未挂载（升级步骤清单第 5 步漏建前端产物所致）。
- 用 `pnpm run build:web` 重建后：合成目录下向导五步全部通过；带真实部署的三进程（知识权威、控制面、DSH web）下全部场景通过，无未通过项，浏览器无控制台错误。
- 期间确认两处环境问题（非上游问题）：真测脚本不自己起控制面；全新控制面库必须先设默认发布指针，否则应用目录为空。

**真实运行**

- 升级后第一个平台运行成功发起（201）并被 worker 接起，模型驱动运行约 6 分钟；终态 UNKNOWN，原因码 `EXIT_SCOPE_INSUFFICIENT:WORKER_FINISH_MAX_TOKENS`。
- 两个原因：模型输出撞到目录里 32768 的输出上限；受管模式要求的退出证明在这台开发机上只能到「运行时进程」一级。属既有局限，不是 alpha.4 引入。

**SDK 验收套件（真实宿主 + 真实模型）**

- 首轮 9 个有结论的用例 8 过 1 败，第 10 个用例期间脚本崩溃（根因见上面「SDK 验收 overlay 条目缺包名」）。
- 修复后的全量重跑进行中，结果见后续回执。

### 已知局限

- 真实运行终态 UNKNOWN：受管模式的退出证明在这台开发机只能到「运行时进程」一级，叠加目录 32768 输出上限（见上「真实运行」）。既有局限，与 alpha.4 无关。
- 真测脚本不自己起控制面；全新控制面库需先设默认发布指针，否则应用目录为空。
- alpha.4 无升级指南可循，升级步骤以本节清单为准。

### 回退记录

以下回退路径已验证可行（本轮从 alpha.4 切回 rc.5 时实际走过一遍，复验即 `evidence/wp-01/receipts/eng-01.json` 那次）：

1. 上游检出切回 `9c2670d3bce5275e0d1610272958121af87787bb`。
2. 按锁文件重装依赖（`--store-dir D:\.pnpm-store\v11-fresh`）。
3. 清掉全部 `lib/` 后用 `pnpm run build:lib` 重建。
4. `pnpm run build:web` 重建前端产物。
5. 各单元重建 `lib`。
6. 把声明层与源码层的兼容改动按提交逐项还原（即「声明层改动」「源码层兼容修复」两节所列文件）。

rc.5 上全量门禁 26/26 通过（Node v24.23.0，回执 `evidence/wp-01/receipts/eng-01.json`）。

### 证据索引

- `evidence/wp-01/logs/eng-08-upgrade-alpha4.log`：alpha.4 首轮全量门禁日志（FAIL，`@ec-clinical/platform-control` 与 `@ec-clinical/platform-workbench` check failed）。
- `evidence/wp-01/receipts/eng-08-upgrade-alpha4.json`：alpha.4 首轮门禁回执（FAIL，exit 1，2026-12-09）。
- `evidence/wp-01/receipts/eng-01.json`：rc.5 基线回执，兼本次回退演练复验（PASS，verify-all 26/26）。
- `.runtime/ui-live-verify/` 下各轮真实启动验证产物目录。

## 后续核对

无需重新下载同一目标提交。以现有 checkout 为只读基线，继续核对 README、安全说明、package manifests、公开扩展点及现有能力，记录与本项目架构的差异；在依赖安装或运行前另行确认，不自动运行下载代码。
