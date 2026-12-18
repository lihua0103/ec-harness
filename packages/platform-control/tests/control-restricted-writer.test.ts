import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import { appendControlAuditInTransaction } from '../src/pg/control-audit.js';
import type { PgStatement } from '../src/pg/pg-connection.js';

/** 合成连接仅允许同一事务内先咨询锁后追加，重现报 42501 的行锁路径。
 *  不代替 ec_control_writer 双租户/并发的实库验收。 */
function restrictedWriter(rejectLock = false) {
  const trace: string[] = [];
  const rows: unknown[][] = [];
  let locked = false;
  let inTransaction = false;
  const connection = {
    transaction<T>(action: () => T): T {
      assert.equal(inTransaction, false);
      inTransaction = true;
      trace.push('begin');
      try {
        const result = action();
        trace.push('commit');
        return result;
      } catch (error) {
        trace.push('rollback');
        throw error;
      } finally {
        locked = false;
        inTransaction = false;
      }
    },
    prepare(sql: string): PgStatement {
      assert.ok(inTransaction);
      if (/FOR UPDATE/i.test(sql)) throw Object.assign(new Error('update denied'), { code: '42501' });
      return {
        get() {
          assert.match(sql, /pg_advisory_xact_lock\(hashtextextended\(current_schema\(\) \|\| ':control-audit-chain'/);
          trace.push('lock');
          if (rejectLock) throw new Error('lock unavailable');
          locked = true;
          return {};
        },
        run(...params) {
          assert.ok(locked);
          assert.match(sql, /^INSERT INTO audit_events\(actor,action,target,details,created_at,correlation_id\)/);
          rows.push(params);
          trace.push('insert');
          return { changes: 1 };
        },
        all() { throw new Error('unexpected query'); },
      };
    },
  };
  const store = Object.assign(Object.create(PgPlatformStore.prototype), { transactionDepth: 0, connection }) as PgPlatformStore;
  return { store, trace, rows, connection };
}

test('control audit takes only transaction advisory lock for outer and nested writes', () => {
  const { store, trace, rows } = restrictedWriter();
  store.audit('actor', 'first', 'target', { z: 1, a: 2 });
  store.transaction(() => store.audit('actor', 'second', 'target', {}));
  assert.deepEqual(trace, ['begin', 'lock', 'insert', 'commit', 'begin', 'lock', 'insert', 'commit']);
  assert.deepEqual(rows[0].slice(0, 4), ['actor', 'first', 'target', '{"a":2,"z":1}']);
  assert.equal(rows[0].length, 6);
  assert.equal(rows[0][5], null);
});

test('shared append waits for lock before materializing timestamp and preserves supplied identifiers', () => {
  const { connection, trace, rows } = restrictedWriter();
  connection.transaction(() => appendControlAuditInTransaction(connection, () => {
    trace.push('timestamp');
    return { actor: 'qa', action: 'spot', target: 'run', details: '{}', createdAt: 'T', correlationId: 'ref' };
  }));
  assert.deepEqual(trace, ['begin', 'lock', 'timestamp', 'insert', 'commit']);
  assert.deepEqual(rows, [['qa', 'spot', 'run', '{}', 'T', 'ref']]);
});

test('failed transaction lock prevents an unguarded audit write', () => {
  const { store, trace, rows } = restrictedWriter(true);
  assert.throws(() => store.audit('actor', 'action', 'target', {}), /lock unavailable/);
  assert.deepEqual(trace, ['begin', 'lock', 'rollback']);
  assert.deepEqual(rows, []);
});

test('RLS migration defaults new writes only, without overriding existing defaults or explicit tenant checks', () => {
  const sql = readFileSync(new URL('../pg/rls-policies.sql', import.meta.url), 'utf8');
  const tenantLoop = sql.split('foreach t in array tenant_tables loop')[1].split('end loop;')[0];
  assert.match(tenantLoop, /not atthasdef[^;]*alter column org_id set default app.current_tenant\(\)/i);
  assert.match(tenantLoop, /with check \(org_id = app.current_tenant\(\)\)/i);
  assert.doesNotMatch(tenantLoop, /add column if not exists org_id text default|set org_id\s*=/i);
});
