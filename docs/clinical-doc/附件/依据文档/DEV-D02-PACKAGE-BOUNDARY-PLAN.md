# DEV-D02 包依赖 DAG 与公开 API 边界收敛计划

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../01-系统架构设计.md)）。

**工单 D02 · 泳道 P · 2026-11-26 · 类型：分析+计划（不改代码、不改任何 manifest、非发布批准）。**
依据：任务书 D02（仓库原位 `DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L45`）（验收见 #L85（仓库原位 `DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L85`））、D08（仓库原位 `DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L93`）/D12（仓库原位 `DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L97`） 定义、DEV-D01 基线冻结（仓库原位 `DEV-D01-BASELINE-FREEZE.md`）、[插件开发规范 §3.3](DSH-PLUGIN-DEVELOPMENT-STANDARD.md)（原定位 `#L100`）/[§4](DSH-PLUGIN-DEVELOPMENT-STANDARD.md)（原定位 `#L108`）/[§11.1](DSH-PLUGIN-DEVELOPMENT-STANDARD.md)（原定位 `#L230`）、现状扫描稿（仓库原位 `DSH-PLATFORM-CURRENT-STATE-AND-CODE-SCAN.md`）（仅作输入）。

本文件是本会话唯一写入。未修改任何现有文件（含任何 `package.json`）、未提交、未推送、未切分支、未安装依赖、未构建、未运行 `verify-all`、未启动服务、未读取临床正文/密钥/会话转录。测量时间 2026-11-26（本地）。凡未实测项集中在 §5 并标 `NOT_RUN`。

---

## 0. 测量口径与可复现命令

| 项 | 做法 | 输出 |
|---|---|---|
| manifest 集合 | `git ls-files '*package.json'` | 13 条（12 个 `@ec-clinical/*` + `prototypes/enterprise-workbench`） |
| 锁文件 | `git ls-files \| grep -E 'pnpm-lock\|package-lock\|yarn.lock'` | **10 个**，均在 `packages/*`（7）与 `plugins/{dm-dvp,dm-listing,dm-participants}`（3）；`plugins/dm-viz` **无** |
| 根工作区 | `ls package.json pnpm-workspace.yaml package-lock.json` | **三者皆不存在**（`git ls-files --error-unmatch package.json` 报 pathspec 不匹配） |
| 源码边 | 只读扫描器：正则抽取 `import/export … from` 与动态 `import()` 的 specifier，相对路径按 `dirname(file)` 解析，按 `packages\|plugins\|apps` 下含 `package.json` 的目录归属；跳过 `node_modules/lib/dist/.git/.runtime` | 82 处位置、13 条有向边 |
| exports 判定 | 对每条边用目标包的 `exports` 实际声明做匹配（结构同 `scripts/check-development-standard.mjs:58-73` 的 `isExposedByExports`，另外比较前对路径做斜杠归一） | 违规 23 / 允许但不稳定 59 |
| 交叉复核 | `grep -rn "\.\./\.\./\.\./" plugins/*/src`、`grep -rn "@ec-clinical/" packages plugins apps` | 与扫描器结果一致 |

扫描器位于仓库外（`…/side-session-notes/local_8576…/scan-boundaries.mjs`、`classify-edges.mjs`、`edge-symbols.mjs`），**未向仓库添加任何文件**；其逻辑即上表第 4/5 行，可按同一规则重写复跑。

**排除项**：`plugins/dm-viz/.runtime/*.ts` 有 5 处同形的跨包相对导入（`align-titles.ts:4`、`apply-central.ts:6-7`、`restore-notes-live.ts:9`、`run-channel.ts:5` → `platform-viz/src/*`）。`.gitignore:5-6` 忽略整个 `.runtime/`，这些是工作树本地脚本，不计入本文件的仓库级计数；D12 若要把它纳入门禁，须先决定 `.runtime/` 是否属于受检源码。

---

## 1. 包依赖 DAG

### 1.1 清单元数据（13 个 manifest 实测）

