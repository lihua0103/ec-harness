# DEV-D32 · RC 冻结与不可变交付材料（S6 · P 泳道）

**文档性质（先读此段）**：本文件是 **D32 RC 冻结声明**，绑定由 `scripts/freeze-rc-manifest.cjs` 生成、可复算的冻结清单 [`evidence/s6/rc-freeze-manifest.json`](../evidence/s6/rc-freeze-manifest.json)。清单中的摘要与计数**全部来自本机合成环境实际执行的命令输出**，不是交接笔记或会话自报。本声明的结论上限为 `ENGINEERING_VERIFIED`（本机合成）：**不是**目标环境验收、**不是**业务 QC、**不是**放行依据；QA/D36 与独立 QC/D37 的签署必须引用本冻结清单并另行取证。

**数据边界声明**：本票只读仓库源码、脚本、`docs/`、`evidence/` 与**合成夹具**，以及上游引擎 checkout 的 git 元数据；**未读任何真实临床正文、`.runtime` 下真实项目目录、真实知识库 sqlite 内容**。全部计数只来自本机合成夹具与合成测试，不含任何真实项目数据。

| 项目 | 值 |
|---|---|
| 文件编号 | DEV-D32（开发文档编号，非受控质量文件编号） |
| 版本 | v0.1 · 2026-11-26 |
| 工单 | D32 · DP03/11/15 · S6 · P 泳道 · 5 人日 · 依赖 D26 / D29 / D30 / D31 · P0 |
| 状态 | `RC_FROZEN`（工程/合成口径）— 清单可复算；目标环境、真实模型、远端 CI、RTO/RPO 与试点 P0 仍未达成（见 D30 §4–§6） |
| 产出 | 本文件 + [`evidence/s6/rc-freeze-manifest.json`](../evidence/s6/rc-freeze-manifest.json) + [`scripts/freeze-rc-manifest.cjs`](../scripts/freeze-rc-manifest.cjs) |
| 环境 | 本机合成 `local-dev`，Node **v24.9.0**（`.nvmrc`），Windows 11，分支 `feat/enterprise-platform-20261125`（工作树含在途未提交改动；按任务书约束**未提交、未推送、未切分支**） |
| 执行主体 | D32 P 泳道执行会话（本机）；复核为 `--verify` 机械复算，**非独立人工 QA/QC**（D36/D37 另行见证） |
| 不在本票范围 | 改业务实现、修已知缺口、启动服务/浏览器、真实模型/真实数据、远端 CI、提交/推送/切分支 |

---

## 1. 冻结声明

**冻结对象** = 执行时点工作树快照（含此前各票**未提交**改动）。冻结清单由脚本生成，且该脚本的 `--verify` 模式可重算全部摘要与计数：

| 项 | 值 |
|---|---|
| 清单路径 | `evidence/s6/rc-freeze-manifest.json` |
| 清单 sha256 | `c6f69805ee84dec099e9cd802cc3e1f89ed9220cd9ea94db175463ee98a94f8f` |
| 冻结时间（UTC） | `2026-11-26T07:53:39.348Z` |
| 生成器 | `node scripts/freeze-rc-manifest.cjs` |
| 复算命令 | `node scripts/freeze-rc-manifest.cjs --verify` |
| 仓库 HEAD | `5e695966446546621900ef243d0f9300eee6211f`（`feat/enterprise-platform-20261125`） |
| 分支 | `feat/enterprise-platform-20261125` |
| 工作树状态 | 含在途未提交改动（冻结对象 = 该快照）；清单**不绑定**「干净/脏」这一生成后立即变化的字段 |
| Node / 平台 | `v24.9.0` / `win32-x64` |
| 上游引擎 checkout | `upstream/deepseek-harness-git` |
| 上游引擎版本 / commit | `@deepseek-ai/dsh-root` `0.2.2-rc.5` / `9c2670d3bce5275e0d1610272958121af87787bb`（`git status --porcelain` 空，clean） |

