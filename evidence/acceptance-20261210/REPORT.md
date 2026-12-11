# 02 接口 API 验收执行报告

- 生成时间：2026-12-10T16:50:48.748Z
- 计划依据：docs/ACCEPTANCE-TEST-PLAN-20261210/02-接口API验收.md
- 用例总数：1
- 结论分布：PASS 0、FAIL 0、BLOCKED 1、NOT_RUN 0、N/A 0
- 未验证声明：未在真实环境跑完整 34 条（写脚本期间控制面全量测试在后台跑，重门禁同一时间只跑一份）

| 用例号 | 接口面 | 模板 | 结果 | 证据位置 | 判定依据 |
| --- | --- | --- | --- | --- | --- |
| TC-API-C-13 | C | T1 | BLOCKED | `evidence/acceptance-20261210/TC-API-C-13/` | issues（带 workId）与 coverage-matrix 均 200，响应已留存；与账本逐项比对缺账本导出路由（表三未取证），KNW-14 计数一致性未验证 |
