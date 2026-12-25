# ec-harness 废弃／无引用产物盘点报告（只读，未删除任何文件）

- 日期：2026-12-25
- 性质：只读盘点。未修改代码、未提交、未触碰 `_原始文件`、未读取或输出任何密钥。
- 盘点对象：分支 `feat/arch-remediation-20261217`
- 路径口径：下文所有路径与行号均相对**该分支的仓库根**（`b61b59f`）。当前工作目录 `ec-harness-ubxipb1h` 不在该分支上，见 §0。

---

## 0. 前置核对：分支与 HEAD 与任务描述不一致（必读）

| 项 | 任务描述 | 实际核实结果 |
|---|---|---|
| 分支 | `feat/arch-remediation-20261217` | 远端**存在**该分支 |
| 远端 tip | `cdd1c19` | **`b61b59fe209e24ab08127e83f855e18f648975b1`**（`git ls-remote --heads origin`）。仓库内不存在 `cdd1c19` 这个对象（`git cat-file -t cdd1c19` 报 Not a valid object name） |
| 本地实际 HEAD | — | `3374f9f55d7484701de1d8bdd686e382ad96bb14`，分支 `trae/agent-a69f76fd1c8aa37b`，与 `origin/feat/data-egress-switch-refactor` 同点 |

后果：当前工作区（134 个文件、3.1MB，只有 `dsh-clinical-data-guard/` + `docs/`）与目标分支（**4088 个受管文件、94MB**，含 `packages/` `plugins/` `apps/` `scripts/` `evidence/`）**不是同一棵树**。`git diff --stat HEAD origin/feat/arch-remediation-20261217` 显示 4218 个文件差异、+1,049,051 / −39,796 行。

处理方式：未切换工作树（避免破坏当前分支、避免把 detached HEAD 留在你的仓库），改用只读 worktree 核查目标分支，核查完已 `git worktree remove` 撤除：

```bash
git fetch origin feat/arch-remediation-20261217:refs/remotes/origin/feat/arch-remediation-20261217
git worktree add --detach /tmp/wt-arch origin/feat/arch-remediation-20261217   # HEAD = b61b59f
# ……盘点……
git worktree remove --force /tmp/wt-arch
```

> **风险提示**：期望值 `cdd1c19` 与实测 `b61b59f` 不一致，说明"远端 tip 已到 cdd1c19"来自另一次推送或另一台机器。**执行清理前必须重新确认目标 commit**，否则会清在错误基线上。
>
> 仓库唯一残留物：`.git` 里多了一个 remote-tracking ref `origin/feat/arch-remediation-20261217`（fetch 产生，无副作用）；`git status` 仅剩本报告所在的未跟踪目录 `reports/`。当前仍在原分支，无 detached HEAD、无提交。

---

## 1. 检索口径

- **引用判定**：以「全仓文本命中」为准，检索域 = `git ls-files` 全集，排除 `.git/`、`docs/clinical-doc`（内嵌上游快照）、`evidence/`（历史证据会污染判定）。逐个候选项用**完整文件名／完整符号名**检索，不用子串。
- **消费链判定**：脚本是否被 `package.json` 的 `scripts`、`scripts/verify-all.cjs` 显式清单、`.github/workflows/verify.yml`、其他脚本或文档引用。
- **门禁事实**（"删除后如何验证"全部依赖这三条）：
  - CI 入口 `.github/workflows/verify.yml` 只跑两件事：`node scripts/check-development-standard.mjs`（+ `--self-test`，行 43/45）与 `node scripts/verify-all.cjs`（行 92/144）。
  - `scripts/verify-all.cjs` 行 99–138 是**显式 36 步清单**，**没有** `scripts/*.test.*` 兜底 glob（行 138 只从清单里取目标）。
  - 包级测试只 glob 各自 `tests/*.test.ts`：`packages/platform-control/scripts/run-tests.mjs` 行 29–31。

---

## 2. A 档｜安全删除（按删除收益从高到低）

### A1. 16 个"从未被执行"的测试脚本 —— 收益最高

文件（均在 `scripts/` 下）：
`clinical-consume-host.test.mjs`、`clinical-knowledge-loop.test.mjs`、`dvp-round-identity.test.mjs`、`dvp-semantic-judge.test.mjs`、`signoff-template.test.mjs`、`plan-ledger.test.mjs`、`isolated-pg.test.cjs`、`isolated-pg-env.test.cjs`、`pg-instance-identity.test.cjs`、`pg-run-budget.test.cjs`、`pg-schema-ops-guard.test.mjs`、`test-temp-dir.test.cjs`、`llm-metering-import.test.mjs`、`llm-metering-proxy.test.mjs`、`worker-policy-regression.test.mjs`、`kcurate-maintenance-20261222.test.mjs`

