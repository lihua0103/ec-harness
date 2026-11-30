# evidence/s3 · S3 合成集成与身份隔离证据骨架（D18）

**这里没有已执行的结果。** 本目录是模板、登记结构、负测用例与机械校验器；每条记录当前都是 `NOT_RUN` 或 `BLOCKED`。任何 `PASS` 只能由执行人在目标/合成环境实际运行后，填入结果计数、阈值、时间、执行与复核主体、工件引用，并通过机械校验——校验通过也只证明登记表结构成立，不产生验证结论。

## 文件

| 文件 | 用途 | 状态 |
|---|---|---|
| `evidence-registry.sample.csv` | 证据登记表（29 条骨架行：16 条工程级 `ENG-*` + 13 条目标环境用例） | 全部 `NOT_RUN`/`BLOCKED` |
| `registry.schema.json` | 单条记录的 JSON Schema（字段、枚举、计数格式） | 结构契约 |
| `check-evidence.mjs` | 机械校验：必填字段、PASS 纪律、空白阈值、职责分离、证据级别下限、阻塞三要素 | 可运行，`--self-test` 自测 |
| `negative-test-template.md` | GOV-01–10、ID-01/02、ISO-01 逐条可执行负测模板（前置/步骤/预期/证据字段） | 模板，未执行 |
| `target-environment-checklist.md` | 外部门闩 `G-01`–`G-08`、验收前登记字段、执行前后检查项 | 全部 `BLOCKED` |

## 使用

```bash
node evidence/s3/check-evidence.mjs --self-test
```

```bash
node evidence/s3/check-evidence.mjs evidence/s3/evidence-registry.sample.csv
```

```bash
node evidence/s3/check-evidence.mjs --json <登记表.csv|.json>
```

退出码：`0` 无错误，`1` 存在错误，`2` 用法/读取错误。

## 登记约定

- **状态只有** `PASS` / `FAIL` / `BLOCKED` / `NOT_RUN` / `N/A`；`N/A` 必须写 `approvalScope`。
- **结果计数**固定格式 `pass=N fail=M total=N`，`PASS` 要求 `fail=0`、`pass>0`、`total=pass+fail`。
- **PASS 必须有**：非空且非占位的 `threshold`、`artifactRef`、`executedAt`、`executor`、`reviewer`（复核人 ≠ 执行人）。
- **阈值未签署**（空或含【待签署】等占位符）一律不得记 `PASS`——按 D06 §3.3 T4 折算 `NOT_RUN`。
- **证据级别下限**：目标环境用例（GOV/ID/ISO）最低 `ENVIRONMENT_VERIFIED`，工程单测（`ENGINEERING_VERIFIED`）不得充当其结论（D06 §3.3 T5）。
- **BLOCKED / NOT_RUN 必须写** `blockedBy`、`blockerOwner`、`blockerDue`。
- **目标环境记录**：复制本目录样例为企业受控副本后回填；真实证据不放本目录、不进 Git 或公共 CI 日志，只留受控位置编号与摘要。

## 边界

- 本目录不是验证计划、验证报告或放行依据；D24（稽查轨迹彩排）、D30（预放行清单）、D36（QA 见证）引用登记表时必须核对实际运行证据，不能只引用本骨架。
- `check-evidence.mjs` 不执行登记表中的命令，不读取真实临床正文，不写文件。
- 目标环境未就绪时，只允许在本机合成夹具上执行 `ENG-*` 子集，并在 `environment` 字段如实写明；不得把工程级结果升级为目标环境结论。

*D18 交付骨架 · v0.1 · 2026-11-26。*