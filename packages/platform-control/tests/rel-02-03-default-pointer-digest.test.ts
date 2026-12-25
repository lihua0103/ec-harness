// REL-02/REL-03 接线：ACTIVE 放行成功后自动置默认指针；带发布清单时复算 source/effective 摘要，
// 不符按 RELEASE_MANIFEST_DIGEST_MISMATCH 拒绝；不带清单或非 ACTIVE 时保持既有行为。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { ReleaseTierConfig } from '../src/config-autonomy.js';
import type { Scenario } from '../src/scenarios/scenario-schema.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { applyDecisionSchema } from '../src/decision-schema.js';
import { applyDefaultPointerSchema } from '../src/release/default-pointer-schema.js';
import { readDefaultPointer } from '../src/release/default-pointer.js';
import { buildReleaseEnvelope } from '../src/release-manifest.js';
import { checkManifestDigests, MANIFEST_DIGEST_MISMATCH } from '../src/release/manifest-digest-check.js';
import { createReleaseWiring, type ReleaseWiring } from '../src/wiring/release-wiring.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

/** 开发+合成、不受监管、签署规则已知、租户上限 A2：判定恒 A2 可自动发布。 */
const developmentSynthetic: ReleaseTierConfig = {
  environment: 'development',
  dataClass: 'synthetic',
  regulated: false,
  tenantCap: 'A2',
  signingRulesKnown: true,
};

const reviewedScenario: Pick<Scenario, 'coauthorStructure'> = {
  coauthorStructure: {
    leadAuthor: { roleId: 'clinical.dm', section: '统计' },
    contributions: [{ section: '统计', contributorRoles: ['clinical.stat'], degradable: false }],
    independentReview: { roleId: 'clinical.qa' },
  },
};

const meta = { decidedAt: '2026-12-11T00:00:00.000Z', actor: 'session:release' };
const target = { receiptId: 'receipt-rel', appId: 'app.clinical', appVersion: '1.2.0', releaseDigest: 'sha256:release' };

/** 内存库：回执、决策审计与默认指针三张表；调用方负责 close。 */
function fixture(t: TestContext): { db: PgConnection; wiring: ReleaseWiring } {
  const db = openFixtureDb(t);
  applyAutonomySchema(db);
  applyDecisionSchema(db);
  applyDefaultPointerSchema(db);
  return { db, wiring: createReleaseWiring({ db }) };
}

/** 一份通过全部结构校验的发布清单（两段摘要由 buildReleaseEnvelope 复算封口）。 */
function sealedManifest() {
  return buildReleaseEnvelope({
    source: {
      engine: { checkout: 'deepseek-harness', commit: 'a'.repeat(40), package: '@deepseek-ai/dsh', version: '1.0.0' },
      packages: [{ name: '@ec-clinical/platform-control', version: '0.1.0' }],
      generator: { script: 'scripts/workbench-deployment.cjs', inputs: { app: 'app.clinical' } },
    },
    effective: {
      profile: 'workbench',
      runtimeBundleDigest: 'b'.repeat(64),
      bundles: ['ec-clinical'],
      patches: [{ id: 'control', digest: 'c'.repeat(64) }],
      overlays: [],
      sdk: { client: '@deepseek-ai/dsh-sdk-client', version: '0.2.3-alpha.4' },
      dependencies: { lock: null },
      plugins: [{ packageId: '@ec-clinical/platform-control', lib: 'd'.repeat(64) }],
      model: {
        defaultSelectionId: 'default',
        routes: [{
          provider: 'deepseek',
          model: 'deepseek-v4',
          baseURL: 'https://example.test',
          apiKeyEnv: 'DEEPSEEK_API_KEY',
          adapter: 'openai-compatible',
          adapterVersion: '1.0.0',
        }],
      },
    },
  });
}

test('ACTIVE 且门禁通过后自动置默认指针', (t) => {
  const { db, wiring } = fixture(t);
  try {
    const admitted = wiring.admit({ config: developmentSynthetic, scenario: reviewedScenario, meta, target, releaseState: 'ACTIVE' });
    assert.equal(admitted.verdict.tier, 'A2');
    assert.equal(admitted.pointerPromotion?.promoted, true);
    assert.equal(admitted.pointerPromotion?.mode, 'A2');
    assert.equal(readDefaultPointer(db, 'default')?.releaseId, 'app.clinical@1.2.0');
    assert.equal(readDefaultPointer(db, 'default')?.promotedAt, meta.decidedAt);
  } finally {
    closeFixtureDb(db);
  }
});

test('非 ACTIVE 不提升指针，回执照常落库', (t) => {
  const { db, wiring } = fixture(t);
  try {
    const admitted = wiring.admit({ config: developmentSynthetic, scenario: reviewedScenario, meta, target, releaseState: 'REVOKED' });
    assert.equal(admitted.pointerPromotion, undefined);
    assert.equal(readDefaultPointer(db, 'default'), null);
    assert.equal(wiring.receipt('receipt-rel')?.tier, 'A2');
  } finally {
    closeFixtureDb(db);
  }
});

