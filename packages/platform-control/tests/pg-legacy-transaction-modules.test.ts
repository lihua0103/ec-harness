/** 旧 SQLite 风格事务模块在 PgConnection 上的合同测试：连真实 PostgreSQL（测试库 ecpglegacytxn_test_<pid>_<随机>），
 *  每个用例前重建库并应用 pg/control-schema.sql。覆盖 issue-answer-store 的 inTransaction、
 *  spot-check-store 的 withTransaction（含嵌套保存点）、candidate-provenance-store 的 open/own 判定。
 *  这三个模块一行未改，靠 PgConnection 的 isTransaction 与 exec 事务语句识别在 PG 上工作。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PgConnection } from '../src/pg/pg-connection.js';
import { answersForRun, appendAnswer } from '../src/api-data/issue-answer-store.js';
import {
  spotCheckGet, spotCheckInsert, withTransaction, type SpotCheckRecord,
} from '../src/autonomy/spot-check-store.js';
import { openCandidateProvenanceStore } from '../src/delivery/candidate-provenance-store.js';
import type {
  ProvenanceRecord, ProvenanceSegment, ProvenanceSegmentName,
} from '../src/delivery/candidate-provenance-model.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
/** 库名每次运行唯一：固定库名在并发跑文件或上一次残留时会撞 pg_database_datname_index，
 *  或建库后被别的进程删掉。后缀带 pid 便于清理核对。 */
const randomSuffix = (): string => Math.random().toString(36).slice(2, 8);
const TEST_DB = `ecpglegacytxn_test_${process.pid}_${randomSuffix()}`;
const NOW = '2026-01-01T00:00:00.000Z';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

/** 三个旧模块的参数类型是 DatabaseSync；运行时传 PgConnection（与 PgPlatformStore.db 同一断言方式）。 */
const legacyDb = (conn: PgConnection): DatabaseSync => conn as unknown as DatabaseSync;

let conn: PgConnection;

/** DROP/CREATE DATABASE 的残留容错：目标库仍有会话（55006）、同名库已存在（42P04）、
 *  并发建同名库（23505）各重试一次；其余错误原样抛出。 */
const TRANSIENT_DDL_CODES = new Set(['55006', '42P04', '23505']);

const recreateDatabase = (): void => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
        admin.exec(`CREATE DATABASE ${TEST_DB}`);
        return;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (attempt > 0 || code === undefined || !TRANSIENT_DDL_CODES.has(code)) throw error;
      }
    }
  } finally {
    admin.close();
  }
};

const dropDatabase = (): void => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } catch {
    // 清理容错：残留会话让 DROP 失败时留库不影响下次运行（库名每次唯一）。
  } finally {
    admin.close();
  }
};

const resetDatabase = (): void => {
  recreateDatabase();
  const fresh = new PgConnection(DB_URL);
  try {
    fresh.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    fresh.close();
  }
  conn = new PgConnection(DB_URL);
};

before(() => {
  resetDatabase();
});

after(() => {
  conn?.close();
  dropDatabase();
});

/** 新连接确认已提交落盘（与当前连接的事务状态无关）。 */
const fromFreshConnection = <T>(probe: (fresh: PgConnection) => T): T => {
  const fresh = new PgConnection(DB_URL);
  try {
    return probe(fresh);
  } finally {
    fresh.close();
  }
};

const sample = (sampleId: string, sourceRef: string, overrides: Partial<SpotCheckRecord> = {}): SpotCheckRecord => ({
  sampleId,
  sourceKind: 'DECISION_AUDIT',
  sourceRef,
  runId: null,
  workId: null,
  action: null,
  level: 'A2',
  roleId: null,
  scenarioId: null,
  subject: `subject-${sampleId}`,
  reason: 'RANDOM',
  sampledAt: NOW,
  status: 'PENDING',
  verdictBy: null,
  verdictAt: null,
  verdictNote: null,
  planJson: null,
  appliedAt: null,
  ...overrides,
});

const provenanceRecord = (runId: string, artifactName: string): ProvenanceRecord => ({
  runId,
  artifactName,
  segments: {} as Record<ProvenanceSegmentName, ProvenanceSegment>,
  completeness: { present: 0, total: 8, missing: [] },
});

/** candidate-provenance 的构造期 DDL 是 SQLite 专有的 `) STRICT`；PG 无此语法（解析期报错）。
 *  表本身已由 pg/control-schema.sql 建好，这里只在本模块的建表语句上去掉 STRICT 后缀，
 *  让「事务行为」可以被验证；该 DDL 缺口在回报中单列，不属于本次可改范围。 */