| 包 | 版本 | 目录 | exports 入口形态 | 有 build | `files` 字段 | lockfile |
|---|---|---|---|---|---|---|
| `@ec-clinical/platform-control` | 0.1.0 | `packages/platform-control` | `.`/`./cordis`/`./http` → **lib** | ✓ esbuild | ✓（无 src） | ✓ |
| `@ec-clinical/platform-identity` | 0.1.0 | `packages/platform-identity` | `.` → **src/index.ts** | ✗ | ✗ | ✓ |
| `@ec-clinical/platform-knowledge` | 0.1.0 | `packages/platform-knowledge` | `.`/`./cordis` → lib **+ `./src/*` → src** | ✓ esbuild | ✓（**无 src**） | ✓ |
| `@ec-clinical/platform-runtime` | 0.1.0 | `packages/platform-runtime` | `.` → **src/index.ts** | ✗ | ✗ | ✓ |
| `@ec-clinical/platform-viz` | 0.1.0 | `packages/platform-viz` | `.` → **src/index.ts** | ✗ | ✗ | ✓ |
| `@ec-clinical/platform-workbench` | 0.1.0 | `packages/platform-workbench` | `.`/`./client` → lib **+ `./src/*`**、`./package.json`、`./locale/*.json` | ✓ esbuild | ✗ | ✓ |
| `@ec-clinical/platform-workbook` | 0.1.0 | `packages/platform-workbook` | `.` → **src/index.ts** | ✗ | ✗ | ✓ |
| `@ec-clinical/dsh-dm-dvp` | 0.3.13 | `plugins/dm-dvp` | `.`/`./client` → lib、`./package.json`、`./application.json` | ✓ esbuild | ✓ | ✓ |
| `@ec-clinical/dsh-dm-listing` | 0.2.7 | `plugins/dm-listing` | 同上 | ✓ esbuild | ✓ | ✓ |
| `@ec-clinical/dsh-dm-participants` | 0.1.4 | `plugins/dm-participants` | `.`→lib、`./package.json`、`./application.json`（**无 `./client`**） | ✓ esbuild | ✓ | ✓ |
| `@ec-clinical/dsh-dm-viz` | 0.1.4 | `plugins/dm-viz` | 同上（**无 `./client`**） | ✓ esbuild | ✓ | **✗ 缺失** |
| `@ec-clinical/enterprise-workbench` | 0.1.0 | `apps/enterprise-workbench` | `./state` → **src/state.mjs** | ✗ | ✗ | ✗ |
| `emerald-workbench-prototype` | 4.0.0 | `prototypes/enterprise-workbench` | 无 exports | ✗ | ✗ | ✗ |

（`prototypes/*` 是视觉基线、非运行包，下文不计入 DAG 消费者；`apps/enterprise-workbench` 无任何包级导入，为孤立节点。）

### 1.2 声明边：内部 0 条，上游 20 条，dev-link 43 条

**实测结论（本轮最重要的结构事实）：12 个 `@ec-clinical/*` manifest 之间没有任何 `dependencies`/`peerDependencies`/`devDependencies` 条目。** 证据：`grep -rn "@ec-clinical/" --include=package.json packages plugins apps` → 0 命中；`grep -c "@ec-clinical" packages/platform-control/pnpm-lock.yaml plugins/dm-dvp/pnpm-lock.yaml …` → 全部 **0**。因此下节 §1.3 的 13 条边**全部是未声明的源码级依赖**，发布/安装时无任何契约承载。

**上游 peer 边（20 条，6 个上游包）**

```text
@deepseek-ai/cordis              4.1.0      ← platform-control, platform-knowledge, platform-workbench, dm-dvp, dm-listing, dm-participants, dm-viz   (7)
@deepseek-ai/dsh-tools           0.2.2-rc.5 ← platform-control, platform-knowledge, dm-dvp, dm-listing, dm-participants, dm-viz                      (6)
@deepseek-ai/dsh-skill           0.2.2-rc.5 ← dm-dvp, dm-listing, dm-participants, dm-viz                                                                (4)
@deepseek-ai/dsh-sdk-client      0.2.2-rc.5 ← platform-control（peerDependenciesMeta.optional）                                                          (1)
@deepseek-ai/dsh-host-webserver  0.2.2-rc.5 ← platform-workbench                                                                                         (1)
@deepseek-ai/dsh-user-questions  0.2.2-rc.5 ← dm-listing                                                                                                 (1)
```

**dev-link 边（43 条 `link:`）**：`platform-control` 4、`platform-knowledge` 2、`platform-workbench` 11、`dm-dvp` 9、`dm-listing` 11、`dm-participants` 3、`dm-viz` 3（`grep -c '"link:'`）。目标全部是 `../../upstream/deepseek-harness-git/...`（锁文件中每个 lock 记录 8–22 处该路径）。**含义**：当前所有安装/构建只在「仓库根 + 同级 `upstream/` 检出」这一物理布局下成立；仓库外安装必须整体替换这批链路（§3）。

**第三方运行时依赖重复声明**：`fast-xml-parser@5.11.1` + `yauzl@3.4.0` 在 `platform-workbook`、`dm-dvp`、`dm-listing`、`dm-participants`、`dm-viz` 各声明一次（5 份）；`fflate@0.8.2` 在 `dm-dvp`、`dm-listing` 各一次——因为公共源码被**打进**各插件产物，见 §2.7。

### 1.3 源码边（实测 13 条有向边 / 82 处位置 / 55 个源文件）

| # | 边 | 源文件数 | 位置数（src / test） | 实际子路径 |
|---|---|---:|---:|---|
| E1 | `platform-control` → `platform-runtime` | 16 | 13 / 6 | `src/plan.js`(7+6)、`src/run.js`(6) |
| E2 | `platform-control` → `platform-knowledge` | 8 | 12 / 6 | `src/access.js`、`service.js`、`schema.js`、`identity-scope.js`、`learning.js`、`preferences.js`、`snapshot-readonly.js` |
| E3 | `platform-viz` → `platform-workbook` | 1 | 1 / 0 | `src/index.js` |
| E4 | `platform-workbench` → `platform-knowledge` | 1 | 1 / 0 | `src/schema.js` |
| E5 | `dm-dvp` → `platform-knowledge` | 5 | 5 / 2 | `src/schema.js`(4)、`src/cordis.js`(1) |
| E6 | `dm-dvp` → `platform-workbook` | 3 | 3 / 0 | `src/index.js` |
| E7 | `dm-listing` → `platform-knowledge` | 7 | 5 / 5 | `src/schema.js`(4)、`src/cordis.js`(1) |
| E8 | `dm-listing` → `platform-workbook` | 1 | 2 / 0 | `src/index.js` |
| E9 | `dm-participants` → `platform-knowledge` | 3 | 3 / 1 | `src/schema.js`(2)、`src/cordis.js`(1) |
| E10 | `dm-participants` → `platform-viz` | 4 | 2 / 4 | `src/index.js`；测试另用 `accept/spec/design/errors` |
| E11 | `dm-participants` → `platform-workbook` | 1 | 1 / 0 | `src/index.js` |
| E12 | `dm-viz` → `platform-viz` | 6 | 3 / 3 | `src/index.js` |
| E13 | `dm-viz` → `platform-knowledge` | 3 | 3 / 1 | `src/schema.js`(2)、`src/cordis.js`(1) |

