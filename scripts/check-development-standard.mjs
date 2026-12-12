// Executable rules from docs/DSH-PLUGIN-DEVELOPMENT-STANDARD.md (§3.3, §4, §7, §13):
// Automatically invoked after every source Write/Edit via .claude/hooks/standard-check.cjs.
//  - Plugins never import another plugin's files or package name (cross-plugin boundary).
//    A package importing a plugin is equally a layering violation.
//  - Relative imports from a plugin into packages/ must target that package's declared
//    exports surface (its manifest exports map must expose the target path); anything
//    else bypasses the package boundary and is a violation, not a style issue.
//  - Scan surface (D12, measured per docs/DEV-D02-PACKAGE-BOUNDARY-PLAN.md §0–§2):
//    packages/*/{src,tests} and plugins/*/{src,tests} — packages↔packages,
//    plugins↔plugins and plugins↔packages. The old plugins-only surface could never see
//    the 13 src + 10 test violations D02 found.
//  - Two columns per D02 §2: "violation" (target not declared in the target package's
//    exports) fails the gate; "exports allows but unstable" (wildcard `./src/*` entry or a
//    `.` entry pointing at `.ts` source) is reported only, not a failure.
//  - Ratchet baseline (scripts/boundary-baseline.json, D12 + S1 decision 4): registered
//    standalone violations do not fail; any new violation fails. Baseline entries whose
//    violation no longer occurs contract automatically (they match nothing) and are
//    reported with a removal hint. `--update-baseline` rewrites the file.
//  - Every business plugin ships knowledge/manifest.json; every registered business tool is
//    mapped to knowledge topics (backed by a seed) or explicitly declared no-method-knowledge
//    with a concrete reason (KNOWLEDGE-ARCHITECTURE §7). Management of the knowledge service
//    itself stays in packages/platform-knowledge; plugins only contribute.
// The normative document itself must exist.
//  - ENG-05 upstream hygiene: the gate also rejects bad upstream checkouts
//    (upstream/download-*, upstream/commit-response.json) via scripts/assert-clean-upstream.cjs.
// Self-test: `node scripts/check-development-standard.mjs --self-test` builds synthetic
// fixtures and asserts all violation classes plus the ratchet mechanics are detected.
import { readdirSync, readFileSync, existsSync, statSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname, relative, extname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { findDirtyUpstream } from './assert-clean-upstream.cjs';

const SRC_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.cjs'];
const IMPORT_PATTERN = /(?:import\s+[^'"]*?from\s*|import\s*|require\s*\(\s*|export\s+[^'"]*?from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;
const TOOL_NAME_PATTERN = /defineTool\(\{[\s\S]{0,600}?name:\s*'([^']+)'/g;
const META_TOOL_PATTERN = /_knowledge_(capture|validate|events|search|get|status)$/;
const SCAN_DIRECTORIES = ['src', 'tests'];
const BOUNDARY_RULES = new Set(['CROSS_PLUGIN', 'PACKAGE_SRC_BYPASS']);
const BASELINE_RELATIVE = 'scripts/boundary-baseline.json';

const stripExtension = (file) => {
  const ext = extname(file);
  return ext ? file.slice(0, -ext.length) : file;
};
const toPosix = (file) => file.split(/[\\/]/).join('/');

function* walkSourceFiles(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'lib' || name === 'dist' || name === '.runtime' || name === '.git') continue;
      const full = join(dir, name);
      const stat = statSync(full);
      if (stat.isDirectory()) stack.push(full);
      else if (SRC_EXTENSIONS.includes(extname(name))) yield full;
    }
  }
}

/** Manifest exports values may be strings or {types,default,...} objects; flatten to path values. */
function exportTargets(manifest) {
  const values = [];
  const collect = (value) => {
    if (typeof value === 'string') values.push(value);
    else if (value && typeof value === 'object') for (const key of Object.keys(value)) collect(value[key]);
  };
  const exports = manifest.exports;
  if (typeof exports === 'string') collect(exports);
  else if (exports && typeof exports === 'object') for (const key of Object.keys(exports)) collect(exports[key]);
  return values;
}