**冻结语义**：清单里任一文件的 `sha256`、任一目录摘要、任一实跑计数、上游引擎 commit 或四包测试计数发生变化，`--verify` 即非零退出；此时**本冻结失效**，须按 §7 重新冻结并由 D37 做影响评估。清单不绑定时间戳比较（`freeze.generatedAt` 与工作树脏状态仅作记录）。

---

## 2. 实跑计数表（本票实际执行，命令输出为准）

### 2.1 四包测试套件（脚本内实跑并捕获）

| 包 | 命令 | tests | pass | fail | skipped | exit |
|---|---|---:|---:|---:|---:|---:|
| `platform-control` | `npm run test` | 336 | 336 | 0 | 0 | 0 |
| `platform-identity` | `npm run test` | 21 | 21 | 0 | 0 | 0 |
| `platform-knowledge` | `node --test "tests/*.test.mjs"` | 113 | 113 | 0 | 0 | 0 |
| `platform-workbench` | `npm run test` | 200 | 200 | 0 | 0 | 0 |

> 以上只跑各包**测试套件**（不含 typecheck/build；typecheck/build 由 `verify-all` 的 `npm run verify` 覆盖）。`fail` 均须为 0，否则脚本拒绝冻结。

### 2.2 聚合门禁

| 命令 | 实际输出 | exit |
|---|---|---:|
| `node scripts/verify-all.cjs` | `23/23 verification commands passed`；无 `FAILED:` 段 | 0 |

### 2.3 四套合成夹具 verify（全部实跑）

| 夹具 | 命令 | RESULT | 检查项数 | exit |
|---|---|---|---:|---:|
| `fixtures/s1-pilot` | `node fixtures/s1-pilot/verify.mjs` | PASS | 42 | 0 |
| `fixtures/s1-qc` | `node fixtures/s1-qc/verify.mjs` | PASS | 61 | 0 |
| `fixtures/s1-rehearsal` | `node fixtures/s1-rehearsal/verify.mjs` | PASS | 62 | 0 |
| `fixtures/s1-listing-rerun` | `node fixtures/s1-listing-rerun/verify.mjs` | PASS | 65 | 0 |

### 2.4 发布指针回滚相关测试（回滚证据，见 §5）

| 命令 | tests | pass | fail | exit |
|---|---:|---:|---:|---:|
| `node node_modules/tsx/dist/cli.mjs --test tests/d26-freeze-outbox.test.ts tests/default-release.test.ts tests/review-provenance.test.ts tests/w6-extension-drill.test.ts`（`packages/platform-control`） | 18 | 18 | 0 | 0 |

---

## 3. 复算核对

`node scripts/freeze-rc-manifest.cjs --verify` 重算全部文件摘要、目录摘要与上述计数并与清单逐项比对：

- 结果：**`VERIFY OK (all digests and counts match the freeze manifest)`，exit 0**（复算后清单文件 sha256 不变：`c6f69805ee84dec099e9cd802cc3e1f89ed9220cd9ea94db175463ee98a94f8f`）。
- 复算实测：四包测试 336/21/113/200（pass 全等、fail 0）、`verify-all` 23/23、夹具 42/61/62/65 全 PASS、回滚测试 18/18、上游引擎 `@deepseek-ai/dsh-root 0.2.2-rc.5 @ 9c2670d3bce5`（clean）——与 §2 逐项一致；四包文件的逐文件 sha256 与目录摘要、36 项交付材料摘要全部复现。

---

## 4. RC 缺陷处置

- **D30 预 RC 的失败项 = 0**（`verify-all` 23/23，无 `FAILED:` 段）。本票冻结实跑沿用同一聚合入口，结果见 §2.2。
- **预 RC 登记的两项整改（R-01 → D26、R-02 → D29）已在对应泳道完成**：
  - R-01（D20 新参数未接线到 HTTP/cordis 入口）：D26 在 `http.ts` / `cordis.ts` / `service.ts` 接线并新增 `d26-entry-wiring.test.ts`、`d26-freeze-outbox.test.ts`，本轮四包实跑覆盖并通过。
  - R-02（D23 工具面 legacy 激活路径未收口）：D29 在 `packages/platform-knowledge` 收口并按 Principal 分权，新增 `publish-consume-activation.test.mjs`、`publish-consume-release.test.mjs`，本轮 knowledge 实跑覆盖并通过。
