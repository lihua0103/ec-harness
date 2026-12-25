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
  let failed = null;
  // S-08：落盘流必须挂 error 监听——磁盘满/权限/目录被删等写失败原来会以未捕获的 'error'
  // 事件崩掉整个代理进程。这里降级为「停止记录 + stderr 显式告警」，转发不受影响；
  // 计量缺口通过 stderr 暴露，不静默吞掉。
  stream.on('error', (err) => {
    if (failed) return;
    failed = err;
    console.error(`[llm-metering-proxy] 计量落盘失败，已停止记录（转发不受影响）：${err?.code ?? ''} ${err?.message ?? err}`);
  });
  const write = (record) => {
    if (closed || failed) return;
    stream.write(`${JSON.stringify(record)}\n`);
  };
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    // 落盘流已失败（S-08）：不能再调 stream.end（destroyed 流会抛 ERR_STREAM_DESTROYED），
    // 以原始错误显式拒绝，不吞错。
    if (failed) return Promise.reject(failed);
    return new Promise((resolve, reject) => {
      stream.end((err) => (err ? reject(err) : resolve()));
    });
  };
  return { write, close };
}
