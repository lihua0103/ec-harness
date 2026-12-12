# DEV-D36 · QA 见证复验与限定试点决定（S6 · Q 泳道 · 最后一票）

> **历史代际，仅存档**（2026-12-08 评审包拷贝；权威文本在 `docs/` 原位；现行架构单一入口：[01-系统架构设计](../../01-系统架构设计.md)）。

**文档性质（先读此段）**：本文件是 **QA 见证记录 + 试点决定**。它记录本会话**亲自实跑**的验证命令与真实输出（§1），按试点验收清单（仓库原位 `ENTERPRISE-AGENT-PILOT-ACCEPTANCE.md`）的 P0/P1 逐条判定（§2），给出**限定试点决定**（§3），并把 37 票交付物与遗留项交接出去（§4）。**本文件不代签、不构成生产批准**；§5 签署区留空，由平台、IT/部署、业务负责人与 QA 填写。结论上限为 `ENGINEERING_VERIFIED`（本机合成）；`ENVIRONMENT_VERIFIED` / `BUSINESS_QC_VERIFIED` / `PILOT_APPROVED` 均未取得。

**数据边界声明**：本票只读 `docs/`、`evidence/`、`fixtures/` 与源码清单，实跑命令只使用仓库内**合成夹具**与单测。**未读**任何真实临床正文、`.runtime` 下真实项目目录/数据库、真实知识库 sqlite 内容、`audit-private.json`/`review-private.txt` 及备份正文。本文不含任何真实项目数据、凭据或 token。

| 项目 | 值 |
|---|---|
| 文件编号 | DEV-D36（开发文档编号，非受控质量文件编号） |
| 版本 | v0.1 · 2026-11-26 |
| 工单 | D36 · DP13/15 · S6 · Q 泳道 · 6 人日 · 开始依赖 D32/D33/D34/D35/D37（签署前置）；判定依赖其全部交付 |
| 状态 | `WITNESSED-UNSIGNED` — 见证已执行；**决定：真实项目数据与员工真实试点不放行**；签署未发生 |
| 环境 | 本机合成 `local-dev`，Node **v24.9.0**（`.nvmrc`），Windows 11，分支 `feat/enterprise-platform-20261125`，HEAD `5e695966446546621900ef243d0f9300eee6211f`（工作树含在途未提交改动；**未提交、未推送、未切分支**） |
| 执行主体 | D36 Q 泳道执行会话（本机）。角色为 **QA 见证者**；不是独立业务 QC，不替代 D37 签署 |
| 产出 | 本文件（唯一写入） |
| 不在本票范围 | 改实现代码、改夹具/证据、修复已知缺口、启动服务/宿主/浏览器、真实模型调用、真实数据、提交/推送/切分支、代签任何结论 |

---

## 1. QA 见证实测（本会话亲自执行，不引用他票自报）

> 见证口径：以下计数与结论**只来自本会话实际执行命令的输出**。D32 文档、D33–D35 文档中的计数仅用于**交叉核对**（§1.5），不作为本节证据。执行时间见各行 UTC 时戳。

### 1.1 环境

| 项 | 实测值 |
|---|---|
| Node | `v24.9.0`（满足 `.nvmrc` 与 `verify-all.cjs` 的 `>=24.9.0` 校验） |
| 平台 | Windows 11（`win32-x64`） |
| 仓库 HEAD | `5e695966446546621900ef243d0f9300eee6211f` |
| 分支 | `feat/enterprise-platform-20261125` |
| 工作树 | 含在途未提交改动（见证开始时 `git status --porcelain`：51 修改 + 85 未跟踪，共 136 项；本文件落盘后未跟踪数 +1） |
| 上游引擎 checkout | `upstream/deepseek-harness-git` @ `9c2670d3bce5275e0d1610272958121af87787bb`（`@deepseek-ai/dsh-root 0.2.2-rc.5`） |

### 1.2 聚合门禁：`node scripts/verify-all.cjs`

| 项 | 实测 |
|---|---|
| 命令 | `node scripts/verify-all.cjs`（仓库根） |
| 时间（UTC） | `2026-11-26T08:06:34Z` → `08:15:21Z`（约 8 分 47 秒） |
| 末行 | `23/23 verification commands passed (packages, tooling and prototypes are distinct checks).` |
| 退出码 | **0** |
| 失败段 | **无**（日志中无 `FAILED:` 段；两处含 "credential-expired" 的文本是 D21 用例的事件说明，非失败） |

覆盖：7 个包 + 4 个插件 + 1 个 app + 9 个工具/门禁 + 2 个原型（原型计入命令数，不计产品验收）。与 D30/D32 相同入口、相同总数；本会话独立实跑得到同一结论。

### 1.3 冻结复算：`node scripts/freeze-rc-manifest.cjs --verify`

