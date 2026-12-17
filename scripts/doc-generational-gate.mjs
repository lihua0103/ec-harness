#!/usr/bin/env node
// 文档代际门禁（ENG-02，2026-12-15）：架构文档单一入口（clinical-doc/01-系统架构设计.md，
// 2.2 开发定稿）收口后，被取代的旧架构文档必须在登记表内且正文带机器可查的代际标注行
// 与指向现行入口的中文说明行，防止旧文档回退为架构入口。
//
// 登记表 scripts/doc-generational-registry.json 显式维护（保守圈定：只收明确被现行架构
// 取代的 docs/ 顶层架构类文档；专项设计文档「范围内继续有效」，不入表）。与
// docs/README.md「历史架构文档（已加代际标注）」节、scripts/verify-doc-generations.mjs
// DOC_LIST 的 role=superseded 子集保持同一份事实：新增取代关系时三处同步。
//
// 约定标注格式（登记表内每份文档正文前部）：
//   <!-- 代际：<G代次>；已由 <现行入口文件名> 取代；现行入口：<相对路径> -->
//   同时标题下第一段有等价中文说明行（含「代际」与现行入口相对路径）。
//
// 用法：
//   node scripts/doc-generational-gate.mjs            # check：逐份校验，人读输出
//   node scripts/doc-generational-gate.mjs check      # 同上
//   node scripts/doc-generational-gate.mjs --json     # check 的 JSON 输出（校验结果）
//   node scripts/doc-generational-gate.mjs apply      # 给登记文档补齐缺失标注（幂等，落盘）
//
// 退出码：0=通过；1=登记表缺失/无效或登记文档缺标注/缺指向；2=用法错误。
// 数据边界：只读 scripts/ 登记表与 docs/ 顶层登记文档；不读临床数据、不执行任何 git 写操作。

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REGISTRY_REL = 'scripts/doc-generational-registry.json';
export const REGISTRY_SCHEMA = 'dsh.doc-generational-registry/1';
export const DOCS_ROOT_REL = 'docs';
export const ENTRY_REL = 'clinical-doc/01-系统架构设计.md';
export const ENTRY_NAME = '01-系统架构设计.md';
export const HEADER_LINES = 12; // 与 verify-doc-generations.mjs 一致：标注须落在正文前部
const GENERATION_PATTERN = /^G\d+$/;

const defaultReadText = (file) => readFileSync(file, 'utf8');
const defaultWriteText = (file, text) => writeFileSync(file, text);

/** 登记条目应有的机器代际标注行原文。 */
export function expectedAnnotation(generation) {
  return `<!-- 代际：${generation}；已由 ${ENTRY_NAME} 取代；现行入口：${ENTRY_REL} -->`;
}

/** 中文说明行（apply 兜底）：与既有 20 份文档的标题下说明行同款，链接文本对齐 2.2 开发定稿。 */
export function expectedChineseNote() {
  return `> **代际标注（ENG-02）**：本文是被现行架构取代的历史架构文档，只作专项输入与溯源，不再是架构入口；与现行架构冲突时以下列单一入口为准。现行架构单一入口：[DSH 知识 AI 智能体平台 · 架构核心设计（2.2 开发定稿）](${ENTRY_REL})，配套[详细需求说明书](clinical-doc/02-详细需求说明书.md)与[详细开发计划](clinical-doc/03-详细开发计划.md)。`;
}

