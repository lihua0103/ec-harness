/** 知识合同：11 条种子全部通过平台 SafeSeed 封闭解析；knowledgeId/topics 与 knowledge/manifest.json
 *  逐条一致；族标签 cardMeta.appliesTo.edcFamilies 与 src 的 EDC_BUILD_SEED_FAMILIES 逐条一致；
 *  三个验证套件的固定用例全部按期望值通过。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseSafeSeed } from '@ec-clinical/platform-knowledge/safety';
import { edcBuildSeeds, EDC_BUILD_SEED_FAMILIES } from '../src/knowledge-seeds.ts';
import { edcBuildValidatorSuites } from '../src/knowledge-validators.ts';

interface ManifestSeed { knowledgeId: string; topics: string[] }

test('every seed parses as a platform SafeSeed (closed keys, card meta valid)', () => {
  assert.equal(edcBuildSeeds.length, 11);
  for (const seed of edcBuildSeeds) {
    const parsed = parseSafeSeed(JSON.parse(JSON.stringify(seed)));
    assert.ok(parsed, `seed ${seed.knowledgeId} must parse`);
    assert.ok(parsed!.cardMeta !== null, `seed ${seed.knowledgeId} must carry card meta`);
    assert.deepEqual(parsed!.cardMeta!.appliesTo.edcFamilies, seed.cardMeta!.appliesTo.edcFamilies);
  }
});

test('seed knowledgeId/topics agree with manifest and family tags with EDC_BUILD_SEED_FAMILIES', () => {
  const manifest = JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')) as { seeds: ManifestSeed[] };
  const byId = new Map(edcBuildSeeds.map((seed) => [seed.knowledgeId, seed]));
  assert.equal(manifest.seeds.length, edcBuildSeeds.length);
  for (const entry of manifest.seeds) {
    const seed = byId.get(entry.knowledgeId);
    assert.ok(seed, `manifest seed ${entry.knowledgeId} has a matching SafeSeed`);
    assert.deepEqual([...seed.topics], entry.topics);
    assert.deepEqual([...seed.cardMeta!.appliesTo.edcFamilies], [...(EDC_BUILD_SEED_FAMILIES[entry.knowledgeId] ?? [])]);
  }
});

test(' rave seeds are rave-tagged, generic seeds are wildcard-tagged', () => {
  const families = (id: string) => edcBuildSeeds.find((seed) => seed.knowledgeId === id)!.cardMeta!.appliesTo.edcFamilies;
  assert.deepEqual(families('edc-build.rave.structure-draft-first'), ['rave']);
  assert.deepEqual(families('edc-build.rave.spreadsheetml-index-shift'), ['rave']);
  assert.deepEqual(families('edc-build.convention.conventional-controls'), ['any']);
  assert.deepEqual(families('edc-build.convention.draft-naming'), ['any']);
});

test('all validator suite cases reproduce their fixed expected values', async () => {
  assert.deepEqual(edcBuildValidatorSuites.map((suite) => suite.id), ['V_CONV_DRAFT', 'V_CONV_PRETEXT', 'V_OID_LEN']);
  for (const suite of edcBuildValidatorSuites) {
    for (const testCase of suite.cases) {
      const actual = await suite.execute({} as never, testCase);
      assert.deepEqual(actual, testCase.expected, `${suite.id}/${testCase.id}`);
    }
  }
});
