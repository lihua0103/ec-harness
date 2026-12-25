/** 候选清单、对照指标与归因 totals 的读取与汇总（缺文件/畸形按稳定错误码返回，不抛错）。 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ATTRIBUTION_KEYS = ['t1', 't2', 't3', 'templateDrift', 'pluginDefect', 'unclassified'];

function readJsonFile(path) {
  if (!existsSync(path)) return { missing: true };
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return { invalid: true };
  }
}

/** 读取 round-<roundId>-candidates.json：返回 { items, error }；缺文件给 CANDIDATES_FILE_MISSING。 */
export function readCandidateManifest({ outputDir, roundId }) {
  const path = join(outputDir, `round-${roundId}-candidates.json`);
  const loaded = readJsonFile(path);
  if (loaded.missing) return { items: [], error: 'CANDIDATES_FILE_MISSING' };
  if (loaded.invalid || !Array.isArray(loaded.value)) return { items: [], error: 'CANDIDATES_FILE_INVALID' };
  const items = [];
  for (const raw of loaded.value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (typeof raw.knowledgeId !== 'string' || !raw.knowledgeId.trim()) continue;
    if (!Number.isSafeInteger(raw.revision) || raw.revision < 1) continue;
    items.push({
      knowledgeId: raw.knowledgeId.trim(),
      revision: raw.revision,
      title: typeof raw.title === 'string' ? raw.title : '',
      roleId: typeof raw.roleId === 'string' ? raw.roleId : '',
      method: typeof raw.method === 'string' ? raw.method : '',
    });
  }
  return { items, error: null };
}

/** 各角色候选数：roleId 为空记入 unknown。 */
export function countCandidatesByRole(items) {
  const counts = {};
  for (const item of Array.isArray(items) ? items : []) {
    const key = typeof item?.roleId === 'string' && item.roleId.trim() ? item.roleId.trim() : 'unknown';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

const REQUIRED_PAGE_COUNTS = ['matched', 'differing'];
const OPTIONAL_PAGE_COUNTS = ['baselineRows', 'generatedRows'];

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** PROD02：pages/页/计数字段严格校验，未知不推 0，空页合法但无比率。 */
function isValidCompareManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false;
  if (!Array.isArray(manifest.pages)) return false;
  const sums = { baselineRows: 0, generatedRows: 0, matched: 0, differing: 0 };
  for (const page of manifest.pages) {
    if (!page || typeof page !== 'object' || Array.isArray(page)) return false;
    for (const field of REQUIRED_PAGE_COUNTS) {
      if (!isCount(page[field])) return false;
    }
    for (const field of OPTIONAL_PAGE_COUNTS) {
      if (page[field] !== undefined && !isCount(page[field])) return false;
    }
    for (const field of Object.keys(sums)) {
      const value = page[field] ?? 0;
      if (sums[field] + value > Number.MAX_SAFE_INTEGER) return false;
      sums[field] += value;
    }
  }
  return sums.matched + sums.differing <= Number.MAX_SAFE_INTEGER;
}

function compareManifestInvalidError() {
  const error = new Error('COMPARE_MANIFEST_INVALID');
  error.code = 'COMPARE_MANIFEST_INVALID';
  return error;
}

function computeCompareMetrics(manifest) {
  const pages = manifest.pages;
  const sumOrNull = (field) => {
    let total = 0;
    for (const page of pages) {
      if (page[field] === undefined) return null;
      total += page[field];
    }
    return total;
  };
  const sumOf = (field) => pages.reduce((sum, page) => sum + page[field], 0);
  const totals = {
    baselineRows: sumOrNull('baselineRows'),
    generatedRows: sumOrNull('generatedRows'),
    matched: sumOf('matched'),
    differing: sumOf('differing'),
  };
  totals.union = totals.matched + totals.differing;
  return {
    roundId: manifest.roundId ?? null,
    baselineSha256: manifest.baseline?.sha256 ?? null,
    generatedSha256: manifest.generated?.sha256 ?? null,
    totals,
    matchRate: totals.union > 0 ? totals.matched / totals.union : null,
    diffRate: totals.union > 0 ? totals.differing / totals.union : null,
    pages: pages.map((page) => ({
      page: page.page ?? null,
      baselineRows: page.baselineRows === undefined ? null : page.baselineRows,
      generatedRows: page.generatedRows === undefined ? null : page.generatedRows,
      matched: page.matched,
      differing: page.differing,
    })),
    attribution: manifest.attribution ?? null,
  };
}

/** 汇总对照 manifest（round-<roundId>-diff.json）的指标；直调复用同一校验，畸形抛固定码。 */
export function summarizeCompareManifest(manifest) {
  if (!isValidCompareManifest(manifest)) throw compareManifestInvalidError();
  return computeCompareMetrics(manifest);
}

export function readCompareManifest({ outputDir, roundId }) {
  const path = join(outputDir, `round-${roundId}-diff.json`);
  const loaded = readJsonFile(path);
  if (loaded.missing) return { metrics: null, error: 'COMPARE_MANIFEST_MISSING' };
  if (loaded.invalid || !isValidCompareManifest(loaded.value)) {
    return { metrics: null, error: 'COMPARE_MANIFEST_INVALID' };
  }
  return { metrics: computeCompareMetrics(loaded.value), error: null };
}

/** 把归因文件（totals/attribution 对象，或 items/pairs 数组）归一为六项计数。 */
export function normalizeAttributionTotals(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const direct = raw.totals ?? raw.attribution;
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    const totals = {};
    for (const key of ATTRIBUTION_KEYS) totals[key] = Number.isFinite(direct[key]) ? direct[key] : 0;
    return totals;
  }
  const list = Array.isArray(raw) ? raw
    : Array.isArray(raw.items) ? raw.items
      : Array.isArray(raw.pairs) ? raw.pairs : null;
  if (list === null) return null;
  const totals = Object.fromEntries(ATTRIBUTION_KEYS.map((key) => [key, 0]));
  for (const item of list) {
    const cls = item && typeof item === 'object' ? item.class : undefined;
    if (typeof cls === 'string' && Object.hasOwn(totals, cls)) totals[cls] += 1;
    else totals.unclassified += 1;
  }
  return totals;
}

export function readAttributionTotals({ outputDir, roundId }) {
  const path = join(outputDir, `round-${roundId}-attribution.json`);
  const loaded = readJsonFile(path);
  if (loaded.missing) return { totals: null, error: 'ATTRIBUTION_MISSING' };
  if (loaded.invalid) return { totals: null, error: 'ATTRIBUTION_INVALID' };
  const totals = normalizeAttributionTotals(loaded.value);
  if (totals === null) return { totals: null, error: 'ATTRIBUTION_INVALID' };
  return { totals, error: null };
}
