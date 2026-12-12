// NFR-10 界面文案多语言覆盖率：解析视图模型双语字典（view-model-strings.ts），
// 逐字典比对 zh / en 键集合，输出缺失键与覆盖率；覆盖率不足 100% 退出码 1。
// 只读解析，不依赖编译产物；解析失败（找不到字典或语言段）按错误处理，退出码 2。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(ROOT, 'packages/platform-workbench/src/view-models/view-model-strings.ts');

const DICT_PATTERN = /export const (\w+)\s*:\s*[^=]*=\s*\{([\s\S]*?)\n\};\n/g;
const KEY_LINE = /^ {4}(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*:/gm;

/** 取出一个语言段的键集合；段内每行只认 `key: value` 形式的键行。 */
function sectionKeys(body, lang) {
  const match = body.match(new RegExp(`\\b${lang}:\\s*\\{([\\s\\S]*?)\\n {2}\\},`));
  if (!match) return null;
  const keys = new Set();
  for (const line of match[1].matchAll(KEY_LINE)) keys.add(line[1] ?? line[2] ?? line[3]);
  return keys;
}

function main() {
  const text = readFileSync(SOURCE, 'utf8');
  const dicts = [...text.matchAll(DICT_PATTERN)].map((m) => ({ name: m[1], body: m[2] }));
  if (dicts.length === 0) {
    console.error(`i18n-coverage: no dictionaries found in ${SOURCE}`);
    process.exit(2);
  }
  const missing = [];
  let total = 0;
  let covered = 0;
  for (const { name, body } of dicts) {
    const zh = sectionKeys(body, 'zh');
    const en = sectionKeys(body, 'en');
    if (!zh || !en) {
      console.error(`i18n-coverage: dictionary ${name} is missing zh or en section`);
      process.exit(2);
    }
    for (const key of new Set([...zh, ...en])) {
      total += 1;
      const lacks = [];
      if (!zh.has(key)) lacks.push('zh');
      if (!en.has(key)) lacks.push('en');
      if (lacks.length === 0) covered += 1;
      else missing.push(`${name} ${key} missing ${lacks.join('+')}`);
    }
  }
  const pct = total === 0 ? 100 : (covered / total) * 100;
  for (const line of missing) console.log(`MISSING ${line}`);
  console.log(`dictionaries=${dicts.length} keys=${total} covered=${covered} coverage=${pct.toFixed(2)}%`);
  if (missing.length > 0) {
    console.log(`i18n-coverage: FAILED, ${missing.length} key(s) not translated in both languages`);
    process.exit(1);
  }
  console.log('i18n-coverage: OK, 100% of view-model strings are bilingual');
}

main();