**合计**：55 个源文件、82 处 import 位置（SRC 54 / TEST 28）。**插件→插件边：0 条**（见 §2.1）。

### 1.4 文本 DAG

```text
[上游锁定 DSH 0.2.2-rc.5 / cordis 4.1.0]  ←(peer,20 边)— 见 §1.2

L0 叶子（无内部依赖）
  @ec-clinical/platform-identity      （无内部边）
  @ec-clinical/platform-runtime       （无内部边）
  @ec-clinical/platform-workbook      （无内部边，第三方 fast-xml-parser/yauzl）
  @ec-clinical/platform-knowledge     （无内部边，peer: cordis + dsh-tools）

L1 公共包（依赖 L0）
  @ec-clinical/platform-viz      →  workbook                          [E3]
  @ec-clinical/platform-control  →  runtime(13) + knowledge(12)       [E1,E2]
  @ec-clinical/platform-workbench→  knowledge(1)                      [E4]

L2 业务插件（依赖 L0/L1，彼此无依赖）
  @ec-clinical/dsh-dm-dvp        →  knowledge(5) + workbook(3)        [E5,E6]
  @ec-clinical/dsh-dm-listing    →  knowledge(5) + workbook(2)        [E7,E8]
  @ec-clinical/dsh-dm-participants→ knowledge(3) + viz(2) + workbook(1) [E9,E10,E11]
  @ec-clinical/dsh-dm-viz        →  knowledge(3) + viz(3)             [E12,E13]

孤立
  @ec-clinical/enterprise-workbench   （无包级导入）
```

**无环性**：13 条边在图层上只从 L2→L1/L0、L1→L0，无回边，故 DAG 无环。拓扑序（§4 采用）：
`identity, runtime, workbook, knowledge → viz → control, workbench → participants, dvp, listing, viz-plugin`。

---

## 2. 违规清单（grep 实测）

判定分栏口径：**「违规」= 导入目标不在目标包 `exports` 声明内**（规范 §3.3「不绕过 `exports` 相对导入其他包的 `src`」）；**「exports 允许但不稳定」= 目标虽在 `exports` 内，但入口形态是 `./src/*` 通配或 `.` 直指 `.ts` 源码**，即无构建、无类型、发布清单里可能不存在（§2.6）。

### 2.1 插件间相对源码互引：**0 条**

```bash
grep -rn "\.\./\.\./\.\./plugins/" packages/*/src plugins/*/src apps   # 0 命中
grep -rn "from ['\"]@ec-clinical/dsh-dm-" packages/*/src plugins/*/src # 0 命中（除自身包名）
```

唯一命中是 `packages/platform-control/src/data-boundary.ts:4` 与若干 `knowledge-seeds.ts` 的**字符串字面量**中出现的 `plugins/dm-dvp/src/…` 路径（用于溯源/文档引用），非 import。另有 `plugins/dm-viz/tests/independence.test.ts:20-35` 以测试固化该约束（通过）。结论：D02 验收项「不留业务插件源码互引」在源码层已成立，**不需要在 D08/D12 修复**。

### 2.2 违规栏（23 条）

**A. `platform-control` → `platform-runtime` 的 `src` 直通（13 条）**——`platform-runtime` 只导出 `.` → `./src/index.ts`，`plan.js`/`run.js` 不在 `exports` 内：

```text
packages/platform-control/src/artifact-verify.ts:10   → ../../platform-runtime/src/plan.js
packages/platform-control/src/assembly.ts:16          → ../../platform-runtime/src/plan.js
packages/platform-control/src/child-worker.ts:25      → ../../platform-runtime/src/plan.js
packages/platform-control/src/registry.ts:3           → ../../platform-runtime/src/plan.js
packages/platform-control/src/service.ts:3            → ../../platform-runtime/src/plan.js
packages/platform-control/src/store.ts:7              → ../../platform-runtime/src/plan.js
packages/platform-control/src/worker.ts:6             → ../../platform-runtime/src/plan.js
packages/platform-control/src/cordis.ts:8             → ../../platform-runtime/src/run.js
packages/platform-control/src/http.ts:16              → ../../platform-runtime/src/run.js
packages/platform-control/src/runs.ts:3               → ../../platform-runtime/src/run.js
packages/platform-control/src/service.ts:4            → ../../platform-runtime/src/run.js
packages/platform-control/src/service.ts:5            → ../../platform-runtime/src/run.js
packages/platform-control/src/store.ts:8              → ../../platform-runtime/src/run.js
```

