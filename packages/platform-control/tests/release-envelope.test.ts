/** D08 regression: the release envelope keeps source identity and the effective-bytes lock as two
 *  separately sealed segments. Negative tests cover a wrong upstream HEAD, a missing engine
 *  package, tampered patch/lock bytes, an edited engine or lock field, unknown fields and
 *  credential fields; two install locations holding the same bytes seal identically. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildReleaseEnvelope,
  readEngineIdentity,
  type ReleaseEnvelopeInput,
} from '../src/release-manifest.js';
import { verifyReleaseEnvelope, type ReleaseEnvelopeDeclarations } from '../src/artifact-verify.js';
import { PlatformError } from '../src/registry.js';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const isCode = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const PATCH_TEXT = '- id: agent-default-model\n  config:\n    model: glm-5.3-flash\n';
const OVERLAY_TEXT = '- id: audit\n  disabled: false\n';
const LOCK_TEXT = 'lockfileVersion: 9\n';
const ENGINE = {
  checkout: 'deepseek-harness-git',
  commit: 'a'.repeat(40),
  package: '@deepseek-ai/dsh-root',
  version: '0.2.2-rc.5',
};

interface Fixture {
  patch: string;
  overlay: string;
  lock: string;
  input: ReleaseEnvelopeInput;
}

/** One install location: the same bytes a deployment would mount, nothing path-specific. */
const fixture = async (root: string): Promise<Fixture> => {
  const patch = join(root, 'patches', 'model-route.patch.yml');
  const overlay = join(root, 'overlays', 'audit.yml');
  const lock = join(root, 'profiles', 'worker', 'pnpm-lock.yaml');
  await mkdir(join(root, 'patches'), { recursive: true });
  await mkdir(join(root, 'overlays'), { recursive: true });
  await mkdir(join(root, 'profiles', 'worker'), { recursive: true });
  await writeFile(patch, PATCH_TEXT);
  await writeFile(overlay, OVERLAY_TEXT);
  await writeFile(lock, LOCK_TEXT);
  return {
    patch,
    overlay,
    lock,
    input: {
      source: {
        engine: { ...ENGINE },
        packages: [{ name: '@deepseek-ai/dsh-base', version: '0.2.2-rc.5' }],
        generator: {
          script: 'scripts/workbench-deployment.cjs',
          inputs: {
            managed: true,
            provider: 'zai-coding-cn',
            envAllowlist: ['PATH', 'ZAI_CODING_CN_API_KEY'],
          },
        },
      },
      effective: {
        profile: 'dsh-profile-worker',
        runtimeBundleDigest: 'b'.repeat(64),
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', '@ec-clinical/dsh-dm-listing'],
        patches: [{ id: 'model-route', digest: sha256(PATCH_TEXT) }],
        overlays: [{ id: 'audit', digest: sha256(OVERLAY_TEXT) }],
        sdk: { client: '@deepseek-ai/dsh-sdk-client', version: '0.2.2-rc.5' },
        dependencies: { lock: { id: 'profiles/worker/pnpm-lock.yaml', digest: sha256(LOCK_TEXT) } },
        plugins: [{ packageId: '@ec-clinical/dsh-dm-listing@0.3.13', lib: 'c'.repeat(64) }],
        model: {
          defaultSelectionId: 'model.glm-5.3-flash',
          routes: [{
            provider: 'zai-coding-cn',
            model: 'glm-5.3-flash',
            baseURL: 'https://open.bigmodel.cn/api/anthropic',
            apiKeyEnv: 'ZAI_CODING_CN_API_KEY',
            adapter: 'pi-ai',
            adapterVersion: '0.2.2-rc.5',
          }],
        },
      },
    },
  };
};

const declarations = (f: Fixture): ReleaseEnvelopeDeclarations => ({
  runtimeBundleDigest: 'b'.repeat(64),
  patches: { 'model-route': f.patch },
  overlays: { audit: f.overlay },
  dependenciesLock: f.lock,
  requireManaged: true,
});

const withRoot = async (body: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'release-envelope-'));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

const initEngineCheckout = async (dir: string): Promise<void> => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-root', version: '0.2.2-rc.5' }));
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-q', '-m', 'engine');
};

test('D08: a sealed envelope verifies against its declared patch, overlay, lock and bundle', async () => {
  await withRoot(async (root) => {
    const f = await fixture(root);
    const sealed = buildReleaseEnvelope(f.input);
    // Round-trips through JSON like the deployment file it will be read from.
    const verified = verifyReleaseEnvelope(JSON.parse(JSON.stringify(sealed)), declarations(f));
    assert.equal(verified.source.digest, sealed.source.digest);
    assert.equal(verified.effective.digest, sealed.effective.digest);
    assert.equal(verified.effective.runtimeBundleDigest, 'b'.repeat(64));
  });
});

