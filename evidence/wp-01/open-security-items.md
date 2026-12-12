# B0 未决安全项登记

本文件登记 B0（WP-01 / WP-02 / WP-03）验收时仍未关闭的安全事项。责任人只写到角色，不写人名；「入口现状」只陈述现状，不代表已授权处置。登记日期：2026-12-09。数字来源文件：`evidence/wp-01/direct-scripts-controlled-list.json`（直连脚本统计）、`evidence/wp-03/decision-switches.json`（决策开关）、`evidence/wp-02/store-authorities.md` 与 `evidence/wp-02/store-authorities.json`（存储权威）、`docs/UPSTREAM-BASELINE.md`（上游升级记录）、`docs/clinical-doc/03-详细开发计划.md`（各 WP 主责角色）。逐条脚本清单见同名 JSON。

## 1 敏感直连脚本

共 96 条，全部 `disposition = controlled-pending-removal`（受控、待移除）；其中高风险 21 条、中风险 75 条；扩展名分布 `.mts` 85、`.mjs` 10、`.ts` 1；带生产地址 70 条、带删除语句 21 条（均取自来源 JSON 的 `hasProductionAddress` / `hasDeleteStatement` 字段）。

| 分组 | 条数 | 高风险条数 | 中风险条数 | 责任人角色 | 入口现状 | 待决事项 |
|---|---|---|---|---|---|---|
| `plugins/dm-dvp` | 2 | 0 | 2 | 运维/安全负责人（待任命） | 脚本仍在仓库内，处置状态为 controlled-pending-removal；来源未说明是否已有禁用入口或执行拦截 | 处置权确认与移除排期（来源未说明排期） |
| `plugins/dm-listing` | 4 | 0 | 4 | 运维/安全负责人（待任命） | 同上 | 同上 |
| `plugins/dm-participants` | 90 | 21 | 69 | 运维/安全负责人（待任命） | 同上；高风险条目集中在 `probe-*.mts`、`dedup-via-temp.mts`、`place-rbqm-pp.mts`、`registry-write-dedup.mts` 一类探测/写入脚本 | 同上（高风险 21 条优先） |
| 合计 | 96 | 21 | 75 | 运维/安全负责人（待任命） | — | — |

责任人角色说明：`03-详细开发计划.md:69` 把「复核 rc.1/rc.5 和敏感直连脚本处置权」列在 WP-01 之下，WP-01 主责角色为平台架构师（`03:67`）；`03:71` 的 WP-01 交付与验收要求「未决安全项列责任人与禁用入口」。来源没有把这 96 条脚本按插件包指派给任何角色，故本表原记「未指派」；现按处置口径指派为运维/安全负责人（待任命），平台架构师保留处置权复核与验收签署，两者不合并。指派口径与任职人状态见 `docs/clinical-doc/08-依赖锁与责任人.md` §2（SEC-01）。

## 2 存储权威未决项

状态：**已登记，未收口**（`store-authorities.md` 首段）。登记表内各库 `authority` / `writable` 留空为 null，校验脚本按未决如实报不通过；第 4 节收口五步（停写者、备份记摘要、改启动脚本指向、跑校验、封存其余副本）现状未执行。

| 编号 | 未决内容 | 阻塞于（原文压缩） | 责任人角色 | 入口现状 |
|---|---|---|---|---|
| STG-10-D1 | 哪一份是控制面权威、哪一份是知识权威？候选：控制面四份（规范名 / 部署生成 / 常驻在用 / 隔离环境），知识两份（规范名 / 部署生成） | 项目负责人（平台负责人）在 WP-02 收口评审时决定 | 项目负责人（平台负责人） | 未决前任何一份都不得宣称可写权威；`store-authority-check.mjs` 预期退出码 1 并逐份列出未决库 |
| STG-10-D2 | 部署生成器 `scripts/workbench-deployment.cjs:398` 是否改回规范名 `control.sqlite`？ | 部署脚本负责人确认迁移提示方案后 | 部署脚本负责人 | 生成器目前仍产出旧名 `workbench.sqlite`；没有自动数据迁移（config.ts:666-668），改名后现有部署会指向空库 |
| STG-10-D3 | `.runtime` 下常驻服务启动脚本是否改为只指向权威库？ | 负责人同意读取 `.runtime` 脚本并确认指向方案后 | 运维负责人（待任命；原文只写「负责人」，未写具体角色） | `.runtime` 下脚本本任务未获准读取，`workbench-startup.sqlite` 实际路径登记为「待核实」 |

