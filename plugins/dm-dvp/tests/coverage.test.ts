/** 锚点驱动应写清单与对账门禁（缺陷 f）单测：封闭形状解析、三分账对账、量级护栏、T1 物化。
 *  口径见 docs/DVP-RULE-COUNTING-SPEC.md；全部合成夹具，不读真实项目。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCoverageManifest,
  reconcileCoverage,
  materializeUniversalRules,
  pageRulesFromSections,
} from '../src/coverage.ts';
import { coerceRuleInput } from '../src/rules.ts';
import { parseWorkbookInputJson } from '../src/input.ts';
import { writeDvpWorkbook, type RegistryTemplate } from '../src/write.ts';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const manifestOf = (anchors: unknown[], over: Record<string, unknown> = {}) =>
  ({ schemaVersion: 1, kind: 'dvp-coverage-manifest', roundId: 'R2', anchors, ...over });

const anchor = (over: Record<string, unknown>) => ({
  anchorId: 'ANC-001', page: 'EditChecks', source: 'ALS', ref: 'ALS-001', title: '合成锚点', ...over,
});

test('清单封闭形状解析：未知键硬拒、anchorId 去重、page/source/pattern 枚举校验', () => {
  assert.equal(parseCoverageManifest(manifestOf([anchor({})])).anchors.length, 1);
  // 未知键硬拒（门禁依据不做宽容归一）。
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({}), { ...anchor({ anchorId: 'ANC-002' }), surprise: 1 }])), /未识别键/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({}), anchor({})])), /anchorId 重复/);
  assert.throws(() => parseCoverageManifest({ schemaVersion: 2, kind: 'dvp-coverage-manifest', anchors: [anchor({})] }), /schemaVersion/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({ page: 'NoPage' })])), /page 不在枚举/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({ source: 'GOSSIP' })])), /source 不在枚举/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({ pattern: { kind: 'MAGIC', field: 'X' } })])), /pattern.kind 不在固定模式枚举/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({ pattern: { kind: 'DATE_ORDER', field: 'A' } })])), /DATE_ORDER 需要 secondField/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({ pattern: { kind: 'RANGE_NUMERIC', field: 'A' } })])), /RANGE_NUMERIC 需要 min\/max/);
  assert.throws(() => parseCoverageManifest(manifestOf([])), /非空数组/);
});

test('对账三分账：anchorRef 命中、id==ref 命中、锚漏写/锚外写分账正确', () => {
  const manifest = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'ANC-001', ref: 'ALS-001' }),
    anchor({ anchorId: 'ANC-002', ref: 'ALS-002' }),
    anchor({ anchorId: 'ANC-003', ref: 'ALS-003' }),
  ]));
  const rules = {
    EditChecks: [
      { id: 'EC-1', anchorRef: 'ANC-001' },
      { id: 'ALS-002' },                    // id == ref 命中
    ],
  };
  const result = reconcileCoverage(manifest, rules);
  const row = result.rows.find((r) => r.page === 'EditChecks')!;
  assert.equal(row.anchors, 3);
  assert.equal(row.written, 2);
  assert.equal(row.matched, 2);
  assert.deepEqual(row.anchorMissing, ['ANC-003'], '锚漏写=清单有簿上无');
  assert.deepEqual(row.uncovered, [], '两条规则分别经 anchorRef/id==ref 命中，无锚外写');
  // 锚外写：规则的 anchorRef 与 id 都对不上任何锚点。
  const withExtra = reconcileCoverage(manifest, { EditChecks: [...rules.EditChecks!, { id: 'EC-X', anchorRef: 'ANC-404' }] });
  assert.deepEqual(withExtra.rows.find((r) => r.page === 'EditChecks')!.uncovered, ['EC-X']);
});

test('量级护栏：已写/锚点 <50% 直接 FAIL；NA 页（无锚点）不参与', () => {
  const manifest = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'A1', ref: 'R1' }), anchor({ anchorId: 'A2', ref: 'R2' }),
    anchor({ anchorId: 'A3', ref: 'R3' }), anchor({ anchorId: 'A4', ref: 'R4' }),
  ]));
  const sparse = reconcileCoverage(manifest, { EditChecks: [{ id: 'R1' }] });
  const row = sparse.rows.find((r) => r.page === 'EditChecks')!;
  assert.equal(row.guardrail, 'FAIL', '1/4=25% <50%');
  assert.equal(sparse.guardrailFail, true);
  const dense = reconcileCoverage(manifest, { EditChecks: [{ id: 'R1' }, { id: 'R2' }, { id: 'R3' }, { id: 'R4' }] });
  assert.equal(dense.rows.find((r) => r.page === 'EditChecks')!.guardrail, 'PASS');
  // 无锚点页 NA：有规则时只提示不拦截。
  const noAnchor = reconcileCoverage(parseCoverageManifest(manifestOf([anchor({ anchorId: 'A1', ref: 'R1' })])), {
    EditChecks: [{ id: 'R1' }],
    Dynamic: [{ id: 'DY-1' }],
  });
  assert.equal(noAnchor.rows.find((r) => r.page === 'Dynamic')!.guardrail, 'NA');
  assert.ok(noAnchor.notices.some((n) => n.startsWith('COVERAGE_NO_ANCHORS:Dynamic')));
});

test('T1 物化：pattern 锚点产出确定性规则 IR（带 anchorRef），未声明 pattern 的留在 unmaterialized', () => {
  const manifest = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'U1', source: 'UNIVERSAL', pattern: { kind: 'MISSING_REQUIRED', field: 'AE.AE_SERIOUS' } }),
    anchor({ anchorId: 'U2', source: 'UNIVERSAL', pattern: { kind: 'DATE_ORDER', field: 'AE.AE_STARTAT', secondField: 'AE.AE_ENDAT' } }),
    anchor({ anchorId: 'U3', source: 'UNIVERSAL', pattern: { kind: 'RANGE_NUMERIC', field: 'VS.VS_RES', min: 0, max: 200 } }),
    anchor({ anchorId: 'M1', source: 'ALS', ref: 'ALS-9', title: '模型编写空间' }),
  ]));
  const { rules, unmaterialized } = materializeUniversalRules(manifest);
  assert.equal(rules.length, 3);
  assert.deepEqual(unmaterialized, ['M1'], '未声明 pattern 的锚点不物化');
  const missing = rules.find((r) => r.anchorRef === 'U1')!;
  assert.equal(missing.queryType, 'Missing');
  assert.equal(missing.logic, 'AE.AE_SERIOUS is missing');
  const dateOrder = rules.find((r) => r.anchorRef === 'U2')!;
  assert.equal(dateOrder.logic, 'AE.AE_STARTAT > AE.AE_ENDAT', '仅当日期顺序违反 <= 时触发核查');
  const range = rules.find((r) => r.anchorRef === 'U3')!;
  assert.equal(range.logic, 'VS.VS_RES < 0 OR VS.VS_RES > 200');
  for (const r of rules) assert.ok(r.id.startsWith('U-'), '物化规则带 U- 前缀 id');
});

test('pageRulesFromSections：anchorRef 与 id 从写簿各区 IR 抽取（fieldLevel 用 fieldOid）', () => {
  const rules = pageRulesFromSections({
    crossField: [coerceRuleInput({ id: 'EC-1', anchorRef: 'ANC-001', queryType: 'Missing', discrepancyText: 'x', logic: 'A is missing' })],
    fieldLevel: [{ fieldOid: 'F.OID', anchorRef: 'ANC-002' }],
  });
  assert.deepEqual(rules.EditChecks, [{ id: 'EC-1', anchorRef: 'ANC-001' }]);
  assert.deepEqual(rules.FieldEditChecks, [{ id: 'F.OID', anchorRef: 'ANC-002' }]);
});

// ── 写簿门禁集成：coverage 内联/文件引用 + 护栏拒绝 + registry 回执 ──
function tempWorkspace(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-coverage-ws-'));
  mkdirSync(join(dir, 'gen'), { recursive: true });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const docWithRules = (anchorRefs: string[]) => JSON.stringify({
  crossField: anchorRefs.map((ref, i) => ({
    id: `EC-${i}`, formName: 'AE', targetField: `AE.F${i}`, queryType: 'Missing',
    discrepancyText: '缺失，请核查', logic: `AE.F${i} is missing`, ...(ref ? { anchorRef: ref } : {}),
  })),
});

test('写簿 coverage 门禁：护栏 FAIL 拒绝写盘；对账回执进 notices（锚漏写/锚外写逐条）', () => {
  const ws = tempWorkspace();
  try {
    const manifest = manifestOf([
      anchor({ anchorId: 'A1', ref: 'ALS-1' }), anchor({ anchorId: 'A2', ref: 'ALS-2' }),
      anchor({ anchorId: 'A3', ref: 'ALS-3' }), anchor({ anchorId: 'A4', ref: 'ALS-4' }),
    ]);
    // 只写 1/4 → 护栏 FAIL，拒绝写盘。
    let code = '';
    try {
      writeDvpWorkbook(ws.dir, join('gen', 'out.xlsx'), JSON.stringify({ coverage: manifest, ...JSON.parse(docWithRules(['A1'])) }));
    } catch (error) {
      code = (error as { code?: string }).code ?? '';
    }
    assert.equal(code, 'COVERAGE_GUARDRAIL_FAIL', '量级护栏硬拒（40 条 vs 300 条式巨差第一秒被抓）');
    // 写满 4/4 → PASS，回执带对账结果。
    const ok = writeDvpWorkbook(ws.dir, join('gen', 'out.xlsx'), JSON.stringify({ coverage: manifest, ...JSON.parse(docWithRules(['A1', 'A2', 'A3', 'A4'])) }));
    assert.ok(ok.coverage, '回执带 coverage 对账');
    assert.equal(ok.coverage!.guardrailFail, false);
    assert.equal(ok.coverage!.totals.matched, 4);
    assert.ok(ok.notices.some((n) => n.startsWith('COVERAGE_RECONCILE:')));
    // 锚外写：多写一条清单外的规则 → 逐条进 notices，不静默。
    const extra = writeDvpWorkbook(ws.dir, join('gen', 'out2.xlsx'), JSON.stringify({
      coverage: manifest,
      ...JSON.parse(docWithRules(['A1', 'A2', 'A3', 'A4'])),
      crossField: [
        ...JSON.parse(docWithRules(['A1', 'A2', 'A3', 'A4'])).crossField,
        { id: 'EC-EXTRA', formName: 'AE', targetField: 'AE.FX', queryType: 'Missing', discrepancyText: 'x', logic: 'AE.FX is missing' },
      ],
    }));
    assert.ok(extra.notices.some((n) => n.startsWith('COVERAGE_UNCOVERED_RULES:EditChecks:EC-EXTRA')), '锚外写逐条暴露');
  } finally {
    ws.cleanup();
  }
});

test('coverage 文件引用：相对 directory、越界拒绝；dm_dvp_coverage_plan 同款解析', () => {
  const ws = tempWorkspace();
  try {
    const manifest = manifestOf([anchor({ anchorId: 'A1', ref: 'ALS-1' })]);
    writeFileSync(join(ws.dir, 'coverage.json'), JSON.stringify(manifest));
    const doc = JSON.stringify({ coverage: 'coverage.json', ...JSON.parse(docWithRules(['A1'])) });
    const result = writeDvpWorkbook(ws.dir, join('gen', 'out.xlsx'), doc);
    assert.ok(result.coverage && result.coverage.totals.anchors === 1);
    // 越界引用拒绝。
    let code = '';
    try {
      writeDvpWorkbook(ws.dir, join('gen', 'out2.xlsx'), JSON.stringify({ coverage: '../outside.json' }));
    } catch (error) {
      code = (error as { code?: string }).code ?? '';
    }
    assert.equal(code, 'COVERAGE_REF_OUTSIDE_DIRECTORY');
  } finally {
    ws.cleanup();
  }
});

test('模板注册表解析（缺陷 c）：resolveTemplate 注入时母本落缓存文件并回执指纹；注册表空显式失败', () => {
  const ws = tempWorkspace();
  try {
    // ① 注册表空 → TEMPLATE_REGISTRY_EMPTY 显式失败（不静默降级骨架）。
    let code = '';
    try {
      writeDvpWorkbook(ws.dir, join('gen', 'out.xlsx'), docWithRules([]), { resolveTemplate: () => undefined });
    } catch (error) {
      code = (error as { code?: string }).code ?? '';
    }
    assert.equal(code, 'TEMPLATE_REGISTRY_EMPTY');
    // ② 有版本：缓存文件落 .dvp-template-cache、移植回执带注册表版本与 sha256。
    // 用带骨架行的母本（表头下仅空骨架行）+ 一条生成规则，移植后零残留，满足写簿落盘门。
    const registryAsset = minimalMotherWithSkeletonBase64();
    const registryTemplate: RegistryTemplate = {
      assetBase64: registryAsset,
      version: 3,
      sha256: createHash('sha256').update(Buffer.from(registryAsset, 'base64')).digest('hex'),
      sourceProject: 'SYN-001',
      pinnedVersion: null,
    };
    const docWithMapping = JSON.stringify({
      ...JSON.parse(docWithRules(['A1'])),
      template: { templateMapping: [{ templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks', headerRows: 1 }] },
    });
    const result = writeDvpWorkbook(ws.dir, join('gen', 'out3.xlsx'), docWithMapping, { resolveTemplate: () => registryTemplate });
    assert.ok(result.registry, '回执带 registry');
    assert.equal(result.registry!.version, 3);
    assert.equal(result.registry!.sha256, registryTemplate.sha256);
    assert.equal(existsSync(join(ws.dir, '.dvp-template-cache')), false, '注册表母本不落工作区磁盘（防通用 shell 读取已交付 DVP）');
    assert.equal(result.template!.templatePath, `registry:v3:${registryTemplate.sha256}`, '模板回执指向内存注册表资产');
    assert.ok(result.template, '注册表模板走了母本移植路径');
    assert.ok(result.notices.some((n) => n.startsWith('TEMPLATE_REGISTRY:v3:')));
    // ③ 显式 templatePath 优先：resolveTemplate 不会被调用（模板缺失也不影响显式路径）。
    writeFileSync(join(ws.dir, 'mother.xlsx'), Buffer.from(minimalMotherWithSkeletonBase64(), 'base64'));
    const explicit = JSON.stringify({ template: { templatePath: 'mother.xlsx', templateMapping: [{ templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks', headerRows: 1 }] }, crossField: [{ id: 'EC-0', formName: 'AE', targetField: 'AE.F0', queryType: 'Missing', discrepancyText: '缺失，请核查', logic: 'AE.F0 is missing' }] });
    const r2 = writeDvpWorkbook(ws.dir, join('gen', 'out4.xlsx'), explicit, { resolveTemplate: () => undefined });
    assert.equal(r2.registry, undefined, '显式 templatePath 不走注册表');
    // ④ useRegistry=false 恢复骨架路径（不触注册表）。
    const off = JSON.stringify({ template: { useRegistry: false }, crossField: [] });
    const r3 = writeDvpWorkbook(ws.dir, join('gen', 'out5.xlsx'), off, { resolveTemplate: () => undefined });
    assert.equal(r3.registry, undefined);
  } finally {
    ws.cleanup();
  }
});

/** 最小母本 xlsx（含 Edit Checks 页头，供移植映射）base64。 */
function minimalMotherXlsxBase64(): string {
  // 与比对器同款最小写出逻辑：单页 Edit Checks，表头 + 一条母本数据行。
  const sheets = [{ name: 'Edit Checks', rows: [['规则编号', '检查变量', '判定逻辑', '差异文本'], ['MOTHER-1', 'X.X1', 'X.X1 is missing', '母本行（将被剔除）']] }];
  // 直接内嵌最小写出器（避免跨脚本 import；独立小函数）。
  const { writeMinimalXlsxForPlugin } = minimalWriter();
  return Buffer.from(writeMinimalXlsxForPlugin(sheets)).toString('base64');
}

