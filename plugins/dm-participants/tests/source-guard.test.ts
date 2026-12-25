import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildParticipantsSourceCase,
  participantsSourceCaseIntakeViolation,
  PLUGIN_SOURCE_CASE_GATE_FLAG,
  pluginSourceCaseGateEnabled,
  validateParticipantsSourceGuard,
  type ParticipantsDomainRecord,
  type ParticipantsGuardCore,
} from '../src/source-guard.js';

const trace = { sourceEventId: 'evt-p1', caseId: 'case-p1', sourceVersion: 'v7', projectScope: 'P-003' };
const sourceCase = buildParticipantsSourceCase(trace);
const domains: ParticipantsDomainRecord[] = [
  { domainId: 'participants', source: 'project', recordCount: 24 },
  { domainId: 'labs', source: 'project', recordCount: 0, missingReason: '项目未提供实验室结果' },
];

const core = (inventory: ParticipantsGuardCore['inventory'], extra: Partial<ParticipantsGuardCore> = {}): ParticipantsGuardCore => ({
  ...trace,
  inventory,
  ...extra,
});

test('participants 正向：项目数据域完整清点一致（缺失域报告原因）', () => {
  const result = validateParticipantsSourceGuard({
    sourceCase,
    core: core([
      { domainId: 'participants', recordCount: 24 },
      { domainId: 'labs', recordCount: 0, missingReason: '项目未提供实验室结果' },
    ]),
    dataDomains: domains,
  });
  assert.equal(result.ok, true, result.reasonCodes.join(','));
  assert.equal(result.inventory.length, 2);
  assert.equal(result.inventory.find((item) => item.domainId === 'labs')?.missing, true);
});

test('participants 反向：借演示人口/AE/实验室结果补齐被拒', () => {
  const demoFilled = validateParticipantsSourceGuard({
    sourceCase,
    core: core([{ domainId: 'participants', recordCount: 24 }], { filledFrom: ['demo人口'] }),
    dataDomains: domains,
  });
  assert.ok(demoFilled.reasonCodes.includes('PARTICIPANT_BORROWED_DOMAIN'), demoFilled.reasonCodes.join(','));
  const overCount = validateParticipantsSourceGuard({
    sourceCase,
    core: core([{ domainId: 'participants', recordCount: 30 }]),
    dataDomains: domains,
  });
  assert.ok(overCount.reasonCodes.includes('PARTICIPANT_BORROWED_DOMAIN'), overCount.reasonCodes.join(','));
  assert.ok(overCount.reasonCodes.includes('PARTICIPANT_INVENTORY_MISMATCH:participants'));
  const phantomDomain = validateParticipantsSourceGuard({
    sourceCase,
    core: core([{ domainId: 'participants', recordCount: 24 }, { domainId: 'ae', recordCount: 5 }]),
    dataDomains: domains,
  });
  assert.ok(phantomDomain.reasonCodes.includes('PARTICIPANT_BORROWED_DOMAIN'), phantomDomain.reasonCodes.join(','));
  const demoDomainList = validateParticipantsSourceGuard({
    sourceCase,
    core: core([{ domainId: 'participants', recordCount: 24 }]),
    dataDomains: [...domains, { domainId: 'demo-subjects', source: 'demo', recordCount: 12 }],
  });
  assert.ok(demoDomainList.reasonCodes.includes('PARTICIPANT_BORROWED_DOMAIN'), demoDomainList.reasonCodes.join(','));
  assert.equal(demoFilled.ok, false);
});

test('participants 反向：缺失未报原因、清点缺域、错版与篡改被拒', () => {
  const missingReason = validateParticipantsSourceGuard({
    sourceCase,
    core: core([{ domainId: 'participants', recordCount: 24 }, { domainId: 'labs', recordCount: 0 }]),
    dataDomains: domains,
  });
  assert.ok(missingReason.reasonCodes.includes('PARTICIPANT_MISSING_NOT_REPORTED:labs'), missingReason.reasonCodes.join(','));
  const missingDomain = validateParticipantsSourceGuard({
    sourceCase,
    core: core([{ domainId: 'participants', recordCount: 24 }]),
    dataDomains: domains,
  });
  assert.ok(missingDomain.reasonCodes.includes('PARTICIPANT_INVENTORY_MISSING:labs'), missingDomain.reasonCodes.join(','));
  const wrongVersion = validateParticipantsSourceGuard({
    sourceCase: buildParticipantsSourceCase({ ...trace, sourceVersion: 'v6' }),
    core: core([{ domainId: 'participants', recordCount: 24 }]),
    dataDomains: domains,
  });
  assert.ok(wrongVersion.reasonCodes.includes('SOURCE_VERSION_MISMATCH'));
  const tampered = validateParticipantsSourceGuard({
    sourceCase: { ...sourceCase, sourceDigest: 'bad' },
    core: core([{ domainId: 'participants', recordCount: 24 }]),
    dataDomains: domains,
  });
  assert.ok(tampered.reasonCodes.includes('SOURCE_CASE_TAMPERED'));
  assert.equal(tampered.ok, false);
});

test('participants 开关默认关 + 生产入口必经校验', () => {
  assert.equal(PLUGIN_SOURCE_CASE_GATE_FLAG, 'PLUGIN_SOURCE_CASE_GATE');
  assert.equal(pluginSourceCaseGateEnabled({} as NodeJS.ProcessEnv), false);
  assert.equal(pluginSourceCaseGateEnabled({ [PLUGIN_SOURCE_CASE_GATE_FLAG]: 'true' } as NodeJS.ProcessEnv), true);
  assert.equal(participantsSourceCaseIntakeViolation(undefined), 'SOURCE_CASE_MISSING');
  assert.equal(participantsSourceCaseIntakeViolation({ ...sourceCase, sourceDigest: 'bad' }), 'SOURCE_CASE_TAMPERED');
  assert.equal(participantsSourceCaseIntakeViolation(sourceCase), null);
});

