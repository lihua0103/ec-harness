// P1-P3 / FR-013：训练工作区清理与全新 Run 循环——轮次 ACCEPTED/INVALID 后，
// 工作区内当轮生成物（xlsx/ndjson/csv 链产物）移入按轮归档目录（不删除，按轮可回溯）；
// 工作区回到只含输入工件与受控模板的干净态；台账/判定报告/基线文件全部保留
// （台账目录在生成工作区外，H-03）。清理前后文件清单 diff 落台账（验收判据）。
// 纯 Node ES 模块零依赖；--selftest 全合成夹具自证；不读真实项目目录。
'use strict';
import { readdirSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, mkdtempSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { tmpdir } from 'node:os';

/** 生成物判定：按扩展名（.xlsx/.ndjson/.csv）+ 排除保留清单。不按内容猜（工具零判定）。 */
const GENERATED_EXTENSIONS = new Set(['.xlsx', '.ndjson', '.csv']);

function walk(dir, root = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, root, out);
    else out.push(relative(root, full).replaceAll('\\', '/'));
  }
  return out;
}

const isGenerated = (relPath, keepSet) => {
  const dot = relPath.lastIndexOf('.');
  return !keepSet.has(relPath) && dot >= 0 && GENERATED_EXTENSIONS.has(relPath.slice(dot).toLowerCase());
};

/** 保留集合：显式 keep 清单文件（工作区相对路径，# 注释）。输入工件/受控模板/README 一律列进 keep。 */
function loadKeepSet(workspace, keepFile) {
  const keep = new Set();
  if (keepFile) {
    for (const line of readFileSync(join(workspace, keepFile), 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) keep.add(trimmed.replaceAll('\\', '/'));
    }
  }
  return keep;
}

/** 清理主流程：生成物按原相对路径移入 archiveDir/<round>；返回前后清单与 diff；dry-run 不动文件。 */
export function cleanupWorkspace({ workspace, archiveDir, roundId, keepFile, dryRun = false }) {
  const pre = walk(workspace).sort();
  const keep = loadKeepSet(workspace, keepFile);
  const moved = pre.filter((p) => isGenerated(p, keep)).sort();
  const kept = pre.filter((p) => !moved.includes(p)).sort();
  if (!dryRun) {
    mkdirSync(archiveDir, { recursive: true });
    for (const rel of moved) {
      const to = join(archiveDir, rel);
      mkdirSync(dirname(to), { recursive: true });
      renameSync(join(workspace, rel), to);
    }
    // 清理标记：管理事实文件（自身属保留态，不进生成物口径）。
    writeFileSync(join(workspace, `.cleaned-${roundId}.json`), JSON.stringify({ roundId, archivedTo: archiveDir, moved: moved.length, at: new Date().toISOString() }, null, 2));
  }
  const post = (dryRun ? pre.filter((p) => !moved.includes(p)) : walk(workspace).map((p) => p.replaceAll('\\', '/'))).sort();
  const diff = {
    removedFromWorkspace: pre.filter((p) => !post.includes(p)).sort(),
    addedToWorkspace: post.filter((p) => !pre.includes(p)).sort(),
  };
  return { roundId, moved, kept, preManifest: pre, postManifest: post, diff };
}

/** 台账落盘：清理前后清单与 diff 写台账目录（H-03：生成工作区外）。 */
export function writeLedgerRecord(ledgerDir, record) {
  mkdirSync(ledgerDir, { recursive: true });
  const file = join(ledgerDir, `cleanup-${record.roundId}.json`);
  writeFileSync(file, JSON.stringify(record, null, 2));
  return file;
}

/** 全合成自证：夹具工作区 → 清理 → 断言保留/移出/归档/幂等/台账 diff。 */
export function selftest() {
  const root = mkdtempSync(join(tmpdir(), 'dvp-cleanup-selftest-'));
  try {
    const workspace = join(root, 'ws');
    const archive = join(root, 'archive');
    const ledgerDir = join(root, 'ledger');
    for (const rel of ['inputs/protocol.docx', 'template/mother.xlsx', 'out/dvp.xlsx', 'out/chain.ndjson', 'out/rules.csv', 'README.md']) {
      const full = join(workspace, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, rel);
    }
    writeFileSync(join(workspace, 'keep.txt'), '# 输入与受控模板保留\ninputs/protocol.docx\ntemplate/mother.xlsx\nREADME.md\n');
    const record = cleanupWorkspace({ workspace, archiveDir: join(archive, 'R2-synth'), roundId: 'R2-synth', keepFile: 'keep.txt' });
    const ok = (cond, msg) => { if (!cond) throw new Error(`SELFTEST FAIL: ${msg}`); };
    ok(record.moved.length === 3 && record.moved.includes('out/dvp.xlsx'), '生成物三件全部识别');
    ok(record.kept.includes('inputs/protocol.docx') && record.kept.includes('template/mother.xlsx'), '输入与受控模板保留');
    ok(record.diff.removedFromWorkspace.length === 3, 'diff 记录移出三件');
    ok(record.postManifest.includes('.cleaned-R2-synth.json'), '清理标记写入');
    ok(!record.postManifest.some((p) => p.startsWith('out/')), '工作区回到干净态（out/ 移空）');
    const archived = walk(join(archive, 'R2-synth'));
    ok(archived.includes('out/dvp.xlsx') && archived.includes('out/chain.ndjson') && archived.includes('out/rules.csv'), '归档按轮保留原相对路径');
    const ledgerFile = writeLedgerRecord(ledgerDir, record);
    const persisted = JSON.parse(readFileSync(ledgerFile, 'utf8'));
    ok(persisted.roundId === 'R2-synth' && persisted.diff.removedFromWorkspace.length === 3, '台账 diff 落盘可复核');
    const second = cleanupWorkspace({ workspace, archiveDir: join(archive, 'R3-synth'), roundId: 'R3-synth', keepFile: 'keep.txt' });
    ok(second.moved.length === 0, '二次清理幂等（全新 Run 循环干净态）');
    console.log('selftest 8/8 passed');
    return true;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── CLI ──────────────────────────────────────────────────────────
function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : undefined;
}
const hasFlag = (name) => process.argv.includes(`--${name}`);

if (hasFlag('selftest')) {
  selftest();
} else {
  const workspace = argValue('workspace');
  const roundId = argValue('round-id') ?? 'unspecified-round';
  if (!workspace) {
    console.error('用法：--workspace <dir> --archive-dir <dir> --ledger-dir <dir> --round-id <id> [--keep-file <rel>] [--dry-run] | --selftest');
    process.exit(2);
  }
  const archiveDir = argValue('archive-dir') ?? join(workspace, '..', 'archive', roundId);
  const record = cleanupWorkspace({ workspace, archiveDir, roundId, keepFile: argValue('keep-file'), dryRun: hasFlag('dry-run') });
  const ledgerDir = argValue('ledger-dir');
  if (ledgerDir) console.log('ledger:', writeLedgerRecord(ledgerDir, record));
  else console.log(JSON.stringify({ moved: record.moved.length, kept: record.kept.length, diff: record.diff.removedFromWorkspace.length }));
}