test('D08: two install locations holding the same bytes seal and verify identically', async () => {
  await withRoot(async (firstRoot) => {
    await withRoot(async (secondRoot) => {
      const first = await fixture(firstRoot);
      const second = await fixture(secondRoot);
      const a = buildReleaseEnvelope(first.input);
      const b = buildReleaseEnvelope(second.input);
      assert.deepEqual(a, b, 'the envelope carries logical ids, never install paths');
      assert.equal(JSON.stringify(a).includes(firstRoot), false);
      verifyReleaseEnvelope(a, declarations(first));
      verifyReleaseEnvelope(b, declarations(second));
    });
  });
});

test('D08: a wrong upstream HEAD is refused even when the envelope itself is intact', async () => {
  await withRoot(async (root) => {
    const engineDir = join(root, 'engine', 'deepseek-harness-git');
    await initEngineCheckout(engineDir);
    const identity = readEngineIdentity(engineDir);
    const f = await fixture(root);
    const sealed = buildReleaseEnvelope({ ...f.input, source: { ...f.input.source, engine: identity } });
    const check = { ...declarations(f), engineCheckout: engineDir };
    verifyReleaseEnvelope(sealed, check);
    // The checkout moves; the sealed commit no longer describes the bytes on disk.
    await writeFile(join(engineDir, 'marker.txt'), 'next\n');
    git(engineDir, 'add', '.');
    git(engineDir, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-q', '-m', 'next');
    assert.throws(() => verifyReleaseEnvelope(sealed, check), isCode('WORKER_ENVELOPE_ENGINE_MISMATCH'));
  });
});

test('D08: a checkout without package.json has no identity and cannot be sealed into a managed envelope', async () => {
  await withRoot(async (root) => {
    const engineDir = join(root, 'engine', 'no-package');
    await mkdir(engineDir, { recursive: true });
    await writeFile(join(engineDir, 'marker.txt'), 'git-only\n');
    git(engineDir, 'init', '-q');
    git(engineDir, 'add', '.');
    git(engineDir, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-q', '-m', 'engine');
    assert.throws(() => readEngineIdentity(engineDir), isCode('WORKER_ENVELOPE_ENGINE_UNKNOWN'));
    assert.throws(() => readEngineIdentity(join(root, 'absent')), isCode('WORKER_ENVELOPE_ENGINE_UNKNOWN'));
  });
});

test('D08: tampered, missing and undeclared patches are refused', async () => {
  await withRoot(async (root) => {
    const f = await fixture(root);
    const sealed = buildReleaseEnvelope(f.input);
    // Coverage: every sealed patch must be declared, and nothing unsealed may be declared.
    assert.throws(
      () => verifyReleaseEnvelope(sealed, { ...declarations(f), patches: {} }),
      isCode('WORKER_ENVELOPE_PATCH_UNDECLARED'),
    );
    assert.throws(
      () => verifyReleaseEnvelope(sealed, { ...declarations(f), patches: { 'model-route': f.patch, extra: f.lock } }),
      isCode('WORKER_ENVELOPE_PATCH_UNDECLARED'),
    );
    await writeFile(f.patch, `${PATCH_TEXT}# tampered\n`);
    assert.throws(() => verifyReleaseEnvelope(sealed, declarations(f)), isCode('WORKER_ENVELOPE_PATCH_MISMATCH'));
    await unlink(f.patch);
    assert.throws(() => verifyReleaseEnvelope(sealed, declarations(f)), isCode('WORKER_ENVELOPE_PATCH_MISSING'));
  });
});

test('D08: tampered and missing overlays are refused', async () => {
  await withRoot(async (root) => {
    const f = await fixture(root);
    const sealed = buildReleaseEnvelope(f.input);
    await writeFile(f.overlay, `${OVERLAY_TEXT}- id: hmr\n  disabled: false\n`);
    assert.throws(() => verifyReleaseEnvelope(sealed, declarations(f)), isCode('WORKER_ENVELOPE_OVERLAY_MISMATCH'));
    await unlink(f.overlay);
    assert.throws(() => verifyReleaseEnvelope(sealed, declarations(f)), isCode('WORKER_ENVELOPE_OVERLAY_MISSING'));
  });
});

test('D08: tampered, missing and undeclared dependency locks are refused', async () => {
  await withRoot(async (root) => {
    const f = await fixture(root);
    const sealed = buildReleaseEnvelope(f.input);
    await writeFile(f.lock, `${LOCK_TEXT}patched: true\n`);
    assert.throws(() => verifyReleaseEnvelope(sealed, declarations(f)), isCode('WORKER_ENVELOPE_LOCK_MISMATCH'));
    await unlink(f.lock);
    assert.throws(() => verifyReleaseEnvelope(sealed, declarations(f)), isCode('WORKER_ENVELOPE_LOCK_MISSING'));
    const withoutLock = buildReleaseEnvelope({
      ...f.input,
      effective: { ...f.input.effective, dependencies: { lock: null } },
    });
    assert.throws(
      () => verifyReleaseEnvelope(withoutLock, declarations(f)),
      isCode('WORKER_ENVELOPE_LOCK_UNDECLARED'),
    );
    verifyReleaseEnvelope(withoutLock, { ...declarations(f), dependenciesLock: undefined });
  });
});

test('D08: an edited engine or lock field no longer matches its segment digest', async () => {
  await withRoot(async (root) => {
    const f = await fixture(root);
    const sealed = buildReleaseEnvelope(f.input);
    const engineEdited = structuredClone(sealed);
    engineEdited.source.engine.commit = 'd'.repeat(40);
    assert.throws(
      () => verifyReleaseEnvelope(engineEdited, declarations(f)),
      isCode('WORKER_ENVELOPE_SOURCE_DIGEST_MISMATCH'),
    );
    const lockEdited = structuredClone(sealed);
    lockEdited.effective.dependencies.lock!.digest = 'e'.repeat(64);
    assert.throws(
      () => verifyReleaseEnvelope(lockEdited, declarations(f)),
      isCode('WORKER_ENVELOPE_EFFECTIVE_DIGEST_MISMATCH'),
    );
    const patchEdited = structuredClone(sealed);
    patchEdited.effective.patches[0].digest = 'f'.repeat(64);
    assert.throws(
      () => verifyReleaseEnvelope(patchEdited, declarations(f)),
      isCode('WORKER_ENVELOPE_EFFECTIVE_DIGEST_MISMATCH'),
    );
  });
});

test('D08: unknown fields and credential fields are refused', async () => {
  await withRoot(async (root) => {
    const f = await fixture(root);
    const sealed = buildReleaseEnvelope(f.input);
    const unknown = structuredClone(sealed) as unknown as Record<string, unknown>;
    (unknown.source as Record<string, unknown>).notes = 'hand written';
    assert.throws(
      () => verifyReleaseEnvelope(unknown, declarations(f)),
      isCode('WORKER_ENVELOPE_UNKNOWN_FIELD'),
    );
    const credential = structuredClone(sealed);
    (credential.effective.model.routes[0] as unknown as Record<string, unknown>).apiKey = 'sk-not-allowed';
    assert.throws(
      () => verifyReleaseEnvelope(credential, declarations(f)),
      isCode('WORKER_ENVELOPE_CREDENTIAL_FIELD'),
    );
    const nested = structuredClone(sealed) as unknown as Record<string, unknown>;
    const generator = (nested.source as Record<string, unknown>).generator as Record<string, unknown>;
    generator.inputs = { runtime: { secretToken: 'sk-not-allowed' } };
    assert.throws(
      () => verifyReleaseEnvelope(nested, declarations(f)),
      isCode('WORKER_ENVELOPE_CREDENTIAL_FIELD'),
    );
  });
});

test('D08: a development double is sealed explicitly and refused by a managed entrance', async () => {
  await withRoot(async (root) => {
    const f = await fixture(root);
    const dev = buildReleaseEnvelope({
      ...f.input,
      source: {
        ...f.input.source,
        engine: { ...ENGINE, commit: 'unknown', package: 'unknown', version: 'unknown' },
        developmentDouble: true,
      },
    });
    assert.equal(dev.source.developmentDouble, true);
    assert.throws(
      () => verifyReleaseEnvelope(dev, declarations(f)),
      isCode('WORKER_ENVELOPE_DEVELOPMENT_DOUBLE'),
    );
    // Outside a managed entrance the record itself verifies; unknown stays a declared fact.
    verifyReleaseEnvelope(dev, { ...declarations(f), requireManaged: false });
    // An unknown identity is not expressible without the explicit development-double marker.
    assert.throws(
      () => buildReleaseEnvelope({
        ...f.input,
        source: { ...f.input.source, engine: { ...ENGINE, commit: 'unknown' } },
      }),
      isCode('WORKER_ENVELOPE_INVALID'),
    );
  });
});

test('D08: the declared bundle digest must equal the envelope effective digest', async () => {
  await withRoot(async (root) => {
    const f = await fixture(root);
    const sealed = buildReleaseEnvelope(f.input);
    assert.throws(
      () => verifyReleaseEnvelope(sealed, { ...declarations(f), runtimeBundleDigest: 'd'.repeat(64) }),
      isCode('WORKER_ENVELOPE_BUNDLE_MISMATCH'),
    );
  });
});