#!/usr/bin/env node
// 文档收口（ENG-02，2026-12-09）：校验 docs/ 下历史架构文档的代际标注与现行入口链接，防止回退。
//
// 清单内每份文档必须满足（与前 12 行比对，标注紧跟第一个一级标题之后，通常落在前 4 行）：
//   1. 文件存在；
//   2. 含机器可查标注 `<!-- doc-generation: role=<role>; generation=<gen>; entry=clinical-doc/… -->`；
//   3. 含指向三个 clinical-doc 入口文件（架构核心设计、详细需求说明书、详细开发计划，均为 2.2 开发定稿）的链接。
// 另校验：三个入口文件存在且架构文档第 5 行含「2.2」；docs/README.md 含三个入口文件的链接。
//
// 用法：
//   node scripts/verify-doc-generations.mjs            # 校验仓库 docs/ 工作区，逐项打印 PASS/FAIL
//   node scripts/verify-doc-generations.mjs --selftest # 在临时目录构造最小夹具，自测全部检查函数
//
// 退出码：0=通过；1=有不符合项（或自测断言失败）；2=用法错误。
// 数据边界：只读 docs/ 与 os.tmpdir() 下的自建夹具；不读 .runtime、不执行任何 git 写操作。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ENTRY_REL = 'clinical-doc/01-系统架构设计.md';
export const ENTRY_LINKS = [
  'clinical-doc/01-系统架构设计.md',
  'clinical-doc/02-详细需求说明书.md',
  'clinical-doc/03-详细开发计划.md',
];
export const HEADER_LINES = 12;
const ARCH_VERSION_LINE = 5; // 1 计数：架构文档第 5 行须含「2.2」

// 与 docs/README.md「历史架构文档（已加代际标注）」一节保持同一份清单：文件、role、generation。
export const DOC_LIST = [
  // 第 1 代（2026-11-08 至 11-11）
  { file: 'ENTERPRISE-PLATFORM-ARCHITECTURE.md', generation: '1', role: 'superseded' },
  { file: 'ENTERPRISE-PLATFORM-ARCHITECTURE-REVIEW.md', generation: '1', role: 'superseded' },
  { file: 'ENTERPRISE-MULTI-PLUGIN-ARCHITECTURE.md', generation: '1', role: 'superseded' },
  { file: 'ENTERPRISE-MULTI-PLUGIN-ARCHITECTURE-REVIEW.md', generation: '1', role: 'superseded' },
  { file: 'ENTERPRISE-WORKBENCH-PLUGIN-ARCHITECTURE.md', generation: '1', role: 'superseded' },
  { file: 'ENTERPRISE-WORKBENCH-UX-SOLUTION.md', generation: '1', role: 'superseded' },
  { file: 'ENTERPRISE-KNOWLEDGE-ARCHITECTURE.md', generation: '1', role: 'superseded' },
  { file: 'DSH-CLINICAL-ARCHITECTURE.md', generation: '1', role: 'superseded' },
  { file: 'CLINICAL-WORKBENCH-SOLUTION.md', generation: '1', role: 'superseded' },
  // 第 2 代（2026-11-17 至 11-25）
  { file: 'DSH-PLATFORM-TARGET-ARCHITECTURE.md', generation: '2', role: 'superseded' },
  { file: 'DSH-PLATFORM-HARNESS-DESIGN-INTENT.md', generation: '2', role: 'superseded' },
  { file: 'DSH-PLATFORM-SECURITY-DATA-AND-CLINICAL-GOVERNANCE.md', generation: '2', role: 'superseded' },
  { file: 'ENTERPRISE-DSH-PLATFORM-ARCHITECTURE-SET.md', generation: '2', role: 'superseded' },
  { file: 'ENTERPRISE-DSH-PLATFORM-ARCHITECTURE-SET-REVIEW.md', generation: '2', role: 'superseded' },
  { file: 'WORKBENCH-SINGLE-SIDEBAR-ARCHITECTURE.md', generation: '2', role: 'superseded' },
  { file: 'WORKBENCH-CHAT-FIRST-REFACTOR-DESIGN.md', generation: '2', role: 'superseded' },
  // 第 3 代（2026-11-26）
  { file: 'DSH-CLINICAL-PLATFORM-ARCHITECTURE-DESIGN-2026-11-26.md', generation: '3', role: 'superseded' },
  // 第 4 代（2026-12-02 至 12-08）
  { file: 'DVP-KNOWLEDGE-TRANSFER-ARCHITECTURE.md', generation: '4', role: 'specialized-input' },
  { file: 'AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md', generation: '4', role: 'superseded' },
  { file: 'DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md', generation: '4', role: 'superseded' },
  { file: 'DSH-AGENT-PLATFORM-REQUIREMENTS-20261208.md', generation: '4', role: 'superseded' },
  // 插件专项
  { file: 'DM-VIZ-PLUGIN-DESIGN.md', generation: 'plugin', role: 'specialized-input' },
  { file: 'DM-PARTICIPANTS-PLUGIN-DESIGN.md', generation: 'plugin', role: 'specialized-input' },
  { file: 'LOCAL-CLINICAL-DEID-ARCHITECTURE.md', generation: 'plugin', role: 'specialized-input' },
];