| 项 | 实测 |
|---|---|
| 命令 | `node scripts/freeze-rc-manifest.cjs --verify`（仓库根；前置 Node 目录在 PATH） |
| 时间（UTC） | `2026-11-26T08:21:09Z` → `08:32:36Z`（约 11 分 27 秒） |
| 结论行 | `VERIFY OK (all digests and counts match the freeze manifest)` |
| 清单 sha256（复算后，文件未改写） | `c6f69805ee84dec099e9cd802cc3e1f89ed9220cd9ea94db175463ee98a94f8f`（与 D32 声明同值） |
| 退出码 | **0** |

复算过程重新执行了全部计数面（脚本实际输出，原文摘录）：

```text
platform-control: tests 336 / pass 336 / fail 0 / skipped 0 / exit 0
platform-identity: tests 21 / pass 21 / fail 0 / skipped 0 / exit 0
platform-knowledge: tests 113 / pass 113 / fail 0 / skipped 0 / exit 0
platform-workbench: tests 200 / pass 200 / fail 0 / skipped 0 / exit 0
verify-all: 23/23 passed / exit 0
fixture s1-pilot: PASS (42 checks) / exit 0
fixture s1-qc: PASS (61 checks) / exit 0
fixture s1-rehearsal: PASS (62 checks) / exit 0
fixture s1-listing-rerun: PASS (65 checks) / exit 0
rollback tests: tests 18 / pass 18 / fail 0 / exit 0
upstream: @deepseek-ai/dsh-root 0.2.2-rc.5 @ 9c2670d3bce5 clean=true
```

含义：**该工作树快照上，全部被绑定摘要、目录摘要与实跑计数与冻结清单逐项一致**；四套夹具合计 **230 项 check** 在本会话复跑中全部 PASS。若任一值漂移，`--verify` 会非零退出——本次为零。

### 1.4 四包测试套件计数（独立执行，不依赖 freeze 脚本捕获）

> 环境注记（可复现性）：本机 Git Bash 下直接 `npm run test` 会因 PATH 缺少 Node 目录而报 `'node' 不是内部或外部命令`（首轮实测 exit 1，未产生计数）。按 D32 交接 #3 的已知坑，前置 `export PATH="/d/package/Nvm/nodejs:$PATH"` 后重跑，四包全部 exit 0。这与 D32 生成器内置的 PATH 处理一致；不是代码缺陷。

| 包 | 命令 | tests | pass | fail | skipped | duration | exit | 完成时刻（UTC） |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `platform-control` | `npm run test` | **336** | 336 | 0 | 0 | 94.7 s | 0 | `08:19:48Z` |
| `platform-identity` | `npm run test` | **21** | 21 | 0 | 0 | 1.6 s | 0 | `08:19:54Z` |
| `platform-knowledge` | `node --test "tests/*.test.mjs"` | **113** | 113 | 0 | 0 | 14.8 s | 0 | `08:20:10Z` |
| `platform-workbench` | `npm run test` | **200** | 200 | 0 | 0 | 15.5 s | 0 | `08:20:37Z` |
| **合计** | — | **670** | **670** | **0** | **0** | — | 0 | 批次 `08:18Z → 08:20:39Z` |

计数与 D32 声明（336/21/113/200）**逐包相等**；本会话为独立执行（另一进程、单独日志），非引用。§1.3 的 freeze 复算在另一进程中对同一四包重跑并捕获同值，两份独立结果一致。

### 1.5 与 D32 / D37 记载的交叉核对

| 核对项 | D32 声明值 | 本会话实测 | 一致 |
|---|---|---|---|
| 清单路径 | `evidence/s6/rc-freeze-manifest.json` | 存在 | 是 |
| 清单 sha256 | `c6f69805ee84dec099e9cd802cc3e1f89ed9220cd9ea94db175463ee98a94f8f` | 同值（`sha256sum` 实测） | 是 |
| 生成器 sha256 | `d03993bee6495e5c3cba127edf5b18390991f5fb414303f7f0b799bb6626c33b` | 同值 | 是 |
| `verify-all` 入口 sha256 | `702fa6341eef162fe6b2d7f9da07bfd6c1e195d36f79ff97d983b953adf01166` | 同值 | 是 |
| D32 文档 sha256 | `a70e7d3dd18ab6ccf3527ebeda1fa700bb8115b8267cb3378e5f4745e301fb19` | 同值 | 是 |
| 四包计数 | 336 / 21 / 113 / 200 | 见 §1.4 | 见 §1.4 |
| `verify-all` | 23/23 | 见 §1.2 | 见 §1.2 |
| 冻结复算 | `VERIFY OK`，exit 0 | 见 §1.3 | 见 §1.3 |
| 冻结时间 | `2026-11-26T07:53:39.348Z` | 清单 `freeze.generatedAt` 同值 | 是 |
| 夹具清单 sha256（D37 §3.2） | s1-pilot `ac35d337…688788`；s1-qc `09770213…58afa`；s1-rehearsal `9ca2bdc4…54a40`；s1-listing-rerun `20982f27…4a2af9` | 四个 `MANIFEST.json` 的 `sha256sum` **逐值相同** | 是 |

