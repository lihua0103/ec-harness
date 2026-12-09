/** P0-5a 并发写者夹具：独立进程各自打开同一 KnowledgeStore，收到 start 后连续追加审计事件。
 *  同进程内 node:sqlite 是同步 API，真正的并发只能来自多进程；这里让 6 个进程同时写同一链。 */
import { KnowledgeStore } from '../src/store.ts';
const [path, prefix, countText] = process.argv.slice(2);
const count = Number(countText);
const store = new KnowledgeStore(path);
process.send({ ready: true });
process.once('message', () => {
  try {
    for (let i = 0; i < count; i++) store.event(`${prefix}-${i}`, 1, 'CONCURRENT_WRITE', { prefix, index: i });
    process.send({ done: count });
  } catch (error) {
    process.send({ error: String(error) });
    process.exitCode = 1;
  } finally {
    store.close();
    process.disconnect();
  }
});