/** 标题行（首个一级标题）的索引；找不到返回 -1。 */
const titleIndex = (lines) => lines.findIndex((line) => /^#\s/.test(line));

/** 标题之后第一个「可见」非空行的索引（HTML 注释不可见，跳过）；找不到返回 -1。 */
function visibleLineAfterTitle(lines) {
  for (let index = titleIndex(lines) + 1; index < lines.length; index += 1) {
    if (lines[index].trim() !== '' && !/^\s*<!--/.test(lines[index])) return index;
  }
  return -1;
}

const hasValidNote = (line) => Boolean(line) && line.includes('代际') && line.includes(ENTRY_REL);

/** 单份文档正文校验：前 HEADER_LINES 行内含约定机器标注，且标题下第一段是等价中文说明行。 */
export function checkDocText(text, { file, generation }) {
  const problems = [];
  const lines = text.split('\n');
  const annotation = expectedAnnotation(generation);
  if (!lines.slice(0, HEADER_LINES).join('\n').includes(annotation)) {
    problems.push(`前 ${HEADER_LINES} 行缺少代际标注 ${annotation}`);
  }
  if (titleIndex(lines) < 0) {
    problems.push('未找到一级标题，无法定位中文说明行');
  } else if (!hasValidNote(lines[visibleLineAfterTitle(lines)])) {
    problems.push(`标题下第一段缺少等价中文说明行（须含「代际」与现行入口 ${ENTRY_REL}）`);
  }
  return { ok: problems.length === 0, problems, file, generation };
}

/** 装载登记表：文件存在、JSON 有效、schema/结构合规；任何一层缺失都让门禁失败。 */
export function loadRegistry(root, { exists = existsSync, readText = defaultReadText } = {}) {
  const registryPath = join(root, REGISTRY_REL);
  if (!exists(registryPath)) {
    return { ok: false, registry: null, problems: [`登记表缺失：${REGISTRY_REL}（ENG-02 门禁无法运行；先建立登记表）`] };
  }
  let registry;
  try {
    registry = JSON.parse(readText(registryPath));
  } catch (error) {
    return { ok: false, registry: null, problems: [`登记表 JSON 无效（${error.message}）`] };
  }
  const problems = [];
  if (registry?.schema !== REGISTRY_SCHEMA) {
    problems.push(`登记表 schema 不符：${JSON.stringify(registry?.schema ?? null)}（期望 ${REGISTRY_SCHEMA}）`);
  }
  if (!Array.isArray(registry?.docs)) problems.push('登记表缺 docs 数组');
  else if (registry.docs.length === 0) problems.push('登记表 docs 为空：至少登记一份被取代文档');
  if (typeof registry?.entry?.file !== 'string' || typeof registry?.entry?.name !== 'string') {
    problems.push(`登记表 entry 须含 file/name（现行入口 ${ENTRY_REL}）`);
  }
  if (Array.isArray(registry?.docs)) {
    for (const [index, doc] of registry.docs.entries()) {
      if (typeof doc?.file !== 'string' || !doc.file) problems.push(`docs[${index}] 缺 file`);
      else if (typeof doc?.generation !== 'string' || !GENERATION_PATTERN.test(doc.generation)) {
        problems.push(`docs[${index}]（${doc.file}）缺合法 generation（形如 G1）`);
      }
    }
  }
  return { ok: problems.length === 0, registry, problems };
}

/** 聚合校验：登记表 + 现行入口存在性 + 逐份登记文档的标注与指向。 */
export function verifyRegistry(root, { exists = existsSync, readText = defaultReadText } = {}) {
  const { ok: registryOk, registry, problems } = loadRegistry(root, { exists, readText });
  const results = [];
  if (registryOk) {
    if (!exists(join(root, DOCS_ROOT_REL, ENTRY_REL))) problems.push(`现行入口缺失：${DOCS_ROOT_REL}/${ENTRY_REL}`);
    for (const doc of registry.docs) {
      const docPath = join(root, DOCS_ROOT_REL, doc.file);
      if (!exists(docPath)) results.push({ file: doc.file, generation: doc.generation, ok: false, problems: ['文件不存在'] });
      else results.push(checkDocText(readText(docPath), doc));
    }
  }
  const ok = registryOk && problems.length === 0 && results.every((result) => result.ok);
  return { ok, report: { ok, registry: REGISTRY_REL, entry: ENTRY_REL, checked: results.length, results, problems } };
}

/** 幂等补标注：缺机器注释时插到 doc-generation 锚之后（无锚则插到标题下说明行之后）；
 *  中文说明行也缺失时先补说明行。返回 { text, changed }。无标题的正文拒绝自动改写。 */
export function applyToDocText(text, generation) {
  const lines = text.split('\n');
  const annotation = expectedAnnotation(generation);
  const at = titleIndex(lines);
  if (at < 0) throw new Error('未找到一级标题，拒绝自动插入标注');
  let changed = false;
  const noteAt = visibleLineAfterTitle(lines);
  if (noteAt < 0 || !hasValidNote(lines[noteAt])) {
    lines.splice(noteAt < 0 ? at + 1 : noteAt, 0, expectedChineseNote());
    changed = true;
  }
  if (!lines.slice(0, HEADER_LINES).join('\n').includes(annotation)) {
    const anchorIndex = lines.findIndex((line) => line.startsWith('<!-- doc-generation: '));
    const insertAt = anchorIndex >= 0
      ? anchorIndex + 1
      : (noteAt >= 0 && hasValidNote(lines[noteAt]) ? noteAt + 1 : at + 2); // 无可见说明行锚时，说明行已补在 at+1，标注跟在其后
    lines.splice(insertAt, 0, annotation);
    changed = true;
  }
  return { text: lines.join('\n'), changed };
}

/** check：人读或 JSON 输出；退出码 0/1。 */
function runCheck(root, { json = false } = {}) {
  const { ok, report } = verifyRegistry(root);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const result of report.results) {
      console.log(`${result.ok ? 'PASS' : 'FAIL'} docs/${result.file}（${result.generation}）${result.ok ? '' : `：${result.problems.join('；')}`}`);
    }
    for (const problem of report.problems) console.error(`FAIL ${problem}`);
    const passed = report.results.filter((result) => result.ok).length;
    console.log(`登记 ${report.results.length} 份：PASS ${passed}，FAIL ${report.results.length - passed}。现行架构单一入口：${ENTRY_REL}。`);
  }
  return ok ? 0 : 1;
}

