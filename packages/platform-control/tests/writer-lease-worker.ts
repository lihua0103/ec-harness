/** Helper process for tests/writer-lease.test.ts: opens the store with the single-writer lease
 *  held, prints HELD once, and stays alive until stdin closes or receives "exit". Not part of
 *  the production bundle. */
import { PlatformStore } from '../src/store.js';

const mode = process.argv[2];
const storePath = process.argv[3];

if (mode !== 'hold' || !storePath) {
  console.error('usage: tsx tests/writer-lease-worker.ts hold <store-path>');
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
setTimeout(exit, 60000).unref();
