# 本轮工作单 · 2026-12-25（第 2 版，首批范围 DVP 主导）

**配套看板**：`delivery/DELIVERY-BOARD-20261225.md`
**本轮只推进一条主线**，其余进待办；不并行摊薄。

---

## 1 本轮主线 W-01（改版）：DVP 验收回执机制 v1

### 1.1 主线为什么从 listing 换成 DVP

| 比较项 | DVP（`dm-dvp`） | listing（`dm-listing`） | build（`edc-build`） |
|---|---|---|---|
| 外部依赖 | 3 个 JS 包，**无 R、无 PG** | R 运行时 + R 包锁 + 真实批次 | 1 个 JS 包，无 R |
| 评分协议 | `dvp-eval-90.mjs`，**已进主门禁**（`verify-all.cjs:108`） | `verify-listing-linux.mjs` 能出 PASS，但**未进门禁** | 无评分协议，`verify-all` 0 命中 |
| 单测规模 | 67 文件 | 27 文件 | 28 文件 |
| 现在能否出可复跑回执 | **能（ENGINEERING 级）** | 不能（缺 R 与批次） | 不能（缺协议与裁决输入） |

不换的理由站不住：listing 主线第一周就会被 B-2（R）卡死；而且首批范围已定 DVP 主导，回执样板若仍挂 listing，会出现两套口径。**故换。**

### 1.2 接收人与分工

| 角色 | 职责 | 交付 |
|---|---|---|
| 测试工程师（主责） | 回执 schema、校验脚本、判据执行 | 回执目录 + 校验入口 + 三类负例自测 |
| AI 应用工程师 | 提供 DVP 单条可复跑命令与产物 sha256（评分端跑法） | `dvp-eval-90.mjs` 一次真实调用的命令、退出码、报告摘要 |
| 产品经理 | 圈定首批 5 条 DVP P0 需求及原文验收语句 | 清单（含 `Requirements-208.md` 行号） |
| 临床医学专家 | 只评审判据临床含义，不签放行 | 评审意见 |
| 医疗合规与质量 | 确认回执分级与 DEV-D07 四级证据对齐 | 分级对照确认（不签放行） |

### 1.3 输入

1. `docs/audit-20261217/requirements/Requirements-208.md`（需求原文与验收语句）
2. `plugins/dm-dvp/application.json`（能力边界与 `acceptanceSamples` 三条）
3. `scripts/dvp-eval-90.mjs`（评分协议、0.90 判定、KT-0e 段 `NOT_RUN` 语义）
4. `docs/DEV-D07-DVP-LISTING-PILOT-SCOPE.md`（四级证据：`ENGINEERING_VERIFIED`/`ENVIRONMENT_VERIFIED`/`BUSINESS_QC_VERIFIED`/`PILOT_APPROVED`；三态：通过/不适用/未知）
5. 核实基线提交：`fed882b` 或 `cdd1c19`（待 D-1 定）

### 1.4 要交的产物

| # | 产物 | 完成定义 |
|---|---|---|
| A1 | 回执 schema + 校验脚本 | 字段：`reqId`、`commit`、`inputDigest`(sha256)、`gateCommand`、`gateVersion`、`env`、`artifactDigest`、`verdict`(PASS/FAIL/BLOCKED/NOT_APPLICABLE/UNKNOWN)、`evidenceGrade`(四级)、`blockedReason`、`evidencePath`、`operator` |
| A2 | DVP 首批 5 条回执 | 每条含可复跑命令；`PASS` 必附真实命令+退出码；`BLOCKED` 必写缺 G-1/G-2/G-3 哪一项（见看板 §2.2） |
| A3 | 回执效力声明 | 明确 ENGINEERING 级不得作为 `BUSINESS_QC_VERIFIED` 或 `PILOT_APPROVED`；引用 DEV-D07 §0.2 原文 |
| A4 | 负例自测 | `--self-test`：缺 `inputDigest`、`verdict` 非法、`reqId` 不存在、`evidenceGrade` 越级（ENGINEERING 却填 PILOT_APPROVED）**四类必须失败** |
| A5 | 口径说明页 | 写清 KT-0e 宿主段恒 `NOT_RUN` 时，5 条回执里哪几条只能是 `BLOCKED`，不得因为"脚本跑绿"就记 PASS |

### 1.5 验收判据（我可直接判定）