**D37 绑定状态的事实更正（QA 见证发现）**：`docs/DEV-D37-QC-SIGNOFF.md` §3 记「`BLOCKED`（清单本体未就绪）」，其检查时点为 07:16Z；D32 清单实际生成于 **07:53:39Z**，晚于 D37 的检查。D37 未回填 §3、未重绑，其签署字段仍全部留空。**结论：D37 的「QC 终验」仍为 `PREPARED-UNSIGNED`，锁定 RC 绑定未按 D32 §7.3 完成，QC-01/02/03 无签署结论。** 本文件不代 D37 重绑或签署；该重绑归 D37 责任人。

**补充见证（非本票验收命令，顺手实跑）**：`node evidence/s3/check-evidence.mjs --self-test` → `[self-test] 21/21 passed`，exit 0；`node scripts/check-development-standard.mjs` → `DEVELOPMENT STANDARD CHECK PASSED`（ratchet 登记 23 / 命中 23 / 新增违规 0；67 处 exports 不稳定导入提示不计失败），exit 0。

另外两处见证观察（只登记，不修改）：

- `evidence/s6/rc-freeze-manifest.json` 的 `bounds.note` / `bounds.dataBoundary` 两个字符串在文件中为乱码（写入时编码不一致），不影响摘要与计数复算，但作为交付材料可读性缺陷登记，归 D32 泳道修正后重冻结。
- `docs/DEV-D31-LISTING-BATCH-RERUN.md` 头部引用 `docs/DEV-D22-*`，该文档不存在（D22 交付为代码与测试）；引用缺陷归 D31/D22 泳道。

### 1.6 见证边界

1. 本见证只证明「该工作树快照上，上述命令实际通过、计数如上」。**它不是独立 QC**（D37 另负其责），不构成 `BUSINESS_QC_VERIFIED`，也不构成目标环境结论。
2. 见证未启动控制面/工作台/宿主/浏览器，未连真实模型，除合成夹具内的 R 执行（由 `verify-all` 驱动 `dm-listing` 合成用例）外未执行任何临床链路，未使用任何真实项目数据。
3. 清单全绿**不能**被引用为目标环境、真实数据或放行证据（验收清单判定规则原文见 §2.0）。

---

## 2. 试点 P0 逐条判定

### 2.0 判定规则（照试点验收清单（仓库原位 `ENTERPRISE-AGENT-PILOT-ACCEPTANCE.md`）原文）

> **判定规则：** 适用 P0 有 `FAIL`、`BLOCKED`、`NOT_RUN` 或缺证据，不放行对应范围；不能用 P1 通过、本机演示、模型自报或单元测试冲抵。未通过身份隔离的环境只可用于获准的合成/公开资料演练，不开放真实数据。试点放行不是生产批准；扩大数据、用户、区域或能力范围时重新评估受影响用例。

### 2.1 P0 — 试点放行门槛（10 条）

| ID / 主责 | 本会话可用的唯一证据（工程/合成） | 目标环境证据 | 判定 | 依据 |
|---|---|---|---|---|
| **ID-01** · IT/平台 | 控制面 336/336 含 `identity-authz`/`http`/`projects`/`work-inputs-http`/`query-search` 子集；身份包 21/21 | **无**（无 IdP 测试租户、无两名员工/两项目；门闩 G-02） | **NOT_RUN** | 无访问矩阵、无跨范围服务端拒绝的实测响应与审计引用；替身目录不计通过 |
| **ID-02** · IT/平台 | 控制面含 `governance`/`lease`/`dispatch-idempotency` 与 D21 故障注入 5 文件（在 336 内） | **无**；撤权时限 `TH-11` 未签署 | **NOT_RUN** | 无撤权时间线、无进程结局证据；阈值未签按 `NOT_RUN` 折算 |
| **ISO-01** · IT/部署 | `worker-isolation`/`child-worker` 子集 + `setup-worker-profile` 4/4；`ENG-ISO-02`（`verifyReleaseEnvelope` 运行面接线）仍为工程 `BLOCKED` | **无**（无目标执行域；门闩 G-03） | **NOT_RUN** | 独立进程/profile 本身不算隔离证明；无正反向资源策略实测 |
| **REL-01** · 部署/平台 | `release-envelope`/`artifact-verify`/`release-manifest` 子集 + 应用注册 4/4 | **无**（无独立候选部署；G-01/G-02 生成器/运行面集成缺口） | **NOT_RUN** | 无预检、激活/拒绝/回退记录与回退后实测 |
| **RUN-01** · 平台/部署 | `dispatch-idempotency`/`lease`/`frozen-input`/`settlement-admission-*` 子集 | **无** | **NOT_RUN** | 无提交快照与实际装配记录的对比；无法证明"不能取得原组合即明确失败" |
| **RUN-02** · 平台/部署 | D21 故障注入（重启/退出证据）在 336 内；D33 备份演练 11/11（引用） | **无**；RTO/RPO（`TH-12/13`）未冻结 | **NOT_RUN** | 无真实中断/重启的尝试时间线、恢复报告与摘要核对；阈值未签 |
| **UX-01** · 平台/业务 | 工作台 200/200 含 `host-hardening`/`deliverable-states-employee`/`pointers`/`submission-observer`；D34 合成回归 82/82（引用） | **无**；D34 W-01…W-07 全部 `NOT_RUN` | **NOT_RUN** | 无真实宿主的刷新/断线/历史重进/下载摘要核对记录 |
| **QC-01** · DVP 独立 QC | 仅 D24 模板（未执行）、D25 程序彩排（`NOT_RUN`）；`TH-01/02/03/04` 全未签 | **无** | **NOT_RUN** | 无受评 Run/工件/独立签署；无任何执行级证据 |
| **QC-02** · Listing 独立 QC | 引擎层 9 用例（D31）与 D37 夹具侧 230 项 checks（引用 D37 §2.1）；无冻结 R 程序；D25-P-09/P-10/P-11 三条 BLOCKING 仍 `OPEN`（D19 未出 v0.2） | **无**；独立 R 复跑 `NOT_RUN` | **NOT_RUN** | 无独立运行日志、无对账对象、无工件摘要签署 |
| **QC-03** · 业务/平台 | 仅 D24 模板；依赖已完成 QC-02 的旧批次，尚不存在 | **无** | **NOT_RUN** | 无旧结论、无换批后不继承实测、无审计倒查样例 |