- **本票新增缺陷：无**（冻结生成与复算均零失败；未发现 P 泳道范围内需改实现的新缺陷）。
- **D30 登记的已知缺口 G-01–G-06 不属于本票授权修复范围**：仍按原登记状态转交对应泳道（G-01/G-02/G-03 P 泳道、G-04 B 泳道、G-05 D13/D06、G-06 Q 泳道观察）。本冻结**不宣称**这些缺口已关闭，也不以清单全绿冲抵它们。

---

## 5. 回滚证据（实跑）

- **命令与计数**：见 §2.4（`packages/platform-control` 内实跑，exit 0、fail 0）。
- **断言内容**（只读核对测试源码，未改实现）：
  - `tests/d26-freeze-outbox.test.ts:181`「D26/rollback: 默认发布指针回滚只改新 Work 的路由，旧 Run 的冻结引用原样不变」——回滚切换默认路由，不改写既有 Run 的冻结引用。
  - `tests/default-release.test.ts:206`（R6）与 `tests/review-provenance.test.ts:131`、`:270`（R6 + 同源 API）——已撤回版本不可成为默认；撤回、默认切换、回滚是三类独立写入。
  - `tests/w6-extension-drill.test.ts:113`（W6/R6）——默认切换后回滚、运行中 Run：仅新 Work 路由变化，原有锁保持。
- **口径**：这是**合成环境**的回滚行为证据（`ENGINEERING_VERIFIED`），不替代目标环境的发布/回滚演练；D26 的发布候选与 outbox 对账证据仍以 D26 自身产物为准。

---

## 6. 交付材料构成（不可变交付集）

清单 `deliveryMaterials[*]` 逐项给出 `kind`（file/directory）、`digest`（文件 sha256 或等价 `directoryDigest` 目录摘要）与文件数；下表为构成与摘要**前缀核对**，完整摘要在清单内：

