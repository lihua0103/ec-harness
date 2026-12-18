# 05　开发、变更和复验操作手册

2026-12-17　工程复核版　适用本次候选源码，供开发、运维和独立 QA 复算。批准状态、测试原始记录及未关闭事项以 [稽查索引](00-Index.md) 指向的同批材料为准。本手册不含代签。文中数量是验收判据，实际结果须从本轮日志读取。

## 1　锁定候选与准备依赖

在隔离工作副本的仓库根执行。记录候选包原始 SHA-256、解包工具、源码提交或文件清单、执行人、机器标识、时区、开始结束时间、命令及退出码。只使用获准的合成或脱敏夹具。保留原包和旧回执，将构建、演练输出及复算结果放到独立批次。

1. 核对 `evidence/wp-01/upstream-pin.json`。上游目录 `upstream/deepseek-harness-git` 应由受控构建环境提供，版本 `0.3.0-rc.1`，提交 `bb6cdc38265d7e445b9ae6e18ff025cc918a9b87`。带入同提交、可核对摘要的宿主库和 Web 构建件。只读核对，禁止在此工作副本改上游或用空目录顶替。缺少真实 checkout、Git 元数据、link 目标或构建件时，记录未满足的检查。
2. 逐包核对 `engines.node` 和受控工具链。13 个包和独立前端要求 `^24.22.3 || >=26.13.1`。`.nvmrc` 写入的 24.9.0 只达到聚合脚本预检下限，不能直接用作构建基线。本轮工程复现使用 Node 24.24.0、pnpm 11.28.5 和 PostgreSQL 17.12。记录实际版本、二进制摘要和包源。准备已批准的依赖缓存。仓根没有统一安装入口。
3. 先审阅 16 步构建计划，区分上游两个步骤、本仓 13 个包和独立前端。下面的 Bash 片段只构建本仓，依赖已准备好的上游。若隔离环境缺可执行依赖，核查锁文件和构建来源，禁止临时升级版本或绕过校验。

```bash
set -euo pipefail
node --version
pnpm --version
git -C upstream/deepseek-harness-git rev-parse HEAD
git -C upstream/deepseek-harness-git status --porcelain
node scripts/check-upstream-readonly.mjs
node scripts/assert-clean-upstream.cjs
node scripts/rebuild-all.mjs --plan

units=(packages/platform-runtime packages/platform-identity packages/platform-workbook
       packages/platform-viz packages/plugin-client-common packages/platform-knowledge
       packages/platform-control packages/platform-workbench plugins/dm-dvp
       plugins/dm-listing plugins/dm-participants plugins/dm-viz plugins/edc-build)
for p in "${units[@]}" apps/enterprise-workbench
do
  (cd "$p" && pnpm install --frozen-lockfile --ignore-scripts)
done
for p in "${units[@]}"
do
  (cd "$p" && npm run build && pnpm exec tsc --noEmit)
done
(cd apps/enterprise-workbench && npm run build)
node scripts/check-development-standard.mjs
node scripts/verify-knowledge-coverage.mjs --release
```

## 2　代码职责和变更约束

| 目录 | 入口与开发边界 | 回归检查 |
| --- | --- | --- |
| `packages/platform-control` | 项目授权、应用版本、Work / Run、场景准入、知识绑定、重试和审计 | 拒绝时不得新建 Run、输入基线或占用幂等键。重试核准场景与绑定请求一致 |
| `packages/platform-knowledge` | 候选经验、版本、验证、发布、撤回和审计链 | 同机构异项目隔离，异机构拒绝，重放幂等，撤销后不得继续使用失效知识 |
| `packages/platform-identity`、`platform-runtime` | 主体与权限上下文、宿主运行边界 | 不得把请求正文中的角色、机构、工具名作为授权依据 |
| `platform-workbook`、`platform-viz`、`plugin-client-common` | 工作簿、图表及插件公共客户端 | 保持包边界，五插件间禁止源码互引 |
| `plugins/dm-dvp`、`dm-listing`、`dm-participants`、`dm-viz`、`edc-build` | 各自的应用描述、工具、权限及知识清单 | 同步 `application.json`、`cordis.patch.yml`、`knowledge/manifest.json` 和正反例，核对五个 DSH 引擎声明 |
| `packages/platform-workbench`、`apps/enterprise-workbench` | 宿主工作台对接和独立前端 | 分开记录构建、接口和真实浏览器验证结果 |
| `scripts`、`fixtures`、`evidence` | 门禁、固定样例和可追溯记录 | 用独立输出目录，禁止复用旧回执冒充本轮实测 |

### 场景建议与真实准入

