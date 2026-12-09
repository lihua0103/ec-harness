#!/usr/bin/env node
// H00-02 · 候选输入冻结报告的可复算生成与复核（REG-09）。
//
// 此前 docs/H00-02-FREEZE-REPORT-20261204.md 是一次手写快照：工作树继续变化后报告即过期
// （复核时 89 条 vs 实际 200+ 条），而 H00-02 的验收只检查文档里有没有某个 HEAD 字符串。
//
// 本脚本把报告变成「同一输入必得同一输出」的派生物：
//   node scripts/freeze-input-report.mjs            # 由当前 git status 重新生成报告
//   node scripts/freeze-input-report.mjs --verify   # 重新计算并与已存报告比对，不一致非零退出
//
// 归属规则复用 scripts/atomic-commit-groups.cjs 的分组（单一事实来源）；`.claude/` 条目单列为
// 用户规则/技能（计划外，不进入 RC 候选）；落不进任何组的条目进入「未归属排除清单」——
// 清单非空时 --verify 仍通过（如实记录），但 H04-02 的原子分组门禁会因 unassigned>0 失败。
//
// 数据边界：只读 git 状态与各包 package.json；不读文件正文、不读 .runtime、不执行任何 git 写操作。

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { GROUPS, groupOf, gitStatus } = require('./atomic-commit-groups.cjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORT = path.join(ROOT, 'docs', 'H00-02-FREEZE-REPORT-20261204.md');
const UPSTREAM = 'upstream/deepseek-harness-git';
const VERSIONED = [
  'packages/platform-control', 'packages/platform-knowledge', 'packages/platform-workbench', 'packages/platform-identity',
  'packages/platform-runtime', 'packages/platform-viz', 'packages/platform-workbook',
  'plugins/dm-dvp', 'plugins/dm-listing', 'plugins/dm-participants', 'plugins/dm-viz',
];

const MAINTAINER = {
  'G1-identity-runtime': ['控制面维护者', '身份/运行合同：绑定、退出屏障、Worker 隔离'],
  'G2-knowledge-migration': ['知识维护者', '知识迁移：schema、审计链与库外锚点、模板资产'],
  'G3-validation': ['知识维护者', '验证：可执行断言、独立 Validator、回执 CAS'],
  'G4-release': ['控制面 + 知识维护者', '发布：策略、阶段推进、缩减与撤回'],
  'G5-plugins-workbench': ['插件/工作台维护者', '受管消费、审核面、员工入口、可视化'],
  'G6-tests-config': ['平台维护者', '测试、夹具、门禁脚本与配置'],
  'G7-build-outputs': ['各包构建（不手工编辑）', 'lib 构建产物，由 build 重新生成'],
  'G8-docs-evidence': ['架构文档维护者', '文档与证据（无代码语义）'],
};

const git = (args, cwd = ROOT) => {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return run.status === 0 ? run.stdout : null;
};
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function upstreamFacts() {
  const checkout = path.join(ROOT, UPSTREAM);
  const head = git(['rev-parse', 'HEAD'], checkout);
  const status = git(['status', '--short'], checkout);
  const manifestPath = path.join(checkout, 'package.json');
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {};
  // 同级还有一份早期检出目录；它不是可用仓库时如实标注（不参与构建，待处置）。
  const sibling = path.join(ROOT, 'upstream', 'deepseek-harness');
  const siblingHead = existsSync(sibling) ? git(['rev-parse', 'HEAD'], sibling) : null;
  return {
    checkout: UPSTREAM,
    head: head?.trim() ?? null,
    version: manifest.version ?? null,
    packageName: manifest.name ?? null,
    dirtyEntries: status === null ? null : status.split('\n').filter(Boolean).length,
    siblingBrokenCheckout: existsSync(sibling) && siblingHead === null ? 'upstream/deepseek-harness' : null,
  };
}

function versions() {
  return VERSIONED
    .filter((dir) => existsSync(path.join(ROOT, dir, 'package.json')))
    .map((dir) => {
      const manifest = JSON.parse(readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8'));
      return `${path.basename(dir)} ${manifest.version}`;
    })
    .join(' · ');
}

function facts() {
  const entries = gitStatus();
  const lines = entries.map((entry) => `${entry.status.startsWith('?') ? '??' : entry.status} ${entry.file}`);
  const userOwned = [];
  const unassigned = [];
  const byGroup = new Map(GROUPS.map((group) => [group.id, []]));
  for (const entry of entries) {
    if (entry.file.startsWith('.claude/')) { userOwned.push(entry.file); continue; }
    const group = groupOf(entry.file);
    if (group) byGroup.get(group.id).push(entry.file);
    else unassigned.push(entry.file);
  }
  const head = git(['rev-parse', 'HEAD'])?.trim() ?? 'UNKNOWN';
  const lockfilesChanged = entries.map((entry) => entry.file).filter((file) => file.endsWith('pnpm-lock.yaml'));
  return {
    schema: 'dsh.h00-02.freeze-input/1',
    head,
    count: entries.length,
    modified: entries.filter((entry) => !entry.status.startsWith('?')).length,
    untracked: entries.filter((entry) => entry.status.startsWith('?')).length,
    statusDigest: sha256(lines.join('\n')),
    listing: lines,
    groups: GROUPS.map((group) => ({
      id: group.id,
      fileCount: byGroup.get(group.id).length,
      maintainer: MAINTAINER[group.id]?.[0] ?? group.title,
      note: MAINTAINER[group.id]?.[1] ?? '',
    })).filter((group) => group.fileCount > 0),
    userOwned,
    unassigned,
    lockfilesChanged,
    node: process.version,
    versions: versions(),
    upstream: upstreamFacts(),
  };
}

function render(f) {
  const out = [];
  out.push('# 候选输入冻结报告（H00-02）', '');
  out.push('日期：2026-12-04 · 执行：发布维护者');
  out.push('生成方式：`node scripts/freeze-input-report.mjs`（由 git 状态派生，不手写）；复核：`node scripts/freeze-input-report.mjs --verify`。');
  out.push('依据：[全量开发计划](ENTERPRISE-HARNESS-FULL-DEV-PLAN-2026-12-04.md) Phase 0 H00-02 / 出口 §0');
  out.push('阶段：**R0 候选输入冻结（工作树快照，随开发推进重新生成）；不动现用工作树；不删除用户改动；不新增未归属接口进入整合。**', '');
  out.push('## 1. 基线快照（命令式证据）', '');
  out.push('命令与输出（直接记录，不二次加工）：', '');
  out.push(`- \`git rev-parse HEAD\` → \`${f.head}\``);
  out.push(`- \`git status --porcelain=v1\`（共 ${f.count} 条：已跟踪变更 ${f.modified}，未跟踪 ${f.untracked}；全部逐条归属）：`, '');
  out.push('```');
  out.push(...f.listing);
  out.push('```', '');
  const up = f.upstream;
  out.push(`上游锁定：\`git -C ${up.checkout} rev-parse HEAD\` → \`${up.head ?? 'n/a'}\`（${up.packageName ?? 'n/a'} ${up.version ?? 'n/a'}）；`
    + `\`git -C ${up.checkout} status --short\` → ${up.dirtyEntries ?? 'n/a'} 条。`
    + (up.siblingBrokenCheckout ? ` 同级 \`${up.siblingBrokenCheckout}\` 为损坏检出（无 HEAD），不参与构建，待处置。` : ''), '');
  out.push('## 2. 逐变更归属', '', '| 区段 | 文件数 | 归属维护者 | 来源/说明 |', '|---|---:|---|---|');
  for (const group of f.groups) {
    out.push(`| ${group.id} ${group.note} | ${group.fileCount} | ${group.maintainer} | 原子提交组 ${group.id}（scripts/atomic-commit-groups.cjs） |`);
  }
  if (f.userOwned.length) out.push(`| \`.claude/\` 规则/技能（${f.userOwned.length}） | ${f.userOwned.length} | 用户规则 | 不纳入 RC 候选，不动 |`);
  if (f.unassigned.length) out.push(`| 未归属（落不进任何原子组） | ${f.unassigned.length} | 待发布维护者裁定 | 见 §3 |`);
  out.push('', `合计 ${f.count}（原子组 ${f.groups.reduce((sum, group) => sum + group.fileCount, 0)} + 用户规则/技能 ${f.userOwned.length} + 未归属 ${f.unassigned.length}）。与 \`git status --porcelain=v1\` 逐条一致。`, '');
  out.push('## 3. 未归属排除清单', '');
  if (f.unassigned.length === 0) {
    out.push('**空**：全部条目可归属至上表原子组或用户规则/技能（后者明确在计划外，不进入 RC 候选集）。如有在冻结后新增的未归属变更，由发布维护者在 H04-02 原子整合前排除，不得并入候选分支。', '');
  } else {
    out.push(`**非空（${f.unassigned.length} 条）**——H04-02 原子分组门禁将因 unassigned>0 失败，发布维护者须先裁定归属：`, '', '```');
    out.push(...f.unassigned);
    out.push('```', '');
  }
  out.push('## 4. 基线摘要', '', '| 字段 | 值 |', '|---|---|');
  out.push(`| 基线 commit | ${f.head} |`);
  out.push(`| 工作树条目 | ${f.count}（清单摘要 sha256 \`${f.statusDigest.slice(0, 16)}…\`，完整值见 §5） |`);
  out.push(`| Node 运行时 | ${f.node}（\`process.version\`） |`);
  out.push(`| 上游检出 | ${up.head ?? 'n/a'} · ${up.version ?? 'n/a'} · 脏条目 ${up.dirtyEntries ?? 'n/a'}${up.siblingBrokenCheckout ? ` · 另有损坏检出 ${up.siblingBrokenCheckout}` : ''} |`);
  out.push(`| 各包版本 | ${f.versions} |`);
  out.push(`| 锁文件 | ${f.lockfilesChanged.length ? `变更集中的锁文件：${f.lockfilesChanged.join('、')}` : '无锁文件在变更集中'} |`);
  out.push('| 环境与 profile | 不动：不改生产 profile、不改 deployment.json、不改 `.runtime` 活库 |');
  out.push('| `.runtime` profile | 不进入冻结制品：`upstream/…/profiles/*` 与 Worker profile 由 `scripts/setup-worker-profile.cjs` 在目标机重建；本报告不读取其内容 |');
  out.push('| 冻结结果 | 候选输入编号 H00-02；H04-02 原子整合基于此编号；首次 RC 以此为基线差异集 |', '');
  out.push('**不动现用工作树声明**：本票只记录、不清理、不回滚现有改动；各包维护者按 H04-02 将归属后的差异按原子提交组迁入候选分支。', '');
  out.push('## 5. 机器可复核块', '', '<!-- freeze-input:begin -->', '```json');
  const { listing: _listing, ...compact } = f;
  out.push(JSON.stringify(compact, null, 2));
  out.push('```', '<!-- freeze-input:end -->', '');
  return out.join('\n');
}

function extract(text) {
  const block = /<!-- freeze-input:begin -->\s*```json\s*([\s\S]*?)\s*```\s*<!-- freeze-input:end -->/.exec(text);
  if (!block) return null;
  try { return JSON.parse(block[1]); } catch { return null; }
}

function main() {
  const verify = process.argv.includes('--verify');
  const f = facts();
  if (verify) {
    if (!existsSync(REPORT)) { console.error('FREEZE_INPUT_REPORT_MISSING'); process.exit(2); }
    const storedText = readFileSync(REPORT, 'utf8');
    const stored = extract(storedText);
    if (!stored) { console.error('FREEZE_INPUT_REPORT_NO_MACHINE_BLOCK'); process.exit(2); }
    // §1 的代码围栏即当时的 git status 清单（与生成时的 listing 逐行同构）。
    const sectionStart = storedText.indexOf('## 1.');
    const fenceStart = storedText.indexOf('```\n', sectionStart);
    const fenceEnd = fenceStart >= 0 ? storedText.indexOf('\n```', fenceStart + 4) : -1;
    const storedListing = fenceStart >= 0 && fenceEnd > fenceStart
      ? storedText.slice(fenceStart + 4, fenceEnd).split('\n').filter(Boolean)
      : [];
    const problems = [];
    if (stored.head !== f.head) problems.push(`HEAD_CHANGED ${stored.head} -> ${f.head}`);
    if (stored.statusDigest !== f.statusDigest) {
      const before = new Set(storedListing);
      const now = new Set(f.listing);
      const added = [...now].filter((line) => !before.has(line));
      const removed = [...before].filter((line) => !now.has(line));
      problems.push(`LISTING_CHANGED ${stored.count} -> ${f.count} (+${added.length} / -${removed.length})`);
      for (const line of added.slice(0, 20)) problems.push(`  + ${line}`);
      for (const line of removed.slice(0, 20)) problems.push(`  - ${line}`);
    }
    if (JSON.stringify(stored.unassigned) !== JSON.stringify(f.unassigned)) problems.push('UNASSIGNED_CHANGED');
    if (JSON.stringify(stored.lockfilesChanged) !== JSON.stringify(f.lockfilesChanged)) problems.push('LOCKFILES_CHANGED');
    if (stored.upstream?.head !== f.upstream.head || stored.upstream?.dirtyEntries !== f.upstream.dirtyEntries) problems.push('UPSTREAM_CHANGED');
    console.log(JSON.stringify({ mode: 'verify', head: f.head, count: f.count, unassigned: f.unassigned.length, problems: problems.length }, null, 2));
    if (problems.length) {
      console.error('FREEZE_INPUT_REPORT_STALE:');
      for (const problem of problems) console.error(`- ${problem}`);
      process.exit(1);
    }
    console.log(f.unassigned.length ? 'FREEZE_INPUT_REPORT_VERIFIED (with unassigned entries — see §3)' : 'FREEZE_INPUT_REPORT_VERIFIED');
    return;
  }
  writeFileSync(REPORT, `${render(f)}\n`, 'utf8');
  console.log(JSON.stringify({ mode: 'generate', head: f.head, count: f.count, groups: f.groups.length, userOwned: f.userOwned.length, unassigned: f.unassigned.length, out: path.relative(ROOT, REPORT) }, null, 2));
  console.log('FREEZE_INPUT_REPORT_VERIFIED');
}

main();
