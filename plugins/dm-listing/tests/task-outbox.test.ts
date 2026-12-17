import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore,resetTaskStoreCache} from '../src/storage.ts';
import {TaskStateOutbox,TASK_STATE_KIND} from '../src/task-outbox.ts';

test('task state changes are journaled as outbox events',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dm-outbox-'));
  const store=new TaskStore(root,'owner-a');
  try{
    assert.equal(store.save('task-1',0,'v1','CREATE'),1);
    assert.equal(store.save('task-1',1,'v2','UPDATE'),2);
    const journal=(await readFile(join(root,'task-outbox.jsonl'),'utf8')).trim().split('\n').map(l=>JSON.parse(l));
    assert.equal(journal.length,2);
    assert.deepEqual(journal.map(e=>[e.kind,e.taskId,e.owner,e.revision,e.operation]),[
      [TASK_STATE_KIND,'task-1','owner-a',1,'CREATE'],
      [TASK_STATE_KIND,'task-1','owner-a',2,'UPDATE'],
    ]);
    assert.equal(journal[1].messageId,`${TASK_STATE_KIND}:owner-a:task-1:2`);
    assert.equal(journal[1].payload,'v2');
  }finally{store.close();await rm(root,{recursive:true,force:true});}
});

test('a lost cache is rebuilt from the journal and stays owner-scoped',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dm-outbox-rebuild-'));
  try{
    const first=new TaskStore(root,'owner-a');
    first.save('task-1',0,'v1','CREATE');
    first.save('task-1',1,'v2','UPDATE');
    first.save('task-2',0,'other','CREATE');
    first.close();
    // 旧版此处删除 tasks.sqlite/-wal/-shm 文件；PG 缓存改为清空派生命名空间两张表，由下次构造从工件重建。
    resetTaskStoreCache(root);
    const rebuilt=new TaskStore(root,'owner-a');
    const other=new TaskStore(root,'owner-b');
    try{
      assert.deepEqual(rebuilt.list(),[{id:'task-1',revision:2},{id:'task-2',revision:1}]);
      assert.equal(rebuilt.get('task-1')?.payload,'v2');
      assert.deepEqual(other.list(),[]);
      assert.equal(other.get('task-1'),undefined);
      // 缓存恢复后仍可继续乐观并发写，revision 接着工件里最新的走。
      assert.equal(rebuilt.save('task-1',2,'v3','UPDATE'),3);
    }finally{rebuilt.close();other.close();}
  }finally{await rm(root,{recursive:true,force:true});}
});

test('outbox append is idempotent for the same owner/task/revision',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dm-outbox-idem-'));
  try{
    const outbox=new TaskStateOutbox(root);
    const event={messageId:`${TASK_STATE_KIND}:owner:task:1`,kind:TASK_STATE_KIND,taskId:'task',owner:'owner',
      revision:1,operation:'CREATE',payload:'v1',createdAt:'2026-01-01T00:00:00.000Z'} as const;
    outbox.append(event);outbox.append(event);
    const again=new TaskStateOutbox(root);
    assert.equal(again.latestFor('owner','task')?.revision,1);
    assert.equal((await readFile(join(root,'task-outbox.jsonl'),'utf8')).trim().split('\n').length,1);
  }finally{await rm(root,{recursive:true,force:true});}
});
