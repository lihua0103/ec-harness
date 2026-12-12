#!/usr/bin/env node
/** NFR-10：界面新增文案多语言覆盖率校验。
 *
 *  以 i18n.ts 的 translationKeys()（zh-CN 文案键）为准，逐个核对 en-US 表是否有非空译文；
 *  缺任何一个即 exit 1。Node 24 可直接 import .ts（类型擦除），en-US 表按源码行解析，
 *  因为 COPY 未导出、t() 缺译时会回退 zh-CN，无法用回退值判定缺失。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = path.join(root, 'packages', 'platform-workbench', 'src', 'client', 'i18n.ts');

/** 取出 COPY 对象里 en-US 段的 key → 译文；每行都是 `'key': 'value',` 的扁平形状。 */
function readEnglishCopy(lines) {
  const copyStart = lines.findIndex((line) => line.includes('const COPY: Record<Locale'));
  if (copyStart < 0) throw new Error('i18n.ts: COPY declaration not found');
  const enStart = lines.findIndex((line, index) => index > copyStart && /^\s*'en-US': \{\s*$/.test(line));
  if (enStart < 0) throw new Error('i18n.ts: COPY en-US block not found');
  const entry = /^\s*(['"])(.+?)\1\s*:\s*(['"])(.*)\3\s*,?\s*$/;
  const english = new Map();
  for (const line of lines.slice(enStart + 1)) {
    if (/^\s*\},?\s*$/.test(line)) break;
    const match = entry.exec(line);
    if (match) english.set(match[2], match[4]);
  }
  return english;
}

const i18n = await import(pathToFileURL(sourcePath).href);
const keys = i18n.translationKeys();
const english = readEnglishCopy(readFileSync(sourcePath, 'utf8').split(/\r?\n/));

const missing = keys.filter((key) => !english.get(key)?.trim());
const extra = [...english.keys()].filter((key) => !keys.includes(key));
const covered = keys.length - missing.length;
const percent = keys.length === 0 ? 100 : (covered / keys.length) * 100;

console.log(`i18n coverage: ${covered}/${keys.length} keys (${percent.toFixed(2)}%)`);
if (missing.length > 0) {
  console.log('missing en-US translations:');
  for (const key of missing) console.log(`  - ${key}`);
}
if (extra.length > 0) console.log(`note: ${extra.length} en-US keys have no zh-CN source: ${extra.join(', ')}`);
if (missing.length > 0) process.exitCode = 1;
