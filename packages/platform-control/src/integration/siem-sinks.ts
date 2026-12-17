/** ENT-05 SIEM 出口的两种投递通道：NDJSON 文件追加与 HTTP POST。
 *
 *  出口只做「一行一投递」：文件出口追加一行并以换行结束，HTTP 出口一次 POST 一行。
 *  目标字符串就是连接器 approvedTargets 里的字面量：file: 开头是文件出口（file:// URL
 *  或 file:<绝对路径>），http(s): 开头是 HTTP 出口，其他 scheme 一律拒绝
 *  （INTEGRATION_SINK_UNSUPPORTED），不猜协议、不静默降级。
 *  文件目标的父目录必须已存在，出口不代建目录；HTTP 出口超时 5000 毫秒，非 2xx 抛错。
 */
import { appendFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlatformError } from '../registry.js';

/** SIEM 出口端口：send 投递一行（NDJSON 文本），close 释放底层资源（无缓冲通道为空操作）。 */
export interface SiemSink {
  kind: 'file' | 'http';
  send(line: string): Promise<void>;
  close(): Promise<void>;
}

/** HTTP 出口的可注入项：测试用它换掉全局 fetch，观察请求头与正文；生产不传即用全局 fetch。 */
export interface SiemSinkOptions {
  fetchImpl?: typeof fetch;
}

/** HTTP 出口单次 POST 的超时（毫秒）；对端挂起时不无限等待。 */
const HTTP_TIMEOUT_MS = 5000;

/** 把目标字符串解析成出口。输入：获准目标字面量、可选注入项；返回：SiemSink；
 *  未知 scheme 抛 PlatformError('INTEGRATION_SINK_UNSUPPORTED')；文件出口只读检查父目录，不建目录。 */
export function resolveSiemSink(target: string, options: SiemSinkOptions = {}): SiemSink {
  if (target.startsWith('file:')) {
    const path = target.startsWith('file://') ? fileURLToPath(target) : target.slice('file:'.length);
    const parent = dirname(path);
    let parentStat;
    try {
      parentStat = statSync(parent);
    } catch {
      throw new Error(`SIEM 文件出口的父目录不存在，出口不代建目录：${parent}`);
    }
    if (!parentStat.isDirectory()) throw new Error(`SIEM 文件出口的父目录不是目录：${parent}`);
    return {
      kind: 'file',
      send: async (line) => {
        await appendFile(path, `${line}\n`, 'utf8');
      },
      close: async () => {},
    };
  }
  if (target.startsWith('http://') || target.startsWith('https://')) {
    const post = options.fetchImpl ?? fetch;
    return {
      kind: 'http',
      send: async (line) => {
        const response = await post(target, {
          method: 'POST',
          headers: { 'content-type': 'application/x-ndjson' },
          body: line,
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
        // 读掉响应体好让连接复用；对端不回正文时按空处理。
        const detail = await response.text().catch(() => '');
        if (!response.ok) {
          throw new Error(`SIEM HTTP 出口返回非 2xx：${response.status}${detail ? ` ${detail.slice(0, 200)}` : ''}`);
        }
      },
      close: async () => {},
    };
  }
  throw new PlatformError('INTEGRATION_SINK_UNSUPPORTED', target);
}