- **谁引用**：全仓未发现引用。检索方式：对每个完整文件名（含扩展名）做全仓 grep，命中数 0，仅命中文件自身。
- **谁消费**：无。`scripts/verify-all.cjs` 的 36 步清单里没有一条指向它们；CI 不做 glob；包级 `run-tests.mjs` 只扫包内 `tests/*.test.ts`。
- **判定依据**：`scripts/verify-all.cjs` 行 99–138；`.github/workflows/verify.yml` 行 92。
- **风险**：低（删除后执行路径不变）。**认知风险高**——这些文件名暗示在守护「worker 策略、PG 预算、脱敏 metering、签署模板」，实际上自交付起从未跑过一次，属虚假覆盖。
- **建议动作**：删除；若其中确有价值（`worker-policy-regression`、`pg-run-budget`、`pg-schema-ops-guard` 看起来是安全/资源闸门），先登记进 `verify-all.cjs` 再保留。**二选一，别继续挂着。**
- **删除后验证**：`node scripts/verify-all.cjs`（步骤数与失败集合均不变）+ `node scripts/check-development-standard.mjs`（退出码 0）。

### A2. 16 个孤立一次性脚本（全仓零引用，含文档引用）

`build-dev-progress-ledger.cjs`、`build-pg-test-pool.mjs`、`check-dsh-browser.cjs`、`check-dsh-listing.cjs`、`dsh-smoke.mjs`、`dvp-input-directories.ps1`、`ent-07-usage-siem-drill.mjs`、`extract-upstream.py`、`i18n-coverage.mjs`、`idn-03-revocation-drill.mjs`、`inspect-project-metadata.py`、`iso-02-report.mjs`、`knowledge-review-deploy-drill.mjs`、`llm-metering-proxy.mjs`、`trn-05-real-arm-driver.mjs`、`workbench-catalog-inspector.mjs`

- **谁引用**：全仓未发现引用。`scripts/` 顶层 151 个文件中共 32 个零引用，扣除 A1 的 16 个测试后即这 16 个。检索方式：以完整文件名在「代码 + 文档（排除 docs/clinical-doc、evidence）」语料里检索，命中 0。
- **风险**：低。三个 `*drill*`（`idn-03-revocation-drill`、`ent-07-usage-siem-drill`、`knowledge-review-deploy-drill`）若被内控演练要求留证，改为归档。
- **建议动作**：删除（`*drill*` 归档）。
- **删除后验证**：同 A1；另需同步脚本台账（见 C2 的 `scripts/direct-scripts-registry`），否则台账检查会把「清单内消失」判为失败。

### A3. 未被任何代码 import 的依赖声明

| 依赖 | 声明位置（package.json 行号） | 消费方 |
|---|---|---|
| `@deepseek-ai/dsh-system-prompt` | `packages/platform-control` L39、`plugins/dm-dvp` L59、`plugins/dm-listing` L61 | 全仓未发现 import（`grep -rn "dsh-system-prompt" --include=*.ts --include=*.mts` 命中 0） |
| `yauzl` | `plugins/dm-dvp` L43、`plugins/dm-participants` L55、`plugins/dm-viz` L54 | 仅 `plugins/dm-listing/src/archive.ts` L10 使用；这三个包 `src/` 内 0 引用 |
| `fast-xml-parser` | `plugins/dm-dvp` L44、`plugins/dm-participants` L54、`plugins/dm-listing` L44 | 仅 `plugins/edc-build/src/edc/rave/xls.ts` L7、`packages/platform-workbook/src/index.ts` L3 使用；这三个包 0 引用 |

- **额外风险（重要）**：`dsh-system-prompt` 写的是 `link:../../upstream/deepseek-harness-git/packages/core/system-prompt`，而 `upstream/` 被 `.gitignore` 行 16–20 明确排除、磁盘上也不存在 → 这 3 处是**悬空 link**，干净检出后安装依赖会失败或解析到空目录。删依赖顺带修掉一个安装期隐患。
- **判定依据**：逐包 `package.json` 声明 vs 该包 `src/` 全量 import 文本。
- **建议动作**：删除。`dm-viz` 例外（见 B3）。
- **删除后验证**：对应包 `npm run typecheck && npm run build`；`node scripts/verify-applications.mjs`；`node scripts/verify-all.cjs`。

