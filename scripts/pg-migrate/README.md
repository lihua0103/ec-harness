# SQLite → PostgreSQL 一次性迁移（M5 直接退役）

本目录实现 **M5 直接退役** 的一次性迁移，不是 ADR-0007 的 M2 影子写。

## 路线定位

- 用户裁定：**SQLite 直接退役**。不走 M2 影子双写、M3 切换、M4 观察，也没有 14 天连续零差异观察窗。
- 流程只有一次：SQLite 冻结（只读）→ 全量导入 PG → 立即逐行对账 → 零差异即完成。
- 因此不存在「双写漂移」，也不再排除任何可变表；对账覆盖 SQLite 主库里的全部实体表。

## 文件

| 文件 | 作用 |
| --- | --- |
| `migrate-sqlite-to-pg.mjs` | 全量导入：逐表按主键升序搬运；审计链表（含 `prev_hash`）按 `sequence` 严格升序，逐条校验 `prev_hash` 承接上一行 hash，断链即停该表并记入 `orderViolations`；单表 `INSERT … ON CONFLICT DO NOTHING` 保证幂等；导入后立即调用对账。 |
| `reconcile.mjs` | 逐行按主键比对全列，输出 `{table, sqliteRows, pgRows, missingInPg, extraInPg, valueDiffs, zeroDiff}`，汇总全表 `zeroDiff`。**不再有 `--window-days`**。 |
| `exclusions.json` | 迁移顺序依赖：父表先导、外键/逻辑依赖顺序（`parentOrder` / `logicalDependencies`），并登记不随迁移导入的 FTS 虚拟表（`nonPortableTables`）。不再是「可变表排除对账」。 |
| `reconcile.test.mjs` | 合成数据自测：全一致 / PG 缺行 / 值不同 / 审计链顺序 / 端到端导入。 |

## 审计链顺序

`knowledge_events` 等带 `prev_hash` 的表按 `sequence` 严格升序回放，链 hash 口径与
`packages/platform-knowledge/src/store.ts:24–27` 逐字一致：

```
AUDIT_GENESIS = sha256('knowledge-audit-genesis-v12')
auditEventHash(prev, id, revision, operation, details, created_at)
  = sha256(`${prev}|${id}|${revision}|${operation}|${details}|${created_at}`)
```

导入后还会在 PG 侧再按 `sequence` 校验一次链（防止 `ON CONFLICT` 吞掉乱序）。

## 用法

```bash
# 导入并立即对账（psql 来自 PostgreSQL 18）
node scripts/pg-migrate/migrate-sqlite-to-pg.mjs --sqlite <sqlite路径> --pg-db <库名>

# 只对账
node scripts/pg-migrate/reconcile.mjs --sqlite <sqlite路径> --pg-db <库名>

# 自测（需要本机 PostgreSQL；PSQL_BIN / PGPASSWORD 可覆盖）
node --test scripts/pg-migrate/reconcile.test.mjs
```

退出码：`0` = 导入且对账零差异；`1` = 有失败/乱序/差异；`2` = 用法错误。
