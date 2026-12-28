/** 智能体说明（EDC 构建师 skill）与临床业务标准种子合同：
 *  skill 随插件注册、正文覆盖必需约束且不含凭据/本机路径；三条标准种子存在、来源齐全，
 *  manifest 通过平台 parseKnowledgeManifest 解析并与 knowledge-seeds.ts 逐条一致。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseKnowledgeManifest } from '@ec-clinical/platform-knowledge';
import { parseSafeSeed } from '@ec-clinical/platform-knowledge/safety';
import { apply } from '../src/index.ts';
import { EDC_BUILD_SKILL_CONTENT, EDC_BUILD_SKILL_DESCRIPTION } from '../src/skill.ts';
import {
  edcBuildSeeds,
  EDC_BUILD_SEED_FAMILIES,
  EDC_BUILD_SEED_TOPICS,
} from '../src/knowledge-seeds.ts';

interface SkillRegistration {
  name: string;
  description: string;
  content: string;
  source?: string;
  invocation?: { modelInvocable: boolean; userInvocable: boolean };
}

interface FakeCtxOptions {
  withSkills?: boolean;
}

function makePlugin(options: FakeCtxOptions = {}): { skills: SkillRegistration[]; toolNames: string[] } {
  const skills: SkillRegistration[] = [];
  const toolNames: string[] = [];
  const knowledge = {
    registerAgentManifest: () => () => {},
    registerValidator: () => () => {},
    importSeeds: () => ({ accepted: 0 }),
  };
  const ctx = {
    tools: { register: (tool: { name: string }) => toolNames.push(tool.name) },
    effect: () => {},
    clinicalKnowledge: knowledge,
    ...(options.withSkills === false
      ? {}
      : { skills: { register: (skill: SkillRegistration) => { skills.push(skill); return () => {}; } } }),
  };
  apply(ctx as unknown as Parameters<typeof apply>[0]);
  return { skills, toolNames };
}

const NEW_SEEDS = [
  {
    knowledgeId: 'edc-build.standards.cdash-sdtm-naming',
    topics: ['edc-build', 'standards', 'database-design'],
    sources: [
      'https://www.cdisc.org/standards/foundational/sdtmig/sdtmig-v3-3/html',
      'https://www.cdisc.org/standards/foundational/cdash',
      'https://www.cdisc.org/kb/articles/cdisc-published/short-history-cdisc-and-sas-transport-files',
    ],
  },
  {
    knowledgeId: 'edc-build.standards.iso8601-ct',
    topics: ['edc-build', 'standards', 'convention'],
    sources: [
      'https://www.cdisc.org/standards/foundational/sdtmig/sdtmig-v3-3/html',
      'https://evs.nci.nih.gov/ftp1/CDISC/SDTM/SDTM%20Terminology.txt',
    ],
  },
  {
    knowledgeId: 'edc-build.standards.visit-structure',
    topics: ['edc-build', 'standards', 'database-design'],
    sources: ['https://www.cdisc.org/standards/foundational/sdtmig/sdtmig-v3-3/html'],
  },
] as const;

test('apply registers the EDC builder skill with id edc-build and bundled content', () => {
  const { skills } = makePlugin();
  assert.equal(skills.length, 1);
  const skill = skills[0]!;
  assert.equal(skill.name, 'edc-build');
  assert.match(skill.description, /EDC 构建师/);
  assert.equal(skill.description, EDC_BUILD_SKILL_DESCRIPTION);
  assert.equal(skill.content, EDC_BUILD_SKILL_CONTENT);
  assert.equal(skill.source, 'bundled');
  assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: true });
});

test('skill body covers role, inputs, no-manual-read rule, flow, standards, EDC family and learning steps within 45 lines', () => {
  const content = EDC_BUILD_SKILL_CONTENT;
  assert.ok(content.split('\n').length <= 45, `skill 正文 ${content.split('\n').length} 行超过 45 行`);
  for (const phrase of [
    'EDC 构建师',
    'DBD',
    'dm_dvp_read_protocol',
    'dm_dvp_read_workbook',
    'docx',
    '.xls',
    '受阻项',
    '生成之前不得读取',
    'edc_build_from_design',
    'edc_build_reconcile',
    'specSummary',
    'warnings',
    '人工审核',
    'NOT DONE',
    '^[A-Z][A-Z0-9]{0,7}$',
    'EDC_ADAPTER_NOT_IMPLEMENTED',
    'edc_build_als_normalize',
    'edc_build_benchmark',
    '19 维',
    'edc_build_als_diff',
    '三分账',
    't2',
    'edc_build_knowledge_capture',
    '不得照抄字段名、标识与原文',
  ]) {
    assert.ok(content.includes(phrase), `skill 正文缺少必需内容：${phrase}`);
  }
});

test('skill body compresses each clinical standard and the Rave ALS convention', () => {
  const content = EDC_BUILD_SKILL_CONTENT;
  for (const phrase of [
    '--TERM',
    '--TRT',
    '--TESTCD',
    'ISO 8601',
    'SEX',
    'UCUM',
    'Subject Visits',
    'VISITNUM',
    'VISIT',
    'CDASH',
    'AEMODIFY',
    'AEDECOD',
    'AEBODSYS',
    'CMDECOD',
    'CMCLAS',
    'MedDRA',
    'WHODrug',
    'SAS V5',
    'DEV_',
    'PreText',
    'HeaderText',
    'HelpText',
  ]) {
    assert.ok(content.includes(phrase), `skill 正文缺少标准要点：${phrase}`);
  }
});

test('skill and seeds omit unverified visit statements and flag CDASH mapping for confirmation', () => {
  const skill = EDC_BUILD_SKILL_CONTENT;
  assert.equal(skill.includes('VISITDY'), false);
  assert.equal(skill.includes('试验访视（TV）'), false);
  assert.ok(skill.includes('CDASH 到 SDTM 映射有时复杂，不能假定逐一等同（待临床专家确认）'));
  const namingSeed = edcBuildSeeds.find((entry) => entry.knowledgeId === 'edc-build.standards.cdash-sdtm-naming')!;
  assert.ok(namingSeed.abstraction.method.includes('不能假定逐一等同，设计时逐字段核对映射关系（待临床专家确认）'));
  const visitSeed = edcBuildSeeds.find((entry) => entry.knowledgeId === 'edc-build.standards.visit-structure')!;
  const visitMethod = visitSeed.abstraction.method;
  assert.ok(visitMethod.includes('核心变量有 VISITNUM、VISIT'));
  assert.equal(visitMethod.includes('VISITDY'), false);
  assert.equal(visitMethod.includes('计划访视的取值必须与试验访视（TV）定义一致'), false);
});

test('skill body contains no token, password or local filesystem path', () => {
  const content = EDC_BUILD_SKILL_CONTENT;
  assert.doesNotMatch(content, /token|密码|password|passwd|secret|api[_-]?key|bearer/i);
  assert.doesNotMatch(content, /[A-Za-z]:[\\/]/);
  assert.doesNotMatch(content, /(?:^|[\s`'"(])(?:\/Users\/|\/home\/|\/tmp\/|\/var\/)/);
  assert.doesNotMatch(content, /file:\/\//);
});

test('the three standards seeds exist with standards topic, sources and visit-confirmation note', () => {
  for (const expected of NEW_SEEDS) {
    const seed = edcBuildSeeds.find((entry) => entry.knowledgeId === expected.knowledgeId);
    assert.ok(seed, `缺少种子 ${expected.knowledgeId}`);
    assert.deepEqual([...seed.topics], [...expected.topics]);
    assert.ok(seed.topics.includes('standards'));
    for (const source of expected.sources) {
      assert.ok(seed.abstraction.method.includes(source), `${expected.knowledgeId} 缺少来源 ${source}`);
    }
    const parsed = parseSafeSeed(JSON.parse(JSON.stringify(seed)));
    assert.ok(parsed, `${expected.knowledgeId} 必须通过平台 SafeSeed 封闭解析`);
    assert.deepEqual([...parsed!.cardMeta!.appliesTo.edcFamilies], ['any']);
  }
  const visitSeed = edcBuildSeeds.find((entry) => entry.knowledgeId === 'edc-build.standards.visit-structure')!;
  const visitText = [
    visitSeed.abstraction.method,
    ...visitSeed.abstraction.limitations,
  ].join('\n');
  assert.match(visitText, /访视短码与全名对照/);
  assert.match(visitText, /单列并全库一致/);
  assert.ok(visitText.includes('待临床专家确认'));
});

test('manifest parses with platform parser and matches seeds topics and families', () => {
  const raw = JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')) as unknown;
  assert.equal(typeof parseKnowledgeManifest, 'function');
  const manifest = parseKnowledgeManifest(raw);
  assert.equal(manifest.pluginId, 'edc-build');
  assert.ok(manifest.taxonomy.topics.includes('standards'), 'taxonomy.topics 必须含 standards');
  assert.equal(manifest.seeds.length, edcBuildSeeds.length);
  const byId = new Map(edcBuildSeeds.map((seed) => [seed.knowledgeId, seed]));
  for (const entry of manifest.seeds) {
    const seed = byId.get(entry.knowledgeId);
    assert.ok(seed, `manifest 种子 ${entry.knowledgeId} 必须有对应 SafeSeed`);
    assert.deepEqual([...seed.topics], [...entry.topics]);
    assert.deepEqual([...EDC_BUILD_SEED_TOPICS[entry.knowledgeId]!], [...entry.topics]);
    assert.deepEqual([...seed.cardMeta!.appliesTo.edcFamilies], [...(EDC_BUILD_SEED_FAMILIES[entry.knowledgeId] ?? [])]);
  }
  for (const expected of NEW_SEEDS) {
    const entry = manifest.seeds.find((seed) => seed.knowledgeId === expected.knowledgeId);
    assert.ok(entry, `manifest 缺少新种子 ${expected.knowledgeId}`);
    assert.deepEqual(entry.topics, [...expected.topics]);
    assert.ok(entry.topics.includes('standards'));
  }
});

test('plugin assembly still works when the host context exposes no skills service', () => {
  const { skills, toolNames } = makePlugin({ withSkills: false });
  assert.equal(skills.length, 0);
  assert.equal(toolNames.length, 10);
});