- 控制包接口与合成样例见源码 `packages/platform-control/CLINICAL-INTENT.md`。创建前预判使用只读入口 `createClinicalIntentService(host).predict({ projectId, text })`。宿主将已认证主体绑定到 `authorize`，每次调用重新取得可见应用和同项目工件，禁止从自由文本补写授权。可选推理函数只接收信号、工件类型和取消信号，返回仅含 `label` 的对象。输入、声明、证据和模型结论发生冲突时检查 `reason` 和澄清问题。`CLARIFY`、`HOLD`、`OUT_OF_SCOPE` 均不得派发。
- 既有 Run 可用 `createRunClinicalIntentService(control, principal, runId, options)`。核对 Run、Work、项目、应用和发布摘要，读取可信工件清单。结果固定 `readOnly=true`、`canDispatch=false`。`reason` 为局部枚举，调用未增加 HTTP 路由或数据库写入。摘要只能校验相同输入，不能恢复原文。复演还需受控保管脱敏输入、权限快照、工件清单、场景版本、推理版本和返回值。
- 实际创建与重试仍经控制服务。多候选返回 `SCENARIO_CLARIFICATION_REQUIRED`（HTTP 400），调用方澄清后提交同应用的有效场景。禁止按登记顺序、请求正文或模型建议直接挑选。检查拒绝审计不泄露原始目标。角色建议与独立 QC 提示不赋予审批权。项目纠正须另走授权、去标识、验证、复核和发布流程。
- 调整错误码时同步 `docs/ARCH-G0-DECISION-REGISTER-20261204.md` 第 3 节、映射、拒绝测试及处置。变更需求和计划时保留旧版及差异，先核正文和附录语义，再在修订副本运行 `node scripts/plan-ledger.mjs build`。逐条核查 208 个槽位及改变的摘要。错误码重建用 `node scripts/reason-code-register.mjs build`。重建索引不会补齐签批或缺少的执行证据。

## 3　开发者快速复验

```bash
node scripts/check-development-standard.mjs
node scripts/verify-doc-generations.mjs
node scripts/plan-ledger.mjs verify
node scripts/reason-code-register.mjs check
node scripts/direct-scripts-registry.mjs check
node scripts/wp03-registries-check.mjs check
node --test scripts/rc-inputs.test.cjs scripts/linux-pg-drill.test.mjs \
  scripts/clinical-drill-pg.test.mjs scripts/clinical-qc-linux.test.mjs \
  scripts/storage-contract/engineering.test.mjs scripts/storage-contract/judge.test.mjs \
  scripts/verify-process-tree.test.cjs scripts/pg-owned-command.test.cjs
(cd packages/platform-control && node --import tsx --test tests/clinical-intent.test.ts)
```

每次脚本或 TypeScript 改动后重新运行开发规范检查并要求退出 0。台账通过只确认结构及复算一致性。对直连脚本登记检查另留受跟踪文件清单和 Git 状态，避免仅扫描到部分文件。对测试分别记录通过、失败、跳过、取消及总数，跳过用例需保留原因。

## 4　Linux 独立工程演练

使用非 root 测试账号和干净环境，禁用生产配置。不得继承数据库连接、`EC_TEST_PG_RUN`、`CLINICAL_DRILL_*`、`NODE_OPTIONS`、预加载库或外部凭据。`PG_BIN` 指向已核实的真实目录，含 `postgres`、`initdb`、`psql`。允许查看本账号 `/proc` 和绑定回环地址。临时盘启动时至少 1 GiB，演练中低于 512 MiB 或超出启动器 15 分钟租期则中止。

```bash
set -euo pipefail
export PG_BIN="$(dirname "$(realpath "$(command -v postgres)")")"
node scripts/verify-listing-linux.mjs
for mode in selfcheck scenarios knowledge control golden qc-isolation qc upgrade rollback
do
  node scripts/linux-pg-drill.mjs "$mode"
done
```

每个模式使用单独新建的回环 SCRAM 集群。启动器校验进程归属、启动时间、目录身份和 SQL 实例身份。每次保存 stdout、stderr、退出码和 `LINUX_DRILL_OUT` 指向目录内的输出，按 `runId` 关联。`result.json` 要求模式匹配、`engineeringOnly=true`、`officialApproval=false`、`exitCode=0`、`cleaned=true`。缺项、超时、无输出或残留进程均为未通过。批处理首错停止，在新批次定位并重跑，保留失败记录。

