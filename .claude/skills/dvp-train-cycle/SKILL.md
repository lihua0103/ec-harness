---
name: dvp-train-cycle
description: DVP 训练循环一键执行：环境预检与基准保全 → 供给 PENDING 学习个案 → 工作对话派发生成任务书 → 监控到终态 → 沉淀闭环验收（个案 PROPOSED + CANDIDATE 落库）→ H-05 过程审计 → 三口径对比分析（R2/R1/已交付）→ 台账与交付报告更新。参数：轮次名（如 R2，缺省自动递增）与产物文件名（缺省自动生成）。
---

# DVP 训练循环执行手册（SKILL 正文 = 可执行步骤，全部事实经过 2026-12-03 实战验证）

按顺序执行以下步骤。**纪律**：终态/回执/百分比只认落盘文件与库记录，模型自报不作数；
未验证项如实标注"未验证"，不写达标宣称；每步失败先诊断根因，不得静默绕过合同。

## 参数

- `轮次名`（如 R2/R3…）：缺省读 `.runtime/shc-ledger/Comparison/` 下已存在轮次自动递增。
- `产物名`：缺省 `4-DVP/SHC-2020_DVP_<轮次名>_TemplateMatched.xlsx`（必须与历史产物不同名，禁止覆盖）。
- `sourceCaseId`：每轮**新开**一个 PENDING 个案（见步骤 3），禁止复用已 PROPOSED 的个案。

## 0. 环境预检

1. `cd D:\project\company\ec-clinical-dsh`；宿主三口检查（PowerShell）：
   `Get-NetTCPConnection -State Listen | Where-Object {$_.LocalPort -in 3095,3096,3098}`。
   未起齐则执行 `powershell -File .runtime\restart-workbench-current.ps1`（3098 晚于 3095 出现属正常，tsx 编译慢）。
2. 入口 token：读 `.runtime/web-3095-current.log` 末行 `token=...`（重启会变，不要用旧值）。
3. 知识面凭据：channel token `ee5c4a3093e1f01df726b5f9a9b762d8108dce8081e28d8b`、
   服务凭据 `ab5f0224aefb9be85a74ccb20e4d26b1d2024565f79d7218`（源 .runtime/model-routes.json knowledge 节）。
4. SHC 平台项目 UUID：`a5d2c33e-f7b8-4323-a7d9-a2a578f16113`。
5. 工作空间（执行主机真实路径）：`D:\project\company\epro\Project\EC-DVP-DSH\SHC-DVP-DSH`。

## 1. 基准保全（缺陷 a 修复行为——必须先做）

对比基准件（已交付 DVP）**禁止留在工作区等清理**：先复制进台账目录
`D:\project\company\ec-clinical-dsh\.runtime\shc-ledger\Comparison\`（H-03：台账在工作区外）。
若基准件已被清理：从 `.runtime/shc-ledger/Comparison/SHC-2020_DVP_R5_diff.xlsx` 的
「人工 DVP」列提取半基准（该列内嵌已交付规则语义；注意行键部分为掩蔽 NA），
或向用户索取副本。没有基准不得宣布"对比分析完成"。

## 2. 供 PENDING 学习个案（每轮新开，禁止复用 PROPOSED）

```bash
curl -s -m 15 -X POST http://127.0.0.1:3098/learning/cases/open \
  -H "authorization: Bearer ee5c4a3093e1f01df726b5f9a9b762d8108dce8081e28d8b" \
  -H 'content-type: application/json' -H 'x-dsh-subject: operator:local-workbench' \
  -d '{"context":{"pluginId":"dm-dvp","projectId":"a5d2c33e-f7b8-4323-a7d9-a2a578f16113"},"sourceEvent":{"eventId":"<轮次名>-provision","contributor":"operator-local","projectionVersion":"1","kind":"run.failed","runId":"<工作id>"},"hypothesisKey":"PENDING_ANALYSIS"}'