**B. 同边的测试侧（10 条，风险等级低于 A，但同样不在 exports 内）**：

```text
packages/platform-control/tests/artifact-verify.test.ts:13   → ../../platform-runtime/src/plan.js
packages/platform-control/tests/assembly.test.ts:5           → ../../platform-runtime/src/plan.js
packages/platform-control/tests/frozen-input.test.ts:23      → ../../platform-runtime/src/plan.js
packages/platform-control/tests/input-schema.test.ts:13      → ../../platform-runtime/src/plan.js
packages/platform-control/tests/registry.test.ts:6           → ../../platform-runtime/src/plan.js
packages/platform-control/tests/w6-extension-drill.test.ts:16→ ../../platform-runtime/src/plan.js
plugins/dm-participants/tests/core.test.ts:8                 → ../../../packages/platform-viz/src/accept.js
plugins/dm-participants/tests/core.test.ts:9                 → ../../../packages/platform-viz/src/spec.js
plugins/dm-participants/tests/core.test.ts:10                → ../../../packages/platform-viz/src/design.js
plugins/dm-participants/tests/data.test.ts:9                 → ../../../packages/platform-viz/src/errors.js
```

（`platform-viz` 只导出 `.` → `./src/index.ts`；`accept/spec/design/errors` 均为内部模块。）

### 2.3 exports「允许但不稳定」栏（59 条）

**A. → `platform-knowledge`（44 条；命中 `./src/*` 通配，但见 §2.6 发布清单问题）**

```text
packages/platform-control/src/bootstrap.ts:12        → src/snapshot-readonly.js      packages/platform-control/tests/bootstrap.test.ts:12      → src/snapshot-readonly.js
packages/platform-control/src/bootstrap.ts:13        → src/access.js                 packages/platform-control/tests/bootstrap.test.ts:13      → src/index.js
packages/platform-control/src/cordis.ts:12           → src/access.js                 packages/platform-control/tests/preferences-http.test.ts:10 → src/access.js
packages/platform-control/src/cordis.ts:13           → src/service.js                packages/platform-control/tests/preferences-http.test.ts:11 → src/index.js
packages/platform-control/src/cordis.ts:14           → src/schema.js                 packages/platform-control/tests/run-knowledge.test.ts:10    → src/index.js
packages/platform-control/src/cordis.ts:15           → src/snapshot-readonly.js      packages/platform-control/tests/run-learning-binding.test.ts:11 → src/index.js
packages/platform-control/src/knowledge-seeds.ts:6   → src/schema.js
packages/platform-control/src/service.ts:34          → src/access.js
packages/platform-control/src/service.ts:35          → src/identity-scope.js
packages/platform-control/src/service.ts:36          → src/schema.js
packages/platform-control/src/service.ts:37          → src/learning.js
packages/platform-control/src/service.ts:38          → src/preferences.js
packages/platform-workbench/src/knowledge-seeds.ts:5 → src/schema.js
plugins/dm-dvp/src/index.ts:27                       → src/schema.js                 plugins/dm-dvp/tests/independence.test.ts:13    → src/cordis.ts
plugins/dm-dvp/src/index.ts:28                       → src/cordis.js                 plugins/dm-dvp/tests/knowledge.test.ts:7        → src/service.js
plugins/dm-dvp/src/knowledge-seeds.ts:4              → src/schema.js
plugins/dm-dvp/src/knowledge-validators.ts:8         → src/schema.js
plugins/dm-dvp/src/knowledge-validators.ts:9         → src/schema.js
plugins/dm-listing/src/index.ts:28                   → src/schema.js                 plugins/dm-listing/tests/comparison.test.ts:10       → src/schema.ts
plugins/dm-listing/src/index.ts:29                   → src/cordis.js                 plugins/dm-listing/tests/integration.test.ts:9       → src/cordis.ts
plugins/dm-listing/src/knowledge-seeds.ts:2          → src/schema.js                 plugins/dm-listing/tests/knowledge-loop.test.ts:7     → src/service.js
plugins/dm-listing/src/knowledge-validators.ts:13    → src/schema.js                 plugins/dm-listing/tests/platform-knowledge.test.ts:6 → src/service.ts
plugins/dm-listing/src/knowledge-validators.ts:14    → src/schema.js                 plugins/dm-listing/tests/platform-knowledge.test.ts:7 → src/schema.ts
plugins/dm-participants/src/index.ts:40              → src/schema.js                 plugins/dm-participants/tests/knowledge.test.ts:7     → src/service.js
plugins/dm-participants/src/index.ts:41              → src/cordis.js
plugins/dm-participants/src/knowledge-seeds.ts:4     → src/schema.js
plugins/dm-viz/src/index.ts:41                       → src/schema.js                 plugins/dm-viz/tests/knowledge.test.ts:7 → src/service.js
plugins/dm-viz/src/index.ts:42                       → src/cordis.js
plugins/dm-viz/src/knowledge-seeds.ts:4              → src/schema.js
```

**B. → `platform-workbook`（7 条；`.` 直指 `./src/index.ts`）**

