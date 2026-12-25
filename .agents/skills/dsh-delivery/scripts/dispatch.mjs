// dsh-delivery 派工 CLI：stdin 读 JSON → flow.evaluate / team.drive 调度 → stdout 写 JSON。
// 仅做解析接线；错误输出一律为固定分类提示，不携带原始输入、error.message 或堆栈。
import { evaluate } from './flow.mjs';
import { drive } from './team.mjs';
import process from 'node:process';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--team')) {
  process.stderr.write('dispatch: 参数非法\n');
  process.exit(1);
}
const useTeam = args.length === 1;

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
    const result = useTeam ? drive(input) : evaluate(input);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stderr.write('dispatch: 输入未通过调度校验\n');
    process.exit(1);
  }
});