1. 校验脚本对合法回执集返回 `0`；`--self-test` 四类负例全部返回非 `0`。
2. 5 条回执逐条：`reqId` 能在 `Requirements-208.md` 定位到行；`commit` 等于当次实际 HEAD；`inputDigest` 附复算命令且复算一致。
3. 每条 `verdict=PASS` 附真实命令与退出码；未真实执行只能 `BLOCKED`。**写 PASS 而无命令即不通过。**
4. `evidenceGrade` 不得越级：`dvp-eval-90.mjs --selftest` 跑绿只能支撑 `ENGINEERING_VERIFIED`。
5. 全文无"已验证/已通过"却无 `evidencePath`。
6. 未改 `packages/`、`plugins/` 业务逻辑；未引入真实受试者数据；未改任何 `disabled` 配置行。

### 1.6 边界

- 只做 DVP 一条线，不扩散到 listing / build / viz / participants。
- 不重跑全量 verify-all（B-1 未到位）；只跑 DVP 相关可执行子集。
- 不碰「_原始文件」；不读密钥；合成夹具结果不得标为放行依据。
- 不恢复 `employee-web.patch.yml` 中任何 `disabled` 行；发现需改动只出方案，等人类评审（看板 §7 阶段 2 再议）。

---

## 2 待办清单

| ID | 事项 | 优先级 | 结论/理由 |
|---|---|---|---|
| T-09 | DVP 夹具冻结（DEV-D07 §3 → D13） | P0 | 解除 G-2；不做则 DVP 分数永远只是协议自洽 |
| T-10 | DEV-D07 0.90 阈值签核（DRAFT→受控） | P0 | 解除 G-3；不签则"达到 90%"这句话没有业务效力 |
| T-03 | 回执/知识引用绑**输入侧摘要** | P0 | V-6：`contentDigest` 只用备份，回执需要它证明输入对应关系 |
| T-01 | 门禁真实运行（B-1/B-3） | P0 | 解除上线第 2 项不达标 |
| T-02 | deid-service 接线 | P0 | 临床数据合规硬门槛 |
| T-12 | **build 补评分协议并进门禁**（后置第二批的解锁条件） | P1 | 现在 build 只能出"编译可复现"；补 `edc-build-eval` 类协议 + 注册 verify-all 后才具备回执能力 |
| T-13 | **listing 解 R 依赖前置**（R 运行时 + 包锁 + 批次夹具） | P1 | 末位纳入条件；`verify-listing-linux.mjs` 先进门禁再谈首批 |
| T-04 | 区域驻留部署工件 | P1 | `deployment/` 仅 `local/` |
| T-05 | 多租户在线排队 | P1 | 单租户试点可绕，上线不可绕 |
| T-06 | 知识闭环收口（在跑） | P1 | 无工件，等产出后并入判据 |
| T-11 | 装配面：插件装卸 + 场景可配 | P1 | 卡"学经验→生成插件"（看板 §7 阶段 2） |
| T-14 | 装配面：`schedule`/`goal` 恢复 | P2 | 手工可触发，阶段 3 再开 |
| T-15 | 装配面：`hmr` 恢复 | P3 | 仅开发效率，最后 |
| T-07 | 硬编码限制审计收口（在跑） | P2 | 无工件；且"HTTP 只有 GET"口径待澄清（V-18） |

---

## 3 需用户决策（3 项）

| ID | 事项 | 默认建议 | 不决会卡住什么 |
|---|---|---|---|
| D-1 | 验收基线提交 | **以 `cdd1c19`（远端 tip）为验收基线**，`fed882b` 仅作对照 | 回执 `commit` 字段不可比，证据链断在第一环 |
| D-2 | 本轮 HOLD 的处理口径 | **接受 DVP 的 `ENGINEERING_VERIFIED` 回执作为"工程可复现"证据，但不解除 HOLD**；同时请给隔离 PG 让宿主段与学习轮可跑 | 若不接受工程级回执，本轮无可交付结论；若误当放行依据，则越过 DEV-D07 §0.2 的证据分级红线 |
| D-3 | 装配面恢复范围与授权 | **本轮不动；阶段 2 只批"插件装卸 + 场景可配"，`schedule`/`goal` 留阶段 3，`hmr` 最后**；改动须人类评审后落地 | "学经验→生成插件"无法闭环成自动流程，每轮生成都要人工装；且 `host-profile-rows.test.ts` 断言与 D10 分流结论需同步 |

---

## 4 阻塞清单

见看板 §6（B-1…B-11）。本轮主线直接依赖 **B-8（基线提交）**；DVP 的 PASS 级回执另依赖 **B-9（夹具冻结）、B-10（阈值签核）、B-11（宿主段环境）**，这三项不阻断 ENGINEERING 级回执的产出。
