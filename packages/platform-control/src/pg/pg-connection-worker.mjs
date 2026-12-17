// worker 侧的 pg 客户端：一个 worker 独占一条 Client，按收到的 op 串行执行。
import { parentPort, workerData } from 'node:worker_threads';
import pg from 'pg';

const { port, shared } = workerData;
const flag = new Int32Array(shared);
let client = null;
let inTransaction = false;
let queue = Promise.resolve();

// 对齐 SQLite 时代的数值列契约（INTEGER/COUNT(*) 返回 number）：pg 默认把 int8/numeric
// 解析成字符串。这里按 OID 设置类型解析：|v| > 2^53-1（超出 JS 安全整数范围）时保留字符串，
// 避免精度丢失；其余转 JS number。store 解码层的 Number() 对 number 输入幂等，不受影响。
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
function parsePgNumber(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > MAX_SAFE_INTEGER) return value;
  return parsed;
}
pg.types.setTypeParser(20, parsePgNumber); // int8 / BIGINT（含 COUNT(*)）
pg.types.setTypeParser(1700, parsePgNumber); // numeric

function serializeError(error) {
  return {
    message: error instanceof Error ? error.message : String(error),
    code: error && typeof error === 'object' ? error.code : undefined,
    constraint: error && typeof error === 'object' ? error.constraint : undefined,
    detail: error && typeof error === 'object' ? error.detail : undefined,
  };
}

async function run(op, payload) {
  switch (op) {
    case 'connect': {
      client = new pg.Client({ connectionString: payload.connectionString });
      await client.connect();
      return true;
    }
    case 'query': {
      const result = await client.query(payload.sql, payload.params ?? []);
      return { rows: result.rows, rowCount: result.rowCount ?? 0, command: result.command };
    }
    case 'begin':
      await client.query('BEGIN');
      inTransaction = true;
      return true;
    case 'commit':
      await client.query('COMMIT');
      inTransaction = false;
      return true;
    case 'rollback':
      await client.query('ROLLBACK');
      inTransaction = false;
      return true;
    case 'savepoint':
      await client.query(`SAVEPOINT ${payload.name}`);
      return true;
    case 'releaseSavepoint':
      await client.query(`RELEASE SAVEPOINT ${payload.name}`);
      return true;
    case 'rollbackToSavepoint':
      await client.query(`ROLLBACK TO SAVEPOINT ${payload.name}`);
      return true;
    case 'close':
      if (client) await client.end();
      client = null;
      inTransaction = false;
      return true;
    default:
      throw new Error(`unknown pg bridge op: ${op}`);
  }
}

/** 无论主线程为何放弃（崩溃/超时/端口关闭），都断开连接，让 PostgreSQL 回滚未提交事务。 */
async function abortConnection() {
  const active = client;
  client = null;
  inTransaction = false;
  if (!active) return;
  try { await active.end() } catch { try { active.connection?.stream?.destroy() } catch { /* ignore */ } }
}

port.on('message', (message) => {
  // 单连接串行：上一条没结束前不执行下一条。
  queue = queue.then(async () => {
    let reply;
    try {
      reply = { ok: true, result: await run(message.op, message.payload ?? {}) };
    } catch (error) {
      reply = { ok: false, error: serializeError(error) };
    }
    try {
      port.postMessage(reply);
    } catch {
      await abortConnection();
      return;
    }
    Atomics.add(flag, 0, 1);
    Atomics.notify(flag, 0);
  });
});

port.on('close', () => { void abortConnection() });

// 主线程在 Atomics.wait 中阻塞时收不到 worker 的 'exit' 事件，只能靠共享标记感知死亡。
// 这里在 worker 自身进程退出（process.exit / 未捕获异常都会触发 'exit'）时写入 DEAD 标记并 notify。
const DEAD_FLAG = -1;
process.on('exit', () => {
  try {
    Atomics.store(flag, 0, DEAD_FLAG);
    Atomics.notify(flag, 0);
  } catch { /* ignore */ }
});

port.start();
if (parentPort) parentPort.unref();
export { inTransaction };
