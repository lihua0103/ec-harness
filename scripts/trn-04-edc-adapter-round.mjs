#!/usr/bin/env node
// TRN-04 夹具驱动的一轮适配器训练：用合成 EDC 记录与合成项目上下文核对
// rave（第一族）与 taimei（第二族）的字段映射与适用性规则，逐例判定并落证据。
// 不读任何真实项目数据、.runtime 目录或知识库正文。
// 用法：node scripts/trn-04-edc-adapter-round.mjs [--out <json 路径>]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  createConcreteAdapterRegistry,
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

const cases = fixture.cases.map((entry) => {
  const adapter = registry.adapterFor(entry.family);
  try {
    const { card, mapping } = adapter.toApplicabilityCard(entry.record);
    const result = narrowByEdc(card, entry.project);
    const actual = { kept: result.applicable, reason: result.reason, mapping };
    const pass = entry.expect.error === undefined
      && actual.kept === entry.expect.kept
      && actual.reason === entry.expect.reason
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
