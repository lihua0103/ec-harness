/** tests/real-rave.test.ts — 真实 Rave 导出回归（合成化夹具）。
 *  夹具由 _als_gen_rescue/make_fixtures.mjs 从 4 个真实导出裁剪：结构（列名/列序/ss:Index 位移/
 *  空格占位/X 标记）保持原样，文本值合成化；期望计数在 manifest（<slug>.json）里固化。
 *  断言：①4 个夹具全部 parse 成功；②forms/fields/dictionaries/dictEntries 计数=夹具行数；
 *  ③PreText/HeaderText/SASLabel 填充数=manifest（防 ss:Index 串列）；④emit(parse(x)) 再 parse 恒等。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { raveAdapter } from '../src/edc/rave/adapter.ts';
import type { BuildSpec } from '../src/model/build-spec.ts';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const slugs = readdirSync(fixturesDir).filter((name) => name.endsWith('.xml')).map((name) => name.replace(/\.xml$/, '')).sort();

interface Manifest {
  gridSheet: string;
  gridOid: string;
  expect: {
    forms: number; fields: number; folders: number; dictionaries: number; dictEntries: number;
    pretext: number; headerText: number; sasLabel: number;
    matrix: { oid: string; name: string; formOids: string[] };
    formVisitCounts: Record<string, number>;
  };
}

const filled = (spec: BuildSpec, key: 'preText' | 'headerText' | 'sasLabel'): number =>
  spec.forms.reduce((n, form) => n + form.fields.filter((field) => field[key]).length, 0);

test('four real-derived fixtures all parse successfully (no throw)', async () => {
  assert.equal(slugs.length, 4);
  for (const slug of slugs) {
    const parsed = await raveAdapter.parseTemplate(readFileSync(join(fixturesDir, `${slug}.xml`)));
    assert.equal(parsed.edcFamily, 'rave');
    assert.ok(parsed.forms.length > 0, `${slug} forms`);
  }
});

for (const slug of slugs) {
  test(`${slug}: counts match fixture rows and text fill counts match manifest`, async () => {
    const manifest = JSON.parse(readFileSync(join(fixturesDir, `${slug}.json`), 'utf8')) as Manifest;
    const spec = await raveAdapter.parseTemplate(readFileSync(join(fixturesDir, `${slug}.xml`)));
    // 计数=夹具行数
    assert.equal(spec.forms.length, manifest.expect.forms, 'forms');
    assert.equal(spec.folders.length, manifest.expect.folders, 'folders');
    assert.equal(spec.dictionaries.length, manifest.expect.dictionaries, 'dictionaries');
    assert.equal(spec.dictionaries.reduce((n, dictionary) => n + dictionary.entries.length, 0), manifest.expect.dictEntries, 'dictEntries');
    assert.equal(spec.forms.reduce((n, form) => n + form.fields.length, 0), manifest.expect.fields, 'fields');
    // 文案填充数（防 ss:Index 串列）
    assert.equal(filled(spec, 'preText'), manifest.expect.pretext, 'preText');
    assert.equal(filled(spec, 'headerText'), manifest.expect.headerText, 'headerText');
    assert.equal(filled(spec, 'sasLabel'), manifest.expect.sasLabel, 'sasLabel');
    // 矩阵网格
    assert.equal(spec.matrices.length, 1);
    assert.deepEqual(
      { oid: spec.matrices[0].oid, name: spec.matrices[0].name, formOids: spec.matrices[0].formOids },
      manifest.expect.matrix,
    );
    for (const [oid, count] of Object.entries(manifest.expect.formVisitCounts)) {
      assert.equal(spec.draftMeta.formVisitCounts[oid], count, `formVisitCounts[${oid}]`);
    }
  });

  test(`${slug}: emit(parse(x)) parses back identical`, async () => {
    const first = await raveAdapter.parseTemplate(readFileSync(join(fixturesDir, `${slug}.xml`)));
    const emitted = await raveAdapter.emit(first);
    const second = await raveAdapter.parseTemplate(emitted);
    assert.equal(JSON.stringify(second), JSON.stringify(first), 'parse∘emit∘parse identity');
  });
}
