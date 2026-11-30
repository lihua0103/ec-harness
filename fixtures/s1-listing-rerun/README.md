# S5 D31 · Listing 换批复跑记录（合成切片）

> **工单**：D31（泳道 B · S5）· **版本**：v1.0 · **日期**：2026-11-26
> **口径来源**：[DEV-D31 换批复跑记录](../../docs/DEV-D31-LISTING-BATCH-RERUN.md) · [DEV-D19 QC 程序](../../docs/DEV-D19-QC-PROGRAM.md) §2 · [DEV-D07 试点口径](../../docs/DEV-D07-DVP-LISTING-PILOT-SCOPE.md) §2 · [D25 彩排资产](../s1-rehearsal/README.md) · [D13 夹具](../s1-pilot/README.md)

## 1. 这是什么 / 不是什么

**是**：D13 冻结的 Manual Listing 两批次（A 基线 / B 换批）一次完整**换批对账**与**纯 JS 比对契约引擎独立复跑**的机器记录，含逐批事实、逐行归属（两套键口径）、12 项对账、边界用例、实装验证套件 9 用例、不继承判定与 NOT_RUN 清单。

**不是**：

- 不是业务 QC 结论，不是验证报告，不是放行依据；证据级别 `ENGINEERING_VERIFIED`。
- 没有 R 复跑（冻结 R 程序缺失，D25 P-09）、没有模型/服务、没有真实数据；真实模型切片与 R 复跑均 NOT_RUN。
- 不满足 D19 §2.2 独立三要素（单会话执行）。

## 2. 目录

| 路径 | 性质 | 作用 |
|---|---|---|
| `MANIFEST.json` | 清单 | 每文件 sha256 + 字节数 + 边界声明 |
| `rerun-record.json` | 机器记录 | 输入/引擎摘要、键方案、逐批事实、逐行归属、边界用例、9 用例、12 项对账、不继承判定、NOT_RUN |
| `run-suite.mts` | 套件执行器 | 经插件 tsx 回放 `dm-listing.comparison-suite` 的 9 个固定用例（输入为冻结代码） |
| `verify.mjs` | 校验脚本 | 摘要自校验 + D13 绑定 + 实装引擎复算 + 边界复算 + 套件复跑 + 文档要点 |

## 3. 如何校验

```bash
node fixtures/s1-listing-rerun/verify.mjs
```

校验项（任一失败非零退出）：

1. `MANIFEST.json` 摘要/字节数/文件集（无未登记文件）。
2. 五个 D13 输入的摘要与 `fixtures/s1-pilot/MANIFEST.json` 一致（D13 被改动即失败）。
3. 实装 `plugins/dm-listing/src/comparison.ts` 可加载，契约版本与四个模块摘要与记录一致。
4. 行数/分域/规则命中/列头/BATCH/关键键值差异/逐行归属（三元组与引擎全键）复算一致。
5. 实装验证套件经插件自带 tsx 回放 9/9，用例结果与记录逐条一致。
6. BC-EMPTY/BC-SINGLE/BC-MISSING-KEY/BC-SWAP 引擎层复算一致。
7. 12 项对账均为三态、计数 PASS 10 / UNKNOWN 2；不继承 `NOT_INHERITED`；D25 交叉核对 8/8。
8. `docs/DEV-D31-LISTING-BATCH-RERUN.md` 含引擎定位、对账结论、三命令与阈值边界要点。

依赖：`plugins/dm-listing/node_modules/tsx`（插件自带）。缺失时脚本会明确报错，不会静默跳过实装本体。

## 4. 边界与不继承

- 输入只读引用 D13；本目录不改 `fixtures/s1-pilot/`、`fixtures/s1-qc/`、`fixtures/s1-rehearsal/`。
- 目录独立于 `s1-rehearsal/`：D25 的受控冻结按递归文件集校验，在其下新增文件会使 D25 校验失败，故用顶层目录。
- 任何换批/换程序/换环境都按**默认不继承**处理；TH-05…TH-09 未签署，记录中的计数只作实测参考。

## 5. 再冻结

改任一文件 → 重算 `MANIFEST.json` 的 sha256 与字节数 → `node fixtures/s1-listing-rerun/verify.mjs` 全绿。D13 或 dm-listing 引擎模块变更 → 本目录输入/模块绑定先失败，须重跑对账并重生成 `rerun-record.json`。