### A4. 提交进仓库的产物与中间件（约 27MB，占仓库 94MB 的 29%）

| 类别 | 量 | 位置 |
|---|---|---|
| 运行日志 `.log` | **175 个 / 11MB** | 主体在 `evidence/arch-refactor-20261216/logs/`、`evidence/arch-refactor-20261216/test-runs/`；另有 `bridge-e2e/devtask-20261126/evidence/node-test*.log` |
| 截图 `.png` | **96 个 / 9.5MB** | `evidence/**`、`gui-test-screenshots/`（4 个 / 540KB）、`docs/**` |
| 压缩包 `.zip` | 5 个 / 1.4MB | `docs/DSH-Platform-Final-2.1.zip`、`docs/REVIEW-PACKAGE-20261208.zip`、`docs/clinical-doc/DSH-2.2-FULL-89-files.zip`、`prototypes/emerald-dsh-ai-platform-v3.zip`、`prototypes/emerald-workbench-prototype.zip` |
| Office 二进制 | 16 个 / 3.0MB | `docs/*.pptx|.docx|.xlsx`，含 `docs/临床数据创新团队 AI 应用进展_backup.pptx`（备份副本） |
| 原型目录 | 3.2MB | `prototypes/`（2 个 zip + html + 原型工程） |

- **谁引用**：压缩包、截图、日志均无代码或 CI 引用（`verify-all.cjs`、`verify.yml` 不读这些路径）。
- **重复项**：`docs/REVIEW-PACKAGE-20261208.zip` 与同目录 `docs/REVIEW-PACKAGE-20261208/` 是同一内容两种形态。
- **风险**：低（不影响构建）。`evidence/` 下的部分需按 B4 归档而非直接删。
- **建议动作**：`*_backup.pptx`、与目录重复的 zip、`prototypes/*.zip` 直接删除；`evidence/` 内日志与截图按 B4 归档。
- **删除后验证**：`git ls-files | grep -ciE '\.(log|zip|png)$'` 计数下降；`node scripts/verify-all.cjs` 通过。

### A5. 机器绑定、跨机必失败的 Windows 启动脚本

