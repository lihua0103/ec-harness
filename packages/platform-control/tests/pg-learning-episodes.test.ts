/** pg/store/learning-episodes.ts 合同测试：连隔离实例应用库的本例专属 schema
 *  （统一夹具 openFixtureSchemaUrl，默认灌 pg/control-schema.sql），建一次、全部用例共用，
 *  运行期不删库。覆盖 learningEpisodesByProject / learningEpisodesByState 两个只读方法。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PgConnection } from '../src/pg/pg-connection.js';
import { openFixtureSchemaUrl } from './pg-fixture.js';
import {
  learningEpisodesByProject,
  learningEpisodesByState,
} from '../src/pg/store/learning-episodes.js';
import type { LearningEpisodeState } from '../src/store.js';

const NOW = '2026-01-01T00:00:00.000Z';

let conn: PgConnection;

/** 插入一条学习个案；projectId 传 null 表示无项目归属。 */
const insertEpisode = (
  episodeId: string,
  state: LearningEpisodeState,
  projectId: string | null,
  createdAt = NOW,
): void => {
  conn
    .prepare(
      `INSERT INTO learning_episodes(episode_id,source_event_id,contributor,projection_version,run_id,plugin_id,project_id,state,budget,claim_epoch,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`,
    )
    .run(
      episodeId, `evt-${episodeId}`, 'contrib', 'v1', 'run-1', 'plugin-1', projectId, state,
      JSON.stringify({ max: 10, used: 2 }), createdAt, createdAt,
    );
};

before(() => {
  conn = new PgConnection(openFixtureSchemaUrl(undefined, 'learning-episodes'));
});

after(() => {
  conn?.close();
});

test('① learningEpisodesByProject：只取该项目，按 created_at 升序且字段解码一致', () => {
  insertEpisode('proj-a-late', 'PROPOSED', 'project-a', '2026-01-03T00:00:00.000Z');
  insertEpisode('proj-a-early', 'PENDING_ANALYSIS', 'project-a', '2026-01-01T00:00:00.000Z');
  insertEpisode('proj-a-mid', 'LEASED', 'project-a', '2026-01-02T00:00:00.000Z');
  insertEpisode('proj-b-only', 'PENDING_ANALYSIS', 'project-b', '2026-01-01T12:00:00.000Z');

  const found = learningEpisodesByProject(conn, 'project-a');
  assert.deepEqual(found.map((item) => item.episodeId), ['proj-a-early', 'proj-a-mid', 'proj-a-late']);
  const first = found[0];
  assert.equal(first.projectId, 'project-a');
  assert.equal(first.state, 'PENDING_ANALYSIS');
  assert.deepEqual(first.budget, { max: 10, used: 2 });
  assert.equal(first.claimEpoch, 0);
  assert.equal(first.sourceEventId, 'evt-proj-a-early');

  assert.deepEqual(learningEpisodesByProject(conn, 'project-missing'), []);
});

test('② learningEpisodesByState：只取该状态，按 created_at 升序且空集返回空数组', () => {
  insertEpisode('state-pending-late', 'PENDING_ANALYSIS', 'project-a', '2026-01-05T00:00:00.000Z');
  insertEpisode('state-pending-early', 'PENDING_ANALYSIS', 'project-b', '2026-01-04T00:00:00.000Z');

  const pending = learningEpisodesByState(conn, 'PENDING_ANALYSIS');
  assert.deepEqual(
    pending.map((item) => item.episodeId),
    ['proj-a-early', 'proj-b-only', 'state-pending-early', 'state-pending-late'],
  );
  assert.ok(pending.every((item) => item.state === 'PENDING_ANALYSIS'));

  assert.deepEqual(learningEpisodesByState(conn, 'DEAD_LETTER'), []);
});

test('③ 多项目/多状态过滤：两个方法各按自己的键过滤，互不串行', () => {
  insertEpisode('multi-p2-leased', 'LEASED', 'project-2', '2026-01-06T00:00:00.000Z');
  insertEpisode('multi-p2-proposed', 'PROPOSED', 'project-2', '2026-01-07T00:00:00.000Z');
  insertEpisode('multi-p3-leased', 'LEASED', 'project-3', '2026-01-08T00:00:00.000Z');
  insertEpisode('multi-no-project', 'LEASED', null, '2026-01-09T00:00:00.000Z');

  // 按项目：只含 project-2 的两种状态，按时间升序。
  assert.deepEqual(
    learningEpisodesByProject(conn, 'project-2').map((item) => item.episodeId),
    ['multi-p2-leased', 'multi-p2-proposed'],
  );
  // 按状态：跨项目聚合 LEASED，且不含无项目归属以外的无关行。
  assert.deepEqual(
    learningEpisodesByState(conn, 'LEASED').map((item) => item.episodeId),
    ['proj-a-mid', 'multi-p2-leased', 'multi-p3-leased', 'multi-no-project'],
  );
  // project_id 为 NULL 的行不会被任何项目查询命中。
  assert.equal(
    learningEpisodesByProject(conn, 'project-3').some((item) => item.episodeId === 'multi-no-project'),
    false,
  );
});