/** apply：给登记文档幂等补标注并落盘；退出码 0/1（有错误即 1）。 */
function runApply(root, { exists = existsSync, readText = defaultReadText, writeText = defaultWriteText } = {}) {
  const { ok, registry, problems } = loadRegistry(root, { exists, readText });
  if (!ok) {
    for (const problem of problems) console.error(`apply: ${problem}`);
    return 1;
  }
  let updated = 0;
  let unchanged = 0;
  let errors = 0;
  for (const doc of registry.docs) {
    const docPath = join(root, DOCS_ROOT_REL, doc.file);
    if (!exists(docPath)) {
      console.error(`apply: ERROR docs/${doc.file}（文件不存在）`);
      errors += 1;
      continue;
    }
    try {
      const { text, changed } = applyToDocText(readText(docPath), doc.generation);
      if (changed) {
        writeText(docPath, text);
        console.log(`apply: UPDATED docs/${doc.file}`);
        updated += 1;
      } else {
        console.log(`apply: unchanged docs/${doc.file}`);
        unchanged += 1;
      }
    } catch (error) {
      console.error(`apply: ERROR docs/${doc.file}（${error.message}）`);
      errors += 1;
    }
  }
  console.log(`apply 完成：更新 ${updated}，未变 ${unchanged}，错误 ${errors}。`);
  return errors > 0 ? 1 : 0;
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const positional = args.filter((arg) => arg !== '--json');
  const command = positional[0] ?? 'check';
  if (positional.length > 1 || (command !== 'check' && command !== 'apply') || (command === 'apply' && json)) {
    console.error('用法: node scripts/doc-generational-gate.mjs [check|apply] [--json]\n退出码: 0=通过, 1=登记表缺失/无效或缺标注缺指向, 2=用法错误');
    process.exitCode = 2;
  } else {
    process.exitCode = command === 'apply' ? runApply(ROOT) : runCheck(ROOT, { json });
  }
}
