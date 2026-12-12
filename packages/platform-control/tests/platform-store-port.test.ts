/** BASE-02：控制面存储端口（PlatformStorePort）的结构断言。
 *
 *  类型级：PgPlatformStore / PlatformStore 都必须满足 PlatformStorePort；PG 缺成员时 tsc 在这里
 *  直接报错，这是「PG store 能类型安全注入」的门禁。
 *  运行时：抽样核对端口成员在 PG store 原型上确实存在（类方法非枚举，故取自有属性名）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformStore } from '../src/store.js';
import type { PlatformStorePort } from '../src/store.js';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';

// PgPlatformStore → PlatformStorePort：缺任何一个被服务用到的成员，赋值即编译失败。
const pgStorePort: PlatformStorePort = null as unknown as PgPlatformStore;
void pgStorePort;
// SQLite PlatformStore → PlatformStorePort：端口成员均取自该类，必须完整满足。
const sqliteStorePort: PlatformStorePort = null as unknown as PlatformStore;
void sqliteStorePort;

test('PlatformStorePort 抽样成员在 PG store 原型上存在', () => {
  const sample = [
    'workGet',
    'workInsert',
    'runInsert',
    'runGet',
    'transaction',
    'audit',
    'knowledgeOutboxEnqueue',
    'globalStopSet',
    'decisionPackageCompareAndSave',
    'recoveryFenceRead',
    'close',
    'db',
  ] as const;
  for (const name of sample) {
    const descriptor = Object.getOwnPropertyDescriptor(PgPlatformStore.prototype, name);
    assert.ok(descriptor, `PgPlatformStore 缺成员 ${name}`);
  }
});
