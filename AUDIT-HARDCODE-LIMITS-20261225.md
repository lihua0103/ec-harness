# ec-harness 硬编码限制审计（限制 Harness AI 能力与操作的部分）

- 审计对象：`ec-harness`，分支 `feat/arch-remediation-20261217`
- 审计方式：`git fetch origin feat/arch-remediation-20261217` → 建本地分支检出 → **只读定点阅读**（未改任何文件、未提交、未运行测试）
- 日期：2026-12-25

## 0. 分支与 HEAD 实测（与任务描述有出入，先说明）

| 项 | 实测 | 说明 |
|---|---|---|
| 远端分支 tip | `cdd1c19`（"feat: update workspace"） | `git ls-remote` 与 `git log` 双向确认 |
| 任务给定 HEAD `647be23` | 存在，且是 `cdd1c19` 的祖先 | `git merge-base --is-ancestor` 返回真 |
| `647be23..cdd1c19` 差异 | 仅 2 个提交、**只新增 2 份 md**（`ARCH-FULL-PICTURE-20261225.md`、`docs/MCP-ASSESSMENT-ARCH-REMEDIATION-20261225.md`），**零代码差异** | `git diff --stat` = `2 files changed, 621 insertions(+)` |

结论：本报告基于 `cdd1c19` 检出（现工作树分支 `feat/arch-remediation-20261217`），其**代码内容与 `647be23` 等价**；下文行号在两者上均有效。

边界声明：
- 仓库内**不存在**名为「_原始文件」的目录（已 `find` 确认），未读取、未触碰。
- 未读取、未输出任何密钥/凭据值；涉密项只以环境变量名出现。
- 未安装 `node_modules`，未运行任何测试与 `verify-all`，因此**结论均为静态代码结论**；凡属推断处已显式标注「推断」。

---

## 1. 结论摘要

1. **模型与端点基本没有写死**：`worker.provider` / `worker.model` / `worker.maxTokens` / `worker.timeoutMs` 都是部署配置项（`config.ts:309-321`），模型目录由宿主 provider 同步派生（`model-route-sync.ts:144-160`），embedding/rerank 的端点、模型、维度、超时、重试全部是配置（`embedding/config.ts:17-29`）。两处例外：**混合检索总开关 `hybridSearch` 缺省关且不由生成器渲染**（`embedding/config.ts:70-78`、`scripts/lib/model-route-sync/render.cjs:24-30`），以及 **`--seed` 专用合成模型目录写死 `deepseek-flash`/`deepseek-v4-pro`**（`api-cli.ts:175-207`，生产禁 seed）；另有一个探针脚本写死模型名（`probe-harness.mjs:13`）。
2. **真正限制 AI 能力的东西集中在四处**：①**宿主 profile 的 `disabled` 行**（员工/worker 各 8 行与 7 行，禁插件装卸、禁定时、禁目标、禁热重载）；②**默认关闭的安全/学习闸门**（7 个决策开关全 off、学习复盘与积累默认关、`knowledgeCaptureGate` 默认 off）；③**写死的数值上限**（R 执行 120s 封顶、输出表 1 万单元格、产物 64MB、调度每拍 1 条、训练 20 轮/臂）；④**写死在代码里的提示与流程**（`dm-dvp` 45 行 SKILL 文本、`edc-build` 5+5 步流程、角色卡 guidance）。
3. **任务里点到三处旧痕迹，在本分支已不存在**：`dsh-mcp-client` 全仓零命中（仅评估文档提到）；`3099` 仅命中摘要串里的数字片段（`contentDigest` 等），不是端口；`tools/pre-execute` 在**本仓源码零注册**——但**上游 DSH 仍提供该钩子**（`docs/clinical-doc/附件/DeepSeek-Harness-9c2670d/packages/core/tools/src/contracts.ts:402-410`），属「能力在、未接线」。
4. **分类不能一刀切**：监听回环、出网白名单 fail-closed、路径白名单、生产禁明文凭据等**必须保留**（放开即数据出域）；而 R 超时上限、产物 64MB、调度每拍 1 条、训练 20 轮门槛属于**真实业务硬编码，应配置化**；`config.ts:82-83` 的「formation 默认关」注释与实现相反（实现默认开）、`syntheticCatalog` 固定 `deepseek-flash` 与 `adapterVersion 0.2.2-rc.5`、`assertToolWithinSurface` 无生产调用方，这三类属**历史遗留应清理**。
5. **对「从训练项目学习经验并生成可用场景插件」这条链路，硬阻断有 5 处**（profile 禁插件装卸与 HMR、场景定义是代码常量、知识自动采纳与自动积累默认关、worker 侧 `reviewTools:false` 且知识 scope 默认空、学习捕获不接受模型输出与失败），其余 6 处属「限制质量与规模」的强约束（卫生闸、训练样本门槛、固定学习步骤、R 超时、输出表上限、路径白名单）。详见 §6。

---

## 2. 分类口径

| 分类 | 判据 |
|---|---|
| **安全必需应保留** | 去掉它就直接产生患者数据出域、越权、或不可审计的写入。这类不叫技术债。 |
| **业务硬编码应配置化** | 是业务/运营口径（时限、容量、配额、流程顺序），随项目规模变化，写死在代码里导致「要么改代码发版、要么业务做不了」。 |
| **历史遗留应清理** | 注释与实现不符、死代码、只在演示/旧栈成立的东西、能力已移除但文档仍在承诺。 |

---

## 3. 安全必需应保留（含「保留但需补配置面」的说明）

