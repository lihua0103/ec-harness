# DVP 插件自主训练 · Skill 方式操作文档

> 规范来源：skill `dvp-plugin-training`（`C:\Users\ding_jinghua\.trae-cn\skills\dvp-plugin-training\SKILL.md`）
> 适用：DSH 插件系统（工作台 `http://127.0.0.1:3095`）+ DM DVP 插件（ec.dvp，当前 0.3.14）的训练循环。
> 生成日期：2026-11-30；实操记录见 `4-DVP/Comparison/SHC-2020_DVP_Training_Tracker.xlsx` 与 `docs/DESENSITIZE-V3-GUIDE.md` 的上游脱敏链。

---

## 1. 核心原则：角色分工（不可越界）

| 角色 | 职责 | 禁止 |
|---|---|---|
| **会话 AI（你/助手）** | ① 按模板派发训练任务书 ② 测试验证（生成 DVP vs 真实 DVP 逐项对比）③ 核对经验是否真的沉淀进系统知识库 ④ 根据差异热点编写下一轮任务书 ⑤ 达标后宣布交付 | **不参与训练本体**：不代替插件生成规则、不手改生成物、不绕过工作台直接写 DVP 文件 |
| **DSH 插件系统（被训练者）** | 在工作台新建项目/会话，读取脱敏临床文档，模拟用户操作生成 DVP；由系统 harness 自主判定训练项目经验、识别处理规则、沉淀进系统知识库 | — |

**收敛目标**：系统生成的 DVP 与项目真实 DVP Excel 在 sheet 结构与规则行级处理上 **100% 一致** 才允许交付。

---

## 2. 训练项目目录约定（SHC-2020 实例）

| 内容 | 路径 |
|---|---|
| 项目根 | `D:\project\company\epro\Project\EC-DVP-DSH\SHC-DVP-DSH\` |
| 真实 DVP（标准答案，可全量读） | `4-Data Validation Plan/SHC-2020_Data Validation Plan_V3.0_20221222.xlsx` |
| 脱敏输入（上游 desensitize-v3 产出） | `4-DVP/` 下 `*-脱敏.txt`（方案/CRF/aCRF）、结构元数据 |
| 每轮生成物 | `4-DVP/SHC-2020_DVP_<轮次>_TemplateMatched.xlsx`（如 R2、GP1） |
| 对比报告与长期台账 | `4-DVP/Comparison/`（diff Excel + Training_Tracker.xlsx） |
| 历史轮次归档 | `4-DVP/archive-preGP/` |

---

## 3. 每轮循环（5 步）

### 第 1 步 · 派发
向工作台 DM DVP 插件会话提交任务书（模板见 §4）。任务书只给**目标、口径、交付要求**，**不给具体规则内容**——规则必须由插件从文档自主产出。

### 第 2 步 · 执行（插件系统自主）
插件在工作台会话内：scanInputs → 读脱敏方案/ALS/CRF → 读真实 DVP 的**结构与表头**（列形、sheet 名单；只学结构不抄内容）→ 按公司模板规范生成 DVP → harness 自主沉淀经验（knowledge capture → validate）。

### 第 3 步 · 回收
收取：生成 DVP xlsx + 知识沉淀回执（`knowledge_events` / `knowledge.sqlite` 新增 revisions / receipts）。

### 第 4 步 · 验证（会话 AI 独立执行，四层）

1. **Sheet 层**：sheet 名单、顺序、可见性（含 Manual Review hidden）、每页列数、表头逐列原文与真实 DVP 完全一致。
2. **样式层**（模板保真）：生成 Excel 与模板**逐格一致**——字体/字号/加粗、填充色、边框、对齐、换行、数字格式、列宽、行高、合并区、冻结窗格、打印设置。正确实现 = 以模板为母本**克隆数据行骨架、逐格保留 s= 样式、只换值**；禁止重造 XML + 单一正文样式。
   工具：`node .runtime/shc/style-probe.mjs <生成.xlsx> <out.json>`，对比母本基线契约逐项核验。
3. **行级层**（行集口径，**禁止按位置对齐**）：
   - 行键：Edit Checks / Dynamic → A 列编号；Field Edit Checks → 表单OID+字段OID；Manual Review → 访视+表单+目标字段
   - 行差异率 =（人工独有 + 生成独有 + 同键不一致）÷ 行并集；单元格差异率 = 不一致单元格 ÷ 已比对单元格
   - 工具：`node .runtime/shc/diff-excel.mjs <人工.xlsx> <生成.xlsx> <输出.xlsx> <轮次> [台账.xlsx]`
4. **知识沉淀层**：本轮 diff 暴露的每类差异，核对知识库是否出现对应 CANDIDATE/ACTIVE 记录（查 `knowledge.sqlite` 的 revisions 增量）。**没有沉淀 = 本轮训练无效**，退回第 2 步。

### 第 5 步 · 收敛判定
- 未达标：把差异热点（哪页、哪列、差异模式）写成下一轮任务书的「上轮差距」节，派发第 N+1 轮。
- 达标（样式逐项通过 + 全部 sheet 行差异率 0% + 单元格差异率 0% + sheet/表头逐字一致）：宣布可交付，产出验收报告与收敛曲线（台账）。

---

## 4. 任务书模板

```
【训练轮次】R<n>（项目 <code>）
【上轮差距】<仅列差异模式与热点列，不贴规则全文>
【本轮目标】读脱敏文档生成 DVP，产出 4-DVP/SHC-2020_DVP_R<n>_TemplateMatched.xlsx
【硬性要求】
1. sheet 名单/顺序/列形/表头逐字对齐真实 DVP（结构可读真实 DVP 学习，规则内容不得照抄）
2. Excel 必须以项目模板为母本移植：列、逐格样式（字体/填充/边框/对齐/换行/数字格式）、列宽、行高、
   合并区、冻结、打印设置与模板完全一致——克隆模板数据行骨架逐格换值，禁止整页单一正文样式重写