| # | 材料 | 类型 | 文件数 | 摘要（sha256 / directoryDigest） |
|---:|---|---|---:|---|
| 1 | `platform-control/package.json` | file | 1 | `9261760783f597ac34fee35df0798f3bc6d74bda046967e0e7339ce378b1d0eb` |
| 2 | `platform-control/src` | directory | 36 | `c66f36c886d50f26d86bb7d8a079d460dc51c647e9b2c51b65ea76cd2761bdf5` |
| 3 | `platform-control/tests` | directory | 64 | `ea2090a7c5ae72ed25c67749aedcc55618c69dccd6788e9f6ae23e3b6ee379a4` |
| 4 | `platform-control/build.mjs` | file | 1 | `ebde17db7543eb13963f38ecd7140f1af0283380294d68349a1152f7e00c92cc` |
| 5 | `platform-control/README.md` | file | 1 | `193dcc4cdb47c33b23a93fe10310a9d4bbf5624dfa1ca9ca3f3b540b0eaf689a` |
| 6 | `platform-control/lib` | directory | 14 | `3f32126f9a1b848014903dbb8378111ec5882bff01cf97ce1f34b3bedd0f082d` |
| 7 | `platform-identity/package.json` | file | 1 | `c6d05386bdbb5f8111442cb17cca1c7f1c057375a021c5ac2843bee789e73b98` |
| 8 | `platform-identity/src` | directory | 4 | `85d9157a51a111042a13c9c017d303e2e9a5e681a4cd200999c459e632492b8c` |
| 9 | `platform-identity/tests` | directory | 3 | `36130ede80930035d4d6c5404731b2b1ba027cfda088cc4519a201d578d31553` |
| 10 | `platform-identity/README.md` | file | 1 | `cdd928984405f52e1f98f18d85061a46038cdd0d6dab98aa63338945af2c5885` |
| 11 | `platform-knowledge/package.json` | file | 1 | `068bfd6793c34003a3d3bc3adef2d9b1444615835b0eeca4b0569af7652e4b44` |
| 12 | `platform-knowledge/src` | directory | 20 | `02834be056e57808642e20bc9511c3671fd315767ea056ea0b6c01f77c510ea9` |
| 13 | `platform-knowledge/tests` | directory | 36 | `e2e5ab17cdf33223274701db33fe033f558ea6dcd4177c790064b597cd77cf59` |
| 14 | `platform-knowledge/build.mjs` | file | 1 | `8b284957fe1e86b5321642e775a663ec5b2efe48465361521a226ddf798c0ad2` |
| 15 | `platform-knowledge/README.md` | file | 1 | `792a67fefe6efb355cae0216a4eebfb4dae69247f487cf5c4c48eed94489c269` |
| 16 | `platform-knowledge/lib` | directory | 4 | `19693dadad62f5779cb79565c624ef0cb876a8fae02e23fed019ee4ce8faa8ef` |
| 17 | `platform-workbench/package.json` | file | 1 | `6484308268d0c513a840eb902030857dc406fe9443e71f125589a6218d1af148` |
| 18 | `platform-workbench/src` | directory | 32 | `1136a1e8cad424e489f1b6a48d7c6c0f983e876e7cb15f8f69842449a5d4ef47` |
| 19 | `platform-workbench/tests` | directory | 24 | `c1d0a90a98a0cdfe09a7ea900b36bde9ac93abaf5fa7781581bf7b16badb0d16` |
| 20 | `platform-workbench/build.mjs` | file | 1 | `31f83568b667340ca17554aa93cd8910431efd63d93a20be61787ca32098d5d4` |
| 21 | `platform-workbench/README.md` | file | 1 | `c884023a78736997faaa76a293f457a44d6ba2cb522c0f3b1272fd0be0f67373` |
| 22 | `platform-workbench/lib` | directory | 4 | `bfcd4e2a33bbfafccebf290e1dc134fcae08443a8ba289a677c424372cf9695f` |
| 23 | `scripts/freeze-rc-manifest.cjs` | file | 1 | `d03993bee6495e5c3cba127edf5b18390991f5fb414303f7f0b799bb6626c33b` |
| 24 | `scripts/verify-all.cjs` | file | 1 | `702fa6341eef162fe6b2d7f9da07bfd6c1e195d36f79ff97d983b953adf01166` |
| 25 | `scripts/check-development-standard.mjs` | file | 1 | `0a7bb7dc5d5d2d7bd261fa18a63101d5095aa253bafc6d2b9182e5d38559f672` |
| 26 | `scripts/verify-applications.mjs` | file | 1 | `91f476d6d31634dcabc8423c314b86ae0ff1549c2623d2242f7e47a688f978c4` |
| 27 | `scripts/boundary-baseline.json` | file | 1 | `5083c9ef13266a676f2970856ce5aee8e6584b513b8abb2e4d1248a5239b562a` |
| 28 | `fixtures/s1-pilot` | directory | 17 | `5597f6a589144de73b1cf089463f85dad40ad9b75cc50b6e248b1f95f7d7dd0a` |
| 29 | `fixtures/s1-qc` | directory | 5 | `05d959225e3b63406129f983c1a0983ebdd4b64f037ec7a143d06264d82413bd` |
| 30 | `fixtures/s1-rehearsal` | directory | 7 | `a6990baddbecb7feea7899f62d1f054297f412b2ab1264c7275df1cea6b8b154` |
| 31 | `fixtures/s1-listing-rerun` | directory | 5 | `3bf07f01665fb0ff91bb848eaad48fb4785db9209e650012886e28ff20f984ac` |
| 32 | `docs/DEV-D01-BASELINE-FREEZE.md` | file | 1 | `df9b49840c6b73c918352bbbecc702964f71dfe9227079c9cefc8c062c7cbf93` |
| 33 | `docs/DEV-D30-PRE-RC.md` | file | 1 | `218efa8cf534a5e511368238440c0b178eb4f1effcc8fd648a542bffad86e398` |
| 34 | `docs/DEV-S1-DECISIONS.md` | file | 1 | `a368c82f0f2227e8cba5ab5afae5405b743692b4dd2e8a302c3c5d5dbd29c9fe` |
| 35 | `docs/DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md` | file | 1 | `a439e9ebcd297090c7bbe0348a52f3a321f3a84dae71e4b6f4c6ce3cc5b2fe5a` |
| 36 | `evidence/s5` | directory | 2 | `e25249512b35e27a73e731fcd325fb9dcbf78c1de22691c023e26d529bb1adfb` |

