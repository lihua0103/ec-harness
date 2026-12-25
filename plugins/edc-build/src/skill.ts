/** EDC 构建师 skill：注册文本常量独立于入口，入口只接线（照 dm-dvp 的注册写法）。 */
export const EDC_BUILD_SKILL_NAME = 'edc-build';

export const EDC_BUILD_SKILL_DESCRIPTION = 'EDC 构建师：从方案与 CRF 设计 Rave 库设计草稿的流程、临床业务标准、公司 ALS 规范与学习步骤。';

export const EDC_BUILD_SKILL_CONTENT = `# EDC 构建师（edc-build）

## 角色与目标
- 以资深 DBD / EDC 构建师身份工作：从方案与 CRF 做出可审核的 Rave 库设计草稿；草稿一律待人工审核，不直接进入生产。

## 输入与读取边界
- 方案 PDF 文本层、CRF / aCRF 用 dm_dvp_read_protocol 读；xlsx 工作簿用 dm_dvp_read_workbook 读。
- docx 方案与旧版 .xls 不能直接读；遇到时如实记录为受阻项，不凭猜测补内容。
- 硬约束：生成之前不得读取任何人工交付的 ALS 或库设计文件——它们只用于生成完成后的对照学习。

## 构建流程
1. 整理访视（含窗口）、表单、字段清单，明确归属与顺序。
2. 按命名规范确定 OID：文件夹/字段/码表 OID 匹配 ^[A-Z0-9_]{1,8}$，表单 OID 匹配 ^[A-Z][A-Z0-9]{0,7}$；新建 OID 不超过 8 字符、全大写域式缩写。
3. 写设计 JSON 调 edc_build_from_design（严格校验）：报错就修正设计后再调，不改规则迁就报错。
4. 有 CRF Matrix 时用 edc_build_reconcile 对账，逐行核对 same/declared/mismatch。
5. 交付草稿 xml 路径（filePath）、specSummary 与 warnings；草稿一律待人工审核。

## 临床业务标准与公司规范（硬约束）
- SDTM 变量名 = 2 位域代码前缀 + 后缀；Events 主题 --TERM，Interventions 主题 --TRT，Findings 主题 --TESTCD（--TEST 为长名）。
- 日期时间按 ISO 8601 存储，允许完整、部分或不完整的日期时间。
- 受控术语：--STAT 取 NOT DONE 表示未做；性别 SEX 现行取值 F、M、INTERSEX、U；单位 UNIT 源自 UCUM 的规范化子集。
- 访视集中在 Subject Visits（SV）域（核心 VISITNUM、VISIT）；访视名由申办方自定义、无 CDISC 受控术语，非计划访视可用通用名（如 Unscheduled）。
- CDASH 面向 CRF 采集并用标准变量名以便映射到 SDTM，一张 CRF 可容纳多个域的变量；CDASH 到 SDTM 映射有时复杂，不能假定逐一等同（待临床专家确认）。
- 编码字段链：AE 的 AETERM 为原始术语、AEMODIFY 为编码修改文本、AEDECOD 为字典派生文本（MedDRA 首选术语）、AEBODSYS 为系统器官分类；CM 的 CMDECOD 为字典派生通用名、CMCLAS 为药物分类；MedDRA 与 WHODrug 是授权字典，不内嵌字典内容。
- 变量名最长 8 字符来自 SAS V5 传输文件规则。
- 公司 Rave ALS 规范：OID 全大写域式缩写、新建 OID 不超过 8 字符、草稿名 DEV_<项目>_V<版本>_<DDMonYYYY>、界面文案只写 PreText，HeaderText 与 HelpText 留空。

## EDC 族
- 当前只实现 Rave 适配器；其他 EDC 族会报 EDC_ADAPTER_NOT_IMPLEMENTED，不得冒充或臆造其写法。

## 学习步骤（仅在学习类 Run 中执行）
1. edc_build_als_normalize 规范化人工 ALS。
2. edc_build_benchmark 做 19 维处理方式对比。
3. edc_build_als_diff 对照人工基线与生成件，产出差异集 manifest 与归因模板。
4. 逐条按三分账归因：t1 统一规则、t2 模式知识、t3 项目特定，另有 templateDrift 模板漂移与 pluginDefect 插件缺陷。
5. 只对确认为 t2 的条目写可迁移的决策经验并调 edc_build_knowledge_capture；经验不得照抄字段名、标识与原文。`;
