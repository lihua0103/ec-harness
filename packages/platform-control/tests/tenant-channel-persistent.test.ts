/** 持久版成员撤权通道（IDN-03）：事件历史按写入顺序可回读；PersistentMembershipChannel 的
 *  events() 与落库历史同源；订阅者在 append 后收到事件，取消订阅后不再收到。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PersistentMembershipChannel, TenantChannelStore, type MembershipEvent } from '../src/identity/tenant-channel.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const now = Date.parse('2026-01-01T00:00:00.000Z');

const event = (overrides: Partial<MembershipEvent> = {}): MembershipEvent => ({
  eventId: 'e1',
  kind: 'granted',
  projectId: 'prj-persist',
  subjectId: 'user-1',
  effectiveAt: now,
  source: 'corp-directory',
  ...overrides,
});

test('IDN-03 TenantChannelStore.history() 按写入顺序返回全部事件', (t) => {
  const db = openFixtureDb(t);
  const store = new TenantChannelStore(db);
  assert.equal(store.history().length, 0);
  store.appendEvent(event({ eventId: 'e1', subjectId: 'user-1' }));
  store.appendEvent(event({ eventId: 'e2', kind: 'revoked', subjectId: 'user-2', projectId: 'prj-other' }));
  store.appendEvent(event({ eventId: 'e3', effectiveAt: now + 1000 }));
  const history = store.history();
  assert.deepEqual(history.map((item) => item.eventId), ['e1', 'e2', 'e3']);
  assert.deepEqual(history.map((item) => item.kind), ['granted', 'revoked', 'granted']);
  // 跨项目跨主体都在，字段与写入一致。
  assert.equal(history[1]?.projectId, 'prj-other');
  assert.equal(history[1]?.subjectId, 'user-2');
  closeFixtureDb(db);
});

test('IDN-03 PersistentMembershipChannel.events() 等于落库历史', (t) => {
  const db = openFixtureDb(t);
  const store = new TenantChannelStore(db);
  const channel = new PersistentMembershipChannel(store);
  assert.equal(channel.events().length, 0);
  channel.append(event({ eventId: 'e1' }));
  channel.append(event({ eventId: 'e2', kind: 'revoked' }));
  assert.deepEqual(channel.events(), store.history());
  assert.deepEqual(channel.events().map((item) => item.eventId), ['e1', 'e2']);
  closeFixtureDb(db);
});

test('IDN-03 订阅者在 append 后收到事件，取消订阅后不再收到', (t) => {
  const db = openFixtureDb(t);
  const store = new TenantChannelStore(db);
  const channel = new PersistentMembershipChannel(store);
  const received: MembershipEvent[] = [];
  const unsubscribe = channel.subscribe((item) => received.push(item));
  channel.append(event({ eventId: 'e1' }));
  assert.equal(received.length, 1);
  assert.equal(received[0]?.eventId, 'e1');
  assert.equal(received[0]?.kind, 'granted');
  // 取消订阅后 append 仍落库，但订阅者不再收到。
  unsubscribe();
  channel.append(event({ eventId: 'e2', kind: 'revoked' }));
  assert.equal(received.length, 1);
  assert.equal(channel.events().length, 2);
  closeFixtureDb(db);
});