test('清单两段摘要一致时放行；实测摘要不符给出拒绝码', (t) => {
  const { db, wiring } = fixture(t);
  try {
    const manifest = sealedManifest();
    const admitted = wiring.admit({ config: developmentSynthetic, scenario: reviewedScenario, meta, target, manifest });
    assert.equal(admitted.receiptId, 'receipt-rel');
    assert.equal(checkManifestDigests({ manifest }).ok, true);
    const measured = checkManifestDigests({ manifest, measured: { effective: 'e'.repeat(64) } });
    assert.equal(measured.ok, false);
    assert.equal(measured.refusal, MANIFEST_DIGEST_MISMATCH);
    assert.equal(measured.segment, 'effective');
  } finally {
    closeFixtureDb(db);
  }
});

test('清单摘要不符时按 RELEASE_MANIFEST_DIGEST_MISMATCH 拒绝且不落回执', (t) => {
  const { db, wiring } = fixture(t);
  try {
    const sealed = sealedManifest();
    const tampered = { ...sealed, effective: { ...sealed.effective, profile: 'tampered' } };
    assert.throws(
      () => wiring.admit({ config: developmentSynthetic, scenario: reviewedScenario, meta, target, manifest: tampered }),
      (error: unknown) => error instanceof PlatformError && error.code === 'RELEASE_MANIFEST_DIGEST_MISMATCH',
    );
    assert.equal(wiring.receipt('receipt-rel'), undefined);
    assert.equal(readDefaultPointer(db, 'default'), null);
  } finally {
    closeFixtureDb(db);
  }
});

test('不带清单、不声明 ACTIVE 时保持既有放行逻辑', (t) => {
  const { db, wiring } = fixture(t);
  try {
    const admitted = wiring.admit({ config: developmentSynthetic, scenario: reviewedScenario, meta, target });
    assert.equal(admitted.receiptId, 'receipt-rel');
    assert.equal(admitted.receipt.actor, meta.actor);
    assert.equal(admitted.pointerPromotion, undefined);
    assert.equal(readDefaultPointer(db, 'default'), null);
  } finally {
    closeFixtureDb(db);
  }
});

test('C-04: A1 档位（不可自动放行）即使声明 ACTIVE 也不置指针，回执照常落库', (t) => {
  const { db, wiring } = fixture(t);
  try {
    // 生产+真实、无战绩：档位判定 A1（autoReleasable=false）。
    const a1Config: ReleaseTierConfig = {
      environment: 'production',
      dataClass: 'real',
      regulated: false,
      tenantCap: 'A2',
      signingRulesKnown: true,
    };
    const admitted = wiring.admit({
      config: a1Config, scenario: reviewedScenario, meta, target, releaseState: 'ACTIVE',
    });
    assert.equal(admitted.verdict.tier, 'A1');
    assert.equal(admitted.verdict.autoReleasable, false);
    assert.equal(admitted.receiptId, 'receipt-rel');
    assert.equal(admitted.pointerPromotion?.promoted, false);
    assert.equal(admitted.pointerPromotion?.mode, 'A1');
    assert.equal(admitted.pointerPromotion?.refusal, 'RELEASE_ADMISSION_NOT_AUTO_RELEASABLE');
    assert.equal(readDefaultPointer(db, 'default'), null);
  } finally {
    closeFixtureDb(db);
  }
});

test('C-04: A2 档位下签核分类有问题或升级门禁未过都拒绝置指针', (t) => {
  {
    const { db, wiring } = fixture(t);
    try {
      // 签核票未声明类别：置指针前分类校验发现 problem，拒绝置指针；回执照常落库。
      const admitted = wiring.admit({
        config: developmentSynthetic,
        scenario: reviewedScenario,
        meta,
        target,
        releaseState: 'ACTIVE',
        signoffTickets: [{ ticketId: 't-1', gateId: 'release-qc', requiredLevel: 'signer' }],
      });
      assert.equal(admitted.verdict.autoReleasable, true);
      assert.equal(admitted.pointerPromotion?.promoted, false);
      assert.equal(admitted.pointerPromotion?.refusal, 'RELEASE_POINTER_SIGNOFF_CLASSIFICATION_INVALID');
      assert.equal(readDefaultPointer(db, 'default'), null);
    } finally {
      closeFixtureDb(db);
    }
  }
  {
    const { db, wiring } = fixture(t);
    try {
      // 升级门禁证据缺回归记录：置指针前判定未过，拒绝改指针。
      const admitted = wiring.admit({
        config: developmentSynthetic,
        scenario: reviewedScenario,
        meta,
        target,
        releaseState: 'ACTIVE',
        upgradeGate: {
          appId: 'app.clinical',
          fromVersion: '1.1.0',
          toVersion: '1.2.0',
          releaseDigest: 'sha256:release',
          regressionRuns: [],
          rollbackDrills: [],
          now: meta.decidedAt,
        },
      });
      assert.equal(admitted.pointerPromotion?.promoted, false);
      assert.equal(admitted.pointerPromotion?.refusal, 'APP_UPGRADE_GATE_BLOCKED');
      assert.equal(readDefaultPointer(db, 'default'), null);
    } finally {
      closeFixtureDb(db);
    }
  }
});