/** Match an import target against the package's declared exports surface.
 *  Returns null when the target is not exposed, else the matched export value and whether it
 *  came from a `*` pattern. Extension-insensitive: `.js` imports resolve to `.ts` sources. */
function exportsMatch(packageDir, manifest, targetFile) {
  const target = stripExtension(targetFile);
  for (const value of exportTargets(manifest)) {
    if (value.includes('*')) {
      const pattern = value.split('*');
      const prefix = resolve(packageDir, pattern[0] ?? '');
      const suffix = pattern[1] ?? '';
      const rel = relative(prefix, targetFile);
      if (rel && !rel.startsWith('..') && stripExtension(rel).endsWith(stripExtension(suffix))) return { value, wildcard: true };
    } else if (stripExtension(resolve(packageDir, value)) === target) {
      return { value, wildcard: false };
    }
  }
  return null;
}

/** Root (`.`) entry of a manifest: exports string/object `.` entry, else `main`. */
function rootExportValue(manifest) {
  const exports = manifest.exports;
  const firstString = (value) => {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        const found = firstString(value[key]);
        if (found) return found;
      }
    }
    return null;
  };
  if (typeof exports === 'string') return exports;
  if (exports && typeof exports === 'object') {
    if (!Object.prototype.hasOwnProperty.call(exports, '.')) return typeof manifest.main === 'string' ? manifest.main : null;
    return firstString(exports['.']);
  }
  return typeof manifest.main === 'string' ? manifest.main : null;
}

/** D02 §2 "allowed but unstable": wildcard entry or a `.`/subpath entry pointing at TS source. */
const isUnstableEntry = (match) => Boolean(match) && (match.wildcard || /\.(ts|tsx)$/i.test(match.value));

function listUnits(root) {
  const units = [];
  for (const group of ['packages', 'plugins']) {
    const groupRoot = join(root, group);
    if (!existsSync(groupRoot)) continue;
    for (const name of readdirSync(groupRoot)) {
      const directory = join(groupRoot, name);
      if (!statSync(directory).isDirectory()) continue;
      const manifestPath = join(directory, 'package.json');
      if (!existsSync(manifestPath)) continue;
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      } catch {
        continue; // verify-all reports malformed manifests; the boundary scan skips them.
      }
      units.push({ group, name, directory, manifest, packageName: manifest?.name });
    }
  }
  return units;
}

