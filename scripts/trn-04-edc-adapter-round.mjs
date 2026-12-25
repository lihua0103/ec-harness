#!/usr/bin/env node
// TRN-04 夹具驱动的一轮适配器训练：用合成 EDC 记录与合成项目上下文核对
// rave（第一族）与 taimei（第二族）的字段映射与适用性规则，逐例判定并落证据。
// 不读任何真实项目数据、.runtime 目录或知识库正文。
// 用法：node scripts/trn-04-edc-adapter-round.mjs [--out <json 路径>]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  createConcreteAdapterRegistry,
  createEdcAdapterRegistry,
  EdcFamilyAdapterError,
  narrowByEdc,
} from '../packages/platform-knowledge/lib/applicability/index.js';

const opt = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : undefined;
};
const fixturePath = resolve(process.cwd(), 'fixtures/trn-04/edc-family-adapter-cases.json');
const outPath = opt('--out') ? resolve(process.cwd(), opt('--out')) : null;

const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
const registry = createConcreteAdapterRegistry();
// 知识库服务层的收窄注册表（与 KnowledgeService 缺省同一工厂）：用于核对具体适配器产出的
// 适用性卡能被服务层的收窄契约消费，而不是只在本脚本里自证。
const knowledgeRegistry = createEdcAdapterRegistry();

const cases = fixture.cases.map((entry) => {
  const adapter = registry.adapterFor(entry.family);
  try {
    const { card, mapping } = adapter.toApplicabilityCard(entry.record);
    const result = narrowByEdc(card, entry.project);
    // 同一张卡再过一遍知识库服务层的收窄路径：两层口径必须一致。
    const viaKnowledge = knowledgeRegistry.adapterFor(entry.family).narrow([card], entry.project);
    const actual = {
      kept: result.applicable,
      status: result.status,
      reason: result.reason,
      ...(result.unknownSide !== undefined ? { unknownSide: result.unknownSide } : {}),
      mapping,
      keptViaKnowledgeRegistry: viaKnowledge.kept.length === 1,
    };
    const pass = entry.expect.error === undefined
      && actual.kept === entry.expect.kept
      && actual.keptViaKnowledgeRegistry === entry.expect.kept
      && actual.reason === entry.expect.reason
      && (entry.expect.status === undefined || actual.status === entry.expect.status)
      && (entry.expect.unknownSide === undefined || actual.unknownSide === entry.expect.unknownSide)
      && (entry.expect.unmapped === undefined
        || JSON.stringify(mapping.unmappedFields) === JSON.stringify(entry.expect.unmapped));
    return { id: entry.id, family: entry.family, expected: entry.expect, actual, pass };
  } catch (error) {
    const code = error instanceof EdcFamilyAdapterError ? error.code : 'UNEXPECTED_ERROR';
    return { id: entry.id, family: entry.family, expected: entry.expect, actual: { error: code }, pass: code === entry.expect.error };
  }
});

const passed = cases.filter((entry) => entry.pass).length;
const evidence = {
  schema: 'dsh.trn-04.edc-adapter-round/1',
  round: fixture.round,
  capturedAt: '2026-12-13',
  scope: '合成夹具驱动的一轮适配器一致性训练；不是真实 EDC 数据联验，不能替代 TRN-04 的环境取证。',
  synthetic: true,
  integrationBoundary: {
    concreteAdapters: 'packages/platform-knowledge/src/applicability/edc-family-adapters.ts：把族原始记录（族字段名随族而异）归一为适用性卡，并给出字段映射报告。',
    knowledgeNarrowing: 'packages/platform-knowledge/src/applicability/edc-adapter.ts：KnowledgeService 的缺省注册表按族收窄适用性卡；两层是上下游关系，服务层不直接读族原始记录。',
    crossCheck: '每个用例的卡都再过一遍 createEdcAdapterRegistry().adapterFor(family).narrow()，两层结论必须一致（keptViaKnowledgeRegistry）。',
  },
  fixture: 'fixtures/trn-04/edc-family-adapter-cases.json',
  adapters: registry.families().map((family) => {
    const adapter = registry.adapterFor(family);
    return { familyId: adapter.familyId, names: adapter.names, fields: adapter.fields };
  }),
  totals: { cases: cases.length, passed, failed: cases.length - passed, accuracy: cases.length === 0 ? null : passed / cases.length },
  cases,
  realDataRound: {
    status: 'ENV_BLOCKED',
    reason: '真实 EDC 数据联验需获授权的真实/合成批次与已批训练预算；本次只完成合成夹具轮。',
  },
};

console.log(JSON.stringify({ round: evidence.round, totals: evidence.totals, failed: cases.filter((entry) => !entry.pass) }, null, 2));
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`TRN-04_EVIDENCE_WRITTEN=${outPath}`);
}
console.log(`TRN-04_ADAPTER_ROUND_EXIT=${passed === cases.length ? 0 : 1}`);
process.exitCode = passed === cases.length ? 0 : 1;