**P0 汇总**：`PASS` 0 · `FAIL` 0 · `BLOCKED` 0 · **`NOT_RUN` 10** · `N/A` 0。**0 条具备目标环境（`ENVIRONMENT_VERIFIED` 及以上）证据。**

### 2.2 P1 — 扩规模前验收（3 条）

| ID / 主责 | 通过条件（摘要） | 本会话证据 | 判定 |
|---|---|---|---|
| **EXT-01** · 平台/插件维护者 | 用一个不同类型插件验证登记/装配/运行/声明式展示/卸载，平台不加插件 ID 分支 | 无（现有 4 插件同域，未做异构插件接入演练） | **NOT_RUN** |
| **EVAL-01** · 平台/独立 QC | 回归与保留用例分开、Agent 不接触答案、同模型同预算有/无对照、知识候选按批准验证器判定 | 无（未启动模型、未做对照评测；D35 §3.4 真实 B/K 评测 `NOT_RUN`） | **NOT_RUN** |
| **OPS-01** · 平台/IT | 实际模型路由/耗时/用量/失败原因/QC 结论可关联；未知用量标 `unknown`；地区路由与留存核对 | 无（`/api/metrics` 仅进程内快照；无目标环境路由与留存证据） | **NOT_RUN** |

**P1 汇总**：`PASS` 0 · **`NOT_RUN` 3**。P1 不参与本次放行判定（规则原文：P1 通过不能冲抵 P0）。

---

## 3. 试点决定

### 3.1 决定（按证据如实给出）

| 范围 | 决定 | 上限 |
|---|---|---|
| **工程候选（本机合成/公开资料）** | **通过（仅限合成/公开资料范围）** — `ENGINEERING_VERIFIED` | §1 实跑命令在该快照上通过；可作为内部开发与合成演练基线 |
| **真实项目数据** | **不放行** | P0 10 条全 `NOT_RUN`；身份/隔离未验；知识库审计暂停且 58 条未验收命中未处置 |
| **员工真实试点（真实身份/真实资料/真实模型）** | **不放行** | 同上 + D37 独立 QC 未签署、D19 三条 BLOCKING 未关、阈值未签 |
| **生产** | **不在本决定范围** | 试点放行不是生产批准 |

依据（判定规则原文，§2.0）：适用 P0 存在 `NOT_RUN`/缺证据 → **不放行对应范围**。10/10 条 P0 均为 `NOT_RUN`，故真实数据与员工试点整体不放行；合成/公开资料范围内的工程验证不因 P0 未通过而被否定，也不因此升级为业务结论。

### 3.2 当前允许的使用范围（受限）

- 仅限**本机/受控开发环境**内的合成与公开资料：四套合成夹具、包级测试、`verify-all` 聚合门禁、备份恢复合成演练、知识链合成套件。
- 不得接入真实临床资料、真实受试者数据或真实项目库；不得把本文件的"通过"表述为"可放行/已验收/已复核"。
- 知识库写入仍受 D35 第一章铁律约束（只沉淀去项目化经验，不存项目固定数据）。

### 3.3 解除条件清单（全部满足才可重评真实试点）