/** @returns {{violations: Array, unstable: Array}} */
function collectBoundaryImports(root, units) {
  const violations = [];
  const unstable = [];
  const inside = (base, target) => {
    const rel = relative(resolve(base), target);
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  };
  const consumerFile = (file) => toPosix(relative(root, file));
  const push = (rule, file, target, detail) => violations.push({ rule, file: consumerFile(file), target, detail });
  const pushUnstable = (file, target, packageName, entry) => unstable.push({ file: consumerFile(file), target, packageName, entry });

  const classifyPackageTarget = (file, targetUnit, resolved, specifier, subpath) => {
    // Node ESM: match the subpath against exports keys, then resolve the key's value to the real target.
    const exports = targetUnit.manifest.exports;
    let match = null;
    let realTarget = resolved;
    if (exports && typeof exports === 'object' && subpath) {
      const key = `./${subpath}`;
      if (Object.prototype.hasOwnProperty.call(exports, key)) {
        const value = exports[key];
        const resolvedValue = typeof value === 'string' ? value : (value && typeof value === 'object' ? (value.import ?? value.default ?? Object.values(value)[0]) : null);
        if (typeof resolvedValue === 'string') {
          realTarget = resolve(targetUnit.directory, resolvedValue);
          match = { value: resolvedValue, wildcard: false };
        }
      }
    }
    if (!match) match = exportsMatch(targetUnit.directory, targetUnit.manifest, resolved);
    const target = toPosix(relative(root, realTarget));
    if (!match) {
      push('PACKAGE_SRC_BYPASS', file, target, `${specifier} → ${target} 不在 ${targetUnit.packageName} 的 exports 声明内`);
    } else if (isUnstableEntry(match)) {
      pushUnstable(file, target, targetUnit.packageName, match.value);
    }
  };

  const classifyPackageRoot = (file, targetUnit, specifier) => {
    const value = rootExportValue(targetUnit.manifest);
    if (value && (value.includes('*') || /\.(ts|tsx)$/i.test(value))) {
      pushUnstable(file, toPosix(relative(root, targetUnit.directory)), targetUnit.packageName, value);
    }
  };

  for (const consumer of units) {
    const others = units.filter((entry) => entry !== consumer);
    for (const directoryName of SCAN_DIRECTORIES) {
      const directory = join(consumer.directory, directoryName);
      if (!existsSync(directory)) continue;
      for (const file of walkSourceFiles(directory)) {
        const text = readFileSync(file, 'utf8');
        for (const match of text.matchAll(IMPORT_PATTERN)) {
          const specifier = match[1];
          if (specifier.startsWith('.')) {
            const resolved = resolve(dirname(file), specifier);
            const targetUnit = others.find((entry) => inside(entry.directory, resolved));
            if (!targetUnit) continue;
            if (targetUnit.group === 'plugins') push('CROSS_PLUGIN', file, specifier, `相对导入进入其他插件 ${targetUnit.name}`);
            else classifyPackageTarget(file, targetUnit, resolved, specifier);
            continue;
          }
          const targetUnit = others.find(
            (entry) => entry.packageName && (specifier === entry.packageName || specifier.startsWith(`${entry.packageName}/`)),
          );
          if (!targetUnit) continue;
          if (targetUnit.group === 'plugins') {
            push('CROSS_PLUGIN', file, specifier, `引入其他插件 ${targetUnit.packageName}`);
            continue;
          }
          const subpath = specifier.slice(targetUnit.packageName.length).replace(/^\//, '');
          if (!subpath) classifyPackageRoot(file, targetUnit, specifier);
          else {
            // Subpath specifiers have no extension (Node ESM exports keys are extensionless);
            // resolve to the .js target so exportsMatch can compare against the exports value.
            const base = resolve(targetUnit.directory, subpath);
            classifyPackageTarget(file, targetUnit, /\.[a-z]+$/i.test(base) ? base : `${base}.js`, specifier, subpath);
          }
        }
      }
    }
  }
  return { violations, unstable };
}

function collectKnowledgeViolations(root, plugins) {
  const violations = [];
  /** 每插件知识沉淀合同（§7 / KNOWLEDGE-ARCHITECTURE §7）：manifest 必在、工具必映射、主题必有种子支撑。 */
  for (const plugin of plugins) {
    if (!existsSync(join(plugin.directory, 'application.json'))) continue;
    const manifestPath = join(plugin.directory, 'knowledge', 'manifest.json');
    const manifestRel = relative(root, manifestPath);
    if (!existsSync(manifestPath)) {
      violations.push({
        rule: 'KNOWLEDGE_MANIFEST_MISSING',
        file: manifestRel,
        detail: `${plugin.name} 缺少知识沉淀 manifest；无方法知识也必须显式声明 noMethodKnowledge`,
      });
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      violations.push({ rule: 'KNOWLEDGE_MANIFEST_INVALID', file: manifestRel, detail: `JSON 解析失败：${error.message}` });
      continue;
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      violations.push({ rule: 'KNOWLEDGE_MANIFEST_INVALID', file: manifestRel, detail: 'manifest 必须是对象' });
      continue;
    }
    const cordisPatchPath = join(plugin.directory, 'cordis.patch.yml');
    const patchText = existsSync(cordisPatchPath) ? readFileSync(cordisPatchPath, 'utf8') : '';
    const pluginIdMatch = /^\s*-\s*id:\s*([A-Za-z0-9][A-Za-z0-9._:/-]*)\s*$/m.exec(patchText);
    const cordisId = pluginIdMatch ? pluginIdMatch[1] : undefined;
    // 知识域 ID 以源码 knowledge-seeds 导出的 *PLUGIN_ID 常量为准；无种子模块时才退回 cordis 注册 ID。
    const seedsPath = join(plugin.directory, 'src', 'knowledge-seeds.ts');
    const seedsText = existsSync(seedsPath) ? readFileSync(seedsPath, 'utf8') : '';
    const knowledgeIdMatch = /\w*PLUGIN_ID\w*\s*=\s*'([^']+)'/.exec(seedsText);
    const knowledgeId = knowledgeIdMatch ? knowledgeIdMatch[1] : cordisId;
    if (knowledgeId !== undefined && manifest.pluginId !== knowledgeId) {
      violations.push({
        rule: 'KNOWLEDGE_MANIFEST_PLUGIN_ID',
        file: manifestRel,
        detail: `manifest.pluginId=${String(manifest.pluginId)} 与源码知识域 ID ${knowledgeId} 不一致`,
      });
    }
    const taxonomyTopics = new Set(
      Array.isArray(manifest.taxonomy?.topics) ? manifest.taxonomy.topics.filter((t) => typeof t === 'string') : [],
    );
    const seeds = Array.isArray(manifest.seeds) ? manifest.seeds : [];
    const seedTopics = new Set();
    for (const entry of seeds) {
      if (entry && typeof entry === 'object' && Array.isArray(entry.topics))
        for (const topic of entry.topics) if (typeof topic === 'string') seedTopics.add(topic);
    }
    const capabilities = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];
    const noMethod = Array.isArray(manifest.noMethodKnowledge) ? manifest.noMethodKnowledge : [];
    const mappedTools = new Set();
    for (const entry of [...capabilities, ...noMethod]) {
      if (entry && typeof entry === 'object' && typeof entry.tool === 'string') mappedTools.add(entry.tool);
    }
    for (const entry of noMethod) {
      if (!entry || typeof entry !== 'object' || !String(entry.reason ?? '').trim()) {
        violations.push({
          rule: 'KNOWLEDGE_NO_METHOD_REASON',
          file: manifestRel,
          detail: `noMethodKnowledge 条目 ${String(entry?.tool)} 缺少具体理由；“暂无”不是理由`,
        });
      }
    }
    for (const entry of capabilities) {
      if (!entry || typeof entry !== 'object' || typeof entry.tool !== 'string') continue;
      for (const topic of Array.isArray(entry.topics) ? entry.topics : []) {
        if (typeof topic !== 'string') continue;
        if (!taxonomyTopics.has(topic)) {
          violations.push({
            rule: 'KNOWLEDGE_TOPIC_UNRESOLVED',
            file: manifestRel,
            detail: `工具 ${entry.tool} 映射的主题 ${topic} 不在 taxonomy.topics 中`,
          });
        } else if (!seedTopics.has(topic)) {
          violations.push({
            rule: 'KNOWLEDGE_TOPIC_UNRESOLVED',
            file: manifestRel,
            detail: `主题 ${topic} 没有任何种子支撑（seeds[].topics）`,
          });
        }
      }
    }
    const registeredTools = new Set();
    for (const file of walkSourceFiles(join(plugin.directory, 'src'))) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(TOOL_NAME_PATTERN)) registeredTools.add(match[1]);
    }
    for (const tool of registeredTools) {
      if (META_TOOL_PATTERN.test(tool)) continue;
      if (!mappedTools.has(tool)) {
        violations.push({
          rule: 'KNOWLEDGE_CAPABILITY_UNMAPPED',
          file: manifestRel,
          detail: `插件 ${plugin.name} 注册的工具 ${tool} 未映射知识主题，也未声明 noMethodKnowledge`,
        });
      }
    }
  }
  return violations;
}

