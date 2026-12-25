# ec-clinical-edc-build

EDC 构建助手插件。八条业务工具（模型调用，无客户端界面）：

- `edc_build_compile`：CRF Matrix 工作簿（xlsx，base64）＋行级裁决＋参考 ALS（Rave SpreadsheetML，base64）→ 编译为 EDC 无关 BuildSpec，经族适配器输出目标 EDC 导入包（base64）与 sha256。
- `edc_build_reconcile`：Matrix 声明的预期 BuildSpec ↔ 已构建 ALS 的 BuildSpec 逐行（逐表单）对账，返回 same/declared/mismatch 与 rowsDetail。
- `edc_build_benchmark`：两个已解析 ALS 的 19 维处理方式对比（类别判定，阈值定死），返回 consistencyRate、stageIndependentRate、dimensions、residuals 与 pendingReviewAnnotations。
- `edc_build_als_diff`：AI 库设计（generated）对照人工 ALS（baseline，两者各可为 base64 或工作目录内真实文件路径）→ 落盘差异集 manifest、逐条差异 NDJSON、归因模板与完整对照 Excel，返回 12 项指标。
- `edc_build_from_design`：设计 JSON（folders/forms/fields/dictionaries）→ Rave SpreadsheetML 草稿（base64 + sha256 + draftName + 摘要与告警）；给 outDir 时落盘到 outDir/edc-build/。
- `edc_build_als_normalize`：任意格式 ALS（SpreadsheetML 或 Rave 导出 xlsx，base64 或工作目录内路径）→ 规范化 Rave SpreadsheetML 草稿；给 outDir 时同样落盘。
- `edc_build_attribute_round`：对 ALS 对照差异逐条按三分账归因（t1/t2/t3/templateDrift/pluginDefect/unclassified）→ 写出 attribution.json；t2 大于 0 时拆出 T2 子差异集（diff.t2.json + items.t2.ndjson）并过沉淀合同自检。
- `edc_build_knowledge_capture`：把对照差异中逐条确认为可迁移经验（T2）的条目沉淀为 CANDIDATE 知识（不激活）；必带本轮差异集 manifest、已注册模板基线与角色推理校验。

## 结构

- `src/model/`：EDC 无关模型（BuildSpec、CRF Matrix 解析、行级裁决类型）。
- `src/kernel/`：编译（含裁决 Op 应用）、对账、七条经验规则引擎、19 维基准（`src/kernel/benchmark-dimensions.ts`）、ALS 对照、设计编译与知识沉淀。
- `src/edc/`：适配器接口、族注册表（未知族 `EDC_FAMILY_UNKNOWN`，未实现族 `EDC_ADAPTER_NOT_IMPLEMENTED`，均 fail-closed）、Rave SpreadsheetML 解析/写出。
- `src/knowledge-seeds.ts` / `src/knowledge-validators.ts`：知识种子（cardMeta.appliesTo.edcFamilies 随 manifest 族标签）与已安装验证套件（V_CONV_DRAFT / V_CONV_PRETEXT / V_OID_LEN）。

## 硬约束

- 新建 OID ≤ 8 字符，违例 `OID_TOO_LONG` fail-closed。
- SpreadsheetML 列位必须按 `ss:Index` 位移解析（缺 Index 取上一格 + 1，空 Cell 也占位）。
- 参考 ALS 按 FormOID 和 FieldOID 配对。读写与对账覆盖 DraftFieldActive、IsLog、IsRequired、
  ViewRestrictions 和 EntryRestrictions，区分空白与显式 FALSE。表单级查看、录入限制也随表单保留。
  三个字段布尔列可留空，非空时采用 Yes/No、True/False 或 1/0，忽略大小写，原样回写。其他值拒绝出包。
- 参考矩阵声明和网格必须一一对应，重名、缺失或歧义时拒绝出包。仅在 Rave 草稿启用 K5 且 ALL_CRF
  有首夹时允许重建缺失的 U_CRF，记录原因并按首夹逐表落一个 X。full 禁止该重建。
  参考网格须有有效表单行和夹列，筛除未纳入本版的表单后再次检查。U_CRF 复用 ALL_CRF 的完整表头。
- 未安装知识安全 checker 时 importSeeds 失败关闭，不阻断装配与工具。

## 行级裁决与 Python 版 rulings