| # | 位置 | 限制了什么 | 对 AI 实际能力的影响 | 能否配置改变 | 归此类的理由 |
|---|---|---|---|---|---|
| A1 | `packages/platform-control/src/http.ts:3315`（`host: '127.0.0.1'`）、`:3322` | 控制面 HTTP 服务只绑回环，且**没有 host 参数**（`api-cli.ts:100` 只接受端口） | AI 侧工作台只能同机访问控制面；跨机部署必须自建反向代理 | 否（代码写死） | 该接口直接承载患者数据读写与 Run 派发；无鉴权的私网绑定等于内网裸奔。**建议**：新增显式 `--host` 且强制要求企业身份模式，而不是让部署方用反代绕过 |
| A2 | `packages/platform-control/src/child-worker.ts:188-203`、`:173-177`；校验 `config.ts:404-411` | 出网 fail-closed：worker patch 里声明的任何 `baseURL:` 主机，未在 `worker.egressAllowlist` 内即拒绝启动；未配 allowlist = 拒绝所有声明主机；`'*'` 需书面批准 | AI 不能自行接入新模型端点/新外部服务；换模型供应商必须改部署 | 是（`worker.egressAllowlist`） | 唯一阻断面是模型请求与外部端点；且代码自述「声明校验，不是防火墙」，保留但必须在验收口径里标注非对抗性 |
| A3 | `plugins/dm-listing/src/path-boundary.ts:18-41`、`:44-48`；同型 `plugins/dm-dvp/src/write.ts:734-739` | 读工具的 `directory` 必须落在 `DM_WORKSPACE_ROOTS`（`path.delimiter` 分隔）内；**未注入时默认只放行 `process.cwd()`**；条目命中 `homedir`/`SystemRoot`/`/etc`/`/usr`… 即被剔除；无可用条目 → 全拒 | AI 读不到工作区外的任何目录（含训练项目历史样本、跨项目素材、共享盘），除非部署注入 | 是（`DM_WORKSPACE_ROOTS`），但**该变量不在 `Config` 允许键内**（`config.ts:846-892` 的封闭键表无此项），只能走进程环境；而 worker 的 `envAllowlist` 又是必填白名单（`config.ts:345-351`）→ 实际需要两处手工对齐 | 防任意目录读取是数据边界核心。**保留**，但应把该变量纳入部署配置模型并做启动期一致性校验（否则「配了没生效」会表现为「AI 读不到文件」，很难定位） |
| A4 | `packages/platform-control/src/security/data-security.ts:29-32`（`desensitize: process.env.NODE_ENV === 'production'`）、`:23`、`:71-79` | 出口（日志/审计/导出）脱敏**只在生产默认开启**；未注入 `PLATFORM_DATA_SECURITY_KEY` 时用进程内随机键，重启后映射不可逆 | 生产导出物中受试者姓名/编号/电话等被等长替换（跨进程不稳定）；非生产完全不脱敏（对 AI 更宽松，不构成限制） | 是（`PLATFORM_DATA_SECURITY_DESENSITIZE` / `config.dataSecurity`） | 受试者标识出域风险，必须保留；但「随机键导致导出不可复算」属部署缺口，不是能力限制 |
| A5 | `packages/platform-control/src/recovery/recovery-epoch.ts:65-66`、`:86-95` | 恢复纪元 HMAC 未注入时**退化到源码常量键** `dsh-recovery-epoch-hmac-fallback-v1`，生产只告警不阻断 | 不影响 AI 能力；影响审计链防篡改强度 | 是（`DSH_RECOVERY_EPOCH_HMAC_KEY`），但仓库内无任何启动脚本注入（`grep` 于 `*.ps1/*.json/*.yml/*.md` 为空） | 审计完整性属合规底线，保留；缺口在「生产不强制」，建议改为生产缺键拒启 |
| A6 | `config.ts:1005-1013`（生产禁明文凭据，必须 `env:VAR`）、`api-cli.ts:116-119`（生产禁 `--seed`）、`:211-218`（hosted 必须 enterprise 身份、生产必须 `requireReleaseApproval`） | 凭据形态、演示数据、身份模式的硬闸门 | AI 不能在生产用明文 token 或演示数据「跑通流程」 | 部分（身份模式由部署 `identity.mode` 决定；生产闸门不可关） | 均为防伪造/防污染，保留 |
| A7 | `packages/platform-workbench/employee-web.patch.yml:18-33`（8 行 `disabled: true`）；`scripts/setup-worker-profile.cjs:100-114`（7 行） | 员工宿主与 worker 宿主禁用：`tool-plugin-manager`、`schedule`、`tool-schedule`、`goal`、`command-goal`、`tool-goal`、`hmr`（员工另禁 `ui-sidebar`） | **AI 在执行域里不能装卸插件、不能建目标、不能排定时任务、不能热重载代码**。这是全仓对「AI 自主性」最强的一组硬限制 | 是，但方式是「换 profile」：`operations-web.patch.yml:15-22` 显式保留这 7 行（运维宿主可用）；员工契约被 `tests/host-profile-rows.test.ts` 断言冻结 | 拆开看：`tool-plugin-manager` + `hmr` 属**安全必需**（运行期卸载/装载任意代码 = 供应链与数据边界失守）；`goal`/`schedule` 三件套属**业务硬编码**（抑制自主目标与排程，理由与改法见 §6 与 §7.2 P0 行） |

> 说明：`ui-sidebar` 与临床数据安全无关，是单侧栏界面契约，不属于本节。

---

## 4. 业务硬编码应配置化

### 4.1 默认关闭的闸门与开关