export function collectViolations(root) {
  const units = listUnits(root);
  const violations = [];
  const boundary = collectBoundaryImports(root, units);
  violations.push(...boundary.violations);
  if (!existsSync(join(root, 'docs', 'DSH-PLUGIN-DEVELOPMENT-STANDARD.md')))
    violations.push({ rule: 'NORMATIVE_DOC', file: 'docs/DSH-PLUGIN-DEVELOPMENT-STANDARD.md', detail: '规范正文缺失' });
  violations.push(...collectKnowledgeViolations(root, units.filter((entry) => entry.group === 'plugins')));
  return { violations, unstable: boundary.unstable };
}

export function runChecks(root) {
  return collectViolations(root).violations;
}

const baselineKey = (entry) => `${entry.rule}|${entry.file}|${entry.target}`;

export function loadBaseline(root) {
  const file = join(root, BASELINE_RELATIVE);
  if (!existsSync(file)) return { entries: [], status: 'missing', file };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { entries: [], status: 'invalid', file };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) return { entries: [], status: 'invalid', file };
  const entries = [];
  for (const entry of parsed.entries) {
    if (!entry || typeof entry.rule !== 'string' || typeof entry.file !== 'string' || typeof entry.target !== 'string') {
      return { entries: [], status: 'invalid', file };
    }
    const count = Number.isInteger(entry.count) && entry.count > 0 ? entry.count : 1;
    entries.push({ rule: entry.rule, file: toPosix(entry.file), target: toPosix(entry.target), count, lane: entry.lane, note: entry.note });
  }
  return { entries, status: 'ok', file };
}