```text
packages/platform-viz/src/xlsx.ts:6                  plugins/dm-listing/src/workbook.ts:3
plugins/dm-dvp/src/index.ts:8                        plugins/dm-listing/src/workbook.ts:4
plugins/dm-dvp/src/inputs.ts:16                      plugins/dm-participants/src/data.ts:31
plugins/dm-dvp/src/parse.ts:11
```

**C. → `platform-viz`（8 条；`.` 直指 `./src/index.ts`）**

```text
plugins/dm-participants/src/data.ts:32               plugins/dm-viz/src/central-option.ts:9
plugins/dm-participants/src/participant-page.ts:20   plugins/dm-viz/src/central.ts:9
plugins/dm-viz/src/data-map.ts:12                    plugins/dm-viz/tests/central-option.test.ts:4
plugins/dm-viz/tests/fixtures.ts:1                   plugins/dm-viz/tests/targets.test.ts:4
```

### 2.4 `lib` 与 `src` 双出口并存清单

| 包 | lib 出口 | src 出口 | 判定 |
|---|---|---|---|
| `platform-knowledge` | `.`、`./cordis` → `lib/*.js` | `./src/*` → `./src/*` | **同一包两种字节**：`.` 给构建产物、`./src/*` 给 TS 源码；消费者当前一律走后者（§2.3-A） |
| `platform-workbench` | `.`、`./client` → `lib/*.js` | `./src/*`、`./locale/*.json` | 同上；`files` 未声明，`lib` 与 `src` 都会进包，但 `./src/*` 暴露的是未构建 TS |
| `platform-control` | `.`、`./cordis`、`./http` → `lib/*` | 无 exports 条目，但 `src/` 与同级包都在磁盘上，相对路径可直接穿透 | **"隐性双出口"**：合法入口是 lib，实际存在 src 直通路径（E1/E2 就是穿透示例） |
| `platform-identity`/`runtime`/`viz`/`workbook` | **无** | `.` → `./src/index.ts` | 只有源码出口，无构建：`pnpm pack` 出来的是 TS，非 TS 运行时（DSH 宿主为 Node ESM）无法直接加载 |
| 4 个插件 | `.`（+`./client` for dvp/listing） | 无 | 单出口，形态正确 |
| `apps/enterprise-workbench` | 无 | `./state` → `src/state.mjs` | js 源码直供，无构建，可接受（非 DSH 包） |

### 2.5 现有门禁的覆盖缺口（实测）

| 事实 | 证据 | 影响 |
|---|---|---|
| 门禁脚本**只扫 `plugins/*/src`**，不扫 `packages/*/src`，也不扫任何 `tests` | `scripts/check-development-standard.mjs:116-139`（`walkSourceFiles(join(plugin.directory,'src'))`） | §2.2-A 的 13 条 src 与全部 10 条测试违规**永远不可能被该门禁发现** |
| `./src/*` 通配与 `.`→src 被当作**合规** | 同文件 `isExposedByExports:58-73`；自测用例 `:251-259` 明确把 `@t/source` 的 `./src/*` 视为允许 | 59 条「允许但不稳定」全部绿灯通过 |
| 门禁实际运行结果 | `node scripts/check-development-standard.mjs` → `DEVELOPMENT STANDARD CHECK PASSED: 插件互引与包边界导入未发现违规。` | **绿灯不是边界合规的证据**；D12 若把该结果当作门禁证据，会与 §2.2/§2.3 的实测冲突 |
| CI guard 只跑该脚本 + 自测 | `.github/workflows/verify.yml:24-30` | 上述盲区随 CI 一起固化 |
| CI full lane 只在 `workflow_dispatch` 触发，且按包 `pnpm install --frozen-lockfile` | `verify.yml:6-12`、`:67-77`、`:115-123` | `plugins/dm-viz` 无 lockfile，该步会失败（推断，见 §5 U09） |

### 2.6 发布面缺陷：`platform-knowledge` 的 `./src/*` 指向不会随包发布的文件

`packages/platform-knowledge/package.json`：`exports` 含 `"./src/*": "./src/*"`，而 `files` 只列 `["lib","cordis.patch.yml","README.md","knowledge"]`。**按 npm/pnpm 打包语义，`src/` 不进入制品，`./src/*` 在安装态必然解析失败**。当前未暴露，是因为所有消费者都用仓库相对路径、从未真正安装该包。同类问题：§2.3-B/C 的 `.` → `./src/index.ts` 对 `platform-workbook`/`platform-viz`/`runtime`/`identity` 而言，若 `files` 未声明则源码会进包，但**进包的是 TS**，Node 不能直接执行。

### 2.7 附带事实：公共包源码被内联进各插件产物（影响发布闭包）

| 产物 | 大小 | 内联证据（字符串计数） |
|---|---:|---|
| `plugins/dm-dvp/lib/index.js` | 231,410 B | `WorkbookError` ×63、`normalizeDraft` ×4、`KnowledgeService` ×2 |
| `plugins/dm-listing/lib/index.js` | 226,643 B | `WorkbookError` ×189、`normalizeDraft` ×3 |
| `plugins/dm-participants/lib/index.js` | 228,399 B | `WorkbookError` ×61、`VizError` ×47、`acceptPage` ×3 |
| `plugins/dm-viz/lib/index.js` | 165,878 B | `WorkbookError` ×61、`VizError` ×27、`acceptPage` ×3 |
| `packages/platform-control/lib/index.js` | 428,824 B | `knowledge_revisions` ×8（knowledge access 模块被内联；`service.js` 未被内联，无 `knowledge_snapshots`） |