| # | 位置 | 限制了什么 | 对 AI 能力影响 | 可配置 | 理由 |
|---|---|---|---|---|---|
| B1 | `packages/platform-control/src/config.ts:34-42`（`DEFAULT_DECISION_SWITCHES` 7 项全 `false`） | `knowledge.auto-adoption`、`run.multi-step-mode`、`plugin.shared-controlled-channel`、`tenant.region-keys`、`domain.namespace-dictionary`、`release.stop-propagation`、`knowledge.binding-service-mode` 默认全关（`:19-27` 封闭清单） | 知识不会被自动采纳；多步运行、共享受控通道等能力默认不存在 | 是（`decisionSwitches`） | 业务/治理口径，随阶段推进；不应靠改代码打开 |
| B2 | `config.ts:677-689` | `knowledgeRetrievalGate` 缺省 `observe`（只记审计不阻断）；`knowledgeCaptureGate` 缺省 `off` | 生成类 Run 不检索也能收口；学习类 Run 无沉淀也能收口 | 是 | 门禁强度应随验收阶段抬升，写死缺省让「已达标」无法从回执区分 |
| B3 | `config.ts:160-167`、`:1068-1080`；默认参数 `learning/knowledge-curation-job.ts:114`（`maxAttemptsPerCase:3, maxConcurrentPerOrg:2, retryBaseMs:2000, pollLimit:10`） | 学习个案自动复盘（`knowledgeReview`）与自动积累（`knowledgeCuration`）**默认关闭**，且两者互斥 | 训练项目跑完不会自动进入复盘/沉淀，必须人工开；每组织并发 2、每拍最多 10 例 → 学习吞吐很低 | 是（但并发/批量参数也需逐项配） | 属「学多少、学多快」的运营口径 |
| B4 | `plugins/dm-listing/src/source-guard.ts:16-24`；调用点 `plugins/dm-listing/src/index.ts:582-587`、`plugins/dm-participants/src/index.ts:603-617` | `PLUGIN_SOURCE_CASE_GATE` 默认关；关闭时守卫工具**直接返回 `PLUGIN_SOURCE_CASE_GATE_OFF`**（fail-closed，不是放行） | 来源可追溯校验工具默认不可用；AI 无法用「来源 case」自证数据血缘 | 是（进程 env，未进 `Config`） | 血缘校验是业务质量要求；但「默认关 + fail-closed」组合的真实后果是**能力不存在**，应按项目开启并纳入配置 |
| B5 | `config.ts:120-125`、`:1051-1066` | `experimentPolicy` 缺省即 `required` 语义：任何显式 `knowledgeMode='OFF'` 的运行，除非 armId 在批准清单且台账状态合规，否则 403 | 无法随手做「关知识」的对照实验 | 是（`trainingArmIds`） | 对照实验属研究设计口径 |
| B6 | `config.ts:650-653` vs `service.ts:1642-1643` | formation 实际默认**开启**（`enabled: formation.enabled ?? true`；`formationEnabled = true`） | 不存在限制；但**注释 `config.ts:82-83` 写「disabled by default」**，见 C1 | 是（`formation.enabled:false`） | — |

### 4.2 写死的容量与时限（对真实项目是硬天花板）