| # | 解除条件 | 负责方 | 所需证据（最低） | 对应 P0/门闩 |
|---|---|---|---|---|
| **C-1** | **IT 身份与隔离验收** | IT / 部署 + 平台（负责人：待公司登记） | 目标环境两名员工/两项目的访问矩阵与脱敏响应、跨范围服务端拒绝、审计引用（ID-01）；运行中撤权的撤权时间线 + 授权决策 + 进程结局（ID-02，`TH-11` 已签）；实际执行域的目录/网络/凭据正反向实测与相邻 Run/控制面隔离（ISO-01）；门闩 `G-02`/`G-03`/`G-05` 解锁 | ID-01、ID-02、ISO-01 |
| **C-2** | **目标环境实测（发布/Run/宿主）** | 部署 / 平台 / 业务 | 独立候选部署的预检、激活/拒绝/回退记录及回退后实测（REL-01）；冻结发布/计划/模型/知识引用与提交快照对比（RUN-01）；真实中断/重启的尝试时间线、恢复报告、`TH-12/13` 冻结后的 RTO/RPO 核对（RUN-02）；D34 W-01…W-07 全部按清单填写并留证（UX-01）；D33 §6 的 N-01…N-14 逐条取证；**部署须证明** `serviceAuthenticator` 已配置、知识绑定策略非 `development-double`（D35 §2.7-1/2/4） | REL-01、RUN-01、RUN-02、UX-01 |
| **C-3** | **真实模型切片** | 平台 / 业务 | 用获准的公司内部模型路由，冻结输入上完成 DVP 生成与 Listing 生成的受评 Run；成功请求日志（不采信模型自报）证明路由与模型；工件/输入摘要与发布引用；生成质量按 `TH-xx` 判定（签后） | QC-01、QC-02 的输入前提；EVAL-01 |
| **C-4** | **独立 QC 签署** | 业务评阅人 + QA | D19 出 v0.2 关闭 D25-P-09/P-10/P-11（或业务明文裁定替代口径）；`TH-01…TH-15` 由业务提出、QA 批准；独立人员/环境/运行完成 DVP 与 Listing 复核；D37 §4 签署字段全部填写并引用 D32 冻结清单（含清单 sha256、四包 directoryDigests、夹具目录摘要、上游 commit）；D37 §3 重绑为 `BOUND` | QC-01、QC-02、QC-03 |
| **C-5** | **知识库审计恢复** | 主会话 / 用户 + IT | 无锡桌面模型路由自 8787 修至 **8788**；以 CC Switch `proxy_request_logs` 或网关日志的成功请求证明会话由获准的公司内部模型提供服务（不以模型自报为准）；用户重新授权读取/分类范围；4 库漂移检查与重做一致备份；58 条未验收命中（45 去项目化 + 13 固定数据违规）逐条批准后的处置记录；种子重导入与检索一致性复核 | 真实数据使用前置（D35 §4.4、C-1 的数据授权面） |

补充（属解除的必要条件，不单列第 6 条）：`ENG-ISO-02` 运行面接线（G-01）、生成器运行集成（G-02）、审计字段缺口 G1–G7（G-03）、D25 三条 BLOCKING（G-04）、D25 观察 O-01–O-03（G-05）闭合与否，按 D30 §3.3 对 `ISO-01`/`REL-01`/`RUN-01`/`QC-01`/`QC-02` 的影响在 C-1/C-2/C-4 内一并取证。

### 3.4 复评规则

- 任一被绑定摘要、计数或冻结清单变化 → 先跑 `node scripts/freeze-rc-manifest.cjs --verify` 取证非零退出，再做影响评估；**不得移植旧见证/旧签署**，本决定随清单失效而失效。
- 解除条件按 C-1→C-5 逐条关闭；每条关闭须附证据引用与签署人。扩大数据、用户、区域或能力范围时，按验收清单规则重新评估受影响用例。
- 本决定的**到期日**：未登记（由放行负责人按公司流程设定）；在 C-1…C-5 全部关闭前，本决定保持"真实数据/员工试点不放行"。

---

## 4. 交接清单

### 4.1 37 票交付物索引

> 交付形态分四类：**文档**（`docs/DEV-D*.md`）、**证据/模板目录**（`evidence/`）、**冻结夹具**（`fixtures/`）、**实现+测试**（`packages/*`、`plugins/*`、`scripts/*`，其文件级摘要与计数见 `evidence/s6/rc-freeze-manifest.json`）。D08–D17、D20–D23、D26、D28 未单独出文档，交付为实现与测试，按 RC 清单 `packages.<pkg>.files[*]` 的 sha256 与四包计数溯源。

