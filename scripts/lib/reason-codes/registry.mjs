// FAL-14：失败原因码登记册的生成与比对。纯函数，不读写文件系统。

const byCode = (a, b) => a.code.localeCompare(b.code);
const byLocation = (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.form.localeCompare(b.form);

/** 按码聚合扫描结果（保持出现位置列表），供 buildRegistry 与 compareRegistry 复用。 */
function groupByCode(scanResult) {
  const grouped = new Map();
  for (const source of scanResult) {
    const sources = grouped.get(source.code) ?? [];
    if (sources.length === 0) grouped.set(source.code, sources);
    sources.push({ file: source.file, line: source.line, form: source.form });
  }
  return grouped;
}

/** buildRegistry(scanResult, g0Rows, meta)：按码聚合扫描结果、对照 G0 行补语义与 HTTP，
 *  返回按码排序的登记册对象并标注 g0OnlyCodes；meta = { generatedAt, gitHead, scope }。 */
export function buildRegistry(scanResult, g0Rows, meta) {
  const g0ByCode = new Map(g0Rows.map((row) => [row.code, row]));
  const grouped = groupByCode(scanResult);
  const entries = [...grouped.entries()].map(([code, sources]) => {
    const g0 = g0ByCode.get(code);
    return {
      code,
      inG0Table: g0 !== undefined,
      semantics: g0?.semantics ?? null,
      http: g0?.http ?? null,
      sources: sources.sort(byLocation),
    };
  }).sort(byCode);
  const g0OnlyCodes = [...new Set(g0Rows.map((row) => row.code))].filter((code) => !grouped.has(code)).sort();
  return {
    schema: 'dsh.reason-code-registry/1',
    generatedAt: meta.generatedAt,
    gitHead: meta.gitHead,
    scope: meta.scope,
    entries,
    g0OnlyCodes,
  };
}

/** compareRegistry(registry, scanResult)：代码里有而清单没有 → unexpected（含位置，
 *  即未登记的新码）；清单里有而代码已没有 → stale（过期条目）；两者皆空即一致。 */
export function compareRegistry(registry, scanResult) {
  const registered = new Set(registry.entries.map((entry) => entry.code));
  const current = groupByCode(scanResult);
  const unexpected = [...current.entries()]
    .filter(([code]) => !registered.has(code))
    .map(([code, sources]) => ({ code, sources }))
    .sort(byCode);
  const stale = registry.entries
    .filter((entry) => !current.has(entry.code))
    .map((entry) => ({ code: entry.code, sources: entry.sources }))
    .sort(byCode);
  return { unexpected, stale };
}