const provenanceDb = (conn: PgConnection): DatabaseSync => ({
  exec: (sql: string): void => {
    conn.exec(sql.replace(/\)\s*STRICT\s*;?\s*$/i, ')'));
  },
  prepare: (sql: string) => conn.prepare(sql),
  get isTransaction(): boolean {
    return conn.isTransaction;
  },
} as unknown as DatabaseSync);

/** 写一行 run_findings，供 appendAnswer 的存在性检查使用。 */
const seedFinding = (runId: string, findingKey: string): void => {
  conn.prepare('INSERT INTO run_findings(run_id,finding_key,kind,created_at) VALUES(?,?,?,?)')
    .run(runId, findingKey, 'issue', NOW);
};

// ---------------------------------------------------------------- issue-answer-store

test('issue-answer-store：inTransaction 正常提交，数据持久且 isTransaction 回 false', () => {
  resetDatabase();
  try {
    seedFinding('run-a', 'F-1');
    const db = legacyDb(conn);
    const sequence = appendAnswer(db, {
      runId: 'run-a', findingKey: 'F-1', expectedRevision: 0,
      answer: '  已修复  ', answeredBy: 'alice', answeredAt: NOW,
    });
    assert.equal(sequence, 1);
    assert.equal(conn.isTransaction, false, 'COMMIT 后事务已关闭');
    assert.deepEqual(answersForRun(db, 'run-a'), {
      'F-1': [{ sequence: 1, answer: '已修复', answeredBy: 'alice', answeredAt: NOW }],
    });
    // 新连接确认已提交（BEGIN IMMEDIATE / COMMIT 真的走了 PG 事务）。
    fromFreshConnection((fresh) => {
      assert.deepEqual(answersForRun(legacyDb(fresh), 'run-a'), {
        'F-1': [{ sequence: 1, answer: '已修复', answeredBy: 'alice', answeredAt: NOW }],
      });
    });
  } finally {
    conn.close();
  }
});

test('issue-answer-store：inTransaction 回调内抛错，ROLLBACK 后数据不落库且连接可继续用', () => {
  resetDatabase();
  try {
    seedFinding('run-b', 'F-1');
    const db = legacyDb(conn);
    assert.throws(
      () => appendAnswer(db, {
        runId: 'run-b', findingKey: 'F-1', expectedRevision: 7,
        answer: '不该落库', answeredBy: 'alice', answeredAt: NOW,
      }),
      (error: unknown) => (error as { code?: string }).code === 'ISSUE_REVISION_STALE',
    );
    assert.equal(conn.isTransaction, false, 'ROLLBACK 后事务已关闭');
    assert.deepEqual(answersForRun(db, 'run-b'), {});
    // 回滚后同一连接还能正常开新事务。
    assert.equal(
      appendAnswer(db, {
        runId: 'run-b', findingKey: 'F-1', expectedRevision: 0,
        answer: 'ok', answeredBy: 'alice', answeredAt: NOW,
      }),
      1,
    );
    assert.equal(answersForRun(db, 'run-b')['F-1']?.length, 1);
  } finally {
    conn.close();
  }
});

// ---------------------------------------------------------------- spot-check-store

test('spot-check-store：withTransaction 正常提交，数据持久且 isTransaction 回 false', () => {
  resetDatabase();
  try {
    const db = legacyDb(conn);
    const result = withTransaction(db, () => {
      spotCheckInsert(db, sample('s-commit', 'ref-commit'));
      assert.equal(conn.isTransaction, true, '事务内 isTransaction 为 true');
      return 'done';
    });
    assert.equal(result, 'done');
    assert.equal(conn.isTransaction, false);
    assert.equal(spotCheckGet(db, 's-commit')?.sampleId, 's-commit');
    fromFreshConnection((fresh) => {
      assert.equal(spotCheckGet(legacyDb(fresh), 's-commit')?.status, 'PENDING');
    });
  } finally {
    conn.close();
  }
});