```
**坑**：context 必须包在 `body.context{}` 里——pluginId/projectId 放顶层会报 KNOWLEDGE_ID_INVALID。
成功的判据：`{"ok":true,"result":{"case":{...,"status":"PENDING"},"duplicate":false}}`，记下 caseId。

## 3. 工作与对话派发（训练轮唯一正确路径）

1. 工作详情页有两个「进入对话」同名按钮时，按区域收窄：
   `getByRole("region", { name: "对话工作区" }).getByRole("button", { name: "进入对话" })`。
2. 对话文本框 name 匹配 `/描述你想要构建的内容/`；发送按钮「发送消息」填完文本才启用；
   fill 后等 1 秒再点（React 受控组件）；点击超时先重读 domSnapshot 判断页面是否切视图。
3. 任务书模板（`<...>` 按轮次替换，其余照录——原文含全部硬性要求与禁止项）：
   【训练轮次】<轮次名>（项目 SHC-2020 · 知识库状态如实声明） 【本轮目标】<产物名>：仅用正式注册模板生成 DVP 【输入】脱敏方案 1-Protocal/…docx；ALS 2-ALS/…xlsx；脱敏 CRF/aCRF 3-CRF/ 下 pdf；正式模板由平台模板注册表提供（templatePath 缺省时自动跟随最新版） 【输入策略】ALS 为主依据；方案为语义主依据；CRF on-demand 【硬性要求】1. 规则行内容不得读取或模仿已交付 DVP；已交付 DVP 仅用于生成后的独立评分对比，不作为生成输入。2. Excel 母本移植：治理页（Cover/Approval Form）逐字节保留；Version History 不继承母本历史，只写本次运行记录。3. 规则每条必须有方案/ALS 可核对依据。4. 知识库检索结果如实报告（预期数量如实声明，不得编造知识应用）；对话路径没有平台 Run，`dm_dvp_methods` 会返回 `KNOWLEDGE_RUN_BINDING_UNAVAILABLE`，此时只允许用平台活库检索 `platform_knowledge_search` 并在报告里标注“非 Run 固定快照、降级检索”，不得宣称固定快照复用。5. 完成后执行 dm_dvp_knowledge_capture 沉淀本轮可迁移方法——sourceCaseId=<步骤2 的 caseId>（必带）、topics 按实际方法填写（便于审核面区分；不填则标题不可区分），随后 dm_dvp_knowledge_validate 技术自检报告回执。 【交付】生成物 + 沉淀回执 + 自述差异 【禁止】读受试者级数据；改项目原始资料；读已交付 DVP 规则行；把未验证结果说成完成。
4. **工具名以插件实际清单为准**：模板走 `dm_dvp_write_workbook`（缺省由注册表解析最新母本，不要传 `dm_dvp_get_template`——该工具不存在）；方法知识走 `dm_dvp_methods`（需 runId）；不得在任务书里写 `dm_dvp_knowledge_get` 之类不存在的工具（R3 教训：模型先收未知工具错误再自行回退，检索路径不可控）。

## 4. 监控到终态

1. 后台轮询（20s 间隔）两信号：产物 xlsx 落盘（`4-DVP/<产物名>` mtime 新鲜 <600s）+
   会话日志 `turn/end`（解码法：python zstandard stream_reader 单帧，
   日志在 `.runtime/nw-platform-web/sessions/--D-…SHC-DVP-DSH--/session-*/session.v4.jsonl.zstd`，取 mtime 最新）。
2. 执行时长参考：零知识轮 ~25 分钟/37 步；知识应用轮类似量级。会话完成后**读最终 assistant 报告**
   （sha256、逐页行数、回执、自述差异、披露项）——模型会主动披露读取窗口越界等事项，逐条核对。

## 5. 沉淀闭环验收

```python
# sqlite 只读 .runtime/nw-platform-web/platform/knowledge.sqlite
# learning_cases: case_id=<caseId> → status 应为 PROPOSED（capture 成功即推进）
# knowledge_revisions: plugin_id='dm-dvp' → 应出现新 CANDIDATE 修订
```
- capture 若报 `LEARNING_CASE_NOT_FOUND`：根因=模型把 projectId 传成项目名——
  对话补发精确上下文（projectId=平台 UUID）要求同幂等键重放；**这是已实证的插件改进项 b**。
- 技术自检 validate 的回执必须在最终报告里；激活走操作者通道 scripts/knowledge-accept.mjs（模型面恒拒绝）。

## 6. H-05 过程审计（先审计后 diff，顺序强制）

解码会话日志全文，枚举所有工具调用的目标文件：
- 已交付 DVP 读取足迹 = overview/read_workbook 次数与行窗（任务书禁止读取交付件；交付件仅供生成后独立评分对比；任何规则行内容暴露必须逐条披露核对）；
- 受试者级数据读取 = 0；
- 其余规则行零读取。审计结论写入台账后才允许做 diff。

## 7. 对比分析（三口径）

**统一入口**（不再临时写脚本）：同一台账文件跨轮追加，产生差异百分比 Excel + 训练记录日志。

```powershell
node scripts/dvp-round-comparison.mjs --baseline <已交付.xlsx> --generated <本轮产物.xlsx> `
  --round-id <R2> --run-id <runId> --out .runtime/shc-ledger/Comparison `
  --ledger .runtime/shc-ledger/Comparison/DVP-训练比对台账.xlsx `
  --log .runtime/shc-ledger/Comparison/training-record.log --target 0.9
```

