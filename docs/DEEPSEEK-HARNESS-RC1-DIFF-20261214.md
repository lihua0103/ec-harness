# DeepSeek Harness 0.3.0-rc.1 上游差异分析

日期：2026-12-14。对象：`upstream/deepseek-harness-git` 从现行基线 `0.2.3-alpha.4`（`da0d9842…`）到 `dsh-v0.3.0-rc.1`（`bb6cdc38`）的差异与升级可行性。除标注【推断】处外，全部数字与结论取自 2026-12-13 静态实测与本仓文件原文；0.3.0 官方破坏性变更原文缺失，见第 9 节。

## 1. 结论摘要

【事实】升级可行：被 link 的 14 个上游包在 rc.1 检出上 version/exports 齐全；本仓依赖的接缝符号（defineTool、ToolExecution、NativeToolRegistry、ui-slots 五接口）静态核对均在；根 engines 与本机 Node v24.23.0 兼容。

风险点：

1. cordis 版本差是 14 个被 link 包中唯一数值差：上游 4.2.0，本仓三包钉 4.1.0，不对齐会在装配期暴露。
2. 前端 ui-slots 标准化 + JS/样式隔离：alpha.4 轮已发生过工作区接线类修复，rc.1 的隔离表现须隔离真测实证，静态核对覆盖不到。
3. `apps/web/dist` 是被 git 忽略的 vite 产物，漏跑 `build:web` 工作台页面挂不上（alpha.4 已实际踩过）。
4. SDK 验收 overlay 条目校验在 alpha.4 已收紧，rc.1 须整套重跑 SDK 验收，不能沿用旧结论。
5. 正式实例升级涉及知识库 schema 升 16 与四插件重登记，必须先备份并告知用户。

【推断】适配工作量与 alpha.4 那轮相当：声明层改 3 个 package.json 钉版并同步 cordis，重建产物后跑全套门禁/验收/真测，主要耗时在门禁与真测，不在源码改动（九项破坏面中本仓源码零命中五项）。

## 2. 上游事实

【事实】（2026-12-13 实测，工作树干净）