| 票 | 泳道 | 交付物 | 形态 |
|---|---|---|---|
| D01 | P | `docs/DEV-D01-BASELINE-FREEZE.md` + `docs/UPSTREAM-BASELINE.md` | 文档 |
| D02 | P | `docs/DEV-D02-PACKAGE-BOUNDARY-PLAN.md` + `scripts/boundary-baseline.json` | 文档 + 基线 |
| D03 | I | `docs/DEV-D03-IDENTITY-ISOLATION-DESIGN.md` | 文档 |
| D04 | W | `docs/DEV-D04-NATIVE-SEAM-MATRIX.md` | 文档 |
| D05 | K | `docs/DEV-D05-KNOWLEDGE-BINDING-CONTRACT.md` | 文档 |
| D06 | Q | `docs/DEV-D06-QA-TRACEABILITY.md`（`TH-01…TH-15` 全部待签） | 文档 |
| D07 | B | `docs/DEV-D07-DVP-LISTING-PILOT-SCOPE.md` | 文档 |
| D08 | P | `packages/platform-control/src/{artifact-verify,release-manifest,deployment,delivery,workbench-deploy}.ts`、`tests/{release-envelope,release-manifest,workbench-deploy}.test.ts`、`scripts/workbench-deployment.cjs` | 实现 + 测试 |
| D09 | I | `packages/platform-identity/src/*`、`packages/platform-control/src/{identity-access,policy}.ts`、`tests/{identity-access,identity-authz}.test.ts` | 实现 + 测试 |
| D10 | W | `packages/platform-workbench/employee-web.patch.yml`、`scripts/apply-employee-web-profile.cjs`（+ `.test.mjs`）、`tests/host-profile-rows.test.ts` | 配置 + 测试 |
| D11 | K | `packages/platform-knowledge/src/{binding,access,http}.ts`、`tests/binding-*.test.mjs` | 实现 + 测试 |
| D12 | Q | `scripts/verify-all.cjs`（+ `.test.cjs`）、`scripts/check-development-standard.mjs`、`.github/workflows/verify.yml` | 门禁 + 配置 |
| D13 | B | `fixtures/s1-pilot/`（17 文件，`verify.mjs` 42 项 check） | 冻结夹具 |
| D14 | P | `packages/platform-control/src/{assembly,registry,bootstrap,service}.ts`、`tests/{run-knowledge-binding,dispatch-assembly,assembly}.test.ts` | 实现 + 测试 |
| D15 | I | `packages/platform-control/src/child-worker.ts`、`scripts/setup-worker-profile.cjs`（+ `.test.mjs`）、`tests/{child-worker,worker-isolation}.test.ts` | 实现 + 测试 |
| D16 | W | `packages/platform-workbench/tests/session-run-association.test.ts`、`src/` 关联实现 | 实现 + 测试 |
| D17 | K | `packages/platform-knowledge/tests/{binding-consume-pinned,binding-consume-migrate}.test.mjs` | 实现 + 测试 |
| D18 | Q | `evidence/s3/`（骨架 29 行，全 `NOT_RUN`/`BLOCKED`；`check-evidence.mjs` 自测 21/21） | 证据骨架 |
| D19 | B | `docs/DEV-D19-QC-PROGRAM.md`（v0.1，17 条程序问题全 `OPEN`）、`fixtures/s1-qc/`（61 项）、`evidence/s4/templates/`（QC-01/02/03、RUN-02 模板） | 程序 + 模板 |
| D20 | P | `packages/platform-control/src/{service,store,works,runs}.ts`、`tests/settlement-admission-*.test.ts`、`tests/default-release.test.ts` | 实现 + 测试 |
| D21 | I | `packages/platform-control/tests/fault-injection-*.test.ts`（5 文件 8 例） | 测试 |
| D22 | W | `packages/platform-workbench/tests/host-hardening.test.ts`（14 例）、`src/` 宿主加固实现 | 实现 + 测试 |
| D23 | K | `packages/platform-knowledge/src/{validation-protocol,service,consume}.ts`、`tests/validation-receipt*.test.mjs` | 实现 + 测试 |
| D24 | Q | `docs/DEV-D24-REHEARSAL.md` + `evidence/s4/`（字段映射、模板、登记结构；全部未执行） | 文档 + 模板 |
| D25 | B | `docs/DEV-D25-REHEARSAL-RECORD.md` + `fixtures/s1-rehearsal/`（62 项） | 文档 + 夹具 |
| D26 | P | `packages/platform-control/tests/{d26-entry-wiring,d26-freeze-outbox}.test.ts`、`src/{http,cordis,service}.ts` 接线 | 实现 + 测试 |
| D27 | I | `docs/DEV-D27-DRILL.md` + `scripts/drill-backup-restore.cjs` | 文档 + 演练脚本 |
| D28 | W | `packages/platform-workbench/tests/deliverable-states-employee.test.ts`、`tests/pointers.test.ts`、`tests/submission-observer.test.ts` | 实现 + 测试 |
| D29 | K | `docs/DEV-D29-BK-EVAL-DESIGN.md` + `tests/publish-consume-{activation,release}.test.mjs` | 文档 + 测试 |
| D30 | Q | `docs/DEV-D30-PRE-RC.md` + `evidence/s5/`（25 行执行登记） | 文档 + 证据 |
| D31 | B | `docs/DEV-D31-LISTING-BATCH-RERUN.md` + `fixtures/s1-listing-rerun/`（65 项） | 文档 + 夹具 |
| D32 | P | `docs/DEV-D32-RC-MANIFEST.md` + `evidence/s6/rc-freeze-manifest.json` + `scripts/freeze-rc-manifest.cjs` | 冻结清单 |
| D33 | I | `docs/DEV-D33-OPS-REVIEW.md`（退出清单 25 步、NOT_RUN 14 条） | 文档 |
| D34 | W | `docs/DEV-D34-HOST-ACCEPTANCE-TRAINING.md`（W-01…W-07 全 `NOT_RUN`、培训材料） | 文档 |
| D35 | K | `docs/DEV-D35-KNOWLEDGE-GOVERNANCE.md`（治理手册 + 接线缺口 4 条） | 文档 |
| D36 | Q | `docs/DEV-D36-PILOT-DECISION.md`（本文件） | 文档 |
| D37 | B | `docs/DEV-D37-QC-SIGNOFF.md`（`PREPARED-UNSIGNED`，签署字段留空，§3 绑定待重绑） | 文档 |

