# evidence/s5 · D30 预放行验证执行登记（S5 · Q 泳道）

**这里登记的是本票（D30）实际执行过的验证命令及其真实计数。** 与 `evidence/s3`（D18 证据骨架，全部 NOT_RUN/BLOCKED）和 `evidence/s4`（D24 彩排模板，全部未执行）不同：本目录的每一条 `PASS`/`FAIL` 都对应本机一次真实运行，计数、时间、环境均以命令实际输出为准。

**边界（必读）：**

- 环境一律为 **本机合成**（`local-dev`，Node v24.9.0 见 `.nvmrc`），证据级别上限为 `ENGINEERING_VERIFIED`。**不得**充当任何目标环境（GOV/ID/ISO/REL/RUN/UX）结论，也不构成本票之外的 QC/放行结论。
- 本目录是 **D30 的执行记录与缺陷登记**，不是验证报告、不是放行依据；预 RC 结论与 P0 门槛对照见 [`docs/DEV-D30-PRE-RC.md`](../../docs/DEV-D30-PRE-RC.md)。
- 独立 QA 见证（D36）尚未进行；本目录的 `reviewer` 为机械复核（`verify-all` 聚合门禁 + 其自检 `verify-all.test.cjs`），**不是**独立人工复核。
- 不修复失败项：失败只登记并归泳道（见报告「缺陷清单」）。本票不改实现、不改 fixtures、不启动服务/浏览器。

## 登记表

`evidence-registry.csv`：沿用 [`evidence/s3` 的 22 列 schema](../s3/registry.schema.json)（`recordId` … `notes`），**一行一次实际执行的命令**。列含义与 `evidence/s3/README.md` 一致：状态只用 `PASS`/`FAIL`/`BLOCKED`/`NOT_RUN`/`N/A`；`PASS`/`FAIL` 必须有 `resultCounts`（`pass=N fail=M total=N`，`total` 闭合）、`threshold`、`executedAt`、`executor`、`reviewer`、`artifactRef`；`BLOCKED`/`NOT_RUN` 必须写阻塞三要素。

- 非测试型命令（`tsc --noEmit`、`build`、规范门禁、自测脚本）按"该命令作为一次检查"计数：通过记 `pass=1 fail=0 total=1`，失败记 `pass=0 fail=1 total=1`。
- 测试型命令（`tsx --test` / `node --test`）按其自身 TAP 汇总的真实 `pass/fail/total` 记。
- 聚合命令 `node scripts/verify-all.cjs` 按其末行 `N/N verification commands passed` 记 `pass=N fail=M total=N`。

## 校验

直接复用 `evidence/s3` 的机械校验器（不复制、不改动）：

```bash
node evidence/s3/check-evidence.mjs evidence/s5/evidence-registry.csv
```

（规则一致：PASS 折算、证据级别下限、职责分离、阻塞三要素。本表 `caseId` 为聚合执行标识（`AGG-*`/`TOOL-*`/`PROTO-*`），不在 D18 `ENG-*` 用例目录中，校验器会给出 `W001` 警告「无法核对最低证据级别」——属预期，不影响结构校验（0 错误）。校验通过只证明登记结构成立，不产生验证结论。）

*D30 交付 · v0.1 · 2026-11-26。*
