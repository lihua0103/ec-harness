// 上游只读门禁入口：只做接线——读 pin，跑仅有的两条 git 观测命令，交给纯判定并按结论退出。
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeUpstreamState } from './lib/upstream-readonly.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pinPath = path.join(repoRoot, 'evidence', 'wp-01', 'upstream-pin.json');

// 对上游仅允许的两条观测命令：status --porcelain 与 rev-parse HEAD。
function observeUpstream(repositoryPath, gitArguments) {
  return spawnSync('git', ['-c', 'core.quotepath=off', '-C', repositoryPath, ...gitArguments], { encoding: 'utf8' });
}

function main() {
  const pin = JSON.parse(readFileSync(pinPath, 'utf8'));
  const repositoryPath = path.resolve(repoRoot, pin.repoPath);
  const porcelain = observeUpstream(repositoryPath, ['status', '--porcelain']);
  const head = observeUpstream(repositoryPath, ['rev-parse', 'HEAD']);
  if (porcelain.error !== undefined || head.error !== undefined || porcelain.status !== 0 || head.status !== 0) {
    console.error(`upstream read-only: FAIL — git 观测失败（status=${porcelain.status}，rev-parse=${head.status}）`);
    return 1;
  }
  const verdict = judgeUpstreamState({ porcelainText: porcelain.stdout, head: head.stdout.trim(), pinnedCommit: pin.commit });
  if (verdict.clean) {
    console.log(`upstream read-only: clean（${pin.repoPath} @ ${pin.commit}，版本 ${pin.version}）`);
    return 0;
  }
  for (const problem of verdict.problems) console.error(`upstream read-only: FAIL — ${problem}`);
  return 1;
}

process.exit(main());
