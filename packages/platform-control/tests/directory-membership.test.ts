/** 企业项目目录 → 成员事件同步（IDN-03）：快照解析校验；首次同步把 active 成员写成 granted；
 *  目录改 revoked 后同步写出撤权且 assertMembershipActive 立即拒绝；重复同步幂等；成员从
 *  快照消失不产生事件（目录没列不等于撤权）；重新 active 后恢复取用。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '../src/registry.js';
import { PersistentMembershipChannel, TenantChannelStore, assertMembershipActive } from '../src/identity/tenant-channel.js';
import { parseDirectorySnapshot, readDirectorySnapshotFile, syncDirectoryMembership } from '../src/identity/directory-membership.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T00:10:00.000Z';
const T2 = '2026-01-01T00:20:00.000Z';

/** 合成快照文本：缺省含一个 active 成员，可按用例覆盖任意字段。 */
const snapshotText = (overrides: Record<string, unknown> = {}): string => JSON.stringify({
  source: 'corp-directory',
  capturedAt: T0,
  projects: [{ projectId: 'prj-alpha', members: [{ subjectId: 'user-1', state: 'active' }] }],
  ...overrides,
});

const channelOn = (t: TestContext): { db: PgConnection; store: TenantChannelStore; channel: PersistentMembershipChannel } => {
  const db = openFixtureDb(t);
  const store = new TenantChannelStore(db);
  return { db, store, channel: new PersistentMembershipChannel(store) };
};

test('IDN-03 目录快照解析：合法快照通过，缺 source、坏时间、重复成员、未知 state 逐项报原因码', (t) => {
  // 合法快照：effectiveAt 缺省取 capturedAt。
  const parsed = parseDirectorySnapshot(snapshotText());
  assert.deepEqual(parsed, {
    ok: true,
    value: {
      source: 'corp-directory',
      capturedAt: T0,
      projects: [{ projectId: 'prj-alpha', members: [{ subjectId: 'user-1', state: 'active', effectiveAt: T0 }] }],
    },
  });
  // 文件源同一路径：合法通过、非法抛 DIRECTORY_SNAPSHOT_INVALID 并带原因码。
  const dir = mkdtempSync(join(tmpdir(), 'directory-membership-'));
  try {
    const validPath = join(dir, 'snapshot.json');
    writeFileSync(validPath, snapshotText(), 'utf8');
    assert.equal(readDirectorySnapshotFile(validPath).source, 'corp-directory');
    const invalidPath = join(dir, 'invalid.json');
    writeFileSync(invalidPath, snapshotText({ source: 'Corp Directory!' }), 'utf8');
    assert.throws(() => readDirectorySnapshotFile(invalidPath), (error: unknown) =>
      error instanceof PlatformError && error.code === 'DIRECTORY_SNAPSHOT_INVALID');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // 非 JSON 文本。
  assert.deepEqual(parseDirectorySnapshot('not-json'), { ok: false, codes: ['DIRECTORY_SNAPSHOT_INVALID_JSON'] });
  // 缺 source（与字符不符同码）。
  assert.deepEqual(parseDirectorySnapshot(snapshotText({ source: undefined })), { ok: false, codes: ['DIRECTORY_SOURCE_INVALID'] });
  assert.deepEqual(parseDirectorySnapshot(snapshotText({ source: 'Corp Directory!' })), { ok: false, codes: ['DIRECTORY_SOURCE_INVALID'] });
  // 坏 capturedAt。
  assert.deepEqual(parseDirectorySnapshot(snapshotText({ capturedAt: 'not-a-time' })), { ok: false, codes: ['DIRECTORY_CAPTURED_AT_INVALID'] });
  // 同一 project 内重复 subjectId。
  const duplicated = snapshotText({
    projects: [{ projectId: 'prj-alpha', members: [
      { subjectId: 'user-1', state: 'active' },
      { subjectId: 'user-1', state: 'active' },
    ] }],
  });
  assert.deepEqual(parseDirectorySnapshot(duplicated), { ok: false, codes: ['DIRECTORY_MEMBER_DUPLICATE'] });
  // 未知 state。
  const unknownState = snapshotText({
    projects: [{ projectId: 'prj-alpha', members: [{ subjectId: 'user-1', state: 'suspended' }] }],
  });
  assert.deepEqual(parseDirectorySnapshot(unknownState), { ok: false, codes: ['DIRECTORY_STATE_INVALID'] });
});

test('IDN-03 首次同步把 active 成员写成 granted', (t) => {
  const { db, store, channel } = channelOn(t);
  const text = snapshotText({
    projects: [{ projectId: 'prj-alpha', members: [
      { subjectId: 'user-1', state: 'active' },
      { subjectId: 'user-2', state: 'active' },
    ] }],
  });
  const parsed = parseDirectorySnapshot(text);
  if (!parsed.ok) throw new Error('fixture snapshot must parse');
  const result = syncDirectoryMembership({ channel, snapshot: parsed.value, historyOf: (projectId, subjectId) => store.historyOf(projectId, subjectId) });
  assert.deepEqual(result.appended, { granted: 2, revoked: 0 });
  const events = channel.events();
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((item) => item.kind), ['granted', 'granted']);
  assert.deepEqual(events.map((item) => item.subjectId), ['user-1', 'user-2']);
  assert.ok(events.every((item) => item.source === 'corp-directory' && item.eventId.startsWith('directory:')));
  assert.doesNotThrow(() => assertMembershipActive(channel, { projectId: 'prj-alpha', subjectId: 'user-1', now: Date.now() }));
  closeFixtureDb(db);
});