插件自述亦确认此点：`plugins/dm-viz/tests/independence.test.ts:37` 注释「构建产物内联 platform-workbook 的解析器」。这与规范 [§11.1 #L234](DSH-PLUGIN-DEVELOPMENT-STANDARD.md)（原定位 `#L230`）「采用随包捆绑或明确安装依赖二者之一，完整记录实际分发闭包」并不必然冲突——**但当前既是内联、又没有内联清单/摘要/许可记录，且内联是通过"绕过 exports 的相对路径"实现的**。这是 §4 迁移必须先立的技术前提（§3.2 决策点 T2）。

---

## 3. 发布路径建议（待平台负责人确认）

### 3.1 两条路径的实测对比

| 维度 | 路径 A：根 workspace（单一根 manifest + `pnpm-workspace.yaml` + 单一锁） | 路径 B：逐包构建（现状延续，补显式内部声明） |
|---|---|---|
| 现状资产 | **零**（根 `package.json`/workspace/lock 均不存在，§0） | 已有：10 个包级 lock、每包 `verify` 脚本、`verify-all` 逐包执行（`scripts/verify-all.cjs:100-117`） |
| 内部依赖表达 | 需给 12 个包全部加 `workspace:*` 或等价条目（manifest 级迁移，本票禁止） | 需给消费方加 `@ec-clinical/*` 条目 + exports 稳定子路径即可，逐包可控 |
| 漏声明风险 | workspace 提升可让「本可解析」掩盖漏声明——正是规范 [§11.1 #L233](DSH-PLUGIN-DEVELOPMENT-STANDARD.md)（原定位 `#L230`） 禁止的情形 | 每包独立 `node_modules`，漏声明会当场失败（更接近真实安装） |
| 与 DSH 安装模型 | DSH 按 bundle/包逐个安装（`dsh plugin add <tgz>`）；workspace 输出不改变这点，但会引入第二套解析语义 | 与逐包安装同构，制品即包 |
| Windows 目标环境 | 单锁 + 根脚本需要在 Windows 上重做 PATH/脚本修补（`verify-all.cjs:90-95` 前置 node 目录正是为绕开 npm 脚本找不到 node 的已知问题） | 现有修补继续有效，无新增平台面 |
| CI 现状 | 需重写 `verify.yml` 的两条 full lane 安装步骤（现为逐包 `pnpm install --frozen-lockfile`） | 现步骤可直接用；只需补 `dm-viz` lock 与外安装步骤 |
| 与本地实时服务耦合 | 根 workspace 改布局会波及直跑工作树的 3095/3096 服务（两者按路径/digest 校验 `plugins/dm-*/lib`） | 不动布局，服务不受影响 |
| 迁移成本/风险 | 高：单一锁的冲突面、上游 `link:` 之外的第二套解析、双 OS 未实测 | 中：逐包改 imports/exports，可分包验收 |

### 3.2 推荐与前置条件

**推荐路径 B（逐包构建 + 每包独立锁 + 显式声明内部依赖），不引入根 workspace。**「待平台负责人确认」。

理由（按权重）：① 与 DSH 的逐包安装模型同构，制品即包，不需第二套解析；② 避免 workspace 提升掩盖漏声明（规范 §11.1 明确禁止）；③ Windows 目标环境与 `verify-all` 现有 PATH 修补可原样沿用；④ 不触碰 3095/3096 的路径/digest 耦合；⑤ 可分包、按泳道交接，符合任务书「跨包 manifest 由 P 集中合入」（#L18（仓库原位 `DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L18`））。

**两个必须先决的技术前提（不决就动手会产出第二种错误实现）：**

- **T1 · 内部依赖的对外形态**：`peerDependencies`（宿主提供单例）还是 `dependencies`（随包安装）？按规范 §11.1，与宿主共享实例的按 peer 声明；`platform-knowledge`/`platform-control`/`platform-workbench` 是 Cordis bundle 行（`cordis.patch.yml` 各自 `insert` 一行），属**宿主装载的单例**，宜 `peerDependencies` + 运行时解析；`platform-workbook`/`platform-viz`/`platform-runtime` 是纯库，二选一皆可，建议 `dependencies` 精确版本。**待确认。**
- **T2 · 捆绑字节还是安装依赖**：所有插件构建当前用 `packages: 'external'`（`plugins/*/build.mjs`、`packages/platform-control/build.mjs:15`）。esbuild 的 `--packages=external` **会把任何裸包名规范（含 `@ec-clinical/*`）外部化**——也就是说，一旦把相对路径改成包名导入而不同时改构建配置，产物会静默从「内联」翻转为「外部依赖」，发布闭包当场改变（§2.7）。两条合规路线：**(T2-a)** 保持内联：去掉 `packages:'external'`，改为显式 `external: ['react','@deepseek-ai/*', …]`，并把内联公共源码的版本/摘要/许可写进 release manifest（规范 §11.1 允许）；**(T2-b)** 改为外部依赖：保留 `packages:'external'`，把 `@ec-clinical/*` 加入被安装集合，profile 必须能解析到它们。首期建议 **T2-a**（闭包自足、与前次实证一致、不改安装面），**待确认**。

**路径 B 的迁移前置条件**（凡未实测者见 §5）：

1. 给 `platform-runtime`/`platform-viz`/`platform-workbook` 补 `lib` 构建与稳定 exports（现无 build，`. ` 直指 `.ts`）；
2. `platform-knowledge` 删除 `./src/*`，改为具名稳定子路径（§4-S3）；同 `platform-workbench`；
3. 所有内部导入改为包名 + 稳定子路径；
4. 门禁扩展：扫 `packages/*/src` 与全部 `tests`，并把「`. `→`.ts`」「`./src/*`」判为不合规；同步更新 `check-development-standard.mjs` 的自测用例（现有自测 `:251-259` 明确把 `./src/*` 判为允许，改规则必须先改自测，否则自测会以旧语义通过）；
5. 外安装门禁（D12）：`packages/*` 与 `plugins/*` 各 `pnpm pack` → 干净临时目录 install → 按 exports 逐项 import 加载 → 校验 `files` 与 exports 一致；
6. 双 OS 实跑（Linux/Windows）与 `verify-all` 全绿——**NOT_RUN**。

### 3.3 不推荐「先改门禁再改代码」

现门禁对 §2.2/§2.3 的 82 处全部放行（§2.5）。若先收紧规则，构建尚未改造的 4 个无 build 包会立即红且无法在当迭代转绿；正确顺序是「先补产物与 exports → 再改消费者 → 最后收紧门禁」（§4 即按此排序）。

---

## 4. 公开 exports 收敛迁移顺序（按 DAG 拓扑）

原则：**每次只改一层，同层内先改「无入边」的包；每步完成后该层消费者可独立验收**。下表 S0–S6 可直接映射为 D08（S2 首批实施 + 封套对账）与 D12（S5–S6 门禁）的实施位。

| 步 | 包（拓扑层） | 需收敛的 exports / 入口项 | 受影响消费者（实测处数） | 工单位 |
|---|---|---|---|---|
| **S0** | 全 12 包（冻结） | 冻结本票 §2/§4 清单为迁移基线；不改任何 manifest | — | **D02 交付**（本文件） |
| **S1** | `platform-workbook`（L0） | 补 `build.mjs`→`lib`；`exports` 由 `.`→`./src/index.ts` 改为 `.`→`./lib/index.js`（+ `types`）；声明 `files` | `platform-viz`(1)、`dm-dvp`(3)、`dm-listing`(2)、`dm-participants`(1) = **7** | D08 首批 |
| **S2** | `platform-runtime`（L0） | 补 `lib` 构建；关闭 `src/plan.js`、`src/run.js` 直通——`src/index.ts:1-2` 已 `export *`，消费者统一走 `.` 即可，无需新子路径 | `platform-control` **13**（+ 测试 6） | D08 首批（P 泳道单写，风险最低，先做） |
| **S3** | `platform-knowledge`（L0） | **删除 `./src/*`**；新增具名稳定子路径：`./schema`、`./service`、`./access`、`./snapshot-readonly`、`./identity-scope`、`./learning`、`./preferences`、`./cordis`（已存在，指 lib）；`. ` 保持 lib 全集。**先决**：`files` 必须与 exports 一致（§2.6） | `platform-control`(12+6)、`platform-workbench`(1)、`dm-dvp`(5+2)、`dm-listing`(5+5)、`dm-participants`(3+1)、`dm-viz`(3+1) = **44** | D08（K 泳道于 D11 前确认子路径命名，评审过的接口交 P 单写） |
| **S4** | `platform-viz`（L1） | 补 `lib` 构建；`.`→lib；测试用的 `accept/spec/design/errors` 改为 `.`（`platform-viz/src/index.ts` 已 `export *` 全部模块）或新增 `./accept` 等 | `dm-participants`(2+4，其中 4 条为测试违规)、`dm-viz`(3+3) = **12** | D08 |
| **S5** | `platform-control`（L1）、`platform-workbench`（L1） | control：仅改 imports（依赖 S2/S3），新增对 `@ec-clinical/platform-runtime`、`@ec-clinical/platform-knowledge` 的声明；workbench：删 `./src/*`，`knowledge-seeds` 改走具名子路径 | control 自身 **25 src（+12 测试）**；workbench 自身 **1** | D08（P）/ D10 知会（W） |
| **S6** | 4 个插件（L2） | 全部改为包名 + 稳定子路径——插件侧共 **43 处**（knowledge 25、workbook 6、viz 12）；**不改** `./client`、`./application.json`、`./package.json`（均为正确形态）；`dm-viz` 补 `pnpm-lock.yaml` | 自身；manifest 由 P 协调（领域目录归 B，#L23（仓库原位 `DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L23`）） | D08 后段；D12 前必须完成 |
| **S7** | 门禁与制品 | 扩 `check-development-standard.mjs`（覆盖 packages/src 与 tests、禁 `./src/*` 与 `.`→`.ts`、同步改自测）；D12：`pnpm pack` + 干净目录安装 + 双 OS | 全仓 | **D12** |

**顺序硬约束（三条）**：
1. **S1–S4 必须在 S6 之前**：否则插件改为包名导入时目标仍无稳定入口，等于把违规从一个形状换到另一个形状。
2. **S5 的 control 必须先于 S6**：`platform-control` 的 `lib` 会被 D08 封套取摘要，先改它可让封套与源码同基线，避免二次重做（D08 验收 #L93（仓库原位 `DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L93`））。
3. **S7 最后**：门禁收紧才是「不再新增」的守门人；提前收紧会让 S1–S6 的中间态无法验收（§3.3）。

**跨泳道协调点**：S3 的 knowledge 子路径命名涉及 K 泳道（`platform-knowledge/` 归 K，#L21（仓库原位 `DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md#L21`）），P 只能合入评审过的接口；S6 的插件目录归领域维护者（B），manifest 由 P 协调；`platform-control/` 内 P 与 I 已按子路径切分（DEV-D01 §4）。**每步一个写入负责人**，同层两包并行时不得同改同一文件。

---

## 5. 未证实项（NOT_RUN）

| ID | 事项 | 现状 | 影响 | 补证入口 |
|---|---|---|---|---|
| U01 | 仓库外安装（`pnpm pack` → 干净目录 install → 按 exports 加载） | **NOT_RUN**（本票禁安装） | 12 包无一有「可发布」证据；D02 验收项「首选仓库外安装确定制品」未达成 | D12；须用项目支持的 Node 24.9.0 |
| U02 | 双 OS 实跑（Linux + Windows CI 远端） | **NOT_RUN** | `verify.yml` full lane 从未在托管 runner 上跑过（文件自述 `:6-12`） | D12 |
| U03 | 锁文件闭包一致性（10 个 lock 与各自 manifest 是否一致） | **NOT_RUN**（未装依赖，未比对） | 若 lock 与 manifest 漂移，`--frozen-lockfile` 会失败 | D12；需在干净环境跑 `pnpm install --frozen-lockfile` |
| U04 | `plugins/dm-viz` 无 lockfile 时 `pnpm install --frozen-lockfile` 的实际行为 | 推断会失败（`ERR_PNPM_NO_LOCKFILE`），**未实测** | CI full lane `:115-123` 会在此中断 | D12 |
| U05 | `platform-knowledge` 的 `./src/*` 在 `pnpm pack` 后不可解析 | 由 `files` 字段推断，**未实测打包内容** | §2.6 的结论强度为「字段级推断」 | D12 |
| U06 | 4 个无 build 包（identity/runtime/viz/workbook）被 Node ESM 直接加载 `.ts` 的行为 | **NOT_RUN** | 影响 S1/S2/S4 的落地方式（是否必须先补 build） | D08 实施时按实际宿主验证 |
| U07 | 改为 T2-a（显式 external 内联）后产物字节与现有产物的差异 | **NOT_RUN** | D08 封套需要「两安装路径等效制品重算一致」的证据 | D08 |
| U08 | `platform-control` 内联 knowledge `access` 模块与独立 knowledge bundle 的类身份/单例语义是否冲突 | **NOT_RUN**（只测到 `knowledge_revisions` ×8 的内联证据） | 若存在 `instanceof`/单例检查，可能出现「同一服务两份实例」 | D08/D14 运行面验证 |
| U09 | 根 workspace 路径对 3095/3096 实时服务的影响 | **NOT_RUN**（未启服务） | 是路径 A 的主要风险，未量化 | 平台负责人决定路径时一并评估 |
| U10 | 各包 `lib` 与当前 `src` 的字节一致性 | 仅比 mtime（`platform-control/lib` 11:28 vs `src/child-worker.ts` 11:15；`platform-knowledge/lib` 11:28 vs `src` 2026-11-25），**未重算摘要** | §2.4「双出口」若 lib 陈旧，两个入口字节不同 | D08 封套摘要 |

---

## 自检

- **DAG 每边有实测依据**：13 条源码边由扫描器 + `grep -rn "\.\./\.\./\.\./"` 双路确认（§1.3 表逐条列子路径与处数）；20 条 peer 边与 43 条 `link:` 由 manifest/`grep -c` 直接读出；**内部声明边实测为 0**（`grep -rn @ec-clinical --include=package.json` 与 10 个 lockfile 的 `grep -c`）。
- **违规清单每栏有实测依据**：「违规」23 条 = 13 src + 10 test（目标是 `platform-runtime/src/{plan,run}.js` 与 `platform-viz/src/{accept,spec,design,errors}.js`，均不在目标包 exports 内）；「允许但不稳定」59 条 = 41 src + 18 test（命中 `./src/*` 或 `.`→`.ts`）。合计 82 = 54 src + 28 test。**插件→插件互引 0 条**。
- **未写 `workspace:*`、未改任何 manifest**：本文件是唯一写入；`git status` 中不新增除本文件外的路径（其他泳道并行文件非本会话产物）。
- **未读真实临床正文/密钥/会话转录**；未启服务；未装依赖/构建/`verify-all`。
- 五节齐备：1 依赖 DAG（含上游 peer）、2 违规清单（两栏 + 插件互引 + 双出口 + 门禁缺口）、3 发布路径建议（含「待平台负责人确认」与 T1/T2 待决）、4 exports 收敛顺序（S0–S7 映射 D08/D12）、5 未证实项（U01–U10）。