3. 规则每条必须有方案/aCRF/ALS 可核对依据
4. 完成后必须触发经验沉淀（capture→validate），报告沉淀回执
【交付】生成物 + 知识沉淀回执 + 自述差异（哪些点没把握）
【禁止】读受试者级数据；改项目原始资料；把未验证结果说成完成
```

**派发方式（工作台实操）**：
- 方式 A：控制面 API `POST http://127.0.0.1:3098/api/works`（body：`appId: "ec.dvp"`、`appVersion`、`projectId`、`workspaceId`、`title`、`goal`=任务书全文）；
- 方式 B：工作台 UI 新建工作 → 进入对话 → composer 分段输入任务书（contenteditable，每段 ≤200 字，Enter 发送）。
- 执行中模型调工具会弹「允许一次」审批，需在对话页盯放行；审批内容只放行只读/必要操作。

---

## 5. 数据边界红线

1. 会话与报告只允许出现：结构元数据、规则语义、差异计数与百分比；**禁止**把受试者级数据、Cover/Approval 页内容、TEST CASE 受试者号读入会话；
2. 所有数据库查询结果先脱敏再进上下文（HMAC 占位符）；
3. 对比报告明细行只含规则文本，不含临床数据；
4. 上游输入必须是 desensitize-v3 产出的 `*-脱敏.*` 文件（见 `docs/DESENSITIZE-V3-GUIDE.md`）。

---

## 6. 交付条件（全部满足）

1. sheet 名单/顺序/可见性 100% 一致
2. 每页表头逐字 100% 一致
3. 样式 100% 一致（逐格样式、列宽、行高、合并区、冻结、打印设置逐项核验通过）
4. 每页行差异率 0%、单元格差异率 0%
5. 差异驱动的经验已全部沉淀进系统知识库（有回执）
6. 长期台账记录全部轮次收敛曲线
7. 验收报告注明口径与轮次

---

## 7. 已完成轮次参考（SHC-2020）

| 轮次 | 类型 | 结果 |
|---|---|---|
| R1 | 首轮（0.3.13） | 自造骨架：样式全丢、页序错、MR visible、知识失败 → 归档 `archive-preGP/` |
| R2 | 差异驱动（0.3.14 母本移植） | 样式 7/7、表头逐字、FEC 行键 100% 对齐、沉淀跑通 → 验收报告在 Comparison/ |
| GP1 | 盲测（无历史记忆，全新会话） | 泛化检验通过：样式 7/7 复现、FEC 人工行覆盖 83.5%；盲测报告在 Comparison/ |

台账：`4-DVP/Comparison/SHC-2020_DVP_Training_Tracker.xlsx`（每轮 diff-excel 自动追加行指标）。
