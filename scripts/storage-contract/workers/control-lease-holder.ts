/** B0 合同 CTL-WR-02/03 子进程：带单一写者租约打开库、打印一行 HELD 后存活，
 *  收到 stdin 的 exit（或 stdin 关闭）即释放租约退出。全部合成数据。 */
import { PlatformStore } from '../../../packages/platform-control/src/store.ts';

const [mode, storePath] = process.argv.slice(2);
if (mode !== 'hold' || !storePath) {
  console.error('usage: tsx control-lease-holder.ts hold <store-path>');
  process.exit(2);
}
const store = new PlatformStore(storePath, { writerLease: true });
let exiting = false;
const exit = (): void => {
  if (exiting) return;
  exiting = true;
  store.close();
  process.exit(0);
};
console.log('HELD');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { if (String(chunk).includes('exit')) exit(); });
process.stdin.on('end', exit);
setTimeout(exit, 60_000).unref();
