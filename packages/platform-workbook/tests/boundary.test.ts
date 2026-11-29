/** Workbook reader boundary tests: path traversal, encrypted, vba, oversized, invalid zip.
 *  These lock the §8 technical-correctness guards (no silent drop, no zip-slip, no macro
 *  execution, resource limits). Synthetic fixtures only — no real clinical data. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Workbook, WorkbookError } from '../src/index.ts';

const zip = (entries: Array<{ name: string; body?: string; encrypted?: boolean; vba?: boolean }>): Buffer => {
  // Minimal stored-only zip writer for fixtures. Not a full zip implementation.
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const body = Buffer.from(e.body ?? '', 'utf8');
    const crc = 0; // fixtures don't verify crc
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(e.encrypted ? 1 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(e.encrypted ? 1 : 0, 8);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(body.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += local.length + name.length + body.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuf, end]);
};

test('rejects path traversal entry (zip-slip)', async () => {
  const buf = zip([{ name: '../evil.txt', body: 'x' }]);
  await assert.rejects(() => Workbook.open(buf), (e) => e instanceof WorkbookError && e.code === 'UNSAFE_ARCHIVE');
});

test('rejects absolute path entry', async () => {
  const buf = zip([{ name: '/etc/passwd', body: 'x' }]);
  await assert.rejects(() => Workbook.open(buf), (e) => e instanceof WorkbookError && e.code === 'UNSAFE_ARCHIVE');
});

test('rejects windows drive-letter entry', async () => {
  const buf = zip([{ name: 'C:evil', body: 'x' }]);
  await assert.rejects(() => Workbook.open(buf), (e) => e instanceof WorkbookError && e.code === 'UNSAFE_ARCHIVE');
});

test('rejects encrypted entry', async () => {
  const buf = zip([{ name: 'xl/workbook.xml', body: '<x/>', encrypted: true }]);
  await assert.rejects(() => Workbook.open(buf), (e) => e instanceof WorkbookError && e.code === 'UNSAFE_ARCHIVE');
});

test('rejects vbaProject.bin (macro)', async () => {
  const buf = zip([{ name: 'xl/vbaProject.bin', body: 'x' }]);
  await assert.rejects(() => Workbook.open(buf), (e) => e instanceof WorkbookError && e.code === 'UNSAFE_ARCHIVE');
});

test('rejects archive larger than MAX_ARCHIVE', async () => {
  const big = Buffer.alloc(16 * 1024 * 1024 + 1);
  await assert.rejects(() => Workbook.open(big), (e) => e instanceof WorkbookError && e.code === 'ARCHIVE_TOO_LARGE');
});

test('rejects non-zip buffer', async () => {
  await assert.rejects(() => Workbook.open(Buffer.from('not a zip')), (e) => e instanceof WorkbookError && e.code === 'INVALID_XLSX');
});

test('rejects duplicate entry names (case-insensitive)', async () => {
  const buf = zip([{ name: 'xl/workbook.xml', body: '<x/>' }, { name: 'XL/WORKBOOK.XML', body: '<y/>' }]);
  await assert.rejects(() => Workbook.open(buf), (e) => e instanceof WorkbookError && e.code === 'UNSAFE_ARCHIVE');
});

test('opens a minimal valid workbook and lists sheets', async () => {
  const wbXml = `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="S1" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>`;
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  const buf = zip([
    { name: 'xl/workbook.xml', body: wbXml },
    { name: 'xl/_rels/workbook.xml.rels', body: rels },
    { name: 'xl/worksheets/sheet1.xml', body: '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>hi</t></is></c></row></sheetData></worksheet>' },
  ]);
  const wb = await Workbook.open(buf);
  try {
    const sheets = await wb.listSheets();
    assert.equal(sheets.length, 1);
    assert.equal(sheets[0].name, 'S1');
    const { cells } = await wb.readSheet(sheets[0].id);
    const a1 = cells.find((c) => c.ref === 'A1');
    assert.ok(a1);
    assert.equal(a1.value, 'hi');
  } finally {
    wb.close();
  }
});