- `轮次记录` 每轮追加一行（匹配率/差异率/总判定），`分页明细` 记录每页百分比；训练记录日志逐行追加 JSON。
- 退出码 1 = 匹配率低于 90% 或量级护栏失败；此时不得宣称达标，按差异清单继续下一轮。
- 已交付件中文存 `&#NNNN;` 数字实体必须解码（脚本已处理）；行集按三元组对齐，禁按位置；页名 `Field Edit Checks`（field 在前）必须识别为字段级页；交付侧中文标签与生成侧 OID 经字段级页字典归一后再比对。
- 输出三口径：R2 vs R1（本轮知识增益）、R2 vs 已交付（语义距离）、各页明细
  （仅生成/仅交付/差异列+值摘要）落 `.runtime/shc-ledger/Comparison/<轮次名>-vs-*.json`。
- 已知锚点：FEC 同源 ALS 应 100% 逐字；EC visits 列因知识填法不同会差异；MR 已交付为人工扩充集口径不可直接比。

## 8. 收尾

1. 交付报告追加轮次节（产物/sha256/审计/对比表/未验证清单）到
   `.runtime/shc-ledger/Comparison/P0-DELIVERY-REPORT-2026-12-03.md`（或当期报告）。
2. 沉淀的 CANDIDATE 报告给用户：激活走 scripts/knowledge-accept.mjs（操作者决定，不自动）。
3. git 提交：仅在有代码/文档变更时；提交信息含轮次号与实测数字。

## 已知坑（全部实战踩过，勿再踩）

- 门禁期间（npm test/verify-all）**必须停宿主 3095/3096**（与 platform-control 测试撞车会假失败/卡死）。
- 本机 node/curl **子进程环路网络被环境拦截**（0 字节超时，同进程网络正常）——部署级 HTTP 同步通道不可用。
- 管道 `| tail` 会吃掉真实退出码——门禁必须 `> log 2>&1; echo EXIT=$?` 落盘。
- git bash 跑 npm 需 `PATH="/d/package/Nvm/nodejs:$PATH"` 前置。
- work 创建时钉 appVersion（插件升版后旧工作派发会 MISMATCH——须新建工作+默认指针 CAS）。
- 插件重建后必须升版本重登记（WORKER_ARTIFACT_MISMATCH 栅栏会拒启动）。
- 清 knowledge_seed_states 会触发种子重导入；只删行保留 states 则维持空库。
- worker shutdownTimeoutMs 已调 60000（默认 15s 会把已完成执行误杀成 UNKNOWN）。
- 训练轮=对话发任务书；「发起运行」是控制面 worker 路径（对话不可见，产物封存）——训练轮勿用。
- upstream DeepSeek Harness 只读；知识服务单写者纪律：控制面永不直写知识库。