/** 带骨架行（空值）的最小母本：映射成功页表头下仅骨架行，移植后零残留，满足写簿落盘门。
 *  表头用与 docWithRules 生成规则列语义可匹配的英文名。 */
function minimalMotherWithSkeletonBase64(): string {
  const sheets = [{ name: 'Edit Checks', rows: [['Unique ID', 'Form Name', 'Query Targeted Field', 'Logic'], ['', '', '', '']] }];
  const { writeMinimalXlsxForPlugin } = minimalWriter();
  return Buffer.from(writeMinimalXlsxForPlugin(sheets)).toString('base64');
}
function minimalWriter() {
  // 与 scripts/dvp-round-comparison.mjs 的 writeMinimalXlsx 相同的 STORED zip 结构（子集复制，避免脚本依赖）。
  const crcTable = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
  const crc32 = (buf: Buffer) => { let crc = -1; for (const b of buf) crc = (crc >>> 8) ^ crcTable[(crc ^ b) & 0xff]; return (crc ^ -1) >>> 0; };
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const colLetter = (i: number) => { let s = ''; i += 1; while (i > 0) { s = String.fromCharCode(65 + ((i - 1) % 26)) + s; i = Math.floor((i - 1) / 26); } return s; };
  const writeMinimalXlsxForPlugin = (sheets: Array<{ name: string; rows: string[][] }>): Buffer => {
    const shared: string[] = [];
    const si = (v: string) => { const i = shared.indexOf(v); if (i >= 0) return i; shared.push(v); return shared.length - 1; };
    const files = new Map<string, string>();
    files.set('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
    files.set('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
    files.set('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`);
    files.set('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`);
    files.set('xl/sharedStrings.xml', `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${shared.map((s) => `<si><t>${esc(s)}</t></si>`).join('')}</sst>`);
    sheets.forEach((sheet, i) => {
      const rowsXml = sheet.rows.map((cells, ri) => `<row r="${ri + 1}">${cells.map((v, ci) => v === '' ? '' : `<c r="${colLetter(ci)}${ri + 1}" t="s"><v>${si(String(v))}</v></c>`).join('')}</row>`).join('');
      files.set(`xl/worksheets/sheet${i + 1}.xml`, `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`);
    });
    const chunks: Buffer[] = []; const central: Buffer[] = []; let offset = 0;
    for (const [name, content] of files) {
      const data = Buffer.from(content, 'utf8'); const nameBytes = Buffer.from(name, 'utf8');
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(crc32(data), 14);
      local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      chunks.push(local, nameBytes, data);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt32LE(crc32(data), 16);
      cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
      cd.writeUInt16LE(nameBytes.length, 28); cd.writeUInt32LE(offset, 42);
      central.push(cd, nameBytes);
      offset += 30 + nameBytes.length + data.length;
    }
    const centralBuf = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.size, 8);
    eocd.writeUInt16LE(files.size, 10); eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...chunks, centralBuf, eocd]);
  };
  return { writeMinimalXlsxForPlugin };
}