**交付材料 36 项摘要**（文件 sha256 / 目录 `directoryDigest`）见 `evidence/s6/rc-freeze-manifest.json` 的 `deliveryMaterials[*]`；D32 文档本身按设计不入清单（避免自引用）。

### 4.2 证据目录索引

| 目录 | 内容 | 状态 |
|---|---|---|
| `evidence/s3/` | D18 证据骨架：29 条登记行（16 工程级 + 13 目标环境用例）、schema、校验器、负测模板、门闩清单 | 全部 `NOT_RUN`/`BLOCKED`；校验器 `--self-test` 21/21 |
| `evidence/s4/` | D24 彩排：字段映射 G1–G7 缺口、QC/RUN 模板、登记结构 | 模板，未执行 |
| `evidence/s5/` | D30 预 RC 执行登记 25 行（每行一次真实执行） | 全部 `PASS`/`ENGINEERING_VERIFIED` |
| `evidence/s6/` | D32 RC 冻结清单（sha256 `c6f69805…`） | `RC_FROZEN`（工程/合成口径） |
| `fixtures/s1-pilot/` | D13 黄金/盲测夹具 | 42 项 check PASS（本会话经 freeze `--verify` 复跑） |
| `fixtures/s1-qc/` | D19 QC 评分模板资产 | 61 项 check PASS（同上） |
| `fixtures/s1-rehearsal/` | D25 彩排资产 | 62 项 check PASS（同上） |
| `fixtures/s1-listing-rerun/` | D31 换批记录 | 65 项 check PASS（同上） |

### 4.3 已知遗留（如实交接，不宣称关闭）

**A. 交接笔记虚报模式（已登记事实，供后续纪律约束）**

| # | 现象 | 事实核对 | 处置 |
|---|---|---|---|
| L-1 | D04 报告称交接笔记写在仓库 `notes/` | `notes/` 仅有 11-23/11-25 旧文件，无任何 D 票笔记；实际写在共享 side-session notes 目录 | 按 S1 决策 #5 记为虚报，不作交付；后续票一律以仓库文件为交付 |
| L-2 | D32 生成器曾把 `git status --porcelain` 的空 `stdout` 当作"工作树干净"（Windows `spawnSync('git')` 空输出） | 生成器已移除该绑定字段，只留 `head` | 已修复；复算不比对脏/净 |
| L-3 | D34 任务书原命令 `tests/host-hardening-*.test.ts` 匹配不到 `host-hardening.test.ts`，字面 68/68 实际少 14 例 | 显式文件名重跑为 82/82 | D34 已如实登记；后续引用 82，不引用 68 |
| L-4 | D37 §3 绑定为 `BLOCKED`（检查时 07:16Z），D32 清单 07:53Z 才生成，D37 未重绑 | 本会话核对：清单与 sha256 已在位，D37 签署仍空白 | 归 D37 重绑并签署；本文件不代签 |
| L-5 | 清单 `bounds.note`/`bounds.dataBoundary` 字符串乱码；D31 引用不存在的 `docs/DEV-D22-*` | 见 §1.5 | 归 D32 / D31 修正；不影响摘要复算 |

**B. 目标环境 NOT_RUN 台账（真实试点前必须逐条关闭）**

