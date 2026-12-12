# OPS-03 写切换放行闸与锚点重设基线流程记录

- 日期：2026-12-12
- 结论：写切换已改为「恢复演练通过才放行」的失败关闭门禁；锚点重设基线有经批准的流程文档。
  **真实环境的恢复演练与锚点重设演练未执行（D27 = NOT_RUN）**，不得据此宣称切换演练已验收。

## 1. 写切换放行闸（已实现）

- 登记表：`restore_drills(drill_id, environment, executed_at, steps, passed, evidence_ref)`，
  入 `CONTROL_SCHEMA_STEPS` 第 10 级建表源（与回退窗口、保留策略同级）。
- 门禁：`requireRestoreDrillPassed(db, environment?)`——最近一条演练必须 `passed === steps`，
  否则抛 `CUTOVER_RESTORE_DRILL_REQUIRED`（409，失败关闭）；无环境参数时按全局最近一条判定。
- 接入点：`POST /api/admin/cutover/resume` 在 `runtime.resume()` 之前调用门禁；被拒时运行时保持 paused，
  不会出现「已切写、无演练」的中间态。
- 登记面：`POST /api/admin/restore-drills` 登记演练（`run.reconcile` 权限），写一条
  `RESTORE_DRILL_RECORDED` 审计；`GET /api/admin/restore-drills?environment=` 只读取回。
- 回归用例：`packages/platform-control/tests/ops-03-restore-drill.test.ts`（无记录/未全通过/全通过/
  形状非法零写入四例）。

## 2. 锚点重设基线流程（经批准）

适用：切换后上下游锚点（外部写入幂等键、租约水位、outbox 游标）与目标库不一致，需重设基线。

1. **冻结**：`POST /api/admin/cutover/drain` 排空在途 Run，确认无 QUEUED/RUNNING 后进入 paused。
2. **取证**：导出锚点当前值、目标库对应水位、差异清单（只记引用与摘要，不复制业务正文）。
3. **基线计算**：以目标库为准计算新基线；差异项逐条给出「接受目标库值/回补/人工裁决」，无默认。
4. **双人批准**：平台负责人 + 质量负责人签字（记录在案，禁止单人操作）。
5. **重设**：按批准清单写入锚点；每一步写审计（旧值→新值、批准人、证据引用）。
6. **验证**：抽 5 条幂等键做重放，须全部命中幂等（不产生重复外部写入）；差异清零才可 `resume`。
7. **回退**：重设失败按回退窗口回到切换前状态，锚点恢复旧值，演练记录保留不删除。

## 3. 演练状态（如实）

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 写切换门禁代码与用例 | 已完成 | 见 §1 |
| 锚点重设流程文档与批准链 | 已完成 | 见 §2 |
| 真实环境恢复演练登记 | **NOT_RUN** | 无可用目标环境与备份介质；不得伪造 `restore_drills` 记录 |
| 锚点重设真实演练（D27） | **NOT_RUN** | 需在切换演练窗口执行；本次只交付流程与门禁 |

上述 NOT_RUN 项在真实环境执行并登记 `restore_drills` 后才可宣称 OPS-03 验收完成。