/** Ratchet semantics: a baseline key may suppress up to `count` occurrences of the same
 *  violation (rule + importing file + import target). Anything beyond that is new and fails;
 *  baseline capacity no longer used is reported as stale so the file can contract. */
export function evaluateBoundary(violations, baselineEntries = []) {
  const actual = new Map();
  for (const violation of violations) {
    if (!BOUNDARY_RULES.has(violation.rule)) continue;
    const key = baselineKey(violation);
    if (!actual.has(key)) actual.set(key, []);
    actual.get(key).push(violation);
  }
  const allowed = new Map();
  for (const entry of baselineEntries) {
    const key = baselineKey(entry);
    allowed.set(key, (allowed.get(key) ?? 0) + entry.count);
  }
  const unexpected = [];
  let matched = 0;
  let registered = 0;
  for (const [key, occurrences] of actual) {
    const capacity = allowed.get(key) ?? 0;
    matched += Math.min(capacity, occurrences.length);
    if (occurrences.length > capacity) unexpected.push(...occurrences.slice(capacity));
  }
  for (const capacity of allowed.values()) registered += capacity;
  const stale = [];
  for (const [key, capacity] of allowed) {
    const seen = actual.get(key)?.length ?? 0;
    if (seen < capacity) stale.push({ key, remaining: capacity - seen });
  }
  return { unexpected, matched, stale, registered };
}

export function writeBaseline(root, violations, { now = new Date().toISOString() } = {}) {
  const previous = loadBaseline(root).entries;
  const previousByKey = new Map(previous.map((entry) => [baselineKey(entry), entry]));
  const groups = new Map();
  for (const violation of violations) {
    if (!BOUNDARY_RULES.has(violation.rule)) continue;
    const key = baselineKey(violation);
    const group = groups.get(key) ?? { rule: violation.rule, file: violation.file, target: violation.target, count: 0 };
    group.count += 1;
    groups.set(key, group);
  }
  const entries = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, group]) => {
      const prior = previousByKey.get(key);
      return { ...group, lane: prior?.lane ?? 'P', note: prior?.note ?? '自动登记，待归属整改' };
    });
  const file = join(root, BASELINE_RELATIVE);
  writeFileSync(
    file,
    `${JSON.stringify({ schemaVersion: 1, updatedAt: now, description: 'D12 ratchet baseline of pre-existing package-boundary violations (D02 §2); new violations fail the gate. lane = remediation lane.', entries }, null, 2)}\n`,
  );
  return { file, entries };
}

