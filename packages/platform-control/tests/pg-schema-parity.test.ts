// PG 建表防漂移：src 里每张 CREATE TABLE IF NOT EXISTS 与每条 ALTER TABLE ADD COLUMN
// 补列都必须出现在 pg/schema-ladder.sql 与 pg/control-schema.sql 两个 PG 建表文件里。
// 纯文件扫描、不连 PG。列级断言为务实口径：列名要么出现在该表的 CREATE TABLE 括号块内
// （截到第一个 `);`），要么以 `ALTER TABLE <表> ADD COLUMN [IF NOT EXISTS] <列>` 语句出现在
// 同一文件里（两文件自带若干 ALTER 补列语句，见 schema-ladder.sql 头注释）；不做全量括号级
// 语法解析。动态补列点（schema-legacy-columns.ts 的 ...([...].map) 展开与
// RUN_FINDING_COLUMN_ADDITIONS 数组）静态正则看不见，单独展开提取。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_DIR = join(PACKAGE_ROOT, 'src')
const PG_FILES = ['schema-ladder.sql', 'control-schema.sql'].map((name) => join(PACKAGE_ROOT, 'pg', name))

/** 已知差额 11 表（2026-12-14 更新，原 12 表：run_context_summaries 已由 pg/control-schema.sql
 *  与 pg/schema-ladder.sql 建表、src 不再 CREATE，移出清单）：断言扫描逻辑没有悄悄失效。 */
const KNOWN_MISSING_11 = [
  'asset_impact_actions',
  'autonomy_relaxations',
  'consult_conclusions',
  'deadlock_arbitrations',
  'defect_patterns',
  'project_profile_center_bindings',
  'relay_handoffs',
  'restore_drills',
  'revision_verifications',
  'work_budget_extensions',
  'work_cancellations',
] as const

/** 递归收集 src 下 .ts 文件（排除 lib 目录与 .d.ts），路径升序保证扫描确定性。 */
function listTsFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'lib') continue
      found.push(...listTsFiles(path))
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      found.push(path)
    }
  }
  return found.sort()
}

type ColumnPair = { table: string; column: string }

/** 收集 src 里的 (表, 列) 补列对：字面量 ALTER 语句 + 两类动态展开。 */
function collectColumnPairs(srcTexts: Array<{ path: string; text: string }>): ColumnPair[] {
  const pairs = new Map<string, ColumnPair>()
  const add = (table: string, column: string) => pairs.set(`${table}.${column}`, { table, column })
  for (const { text } of srcTexts) {
    // 字面量：'ALTER TABLE x ADD COLUMN [IF NOT EXISTS] y ...'（含数组条目与语句内插值以外的所有写法）。
    for (const match of text.matchAll(/ALTER TABLE\s+"?([A-Za-z_]\w*)"?\s+ADD COLUMN\s+(?:IF NOT EXISTS\s+)?([A-Za-z_]\w*)/gi)) {
      add(match[1].toLowerCase(), match[2].toLowerCase())
    }
    // 动态展开一：...(['a','b'] as const).map((column) => ({ table: 'x', column, ... })。
    for (const match of text.matchAll(/\.\.\.\(\[([^\]]+)\]\s*as const\)\.map\(\(column\)\s*=>\s*\(\{\s*table:\s*'(\w+)'/g)) {
      for (const item of match[1].split(',')) {
        const column = item.trim().replace(/^['"]|['"]$/g, '')
        if (column) add(match[2].toLowerCase(), column.toLowerCase())
      }
    }
    // 动态展开二：RUN_FINDING_COLUMN_ADDITIONS 这类 Array<[string, string]> 数组，目标表名取自
    // 同文件 addColumnIfMissing(db, '<表>', column 的调用点（schema-legacy-columns.ts）。
    const altTables = new Set<string>()
    for (const match of text.matchAll(/addColumnIfMissing\(db,\s*'(\w+)',\s*column/g)) {
      altTables.add(match[1].toLowerCase())
    }
    if (altTables.size === 1) {
      for (const match of text.matchAll(/Array<\[string,\s*string\]>\s*=\s*\[([\s\S]*?)\n\]/g)) {
        for (const pair of match[1].matchAll(/\['(\w+)',\s*'\w+'\]/g)) {
          for (const table of altTables) add(table, pair[1].toLowerCase())
        }
      }
    }
  }
  return [...pairs.values()].sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column))
}

/** 务实列存在性：列在该表某个 CREATE TABLE 括号块内，或文件里有对应 ALTER ADD COLUMN 语句。 */
function columnPresentIn(fileText: string, table: string, column: string): boolean {
  const createRe = new RegExp(`CREATE TABLE IF NOT EXISTS\\s+"?${table}"?\\s*\\(`, 'gi')
  const columnRe = new RegExp(`\\b${column}\\b`, 'i')
  for (const match of fileText.matchAll(createRe)) {
    const end = fileText.indexOf(');', match.index)
    if (columnRe.test(fileText.slice(match.index, end === -1 ? undefined : end))) return true
  }
  return new RegExp(
    `ALTER TABLE\\s+"?${table}"?\\s+ADD COLUMN\\s+(?:IF NOT EXISTS\\s+)?${column}\\b`, 'i',
  ).test(fileText)
}

test('src 里的每张表都已由两个 PG 建表文件建出', () => {
  const srcTexts = listTsFiles(SRC_DIR).map((path) => ({ path, text: readFileSync(path, 'utf8') }))
  const srcTables = new Set<string>()
  for (const { text } of srcTexts) {
    for (const match of text.matchAll(/CREATE TABLE IF NOT EXISTS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\(/gi)) {
      srcTables.add(match[1].toLowerCase())
    }
  }
  assert.ok(srcTables.size >= 100, `src 建表扫描异常：只扫到 ${srcTables.size} 张表`)
  // 防扫描失效：已知差额 12 表必须仍在 src 里被扫到（这些表后来补进了两个 PG 文件）。
  const scanMissed = KNOWN_MISSING_11.filter((table) => !srcTables.has(table))
  assert.deepEqual(scanMissed, [], `表扫描逻辑失效，这些已知表没被扫到：${scanMissed.join(', ')}`)

  const missing: string[] = []
  for (const table of [...srcTables].sort()) {
    for (const path of PG_FILES) {
      if (!readFileSync(path, 'utf8').toLowerCase().includes(table)) {
        missing.push(`${table} <- ${path}`)
      }
    }
  }
  assert.deepEqual(missing, [], `PG 建表文件缺表（src 共 ${srcTables.size} 张）：\n  ${missing.join('\n  ')}`)
})

test('src 里的每条 ALTER TABLE ADD COLUMN 补列都已落到两个 PG 建表文件', () => {
  const srcTexts = listTsFiles(SRC_DIR).map((path) => ({ path, text: readFileSync(path, 'utf8') }))
  const pairs = collectColumnPairs(srcTexts)
  // 防扫描失效：旧库补列 applicability（触发过 PG 现场缺列）必须被扫到。
  assert.ok(
    pairs.some((pair) => pair.table === 'project_profile' && pair.column === 'applicability'),
    '列扫描逻辑失效：project_profile.applicability 没被扫到',
  )

  const missing: string[] = []
  for (const { table, column } of pairs) {
    for (const path of PG_FILES) {
      if (!columnPresentIn(readFileSync(path, 'utf8'), table, column)) {
        missing.push(`${table}.${column} <- ${path}`)
      }
    }
  }
  assert.deepEqual(missing, [], `PG 建表文件缺列（src 共 ${pairs.length} 个补列点）：\n  ${missing.join('\n  ')}`)
})
