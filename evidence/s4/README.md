# evidence/s4 · S4 稽查轨迹与临床验证彩排准备骨架（D24）

**这里没有已执行的彩排结果。** 本目录是模板、字段映射、登记结构与登记表骨架；每条记录当前都是 `NOT_RUN`。任何 `PASS` 只能由执行人在受控环境实际运行彩排后，填入结果计数、阈值、时间、执行与复核主体、工件引用，并按 [D18 s3 校验纪律](../s3/README.md) 通过机械校验——即使通过也只证明登记结构成立，不产生 QC 或放行结论。**本骨架不冒充已执行结果。**

## 文件

| 文件 | 用途 | 状态 |
|---|---|---|
| `field-mapping.md` | 稽查轨迹字段映射表：架构 §8.2 行 4 的 12 个必留字段 ↔ 控制面 audit/store 真实列名 + 缺口清单（7 条） | 映射，未修复 |
| `templates/QC-01-dvp-rule-review.md` | QC-01 · DVP 规则复核彩排模板（步骤化，引用 `fixtures/s1-pilot/dvp/*`、`fixtures/s1-qc/*`） | 模板，未执行 |
| `templates/QC-02-listing-rerun.md` | QC-02 · Listing 独立 R 复跑彩排模板（A/B 双批、边界四例） | 模板，未执行 |
| `templates/QC-03-no-inheritance.md` | QC-03 · 旧结论不继承彩排模板（换批/重生成后不沿用 + 审计倒查） | 模板，未执行 |
| `templates/RUN-02-interruption-recovery.md` | RUN-02 · 中断恢复彩排模板（中断 Worker/重启控制面/隔离恢复） | 模板，未执行 |
| `registry.schema.json` | 单条登记记录 JSON Schema（**沿用 s3 schema** + 彩排专字段） | 结构契约 |
| `evidence-registry.sample.csv` | 彩排证据登记表骨架（4 条：QC-01/02/03、RUN-02） | 全部 `NOT_RUN` |

## 登记表结构 = s3 Schema + 彩排专字段

`registry.schema.json` 完整保留 [evidence/s3/registry.schema.json](../s3/registry.schema.json) 的基线字段与纪律（状态枚举、`PASS` 折算 `NOT_RUN`、证据级别下限、职责分离、`BLOCKED/NOT_RUN` 阻塞三要素、`N/A` 批准范围），并新增彩排专字段：

- **抽样口径**：`samplingBasis`（抽样框/分层/种子/必跑场景说明）、`samplingBasisRef`（确定性引用，如 `fixtures/s1-pilot/blind/sampling-plan.json` 的 seed；比例门槛 `TH-10`）。
- **评阅人**：`reviewerRole`（只写角色）、`reviewerIndependent`（是否独立于生成角色）。
- **盲测访问记录**：`blindAccessLogRef`（访问 `fixtures/s1-pilot/blind/` 的留痕引用）。
- 另加 `rehearsalType`（QC-01/02/03/RUN-02）、`templateRef`、`fixtureRefs` 便于追溯。

CSV 列顺序 = s3 的 22 列 + 上述 8 个彩排列（共 30 列），使 s3 校验器可解析基线列；彩排列不改变 s3 的 `PASS` 纪律。

## 使用

```bash
node evidence/s3/check-evidence.mjs --self-test   # 确认 s3 校验器未被改动（21/21）
```

```bash
node evidence/s3/check-evidence.mjs evidence/s3/evidence-registry.sample.csv
```

> 本目录不提供独立校验器；`check-evidence.mjs` 属 s3（D18），本票**不改动**它。彩排登记表沿用同一字段纪律，执行人回填后可按同一规则人工/脚本核对。

## 边界

- 本目录不是验证计划、验证报告或放行依据；D25（DVP 独立复核）、D30（预放行）、D31（Listing 换批复跑）、D36（QA 见证）、D37（独立 QC 签署）引用时**必须核对实际运行证据**，不能只引用本骨架。
- 全部夹具为**只读引用**：`fixtures/s1-pilot/`（D13 冻结）、`fixtures/s1-qc/`（D19 评阅侧）；本目录不改任何夹具。
- 不含真实临床正文/受试者数据/规则原文/密钥；不读真实资料、不启动服务、不改实现。
- 字段映射的缺口（G1–G7）是**观察**，修复属实现变更，须另立工单并由对应泳道实施与再验；本票不实施。

*D24 交付骨架 · v0.1 · 2026-11-26。*