- HEAD：`bb6cdc38`，"Merge pull request #10360 ... worktree-release-dsh-0.3.0-rc.1"，2026-12-12 18:18 +0800。
- tag `dsh-v0.3.0-rc.1` 附注仅 "release(dsh): 0.3.0-rc.1"，无正文。
- 提交范围 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`（alpha.4）..`bb6cdc38`：586 个提交。
- 全仓 diff：3764 files，+156522/−34882；其中 packages+vendor：2882 files，+122436/−28790。

被 link 的 14 个上游包（均实测）：

| 包 | 上游版本 | 上游路径 |
| --- | --- | --- |
| @deepseek-ai/cordis | 4.2.0（本仓锁 4.1.0，唯一数值差） | vendor/cordis |
| @deepseek-ai/dsh-tools | 0.3.0-rc.1 | packages/core/tools |
| @deepseek-ai/dsh-system-prompt | 0.3.0-rc.1 | packages/core/system-prompt |
| @deepseek-ai/dsh-sdk-client | 0.3.0-rc.1 | packages/sdk/client |
| @deepseek-ai/dsh-host-webserver | 0.3.0-rc.1 | packages/host/webserver |
| @deepseek-ai/dsh-api-session-controller | 0.3.0-rc.1 | packages/api/session-controller |
| @deepseek-ai/dsh-client-ui-slots | 0.3.0-rc.1 | packages/client/ui-slots |
| @deepseek-ai/dsh-client-ui-renderer | 0.3.0-rc.1 | packages/client/ui-renderer |
| @deepseek-ai/dsh-client-ui-conversation | 0.3.0-rc.1 | packages/client/ui-conversation |
| @deepseek-ai/dsh-client-ui-workspace | 0.3.0-rc.1 | packages/client/ui-workspace |
| @deepseek-ai/dsh-client-ui-sidebar | 0.3.0-rc.1 | packages/client/ui-sidebar |
| @deepseek-ai/dsh-client-ui-session | 0.3.0-rc.1 | packages/client/ui-session |
| @deepseek-ai/dsh-client-ui-primitives | 0.3.0-rc.1 | packages/client/ui-primitives |
| @deepseek-ai/dsh-client-ui-layout | 0.3.0-rc.1 | packages/client/ui-layout |

## 3. 本仓现状

【事实】钉版原文（peerDependencies）与 link：

- `packages/platform-control/package.json:27-29`：cordis `4.1.0`、dsh-tools `0.2.3-alpha.4`、dsh-sdk-client `0.2.3-alpha.4`；devDependencies `:34-38` 四条 link 进 `upstream/deepseek-harness-git`（sdk/client、vendor/cordis、core/tools、core/system-prompt）。
- `packages/platform-knowledge/package.json:60-63`：cordis `4.1.0`、dsh-tools `0.2.3-alpha.4`；devDependencies link vendor/cordis 与 core/tools。
- `packages/platform-workbench/package.json:37-40`：cordis `4.1.0`、dsh-host-webserver `0.2.3-alpha.4`；devDependencies `:44-59` 以 link 条目起 overrides 作用，共 10 个 dsh 包：7 个 ui（slots/renderer/conversation/workspace/sidebar/session/primitives，:44-50）、api-session-controller（:51）、host-webserver（:58）、ui-layout（:59）。

【事实】cordis 数值差：上游 vendor/cordis 实测 4.2.0，本仓三包 peerDependencies 均钉 4.1.0；13 个 dsh-* 上游均为 0.3.0-rc.1（本仓钉 0.2.3-alpha.4）。cordis 是唯一版本数值差。

## 4. 破坏面与本仓命中

九项逐条。破坏面条目取自官方 changelog 引用的静态核对（2026-12-13）；0.3.0 专属变更原文缺失，见第 9 节。

| # | 破坏面条目 | 本仓命中 | 证据 |
| --- | --- | --- | --- |
| 1 | Node 最低 `^24.22.3 \|\| >=26.13.1` | 已对齐 | 本仓三包 engines 已是同一声明（platform-control:15、platform-knowledge:52、platform-workbench:29）；本机 Node v24.23.0 满足 |
| 2 | Cordis 4.0.0-rc.12+ | 命中（唯一数值差） | 上游 4.2.0，本仓钉 4.1.0（三包 peerDependencies） |
| 3 | agent-loop 工厂移除 | 零命中 | 本仓对该 API 零命中（2026-12-13 静态核对） |
| 4 | Session.create 弃用 | 零命中 | 本仓对 Session.create 零命中（同上） |
| 5 | 工具扩展改 Native/PTC 注册表 | PTC 零命中；Native 已接入 | 本仓对 PTC 零命中；测试装配已用 `ctx.tools.setRoot(new NativeToolRegistry())`（alpha.4 教训，UPSTREAM-BASELINE.md「源码层兼容修复」第 2 条） |
| 6 | 文件编辑改 apply_patch | 零命中 | 本仓对 apply_patch 零命中；overlay `tool-fs` 已带 `applyPatch: false`（alpha.4 声明层改动） |
| 7 | worktree 接口改 enter/exit_worktree | 零命中 | 本仓对 worktree 接口零命中（2026-12-13 静态核对） |
| 8 | 前端 ui-slots 标准化 + JS/样式隔离 | 待核（须真测） | 静态层 5 个 declare module 接口在（见第 5 节）；隔离表现静态核对覆盖不到，须隔离真测实证 |
| 9 | 移除 dsh-client-ui-rewind | 不命中 | 本仓 14 个被 link 包清单不含 rewind |

## 5. 接缝核对

【事实】（2026-12-13 静态核对，rc.1 检出）

- `defineTool`：packages/core/tools/src/schema.ts:559 在。
- `ToolExecution`：contracts.ts:311 在。
- `NativeToolRegistry`：native-registry.ts:12 在。
- ui-slots：5 个 declare module 接口在。
- 根 engines：与本机 Node v24.23.0 兼容。
- 子路径 exports 实测：`./pipeline` 在 dsh-tools；`./client` 在 dsh-api-session-controller 与 dsh-client-ui-slots；dsh-sdk-client 仅 `.` 与 `./package.json`。
- 13 个 dsh 包 version/exports 齐。

## 6. 适配工作清单

按步骤（1-5 取自 docs/UPSTREAM-BASELINE.md「升级步骤清单」与既有教训）：

1. 声明层：platform-control / platform-knowledge / platform-workbench 三包 peerDependencies 钉版改 `0.3.0-rc.1`，cordis 三处 `4.1.0`→`4.2.0` 对齐。
2. 清 rc 版遗留 `lib/` 产物，须连 `*.tsbuildinfo` 一起清。
3. 上游产物：`pnpm run build:lib`；`pnpm run build:web` 重建 `apps/web/dist`——该目录被 git 忽略，不重建工作台页面挂不上，易漏，必须做。
4. 依赖：pnpm `11.28.5` 重装，命令行带 `--store-dir 'D:\.pnpm-store\v11-fresh'`（只有命令行形式生效）。
5. 本仓各单元重建 lib（7 个平台包、4 个插件）。
6. 全量门禁 verify-all。
7. SDK 验收套件（真实宿主 + 真实模型）整套重跑。
8. 隔离真测（真实启动 + 浏览器场景，验证 ui-slots 隔离与页面挂载）。
9. 冻结清单/SBOM 重生成。
10. 文档回填：UPSTREAM-BASELINE.md 状态更新为 rc.1。
11. 正式实例切换：先告知用户并备份；知识库 schema 将升 16、四插件须重登记。

## 7. 风险与回退

- 回退：alpha.4 轮已实测走通的六步回退路径（上游检出切回→按锁文件重装→清全部 `lib/` 后 `build:lib`→`build:web`→各单元重建 lib→声明层与源码层兼容改动逐项还原）；rc.5 上 verify-all 26/26（回执 `evidence/wp-01/receipts/eng-01.json`）。升级前照此路径演练即可。
- Node：engines `^24.22.3 || >=26.13.1`，低于该范围的环境不能跑；本机 v24.23.0 满足。
- 知识库 schema 升 16：正式实例升级前备份为硬前置。
- 四插件重登记：钉版与 `engines.dsh` 同步后须重新登记。
- sdk/client 子路径注意：其 exports 仅 `.` 与 `./package.json`，引用 `./client` 等子路径会解析失败；会话控制器与插槽子路径分别走 api-session-controller 与 ui-slots。
- 回退同样受 `apps/web/dist` 不进 git 约束：切回旧基线后也必须重跑 `build:web`，否则页面挂不上。

## 8. 证据索引

- git（2026-12-13，upstream/deepseek-harness-git）：`git rev-parse HEAD`＝`bb6cdc38`；工作树干净；tag 附注 "release(dsh): 0.3.0-rc.1"；`da0d9842..bb6cdc38` 586 提交；全仓与 packages+vendor 两档 diff 数字见第 2 节。
- 14 包版本与 exports：逐包 package.json 与 exports 字段实测（2026-12-13）。
- 接缝符号：tools/src/schema.ts:559、contracts.ts:311、native-registry.ts:12；ui-slots declare module ×5。
- 本仓钉版与 link：`packages/platform-control/package.json:27-38`、`packages/platform-knowledge/package.json:60-66`、`packages/platform-workbench/package.json:37-59`。
- 升级步骤与教训：`docs/UPSTREAM-BASELINE.md`「2026-12-09 升级到 0.2.3-alpha.4」一节（升级步骤清单、声明层改动、源码层兼容修复、回退记录、证据索引）。
- 既有回执：`evidence/wp-01/receipts/eng-01.json`（rc.5 verify-all 26/26）、`evidence/wp-01/receipts/eng-08-upgrade-alpha4.json`（alpha.4 首轮 FAIL，exit 1）。

## 9. 未取到项

【事实】0.3.0 破坏性变更原文未取到：上游仓库无 CHANGELOG.md；tag `dsh-v0.3.0-rc.1` 附注仅一句 "release(dsh): 0.3.0-rc.1" 无正文；GitHub API release 查询 404。第 4 节九项来自官方 changelog 引用的静态核对，不是 0.3.0 专属变更清单。

【推断】后续获取建议：查上游 `docs/upgrade-guide/` 是否新增 v0.3.0 篇（alpha.4 时最高只到 v0.2.3-alpha.3）；读 PR #10360（merge 提交 `bb6cdc38`）的标题与描述；或在升级分支上以门禁 + SDK 验收 + 隔离真测实证兜底。
