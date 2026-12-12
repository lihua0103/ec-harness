/** WB-09 共享范围、转交与协作内复核：共享范围设置与读取（默认 private）、转交改负责人并留审计
 *  评论、旧负责人失去转交权、复核人等于执行人被拒、过期修订号零写入。夹具为内存端口，不落盘。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { workRevisionOf, type WorkRecord } from '../src/store.js';
import type { WorkCommentInsertInput, WorkCommentRecord } from '../src/collaboration/work-comment-store.js';
import {
  createWorkCollabService,
  type WorkCollabAction,
  type WorkCollabServiceDeps,
} from '../src/collaboration/work-collab-service.js';
import { assertReviewerIndependent, type WorkShareScope } from '../src/collaboration/work-sharing.js';

const AT = '2026-12-11T00:00:00.000Z';
const operator: Principal = { actorId: 'op-1', kind: 'operator' };
const alice: Principal = { actorId: 'alice', kind: 'operator' };
const bob: Principal = { actorId: 'bob', kind: 'operator' };

const ALL: readonly WorkCollabAction[] = ['work.read', 'work.edit', 'work.assign', 'work.comment'];

interface Fake {
  works: Map<string, WorkRecord>;
  comments: WorkCommentRecord[];
  shares: Map<string, WorkShareScope>;
  grants: Map<string, Set<WorkCollabAction>>;
}

const workRecord = (): WorkRecord => ({
  workId: 'work-1',
  projectId: 'SYN-001',
  appId: 'listing',
  appVersion: '1.0.0',
  title: '协作工作',
  goal: '旧目标',
  createdBy: 'op-1',
  state: 'ACTIVE',
  createdAt: AT,
  updatedAt: AT,
  revision: 1,
});

const fakeOf = (): Fake => ({
  works: new Map([['work-1', workRecord()]]),
  comments: [],
  shares: new Map(),
  grants: new Map([
    [operator.actorId, new Set(ALL)],
    [alice.actorId, new Set<WorkCollabAction>(['work.read', 'work.assign'])],
    [bob.actorId, new Set<WorkCollabAction>(['work.read', 'work.assign'])],
  ]),
});

/** 内存端口：updateWork 复刻 store 的修订号比对与 +1；评论追加 seq 递增。 */
const depsOf = (fake: Fake): WorkCollabServiceDeps => ({
  getWork: (workId) => {
    const work = fake.works.get(workId);
    if (work === undefined) throw new PlatformError('WORK_NOT_FOUND', workId);
    return work;
  },
  updateWork: (work, expectedRevision) => {
    const current = fake.works.get(work.workId) as WorkRecord;
    if (expectedRevision !== undefined && workRevisionOf(current) !== expectedRevision) {
      throw new PlatformError('WORK_REVISION_STALE', '修订号不符');
    }
    fake.works.set(work.workId, { ...work, revision: workRevisionOf(current) + 1 });
  },
  insertComment: (input: WorkCommentInsertInput): WorkCommentRecord => {
    const record: WorkCommentRecord = { ...input, seq: fake.comments.length + 1 };
    fake.comments.push(record);
    return record;
  },
  commentsForWork: (workId, limit, offset) => {
    const items = fake.comments.filter((comment) => comment.workId === workId);
    return { items: items.slice(offset, offset + limit), total: items.length };
  },
  authorize: (principal, action) => {
    if (!(fake.grants.get(principal.actorId)?.has(action) ?? false)) {
      throw new PlatformError('PLATFORM_AUTHORIZATION_DENIED', action);
    }
  },
  now: () => AT,
  shareStore: {
    get: (workId) => fake.shares.get(workId),
    set: (workId, scope) => { fake.shares.set(workId, scope) },
  },
});

test('共享范围：默认 private，设置为 project 后可读且不推高工作修订号', () => {
  const fake = fakeOf();
  const service = createWorkCollabService(depsOf(fake));

  assert.deepEqual(service.shareScope(operator, 'work-1'), { workId: 'work-1', scope: 'private' });
  assert.deepEqual(service.share(operator, 'work-1', { scope: 'project', expectedRevision: 1 }),
    { workId: 'work-1', scope: 'project' });
  assert.deepEqual(service.shareScope(operator, 'work-1'), { workId: 'work-1', scope: 'project' });
  assert.equal(workRevisionOf(fake.works.get('work-1') as WorkRecord), 1, '共享范围不改工作修订号');
});

test('转交：改负责人并留审计评论；旧负责人失去转交权，新负责人可再转交', () => {
  const fake = fakeOf();
  const service = createWorkCollabService(depsOf(fake));

  const assigned = service.assign(operator, 'work-1', { assignee: 'alice', expectedRevision: 1 });
  assert.equal(assigned.assignee, 'alice');

  const transferred = service.transfer(alice, 'work-1', { toActor: 'bob', expectedRevision: 2 });
  assert.equal(transferred.assignee, 'bob');
  assert.equal(transferred.revision, 3);
  assert.equal(fake.comments.length, 1);
  assert.equal(fake.comments[0]?.author, 'alice');
  assert.match(fake.comments[0]?.body ?? '', /alice/);
  assert.match(fake.comments[0]?.body ?? '', /bob/);

  assert.throws(() => service.transfer(alice, 'work-1', { toActor: 'carol', expectedRevision: 3 }), (error: unknown) =>
    error instanceof PlatformError && error.code === 'WORK_TRANSFER_DENIED');
  assert.equal((fake.works.get('work-1') as WorkRecord).assignee, 'bob');

  const again = service.transfer(bob, 'work-1', { toActor: 'carol', expectedRevision: 3 });
  assert.equal(again.assignee, 'carol');
});

test('协作内复核：复核人等于执行人被拒，不同人放行', () => {
  assert.throws(() => assertReviewerIndependent('alice', 'alice'), (error: unknown) =>
    error instanceof PlatformError && error.code === 'WORK_REVIEWER_NOT_INDEPENDENT');
  assert.doesNotThrow(() => assertReviewerIndependent('alice', 'bob'));
});

test('过期修订号：共享与转交都被拒且零写入', () => {
  const fake = fakeOf();
  const service = createWorkCollabService(depsOf(fake));
  service.update(operator, 'work-1', { title: '新标题', expectedRevision: 1 });

  assert.throws(() => service.share(operator, 'work-1', { scope: 'team', expectedRevision: 1 }), (error: unknown) =>
    error instanceof PlatformError && error.code === 'WORK_REVISION_STALE');
  assert.equal(fake.shares.has('work-1'), false, '过期共享零写入');

  assert.throws(() => service.transfer(operator, 'work-1', { toActor: 'bob', expectedRevision: 1 }), (error: unknown) =>
    error instanceof PlatformError && error.code === 'WORK_REVISION_STALE');
  assert.equal((fake.works.get('work-1') as WorkRecord).assignee, undefined, '过期转交零写入');
});