## 3 上游升级相关未执行项

现行基线 `0.2.3-alpha.4`，`git rev-parse HEAD` = `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`（`UPSTREAM-BASELINE.md:66`）；升级全程上游受跟踪改动为 0（`PLT-07`，`:66`）。

| 条目 | 现状（压缩自 UPSTREAM-BASELINE.md，带行号） | 前置条件 | 责任人角色 |
|---|---|---|---|
| 全量门禁在 alpha.4 上修复后复跑 | 首轮 26/28 通过、失败 2 项共 8 个用例（`:110`）；修复后两个包单独复跑通过（`:111`）；**修复后的全量门禁复跑尚未执行**，结果以后续回执为准（`:112`） | 各单元 `lib` 与 `apps/web/dist` 已按升级步骤重建（`:77-79`） | 平台架构师（WP-01 主责，`03:67`） |
| SDK 验收套件修复后全量重跑 | 首轮 9 个有结论用例 8 过 1 败，第 10 个崩溃（`:127`）；**修复后全量重跑进行中**，结果见后续回执（`:128`） | overlay 条目补包名修复已落地（`:98-101`） | 平台架构师 |
| 按锁定源码核对架构与真实公开 exports/UI/provider 调用链、依赖与运行环境检查、插件装配及安全测试 | **尚未完成**；在线文档与源码获取成功不能替代这些验证（`:51`） | 以现有只读 checkout 为基线（`:158`） | 平台架构师 |
| `upstream/deepseek-harness` 坏检出（只有 `.git`、`rev-parse` 失败、残留 `shallow.lock`）的删除/重建 | **不得**作为基线或构建输入；属破坏性动作，本轮未处理（`:58`） | 需用户确认 | 未指派 |
| 真实运行终态 UNKNOWN：退出证明只能到「运行时进程」一级 + 目录 32768 输出上限 | 既有局限，与 alpha.4 无关，**未关闭**（`:132`、`:122-123`） | 来源未说明 | 平台架构师 |
| 真测脚本不自己起控制面；全新控制面库需先设默认发布指针 | 既有局限，**未关闭**（`:133`） | 来源未说明 | 平台架构师 |

## 4 决策开关

七个开关全部 `default = off`，且 `enforcedBy` 为空、`enforcementNote` 为「本批只登记，未在代码中强制」（字段取自 `decision-switches.json`）。

| 开关名 | 默认值 | 最晚决定点 | 关联需求 |
|---|---|---|---|
| `knowledge.auto-adoption`（P-K） | off | WP-09 | KNW-08、KNW-09、KNW-13 |
| `knowledge.binding-service-mode`（P-B） | off | WP-10 | KNW-12 |
| `run.multi-step-mode`（P-O） | off | WP-10 | 无（来源为空数组） |
| `tenant.region-keys`（P-T） | off | WP-16 | STG-08、STG-12 |
| `domain.namespace-dictionary`（P-X） | off | WP-08 | KNW-01、KNW-14、PRJ-03 |
| `release.stop-propagation`（P-R） | off | WP-18 | REL-05 |
| `plugin.shared-controlled-channel`（P-G） | off | WP-18 | KNW-16、I18-02 |

## 5 待用户裁定的事项

- STG-10-D1：哪一份是控制面权威、哪一份是知识权威（来源：`evidence/wp-02/store-authorities.json` 的 `pendingDecisions`；`store-authorities.md` §6）。
- STG-10-D2：部署生成器 `workbench-deployment.cjs:398` 是否改回规范名 `control.sqlite`（来源同上）。
- STG-10-D3：`.runtime` 下常驻服务启动脚本是否改为只指向权威库（来源同上）。
- 七个决策开关的开启与最晚决定点（来源：`evidence/wp-03/decision-switches.json`）。
- 96 条敏感直连脚本的处置权确认与移除排期（来源：`docs/clinical-doc/03-详细开发计划.md:69`）。
- `upstream/deepseek-harness` 坏检出的删除/重建（破坏性动作，需确认）（来源：`docs/UPSTREAM-BASELINE.md:58`）。
- 未决安全项的责任人指派与禁用入口清单（来源：`docs/clinical-doc/03-详细开发计划.md:71`）。
