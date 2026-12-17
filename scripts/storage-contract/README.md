# 存储合同集（需求 STG-02，批次 B0）

## 目的与出处

需求 STG-02「建立引擎无关的约束、幂等、事务回滚、快照隔离、乱序与并发合同集」：把存储行为写成
与引擎无关的可执行探针（架构 §6.5 策略 2「先冻结行为，再换实现」），每个存储引擎跑同一版合同。
本批另覆盖单一写者（PLT-02/NFR-03）与输入基线（PLT-01）。schema 阶梯与写者租约相关合同不在本批，
之后并入。合同清单：控制面 `contracts/control.mjs`，知识库 `contracts/knowledge.mjs`，导出名统一为 `CONTRACTS`。

## 怎么跑

```bash
node scripts/storage-contract/run.mjs                        # 全部适配器
node scripts/storage-contract/run.mjs --adapter control-pg   # 只跑控制面 PG
node scripts/storage-contract/run.mjs --out <文件>            # 另存结果 JSON
node scripts/storage-contract/run.mjs --adapter control-pg --update-reference
```

PG 适配器实际在对应包根用 `node node_modules/tsx/dist/cli.mjs
<适配器绝对路径> <输出文件绝对路径>` 启动（与包内测试同方式），连接参数取 `PG*` 环境变量
（原 SQLite 适配器已随 SQLite 退役删除，2026-12-13；PostgreSQL 为唯一存储后端）。

## 四个状态

- **PASS**：探针实测达到 `target` 写明的架构目标。
- **GAP**：探针实测未达到目标。每条 GAP 必须登记进 `gaps/<域>.json`（`{ id, owner, basis }`，
  owner 写归属工作包、找不到写「待排」，basis 写架构/需求原句与现状），否则运行器判 FAIL。
- **NOT_RUN**：本批未执行——适配器尚未接入。
- **FAIL**：适配器 ERROR、缺结果、参考结果为 PASS 而现在不是 PASS、或 GAP 未登记。任何 FAIL
  使退出码为 1（末行 `STORAGE_CONTRACT_EXIT=1`）。

## 参考结果

`reference/<适配器名>.json` 冻结上一轮实测（含主仓库与 upstream 的 git HEAD）。用
`--update-reference` 重新生成；参考为 GAP 而现在 PASS 时运行器仍判 PASS 并提示「参考结果需更新」。

## 文件布局

- `run.mjs`：入口接线（参数 → 运行 → 判定 → 输出 → 退出码）。
- `lib/`：`parse-args.mjs`（参数解析）、`run-adapter.mjs`（适配器启动与 NOT_RUN 合成）、
  `judge.mjs`（判定规则与参考结果读取）、`report.mjs`（表格/汇总、--out、参考文件写入）。
- `contracts/control.mjs`：控制面合同清单（id、类别、需求、目标、探针做法）。
- `adapters/control-pg.ts`、`adapters/knowledge-pg.ts`：控制面/知识库 PG 适配器入口（只做接线）。
- `adapters/control-pg/`、`adapters/knowledge-pg/`：探针按类别拆分——`support.ts`（临时库/只读
  核对/子进程辅助）、`schema.ts`、`constraints.ts`、`idempotency.ts`、`transactions.ts`（含快照
  隔离）、`ordering.ts`、`concurrency.ts`、`writers.ts`、`baseline.ts`、`rls-registry.ts`。
- `workers/*.ts`：多进程用例子进程（认领、派发争抢、租约持有），各做一件事，
  结果一行 JSON 打到 stdout。
- `gaps/control.json`：控制面 GAP 登记；`reference/`：参考结果。

## PG 适配器约定（已接入）

- 文件在 `adapters/control-pg.ts`、`adapters/knowledge-pg.ts`，按 `contracts/<域>.mjs` 的
  id 实现全部合同。
- 运行方式：在对应包根用 `node node_modules/tsx/dist/cli.mjs <适配器绝对路径>
  <输出文件绝对路径>` 启动；`process.argv[2]` 是输出文件路径。
- 每条合同独立临时库（`os.tmpdir()` 下 `mkdtemp`，结束清理），只写合成数据；写入走 store 方法，
  只读核对用只读连接。
- 每条结果 `{ id, status, observed, evidence }`：status ∈ `PASS`（实测达标）/`GAP`（实测不达标）/
  `ERROR`（探针自身异常，observed 写「探针异常:」加错误信息）；observed 写实测现象（带关键数字
  或错误码），evidence 写观察手段。
- 全部跑完把 `{ "adapter": "<名称>", "engine": "pg", "results": [...] }` 写入输出文件，退出码 0；
  自身崩溃退出码非 0 并把错误打到 stderr；日志只走 stderr。

## 出回执

```bash
node scripts/plan-receipt.mjs run --wp WP-02 --id stg-02 --gate storage-contract --covers STG-02 -- node scripts/storage-contract/run.mjs
```
