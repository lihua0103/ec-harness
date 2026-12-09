// P1-P3 / FR-013：训练工作区清理与全新 Run 循环——轮次 ACCEPTED/INVALID 后，
// 工作区内当轮生成物（xlsx/ndjson/csv 链产物）移入按轮归档目录（不删除，按轮可回溯）；
// 工作区回到只含输入工件与受控模板的干净态；台账/判定报告/基线文件全部保留
// （台账目录在生成工作区外，H-03）。清理前后文件清单 diff 落台账（验收判据）。
// 缺陷 a（2026-12-03 用户定口径）：清理策略本身正确（轮末清空全部 AI 生成物，按「是否 AI 生成」
// 划线、不按固定目录数；真实项目资料目录保留），轮末序列补「归档」步骤——对比所需基准件
// （已交付 DVP 等）与差异集在清理前**复制**进台账目录（H-03），清理永不触碰台账目录。
// --close-round 一条命令跑完整轮末序列：归档基准件 → 清理生成物 → 双台账落盘。
// 纯 Node ES 模块零依赖；--selftest 全合成夹具自证；不读真实项目目录。
'use strict';
import { readdirSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, mkdtempSync, copyFileSync, statSync, existsSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { createHash } from 'node:crypto';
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

/** 缺陷 a：轮末归档——对比所需基准件（已交付 DVP、本轮差异集等）在清理前**复制**进台账目录
 *  （H-03：生成工作区外）。复制不移动：工作区里的原件留给清理器按其口径处置，台账副本保证
 *  下一轮（Fresh 类零知识轮）随时能对基准比较。baselines 为工作区相对路径清单；缺失即失败
 *  （基准件不齐不允许清空——宁可停轮，不可丢基准）。副本 sha256 落 baseline 清单台账。 */
export function archiveBaselines({ workspace, ledgerDir, roundId, baselines, dryRun = false }) {
  const list = Array.isArray(baselines) ? baselines : [];
  if (!list.length) throw new Error('ARCHIVE_BASELINES_EMPTY：轮末归档必须显式列出基准件（无基准件也要显式传 [] 以外的说明——缺省不给空默认）');
  const missing = list.filter((rel) => !statSyncSafe(join(workspace, rel)));
  if (missing.length) throw new Error(`ARCHIVE_BASELINE_MISSING:${missing.join(',')}`);
  const targetDir = join(ledgerDir, `baseline-${roundId}`);
  const entries = [];
  if (!dryRun) {
    mkdirSync(targetDir, { recursive: true });
    for (const rel of list) {
      const from = join(workspace, rel);
      const to = join(targetDir, rel);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
      const bytes = readFileSync(to);
      entries.push({
        path: rel.replaceAll('\\', '/'),
        sha256: createHash('sha256').update(bytes).digest('hex'),
        bytes: bytes.length,
      });
    }
  } else {
    for (const rel of list) {
      const bytes = readFileSync(join(workspace, rel));
      entries.push({ path: rel.replaceAll('\\', '/'), sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
    }
  }
  const record = { roundId, archivedTo: targetDir, entries, at: new Date().toISOString() };
  let manifestFile;
  if (!dryRun) {
    manifestFile = join(ledgerDir, `baseline-${roundId}.json`);
    writeFileSync(manifestFile, JSON.stringify(record, null, 2));
  }
  return { ...record, manifestFile };
}

function statSyncSafe(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** 轮末关闭序列（缺陷 a 定稿口径）：归档基准件进台账 → 清理生成物 → 双台账落盘。
 *  顺序不可换：先归档后清理——归档失败（基准件缺失）时清理不执行，工作区保持原样。 */
export function closeRound({ workspace, archiveDir, ledgerDir, roundId, keepFile, baselines, dryRun = false }) {
  const archived = archiveBaselines({ workspace, ledgerDir, roundId, baselines, dryRun });
  const cleaned = cleanupWorkspace({ workspace, archiveDir, roundId, keepFile, dryRun });
  let cleanupLedger;
  if (!dryRun) cleanupLedger = writeLedgerRecord(ledgerDir, cleaned);
  return { roundId, archived, cleaned, ...(cleanupLedger ? { cleanupLedger } : {}) };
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
    console.log('cleanup selftest 8/8 passed');
    return true;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** 缺陷 a 自证：轮末序列=归档进台账(H-03)→清理→双台账；基准件缺失时停轮不清理；归档副本逐字节一致。 */
export function selftestCloseRound() {
  const root = mkdtempSync(join(tmpdir(), 'dvp-close-selftest-'));
  try {
    const ok = (cond, msg) => { if (!cond) throw new Error(`SELFTEST FAIL: ${msg}`); };
    const workspace = join(root, 'ws');
    const archive = join(root, 'archive');
    const ledgerDir = join(root, 'ledger');
    for (const rel of ['inputs/protocol.docx', 'inputs/delivered-dvp.xlsx', 'diff/round-diff.json', 'out/dvp.xlsx', 'README.md']) {
      const full = join(workspace, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, `bytes-of-${rel}`);
    }
    writeFileSync(join(workspace, 'keep.txt'), 'inputs/protocol.docx\ninputs/delivered-dvp.xlsx\nREADME.md\n');
    const before = readFileSync(join(workspace, 'inputs/delivered-dvp.xlsx'));
    const result = closeRound({
      workspace, archiveDir: join(archive, 'R2'), ledgerDir, roundId: 'R2',
      keepFile: 'keep.txt', baselines: ['inputs/delivered-dvp.xlsx', 'diff/round-diff.json'],
    });
    // ① 归档副本在台账目录且逐字节一致，带 sha256 清单。
    const copied = readFileSync(join(ledgerDir, 'baseline-R2', 'inputs/delivered-dvp.xlsx'));
    ok(copied.equals(before), '基准件复制进台账且逐字节一致');
    ok(result.archived.entries.length === 2 && /^[a-f0-9]{64}$/.test(result.archived.entries[0].sha256), '归档清单带 sha256');
    const manifest = JSON.parse(readFileSync(join(ledgerDir, 'baseline-R2.json'), 'utf8'));
    ok(manifest.entries.some((e) => e.path === 'diff/round-diff.json'), '差异集随基准件归档');
    // ② 清理照常执行：生成物移出工作区、输入与 keep 保留（真实资料目录在 keep 清单里）。
    ok(result.cleaned.moved.includes('out/dvp.xlsx'), '归档后清理照常移出生成物');
    ok(result.cleaned.kept.includes('inputs/delivered-dvp.xlsx'), '真实项目基准目录保留在工作区（keep 划线）');
    // ③ 台账双落盘。
    ok(readFileSync(join(ledgerDir, 'cleanup-R2.json'), 'utf8').includes('"roundId": "R2"'), '清理台账落盘');
    // ④ 基准件缺失：停轮不清理（工作区保持原样）。
    let threw = false;
    try {
      closeRound({ workspace, archiveDir: join(archive, 'R3'), ledgerDir, roundId: 'R3', keepFile: 'keep.txt', baselines: ['inputs/absent.xlsx'] });
    } catch (error) {
      threw = String(error.message).startsWith('ARCHIVE_BASELINE_MISSING');
    }
    ok(threw, '基准件缺失显式报错');
    ok(!statSyncSafe(join(workspace, '.cleaned-R3.json')), '失败轮末不产生清理标记（清理未执行）');
    ok(existsSync(join(workspace, 'out')), 'R2 清理只移走生成物文件、out/ 目录保留为空目录（供下一轮写入）');
    // 用新夹具验证「失败不清理」：重建 out/ 后再跑失败归档，out/ 必须原样保留。
    writeFileSync(join(workspace, 'out', 'keepme.xlsx'), 'pending');
    try {
      closeRound({ workspace, archiveDir: join(archive, 'R4'), ledgerDir, roundId: 'R4', keepFile: 'keep.txt', baselines: ['inputs/absent.xlsx'] });
      ok(false, '缺失基准件必须拒绝');
    } catch { /* 预期 */ }
    ok(statSyncSafe(join(workspace, 'out/keepme.xlsx')), '归档失败时清理不执行（生成物原样保留）');
    console.log('close-round selftest passed');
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
const argValues = (name) => {
  const out = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === `--${name}` && process.argv[i + 1] !== undefined) out.push(process.argv[i + 1]);
  }
  return out;
};
const hasFlag = (name) => process.argv.includes(`--${name}`);

if (hasFlag('selftest')) {
  selftest();
  selftestCloseRound();
} else {
  const workspace = argValue('workspace');
  const roundId = argValue('round-id') ?? 'unspecified-round';
  if (!workspace) {
    console.error('用法：--workspace <dir> --archive-dir <dir> --ledger-dir <dir> --round-id <id> [--keep-file <rel>] [--dry-run]');
    console.error('     [--baseline <工作区相对路径>…（可重复）] [--close-round] | --selftest');
    console.error('  --close-round：轮末完整序列（缺陷 a）——归档基准件进台账(H-03) → 清理生成物 → 双台账落盘；');
    console.error('                  归档失败（基准件缺失）时清理不执行，工作区保持原样。');
    console.error('  不带 --close-round：仅清理（旧行为，兼容既有调用）。');
    process.exit(2);
  }
  const archiveDir = argValue('archive-dir') ?? join(workspace, '..', 'archive', roundId);
  const ledgerDir = argValue('ledger-dir');
  const dryRun = hasFlag('dry-run');
  if (hasFlag('close-round')) {
    if (!ledgerDir) {
      console.error('--close-round 需要 --ledger-dir（台账目录 H-03：生成工作区外）');
      process.exit(2);
    }
    const baselines = argValues('baseline');
    const result = closeRound({ workspace, archiveDir, ledgerDir, roundId, keepFile: argValue('keep-file'), baselines, dryRun });
    console.log(JSON.stringify({
      roundId,
      archived: { count: result.archived.entries.length, to: result.archived.archivedTo },
      moved: result.cleaned.moved.length,
      kept: result.cleaned.kept.length,
      removedFromWorkspace: result.cleaned.diff.removedFromWorkspace.length,
    }, null, 2));
  } else {
    const record = cleanupWorkspace({ workspace, archiveDir, roundId, keepFile: argValue('keep-file'), dryRun });
    if (ledgerDir) console.log('ledger:', writeLedgerRecord(ledgerDir, record));
    else console.log(JSON.stringify({ moved: record.moved.length, kept: record.kept.length, diff: record.diff.removedFromWorkspace.length }));
  }
}
