// 直连脚本清单判定：纯函数，只比较扫描结果与受控清单，不做任何 IO。

/** 判定受控清单是否覆盖全部扫描结果且无脚本进入运行路径；registry 为清单条目数组，返回 verdict 与问题清单。 */
export function judgeDirectScripts(scanResult, registry, { reachableFiles = [] } = {}) {
  const problems = [];
  const registeredFiles = new Set();
  for (const entry of Array.isArray(registry) ? registry : []) {
    if (!entry || typeof entry.file !== 'string' || entry.file === '') {
      problems.push('清单里存在缺 file 的条目');
      continue;
    }
    if (registeredFiles.has(entry.file)) problems.push(`清单里重复登记：${entry.file}`);
    registeredFiles.add(entry.file);
  }
  const reachable = new Set(reachableFiles);
  const scannedFiles = new Set();
  for (const script of scanResult) {
    scannedFiles.add(script.file);
    if (!registeredFiles.has(script.file)) problems.push(`清单外新增直连脚本：${script.file}`);
    if (reachable.has(script.file)) problems.push(`直连脚本出现在运行路径：${script.file}`);
  }
  for (const file of registeredFiles) {
    if (!scannedFiles.has(file)) problems.push(`清单里的脚本已不存在：${file}`);
  }
  return { verdict: problems.length === 0 ? 'PASS' : 'FAIL', problems };
}
