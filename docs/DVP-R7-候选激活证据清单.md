# DVP 知识候选激活证据清单（R7 轮）

> 用途：供人工决定是否激活候选。候选保持 CANDIDATE，本清单不构成激活动作。
> 数据边界：只登记结构、统计与知识元数据；不含受试者数据、真实规则正文或项目敏感信息。

## 一、R7 正式沉淀候选

| 项目 | 值 |
|---|---|
| 候选 id | `cbc86056-5826-41c4-b93f-d0b9c763dcc1` |
| 修订 | rev1 |
| 状态 | CANDIDATE（未激活） |
| 标题 | DVP 行级必填列的空值诊断闭环（提取别名→行级合约→写簿保真） |
| scope / plugin | plugin / dm-dvp |
| topics | `writer`、`boundary`（命中所属批准目录受控词表） |
| 来源轮次 | R7（2026-12-06） |
| 来源个案 | `3e7b21ff-720b-45fc-8d3f-69eaebdad731`，状态 PROPOSED |
| 来源事件 | `qc.completed`，session `session-2bbf7d04-b7ff-422e-a488-42be7868d931` |
| 幂等/重复 | `duplicate=false`（新候选，非种子复制） |
| claims | 1 条（内容为“按页读取目标列、统计非空计数、全列非空为通过”） |
| validate 结果 | **未执行**：无绑定验证套件，`knowledge_validation_tasks` 为 0；不能宣称已验证 |
| 预计覆盖 sheet | Manual Review、Dynamic（写簿门禁覆盖所有填充列） |
| 预计覆盖列 | MR `Query Targeted Field`（E）；Dynamic `Discrepancy Text Message`（G） |

### 支撑证据

| 证据 | R6（修复前） | R7（修复后） |
|---|---|---|
| MR `Query Targeted Field` 非空/数据行 | 0 / 332 | 325 / 325 |
| Dynamic `Discrepancy Text Message` 非空/数据行 | 0 / 236 | 39 / 39 |
| 中间 NDJSON 键 | `mr.ndjson`/`dyn.ndjson` 键存在、值为空 | 键与值均存在 |
| 写簿门禁 | 上游空值透传 | `FILL_COLUMN_ALL_EMPTY` / `FILL_COLUMN_PARTIAL` 拒绝整列空值 |

代码落点（不含数据）：
- 提取别名：`plugins/dm-dvp/src/parse.ts` 的 `relatedFields` 别名（`related fields` / `query targeted field` / `field name`）。
- 行级诊断：`plugins/dm-dvp/src/parse.ts` 的 `MISSING_TARGET_FIELD`；`plugins/dm-dvp/src/input.ts` 的错误码；`plugins/dm-dvp/src/rules.ts` 的 `MISSING_DISCREPANCY_TEXT`。
- 写簿保真：`plugins/dm-dvp/src/write.ts` 的 `FILL_COLUMN_ALL_EMPTY` / `FILL_COLUMN_PARTIAL`。

### 激活前所需人工决策

1. 为候选补齐**绑定内容摘要的验证套件**（positive/negative/boundary 三类用例），当前无自动验证任务，validate 不可宣称通过。
2. 将 claims 拆成可执行断言（如“MR E 列空值计数=0”“Dynamic G 列空值计数=0”），并绑定已安装套件用例 id。
3. 人工复核候选抽象是否去项目化、是否与既有 ACTIVE 种子冲突或可合并。
4. 激活后需回归：R7 两列空值必须保持 0，且不得放宽写簿门禁。

## 二、历史候选（供对照，均不激活）

| 候选 id | 来源轮次 | 状态 | validate | 预计覆盖 | 备注 |
|---|---|---|---|---|---|
| `c80d4fe2-2528-4e6d-a0b0-f5c8ad8559a1` | R6 | CANDIDATE | 平台记录 ok=true | 母本列语义契约、恒空业务列核验（EC/MR/Dynamic 列保真） | topics=template/writer/boundary；保持候选 |
| `9f1f9e2e-26fc-4a1d-9286-bf5f851d2b8f` | R6 | CANDIDATE | 与种子摘要逐字节相同 | 无新增覆盖 | 绕过受控 topics 的复制沉淀，审核应拒绝 |
| `cbc86056-5826-41c4-b93f-d0b9c763dcc1` | R7 | CANDIDATE | **未执行（无套件）** | MR E 列、Dynamic G 列 | 本清单第一节 |

## 三、结论

E/G 全空的根因在**提取别名 + 行级合约 + 写簿保真**三段，不在写簿丢列；R7 产物已验证两列空值为 0。候选 `cbc86056…` 可进入人工审核，但因无绑定验证套件，暂不具备激活条件。