test('spot-check-store：withTransaction 回调抛错，ROLLBACK 后不落库', () => {
  resetDatabase();
  try {
    const db = legacyDb(conn);
    assert.throws(
      () => withTransaction(db, () => {
        spotCheckInsert(db, sample('s-rollback', 'ref-rollback'));
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(conn.isTransaction, false);
    assert.equal(spotCheckGet(db, 's-rollback'), undefined);
    assert.equal(
      Number((conn.prepare("SELECT COUNT(*) AS n FROM spot_checks WHERE sample_id='s-rollback'").get() as { n: number | string }).n),
      0,
    );
  } finally {
    conn.close();
  }
});

test('spot-check-store：嵌套 withTransaction 内层抛错只回滚内层，外层数据仍在', () => {
  resetDatabase();
  try {
    const db = legacyDb(conn);
    withTransaction(db, () => {
      spotCheckInsert(db, sample('s-outer', 'ref-outer'));
      assert.throws(
        () => withTransaction(db, () => {
          spotCheckInsert(db, sample('s-inner', 'ref-inner'));
          assert.equal(conn.isTransaction, true, '内层仍在外层事务内');
          throw new Error('inner-boom');
        }),
        /inner-boom/,
      );
      // 内层失败后外层事务仍活跃，可继续写。
      assert.equal(conn.isTransaction, true);
      spotCheckInsert(db, sample('s-outer-2', 'ref-outer-2'));
    });
    assert.equal(conn.isTransaction, false);
    assert.notEqual(spotCheckGet(db, 's-outer'), undefined);
    assert.notEqual(spotCheckGet(db, 's-outer-2'), undefined);
    assert.equal(spotCheckGet(db, 's-inner'), undefined, '内层保存点已回滚');
    fromFreshConnection((fresh) => {
      assert.notEqual(spotCheckGet(legacyDb(fresh), 's-outer'), undefined);
      assert.equal(spotCheckGet(legacyDb(fresh), 's-inner'), undefined);
    });
  } finally {
    conn.close();
  }
});

test('spot-check-store：嵌套 withTransaction 内层成功，外层提交后内外层数据都落库', () => {
  resetDatabase();
  try {
    const db = legacyDb(conn);
    withTransaction(db, () => {
      spotCheckInsert(db, sample('s-a', 'ref-a'));
      withTransaction(db, () => {
        spotCheckInsert(db, sample('s-b', 'ref-b'));
      });
      assert.equal(conn.isTransaction, true, '内层 RELEASE 不动外层事务');
    });
    assert.equal(conn.isTransaction, false);
    assert.deepEqual(
      conn.prepare('SELECT sample_id FROM spot_checks ORDER BY sample_id').all().map((row) => String(row.sample_id)),
      ['s-a', 's-b'],
    );
  } finally {
    conn.close();
  }
});

// ---------------------------------------------------------------- candidate-provenance-store

test('candidate-provenance-store：open 后 register 自开事务并提交，数据持久且 revision 递增', () => {
  resetDatabase();
  try {
    const store = openCandidateProvenanceStore(provenanceDb(conn));
    const first = store.register('run-p', 'candidate.json', provenanceRecord('run-p', 'candidate.json'), 'system', NOW);
    assert.equal(first.revision, 1);
    assert.equal(conn.isTransaction, false, 'own 分支 COMMIT 后事务已关闭');
    const second = store.register('run-p', 'candidate.json', provenanceRecord('run-p', 'candidate.json'), 'system2', NOW);
    assert.equal(second.revision, 2);
    assert.equal(store.get('run-p', 'candidate.json')?.registeredBy, 'system2');
    fromFreshConnection((fresh) => {
      const reopened = openCandidateProvenanceStore(provenanceDb(fresh));
      assert.deepEqual(reopened.revisionsForRun('run-p'), { 'candidate.json': '2' });
    });
  } finally {
    conn.close();
  }
});

test('candidate-provenance-store：已在外层事务内时 own=false，不自开事务且随外层回滚', () => {
  resetDatabase();
  try {
    const store = openCandidateProvenanceStore(provenanceDb(conn));
    assert.throws(
      () => conn.transaction(() => {
        store.register('run-q', 'candidate.json', provenanceRecord('run-q', 'candidate.json'), 'system', NOW);
        // own=false：外层事务仍活跃（若它自开事务并提交，这里的事务边界会错乱）。
        assert.equal(conn.isTransaction, true);
        throw new Error('outer-boom');
      }),
      /outer-boom/,
    );
    assert.equal(conn.isTransaction, false);
    assert.equal(store.get('run-q', 'candidate.json'), null, '外层回滚把它的写入一起回滚');
    fromFreshConnection((fresh) => {
      assert.equal(openCandidateProvenanceStore(provenanceDb(fresh)).get('run-q', 'candidate.json'), null);
    });
  } finally {
    conn.close();
  }
});