| 文件 | 硬编码内容 |
|---|---|
| `scripts/start-all-services.ps1` L13–17 | `D:\project\company\ec-clinical-dsh`、`D:\package\Nvm\nodejs\node.exe`、`D:\package\pwsh\pwsh.exe`、`D:\llm\llama\llama-server.exe`、`D:\llm\Qwen3-4B-Q4_K_M.gguf` |
| 同文件 L47 / L51 / L60 / L85 / L87 | `D:\local-llm\logs\server.pid`、`D:\local-llm\scripts\start_server.cmd`、`D:\local-llm\tools\deid\ui.mjs` |
| `scripts/start-control.ps1` L17 | `D:\package\Nvm\nodejs\node.exe` |
| `scripts/supervise-services.ps1` L9、L55 | `D:\project\company\ec-clinical-dsh`、`D:\package\pwsh\pwsh.exe` |
| `scripts/dvp-input-directories.ps1` L29 | `D:\`（整盘根） |

- **谁引用**：`.claude/skills/start-all-services/SKILL.md` 引用 `start-all-services.ps1` → **不能无条件删**。
- **谁消费**：只有那台开发机。CI 在 `ubuntu-latest` 上跑 `verify.yml`，从不调用这些 `.ps1`。
- **风险**：中（换个机器/换个人即失效，属"已失效的启动脚本"）。
- **建议动作**：参数化（`--root`/环境变量）或删除；`start-all-services.ps1` 必须先改 skill 再动。
- **删除后验证**：`grep -rn "start-all-services\|start-control\|supervise-services" .claude .agents scripts docs` 无悬空引用；`node scripts/verify-all.cjs`。

### A6. 空壳／纯副本文件

- `docs/clinical-doc/附件/DeepSeek-Harness-9c2670d/`（20 个文件内嵌上游 DSH 快照，见 B6，因被索引引用故降级）。
- `docs/临床数据创新团队 AI 应用进展_backup.pptx`（带 `_backup` 后缀的提交物）。
- `docs/REVIEW-PACKAGE-20261208.zip`（与同名目录重复）。

---

## 3. B 档｜需确认（有外部依赖 / 文档引用 / 部署脚本依赖）

### B1. DDL 三源并存 + 生成器脚本已消失（架构级，优先级最高）

| 源 | 规模 | 谁消费 |
|---|---|---|
| `packages/platform-control/pg/control-schema.sql` | 1733 行 / **123 张表** | **运行时**：`packages/platform-control/src/store.ts` L993 读它建库；另被 `scripts/build-pg-test-pool.mjs` L33、`scripts/knowledge-review-deploy-drill.mjs` L51 应用 |
| `packages/platform-control/pg/schema-ladder.sql` | 1860 行 / **125 张表**（与上者 123 张完全重合，另加 `schema_migrations`） | 仅测试/演练：`packages/platform-control/tests/schema-ladder.test.ts`、`tests/pg-create-run-repro.test.ts`、`scripts/lib/trn-05-real/pg-scratch.mjs` |
| `packages/platform-control/src/schema-tables.ts` | 21KB 运行期建表 | **生产代码**：`src/command-outbox-store.ts` L10、`src/wiring/audit-wiring.ts` L12、`src/formation-schema.ts` 等 import |
| knowledge 侧同构 | `knowledge-schema.sql` 836 行/58 表 vs `schema-ladder.sql` 1432 行/65 表（多出 `writer_lease`、`writer_handoffs`、`feedback_inbox`、`knowledge_decision_*`、`knowledge_experience_patterns` 等 8 张） | 同上模式 |

- **生成器已不存在**：`control-schema.sql` L1 与 `knowledge-schema.sql` L1 都写「由 `scripts/pg-schema/emit-pg-ddl.ts` 生成，勿手改」，`packages/platform-control/src/store.ts` L983 注释同样引用；而 `scripts/pg-schema/` 实际只有 `bench-zh-search.mjs`、`zh-bigram.mjs`、`zh-simple-fts.mjs` 三个检索脚本，**`emit-pg-ddl.ts` 全仓未发现**（`git ls-files "*emit-pg-ddl*"` 为空）。这正是"注释提到但已不存在的生成器脚本"，它让"勿手改"的权威源无法复算。
- **谁在兜住它**：`packages/platform-control/tests/pg-schema-parity.test.ts`（L1–20）纯文件扫描，断言 `src` 里每条 `CREATE TABLE` / `ALTER TABLE ADD COLUMN` 必须同时出现在两个 SQL 文件里。该文件命中包级 `tests/*.test.ts` glob，属门禁内。
- **风险**：高。三源漂移没有可复算来源；parity 测试只比对「表/列是否存在」，不比类型、约束、索引、默认值。
- **建议动作**：保留但补决策——**恢复生成器**，或**明确「`src/schema-tables.ts` 为唯一权威、SQL 为派生物」**，并把 `schema-ladder.sql` 改为从 `control-schema.sql` 机械生成（现状是人工超集复制，差集靠头注释维护）。
- **删除后如何验证**（若最终收敛为单源）：`npm run verify`（typecheck + `tests/*.test.ts` 含 parity + build）；`node scripts/build-pg-test-pool.mjs` 建池；`scripts/pg-adapter/rls-probe.mjs` 探针。

### B2. `deid-service` 双实现，且仓库启动脚本并不启动它们

- 两套实现：`deid-service/app.py`（674 行）与 `deid-service/app_v2.py`（742 行），同一脱敏逻辑两份。
- **谁消费**：`deid-service/tests/test_deid_app.py` L98–99 **同时加载两个文件**（`app.HTML_PAGE`、`app_v2.MAX_UPLOAD_BYTES` 都被断言）→ 两套都被测试钉住，删任一套必须先改测试。
- **谁部署**：仓库启动脚本**不启动它们**——`scripts/start-all-services.ps1` L85 指向仓库外的 `D:\local-llm\tools\deid\ui.mjs`。这两个 Python 文件既不是仓库内服务入口，也不在 CI 链路里。
- **文档自我否认**：`docs/DESENSITIZE-V3-GUIDE.md` L191 称「早期 FastAPI 试验版，未进入 SHC 交付链」。
- **风险**：中。属"旧 Python 宿主/试验实现"残留，但涉及脱敏，可能被合规关注。
- **建议动作**：先确认 `ui.mjs` 是否为现役。是 → 两套 Python 归档、测试随之删除；否 → 只留 `app_v2.py` 并改测试。
- **删除后如何验证**：`python -m pytest deid-service/tests -q`（重依赖在导入期打桩，可离线跑）。

### B3. `plugins/dm-viz` 的依赖被"独立契约测试"钉住

`yauzl`（L54）与 `fast-xml-parser`（L53）在 `plugins/dm-viz/src/` 内 0 引用，但 `plugins/dm-viz/tests/independence.test.ts` L42 断言依赖清单恰为 `{ 'fast-xml-parser': '5.11.1', yauzl: '3.4.0' }`。→ 删依赖必须同步改写这条契约断言，故需确认。

### B4. `evidence/` 16MB 验收证据 —— 归档而非删除

- 结构：`evidence/arch-refactor-20261216/`（8.7MB，A4 中日志主体）、`evidence/wp-01/`（2.2MB）、`wp-03/`（1.4MB）、`s6/`（1.3MB）、`clinical-learning-20261217/`（764KB）、`acceptance-20261210/`（532KB），另有 `h04*`、`s3..s6`、`wp-*`、`ops` 等。
- **谁消费**：无代码/CI 引用。
- **风险**：中——这是**验收与审计留痕**，临床行业下删除可能破坏可追溯性。
- **建议动作**：归档到外部制品库/对象存储，仓库内只保留 `summary.json` 一类小体积结论件，并在 `docs/` 留索引。
- **验证**：归档后 `node scripts/verify-all.cjs` 通过（该目录不在任何 gate 输入）。

### B5. 两套 agent 引导并存

- `.claude/skills/`：`architecture-orchestrator`、`dvp-train-cycle`、`dvp-training-loop`、`start-all-services`
- `.agents/skills/`：`dsh-delivery`（含 `scripts/dispatch.mjs`、`flow.mjs`、`team.mjs` 及各自 `.test.mjs`）
- `.claude/agents/architecture-executor.md`、`.claude/rules/new-session-model.md`
- **风险**：中。同一份"交付流程／会话模型"两套入口，易漂移；`start-all-services` skill 还硬绑 A5 的机器路径。
- **建议动作**：定一套权威、另一套归档；`start-all-services` skill 与 A5 脚本同批处理。

### B6. 文档与代码不符 / 内嵌上游快照

| 文档 | 事实冲突（含行号） |
|---|---|
| `docs/MCP-ASSESSMENT-ARCH-REMEDIATION-20261225.md` L40–43、L97–102、L143–144 | 通篇以 `llm/stream` 为"唯一出域闸门"论证；但本仓代码里 `llm/stream`、`tools/pre-execute` **零注册**——`grep -rl "llm/stream"` 全仓仅 2 命中：本文档 + 内嵌上游快照 |
| `docs/WEFTRIX-DSH-PLATFORM-COMPARISON-2026-11-30.md` | 同样把 `tools/pre-execute` 当作现行扩展点描述 |
| `docs/clinical-doc/附件/DeepSeek-Harness-9c2670d/`（20 文件 / 392KB） | 内嵌上游快照，含 `packages/core/tools/src/contracts.ts`（旧 `tools/pre-execute` 契约）、`packages/preset/agent-preset/skills/dsh-doc/references/practices.md`；与 `.gitignore` L16–20 注释「Pinned upstream DSH checkout: never committed … instead of trusting a vendored tree」直接冲突；被 `docs/clinical-doc/附件/引用文件索引.md` L72–74 引用 |

- **补充事实**：`quickGuard`、`node_patterns` 在本分支**全仓 0 命中**（连文档都没有），已是彻底退场，无需处理；`dsh-clinical-data-guard` 仅 2 篇文档提及，无代码残留。
- **建议动作**：前两份标注"历史分析，结论已失效"或归档；内嵌快照移出 `docs/`，改由 `docs/UPSTREAM-BASELINE.md` 记录的 commit 拉取（CI 已有 `scripts/check-upstream-readonly.mjs` 机制）。
- **验证**：`node scripts/verify-all.cjs`；同时修正 `引用文件索引.md` 的 3 条链接。

### B7. `prototypes/` 与 `docs/native-workbench/evidence`（合计约 9.3MB）

`docs/native-workbench/` 132 个文件里 **6.1MB 是 `evidence/` 子目录**；`prototypes/` 3.2MB。均无 gate 引用。其中 `docs/native-workbench/RETIREMENT-PLAN-2026-11-12.md` 自带退场计划，可作为归档依据。

---

## 4. C 档｜保留（安全闸门 / 审计合规必需，明确不能删）

| 项 | 位置 | 为什么不能删 |
|---|---|---|
| 验证聚合器 | `scripts/verify-all.cjs`、`scripts/verify-all.test.cjs` | CI 唯一总闸（36 步）。删了等于取消全部门禁 |
| 开发规范闸门 + 边界基线 | `scripts/check-development-standard.mjs`、`scripts/boundary-baseline.json`、`.claude/hooks/standard-check.cjs`、`.claude/settings.json` | 边界棘轮基线（23 条存量，新增即失败）；`.claude/settings.json` 的 PostToolUse 钩子把越界拦在写入时。删基线＝放开插件越界 |
| 脚本资产台账 | `scripts/direct-scripts-registry.mjs` + `direct-scripts-controlled-list.json` 机制 | **它是 A1/A2 的前置依赖**：任何脚本增删都要同步台账，否则门禁红 |
| DDL 漂移闸门 | `packages/platform-control/tests/pg-schema-parity.test.ts` | B1 收敛过程中唯一能机械证明"没丢表/列"的证据 |
| 租户隔离与已发布迁移 | `packages/*/pg/rls-policies.sql`（287 / 228 行）、`packages/platform-control/pg/migrations/el-*.sql`（EL-03/04/06/09/11/16） | 多租户行级隔离；迁移只做 expand，删了既有库无法重放补齐 |
| 审计相关 DDL | `packages/platform-control/pg/approval-history.sql`、`audit_events` / `audit_integrity_checkpoint` 等 | 审计留痕与完整性检查点，合规必需；`evidence/` 归档后审计链仍靠它 |
| 上游锁定 | `docs/UPSTREAM-BASELINE.md`、`scripts/check-upstream-readonly.mjs` | 上游 commit 的唯一事实来源，CI 的 PLT-07 步骤依赖它 |
| 现行架构定稿与限制台账 | `ARCH-FULL-PICTURE-20261225.md`、`AUDIT-HARDCODE-LIMITS-20261225.md`、`AGENTS.md` | 当日架构结论与硬编码限制台账，是清理决策的输入。删了下一轮清理要从零重扫 |
| 包级测试目录 | `packages/*/tests/`、`plugins/*/tests/` | 唯一真实回归面；A 档所有删除都以它们不红为前提 |
| 存储契约判据 | `scripts/storage-contract/`（含 `gaps/*.json`、`reference/*-pg.json`） | STG-02 的存储等价面断言，删除则该闸门失效 |

---

## 5. 建议执行顺序（每步可独立回滚）

1. **先记台账基线**：跑 `node scripts/direct-scripts-registry.mjs` 记录当前清单（A1/A2 删任何脚本前必做）。
2. **A1 + A2**：删 32 个孤立/未执行脚本 → `node scripts/verify-all.cjs` + `node scripts/check-development-standard.mjs` 必须绿。
3. **A3**：删未用依赖（`dm-viz` 除外）→ 各自 `npm run verify`（typecheck + build）。
4. **A4 + B7**：清产物（`*_backup.pptx`、重复 zip、原型 zip）；`evidence/` 走归档，不直接删。
5. **A5 + B5**：先把 `start-all-services` skill 参数化，再收脚本；两套 agent 引导留一套。
6. **B1（DDL）**：单独一个改造批次，先补 `emit-pg-ddl.ts` 或立"TS 为权威"的 ADR，再谈删 `schema-ladder.sql`。
7. **B2（deid-service）**：与部署责任人确认 `ui.mjs` 归属后再动，避免影响脱敏合规链路。

---

## 6. 本轮未做 / 需你确认

- **未做**：未对 4088 个文件做全量 import 图（工作区无 `node_modules`，TS 静态解析不可用），A 档之外可能仍有少量孤立模块；`packages/*/src` 内部符号级死代码只做了抽样。若需要，可在装好依赖后补跑 `tsc --noUnusedLocals` 与依赖图工具。
- **确认 1**：目标 commit 到底是 `cdd1c19` 还是 `b61b59f`（直接决定清理基线）。
- **确认 2**：`deid-service` 的现役形态——仓库内 Python（`app.py` / `app_v2.py`）还是仓库外 `D:\local-llm\tools\deid\ui.mjs`。
- **确认 3**：`evidence/` 是否被外部合规要求"随仓库留存"；若是，A4 中日志/截图也要一并降级为归档。
- **确认 4**：拟删脚本中 `*drill*`、`worker-policy-regression`、`pg-run-budget`、`pg-schema-ops-guard` 是否属于内控/演练清单要求留证的资产。

> 安全边界声明：未读取、未输出任何密钥；`.env*`、凭据目录、`credentials/` 一律未展开；`_原始文件` 未读取、未触碰。
