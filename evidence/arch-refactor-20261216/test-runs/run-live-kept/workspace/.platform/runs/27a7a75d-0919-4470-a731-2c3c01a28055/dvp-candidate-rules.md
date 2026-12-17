# DVP 候选规则清单（合成验证）

- **Run**: `27a7a75d-0919-4470-a731-2c3c01a28055`
- **Plan**: `3972c2b0ec81872ec4536e726a55996b62f5bee366317ca34a3881c44584c42c`
- **生成时间**: 2026-12-16T11:42:51+08:00（Asia/Shanghai）
- **合成声明**: 本清单全部为合成数据，不含任何真实业务数据、真实受试者或真实研究方案。输出为候选（candidate），需业务复核；不代表已在 EDC 实施或通过 UAT。

## 1. 依据与材料状态

| 项目 | 状态 | 说明 |
|---|---|---|
| 项目工作空间（RUN-LIVE 合成工作目录） | 空 | 未发现研究方案、DVP 模板、数据库结构或已有规则文件 |
| 模板结构来源 | 部署目录 `release-dm-dvp.json`（ec.dvp@0.3.31 描述符） | 采用其 `clinicalRoleTopicHints` 三表结构：`dvp_check_sheet` / `check_rule_sheet` / `summary_report` |
| 方案基线 | 合成（SYN-PROT-001） | 显式声明的合成假设 A1–A5（访视、界值、窗口、codelist），全部占位 |
| 本 run 注册应用 | `ec.build@0.1.0` | 见第 4 节角色诊断 |

## 2. 合成方案基线（SYN-PROT-001，占位假设）

- **A1 访视集合**：SCR / V1 / V2 / EOT / FU；合成域：DEM、IE、CM、VS、AE、LB、EX、DS
- **A2 入排界值**：年龄 18–75 岁；知情同意先于任何研究操作
- **A3 访视窗口**：V1 相对首次给药 -3~+7 天；V2 相对首次给药 +24~+38 天
- **A4 生命体征界值**：收缩压 60–260 mmHg；舒张压 40–150 mmHg
- **A5 限定术语**：性别 {M, F, U}；AE 持续标记 {Y, N}

## 3. 候选规则（12 条，均为 candidate）

| 规则 | 域 | 类型 | 级别 | 要点 |
|---|---|---|---|---|
| DVP-CR-001 | DEM | missing | Error | 筛选期必填（年龄、性别）缺失 |
| DVP-CR-002 | VS | range | Warning | 生命体征超合成范围（A4） |
| DVP-CR-003 | IE/EX | logic-date | Error | 知情同意晚于首次给药 |
| DVP-CR-004 | AE/IE | cross-form | Error | AE 起始早于知情同意 |
| DVP-CR-005 | VISIT | visit-window | Warning | V1/V2 超合成窗口（A3） |
| DVP-CR-006 | LB | duplicate | Warning | 同访视同参数重复记录 |
| DVP-CR-007 | DEM | codelist | Error | 性别超合成 codelist（A5） |
| DVP-CR-008 | AE | logic-missing | Warning | 未结束事件缺持续标记 |
| DVP-CR-009 | EX | logic-date | Error | 停药日期早于给药日期 |
| DVP-CR-010 | DS/EX | cross-form | Error | 完成日期早于末次给药 |
| DVP-CR-011 | CM | coverage | Info | 治疗期无合并用药记录提示 |
| DVP-CR-012 | DEM | range | Error | 年龄超合成入排界值（18–75） |

统计：共 12 条（Error 7 / Warning 4 / Info 1）；覆盖合成域 DEM、IE、CM、VS、AE、LB、EX、DS、VISIT。
用例候选：每条规则一比一挂接正例触发条件与反例通过条件（均为合成定义，未执行数据级验证）。

## 4. 临床角色诊断（控制面）

- 诊断码：`ROLE_VERSION_NOT_FOUND`、`ROLE_REQUIREMENT_UNMET`
- 事实：本 run 注册应用 `ec.build@0.1.0` 要求角色 `clinical.edc-builder@2.0.0`（`release-edc-build.json` requirements），而已发布角色清单仅含 `clinical.dbd / clinical.dm / clinical.medical / clinical.pm / clinical.stats`（均 1.0.0）。要求角色不在清单中 → 版本未找到；角色要求未满足。
- 影响：本清单是运行输入指定的合成验证产出，与该未满足的角色要求无关，**不构成 ec.build 的构建交付**。

## 5. 规则诊断与限制

- **P2 待澄清**：合成 codelist 与真实字典映射未经核对；合成窗口/界值为占位假设，落地前须以真实方案与数据库结构替换。
- **P3 观察项**：工作空间未提供已有规则，无法做规则去重与冲突对账，补充材料后需重新对账。
- **限制**：输出为候选，需业务复核；全部内容为合成数据。

## 6. 交付物

| 文件 | 说明 |
|---|---|
| `dvp-candidate-rules.json` | 结构化候选清单（三表结构 + 合成基线 + 角色诊断 + 汇总） |
| `dvp-candidate-rules.csv` | 核查清单平表（12 条，可直接评审） |
| `dvp-candidate-rules.md` | 本说明文档 |
