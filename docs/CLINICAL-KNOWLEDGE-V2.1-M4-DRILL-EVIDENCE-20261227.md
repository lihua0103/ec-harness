# 临床 AI 知识库 V2.1 · M4 切换/回退合成演练证据（2026-12-27）

> **状态说明**：本文件只记录**在隔离 PostgreSQL 上实际执行的合成演练命令与输出**。演练全部使用合成数据，不读真实临床正文或 `.runtime` 真实项目库。
> **本文件不是独立签收**：独立配对盲测、QA 与临床/业务负责人的技术/业务结论均未完成；本文件不构成正式切换授权。

## 1. 演练脚本

- 路径：`packages/platform-knowledge/scripts/unified-switch-drill.mjs`
- 覆盖步骤：
  1. 暂停接单（`pause-intake`；在途 Run 0、outbox 待投递 0）
  2. 冻结来源（旧库来源行摘要）
  3. 迁移核对与重跑幂等（`migrateLegacyKnowledge` 分类闭合、`switchReady`、来源未改写）
  4. 发布清单并绑定在途任务（旧任务快照不漂移、新任务看到新发布）
  5. 禁用旧入口（旧 `searchPinnedForRun`/`readOnlySnapshot` 抛错后统一适配仍工作）
  6. 合成冒烟：DVP 与 Listing 同一发布/同一授权得到同一快照引用；交付规格关键要求缺失只出 `DRAFT_ONLY`
  7. 故障注入：检索增强故障显式降级（不伪装零命中）；撤回事件；回退到旧发布版本不复活撤回条目；无合格统一快照时停止正式交付转人工
  8. 恢复接单

## 2. 执行命令与实际输出

命令（仓库根目录）：

```bash
node scripts/lib/isolated-pg.cjs node packages/platform-knowledge/scripts/unified-switch-drill.mjs
```

实际输出（2026-12-27，退出码 0；隔离 PG run=5057cf4d087a 等轮次标记由包装器生成，数据库清理后自动回收）：

```json
{
  "drill": "unified-switch-rollback-20261227",
  "syntheticOnly": true,
  "independentSignoff": false,
  "note": "合成演练证据：仅证明隔离环境下的步骤可执行与断言结果；独立配对盲测与 QA/临床负责人签署未包含。",
  "steps": [
    { "step": "pause-intake", "paused": true, "inFlightRuns": 0, "outboxPending": 0, "drained": true },
    { "step": "freeze-source", "frozenSourceDigest": "ed9840209ab1d91f7ea0ec411ef580ac1ddc9775e601168134ae8bc4deffcc5a" },
    {
      "step": "verify-migration",
      "sourceCount": 2, "mapped": 2, "mergedCount": 0, "quarantined": 0, "unexplained": 0,
      "reconciled": true, "classificationComplete": true, "switchReady": true,
      "rerunNewMappings": 0, "rerunAlreadyPresent": 2, "rerunSwitchReady": true, "sourceUnchanged": true
    },
    { "step": "publish-and-bind", "baselineRelease": 2, "switchedRelease": 3, "inflightStable": true, "newRunSeesNewRelease": true },
    { "step": "disable-legacy-entry", "oldPathDisabled": true, "unifiedItems": 1 },
    { "step": "synthetic-smoke", "dvpItems": 2, "listingItems": 1, "sameSnapshot": true, "missingKeyRequirementStatus": "DRAFT_ONLY" },
    {
      "step": "fault-injection-and-rollback",
      "injectedFaults": ["retrieval-enhancement-failure", "revocation-event"],
      "activeRemaining": 0,
      "rollbackDecision": "STOP_FORMAL_DELIVERY_AND_HAND_TO_HUMAN",
      "rollbackDoesNotResurrectRevoked": true
    },
    { "step": "resume-intake", "paused": false }
  ],
  "checks": {
    "frozenSourceUnchangedBeforeMigration": true,
    "migrationSwitchReady": true,
    "migrationRerunIdempotent": true,
    "legacySourceUntouchedByMigration": true,
    "inflightSnapshotStable": true,
    "newRunSeesNewRelease": true,
    "oldEntryUnreachableAndUnifiedWorks": true,
    "dvpListingSameReleaseAndSnapshot": true,
    "dvpSmokeHasActiveEntry": true,
    "listingSmokeHasActiveEntry": true,
    "missingKeyRequirementDraftOnly": true,
    "completeEvidenceQualified": true,
    "faultDegradedExplicitly": true,
    "rollbackDoesNotResurrectRevoked": true,
    "rollbackUsesQualifiedUnifiedSnapshot": true,
    "noQualifiedSnapshotStopsFormalDelivery": true
  },
  "allChecksPassed": true
}
```

## 3. 未完成 / 不在本次证据范围

- **独立配对盲测**（经验关闭 vs 统一词法 vs 混合组，固定模型/工具/预算/任务集）：未执行；未生成 M4 计分报告。
- **独立签收**：QA 与临床负责人未签署技术/业务结论；不得将本演练记为 M4 关闭。
- **正式变更授权**：未授权正式切换，也未改动生产 profile 或停止真实接单。
- **容量与恢复目标**：未按 M0 核准容量目标测量；无容量承诺。
- **向量/重排**：未引入；仅在独立配对评估证明有收益且无关键退化时才评估引入。
