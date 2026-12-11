// 重放记录：装配最终记录并落盘；对上游只做唯一允许的 git status --porcelain 观测，判定交给调用方。
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// 契约：readUpstreamPorcelain(upstreamRoot) 对上游执行唯一允许的观测命令
// `git -C <上游> -c core.quotepath=off status --porcelain`，返回 { ok, lines }：
// ok=false 表示 git 本身失败（必须按失败处理，不能当成干净），lines 是非空的 porcelain 行。
export function readUpstreamPorcelain(upstreamRoot) {
  const observed = spawnSync(
    'git',
    ['-C', upstreamRoot, '-c', 'core.quotepath=off', 'status', '--porcelain'],
    { encoding: 'utf8', timeout: 60_000, windowsHide: true },
  );
  const lines = (observed.stdout ?? '').split(/\r?\n/).filter((line) => line.trim() !== '');
  return { ok: observed.status === 0 && !observed.error, lines };
}

// 契约：buildRecord(results, meta) 把逐步结果与元信息装配成记录对象：
// { schemaVersion: 1, meta, steps: results, summary: { total, failed, skipped } }，summary 按 status 字段统计。
export function buildRecord(results, meta) {
  return {
    schemaVersion: 1,
    meta,
    steps: results,
    summary: {
      total: results.length,
      failed: results.filter((result) => result.status === 'failed').length,
      skipped: results.filter((result) => result.status === 'skipped').length,
    },
  };
}

// 契约：writeRecord(file, record) 以 UTF-8、2 空格缩进 JSON 落盘（自动创建父目录，结尾补换行），返回写入字节数。
export function writeRecord(file, record) {
  mkdirSync(dirname(file), { recursive: true });
  const body = `${JSON.stringify(record, null, 2)}\n`;
  writeFileSync(file, body, 'utf8');
  return Buffer.byteLength(body);
}
