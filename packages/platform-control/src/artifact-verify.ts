/** WP1 consumption-time artifact verification: the installed plugin bytes on the execution host
 *  must re-verify against the approved plan before any business input is consumed. The deployment
 *  declares where each provider's artifact directory is installed (`worker.pluginArtifactPaths`);
 *  both the in-process and child-process worker entrances run this same rule, and a failure
 *  surfaces as a dispatch failure bound to the Run and its launch attempt. The digest formula is
 *  the deployment's own `directoryDigest(lib)` — assembly and consumption never diverge. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  assertReleaseEnvelope,
  directoryDigest,
  readEngineIdentity,
  type EnvelopeFileLock,
  type ReleaseEnvelope,
} from './release-manifest.js';
import { PlatformError } from './registry.js';
import type { ExecutionPlan } from '@ec-clinical/platform-runtime';

/** The digest directoryDigest() reports for a missing directory: the empty file set. A declared
 *  install path hashing as this value means the artifact is not installed — never "empty". */
export const EMPTY_DIRECTORY_DIGEST = createHash('sha256').update(Buffer.from('[]', 'utf8')).digest('hex');

/** pluginId → installed artifact directory (absolute). Declared by the deployment, not by the
 *  plan or the model. A non-empty declaration is a coverage contract: every capability in the
 *  execution plan must be declared, so a partially configured deployment cannot silently skip
 *  the artifacts it did not list. */
export type PluginArtifactPaths = Record<string, string>;

export interface ArtifactVerificationOptions {
  /** The deployment is a supervised/managed execution entrance: an artifact-path declaration
   *  itself is mandatory. Development doubles pass an explicit opt-out at construction. */
  requirePaths?: boolean;
}

export function verifyInstalledArtifacts(
  plan: ExecutionPlan,
  paths: PluginArtifactPaths | undefined,
  options: ArtifactVerificationOptions = {},
): void {
  const declared = paths !== undefined && Object.keys(paths).length > 0 ? paths : undefined;
  if (!declared) {
    if (options.requirePaths === true) {
      const required = plan.capabilities.map((provider) => provider.pluginId).join(',');
      throw new PlatformError('WORKER_ARTIFACT_PATHS_MISSING', required);
    }
    return;
  }
  for (const provider of plan.capabilities) {
    const path = declared[provider.pluginId];
    if (path === undefined) {
      throw new PlatformError('WORKER_ARTIFACT_PATH_UNDECLARED', provider.pluginId);
    }
    const installed = directoryDigest(path);
    if (installed === EMPTY_DIRECTORY_DIGEST) {
      throw new PlatformError('WORKER_ARTIFACT_MISSING', `${provider.pluginId}: ${path}`);
    }
    if (installed !== provider.artifactDigest) {
      throw new PlatformError(
        'WORKER_ARTIFACT_MISMATCH',
        `${provider.pluginId}: plan=${provider.artifactDigest} installed=${installed}`,
      );
    }
  }
}

/** D08: the deployment's effective-byte declaration. The envelope records logical ids and their
 *  byte digests; the deployment — not the envelope, not the model — says where those bytes are
 *  installed. A declared path is recomputed here and must equal the sealed digest. */
export interface ReleaseEnvelopeDeclarations {
  /** Absolute path of the locked engine checkout; when given, its actual identity is re-read. */
  engineCheckout?: string;
  /** The deployment's declared bundle digest (deployment.json worker.runtimeBundleDigest). */
  runtimeBundleDigest?: string;
  /** logical patch id → absolute patch file the worker mounts (worker.patches etc.). */
  patches?: Record<string, string>;
  /** logical overlay id → absolute overlay file. */
  overlays?: Record<string, string>;
  /** Absolute dependency lock the profile installs from. */
  dependenciesLock?: string;
  /** A managed entrance refuses an envelope built from a development double. */
  requireManaged?: boolean;
}

const fileBytesDigest = (file: string): string =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