function selfTest() {
  const root = mkdtempSync(join(tmpdir(), 'dev-standard-selftest-'));
  try {
    const writeFile = (relativePath, content) => {
      const target = join(root, relativePath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    };
    writeFile('docs/DSH-PLUGIN-DEVELOPMENT-STANDARD.md', '# 规范');
    writeFile('packages/pkg-source/package.json', JSON.stringify({ name: '@t/source', exports: { '.': './src/index.ts', './src/*': './src/*' } }));
    writeFile('packages/pkg-source/src/index.ts', 'export const a = 1;');
    writeFile('packages/pkg-source/src/util.ts', 'export const b = 2;');
    writeFile('packages/pkg-lib/package.json', JSON.stringify({ name: '@t/lib', exports: { '.': './lib/index.js' } }));
    writeFile('packages/pkg-lib/src/secret.ts', 'export const c = 3;');
    writeFile('packages/pkg-lib/lib/index.js', 'export const d = 4;');
    writeFile('plugins/one/package.json', JSON.stringify({ name: '@t/plugin-one' }));
    writeFile('plugins/one/src/main.ts', "import { a } from '../../../packages/pkg-source/src/index.js';\nimport { b } from '../../../packages/pkg-source/src/util.js';\nimport { d } from '../../../packages/pkg-lib/lib/index.js';\n");
    writeFile('plugins/two/package.json', JSON.stringify({ name: '@t/plugin-two' }));
    writeFile('plugins/two/src/main.ts', "import { c } from '../../../packages/pkg-lib/src/secret.js';\nimport { e } from '@t/plugin-one';\nimport { f } from '../../one/src/main.js';\n");
    // 包内消费者（D12 新增扫描面）：packages↔packages 违规与 package→plugin 违规。
    writeFile('packages/pkg-consumer/package.json', JSON.stringify({ name: '@t/consumer', exports: { '.': './lib/index.js' } }));
    writeFile('packages/pkg-consumer/src/main.ts', "import { c } from '../../pkg-lib/src/secret.js';\nimport { a } from '../../pkg-source/src/index.js';\nimport { e } from '@t/plugin-one';\n");
    // 知识沉淀合同夹具：three 缺 manifest；four 有 manifest 但映射不全。
    writeFile('plugins/three/package.json', JSON.stringify({ name: '@t/plugin-three' }));
    writeFile('plugins/three/application.json', JSON.stringify({ appId: 't.three', capabilityId: 't.three.cap' }));
    writeFile('plugins/three/src/index.ts', "ctx.tools.register(defineTool({\n      name: 't3_orphan_tool',\n      parameters: {},\n      output,\n      async execute() {},\n    }));\n");
    writeFile('plugins/four/package.json', JSON.stringify({ name: '@t/plugin-four' }));
    writeFile('plugins/four/application.json', JSON.stringify({ appId: 't.four', capabilityId: 't.four.cap' }));
    writeFile('plugins/four/cordis.patch.yml', "- insert:\n    - id: four-plugin\n      name: '@t/plugin-four'\n");
    writeFile('plugins/four/src/index.ts', "ctx.tools.register(defineTool({\n      name: 't4_mapped_tool',\n      parameters: {},\n      output,\n      async execute() {},\n    }));\nctx.tools.register(defineTool({\n      name: 't4_unmapped_tool',\n      parameters: {},\n      output,\n      async execute() {},\n    }));\n");
    writeFile('plugins/four/knowledge/manifest.json', JSON.stringify({
      schemaVersion: 1,
      pluginId: 'four-plugin',
      taxonomy: { topics: ['alpha'] },
      seeds: [{ knowledgeId: 't4.seed', topics: [] }],
      capabilities: [{ tool: 't4_mapped_tool', topics: ['alpha', 'ghost'] }],
      noMethodKnowledge: [{ tool: 't4_reasonless_tool', reason: '' }],
    }));
    writeFile('plugins/one/application.json', JSON.stringify({ appId: 't.one', capabilityId: 't.one.cap' }));
    writeFile('plugins/two/application.json', JSON.stringify({ appId: 't.two', capabilityId: 't.two.cap' }));
    writeFile('plugins/one/knowledge/manifest.json', JSON.stringify({ schemaVersion: 1, pluginId: 'one-plugin', taxonomy: { topics: [] }, seeds: [], capabilities: [], noMethodKnowledge: [] }));
    writeFile('plugins/two/knowledge/manifest.json', JSON.stringify({ schemaVersion: 1, pluginId: 'two-plugin', taxonomy: { topics: [] }, seeds: [], capabilities: [], noMethodKnowledge: [] }));
    const { violations, unstable } = collectViolations(root);
    const rules = violations.map((violation) => violation.rule);
    const cross = rules.filter((rule) => rule === 'CROSS_PLUGIN').length;
    const bypass = rules.filter((rule) => rule === 'PACKAGE_SRC_BYPASS').length;
    const manifestMissing = rules.filter((rule) => rule === 'KNOWLEDGE_MANIFEST_MISSING').length;
    const unmapped = rules.filter((rule) => rule === 'KNOWLEDGE_CAPABILITY_UNMAPPED').length;
    const unresolved = rules.filter((rule) => rule === 'KNOWLEDGE_TOPIC_UNRESOLVED').length;
    const noReason = rules.filter((rule) => rule === 'KNOWLEDGE_NO_METHOD_REASON').length;
    const failures = [];
    if (cross !== 3) failures.push(`CROSS_PLUGIN 期望 3 项（插件互引 2 + 包引插件 1），实际 ${cross}：${JSON.stringify(violations.filter((v) => v.rule === 'CROSS_PLUGIN'))}`);
    if (bypass !== 2) failures.push(`PACKAGE_SRC_BYPASS 期望 2 项（插件侧 1 + 包侧 1），实际 ${bypass}：${JSON.stringify(violations.filter((v) => v.rule === 'PACKAGE_SRC_BYPASS'))}`);
    if (unstable.length !== 3) failures.push(`不稳定但允许的导入期望 3 项，实际 ${unstable.length}：${JSON.stringify(unstable)}`);
    if (manifestMissing !== 1) failures.push(`KNOWLEDGE_MANIFEST_MISSING 期望 1 项，实际 ${manifestMissing}：${JSON.stringify(violations)}`);
    if (unmapped !== 1) failures.push(`KNOWLEDGE_CAPABILITY_UNMAPPED 期望 1 项，实际 ${unmapped}：${JSON.stringify(violations)}`);
    if (unresolved !== 2) failures.push(`KNOWLEDGE_TOPIC_UNRESOLVED 期望 2 项，实际 ${unresolved}：${JSON.stringify(violations)}`);
    if (noReason !== 1) failures.push(`KNOWLEDGE_NO_METHOD_REASON 期望 1 项，实际 ${noReason}：${JSON.stringify(violations)}`);
    // ratchet 基线机制自测
    const boundary = violations.filter((violation) => BOUNDARY_RULES.has(violation.rule));
    const empty = evaluateBoundary(boundary, []);
    if (empty.unexpected.length !== boundary.length || empty.matched !== 0)
      failures.push(`空基线应让全部 ${boundary.length} 条边界违规失败，实际 unexpected=${empty.unexpected.length} matched=${empty.matched}`);
    const full = evaluateBoundary(boundary, boundary.map((violation) => ({ rule: violation.rule, file: violation.file, target: violation.target, count: 1 })));
    if (full.unexpected.length !== 0 || full.matched !== boundary.length)
      failures.push(`完整基线应全绿，实际 unexpected=${full.unexpected.length} matched=${full.matched}`);
    const contracted = evaluateBoundary(boundary, [
      ...boundary.map((violation) => ({ rule: violation.rule, file: violation.file, target: violation.target, count: 1 })),
      { rule: 'PACKAGE_SRC_BYPASS', file: 'packages/gone.ts', target: 'packages/target/src/gone.js', count: 1 },
    ]);
    if (contracted.unexpected.length !== 0 || contracted.stale.length !== 1)
      failures.push(`已消失的基线条目应收缩提示且不失败，实际 unexpected=${contracted.unexpected.length} stale=${contracted.stale.length}`);
    const raised = evaluateBoundary([...boundary, ...boundary], boundary.map((violation) => ({ rule: violation.rule, file: violation.file, target: violation.target, count: 1 })));
    if (raised.unexpected.length !== boundary.length)
      failures.push(`基线外新增同类违规应失败，实际 unexpected=${raised.unexpected.length}（期望 ${boundary.length}）`);
    if (failures.length) {
      console.error(`SELF-TEST FAILED:\n- ${failures.join('\n- ')}`);
      return 1;
    }
    console.log('SELF-TEST PASSED: 跨插件导入、包引插件、绕过 exports、包间扫描面、ratchet 基线机制与知识沉淀合同违规均被检出，合规实现不误报。');
    return 0;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function printBaselineStatus(verdict, unstable) {
  console.log(`边界基线（ratchet）：登记 ${verdict.registered} 条，命中 ${verdict.matched} 条，新增违规 ${verdict.unexpected.length} 条。`);
  for (const stale of verdict.stale) {
    const [rule, file, target] = stale.key.split('|');
    console.log(`基线收缩提示: [${rule}] ${file} → ${target} 已不再出现（剩余 ${stale.remaining} 条容量，可运行 --update-baseline 删除）。`);
  }
  console.log(`exports 允许但不稳定的导入 ${unstable.length} 处（不计失败；整改归属泳道 P）。`);
  for (const entry of unstable.slice(0, 10)) console.log(`  - ${entry.file} → ${entry.target}（${entry.packageName}：${entry.entry}）`);
  if (unstable.length > 10) console.log(`  … 其余 ${unstable.length - 10} 处略。`);
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly && process.argv.includes('--self-test')) process.exitCode = selfTest();
else if (invokedDirectly) {
  const root = resolve(import.meta.dirname, '..');
  const { violations, unstable } = collectViolations(root);
  const baseline = loadBaseline(root);
  if (process.argv.includes('--update-baseline')) {
    const { file, entries } = writeBaseline(root, violations);
    console.log(`已写入基线 ${relative(root, file)}：${entries.length} 个键，共 ${entries.reduce((sum, entry) => sum + entry.count, 0)} 条。`);
    process.exitCode = 0;
  } else {
    const verdict = evaluateBoundary(violations, baseline.entries);
    const failures = [...verdict.unexpected, ...violations.filter((violation) => !BOUNDARY_RULES.has(violation.rule))];
    for (const problem of findDirtyUpstream(root))
      failures.push({ rule: 'UPSTREAM_HYGIENE', file: problem.path, detail: problem.detail });
    if (baseline.status === 'missing')
      failures.push({ rule: 'BOUNDARY_BASELINE', file: BASELINE_RELATIVE, detail: 'ratchet 基线文件缺失；先用 --update-baseline 登记存量违规' });
    else if (baseline.status === 'invalid')
      failures.push({ rule: 'BOUNDARY_BASELINE', file: BASELINE_RELATIVE, detail: 'ratchet 基线文件结构无效（entries[].rule/file/target 必填）' });
    printBaselineStatus(verdict, unstable);
    if (failures.length) {
      console.error(`DEVELOPMENT STANDARD CHECK FAILED (${failures.length}):`);
      for (const failure of failures) console.error(`- [${failure.rule}] ${failure.file}: ${failure.detail}`);
      process.exitCode = 1;
    } else console.log('DEVELOPMENT STANDARD CHECK PASSED: 插件互引、包边界导入与 ratchet 基线未发现新增违规。');
  }
}