test('IDN-03 成员改为 revoked 后同步写出撤权，assertMembershipActive 抛 ACCESS_REVOKED', (t) => {
  const { db, store, channel } = channelOn(t);
  const granted = parseDirectorySnapshot(snapshotText());
  if (!granted.ok) throw new Error('fixture snapshot must parse');
  syncDirectoryMembership({ channel, snapshot: granted.value, historyOf: (projectId, subjectId) => store.historyOf(projectId, subjectId) });
  // 目录把 user-1 改成 revoked，生效时刻晚于原 granted。
  const revoked = parseDirectorySnapshot(snapshotText({
    capturedAt: T1,
    projects: [{ projectId: 'prj-alpha', members: [{ subjectId: 'user-1', state: 'revoked', effectiveAt: T1 }] }],
  }));
  if (!revoked.ok) throw new Error('fixture snapshot must parse');
  const result = syncDirectoryMembership({ channel, snapshot: revoked.value, historyOf: (projectId, subjectId) => store.historyOf(projectId, subjectId) });
  assert.deepEqual(result.appended, { granted: 0, revoked: 1 });
  // 撤权时刻起立即拒绝；撤权前仍放行。
  assert.doesNotThrow(() => assertMembershipActive(channel, { projectId: 'prj-alpha', subjectId: 'user-1', now: Date.parse(T1) - 1 }));
  assert.throws(() => assertMembershipActive(channel, { projectId: 'prj-alpha', subjectId: 'user-1', now: Date.parse(T1) }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ACCESS_REVOKED');
  closeFixtureDb(db);
});

test('IDN-03 同样快照重复同步幂等，事件总数不变', (t) => {
  const { db, store, channel } = channelOn(t);
  const parsed = parseDirectorySnapshot(snapshotText());
  if (!parsed.ok) throw new Error('fixture snapshot must parse');
  const historyOf = (projectId: string, subjectId: string) => store.historyOf(projectId, subjectId);
  syncDirectoryMembership({ channel, snapshot: parsed.value, historyOf });
  assert.equal(channel.events().length, 1);
  const again = syncDirectoryMembership({ channel, snapshot: parsed.value, historyOf });
  assert.deepEqual(again.appended, { granted: 0, revoked: 0 });
  assert.equal(channel.events().length, 1);
  closeFixtureDb(db);
});

test('IDN-03 成员从快照消失不产生事件（目录没列不等于撤权）', (t) => {
  const { db, store, channel } = channelOn(t);
  const full = parseDirectorySnapshot(snapshotText({
    projects: [{ projectId: 'prj-alpha', members: [
      { subjectId: 'user-1', state: 'active' },
      { subjectId: 'user-2', state: 'active' },
    ] }],
  }));
  if (!full.ok) throw new Error('fixture snapshot must parse');
  syncDirectoryMembership({ channel, snapshot: full.value, historyOf: (projectId, subjectId) => store.historyOf(projectId, subjectId) });
  assert.equal(channel.events().length, 2);
  // 快照裁掉 user-2：不产生任何事件，user-2 也不因此被撤权。
  const trimmed = parseDirectorySnapshot(snapshotText({
    capturedAt: T1,
    projects: [{ projectId: 'prj-alpha', members: [{ subjectId: 'user-1', state: 'active', effectiveAt: T0 }] }],
  }));
  if (!trimmed.ok) throw new Error('fixture snapshot must parse');
  const result = syncDirectoryMembership({ channel, snapshot: trimmed.value, historyOf: (projectId, subjectId) => store.historyOf(projectId, subjectId) });
  assert.deepEqual(result.appended, { granted: 0, revoked: 0 });
  assert.equal(channel.events().length, 2);
  assert.doesNotThrow(() => assertMembershipActive(channel, { projectId: 'prj-alpha', subjectId: 'user-2', now: Date.now() }));
  closeFixtureDb(db);
});

test('IDN-03 重新 active 后写出 granted，assertMembershipActive 恢复不抛', (t) => {
  const { db, store, channel } = channelOn(t);
  const historyOf = (projectId: string, subjectId: string) => store.historyOf(projectId, subjectId);
  const grantedOnce = parseDirectorySnapshot(snapshotText());
  if (!grantedOnce.ok) throw new Error('fixture snapshot must parse');
  syncDirectoryMembership({ channel, snapshot: grantedOnce.value, historyOf });
  const revoked = parseDirectorySnapshot(snapshotText({
    capturedAt: T1,
    projects: [{ projectId: 'prj-alpha', members: [{ subjectId: 'user-1', state: 'revoked', effectiveAt: T1 }] }],
  }));
  if (!revoked.ok) throw new Error('fixture snapshot must parse');
  syncDirectoryMembership({ channel, snapshot: revoked.value, historyOf });
  assert.throws(() => assertMembershipActive(channel, { projectId: 'prj-alpha', subjectId: 'user-1', now: Date.parse(T1) }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ACCESS_REVOKED');
  // 目录重新声明 active，生效时刻晚于撤权：写出新 granted，判定恢复放行。
  const reactivated = parseDirectorySnapshot(snapshotText({
    capturedAt: T2,
    projects: [{ projectId: 'prj-alpha', members: [{ subjectId: 'user-1', state: 'active', effectiveAt: T2 }] }],
  }));
  if (!reactivated.ok) throw new Error('fixture snapshot must parse');
  const result = syncDirectoryMembership({ channel, snapshot: reactivated.value, historyOf });
  assert.deepEqual(result.appended, { granted: 1, revoked: 0 });
  assert.doesNotThrow(() => assertMembershipActive(channel, { projectId: 'prj-alpha', subjectId: 'user-1', now: Date.parse(T2) }));
  closeFixtureDb(db);
});