const defaultReadText = (path) => readFileSync(path, 'utf8');

/** 清单条目应有的标注注释原文。 */
export function expectedAnnotation(role, generation) {
  return `<!-- doc-generation: role=${role}; generation=${generation}; entry=${ENTRY_REL} -->`;
}

/** ②③：头部文本（前 HEADER_LINES 行）须含标注注释与三个入口链接。 */
export function checkHeaderAnnotation(headerText, role, generation) {
  const problems = [];
  const annotation = expectedAnnotation(role, generation);
  if (!headerText.includes(annotation)) problems.push(`缺少标注 ${annotation}`);
  const missingLinks = ENTRY_LINKS.filter((link) => !headerText.includes(link));
  if (missingLinks.length) problems.push(`缺少入口链接：${missingLinks.join('、')}`);
  return { ok: problems.length === 0, problems };
}

/** ①②③：单份清单文档——文件存在 + 头部标注与链接。 */
export function checkDocItem(docsRoot, item, { exists = existsSync, readText = defaultReadText } = {}) {
  const path = join(docsRoot, item.file);
  if (!exists(path)) return { ok: false, problems: ['文件不存在'] };
  const header = readText(path).split('\n').slice(0, HEADER_LINES).join('\n');
  return checkHeaderAnnotation(header, item.role, item.generation);
}

/** ④：三个入口文件存在，且架构文档第 ARCH_VERSION_LINE 行含「2.2」。 */
export function checkEntryDocs(docsRoot, { exists = existsSync, readText = defaultReadText } = {}) {
  const problems = [];
  for (const rel of ENTRY_LINKS) {
    if (!exists(join(docsRoot, rel))) problems.push(`入口文件缺失：${rel}`);
  }
  const archPath = join(docsRoot, ENTRY_REL);
  if (exists(archPath)) {
    const line = readText(archPath).split('\n')[ARCH_VERSION_LINE - 1] ?? '';
    if (!line.includes('2.2')) problems.push(`架构文档第 ${ARCH_VERSION_LINE} 行不含「2.2」`);
  }
  return { ok: problems.length === 0, problems };
}

/** ⑤：docs/README.md 须含三个入口文件的链接。 */
export function checkReadmeLinks(readmeText) {
  const missing = ENTRY_LINKS.filter((link) => !readmeText.includes(link));
  return { ok: missing.length === 0, problems: missing.length ? [`docs/README.md 缺少入口链接：${missing.join('、')}`] : [] };
}

/** 聚合校验：逐项清单 + 入口文件 + README 链接。 */
export function verifyDocGenerations(docsRoot, { exists = existsSync, readText = defaultReadText } = {}) {
  const results = DOC_LIST.map((item) => ({ item, ...checkDocItem(docsRoot, item, { exists, readText }) }));
  const entry = checkEntryDocs(docsRoot, { exists, readText });
  const readmePath = join(docsRoot, 'README.md');
  const readme = exists(readmePath)
    ? checkReadmeLinks(readText(readmePath))
    : { ok: false, problems: ['docs/README.md 不存在'] };
  const ok = results.every((result) => result.ok) && entry.ok && readme.ok;
  return { ok, results, entry, readme };
}

function runDefault(docsRoot) {
  const { ok, results, entry, readme } = verifyDocGenerations(docsRoot);
  for (const result of results) {
    const label = `docs/${result.item.file}`;
    console.log(`${result.ok ? 'PASS' : 'FAIL'} ${label}${result.ok ? '' : `：${result.problems.join('；')}`}`);
  }
  console.log(`${entry.ok ? 'PASS' : 'FAIL'} 入口文件：${ENTRY_LINKS.join('、')}（架构文档第 ${ARCH_VERSION_LINE} 行含「2.2」）${entry.ok ? '' : `：${entry.problems.join('；')}`}`);
  console.log(`${readme.ok ? 'PASS' : 'FAIL'} docs/README.md 入口链接${readme.ok ? '' : `：${readme.problems.join('；')}`}`);
  const passed = results.filter((result) => result.ok).length;
  console.log(`清单 ${results.length} 项：PASS ${passed}，FAIL ${results.length - passed}。`);
  return ok ? 0 : 1;
}

