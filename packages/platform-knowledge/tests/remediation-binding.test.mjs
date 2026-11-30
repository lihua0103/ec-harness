import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { KnowledgeService } from '../src/service.ts';

const TSX_LOADER = createRequire(import.meta.url).resolve('tsx');

const principal = { actorId: 'synthetic-service', kind: 'service', orgId: 'synthetic-org', region: 'test' };
const input = { pluginId: 'demo', projectId: 'synthetic-project', appId: 'demo', appVersion: '1', releaseDigest: 'synthetic-release', idempotencyKey: 'synthetic-request' };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-remediation-'));
  const path = join(root, 'knowledge.sqlite');
  const services = [];
  const open = () => { const s = new KnowledgeService(path); services.push(s); return s; };
  t.after(() => { services.forEach(s => s.close()); rmSync(root, { recursive: true, force: true }); });
  return { path, open };
}
test('K01: SQLite write failure is failure, retry is not an in-memory success', t => {
  const f = fixture(t), s = f.open(), db = new DatabaseSync(f.path);
  try {
    db.exec("CREATE TRIGGER reject_binding BEFORE INSERT ON knowledge_snapshots BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_WRITE_FAILURE'); END");
    assert.throws(() => s.bindKnowledge(principal, input), /SYNTHETIC_WRITE_FAILURE/);
    assert.equal(db.prepare('SELECT count(*) n FROM knowledge_snapshots').get().n, 0);
    db.exec('DROP TRIGGER reject_binding');
    assert.equal(s.bindKnowledge(principal, input).duplicate, false);
  } finally { db.close(); }
});
test('K02: second instance and restart replay original binding, with isolated return objects', t => {
  const f = fixture(t), a = f.open(), b = f.open();
  const first = a.bindKnowledge(principal, input);
  const second = b.bindKnowledge(principal, input);
  assert.equal(second.bindId, first.bindId);
  assert.equal(second.duplicate, true);
  first.scope.projectId = 'mutation';
  assert.equal(a.getBinding(principal, { bindId: first.bindId }).scope.projectId, input.projectId);
  a.close(); b.close();
  const third = f.open().bindKnowledge(principal, input);
  assert.equal(third.bindId, second.bindId);
  assert.equal(third.duplicate, true);
});
test('K02: fingerprint covers declaration, TTL, edc and locale; tenant keys do not collide', t => {
  const f = fixture(t), s = f.open();
  s.bindKnowledge(principal, input);
  for (const patch of [{ declaration: 'declared-none' }, { requestedTtlSeconds: 30 }, { edc: 'other' }, { locale: 'en-US' }]) {
    assert.throws(() => s.bindKnowledge(principal, { ...input, ...patch }), /KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT/);
  }
  assert.equal(s.bindKnowledge({ ...principal, orgId: 'other-org' }, input).duplicate, false);
});
test('K01/K02: mapping write failure rolls back binding and retry returns newly committed result', t => {
  const f = fixture(t), s = f.open(), db = new DatabaseSync(f.path);
  try {
    db.exec("CREATE TRIGGER reject_mapping BEFORE INSERT ON knowledge_snapshots WHEN NEW.id LIKE 'binding-request:%' BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_MAPPING_FAILURE'); END");
    assert.throws(() => s.bindKnowledge(principal, input), /SYNTHETIC_MAPPING_FAILURE/);
    assert.equal(db.prepare('SELECT count(*) n FROM knowledge_snapshots').get().n, 0);
    db.exec('DROP TRIGGER reject_mapping');
    const first = s.bindKnowledge(principal, input);
    assert.equal(first.duplicate, false);
    assert.equal(f.open().bindKnowledge(principal, input).bindId, first.bindId);
  } finally { db.close(); }
});
test('K02: concurrent separate writers commit one result and later request replays it', async t => {
  const f = fixture(t); f.open();
  const workers = Array.from({length:2}, () => fork(fileURLToPath(new URL('./binding-race-worker.mjs',import.meta.url)),
    [f.path,JSON.stringify(principal),JSON.stringify(input)],
    {execArgv:['--import',pathToFileURL(TSX_LOADER).href],silent:true}));
  workers.forEach(worker => worker.stderr.on('data',data => process.stderr.write(data)));
  const exits = workers.map(worker => new Promise((resolve,reject) => {
    worker.once('error',reject); worker.once('exit',code => code === 0 ? resolve() : reject(Error(`worker exit ${code}`)));
  }));
  const results = workers.map(worker => new Promise((resolve,reject) => {
    worker.on('message', message => {if(message.error) reject(Error(message.error)); else if(message.result) resolve(message.result);});
  }));
  await Promise.all(workers.map(worker => new Promise(resolve => worker.on('message',message => {if(message.ready) resolve();}))));
  workers.forEach(worker => worker.send('start'));
  const [a,b] = await Promise.all(results);
  await Promise.all(exits);
  assert.equal(a.bindId,b.bindId);
  assert.deepEqual([a.duplicate,b.duplicate].sort(),[false,true]);
  assert.equal(f.open().bindKnowledge(principal,input).bindId,a.bindId);
});