> 说明：`docs/DEV-D32-RC-MANIFEST.md`（本文件）记录清单自身的 sha256，因此**不纳入清单自身的交付摘要**（避免自引用）；本文件摘要见交付报告与 D37 交接。四包 `src`/`tests` 的**逐文件** sha256 见清单 `packages.<pkg>.files[*]`。

---

## 7. 给 D37 的绑定指引（独立 QC 签署）

1. **开始时机**：按任务书，D37 在收到本冻结声明（本文件 + 清单路径与 sha256）后即可开始，不等待其他交接材料。
2. **绑定字段**：D37 的 QC 记录必须原样引用——清单路径 `evidence/s6/rc-freeze-manifest.json`、清单 sha256（§1）、`freeze.head`、四包 `directoryDigests`（`src`/`tests`）、四套夹具目录摘要、上游引擎 `commit`。签署只对**这些值同时成立**的构建有效。
3. **变更处理**：任一被绑定摘要或计数变化 → 先运行 `node scripts/freeze-rc-manifest.cjs --verify` 取证非零退出，再做影响评估；**不得移植旧签署**。重锁后须重新生成清单、更新 §1–§3 并通知 D37/D36。
4. **证据上限**：本清单只证明「该快照上这些合成检查实际通过」。QC 用例、目标环境用例与阈值（TH-01..TH-15、RTO/RPO）仍按 D30 §4 的 `BLOCKED`/`NOT_RUN` 口径另行取证；清单全绿不得被引用为目标环境或放行证据。
5. **数值核对**：D37 需要分母/计数时直接读清单字段（`packages.*.counts`、`verifyAll.passed/total`、`fixtures.*`、`rollback`），不要引用本文件正文的转写值。

---

## 8. 改动文件与限制

### 8.1 改动（仅新增；未提交/未推送/未切分支）

- 新增 `scripts/freeze-rc-manifest.cjs`（生成/复算冻结清单）
- 新增 `docs/DEV-D32-RC-MANIFEST.md`（本文件）
- 生成 `evidence/s6/rc-freeze-manifest.json`（脚本产物，冻结清单本体）

未改业务实现源码（未发现 P 泳道范围内需修复的缺陷）；未改 fixtures / evidence/s3–s5；未启动服务/浏览器；未读真实临床正文。

### 8.2 限制

1. 结论上限 `ENGINEERING_VERIFIED`（本机合成）；不含 `ENVIRONMENT_VERIFIED` / `BUSINESS_QC_VERIFIED` / `PILOT_APPROVED`。
2. 工作树含在途未提交改动：清单绑定的是**该快照**而非任何提交；工作树 `lib/` 构建产物随 `verify-all` 重建后取摘要，跨机器复算要求同一 Node 版本与依赖安装状态。
3. 复核为 `--verify` 机械复算，非独立人工 QA；D36 见证与 D37 独立 QC 另行执行。
4. 未执行夹具之外的真实数据/模型/远端 CI/RTO-RPO；D30 §4 的 `BLOCKED`/`NOT_RUN` 结论不变。
5. 未读真实项目数据（声明见文首「数据边界声明」）。

---

*DEV-D32 RC 冻结声明 · v0.1 · 2026-11-26 · 清单 `evidence/s6/rc-freeze-manifest.json` 可复算；缺陷处置：无新增缺陷，R-01/R-02 已由 D26/D29 完成，G-01–G-06 仍按原登记状态。不构成放行依据。*