const verifyFileDeclaration = (
  kind: 'PATCH' | 'OVERLAY',
  locks: EnvelopeFileLock[],
  declared: Record<string, string> | undefined,
): void => {
  const declaration = declared ?? {};
  for (const lock of locks) {
    const file = declaration[lock.id];
    if (file === undefined) {
      throw new PlatformError(`WORKER_ENVELOPE_${kind}_UNDECLARED`, lock.id);
    }
    if (!existsSync(file)) {
      throw new PlatformError(`WORKER_ENVELOPE_${kind}_MISSING`, `${lock.id}: ${file}`);
    }
    const actual = fileBytesDigest(file);
    if (actual !== lock.digest) {
      throw new PlatformError(
        `WORKER_ENVELOPE_${kind}_MISMATCH`,
        `${lock.id}: envelope=${lock.digest} installed=${actual}`,
      );
    }
  }
  // The declaration must not point at bytes the envelope never sealed: those would run unverified.
  for (const id of Object.keys(declaration)) {
    if (!locks.some((lock) => lock.id === id)) {
      throw new PlatformError(`WORKER_ENVELOPE_${kind}_UNDECLARED`, `${id} (not in envelope)`);
    }
  }
};

/** D08: verify a stored release envelope before a managed launch consumes it. Two segment
 *  digests are recomputed first (an edited engine/lock/patch field dies there), then the facts a
 *  deployment can actually observe are re-read: the engine checkout's real HEAD and package
 *  version, the mounted patch/overlay bytes, the dependency lock, and the declared bundle digest.
 *  Only logical ids are compared across install locations, so two installs of the same bytes
 *  verify identically. Refusals use WORKER_ENVELOPE_* codes, in the same style as the artifact
 *  checks above. */
export function verifyReleaseEnvelope(
  envelope: unknown,
  declarations: ReleaseEnvelopeDeclarations = {},
): ReleaseEnvelope {
  const verified = assertReleaseEnvelope(envelope);
  if (declarations.requireManaged === true && verified.source.developmentDouble) {
    throw new PlatformError('WORKER_ENVELOPE_DEVELOPMENT_DOUBLE', verified.source.engine.checkout);
  }
  if (
    declarations.runtimeBundleDigest !== undefined &&
    declarations.runtimeBundleDigest !== verified.effective.runtimeBundleDigest
  ) {
    throw new PlatformError(
      'WORKER_ENVELOPE_BUNDLE_MISMATCH',
      `declared=${declarations.runtimeBundleDigest} envelope=${verified.effective.runtimeBundleDigest}`,
    );
  }
  // A development double records 'unknown' instead of a commit; there is no HEAD to compare.
  if (declarations.engineCheckout !== undefined && verified.source.engine.commit !== 'unknown') {
    const actual = readEngineIdentity(declarations.engineCheckout);
    const expected = verified.source.engine;
    if (
      actual.commit !== expected.commit ||
      actual.package !== expected.package ||
      actual.version !== expected.version
    ) {
      throw new PlatformError(
        'WORKER_ENVELOPE_ENGINE_MISMATCH',
        `envelope=${expected.package}@${expected.version}#${expected.commit} actual=${actual.package}@${actual.version}#${actual.commit}`,
      );
    }
  }
  verifyFileDeclaration('PATCH', verified.effective.patches, declarations.patches);
  verifyFileDeclaration('OVERLAY', verified.effective.overlays, declarations.overlays);
  const expectedLock = verified.effective.dependencies.lock;
  if (expectedLock) {
    if (!declarations.dependenciesLock) {
      throw new PlatformError('WORKER_ENVELOPE_LOCK_MISSING', expectedLock.id);
    }
    if (!existsSync(declarations.dependenciesLock)) {
      throw new PlatformError('WORKER_ENVELOPE_LOCK_MISSING', `${expectedLock.id}: ${declarations.dependenciesLock}`);
    }
    const actual = fileBytesDigest(declarations.dependenciesLock);
    if (actual !== expectedLock.digest) {
      throw new PlatformError(
        'WORKER_ENVELOPE_LOCK_MISMATCH',
        `${expectedLock.id}: envelope=${expectedLock.digest} installed=${actual}`,
      );
    }
  } else if (declarations.dependenciesLock !== undefined) {
    throw new PlatformError('WORKER_ENVELOPE_LOCK_UNDECLARED', declarations.dependenciesLock);
  }
  return verified;
}