`rulings` 形参接受 RowRuling[]（op：set_cells/replace_text/append_field/drop_fields/replace_dict/add_dict/rename_dict/drop_rows）。
Python 版生成器的 rulings.json 含本插件不支持的 op（rebuild_checkbox_fields / replace_dict_file / resequence_form），
**需先转换为上述 op 集才能使用；转换器尚未实现**——直接传入会按行号带 op 名 fail-closed 报错。

生成物（ALS 导入包、草稿）需业务审核后才可进入目标 EDC 环境。

### 基准与实测
- 口径：19 维「处理方式一致性」维度表（`src/kernel/benchmark-dimensions.ts`），由未接触任何基准文件的执行者仅依据保存的人工经验规范与 BuildSpec 类型定义盲定；每维输出与项目规模无关的类别，类别相等即一致。阈值在测量前定死，测量后未作调整。
- 实测（2026-12-16，Rave 族）：A＝公司模板，B＝DBD 人工版（DEV_V0.1），C＝AI 旧版，D＝AI 经验版，T＝本插件以 C 为参考库、真实 CRF Matrix 为输入的增量编译产物（draft 模式）。

| 对比 | 一致维度 |
|---|---|
| A–B（人工对人工） | 7/19 |
| C–B | 5/19 |
| D–B | 13/19 |
| T–B（修复前） | 11/19 |
| T–B（修复后） | 14/19 |
| D–T | 17/19 |

- 口径局限（未据此调整）：form-oid-format、form-field-density、yn-question-format、other-specify-pairing 四维的类别串带项目专属违例清单，不同项目间恒不一致，人工对人工亦然；logic-mode 维对解析出的文件恒为 full。经验规范学自 B，对 B 的评分属照样本评分，不是独立验证。
- 修复前后的差异全部来自产品修复：45 个字段的文案由 HeaderText 迁入 PreText、矩阵按规范命名、草稿名按契约生成。逐字段代码回归：T 对 D 差异 45 处，全部为文案迁移。
- T 对 B 的剩余不一致：control-types-standard（产物沿用参考库的裸 RadioButton、Lab Test/Result 写法）及上述 4 个无区分力维度。
- 另：访视夹与矩阵网格不在 19 维基准内，由独立逐格比对验证——2026-12-16 实测：Folders 28/28、90/90 张表单的 X 列集合与参考库相同、U_CRF 的 90 个 X 均在 Subject 列。

### 已知限制
- 逻辑层迁移未实现：编译不把参考库的检查、派导、自定义函数带入产物。draft 模式按规范有意不带并在 `notes` 留计数提示；full 模式遇带逻辑的参考库直接报 `LOGIC_MIGRATION_NOT_IMPLEMENTED`，不产出。
- 早期 Python 生成器的裁决文件需转换后才能使用，转换器未实现（缺 resequence_form、replace_dict_file、rebuild_checkbox_fields 三个 op）。对现行构建做增量修订时，以现行构建为参考库、只写新增裁决即可，不依赖转换器。
- 仅实现 Rave 适配器；其余 EDC 族一律 `EDC_ADAPTER_NOT_IMPLEMENTED`。
- 场景已登记为 `edc.build`（evaluation 用途），应用描述符带 `defaultScenario`；工具不创建 Run。
- 产物是待审核的构建草稿；Fields 中 HelpText 以 `NOTE: to be configured as` 开头的字段，即需在 Rave Studio 人工配置的清单。

## 受管 Run 的方法复核

编译、对账与基准比对在原有结果的 `knowledge.review` 下附带只读复核材料。该步骤不会修改 ALS、重写行级裁决或向 EDC 写入。状态 PINNED 表示有适用方法，NO_MATCH 表示已完成读取但没有可展示的匹配项，UNAVAILABLE 表示无法确认绑定或访问被拒。任何状态均不回落活库。

运行前先构建 platform-knowledge。部署方须为 edc-build 明确授权合适的组织、区域和项目，并通过控制面派发单 Run 的 runBindingFile。仓库旧版默认 worker 模板未提供 edc-build 范围，未配置时普通计算仍可用，复核返回 UNAVAILABLE。工具不接收模型指定的绑定、项目权限或知识快照。编译参数 project 仍只用于草稿命名。

服务按当前交付文件调用受消费许可约束的 readPinned，核对快照与记录摘要。仅提供此插件可见的 ACTIVE 方法，排除缺少证据槽位、声明冲突或未明确支持目标 EDC 族的条目。单条超过 4096 个 JSON 字符时整条不返回，不截断例外条件。每次至多返回五条方法及其适用前提和限制，不带原始来源、项目标识或原始异常。检索记录不构成人工采用或独立验证证据。
