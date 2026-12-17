// 模型计量代理的 NDJSON 落盘：追加写，一行一条计量记录；进程退出前 close() 把缓冲刷盘，
// 保证 out 文件完整。
import { mkdirSync, createWriteStream } from 'node:fs';
import { dirname } from 'node:path';

// 契约：createNdjsonRecorder(filePath) 返回 { write(record), close(): Promise<void> }。
// write 把 record 序列化成一行 JSON 追加到文件（record 必须来自 buildMeterRecord 的白名单
// 字段，这里不做脱敏）；close 结束写入流，落盘完成后 resolve（重复调用安全）。
export function createNdjsonRecorder(filePath) {
  mkdirSync(dirname(filePath), { recursive: true });
  const stream = createWriteStream(filePath, { flags: 'a' });
  let closed = false;
  const write = (record) => {
    if (closed) return;
    stream.write(`${JSON.stringify(record)}\n`);
  };
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    return new Promise((resolve, reject) => {
      stream.end((err) => (err ? reject(err) : resolve()));
    });
  };
  return { write, close };
}