| # | 位置 | 限制了什么 | 对 AI 能力影响 | 可配置 | 理由 |
|---|---|---|---|---|---|
| B7 | `plugins/dm-listing/src/runner.ts:135`（`Math.min(Math.max(timeoutMs ?? 30000, 100), 120000)`） | R 执行单次**最长 120s**，调用方传更大值也被夹断 | 真实 SAS 大数据 Listing 程序跑不完 → 拿不到可对照的结果证据 | **否**（硬夹断） | 时限应随项目/数据量配置；120s 对生产级 Listing 明显过小 |
| B8 | `plugins/dm-listing/src/runner.ts:138`（`bytes > 256*1024 → OUTPUT_LIMIT`） | stdout 超 256KB 直接判 `OUTPUT_LIMIT` 失败 | 日志稍多即失败，且失败态不可区分「程序错」与「输出多」 | **否** | 同上 |
| B9 | `plugins/dm-listing/src/datasets.ts:18`（`timeoutMs=60000`，`:61` 夹断 1000–120000）、`:9`（日志 200KB、stdout 4MB） | 数据探查/R 检查 60s 缺省、120s 封顶；输出截断 | 大表 describe/检查易超时或截断 | 否 | 同上 |
| B10 | `plugins/dm-listing/src/index.ts:22-23`（`MAX_BINDING_BUCKETS = 16`、`MAX_SHEETS_PER_BUCKET = 8`） | 每会话只保留 16 个 run 绑定桶、每桶 8 张表，超出淘汰最旧 | 多批次/多项目切换后，早期「实读快照」被淘汰 → AI 后续引用会失真 | 否 | 会话内存纪律可以保留，但容量应可调（否则表现为「AI 忘了刚读过的表」） |
| B11 | `packages/platform-workbook/src/index.ts:146`（输出表 `> 10000 cells` → `TOO_MANY_CELLS`） | 回读/校验单表最多 1 万单元格 | **约 500 行 × 20 列就打满**；真实 Listing 产物无法完成回读校验 | 否 | 这是「业务硬编码」里最容易被低估的一处：它与「全量覆盖」要求直接冲突 |
| B12 | `platform-workbook/src/index.ts:216`（源 50 万格）、`:252`（单次返回 10 万格）、`:246`（单元格 32767 字符） | 输入读取上限；超限显式失败不截断 | 超大工作簿必须靠窗口读，窗口参数由 AI 自己算 → 交互成本高 | 否 | 分窗口是合理设计，但阈值应可配 |
| B13 | `packages/platform-control/src/http.ts:168`（`MAX_BODY = 1MB`）、`runs.ts:45`（`MAX_INPUT_BYTES = 1MB`）、`worker.ts:166-167`（单产物 64MB / 合计 256MB）、`service.ts:498-499`（封存同额）、`packages/platform-knowledge/src/service.ts:6`（模板资产 32MB）、`platform-workbench/src/index.ts:62`（代理体 1MB） | 请求体、Run 输入、产物封存、模板资产、代理体的字节上限 | 大批量输入与 >64MB 产物直接 4xx；Listing 打包产物（含 xlsx/PDF 附件）容易触顶 | 部分（模板/知识侧 `bodyLimit` 有按路径分支 `platform-knowledge/src/http.ts:1958-1963`） | 数值是运营容量口径，应按部署给配置项而非常量 |
| B14 | `config.ts:956-962`（`maxConcurrentRuns ≤ 100`）、`:940-954`（配额 ≤ 10000）、`:298-308`（`worker.patches ≤ 20`）、`:898-906`（`allowedApps ≤ 100`）、`:537-540`（`scopes ≤ 100`）、`config.ts:480-505`（`scheduler.intervalMs` 100–3 600 000） | 并发/配额/补丁数/应用数/作用域数与调度节拍的**取值范围** | 单租户并发上限 100，多项目并行时排队 | 是（在范围内） | 上限本身是保护，但「上限 ≤100」在规模化后成为瓶颈 |
| B15 | `packages/platform-control/src/scheduler.ts:132`、`:218`、`:385`（`limit: batchSize ?? 1`）、`:80`（batchSize 1–100）；`service.ts:6076`（`Math.min(Math.max(limit ?? 1,1),100)`） | **调度每拍只处理 1 条**（缺省），绑定命令同样 | 多 Run 串行推进；训练批量跑时总时长被拍数×1 卡住 | 是（`scheduler.batchSize`/调用参数），但缺省 1 | 缺省值应随部署规模给，而不是让所有部署从 1 起步 |
| B16 | `packages/platform-knowledge/src/service.ts:287`（`HYBRID_VECTOR_TOP_K = 50`）、`:1756`（列表 limit 夹断 1–200）、`:1909/2888/5123`（分页缺省 20） | 检索向量召回 50、列表最多 200、分页 20 | AI 一次检索最多看 50 条向量命中；知识多时覆盖不足 | 部分（limit 可由调用方传，但有夹断） | 召回量属检索质量参数，应可调 |
| B17 | `packages/platform-knowledge/src/embedding/config.ts:1-9`、`:70-78`；`http-provider.ts:40-42`（`timeout 5s`、`retries 2`、`retryDelay 100ms`）；渲染侧 `scripts/lib/model-route-sync/render.cjs:24-30`、`:87-88` | **混合检索总开关默认关**：`hybridSearch` 未配置即 `disabled`；**生成器只渲染 `embedding:`/`rerank:` 通道段，刻意不渲染 `hybridSearch` 开关**（`render.cjs:27-29` 注释：「走环境变量/后续配置，覆盖率 100% + 评测门禁通过后才打开（D5）」）；超时 5s、重试 2 次 | 默认只有词法检索 → 语义相近、字面不同的经验召不回；即使部署给了 embedding 端点，开关仍需另一条未文档化的环境变量路径才生效 | 部分：通道可配（部署 routes），**总开关不经生成器** | 能力默认关闭 + 开关无生成路径，导致「学到的经验检索不到」，属典型应配置化的能力开关 |
| B18 | `platform-control/src/pg/pg-sync-bridge.ts:40-44`（connect 15s、oltp 10s、long 缺省） | PG 分档超时与读重试 | 慢查询被 10s 砍断；大表统计类查询走 long 档 | 是（`PG_BRIDGE_*` env） | 已可配，仅缺省偏紧 |
| B19 | `packages/platform-control/src/training/arm-comparison-protocol.ts:57`（`MIN_ROUNDS_PER_ARM = 20`）、`training/paired-analysis.ts:19`（配对样本 20）、`training/preregistration.ts:29-30`（bootstrap 2000） | 训练对照的**最低样本/轮次门槛** | 小规模训练项目不足以形成可发布结论；一次「训练项目学习」至少 20 轮/臂 | **否**（常量） | 统计门槛应有下限，但应允许按设计（如单项目 pilot）降档并留痕 |
| B20 | `platform-control/src/learning/review-dispatch.ts:99-100`（`WORK_SCAN_PAGE_LIMIT 50` × `MAX_PAGES 20`）、`:58` 终态集；`learning/knowledge-capture.ts:30`（捕获重试 5） | 扫描 Work 上限 1000 条、终态判定集合写死 | 学习复查扫不到更早的 Work | 否 | 规模问题，应配置 |
| B21 | `platform-control/src/learning/clinical-correction.ts:50`（`MAX_ROWS_PER_SIDE = 500`）、`platform-knowledge/src/experience/pattern-v1.ts:12-15`（正文 2000 字符、条目 1000、列表 16、证据 32） | 更正对账行数、经验卡片文本/条目/证据条数上限 | 一条经验最多 16 个要点、32 条证据、2000 字 → 复杂经验被压缩 | 否 | 直接影响「学到多少」，应可配 |

### 4.3 写死在代码里的提示与流程

