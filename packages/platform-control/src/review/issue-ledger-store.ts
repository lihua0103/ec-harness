/** 问题台账的持久化（issue-ledger-store）：issue_ledgers 一张表的读写。ledger 列存整份
 *  IssueLedger 的 JSON 字符串，模块不解释其内容；revision 列做乐观并发。全部函数收 db 参数，
 *  供后续一行委托；不自带事务。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { IssueLedger } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';

/** issue_ledgers 一行的内存形态；ledger 是解码后的台账，revision 是当前修订号。 */
export interface IssueLedgerRow {
  ledger: IssueLedger;
  revision: number;
  updatedAt: string;
}

/** 解析 ledger 列的整份台账 JSON：行内容损坏时转成 ISSUE_LEDGER_CORRUPT，
 *  不让 SyntaxError 冒到 HTTP 层变成无错误码的 500。 */
const decodeLedger = (appId: string, text: string): IssueLedger => {
  try {
    return JSON.parse(text) as IssueLedger;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PlatformError('ISSUE_LEDGER_CORRUPT', `${appId}: ${reason}`);
  }
};

/** 按 app_id 读取一份台账；没有行返回 undefined。只读。 */
export function issueLedgerGet(db: PgConnection, appId: string): IssueLedgerRow | undefined {
  const row = db.prepare('SELECT ledger, revision, updated_at FROM issue_ledgers WHERE app_id=?').get(appId);
  if (row === undefined) return undefined;
  return {
    ledger: decodeLedger(appId, String(row.ledger)),
    revision: Number(row.revision),
    updatedAt: String(row.updated_at),
  };
}

/** 按 app_id 保存整份台账并返回新修订号：expectedRevision 为 null 表示新建（已有行即冲突），
 *  否则要求当前修订号与之相等后加一。修订号不符抛 ISSUE_LEDGER_REVISION_STALE，零写入。
 *  不自带事务。副作用：插入或覆盖一行。 */
export function issueLedgerSave(
  db: PgConnection,
  appId: string,
  ledger: IssueLedger,
  expectedRevision: number | null,
  now: string,
): number {
  const current = db.prepare('SELECT revision FROM issue_ledgers WHERE app_id=?').get(appId);
  const currentRevision = current === undefined ? null : Number(current.revision);
  if (currentRevision !== expectedRevision) {
    throw new PlatformError(
      'ISSUE_LEDGER_REVISION_STALE',
      `台账 ${appId} 修订号不符：期望 ${String(expectedRevision)}，实际 ${String(currentRevision)}`,
    );
  }
  const nextRevision = currentRevision === null ? 1 : currentRevision + 1;
  const document = JSON.stringify(ledger);
  if (currentRevision === null) {
    db.prepare('INSERT INTO issue_ledgers(app_id,ledger,revision,updated_at) VALUES(?,?,?,?)')
      .run(appId, document, nextRevision, now);
  } else {
    // 条件更新带 revision 护栏：并发写已推进修订号时本写零命中、显式报 stale，不覆盖先提交者（C-45）。
    const result = db
      .prepare('UPDATE issue_ledgers SET ledger=?, revision=?, updated_at=? WHERE app_id=? AND revision=?')
      .run(document, nextRevision, now, appId, currentRevision);
    if (Number(result.changes) !== 1) {
      throw new PlatformError(
        'ISSUE_LEDGER_REVISION_STALE',
        `台账 ${appId} 修订号不符：期望 ${String(expectedRevision)}，实际已推进`,
      );
    }
  }
  return nextRevision;
}
