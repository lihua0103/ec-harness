#!/usr/bin/env node
/** EL-01 CLI：采集/写入/比对冻结运行证据（只读输入 JSON，写冻结包到隔离目录，不写生产库）。
 *  用法：
 *    node scripts/dvp-freeze-run.mjs --input <input.json> [--out <dir>]
 *    node scripts/dvp-freeze-run.mjs --compare <freeze.json> --compare <freeze.json>
 *  退出码：0 成功；2 FREEZE_INCOMPLETE/参数错误；1 比对不一致。 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildRunFreezeBinding,
  collectRunFreeze,
  compareRunFreeze,
  readRunFreeze,
  writeRunFreeze,
} from './lib/dvp-observation/run-freeze.mjs';
import { errorCodeOf } from './lib/dvp-learning-round/errors.mjs';

function parseArgs(argv) {
  const args = { inputs: [], compares: [], out: null };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--freeze-run') continue;
    if (token === '--input') args.inputs.push(argv[index += 1]);
    else if (token === '--compare') args.compares.push(argv[index += 1]);
    else if (token === '--out') args.out = argv[index += 1];
    else if (token === '--help' || token === '-h') args.help = true;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (args.inputs.length === 0 && args.compares.length !== 2)) {
    console.log('用法: node scripts/dvp-freeze-run.mjs --freeze-run --input <input.json> [--out <dir>] | --compare <a.json> --compare <b.json>');
    return 0;
  }
  try {
    if (args.compares.length === 2) {
      const left = readRunFreeze(resolve(args.compares[0]));
      const right = readRunFreeze(resolve(args.compares[1]));
      const verdict = compareRunFreeze(left, right);
      console.log(JSON.stringify(verdict));
      return verdict.same ? 0 : 1;
    }
    const input = JSON.parse(readFileSync(resolve(args.inputs[0]), 'utf8').replace(/^\uFEFF/, ''));
    // A9：CLI 与生成驱动同契约——显式要求可信绑定（tenantId/projectId/runId/roundId），缺项/非法拒绝，不补默认值。
    const binding = buildRunFreezeBinding(input?.binding);
    const freeze = collectRunFreeze(input, { binding });
    if (args.out) {
      const written = writeRunFreeze({ freeze, outDir: resolve(args.out) });
      console.log(JSON.stringify({ digest: written.digest, existed: written.existed, path: written.path }));
    } else {
      console.log(JSON.stringify({ digest: freeze.digest, nulls: freeze.nulls }));
    }
    return 0;
  } catch (error) {
    console.error(errorCodeOf(error));
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]).endsWith('dvp-freeze-run.mjs')) {
  process.exitCode = main();
}
