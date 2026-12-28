// DE05 静态回归（无 PG、不 import/执行 bootstrap）：
// 校验 el-09-decision-scope.sql 已登记进 bootstrap.ts 的模板摘要与重放装配（decision-evidence 之后、
// experience-pattern 之前，两处同序、独立摘要分隔、锁与失败传播不变），以及 scope DDL 四列幂等。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(testDir, '..');

/** 只读指定行段（1 基闭区间）：避免扫描文件其余部分、不扩大取证范围。 */
function readLines(relPath, fromLine, toLine) {
  const abs = join(pkgRoot, relPath);
  assert.ok(existsSync(abs), `fixture file must exist: ${relPath}`);
  const lines = readFileSync(abs, 'utf8').split('\n');
  return lines.slice(fromLine - 1, toLine).join('\n');
}

// 简报授权行段：bootstrap.ts:1-260 覆盖路径助手、摘要与重放；scope SQL:1-15 覆盖四条 DDL 与头注。
const bootstrapSource = readLines('src/pg/bootstrap.ts', 1, 260);
const scopeSql = readLines('pg/migrations/el-09-decision-scope.sql', 1, 15);

const EXPECTED_ORDER = [
  'pgSchemaPath',
  'pgSearchIndexPath',
  'pgAssetBytesPath',
  'pgEl09DecisionEvidencePath',
  'pgEl09DecisionScopePath',
  'pgEl10ExperiencePatternPath',
  'pgUk01UnifiedKnowledgePath',
  'pgUk02UnifiedScopeRiskPath',
  'pgUk03UnifiedCandidatePath',
  'pgUk04UnifiedSignalIntakePath',
  'pgUk05UnifiedReusePath',
];

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `missing end marker after ${startMarker}: ${endMarker}`);
  return source.slice(start, end);
}

function readFileCalls(body, pattern) {
  const names = [];
  for (const match of body.matchAll(pattern)) names.push(match[1]);
  return names;
}

const digestBody = between(bootstrapSource, 'function pgSchemaDigest()', 'function databaseExists(');
const applyBody = between(bootstrapSource, 'export function applySchemaIfMissing(', 'function stripPsqlMeta(');

test('scope 路径助手按既有模式指向 pg/migrations/el-09-decision-scope.sql 且文件在场', () => {
  const helper = between(bootstrapSource, 'function pgEl09DecisionScopePath()', 'function pgEl10ExperiencePatternPath()');
  assert.match(helper, /join\(pgPackageRoot\(\), 'pg', 'migrations', 'el-09-decision-scope\.sql'\)/);
  assert.ok(existsSync(join(pkgRoot, 'pg', 'migrations', 'el-09-decision-scope.sql')));
});

test('模板摘要按序纳入全部七个文件，scope 位于 evidence 之后、experience-pattern 之前', () => {
  const digestReads = readFileCalls(digestBody, /readFileSync\((pg[A-Za-z0-9]+Path)\(\)\)/g);
  assert.deepEqual(digestReads, EXPECTED_ORDER);
  const evidenceIdx = digestBody.indexOf('pgEl09DecisionEvidencePath');
  const scopeIdx = digestBody.indexOf('pgEl09DecisionScopePath');
  const patternIdx = digestBody.indexOf('pgEl10ExperiencePatternPath');
  assert.ok(evidenceIdx < scopeIdx && scopeIdx < patternIdx, 'digest order evidence < scope < pattern');
  assert.equal(digestBody.split('pgEl09DecisionScopePath').length - 1, 1, 'scope included exactly once in digest');
});