| # | 位置 | 限制了什么 | 对 AI 能力影响 | 可配置 | 理由 |
|---|---|---|---|---|---|
| B22 | `plugins/dm-dvp/src/index.ts:481-526`（`SKILL_CONTENT`，45 行硬约束） | 角色定位、输入边界、覆盖硬约束（`:487`）、锚点/阻断红线（`:491`、`:514-521`）、**「写簿前必须先完成知识检索并留记录」**（`:502`） | 流程与禁区全部写死在代码里：改一句要改包、构建、发版；且检索强制前置无法按项目豁免 | 否（除非改源码） | 属可版本化的业务方法论，应走知识资产/配置而不是源码常量 |
| B23 | `plugins/edc-build/src/skill.ts:6-41` | 固定 5 步构建流程（`:16-21`）、固定 5 步学习流程（`:36-41`）、写死的临床/公司规范（`:23-31`）、**「生成之前不得读取任何人工交付的 ALS」**（`:14`）、「仅实现 Rave 适配器」（`:34`） | 学习顺序与构建顺序不可改；无法在生成前参考已有 ALS（有意，但应可配置为「训练/生产」两档） | 否 | 学习流程顺序属业务方法论；「禁读 ALS」属阶段规则，应可配置 |
| B24 | `plugins/dm-listing/src/index.ts:197-216`、`knowledge.ts:20`、`:25`、`scenario-methods.ts:14-16`、`manual-methods.ts`、`pk-methods.ts` | 4 个 skill 的正文（方法论文本）与「三项目成功纠错方法」入口 | AI 收到的方法论是常量文本，不能按项目替换；`scenario-methods.ts:12` 显式声明 `authoritative:false` 但仍是固定文本 | 否 | 这正是「经验资产」应该被知识库取代的地方 |
| B25 | `packages/platform-knowledge/src/role-cards/role-card-knowledge-engineer.v2.ts:78`、`role-card-edc-builder.v2.ts:30`、`role-card-stat-programmer.v2.ts:29`；`role-cards.v2.ts:39-187`（8 张卡 `provider: PLATFORM_PROVIDER`） | 岗位 guidance 与 provider 身份写死；知识工程师卡里含「只提交候选不伪造状态」「不调参、不裁定业务口径、不做生产实现」 | 岗位行为边界固定；无法按新场景新增/改写岗位指引（必须改代码） | 否 | 岗位卡是治理资产，应随知识发布而不是随代码发布 |
| B26 | `packages/platform-knowledge/src/hygiene.ts:45-59`、`:66-69`、`:9` | 13 类真实数据启发式正则（含 `DATE`、`REAL_COUNT`、`STUDY_CODE`、`SITE_ID`）在**任何 scope** 都拦截；自述「检测是启发式的」 | **含真实日期的经验一律拒收**（如「窗口 2024-01-01 至 2024-03-31 需双非空守卫」），必须去掉日期才能入库 → 时序类经验丢失精度 | 否（清单写死） | 卫生闸必须保留（安全必需），但「日期/计数」作为硬拒项过宽，应按 scope 分级（见 §5） |
| B27 | `packages/platform-control/src/learning/capture-guard.ts:1-11`、`:12-16` | 评论/对话/**模型输出**永不触发自动学习；普通失败只产出脱敏线索（`CLUE_ONLY`），不产生可见候选；盲评样本回流直接拒 | **AI 无法从自己的失败与对话中自动沉淀经验**；每次学习都要显式授权操作者发起 | 否（常量集合） | 防自我强化污染，必须保留；但「失败→线索→人工核实→候选」这条链的人工带宽是瓶颈，应可配自动化程度 |
| B28 | `scripts/setup-worker-profile.cjs:126`（`corpusDocPrefixes: ['docs/']`）、`:130`（`reviewTools: false`）、`:133`（`scopes` 缺省空） | worker 侧语料只认 `docs/` 前缀；worker 不暴露复盘枚举工具；未传 `--knowledge-scopes` 时知识工具**全部失败关闭** | 临床 Run 里 AI 只能检索 `docs/` 前缀语料、看不到学习个案、知识工具默认不可用 | 部分（scope 由装配参数给） | 收紧是对的，但缺省全关会让「学习闭环」在默认装配下根本跑不起来 |
| B29 | `plugins/dm-dvp/src/index.ts:576-579`（`formalChain` 未注入即无正式链）；`write.ts:797-816` | DVP 写簿的 revision/fence 正式链默认不启用 | 写簿缺少正式链留证 | 是（宿主注入 `formalChain`） | 属装配开关；缺省关会让「正式交付」与「草稿」难以区分 |
| B30 | `packages/platform-control/src/training/role-evaluation-service.ts:259-279`、`:319-322` | 生产环境若未接 `seenCaseIds` 直接 `ROLE_EVALUATION_SEEN_CASES_UNAVAILABLE`；生产通过结论必须带逐臂复算证据 | 生产无法做「未见案例」评测，除非预置 seen 清单 | 部分（接线注入） | 防污染必须保留，但「生产即拒绝」需有配置化的受控替代 |
| B31 | `scripts/start-all-services.ps1:13-17`（`D:\project\company\ec-clinical-dsh`、`D:\package\Nvm\nodejs\node.exe`、`D:\llm\llama\llama-server.exe`、`D:\llm\Qwen3-4B…gguf`）；`plugins/dm-listing/src/runner.ts:67`、`:130`、`datasets.ts:49`（`SystemRoot\System32\tasklist.exe|taskkill.exe`） | 启动脚本写死 Windows 绝对路径；R 进程监督依赖 `tasklist/taskkill` | **在 Linux 容器内既起不来服务，也无法监督/回收 R 子进程** → 该链路在非 Windows 环境不可运行 | 否（脚本常量；`SystemRoot` 有 `C:\Windows` 兜底，仍是 Windows 专属） | 属部署硬编码；应抽 env/配置文件，非 Windows 走 `posix-process-group`（`config.ts:390-396` 已有该分支） |

---

## 5. 历史遗留应清理

| # | 位置 | 问题 | 影响 | 归类理由 |
|---|---|---|---|---|
| C1 | `config.ts:82-83`（注释「formation … disabled by default」）vs `config.ts:650-653`（`enabled ?? true`）与 `service.ts:1642-1643`（`formationEnabled = true`） | **注释与实现相反**：实际默认开启 | 评审/验收会按注释判断「队形默认关」，得出与事实相反的结论（既有架构报告 §2.6 即据此写成「默认关闭」） | 注释谎报默认值，直接误导安全评估 |
| C2 | `packages/platform-control/src/api-cli.ts:144-207`（`syntheticRelease` + `syntheticCatalog`）、`:336-347`（仅 `--seed` 注册） | 写死 `model.deepseek-flash` / `deepseek-v4-pro`、`adapter: dsh-llm-deepseek`、`adapterVersion: 0.2.2-rc.5`、`contextWindow: 1048576` | 生产禁用 `--seed`（`:116-119`），故不构成生产能力限制；但 **`adapterVersion 0.2.2-rc.5` 已与 `engines.dsh 0.3.0-rc.3` 漂移**，容易被误读为「模型写死」 | 演示专用常量 + 版本漂移，应改为从宿主清单读取或删除 |
| C3 | `packages/platform-control/probe-harness.mjs:13`（`model: 'glm-5.3-flash'`） | 探针脚本写死模型名 | 只对特定模型有效，换模型即失真 | 一次性探针脚本残留 |
| C4 | `packages/platform-runtime/src/failure/injection-scan.ts:103`（`assertToolWithinSurface`） | 工具面白名单校验函数**定义在生产代码、无生产调用方**（仅 `tests/model-failure.test.ts` 调用） | 实际不存在「按 run 限制工具集合」的强制，只有测试证明它可用 | 能力已写但未接线 = 死代码 |
| C5 | 上游契约 `docs/clinical-doc/附件/DeepSeek-Harness-9c2670d/packages/core/tools/src/contracts.ts:391-418`（`ToolRestriction.allow/deny`、`tools/pre-execute`、`ToolGuard`、`PostToolDecision`） | 宿主提供「工具裁剪 + 执行前策略 + 执行后改写/阻断」，**本仓 `packages/`+`plugins/` 零注册**（`grep` 无命中） | 插件工具的参数没有统一出域检查/裁剪挂点；每个工具只能各自实现校验 | 典型的「被删掉/未接线的能力」 |
| C6 | `config.ts:57-59`（注释「未设置时 dev/test 保持 SQLite」）vs `bootstrap.ts:96`、`:110-114`（无条件抛 `CONTROL_STORE_PG_REQUIRED`，注释「SQLite 回落已删除」） | 配置注释承诺已删除的回落路径 | 部署方按注释排障会走错方向 | 注释未随实现更新 |
| C7 | `store.ts:983`、`:993` 注释引用 `scripts/pg-schema/emit-pg-ddl.ts` | 引用的 DDL 生成器**不在仓库** | 「SQL 与 TS 双源」缺少可复算来源 | 悬空引用 |
| C8 | `scripts/lib/model-route-sync/render.cjs:24-30`、`:87-88` 与 `packages/platform-knowledge/src/embedding/config.ts:70-78` | 生成器**只渲染 embedding/rerank 通道，不渲染 `hybridSearch` 总开关**，注释称开关「走环境变量/后续配置」；但仓库内没有任何脚本/profile 写这个开关（`grep hybridSearch` 仅命中源码注释、渲染注释与测试） | 部署方即使配好 embedding 端点，仍可能「配了不生效」，且无法从装配面判断混合检索是否真的开着 | 开关缺生成路径、缺样例，属交付遗留（能力项本身归 B17） |
| C9 | 全仓 `grep dsh-mcp-client` → 仅命中 `docs/MCP-ASSESSMENT-ARCH-REMEDIATION-20261225.md:19,124,146`；`grep 3099` → 仅命中摘要数字片段（`docs/clinical-doc/附件/机器合同/content-claims-proof.synthetic.json:16`、`plugins/dm-dvp/tests/fixtures/reconciliation-sample.json:12` 等） | 任务里提到的「`dsh-mcp-client` 被 profile 排除、契约测试断言 3099 缺席」在本分支**已无对应实现**；也没有任何契约测试断言依赖/端口缺席 | 旧约束消失后，MCP 类依赖今天只受「架构文档禁令」约束，没有代码/测试护栏 | 换栈后未留替代护栏；文档禁令不具强制力 |

---

## 6. 单独回答：哪些硬编码阻碍「从训练项目学习经验并生成可用场景插件」

先把目标链路拆成四段，再落到具体限制（**阻断** = 不改代码/不改 profile 就做不到；**限制** = 可做但质量与规模被压）。

| 链路环节 | 硬编码/限制 | 级别 | 判断依据 |
|---|---|---|---|
| ① 读取训练项目素材 | `DM_WORKSPACE_ROOTS` 缺省只放行 `process.cwd()`（`path-boundary.ts:26`）；该变量不在 `Config` 封闭键内（`config.ts:846-892`）；worker `envAllowlist` 必填（`config.ts:345-351`） | **限制（接近阻断）** | 训练素材若不在 cwd，工具直接 `PROJECT_DIRECTORY_NOT_ALLOWED`；且「配了是否生效」无启动期校验 |
| ① 读取训练项目素材 | 输出表回读 1 万单元格（`platform-workbook/src/index.ts:146`）、输入单次 10 万格（`:252`） | 限制 | 大项目 ALS/Listing 需反复窗口读，成本高且易漏 |
| ② 执行训练项目以取得证据 | R 执行 120s 封顶（`plugins/dm-listing/src/runner.ts:135`）、stdout 256KB（`:138`） | **阻断（真实大项目）** | 超时即 `TIMED_OUT`，拿不到成功证据 → 没有可对照样本 |
| ② 执行训练项目以取得证据 | Windows 专属进程监督 `tasklist/taskkill`（`runner.ts:67,130`、`datasets.ts:49`） | **阻断（非 Windows）** | 非 Windows 环境 spawn 失败，R 链路不可用 |
| ③ 把经验沉淀为知识 | `knowledge.auto-adoption` 默认 `false`（`config.ts:35`）；`knowledgeCuration` 默认关且与 review 互斥（`config.ts:167`、`:1074-1080`）；curation 并发 2 / 每拍 10（`knowledge-curation-job.ts:114`） | **阻断（默认装配下不会自动沉淀）** | 训练跑完不会自动进入复盘/积累；需人工开且吞吐极低 |
| ③ 把经验沉淀为知识 | worker 侧 `reviewTools: false`、`scopes` 缺省空、`corpusDocPrefixes: ['docs/']`（`setup-worker-profile.cjs:126-133`） | **阻断（worker 内看不到学到的经验）** | 知识工具默认失败关闭；语料只认 `docs/` |
| ③ 把经验沉淀为知识 | 捕获守卫：模型输出/对话/失败**不得**成为候选（`capture-guard.ts:1-11`、`:12-16`） | 限制（强） | 学习只能由授权操作者显式发起；「AI 自己发现经验」这条路被制度性关闭 |
| ③ 把经验沉淀为知识 | 卫生闸 13 类硬拒，含 `DATE`/`REAL_COUNT`/`STUDY_CODE`（`hygiene.ts:45-59`、`:66-69`） | 限制（强，且过宽） | 训练项目的时间窗、样本量等具体证据会被拒；只能得到去具体化的经验 → 复用性下降 |
| ③ 把经验沉淀为知识 | 训练门槛 20 轮/臂、20 配对样本、2000 bootstrap（`arm-comparison-protocol.ts:57`、`paired-analysis.ts:19`、`preregistration.ts:29-30`） | 限制（对单项目是阻断） | 单训练项目达不到 → 无法产出「可发布」的对照结论 |
| ④ 生成并落地场景插件 | **worker/员工 profile 禁用 `tool-plugin-manager` 与 `hmr`**（`setup-worker-profile.cjs:100-114`、`employee-web.patch.yml:18-33`） | **阻断** | 运行期不能安装新插件、不能热重载 → 生成的插件无法在会话内生效，只能走「改仓库 + 重建 profile」（人工 ops，见 `operations-web.patch.yml:15-22`） |
| ④ 生成并落地场景插件 | **场景定义是代码常量**：`scenarios.v1.ts:164`（`SCENARIOS_V1`，12 条）、`:354`（formation 版）；HTTP 只有 `GET /api/scenario-catalog`（`http.ts:1752-1756`）；唯一的写入口 `scenarioCatalogPut` 只被播种调用（`scenario-catalog.ts:330`） | **阻断** | 「生成新场景」必须改代码 + 重新播种，训练结果无法直接登记为场景 |
| ④ 生成并落地场景插件 | 场景/岗位字典封闭：`scenario-schema.ts:12-16`（`SCENARIO_ID` 形状）、`scenario-registry.ts` 登记时逐岗位 `roleExists`；各插件 `knowledge/manifest.json` 写死 `clinicalRoleRequirements`（如 `plugins/dm-listing/knowledge/manifest.json:4-9`） | 限制（强） | 新插件必须携带字典内已有的角色与合规 manifest，否则 `SCENARIO_ROLE_UNKNOWN` |
| ④ 生成并落地场景插件 | 宿主工具面裁剪/前置检查未接线（C4、C5） | 限制（安全侧） | 新生成的插件工具没有统一参数闸门可复用，只能逐工具自写；既拖慢生成，也让「可用」难以判定 |
| ④ 生成并落地场景插件 | 学习/构建流程写死：`edc-build/src/skill.ts:36-41`（5 步学习）、`dm-dvp/src/index.ts:502`（写簿前强制检索） | 限制（强） | 生成过程必须沿固定步骤，`run.multi-step-mode` 又默认关（`config.ts:37`）→ 无法自定义多步编排 |

**一句话结论**：这条链路上，**「AI 自己学、自己装、自己注册场景」三个环节都被硬阻断**——学习侧被「捕获守卫 + 自动采纳默认关 + worker 看不到学习个案」堵住，落地侧被「禁插件装卸/HMR + 场景只能代码定义」堵住。真正决定能不能跑通的不是模型能力，而是 **profile 的 15 行 `disabled`、7 个默认 off 的决策开关、以及 `scenarios.v1.ts` 的常量表**。

---

## 7. 建议动作清单

### 7.1 保留（不改，最多补文档/补告警）

| 项 | 保留理由 | 附加动作 |
|---|---|---|
| A1 控制面回环监听 | 无鉴权私网绑定 = 患者数据接口暴露 | 若要分布式，新增显式 `--host` 并强制企业身份 + 反代鉴权；文档写清「不得用反代绕过鉴权」 |
| A2 出网 allowlist fail-closed | 唯一阻断面 | 在验收口径标注「声明校验，非防火墙」（`child-worker.ts:173-177` 已自述） |
| A3 路径白名单 + 系统目录剔除 | 防任意目录读取 | 把 `DM_WORKSPACE_ROOTS` 纳入 `Config` 键表并做启动期校验 |
| A4/A5 生产脱敏默认开、审计 HMAC | 合规底线 | 生产缺 `DSH_RECOVERY_EPOCH_HMAC_KEY` 建议改拒启（当前仅告警 `recovery-epoch.ts:68-73`） |
| A6 生产禁明文凭据/禁 seed/强制企业身份 | 防伪造防污染 | — |
| A7 中 `tool-plugin-manager`、`hmr` 禁用（worker/员工） | 运行期装卸代码 = 供应链与边界失守 | 另建「受控发布通道」：仓库级构建 + 审批 + 重建 profile（现只有手工 ops 路径） |
| B26 卫生闸、B27 捕获守卫 | 防自我强化污染、防真实数据出域 | 见 7.2 的分级建议（不是取消） |

### 7.2 配置化（按优先级）

| 优先级 | 项 | 建议 |
|---|---|---|
| P0 | B7/B8/B9 R 超时与输出上限 | 提为 worker/插件配置（如 `listing.runtimeTimeoutMs`、`listing.stdoutLimitBytes`），缺省维持现值，允许按项目上调至分钟级 |
| P0 | B11/B12 输出表 1 万格、输入 10 万格 | 提为配置或按「表 × 列」动态预算；至少让「超限」错误携带实际计数，便于 AI 自行分页 |
| P0 | B13 请求体/产物 64MB/输入 1MB | 提为部署配置项（`limits.*`），并在错误码里回显上限，避免 AI 反复撞墙 |
| P0 | A7 中 `goal`/`schedule` 三件套 | 拆分 profile：把「自主目标/排程」从安全基线里摘出来，做成可按场景开启的开关（现与插件装卸捆绑在同一份冻结契约里，`tests/host-profile-rows.test.ts` 断言 8 行） |
| P1 | B1/B2/B3 决策开关与学习闸门 | 决策开关与学习编排改为「按项目 profile」而非全局缺省；`knowledgeCuration` 与 `knowledgeReview` 的互斥改为互斥到 case 级 |
| P1 | B15 调度每拍 1 条 | 缺省按部署规模给（如 8），并把 batchSize 提升为 `scheduler` 正式配置项 |
| P1 | B16/B17 检索 top-k、混合检索默认关 | 混合检索按部署开启并给 repo 内配置样例；top-k 提为配置 |
| P1 | B22/B23/B24/B25 提示与流程 | 把 SKILL 文本、岗位卡 guidance、方法论文本从源码常量改为「知识资产 + 版本指针」，由知识发布流程管理（与 `platform-knowledge` 的 release/pointer 机制对齐） |
| P1 | B26 卫生闸过宽 | 分级：`DATE`/`REAL_COUNT` 在 **project scope** 允许（仅本项目可见），仅在跨项目 `plugin` scope 硬拒；保持凭据/受试者/路径永远硬拒 |
| P2 | B19 训练门槛 | 增加「pilot 档」：允许低于 20 轮但结论降级为 `PILOT_ONLY` 并留痕，不与「可发布」混淆 |
| P2 | B20/B21 学习扫描与经验卡片容量 | 提为配置；经验卡片「16 条要点/32 条证据」按场景放宽 |
| P2 | B31 Windows 硬路径与 `taskkill` | 抽 env/部署配置；非 Windows 走已有 `posix-process-group`（`config.ts:390-396`） |

### 7.3 清理

| 项 | 动作 |
|---|---|
| C1 `config.ts:82-83` 注释与实现相反 | 改注释（formation 默认**开**），或改实现（若要默认关）；二者必须一致，否则验收结论必错 |
| C2 `api-cli.ts:144-207` 合成模型目录 | 改为从宿主清单读取，或把 `adapterVersion` 与 `engines` 对齐；至少标注「仅 `--seed`」 |
| C3 `probe-harness.mjs:13` 固定模型 | 改为参数化 |
| C4 `assertToolWithinSurface` 死代码 | 要么接线到派发前，要么删除（留着会让人误以为有工具面限制） |
| C5 `tools/pre-execute`/`ToolRestriction` 未接线 | 明确记录「无工具参数闸门」为已知边界；若要做，按上游契约在 `setRoot` 或派发前接线（勿改上游） |
| C6 `config.ts:57-59` SQLite 注释 | 改为「PG 唯一，缺则拒启」 |
| C7 `store.ts:983` 悬空生成器引用 | 恢复生成器或删除引用并声明 SQL 为唯一权威 |
| C8 混合检索无配置样例 | 补 profile 样例（能力项见 B17） |
| C9 MCP/3099 旧约束无替代护栏 | 若仍要禁止 MCP 依赖，补一条机器可执行的门禁（如 `verify-all` 里断言 `package.json` 不含 `mcp` 依赖），否则禁令只靠文档 |

---

## 8. 未验证与推断（明确标注）

| 项 | 状态 |
|---|---|
| 上游 DSH 0.3.0-rc.3 是否仍提供 `tools/pre-execute`、`ToolRestriction` | **推断**：依据是仓库内 `docs/clinical-doc/附件/DeepSeek-Harness-9c2670d` 的上游契约副本（`contracts.ts:391-418`）。该副本版本号与当前 `engines 0.3.0-rc.3` 不同，需装机确认 |
| 工具结果 `Object.isFrozen`、能否在宿主统一出口改写 | 未验证（无 `node_modules`） |
| compaction 上下文预算（上游缺省 `thresholdRatio 0.8`、`retainRatio 0.16`、`headroom 65536`、`auto true`，见副本 `compaction-basic/src/config.ts:20-23`、`:75-108`） | 仓库内**无任何 compaction 配置**（`grep` 于 `*.yml/*.cjs/*.ts` 为空）→ 实际按上游缺省生效；属「固定上下文预算」但可通过 profile 配置，未计入硬编码清单 |
| 部署侧实际 `worker.egressAllowlist`、`DM_WORKSPACE_ROOTS`、`knowledge-scopes` 取值 | 读不到（属部署数据，不在仓库） |
| 各硬编码在真实项目规模下的实际触发频率 | 未运行任何测试/演练，无法给出触发率 |