| 来源 | 条目 | 数量 |
|---|---|---|
| `evidence/s3/` | 目标用例 `EV-S3-0017..0029`（GOV/ID/ISO 类）+ `EV-S3-0004`（`ENG-ISO-02` 工程 `BLOCKED`） | 14 |
| D30 §4 | 目标环境、真实模型/资料、远端 CI 双 OS、RTO/RPO、夹具复跑 | 5 类 |
| D33 §6 | `N-01…N-14`（运维/告警/停服/轮换/恢复/灾备） | 14 |
| D34 §1/§4 | 宿主 `W-01…W-07` 与真实身份/断线/篡改/排版/受训记录 | 7 + 5 |
| D35 §3.4 | 真实 B/K 评测、跨机消费、目标环境撤回、HTTP service 模式绑定、`verify-all`（本文件已补跑） | 5（其一由本文件关闭为"已跑"） |
| D37 §7 | 真实模型切片、真实项目 QC、独立 R 复跑、复跑 vs 交付、旧产物不覆盖、独立三要素、阈值判定、盲测序列、D32 绑定 | 9 |
| 验收清单 §2 | P0 `ID-01/02`、`ISO-01`、`REL-01`、`RUN-01/02`、`UX-01`、`QC-01/02/03` | 10 |

**C. 工程缺口（未修复，按 D30 §3.3 原登记状态转交）**

- `G-01` `ENG-ISO-02` 运行面接线未完成；`G-02` 生成器运行集成；`G-03` 审计字段 G1–G7；`G-04` D25 三条 BLOCKING（P-09/P-10/P-11）；`G-05` D25 观察 O-01–O-03；`G-06` `accept-knowledge-roles.mjs` A15 通过数写死（本文件 §1 的计数为其提供外部事实）。
- D35 §2.7 四项接线缺口：cordis 未设绑定策略/绑定器（默认 `development-double`）、HTTP `service` 模式无同步绑定器、未配 `serviceAuthenticator` 时服务路由回落员工认证器、`/snapshot/resolve` 企业态须显式关闭。
- D33 §7 运维风险 O-01（`start-control.ps1` 明文密钥）、O-02（派发死信重放仅服务身份）、O-03（无运行时暂停派发开关）、O-04（服务层拒绝不写审计）、O-05（`metrics.read`/`audit.read` 需部署授予）。
- 知识库审计暂停中：58 条未验收命中未处置（45 去项目化 + 13 固定数据违规）；`dsh-home/...knowledge.sqlite-shm` mtime 晚于备份 manifest，恢复前须复核 SHA256 与 `integrity_check`。

### 4.4 本票数据边界声明

| 项 | 事实 |
|---|---|
| 读取范围 | `docs/`（验收清单、D30–D35、D37、审计、S1 决策、backlog/CSV、D19/D06 摘录）、`evidence/` 目录与登记表、`fixtures/` 目录结构、`scripts/` 清单、`packages/*/tests` 文件清单、`package.json` 脚本 |
| 真实临床正文/受试者数据 | **未读** |
| `.runtime` 真实项目目录/数据库 | **未读**（只确认 `.runtime` 存在，未进入） |
| 真实知识库 sqlite / `audit-private.json` / `review-private.txt` / 备份正文 | **未打开** |
| 执行 | 只跑仓库内命令与合成夹具/单测；未启动控制面、工作台、宿主、浏览器；未连模型；未生成 Run |
| 写入 | 只新增本文件；未改实现、夹具、证据目录 |
| 提交/推送/切分支 | 未提交、未推送、未切分支 |

---

## 5. 签署区（留空待责任人填写；本会话不代签）

| 字段 | 值 |
|---|---|
| 试点编号 / 目标环境 / 验收日期 | 【待填】 / 【待填】 / 【待填】 |
| 批准范围（组织、项目、应用版本与场景、数据类别、模型与地区） | 【待填】 |
| QA 见证人（角色 + 签署引用） | 【待填】 |
| 平台负责人（确认 + 日期） | 【待填】 |
| IT / 部署负责人（确认 + 日期） | 【待填】 |
| 业务负责人（确认 + 日期） | 【待填】 |
| 独立 QC 签署引用（D37 §4） | 【待填】（当前：D37 未签署） |
| 决定（不放行 / 仅限指定试点范围） | 本文件 §3.1：真实数据与员工试点**不放行**；工程候选仅限合成/公开资料。签署人确认： |
| 缺陷、限制、责任人、复验条件 | 见 §3.3 C-1…C-5 与 §4.3 |
| 到期 / 复评日期 | 【待填】 |

> 空白即 `NOT_RUN`。在上述签署完成前，本文件只能被引用为「D36 QA 见证记录（`ENGINEERING_VERIFIED`，真实试点不放行）」。

---

## 6. 验收命令（本票实际执行，结果见 §1）

```bash
node scripts/verify-all.cjs
```

```bash
node scripts/freeze-rc-manifest.cjs --verify
```

```bash
cd packages/platform-control && npm run test
```

```bash
cd packages/platform-identity && npm run test
```

```bash
cd packages/platform-knowledge && node --test "tests/*.test.mjs"
```

```bash
cd packages/platform-workbench && npm run test
```

---

*DEV-D36 QA 见证与限定试点决定 · v0.1 · 2026-11-26 · P0 10/10 `NOT_RUN`、P1 3/3 `NOT_RUN`；决定：工程候选仅限合成/公开资料，真实项目数据与员工真实试点**不放行**；解除条件 5 条（C-1…C-5）；签署留空。不构成生产批准。*