test('摘要分隔独立且顺序固定，最后取 sha256 前 8 位', () => {
  const separators = [...digestBody.matchAll(/hash\.update\('([^']+)'\)/g)].map((m) => m[1]);
  assert.deepEqual(separators, [
    '\\n--search-indexes\\n',
    '\\n--asset-bytes\\n',
    '\\n--el-09-decision-evidence\\n',
    '\\n--el-09-decision-scope\\n',
    '\\n--el-10-experience-pattern\\n',
    '\\n--uk-01-unified-knowledge\\n',
    '\\n--uk-02-unified-scope-risk\\n',
    '\\n--uk-03-unified-candidate\\n',
    '\\n--uk-04-unified-signal-intake\\n',
    '\\n--uk-05-unified-reuse\\n',
  ]);
  assert.match(digestBody, /hash\.digest\('hex'\)\.slice\(0, 8\)/);
  // 每个分隔各自独立 hash.update，不与相邻文件拼接共用分隔。
  assert.equal(digestBody.split('pgEl09DecisionScopePath').length - 1, 1);
});

test('重放装配与摘要同序，scope 紧接 evidence 并在 experience-pattern 之前', () => {
  const applyReads = readFileCalls(applyBody, /readFileSync\((pg[A-Za-z0-9]+Path)\(\), 'utf8'\)/g);
  assert.deepEqual(applyReads, EXPECTED_ORDER);
  assert.deepEqual(applyReads, readFileCalls(digestBody, /readFileSync\((pg[A-Za-z0-9]+Path)\(\)\)/g));
  const evidenceIdx = applyBody.indexOf('pgEl09DecisionEvidencePath');
  const scopeIdx = applyBody.indexOf('pgEl09DecisionScopePath');
  const patternIdx = applyBody.indexOf('pgEl10ExperiencePatternPath');
  assert.ok(evidenceIdx < scopeIdx && scopeIdx < patternIdx, 'apply order evidence < scope < pattern');
  assert.equal(applyBody.split('pgEl09DecisionScopePath').length - 1, 1, 'scope replayed exactly once');
});

test('锁、角色列补齐与失败传播保持原样，scope 重放在 try 内、finally 前', () => {
  const lockIdx = applyBody.indexOf('SCHEMA_APPLY_LOCK_SQL');
  const roleIdx = applyBody.indexOf('ensureLearningRoleColumns(bridge)');
  const tryIdx = applyBody.indexOf('try {');
  const scopeIdx = applyBody.indexOf('pgEl09DecisionScopePath');
  const finallyIdx = applyBody.indexOf('finally {');
  const rollbackIdx = applyBody.indexOf("bridge.call('sql', { sql: 'ROLLBACK' })");
  const unlockIdx = applyBody.indexOf('SCHEMA_APPLY_UNLOCK_SQL');
  for (const [name, idx] of Object.entries({ lockIdx, roleIdx, tryIdx, scopeIdx, finallyIdx, rollbackIdx, unlockIdx })) {
    assert.ok(idx > -1, `${name} must remain present`);
  }
  assert.ok(lockIdx < tryIdx && tryIdx < roleIdx && roleIdx < scopeIdx && scopeIdx < finallyIdx);
  assert.ok(finallyIdx < rollbackIdx && rollbackIdx < unlockIdx);
  assert.match(applyBody, /finally \{[\s\S]*try \{ bridge\.call\('sql', \{ sql: 'ROLLBACK' \}\); \} catch/);
  assert.match(applyBody, /try \{ bridge\.call\('sql', \{ sql: SCHEMA_APPLY_UNLOCK_SQL \}\); \} catch/);
});

test('scope DDL 只四列 add column if not exists，两表各两列，可重放且无破坏性语句', () => {
  const statements = scopeSql
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('--'));
  assert.equal(statements.length, 4, 'scope SQL must contain exactly four DDL statements');
  const parsed = statements.map((stmt) => {
    const m = stmt.match(/^alter table (knowledge_decision_\w+) add column if not exists (org_id|region_id) text;$/);
    assert.ok(m, `unexpected DDL statement: ${stmt}`);
    return `${m[1]}.${m[2]}`;
  });
  assert.deepEqual(parsed, [
    'knowledge_decision_evidence.org_id',
    'knowledge_decision_evidence.region_id',
    'knowledge_decision_receipt.org_id',
    'knowledge_decision_receipt.region_id',
  ]);
  assert.match(scopeSql, /依赖 el-09-decision-evidence\.sql 先建出/);
  assert.doesNotMatch(scopeSql, /\b(drop|truncate|delete|update)\b/i);
  assert.doesNotMatch(scopeSql, /\bbackfill\b/i);
});