// ── EL15P2：参与方清单双端一致校验 ──────────────────────────────────────────────────────

test('EL15P2 guard participants：零行域与额外0域合法，重复/非项目/空清单/非法计数均拒', () => {
  const dataDomains: ParticipantsDomainRecord[] = [
    { domainId: 'participants', source: 'project', recordCount: 24 },
    { domainId: 'labs', source: 'project', recordCount: 0, missingReason: '项目未提供实验室结果' },
  ];
  const baseInventory = [
    { domainId: 'participants', recordCount: 24 },
    { domainId: 'labs', recordCount: 0, missingReason: '项目未提供实验室结果' },
  ];
  const makeCore = (inventory: unknown) => ({ ...trace, inventory }) as unknown as ParticipantsGuardCore;

  const ok = validateParticipantsSourceGuard({
    sourceCase,
    core: makeCore([...baseInventory, { domainId: 'extra-zero', recordCount: 0 }]),
    dataDomains,
  });
  assert.equal(ok.ok, true, ok.reasonCodes.join(','));
  assert.deepEqual(ok.reasonCodes, []);

  const duplicate = validateParticipantsSourceGuard({
    sourceCase,
    core: makeCore(baseInventory),
    dataDomains: [...dataDomains, { domainId: 'participants', source: 'project', recordCount: 99 }],
  });
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.reasonCodes.includes('PARTICIPANT_DOMAIN_DUPLICATE:participants'), duplicate.reasonCodes.join(','));

  const nonProjectZero = validateParticipantsSourceGuard({
    sourceCase,
    core: makeCore(baseInventory),
    dataDomains: [...dataDomains, { domainId: 'demo-zero', source: 'demo', recordCount: 0 }],
  });
  assert.equal(nonProjectZero.ok, false);
  assert.ok(nonProjectZero.reasonCodes.includes('PARTICIPANT_BORROWED_DOMAIN'));

  const emptyInventory = validateParticipantsSourceGuard({ sourceCase, core: makeCore([]), dataDomains });
  assert.equal(emptyInventory.ok, false);
  assert.ok(emptyInventory.reasonCodes.includes('PARTICIPANT_INVENTORY_MISSING'));

  const nonArrayInventory = validateParticipantsSourceGuard({ sourceCase, core: makeCore({}), dataDomains });
  assert.equal(nonArrayInventory.ok, false);
  assert.ok(nonArrayInventory.reasonCodes.includes('PARTICIPANT_INVENTORY_INVALID'));

  const badReference = validateParticipantsSourceGuard({
    sourceCase,
    core: makeCore(baseInventory),
    dataDomains: [{ domainId: 'participants', source: 'project', recordCount: -1 }, dataDomains[1]],
  });
  assert.equal(badReference.ok, false);
  assert.ok(badReference.reasonCodes.includes('PARTICIPANT_DOMAIN_INVALID'));

  const badInventoryCount = validateParticipantsSourceGuard({
    sourceCase,
    core: makeCore([
      { domainId: 'participants', recordCount: 24.5 },
      { domainId: 'labs', recordCount: 0, missingReason: '项目未提供实验室结果' },
      { domainId: 'extra-negative', recordCount: -1 },
    ]),
    dataDomains,
  });
  assert.equal(badInventoryCount.ok, false);
  assert.ok(badInventoryCount.reasonCodes.includes('PARTICIPANT_INVENTORY_INVALID'));

  const extraPositive = validateParticipantsSourceGuard({
    sourceCase,
    core: makeCore([...baseInventory, { domainId: 'beneficiary', recordCount: 5 }]),
    dataDomains,
  });
  assert.equal(extraPositive.ok, false);
  assert.ok(extraPositive.reasonCodes.includes('PARTICIPANT_BORROWED_DOMAIN'));
  // EL15P3：额外正数域缺原因也只报借域，不得附加 PARTICIPANT_MISSING_NOT_REPORTED。
  assert.deepEqual(extraPositive.reasonCodes, ['PARTICIPANT_BORROWED_DOMAIN'], extraPositive.reasonCodes.join(','));

  const extraPositiveWithReason = validateParticipantsSourceGuard({
    sourceCase,
    core: makeCore([...baseInventory, { domainId: 'beneficiary', recordCount: 5, missingReason: '项目外来源' }]),
    dataDomains,
  });
  assert.equal(extraPositiveWithReason.ok, false);
  assert.deepEqual(extraPositiveWithReason.reasonCodes, ['PARTICIPANT_BORROWED_DOMAIN'], extraPositiveWithReason.reasonCodes.join(','));

  const zeroWithoutReason = validateParticipantsSourceGuard({
    sourceCase,
    core: makeCore([{ domainId: 'participants', recordCount: 24 }, { domainId: 'labs', recordCount: 0 }]),
    dataDomains,
  });
  assert.equal(zeroWithoutReason.ok, false);
  assert.ok(zeroWithoutReason.reasonCodes.includes('PARTICIPANT_MISSING_NOT_REPORTED:labs'));
  assert.deepEqual(zeroWithoutReason.reasonCodes, ['PARTICIPANT_MISSING_NOT_REPORTED:labs'], zeroWithoutReason.reasonCodes.join(','));
});