| 入口 | 复核要点 |
| --- | --- |
| `verify-listing-linux.mjs` | 独立 D31 换批复演，校验 D13、D31 和实现摘要及允许的路径、加载器差异。核对 65 项及实装套件 9/9 |
| `selfcheck` | 对伪造身份、指向外库、租约与进程错配等负例逐项拒绝 |
| `scenarios` | 固定套件通过真实控制服务和临时控制库验证歧义、声明、拒绝无新增、重试和知识绑定，核对每项 PASS 及末尾计数 |
| `knowledge`、`control` | 固定 `--engineering-pg`，分别只写新 `knowledge.json`、`control.json`。schema 分别为 `dsh.engineering-knowledge-pg/1`、`dsh.engineering-control-pg/1`。核对同轮 `runId`、`engineeringOnly=true`、`productionReady=false`、`passed=true` 及 19、26 条唯一实测 PASS。禁止子集、合成行、GAP、更新参考或改写输出目标 |
| `golden` | 核对 KA15 固定包用例 2/2、零跳过。实际五插件临床盲测需另留材料 |
| `qc-isolation`、`qc` | 前者仅做隔离断言 9/9。后者还核对 15 项工具退出结果、`qc` 目录内报告和阻断项，不得用前者顶替 |
| `upgrade`、`rollback` | 查验知识装配、控制库存储合同、指针副本及恢复证据。回退模式另核对 `contract-before.json` 和 `contract-restored.json`，恢复后重新执行全部 26 条。该演练只覆盖脚本声明的副本与合同 |

若报 `LINUX_DRILL_PG_IDENTITY_REQUIRED`，保留已脱敏现场，停止当前轮，核查目录、数据库进程和租约。若清理无法确认，先由运维确认归属和退出情况，禁止按端口、进程名或目录通配符批量清理。若报 `KNOWLEDGE_PG_MODULE_NOT_FOUND`，核对 `platform-control` 是否已按锁文件安装 `pg`，知识库适配器也依赖该驱动的可解析路径。摘要变化先比对原始输入、锁文件和工具版本，禁止自动刷新参考值消除差异。

## 5　Windows 现场和候选冻结

使用同版本、真实锁定上游、受控 Windows 主机、受支持的 Node、可核验进程树的权限、隔离 PostgreSQL 工具 `initdb`、`pg_ctl`、`psql`。项目盘根保留专属非链接目录 `ec-isolated-pg` 及至少 32 GiB 可用空间。先核对前置条件，顺序执行下列命令，每项非零即停止并保存结果。同一时段只允许一份全量门禁或真实浏览器任务运行。

```powershell
node scripts/verify-windows-process-tree.cjs
if ($LASTEXITCODE -ne 0) { throw "Windows process validation incomplete" }
node scripts/verify-all.cjs
if ($LASTEXITCODE -ne 0) { throw "Full verification incomplete" }
```

1. Windows 专项 stdout 为单个 JSON。核对系统、Node、源码 SHA-256、三条名称和状态，必须各一次 PASS，涵盖存活根进程下清理后代、仅终止根进程的反例以及超时整树回收。退出 1 为失败或不完整，2 为环境不支持。Linux 类似用例不能替代该记录。
2. 全量执行不加筛选参数，清除仅跑子集的配置。保留发现清单、执行明细、预检、隔离库清理及真实界面证据。模型网关、跨项目撤权、五插件脱敏盲测及独立 QA 审批单独核验，缺项保持阻断。
3. 由正式流程在新候选副本生成冻结与复验记录。已有同批记录方可执行 `node scripts/freeze-rc-manifest.cjs --verify-digests` 和 `node scripts/rc-reverify.mjs --verify`。按 `scripts/lib/rc-inputs.cjs` 复核 13 个锁、宿主链接、插件清单、源码、构建物、脚本、SQL 与夹具。四包测试计数与 13 包交付范围分开。要求 `dsh.rc-freeze-manifest/3`、`dsh.h04-03.rc-reverify/3`。旧版记录原样留存，禁止改版本号充作新结果。

## 6　受控升级和恢复

按源码 `docs/PRODUCTION-TRUST-20261217.md` 和 `packages/platform-knowledge/pg/bind-instance-org.md` 在获批窗口操作。工程演练无法验证目标库备份的可恢复性。

1. 停止写入和队列消费，清点在途任务，备份双库、发布配置、模型与知识版本、审计链头和恢复所需外部锚点。在隔离副本实际还原并核对摘要后再切换。迁移身份与正式受限运行身份分开。
2. DBA 确认目标实例、版本阶梯和机构。控制库先完成 RLS 策略，再按规程执行 `pg/approval-history.sql`，检查追加历史与安装标记。知识库按 `pg/bind-instance-org.sql` 规程绑定受信机构。机构混杂、身份不符或审批历史缺失时停写调查。不得通过重导旧 ACTIVE 记录恢复授权。
3. 使用受限身份复验项目权限、同机构隔离、撤权、重放、审批冲突、模型准入、知识撤回及恢复。留存迁移前后计数、脱敏查询、独立复核记录和可回退版本。恢复服务前由获授权负责人决定放行。
4. 任一关键核验失败即停止派发，隔离新写入，按批准恢复点成套恢复程序、双库、配置和知识版本。核对审计连续性、已撤销批准、幂等键、在途任务与外部影响，禁止新旧写入端混跑。恢复后重做现场检查并保留偏差处置记录。