/** --selftest：在临时目录构造最小夹具，断言各检查函数对合规/不合规输入分别给出通过/失败。 */
function selfTest() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-doc-gen-selftest-'));
  try {
    const failures = [];
    const assert = (condition, message) => {
      if (!condition) failures.push(message);
    };
    const write = (relativePath, content) => {
      const target = join(root, relativePath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    };
    const headerWith = (role, generation, { withAnnotation = true, withLinks = true } = {}) =>
      [
        '# 标题',
        '',
        withLinks ? `> 引用块 ${ENTRY_LINKS.join(' ')}` : '> 引用块（无链接）',
        withAnnotation ? expectedAnnotation(role, generation) : '<!-- 无标注 -->',
      ].join('\n');

    // 单文档头部检查：合规 / 缺标注 / role 不符 / 缺入口链接
    assert(checkHeaderAnnotation(headerWith('superseded', '1'), 'superseded', '1').ok, '合规头部应通过');
    const missingAnnotation = checkHeaderAnnotation(headerWith('superseded', '1', { withAnnotation: false }), 'superseded', '1');
    assert(!missingAnnotation.ok && missingAnnotation.problems.some((p) => p.includes('缺少标注')), '缺标注应失败并提示缺少标注');
    assert(!checkHeaderAnnotation(headerWith('superseded', '1'), 'specialized-input', '1').ok, 'role 不符应失败');
    const missingLinks = checkHeaderAnnotation(headerWith('superseded', '1', { withLinks: false }), 'superseded', '1');
    assert(!missingLinks.ok && missingLinks.problems.some((p) => p.includes('缺少入口链接')), '缺入口链接应失败并提示缺少入口链接');

    // 入口文件检查：齐全 / 缺文件 / 架构文档第 5 行缺「2.2」
    const writeEntries = (name, versionLine) => {
      const bodies = {
        [ENTRY_LINKS[0]]: `# 架构\n\n随包索引\n\n${versionLine}\n`,
        [ENTRY_LINKS[1]]: '# 需求\n\n行\n',
        [ENTRY_LINKS[2]]: '# 计划\n\n行\n',
      };
      for (const [rel, body] of Object.entries(bodies)) write(join(name, rel), body);
    };
    writeEntries('docs-full', '2.2 开发定稿');
    assert(checkEntryDocs(join(root, 'docs-full')).ok, '入口文件齐全且第 5 行含 2.2 应通过');
    writeEntries('docs-missing', '2.2 开发定稿');
    rmSync(join(root, 'docs-missing', ENTRY_LINKS[1]));
    const missingEntry = checkEntryDocs(join(root, 'docs-missing'));
    assert(!missingEntry.ok && missingEntry.problems.some((p) => p.includes('入口文件缺失')), '缺入口文件应失败并提示入口文件缺失');
    writeEntries('docs-wrong-version', '1.0 定稿');
    const wrongVersion = checkEntryDocs(join(root, 'docs-wrong-version'));
    assert(!wrongVersion.ok && wrongVersion.problems.some((p) => p.includes('2.2')), '架构文档第 5 行缺 2.2 应失败');

    // README 链接检查
    assert(checkReadmeLinks(`见 [架构](${ENTRY_LINKS[0]})、[需求](${ENTRY_LINKS[1]})、[计划](${ENTRY_LINKS[2]})`).ok, 'README 含三个入口链接应通过');
    assert(!checkReadmeLinks(`见 [架构](${ENTRY_LINKS[0]})`).ok, 'README 缺入口链接应失败');

    // 聚合校验：完整夹具应通过；抽掉一份文档的标注应失败
    writeEntries('docs-good', '2.2 开发定稿');
    for (const item of DOC_LIST) write(join('docs-good', item.file), `${headerWith(item.role, item.generation)}\n`);
    write(join('docs-good', 'README.md'), `导航 ${ENTRY_LINKS.join(' ')}`);
    assert(verifyDocGenerations(join(root, 'docs-good')).ok, '完整合规夹具应整体通过');
    writeEntries('docs-bad', '2.2 开发定稿');
    for (const item of DOC_LIST) write(join('docs-bad', item.file), `${headerWith(item.role, item.generation)}\n`);
    write(join('docs-bad', 'WORKBENCH-CHAT-FIRST-REFACTOR-DESIGN.md'), `${headerWith('superseded', '2', { withAnnotation: false })}\n`);
    write(join('docs-bad', 'README.md'), `导航 ${ENTRY_LINKS.join(' ')}`);
    const bad = verifyDocGenerations(join(root, 'docs-bad'));
    assert(!bad.ok, '缺标注夹具应整体失败');
    const badFile = bad.results.find((result) => result.item.file === 'WORKBENCH-CHAT-FIRST-REFACTOR-DESIGN.md');
    assert(badFile && !badFile.ok, '缺标注的那一份应 FAIL');

    if (failures.length) {
      console.error(`SELFTEST FAILED:\n- ${failures.join('\n- ')}`);
      return 1;
    }
    console.log('SELFTEST PASS');
    return 0;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const args = process.argv.slice(2);
  if (args.includes('--selftest') && args.length === 1) process.exitCode = selfTest();
  else if (args.length === 0) process.exitCode = runDefault(resolve(import.meta.dirname, '..', 'docs'));
  else {
    console.error('用法: node scripts/verify-doc-generations.mjs [--selftest]\n退出码: 0=通过, 1=有不符合项, 2=用法错误');
    process.exitCode = 2;
  }
}
