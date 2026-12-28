// 语义检索配置装配（2026-12-27）：把部署数据 knowledge-retrieval.json 的检索键幂等合并进目标 profile 的
// cordis.patch.yml 用户层里 `- id: ec-platform-knowledge` 的 config 段；--rollback 移除；--check 只校验不改写。
// 与 scripts/setup-worker-profile.cjs --retrieval-config 写入的是同一组键（同一份部署数据，worker 与 web 宿主
// 的知识检索口径一致）。端点由知识包自己的隐私门禁把关（默认仅 loopback/私网）。
// 用法：
//   node scripts/apply-knowledge-retrieval-profile.cjs --profile <DSH_HOME>/profiles/<name> --retrieval-config knowledge-retrieval.json
//   node scripts/apply-knowledge-retrieval-profile.cjs --profile <DSH_HOME>/profiles/<name> --check
//   node scripts/apply-knowledge-retrieval-profile.cjs --profile <DSH_HOME>/profiles/<name> --rollback
const { readFileSync, writeFileSync, existsSync } = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const arg = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const has = (name) => args.includes(`--${name}`);
const profile = arg('profile');
if (!profile || (has('check') && has('rollback'))) {
  console.error('Usage: node scripts/apply-knowledge-retrieval-profile.cjs --profile <dir> [--retrieval-config <json> | --check | --rollback]');
  process.exit(1);
}
const KNOWLEDGE_ID = '- id: ec-platform-knowledge';
const BEGIN = '    # knowledge-retrieval (begin)';
const END = '    # knowledge-retrieval (end)';
const PASSTHROUGH = ['hybridSearch', 'embedding', 'rerank', 'semanticMinScore'];
const patchPath = path.resolve(profile, 'cordis.patch.yml');
const linesOf = (text) => text.replace(/\r\n/g, '\n').split('\n');

/** 由部署数据生成要写入的行（与 setup-worker-profile.cjs retrievalRows 同口径）。 */
function rowsOf(configPath) {
  const resolvedPath = path.resolve(configPath);
  const raw = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  for (const key of Object.keys(raw)) {
    if (!PASSTHROUGH.includes(key) && key !== 'evalBaselineFile') throw new Error('--retrieval-config unknown key: ' + key);
  }
  const rows = [BEGIN];
  for (const key of PASSTHROUGH) {
    if (raw[key] !== undefined) rows.push(`    ${key}: ${JSON.stringify(raw[key])}`);
  }
  if (raw.evalBaselineFile !== undefined) {
    if (typeof raw.evalBaselineFile !== 'string' || !raw.evalBaselineFile.trim()) throw new Error('--retrieval-config evalBaselineFile must be a path');
    rows.push(`    evalBaselineFile: ${JSON.stringify(path.resolve(path.dirname(resolvedPath), raw.evalBaselineFile).replaceAll('\\', '/'))}`);
  }
  rows.push(END);
  return rows;
}

/** 定位 ec-platform-knowledge 的 config: 行下标（没有 config 段时返回 { insertAt, configLine: -1 }）。 */
function locate(lines) {
  const idIndex = lines.findIndex((line) => line.trim() === KNOWLEDGE_ID);
  if (idIndex < 0) throw new Error(`profile 里没有 ${KNOWLEDGE_ID} 行：${patchPath}`);
  let next = lines.findIndex((line, index) => index > idIndex && /^- id: |^- insert:/.test(line));
  if (next < 0) next = lines.length;
  for (let index = idIndex + 1; index < next; index += 1) {
    if (lines[index].trim() === 'config:') return { idIndex, configIndex: index, next };
  }
  return { idIndex, configIndex: -1, next };
}

const strip = (lines) => {
  const begin = lines.indexOf(BEGIN);
  const end = lines.indexOf(END);
  if (begin < 0 || end < 0 || end < begin) return { lines, removed: false };
  return { lines: [...lines.slice(0, begin), ...lines.slice(end + 1)], removed: true };
};

if (!existsSync(patchPath)) {
  console.error(`missing: ${patchPath}`);
  process.exit(1);
}
const current = linesOf(readFileSync(patchPath, 'utf8'));
const { removed, lines: base } = strip(current);

if (has('rollback')) {
  writeFileSync(patchPath, `${base.join('\n').replace(/\n+$/, '')}\n`);
  console.log(`rollback: knowledge-retrieval block ${removed ? 'removed' : 'not present'} → ${patchPath}`);
  process.exit(0);
}

const configPath = arg('retrieval-config') ?? path.resolve(__dirname, '..', 'knowledge-retrieval.json');
if (!existsSync(configPath) && !has('check')) {
  console.error('--retrieval-config <json> is required (or use --check / --rollback)');
  process.exit(1);
}
const rows = configPath === undefined ? [] : rowsOf(configPath);
if (has('check')) {
  const present = current.includes(BEGIN) && current.includes(END);
  const applied = present ? current.slice(current.indexOf(BEGIN) + 1, current.indexOf(END)) : [];
  const stale = JSON.stringify(applied) !== JSON.stringify(rows.slice(1, -1));
  if (!present || stale) {
    console.error(`check: ${patchPath} 的 knowledge-retrieval 段缺失或与部署数据不一致`);
    process.exit(1);
  }
  console.log(`check: ok — knowledge-retrieval block matches the deployment data → ${patchPath}`);
  process.exit(0);
}

const { configIndex, next } = locate(base);
const target = configIndex >= 0 ? base : [...base.slice(0, next), '  config:', ...base.slice(next)];
const insertAt = configIndex >= 0 ? configIndex + 1 : next + 1;
const merged = [...target.slice(0, insertAt), ...rows, ...target.slice(insertAt)];
writeFileSync(patchPath, `${merged.join('\n').replace(/\n+$/, '')}\n`);
console.log(`applied: knowledge-retrieval block (${rows.length - 2} keys) → ${patchPath}`);
