// dsh-delivery 派工 CLI：stdin 读 JSON → flow.evaluate 调度 → stdout 写 JSON。
// 仅做解析接线；错误输出一律为固定分类提示，不携带原始输入、error.message 或堆栈。
import { evaluate } from './flow.mjs';
import process from 'node:process';

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  raw += chunk;
});
process.stdin.on('error', () => {
  process.stderr.write('dispatch: stdin 读取失败\n');
  process.exit(1);
});
process.stdin.on('end', () => {
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stderr.write('dispatch: stdin 不是合法 JSON\n');
    process.exit(1);
    return;
  }
  try {
    process.stdout.write(`${JSON.stringify(evaluate(input))}\n`);
  } catch {
    process.stderr.write('dispatch: 输入未通过调度校验\n');
    process.exit(1);
  }
});
