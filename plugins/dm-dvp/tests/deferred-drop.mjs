/** REG-风暴根治（2026-12-13 用户裁定）：测试运行期间零 DROP——「用完即 DROP」改为「记录库名清单，
 *  套件结束由跑批方按清单批量 DROP」。清单落在系统临时目录 knowledge-deferred-drops.txt（追加写）。 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const DEFERRED_DROP_LIST = join(tmpdir(), 'knowledge-deferred-drops.txt');

/** 登记一个待 DROP 的库名（套件结束后批量执行；运行期间绝不执行 DROP）。 */
export function deferDrop(database) {
  appendFileSync(DEFERRED_DROP_LIST, `${database}\n`);
}

/** 测试 PG 目标解析：psql 与 PgKnowledgeStore 的连接串必须同源同端口。此前 psql 走 libpq 缺省
 *  （PGPORT，双实例机上为 5434）而测试连接串硬编码 5432，建库与连接落到不同实例——即
 *  「测试库运行期不存在」三类失败的根因。这里与 src/authority-store.ts 同序取运行配方
 *  （KNOWLEDGE_PG_URL ?? EC_CLINICAL_PG_URL），只借用其 host/port/凭据，库名换成目标库；
 *  无配方时回落本机 PGPORT ?? 5432 缺省（postgres/123456，与原硬编码一致）。 */
export function testPgUrl(database) {
  const recipe = process.env.KNOWLEDGE_PG_URL ?? process.env.EC_CLINICAL_PG_URL;
  if (recipe) {
    const url = new URL(recipe);
    url.pathname = `/${database}`;
    return url.toString();
  }
  return `postgresql://postgres:123456@127.0.0.1:${process.env.PGPORT ?? '5432'}/${database}`;
}
